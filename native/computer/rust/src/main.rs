//! Local Operator Computer native companion daemon entry point.
//!
//! Supports `--lo-computer-probe` which prints the exact single-line marker:
//!   LOCAL_OPERATOR_COMPUTER_PROBE {"ok":true,"proto":1,"platform":"...","arch":"...","bundle_id":"com.local-operator.computer","version":"..."}
//! and exits 0 immediately without opening windows, registering hotkeys,
//! reading `host.json`, or requesting OS permissions.

use std::path::PathBuf;
use std::time::Duration;

use local_operator_computer::discovery::{
    generate_hex_key, remove_host_record_if_owned, resolve_config_dir, write_host_record,
    HostRecord, HEARTBEAT_INTERVAL_SECS,
};
use local_operator_computer::lease::now_unix_s;
use local_operator_computer::platform::create_default_backend;
use local_operator_computer::protocol::{
    companion_app_version, runtime_arch, runtime_platform, ProbeResponse, BUNDLE_ID,
    PROTO_VERSION,
};
use local_operator_computer::server::{start_loopback_server, ServerConfig};
use uuid::Uuid;

pub const PROBE_FLAG: &str = "--lo-computer-probe";
pub const PROBE_MARKER: &str = "LOCAL_OPERATOR_COMPUTER_PROBE";

struct CliArgs {
    probe: bool,
    config_dir: Option<PathBuf>,
    after_tcc_restart: bool,
}

fn parse_args() -> CliArgs {
    let mut probe = false;
    let mut config_dir = None;
    let mut after_tcc_restart = false;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            PROBE_FLAG => probe = true,
            "--after-tcc-restart" => after_tcc_restart = true,
            "--config-dir" => {
                if let Some(val) = args.next() {
                    config_dir = Some(PathBuf::from(val));
                }
            }
            _ => {}
        }
    }

    CliArgs {
        probe,
        config_dir,
        after_tcc_restart,
    }
}

fn main() {
    let cli = parse_args();
    let app_version = companion_app_version();

    if cli.probe {
        // Strictly inert probe: zero windows, zero hotkeys, zero permission prompts, zero file I/O.
        let payload = ProbeResponse {
            ok: true,
            proto: PROTO_VERSION,
            platform: runtime_platform().to_string(),
            arch: runtime_arch().to_string(),
            bundle_id: BUNDLE_ID.to_string(),
            version: app_version,
        };
        let json = serde_json::to_string(&payload).expect("serialize probe response");
        println!("{PROBE_MARKER} {json}");
        return;
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to start Tokio runtime");

    rt.block_on(async move {
        if let Err(err) = run_daemon(cli, app_version).await {
            eprintln!("local-operator-computer fatal: {err}");
            std::process::exit(1);
        }
    });
}

async fn run_daemon(cli: CliArgs, app_version: String) -> Result<(), String> {
    let _ = cli.after_tcc_restart;
    let config_dir = resolve_config_dir(cli.config_dir.as_deref());
    let instance_id = Uuid::new_v4().to_string();
    let session_key = generate_hex_key()?;

    // Private direct-control channel key supplied by parent Electron launcher via private env,
    // or freshly generated process-bound secret when launched standalone.
    let control_key = std::env::var("LOCAL_OPERATOR_COMPUTER_CONTROL_KEY")
        .ok()
        .filter(|s| s.len() >= 32)
        .unwrap_or_else(|| generate_hex_key().expect("generate control key"));

    let backend = create_default_backend();
    let capabilities = backend.status_snapshot().capabilities;

    let running = start_loopback_server(
        ServerConfig {
            instance_id: instance_id.clone(),
            session_key: session_key.clone(),
            control_key,
            app_version: app_version.clone(),
            config_dir: Some(config_dir.clone()),
        },
        backend,
    )
    .await
    .map_err(|e| format!("failed to bind 127.0.0.1:0: {e}"))?;
    let mut shutdown_rx = running.state.subscribe_shutdown();

    let mut host_record = HostRecord::new(
        instance_id.clone(),
        running.addr.port(),
        session_key,
        app_version,
        capabilities,
    );
    write_host_record(&config_dir, &host_record)
        .map_err(|e| format!("failed to write host.json: {e}"))?;

    let mut heartbeat = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
    heartbeat.tick().await; // consume immediate first tick

    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let term_sig = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let term_sig = std::future::pending::<()>();

    tokio::pin!(ctrl_c);
    tokio::pin!(term_sig);

    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                host_record.heartbeat_at = now_unix_s();
                let _ = write_host_record(&config_dir, &host_record);
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            _ = &mut ctrl_c => {
                break;
            }
            _ = &mut term_sig => {
                break;
            }
        }
    }

    running.shutdown();
    remove_host_record_if_owned(&config_dir, &instance_id);
    Ok(())
}
