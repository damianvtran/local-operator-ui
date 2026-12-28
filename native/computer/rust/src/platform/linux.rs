//! Linux native Computer Use & Voice Copilot backend (`#[cfg(target_os = "linux")]`).
//!
//! Targets Linux Mint / Cinnamon (X11 first) with honest Wayland XDG Desktop Portal support:
//! - X11 (`x11rb` pure Rust, zero GTK/WebKit/ALSA C-dev dependencies):
//!   - EWMH `_NET_CLIENT_LIST`, `_NET_ACTIVE_WINDOW`, `_NET_WM_NAME`, `_NET_WM_PID`, `WM_CLASS`,
//!     `_NET_WM_STATE` / `WM_STATE` (minimized) and map state (onscreen); windows grouped per app
//!   - `XTest` pointer/keyboard/drag/scroll synthesis from the active keyboard mapping
//!     (keysym -> keycode + column, holding Shift_L / AltGr for that column)
//!   - In-process X11 CLIPBOARD owner for `paste_text` (no xclip/xsel needed)
//!   - Launch through installed `.desktop` entries (parsed `Exec`, no shell; `gio launch` fallback)
//!   - Input focus guard before every XTest action (resolved window must be active + viewable)
//!   - Physical interruption from pointer movement AND `QueryKeymap` key presses
//!   - Single-frame window-scoped `GetImage` capture with immediate release (Tier 1)
//!   - `RandR` monitor enumeration
//!   - `XGrabKey` configurable global hotkey (`Ctrl+Space` default; never claims `Alt+Space`)
//!   - Floating dark top-center X11 pill (`352×40`, `#191B20`) and `#0D0E11` direct-only answer box
//! - AT-SPI2 over D-Bus via direct `zbus` proxies (`org.a11y.Bus` -> `org.a11y.atspi.Accessible` /
//!   `Component` / `Action` / `EditableText`) — zero `atspi` crate version conflict.
//! - Wayland via `ashpd` XDG Desktop Portal (`Screenshot`, `RemoteDesktop`, `GlobalShortcuts`):
//!   strictly refuses to silently fall back to un-scoped full-screen capture, returning honest
//!   `capability_unsupported` whenever target window scoping or portal consent cannot be guaranteed!

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use x11rb::connection::Connection;
use x11rb::protocol::randr::ConnectionExt as RandrExt;
use x11rb::protocol::xproto::{
    AtomEnum, ClientMessageEvent, ConnectionExt, CreateGCAux, CreateWindowAux, EventMask,
    GrabMode, ImageFormat, InputFocus, MapState, ModMask, PropMode, Rectangle as XRect,
    SelectionNotifyEvent, SelectionRequestEvent, WindowClass, SELECTION_NOTIFY_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as XTestExt;
use x11rb::protocol::Event as X11Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as X11WrapperExt;

use crate::backend::{
    encode_rgba_png_base64, scale_rgba, AxObservationRaw, BackendError, CapturedFrame,
    ComputerBackend, PermissionGuideOutcome, ResolvedAction, StatusSnapshot,
};
use crate::diff::RawAxNode;
use crate::geometry::FrameGeometry;
use crate::platform::capabilities::x11_capabilities;
use crate::platform::desktop_entry::{
    find_desktop_entry, load_desktop_entries, xdg_application_dirs, DesktopEntry,
};
use crate::platform::keymap::{
    keymap_new_presses, route_text, HeldModifier, KeyStroke, Keymap, TextRoute,
    KEYSYM_ISO_LEVEL3_SHIFT, KEYSYM_MODE_SWITCH, KEYSYM_SHIFT_L,
};
use crate::platform::resolve::{resolve_target, AccessibleApp, AccessibleBinding};
use crate::platform::x11_windows::{
    group_windows, window_handle, window_visibility, wm_state_is_iconic, X11WindowRecord,
};
use crate::platform::{char_to_keysym, parse_shortcut_chord};
use crate::policy::{is_secure_field, validate_launch_app_id};
use crate::protocol::{AppInfo, DisplayInfo, PermissionState, PermissionsSnapshot, Rect, Target};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionKind {
    X11,
    Wayland,
    Headless,
}

fn detect_session_kind() -> SessionKind {
    let xdg = std::env::var("XDG_SESSION_TYPE")
        .unwrap_or_default()
        .to_ascii_lowercase();
    if xdg == "wayland" || (xdg.is_empty() && std::env::var_os("WAYLAND_DISPLAY").is_some() && std::env::var_os("DISPLAY").is_none()) {
        SessionKind::Wayland
    } else if std::env::var_os("DISPLAY").is_some() {
        SessionKind::X11
    } else {
        SessionKind::Headless
    }
}

struct X11HudRuntime {
    visible: bool,
    last_text: Option<String>,
    grabbed_hotkey: Option<(ModMask, u8)>,
}

/// Persistent lazily-initialized X11 connection owning the floating HUD windows
/// and root `XGrabKey` bindings so X11 does not destroy them when an RPC handler returns.
struct PersistentX11Hud {
    conn: Arc<RustConnection>,
    root: u32,
    pill_window: u32,
    answer_window: u32,
    runtime: Arc<Mutex<X11HudRuntime>>,
}

pub struct LinuxBackend {
    session: SessionKind,
    hud: Mutex<Option<Arc<PersistentX11Hud>>>,
    shortcut_callback: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    listening: AtomicBool,
    last_pointer_pos: Mutex<Option<(i16, i16)>>,
    last_synthetic_pos: Mutex<Option<(i16, i16)>>,
    physical_interrupted: AtomicBool,
    /// Previous `QueryKeymap` sample; `None` until the first sample after a lease.
    last_keymap: Mutex<Option<[u8; 32]>>,
    /// In-process X11 CLIPBOARD owner (started on first paste).
    clipboard: Mutex<Option<Arc<X11Clipboard>>>,
    /// Installed `.desktop` entries, cached briefly so `/apps` is not a filesystem scan.
    installed_apps: Mutex<Option<(Instant, Vec<DesktopEntry>)>>,
    /// Short-TTL cache of `org.a11y.Status.IsEnabled` so a `/status` poll does
    /// not open a fresh session-bus connection every time.
    atspi_status: Mutex<Option<(Instant, Option<bool>)>>,
}

/// How long a `/status` poll may reuse the accessibility-bus state.
const ATSPI_STATUS_TTL: Duration = Duration::from_secs(15);

impl LinuxBackend {
    pub fn new() -> Self {
        Self {
            session: detect_session_kind(),
            hud: Mutex::new(None),
            shortcut_callback: Arc::new(Mutex::new(None)),
            listening: AtomicBool::new(false),
            last_pointer_pos: Mutex::new(None),
            last_synthetic_pos: Mutex::new(None),
            physical_interrupted: AtomicBool::new(false),
            last_keymap: Mutex::new(None),
            clipboard: Mutex::new(None),
            installed_apps: Mutex::new(None),
            atspi_status: Mutex::new(None),
        }
    }

    /// `org.a11y.Status.IsEnabled` for `/status`: cached for [`ATSPI_STATUS_TTL`]
    /// so polling the status does not open a new D-Bus session connection every
    /// time. `permissions_guide` reads it fresh instead.
    fn cached_atspi_status_is_enabled(&self) -> Option<bool> {
        if let Ok(slot) = self.atspi_status.lock() {
            if let Some((at, value)) = *slot {
                if at.elapsed() < ATSPI_STATUS_TTL {
                    return value;
                }
            }
        }
        let value = atspi_status_is_enabled();
        if let Ok(mut slot) = self.atspi_status.lock() {
            *slot = Some((Instant::now(), value));
        }
        value
    }

    fn ensure_persistent_hud(&self) -> Result<Arc<PersistentX11Hud>, BackendError> {
        let mut slot = self.hud.lock().unwrap();
        if let Some(ref existing) = *slot {
            return Ok(Arc::clone(existing));
        }
        let (conn, screen_num) = self.connect_x11()?;
        let conn = Arc::new(conn);
        let screen = &conn.setup().roots[screen_num];
        let root = screen.root;
        let width = 352u16.min(screen.width_in_pixels.saturating_sub(24).max(160));
        let pill_h = 40u16;
        let answer_h = 64u16;
        let x = ((screen.width_in_pixels.saturating_sub(width)) / 2) as i16;
        let y = 8i16;

        let pill = conn
            .generate_id()
            .map_err(|e| BackendError::internal(format!("X11 generate_id failed: {e}")))?;
        let answer = conn
            .generate_id()
            .map_err(|e| BackendError::internal(format!("X11 generate_id failed: {e}")))?;

        // Override-redirect borderless floating pill (#191B20) and answer card (#0D0E11).
        let pill_aux = CreateWindowAux::new()
            .background_pixel(0x0019_1B20)
            .border_pixel(0x0033_353A)
            .override_redirect(1)
            .event_mask(EventMask::EXPOSURE);
        conn.create_window(
            screen.root_depth,
            pill,
            root,
            x,
            y,
            width,
            pill_h,
            1,
            WindowClass::INPUT_OUTPUT,
            screen.root_visual,
            &pill_aux,
        )
        .map_err(|e| BackendError::internal(format!("X11 create pill failed: {e}")))?;

        let ans_aux = CreateWindowAux::new()
            .background_pixel(0x000D_0E11)
            .border_pixel(0x0033_353A)
            .override_redirect(1)
            .event_mask(EventMask::EXPOSURE);
        conn.create_window(
            screen.root_depth,
            answer,
            root,
            x,
            y + pill_h as i16 + 8,
            width,
            answer_h,
            1,
            WindowClass::INPUT_OUTPUT,
            screen.root_visual,
            &ans_aux,
        )
        .map_err(|e| BackendError::internal(format!("X11 create answer box failed: {e}")))?;

        let _ = conn.flush();

        let runtime = Arc::new(Mutex::new(X11HudRuntime {
            visible: false,
            last_text: None,
            grabbed_hotkey: None,
        }));

        // Background event loop keeps the X11 connection live, repaints on Expose,
        // and forwards grabbed XGrabKey KeyPress events to the shortcut callback.
        let ev_conn = Arc::clone(&conn);
        let ev_runtime = Arc::clone(&runtime);
        let ev_cb = Arc::clone(&self.shortcut_callback);
        let _ = thread::Builder::new()
            .name("lo-computer-x11-hud".to_string())
            .spawn(move || loop {
                match ev_conn.poll_for_event() {
                    Ok(Some(X11Event::KeyPress(kp))) => {
                        let matched = ev_runtime
                            .lock()
                            .ok()
                            .and_then(|rt| rt.grabbed_hotkey)
                            .map(|(_, kc)| kc == kp.detail)
                            .unwrap_or(false);
                        if matched {
                            let _ = ev_conn.map_window(pill);
                            let _ = ev_conn.flush();
                            if let Ok(mut rt) = ev_runtime.lock() {
                                rt.visible = true;
                            }
                            if let Some(cb) = ev_cb.lock().ok().and_then(|g| g.clone()) {
                                cb();
                            }
                        }
                    }
                    Ok(Some(X11Event::Expose(exp))) => {
                        if exp.window == answer {
                            let text_opt = ev_runtime
                                .lock()
                                .ok()
                                .and_then(|rt| rt.last_text.clone());
                            if let Some(text) = text_opt {
                                draw_x11_answer_text(&ev_conn, answer, &text);
                            }
                        }
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => thread::sleep(Duration::from_millis(20)),
                    Err(_) => break,
                }
            });

        let handle = Arc::new(PersistentX11Hud {
            conn,
            root,
            pill_window: pill,
            answer_window: answer,
            runtime,
        });
        *slot = Some(Arc::clone(&handle));
        Ok(handle)
    }

    fn connect_x11(&self) -> Result<(RustConnection, usize), BackendError> {
        if self.session == SessionKind::Wayland {
            return Err(BackendError::unsupported(
                "Wayland session detected: X11 direct window observation/input is unavailable; use XDG Desktop Portal session with explicit target-scoping consent",
            ));
        }
        RustConnection::connect(None).map_err(|e| {
            BackendError::unsupported(format!("X11 display connection unavailable: {e}"))
        })
    }

    fn x11_atoms(conn: &RustConnection) -> Result<HashMap<&'static str, u32>, BackendError> {
        let names = [
            "_NET_CLIENT_LIST",
            "_NET_ACTIVE_WINDOW",
            "_NET_WM_NAME",
            "_NET_WM_PID",
            "_NET_WM_WINDOW_TYPE",
            "_NET_WM_WINDOW_TYPE_DOCK",
            "_NET_WM_STATE",
            "_NET_WM_STATE_ABOVE",
            "_NET_WM_STATE_HIDDEN",
            "_NET_WM_STATE_SKIP_TASKBAR",
            "_NET_WM_STATE_SKIP_PAGER",
            "_NET_WORKAREA",
            "WM_STATE",
            "UTF8_STRING",
            "CLIPBOARD",
            "TARGETS",
            "text/plain;charset=utf-8",
            "text/plain",
        ];
        let mut cookies = Vec::with_capacity(names.len());
        for &name in &names {
            let cookie = conn
                .intern_atom(false, name.as_bytes())
                .map_err(|e| BackendError::internal(format!("X11 intern_atom error: {e}")))?;
            cookies.push((name, cookie));
        }
        let mut map = HashMap::new();
        for (name, cookie) in cookies {
            let reply = cookie
                .reply()
                .map_err(|e| BackendError::internal(format!("X11 atom reply error: {e}")))?;
            map.insert(name, reply.atom);
        }
        Ok(map)
    }

    fn x11_window_list(
        &self,
        conn: &RustConnection,
        screen_num: usize,
    ) -> Result<(Vec<(u32, AppInfo)>, Option<u32>), BackendError> {
        let root = conn.setup().roots[screen_num].root;
        let atoms = Self::x11_atoms(conn)?;

        let active_win = conn
            .get_property(false, root, atoms["_NET_ACTIVE_WINDOW"], AtomEnum::WINDOW, 0, 1)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|r| r.value32().and_then(|mut it| it.next()));

        let client_wins: Vec<u32> = conn
            .get_property(false, root, atoms["_NET_CLIENT_LIST"], AtomEnum::WINDOW, 0, 1024)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|r| r.value32().map(|it| it.collect()))
            .unwrap_or_default();

        let mut records = Vec::with_capacity(client_wins.len());
        for win in client_wins {
            let title = x11_window_title(conn, win, atoms["_NET_WM_NAME"], atoms["UTF8_STRING"]);
            let wm_class = x11_wm_class(conn, win);
            let pid = conn
                .get_property(false, win, atoms["_NET_WM_PID"], AtomEnum::CARDINAL, 0, 1)
                .ok()
                .and_then(|c| c.reply().ok())
                .and_then(|r| r.value32().and_then(|mut it| it.next()));

            let app_id = if !wm_class.is_empty() {
                wm_class.to_ascii_lowercase()
            } else if let Some(p) = pid {
                format!("pid:{p}")
            } else {
                format!("x11:0x{win:x}")
            };

            let bounds = x11_window_rect(conn, screen_num, win);
            let display_title = if title.is_empty() {
                wm_class.clone()
            } else {
                title
            };
            let (minimized, onscreen) = x11_window_state(conn, win, &atoms);
            records.push(X11WindowRecord {
                window: win,
                app_id,
                app_name: if wm_class.is_empty() {
                    display_title.clone()
                } else {
                    wm_class
                },
                pid,
                title: display_title,
                bounds,
                focused: active_win == Some(win),
                minimized,
                onscreen,
            });
        }

        // One AppInfo per application: an app with several windows used to be
        // reported as several apps, each with one window.
        Ok((group_windows(&records), active_win))
    }

    /// Bind `target` to one X11 client window.
    ///
    /// Every decision (which app matches, that a `window_id` must belong to
    /// that app, and the hard policy on the app that was matched) is made by
    /// the shared selector in `platform::resolve`. It is platform-independent
    /// so it is compiled and unit-tested on hosts that cannot build this file;
    /// this function only supplies the window list. Do not add matching logic
    /// here.
    fn resolve_x11_target(
        &self,
        conn: &RustConnection,
        screen_num: usize,
        target: &Target,
    ) -> Result<(u32, AppInfo), BackendError> {
        let (wins, _) = self.x11_window_list(conn, screen_num)?;
        let (_, info) = resolve_target(wins, target)?;
        // `resolve_target` already verified the requested `window_id` belongs to
        // this app; the grouped AppInfo now names every window of the app, so the
        // handle is the requested window or the app's active/first window.
        let win = window_handle(&info, target.window_id.as_deref()).ok_or_else(|| {
            BackendError::not_found(
                "target_not_found",
                format!(
                    "no window {:?} in resolved app {:?}",
                    target.window_id, target.app_id
                ),
            )
        })?;
        Ok((win, info))
    }

    fn record_synthetic_pointer(&self, x: i64, y: i64) {
        let pt = (x.clamp(i16::MIN as i64, i16::MAX as i64) as i16, y.clamp(i16::MIN as i64, i16::MAX as i64) as i16);
        *self.last_synthetic_pos.lock().unwrap() = Some(pt);
        *self.last_pointer_pos.lock().unwrap() = Some(pt);
    }

    /// Installed `.desktop` entries across the XDG application directories,
    /// cached for a minute: `/apps` is called on every list and the entry
    /// files only change when software is installed or removed.
    fn installed_desktop_entries(&self) -> Vec<DesktopEntry> {
        if let Ok(slot) = self.installed_apps.lock() {
            if let Some((at, ref entries)) = *slot {
                if at.elapsed() < Duration::from_secs(60) {
                    return entries.clone();
                }
            }
        }
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/"));
        let data_home = std::env::var("XDG_DATA_HOME").ok();
        let data_dirs = std::env::var("XDG_DATA_DIRS").ok();
        let dirs = xdg_application_dirs(
            &home,
            data_home.as_deref(),
            data_dirs.as_deref(),
        );
        let entries = load_desktop_entries(&dirs);
        if let Ok(mut slot) = self.installed_apps.lock() {
            *slot = Some((Instant::now(), entries.clone()));
        }
        entries
    }

    /// Merge running apps with installed-but-not-running `.desktop` entries,
    /// matching Windows backend shape: running apps first with their windows,
    /// then installed apps (empty `windows`, no pid) that are not already there.
    /// A running app is already represented when its id, name or any window's
    /// app matches the entry's desktop id, StartupWMClass or display name, so
    /// an app is never listed twice under two spellings.
    fn with_installed_apps(&self, running: Vec<AppInfo>) -> Vec<AppInfo> {
        let entries = self.installed_desktop_entries();
        let mut apps = running;
        let mut present_ids: HashSet<String> = apps
            .iter()
            .map(|app| app.app_id.to_lowercase())
            .collect();
        let mut present_names: HashSet<String> = apps
            .iter()
            .map(|app| app.name.to_lowercase())
            .collect();
        for entry in entries {
            if entry.no_display {
                continue;
            }
            let id = entry.desktop_id.to_lowercase();
            let name = entry.name.to_lowercase();
            let wm_class = entry
                .startup_wm_class
                .as_deref()
                .map(str::to_lowercase);
            let already_running = present_ids.contains(&id)
                || present_names.contains(&name)
                || wm_class
                    .as_ref()
                    .map(|class| present_ids.contains(class))
                    .unwrap_or(false);
            if already_running {
                continue;
            }
            present_ids.insert(id);
            present_names.insert(name);
            apps.push(AppInfo {
                app_id: entry.desktop_id,
                name: entry.name,
                pid: None,
                frontmost: false,
                windows: Vec::new(),
            });
        }
        apps
    }

    /// Ask the window manager to activate (and, when minimized, deiconify) one
    /// window: the EWMH `_NET_ACTIVE_WINDOW` client message a taskbar click
    /// sends, plus a direct `SetInputFocus` for a session without a WM.
    fn activate_window(&self, conn: &RustConnection, screen_num: usize, win: u32) {
        let root = conn.setup().roots[screen_num].root;
        if let Ok(atoms) = Self::x11_atoms(conn) {
            // A minimized window is unmapped or flagged hidden; mapping it back
            // is what a taskbar restore does. A merely unfocused window is not
            // mapped here: `_NET_ACTIVE_WINDOW` below is the raise+focus request.
            let (minimized, _) = x11_window_state(conn, win, &atoms);
            if minimized {
                let _ = conn.map_window(win);
            }
            let ev = ClientMessageEvent::new(
                32,
                win,
                atoms["_NET_ACTIVE_WINDOW"],
                [2, 0, 0, 0, 0],
            );
            let _ = conn.send_event(
                false,
                root,
                EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
                ev,
            );
        }
        let _ = conn.set_input_focus(InputFocus::POINTER_ROOT, win, x11rb::CURRENT_TIME);
        let _ = conn.flush();
    }

    /// Wait up to `timeout` for `win` to be active and viewable.
    fn await_window_focus(
        &self,
        conn: &RustConnection,
        screen_num: usize,
        win: u32,
        timeout: Duration,
    ) -> bool {
        let root = conn.setup().roots[screen_num].root;
        let Ok(atoms) = Self::x11_atoms(conn) else {
            return false;
        };
        let deadline = Instant::now() + timeout;
        loop {
            if x11_window_is_active(conn, root, &atoms, win) && x11_window_is_viewable(conn, win) {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Input focus guard: XTEST input is delivered to whatever window the
    /// desktop has focused, NOT to the window the target named. Before any
    /// synthesized input this verifies the resolved window is the active,
    /// viewable window; if not it asks the window manager to activate (and
    /// deiconify) it and re-checks once, returning a `needs_focus` conflict
    /// rather than typing into a different application.
    fn ensure_input_focus(
        &self,
        conn: &RustConnection,
        screen_num: usize,
        target: &Target,
        win: u32,
    ) -> Result<(), BackendError> {
        let root = conn.setup().roots[screen_num].root;
        let atoms = Self::x11_atoms(conn)?;
        if x11_window_is_active(conn, root, &atoms, win) && x11_window_is_viewable(conn, win) {
            return Ok(());
        }
        // `_NET_ACTIVE_WINDOW` (source 2: pager) is also what deiconifies a
        // minimized window in EWMH window managers such as Cinnamon's Muffin.
        self.activate_window(conn, screen_num, win);
        if self.await_window_focus(conn, screen_num, win, Duration::from_millis(300)) {
            return Ok(());
        }
        Err(BackendError::conflict(
            "needs_focus",
            format!(
                "refusing to inject input: window 0x{win:x} for target {:?} is not the active viewable window (focus is elsewhere); focus it first",
                target.app_id
            ),
            true,
        ))
    }

    /// Put `text` on the X11 CLIPBOARD: the in-process owner first, external
    /// `xclip`/`xsel` as fallback. `Ok(true)` when one of them took it.
    fn set_clipboard_text(&self, text: &str) -> Result<bool, BackendError> {
        let mut slot = match self.clipboard.lock() {
            Ok(slot) => slot,
            Err(_) => return Ok(write_clipboard_with_external_tool(text)),
        };
        if slot.is_none() {
            match X11Clipboard::start() {
                Ok(clipboard) => *slot = Some(clipboard),
                Err(_) => {
                    drop(slot);
                    return Ok(write_clipboard_with_external_tool(text));
                }
            }
        }
        let clipboard = slot.as_ref().cloned();
        drop(slot);
        if let Some(clipboard) = clipboard {
            match clipboard.set_text(text) {
                Ok(()) => return Ok(true),
                Err(_) => {
                    // The owner connection died: drop it so the next paste retries.
                    if let Ok(mut slot) = self.clipboard.lock() {
                        *slot = None;
                    }
                    return Ok(write_clipboard_with_external_tool(text));
                }
            }
        }
        Ok(write_clipboard_with_external_tool(text))
    }

    /// Overwrite the X11 CLIPBOARD with `text` and emit the paste chord into
    /// the resolved target. The in-process owner serves the text; xclip/xsel
    /// are only a fallback.
    fn paste_text_action(
        &self,
        target: &Target,
        text: &str,
        keys: &[String],
    ) -> Result<Value, BackendError> {
        if !self.set_clipboard_text(text)? {
            return Err(BackendError::unsupported(
                "X11 clipboard is unavailable: neither the in-process CLIPBOARD owner nor xclip/xsel could take the selection",
            ));
        }
        // Let the owner thread publish the selection before the paste chord
        // makes the target request it.
        thread::sleep(Duration::from_millis(20));
        self.execute_action(
            target,
            &ResolvedAction::Key {
                keys: keys.to_vec(),
            },
        )
    }
}

fn x11_window_title(conn: &RustConnection, win: u32, net_wm_name: u32, utf8: u32) -> String {
    if let Ok(cookie) = conn.get_property(false, win, net_wm_name, utf8, 0, 256) {
        if let Ok(reply) = cookie.reply() {
            if !reply.value.is_empty() {
                return String::from_utf8_lossy(&reply.value).trim().to_string();
            }
        }
    }
    if let Ok(cookie) = conn.get_property(false, win, AtomEnum::WM_NAME, AtomEnum::STRING, 0, 256) {
        if let Ok(reply) = cookie.reply() {
            if !reply.value.is_empty() {
                return String::from_utf8_lossy(&reply.value).trim().to_string();
            }
        }
    }
    String::new()
}

fn x11_wm_class(conn: &RustConnection, win: u32) -> String {
    if let Ok(cookie) = conn.get_property(false, win, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 128) {
        if let Ok(reply) = cookie.reply() {
            let parts: Vec<&[u8]> = reply.value.split(|&b| b == 0).filter(|p| !p.is_empty()).collect();
            if let Some(last) = parts.last() {
                return String::from_utf8_lossy(last).to_string();
            }
        }
    }
    String::new()
}

fn x11_window_rect(conn: &RustConnection, screen_num: usize, win: u32) -> Option<Rect> {
    let root = conn.setup().roots[screen_num].root;
    let geom = conn.get_geometry(win).ok()?.reply().ok()?;
    let translated = conn.translate_coordinates(win, root, 0, 0).ok()?.reply().ok()?;
    Some(Rect {
        x: translated.dst_x as f64,
        y: translated.dst_y as f64,
        width: geom.width as f64,
        height: geom.height as f64,
    })
}

/// True when `win` is the EWMH active window (`_NET_ACTIVE_WINDOW`).
fn x11_window_is_active(
    conn: &RustConnection,
    root: u32,
    atoms: &HashMap<&'static str, u32>,
    win: u32,
) -> bool {
    conn.get_property(false, root, atoms["_NET_ACTIVE_WINDOW"], AtomEnum::WINDOW, 0, 1)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .and_then(|reply| reply.value32().and_then(|mut values| values.next()))
        == Some(win)
}

/// True when `win` is mapped and its map state is Viewable.
fn x11_window_is_viewable(conn: &RustConnection, win: u32) -> bool {
    conn.get_window_attributes(win)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .map(|attributes| attributes.map_state == MapState::VIEWABLE)
        .unwrap_or(false)
}

/// `(minimized, onscreen)` for one client window, from its X11 map state plus
/// the two iconification signals a window manager publishes: EWMH
/// `_NET_WM_STATE_HIDDEN` and the ICCCM `WM_STATE` property.
fn x11_window_state(
    conn: &RustConnection,
    win: u32,
    atoms: &HashMap<&'static str, u32>,
) -> (bool, bool) {
    let viewable = conn
        .get_window_attributes(win)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .map(|attributes| attributes.map_state == MapState::VIEWABLE)
        .unwrap_or(false);
    let hidden = conn
        .get_property(false, win, atoms["_NET_WM_STATE"], AtomEnum::ATOM, 0, 64)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .and_then(|reply| {
            reply
                .value32()
                .map(|mut values| values.any(|atom| atom == atoms["_NET_WM_STATE_HIDDEN"]))
        })
        .unwrap_or(false);
    let iconic = conn
        .get_property(false, win, atoms["WM_STATE"], AtomEnum::ANY, 0, 2)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .and_then(|reply| reply.value32().and_then(|mut values| values.next()))
        .map(|first| wm_state_is_iconic(Some(first)))
        .unwrap_or(false);
    window_visibility(viewable, hidden, iconic)
}

fn x11_displays(conn: &RustConnection, screen_num: usize) -> Vec<DisplayInfo> {
    let screen = &conn.setup().roots[screen_num];
    let root = screen.root;
    let mut displays = Vec::new();
    if let Ok(cookie) = conn.randr_get_monitors(root, true) {
        if let Ok(reply) = cookie.reply() {
            for (idx, mon) in reply.monitors.iter().enumerate() {
                displays.push(DisplayInfo {
                    display_id: format!("randr-{idx}"),
                    bounds: Rect {
                        x: mon.x as f64,
                        y: mon.y as f64,
                        width: mon.width as f64,
                        height: mon.height as f64,
                    },
                    native_width: mon.width as i64,
                    native_height: mon.height as i64,
                    scale_x: 1.0,
                    scale_y: 1.0,
                });
            }
        }
    }
    if displays.is_empty() {
        displays.push(DisplayInfo {
            display_id: format!("x11-screen-{screen_num}"),
            bounds: Rect {
                x: 0.0,
                y: 0.0,
                width: screen.width_in_pixels as f64,
                height: screen.height_in_pixels as f64,
            },
            native_width: screen.width_in_pixels as i64,
            native_height: screen.height_in_pixels as i64,
            scale_x: 1.0,
            scale_y: 1.0,
        });
    }
    displays
}

fn canonical_key_to_keysym(key: &str) -> Result<u32, BackendError> {
    let k = key.to_ascii_lowercase();
    let sym = match k.as_str() {
        "meta" => xkeysym::key::Super_L,
        "ctrl" => xkeysym::key::Control_L,
        "alt" => xkeysym::key::Alt_L,
        "shift" => xkeysym::key::Shift_L,
        "enter" => xkeysym::key::Return,
        "esc" => xkeysym::key::Escape,
        "tab" => xkeysym::key::Tab,
        "space" => xkeysym::key::space,
        "backspace" => xkeysym::key::BackSpace,
        "delete" => xkeysym::key::Delete,
        "up" => xkeysym::key::Up,
        "down" => xkeysym::key::Down,
        "left" => xkeysym::key::Left,
        "right" => xkeysym::key::Right,
        "home" => xkeysym::key::Home,
        "end" => xkeysym::key::End,
        "pageup" => xkeysym::key::Page_Up,
        "pagedown" => xkeysym::key::Page_Down,
        other => {
            if let Some(rest) = other.strip_prefix('f') {
                if let Ok(n) = rest.parse::<u32>() {
                    if (1..=24).contains(&n) {
                        return Ok(xkeysym::key::F1 + (n - 1));
                    }
                }
            }
            if other.len() == 1 {
                let ch = other.chars().next().unwrap();
                let ks = char_to_keysym(ch);
                if ks != 0 {
                    return Ok(ks);
                }
            }
            return Err(BackendError::bad_request(
                "invalid_key",
                format!("unsupported X11 keysym for {key:?}"),
            ));
        }
    };
    Ok(sym)
}

/// Read the active core keyboard mapping once (one round-trip).
fn read_keymap(conn: &RustConnection) -> Result<Keymap, BackendError> {
    let min_kc = conn.setup().min_keycode;
    let max_kc = conn.setup().max_keycode;
    let count = max_kc.saturating_sub(min_kc).saturating_add(1);
    let mapping = conn
        .get_keyboard_mapping(min_kc, count)
        .map_err(|e| BackendError::internal(format!("get_keyboard_mapping failed: {e}")))?
        .reply()
        .map_err(|e| BackendError::internal(format!("get_keyboard_mapping reply failed: {e}")))?;
    Ok(Keymap::new(
        min_kc,
        mapping.keysyms_per_keycode as usize,
        mapping.keysyms,
    ))
}

/// Keycode of a keysym at its lowest mapping column, for chord modifiers and
/// keys that are always plain (`Shift_L`, `Control_L`, letters of a chord).
/// Takes the keymap already read for the action: one `GetKeyboardMapping` per
/// action, not one per key.
fn keysym_to_keycode(keymap: &Keymap, keysym: u32) -> Result<u8, BackendError> {
    keymap.plan(keysym).map(|stroke| stroke.keycode).ok_or_else(|| {
        BackendError::bad_request(
            "unmapped_key",
            format!("keysym 0x{keysym:x} is not mapped in active X11 keymap"),
        )
    })
}

fn button_number(button: &str) -> u8 {
    match button {
        "middle" => 2,
        "right" => 3,
        _ => 1,
    }
}

/// Direct `zbus` AT-SPI2 D-Bus traversal (avoids `atspi` crate conflicts).
///
/// `binding` says which application's tree may be returned: the app the window
/// resolution chose (or, in a session without a window list, the requested id).
/// An empty result means no accessible application could be attributed to it.
fn observe_atspi2_tree(
    binding: &AccessibleBinding,
    max_depth: usize,
) -> Result<Vec<RawAxNode>, BackendError> {
    let rt = tokio::runtime::Handle::try_current()
        .map_err(|_| BackendError::internal("no active Tokio runtime for AT-SPI2 D-Bus query"))?;

    let binding_clone = binding.clone();
    tokio::task::block_in_place(|| {
        rt.block_on(async move { query_atspi2_async(&binding_clone, max_depth).await })
    })
}

async fn query_atspi2_async(
    binding: &AccessibleBinding,
    max_depth: usize,
) -> Result<Vec<RawAxNode>, BackendError> {
    let session = zbus::Connection::session()
        .await
        .map_err(|e| BackendError::unsupported(format!("D-Bus session bus unavailable: {e}")))?;

    let a11y_addr: String = session
        .call_method(
            Some("org.a11y.Bus"),
            "/org/a11y/bus",
            Some("org.a11y.Bus"),
            "GetAddress",
            &(),
        )
        .await
        .map_err(|e| BackendError::unsupported(format!("AT-SPI2 bus unavailable: {e}")))?
        .body()
        .deserialize()
        .map_err(|e| BackendError::internal(format!("AT-SPI2 address decode error: {e}")))?;

    let a11y_conn = zbus::connection::Builder::address(a11y_addr.as_str())
        .map_err(|e| BackendError::internal(format!("invalid AT-SPI2 address: {e}")))?
        .build()
        .await
        .map_err(|e| BackendError::unsupported(format!("AT-SPI2 connect failed: {e}")))?;

    // Fetch desktop root children (applications registered on AT-SPI2).
    let apps: Vec<(String, zbus::zvariant::OwnedObjectPath)> = a11y_conn
        .call_method(
            Some("org.a11y.atspi.Registry"),
            "/org/a11y/atspi/accessible/root",
            Some("org.a11y.atspi.Accessible"),
            "GetChildren",
            &(),
        )
        .await
        .map_err(|e| BackendError::internal(format!("AT-SPI2 root GetChildren failed: {e}")))?
        .body()
        .deserialize()
        .unwrap_or_default();

    // Read each registered application's accessible name and the process id of
    // the bus connection that owns it, then let the shared, platform-independent
    // binding decide which one (if any) is the resolved app: same process first,
    // exact name otherwise, never a substring. Do not add matching logic here.
    let mut accessibles = Vec::with_capacity(apps.len());
    for (bus_name, obj_path) in &apps {
        let name = read_atspi_prop_string(&a11y_conn, bus_name, obj_path.as_str(), "Name")
            .await
            .unwrap_or_default();
        let pid = read_atspi_connection_pid(&a11y_conn, bus_name).await;
        accessibles.push(AccessibleApp { name, pid });
    }

    let Some(index) = binding.select(&accessibles) else {
        return Ok(Vec::new());
    };
    let (app_bus, app_path) = (apps[index].0.clone(), apps[index].1.to_string());

    let mut nodes = Vec::new();
    let mut stack: Vec<(String, String, Option<String>, i64, usize)> =
        vec![(app_bus, app_path, None, 0, 0)];

    while let Some((bus, path, parent_key, index, depth)) = stack.pop() {
        if nodes.len() >= 256 {
            break;
        }
        let name = read_atspi_prop_string(&a11y_conn, &bus, &path, "Name")
            .await
            .unwrap_or_default();
        let role = a11y_conn
            .call_method(
                Some(bus.as_str()),
                path.as_str(),
                Some("org.a11y.atspi.Accessible"),
                "GetRoleName",
                &(),
            )
            .await
            .ok()
            .and_then(|m| m.body().deserialize::<String>().ok())
            .unwrap_or_else(|| "unknown".to_string());

        let redacted = is_secure_field(&role, &name, false);
        let stable_key = format!("{bus}:{path}");

        nodes.push(RawAxNode {
            stable_key: stable_key.clone(),
            parent_stable_key: parent_key,
            index,
            role,
            name,
            value: None,
            enabled: true,
            focused: false,
            bounds: None,
            actions: if redacted {
                vec![]
            } else {
                vec!["press".to_string(), "focus".to_string()]
            },
            redacted,
        });

        if depth < max_depth {
            let children: Vec<(String, zbus::zvariant::OwnedObjectPath)> = a11y_conn
                .call_method(
                    Some(bus.as_str()),
                    path.as_str(),
                    Some("org.a11y.atspi.Accessible"),
                    "GetChildren",
                    &(),
                )
                .await
                .ok()
                .and_then(|m| m.body().deserialize().ok())
                .unwrap_or_default();

            for (idx, (cbus, cpath)) in children.into_iter().take(64).enumerate().rev() {
                stack.push((
                    cbus,
                    cpath.to_string(),
                    Some(stable_key.clone()),
                    idx as i64,
                    depth + 1,
                ));
            }
        }
    }

    Ok(nodes)
}

async fn read_atspi_prop_string(
    conn: &zbus::Connection,
    bus: &str,
    path: &str,
    prop: &str,
) -> Option<String> {
    let val: zbus::zvariant::OwnedValue = conn
        .call_method(
            Some(bus),
            path,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &("org.a11y.atspi.Accessible", prop),
        )
        .await
        .ok()?
        .body()
        .deserialize()
        .ok()?;
    String::try_from(val).ok()
}

/// Unix process id of the accessibility-bus connection `bus`, asked of the bus
/// daemon itself (so it is the kernel's answer, not something the application
/// reports about itself). `None` when the bus cannot say.
async fn read_atspi_connection_pid(conn: &zbus::Connection, bus: &str) -> Option<u32> {
    conn.call_method(
        Some("org.freedesktop.DBus"),
        "/org/freedesktop/DBus",
        Some("org.freedesktop.DBus"),
        "GetConnectionUnixProcessID",
        &(bus,),
    )
    .await
    .ok()
    .and_then(|msg| msg.body().deserialize::<u32>().ok())
}

/// Check Wayland XDG Desktop Portal availability over D-Bus without opening silent full-screen captures.
fn check_wayland_portal_available() -> bool {
    let Ok(rt) = tokio::runtime::Handle::try_current() else {
        return false;
    };
    tokio::task::block_in_place(|| {
        rt.block_on(async {
            let Ok(conn) = zbus::Connection::session().await else {
                return false;
            };
            conn.call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                "NameHasOwner",
                &("org.freedesktop.portal.Desktop",),
            )
            .await
            .ok()
            .and_then(|msg| msg.body().deserialize::<bool>().ok())
            .unwrap_or(false)
        })
    })
}

fn draw_x11_answer_text(conn: &RustConnection, answer: u32, text: &str) {
    let Ok(gc) = conn.generate_id() else {
        return;
    };
    let gc_aux = CreateGCAux::new()
        .foreground(0x00FF_FFFF)
        .background(0x000D_0E11);
    let _ = conn.create_gc(gc, answer, &gc_aux);
    let _ = conn.clear_area(false, answer, 0, 0, 0, 0);
    let _ = conn.poly_fill_rectangle(
        answer,
        gc,
        &[XRect {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        }],
    );
    let ascii: Vec<u8> = text
        .chars()
        .take(120)
        .map(|c| if c.is_ascii() { c as u8 } else { b'?' })
        .collect();
    let _ = conn.image_text8(answer, gc, 16, 28, &ascii);
    let _ = conn.free_gc(gc);
    let _ = conn.flush();
}

/// Atoms the in-process CLIPBOARD owner serves.
///
/// No `TIMESTAMP` target: answering it would need the real server time the
/// selection was taken at, and a requestor that gets a fabricated time is
/// worse off than one that gets `None` and asks for `UTF8_STRING` directly.
#[derive(Debug, Clone, Copy)]
struct ClipboardAtoms {
    clipboard: u32,
    targets: u32,
    utf8_string: u32,
    text_plain_utf8: u32,
    text_plain: u32,
}

struct ClipboardRuntime {
    text: Option<String>,
}

/// In-process X11 CLIPBOARD owner.
///
/// WHY: `paste_text` used to shell out to `xclip`/`xsel`, and a default Linux
/// Mint install has neither, so paste was `capability_unsupported`. This owns
/// the CLIPBOARD selection from its own connection and answers
/// `SelectionRequest`s on the thread that reads that connection, so text lands
/// on the clipboard with no external tool. `xclip`/`xsel` remain a fallback.
/// Like a clipboard manager it keeps serving the last text it owns until
/// another client takes the selection (the text is the explicit overwrite the
/// caller asked for).
struct X11Clipboard {
    conn: Arc<RustConnection>,
    window: u32,
    atoms: ClipboardAtoms,
    runtime: Arc<Mutex<ClipboardRuntime>>,
}

impl X11Clipboard {
    fn start() -> Result<Arc<Self>, BackendError> {
        let (conn, screen_num) = RustConnection::connect(None).map_err(|e| {
            BackendError::unsupported(format!("X11 clipboard connection unavailable: {e}"))
        })?;
        let conn = Arc::new(conn);
        let screen = &conn.setup().roots[screen_num];
        let atoms_map = LinuxBackend::x11_atoms(&conn)?;
        let atoms = ClipboardAtoms {
            clipboard: atoms_map["CLIPBOARD"],
            targets: atoms_map["TARGETS"],
            utf8_string: atoms_map["UTF8_STRING"],
            text_plain_utf8: atoms_map["text/plain;charset=utf-8"],
            text_plain: atoms_map["text/plain"],
        };
        let window = conn
            .generate_id()
            .map_err(|e| BackendError::internal(format!("X11 generate_id failed: {e}")))?;
        // A hidden 1x1 override-redirect window: it only exists to own the selection.
        let aux = CreateWindowAux::new()
            .background_pixel(0)
            .override_redirect(1)
            .event_mask(EventMask::PROPERTY_CHANGE);
        conn.create_window(
            screen.root_depth,
            window,
            screen.root,
            -10,
            -10,
            1,
            1,
            0,
            WindowClass::INPUT_OUTPUT,
            screen.root_visual,
            &aux,
        )
        .map_err(|e| BackendError::internal(format!("X11 clipboard window failed: {e}")))?;
        let _ = conn.flush();

        let runtime = Arc::new(Mutex::new(ClipboardRuntime { text: None }));
        let ev_conn = Arc::clone(&conn);
        let ev_runtime = Arc::clone(&runtime);
        thread::Builder::new()
            .name("lo-computer-x11-clipboard".to_string())
            .spawn(move || loop {
                match ev_conn.wait_for_event() {
                    Ok(X11Event::SelectionRequest(request)) => {
                        serve_selection_request(&ev_conn, &atoms, &ev_runtime, request);
                    }
                    Ok(X11Event::SelectionClear(clear)) if clear.selection == atoms.clipboard => {
                        // Another client took the selection: we no longer serve
                        // the old text (there is no clipboard manager in this
                        // process, unlike xclip's `-loops`).
                        if let Ok(mut rt) = ev_runtime.lock() {
                            rt.text = None;
                        }
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            })
            .map_err(|e| {
                BackendError::internal(format!("failed to start X11 clipboard thread: {e}"))
            })?;

        Ok(Arc::new(Self {
            conn,
            window,
            atoms,
            runtime,
        }))
    }

    /// Become the CLIPBOARD owner serving `text`, replacing any previous owner
    /// exactly as `xclip -selection clipboard` would.
    fn set_text(&self, text: &str) -> Result<(), BackendError> {
        if let Ok(mut rt) = self.runtime.lock() {
            rt.text = Some(text.to_string());
        }
        self.conn
            .set_selection_owner(self.window, self.atoms.clipboard, x11rb::CURRENT_TIME)
            .map_err(|e| BackendError::internal(format!("set_selection_owner failed: {e}")))?
            .check()
            .map_err(|e| BackendError::internal(format!("set_selection_owner rejected: {e}")))?;
        self.conn
            .flush()
            .map_err(|e| BackendError::internal(format!("clipboard flush failed: {e}")))?;
        Ok(())
    }
}

/// Answer one `SelectionRequest`: write the requested property on the
/// requestor's window and send it `SelectionNotify` (property None when the
/// target is not one we serve, so the client can try another).
fn serve_selection_request(
    conn: &RustConnection,
    atoms: &ClipboardAtoms,
    runtime: &Mutex<ClipboardRuntime>,
    request: SelectionRequestEvent,
) {
    // ICCCM: a requestor too old to pass a property leaves it None and expects
    // the data in a property named after the target.
    let property = if request.property == 0 {
        request.target
    } else {
        request.property
    };
    let text = runtime.lock().ok().and_then(|rt| rt.text.clone());
    let served = match text {
        Some(ref text) if request.selection == atoms.clipboard => {
            if request.target == atoms.targets {
                let targets = [
                    atoms.targets,
                    atoms.utf8_string,
                    atoms.text_plain_utf8,
                    atoms.text_plain,
                ];
                conn.change_property32(
                    PropMode::REPLACE,
                    request.requestor,
                    property,
                    AtomEnum::ATOM,
                    &targets,
                )
                .is_ok()
            } else if request.target == atoms.utf8_string
                || request.target == atoms.text_plain_utf8
                || request.target == atoms.text_plain
            {
                conn.change_property8(
                    PropMode::REPLACE,
                    request.requestor,
                    property,
                    request.target,
                    text.as_bytes(),
                )
                .is_ok()
            } else {
                false
            }
        }
        _ => false,
    };
    let notify = SelectionNotifyEvent {
        response_type: SELECTION_NOTIFY_EVENT,
        sequence: 0,
        time: request.time,
        requestor: request.requestor,
        selection: request.selection,
        target: request.target,
        property: if served { property } else { 0 },
    };
    let _ = conn.send_event(false, request.requestor, EventMask::NO_EVENT, notify);
    let _ = conn.flush();
}

/// Fallback CLIPBOARD writers for when the in-process owner cannot take the
/// selection: `xclip` or `xsel`, whichever is installed.
fn write_clipboard_with_external_tool(text: &str) -> bool {
    for (bin, args) in [
        ("xclip", &["-selection", "clipboard"][..]),
        ("xsel", &["--clipboard", "--input"][..]),
    ] {
        if let Ok(mut child) = Command::new(bin)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                use std::io::Write;
                let _ = stdin.write_all(text.as_bytes());
            }
            if child.wait().map(|s| s.success()).unwrap_or(false) {
                return true;
            }
        }
    }
    false
}

/// Launch a `.desktop` entry without a shell: its parsed `Exec` argv spawned
/// directly, or GLib's launcher (`gio launch <file>`) when direct spawn cannot
/// start or the entry asks for a terminal.
fn spawn_desktop_entry(entry: &DesktopEntry) -> Result<(), BackendError> {
    let Some((program, args)) = entry.exec.split_first() else {
        return Err(BackendError::internal(format!(
            "desktop entry {:?} has no Exec command",
            entry.desktop_id
        )));
    };
    if entry.terminal {
        // A bare spawn of a terminal program would run invisibly: let GLib open
        // the entry the way the desktop menu does, else use the desktop's
        // terminal emulator.
        if gio_launch(&entry.file).is_ok() {
            return Ok(());
        }
        let spawned = Command::new("x-terminal-emulator")
            .arg("-e")
            .arg(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        return match spawned {
            Ok(child) => {
                reap_in_background(child);
                Ok(())
            }
            Err(e) => Err(BackendError::internal(format!(
                "failed to launch terminal desktop entry {:?}: {e}",
                entry.desktop_id
            ))),
        };
    }
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(directory) = &entry.path {
        command.current_dir(directory);
    }
    match command.spawn() {
        Ok(child) => {
            reap_in_background(child);
            Ok(())
        }
        Err(direct_error) => match gio_launch(&entry.file) {
            Ok(()) => Ok(()),
            Err(gio_error) => Err(BackendError::internal(format!(
                "failed to launch desktop entry {:?}: {direct_error}; gio launch fallback failed: {gio_error}",
                entry.desktop_id
            ))),
        },
    }
}

/// `gio launch <file>`: GLib's launcher expands the entry the way a menu click
/// would (field codes, terminal entries). argv only, never a shell. A launcher
/// still running after a short wait has handed off to the app (success); one
/// that already exited reports its own status.
fn gio_launch(file: &Path) -> Result<(), String> {
    let mut child = Command::new("gio")
        .arg("launch")
        .arg(file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("gio launch: {e}"))?;
    let deadline = Instant::now() + Duration::from_millis(300);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(format!("gio launch exited with {status}")),
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(20))
            }
            Ok(None) => {
                reap_in_background(child);
                return Ok(());
            }
            Err(e) => return Err(format!("gio launch wait failed: {e}")),
        }
    }
}

/// No installed `.desktop` entry matched: run the validated id itself as a
/// program name (argv, no shell). This used to be the only launch path.
fn spawn_executable_directly(program: &str) -> Result<(), BackendError> {
    let child = Command::new(program)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            BackendError::not_found(
                "launch_target_not_found",
                format!(
                    "no installed .desktop entry matched {program:?} and it is not executable: {e}"
                ),
            )
        })?;
    reap_in_background(child);
    Ok(())
}

/// Wait for a launched child on a detached thread so it never lingers as a zombie.
fn reap_in_background(mut child: Child) {
    let _ = thread::Builder::new()
        .name("lo-computer-launch-reaper".to_string())
        .spawn(move || {
            let _ = child.wait();
        });
}

/// Whether the desktop's accessibility bus is switched on: the `IsEnabled`
/// property of `org.a11y.Status` on `org.a11y.Bus`, which is what the desktop's
/// "Desktop Accessibility" toggle (Cinnamon or GNOME) sets and what AT-SPI2
/// consumers check. `None` when the session bus cannot answer.
fn atspi_status_is_enabled() -> Option<bool> {
    let rt = tokio::runtime::Handle::try_current().ok()?;
    tokio::task::block_in_place(|| {
        rt.block_on(async {
            let conn = zbus::Connection::session().await.ok()?;
            let value: zbus::zvariant::OwnedValue = conn
                .call_method(
                    Some("org.a11y.Bus"),
                    "/org/a11y/bus",
                    Some("org.freedesktop.DBus.Properties"),
                    "Get",
                    &("org.a11y.Status", "IsEnabled"),
                )
                .await
                .ok()?
                .body()
                .deserialize()
                .ok()?;
            bool::try_from(value).ok()
        })
    })
}

/// Default paste chord when `type` falls back to the clipboard for scalars no
/// keymap entry can press (e.g. emoji).
const DEFAULT_PASTE_KEYS: [&str; 2] = ["ctrl", "v"];

/// Modifier keycodes a `KeyStroke` needs held, resolved from the active
/// keymap: Shift_L for columns 1 and 3, the AltGr key (`ISO_Level3_Shift` or
/// `Mode_switch` on Mod5) for columns 2 and 3. A layout with no AltGr key
/// cannot reach columns 2/3 and says so instead of typing a different symbol.
fn modifier_keycodes(keymap: &Keymap, stroke: KeyStroke) -> Result<Vec<u8>, BackendError> {
    let mut codes = Vec::new();
    for modifier in stroke.held_modifiers() {
        let code = match modifier {
            HeldModifier::Shift => keymap.plain_keycode(&[KEYSYM_SHIFT_L]),
            HeldModifier::AltGr => {
                keymap.plain_keycode(&[KEYSYM_ISO_LEVEL3_SHIFT, KEYSYM_MODE_SWITCH])
            }
        };
        let code = code.ok_or_else(|| {
            BackendError::bad_request(
                "unmapped_key",
                format!(
                    "active X11 keymap has no {:?} modifier key for mapping column {}",
                    modifier, stroke.column
                ),
            )
        })?;
        codes.push(code);
    }
    Ok(codes)
}

/// Press and release one planned stroke: hold the column's modifiers, tap the
/// key, release the modifiers in reverse order.
fn xtest_stroke(
    conn: &RustConnection,
    root: u32,
    keymap: &Keymap,
    stroke: KeyStroke,
) -> Result<(), BackendError> {
    let modifiers = modifier_keycodes(keymap, stroke)?;
    for &kc in &modifiers {
        let _ = conn.xtest_fake_input(2, kc, 0, root, 0, 0, 0);
    }
    let _ = conn.xtest_fake_input(2, stroke.keycode, 0, root, 0, 0, 0);
    let _ = conn.xtest_fake_input(3, stroke.keycode, 0, root, 0, 0, 0);
    for &kc in modifiers.iter().rev() {
        let _ = conn.xtest_fake_input(3, kc, 0, root, 0, 0, 0);
    }
    Ok(())
}

impl ComputerBackend for LinuxBackend {
    fn status_snapshot(&self) -> StatusSnapshot {
        match self.session {
            SessionKind::X11 => {
                if let Ok((conn, screen_num)) = self.connect_x11() {
                    let (wins, _) = self
                        .x11_window_list(&conn, screen_num)
                        .unwrap_or_else(|_| (vec![], None));
                    let frontmost = wins
                        .iter()
                        .find(|(_, info)| info.frontmost)
                        .map(|(_, info)| info.app_id.clone());
                    let displays = x11_displays(&conn, screen_num);
                    // Accessibility on X11 is only real when the desktop's
                    // AT-SPI2 bus is switched on (Cinnamon/GNOME "Desktop
                    // Accessibility" toggle, org.a11y.Status.IsEnabled).
                    let accessibility = match self.cached_atspi_status_is_enabled() {
                        Some(true) => PermissionState::Granted,
                        Some(false) => PermissionState::NotDetermined,
                        None => PermissionState::Unknown,
                    };
                    return StatusSnapshot {
                        // Intentionally omit `"cursor"` on Linux: LinuxCursorOverlayController
                        // does not render a visual desktop overlay, so /status and /cursor/state
                        // report cursor overlay support honestly as false. `hud` and `voice`
                        // are placeholders in this backend and are not advertised either; see
                        // platform::capabilities for the handler behind every entry.
                        capabilities: x11_capabilities(),
                        permissions: PermissionsSnapshot {
                            accessibility,
                            screen_recording: PermissionState::Granted,
                            microphone: PermissionState::Unknown,
                            input: PermissionState::Granted,
                        },
                        frontmost_app_id: frontmost,
                        displays,
                    };
                }
            }
            SessionKind::Wayland => {
                let portal = check_wayland_portal_available();
                return StatusSnapshot {
                    capabilities: vec![
                        "ax".to_string(),
                        "ax_diff".to_string(),
                        "lease".to_string(),
                        "permissions_guide".to_string(),
                    ],
                    permissions: PermissionsSnapshot {
                        accessibility: PermissionState::Unknown,
                        screen_recording: if portal {
                            PermissionState::NotDetermined
                        } else {
                            PermissionState::Unsupported
                        },
                        microphone: PermissionState::Unknown,
                        input: PermissionState::Unsupported,
                    },
                    frontmost_app_id: None,
                    displays: vec![],
                };
            }
            SessionKind::Headless => {}
        }

        StatusSnapshot {
            capabilities: vec!["lease".to_string(), "permissions_guide".to_string()],
            permissions: PermissionsSnapshot {
                accessibility: PermissionState::Unsupported,
                screen_recording: PermissionState::Unsupported,
                microphone: PermissionState::Unsupported,
                input: PermissionState::Unsupported,
            },
            frontmost_app_id: None,
            displays: vec![],
        }
    }

    fn list_apps(&self) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let (conn, screen_num) = self.connect_x11()?;
        let (wins, _) = self.x11_window_list(&conn, screen_num)?;
        let focused = wins
            .iter()
            .find(|(_, i)| i.frontmost)
            .and_then(|(_, i)| i.windows.first().map(|w| w.window_id.clone()));
        // Same shape as the Windows backend: one AppInfo per application. On
        // X11 that is every running client window's app plus every installed
        // `.desktop` entry that is not already running, so a launch target can
        // be discovered before it is started.
        let running: Vec<AppInfo> = wins.into_iter().map(|(_, info)| info).collect();
        Ok((self.with_installed_apps(running), focused))
    }

    fn focus_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let (conn, screen_num) = self.connect_x11()?;
        let (win, _) = self.resolve_x11_target(&conn, screen_num, target)?;
        self.activate_window(&conn, screen_num, win);
        self.list_apps()
    }

    fn launch_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let validated = validate_launch_app_id(&target.app_id)
            .map_err(|d| BackendError::bad_request(d.code, d.reason))?;
        // Launch through the installed `.desktop` entry (desktop id, then
        // StartupWMClass, then display name), spawned without a shell. Only an
        // id with no entry at all falls back to running the validated id as a
        // program name.
        let entries = self.installed_desktop_entries();
        match find_desktop_entry(validated, &entries) {
            Some(entry) => spawn_desktop_entry(entry)?,
            None => spawn_executable_directly(validated)?,
        }
        self.list_apps()
    }

    fn observe_ax(
        &self,
        target: &Target,
        max_depth: Option<usize>,
    ) -> Result<AxObservationRaw, BackendError> {
        let depth = max_depth.unwrap_or(8).min(24);

        // Resolve the window FIRST. The accessibility tree is read over a
        // different channel (AT-SPI) than the window list (X11), and it used to
        // be looked up on its own by substring, so it could belong to another
        // application than the window that had been policy-checked. Binding the
        // lookup to the resolved app keeps both on the same application, and a
        // target that resolves to nothing (or to a refused app) is an error
        // here exactly as it is for capture and focus.
        let Ok((conn, screen_num)) = self.connect_x11() else {
            // No X11 window list in this session (Wayland/headless): the tree is
            // the only thing observable, and it binds by exact name only.
            let nodes =
                observe_atspi2_tree(&AccessibleBinding::for_request(target), depth).unwrap_or_default();
            if nodes.is_empty() {
                return Err(BackendError::not_found(
                    "target_not_found",
                    format!("no accessible application matched target {:?}", target.app_id),
                ));
            }
            return Ok(AxObservationRaw {
                nodes,
                window_title: None,
                window_bounds: None,
            });
        };

        let (win, info) = self.resolve_x11_target(&conn, screen_num, target)?;
        let mut nodes =
            observe_atspi2_tree(&AccessibleBinding::for_resolved_app(&info), depth).unwrap_or_default();
        let bounds = x11_window_rect(&conn, screen_num, win);
        if nodes.is_empty() {
            nodes.push(RawAxNode {
                stable_key: format!("x11:0x{win:x}"),
                parent_stable_key: None,
                index: 0,
                role: "window".to_string(),
                name: info.name.clone(),
                value: None,
                enabled: true,
                focused: info.frontmost,
                bounds: bounds.clone(),
                actions: vec!["focus".to_string(), "raise".to_string()],
                redacted: false,
            });
        }

        Ok(AxObservationRaw {
            nodes,
            window_title: Some(info.name),
            window_bounds: bounds,
        })
    }

    fn capture_window_screenshot(
        &self,
        target: &Target,
        scale: Option<f64>,
    ) -> Result<CapturedFrame, BackendError> {
        if self.session == SessionKind::Wayland {
            // Hard safety invariant: NEVER silently fall back to full-screen capture on Wayland
            // when single-window scoping/consent cannot be guaranteed by the portal!
            return Err(BackendError::unsupported(
                "Wayland XDG Desktop Portal Screenshot cannot guarantee non-interactive single-window scoping without full-screen fallback; refusing silent full-screen capture",
            ));
        }

        let (conn, screen_num) = self.connect_x11()?;
        let (win, info) = self.resolve_x11_target(&conn, screen_num, target)?;
        let rect = x11_window_rect(&conn, screen_num, win)
            .ok_or_else(|| BackendError::not_found("window_not_visible", "could not read X11 window geometry"))?;
        let width = rect.width.round() as u16;
        let height = rect.height.round() as u16;
        if width == 0 || height == 0 {
            return Err(BackendError::bad_request("invalid_bounds", "X11 window has zero dimensions"));
        }

        // Single-frame window-scoped GetImage (Tier 1: zero persistent capture stream).
        let img = conn
            .get_image(ImageFormat::Z_PIXMAP, win, 0, 0, width, height, u32::MAX)
            .map_err(|e| BackendError::internal(format!("X11 GetImage failed: {e}")))?
            .reply()
            .map_err(|e| BackendError::internal(format!("X11 GetImage reply failed: {e}")))?;

        let mut rgba = vec![0u8; (width as usize) * (height as usize) * 4];
        for (dst, src) in rgba.chunks_exact_mut(4).zip(img.data.chunks_exact(4)) {
            // Standard X11 24/32-bit TrueColor ZPixmap is BGRX in little-endian.
            dst[0] = src[2];
            dst[1] = src[1];
            dst[2] = src[0];
            dst[3] = 255;
        }

        let (mv_w, mv_h, final_rgba) = if let Some(s) = scale {
            scale_rgba(width as u32, height as u32, &rgba, s)
        } else {
            (width as u32, height as u32, rgba)
        };
        let png_base64 = encode_rgba_png_base64(mv_w, mv_h, &final_rgba)?;

        Ok(CapturedFrame {
            geometry: FrameGeometry::new(width as i64, height as i64, mv_w as i64, mv_h as i64),
            png_base64,
            window_bounds: Some(rect),
            window_title: Some(info.name),
        })
    }

    fn execute_action(
        &self,
        target: &Target,
        action: &ResolvedAction,
    ) -> Result<Value, BackendError> {
        if self.session == SessionKind::Wayland {
            return Err(BackendError::unsupported(
                "Wayland input injection requires an active XDG RemoteDesktop portal session granted by the compositor",
            ));
        }
        let (conn, screen_num) = self.connect_x11()?;
        let root = conn.setup().roots[screen_num].root;

        // Input focus guard: XTEST delivers keys and buttons to whatever window
        // the desktop focused, not to the window the target named. Every
        // input-synthesizing action first verifies the resolved window is the
        // active, viewable one (activating/deiconifying it once if not) and
        // refuses with `needs_focus` instead of typing blindly elsewhere.
        if matches!(
            action,
            ResolvedAction::Click { .. }
                | ResolvedAction::DoubleClick { .. }
                | ResolvedAction::Drag { .. }
                | ResolvedAction::Scroll { .. }
                | ResolvedAction::Type { .. }
                | ResolvedAction::Key { .. }
                | ResolvedAction::PasteText { .. }
        ) {
            let (win, _) = self.resolve_x11_target(&conn, screen_num, target)?;
            self.ensure_input_focus(&conn, screen_num, target, win)?;
        }

        match action {
            ResolvedAction::Click {
                native_x,
                native_y,
                button,
                modifiers,
            } => {
                let keymap = read_keymap(&conn)?;
                let mod_codes: Vec<u8> = modifiers
                    .iter()
                    .map(|m| canonical_key_to_keysym(m).and_then(|ks| keysym_to_keycode(&keymap, ks)))
                    .collect::<Result<_, _>>()?;
                let btn = button_number(button);
                for &kc in &mod_codes {
                    let _ = conn.xtest_fake_input(2, kc, 0, root, 0, 0, 0);
                }
                let _ = conn.xtest_fake_input(6, 0, 0, root, *native_x as i16, *native_y as i16, 0);
                let _ = conn.xtest_fake_input(4, btn, 0, root, 0, 0, 0);
                let _ = conn.xtest_fake_input(5, btn, 0, root, 0, 0, 0);
                for &kc in mod_codes.iter().rev() {
                    let _ = conn.xtest_fake_input(3, kc, 0, root, 0, 0, 0);
                }
                let _ = conn.flush();
                self.record_synthetic_pointer(*native_x, *native_y);
                Ok(json!({ "native_x": native_x, "native_y": native_y }))
            }
            ResolvedAction::DoubleClick {
                native_x,
                native_y,
                button,
                modifiers,
            } => {
                let single = ResolvedAction::Click {
                    native_x: *native_x,
                    native_y: *native_y,
                    button: button.clone(),
                    modifiers: modifiers.clone(),
                };
                self.execute_action(target, &single)?;
                thread::sleep(Duration::from_millis(40));
                self.execute_action(target, &single)?;
                Ok(json!({ "native_x": native_x, "native_y": native_y, "clicks": 2 }))
            }
            ResolvedAction::Drag {
                start_x,
                start_y,
                end_x,
                end_y,
                button,
                duration_ms,
                ..
            } => {
                let btn = button_number(button);
                let _ = conn.xtest_fake_input(6, 0, 0, root, *start_x as i16, *start_y as i16, 0);
                let _ = conn.xtest_fake_input(4, btn, 0, root, 0, 0, 0);
                let _ = conn.flush();
                let steps = ((*duration_ms) / 16).clamp(4, 60);
                let step_sleep = Duration::from_millis((*duration_ms / steps).max(5));
                for step in 1..=steps {
                    let t = step as f64 / steps as f64;
                    let ix = (*start_x as f64 + (*end_x - *start_x) as f64 * t).round() as i64;
                    let iy = (*start_y as f64 + (*end_y - *start_y) as f64 * t).round() as i64;
                    let _ = conn.xtest_fake_input(6, 0, 0, root, ix as i16, iy as i16, 0);
                    let _ = conn.flush();
                    self.record_synthetic_pointer(ix, iy);
                    thread::sleep(step_sleep);
                }
                let _ = conn.xtest_fake_input(5, btn, 0, root, 0, 0, 0);
                let _ = conn.flush();
                Ok(json!({ "start": [start_x, start_y], "end": [end_x, end_y] }))
            }
            ResolvedAction::Scroll {
                native_x,
                native_y,
                delta_x,
                delta_y,
                ..
            } => {
                let _ = conn.xtest_fake_input(6, 0, 0, root, *native_x as i16, *native_y as i16, 0);
                // X11 wheel buttons: 4=up, 5=down, 6=left, 7=right
                if *delta_y != 0 {
                    let btn = if *delta_y > 0 { 4 } else { 5 };
                    for _ in 0..delta_y.unsigned_abs().min(30) {
                        let _ = conn.xtest_fake_input(4, btn, 0, root, 0, 0, 0);
                        let _ = conn.xtest_fake_input(5, btn, 0, root, 0, 0, 0);
                    }
                }
                if *delta_x != 0 {
                    let btn = if *delta_x > 0 { 7 } else { 6 };
                    for _ in 0..delta_x.unsigned_abs().min(30) {
                        let _ = conn.xtest_fake_input(4, btn, 0, root, 0, 0, 0);
                        let _ = conn.xtest_fake_input(5, btn, 0, root, 0, 0, 0);
                    }
                }
                let _ = conn.flush();
                self.record_synthetic_pointer(*native_x, *native_y);
                Ok(json!({ "delta_x": delta_x, "delta_y": delta_y }))
            }
            ResolvedAction::Type { text } => {
                // Resolve every character against the active X11 keyboard
                // mapping: the (keycode, column) pair decides whether Shift or
                // AltGr is held (column 1/2/3) instead of guessing from ASCII
                // case, which typed "Hello!" as "Hello1". The keyboard path is
                // exact by construction, so it types shifted and AltGr text; the
                // clipboard is only for scalars XTest cannot press at all.
                let keymap = read_keymap(&conn)?;
                match route_text(&keymap, text) {
                    TextRoute::Keystrokes(strokes) => {
                        for stroke in &strokes {
                            xtest_stroke(&conn, root, &keymap, *stroke)?;
                        }
                        let _ = conn.flush();
                        Ok(json!({ "chars": text.chars().count() }))
                    }
                    TextRoute::Clipboard => {
                        // No keymap entry for at least one scalar (e.g. emoji):
                        // the clipboard is the only way to deliver it.
                        let keys: Vec<String> =
                            DEFAULT_PASTE_KEYS.iter().map(|key| key.to_string()).collect();
                        self.paste_text_action(target, text, &keys)?;
                        Ok(json!({ "chars": text.chars().count(), "via": "clipboard" }))
                    }
                }
            }
            ResolvedAction::Key { keys } => {
                let keymap = read_keymap(&conn)?;
                let codes: Vec<u8> = keys
                    .iter()
                    .map(|k| canonical_key_to_keysym(k).and_then(|ks| keysym_to_keycode(&keymap, ks)))
                    .collect::<Result<_, _>>()?;
                for &kc in &codes {
                    let _ = conn.xtest_fake_input(2, kc, 0, root, 0, 0, 0);
                }
                for &kc in codes.iter().rev() {
                    let _ = conn.xtest_fake_input(3, kc, 0, root, 0, 0, 0);
                }
                let _ = conn.flush();
                Ok(json!({ "keys": keys }))
            }
            ResolvedAction::PasteText { text, keys } => {
                // In-process X11 CLIPBOARD owner first (no xclip/xsel needed on a
                // default Mint install), external tools as fallback, then the
                // paste chord through the focus-guarded Key path.
                self.paste_text_action(target, text, keys)
            }
            ResolvedAction::Wait { duration_ms } => {
                thread::sleep(Duration::from_millis(*duration_ms));
                Ok(json!({ "waited_ms": duration_ms }))
            }
            ResolvedAction::AxAction {
                target: ax_target,
                ax_op,
                ..
            } => {
                if ax_op == "focus" || ax_op == "raise" {
                    let _ = self.focus_app(ax_target)?;
                    return Ok(json!({ "ax_op": ax_op }));
                }
                Err(BackendError::unsupported(format!(
                    "AT-SPI2 ax_op {ax_op:?} requires an active AT-SPI2 Action interface on the target control"
                )))
            }
            ResolvedAction::WaitUntil {
                target: wt_target,
                until,
                match_expr,
                timeout_ms,
            } => {
                let deadline = Instant::now() + Duration::from_millis(*timeout_ms);
                while Instant::now() < deadline {
                    if let Ok((_win, info)) = self.resolve_x11_target(&conn, screen_num, wt_target) {
                        if until == "window_title" {
                            if match_expr
                                .as_deref()
                                .map(|m| info.name.contains(m))
                                .unwrap_or(true)
                            {
                                return Ok(json!({ "matched": true, "title": info.name }));
                            }
                        } else if let Ok(obs) = self.observe_ax(wt_target, Some(6)) {
                            if until == "element_present" {
                                if let Some(ref m) = match_expr {
                                    if obs.nodes.iter().any(|n| n.name.contains(m.as_str())) {
                                        return Ok(json!({ "matched": true }));
                                    }
                                }
                            } else {
                                return Ok(json!({ "matched": true }));
                            }
                        }
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                Err(BackendError::conflict(
                    "wait_timeout",
                    format!("wait_until {until:?} timed out after {timeout_ms} ms"),
                    true,
                ))
            }
        }
    }

    fn permissions_guide(
        &self,
        permission: &str,
        open: bool,
    ) -> Result<PermissionGuideOutcome, BackendError> {
        let accessibility_enabled = if permission == "accessibility" {
            atspi_status_is_enabled()
        } else {
            None
        };
        let instructions = match (self.session, permission) {
            (SessionKind::Wayland, "screen_recording" | "input") => {
                "Wayland compositors require XDG Desktop Portal consent for ScreenCast/RemoteDesktop; on Linux Mint/Ubuntu X11 sessions, window-scoped capture and XTest input work immediately."
                    .to_string()
            }
            (_, "accessibility") => {
                let mut text = String::from(
                    "Enable Desktop Accessibility (AT-SPI2) in System Settings -> Accessibility -> Desktop Accessibility. \
                     Linux Mint/Cinnamon: gsettings set org.cinnamon.desktop.interface toolkit-accessibility true. \
                     GNOME/Ubuntu: gsettings set org.gnome.desktop.interface toolkit-accessibility true.",
                );
                match accessibility_enabled {
                    Some(false) => text.push_str(
                        " Accessibility is currently OFF (org.a11y.Status.IsEnabled is false): AT-SPI2 element trees are unavailable until it is enabled.",
                    ),
                    Some(true) => {}
                    None => text.push_str(
                        " The accessibility bus status could not be read (org.a11y.Bus unavailable on this session bus).",
                    ),
                }
                text
            }
            (_, "microphone") => {
                "Verify microphone input device permissions in System Settings -> Sound -> Input."
                    .to_string()
            }
            _ => "Review desktop privacy settings for Local Operator Computer.".to_string(),
        };
        let mut opened = false;
        if open {
            opened = Command::new("cinnamon-settings")
                .spawn()
                .or_else(|_| Command::new("gnome-control-center").spawn())
                .is_ok();
        }
        Ok(PermissionGuideOutcome {
            state: match self.session {
                SessionKind::X11 => {
                    if permission == "accessibility" && accessibility_enabled == Some(false) {
                        // The desktop's AT-SPI2 bus is switched off: the AX
                        // capabilities are only real once it is enabled.
                        PermissionState::NotDetermined
                    } else {
                        PermissionState::Granted
                    }
                }
                SessionKind::Wayland => PermissionState::NotDetermined,
                SessionKind::Headless => PermissionState::Unsupported,
            },
            opened,
            restart_required: false,
            instructions,
        })
    }

    fn hud_show(&self, _binding_id: &str) -> Result<bool, BackendError> {
        let hud = self.ensure_persistent_hud()?;
        let _ = hud.conn.map_window(hud.pill_window);
        let _ = hud.conn.flush();
        hud.runtime.lock().unwrap().visible = true;
        Ok(true)
    }

    fn hud_hide(&self, _binding_id: &str) -> Result<bool, BackendError> {
        let existing = self.hud.lock().unwrap().clone();
        if let Some(hud) = existing {
            let _ = hud.conn.unmap_window(hud.pill_window);
            let _ = hud.conn.unmap_window(hud.answer_window);
            let _ = hud.conn.flush();
            hud.runtime.lock().unwrap().visible = false;
        }
        Ok(false)
    }

    fn hud_display(
        &self,
        _binding_id: &str,
        _message_id: &str,
        text: &str,
    ) -> Result<bool, BackendError> {
        let hud = self.ensure_persistent_hud()?;
        let _ = hud.conn.map_window(hud.answer_window);
        draw_x11_answer_text(&hud.conn, hud.answer_window, text);
        hud.runtime.lock().unwrap().last_text = Some(text.to_string());
        Ok(true)
    }

    fn voice_toggle(
        &self,
        enabled: bool,
        binding_id: &str,
    ) -> Result<(bool, Option<String>), BackendError> {
        self.listening.store(enabled, Ordering::SeqCst);
        Ok((enabled, Some(binding_id.to_string())))
    }

    fn request_restart(&self, _reason: &str) -> Result<(), BackendError> {
        Ok(())
    }

    fn configure_shortcut(&self, shortcut: &str, enabled: bool) -> Result<bool, BackendError> {
        if self.session == SessionKind::Wayland {
            return Err(BackendError::unsupported(
                "Wayland compositors manage global shortcuts via XDG GlobalShortcuts portal; X11 XGrabKey is unavailable",
            ));
        }
        let hud = self.ensure_persistent_hud()?;
        let mut rt = hud.runtime.lock().unwrap();
        if let Some((old_mods, old_kc)) = rt.grabbed_hotkey.take() {
            let _ = hud.conn.ungrab_key(old_kc, hud.root, old_mods);
            let _ = hud.conn.flush();
        }
        if !enabled {
            return Ok(false);
        }
        let parsed = parse_shortcut_chord(shortcut)
            .map_err(|msg| BackendError::bad_request("invalid_shortcut", msg))?;
        let mut mods = ModMask::default();
        if parsed.ctrl {
            mods = mods | ModMask::CONTROL;
        }
        if parsed.alt {
            mods = mods | ModMask::M1;
        }
        if parsed.shift {
            mods = mods | ModMask::SHIFT;
        }
        if parsed.meta {
            mods = mods | ModMask::M4;
        }
        let ks = canonical_key_to_keysym(&parsed.key)?;
        let kc = keysym_to_keycode(&read_keymap(&hud.conn)?, ks)?;
        hud.conn
            .grab_key(true, hud.root, mods, kc, GrabMode::ASYNC, GrabMode::ASYNC)
            .map_err(|e| BackendError::conflict("shortcut_taken", format!("XGrabKey failed: {e}"), false))?
            .check()
            .map_err(|e| BackendError::conflict("shortcut_taken", format!("XGrabKey rejected: {e}"), false))?;
        let _ = hud.conn.flush();
        rt.grabbed_hotkey = Some((mods, kc));
        Ok(true)
    }

    fn set_shortcut_callback(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        *self.shortcut_callback.lock().unwrap() = Some(callback);
    }

    fn on_lease_acquired(&self) {
        *self.last_pointer_pos.lock().unwrap() = None;
        *self.last_synthetic_pos.lock().unwrap() = None;
        *self.last_keymap.lock().unwrap() = None;
        self.physical_interrupted.store(false, Ordering::SeqCst);
    }

    fn take_physical_interruption(&self) -> bool {
        if self.physical_interrupted.swap(false, Ordering::SeqCst) {
            return true;
        }
        let Ok((conn, screen_num)) = self.connect_x11() else {
            return false;
        };
        let root = conn.setup().roots[screen_num].root;
        // Pointer movement the lease did not synthesize: a human moved the mouse.
        if let Ok(Ok(ptr)) = conn.query_pointer(root).and_then(|c| Ok(c.reply())) {
            let cur = (ptr.root_x, ptr.root_y);
            let mut last = self.last_pointer_pos.lock().unwrap();
            let synthetic = *self.last_synthetic_pos.lock().unwrap();
            let moved = match (*last, synthetic) {
                (Some(prev), Some(syn)) => {
                    (cur.0 - prev.0).abs() > 4 && (cur.0 - syn.0).abs() > 4
                        || (cur.1 - prev.1).abs() > 4 && (cur.1 - syn.1).abs() > 4
                }
                _ => false,
            };
            *last = Some(cur);
            if moved {
                return true;
            }
        }
        // A key that went down between two QueryKeymap samples: a human took
        // the keyboard. The baseline is None right after a lease is acquired,
        // so the first sample only records the state and never fires.
        if let Ok(Ok(reply)) = conn.query_keymap().and_then(|c| Ok(c.reply())) {
            let mut last = self.last_keymap.lock().unwrap();
            let pressed = last
                .as_ref()
                .map(|previous| keymap_new_presses(previous, &reply.keys))
                .unwrap_or(false);
            *last = Some(reply.keys);
            if pressed {
                return true;
            }
        }
        false
    }

    fn create_cursor_overlay_controller(
        &self,
    ) -> Arc<dyn crate::cursor::CursorOverlayController> {
        crate::cursor::create_default_cursor_controller()
    }
}

#[cfg(test)]
#[test]
fn no_background_dispatch_or_overlay_without_a_window_bound_provider() {
    // Keep this independent of a real X server or portal, even on a developer desktop.
    let mut backend = LinuxBackend::new();
    backend.session = SessionKind::Headless;
    assert!(!backend.supports_background_ax());
    assert!(!backend.create_cursor_overlay_controller().supports_visual_overlay());
    let caps = backend.status_snapshot().capabilities;
    assert!(!caps.iter().any(|c| c == "cursor" || c == "background_ax"));
    let target = Target { app_id: "test".into(), window_id: Some("1".into()) };
    let action = ResolvedAction::AxAction {
        target: target.clone(),
        node_ref: "e1".into(),
        stable_key: None,
        ax_op: "press".into(),
        value: None,
    };
    let err = backend
        .execute_background_action(
            &target,
            1,
            &action,
            Box::new(|_| panic!("Linux attempted semantic dispatch")),
        )
        .unwrap_err();
    assert_eq!(err.code, "capability_unsupported");
}
