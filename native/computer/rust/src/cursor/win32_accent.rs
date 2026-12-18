//! Desktop display hint for the Win32 cursor. Never consult the filesystem
//! from WM_PAINT or wait for a read while the overlay must yield to the user.

use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::{runtime::Handle, task::JoinHandle};

// COLORREF stores red in the low byte. The cue has a fixed dark backing, so
// use localOperatorDark.accent until the desktop supplies its selected role.
const fn colorref([r, g, b]: [u8; 3]) -> u32 {
    u32::from_le_bytes([r, g, b, 0])
}

pub(super) const DEFAULT_DOT: u32 = colorref([0x38, 0xc9, 0x6a]);
const GROUND: u8 = 0x19;
pub(super) const BACKING: u32 = colorref([GROUND; 3]);
pub(super) const CUE_ALPHA: u8 = 230;

fn luminance(rgb: [u8; 3]) -> f64 {
    let [r, g, b] = rgb.map(|channel| {
        let s = f64::from(channel) / 255.0;
        if s <= 0.04045 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        }
    });
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

fn legible(rgb: [u8; 3]) -> bool {
    // The window is translucent. Check the 3:1 graphic floor on both a dark
    // and a light desktop, not just the uncomposited GDI brush colors.
    [0, 255].into_iter().all(|base: u16| {
        let composite = |v: u8| {
            let alpha = u16::from(CUE_ALPHA);
            ((u16::from(v) * alpha + base * (255 - alpha) + 127) / 255) as u8
        };
        luminance(rgb.map(composite)) + 0.05 >= 3.0 * (luminance([composite(GROUND); 3]) + 0.05)
    })
}

fn dot_color(rgb: [u8; 3]) -> u32 {
    if legible(rgb) {
        return colorref(rgb);
    }
    // Mix only low-contrast accents toward white, preserving hue at 8-bit precision.
    let tint = |amount: u16| rgb.map(|v| v + ((u16::from(255 - v) * amount + 127) / 255) as u8);
    let (mut low, mut high) = (0, 255);
    while low < high {
        let mid = (low + high) / 2;
        if legible(tint(mid)) {
            high = mid;
        } else {
            low = mid + 1;
        }
    }
    colorref(tint(low))
}

fn read_dot(path: &Path) -> Option<u32> {
    // Reject pipes and links before open, and check the actual handle too:
    // the publisher replaces this file atomically, including at equal sizes.
    let info = fs::symlink_metadata(path).ok()?;
    if !info.is_file() || info.len() != 7 {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let mut file = options.open(path).ok()?;
    let info = file.metadata().ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
    }
    if !info.is_file() || info.len() != 7 {
        return None;
    }
    let mut bytes = [0; 7];
    file.read_exact(&mut bytes).ok()?;
    if bytes[0] != b'#' || !bytes[1..].iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    let hex = std::str::from_utf8(&bytes[1..]).ok()?;
    let [_, r, g, b] = u32::from_str_radix(hex, 16).ok()?.to_be_bytes();
    Some(dot_color([r, g, b]))
}

// Two 50 ms tracking ticks. No extra timer, no polling while hidden, and at
// most one outstanding read so a slower old value cannot win a theme race.
const REFRESH: Duration = Duration::from_millis(100);

pub(super) struct DesktopAccent {
    path: PathBuf,
    runtime: Handle,
    color: Arc<AtomicU32>,
    next_read: Instant,
    reading: Option<JoinHandle<()>>,
}

impl DesktopAccent {
    pub(super) fn new(path: PathBuf) -> Option<Self> {
        let now = Instant::now();
        let mut accent = Self {
            path,
            runtime: Handle::try_current().ok()?,
            color: Arc::new(AtomicU32::new(DEFAULT_DOT)),
            next_read: now,
            reading: None,
        };
        accent.poll(now); // Warm the first cue on helper startup.
        Some(accent)
    }

    pub(super) fn poll(&mut self, now: Instant) -> u32 {
        if now >= self.next_read && self.reading.as_ref().is_none_or(JoinHandle::is_finished) {
            self.next_read = now + REFRESH;
            let path = self.path.clone();
            let color = Arc::clone(&self.color);
            self.reading = Some(self.runtime.spawn_blocking(move || {
                if let Some(dot) = read_dot(&path) {
                    color.store(dot, Ordering::Relaxed);
                }
            }));
        }
        self.color.load(Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::{tempdir, NamedTempFile};

    #[test]
    fn keeps_exact_bgr_when_legible_and_lifts_dark_accents_in_hue() {
        assert_eq!(BACKING, 0x0019_1919);
        assert_eq!(DEFAULT_DOT, 0x006a_c938);
        assert_eq!(dot_color([0x38, 0xc9, 0x6a]), DEFAULT_DOT);
        assert_eq!(dot_color([255, 0, 0]), 0x0000_00ff);
        assert!(!legible([0, 0, 255]));
        let [r, g, b, _] = dot_color([0, 0, 255]).to_le_bytes();
        assert_eq!((r, b), (g, 255));
        assert!(legible([r, g, b]));
        assert!(!legible([r - 1, g - 1, b]));
    }

    #[test]
    fn accepts_only_exact_ascii_in_a_regular_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("accent.hex");
        assert_eq!(read_dot(dir.path()), None);
        assert_eq!(read_dot(&path), None);
        for bad in [
            "",
            "1234567",
            "#12345",
            "#123456\n",
            "#+12345",
            "#12ZZ34",
            "#１２",
        ] {
            fs::write(&path, bad).unwrap();
            assert_eq!(read_dot(&path), None, "{bad:?}");
        }
        fs::write(&path, b"#aBcDeF").unwrap();
        assert_eq!(read_dot(&path), Some(0x00ef_cdab));
        #[cfg(unix)]
        {
            let link = dir.path().join("symlink");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            assert_eq!(read_dot(&link), None);
        }
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(1 << 20)
            .unwrap();
        assert_eq!(read_dot(&path), None);
    }

    #[tokio::test]
    async fn stationary_polls_coalesce_replacements_and_retain_last_good() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("accent.hex");
        let publish = |value: &[u8]| {
            let mut tmp = NamedTempFile::new_in(dir.path()).unwrap();
            tmp.write_all(value).unwrap();
            tmp.persist(&path).unwrap();
        };
        let mut accent = DesktopAccent::new(path.clone()).unwrap();
        accent.reading.take().unwrap().await.unwrap();
        let now = accent.next_read - REFRESH;
        assert_eq!(accent.poll(now), DEFAULT_DOT);
        publish(b"#e8ab5c");
        publish(b"#D579fA");
        assert_eq!(accent.poll(now + REFRESH / 2), DEFAULT_DOT);
        assert!(accent.reading.is_none());
        accent.poll(now + REFRESH);
        accent.reading.take().unwrap().await.unwrap();
        assert_eq!(accent.poll(now + REFRESH), 0x00fa_79d5);
        let mut restart = DesktopAccent::new(path.clone()).unwrap();
        restart.reading.take().unwrap().await.unwrap();
        assert_eq!(restart.poll(restart.next_read - REFRESH), 0x00fa_79d5);
        publish(b"#badhex");
        accent.poll(now + REFRESH * 2);
        accent.reading.take().unwrap().await.unwrap();
        assert_eq!(accent.poll(now + REFRESH * 2), 0x00fa_79d5);
        publish(b"#e8ab5c");
        accent.poll(now + REFRESH * 3);
        accent.reading.take().unwrap().await.unwrap();
        assert_eq!(accent.poll(now + REFRESH * 3), 0x005c_abe8);
    }
}
