import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	PRIVATE_DIR_MODE,
	PRIVATE_FILE_MODE,
	readJson,
	writeJsonAtomic,
} from "./atomic-json";
import {
	isCallbackUrl,
	maskCallbackText,
	pageStateCarriesCallback,
} from "./callback-url";
import type { TabOwner, TabRecord } from "./registry";

/**
 * Tab restore across restarts: the file, and the rules for reading it back.
 * Design: docs/design/ui-browser-tab.md 7.1 (the mechanism), 7.2 (where the
 * session state is stored), 7.3 (a restored tab and a stale agent handle).
 *
 * WHY this file exists at all: the operator asked for a browser "similar to my
 * personal browser", and Electron 44 ships a real mechanism for it —
 * `navigationHistory.restore({entries, index})`, documented as a best effort to
 * restore "not just the navigation stack but also the state of the individual
 * pages — for instance including HTML form values or the scroll position". A
 * hand-rolled "remember the URL" would lose the per-tab history depth and the
 * scroll position, which are the two things a restored tab is for.
 *
 * WHY the file is NOT inside the Chromium profile: the profile is what a user
 * clears when they want to log out of everything ("clear cookies and site
 * data"), and this file is policy plus convenience. Keeping them apart is what
 * lets "clear browsing data" and "forget my tabs" stay separate actions with
 * separate consequences (design 5.4, 7.2).
 *
 * THE ONE RULE THAT MUST NOT BE GOT WRONG (design 7.3, and the reason the
 * reader below is as suspicious as it is): a surface nonce is NEVER re-issued
 * across a restart. Every restored tab is created with a fresh `tabId` and NO
 * nonce, and is `owner: "user"` regardless of what it was before. So a session
 * that survives an app restart holds `ui:<oldTabId>:<oldNonce>`, its next
 * action fails the handle check, and the existing `tab_closed` → re-`open`
 * recovery applies — with no special-case code anywhere. Reading a stale nonce
 * back off disk and re-granting drive authority to whoever wrote the file is
 * precisely the fail-open the capability model exists to prevent, and this file
 * sits in `userData` where anything on the machine can read it. That is also why
 * NOTHING here reads or writes a nonce at all: the field does not exist in the
 * schema, so it cannot be restored by accident.
 */

/** The session file, beside the approvals store and the extensions directory. */
export const SESSION_FILENAME = "session.json";

/**
 * The largest session file this reader will parse at all.
 *
 * A file this size is already ~30x the biggest honest one (twenty tabs with fifty
 * entries each of a long URL), so refusing it costs a real user nothing and stops
 * the reader before `readJson` pulls an unbounded string into memory. The check is
 * on the file's SIZE rather than on its contents because the whole point is not to
 * read it: `session.json` lives in `userData`, so whatever is in that path is an
 * input this process did not write and must not trust (review round 1, R5).
 */
export const MAX_SESSION_FILE_BYTES = 4 * 1024 * 1024;

/**
 * How many tabs one restore pass may allocate.
 *
 * A CAP EXISTS HERE AND NOWHERE ELSE ON THIS PATH, and design 6.5's "a user
 * opening a dozen tabs is their business" is why: a tab the operator opened is
 * their own resource to spend, while a restore is the opposite case — the app
 * spends that memory *at startup*, once per entry in a file anything on the machine
 * can write, before the host has served a single request. So this bounds the one
 * path where the app, not the user, decides how many real `WebContents` and
 * offscreen raster surfaces to create.
 *
 * It is NOT a claim that the operator's tabs are unbounded, which is how the
 * earlier wording here ("6.5 leaves user tabs uncapped") read: a page in one of
 * those tabs may not spawn tabs without limit (`MAX_USER_LINK_TABS_PER_VIEW`,
 * `popups.ts`), nor spawn them from a link tab at all. 6.5's sentence is about
 * tabs the OPERATOR opens, and a page's loop is not one of those. Twenty is
 * comfortably above a real session and small enough that the worst case is a
 * bounded startup, not a slow one.
 */
export const MAX_RESTORED_TABS = 20;

/**
 * History depth kept per restored tab.
 *
 * The stack is restored for its depth and its page state (design 7.1), but depth
 * is per-tab memory the user never asked to spend twice: a single tab can carry
 * thousands of entries after a session of browsing. Fifty is deeper than a user
 * reaches by hand and still bounds one tab to fifty URLs.
 */
export const MAX_RESTORED_ENTRIES = 50;

/** The longest URL this reader will restore. Longer than any real address, short
 * enough that a stack of them cannot be the reason a file is huge. */
export const MAX_RESTORED_URL_CHARS = 2048;

/**
 * The largest `pageState` blob kept for one entry.
 *
 * Chromium's page state - scroll position and form values - is base64, and it is
 * dropped rather than truncated when it exceeds this: half a serialised state is
 * not a partial restoration, it is a corrupt one. Dropping it costs the scroll
 * position of that one entry and leaves the URL, which is the part that makes the
 * tab restorable at all.
 */
export const MAX_RESTORED_PAGE_STATE_CHARS = 256 * 1024;

/** Re-exported so a test asserts the mode this module intends rather than a
 * number copied into the test. Both files sit under the same 0700 directory. */
export const SESSION_FILE_MODE = PRIVATE_FILE_MODE;
export const SESSION_DIR_MODE = PRIVATE_DIR_MODE;

/** One entry of a restored navigation stack.
 *
 * `pageState` is Chromium's own base64 page state — the scroll position and the
 * form values — passed back verbatim. This module never interprets it. */
export interface PersistedEntry {
	url: string;
	title?: string;
	pageState?: string;
}

/** One restored tab.
 *
 * NO `nonce` and NO `handedTo` (design 7.2, 7.3): a restore always comes back
 * `user`-owned in the REGISTRY, because re-granting drive authority to
 * whoever's token was on disk is the fail-open the capability model exists to
 * prevent.
 *
 * `owner` IS NOT DIAGNOSTICS ANY MORE (2026-09-29). It now decides
 * restorability: `readSession` skips an agent-owned row that was not the active
 * tab at the capture that wrote it, which is what ends the accumulation of
 * abandoned agent tabs across restarts (the localhost cruft the operator's
 * strip collected). Two properties of the rule are load bearing enough to
 * state here:
 *
 * - THE HAND-OVER EXCEPTION: a USER tab sitting under hand-over at the quit is
 *   `owner: "agent"` in the registry (`registry.handOver`), so `captureTabs`
 *   writes such a row as `user` - otherwise the skip would lose the user's own
 *   tab. The row records who owns the TAB, not who held its handle, and "who
 *   owns the tab" is the owner pinned BEFORE the hand-over (`TabRecord.handed-
 *   From`), not `handedTo`: an AGENT tab re-handed to a second session also
 *   carries `handedTo`, and writing that one as the user's would launder agent
 *   cruft past the sweep (round-1 m-2).
 * - THE LAUNDERING BOUNDARY: only a row written by a quit that still saw the
 *   tab as agent-owned can be caught. A restored tab is created `user`-owned,
 *   so one capture after a restore rewrites the row as `user` and it is
 *   indistinguishable from a tab the user opened. The fix is forward-looking:
 *   it stops feeding the file; rows already laundered by earlier cycles are not
 *   recovered by an owner check.
 */
export interface PersistedTab {
	owner: TabOwner;
	active: boolean;
	/**
	 * THE TAB THIS ROW DESCRIBES WAS SHOWING A LOAD FAILURE WHEN IT WAS LAST
	 * CAPTURED, so `readSession` SKIPS the row rather than re-creating a dead
	 * end on the next launch (the accumulation this fixes: a failed tab used to
	 * be persisted like any other, re-restored, re-persisted - forever, until a
	 * user closed it by hand).
	 *
	 * ADDITIVE AND VERSION-1: absent means "restore as before", an old reader
	 * ignores it, and `captureTabs` writes it ONLY while the host has a recorded
	 * failure for the tab. A later successful load clears the host's failure
	 * (`host.clearLoadFailure`), so the next capture omits the field and the row
	 * is restorable again - the flag is a statement about the capture, not a
	 * verdict on the tab.
	 */
	lastLoadFailed?: true;
	entries: PersistedEntry[];
	activeIndex: number;
}

export interface BrowserSessionFile {
	version: 1;
	tabs: PersistedTab[];
}

/** How long a burst of tab changes is coalesced before it hits the disk. Long
 * enough that a page's redirect chain writes once, short enough that a crash a
 * second after a navigation still restores the tab. */
export const WRITE_DEBOUNCE_MS = 500;

/** Whether an entry may be restored: http(s) only, on a PARSED url.
 *
 * Deliberately stricter than `getAllEntries()`: a stack can carry `about:blank`
 * (what a new tab starts on) and, on a hostile page, something exotic whose only
 * purpose is to be reached again after a restart. The view's own `will-navigate`
 * refuses the same set (design 11.6), so this is the same policy applied one
 * layer earlier — a restore is a navigation, and it does not get to skip the
 * scheme rule by arriving from a file. */
function restorable(entry: PersistedEntry): boolean {
	if (typeof entry.url !== "string") return false;
	if (entry.url.length > MAX_RESTORED_URL_CHARS) return false;
	try {
		const url = new URL(entry.url);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * Take sign-in callbacks out of one stack before it is persisted or restored,
 * and re-derive the active index against what survives.
 *
 * WHY (`callback-url.ts`): a tab that signed in has the callback in its stack -
 * `?code=…&state=…` or `#access_token=…` - and this file is written to disk and
 * replayed on the next launch. Three things can carry the secret, so three
 * rules:
 *   - an entry whose URL is a callback is DROPPED, not masked: a masked URL
 *     restored as a Back target would navigate to a broken callback, and the
 *     real one keeps the grant on disk (the history store makes the same call);
 *   - a surviving entry's title is masked (an untitled page's title is its URL);
 *   - a surviving entry's `pageState` is dropped when it embeds a callback URL.
 *     Chromium serialises the entry's referrer there, and the page a callback
 *     led to often has the callback as its referrer. The entry itself is kept,
 *     exactly as `boundPageState` keeps an entry whose state is too large.
 *
 * The index maps like `saneTab`'s: the count of surviving entries before the
 * recorded one, bounded to the list, so a dropped active callback lands on its
 * neighbour. Nothing else about the stack changes, and an entry with nothing
 * to scrub is returned as the same object, so an ordinary stack is written
 * byte-for-byte as before. Persisted copies only: the caller's live
 * navigation history is never modified.
 */
export function scrubCallbackEntries<T>(
	entries: readonly T[],
	activeIndex: number,
): { entries: T[]; activeIndex: number; changed: boolean } {
	let changed = false;
	let kept = 0;
	let keptBefore = 0;
	const out: T[] = [];
	entries.forEach((entry, index) => {
		const record =
			entry && typeof entry === "object"
				? (entry as unknown as PersistedEntry)
				: null;
		if (record && typeof record.url === "string" && isCallbackUrl(record.url)) {
			changed = true;
			return;
		}
		if (index < activeIndex) keptBefore += 1;
		kept += 1;
		if (!record) {
			out.push(entry);
			return;
		}
		const title =
			typeof record.title === "string"
				? maskCallbackText(record.title)
				: record.title;
		const taintedState =
			typeof record.pageState === "string" &&
			pageStateCarriesCallback(record.pageState);
		if (title === record.title && !taintedState) {
			out.push(entry);
			return;
		}
		changed = true;
		const { pageState: _state, ...rest } = record;
		out.push({
			...rest,
			...(title === undefined ? {} : { title }),
			...(taintedState || record.pageState === undefined
				? {}
				: { pageState: record.pageState }),
		} as unknown as T);
	});
	if (!changed) return { entries: [...entries], activeIndex, changed };
	return {
		entries: out,
		activeIndex: Math.max(0, Math.min(keptBefore, kept - 1)),
		changed,
	};
}

/** Drop an entry's page state when it is too large to be worth carrying, keeping
 * the entry. See `MAX_RESTORED_PAGE_STATE_CHARS` for why it is dropped whole. */
function boundPageState(entry: PersistedEntry): PersistedEntry {
	if (
		typeof entry.pageState !== "string" ||
		entry.pageState.length <= MAX_RESTORED_PAGE_STATE_CHARS
	) {
		return entry;
	}
	const { pageState: _dropped, ...rest } = entry;
	return rest;
}

/**
 * Keep the deepest `MAX_RESTORED_ENTRIES` entries that still contain the entry the
 * tab was showing, and re-derive the index against what survives.
 *
 * A window around the active entry, not a prefix: a stack is restored so the user
 * can go BACK as well as land where they left off (design 7.1), and truncating to
 * the newest entries would leave the page they were on reachable only by typing it
 * in again. The quarter of the budget kept ahead of the active entry is what makes
 * Back work; the rest of the window is the way forward.
 */
function boundEntries(
	entries: PersistedEntry[],
	activeIndex: number,
): { entries: PersistedEntry[]; activeIndex: number } {
	if (entries.length <= MAX_RESTORED_ENTRIES) return { entries, activeIndex };
	const historyKept = Math.floor(MAX_RESTORED_ENTRIES / 4);
	const start = Math.max(
		0,
		Math.min(activeIndex - historyKept, entries.length - MAX_RESTORED_ENTRIES),
	);
	return {
		entries: entries.slice(start, start + MAX_RESTORED_ENTRIES),
		activeIndex: activeIndex - start,
	};
}

/** Sanitise one persisted tab, or null when nothing about it is restorable.
 *
 * Two things can shrink an entry list (a refused scheme, a malformed entry), so
 * the active index is RE-DERIVED rather than trusted: an index recorded against
 * a longer list would point past the end of the shorter one and Electron answers
 * `getEntryAtIndex` out of bounds with null. The entry the user was on is the one
 * worth keeping, so the index is mapped by counting the surviving entries at or
 * before it — and then bounded again by `boundEntries`, which keeps a window
 * around that entry inside the depth budget. */
function saneTab(raw: unknown): PersistedTab | null {
	if (!raw || typeof raw !== "object") return null;
	const parsed = raw as Partial<PersistedTab>;
	if (!Array.isArray(parsed.entries)) return null;
	// A file written before callbacks were scrubbed is read under the same rule
	// the writer now applies, so an old row never restores a callback (the
	// on-disk copy is rewritten by `scrubSessionFileCallbacks`).
	const scrubbed = scrubCallbackEntries<unknown>(
		parsed.entries,
		typeof parsed.activeIndex === "number" &&
			Number.isInteger(parsed.activeIndex) &&
			parsed.activeIndex >= 0
			? parsed.activeIndex
			: parsed.entries.length - 1,
	);
	const candidate: Partial<PersistedTab> = scrubbed.changed
		? {
				...parsed,
				entries: scrubbed.entries as PersistedEntry[],
				activeIndex: scrubbed.activeIndex,
			}
		: parsed;
	if (!Array.isArray(candidate.entries)) return null;
	const entries = candidate.entries
		.filter(
			(entry): entry is PersistedEntry =>
				!!entry &&
				typeof entry === "object" &&
				typeof (entry as PersistedEntry).url === "string",
		)
		.filter(restorable)
		.map(boundPageState);
	if (!entries.length) return null;
	const recorded =
		typeof candidate.activeIndex === "number" &&
		Number.isInteger(candidate.activeIndex) &&
		candidate.activeIndex >= 0
			? Math.min(
					candidate.activeIndex,
					(candidate.entries as unknown[]).length - 1,
				)
			: entries.length - 1;
	const survivorsBefore = (candidate.entries as unknown[])
		.slice(0, recorded)
		.filter(
			(entry): entry is PersistedEntry =>
				!!entry &&
				typeof entry === "object" &&
				typeof (entry as PersistedEntry).url === "string",
		)
		.filter(restorable).length;
	const bounded = boundEntries(
		entries,
		Math.min(survivorsBefore, entries.length - 1),
	);
	return {
		owner: candidate.owner === "agent" ? "agent" : "user",
		active: candidate.active === true,
		// The failed mark survives sanitisation so `readSession` can act on it; it
		// is still only ever `true` or absent, never a value a file gets to choose.
		...(candidate.lastLoadFailed === true
			? { lastLoadFailed: true as const }
			: {}),
		entries: bounded.entries,
		activeIndex: bounded.activeIndex,
	};
}

/**
 * Bound the SET of tabs one restore pass may allocate, keeping the tab the user
 * was looking at and the newest of the rest.
 *
 * TWO PROPERTIES, and both are the reason this is not a plain `.slice()`:
 *
 * - **The active tab survives.** Design 7.1 restores "which tab was the user
 *   looking at", so dropping it to hit a count would defeat the feature for the
 *   user with the most tabs - the one this cap can actually bite.
 * - **File order is preserved.** The strip is appended in creation order, and
 *   reordering the survivors to put the active tab first would shuffle the user's
 *   tab strip to make the arithmetic easier.
 */
function boundTabs(tabs: PersistedTab[]): {
	kept: PersistedTab[];
	dropped: number;
} {
	if (tabs.length <= MAX_RESTORED_TABS) return { kept: tabs, dropped: 0 };
	const activeIndex = tabs.findIndex((tab) => tab.active);
	// Indexes to keep: the active one when there is one, and the NEWEST of the
	// rest. `tabs` is in creation order, so the tail is the most recent.
	const keep = new Set<number>();
	if (activeIndex >= 0) keep.add(activeIndex);
	for (
		let index = tabs.length - 1;
		index >= 0 && keep.size < MAX_RESTORED_TABS;
		index -= 1
	) {
		keep.add(index);
	}
	const kept = tabs.filter((_tab, index) => keep.has(index));
	return { kept, dropped: tabs.length - kept.length };
}

/**
 * Whether the next launch will restore this row. THE one spelling of the rule,
 * used by the reader and by the quit-time capture's population count
 * (`commitStopCapture`): the two sides must describe the same population or the
 * refusal threshold moves with whatever the reader skips (review round 1, m-2
 * made the failed mark agree; the agent skip joined it on 2026-09-29).
 *
 * Two ways a row is skipped:
 * - `lastLoadFailed`: the tab was showing a load failure at the capture (the
 *   2026-09-28 accumulation fix);
 * - an agent-owned row that was NOT the active tab at the capture. The active
 *   carve-out keeps the one agent tab the user was plausibly looking at when
 *   they quit; everything else agent-owned is cruft the restore boundary
 *   sweeps. `PersistedTab.owner` states the hand-over exception and the
 *   laundering boundary.
 */
function restorableRow(row: PersistedTab): boolean {
	if (row.lastLoadFailed === true) return false;
	return !(row.owner === "agent" && row.active !== true);
}

/**
 * Read the restorable tabs, or an empty list.
 *
 * ONE `try`/`catch` around the whole read, and a log line rather than a throw
 * (design 7.2): "a failed restore must never block startup". A corrupt, missing
 * or future-versioned file therefore opens one blank tab, which is the same
 * state a first launch is in.
 */
export function readSession(
	path: string,
	log: (message: string) => void = () => {},
): PersistedTab[] {
	try {
		// SIZE FIRST, before `readJson` turns the file into a string. A path in
		// `userData` is writable by anything on the machine, and "how big can the
		// startup read be" must not be a number a file gets to choose (R5).
		const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
		if (size > MAX_SESSION_FILE_BYTES) {
			log(
				`[browser] ignoring ${path}: ${size} bytes is past the ${MAX_SESSION_FILE_BYTES}-byte restore budget`,
			);
			return [];
		}
		const file = readJson<BrowserSessionFile>(path);
		if (!file) return [];
		if (file.version !== 1) {
			log(
				`[browser] ignoring ${path}: version ${String(file.version)} is not one this build writes`,
			);
			return [];
		}
		if (!Array.isArray(file.tabs)) return [];
		// VALIDATE EVERY ENTRY BEFORE ANYTHING IS ALLOCATED, then bound the set. The
		// order matters: the count comes off sanitised rows, so a file of a thousand
		// unusable entries costs no view at all rather than a thousand rejects in the
		// host (R5).
		const sane = file.tabs
			.map(saneTab)
			.filter((tab): tab is PersistedTab => tab !== null);
		// TWO KINDS OF ROW ARE NOT RESTORED, EACH WITH ITS OWN COUNTED LOG LINE,
		// and both skips run AFTER sanitisation and BEFORE the cap, so a skipped
		// row neither restores nor consumes one of `MAX_RESTORED_TABS` slots, and
		// each count is the number of rows that would otherwise have come back.
		//
		// 1. A ROW FLAGGED AS FAILED (2026-09-28): a tab whose page refused to
		//    load is a dead end, and restoring it would recreate the dead end -
		//    then persist it again at quit - until a user closed it by hand.
		const unflagged = sane.filter((tab) => tab.lastLoadFailed !== true);
		const dead = sane.length - unflagged.length;
		if (dead > 0) {
			log(
				`[browser] ${dead} recorded tab(s) were showing a load failure when the session ended; not restored`,
			);
		}
		// 2. AN AGENT-OWNED ROW THAT WAS NOT THE ACTIVE TAB (2026-09-29): an
		//    agent's abandoned tab used to come back as a user tab at every
		//    launch, and each launch's capture re-wrote it, so the file (and the
		//    strip) accumulated cruft the operator could only close by hand. The
		//    active-tab carve-out keeps the ONE agent tab the user was plausibly
		//    looking at when they quit; the rest are decided here, at the restore
		//    boundary, rather than by a liveness guess at runtime (there is no
		//    safe session-death signal; see the design doc).
		const restorableRows = unflagged.filter(restorableRow);
		const agentSkipped = unflagged.length - restorableRows.length;
		if (agentSkipped > 0) {
			log(
				`[browser] ${agentSkipped} recorded tab(s) were opened by an agent and were not active at the quit; not restored`,
			);
		}
		const { kept, dropped } = boundTabs(restorableRows);
		if (dropped) {
			log(
				`[browser] restoring ${kept.length} of ${restorableRows.length} recorded tabs; the cap keeps whichever tab was active plus the newest of the rest`,
			);
		}
		return kept;
	} catch (error) {
		// Belt and braces around the belt and braces: `readJson` already swallows,
		// but a future reader added here must not be able to stop the app starting.
		log(`[browser] could not read ${path}: ${String(error)}`);
		return [];
	}
}

/**
 * Rewrite the restore file without its sign-in callbacks, once, at startup.
 *
 * THE LOAD-TIME MIGRATION for files written before `captureTabs` scrubbed
 * callbacks. `readSession` already refuses to RESTORE one, but the bytes would
 * otherwise stay on disk until the next capture replaced the file - and a
 * launch that restores nothing may not capture for a long time. It stays
 * inside version 1 (a bumped version would make an older build discard every
 * tab), and it is deliberately narrow: only `entries`/`activeIndex` of a row
 * that actually held a callback change (`scrubCallbackEntries`); every other
 * row and field - failed marks, agent rows the reader skips, page state - is
 * written back exactly as read, and a row left with no entries is removed.
 * A file with nothing to scrub is not rewritten at all. Like `readSession`,
 * it never throws: a failed migration must not stop the app starting.
 *
 * Returns whether the file was rewritten.
 */
export function scrubSessionFileCallbacks(
	path: string,
	log: (message: string) => void = () => {},
): boolean {
	try {
		const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
		if (size === 0 || size > MAX_SESSION_FILE_BYTES) return false;
		const file = readJson<BrowserSessionFile>(path);
		if (!file || file.version !== 1 || !Array.isArray(file.tabs)) return false;
		let changed = false;
		const tabs: unknown[] = [];
		for (const row of file.tabs as unknown[]) {
			const tab =
				row && typeof row === "object" ? (row as Partial<PersistedTab>) : null;
			if (!tab || !Array.isArray(tab.entries)) {
				tabs.push(row);
				continue;
			}
			const recorded =
				typeof tab.activeIndex === "number" &&
				Number.isInteger(tab.activeIndex) &&
				tab.activeIndex >= 0
					? tab.activeIndex
					: tab.entries.length - 1;
			const scrubbed = scrubCallbackEntries<unknown>(tab.entries, recorded);
			if (!scrubbed.changed) {
				tabs.push(row);
				continue;
			}
			changed = true;
			if (scrubbed.entries.length === 0) continue;
			tabs.push({
				...tab,
				entries: scrubbed.entries,
				activeIndex: scrubbed.activeIndex,
			});
		}
		if (!changed) return false;
		if (!writeJsonAtomic(path, { ...file, tabs })) {
			log(
				`[browser] could not rewrite ${path} without its sign-in callback entries`,
			);
			return false;
		}
		// A count of nothing: no URL, host or title is ever logged.
		log(`[browser] scrubbed sign-in callback values from ${SESSION_FILENAME}`);
		return true;
	} catch (error) {
		log(`[browser] could not scrub ${path}: ${String(error)}`);
		return false;
	}
}

/**
 * Whether a QUIT-TIME capture may replace the record already on disk.
 *
 * WHY A QUIT NEEDS ITS OWN RULE (QA round 2, Q3, and review round 2's B2). The
 * quit-time capture is taken while the process is coming down, and a capture taken
 * then can be SHORT for a reason that has nothing to do with the user: the views a
 * capture reads can already be destroyed (SIGTERM, an update restart, a renderer
 * crash), and a capture that saw none of them must not be mistaken for "the user
 * closed every tab". Measured, not reasoned: a SIGTERM quit left
 * `{"version":1,"tabs":[]}` in 8 of 8 runs while a window close kept the tabs.
 *
 * The rule is deliberately ONE-SIDED, because the two ways it can be wrong are not
 * symmetrical. Refusing a short capture can keep a tab the user had just closed
 * (rare - closing a tab fires its own capture, and only a quit inside that write's
 * 500 ms debounce can leave the older record on disk). Accepting one loses the
 * entire session. The rare stale tab is the cheaper mistake, and the log line says
 * which happened so support does not have to guess.
 *
 * CONSULTED BY `BrowserSessionStore.commitStopCapture` AND NOWHERE ELSE, which is
 * what makes a refusal binding: the store drops the staged capture and seals
 * itself in the same call, so no later `record()` or `flush()` can write the
 * content this function refused (review round 3, B2's MAJOR). A caller that asked
 * and then wrote anyway was the defect, so there is no longer such a caller.
 *
 * BOTH COUNTS ARE RESTORABLE ROWS (review round 1, m-2; widened 2026-09-29).
 * `readSession` excludes the rows whose tab was showing a load failure at the
 * capture AND the agent-owned rows that were not active, so the capture side
 * excludes them too: otherwise a disk record with F skipped rows shifted the
 * refusal boundary down by F while the capture side still counted those rows,
 * and the corner the reviewer measured went the wrong way - record = 5 healthy
 * + 1 skipped, quit-time capture = 4 healthy + 1 skipped was ACCEPTED (5 !< 6),
 * losing one restorable tab's recovery, where the guard's own one-sided bias
 * says refuse exactly there. The caller filters with the reader's own predicate
 * (`restorableRow` - the one spelling), so the two sides count the same thing.
 */
export function stopSnapshotDecision(
	rows: number,
	durableRows: number,
): { write: boolean; reason: string } {
	if (rows < durableRows) {
		return {
			write: false,
			reason: `the quit-time capture holds ${rows} tab(s) and the record on disk holds ${durableRows}, so the record is kept`,
		};
	}
	return {
		write: true,
		reason: `the quit-time capture holds ${rows} tab(s) and the record on disk holds ${durableRows}`,
	};
}

/**
 * Snapshot the live tabs.
 *
 * A tab whose webContents is already destroyed is SKIPPED rather than
 * substituted with an empty stack: a view between destruction and the
 * `destroyed` handler's own cleanup would otherwise be written as a blank tab,
 * which on the next launch is a tab the user never opened.
 *
 * THE ONE FALLBACK, and why it is not a skip (review round 2, B2): a tab that
 * was RESTORED from this same file has no history until its page commits, so a
 * capture taken during that window holds nothing for it. Writing that capture
 * would drop the tab — and, because a capture is taken at the start of a restore
 * and again on every quit, the loss is permanent: the row that could have brought
 * it back is what got overwritten. So a tab that has no restorable history of its
 * own falls back to the row it was restored from (`TabRecord.restoreRow`), which
 * is the same information re-emitted rather than a guess. The fallback is only
 * consulted while the tab has nothing of its own, so a commit, a user navigation
 * or an agent navigation replaces it with live state on the very next capture.
 *
 * `activeTabId` is passed in rather than read off each record because the
 * registry's active tab is one per window: "which tab was the user looking at"
 * is a property of the strip, and a per-record flag would let two records claim
 * it.
 *
 * `failedTabIds` is the host's LIVE `loadFailures` (tab ids whose last
 * navigation was refused), and it is a REQUIRED argument so a new call site
 * cannot quietly lose the failed mark. A tab in that set gets
 * `lastLoadFailed: true` on its row; every other row is written exactly as it
 * always was, which is also how a tab that later succeeds clears the mark.
 */
export function captureTabs(
	records: readonly TabRecord[],
	activeTabId: number | null,
	failedTabIds: ReadonlySet<number>,
): PersistedTab[] {
	const captured: PersistedTab[] = [];
	for (const record of records) {
		const contents = record.view.webContents;
		// A destroyed view is treated like one that has not committed yet rather than
		// skipped outright: it has no history to read, and a teardown is one of the
		// ways a view goes away without the user closing its tab (see the fallback
		// note above).
		const history = contents.isDestroyed()
			? undefined
			: contents.navigationHistory;
		// No history API means nothing to snapshot yet: a fake view in a test has
		// none, and a real view that has not committed has an empty stack.
		const live =
			history?.getAllEntries && history.getActiveIndex
				? history.getAllEntries().map((entry) => ({
						url: entry.url,
						title: entry.title,
						...(entry.pageState ? { pageState: entry.pageState } : {}),
					}))
				: [];
		// THE PERSISTED COPY LOSES ITS SIGN-IN CALLBACKS (`scrubCallbackEntries`):
		// the row is written to disk and replayed at the next launch. The map above
		// already made a copy, so the tab's live stack - and the sign-in it may be
		// in the middle of - is untouched.
		const { entries, activeIndex: liveIndex } = scrubCallbackEntries(
			live,
			Math.max(0, history?.getActiveIndex?.() ?? 0),
		);
		// THE FAILED MARK TRAVELS WITH THE ROW (see `PersistedTab.lastLoadFailed`):
		// the set is the host's live `loadFailures`, so a tab that failed and then
		// succeeds is captured without the field on the very next capture. The row
		// is still WRITTEN rather than dropped - dropping it would make the quit-time
		// capture look short to `stopSnapshotDecision` (which compares counts), and a
		// refusal there keeps the failed row on disk anyway.
		const mark = failedTabIds.has(record.tabId)
			? { lastLoadFailed: true as const }
			: {};
		// THE OWNER THE ROW RECORDS IS THE TAB'S, NOT ITS HANDLE'S — AND "THE
		// TAB'S" IS WHAT IT WAS BEFORE THE HAND-OVER (2026-09-29; key corrected in
		// round 1, m-2): a user tab sitting under hand-over at the quit is
		// `owner: "agent"` in the registry (`registry.handOver`), and `readSession`
		// skips agent rows that were not active — so writing the registry's owner
		// verbatim would LOSE THE USER'S OWN TAB at the next restore. The key is
		// `handedFrom`, the owner pinned at the first hand-over; `handedTo` alone
		// cannot stand in for it, because `handOver` also accepts an AGENT tab
		// (re-handed to a second session), and writing THAT one as the user's would
		// launder agent cruft past the sweep (round 1, m-2 — reproduced from the
		// review's own mutation). A hand-over is a live capability (nonce + session)
		// that a restore deliberately never carries (design 7.3), so the row records
		// the user's tab as the user's.
		const owner: TabOwner =
			record.handedFrom === "user" ? "user" : record.owner;
		if (entries.some(restorable)) {
			captured.push({
				owner,
				active: record.tabId === activeTabId,
				...mark,
				entries,
				activeIndex: liveIndex,
			});
			continue;
		}
		const restored = record.restoreRow;
		if (restored) {
			captured.push({
				owner,
				active: record.tabId === activeTabId,
				...mark,
				entries: restored.entries,
				activeIndex: restored.activeIndex,
			});
		}
	}
	return captured;
}

export interface BrowserSessionStoreOptions {
	/** The `userData/browser` directory: beside `approvals.json`. */
	dir: string;
	log?: (message: string) => void;
	/** The debounce, injectable so a test does not wait half a second. */
	debounceMs?: number;
	now?: () => number;
}

/**
 * The debounced writer.
 *
 * The write discipline is the one `atomic-json.ts` documents and
 * `browser_bridge/state.py:99-117` precedes (design 7.2 says to copy the pattern
 * *with its comment*): staged temp file, `rename(2)`, 0600 under a 0700
 * directory. The debounce exists because a single navigation produces several
 * events, and a redirect chain produces a dozen.
 */
export class BrowserSessionStore {
	private readonly path: string;
	private readonly log: (message: string) => void;
	private readonly debounceMs: number;
	private timer: NodeJS.Timeout | null = null;
	private pending: PersistedTab[] | null = null;
	/** Set by `commitStopCapture`: from then on this store stages nothing more. */
	private sealed = false;

	constructor(options: BrowserSessionStoreOptions) {
		this.path = join(options.dir, SESSION_FILENAME);
		this.log = options.log ?? (() => {});
		this.debounceMs = options.debounceMs ?? WRITE_DEBOUNCE_MS;
	}

	get filePath(): string {
		return this.path;
	}

	/** Record the current tabs, to be written after the debounce.
	 *
	 * A SEALED STORE IGNORES THIS (review round 3, B2's MAJOR). The stop path has
	 * already made the last write decision this process gets to make, and the
	 * capture that arrives afterwards is not a change to record: it is a view's
	 * `destroyed` handler running during teardown, which is exactly the capture
	 * that is short for a reason that is not the user's doing. Accepting it would
	 * put the refused content back in `pending` for the next `flush()` to write,
	 * which is the data loss the decision exists to prevent. The guard therefore
	 * lives here, at the only writer, rather than at the call site that happens to
	 * be running when the views die. */
	record(tabs: PersistedTab[]): void {
		if (this.sealed) return;
		this.pending = tabs;
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => this.flush(), this.debounceMs);
		// A pending write must not hold the process open: the app's lifetime is
		// decided by its window, exactly as the state file's heartbeat is.
		this.timer.unref?.();
	}

	/** Commit the quit-time capture: stage it, or refuse it and TAKE BACK what is
	 * staged. Returns the decision so the caller can log which happened.
	 *
	 * WHY THE STORE OWNS THIS, rather than the host's stop path deciding and the
	 * store writing whatever happened to be pending (review round 3, B2's MAJOR).
	 * The stop path is not the only writer of `pending`: every `notifyChanged`
	 * during teardown stages one, and the measured ordering - the views destroyed
	 * BEFORE `stop()` runs - stages a short capture first and then reaches the
	 * decision. `flush()` writes `pending` regardless of what the decision said,
	 * so a refusal that only declined to call `record()` was undone by the flush a
	 * line later: 3 rows durable, 1 row captured, decision `write: false`, 1 row on
	 * disk. Refusing and then writing the refused content is the original B2 loss
	 * through a different door. Making the decision binding means the refused
	 * capture must be dropped before anything can flush it, and the seal must
	 * outlive the call so no later capture can stage it again.
	 *
	 * WHAT IT DOES NOT DO: it does not read the capture's CONTENT, and it does not
	 * compare it against the durable rows. The rule is `stopSnapshotDecision`'s and
	 * is deliberately one-sided on a COUNT (see its comment).
	 *
	 * TWO INSTRUMENTS MEASURED THE DEFECT AND THEY DISAGREED ON SEVERITY, which is
	 * worth keeping beside the fix. The reviewer drove the shipped classes and got
	 * DATA LOSS - `durableRows 3 / atStop 1 / decision write false`, ONE row on disk,
	 * the durable three gone. The independent QA pass drove six stop cases and lost
	 * NO session across any of them, and called the same defect a write that should
	 * not have happened: "the stop logs `the record is kept`, then `flush()` writes
	 * the pending refused capture". Both descriptions are of ONE mechanism, and the
	 * difference between them is the LENGTH CONDITION: the loss needs a staged
	 * capture SHORTER than the durable record - a restored tab with no history of
	 * its own yet, or a page that never committed - which is exactly the scenario
	 * the guard exists for and not one that QA's six cases happened to open. A guard
	 * that holds only when the two lengths agree is not a guard, so this is a fix
	 * rather than a note, and the test beside it drives the length condition
	 * explicitly instead of a representative sequence. */
	commitStopCapture(rows: PersistedTab[]): { write: boolean; reason: string } {
		// RESTORABLE ROWS ON BOTH SIDES (review round 1, m-2; widened 2026-09-29):
		// `readSession` drops the flagged rows AND the non-active agent rows, so the
		// capture side drops them too (`restorableRow`) - the counts have to describe
		// the same population or the guard's threshold moves with whatever the reader
		// skips. The agent clause matters for the same reason the failed one did: a
		// durable record full of abandoned agent rows would make the capture side's
		// count look bigger than the population it protects, the decision would refuse
		// less often, and a short capture it should have refused could truncate a USER
		// tab's recovery.
		const decision = stopSnapshotDecision(
			rows.filter(restorableRow).length,
			readSession(this.path, this.log).length,
		);
		if (decision.write) {
			this.record(rows);
		} else {
			this.discard();
		}
		this.sealed = true;
		return decision;
	}

	/** Take back whatever `record()` staged, without writing it. */
	discard(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.pending = null;
	}

	/** Write now, if anything is pending. Called from the host's stop path, so a
	 * quit (or a window close, which stops the host) never loses the last change
	 * to a debounce that was still ticking. */
	flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		const tabs = this.pending;
		this.pending = null;
		if (!tabs) return;
		const file: BrowserSessionFile = { version: 1, tabs };
		if (!writeJsonAtomic(this.path, file)) {
			this.log(
				`[browser] could not write the session file at ${this.path}; tabs will not be restored`,
			);
		}
	}

	/** Drop the file. Used when the restore decision is "not this time" — the
	 * session is policy, so a user who wants it gone gets it gone. */
	clear(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.pending = null;
		try {
			// `rmSync(force)` rather than `unlinkSync`: a missing file is the state
			// this asks for, not an error worth catching.
			rmSync(this.path, { force: true });
		} catch (error) {
			this.log(`[browser] could not remove ${this.path}: ${String(error)}`);
		}
	}
}
