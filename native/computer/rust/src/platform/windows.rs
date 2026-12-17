//! Windows native Computer Use & Voice Copilot backend (`#[cfg(target_os = "windows")]`).
//!
//! Architecture:
//! - Per-monitor DPI awareness (`DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2`) initialized once.
//! - Dedicated STA/MTA COM worker thread for `IUIAutomation` tree traversal & pattern actions
//!   (`Invoke`, `Value`, `SetFocus`) with bounded depth and password-control redaction.
//! - `SendInput` for pointer (`click`, `double_click`, `drag`, `scroll`) and keyboard
//!   (`type` via `KEYEVENTF_UNICODE`, `key`, `paste_text` via Win32 clipboard + shortcut).
//! - Single-frame window-scoped capture via `PrintWindow` (`PW_RENDERFULLCONTENT`) with
//!   immediate GDI DC/bitmap teardown (Tier 1: zero persistent capture stream).
//! - Human-first yield via `GetLastInputInfo` physical-input delta tracking while an input
//!   lease is active; Secure Desktop / UAC check via `OpenInputDesktop` (`Winlogon` desktop).
//! - `RegisterHotKey` (`Ctrl+Space` default; never claims `Alt+Space` which opens Win32 window menu).
//! - WASAPI capture device strictly closed at idle and opened only while `voice_toggle(true)`.
//! - Native Win32 floating dark top-center pill (`352×40`, `#191B20`, 1px white 12% edge) and
//!   non-activating direct-only response box (`#0D0E11`, 90% alpha, `WS_EX_NOACTIVATE`).

use std::ffi::OsString;
use std::mem::size_of;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{BOOL, COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreatePen, CreateRoundRectRgn,
    CreateSolidBrush, DeleteDC, DeleteObject, DrawTextW, EndPaint, EnumDisplayMonitors, FillRect,
    GetDIBits, GetMonitorInfoW, GetWindowDC, ReleaseDC, RoundRect, SelectObject, SetBkMode,
    SetTextColor, SetWindowRgn, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, DT_LEFT,
    DT_SINGLELINE, DT_VCENTER, DT_WORDBREAK, HDC, HMONITOR, MONITORINFOEXW, PAINTSTRUCT, PS_SOLID,
    SRCCOPY, TRANSPARENT,
};
use windows::Win32::Media::Audio::{
    eCapture, eConsole, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
    AUDCLNT_SHAREMODE_SHARED,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, CLSCTX_INPROC_SERVER,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::{
    SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetElement, SafeArrayGetElemsize, SafeArrayGetLBound,
    SafeArrayGetUBound,
};
use windows::Win32::System::ProcessStatus::GetModuleBaseNameW;
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_ACCESS_FLAGS,
    DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, UOI_NAME,
};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
    IUIAutomationValuePattern, UIA_ButtonControlTypeId, UIA_EditControlTypeId, UIA_InvokePatternId,
    UIA_ValuePatternId,
};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetLastInputInfo, RegisterHotKey, SendInput, UnregisterHotKey, HOT_KEY_MODIFIERS, INPUT,
    INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    LASTINPUTINFO, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, MOD_WIN, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL,
    VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_HOME, VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT,
    VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumWindows, GetAncestor, GA_ROOT,
    GetForegroundWindow, GetMessageW, GetSystemMetrics, GetWindowRect, GetWindowTextW,
    GetWindowInfo, GetWindowThreadProcessId, WINDOWINFO, IsWindowVisible, PostMessageW, RegisterClassExW, SetForegroundWindow,
    SetLayeredWindowAttributes, SetWindowPos, ShowWindow, SystemParametersInfoW, TranslateMessage,
    HWND_TOPMOST, LWA_ALPHA, MSG, PW_RENDERFULLCONTENT, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SPI_GETWORKAREA, SWP_HIDEWINDOW, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOWNORMAL, WM_APP, WM_DESTROY,
    WM_HOTKEY, WM_PAINT, WNDCLASSEXW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_POPUP,
};

use crate::backend::{
    encode_rgba_png_base64, scale_rgba, AxObservationRaw, BackendError, CapturedFrame,
    ComputerBackend, ControlCue, GuardScope, PermissionGuideOutcome, ResolvedAction, SemanticResult, StatusSnapshot,
};
use crate::diff::RawAxNode;
use crate::geometry::FrameGeometry;
use crate::platform::parse_shortcut_chord;
use crate::platform::resolve::resolve_target;
use crate::policy::{is_secure_field, validate_launch_app_id};
use crate::protocol::{
    AppInfo, DisplayInfo, PermissionState, PermissionsSnapshot, Rect, Target, WindowInfo,
};

const CF_UNICODETEXT_FMT: u32 = 13;
const HOTKEY_ID_SUMMON: i32 = 0x4C4F;
const WM_HUD_UPDATE: u32 = WM_APP + 1;
const WM_HUD_HIDE: u32 = WM_APP + 2;
const WM_HUD_HOTKEY: u32 = WM_APP + 3;

struct UiaBinding {
    pid: u32,
    check: crate::backend::BackgroundCheck,
    deadline: Instant,
    waiting: bool,
    background: bool,
}

impl UiaBinding {
    fn new(pid: u32, action: &ResolvedAction, check: crate::backend::BackgroundCheck, background: bool) -> Arc<Self> {
        let ttl = match action {
            ResolvedAction::WaitUntil { timeout_ms, .. } => Duration::from_millis(*timeout_ms),
            _ => UIA_ACTION_TIMEOUT,
        };
        Arc::new(Self {
            pid, check, deadline: Instant::now() + ttl, background,
            waiting: matches!(action, ResolvedAction::WaitUntil { .. }),
        })
    }

    fn validate(&self, hwnd: HWND, scope: GuardScope) -> Result<(), BackendError> {
        (self.check)(scope)?;
        if Instant::now() >= self.deadline {
            return Err(if self.waiting {
                BackendError::conflict("wait_timeout", "UIA wait timed out", true)
            } else {
                BackendError::conflict("lease_expired", "UIA dispatch expired", false)
            });
        }
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 || pid != self.pid {
            return Err(uia_mismatch());
        }
        Ok(())
    }
}

enum UiaRequest {
    Observe {
        hwnd: isize,
        max_depth: usize,
        binding: Option<Arc<UiaBinding>>,
        reply: mpsc::Sender<Result<AxObservationRaw, BackendError>>,
    },
    PerformAction {
        hwnd: isize,
        stable_key: String,
        ax_op: String,
        value: Option<String>,
        binding: Option<Arc<UiaBinding>>,
        reply: mpsc::Sender<Result<Value, BackendError>>,
        cue: mpsc::Sender<ControlCue>,
    },
}

struct PendingHotkeyUpdate {
    modifiers: HOT_KEY_MODIFIERS,
    vk: u32,
    enabled: bool,
    reply: mpsc::Sender<Result<bool, String>>,
}

struct HudState {
    visible: bool,
    answer_text: Option<String>,
    binding_id: Option<String>,
    pill_hwnd: isize,
    answer_hwnd: isize,
}

pub struct WindowsBackend {
    uia_tx: Mutex<mpsc::Sender<UiaRequest>>,
    hud: Mutex<HudState>,
    pending_hotkey: Arc<Mutex<Option<PendingHotkeyUpdate>>>,
    shortcut_callback: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    last_synthetic_input_tick: AtomicU32,
    mic_active: AtomicBool,
    mic_stop_tx: Mutex<Option<mpsc::Sender<()>>>,
}

impl WindowsBackend {
    pub fn new() -> Self {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }

        let (uia_tx, uia_rx) = mpsc::channel::<UiaRequest>();
        thread::Builder::new()
            .name("lo-computer-uia".to_string())
            .spawn(move || run_uia_worker(uia_rx))
            .expect("spawn UIA worker thread");

        Self {
            uia_tx: Mutex::new(uia_tx),
            hud: Mutex::new(HudState {
                visible: false,
                answer_text: None,
                binding_id: None,
                pill_hwnd: 0,
                answer_hwnd: 0,
            }),
            pending_hotkey: Arc::new(Mutex::new(None)),
            shortcut_callback: Arc::new(Mutex::new(None)),
            last_synthetic_input_tick: AtomicU32::new(current_last_input_tick()),
            mic_active: AtomicBool::new(false),
            mic_stop_tx: Mutex::new(None),
        }
    }

    fn mark_synthetic_input(&self) {
        self.last_synthetic_input_tick
            .store(current_last_input_tick(), Ordering::SeqCst);
    }

    fn ensure_hud_windows(&self) -> Result<(isize, isize), BackendError> {
        let mut hud = self.hud.lock().unwrap();
        if hud.pill_hwnd != 0 {
            return Ok((hud.pill_hwnd, hud.answer_hwnd));
        }

        // Spawn a dedicated UI message pump thread for the floating dark pill & answer card.
        // Created strictly lazily on `direct_ui` + control-key HUD/shortcut request (never for `agent_tool`!).
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(isize, isize), String>>();
        let pending_hk = Arc::clone(&self.pending_hotkey);
        let shortcut_cb = Arc::clone(&self.shortcut_callback);
        thread::Builder::new()
            .name("lo-computer-hud".to_string())
            .spawn(move || run_hud_window_thread(ready_tx, pending_hk, shortcut_cb))
            .map_err(|e| BackendError::internal(format!("failed to spawn HUD thread: {e}")))?;

        let (pill, answer) = ready_rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| BackendError::internal("timed out creating native Win32 HUD"))?
            .map_err(BackendError::internal)?;

        hud.pill_hwnd = pill;
        hud.answer_hwnd = answer;
        Ok((pill, answer))
    }
}

fn shell_execute_open(target_str: &str) -> Result<(), BackendError> {
    let verb = to_wide("open");
    let file = to_wide(target_str);
    // Launch directly via Win32 ShellExecuteW with NO shell/cmd.exe intermediary and NO parameters.
    let hinst = unsafe {
        ShellExecuteW(
            HWND::default(),
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (hinst.0 as isize) <= 32 {
        return Err(BackendError::internal(format!(
            "ShellExecuteW failed to open {:?} (code {})",
            target_str, hinst.0 as isize
        )));
    }
    Ok(())
}

fn to_wide(s: &str) -> Vec<u16> {
    OsString::from(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub(crate) fn current_last_input_tick() -> u32 {
    unsafe {
        let mut info = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut info).as_bool() {
            info.dwTime
        } else {
            0
        }
    }
}

pub(crate) fn is_secure_desktop_active() -> bool {
    unsafe {
        let Ok(desk) = OpenInputDesktop(
            DESKTOP_CONTROL_FLAGS(0),
            false,
            DESKTOP_ACCESS_FLAGS(DESKTOP_READOBJECTS.0),
        ) else {
            // Failing to open the input desktop typically indicates UAC / Winlogon Secure Desktop.
            return true;
        };
        let mut buf = [0u16; 128];
        let mut needed = 0u32;
        let ok = GetUserObjectInformationW(
            windows::Win32::Foundation::HANDLE(desk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr() as *mut _),
            (buf.len() * 2) as u32,
            Some(&mut needed),
        )
        .is_ok();
        let _ = CloseDesktop(desk);
        if !ok {
            return true;
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let name = OsString::from_wide(&buf[..len])
            .to_string_lossy()
            .to_ascii_lowercase();
        name != "default"
    }
}

fn process_name_for_pid(pid: u32) -> String {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid)
        else {
            return format!("pid:{pid}");
        };
        let mut buf = [0u16; 260];
        let len = GetModuleBaseNameW(handle, None, &mut buf) as usize;
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        if len == 0 {
            format!("pid:{pid}")
        } else {
            OsString::from_wide(&buf[..len])
                .to_string_lossy()
                .to_string()
        }
    }
}

fn window_title(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, &mut buf) as usize;
        OsString::from_wide(&buf[..len])
            .to_string_lossy()
            .to_string()
    }
}

fn window_rect(hwnd: HWND) -> Option<Rect> {
    unsafe {
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_ok() {
            let w = (r.right - r.left).max(0) as f64;
            let h = (r.bottom - r.top).max(0) as f64;
            if w > 0.0 && h > 0.0 {
                return Some(Rect {
                    x: r.left as f64,
                    y: r.top as f64,
                    width: w,
                    height: h,
                });
            }
        }
        None
    }
}

fn enumerate_visible_windows() -> Vec<(HWND, AppInfo)> {
    struct Ctx {
        fg: HWND,
        out: Vec<(HWND, AppInfo)>,
    }
    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut Ctx);
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        let title = window_title(hwnd);
        if title.trim().is_empty() {
            return BOOL(1);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return BOOL(1);
        }
        let app_name = process_name_for_pid(pid);
        let bounds = window_rect(hwnd);
        ctx.out.push((
            hwnd,
            AppInfo {
                app_id: app_name.to_ascii_lowercase(),
                name: app_name,
                pid: Some(pid),
                frontmost: hwnd == ctx.fg,
                windows: vec![WindowInfo {
                    window_id: format!("0x{:x}", hwnd.0 as usize),
                    title,
                    bounds,
                    focused: hwnd == ctx.fg,
                    minimized: false,
                    onscreen: true,
                }],
            },
        ));
        BOOL(1)
    }

    unsafe {
        let mut ctx = Ctx {
            fg: GetForegroundWindow(),
            out: Vec::new(),
        };
        let _ = EnumWindows(Some(callback), LPARAM(&mut ctx as *mut Ctx as isize));
        ctx.out
    }
}

/// Bind `target` to one visible window.
///
/// Every decision (which app matches, that a `window_id` must belong to that
/// app, and the hard policy on the app that was matched) is made by the shared
/// selector in `platform::resolve`. It is platform-independent so it is compiled
/// and unit-tested on hosts that cannot build this file; this function only
/// supplies the window list. Do not add matching logic here.
fn resolve_target_hwnd(target: &Target) -> Result<(HWND, AppInfo), BackendError> {
    resolve_target(enumerate_visible_windows(), target)
}

fn enumerate_displays() -> Vec<DisplayInfo> {
    unsafe extern "system" fn callback(
        hmon: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        lparam: LPARAM,
    ) -> BOOL {
        let out = &mut *(lparam.0 as *mut Vec<DisplayInfo>);
        let mut mi = MONITORINFOEXW::default();
        mi.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(hmon, &mut mi.monitorInfo as *mut _).as_bool() {
            let r = mi.monitorInfo.rcMonitor;
            let w = (r.right - r.left).max(1);
            let h = (r.bottom - r.top).max(1);
            let name_len = mi
                .szDevice
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(mi.szDevice.len());
            let id = OsString::from_wide(&mi.szDevice[..name_len])
                .to_string_lossy()
                .to_string();
            out.push(DisplayInfo {
                display_id: id,
                bounds: Rect {
                    x: r.left as f64,
                    y: r.top as f64,
                    width: w as f64,
                    height: h as f64,
                },
                native_width: w as i64,
                native_height: h as i64,
                scale_x: 1.0,
                scale_y: 1.0,
            });
        }
        BOOL(1)
    }

    let mut out = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(callback), LPARAM(&mut out as *mut _ as isize));
    }
    out
}

fn run_uia_worker(rx: mpsc::Receiver<UiaRequest>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let uia: Option<IUIAutomation> = unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok() };

    for req in rx {
        let Some(ref automation) = uia else {
            match req {
                UiaRequest::Observe { reply, .. } => {
                    let _ = reply.send(Err(BackendError::internal("failed to initialize IUIAutomation")));
                }
                UiaRequest::PerformAction { reply, .. } => {
                    let _ = reply.send(Err(BackendError::internal("failed to initialize IUIAutomation")));
                }
            }
            continue;
        };

        match req {
            UiaRequest::Observe {
                hwnd,
                max_depth,
                binding,
                reply,
            } => {
                let res = observe_uia_tree(automation, HWND(hwnd as *mut _), max_depth, binding.as_deref());
                let _ = reply.send(res);
            }
            UiaRequest::PerformAction {
                hwnd,
                stable_key,
                ax_op,
                value,
                binding,
                reply,
                cue,
            } => {
                let hwnd = HWND(hwnd as *mut _);
                let result = perform_uia_action(
                    automation,
                    hwnd,
                    &stable_key,
                    &ax_op,
                    value.as_deref(),
                    binding.as_deref().filter(|b| b.background),
                );
                match result {
                    Ok(element) => {
                        // Invoke/SetValue already succeeded. A provider that
                        // blocks or disappears on the optional bounds query
                        // must not turn that success into a timeout/retry.
                        if reply.send(Ok(json!({ "ax_op": ax_op }))).is_ok() {
                            if let Some(point) = binding.as_deref().and_then(|b| {
                                control_cue(&element, hwnd, &stable_key, b)
                            }) {
                                let _ = cue.send(point);
                            }
                        }
                    }
                    Err(err) => { let _ = reply.send(Err(err)); }
                }
            }
        }
    }

    unsafe {
        CoUninitialize();
    }
}

// Child indexes locate an element but cannot identify it: when a list
// reorders, the same path may now name an entirely different control. Keep
// the provider runtime ID (opaque, observation-local) in the private ref map.
fn uia_identity(elem: &IUIAutomationElement, hwnd: HWND) -> Option<String> {
    unsafe {
        let pid = elem.CurrentProcessId().ok()?;
        let array = elem.GetRuntimeId().ok()?;
        if array.is_null() {
            return None;
        }
        let result = (|| {
            if SafeArrayGetDim(array) != 1 || SafeArrayGetElemsize(array) != size_of::<i32>() as u32 {
                return None;
            }
            let lo = SafeArrayGetLBound(array, 1).ok()?;
            let hi = SafeArrayGetUBound(array, 1).ok()?;
            let mut parts = Vec::new();
            for index in lo..=hi {
                let mut part = 0i32;
                SafeArrayGetElement(array, &index, (&mut part as *mut i32).cast()).ok()?;
                parts.push(part);
            }
            (!parts.is_empty()).then(|| format!("{:x}:{pid}:{parts:?}", hwnd.0 as usize))
        })();
        let _ = SafeArrayDestroy(array);
        result
    }
}

fn uia_mismatch() -> BackendError {
    BackendError::conflict("target_mismatch", "UIA owner, window or control changed; observe again", false)
}

fn verify_uia_owner(
    elem: &IUIAutomationElement,
    hwnd: HWND,
    pid: u32,
    root: bool,
) -> Result<(), BackendError> {
    unsafe {
        if elem.CurrentProcessId().ok() != Some(pid as i32) {
            return Err(uia_mismatch());
        }
        let native = elem.CurrentNativeWindowHandle().map_err(|_| uia_mismatch())?;
        if root && native != hwnd {
            return Err(uia_mismatch());
        }
        // Virtual descendants may have no HWND. Every real one encountered
        // between the root and the control must be in this exact window.
        if !native.is_invalid() {
            let mut owner = 0;
            if GetWindowThreadProcessId(native, Some(&mut owner)) == 0
                || owner != pid
                || GetAncestor(native, GA_ROOT) != hwnd
            {
                return Err(uia_mismatch());
            }
        }
    }
    Ok(())
}

fn observe_uia_tree(
    automation: &IUIAutomation,
    hwnd: HWND,
    max_depth: usize,
    binding: Option<&UiaBinding>,
) -> Result<AxObservationRaw, BackendError> {
    // A request may have waited behind a blocking provider. Never start a
    // stale walk, or continue traversing after ownership or input changes.
    if let Some(guard) = binding {
        guard.validate(hwnd, GuardScope::Target)?;
    }
    let root = unsafe {
        automation
            .ElementFromHandle(hwnd)
            .map_err(|e| BackendError::internal(format!("UIA ElementFromHandle failed: {e}")))?
    };
    let walker = unsafe {
        automation
            .ControlViewWalker()
            .map_err(|e| BackendError::internal(format!("UIA ControlViewWalker failed: {e}")))?
    };

    let mut nodes = Vec::new();
    let max_nodes = 512usize;
    let mut stack: Vec<(IUIAutomationElement, Option<String>, i64, usize, String)> =
        vec![(root, None, 0, 0, "0".to_string())];

    while let Some((elem, parent_key, index, depth, path_key)) = stack.pop() {
        if nodes.len() >= max_nodes {
            break;
        }
        if let Some(guard) = binding {
            guard.validate(hwnd, GuardScope::Lease)?;
            verify_uia_owner(&elem, hwnd, guard.pid, depth == 0)?;
        }
        let name = unsafe { elem.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
        let role = unsafe {
            elem.CurrentLocalizedControlType()
                .map(|b| b.to_string())
                .unwrap_or_else(|_| "control".to_string())
        };
        let is_password = unsafe { elem.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(true) };
        let redacted = is_secure_field(&role, &name, is_password);
        let enabled = unsafe { elem.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true) };
        let focused = unsafe {
            elem.CurrentHasKeyboardFocus()
                .map(|b| b.as_bool())
                .unwrap_or(false)
        };
        let bounds = unsafe {
            elem.CurrentBoundingRectangle().ok().and_then(|r| {
                let w = (r.right - r.left).max(0) as f64;
                let h = (r.bottom - r.top).max(0) as f64;
                if w > 0.0 && h > 0.0 {
                    Some(Rect {
                        x: r.left as f64,
                        y: r.top as f64,
                        width: w,
                        height: h,
                    })
                } else {
                    None
                }
            })
        };

        let mut actions = vec!["focus".to_string()];
        let mut value = None;
        if !redacted {
            if let Ok(vp) = unsafe { elem.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
                value = unsafe { vp.CurrentValue().ok().map(|b| b.to_string()) };
                actions.push("set_value".to_string());
            }
            if unsafe { elem.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId).is_ok() } {
                actions.push("press".to_string());
            }
        }

        let key = match uia_identity(&elem, hwnd) {
            Some(id) => format!("{path_key}#{id}"),
            None => path_key.clone(),
        };
        nodes.push(RawAxNode {
            stable_key: key.clone(),
            parent_stable_key: parent_key,
            index,
            role,
            name,
            value,
            enabled,
            focused,
            bounds,
            actions,
            redacted,
        });

        if depth < max_depth {
            let mut children = Vec::new();
            let mut child_opt = unsafe { walker.GetFirstChildElement(&elem).ok() };
            let mut idx = 0i64;
            while let Some(child) = child_opt {
                if let Some(guard) = binding {
                    guard.validate(hwnd, GuardScope::Lease)?;
                }
                let next = unsafe { walker.GetNextSiblingElement(&child).ok() };
                children.push((child, idx));
                idx += 1;
                child_opt = next;
                if idx >= 128 {
                    break;
                }
            }
            for (child, cidx) in children.into_iter().rev() {
                let child_key = format!("{path_key}.{cidx}");
                stack.push((child, Some(key.clone()), cidx, depth + 1, child_key));
            }
        }
    }

    if let Some(guard) = binding {
        guard.validate(hwnd, GuardScope::Target)?;
    }
    Ok(AxObservationRaw {
        nodes,
        window_title: Some(window_title(hwnd)),
        window_bounds: window_rect(hwnd),
    })
}

fn perform_uia_action(
    automation: &IUIAutomation,
    hwnd: HWND,
    stable_key: &str,
    ax_op: &str,
    value: Option<&str>,
    background: Option<&UiaBinding>,
) -> Result<IUIAutomationElement, BackendError> {
    if let Some(binding) = background {
        binding.validate(hwnd, GuardScope::Target)?;
    }
    let root = unsafe {
        automation
            .ElementFromHandle(hwnd)
            .map_err(|e| BackendError::internal(format!("UIA ElementFromHandle failed: {e}")))?
    };
    let walker = unsafe {
        automation
            .ControlViewWalker()
            .map_err(|e| BackendError::internal(format!("UIA ControlViewWalker failed: {e}")))?
    };

    // Walk deterministic child path `0.2.1` from root.
    let (path, observed_id) = stable_key.split_once('#').unwrap_or((stable_key, ""));
    if let Some(binding) = background {
        verify_uia_owner(&root, hwnd, binding.pid, true)?;
        if observed_id.is_empty() || !matches!(ax_op, "press" | "set_value") {
            return Err(BackendError::unsupported("background requires an identified UIA control"));
        }
    }
    let mut current = root;
    for part in path.split('.').skip(1) {
        if let Some(binding) = background {
            binding.validate(hwnd, GuardScope::Lease)?;
        }
        let target_idx: usize = part
            .parse()
            .map_err(|_| BackendError::bad_request("invalid_ref", "malformed UIA path"))?;
        let mut child_opt = unsafe { walker.GetFirstChildElement(&current).ok() };
        let mut i = 0usize;
        let mut found = None;
        while let Some(child) = child_opt {
            if i == target_idx {
                found = Some(child);
                break;
            }
            if let Some(binding) = background {
                binding.validate(hwnd, GuardScope::Lease)?;
            }
            i += 1;
            child_opt = unsafe { walker.GetNextSiblingElement(&child).ok() };
        }
        current = found.ok_or_else(|| {
            BackendError::not_found("element_not_found", "UIA element no longer exists")
        })?;
        if let Some(binding) = background {
            verify_uia_owner(&current, hwnd, binding.pid, false)?;
        }
    }

    // Only real buttons and writable edits; do not use legacy MSAA default
    // actions, focus/raise, simulated input or a clipboard fallback. UIA
    // providers still own any application-level effects of an Invoke.
    let before_mutation = || -> Result<(), BackendError> {
        let Some(binding) = background else {
            return Ok(());
        };
        binding.validate(hwnd, GuardScope::Lease)?;
        unsafe {
            let control = current.CurrentControlType().map_err(|_| uia_mismatch())?;
            if !current.CurrentIsEnabled().is_ok_and(|v| v.as_bool())
                || (ax_op == "press" && control != UIA_ButtonControlTypeId)
                || (ax_op == "set_value" && control != UIA_EditControlTypeId)
            {
                return Err(BackendError::unsupported("unsupported background UIA control"));
            }
            let name = current.CurrentName().map_err(|_| uia_mismatch())?.to_string();
            let role = current.CurrentLocalizedControlType().map_err(|_| uia_mismatch())?.to_string();
            if is_secure_field(&role, &name, !current.CurrentIsPassword().is_ok_and(|v| !v.as_bool())) {
                return Err(BackendError::forbidden("secure_input_denied", "protected UIA control"));
            }
            if uia_identity(&current, hwnd).as_deref() != Some(observed_id) {
                return Err(uia_mismatch());
            }
            verify_uia_owner(&current, hwnd, binding.pid, false)?;
        }
        binding.validate(hwnd, GuardScope::Target)
    };
    let is_password = unsafe { current.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(true) };
    if is_password {
        return Err(BackendError::forbidden(
            "secure_input_denied",
            "refused UIA action on password control",
        ));
    }

    match ax_op {
        "press" => {
            let invoke = unsafe {
                current
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    .map_err(|_| {
                        BackendError::bad_request(
                            "ax_action_unsupported",
                            "element does not support InvokePattern",
                        )
                    })?
            };
            before_mutation()?;
            unsafe {
                invoke
                    .Invoke()
                    .map_err(|e| BackendError::internal(format!("UIA Invoke failed: {e}")))?;
            }
        }
        "set_value" => {
            let text = value.unwrap_or("");
            let vp = unsafe {
                current
                    .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .map_err(|_| {
                        BackendError::bad_request(
                            "ax_action_unsupported",
                            "element does not support ValuePattern",
                        )
                    })?
            };
            if background.is_some() && !unsafe { vp.CurrentIsReadOnly() }.is_ok_and(|v| !v.as_bool()) {
                return Err(BackendError::unsupported("background UIA edit is read-only"));
            }
            let bstr = windows::core::BSTR::from(text);
            before_mutation()?;
            unsafe {
                vp.SetValue(&bstr)
                    .map_err(|e| BackendError::internal(format!("UIA SetValue failed: {e}")))?;
            }
        }
        "focus" | "raise" => unsafe {
            let _ = current.SetFocus();
        },
        other => {
            return Err(BackendError::unsupported(format!(
                "ax_op {other:?} is not supported on Windows UIA"
            )));
        }
    }

    Ok(current)
}

// Invoke may move or remove a control. Only the invoked element, still in
// its original process and window *after* success, can supply a point. Pin
// the client rect on both sides of the lookup and again on every paint.
fn control_cue(
    element: &IUIAutomationElement,
    hwnd: HWND,
    stable_key: &str,
    binding: &UiaBinding,
) -> Option<ControlCue> {
    let (_, identity) = stable_key.split_once('#')?;
    binding.validate(hwnd, GuardScope::Target).ok()?;
    verify_uia_owner(element, hwnd, binding.pid, false).ok()?;
    if uia_identity(element, hwnd).as_deref() != Some(identity)
        || unsafe { element.CurrentIsOffscreen().ok()? }.as_bool()
    {
        return None;
    }
    binding.validate(hwnd, GuardScope::Lease).ok()?;
    let client = || unsafe {
        let mut info = WINDOWINFO { cbSize: size_of::<WINDOWINFO>() as u32, ..Default::default() };
        GetWindowInfo(hwnd, &mut info).ok()?;
        let r = info.rcClient;
        Some([r.left, r.top, r.right, r.bottom])
    };
    let pane = client()?;
    let rect = unsafe { element.CurrentBoundingRectangle().ok()? };
    binding.validate(hwnd, GuardScope::Lease).ok()?;
    if client()? != pane || rect.right <= rect.left || rect.bottom <= rect.top {
        return None;
    }
    let x = (i64::from(rect.left) + i64::from(rect.right)) / 2;
    let y = (i64::from(rect.top) + i64::from(rect.bottom)) / 2;
    Some(ControlCue { point: (x, y), pane })
}

fn capture_hwnd_gdi(hwnd: HWND, scale: Option<f64>) -> Result<CapturedFrame, BackendError> {
    let rect = window_rect(hwnd)
        .ok_or_else(|| BackendError::not_found("window_not_visible", "window has empty bounds"))?;
    let width = rect.width.round() as i32;
    let height = rect.height.round() as i32;
    if width <= 0 || height <= 0 {
        return Err(BackendError::bad_request("invalid_bounds", "window bounds empty"));
    }

    unsafe {
        let src_dc = GetWindowDC(hwnd);
        if src_dc.is_invalid() {
            return Err(BackendError::internal("GetWindowDC failed"));
        }
        let mem_dc = CreateCompatibleDC(src_dc);
        let bmp = CreateCompatibleBitmap(src_dc, width, height);
        let old = SelectObject(mem_dc, bmp);

        // Prefer PrintWindow(PW_RENDERFULLCONTENT) so DWM/Electron hardware-accelerated
        // windows do not capture black; fall back to BitBlt for legacy GDI windows.
        let blit_ok = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool()
            || BitBlt(mem_dc, 0, 0, width, height, src_dc, 0, 0, SRCCOPY).is_ok();

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = if blit_ok {
            GetDIBits(
                mem_dc,
                bmp,
                0,
                height as u32,
                Some(bgra.as_mut_ptr() as *mut _),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        // Immediate Tier-1 teardown: zero persistent capture surface.
        SelectObject(mem_dc, old);
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(hwnd, src_dc);

        if lines == 0 {
            return Err(BackendError::internal("GDI window capture returned 0 scanlines"));
        }

        // Convert BGRA -> RGBA with opaque alpha.
        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }

        let (mv_w, mv_h, final_rgba) = if let Some(s) = scale {
            scale_rgba(width as u32, height as u32, &bgra, s)
        } else {
            (width as u32, height as u32, bgra)
        };

        let png_base64 = encode_rgba_png_base64(mv_w, mv_h, &final_rgba)?;
        Ok(CapturedFrame {
            geometry: FrameGeometry::new(width as i64, height as i64, mv_w as i64, mv_h as i64),
            png_base64,
            window_bounds: Some(rect),
            window_title: Some(window_title(hwnd)),
        })
    }
}

fn to_abs_virtual_coord(x: i64, y: i64) -> (i32, i32) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN) as i64;
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN) as i64;
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1) as i64;
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1) as i64;
        let nx = (((x - vx) * 65535) / (vw - 1).max(1)).clamp(0, 65535) as i32;
        let ny = (((y - vy) * 65535) / (vh - 1).max(1)).clamp(0, 65535) as i32;
        (nx, ny)
    }
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), BackendError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(BackendError::internal(format!(
            "SendInput delivered {sent} of {} events (possible UIPI elevation mismatch)",
            inputs.len()
        )));
    }
    Ok(())
}

fn mouse_input(dx: i32, dy: i32, data: u32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn vk_input(vk: VIRTUAL_KEY, key_up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if key_up { KEYEVENTF_KEYUP } else { Default::default() },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn canonical_key_to_vk(key: &str) -> Result<VIRTUAL_KEY, BackendError> {
    let k = key.to_ascii_lowercase();
    let vk = match k.as_str() {
        "meta" => VK_LWIN,
        "ctrl" => VK_CONTROL,
        "alt" => VK_MENU,
        "shift" => VK_SHIFT,
        "enter" => VK_RETURN,
        "esc" => VK_ESCAPE,
        "tab" => VK_TAB,
        "space" => VK_SPACE,
        "backspace" => VK_BACK,
        "delete" => VK_DELETE,
        "up" => VK_UP,
        "down" => VK_DOWN,
        "left" => VK_LEFT,
        "right" => VK_RIGHT,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" => VK_PRIOR,
        "pagedown" => VK_NEXT,
        other => {
            if let Some(rest) = other.strip_prefix('f') {
                if let Ok(n) = rest.parse::<u16>() {
                    if (1..=24).contains(&n) {
                        return Ok(VIRTUAL_KEY(VK_F1.0 + (n - 1)));
                    }
                }
            }
            if other.len() == 1 {
                let b = other.as_bytes()[0].to_ascii_uppercase();
                if b.is_ascii_alphanumeric() {
                    return Ok(VIRTUAL_KEY(b as u16));
                }
            }
            return Err(BackendError::bad_request(
                "invalid_key",
                format!("unsupported Windows virtual key mapping for {key:?}"),
            ));
        }
    };
    Ok(vk)
}

fn set_clipboard_unicode(text: &str) -> Result<(), BackendError> {
    let wide = to_wide(text);
    let byte_len = wide.len() * 2;
    unsafe {
        OpenClipboard(HWND::default())
            .map_err(|e| BackendError::internal(format!("OpenClipboard failed: {e}")))?;
        let _ = EmptyClipboard();
        let hmem = GlobalAlloc(GMEM_MOVEABLE, byte_len)
            .map_err(|e| {
                let _ = CloseClipboard();
                BackendError::internal(format!("GlobalAlloc failed: {e}"))
            })?;
        let ptr = GlobalLock(hmem) as *mut u16;
        if ptr.is_null() {
            let _ = CloseClipboard();
            return Err(BackendError::internal("GlobalLock returned null"));
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
        let _ = GlobalUnlock(hmem);
        let res = SetClipboardData(
            CF_UNICODETEXT_FMT,
            windows::Win32::Foundation::HANDLE(hmem.0),
        );
        let _ = CloseClipboard();
        res.map_err(|e| BackendError::internal(format!("SetClipboardData failed: {e}")))?;
    }
    Ok(())
}

fn button_flags(button: &str) -> (windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS, windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) {
    match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    }
}

fn run_hud_window_thread(
    ready_tx: mpsc::Sender<Result<(isize, isize), String>>,
    pending_hotkey: Arc<Mutex<Option<PendingHotkeyUpdate>>>,
    shortcut_callback: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
) {
    unsafe {
        let class_name = to_wide("LocalOperatorComputerHudClass");
        let wc = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(hud_wnd_proc),
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        RegisterClassExW(&wc);

        let mut work = RECT::default();
        let _ = SystemParametersInfoW(
            SPI_GETWORKAREA,
            0,
            Some(&mut work as *mut _ as *mut _),
            Default::default(),
        );
        let work_w = (work.right - work.left).max(400);
        let pill_w = 352.min(work_w - 24);
        let pill_h = 40;
        let pill_x = work.left + (work_w - pill_w) / 2;
        let pill_y = work.top + 8;

        let pill_title = to_wide("Local Operator Computer");
        let pill = match CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED,
            PCWSTR(class_name.as_ptr()),
            PCWSTR(pill_title.as_ptr()),
            WS_POPUP,
            pill_x,
            pill_y,
            pill_w,
            pill_h,
            None,
            None,
            None,
            None,
        ) {
            Ok(h) => h,
            Err(e) => {
                let _ = ready_tx.send(Err(format!("CreateWindowExW pill failed: {e}")));
                return;
            }
        };

        let _ = SetLayeredWindowAttributes(pill, COLORREF(0), 245, LWA_ALPHA);
        let rgn = CreateRoundRectRgn(0, 0, pill_w + 1, pill_h + 1, 40, 40);
        let _ = SetWindowRgn(pill, rgn, true);

        let answer_title = to_wide("Local Operator Computer Answer");
        let answer = match CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED,
            PCWSTR(class_name.as_ptr()),
            PCWSTR(answer_title.as_ptr()),
            WS_POPUP,
            pill_x,
            pill_y + pill_h + 8,
            pill_w,
            64,
            None,
            None,
            None,
            None,
        ) {
            Ok(h) => h,
            Err(e) => {
                let _ = DestroyWindow(pill);
                let _ = ready_tx.send(Err(format!("CreateWindowExW answer failed: {e}")));
                return;
            }
        };
        // Native UX spec §2: #0D0E11 at 90% fill only (230/255).
        let _ = SetLayeredWindowAttributes(answer, COLORREF(0), 230, LWA_ALPHA);
        let a_rgn = CreateRoundRectRgn(0, 0, pill_w + 1, 65, 24, 24);
        let _ = SetWindowRgn(answer, a_rgn, true);

        // Register Ctrl+Space default shortcut (never Alt+Space on Windows).
        let _ = RegisterHotKey(
            pill,
            HOTKEY_ID_SUMMON,
            MOD_CONTROL | MOD_NOREPEAT,
            VK_SPACE.0 as u32,
        );

        let _ = ready_tx.send(Ok((pill.0 as isize, answer.0 as isize)));

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            if msg.message == WM_HOTKEY {
                let _ = SetWindowPos(
                    pill,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
                if let Some(cb) = shortcut_callback.lock().ok().and_then(|g| g.clone()) {
                    cb();
                }
            } else if msg.message == WM_HUD_HOTKEY {
                if let Some(update) = pending_hotkey.lock().ok().and_then(|mut g| g.take()) {
                    let _ = UnregisterHotKey(pill, HOTKEY_ID_SUMMON);
                    let outcome = if update.enabled {
                        match RegisterHotKey(
                            pill,
                            HOTKEY_ID_SUMMON,
                            update.modifiers | MOD_NOREPEAT,
                            update.vk,
                        ) {
                            Ok(()) => Ok(true),
                            Err(e) => Err(format!("RegisterHotKey failed: {e}")),
                        }
                    } else {
                        Ok(false)
                    };
                    let _ = update.reply.send(outcome);
                }
                continue;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = UnregisterHotKey(pill, HOTKEY_ID_SUMMON);
    }
}

unsafe extern "system" fn hud_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_HUD_UPDATE => {
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
            LRESULT(0)
        }
        WM_HUD_HIDE => {
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_HIDEWINDOW,
            );
            LRESULT(0)
        }
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut ps);
            let mut rc = RECT::default();
            let _ = GetWindowRect(hwnd, &mut rc);
            let local = RECT {
                left: 0,
                top: 0,
                right: rc.right - rc.left,
                bottom: rc.bottom - rc.top,
            };
            // Solid dark palette per spec: #191B20 pill / #0D0E11 answer card, 1px white 12% edge.
            let is_answer = (local.bottom - local.top) > 40;
            let bg_color = if is_answer {
                COLORREF(0x0011_0E0D) // BGR for #0D0E11
            } else {
                COLORREF(0x0020_1B19) // BGR for #191B20
            };
            let brush = CreateSolidBrush(bg_color);
            FillRect(hdc, &local, brush);
            let pen = CreatePen(PS_SOLID, 1, COLORREF(0x0033_353A));
            let old_pen = SelectObject(hdc, pen);
            let _ = RoundRect(
                hdc,
                0,
                0,
                local.right - 1,
                local.bottom - 1,
                if is_answer { 24 } else { 40 },
                if is_answer { 24 } else { 40 },
            );
            SelectObject(hdc, old_pen);
            let _ = DeleteObject(pen);
            let _ = DeleteObject(brush);

            let _ = SetBkMode(hdc, TRANSPARENT);
            let _ = SetTextColor(hdc, COLORREF(0x00FF_FFFF));
            let mut label = to_wide("Ask or give an instruction...");
            let label_end = label.len().saturating_sub(1); // Exclude the trailing NUL from DrawTextW.
            let mut text_rc = RECT {
                left: 36,
                top: 4,
                right: (local.right - 36).max(40),
                bottom: local.bottom - 4,
            };
            let _ = DrawTextW(
                hdc,
                &mut label[..label_end],
                &mut text_rc,
                if is_answer {
                    DT_LEFT | DT_WORDBREAK
                } else {
                    DT_LEFT | DT_VCENTER | DT_SINGLELINE
                },
            );
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        WM_DESTROY => LRESULT(0),
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn spawn_wasapi_mic_guard(stop_rx: mpsc::Receiver<()>) {
    // Strictly bounded lifetime: acquires the default WASAPI capture endpoint only
    // while Continuous Listening is toggled ON, and releases COM/IAudioClient
    // immediately when `stop_rx` triggers so zero idle mic handle remains open.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let client_opt: Option<IAudioClient> =
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .ok()
                .and_then(|en| en.GetDefaultAudioEndpoint(eCapture, eConsole).ok())
                .and_then(|dev| dev.Activate::<IAudioClient>(CLSCTX_ALL, None).ok());
        if let Some(ref client) = client_opt {
            if let Ok(mix_fmt) = client.GetMixFormat() {
                let _ = client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    0,
                    1_000_000, // 100ms buffer
                    0,
                    mix_fmt,
                    None,
                );
                let _ = client.Start();
            }
        }
        let _ = stop_rx.recv();
        if let Some(client) = client_opt {
            let _ = client.Stop();
            drop(client);
        }
        CoUninitialize();
    }
}

const UIA_ACTION_TIMEOUT: Duration = Duration::from_secs(5);

impl WindowsBackend {
    fn observe_with_binding(
        &self,
        target: &Target,
        max_depth: Option<usize>,
        binding: Option<Arc<UiaBinding>>,
    ) -> Result<AxObservationRaw, BackendError> {
        if let Some(guard) = &binding {
            (guard.check)(GuardScope::Target)?;
        }
        let (hwnd, _) = resolve_target_hwnd(target)?;
        if let Some(guard) = &binding {
            guard.validate(hwnd, GuardScope::Lease)?;
        }
        let (reply_tx, reply_rx) = mpsc::channel();
        self.uia_tx
            .lock()
            .unwrap()
            .send(UiaRequest::Observe {
                hwnd: hwnd.0 as isize,
                max_depth: max_depth.unwrap_or(8).min(24),
                binding,
                reply: reply_tx,
            })
            .map_err(|_| BackendError::internal("UIA worker channel closed"))?;
        reply_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| BackendError::internal("UIA observation timed out"))?
    }

    fn execute_semantic(
        &self,
        target: &Target,
        action: &ResolvedAction,
        binding: Option<Arc<UiaBinding>>,
    ) -> SemanticResult {
        match action {
            ResolvedAction::AxAction { target: ax_target, stable_key, ax_op, value, .. } => {
                let (hwnd, app) = resolve_target_hwnd(ax_target)?;
                if let Some(guard) = binding.as_deref().filter(|b| b.background) {
                    if app.pid != Some(guard.pid)
                        || ax_target != target
                        || ax_target.window_id.is_none()
                        || !matches!(ax_op.as_str(), "press" | "set_value")
                    {
                        return Err(uia_mismatch());
                    }
                }
                let key = stable_key
                    .clone()
                    .ok_or_else(|| BackendError::not_found("element_not_found", "no UIA path for ref"))?;
                let (reply_tx, reply_rx) = mpsc::channel();
                let (cue_tx, cue_rx) = mpsc::channel();
                let deadline = Instant::now() + UIA_ACTION_TIMEOUT;
                self.uia_tx
                    .lock()
                    .unwrap()
                    .send(UiaRequest::PerformAction {
                        hwnd: hwnd.0 as isize,
                        stable_key: key,
                        ax_op: ax_op.clone(),
                        value: value.clone(),
                        binding,
                        reply: reply_tx,
                        cue: cue_tx,
                    })
                    .map_err(|_| BackendError::internal("UIA worker channel closed"))?;
                let details = reply_rx
                    .recv_timeout(UIA_ACTION_TIMEOUT)
                    .map_err(|_| BackendError::internal("UIA action timed out"))??;
                let cue = cue_rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok();
                Ok((details, cue))
            }
            ResolvedAction::WaitUntil { target: wt_target, until, match_expr, timeout_ms } => {
                let deadline = Instant::now() + Duration::from_millis(*timeout_ms);
                let check = || -> Result<(), BackendError> {
                    if let Some(guard) = &binding {
                        if wt_target != target {
                            return Err(uia_mismatch());
                        }
                        (guard.check)(GuardScope::Target)?;
                    }
                    Ok(())
                };
                while Instant::now() < deadline {
                    check()?;
                    if until == "window_title" {
                        if let Ok((hwnd, _)) = resolve_target_hwnd(wt_target) {
                            if let Some(guard) = &binding {
                                guard.validate(hwnd, GuardScope::Lease)?;
                            }
                            let title = window_title(hwnd);
                            check()?;
                            if match_expr.as_deref().is_none_or(|m| title.contains(m)) {
                                return Ok((json!({ "matched": true, "title": title }), None));
                            }
                        }
                    } else {
                        let result = self.observe_with_binding(wt_target, Some(6), binding.clone());
                        check()?;
                        match result {
                            // Never turn an ownership failure into another poll.
                            Err(err) if err.code != "internal_error" => return Err(err),
                            Ok(obs) if until != "element_present" || match_expr.as_deref().is_some_and(|m| {
                                obs.nodes.iter().any(|n| n.name.contains(m))
                            }) => return Ok((json!({ "matched": true }), None)),
                            _ => {}
                        }
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                check()?;
                Err(BackendError::conflict(
                    "wait_timeout",
                    format!("wait_until {until:?} timed out after {timeout_ms} ms"),
                    true,
                ))
            }
            _ => Err(BackendError::unsupported("not a semantic action")),
        }
    }
}

impl ComputerBackend for WindowsBackend {
    fn supports_background_ax(&self) -> bool {
        true
    }

    fn execute_background_action(
        &self,
        target: &Target,
        pid: u32,
        action: &ResolvedAction,
        check: crate::backend::BackgroundCheck,
    ) -> SemanticResult {
        let binding = UiaBinding::new(pid, action, check, true);
        self.execute_semantic(target, action, Some(binding))
    }

    fn execute_foreground_semantic(
        &self,
        target: &Target,
        pid: Option<u32>,
        action: &ResolvedAction,
        check: crate::backend::BackgroundCheck,
    ) -> SemanticResult {
        let binding = UiaBinding::new(pid.unwrap_or_default(), action, check, false);
        self.execute_semantic(target, action, Some(binding))
    }

    fn status_snapshot(&self) -> StatusSnapshot {
        let windows = enumerate_visible_windows();
        let frontmost_app_id = windows
            .iter()
            .find(|(_, info)| info.frontmost)
            .map(|(_, info)| info.app_id.clone());

        StatusSnapshot {
            capabilities: vec![
                "ax".to_string(),
                "ax_diff".to_string(),
                "background_ax".to_string(),
                "window_screenshot".to_string(),
                "input".to_string(),
                "batch".to_string(),
                "lease".to_string(),
                "permissions_guide".to_string(),
                "hud".to_string(),
                "voice".to_string(),
                "cursor".to_string(),
            ],
            permissions: PermissionsSnapshot {
                accessibility: PermissionState::Granted,
                screen_recording: PermissionState::Granted,
                microphone: PermissionState::Unknown,
                input: PermissionState::Granted,
            },
            frontmost_app_id,
            displays: enumerate_displays(),
        }
    }

    fn list_apps(&self) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let items = enumerate_visible_windows();
        let focused = items
            .iter()
            .find(|(_, info)| info.frontmost)
            .and_then(|(_, info)| info.windows.first().map(|w| w.window_id.clone()));
        Ok((items.into_iter().map(|(_, info)| info).collect(), focused))
    }

    fn focus_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let (hwnd, _) = resolve_target_hwnd(target)?;
        unsafe {
            let _ = ShowWindow(hwnd, SW_RESTORE);
            let _ = SetForegroundWindow(hwnd);
        }
        self.list_apps()
    }

    fn launch_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let validated = validate_launch_app_id(&target.app_id)
            .map_err(|d| BackendError::bad_request(d.code, d.reason))?;
        shell_execute_open(validated)?;
        self.list_apps()
    }

    fn observe_ax(
        &self,
        target: &Target,
        max_depth: Option<usize>,
    ) -> Result<AxObservationRaw, BackendError> {
        self.observe_with_binding(target, max_depth, None)
    }

    fn observe_bound_ax(
        &self,
        target: &Target,
        max_depth: Option<usize>,
        pid: u32,
        check: crate::backend::BackgroundCheck,
    ) -> Result<AxObservationRaw, BackendError> {
        let binding = UiaBinding {
            pid, check, deadline: Instant::now() + UIA_ACTION_TIMEOUT, background: true, waiting: false,
        };
        self.observe_with_binding(target, max_depth, Some(Arc::new(binding)))
    }

    fn capture_window_screenshot(
        &self,
        target: &Target,
        scale: Option<f64>,
    ) -> Result<CapturedFrame, BackendError> {
        let (hwnd, _) = resolve_target_hwnd(target)?;
        capture_hwnd_gdi(hwnd, scale)
    }

    fn execute_action(
        &self,
        target: &Target,
        action: &ResolvedAction,
    ) -> Result<Value, BackendError> {
        match action {
            ResolvedAction::Click {
                native_x,
                native_y,
                button,
                modifiers,
            } => {
                let (ax, ay) = to_abs_virtual_coord(*native_x, *native_y);
                let (down, up) = button_flags(button);
                let mod_vks: Vec<VIRTUAL_KEY> = modifiers
                    .iter()
                    .map(|m| canonical_key_to_vk(m))
                    .collect::<Result<_, _>>()?;
                let mut seq = Vec::new();
                for &vk in &mod_vks {
                    seq.push(vk_input(vk, false));
                }
                seq.push(mouse_input(
                    ax,
                    ay,
                    0,
                    MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                ));
                seq.push(mouse_input(ax, ay, 0, down));
                seq.push(mouse_input(ax, ay, 0, up));
                for &vk in mod_vks.iter().rev() {
                    seq.push(vk_input(vk, true));
                }
                send_inputs(&seq)?;
                self.mark_synthetic_input();
                Ok(json!({ "native_x": native_x, "native_y": native_y }))
            }
            ResolvedAction::DoubleClick {
                native_x,
                native_y,
                button,
                modifiers,
            } => {
                let single = ResolvedAction::Click {
                    native_x: *native_x,
                    native_y: *native_y,
                    button: button.clone(),
                    modifiers: modifiers.clone(),
                };
                self.execute_action(target, &single)?;
                thread::sleep(Duration::from_millis(40));
                self.execute_action(target, &single)?;
                Ok(json!({ "native_x": native_x, "native_y": native_y, "clicks": 2 }))
            }
            ResolvedAction::Drag {
                start_x,
                start_y,
                end_x,
                end_y,
                button,
                duration_ms,
                modifiers,
            } => {
                let (down, up) = button_flags(button);
                let mod_vks: Vec<VIRTUAL_KEY> = modifiers
                    .iter()
                    .map(|m| canonical_key_to_vk(m))
                    .collect::<Result<_, _>>()?;
                let (sx, sy) = to_abs_virtual_coord(*start_x, *start_y);
                let mut begin = Vec::new();
                for &vk in &mod_vks {
                    begin.push(vk_input(vk, false));
                }
                begin.push(mouse_input(
                    sx,
                    sy,
                    0,
                    MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                ));
                begin.push(mouse_input(sx, sy, 0, down));
                send_inputs(&begin)?;
                self.mark_synthetic_input();

                let steps = ((*duration_ms) / 16).clamp(4, 60);
                let step_sleep = Duration::from_millis((*duration_ms / steps).max(5));
                for step in 1..=steps {
                    let t = step as f64 / steps as f64;
                    let ix = (*start_x as f64 + (*end_x - *start_x) as f64 * t).round() as i64;
                    let iy = (*start_y as f64 + (*end_y - *start_y) as f64 * t).round() as i64;
                    let (ax, ay) = to_abs_virtual_coord(ix, iy);
                    send_inputs(&[mouse_input(
                        ax,
                        ay,
                        0,
                        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    )])?;
                    self.mark_synthetic_input();
                    thread::sleep(step_sleep);
                }

                let (ex, ey) = to_abs_virtual_coord(*end_x, *end_y);
                let mut finish = vec![mouse_input(ex, ey, 0, up)];
                for &vk in mod_vks.iter().rev() {
                    finish.push(vk_input(vk, true));
                }
                send_inputs(&finish)?;
                self.mark_synthetic_input();
                Ok(json!({ "start": [start_x, start_y], "end": [end_x, end_y] }))
            }
            ResolvedAction::Scroll {
                native_x,
                native_y,
                delta_x,
                delta_y,
                ..
            } => {
                let (ax, ay) = to_abs_virtual_coord(*native_x, *native_y);
                let mut seq = vec![mouse_input(
                    ax,
                    ay,
                    0,
                    MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                )];
                if *delta_y != 0 {
                    seq.push(mouse_input(
                        0,
                        0,
                        (*delta_y * 120) as i32 as u32,
                        MOUSEEVENTF_WHEEL,
                    ));
                }
                if *delta_x != 0 {
                    seq.push(mouse_input(
                        0,
                        0,
                        (*delta_x * 120) as i32 as u32,
                        MOUSEEVENTF_HWHEEL,
                    ));
                }
                send_inputs(&seq)?;
                self.mark_synthetic_input();
                Ok(json!({ "delta_x": delta_x, "delta_y": delta_y }))
            }
            ResolvedAction::Type { text } => {
                let mut seq = Vec::new();
                for unit in text.encode_utf16() {
                    seq.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wVk: VIRTUAL_KEY(0),
                                wScan: unit,
                                dwFlags: KEYEVENTF_UNICODE,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                    seq.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wVk: VIRTUAL_KEY(0),
                                wScan: unit,
                                dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    });
                }
                send_inputs(&seq)?;
                self.mark_synthetic_input();
                Ok(json!({ "chars": text.chars().count() }))
            }
            ResolvedAction::Key { keys } => {
                let vks: Vec<VIRTUAL_KEY> = keys
                    .iter()
                    .map(|k| canonical_key_to_vk(k))
                    .collect::<Result<_, _>>()?;
                let mut seq = Vec::with_capacity(vks.len() * 2);
                for &vk in &vks {
                    seq.push(vk_input(vk, false));
                }
                for &vk in vks.iter().rev() {
                    seq.push(vk_input(vk, true));
                }
                send_inputs(&seq)?;
                self.mark_synthetic_input();
                Ok(json!({ "keys": keys }))
            }
            ResolvedAction::PasteText { text, keys } => {
                set_clipboard_unicode(text)?;
                self.execute_action(
                    target,
                    &ResolvedAction::Key {
                        keys: keys.clone(),
                    },
                )
            }
            ResolvedAction::Wait { duration_ms } => {
                thread::sleep(Duration::from_millis(*duration_ms));
                Ok(json!({ "waited_ms": duration_ms }))
            }
            ResolvedAction::AxAction { .. } | ResolvedAction::WaitUntil { .. } => {
                self.execute_semantic(target, action, None).map(|(details, _)| details)
            }
        }
    }

    fn permissions_guide(
        &self,
        permission: &str,
        open: bool,
    ) -> Result<PermissionGuideOutcome, BackendError> {
        let (uri, instructions) = match permission {
            "microphone" => (
                "ms-settings:privacy-microphone",
                "Open Windows Settings -> Privacy & security -> Microphone and allow desktop apps.",
            ),
            "accessibility" => (
                "ms-settings:easeofaccess",
                "Windows UI Automation is enabled by default for standard desktop apps (elevated admin windows remain protected by UIPI).",
            ),
            "screen_recording" => (
                "ms-settings:privacy-graphics",
                "Window-scoped screenshots are permitted on Windows without extra consent prompts.",
            ),
            _ => (
                "ms-settings:privacy",
                "Review Windows privacy settings for Local Operator Computer.",
            ),
        };
        let mut opened = false;
        if open {
            opened = shell_execute_open(uri).is_ok();
        }
        Ok(PermissionGuideOutcome {
            state: if permission == "microphone" {
                PermissionState::Unknown
            } else {
                PermissionState::Granted
            },
            opened,
            restart_required: false,
            instructions: instructions.to_string(),
        })
    }

    fn hud_show(&self, binding_id: &str) -> Result<bool, BackendError> {
        let (pill, _) = self.ensure_hud_windows()?;
        {
            let mut hud = self.hud.lock().unwrap();
            hud.visible = true;
            hud.binding_id = Some(binding_id.to_string());
        }
        unsafe {
            let _ = PostMessageW(HWND(pill as *mut _), WM_HUD_UPDATE, WPARAM(0), LPARAM(0));
        }
        Ok(true)
    }

    fn hud_hide(&self, _binding_id: &str) -> Result<bool, BackendError> {
        let (pill, answer) = {
            let mut hud = self.hud.lock().unwrap();
            hud.visible = false;
            (hud.pill_hwnd, hud.answer_hwnd)
        };
        unsafe {
            if pill != 0 {
                let _ = PostMessageW(HWND(pill as *mut _), WM_HUD_HIDE, WPARAM(0), LPARAM(0));
            }
            if answer != 0 {
                let _ = PostMessageW(HWND(answer as *mut _), WM_HUD_HIDE, WPARAM(0), LPARAM(0));
            }
        }
        Ok(false)
    }

    fn hud_display(
        &self,
        binding_id: &str,
        _message_id: &str,
        text: &str,
    ) -> Result<bool, BackendError> {
        let (_pill, answer) = self.ensure_hud_windows()?;
        {
            let mut hud = self.hud.lock().unwrap();
            hud.binding_id = Some(binding_id.to_string());
            hud.answer_text = Some(text.to_string());
        }
        unsafe {
            let _ = PostMessageW(HWND(answer as *mut _), WM_HUD_UPDATE, WPARAM(0), LPARAM(0));
        }
        Ok(true)
    }

    fn voice_toggle(
        &self,
        enabled: bool,
        binding_id: &str,
    ) -> Result<(bool, Option<String>), BackendError> {
        let mut guard = self.mic_stop_tx.lock().unwrap();
        if enabled {
            if !self.mic_active.swap(true, Ordering::SeqCst) {
                let (tx, rx) = mpsc::channel();
                *guard = Some(tx);
                thread::Builder::new()
                    .name("lo-computer-wasapi".to_string())
                    .spawn(move || spawn_wasapi_mic_guard(rx))
                    .map_err(|e| {
                        self.mic_active.store(false, Ordering::SeqCst);
                        BackendError::internal(format!("failed to start WASAPI listener: {e}"))
                    })?;
            }
            Ok((true, Some(binding_id.to_string())))
        } else {
            self.mic_active.store(false, Ordering::SeqCst);
            if let Some(tx) = guard.take() {
                let _ = tx.send(());
            }
            Ok((false, Some(binding_id.to_string())))
        }
    }

    fn request_restart(&self, _reason: &str) -> Result<(), BackendError> {
        // Companion-only graceful restart trigger handled by parent Electron launcher.
        Ok(())
    }

    fn configure_shortcut(&self, shortcut: &str, enabled: bool) -> Result<bool, BackendError> {
        let (modifiers, vk) = if enabled {
            let parsed = parse_shortcut_chord(shortcut)
                .map_err(|msg| BackendError::bad_request("invalid_shortcut", msg))?;
            let mut mods = HOT_KEY_MODIFIERS(0);
            if parsed.ctrl {
                mods = mods | MOD_CONTROL;
            }
            if parsed.alt {
                mods = mods | MOD_ALT;
            }
            if parsed.shift {
                mods = mods | MOD_SHIFT;
            }
            if parsed.meta {
                mods = mods | MOD_WIN;
            }
            let vk = canonical_key_to_vk(&parsed.key)?.0 as u32;
            (mods, vk)
        } else {
            (HOT_KEY_MODIFIERS(0), 0)
        };

        let (pill, _) = self.ensure_hud_windows()?;
        let (reply_tx, reply_rx) = mpsc::channel();
        *self.pending_hotkey.lock().unwrap() = Some(PendingHotkeyUpdate {
            modifiers,
            vk,
            enabled,
            reply: reply_tx,
        });
        unsafe {
            let _ = PostMessageW(HWND(pill as *mut _), WM_HUD_HOTKEY, WPARAM(0), LPARAM(0));
        }
        reply_rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| BackendError::internal("timed out configuring Windows global hotkey"))?
            .map_err(|msg| BackendError::conflict("shortcut_taken", msg, false))
    }

    fn set_shortcut_callback(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        *self.shortcut_callback.lock().unwrap() = Some(callback);
    }

    fn on_lease_acquired(&self) {
        // Reset baseline on lease acquire so pre-lease human activity never falsely revokes the first /act.
        self.mark_synthetic_input();
    }

    fn take_physical_interruption(&self) -> bool {
        let cur = current_last_input_tick();
        let prev = self.last_synthetic_input_tick.load(Ordering::SeqCst);
        // Semantic work injects no input. Even a one-tick change must yield;
        // synthetic foreground input already updates the baseline explicitly.
        if cur == 0 || cur != prev {
            // Advance baseline immediately on trip so the latch clears cleanly after revocation.
            self.last_synthetic_input_tick.store(cur, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    fn is_secure_input_active(&self) -> bool {
        is_secure_desktop_active()
    }

    fn create_cursor_overlay_controller(
        &self,
    ) -> Arc<dyn crate::cursor::CursorOverlayController> {
        crate::cursor::create_default_cursor_controller()
    }
}
