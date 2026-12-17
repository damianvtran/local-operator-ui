//! Linux native Computer Use & Voice Copilot backend (`#[cfg(target_os = "linux")]`).
//!
//! Targets Linux Mint / Cinnamon (X11 first) with honest Wayland XDG Desktop Portal support:
//! - X11 (`x11rb` pure Rust, zero GTK/WebKit/ALSA C-dev dependencies):
//!   - EWMH `_NET_CLIENT_LIST`, `_NET_ACTIVE_WINDOW`, `_NET_WM_NAME`, `_NET_WM_PID`, `WM_CLASS`
//!   - `XTest` pointer/keyboard/drag/scroll synthesis (`xkeysym` canonical key mapping)
//!   - Single-frame window-scoped `GetImage` capture with immediate release (Tier 1)
//!   - `RandR` monitor enumeration
//!   - `XGrabKey` configurable global hotkey (`Ctrl+Space` default; never claims `Alt+Space`)
//!   - Floating dark top-center X11 pill (`352×40`, `#191B20`) and `#0D0E11` direct-only answer box
//! - AT-SPI2 over D-Bus via direct `zbus` proxies (`org.a11y.Bus` -> `org.a11y.atspi.Accessible` /
//!   `Component` / `Action` / `EditableText`) — zero `atspi` crate version conflict.
//! - Wayland via `ashpd` XDG Desktop Portal (`Screenshot`, `RemoteDesktop`, `GlobalShortcuts`):
//!   strictly refuses to silently fall back to un-scoped full-screen capture, returning honest
//!   `capability_unsupported` whenever target window scoping or portal consent cannot be guaranteed!

use std::collections::HashMap;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use x11rb::connection::Connection;
use x11rb::protocol::randr::ConnectionExt as RandrExt;
use x11rb::protocol::xproto::{
    AtomEnum, ClientMessageEvent, ConnectionExt, CreateGCAux, CreateWindowAux, EventMask,
    GrabMode, ImageFormat, InputFocus, ModMask, Rectangle as XRect, WindowClass,
};
use x11rb::protocol::xtest::ConnectionExt as XTestExt;
use x11rb::protocol::Event as X11Event;
use x11rb::rust_connection::RustConnection;

use crate::backend::{
    encode_rgba_png_base64, scale_rgba, AxObservationRaw, BackendError, CapturedFrame,
    ComputerBackend, PermissionGuideOutcome, ResolvedAction, StatusSnapshot,
};
use crate::diff::RawAxNode;
use crate::geometry::FrameGeometry;
use crate::platform::resolve::{resolve_target, AccessibleApp, AccessibleBinding};
use crate::platform::{char_to_keysym, parse_shortcut_chord};
use crate::policy::{is_secure_field, validate_launch_app_id};
use crate::protocol::{
    AppInfo, DisplayInfo, PermissionState, PermissionsSnapshot, Rect, Target, WindowInfo,
};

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
}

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
        }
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
            "_NET_WM_STATE_SKIP_TASKBAR",
            "_NET_WM_STATE_SKIP_PAGER",
            "_NET_WORKAREA",
            "UTF8_STRING",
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

        let mut out = Vec::new();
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
            out.push((
                win,
                AppInfo {
                    app_id,
                    name: if wm_class.is_empty() {
                        display_title.clone()
                    } else {
                        wm_class.clone()
                    },
                    pid,
                    frontmost: active_win == Some(win),
                    windows: vec![WindowInfo {
                        window_id: format!("0x{win:x}"),
                        title: display_title,
                        bounds,
                        focused: active_win == Some(win),
                        minimized: false,
                        onscreen: true,
                    }],
                },
            ));
        }

        Ok((out, active_win))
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
        resolve_target(wins, target)
    }

    fn record_synthetic_pointer(&self, x: i64, y: i64) {
        let pt = (x.clamp(i16::MIN as i64, i16::MAX as i64) as i16, y.clamp(i16::MIN as i64, i16::MAX as i64) as i16);
        *self.last_synthetic_pos.lock().unwrap() = Some(pt);
        *self.last_pointer_pos.lock().unwrap() = Some(pt);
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

fn keysym_to_keycode(conn: &RustConnection, keysym: u32) -> Result<u8, BackendError> {
    let min_kc = conn.setup().min_keycode;
    let max_kc = conn.setup().max_keycode;
    let count = max_kc.saturating_sub(min_kc).saturating_add(1);
    let mapping = conn
        .get_keyboard_mapping(min_kc, count)
        .map_err(|e| BackendError::internal(format!("get_keyboard_mapping failed: {e}")))?
        .reply()
        .map_err(|e| BackendError::internal(format!("get_keyboard_mapping reply failed: {e}")))?;
    let per = mapping.keysyms_per_keycode as usize;
    if per == 0 {
        return Err(BackendError::internal("empty X11 keyboard mapping"));
    }
    for (idx, chunk) in mapping.keysyms.chunks_exact(per).enumerate() {
        if chunk.iter().any(|&ks| ks == keysym) {
            return Ok(min_kc.saturating_add(idx as u8));
        }
    }
    Err(BackendError::bad_request(
        "unmapped_key",
        format!("keysym 0x{keysym:x} is not mapped in active X11 keymap"),
    ))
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
                    return StatusSnapshot {
                        // Intentionally omit `"cursor"` on Linux: LinuxCursorOverlayController
                        // does not render a visual desktop overlay, so /status and /cursor/state
                        // report cursor overlay support honestly as false.
                        capabilities: vec![
                            "ax".to_string(),
                            "ax_diff".to_string(),
                            "window_screenshot".to_string(),
                            "input".to_string(),
                            "batch".to_string(),
                            "lease".to_string(),
                            "permissions_guide".to_string(),
                            "hud".to_string(),
                            "voice".to_string(),
                        ],
                        permissions: PermissionsSnapshot {
                            accessibility: PermissionState::Granted,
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
        Ok((wins.into_iter().map(|(_, i)| i).collect(), focused))
    }

    fn focus_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let (conn, screen_num) = self.connect_x11()?;
        let (win, _) = self.resolve_x11_target(&conn, screen_num, target)?;
        let root = conn.setup().roots[screen_num].root;
        let atoms = Self::x11_atoms(&conn)?;
        let ev = ClientMessageEvent::new(32, win, atoms["_NET_ACTIVE_WINDOW"], [2, 0, 0, 0, 0]);
        let _ = conn.send_event(
            false,
            root,
            EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
            ev,
        );
        let _ = conn.set_input_focus(InputFocus::POINTER_ROOT, win, x11rb::CURRENT_TIME);
        let _ = conn.flush();
        self.list_apps()
    }

    fn launch_app(&self, target: &Target) -> Result<(Vec<AppInfo>, Option<String>), BackendError> {
        let validated = validate_launch_app_id(&target.app_id)
            .map_err(|d| BackendError::bad_request(d.code, d.reason))?;
        Command::new(validated)
            .spawn()
            .map_err(|e| BackendError::internal(format!("failed to launch {validated}: {e}")))?;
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

        match action {
            ResolvedAction::Click {
                native_x,
                native_y,
                button,
                modifiers,
            } => {
                let mod_codes: Vec<u8> = modifiers
                    .iter()
                    .map(|m| canonical_key_to_keysym(m).and_then(|ks| keysym_to_keycode(&conn, ks)))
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
                let shift_kc = keysym_to_keycode(&conn, xkeysym::key::Shift_L).ok();
                for ch in text.chars() {
                    let ks = char_to_keysym(ch);
                    if ks == 0 {
                        continue;
                    }
                    let kc = keysym_to_keycode(&conn, ks)?;
                    let needs_shift = ch.is_ascii_uppercase();
                    if needs_shift {
                        if let Some(sk) = shift_kc {
                            let _ = conn.xtest_fake_input(2, sk, 0, root, 0, 0, 0);
                        }
                    }
                    let _ = conn.xtest_fake_input(2, kc, 0, root, 0, 0, 0);
                    let _ = conn.xtest_fake_input(3, kc, 0, root, 0, 0, 0);
                    if needs_shift {
                        if let Some(sk) = shift_kc {
                            let _ = conn.xtest_fake_input(3, sk, 0, root, 0, 0, 0);
                        }
                    }
                }
                let _ = conn.flush();
                Ok(json!({ "chars": text.chars().count() }))
            }
            ResolvedAction::Key { keys } => {
                let codes: Vec<u8> = keys
                    .iter()
                    .map(|k| canonical_key_to_keysym(k).and_then(|ks| keysym_to_keycode(&conn, ks)))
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
                // Overwrite X11 clipboard via xclip or xsel if present, then emit paste chord.
                let mut wrote = false;
                for (bin, args) in [
                    ("xclip", &["-selection", "clipboard"][..]),
                    ("xsel", &["--clipboard", "--input"][..]),
                ] {
                    if let Ok(mut child) = Command::new(bin)
                        .args(args)
                        .stdin(std::process::Stdio::piped())
                        .spawn()
                    {
                        if let Some(mut stdin) = child.stdin.take() {
                            use std::io::Write;
                            let _ = stdin.write_all(text.as_bytes());
                        }
                        if child.wait().map(|s| s.success()).unwrap_or(false) {
                            wrote = true;
                            break;
                        }
                    }
                }
                if !wrote {
                    return Err(BackendError::unsupported(
                        "paste_text on X11 requires xclip or xsel to populate the clipboard",
                    ));
                }
                self.execute_action(
                    target,
                    &ResolvedAction::Key {
                        keys: keys.clone(),
                    },
                )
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
        let instructions = match (self.session, permission) {
            (SessionKind::Wayland, "screen_recording" | "input") => {
                "Wayland compositors require XDG Desktop Portal consent for ScreenCast/RemoteDesktop; on Linux Mint/Ubuntu X11 sessions, window-scoped capture and XTest input work immediately."
            }
            (_, "accessibility") => {
                "Enable Desktop Accessibility (AT-SPI2) in System Settings -> Accessibility (gsettings set org.gnome.desktop.interface toolkit-accessibility true)."
            }
            (_, "microphone") => {
                "Verify microphone input device permissions in System Settings -> Sound -> Input."
            }
            _ => "Review desktop privacy settings for Local Operator Computer.",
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
                SessionKind::X11 => PermissionState::Granted,
                SessionKind::Wayland => PermissionState::NotDetermined,
                SessionKind::Headless => PermissionState::Unsupported,
            },
            opened,
            restart_required: false,
            instructions: instructions.to_string(),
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
        let kc = keysym_to_keycode(&hud.conn, ks)?;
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
        self.physical_interrupted.store(false, Ordering::SeqCst);
    }

    fn take_physical_interruption(&self) -> bool {
        if self.physical_interrupted.swap(false, Ordering::SeqCst) {
            return true;
        }
        if let Ok((conn, screen_num)) = self.connect_x11() {
            let root = conn.setup().roots[screen_num].root;
            if let Ok(reply) = conn.query_pointer(root).and_then(|c| Ok(c.reply())) {
                if let Ok(ptr) = reply {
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
                    return moved;
                }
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
