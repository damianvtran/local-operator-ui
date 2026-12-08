/**
 * Conditional focus restoration helper for composer-adjacent interactive blocks.
 *
 * When a focused control inside a transient status/callout block unmounts
 * while the block no longer holds focus, the browser drops focus to `<body>`;
 * restoring focus to the composer keeps keyboard flow anchored without
 * stealing focus when the user moved elsewhere.
 */
export const shouldRestoreComposerFocus = (
	previouslyFocused: { isConnected: boolean } | null,
	rowHoldsFocus: boolean,
): boolean =>
	previouslyFocused !== null &&
	!previouslyFocused.isConnected &&
	!rowHoldsFocus;
