//! Hard security deny-list, live user blocklist, and source-visibility policy enforcement.
//!
//! WHY THIS IS ENFORCED IN THE NATIVE DAEMON:
//! Prompt-level guardrails cannot be the sole barrier around OS credential
//! prompts, UAC/polkit elevation sheets, password fields, user-blocked apps, or
//! the companion's own permission controls. The native daemon fails closed
//! before observation or input synthesis ever runs.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use crate::protocol::{Node, Target, BUNDLE_ID};

const POLICY_FILENAME: &str = "computer-use-policy.json";

const DENIED_APP_IDENTIFIERS: &[&str] = &[
    // Companion's own permission/approval surfaces
    BUNDLE_ID,
    "local-operator-computer",
    "local-operator-computer.exe",
    // macOS security / auth / TCC / keychain / System Settings / Passwords
    "com.apple.securityagent",
    "com.apple.localauthentication",
    "com.apple.coreauthui",
    "com.apple.keychainaccess",
    "com.apple.passwords",
    "com.apple.authorizationhost",
    "com.apple.ctkahp",
    "com.apple.tcc",
    "com.apple.systempreferences",
    "com.apple.systemsettings",
    "com.apple.usernotificationcenter",
    // Password managers & authenticators (non-overridable across platforms)
    "com.1password",
    "com.agilebits.onepassword",
    "com.bitwarden",
    "org.keepassxc",
    "com.lastpass",
    "com.dashlane",
    "com.authy",
    "com.yubico",
    "1password",
    "1password.exe",
    "bitwarden",
    "bitwarden.exe",
    "keepassxc",
    "keepassxc.exe",
    "lastpass",
    "lastpass.exe",
    "dashlane",
    "dashlane.exe",
    // Windows UAC / Secure Desktop / Credential UI / Lock screen
    "consent.exe",
    "credentialuibroker.exe",
    "logonui.exe",
    "lockapp.exe",
    "winlogon.exe",
    "securesystem",
    "microsoft.windows.sechealthui",
    // Linux polkit / pinentry / keyring / password prompts
    "polkit-gnome-authentication-agent-1",
    "polkit-kde-authentication-agent-1",
    "polkit-mate-authentication-agent-1",
    "lxpolkit",
    "xfce-polkit",
    "pinentry",
    "pinentry-gtk-2",
    "pinentry-gnome3",
    "pinentry-qt",
    "gcr-prompter",
    "gnome-keyring-daemon",
    "seahorse",
    "kwalletmanager5",
    "kwalletd5",
    "kwalletd6",
];

const DENIED_WINDOW_TITLE_MARKERS: &[&str] = &[
    "user account control",
    "windows security",
    "authentication required",
    "authenticate",
    "enter password",
    "unlock login keyring",
    "local operator computer permissions",
];

const SECURE_ROLE_MARKERS: &[&str] = &[
    "axsecuretextfield",
    "password",
    "password_text",
    "passwordtext",
    "secret",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyDenial {
    pub code: &'static str,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileFingerprint {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

impl FileFingerprint {
    fn from_metadata(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                dev: meta.dev(),
                ino: meta.ino(),
                ctime: meta.ctime(),
                ctime_nsec: meta.ctime_nsec(),
            }
        }
        #[cfg(not(unix))]
        {
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
            }
        }
    }
}

#[derive(Debug, Clone)]
enum CachedLoadState {
    Missing,
    Loaded(HashSet<String>),
    FailClosed(String),
}

#[derive(Debug)]
struct PolicyCache {
    fingerprint: Option<FileFingerprint>,
    state: CachedLoadState,
}

/// Live-reloading store for `<config_dir>/computer-use-policy.json`.
///
/// Blanket access contract:
/// - Missing policy file => empty user blocklist (all non-hard-denied apps allowed).
/// - Existing file => merges `blocked_apps` and legacy `denied_apps` (case-insensitive),
///   ignoring legacy `grants`, `allowed_apps`, `allow_sensitive_apps`, and `mode`.
/// - Existing symlink, non-regular file, unreadable file, or corrupt JSON => fail closed
///   with `code: "policy_denied"` so file corruption can never bypass a user's blocklist.
/// - Hot-reloads on mtime/inode/size changes without restarting the daemon.
pub struct PolicyStore {
    policy_path: Option<PathBuf>,
    cache: Mutex<PolicyCache>,
}

impl PolicyStore {
    pub fn new(config_dir: Option<PathBuf>) -> Self {
        let policy_path = config_dir.map(|dir| dir.join(POLICY_FILENAME));
        Self {
            policy_path,
            cache: Mutex::new(PolicyCache {
                fingerprint: None,
                state: CachedLoadState::Missing,
            }),
        }
    }

    /// Evaluate both the built-in non-overridable hard deny-list and the live
    /// user blocklist in `<config_dir>/computer-use-policy.json`.
    pub fn check_target_allowed(
        &self,
        target: &Target,
        window_title: Option<&str>,
    ) -> Result<(), PolicyDenial> {
        check_target_allowed(target, window_title)?;
        let Some(ref path) = self.policy_path else {
            return Ok(());
        };
        let state = self.load_current_state(path);
        match state {
            CachedLoadState::Missing => Ok(()),
            CachedLoadState::FailClosed(reason) => Err(PolicyDenial {
                code: "policy_denied",
                reason,
            }),
            CachedLoadState::Loaded(blocked) => {
                let raw_lower = target.app_id.trim().to_ascii_lowercase();
                let norm = normalize_app_id(&target.app_id);
                if blocked.contains(&raw_lower) || blocked.contains(&norm) {
                    return Err(PolicyDenial {
                        code: "policy_denied",
                        reason: format!(
                            "target {} is blocked by computer-use policy",
                            target.app_id
                        ),
                    });
                }
                Ok(())
            }
        }
    }

    fn load_current_state(&self, path: &Path) -> CachedLoadState {
        let mut guard = match self.cache.lock() {
            Ok(g) => g,
            Err(_) => {
                return CachedLoadState::FailClosed(
                    "computer-use policy lock poisoned; failing closed".to_string(),
                );
            }
        };

        let meta = match fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(err) if err.kind() == ErrorKind::NotFound => {
                guard.fingerprint = None;
                guard.state = CachedLoadState::Missing;
                return CachedLoadState::Missing;
            }
            Err(err) => {
                let reason = format!(
                    "unable to inspect {POLICY_FILENAME}: {err}; failing closed"
                );
                guard.fingerprint = None;
                guard.state = CachedLoadState::FailClosed(reason.clone());
                return CachedLoadState::FailClosed(reason);
            }
        };

        if meta.file_type().is_symlink() {
            let reason = format!("{POLICY_FILENAME} must not be a symbolic link");
            guard.fingerprint = None;
            guard.state = CachedLoadState::FailClosed(reason.clone());
            return CachedLoadState::FailClosed(reason);
        }
        if !meta.file_type().is_file() {
            let reason = format!("{POLICY_FILENAME} must be a regular file");
            guard.fingerprint = None;
            guard.state = CachedLoadState::FailClosed(reason.clone());
            return CachedLoadState::FailClosed(reason);
        }

        let fp = FileFingerprint::from_metadata(&meta);
        if guard.fingerprint.as_ref() == Some(&fp) {
            return guard.state.clone();
        }

        let next_state = read_and_parse_policy_file(path, &fp);
        guard.fingerprint = Some(fp);
        guard.state = next_state.clone();
        next_state
    }
}

fn read_and_parse_policy_file(path: &Path, expected_fp: &FileFingerprint) -> CachedLoadState {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(err) => {
            return CachedLoadState::FailClosed(format!(
                "unable to open {POLICY_FILENAME}: {err}; failing closed"
            ));
        }
    };

    // Guard against symlink/swap TOCTOU between symlink_metadata and File::open.
    match file.metadata() {
        Ok(fd_meta) => {
            if !fd_meta.file_type().is_file() {
                return CachedLoadState::FailClosed(format!(
                    "{POLICY_FILENAME} is not a regular file; failing closed"
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if fd_meta.dev() != expected_fp.dev || fd_meta.ino() != expected_fp.ino {
                    return CachedLoadState::FailClosed(format!(
                        "{POLICY_FILENAME} changed identity during open; failing closed"
                    ));
                }
            }
            #[cfg(not(unix))]
            {
                let _ = expected_fp;
            }
        }
        Err(err) => {
            return CachedLoadState::FailClosed(format!(
                "unable to verify {POLICY_FILENAME} metadata: {err}; failing closed"
            ));
        }
    }

    let mut content = String::new();
    if let Err(err) = file.read_to_string(&mut content) {
        return CachedLoadState::FailClosed(format!(
            "unable to read {POLICY_FILENAME}: {err}; failing closed"
        ));
    }
    if content.trim().is_empty() {
        return CachedLoadState::FailClosed(format!(
            "{POLICY_FILENAME} is empty; failing closed"
        ));
    }

    let value: serde_json::Value = match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(_) => {
            return CachedLoadState::FailClosed(format!(
                "{POLICY_FILENAME} contains invalid JSON; failing closed"
            ));
        }
    };
    let Some(obj) = value.as_object() else {
        return CachedLoadState::FailClosed(format!(
            "{POLICY_FILENAME} root must be a JSON object; failing closed"
        ));
    };

    let mut blocked = HashSet::new();
    for field in ["blocked_apps", "denied_apps"] {
        if let Some(raw_list) = obj.get(field) {
            if raw_list.is_null() {
                continue;
            }
            let Some(arr) = raw_list.as_array() else {
                return CachedLoadState::FailClosed(format!(
                    "{POLICY_FILENAME} field '{field}' must be an array of strings; failing closed"
                ));
            };
            for item in arr {
                let Some(s) = item.as_str() else {
                    return CachedLoadState::FailClosed(format!(
                        "{POLICY_FILENAME} field '{field}' must contain only strings; failing closed"
                    ));
                };
                if has_ascii_control_char(s) || s.chars().count() > MAX_APP_ID_CHARS {
                    return CachedLoadState::FailClosed(format!(
                        "{POLICY_FILENAME} field '{field}' contains invalid app identifier; failing closed"
                    ));
                }
                let trimmed = s.trim().to_ascii_lowercase();
                if !trimmed.is_empty() {
                    let norm = normalize_app_id(&trimmed);
                    blocked.insert(trimmed);
                    if !norm.is_empty() {
                        blocked.insert(norm);
                    }
                }
            }
        }
    }

    CachedLoadState::Loaded(blocked)
}

/// Maximum allowed character length for an application identifier.
pub const MAX_APP_ID_CHARS: usize = 256;

/// Returns true if `value` contains a NUL byte or any ASCII control character (`< 0x20` or `0x7F`).
pub fn has_ascii_control_char(value: &str) -> bool {
    value.bytes().any(|b| b < 0x20 || b == 0x7F)
}

/// Normalize an app identifier or executable path to a lowercase stem/id.
fn normalize_app_id(app_id: &str) -> String {
    let trimmed = app_id.trim().to_ascii_lowercase();
    let basename = trimmed
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(&trimmed);
    basename.to_string()
}

/// Check whether `target` (and optional window title) is on the hard deny-list.
///
/// Fails closed with `policy_denied` when `target.app_id` contains NUL bytes or
/// ASCII control characters (`< 0x20` or `0x7F`) or exceeds `MAX_APP_ID_CHARS`,
/// so suffixed identifiers like `"com.apple.securityagent\0"` can never bypass
/// the hard deny-list or user blocklist.
pub fn check_target_allowed(
    target: &Target,
    window_title: Option<&str>,
) -> Result<(), PolicyDenial> {
    if has_ascii_control_char(&target.app_id) {
        return Err(PolicyDenial {
            code: "policy_denied",
            reason: "target.app_id contains forbidden control characters".to_string(),
        });
    }
    if target.app_id.chars().count() > MAX_APP_ID_CHARS {
        return Err(PolicyDenial {
            code: "policy_denied",
            reason: format!("target.app_id exceeds {MAX_APP_ID_CHARS} characters"),
        });
    }
    let norm = normalize_app_id(&target.app_id);
    if norm.is_empty() {
        return Err(PolicyDenial {
            code: "invalid_request",
            reason: "target.app_id must not be empty".to_string(),
        });
    }
    if DENIED_APP_IDENTIFIERS
        .iter()
        .any(|denied| norm == *denied || norm.starts_with(&format!("{denied}.")))
    {
        return Err(PolicyDenial {
            code: "hard_denied_surface",
            reason: format!(
                "refused by security deny-list: {} is a protected authentication, system-consent, credential, or companion control surface",
                target.app_id
            ),
        });
    }

    if let Some(title) = window_title {
        let lower_title = title.trim().to_ascii_lowercase();
        if DENIED_WINDOW_TITLE_MARKERS
            .iter()
            .any(|marker| lower_title.contains(marker))
        {
            return Err(PolicyDenial {
                code: "hard_denied_surface",
                reason: format!(
                    "refused by security deny-list: window title {title:?} matches a protected authentication or consent prompt"
                ),
            });
        }
    }

    Ok(())
}

/// Returns true if an accessibility role/name describes a password or secure input field.
pub fn is_secure_field(role: &str, name: &str, is_password_attr: bool) -> bool {
    if is_password_attr {
        return true;
    }
    let lr = role.trim().to_ascii_lowercase();
    if SECURE_ROLE_MARKERS.iter().any(|m| lr == *m || lr.contains(m)) {
        return true;
    }
    let ln = name.trim().to_ascii_lowercase();
    ln.contains("password") || ln.contains("passcode") || ln.contains("passphrase")
}

/// Strictly validate an `app_id` before launching an application (never pass through a shell).
///
/// Rejects empty values, NUL bytes, control characters / newlines, parent traversal (`..`),
/// leading dashes, and Windows/POSIX shell metacharacters (`&`, `|`, `<`, `>`, `^`, `%`, `;`, `` ` ``, `$`).
pub fn validate_launch_app_id(app_id: &str) -> Result<&str, PolicyDenial> {
    if has_ascii_control_char(app_id) {
        return Err(PolicyDenial {
            code: "policy_denied",
            reason: "launch target app_id contains forbidden control characters".to_string(),
        });
    }
    let trimmed = app_id.trim();
    if trimmed.is_empty() {
        return Err(PolicyDenial {
            code: "invalid_request",
            reason: "launch target app_id must not be empty".to_string(),
        });
    }
    if app_id.chars().count() > MAX_APP_ID_CHARS || trimmed.chars().count() > MAX_APP_ID_CHARS {
        return Err(PolicyDenial {
            code: "policy_denied",
            reason: format!("launch target app_id exceeds {MAX_APP_ID_CHARS} characters"),
        });
    }
    if trimmed.starts_with('-') {
        return Err(PolicyDenial {
            code: "invalid_request",
            reason: "launch target app_id must not start with '-'".to_string(),
        });
    }
    // Reject parent path traversal segments (`..`).
    if trimmed
        .split(|c| c == '/' || c == '\\')
        .any(|seg| seg == "..")
        || trimmed.contains("..")
    {
        return Err(PolicyDenial {
            code: "invalid_request",
            reason: "launch target app_id must not contain '..'".to_string(),
        });
    }
    const FORBIDDEN_METACHARS: &[char] = &[
        '&', '|', '<', '>', '^', '%', ';', '`', '$', '"', '\'', '\0', '\r', '\n', '\t',
    ];
    if let Some(bad) = trimmed
        .chars()
        .find(|c| c.is_control() || FORBIDDEN_METACHARS.contains(c))
    {
        return Err(PolicyDenial {
            code: "invalid_request",
            reason: format!(
                "launch target app_id contains forbidden shell/control character {:?}",
                bad
            ),
        });
    }
    Ok(trimmed)
}

/// Refuse acting directly on a redacted/password node.
pub fn check_node_input_allowed(node: &Node) -> Result<(), PolicyDenial> {
    if node.redacted || is_secure_field(&node.role, &node.name, false) {
        return Err(PolicyDenial {
            code: "secure_input_active",
            reason: format!(
                "refused input on secure/redacted control {} ({})",
                node.node_ref, node.role
            ),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_uac_polkit_security_agent_and_companion_controls() {
        for app_id in [
            "consent.exe",
            "C:\\Windows\\System32\\CredentialUIBroker.exe",
            "/usr/lib/policykit-1-gnome/polkit-gnome-authentication-agent-1",
            "pinentry-gnome3",
            "com.apple.SecurityAgent",
            "com.local-operator.computer",
        ] {
            let t = Target {
                app_id: app_id.to_string(),
                window_id: None,
            };
            assert!(
                check_target_allowed(&t, None).is_err(),
                "{app_id} must be denied"
            );
        }
    }

    #[test]
    fn allows_normal_apps_unless_protected_window_title() {
        let t = Target {
            app_id: "org.mozilla.firefox".to_string(),
            window_id: Some("w1".to_string()),
        };
        assert!(check_target_allowed(&t, Some("Local Operator Docs")).is_ok());
        assert!(check_target_allowed(&t, Some("Authentication Required")).is_err());
    }

    #[test]
    fn flags_password_fields_for_redaction_and_refusal() {
        assert!(is_secure_field("AXSecureTextField", "Input", false));
        assert!(is_secure_field("password_text", "", false));
        assert!(is_secure_field("edit", "Master Password", false));
        assert!(!is_secure_field("edit", "Search", false));
    }

    #[test]
    fn launch_app_id_rejects_shell_metacharacters_and_traversal() {
        for bad in [
            "",
            "   ",
            "notepad.exe & calc.exe",
            "notepad.exe | whoami",
            "notepad.exe > out.txt",
            "notepad.exe < in.txt",
            "notepad.exe^calc",
            "%COMSPEC%",
            "app;rm -rf /",
            "app`id`",
            "$(whoami)",
            "app\ncalc.exe",
            "app\rcalc.exe",
            "app\0calc.exe",
            "..\\Windows\\System32\\cmd.exe",
            "C:\\Apps\\..\\evil.exe",
            "-e",
        ] {
            assert!(
                validate_launch_app_id(bad).is_err(),
                "expected {bad:?} to be rejected by validate_launch_app_id"
            );
        }

        for good in [
            "notepad.exe",
            "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
            "org.mozilla.firefox",
            "/usr/bin/gedit",
        ] {
            assert_eq!(validate_launch_app_id(good).unwrap(), good);
        }
    }

    #[test]
    fn policy_store_supports_blanket_access_blocklist_legacy_denied_hot_reload_and_fail_closed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let policy_path = dir.path().join(POLICY_FILENAME);
        let store = PolicyStore::new(Some(dir.path().to_path_buf()));

        let firefox = Target {
            app_id: "org.mozilla.firefox".to_string(),
            window_id: None,
        };
        let slack = Target {
            app_id: "com.tinyspeck.slackmacgap".to_string(),
            window_id: None,
        };
        let one_password = Target {
            app_id: "com.1password.1password".to_string(),
            window_id: None,
        };

        // 1. Missing file => empty user blocklist => blanket access for ordinary apps, hard deny stays enforced.
        assert!(store.check_target_allowed(&firefox, None).is_ok());
        assert!(store.check_target_allowed(&slack, None).is_ok());
        assert_eq!(
            store.check_target_allowed(&one_password, None).unwrap_err().code,
            "hard_denied_surface"
        );

        // 2. Write v2 blocked_apps => hot-reloads without restarting PolicyStore.
        fs::write(
            &policy_path,
            r#"{"version": 2, "blocked_apps": ["org.mozilla.firefox"]}"#,
        )
        .unwrap();
        assert_eq!(
            store.check_target_allowed(&firefox, None).unwrap_err().code,
            "policy_denied"
        );
        assert!(store.check_target_allowed(&slack, None).is_ok());

        // 3. Legacy denied_apps merged; legacy mode/allowed_apps/grants ignored.
        fs::write(
            &policy_path,
            r#"{"version": 1, "mode": "allowlist", "allowed_apps": ["notepad.exe"], "denied_apps": ["com.tinyspeck.slackmacgap"]}"#,
        )
        .unwrap();
        assert!(store.check_target_allowed(&firefox, None).is_ok());
        assert_eq!(
            store.check_target_allowed(&slack, None).unwrap_err().code,
            "policy_denied"
        );

        // 4. Corrupt JSON => fail closed with policy_denied.
        fs::write(&policy_path, "{corrupt json").unwrap();
        assert_eq!(
            store.check_target_allowed(&firefox, None).unwrap_err().code,
            "policy_denied"
        );

        // 5. Symlink => fail closed with policy_denied (Unix).
        #[cfg(unix)]
        {
            let real_path = dir.path().join("real-policy.json");
            fs::write(&real_path, r#"{"version": 2, "blocked_apps": []}"#).unwrap();
            fs::remove_file(&policy_path).unwrap();
            std::os::unix::fs::symlink(&real_path, &policy_path).unwrap();
            assert_eq!(
                store.check_target_allowed(&firefox, None).unwrap_err().code,
                "policy_denied"
            );
        }

        // 6. Removing policy file returns cleanly to blanket access.
        fs::remove_file(&policy_path).unwrap();
        assert!(store.check_target_allowed(&firefox, None).is_ok());

        // 7. Malformed app_id (NUL bytes, ASCII control chars < 0x20 or 0x7F, or > 256 chars)
        //    MUST fail closed with `policy_denied` so suffixed IDs can never bypass deny-lists.
        let oversized = "a".repeat(MAX_APP_ID_CHARS + 1);
        for malformed in [
            "com.apple.securityagent\0",
            "com.apple.securityagent\x7f",
            "com.apple.securityagent\x01",
            "org.mozilla.firefox\0",
            "org.mozilla.firefox\n",
            "org.mozilla.firefox\t",
            oversized.as_str(),
        ] {
            let t = Target {
                app_id: malformed.to_string(),
                window_id: None,
            };
            assert_eq!(
                check_target_allowed(&t, None).unwrap_err().code,
                "policy_denied",
                "check_target_allowed must fail closed for {malformed:?}"
            );
            assert_eq!(
                store.check_target_allowed(&t, None).unwrap_err().code,
                "policy_denied",
                "PolicyStore::check_target_allowed must fail closed for {malformed:?}"
            );
        }
    }
}
