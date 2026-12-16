//! Hard security deny-list and source-visibility policy enforcement.
//!
//! WHY THIS IS ENFORCED IN THE NATIVE DAEMON:
//! Prompt-level guardrails cannot be the sole barrier around OS credential
//! prompts, UAC/polkit elevation sheets, password fields, or the companion's
//! own permission controls. The native daemon fails closed before observation
//! or input synthesis ever runs.

use crate::protocol::{Node, Target, BUNDLE_ID};

const DENIED_APP_IDENTIFIERS: &[&str] = &[
    // Companion's own permission/approval surfaces
    BUNDLE_ID,
    "local-operator-computer",
    "local-operator-computer.exe",
    // macOS security / auth / TCC / keychain
    "com.apple.securityagent",
    "com.apple.localauthentication",
    "com.apple.keychainaccess",
    "com.apple.systempreferences.security",
    "com.apple.usernotificationcenter",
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
pub fn check_target_allowed(
    target: &Target,
    window_title: Option<&str>,
) -> Result<(), PolicyDenial> {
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
                "refused by security deny-list: {} is a protected authentication, system-consent, or companion control surface",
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
    let trimmed = app_id.trim();
    if trimmed.is_empty() {
        return Err(PolicyDenial {
            code: "invalid_request",
            reason: "launch target app_id must not be empty".to_string(),
        });
    }
    if trimmed.len() > 260 {
        return Err(PolicyDenial {
            code: "invalid_request",
            reason: "launch target app_id exceeds 260 characters".to_string(),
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
}
