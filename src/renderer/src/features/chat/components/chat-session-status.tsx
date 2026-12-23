import { SpinningLoader } from "@shared/components/common/spinning-loader";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type CanonicalSessionRow,
	type SidebarCallout,
	type SidebarCalloutVisitMap,
	type SidebarCalloutVisits,
	unreadMarkKind,
} from "@shared/store/canonical-sessions-store";
import {
	Circle,
	CircleAlert,
	Clock,
	EqualApproximately,
	HelpCircle,
	Hourglass,
	MessageCircleQuestion,
	MessageSquare,
	Pause,
	ShieldAlert,
	WifiOff,
} from "lucide-react";
import {
	peerLinkDownLabel,
	peerUncertainLabel,
} from "../../mesh/peer-presence";
import { PriorityBars } from "../../notifications/components/priority-bars";
import { asksOutstandingLabel } from "../ask-queue";
import {
	FIRST_SEND,
	type SidebarRow,
	isDirectUnreadError,
} from "../chat-list-sections";
import {
	RESTING_CODES,
	backgroundWorkClause,
	clauseReplacesLabel,
	hasBackgroundWork,
} from "../chat-session-subagents";

/** Resting codes that legitimately render as a plain ring. One set with the
 * one that decides when the background-work clause replaces the label, so the
 * ring and the sentence agree on what "resting" means. */
const KNOWN_RESTING = RESTING_CODES;

/**
 * The outstanding-ask count a row may claim, or `null` for "draw nothing".
 *
 * ONE PREDICATE FOR THREE READERS - the mark ({@link ChatAsksOutstanding}), the
 * status derivation ({@link withQueuedAskStatus}) and the sentence an approval
 * row speaks ({@link approvalAsksSentence}) - because a count one of them
 * accepted and another refused is a row whose mark, words and section disagree.
 *
 * `open` when the caller resolved it (the fleet aggregate on this app: the
 * desktop catalogue route never fills the row's own field), else the row's own
 * `asks_open`. A count the wire could not be read as a positive finite number is
 * ABSENCE, never zero: a zero badge is a claim that something is happening.
 */
export function openAskCount(
	row: Pick<CanonicalSessionRow, "asks_open">,
	open?: number | null,
): number | null {
	const count = typeof open === "number" ? open : row.asks_open;
	return typeof count === "number" && Number.isFinite(count) && count > 0
		? count
		: null;
}

/**
 * The OUTSTANDING-ASKS mark for a conversation row (design §5.0).
 *
 * ## Why it is a second mark rather than a status code
 *
 * The rail already has a state for a session that needs the user - `pending`,
 * the approval queue - and this deliberately is NOT it. An approval is
 * BLOCKING: the runtime is parked and nothing moves until it is answered. A
 * queued ask is not: the agent returned a receipt and carried on, and the
 * session may be busy, idle or done while its asks sit unanswered. Folding asks
 * into `pending` would make the rail say "waiting for you" about a session that
 * is working, which is the one claim §5's header forbids a surface from making.
 *
 * ## Absent at zero, never a zero badge
 *
 * It returns `null` - not a dimmed `0` - for no asks, for an absent field, and
 * for a value the wire could not be read as a number. A zero badge is a claim
 * that something is happening, and the honest state of "nothing outstanding" is
 * no mark at all.
 *
 * ## The glyph, and why it is the same one as the dock's
 *
 * `MessageCircleQuestion` is the glyph the question dock already spends on "the
 * agent is asking". One fact, one glyph across surfaces: a reader who has seen
 * the dock knows what this mark means without the tooltip. The COUNT rides
 * `tabular-nums` beside it, and the accessible name is the sentence rather than
 * the digits, so a screen reader hears "2 asks, the agent is not waiting on
 * you" instead of "two".
 *
 * A queued question is not a blocking approval or a new reply. Preserve
 * that distinction in monochrome too: a quiet bubble and count, a warning
 * shield for the gate, and the accent dot only for actual unread content.
 *
 * ## Where the count comes from
 *
 * `open` when the caller resolved it, else the row's own `asks_open`. The
 * caller must resolve it on this app: the desktop catalogue route never fills
 * `asks_open` (see `fleet-asks.ts`'s `fleetAsksBySession`), so a mark reading
 * the row alone draws nothing - which is why the sidebar passes the aggregate's
 * per-conversation count. The row's own field stays as the fallback for a
 * caller that holds a canonical row rather than the aggregate, and for a
 * backend that starts publishing it.
 *
 * An approval already has a stronger glyph. Keep the digits next to it,
 * and let the status speak the count, not the nonblocking ask sentence.
 */
const ASKS_ICON_YIELDING_CODES = new Set(["approval", "error", "wedged"]);

/**
 * Whether the row's status mark already owns a stronger blocker/failure glyph
 * (`approval` shield, `error` alert including retained unread failures, or
 * `wedged` stalled mark), so `ChatAsksOutstanding` yields its question icon to
 * bare `tabular-nums` digits and lets `approvalAsksSentence` speak the count.
 */
function asksYieldToStatusGlyph(row: CanonicalSessionRow): boolean {
	const code = sessionStatusMark(row, "row").code;
	return code !== undefined && ASKS_ICON_YIELDING_CODES.has(code);
}

const HIGHER_PRECEDENCE_BADGE_CODES = new Set([
	"approval",
	"answer",
	"error",
	"wedged",
]);

/**
 * Whether a compact badge (`variant="badge"` without a sibling ask mark, or
 * `ChatSessionStatusBadge` on an avatar corner) should draw the warning
 * `MessageCircleQuestion` for an open queued ask under Needs-you precedence:
 * `approval`/`answer` > `error`/`wedged` > `asks_open` > `notify(priority="high")`.
 */
function hasQueuedAskBadge(
	row: CanonicalSessionRow,
	mark: ReturnType<typeof sessionStatusMark>,
): boolean {
	if (mark.uncertainLabel || mark.linkDown) return false;
	if (mark.code && HIGHER_PRECEDENCE_BADGE_CODES.has(mark.code)) return false;
	return openAskCount(row) !== null;
}

export function ChatAsksOutstanding({
	row,
	open,
}: {
	row: CanonicalSessionRow;
	/** The conversation's OUTSTANDING ask count, when the caller read it from a
	 * source the row does not carry. `undefined` falls back to `row.asks_open`,
	 * and `null` is the same absence - neither is a claim of zero. */
	open?: number | null;
}) {
	useI18nLocale();
	const count = openAskCount(row, open);
	if (count === null) return null;
	// A stronger blocker/failure glyph (`approval`, `error` including retained
	// unread failures, `wedged`) owns the icon and speaks the count. Keeping
	// bare digits here avoids a double-icon cluster and prevents a false
	// "The agent is not blocked on you" announcement on stalled/failed runs.
	if (asksYieldToStatusGlyph(row))
		return (
			<span
				aria-hidden="true"
				className={cn("tabular-nums text-ink-muted text-meta")}
			>
				{count}
			</span>
		);
	return (
		/*
		 * ONE NAME, ONE PLACE (agent review round 1, NIT-2). This node used to carry
		 * the same sentence twice - a `title` AND an `sr-only` span - and a screen
		 * reader reads the tooltip as a description, so the user heard it twice. The
		 * `aria-label` states it once and, because a label REPLACES a node's content,
		 * the visible count is not read a second time either. The name a reviewer
		 * measured (`2 asks outstanding. The agent is not blocked on you.`) is
		 * unchanged.
		 */
		<span
			role="img"
			aria-label={t("ui.chat.asks.outstanding_aria", {
				label: asksOutstandingLabel(count),
			})}
			className={cn("inline-flex shrink-0 items-center gap-0.5")}
		>
			{/* Keep the number before its glyph, as on the approval arm. */}
			<span className={cn("tabular-nums text-ink-muted text-meta")}>
				{count}
			</span>
			<MessageCircleQuestion
				aria-hidden="true"
				size={14}
				className="text-warning forced-colors:text-[CanvasText]"
			/>
		</span>
	);
}

/**
 * The RUNNING LANE: "this session still has work running" (a subagent, a
 * background job or a wait), drawn UNDER the status cell rather than in it.
 *
 * WHY (operator report, 2026-11-07): a session whose turn had ended with a
 * subagent and a job still at work read as idle. The lane is ADDED under every
 * status glyph and never replaces it: the code says what the TURN did (a check,
 * an approval shield, a spinner), the lane says children are still busy - two
 * facts, two channels. It retires the three-bead trio, which only one code
 * could draw (#840/#1503) and which the operator ruled out as a bead cluster.
 *
 * DESIGN CONSTRAINTS (designer spec "running lane", candidate A):
 *  - 10x2 CSS px, 1px radius, centred under the 16px cell, `absolute` inside it,
 *    so the cell box, the row height and the title edge never move when work
 *    starts or ends (sidebar-row-space s2);
 *  - `currentColor` in `text-accent` (the liveness role `busy` uses), drawn as
 *    an SVG rect because a `background-color` span vanishes in forced-colors;
 *  - `forced-colors:text-[CanvasText]`, the notification dot's convention:
 *    Chromium does NOT force `color` inside an SVG, so without it the lane
 *    kept the theme's accent on the system Canvas - measured in the D2 frame
 *    (design review round 1), where dark's #38c96a on a light Canvas would sit
 *    near 2:1. CanvasText is the system's own ink against that Canvas;
 *  - static: `busy` owns motion in this column, and a fade would be a frame
 *    where the row has re-filed but its lane has not.
 *  - `aria-hidden`: the row's sentence carries the clause once
 *    (`backgroundWorkClause`).
 * `data-background-work` is the rig/story hook that counts it.
 */
export function BackgroundWorkLane({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden="true"
			data-background-work=""
			viewBox="0 0 10 2"
			width="10"
			height="2"
			className={cn(
				"pointer-events-none absolute start-[3px] top-[calc(100%+3px)] text-ink-dim forced-colors:text-[CanvasText]",
				className,
			)}
		>
			<rect width="10" height="2" rx="1" fill="currentColor" />
		</svg>
	);
}

/**
 * The status label both the sidebar's tooltip/accessible name and the Stop
 * picker read, with translated resting and local startup labels.
 *
 * `status.label` is a WIRE label, not copy: the backend's resting code
 * `recent` carries the English word "Recent" (core `session/catalog.py`).
 * The sidebar already owns the translated equivalent for that one state, so
 * substitute it by the stable transport code rather than by spelling. Every
 * other code keeps the backend's own label: those carry counts, causes and
 * state-specific detail this client does not reconstruct, and copying them
 * here would make a second source of truth.
 */
export function statusLabelText(
	row: Pick<SidebarRow, "status" | "attention" | typeof FIRST_SEND>,
): string | undefined {
	if (retainedFailure(row))
		return t("ui.chat.canonical.notice.stopped_with_error");
	// Describe the local press, not an idle create. Real work/gates win.
	if (row[FIRST_SEND] && KNOWN_RESTING.has(row.status?.code ?? "recent"))
		return t("ui.chat.header.starting_session");
	if (row.status?.code === "recent") return t("ui.chat.sidebar.row.recent");
	return row.status?.label;
}

/**
 * The sentence the status contributes to the row's accessible name.
 *
 * ONE SPELLING, because the row now has two arms (the glyph, or a badge on a
 * picture) and a reader must hear the same words in both. `unread` is a LEVEL
 * the ink carries visually, so the name has to say it - and only where a mark
 * is actually drawn (`unreadMark`), never on a quiet row.
 *
 * THE SUFFIX HAS ONE OWNER, AND IT IS THIS FUNCTION (agent review round 1,
 * R1-B1/R1-B2). It used to be appended here AND again in the `sr-only` span, so
 * a complete unread row's name read "Complete, unread, unread" - which is what
 * four cases in `scripts/chat-session-status.test.mjs` and the added-strings
 * guard (the second literal) both failed on. Anything that renders this
 * sentence therefore renders it WHOLE; no call site may add the level itself.
 *
 * A separate reply can remain unread while another turn runs. A pending
 * question alone, and the broader receipt level, never add this suffix.
 */
export function statusSpokenText(
	row: CanonicalSessionRow,
	nowSeconds: number,
	mark: ReturnType<typeof sessionStatusMark>,
): string {
	/*
	 * A RESTING LABEL YIELDS TO THE CLAUSE (design review round 1, D1): the
	 * name says "1 subagent, 1 job running", not "Idle ... · 1 subagent, 1 job
	 * running", in the same slot the tooltip's status line uses. The row's own
	 * `sr-only` tail then stays silent (`clauseReplacesLabel` there too), so the
	 * clause is heard once.
	 */
	const clause = backgroundWorkClause(row);
	const label = mark.linkDown
		? peerLinkDownLabel(row, nowSeconds)
		: (mark.uncertainLabel ??
			(clauseReplacesLabel(row, clause) ? clause : undefined) ??
			statusLabelText(row) ??
			t("ui.chat.sidebar.row.recent"));
	/*
	 * THE APPROVAL'S ASK COUNT CLOSES THE NAME (operator, 2026-11-22): on that one
	 * code the ask mark yields the glyph to the status shield, so this sentence is
	 * the only place the count is heard. Every other code keeps its mark and stays
	 * silent here - the mark's own `aria-label` states it once.
	 */
	return `${label}${mark.unreadMark !== null ? t("ui.chat.sidebar.row.unread_suffix") : ""}${approvalAsksSentence(row)}`;
}

/**
 * The sentence an APPROVAL row appends to its status name and tooltip: the
 * count the ask mark would have drawn, because on that row the mark yields.
 *
 * ONE SPELLING FOR BOTH CHANNELS - `statusSpokenText` (the status cell's
 * `sr-only` name, and every other arm that renders that sentence) and the
 * sidebar row's flyout each append this, so the pointer and the screen reader
 * hear the same number. It is a suffix rather than a full sentence so the name
 * keeps the shape `status, level. count`.
 *
 * The words are `asksOutstandingLabel`'s - "2 asks" - and NOT the mark's
 * `ui.chat.asks.outstanding_aria` sentence, whose second half ("The agent is not
 * blocked on you") is FALSE under a blocking approval. No new key either: a
 * count and its plural already have a translated home.
 *
 * Empty for every other code, and for a count no mark would have drawn.
 */
export function approvalAsksSentence(
	row: CanonicalSessionRow,
	open?: number | null,
): string {
	if (!asksYieldToStatusGlyph(row)) return "";
	const count = openAskCount(row, open);
	return count === null ? "" : `. ${asksOutstandingLabel(count)}`;
}

/**
 * The row as the SIDEBAR DRAWS IT when a queued ask already owns the ask glyph.
 *
 * ## The bug this closes (2026-11-22)
 *
 * One open queued ask drew two identical `MessageCircleQuestion` glyphs: the
 * status mark (code `answer`) and `ChatAsksOutstanding` (the count). The core
 * claims the record's `pending` for an open queued ask
 * (`local_operator/session/runtime/serving.py::_sync_queued_ask_pending`) and its
 * status ladder files any non-approval `pending` under `answer` ABOVE busy and
 * idle (`local_operator/session/catalog.py::status_code`), so the code says "ask"
 * while hiding whether the session is working or resting. This file's own rule
 * (see {@link ChatAsksOutstanding}) is that a queued ask is a SECOND mark and not
 * a status: the session "may be busy, idle or done while its asks sit
 * unanswered".
 *
 * ## An EXCEPTION to "the client does not derive status", and why it is bounded
 *
 * The contract (`desktop-session-contract.ts`'s status frame), `chat-sidebar.tsx`
 * and `destination-pickers.tsx` all say the backend owns the code and its label
 * and a client must not rebuild them. This function does, for exactly one input
 * shape, because the backend's code is the thing that doubles the mark and the
 * harness is deliberately left alone (its "Answer needed" label and its
 * stopped-on-reader ordering are pinned there). The rebuild reads two facts the
 * row already carries, `live_state` and the ask count, and nothing else.
 *
 * ## What it does
 *
 * When the code is `answer` AND the ask badge will draw (a count
 * {@link openAskCount} accepts), the code and its label are rebuilt: `busy`
 * while `live_state` is `busy`, otherwise `recent` (the resting ring). One
 * function feeds the glyph, the tooltip, the spoken name and - through
 * {@link withQueuedAskStatuses} - the section the row files under, so the words
 * cannot say "Answer needed" under a ring and the row cannot sit in RUNNING
 * while it says "Recent".
 *
 * THE RESOLVED COUNT RIDES THE ROW (`asks_open`), so the derived row, its mark
 * and its sentence resolve ONE number rather than each reading a different
 * source.
 *
 * ## What it does NOT recover (accepted)
 *
 * A session that is attached, or that holds an unread completion, rests on the
 * plain ring here. Both are real states under `answer`, but re-deriving them
 * would be the second derivation of precedence the contract forbids (the unread
 * kind rides `attention.kind`, and the check/attached glyphs hang off codes this
 * function would have to guess). The ask mark carries the ask; the ring says
 * "nothing is running".
 *
 * ## What it leaves alone
 *
 * `approval`'s CODE is never touched - a blocking gate keeps its own amber
 * shield and its own label, `approvalAsksSentence`'s docblock says why - but its
 * count is carried onto the row, because the ask mark YIELDS that glyph to the
 * shield ({@link ChatAsksOutstanding}) and a fact no mark states has to be said
 * in words. `answer` with NO count is a blocking question gate with no queue row
 * behind it, so its glyph is the only ask mark and stays.
 *
 * ORDERING AND THE SECTIONS READ THIS ROW, not the wire one: the sidebar derives
 * the list before it partitions and arranges it ({@link withQueuedAskStatuses}),
 * because a conversation drawn as a resting ring must not be filed under RUNNING
 * or lifted as stopped on the reader.
 */
export function withQueuedAskStatus(
	row: CanonicalSessionRow,
	open?: number | null,
): CanonicalSessionRow {
	const count = openAskCount(row, open);
	const staleQueued = open === 0 && (row.asks_open ?? 0) > 0;
	if (count === null && !staleQueued) return row;
	const carried = count === row.asks_open ? row : { ...row, asks_open: count };
	if (asksYieldToStatusGlyph(row)) {
		// The glyph and the label stay the stronger blocker/failure mark's; only
		// the count joins them, so the status sentence and tooltip can state it.
		return carried;
	}
	if (row.status?.code !== "answer") return row;
	// The derived row carries the count its own mark will draw, so a reader of the
	// row never has to reach for the caller's map to say how many there are.
	if (row.live_state === "busy") {
		// "Working" is the word the wire gives an ordinary busy row
		// (`wire.session_status.working`), so a busy row with an ask does not read
		// "Busy" beside its neighbours' "Working". The wire catalogue is not this
		// client's, and a new key in a shipped namespace needs seven ledger
		// re-audits, so the already-translated voice-phase word stands in.
		return {
			...carried,
			status: { code: "busy", label: t("ui.chat.voice.phase_working") },
		};
	}
	// `recent` is the one code `statusLabelText` translates itself, so the wire's
	// "Answer needed" is dropped with the code and the resting word stands in.
	return { ...carried, status: { code: "recent", label: "" } };
}

/**
 * A LIST's rows, each as the sidebar draws it (see {@link withQueuedAskStatus}).
 *
 * WHY THE LIST AND NOT JUST THE ROW: the section a conversation files under is
 * decided BEFORE it is drawn (`chat-list-sections.ts`'s `RUNNING_CODES`, and the
 * lift `chat-sidebar-view.ts` gives a row stopped on the reader), and both read
 * `status.code`. Deriving at the draw alone left an idle conversation with a
 * queued ask drawn as a resting ring but filed at the top of RUNNING - the
 * operator's ring in the wrong section. One pass over the rows, before the
 * partitions and the arrangement, is what makes the section, the lift, the mark,
 * the tooltip and the spoken name read ONE row.
 *
 * `asksBySession` is the fleet aggregate's map (`fleet-asks.ts`), null while the
 * route has not answered - and null is NOT "derive nothing", because a backend
 * that predates the aggregate may still fill each row's own `asks_open`. A
 * complete local aggregate supersedes that fallback (including a missing
 * entry, meaning zero). A remote session can still need its own count.
 */
const isVisitMap = (
	visits: SidebarCalloutVisits | undefined,
): visits is SidebarCalloutVisitMap =>
	visits !== undefined &&
	typeof (visits as SidebarCalloutVisitMap).get === "function";

export function withQueuedAskStatuses(
	rows: readonly CanonicalSessionRow[],
	asksBySession: ReadonlyMap<string, number> | null | undefined,
	openedAt?: ReadonlyMap<string, number>,
	notifications?: Readonly<Record<string, Omit<SidebarCallout, "authority">>>,
	visitedCallouts?: SidebarCalloutVisits,
): CanonicalSessionRow[] {
	const normalVisits = isVisitMap(visitedCallouts)
		? visitedCallouts
		: visitedCallouts?.bySession;
	const urgentVisits = isVisitMap(visitedCallouts)
		? undefined
		: visitedCallouts?.urgentBySession;
	return rows.map((row) => {
		const id = row.session_id;
		const count =
			asksBySession?.get(id) ??
			(asksBySession && row.locality !== "remote" ? 0 : undefined);
		const resolved = withQueuedAskStatus(row, count);
		const notice = notifications?.[id];
		const atMs =
			typeof notice?.atMs === "number" && notice.atMs > 0
				? notice.atMs
				: undefined;
		const seen =
			atMs !== undefined ? normalVisits?.get(id)?.get(atMs) : undefined;
		// Page eviction (no keys) cannot undo a visit, but a new item or
		// revision at the same millisecond is an independent callout.
		const visited =
			atMs !== undefined &&
			seen !== undefined &&
			(notice?.itemKeys ?? []).every((key) => seen.has(key));
		const urgentAtMs =
			typeof notice?.urgentAtMs === "number" && notice.urgentAtMs > 0
				? notice.urgentAtMs
				: undefined;
		const urgentSeen =
			urgentAtMs !== undefined
				? urgentVisits?.get(id)?.get(urgentAtMs)
				: undefined;
		const urgentVisited =
			urgentAtMs !== undefined &&
			urgentSeen !== undefined &&
			(notice?.urgentItemKeys ?? []).every((key) => urgentSeen.has(key));
		const nextUnreadAt = atMs !== undefined && !visited ? atMs : undefined;
		const nextUrgentAt =
			urgentAtMs !== undefined && !urgentVisited ? urgentAtMs : undefined;
		// Only the aggregate knows that a previously open question is gone.
		// No aggregate response (or a remote row) retains the wire fallback.
		const open = count ?? resolved.asks_open;
		const ask = open ? openedAt?.get(id) : undefined;
		// Projection fields are not wire facts. Drop stale overlays even if
		// the queue count itself did not change. Keep the raw Inbox facts intact.
		if (
			!ask &&
			nextUnreadAt === undefined &&
			nextUrgentAt === undefined &&
			!resolved.ask_opened_at_ms &&
			!resolved.agent_unread_at_ms &&
			!resolved.agent_urgent_at_ms &&
			(open ?? 0) === (resolved.asks_open ?? 0)
		)
			return resolved;
		return {
			...resolved,
			asks_open: open,
			ask_opened_at_ms: ask,
			agent_unread_at_ms: nextUnreadAt,
			agent_urgent_at_ms: nextUrgentAt,
		};
	});
}

/**
 * What one row's status cell draws, as data.
 *
 * EXTRACTED SO TWO SURFACES CANNOT DISAGREE (agent profile pictures, 2026-10-30).
 * The chat sidebar now has two arms for the same row - the status glyph alone
 * when the agent has no picture, and a status badge on the corner of its
 * picture when it has one - and a second copy of these chains would let the
 * same conversation read "waiting" in one arm and "running" in the other. Every
 * rule the chains state (the unread level, the louder-fact precedence, the
 * `delegating` rung, the ink ladder) is unchanged and lives here once;
 * `ChatSessionStatus` below renders it and `ChatSessionStatusBadge` shrinks it.
 */
export type SessionStatusVariant = "row" | "badge";

function retainedFailure(
	row: Pick<CanonicalSessionRow, "status" | "attention">,
) {
	return (
		(unreadMarkKind(row) === "error" || isDirectUnreadError(row)) &&
		(row.status?.code === "complete" ||
			KNOWN_RESTING.has(row.status?.code ?? "recent"))
	);
}

export function sessionStatusMark(
	row: CanonicalSessionRow,
	variant: SessionStatusVariant = "row",
) {
	// A later ambient completion must not turn an unread failure into
	// a successful idle glyph. Work and blocking gates keep precedence.
	const code = retainedFailure(row) ? "error" : row.status?.code;
	const linkDown = row.locality === "remote" && row.link_down === true;
	const reconnecting = linkDown && row.link_reconnecting === true;
	const uncertainLabel = peerUncertainLabel(row);
	/*
	 * Whether the lane is drawn under this row's glyph. Stale remote counts
	 * (link down, reach unknown) answer false inside the predicate itself.
	 */
	const backgroundWork = hasBackgroundWork(row);
	// An unread failure needs no second mark while its danger glyph is
	// visible. When work or a gate displaces it, the dot carries the read
	// state independently, just as it does for a successful reply.
	// A notice may promote the row, but opening this conversation does not
	// read Notifications. Only a reply can own the dot and spoken suffix.
	const unreadMark = unreadMarkKind(row);
	const unseenCompletion =
		unreadMark === "complete" || (unreadMark === "error" && code !== "error");
	const unreadDot = !uncertainLabel && !linkDown && unseenCompletion;
	const isRow = variant === "row";
	const Icon = uncertainLabel
		? HelpCircle
		: linkDown
			? WifiOff
			: code === "waiting"
				? Hourglass
				: code === "busy"
					? SpinningLoader
					: code === "approval"
						? ShieldAlert
						: code === "answer"
							? MessageCircleQuestion
							: code === "error"
								? CircleAlert
								: code === "wedged"
									? EqualApproximately
									: code === "scheduled"
										? Clock
										: unreadDot
											? null
											: code === "interrupted" || code === "dormant"
												? isRow
													? backgroundWork
														? Circle
														: null
													: Pause
												: code === "attached"
													? isRow
														? backgroundWork
															? Circle
															: null
														: MessageSquare
													: code === "complete" ||
															KNOWN_RESTING.has(code ?? "recent")
														? isRow
															? backgroundWork
																? Circle
																: null
															: Circle
														: code === "delegating"
															? Circle
															: HelpCircle;
	// Calm neutral ink ladder (§8.5): routine liveness (`busy`, `waiting`),
	// and resting states (`interrupted`, `dormant`, `complete`,
	// `scheduled`) stay neutral so semantic warning/danger inks catch the eye
	// strictly for real blockers (`approval`, `answer`, `wedged`, `linkDown`)
	// and true turn failures (`error`).
	const ink = uncertainLabel
		? "text-ink-dim"
		: linkDown
			? reconnecting
				? "text-ink-dim"
				: "text-warning forced-colors:text-[CanvasText]"
			: code === "waiting"
				? "text-ink-muted"
				: code === "busy"
					? "text-ink-muted"
					: code === "wedged"
						? "text-warning forced-colors:text-[CanvasText]"
						: code === "error"
							? "text-danger forced-colors:text-[CanvasText]"
							: code === "approval" || code === "answer"
								? "text-warning forced-colors:text-[CanvasText]"
								: unreadDot
									? "text-ink-muted"
									: "text-ink-dim";
	return {
		code,
		linkDown,
		reconnecting,
		uncertainLabel,
		backgroundWork,
		unreadMark,
		unseenCompletion,
		unreadDot,
		Icon,
		ink,
	};
}

/**
 * Whether a row should draw the high-priority `notify(priority="high")`
 * `<PriorityBars priority="high" />` indicator under the Needs-you visual
 * precedence: `approval`/`answer` > `error`/`wedged` > `asks_open` >
 * `notify(priority="high")`.
 */
export function hasUrgentNoticeMark(
	row: CanonicalSessionRow,
	openAsks?: number | null,
): boolean {
	if (!((row.agent_urgent_at_ms ?? 0) > 0)) return false;
	const mark = sessionStatusMark(row, "row");
	if (mark.uncertainLabel || mark.linkDown) return false;
	if (
		mark.code === "approval" ||
		mark.code === "answer" ||
		mark.code === "error" ||
		mark.code === "wedged"
	) {
		return false;
	}
	if (openAskCount(row, openAsks) !== null) return false;
	return true;
}

/**
 * High-priority agent notification mark (`PriorityBars` in `warning` ink),
 * placed right before the status cell so a live session shows `PriorityBars`
 * beside its spinning `LoaderCircle` while an idle session shows `PriorityBars`
 * alone in the trailing status slot.
 */
export function ChatUrgentNoticeMark({
	row,
	openAsks,
}: {
	row: CanonicalSessionRow;
	openAsks?: number | null;
}) {
	useI18nLocale();
	if (!hasUrgentNoticeMark(row, openAsks)) return null;
	return (
		<span
			role="img"
			data-urgent-notice=""
			aria-label={t("ui.chat.sidebar.row.urgent_notice_aria")}
			className="inline-flex size-4 shrink-0 items-center justify-center"
		>
			<PriorityBars priority="high" />
		</span>
	);
}

/**
 * Whether a sidebar row's rightmost single-slot status indicator replaces its
 * quiet relative timestamp (`statusIndicatorReplacesMeta`, redesign §8.4).
 *
 * Blocking gates/errors/wedged/linkDown/uncertain, active work (`busy`,
 * `waiting`, `delegating`, background work), open queued asks, high-priority
 * agent notices, and unseen completions own the right-edge slot; settled read
 * rows (and `scheduled`, which pairs a subtle clock with its timestamp) keep
 * the quiet relative time.
 */
export function statusIndicatorReplacesMeta(
	row: CanonicalSessionRow,
	openAsks?: number | null,
): boolean {
	const mark = sessionStatusMark(row, "row");
	if (mark.uncertainLabel || mark.linkDown) return true;
	if (
		mark.code === "approval" ||
		mark.code === "answer" ||
		mark.code === "error" ||
		mark.code === "wedged" ||
		mark.code === "busy" ||
		mark.code === "waiting" ||
		mark.code === "delegating"
	) {
		return true;
	}
	if (mark.backgroundWork || mark.unreadDot) return true;
	if (mark.code !== "approval" && openAskCount(row, openAsks) !== null) {
		return true;
	}
	if (hasUrgentNoticeMark(row, openAsks)) return true;
	return false;
}

export function UnreadDot({ besideIcon = false }: { besideIcon?: boolean }) {
	return (
		<span
			aria-hidden="true"
			data-unread-dot=""
			className={cn(
				"size-1.5 shrink-0 rounded-full bg-accent forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none",
				besideIcon && "absolute -end-2",
			)}
		/>
	);
}

export function ChatSessionStatus({
	row,
	nowSeconds = Date.now() / 1000,
	variant = "row",
	separateDot = false,
	separateAsks = false,
}: {
	row: CanonicalSessionRow;
	nowSeconds?: number;
	variant?: SessionStatusVariant;
	/** The sidebar reserves a trailing slot outside its hover mask. */
	separateDot?: boolean;
	/** The caller mounts `ChatAsksOutstanding` beside this badge (e.g. session switcher). */
	separateAsks?: boolean;
}) {
	const mark = sessionStatusMark(row, variant);
	const { Icon, ink, backgroundWork } = mark;
	const unreadDot = mark.unreadDot && !separateDot;
	const askBadge =
		variant === "badge" && !separateAsks && hasQueuedAskBadge(row, mark);
	const urgentBadge =
		variant === "badge" && !askBadge && hasUrgentNoticeMark(row);
	const baseSpoken = statusSpokenText(row, nowSeconds, mark);
	const askCount = askBadge ? openAskCount(row) : null;
	const spoken = urgentBadge
		? `${baseSpoken} · ${t("ui.chat.sidebar.row.urgent_notice_aria")}`
		: askCount !== null
			? `${baseSpoken}. ${asksOutstandingLabel(askCount)}`
			: baseSpoken;

	if (
		Icon === null &&
		!unreadDot &&
		!backgroundWork &&
		!askBadge &&
		!urgentBadge
	) {
		return <span className="sr-only">{spoken}</span>;
	}

	return (
		<span className="relative inline-flex shrink-0 items-center gap-1">
			{(Icon || backgroundWork || askBadge || urgentBadge || !unreadDot) && (
				<span className="relative flex size-4 shrink-0 items-center justify-center">
					{askBadge ? (
						<MessageCircleQuestion
							className="size-4 text-warning forced-colors:text-[CanvasText]"
							aria-hidden="true"
						/>
					) : urgentBadge ? (
						<PriorityBars priority="high" />
					) : (
						Icon && (
							<Icon
								className={cn(variant === "row" ? "size-3.5" : "size-4", ink)}
								aria-hidden="true"
							/>
						)
					)}
					{backgroundWork && <BackgroundWorkLane />}
				</span>
			)}
			{unreadDot && <UnreadDot />}
			<span className="sr-only">{spoken}</span>
		</span>
	);
}

/**
 * The same status, shrunk to sit on the corner of a session's picture.
 */
export function ChatSessionStatusBadge({
	row,
	className,
}: {
	row: CanonicalSessionRow;
	className?: string;
}) {
	const mark = sessionStatusMark(row, "badge");
	const { Icon, ink, unreadDot } = mark;
	const askBadge = hasQueuedAskBadge(row, mark);
	const urgentBadge = !askBadge && hasUrgentNoticeMark(row);
	return (
		<span
			aria-hidden="true"
			data-session-status=""
			className={cn(
				"pointer-events-none absolute -end-0.5 -bottom-0.5 flex size-2.5 items-center justify-center rounded-full bg-sunken",
				className,
			)}
		>
			{/* The lane for a picture row sits under the avatar (chat-sidebar), not on this 10px plate. */}
			{askBadge ? (
				<MessageCircleQuestion className="size-2 text-warning forced-colors:text-[CanvasText]" />
			) : urgentBadge ? (
				<PriorityBars priority="high" className="size-2" />
			) : (
				Icon && <Icon className={cn("size-2", ink)} />
			)}
			{unreadDot && (
				<UnreadDot besideIcon={Boolean(Icon) || askBadge || urgentBadge} />
			)}
		</span>
	);
}
