//! X11 keyboard-mapping planning: keysym -> (keycode, column) with the modifier
//! that reaches that column.
//!
//! WHY THIS LIVES HERE AND NOT IN `linux.rs`: the typing defect this replaces
//! ignored the keymap column entirely, so `Shift` was only guessed from ASCII
//! case (`!`, `?`, `:`, `@`, accented letters and every AltGr symbol came out
//! as a different character or failed as `unmapped_key`). The column rule is
//! small, pure and wrong in ways only a unit test catches, so like
//! `resolve.rs` it is compiled and tested on every host, not only on Linux.
//!
//! Column meaning in the core keyboard mapping (XKB levels 1-4):
//! - 0: the plain key (no modifier)
//! - 1: `Shift_L` held (level 2)
//! - 2: AltGr held — `ISO_Level3_Shift` / `Mode_switch` on Mod5 (level 3)
//! - 3: both (level 4)

/// A modifier held around a key press to reach a mapping column.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeldModifier {
    Shift,
    AltGr,
}

/// One synthesized key press: the keycode, and the mapping column it was
/// found in (which decides the modifiers that must be held).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyStroke {
    pub keycode: u8,
    pub column: u8,
}

impl KeyStroke {
    /// Modifiers to hold, in press order, while this keycode is pressed.
    /// Column 0 holds nothing; higher columns are released in reverse.
    pub fn held_modifiers(self) -> &'static [HeldModifier] {
        match self.column {
            0 => &[],
            1 => &[HeldModifier::Shift],
            2 => &[HeldModifier::AltGr],
            _ => &[HeldModifier::Shift, HeldModifier::AltGr],
        }
    }
}

/// X11 `Shift_L` keysym.
pub const KEYSYM_SHIFT_L: u32 = 0xffe1;
/// X11 `ISO_Level3_Shift` keysym (the AltGr key on XKB keymaps).
pub const KEYSYM_ISO_LEVEL3_SHIFT: u32 = 0xfe03;
/// X11 `Mode_switch` keysym (older AltGr spellings).
pub const KEYSYM_MODE_SWITCH: u32 = 0xff7e;

/// The highest column a single held-modifier combination can reach (level 4).
pub const MAX_PLANNABLE_COLUMN: usize = 3;

/// The core keyboard mapping returned by `GetKeyboardMapping`: a flat table of
/// `per_keycode` keysyms per keycode starting at `min_keycode`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Keymap {
    min_keycode: u8,
    per_keycode: usize,
    keysyms: Vec<u32>,
}

impl Keymap {
    pub fn new(min_keycode: u8, per_keycode: usize, keysyms: Vec<u32>) -> Self {
        Self {
            min_keycode,
            per_keycode,
            keysyms,
        }
    }

    /// Resolve `keysym` to the keycode that produces it and the column
    /// (modifier level) it sits in.
    ///
    /// Lowest column wins so a plain key is preferred over a shifted one, and
    /// the lowest keycode breaks ties, which makes the choice deterministic
    /// for a layout that duplicates a keysym (e.g. both Shift keys carrying
    /// `Shift_L`, or a symbol repeated on the keypad).
    pub fn plan(&self, keysym: u32) -> Option<KeyStroke> {
        if keysym == 0 || self.per_keycode == 0 {
            return None;
        }
        let columns = self.per_keycode.min(MAX_PLANNABLE_COLUMN + 1);
        for column in 0..columns {
            let mut index = 0usize;
            for row in self.keysyms.chunks_exact(self.per_keycode) {
                let keycode = self.min_keycode as usize + index;
                if keycode > u8::MAX as usize {
                    break;
                }
                if row.get(column) == Some(&keysym) {
                    return Some(KeyStroke {
                        keycode: keycode as u8,
                        column: column as u8,
                    });
                }
                index += 1;
            }
        }
        None
    }

    /// Keycode of the first keysym in `candidates` that the keymap maps at
    /// column 0 — how the modifier keys themselves (`Shift_L`, the AltGr key)
    /// are found without hardcoding a layout.
    pub fn plain_keycode(&self, candidates: &[u32]) -> Option<u8> {
        candidates.iter().find_map(|&keysym| {
            self.plan(keysym)
                .filter(|stroke| stroke.column == 0)
                .map(|stroke| stroke.keycode)
        })
    }

    /// Whether this keymap has the modifier keys every stroke needs to reach
    /// its column: `Shift_L` for columns 1 and 3, the AltGr key
    /// (`ISO_Level3_Shift` or `Mode_switch`) for columns 2 and 3. A layout that
    /// maps a symbol at a column it has no key for cannot type that symbol.
    pub fn has_modifiers_for(&self, strokes: &[KeyStroke]) -> bool {
        let shift = self.plain_keycode(&[KEYSYM_SHIFT_L]).is_some();
        let altgr = self
            .plain_keycode(&[KEYSYM_ISO_LEVEL3_SHIFT, KEYSYM_MODE_SWITCH])
            .is_some();
        strokes.iter().all(|stroke| match stroke.column {
            0 => true,
            1 => shift,
            2 => altgr,
            _ => shift && altgr,
        })
    }
}

/// Plan a whole string against the active keymap.
///
/// Returns `Some(strokes)` when every character that has an X11 keysym maps to
/// a keycode (control characters with no keysym are skipped, exactly as the
/// old per-character loop did). Returns `None` as soon as one scalar has no
/// mapping — the signal that XTest cannot press it, since XTest can only press
/// keys the keymap actually has.
pub fn plan_text(keymap: &Keymap, text: &str) -> Option<Vec<KeyStroke>> {
    let mut strokes = Vec::new();
    for ch in text.chars() {
        let keysym = crate::platform::char_to_keysym(ch);
        if keysym == 0 {
            continue;
        }
        strokes.push(keymap.plan(keysym)?);
    }
    Some(strokes)
}

/// How `type` delivers `text` on X11.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TextRoute {
    /// Synthesize these key strokes with XTest, holding Shift/AltGr for the
    /// column each stroke was found in.
    Keystrokes(Vec<KeyStroke>),
    /// At least one scalar has no pressable mapping (e.g. emoji, or a column
    /// whose modifier key the layout lacks): only the clipboard can deliver it.
    Clipboard,
}

/// Decide how `text` is typed.
///
/// Keymap-column XTest is the route whenever every character maps to a
/// pressable key — Shift/AltGr columns included, because holding the column's
/// modifier is exact by construction. The clipboard is the fallback only for
/// scalars XTest cannot press at all; it is never used merely because a
/// character needs a modifier (a terminal drops Ctrl+V, and typed text must
/// not sit on the user's clipboard).
pub fn route_text(keymap: &Keymap, text: &str) -> TextRoute {
    match plan_text(keymap, text) {
        Some(strokes) if keymap.has_modifiers_for(&strokes) => TextRoute::Keystrokes(strokes),
        _ => TextRoute::Clipboard,
    }
}

/// Whether two 32-byte `QueryKeymap` samples show a key that went down between
/// them — a human took the keyboard. A key that was down before and is up now
/// (a release) is not a new press.
pub fn keymap_new_presses(previous: &[u8; 32], current: &[u8; 32]) -> bool {
    previous
        .iter()
        .zip(current.iter())
        .any(|(before, now)| (now & !before) != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    // A synthetic US layout: min_keycode 8, two columns per key except for the
    // `e` row which carries four (to exercise AltGr level 3 and level 4).
    const SHIFT_L: u32 = KEYSYM_SHIFT_L;
    const ISO_L3: u32 = KEYSYM_ISO_LEVEL3_SHIFT;

    fn us_keymap() -> Keymap {
        let rows: Vec<(u8, Vec<u32>)> = vec![
            (10, vec![b'1' as u32, b'!' as u32]),
            (11, vec![b'2' as u32, b'@' as u32]),
            (24, vec![b'q' as u32, b'Q' as u32]),
            (26, vec![b'e' as u32, b'E' as u32, 0xe9 /* é */, 0xc9 /* É */]),
            (38, vec![b'a' as u32, b'A' as u32]),
            (47, vec![b';' as u32, b':' as u32]),
            (50, vec![SHIFT_L, SHIFT_L]),
            (61, vec![b'/' as u32, b'?' as u32]),
            (108, vec![ISO_L3, 0]),
        ];
        let min_keycode = 8u8;
        let per_keycode = 4usize;
        let mut keysyms = Vec::new();
        let mut next = min_keycode as usize;
        for (keycode, row) in rows {
            while next < keycode as usize {
                keysyms.extend(std::iter::repeat(0u32).take(per_keycode));
                next += 1;
            }
            let mut padded = row;
            padded.resize(per_keycode, 0);
            keysyms.extend(padded);
            next += 1;
        }
        Keymap::new(min_keycode, per_keycode, keysyms)
    }

    fn stroke(keysym: u32) -> Option<(u8, u8)> {
        us_keymap()
            .plan(keysym)
            .map(|s| (s.keycode, s.column))
    }

    #[test]
    fn shifted_symbols_resolve_to_their_column_instead_of_needing_a_guess() {
        assert_eq!(stroke(b'!' as u32), Some((10, 1)));
        assert_eq!(stroke(b'@' as u32), Some((11, 1)));
        assert_eq!(stroke(b':' as u32), Some((47, 1)));
        assert_eq!(stroke(b'?' as u32), Some((61, 1)));
    }

    #[test]
    fn plain_digits_and_lowercase_resolve_to_column_zero() {
        assert_eq!(stroke(b'1' as u32), Some((10, 0)));
        assert_eq!(stroke(b'a' as u32), Some((38, 0)));
        assert_eq!(stroke(b'q' as u32), Some((24, 0)));
        assert_eq!(stroke(b';' as u32), Some((47, 0)));
    }

    #[test]
    fn uppercase_letters_resolve_to_the_shifted_column() {
        assert_eq!(stroke(b'A' as u32), Some((38, 1)));
        assert_eq!(stroke(b'Q' as u32), Some((24, 1)));
    }

    #[test]
    fn altgr_and_altgr_shift_columns_are_reached_with_their_modifiers() {
        assert_eq!(stroke(0xe9 /* é */), Some((26, 2)));
        assert_eq!(stroke(0xc9 /* É */), Some((26, 3)));
        let altgr = us_keymap().plan(0xe9).unwrap();
        assert_eq!(altgr.held_modifiers(), &[HeldModifier::AltGr]);
        let altgr_shift = us_keymap().plan(0xc9).unwrap();
        assert_eq!(
            altgr_shift.held_modifiers(),
            &[HeldModifier::Shift, HeldModifier::AltGr]
        );
    }

    #[test]
    fn column_to_held_modifiers_is_exhaustive() {
        let cases = [
            (0u8, &[][..]),
            (1, &[HeldModifier::Shift][..]),
            (2, &[HeldModifier::AltGr][..]),
            (3, &[HeldModifier::Shift, HeldModifier::AltGr][..]),
        ];
        for (column, expected) in cases {
            assert_eq!(KeyStroke { keycode: 10, column }.held_modifiers(), expected);
        }
    }

    #[test]
    fn unmapped_and_empty_keysyms_plan_to_nothing() {
        assert_eq!(stroke(b'Z' as u32), None);
        assert_eq!(stroke(0x0100_0000 | 0x1f600 /* 😀 */), None);
        assert_eq!(stroke(0), None);
    }

    #[test]
    fn lowest_column_and_lowest_keycode_win() {
        // Shift_L sits in both column 0 and 1 of keycode 50: the plain entry wins.
        assert_eq!(stroke(SHIFT_L), Some((50, 0)));
        // The same keysym on two keycodes picks the lower keycode.
        let keymap = Keymap::new(
            10,
            2,
            vec![b'a' as u32, b'A' as u32, b'a' as u32, b'A' as u32],
        );
        assert_eq!(
            keymap.plan(b'a' as u32),
            Some(KeyStroke { keycode: 10, column: 0 })
        );
        assert_eq!(
            keymap.plan(b'A' as u32),
            Some(KeyStroke { keycode: 10, column: 1 })
        );
    }

    #[test]
    fn modifier_keycodes_are_found_at_column_zero() {
        let keymap = us_keymap();
        assert_eq!(keymap.plain_keycode(&[SHIFT_L]), Some(50));
        assert_eq!(
            keymap.plain_keycode(&[KEYSYM_ISO_LEVEL3_SHIFT, KEYSYM_MODE_SWITCH]),
            Some(108)
        );
        // A layout without an AltGr key reports none instead of guessing one.
        assert_eq!(keymap.plain_keycode(&[KEYSYM_MODE_SWITCH]), None);
    }

    #[test]
    fn text_is_planned_per_column_and_every_mapped_character_uses_the_keyboard() {
        let keymap = us_keymap();
        // Shifted and plain characters both resolve to strokes; a string whose
        // characters all map never routes through the clipboard, so the user's
        // clipboard is untouched and a terminal's Ctrl+V quirk cannot eat it.
        assert_eq!(
            route_text(&keymap, "Aq1!"),
            TextRoute::Keystrokes(vec![
                KeyStroke { keycode: 38, column: 1 },
                KeyStroke { keycode: 24, column: 0 },
                KeyStroke { keycode: 10, column: 0 },
                KeyStroke { keycode: 10, column: 1 },
            ])
        );
        assert_eq!(
            route_text(&keymap, "a1;"),
            TextRoute::Keystrokes(vec![
                KeyStroke { keycode: 38, column: 0 },
                KeyStroke { keycode: 10, column: 0 },
                KeyStroke { keycode: 47, column: 0 },
            ])
        );
        // AltGr letters are typed by holding the AltGr key, not pasted.
        assert_eq!(
            route_text(&keymap, "aé"),
            TextRoute::Keystrokes(vec![
                KeyStroke { keycode: 38, column: 0 },
                KeyStroke { keycode: 26, column: 2 },
            ])
        );
        // An unmapped scalar cannot be synthesized: only that goes to the clipboard.
        assert_eq!(route_text(&keymap, "aq 😀"), TextRoute::Clipboard);
        assert!(plan_text(&keymap, "aq 😀").is_none());
        // A layout whose keymap maps a column-2 symbol without an AltGr key
        // cannot press it: the clipboard is the remaining route.
        let mut rows = vec![(10u8, vec![b'a' as u32, b'A' as u32, 0xe9, 0xc9])];
        let mut keysyms = Vec::new();
        for (keycode, row) in rows.drain(..) {
            let mut padded = row;
            padded.resize(4, 0);
            let _ = keycode;
            keysyms.extend(padded);
        }
        let no_altgr = Keymap::new(10, 4, keysyms);
        assert!(no_altgr.plan(0xe9).is_some());
        assert!(!no_altgr.has_modifiers_for(&[KeyStroke { keycode: 10, column: 2 }]));
        assert_eq!(route_text(&no_altgr, "aé"), TextRoute::Clipboard);
        assert!(no_altgr.has_modifiers_for(&[KeyStroke { keycode: 10, column: 0 }]));
    }

    #[test]
    fn a_key_going_down_is_a_human_press_but_a_release_is_not() {
        let idle = [0u8; 32];
        let mut pressed = [0u8; 32];
        pressed[38 / 8] |= 1 << (38 % 8);
        assert!(keymap_new_presses(&idle, &pressed));
        assert!(!keymap_new_presses(&pressed, &pressed));
        assert!(!keymap_new_presses(&pressed, &idle));
        assert!(!keymap_new_presses(&idle, &idle));
        let mut both = pressed;
        both[0] |= 1;
        assert!(keymap_new_presses(&pressed, &both));
    }

    #[test]
    fn degenerate_mapping_never_panics() {
        assert_eq!(Keymap::new(8, 0, vec![]).plan(b'a' as u32), None);
        assert_eq!(Keymap::new(8, 4, vec![b'a' as u32]).plan(b'a' as u32), None);
        // A truncated tail row (not a multiple of per_keycode) is ignored.
        let keymap = Keymap::new(10, 2, vec![b'x' as u32, b'X' as u32, b'y' as u32]);
        assert_eq!(keymap.plan(b'y' as u32), None);
        assert_eq!(
            keymap.plan(b'X' as u32),
            Some(KeyStroke { keycode: 10, column: 1 })
        );
    }
}
