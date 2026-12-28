//! X11 window-state mapping and per-application window grouping.
//!
//! WHY THIS LIVES HERE AND NOT IN `linux.rs`: the X11 window list used to make
//! every X window its own application with one window and constant
//! `minimized: false` / `onscreen: true`, so an app with several windows was
//! several apps, the target selector always hit the first window, and a
//! minimized or hidden window looked exactly like a visible one. The mapping
//! rules are pure data transformations, so they are compiled and unit-tested
//! on every host, like `resolve.rs`.

use std::collections::HashMap;

use crate::protocol::{AppInfo, Rect, WindowInfo};

/// One X11 client window as read from the server, before grouping.
#[derive(Debug, Clone, PartialEq)]
pub struct X11WindowRecord {
    /// X11 window id (`_NET_CLIENT_LIST` entry).
    pub window: u32,
    /// Lowercased `WM_CLASS` (or a `pid:`/`x11:` fallback), as reported in `AppInfo::app_id`.
    pub app_id: String,
    /// Display name of the owning application (`WM_CLASS` class, or the title when absent).
    pub app_name: String,
    pub pid: Option<u32>,
    pub title: String,
    pub bounds: Option<Rect>,
    /// This window is the active window (`_NET_ACTIVE_WINDOW`).
    pub focused: bool,
    /// Minimized: `_NET_WM_STATE_HIDDEN` or `WM_STATE == IconicState`.
    pub minimized: bool,
    /// Viewable map state and not minimized.
    pub onscreen: bool,
}

/// Map raw X11 window state to the protocol's `(minimized, onscreen)` pair.
///
/// - `map_state_viewable`: `GetWindowAttributes.map_state == IsViewable`.
/// - `hidden_state`: `_NET_WM_STATE` contains `_NET_WM_STATE_HIDDEN`.
/// - `wm_state_iconic`: the ICCCM `WM_STATE` property is `IconicState` (3).
///
/// `minimized` is either iconification signal. `onscreen` needs the window to
/// be viewable AND not minimized: a window on another workspace (or shaded) is
/// unmapped by the window manager, so it is not onscreen either.
pub fn window_visibility(
    map_state_viewable: bool,
    hidden_state: bool,
    wm_state_iconic: bool,
) -> (bool, bool) {
    let minimized = hidden_state || wm_state_iconic;
    (minimized, map_state_viewable && !minimized)
}

/// `WM_STATE` property value meaning "iconified" (ICCCM `IconicState`).
pub const WM_STATE_ICONIC: u32 = 3;

/// The `WM_STATE` value is the first 32-bit item of the property.
pub fn wm_state_is_iconic(first_item: Option<u32>) -> bool {
    first_item == Some(WM_STATE_ICONIC)
}

/// Group X11 windows into one `AppInfo` per application.
///
/// Groups keep their first appearance order in `_NET_CLIENT_LIST`, and within
/// a group the active window comes first so `windows[0]` (and the returned
/// handle) is the window the user is looking at; the rest keep client order.
/// The handle is the window id of `windows[0]`.
pub fn group_windows(records: &[X11WindowRecord]) -> Vec<(u32, AppInfo)> {
    let mut index_by_app: HashMap<&str, usize> = HashMap::new();
    let mut groups: Vec<Vec<&X11WindowRecord>> = Vec::new();
    for record in records {
        match index_by_app.get(record.app_id.as_str()) {
            Some(&index) => groups[index].push(record),
            None => {
                index_by_app.insert(record.app_id.as_str(), groups.len());
                groups.push(vec![record]);
            }
        }
    }

    groups
        .into_iter()
        .map(|mut windows| {
            windows.sort_by_key(|record| !record.focused);
            let first = windows[0];
            let app = AppInfo {
                app_id: first.app_id.clone(),
                name: first.app_name.clone(),
                pid: windows
                    .iter()
                    .find_map(|record| record.pid)
                    .or(first.pid),
                frontmost: windows.iter().any(|record| record.focused),
                windows: windows
                    .iter()
                    .map(|record| WindowInfo {
                        window_id: format!("0x{:x}", record.window),
                        title: record.title.clone(),
                        bounds: record.bounds.clone(),
                        focused: record.focused,
                        minimized: record.minimized,
                        onscreen: record.onscreen,
                    })
                    .collect(),
            };
            (first.window, app)
        })
        .collect()
}

/// The X11 window handle an `AppInfo` names: the requested `window_id`
/// (`0x…`) when the target named one, otherwise the app's first window.
pub fn window_handle(app: &AppInfo, requested_window_id: Option<&str>) -> Option<u32> {
    let window = match requested_window_id {
        Some(id) => app.windows.iter().find(|window| window.window_id == id)?,
        None => app.windows.first()?,
    };
    parse_window_id(&window.window_id)
}

/// Parse the protocol's `0x…` window id spelling back into an X11 window id.
pub fn parse_window_id(window_id: &str) -> Option<u32> {
    window_id
        .strip_prefix("0x")
        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(window: u32, app_id: &str, title: &str) -> X11WindowRecord {
        X11WindowRecord {
            window,
            app_id: app_id.to_string(),
            app_name: app_id.to_string(),
            pid: Some(1000 + window % 100),
            title: title.to_string(),
            bounds: Some(Rect {
                x: 0.0,
                y: 0.0,
                width: 800.0,
                height: 600.0,
            }),
            focused: false,
            minimized: false,
            onscreen: true,
        }
    }

    #[test]
    fn minimized_needs_either_iconification_signal_and_hides_the_window() {
        // Normal mapped window.
        assert_eq!(window_visibility(true, false, false), (false, true));
        // Iconified through _NET_WM_STATE_HIDDEN (the WM unmaps it).
        assert_eq!(window_visibility(false, true, false), (true, false));
        // Iconified through legacy WM_STATE even if the net state is missing.
        assert_eq!(window_visibility(false, false, true), (true, false));
        // A hidden-state window that is still mapped is minimized, never onscreen.
        assert_eq!(window_visibility(true, true, false), (true, false));
        // Unmapped on another workspace: neither minimized nor onscreen.
        assert_eq!(window_visibility(false, false, false), (false, false));
        assert!(wm_state_is_iconic(Some(WM_STATE_ICONIC)));
        assert!(!wm_state_is_iconic(Some(1)));
        assert!(!wm_state_is_iconic(None));
    }

    #[test]
    fn windows_of_one_app_share_one_app_info_with_the_active_window_first() {
        let mut second = record(0x41, "nemo", "Home");
        second.minimized = true;
        second.onscreen = false;
        let mut first = record(0x40, "nemo", "Desktop");
        first.focused = true;
        first.pid = Some(4242);
        second.pid = Some(4242);
        let other = record(0x50, "gedit", "notes.txt");

        let grouped = group_windows(&[second.clone(), first.clone(), other.clone()]);
        assert_eq!(grouped.len(), 2, "two apps, not three windows");
        let (handle, nemo) = &grouped[0];
        assert_eq!(*handle, 0x40, "handle is the active window");
        assert_eq!(nemo.app_id, "nemo");
        assert_eq!(nemo.pid, Some(4242));
        assert!(nemo.frontmost);
        assert_eq!(nemo.windows.len(), 2);
        assert_eq!(nemo.windows[0].window_id, "0x40");
        assert!(nemo.windows[0].focused);
        assert!(!nemo.windows[0].minimized);
        assert!(nemo.windows[0].onscreen);
        assert_eq!(nemo.windows[1].window_id, "0x41");
        assert!(nemo.windows[1].minimized);
        assert!(!nemo.windows[1].onscreen);
        let (other_handle, gedit) = &grouped[1];
        assert_eq!(*other_handle, 0x50);
        assert!(!gedit.frontmost);
        assert_eq!(gedit.windows.len(), 1);
    }

    #[test]
    fn app_group_order_follows_client_list_and_target_handle_selects_the_named_window() {
        let grouped = group_windows(&[
            record(0x10, "alpha", "a1"),
            record(0x20, "beta", "b1"),
            record(0x30, "alpha", "a2"),
        ]);
        let ids: Vec<&str> = grouped.iter().map(|(_, app)| app.app_id.as_str()).collect();
        assert_eq!(ids, vec!["alpha", "beta"]);
        let app = &grouped[0].1;
        assert_eq!(window_handle(app, None), Some(0x10));
        assert_eq!(window_handle(app, Some("0x30")), Some(0x30));
        // A window belonging to another app is not silently substituted.
        assert_eq!(window_handle(app, Some("0x20")), None);
        assert_eq!(window_handle(app, Some("nonsense")), None);
        assert_eq!(parse_window_id("0x1a2b"), Some(0x1a2b));
        assert_eq!(parse_window_id("1a2b"), None);
    }

    #[test]
    fn pid_is_taken_from_whichever_window_reported_one() {
        let mut a = record(0x60, "app", "one");
        a.pid = None;
        let mut b = record(0x61, "app", "two");
        b.pid = Some(777);
        let grouped = group_windows(&[a, b]);
        assert_eq!(grouped[0].1.pid, Some(777));
    }
}
