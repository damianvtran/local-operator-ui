//! XDG `.desktop` entries: parsing, Exec splitting, and desktop-id resolution.
//!
//! WHY THIS LIVES HERE AND NOT IN `linux.rs`: launching on X11 used to run the
//! requested id as a program name, which only ever worked for a few apps whose
//! WM_CLASS happened to be an executable. A launch now goes through the
//! installed `.desktop` entry, and the Exec line of that entry is a command
//! line we split ourselves and spawn WITHOUT a shell — a boundary decision
//! (`validate_launch_app_id` guards the id; this module guards the argv) that
//! must be compiled and unit-tested on every host, like `resolve.rs`.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

/// Field codes defined by the Desktop Entry Specification. With no file
/// arguments there is nothing to substitute, so each code contributes no
/// argument (`%i` expands to nothing without an icon, `%c`/`%k` to nothing).
const FIELD_CODES: &[char] = &['f', 'F', 'u', 'U', 'd', 'D', 'n', 'N', 'i', 'c', 'k', 'v', 'm'];

/// Deepest subdirectory level searched inside an `applications` directory.
/// Desktop-file-id subdirectories are flattened with `-` per the spec, and no
/// released desktop ships menus deeper than this.
const MAX_APPLICATIONS_DEPTH: usize = 4;

/// A `.desktop` entry of `Type=Application` that can be launched.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopEntry {
    /// Desktop-file id: file name without `.desktop`, subdirectories joined
    /// with `-` (e.g. `org.gnome.Nautilus`, `kde4-kate`).
    pub desktop_id: String,
    pub name: String,
    /// Fully expanded argv (quoting removed, field codes dropped).
    pub exec: Vec<String>,
    /// `StartupWMClass`, matched against a running window's class when the id
    /// alone does not name the entry.
    pub startup_wm_class: Option<String>,
    pub terminal: bool,
    /// `Path=`: working directory for the launched process.
    pub path: Option<PathBuf>,
    /// `NoDisplay=true`: launchable but not listed as an installed app.
    pub no_display: bool,
    /// The `.desktop` file this entry was read from.
    pub file: PathBuf,
}

/// The `applications` directories in XDG search order.
///
/// `$XDG_DATA_HOME` defaults to `$HOME/.local/share`; `$XDG_DATA_DIRS`
/// defaults to `/usr/local/share:/usr/share`. Relative or empty entries are
/// ignored, as the XDG Base Directory specification requires.
pub fn xdg_application_dirs(
    home: &Path,
    data_home: Option<&str>,
    data_dirs: Option<&str>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let data_home = data_home
        .map(str::trim)
        .filter(|value| value.starts_with('/'))
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share"));
    dirs.push(data_home.join("applications"));
    let data_dirs = match data_dirs.map(str::trim) {
        Some(value) if !value.is_empty() => value,
        _ => "/usr/local/share:/usr/share",
    };
    for dir in data_dirs.split(':') {
        if dir.starts_with('/') {
            dirs.push(Path::new(dir).join("applications"));
        }
    }
    dirs
}

/// Split an `Exec=` value into argv with GLib's `g_shell_parse_argv`-like
/// rules: whitespace separates arguments, double and single quotes group,
/// backslash escapes the next character, and desktop field codes are removed.
pub fn parse_exec_args(exec: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = exec.chars().peekable();
    while let Some(ch) = chars.next() {
        match quote {
            Some(q) => {
                if ch == q {
                    quote = None;
                } else if ch == '\\' && q == '"' {
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                } else {
                    current.push(ch);
                }
            }
            None => {
                if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    in_token = true;
                } else if ch == '\\' {
                    if let Some(next) = chars.next() {
                        current.push(next);
                        in_token = true;
                    }
                } else if ch.is_whitespace() {
                    if in_token {
                        args.push(std::mem::take(&mut current));
                        in_token = false;
                    }
                } else {
                    current.push(ch);
                    in_token = true;
                }
            }
        }
    }
    if in_token {
        args.push(current);
    }
    args.into_iter()
        .filter_map(|token| expand_field_codes(&token))
        .collect()
}

/// Remove desktop field codes from one already-split argument.
/// Returns `None` when the argument was nothing but field codes, which is how
/// `%f`/`%u`/`%i` vanish from the argv.
fn expand_field_codes(token: &str) -> Option<String> {
    let mut out = String::with_capacity(token.len());
    let mut saw_field_code = false;
    let mut chars = token.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '%' {
            out.push(ch);
            continue;
        }
        match chars.peek().copied() {
            Some('%') => {
                chars.next();
                out.push('%');
            }
            Some(code) if FIELD_CODES.contains(&code) => {
                chars.next();
                saw_field_code = true;
            }
            _ => out.push('%'),
        }
    }
    if saw_field_code && out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Undo the general string escapes a `.desktop` value may carry (`\s`, `\n`,
/// `\t`, `\r`, `\\`). Any other backslash sequence is kept verbatim, which is
/// what GLib's key-file parser does for unknown escapes.
fn unescape_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('s') => out.push(' '),
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// Parse one `.desktop` file's text into a launchable entry.
///
/// Returns `None` for anything that is not a visible `Type=Application` entry
/// (link/directory entries, `Hidden=true`, a missing or empty `Exec=`).
pub fn parse_desktop_entry(desktop_id: &str, file: &Path, content: &str) -> Option<DesktopEntry> {
    let mut in_desktop_entry = false;
    let mut entry_type: Option<String> = None;
    let mut name: Option<String> = None;
    let mut exec: Option<String> = None;
    let mut startup_wm_class: Option<String> = None;
    let mut path: Option<PathBuf> = None;
    let mut terminal = false;
    let mut hidden = false;
    let mut no_display = false;

    for raw in content.lines() {
        let line = raw.trim();
        if line.starts_with('[') && line.ends_with(']') {
            in_desktop_entry = line == "[Desktop Entry]";
            continue;
        }
        if !in_desktop_entry {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        // Localised keys (`Name[de]`, `Exec[ja]`) are not the C-locale value.
        if key.contains('[') {
            continue;
        }
        let value = value.trim();
        match key {
            "Type" => entry_type = Some(value.to_string()),
            "Name" => name = Some(unescape_value(value)),
            "Exec" => exec = Some(unescape_value(value)),
            "StartupWMClass" => {
                let unescaped = unescape_value(value);
                if !unescaped.is_empty() {
                    startup_wm_class = Some(unescaped);
                }
            }
            "Path" => {
                let unescaped = unescape_value(value);
                if !unescaped.is_empty() {
                    path = Some(PathBuf::from(unescaped));
                }
            }
            "Terminal" => terminal = value.eq_ignore_ascii_case("true"),
            "Hidden" => hidden = value.eq_ignore_ascii_case("true"),
            "NoDisplay" => no_display = value.eq_ignore_ascii_case("true"),
            _ => {}
        }
    }

    if entry_type.as_deref() != Some("Application") || hidden {
        return None;
    }
    let argv = parse_exec_args(exec.as_deref()?);
    if argv.first().map(|program| program.is_empty()).unwrap_or(true) {
        return None;
    }
    Some(DesktopEntry {
        desktop_id: desktop_id.to_string(),
        name: name.unwrap_or_else(|| desktop_id.to_string()),
        exec: argv,
        startup_wm_class,
        terminal,
        path,
        no_display,
        file: file.to_path_buf(),
    })
}

/// Desktop-file id of a path relative to an `applications` directory:
/// `foo.desktop` -> `foo`, `sub/foo.desktop` -> `sub-foo`.
pub fn desktop_id_from_relative_path(relative: &Path) -> Option<String> {
    let text = relative.to_str()?;
    let stem = text.strip_suffix(".desktop")?;
    if stem.is_empty() {
        return None;
    }
    Some(stem.replace(['/', '\\'], "-"))
}

/// Load every launchable `.desktop` entry from the `applications` directories
/// in search order. An id found in an earlier directory (or a `Hidden=true`
/// entry there) shadows the same id in a later one.
pub fn load_desktop_entries(application_dirs: &[PathBuf]) -> Vec<DesktopEntry> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut entries = Vec::new();
    for dir in application_dirs {
        for file in desktop_files_beneath(dir, 0) {
            let Ok(relative) = file.strip_prefix(dir) else {
                continue;
            };
            let Some(desktop_id) = desktop_id_from_relative_path(relative) else {
                continue;
            };
            let id_key = desktop_id.to_lowercase();
            if !seen.insert(id_key) {
                continue;
            }
            let Ok(content) = fs::read_to_string(&file) else {
                continue;
            };
            if let Some(entry) = parse_desktop_entry(&desktop_id, &file, &content) {
                entries.push(entry);
            }
        }
    }
    entries.sort_by(|a, b| {
        a.desktop_id
            .to_lowercase()
            .cmp(&b.desktop_id.to_lowercase())
            .then_with(|| a.desktop_id.cmp(&b.desktop_id))
    });
    entries
}

fn desktop_files_beneath(dir: &Path, depth: usize) -> Vec<PathBuf> {
    if depth > MAX_APPLICATIONS_DEPTH {
        return Vec::new();
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            files.extend(desktop_files_beneath(&path, depth + 1));
        } else if path
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.ends_with(".desktop"))
            .unwrap_or(false)
        {
            files.push(path);
        }
    }
    files.sort();
    files
}

/// Find the entry a launch request names: by desktop-file id (`.desktop`
/// suffix optional, case-insensitive — a WM_CLASS derived app id is
/// lowercased), then by `StartupWMClass`, then by display `Name`.
pub fn find_desktop_entry<'a>(
    requested: &str,
    entries: &'a [DesktopEntry],
) -> Option<&'a DesktopEntry> {
    let requested = requested.trim();
    if requested.is_empty() {
        return None;
    }
    let id = strip_desktop_suffix(requested).to_lowercase();
    if let Some(entry) = entries
        .iter()
        .find(|entry| entry.desktop_id.to_lowercase() == id)
    {
        return Some(entry);
    }
    if let Some(entry) = entries.iter().find(|entry| {
        entry
            .startup_wm_class
            .as_deref()
            .map(|class| class.to_lowercase() == id)
            .unwrap_or(false)
    }) {
        return Some(entry);
    }
    entries
        .iter()
        .find(|entry| entry.name.to_lowercase() == id)
}

fn strip_desktop_suffix(value: &str) -> &str {
    if value.len() > ".desktop".len() && value[value.len() - ".desktop".len()..].eq_ignore_ascii_case(".desktop") {
        &value[..value.len() - ".desktop".len()]
    } else {
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIREFOX: &str = "[Desktop Entry]\nName=Firefox Web Browser\nName[de]=Firefox-Webbrowser\nExec=firefox %u\nType=Application\nStartupWMClass=firefox-esr\n";
    const NAUTILUS: &str = "[Desktop Entry]\nType=Application\nName=Files\nExec=nautilus --new-window %U\nTerminal=false\n";
    const HIDDEN: &str = "[Desktop Entry]\nType=Application\nName=Gone\nExec=gone\nHidden=true\n";
    const LINK: &str = "[Desktop Entry]\nType=Link\nName=Site\nURL=https://example.com\n";

    fn entry(id: &str, content: &str) -> Option<DesktopEntry> {
        parse_desktop_entry(id, Path::new("/usr/share/applications").join(format!("{id}.desktop")).as_path(), content)
    }

    #[test]
    fn parses_an_application_entry_and_ignores_localised_keys() {
        let firefox = entry("firefox", FIREFOX).expect("visible application entry");
        assert_eq!(firefox.name, "Firefox Web Browser");
        assert_eq!(firefox.exec, vec!["firefox"]);
        assert_eq!(firefox.startup_wm_class.as_deref(), Some("firefox-esr"));
        assert!(!firefox.terminal);
        assert!(!firefox.no_display);
    }

    #[test]
    fn exec_field_codes_are_dropped_and_quoting_is_honoured() {
        assert_eq!(parse_exec_args("firefox %u"), vec!["firefox"]);
        assert_eq!(
            parse_exec_args("nautilus --new-window %U"),
            vec!["nautilus", "--new-window"]
        );
        assert_eq!(
            parse_exec_args("\"/opt/My App/bin/run\" --title \"Hello World\" %F"),
            vec!["/opt/My App/bin/run", "--title", "Hello World"]
        );
        // A field code embedded in an argument loses only the code.
        assert_eq!(
            parse_exec_args("viewer --file=%f --zoom=100"),
            vec!["viewer", "--file=", "--zoom=100"]
        );
        // %% is a literal percent, not a field code.
        assert_eq!(parse_exec_args("echo 100%% %u"), vec!["echo", "100%"]);
        // %i (icon) contributes no arguments without icon context.
        assert_eq!(parse_exec_args("app %i --flag"), vec!["app", "--flag"]);
        // Backslash escapes and single quotes.
        assert_eq!(
            parse_exec_args("run a\\ b 'c d'"),
            vec!["run", "a b", "c d"]
        );
        // Nothing left to execute means nothing to parse.
        assert!(parse_exec_args("%U").is_empty());
        assert!(parse_exec_args("").is_empty());
    }

    #[test]
    fn non_application_hidden_and_exec_less_entries_are_not_launchable() {
        assert!(entry("gone", HIDDEN).is_none());
        assert!(entry("site", LINK).is_none());
        assert!(entry("empty", "[Desktop Entry]\nType=Application\nName=Empty\n").is_none());
        assert!(entry(
            "codes",
            "[Desktop Entry]\nType=Application\nName=Only codes\nExec=%U\n"
        )
        .is_none());
    }

    #[test]
    fn desktop_ids_flatten_subdirectories_with_dashes() {
        assert_eq!(
            desktop_id_from_relative_path(Path::new("firefox.desktop")).as_deref(),
            Some("firefox")
        );
        assert_eq!(
            desktop_id_from_relative_path(Path::new("preferences/settings.desktop")).as_deref(),
            Some("preferences-settings")
        );
        assert_eq!(desktop_id_from_relative_path(Path::new("notes.txt")), None);
        assert_eq!(
            desktop_id_from_relative_path(Path::new(".desktop")),
            None
        );
    }

    #[test]
    fn xdg_application_dirs_follow_the_base_directory_defaults() {
        let home = Path::new("/home/tester");
        assert_eq!(
            xdg_application_dirs(home, None, None),
            vec![
                PathBuf::from("/home/tester/.local/share/applications"),
                PathBuf::from("/usr/local/share/applications"),
                PathBuf::from("/usr/share/applications"),
            ]
        );
        assert_eq!(
            xdg_application_dirs(
                home,
                Some("/data/flatpak"),
                Some("relative:/opt/share::/var/lib/share")
            ),
            vec![
                PathBuf::from("/data/flatpak/applications"),
                PathBuf::from("/opt/share/applications"),
                PathBuf::from("/var/lib/share/applications"),
            ]
        );
        // An empty XDG_DATA_HOME is not a directory name: the default applies.
        assert_eq!(
            xdg_application_dirs(home, Some(""), Some("/usr/share"))[0],
            PathBuf::from("/home/tester/.local/share/applications")
        );
    }

    #[test]
    fn resolution_is_id_first_then_startup_wm_class_then_name() {
        let entries = vec![
            entry("org.gnome.Nautilus", NAUTILUS).unwrap(),
            entry("firefox", FIREFOX).unwrap(),
        ];
        // Exact id, case-insensitive, optional .desktop suffix.
        assert_eq!(
            find_desktop_entry("org.gnome.nautilus", &entries).map(|e| e.desktop_id.as_str()),
            Some("org.gnome.Nautilus")
        );
        assert_eq!(
            find_desktop_entry("firefox.desktop", &entries).map(|e| e.desktop_id.as_str()),
            Some("firefox")
        );
        // A WM_CLASS that is not the desktop id resolves via StartupWMClass.
        assert_eq!(
            find_desktop_entry("firefox-esr", &entries).map(|e| e.desktop_id.as_str()),
            Some("firefox")
        );
        // Human-readable name as the last resort.
        assert_eq!(
            find_desktop_entry("Files", &entries).map(|e| e.desktop_id.as_str()),
            Some("org.gnome.Nautilus")
        );
        assert!(find_desktop_entry("not-installed", &entries).is_none());
        assert!(find_desktop_entry("", &entries).is_none());
    }

    #[test]
    fn loading_a_directory_tree_respects_priority_shadowing_and_hidden_overrides() {
        let root = std::env::temp_dir().join(format!(
            "lo-desktop-entries-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let user_dir = root.join("user").join("applications");
        let system_dir = root.join("system").join("applications");
        fs::create_dir_all(user_dir.join("preferences")).unwrap();
        fs::create_dir_all(&system_dir).unwrap();
        fs::write(
            system_dir.join("firefox.desktop"),
            "[Desktop Entry]\nType=Application\nName=Firefox\nExec=firefox %u\n",
        )
        .unwrap();
        fs::write(
            system_dir.join("keep.desktop"),
            "[Desktop Entry]\nType=Application\nName=Keep\nExec=keep\n",
        )
        .unwrap();
        // A user-level Hidden=true entry shadows the system one of that id.
        fs::write(
            user_dir.join("firefox.desktop"),
            "[Desktop Entry]\nType=Application\nName=Firefox\nExec=firefox\nHidden=true\n",
        )
        .unwrap();
        fs::write(
            user_dir.join("preferences").join("settings.desktop"),
            "[Desktop Entry]\nType=Application\nName=Settings\nExec=preferences-settings %F\nNoDisplay=true\n",
        )
        .unwrap();

        let entries = load_desktop_entries(&[user_dir.clone(), system_dir.clone()]);
        let ids: Vec<&str> = entries.iter().map(|e| e.desktop_id.as_str()).collect();
        assert_eq!(ids, vec!["keep", "preferences-settings"]);
        assert!(find_desktop_entry("firefox", &entries).is_none());
        let nested = find_desktop_entry("preferences-settings", &entries).unwrap();
        assert!(nested.no_display);
        assert_eq!(nested.exec, vec!["preferences-settings"]);

        let _ = fs::remove_dir_all(&root);
    }
}
