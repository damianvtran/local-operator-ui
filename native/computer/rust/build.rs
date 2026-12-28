//! Stamp the companion's version from the application version.
//!
//! WHY: `env!("CARGO_PKG_VERSION")` made the probe marker, `host.json` and
//! `/status` report the crate's own `0.1.0` — a value never bumped by a release
//! (release bumps change only `package.json`, one line in one file). The host's
//! version-drift check (`host.json` app_version vs the probe version) then
//! compared the Electron app's 0.x against a constant 0.1.0 and always believed
//! a live companion was stale.
//!
//! Resolution order:
//! 1. `LOCAL_OPERATOR_COMPUTER_VERSION` environment variable, when a packaging
//!    step wants to be explicit.
//! 2. `"version"` from the repository's `package.json` — the single source of
//!    truth, read at build time, so a release bump needs no Rust edit.
//! 3. This crate's `Cargo.toml` version (a build outside the repository tree).

use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=LOCAL_OPERATOR_COMPUTER_VERSION");
    let manifest_dir = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"),
    );
    // native/computer/rust -> repository root
    let package_json = manifest_dir.join("..").join("..").join("..").join("package.json");
    println!("cargo:rerun-if-changed={}", package_json.display());

    let version = std::env::var("LOCAL_OPERATOR_COMPUTER_VERSION")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| is_version_like(value))
        .or_else(|| package_json_version(&package_json))
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    println!("cargo:rustc-env=LOCAL_OPERATOR_COMPUTER_VERSION={version}");
}

/// `X.Y.Z`, optionally with a pre-release/build suffix.
fn is_version_like(value: &str) -> bool {
    let core = value.split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let numeric = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    matches!((parts.next(), parts.next(), parts.next(), parts.next()), (Some(a), Some(b), Some(c), None) if numeric(a) && numeric(b) && numeric(c))
}

/// `"version": "x"` from `package.json` without pulling a JSON parser into the
/// build script: the first quoted `"version"` key whose value is a quoted,
/// version-shaped string. Any other `"version"` occurrence (a nested object)
/// does not start with `:` right after the key and is skipped.
fn package_json_version(path: &std::path::Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let needle = "\"version\"";
    let mut rest = text.as_str();
    while let Some(index) = rest.find(needle) {
        let after_key = rest[index + needle.len()..].trim_start();
        if let Some(after_colon) = after_key.strip_prefix(':') {
            let value_part = after_colon.trim_start();
            if let Some(quoted) = value_part.strip_prefix('"') {
                if let Some(end) = quoted.find('"') {
                    let value = &quoted[..end];
                    if is_version_like(value) {
                        return Some(value.to_string());
                    }
                }
            }
        }
        rest = &rest[index + needle.len()..];
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_like_accepts_release_versions_only() {
        assert!(is_version_like("0.83.12"));
        assert!(is_version_like("1.0.0-beta.1"));
        assert!(!is_version_like("0.1"));
        assert!(!is_version_like(""));
        assert!(!is_version_like("v0.83.12"));
        assert!(!is_version_like("0.83.x"));
    }
}
