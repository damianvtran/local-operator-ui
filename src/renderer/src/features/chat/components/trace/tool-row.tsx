/**
 * A tool call is an activity, whether the turn already grouped it or not.
 * Only the operation and its outcome belong on the scan line. Payload and
 * bookkeeping stay accessible through the same disclosure as other receipts.
 */
import { t } from "@shared/i18n";
import { useTextDirection } from "@shared/i18n/use-document-direction";
import { cn } from "@shared/lib/utils";
import { type ReactNode, memo, useEffect, useState } from "react";
import { KNOWN_EXTENSIONS, extensionOf } from "../../utils/file-kind";
import { getFileName } from "../../utils/get-file-name";
import { CalmReceiptDisclosure } from "./calm-receipt-disclosure";
import {
	AwaitingAcceptanceGlyph,
	DeliveryUnconfirmedGlyph,
	InboxOnlyGlyph,
	InterruptedGlyph,
	MailboxGlyph,
} from "./tool-glyphs";
import { normalizeIntent } from "./tool-group-header-model";
import {
	type SendDeliveryState,
	deliveryLabel,
	deliverySettledVerb,
	deliveryShortWord,
	deliveryTitle,
	deliveryWord,
	diffCount,
	displayName,
	formatDuration,
	formatSettledDuration,
	isDiffBodyTool,
	toolRowLabel,
} from "./tool-row-model";

export type ToolRowOutcome =
	| "running"
	| "success"
	| "error"
	| "interrupted"
	/** A partial delivery is neither a failure nor proof the intended recipient woke. */
	| "partial"
	/** Capture-only and unconfirmed calls must not announce success. */
	| "receipt"
	/** Planning rejected the call before execution. */
	| "not-run";

export type ToolRowProps = {
	/** Wire name for verb selection and expansion metadata. */
	toolName: string;
	/** A producer-supplied activity phrase outranks raw arguments and stdout. */
	intent?: string | null;
	/**
	 * The call's operation token (`toolOp`), for the meta tools whose name alone
	 * cannot say what the call did (`agent`, `team`, `hub`, and the rest of the
	 * op tier in `tool-row-model.ts`). Empty when the arguments are not in hand
	 * yet - a composing row - which takes the generic verb rather than guessing.
	 */
	op?: string;
	/**
	 * Draw the row with NO verb column, for a receipt whose summary is already a
	 * complete sentence (see the destructured `verbless` for why).
	 */
	verbless?: boolean;
	/** Pre-derived argument summary (`summaryFromArgs`). */
	summary: string;
	/** Explicit file identity, never parsed out of generic summary text. */
	filePath?: string | null;
	/** Only an eligible local file with an owning Canvas has this action. */
	onOpenFile?: () => void;
	/** A full diff owns its own scroll anchor and archive lifecycle. */
	directDiff?: boolean;
	/**
	 * What to show when `summary` turns out to be nothing but the tool's name.
	 *
	 * That case is dropped as a stutter (see the summary column below), which
	 * leaves the object column — the row's whole identity — empty. The caller
	 * knows facts this component does not, so it supplies the stand-in rather
	 * than this reaching for one: today the output's first line.
	 */
	summaryFallback?: string | null;
	/**
	 * Whether the object column is HELD PAST THE MARK THRESHOLD.
	 *
	 * The caller holds the column empty while a label read can still answer it
	 * (`labelPending`), and after `LABEL_HOLD_MARK_MS` of that hold the empty cell
	 * stops being honest about what the reader is waiting for. This is the LATE
	 * state of the same hold: static, textless, dim - see the cell below.
	 */
	summaryHold?: boolean;
	/**
	 * Let the summary WRAP instead of truncating. Default false, because a row's
	 * object is a glance and one line is the glance; a RECEIPT whose sentence ends
	 * in the ask id is the exception — truncated at a narrow width it lost exactly
	 * the token that tells two receipts apart (UX round 1, U1), so that row asks
	 * for its whole sentence at the cost of a second line.
	 */
	summaryWrap?: boolean;
	/**
	 * The summary is a sentence the CATALOGUE wrote (`composing · 2.4 KB`,
	 * `never sent`), not text built from the call's arguments.
	 *
	 * The summary cell forces `ltr` because it normally holds machine voice (a
	 * path, a command, an identifier). Keyed status copy is the other kind: it is
	 * written in the language and must read in that language's direction, or an
	 * RTL row prints its datum at the start edge, ahead of the status word, and a
	 * narrow row clips the status word first - the reverse of every LTR locale
	 * (design review round 1, D1). Default false: every other caller's summary is
	 * arguments, a name or a peer's text, and keeps the machine-voice direction.
	 */
	summaryIsCopy?: boolean;
	outcome: ToolRowOutcome;
	/**
	 * How a `send` call's delivery ended, when the result stated it
	 * (`details.delivery.state`). `null`/absent is "no statement" and leaves the
	 * row exactly as it was before the field existed.
	 *
	 * It refines `outcome` rather than replacing it: `partial` needs it to choose
	 * between its two words, and `error` uses it to say `not delivered` for a
	 * send instead of the generic `failed`. On any other outcome it is ignored.
	 */
	deliveryState?: SendDeliveryState | null;
	/**
	 * The settled verb the RESULT states, over the tool's own: Team Bridge's
	 * `Couldn't post in` for a refused or failed call, where `Posted in …
	 * refused` would be the row contradicting itself (the `Attempted` rule
	 * `deliverySettledVerb` applies to `send`). `null` keeps the tool's verb.
	 */
	settledVerb?: string | null;
	/**
	 * Named receipt label (e.g. `"Wake"`) used strictly when `outcome === "receipt"`
	 * so a receipt row renders `<receiptVerb> <summary>` without falling through
	 * to `"Called <toolName> <summary>"` or altering `TOOL_VERBS` for real calls.
	 */
	receiptVerb?: string | null;
	/** Optional inline metadata for event receipts without an execution clock. */
	trailingMeta?: ReactNode;
	/** A failed row's own trailing word; see `StatusCluster`'s copy. */
	failureWord?: string | null;
	/**
	 * Seconds. A settled row shows the tenth-of-a-second format under ten
	 * seconds. `null` on a settled row is a replay whose duration the transcript
	 * did not keep — omit the duration rather than claiming zero.
	 *
	 * A RUNNING row does not have this yet (the backend only reports a duration
	 * on `tool_execution_end`); it counts from `startedAt` instead.
	 */
	durationS: number | null;
	/**
	 * Wall-clock ms the call began executing, for a running row's own clock.
	 *
	 * A running row cannot get its elapsed time from `durationS`, which stays
	 * `null` until the call ends — so without this the row rendered `0s` for its
	 * whole life and a four-minute `bash` was indistinguishable from an instant
	 * one. The spec makes this number load-bearing: the empty status column says
	 * "still running" and the ticking clock says for how long.
	 */
	startedAt?: number | null;
	/** Lines added, when the call reported a diff. Zero renders nothing. */
	added?: number;
	/** Lines removed, when the call reported a diff. Zero renders nothing. */
	removed?: number;
	/** Detail behind the row's disclosure. Absent makes the row static. */
	details?: ReactNode;
	/** Open the disclosure initially (stories and measurement surfaces). */
	defaultOpen?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	/** Extra classes on the row. */
	className?: string;
	/** Rendered under the row, inside its ground: tool-result screenshots. */
	media?: ReactNode;
};

/**
 * The diff counters.
 *
 * Never `+0` or `-0`: a zero states that nothing was added, which is a
 * different claim from "the count is unknown", and the rows carrying no counts
 * are the second kind. `tabular-nums` so a column of counters stays a column.
 *
 * Keep the signed pair together in the nonshrinking verdict slot even when
 * the canvas narrows the transcript. The activity phrase yields first.
 */
const DiffCounters = ({
	added,
	removed,
	settledFresh = false,
}: {
	added: number;
	removed: number;
	settledFresh?: boolean;
}) => {
	if (added <= 0 && removed <= 0) return null;
	return (
		<span
			dir="ltr"
			className={cn(
				"inline-flex shrink-0 gap-1 text-meta tabular-nums",
				settledFresh && "lo-tool-state-fade",
			)}
		>
			{/*
			 * COLOURED AGAIN (operator report on PR #534, 2026-09-26): `+N` in
			 * `text-success`, `-N` in `text-danger` - the pair is meant to be
			 * scannable at a glance.
			 *
			 * D8 dimmed both (`ink-dim`) on the argument that the ledger states a
			 * state once. That argument was about the OUTCOME column, and these
			 * counters answer a DIFFERENT question: which side of the diff a count is,
			 * additions or deletions. The `+`/`-` glyphs carry that meaning and stay
			 * the primary channel, so the colour is reinforcement rather than the only
			 * signal - and `danger` on a deletion count is not the ledger claiming a
			 * failure (the only loud status in a trace is a FAILED call, and its word
			 * lives in the status column). `tabular-nums` keeps a column of them a
			 * column.
			 */}
			{added > 0 && <span className={cn("text-success")}>+{added}</span>}
			{removed > 0 && <span className={cn("text-danger")}>-{removed}</span>}
		</span>
	);
};

/** Name interruptions without reporting the user's stop as a failure. */
const OUTCOME_LABEL_KEY = {
	running: "",
	success: "ui.chat.canonical.tool_row.outcome.succeeded",
	error: "ui.chat.canonical.tool_row.outcome.failed",
	interrupted: "ui.chat.canonical.tool_row.outcome.interrupted",
	// NOT "failed": the call produced no result to fail, and the harness's own
	// verdict names what stopped it before it was sent to a tool. Announced
	// rather than silent for the same reason `error` is: it is a settled outcome
	// the row is the only carrier of, and a reader who cannot see the glyph would
	// otherwise hear only the size.
	"not-run": "ui.chat.canonical.tool_row.outcome.never_ran",
	// The partial states do not announce through the table: their sentence is
	// `SEND_DELIVERY_LABEL`'s (`delivered, wake unconfirmed` / `delivery
	// unconfirmed`), which says more than the drawn word and is rendered where
	// the drawn one is (`StatusCluster`). Empty here rather than a shorter
	// duplicate, so the row cannot read its own outcome out twice.
	partial: "",
	// Nothing to report: a receipt is not an action, so it has no outcome to
	// announce. Silence here is not the running row's silence — that one is
	// covered by the working line, which names the running phase in turn.
	receipt: "",
} as const;

/**
 * The row's verdict word for `outcome`, resolved when the row renders.
 *
 * Keyed rather than literal, and resolved in a function rather than held in a
 * table of English: a module-level `t()` freezes the locale the process started
 * in, so the word would stay in the language the app launched with.
 */
const outcomeLabel = (outcome: ToolRowOutcome): string => {
	const key = OUTCOME_LABEL_KEY[outcome];
	return key === "" ? "" : t(key);
};

/** The row's clock ticks at 1Hz because it shows whole seconds (`CLOCK_INTERVAL_S`). */
const ROW_CLOCK_MS = 1000;

/**
 * Seconds elapsed since `startedAt`, re-rendered once a second; `null` when the
 * row is not running.
 *
 * The interval exists only while a row is actually running, so a settled
 * transcript of forty rows holds zero timers — which is why this is scoped to
 * `StatusCluster` rather than hoisted to the transcript: the common case is
 * that nothing is running, and one shared ticker would repaint every memoised
 * row each second to move one number.
 *
 * Seeded synchronously rather than at the first tick so a row that mounts into
 * an already-running call (a reconnect, or scrolling it back into view) shows
 * the true elapsed time immediately instead of restarting at `0s`.
 */
function useRunningElapsed(startedAt: number | null): number | null {
	const [elapsed, setElapsed] = useState<number | null>(() =>
		startedAt === null ? null : Math.max(0, (Date.now() - startedAt) / 1000),
	);
	useEffect(() => {
		if (startedAt === null) {
			setElapsed(null);
			return;
		}
		const read = () => setElapsed(Math.max(0, (Date.now() - startedAt) / 1000));
		read();
		const timer = window.setInterval(read, ROW_CLOCK_MS);
		return () => window.clearInterval(timer);
	}, [startedAt]);
	return elapsed;
}

/** Only active or exceptional outcomes compete with the activity summary.
 * Successful calls with details put their bookkeeping in the expanded body. */
const StatusCluster = ({
	toolName = "",
	outcome,
	deliveryState = null,
	failureWord = null,
	durationS,
	startedAt,
	trailingMeta,
	settledFresh = false,
	settledDurationFresh = false,
}: {
	/** Picks the tool-specific delivery copy (`bridge` rewords `unconfirmed`). */
	toolName?: string;
	/**
	 * A failed row's own trailing word, over the generic `failed`: Team Bridge's
	 * `refused · not_member` / `failed · post_failed`, which name the cause the
	 * reader acts on. Drawn in the same danger ink as the word it replaces.
	 */
	failureWord?: string | null;
	outcome: ToolRowOutcome;
	/**
	 * How a `send` call's delivery ended, when the result stated it. Only the two
	 * states that draw a WORD need it here: it picks which word (`wake unconfirmed`
	 * or `unconfirmed`), the mark beside it, and the spoken label.
	 */
	deliveryState?: SendDeliveryState | null;
	durationS: number | null;
	startedAt?: number | null;
	/** Optional right-aligned metadata rendered strictly on `outcome === "receipt"`. */
	trailingMeta?: ReactNode;
	/** True only after a live `running -> settled` transition on this mounted row. */
	settledFresh?: boolean;
	/**
	 * True only when the settled duration is appearing from an empty slot (the
	 * running row had no live clock). When a ticking clock was already painted,
	 * the duration stays at steady full opacity so settling never blinks.
	 */
	settledDurationFresh?: boolean;
}) => {
	const running = outcome === "running";
	const elapsed = useRunningElapsed(running ? (startedAt ?? null) : null);
	/*
	 * SUCCESS IS SILENT (§E1/D8). A settled successful row draws no outcome mark
	 * at all: the per-row tick said the same thing forty times down the ledger and
	 * was the second loudest column in it. What the tick carried is not lost — the
	 * accessible name still states the outcome — but the screen stops repeating it.
	 *
	 * FAILURE takes the WORD instead of a mark, rendered below. `not-run` shares
	 * the treatment and keeps its own words (`never ran`): shape was the primary
	 * channel only while both drew a glyph, and a word is unambiguous.
	 */
	const failedLike = outcome === "error" || outcome === "not-run";
	/*
	 * THE AMBER MIDDLE, AND WHY IT IS A THIRD TREATMENT rather than one of the two
	 * above. A `send` that settled `mailbox` or `unconfirmed` is not a success - a
	 * silent row would say the wake was answered and it was not - and it is not a
	 * failure, which is the claim this whole state model exists to stop making. So
	 * it prints a WORD like a failure does, in the WARNING role (`warning` is
	 * already this app's "attention, not failure": the parked-approval ink, and
	 * the TUI's `tool.status.partial_glyph`), and it draws a MARK of its own beside
	 * that word.
	 *
	 * The mark is not decoration: two states share this treatment, and the amber
	 * step is deliberately not the only thing telling them apart - each draws its
	 * own SHAPE (`MailboxGlyph`, `DeliveryUnconfirmedGlyph`) beside its own WORD, so
	 * a reader with no colour still reads `mailbox` from `unconfirmed`.
	 */
	const partial = outcome === "partial";
	/*
	 * THE STATE WORD, at `text-meta`/500, on the trailing edge where the eye
	 * already is for the duration (§E1). For a `send` that stated its delivery this
	 * is `SEND_DELIVERY_WORD` (`wake unconfirmed`, `delivery unconfirmed`,
	 * `not delivered`) and the ink is the ROLE - amber for the two partial states,
	 * danger for `failed`; every other failure keeps its own words (`failed`,
	 * `never ran`) in the danger role.
	 */
	const stateWord = deliveryWord(deliveryState, toolName);
	const word = partial
		? stateWord
		: failedLike
			? (stateWord ?? failureWord ?? outcomeLabel(outcome))
			: null;
	const wordInk = partial ? "text-warning" : "text-danger";
	// On narrow rows, partial delivery has both a short word and a distinct
	// mark. Failures have no mark, so never shed their word to make room for
	// a duration. These thresholds are relative to the pane, not the window.
	const shortWord = partial ? deliveryShortWord(deliveryState, toolName) : null;
	const wordClass = cn(
		"font-medium text-meta",
		wordInk,
		settledFresh && "lo-tool-state-fade",
		partial &&
			(shortWord
				? "hidden @[40rem]/toolrow:inline"
				: "hidden @[19rem]/toolrow:inline"),
	);
	const shortWordClass = cn(
		"font-medium text-meta",
		wordInk,
		settledFresh && "lo-tool-state-fade",
		"hidden @[20rem]/toolrow:inline @[40rem]/toolrow:hidden",
	);
	/*
	 * The word the row STATES and the words it SPEAKS are not the same sentence for
	 * the partial states: the drawn word is short enough to sit at the row's edge
	 * (`wake unconfirmed`) while the spoken one carries the fact the word abbrevi-
	 * ates (`delivered, wake unconfirmed`). Where the two differ the drawn word is
	 * `aria-hidden` and only the spoken label reaches assistive tech; where they are
	 * the same string (the failure words) the drawn text is already the announce-
	 * ment and nothing is repeated - the rule the sr-only span below has always had.
	 */
	const spoken = partial ? deliveryLabel(deliveryState, toolName) : null;
	const title = partial ? deliveryTitle(deliveryState, toolName) : undefined;
	/*
	 * The outcome MARK: the interrupted slashed circle, or the partial state's own
	 * shape. Its ink used to be hueless (`ink-dim`) because the word carried the
	 * statement alone; the partial pair takes the WARNING ink so the mark and the
	 * word beside it read as one statement, which is what the TUI's `◐` does
	 * (`tool.status.partial_glyph`). `interrupted` keeps the hueless mark - that is
	 * a statement about the mark (the USER stopped the call), not about the row.
	 */
	const Glyph = partial
		? deliveryState === "mailbox"
			? MailboxGlyph
			: deliveryState === "unconfirmed"
				? DeliveryUnconfirmedGlyph
				: deliveryState === "inbox_only"
					? InboxOnlyGlyph
					: deliveryState === "awaiting_acceptance"
						? AwaitingAcceptanceGlyph
						: null
		: outcome === "interrupted"
			? InterruptedGlyph
			: null;
	/*
	 * The mark's ink follows the MARK, not the outcome (QA round 1, Q3): with a
	 * `partial` outcome and no state there is no glyph to tint, and the empty span
	 * kept the warning ink it could not spend. Unreachable from the app - the
	 * ladder derives `partial` FROM the state - but an empty slot tinted amber is
	 * the kind of reading a screenshot later cannot tell from a real one.
	 */
	const glyphInk = Glyph && partial ? "text-warning" : "text-ink-dim";
	/*
	 * The status column of a RUNNING row, which is either its own clock or
	 * NOTHING AT ALL.
	 *
	 * A composing row passes `startedAt: null` because nothing has run yet — the
	 * model is still dictating the arguments — and this used to fall through to
	 * `?? 0`, painting `0s` on the one row that is demonstrably doing something.
	 * The TUI refuses to paint an execution time for that state at all
	 * (`tool_card.py:2503-2507`: "Nothing has RUN, so there is no execution time
	 * to report") and keeps the dictation clock in the summary beside the byte
	 * count. The app keeps the phase age on the working line instead, so the slot
	 * here stays RESERVED and empty: the column still holds, and the row no longer
	 * claims a call took no time to compose itself.
	 */
	const text = running
		? startedAt == null
			? ""
			: formatDuration(elapsed ?? 0)
		: formatSettledDuration(durationS);
	return (
		<span className={cn("flex shrink-0 items-center gap-1.5")}>
			{/*
			 * THE STATE WORD, at `text-meta`/500, on the trailing edge where the eye
			 * already is for the duration (§E1). This is the row's only loud ink, and
			 * it is printed for a settled FAILURE (`danger`, its own words) and for a
			 * `send` whose delivery the result stated (`SEND_DELIVERY_WORD`, in the
			 * role that state earns: `warning` for the two partial states, `danger` for
			 * `not delivered`).
			 */}
			{word ? (
				<span
					className={wordClass}
					// The hover is the explanation the word cannot fit: it exists for the
					// two partial states only (`SEND_DELIVERY_TITLE`), and `send` is the one
					// row whose word is a hedge rather than a verdict.
					title={title}
					// Spoken by the sr-only label instead, where the two differ.
					aria-hidden={spoken ? true : undefined}
				>
					{word}
				</span>
			) : null}
			{word && shortWord ? (
				<span
					className={shortWordClass}
					title={title}
					aria-hidden={spoken ? true : undefined}
					data-status-word="short"
				>
					{shortWord}
				</span>
			) : null}
			{/* Reserve a box only for real marks, never for screen-reader text. */}
			<span
				className={cn(
					"flex shrink-0 [&_svg]:size-3.5",
					Glyph && "size-3.5",
					glyphInk,
					settledFresh && Boolean(Glyph) && "lo-tool-state-fade",
				)}
			>
				{Glyph ? <Glyph aria-hidden={true} /> : null}
				{/*
				 * The outcome in words, for a reader who cannot see the glyph.
				 *
				 * The mark itself is `aria-hidden` — it is decorative to assistive
				 * tech — so without this a row announced its name, summary and
				 * duration but never whether the call succeeded, which is the one
				 * fact the row exists to carry. `sr-only` is the established idiom
				 * here. A running row says nothing: the working line already
				 * announces the phase in its own live region, and repeating it per
				 * row would read the whole ledger out on every tick.
				 */}
				{/* Announced, never drawn twice: the failure word above is already
				    text, so repeating it here would read the row's outcome out twice. */}
				{!failedLike && outcomeLabel(outcome) ? (
					<span className={cn("sr-only")}>{outcomeLabel(outcome)}</span>
				) : null}
				{/* The partial states' SPOKEN sentence, which is longer than the word the
				    row draws (`SEND_DELIVERY_LABEL`); the drawn word is `aria-hidden`
				    above so the two do not both announce. */}
				{spoken ? <span className={cn("sr-only")}>{spoken}</span> : null}
			</span>
			{outcome === "receipt" && trailingMeta ? (
				trailingMeta
			) : (
				<span
					className={cn(
						"hidden text-ink-dim text-meta tabular-nums @[19rem]/toolrow:inline",
						settledDurationFresh && Boolean(text) && "lo-tool-state-fade",
					)}
				>
					{text}
				</span>
			)}
		</span>
	);
};

export const ToolRow = memo(function ToolRow({
	toolName,
	intent,
	op = "",
	/*
	 * THE ROW'S SENTENCE IS ITS WHOLE LABEL (design round 2, D13).
	 *
	 * A receipt whose summary already opens with the receipt's own verb stuttered:
	 * `ask_response` painted "Asked Answered late - the agent was told (ask a-91be)",
	 * the name column's verb running straight into the sentence's first word. This is
	 * the designer's own first remedy - drop the label when the sentence already
	 * carries it - applied to the ask receipt FAMILY rather than keyed on the leading
	 * word, because the timeout row reads better without it too ("Timed out after 15m
	 * - the agent goes ahead without your answer") and a string test would have to
	 * know each sentence's first word.
	 *
	 * The verb column is SKIPPED rather than blanked, so the row's gap does not hold
	 * a space for a word that is not there.
	 */
	verbless = false,
	summary,
	filePath,
	onOpenFile,
	directDiff = false,
	summaryFallback = null,
	summaryHold = false,
	summaryWrap = false,
	summaryIsCopy = false,
	outcome,
	deliveryState = null,
	settledVerb = null,
	receiptVerb = null,
	trailingMeta,
	failureWord = null,
	durationS,
	startedAt = null,
	added = 0,
	removed = 0,
	details,
	defaultOpen = false,
	open,
	onOpenChange,
	className,
	media,
}: ToolRowProps) {
	/* A subscription, not a value: `outcomeLabel` resolves through `t()` when the
	 * row renders, and an interface-language switch has to repaint the verdict
	 * word rather than wait for the next stream event. `useTextDirection` is the
	 * same subscription (it reads `useI18nLocale`) and also answers the locale's
	 * direction, which a keyed-copy summary takes (see `summaryIsCopy`). */
	const direction = useTextDirection();
	const running = outcome === "running";
	const hasRunningClock = running && startedAt != null;
	/*
	 * Live post-mount settle transitions (strictly post-mount, never on history
	 * or cold open): fade ONLY genuinely newly-appearing marks (`DiffCounters`,
	 * error/partial `Glyph`, verdict word, and duration appearing from an empty
	 * slot when the running row had no live clock). Already-visible summary text
	 * and ticking durations stay at steady full opacity so updates never blink.
	 * `settledFresh` / `settledDurationFresh` clear after the settle fade window
	 * so resizing a settled row across container-query breakpoints never replays.
	 */
	const [rowMotion, setRowMotion] = useState<{
		prevOutcome: ToolRowOutcome;
		prevHadRunningClock: boolean;
		settledFresh: boolean;
		settledDurationFresh: boolean;
	}>({
		prevOutcome: outcome,
		prevHadRunningClock: hasRunningClock,
		settledFresh: false,
		settledDurationFresh: false,
	});
	if (
		rowMotion.prevOutcome !== outcome ||
		rowMotion.prevHadRunningClock !== hasRunningClock
	) {
		const justSettled =
			rowMotion.prevOutcome === "running" && outcome !== "running";
		const restarted =
			rowMotion.prevOutcome !== "running" && outcome === "running";
		setRowMotion({
			prevOutcome: outcome,
			prevHadRunningClock: hasRunningClock,
			settledFresh: justSettled
				? true
				: restarted
					? false
					: rowMotion.settledFresh,
			settledDurationFresh: justSettled
				? !rowMotion.prevHadRunningClock
				: restarted
					? false
					: rowMotion.settledDurationFresh,
		});
	}
	const settledFresh = rowMotion.settledFresh;
	const settledDurationFresh = rowMotion.settledDurationFresh;
	useEffect(() => {
		if (!settledFresh && !settledDurationFresh) return;
		if (
			typeof window !== "undefined" &&
			window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
		) {
			setRowMotion((prev) =>
				prev.settledFresh || prev.settledDurationFresh
					? { ...prev, settledFresh: false, settledDurationFresh: false }
					: prev,
			);
			return;
		}
		const timer = window.setTimeout(() => {
			setRowMotion((prev) =>
				prev.settledFresh || prev.settledDurationFresh
					? { ...prev, settledFresh: false, settledDurationFresh: false }
					: prev,
			);
		}, 180);
		return () => window.clearTimeout(timer);
	}, [settledFresh, settledDurationFresh]);
	const name = displayName(toolName);
	const effectiveReceiptVerb =
		outcome === "receipt" ? (receiptVerb ?? null) : null;
	const { verb: verbText, object } = toolRowLabel(
		toolName,
		summary,
		// Exclude stdout before composing the label, not the entire object:
		// an argument-less MCP call still has a useful action name.
		details ? null : summaryFallback,
		running,
		op,
		/*
		 * The one row whose settled verb its own result overrides (UX round 1, U8):
		 * a `send` that provably delivered nothing must not open with `Sent`.
		 * Receipt rows with `receiptVerb` (e.g. `"Wake"`) bypass the generic
		 * `"Called <name>"` fallback cleanly without touching `TOOL_VERBS`.
		 */
		effectiveReceiptVerb ?? settledVerb ?? deliverySettledVerb(deliveryState),
		effectiveReceiptVerb !== null,
	);

	// Status copy (queued, never sent, etc.) and a delivery's confirmed failure
	// must not be overwritten by the intent to perform an action that never ran.
	// The question outranks an ask's intent, but never its pre-start phase.
	// Keep it in this row so an open group retains the clock and final timing.
	const ask =
		toolName.trim().toLowerCase() === "ask" &&
		!summaryIsCopy &&
		(running || outcome === "success");
	const activity =
		ask || summaryIsCopy || settledVerb || deliverySettledVerb(deliveryState)
			? null
			: normalizeIntent(intent);
	const omitPayload =
		!summaryIsCopy &&
		!!details &&
		!verbless &&
		!receiptVerb &&
		(name === "bash" || name === "eval" || name === "wait");
	const verb =
		omitPayload && name === "bash"
			? running
				? t("ui.chat.trace.action.code.running")
				: t("ui.chat.trace.action.code.settled")
			: verbText;
	const summaryText = omitPayload
		? ""
		: ask
			? object || normalizeIntent(intent) || ""
			: object === name && toolName.toLowerCase().startsWith("mcp__")
				? name.split("_").join(" ")
				: object;
	const fileName = filePath ? getFileName(filePath.replace(/[/\\]+$/, "")) : "";
	// A file's action and target answer different questions. Keep the intent
	// when it adds context, but never echo the target (or its full path).
	const fileIntent =
		fileName && activity && !activity.includes(fileName) ? activity : null;
	const title = fileName
		? `${fileIntent ?? verb} ${fileName}`
		: (activity ??
			[verbless ? null : verb, summaryHold ? null : summaryText]
				.filter(Boolean)
				.join(ask ? " · " : " "));
	// Keep a recognized extension readable when a narrow line elides the
	// stem. An arbitrary dotted tail can itself be unbounded, so don't pin it.
	const extension = fileName && extensionOf(fileName);
	const suffix =
		extension && KNOWN_EXTENSIONS.has(extension)
			? fileName.slice(fileName.lastIndexOf("."))
			: "";
	const filename = fileName && (
		<bdi dir="ltr" className="flex min-w-0">
			<span className="truncate">
				{suffix ? fileName.slice(0, -suffix.length) : fileName}
			</span>
			{suffix && <span className="shrink-0">{suffix}</span>}
		</bdi>
	);
	const fileAction =
		filename && onOpenFile ? (
			<button
				type="button"
				aria-label={fileName}
				className="pointer-events-auto relative -mx-0.5 min-h-6 min-w-0 cursor-pointer truncate rounded-sm px-1 font-sans text-body-sm text-ink-muted underline-offset-2 hover:text-ink hover:underline focus-visible:outline-offset-0! focus-visible:underline"
				title={t("ui.chat.canonical.link_actions.open_in_canvas")}
				onClick={onOpenFile}
			>
				{filename}
			</button>
		) : null;
	const line = (
		<span
			className="inline-flex min-w-0 max-w-full items-center gap-1.5"
			aria-busy={running || undefined}
		>
			{fileName ? (
				<>
					<span
						dir={fileIntent ? "auto" : direction}
						data-trace-verb={verb}
						className="min-w-0 truncate"
					>
						{fileIntent ?? verb}
					</span>
					{!fileAction && (
						// The label shrink-wraps. Measure against the tool row, not
						// the label, so even a short verb keeps a fitting name intact.
						<span className="max-w-[60cqi] shrink-0 truncate text-ink-muted">
							{filename}
						</span>
					)}
				</>
			) : activity ? (
				<bdi dir="auto" data-trace-verb="" className="min-w-0 truncate">
					{activity}
				</bdi>
			) : (
				<>
					{!verbless && (
						<span
							data-trace-verb=""
							className="min-w-0 truncate transition-colors duration-fast ease-out-quart"
							title={outcome === "receipt" ? verb : `${verb} (${name})`}
						>
							{verb}
							{ask && summaryText ? " · " : null}
						</span>
					)}
					{summaryHold || summaryText ? (
						<span
							className={cn(
								summaryWrap
									? "min-w-0 break-words whitespace-normal"
									: "min-w-0 flex-1 truncate",
							)}
							title={summaryHold ? undefined : summaryText}
						>
							{summaryHold ? (
								<>
									<span
										className="text-ink-dim"
										data-label-hold="true"
										aria-hidden={true}
									>
										…
									</span>
									<span className={cn("sr-only")}>
										{t("ui.chat.canonical.tool_row.pending")}
									</span>
								</>
							) : (
								<bdi dir={ask ? "auto" : summaryIsCopy ? direction : "ltr"}>
									{summaryText}
								</bdi>
							)}
						</span>
					) : null}
				</>
			)}
		</span>
	);
	// Only successful mutations can attest to changes. A read, failed edit or
	// archive-only capture must not claim that anything was written.
	const quietSuccess = outcome === "success" && !!details;
	const diffTool = isDiffBodyTool(toolName);
	const status = (
		<>
			{diffTool && outcome === "success" && (
				<DiffCounters
					added={diffCount(added)}
					removed={diffCount(removed)}
					settledFresh={settledFresh}
				/>
			)}
			{quietSuccess ? (
				<span className="sr-only">{outcomeLabel(outcome)}</span>
			) : (
				<StatusCluster
					toolName={toolName}
					outcome={outcome}
					deliveryState={deliveryState}
					failureWord={failureWord}
					durationS={durationS}
					startedAt={startedAt}
					trailingMeta={outcome === "receipt" ? trailingMeta : undefined}
					settledFresh={settledFresh}
					settledDurationFresh={settledDurationFresh}
				/>
			)}
		</>
	);
	const body = (
		<CalmReceiptDisclosure
			className={cn("@container/toolrow", className)}
			label={line}
			inlineAction={fileAction}
			// Do not keep the pager mounted through exit: even an immediate
			// reopen after Back must start in full mode, at the first line.
			animate={!directDiff}
			title={title}
			status={status}
			wrap={summaryWrap}
			defaultOpen={defaultOpen}
			open={open}
			onOpenChange={onOpenChange}
		>
			{details ? (
				<>
					{quietSuccess || activity || filePath ? (
						<div className="flex min-w-0 flex-wrap items-center gap-1.5 text-ink-muted text-meta">
							<bdi dir="ltr" className="break-all">
								{name}
							</bdi>
							{filePath && (
								<bdi dir="ltr" className="break-all">
									{filePath}
								</bdi>
							)}
							{quietSuccess && durationS != null && (
								<span className="tabular-nums">
									{formatSettledDuration(durationS)}
								</span>
							)}
						</div>
					) : null}
					{details}
				</>
			) : undefined}
		</CalmReceiptDisclosure>
	);

	if (!media) return body;
	// Images and players are independent of disclosure state.
	return (
		<div className={cn("flex flex-col")}>
			{body}
			{media}
		</div>
	);
});
