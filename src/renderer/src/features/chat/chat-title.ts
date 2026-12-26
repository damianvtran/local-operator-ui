/**
 * The conversation's name, resolved for the two places that must agree.
 *
 * The header a user lands on and the sidebar row they clicked are two views of
 * ONE conversation, so a click that renames the conversation is a defect, not a
 * cosmetic mismatch. It was happening for most of a real store.
 *
 * ## Why the live field is not the whole answer
 *
 * `conversation_title` on the live frontend state is the backend's JOURNALLED
 * title only — for a cold session it is whatever the last runtime checkpoint
 * carried, and empty when there is none (`AttachedSession._synthesise_cold_state`
 * plus `_restore_cold_details` in the backend). The catalogue row the sidebar
 * renders is named by a different, wider rule: `resume.session_name()` falls
 * back to the conversation's OPENING MESSAGE when nothing is journalled, and
 * that is what `sessions.list` serves as the row's name. Counted against the
 * operator's own store: of 1407 sessions, 226 carry a journalled title and 1180
 * are named from their opener alone. So the row said "Improve ask function
 * clickable options" and the header said "Untitled chat", for 1180 of 1407
 * conversations.
 *
 * ## The stand-in is DISPLAY only, and this is the constraint that matters
 *
 * An opener-derived name must never reach the wire as `conversation_title`:
 * `conversation_title_user_set` and the backend's naming errand both read that
 * field as "this conversation is already named", so writing a stand-in would
 * retire the one call that could give the conversation a real name. The
 * terminal UI already resolves exactly this tension with a provisional label
 * held beside the session rather than on it (`_provisional_name` and
 * `_restore_resumed_name` in `local_operator/tui/app.py`): "the row a user
 * picked and the tab they land on agree by construction rather than by
 * coincidence". This module is the same rule for the desktop header, and the
 * task's invariant is that one sentence.
 *
 * ## The second half: a blank live title must not destroy a known name
 *
 * The live title also flows the other way, into the catalogue row via
 * `store.upsertSession`, which merges with a plain spread — so the old
 * unconditional `title: canonical.frontend.conversation_title` wrote `""` over
 * a name the catalogue had already supplied, and the sidebar row the user had
 * just clicked rendered "Untitled chat" until the 5s list poll restored it. It
 * re-blanked on every frontend update, i.e. continuously while a turn streamed.
 * `catalogueTitleUpdate` below is that write, and it is deliberately a partial
 * row: an empty object adds NO key, which is the only way the merge can be told
 * to leave the existing name alone.
 */

import { t } from "@shared/i18n";

/**
 * What a conversation reads as before anyone has named it.
 *
 * Lives here rather than at either call site because the header and the
 * catalogue's own fallback are asserted to agree about it; the sidebar's copy
 * is left where it is (this change does not own that file's fallback).
 */
// Share the existing fallback with the transcript; resolve it at call time.
export const UNTITLED_CHAT_KEY = "ui.chat.canonical.untitled";

/**
 * A title counts as unknown when it is absent or whitespace-only.
 *
 * Whitespace matters because the two sources disagree about the empty string:
 * a journalled title is whitespace-normalised by the backend's own writer, so a
 * `"   "` arriving here means "no name", not "a name made of spaces". Without
 * this, a whitespace title would win the header and blank the row.
 */
export function isBlankTitle(title: string | null | undefined): boolean {
	return typeof title !== "string" || title.trim() === "";
}

/**
 * The text the chat header wears.
 *
 * Precedence: the draft branch first (a staged draft has no conversation yet),
 * then the live title, then the catalogue row's name, then the untitled
 * fallback. Live first is what keeps a real rename showing the moment it lands;
 * the catalogue second is what makes the header agree with the row the user
 * clicked, and it is a READ of that row — nothing here writes a name back.
 *
 * A DRAFT WITH A SESSION IS NOT A NEW CHAT (the operator's report, 2026-10-22).
 * The branch used to key on `draftKey` alone, so a staged row that had already
 * CREATED a conversation still wore "New chat with <team>" over a pane showing
 * that conversation - and, once the conversation was deleted, over the
 * missing-session notice. The header and the body were reading two facts
 * (`activeDraftKey` here, the draft's `sessionId` in `panelSessionIdOfView`) and
 * the screen said both. So the draft branch now states the new-chat sentence
 * only while the row has no conversation to name; with one, the ordinary
 * live/catalogue precedence names the conversation being shown (and a deleted
 * one still gets its remembered name from the caller's `catalogueTitle`).
 */
export function resolveChatTitle(input: {
	draftKey?: string | null;
	/** The conversation the staged row has already created, when it has one. */
	draftSessionId?: string | null;
	draftTarget?: string | null;
	/**
	 * The failed/unsent draft's own `Draft: <first line>` label, when this pane
	 * is showing a send that never landed. A first send that failed has created
	 * the conversation but the owner never named it, so without this the header
	 * (and the row it agrees with) fall to "Untitled chat" over the operator's
	 * own sentence - the 2026-12-25 report. Presentation only; a real title still
	 * wins above, and the caller passes this only while the claim is unsent.
	 */
	draftClaimTitle?: string;
	liveTitle?: string | null;
	/** Display-only name while the catalogue can still supply an opener. */
	firstSendTitle?: string;
	catalogueTitle?: string | null;
}): string {
	const { draftKey, draftSessionId, draftTarget, liveTitle, catalogueTitle } =
		input;
	if (draftKey && !draftSessionId) {
		// A pressed draft already has a sidebar identity, even while create
		// is pending. Only an unsent draft still names its target here.
		if (input.firstSendTitle) return input.firstSendTitle;
		return draftTarget
			? t("ui.chat.header.new_chat_with", { target: draftTarget })
			: t("ui.chat.header.new_chat");
	}
	if (!isBlankTitle(liveTitle)) return liveTitle as string;
	if (input.firstSendTitle) return input.firstSendTitle;
	if (!isBlankTitle(catalogueTitle)) return catalogueTitle as string;
	if (input.draftClaimTitle) return input.draftClaimTitle;
	/*
	 * A CONVERSATION THAT HAS NO NAME YET KEEPS THE DRAFT'S OWN SENTENCE (design
	 * review rounds 1 D1 and 2 D8). The create writes `sessionId` before the
	 * message is acknowledged, and the name arrives a read later - so falling
	 * straight through to `UNTITLED_CHAT` would blank the header to "Untitled
	 * chat" for exactly the window the user is watching their first send. The
	 * binding is the durable identity the header's description line already names,
	 * so it is the honest stand-in for a targeted row.
	 *
	 * AN UNTARGETED DRAFT IS "Untitled chat" FROM THE CREATE (send-path design
	 * round 1, D1c - superseding round 2's D8 "keep New chat"). Holding "New chat"
	 * past the create left the header disagreeing with the sidebar, which lists
	 * the conversation as "Untitled chat" from that very commit, and then flipped
	 * when the draft row retired ~120 ms later: two swaps the reader watched
	 * during their first send. Switching here makes it one swap, in the commit the
	 * sidebar row appears, and the retire changes nothing.
	 */
	if (draftKey && draftTarget) return draftTarget;
	return t(UNTITLED_CHAT_KEY);
}

/**
 * The title to write into the catalogue row for a live session, or nothing.
 *
 * Returns a partial row rather than a title value so that "write no title" is
 * expressible: `upsertSession` merges with `{ ...current, ...incoming }`, and a
 * key that is PRESENT with an `undefined` value still overwrites. Only the
 * absence of the key leaves the row's existing name standing, which is why the
 * empty-object case is the load-bearing one and why it is tested as a property
 * of the real store rather than of this function alone.
 *
 * There is deliberately no read of the row's own title here. The only caller
 * passes the row it is updating, so writing that value back is a no-op by
 * construction - it can never change the merged row - and a branch that cannot
 * change an answer is one the suite cannot defend (agent review round 1, F1).
 * The rule is therefore stated as what it is: a non-blank live title is written
 * so `/rename` propagates, and a blank or whitespace-only one writes nothing at
 * all, leaving whatever the catalogue already knows in place.
 */
export function catalogueTitleUpdate(input: {
	liveTitle?: string | null;
}): { title?: string } {
	const { liveTitle } = input;
	if (!isBlankTitle(liveTitle)) return { title: liveTitle as string };
	return {};
}

/**
 * The header's second line across a new chat's first send, from the press until
 * the stream states who is answering (PR #1872 QA Q4, design D6).
 *
 * The slot changes ONCE, text for text, when the identity is stated - never
 * through a progress sentence or an empty line in between. "Starting the
 * session" here was a ~3-frame flash at the press (the create answers that
 * fast), then the line went blank for the create-to-first-snapshot wait before
 * the agent/team controls replaced it; the transcript's wait line already
 * states that the session is starting. One precedence serves both stretches -
 * the press before the create answers, and this pane's created session before
 * the owner names an identity: a targeted draft names its target (held from the
 * press, so the line never goes target -> path -> target), an untargeted one
 * keeps the directory line it already wore - the owner's, then the staged one.
 *
 * Empty means the slot has nothing to say; the caller keeps its own held line
 * box for that.
 */
export function resolveFirstSendDescription(input: {
	/** The draft's bound target as the header names it, held from the press. */
	targetDisplay?: string | null;
	/** The directory the live stream (or a pending move) reports. */
	liveCwd?: string | null;
	/** The directory the draft staged for `sessions.create`. */
	stagedCwd?: string | null;
}): string {
	return input.targetDisplay || input.liveCwd || input.stagedCwd || "";
}
