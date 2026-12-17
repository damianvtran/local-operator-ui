//! Platform backend trait and PNG frame encoding helpers.

use std::sync::Arc;

use base64::Engine;
use serde_json::Value;

use crate::diff::RawAxNode;
use crate::geometry::FrameGeometry;
use crate::protocol::{
    AppInfo, DisplayInfo, PermissionState, PermissionsSnapshot, Rect, Target,
};

#[derive(Debug, Clone)]
pub struct BackendError {
    pub http_status: u16,
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
    pub details: Value,
}

impl BackendError {
    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            http_status: 400,
            code,
            message: message.into(),
            retryable: false,
            details: crate::protocol::empty_details(),
        }
    }

    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            http_status: 403,
            code,
            message: message.into(),
            retryable: false,
            details: crate::protocol::empty_details(),
        }
    }

    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            http_status: 404,
            code,
            message: message.into(),
            retryable: false,
            details: crate::protocol::empty_details(),
        }
    }

    pub fn conflict(code: &'static str, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            http_status: 409,
            code,
            message: message.into(),
            retryable,
            details: crate::protocol::empty_details(),
        }
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self {
            http_status: 501,
            code: "capability_unsupported",
            message: message.into(),
            retryable: false,
            details: crate::protocol::empty_details(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            http_status: 500,
            code: "internal_error",
            message: message.into(),
            retryable: true,
            details: crate::protocol::empty_details(),
        }
    }
}

/// Resolved pointer/keyboard/AX action after coordinate mapping and validation.
#[derive(Debug, Clone)]
pub enum ResolvedAction {
    Click {
        native_x: i64,
        native_y: i64,
        button: String,
        modifiers: Vec<String>,
    },
    DoubleClick {
        native_x: i64,
        native_y: i64,
        button: String,
        modifiers: Vec<String>,
    },
    Drag {
        start_x: i64,
        start_y: i64,
        end_x: i64,
        end_y: i64,
        button: String,
        duration_ms: u64,
        modifiers: Vec<String>,
    },
    Scroll {
        native_x: i64,
        native_y: i64,
        delta_x: i64,
        delta_y: i64,
        modifiers: Vec<String>,
    },
    Type {
        text: String,
    },
    Key {
        keys: Vec<String>,
    },
    PasteText {
        text: String,
        keys: Vec<String>,
    },
    Wait {
        duration_ms: u64,
    },
    AxAction {
        target: Target,
        node_ref: String,
        stable_key: Option<String>,
        ax_op: String,
        value: Option<String>,
    },
    WaitUntil {
        target: Target,
        until: String,
        match_expr: Option<String>,
        timeout_ms: u64,
    },
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub geometry: FrameGeometry,
    pub png_base64: String,
    pub window_bounds: Option<Rect>,
    pub window_title: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StatusSnapshot {
    pub capabilities: Vec<String>,
    pub permissions: PermissionsSnapshot,
    pub frontmost_app_id: Option<String>,
    pub displays: Vec<DisplayInfo>,
}

#[derive(Debug, Clone)]
pub struct AxObservationRaw {
    pub nodes: Vec<RawAxNode>,
    pub window_title: Option<String>,
    pub window_bounds: Option<Rect>,
}

#[derive(Debug, Clone)]
pub struct PermissionGuideOutcome {
    pub state: PermissionState,
    pub opened: bool,
    pub restart_required: bool,
    pub instructions: String,
}

/// A provider can block or queue behind another request. Recheck the original
/// lease on that thread, not just when scheduling the request. During a tree
/// walk the platform can check the HWND/PID directly, without enumerating all
/// desktop windows once per element. Full checks also refresh app policy.
pub enum GuardScope {
    Lease,
    Target,
}

pub type BackgroundCheck = Box<dyn Fn(GuardScope) -> Result<(), BackendError> + Send + Sync>;

/// Private presentation data, never serialized into the action receipt.
#[derive(Debug, Clone, Copy)]
pub struct ControlCue {
    pub point: (i64, i64),
    pub pane: [i32; 4],
}

pub type SemanticResult = Result<(Value, Option<ControlCue>), BackendError>;

/// Platform-specific desktop automation and native HUD/voice hooks.
///
/// Every method MUST obey the hard safety invariants:
/// - Zero idle screen capture, zero idle microphone capture.
/// - Zero windows / zero focus changes unless a `direct_ui`-gated method
///   (`hud_*`, `voice_toggle`, `permissions_guide(..., open=true)`) is called.
pub trait ComputerBackend: Send + Sync {
    fn status_snapshot(&self) -> StatusSnapshot;

    fn list_apps(&self) -> Result<(Vec<AppInfo>, Option<String>), BackendError>;

    /// The running app `target` names, chosen by the shared selector
    /// (`platform::resolve`) over this backend's own app list.
    ///
    /// The daemon calls this BEFORE any observation, capture or input so that
    /// the hard deny-list and the user blocklist are applied to the app that
    /// will really be used, not just to the id the caller sent. It is a default
    /// method, built only on `list_apps`, so every platform resolves by the same
    /// rule and a new backend cannot ship its own looser matching by accident.
    ///
    /// Errors: `target_not_found` when no listed app matches (or the requested
    /// `window_id` is not one of the matched app's windows); whatever
    /// `list_apps` returns when the session has no window list at all
    /// (`capability_unsupported` on Wayland/headless Linux).
    fn resolve_target_app(&self, target: &Target) -> Result<AppInfo, BackendError> {
        let (apps, _) = self.list_apps()?;
        crate::platform::resolve::select_app(apps, target)
    }

    fn focus_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError>;

    fn launch_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError>;

    fn observe_ax(
        &self,
        target: &Target,
        max_depth: Option<usize>,
    ) -> Result<AxObservationRaw, BackendError>;

    /// Queued providers must also check on dequeue, before reading the app.
    fn observe_bound_ax(
        &self,
        target: &Target,
        max_depth: Option<usize>,
        _pid: u32,
        check: BackgroundCheck,
    ) -> Result<AxObservationRaw, BackendError> {
        check(GuardScope::Target)?;
        self.observe_ax(target, max_depth)
    }

    /// Tier-1 single-frame window-scoped capture. MUST NOT open a persistent stream.
    /// On Wayland without target-scoped capture guarantee, MUST return
    /// `BackendError::unsupported(...)` rather than silently capturing full screen.
    fn capture_window_screenshot(
        &self,
        target: &Target,
        scale: Option<f64>,
    ) -> Result<CapturedFrame, BackendError>;

    fn execute_action(
        &self,
        target: &Target,
        action: &ResolvedAction,
    ) -> Result<Value, BackendError>;

    fn execute_foreground_semantic(
        &self,
        target: &Target,
        _pid: Option<u32>,
        action: &ResolvedAction,
        _check: BackgroundCheck,
    ) -> SemanticResult {
        self.execute_action(target, action).map(|details| (details, None))
    }

    // Separate dispatch, not a flag on execute_action: a backend without
    // semantic background support must never reach a global input fallback.
    fn supports_background_ax(&self) -> bool {
        false
    }

    fn execute_background_action(
        &self,
        _target: &Target,
        _pid: u32,
        _action: &ResolvedAction,
        _check: BackgroundCheck,
    ) -> SemanticResult {
        Err(BackendError::unsupported("background_ax is unavailable"))
    }

    fn permissions_guide(
        &self,
        permission: &str,
        open: bool,
    ) -> Result<PermissionGuideOutcome, BackendError>;

    fn hud_show(&self, binding_id: &str) -> Result<bool, BackendError>;
    fn hud_hide(&self, binding_id: &str) -> Result<bool, BackendError>;
    fn hud_display(
        &self,
        binding_id: &str,
        message_id: &str,
        text: &str,
    ) -> Result<bool, BackendError>;

    fn voice_toggle(&self, enabled: bool, binding_id: &str) -> Result<(bool, Option<String>), BackendError>;

    fn request_restart(&self, reason: &str) -> Result<(), BackendError>;

    /// Configure (or disable) the native OS global shortcut chord (strictly `direct_ui`-only).
    /// Returns `Ok(true)` when registered with the OS, `Ok(false)` when disabled cleanly,
    /// or `Err(...)` when registration fails or the chord is taken/invalid.
    fn configure_shortcut(&self, _shortcut: &str, enabled: bool) -> Result<bool, BackendError> {
        Ok(enabled)
    }

    /// Install a callback invoked when the registered global shortcut fires natively.
    fn set_shortcut_callback(&self, _callback: Arc<dyn Fn() + Send + Sync>) {}

    /// Receive an acknowledgement from the direct UI host (Electron) for a direct submit/voice turn.
    fn direct_ack(
        &self,
        _request_id: &str,
        _accepted: bool,
        _error: Option<&str>,
        _partial_transcript: Option<&str>,
    ) {
    }

    /// Invoked immediately after an input/stream lease is acquired so platform
    /// physical-interruption detectors reset their baseline and never falsely
    /// trip on pre-lease user input.
    fn on_lease_acquired(&self) {}

    /// Returns true if physical mouse/keyboard input occurred since the last check
    /// while an input lease was active.
    fn take_physical_interruption(&self) -> bool {
        false
    }

    /// Returns true if OS-level secure input mode (password field / UAC / Secure Desktop) is active.
    fn is_secure_input_active(&self) -> bool {
        false
    }

    /// Return the cursor feedback overlay controller for this platform backend.
    /// Defaults to a strictly headless no-op controller (used by `MockBackend` and tests).
    fn create_cursor_overlay_controller(
        &self,
    ) -> Arc<dyn crate::cursor::CursorOverlayController> {
        Arc::new(crate::cursor::NoopCursorOverlayController)
    }
}

/// Encode an RGBA8 buffer to base64 PNG (used by Windows/Linux/mock capture paths).
pub fn encode_rgba_png_base64(width: u32, height: u32, rgba: &[u8]) -> Result<String, BackendError> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| BackendError::internal("image dimensions overflow"))?;
    if rgba.len() != expected {
        return Err(BackendError::internal(format!(
            "RGBA buffer length mismatch: got {}, expected {expected}",
            rgba.len()
        )));
    }
    let mut buf = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut buf, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| BackendError::internal(format!("PNG header error: {e}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| BackendError::internal(format!("PNG write error: {e}")))?;
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(buf))
}

/// Downscale an RGBA8 buffer using nearest-neighbor box sampling when `scale` < 1.0.
pub fn scale_rgba(
    src_w: u32,
    src_h: u32,
    src: &[u8],
    scale: f64,
) -> (u32, u32, Vec<u8>) {
    let clamped = if scale.is_finite() && scale > 0.0 && scale < 1.0 {
        scale
    } else {
        return (src_w, src_h, src.to_vec());
    };
    let dst_w = ((src_w as f64) * clamped).round().max(1.0) as u32;
    let dst_h = ((src_h as f64) * clamped).round().max(1.0) as u32;
    let mut dst = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    for dy in 0..dst_h {
        let sy = ((dy as u64 * src_h as u64) / dst_h as u64).min((src_h - 1) as u64) as usize;
        for dx in 0..dst_w {
            let sx = ((dx as u64 * src_w as u64) / dst_w as u64).min((src_w - 1) as u64) as usize;
            let s_idx = (sy * src_w as usize + sx) * 4;
            let d_idx = (dy as usize * dst_w as usize + dx as usize) * 4;
            dst[d_idx..d_idx + 4].copy_from_slice(&src[s_idx..s_idx + 4]);
        }
    }
    (dst_w, dst_h, dst)
}
