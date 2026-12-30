/**
 * The collapsed-turn-summary model: one bar over a completed turn's
 * pre-answer rows (the frozen design's §4, "Option C").
 *
 * WHY A VIEW TIER AND NOT A RECORD. A collapsed run keeps every record id,
 * order and gap tier it had; the bar is a collapsed VIEW of a contiguous
 * slice, exactly as `TraceFold` is a collapsed view of a run of calls
 * (`trace-fold-model.ts:26-34`'s doctrine). So this module is pure — rows in,
 * plan out — and the reducer, the wire and the canonical model are untouched.
 *
 * THE UNIT IS A RUN (`runsOf`), NOT A RECORD OR A FOLD: the rows between the
 * turn's opening user message and the answer it worked towards, with a user
 * message that arrived mid-turn folded in as a steer. That is the same unit
 * the caption rule and the foot line use, which is what stops a steered turn's
 * bar from disagreeing with its own foot (F5 in the design).
 *
 * WHAT COLLAPSES, in one sentence: a run that is not the live one, that has
 * at least one row the reader is not already owed (a hidden row — see
 * `staysVisibleWhileCollapsed` for the pinned ones), and that either opens
 * with its own user row in the list or has its CLOSING ANSWER in it.
 *
 * THE SECOND HALF IS THE END-LOADED RULE (operator report, 2026-09-29): a run
 * whose head lies a few fetched pages above the window still condenses from the
 * LOADED span — the bar describes exactly the rows on hand — instead of
 * rendering head-cut until the reader pulls the head in. The old rule ("a
 * summary may only ever describe rows that are actually on hand") reached for
 * the right property and refused too much: the counts below already read
 * nothing but the rows in the list, and a bar over a head-cut run states NO
 * duration rather than one fabricated from the first loaded row. The window
 * snap and the bounded align fetch (`snapWindowToRunBoundary`,
 * `alignWalkDecision`) stay as refinements that bring the head in when it is
 * cheap; neither is a precondition any more.
 *
 * SEGMENTS, NOT ONE BAR (issue #665). A run's hidden rows are partitioned into
 * ordered disjoint SEGMENTS by `turn-segments.ts`, one bar each, around the rows
 * that must stay on screen: the pinned rows, the ELECTED ANSWER (the last
 * response cycle's close, not the last message emitted) and the trailing
 * statements. A bar therefore never precedes a pinned row that happened before
 * it, and a reply written after the session was disposed is a labelled follow-up
 * bar BELOW the answer instead of a row that takes the answer's place. The
 * run-level `facts` are the TURN's (through the answer); each segment carries its
 * own.
 *
 * EVERYTHING ELSE — counts, failure classification, the hover sentence — is
 * reused from the shipped fold vocabulary (`foldSummary`, `ledgerName`) or
 * stated in ONE function (`isFailedCall`) whose body swaps to the sibling
 * session's shared outcome predicate the day it lands.
 */

import { splitSpokenSummary } from "../../voice/spoken-summary";
import {
	EMPTY_SENDER,
	type PeerSender,
	peerIdentity,
	peerName,
} from "../components/trace/receipt-row-model";
import type { HubReceipt } from "../components/trace/receipt-row-model";
import {
	type ActiveToolFacts,
	type BrowsingTargetFacts,
	type WebFaviconTargetFacts,
	dedupeIntents,
	latestToolIntent,
} from "../components/trace/tool-group-header-model";
import {
	displayName,
	isPartialDelivery,
	summaryFromArgs,
	toolOp,
} from "../components/trace/tool-row-model";
import type { TranscriptDisplayMode } from "../transcript-display-mode";
import { hasMarkdownMedia } from "../utils/markdown-media";
import { markdownReplyBody } from "../utils/reply-utils";
import { backgroundProposal } from "./backdrop-proposal";
import {
	isImageGenTool,
	isVideoGenTool,
	videoJobIdOf,
} from "./image-gen-card-model";
import { isMusicGenTool, musicJobIdOf } from "./music-gen-tool";
import { isPlacesTool } from "./places-card-model";
import { freezeRecordDeep } from "./record-immutability";
import {
	type FoldCountSegment,
	type FoldSummaryAction,
	foldSummarySpec,
	foldUnitSeparator,
	workedSeconds,
	workedSecondsOf,
} from "./trace-fold-model";
import {
	type TranscriptImage,
	type TranscriptRecord,
	isInterruptedFault,
	isPictureRef,
} from "./transcript-reducer";
import {
	type Row,
	type TurnRun,
	hasVisibleProse,
	isStatementRow,
	ledgerName,
	paintsSomething,
	runsOf,
} from "./transcript-rows";
import {
	type QuietGroupFamily,
	type SegmentLabelKind,
	type SegmentSpan,
	type TriggerKind,
	type TurnCycle,
	cyclesOf,
	isCompletionMarker,
	isQuietTurnCall,
	isQuietTurnClose,
	isTerminalMarker,
	labelWordOf,
	partitionRun,
	reportsCompletedThought,
	segmentIsCompleted,
	segmentLabelKind,
	triggerOf,
} from "./turn-segments";
import {
	isWebQueryToolName,
	webActivityMsFromRecord,
	webTargetUrlsFromArgs,
	webTargetUrlsFromSearchOutput,
} from "./web-favicon-target";

const BROWSER_TAB_ID_RE = /^#?(\d+)$/;

/**
 * How many of the newest tool rows may still count as "recently browsing".
 * A browser call anchors the header's site favicon while it is among the last
 * three tool rows, so one or two interleaved non-browser calls (`read`, `edit`,
 * a thinking gap) cannot make the icon collapse and re-enter between browser
 * steps. Beyond that the group is doing non-browsing work and the icon leaves.
 */
export const BROWSING_ANCHOR_RECENT_TOOL_WINDOW = 3;

/**
 * Extracts the site a `browser` call drives from its tool args: the URL for
 * `open`/`goto` and an explicit positive numeric `tab` (or `#N` string).
 * URL-less actions (`click`, `snapshot`, ...) return an empty target; the
 * favicon selector resolves those against the session's held tab.
 */
function browsingTargetFromArgs(args: unknown): BrowsingTargetFacts {
	const target: BrowsingTargetFacts = {};
	if (!args || typeof args !== "object" || Array.isArray(args)) return target;
	const record = args as Record<string, unknown>;
	if (typeof record.url === "string" && record.url.trim().length > 0) {
		target.browsingUrl = record.url.trim();
	}
	if (
		typeof record.tab === "number" &&
		Number.isInteger(record.tab) &&
		record.tab > 0
	) {
		target.browsingTabId = record.tab;
	} else if (typeof record.tab === "string") {
		const tabMatch = BROWSER_TAB_ID_RE.exec(record.tab.trim());
		if (tabMatch) {
			const parsedTab = Number.parseInt(tabMatch[1], 10);
			if (Number.isSafeInteger(parsedTab) && parsedTab > 0) {
				target.browsingTabId = parsedTab;
			}
		}
	}
	return target;
}

/**
 * Whether a record stays on screen while its run is collapsed.
 *
 * THE PIN LIST, deliberately in ONE function: the design round can flip any
 * single member without touching the partition, the counts or the render pass.
 * Each member is a row a collapsed turn cannot be read without:
 *
 * - `compaction` — the conversation's memory statement: rare, and the §E3
 *   precedent already pins it as a statement so `[user][answer][compaction]`
 *   keeps its caption.
 * - a `notice` with `complete === true` — "Stopped with an error" /
 *   "Interrupted", the transcript's own "this turn is over" records
 *   (`working-line-model.ts`'s two marker texts). These are HOW the interrupted
 *   cases (§5 cases 6-8) stay legible on a collapsed turn.
 * - a linked user-action notice — a running tool is waiting for the operator;
 *   the reducer removes the instruction as soon as the wait no longer holds.
 * - a `custom` at `level === "error"` — `session_incident`, the reason a turn
 *   died. The row that says why the thing below the bar stopped must not be
 *   one more hidden row.
 *
 * NARROWED FOR THE OPERATOR'S FEEDBACK (2026-09-29, issue #5): `peer` and
 * `wake` delivery receipts were pinned in v1 under the fold tier's argument
 * ("a receipt hidden inside a summary of work would be a message the reader
 * never saw", `canonical-transcript.tsx`'s fold comment). Real use overrides
 * it: inside a completed turn these receipts are the bulk of the visual weight
 * — "the sends and receives within these periods ... stick out and take up
 * space/distract visually" — and they are IN-TURN evidence of the work rather
 * than a message between turns; the reader who wants them is one press away on
 * the bar's own expansion. The pin list now keeps only the rows a collapsed
 * turn cannot be read without: the memory statement, the terminal/incident
 * markers and the user's questions and recorded answers.
 *
 * Everything else inside the span hides: tool rows, in-between assistant
 * prose, peer and wake receipts, info-level `custom` receipts (including
 * `job_result`), info notices, subagent-end lines.
 */
export function staysVisibleWhileCollapsed(record: TranscriptRecord): boolean {
	// Questions and recorded decisions belong to the conversation, not its tool log.
	// Pin both halves so a late answer remains in order with its preceding timeout.
	if (record.kind === "ask_response" || record.kind === "ask_timeout")
		return true;
	// A disabled, stalled or blind watch needs attention even in a long tool
	// run. It still triggers the same turn; pin its explanation, not a new turn.
	if (record.kind === "custom" && record.monitorAlert) return true;
	if (record.kind === "notice" && record.userAction !== undefined) return true;
	// A folded thumbnail cannot replace the user's explicit review action.
	if (backgroundProposal(record)) return true;
	/*
	 * Apart from asks, pin TERMINAL markers (`boundaryKindOf(record) === "terminal"`:
	 * completion/stopped notices and error-level session incidents). Mid-turn
	 * `compaction` rows roll up cleanly inside their tool group instead of
	 * splitting `[tool 1, compaction, tool 2]` into separate bars (they stay
	 * inspectable inside the expanded rail, and a standalone `/compact` after a
	 * closing answer remains visible via `isStatementRow`).
	 */
	return isTerminalMarker(record);
}

/**
 * A between-step note that "Show progress updates" off may fold: the agent's
 * prose beside its own tool calls, and nothing else. An unknown `callsTools`, any
 * other stop reason, a widget, an image, a fault or `prominentProse` (the turn's
 * last words, or an ask's introduction) keeps the row on screen.
 */
function isRoutineNote({ record, prominentProse }: Row): boolean {
	return (
		record.kind === "assistant" &&
		!record.streaming &&
		record.callsTools === true &&
		record.stopReason === "toolUse" &&
		!record.error &&
		!record.truncated &&
		!record.inlineUi &&
		!record.images?.length &&
		!prominentProse
	);
}

const PROGRESS_MEDIA = new WeakMap<TranscriptRecord, boolean>();

// Only otherwise-foldable notes are inspected. The parser sees the same body as
// an AssistantRow, not the wire's reply quotes or the separate spoken summary.
function hasProgressMedia(record: TranscriptRecord): boolean {
	if (record.kind !== "assistant") return false;
	const known = PROGRESS_MEDIA.get(record);
	if (known !== undefined) return known;
	const content = markdownReplyBody(record.text);
	const body =
		splitSpokenSummary(content, { streaming: false })?.body ?? content;
	const media = hasMarkdownMedia(body.trimEnd());
	PROGRESS_MEDIA.set(record, media);
	return media;
}

/**
 * Whether a run currently renders CONDENSED: at least one of its bars is closed.
 *
 * The supplement block condenses with its turn (memo §2.8/§2.11: "one line, no
 * frames mounted while condensed - and restores on expand"), and this is the
 * one reading of the collapse plan that fact is allowed to come from. The
 * block does NOT re-derive it: the caller passes this answer into the row
 * (design round 1, D1.1).
 *
 * `segment.collapsed` is the plan's statement that the span renders as a bar,
 * and it is deliberately independent of the reader's own expansion (an opened
 * bar still renders - its children mount when `open` is set). The reader's
 * side is the same set the bar's own `open` prop reads (`openRuns`), so a bar
 * the reader just opened is not "closed" here and the block restores in the
 * same commit the rows return: one state, two readers, no second owner.
 */
export function runIsCondensed(
	run: RunCollapsePlan,
	openRuns: ReadonlySet<string> | undefined,
	options?: { artifactOwner: string },
): boolean {
	if (options !== undefined) {
		// An ambient internal bar is not the expansion owner of an answer's
		// files/frames. Only that answer's stamped work bar can condense them;
		// an unrelated closed segment (or an uncertain head) is not permission.
		if (
			run.keepsAnswerFiles ||
			run.answerId !== options.artifactOwner ||
			run.segments.some((s) => s.internal != null)
		)
			return false;
		return run.segments.some(
			(s) =>
				s.collapsed &&
				!s.focusHeld &&
				!s.facts.partial &&
				s.stampTs !== null &&
				s.stampTs === run.stampTs &&
				!isSegmentOpen(s, openRuns),
		);
	}
	return run.segments.some(
		(segment) =>
			segment.collapsed &&
			!segment.focusHeld &&
			!isSegmentOpen(segment, openRuns),
	);
}

/**
 * Is this tool row a genuine FAILURE?
 *
 * THE SIBLING CONTRACT (session 3d5d52c85ba2 owns interrupted-vs-failed): the
 * bar counts ONLY `error`, and aborted (`stopped`), never-sent
 * (`neverSent`/`notRunReason`) and skipped calls are excluded — a call the
 * user stopped did not fail, and a call no tool ever received has no outcome.
 * The bar shows no "interrupted" wording in v1; the aborted answer's own
 * `Stopped before finishing` caption carries that fact where it already does.
 *
 * ONE LOCAL HELPER on purpose: this is the single place the bar's count is
 * read, so the switch to a shared exported predicate (if one is ever cut) is
 * mechanical. It consumes the sibling's landed facts rather than re-deriving
 * them (their interrupted-vs-failed fix, PR #613): `isInterruptedFault` is
 * their exported class binding for the wire's `not_run_kind`, and the reducer
 * sets `stopped` / clears `isError` from `__fault` in {skipped, aborted} on
 * both the end and the durable arms - so an interrupted call is excluded by
 * the wire's own state and this helper never re-sniffs a reason string. The
 * never-sent exclusions stay even though the fold chip and foot count
 * `isError` alone: the frozen contract keeps every never-sent call out of the
 * SUMMARY counts (v1), and their rows keep their own failure treatment. The
 * planning-fault kinds (`denied`, `gate_failed`, ...) therefore stay excluded
 * here by the same never-sent contract when they arrive with a verdict.
 */
export function isFailedCall(record: TranscriptRecord): boolean {
	if (record.kind !== "tool") return false;
	if (record.isError !== true) return false;
	// The `send` delivery pair: `mailbox` and `unconfirmed` are settled non-failures
	// that draw the amber partial row, so they never count here whatever a producer
	// put on `is_error`. Listed beside the never-sent exclusions below for the same
	// reason they are - this helper's answer is a COUNT's answer.
	if (isPartialDelivery(record.delivery)) return false;
	if (record.neverSent === true) return false;
	if (record.notRunReason !== null && record.notRunReason !== undefined) {
		return false;
	}
	if (record.stopped === true) return false;
	// The class arm: a never-run row that states an interrupted kind is an
	// interrupt even where a producer set neither the stop window nor the
	// reason pair - the same reading their reducer and row ladder make.
	if (isInterruptedFault(record.notRunKind)) return false;
	return true;
}

/** ONE QUIET GROUP'S sender entry (design §5, rev 2): the identity line and
 * how many receipts this sender contributed. */
export type QuietGroupSender = {
	/** `peerIdentity`'s own spelling - quoted name, basename, id prefix or pid. */
	label: string;
	count: number;
};

/**
 * ONE QUIET GROUP (design §5, rev 2): a client-derived fold over a run's
 * delivery receipts. No wire kind, no capability flag, no server field - the
 * group is a PURE function of the rows on hand, and the definition is pinned
 * across surfaces by the shared parity fixture
 * (`scripts/fixtures/quiet-groups.parity.json`, copied by the native / relay /
 * TUI slices the same way `format.parity.json` is).
 *
 * WHAT IT IS. A maximal run of >= 2 TRIGGER rows (`peer`, `hub_message`,
 * `wake`, `monitor_prompt`, `job_result`) with nothing the reader can see
 * between them: a `user` row, a row that stays on screen in a collapsed run
 * (`staysVisibleWhileCollapsed` - the compaction statement, completion markers,
 * incidents) or visible assistant text splits it (`groupSplitterOf`). Tool rows
 * - the quiet call included - and rows that paint nothing sit inside it. ONE
 * receipt is not a group at all: its bar keeps the ordinary facts (design §5,
 * sub-case i).
 *
 * WHERE THE NAME LIVES: `labelOfSegment` is handed the group and states the
 * family's plural word; `TurnSummaryFacts.group` carries it to the bar. The
 * `key` is the group's stable identity (`qg:<first row id>`): rows append at
 * the tail and the key never moves, so a growing group's bar is never remounted
 * - the reader's expansion survives the append (the jitter `SegmentPlan.key`'s
 * rule exists to prevent). The newest run's tail span carries the same key
 * BEFORE it is a group (design round F3), so the transition to group moves
 * nothing either.
 *
 * FACTS FREEZE WHEN THE GROUP CLOSES (the latch, design §5): a closed group's
 * boundary is fixed - later appends land outside it - so its count, span and
 * senders cannot move again. The OPEN tail group is the one that grows: its
 * count increases as receipts arrive while the bar stays a single line.
 *
 * HEAD-CUT (the end-loaded rule): a group whose span's head is cut states NO
 * times (null - the true span is unknowable from the loaded rows) and its count
 * is a minimum, which the bar states in its own `partial` vocabulary. Facts
 * come only from rows on hand; no paging, no server field.
 */
export type QuietGroup = {
	/** `qg:<first row id>` - stable across appends (see the doc above). */
	key: string;
	/** The family the trigger rows compose; `mixed` when more than one. */
	family: QuietGroupFamily;
	/** Trigger rows in the group (>= 2 by construction). */
	count: number;
	/** First trigger's instant; null when the span's head is cut (no span to state). */
	firstTs: number | null;
	/** Last trigger's instant; null when the span's head is cut. */
	lastTs: number | null;
	/**
	 * Peer-family senders, by count: the top 2, then one aggregate entry whose
	 * label is `<N> more` for the remaining distinct senders and whose count is
	 * their receipts. Empty for every other family (the shape is peer-only).
	 */
	senders: QuietGroupSender[];
	/** Non-quiet tool rows in the group. */
	actions: number;
	/** Of `actions`, the rows whose outcome is a genuine error (`isFailedCall`). */
	failed: number;
	/** It is the tail and no later visible row exists (the group may still grow). */
	open: boolean;
	/**
	 * Hub receipts in this group that ASK for a reply, and how many: state it only
	 * when non-zero, and as a count because the bar states the number.
	 *
	 * WHY IT LIVES ON THE GROUP AT ALL. It is the phone's clause too: both surfaces
	 * derive their bars from one definition (`quietGroupClauseFacts`), and a fact
	 * only one of them can compute is a parity gap the shared fixture cannot see.
	 * Read from the record's own durable hub shape (`receipt`), never re-derived
	 * from the wire.
	 */
	replyRequested?: number;
	/** Hub receipts in this group delivered as a STEER (same shape as above). */
	steered?: number;
	/** Every row of the group, in order. */
	rowIds: string[];
};

/** The family a trigger row belongs to; null for `user`, which splits groups. */
function quietFamilyOf(trigger: TriggerKind): QuietGroupFamily | null {
	switch (trigger) {
		case "peer":
		case "hub_message":
			return "peer";
		case "wake":
			return "wake";
		case "monitor_prompt":
			return "monitor";
		case "job_result":
			return "job";
		default:
			return null;
	}
}

/**
 * Does this row SPLIT a quiet group? The design's boundary vocabulary (§5), and
 * it is the COLLAPSE's own visibility list: `staysVisibleWhileCollapsed` is
 * literally the set of rows a collapsed run still paints, so a span the plan
 * builds can never contain one - aligning the two entry points by construction
 * rather than by a second copy of the list. That is what keeps a compaction
 * statement (the memory receipt, pinned in v1) out of a group on both sides:
 * `quietGroupsOf` used to scan across one while `planRun` could never render
 * it, the disagreement the design round's F1 finding named.
 *
 * A `user` row splits even though it paints through its own clause (V3), and
 * visible assistant text splits (the response closes and V4 rows - assistant
 * rows that paint); the assistant arm states that rule directly rather than
 * leaning on the pin list, which carries no assistant kinds.
 */
/**
 * A `custom` row that is the OPERATOR's own instruction to a child (the
 * `hub_message` shape with `actor: "operator"`, `triggerOf` → `user`; agent
 * review round 1, M1). It takes a user row's place in the two rules below that
 * decide what a reader keeps seeing: it splits a quiet group and it is pinned
 * when the turn condenses. A run still opens at a real user row only
 * (`runsOf`), so the row sits inside the child's turn as a pinned row between
 * two hidden spans — the shape the segment machinery already renders.
 */
function isOperatorInstructionRow(record: TranscriptRecord): boolean {
	return record.kind === "custom" && triggerOf(record) === "user";
}

function groupSplitterOf(record: TranscriptRecord): boolean {
	if (record.kind === "user" || isOperatorInstructionRow(record)) return true;
	// Preserve compaction as a quiet-group splitter so `quietGroupsOf` and
	// `quiet-groups.parity.json` stay aligned even though mid-turn compaction
	// rolls up inside ordinary tool groups.
	if (record.kind === "compaction") return true;
	if (staysVisibleWhileCollapsed(record)) return true;
	// Kept in step with `collapsePlan`'s `pinned` seam: a row the plan never
	// hides must not sit inside a quiet group either.
	if (
		ownsDetachedMediaJob(record) ||
		ownsPlacesCard(record) ||
		isPinnedNotifyCall(record) ||
		(record.kind === "custom" && record.video)
	)
		return true;
	return record.kind === "assistant" && paintsSomething(record);
}

/** A trigger row the group COUNTS: every trigger kind but `user`. */
function isQuietGroupTrigger(record: TranscriptRecord): boolean {
	const trigger = triggerOf(record);
	return trigger !== null && trigger !== "user";
}

/**
 * Presentation eligibility is positive RECEIPT provenance, not a quiet outcome.
 * In particular, eval code/stdout and completion-attention ineligibility say
 * nothing about silence. An unstamped old-core hub user remains a user boundary.
 */
function isInternalEpisodeOrigin(record: TranscriptRecord): boolean {
	if (record.kind === "peer" || record.kind === "wake") return true;
	if (record.kind === "notice") {
		// applyEvent(subagent_end) owns this reserved canonical-ID namespace
		// (transcript-reducer.ts); generic INFO/local notices are not job status.
		return (
			record.level === "info" &&
			record.complete !== true &&
			record.id.startsWith("subagent:") &&
			record.id.length > "subagent:".length
		);
	}
	if (
		record.kind !== "custom" ||
		record.level === "error" ||
		record.monitorAlert
	)
		return false;
	const trigger = triggerOf(record);
	if (trigger === null || trigger === "user") return false;
	if (trigger === "hub_message") {
		// Reply/steer intent is already normalized once by the receipt producer.
		// Unknown historical intent stays visible; never recover it from prose.
		return (
			record.receipt !== undefined &&
			(record.receipt.direction === "to_parent" ||
				record.receipt.direction === "to_child") &&
			record.receipt.expectsReply === false &&
			record.receipt.steer === false
		);
	}
	return true;
}

/** Both turn and action folds must retain actual material owners inline. */
export function ownsMaterialArtifact(record: TranscriptRecord): boolean {
	if (record.kind === "supplement") return true;
	if (record.kind === "custom" && record.images?.length) return true;
	/*
	 * A MUSIC SETTLEMENT IS MATERIAL EVEN WITH NO BYTES. A wholly failed music
	 * job's `job_result` carries its receipt - every track marked failed, each
	 * with its billed cost (often "$0 (billed)") - but zero artifacts, so the
	 * `images` test above misses it. Native run 42894406065 (session-history
	 * entry 96, job c68d27aefb58): that row arrives after the turn's answer,
	 * opens an internal receipt episode, and without this pin folded behind a
	 * bare "Job result" bar - track aud_serving_11 never painted, while a failed
	 * track inside a partially successful job (whose row has audio) did. The
	 * receipt is the outcome and the bill; it stays inline like the audio does.
	 */
	if (record.kind === "custom" && (record.music || record.video)) return true;
	// Before output bytes exist, the generating card already owns loading/error
	// and cancellation UI; keep ALL phases, not only successful picture rows.
	if (record.kind !== "tool") return false;
	if (isImageGenTool(record.toolName)) return true;
	// Places cards carry visual results (map, ranked places, attribution, cost)
	// that have no collapsed strip substitute — keep every phase inline.
	if (ownsPlacesCard(record)) return true;
	if (ownsDetachedMediaJob(record)) return true;
	// Picture-only `read` (and other non-generator picture-bearing tool) calls
	// roll cleanly into their tool group with `<FoldMedia>` rendering the
	// preview collage beneath the collapsed bar. Only non-picture tool
	// attachments that `<FoldMedia>` cannot preview (video/audio players) stay
	// pinned inline.
	return Boolean(record.images?.some((image) => !isPictureRef(image)));
}

/**
 * A media call that registered a detached job: it owns the in-chat generating
 * card and its Cancel for minutes after the
 * call itself settled.
 *
 * WHY IT IS PINNED IN EVERY RUN, NOT ONLY INSIDE A RECEIPT EPISODE (desktop-app
 * run 42747060041, macOS step 16). `ownsMaterialArtifact` alone reaches the
 * plan only through `internalEpisodePins`, so in an ORDINARY human turn -
 * user prompt -> generate_music -> answer, the shape every real request has -
 * the call folded under "1 action" with "1 job running" and the card never
 * mounted, although the record carried Core's `job_id`/`material` intact.
 * Pictures can fold there because the bar's strip substitutes a thumbnail;
 * a pending job has no strip, so a fold is the only place it could be lost.
 *
 * CONSTRAINT: record facts only. The plan must stay a pure function of the
 * rows (the settle latch exists because live-state inputs made folds flip), so
 * this does not consult the Jobs panel: a settled job keeps its row inline and
 * the card states the outcome there.
 */
/**
 * A `places` tool row renders `PlacesCard` (map, ranked places, Google Maps
 * attribution, cost) which has no collapsed strip substitute — pin it inline
 * in turn collapse, quiet-group splitting and inner action folds alike.
 */
export function ownsPlacesCard(record: TranscriptRecord): boolean {
	return record.kind === "tool" && isPlacesTool(record.toolName);
}

export function ownsDetachedMediaJob(record: TranscriptRecord): boolean {
	return (
		record.kind === "tool" &&
		((isMusicGenTool(record.toolName) &&
			musicJobIdOf(record.details) !== null) ||
			videoJobIdOf(record) !== null ||
			Boolean(record.video))
	);
}

/**
 * A settled, non-error `notify` tool call owns the in-transcript `<FlagLine>`
 * anchor that `in-view-read.ts` observes to mark notifications read on real
 * human engagement. Condensing it behind a closed `<Disclosure>` unmounts
 * `<FlagLine>` even on live turns, breaking in-view auto-read. In-flight,
 * failed, never-sent, and stopped calls have no `<FlagLine>` yet (or produced
 * no notification) and roll up into their tool group instead of stranding a raw
 * `ToolRow` mid-turn.
 */
export function isPinnedNotifyCall(record: TranscriptRecord): boolean {
	if (record.kind !== "tool" || record.toolName !== "notify") return false;
	if (record.phase !== "done") return false;
	if (
		isFailedCall(record) ||
		record.isError === true ||
		record.neverSent === true ||
		record.stopped === true ||
		record.notRunReason != null ||
		isInterruptedFault(record.notRunKind)
	) {
		return false;
	}
	return true;
}

/**
 * May this row join an ACTION FOLD (`foldRuns`' `isFoldable`, §E2's "3 files ·
 * 2 shell" groups)? Every non-quiet tool call - except a detached music job.
 *
 * WHY THE MUSIC JOB IS EXCLUDED (post-release QA on v0.55.0, Q-1 on
 * local-operator-ui#1800). The pin above (`collapsePlan`'s `pinned`, the
 * quiet-group splitter) keeps the call out of a collapsed TURN bar, but the
 * action fold is a second, inner tier that knows nothing of it: in the normal
 * shape - the agent reads guide://music-generation and a skill or two before
 * calling `generate_music` - the call was the fourth action of a same-turn run,
 * the run cleared `FOLD_MIN_ACTIONS`, and the card sat inside a closed
 * "3 files · 1 generate_music" fold, live and after reload, until the reader
 * expanded it. A lone music call never reached the threshold, which is why the
 * single-call fix (230bede) looked complete.
 *
 * Excluding it here makes the row a run BREAKER (`foldRuns` flushes on a
 * non-foldable row), so the neighbouring calls still fold on their own counts
 * and the card paints as its own row between them. Pictures stay foldable: the
 * fold's media strip substitutes for their rows, a pending job has no strip.
 *
 * AN UNFINISHED MUSIC OR VIDEO CALL IS EXCLUDED TOO (agent review round 1, R1 on #1893).
 * While `generate_music` executes, `details` carries no `job_id` yet, so
 * `ownsDetachedMediaJob` is false: the live fold formed as
 * "3 files · 1 generate_music" and then SHRANK when the result landed and the
 * row left the run - the motion the live latch exists to prevent. Breaking the
 * run from the call's first frame keeps the fold's membership stable. A call
 * that finishes WITHOUT a job (a refusal, a capability probe) has no card to
 * protect and rejoins the fold once `phase` is `done`; that change is the row's
 * own settlement, not a liveness sample.
 *
 * ONE predicate because the wiring is shared: the transcript, the condense
 * parity generator and the slot tests must hand `foldRuns` the same rule, or the
 * fixture pins a model nobody ships.
 */
export function isTraceFoldable(record: TranscriptRecord): boolean {
	if (record.kind !== "tool") return false;
	if (ownsPlacesCard(record) || backgroundProposal(record)) return false;
	// Checked before `isQuietTurnCall`, whose negated type guard narrows the
	// record to `never` for the compiler.
	if (
		(isMusicGenTool(record.toolName) || isVideoGenTool(record.toolName)) &&
		record.phase !== "done"
	)
		return false;
	return (
		!isQuietTurnCall(record) &&
		!ownsDetachedMediaJob(record) &&
		!isPinnedNotifyCall(record)
	);
}

function internalEpisodeBoundary(record: TranscriptRecord): boolean {
	// Empty/streaming assistants are future user text. Pin before the first
	// token, not only once prose happens to paint; otherwise the first token
	// would briefly mount inside a closed disclosure (the 0.27 regression).
	if (
		record.kind === "user" ||
		record.kind === "ask_response" ||
		record.kind === "ask_timeout"
	)
		return true;
	/*
	 * A SETTLED assistant row is prose the existing visibility rule already owns:
	 * a commentary close folds with the receipt that prompted it (the wake's own
	 * span, `narration-only in-betweens`). Only an EMPTY or still-streaming one is
	 * FUTURE text - pin it BEFORE the first token, or that token would briefly
	 * mount inside a closed disclosure (the 0.27 regression). Pinning every
	 * assistant row instead tore settled prose out of condensing spans.
	 */
	if (record.kind === "assistant")
		return record.text === "" || record.streaming === true;
	// FoldMedia is picture-only. Retain the actual artifact row/player inline,
	// including videos, rather than substitute a thumbnail or hide its payload.
	if (ownsMaterialArtifact(record)) return true;
	if (record.kind === "custom") {
		if (record.level === "error") return true;
		// Non-error `hub_message` rows (including `expectsReply: true`,
		// `steer: true`, or legacy rows without `receipt`) roll up inside their
		// tool group instead of splitting a continuous tool run into alternating
		// bars and hub notices. Error-level session incidents remain pinned above.
		if (record.customType === "hub_message") return false;
		return !isInternalEpisodeOrigin(record);
	}
	if (record.kind === "notice")
		return record.userAction !== undefined || !isInternalEpisodeOrigin(record);
	// Individual failed/stopped/never-sent tool calls roll up inside their tool
	// group (remaining visible in red when expanded) rather than popping out and
	// splitting one continuous tool run into alternating bars and error rows.
	// Only interactive `ask` tools (plus `ownsMaterialArtifact` above and
	// session-level error notices/incidents) break an internal episode.
	if (record.kind === "tool") return record.toolName === "ask";
	return staysVisibleWhileCollapsed(record);
}

function collapsedSegmentHasInternalOrigin(
	record: Extract<TranscriptRecord, { kind: "collapsed_segment" }>,
): boolean {
	return record.hasInternalOrigin ?? record.internal !== null;
}

function collapsedSegmentExitsReceiptContext(
	record: Extract<TranscriptRecord, { kind: "collapsed_segment" }>,
): boolean {
	return record.exitsReceiptContext ?? record.internal !== null;
}

function isInternalEpisodeOriginOrCollapsed(record: TranscriptRecord): boolean {
	return (
		isInternalEpisodeOrigin(record) ||
		(record.kind === "collapsed_segment" &&
			collapsedSegmentHasInternalOrigin(record))
	);
}

/** Protect only receipt-context rows; ordinary human work keeps its old policy. */
function internalEpisodePins(records: readonly TranscriptRecord[]): {
	pins: ReadonlySet<TranscriptRecord>;
} {
	const pins = new Set<TranscriptRecord>();
	let receiptContext = false;
	for (let i = 0; i < records.length; i += 1) {
		const record = records[i];
		if (record.kind === "collapsed_segment") {
			const segHasOrigin = collapsedSegmentHasInternalOrigin(record);
			const segExitsReceipt = collapsedSegmentExitsReceiptContext(record);
			if (segExitsReceipt) {
				receiptContext = true;
			} else if (segHasOrigin) {
				receiptContext = false;
			}
			continue;
		}
		if (isInternalEpisodeOrigin(record)) receiptContext = true;
		if (receiptContext && internalEpisodeBoundary(record)) {
			pins.add(record);
			receiptContext = false;
		}
		if (record.kind === "user") receiptContext = false;
	}
	/*
	 * A MATERIAL OWNER IN A RUN THAT CARRIES AN EPISODE stays inline, wherever it
	 * sits relative to the receipt: pictures, video and owned files are not the
	 * episode's private work to hide, and the bar's strip substitutes a thumbnail
	 * for a row that is unmounted. A run with NO episode keeps the base folding -
	 * its pictures ride its own bar and its strip - which is what six ruled
	 * design/UX tests pin.
	 */
	/*
	 * A MATERIAL OWNER IN A RUN THAT CARRIES AN EPISODE stays inline - but only
	 * from the span the episode lives in, not from the whole run.
	 *
	 * WHY THE LOWER BOUND IS THE LAST SETTLED ANSWER BEFORE THE FIRST ORIGIN.
	 * Rows before that answer belong to a bar that SETTLED on its own: pinning
	 * them reached backwards and tore the picture out of its own bar (base holds
	 * `seg:a1[media1] collapsed=true`; the run-wide pin dropped that bar and
	 * painted the media loose, losing its strip and re-keying `seg:a1` to
	 * `seg:i1`). Rows AFTER that answer and before the first receipt are the
	 * episode's own span - a picture there is exactly what the ruled inline
	 * behaviour protects ("produced image and video rows stay inline outside
	 * internal folds", `where === "before"`), so the bound is the answer and not
	 * the first receipt. With no settled answer before the origin there is no
	 * settled bar to protect and the bound is the run's start.
	 */
	const firstOrigin = records.findIndex((record) =>
		isInternalEpisodeOriginOrCollapsed(record),
	);
	if (firstOrigin >= 0) {
		let lowerBound = 0;
		for (let i = firstOrigin - 1; i >= 0; i -= 1) {
			const before = records[i];
			if (before.kind === "assistant" && before.streaming !== true) {
				lowerBound = i + 1;
				break;
			}
		}
		for (let i = lowerBound; i < records.length; i += 1) {
			const record = records[i];
			if (ownsMaterialArtifact(record)) pins.add(record);
		}
	}
	return { pins };
}

export type InternalEpisodeFacts = {
	/** Counts physical canonical receipts, never labels or guessed job IDs. */
	receipts: number;
	/** Null at a loaded-head cut: no invented off-page start or elapsed time. */
	firstTs: number | null;
	/**
	 * Ongoing presentation, NOT successful/completed lifecycle. For the newest
	 * WATCHED run `planRun` reads the pane's flag through the settle latch's
	 * `anchored` (`live || watched`), so a liveness dip cannot flip it.
	 */
	live: boolean;
	/**
	 * The episode sits in the cycle STILL BEING WRITTEN: the pane reads live
	 * (for the newest watched run, through the settle latch's `anchored`) and the
	 * span reaches `liveFrom`. Unlike `live` it carries no tail-position
	 * condition, so it stays true when a streaming answer appends after the
	 * episode. The settle announcement reads this, not `live` and not mere
	 * membership: `live` flips false on that append (a wake re-opening a settled
	 * turn would announce mid-cycle), while membership alone also silences every
	 * SETTLED history episode during a live pass, so the first settle re-announced
	 * old bars (reviewer F2: `['qg:w1','seg:a5']`).
	 */
	unsettled: boolean;
};

function internalEpisodeOf(
	records: readonly TranscriptRecord[],
	span: SegmentSpan,
	headLoaded: boolean,
	live: boolean,
	unsettled: boolean,
	humanPending: boolean,
	olderRowsExist: boolean,
	priorSettledInvocation = false,
): InternalEpisodeFacts | null {
	if (!isInternalEpisodeOrigin(records[span.from])) return null;

	/*
	 * AN INTERNAL EPISODE MAY COLLAPSE ONLY ON WORK THAT HAS ALREADY SETTLED.
	 *
	 * THE RULE, in two arms - either is enough:
	 *   (a) an ANSWER precedes the episode in this run: the episode is a
	 *       continuation of finished work, so folding it does not take content
	 *       away from the reader, it tidies what follows an answer they can
	 *       still read; or
	 *   (b) the episode holds >=2 receipt rows: it is a genuine run of
	 *       exchanges, and a run is what the condensing was built to batch.
	 *
	 * WHY IT IS NEEDED. Eligibility alone classified the origin row and then
	 * condensed it wherever it sat. That over-reaches in both directions QA
	 * round 1 measured: a receipt sitting BESIDE a sibling but with no settled
	 * work before it (`[job_result, tool]` - Q1), and a LONE receipt of any kind
	 * (peer, wake, `subagent:` notice - Q2). In those shapes the episode IS the
	 * run's opening content, so the bar replaces the reader's only content: a
	 * failed background job's verdict, a peer's request, a wake's prompt.
	 * `job_result` failures carry `level: "info"` (see
	 * `canonical-notice.stories.tsx`), so the error-level exemption does not
	 * cover them and the bar label does not say which way the job went.
	 *
	 * WHY IT IS NOT A CUSTOMTYPE EXEMPTION. `isInternalEpisodeOrigin` keeps
	 * `job_result` and `monitor_prompt` as origins ON PURPOSE - they are the
	 * agent finishing something it owns, which is why `turn-segments.ts` carries
	 * both in `CONTINUATION_CUSTOMS`, and the delivery-family suite asserts each
	 * does open a condensed live episode. An episode with >=2 receipts, or one
	 * that follows an answer, must still fold. The two row families are
	 * otherwise field-identical (`kind`, `customType`, `level`, `attribution`,
	 * both carrying a headline), so any type- or field-based rule would either
	 * miss these shapes or fold a real job receipt.
	 *
	 * THE CHECK IS POSITIVE AND STRUCTURAL. It reads settled answers and counted
	 * receipts - never the row's text, and never a "which producer was this"
	 * inference, so an unstamped old-core row is not guessed about.
	 */
	/*
	 * SEEDED FROM THE PAGING STATE AT THE LOADED EDGE, and only there.
	 *
	 * At a head cut the answer this episode continues is off-page, so the loop
	 * below cannot see it. When older rows are known to exist (`olderRowsExist`)
	 * the settled work is real but unloaded: assuming it keeps a head-cut episode
	 * condensed instead of flipping it to loose rows the moment a page cut drops
	 * the answer. `!headLoaded` is what stops this widening past the edge - a
	 * span inside the page has its whole run behind it on hand and is decided by
	 * the loop alone. With nothing older to arrive the receipt genuinely opens the
	 * run and still paints (QA Q1/Q2, reviewer F1).
	 *
	 * `&& unsettled` (agent review round 2, R2-2). The seed exists for a LIVE
	 * span whose answer is off-page. A SETTLED cut span - `[peer, 4 tools,
	 * answer]` - condenses as an ordinary bar whether or not older rows exist, so
	 * seeding it only changed what it IS: an episode keyed `qg:p` while the head
	 * is missing, an ordinary bar keyed `seg:a` once the head lands. The key then
	 * changed under the reader: their open disclosure closed and the new bar was
	 * announced, where base stays open and silent. Scoping to the unsettled span
	 * leaves the settled shape identical before and after the head arrives.
	 *
	 * RESIDUAL, stated plainly: at a true loaded edge with older rows and a lone
	 * receipt the reader sees a bar until the head lands. The completion walk
	 * normally turns it back into rows, but a blocked walk (page budget, off-tail
	 * reader) leaves it behind a bar until opened, and the bar's label cannot say
	 * whether a failed `job_result` is inside.
	 */
	/*
	 * R3-2 policy clarification: older rows prove a cut, not a preceding settled
	 * answer. Only the unsettled edge gets this temporary presentation allowance.
	 * A settled, answerless `[peer, tools]` fragment intentionally paints loose;
	 * once its preceding answer actually loads, the loop below can establish the
	 * continuation and fold it. That is a narrower policy than the original seed,
	 * not evidence that an unseen answer exists. Do not seed settled spans merely
	 * to retain their old fold: that also re-keys settled answer-bearing spans on
	 * head landing (R2-2), closing open disclosures and re-announcing history.
	 */
	let settledBefore =
		(!headLoaded && olderRowsExist && unsettled) || priorSettledInvocation;
	for (let i = 0; i < span.from; i += 1) {
		const before = records[i];
		if (before.kind === "assistant" && before.streaming !== true) {
			settledBefore = true;
			break;
		}
	}
	// V4/typed quiet closure was derived once for the loaded run. Neither a
	// toolUse lead-in nor eval text can make unanswered human work internal.
	let receipts = 0;
	let quietClose = false;
	for (let i = span.from; i <= span.to; i += 1) {
		if (internalEpisodeBoundary(records[i])) return null;
		if (isInternalEpisodeOrigin(records[i])) receipts += 1;
		if (isQuietTurnClose(records[i])) quietClose = true;
	}
	if (humanPending && !quietClose) return null;
	/*
	 * THE RULE'S VERDICT. An episode may condense only on settled work: an
	 * answer already precedes it, or it is a run of >=2 receipts. Without either,
	 * this episode opens the run's content and must paint - whatever its
	 * customType, and whatever kind of receipt opened it. This subsumes the
	 * lone-row case (a transcript with no preceding answer has none), so the
	 * earlier `records.length === 1 && kind === "custom"` guard is gone: it was
	 * two narrower tests where one general one was needed.
	 */
	if (!settledBefore && receipts < 2) return null;
	return {
		receipts,
		firstTs: headLoaded ? records[span.from].ts : null,
		live,
		unsettled,
	};
}

/**
 * The identity a peer receipt contributes to a group's sender summary.
 *
 * `peerIdentity` reads a FULL `PeerSender` (the reducer's `peerFields` shape,
 * every field a string). Hand-built rows - the model suites' fixtures, the
 * per-pass sweep's mutated records - can carry a partial sender or none at all,
 * and the derivation must stay TOTAL over the record space rather than take the
 * plan down: missing fields fill with the ladder's own empties, which lands a
 * senderless receipt on `another session` exactly as its row would.
 */
function quietSenderOf(record: { sender?: PeerSender }): string {
	return peerIdentity({ ...EMPTY_SENDER, ...(record.sender ?? {}) });
}

/**
 * The quiet group a single span IS, or null when the span is not one.
 *
 * THE SPAN MUST BE THE WHOLE GROUP (design §5): its neighbours must be
 * splitters or the list's edges (`quietGroupsOf` builds spans that way), and no
 * splitter may sit inside. A span that merely OVERLAPS a group - a caller that
 * sliced inside one, e.g. a window starting mid-run - refuses here instead of
 * stating a count over part of something: the bars degrade to their per-cycle
 * labels, which is the safe direction. Pinned statement rows (the compaction
 * receipt, completion markers, incidents) are SPLITTERS now, so a span holding
 * one is refused on both entry points rather than by the scanner alone.
 *
 * `spanHeadLoaded` (default true) is the caller's own head-cut verdict for this
 * span (see `planRun`): false nulls the times and leaves the count a minimum.
 * `open` (default: the span reaches the list's end) is the tail fact the
 * growing-group rule reads; `planRun` refines it for a run that is not the
 * conversation's last.
 */
export function quietGroupOfSegment(
	records: readonly TranscriptRecord[],
	span: SegmentSpan,
	options: {
		spanHeadLoaded?: boolean;
		open?: boolean;
		/**
		 * When true, this span is a settled prior-invocation prefix split off ahead
		 * of a newer invocation inside the same raw hidden stretch, so the record
		 * at `span.to + 1` does not disqualify the prefix from computing its
		 * `QuietGroup`. Default `false` keeps direct callers and parity fixtures
		 * byte-identical.
		 */
		closedAtSpanEnd?: boolean;
		/**
		 * Mirror of `closedAtSpanEnd` for the split tail invocation: allows a live
		 * or answering tail with >=2 receipts of its own to compute its `QuietGroup`
		 * without inspecting the settled prior invocation before `span.from`.
		 */
		openedAtSpanStart?: boolean;
	} = {},
): QuietGroup | null {
	const headLoaded = options.spanHeadLoaded ?? true;
	for (let i = span.from; i <= span.to; i += 1) {
		if (groupSplitterOf(records[i])) return null;
	}
	if (
		options.openedAtSpanStart !== true &&
		span.from > 0 &&
		!groupSplitterOf(records[span.from - 1])
	) {
		return null;
	}
	if (
		options.closedAtSpanEnd !== true &&
		span.to + 1 < records.length &&
		!groupSplitterOf(records[span.to + 1])
	) {
		return null;
	}
	const triggers: TranscriptRecord[] = [];
	for (let i = span.from; i <= span.to; i += 1) {
		if (isQuietGroupTrigger(records[i])) triggers.push(records[i]);
	}
	if (triggers.length < 2) return null;
	const first = triggers[0];
	const last = triggers[triggers.length - 1];
	let actions = 0;
	let failed = 0;
	/* Peer senders keep their first-appearance order for the tie-break below. */
	const senderCounts = new Map<string, number>();
	for (let i = span.from; i <= span.to; i += 1) {
		const record = records[i];
		if (record.kind === "tool" && !isQuietTurnCall(record)) {
			actions += 1;
			if (isFailedCall(record)) failed += 1;
			continue;
		}
		if (record.kind === "peer") {
			const label = quietSenderOf(record);
			senderCounts.set(label, (senderCounts.get(label) ?? 0) + 1);
		}
	}
	let family: QuietGroupFamily | null = null;
	let mixed = false;
	for (const trigger of triggers) {
		const triggerFamily = quietFamilyOf(triggerOf(trigger) as TriggerKind);
		if (triggerFamily === null) continue;
		if (family === null) family = triggerFamily;
		else if (family !== triggerFamily) mixed = true;
	}
	const familyFinal: QuietGroupFamily = mixed ? "mixed" : (family ?? "mixed");
	const senders: QuietGroupSender[] = [];
	if (familyFinal === "peer") {
		const entries = [...senderCounts.entries()].map(([label, count]) => ({
			label,
			count,
		}));
		const order = new Map(entries.map((entry, index) => [entry.label, index]));
		entries.sort(
			(a, b) =>
				b.count - a.count ||
				(order.get(a.label) ?? 0) - (order.get(b.label) ?? 0),
		);
		const top = entries.slice(0, 2);
		if (entries.length > 2) {
			let rest = 0;
			for (const entry of entries.slice(2)) rest += entry.count;
			// i18n: ignore cross-surface parity datum (scripts/fixtures/quiet-groups.parity.json pins "<N> more"); no renderer surface paints QuietGroup.senders
			top.push({ label: `${entries.length - 2} more`, count: rest });
		}
		senders.push(...top);
	}
	const rowIds: string[] = [];
	for (let i = span.from; i <= span.to; i += 1) rowIds.push(records[i].id);
	/*
	 * THE RECEIPT FAMILIES' TWO DECIDED FACTS, from the trigger rows' own durable
	 * hub shape. SPARSE, like the wire: a group with none carries no field, so a
	 * surface that has none states no clause and the two cannot drift by presence.
	 */
	const receipts = triggers.filter(
		(trigger): trigger is TranscriptRecord & { receipt?: HubReceipt } =>
			"receipt" in trigger && trigger.receipt !== undefined,
	);
	const replyRequested = receipts.filter(
		(trigger) => trigger.receipt?.expectsReply === true,
	).length;
	const steered = receipts.filter(
		(trigger) => trigger.receipt?.steer === true,
	).length;
	return {
		key: `qg:${records[span.from].id}`,
		family: familyFinal,
		count: triggers.length,
		firstTs: headLoaded ? first.ts : null,
		lastTs: headLoaded ? last.ts : null,
		senders,
		actions,
		failed,
		open: options.open ?? span.to === records.length - 1,
		rowIds,
		...(replyRequested > 0 ? { replyRequested } : {}),
		...(steered > 0 ? { steered } : {}),
	};
}

/**
 * THE SUMMARY CLAUSE FACTS a bar states, in order, as the shared contract.
 *
 * WHY THIS IS A SHARED DERIVATION, AND WHY IT LIVES HERE NOW. The clause set is the
 * only part of a group a reader actually reads, and it is derived (never sent).
 * While each surface decided its own conditions, the SAME group read
 * `messages · 2 · 3 actions` on one client and bare `messages · 2` on another, and
 * nothing caught it: the parity fixture pinned counts but no clause. The relay and
 * the TUI ported this rule on 2026-10-16 while this app kept its own - so the
 * fixture copies drifted apart and both suites stayed green for nine days. This is
 * the definition the fixture now pins on both sides.
 *
 * The facts are clause IDENTIFIERS with their counts, not rendered text: a surface
 * still owns its words and formatting, exactly as it owns the family word
 * (`quietGroupLabel`). Count semantics match the group fields: `count` is TRIGGER
 * rows, `actions` is non-quiet work rows.
 */
export function quietGroupClauseFacts(
	group: QuietGroup,
	options: { partial?: boolean } = {},
): string[] {
	const facts = [
		`count:${options.partial ? `${group.count}+` : `${group.count}`}`,
	];
	/*
	 * NONZERO, NOT A THRESHOLD: a group with ANY work states it, and a workless
	 * group states no actions clause at all (never `0 actions`).
	 */
	if (group.actions) facts.push(`actions:${group.actions}`);
	if (group.replyRequested)
		facts.push(`reply_requested:${group.replyRequested}`);
	if (group.steered) facts.push(`steered:${group.steered}`);
	return facts;
}

/**
 * Every quiet group in a records list, in order: the stretches between
 * splitters, each scored by `quietGroupOfSegment` (so a stretch with fewer than
 * two triggers yields none). This is the DEFINITION-level entry the shared
 * parity fixture drives; the UI's own planning asks per segment, which is where
 * the head-cut and tail facts are known.
 */
export function quietGroupsOf(
	records: readonly TranscriptRecord[],
): QuietGroup[] {
	const groups: QuietGroup[] = [];
	let start = 0;
	for (let i = 0; i <= records.length; i += 1) {
		if (i < records.length && !groupSplitterOf(records[i])) continue;
		if (i > start) {
			const group = quietGroupOfSegment(records, { from: start, to: i - 1 });
			if (group !== null) groups.push(group);
		}
		start = i + 1;
	}
	return groups;
}

/**
 * The bar's facts, in the order a reader needs them.
 *
 * `durationS` is the WORKED time (`workedSeconds`, `trace-fold-model.ts`): the
 * seconds the span's own calls reported, summed - the SAME quantity the turn's
 * foot states as `Worked for ...`. It used to be a wall span (opening row to the
 * latest end instant), and a ladder of bars beside the foot showed two different
 * quantities 16.7x apart on the operator-shaped journal, with action counts that
 * reconciled exactly inviting the reader to reconcile the durations too (design
 * review round 1 on #708, D1). `Took` (bar) and `Worked for` (foot) are one
 * quantity in two places: the pre-answer bars sum to the foot within rounding.
 * A span whose calls reported nothing, or whose head is not loaded, states none.
 */
export type TurnSummaryFacts = {
	durationS: number | null;
	/** Tool rows in the run: the same unit as the fold's summary and the foot. */
	actions: number;
	/**
	 * Whether `actions` is a MINIMUM rather than the run's count — its opening row
	 * is not in the store, so the rows above the loaded span are still unknown.
	 *
	 * WHY A FACT AND NOT A DERIVATION AT THE BAR (design round 1, D1). The bar is
	 * the turn's only size statement, and a head-cut run's count read exactly like
	 * a complete one: the operator's own screenshot said `97 actions` for a turn of
	 * 423 and nothing on the line distinguished it from a settled total. A run can
	 * stay head-cut for good (one taller than the walk's allowance, or a backend
	 * with the pages gone), so the honest marker has to be part of the statement
	 * the model makes — `planRun` is where `opensWithUserRow` is known, and the bar
	 * renders `N+` and states the same in words.
	 */
	partial: boolean;
	/** Tool rows whose outcome is a genuine error (see `isFailedCall`). */
	failed: number;
	/** The first failed row, for the failure control's jump. */
	firstFailedId: string | null;
	/** The fold-style class sentence (`foldSummary`), or null with no actions. */
	title: string | null;
	/**
	 * The same summary as STRUCTURED count segments (`FoldCountSegment`), beside
	 * the words - the cross-surface fact a parity fixture compares (see
	 * `FoldSummarySpec.countUnits` for why English cannot be the contract).
	 */
	countUnits: FoldCountSegment[];
	/**
	 * The quiet group this span IS, when it is one (design §5, rev 2): the bar over
	 * a run of delivery receipts states the family's plural word, the count and the
	 * receipt span instead of the ordinary duration/action clauses — see
	 * `QuietGroup` for the facts and `quietGroupOfSegment` for when a span is one.
	 * Null for every ordinary span, and for a quiet span below the group minimum
	 * (one receipt is not a group; its bar keeps the ordinary facts).
	 *
	 * THE RUN-LEVEL `facts` (the turn's own totals on `RunCollapsePlan`) keep this
	 * null: a group is a statement about ONE SPAN's rows, and only the span knows
	 * its own boundary. The suites that read the run-level facts read the turn's
	 * arithmetic; the group's facts live on the segment the bar stands for.
	 */
	/**
	 * Ordered, case-insensitively deduplicated normalized model intents for the
	 * span's non-quiet tool rows (or server-projected `collapsed_segment.intents`).
	 */
	intents: string[];
	/** Chronological tail, not the last first-seen item in `intents`. */
	latestIntent: string | null;
	/**
	 * Newest in-flight tool inside the span (`running` -> `composing` ->
	 * `queued`), or null when no tool is currently in flight.
	 */
	activeTool: ActiveToolFacts | null;
	/**
	 * The site of the newest `browser` call while a browser call is still among
	 * the last {@link BROWSING_ANCHOR_RECENT_TOOL_WINDOW} tool rows of this span,
	 * else null. Anchors the leading site favicon across interleaved non-browser
	 * calls and thinking gaps between browser steps so it cannot flicker off and
	 * back on; null once browsing is no longer recent.
	 */
	recentBrowsing: BrowsingTargetFacts | null;
	/**
	 * Recent web query/fetch target anchor within the ordinal recency window.
	 * The icon's hold and fade-away are governed by duration in the component,
	 * not by this ordinal window alone (a 30s `bash` must not cause a flip-flop).
	 */
	recentWebTarget: WebFaviconTargetFacts | null;
	/** Latest web tool row activity timestamp (ms epoch), even after ordinal expiry. */
	webActivityAtMs: number | null;
	/** Number of in-flight `composing` tools in this span (for plural fallback). */
	inFlightComposingCount: number;
	/**
	 * Clean 1-2 class prose sentence (`Explored 4 files, ran 3 commands`) when
	 * `foldSummarySpec` produces a prose summary with no unknown/unbucketed
	 * actions; null when 3+ classes or mixed/unknown kinds appear.
	 */
	proseSummary: string | null;
	/**
	 * Sanitised sender display name when a receipt-only span holds a single
	 * incoming peer or hub message with a readable sender; null otherwise.
	 */
	receiptSender: string | null;
	/**
	 * Honest epoch-ms start anchor for the active tool-group elapsed clock
	 * (`TurnSummary`): prefers earliest tool `startedAt`, else earliest
	 * `endedAt - durationS * 1000`, else earliest row `ts` in the loaded span;
	 * `null` when head-cut (`!headLoaded`) or no valid timestamp exists.
	 */
	activeStartedAtMs: number | null;
	/**
	 * Prior worked seconds from earlier close invocations lumped into this
	 * active bar (omitted when settled, unsplit, or zero). Added to live
	 * elapsed seconds since `activeStartedAtMs` so the live clock reflects
	 * honest cumulative work without counting idle gaps between close wakes.
	 */
	activeElapsedBaseS?: number;
	/**
	 * Honest earliest epoch-ms timestamp in the loaded span when `headLoaded`,
	 * or `null` when head-cut or absent. Used for tooltip time windows.
	 */
	firstTs?: number | null;
	/**
	 * Honest latest end epoch-ms timestamp in the loaded span (retained even
	 * when head-cut because only the head is unloaded), or `null` when absent.
	 */
	lastTs?: number | null;
	group: QuietGroup | null;
};

export type { ActiveToolFacts };

/**
 * One run's facts AS THE SERVER STATES THEM, in this model's own vocabulary.
 *
 * THE MODEL'S INPUT SHAPE, deliberately not the wire's (`DesktopOpenFrameRun`),
 * and the adapter that reads the wire is `open-frame.ts`: this module must not
 * grow a second opinion about what `runs_state` means or about which runs carry
 * counts, so a fact arrives here already filtered to a SETTLED run with a whole
 * count, and a caller with no facts passes none at all.
 *
 * WHY IT EXISTS. Condensation is a pure function of the LOADED rows, so a run
 * whose head lies above the page condenses from the loaded span: its bar states
 * a minimum count and no duration, and the pane spends the next several hundred
 * milliseconds (up to `ALIGN_WALK_MAX_PAGES` serial `/history` reads) growing the
 * bar one page at a time. The operator's own case, recorded in PR #702's body:
 * `30 actions` at open, `Took 2h23m · 423 actions` thirteen pages later. A fact
 * is that same turn's total measured from the whole journal, so the bar can be
 * right on the frame the reader first sees it.
 */
export type RunFact = {
	/**
	 * Tool rows in the run: the same unit as `TurnSummaryFacts.actions`.
	 *
	 * EXACT when `complete`, a LOWER BOUND when not - the run held a row body the
	 * index had to drop, and a pathological row must never be reported as an
	 * exact count. The bar's `+` is `TurnSummaryFacts.partial`'s job either way.
	 */
	actions: number;
	/** The run's reported work (`duration_s`, summed), or null for none. */
	workedSeconds: number | null;
	/** Tool rows whose outcome is a genuine error, by the client's own predicate. */
	failed: number;
	/** False: `actions` is a lower bound (see above). */
	complete: boolean;
	/**
	 * The run's opening USER row, as the wire names it, or null for a run that
	 * opens off a non-user row.
	 *
	 * THE MODEL'S ONLY WAY TO TELL "the span in hand IS the run" FROM "the span
	 * in hand is a fragment", and it is load-bearing for a case the row list
	 * cannot express on its own: a page can begin at a STEER. A steer is an
	 * ordinary user row on the wire, the client's own partition folds it into the
	 * run it interrupted (`walkTurns`), and a page whose oldest kept row is that
	 * steer therefore looks to this model exactly like a run that opens with its
	 * own user row - while the run's real head, and every row of work above the
	 * steer, are off-page. `docs/DESKTOP_API.md` states the consequence directly:
	 * "`head_cut: false` does not mean 'every run on the page is whole' either".
	 * This field is what the model compares against the row its span opens at.
	 */
	openingUserId: string | null;
	/**
	 * The run's elected answer, or null while it has none - the run's OTHER
	 * stable identity, and the one a re-keyed run is still recognisable by
	 * (agent review round 1, F3). See `factForRun`.
	 */
	closingAnswerId: string | null;
	/**
	 * Tool rows inside this run that the reader HIDES with `hide_cross_session`
	 * (a `send`, a peer receipt), or null when the backend did not state the
	 * split.
	 *
	 * WHY THE SERVER HAS TO STATE IT (agent review round 1, F2): `action_count`
	 * counts every tool row in the run, while the plan runs over
	 * `visibleRecords(records, hide)` - so with the setting on, the fact's total
	 * and the rows the bar hides are different populations, and subtracting one
	 * from the other put the hidden `send` calls back into the bar (measured: `3
	 * actions` where the visible span holds `2`). The subtrahend is the server's
	 * to state because only it counts the rows the client never receives.
	 */
	crossSessionActions: number | null;
	/**
	 * The hidden rows' worked seconds, when the wire states them. Used only to
	 * keep the duration honest under `hide_cross_session`; when it is absent and
	 * `crossSessionActions` is non-zero the duration cannot be split, and a
	 * fragment's `Took` would silently include work the bar does not show.
	 */
	crossSessionWorkedSeconds: number | null;
};

/** The facts an open-frame page carries, by `run_key` (`TurnRun.key`). */
export type RunFactLookup = ReadonlyMap<string, RunFact>;

/**
 * The page the facts came with, by IDENTITY: the row ids it carried and the row
 * it ended on (agent review round 3, B2).
 *
 * WHY THE PLAN NEEDS IT. A fact is a SNAPSHOT of a run as the page saw it: the rows
 * the page carried, and rows OLDER than its head, are inside its figure - but a row
 * that arrived AFTER the page was published is not, and the client keeps such rows
 * while the fact stays where it was (a live wake, a job result, a peer receipt on an
 * open pane). Left alone, that states an old total as final: measured on a
 * real-core page, a run whose own figure moved `30 / 60 s` → `33 / 63 s` still
 * painted `30 / 60 s` with `partial: false` and the walk retired.
 *
 * IDENTITY, NOT A CLOCK: a wake that landed BEFORE the read is already inside the
 * wire's figure, and a clock-based rule double-counted exactly that case (round 2's
 * B1). See `factAppendedRows` for the test this feeds.
 */
export type FactPageIdentity = {
	/**
	 * Every ROW KEY the page carried, as `entryRecordKey` spells them - not the
	 * page's raw entry ids (agent review round 4, B3): a tool entry becomes
	 * `tool:<tool_call_id>` and a completion marker becomes its anchor, so a set of
	 * entry ids matches no tool row at all and every page-carried tool row reads as
	 * one that arrived later.
	 */
	ids: ReadonlySet<string>;
	/** The newest carried row's key, or null when the page names none. */
	newestKey: string | null;
};

export type CollapsedSpanRef = {
	id: string;
	spanStartId: string;
	spanEndId: string;
	firstSeq?: number;
	lastSeq?: number;
	rowCount: number;
	paintableCount: number;
	continuationAfterId?: string;
	remainingRows?: number | null;
};

/**
 * One SEGMENT of a run: a maximal contiguous span of hidden rows and the one bar
 * that stands in for it (issue #665).
 *
 * A run's hidden rows used to be ONE bar taking the first hidden row's slot, so a
 * pinned row (a compaction, a stop marker, an incident) between two hidden spans
 * rendered AFTER a bar that preceded it and jumped when the bar opened. Each span
 * is now its own bar in its own slot, in document order, and the pinned rows keep
 * the slots they had - expanding any bar reorders nothing.
 */
export type SegmentPlan = {
	/**
	 * The render key for THIS bar (also the disclosure key for ordinary bars).
	 *
	 * A KEY NAMES ONE SPAN FOR THE LIFE OF THE CONVERSATION, so it is derived from
	 * the span's OWN anchor row and from nothing else - not from the run's key, and
	 * not from the span's position among its neighbours.
	 *
	 * Two things used to break that, and the second is the operator's jitter:
	 *
	 * - the span nearest the answer inherited the bare run key. A wake after the
	 *   answer makes a NEW span the nearest one, which took the bare key, so a
	 *   reader's stored expansion of the first bar named the second;
	 * - every key was prefixed with `TurnRun.key`, which is the closing answer's id
	 *   (or, while a turn is being written and has none, its LAST row's id). A wake
	 *   reply moves the answer and a streamed row moves the last row, so every bar
	 *   of the run was renamed - its React element remounted and its stored
	 *   expansion dropped - at exactly the moment the agent started thinking again.
	 *
	 * WHICH ROW ANCHORS A SPAN depends on the side of the answer, because rows
	 * only ever arrive at two places: ABOVE the loaded head (a page landing) and
	 * at the TAIL (a live turn). The anchor must be a row that neither of those
	 * moves, and that survives rows INSIDE the span appearing or disappearing (the
	 * cross-session filter hides a receipt and a send row from the span the
	 * moment the setting flips, which moves the span's own last row):
	 *
	 * - a span BEFORE the answer can grow upward when a page lands - the head-cut
	 *   span is exactly that - so its FIRST row is not stable. What ends it is a
	 *   VISIBLE row (a span is a maximal hidden stretch, so a visible row follows
	 *   it), and that row is anchored in place: `seg:<the visible row after it>`.
	 *   A span with nothing after it (an answerless run's tail, which is either
	 *   still in flight - so not a bar - or idle) falls back to its own last row;
	 * - a span AFTER the answer grows at the tail while the follow-up is being
	 *   written and never upward, so its FIRST row is the stable one: `seg:<its
	 *   first row>`;
	 * - the ONLY span that can receive APPENDED rows is the one ending at the
	 *   newest run's end (live rows land at the bottom), and that span is named
	 *   for its FIRST row (`qg:<that row>`: the quiet-group key, design round F3)
	 *   whether or not it is a group yet. Rows append below it, so the first row
	 *   never moves, and the same key serves the below-minimum span and the group
	 *   it grows into - the reader's expansion survives the transition, its React
	 *   element is not remounted, and the settle announcement does not fire a
	 *   second time for the same bar. `quietGroupOfSegment` names its group's key
	 *   from that same row, so the two spellings cannot drift apart. A span that
	 *   can grow UPWARD (a page landing above the loaded head) keeps the
	 *   visible-anchor rule, because its first row is exactly what moves - and a
	 *   mid-run GROUP keeps `seg:<visible anchor>` as its SEGMENT key for the same
	 *   reason, even though its group key (the cross-client identity in
	 *   `QuietGroup.key`) names its first row.
	 *
	 * An inline card closes its span at the anchor itself (`seg:inline-after:<id>`),
	 * not at the next tool, which may arrive later or already own another bar.
	 * A row is in exactly one span, so two spans can never share a key. A key of an
	 * older shape (the run key, or `<run key>#<row>`) never starts `seg:`, so it
	 * names nothing: the bar renders collapsed, which is the safe failure for a
	 * stored expansion whose bar is gone. Expansion state is memory-only
	 * (`turn-collapse-open.ts`), so a new shape simply renders every bar collapsed
	 * once - there is never a key to migrate.
	 *
	 * Ordinary human work still waits for settlement. Positive internal receipt
	 * spans can already be bars while live; their qg identity survives closure.
	 * Loaded-head key transfer is bounded and requires proved canonical overlap.
	 */
	key: string;
	/** The hidden rows, in order. */
	rows: Row[];
	/** `rows[0]`'s id: the bar's slot and its `data-record-id`. */
	firstId: string;
	/** This segment's ids (the bar's `data-run-ids`, so the reveal opens the right bar). */
	segmentIds: string[];
	/** The bar's margin tier. See `segmentGap`. */
	gap: Row["gap"];
	/** After the answer: a follow-up section (commentary), not work towards it. */
	afterAnswer: boolean;
	/** The word ahead of the clauses (`Wake`, `Peer message`, `Steered`, ...), or null. */
	label: string | null;
	/**
	 * The label's DECISION, before this surface's word for it. Shared with the
	 * other clients' parity fixture, which must not compare English
	 * (`SegmentLabelKind`): the phone says `Wake` in its own catalogue, and a span
	 * one client labels and the other does not is a partition disagreement that no
	 * string comparison can see.
	 */
	labelKind: SegmentLabelKind | null;
	/** A settled follow-up: the bar carries the completion mark. */
	completed: boolean;
	/** Receipt-origin presentation facts; separate from shared QuietGroup >=2. */
	internal?: InternalEpisodeFacts | null;
	/**
	 * Whether this bar renders (false only when the segment has nothing to show
	 * or is a lone opening receipt kept inline). Focus holds keep `collapsed: true`
	 * and expose `focusHeld: true` so the bar chrome stays mounted and open.
	 */
	collapsed: boolean;
	/** Exact On-plan disclosures represented by a regrouped Off bar. */
	disclosureKeys?: readonly string[];
	/**
	 * True while this segment is actively running (holds an in-flight tool, or is
	 * the live open tail of the conversation awaiting the next tool/answer).
	 * Drives the active shimmer state and yields `<WorkingLine>` while active.
	 */
	active: boolean;
	/**
	 * True while this segment belongs to the currently in-flight tail turn (even
	 * when an earlier segment in that turn has settled behind a pinned row or
	 * mid-turn note). False for every completed or historical turn.
	 */
	turnActive: boolean;
	/**
	 * True when keyboard focus or text selection sits inside this segment while
	 * its key is not explicitly in `openRuns`: keeps the bar stably mounted in
	 * its open state instead of tearing down bar chrome.
	 */
	focusHeld?: boolean;
	/**
	 * The turn's ONE stamp, when this bar is the one that carries it: the answer's
	 * instant, on the run's SOLE pre-answer bar (a bar that states the turn's whole
	 * work - the shipped shape, where the bar replaces the answer's foot). With
	 * several pre-answer bars (a pinned row splits the work) no bar states the
	 * turn's totals, so none stamps and the answer's foot keeps the totals and the
	 * stamp. A follow-up bar never stamps - the answer is dated once.
	 */
	stampTs: number | null;
	facts: TurnSummaryFacts;
	/**
	 * Server-projected picture refs for a condensed placeholder segment so
	 * `<TurnSummary condensedMedia={<FoldMedia .../>}>` paints thumbnails before
	 * raw rows are lazily expanded.
	 */
	condensedMedia?: readonly TranscriptImage[];
	condensedMediaCount?: number;
	/**
	 * Present when this segment still holds an unhydrated (or partially
	 * hydrated) `collapsed_segment` record, carrying the primary span cursor
	 * coordinates needed by `openBar` and the inline continuation button.
	 */
	collapsedSpan?: CollapsedSpanRef | null;
	/**
	 * Ordered list of ALL constituent unhydrated `collapsed_segment` spans inside
	 * this `SegmentPlan` (2+ when `by-response -> by-turn` merges adjacent
	 * condensed segments locally around mid-turn narration).
	 */
	collapsedSpans?: readonly CollapsedSpanRef[];
};

/**
 * One run's plan: what its bars say, and what they hide.
 */
export type RunCollapsePlan = {
	/** The run's stable identity: its closing answer's record id (else its last row's). */
	key: string;
	/** The partition span, in `visible`-row indices. */
	run: TurnRun;
	/** Whether ANY bar renders for this run. */
	collapses: boolean;
	/** Every row of the run, in order. */
	recordIds: string[];
	/**
	 * The rows the bars hide (all segments), in order. Empty when nothing is hidden.
	 *
	 * KEPT, NOT CONSUMED BY `src/` (agent review round 1 on #708, R1-4): the renderer
	 * reads `segments[*]`, `recordIds` and `segment.stampTs`. `hidden`, `gap`,
	 * `answerId` and `stampTs` are the run-level restatement the TWO MODEL SUITES
	 * (`turn-collapse-model.test.mjs`, `turn-segments.test.mjs`) read as the run's
	 * whole-turn contract - 32 property reads written against the pre-segments plan
	 * that still state the turn, not a bar (agent review round 2, NIT-1: no
	 * evidence rig reads a `collapsePlan` result). They are derived from `segments`
	 * in this one function and never independently, so they cannot drift; deleting
	 * them would move those assertions from "the turn" to "flatten the bars" for no
	 * consumer's benefit. Do not add a `src/` reader without asking whether it
	 * wants a bar's value instead.
	 */
	hidden: Row[];
	/** The first bar's margin tier (kept for the same reason as `hidden`). */
	gap: Row["gap"];
	/**
	 * The TURN's facts: what the run did up to and including its ELECTED ANSWER.
	 * Commentary after the answer is not the turn's work, so a follow-up's tool
	 * calls are counted on their own bar and never in this figure - which is what
	 * made the operator's `97 actions` state a total that mixed the answer's work
	 * with the post-dispose chatter.
	 */
	facts: TurnSummaryFacts;
	/** The elected answer's record id, or null when the run handed none over (kept for the suites, see `hidden`). */
	answerId: string | null;
	/** The answer's instant, for the turn's one stamp; null when none (kept for the suites, see `hidden`). */
	stampTs: number | null;
	/** Ordered, disjoint bars (see `SegmentPlan`). */
	segments: SegmentPlan[];
	/**
	 * Folding notes gave this run the single bar that condenses its answer's
	 * files, where the shipped plan has none: the files stay as that plan has them.
	 */
	keepsAnswerFiles?: boolean;
	/**
	 * Whether a bar of this run took its figures from the server's fact.
	 *
	 * THE WALK'S OWN GATE, and the reason it lives on the plan (agent review
	 * round 1, F5): the walk exists to make a fragment bar whole, so it must stand
	 * down exactly when the bar IS whole - and "the map has a fact for this run"
	 * is a different question from "this plan could use it". A reader with
	 * `hide_cross_session` on and no split from the backend, a fact the model
	 * refuses, a run whose loaded edge is a pinned row rather than a fragment:
	 * each leaves the fact UNUSED, and a walk retired on the map alone would leave
	 * that bar stating `N+` with nothing left to complete it. One predicate, read
	 * by both, is the only way they cannot disagree.
	 */
	factApplied: boolean;
};

export type CollapsePlan = {
	runs: RunCollapsePlan[];
};

/** Renderer-owned continuity, applied only to the unmerged plan. */
export type ResolveDisclosures = (
	plan: CollapsePlan,
	rows: readonly Row[],
) => void;

/**
 * Plan the collapse over a visible row list.
 *
 * PENDING QUESTION IS NOT A SETTLED TURN (design review round 1, D3). `live`
 * is the newest run's UNSETTLEDNESS, and the caller composes it from both
 * halves of that fact: the working line's predicate (a turn being written) and
 * the reader gate (a turn PARKED on a question). The gate half exists because
 * the working line stands down while a question is pending - that stand-down is
 * deliberate (`WorkingLine` yields to the dock) - so a rule that read only the
 * working line condensed a parked turn, then un-condensed it when the call
 * resumed: a bar appearing and vanishing with no reader action, stating `Took`
 * and counts of a turn that had handed over no answer (the live rig's
 * `parked on the approval` note).
 *
 * WHAT STAYS PUT is decided by the segments module (`partitionRun`): the pinned
 * rows, the ELECTED ANSWER and the run's trailing statements. Everything else in
 * the span hides, as one bar per contiguous span. For a head-cut run the first
 * span starts at the run's first LOADED row, which is exactly what makes an
 * end-loaded bar describe only rows on hand.
 *
 * LIVENESS IS THE IN-FLIGHT CYCLE'S, NOT THE RUN'S (operator report, 2026-10-01:
 * "messages are condensed, and then if a peer message or job completes and the
 * agent goes into thinking, the last condensed sequence suddenly un-condenses").
 * A wake / peer / job result does not open a run - only a `user` row does - so it
 * RE-OPENS the run that had just settled, which is then the newest run and
 * `live`. Spending `live` on the whole run expanded a bar the reader had just
 * read while the agent thought, and condensed it again when the agent stopped.
 * `planRun` now spends it only on the rows after the last SETTLED close (see
 * `settledCloseOf`): everything the reader has already seen settle keeps its bar,
 * and the one thing drawn in place is the cycle still being written. When that
 * cycle settles its span becomes a bar at the TAIL, below everything that was
 * already condensed, so nothing above it reflows.
 *
 * THE FOCUS HOLD (`options.focusHold` / `options.openRuns`). A collapse is a
 * transition the reader did not initiate, and it UNMOUNTS rows - a reader
 * whose keyboard focus sits inside a row this pass would hide loses focus to
 * the body. The caller passes the record id holding focus inside the
 * transcript (or null) and the keys of the bars the reader has opened
 * (`openRuns` holds SEGMENT keys, each derived from the span's own anchor row;
 * a key of an older shape names nothing and simply renders collapsed); a segment
 * that would hide the focused row and is NOT open simply does not collapse this
 * pass. The plan still states what it WOULD hide, and the next pass - focus
 * moved on - folds it. Deliberately narrower than "no collapse while focused":
 * a bar over a run the reader is not in cannot disturb them, and a reader
 * already looking at the rows (the bar is open) is not mid-transition.
 */
/**
 * DEV INSTRUMENTATION (UI perf audit A3): how many times `collapsePlan` runs.
 *
 * The walk's question is asked of a plan, and a transcript update used to ask it
 * by building a SECOND plan over the whole store; this counter is what the
 * before/after bench reads to show the per-update cost. Same shape as C1's
 * `messageInputRenderCount`: a module-level counter the bench reads and nothing
 * else touches at runtime.
 */
export const dbgCollapsePlanCalls = { count: 0 };

/**
 * SIGNATURES COMPUTED - a memo MISS, the instrument that pins the per-record
 * memo (agent review round 2, m1r2). Exported beside `dbgCollapsePlanCalls` in
 * the same shape: a module-level counter a test reads and nothing else touches
 * at runtime.
 *
 * WHY IT HAS TO EXIST. Removing the `WeakMap` in `recordSignature` left this
 * suite **7/7 green**, because every shape the bench drives
 * (`transcript-perflush-perf.test.mjs` A3 and A7) hands back a FRESH object for
 * every row every flush - the one shape the memo cannot help - so the
 * optimisation could rot back to a window-per-flush signature with every test
 * passing. The assertion that reads this counter
 * (`scripts/collapse-plan-per-pass.test.mjs`, "the signature is computed once per
 * record object") fails the moment the memo is gone: a one-record flush over an
 * otherwise identity-preserving window misses exactly once with it, and once per
 * row without it.
 */
export const dbgRecordSignatureCalls = { count: 0 };

export function collapsePlan(
	rows: Row[],
	options: {
		live: boolean;
		focusHold?: string | null;
		openRuns?: ReadonlySet<string>;
		/**
		 * THE SETTLE LATCH (operator report, 2026-10-16): the run this pane has
		 * WATCHED live, named by its opening row id.
		 *
		 * THE REPORT: "when I send a steering message, it alternates between
		 * condensing the messages before it and expanding them". The pane's
		 * `live` flag (`canonical-transcript.tsx`'s `working !== null || gate !== null`)
		 * dips at tool-segment boundaries - the runtime's `frontend.streaming`
		 * reads false for a beat mid-turn (sampled through a real steer send in
		 * `scripts/stt-dictation-proof.mjs`: "the snapshot's `streaming` flag was
		 * dipping at a tool-segment boundary"). A dip lands here as `live: false`,
		 * which reads as "the turn is over": every span condenses (`liveFrom = -1`),
		 * and the return pass expands the in-flight spans again - a fold/unfold
		 * pair per flip while the reader does nothing. The 2026-10-01 fix
		 * (`settledCloseOf`) holds while `live` is steady; a dip bypasses it, and a
		 * steer's delivery lands ON a boundary, so the reported alternation is
		 * this pair repeating.
		 *
		 * WHY A LATCH RATHER THAN A SMARTER ARM. "Is this dip a transient?" is not
		 * a question the rows can answer: a first-cycle dip and a genuinely dead
		 * run are the same rows (no close, no marker), so any stateless rule that
		 * refuses to condense one also refuses the other - and the "dead run"
		 * residual is pinned behaviour (`turn-collapse-model.test.mjs`'s R2 case).
		 * The pane therefore remembers WHICH RUN it has watched being written, and
		 * a watched run's plan stops reading `live` at all: `liveFrom` is the
		 * settled close + 1 in every pass, so any number of liveness transitions
		 * reach the same plan. Condensation for a watched run is settledness-driven
		 * alone - it moves when the rows move (a close lands, a marker lands), never
		 * on the flag.
		 *
		 * WHAT THE LATCH DELIBERATELY TRADES. A watched run whose tail never
		 * settles while the pane stays open keeps that tail drawn in place: an
		 * invisible close (a tool-call-only answer) or a marker-less death defers
		 * its bar until the next settled close claims it. That is the conservative
		 * direction - the reader keeps reading what they watched instead of losing
		 * it to a transient - and every real end (a visible answer, a completion
		 * notice, a session incident) settles and folds as before. A FRESH pane
		 * (reload, first open) holds no latch, so a finished transcript arrives in
		 * today's collapsed shape; the accounting is the store's
		 * (`shared/store/turn-collapse-watched.ts`) and the tests'.
		 *
		 * The anchor is the id the transcript wrote for the run while it watched -
		 * its leading row as the pane saw it, which is the run's OPENING ROW when
		 * the window covered it and the CUT EDGE when the window cut the run's
		 * head. The check below is CONTAINMENT over the run's own rows rather than
		 * an equality at its opening index, and that is load-bearing, not an
		 * implementation detail (agent review round 1, R1-1): a head-cut run opens
		 * at its first VISIBLE row (`openingIndex` is slice-relative), and the snap
		 * grows the window into the run's true head on exactly the dip frame (the
		 * completed-run allowance opens when the pane reads not-live), so an
		 * equality there reads a different row precisely when the latch is needed
		 * and the reported alternation survives for tall newest runs - the
		 * reviewer's band: `300 < extra <= 720`, the shape the operator's journal
		 * runs are. Containment is invariant to both moves. The id also survives
		 * the run's live re-keying (a run keys on its last row while being written
		 * and on its answer once settled - the key moves, the registered row does
		 * not). Only the NEWEST run is ever watched: it is the only run liveness is
		 * spent on.
		 */
		watchedRunId?: string | null;
		/**
		 * The reader's transcript display mode (issue #756). Threaded VERBATIM to
		 * `partitionRun` and consulted there; this function has no rule of its own
		 * over it, so the plan cannot grow a second opinion about what a mode means.
		 * Omitted is the shipped `by-turn` condensation.
		 */
		mode?: TranscriptDisplayMode;
		/**
		 * The server's per-run facts when the page carries them (`RunFact`), keyed by
		 * `run_key` - which IS this module's `TurnRun.key`, so the join is a field
		 * and never a position. Omitted or empty is every old backend, every
		 * `building` answer and every peer's conversation, and changes nothing.
		 */
		/**
		 * Whether the reader hides cross-session rows (`hide_cross_session`).
		 *
		 * IN THE PLAN because the facts state the SERVER's totals, which count the
		 * `send` rows and peer receipts this reader filters out before the plan ever
		 * sees them; `factTotalsFor` has to subtract them, and refuses to guess when
		 * it cannot (agent review round 1, F2).
		 */
		hideCrossSession?: boolean;
		/*
		 * The facts carry a run one the page does not paint (`runs[0]` is a run
		 * early on purpose, `open_frame.py`), a `building` answer and every peer's
		 * conversation, and changes nothing.
		 */
		runFacts?: RunFactLookup;
		/**
		 * The page the facts came with, by identity (`FactPageIdentity`). Consulted
		 * beside them, and for the same reason: it is what tells a row the wire's
		 * figure counted from one that arrived after it was published (B2). Omitted
		 * keeps every existing behaviour; a page identity that cannot be compared
		 * refuses the fact rather than stating a figure that may have moved.
		 */
		factPage?: FactPageIdentity | null;
		/**
		 * Whether rows OLDER than the loaded head exist (the caller's paging state:
		 * `hasMore`, or rows the render window hides). Defaults to false, so every
		 * caller that does not know keeps today's behaviour.
		 *
		 * WHY THE PLAN NEEDS IT. An internal episode may collapse only on settled
		 * work, and the settled answer it continues is read from the LOADED records.
		 * At a head cut that answer is simply off-page: a plan that cannot tell "the
		 * run really starts with this receipt" from "an older page has not landed"
		 * treats both as the first and paints the second loose until the head
		 * arrives. This is the one fact that separates them. It is consulted only at
		 * the loaded edge (`!headLoaded`), never for a span inside the page.
		 */
		olderRowsExist?: boolean;
		/**
		 * Whether the pane is actively executing a live turn right now — distinct
		 * from `live` (which stays true while parked on a reader gate) and from
		 * `watchedRunId` (which latches across transient streaming dips). When
		 * omitted, defaults to `live`.
		 */
		activeTurn?: boolean;
		/**
		 * Epoch-ms start of the currently running invocation from
		 * `frontend.activity_started_at` (or `null` when idle / absent). Used as:
		 * (1) a legacy/old-core fallback splitter when a prior silent/non-`no_reply`
		 * wake lacks `invocationStart` markers, and (2) a defense-in-depth floor
		 * clamp on `activeStartedAtMs` so an active bar can never display a prior
		 * wake's wall-clock age.
		 */
		activeTurnStartedAtMs?: number | null;
		/**
		 * Whether active shimmer presentation is suppressed because the pane is
		 * parked on a reader gate (`gate !== null`) or the transport is terminally
		 * unavailable (`paneUnavailable`). Suppresses even in-flight tool shimmer
		 * so a parked dock or failure notice never sits below a pulsing bar.
		 */
		activeBlocked?: boolean;
		/** Renderer-only boundaries for projected cards; never part of the journal. */
		inlineBoundaryAfter?: ReadonlySet<string>;
		/**
		 * The reader turned "Show progress updates" off: settled routine notes join
		 * the bar around them (`isRoutineNote`). Absent is the shipped rendering.
		 */
		foldProgressNotes?: boolean;
		resolveDisclosures?: ResolveDisclosures;
		/** Desktop's presentation-only opt-in for ordinary completed job receipts. */
		canFoldLiveJobResult?: (
			record: Extract<TranscriptRecord, { kind: "custom" }>,
		) => boolean;
	},
): CollapsePlan {
	return planRows(rows, options, "render");
}

// The paging probes use the very same partition and visibility decisions as
// the renderer, but never read a title, count label or prose summary. Keep
// that cheaper projection private: a public plan must always carry its copy.
type PlanPurpose = "render" | "measure";

function planRows(
	rows: Row[],
	options: Parameters<typeof collapsePlan>[1],
	purpose: PlanPurpose,
): CollapsePlan {
	dbgCollapsePlanCalls.count += 1;
	/*
	 * Only the NEWEST run can be the one in flight, and only while the pane says
	 * the turn is unsettled (`live`): every earlier run is a finished turn and
	 * behaves like one even when a later turn is streaming above the reader's
	 * place (§4.5's live rule, which `TraceFold`'s `sectionLive` states for
	 * folds as "a run in an OLDER turn must not open itself because a LATER turn
	 * happens to be running"). Within that run `planRun` spends `live` on the
	 * in-flight CYCLE only, not on the whole run.
	 */
	const runs = runsOf(rows);
	const focusHold = options.focusHold ?? null;
	const openRuns = options.openRuns ?? NO_OPEN_RUNS;
	const watchedRunId = options.watchedRunId ?? null;
	const activeTurnOption = options.activeTurn ?? options.live;
	const activeTurnStartedAtMs =
		typeof options.activeTurnStartedAtMs === "number" &&
		Number.isFinite(options.activeTurnStartedAtMs) &&
		options.activeTurnStartedAtMs > 0
			? options.activeTurnStartedAtMs
			: null;
	const activeBlocked = options.activeBlocked === true;
	const plan = (
		run: TurnRun,
		index: number,
		planPurpose: PlanPurpose,
		progress?: ProgressFold,
	) =>
		planRun(
			rows,
			run,
			planPurpose,
			index === runs.length - 1 && options.live,
			focusHold,
			openRuns,
			options.mode,
			options.runFacts,
			options.hideCrossSession === true,
			options.factPage,
			options.olderRowsExist === true,
			/*
			 * THE SETTLE LATCH, spent the way `live` is: on the NEWEST run only.
			 * `watchedRunId` names the run the pane has watched being written; the
			 * check is containment over the run's rows, never an equality at its
			 * opening index - see `runHoldsRowId` for the window snap's move that
			 * makes the difference (agent review round 1, R1-1).
			 */
			index === runs.length - 1 &&
				watchedRunId !== null &&
				runHoldsRowId(rows, run, watchedRunId),
			index === runs.length - 1 && activeTurnOption,
			activeBlocked,
			options.canFoldLiveJobResult,
			options.inlineBoundaryAfter,
			index === runs.length - 1 ? activeTurnStartedAtMs : null,
			progress,
		);
	const resolve = options.resolveDisclosures;
	const unmerged = resolve && {
		runs: runs.map((run, index) => plan(run, index, purpose)),
	};
	if (resolve && unmerged) resolve(unmerged, rows);
	if (unmerged && !options.foldProgressNotes) return unmerged;
	return {
		runs: runs.map((run, index) => {
			const shown = unmerged?.runs[index];
			if (!options.foldProgressNotes) return shown ?? plan(run, index, purpose);
			const runRows = rows.slice(run.openingIndex, run.endIndex + 1);
			if (!runRows.some(isRoutineNote))
				return shown ?? plan(run, index, purpose);
			const records = runRows.map((row) => row.record);
			// A liveness dip is not a settled cycle. Keep the original plan and
			// disclosure keys intact unless at least one note can actually fold.
			const settledAt = settledCloseOf(
				records,
				cyclesOf(records, paintsSomething, true),
				run.endIndex < rows.length - 1,
			);
			if (settledAt <= 0) return shown ?? plan(run, index, purpose);
			const lastWords = lastWordsBeforeEndings(records);
			const notes = new Set(
				runRows
					.slice(0, settledAt)
					.filter(
						(row, index) =>
							!lastWords.has(index) &&
							isRoutineNote(row) &&
							!hasProgressMedia(row.record),
					),
			);
			if (!notes.size) return shown ?? plan(run, index, purpose);
			/*
			 * Folding a note may hide the note and nothing else. Two spans joined
			 * across one can turn a row the shipped plan leaves loose (a lone opening
			 * peer message, an info notice) into a bar's child, and without the note a
			 * stopped turn may elect no answer for a trailing message to follow. So
			 * that plan is asked first and every other row it shows stays pinned.
			 */
			const original = shown ?? plan(run, index, "measure");
			const members = new Map<Row, SegmentPlan>();
			const cutAfter = new Set<TranscriptRecord>();
			let prior: SegmentPlan | undefined;
			for (const segment of original.segments) {
				if (!segment.collapsed) continue;
				// A display key may coincide with just ONE of a merged bar's
				// constituents. Use it only in the original plan, never to infer
				// the membership or open state of the resulting merged bar.
				for (const row of segment.rows) members.set(row, segment);
				if (
					prior &&
					isSegmentOpen(prior, openRuns) !== isSegmentOpen(segment, openRuns)
				) {
					const tail = prior.rows.at(-1);
					if (tail) cutAfter.add(tail.record);
				}
				prior = segment;
			}
			const folded = plan(run, index, purpose, {
				shownRows: new Set(
					runRows.filter((row) => !members.has(row) && !notes.has(row)),
				),
				notes,
				members,
				cutAfter,
			});
			return original.answerId !== null &&
				!runIsCondensed(original, undefined, {
					artifactOwner: original.answerId,
				})
				? { ...folded, keepsAnswerFiles: true }
				: folded;
		}),
	};
}

/** A regrouped bar opens only when every constituent disclosure is open. */
export function isSegmentOpen(
	segment: Pick<SegmentPlan, "key" | "disclosureKeys">,
	openRuns: ReadonlySet<string> | undefined,
): boolean {
	return segment.disclosureKeys
		? segment.disclosureKeys.every((key) => openRuns?.has(key) === true)
		: openRuns?.has(segment.key) === true;
}

/** The empty set `collapsePlan` reads when the caller hands it no `openRuns`. */
const NO_OPEN_RUNS: ReadonlySet<string> = new Set();

/**
 * Does this run hold the row `id`, anywhere in its span?
 *
 * WHY CONTAINMENT AND NOT THE OPENING INDEX (agent review round 1, R1-1). A run
 * whose head the window cuts opens at its first VISIBLE row - `openingIndex` is
 * slice-relative (`transcript-rows.ts`) - so the id the transcript wrote while
 * live names the slice's leading row, and the snap grows the window to the
 * run's true head on exactly the dip frame (the completed-run allowance in
 * `snapWindowToRunBoundary` opens when the pane reads not-live). An equality
 * test at `openingIndex` therefore reads a DIFFERENT row on the one frame the
 * latch exists for: the dip folds the tail and the re-entry unfolds it - the
 * reported alternation, surviving for tall newest runs. Containment is
 * invariant to both moves: the written row is always one of the run's own rows,
 * head arrived or not.
 */
function runHoldsRowId(rows: Row[], run: TurnRun, id: string): boolean {
	for (let index = run.openingIndex; index <= run.endIndex; index += 1) {
		if (rows[index]?.record.id === id) return true;
	}
	return false;
}

/**
 * THE PAYLOAD PATHS the plan's signature does not carry.
 *
 * Each is content a row PAINTS rather than a fact a plan DECIDES on: nothing in
 * the plan's closure reads one, and
 * `scripts/collapse-plan-per-pass.test.mjs` asserts that direction by mutating
 * each in turn and requiring the plan's own projection NOT to move.
 *
 * PATHS, NOT NAMES (agent review round 1, M4). The `JSON.stringify` replacer
 * this replaces matched a key by NAME at ANY depth, so these drops - and the
 * `text` reduction beside them - reached nested payloads too: the next field a
 * `custom`/`peer` record gains would have been blanked, or reduced, SILENTLY,
 * and the failure mode of a wrong drop is a stale plan rather than an error.
 * Matching the record's OWN keys makes the drop list what it says it is; an
 * unlisted nested value is carried (hashed) instead, which is the direction a
 * mistake must fall - a false change buys a redundant plan, a false match reuses
 * a stale one.
 *
 * THE SEVENTH PAYLOAD PATH is `images[].data`, and it is NOT dropped by name
 * here: it is bounded by identity in `imageStamp` instead, because the cost of
 * hashing it is what M1b is about.
 */
const PLAN_INPUT_PAYLOAD_PATHS: ReadonlySet<string> = new Set([
	"output",
	"args",
	"diff",
	"frame",
	"truncated",
]);

/**
 * The IDENTITY of one record's images array, as a compact token.
 *
 * WHY IDENTITY RATHER THAN CONTENT, when every other field is content. `data`
 * is INLINE BASE64 on the live path (`TranscriptImage`: "Base64 payload when the
 * event carried it inline. Live path.") and a browser capture is a first-class
 * row here, so hashing it made the key's cost scale with the picture - measured
 * at 60 rows + one 512 KB inline screenshot, 453 us per call against the plan's
 * 11 us (40x), and at 602 rows + 2 MB, 2199 us against 141 us (agent review
 * round 1, M1b).
 *
 * IDENTITY IS EXACT HERE, not a heuristic, because records are immutable values:
 * a delta that changes nothing returns the SAME record object and a changed one
 * is REPLACED (`upsert`'s `shallowEqual` gate; `applyEvent` returns the same
 * state object when nothing changed - the contract `transcript-reducer.ts`
 * states at its top). So an images array that keeps its reference cannot have
 * different content, and one whose content changed was replaced. `extractImages`
 * leans on the same fact from the other side: it hands back the PREVIOUS array
 * when `sameImages` holds, precisely so a re-read does not re-render every
 * image.
 *
 * The stamp is per ARRAY, so an array shared between records keeps one token
 * (the shared `EMPTY_IMAGES` is one token forever). The WeakMap holds no array
 * alive, so this needs no eviction and cannot grow without bound.
 */
const IMAGE_STAMPS = new WeakMap<readonly TranscriptImage[], number>();
let imageStampCounter = 0;

const imageStamp = (images: readonly TranscriptImage[]): string => {
	const cached = IMAGE_STAMPS.get(images);
	if (cached !== undefined) return `@${cached}`;
	imageStampCounter += 1;
	IMAGE_STAMPS.set(images, imageStampCounter);
	return `@${imageStampCounter}`;
};

/**
 * ONE RECORD'S SIGNATURE, MEMOISED ON THE RECORD'S IDENTITY (agent review round
 * 1, M1: the signature used to cost more than the work it removes).
 *
 * The reducer hands back the same record object for every row a flush did not
 * change, so a STREAMED TOKEN REPLACES EXACTLY ONE RECORD. Computing a
 * signature once per record OBJECT therefore costs one record per changed row
 * instead of one window per token. Measured on the 62-row A7 shape
 * (`process.cpuUsage`, min of 7x300), a token now pays **4.75 us** of key against
 * the **12.77 us** of `collapsePlan` + `runsOf` + `turnFeet` it removes, and on a
 * window already in hand the key alone is **2.66 us** where the unmemoised one
 * measured **80.75 us** (the reviewer's 80.37 us) - the shape whose figure made
 * this a MAJOR finding.
 *
 * WHAT A SIGNATURE CARRIES is every own field of the record minus the named
 * payload paths, with `text` reduced to its emptiness and `images` carried by
 * identity. A field is covered BY DEFAULT: a new record field joins the
 * signature the moment it exists, and the only way to omit one is to name it in
 * `PLAN_INPUT_PAYLOAD_PATHS`, which is where a reviewer looks.
 *
 * WHAT IT DOES NOT CARRY, and why that is safe: the payload paths above, whose
 * bytes no plan decision reads, and `images[].data`, whose bytes are covered by
 * the array's identity instead (see `imageStamp`). Nothing else is dropped. The
 * other direction is pinned by `scripts/collapse-plan-per-pass.test.mjs`: for
 * every own field of every fixture record, either the signature moves or the
 * plan's own projection does not.
 *
 * THE IMMUTABILITY THIS RESTS ON IS THE REDUCER'S, NOT A NEW ONE: a record
 * object is replaced, never mutated, so a cached signature cannot go stale while
 * its record is alive - and in development the reducer ENFORCES it at emit and
 * this function freezes the record as it signs it (`record-immutability.ts`), so
 * an in-place write throws instead of going stale. A caller that mutated a record
 * in place anyway would leave this memo returning the signature taken from the
 * OLD contents while `chatEntries` - keyed on `visible`, not on a signature -
 * painted the new ones: the bar and the foot would DIVERGE from the row beside
 * them rather than all going stale together, which is the harder failure to
 * notice, not the easier one (agent review round 2, n1r2).
 */
const RECORD_SIGNATURES = new WeakMap<TranscriptRecord, string>();

function recordSignature(record: TranscriptRecord): string {
	const cached = RECORD_SIGNATURES.get(record);
	if (cached !== undefined) return cached;
	dbgRecordSignatureCalls.count += 1;
	/*
	 * FREEZE BEFORE SIGNING (agent review round 2, M1r2). The signature just
	 * taken is cached against the record's IDENTITY, so it goes stale the moment
	 * anything writes to the record in place. Freezing here - the memo's own
	 * boundary - makes that write throw in development instead, and it covers a
	 * record from ANY producer, including the two writers outside the reducer
	 * (`replaceLocalRecordText` in `use-canonical-session.ts`,
	 * `reconcileLaunchTurns` in `run-detail-model.ts`). In production the guard is
	 * a no-op (see `record-immutability.ts`).
	 */
	freezeRecordDeep(record);
	// `Record<string, unknown>` rather than the union's own key type: the union
	// narrows `keyof` to the fields COMMON to every variant, and the point here is
	// to walk whatever the record actually carries.
	const source = record as unknown as Record<string, unknown>;
	const projected: Record<string, unknown> = {};
	for (const key of Object.keys(source)) {
		if (PLAN_INPUT_PAYLOAD_PATHS.has(key)) continue;
		const value = source[key];
		/*
		 * Reduce streaming prose to its emptiness: ordinary tokens can't move the
		 * partition. A job result is a non-streamed receipt; replacing its text can
		 * change the Desktop verdict or reveal a material output.
		 */
		if (key === "text") {
			projected[key] =
				record.kind === "custom" && record.customType === "job_result"
					? value
					: value
						? 1
						: 0;
			continue;
		}
		if (key === "images") {
			/*
			 * A `WeakMap` key must be an object, so a non-array `images` (a string, a
			 * number, `null`) must not reach `imageStamp`: it would throw `Invalid
			 * value used as weak map key` MID-RENDER. Unreachable from shipped
			 * producers - the type is `TranscriptImage[]` and every producer returns
			 * an array - so this is a guard, not a fix (QA round 2, Q1): carry the
			 * value verbatim, the same direction as every other unlisted field, so a
			 * malformed value moves the key instead of taking the row down.
			 */
			projected[key] = Array.isArray(value)
				? imageStamp(value)
				: (value ?? null);
			continue;
		}
		projected[key] = value;
	}
	const signature = JSON.stringify(projected) ?? "null";
	RECORD_SIGNATURES.set(record, signature);
	return signature;
}

/**
 * THE ROWS HALF OF A PLAN'S INPUT SIGNATURE (UI perf audit P1; PR-6).
 *
 * WHY A SIGNATURE AND NOT THE ROW ARRAY. `collapsePlan` is pure over `rows`,
 * but `rows` is rebuilt on every streaming flush and the caller's `visible` is
 * a fresh slice of it, so a memo keyed on the array re-runs the whole plan per
 * streamed token - including the tokens that only append to an answer's text,
 * which cannot move a single plan decision. Measured before this: one full plan
 * per token (`scripts/collapse-plan-per-pass.test.mjs`,
 * `scripts/transcript-perflush-perf.test.mjs` A7).
 *
 * WHAT IT CARRIES. Every own field of every record (minus the payload paths
 * above, with `text` reduced and `images` carried by identity) plus the three
 * layout facts `buildRows` derives (`gap`, `closesTurn`, `prominentProse`).
 * A field is therefore covered BY DEFAULT: a new record field joins the
 * signature the moment it exists, and the only way to omit one is to name it in
 * `PLAN_INPUT_PAYLOAD_PATHS`, which is where a reviewer looks.
 *
 * WHAT IT COSTS. One signature per record OBJECT, memoised in
 * `recordSignature`, so a streamed token - which replaces exactly one record -
 * pays for that one record rather than for the window. The rows themselves are
 * still walked (`Row` identity is not the model's to promise), but that walk is
 * a WeakMap lookup per row.
 *
 * FALSE CHANGES ARE SAFE, FALSE MATCHES ARE NOT. Two records that differ only
 * in key order produce different signatures and buy a redundant plan - the
 * direction a mistake should fall. The other direction is pinned by
 * `scripts/collapse-plan-per-pass.test.mjs`: for every own field of every
 * fixture record, either the signature moves or the plan's own projection does
 * not.
 *
 * THE ROWS IT IS HANDED MUST BE THE ROWS THE PLAN IS OVER - the window's
 * `visible` slice, not the whole store.
 */
export function collapseRowsKey(
	rows: readonly Row[],
	foldProgressNotes = false,
): string {
	const parts: string[] = [];
	for (const row of rows) {
		parts.push(
			`${row.gap}${row.closesTurn ? "+" : "-"}${row.prominentProse ? "!" : ""}`,
		);
		parts.push(recordSignature(row.record));
		if (foldProgressNotes && isRoutineNote(row)) {
			parts.push(hasProgressMedia(row.record) ? "media" : "note");
		}
	}
	return parts.join("\u0000");
}

/**
 * THE OPTIONS HALF of the same signature: the liveness the newest run reads,
 * the reader's display mode, the focus hold's row id, and the reader's OPEN
 * bars.
 *
 * The open set is SORTED: a `Set`'s iteration order is its insertion history,
 * and two readers who opened the same bars in a different order must produce
 * one key.
 */
export function collapsePlanOptionsKey(options: {
	live: boolean;
	focusHold?: string | null;
	openRuns?: ReadonlySet<string>;
	mode?: TranscriptDisplayMode;
	/**
	 * The server's facts, as `collapsePlan` takes them. IN THE KEY because the
	 * bar's text moves with them: the caller's options object is memoised on the
	 * page's identity, so this serialisation happens once per fact set rather
	 * than once per render, and a re-created-but-equal map cannot buy a re-plan.
	 */
	runFacts?: RunFactLookup;
	/**
	 * In the key for the same reason the facts are: it moves the figures a cut
	 * span states (agent review round 1, F2).
	 */
	hideCrossSession?: boolean;
	/**
	 * In the key because the B2 correction is arithmetic over it: two pages with the
	 * same facts can state different figures. The fingerprint is the watermark plus
	 * the row count - enough to move on every identity a caller can build (both come
	 * from the page the facts came with), and a collision would only ever cost a
	 * re-plan, never a wrong bar.
	 */
	factPage?: FactPageIdentity | null;
	/**
	 * The settle latch, in the key because it moves the plan's ANSWER for the
	 * newest run (`collapsePlan`'s option, `turn-collapse-model.ts`): a watched
	 * run's hide set stops reading `live`, so the two must be in the signature
	 * together - a key that omitted either would let the memo serve one flag's
	 * plan for the other's. Prefixed like the facts, for the same collision
	 * reason, and only ever written when a run is actually latched.
	 */
	watchedRunId?: string | null;
	/**
	 * IN THE KEY because it flips a head-cut episode between condensed and loose:
	 * without it the caller's plan memo would not re-plan when a page lands or
	 * `hasMore` clears, and the bar would stay as the previous pass left it.
	 */
	olderRowsExist?: boolean;
	activeTurn?: boolean;
	activeTurnStartedAtMs?: number | null;
	activeBlocked?: boolean;
	canFoldLiveJobResult?: unknown;
	inlineBoundaryAfter?: ReadonlySet<string>;
	foldProgressNotes?: boolean;
}): string {
	const parts: string[] = [
		options.live ? "live" : "settled",
		options.olderRowsExist ? "older" : "head",
		options.mode ?? "",
		options.focusHold ?? "",
		options.hideCrossSession ? "hide" : "show",
	];
	if (options.activeTurn !== undefined) {
		parts.push(options.activeTurn ? "act:1" : "act:0");
	}
	if (
		typeof options.activeTurnStartedAtMs === "number" &&
		Number.isFinite(options.activeTurnStartedAtMs) &&
		options.activeTurnStartedAtMs > 0
	) {
		parts.push(`act-start:${Math.round(options.activeTurnStartedAtMs)}`);
	}
	if (options.activeBlocked) {
		parts.push("act:blocked");
	}
	if (options.canFoldLiveJobResult) parts.push("act:live-job");
	if (options.foldProgressNotes) parts.push("fold-notes");
	if (options.inlineBoundaryAfter?.size)
		parts.push(
			`inline-after:${JSON.stringify([...options.inlineBoundaryAfter].sort())}`,
		);
	if (options.watchedRunId) parts.push(`watch:${options.watchedRunId}`);
	if (options.openRuns) {
		for (const key of [...options.openRuns].sort()) parts.push(`open:${key}`);
	}
	/*
	 * SORTED, and `facts:`-prefixed rather than appended bare. Sorted so two
	 * maps with the same content cannot hash two ways (the page's own order is
	 * not part of the plan's input); prefixed because a run key is any string the
	 * journal minted, so an unprefixed part could collide with a run key or with
	 * the `live`/`settled` token above - the one failure a signature must not
	 * have. The separator inside is `,`, not the `\u0000` the parts use, and a
	 * run key containing one would only ever cost a spurious re-plan.
	 */
	if (options.runFacts && options.runFacts.size > 0) {
		const facts: string[] = [];
		for (const key of [...options.runFacts.keys()].sort()) {
			const fact = options.runFacts.get(key);
			if (!fact) continue;
			facts.push(
				`${key}:${fact.actions}:${fact.workedSeconds ?? ""}:${
					fact.complete ? "c" : "p"
				}:${fact.failed}:${fact.openingUserId ?? ""}:${fact.closingAnswerId ?? ""}:${
					fact.crossSessionActions ?? ""
				}:${fact.crossSessionWorkedSeconds ?? ""}`,
			);
		}
		parts.push(`facts:${facts.join(",")}`);
	}
	if (options.factPage) {
		parts.push(
			`page:${options.factPage.newestKey ?? ""}:${options.factPage.ids.size}`,
		);
	}
	return parts.join("\u0000");
}

/**
 * The two halves, joined: the whole input signature of a plan over a window.
 *
 * IT TAKES THE ROWS HALF, NOT THE ROWS (agent review round 1, M3). The
 * transcript already computes `collapseRowsKey(visible)` for the foot map, and a
 * caller that re-spelled the join beside the helper would drift from it the day
 * the separator or the half-order changed. One spelling, used by the component
 * and pinned by `scripts/collapse-plan-per-pass.test.mjs`.
 *
 * The halves are exported separately because the transcript keys a SECOND
 * memo on the rows alone (the foot map, `dbgFeetRebuilds`): the feet are
 * arithmetic over the same partition and read no option at all, so they must
 * not be disturbed by a reader opening an unrelated bar.
 */
export function collapsePlanInputKey(
	rowsKey: string,
	options: {
		live: boolean;
		focusHold?: string | null;
		openRuns?: ReadonlySet<string>;
		mode?: TranscriptDisplayMode;
		/*
		 * Forwarded for the signature, not read here: `collapsePlanOptionsKey`
		 * owns the serialisation (see its `watchedRunId` field). The type names
		 * it because the component threads the whole options object through this
		 * join, and a field the compiler cannot see here is a field the next
		 * edit drops without a warning.
		 */
		watchedRunId?: string | null;
		activeTurn?: boolean;
		activeTurnStartedAtMs?: number | null;
		activeBlocked?: boolean;
		canFoldLiveJobResult?: unknown;
		inlineBoundaryAfter?: ReadonlySet<string>;
		foldProgressNotes?: boolean;
	},
): string {
	return `${rowsKey}\u0001${collapsePlanOptionsKey(options)}`;
}

/*
 * THE ON-LOAD ALIGNMENT (operator report, 2026-09-28: "the messages don't seem
 * to be collapsed on previous collapsible segments immediately on load ...").
 *
 * The render window is a raw row count, and a raw count lands wherever it
 * lands — often inside a completed run. A run cut by the window's top edge has
 * no opening user row in the list, so it cannot collapse (the window-cut rule
 * above), and the reader who opened a long conversation saw in-between rows
 * until they scrolled the head in. These two helpers let the consumer move the
 * window's edge ONTO a run boundary, and — when the boundary is not loaded at
 * all — say so, so the load path can fetch it. Both are pure functions of the
 * row list, so the window stays a derivation rather than state that can race
 * the first paint.
 *
 * Both read only the row list and the window size — no liveness — because they
 * are consumed ABOVE the point where this component derives whether the newest
 * run is live; a window edge inside the newest run is aligned like any other,
 * which at worst mounts the turn the reader is already watching stream.
 */

/**
 * Rows the window-top snap may extend by to reach a run the store has PROVEN
 * COMPLETE (loader-continuity 1b, the open frame).
 *
 * WHY A SECOND BOUND EXISTS. The bar's facts are computed over the MOUNTED
 * window, so the snap's ordinary bound (`WINDOW_ALIGN_MAX_EXTRA`, three durable
 * pages) decides how tall a run can be and still state its own count at open.
 * Measured on the operator's journal: the run is 642 rows, the ordinary snap
 * cannot reach it, and the open frame therefore shows 18 actions and no `Took`
 * for a settled turn the reader cannot complete without a gesture — symptom 1
 * itself ("the full set of condensed messages don't load"), with 1a's correct
 * tail guard refusing the widen that could have fixed it.
 *
 * WHAT MAKES THE BIGGER REACH SAFE, given that bound was chosen deliberately: a
 * run this tall is COLLAPSED, and a collapsed run unmounts the rows its bar
 * hides (`planRun`'s hidden span), so the cost of including the whole run is the
 * plan computation and the handful of rows the collapse leaves visible — not the
 * 642 rows. The reader following the tail sees no motion: the extension is
 * entirely above their place, and the anchor hold is what keeps it there.
 *
 * WHY IT REACHES THIS FAR. 720 rows is the widen's own reach
 * (`WIDEN_MAX_STEPS` x the 60-row `WINDOW_STEP`) and about what
 * `ALIGN_WALK_MAX_PAGES` pages of history hold, so the snap and the walk that
 * proves the rows are in the store agree on how tall a run one open may
 * complete. A run taller than this keeps the ordinary snap and its honest
 * partial statement — the bar still condenses, it simply cannot state the whole
 * run's count without the reader's own gesture.
 */
export const WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA = 720;

/**
 * The window's top edge, snapped UP to the opening of the run it lands in.
 *
 * Returns the size unchanged when the edge already sits on a boundary, when
 * the enclosing run's head is cut (nothing to snap to — the load path's
 * `windowTopRunIsHeadCut` case), or when the snap would add more than
 * `maxExtra` rows (a run taller than the bound keeps the shipped cut
 * behaviour rather than mounting itself unbounded).
 *
 * `completedRunMaxExtra` is the allowance above, and it is a SEPARATE bound
 * because it answers a different question: `maxExtra` bounds an ordinary snap
 * (a window edge a few rows inside a run), while this one covers a run the store
 * has PROVEN COMPLETE — the run's own opening row is in the list, which for a
 * tail-first, contiguous page load means every row of the run is in the store.
 * Reaching that row is what lets a settled turn state its true action count and
 * its `Took` clause with no reader gesture; the completion walk (this branch) is
 * what puts the row within reach, and before it only the first two pages were
 * ever fetched, so a run this tall could not get here at all.
 *
 * A snapped window top is a run boundary BY CONSTRUCTION, so every run the
 * list hands to `runsOf` opens with its own user row and every completed one
 * collapses on the first paint — the operator's "fill the screen with user
 * messages, final agent responses, and collapsed sections".
 *
 * `live` IS PART OF THE ALLOWANCE'S OWN PRECONDITION, not an extra guard (agent
 * review round 1, found through the live-run fixture): a run still being written
 * is not a run the store has PROVEN COMPLETE — the answer that would close it
 * does not exist yet — and it never collapses, so reaching its opening row would
 * put the whole streaming prefix on screen. That is exactly the cost the
 * allowance's justification excludes ("a collapsed run unmounts what its bar
 * hides"), so the reach stays ordinary while the pane says a turn is in flight.
 * The caller passes the SAME liveness the collapse plan reads.
 */
export function snapWindowToRunBoundary(
	rows: Row[],
	windowSize: number,
	maxExtra: number,
	completedRunMaxExtra = 0,
	live = false,
	/*
	 * The run under the window's top edge, PRE-COMPUTED when the caller already
	 * has it (agent review round 2, R2-2). `windowTopRun` is a whole-store
	 * partition, and the walk's store confirmation reads the SAME run — so the
	 * render computes it once and hands it here rather than each consumer paying
	 * its own partition per render. Defaulted for every other caller.
	 */
	enclosing: TurnRun | null = windowTopRun(rows, windowSize),
): number {
	const total = rows.length;
	if (total <= windowSize) return windowSize;
	const top = total - windowSize;
	if (enclosing === null) return windowSize;
	const extra = top - enclosing.openingIndex;
	/*
	 * `opensWithUserRow` is the PROOF, not a formality: pages load tail-first and
	 * contiguously, so a run whose opening row is in the list is a run whose every
	 * row is in the store. Only such a run may use the bigger allowance; a
	 * head-cut run refuses both, because there is no boundary to land on yet.
	 */
	// A completed older run at the top of the window keeps its full 720-row
	// snap allowance even while a newer tail run is live, so sending a new
	// message (`live: false -> true`) never slices rows off an already-settled
	// run above. Only an in-flight tail run itself stays capped at `maxExtra`.
	const isLiveTailRun = live && enclosing.endIndex === rows.length - 1;
	const bound =
		enclosing.opensWithUserRow && !isLiveTailRun
			? Math.max(maxExtra, completedRunMaxExtra)
			: enclosing.opensWithUserRow
				? maxExtra
				: 0;
	if (extra <= 0 || extra > bound) return windowSize;
	return windowSize + extra;
}

/**
 * The run the window's top edge lands in, or null when the window covers the
 * whole list (or the edge lands between runs).
 *
 * Extracted so the three consumers that need DIFFERENT things from the same
 * question — the snap (the run's opening index), the head-cut test (whether that
 * opening row is loaded) and the walk's per-run budget (the run's stable key) —
 * ask it once. A second copy of `top = total - windowSize` beside this one is
 * how these three would drift apart.
 */
export function windowTopRun(rows: Row[], windowSize: number): TurnRun | null {
	const total = rows.length;
	if (total <= windowSize) return null;
	const top = total - windowSize;
	return (
		runsOf(rows).find(
			(run) => run.openingIndex <= top && top <= run.endIndex,
		) ?? null
	);
}

/**
 * Whether the run the window's top edge lands in has its head cut off the
 * LOADED rows — the case a fetch can fix and a snap cannot.
 *
 * True only when the row list itself starts mid-run (the first run of the
 * fetched set, `openingUserIndex === null`) and the window edge is inside it;
 * the consumer pairs this with `hasMore` to fetch the missing head.
 */
export function windowTopRunIsHeadCut(
	rows: Row[],
	windowSize: number,
): boolean {
	return windowTopRun(rows, windowSize)?.opensWithUserRow === false;
}

/**
 * WHETHER ROWS OLDER THAN THE PLAN'S HEAD EXIST: the caller's input to
 * `collapsePlan`'s `olderRowsExist`.
 *
 * Two independent reasons the head of the plan's rows is a CUT rather than the
 * conversation's start: an older page is still to come (`hasMore`), or every row
 * is loaded but the render window shows only the newest (`hidden > 0`). Either
 * one means a receipt at the edge continues settled work that is off the page.
 *
 * Both inputs are functions of the paging state and the window alone - `hidden`
 * is `rows.length - visible.length`, and neither `rows` nor `visible` reads the
 * plan - so a plan change cannot move this value and the plan cannot feed back
 * into its own input.
 *
 * COVERAGE. This derivation is unit-tested directly
 * (`scripts/turn-collapse-model.test.mjs`), the plan's response to the flag is
 * tested by the true/false/omitted model tests, the `hasMore` half of the caller
 * is mount-tested, and the `hidden > 0` half is mount-tested too
 * (`rows hidden by the render window...`, 362 rows). That fixture has to exceed
 * the window snap's reach: the snap moves the top edge onto the run's opening
 * user row when it is within `WINDOW_ALIGN_MAX_EXTRA` (300) rows, so a run of
 * ~62 rows is mounted whole and `hidden` is 0. An earlier 62-row fixture failed
 * its own precondition for that reason, and its failing node-valued assertion
 * made the runner format a jsdom node and run out of memory - which looked like
 * a host kill and was not.
 */
export function olderRowsThanWindow(
	hasMore: boolean | undefined,
	hidden: number,
): boolean {
	return Boolean(hasMore) || hidden > 0;
}

/**
 * The key of the run a completion walk would be walking — the CONDENSED run whose
 * head the fetched rows cut off — or null when no run needs one.
 *
 * WHY THE KEY AND NOT A COUNTER (loader-continuity 1b, per-run re-arm). The walk
 * spends its budget per RUN: a long-lived conversation settles turn after turn,
 * and each turn's bar must be able to complete itself, so a budget that reset
 * only on a session change would leave every later turn partial. `TurnRun.key` is
 * the stable identity the collapse already remembers runs by (its closing
 * answer's id, else its last row's), so it survives the head arriving and cannot
 * be confused with a raw row count.
 *
 * THE TRIGGER IS A PROPERTY OF THE BAR, NOT OF THE WINDOW EDGE (agent review
 * round 1, R1-1's sibling; QA round 1, Q-2 — the finding that the walk never
 * fired on the journal this PR exists for). The first cut asked
 * `windowTopRunIsHeadCut(rows, windowSize)`, which is `null` in two states that
 * are not "nothing is cut": a list SHORTER than the window (`total <=
 * windowSize` mounts everything, so there is no edge to land anywhere), and an
 * edge sitting exactly on a run's own opening row. Measured on the operator's
 * real-shape journal at the restored fixture: the first page lands 55 rows, the
 * window is 60, the edge query is null, and the bar read `30 actions` of 423 for
 * as long as the reader sat still — the reported symptom, unfixed.
 *
 * The honest question is the one the bar itself answers: is there a run whose bar
 * is PAINTED and whose opening user row is not in the store? Only the OLDEST run
 * of the list can be cut — pages load tail-first and contiguously, so every later
 * run opens with its own user row — and `collapsePlan` is the same function the
 * render paints from, so "condensed" here cannot disagree with what the reader
 * sees. `options.live`/`openRuns` are passed straight through for the same
 * reason: the newest run while a turn is being written never collapses, and a
 * head-cut run the reader has OPEN paints its rows (its bar is a header, not a
 * partial statement) — neither owes a walk.
 */
export function alignWalkRunKey(
	rows: Row[],
	options: { live: boolean; openRuns?: ReadonlySet<string> },
): string | null {
	return alignWalkRunFromPlan(
		collapsePlan(rows, { live: options.live, openRuns: options.openRuns }),
		options.openRuns,
	);
}

/**
 * The same question, asked of a plan the caller ALREADY holds (UI perf audit
 * A3). The completion walk's effect ran on every transcript update and paid a
 * second `collapsePlan` over the whole store to ask it; the render already
 * builds the plan it paints from, so the consumer derives the key from THAT plan
 * and the effect keys on the resulting string instead of on the row array — a
 * flush that moves no run the plan can see no longer re-runs the walk's effect.
 *
 * Split from `alignWalkRunKey` rather than replacing it: the row-taking form
 * stays the one place a row list is turned into the question, so the two
 * callers cannot drift into two opinions about which run owes a walk.
 */
export function alignWalkRunFromPlan(
	plan: CollapsePlan,
	openRuns?: ReadonlySet<string>,
): string | null {
	const cut = plan.runs.find(
		(run) =>
			!run.run.opensWithUserRow &&
			// THE RUN, not one bar: a head-cut run can hold several (a pinned row at
			// its loaded edge splits the first span), and the walk exists to bring in
			// the run's head whichever bar states the partial figure. A run whose every
			// condensed bar the reader has OPEN paints its rows, so its bars are
			// headers rather than partial statements (the `openRuns` treatment
			// `paintedRows` gives them) and owes no walk.
			run.segments.some(
				(segment) =>
					segment.collapsed &&
					!segment.active &&
					!segment.focusHeld &&
					!isSegmentOpen(segment, openRuns),
			),
	);
	return cut?.key ?? null;
}

/**
 * The walk key a RENDER may act on: the plan's cut-run key, confirmed against
 * the store (agent review round 1, R1).
 *
 * `plan` is built over `visible` - the MOUNTED window, a suffix of the store -
 * so its leading run can read `opensWithUserRow: false` for a reason that is not
 * the store's: a settled run TALLER than the snap's completed-run allowance
 * keeps the ordinary snap, so the raw window edge sits inside it and the plan
 * sees a run whose opening row it cannot show, while the STORE holds that run
 * whole. The walk's own question is "a run whose opening user row is not in the
 * STORE", and only the store can answer it. So the plan's key stands only when
 * the store's run under the SAME edge (the plan's window top) is head-cut too,
 * and names the same run. A null `storeTopRun` means the window covers the whole
 * list, and then the plan IS the store's own view - it needs no second opinion.
 *
 * The caller passes the run rather than the rows on purpose (review round 2,
 * R2-2): the snap above needs the same run, so one `windowTopRun` serves both and
 * the render pays no second whole-store partition.
 *
 * Without this the walk fetched up to `ALIGN_WALK_MAX_PAGES` pages for a run it
 * could never help: a prepend shifts the edge and the run's opening row equally,
 * so `extra` stays past the allowance and the snap still refuses (the same
 * reasoning `WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA` exists for).
 */
export function alignWalkRunKeyConfirmed(
	plan: CollapsePlan,
	/** The store's run under the window's top edge (`windowTopRun`), or null when
	 * the window covers the whole list. */
	storeTopRun: TurnRun | null,
	openRuns?: ReadonlySet<string>,
): string | null {
	const key = alignWalkRunFromPlan(plan, openRuns);
	if (key === null) return null;
	/*
	 * THE SAME GATE THE BAR ITSELF READ (agent review round 1, F5). The walk
	 * exists to make a fragment bar whole, so it stands down exactly when the bar
	 * IS whole - and this asks the PLAN rather than the fact map, because "the map
	 * has a fact for this run" and "this plan could use it" are different
	 * questions. A reader with `hide_cross_session` on and no split from the
	 * backend, a fact the model refuses, a run whose loaded edge is a pinned row
	 * rather than a fragment: the fact is on hand and UNUSED, and retiring the walk
	 * on the map alone would leave that bar stating `N+` with nothing left to
	 * complete it. `factApplied` is the model's own answer to "did these figures
	 * come from the fact", so the two cannot drift.
	 */
	const runPlan = plan.runs.find((run) => run.key === key);
	if (runPlan?.factApplied) return null;
	if (storeTopRun === null) return key;
	return !storeTopRun.opensWithUserRow && storeTopRun.key === key ? key : null;
}

/**
 * What a window of this size actually PUTS ON SCREEN, in rows.
 *
 * THE READER'S CURRENCY (operator report, 2026-09-29: "the full set of condensed
 * messages don't load"). The render window is a RAW row count, but a completed
 * run collapses to one bar, so a raw step reveals a fraction of what it claims:
 * measured against the operator's real-shape journal, one 618-row run painted
 * 4-7 rows across window 60..300 — ten gestures of nothing while the count in
 * the slot grew by hundreds. Every rule that reasons about "did the reader see
 * it" has to reason in PAINTED rows, and this is that number.
 *
 * It is DERIVED, not a second copy of the render pass: the snap and the collapse
 * are the same two functions the component calls, so a change to either moves
 * this count with it. `hiddenRows` (the slot's raw count) is a different
 * quantity and is deliberately untouched.
 *
 * `snapMaxExtra` is REQUIRED rather than defaulted, and that is on purpose: the
 * snap's bound belongs to the consumer (`WINDOW_ALIGN_MAX_EXTRA` in the
 * transcript), and a default here would let a caller's paint count disagree
 * with the window the component actually mounts. `completedRunMaxExtra` is
 * required for the same reason and is the one that BIT (agent review round 1,
 * R1-1): the completed-run allowance was added to the RENDER's snap and not to
 * this derivation, so a complete run whose opening lay 301-720 rows above the
 * raw edge was mounted whole (render painted 2 of 501) while this metric said 1
 * — and the widen then walked its whole bound for a painted delta of zero. The
 * two bounds travel together or the count is not the reader's currency.
 */
export function paintedRows(
	rows: Row[],
	windowSize: number,
	options: {
		step: number;
		live?: boolean;
		openRuns?: ReadonlySet<string>;
		/**
		 * The reader's transcript display mode (issue #756; agent review round 1, M1,
		 * and QA round 1's Q1 -- the same finding, from the other instrument).
		 * Threaded VERBATIM into the `collapsePlan` below, for the same reason
		 * `completedRunMaxExtra` above is required: this count is the widen's currency,
		 * and a currency the render does not use is not the reader's. The plan's mode
		 * is optional and absent means `by-turn`, so leaving it off would make a
		 * `by-response` render's narration rows read as hidden here while the reader
		 * looks straight at them -- the metric under-reporting the paint by exactly the
		 * rows the mode keeps, which is what let the widen step past the size that
		 * actually revealed a window. Omitted is the shipped `by-turn` condensation,
		 * byte for byte.
		 */
		mode?: TranscriptDisplayMode;
		/**
		 * The settlement latch, forwarded into the `collapsePlan` below exactly as
		 * `mode` is: this count is the widen's currency and the render paints from
		 * the same option, so an un-threaded latch would let one watched run
		 * measure two ways (`collapsePlan`'s `watchedRunId` option carries the
		 * account of what it is for).
		 */
		watchedRunId?: string | null;
		/**
		 * The paging state's `hasMore` (agent review round 2, R2-3). The render hands
		 * `collapsePlan` `olderRowsExist`, which is `hasMore` OR rows hidden by the
		 * window; this count is the widen's currency, and a currency the render does
		 * not use is not the reader's (the same reasoning as `mode` above). The hidden
		 * half is derived HERE from the window being measured, because it differs per
		 * candidate size. Omitted is false, the shipped behaviour.
		 */
		hasMore?: boolean;
		inlineBoundaryAfter?: ReadonlySet<string>;
		/** The render's own fold, so this count matches what it paints. */
		foldProgressNotes?: boolean;
		resolveDisclosures?: ResolveDisclosures;
		snapMaxExtra: number;
		completedRunMaxExtra: number;
	},
): number {
	const total = rows.length;
	/*
	 * Below the total the window is a tail slice of the SNAPPED size, exactly as
	 * the component derives it; at or above it the whole list is mounted either
	 * way, so the snap is skipped rather than asked to align a list it cannot cut.
	 */
	const alignSize = snapWindowToRunBoundary(
		rows,
		windowSize,
		options.snapMaxExtra,
		options.completedRunMaxExtra,
		options.live ?? false,
	);
	const visible = total > alignSize ? rows.slice(total - alignSize) : rows;
	const plan = planRows(
		visible,
		{
			live: options.live ?? false,
			openRuns: options.openRuns,
			/*
			 * The settlement latch straight through: this count is the widen's own
			 * currency and the same arithmetic the render paints with, so a watched
			 * run's reading cannot differ between the two (`collapsePlan`'s
			 * `watchedRunId` option owns the account).
			 */
			watchedRunId: options.watchedRunId,
			/*
			 * The reader's own mode, passed straight through: this function has no rule of
			 * its own about what a mode means (see the option's doc).
			 */
			mode: options.mode,
			inlineBoundaryAfter: options.inlineBoundaryAfter,
			foldProgressNotes: options.foldProgressNotes,
			resolveDisclosures: options.resolveDisclosures,
			olderRowsExist: olderRowsThanWindow(
				options.hasMore,
				total - visible.length,
			),
		},
		"measure",
	);
	let hidden = 0;
	for (const run of plan.runs) {
		for (const segment of run.segments) {
			/*
			 * An OPEN bar paints the rows it hides - the render mounts the bar's
			 * children when `open` is set - so they are not hidden for this count, the
			 * same treatment the component gives it. Counted per SEGMENT because a run
			 * can hold several bars and the reader opens them one at a time.
			 */
			if (
				segment.collapsed &&
				!segment.focusHeld &&
				!isSegmentOpen(segment, options.openRuns)
			) {
				hidden += segment.rows.length;
			}
		}
	}
	return visible.length - hidden;
}

/**
 * How many widen steps one act may search before it settles for what it has.
 *
 * The bound `MAX_CHAIN_WIDEN` states for the reveal CHAIN, restated for the
 * single act that picks a window size: twelve steps of `WINDOW_STEP` rows is
 * 720 rows, past any viewport, and the point of a bound is that a bug in the
 * arithmetic cannot walk an unbounded conversation into memory on one gesture.
 */
export const WIDEN_MAX_STEPS = 12;

/**
 * The next window size, chosen by what the reader will SEE rather than by a raw
 * row count. See `paintedRows` for why the difference matters.
 *
 * Start at `mountedSize + step` and keep stepping while the snapped window's
 * painted rows have not grown by `minVisibleRows` (default 8: about half a
 * viewport of ordinary rows, and the smallest reveal a reader can be said to
 * have been shown), stopping at `maxRows` or the transcript. The result is what
 * `widen()` in the transcript commits, so ONE gesture still reveals at most one
 * window — the operator's "it keeps loading in chunks" loop stays closed — but
 * the window it reveals is one with something in it.
 *
 * THE BASELINE IS THE MOUNTED WINDOW (`mountedSize`), NOT the raw `windowSize`
 * the step is committed against (agent review round 1, R1-1). The snap can mount
 * more than the raw size — up to the completed-run allowance — so measuring from
 * the raw number compared two sizes the reader was not looking at: with the raw
 * window at 60 and the mount at 501, every candidate in the search snapped back
 * to the same 501 rows and the function reported a painted delta of zero for a
 * search that ended on the size the mount already had. The caller passes the
 * size it mounts (`alignSize` in the transcript), which is exactly the quantity
 * `paintedRows` models.
 *
 * A MEASURED LIMIT worth stating where the arithmetic lives: for a run that is
 * COLLAPSED and complete, `paintedRows` legitimately does not move with the
 * window — the bar hides what the window adds — so a widen over one walks to its
 * bound and lands on it. That is not the metric failing (the reader is looking at
 * a bar whose text is already complete, and the completed-run snap mounts that
 * run at open); it is the case this function is not for. What it must never do is
 * report a delta for a window the render did not mount, and with both bounds
 * threaded through it no longer can.
 */
export function widenTarget(
	rows: Row[],
	mountedSize: number,
	options: {
		step: number;
		minVisibleRows?: number;
		maxRows?: number;
		live?: boolean;
		openRuns?: ReadonlySet<string>;
		/**
		 * The reader's display mode, forwarded to `paintedRows` unchanged (M1/Q1). It
		 * is declared here so a caller cannot narrow the search's currency to a mode
		 * the render is not painting in -- the stop is a statement about what the
		 * READER sees, and the mode decides which rows those are. Omitted is the
		 * shipped `by-turn`.
		 */
		mode?: TranscriptDisplayMode;
		/**
		 * The settlement latch, forwarded to `paintedRows` unchanged with the rest
		 * of `options` (see the option there; `collapsePlan`'s `watchedRunId`
		 * carries the account).
		 */
		watchedRunId?: string | null;
		/** See `paintedRows`'s `hasMore`; passed straight through to it. */
		hasMore?: boolean;
		inlineBoundaryAfter?: ReadonlySet<string>;
		/** See `paintedRows`; passed straight through to it. */
		foldProgressNotes?: boolean;
		resolveDisclosures?: ResolveDisclosures;
		snapMaxExtra: number;
		completedRunMaxExtra: number;
	},
): number {
	const total = rows.length;
	const minVisibleRows = options.minVisibleRows ?? 8;
	const maxRows = Math.min(total, options.maxRows ?? total);
	const { step } = options;
	/*
	 * ONE PLAN PER SNAPPED SIZE, NOT PER CANDIDATE STEP (UI perf audit P3; PR-6).
	 *
	 * The snap can mount MORE than the raw size it is asked for - a completed run
	 * brings its whole allowance with it - so several candidates of one search,
	 * and the mounted baseline itself, routinely snap to the SAME window. Each
	 * `paintedRows` call builds a fresh plan over its own slice, so without this
	 * a gesture that never leaves one window still paid a plan per step;
	 * `scripts/collapse-plan-per-pass.test.mjs` counts both arms (measured on a
	 * 602-row condensed turn: 10 plans before, 1 after).
	 *
	 * The snap is a pure function of the raw size, so its result answers for the
	 * whole of a `paintedRows` call: same snapped size, same slice, same count.
	 * The search's own bound is unchanged (`WIDEN_MAX_STEPS` candidates), and it
	 * still sees one painted count per DISTINCT window it considers.
	 */
	const paintedAt = (() => {
		const counts = new Map<number, number>();
		return (windowSize: number): number => {
			const alignSize = snapWindowToRunBoundary(
				rows,
				windowSize,
				options.snapMaxExtra,
				options.completedRunMaxExtra,
				options.live ?? false,
			);
			const hit = counts.get(alignSize);
			if (hit !== undefined) return hit;
			const count = paintedRows(rows, windowSize, options);
			counts.set(alignSize, count);
			return count;
		};
	})();
	/*
	 * The snap is idempotent on an already-snapped size, so this is the mounted
	 * count in the same currency the candidates below are measured in.
	 */
	const before = paintedAt(mountedSize);
	/*
	 * `live` and `openRuns` are passed straight through to `paintedRows`: a run
	 * the reader has OPEN paints its rows, and a run still being written is never
	 * collapsed, so a widen must count them as painted or it would overshoot for
	 * a reader who had expanded the very run in the way.
	 */
	let size = Math.min(maxRows, mountedSize + step);
	/*
	 * `while`, not a single test: over a transcript of finished turns the first
	 * several steps are all invisible (the metric above is about a run's own
	 * head and tail, not about raw rows), so a one-step overshoot would fix
	 * nothing. Each iteration is bounded by `WIDEN_MAX_STEPS` steps from the
	 * caller's `maxRows`.
	 */
	while (size < maxRows && paintedAt(size) - before < minVisibleRows) {
		size = Math.min(maxRows, size + step);
	}
	return size;
}

/**
 * Durable pages ONE open may walk at the alignment (loader-continuity 1b,
 * design spec section 7).
 *
 * WAS `ALIGN_FETCH_MAX = 2`, and two pages was the whole of the operator's
 * symptom 1: a turn whose head lay further up the journal than two pages could
 * never state its own size. Measured on the real-shape journal, the bar at open
 * read "30 actions" against a run of 423 calls, and it only grew as pages
 * arrived by hand ("97 actions" in the operator's own screenshot is the same
 * fact, one fetch budget deeper). A settled turn must be able to COMPLETE ITS
 * OWN CONDENSATION, and the honest quantity that bounds that is one act's worth
 * of pages -- the same `JUMP_MAX_PAGES` a rail jump walks, whose own test pins
 * the two equal so the reader's chain and the jump cannot disagree.
 */
export const ALIGN_WALK_MAX_PAGES = 12;

/**
 * Whether the completion walk spends one more page, and the counter it leaves.
 *
 * EVERY TERM IS A REASON TO STOP, and they are the design's section 7 clauses:
 * the window's top run is still head-cut and the backend has more (there is
 * something to complete), no page is in flight (the walk never queues behind
 * itself), the reader is following the tail and has been quiet for the settle
 * window (`mayWalk`, computed by the paging hook from the SAME geometry and
 * input clock every other spend uses -- the walk must not re-derive them), and
 * every page so far APPLIED (a non-`applied` outcome halts the walk rather than
 * counting against it: one failure already owns the failed row, and a walk that
 * kept asking would be the operator's "keeps loading in chunks" loop).
 *
 * WHY A PURE FUNCTION. The bound is the property that keeps an open from
 * walking an unbounded conversation into memory, and inside an effect it could
 * only be observed by re-mounting a component -- a harness whose own
 * double-mount made the reading ambiguous (measured: a per-instance cap of two
 * read as three across a strict-mode remount). Here the table is decided by
 * construction.
 */
export function alignWalkDecision(
	spent: number,
	context: {
		hasMore: boolean;
		loadingOlder: boolean;
		headCut: boolean;
		mayWalk: boolean;
		halted: boolean;
	},
): { fetch: boolean; spent: number } {
	if (
		spent >= ALIGN_WALK_MAX_PAGES ||
		context.halted ||
		context.loadingOlder ||
		!context.hasMore ||
		!context.headCut ||
		!context.mayWalk
	) {
		return { fetch: false, spent };
	}
	return { fetch: true, spent: spent + 1 };
}

/**
 * What the walk remembers, and WHOSE walk it was.
 *
 * The run is part of the state rather than a side ref because the budget is a
 * fact about a run: `key` names the head-cut run the count belongs to, and every
 * consumer reads the pair together. A conversation that outlives its walk is the
 * reason (`alignWalkRunKey`): a later settled turn must be able to complete
 * itself, and the walk for ITS run starts from zero.
 */
export type AlignWalkState = {
	/** `TurnRun.key` of the run this budget belongs to, or null when none is cut. */
	key: string | null;
	/** Pages spent on that run, bounded by `ALIGN_WALK_MAX_PAGES`. */
	spent: number;
	/** That run's walk saw a page that did not apply. */
	halted: boolean;
};

export const initialAlignWalkState = (): AlignWalkState => ({
	key: null,
	spent: 0,
	halted: false,
});

/**
 * Point the memory at the run that owes a walk, resetting only when the run
 * CHANGES.
 *
 * A null key (no head-cut run under the window edge) leaves the memory
 * untouched rather than clearing it: a run's budget is spent once, and a window
 * that momentarily sits elsewhere — the reader scrolls down, a page lands — must
 * not hand the same run a second walk. A DIFFERENT key is a different run, and it
 * starts with a full budget (and a clean `halted`, because one run's failure says
 * nothing about another's).
 */
export function alignWalkStateFor(
	state: AlignWalkState,
	key: string | null,
): AlignWalkState {
	if (key === null || key === state.key) return state;
	return { key, spent: 0, halted: false };
}

/** The span's gap tier: see the comment at its one call site. */
function segmentGap(first: Row, precededByVisibleRow: boolean): Row["gap"] {
	/*
	 * A bar that follows a VISIBLE row (a pinned marker, a previous bar's answer)
	 * is a block boundary of its own, so it takes the block step rather than the
	 * ledger's hairline: built against its old neighbour - often a tool row that
	 * has collapsed - its first hidden row arrives at the trace tier, which would
	 * leave the bar hugging the marker above it by 2px. The bar that follows the
	 * opening user row keeps that row's turn gap (the shipped rule).
	 */
	return precededByVisibleRow && first.gap === "trace" ? "item" : first.gap;
}

function collapsedWorkedSeconds(
	placeholder: Extract<TranscriptRecord, { kind: "collapsed_segment" }>,
	hideCrossSession: boolean,
): number | null {
	return hideCrossSession && placeholder.crossSessionActionCount > 0
		? placeholder.workedSeconds !== null &&
			placeholder.crossSessionWorkedSeconds !== null
			? Math.max(
					0,
					placeholder.workedSeconds - placeholder.crossSessionWorkedSeconds,
				)
			: null
		: placeholder.workedSeconds;
}

function isInFlightToolPhase(
	phase: string | undefined,
): phase is "composing" | "queued" | "running" {
	return phase === "composing" || phase === "queued" || phase === "running";
}

function singleReceiptSenderOf(rows: readonly Row[]): string | null {
	let found: string | null = null;
	let receiptCount = 0;
	for (const row of rows) {
		const rec = row.record;
		if (rec.kind === "peer") {
			receiptCount += 1;
			if (receiptCount > 1) return null;
			const name = peerName({ ...EMPTY_SENDER, ...(rec.sender ?? {}) }).name;
			found = name || null;
		} else if (rec.kind === "custom" && triggerOf(rec) === "hub_message") {
			receiptCount += 1;
			if (receiptCount > 1) return null;
			const label = rec.receipt?.label?.trim();
			const senderName = peerName({
				...EMPTY_SENDER,
				...(rec.receipt?.sender ?? {}),
			}).name;
			found = label || senderName || null;
		} else if (
			rec.kind === "custom" &&
			rec.customType === "team_bridge_message"
		) {
			receiptCount += 1;
			if (receiptCount > 1) return null;
			found = rec.bridgeReceipt?.sender.name?.trim() || null;
		} else if (rec.kind === "collapsed_segment") {
			if (rec.group !== null) return null;
			const segReceipts =
				rec.internal !== null
					? rec.internal.receipts
					: rec.receiptSender || rec.hasInternalOrigin
						? 1
						: 0;
			if (segReceipts > 0) {
				receiptCount += segReceipts;
				if (receiptCount > 1) return null;
				found = rec.receiptSender?.trim() || null;
			}
		} else if (isInternalEpisodeOrigin(rec) || isQuietGroupTrigger(rec)) {
			receiptCount += 1;
			if (receiptCount > 1) return null;
			found = null;
		}
	}
	return receiptCount === 1 ? found : null;
}

// A condensed span may stand for thousands of calls. Keep its buckets whole
// through both the disclosure and the aggregate fold, and keep the owner's
// total separate: it can include actions without a bucket. Failures likewise
// belong to the span, not to any particular name in it.
function collectCollapsedActions(
	placeholder: Extract<TranscriptRecord, { kind: "collapsed_segment" }>,
	hideCrossSession: boolean,
	summary: FoldSummaryAction[] | null,
) {
	let bucketCount = 0;
	for (const bucket of placeholder.actionBuckets) {
		if (hideCrossSession && bucket.name === "send") continue;
		// Match the old k < count expansion even for fractional or empty buckets.
		const count = Math.ceil(bucket.count);
		if (!Number.isFinite(count) || count <= 0) continue;
		bucketCount += count;
		summary?.push({
			name: displayName(bucket.name),
			op: bucket.op,
			bucketCount: count,
		});
	}
	return {
		actions: hideCrossSession
			? Math.max(
					0,
					placeholder.actionCount - placeholder.crossSessionActionCount,
				)
			: placeholder.actionCount,
		bucketCount,
		partial: placeholder.partial || !placeholder.complete,
	};
}

function factsOfCollapsedSegment(
	placeholder: Extract<TranscriptRecord, { kind: "collapsed_segment" }>,
	hideCrossSession: boolean,
	purpose: PlanPurpose = "render",
): TurnSummaryFacts {
	const summary: FoldSummaryAction[] | null = purpose === "render" ? [] : null;
	const { actions, bucketCount, partial } = collectCollapsedActions(
		placeholder,
		hideCrossSession,
		summary,
	);
	const worked = collapsedWorkedSeconds(placeholder, hideCrossSession);
	const summarySpec = summary?.length ? foldSummarySpec(summary) : null;
	const proseSummary =
		summarySpec?.prose &&
		actions === bucketCount &&
		summarySpec.units.length === 1
			? summarySpec.units[0]
			: null;
	const firstTs =
		!partial &&
		typeof placeholder.ts === "number" &&
		Number.isFinite(placeholder.ts) &&
		placeholder.ts > 0
			? placeholder.ts
			: null;
	// Head-cutting makes the span's start unknown, not the timestamp of the
	// tail we did load. Tooltips still guard on `partial`.
	const endMs = recordEndMs(placeholder);
	const lastTs = endMs > 0 ? endMs : null;
	return {
		durationS: !partial && worked !== null && worked >= 1 ? worked : null,
		actions,
		partial,
		failed: placeholder.failedCount,
		firstFailedId: null,
		title: summarySpec?.units.join(foldUnitSeparator()) ?? null,
		countUnits: summarySpec?.countUnits ?? [],
		intents: dedupeIntents(placeholder.intents ?? []),
		latestIntent: latestToolIntent(placeholder.intents ?? []),
		activeTool: null,
		recentBrowsing: null,
		recentWebTarget: null,
		webActivityAtMs: null,
		inFlightComposingCount: 0,
		proseSummary,
		receiptSender:
			actions === 0 &&
			placeholder.group === null &&
			(placeholder.internal?.receipts ?? 1) <= 1
				? (placeholder.receiptSender ?? null)
				: null,
		activeStartedAtMs: null,
		firstTs,
		lastTs,
		group: placeholder.group
			? { ...placeholder.group, rowIds: [placeholder.firstId] }
			: null,
	};
}

/**
 * Maximum idle gap between consecutive invocations to lump them into one
 * tool-group bar. Beyond 5 minutes, a live, answering, or non-quiet
 * invocation separates cleanly so an hours-old wake never inflates a fresh
 * wake's bar or clock.
 */
export const INVOCATION_LUMP_GAP_MS = 5 * 60 * 1000;

/**
 * Anti-chaining cluster span cap: consecutive close invocations only lump into
 * the current cluster while the next invocation starts within 15 minutes of
 * the cluster's first invocation start.
 */
export const INVOCATION_LUMP_MAX_SPAN_MS = 15 * 60 * 1000;

/**
 * Tolerance below `activeTurnStartedAtMs` before a timestamp is treated as
 * belonging to a prior invocation rather than minor clock skew between local
 * receipt stamping and `agent_start`.
 */
const INVOCATION_FLOOR_SKEW_MS = 2_000;

/**
 * Maximum lead time between a non-user trigger receipt (`wake`, `peer`,
 * `hub_message`, `monitor_prompt`, `job_result`) and its invocation's first
 * work row so the receipt stays attached to its own live bar instead of being
 * orphaned into a prior wake bar.
 */
const TRIGGER_ADJACENCY_WINDOW_MS = 10_000;

function factsOf(
	rows: readonly Row[],
	options: {
		purpose?: PlanPurpose;
		partial: boolean;
		/** Whether the span's own head is loaded (see the duration's gate below). */
		headLoaded: boolean;
		/** The quiet group this span IS, when it is one (see `TurnSummaryFacts.group`). */
		group?: QuietGroup | null;
		hideCrossSession?: boolean;
		/**
		 * Passed ONLY for an active segment: defense-in-depth floor so an active
		 * bar can never display a start timestamp earlier than the current
		 * invocation's `frontend.activity_started_at` (beyond clock-skew tolerance).
		 */
		activeTurnStartedAtMs?: number | null;
		/**
		 * Relative index inside `rows` (BEFORE filtering quiet `no_reply` rows)
		 * where the live tail invocation begins inside a time-proximate lumped
		 * cluster. Scopes `activeStartedAtMs` and `latestIntent` to the live tail
		 * while capturing prior invocations' unclamped worked seconds in
		 * `activeElapsedBaseS`.
		 */
		liveInvocationStartOffset?: number;
	},
): TurnSummaryFacts {
	const tailOffset =
		typeof options.liveInvocationStartOffset === "number" &&
		options.liveInvocationStartOffset > 0 &&
		options.liveInvocationStartOffset < rows.length
			? options.liveInvocationStartOffset
			: 0;
	let spanFirstTs: number | null = null;
	let spanLastTs: number | null = null;
	for (const row of rows) {
		const startMs = recordStartMs(row.record);
		if (startMs > 0) {
			spanFirstTs =
				spanFirstTs === null ? startMs : Math.min(spanFirstTs, startMs);
		}
		const endMs = recordEndMs(row.record);
		if (endMs > 0) {
			spanLastTs = spanLastTs === null ? endMs : Math.max(spanLastTs, endMs);
		}
	}
	/*
	 * THE QUIET CALL IS NOT WORK (design §5(e)): it closes the turn, it is not an
	 * action inside it, so it is subtracted from both the count and the worked
	 * sum - the same exclusion core's `without_ask_gate_divert` makes for a divert
	 * (`harness/rows.py`), and the reason `[peer][tool][no_reply]` states `1
	 * action` and not two. Filtering the rows ONCE keeps the sum a single spelling
	 * of `workedSeconds` while preserving each row's raw index so `tailOffset`
	 * never shifts when `no_reply` rows are removed.
	 */
	const indexedWorkRows: { row: Row; rawIndex: number }[] = [];
	for (let rawIndex = 0; rawIndex < rows.length; rawIndex += 1) {
		const row = rows[rawIndex];
		if (row.record.kind === "tool" && isQuietTurnCall(row.record)) continue;
		indexedWorkRows.push({ row, rawIndex });
	}
	const workRows = indexedWorkRows.map((entry) => entry.row);
	const priorWorkRows =
		tailOffset > 0
			? indexedWorkRows
					.filter((entry) => entry.rawIndex < tailOffset)
					.map((entry) => entry.row)
			: [];
	const summary: FoldSummaryAction[] | null =
		options.purpose === "measure" ? null : [];
	let actionCount = 0;
	const rawIntents: (string | null | undefined)[] = [];
	const tailIntents: (string | null | undefined)[] = [];
	let latestRunning: Extract<TranscriptRecord, { kind: "tool" }> | null = null;
	let latestComposing: Extract<TranscriptRecord, { kind: "tool" }> | null =
		null;
	let latestQueued: Extract<TranscriptRecord, { kind: "tool" }> | null = null;
	let lastBrowsingTarget: BrowsingTargetFacts | null = null;
	let lastBrowsingToolOrdinal: number | null = null;
	let lastWebTarget: WebFaviconTargetFacts | null = null;
	let lastNonEmptyWebUrls: string[] = [];
	let lastWebToolOrdinal: number | null = null;
	let lastWebActivityAtMs: number | null = null;
	let toolRowOrdinal = 0;
	let inFlightComposingCount = 0;
	let extraActionCount = 0;
	let failed = 0;
	let firstFailedId: string | null = null;
	let collapsedWorkedSum = 0;
	let hasCollapsedWorked = false;
	let priorCollapsedWorkedSum = 0;
	let hasPriorCollapsedWorked = false;
	let collapsedPartial = false;
	let earliestToolStart: number | null = null;
	let earliestRowTs: number | null = null;
	let tailEarliestToolStart: number | null = null;
	let tailEarliestRowTs: number | null = null;
	for (const { row, rawIndex } of indexedWorkRows) {
		const inTail = tailOffset === 0 || rawIndex >= tailOffset;
		if (
			typeof row.record.ts === "number" &&
			Number.isFinite(row.record.ts) &&
			row.record.ts > 0
		) {
			earliestRowTs =
				earliestRowTs === null
					? row.record.ts
					: Math.min(earliestRowTs, row.record.ts);
			if (inTail) {
				tailEarliestRowTs =
					tailEarliestRowTs === null
						? row.record.ts
						: Math.min(tailEarliestRowTs, row.record.ts);
			}
		}
		if (row.record.kind === "collapsed_segment") {
			const hideCross = options.hideCrossSession === true;
			const segFacts = collectCollapsedActions(row.record, hideCross, summary);
			// An opaque collapsed span cannot say which of its actions was a browser
			// call or which site it drove, so it ends any open anchor and counts its
			// actions against the recency window.
			lastBrowsingTarget = null;
			lastBrowsingToolOrdinal = null;
			// Same boundary for web anchors: an opaque collapsed span cannot vouch
			// for which site (or when) a web call queried.
			lastWebTarget = null;
			lastNonEmptyWebUrls = [];
			lastWebToolOrdinal = null;
			lastWebActivityAtMs = null;
			toolRowOrdinal += Math.max(0, segFacts.actions);
			for (const intent of row.record.intents ?? []) {
				rawIntents.push(intent);
				if (inTail) tailIntents.push(intent);
			}
			actionCount += segFacts.bucketCount;
			if (segFacts.actions > segFacts.bucketCount) {
				extraActionCount += segFacts.actions - segFacts.bucketCount;
			}
			failed += row.record.failedCount;
			if (segFacts.partial) collapsedPartial = true;
			// Sum unclamped `workedSeconds` (after cross-session subtraction) across
			// segments before applying the run/merged-bar `>= 1` display threshold so
			// e.g. `0.4s + 2.7s` sums accurately to `3.1s` instead of dropping `0.4s`.
			const segWorked = collapsedWorkedSeconds(row.record, hideCross);
			if (segWorked !== null) {
				collapsedWorkedSum += segWorked;
				hasCollapsedWorked = true;
				if (!inTail) {
					priorCollapsedWorkedSum += segWorked;
					hasPriorCollapsedWorked = true;
				}
			}
			continue;
		}
		if (row.record.kind !== "tool") continue;
		toolRowOrdinal += 1;
		if (row.record.toolName.trim().toLowerCase() === "browser") {
			lastBrowsingTarget = browsingTargetFromArgs(row.record.args);
			lastBrowsingToolOrdinal = toolRowOrdinal;
		}
		if (isWebQueryToolName(row.record.toolName)) {
			const webRow = row.record;
			const activityMs = webActivityMsFromRecord(webRow);
			if (activityMs !== null) {
				lastWebActivityAtMs =
					lastWebActivityAtMs === null
						? activityMs
						: Math.max(lastWebActivityAtMs, activityMs);
			}
			let urls = webTargetUrlsFromArgs(webRow.toolName, webRow.args);
			if (
				urls.length === 0 &&
				webRow.toolName.trim().toLowerCase() === "web_search" &&
				webRow.phase === "done" &&
				!webRow.isError
			) {
				urls = webTargetUrlsFromSearchOutput(webRow.output);
			}
			// A URL-less web row (free-text web_search without site:) must not
			// erase a non-empty anchor from a parallel or prior web call, while
			// webActivityAtMs above still refreshes on every web row.
			if (urls.length > 0) lastNonEmptyWebUrls = urls;
			lastWebTarget = {
				webTargetUrls: lastNonEmptyWebUrls,
				webActivityAtMs: activityMs ?? lastWebActivityAtMs,
			};
			lastWebToolOrdinal = toolRowOrdinal;
		}
		/*
		 * Compute ONE earliest tool start across every non-quiet tool row via
		 * `Math.min` so Tool #2's live `startedAt` never shadows Tool #1's
		 * finished start (the reducer clears `startedAt: null` on
		 * `tool_execution_end`, and durable history rows carry `startedAt: null,
		 * endedAt: null`). Per tool, prefer explicit `startedAt`, else derived
		 * `endedAt - durationS`, else durable `ts - durationS`, else `ts`.
		 */
		const derivedToolStart = recordStartMs(row.record);
		const toolStart = derivedToolStart > 0 ? derivedToolStart : null;
		if (toolStart !== null) {
			earliestToolStart =
				earliestToolStart === null
					? toolStart
					: Math.min(earliestToolStart, toolStart);
			if (inTail) {
				tailEarliestToolStart =
					tailEarliestToolStart === null
						? toolStart
						: Math.min(tailEarliestToolStart, toolStart);
			}
		}
		rawIntents.push(row.record.intent);
		if (inTail) tailIntents.push(row.record.intent);
		if (row.record.phase === "running") {
			latestRunning = row.record;
		} else if (row.record.phase === "composing") {
			latestComposing = row.record;
			inFlightComposingCount += 1;
		} else if (row.record.phase === "queued") {
			latestQueued = row.record;
		}
		const failedHere = isFailedCall(row.record);
		/*
		 * The op rides along because the count line splits some families by it
		 * (`bridge` posts vs actions, `jobs cancel`, `todo view`): without it the
		 * turn bar counted every Team Bridge post as a `team action` while the
		 * fold group beside it said `team messages` - the two surfaces naming one
		 * run two ways (found by the condense parity fixture's `Bp` cases).
		 */
		actionCount += 1;
		summary?.push({
			name: ledgerName(row.record),
			failed: failedHere,
			op: toolOp(row.record.args),
		});
		if (failedHere) {
			failed += 1;
			firstFailedId ??= row.record.id;
		}
	}
	const rawWorked = workedSeconds(workRows);
	const worked =
		rawWorked !== null && hasCollapsedWorked
			? rawWorked + collapsedWorkedSum
			: rawWorked !== null
				? rawWorked
				: hasCollapsedWorked
					? collapsedWorkedSum
					: null;
	const priorRawWorked = tailOffset > 0 ? workedSeconds(priorWorkRows) : null;
	const priorWorked =
		tailOffset > 0
			? priorRawWorked !== null && hasPriorCollapsedWorked
				? priorRawWorked + priorCollapsedWorkedSum
				: priorRawWorked !== null
					? priorRawWorked
					: hasPriorCollapsedWorked
						? priorCollapsedWorkedSum
						: null
			: null;
	const activeElapsedBaseS =
		tailOffset > 0 &&
		options.headLoaded &&
		!collapsedPartial &&
		priorWorked !== null &&
		priorWorked > 0
			? priorWorked
			: undefined;
	const totalActions = actionCount + extraActionCount;
	const summarySpec = summary?.length ? foldSummarySpec(summary) : null;
	const proseSummary =
		summarySpec?.prose &&
		extraActionCount === 0 &&
		summarySpec.units.length === 1
			? summarySpec.units[0]
			: null;
	const recentBrowsing: BrowsingTargetFacts | null =
		lastBrowsingTarget !== null &&
		lastBrowsingToolOrdinal !== null &&
		toolRowOrdinal - lastBrowsingToolOrdinal <
			BROWSING_ANCHOR_RECENT_TOOL_WINDOW
			? lastBrowsingTarget
			: null;
	const recentWebTarget: WebFaviconTargetFacts | null =
		lastWebTarget !== null &&
		lastWebToolOrdinal !== null &&
		toolRowOrdinal - lastWebToolOrdinal < BROWSING_ANCHOR_RECENT_TOOL_WINDOW
			? lastWebTarget
			: null;
	const chosenActive = latestRunning ?? latestComposing ?? latestQueued;
	const chosenActiveWebUrls =
		chosenActive !== null && isWebQueryToolName(chosenActive.toolName)
			? (() => {
					const ownUrls = webTargetUrlsFromArgs(
						chosenActive.toolName,
						chosenActive.args,
					);
					return ownUrls.length > 0 ? ownUrls : lastNonEmptyWebUrls;
				})()
			: [];
	const activeTool: ActiveToolFacts | null =
		chosenActive !== null && isInFlightToolPhase(chosenActive.phase)
			? {
					toolName: chosenActive.toolName,
					intent: chosenActive.intent ?? null,
					phase: chosenActive.phase,
					summary:
						chosenActive.phase === "running"
							? summaryFromArgs(chosenActive.toolName, chosenActive.args)
							: "",
					op: toolOp(chosenActive.args),
					...(chosenActive.toolName.trim().toLowerCase() === "browser"
						? browsingTargetFromArgs(chosenActive.args)
						: {}),
					...(isWebQueryToolName(chosenActive.toolName)
						? { webTargetUrls: chosenActiveWebUrls }
						: {}),
				}
			: null;
	return {
		/*
		 * Shown iff the span's calls reported at least a second - never a `0s`
		 * claim (§4.4) - AND the span's head is REAL: a head-cut span holds only the
		 * rows that happen to be loaded, so a sum over them is a fragment of the
		 * turn's work stated as if it were the turn's (the honesty half of the
		 * end-loaded rule, the same reason its count carries `+`).
		 */
		durationS:
			options.headLoaded && !collapsedPartial && worked !== null && worked >= 1
				? worked
				: null,
		actions: totalActions,
		/*
		 * The count is a MINIMUM for exactly the reason the duration is absent: the
		 * rows above the loaded span are unknown, so `totalActions` is what has
		 * been LOADED of this turn. The bar says so (`N+ actions`).
		 */
		partial: options.partial || collapsedPartial,
		failed,
		firstFailedId,
		title: summarySpec?.units.join(foldUnitSeparator()) ?? null,
		countUnits: summarySpec?.countUnits ?? [],
		intents: dedupeIntents(rawIntents),
		latestIntent:
			tailOffset > 0
				? latestToolIntent(tailIntents)
				: latestToolIntent(rawIntents),
		activeTool,
		recentBrowsing,
		recentWebTarget,
		webActivityAtMs: lastWebActivityAtMs,
		inFlightComposingCount,
		proseSummary,
		receiptSender:
			totalActions === 0 && (options.group ?? null) === null
				? singleReceiptSenderOf(workRows)
				: null,
		activeStartedAtMs: (() => {
			if (!options.headLoaded) return null;
			const rawActiveStart =
				tailOffset > 0
					? (tailEarliestToolStart ?? tailEarliestRowTs)
					: (earliestToolStart ?? earliestRowTs);
			const floor =
				typeof options.activeTurnStartedAtMs === "number" &&
				Number.isFinite(options.activeTurnStartedAtMs) &&
				options.activeTurnStartedAtMs > 0
					? options.activeTurnStartedAtMs
					: null;
			if (rawActiveStart === null) {
				// Never fall back to a prior lumped wake's timestamp when the live
				// tail has not stamped its first row yet.
				return tailOffset > 0 ? floor : null;
			}
			return floor !== null && rawActiveStart < floor - INVOCATION_FLOOR_SKEW_MS
				? floor
				: rawActiveStart;
		})(),
		...(activeElapsedBaseS !== undefined ? { activeElapsedBaseS } : {}),
		firstTs: options.headLoaded ? spanFirstTs : null,
		// Keep the known tail timestamp even when the start is missing; the
		// `partial` flag keeps tooltips from claiming a complete time window.
		lastTs: spanLastTs,
		group: options.group ?? null,
	};
}

/**
 * The index (in the run's record list) of the last row the reader has seen
 * SETTLE - everything up to and including it is finished work - or -1 when the
 * run has none (a first turn that has not answered yet: all of it is in flight).
 *
 * THREE KINDS OF ROW SETTLE, and the largest index wins:
 *
 * - a CLOSE of a cycle (`cyclesOf`: an assistant row with no step after it before
 *   the next trigger), except one the provider declared `stopReason: "toolUse"`.
 *   That is the lead-in frame: its prose settles a moment BEFORE its own tool row
 *   paints, and for that moment it is the run's last row, which `cyclesOf` reads
 *   as a close. Treating it as one would condense the cycle's work, then
 *   un-condense it the instant the call arrives - the flip this function exists
 *   to prevent. Absent or any other declaration counts as settled (the
 *   unknown-is-absent rule the segments module states for
 *   `reportsCompletedThought`);
 * - a TERMINAL marker (`isTerminalMarker`: `Stopped with an error`, `Interrupted`,
 *   the `closed` / `retired` receipts, a session incident). A turn that ended in
 *   one has no assistant close at all, so reading only closes left it "all in
 *   flight" the moment a wake or peer message re-opened the run - the operator's
 *   complaint, in the shape of an interrupted or failed turn. It is the segments
 *   module's own boundary vocabulary, not a second list;
 * - an assistant row the provider declared FINISHED (`reportsCompletedThought`).
 *   `partitionRun` already keeps such a row on screen as a settled thing (V4), and
 *   it is not always a close: the todo guardrail re-enters the loop after a
 *   `stop` yield, so `[U T T A(stop) T]` has tool work after it and no new trigger,
 *   which `cyclesOf` reads as narration. Without this clause the idle plan
 *   (`U T T A`) condensed the first span and the live plan (`U T T A T`) drew it
 *   in place again - the same flip, with no wake in it;
 * - a QUIET close (a settled `no_reply`; design §5). It arrives through the cycle
 *   loop above like any other close - its row is not an assistant, so the
 *   `toolUse` skip does not apply - and that is the whole mechanism: the tail
 *   settles (`liveFrom` moves past the quiet row) and the working line retires,
 *   with nothing claiming an answer was handed over.
 */
function settledCloseOf(
	records: readonly TranscriptRecord[],
	cycles: readonly TurnCycle[],
	incidentsSettle = true,
): number {
	let settled = -1;
	for (let i = cycles.length - 1; i >= 0; i -= 1) {
		const close = records[cycles[i].closeIndex];
		if (close.kind === "assistant" && close.stopReason === "toolUse") continue;
		settled = cycles[i].closeIndex;
		break;
	}
	for (let i = records.length - 1; i > settled; i -= 1) {
		const record = records[i];
		if (
			(incidentsSettle
				? isTerminalMarker(record)
				: isCompletionMarker(record)) ||
			(paintsSomething(record) && reportsCompletedThought(record))
		) {
			return i;
		}
	}
	return settled;
}

/**
 * The notes a stopped or quietly closed turn ended on. A run can hold several
 * turns once a wake or a job result reopens it, and `prominentProse` marks only
 * the run's last words, so each earlier ending keeps its own here.
 */
function lastWordsBeforeEndings(
	records: readonly TranscriptRecord[],
): ReadonlySet<number> {
	const kept = new Set<number>();
	let lastProse: number | null = null;
	records.forEach((record, index) => {
		if (hasVisibleProse(record)) {
			lastProse = index;
		} else if (
			isTerminalMarker(record) ||
			isQuietTurnClose(record) ||
			(record.kind === "collapsed_segment" && record.closesQuietly)
		) {
			if (lastProse !== null) kept.add(lastProse);
			lastProse = null;
		}
	});
	return kept;
}

/**
 * Does this run's OWN data say it is still being written?
 *
 * WHY THIS EXISTS BESIDE THE SETTLE LATCH (operator report, 2026-10-21). The
 * latch was built on "the rows cannot state whether a turn will resume", which
 * is true of exactly one window: the INTER-CYCLE gap, where a finished call and
 * a dead run are the same rows. It is false for the rest of a live turn, and
 * reading the pane's `live` flag alone there is what made a one-frame flicker
 * out of every liveness dip:
 *
 * - an assistant row still `streaming` cannot be a finished turn's last word;
 * - a tool row whose `phase` is not `done` has not reported its outcome, so the
 *   turn that called it is still open.
 *
 * Both are facts about the run's own records, so anchoring on them is
 * idempotent under `live`: the plan can only change when the rows change, which
 * is the requirement this whole tier exists to hold. A dip (a tool-segment
 * boundary) and a blank (the reconnect arm sets `frontend: null`, which drops
 * `working` and even the latch's store key) both stop mattering here.
 *
 * WHEN IT RELEASES. The moment the last row stops claiming to be live: the
 * streaming flag clears and the pending tool reports `done`. That is the pass
 * on which a completed turn condenses - a real change in the data under the
 * rows, not a sample of a flag.
 *
 * WHAT IT DELIBERATELY DOES NOT COVER. A run whose rows are all settled and
 * whose turn has not resumed yet (the inter-cycle gap). Nothing in the rows can
 * separate that from a run that has genuinely finished, so the pane's latch
 * (`watchedRunId`) still owns it - see `collapsePlan`'s option.
 *
 * THE RELEASE IS THE ROW, AND THERE IS NO TIMEOUT (agent review round 1, F1).
 * The normal operator is `agent_end`, which settles every streaming row and
 * every non-`done` call (`transcript-reducer.ts`'s sweep), and a durable page
 * always carries settled rows. The residue is a LOST TERMINAL FRAME - a process
 * killed mid-turn with no `agent_end` and no `session_incident` - where the row
 * keeps claiming to be live and this run therefore never condenses. That
 * direction is chosen: a stale card that still says it is running is a wrong
 * row the reader can see and act on, while folding rows on a wall clock would
 * hide work under a bar the moment a slow call outlived the guess. The escape
 * already exists in the data - any terminal marker (an error-level `custom`, a
 * completion notice) condenses the run again - and a re-read of the session
 * replaces the stale rows outright.
 */
function runStatesItsOwnLiveness(
	records: readonly TranscriptRecord[],
): boolean {
	for (const record of records) {
		if (record.kind === "assistant" && record.streaming === true) return true;
		if (
			record.kind === "tool" &&
			(record.phase === "running" ||
				record.phase === "composing" ||
				record.phase === "queued")
		) {
			return true;
		}
	}
	return false;
}

/**
 * The fact for this run, found by its STABLE identity rather than by the run's
 * live key (agent review round 1, F3).
 *
 * WHY `runFacts.get(run.key)` IS NOT ENOUGH. `TurnRun.key` is derived from the
 * rows in hand, and a run keeps GROWING after it has answered: a wake, a job
 * result or a peer follow-up is not a user row, so it continues the run, and
 * the client re-keys the run to whatever its last row (or last answer) now is.
 * The fact was read once, from the page the frame carried, and is keyed by the
 * run's identity AT THAT MOMENT - so a direct lookup misses exactly the runs
 * that are most likely to be head-cut in the first place (a huge tail run that
 * is still being woken) and the bar drops back to a fragment, arming the walk
 * after the paint. On the base, where there were no facts to lose, the open's
 * own walk had already completed that bar.
 *
 * SO THE RUN'S ROWS ARE ASKED INSTEAD: every id the map answers to (`run_key`,
 * `closing_answer_id`, `opening_user_id` - `open-frame.ts` indexes all three) is
 * a row of THIS run, and row ids are unique, so a hit is the run's own fact
 * however the run has been re-keyed since. The direct lookup stays first because
 * it is the common case and costs nothing.
 */
function factForRun(
	rows: readonly Row[],
	run: TurnRun,
	facts?: RunFactLookup,
): RunFact | null {
	if (!facts || facts.size === 0) return null;
	const direct = facts.get(run.key);
	if (direct !== undefined) return direct;
	for (let i = run.openingIndex; i <= run.endIndex; i += 1) {
		const hit = facts.get(rows[i]?.record.id ?? "");
		if (hit !== undefined) return hit;
	}
	return null;
}

/** A run's own totals, as `factTotalsFor` states them for one reader. */
type FactTotals = {
	actions: number;
	workedSeconds: number | null;
	failed: number;
	complete: boolean;
};

/**
 * The run's totals AS THE WIRE PUBLISHED THEM, or null when the fact cannot be
 * applied to this reader's rows at all.
 *
 * ONE CORRECTION, and it is the difference between the server's population and
 * the client's:
 *
 * - THE HIDDEN CROSS-SESSION WORK IS SUBTRACTED (agent review round 1, F2).
 *   With `hide_cross_session` on, the plan runs over
 *   `visibleRecords(records, true)`, which drops the `send` tool rows and the
 *   peer receipts; the server's `action_count` counts them. Subtracting the
 *   filtered siblings from the unfiltered total put them back into the bar
 *   (measured: `3 actions` where the visible span holds `2`).
 *
 * AND NOTHING IS ADDED, which is what round 2's B1 is about. An earlier revision
 * added every row after `fact.closingAnswerId` on the premise that the server's
 * run ends at its elected answer. IT DOES NOT: the core keeps accumulating every
 * tool row it touches while a run is open - a wake, a job result or a peer
 * follow-up continues the run (`transcript_index.py::_track_run`'s non-user arm
 * never consults `_run_closed()`, which is the very reason a run re-keys at all,
 * F3) - and `_emit_runs` publishes `action_count` untrimmed. #2102's own F4 note
 * measures it: a woken run reports `settled: true, actions: 1` and later
 * `actions: 3` under the SAME key. So `closing_answer_id` names where the run's
 * ANSWER was elected, not where its counting stopped, and the wire's figures are
 * already the run's totals as published. Adding the tail again painted
 * `36 actions / 66 s` for a run whose own figure was `33 / 63 s`, with
 * `partial: false` claiming exactness and the walk retired: the wrong number was
 * FINAL, which is the one outcome this whole lane exists to prevent.
 *
 * A ROW THAT ARRIVED AFTER THE PAGE WAS PUBLISHED is therefore the only case
 * where the wire can be SHORT, and it cannot be told from the rows the fact did
 * count by any clock this client may compare (the F7 lesson: a live row's
 * instant is a receipt stamp, not the journal's). It is caught where it is
 * visible instead - if a bar's own hidden tool rows outnumber the figure it
 * states, the figure is a floor and keeps the `+` (see the floor check in
 * `planRun`).
 *
 * AND WHEN IT CANNOT SPLIT THE HIDDEN WORK IT REFUSES, rather than guessing:
 * with the setting on and no `crossSessionActions` from the backend, the fact's
 * count may include rows this reader never sees, so there is no honest figure to
 * state - the loaded fold stands, the bar keeps its `+`, and the walk stays
 * armed to complete it (`alignWalkRunKeyConfirmed` reads the same refusal). The
 * duration follows the same rule one step further: it is kept when the hidden
 * rows are provably absent (`crossSessionActions === 0`) or when the backend
 * states their seconds, and dropped otherwise, because a `Took` that includes
 * work the bar does not show is the same class of lie as a count that does.
 */
/**
 * The run's tool rows the fact cannot have counted, or `null` when that cannot be
 * established (agent review round 3, B2).
 *
 * THREE ANSWERS, and the difference matters:
 * - no page identity was SUPPLIED (an old rig, a model test, a pane with no facts)
 *   -> `[]`: there is no page to compare against, and today's behaviour stands;
 * - an identity was supplied but CANNOT be used (the page named no newest entry, or
 *   none of its rows are among the ones in hand) -> `null`: the caller refuses the
 *   fact rather than trusting a figure it cannot check;
 * - an identity in hand -> the rows below.
 *
 * THE TEST IS IDENTITY, AND THE IDENTITY IS ROW KEYS, NOT ENTRY IDS (agent review
 * round 4, B3). The page's carried set is mapped through `entryRecordKey` before it
 * reaches this function, because the page's raw entry ids do not match the client's
 * rows for the two classes that matter - a tool entry keys `tool:<tool_call_id>`,
 * and a `completion_attention` entry keys its anchor - so an id-set matched no tool
 * row at all and a SERVED page's own tool rows were added as if they had arrived
 * after it (`12 / 33 s` stated where the wire published `9 / 24 s`).
 *
 * With that mapping the page is a contiguous tail window, so its LAST carried row
 * still in hand is the watermark: a tool row of this run that sits after it and is
 * not one of the page's own keys arrived after the page was published. The rows a
 * wake added BEFORE the read stay out of the sum (the round-2 double count), and a
 * row this build cannot attribute refuses the fact (see the loop).
 */
function factAppendedRows(
	rows: Row[],
	run: TurnRun,
	factPage: FactPageIdentity | null | undefined,
): Row[] | null {
	if (factPage === undefined) return [];
	if (factPage === null) return null;
	let watermark = -1;
	for (let i = 0; i < rows.length; i += 1) {
		if (factPage.ids.has(rows[i].record.id)) watermark = i;
	}
	if (watermark < 0) return null;
	const appended: Row[] = [];
	for (
		let i = Math.max(watermark + 1, run.openingIndex);
		i <= run.endIndex && i < rows.length;
		i += 1
	) {
		const row = rows[i];
		if (row.record.kind !== "tool") continue;
		if (factPage.ids.has(row.record.id)) continue;
		/*
		 * A ROW THIS BUILD CANNOT ATTRIBUTE TO A CALL refuses the fact rather than
		 * being corrected by it: a tool row with no call key, or one the renderer knows
		 * was never sent (`neverSent`/`notRunReason`), is not a row the wire's
		 * `action_count` counted either, so adding it would state a figure no read can
		 * confirm.
		 *
		 * ABSENT IS NULL HERE (agent review round 5, n1): the sibling readers of these two
		 * fields (`buildRows`, the trace fold) answer the same question with `?? null`, and
		 * a `!== null` on the raw value would read a record that simply omits the key as
		 * "not run" - refusing a fact the refuser was never about.
		 */
		if (!row.record.id.startsWith("tool:")) return null;
		if (row.record.neverSent === true) return null;
		if ((row.record.notRunReason ?? null) !== null) return null;
		appended.push(row);
	}
	return appended;
}

function factTotalsFor(
	fact: RunFact | null,
	hideCrossSession: boolean,
): FactTotals | null {
	if (fact === null) return null;
	let actions = fact.actions;
	let worked = fact.workedSeconds;
	if (hideCrossSession) {
		const hidden = fact.crossSessionActions;
		if (hidden === null) return null;
		actions = Math.max(0, actions - hidden);
		if (worked !== null) {
			const hiddenWorked = fact.crossSessionWorkedSeconds;
			if (hiddenWorked !== null) worked = Math.max(0, worked - hiddenWorked);
			else if (hidden > 0) worked = null;
		}
	}
	return {
		actions,
		workedSeconds: worked,
		failed: fact.failed,
		complete: fact.complete,
	};
}

type SplitSpanItem = {
	span: SegmentSpan;
	/** Settled prior-invocation prefix split ahead of a newer invocation. */
	isSplitPrefix: boolean;
	/** Newer invocation tail split after a settled prior-invocation prefix. */
	isSplitTail: boolean;
	/**
	 * Record index (inside `records`) where the last invocation slice begins when
	 * 2+ time-proximate invocations were lumped into this span. Used when active
	 * so `factsOf` computes `activeElapsedBaseS` from prior slices and scopes
	 * `activeStartedAtMs` + `latestIntent` to the live tail.
	 */
	liveInvocationFrom?: number;
	/** Whether the enclosing unsplit span sat at the appendable tail of the newest run. */
	outerAppendable: boolean;
	/** Whether a visible/subsequent record follows the enclosing unsplit span. */
	outerHasNextRow: boolean;
};

function anchorIdOf(record: TranscriptRecord): string {
	return record.kind === "collapsed_segment" ? record.firstId : record.id;
}

function isQuietBoundaryRecord(record: TranscriptRecord): boolean {
	return (
		isQuietTurnClose(record) ||
		(record.kind === "collapsed_segment" && record.closesQuietly === true)
	);
}

function isRowInFlight(record: TranscriptRecord): boolean {
	if (record.kind === "tool") return isInFlightToolPhase(record.phase);
	if (record.kind === "assistant") return record.streaming === true;
	return false;
}

function isNonUserTrigger(record: TranscriptRecord): boolean {
	const trigger = triggerOf(record);
	return trigger !== null && trigger !== "user";
}

function recordStartMs(record: TranscriptRecord): number {
	if (record.kind === "tool") {
		if (
			typeof record.startedAt === "number" &&
			Number.isFinite(record.startedAt) &&
			record.startedAt > 0
		) {
			return record.startedAt;
		}
		if (
			typeof record.endedAt === "number" &&
			Number.isFinite(record.endedAt) &&
			record.endedAt > 0 &&
			typeof record.durationS === "number" &&
			Number.isFinite(record.durationS) &&
			record.durationS >= 0
		) {
			const derived = record.endedAt - Math.round(record.durationS * 1000);
			if (derived > 0) return derived;
		}
		if (
			typeof record.ts === "number" &&
			Number.isFinite(record.ts) &&
			record.ts > 0
		) {
			if (
				typeof record.durationS === "number" &&
				Number.isFinite(record.durationS) &&
				record.durationS >= 0
			) {
				const derived = record.ts - Math.round(record.durationS * 1000);
				if (derived > 0) return derived;
			}
			return record.ts;
		}
		return 0;
	}
	return typeof record.ts === "number" &&
		Number.isFinite(record.ts) &&
		record.ts > 0
		? record.ts
		: 0;
}

function recordEndMs(record: TranscriptRecord): number {
	if (record.kind === "tool") {
		if (
			typeof record.endedAt === "number" &&
			Number.isFinite(record.endedAt) &&
			record.endedAt > 0
		) {
			return record.endedAt;
		}
		return typeof record.ts === "number" &&
			Number.isFinite(record.ts) &&
			record.ts > 0
			? record.ts
			: 0;
	}
	if (record.kind === "collapsed_segment") {
		let end =
			typeof record.ts === "number" &&
			Number.isFinite(record.ts) &&
			record.ts > 0
				? record.ts
				: 0;
		if (
			typeof record.lastTs === "number" &&
			Number.isFinite(record.lastTs) &&
			record.lastTs > end
		) {
			end = record.lastTs;
		}
		if (
			typeof record.group?.lastTs === "number" &&
			Number.isFinite(record.group.lastTs) &&
			record.group.lastTs > end
		) {
			end = record.group.lastTs;
		}
		if (
			typeof record.stampTs === "number" &&
			Number.isFinite(record.stampTs) &&
			record.stampTs > end
		) {
			end = record.stampTs;
		}
		return end;
	}
	return typeof record.ts === "number" &&
		Number.isFinite(record.ts) &&
		record.ts > 0
		? record.ts
		: 0;
}

/**
 * Whether two consecutive invocation slices are close enough in wall-clock time
 * to lump into one bar. Fails closed when timestamps are missing, synthetic
 * `0`, or jump backward beyond `INVOCATION_FLOOR_SKEW_MS`, and caps cluster
 * span at `INVOCATION_LUMP_MAX_SPAN_MS` so sequential wakes cannot chain
 * indefinitely.
 */
function areInvocationsClose(
	prevEndMs: number,
	nextStartMs: number,
	clusterFirstStartMs: number,
): boolean {
	if (
		!Number.isFinite(prevEndMs) ||
		!Number.isFinite(nextStartMs) ||
		prevEndMs <= 0 ||
		nextStartMs <= 0
	) {
		return false;
	}
	if (nextStartMs < prevEndMs - INVOCATION_FLOOR_SKEW_MS) {
		return false;
	}
	if (
		Number.isFinite(clusterFirstStartMs) &&
		clusterFirstStartMs > 0 &&
		nextStartMs < clusterFirstStartMs - INVOCATION_FLOOR_SKEW_MS
	) {
		return false;
	}
	const idleGapMs = Math.max(0, nextStartMs - prevEndMs);
	const totalSpanMs =
		Number.isFinite(clusterFirstStartMs) && clusterFirstStartMs > 0
			? Math.max(0, nextStartMs - clusterFirstStartMs)
			: idleGapMs;
	return (
		idleGapMs <= INVOCATION_LUMP_GAP_MS &&
		totalSpanMs <= INVOCATION_LUMP_MAX_SPAN_MS
	);
}

function spanStartMs(
	records: readonly TranscriptRecord[],
	span: SegmentSpan,
): number {
	let earliest = 0;
	for (let i = span.from; i <= span.to; i += 1) {
		const ms = recordStartMs(records[i]);
		if (ms > 0 && (earliest === 0 || ms < earliest)) earliest = ms;
	}
	return earliest;
}

function spanEndMs(
	records: readonly TranscriptRecord[],
	span: SegmentSpan,
): number {
	let latest = 0;
	for (let i = span.from; i <= span.to; i += 1) {
		const ms = recordEndMs(records[i]);
		if (ms > latest) latest = ms;
	}
	return latest;
}

/**
 * Reconstruct a `QuietGroup` across a span containing one or more server-
 * projected `collapsed_segment` placeholders (and/or raw rows) when the
 * combined span holds `>= 2` triggers and zero internal `groupSplitterOf` rows.
 * Used for condensed-history parity in both `splitSpansForInvocations` and
 * `planRun` without touching `quietGroupOfSegment` / `quiet-groups.parity.json`.
 */
function mergedQuietGroupOf(
	records: readonly TranscriptRecord[],
	span: SegmentSpan,
	options: {
		headLoaded: boolean;
		open: boolean;
		hideCrossSession?: boolean;
	},
): QuietGroup | null {
	let triggerCount = 0;
	let family: QuietGroupFamily | null = null;
	let mixed = false;
	let firstTs: number | null = null;
	let lastTs: number | null = null;
	let actions = 0;
	let failed = 0;
	let replyRequested = 0;
	let steered = 0;
	const senderCounts = new Map<string, number>();
	const rowIds: string[] = [];

	const noteFamily = (fam: QuietGroupFamily | null) => {
		if (fam === null) return;
		if (family === null) family = fam;
		else if (family !== fam) mixed = true;
	};
	const noteTs = (start: number | null, end: number | null) => {
		if (start !== null && Number.isFinite(start) && start > 0) {
			firstTs = firstTs === null ? start : Math.min(firstTs, start);
		}
		if (end !== null && Number.isFinite(end) && end > 0) {
			lastTs = lastTs === null ? end : Math.max(lastTs, end);
		}
	};

	for (let i = span.from; i <= span.to; i += 1) {
		const rec = records[i];
		if (groupSplitterOf(rec)) return null;
		rowIds.push(anchorIdOf(rec));
		if (rec.kind === "collapsed_segment") {
			const segActions = options.hideCrossSession
				? Math.max(0, rec.actionCount - rec.crossSessionActionCount)
				: rec.actionCount;
			if (rec.group !== null) {
				triggerCount += rec.group.count;
				noteFamily(rec.group.family);
				const gStart = rec.group.firstTs ?? (rec.ts > 0 ? rec.ts : null);
				const gEnd =
					rec.group.lastTs ??
					(recordEndMs(rec) > 0 ? recordEndMs(rec) : gStart);
				noteTs(gStart, gEnd);
				actions += options.hideCrossSession ? segActions : rec.group.actions;
				failed += rec.group.failed;
				replyRequested += rec.group.replyRequested ?? 0;
				steered += rec.group.steered ?? 0;
				if (rec.group.family === "peer") {
					for (const sender of rec.group.senders) {
						senderCounts.set(
							sender.label,
							(senderCounts.get(sender.label) ?? 0) + sender.count,
						);
					}
				}
			} else {
				const segReceipts =
					rec.internal !== null && rec.internal.receipts > 0
						? rec.internal.receipts
						: collapsedSegmentHasInternalOrigin(rec) ||
								rec.labelKind?.kind === "wake" ||
								rec.labelKind?.kind === "peer" ||
								rec.labelKind?.kind === "job" ||
								rec.labelKind?.kind === "group"
							? 1
							: 0;
				if (segReceipts > 0) {
					triggerCount += segReceipts;
					const fam: QuietGroupFamily =
						rec.labelKind?.kind === "group"
							? rec.labelKind.family
							: rec.labelKind?.kind === "wake"
								? "wake"
								: rec.labelKind?.kind === "peer"
									? "peer"
									: rec.labelKind?.kind === "job"
										? "job"
										: "mixed";
					noteFamily(fam);
					const sStart = rec.internal?.firstTs ?? (rec.ts > 0 ? rec.ts : null);
					const sEnd = recordEndMs(rec) > 0 ? recordEndMs(rec) : sStart;
					noteTs(sStart, sEnd);
					if (fam === "peer" && rec.receiptSender) {
						senderCounts.set(
							rec.receiptSender,
							(senderCounts.get(rec.receiptSender) ?? 0) + 1,
						);
					}
				}
				actions += segActions;
				failed += rec.failedCount;
			}
			continue;
		}
		if (isQuietGroupTrigger(rec)) {
			triggerCount += 1;
			noteFamily(quietFamilyOf(triggerOf(rec) as TriggerKind));
			const ts = rec.ts > 0 ? rec.ts : null;
			noteTs(ts, ts);
			if (rec.kind === "peer") {
				const label = quietSenderOf(rec);
				senderCounts.set(label, (senderCounts.get(label) ?? 0) + 1);
			}
			if ("receipt" in rec && rec.receipt !== undefined) {
				if (rec.receipt.expectsReply === true) replyRequested += 1;
				if (rec.receipt.steer === true) steered += 1;
			}
		} else if (rec.kind === "tool" && !isQuietTurnCall(rec)) {
			actions += 1;
			if (isFailedCall(rec)) failed += 1;
		}
	}

	if (triggerCount < 2) return null;
	const resolvedFamily = family as QuietGroupFamily | null;
	const familyFinal: QuietGroupFamily = mixed
		? "mixed"
		: (resolvedFamily ?? "mixed");
	const senders: QuietGroupSender[] = [];
	if (familyFinal === "peer") {
		const entries = [...senderCounts.entries()].map(([label, count]) => ({
			label,
			count,
		}));
		const order = new Map(entries.map((entry, index) => [entry.label, index]));
		entries.sort(
			(a, b) =>
				b.count - a.count ||
				(order.get(a.label) ?? 0) - (order.get(b.label) ?? 0),
		);
		const top = entries.slice(0, 2);
		if (entries.length > 2) {
			let rest = 0;
			for (const entry of entries.slice(2)) rest += entry.count;
			// i18n: ignore cross-surface parity datum matching quietGroupOfSegment
			top.push({ label: `${entries.length - 2} more`, count: rest });
		}
		senders.push(...top);
	}
	return {
		key: `qg:${anchorIdOf(records[span.from])}`,
		family: familyFinal,
		count: triggerCount,
		firstTs: options.headLoaded ? firstTs : null,
		lastTs: options.headLoaded ? lastTs : null,
		senders,
		actions,
		failed,
		open: options.open,
		rowIds,
		...(replyRequested > 0 ? { replyRequested } : {}),
		...(steered > 0 ? { steered } : {}),
	};
}

function hasSubstantiveContent(
	records: readonly TranscriptRecord[],
	from: number,
	to: number,
): boolean {
	for (let i = from; i <= to; i += 1) {
		const rec = records[i];
		if (rec.kind === "tool" && !isQuietTurnCall(rec)) return true;
		if (isNonUserTrigger(rec)) return true;
		if (isInternalEpisodeOrigin(rec)) return true;
		if (rec.kind === "collapsed_segment") return true;
		if (rec.kind === "assistant" && paintsSomething(rec)) return true;
	}
	return false;
}

function isAdjacentTriggerTs(prevTs: number, anchorMs: number): boolean {
	return (
		anchorMs > 0 &&
		prevTs > 0 &&
		anchorMs - prevTs <= TRIGGER_ADJACENCY_WINDOW_MS &&
		prevTs <= anchorMs + INVOCATION_FLOOR_SKEW_MS
	);
}

/**
 * Step an `invocationStart` boundary on a work row (`tool`/`assistant`) back
 * across immediately adjacent non-user triggers (`wake`, `peer`, etc.), never
 * crossing `minIdx`, so a trigger that arrived shortly before `agent_start`
 * stays attached to its own bar even when LLM thinking exceeds 10s.
 */
function stepBackAcrossAdjacentTriggers(
	records: readonly TranscriptRecord[],
	boundary: number,
	minIdx: number,
	activeTurnStartedAtMs: number | null,
): number {
	if (
		boundary <= minIdx ||
		(records[boundary].kind !== "tool" &&
			records[boundary].kind !== "assistant")
	) {
		return boundary;
	}
	const workAnchorMs = records[boundary].ts;
	const turnAnchorMs = activeTurnStartedAtMs ?? 0;
	let next = boundary;
	while (next - 1 >= minIdx) {
		const prev = records[next - 1];
		if (
			isNonUserTrigger(prev) &&
			(isAdjacentTriggerTs(prev.ts, workAnchorMs) ||
				isAdjacentTriggerTs(prev.ts, turnAnchorMs))
		) {
			next -= 1;
		} else {
			break;
		}
	}
	return next;
}

/**
 * 3-stage invocation grouping and separation over `partitionRun` spans
 * (leaving `partitionRun`, `violationsOf`, and `quietGroupsOf` intact):
 *
 * - Stage 1: Extract atomic invocation slices from quiet boundaries,
 *   `invocationStart` markers, adjacent `collapsed_segment` boundaries, and
 *   (only when no structural cut exists) the legacy `activeTurnStartedAtMs`
 *   fallback, coalescing non-substantive slices so phantom `no_reply` bars
 *   never form.
 * - Stage 2: Lump consecutive slices that are close in wall-clock time
 *   (`idleGapMs <= INVOCATION_LUMP_GAP_MS` AND cluster span
 *   `<= INVOCATION_LUMP_MAX_SPAN_MS`) into one bar while recording the live
 *   tail slice start (`liveInvocationFrom`) so active clocks and intents stay
 *   honest.
 * - Stage 3: Across time-separated clusters (`> 5m` apart or `> 15m` cluster
 *   span), fold settled quiet stretches into one `QuietGroup` bar and split
 *   live, answered, terminated, or non-quiet tails cleanly behind their
 *   settled prefix (folding any `QuietGroup` prefix with pinned-boundary
 *   `openedAtSpanStart: true, closedAtSpanEnd: true` parity).
 */
function splitSpansForInvocations(
	records: readonly TranscriptRecord[],
	spans: readonly SegmentSpan[],
	context: {
		isNewestRun: boolean;
		live: boolean;
		anchored: boolean;
		liveFrom: number;
		activeTurn: boolean;
		activeTurnStartedAtMs: number | null;
		inlineBoundaryAfter?: ReadonlySet<string>;
	},
): SplitSpanItem[] {
	const result: SplitSpanItem[] = [];
	const validActiveTurnStart =
		context.activeTurnStartedAtMs !== null &&
		Number.isFinite(context.activeTurnStartedAtMs) &&
		context.activeTurnStartedAtMs > 0
			? context.activeTurnStartedAtMs
			: null;
	const spanHasInFlight = (span: SegmentSpan): boolean => {
		for (let i = span.from; i <= span.to; i += 1) {
			const rec = records[i];
			if (
				(rec.kind === "tool" &&
					isInFlightToolPhase(rec.phase) &&
					!isQuietTurnCall(rec)) ||
				(rec.kind === "assistant" && rec.streaming === true)
			) {
				return true;
			}
		}
		return false;
	};
	const spanFormsQuietGroup = (subSpan: SegmentSpan): boolean => {
		if (
			quietGroupOfSegment(records, subSpan, {
				openedAtSpanStart: true,
				closedAtSpanEnd: true,
			}) !== null
		) {
			return true;
		}
		for (let i = subSpan.from; i <= subSpan.to; i += 1) {
			if (records[i].kind === "collapsed_segment") {
				return (
					mergedQuietGroupOf(records, subSpan, {
						headLoaded: true,
						open: false,
					}) !== null
				);
			}
		}
		return false;
	};
	for (const span of spans) {
		const outerInlineEnd =
			context.inlineBoundaryAfter?.has(records[span.to].id) === true;
		const outerAppendable =
			!outerInlineEnd && span.to === records.length - 1 && context.isNewestRun;
		const outerHasNextRow = span.to + 1 < records.length;

		// Stage 1: collect structural cuts inside `(span.from .. span.to]`.
		const quietCuts: number[] = [];
		const cutSet = new Set<number>();
		for (let i = span.from; i <= span.to - 1; i += 1) {
			if (isQuietBoundaryRecord(records[i])) {
				const cut = i + 1;
				quietCuts.push(cut);
				cutSet.add(cut);
			}
		}
		for (let i = span.from + 1; i <= span.to; i += 1) {
			const curr = records[i];
			const prev = records[i - 1];
			if (
				curr.kind === "collapsed_segment" &&
				prev.kind === "collapsed_segment" &&
				(prev.closesQuietly === true ||
					curr.invocationStart === true ||
					collapsedSegmentHasInternalOrigin(curr))
			) {
				cutSet.add(i);
			}
		}
		const invIndices: number[] = [];
		for (let i = span.from + 1; i <= span.to; i += 1) {
			if (records[i].invocationStart === true) {
				invIndices.push(i);
			}
		}
		const lastInvIndex =
			invIndices.length > 0 ? invIndices[invIndices.length - 1] : -1;
		for (const invIdx of invIndices) {
			let prevQuietCutOrSpanFrom = span.from;
			for (let q = quietCuts.length - 1; q >= 0; q -= 1) {
				if (quietCuts[q] <= invIdx) {
					prevQuietCutOrSpanFrom = quietCuts[q];
					break;
				}
			}
			const stepped = stepBackAcrossAdjacentTriggers(
				records,
				invIdx,
				prevQuietCutOrSpanFrom,
				invIdx === lastInvIndex ? validActiveTurnStart : null,
			);
			if (stepped > span.from) {
				cutSet.add(stepped);
			}
		}

		// Legacy/old-core live fallback when no structural cut exists.
		if (
			cutSet.size === 0 &&
			context.isNewestRun &&
			context.anchored &&
			validActiveTurnStart !== null &&
			(span.to === records.length - 1 || spanHasInFlight(span))
		) {
			const floorMs = validActiveTurnStart - INVOCATION_FLOOR_SKEW_MS;
			let hasPrior = false;
			let hasLive = false;
			for (let i = span.from; i <= span.to; i += 1) {
				const rec = records[i];
				if (isRowInFlight(rec)) {
					hasLive = true;
				} else {
					const endMs = recordEndMs(rec);
					if (endMs > 0 && endMs < floorMs) hasPrior = true;
					if (rec.ts > 0 && rec.ts >= floorMs) hasLive = true;
				}
			}
			if (hasPrior && hasLive) {
				let candidate = -1;
				for (let b = span.from + 1; b <= span.to; b += 1) {
					let allLive = true;
					for (let k = b; k <= span.to; k += 1) {
						const rec = records[k];
						if (isRowInFlight(rec)) continue;
						if (rec.ts > 0 && rec.ts < floorMs) {
							allLive = false;
							break;
						}
					}
					if (allLive) {
						candidate = b;
						break;
					}
				}
				if (
					candidate > span.from &&
					(records[candidate].kind === "tool" ||
						records[candidate].kind === "assistant")
				) {
					while (candidate - 1 >= span.from) {
						const prev = records[candidate - 1];
						if (
							isNonUserTrigger(prev) &&
							prev.ts > 0 &&
							prev.ts >= floorMs - TRIGGER_ADJACENCY_WINDOW_MS
						) {
							candidate -= 1;
						} else {
							break;
						}
					}
				}
				if (candidate > span.from) cutSet.add(candidate);
			}
		}

		const sortedCuts = [...cutSet]
			.filter((b) => b > span.from && b <= span.to)
			.sort((a, b) => a - b);
		if (sortedCuts.length === 0) {
			result.push({
				span,
				isSplitPrefix: false,
				isSplitTail: false,
				outerAppendable,
				outerHasNextRow,
			});
			continue;
		}

		// Build raw slices and coalesce non-substantive slices forward (leading)
		// or backward (trailing/middle) to preserve R3.
		const rawSlices: SegmentSpan[] = [];
		let sliceFrom = span.from;
		for (const cut of sortedCuts) {
			rawSlices.push({ from: sliceFrom, to: cut - 1 });
			sliceFrom = cut;
		}
		rawSlices.push({ from: sliceFrom, to: span.to });

		const slices: SegmentSpan[] = [];
		let pendingLeadingFrom: number | null = null;
		for (const rawSlice of rawSlices) {
			if (!hasSubstantiveContent(records, rawSlice.from, rawSlice.to)) {
				if (slices.length > 0) {
					slices[slices.length - 1].to = rawSlice.to;
				} else if (pendingLeadingFrom === null) {
					pendingLeadingFrom = rawSlice.from;
				}
				continue;
			}
			const mergedFrom =
				pendingLeadingFrom !== null ? pendingLeadingFrom : rawSlice.from;
			pendingLeadingFrom = null;
			slices.push({ from: mergedFrom, to: rawSlice.to });
		}
		if (slices.length <= 1) {
			result.push({
				span,
				isSplitPrefix: false,
				isSplitTail: false,
				outerAppendable,
				outerHasNextRow,
			});
			continue;
		}

		// Shared tail-separation predicates used in Stage 2 (to avoid stealing the
		// final settled receipt out of an existing multi-cluster QuietGroup when a
		// new live/answered/terminated tail arrives within 5m) and Stage 3.
		const followedByVisibleAssistant =
			span.to + 1 < records.length &&
			records[span.to + 1].kind === "assistant" &&
			paintsSomething(records[span.to + 1]);
		const followedByTerminalMarker =
			span.to + 1 < records.length && isTerminalMarker(records[span.to + 1]);
		const tailClosesQuietly = isQuietBoundaryRecord(records[span.to]);
		const isTailSliceLive = (subSpan: SegmentSpan): boolean => {
			const inLiveRegion =
				context.anchored && span.to >= Math.max(context.liveFrom, subSpan.from);
			// Keep invocation separation active while parked on an Approval/Ask gate
			// (`live: true`, `activeBlocked: true`): `activeBlocked` suppresses
			// shimmer/clock presentation (`activeHere`), never invocation identity.
			return (
				context.isNewestRun &&
				inLiveRegion &&
				(spanHasInFlight(subSpan) ||
					((context.live || context.activeTurn) &&
						span.to === records.length - 1))
			);
		};
		const spanHasNonQuietToolWork = (subSpan: SegmentSpan): boolean => {
			for (let i = subSpan.from; i <= subSpan.to; i += 1) {
				const rec = records[i];
				if (
					(rec.kind === "tool" && !isQuietTurnCall(rec)) ||
					(rec.kind === "collapsed_segment" &&
						rec.sawWork &&
						!rec.closesQuietly)
				) {
					return true;
				}
			}
			return false;
		};

		// Stage 2: merge time-proximate slices left-to-right into clusters.
		const sliceStartMsFor = (
			slice: SegmentSpan,
			isLastSlice: boolean,
		): number => {
			const start = spanStartMs(records, slice);
			if (start > 0) return start;
			if (
				isLastSlice &&
				context.isNewestRun &&
				context.anchored &&
				validActiveTurnStart !== null &&
				(slice.to === records.length - 1 || spanHasInFlight(slice))
			) {
				return validActiveTurnStart;
			}
			return 0;
		};

		type InvocationCluster = {
			span: SegmentSpan;
			firstStartMs: number;
			lastSliceFrom: number;
		};
		const clusters: InvocationCluster[] = [];
		let current: InvocationCluster = {
			span: { from: slices[0].from, to: slices[0].to },
			firstStartMs: sliceStartMsFor(slices[0], false),
			lastSliceFrom: slices[0].from,
		};
		for (let k = 1; k < slices.length; k += 1) {
			const nextSlice = slices[k];
			const isLastSlice = k === slices.length - 1;
			const prevEndMs = spanEndMs(records, current.span);
			const nextStartMs = sliceStartMsFor(nextSlice, isLastSlice);
			const preserveSettledQuietPrefix =
				isLastSlice &&
				clusters.length >= 1 &&
				(isTailSliceLive(nextSlice) ||
					followedByVisibleAssistant ||
					followedByTerminalMarker ||
					(spanHasNonQuietToolWork(nextSlice) && !tailClosesQuietly)) &&
				spanFormsQuietGroup({ from: span.from, to: current.span.to });
			if (
				!preserveSettledQuietPrefix &&
				areInvocationsClose(prevEndMs, nextStartMs, current.firstStartMs)
			) {
				current.span.to = nextSlice.to;
				current.lastSliceFrom = nextSlice.from;
			} else {
				clusters.push(current);
				current = {
					span: { from: nextSlice.from, to: nextSlice.to },
					firstStartMs: nextStartMs,
					lastSliceFrom: nextSlice.from,
				};
			}
		}
		clusters.push(current);

		if (clusters.length === 1) {
			const only = clusters[0];
			result.push({
				span,
				isSplitPrefix: false,
				isSplitTail: false,
				...(only.lastSliceFrom > span.from
					? { liveInvocationFrom: only.lastSliceFrom }
					: {}),
				outerAppendable,
				outerHasNextRow,
			});
			continue;
		}

		// Stage 3: QuietGroup folding vs separation across time-separated clusters.
		const tail = clusters[clusters.length - 1];
		const tailSpan = tail.span;
		const tailIsLiveInvocation = isTailSliceLive(tailSpan);
		const tailHasNonQuietToolWork = spanHasNonQuietToolWork(tailSpan);

		// Stage 3a: settled quiet stretch.
		if (
			!tailIsLiveInvocation &&
			!followedByVisibleAssistant &&
			!followedByTerminalMarker &&
			(!tailHasNonQuietToolWork || tailClosesQuietly)
		) {
			if (spanFormsQuietGroup(span)) {
				result.push({
					span,
					isSplitPrefix: false,
					isSplitTail: false,
					outerAppendable,
					outerHasNextRow,
				});
			} else {
				for (let k = 0; k < clusters.length - 1; k += 1) {
					result.push({
						span: clusters[k].span,
						isSplitPrefix: true,
						isSplitTail: k > 0,
						outerAppendable,
						outerHasNextRow,
					});
				}
				result.push({
					span: tailSpan,
					isSplitPrefix: false,
					isSplitTail: true,
					...(tail.lastSliceFrom > tailSpan.from
						? { liveInvocationFrom: tail.lastSliceFrom }
						: {}),
					outerAppendable: false,
					outerHasNextRow,
				});
			}
			continue;
		}

		// Stage 3b: separated tail (live, answered, terminated, or non-quiet >5m
		// after prior work). Fold settled prefix when it forms a QuietGroup.
		const prefixCount = clusters.length - 1;
		const prefixSpan: SegmentSpan = {
			from: span.from,
			to: clusters[prefixCount - 1].span.to,
		};
		if (prefixCount === 1 || spanFormsQuietGroup(prefixSpan)) {
			result.push({
				span: prefixSpan,
				isSplitPrefix: true,
				isSplitTail: false,
				outerAppendable,
				outerHasNextRow,
			});
		} else {
			let idx = 0;
			while (idx < prefixCount) {
				let bestEnd = idx;
				for (let end = prefixCount - 1; end > idx; end -= 1) {
					if (
						spanFormsQuietGroup({
							from: clusters[idx].span.from,
							to: clusters[end].span.to,
						})
					) {
						bestEnd = end;
						break;
					}
				}
				result.push({
					span: {
						from: clusters[idx].span.from,
						to: clusters[bestEnd].span.to,
					},
					isSplitPrefix: true,
					isSplitTail: idx > 0,
					outerAppendable,
					outerHasNextRow,
				});
				idx = bestEnd + 1;
			}
		}
		result.push({
			span: tailSpan,
			isSplitPrefix: false,
			isSplitTail: true,
			...(tail.lastSliceFrom > tailSpan.from
				? { liveInvocationFrom: tail.lastSliceFrom }
				: {}),
			outerAppendable: false,
			outerHasNextRow,
		});
	}
	return result;
}

type ProgressFold = {
	shownRows: ReadonlySet<Row>;
	notes: ReadonlySet<Row>;
	members: ReadonlyMap<Row, SegmentPlan>;
	cutAfter: ReadonlySet<TranscriptRecord>;
};

function planRun(
	rows: Row[],
	run: TurnRun,
	purpose: PlanPurpose,
	live: boolean,
	focusHold: string | null,
	openRuns: ReadonlySet<string>,
	/*
	 * The reader's display mode, threaded straight through to `partitionRun` and
	 * nowhere else: this function owns the key rule, the live split and the stamp,
	 * none of which a mode may move, so it neither reads nor reinterprets the
	 * value. See `collapsePlan`'s option for why the plan keeps no rule of its own.
	 */
	mode?: TranscriptDisplayMode,
	/**
	 * The server's facts for the runs this page carries (`RunFact`), or nothing.
	 * Consulted for the HEAD-CUT span only, and only when the run the page names
	 * is one of these keys; see the block after the segments below for why a
	 * fully-loaded run is deliberately left to the rows it already has.
	 */
	runFacts?: RunFactLookup,
	/**
	 * Whether the reader hides cross-session rows, threaded to `factTotalsFor`
	 * and nowhere else: the plan's rows are already filtered by the caller, so the
	 * only thing this flag may move is the arithmetic on the SERVER's totals
	 * (agent review round 1, F2). Defaults to today's answer - visible - so a rig
	 * that predates the setting keeps its figures.
	 */
	hideCrossSession = false,
	/**
	 * The page the facts came with, by identity (agent review round 3, B2): tool
	 * rows that arrived after it was published are added to the fact, or make it
	 * refuse, so a wake on an open pane cannot leave a stale total stated as final.
	 * Omitted is every caller with no page identity to give, and keeps the fact
	 * exactly as it was.
	 */
	factPage: FactPageIdentity | null | undefined = undefined,
	/** See `collapsePlan`'s `olderRowsExist`. Default false = every old caller. */
	olderRowsExist = false,
	/**
	 * Whether this run is the one the pane has WATCHED live (the settle latch,
	 * see `collapsePlan`'s option). Threaded for the newest run only, the way
	 * `live` is: a watched run's settledness reading is kept in every pass, so a
	 * liveness dip or re-entry cannot move its hide set.
	 */
	watched = false,
	activeTurn = live,
	activeBlocked = false,
	canFoldLiveJobResult?: (
		record: Extract<TranscriptRecord, { kind: "custom" }>,
	) => boolean,
	inlineBoundaryAfter?: ReadonlySet<string>,
	activeTurnStartedAtMs: number | null = null,
	/**
	 * Off keeps the existing disclosure cut only when it separates different
	 * reader choices. On leaves the original partition and keys alone.
	 */
	progress?: ProgressFold,
): RunCollapsePlan {
	const shownRows = progress?.shownRows ?? null;
	const runRows = rows.slice(run.openingIndex, run.endIndex + 1);
	const records = runRows.map((row) => row.record);
	/*
	 * The span starts just after the opening USER row - or at the list's own
	 * beginning for a run whose head is cut off, where the first row is simply
	 * the oldest one loaded and nothing before it is knowable. A head-cut run
	 * CAN collapse (the end-loaded rule), which is exactly why the duration gate
	 * refuses to read `start` there: this position is the loaded span's edge, not
	 * the turn's own beginning.
	 */
	const from = run.opensWithUserRow ? 1 : 0;
	/*
	 * THE RUN'S FACT, CONSULTED BEFORE THE SPANS ARE BUILT, because the facts no
	 * longer only patch a span's NUMBERS (the block below the map): they also say
	 * whether the span at the loaded edge is a fragment at all. See
	 * `headLoadedIsTheRunsOwn` for the case that made this necessary, and
	 * `open-frame.ts` for why the lookup answers to three ids.
	 */
	const fact = factForRun(rows, run, runFacts);
	/*
	 * WHAT THE FACTS STATE FOR THIS RUN, as this reader counts rows - and null
	 * when they cannot be applied at all, which the head rule below and the walk's
	 * gate both read. See `factTotalsFor` for the two corrections and why a
	 * refusal is the honest answer rather than a guess.
	 */
	/*
	 * ROWS THAT ARRIVED AFTER THE PAGE WAS PUBLISHED ARE NOT IN THE WIRE'S FIGURE
	 * (agent review round 3, B2), and the client holds them the moment a wake, a job
	 * result or a peer receipt lands on an open pane: `factAppendedRows` finds them
	 * by identity, the block below adds exactly them - count and worked seconds
	 * together, and only when every one of them reports a duration, so the sum
	 * cannot silently understate - and REFUSES the fact when the question cannot be
	 * answered at all. The alternative was measured: `30 / 60 s` stated as final for
	 * a run whose own figure had already moved to `33 / 63 s`.
	 */
	const factAppended =
		fact === null ? null : factAppendedRows(rows, run, factPage);
	let factTotals =
		factAppended === null ? null : factTotalsFor(fact, hideCrossSession);
	if (factTotals !== null && factAppended !== null && factAppended.length > 0) {
		const measurable = factAppended.every(
			(row) => typeof workedSecondsOf(row) === "number",
		);
		const addWorked = measurable ? workedSeconds(factAppended) : null;
		if (
			!measurable ||
			(factTotals.workedSeconds !== null && addWorked === null)
		) {
			factTotals = null;
		} else {
			const limit = factTotals.workedSeconds;
			factTotals = {
				...factTotals,
				actions: factTotals.actions + factAppended.length,
				workedSeconds:
					limit === null || addWorked === null ? null : limit + addWorked,
			};
		}
	}
	/*
	 * WHETHER THE PLAN'S OPENING ROW IS THE RUN'S OWN HEAD, which is the only
	 * question a fragment's figures hang on.
	 *
	 * WITH NO USABLE FACT the client's own partition is the only opinion available
	 * and it is the one today's behaviour already rests on: `opensWithUserRow` true
	 * means the span opens at a user row (a whole head), false means the loaded
	 * list begins inside the run.
	 *
	 * WITH ONE the wire's `opening_user_id` outranks it, and that is the STEER case
	 * `docs/DESKTOP_API.md` names: a page may begin at a steer row, so the model
	 * sees a user row at the top and would otherwise call the span whole while
	 * every row above the steer - the run's actual head included - is off-page. The
	 * fact says where the run actually starts; a span whose opening row is anything
	 * else is a fragment, and takes the fact's figures below.
	 *
	 * `null` from the wire is NOT "unknown": it states that the run opens off a
	 * non-user row, so a user row at the top of the span is not its opener either.
	 * The direction is deliberate - the facts win every disagreement with the
	 * local partition, and where they are merely the same answer the subtraction
	 * below reproduces the loaded fold exactly.
	 */
	const headLoadedIsTheRunsOwn =
		factTotals === null
			? run.opensWithUserRow
			: run.opensWithUserRow &&
				fact?.openingUserId != null &&
				rows[run.openingIndex]?.record.id === fact.openingUserId;
	const internalContext = internalEpisodePins(records);
	// Lone opening receipt safety rule (R1-B2): when a run opens directly on an
	// internal-origin receipt (no user row, no older rows above the window, no
	// settled closing answer, and strictly < 2 receipts before the first
	// boundary), pin that opening receipt inline so a failed job verdict or
	// opening peer request stays visible while any following tools condense
	// cleanly beneath it.
	let openingReceiptPin: TranscriptRecord | null = null;
	if (
		!run.opensWithUserRow &&
		!olderRowsExist &&
		run.closingAnswerId === null &&
		run.quietCloseId === null &&
		records.length > 0 &&
		isInternalEpisodeOrigin(records[0])
	) {
		let openingReceipts = 0;
		for (let i = 0; i < records.length; i += 1) {
			const rec = records[i];
			if (
				staysVisibleWhileCollapsed(rec) ||
				internalEpisodeBoundary(rec) ||
				rec.kind === "user" ||
				rec.kind === "collapsed_segment" ||
				(rec.kind === "assistant" && rec.streaming !== true)
			) {
				break;
			}
			if (isInternalEpisodeOrigin(rec)) openingReceipts += 1;
		}
		if (openingReceipts < 2) {
			openingReceiptPin = records[0];
		}
	}
	const keptRecords = new Set(
		Array.from(shownRows ?? [])
			.filter(
				({ record }) => paintsSomething(record) && !isQuietTurnCall(record),
			)
			.map(({ record }) => record),
	);
	const foldsNote = (index: number) =>
		progress?.notes.has(runRows[index]) === true;
	const partition = partitionRun(records, {
		from,
		paints: paintsSomething,
		isStatement: isStatementRow,
		/*
		 * MATERIAL OWNERS ARE PINNED INSIDE A RECEIPT EPISODE ONLY
		 * (`internalEpisodeBoundary`), never for every run: an ordinary human turn
		 * still folds its pictures under its own bar with the strip, which is the
		 * base behaviour six ruled design/UX tests pin. Pinning them globally
		 * stopped those runs collapsing at all. The one exception is a detached
		 * media job (`ownsDetachedMediaJob`), its video result and an in-flight generation
		 * call before its `job_id` arrives: neither has a strip to fall back on.
		 */
		pinned: (record) =>
			keptRecords.has(record) ||
			staysVisibleWhileCollapsed(record) ||
			// The operator's words to a child never hide behind `Ran N commands` (M1).
			isOperatorInstructionRow(record) ||
			internalContext.pins.has(record) ||
			openingReceiptPin === record ||
			ownsDetachedMediaJob(record) ||
			ownsPlacesCard(record) ||
			(record.kind === "custom" && Boolean(record.video)) ||
			// Keep non-error `notify` rows inline so `<FlagLine>` stays mounted for
			// in-view auto-read even when surrounding tool calls condense.
			isPinnedNotifyCall(record) ||
			(record.kind === "tool" &&
				(isMusicGenTool(record.toolName) || isVideoGenTool(record.toolName)) &&
				record.phase !== "done"),
		mode,
		inlineBoundaryAfter,
		...(progress === undefined
			? {}
			: { foldsNote, disclosureBoundaryAfter: progress.cutAfter }),
	});
	// Reuse authoritative RESPONSE closes for old-core rows without a V4 stop
	// marker. Explicit toolUse/refusal/error endings are not a completed human
	// response; no new answer election or body interpretation is introduced.
	const responseCloses = new Set(
		partition.cycles
			.filter((cycle) => {
				const record = records[cycle.closeIndex];
				return (
					cycle.class === "response" &&
					record.kind === "assistant" &&
					!record.streaming &&
					(record.stopReason == null || reportsCompletedThought(record))
				);
			})
			.map((cycle) => records[cycle.closeIndex]),
	);
	const humanPendingBefore: boolean[] = [];
	let humanPending = false;
	for (const record of records) {
		humanPendingBefore.push(humanPending);
		if (
			record.kind === "user" ||
			(record.kind === "custom" &&
				(record.receipt?.expectsReply === true ||
					record.receipt?.steer === true))
		)
			humanPending = true;
		else if (
			responseCloses.has(record) ||
			reportsCompletedThought(record) ||
			isQuietTurnClose(record)
		)
			humanPending = false;
	}
	const answerAt = partition.answer?.closeIndex ?? null;
	const answerId = answerAt === null ? null : records[answerAt].id;
	/*
	 * The run's last settled quiet close, as an index (design §5): the completion
	 * anchor a bar can lean on where no answer exists, AND the closer position the
	 * completion mark reads. `-1` from the lookup means the id was not found in
	 * this run's own records, which cannot happen for an id `runsOf` minted over
	 * the same rows - the guard is here so a future caller cannot pass a stranger
	 * in and get an index of `-1` read as "a close before every row".
	 */
	const quietCloseAt = (() => {
		if (run.quietCloseId === null) return null;
		const at = records.findIndex(
			(record) =>
				record.id === run.quietCloseId ||
				(record.kind === "collapsed_segment" &&
					record.closesQuietly &&
					(record.quietCloseId === run.quietCloseId ||
						record.id === run.quietCloseId)),
		);
		return at === -1 ? null : at;
	})();

	const anchored =
		live || activeTurn || watched || runStatesItsOwnLiveness(records);
	const settledAt = anchored ? settledCloseOf(records, partition.cycles) : -1;
	const liveFrom = anchored ? settledAt + 1 : -1;
	const runTurnActive =
		run.endIndex === rows.length - 1 &&
		!activeBlocked &&
		(activeTurn || runStatesItsOwnLiveness(records));
	const segmentItems = splitSpansForInvocations(records, partition.segments, {
		isNewestRun: run.endIndex === rows.length - 1,
		live,
		anchored,
		liveFrom,
		activeTurn,
		activeTurnStartedAtMs,
		inlineBoundaryAfter,
	});

	/* The pre-answer span nearest the answer carries the turn's one stamp. */
	let nearest = -1;
	segmentItems.forEach(({ span }, i) => {
		if (answerAt === null || span.to < answerAt) nearest = i;
	});

	/*
	 * Exclude split prior-invocation prefixes from `preAnswerCount`: a settled
	 * prior wake hours before the answering wake is not a pinned split of the
	 * answering wake's own work, so the sole answering-invocation bar before
	 * `answerAt` keeps `stampTs` and withholds the contradictory combined
	 * multi-wake foot caption.
	 */
	const preAnswerCount = segmentItems.filter(
		({ span, isSplitPrefix }) =>
			!isSplitPrefix && (answerAt === null || span.to < answerAt),
	).length;
	/*
	 * Single-tier immediate condensing: every run with at least one hidden
	 * segment is eligible to condense, even on a head-cut run whose closing
	 * answer has been superseded by new live work. Head-cut duration honesty is
	 * still enforced per segment via `headLoaded` / `partial: !headLoaded`.
	 */
	const collapsible = segmentItems.length > 0;

	const partiallyExpandedRawIds = new Set<string>();
	const segments: SegmentPlan[] = segmentItems.map(
		(
			{
				span,
				isSplitPrefix,
				isSplitTail,
				liveInvocationFrom,
				outerAppendable,
				outerHasNextRow,
			},
			i,
		): SegmentPlan => {
			const segRows = runRows.slice(span.from, span.to + 1);
			const disclosureKeys = progress && [
				...new Set(
					segRows.flatMap((row) => {
						const member = progress.members.get(row);
						return member === undefined ? [] : [member.key];
					}),
				),
			];
			// A regrouped bar earns the retained render key only if its rows
			// exactly match the original activity, not on overlap or key equality.
			const original = progress?.members.get(segRows[0]);
			const retainedKey =
				original?.key.startsWith("qg:") &&
				original.rows.length === segRows.length &&
				segRows.every((row, index) => row === original.rows[index])
					? original.key
					: undefined;
			// A note-only bar has no On disclosure to borrow; name it separately
			// so opening it still cannot grant a different bar's expansion.
			if (disclosureKeys && disclosureKeys.length === 0) {
				disclosureKeys.push(`progress-note:${segRows[0].record.id}`);
			}
			const inlineEnd = inlineBoundaryAfter?.has(records[span.to].id);
			const inlineKey = inlineEnd
				? `seg:inline-after:${records[span.to].id}`
				: null;
			const placeholders = segRows
				.map((row) => row.record)
				.filter(
					(
						record,
					): record is Extract<
						TranscriptRecord,
						{ kind: "collapsed_segment" }
					> => record.kind === "collapsed_segment",
				);
			if (placeholders.length > 0) {
				const ownedRawIds = ownedPlaceholderRawIds(segRows, placeholders);
				for (const row of segRows) {
					if (
						row.record.kind !== "collapsed_segment" &&
						ownedRawIds.has(row.record.id)
					) {
						partiallyExpandedRawIds.add(row.record.id);
					}
				}
				const effectiveRows = segRows.filter(
					(row) =>
						row.record.kind === "collapsed_segment" ||
						!ownedRawIds.has(row.record.id),
				);
				const firstPlaceholder = placeholders[0];
				const lastPlaceholder = placeholders[placeholders.length - 1];
				const isSinglePlaceholderOnly =
					placeholders.length === 1 && effectiveRows.length === 1;
				const firstId = isSinglePlaceholderOnly
					? firstPlaceholder.firstId
					: anchorIdOf(segRows[0].record);
				const afterAnswerHere = isSinglePlaceholderOnly
					? firstPlaceholder.afterAnswer
					: answerAt !== null && span.from > answerAt;
				const appendableHere = isSplitPrefix
					? !isSplitTail && outerAppendable
					: span.to === runRows.length - 1 && run.endIndex === rows.length - 1;
				// Keep `SegmentPlan.key` invariant across collapsed -> partial -> full
				// hydration even when `by-response -> by-turn` or time-proximity
				// grouping merges 2+ `collapsed_segment`s into one `SegmentSpan`:
				// pre-answer spans anchor on the visible/next row's stable anchor id
				// (`firstId` for a following `collapsed_segment`, else `id`), while
				// after-answer and appendable tail spans anchor on `firstId`.
				const lastSegRecord = segRows[segRows.length - 1].record;
				const key =
					retainedKey ??
					inlineKey ??
					(isSinglePlaceholderOnly
						? firstPlaceholder.segmentKey
						: appendableHere
							? `qg:${firstId}`
							: afterAnswerHere
								? `seg:${firstId}`
								: isSplitPrefix &&
										(!outerHasNextRow || (isSplitTail && outerAppendable))
									? `seg:${firstId}`
									: runRows[span.to + 1]
										? `seg:${anchorIdOf(runRows[span.to + 1].record)}`
										: lastSegRecord.kind === "collapsed_segment"
											? lastSegRecord.segmentKey
											: `seg:${lastSegRecord.id}`);
				const headLoadedHere = !(span.from === from && !headLoadedIsTheRunsOwn);
				const mergedGroup = isSinglePlaceholderOnly
					? null
					: mergedQuietGroupOf(
							effectiveRows.map((row) => row.record),
							{ from: 0, to: effectiveRows.length - 1 },
							{
								headLoaded: headLoadedHere,
								open:
									!isSplitPrefix &&
									span.to === records.length - 1 &&
									run.endIndex === rows.length - 1,
								hideCrossSession,
							},
						);
				const labelKind: SegmentLabelKind | null = isSinglePlaceholderOnly
					? firstPlaceholder.labelKind
					: (placeholders.find((p) => p.labelKind?.kind === "steered")
							?.labelKind ??
						(mergedGroup !== null
							? { kind: "group", family: mergedGroup.family }
							: segRows[0].record.kind === "collapsed_segment"
								? segRows[0].record.labelKind
								: (segmentLabelKind(records, partition.cycles, span, null, {
										spanLocalOnly: isSplitTail,
									}) ?? firstPlaceholder.labelKind)));
				const label = labelWordOf(labelKind);
				const rawInternal: InternalEpisodeFacts | null = isSinglePlaceholderOnly
					? firstPlaceholder.internal
					: segRows[0].record.kind === "collapsed_segment" &&
							segRows[0].record.internal !== null
						? {
								receipts: effectiveRows.reduce((sum, row) => {
									if (row.record.kind === "collapsed_segment") {
										return (
											sum +
											(row.record.internal?.receipts ??
												row.record.group?.count ??
												(collapsedSegmentHasInternalOrigin(row.record) ? 1 : 0))
										);
									}
									return sum + (isInternalEpisodeOrigin(row.record) ? 1 : 0);
								}, 0),
								firstTs: segRows[0].record.internal.firstTs,
								live:
									lastSegRecord.kind === "collapsed_segment"
										? (lastPlaceholder.internal?.live ?? false)
										: !isSplitPrefix &&
											anchored &&
											span.to >= liveFrom &&
											span.to === records.length - 1 &&
											run.endIndex === rows.length - 1,
								unsettled:
									lastSegRecord.kind === "collapsed_segment"
										? (lastPlaceholder.internal?.unsettled ?? false)
										: !isSplitPrefix && anchored && span.to >= liveFrom,
							}
						: null;
				const internal: InternalEpisodeFacts | null =
					isSplitPrefix && rawInternal !== null
						? { ...rawInternal, live: false, unsettled: false }
						: rawInternal;
				const hasInFlightTool = segRows.some(
					(row) =>
						row.record.kind === "tool" &&
						isInFlightToolPhase(row.record.phase) &&
						!isQuietTurnCall(row.record),
				);
				const activeHere =
					!isSplitPrefix &&
					!activeBlocked &&
					((anchored &&
						span.to >= liveFrom &&
						run.endIndex === rows.length - 1 &&
						hasInFlightTool) ||
						(activeTurn &&
							span.to >= liveFrom &&
							span.to === runRows.length - 1 &&
							run.endIndex === rows.length - 1));
				const effectiveLiveOffset = (() => {
					if (
						!activeHere ||
						liveInvocationFrom === undefined ||
						liveInvocationFrom <= span.from
					) {
						return undefined;
					}
					const rawOffset = liveInvocationFrom - span.from;
					const segRowIndices = new Map<Row, number>();
					for (let idx = 0; idx < segRows.length; idx += 1) {
						segRowIndices.set(segRows[idx], idx);
					}
					const mapped = effectiveRows.findIndex(
						(row) => (segRowIndices.get(row) ?? -1) >= rawOffset,
					);
					return mapped > 0 ? mapped : undefined;
				})();
				const facts = isSinglePlaceholderOnly
					? factsOfCollapsedSegment(firstPlaceholder, hideCrossSession, purpose)
					: factsOf(effectiveRows, {
							purpose,
							partial: !headLoadedHere,
							headLoaded: headLoadedHere,
							group: mergedGroup,
							hideCrossSession,
							activeTurnStartedAtMs: activeHere ? activeTurnStartedAtMs : null,
							liveInvocationStartOffset: effectiveLiveOffset,
						});
				let condensedMedia: readonly TranscriptImage[];
				let condensedMediaCount: number;
				if (isSinglePlaceholderOnly) {
					condensedMedia = firstPlaceholder.media;
					condensedMediaCount = firstPlaceholder.mediaCount;
				} else {
					const combinedMedia: TranscriptImage[] = [];
					let combinedCount = 0;
					for (const row of effectiveRows) {
						if (row.record.kind === "collapsed_segment") {
							combinedMedia.push(...row.record.media);
							combinedCount += row.record.mediaCount;
						} else if ("images" in row.record && row.record.images?.length) {
							combinedMedia.push(...row.record.images);
							combinedCount += row.record.images.length;
						}
					}
					condensedMedia = combinedMedia;
					condensedMediaCount = combinedCount;
				}
				const hasNothingToShow =
					label === null &&
					internal === null &&
					facts.group === null &&
					facts.actions === 0 &&
					facts.durationS === null &&
					facts.intents.length === 0 &&
					facts.receiptSender === null;
				const foldEligible =
					collapsible ||
					internal !== null ||
					placeholders.some((p) => p.closesQuietly || p.sawWork);
				const collapsedHere = foldEligible && !hasNothingToShow;
				const focusHeldHere =
					collapsedHere &&
					focusHold !== null &&
					!isSegmentOpen({ key, disclosureKeys }, openRuns) &&
					segRows.some(
						(row) =>
							row.record.id === focusHold ||
							(row.record.kind === "collapsed_segment" &&
								row.record.firstId === focusHold),
					);
				const segmentIds = Array.from(
					new Set([
						...segRows.map((row) => row.record.id),
						...placeholders.map((p) => p.firstId),
					]),
				);
				const collapsedSpans: CollapsedSpanRef[] = placeholders.map((p) => ({
					id: p.id,
					spanStartId: p.spanStartId,
					spanEndId: p.spanEndId,
					firstSeq: p.firstSeq,
					lastSeq: p.lastSeq,
					rowCount: p.rowCount,
					paintableCount: p.paintableCount,
					continuationAfterId: p.continuationAfterId,
					remainingRows: p.remainingRows,
				}));
				return {
					key,
					rows: segRows,
					firstId,
					segmentIds,
					gap: segmentGap(segRows[0], span.from > from),
					afterAnswer: afterAnswerHere,
					label,
					labelKind,
					internal,
					completed: activeHere
						? false
						: lastSegRecord.kind === "collapsed_segment"
							? lastSegRecord.completed
							: segmentIsCompleted(
									records,
									partition.cycles,
									span,
									answerAt,
									label !== null,
									quietCloseAt,
								),
					collapsed: collapsedHere,
					...(disclosureKeys ? { disclosureKeys } : {}),
					active: activeHere,
					// Scope `turnActive` to the open cycle (`span.to >= liveFrom`) and
					// force `false` on split prior-invocation prefixes so a settled
					// non-`no_reply` wake never stays in present tense.
					turnActive:
						!isSplitPrefix &&
						runTurnActive &&
						liveFrom >= 0 &&
						span.to >= liveFrom,
					...(focusHeldHere ? { focusHeld: true } : {}),
					stampTs: activeHere
						? null
						: isSinglePlaceholderOnly
							? (firstPlaceholder.stampTs ??
								(i === nearest && answerAt !== null && preAnswerCount === 1
									? records[answerAt].ts
									: null))
							: i === nearest && answerAt !== null && preAnswerCount === 1
								? records[answerAt].ts
								: null,
					facts,
					condensedMedia,
					condensedMediaCount,
					collapsedSpan: collapsedSpans[0] ?? null,
					collapsedSpans,
				};
			}
			const afterAnswer = answerAt !== null && span.from > answerAt;
			/*
			 * A span whose head is the LOADED EDGE - the run's first span - states no
			 * duration, and it is the one the facts complete; every other span states the
			 * worked time of ITS OWN rows, so the pre-answer bars add up to the foot's
			 * figure.
			 *
			 * THE EDGE IS `from`, NOT 0. `from` is where the run's hidden rows start - 0
			 * for a run whose head is off-page, 1 for one whose opening user row is on
			 * hand - and the two agree only while `headLoadedIsTheRunsOwn` is true. A
			 * page that begins at a STEER (clarity 2) opens with a user row the model
			 * excludes, so the span that needs the facts starts at 1: testing for 0 there
			 * would leave the fragment looking whole, which is the defect this rule was
			 * added for.
			 */
			const headLoaded = !(span.from === from && !headLoadedIsTheRunsOwn);
			/*
			 * THE GROUP, when this span is one (design §5): >= 2 delivery receipts
			 * with nothing the reader can see between them. `spanHeadLoaded` is the
			 * span's own head-cut verdict just computed, and `open` states whether a
			 * LATER visible row exists anywhere in the load: only the conversation's
			 * last run can grow from its tail, so only there can the group still grow.
			 */
			/*
			 * THE SETTLE LATCH REACHES THE EPISODE FACTS (settle-latch convergence
			 * round, 2026-10-17). These arguments were the pane's raw flag, and a
			 * dip mid-cycle flipped both facts: the one-bar gate below stopped
			 * suppressing (a SECOND bar flashed in and the re-entry took it back)
			 * and `live`/`unsettled` moved on the plan - a painted change for the
			 * run the latch protects. `anchored` is the reading the settledness
			 * lines above already take (`live || watched`): for the watched run
			 * the facts stop reading the flag, so any number of liveness
			 * transitions reach the same plan; for every OTHER run `anchored ===
			 * live` and a dip does what it always did (the R2 residual). The
			 * `span.to >= liveFrom` half stays because settlement moves it: once
			 * a settled close lands beyond the episode it reads false in EVERY
			 * pass, which is what lets the gate stop and the bar arrive.
			 */
			const internal = internalEpisodeOf(
				records,
				span,
				headLoaded,
				!isSplitPrefix &&
					anchored &&
					span.to >= liveFrom &&
					span.to === records.length - 1 &&
					run.endIndex === rows.length - 1,
				!isSplitPrefix && anchored && span.to >= liveFrom,
				humanPendingBefore[span.from],
				olderRowsExist,
				isSplitTail,
			);
			const group = quietGroupOfSegment(records, span, {
				spanHeadLoaded: headLoaded,
				open:
					!isSplitPrefix &&
					span.to === records.length - 1 &&
					run.endIndex === rows.length - 1,
				closedAtSpanEnd: true,
				openedAtSpanStart: true,
			});
			/*
			 * The key's rule (and the aliasing it prevents) is `SegmentPlan.key`'s. ONE
			 * span can receive APPENDED rows - the one ending at the newest run's end,
			 * because live rows land at the bottom - and it is named for its FIRST row
			 * (`qg:<that row>`), the same row `quietGroupOfSegment` names a group for
			 * (design round F3): the below-minimum span and the group it grows into
			 * then share the key, so the reader's expansion survives the transition
			 * and the settle announcement does not fire a second time for one bar. A
			 * span that can grow UPWARD (a page landing above the loaded head) keeps
			 * the visible-anchor rule: its first row is exactly what moves.
			 *
			 * A split prior-invocation prefix whose outer span was appendable keeps
			 * `qg:<firstId>` so the prefix never remounts when a new wake starts
			 * below it or when that wake later closes quietly and merges back.
			 */
			const appendable = isSplitPrefix
				? !isSplitTail && outerAppendable
				: !inlineEnd &&
					span.to === runRows.length - 1 &&
					run.endIndex === rows.length - 1;
			// Initially bounded spans keep the visible anchor contract. A live episode
			// already opened by the reader keeps its old qg key through the transcript's
			// bounded overlap transfer; don't rename every settled span to solve that.
			const key =
				retainedKey ??
				inlineKey ??
				(appendable
					? `qg:${segRows[0].record.id}`
					: `seg:${
							afterAnswer ||
							(
								isSplitPrefix &&
									(!outerHasNextRow || (isSplitTail && outerAppendable))
							)
								? segRows[0].record.id
								: anchorIdOf(
										(runRows[span.to + 1] ?? segRows[segRows.length - 1])
											.record,
									)
						}`);

			/*
			 * THE LABEL'S DECISION, THEN ITS WORD (`SegmentLabelKind`). A span the
			 * model leaves nameless but which is a receipt episode opening on a notice
			 * still reads `Job result` - the arm is the episode's own origin, so it
			 * belongs beside the other kinds rather than in the renderer.
			 */
			const labelKind: SegmentLabelKind | null =
				segmentLabelKind(records, partition.cycles, span, group, {
					spanLocalOnly: isSplitTail,
				}) ??
				(internal !== null && records[span.from].kind === "notice"
					? { kind: "job" }
					: null);
			const label = labelWordOf(labelKind);
			/*
			 * Lone opening receipt safety rule (docs/branding.md): if a span holds
			 * ZERO tool rows, has NO preceding settled answer in the run, and has
			 * only 1 receipt (`receipts < 2`), keep it uncondensed inline so a
			 * session opening with a lone failed `job_result` or peer request still
			 * paints its content. As soon as >=1 tool row, a preceding settled
			 * answer, or >=2 receipts exist, it condenses immediately.
			 */
			let hasSettledAnswerBefore = isSplitTail;
			for (let idx = 0; !hasSettledAnswerBefore && idx < span.from; idx += 1) {
				const before = records[idx];
				if (before.kind === "assistant" && before.streaming !== true) {
					hasSettledAnswerBefore = true;
					break;
				}
			}
			const receiptCount = segRows.reduce(
				(sum, row) =>
					sum +
					(isInternalEpisodeOrigin(row.record) ||
					isQuietGroupTrigger(row.record)
						? 1
						: 0),
				0,
			);
			const hasToolRow = segRows.some(
				(row) => row.record.kind === "tool" && !isQuietTurnCall(row.record),
			);
			const isActiveTailSpan =
				!isSplitPrefix &&
				activeTurn &&
				span.to >= liveFrom &&
				span.to === runRows.length - 1 &&
				run.endIndex === rows.length - 1;
			const hasInFlightTool = segRows.some(
				(row) =>
					row.record.kind === "tool" &&
					isInFlightToolPhase(row.record.phase) &&
					!isQuietTurnCall(row.record),
			);
			const activeHere =
				!isSplitPrefix &&
				!activeBlocked &&
				((anchored &&
					span.to >= liveFrom &&
					run.endIndex === rows.length - 1 &&
					hasInFlightTool) ||
					(isActiveTailSpan &&
						(hasToolRow || receiptCount > 0 || internal !== null)));
			const facts = factsOf(segRows, {
				purpose,
				partial: !headLoaded,
				headLoaded,
				group,
				activeTurnStartedAtMs: activeHere ? activeTurnStartedAtMs : null,
				liveInvocationStartOffset:
					activeHere &&
					liveInvocationFrom !== undefined &&
					liveInvocationFrom > span.from
						? liveInvocationFrom - span.from
						: undefined,
			});
			const first = records[span.from];
			// This result does not open the conversation: a user's still-active
			// turn already has a working line that can disclose it. Don't extend
			// that exception to a session-opening, settled, or material receipt.
			const joinsLiveJobTrace =
				isActiveTailSpan &&
				!activeBlocked &&
				run.opensWithUserRow &&
				humanPendingBefore[span.from] &&
				first.kind === "custom" &&
				first.customType === "job_result" &&
				!internalEpisodeBoundary(first) &&
				canFoldLiveJobResult?.(first) === true;
			const isLoneOpeningReceipt =
				!joinsLiveJobTrace &&
				!hasToolRow &&
				!hasSettledAnswerBefore &&
				receiptCount > 0 &&
				receiptCount < 2 &&
				internal === null &&
				group === null;
			const foldEligible =
				(collapsible || internal !== null) && !isLoneOpeningReceipt;
			/*
			 * A SPAN WITH NOTHING TO SHOW IS NOT A BAR. `factsOf` excludes the quiet
			 * call from the count, so a span that holds only a settled `no_reply`
			 * (or empty placeholder) states no label, no duration, no intents and no
			 * actions: keep it loose where those rows paint nothing.
			 */
			const hasNothingToShow =
				label === null &&
				internal === null &&
				group === null &&
				facts.actions === 0 &&
				facts.durationS === null &&
				facts.intents.length === 0 &&
				facts.receiptSender === null;
			const collapsedHere = foldEligible && !hasNothingToShow;
			const focusHeldHere =
				collapsedHere &&
				focusHold !== null &&
				!isSegmentOpen({ key, disclosureKeys }, openRuns) &&
				segRows.some((row) => row.record.id === focusHold);
			return {
				key,
				rows: segRows,
				firstId: segRows[0].record.id,
				segmentIds: segRows.map((row) => row.record.id),
				gap: segmentGap(segRows[0], span.from > from),
				afterAnswer,
				label,
				labelKind,
				internal,
				completed: activeHere
					? false
					: segmentIsCompleted(
							records,
							partition.cycles,
							span,
							answerAt,
							label !== null,
							quietCloseAt,
						),
				collapsed: collapsedHere,
				...(disclosureKeys ? { disclosureKeys } : {}),
				active: activeHere,
				turnActive:
					!isSplitPrefix &&
					runTurnActive &&
					liveFrom >= 0 &&
					span.to >= liveFrom,
				...(focusHeldHere ? { focusHeld: true } : {}),
				stampTs: activeHere
					? null
					: i === nearest && answerAt !== null && preAnswerCount === 1
						? records[answerAt].ts
						: null,
				facts,
			};
		},
	);

	/*
	 * Disclosure figures describe the rows THIS bar expands, not an indexed
	 * run remainder. Even an exact whole-run fact includes off-page/prior or
	 * follow-up work that is not a child of this disclosure. A very large fact
	 * must never turn [receipt, one tool] into thousands of inspectable actions.
	 * `factsOf(segRows)` is therefore authoritative for EVERY bar; a missing
	 * head keeps its duration unknown. Whole-run figures remain in openFrame's
	 * separately scoped wire facts, not in an unlabeled segment header.
	 */
	/* The turn's own totals: the run through its answer, commentary excluded. */
	const turnRows = answerAt === null ? runRows : runRows.slice(0, answerAt + 1);
	const turnRowsForFacts =
		partiallyExpandedRawIds.size === 0
			? turnRows
			: turnRows.filter((row) => !partiallyExpandedRawIds.has(row.record.id));
	/*
	 * The run-level figures have no reader of their own today, but they are what a
	 * consumer reads to state this loaded turn's work. They stay in that same
	 * loaded population; an off-page wire total cannot be reconstructed by
	 * summing disclosure children. Head uncertainty remains explicit.
	 */
	const turnFacts = factsOf(turnRowsForFacts, {
		purpose,
		partial: !headLoadedIsTheRunsOwn,
		headLoaded: headLoadedIsTheRunsOwn,
		hideCrossSession,
	});
	const hidden = segments.flatMap((segment) => segment.rows);
	return {
		key: run.key,
		run,
		factApplied: false, // No disclosure population was replaced by a wire aggregate.
		/*
		 * A bar renders iff there is something to hide, this is not the run a live
		 * turn is being written in, and the run can be honestly summarised: its
		 * opening user row is on hand, OR its closing answer is (the end-loaded
		 * rule - the bar then describes exactly the loaded span; see the header).
		 * The focus hold is applied per segment above.
		 */
		collapses: segments.some((segment) => segment.collapsed),
		recordIds: runRows.map((row) => row.record.id),
		hidden,
		gap: segments[0]?.gap ?? "item",
		facts: turnFacts,
		answerId,
		stampTs: answerAt === null ? null : records[answerAt].ts,
		segments,
	};
}

function ownedPlaceholderRawIds(
	rows: readonly Row[],
	placeholders: readonly Extract<
		TranscriptRecord,
		{ kind: "collapsed_segment" }
	>[],
): Set<string> {
	// Only mark raw rows that belong to a partially-expanded placeholder
	// (`hydratedIds`, or strictly inside `[firstSeq..lastSeq]` when
	// `continuationAfterId` is present) as owned so unrelated sibling rows
	// (narration, already-hydrated neighbor spans, or un-pinned failed rows)
	// are never silently discarded from `facts` or `turnFacts`.
	const ownedRawIds = new Set<string>();
	for (const placeholder of placeholders) {
		if (placeholder.hydratedIds && placeholder.hydratedIds.length > 0) {
			for (const id of placeholder.hydratedIds) ownedRawIds.add(id);
		} else if (placeholder.continuationAfterId !== undefined) {
			const pFirst = placeholder.firstSeq;
			const pLast = placeholder.lastSeq;
			for (const row of rows) {
				if (row.record.kind === "collapsed_segment") continue;
				const rec = row.record;
				const seq = rec.journalSeq;
				if (
					rec.id === placeholder.firstId ||
					rec.sourceEntryId === placeholder.spanStartId ||
					rec.sourceEntryId === placeholder.spanEndId ||
					(typeof seq === "number" &&
						typeof pFirst === "number" &&
						typeof pLast === "number" &&
						seq >= pFirst &&
						seq <= pLast)
				) {
					ownedRawIds.add(rec.id);
				}
			}
		}
	}
	return ownedRawIds;
}

/**
 * Remove one or more replaced or suppressed rows (e.g. a trailing replaced `ask`
 * tool call, a trailing `ask_relay` anchor, or a suppressed `ask_relay` note)
 * from a condensed `SegmentPlan` and recompute its `rows`, `segmentIds`,
 * `firstId`, quiet-group `rowIds`, and `TurnSummaryFacts` cleanly from the
 * remaining rows.
 *
 * Returns `null` when removing those rows leaves nothing for a bar to summarize
 * (so the caller can drop an empty bar or paint remaining rows loose).
 */
export function trimSegmentRows(
	segment: SegmentPlan,
	removeIds: ReadonlySet<string>,
	hideCrossSession = false,
	fallbackFirstId?: string,
): SegmentPlan | null {
	const nextRows = segment.rows.filter((row) => !removeIds.has(row.record.id));
	const nextSegmentIds = segment.segmentIds.filter((id) => !removeIds.has(id));
	if (nextRows.length === 0) return null;

	const nextFirstId = removeIds.has(segment.firstId)
		? (fallbackFirstId ??
			(nextRows[0].record.kind === "collapsed_segment"
				? nextRows[0].record.firstId
				: nextRows[0].record.id))
		: segment.firstId;

	const placeholders = nextRows
		.map((row) => row.record)
		.filter(
			(
				record,
			): record is Extract<TranscriptRecord, { kind: "collapsed_segment" }> =>
				record.kind === "collapsed_segment",
		);
	const ownedRawIds =
		placeholders.length > 0
			? ownedPlaceholderRawIds(nextRows, placeholders)
			: null;
	const effectiveNextRows =
		ownedRawIds && ownedRawIds.size > 0
			? nextRows.filter(
					(row) =>
						row.record.kind === "collapsed_segment" ||
						!ownedRawIds.has(row.record.id),
				)
			: nextRows;

	let nextFacts: TurnSummaryFacts;
	if (placeholders.length === 1 && effectiveNextRows.length === 1) {
		const placeholderFacts = factsOfCollapsedSegment(
			placeholders[0],
			hideCrossSession,
		);
		const partial = segment.facts.partial || placeholderFacts.partial;
		nextFacts = {
			...placeholderFacts,
			partial,
			durationS: partial ? null : placeholderFacts.durationS,
		};
	} else {
		let nextGroup: QuietGroup | null = null;
		if (segment.facts.group !== null) {
			const nextGroupRowIds = segment.facts.group.rowIds.filter(
				(id) => !removeIds.has(id),
			);
			if (nextGroupRowIds.length > 0) {
				if (placeholders.length === 0) {
					const nextRecords = effectiveNextRows.map((row) => row.record);
					nextGroup = quietGroupOfSegment(
						nextRecords,
						{ from: 0, to: nextRecords.length - 1 },
						{
							spanHeadLoaded: !segment.facts.partial,
							open: segment.facts.group.open,
							closedAtSpanEnd: true,
							openedAtSpanStart: true,
						},
					);
				} else {
					let removedActions = 0;
					let removedFailed = 0;
					for (const row of segment.rows) {
						if (
							removeIds.has(row.record.id) &&
							row.record.kind === "tool" &&
							!isQuietTurnCall(row.record)
						) {
							removedActions += 1;
							if (isFailedCall(row.record)) removedFailed += 1;
						}
					}
					nextGroup = {
						...segment.facts.group,
						actions: Math.max(0, segment.facts.group.actions - removedActions),
						failed: Math.max(0, segment.facts.group.failed - removedFailed),
						rowIds: nextGroupRowIds,
					};
				}
			}
		}
		nextFacts = factsOf(effectiveNextRows, {
			partial: segment.facts.partial,
			headLoaded: !segment.facts.partial,
			group: nextGroup,
			hideCrossSession,
		});
	}

	const hasNothingToShow =
		segment.label === null &&
		segment.internal === null &&
		nextFacts.group === null &&
		nextFacts.actions === 0 &&
		nextFacts.durationS === null &&
		nextFacts.intents.length === 0 &&
		nextFacts.receiptSender === null &&
		!(segment.condensedMediaCount && segment.condensedMediaCount > 0);
	if (hasNothingToShow) return null;

	return {
		...segment,
		rows: nextRows,
		firstId: nextFirstId,
		segmentIds: nextSegmentIds,
		facts: nextFacts,
	};
}

/**
 * Trim a trailing replaced anchor row (`ask` tool call or `ask_relay` custom note)
 * from a condensed `SegmentPlan` when its adjacent inline `AskCard` takes over that
 * slot. Recomputes the bar's `segmentIds`, action count, duration, summary title,
 * intents, quiet-group `rowIds`, receipt sender, and collapsed-placeholder facts so
 * the preceding bar never leaks the Ask's own intent/duration/count or paints a
 * phantom 0-action bar.
 */
export function trimSegmentReplacedRow(
	segment: SegmentPlan,
	anchorId: string,
	hideCrossSession = false,
): SegmentPlan | null {
	return trimSegmentRows(segment, new Set([anchorId]), hideCrossSession);
}
