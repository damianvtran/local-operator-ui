//! Capability truthfulness for the X11 backend.
//!
//! `/status` advertises `capabilities` and the Electron host routes work by
//! them (HUD display, voice relay). Advertising a capability whose handler is
//! a placeholder is worse than advertising nothing: the host then drives a stub
//! on the real path. The X11 list and the handler behind every entry live here,
//! compiled on every host, so the truthfulness test runs everywhere, just like
//! `resolve.rs`.

/// Capabilities the X11 backend advertises through `/status`.
///
/// Deliberately absent:
/// - `hud` and `voice`: present in `LinuxBackend` but placeholders (a 6x13
///   ASCII text window; a recorded bool without an audio pipeline).
/// - `cursor`: no desktop cursor overlay is rendered on Linux.
/// - `background_ax`: accessibility is read on the foreground tree only.
pub const X11_CAPABILITIES: &[&str] = &[
    "ax",
    "ax_diff",
    "window_screenshot",
    "input",
    "batch",
    "lease",
    "permissions_guide",
];

/// What backs one capability on the X11 backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapabilityHandler {
    /// Implemented on the real path by the named backend or server operation.
    Implemented(&'static str),
    /// Present in the backend but a placeholder: must never be advertised.
    Stub(&'static str),
}

/// The handler behind `capability` on X11, or `None` when the backend has no
/// handler for it at all.
pub fn x11_capability_handler(capability: &str) -> Option<CapabilityHandler> {
    use CapabilityHandler::{Implemented, Stub};
    match capability {
        "ax" => Some(Implemented(
            "LinuxBackend::observe_ax (AT-SPI2 over D-Bus; resolved window fallback)",
        )),
        "ax_diff" => Some(Implemented(
            "server ax_diff over LinuxBackend::observe_ax",
        )),
        "window_screenshot" => Some(Implemented(
            "LinuxBackend::capture_window_screenshot (single-frame GetImage)",
        )),
        "input" => Some(Implemented(
            "LinuxBackend::execute_action (XTest with focus guard)",
        )),
        "batch" => Some(Implemented("server /batch over execute_action")),
        "lease" => Some(Implemented("server LeaseManager over every stateful route")),
        "permissions_guide" => Some(Implemented("LinuxBackend::permissions_guide")),
        "hud" => Some(Stub(
            "LinuxBackend::hud_show (6x13 ASCII text window only)",
        )),
        "voice" => Some(Stub(
            "LinuxBackend::voice_toggle (records a bool; no audio pipeline)",
        )),
        _ => None,
    }
}

/// [`X11_CAPABILITIES`] as the owned strings `/status` serializes.
pub fn x11_capabilities() -> Vec<String> {
    X11_CAPABILITIES.iter().map(|cap| cap.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_advertised_x11_capability_has_a_non_stub_handler() {
        for capability in X11_CAPABILITIES {
            match x11_capability_handler(capability) {
                Some(CapabilityHandler::Implemented(handler)) => {
                    assert!(!handler.is_empty(), "{capability} names no handler");
                }
                Some(CapabilityHandler::Stub(_)) => {
                    panic!("X11 advertises {capability:?} but only a stub backs it")
                }
                None => panic!("X11 advertises {capability:?} with no handler at all"),
            }
        }
    }

    #[test]
    fn placeholder_and_absent_surfaces_are_not_advertised() {
        for capability in ["hud", "voice"] {
            assert!(
                matches!(x11_capability_handler(capability), Some(CapabilityHandler::Stub(_))),
                "{capability} is still a stub"
            );
            assert!(!X11_CAPABILITIES.contains(&capability));
        }
        for capability in ["cursor", "background_ax"] {
            assert_eq!(x11_capability_handler(capability), None);
            assert!(!X11_CAPABILITIES.contains(&capability));
        }
    }

    #[test]
    fn advertised_list_is_unique_and_matches_the_status_shape() {
        let caps = x11_capabilities();
        let mut seen = std::collections::HashSet::new();
        for cap in &caps {
            assert!(seen.insert(cap.clone()), "duplicate X11 capability {cap}");
        }
        assert_eq!(caps.len(), X11_CAPABILITIES.len());
        assert!(caps.iter().any(|cap| cap == "input"));
    }
}
