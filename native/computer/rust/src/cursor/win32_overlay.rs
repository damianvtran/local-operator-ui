//! A click-through overlay, not a child or owner of another process's HWND:
//! attaching input queues can unexpectedly activate that other application.
//! Only an explicitly desktop-scoped cue may ever enter the topmost band.

use std::cell::{Cell, RefCell};
use std::mem::size_of;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Instant;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{BOOL, COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreatePen, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, DrawTextW, Ellipse, EndPaint,
    FillRect, GetDC, GetStockObject, InvalidateRect, ReleaseDC, SelectObject, SetBkMode, SetTextColor,
    SetWindowRgn, DEFAULT_GUI_FONT, DT_CALCRECT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, PAINTSTRUCT,
    PS_SOLID, TRANSPARENT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, EnumWindows, GetClientRect, GetMessageW,
    GetWindowInfo, GetWindowThreadProcessId, IsIconic, IsWindowVisible, KillTimer, PostMessageW,
    RegisterClassExW, SetLayeredWindowAttributes, SetTimer, SetWindowPos, HWND_NOTOPMOST, HWND_TOP,
    HWND_TOPMOST, LWA_ALPHA, MSG, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
    SWP_SHOWWINDOW, WINDOWINFO, WM_APP, WM_PAINT, WM_TIMER, WNDCLASSEXW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

use super::win32_accent::{DesktopAccent, BACKING, CUE_ALPHA, DEFAULT_DOT};
use super::CursorOverlayController;
use crate::platform::windows::{current_last_input_tick, is_secure_desktop_active};
use crate::protocol::{CursorMode, CursorOverlaySnapshot};

const SIZE: i32 = 36;
const UPDATE: u32 = WM_APP + 21;
const TEXT: windows::Win32::Graphics::Gdi::DRAW_TEXT_FORMAT =
    windows::Win32::Graphics::Gdi::DRAW_TEXT_FORMAT(DT_SINGLELINE.0 | DT_NOPREFIX.0);

struct Cue {
    snapshot: CursorOverlaySnapshot,
    input_tick: u32,
    width: Option<i32>,
}

type Pending = Arc<Mutex<Option<Cue>>>;
type AccentSource = Arc<Mutex<Option<DesktopAccent>>>;

#[derive(Default)]
pub struct Win32CursorOverlayController {
    window: Mutex<Option<isize>>,
    pending: Pending,
    accent: AccentSource,
}

impl Win32CursorOverlayController {
    pub fn new() -> Self {
        Self::default()
    }

    fn update(&self, cue: Option<Cue>) {
        let Ok(mut slot) = self.window.lock() else {
            return;
        };
        if slot.is_none() && cue.is_some() {
            let (tx, rx) = mpsc::channel();
            let pending = Arc::clone(&self.pending);
            let accent = Arc::clone(&self.accent);
            if thread::Builder::new()
                .name("lo-computer-cursor-overlay".into())
                .spawn(move || unsafe { run_overlay_thread(tx, pending, accent) })
                .is_err()
            {
                return;
            }
            *slot = rx.recv().ok();
        }
        if let Some(raw) = *slot {
            // Post only a wake-up: old queued messages cannot replay an old click.
            *self.pending.lock().unwrap() = cue;
            unsafe {
                let _ = PostMessageW(HWND(raw as *mut _), UPDATE, WPARAM(0), LPARAM(0));
            }
        }
    }
}

impl CursorOverlayController for Win32CursorOverlayController {
    fn needs_window_anchor(&self) -> bool {
        true
    }

    fn set_accent_source(&self, path: std::path::PathBuf) {
        *self.accent.lock().unwrap() = DesktopAccent::new(path);
    }

    fn hide(&self) {
        self.update(None);
    }

    fn apply_snapshot(&self, snapshot: &CursorOverlaySnapshot) {
        self.update(snapshot.anchor.as_ref().map(|_| Cue {
            snapshot: snapshot.clone(),
            input_tick: current_last_input_tick(),
            width: None,
        }));
    }
}

// Paint state belongs exclusively to the window thread, including synchronous
// WM_PAINT callbacks inside SetWindowPos; never lock the producer from there.
thread_local! {
    static PAINT: RefCell<(Vec<u16>, bool)> = const { RefCell::new((Vec::new(), false)) };
    static DOT: Cell<u32> = const { Cell::new(DEFAULT_DOT) };
}

unsafe fn window_info(hwnd: HWND) -> Option<WINDOWINFO> {
    let mut info = WINDOWINFO { cbSize: size_of::<WINDOWINFO>() as u32, ..Default::default() };
    GetWindowInfo(hwnd, &mut info).ok()?;
    Some(info)
}

/// EnumWindows is top to bottom. Reject even partial coverage of the entire
/// cue (including label/ring); use the target's predecessor as our insertion
/// point so newly raised windows naturally cover us too.
unsafe fn app_layer(overlay: HWND, target: HWND, rect: RECT) -> Option<HWND> {
    struct Scan {
        overlay: HWND,
        target: HWND,
        rect: RECT,
        after: HWND,
        found: bool,
    }
    unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> BOOL {
        let scan = &mut *(data.0 as *mut Scan);
        if hwnd == scan.target {
            scan.found = true;
            return BOOL(0);
        }
        if hwnd != scan.overlay && IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() {
            let Some(info) = window_info(hwnd) else {
                return BOOL(0);
            };
            let r = info.rcWindow;
            if r.left < scan.rect.right
                && r.right > scan.rect.left
                && r.top < scan.rect.bottom
                && r.bottom > scan.rect.top
            {
                return BOOL(0);
            }
            if !info.dwExStyle.contains(WS_EX_TOPMOST) {
                scan.after = hwnd;
            }
        }
        BOOL(1)
    }
    let mut scan = Scan { overlay, target, rect, after: HWND_TOP, found: false };
    let _ = EnumWindows(Some(visit), LPARAM((&mut scan as *mut Scan) as isize));
    scan.found.then_some(scan.after)
}

unsafe fn placement(overlay: HWND, cue: &Cue, width: i32) -> Option<(HWND, RECT)> {
    let snap = &cue.snapshot;
    let anchor = snap.anchor.as_ref()?;
    let target = HWND(usize::from_str_radix(anchor.window_id.strip_prefix("0x")?, 16).ok()? as *mut _);
    let mut pid = 0;
    GetWindowThreadProcessId(target, Some(&mut pid));
    if pid == 0 || pid != anchor.pid || is_secure_desktop_active() {
        return None;
    }
    let info = window_info(target)?;
    let pane = info.rcClient;
    let (x, y) = super::cue_origin(snap, [pane.left, pane.top, pane.right, pane.bottom], SIZE)?;
    let rect = RECT { left: x, top: y, right: x.checked_add(width)?, bottom: y.checked_add(SIZE)? };
    if anchor.desktop && anchor.control_pane.is_none() {
        return Some((HWND_TOPMOST, rect));
    }

    // Even a desktop task cannot mark a semantic press over a sibling
    // covering the control. Desktop scope changes z-order, not its identity.
    if !anchor.desktop && window_info(overlay)?.dwExStyle.contains(WS_EX_TOPMOST) {
        return None;
    }
    let mut cloaked = 0u32;
    DwmGetWindowAttribute(target, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), size_of::<u32>() as u32)
        .ok()?;
    if cloaked != 0
        || !IsWindowVisible(target).as_bool()
        || IsIconic(target).as_bool()
        || (info.dwExStyle & (WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TRANSPARENT)).0 != 0
        || x < pane.left
        || y < pane.top
        || rect.right > pane.right
        || rect.bottom > pane.bottom
    {
        return None;
    }
    let after = app_layer(overlay, target, rect)?;
    Some((if anchor.desktop { HWND_TOPMOST } else { after }, rect))
}

unsafe fn hide(hwnd: HWND) {
    // Demote a prior desktop cue *while hidden* before an app cue can draw.
    let _ = SetWindowPos(
        hwnd,
        HWND_NOTOPMOST,
        0,
        0,
        0,
        0,
        SWP_NOACTIVATE | SWP_HIDEWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER,
    );
}

unsafe fn prepare(hwnd: HWND, cue: &Cue) -> Option<i32> {
    let mut label: Vec<u16> = cue.snapshot.label.as_deref().unwrap_or("").encode_utf16().collect();
    let mut width = SIZE;
    if !label.is_empty() {
        let dc = GetDC(hwnd);
        if dc.is_invalid() {
            return None;
        }
        let font = SelectObject(dc, GetStockObject(DEFAULT_GUI_FONT));
        let mut rect = RECT::default();
        let height = DrawTextW(dc, &mut label, &mut rect, TEXT | DT_CALCRECT);
        SelectObject(dc, font);
        ReleaseDC(hwnd, dc);
        if height <= 0 || height > SIZE {
            return None;
        }
        width += rect.right + SIZE / 3;
    }
    let click = matches!(cue.snapshot.mode, CursorMode::Click | CursorMode::DoubleClick);
    PAINT.with(|p| *p.borrow_mut() = (label, click));
    let region = CreateRoundRectRgn(0, 0, width, SIZE, SIZE, SIZE);
    if region.is_invalid() {
        return None;
    }
    if SetWindowRgn(hwnd, region, false) == 0 {
        let _ = DeleteObject(region);
        return None;
    }
    let _ = InvalidateRect(hwnd, None, true);
    Some(width)
}

unsafe fn run_overlay_thread(tx: mpsc::Sender<isize>, pending: Pending, source: AccentSource) {
    let name: Vec<u16> = "LocalOperatorComputerCursorOverlay\0".encode_utf16().collect();
    let class = WNDCLASSEXW {
        cbSize: size_of::<WNDCLASSEXW>() as u32,
        lpfnWndProc: Some(overlay_wnd_proc),
        lpszClassName: PCWSTR(name.as_ptr()),
        ..Default::default()
    };
    RegisterClassExW(&class);
    // No title: our own overlay must never be enumerated as an app target.
    let Ok(hwnd) = CreateWindowExW(
        WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        class.lpszClassName,
        None,
        WS_POPUP,
        0,
        0,
        SIZE,
        SIZE,
        None,
        None,
        None,
        None,
    ) else {
        return;
    };
    if SetLayeredWindowAttributes(hwnd, COLORREF(0), CUE_ALPHA, LWA_ALPHA).is_err() {
        return;
    }
    if tx.send(hwnd.0 as isize).is_err() {
        return;
    }
    // Do not consume the source on failed window creation: the next cue retries.
    let mut accent = source.lock().unwrap().take();
    let mut msg = MSG::default();
    let mut last = None;
    while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
        if !matches!(msg.message, UPDATE | WM_TIMER) {
            DispatchMessageW(&msg);
            continue;
        }
        let mut active = pending.lock().unwrap();
        // A timer may beat the UPDATE message for a new snapshot. Keep
        // measured width and paint data tied to the same cue generation.
        if let Some(cue) = active.as_mut().filter(|cue| cue.width.is_none()) {
            hide(hwnd);
            last = None;
            cue.width = prepare(hwnd, cue);
            // Use the same 50 ms cadence as the daemon's human-yield loop.
            // Fail closed if we cannot track movement, minimizing and coverage.
            if cue.width.is_none() || SetTimer(hwnd, 1, 50, None) == 0 {
                *active = None;
            }
        }
        if active.as_ref().is_some_and(|cue| cue.input_tick == 0 || cue.input_tick != current_last_input_tick()) {
            *active = None;
        }
        let Some(cue) = active.as_mut() else {
            hide(hwnd);
            let _ = KillTimer(hwnd, 1);
            continue;
        };
        let fit = cue.width.and_then(|width| {
            super::fit_cue(&cue.snapshot, width, SIZE, |w| placement(hwnd, cue, w))
        });
        let position = fit.and_then(|(width, position)| {
            if cue.width == Some(width) {
                return Some(position);
            }
            hide(hwnd);
            last = None;
            cue.snapshot.label = None;
            cue.width = prepare(hwnd, cue);
            placement(hwnd, cue, cue.width?)
        });
        let Some((after, rect)) = position else {
            if last.take().is_some() {
                hide(hwnd);
            }
            // A click hidden at dispatch must not replay when uncovered.
            if matches!(cue.snapshot.mode, CursorMode::Click | CursorMode::DoubleClick)
                || cue.snapshot.anchor.as_ref().is_some_and(|a| a.control_pane.is_some())
            {
                *active = None;
                let _ = KillTimer(hwnd, 1);
            }
            continue;
        };
        // The existing tracking timer runs even for a stationary cue. A color
        // change needs only a repaint, never a new cue or a z-order change.
        if let Some(accent) = &mut accent {
            let dot = accent.poll(Instant::now());
            if DOT.replace(dot) != dot {
                let _ = InvalidateRect(hwnd, None, false);
            }
        }
        if last != Some((after, rect)) {
            if SetWindowPos(
                hwnd,
                after,
                rect.left,
                rect.top,
                rect.right - rect.left,
                SIZE,
                SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOOWNERZORDER,
            )
            .is_ok()
            {
                last = Some((after, rect));
            } else {
                hide(hwnd);
                last = None;
            }
        }
    }
}

unsafe extern "system" fn overlay_wnd_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg != WM_PAINT {
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
    let mut ps = PAINTSTRUCT::default();
    let dc = BeginPaint(hwnd, &mut ps);
    let mut rect = RECT::default();
    let _ = GetClientRect(hwnd, &mut rect);
    let surface = CreateSolidBrush(COLORREF(BACKING));
    FillRect(dc, &rect, surface);
    let _ = DeleteObject(surface);
    PAINT.with(|p| {
        let (label, click) = &mut *p.borrow_mut();
        let dot = CreateSolidBrush(COLORREF(DOT.get()));
        let ring = CreatePen(PS_SOLID, 2, COLORREF(0x00FF_FFFF));
        let old_brush = SelectObject(dc, dot);
        let old_pen = SelectObject(dc, ring);
        let inset = if *click { 4 } else { 9 };
        let _ = Ellipse(dc, inset, inset, SIZE - inset, SIZE - inset);
        SelectObject(dc, old_brush);
        SelectObject(dc, old_pen);
        let _ = DeleteObject(dot);
        let _ = DeleteObject(ring);
        if !label.is_empty() {
            rect.left = SIZE;
            let font = SelectObject(dc, GetStockObject(DEFAULT_GUI_FONT));
            SetBkMode(dc, TRANSPARENT);
            SetTextColor(dc, COLORREF(0x00FF_FFFF));
            DrawTextW(dc, label, &mut rect, TEXT | DT_VCENTER);
            SelectObject(dc, font);
        }
    });
    let _ = EndPaint(hwnd, &ps);
    LRESULT(0)
}
