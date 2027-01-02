/**
 * The one chat list's sections and its relative times, as decisions rather than
 * JSX conditions.
 *
 * WHY A MODULE. The same reason `chat-sections.ts` and `sidebar-split.ts` beside
 * it give: the sidebar cannot be rendered by this repository's `node:test` suite
 * (it reads the router, the session store and the capability hooks), so a rule
 * written inline in the component is a rule no test can reach.
 * `scripts/chat-list-sections.test.mjs` drives THIS module.
 *
 * WHAT IT REPLACES (design round 1, D1). The list was two partitions the backend
 * drew - `Active chats` and `Previous chats` - under an `All chats` toggle that
 * flattened them, so a reader had four list concepts, no time anywhere, and a
 * running chat drawn as the LAST row of `Active chats`. §C1 of the chat redesign
 * specifies one list. When Unread is enabled, queued asks take
 * precedence over pins and running work. Other work keeps its own section.
 *
 *   UNREAD     direct outcomes, unresolved questions and explicit callouts.
 *   RUNNING    a turn is live or waiting on the reader. Never collapsed, no time
 *              (a running row's time is "now", which says nothing).
 *   TODAY      last moved on this local calendar day.
 *   YESTERDAY  the local calendar day before today.
 *   THIS WEEK  the five local calendar days before yesterday - today, yesterday
 *              and this section are the same seven-day window the four-bin list
 *              drew, split at midnight rather than at a rolling 24h.
 *   OLDER      everything else, including a row with no time at all.
 *
 * THE TIME BASIS (2026-09-28, the operator's report). The sections and the row
 * labels read ONE clock, and which clock is the reader's choice: `active` (the
 * default) is the transcript's activity time - the wire's `mtime`, this row's
 * `updated_at` - and `created` is the conversation's birth, the wire's
 * `created_at`. The basis is the whole of what changes through that one read
 * (`rowTimeMs`): the bin, the label AND - since 2026-10-08 - the order, so a
 * section can no longer draw a row whose label contradicts the place it sits in.
 * The operator's report - "even if I've asked an older session something today,
 * once it completes I can't see it within the today bin" - is why the basis is
 * configurable at all; the promptness half of the fix lives in the sidebar's
 * refresh, not here.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: order the rows it is given. This module
 * BUCKETS (`filter`, never `sort`) - the order the reader sees is decided before
 * this call by the ONE arrangement (`chat-sidebar-view.ts`'s `pageOrder`), which
 * reads the same clock this file's `rowTimeMs` door hands to the bins and the
 * labels. THE OLD CONTRACT SAID THE OPPOSITE - "WHAT IT DELIBERATELY DOES NOT
 * DO: re-sort", on the premise that the catalogue's arrival order WAS recency -
 * and the premise was false: the backend ranks `(tier, wake band, -created_at,
 * id)` (`session/catalog.py`), so rows arrive in CREATION order while every bin
 * and label here read the ACTIVITY clock. The operator's screenshots are that
 * pair disagreeing (`15h` drawn under `6d` inside This week), and his
 * 2026-10-08 instruction is the reversal: within every section and group the
 * rows follow the order the chosen basis implies, and the whole of that change
 * is that the arrangement may sort - this file's bucketing stays a filter.
 */

import { type WithoutParams, t } from "@shared/i18n";
import type { CanonicalSessionRow } from "@shared/store/canonical-sessions-store";
import { sidebarReadToken } from "../../../../shared/completion-attention";
import { hasBackgroundWork } from "./chat-session-subagents";
import type { FirstSend } from "./first-send-sidebar";

// View-only: a symbol prevents any owner field (including future extensions)
// from being read as a local reservation. Never write this to a catalogue row.
export const FIRST_SEND = Symbol("sidebar-first-send");
export type SidebarRow = CanonicalSessionRow & { [FIRST_SEND]?: FirstSend };

export type ChatListSection =
	| "unread"
	| "running"
	| "today"
	| "yesterday"
	| "week"
	| "older";

/**
 * Which clock the sections and the row labels read.
 *
 * `active` is the transcript's activity clock (`updated_at`, the wire's
 * `mtime`); `created` is the conversation's birth (`created_at`, the backend's
 * `session_created_at`). Both are epoch SECONDS on the wire and are converted
 * in one place (`rowTimeMs`).
 */
export type SidebarBasis = "active" | "created";

/** The bases, in the order the popover draws them. */
export const SIDEBAR_BASES: readonly SidebarBasis[] = ["active", "created"];

/** The sections in the order they are drawn. */
export const CHAT_LIST_SECTIONS: readonly ChatListSection[] = [
	"unread",
	"running",
	"today",
	"yesterday",
	"week",
	"older",
];

/**
 * The label each section prints (the component sets them in small caps).
 *
 * THE TABLE HOLDS KEYS, NOT COPY. A map of English sentences resolves at module
 * load - once, in whatever locale the renderer started in - so every section
 * heading would stay English after a language switch. Keys are resolved by `t()`
 * at the render that draws the heading, which is the only place the active
 * locale is known. The five keys are the ones the view popover already prints
 * for these sections, so the popover and the heading cannot name one section two
 * ways.
 */
export const CHAT_LIST_SECTION_LABEL: Record<ChatListSection, WithoutParams> = {
	unread: "ui.chat.sidebar_view.section.unread",
	running: "ui.chat.sidebar_view.section.running",
	today: "ui.chat.sidebar_view.section.today",
	yesterday: "ui.chat.sidebar_view.section.yesterday",
	week: "ui.chat.sidebar_view.section.week",
	older: "ui.chat.sidebar_view.section.older",
};

/**
 * The status codes that put a row under RUNNING (or elevate to Needs you when
 * the Needs you section is shown).
 *
 * `busy`, `waiting`, and `delegating` are active work. `approval` and `answer`
 * are turns stopped on the reader (Needs you Lane 0; fall back to Running when
 * Needs you is hidden). `wedged` is a runtime failing its health check, not a
 * turn error or user gate, so it stays in Running (or Pinned when pinned)
 * rather than elevating into Needs you.
 *
 * NOT `active`: the catalogue's `active` flag is its own partition, and in the
 * AFTER frames it held ten rows with completion ticks - "active" there means
 * "recently in play", not "running".
 */
export const NEEDS_YOU_STATUS_CODES: ReadonlySet<string> = new Set([
	"approval",
	"answer",
]);

export const ACTIVE_WORK_CODES: ReadonlySet<string> = new Set([
	"waiting",
	"busy",
	"delegating",
]);

export const RUNNING_CODES = new Set([
	"waiting",
	"busy",
	"delegating",
	"approval",
	"answer",
	"wedged",
]);

/**
 * Active work (excluding blocking gates and wedged): a local first-send
 * reservation, a working status code, or running background children.
 * Used to suppress Lane 3 unread-error elevation while a resumed session is
 * actively running (`catalog.py:443-463`).
 */
export function isBusyWork(row: SidebarRow): boolean {
	return (
		!!row[FIRST_SEND] ||
		ACTIVE_WORK_CODES.has(row.status?.code ?? "") ||
		hasBackgroundWork(row)
	);
}

/**
 * Running = a local first-send reservation, a live code or work still running after the turn.
 *
 * The second arm is the operator's report (2026-11-07): a session whose own
 * turn had ended but whose subagent and background job were still at work
 * filed under Today looking idle. `hasBackgroundWork` owns that fact (core's
 * `background_work` flag, gated off for a stale remote link), so the section,
 * the lane under the status cell and the tooltip clause read one predicate.
 * When the last child ends the flag and the code arrive in one frame, so the
 * row re-files to Today in the same render its lane disappears.
 */
export function isRunningRow(row: SidebarRow): boolean {
	return (
		!!row[FIRST_SEND] ||
		RUNNING_CODES.has(row.status?.code ?? "") ||
		hasBackgroundWork(row)
	);
}

/**
 * The status codes that STOP ON THE READER: a turn that cannot proceed until
 * they answer (`approval`) or a question waiting for them (`answer`).
 *
 * They are the RUNNING section's first band in the arrangement
 * (`chat-sidebar-view.ts`'s `pageOrder` lifts them above the other running
 * rows), which is the design intent the section's own header states - "it is
 * the one thing in the list they must act on, so it belongs at the top". The
 * set lives HERE, beside `RUNNING_CODES`, because `runningOrderMs` and the lift
 * must agree about which rows wait on the reader for the same reason
 * `isRunningRow` is imported by the lift rather than restated: two copies are
 * how a row comes to be lifted against one rule and keyed by another.
 */
export const STOPPED_ON_READER_CODES: ReadonlySet<string> = new Set([
	"approval",
	"answer",
]);

export function isStoppedOnReader(row: CanonicalSessionRow): boolean {
	return STOPPED_ON_READER_CODES.has(row.status?.code ?? "");
}

/**
 * The FIRST instant of the local calendar day `days` days before `now`'s.
 *
 * CALENDAR DAYS, NOT 24-HOUR STEPS (2026-11-19). This replaced
 * `startOfDay(now) - N * 24h`, which is a local midnight only on a day the
 * zone's UTC offset did not move: either side of a daylight-saving transition
 * it lands at 23:00 or 01:00 of the wrong day, so the week's outer boundary
 * filed a conversation under OLDER for an hour after the reader's own midnight
 * (and took an extra hour in autumn).
 *
 * BUILT FROM THE CALENDAR FIELDS IN ONE CONSTRUCTOR CALL, and the time of day
 * is never carried across a day arithmetic (round 1, M2). `setHours(0,0,0,0)`
 * then `setDate(d - days)` reads 00:00 as a wall-clock time to be picked, then
 * keeps it: in a zone whose clocks jump AT midnight - America/Santiago
 * 2026-09-06 goes 23:59:59 -> 01:00, and Havana and Asunción do the same - the
 * day has no 00:00, so `setHours` resolved forward to 01:00 and every later
 * cut inherited that hour. Sep 5's own midnight became 01:00 and the hour
 * before it filed as WEEK.
 *
 * The forward resolution is CORRECT for the gap day itself and must stay: that
 * day's first instant is 01:00, no instant of it precedes that, and the
 * constructor applies the offset per calendar day, so only the gap day moves
 * while its neighbours still cut at 00:00. On such a day `new Date(y, m, d, 0)`
 * and `new Date(y, m, d, 1)` are the same instant.
 */
const startOfDayOffset = (now: number, days: number): number => {
	const d = new Date(now);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() - days).getTime();
};

/**
 * The instant the chosen basis reads, in MILLISECONDS, or null for "no time".
 *
 * ONE DOOR FOR BOTH CLOCKS, because the sections, the label and (through them)
 * the popover's counts must never disagree about a row's time: `sectionOf` and
 * `relativeTime` both come through here.
 *
 * `updated_at` is SECONDS: Cloud projects proven conversation time or a
 * labelled birth before this point. For devices the wire's `mtime` is a float
 * (`SessionCatalogueRow.mtime`), mapped straight into the row
 * (`canonical-sessions-store.ts`), and `scheduled-task-dialog.tsx` reads the
 * same field the same way. `created_at` is SECONDS on the same rule. A missing
 * or non-finite value is "no time", never zero - zero is 1970 and would land
 * every such row at the bottom with a date on it.
 *
 * `created_at <= 0` is the backend's own "unknown" (`session_created_at`
 * answers `0.0` when the directory cannot be read), so on the Created basis
 * zero is refused rather than printed as 1970. `updated_at` IS HELD TO THE SAME
 * RULE (2026-10-08), and the older finiteness-only comment here was false about
 * the wire: core #2044 makes `mtime = 0.0` a real, published state - the "no
 * claim" a peer row carries when nothing readable arrived - and a desktop row
 * that read it accepted `0.0` as an instant, printed `56y` beside an untouched
 * conversation and filed it among the oldest. "No clock" is a state this door
 * refuses on BOTH bases now, so the row sorts last and prints no label instead
 * of inventing 1970.
 */
export function rowTimeMs(
	row: CanonicalSessionRow,
	basis: SidebarBasis,
): number | null {
	const seconds = basis === "created" ? row.created_at : row.updated_at;
	if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
	if (seconds <= 0) return null;
	return seconds * 1000;
}

/**
 * The row field a RUNNING row's order reads: the time of the last USER message,
 * in epoch SECONDS - the wire's `last_user_at`.
 *
 * Core supplies it on running rows. Older owners or an unreadable clock
 * still fall back to birth. For a new local conversation the press itself
 * is the first-user clock: creation and admission may finish out of order.
 */
export const LAST_USER_AT_FIELD = "last_user_at";

/**
 * The instant a RUNNING row's order reads, in MILLISECONDS, or null for none.
 *
 * WHY RUNNING ROWS ARE NOT KEYED BY ACTIVITY (the operator's clarification,
 * 2026-10-08): "across surfaces we should keep the sort of running sessions
 * stable ... otherwise they'll keep resorting every time a new message is sent
 * which we don't want ... in the running sections, it makes sense to sort based
 * on the time of the last user message, so if I send a more recent message to a
 * session that session will pop to the top ... but any responses or non-user
 * messages will not reorder those by activity." So a response landing in a
 * running chat must NOT move it; sending a message MAY. A missing user
 * clock falls back to birth, which does not move at all.
 *
 * THE READ IS TYPED THROUGH THE DECLARATION, which is the half of the link a
 * rename breaks: `CanonicalSessionRow` carries an index signature, so a read of
 * an UNDECLARED key is `unknown` - the annotation below stops compiling if the
 * store's declaration and `LAST_USER_AT_FIELD` stop naming the same field, and
 * the same refusal `rowTimeMs` applies to a zero is applied here (`last_user_at
 * <= 0` is "no claim", never 1970).
 */
export function runningOrderMs(row: SidebarRow): number | null {
	if (row[FIRST_SEND]) return row[FIRST_SEND].submittedAt;
	const lastUser: number | null | undefined = row[LAST_USER_AT_FIELD];
	const seconds =
		typeof lastUser === "number" && Number.isFinite(lastUser) && lastUser > 0
			? lastUser
			: row.created_at;
	if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
	if (seconds <= 0) return null;
	return seconds * 1000;
}

/** The resolved fleet count (or cold catalogue fallback), never the status
 * code: an approval/answer gate on its own is not a queued question. */
export function hasQueuedAsk(row: CanonicalSessionRow): boolean {
	return Number.isFinite(row.asks_open) && (row.asks_open ?? 0) > 0;
}

/**
 * Direct unread error: either a named direct error receipt (`human_unread.kind === "error"`),
 * or on legacy owners predating `human_unread`, `unseen && kind === "error"`.
 * Ambient background errors (`human_unread === null`) intentionally return false.
 */
export function isDirectUnreadError(
	row: Pick<CanonicalSessionRow, "attention">,
): boolean {
	const attention = row.attention;
	if (attention?.unseen !== true) return false;
	if (attention.human_unread !== undefined) {
		return (
			Boolean(sidebarReadToken(attention)) &&
			attention.human_unread?.kind === "error"
		);
	}
	return attention.kind === "error";
}

export type NeedsYouLane = 0 | 1 | 2 | 3;

/**
 * The priority lane a row occupies in the `Needs you` section, or `null` when
 * the row does not require user action:
 *   - Lane 0: blocking gate (`approval` / `answer`, after queued-ask derivation)
 *   - Lane 1: open queued ask (`asks_open > 0`)
 *   - Lane 2: unread high-priority agent notice (`agent_urgent_at_ms > 0`)
 *   - Lane 3: direct unread error while not actively working or wedged
 */
export function needsYouLane(row: SidebarRow): NeedsYouLane | null {
	if (isStoppedOnReader(row)) return 0;
	if (hasQueuedAsk(row)) return 1;
	if ((row.agent_urgent_at_ms ?? 0) > 0) return 2;
	// A wedged runtime is failing its health check rather than reporting a turn
	// error; keep it in Running/Pinned even if a stale prior unread error sits
	// on the row (matching TUI `and not sidebar_entry.running`).
	if (
		!isBusyWork(row) &&
		row.status?.code !== "wedged" &&
		isDirectUnreadError(row)
	) {
		return 3;
	}
	return null;
}

export function isNeedsYouRow(row: SidebarRow): boolean {
	return needsYouLane(row) !== null;
}

/** Lane-specific newest-first ordering clock for rows in `Needs you`. */
export function needsYouOrderMs(row: SidebarRow): number | null {
	const lane = needsYouLane(row);
	if (lane === 0) return runningOrderMs(row);
	if (lane === 1) {
		const at = row.ask_opened_at_ms ?? 0;
		return at > 0 ? at : runningOrderMs(row);
	}
	if (lane === 2) {
		const at = row.agent_urgent_at_ms ?? 0;
		return at > 0 ? at : runningOrderMs(row);
	}
	if (lane === 3) {
		const at = row.attention?.human_unread?.at_ms ?? 0;
		return at > 0 ? at : runningOrderMs(row);
	}
	return null;
}

/**
 * Partition `Needs you` rows out of a list while preserving relative order in
 * each half. When `enabled` is false (the section is hidden in View Options),
 * elevation is disabled and all rows pass through untouched.
 */
export function partitionNeedsYou<T extends SidebarRow>(
	rows: readonly T[],
	enabled: boolean,
): { needsYou: T[]; rest: T[] } {
	if (!enabled) return { needsYou: [], rest: [...rows] };
	const needsYou: T[] = [];
	const rest: T[] = [];
	for (const row of rows) {
		if (isNeedsYouRow(row)) needsYou.push(row);
		else rest.push(row);
	}
	return { needsYou, rest };
}

/** One decision per chat, regardless of how many questions or notices it holds. */
export function needsSidebarAttention(row: CanonicalSessionRow): boolean {
	return (
		// Questions and callouts still belong here; neither is a chat receipt.
		Boolean(sidebarReadToken(row.attention)) ||
		isDirectUnreadError(row) ||
		(row.agent_unread_at_ms ?? 0) > 0 ||
		(row.agent_urgent_at_ms ?? 0) > 0 ||
		hasQueuedAsk(row) ||
		isStoppedOnReader(row)
	);
}

/** An ambient transcript write must not bump a retained answer or question. */
export function attentionOrderMs(row: CanonicalSessionRow): number | null {
	const at = Math.max(
		row.attention?.human_unread?.at_ms ?? 0,
		row.ask_opened_at_ms ?? 0,
		row.agent_urgent_at_ms ?? 0,
		row.agent_unread_at_ms ?? 0,
	);
	if (at > 0) return at;
	return runningOrderMs(row);
}

export function sectionOf(
	row: CanonicalSessionRow,
	now: number,
	basis: SidebarBasis,
	showUnread = true,
): ChatListSection {
	if (showUnread && hasQueuedAsk(row)) return "unread";
	if (isRunningRow(row)) return "running";
	// Unread is an optional promotion, not a filter on the calendar.
	if (showUnread && needsSidebarAttention(row)) return "unread";
	const at = rowTimeMs(row, basis);
	if (at === null) return "older";
	const today = startOfDayOffset(now, 0);
	if (at >= today) return "today";
	if (at >= startOfDayOffset(now, 1)) return "yesterday";
	if (at >= startOfDayOffset(now, 6)) return "week";
	return "older";
}

/**
 * Stable buckets, including the two lanes within Unread. The normal page
 * arrives already arranged, but search bypasses pageOrder: keep relevance
 * within each lane while still putting questions above other Unread rows.
 */
export function sectionRows(
	rows: readonly CanonicalSessionRow[],
	now: number,
	basis: SidebarBasis,
	showUnread = true,
): Record<ChatListSection, CanonicalSessionRow[]> {
	const out: Record<ChatListSection, CanonicalSessionRow[]> = {
		unread: [],
		running: [],
		today: [],
		yesterday: [],
		week: [],
		older: [],
	};
	const questions: CanonicalSessionRow[] = [];
	for (const row of rows) {
		const section = sectionOf(row, now, basis, showUnread);
		if (section === "unread" && hasQueuedAsk(row)) questions.push(row);
		else out[section].push(row);
	}
	if (questions.length) out.unread = questions.concat(out.unread);
	return out;
}

/**
 * A row's relative time, in the column's own terse register: `now`, `4m`, `2h`,
 * `3d`, `5w`, and past a year `1y`.
 *
 * Terse because the column is 12px mono at the trailing edge of a 30px row that
 * already carries a title, and every character it takes is one the title loses
 * (the references - Codex, Conductor, Cursor 3 - print `2h`, not `2 hours ago`).
 * A future time (a clock skewed ahead of the backend's) reads `now` rather than a
 * negative number. No time at all prints nothing.
 */
// Keep the time facts separate from their copy: parsing a translated compact
// label to build its accessible sentence would mistake localized units/digits.
function relativeTimeValue(
	row: CanonicalSessionRow,
	now: number,
	basis: SidebarBasis,
) {
	const at =
		basis === "active" && needsSidebarAttention(row) && !isRunningRow(row)
			? attentionOrderMs(row)
			: rowTimeMs(row, basis);
	if (at === null) return null;
	const minutes = Math.floor(Math.max(0, now - at) / 60_000);
	if (minutes < 1) return { unit: "now", count: 0 };
	if (minutes < 60) return { unit: "minute", count: minutes };
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return { unit: "hour", count: hours };
	const days = Math.floor(hours / 24);
	if (days < 7) return { unit: "day", count: days };
	if (days < 365) return { unit: "week", count: Math.floor(days / 7) };
	return { unit: "year", count: Math.floor(days / 365) };
}

/** A legacy Cloud date is only a birth, never a claim of recent work.
 * Attention has its own clock, and running rows don't show a relative age. */
export function showsCloudBirth(row: CanonicalSessionRow, basis: SidebarBasis) {
	if (basis !== "active" || row.locality !== "cloud" || isRunningRow(row))
		return false;
	const birth = rowTimeMs(row, "created");
	if (birth === null) return false;
	return needsSidebarAttention(row)
		? attentionOrderMs(row) === birth
		: row.cloud_activity_fallback === true;
}

export function relativeTime(
	row: CanonicalSessionRow,
	now: number,
	basis: SidebarBasis,
): string {
	const value = relativeTimeValue(row, now, basis);
	return value ? t("ui.chat.sidebar_view.relative_short", value) : "";
}

/**
 * The whole-sentence form, for the row's accessible name and its flyout, NAMING
 * THE BASIS the number came from.
 *
 * WHY THE BASIS IS ANNOUNCED (design direction, 2026-09-28): a switched basis
 * changes what `3w` MEANS - three weeks since it last moved, or three weeks
 * since it was created - and the terse visible label cannot say which. The
 * sentence is the channel that can, so a reader is never guessing what the
 * number beside the title measures: ", last active 3 weeks ago" against
 * ", created 3 weeks ago". Sentence case, and never the word "bin".
 */
export function relativeTimeSentence(
	row: CanonicalSessionRow,
	now: number,
	basis: SidebarBasis,
): string {
	const value = relativeTimeValue(row, now, basis);
	if (!value) return "";
	return basis === "created" || showsCloudBirth(row, basis)
		? t("ui.chat.sidebar_view.relative_created", value)
		: t("ui.chat.sidebar_view.relative_active", value);
}
