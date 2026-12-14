/**
 * The composer's text field, as the surfaces that look for it identify it.
 *
 * A module of its own rather than a constant beside the component, because two
 * things that are NOT in the same file need the same name for the same element,
 * and a second copy of a selector is how one of them quietly stops matching the
 * field it means:
 *
 * - `message-input.tsx` reads it to decide whether the composer holds focus
 *   (`composerHoldsFocusUntouched`, called from `chat-page.tsx`'s layout effect,
 *   outside this component's render - which is why it is queried rather than
 *   held in a ref);
 * - `hooks/use-interrupt-on-escape.ts` reads it as the identity of the ONE field
 *   that does not own Escape for itself. Every other text field on the page
 *   (the sidebar's search, the working-directory chip's inline edit) consumes
 *   Escape without announcing it, so the escape ladder defers to them by name;
 *   deferring to the composer too would make the interrupt key unreachable from
 *   the place it is most wanted.
 *
 * A leaf module on purpose: the escape ladder is bundled on its own by
 * `scripts/interrupt-control.test.mjs`, and a selector reached through a
 * component module would drag that component's whole import graph in with it.
 *
 * THE ASK CARD AND THE REPLY CHIP ARE FOUND THE SAME WAY, and for the opposite
 * reason to the field above: their accessible names are TRANSLATED
 * (`ui.chat.asks.answer_options`, `ui.chat.reply.remove`), so a selector spelled
 * from the English value stops matching the moment the reader switches language -
 * which is what made Enter stop answering a focused option and dropped focus out
 * of the reply strip in `fr` (i18n audit, C2/C3). A `data-` marker is machine
 * identity: it is never translated, never announced, and never drifts from the
 * label a reader hears.
 */
export const COMPOSER_TEXTAREA_SELECTOR = 'textarea[aria-label="Message"]';

/**
 * The ask-options band, as the keyboard paths outside its component find it.
 *
 * `ask-options.tsx` emits the marker on the band; `chat-page.tsx` (the keyboard
 * press probe, the card-on-screen probe and the focus-restoration query) and
 * `message-input.tsx` (the first live option) read it. One spelling, one module,
 * for the reason the textarea selector is here: a second copy is how one reader
 * quietly stops finding the surface it means.
 */
export const ASK_OPTIONS_SELECTOR = "[data-ask-options]";

/**
 * A staged quote's own remove control, as the removal's focus hand-off finds it.
 *
 * `reply-preview.tsx` emits the marker beside the translated accessible name it
 * announces; the removal in `message-input.tsx` reads it to put focus on the chip
 * that takes the removed one's place. The name cannot be the handle: after a
 * locale switch it is no longer the string this module could spell.
 */
export const REPLY_CHIP_REMOVE_SELECTOR = "[data-reply-chip-remove]";

/*
 * The composer's own focus hand-off, as surfaces OUTSIDE the composer reach it.
 *
 * The transcript's Quote toolkit needs this: a press stages a quote, and the
 * reader's next act is writing the message that quote belongs to, so the press
 * has to leave the caret in the box. It cannot reach `MessageInput`'s imperative
 * handle - the toolkit is rendered by `canonical-transcript.tsx`, several
 * component boundaries away from the composer, and neither the transcript nor
 * the rows in it are given that handle - so the hand-off is registered here, in
 * the module that already exists to name this one element for the surfaces that
 * must find it without being handed it (see `composerHoldsFocusUntouched`).
 *
 * The registration carries the composer's OWN `focusInput` rather than
 * reimplementing it, because that function is the single place focus is given:
 * it also clears the "the user took the box" flag the ask gate reads. A second
 * implementation here that focused the textarea directly would leave that flag
 * set and make the next automatic hand-off think the user had moved on.
 *
 * The unscoped slot (`undefined`) belongs to the primary chat (used by
 * palette/drawer restores and standalone test harnesses). Every mounted
 * composer also registers under its own scope (`focusScope` for secondary
 * panes such as side conversations, or `conversationId` for the primary chat)
 * so addressed lookups NEVER silently fall back to the main composer when a
 * scoped pane has unmounted.
 *
 * THE SLOT CARRIES THE NODE AS WELL AS THE HAND-OFF, because a caller that
 * wants to report WHERE the caret landed has to be able to name the same
 * element it just focused (review round 1, NIT 1). A caller that queries the
 * document for a composer instead can name a DIFFERENT one - a second
 * `MessageInput` mounted by a story or a rig is enough - and then answer
 * `false` about a focus that worked. `composerField` is that name, and it is
 * deliberately a read, not a query: the registry is the only thing that knows
 * which composer this app has.
 */
type ComposerFocus = {
	give: () => void;
	field: () => HTMLTextAreaElement | null;
};
const composers = new Map<string | undefined, ComposerFocus>();
const composerFor = (scope?: string) => composers.get(scope);

/**
 * Register the composer's focus hand-off and the node it focuses; returns the
 * unregister.
 *
 * `field` is a getter rather than an element because the textarea's identity
 * changes with the pane (`SessionPanel` is keyed on the conversation) while the
 * registration is an effect keyed on the callback.
 */
export function registerComposerFocus(
	give: () => void,
	field: () => HTMLTextAreaElement | null,
	scope?: string,
): () => void {
	const registration = { give, field };
	composers.set(scope, registration);
	return () => {
		if (composers.get(scope) === registration) composers.delete(scope);
	};
}

/** The node the registered hand-off focuses, or `null` when none is registered. */
export function composerField(scope?: string): HTMLTextAreaElement | null {
	return composerFor(scope)?.field() ?? null;
}

/** Ask the mounted composer to take focus, if there is one. */
export function focusComposer(scope?: string): void {
	composerFor(scope)?.give();
}

export type InlineQuotePayload = {
	id?: string;
	text: string;
	sourceRecordId?: string;
};

type ComposerQuoteInserter = (quote: InlineQuotePayload) => void;
type FallbackQuoteInserter = (
	conversationId: string,
	quote: InlineQuotePayload,
) => void;

const quoteInserters = new Map<string, ComposerQuoteInserter>();
let fallbackQuoteInserter: FallbackQuoteInserter | null = null;

/**
 * Register the mounted composer's live inline-quote inserter for
 * `conversationId`, so quoting from the transcript or canvas inserts at the
 * user's tracked cursor position instead of appending blindly to the store.
 * Returns the unregister cleanup scoped to this registration.
 */
export function registerComposerQuoteInserter(
	conversationId: string,
	insert: ComposerQuoteInserter,
): () => void {
	quoteInserters.set(conversationId, insert);
	return () => {
		if (quoteInserters.get(conversationId) === insert)
			quoteInserters.delete(conversationId);
	};
}

/**
 * Register the store-backed fallback used by `insertQuoteIntoComposer` when no
 * live composer is mounted for `conversationId`. Kept as a registration so this
 * module stays a zero-import leaf for minimal test bundles.
 */
export function registerFallbackQuoteInserter(
	insert: FallbackQuoteInserter,
): void {
	fallbackQuoteInserter = insert;
}

/**
 * Whether a live cursor-aware composer quote inserter is currently mounted for
 * `conversationId`.
 */
export function hasComposerQuoteInserter(conversationId: string): boolean {
	return quoteInserters.has(conversationId);
}

/**
 * Insert a quote inline into `conversationId`'s composer: routes through the
 * live mounted composer (cursor-aware) when active for that conversation, or
 * falls back to the conversation input store + `focusComposer()` (unless
 * `options.focus === false`, e.g. staging into an unmounted canvas side tab so
 * `focusComposer` does not fall back to the parent chat composer).
 */
export function insertQuoteIntoComposer(
	conversationId: string,
	quote: InlineQuotePayload,
	options?: { focus?: boolean },
): void {
	const insert = quoteInserters.get(conversationId);
	if (insert) {
		insert(quote);
		return;
	}
	fallbackQuoteInserter?.(conversationId, quote);
	if (options?.focus !== false) {
		focusComposer(conversationId);
	}
}

/**
 * Whether a console `open` reveal may swap the visible conversation.
 *
 * Main downgrades `open` to `none` only when the window is unfocused; a FOCUSED
 * window can still have a caret in the composer (or a paste about to land), and
 * switching conversations unmounts that field and lets the new composer
 * self-focus, losing the draft. This is the renderer half of the same rule
 * `canRetargetWindow` applies to open-conversation requests in main: never
 * replace the conversation under someone who is typing.
 *
 * A reveal for the conversation already on screen swaps nothing, so it is always
 * allowed. The text-entry test matches the one the composer's own autofocus and
 * the dictation guard use (INPUT, TEXTAREA, plus contenteditable).
 */
export function consoleRevealMayNavigate({
	targetSessionId,
	displayedSessionId,
	activeElement,
	commandPaletteOpen,
}: {
	targetSessionId: string;
	displayedSessionId: string | null | undefined;
	activeElement: Element | null;
	commandPaletteOpen: boolean;
}): boolean {
	if (targetSessionId === displayedSessionId) return true;
	if (commandPaletteOpen) return false;
	const el = activeElement as HTMLElement | null;
	const typing =
		el !== null &&
		(el.tagName === "INPUT" ||
			el.tagName === "TEXTAREA" ||
			el.isContentEditable === true);
	return !typing;
}
