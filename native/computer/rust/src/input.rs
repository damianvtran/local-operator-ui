//! Input execution cursor feedback orchestration.
//!
//! Automatically drives `CursorOverlayState` transitions for pointer and
//! keyboard actions (`click`, `double_click`, `drag`, `scroll`, `type`,
//! `paste_text`) and hides the overlay immediately on `user_interrupted`
//! or lease teardown.

use crate::backend::ResolvedAction;
use crate::cursor::CursorOverlayState;
use crate::protocol::{CursorMode, CursorStateParams};

const DEFAULT_ACTION_CURSOR_TTL_MS: u64 = 1_500;

/// Do not borrow the previous action's coordinates for a key, a wait or
/// another application's semantic work. The renderer can anchor an unpointed
/// cue to the verified window instead. Never put action text in the label.
pub(crate) fn present_action(
    cursor: &CursorOverlayState,
    action: &ResolvedAction,
    anchor: Option<crate::cursor::CursorAnchor>,
    label: Option<String>,
    control: Option<crate::backend::ControlCue>,
    completed: bool,
) -> u64 {
    use ResolvedAction::*;
    let mut ttl = DEFAULT_ACTION_CURSOR_TTL_MS;
    let (mode, point) = match action {
        Click { native_x, native_y, .. } => (CursorMode::Click, Some((*native_x, *native_y))),
        DoubleClick { native_x, native_y, .. } => (CursorMode::DoubleClick, Some((*native_x, *native_y))),
        Scroll { native_x, native_y, .. } => (CursorMode::Scroll, Some((*native_x, *native_y))),
        Drag { end_x, end_y, .. } if completed => (CursorMode::DragClosed, Some((*end_x, *end_y))),
        Drag { start_x, start_y, duration_ms, .. } => {
            ttl = duration_ms.saturating_add(ttl).min(60_000);
            (CursorMode::DragOpen, Some((*start_x, *start_y)))
        }
        Type { .. } | PasteText { .. } | Key { .. } => (CursorMode::Typing, None),
        Wait { duration_ms } => {
            ttl = duration_ms.saturating_add(500).min(60_000);
            (CursorMode::Thinking, None)
        }
        WaitUntil { .. } => (CursorMode::Thinking, None),
        AxAction { ax_op, .. } => {
            let mode = match ax_op.as_str() {
                "press" => CursorMode::Click,
                "set_value" => CursorMode::Typing,
                _ => CursorMode::Hover,
            };
            // A stable runtime identity does not make an observed rectangle
            // current. Omit an unlocated press rather than fake a click.
            let point = control.map(|c| c.point);
            let mode = if mode == CursorMode::Click && point.is_none() {
                CursorMode::Hidden
            } else {
                mode
            };
            (mode, point)
        }
    };
    cursor.apply_tracked(
        CursorStateParams {
            mode,
            x: point.map(|p| p.0 as f64),
            y: point.map(|p| p.1 as f64),
            display_id: None,
            label,
            ttl_ms: Some(ttl),
        },
        anchor,
    ).1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drives_modes_without_reusing_a_previous_point() {
        let drive_cursor_before_action = |c: &CursorOverlayState, a: &ResolvedAction| {
            present_action(c, a, None, None, None, false);
        };
        let cursor = CursorOverlayState::new_headless();

        let click = ResolvedAction::Click {
            native_x: 100,
            native_y: 200,
            button: "left".to_string(),
            modifiers: vec![],
        };
        drive_cursor_before_action(&cursor, &click);
        assert_eq!(cursor.snapshot().mode, CursorMode::Click);

        let dbl = ResolvedAction::DoubleClick {
            native_x: 110,
            native_y: 210,
            button: "left".to_string(),
            modifiers: vec![],
        };
        drive_cursor_before_action(&cursor, &dbl);
        assert_eq!(cursor.snapshot().mode, CursorMode::DoubleClick);

        let drag = ResolvedAction::Drag {
            start_x: 10,
            start_y: 20,
            end_x: 300,
            end_y: 400,
            button: "left".to_string(),
            duration_ms: 200,
            modifiers: vec![],
        };
        drive_cursor_before_action(&cursor, &drag);
        assert_eq!(cursor.snapshot().mode, CursorMode::DragOpen);
        present_action(&cursor, &drag, None, None, None, true);
        assert_eq!(cursor.snapshot().mode, CursorMode::DragClosed);
        assert_eq!(cursor.snapshot().x, Some(300.0));
        assert_eq!(cursor.snapshot().y, Some(400.0));

        let scroll = ResolvedAction::Scroll {
            native_x: 50,
            native_y: 60,
            delta_x: 0,
            delta_y: -3,
            modifiers: vec![],
        };
        drive_cursor_before_action(&cursor, &scroll);
        assert_eq!(cursor.snapshot().mode, CursorMode::Scroll);

        let typing = ResolvedAction::Type {
            text: "hello".to_string(),
        };
        drive_cursor_before_action(&cursor, &typing);
        assert_eq!(cursor.snapshot().mode, CursorMode::Typing);

        let paste = ResolvedAction::PasteText {
            text: "world".to_string(),
            keys: vec!["ctrl".to_string(), "v".to_string()],
        };
        drive_cursor_before_action(&cursor, &paste);
        assert_eq!(cursor.snapshot().mode, CursorMode::Typing);

        assert_eq!(cursor.snapshot().x, None);
        assert_eq!(cursor.snapshot().y, None);
    }
}
