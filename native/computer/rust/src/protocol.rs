//! Wire contract (`proto: 1`) types and strict JSON validation.
//!
//! WHY STRICT PARSING LIVES HERE:
//! `serde_json` accepts duplicate object keys (last-key-wins), which can hide
//! smuggling discrepancies between proxy/client validation and the daemon. We
//! perform a fast structural duplicate-key scan over raw JSON bytes before
//! deserializing into `#[serde(deny_unknown_fields)]` structs, and reject any
//! non-finite numeric values or non-canonical key names (e.g. `cmd`/`command`).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::geometry::FrameGeometry;

pub const PROTO_VERSION: u32 = 1;
pub const BUNDLE_ID: &str = "com.local-operator.computer";
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024; // 16 MiB

pub const HEADER_SESSION_KEY: &str = "x-local-operator-computer-key";
pub const HEADER_INSTANCE_ID: &str = "x-local-operator-computer-instance";
pub const HEADER_CONTROL_KEY: &str = "x-local-operator-computer-control-key";

pub fn runtime_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    }
}

pub fn runtime_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        std::env::consts::ARCH
    }
}

/// Compile-time version stamp injected by the packaging builds (electron-builder
/// `after-pack` -> `computer-pack.mjs` and the publish workflow set
/// `LOCAL_OPERATOR_COMPUTER_VERSION` to the Electron app version).
const STAMPED_APP_VERSION: Option<&str> = option_env!("LOCAL_OPERATOR_COMPUTER_VERSION");

/// Version the companion reports in the probe marker, `host.json` and `/status`.
///
/// WHY: this used to be the crate's own `CARGO_PKG_VERSION` (0.1.0, never
/// stamped), so the host's version-drift check (`host.json` app_version vs the
/// probe version) compared the app's 0.x against a constant 0.1.0 and always
/// believed a running companion was stale. The packaged build stamps the app
/// version; a bare `cargo build` / `cargo test` falls back to the crate version.
pub fn companion_app_version() -> String {
    resolve_companion_version(STAMPED_APP_VERSION, env!("CARGO_PKG_VERSION"))
}

fn resolve_companion_version(stamped: Option<&str>, crate_version: &str) -> String {
    stamped
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(crate_version)
        .to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InvocationSource {
    AgentTool,
    DirectUi,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestEnvelope {
    pub proto: u32,
    pub request_id: String,
    pub invocation_source: InvocationSource,
    pub session_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub worker_id: Option<String>,
    #[serde(default)]
    pub lease_id: Option<String>,
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SuccessEnvelope<T: Serialize> {
    pub proto: u32,
    pub instance_id: String,
    pub request_id: String,
    pub ok: bool,
    pub result: T,
}

impl<T: Serialize> SuccessEnvelope<T> {
    pub fn new(instance_id: impl Into<String>, request_id: impl Into<String>, result: T) -> Self {
        Self {
            proto: PROTO_VERSION,
            instance_id: instance_id.into(),
            request_id: request_id.into(),
            ok: true,
            result,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub details: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorEnvelope {
    pub proto: u32,
    pub instance_id: String,
    pub request_id: String,
    pub ok: bool,
    pub error: ErrorBody,
}

impl ErrorEnvelope {
    pub fn new(
        instance_id: impl Into<String>,
        request_id: impl Into<String>,
        code: impl Into<String>,
        message: impl Into<String>,
        retryable: bool,
        details: Value,
    ) -> Self {
        Self {
            proto: PROTO_VERSION,
            instance_id: instance_id.into(),
            request_id: request_id.into(),
            ok: false,
            error: ErrorBody {
                code: code.into(),
                message: message.into(),
                retryable,
                details,
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthResponse {
    pub proto: u32,
    pub ok: bool,
    pub host: String,
    pub instance_id: String,
    pub ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeResponse {
    pub ok: bool,
    pub proto: u32,
    pub platform: String,
    pub arch: String,
    pub bundle_id: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn is_finite(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DisplayInfo {
    pub display_id: String,
    pub bounds: Rect,
    pub native_width: i64,
    pub native_height: i64,
    pub scale_x: f64,
    pub scale_y: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub app_id: String,
    #[serde(default)]
    pub window_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionState {
    Granted,
    Denied,
    NotDetermined,
    Restricted,
    Unsupported,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionsSnapshot {
    pub accessibility: PermissionState,
    pub screen_recording: PermissionState,
    pub microphone: PermissionState,
    pub input: PermissionState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WindowInfo {
    pub window_id: String,
    pub title: String,
    #[serde(default)]
    pub bounds: Option<Rect>,
    pub focused: bool,
    #[serde(default)]
    pub minimized: bool,
    #[serde(default = "default_true")]
    pub onscreen: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppInfo {
    pub app_id: String,
    pub name: String,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub frontmost: bool,
    #[serde(default)]
    pub windows: Vec<WindowInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    #[serde(rename = "ref")]
    pub node_ref: String,
    pub parent: Option<String>,
    pub index: i64,
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub enabled: bool,
    pub focused: bool,
    pub bounds: Option<Rect>,
    pub actions: Vec<String>,
    pub redacted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tree {
    pub kind: String, // "full" | "diff"
    pub base_observation_id: Option<String>,
    pub nodes: Vec<Node>,
    pub removed: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    pub frame_id: String,
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_b64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub geometry: FrameGeometry,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub observation_id: String,
    pub target: Option<Target>,
    pub captured_at: f64,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree: Option<Tree>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame: Option<Frame>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    pub secure_input: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

impl MouseButton {
    pub fn as_str(&self) -> &'static str {
        match self {
            MouseButton::Left => "left",
            MouseButton::Right => "right",
            MouseButton::Middle => "middle",
        }
    }
}

impl Default for MouseButton {
    fn default() -> Self {
        MouseButton::Left
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AxOp {
    Press,
    SetValue,
    Focus,
    ShowMenu,
    Raise,
}

impl AxOp {
    pub fn as_str(&self) -> &'static str {
        match self {
            AxOp::Press => "press",
            AxOp::SetValue => "set_value",
            AxOp::Focus => "focus",
            AxOp::ShowMenu => "show_menu",
            AxOp::Raise => "raise",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitUntilKind {
    AxChange,
    WindowTitle,
    ElementPresent,
}

impl WaitUntilKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            WaitUntilKind::AxChange => "ax_change",
            WaitUntilKind::WindowTitle => "window_title",
            WaitUntilKind::ElementPresent => "element_present",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettleMode {
    None,
    Change,
    Idle,
}

impl SettleMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            SettleMode::None => "none",
            SettleMode::Change => "change",
            SettleMode::Idle => "idle",
        }
    }
}

impl Default for SettleMode {
    fn default() -> Self {
        SettleMode::None
    }
}

fn default_drag_duration_ms() -> u64 {
    500
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Click {
        observation_id: String,
        frame_id: String,
        x: i64,
        y: i64,
        #[serde(default)]
        button: MouseButton,
        #[serde(default)]
        modifiers: Vec<String>,
    },
    DoubleClick {
        observation_id: String,
        frame_id: String,
        x: i64,
        y: i64,
        #[serde(default)]
        button: MouseButton,
        #[serde(default)]
        modifiers: Vec<String>,
    },
    Drag {
        observation_id: String,
        frame_id: String,
        start_x: i64,
        start_y: i64,
        end_x: i64,
        end_y: i64,
        #[serde(default)]
        button: MouseButton,
        #[serde(default = "default_drag_duration_ms")]
        duration_ms: u64,
        #[serde(default)]
        modifiers: Vec<String>,
    },
    Scroll {
        observation_id: String,
        frame_id: String,
        x: i64,
        y: i64,
        #[serde(default)]
        delta_x: i64,
        #[serde(default)]
        delta_y: i64,
        #[serde(default)]
        modifiers: Vec<String>,
    },
    Type {
        observation_id: String,
        text: String,
    },
    Key {
        observation_id: String,
        keys: Vec<String>,
    },
    PasteText {
        observation_id: String,
        text: String,
        keys: Vec<String>,
        clipboard_policy: String,
    },
    Wait {
        observation_id: String,
        duration_ms: u64,
    },
    AxAction {
        observation_id: String,
        #[serde(rename = "ref")]
        node_ref: String,
        ax_op: AxOp,
        #[serde(default)]
        value: Option<String>,
    },
    WaitUntil {
        observation_id: String,
        until: WaitUntilKind,
        #[serde(default)]
        r#match: Option<String>,
        timeout_ms: u64,
    },
}

impl Action {
    pub fn observation_id(&self) -> &str {
        match self {
            Action::Click { observation_id, .. }
            | Action::DoubleClick { observation_id, .. }
            | Action::Drag { observation_id, .. }
            | Action::Scroll { observation_id, .. }
            | Action::Type { observation_id, .. }
            | Action::Key { observation_id, .. }
            | Action::PasteText { observation_id, .. }
            | Action::Wait { observation_id, .. }
            | Action::AxAction { observation_id, .. }
            | Action::WaitUntil { observation_id, .. } => observation_id,
        }
    }

    pub fn kind_name(&self) -> &'static str {
        match self {
            Action::Click { .. } => "click",
            Action::DoubleClick { .. } => "double_click",
            Action::Drag { .. } => "drag",
            Action::Scroll { .. } => "scroll",
            Action::Type { .. } => "type",
            Action::Key { .. } => "key",
            Action::PasteText { .. } => "paste_text",
            Action::Wait { .. } => "wait",
            Action::AxAction { .. } => "ax_action",
            Action::WaitUntil { .. } => "wait_until",
        }
    }

    pub fn requires_input_lease(&self) -> bool {
        !matches!(self, Action::Wait { .. } | Action::WaitUntil { .. })
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.observation_id().trim().is_empty() {
            return Err("action observation_id must not be empty".to_string());
        }
        match self {
            Action::Click {
                frame_id,
                modifiers,
                ..
            }
            | Action::DoubleClick {
                frame_id,
                modifiers,
                ..
            }
            | Action::Scroll {
                frame_id,
                modifiers,
                ..
            } => {
                if frame_id.trim().is_empty() {
                    return Err("pointer action requires non-empty frame_id".to_string());
                }
                validate_modifiers(modifiers)?;
            }
            Action::Drag {
                frame_id,
                duration_ms,
                modifiers,
                ..
            } => {
                if frame_id.trim().is_empty() {
                    return Err("drag action requires non-empty frame_id".to_string());
                }
                if *duration_ms < 100 || *duration_ms > 5000 {
                    return Err(format!(
                        "drag duration_ms must be within 100..=5000, got {duration_ms}"
                    ));
                }
                validate_modifiers(modifiers)?;
            }
            Action::Type { .. } => {}
            Action::Key { keys, .. } => {
                if keys.is_empty() {
                    return Err("key action requires at least one canonical key".to_string());
                }
                for key in keys {
                    validate_canonical_key(key)?;
                }
            }
            Action::PasteText {
                keys,
                clipboard_policy,
                ..
            } => {
                if clipboard_policy != "overwrite" {
                    return Err(format!(
                        "paste_text clipboard_policy must be \"overwrite\", got {clipboard_policy:?}"
                    ));
                }
                if keys.is_empty() {
                    return Err("paste_text requires at least one paste key chord".to_string());
                }
                for key in keys {
                    validate_canonical_key(key)?;
                }
            }
            Action::Wait { duration_ms, .. } => {
                if *duration_ms > 60_000 {
                    return Err(format!(
                        "wait duration_ms must be within 0..=60000, got {duration_ms}"
                    ));
                }
            }
            Action::AxAction {
                node_ref, ax_op, value, ..
            } => {
                if !is_valid_node_ref(node_ref) {
                    return Err(format!(
                        "ax_action ref must match e<N> without '@' prefix, got {node_ref:?}"
                    ));
                }
                if *ax_op == AxOp::SetValue && value.is_none() {
                    return Err("ax_action with ax_op=\"set_value\" requires value".to_string());
                }
            }
            Action::WaitUntil { timeout_ms, .. } => {
                if *timeout_ms == 0 || *timeout_ms > 60_000 {
                    return Err(format!(
                        "wait_until timeout_ms must be within 1..=60000, got {timeout_ms}"
                    ));
                }
            }
        }
        Ok(())
    }
}

pub fn is_valid_node_ref(r: &str) -> bool {
    if let Some(rest) = r.strip_prefix('e') {
        !rest.is_empty() && !rest.starts_with('0') && rest.bytes().all(|b| b.is_ascii_digit())
    } else {
        false
    }
}

pub fn is_canonical_modifier(key: &str) -> bool {
    matches!(key, "meta" | "ctrl" | "alt" | "shift")
}

pub fn validate_modifiers(modifiers: &[String]) -> Result<(), String> {
    for m in modifiers {
        if m == "cmd" || m == "command" {
            return Err(format!("non-canonical modifier {m:?}: use \"meta\" instead"));
        }
        if !is_canonical_modifier(m) {
            return Err(format!("unsupported modifier {m:?}"));
        }
    }
    Ok(())
}

pub fn validate_canonical_key(key: &str) -> Result<(), String> {
    if key == "cmd" || key == "command" {
        return Err(format!("non-canonical key {key:?}: use \"meta\" instead"));
    }
    if is_canonical_modifier(key)
        || matches!(
            key,
            "enter"
                | "esc"
                | "tab"
                | "space"
                | "backspace"
                | "delete"
                | "up"
                | "down"
                | "left"
                | "right"
                | "home"
                | "end"
                | "pageup"
                | "pagedown"
        )
    {
        return Ok(());
    }
    if let Some(num) = key.strip_prefix('f') {
        if let Ok(n) = num.parse::<u8>() {
            if (1..=24).contains(&n) && num == n.to_string() {
                return Ok(());
            }
        }
    }
    if key.len() == 1 {
        let b = key.as_bytes()[0];
        if (0x21..=0x7E).contains(&b) {
            return Ok(());
        }
    }
    Err(format!("unsupported canonical key {key:?}"))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub action_kind: String,
    pub observation_id: String,
    pub ok: bool,
    pub elapsed_ms: f64,
    pub settled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_observation_id: Option<String>,
    pub details: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_observation: Option<Observation>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseInfo {
    pub lease_id: String,
    pub mode: String, // "input" | "stream" | "background"
    // Local-only bindings. Neither is a new wire field or a caller-supplied grant.
    #[serde(skip)]
    pub(crate) background_pid: Option<u32>,
    #[serde(skip)]
    pub(crate) desktop_cursor: bool,
    pub session_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub worker_id: Option<String>,
    #[serde(default)]
    pub target: Option<Target>,
    pub acquired_at: f64,
    pub expires_at: f64,
    #[serde(default)]
    pub interrupted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatusParams {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CursorMode {
    Hidden,
    Pointer,
    Hover,
    Click,
    DoubleClick,
    Typing,
    DragOpen,
    DragClosed,
    Scroll,
    Thinking,
}

impl Default for CursorMode {
    fn default() -> Self {
        CursorMode::Hidden
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CursorStateParams {
    pub mode: CursorMode,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub display_id: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub ttl_ms: Option<u64>,
}

impl CursorStateParams {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(x) = self.x {
            if !x.is_finite() {
                return Err("cursor x must be finite".to_string());
            }
        }
        if let Some(y) = self.y {
            if !y.is_finite() {
                return Err("cursor y must be finite".to_string());
            }
        }
        if let Some(ref display_id) = self.display_id {
            if display_id.trim().is_empty() || display_id.len() > 128 {
                return Err("cursor display_id must be 1..=128 characters".to_string());
            }
        }
        if let Some(ref label) = self.label {
            if label.len() > 256 {
                return Err("cursor label must be at most 256 characters".to_string());
            }
        }
        if let Some(ttl_ms) = self.ttl_ms {
            if ttl_ms > 60_000 {
                return Err(format!("cursor ttl_ms must be within 0..=60000, got {ttl_ms}"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CursorOverlaySnapshot {
    #[serde(skip)]
    pub anchor: Option<crate::cursor::CursorAnchor>,
    pub mode: CursorMode,
    pub visible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    pub updated_at: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CursorStateResult {
    pub supported: bool,
    pub mode: CursorMode,
    pub visible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    pub updated_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusResult {
    pub platform: String,
    pub arch: String,
    pub app_version: String,
    pub capabilities: Vec<String>,
    pub permissions: PermissionsSnapshot,
    pub frontmost_app_id: Option<String>,
    pub displays: Vec<DisplayInfo>,
    pub active_lease: Option<LeaseInfo>,
    pub listening: bool,
    pub capture_tier: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppsParams {
    pub operation: String, // "list" | "focus" | "launch"
    #[serde(default)]
    pub target: Option<Target>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppsResult {
    pub apps: Vec<AppInfo>,
    pub focused_window_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObserveParams {
    pub target: Target,
    pub mode: String, // "ax" | "ax_diff" | "window_screenshot" | "screenshot"
    #[serde(default)]
    pub base_observation_id: Option<String>,
    #[serde(default)]
    pub max_depth: Option<usize>,
    #[serde(default)]
    pub line_budget: Option<usize>,
    #[serde(default)]
    pub scale: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActParams {
    pub action: Action,
    #[serde(default)]
    pub settle: SettleMode,
    #[serde(default)]
    pub target: Option<Target>,
    #[serde(default)]
    pub return_diff: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchParams {
    pub actions: Vec<Action>,
    #[serde(default)]
    pub settle: SettleMode,
    #[serde(default)]
    pub target: Option<Target>,
    #[serde(default)]
    pub return_diff: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchResult {
    pub receipts: Vec<Receipt>,
    pub completed: usize,
    pub failed_index: Option<usize>,
    pub remaining: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_observation: Option<Observation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseParams {
    pub operation: String, // "acquire" | "renew" | "release"
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub target: Option<Target>,
    #[serde(default)]
    pub ttl_s: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeaseResult {
    pub lease_id: Option<String>,
    pub lease: Option<LeaseInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionsGuideParams {
    pub permission: String, // "accessibility" | "screen_recording" | "microphone" | "input"
    pub open: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionsGuideResult {
    pub permission: String,
    pub state: PermissionState,
    pub opened: bool,
    pub restart_required: bool,
    pub instructions: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HudShowParams {
    pub binding_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HudVisibilityResult {
    pub visible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HudHideParams {
    pub binding_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HudDisplayParams {
    pub binding_id: String,
    pub message_id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HudDisplayResult {
    pub displayed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoiceToggleParams {
    pub enabled: bool,
    pub binding_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceToggleResult {
    pub enabled: bool,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RestartParams {
    pub reason: String,
    #[serde(default)]
    pub respawn_self: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestartResult {
    pub accepted: bool,
    pub old_instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShortcutConfigureParams {
    pub shortcut: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShortcutConfigureResult {
    pub ok: bool,
    pub registered: bool,
    pub shortcut: String,
    pub enabled: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShortcutTestParams {
    pub mode: String, // "arm" | "status" | "cancel"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShortcutTestResult {
    pub ok: bool,
    pub armed: bool,
    pub registered: bool,
    pub shortcut: String,
    pub delivery_count: u64,
    pub last_delivered_at: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirectEventsParams {
    #[serde(default)]
    pub after_seq: u64,
    #[serde(default)]
    pub ack_seq: u64,
    /// Optional long-poll timeout in milliseconds (clamped to `0..=30_000` by the server).
    /// `None` or `Some(0)` returns immediately for 100% backwards compatibility.
    #[serde(default)]
    pub wait_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DirectEventKind {
    DirectSubmit,
    VoiceOnset,
    VoiceUtterance,
    DirectCancel,
    ShortcutDelivered,
    RestartRequested,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoiceLatencyMetrics {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub onset_detect_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eos_detect_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trim_saved_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_wait_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_duration_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirectEvent {
    pub seq: u64,
    pub kind: DirectEventKind,
    pub request_id: Option<String>,
    pub binding_id: Option<String>,
    pub text: Option<String>,
    pub audio_b64: Option<String>,
    pub sample_rate: Option<u32>,
    pub reason: Option<String>,
    pub shortcut: Option<String>,
    pub delivery_count: Option<u64>,
    pub timestamp: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_metrics: Option<VoiceLatencyMetrics>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectEventsResult {
    pub events: Vec<DirectEvent>,
    pub latest_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirectAckParams {
    pub request_id: String,
    pub accepted: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub partial_transcript: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectAckResult {
    pub ok: bool,
    pub request_id: String,
}

/// Strictly parse a JSON request envelope, rejecting duplicate keys anywhere in
/// the JSON document, unknown top-level fields, and non-finite numbers.
pub fn parse_strict_envelope(bytes: &[u8]) -> Result<RequestEnvelope, String> {
    if bytes.len() > MAX_BODY_BYTES {
        return Err(format!("request body exceeds {} bytes", MAX_BODY_BYTES));
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "request body must be valid UTF-8".to_string())?;
    reject_duplicate_json_keys(text)?;
    let env: RequestEnvelope =
        serde_json::from_str(text).map_err(|e| format!("invalid request envelope: {e}"))?;
    if env.proto != PROTO_VERSION {
        return Err(format!(
            "unsupported proto version {}, expected {}",
            env.proto, PROTO_VERSION
        ));
    }
    if env.request_id.trim().is_empty() {
        return Err("request_id must not be empty".to_string());
    }
    if env.session_id.trim().is_empty() {
        return Err("session_id must not be empty".to_string());
    }
    if !env.params.is_object() {
        return Err("params must be a JSON object".to_string());
    }
    Ok(env)
}

/// Reject duplicate object keys at any nesting depth before serde_json runs.
pub fn reject_duplicate_json_keys(input: &str) -> Result<(), String> {
    let mut de = serde_json::Deserializer::from_str(input);
    let _ = UniqueKeysValue::deserialize(&mut de)
        .map_err(|e| format!("invalid JSON: {e}"))?;
    de.end().map_err(|e| format!("trailing JSON content: {e}"))?;
    Ok(())
}

struct UniqueKeysValue;

impl<'de> Deserialize<'de> for UniqueKeysValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct Visitor;

        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = UniqueKeysValue;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("any valid JSON value with unique object keys")
            }

            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(UniqueKeysValue)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(UniqueKeysValue)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(UniqueKeysValue)
            }
            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                if !v.is_finite() {
                    return Err(E::custom("non-finite number is forbidden"));
                }
                Ok(UniqueKeysValue)
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(UniqueKeysValue)
            }
            fn visit_string<E>(self, _: String) -> Result<Self::Value, E> {
                Ok(UniqueKeysValue)
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(UniqueKeysValue)
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                while seq.next_element::<UniqueKeysValue>()?.is_some() {}
                Ok(UniqueKeysValue)
            }
            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut seen = std::collections::HashSet::new();
                while let Some(key) = map.next_key::<String>()? {
                    if !seen.insert(key.clone()) {
                        return Err(serde::de::Error::custom(format!(
                            "duplicate JSON object key: {key:?}"
                        )));
                    }
                    let _ = map.next_value::<UniqueKeysValue>()?;
                }
                Ok(UniqueKeysValue)
            }
        }

        deserializer.deserialize_any(Visitor)
    }
}

pub fn validate_action(action: &Action) -> Result<(), String> {
    action.validate()
}

pub fn parse_strict_params<T: serde::de::DeserializeOwned>(params: &Value) -> Result<T, String> {
    serde_json::from_value(params.clone()).map_err(|e| format!("invalid params: {e}"))
}

pub fn empty_details() -> Value {
    Value::Object(Map::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_duplicate_keys_and_unknown_top_level_fields() {
        let dup = br#"{"proto":1,"proto":1,"request_id":"r1","invocation_source":"agent_tool","session_id":"s1","params":{}}"#;
        assert!(parse_strict_envelope(dup).unwrap_err().contains("duplicate"));

        let unknown = br#"{"proto":1,"request_id":"r1","invocation_source":"agent_tool","session_id":"s1","extra":true,"params":{}}"#;
        assert!(parse_strict_envelope(unknown).is_err());

        let nested_dup = br#"{"proto":1,"request_id":"r1","invocation_source":"agent_tool","session_id":"s1","params":{"a":1,"a":2}}"#;
        assert!(parse_strict_envelope(nested_dup)
            .unwrap_err()
            .contains("duplicate"));
    }

    #[test]
    fn rejects_non_canonical_keys_cmd_and_command() {
        assert!(validate_canonical_key("cmd").is_err());
        assert!(validate_canonical_key("command").is_err());
        assert!(validate_canonical_key("meta").is_ok());
        assert!(validate_canonical_key("f12").is_ok());
        assert!(validate_canonical_key("f25").is_err());
        assert!(validate_canonical_key("a").is_ok());
    }

    #[test]
    fn cursor_mode_and_params_round_trip_and_validate() {
        let modes = [
            (CursorMode::Hidden, "\"hidden\""),
            (CursorMode::Pointer, "\"pointer\""),
            (CursorMode::Hover, "\"hover\""),
            (CursorMode::Click, "\"click\""),
            (CursorMode::DoubleClick, "\"double_click\""),
            (CursorMode::Typing, "\"typing\""),
            (CursorMode::DragOpen, "\"drag_open\""),
            (CursorMode::DragClosed, "\"drag_closed\""),
            (CursorMode::Scroll, "\"scroll\""),
            (CursorMode::Thinking, "\"thinking\""),
        ];
        for (mode, expected) in modes {
            assert_eq!(serde_json::to_string(&mode).unwrap(), expected);
            assert_eq!(serde_json::from_str::<CursorMode>(expected).unwrap(), mode);
        }

        let valid: CursorStateParams = serde_json::from_str(
            r#"{"mode":"click","x":120.5,"y":240.0,"display_id":"d1","label":"Save","ttl_ms":1500}"#,
        )
        .unwrap();
        assert!(valid.validate().is_ok());

        let bad_ttl = CursorStateParams {
            mode: CursorMode::Hover,
            x: None,
            y: None,
            display_id: None,
            label: None,
            ttl_ms: Some(60_001),
        };
        assert!(bad_ttl.validate().is_err());
    }

    #[test]
    fn direct_events_wait_ms_and_voice_onset_metrics_serialize_compatibly() {
        // Backwards compatibility: wait_ms omitted parses as None.
        let legacy: DirectEventsParams =
            serde_json::from_str(r#"{"after_seq":4,"ack_seq":3}"#).unwrap();
        assert_eq!(legacy.wait_ms, None);

        let long_poll: DirectEventsParams =
            serde_json::from_str(r#"{"after_seq":4,"wait_ms":15000}"#).unwrap();
        assert_eq!(long_poll.wait_ms, Some(15_000));

        let ev = DirectEvent {
            seq: 7,
            kind: DirectEventKind::VoiceOnset,
            request_id: Some("r-onset".to_string()),
            binding_id: Some("b-1".to_string()),
            text: None,
            audio_b64: None,
            sample_rate: None,
            reason: None,
            shortcut: None,
            delivery_count: None,
            timestamp: 100.0,
            voice_metrics: Some(VoiceLatencyMetrics {
                onset_detect_ms: Some(18.5),
                eos_detect_ms: None,
                trim_saved_ms: None,
                queue_wait_ms: Some(0.4),
                audio_duration_ms: None,
            }),
        };
        let encoded = serde_json::to_value(&ev).unwrap();
        assert_eq!(encoded["kind"], "voice_onset");
        assert_eq!(encoded["voice_metrics"]["onset_detect_ms"], 18.5);
        assert!(encoded["voice_metrics"].get("eos_detect_ms").is_none());
    }

    #[test]
    fn companion_version_prefers_the_stamped_app_version_and_falls_back_to_the_crate() {
        assert_eq!(resolve_companion_version(Some("0.83.12"), "0.1.0"), "0.83.12");
        assert_eq!(resolve_companion_version(Some("  0.83.12 "), "0.1.0"), "0.83.12");
        // An empty or whitespace stamp (an unset workflow variable) is not a version.
        assert_eq!(resolve_companion_version(Some(""), "0.1.0"), "0.1.0");
        assert_eq!(resolve_companion_version(Some("  "), "0.1.0"), "0.1.0");
        assert_eq!(resolve_companion_version(None, "0.1.0"), "0.1.0");
        // The live value is never empty, stamped or not.
        assert!(!companion_app_version().trim().is_empty());
    }
}
