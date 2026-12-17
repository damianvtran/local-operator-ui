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

use crate::protocol::{AppInfo, Node, Target, BUNDLE_ID};

const POLICY_FILENAME: &str = "computer-use-policy.json";

/// Hard, non-overridable deny-list (lowercased literals).
///
/// WHY PROCESS NAMES AND NOT ONLY BUNDLE IDS: this companion ships on Windows
/// and Linux, where an app is named by its executable image (`1password.exe`,
/// from `GetModuleBaseNameW`) or its X11 `WM_CLASS` (`1password`). A reverse-DNS
/// entry such as `com.1password` can never match either, so with blanket access
/// every credential surface needs an entry in the vocabulary the platform
/// actually reports. Matching is spelling-tolerant (see [`app_id_forms`]), but
/// both spellings stay listed so the process-name block can be diffed line for
/// line against the backend's `HARD_DENIED_APP_IDS`
/// (`local_operator/computer_use/policy.py`), which must deny the same names.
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
    // Windows + Linux process / executable names for the same vaults and
    // authenticators. Kept equal to the backend's process-name entries.
    "1password",
    "1password.exe",
    "bitwarden",
    "bitwarden.exe",
    "keepassxc",
    "keepassxc.exe",
    "keepass",
    "keepass.exe",
    "keepass2",
    "keepass2.exe",
    "lastpass",
    "lastpass.exe",
    "dashlane",
    "dashlane.exe",
    "authy",
    "authy.exe",
    "yubico authenticator",
    "yubico authenticator.exe",
    "yubioath-desktop",
    "yubioath-desktop.exe",
    // Image names these two actually ship under, which their product names
    // above do not match: `Authy Desktop.exe` and `authenticator.exe`.
    "authy desktop",
    "authy desktop.exe",
    "authenticator",
    "authenticator.exe",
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
    /// user blocklist in `<config_dir>/computer-use-policy.json` against the
    /// REQUESTED target id.
    ///
    /// This is the cheap first gate. It is not sufficient on its own: the id a
    /// caller sends is only a request, and the app the platform resolves it to
    /// must pass [`PolicyStore::check_resolved_app_allowed`] before anything is
    /// observed, captured or typed.
    pub fn check_target_allowed(
        &self,
        target: &Target,
        window_title: Option<&str>,
    ) -> Result<(), PolicyDenial> {
        check_target_allowed(target, window_title)?;
        self.check_user_blocklist(&[target.app_id.as_str()], &target.app_id)
    }

    /// Evaluate the hard deny-list and the live user blocklist against the app a
    /// target actually RESOLVED to (its reported `app_id` and display `name`).
    ///
    /// WHY: per-app approval used to stand in front of target resolution. With
    /// blanket access the lists are the only gate, so they have to be applied to
    /// the application that will really be observed or driven, not merely to
    /// the string the caller asked for. An app the platform could not name
    /// (`pid:…` / `x11:…`) is refused outright: no list can ever match it.
    pub fn check_resolved_app_allowed(&self, app: &AppInfo) -> Result<(), PolicyDenial> {
        check_resolved_app_allowed(&app.app_id, &app.name)?;
        self.check_user_blocklist(&[app.app_id.as_str(), app.name.as_str()], &app.app_id)
    }

    /// Refuse when any spelling of any of `identities` is on the live user
    /// blocklist. `shown` is the id named in the refusal.
    fn check_user_blocklist(&self, identities: &[&str], shown: &str) -> Result<(), PolicyDenial> {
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
                // `blocked` holds every form of every stored entry, so testing
                // every form of the checked id is "any form equals any form".
                let is_blocked = identities.iter().any(|identity| {
                    app_id_forms(identity)
                        .iter()
                        .any(|form| blocked.contains(form))
                });
                if is_blocked {
                    return Err(PolicyDenial {
                        code: "policy_denied",
                        reason: format!("target {shown} is blocked by computer-use policy"),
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
                // Store every spelling of the entry (see `app_id_forms`): a user
                // who blocked `slack.exe` must also be protected from `slack`,
                // `Slack.EXE` and `C:\...\slack.exe`, whichever one a request or
                // the platform's own window list happens to use.
                blocked.extend(app_id_forms(s));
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

/// Suffix Windows appends to executable image names.
const WINDOWS_EXECUTABLE_SUFFIX: &str = ".exe";

/// `/` and `\` both separate path components regardless of the host OS: an id
/// may be a Windows path evaluated on Linux or the reverse, and treating either
/// as a separator only ever widens what the deny/block lists catch.
fn is_app_id_path_separator(c: char) -> bool {
    c == '/' || c == '\\'
}

/// The distinct spellings under which an app identifier is compared.
///
/// The same application is named differently depending on who reports it:
/// `1password.exe` (Windows image name), `1password` (Linux `WM_CLASS`), or a
/// full executable path in a request. Comparing one spelling lets any other
/// slip past a deny-list entry, a block-list entry, or target resolution, so an
/// id is always compared in up to three forms:
///
/// 1. the id trimmed and lowercased;
/// 2. its basename after splitting on `/` and `\`;
/// 3. that basename minus ONE trailing `.exe`.
///
/// Two ids are the same app when any form of one EQUALS any form of the other
/// ([`app_ids_match`]). Forms are only ever compared for equality, never as
/// substrings or prefixes: `notslack.exe` is not `slack`, `pass` is not
/// `1password.exe`. Trailing separators are ignored before the basename is
/// taken and empty forms are dropped, so a degenerate id (`keepassxc/`, `.exe`)
/// can neither reduce to `""` nor dodge an entry. This mirrors
/// `_app_id_match_forms` in the backend's `computer_use/policy.py`.
pub fn app_id_forms(app_id: &str) -> Vec<String> {
    let full = app_id.trim().to_lowercase();
    let without_trailing_separators =
        full.trim_end_matches(|c: char| is_app_id_path_separator(c) || c.is_whitespace());
    if without_trailing_separators.is_empty() {
        // Empty, or nothing but separators: it names no application at all.
        return Vec::new();
    }
    let basename = without_trailing_separators
        .rsplit(is_app_id_path_separator)
        .next()
        .unwrap_or(without_trailing_separators);
    let stem = basename
        .strip_suffix(WINDOWS_EXECUTABLE_SUFFIX)
        .unwrap_or(basename);
    let mut forms: Vec<String> = Vec::with_capacity(3);
    for form in [full.as_str(), basename, stem] {
        if !form.is_empty() && !forms.iter().any(|existing| existing == form) {
            forms.push(form.to_string());
        }
    }
    forms
}

/// True when `a` and `b` name the same application under [`app_id_forms`].
pub fn app_ids_match(a: &str, b: &str) -> bool {
    let b_forms = app_id_forms(b);
    app_id_forms(a).iter().any(|form| b_forms.contains(form))
}

/// True when `app_id` is one of the placeholders a platform backend invents for
/// a window whose owning process it could not name: `pid:<n>` (Windows when
/// `OpenProcess` is refused, Linux when `WM_CLASS` is empty) or `x11:0x<id>`.
///
/// WHY THIS MATTERS: such an id is not an identity. No deny-list or block-list
/// entry can ever match it, and on Windows the processes whose names cannot be
/// read are disproportionately the elevated or protected ones. Target
/// resolution therefore refuses to act on these apps instead of letting them
/// through as "not on any list". They still appear in `apps list` output.
pub fn is_opaque_app_id(app_id: &str) -> bool {
    let id = app_id.trim().to_ascii_lowercase();
    id.is_empty() || id.starts_with("pid:") || id.starts_with("x11:")
}

/// True when any spelling of `identity` is on the hard deny-list.
///
/// Every form of the checked id is compared with every form of each entry, so
/// an entry written `consent.exe` also refuses an id reported as `consent`.
/// The `<entry>.` namespace rule is kept on every form: it is what covers a
/// vendor's helper bundles (`com.1password.browser-helper`) and the trailing-dot
/// spellings Win32 path normalization would otherwise accept
/// (`1password.exe.`).
fn is_hard_denied_identifier(identity: &str) -> bool {
    let forms = app_id_forms(identity);
    if forms.is_empty() {
        return false;
    }
    DENIED_APP_IDENTIFIERS.iter().any(|denied| {
        let denied_forms = app_id_forms(denied);
        let namespace = format!("{denied}.");
        forms
            .iter()
            .any(|form| denied_forms.contains(form) || form.starts_with(&namespace))
    })
}

fn hard_denied_surface(shown: &str) -> PolicyDenial {
    PolicyDenial {
        code: "hard_denied_surface",
        reason: format!(
            "refused by security deny-list: {shown} is a protected authentication, system-consent, credential, or companion control surface"
        ),
    }
}

/// Hard (non-overridable) policy for the app a target RESOLVED to.
///
/// Platform-independent and store-free on purpose: the shared target selector
/// calls it at the moment a platform backend binds a window, so the check cannot
/// be skipped by a code path that forgot the server-side one, and it is compiled
/// and unit-tested on every host. The live user blocklist is layered on top by
/// [`PolicyStore::check_resolved_app_allowed`].
pub fn check_resolved_app_allowed(app_id: &str, name: &str) -> Result<(), PolicyDenial> {
    if is_opaque_app_id(app_id)
        || has_ascii_control_char(app_id)
        || app_id.chars().count() > MAX_APP_ID_CHARS
    {
        return Err(PolicyDenial {
            code: "policy_denied",
            reason: format!(
                "refused: the application that owns this window could not be identified (reported as {app_id:?}), so it cannot be checked against the security deny-list or the user block list"
            ),
        });
    }
    for identity in [app_id, name] {
        if is_hard_denied_identifier(identity) {
            return Err(hard_denied_surface(identity));
        }
    }
    Ok(())
}

/// Check whether the REQUESTED `target` (and optional window title) is on the
/// hard deny-list.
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
    if app_id_forms(&target.app_id).is_empty() {
        return Err(PolicyDenial {
            code: "invalid_request",
            reason: "target.app_id must not be empty".to_string(),
        });
    }
    if is_hard_denied_identifier(&target.app_id) {
        return Err(hard_denied_surface(&target.app_id));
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

    /// Credential apps the backend denies by process name
    /// (`HARD_DENIED_APP_IDS` in `local_operator/computer_use/policy.py`). Kept
    /// as its own table, not derived from `DENIED_APP_IDENTIFIERS`, so deleting
    /// an entry from the list fails this test instead of shrinking it.
    const CREDENTIAL_PROCESS_NAMES: &[&str] = &[
        "1password",
        "bitwarden",
        "keepassxc",
        "keepass",
        "keepass2",
        "lastpass",
        "dashlane",
        "authy",
        "authy desktop",
        "yubico authenticator",
        "yubioath-desktop",
        "authenticator",
    ];

    /// Ordinary apps, plus near-misses of denied and blocked names. None of
    /// these may ever be refused by the hard deny-list: each one is a way the
    /// matching could over-reach (substring, prefix, suffix, shared stem).
    const ALLOWED_APP_IDS: &[&str] = &[
        "notepad.exe",
        "firefox",
        "code.exe",
        "passwords-demo.exe",
        "slack",
        "slack.exe",
        "notslack.exe",
        "slackware",
        "org.mozilla.firefox",
        "com.tinyspeck.slackmacgap",
        "com.example.editor",
        "Sample Editor",
        "1password2.exe",
        "my1password.exe",
        "not1password",
        "keepass3",
        "keepassxc-proxy.exe",
        "notkeepass.exe",
        "bitwardenx",
        "lastpassword.exe",
        "dashlaner",
        "authyx.exe",
        "authenticators",
        "myauthenticator.exe",
        "yubico",
        "consentx.exe",
        "pin",
        "C:\\Program Files\\Notepad++\\notepad++.exe",
        "/usr/bin/gnome-terminal",
        "/opt/1password-notes/viewer",
    ];

    fn target(app_id: &str) -> Target {
        Target {
            app_id: app_id.to_string(),
            window_id: None,
        }
    }

    fn resolved(app_id: &str, name: &str) -> AppInfo {
        AppInfo {
            app_id: app_id.to_string(),
            name: name.to_string(),
            pid: Some(7),
            frontmost: false,
            windows: vec![],
        }
    }

    fn mixed_case(value: &str) -> String {
        value
            .chars()
            .enumerate()
            .map(|(i, c)| {
                if i % 2 == 0 {
                    c.to_ascii_uppercase()
                } else {
                    c.to_ascii_lowercase()
                }
            })
            .collect()
    }

    /// Every way the same process can be spelled by a request or a platform:
    /// bare, with `.exe`, in mixed case, behind a Windows or a POSIX path.
    fn spellings(name: &str) -> Vec<String> {
        vec![
            name.to_string(),
            format!("{name}.exe"),
            mixed_case(name),
            mixed_case(&format!("{name}.exe")),
            name.to_ascii_uppercase(),
            format!("{}.EXE", name.to_ascii_uppercase()),
            format!("  {name}.exe  "),
            format!("C:\\Program Files\\Vendor\\{name}.exe"),
            format!("C:\\Program Files\\Vendor\\{}", mixed_case(&format!("{name}.exe"))),
            format!("C:/Program Files/Vendor/{name}.exe"),
            format!("/usr/bin/{name}"),
            format!("/opt/Vendor/{}", mixed_case(name)),
            format!("/opt/vendor/{name}/"),
            // Win32 path normalization drops a trailing dot, so this would
            // launch the same image; the namespace rule has to keep catching it.
            format!("{name}.exe."),
        ]
    }

    #[test]
    fn app_id_forms_are_the_id_its_basename_and_its_stem() {
        assert_eq!(
            app_id_forms("  C:\\Program Files\\Slack\\Slack.EXE "),
            vec!["c:\\program files\\slack\\slack.exe", "slack.exe", "slack"]
        );
        assert_eq!(app_id_forms("/opt/Slack/slack"), vec!["/opt/slack/slack", "slack"]);
        assert_eq!(app_id_forms("slack.exe"), vec!["slack.exe", "slack"]);
        assert_eq!(app_id_forms("Slack"), vec!["slack"]);
        // Only ONE trailing `.exe` is removed.
        assert_eq!(app_id_forms("a.exe.exe"), vec!["a.exe.exe", "a.exe"]);
        // A trailing separator cannot reduce the basename to "".
        assert_eq!(app_id_forms("keepassxc/"), vec!["keepassxc/", "keepassxc"]);
        assert_eq!(app_id_forms(".exe"), vec![".exe"]);
        for nothing in ["", "   ", "/", "\\", "/ \\ /"] {
            assert!(app_id_forms(nothing).is_empty(), "{nothing:?} names nothing");
        }

        assert!(app_ids_match("slack", "C:\\Program Files\\Slack\\Slack.EXE"));
        assert!(app_ids_match("Slack.EXE", "slack"));
        assert!(!app_ids_match("slack", "notslack.exe"));
        assert!(!app_ids_match("slack", "slackware"));
        assert!(!app_ids_match("pass", "1password.exe"));
        assert!(!app_ids_match("", ""));
        assert!(!app_ids_match("/", "/"));
    }

    #[test]
    fn every_credential_process_name_is_hard_denied_in_every_spelling() {
        for name in CREDENTIAL_PROCESS_NAMES {
            // Both literal spellings are listed, so the block can be diffed
            // against the backend's.
            assert!(DENIED_APP_IDENTIFIERS.contains(name), "{name} must be listed");
            let with_exe = format!("{name}.exe");
            assert!(
                DENIED_APP_IDENTIFIERS.contains(&with_exe.as_str()),
                "{with_exe} must be listed"
            );
            for spelling in spellings(name) {
                assert_eq!(
                    check_target_allowed(&target(&spelling), None)
                        .expect_err(&format!("requested {spelling:?} must be denied"))
                        .code,
                    "hard_denied_surface",
                    "requested {spelling:?}"
                );
                // As the id of the app a request resolved to...
                assert_eq!(
                    check_resolved_app_allowed(&spelling, "Some Window")
                        .expect_err(&format!("resolved id {spelling:?} must be denied"))
                        .code,
                    "hard_denied_surface",
                    "resolved id {spelling:?}"
                );
                // ...and as its display name, under an id no list mentions.
                assert_eq!(
                    check_resolved_app_allowed("electron", &spelling)
                        .expect_err(&format!("resolved name {spelling:?} must be denied"))
                        .code,
                    "hard_denied_surface",
                    "resolved name {spelling:?}"
                );
            }
        }
    }

    /// Self-sweep of the matcher for the bug class it closes: no spelling of
    /// ANY entry may escape, and nothing on the allowed table may be caught.
    #[test]
    fn every_deny_list_entry_denies_in_every_spelling_and_no_allowed_id_does() {
        for entry in DENIED_APP_IDENTIFIERS {
            for spelling in [
                entry.to_string(),
                entry.to_ascii_uppercase(),
                mixed_case(entry),
                format!("  {entry}  "),
                format!("C:\\Windows\\System32\\{entry}"),
                format!("C:\\Windows\\System32\\{}", mixed_case(entry)),
                format!("/usr/libexec/{entry}"),
                format!("/usr/libexec/{}/", mixed_case(entry)),
            ] {
                assert_eq!(
                    check_target_allowed(&target(&spelling), None)
                        .expect_err(&format!("{spelling:?} (entry {entry}) must be denied"))
                        .code,
                    "hard_denied_surface",
                    "{spelling:?} (entry {entry})"
                );
                assert_eq!(
                    check_resolved_app_allowed(&spelling, &spelling)
                        .expect_err(&format!("resolved {spelling:?} must be denied"))
                        .code,
                    "hard_denied_surface",
                    "resolved {spelling:?} (entry {entry})"
                );
            }
        }
        // An entry written with `.exe` also covers the bare process name.
        for bare in ["consent", "LogonUI", "winlogon", "local-operator-computer"] {
            assert_eq!(
                check_target_allowed(&target(bare), None).unwrap_err().code,
                "hard_denied_surface",
                "{bare}"
            );
        }

        let store = PolicyStore::new(None);
        for app_id in ALLOWED_APP_IDS {
            assert!(
                check_target_allowed(&target(app_id), None).is_ok(),
                "requested {app_id:?} must stay allowed"
            );
            assert!(
                check_resolved_app_allowed(app_id, app_id).is_ok(),
                "resolved {app_id:?} must stay allowed"
            );
            assert!(
                store.check_target_allowed(&target(app_id), None).is_ok(),
                "{app_id:?} must stay allowed with no block list"
            );
            assert!(
                store
                    .check_resolved_app_allowed(&resolved(app_id, app_id))
                    .is_ok(),
                "resolved {app_id:?} must stay allowed with no block list"
            );
        }
    }

    #[test]
    fn user_block_list_covers_every_spelling_of_a_blocked_app_and_nothing_else() {
        let dir = tempfile::tempdir().expect("tempdir");
        let policy_path = dir.path().join(POLICY_FILENAME);
        let store = PolicyStore::new(Some(dir.path().to_path_buf()));

        let blocked_spellings = [
            "slack",
            "slack.exe",
            "Slack.EXE",
            "  SLACK  ",
            "C:\\Program Files\\Slack\\slack.exe",
            "C:/Program Files/Slack/Slack.exe",
            "/opt/Slack/slack",
        ];
        let untouched = [
            "notslack.exe",
            "slackware",
            "slack2.exe",
            "myslack",
            "notepad.exe",
            "firefox",
            "code.exe",
            "passwords-demo.exe",
        ];

        // Whichever spelling the user stored, every spelling is blocked.
        for stored in ["slack.exe", "slack", "Slack.EXE", "C:\\Program Files\\Slack\\slack.exe"] {
            let body = serde_json::json!({"version": 2, "blocked_apps": [stored]}).to_string();
            fs::write(&policy_path, body).unwrap();
            for app_id in blocked_spellings {
                assert_eq!(
                    store
                        .check_target_allowed(&target(app_id), None)
                        .expect_err(&format!("{app_id:?} must be blocked by {stored:?}"))
                        .code,
                    "policy_denied",
                    "requested {app_id:?} with {stored:?} stored"
                );
                assert_eq!(
                    store
                        .check_resolved_app_allowed(&resolved(app_id, "Team Chat"))
                        .expect_err(&format!("resolved {app_id:?} must be blocked"))
                        .code,
                    "policy_denied",
                    "resolved {app_id:?} with {stored:?} stored"
                );
            }
            for app_id in untouched {
                assert!(
                    store.check_target_allowed(&target(app_id), None).is_ok(),
                    "requested {app_id:?} must stay allowed with {stored:?} stored"
                );
                assert!(
                    store
                        .check_resolved_app_allowed(&resolved(app_id, app_id))
                        .is_ok(),
                    "resolved {app_id:?} must stay allowed with {stored:?} stored"
                );
            }
        }

        // The legacy `denied_apps` field gets the same treatment.
        fs::write(&policy_path, r#"{"version": 1, "denied_apps": ["Slack.exe"]}"#).unwrap();
        assert_eq!(
            store.check_target_allowed(&target("slack"), None).unwrap_err().code,
            "policy_denied"
        );

        // A blocked app is also refused through its display name when its id
        // says nothing, and a blocked display name covers the resolved app.
        fs::write(&policy_path, r#"{"version": 2, "blocked_apps": ["slack.exe"]}"#).unwrap();
        assert_eq!(
            store
                .check_resolved_app_allowed(&resolved("electron", "Slack"))
                .unwrap_err()
                .code,
            "policy_denied"
        );
        // (Every rewrite in this test changes the file's length: the store
        // reloads on a size/mtime/inode change, and two same-size writes inside
        // one filesystem timestamp tick would be indistinguishable to it.)
        fs::write(
            &policy_path,
            r#"{"version": 2, "blocked_apps": ["Team Chat Desktop"]}"#,
        )
        .unwrap();
        assert_eq!(
            store
                .check_resolved_app_allowed(&resolved("electron", "team chat desktop"))
                .unwrap_err()
                .code,
            "policy_denied"
        );
        assert!(store
            .check_resolved_app_allowed(&resolved("electron", "Team Chat Desktop 2"))
            .is_ok());

        // The hard deny-list wins over the block list, with its own code.
        assert_eq!(
            store
                .check_resolved_app_allowed(&resolved("1password.exe", "1Password.exe"))
                .unwrap_err()
                .code,
            "hard_denied_surface"
        );

        // A corrupt policy file fails closed for resolved apps too.
        fs::write(&policy_path, "{corrupt").unwrap();
        assert_eq!(
            store
                .check_resolved_app_allowed(&resolved("notepad.exe", "notepad.exe"))
                .unwrap_err()
                .code,
            "policy_denied"
        );

        // An empty block list blocks nothing.
        fs::write(&policy_path, r#"{"version": 2, "blocked_apps": []}"#).unwrap();
        for app_id in blocked_spellings.iter().chain(untouched.iter()) {
            assert!(
                store.check_target_allowed(&target(app_id), None).is_ok(),
                "{app_id:?} must be allowed with an empty block list"
            );
        }
    }

    #[test]
    fn an_app_the_platform_could_not_name_is_refused() {
        let store = PolicyStore::new(None);
        for opaque in ["pid:123", "PID:123", " pid:4 ", "x11:0x3a00007", "pid:", ""] {
            assert!(is_opaque_app_id(opaque), "{opaque:?}");
            let denial = check_resolved_app_allowed(opaque, "Some Window")
                .expect_err(&format!("{opaque:?} must be refused"));
            assert_eq!(denial.code, "policy_denied", "{opaque:?}");
            assert!(
                denial.reason.contains("could not be identified"),
                "reason must say why: {}",
                denial.reason
            );
            // A perfectly ordinary display name does not make it identifiable.
            assert_eq!(
                store
                    .check_resolved_app_allowed(&resolved(opaque, "notepad.exe"))
                    .unwrap_err()
                    .code,
                "policy_denied",
                "{opaque:?}"
            );
        }
        // A reported id that could never have come from a real process name.
        assert_eq!(
            check_resolved_app_allowed("notepad.exe\0", "notepad.exe")
                .unwrap_err()
                .code,
            "policy_denied"
        );
        for named in ["notepad.exe", "pidgin", "x11vnc", "epid:1", "com.example.pid:1"] {
            assert!(!is_opaque_app_id(named), "{named:?} is a real name");
            assert!(check_resolved_app_allowed(named, named).is_ok(), "{named:?}");
        }
    }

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
