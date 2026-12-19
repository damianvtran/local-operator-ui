//! HTTP/1.1 loopback server strictly bound to `127.0.0.1:0` implementing `proto: 1`.
//!
//! Security invariants enforced at the HTTP boundary:
//! - Strictly `127.0.0.1:0` loopback bind; no CORS headers, no redirects.
//! - Constant-time verification (`subtle::ConstantTimeEq`) of `session_key`,
//!   `instance_id`, and `control_key`.
//! - Hard 16 MiB body limit.
//! - Private direct-control channel: `/hud/*`, `/voice/toggle`, `/restart`, and
//!   `open: true` on `/permissions/guide` require BOTH `invocation_source == "direct_ui"`
//!   AND valid `X-Local-Operator-Computer-Control-Key`; any failure returns HTTP 403
//!   `source_forbidden` BEFORE touching any UI/platform backend code.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{CONTENT_TYPE, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::{watch, Notify};
use uuid::Uuid;

use crate::backend::{BackendError, ComputerBackend, ResolvedAction};
use crate::cursor::{CursorAnchor, CursorOverlayState, Presentation};
use crate::diff::AxDiffEngine;
use crate::discovery::{
    remove_host_record_if_owned, write_restart_checkpoint, RestartCheckpoint,
};
use crate::geometry::FrameGeometry;
use crate::input::present_action;
use crate::lease::{now_unix_s, LeaseManager};
use crate::policy::{check_node_input_allowed, PolicyStore};
use crate::protocol::{
    empty_details, parse_strict_envelope, parse_strict_params, runtime_arch, runtime_platform,
    validate_action, ActParams, Action, AppsParams, AppsResult, BatchParams, BatchResult,
    CursorStateParams, CursorStateResult, DirectAckParams, DirectAckResult, DirectEvent,
    DirectEventKind, DirectEventsParams, DirectEventsResult, ErrorEnvelope, Frame, HealthResponse,
    HudDisplayParams, HudDisplayResult, HudHideParams, HudShowParams, HudVisibilityResult,
    InvocationSource, LeaseInfo, LeaseParams, LeaseResult, Observation, ObserveParams, PermissionsGuideParams,
    PermissionsGuideResult, Receipt, RequestEnvelope, RestartParams, RestartResult,
    ShortcutConfigureParams, ShortcutConfigureResult, ShortcutTestParams, ShortcutTestResult,
    StatusParams, StatusResult, SuccessEnvelope, Target, VoiceToggleParams, VoiceToggleResult,
    HEADER_CONTROL_KEY, HEADER_INSTANCE_ID, HEADER_SESSION_KEY, MAX_BODY_BYTES, PROTO_VERSION,
};

#[derive(Debug, Clone)]
struct StoredObservation {
    target: Target,
    frame_id: Option<String>,
    geometry: Option<FrameGeometry>,
    window_bounds_origin: (i64, i64),
    window_title: Option<String>,
}

struct MutableState {
    diff_engine: AxDiffEngine,
    leases: LeaseManager,
    observations: HashMap<String, StoredObservation>,
    observation_order: Vec<String>,
    listening: bool,
    active_transient_capture: bool,
    shortcut: String,
    shortcut_enabled: bool,
    shortcut_registered: bool,
    shortcut_test_armed: bool,
    shortcut_delivery_count: u64,
    shortcut_last_delivered_at: Option<f64>,
    direct_events: VecDeque<DirectEvent>,
    latest_direct_seq: u64,
}

impl MutableState {
    fn new() -> Self {
        let default_shortcut = if cfg!(target_os = "macos") {
            "alt+space"
        } else {
            "ctrl+space"
        };
        Self {
            diff_engine: AxDiffEngine::new(),
            leases: LeaseManager::new(),
            observations: HashMap::new(),
            observation_order: Vec::new(),
            listening: false,
            active_transient_capture: false,
            shortcut: default_shortcut.to_string(),
            shortcut_enabled: false,
            shortcut_registered: false,
            shortcut_test_armed: false,
            shortcut_delivery_count: 0,
            shortcut_last_delivered_at: None,
            direct_events: VecDeque::new(),
            latest_direct_seq: 0,
        }
    }

    fn push_event(&mut self, mut event: DirectEvent) -> DirectEvent {
        self.latest_direct_seq += 1;
        event.seq = self.latest_direct_seq;
        self.direct_events.push_back(event.clone());
        while self.direct_events.len() > 256 {
            self.direct_events.pop_front();
        }
        event
    }

    fn record_observation(&mut self, id: String, obs: StoredObservation) {
        self.observations.insert(id.clone(), obs);
        self.observation_order.push(id);
        while self.observation_order.len() > 128 {
            let oldest = self.observation_order.remove(0);
            self.observations.remove(&oldest);
        }
    }
}

pub struct ServerConfig {
    pub instance_id: String,
    pub session_key: String,
    pub control_key: String,
    pub app_version: String,
    pub config_dir: Option<PathBuf>,
}

pub struct DaemonState {
    pub config: ServerConfig,
    pub backend: Arc<dyn ComputerBackend>,
    pub policy: PolicyStore,
    pub cursor: CursorOverlayState,
    mutable: Mutex<MutableState>,
    direct_event_notify: Arc<Notify>,
    shutdown_tx: watch::Sender<bool>,
}

impl DaemonState {
    pub fn new(
        config: ServerConfig,
        backend: Arc<dyn ComputerBackend>,
    ) -> (Arc<Self>, watch::Receiver<bool>) {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let controller = backend.create_cursor_overlay_controller();
        if let Some(root) = config.config_dir.as_deref() {
            controller.set_accent_source(crate::discovery::discovery_dir(root).join("accent.hex"));
        }
        let cursor = CursorOverlayState::new(controller);
        let policy = PolicyStore::new(config.config_dir.clone());
        let state = Arc::new(Self {
            config,
            backend: Arc::clone(&backend),
            policy,
            cursor,
            mutable: Mutex::new(MutableState::new()),
            direct_event_notify: Arc::new(Notify::new()),
            shutdown_tx,
        });
        let weak = Arc::downgrade(&state);
        backend.set_shortcut_callback(Arc::new(move || {
            if let Some(st) = weak.upgrade() {
                st.record_shortcut_delivered();
            }
        }));
        (state, shutdown_rx)
    }

    pub fn trigger_shutdown(&self) {
        self.cursor.hide();
        let _ = self.shutdown_tx.send(true);
        self.direct_event_notify.notify_waiters();
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    // Consume a physical input event and revoke the corresponding lease
    // together. Otherwise /status can steal the event while UIA dispatches.
    fn poll_human(&self, m: &mut MutableState) -> bool {
        if !self.backend.take_physical_interruption() {
            return false;
        }
        m.leases.interrupt_by_user();
        self.cursor.hide();
        true
    }

    /// Manually interrupt any active lease (e.g. triggered by OS physical input hook or test).
    pub fn notify_physical_input(&self) {
        if let Ok(mut guard) = self.mutable.lock() {
            guard.leases.interrupt_by_user();
        }
        // Immediately hide the agent cursor overlay when the human takes back control.
        self.cursor.hide();
    }

    /// Record a native global shortcut press and enqueue a `shortcut_delivered` direct event.
    pub fn record_shortcut_delivered(&self) {
        let pushed = if let Ok(mut guard) = self.mutable.lock() {
            let now = now_unix_s();
            guard.shortcut_delivery_count += 1;
            guard.shortcut_last_delivered_at = Some(now);
            guard.shortcut_test_armed = false;
            let shortcut = guard.shortcut.clone();
            let count = guard.shortcut_delivery_count;
            guard.push_event(DirectEvent {
                seq: 0,
                kind: DirectEventKind::ShortcutDelivered,
                request_id: None,
                binding_id: None,
                text: None,
                audio_b64: None,
                sample_rate: None,
                reason: None,
                shortcut: Some(shortcut),
                delivery_count: Some(count),
                timestamp: now,
                voice_metrics: None,
            });
            true
        } else {
            false
        };
        if pushed {
            self.direct_event_notify.notify_waiters();
        }
    }

    /// Enqueue a direct UI event (e.g. `direct_submit`, `voice_onset`, `voice_utterance`, `direct_cancel`, `restart_requested`).
    pub fn enqueue_direct_event(&self, event: DirectEvent) -> DirectEvent {
        let pushed = {
            let mut guard = self.mutable.lock().unwrap();
            guard.push_event(event)
        };
        self.direct_event_notify.notify_waiters();
        pushed
    }
}

pub struct RunningServer {
    pub addr: SocketAddr,
    pub state: Arc<DaemonState>,
    pub join_handle: tokio::task::JoinHandle<()>,
}

impl RunningServer {
    pub fn shutdown(self) {
        self.state.trigger_shutdown();
        self.join_handle.abort();
    }
}

/// Bind strictly to `127.0.0.1:0` and start serving HTTP/1.1 requests.
pub async fn start_loopback_server(
    config: ServerConfig,
    backend: Arc<dyn ComputerBackend>,
) -> std::io::Result<RunningServer> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let (state, mut shutdown_rx) = DaemonState::new(config, backend);
    let serve_state = Arc::clone(&state);

    let join_handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    match accept_res {
                        Ok((stream, _peer)) => {
                            let io = TokioIo::new(stream);
                            let st = Arc::clone(&serve_state);
                            tokio::spawn(async move {
                                let svc = service_fn(move |req| {
                                    let st = Arc::clone(&st);
                                    async move { Ok::<_, std::convert::Infallible>(handle_request(st, req).await) }
                                });
                                let _ = http1::Builder::new()
                                    .keep_alive(false)
                                    .serve_connection(io, svc)
                                    .await;
                            });
                        }
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(10)).await;
                        }
                    }
                }
            }
        }
    });

    Ok(RunningServer {
        addr,
        state,
        join_handle,
    })
}

fn ct_eq_str(actual: Option<&str>, expected: &str) -> bool {
    let Some(a) = actual else {
        return false;
    };
    let a_bytes = a.as_bytes();
    let e_bytes = expected.as_bytes();
    if a_bytes.len() != e_bytes.len() {
        return false;
    }
    bool::from(a_bytes.ct_eq(e_bytes))
}

fn header_str<'a>(req: &'a Request<Incoming>, name: &str) -> Option<&'a str> {
    req.headers().get(name).and_then(|v| v.to_str().ok())
}

fn json_response<T: Serialize>(status: StatusCode, payload: &T) -> Response<Full<Bytes>> {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let mut resp = Response::new(Full::new(Bytes::from(body)));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    resp
}

fn error_response(
    status: StatusCode,
    instance_id: &str,
    request_id: &str,
    code: &str,
    message: impl Into<String>,
    retryable: bool,
    details: Value,
) -> Response<Full<Bytes>> {
    let env = ErrorEnvelope::new(instance_id, request_id, code, message, retryable, details);
    json_response(status, &env)
}

fn backend_error_response(
    instance_id: &str,
    request_id: &str,
    err: BackendError,
) -> Response<Full<Bytes>> {
    let status = StatusCode::from_u16(err.http_status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    error_response(
        status,
        instance_id,
        request_id,
        err.code,
        err.message,
        err.retryable,
        err.details,
    )
}

async fn handle_request(
    state: Arc<DaemonState>,
    req: Request<Incoming>,
) -> Response<Full<Bytes>> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let instance_id = state.config.instance_id.clone();

    // 1. Every endpoint (including GET /health) requires constant-time session key verification.
    let provided_key = header_str(&req, HEADER_SESSION_KEY);
    if !ct_eq_str(provided_key, &state.config.session_key) {
        return error_response(
            StatusCode::UNAUTHORIZED,
            &instance_id,
            "",
            "unauthorized",
            "missing or invalid X-Local-Operator-Computer-Key",
            false,
            empty_details(),
        );
    }

    // 2. GET /health returns bare JSON (no envelope) and does not require instance pinning header.
    if method == Method::GET && path == "/health" {
        let resp = HealthResponse {
            proto: PROTO_VERSION,
            ok: true,
            host: "computer".to_string(),
            instance_id,
            ready: true,
        };
        return json_response(StatusCode::OK, &resp);
    }

    // 3. Every other endpoint requires X-Local-Operator-Computer-Instance pinning and POST JSON.
    let provided_instance = header_str(&req, HEADER_INSTANCE_ID);
    if !ct_eq_str(provided_instance, &state.config.instance_id) {
        return error_response(
            StatusCode::CONFLICT,
            &instance_id,
            "",
            "instance_mismatch",
            "missing or mismatched X-Local-Operator-Computer-Instance",
            true,
            empty_details(),
        );
    }

    if method != Method::POST {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            &instance_id,
            "",
            "method_not_allowed",
            "only POST is accepted on RPC endpoints",
            false,
            empty_details(),
        );
    }

    // Verify Content-Type is application/json (allow charset suffix).
    let ct_ok = header_str(&req, "content-type")
        .map(|v| {
            v.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
        .unwrap_or(false);
    if !ct_ok {
        return error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            &instance_id,
            "",
            "unsupported_media_type",
            "Content-Type must be application/json",
            false,
            empty_details(),
        );
    }

    let presentation = Presentation::from_headers(req.headers());
    let provided_control_key = header_str(&req, HEADER_CONTROL_KEY).map(str::to_string);

    // 4. Read body with strict 16 MiB cap.
    let limited = Limited::new(req.into_body(), MAX_BODY_BYTES);
    let body_bytes = match limited.collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &instance_id,
                "",
                "payload_too_large",
                "request body exceeds 16 MiB limit",
                false,
                empty_details(),
            );
        }
    };

    // 5. Parse strict envelope (rejects duplicate keys, unknown top-level fields, non-finite numbers).
    let envelope = match parse_strict_envelope(&body_bytes) {
        Ok(env) => env,
        Err(msg) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                &instance_id,
                "",
                "invalid_request",
                msg,
                false,
                empty_details(),
            );
        }
    };

    if envelope.proto != PROTO_VERSION {
        return error_response(
            StatusCode::BAD_REQUEST,
            &instance_id,
            &envelope.request_id,
            "unsupported_proto",
            format!("expected proto {}, got {}", PROTO_VERSION, envelope.proto),
            false,
            empty_details(),
        );
    }

    let control_authorized =
        ct_eq_str(provided_control_key.as_deref(), &state.config.control_key);

    dispatch_post(&state, &path, envelope, control_authorized, presentation).await
}

fn require_direct_ui_control(
    state: &DaemonState,
    envelope: &RequestEnvelope,
    control_authorized: bool,
    endpoint: &str,
) -> Option<Response<Full<Bytes>>> {
    if envelope.invocation_source != InvocationSource::DirectUi || !control_authorized {
        return Some(error_response(
            StatusCode::FORBIDDEN,
            &state.config.instance_id,
            &envelope.request_id,
            "source_forbidden",
            format!(
                "{endpoint} requires invocation_source=\"direct_ui\" and valid private control key; agent_tool calls are strictly silent and produce zero windows and zero focus changes"
            ),
            false,
            empty_details(),
        ));
    }
    None
}

async fn dispatch_post(
    state: &Arc<DaemonState>,
    path: &str,
    envelope: RequestEnvelope,
    control_authorized: bool,
    presentation: Presentation,
) -> Response<Full<Bytes>> {
    let inst = state.config.instance_id.as_str();
    let req_id = envelope.request_id.clone();
    let read_generation = state.cursor.generation();

    match path {
        "/status" => {
            if let Err(msg) = parse_strict_params::<StatusParams>(&envelope.params) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    inst,
                    &req_id,
                    "invalid_params",
                    msg,
                    false,
                    empty_details(),
                );
            }
            // Check physical interruption so status reflects truthful lease state.
            let snap = state.backend.status_snapshot();
            let (active_lease, listening, capture_tier) = {
                let mut m = state.mutable.lock().unwrap();
                state.poll_human(&mut m);
                let lease = m.leases.active_lease();
                let tier = if m.active_transient_capture {
                    1
                } else {
                    m.leases.steady_capture_tier()
                };
                (lease, m.listening, tier)
            };
            let result = StatusResult {
                platform: runtime_platform().to_string(),
                arch: runtime_arch().to_string(),
                app_version: state.config.app_version.clone(),
                capabilities: snap.capabilities,
                permissions: snap.permissions,
                frontmost_app_id: snap.frontmost_app_id,
                displays: snap.displays,
                active_lease,
                listening,
                capture_tier,
            };
            json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
        }

        "/cursor/state" => {
            let params: CursorStateParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            if let Err(msg) = params.validate() {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    inst,
                    &req_id,
                    "invalid_params",
                    msg,
                    false,
                    empty_details(),
                );
            }
            let supported = state.cursor.is_supported();
            let snap = state.cursor.apply(params);
            let result = CursorStateResult {
                supported,
                mode: snap.mode,
                visible: supported && snap.visible,
                x: snap.x,
                y: snap.y,
                display_id: snap.display_id,
                label: snap.label,
                ttl_ms: snap.ttl_ms,
                updated_at: snap.updated_at,
            };
            json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
        }

        "/apps" => {
            let params: AppsParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            // Serialize activation with acquisition so a focus call cannot
            // slip between the background gate and the platform operation.
            let mut guard = state.mutable.lock().unwrap();
            let activating = matches!(params.operation.as_str(), "focus" | "launch");
            if activating {
                let leased = guard.leases.active_lease().is_some();
                if state.poll_human(&mut guard) && leased {
                    return backend_error_response(inst, &req_id, interrupted());
                }
                if state.backend.is_secure_input_active() {
                    return backend_error_response(
                        inst,
                        &req_id,
                        BackendError::forbidden(
                            "secure_input_active",
                            "refusing activation on a protected desktop",
                        ),
                    );
                }
                if let Some(active) = guard.leases.active_lease() {
                    if active.mode == "background"
                        || guard.leases.require_owner(&envelope).is_err()
                        || params.target != active.target
                    {
                        return backend_error_response(inst, &req_id, lease_mismatch());
                    }
                } else if envelope.lease_id.is_some() {
                    return backend_error_response(inst, &req_id, lease_mismatch());
                }
            }
            let res = match params.operation.as_str() {
                "list" => state.backend.list_apps(),
                "focus" => match params.target {
                    Some(ref target) => {
                        if let Err(denial) = state.policy.check_target_allowed(target, None) {
                            return error_response(
                                StatusCode::FORBIDDEN,
                                inst,
                                &req_id,
                                denial.code,
                                denial.reason,
                                false,
                                empty_details(),
                            );
                        }
                        // Focusing raises another application's window: bind and
                        // policy-check the app it resolves to first.
                        match authorize_resolved_target(state, target) {
                            Ok(bound) => state.backend.focus_app(&bound),
                            Err(e) => Err(e),
                        }
                    }
                    None => Err(BackendError::bad_request(
                        "invalid_params",
                        "apps focus requires target",
                    )),
                },
                "launch" => match params.target {
                    Some(ref target) => {
                        if let Err(denial) = state.policy.check_target_allowed(target, None) {
                            return error_response(
                                StatusCode::FORBIDDEN,
                                inst,
                                &req_id,
                                denial.code,
                                denial.reason,
                                false,
                                empty_details(),
                            );
                        }
                        state.backend.launch_app(target)
                    }
                    None => Err(BackendError::bad_request(
                        "invalid_params",
                        "apps launch requires target",
                    )),
                },
                other => Err(BackendError::bad_request(
                    "invalid_params",
                    format!("unknown apps operation {other:?}"),
                )),
            };
            drop(guard);
            if activating && res.is_ok() {
                if let Some(target) = &params.target {
                    present_read(state, &envelope, &presentation, target, read_generation);
                }
            }
            match res {
                Ok((apps, focused_window_id)) => json_response(
                    StatusCode::OK,
                    &SuccessEnvelope::new(
                        inst,
                        &req_id,
                        AppsResult {
                            apps,
                            focused_window_id,
                        },
                    ),
                ),
                Err(e) => backend_error_response(inst, &req_id, e),
            }
        }

        "/observe" => {
            let params: ObserveParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            let background = {
                let mut m = state.mutable.lock().unwrap();
                // Begin a passive cue's human-input baseline before observation.
                state.poll_human(&mut m);
                if envelope.lease_id.is_some() {
                    let lease = match m.leases.require_owner(&envelope) {
                        Ok(l) => l,
                        Err(e) => {
                            return backend_error_response(
                                inst,
                                &req_id,
                                BackendError::conflict(e.code(), e.message(), false),
                            )
                        }
                    };
                    if !lease.target.as_ref().is_some_and(|t| lease_covers(t, &params.target)) {
                        return backend_error_response(inst, &req_id, target_mismatch());
                    }
                    (lease.mode == "background").then_some(lease)
                } else {
                    None
                }
            };
            if let Err(denial) = state.policy.check_target_allowed(&params.target, None) {
                return error_response(
                    StatusCode::FORBIDDEN,
                    inst,
                    &req_id,
                    denial.code,
                    denial.reason,
                    false,
                    empty_details(),
                );
            }
            if state.backend.is_secure_input_active() {
                return error_response(
                    StatusCode::FORBIDDEN,
                    inst,
                    &req_id,
                    "secure_input_denied",
                    "OS secure input / protected desktop is active; observation refused",
                    true,
                    empty_details(),
                );
            }
            // Policy on the RESOLVED app, before anything is read from it. The
            // backend is handed `bound_target`; everything stored or echoed
            // below keeps the caller's `params.target`.
            let (bound_target, pid) = match resolve_authorized(state, &params.target) {
                Ok(pair) => pair,
                Err(e) => return backend_error_response(inst, &req_id, e),
            };
            let binding = background.map(|lease| ActionBinding {
                lease, observed: params.target.clone(), resolved: bound_target.clone(), pid,
            });
            if let Some(binding) = &binding {
                if binding.pid.is_none() || binding.pid != binding.lease.background_pid {
                    return backend_error_response(inst, &req_id, target_mismatch());
                }
            }
            let obs_id = format!("obs_{}", Uuid::new_v4().simple());
            let ts = now_unix_s();
            match params.mode.as_str() {
                "ax" | "ax_diff" => {
                    // Tier 0: strictly AX only, NEVER touches screen capture!
                    let read = match &binding {
                        Some(binding) => binding.observe_ax(state, params.max_depth),
                        None => state.backend.observe_ax(&bound_target, params.max_depth),
                    };
                    let raw = match read {
                        Ok(r) => r,
                        Err(e) => return backend_error_response(inst, &req_id, e),
                    };
                    if let Err(denial) = state
                        .policy
                        .check_target_allowed(&params.target, raw.window_title.as_deref())
                    {
                        return error_response(
                            StatusCode::FORBIDDEN,
                            inst,
                            &req_id,
                            denial.code,
                            denial.reason,
                            false,
                            empty_details(),
                        );
                    }
                    let want_diff = params.mode == "ax_diff";
                    let origin = raw
                        .window_bounds
                        .as_ref()
                        .map(|b| (b.x.round() as i64, b.y.round() as i64))
                        .unwrap_or((0, 0));
                    let tree = {
                        let mut m = state.mutable.lock().unwrap();
                        if let Some(binding) = &binding {
                            if let Err(err) = binding.active(state, &mut m) {
                                return backend_error_response(inst, &req_id, err);
                            }
                        }
                        let t = m.diff_engine.build_tree(
                            &obs_id,
                            &params.target,
                            raw.nodes,
                            want_diff,
                            params.base_observation_id.as_deref(),
                            params.line_budget,
                        );
                        m.record_observation(
                            obs_id.clone(),
                            StoredObservation {
                                target: params.target.clone(),
                                frame_id: None,
                                geometry: None,
                                window_bounds_origin: origin,
                                window_title: raw.window_title.clone(),
                            },
                        );
                        t
                    };
                    present_read(state, &envelope, &presentation, &bound_target, read_generation);
                    let result = Observation {
                        observation_id: obs_id,
                        target: Some(params.target),
                        captured_at: ts,
                        mode: params.mode,
                        tree: Some(tree),
                        frame: None,
                        window_title: raw.window_title,
                        secure_input: state.backend.is_secure_input_active(),
                    };
                    json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
                }
                "window_screenshot" | "screenshot" => {
                    // Tier 1: one-shot window-scoped screenshot with immediate teardown.
                    {
                        if let Some(binding) = &binding {
                            if let Err(err) = binding.anchor(state) {
                                return backend_error_response(inst, &req_id, err);
                            }
                        }
                        let mut m = state.mutable.lock().unwrap();
                        m.active_transient_capture = true;
                    }
                    let capture_res = state
                        .backend
                        .capture_window_screenshot(&bound_target, params.scale);
                    {
                        let mut m = state.mutable.lock().unwrap();
                        m.active_transient_capture = false;
                    }
                    if let Some(binding) = &binding {
                        if let Err(err) = binding.anchor(state) {
                            return backend_error_response(inst, &req_id, err);
                        }
                    }
                    let frame = match capture_res {
                        Ok(f) => f,
                        Err(e) => return backend_error_response(inst, &req_id, e),
                    };
                    if let Err(denial) = state
                        .policy
                        .check_target_allowed(&params.target, frame.window_title.as_deref())
                    {
                        return error_response(
                            StatusCode::FORBIDDEN,
                            inst,
                            &req_id,
                            denial.code,
                            denial.reason,
                            false,
                            empty_details(),
                        );
                    }
                    let frame_id = format!("frm_{}", Uuid::new_v4().simple());
                    let origin = frame
                        .window_bounds
                        .as_ref()
                        .map(|b| (b.x.round() as i64, b.y.round() as i64))
                        .unwrap_or((0, 0));
                    {
                        let mut m = state.mutable.lock().unwrap();
                        m.record_observation(
                            obs_id.clone(),
                            StoredObservation {
                                target: params.target.clone(),
                                frame_id: Some(frame_id.clone()),
                                geometry: Some(frame.geometry.clone()),
                                window_bounds_origin: origin,
                                window_title: frame.window_title.clone(),
                            },
                        );
                    }
                    present_read(state, &envelope, &presentation, &bound_target, read_generation);
                    let result = Observation {
                        observation_id: obs_id,
                        target: Some(params.target),
                        captured_at: ts,
                        mode: params.mode,
                        tree: None,
                        frame: Some(Frame {
                            frame_id,
                            mime_type: "image/png".to_string(),
                            data_b64: Some(frame.png_base64),
                            artifact_path: None,
                            sha256: None,
                            geometry: frame.geometry,
                        }),
                        window_title: frame.window_title,
                        secure_input: state.backend.is_secure_input_active(),
                    };
                    json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
                }
                other => error_response(
                    StatusCode::BAD_REQUEST,
                    inst,
                    &req_id,
                    "invalid_params",
                    format!("unsupported observe mode {other:?}"),
                    false,
                    empty_details(),
                ),
            }
        }

        "/act" => {
            let params: ActParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            let settle = params.settle.as_str();
            match execute_single_action(
                state,
                &envelope,
                &params.action,
                params.target.as_ref(),
                &presentation,
            )
            .await
            {
                Ok((mut receipt, binding)) => {
                    apply_settle(settle).await;
                    receipt.settled = settle != "none";
                    if params.return_diff == Some(true) {
                        if let Some(post_obs) = capture_post_diff_observation(
                            state,
                            &binding,
                            params.action.observation_id(),
                        ) {
                            receipt.new_observation_id = Some(post_obs.observation_id.clone());
                            receipt.post_observation = Some(post_obs);
                        }
                    }
                    json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, receipt))
                }
                Err(e) => backend_error_response(inst, &req_id, e),
            }
        }

        "/batch" => {
            let params: BatchParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            let settle = params.settle.as_str();
            if let Err(e) = preflight_background(state, &envelope, &params.actions, params.target.as_ref()) {
                return backend_error_response(inst, &req_id, e);
            }
            let total = params.actions.len();
            let mut receipts = Vec::with_capacity(total);
            let mut last_binding = None;
            for (idx, action) in params.actions.iter().enumerate() {
                match execute_single_action(state, &envelope, action, params.target.as_ref(), &presentation)
                    .await
                {
                    Ok((receipt, binding)) => {
                        last_binding = Some(binding);
                        receipts.push(receipt);
                    }
                    Err(mut err) => {
                        let remaining = total.saturating_sub(idx + 1);
                        err.details = json!({
                            "receipts": receipts,
                            "completed": idx,
                            "failed_index": idx,
                            "remaining": remaining,
                        });
                        // Ensure HTTP 4xx/409 status on batch failure per locked contract.
                        if err.http_status < 400 || err.http_status >= 500 {
                            err.http_status = 409;
                        }
                        return backend_error_response(inst, &req_id, err);
                    }
                }
            }
            apply_settle(settle).await;
            let post_observation = if params.return_diff == Some(true) {
                last_binding.as_ref().zip(receipts.last()).and_then(|(binding, receipt)| {
                    capture_post_diff_observation(state, binding, &receipt.observation_id)
                })
            } else {
                None
            };
            let result = BatchResult {
                receipts,
                completed: total,
                failed_index: None,
                remaining: 0,
                post_observation,
            };
            json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
        }

        "/lease" => {
            let params: LeaseParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            let mut m = state.mutable.lock().unwrap();
            let leased = m.leases.active_lease().is_some();
            if state.poll_human(&mut m) && leased && params.operation != "release" {
                return backend_error_response(inst, &req_id, interrupted());
            }
            if let Some(active) = m.leases.active_lease() {
                if params.operation != "acquire"
                    && (active.worker_id != envelope.worker_id
                        || (active.mode == "background"
                            && (envelope.lease_id.as_ref() != Some(&active.lease_id)
                                || params.mode.as_ref().is_some_and(|mode| mode != &active.mode)
                                || (params.target.is_some() && params.target != active.target))))
                {
                    return backend_error_response(inst, &req_id, lease_mismatch());
                }
                if active.mode == "background" && params.operation == "renew" {
                    if let Err(err) = check_background_owner(state, &active) {
                        return backend_error_response(inst, &req_id, err);
                    }
                }
            }
            match params.operation.as_str() {
                "acquire" => {
                    if let Some(ref target) = params.target {
                        if let Err(denial) = state.policy.check_target_allowed(target, None) {
                            return error_response(
                                StatusCode::FORBIDDEN,
                                inst,
                                &req_id,
                                denial.code,
                                denial.reason,
                                false,
                                empty_details(),
                            );
                        }
                    }
                    let mode = params.mode.as_deref().unwrap_or("input");
                    let pid = if mode == "background" {
                        if !state.backend.supports_background_ax() {
                            return backend_error_response(
                                inst,
                                &req_id,
                                BackendError::unsupported("background_ax is unavailable"),
                            );
                        }
                        let Some(target) = params
                            .target
                            .as_ref()
                            .filter(|t| t.window_id.as_deref().is_some_and(|w| !w.trim().is_empty()))
                        else {
                            return backend_error_response(
                                inst,
                                &req_id,
                                BackendError::bad_request(
                                    "invalid_params",
                                    "background requires an explicit window_id from /apps",
                                ),
                            );
                        };
                        match background_owner(state, target) {
                            Ok(pid) => Some(pid),
                            Err(err) => return backend_error_response(inst, &req_id, err),
                        }
                    } else {
                        None
                    };
                    match m.leases.acquire_for(
                        &envelope,
                        mode,
                        params.target,
                        params.ttl_s,
                        pid,
                        presentation.desktop,
                    ) {
                        Ok(lease) => {
                            // Reset platform physical-interruption baseline on lease acquire so
                            // pre-lease user activity never falsely revokes the first /act.
                            state.backend.on_lease_acquired();
                            state.cursor.hide();
                            json_response(
                                StatusCode::OK,
                                &SuccessEnvelope::new(
                                    inst,
                                    &req_id,
                                    LeaseResult {
                                        lease_id: Some(lease.lease_id.clone()),
                                        lease: Some(lease),
                                    },
                                ),
                            )
                        }
                        Err(err) => {
                            let status = if err.code() == "desktop_busy" {
                                StatusCode::CONFLICT
                            } else {
                                StatusCode::BAD_REQUEST
                            };
                            error_response(
                                status,
                                inst,
                                &req_id,
                                err.code(),
                                err.message(),
                                status == StatusCode::CONFLICT,
                                empty_details(),
                            )
                        }
                    }
                }
                "renew" => {
                    match m.leases.renew(
                        &envelope.session_id,
                        envelope.lease_id.as_deref(),
                        params.ttl_s,
                    ) {
                        Ok(lease) => json_response(
                            StatusCode::OK,
                            &SuccessEnvelope::new(
                                inst,
                                &req_id,
                                LeaseResult {
                                    lease_id: Some(lease.lease_id.clone()),
                                    lease: Some(lease),
                                },
                            ),
                        ),
                        Err(err) => error_response(
                            StatusCode::CONFLICT,
                            inst,
                            &req_id,
                            err.code(),
                            err.message(),
                            false,
                            empty_details(),
                        ),
                    }
                }
                "release" => {
                    let release_res = m
                        .leases
                        .release(&envelope.session_id, envelope.lease_id.as_deref());
                    drop(m);
                    match release_res {
                        Ok(released) => {
                            // Always hide the agent cursor overlay immediately on lease release.
                            state.cursor.hide();
                            json_response(
                                StatusCode::OK,
                                &SuccessEnvelope::new(
                                    inst,
                                    &req_id,
                                    LeaseResult {
                                        lease_id: released.as_ref().map(|l| l.lease_id.clone()),
                                        lease: None,
                                    },
                                ),
                            )
                        }
                        Err(err) => error_response(
                            StatusCode::CONFLICT,
                            inst,
                            &req_id,
                            err.code(),
                            err.message(),
                            false,
                            empty_details(),
                        ),
                    }
                }
                other => error_response(
                    StatusCode::BAD_REQUEST,
                    inst,
                    &req_id,
                    "invalid_params",
                    format!("unknown lease operation {other:?}"),
                    false,
                    empty_details(),
                ),
            }
        }

        "/permissions/guide" => {
            let params: PermissionsGuideParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            if !matches!(
                params.permission.as_str(),
                "accessibility" | "screen_recording" | "microphone" | "input"
            ) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    inst,
                    &req_id,
                    "invalid_params",
                    format!("unknown permission {:?}", params.permission),
                    false,
                    empty_details(),
                );
            }
            if params.open {
                if let Some(resp) = require_direct_ui_control(
                    state,
                    &envelope,
                    control_authorized,
                    "/permissions/guide (open=true)",
                ) {
                    return resp;
                }
            }
            match state
                .backend
                .permissions_guide(&params.permission, params.open)
            {
                Ok(out) => json_response(
                    StatusCode::OK,
                    &SuccessEnvelope::new(
                        inst,
                        &req_id,
                        PermissionsGuideResult {
                            permission: params.permission,
                            state: out.state,
                            opened: out.opened,
                            restart_required: out.restart_required,
                            instructions: out.instructions,
                        },
                    ),
                ),
                Err(e) => backend_error_response(inst, &req_id, e),
            }
        }

        "/hud/show" => {
            if let Some(resp) =
                require_direct_ui_control(state, &envelope, control_authorized, "/hud/show")
            {
                return resp;
            }
            let params: HudShowParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            match state.backend.hud_show(&params.binding_id) {
                Ok(visible) => json_response(
                    StatusCode::OK,
                    &SuccessEnvelope::new(inst, &req_id, HudVisibilityResult { visible }),
                ),
                Err(e) => backend_error_response(inst, &req_id, e),
            }
        }

        "/hud/hide" => {
            if let Some(resp) =
                require_direct_ui_control(state, &envelope, control_authorized, "/hud/hide")
            {
                return resp;
            }
            let params: HudHideParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            match state.backend.hud_hide(&params.binding_id) {
                Ok(visible) => json_response(
                    StatusCode::OK,
                    &SuccessEnvelope::new(inst, &req_id, HudVisibilityResult { visible }),
                ),
                Err(e) => backend_error_response(inst, &req_id, e),
            }
        }

        "/hud/display" => {
            if let Some(resp) =
                require_direct_ui_control(state, &envelope, control_authorized, "/hud/display")
            {
                return resp;
            }
            let params: HudDisplayParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            match state
                .backend
                .hud_display(&params.binding_id, &params.message_id, &params.text)
            {
                Ok(displayed) => json_response(
                    StatusCode::OK,
                    &SuccessEnvelope::new(inst, &req_id, HudDisplayResult { displayed }),
                ),
                Err(e) => backend_error_response(inst, &req_id, e),
            }
        }

        "/voice/toggle" => {
            if let Some(resp) =
                require_direct_ui_control(state, &envelope, control_authorized, "/voice/toggle")
            {
                return resp;
            }
            let params: VoiceToggleParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            match state
                .backend
                .voice_toggle(params.enabled, &params.binding_id)
            {
                Ok((enabled, session_id)) => {
                    {
                        let mut m = state.mutable.lock().unwrap();
                        m.listening = enabled;
                    }
                    json_response(
                        StatusCode::OK,
                        &SuccessEnvelope::new(
                            inst,
                            &req_id,
                            VoiceToggleResult {
                                enabled,
                                session_id,
                            },
                        ),
                    )
                }
                Err(e) => backend_error_response(inst, &req_id, e),
            }
        }

        "/shortcut/configure" => {
            if let Some(resp) = require_direct_ui_control(
                state,
                &envelope,
                control_authorized,
                "/shortcut/configure",
            ) {
                return resp;
            }
            let params: ShortcutConfigureParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            let (registered, error) = match state
                .backend
                .configure_shortcut(&params.shortcut, params.enabled)
            {
                Ok(reg) => (reg, None),
                Err(e) => (false, Some(e.message)),
            };
            {
                let mut m = state.mutable.lock().unwrap();
                if error.is_none() {
                    m.shortcut = params.shortcut.clone();
                    m.shortcut_enabled = params.enabled;
                    m.shortcut_registered = registered;
                }
            }
            let result = ShortcutConfigureResult {
                ok: true,
                registered,
                shortcut: params.shortcut,
                enabled: params.enabled,
                error,
            };
            json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
        }

        "/shortcut/test" => {
            if let Some(resp) =
                require_direct_ui_control(state, &envelope, control_authorized, "/shortcut/test")
            {
                return resp;
            }
            let params: ShortcutTestParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            let mut m = state.mutable.lock().unwrap();
            match params.mode.as_str() {
                "arm" => {
                    m.shortcut_test_armed = true;
                }
                "status" => {}
                "cancel" => {
                    m.shortcut_test_armed = false;
                }
                other => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        format!("shortcut test mode must be \"arm\", \"status\", or \"cancel\", got {other:?}"),
                        false,
                        empty_details(),
                    );
                }
            }
            let result = ShortcutTestResult {
                ok: true,
                armed: m.shortcut_test_armed,
                registered: m.shortcut_registered,
                shortcut: m.shortcut.clone(),
                delivery_count: m.shortcut_delivery_count,
                last_delivered_at: m.shortcut_last_delivered_at,
            };
            json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
        }

        "/direct/events" => {
            if let Some(resp) =
                require_direct_ui_control(state, &envelope, control_authorized, "/direct/events")
            {
                return resp;
            }
            let params: DirectEventsParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            let wait_ms = params.wait_ms.unwrap_or(0).min(30_000);
            let mut shutdown_rx = state.subscribe_shutdown();

            // Register the waiter BEFORE locking and inspecting the queue so a
            // concurrent `enqueue_direct_event` between unlock and `.await` can
            // NEVER lose a wakeup (guaranteed < 1 ms delivery).
            let notified = state.direct_event_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            let (mut events, mut latest_seq) = {
                let mut m = state.mutable.lock().unwrap();
                if params.ack_seq > 0 {
                    while m
                        .direct_events
                        .front()
                        .map(|e| e.seq <= params.ack_seq)
                        .unwrap_or(false)
                    {
                        m.direct_events.pop_front();
                    }
                }
                let evs: Vec<DirectEvent> = m
                    .direct_events
                    .iter()
                    .filter(|e| e.seq > params.after_seq)
                    .cloned()
                    .collect();
                (evs, m.latest_direct_seq)
            };

            if events.is_empty() && wait_ms > 0 && !*shutdown_rx.borrow() {
                tokio::select! {
                    _ = tokio::time::timeout(Duration::from_millis(wait_ms), notified) => {}
                    _ = shutdown_rx.changed() => {}
                }
                let m = state.mutable.lock().unwrap();
                events = m
                    .direct_events
                    .iter()
                    .filter(|e| e.seq > params.after_seq)
                    .cloned()
                    .collect();
                latest_seq = m.latest_direct_seq;
            }

            let result = DirectEventsResult { events, latest_seq };
            json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
        }

        "/direct/ack" => {
            if let Some(resp) =
                require_direct_ui_control(state, &envelope, control_authorized, "/direct/ack")
            {
                return resp;
            }
            let params: DirectAckParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            if params.request_id.trim().is_empty() {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    inst,
                    &req_id,
                    "invalid_params",
                    "request_id must not be empty",
                    false,
                    empty_details(),
                );
            }
            state.backend.direct_ack(
                &params.request_id,
                params.accepted,
                params.error.as_deref(),
                params.partial_transcript.as_deref(),
            );
            let result = DirectAckResult {
                ok: true,
                request_id: params.request_id,
            };
            json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
        }

        "/restart" => {
            if let Some(resp) =
                require_direct_ui_control(state, &envelope, control_authorized, "/restart")
            {
                return resp;
            }
            let params: RestartParams = match parse_strict_params(&envelope.params) {
                Ok(p) => p,
                Err(msg) => {
                    return error_response(
                        StatusCode::BAD_REQUEST,
                        inst,
                        &req_id,
                        "invalid_params",
                        msg,
                        false,
                        empty_details(),
                    );
                }
            };
            if params.reason != "after_tcc_restart" {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    inst,
                    &req_id,
                    "invalid_params",
                    format!("unsupported restart reason {:?}", params.reason),
                    false,
                    empty_details(),
                );
            }
            if let Some(ref cfg_dir) = state.config.config_dir {
                let checkpoint = RestartCheckpoint {
                    reason: params.reason.clone(),
                    old_instance_id: inst.to_string(),
                    respawn_self: params.respawn_self,
                    checkpointed_at: now_unix_s(),
                };
                if let Err(e) = write_restart_checkpoint(cfg_dir, &checkpoint) {
                    return error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        inst,
                        &req_id,
                        "internal_error",
                        format!("failed to write restart checkpoint: {e}"),
                        true,
                        empty_details(),
                    );
                }
            }
            match state.backend.request_restart(&params.reason) {
                Ok(()) => {
                    let result = RestartResult {
                        accepted: true,
                        old_instance_id: inst.to_string(),
                    };
                    // Flush JSON response first, then clean up host.json and exit cleanly.
                    // Only self-respawn when `respawn_self == true` (standalone non-Electron mode);
                    // otherwise Electron's ComputerHostManager is the single restart owner.
                    let st_clone = Arc::clone(state);
                    let respawn_self = params.respawn_self;
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        if let Some(ref cfg_dir) = st_clone.config.config_dir {
                            remove_host_record_if_owned(cfg_dir, &st_clone.config.instance_id);
                        }
                        if respawn_self {
                            if let Ok(exe) = std::env::current_exe() {
                                let mut cmd = std::process::Command::new(exe);
                                cmd.arg("--after-tcc-restart");
                                if let Some(ref cfg_dir) = st_clone.config.config_dir {
                                    cmd.arg("--config-dir").arg(cfg_dir);
                                }
                                let _ = cmd.spawn();
                            }
                        }
                        st_clone.trigger_shutdown();
                    });
                    json_response(StatusCode::OK, &SuccessEnvelope::new(inst, &req_id, result))
                }
                Err(e) => backend_error_response(inst, &req_id, e),
            }
        }

        _ => error_response(
            StatusCode::NOT_FOUND,
            inst,
            &req_id,
            "not_found",
            format!("unknown endpoint {path}"),
            false,
            empty_details(),
        ),
    }
}

async fn apply_settle(settle: &str) {
    match settle {
        "change" => tokio::time::sleep(Duration::from_millis(50)).await,
        "idle" => tokio::time::sleep(Duration::from_millis(120)).await,
        _ => {}
    }
}

/// Resolve `target` to the running app the backend will act on, apply policy to
/// THAT app, and return the target bound to it.
///
/// WHY: `check_target_allowed` only sees the id the caller sent. With blanket
/// access there is no per-app approval behind it, so the hard deny-list and the
/// live user blocklist must also hold for the application the platform really
/// resolves the request to (its reported `app_id` and display `name`), and an
/// app the platform could not name is refused. This runs before every
/// observation, capture, focus change and input action.
///
/// The returned target carries the RESOLVED app id (plus the caller's
/// `window_id`, which resolution has just confirmed that app owns). Backends
/// resolve again when they bind a window handle; handing them the resolved id
/// instead of the caller's spelling means that second resolution starts from the
/// identity that was just policy-checked and cannot drift to a different app
/// that merely shares a display name. Responses, stored observations and lease
/// comparisons keep using the caller's target, so the wire contract is unchanged.
///
/// A session with no window list at all (Wayland/headless Linux reports
/// `capability_unsupported` from `list_apps`) has nothing to resolve against.
/// The request is passed through unchanged there: the only target-bound
/// operation such a session supports is the accessibility lookup, which binds
/// by exact name to the requested id that `check_target_allowed` already
/// cleared, and every backend re-applies the hard policy if it does bind a
/// window after all (`platform::resolve::resolve_target`).
fn authorize_resolved_target(state: &DaemonState, target: &Target) -> Result<Target, BackendError> {
    resolve_authorized(state, target).map(|(resolved, _)| resolved)
}

fn resolve_authorized(state: &DaemonState, target: &Target) -> Result<(Target, Option<u32>), BackendError> {
    let app = match state.backend.resolve_target_app(target) {
        Ok(app) => app,
        Err(err) if err.code == "capability_unsupported" => return Ok((target.clone(), None)),
        Err(err) => return Err(err),
    };
    state
        .policy
        .check_resolved_app_allowed(&app)
        .map_err(|denial| BackendError::forbidden(denial.code, denial.reason))?;
    let resolved = Target {
        app_id: app.app_id,
        // Pin the selected window across platform dispatch and presentation;
        // a focus change must not redirect a cue to another window of the app.
        window_id: target.window_id.clone().or_else(|| app.windows.first().map(|w| w.window_id.clone())),
    };
    Ok((resolved, app.pid.filter(|p| *p != 0)))
}

fn lease_mismatch() -> BackendError {
    BackendError::conflict("lease_required", "operation does not match the active lease", false)
}

fn target_mismatch() -> BackendError {
    BackendError::conflict(
        "target_mismatch",
        "observation, window or process does not match the active lease",
        false,
    )
}

fn interrupted() -> BackendError {
    BackendError::conflict("user_interrupted", "physical input revoked the lease", false)
}

fn lease_covers(lease: &Target, observed: &Target) -> bool {
    targets_compatible(lease, observed)
        && (lease.window_id.is_none() || lease.window_id == observed.window_id)
}

fn checked_anchor(state: &DaemonState, target: &Target, desktop: bool) -> Result<CursorAnchor, BackendError> {
    resolve_anchor(state, target, desktop).map(|(anchor, _)| anchor)
}

fn resolve_anchor(state: &DaemonState, target: &Target, desktop: bool) -> Result<(CursorAnchor, String), BackendError> {
    if state.backend.is_secure_input_active() {
        return Err(BackendError::forbidden("secure_input_active", "protected desktop"));
    }
    let app = state.backend.resolve_target_app(target)?;
    state.policy.check_resolved_app_allowed(&app).map_err(|d| BackendError::forbidden(d.code, d.reason))?;
    let window = app
        .windows
        .iter()
        .find(|w| target.window_id.as_ref().is_none_or(|id| id == &w.window_id))
        .ok_or_else(target_mismatch)?;
    state
        .policy
        .check_target_allowed(target, Some(&window.title))
        .map_err(|d| BackendError::forbidden(d.code, d.reason))?;
    let anchor = CursorAnchor {
        window_id: window.window_id.clone(),
        pid: app.pid.filter(|pid| *pid != 0).ok_or_else(target_mismatch)?,
        desktop,
        control_pane: None,
    };
    Ok((anchor, app.app_id))
}

fn background_owner(state: &DaemonState, target: &Target) -> Result<u32, BackendError> {
    Ok(checked_anchor(state, target, false)?.pid)
}

fn present_read(
    state: &DaemonState,
    request: &RequestEnvelope,
    presentation: &Presentation,
    target: &Target,
    generation: u64,
) {
    if !state.cursor.is_supported() || request.invocation_source != InvocationSource::AgentTool {
        return;
    }
    let mut m = state.mutable.lock().unwrap();
    let active = m.leases.active_lease();
    let desktop = match &active {
        Some(lease) if m.leases.require_owner(request).is_ok() => lease.desktop_cursor,
        None if request.lease_id.is_none() => presentation.desktop,
        _ => return,
    };
    if state.poll_human(&mut m) || state.cursor.generation() != generation {
        return;
    }
    let Ok(anchor) = checked_anchor(state, target, desktop) else {
        state.cursor.hide();
        return;
    };
    if active.as_ref().and_then(|l| l.background_pid).is_some_and(|p| p != anchor.pid) {
        state.cursor.hide();
        return;
    }
    state.cursor.apply_at(
        CursorStateParams {
            mode: crate::protocol::CursorMode::Hover,
            x: None,
            y: None,
            display_id: None,
            label: presentation.label.clone(),
            ttl_ms: Some(1_500),
        },
        Some(anchor),
    );
}

/// Unlike a foreground batch (truthful partial receipts), an unsafe
/// background plan must be rejected before even its safe prefix executes.
fn preflight_background(
    state: &DaemonState,
    request: &RequestEnvelope,
    actions: &[Action],
    requested: Option<&Target>,
) -> Result<(), BackendError> {
    let mut m = state.mutable.lock().unwrap();
    state.poll_human(&mut m);
    if m.leases.active_lease().is_some_and(|l| l.mode == "background") {
        let lease = m.leases.require_owner(request).map_err(|_| lease_mismatch())?;
        for (index, action) in actions.iter().enumerate() {
            if let Err(mut err) = validate_background_action(&m, &lease, action, requested) {
                err.details = json!({ "receipts": [], "completed": 0, "failed_index": index, "remaining": actions.len() });
                return Err(err);
            }
        }
    }
    Ok(())
}

fn validate_background_action(
    m: &MutableState,
    lease: &LeaseInfo,
    action: &Action,
    requested: Option<&Target>,
) -> Result<(), BackendError> {
    use crate::protocol::AxOp;
    validate_action(action).map_err(|e| BackendError::bad_request("invalid_action", e))?;
    let target = lease.target.as_ref().ok_or_else(target_mismatch)?;
    let id = action.observation_id();
    let obs = m.observations.get(id).ok_or_else(|| {
        BackendError::conflict("stale_observation", "observe the target window first", true)
    })?;
    if !lease_covers(target, &obs.target) || requested.is_some_and(|t| !targets_compatible(t, target)) {
        return Err(target_mismatch());
    }
    match action {
        Action::Wait { .. } | Action::WaitUntil { .. } => Ok(()),
        Action::AxAction { node_ref, ax_op, .. } if matches!(ax_op, AxOp::Press | AxOp::SetValue) => {
            let node = m
                .diff_engine
                .get_node(id, node_ref)
                .ok_or_else(|| BackendError::not_found("element_not_found", "observe the control first"))?;
            check_node_input_allowed(node).map_err(|d| BackendError::forbidden(d.code, d.reason))?;
            if !node.enabled
                || !node.actions.iter().any(|a| a == ax_op.as_str())
                || m.diff_engine.resolve_stable_key(&obs.target, node_ref).is_none()
            {
                return Err(BackendError::unsupported("control does not support this background action"));
            }
            Ok(())
        }
        _ => Err(BackendError::unsupported("background permits only semantic press/set_value and waits")),
    }
}

fn check_background_owner(state: &DaemonState, lease: &LeaseInfo) -> Result<(), BackendError> {
    let target = lease.target.as_ref().ok_or_else(target_mismatch)?;
    if Some(background_owner(state, target)?) != lease.background_pid {
        return Err(target_mismatch());
    }
    Ok(())
}

// A confirmed action and its optional read have different lifetimes. Keep
// the exact dispatched app/window/process, not a fresh lookup by display
// name or the session's current lease after a wait, settle or UIA queue.
#[derive(Clone)]
struct ActionBinding {
    lease: LeaseInfo,
    observed: Target,
    resolved: Target,
    pid: Option<u32>,
}

impl ActionBinding {
    fn active(&self, state: &DaemonState, m: &mut MutableState) -> Result<(), BackendError> {
        state.poll_human(m);
        // Lease IDs are unique across reacquisitions, including by this worker.
        m.leases.require_active(&self.lease.session_id, Some(&self.lease.lease_id))
            .map_err(|e| BackendError::conflict(e.code(), e.message(), false))?;
        Ok(())
    }

    fn anchor(&self, state: &DaemonState) -> Result<CursorAnchor, BackendError> {
        self.active(state, &mut state.mutable.lock().unwrap())?;
        let (anchor, app_id) = resolve_anchor(state, &self.resolved, self.lease.desktop_cursor)?;
        if app_id != self.resolved.app_id
            || Some(anchor.pid) != self.pid
            || Some(&anchor.window_id) != self.resolved.window_id.as_ref()
        {
            return Err(target_mismatch());
        }
        self.active(state, &mut state.mutable.lock().unwrap())?;
        Ok(anchor)
    }

    fn observe_ax(
        &self,
        state: &Arc<DaemonState>,
        depth: Option<usize>,
    ) -> Result<crate::backend::AxObservationRaw, BackendError> {
        let anchor = self.anchor(state)?;
        let raw = state.backend.observe_bound_ax(
            &self.resolved, depth, anchor.pid, self.provider_check(state),
        )?;
        // The provider may have blocked while ownership changed. Reject its
        // result before publishing even a cache entry for a replacement window.
        self.anchor(state)?;
        Ok(raw)
    }

    fn provider_check(&self, state: &Arc<DaemonState>) -> crate::backend::BackgroundCheck {
        let binding = self.clone();
        let live = Arc::clone(state);
        Box::new(move |scope| match scope {
            crate::backend::GuardScope::Lease => binding.active(&live, &mut live.mutable.lock().unwrap()),
            crate::backend::GuardScope::Target => binding.anchor(&live).map(|_| ()),
        })
    }
}

fn targets_compatible(requested: &Target, existing: &Target) -> bool {
    if !requested
        .app_id
        .trim()
        .eq_ignore_ascii_case(existing.app_id.trim())
    {
        return false;
    }
    if let (Some(req_w), Some(ex_w)) = (requested.window_id.as_deref(), existing.window_id.as_deref()) {
        if req_w != ex_w {
            return false;
        }
    }
    true
}

fn capture_post_diff_observation(
    state: &Arc<DaemonState>,
    binding: &ActionBinding,
    base_observation_id: &str,
) -> Option<Observation> {
    let target = &binding.observed;
    let raw = binding.observe_ax(state, Some(8)).ok()?;
    if state
        .policy
        .check_target_allowed(target, raw.window_title.as_deref())
        .is_err()
    {
        return None;
    }
    let obs_id = format!("obs_{}", Uuid::new_v4().simple());
    let ts = now_unix_s();
    let origin = raw
        .window_bounds
        .as_ref()
        .map(|b| (b.x.round() as i64, b.y.round() as i64))
        .unwrap_or((0, 0));
    let tree = {
        let mut m = state.mutable.lock().unwrap();
        binding.active(state, &mut m).ok()?;
        let t = m.diff_engine.build_tree(
            &obs_id,
            target,
            raw.nodes,
            true,
            Some(base_observation_id),
            Some(120),
        );
        m.record_observation(
            obs_id.clone(),
            StoredObservation {
                target: target.clone(),
                frame_id: None,
                geometry: None,
                window_bounds_origin: origin,
                window_title: raw.window_title.clone(),
            },
        );
        t
    };
    Some(Observation {
        observation_id: obs_id,
        target: Some(target.clone()),
        captured_at: ts,
        mode: "ax_diff".to_string(),
        tree: Some(tree),
        frame: None,
        window_title: raw.window_title,
        secure_input: false, // checked by anchor() after the provider returned
    })
}

/// Stream leases are strictly read-only. Reject every `/act` and `/batch`
/// step before resolving a target, checking observations, or synthesizing input.
fn ensure_lease_can_execute_action(lease: &crate::protocol::LeaseInfo, _action: &Action) -> Result<(), BackendError> {
    if lease.mode == "stream" {
        return Err(BackendError::forbidden(
            "stream_lease_read_only",
            "Stream leases are read-only; release the stream lease and acquire an input lease before acting.",
        ));
    }
    Ok(())
}

async fn execute_single_action(
    state: &Arc<DaemonState>,
    envelope: &RequestEnvelope,
    action: &Action,
    requested_target: Option<&Target>,
    presentation: &Presentation,
) -> Result<(Receipt, ActionBinding), BackendError> {
    if let Err(msg) = validate_action(action) {
        return Err(BackendError::bad_request("invalid_action", msg));
    }

    // Human-first yield: check physical interruption BEFORE running any action.
    state.poll_human(&mut state.mutable.lock().unwrap());

    if state.backend.is_secure_input_active() {
        return Err(BackendError::forbidden(
            "secure_input_active",
            "OS secure input / protected desktop is active; input refused",
        ));
    }

    let (lease, obs, resolved_ax_node) = {
        let mut m = state.mutable.lock().unwrap();
        let lease = m
            .leases
            .require_owner(envelope)
            .map_err(|e| BackendError::conflict(e.code(), e.message(), false))?;

        // A stream lease is read-only: refuse before target resolution or any
        // input synthesis, even if the caller also supplies a valid observation.
        ensure_lease_can_execute_action(&lease, action)?;

        let obs_id = action.observation_id();
        let obs = m.observations.get(obs_id).cloned().ok_or_else(|| {
            BackendError::conflict(
                "stale_observation",
                format!("observation_id {obs_id:?} not found; call /observe before acting"),
                true,
            )
        })?;

        if !lease.target.as_ref().is_some_and(|t| lease_covers(t, &obs.target)) {
            return Err(target_mismatch());
        }
        if lease.mode == "background" {
            validate_background_action(&m, &lease, action, requested_target)?;
        }
        let ax_node = if let Action::AxAction { node_ref, .. } = action {
            let node = m.diff_engine.get_node(obs_id, node_ref).cloned();
            let stable_key = m
                .diff_engine
                .resolve_stable_key(&obs.target, node_ref)
                .map(str::to_string);
            Some((node, stable_key))
        } else {
            None
        };

        (lease, obs, ax_node)
    };

    // Re-check hard deny-list + live user blocklist and cross-check optional target against lease & observation targets.
    if let Some(ref lease_target) = lease.target {
        if let Err(denial) = state.policy.check_target_allowed(lease_target, None) {
            return Err(BackendError::forbidden(denial.code, denial.reason));
        }
        if let Some(req_target) = requested_target {
            if !targets_compatible(req_target, lease_target) {
                return Err(BackendError::conflict(
                    "target_mismatch",
                    format!(
                        "requested target {:?} does not match active lease target {:?}",
                        req_target.app_id, lease_target.app_id
                    ),
                    false,
                ));
            }
        }
    }
    if let Some(req_target) = requested_target {
        if let Err(denial) = state.policy.check_target_allowed(req_target, None) {
            return Err(BackendError::forbidden(denial.code, denial.reason));
        }
        if !targets_compatible(req_target, &obs.target) {
            return Err(BackendError::conflict(
                "target_mismatch",
                format!(
                    "requested target {:?} does not match observation target {:?}",
                    req_target.app_id, obs.target.app_id
                ),
                true,
            ));
        }
    }
    if let Err(denial) = state
        .policy
        .check_target_allowed(&obs.target, obs.window_title.as_deref())
    {
        return Err(BackendError::forbidden(denial.code, denial.reason));
    }

    // Policy on the app the observation's target resolves to NOW, before any
    // input is synthesized: the target must still be running, still be the app
    // that was observed, and still be off the deny and block lists. A plain
    // `wait` only sleeps (it touches no application), so it is the one action
    // that does not need a live target.
    let background = lease.mode == "background";
    let (acting_target, pid) = match resolve_authorized(state, &obs.target) {
        Ok(pair) => pair,
        Err(_) if !background && matches!(action, Action::Wait { .. }) => (obs.target.clone(), None),
        Err(e) => return Err(e),
    };
    if background && (pid.is_none() || pid != lease.background_pid) {
        return Err(target_mismatch());
    }
    let binding = ActionBinding { lease, observed: obs.target.clone(), resolved: acting_target.clone(), pid };

    // Resolve coordinates or AX node references.
    let mut mapped_coords: Option<(i64, i64)> = None;
    let mut mapped_end_coords: Option<(i64, i64)> = None;
    let resolved = match action {
        Action::Click {
            frame_id,
            x,
            y,
            button,
            modifiers,
            ..
        } => {
            let (nx, ny) = resolve_frame_point(&obs, frame_id, *x, *y)?;
            mapped_coords = Some((nx, ny));
            ResolvedAction::Click {
                native_x: nx,
                native_y: ny,
                button: button.as_str().to_string(),
                modifiers: modifiers.clone(),
            }
        }
        Action::DoubleClick {
            frame_id,
            x,
            y,
            button,
            modifiers,
            ..
        } => {
            let (nx, ny) = resolve_frame_point(&obs, frame_id, *x, *y)?;
            mapped_coords = Some((nx, ny));
            ResolvedAction::DoubleClick {
                native_x: nx,
                native_y: ny,
                button: button.as_str().to_string(),
                modifiers: modifiers.clone(),
            }
        }
        Action::Drag {
            frame_id,
            start_x,
            start_y,
            end_x,
            end_y,
            button,
            duration_ms,
            modifiers,
            ..
        } => {
            let (sx, sy) = resolve_frame_point(&obs, frame_id, *start_x, *start_y)?;
            let (ex, ey) = resolve_frame_point(&obs, frame_id, *end_x, *end_y)?;
            mapped_coords = Some((sx, sy));
            mapped_end_coords = Some((ex, ey));
            ResolvedAction::Drag {
                start_x: sx,
                start_y: sy,
                end_x: ex,
                end_y: ey,
                button: button.as_str().to_string(),
                duration_ms: *duration_ms,
                modifiers: modifiers.clone(),
            }
        }
        Action::Scroll {
            frame_id,
            x,
            y,
            delta_x,
            delta_y,
            modifiers,
            ..
        } => {
            let (nx, ny) = resolve_frame_point(&obs, frame_id, *x, *y)?;
            mapped_coords = Some((nx, ny));
            ResolvedAction::Scroll {
                native_x: nx,
                native_y: ny,
                delta_x: *delta_x,
                delta_y: *delta_y,
                modifiers: modifiers.clone(),
            }
        }
        Action::Type { text, .. } => ResolvedAction::Type { text: text.clone() },
        Action::Key { keys, .. } => ResolvedAction::Key { keys: keys.clone() },
        Action::PasteText { text, keys, .. } => ResolvedAction::PasteText {
            text: text.clone(),
            keys: keys.clone(),
        },
        Action::Wait { duration_ms, .. } => ResolvedAction::Wait {
            duration_ms: *duration_ms,
        },
        Action::AxAction {
            node_ref,
            ax_op,
            value,
            ..
        } => {
            let (node_opt, stable_key) = resolved_ax_node.clone().unwrap_or((None, None));
            let Some(node) = node_opt else {
                return Err(BackendError::not_found(
                    "element_not_found",
                    format!("ref {node_ref:?} not present in observation {}", action.observation_id()),
                ));
            };
            if let Err(denial) = check_node_input_allowed(&node) {
                return Err(BackendError::forbidden(denial.code, denial.reason));
            }
            ResolvedAction::AxAction {
                target: acting_target.clone(),
                node_ref: node_ref.clone(),
                stable_key,
                ax_op: ax_op.as_str().to_string(),
                value: value.clone(),
            }
        }
        Action::WaitUntil {
            until,
            r#match: match_expr,
            timeout_ms,
            ..
        } => ResolvedAction::WaitUntil {
            target: acting_target.clone(),
            until: until.as_str().to_string(),
            match_expr: match_expr.clone(),
            timeout_ms: *timeout_ms,
        },
    };

    let started = std::time::Instant::now();
    if background {
        binding.anchor(state)?;
    }
    let feedback = |completed, control: Option<crate::backend::ControlCue>| {
        if !state.cursor.is_supported() || envelope.invocation_source != InvocationSource::AgentTool {
            return None;
        }
        let mut anchor = binding.anchor(state).ok()?;
        anchor.control_pane = control.map(|c| c.pane);
        let mut m = state.mutable.lock().unwrap();
        binding.active(state, &mut m).ok()?;
        Some(present_action(&state.cursor, &resolved, Some(anchor), presentation.label.clone(), control, completed))
    };
    let waiting = matches!(resolved, ResolvedAction::Wait { .. } | ResolvedAction::WaitUntil { .. });
    let pending_cue = if waiting || matches!(resolved, ResolvedAction::Drag { .. }) {
        feedback(false, None)
    } else {
        None
    };

    // Route every failure (including expiry during sleep) through the same
    // generation-safe teardown. A completed mutation is never reclassified as
    // failed just because its optional feedback or observation became unsafe.
    let result: crate::backend::SemanticResult = async {
        let result = match &resolved {
            ResolvedAction::Wait { duration_ms } => {
                let mut remaining = *duration_ms;
                while remaining > 0 {
                    let step = remaining.min(50);
                    tokio::time::sleep(Duration::from_millis(step)).await;
                    remaining -= step;
                    binding.active(state, &mut state.mutable.lock().unwrap())?;
                }
                (json!({ "waited_ms": duration_ms }), None)
            }
            other if background => state.backend.execute_background_action(
                &acting_target,
                binding.pid.ok_or_else(target_mismatch)?,
                other,
                binding.provider_check(state),
            )?,
            other @ (ResolvedAction::AxAction { .. } | ResolvedAction::WaitUntil { .. }) => {
                state.backend.execute_foreground_semantic(&acting_target, binding.pid, other, binding.provider_check(state))?
            }
            other => (state.backend.execute_action(&acting_target, other)?, None),
        };
        if waiting {
            if background {
                binding.anchor(state)?;
            } else {
                binding.active(state, &mut state.mutable.lock().unwrap())?;
            }
        }
        Ok(result)
    }.await;
    let mut details = match result {
        Ok((details, control)) => {
            if !waiting {
                feedback(true, control);
            }
            details
        }
        Err(err) => {
            if err.code == "user_interrupted" {
                let mut m = state.mutable.lock().unwrap();
                if m.leases.require_owner(envelope).is_ok() {
                    m.leases.interrupt_by_user();
                }
            }
            if let Some(generation) = pending_cue {
                state.cursor.expire_if_generation(generation);
            }
            return Err(err);
        }
    };

    if let Value::Object(ref mut map) = details {
        if let Some((nx, ny)) = mapped_coords {
            map.insert("mapped_native_x".to_string(), json!(nx));
            map.insert("mapped_native_y".to_string(), json!(ny));
        }
        if let Some((ex, ey)) = mapped_end_coords {
            map.insert("mapped_end_x".to_string(), json!(ex));
            map.insert("mapped_end_y".to_string(), json!(ey));
        }
    }

    Ok((
        Receipt {
            action_kind: action.kind_name().to_string(),
            observation_id: action.observation_id().to_string(),
            ok: true,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            settled: false,
            new_observation_id: None,
            details,
            post_observation: None,
        },
        binding,
    ))
}

fn resolve_frame_point(
    obs: &StoredObservation,
    frame_id: &str,
    x: i64,
    y: i64,
) -> Result<(i64, i64), BackendError> {
    let expected_frame = obs.frame_id.as_deref().ok_or_else(|| {
        BackendError::bad_request(
            "missing_frame",
            "pointer action requires an observation with a captured frame_id",
        )
    })?;
    if expected_frame != frame_id {
        return Err(BackendError::conflict(
            "frame_mismatch",
            format!("frame_id {frame_id:?} does not match observation's frame {expected_frame:?}"),
            true,
        ));
    }
    let geom = obs.geometry.as_ref().ok_or_else(|| {
        BackendError::internal("stored frame observation missing geometry")
    })?;
    let (nx, ny) = geom
        .map_point(x, y)
        .map_err(|e| BackendError::bad_request("out_of_bounds", e.to_string()))?;
    Ok((obs.window_bounds_origin.0 + nx, obs.window_bounds_origin.1 + ny))
}


#[cfg(test)]
mod stream_lease_tests {
    use super::*;
    use crate::protocol::LeaseInfo;

    fn stream_lease() -> LeaseInfo {
        LeaseInfo {
            lease_id: "lease-stream".to_string(),
            mode: "stream".to_string(),
            background_pid: None,
            desktop_cursor: false,
            session_id: "session-1".to_string(),
            turn_id: None,
            worker_id: None,
            target: Some(Target {
                app_id: "com.apple.TextEdit".to_string(),
                window_id: Some("w1".to_string()),
            }),
            acquired_at: 100.0,
            expires_at: 160.0,
            interrupted: false,
        }
    }

    #[test]
    fn stream_lease_rejects_all_actions_before_target_resolution() {
        let lease = stream_lease();
        let click = Action::Click {
            observation_id: "obs-1".to_string(),
            frame_id: "f-1".to_string(),
            x: 10,
            y: 20,
            button: crate::protocol::MouseButton::Left,
            modifiers: vec![],
        };
        let err = ensure_lease_can_execute_action(&lease, &click).unwrap_err();
        assert_eq!(err.http_status, 403);
        assert_eq!(err.code, "stream_lease_read_only");

        // Even a pure wait is rejected under a stream lease: it is not an input lease.
        let wait = Action::Wait { observation_id: "obs-1".to_string(), duration_ms: 1 };
        let err = ensure_lease_can_execute_action(&lease, &wait).unwrap_err();
        assert_eq!(err.code, "stream_lease_read_only");

        // The same helper allows input and background leases through.
        for mode in ["input", "background"] {
            let mut other = lease.clone();
            other.mode = mode.to_string();
            assert!(ensure_lease_can_execute_action(&other, &click).is_ok());
        }
    }
}
