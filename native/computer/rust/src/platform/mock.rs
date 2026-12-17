//! Deterministic host-agnostic backend for full contract tests across macOS/Win/Linux.
//!
//! Targets are resolved through `platform::resolve` exactly as the Windows and
//! Linux backends resolve them, over a configurable app list. That is what lets
//! the HTTP contract tests (which run on every host) prove target binding and
//! resolved-app policy against the code that ships, instead of against a mock
//! that answers for any target it is handed.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::backend::{
    encode_rgba_png_base64, AxObservationRaw, BackendError, CapturedFrame, ComputerBackend,
    PermissionGuideOutcome, ResolvedAction, StatusSnapshot,
};
use crate::diff::RawAxNode;
use crate::geometry::FrameGeometry;
use crate::platform::resolve::resolve_target;
use crate::protocol::{
    AppInfo, DisplayInfo, PermissionState, PermissionsSnapshot, Rect, Target, WindowInfo,
};

pub struct MockBackend {
    pub hud_window_creations: AtomicUsize,
    pub focus_changes: AtomicUsize,
    pub screenshot_calls: AtomicUsize,
    pub voice_calls: AtomicUsize,
    pub restart_calls: AtomicUsize,
    pub physical_interrupted: AtomicBool,
    pub secure_input_active: AtomicBool,
    pub fail_on_action_index: Mutex<Option<usize>>,
    pub executed_actions: Mutex<Vec<ResolvedAction>>,
    /// Simulate an ownership/layout change *inside* a blocking provider call.
    pub after_observe: Mutex<Option<fn(&Self)>>,
    pub after_semantic: Mutex<Option<fn(&Self)>>,
    pub ax_nodes: Mutex<Vec<RawAxNode>>,
    /// The running apps this backend reports and resolves targets against.
    pub apps: Mutex<Vec<AppInfo>>,
    /// `app_id` of every app a target-bound operation (focus, observe, capture,
    /// accessibility action) actually resolved to, in call order. Tests assert
    /// on this to prove a refused request never reached an application.
    pub resolved_app_ids: Mutex<Vec<String>>,
    /// How many target-bound operations (focus, observe, capture, action) the
    /// daemon asked this backend to perform at all. Unchanged across a request
    /// means the daemon refused it before reaching any backend.
    pub target_calls: AtomicUsize,
    pub hud_visible: AtomicBool,
    pub hud_last_text: Mutex<Option<String>>,
    pub shortcut_configure_calls: AtomicUsize,
    pub fail_shortcut_configure: AtomicBool,
    pub configured_shortcut: Mutex<Option<(String, bool)>>,
    pub shortcut_callback: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    pub direct_acks: Mutex<Vec<(String, bool, Option<String>, Option<String>)>>,
    pub lease_acquire_resets: AtomicUsize,
    pub cursor_supported: AtomicBool,
    pub background_supported: AtomicBool,
    pub frame_native: (i64, i64),
    pub frame_model_visible: (i64, i64),
}

impl Default for MockBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl MockBackend {
    pub fn new() -> Self {
        Self {
            hud_window_creations: AtomicUsize::new(0),
            focus_changes: AtomicUsize::new(0),
            screenshot_calls: AtomicUsize::new(0),
            voice_calls: AtomicUsize::new(0),
            restart_calls: AtomicUsize::new(0),
            physical_interrupted: AtomicBool::new(false),
            secure_input_active: AtomicBool::new(false),
            fail_on_action_index: Mutex::new(None),
            executed_actions: Mutex::new(Vec::new()),
            after_observe: Mutex::new(None),
            after_semantic: Mutex::new(None),
            ax_nodes: Mutex::new(vec![
                RawAxNode {
                    stable_key: "win_root".to_string(),
                    parent_stable_key: None,
                    index: 0,
                    role: "window".to_string(),
                    name: "Sample Editor".to_string(),
                    value: None,
                    enabled: true,
                    focused: true,
                    bounds: Some(Rect {
                        x: 0.0,
                        y: 0.0,
                        width: 800.0,
                        height: 500.0,
                    }),
                    actions: vec!["raise".to_string()],
                    redacted: false,
                },
                RawAxNode {
                    stable_key: "btn_save".to_string(),
                    parent_stable_key: Some("win_root".to_string()),
                    index: 0,
                    role: "button".to_string(),
                    name: "Save".to_string(),
                    value: None,
                    enabled: true,
                    focused: false,
                    bounds: Some(Rect {
                        x: 16.0,
                        y: 16.0,
                        width: 80.0,
                        height: 32.0,
                    }),
                    actions: vec!["press".to_string()],
                    redacted: false,
                },
                RawAxNode {
                    stable_key: "txt_secret".to_string(),
                    parent_stable_key: Some("win_root".to_string()),
                    index: 1,
                    role: "AXSecureTextField".to_string(),
                    name: "Password".to_string(),
                    value: None,
                    enabled: true,
                    focused: false,
                    bounds: Some(Rect {
                        x: 16.0,
                        y: 64.0,
                        width: 200.0,
                        height: 28.0,
                    }),
                    actions: vec!["set_value".to_string()],
                    redacted: true,
                },
            ]),
            apps: Mutex::new(Self::default_apps()),
            resolved_app_ids: Mutex::new(Vec::new()),
            target_calls: AtomicUsize::new(0),
            hud_visible: AtomicBool::new(false),
            hud_last_text: Mutex::new(None),
            shortcut_configure_calls: AtomicUsize::new(0),
            fail_shortcut_configure: AtomicBool::new(false),
            configured_shortcut: Mutex::new(None),
            shortcut_callback: Mutex::new(None),
            direct_acks: Mutex::new(Vec::new()),
            lease_acquire_resets: AtomicUsize::new(0),
            cursor_supported: AtomicBool::new(true),
            background_supported: AtomicBool::new(false),
            frame_native: (1600, 1000),
            frame_model_visible: (800, 500),
        }
    }

    /// Construct a `MockBackend` representing a platform without a visual desktop
    /// cursor overlay renderer (such as Linux), omitting `"cursor"` from `/status`
    /// capabilities and wiring `UnsupportedCursorOverlayController`.
    pub fn new_without_cursor_overlay() -> Self {
        let backend = Self::new();
        backend.cursor_supported.store(false, Ordering::SeqCst);
        backend
    }

    pub fn trigger_shortcut(&self) {
        if let Some(cb) = self.shortcut_callback.lock().unwrap().clone() {
            cb();
        }
    }

    pub fn set_ax_nodes(&self, nodes: Vec<RawAxNode>) {
        *self.ax_nodes.lock().unwrap() = nodes;
    }

    /// One running app with a single window, shaped like the entries the
    /// Windows and Linux backends report (one `AppInfo` per top-level window).
    pub fn app(app_id: &str, name: &str, pid: u32, window_id: &str) -> AppInfo {
        AppInfo {
            app_id: app_id.to_string(),
            name: name.to_string(),
            pid: Some(pid),
            frontmost: false,
            windows: vec![WindowInfo {
                window_id: window_id.to_string(),
                title: name.to_string(),
                bounds: Some(Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 800.0,
                    height: 500.0,
                }),
                focused: false,
                minimized: false,
                onscreen: true,
            }],
        }
    }

    fn default_apps() -> Vec<AppInfo> {
        let mut editor = Self::app("com.example.editor", "Sample Editor", 4242, "win-1");
        editor.frontmost = true;
        editor.windows[0].focused = true;
        vec![
            editor,
            Self::app("com.example.notes", "Sample Notes", 4343, "win-2"),
        ]
    }

    /// Replace the running-app list (tests fabricate desktops with it).
    pub fn set_apps(&self, apps: Vec<AppInfo>) {
        *self.apps.lock().unwrap() = apps;
    }

    pub fn resolved_app_ids(&self) -> Vec<String> {
        self.resolved_app_ids.lock().unwrap().clone()
    }

    /// Resolve `target` the way a shipping backend does when it is about to
    /// act: the shared selector plus the hard policy on the selected app.
    fn resolve(&self, target: &Target) -> Result<AppInfo, BackendError> {
        let entries: Vec<((), AppInfo)> = self
            .apps
            .lock()
            .unwrap()
            .iter()
            .cloned()
            .map(|app| ((), app))
            .collect();
        let (_, app) = resolve_target(entries, target)?;
        self.resolved_app_ids.lock().unwrap().push(app.app_id.clone());
        Ok(app)
    }

    fn window_title(app: &AppInfo, target: &Target) -> Option<String> {
        app.windows
            .iter()
            .find(|w| target.window_id.as_deref() == Some(w.window_id.as_str()))
            .or_else(|| app.windows.first())
            .map(|w| w.title.clone())
            .or_else(|| Some(app.name.clone()))
    }

    pub fn set_physical_interrupted(&self, interrupted: bool) {
        self.physical_interrupted
            .store(interrupted, Ordering::SeqCst);
    }

    pub fn set_fail_on_action_index(&self, idx: Option<usize>) {
        *self.fail_on_action_index.lock().unwrap() = idx;
    }

    pub fn executed_actions(&self) -> Vec<ResolvedAction> {
        self.executed_actions.lock().unwrap().clone()
    }
}

impl ComputerBackend for MockBackend {
    fn status_snapshot(&self) -> StatusSnapshot {
        let mut capabilities: Vec<String> = vec![
            "ax".into(),
            "ax_diff".into(),
            "window_screenshot".into(),
            "input".into(),
            "batch".into(),
            "lease".into(),
            "permissions_guide".into(),
            "hud".into(),
            "voice".into(),
        ];
        if self.supports_background_ax() {
            capabilities.push("background_ax".into());
        }
        if self.cursor_supported.load(Ordering::SeqCst) {
            capabilities.push("cursor".into());
        }
        StatusSnapshot {
            capabilities,
            permissions: PermissionsSnapshot {
                accessibility: PermissionState::Granted,
                screen_recording: PermissionState::Granted,
                microphone: PermissionState::NotDetermined,
                input: PermissionState::Granted,
            },
            frontmost_app_id: Some("com.example.editor".to_string()),
            displays: vec![DisplayInfo {
                display_id: "display-1".to_string(),
                bounds: Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 1440.0,
                    height: 900.0,
                },
                native_width: 2880,
                native_height: 1800,
                scale_x: 2.0,
                scale_y: 2.0,
            }],
        }
    }

    fn list_apps(&self) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let apps = self.apps.lock().unwrap().clone();
        let focused = apps
            .iter()
            .find(|app| app.frontmost)
            .and_then(|app| app.windows.first().map(|w| w.window_id.clone()));
        Ok((apps, focused))
    }

    fn focus_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        self.target_calls.fetch_add(1, Ordering::SeqCst);
        let app = self.resolve(target)?;
        self.focus_changes.fetch_add(1, Ordering::SeqCst);
        let (apps, _) = self.list_apps()?;
        let focused = target
            .window_id
            .clone()
            .or_else(|| app.windows.first().map(|w| w.window_id.clone()));
        Ok((apps, focused))
    }

    fn launch_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        // Launching hands the id to the OS shell; like the shipping backends it
        // does not resolve a running app, so there is nothing to select here.
        self.focus_changes.fetch_add(1, Ordering::SeqCst);
        let (apps, focused) = self.list_apps()?;
        Ok((apps, target.window_id.clone().or(focused)))
    }

    fn observe_ax(
        &self,
        target: &Target,
        _max_depth: Option<usize>,
    ) -> Result<AxObservationRaw, BackendError> {
        self.target_calls.fetch_add(1, Ordering::SeqCst);
        let app = self.resolve(target)?;
        if let Some(callback) = self.after_observe.lock().unwrap().take() {
            callback(self);
        }
        Ok(AxObservationRaw {
            nodes: self.ax_nodes.lock().unwrap().clone(),
            window_title: Self::window_title(&app, target),
            window_bounds: Some(Rect {
                x: 0.0,
                y: 0.0,
                width: 800.0,
                height: 500.0,
            }),
        })
    }

    fn capture_window_screenshot(
        &self,
        target: &Target,
        _scale: Option<f64>,
    ) -> Result<CapturedFrame, BackendError> {
        self.target_calls.fetch_add(1, Ordering::SeqCst);
        let app = self.resolve(target)?;
        self.screenshot_calls.fetch_add(1, Ordering::SeqCst);
        let rgba = [25u8, 27, 32, 255].repeat(4);
        let png = encode_rgba_png_base64(2, 2, &rgba)?;
        Ok(CapturedFrame {
            geometry: FrameGeometry::new(
                self.frame_native.0,
                self.frame_native.1,
                self.frame_model_visible.0,
                self.frame_model_visible.1,
            ),
            png_base64: png,
            window_bounds: Some(Rect {
                x: 0.0,
                y: 0.0,
                width: 800.0,
                height: 500.0,
            }),
            window_title: Self::window_title(&app, target),
        })
    }

    fn execute_action(
        &self,
        _target: &Target,
        action: &ResolvedAction,
    ) -> Result<Value, BackendError> {
        self.target_calls.fetch_add(1, Ordering::SeqCst);
        // Accessibility actions and waits re-resolve their own target on the
        // shipping backends (they need the window handle), so they do here too.
        match action {
            ResolvedAction::AxAction { target, .. } | ResolvedAction::WaitUntil { target, .. } => {
                self.resolve(target)?;
            }
            _ => {}
        }
        let mut list = self.executed_actions.lock().unwrap();
        let idx = list.len();
        if let Some(fail_at) = *self.fail_on_action_index.lock().unwrap() {
            if idx == fail_at {
                return Err(BackendError::conflict(
                    "action_failed",
                    format!("simulated action failure at index {idx}"),
                    false,
                ));
            }
        }
        list.push(action.clone());
        Ok(json!({ "executed_index": idx }))
    }

    fn supports_background_ax(&self) -> bool {
        self.background_supported.load(Ordering::SeqCst)
    }

    fn execute_background_action(
        &self,
        target: &Target,
        _pid: u32,
        action: &ResolvedAction,
        check: crate::backend::BackgroundCheck,
    ) -> crate::backend::SemanticResult {
        check(crate::backend::GuardScope::Target)?;
        let details = self.execute_action(target, action)?;
        if let Some(callback) = self.after_semantic.lock().unwrap().take() {
            callback(self);
        }
        let control = if let ResolvedAction::AxAction { stable_key: Some(key), .. } = action {
            self.ax_nodes.lock().unwrap().iter()
                .find(|n| n.stable_key == *key)
                .and_then(|n| n.bounds.as_ref())
                .filter(|r| r.is_finite() && r.width > 0. && r.height > 0.)
                .map(|r| crate::backend::ControlCue {
                    point: ((r.x + r.width / 2.).round() as i64, (r.y + r.height / 2.).round() as i64),
                    pane: [0, 0, 800, 500],
                })
        } else {
            None
        };
        Ok((details, control))
    }

    fn permissions_guide(
        &self,
        permission: &str,
        open: bool,
    ) -> Result<PermissionGuideOutcome, BackendError> {
        if open {
            self.hud_window_creations.fetch_add(1, Ordering::SeqCst);
            self.focus_changes.fetch_add(1, Ordering::SeqCst);
        }
        let state = match permission {
            "microphone" => PermissionState::NotDetermined,
            _ => PermissionState::Granted,
        };
        Ok(PermissionGuideOutcome {
            state,
            opened: open,
            restart_required: false,
            instructions: format!("Manage {permission} in system privacy settings."),
        })
    }

    fn hud_show(&self, _binding_id: &str) -> Result<bool, BackendError> {
        self.hud_window_creations.fetch_add(1, Ordering::SeqCst);
        self.hud_visible.store(true, Ordering::SeqCst);
        Ok(true)
    }

    fn hud_hide(&self, _binding_id: &str) -> Result<bool, BackendError> {
        self.hud_visible.store(false, Ordering::SeqCst);
        Ok(false)
    }

    fn hud_display(
        &self,
        _binding_id: &str,
        _message_id: &str,
        text: &str,
    ) -> Result<bool, BackendError> {
        self.hud_window_creations.fetch_add(1, Ordering::SeqCst);
        *self.hud_last_text.lock().unwrap() = Some(text.to_string());
        Ok(true)
    }

    fn voice_toggle(
        &self,
        enabled: bool,
        binding_id: &str,
    ) -> Result<(bool, Option<String>), BackendError> {
        self.voice_calls.fetch_add(1, Ordering::SeqCst);
        Ok((enabled, Some(binding_id.to_string())))
    }

    fn request_restart(&self, _reason: &str) -> Result<(), BackendError> {
        self.restart_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn configure_shortcut(&self, shortcut: &str, enabled: bool) -> Result<bool, BackendError> {
        self.shortcut_configure_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_shortcut_configure.load(Ordering::SeqCst) {
            return Err(BackendError::conflict(
                "shortcut_taken",
                format!("shortcut {shortcut:?} is already registered by another app"),
                false,
            ));
        }
        *self.configured_shortcut.lock().unwrap() = Some((shortcut.to_string(), enabled));
        Ok(enabled)
    }

    fn set_shortcut_callback(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        *self.shortcut_callback.lock().unwrap() = Some(callback);
    }

    fn direct_ack(
        &self,
        request_id: &str,
        accepted: bool,
        error: Option<&str>,
        partial_transcript: Option<&str>,
    ) {
        self.direct_acks.lock().unwrap().push((
            request_id.to_string(),
            accepted,
            error.map(str::to_string),
            partial_transcript.map(str::to_string),
        ));
    }

    fn on_lease_acquired(&self) {
        self.lease_acquire_resets.fetch_add(1, Ordering::SeqCst);
        self.physical_interrupted.store(false, Ordering::SeqCst);
    }

    fn take_physical_interruption(&self) -> bool {
        self.physical_interrupted.swap(false, Ordering::SeqCst)
    }

    fn is_secure_input_active(&self) -> bool {
        self.secure_input_active.load(Ordering::SeqCst)
    }

    fn create_cursor_overlay_controller(
        &self,
    ) -> Arc<dyn crate::cursor::CursorOverlayController> {
        if self.cursor_supported.load(Ordering::SeqCst) {
            Arc::new(crate::cursor::NoopCursorOverlayController)
        } else {
            Arc::new(crate::cursor::UnsupportedCursorOverlayController)
        }
    }
}
