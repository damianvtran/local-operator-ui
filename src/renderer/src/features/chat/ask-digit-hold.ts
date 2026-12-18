/**
 * Marker placed on `<MessageInput>`'s `<textarea>` whenever a non-ordinary
 * composition mode is active (inline reply, dictation, IME, credential capture
 * / secret confirm, `/btw` aside, staged attachments/replies, or completion
 * popup) even while `value` is empty, so `<AskBar>` external digit shortcuts
 * stand down and never hijack an active composer workflow.
 *
 * Kept in its own zero-import leaf module so `<MessageInput>` and
 * `ask-bar-model.ts` share one spelling without pulling `composer-field.ts`'s
 * wider importer graph into affected-test runs.
 */
export const COMPOSER_ASK_DIGIT_HOLD_ATTR = "data-lo-composer-ask-digit-hold";
