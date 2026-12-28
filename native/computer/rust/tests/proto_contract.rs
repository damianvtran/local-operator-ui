//! Full end-to-end `proto: 1` contract verification against the real loopback HTTP/1.1 server
//! and real compiled `--lo-computer-probe` CLI binary.

use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1 as client_http1;
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpStream;

use local_operator_computer::discovery::{
    generate_hex_key, restart_checkpoint_path, write_host_record, HostRecord,
};
use local_operator_computer::platform::mock::MockBackend;
use local_operator_computer::protocol::{
    CursorMode, DirectEvent, DirectEventKind, VoiceLatencyMetrics, HEADER_CONTROL_KEY,
    HEADER_INSTANCE_ID, HEADER_SESSION_KEY,
};
use local_operator_computer::server::{start_loopback_server, ServerConfig};

async fn send_http(
    port: u16,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> (StatusCode, Value) {
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let io = TokioIo::new(stream);
    let (mut sender, conn) = client_http1::handshake(io).await.unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("host", format!("127.0.0.1:{port}"));
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    for &(k, v) in headers {
        builder = builder.header(k, v);
    }
    let req = builder
        .body(Full::new(Bytes::from(body.unwrap_or("").to_string())))
        .unwrap();

    let resp = sender.send_request(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let parsed: Value = serde_json::from_slice(&bytes).unwrap_or_else(|e| {
        panic!("invalid JSON body ({e}): {}", String::from_utf8_lossy(&bytes));
    });
    (status, parsed)
}

fn envelope(source: &str, session_id: &str, lease_id: Option<&str>, params: Value) -> String {
    json!({
        "proto": 1,
        "request_id": uuid::Uuid::new_v4().to_string(),
        "invocation_source": source,
        "session_id": session_id,
        "turn_id": "turn-1",
        "worker_id": null,
        "lease_id": lease_id,
        "params": params,
    })
    .to_string()
}

#[tokio::test]
async fn health_auth_and_instance_pinning_enforced() {
    let backend = Arc::new(MockBackend::new());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-health-test".to_string();

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key,
            app_version: "0.1.0".to_string(),
            config_dir: None,
        },
        backend,
    )
    .await
    .unwrap();
    let port = running.addr.port();

    // Missing key on /health -> 401
    let (status, _) = send_http(port, Method::GET, "/health", &[], None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Valid key on /health -> bare JSON with instance_id (no envelope)
    let (status, body) = send_http(
        port,
        Method::GET,
        "/health",
        &[(HEADER_SESSION_KEY, &session_key)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["proto"], 1);
    assert_eq!(body["ok"], true);
    assert_eq!(body["host"], "computer");
    assert_eq!(body["instance_id"], instance_id);
    assert_eq!(body["ready"], true);

    // POST /status without instance header -> 409 instance_mismatch
    let body_str = envelope("agent_tool", "s1", None, json!({}));
    let (status, err) = send_http(
        port,
        Method::POST,
        "/status",
        &[(HEADER_SESSION_KEY, &session_key)],
        Some(&body_str),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["error"]["code"], "instance_mismatch");

    // Duplicate keys rejected -> 400
    let dup_json = r#"{"proto":1,"proto":1,"request_id":"r1","invocation_source":"agent_tool","session_id":"s1","params":{}}"#;
    let (status, err) = send_http(
        port,
        Method::POST,
        "/status",
        &[
            (HEADER_SESSION_KEY, &session_key),
            (HEADER_INSTANCE_ID, &instance_id),
        ],
        Some(dup_json),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["ok"], false);

    running.shutdown();
}

#[tokio::test]
async fn agent_tool_direct_control_gate_produces_zero_windows_and_zero_focus_changes() {
    let backend = Arc::new(MockBackend::new());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-gate-test".to_string();

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key: control_key.clone(),
            app_version: "0.1.0".to_string(),
            config_dir: None,
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();

    let base_headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
    ];
    let with_ctrl_headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
        (HEADER_CONTROL_KEY, control_key.as_str()),
    ];

    let gated_calls = vec![
        ("/hud/show", json!({"binding_id": "b1"})),
        ("/hud/hide", json!({"binding_id": "b1"})),
        (
            "/hud/display",
            json!({"binding_id": "b1", "message_id": "m1", "text": "Hello"}),
        ),
        (
            "/voice/toggle",
            json!({"enabled": true, "binding_id": "b1"}),
        ),
        ("/restart", json!({"reason": "after_tcc_restart"})),
        (
            "/shortcut/configure",
            json!({"shortcut": "ctrl+space", "enabled": true}),
        ),
        ("/shortcut/test", json!({"mode": "arm"})),
        ("/direct/events", json!({"after_seq": 0, "ack_seq": 0})),
        (
            "/direct/ack",
            json!({"request_id": "req-1", "accepted": true, "error": null, "partial_transcript": null}),
        ),
        (
            "/permissions/guide",
            json!({"permission": "accessibility", "open": true}),
        ),
    ];

    // 1. agent_tool even WITH control key must be 403 source_forbidden, 0 windows, 0 focus changes.
    for (path, params) in &gated_calls {
        let req = envelope("agent_tool", "s1", None, params.clone());
        let (status, body) =
            send_http(port, Method::POST, path, &with_ctrl_headers, Some(&req)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "path {path} must reject agent_tool");
        assert_eq!(body["error"]["code"], "source_forbidden");
    }

    // 2. direct_ui WITHOUT control key must also be 403 source_forbidden, 0 windows, 0 focus changes.
    for (path, params) in &gated_calls {
        let req = envelope("direct_ui", "s1", None, params.clone());
        let (status, body) = send_http(port, Method::POST, path, &base_headers, Some(&req)).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "path {path} must reject missing control key"
        );
        assert_eq!(body["error"]["code"], "source_forbidden");
    }

    assert_eq!(backend.hud_window_creations.load(Ordering::SeqCst), 0);
    assert_eq!(backend.focus_changes.load(Ordering::SeqCst), 0);
    assert_eq!(backend.voice_calls.load(Ordering::SeqCst), 0);
    assert_eq!(backend.restart_calls.load(Ordering::SeqCst), 0);

    // 3. agent_tool on /permissions/guide with open:false is allowed (read-only status check).
    let read_only = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"permission": "accessibility", "open": false}),
    );
    let (status, body) = send_http(
        port,
        Method::POST,
        "/permissions/guide",
        &base_headers,
        Some(&read_only),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["opened"], false);
    assert_eq!(backend.hud_window_creations.load(Ordering::SeqCst), 0);

    // 4. direct_ui WITH valid control key succeeds.
    let show_req = envelope("direct_ui", "s1", None, json!({"binding_id": "b1"}));
    let (status, body) = send_http(
        port,
        Method::POST,
        "/hud/show",
        &with_ctrl_headers,
        Some(&show_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["visible"], true);
    assert_eq!(backend.hud_window_creations.load(Ordering::SeqCst), 1);

    running.shutdown();
}

#[tokio::test]
async fn coordinate_mapping_golden_vectors_ax_diff_lease_and_batch_partial_receipts() {
    let backend = Arc::new(MockBackend::new());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-flow-test".to_string();

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key,
            app_version: "0.1.0".to_string(),
            config_dir: None,
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();
    let headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
    ];
    let target = json!({"app_id": "com.example.editor", "window_id": "win-1"});

    // Acquire input lease for session s1
    let acquire = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"operation": "acquire", "mode": "input", "target": target, "ttl_s": 30}),
    );
    let (status, lease_resp) =
        send_http(port, Method::POST, "/lease", &headers, Some(&acquire)).await;
    assert_eq!(status, StatusCode::OK);
    let lease_id = lease_resp["result"]["lease_id"].as_str().unwrap().to_string();

    // Competing session s2 gets 409 desktop_busy
    let acquire2 = envelope(
        "agent_tool",
        "s2",
        None,
        json!({"operation": "acquire", "mode": "input", "target": target}),
    );
    let (status, err) = send_http(port, Method::POST, "/lease", &headers, Some(&acquire2)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["error"]["code"], "desktop_busy");

    // Observe Tier-1 window_screenshot (800x500 -> 1600x1000 golden frame)
    let obs_req = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({"target": target, "mode": "window_screenshot"}),
    );
    let (status, obs_resp) =
        send_http(port, Method::POST, "/observe", &headers, Some(&obs_req)).await;
    assert_eq!(status, StatusCode::OK);
    let obs_id = obs_resp["result"]["observation_id"].as_str().unwrap().to_string();
    let frame_id = obs_resp["result"]["frame"]["frame_id"].as_str().unwrap().to_string();

    // Verify all 4 golden vectors through real HTTP /act!
    for ((mx, my), (ex, ey)) in [
        ((0, 0), (0, 0)),
        ((400, 250), (800, 500)),
        ((798, 498), (1596, 996)),
        ((799, 499), (1599, 999)),
    ] {
        let act_req = envelope(
            "agent_tool",
            "s1",
            Some(&lease_id),
            json!({
                "action": {
                    "kind": "click",
                    "observation_id": obs_id,
                    "frame_id": frame_id,
                    "x": mx,
                    "y": my,
                }
            }),
        );
        let (status, resp) = send_http(port, Method::POST, "/act", &headers, Some(&act_req)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(resp["result"]["details"]["mapped_native_x"], ex);
        assert_eq!(resp["result"]["details"]["mapped_native_y"], ey);
    }

    // Out-of-bounds coordinate (800, 499) rejected with 400
    let oob_req = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({
            "action": {
                "kind": "click",
                "observation_id": obs_id,
                "frame_id": frame_id,
                "x": 800,
                "y": 499,
            }
        }),
    );
    let (status, err) = send_http(port, Method::POST, "/act", &headers, Some(&oob_req)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(err["error"]["code"], "out_of_bounds");

    // Hard deny-list: observing Windows UAC consent.exe is refused (403 hard_denied_surface)
    let uac_req = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"target": {"app_id": "consent.exe"}, "mode": "ax"}),
    );
    let (status, err) = send_http(port, Method::POST, "/observe", &headers, Some(&uac_req)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err["error"]["code"], "hard_denied_surface");

    // Observe AX full -> observe AX diff -> attempt ax_action on password field (e3) -> 403
    let ax_full = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({"target": target, "mode": "ax"}),
    );
    let (status, ax_resp) =
        send_http(port, Method::POST, "/observe", &headers, Some(&ax_full)).await;
    assert_eq!(status, StatusCode::OK);
    let ax_obs_id = ax_resp["result"]["observation_id"].as_str().unwrap().to_string();
    assert_eq!(ax_resp["result"]["tree"]["kind"], "full");
    assert_eq!(ax_resp["result"]["tree"]["nodes"][2]["redacted"], true);
    let secret_ref = ax_resp["result"]["tree"]["nodes"][2]["ref"].as_str().unwrap().to_string();

    let secret_act = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({
            "action": {
                "kind": "ax_action",
                "observation_id": ax_obs_id,
                "ref": secret_ref,
                "ax_op": "set_value",
                "value": "hunter2"
            }
        }),
    );
    let (status, err) = send_http(port, Method::POST, "/act", &headers, Some(&secret_act)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(err["error"]["code"], "secure_input_active");

    // Batch execution partial failure receipts: fail on the 2nd action (index 1 in batch).
    let current_exec_count = backend.executed_actions.lock().unwrap().len();
    *backend.fail_on_action_index.lock().unwrap() = Some(current_exec_count + 1);
    let batch_req = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({
            "actions": [
                {"kind": "type", "observation_id": obs_id, "text": "hello"},
                {"kind": "key", "observation_id": obs_id, "keys": ["enter"]},
                {"kind": "type", "observation_id": obs_id, "text": "world"},
            ]
        }),
    );
    let (status, err) = send_http(port, Method::POST, "/batch", &headers, Some(&batch_req)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["ok"], false);
    assert_eq!(err["error"]["details"]["completed"], 1);
    assert_eq!(err["error"]["details"]["failed_index"], 1);
    assert_eq!(err["error"]["details"]["remaining"], 1);
    assert_eq!(err["error"]["details"]["receipts"].as_array().unwrap().len(), 1);
    *backend.fail_on_action_index.lock().unwrap() = None;

    // Physical input yields control immediately with `user_interrupted` and revokes lease.
    backend.physical_interrupted.store(true, Ordering::SeqCst);
    let interrupted_act = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({"action": {"kind": "type", "observation_id": obs_id, "text": "nope"}}),
    );
    let (status, err) =
        send_http(port, Method::POST, "/act", &headers, Some(&interrupted_act)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["error"]["code"], "user_interrupted");

    // Subsequent call with the revoked lease still reports `user_interrupted` (never auto-resumes).
    let (status, err2) =
        send_http(port, Method::POST, "/act", &headers, Some(&interrupted_act)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err2["error"]["code"], "user_interrupted");

    running.shutdown();
}

#[test]
fn cli_probe_flag_prints_exact_marker_and_exits_zero() {
    let bin = env!("CARGO_BIN_EXE_local-operator-computer");
    let out = Command::new(bin)
        .arg("--lo-computer-probe")
        .output()
        .expect("spawn local-operator-computer --lo-computer-probe");
    assert!(
        out.status.success(),
        "probe exited {:?}: {}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    let line = stdout.trim();
    assert!(
        line.starts_with("LOCAL_OPERATOR_COMPUTER_PROBE "),
        "unexpected probe line: {line:?}"
    );
    let json_part = &line["LOCAL_OPERATOR_COMPUTER_PROBE ".len()..];
    let parsed: Value = serde_json::from_str(json_part).expect("valid probe JSON");
    assert_eq!(parsed["ok"], true);
    assert_eq!(parsed["proto"], 1);
    assert_eq!(parsed["bundle_id"], "com.local-operator.computer");
    assert!(parsed["platform"].as_str().is_some());
    assert!(parsed["arch"].as_str().is_some());
    assert!(parsed["version"].as_str().is_some());
}

#[tokio::test]
async fn direct_ui_shortcuts_events_ack_restart_checkpoint_and_return_diff() {
    let tmp = tempfile::tempdir().unwrap();
    let backend = Arc::new(MockBackend::new());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-direct-ext-test".to_string();

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key: control_key.clone(),
            app_version: "0.1.0".to_string(),
            config_dir: Some(tmp.path().to_path_buf()),
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();

    // Write owned host.json so we can verify /restart cleans it up and writes checkpoint.
    let host_record = HostRecord::new(
        instance_id.clone(),
        port,
        session_key.clone(),
        "0.1.0".to_string(),
        vec!["ax".to_string()],
    );
    let host_path = write_host_record(tmp.path(), &host_record).unwrap();
    assert!(host_path.exists());

    let ctrl_headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
        (HEADER_CONTROL_KEY, control_key.as_str()),
    ];
    let agent_headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
    ];

    // 1. /shortcut/configure succeeds and registers chord.
    let cfg_req = envelope(
        "direct_ui",
        "desktop-ui",
        None,
        json!({"shortcut": "ctrl+space", "enabled": true}),
    );
    let (status, body) = send_http(
        port,
        Method::POST,
        "/shortcut/configure",
        &ctrl_headers,
        Some(&cfg_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["ok"], true);
    assert_eq!(body["result"]["registered"], true);
    assert_eq!(body["result"]["shortcut"], "ctrl+space");
    assert_eq!(body["result"]["enabled"], true);
    assert!(body["result"]["error"].is_null());

    // Simulate OS registration failure -> registered:false + error message.
    backend.fail_shortcut_configure.store(true, Ordering::SeqCst);
    let fail_cfg_req = envelope(
        "direct_ui",
        "desktop-ui",
        None,
        json!({"shortcut": "ctrl+shift+k", "enabled": true}),
    );
    let (status, body) = send_http(
        port,
        Method::POST,
        "/shortcut/configure",
        &ctrl_headers,
        Some(&fail_cfg_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["ok"], true);
    assert_eq!(body["result"]["registered"], false);
    assert!(body["result"]["error"].as_str().unwrap().contains("already registered"));
    backend.fail_shortcut_configure.store(false, Ordering::SeqCst);

    // 2. /shortcut/test arm -> trigger native hotkey -> status + /direct/events receives shortcut_delivered.
    let arm_req = envelope("direct_ui", "desktop-ui", None, json!({"mode": "arm"}));
    let (status, body) = send_http(
        port,
        Method::POST,
        "/shortcut/test",
        &ctrl_headers,
        Some(&arm_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["armed"], true);
    assert_eq!(body["result"]["delivery_count"], 0);

    backend.trigger_shortcut();

    let status_req = envelope("direct_ui", "desktop-ui", None, json!({"mode": "status"}));
    let (status, body) = send_http(
        port,
        Method::POST,
        "/shortcut/test",
        &ctrl_headers,
        Some(&status_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["armed"], false);
    assert_eq!(body["result"]["delivery_count"], 1);
    assert!(body["result"]["last_delivered_at"].as_f64().is_some());

    // Enqueue a direct_submit event and poll /direct/events with after_seq + ack_seq pruning.
    running.state.enqueue_direct_event(DirectEvent {
        seq: 0,
        kind: DirectEventKind::DirectSubmit,
        request_id: Some("33333333-3333-4333-8333-333333333333".to_string()),
        binding_id: Some("sess-42".to_string()),
        text: Some("summarize this".to_string()),
        audio_b64: None,
        sample_rate: None,
        reason: None,
        shortcut: None,
        delivery_count: None,
        timestamp: 1234.5,
        voice_metrics: None,
    });
    let ev_req = envelope("direct_ui", "desktop-ui", None, json!({"after_seq": 0, "ack_seq": 0}));
    let (status, ev_body) = send_http(
        port,
        Method::POST,
        "/direct/events",
        &ctrl_headers,
        Some(&ev_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ev_body["result"]["latest_seq"], 2);
    let events = ev_body["result"]["events"].as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["kind"], "shortcut_delivered");
    assert_eq!(events[1]["kind"], "direct_submit");

    // Acknowledge through seq=2 -> next poll returns empty list with latest_seq=2.
    let ev_req2 = envelope("direct_ui", "desktop-ui", None, json!({"after_seq": 2, "ack_seq": 2}));
    let (status, ev_body2) = send_http(
        port,
        Method::POST,
        "/direct/events",
        &ctrl_headers,
        Some(&ev_req2),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ev_body2["result"]["events"].as_array().unwrap().len(), 0);
    assert_eq!(ev_body2["result"]["latest_seq"], 2);

    // 3. /direct/ack records acceptance & partial_transcript.
    let ack_req = envelope(
        "direct_ui",
        "desktop-ui",
        None,
        json!({
            "request_id": "33333333-3333-4333-8333-333333333333",
            "accepted": true,
            "error": null,
            "partial_transcript": "summarize this"
        }),
    );
    let (status, ack_body) = send_http(
        port,
        Method::POST,
        "/direct/ack",
        &ctrl_headers,
        Some(&ack_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ack_body["result"]["ok"], true);
    assert_eq!(
        ack_body["result"]["request_id"],
        "33333333-3333-4333-8333-333333333333"
    );
    assert_eq!(backend.direct_acks.lock().unwrap().len(), 1);

    // 4. Optional target cross-check + return_diff on /act and /batch + lease acquire resets interruption.
    let target = json!({"app_id": "com.example.editor", "window_id": "win-1"});
    backend.physical_interrupted.store(true, Ordering::SeqCst);
    let acquire = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"operation": "acquire", "mode": "input", "target": target, "ttl_s": 30}),
    );
    let (status, lease_resp) =
        send_http(port, Method::POST, "/lease", &agent_headers, Some(&acquire)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(backend.lease_acquire_resets.load(Ordering::SeqCst), 1);
    let lease_id = lease_resp["result"]["lease_id"].as_str().unwrap().to_string();

    let obs_req = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({"target": target, "mode": "ax"}),
    );
    let (status, obs_resp) =
        send_http(port, Method::POST, "/observe", &agent_headers, Some(&obs_req)).await;
    assert_eq!(status, StatusCode::OK);
    let obs_id = obs_resp["result"]["observation_id"].as_str().unwrap().to_string();

    // Mismatched target on /act -> 409 target_mismatch
    let bad_target_act = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({
            "target": {"app_id": "com.other.app"},
            "action": {"kind": "type", "observation_id": obs_id, "text": "hi"}
        }),
    );
    let (status, err) = send_http(
        port,
        Method::POST,
        "/act",
        &agent_headers,
        Some(&bad_target_act),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["error"]["code"], "target_mismatch");

    // return_diff: true on /act returns post_observation & new_observation_id
    let diff_act = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({
            "target": target,
            "return_diff": true,
            "action": {"kind": "type", "observation_id": obs_id, "text": "hello"}
        }),
    );
    let (status, act_resp) =
        send_http(port, Method::POST, "/act", &agent_headers, Some(&diff_act)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(act_resp["result"]["new_observation_id"].as_str().is_some());
    assert_eq!(act_resp["result"]["post_observation"]["mode"], "ax_diff");

    // return_diff: true on /batch returns post_observation
    let diff_batch = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({
            "target": target,
            "return_diff": true,
            "actions": [
                {"kind": "type", "observation_id": obs_id, "text": "batch"}
            ]
        }),
    );
    let (status, batch_resp) = send_http(
        port,
        Method::POST,
        "/batch",
        &agent_headers,
        Some(&diff_batch),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(batch_resp["result"]["post_observation"]["mode"], "ax_diff");

    // 5. /restart with respawn_self: false writes 0600 checkpoint, removes host.json, triggers shutdown.
    let mut shutdown_rx = running.state.subscribe_shutdown();
    let restart_req = envelope(
        "direct_ui",
        "desktop-ui",
        None,
        json!({"reason": "after_tcc_restart", "respawn_self": false}),
    );
    let (status, restart_body) = send_http(
        port,
        Method::POST,
        "/restart",
        &ctrl_headers,
        Some(&restart_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(restart_body["result"]["accepted"], true);
    assert_eq!(restart_body["result"]["old_instance_id"], instance_id);

    let cp_path = restart_checkpoint_path(tmp.path());
    assert!(cp_path.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&cp_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Wait for graceful shutdown & host.json cleanup.
    tokio::time::timeout(std::time::Duration::from_secs(2), shutdown_rx.changed())
        .await
        .expect("shutdown triggered")
        .unwrap();
    assert!(*shutdown_rx.borrow());
    assert!(!host_path.exists(), "host.json must be cleaned up on restart");
}

#[tokio::test]
async fn direct_events_long_poll_wakes_immediately_on_voice_onset_and_supports_legacy_immediate_mode() {
    let backend = Arc::new(MockBackend::new());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-longpoll-test".to_string();

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key: control_key.clone(),
            app_version: "0.1.0".to_string(),
            config_dir: None,
        },
        backend,
    )
    .await
    .unwrap();
    let port = running.addr.port();

    let ctrl_headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
        (HEADER_CONTROL_KEY, control_key.as_str()),
    ];

    // 1. Legacy immediate return when wait_ms is omitted or 0.
    let immediate_start = std::time::Instant::now();
    let immediate_req = envelope("direct_ui", "desktop-ui", None, json!({"after_seq": 0}));
    let (status, body) = send_http(
        port,
        Method::POST,
        "/direct/events",
        &ctrl_headers,
        Some(&immediate_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["result"]["events"].as_array().unwrap().len(), 0);
    assert!(
        immediate_start.elapsed().as_millis() < 100,
        "omitted wait_ms must return immediately"
    );

    // 2. Long-poll with wait_ms: 15000 wakes in < 50 ms when voice_onset is enqueued.
    let state_clone = Arc::clone(&running.state);
    let push_handle = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        let pushed_at = std::time::Instant::now();
        state_clone.enqueue_direct_event(DirectEvent {
            seq: 0,
            kind: DirectEventKind::VoiceOnset,
            request_id: Some("44444444-4444-4444-8444-444444444444".to_string()),
            binding_id: Some("sess-voice".to_string()),
            text: None,
            audio_b64: None,
            sample_rate: None,
            reason: None,
            shortcut: None,
            delivery_count: None,
            timestamp: 1700000000.0,
            voice_metrics: Some(VoiceLatencyMetrics {
                onset_detect_ms: Some(14.2),
                eos_detect_ms: None,
                trim_saved_ms: None,
                queue_wait_ms: Some(0.3),
                audio_duration_ms: None,
            }),
        });
        pushed_at
    });

    let long_req = envelope(
        "direct_ui",
        "desktop-ui",
        None,
        json!({"after_seq": 0, "ack_seq": 0, "wait_ms": 15000}),
    );
    let (status, body) = send_http(
        port,
        Method::POST,
        "/direct/events",
        &ctrl_headers,
        Some(&long_req),
    )
    .await;
    let wakeup_elapsed = push_handle.await.unwrap().elapsed();
    assert_eq!(status, StatusCode::OK);
    let events = body["result"]["events"].as_array().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["kind"], "voice_onset");
    assert_eq!(events[0]["voice_metrics"]["onset_detect_ms"], 14.2);
    assert!(
        wakeup_elapsed.as_millis() < 50,
        "Notify long-poll should wake well under 50 ms after push, measured {:?}",
        wakeup_elapsed
    );

    running.shutdown();
}

#[tokio::test]
async fn cursor_state_endpoint_auto_transitions_and_hides_on_interrupt_and_release() {
    let backend = Arc::new(MockBackend::new());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-cursor-test".to_string();

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key,
            app_version: "0.1.0".to_string(),
            config_dir: None,
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();

    let headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
    ];

    // 1. Explicit POST /cursor/state updates overlay state; /status stays strictly proto-1
    //    (exact 10 allowed keys, ZERO extra `cursor_state` field).
    let set_req = envelope(
        "agent_tool",
        "s1",
        None,
        json!({
            "mode": "hover",
            "x": 250.0,
            "y": 140.0,
            "display_id": "display-1",
            "label": "Save button",
            "ttl_ms": 5000
        }),
    );
    let (status, resp) = send_http(port, Method::POST, "/cursor/state", &headers, Some(&set_req)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(resp["result"]["supported"], true);
    assert_eq!(resp["result"]["mode"], "hover");
    assert_eq!(resp["result"]["visible"], true);
    assert_eq!(resp["result"]["x"], 250.0);

    // Default TTL (4000 ms) applied when ttl_ms is omitted on non-hidden state.
    let default_ttl_req = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"mode": "pointer", "x": 120.0, "y": 80.0}),
    );
    let (status, ttl_resp) = send_http(
        port,
        Method::POST,
        "/cursor/state",
        &headers,
        Some(&default_ttl_req),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ttl_resp["result"]["supported"], true);
    assert_eq!(ttl_resp["result"]["visible"], true);
    assert_eq!(ttl_resp["result"]["ttl_ms"], 4000);

    let status_req = envelope("agent_tool", "s1", None, json!({}));
    let (status, st_resp) = send_http(port, Method::POST, "/status", &headers, Some(&status_req)).await;
    assert_eq!(status, StatusCode::OK);
    let status_obj = st_resp["result"].as_object().unwrap();
    assert!(
        !status_obj.contains_key("cursor_state"),
        "/status must NOT contain extra cursor_state field (core HostStatusResult uses extra='forbid')"
    );
    let mut actual_keys: Vec<&str> = status_obj.keys().map(String::as_str).collect();
    actual_keys.sort_unstable();
    let mut expected_keys = vec![
        "platform",
        "arch",
        "app_version",
        "capabilities",
        "permissions",
        "frontmost_app_id",
        "displays",
        "active_lease",
        "listening",
        "capture_tier",
    ];
    expected_keys.sort_unstable();
    assert_eq!(actual_keys, expected_keys);
    let caps = st_resp["result"]["capabilities"].as_array().unwrap();
    assert!(
        caps.iter().any(|v| v == "cursor"),
        "supported visual cursor backend must advertise 'cursor' capability"
    );

    // Invalid ttl_ms rejected with 400.
    let bad_req = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"mode": "click", "ttl_ms": 999999}),
    );
    let (status, _) = send_http(port, Method::POST, "/cursor/state", &headers, Some(&bad_req)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 2. Acquire lease & capture frame observation, then auto-drive cursor transitions via /act.
    let target = json!({"app_id": "com.example.editor", "window_id": "win-1"});
    let acquire = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"operation": "acquire", "mode": "input", "target": target, "ttl_s": 30}),
    );
    let (status, lease_resp) = send_http(port, Method::POST, "/lease", &headers, Some(&acquire)).await;
    assert_eq!(status, StatusCode::OK);
    let lease_id = lease_resp["result"]["lease_id"].as_str().unwrap().to_string();

    let obs_req = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({"target": target, "mode": "window_screenshot"}),
    );
    let (status, obs_resp) = send_http(port, Method::POST, "/observe", &headers, Some(&obs_req)).await;
    assert_eq!(status, StatusCode::OK);
    let obs_id = obs_resp["result"]["observation_id"].as_str().unwrap().to_string();
    let frame_id = obs_resp["result"]["frame"]["frame_id"].as_str().unwrap().to_string();

    // Click -> click, DoubleClick -> double_click, Drag -> drag_open then drag_closed, Scroll -> scroll, Type/Paste -> typing
    let actions = vec![
        json!({"kind": "click", "observation_id": obs_id, "frame_id": frame_id, "x": 100, "y": 100}),
        json!({"kind": "double_click", "observation_id": obs_id, "frame_id": frame_id, "x": 120, "y": 110}),
        json!({"kind": "drag", "observation_id": obs_id, "frame_id": frame_id, "start_x": 50, "start_y": 50, "end_x": 200, "end_y": 200, "duration_ms": 100}),
        json!({"kind": "scroll", "observation_id": obs_id, "frame_id": frame_id, "x": 150, "y": 150, "delta_y": -3}),
        json!({"kind": "type", "observation_id": obs_id, "text": "hello"}),
        json!({"kind": "paste_text", "observation_id": obs_id, "text": "paste", "keys": ["ctrl", "v"], "clipboard_policy": "overwrite"}),
    ];
    for action in actions {
        let act_req = envelope("agent_tool", "s1", Some(&lease_id), json!({"action": action}));
        let (status, _) = send_http(port, Method::POST, "/act", &headers, Some(&act_req)).await;
        assert_eq!(status, StatusCode::OK);
    }

    let modes = running.state.cursor.recent_modes();
    assert!(modes.contains(&CursorMode::Click));
    assert!(modes.contains(&CursorMode::DoubleClick));
    assert!(modes.contains(&CursorMode::DragOpen));
    assert!(modes.contains(&CursorMode::DragClosed));
    assert!(modes.contains(&CursorMode::Scroll));
    assert!(modes.contains(&CursorMode::Typing));
    assert_eq!(running.state.cursor.snapshot().mode, CursorMode::Typing);

    // 3. Lease release immediately hides cursor overlay.
    let release = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id),
        json!({"operation": "release"}),
    );
    let (status, _) = send_http(port, Method::POST, "/lease", &headers, Some(&release)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(running.state.cursor.snapshot().mode, CursorMode::Hidden);
    assert!(!running.state.cursor.snapshot().visible);

    // 4. Re-acquire, show cursor, then trigger physical user_interrupted -> immediately hidden!
    let (status, lease_resp2) = send_http(port, Method::POST, "/lease", &headers, Some(&acquire)).await;
    assert_eq!(status, StatusCode::OK);
    let lease_id2 = lease_resp2["result"]["lease_id"].as_str().unwrap().to_string();
    let show_req = envelope("agent_tool", "s1", Some(&lease_id2), json!({"mode": "pointer", "x": 10.0, "y": 20.0}));
    let (status, _) = send_http(port, Method::POST, "/cursor/state", &headers, Some(&show_req)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(running.state.cursor.snapshot().mode, CursorMode::Pointer);

    backend.physical_interrupted.store(true, Ordering::SeqCst);
    let interrupted_act = envelope(
        "agent_tool",
        "s1",
        Some(&lease_id2),
        json!({"action": {"kind": "type", "observation_id": obs_id, "text": "blocked"}}),
    );
    let (status, err) = send_http(port, Method::POST, "/act", &headers, Some(&interrupted_act)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(err["error"]["code"], "user_interrupted");
    assert_eq!(running.state.cursor.snapshot().mode, CursorMode::Hidden);
    assert!(!running.state.cursor.snapshot().visible);

    running.shutdown();
}

#[tokio::test]
async fn unsupported_cursor_backend_omits_cursor_capability_and_reports_honest_state() {
    let backend = Arc::new(MockBackend::new_without_cursor_overlay());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-linux-cursor-honest".to_string();

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key,
            app_version: "0.1.0".to_string(),
            config_dir: None,
        },
        backend,
    )
    .await
    .unwrap();
    let port = running.addr.port();

    let headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
    ];

    // 1. /status omits "cursor" capability AND adheres strictly to the 10-key proto-1 HostStatusResult schema.
    let status_req = envelope("agent_tool", "s1", None, json!({}));
    let (status, st_resp) = send_http(port, Method::POST, "/status", &headers, Some(&status_req)).await;
    assert_eq!(status, StatusCode::OK);
    let status_obj = st_resp["result"].as_object().unwrap();
    assert!(!status_obj.contains_key("cursor_state"));
    let mut actual_keys: Vec<&str> = status_obj.keys().map(String::as_str).collect();
    actual_keys.sort_unstable();
    let mut expected_keys = vec![
        "platform",
        "arch",
        "app_version",
        "capabilities",
        "permissions",
        "frontmost_app_id",
        "displays",
        "active_lease",
        "listening",
        "capture_tier",
    ];
    expected_keys.sort_unstable();
    assert_eq!(actual_keys, expected_keys);
    let caps = st_resp["result"]["capabilities"].as_array().unwrap();
    assert!(
        !caps.iter().any(|v| v == "cursor"),
        "non-rendering cursor backend (e.g. Linux) must omit 'cursor' from /status capabilities"
    );

    // 2. POST /cursor/state returns supported: false and visible: false honestly.
    let set_req = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"mode": "click", "x": 100.0, "y": 200.0}),
    );
    let (status, resp) = send_http(port, Method::POST, "/cursor/state", &headers, Some(&set_req)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(resp["result"]["supported"], false);
    assert_eq!(resp["result"]["visible"], false);
    assert_eq!(resp["result"]["mode"], "click");

    running.shutdown();
}

#[tokio::test]
async fn live_user_blocklist_hot_reload_and_corrupt_policy_fail_closed() {
    let dir = tempfile::tempdir().expect("tempdir");
    let policy_path = dir.path().join("computer-use-policy.json");

    let backend = Arc::new(MockBackend::new());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-policy-blocklist".to_string();

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key,
            app_version: "0.1.0".to_string(),
            config_dir: Some(dir.path().to_path_buf()),
        },
        backend,
    )
    .await
    .unwrap();
    let port = running.addr.port();

    let headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
    ];

    let observe_notes = envelope(
        "agent_tool",
        "s1",
        None,
        json!({"target": {"app_id": "com.example.notes"}, "mode": "ax"}),
    );

    // 1. Missing policy file => blanket allow for ordinary app.
    let (status, resp) = send_http(port, Method::POST, "/observe", &headers, Some(&observe_notes)).await;
    assert_eq!(status, StatusCode::OK, "unexpected response: {resp}");

    // 2. Write blocked_apps => immediately enforced on live server without restart.
    std::fs::write(
        &policy_path,
        r#"{"version": 2, "blocked_apps": ["com.example.notes"]}"#,
    )
    .unwrap();
    let (status, resp) = send_http(port, Method::POST, "/observe", &headers, Some(&observe_notes)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(resp["error"]["code"], "policy_denied");

    // 3. Remove from blocked_apps => immediately allowed again.
    std::fs::write(&policy_path, r#"{"version": 2, "blocked_apps": []}"#).unwrap();
    let (status, resp) = send_http(port, Method::POST, "/observe", &headers, Some(&observe_notes)).await;
    assert_eq!(status, StatusCode::OK, "unexpected response: {resp}");

    // 4. Corrupt JSON => fails closed with 403 policy_denied.
    std::fs::write(&policy_path, "{broken").unwrap();
    let (status, resp) = send_http(port, Method::POST, "/observe", &headers, Some(&observe_notes)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(resp["error"]["code"], "policy_denied");

    running.shutdown();
}

/// POST one `agent_tool` envelope and return `(status, body)`.
async fn agent_call(
    port: u16,
    headers: &[(&str, &str)],
    path: &str,
    lease_id: Option<&str>,
    params: Value,
) -> (StatusCode, Value) {
    let body = envelope("agent_tool", "s1", lease_id, params);
    send_http(port, Method::POST, path, headers, Some(&body)).await
}

#[tokio::test]
async fn background_lease_is_window_worker_and_semantics_bound_over_http() {
    let backend = Arc::new(MockBackend::new());
    let session = generate_hex_key().unwrap();
    let running = start_loopback_server(
        ServerConfig {
            instance_id: "semantic-test".into(),
            session_key: session.clone(),
            control_key: generate_hex_key().unwrap(),
            app_version: "test".into(),
            config_dir: None,
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();
    let headers = [
        (HEADER_SESSION_KEY, session.as_str()),
        (HEADER_INSTANCE_ID, "semantic-test"),
        ("X-Lop-Cursor-Scope", "desktop"),
        ("X-Lop-Cursor-Intent", "U2F2ZQ=="),
    ];
    let call = async |path: &str, worker: Option<&str>, lease: Option<&str>, params: Value| {
        let mut request: Value = serde_json::from_str(&envelope("agent_tool", "s1", lease, params)).unwrap();
        request["worker_id"] = json!(worker);
        send_http(port, Method::POST, path, &headers, Some(&request.to_string())).await
    };
    let worker = Some("w1");
    let target = json!({"app_id":"com.example.editor", "window_id":"win-1"});
    let acquire = json!({"operation":"acquire", "mode":"background", "target":target});
    // Non-supporting backends (Linux) cannot convert this into an input lease.
    let (status, reply) = call("/lease", worker, None, acquire.clone()).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{reply}");
    assert_eq!(reply["error"]["code"], "capability_unsupported");
    assert_eq!(backend.lease_acquire_resets.load(Ordering::SeqCst), 0);
    backend.background_supported.store(true, Ordering::SeqCst);
    for (bad, expected) in [
        (json!({"app_id":"com.example.editor"}), StatusCode::BAD_REQUEST),
        (json!({"app_id":"com.example.editor", "window_id":"win-2"}), StatusCode::NOT_FOUND),
        (json!({"app_id":"1password.exe", "window_id":"win-1"}), StatusCode::FORBIDDEN),
    ] {
        let mut request = acquire.clone();
        request["target"] = bad;
        let (status, reply) = call("/lease", worker, None, request).await;
        assert_eq!(status, expected, "{reply}");
    }
    let observe = json!({"mode":"ax", "target":target});
    let (_, wrong) = call(
        "/observe",
        worker,
        None,
        json!({"mode":"ax", "target":{
        "app_id":"com.example.notes", "window_id":"win-2"}}),
    )
    .await;
    let wrong_id = wrong["result"]["observation_id"].as_str().unwrap();
    let (status, reply) = call("/lease", worker, None, acquire.clone()).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let id = Some(reply["result"]["lease_id"].as_str().unwrap());
    let (_, renewed) = call("/lease", worker, id, json!({"operation":"renew"})).await;
    for lease in [&reply["result"]["lease"], &renewed["result"]["lease"]] {
        assert_eq!(lease["lease_id"].as_str(), id);
        assert_eq!(lease["session_id"], "s1");
        assert_eq!(lease["worker_id"], "w1");
        assert_eq!(lease["mode"], "background");
        assert_eq!(lease["target"], target);
        assert!(lease.get("background_pid").is_none() && lease.get("desktop_cursor").is_none());
    }
    for other in [None, Some("w2"), worker] {
        let mut input = acquire.clone();
        input["mode"] = json!("input");
        assert!(!call("/lease", other, None, input).await.0.is_success());
        for operation in ["focus", "launch"] {
            let params = json!({"operation":operation, "target":target});
            assert!(!call("/apps", other, None, params.clone()).await.0.is_success());
            assert!(!call("/apps", other, id, params).await.0.is_success());
        }
        if other != worker {
            for op in ["renew", "release"] {
                assert!(!call("/lease", other, id, json!({"operation":op})).await.0.is_success());
            }
        }
    }
    let mut nodes = backend.ax_nodes.lock().unwrap().clone();
    let mut edit = nodes[1].clone();
    edit.stable_key = "edit".into();
    edit.name = "Document title".into();
    edit.role = "AXTextField".into();
    edit.actions = vec!["set_value".into()];
    nodes.push(edit);
    backend.set_ax_nodes(nodes);
    let (status, observed) = call("/observe", worker, id, observe).await;
    assert_eq!(status, StatusCode::OK, "{observed}");
    let obs = observed["result"]["observation_id"].as_str().unwrap();
    let action = json!({"kind":"ax_action", "observation_id":obs, "ref":"e2", "ax_op":"press"});
    let act = json!({"action":action});
    assert!(!call("/act", None, id, act.clone()).await.0.is_success());
    for unsafe_action in [
        json!({"kind":"type", "text":"not sent", "observation_id":obs}),
        json!({"kind":"key", "keys":["enter"], "observation_id":obs}),
        json!({"kind":"click", "x":1, "y":1, "frame_id":"other", "observation_id":obs}),
        json!({"kind":"ax_action", "ref":"e2", "ax_op":"focus", "observation_id":obs}),
        json!({"kind":"ax_action", "ref":"e3", "ax_op":"set_value", "value":"not sent", "observation_id":obs}),
        json!({"kind":"ax_action", "ref":"e2", "ax_op":"press", "observation_id":wrong_id}),
    ] {
        let (status, reply) = call("/batch", worker, id, json!({"actions":[action, unsafe_action]})).await;
        assert!(!status.is_success(), "{reply}");
        assert_eq!(reply["error"]["details"]["completed"], 0);
        assert!(!call("/act", worker, id, json!({"action":unsafe_action})).await.0.is_success());
    }
    assert!(backend.executed_actions().is_empty());
    assert_eq!(backend.focus_changes.load(Ordering::SeqCst), 0);
    let (status, reply) = call("/act", worker, id, act.clone()).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let cue = running.state.cursor.snapshot();
    let anchor = cue.anchor.unwrap();
    assert!(!anchor.desktop, "the header never promotes a background cue");
    assert_eq!((anchor.window_id.as_str(), anchor.pid), ("win-1", 4242));
    assert_eq!(cue.mode, CursorMode::Click);
    assert_eq!(cue.label.as_deref(), Some("Save"));
    assert!(cue.x.is_some() && cue.y.is_some());
    let (status, reply) = call("/batch", worker, id, json!({"actions":[
        {"kind":"wait", "observation_id":obs, "duration_ms":0},
        {"kind":"ax_action", "observation_id":obs, "ref":"e4", "ax_op":"set_value", "value":"private content"}
    ]})).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["result"]["completed"], 2);
    assert_eq!(running.state.cursor.snapshot().mode, CursorMode::Typing);
    assert_eq!(running.state.cursor.snapshot().label.as_deref(), Some("Save"));
    // A stable runtime ID does not imply stable screen geometry. Dispatch
    // can move or remove the button without undoing the successful press.
    *backend.after_semantic.lock().unwrap() = Some(|backend| {
        backend.ax_nodes.lock().unwrap()[1].bounds.as_mut().unwrap().x += 100.;
    });
    assert_eq!(call("/act", worker, id, act.clone()).await.0, StatusCode::OK);
    let moved = running.state.cursor.snapshot();
    assert_eq!((moved.mode, moved.x, moved.y), (CursorMode::Click, Some(156.), Some(32.)));
    *backend.after_semantic.lock().unwrap() = Some(|backend| {
        backend.ax_nodes.lock().unwrap()[1].bounds = None;
    });
    assert_eq!(call("/act", worker, id, act.clone()).await.0, StatusCode::OK);
    assert_eq!(running.state.cursor.snapshot().mode, CursorMode::Hidden);
    // A wait returning after the owner changed cannot claim a match or
    // trigger a follow-up read on the replacement process.
    *backend.after_semantic.lock().unwrap() = Some(|backend| {
        backend.set_apps(vec![MockBackend::app("com.example.editor", "Sample Editor", 5000, "win-1")]);
    });
    let wait = json!({"kind":"wait_until", "observation_id":obs, "until":"window_title", "timeout_ms":450});
    let before = backend.target_calls.load(Ordering::SeqCst);
    let (status, result) = call("/act", worker, id, json!({"action":wait, "return_diff":true})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{result}");
    assert_eq!(result["error"]["code"], "target_mismatch");
    assert_eq!(backend.target_calls.load(Ordering::SeqCst), before + 1);
    assert_eq!(running.state.cursor.snapshot().mode, CursorMode::Hidden);
    assert_eq!(call("/act", worker, id, act.clone()).await.1["error"]["code"], "target_mismatch");
    backend.physical_interrupted.store(true, Ordering::SeqCst);
    for _ in 0..2 {
        assert_eq!(call("/act", worker, id, act.clone()).await.1["error"]["code"], "user_interrupted");
    }
    assert_eq!(backend.executed_actions().len(), 5);
    assert_eq!(running.state.cursor.snapshot().mode, CursorMode::Hidden);
    running.shutdown();
}

async fn pending_action(path: &str, mode: &str, loss: &str) {
    let backend = Arc::new(MockBackend::new());
    backend.background_supported.store(true, Ordering::SeqCst);
    let session = generate_hex_key().unwrap();
    let running = start_loopback_server(
        ServerConfig {
            instance_id: "pending".into(),
            session_key: session.clone(),
            control_key: generate_hex_key().unwrap(),
            app_version: "test".into(),
            config_dir: None,
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();
    let headers = [
        (HEADER_SESSION_KEY, session.as_str()),
        (HEADER_INSTANCE_ID, "pending"),
        ("X-Lop-Cursor-Scope", "desktop"),
    ];
    let target = json!({"app_id":"com.example.editor", "window_id":"win-1"});
    let ttl = if loss == "expire" { 1 } else { 30 };
    let acquire = json!({"operation":"acquire", "mode":mode, "target":target, "ttl_s":ttl});
    let (_, lease) = agent_call(port, &headers, "/lease", None, acquire.clone()).await;
    let id = Some(lease["result"]["lease_id"].as_str().unwrap());
    let observe = json!({"mode":"ax", "target":target});
    let (_, observed) = agent_call(port, &headers, "/observe", id, observe.clone()).await;
    let obs = observed["result"]["observation_id"].as_str().unwrap();
    let press = json!({"kind":"ax_action", "observation_id":obs, "ref":"e2", "ax_op":"press"});
    let wait = matches!(loss, "expire" | "wait_pid" | "replace");
    let action = if wait {
        json!({"kind":"wait", "observation_id":obs, "duration_ms":if loss == "expire" { 60000 } else { 450 }})
    } else {
        press.clone()
    };
    let mut params = json!({"settle":"idle", "return_diff":true});
    if path == "/act" {
        params["action"] = action;
    } else {
        params["actions"] = if wait { json!([press, action]) } else { json!([action]) };
    }
    // Synchronize on dispatch, not a guessed delay. Mutate the synthetic
    // environment while the actual HTTP request is waiting or settling.
    let pending = agent_call(port, &headers, path, id, params);
    tokio::pin!(pending);
    let expected = if wait { CursorMode::Thinking } else { CursorMode::Click };
    tokio::select! {
        result = &mut pending => panic!("action completed before {expected:?}: {result:?}"),
        _ = async {
            while running.state.cursor.snapshot().mode != expected {
                tokio::task::yield_now().await;
            }
        } => {}
    }
    assert_eq!(running.state.cursor.snapshot().anchor.unwrap().desktop, mode == "input");
    match loss {
        "pid" | "wait_pid" => {
            backend.set_apps(vec![MockBackend::app("com.example.editor", "Sample Editor", 5252, "win-1")]);
            backend.ax_nodes.lock().unwrap()[1].name = "Replacement-PID-5252".into();
        }
        "during_read" => {
            *backend.after_observe.lock().unwrap() = Some(|backend| {
                backend.set_apps(vec![MockBackend::app("com.example.editor", "Sample Editor", 5252, "win-1")]);
                backend.ax_nodes.lock().unwrap()[1].name = "Replacement-PID-5252".into();
            });
        }
        "human" => {
            backend.physical_interrupted.store(true, Ordering::SeqCst);
            let (status, reply) = agent_call(port, &headers, "/status", None, json!({})).await;
            assert_eq!(status, StatusCode::OK, "{reply}");
        }
        "release" | "replace" => {
            let release = json!({"operation":"release"});
            assert_eq!(agent_call(port, &headers, "/lease", id, release).await.0, StatusCode::OK);
            if loss == "replace" {
                let (_, next) = agent_call(port, &headers, "/lease", None, acquire).await;
                let new_id = Some(next["result"]["lease_id"].as_str().unwrap());
                let (_, result) = agent_call(port, &headers, "/act", new_id, json!({"action":press})).await;
                assert_eq!(result["ok"], true, "{result}");
            }
        }
        "expire" | "none" => {}
        _ => unreachable!(),
    }
    let before = backend.target_calls.load(Ordering::SeqCst);
    let (status, reply) = pending.await;
    let after = backend.target_calls.load(Ordering::SeqCst);
    let cue = running.state.cursor.snapshot();
    running.shutdown();
    let permitted_read = matches!(loss, "none" | "during_read");
    assert_eq!(after - before, usize::from(permitted_read), "{path}/{loss}: {reply}");
    if wait {
        assert_eq!(status, StatusCode::CONFLICT, "{reply}");
        let code = match loss {
            "expire" => "lease_expired",
            "replace" => "lease_required",
            _ => "target_mismatch",
        };
        assert_eq!(reply["error"]["code"], code, "{reply}");
        if path == "/batch" {
            let partial = &reply["error"]["details"];
            assert_eq!(partial["completed"], 1);
            assert_eq!(partial["receipts"][0]["ok"], true);
        }
        assert_eq!(cue.mode, if loss == "replace" { CursorMode::Click } else { CursorMode::Hidden });
    } else {
        assert_eq!(status, StatusCode::OK, "{reply}");
        let result = &reply["result"];
        let receipt = if path == "/act" { result } else { &result["receipts"][0] };
        assert_eq!(receipt["ok"], true);
        assert_eq!(result["post_observation"].is_object(), loss == "none");
        assert!(!reply.to_string().contains("Replacement-PID-5252"));
    }
}

#[tokio::test]
async fn background_post_diff_stops_after_loss_without_erasing_confirmed_presses() {
    for path in ["/act", "/batch"] {
        for loss in ["pid", "human", "release", "during_read", "none", "wait_pid"] {
            pending_action(path, "background", loss).await;
        }
    }
}

#[tokio::test]
async fn expired_wait_hides_only_its_own_generation_in_either_scope() {
    tokio::join!(
        pending_action("/act", "background", "expire"),
        pending_action("/act", "input", "expire"),
        pending_action("/act", "background", "replace"),
    );
}

#[tokio::test]
async fn cursor_metadata_is_optional_and_scope_does_not_grant_control() {
    let backend = Arc::new(MockBackend::new());
    let key = generate_hex_key().unwrap();
    let running = start_loopback_server(
        ServerConfig {
            instance_id: "visual-test".into(),
            session_key: key.clone(),
            control_key: generate_hex_key().unwrap(),
            app_version: "test".into(),
            config_dir: None,
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();
    let mut headers = vec![(HEADER_SESSION_KEY, key.as_str()), (HEADER_INSTANCE_ID, "visual-test")];
    let target = json!({"app_id":"com.example.editor", "window_id":"win-1"});
    let observe = json!({"mode":"ax", "target":target});
    for (scope, intent, desktop, label) in [
        (None, "!bad", false, None),
        (Some("DESKTOP"), "U2F2ZQ==", false, Some("Save")),
        (Some("desktop"), "YTpiCg==", true, None),
        (Some("desktop"), "4oCu", true, None), // bidi override
    ] {
        headers.truncate(2);
        if let Some(scope) = scope {
            headers.push(("X-Lop-Cursor-Scope", scope));
        }
        headers.push(("X-Lop-Cursor-Intent", intent));
        let (status, body) = agent_call(port, &headers, "/observe", None, observe.clone()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let cue = running.state.cursor.snapshot();
        assert_eq!(cue.anchor.unwrap().desktop, desktop);
        assert_eq!(cue.label.as_deref(), label);
        assert!(cue.x.is_none() && cue.y.is_none());
    }
    headers.push(("X-Lop-Cursor-Scope", "desktop"));
    headers.push(("X-Lop-Cursor-Intent", "U2F2ZQ=="));
    let (_, observed) = agent_call(port, &headers, "/observe", None, observe).await;
    let cue = running.state.cursor.snapshot();
    assert!(!cue.anchor.unwrap().desktop && cue.label.is_none());
    headers.truncate(2);
    headers.push(("X-Lop-Cursor-Scope", "desktop"));
    let action = json!({"action":{"kind":"key", "keys":["enter"],
        "observation_id":observed["result"]["observation_id"]}});
    assert_eq!(agent_call(port, &headers, "/act", None, action.clone()).await.0, StatusCode::CONFLICT);
    let (_, lease) = agent_call(
        port,
        &headers,
        "/lease",
        None,
        json!({"operation":"acquire", "mode":"input", "target":target}),
    )
    .await;
    let id = lease["result"]["lease_id"].as_str();
    headers.truncate(2);
    let (status, body) = agent_call(port, &headers, "/act", id, action).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let cue = running.state.cursor.snapshot();
    assert!(cue.anchor.unwrap().desktop, "scope is preserved for the lease");
    assert!(cue.x.is_none() && cue.y.is_none());
    assert_eq!(backend.executed_actions().len(), 1);
    running.shutdown();
}

#[tokio::test]
async fn stream_lease_refuses_all_actions_before_target_resolution_over_http() {
    let backend = Arc::new(MockBackend::new());
    let key = generate_hex_key().unwrap();
    let running = start_loopback_server(
        ServerConfig {
            instance_id: "stream-ro-test".into(),
            session_key: key.clone(),
            control_key: generate_hex_key().unwrap(),
            app_version: "test".into(),
            config_dir: None,
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();
    let headers = [
        (HEADER_SESSION_KEY, key.as_str()),
        (HEADER_INSTANCE_ID, "stream-ro-test"),
    ];
    let target = json!({"app_id": "com.example.editor", "window_id": "win-1"});

    // Acquire a read-only Tier 2 stream lease.
    let (status, lease_resp) = agent_call(
        port,
        &headers,
        "/lease",
        None,
        json!({"operation": "acquire", "mode": "stream", "target": target, "ttl_s": 60}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{lease_resp}");
    let lease_id = lease_resp["result"]["lease_id"].as_str().unwrap();

    // Capture an observation first so failure cannot be attributed to stale_observation.
    let (status, obs_resp) = agent_call(
        port,
        &headers,
        "/observe",
        Some(lease_id),
        json!({"mode": "window_screenshot", "target": target}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{obs_resp}");
    let obs_id = obs_resp["result"]["observation_id"].as_str().unwrap();
    let frame_id = obs_resp["result"]["frame"]["frame_id"].as_str().unwrap();

    // Every /act attempt on a stream lease must be refused with 403 stream_lease_read_only
    // BEFORE target resolution or any input synthesis.
    let before_target_calls = backend.target_calls.load(Ordering::SeqCst);
    for action in [
        json!({"kind": "click", "observation_id": obs_id, "frame_id": frame_id, "x": 10, "y": 10}),
        json!({"kind": "type", "observation_id": obs_id, "text": "blocked"}),
        json!({"kind": "key", "observation_id": obs_id, "keys": ["enter"]}),
        json!({"kind": "wait", "observation_id": obs_id, "duration_ms": 1}),
    ] {
        let (status, err) = agent_call(
            port,
            &headers,
            "/act",
            Some(lease_id),
            json!({"action": action}),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{err}");
        assert_eq!(err["error"]["code"], "stream_lease_read_only", "{err}");
    }
    assert!(backend.executed_actions().is_empty());
    assert_eq!(
        backend.target_calls.load(Ordering::SeqCst),
        before_target_calls,
        "stream lease refusal must short-circuit before target resolution"
    );

    running.shutdown();
}


/// Blanket access removed per-app approval, so target resolution is the gate:
/// the app a request resolves to is the app that gets observed and typed into.
/// These run through the real HTTP server and the mock backend, which resolves
/// with the same `platform::resolve` selector the Windows and Linux backends
/// call, over a fabricated Windows-shaped desktop.
#[tokio::test]
async fn targets_bind_to_the_requested_app_and_policy_follows_the_resolved_app() {
    let dir = tempfile::tempdir().expect("tempdir");
    let policy_path = dir.path().join("computer-use-policy.json");

    let backend = Arc::new(MockBackend::new());
    backend.set_apps(vec![
        MockBackend::app("notepad.exe", "notepad.exe", 100, "0x10"),
        MockBackend::app("1password.exe", "1Password.exe", 200, "0x20"),
        // Display name differs from the process name, as it can on Linux.
        MockBackend::app("slack.exe", "Slack Technologies", 300, "0x30"),
        // A window whose owning process the platform could not name.
        MockBackend::app("pid:500", "Mystery Window", 500, "0x50"),
        // A credential app behind a display name no list mentions.
        MockBackend::app("keepassxc", "Vault", 600, "0x60"),
    ]);
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-target-binding".to_string();
    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key,
            app_version: "0.1.0".to_string(),
            config_dir: Some(dir.path().to_path_buf()),
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();
    let headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
    ];
    let observe = |target: Value, mode: &'static str| {
        agent_call(port, &headers, "/observe", None, json!({"target": target, "mode": mode}))
    };
    let backend_calls = || backend.target_calls.load(Ordering::SeqCst);

    // --- Positive control: an ordinary app, named in another spelling, with
    // its own window, observes; the response echoes the caller's target.
    let wanted = json!({"app_id": "Notepad.EXE", "window_id": "0x10"});
    let (status, resp) = observe(wanted.clone(), "ax").await;
    assert_eq!(status, StatusCode::OK, "unexpected response: {resp}");
    assert_eq!(resp["result"]["target"], wanted);
    assert_eq!(resp["result"]["window_title"], "notepad.exe");
    let (status, resp) = observe(wanted.clone(), "window_screenshot").await;
    assert_eq!(status, StatusCode::OK, "unexpected response: {resp}");
    assert_eq!(resp["result"]["target"], wanted);
    assert_eq!(backend.resolved_app_ids(), vec!["notepad.exe", "notepad.exe"]);
    assert_eq!(backend.screenshot_calls.load(Ordering::SeqCst), 1);
    let calls_after_control = backend_calls();
    assert_eq!(calls_after_control, 2);

    // --- 1. `window_id` no longer wins over `app_id`: Notepad's name with the
    // password manager's window is not found, in both observation tiers.
    for mode in ["ax", "window_screenshot"] {
        let (status, resp) =
            observe(json!({"app_id": "notepad.exe", "window_id": "0x20"}), mode).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{mode}: {resp}");
        assert_eq!(resp["error"]["code"], "target_not_found", "{mode}");
    }
    // Nor does a window nobody owns fall back to the app's first window.
    let (status, resp) = observe(json!({"app_id": "notepad.exe", "window_id": "0xdead"}), "ax").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{resp}");
    assert_eq!(resp["error"]["code"], "target_not_found");

    // --- 2. No substring matching: these used to resolve to 1password.exe,
    // slack.exe and notepad.exe through `name.contains(needle)`.
    for needle in ["pass", "1pass", "password", "sla", "lack", "Technologies", "note", "exe"] {
        let (status, resp) = observe(json!({"app_id": needle}), "ax").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{needle:?}: {resp}");
        assert_eq!(resp["error"]["code"], "target_not_found", "{needle:?}");
    }

    // --- 3. Credential apps are denied by process name in every spelling...
    for spelling in [
        "1password",
        "1Password.exe",
        "C:\\Program Files\\1Password\\app\\8\\1Password.exe",
        "KEEPASSXC",
        "/usr/bin/keepassxc",
    ] {
        let (status, resp) = observe(json!({"app_id": spelling}), "ax").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{spelling:?}: {resp}");
        assert_eq!(resp["error"]["code"], "hard_denied_surface", "{spelling:?}");
    }
    // ...and when reached through a display name no list mentions: the request
    // string is clean, the app it resolves to is not.
    let (status, resp) = observe(json!({"app_id": "Vault"}), "ax").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["error"]["code"], "hard_denied_surface");
    let (status, resp) = observe(json!({"app_id": "vault", "window_id": "0x60"}), "window_screenshot").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["error"]["code"], "hard_denied_surface");

    // --- 4. An app the platform could not name cannot be checked, so it is
    // refused, by id and by display name. It is still listed.
    for spelling in ["pid:500", "Mystery Window"] {
        let (status, resp) = observe(json!({"app_id": spelling}), "ax").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{spelling:?}: {resp}");
        assert_eq!(resp["error"]["code"], "policy_denied", "{spelling:?}");
        assert!(
            resp["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .contains("could not be identified"),
            "{spelling:?}: {resp}"
        );
    }
    let (status, listed) =
        agent_call(port, &headers, "/apps", None, json!({"operation": "list"})).await;
    assert_eq!(status, StatusCode::OK);
    let listed_ids: Vec<&str> = listed["result"]["apps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|app| app["app_id"].as_str().unwrap())
        .collect();
    assert_eq!(
        listed_ids,
        vec!["notepad.exe", "1password.exe", "slack.exe", "pid:500", "keepassxc"]
    );

    // --- 5. The user block list holds under every spelling, including against
    // the RESOLVED app when the request names it some other way.
    let (status, resp) = observe(json!({"app_id": "slack"}), "ax").await;
    assert_eq!(status, StatusCode::OK, "control before blocking: {resp}");
    let calls_before_block = backend_calls();
    std::fs::write(&policy_path, r#"{"version": 2, "blocked_apps": ["Slack"]}"#).unwrap();
    for spelling in [
        "slack",
        "Slack.EXE",
        "C:\\Users\\me\\AppData\\Local\\slack\\slack.exe",
        // Not the blocked string in any form; it RESOLVES to slack.exe.
        "Slack Technologies",
    ] {
        let (status, resp) = observe(json!({"app_id": spelling}), "ax").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{spelling:?}: {resp}");
        assert_eq!(resp["error"]["code"], "policy_denied", "{spelling:?}");
    }
    // Blocking the display name protects the process name too.
    std::fs::write(
        &policy_path,
        r#"{"version": 2, "blocked_apps": ["slack technologies"]}"#,
    )
    .unwrap();
    let (status, resp) = observe(json!({"app_id": "slack.exe", "window_id": "0x30"}), "ax").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["error"]["code"], "policy_denied");
    assert_eq!(backend_calls(), calls_before_block);
    // The neighbour is untouched by either block.
    let (status, resp) = observe(json!({"app_id": "notepad"}), "ax").await;
    assert_eq!(status, StatusCode::OK, "{resp}");
    std::fs::write(&policy_path, r#"{"version": 2, "blocked_apps": []}"#).unwrap();
    let (status, resp) = observe(json!({"app_id": "Slack Technologies"}), "ax").await;
    assert_eq!(status, StatusCode::OK, "unblocked again: {resp}");

    // Every refusal above was decided by the daemon before any backend was
    // asked to touch an application: only the 200s reached it.
    assert_eq!(
        backend.resolved_app_ids(),
        vec!["notepad.exe", "notepad.exe", "slack.exe", "notepad.exe", "slack.exe"]
    );
    assert_eq!(backend_calls(), calls_after_control + 3);
    assert_eq!(backend.screenshot_calls.load(Ordering::SeqCst), 1);

    // --- 6. Focus is bound and policy-checked the same way.
    for (target, status_want, code) in [
        (json!({"app_id": "notepad.exe", "window_id": "0x20"}), StatusCode::NOT_FOUND, "target_not_found"),
        (json!({"app_id": "pass"}), StatusCode::NOT_FOUND, "target_not_found"),
        (json!({"app_id": "Vault"}), StatusCode::FORBIDDEN, "hard_denied_surface"),
        (json!({"app_id": "Mystery Window"}), StatusCode::FORBIDDEN, "policy_denied"),
    ] {
        let (status, resp) = agent_call(
            port,
            &headers,
            "/apps",
            None,
            json!({"operation": "focus", "target": target}),
        )
        .await;
        assert_eq!(status, status_want, "{target}: {resp}");
        assert_eq!(resp["error"]["code"], code, "{target}");
    }
    assert_eq!(backend.focus_changes.load(Ordering::SeqCst), 0);
    let (status, resp) = agent_call(
        port,
        &headers,
        "/apps",
        None,
        json!({"operation": "focus", "target": {"app_id": "Notepad"}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp}");
    assert_eq!(resp["result"]["focused_window_id"], "0x10");
    assert_eq!(backend.focus_changes.load(Ordering::SeqCst), 1);

    running.shutdown();
}

/// Input is re-bound at the moment it is synthesized: an observation taken
/// while the app was allowed does not authorize typing after the app was
/// blocked, after its window passed to another app, or after it became
/// unidentifiable.
#[tokio::test]
async fn input_is_refused_when_the_observed_target_no_longer_resolves_to_an_allowed_app() {
    let dir = tempfile::tempdir().expect("tempdir");
    let policy_path = dir.path().join("computer-use-policy.json");

    let backend = Arc::new(MockBackend::new());
    let desktop = || {
        vec![
            MockBackend::app("notepad.exe", "notepad.exe", 100, "0x10"),
            MockBackend::app("1password.exe", "1Password.exe", 200, "0x20"),
        ]
    };
    backend.set_apps(desktop());
    let session_key = generate_hex_key().unwrap();
    let control_key = generate_hex_key().unwrap();
    let instance_id = "inst-input-binding".to_string();
    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key,
            app_version: "0.1.0".to_string(),
            config_dir: Some(dir.path().to_path_buf()),
        },
        backend.clone(),
    )
    .await
    .unwrap();
    let port = running.addr.port();
    let headers = [
        (HEADER_SESSION_KEY, session_key.as_str()),
        (HEADER_INSTANCE_ID, instance_id.as_str()),
    ];
    let target = json!({"app_id": "notepad.exe", "window_id": "0x10"});

    let (status, lease) = agent_call(
        port,
        &headers,
        "/lease",
        None,
        json!({"operation": "acquire", "mode": "input", "target": target, "ttl_s": 30}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{lease}");
    let lease_id = lease["result"]["lease_id"].as_str().unwrap().to_string();
    let (status, obs) = agent_call(
        port,
        &headers,
        "/observe",
        Some(&lease_id),
        json!({"target": target, "mode": "ax"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{obs}");
    let obs_id = obs["result"]["observation_id"].as_str().unwrap().to_string();
    let type_text = |text: &'static str| {
        agent_call(
            port,
            &headers,
            "/act",
            Some(&lease_id),
            json!({"action": {"kind": "type", "observation_id": obs_id, "text": text}}),
        )
    };

    // Positive control: typing into the observed, allowed app works.
    let (status, resp) = type_text("hello").await;
    assert_eq!(status, StatusCode::OK, "{resp}");
    assert_eq!(backend.executed_actions().len(), 1);

    // The user blocks the app, spelled differently from the observed target.
    std::fs::write(&policy_path, r#"{"version": 2, "blocked_apps": ["NOTEPAD"]}"#).unwrap();
    let (status, resp) = type_text("blocked").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["error"]["code"], "policy_denied");
    std::fs::write(&policy_path, r#"{"version": 2, "blocked_apps": []}"#).unwrap();

    // The observed window id now belongs to the password manager.
    backend.set_apps(vec![
        MockBackend::app("notepad.exe", "notepad.exe", 100, "0x11"),
        MockBackend::app("1password.exe", "1Password.exe", 200, "0x10"),
    ]);
    let (status, resp) = type_text("wrong window").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{resp}");
    assert_eq!(resp["error"]["code"], "target_not_found");
    // `return_diff` must not read the other app either.
    let (status, resp) = agent_call(
        port,
        &headers,
        "/act",
        Some(&lease_id),
        json!({
            "return_diff": true,
            "action": {"kind": "wait", "observation_id": obs_id, "duration_ms": 0}
        }),
    )
    .await;
    // A plain wait touches no application, so it still succeeds...
    assert_eq!(status, StatusCode::OK, "{resp}");
    // ...and the post-action observation is withheld, not taken from 0x10's new owner.
    assert!(resp["result"]["post_observation"].is_null(), "{resp}");

    // The window is still there but its process can no longer be named: the
    // observed id only matches the display name, and the resolved id is opaque.
    backend.set_apps(vec![MockBackend::app("pid:100", "notepad.exe", 100, "0x10")]);
    let (status, resp) = type_text("unidentified").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
    assert_eq!(resp["error"]["code"], "policy_denied");
    assert!(
        resp["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("could not be identified"),
        "{resp}"
    );

    // Nothing but the control keystroke ever reached the backend, and the
    // password manager was never resolved by anything.
    assert_eq!(backend.executed_actions().len(), 1);
    assert_eq!(backend.resolved_app_ids(), vec!["notepad.exe"]);

    // Back to the original desktop: the same observation types again.
    backend.set_apps(desktop());
    let (status, resp) = type_text("again").await;
    assert_eq!(status, StatusCode::OK, "{resp}");
    assert_eq!(backend.executed_actions().len(), 2);

    running.shutdown();
}

/// The probe marker, `host.json` and `/status` all report the companion's
/// version. Before `build.rs` stamped it, every Rust build said the crate's
/// `0.1.0`, which never matched the Electron app the host compares against.
#[test]
fn companion_version_is_the_app_package_version_not_the_crate_placeholder() {
    let package_json_path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../package.json");
    let package_json = std::fs::read_to_string(package_json_path)
        .expect("repository package.json is readable from the crate");
    let version = local_operator_computer::protocol::companion_app_version();
    assert!(
        package_json.contains(&format!("\"version\": \"{version}\"")),
        "companion version {version:?} is not the app package.json version"
    );
    assert_ne!(version, "0.1.0", "companion still reports the crate placeholder");
    // The build script only accepts an X.Y.Z release version from package.json
    // (the shape its `is_version_like` guard enforces); a pre-release suffix is
    // allowed after the three numeric parts.
    let core = version.split(['-', '+']).next().unwrap_or("");
    let parts: Vec<&str> = core.split('.').collect();
    assert_eq!(parts.len(), 3, "{version:?} is not X.Y.Z");
    assert!(
        parts.iter().all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())),
        "{version:?} has a non-numeric part"
    );
}
