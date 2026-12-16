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

/// Apply the appropriate cursor feedback state immediately before dispatching
/// an input action to the platform backend.
pub fn drive_cursor_before_action(cursor: &CursorOverlayState, action: &ResolvedAction) {
    match action {
        ResolvedAction::Click {
            native_x, native_y, ..
        } => {
            cursor.apply(CursorStateParams {
                mode: CursorMode::Click,
                x: Some(*native_x as f64),
                y: Some(*native_y as f64),
                display_id: None,
                label: None,
                ttl_ms: Some(DEFAULT_ACTION_CURSOR_TTL_MS),
            });
        }
        ResolvedAction::DoubleClick {
            native_x, native_y, ..
        } => {
            cursor.apply(CursorStateParams {
                mode: CursorMode::DoubleClick,
                x: Some(*native_x as f64),
                y: Some(*native_y as f64),
                display_id: None,
                label: None,
                ttl_ms: Some(DEFAULT_ACTION_CURSOR_TTL_MS),
            });
        }
        ResolvedAction::Drag {
            start_x,
            start_y,
            duration_ms,
            ..
        } => {
            // Open hand at drag origin before mouse-down; transitions to `drag_closed`
            // as the drag reaches the destination.
            cursor.apply(CursorStateParams {
                mode: CursorMode::DragOpen,
                x: Some(*start_x as f64),
                y: Some(*start_y as f64),
                display_id: None,
                label: None,
                ttl_ms: Some(duration_ms.saturating_add(DEFAULT_ACTION_CURSOR_TTL_MS).min(60_000)),
            });
        }
        ResolvedAction::Scroll {
            native_x, native_y, ..
        } => {
            cursor.apply(CursorStateParams {
                mode: CursorMode::Scroll,
                x: Some(*native_x as f64),
                y: Some(*native_y as f64),
                display_id: None,
                label: None,
                ttl_ms: Some(DEFAULT_ACTION_CURSOR_TTL_MS),
            });
        }
        ResolvedAction::Type { .. } | ResolvedAction::PasteText { .. } => {
            let current = cursor.snapshot();
            cursor.apply(CursorStateParams {
                mode: CursorMode::Typing,
                x: current.x,
                y: current.y,
                display_id: current.display_id,
                label: None,
                ttl_ms: Some(DEFAULT_ACTION_CURSOR_TTL_MS),
            });
        }
        ResolvedAction::Wait { duration_ms } => {
            let current = cursor.snapshot();
            cursor.apply(CursorStateParams {
                mode: CursorMode::Thinking,
                x: current.x,
                y: current.y,
                display_id: current.display_id,
                label: None,
                ttl_ms: Some(duration_ms.saturating_add(500).min(60_000)),
            });
        }
        ResolvedAction::Key { .. }
        | ResolvedAction::AxAction { .. }
        | ResolvedAction::WaitUntil { .. } => {}
    }
}

/// Update or hide the cursor overlay immediately after an input action finishes.
pub fn drive_cursor_after_action(
    cursor: &CursorOverlayState,
    action: &ResolvedAction,
    error_code: Option<&str>,
) {
    if error_code == Some("user_interrupted") {
        cursor.hide();
        return;
    }

    if error_code.is_none() {
        if let ResolvedAction::Drag { end_x, end_y, .. } = action {
            cursor.apply(CursorStateParams {
                mode: CursorMode::DragClosed,
                x: Some(*end_x as f64),
                y: Some(*end_y as f64),
                display_id: None,
                label: None,
                ttl_ms: Some(DEFAULT_ACTION_CURSOR_TTL_MS),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drives_modes_for_actions_and_hides_on_user_interrupted() {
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
        drive_cursor_after_action(&cursor, &drag, None);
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

        drive_cursor_after_action(&cursor, &paste, Some("user_interrupted"));
        assert_eq!(cursor.snapshot().mode, CursorMode::Hidden);
        assert!(!cursor.snapshot().visible);
    }
}
