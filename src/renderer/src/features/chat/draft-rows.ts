/**
 * The new-chat drafts the sidebar lists (§C1, UX round 2's U8).
 *
 * WHAT WAS WRONG. `⌘N` stages a fresh draft, and a draft pane's identity IS its
 * store key (`draft:<uuid>`) — so the composer's text, which is persisted under
 * that key (`conversation-input-store`'s `inputByConversation`), stayed on disk
 * and left the screen. Nothing in the product could name the key again: the
 * sidebar listed SESSIONS, and a session-less draft is not one. Two QA/UX passes
 * reproduced the loss, and it is a loss by reachability rather than by deletion,
 * which is why the fix is a row and not a rescue.
 *
 * WHY THE ROWS ARE DERIVED HERE rather than read off the drafts map where they
 * are drawn. Three conditions decide whether a draft is one of these rows, the
 * rule has to be true of the state AFTER a relaunch (where it is restored from
 * `persist` rather than built by `stageDraft`), and a rule written inline in a
 * component cannot be exercised by this repository's `node:test` suites — the
 * same argument `draftIdentityFor` and `panelIdentityFor` state in the store.
 *
 * THE THREE CONDITIONS, and what each refuses:
 *
 *  - **no `sessionId`, or that session not listed yet** — a draft that has become a
 *    session is that session, and it is already a row in this list under its own
 *    title. Listing it twice would put one conversation on screen under two names,
 *    one of them stale. The owner is read from `sessionId` OR from a
 *    `send:<sessionId>` key (a live send writes no field), and the row stands only
 *    while the session's own row is ABSENT from the list the caller is drawing
 *    (D6: no duplicate; U6: the presence that survives a lagging catalogue).
 *  - **no matching target entry** — the draft an agent/team row actually opens
 *    needs no duplicate. An independently composed draft with the same recipient,
 *    or a legacy key whose recipient changed, still needs its own `Draft:` row.
 *  - **text or a staged file** — the launch seed (`launchDraftSeed`) writes an
 *    untouched draft on every cold start, and an empty `Draft:` row would be
 *    noise. Text can also come from a send claim or refusal after the composer
 *    cleared. A new chat can have a file without text, e.g. after a bare `/team`
 *    command keeps its draft key but consumes its text. That draft still needs
 *    a row; use a localized title without exposing the file's path.
 *
 * THE TEXT COMES FROM THE INPUT STORE, or from the draft's claim, not from a
 * third place: the composer writes on every change
 * (`use-message-input`'s persistence effect), so the row's first line is one
 * keystroke behind the box, which is the same interval at which the box is the
 * truth - and `submittedText` is the press's own record of what went, kept until
 * the claim resolves.
 */
import { t } from "@shared/i18n";
import type { ChatDraft } from "@shared/store/canonical-sessions-store";
import { isTargetDraftEntry } from "./draft-target-entry";
import { notificationDraftPreview } from "./utils/notification-reply";

/**
 * A draft row's label: the title with the `Draft:` marker that states what the
 * row is. One keyed phrase with a `{title}` placeholder, so a language can place
 * or inflect the marker; the marker used to be an English prefix string glued on
 * (and stripped again by a `startsWith`, which no translated label survives).
 */
export const draftRowLabel = (title: string): string =>
	t("ui.chat.sidebar.drafts.row_label", { title });

/** The default `listedSessionIds`: a caller that lists no sessions owns no row. */
const EMPTY_LISTED_SESSIONS: ReadonlySet<string> = new Set();

/** Any non-space character; stops at the first, so cost is not the draft's length. */
const NON_BLANK = /\S/;

type DraftInput = {
	currentInput?: string;
	attachments?: readonly unknown[];
};

// Do not turn an attachment staged on an ordinary session into a draft row.
const hasDraftFiles = (key: string, input: DraftInput | undefined): boolean =>
	key.startsWith("draft:") && (input?.attachments?.length ?? 0) > 0;

/**
 * One row the sidebar draws.
 *
 * `text` is carried beside `label` so a caller can render the whole thing (a
 * tooltip, an accessible name) without re-reading the input store, and so the
 * suite can assert the two are the same draft.
 */
export type DraftRow = {
	key: string;
	label: string;
	/** The label without the `Draft:` marker (see `discardDraftLabel`). */
	title: string;
	text: string;
	/**
	 * Whether this row's send hop is LIVE (`ChatDraft.pending`): a create or a
	 * message still on the wire, with nothing decided yet.
	 *
	 * WHY THE ROW CARRIES IT (UX round 1's U2, remediation): the discard acts are
	 * inapplicable in exactly this state — a press that removes the row while the
	 * send goes on to land is a "discard" followed by a silent send — and the
	 * sidebar disables them from this field rather than re-deriving the predicate
	 * (the same one-place rule the row's `text` states above). A FAILED claim is
	 * not pending and stays discardable.
	 */
	pending: boolean;
};

/**
 * The first line of a draft, as the row's own words.
 *
 * FIRST LINE rather than the whole draft: a message is a paragraph, and a row is
 * one 30px line. Leading blank lines are skipped rather than trimmed into
 * nothing, because a draft that opens with a newline is a real shape (paste, or
 * a deliberate paragraph break) and rendering it as an empty row would read as a
 * lost draft — the defect these rows exist to answer.
 */
export const draftRowTitle = (text: string): string => {
	const line = text.split("\n").find((part) => part.trim().length > 0) ?? "";
	const trimmed = notificationDraftPreview(line.trim());
	// The cap is the row's own: the label is drawn with `truncate`, and cutting
	// here as well keeps the DOM string (and every accessible name built from it)
	// the same length as what is on screen, so a screen reader does not read out
	// four hundred characters the eye never sees.
	const CAPPED = 48;
	return trimmed.length > CAPPED
		? `${trimmed.slice(0, CAPPED).trimEnd()}…`
		: trimmed;
};

/**
 * The accessible name - and the tooltip, which is the same string in both
 * channels the way the session rows' acts do it - for a draft row's discard
 * control.
 *
 * THE ACTION, NEVER THE STATE (the archive control's rule, one control over),
 * and it takes the row's TITLE, not its label: `Draft: ` is what the label
 * already says the row IS, so echoing it would have the control read "Discard
 * draft “Draft: …”" - the noun twice, which is the kind of stutter that makes a
 * screen-reader pass feel unfinished. Taking the title (`DraftRow.title`)
 * instead of stripping a prefix off the label is what keeps this correct in a
 * language whose marker is not a prefix.
 */
export const discardDraftLabel = (title: string): string =>
	t("ui.chat.sidebar.drafts.discard_label", { title });

/**
 * The position a discard should hand the caret to, computed from the keys as
 * they stood BEFORE the write.
 *
 * WHY THIS IS A FUNCTION RATHER THAN AN EXPRESSION IN THE HANDLER (agent review
 * round 1's R2 = design round 1's D2). The handler's own version read the index
 * of the button it was handed among the rows' `[data-draft-row]` elements — and
 * that button carries `data-draft-discard`, so the index was always -1, the
 * clamp always `0`, and deleting the third draft dropped the reader at the TOP
 * of the list (measured on the built app; the suite that "pinned" it asserted
 * the expression's shape rather than its arithmetic). THE KEY IS THE ONLY SAFE
 * IDENTITY here — rows reorder under the write — and the number returned is the
 * position in the AFTER list the caret should take: the removed row's own
 * index, so the row that slides up gets focus. A key that is no longer there
 * (already discarded) reads as position 0, which the caller clamps against
 * whatever remains.
 */
export function discardSuccessorIndex(
	keysBefore: readonly string[],
	removedKey: string,
): number {
	const at = keysBefore.indexOf(removedKey);
	return Math.max(at, 0);
}

/**
 * Every draft the sidebar should list, in the order the store holds them.
 *
 * ORDER is the drafts map's own insertion order, which `persist` round-trips:
 * a draft list has no timestamps to sort by (a draft is created by a keypress,
 * and `stageDraft` writes no clock), and inventing one would be a second fact to
 * keep true. Newest-last is what insertion order gives, and the list renders it
 * reversed for the same reason the chat list puts today above this week.
 *
 * THE SESSION ROW IS THE PRESENCE, WHEN IT EXISTS (agent review round 2's D6 and
 * UX round 2's U6, one rule with two faces). A draft that has become a session
 * is normally that session's own row: listing it again puts one conversation on
 * screen under two names, one of them labelled `Draft:` for a message that is in
 * flight - or, after a refusal, failed (D6 measured exactly that on a live send,
 * because the `send:<sessionId>` shape never writes the `sessionId` field that
 * used to refuse it). But "normally" is not "always": between a create's answer
 * and the catalogue's next paint the session row can be absent, and then the
 * draft row is the ONLY presence (U6: five attempts could not click back to a
 * chat that had just refused). So the caller states which sessions it is
 * listing, and the rule is: skip an owned draft exactly when its own session is
 * among them.
 */
export function untargetedDraftRows(
	drafts: Record<string, ChatDraft>,
	inputByConversation: Record<string, DraftInput | undefined>,
	listedSessionIds: ReadonlySet<string> = EMPTY_LISTED_SESSIONS,
): DraftRow[] {
	const rows: DraftRow[] = [];
	for (const [key, draft] of Object.entries(drafts)) {
		/*
		 * The conversation this draft belongs to, whichever way its key spells it
		 * (`draftBelongsToSession` states the same pair in the store): a staged
		 * draft learns `sessionId` at the create's answer, while the live-send shape
		 * `send:<sessionId>` carries the id in the key alone.
		 */
		const owner =
			draft.sessionId ??
			(key.startsWith("send:") ? key.slice("send:".length) : undefined);
		if (owner && listedSessionIds.has(owner)) continue;
		const input = inputByConversation[key];
		const typed = input?.currentInput ?? "";
		/*
		 * THE CLAIM'S TEXT IS THE FALLBACK (design review round 1, D3). The composer
		 * clears at the press, and this row used to clear with it - so the chat lost
		 * its only sidebar presence for the whole create hop, and a create that died
		 * in that window left the conversation unreachable from the list entirely
		 * (UX round 1, U2). `submittedText` is kept on the draft until the claim
		 * resolves, so the row can state what is in flight.
		 *
		 * AND THE RESOLUTION'S OWN RECORD IS THE THIRD (UX round 2, U6, measured on
		 * the refusal frame): `resolveHeldFromServer` clears `submittedText` when it
		 * writes `undelivered`, and this rule then found no text at all - so the
		 * just-refused chat vanished from the list at exactly the moment a reader
		 * looks for it, which is U6's five attempts. `undelivered.text` is the same
		 * string the ROW paints from (`resynthesisePendingSend`'s resolved arm), so
		 * the list and the row read one source rather than two.
		 */
		const text = NON_BLANK.test(typed)
			? typed
			: (draft.submittedText ?? draft.undelivered?.text ?? "");
		const hasText = NON_BLANK.test(text);
		if (!hasText && (owner || !hasDraftFiles(key, input))) continue;
		if (isTargetDraftEntry(drafts, key)) continue;
		const title = hasText ? draftRowTitle(text) : t("ui.chat.header.new_chat");
		rows.push({
			key,
			label: draftRowLabel(title),
			title,
			text,
			pending: draft.pending === true,
		});
	}
	return rows.reverse();
}

/**
 * Which conversation keys have text and/or a staged draft file, as ONE string.
 *
 * WHY THIS EXISTS (composer typing perf, 2026-11-23). The sidebar used to
 * subscribe to the whole `inputByConversation` map, and the composer writes a
 * new map on EVERY keystroke, so the whole ~11k-line `ChatSidebar` and its row
 * tree re-rendered per keypress: measured on the new-chat splash at 4x CPU
 * throttle (Storybook rig, 120 rows), 12-15 ms of sidebar commit per keystroke,
 * ~70% of each keystroke's React work, enough to starve the helix's frames.
 * The row list needs presence, not the words or files themselves. Keep separate
 * bits: clearing text with a file still staged keeps the row, but its title must
 * switch to the fallback. `liveDraftRow` paints edits within non-blank text.
 *
 * A string rather than an array makes Zustand's default `Object.is` hold across
 * keystrokes and changes within a non-empty attachment list. NUL cannot occur
 * in a key.
 */
export function draftInputPresence(
	inputByConversation: Record<string, DraftInput | undefined>,
): string {
	let presence = "";
	for (const [key, row] of Object.entries(inputByConversation)) {
		// Not `trim()`, which would copy the whole draft per keystroke.
		const hasText = !!row?.currentInput && NON_BLANK.test(row.currentInput);
		const hasFiles = hasDraftFiles(key, row);
		if (hasText || hasFiles)
			presence += `${hasText ? 1 : 0}${hasFiles ? 1 : 0}${key}\0`;
	}
	return presence;
}

/**
 * The row's title as the typed draft says it NOW, or `null` when the typed text
 * is blank (the row then shows the fallback `untargetedDraftRows` chose).
 *
 * The per-row subscriber selects this rather than the raw text, so a keystroke
 * past the title's 48-character cap, or on a later line, re-renders nothing.
 */
export const typedDraftTitle = (typed: string | undefined): string | null =>
	typed && NON_BLANK.test(typed) ? draftRowTitle(typed) : null;

/**
 * `row` with its words brought up to the live typed title, the same rule
 * `untargetedDraftRows` applies (typed text wins over the claim's fallback).
 * Returns `row` itself when nothing changed, so a memo keyed on it holds.
 */
export function liveDraftRow(
	row: DraftRow,
	typedTitle: string | null,
): DraftRow {
	if (typedTitle === null || typedTitle === row.title) return row;
	return { ...row, title: typedTitle, label: draftRowLabel(typedTitle) };
}

/**
 * The sessions whose row says `Not sent yet`: a draft that has learned its
 * session id and whose send hop is NOT live.
 *
 * WHY `pending` IS EXCLUDED (send smoothness, 2026-11-11): every new chat's
 * first send holds its draft (with the created session's id) until the send
 * completes, so without this term the sidebar drew `Untitled chat · Not sent
 * yet` for the ~150 ms between the create's answer and the completion - an
 * intermediate entry between the draft row and the conversation's own row, for
 * a message that was in fact being sent. The suffix is for a claim that settled
 * without a completed send (a failed or refused first send). The sidebar's
 * `forkable` deliberately keeps the wider set: a session mid-first-send has
 * nothing to clone yet.
 */
export function unsentSessionIds(
	drafts: Record<string, ChatDraft>,
): Set<string> {
	const out = new Set<string>();
	for (const draft of Object.values(drafts))
		if (
			draft.sessionId &&
			draft.pending !== true &&
			draft.earlyAdmitted !== true
		)
			out.add(draft.sessionId);
	return out;
}

/**
 * The title an UNSENT session's sidebar row wears, by session id.
 *
 * A failed first send created the conversation but never admitted the message,
 * so the owner has no title for it and the row fell back to "Untitled chat" -
 * the operator's 2026-12-25 report: two look-alike "Untitled chat" husks, two
 * minutes apart, naming nothing. The draft still holds the message it failed
 * to send (`submittedText`, or the resolution's `undelivered.text`), so the row
 * can state what it is: the SAME `Draft: <first line>` label a draft row wears
 * (`draftRowLabel` / `draftRowTitle`), on the same rule that puts a draft in
 * the list at all. It is presentation only - nothing is written to the
 * session's title, and the real one replaces it as soon as the owner names the
 * conversation.
 *
 * Attachments with no text (the message is the screenshot) have no title to
 * state, so they keep the existing untitled fallback; they still carry the
 * `Not sent yet` mark (`unsentSessionIds`) and their failed row's controls.
 */
export function unsentSessionTitles(
	drafts: Record<string, ChatDraft>,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const draft of Object.values(drafts)) {
		if (
			!draft.sessionId ||
			draft.pending === true ||
			draft.earlyAdmitted === true
		)
			continue;
		const text = draft.submittedText ?? draft.undelivered?.text ?? "";
		if (!NON_BLANK.test(text)) continue;
		out[draft.sessionId] = draftRowLabel(draftRowTitle(text));
	}
	return out;
}

/**
 * Which conversation row the sidebar marks current.
 *
 * WHY THE DRAFT'S SESSION (send-path design round 1, D3): a new chat's first
 * send lists the created session's row from the create's answer, while the
 * draft stays active until the send completes. Marking only `selectedConversation
 * && !activeDraftKey` painted that new row unselected for ~125 ms - and the
 * `New chat` item still selected - before both swapped. The pane is already
 * showing that session (`panelSessionIdOfView`), so the row it lists is the
 * current one from its first commit. Before the create answers, only the
 * active draft can claim its pending first-send row, never a stale route.
 */
export function currentSessionRowId(
	activeDraftKey: string | null,
	drafts: Record<string, ChatDraft>,
	selectedConversation: string | undefined,
	firstSendRowId?: string,
): string | undefined {
	if (!activeDraftKey) return selectedConversation;
	const draft = drafts[activeDraftKey];
	return draft && (draft.sessionId ?? firstSendRowId);
}

/**
 * Whether the `New chat` item is the current one: an active untargeted draft
 * that has not yet created its conversation (once it has, `currentSessionRowId`
 * hands the mark to that conversation's row in the same commit).
 */
export function newChatCurrent(
	activeDraftKey: string | null,
	drafts: Record<string, ChatDraft>,
): boolean {
	if (!activeDraftKey) return false;
	const draft = drafts[activeDraftKey];
	return !draft?.target && !draft?.sessionId;
}
