import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type CanonicalSessionRow,
	unreadMarkKind,
} from "@shared/store/canonical-sessions-store";
import {
	Circle,
	CircleAlert,
	Clock,
	EqualApproximately,
	HelpCircle,
	Hourglass,
	LoaderCircle,
	MessageCircleQuestion,
	MessageSquare,
	Pause,
	WifiOff,
} from "lucide-react";
import {
	peerLinkDownLabel,
	peerUncertainLabel,
} from "../../mesh/peer-presence";
import { asksOutstandingLabel } from "../ask-queue";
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
 * ## The ink: the accent glyph, the row's own count ink
 *
 * It was `ink-muted` throughout, which is the role for a hint, and the whole mark
 * read as one: a queued question is the one thing on the row that is ACTIONABLE
 * by the reader, and in the quiet ink it stated nothing he could act on at a
 * glance. `accent` is the ink this app already spends on the same fact everywhere
 * else - the composer's ask item (`composer-status-row.tsx`: "`1 question
 * waiting` with an accent mark") and the phone's ask chip - so the row, the chip
 * and the phone name one state with one colour, and the mark stays DISTINCT from
 * the approval arm beside it (`warning`): an approval is BLOCKING, a queued ask
 * is not, which is the distinction §5.0's header rule exists for.
 *
 * THE ACCENT CARRIES THE GLYPH AND ONLY THE GLYPH (design round 1, D1). This row
 * can be `row-selected` or `row-hover`, and against those two grounds `accent`
 * measures 4.24:1 (tokyoNight) and 4.49:1 (tokyoNightStorm) at worst over the
 * fifty-nine palettes - under SC 1.4.3's 4.5:1 for the 12px COUNT DIGITS. The
 * 14px glyph is a GRAPHIC and clears its 3:1 floor there, so the colour the mark
 * is for stays where it is legal; the numeral - which is READ text, not a
 * graphic - takes `ink-muted`, whose worst pair over every ground this row can
 * sit on is 5.53:1 (kanagawaLotus on `sunken`; 5.63:1 on `row-selected`). Both
 * halves are asserted in `scripts/contrast-contract.mjs` ("session row ask
 * mark").
 *
 * WHAT THIS COSTS, since the accent is a budget rather than a free role: a row
 * can now draw two accent spends at once - the busy spinner and this glyph - on
 * a session that is working with questions outstanding. That is the state the
 * mark exists for (the two facts are separate, §5.0), the two are different
 * glyphs, and § 2's budget is about spends PER SCREEN rather than per row, so
 * this is accepted rather than overlooked.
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
 * ## An APPROVAL row keeps its own bubble, so this mark yields to it
 *
 * An approval parked beside an open ask drew TWO question bubbles: the status
 * cell's amber one (code `approval`) and this mark's accent one. One glyph spent
 * twice reads as two questions - the operator's report, 2026-11-22 - and the
 * status cell is where every row's state is read, so the APPROVAL owns that
 * glyph on that row and this mark draws nothing there. The glyph is the same on
 * both, and the ink is what separates the two facts; a reader must not have to
 * count bubbles to know whether the agent is blocked.
 *
 * The count does not disappear with the mark: it rides the derived row
 * (`withQueuedAskStatus`) into the status cell's spoken name and the row's
 * tooltip ({@link approvalAsksSentence}) - the channels a mark that is not drawn
 * cannot claim. Every other code keeps its mark, because only `approval` already
 * spends this glyph on the same fact.
 */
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
	// An approval's own status mark IS the question bubble (see the docblock):
	// drawing this one beside it spends the same glyph twice.
	if (row.status?.code === "approval") return null;
	const count = openAskCount(row, open);
	if (count === null) return null;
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
			{/*
			 * Calm neutral ink ladder (§8.5): queued asks are non-blocking, so both
			 * the glyph (`text-ink-muted`) and digits (`text-ink-dim`) stay neutral,
			 * preserving `text-warning` exclusively for blocking approvals/gates.
			 */}
			<MessageCircleQuestion
				aria-hidden="true"
				size={14}
				className={cn("text-ink-muted")}
			/>
			<span className={cn("tabular-nums text-ink-dim text-xs")}>{count}</span>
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
 * an approval bubble, a spinner), the lane says children are still busy - two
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
 * picker read, with the one translated exception.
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
	row: Pick<CanonicalSessionRow, "status">,
): string | undefined {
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
 * Gated on `unreadMark`, not on `row.attention?.unseen`, and the gating is the
 * contract rather than a preference: this module's own test asserts that an
 * ACKNOWLEDGED row renders IDENTICALLY to an unacknowledged one for every code
 * that draws NO mark, so an unconditional suffix changes what an acknowledged
 * busy, wedged or gated row says - and a busy row claiming ", unread" is the
 * reported defect in the one place the ink cannot show it.
 *
 * The marks are the predicate's three: `complete`, and the `error` and
 * `interrupted` codes the runtime labels "Unseen error" / "Unseen interruption"
 * and ranks as outstanding completions. The suffix is the translated `ui.chat.sidebar.row.unread_suffix`, not an English literal, so this sentence and the visible tooltip name the same level in the same language.
 *
 * THE TWO FAILURE CODES THEREFORE SAY "UNSEEN" TWICE - "Unseen error, unread" -
 * and that redundancy is ACCEPTED rather than trimmed (design D4 and QA Q-2 both
 * raised it). Gating the suffix on `unreadMark === "complete"` would be a
 * SECOND rule about which codes carry the suffix, which is the two-derivations
 * class this whole change removes: the suffix would become the check's property
 * rather than the mark's, and a counted row's name would say nothing about the
 * mark it draws. It is also the CLIENT's own statement of the level, where the
 * "Unseen" in the label is the backend's word for it - which is what keeps the
 * name true if that label is ever reworded for a code whose ink does not step
 * between read and unseen.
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
	 * code the ask mark yields the glyph to the status bubble, so this sentence is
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
	if (row.status?.code !== "approval") return "";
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
 * bubble and its own label, `approvalAsksSentence`'s docblock says why - but its
 * count is carried onto the row, because the ask mark YIELDS that glyph to the
 * bubble ({@link ChatAsksOutstanding}) and a fact no mark states has to be said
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
	if (count === null) return row;
	if (row.status?.code === "approval") {
		// The glyph and the label stay the approval's; only the count joins them, so
		// the status sentence and the tooltip can state it.
		return { ...row, asks_open: count };
	}
	if (row.status?.code !== "answer") return row;
	// The derived row carries the count its own mark will draw, so a reader of the
	// row never has to reach for the caller's map to say how many there are.
	const carried = { ...row, asks_open: count };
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
 * conversation the map does not name is derived from whatever its own field
 * says, exactly as the mark falls back to it, so this adds no read of its own.
 */
export function withQueuedAskStatuses(
	rows: readonly CanonicalSessionRow[],
	asksBySession: ReadonlyMap<string, number> | null | undefined,
): CanonicalSessionRow[] {
	return rows.map((row) =>
		withQueuedAskStatus(row, asksBySession?.get(row.session_id)),
	);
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

export function sessionStatusMark(
	row: CanonicalSessionRow,
	variant: SessionStatusVariant = "row",
) {
	const code = row.status?.code;
	const linkDown = row.locality === "remote" && row.link_down === true;
	const reconnecting = linkDown && row.link_reconnecting === true;
	const uncertainLabel = peerUncertainLabel(row);
	/*
	 * Whether the lane is drawn under this row's glyph. Stale remote counts
	 * (link down, reach unknown) answer false inside the predicate itself.
	 */
	const backgroundWork = hasBackgroundWork(row);
	const unreadMark = unreadMarkKind(row);
	// Completion is still the outcome after reading it; only its attention
	// mark rests. Keep failures, work and pending gates independent of receipts.
	const unseenCompletion = unreadMark === "complete";
	// Unseen completion renders as a calm 6px neutral dot rather than a bright
	// green check, keeping the right status slot serene across TODAY rows (§8.5).
	const unreadDot =
		!uncertainLabel && !linkDown && code === "complete" && unseenCompletion;
	const isRow = variant === "row";
	const Icon = uncertainLabel
		? HelpCircle
		: linkDown
			? WifiOff
			: code === "waiting"
				? Hourglass
				: code === "busy"
					? LoaderCircle
					: code === "approval" || code === "answer"
						? /* Needs input must not share failure's alert ring: warning and danger can converge for colour-blind readers, so the question silhouette carries the distinction. */
							MessageCircleQuestion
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
	// unread completion, and resting states (`interrupted`, `dormant`, `complete`,
	// `scheduled`) stay neutral so semantic warning/danger inks catch the eye
	// strictly for real blockers (`approval`, `answer`, `wedged`, `linkDown`)
	// and true turn failures (`error`).
	const ink = uncertainLabel
		? "text-ink-dim"
		: linkDown
			? reconnecting
				? "text-ink-dim"
				: "text-warning"
			: code === "waiting"
				? "text-ink-muted"
				: code === "busy"
					? "text-ink-muted motion-safe:animate-spin"
					: code === "wedged"
						? "text-warning"
						: code === "error"
							? "text-danger"
							: code === "approval" || code === "answer"
								? "text-warning"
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
 * Whether a sidebar row's rightmost single-slot status indicator replaces its
 * quiet relative timestamp (`statusIndicatorReplacesMeta`, redesign §8.4).
 *
 * Blocking gates/errors/wedged/linkDown/uncertain, active work (`busy`,
 * `waiting`, `delegating`, background work), open queued asks, and unseen
 * completions own the right-edge slot; settled read rows (and `scheduled`,
 * which pairs a subtle clock with its timestamp) keep the quiet relative time.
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
	return false;
}

export function ChatSessionStatus({
	row,
	nowSeconds = Date.now() / 1000,
	variant = "row",
}: {
	row: CanonicalSessionRow;
	nowSeconds?: number;
	variant?: SessionStatusVariant;
}) {
	const mark = sessionStatusMark(row, variant);
	const { Icon, ink, backgroundWork, unreadDot } = mark;
	const spoken = statusSpokenText(row, nowSeconds, mark);

	if (Icon === null && !unreadDot && !backgroundWork) {
		return <span className="sr-only">{spoken}</span>;
	}

	return (
		<span className="relative flex size-4 shrink-0 items-center justify-center">
			{unreadDot ? (
				<span
					aria-hidden="true"
					data-unread-dot=""
					className="size-1.5 rounded-full bg-ink-muted forced-colors:bg-[CanvasText]"
				/>
			) : Icon ? (
				<Icon
					className={cn(variant === "row" ? "size-3.5" : "size-4", ink)}
					aria-hidden="true"
				/>
			) : null}
			{backgroundWork && <BackgroundWorkLane />}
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
	const { Icon, ink, unreadDot } = sessionStatusMark(row, "badge");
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
			{unreadDot ? (
				<span
					aria-hidden="true"
					data-unread-dot=""
					className="size-1.5 rounded-full bg-ink-muted forced-colors:bg-[CanvasText]"
				/>
			) : Icon ? (
				<Icon className={cn("size-2", ink)} />
			) : null}
		</span>
	);
}
