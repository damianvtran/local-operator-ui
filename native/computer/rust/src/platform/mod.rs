//! Platform backend selection.

pub mod mock;
// Platform-independent on purpose (no `cfg`): target resolution is a security
// boundary and must be compiled and unit-tested on every host.
pub mod resolve;
// The X11 slice's decision logic is also platform-independent so it is compiled
// and unit-tested on every host, not only where the X11 backend builds: the
// keyboard-mapping column rule (`keymap`), `.desktop` Exec parsing and desktop-id
// resolution (`desktop_entry`), window-state mapping and per-app grouping
// (`x11_windows`), and which capabilities X11 may advertise (`capabilities`).
pub mod capabilities;
pub mod desktop_entry;
pub mod keymap;
pub mod x11_windows;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(target_os = "linux")]
pub mod linux;

use std::sync::Arc;

use crate::backend::ComputerBackend;

/// Map a Unicode character to its X11 keysym without relying on crate-internal helpers.
///
/// - Control/named keys: Enter (`0xff0d`), Tab (`0xff09`), BackSpace (`0xff08`),
///   Escape (`0xff1b`), Delete (`0xffff`).
/// - Printable ASCII (`0x20..=0x7E`) and Latin-1 (`0xA0..=0xFF`): 1:1 Unicode scalar.
/// - Other Unicode scalars (`>= 0x100`): standard X11 UCS keysym `0x0100_0000 | ucs`.
/// - Unsupported control characters: `0` (`NoSymbol`).
pub fn char_to_keysym(ch: char) -> u32 {
    match ch {
        '\n' | '\r' => 0xff0d, // Return
        '\t' => 0xff09,        // Tab
        '\x08' => 0xff08,      // BackSpace
        '\x1b' => 0xff1b,      // Escape
        '\x7f' => 0xffff,      // Delete
        _ => {
            let ucs = ch as u32;
            if (0x20..=0x7e).contains(&ucs) || (0xa0..=0xff).contains(&ucs) {
                ucs
            } else if ucs >= 0x100 && ucs <= 0x0010_ffff {
                0x0100_0000 | ucs
            } else {
                0
            }
        }
    }
}

/// Parsed canonical shortcut chord for OS hotkey registration (`ctrl+space`, `alt+shift+k`, etc.).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedShortcut {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub meta: bool,
    pub key: String,
}

/// Parse a canonical chord string like `"ctrl+space"` or `"ctrl+shift+f12"`.
pub fn parse_shortcut_chord(raw: &str) -> Result<ParsedShortcut, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("shortcut must not be empty when enabled".to_string());
    }
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut meta = false;
    let mut key: Option<String> = None;

    for part in trimmed.split('+').map(|p| p.trim().to_ascii_lowercase()) {
        if part.is_empty() {
            continue;
        }
        match part.as_str() {
            "ctrl" | "control" => ctrl = true,
            "alt" | "opt" | "option" => alt = true,
            "shift" => shift = true,
            "meta" | "cmd" | "command" | "super" | "win" => meta = true,
            other => {
                if key.is_some() {
                    return Err("shortcut must contain exactly one non-modifier key".to_string());
                }
                key = Some(other.to_string());
            }
        }
    }

    let Some(key) = key else {
        return Err("shortcut must contain a non-modifier key".to_string());
    };
    let is_fn = key
        .strip_prefix('f')
        .and_then(|n| n.parse::<u8>().ok())
        .map(|n| (1..=24).contains(&n))
        .unwrap_or(false);
    if !(ctrl || alt || shift || meta) && !is_fn {
        return Err("shortcut requires at least one modifier key".to_string());
    }
    Ok(ParsedShortcut {
        ctrl,
        alt,
        shift,
        meta,
        key,
    })
}

pub fn create_default_backend() -> Arc<dyn ComputerBackend> {
    #[cfg(target_os = "windows")]
    {
        Arc::new(windows::WindowsBackend::new())
    }
    #[cfg(target_os = "linux")]
    {
        Arc::new(linux::LinuxBackend::new())
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        // On macOS the shipping companion is the native Swift app (`native/computer/macos`);
        // the Rust crate uses the deterministic mock backend on macOS so `cargo test`
        // verifies the full proto:1 server, auth, geometry, diff, lease, and CLI probe.
        Arc::new(mock::MockBackend::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn char_to_keysym_maps_ascii_control_and_unicode() {
        assert_eq!(char_to_keysym(' '), 0x20);
        assert_eq!(char_to_keysym('a'), 0x61);
        assert_eq!(char_to_keysym('~'), 0x7e);
        assert_eq!(char_to_keysym('\n'), 0xff0d);
        assert_eq!(char_to_keysym('\t'), 0xff09);
        assert_eq!(char_to_keysym('\x1b'), 0xff1b);
        assert_eq!(char_to_keysym('é'), 0x00e9);
        assert_eq!(char_to_keysym('€'), 0x0100_20ac);
        assert_eq!(char_to_keysym('😀'), 0x0101_f600);
        assert_eq!(char_to_keysym('\x00'), 0);
    }

    #[test]
    fn parse_shortcut_chord_validates_modifiers_and_key() {
        let p = parse_shortcut_chord("ctrl+shift+space").unwrap();
        assert!(p.ctrl && p.shift && !p.alt && !p.meta);
        assert_eq!(p.key, "space");
        assert!(parse_shortcut_chord("space").is_err());
        assert!(parse_shortcut_chord("ctrl+a+b").is_err());
        assert!(parse_shortcut_chord("f12").is_ok());
    }
}
