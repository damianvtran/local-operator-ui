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
/// Default auto-hide TTL applied whenever a non-`hidden` cursor state omits `ttl_ms`.
pub const DEFAULT_CURSOR_TTL_MS: u64 = 4_000;

/// Platform-specific overlay rendering sink invoked whenever the cursor state changes.
pub trait CursorOverlayController: Send + Sync {
    /// Returns `true` when this controller renders a real visual desktop cursor overlay
    /// (or simulates one in headless tests), and `false` on platforms without a visual
    /// overlay renderer (such as Linux) so `/cursor/state` reports `supported: false, visible: false`.
    fn supports_visual_overlay(&self) -> bool {
        true
    }

    fn apply_snapshot(&self, snapshot: &CursorOverlaySnapshot);

    /// Explicitly hides any visual overlay window.
    fn hide(&self) {
        self.apply_snapshot(&InnerCursorState::hidden_snapshot(now_unix_s()));
    }
}

/// Headless / no-op overlay controller used in unit/contract tests and headless supported runs.
pub struct NoopCursorOverlayController;

impl CursorOverlayController for NoopCursorOverlayController {
    fn apply_snapshot(&self, _snapshot: &CursorOverlaySnapshot) {}
}

/// Honest non-rendering controller for platforms without a visual desktop cursor overlay
/// (e.g. Linux without a compositor overlay). Reports `supports_visual_overlay() == false`.
pub struct UnsupportedCursorOverlayController;

impl CursorOverlayController for UnsupportedCursorOverlayController {
    fn supports_visual_overlay(&self) -> bool {
        false
    }

    fn apply_snapshot(&self, _snapshot: &CursorOverlaySnapshot) {}

    fn hide(&self) {}
}

struct InnerCursorState {
    snapshot: CursorOverlaySnapshot,
    expires_at: Option<Instant>,
    generation: u64,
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
            generation: 0,
            history: VecDeque::with_capacity(MAX_HISTORY_ENTRIES),
        }
    }

    fn record_mode(&mut self, mode: CursorMode) {
        self.history.push_back(mode);
        while self.history.len() > MAX_HISTORY_ENTRIES {
            self.history.pop_front();
        }
    }

    fn expire_if_needed(&mut self) -> Option<(u64, CursorOverlaySnapshot)> {
        if let Some(deadline) = self.expires_at {
            if Instant::now() >= deadline {
                self.expires_at = None;
                if self.snapshot.mode != CursorMode::Hidden {
                    self.generation = self.generation.wrapping_add(1);
                    let snap = Self::hidden_snapshot(now_unix_s());
                    self.snapshot = snap.clone();
                    self.record_mode(CursorMode::Hidden);
                    return Some((self.generation, snap));
                }
            }
        }
        None
    }
}

struct SharedCursorState {
    inner: Mutex<InnerCursorState>,
    controller_lock: Mutex<()>,
    controller: Arc<dyn CursorOverlayController>,
}

impl SharedCursorState {
    /// Serializes controller updates and discards any stale update whose generation
    /// has already been superseded by a newer `apply`/`present`/`hide` call.
    fn sync_controller_for_generation(&self, expected_gen: u64, snapshot: &CursorOverlaySnapshot) {
        let _ctl_guard = self.controller_lock.lock().unwrap();
        let current_gen = self.inner.lock().unwrap().generation;
        if current_gen != expected_gen {
            return;
        }
        if snapshot.mode == CursorMode::Hidden || !snapshot.visible {
            self.controller.hide();
        } else {
            self.controller.apply_snapshot(snapshot);
        }
    }

    /// Proactively hides the overlay ONLY if `current_generation == expected_gen`,
    /// ensuring an earlier TTL timer can never hide a newer cursor presentation.
    fn expire_if_generation(&self, expected_gen: u64) -> bool {
        let transition = {
            let mut guard = self.inner.lock().unwrap();
            if guard.generation != expected_gen || guard.snapshot.mode == CursorMode::Hidden {
                None
            } else {
                guard.generation = guard.generation.wrapping_add(1);
                guard.expires_at = None;
                let hidden = InnerCursorState::hidden_snapshot(now_unix_s());
                guard.snapshot = hidden.clone();
                guard.record_mode(CursorMode::Hidden);
                Some((guard.generation, hidden))
            }
        };
        if let Some((hide_gen, hidden)) = transition {
            self.sync_controller_for_generation(hide_gen, &hidden);
            true
        } else {
            false
        }
    }
}

/// Thread-safe overlay state owned by `DaemonState` and exposed via `POST /cursor/state`.
pub struct CursorOverlayState {
    shared: Arc<SharedCursorState>,
}

impl CursorOverlayState {
    pub fn new(controller: Arc<dyn CursorOverlayController>) -> Self {
        Self {
            shared: Arc::new(SharedCursorState {
                inner: Mutex::new(InnerCursorState::new()),
                controller_lock: Mutex::new(()),
                controller,
            }),
        }
    }

    pub fn new_headless() -> Self {
        Self::new(Arc::new(NoopCursorOverlayController))
    }

    /// Whether the underlying platform controller renders a visual desktop overlay.
    pub fn is_supported(&self) -> bool {
        self.shared.controller.supports_visual_overlay()
    }

    /// Alias for `apply(...)` matching the cross-platform `present` / `hide` vocabulary.
    pub fn present(&self, params: CursorStateParams) -> CursorOverlaySnapshot {
        self.apply(params)
    }

    pub fn apply(&self, params: CursorStateParams) -> CursorOverlaySnapshot {
        let now = now_unix_s();
        let supported = self.is_supported();
        let active = params.mode != CursorMode::Hidden;
        let effective_ttl_ms = if active {
            match params.ttl_ms {
                None => Some(DEFAULT_CURSOR_TTL_MS),
                Some(0) => None,
                Some(ms) => Some(ms),
            }
        } else {
            None
        };
        let visible = active && supported;
        let snapshot = if active {
            CursorOverlaySnapshot {
                mode: params.mode,
                visible,
                x: params.x,
                y: params.y,
                display_id: params.display_id,
                label: params.label,
                ttl_ms: effective_ttl_ms,
                updated_at: now,
            }
        } else {
            InnerCursorState::hidden_snapshot(now)
        };
        let expires_at = effective_ttl_ms.map(|ms| Instant::now() + Duration::from_millis(ms));

        let generation = {
            let mut guard = self.shared.inner.lock().unwrap();
            guard.generation = guard.generation.wrapping_add(1);
            let gen = guard.generation;
            guard.snapshot = snapshot.clone();
            guard.expires_at = expires_at;
            guard.record_mode(snapshot.mode);
            gen
        };

        self.shared.sync_controller_for_generation(generation, &snapshot);

        // Schedule a generation-safe proactive expiry timer so overlays auto-hide
        // without waiting for a passive `/status` or `snapshot()` reader.
        if let Some(ttl_ms) = effective_ttl_ms {
            let weak = Arc::downgrade(&self.shared);
            let delay = Duration::from_millis(ttl_ms);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    tokio::time::sleep(delay).await;
                    if let Some(shared) = weak.upgrade() {
                        shared.expire_if_generation(generation);
                    }
                });
            } else {
                let _ = std::thread::Builder::new()
                    .name("lo-cursor-ttl".to_string())
                    .spawn(move || {
                        std::thread::sleep(delay);
                        if let Some(shared) = weak.upgrade() {
                            shared.expire_if_generation(generation);
                        }
                    });
            }
        }

        snapshot
    }

    pub fn expire_if_generation(&self, expected_gen: u64) -> bool {
        self.shared.expire_if_generation(expected_gen)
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
            let mut guard = self.shared.inner.lock().unwrap();
            let expired = guard.expire_if_needed();
            (guard.snapshot.clone(), expired)
        };
        if let Some((hide_gen, hidden_snap)) = expired {
            self.shared.sync_controller_for_generation(hide_gen, &hidden_snap);
        }
        snap
    }

    /// Recorded cursor mode transition sequence (oldest -> newest, bounded to 64).
    pub fn recent_modes(&self) -> Vec<CursorMode> {
        let (modes, expired) = {
            let mut guard = self.shared.inner.lock().unwrap();
            let expired = guard.expire_if_needed();
            (guard.history.iter().copied().collect(), expired)
        };
        if let Some((hide_gen, hidden_snap)) = expired {
            self.shared.sync_controller_for_generation(hide_gen, &hidden_snap);
        }
        modes
    }
}

/// Select the platform cursor overlay controller.
///
/// Honors `LOCAL_OPERATOR_COMPUTER_HEADLESS=1` (and test builds) so automated
/// tests NEVER create visible desktop windows. On Linux (which has no visual
/// compositor overlay renderer yet), always returns `LinuxCursorOverlayController`
/// with `supports_visual_overlay() == false`.
pub fn create_default_cursor_controller() -> Arc<dyn CursorOverlayController> {
    #[cfg(target_os = "linux")]
    {
        return Arc::new(linux_overlay::LinuxCursorOverlayController::new());
    }

    #[cfg(not(target_os = "linux"))]
    {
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
        #[cfg(not(target_os = "windows"))]
        {
            Arc::new(NoopCursorOverlayController)
        }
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
        fn supports_visual_overlay(&self) -> bool {
            true
        }

        fn hide(&self) {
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
        }

        fn apply_snapshot(&self, snapshot: &CursorOverlaySnapshot) {
            if !snapshot.visible || snapshot.mode == CursorMode::Hidden {
                self.hide();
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
        fn supports_visual_overlay(&self) -> bool {
            false
        }

        fn apply_snapshot(&self, snapshot: &CursorOverlaySnapshot) {
            if let Ok(mut guard) = self.last_applied.lock() {
                *guard = Some(snapshot.clone());
            }
        }

        fn hide(&self) {
            if let Ok(mut guard) = self.last_applied.lock() {
                *guard = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    struct RecordingCursorController {
        supported: bool,
        applied: Mutex<Vec<CursorOverlaySnapshot>>,
        hide_calls: AtomicUsize,
    }

    impl RecordingCursorController {
        fn new(supported: bool) -> Self {
            Self {
                supported,
                applied: Mutex::new(Vec::new()),
                hide_calls: AtomicUsize::new(0),
            }
        }

        fn hides(&self) -> usize {
            self.hide_calls.load(Ordering::SeqCst)
        }
    }

    impl CursorOverlayController for RecordingCursorController {
        fn supports_visual_overlay(&self) -> bool {
            self.supported
        }

        fn apply_snapshot(&self, snapshot: &CursorOverlaySnapshot) {
            self.applied.lock().unwrap().push(snapshot.clone());
        }

        fn hide(&self) {
            self.hide_calls.fetch_add(1, Ordering::SeqCst);
        }
    }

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

        std::thread::sleep(Duration::from_millis(45));
        let expired = state.snapshot();
        assert_eq!(expired.mode, CursorMode::Hidden);
        assert!(!expired.visible);
    }

    #[test]
    fn default_ttl_is_applied_when_omitted_on_visible_modes() {
        let state = CursorOverlayState::new_headless();
        let snap = state.present(CursorStateParams {
            mode: CursorMode::Pointer,
            x: Some(100.0),
            y: Some(200.0),
            display_id: None,
            label: None,
            ttl_ms: None,
        });
        assert_eq!(snap.ttl_ms, Some(DEFAULT_CURSOR_TTL_MS));
        assert!(snap.visible);
    }

    #[test]
    fn unsupported_controller_reports_not_supported_and_never_claims_visible() {
        let state = CursorOverlayState::new(Arc::new(UnsupportedCursorOverlayController));
        assert!(!state.is_supported());
        let snap = state.present(CursorStateParams {
            mode: CursorMode::Click,
            x: Some(40.0),
            y: Some(50.0),
            display_id: None,
            label: None,
            ttl_ms: Some(200),
        });
        assert_eq!(snap.mode, CursorMode::Click);
        assert!(!snap.visible, "unsupported controller must never report visible: true");
    }

    #[tokio::test]
    async fn proactive_ttl_expiry_calls_controller_hide_without_snapshot_poll() {
        let controller = Arc::new(RecordingCursorController::new(true));
        let state = CursorOverlayState::new(controller.clone());

        let snap = state.present(CursorStateParams {
            mode: CursorMode::Click,
            x: Some(320.0),
            y: Some(180.0),
            display_id: None,
            label: Some("Click".to_string()),
            ttl_ms: Some(30),
        });
        assert!(snap.visible);
        assert_eq!(controller.hides(), 0);

        // Wait past TTL WITHOUT calling state.snapshot() — proactive timer MUST call controller.hide().
        tokio::time::sleep(Duration::from_millis(90)).await;
        assert_eq!(
            controller.hides(),
            1,
            "proactive expiry timer must invoke controller.hide() without any snapshot() poll"
        );

        // Calling snapshot() afterward must observe hidden state and NOT double-hide.
        let after = state.snapshot();
        assert_eq!(after.mode, CursorMode::Hidden);
        assert!(!after.visible);
        assert_eq!(controller.hides(), 1);
    }

    #[tokio::test]
    async fn newer_present_bumps_generation_so_earlier_timer_does_not_hide_newer_cursor() {
        let controller = Arc::new(RecordingCursorController::new(true));
        let state = CursorOverlayState::new(controller.clone());

        // First presentation with short 45 ms TTL (generation 1).
        state.present(CursorStateParams {
            mode: CursorMode::Click,
            x: Some(100.0),
            y: Some(100.0),
            display_id: None,
            label: None,
            ttl_ms: Some(45),
        });

        // Supersede with a newer presentation after 15 ms (generation 2, 220 ms TTL).
        tokio::time::sleep(Duration::from_millis(15)).await;
        state.present(CursorStateParams {
            mode: CursorMode::Hover,
            x: Some(420.0),
            y: Some(260.0),
            display_id: None,
            label: Some("Next".to_string()),
            ttl_ms: Some(220),
        });

        // Wait until generation 1's 45 ms timer has definitely elapsed (total ~85 ms),
        // while generation 2's 220 ms timer is still active.
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(
            controller.hides(),
            0,
            "earlier TTL timer must NOT hide a newer cursor generation"
        );
        let mid = state.snapshot();
        assert_eq!(mid.mode, CursorMode::Hover);
        assert!(mid.visible);
        assert_eq!(mid.x, Some(420.0));

        // Wait past generation 2's TTL -> now it MUST proactively hide once.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(controller.hides(), 1);
        assert_eq!(state.snapshot().mode, CursorMode::Hidden);
    }
}
