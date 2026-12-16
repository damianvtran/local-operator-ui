//! Cross-platform agent cursor feedback overlay state & controller abstraction.
//!
//! Design goals:
//! - Strictly non-activating, click-through visual indicator so the user always sees
//!   where and how the agent is acting without ever stealing focus or intercepting input.
//! - Zero idle windows and zero heavy GUI crate bloat (keeps stripped release binary <= 1.3 MB).
//! - Deterministic, thread-safe state machine with TTL auto-expiry and immediate
//!   `.hidden` teardown on `user_interrupted` or lease release.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::lease::now_unix_s;
use crate::protocol::{CursorMode, CursorOverlaySnapshot, CursorStateParams};

const MAX_HISTORY_ENTRIES: usize = 64;

/// Platform-specific overlay rendering sink invoked whenever the cursor state changes.
pub trait CursorOverlayController: Send + Sync {
    fn apply_snapshot(&self, snapshot: &CursorOverlaySnapshot);
}

/// Headless / no-op overlay controller used in unit/contract tests and non-GUI runs.
pub struct NoopCursorOverlayController;

impl CursorOverlayController for NoopCursorOverlayController {
    fn apply_snapshot(&self, _snapshot: &CursorOverlaySnapshot) {}
}

struct InnerCursorState {
    snapshot: CursorOverlaySnapshot,
    expires_at: Option<Instant>,
    history: VecDeque<CursorMode>,
}

impl InnerCursorState {
    fn hidden_snapshot(now: f64) -> CursorOverlaySnapshot {
        CursorOverlaySnapshot {
            mode: CursorMode::Hidden,
            visible: false,
            x: None,
            y: None,
            display_id: None,
            label: None,
            ttl_ms: None,
            updated_at: now,
        }
    }

    fn new() -> Self {
        Self {
            snapshot: Self::hidden_snapshot(now_unix_s()),
            expires_at: None,
            history: VecDeque::with_capacity(MAX_HISTORY_ENTRIES),
        }
    }

    fn record_mode(&mut self, mode: CursorMode) {
        self.history.push_back(mode);
        while self.history.len() > MAX_HISTORY_ENTRIES {
            self.history.pop_front();
        }
    }

    fn expire_if_needed(&mut self) -> bool {
        if let Some(deadline) = self.expires_at {
            if Instant::now() >= deadline {
                self.expires_at = None;
                if self.snapshot.mode != CursorMode::Hidden {
                    self.snapshot = Self::hidden_snapshot(now_unix_s());
                    self.record_mode(CursorMode::Hidden);
                    return true;
                }
            }
        }
        false
    }
}

/// Thread-safe overlay state owned by `DaemonState` and exposed via `POST /cursor/state`
/// and `POST /status`.
pub struct CursorOverlayState {
    inner: Mutex<InnerCursorState>,
    controller: Arc<dyn CursorOverlayController>,
}

impl CursorOverlayState {
    pub fn new(controller: Arc<dyn CursorOverlayController>) -> Self {
        Self {
            inner: Mutex::new(InnerCursorState::new()),
            controller,
        }
    }

    pub fn new_headless() -> Self {
        Self::new(Arc::new(NoopCursorOverlayController))
    }

    pub fn apply(&self, params: CursorStateParams) -> CursorOverlaySnapshot {
        let now = now_unix_s();
        let visible = params.mode != CursorMode::Hidden;
        let snapshot = if visible {
            CursorOverlaySnapshot {
                mode: params.mode,
                visible: true,
                x: params.x,
                y: params.y,
                display_id: params.display_id,
                label: params.label,
                ttl_ms: params.ttl_ms,
                updated_at: now,
            }
        } else {
            InnerCursorState::hidden_snapshot(now)
        };
        let expires_at = if visible {
            params
                .ttl_ms
                .filter(|&ms| ms > 0)
                .map(|ms| Instant::now() + Duration::from_millis(ms))
        } else {
            None
        };

        {
            let mut guard = self.inner.lock().unwrap();
            guard.snapshot = snapshot.clone();
            guard.expires_at = expires_at;
            guard.record_mode(snapshot.mode);
        }

        self.controller.apply_snapshot(&snapshot);
        snapshot
    }

    pub fn hide(&self) -> CursorOverlaySnapshot {
        self.apply(CursorStateParams {
            mode: CursorMode::Hidden,
            x: None,
            y: None,
            display_id: None,
            label: None,
            ttl_ms: None,
        })
    }

    pub fn snapshot(&self) -> CursorOverlaySnapshot {
        let (snap, expired) = {
            let mut guard = self.inner.lock().unwrap();
            let expired = guard.expire_if_needed();
            (guard.snapshot.clone(), expired)
        };
        if expired {
            self.controller.apply_snapshot(&snap);
        }
        snap
    }

    /// Recorded cursor mode transition sequence (oldest -> newest, bounded to 64).
    pub fn recent_modes(&self) -> Vec<CursorMode> {
        let mut guard = self.inner.lock().unwrap();
        let _ = guard.expire_if_needed();
        guard.history.iter().copied().collect()
    }
}

/// Select the platform cursor overlay controller.
///
/// Honors `LOCAL_OPERATOR_COMPUTER_HEADLESS=1` (and test builds) so automated
/// tests NEVER create visible desktop windows.
pub fn create_default_cursor_controller() -> Arc<dyn CursorOverlayController> {
    if cfg!(test)
        || std::env::var("LOCAL_OPERATOR_COMPUTER_HEADLESS")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false)
    {
        return Arc::new(NoopCursorOverlayController);
    }

    #[cfg(target_os = "windows")]
    {
        Arc::new(win32_overlay::Win32CursorOverlayController::new())
    }
    #[cfg(target_os = "linux")]
    {
        Arc::new(linux_overlay::LinuxCursorOverlayController::new())
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Arc::new(NoopCursorOverlayController)
    }
}

/// Win32 layered, non-activating, click-through overlay window abstraction.
///
/// Uses ONLY the already-linked `windows` Win32 bindings with
/// `WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`
/// so pointer events pass straight through to the target app and focus never moves.
#[cfg(target_os = "windows")]
mod win32_overlay {
    use std::mem::size_of;
    use std::sync::{mpsc, Mutex};
    use std::thread;

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CreatePen, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, Ellipse,
        EndPaint, InvalidateRect, SelectObject, SetWindowRgn, PAINTSTRUCT, PS_SOLID,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, PostMessageW,
        RegisterClassExW, SetLayeredWindowAttributes, SetWindowPos, TranslateMessage, HWND_TOPMOST,
        LWA_ALPHA, MSG, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
        WM_APP, WM_DESTROY, WM_PAINT, WNDCLASSEXW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
    };

    use super::CursorOverlayController;
    use crate::protocol::{CursorMode, CursorOverlaySnapshot};

    const OVERLAY_SIZE: i32 = 36;
    const WM_CURSOR_UPDATE: u32 = WM_APP + 21;

    struct Win32OverlaySlot {
        hwnd: isize,
    }

    pub struct Win32CursorOverlayController {
        slot: Mutex<Option<Win32OverlaySlot>>,
    }

    impl Win32CursorOverlayController {
        pub fn new() -> Self {
            Self {
                slot: Mutex::new(None),
            }
        }

        fn ensure_window(&self) -> Option<isize> {
            let mut guard = self.slot.lock().ok()?;
            if let Some(ref existing) = *guard {
                return Some(existing.hwnd);
            }
            let (tx, rx) = mpsc::channel::<Option<isize>>();
            let spawned = thread::Builder::new()
                .name("lo-computer-cursor-overlay".to_string())
                .spawn(move || run_overlay_thread(tx));
            if spawned.is_err() {
                return None;
            }
            let hwnd = rx.recv().ok().flatten()?;
            *guard = Some(Win32OverlaySlot { hwnd });
            Some(hwnd)
        }
    }

    impl CursorOverlayController for Win32CursorOverlayController {
        fn apply_snapshot(&self, snapshot: &CursorOverlaySnapshot) {
            if !snapshot.visible || snapshot.mode == CursorMode::Hidden {
                if let Ok(guard) = self.slot.lock() {
                    if let Some(ref existing) = *guard {
                        unsafe {
                            let _ = SetWindowPos(
                                HWND(existing.hwnd as *mut _),
                                HWND_TOPMOST,
                                0,
                                0,
                                0,
                                0,
                                SWP_NOACTIVATE | SWP_HIDEWINDOW | SWP_NOMOVE | SWP_NOSIZE,
                            );
                        }
                    }
                }
                return;
            }

            let Some(hwnd_raw) = self.ensure_window() else {
                return;
            };
            let x = snapshot.x.unwrap_or(0.0).round() as i32 - OVERLAY_SIZE / 2;
            let y = snapshot.y.unwrap_or(0.0).round() as i32 - OVERLAY_SIZE / 2;
            unsafe {
                let hwnd = HWND(hwnd_raw as *mut _);
                let _ = SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    x,
                    y,
                    OVERLAY_SIZE,
                    OVERLAY_SIZE,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
                let _ = PostMessageW(hwnd, WM_CURSOR_UPDATE, WPARAM(0), LPARAM(0));
            }
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn run_overlay_thread(ready_tx: mpsc::Sender<Option<isize>>) {
        unsafe {
            let class_name = to_wide("LocalOperatorComputerCursorOverlay");
            let wc = WNDCLASSEXW {
                cbSize: size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(overlay_wnd_proc),
                lpszClassName: PCWSTR(class_name.as_ptr()),
                ..Default::default()
            };
            RegisterClassExW(&wc);

            let title = to_wide("Local Operator Cursor");
            let ex_style = WS_EX_TRANSPARENT
                | WS_EX_LAYERED
                | WS_EX_TOPMOST
                | WS_EX_NOACTIVATE
                | WS_EX_TOOLWINDOW;
            let hwnd = match CreateWindowExW(
                ex_style,
                PCWSTR(class_name.as_ptr()),
                PCWSTR(title.as_ptr()),
                WS_POPUP,
                0,
                0,
                OVERLAY_SIZE,
                OVERLAY_SIZE,
                None,
                None,
                None,
                None,
            ) {
                Ok(h) => h,
                Err(_) => {
                    let _ = ready_tx.send(None);
                    return;
                }
            };

            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 215, LWA_ALPHA);
            let rgn = CreateRoundRectRgn(0, 0, OVERLAY_SIZE + 1, OVERLAY_SIZE + 1, OVERLAY_SIZE, OVERLAY_SIZE);
            let _ = SetWindowRgn(hwnd, rgn, true);
            let _ = ready_tx.send(Some(hwnd.0 as isize));

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).into() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    unsafe extern "system" fn overlay_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CURSOR_UPDATE => {
                let _ = InvalidateRect(hwnd, None, true);
                LRESULT(0)
            }
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let hdc = BeginPaint(hwnd, &mut ps);
                let brush = CreateSolidBrush(COLORREF(0x005B_C236));
                let pen = CreatePen(PS_SOLID, 2, COLORREF(0x00FF_FFFF));
                let old_brush = SelectObject(hdc, brush);
                let old_pen = SelectObject(hdc, pen);
                let _ = Ellipse(hdc, 4, 4, OVERLAY_SIZE - 4, OVERLAY_SIZE - 4);
                SelectObject(hdc, old_brush);
                SelectObject(hdc, old_pen);
                let _ = DeleteObject(brush);
                let _ = DeleteObject(pen);
                let _ = EndPaint(hwnd, &ps);
                LRESULT(0)
            }
            WM_DESTROY => LRESULT(0),
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }
}

/// Lightweight Linux cursor overlay controller abstraction.
///
/// Tracks the latest active overlay snapshot cleanly without pulling in GTK,
/// Cairo, or heavy compositor crates so the stripped binary stays compact.
#[cfg(target_os = "linux")]
mod linux_overlay {
    use std::sync::Mutex;

    use super::CursorOverlayController;
    use crate::protocol::CursorOverlaySnapshot;

    pub struct LinuxCursorOverlayController {
        last_applied: Mutex<Option<CursorOverlaySnapshot>>,
    }

    impl LinuxCursorOverlayController {
        pub fn new() -> Self {
            Self {
                last_applied: Mutex::new(None),
            }
        }
    }

    impl CursorOverlayController for LinuxCursorOverlayController {
        fn apply_snapshot(&self, snapshot: &CursorOverlaySnapshot) {
            if let Ok(mut guard) = self.last_applied.lock() {
                *guard = Some(snapshot.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_overlay_state_applies_hides_and_expires_ttl() {
        let state = CursorOverlayState::new_headless();
        assert_eq!(state.snapshot().mode, CursorMode::Hidden);
        assert!(!state.snapshot().visible);

        let snap = state.apply(CursorStateParams {
            mode: CursorMode::Click,
            x: Some(320.0),
            y: Some(180.0),
            display_id: Some("display-1".to_string()),
            label: Some("Save".to_string()),
            ttl_ms: Some(15),
        });
        assert_eq!(snap.mode, CursorMode::Click);
        assert!(snap.visible);
        assert_eq!(snap.x, Some(320.0));
        assert_eq!(snap.y, Some(180.0));

        std::thread::sleep(Duration::from_millis(30));
        let expired = state.snapshot();
        assert_eq!(expired.mode, CursorMode::Hidden);
        assert!(!expired.visible);
    }
}
