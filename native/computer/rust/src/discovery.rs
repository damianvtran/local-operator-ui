//! Atomic discovery record (`<config_dir>/run/computer-use/host.json`).
//!
//! WHY ATOMIC WRITE + STRICT PERMISSIONS:
//! `host.json` carries the loopback `session_key`. Creating the directory with
//! mode `0700` and writing to a `0600` sibling temp file before atomic rename
//! guarantees no reader ever observes a truncated JSON file or world-readable
//! key on Unix systems.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::lease::now_unix_s;
use crate::protocol::{runtime_arch, runtime_platform, BUNDLE_ID, PROTO_VERSION};

pub const HEARTBEAT_INTERVAL_SECS: u64 = 15;
pub const STALE_AFTER_SECS: u64 = 45;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostRecord {
    pub host: String,
    pub proto: u32,
    pub instance_id: String,
    pub pid: u32,
    pub port: u16,
    pub session_key: String,
    pub platform: String,
    pub arch: String,
    pub app_version: String,
    pub bundle_id: String,
    pub started_at: f64,
    pub heartbeat_at: f64,
    pub capabilities: Vec<String>,
}

impl HostRecord {
    pub fn new(
        instance_id: String,
        port: u16,
        session_key: String,
        app_version: String,
        capabilities: Vec<String>,
    ) -> Self {
        let now = now_unix_s();
        Self {
            host: "computer".to_string(),
            proto: PROTO_VERSION,
            instance_id,
            pid: std::process::id(),
            port,
            session_key,
            platform: runtime_platform().to_string(),
            arch: runtime_arch().to_string(),
            app_version,
            bundle_id: BUNDLE_ID.to_string(),
            started_at: now,
            heartbeat_at: now,
            capabilities,
        }
    }
}

/// Generate a 64-character lowercase hex cryptographic secret (256 bits of entropy).
pub fn generate_hex_key() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("CSPRNG failed: {e}"))?;
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    Ok(out)
}

/// Resolve `<config_dir>` matching the Local Operator backend (`LOCAL_OPERATOR_CONFIG_DIR` or `~/.local-operator`).
pub fn resolve_config_dir(override_dir: Option<&Path>) -> PathBuf {
    if let Some(dir) = override_dir {
        return dir.to_path_buf();
    }
    if let Ok(env_dir) = std::env::var("LOCAL_OPERATOR_CONFIG_DIR") {
        if !env_dir.trim().is_empty() {
            return PathBuf::from(env_dir);
        }
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".local-operator")
}

pub fn discovery_dir(config_dir: &Path) -> PathBuf {
    config_dir.join("run").join("computer-use")
}

pub fn discovery_path(config_dir: &Path) -> PathBuf {
    discovery_dir(config_dir).join("host.json")
}

pub fn restart_checkpoint_path(config_dir: &Path) -> PathBuf {
    discovery_dir(config_dir).join("restart-checkpoint.json")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestartCheckpoint {
    pub reason: String,
    pub old_instance_id: String,
    pub respawn_self: bool,
    pub checkpointed_at: f64,
}

/// Atomically checkpoint onboarding/restart state with mode `0600` before exiting
/// on `POST /restart` so the restarted companion resumes cleanly.
pub fn write_restart_checkpoint(
    config_dir: &Path,
    checkpoint: &RestartCheckpoint,
) -> std::io::Result<PathBuf> {
    let dir = discovery_dir(config_dir);
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    }

    let final_path = restart_checkpoint_path(config_dir);
    let tmp_path = dir.join(format!(
        ".restart-checkpoint.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));

    let serialized = serde_json::to_vec_pretty(checkpoint)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts.open(&tmp_path)?;
    file.write_all(&serialized)?;
    file.sync_all()?;
    drop(file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
    }

    fs::rename(&tmp_path, &final_path)?;
    Ok(final_path)
}

/// Ensure `<config_dir>/run/computer-use` exists with mode `0700` on Unix and
/// atomically write `host.json` with mode `0600`.
pub fn write_host_record(config_dir: &Path, record: &HostRecord) -> std::io::Result<PathBuf> {
    let dir = discovery_dir(config_dir);
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    }

    let final_path = dir.join("host.json");
    let tmp_path = dir.join(format!(".host.{}.{}.tmp", std::process::id(), uuid::Uuid::new_v4()));

    let serialized = serde_json::to_vec_pretty(record)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts.open(&tmp_path)?;
    file.write_all(&serialized)?;
    file.sync_all()?;
    drop(file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
    }

    fs::rename(&tmp_path, &final_path)?;
    Ok(final_path)
}

/// Remove `host.json` on graceful shutdown ONLY if it still names this `instance_id`
/// (avoid clobbering a freshly restarted replacement daemon's record).
pub fn remove_host_record_if_owned(config_dir: &Path, instance_id: &str) {
    let path = discovery_path(config_dir);
    let Ok(bytes) = fs::read(&path) else {
        return;
    };
    if let Ok(rec) = serde_json::from_slice::<HostRecord>(&bytes) {
        if rec.instance_id == instance_id {
            let _ = fs::remove_file(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_64_lowercase_hex_key_and_writes_0700_0600_host_json() {
        let key = generate_hex_key().unwrap();
        assert_eq!(key.len(), 64);
        assert!(key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

        let tmp = tempfile::tempdir().unwrap();
        let rec = HostRecord::new(
            "inst-1".to_string(),
            54321,
            key.clone(),
            "0.1.0".to_string(),
            vec!["ax".to_string(), "input".to_string()],
        );
        let path = write_host_record(tmp.path(), &rec).unwrap();
        assert!(path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(discovery_dir(tmp.path()))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let file_mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        // Owned cleanup removes it only when instance_id matches.
        remove_host_record_if_owned(tmp.path(), "other-inst");
        assert!(path.exists());
        remove_host_record_if_owned(tmp.path(), "inst-1");
        assert!(!path.exists());
    }
}
