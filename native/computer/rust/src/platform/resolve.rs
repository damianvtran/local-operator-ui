//! Platform-independent target resolution: which running app a `Target` names.
//!
//! WHY THIS LIVES HERE AND NOT IN `windows.rs` / `linux.rs`:
//! Blanket access removed the per-app approval that used to stand in front of
//! target resolution, so resolution itself became a security boundary: the app
//! a request resolves to is the app that gets observed, captured and typed
//! into. The Windows and Linux backends each used to resolve on their own, and
//! both could be steered to an app other than the one policy had checked:
//!
//! - `window_id` won over `app_id`, so `{app_id: "notepad.exe", window_id:
//!   <a password manager's window>}` passed policy as Notepad and resolved to
//!   the password manager;
//! - the fallback matched display names by SUBSTRING, so `pass` resolved to
//!   `1password.exe` and a user-blocked `slack` was still reachable as `sla`;
//! - the AT-SPI lookup matched accessible names by substring in both
//!   directions, independently of the window that had been resolved.
//!
//! Every decision is therefore made in this module, which has no platform
//! dependencies: it is compiled and unit-tested on every host (including the
//! macOS development machines that cannot build the two platform files), and
//! the mock backend resolves through it too, so the HTTP contract tests
//! exercise the same code the shipping backends call. The platform files are
//! reduced to handing over their window list.

use crate::backend::BackendError;
use crate::policy::{app_ids_match, check_resolved_app_allowed};
use crate::protocol::{AppInfo, Target};

/// True when `app` is a candidate for a request naming `requested_app_id`.
///
/// An app is a candidate when its reported `app_id` is the same id under the
/// three-form rule ([`crate::policy::app_id_forms`]: `slack`, `Slack.EXE` and
/// `C:\Program Files\Slack\slack.exe` all name `slack.exe`), or when its
/// display `name` equals the request case-insensitively. Never by substring or
/// prefix: a partial name must not reach an app the caller did not name.
pub fn app_matches_request(app: &AppInfo, requested_app_id: &str) -> bool {
    if app_ids_match(&app.app_id, requested_app_id) {
        return true;
    }
    let requested_name = requested_app_id.trim().to_lowercase();
    !requested_name.is_empty() && app.name.trim().to_lowercase() == requested_name
}

fn app_owns_window(app: &AppInfo, window_id: &str) -> bool {
    app.windows.iter().any(|w| w.window_id == window_id)
}

fn target_not_found(target: &Target) -> BackendError {
    let message = match target.window_id.as_deref() {
        Some(window_id) => format!(
            "no window {window_id:?} belonging to target {:?} was found",
            target.app_id
        ),
        None => format!("no window matched target {:?}", target.app_id),
    };
    BackendError::not_found("target_not_found", message)
}

/// Pick the entry `target` names out of a platform's window list.
///
/// `entries` pairs the platform's own window handle (`HWND`, X11 window id)
/// with the `AppInfo` it reported for that window, in the platform's
/// enumeration order.
///
/// - Candidates are the entries for which [`app_matches_request`] holds.
/// - With a `window_id`, the result must be a candidate that owns that window.
///   A `window_id` owned by a DIFFERENT app is `target_not_found`: it is never
///   a reason to return that other app (that was the bypass), and never a
///   reason to fall back to some other window of the requested app (the caller
///   named a window; acting on a different one would be a guess).
/// - Without a `window_id`, the first candidate in enumeration order wins,
///   which is the choice the backends already made.
pub fn select_entry<H>(
    entries: Vec<(H, AppInfo)>,
    target: &Target,
) -> Result<(H, AppInfo), BackendError> {
    entries
        .into_iter()
        .find(|(_, app)| {
            app_matches_request(app, &target.app_id)
                && target
                    .window_id
                    .as_deref()
                    .map_or(true, |window_id| app_owns_window(app, window_id))
        })
        .ok_or_else(|| target_not_found(target))
}

/// [`select_entry`] over a plain app list (`ComputerBackend::list_apps`).
pub fn select_app(apps: Vec<AppInfo>, target: &Target) -> Result<AppInfo, BackendError> {
    select_entry(apps.into_iter().map(|app| ((), app)).collect(), target).map(|(_, app)| app)
}

/// Resolve `target` for a backend that is about to ACT on the result (focus,
/// observe, capture, accessibility action): [`select_entry`], then the hard
/// policy on the app that was actually selected.
///
/// The daemon also checks the resolved app before it calls a backend (and adds
/// the live user blocklist there). Repeating the store-free part at the exact
/// point a window handle is bound means there is no gap between "the app that
/// was checked" and "the app that is used": an app whose process could not be
/// named, or one on the hard deny-list under any spelling of its id or name, is
/// refused here whatever the caller did or did not check first.
pub fn resolve_target<H>(
    entries: Vec<(H, AppInfo)>,
    target: &Target,
) -> Result<(H, AppInfo), BackendError> {
    let (handle, app) = select_entry(entries, target)?;
    check_resolved_app_allowed(&app.app_id, &app.name)
        .map_err(|denial| BackendError::forbidden(denial.code, denial.reason))?;
    Ok((handle, app))
}

/// One application registered on the accessibility bus, as a platform read it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessibleApp {
    /// The accessible `Name` of the application root.
    pub name: String,
    /// Unix process id of the bus connection that owns it, when the bus told us.
    pub pid: Option<u32>,
}

/// What an accessibility-bus application has to be in order to count as the
/// app a target resolved to.
///
/// WHY: the accessibility tree is read over a separate channel (AT-SPI on
/// D-Bus) from the window list (X11). If the two are matched independently,
/// the tree returned can belong to a different application than the window
/// that was policy-checked. A binding carries the identity of the resolved app
/// to the accessibility lookup so both name the same application.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessibleBinding {
    pid: Option<u32>,
    identities: Vec<String>,
}

impl AccessibleBinding {
    /// Bind to the app a window resolution chose: its process id first, then
    /// its reported id or display name.
    pub fn for_resolved_app(app: &AppInfo) -> Self {
        Self {
            pid: app.pid,
            identities: vec![app.app_id.clone(), app.name.clone()],
        }
    }

    /// Bind to a request directly, for sessions that have no window list to
    /// resolve against (Wayland, headless). There is no process id to compare,
    /// so only an application whose accessible name IS the requested id (under
    /// the three-form rule) binds; the requested id has already passed the deny
    /// and block lists under those same forms.
    pub fn for_request(target: &Target) -> Self {
        Self {
            pid: None,
            identities: vec![target.app_id.clone()],
        }
    }

    /// Index of the accessible application this binding names, if any.
    ///
    /// Process id is preferred because it is the one property both channels
    /// report about the same thing. When no accessible application shares the
    /// pid (the window did not publish `_NET_WM_PID`, or the app runs in a pid
    /// namespace so the two numbers differ), fall back to EXACT equality of
    /// the accessible name with one of the bound identities under the
    /// three-form rule. There is no substring match in either direction: if
    /// neither binds, the app has no accessibility tree we can attribute to it.
    pub fn select(&self, accessibles: &[AccessibleApp]) -> Option<usize> {
        if let Some(pid) = self.pid.filter(|pid| *pid != 0) {
            if let Some(index) = accessibles.iter().position(|a| a.pid == Some(pid)) {
                return Some(index);
            }
        }
        accessibles.iter().position(|accessible| {
            self.identities
                .iter()
                .any(|identity| app_ids_match(&accessible.name, identity))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::WindowInfo;

    fn app(app_id: &str, name: &str, pid: u32, window_ids: &[&str]) -> AppInfo {
        AppInfo {
            app_id: app_id.to_string(),
            name: name.to_string(),
            pid: Some(pid),
            frontmost: false,
            windows: window_ids
                .iter()
                .map(|window_id| WindowInfo {
                    window_id: window_id.to_string(),
                    title: format!("{name} window"),
                    bounds: None,
                    focused: false,
                    minimized: false,
                    onscreen: true,
                })
                .collect(),
        }
    }

    fn target(app_id: &str, window_id: Option<&str>) -> Target {
        Target {
            app_id: app_id.to_string(),
            window_id: window_id.map(str::to_string),
        }
    }

    /// A Windows-shaped list: one entry per top-level window, image names as ids.
    fn desktop() -> Vec<(u32, AppInfo)> {
        vec![
            (10, app("notepad.exe", "notepad.exe", 100, &["0x10"])),
            (20, app("1password.exe", "1Password.exe", 200, &["0x20"])),
            (30, app("slack.exe", "slack.exe", 300, &["0x30"])),
            (31, app("slack.exe", "slack.exe", 300, &["0x31"])),
            (40, app("notslack.exe", "notslack.exe", 400, &["0x40"])),
            (50, app("pid:500", "pid:500", 500, &["0x50"])),
        ]
    }

    fn selected(app_id: &str, window_id: Option<&str>) -> Result<(u32, String), &'static str> {
        select_entry(desktop(), &target(app_id, window_id))
            .map(|(handle, info)| (handle, info.app_id))
            .map_err(|err| err.code)
    }

    #[test]
    fn a_window_owned_by_another_app_is_not_found() {
        // The bypass: ask for Notepad, hand over the password manager's window.
        assert_eq!(selected("notepad.exe", Some("0x20")), Err("target_not_found"));
        // Not a fallback to the requested app's own window either.
        assert_eq!(selected("slack.exe", Some("0x10")), Err("target_not_found"));
        // A window nobody owns is not a reason to pick the first candidate.
        assert_eq!(selected("notepad.exe", Some("0xdead")), Err("target_not_found"));
        let err = select_entry(desktop(), &target("notepad.exe", Some("0x20"))).unwrap_err();
        assert_eq!(err.http_status, 404);
    }

    #[test]
    fn the_requested_app_with_its_own_window_resolves_to_it() {
        assert_eq!(
            selected("notepad.exe", Some("0x10")),
            Ok((10, "notepad.exe".to_string()))
        );
        // The named window wins over enumeration order among the app's windows.
        assert_eq!(
            selected("slack.exe", Some("0x31")),
            Ok((31, "slack.exe".to_string()))
        );
        // No window named: the first candidate in enumeration order, as before.
        assert_eq!(selected("slack.exe", None), Ok((30, "slack.exe".to_string())));
    }

    #[test]
    fn partial_names_resolve_to_nothing() {
        for partial in [
            "pass", "1pass", "password", "1password.ex", "sla", "slac", "lack", "ack.exe", "s",
            "note", ".exe", "exe", "",
        ] {
            assert_eq!(
                selected(partial, None),
                Err("target_not_found"),
                "{partial:?} must not resolve to any app"
            );
        }
    }

    #[test]
    fn every_spelling_of_an_id_resolves_to_the_same_app() {
        for spelling in [
            "slack",
            "slack.exe",
            "Slack.EXE",
            "  SLACK  ",
            "C:\\Program Files\\Slack\\slack.exe",
            "C:/Program Files/Slack/Slack.exe",
            "/opt/slack/slack",
        ] {
            assert_eq!(
                selected(spelling, None),
                Ok((30, "slack.exe".to_string())),
                "{spelling:?} must resolve to slack.exe"
            );
        }
    }

    #[test]
    fn a_longer_name_that_ends_with_the_request_is_a_different_app() {
        // `notslack.exe` is not `slack`, in either direction.
        assert_eq!(
            selected("notslack", None),
            Ok((40, "notslack.exe".to_string()))
        );
        assert!(!app_matches_request(
            &app("notslack.exe", "notslack.exe", 1, &[]),
            "slack"
        ));
        assert!(!app_matches_request(
            &app("slack.exe", "slack.exe", 1, &[]),
            "notslack.exe"
        ));
        assert!(!app_matches_request(
            &app("slackware", "slackware", 1, &[]),
            "slack"
        ));
    }

    #[test]
    fn a_display_name_matches_only_when_equal() {
        let editor = app("com.example.editor", "Sample Editor", 1, &["win-1"]);
        assert!(app_matches_request(&editor, "Sample Editor"));
        assert!(app_matches_request(&editor, "  sample editor "));
        assert!(app_matches_request(&editor, "COM.EXAMPLE.EDITOR"));
        for partial in ["Sample", "Editor", "sample edit", "ample Editor", "example", ""] {
            assert!(
                !app_matches_request(&editor, partial),
                "{partial:?} must not match by substring"
            );
        }
    }

    #[test]
    fn select_app_is_the_same_selection_over_a_plain_list() {
        let apps: Vec<AppInfo> = desktop().into_iter().map(|(_, info)| info).collect();
        let found = select_app(apps.clone(), &target("SLACK", Some("0x31"))).unwrap();
        assert_eq!(found.windows[0].window_id, "0x31");
        assert_eq!(
            select_app(apps.clone(), &target("notepad.exe", Some("0x20")))
                .unwrap_err()
                .code,
            "target_not_found"
        );
        assert_eq!(
            select_app(apps, &target("pass", None)).unwrap_err().code,
            "target_not_found"
        );
    }

    #[test]
    fn acting_resolution_refuses_denied_and_unidentified_apps() {
        // Selection alone finds them (they are still listed)...
        assert_eq!(
            selected("1password.exe", None),
            Ok((20, "1password.exe".to_string()))
        );
        assert_eq!(selected("pid:500", None), Ok((50, "pid:500".to_string())));

        // ...but a backend that is about to act is refused.
        let denied = resolve_target(desktop(), &target("1password.exe", None)).unwrap_err();
        assert_eq!((denied.http_status, denied.code), (403, "hard_denied_surface"));

        let opaque = resolve_target(desktop(), &target("pid:500", Some("0x50"))).unwrap_err();
        assert_eq!((opaque.http_status, opaque.code), (403, "policy_denied"));
        assert!(
            opaque.message.contains("could not be identified"),
            "unexpected reason: {}",
            opaque.message
        );

        // A denied app reached through its display name, under an id no list names.
        let renamed = vec![(7u32, app("vault-helper", "KeePassXC", 700, &["0x70"]))];
        let by_name = resolve_target(renamed, &target("KeePassXC", None));
        // The request itself is refused earlier by the daemon; here the point is
        // that the resolved NAME is checked as well as the resolved id.
        assert_eq!(by_name.unwrap_err().code, "hard_denied_surface");

        // Positive control: an ordinary app resolves and keeps its handle.
        let (handle, info) = resolve_target(desktop(), &target("Notepad", None)).unwrap();
        assert_eq!((handle, info.app_id.as_str()), (10, "notepad.exe"));
    }

    fn accessible(name: &str, pid: Option<u32>) -> AccessibleApp {
        AccessibleApp {
            name: name.to_string(),
            pid,
        }
    }

    #[test]
    fn accessibility_binding_prefers_the_resolved_process() {
        let bus = [
            accessible("Firefox", Some(900)),
            accessible("1Password", Some(200)),
            accessible("Text Editor", Some(100)),
        ];
        // Same pid wins even though the accessible name looks nothing like the id.
        let notepad = app("notepad.exe", "notepad.exe", 100, &["0x10"]);
        assert_eq!(AccessibleBinding::for_resolved_app(&notepad).select(&bus), Some(2));

        // Name equality is the fallback when no connection shares the pid.
        let firefox = app("firefox", "Firefox", 4242, &["0x99"]);
        assert_eq!(AccessibleBinding::for_resolved_app(&firefox).select(&bus), Some(0));
    }

    #[test]
    fn accessibility_binding_never_matches_by_substring() {
        let bus = [
            accessible("1Password", Some(200)),
            accessible("Slack", Some(300)),
            accessible("", Some(301)),
        ];
        // The old lookup matched `name.contains(needle) || needle.contains(name)`.
        for (app_id, name) in [
            ("pass", "pass"),
            ("word", "word"),
            ("sla", "sla"),
            ("my-1password-notes", "My 1Password Notes"),
            ("slack-helper", "Slack Helper"),
            ("notepad.exe", "notepad.exe"),
        ] {
            let resolved = app(app_id, name, 77, &["0x1"]);
            assert_eq!(
                AccessibleBinding::for_resolved_app(&resolved).select(&bus),
                None,
                "{app_id:?} must not bind to another application's tree"
            );
        }
        // An empty accessible name never binds to anything.
        let nameless = app("ghost", "", 78, &["0x2"]);
        assert_eq!(AccessibleBinding::for_resolved_app(&nameless).select(&bus), None);
    }

    #[test]
    fn accessibility_binding_falls_back_to_exact_name_in_any_spelling() {
        let bus = [accessible("Slack", Some(9001)), accessible("KeePassXC", None)];
        // Windows-style id against a bare accessible name, different pids.
        let slack = app("slack.exe", "slack.exe", 300, &["0x30"]);
        assert_eq!(AccessibleBinding::for_resolved_app(&slack).select(&bus), Some(0));
        // No pid published for the window: name only.
        let mut no_pid = app("slack", "Slack", 0, &["0x30"]);
        no_pid.pid = None;
        assert_eq!(AccessibleBinding::for_resolved_app(&no_pid).select(&bus), Some(0));
        // A pid of zero is "unknown", not a process to match.
        let zero = [accessible("Other", Some(0)), accessible("Slack", Some(5))];
        let zero_pid = app("slack", "Slack", 0, &["0x30"]);
        assert_eq!(AccessibleBinding::for_resolved_app(&zero_pid).select(&zero), Some(1));
    }

    #[test]
    fn a_request_binding_matches_only_the_requested_name() {
        let bus = [accessible("1Password", Some(200)), accessible("Firefox", Some(900))];
        assert_eq!(
            AccessibleBinding::for_request(&target("firefox", None)).select(&bus),
            Some(1)
        );
        assert_eq!(
            AccessibleBinding::for_request(&target("/usr/bin/Firefox", None)).select(&bus),
            Some(1)
        );
        for partial in ["fire", "fox", "pass", "1pass", "firefox-esr"] {
            assert_eq!(
                AccessibleBinding::for_request(&target(partial, None)).select(&bus),
                None,
                "{partial:?} must not bind"
            );
        }
    }
}
