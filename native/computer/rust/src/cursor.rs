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

/// Presentation only. Always resolved from a policy-checked window, never
/// from coordinates, foreground focus, or caller-supplied scope alone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CursorAnchor {
    pub window_id: String,
    pub pid: u32,
    pub desktop: bool,
    /// UIA screen coordinates are valid only in the client rect that
    /// enclosed the verified element. Never relocate a receipt on resize.
    pub(crate) control_pane: Option<[i32; 4]>,
}

#[derive(Default)]
pub(crate) struct Presentation {
    pub desktop: bool,
    pub label: Option<String>,
}

impl Presentation {
    pub fn from_headers(headers: &hyper::HeaderMap) -> Self {
        use base64::Engine;
        let single = |name| {
            let mut values = headers.get_all(name).iter();
            let first = values.next()?.to_str().ok()?;
            values.next().is_none().then_some(first)
        };
        // Mirror Swift's publicLabel limit: canonical UTF-8 base64, 80
        // scalars / 320 bytes, no control, format or newline characters.
        let label = single("x-lop-cursor-intent").and_then(|encoded| {
            if encoded.len() > 320_usize.div_ceil(3) * 4 {
                return None;
            }
            let data = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
            let text = std::str::from_utf8(&data).ok()?;
            if text.len() > 320
                || text.chars().count() > 80
                || text.chars().any(|c| {
                    c.is_control()
                        || matches!(c as u32,
                    0xad | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x890..=0x891 | 0x8e2 |
                    0x180e | 0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x206f | 0xfeff |
                    0xfff9..=0xfffb | 0x110bd | 0x110cd | 0x13430..=0x1343f | 0x1bca0..=0x1bca3 |
                    0x1d173..=0x1d17a | 0xe0001 | 0xe0020..=0xe007f)
                })
            {
                return None;
            }
            let text = text.trim();
            (!text.is_empty()).then(|| text.to_owned())
        });
        Self { desktop: single("x-lop-cursor-scope") == Some("desktop"), label }
    }
}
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

    /// A real desktop renderer cannot place an unbound manual /cursor/state
    /// request safely. The headless protocol simulator has no such window.
    fn needs_window_anchor(&self) -> bool {
        false
    }

    /// Bound once by the daemon, before the first cue. Only a native renderer
    /// with an accent consumes this display hint; it is not a protocol option.
    fn set_accent_source(&self, _path: std::path::PathBuf) {}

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
            anchor: None,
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
        self.apply_at(params, None)
    }

    pub(crate) fn apply_at(
        &self,
        params: CursorStateParams,
        anchor: Option<CursorAnchor>,
    ) -> CursorOverlaySnapshot {
        self.apply_tracked(params, anchor).0
    }

    // Return the generation allocated under the same lock as publication;
    // a separate generation() call could pick up a replacement cue.
    pub(crate) fn apply_tracked(
        &self,
        params: CursorStateParams,
        anchor: Option<CursorAnchor>,
    ) -> (CursorOverlaySnapshot, u64) {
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
        let visible =
            active && supported && (anchor.is_some() || !self.shared.controller.needs_window_anchor());
        let snapshot = if active {
            CursorOverlaySnapshot {
                anchor,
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

        (snapshot, generation)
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

    /// A passive observation that finishes after a newer cue or a human
    /// takeover must not put the old cue back on screen.
    pub(crate) fn generation(&self) -> u64 {
        self.shared.inner.lock().unwrap().generation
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

/// A positional acknowledgement is not a window status indicator. Never
/// synthesize a click at the corner, or replay it after a pane move/resize.
#[cfg(any(target_os = "windows", test))]
fn cue_origin(snap: &CursorOverlaySnapshot, pane: [i32; 4], size: i32) -> Option<(i32, i32)> {
    let anchor = snap.anchor.as_ref()?;
    if anchor.control_pane.is_some_and(|expected| expected != pane) {
        return None;
    }
    match (snap.x, snap.y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => Some((
            (x.round() as i32).checked_sub(size / 2)?,
            (y.round() as i32).checked_sub(size / 2)?,
        )),
        (None, None) if !matches!(snap.mode, CursorMode::Click | CursorMode::DoubleClick) => {
            Some((pane[0], pane[1]))
        }
        _ => None,
    }
}

/// Coverage can come from the label alone. Only try a narrower shape at
/// the identical verified point; a hidden marker is never relocated.
#[cfg(any(target_os = "windows", test))]
fn fit_cue<T>(
    snap: &CursorOverlaySnapshot,
    width: i32,
    marker: i32,
    mut place: impl FnMut(i32) -> Option<T>,
) -> Option<(i32, T)> {
    if let Some(position) = place(width) {
        return Some((width, position));
    }
    if width > marker && snap.x.is_some() {
        return place(marker).map(|position| (marker, position));
    }
    None
}

#[cfg(any(target_os = "windows", test))]
mod win32_accent;

#[cfg(target_os = "windows")]
mod win32_overlay;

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

    #[test]
    fn positional_cue_requires_a_real_point_and_the_same_client_pane() {
        let pane = [40, 60, 600, 400];
        let mut snap = InnerCursorState::hidden_snapshot(0.);
        snap.mode = CursorMode::Click;
        snap.anchor = Some(CursorAnchor {
            window_id: "0x11".into(), pid: 4242, desktop: false, control_pane: Some(pane),
        });
        assert_eq!(cue_origin(&snap, pane, 36), None);
        snap.x = Some(200.);
        snap.y = Some(150.);
        assert_eq!(cue_origin(&snap, pane, 36), Some((182, 132)));
        // The old point still fits, but no longer names the same content.
        assert_eq!(cue_origin(&snap, [140, 60, 700, 400], 36), None);
        assert_eq!(cue_origin(&snap, [40, 60, 550, 400], 36), None);

        // With a sibling starting at x=350 the 136px label crosses the
        // divider, but the marker is exposed. At x=310 the point is covered.
        snap.x = Some(310.);
        let fit = |divider| fit_cue(&snap, 136, 36, |width| {
            let (x, _) = cue_origin(&snap, pane, 36)?;
            (x + width <= divider).then_some(x)
        });
        assert_eq!(fit(450), Some((136, 292)));
        assert_eq!(fit(350), Some((36, 292)));
        assert_eq!(fit(310), None);
    }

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
