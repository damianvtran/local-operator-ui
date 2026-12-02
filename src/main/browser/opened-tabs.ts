/**
 * What a driven page opened, counted for the session that drives it.
 *
 * WHY THIS EXISTS. An agent's click on a `target=_blank` link, or on a button
 * whose handler calls `window.open`, changes nothing in the tab the agent is
 * driving: the new document is somewhere else. Its next snapshot is identical,
 * so it concludes the click missed and clicks again — and every retry opens
 * another child until a cap refuses them. The host has always known (it routes
 * every child in `index.ts`); it only never said so on the result of the action
 * that caused it. A result now carries `opened_tabs` when there is something to
 * say (`BrowserHost.withCooperationNotes` in `host.ts`).
 *
 * THREE COUNTS, because a page-opened child is one of three different things
 * with three different remedies, and one number cannot tell the agent which:
 *
 * - `opened`  a TAB-routed child (an opener-less link). A real registry tab the
 *             driving session's `tabs` listing shows with its handle, title and
 *             URL — that listing is the existing, deliberate route to the
 *             page-controlled detail.
 * - `held`    a WINDOW-routed child (it has an opener: a bare `window.open`, a
 *             form POST `target=_blank`). A hidden popup window nothing an agent
 *             can call reaches; it waits for the person (`user-attention.ts`).
 * - `refused` an open the host denied: the scheme, a cap, the link depth, a
 *             popup from a popup, the agent-tab limit.
 *
 * COUNTS ONLY, AND NOTHING A PAGE CONTROLS. The host's standing rule for result
 * notes (`human_activity`, `console_errors`): a child's URL and title are the
 * page's own text, and a key that inlined them would let any page write into
 * the agent's context on every result, unasked. So this module is never GIVEN a
 * URL, a title, a frame name or a disposition — its entire input is a tab id
 * (the host's own integer), a kind chosen from two literals by the host, and a
 * liveness probe that returns a boolean. `take` builds its three numbers from
 * array lengths and a counter of literal `+1`s. There is no string field to
 * leak into, and `scripts/browser-opened-tab-count.test.mjs` fails if one ever
 * reaches the key.
 *
 * `opened` AND `held` ARE READ, NOT ACCUMULATED: they count the children that
 * STILL EXIST when the result is built. A popup the page opened and closed
 * again inside the same click (a print helper, a pop-under probe), or a link
 * that turned out to be a download and whose blank tab the host removed
 * (`openPopupAsTab`), is not news — telling the agent to go look for a tab that
 * `tabs` no longer lists would send it hunting for nothing. `refused` is the
 * opposite: a refusal leaves nothing behind to probe, so it is a plain counter.
 *
 * KEYED BY THE OPENER'S TAB ID, NOT ITS DOCUMENT — the one place this departs
 * from `console_errors`, deliberately. Those counts live on the log ring and are
 * dropped by a top-level navigation commit, because an error describes a
 * document and the entries `logs` could show for it are gone. A child tab is a
 * fact about the BROWSER, not about the opener's document: it still exists
 * after the opener navigates, still occupies a slot under the agent-tab cap and
 * is still what `tabs` lists. A click that opens a tab AND navigates its own
 * tab (a "continue in a new tab, thank-you page here" checkout) is exactly the
 * case the agent most needs told, and a document-keyed counter would drop it in
 * the same click. So the only boundaries here are the ones where there is
 * nobody left to tell or the facts stopped being theirs: the opener closing
 * (its unadopted link tabs and its popup windows die with it) and the tab
 * changing hands.
 *
 * Imports nothing from Electron, like `popups.ts`: the desktop suite bundles it
 * and drives it without a runtime.
 */

/**
 * The most any one count says. `9` reads as "9 or more".
 *
 * NOT a measured bound, and not one that needs to be: it bounds a NUMBER SHOWN
 * to an agent, not a resource. One digit keeps the wire shape checkable byte for
 * byte, and nothing an agent does differs between 9 and 90 ("many opened; look
 * at `tabs`", "the page is being refused; stop clicking"). What exists is
 * bounded elsewhere and far lower: an agent's tab holds at most
 * `MAX_POPUP_CHILDREN_PER_VIEW` (4) link tabs and as many popup windows
 * (`popups.ts`), so `opened` and `held` cannot reach the cap today; only
 * `refused` — a page looping on `window.open` — can.
 */
export const OPENED_TAB_COUNT_CAP = 9;

/** The wire value of a result's `opened_tabs`. Three integers and nothing else:
 * the type has no string field on purpose (see the module comment). */
export interface OpenedTabCounts {
	opened: number;
	held: number;
	refused: number;
}

/** Which of the two things a routed child became. A literal the HOST picks from
 * its own routing decision; never derived from anything the page sent. */
export type OpenedChildKind = "opened" | "held";

interface OpenerState {
	/** One liveness probe per unreported child, per kind. The probe is all that
	 * is kept of a child: whether it still exists. */
	opened: Array<() => boolean>;
	held: Array<() => boolean>;
	refused: number;
}

/** A probe that throws reads as "gone": a destroyed Electron object can throw
 * from any accessor, and a count must never fail the result it rides on. */
function alive(probe: () => boolean): boolean {
	try {
		return probe() === true;
	} catch {
		return false;
	}
}

export class OpenedTabsLedger {
	private readonly openers = new Map<number, OpenerState>();

	private opener(tabId: number): OpenerState {
		let state = this.openers.get(tabId);
		if (!state) {
			state = { opened: [], held: [], refused: 0 };
			this.openers.set(tabId, state);
		}
		return state;
	}

	/**
	 * A child of `openerTabId` was routed. `stillExists` is asked when a result
	 * is built, and must answer from the host's own state (the registry, the
	 * window) — it is the only thing kept.
	 *
	 * BOUNDED WITHOUT A SECOND NUMBER: children that have since gone are pruned
	 * here, and once `OPENED_TAB_COUNT_CAP` live ones are waiting the count
	 * already reads "9 or more", which one more cannot change — so it is not
	 * stored. A page that opens and closes windows in a loop therefore holds at
	 * most the cap's worth of probes per opener, whatever it does.
	 */
	noteChild(
		openerTabId: number,
		kind: OpenedChildKind,
		stillExists: () => boolean,
	): void {
		const state = this.opener(openerTabId);
		const live = state[kind].filter(alive);
		if (live.length < OPENED_TAB_COUNT_CAP) live.push(stillExists);
		state[kind] = live;
	}

	/** The host denied an open from `openerTabId`. Saturates where it is stored,
	 * so a page looping on `window.open` cannot grow anything. */
	noteRefused(openerTabId: number): void {
		const state = this.opener(openerTabId);
		state.refused = Math.min(OPENED_TAB_COUNT_CAP, state.refused + 1);
	}

	/**
	 * What to tell the driving session, and forget it: reporting is what drains.
	 * Null when there is nothing to say, so a result carries no key at all in the
	 * common case. A fresh object every time — the caller spreads it into a wire
	 * result and must not be holding live state.
	 *
	 * The caller decides WHO is asking; this must only be called for a result
	 * that will actually carry the answer to the session that drives the tab,
	 * because the counts are gone afterwards.
	 */
	take(openerTabId: number): OpenedTabCounts | null {
		const state = this.openers.get(openerTabId);
		if (!state) return null;
		this.openers.delete(openerTabId);
		const counts: OpenedTabCounts = {
			opened: Math.min(OPENED_TAB_COUNT_CAP, state.opened.filter(alive).length),
			held: Math.min(OPENED_TAB_COUNT_CAP, state.held.filter(alive).length),
			refused: Math.min(OPENED_TAB_COUNT_CAP, state.refused),
		};
		return counts.opened || counts.held || counts.refused ? counts : null;
	}

	/** The opener closed, or changed hands: nobody is left to tell, or what was
	 * counted was never the new driver's to hear. */
	forget(openerTabId: number): void {
		this.openers.delete(openerTabId);
	}
}

/**
 * Whether a value is exactly what this module may put on the wire — the
 * CONSUMER's validator, restated here so the producer's tests can hold every
 * value it emits to it (`local-operator` renders nothing for anything else):
 * a plain object whose keys are within {opened, held, refused}, each a plain
 * integer in 0..`OPENED_TAB_COUNT_CAP`, and not all zero (an all-zero key is
 * never sent).
 */
export function isOpenedTabCounts(value: unknown): value is OpenedTabCounts {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return false;
	const entries = Object.entries(value as Record<string, unknown>);
	if (!entries.length) return false;
	let total = 0;
	for (const [key, count] of entries) {
		if (key !== "opened" && key !== "held" && key !== "refused") return false;
		if (
			typeof count !== "number" ||
			!Number.isInteger(count) ||
			count < 0 ||
			count > OPENED_TAB_COUNT_CAP
		)
			return false;
		total += count;
	}
	return total > 0;
}
