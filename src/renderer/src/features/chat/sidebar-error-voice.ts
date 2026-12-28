/**
 * ONE VOICE PER MESSAGE in the chat sidebar's list-pane error sentences.
 *
 * WHY. The sidebar states a failed list read in two places: the capabilities
 * paragraph at the top of the entities region (sentence + `Retry refresh`,
 * suffixed "Showing the last chats loaded." when the rows on screen are the
 * last-known ones) and the foot line under the chats list (the catalogue,
 * profiles and teams reads, sentence + `Retry refresh`). Under a slow server
 * both reads time out on the SAME transport deadline and carry the SAME
 * sentence - "The app waits up to 20 seconds for this read, ... Nothing was
 * read; ask again." - so the operator read it twice in one sidebar, one copy
 * at the top and one at the foot, each with its own Retry (live incident,
 * 2026-12-27 12:19 EST, host load ~90).
 *
 * §F2's rule is that one fact gets one voice on a screen; the stand-downs in
 * `chat-sidebar.tsx` already apply it to the status strip and the compatibility
 * banner, which are about WHO is on screen. This module applies the same rule
 * to the CONTENT: when both sites would state the same message, the
 * capabilities paragraph keeps the sentence (it carries the stale-list clause
 * the foot line has no room for) and the foot line stands down - and because
 * the foot's refresh is the only one that re-asks the catalogue, profiles and
 * teams, the surviving paragraph's Retry takes that refresh over. Nothing is
 * lost: a press still re-asks every read the two sites would have asked.
 *
 * A module of its own, like `sidebar-catalogue-gate.ts` next door, because the
 * decision is a pure function of two strings and a JSX condition is not
 * something a test can reach.
 */

/** What each of the sidebar's two list-pane error sites may state. */
export type SidebarErrorVoice = {
	/** The capabilities paragraph states its sentence. */
	capabilities: boolean;
	/** The foot line states its sentence. */
	foot: boolean;
	/**
	 * The foot line's sentence is the same message the capabilities paragraph
	 * already states: it stands down, and the capabilities Retry also re-asks
	 * the reads the foot line would have refreshed.
	 */
	footJoins: boolean;
};

const nonEmpty = (message: string | null | undefined): string | null => {
	const text = message?.trim() ?? "";
	return text.length > 0 ? text : null;
};

/**
 * Which site speaks, given the message each one would state (null when that
 * site has nothing to say). Two non-empty messages that read the same are ONE
 * message: the capabilities paragraph speaks it and owns the foot's refresh.
 * Any other pair keeps both sites, exactly as before.
 */
export function sidebarErrorVoice(input: {
	capabilities: string | null;
	foot: string | null;
}): SidebarErrorVoice {
	const capabilities = nonEmpty(input.capabilities);
	const foot = nonEmpty(input.foot);
	if (capabilities === null)
		return { capabilities: false, foot: foot !== null, footJoins: false };
	if (foot === null)
		return { capabilities: true, foot: false, footJoins: false };
	if (foot === capabilities)
		return { capabilities: true, foot: false, footJoins: true };
	return { capabilities: true, foot: true, footJoins: false };
}
