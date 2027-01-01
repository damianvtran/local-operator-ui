import { windowAttention } from "@shared/lib/window-attention";
import { subscribeLocale } from "../../../../i18n/locale";
import { t } from "../../../../i18n/messages";
import { formatSnapshotReceipt } from "../../../../shared/snapshot-receipt";
import type { SnapshotReceipt } from "../../../../shared/snapshot-receipt";
import {
	modelAuthorityObserverArmed,
	observeModelAuthority,
} from "../../dev-driver/model-authority-observer";
/**
 * Canonical desktop session stream consumption.
 *
 * Applies the backend's stream contract to renderer state:
 *
 * - Frames after `open` up to and including `snapshot` are REPLAY: they are
 *   collected, and the snapshot (the authoritative state) is applied after
 *   them, so an old cumulative delta can never repaint newer snapshot text.
 * - After the snapshot, `frontend.update` frames apply canonical field deltas
 *   with the OWNER epoch/sequence checked independently of the HTTP receipt
 *   cursor — the two cursors are different clocks.
 * - `event` frames carry typed canonical AgentEvents; a terminal event is what
 *   resolves the "Waiting to start" latch. The receipt cursor is a monotonic
 *   high-water mark: a same-epoch frame at or behind it is stale and may not
 *   repaint the transcript, including a reset replay that would otherwise
 *   replace the whole viewport. Per-row cursor checks remain a second guard
 *   for partial streaming updates.
 * - A `gap` frame (or any replay-with-gap open) says the receipt lost continuity:
 *   painted FRONTEND state is dropped, and the transcript's in-flight rows are
 *   KEPT and marked uncertain (`markLiveRecordsTruncated`) rather than erased,
 *   because the snapshot that follows states what happened in the interval for
 *   every id it names and erasing them repainted the answer being written as its
 *   last chunk alone.
 *
 * Per-record coalescing happens at the frame queue: one animation frame per
 * batch of IPC deliveries, not one render per token. The transcript itself is
 * folded here too, through the pure reducer in
 * `features/chat/canonical/transcript-reducer`: replayed events fold into a
 * scratch state that the snapshot's durable page then overrides, so an older
 * replay can never regress a newer painted record. `performance.mark` pairs
 * (`lop:transcript:flush`) bracket every flush so streaming cost is
 * measurable in the browser's own timeline rather than estimated.
 */

import { applyJobDeltas } from "@features/chat/canonical/job-deltas";
import {
	type JournalOrderRead,
	currentOrderRevision,
	isEphemeralNestedToolRecord,
	journalBodyOwedIds,
	journalFactsNeeded,
	journalLookupIds,
	journalOrderRead,
} from "@features/chat/canonical/journal-order";
import {
	type JournalRepairSeal,
	type OrderRepairBackoff,
	canUseOrderOnlyAuthority,
	journalRepairPlan,
	orderRepairRetryWaitMs,
	repairJournalOrder,
} from "@features/chat/canonical/journal-order-repair";
import {
	type OpenFrameFacts,
	entryRecordKey,
	openFrameFacts,
} from "@features/chat/canonical/open-frame";
import {
	type CursorUpdate,
	jobResultsOwedRead,
} from "@features/chat/canonical/settled-job-rows";
import { skillOf } from "@features/chat/canonical/skill-row";
import {
	EMPTY_TRANSCRIPT,
	RECONCILE_TAIL_ENTRIES,
	RECONCILE_TAIL_MAX_ENTRIES,
	type TranscriptDocument,
	type TranscriptImage,
	type TranscriptRecord,
	type TranscriptState,
	appendLocalNote,
	appendPendingUser,
	applyEvent,
	applyFrontendTurn,
	applyHistoryPage,
	applyHistorySpan,
	applyJournalOrderMetadata,
	applyLiveSeed,
	applyPeerSourceFacts,
	applyPeerSourcePayload,
	clearTranscript,
	collapsedSegmentId,
	isDurableOwnerRow,
	isStaleTurnOwner,
	labelGapCandidates,
	labelTargetsBehind,
	labelTargetsBehindIds,
	markLiveRecordsTruncated,
	markSourceUnavailable,
	pageLabels,
	pageOpensTurn,
	pageOrphanResultInstants,
	pageOrphanResults,
	pagePassedOldestStart,
	queuedAskEngineLive,
	reconcileLimit,
	reconcileWalkDone,
	removeRecord,
	sealDisjointBlock,
	seedCallStarts,
	seedCallsMissingLabels,
	seedSettledCalls,
	seedWaitingComposes,
	transcriptForPaint,
	unsettledEchoIds,
} from "@features/chat/canonical/transcript-reducer";
import { isTemporaryDeleted } from "@features/chat/chat-temporary";
import { tailCarriesOutcome } from "@features/chat/components/compact-receipt";
import { admitProjectedDiffBindings } from "@features/chat/components/trace/diff-history-model";
import {
	type OpenReceiptReporter,
	createOpenReceiptReporter,
} from "@features/chat/open-receipt";
import { openTrace } from "@features/chat/open-trace";
import {
	frontendNamesModel,
	modelSelector,
} from "@features/chat/session-status/session-model";
import {
	DesktopControlError,
	desktopResult,
	sendDesktopDiagnostics,
	subscribeDesktopStream,
} from "@shared/api/local-operator/desktop-api";
import { recordedStreamCapabilityFlags } from "@shared/api/local-operator/desktop-stream-capabilities";
import { peekPrewarmedSnapshot } from "@shared/api/local-operator/stream-prewarm-seam";
import { useAsideStore } from "@shared/store/aside-store";
/*
 * Read at APPLY TIME rather than subscribed to (U7): the stopped-turn fact is
 * consulted inside the stream's own callback, where a selector has no meaning - the
 * value is needed at the instant a frame lands, not at the instant a component
 * renders. `chat-page`'s `send` reaches for the same `getState()` for the same
 * reason.
 */
import {
	type CanonicalSessionRow,
	confirmDurableAdmission,
	hasActiveAdmissionTracking,
	isTrackedAdmissionId,
	noteAdmissionAccepted,
	noteAdmissionFailed,
	remoteOwnedId,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { forgetInlineCardDismissals } from "@shared/store/inline-card-dismissals";
import {
	deliveredHistoryProjection,
	dropPaint,
	freshPaintScroll,
	queueWritePaint,
	readCompatiblePaint,
	readPaintCursor,
	requestedHistoryProjection,
} from "@shared/store/paint-cache";
import type {
	DeltaResumeFrontendBaseline,
	HistoryProjection,
	PaintedConversation,
	PaintedScroll,
} from "@shared/store/paint-cache";
import { forgetTurnCollapseOpen } from "@shared/store/turn-collapse-open";
import { forgetWatchedRun } from "@shared/store/turn-collapse-watched";

type LiveAskDelivery = (
	rows: readonly PendingAsk[],
	read: () => readonly PendingAsk[],
) => void;

const PERF_HUD_CACHE_TTL_MS = 2_000;
let cachedPerfHud = false;
let cachedPerfHudAt = -1;

// Cache the DEV-only `localStorage.getItem("lopPerfHud")` check across rAF
// flushes so streaming never hits synchronous localStorage on every frame,
// while production builds short-circuit without touching storage or clocks.
function perfHudActive(): boolean {
	if (!import.meta.env?.DEV) return false;
	const now = performance.now();
	if (cachedPerfHudAt >= 0 && now - cachedPerfHudAt < PERF_HUD_CACHE_TTL_MS) {
		return cachedPerfHud;
	}
	cachedPerfHudAt = now;
	try {
		cachedPerfHud = window.localStorage.getItem("lopPerfHud") === "on";
	} catch {
		cachedPerfHud = false;
	}
	return cachedPerfHud;
}

/**
 * The ONE fire-and-forget reporter for the renderer's settled-open receipt
 * (`open-receipt.ts`): `sendDesktopDiagnostics` is a no-op with no desktop
 * bridge (unit tests, Storybook, browser dev is DEV-gated) and main drops it in
 * headless launches unless opted in. Single-shot per trace token, scheduled on
 * a later task, errors swallowed.
 */
const openReceiptReporter: OpenReceiptReporter = createOpenReceiptReporter(
	sendDesktopDiagnostics,
);

/**
 * Registers the receipt report when the click's open trace ends. Called from
 * the snapshot parse that already holds the receipt; `onEnd` invokes the
 * listener immediately with `null` when the trace is no longer live, so a
 * superseded or late snapshot reports nothing.
 */
function reportOpenTraceReceipt(
	token: number | null,
	receipt: SnapshotReceipt,
): void {
	if (token === null) return;
	openTrace.onEnd(token, (end) => {
		openReceiptReporter.report(token, receipt, end);
	});
}

const EMPTY_STRING_LIST: string[] = [];

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktopRequestTimeoutMs } from "../../../../shared/desktop-contract";
import {
	type PendingAsk,
	acceptFrontendReplace,
	isNewerDesktopFrame,
	mergeCompletionAttention,
} from "../../../../shared/desktop-session-contract";
import type {
	CanonicalFrontendState,
	CanonicalModel,
	DesktopDisplayMode,
	DesktopHistoryPage,
	DesktopHistorySpanPage,
	DesktopSessionFrame,
	DesktopStreamCursor,
} from "../../../../shared/desktop-session-contract";
import {
	DESKTOP_STREAM_DETAIL,
	REMOTE_VIEW_DENIED_CODE,
	type SessionFailureNotice,
} from "../../../../shared/desktop-stream-notice";
import {
	type LoadOlderOutcome,
	createOlderLoader,
} from "../../features/chat/canonical/load-older";
/* The sentences are the renderer's: the shared module keeps the machine
 * vocabulary and the classification (the copy it used to hold pulled every
 * catalogue into the preload bundle). `noticeFor` is the re-resolution door a
 * holder of a notice needs when the language changes under it. */
import {
	historyUnreadable,
	noticeFor,
	streamFailureNotice,
} from "../../features/chat/canonical/session-failure-notice";
/* The child-pulse rule (§ 5.3): the event set, the id rule and the bump. */
import {
	type PrewarmedSnapshotSeed,
	buildPrewarmedSnapshotSeed,
	parsePrewarmedSnapshotFrame,
	prewarmedSnapshotCovered,
	reusedPrewarmedSnapshotFrame,
	snapshotPageIsPaintedTail,
} from "./prewarmed-snapshot-seed";
import { applySubagentPulse, seedSubagentPulses } from "./subagent-pulse";

/**
 * Route the aside chunks in one frame batch to their own store.
 *
 * WHY THIS IS HERE RATHER THAN IN THE TRANSCRIPT REDUCER, and why it is not a
 * branch of the loop below either. An `aside_delta` is a live-only chunk of an
 * OFF-RECORD exchange (see the frame's own comment): it is deliberately not an
 * `event`, precisely so it can never reach `applyEvent`/`applyLiveSeed` and be
 * painted into the conversation the aside promised not to join. So it is taken
 * out of the batch before the reducer sees it, keyed by `aside_id`, and landed in
 * `aside-store` where the panel reads it.
 *
 * IT RUNS OUTSIDE THE React UPDATER below, which is load-bearing rather than
 * tidy: an updater is required to be pure and React invokes it twice under
 * StrictMode, so appending a chunk from inside it would double that chunk's text
 * on screen — a defect that would look like the model stuttering, and one the
 * authoritative settle would then hide at the end of the answer.
 */

/**
 * The occupancy a COLD or ATTACHING snapshot may install over a painted one.
 *
 * WHY THIS EXISTS. A session has two legitimate sources of the context reading,
 * and they are not equally current:
 *
 * - the LIVE owner's state, carried by `frontend.update` frames and by a
 *   snapshot served once the facade is attached. This is the authority.
 * - the DURABLE journal, which is what a COLD facade can read (the newest
 *   receipt persisted in `transcript.jsonl`), and what an ATTACHING facade is
 *   still serving while its sync to the owner is in flight (`payload.cold` /
 *   `payload.attaching` in `utils/desktop_sessions.py`).
 *
 * The second source is honest about what the journal knows, and it is exactly
 * what a first open should paint. It is NOT a statement about the current turn:
 * messages reach the journal at the owner's own boundaries, so during a turn the
 * journal can sit at the length the conversation had at an earlier message while
 * the live reading has moved on. A reconnect (or a re-target) that lands in that
 * window therefore hands the pane an OLDER number, and before this rule the
 * snapshot arm replaced the painted reading with it wholesale - a backwards
 * step on a readout the operator watches, and the reason a long conversation's
 * context number flickered between an earlier value and the current one.
 *
 * The rule is deliberately narrow, in both directions:
 *
 * - ONLY a `cold`/`attaching` snapshot is subordinate. A snapshot from an
 *   ATTACHED owner is authoritative and may legitimately go DOWN (a compaction
 *   shrinks the conversation), so it is never second-guessed here. The same is
 *   true of `frontend.update`: compaction and off-record accruals both move the
 *   reading, and the owner's clock orders those frames itself.
 * - It never BLANKS: an absent incoming reading keeps the painted one, because
 *   "we do not know yet" is not a state that may erase the last known value.
 * - It never RAISES a stale figure over a newer one either: when the journal's
 *   reading is the higher of the two (another viewer's turns are durable
 *   already), the snapshot's number wins.
 *
 * `last_usage` travels WITH the carried reading: the strip and the cost chip
 * read the pair, and a numerator carried beside a different receipt would state
 * one reading two ways (the defect `session-cost.ts` calls out).
 */
function subordinateOccupancy(
	painted: CanonicalFrontendState | null | undefined,
	incoming: CanonicalFrontendState,
	subordinate: boolean,
): Partial<CanonicalFrontendState> {
	if (!subordinate || !painted) return {};
	const before = painted.context_tokens;
	if (typeof before !== "number" || !Number.isFinite(before) || before <= 0)
		return {};
	const after = incoming.context_tokens;
	if (typeof after === "number" && Number.isFinite(after) && after >= before)
		return {};
	return {
		context_tokens: before,
		context_is_estimate:
			painted.context_is_estimate ?? incoming.context_is_estimate,
		context_window: painted.context_window ?? incoming.context_window,
		// NULL, not the incoming receipt: a number carried beside a receipt from
		// another reading would state the pair two ways. The field is nullable
		// for exactly this "we have the count, not its receipt" case.
		last_usage: painted.last_usage ?? null,
	};
}

/**
 * Header and composer metadata fields that a cold/attaching snapshot may emit
 * as blank `""` while the live owner runtime is still binding.
 */
const COLD_ATTACHING_STRING_FIELDS = [
	"cwd",
	"conversation_title",
	"active_agent",
	"active_team",
	"goal",
] as const;

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/** A restamped projection of a known closed turn cannot revive its clock or controls. */
function turnReadingsForPaint(
	frontend: CanonicalFrontendState | null,
	{
		ownerEpoch,
		closedGeneration,
	}: NonNullable<TranscriptState["turnAuthority"]>,
): CanonicalFrontendState | null {
	return frontend?.streaming === true &&
		frontend.epoch === ownerEpoch &&
		closedGeneration !== undefined &&
		frontend.generation <= closedGeneration
		? { ...frontend, streaming: false, activity_started_at: null }
		: frontend;
}

/**
 * Retain non-empty `approval_mode` (with its companion provenance/global mode)
 * and non-empty header metadata from a prior/cached frontend when a snapshot
 * arrives with `cold === true && attaching === true` and emits blank `""`.
 *
 * Strictly scoped to `subordinate === true`: once the live owner binds
 * (`cold: false` or `attaching: false`), its fields apply verbatim.
 */
function isCloudStreamSession(sessionId: string | null | undefined): boolean {
	return typeof sessionId === "string" && sessionId.startsWith("cloud:");
}

export function subordinateColdMetadata(
	prior: CanonicalFrontendState | null | undefined,
	incoming: CanonicalFrontendState,
	subordinate: boolean,
): Partial<CanonicalFrontendState> {
	if (!subordinate || !prior) return {};
	const carried: Partial<CanonicalFrontendState> = {};
	for (const key of COLD_ATTACHING_STRING_FIELDS) {
		if (nonEmptyString(incoming[key]) !== null) continue;
		const prev = nonEmptyString(prior[key]);
		if (prev !== null) carried[key] = prev;
	}
	if (nonEmptyString(incoming.approval_mode) === null) {
		const prevMode = nonEmptyString(prior.approval_mode);
		if (prevMode !== null) {
			carried.approval_mode = prevMode;
			if (nonEmptyString(incoming.approval_provenance) === null) {
				const prevProv = nonEmptyString(prior.approval_provenance);
				if (prevProv !== null) carried.approval_provenance = prevProv;
			}
			if (nonEmptyString(incoming.approval_global_mode) === null) {
				const prevGlobal = nonEmptyString(prior.approval_global_mode);
				if (prevGlobal !== null) carried.approval_global_mode = prevGlobal;
			}
		}
	}
	return carried;
}

function applyAsideDeltas(frames: DesktopSessionFrame[]): void {
	for (const frame of frames) {
		if (frame.type !== "aside_delta") continue;
		useAsideStore
			.getState()
			.applyAsideDelta(frame.payload.aside_id, frame.payload.delta);
	}
}

/**
 * Whether a frame batch can move the session VIEW at all.
 *
 * ONLY TWO TYPES CANNOT, and they are exactly the two the fold in the flush
 * treats as invisible: `heartbeat` (skipped on the first line of the loop, and
 * never touching a view field) and `aside_delta` (routed to `aside-store` by
 * `applyAsideDeltas` above, and deliberately not a transcript event). Everything
 * else - `open`, `gap`, `snapshot`, `event`, `attention`, `frontend.update`,
 * `frontend.replace` - writes something the pane paints.
 *
 * WHY THE DISTINCTION IS WORTH A FUNCTION (review round 1, F5). The flush's
 * `setView` builds and returns a FRESH view object every time it runs, so a
 * batch of nothing but aside chunks re-rendered the whole pane - the composer
 * subtree included - once per chunk, at chunk cadence, for the whole answer. The
 * pane-wide re-render per batch is pre-existing; what the aside adds is a new
 * source of batches at that cadence.
 *
 * EXISTS OUTSIDE THE UPDATER, taking the batch as an argument, because the two
 * rules it would otherwise restate (a frame's type, and whether a chunk belongs
 * to the view) live one function above and must not be spelled a second time.
 *
 * EXPORTED so the classification itself is assertable, not merely its spelling
 * (review round 2, F8): the bail-out that depends on it is one line inside an
 * effect no node test can mount, so a source-text assertion would pass with the
 * condition flipped, with an `||` for the `&&`, or with a third inert type added
 * — each of which is a transcript that stops updating while the suite stays
 * green. `scripts/btw-aside.test.mjs` drives it by value instead, including the
 * fail-safe: `some()` defaults to "moves the view" for every type that is not
 * one of the two inert ones, so a frame type this function has never heard of
 * repaints rather than going silent.
 */
export function batchMovesView(frames: DesktopSessionFrame[]): boolean {
	return frames.some(
		(frame) => frame.type !== "aside_delta" && frame.type !== "heartbeat",
	);
}

export type CanonicalSessionStatus =
	| "connecting"
	| "live"
	| "reconnecting"
	| "unavailable";

export type CanonicalSessionView = {
	status: CanonicalSessionStatus;
	/** Cached rows are paint, not proof the newest stream cut has landed. */
	syncingLatest?: boolean;
	/** Identity evidence for a handoff, separate from ordinary chat liveness. */
	verifiedSessionId: string | null;
	frontend: CanonicalFrontendState | null;
	/**
	 * The last AUTHORITATIVE `frontend` this pane painted, held across a
	 * transient stream gap.
	 *
	 * WHY THIS IS A SECOND FIELD RATHER THAN SIMPLY NOT CLEARING `frontend`.
	 * `frontend` is not "the readings we have", it is a statement about THIS
	 * epoch: the flush computes `snapshotted = next.frontend !== null` at the top
	 * of every batch, and that boolean is what routes a replayed `event` into the
	 * scratch transcript instead of letting it apply over newer snapshot text
	 * (see the replay/snapshot ordering contract on the loop). A gap clears
	 * `frontend` precisely so the frames of the replacement stream are treated as
	 * replay again; leaving the old object there would make the next batch treat
	 * a replayed delta as post-snapshot state, which is the older-text-regresses-
	 * newer-text bug that ordering exists to prevent.
	 *
	 * So the hook keeps BOTH facts. `frontend` keeps meaning "a snapshot for the
	 * current epoch has landed"; this holds the readings the pane was last told,
	 * for the surfaces that must not blank while a reconnect is in flight — the
	 * composer's readouts. It is REPLACED WHOLESALE by the next authoritative
	 * frontend (never merged field-by-field: a half-old reading is a state the
	 * owner never published), and it is dropped on every state that is terminal
	 * or that belongs to another conversation: the FOUR terminal `unavailable`
	 * writers in the stream effect (the snapshot deadline, the 404, the spent
	 * retry budget, and the `HISTORY_UNREADABLE` arm that gives up on
	 * `/history`), a genuine session change, and `/clear`. Each of those writes
	 * sits beside the reason it exists.
	 *
	 * IT IS NOT A LIVE CLAIM, and the surfaces that read it must not present it
	 * as one: `status` is `reconnecting` for exactly as long as this is the only
	 * frontend there is, and the status strip marks the readings it draws from it
	 * (`SessionStatusStripProps["held"]`).
	 */
	heldFrontend: CanonicalFrontendState | null;
	/**
	 * Display-only cached frontend readings from the renderer's paint cache,
	 * shown on Frame 1 of revisits while `frontend` remains `null` until the
	 * live snapshot arrives.
	 *
	 * Kept distinct from `frontend` (so epoch/read-receipt invariants hold) and
	 * from `heldFrontend` (so normal cached switches do not wear reconnect "Last
	 * reading" chrome). Cleared on live snapshot arrival and terminal states.
	 */
	cachedFrontend: CanonicalFrontendState | null;
	/**
	 * Whether the context reading the pane is painting was CARRIED from before a
	 * cold/attaching snapshot rather than measured by the live owner.
	 *
	 * `heldFrontend` answers "is this frontend the last one we were told", and it
	 * is only true while `frontend` is null. This answers a narrower question the
	 * strip's copy needs: the panes' OTHER readings (model, timer, cost) are live
	 * again as soon as the snapshot lands, but the occupancy in that snapshot is
	 * the DURABLE one, so a sentence calling it "Measured now" would be false.
	 * Cleared by the next `frontend.update` (the owner speaking) or by a snapshot
	 * whose own reading is not subordinate.
	 */
	contextCarried: boolean;
	/**
	 * A model the user just chose, painted before the owner confirms it.
	 *
	 * A PENDING value, never a claimed one: it is dropped as soon as an
	 * authoritative frame names that model and rolled back by its own picker when
	 * the owner refuses. It exists because the two clocks differ — a pick that
	 * pays a cold runtime bind measures 1.1-4.2 s, and the owner's
	 * `frontend.update` frame lands 3-6 ms BEFORE the HTTP receipt once it is warm,
	 * so the band can usually be repainted from the stream alone (latency U1).
	 * Held OUTSIDE `frontend` rather than patched into it: the published snapshot
	 * stays the owner's, and a consumer that needs the unconfirmed value has to
	 * ask for it (the status strip is the one that does).
	 */
	pendingModel: CanonicalModel | null;
	history: DesktopHistoryPage | null;
	cold: boolean;
	/**
	 * True while the last accepted snapshot/update reported a cold facade still
	 * binding to its live owner runtime (`cold === true && attaching === true`).
	 * Cleared once a `cold: false` or `attaching: false` frame (or terminal
	 * stream state) settles the attach.
	 */
	attaching: boolean;
	subscriptionId: string | null;
	/** The bridge that published this lease, not the pane's stable draft key. */
	subscriptionSessionId?: string;
	/**
	 * Whether this session's durable history has been PROVEN loaded.
	 *
	 * The difference between "this conversation is empty" and "we do not know
	 * yet", which the UI cannot otherwise tell apart: an empty record list looks
	 * identical either way, and the app asserted the greeting over conversations
	 * whose hundreds of rows had simply not arrived. True only when an
	 * authoritative page has been applied for this session (a snapshot that
	 * carried one, or a settled `/history` reconcile), false for everything else
	 * - including a stream that failed, because a failure is not an answer.
	 */
	hydrated: boolean;
	/**
	 * Whether a history read FOR THIS SESSION is in flight (remote-load-hydration).
	 *
	 * The retry-able "not loaded" arm's own press must be answerable: the walk a
	 * press (or the warm re-arm) fires reads `/history`, and while it is out the
	 * slot paints the pending arm rather than repainting the identical row the
	 * reader just pressed (UX round 1, U1). It is also the press's own guard:
	 * `rehydrate` is a no-op while a read is already out, so N presses can never
	 * stack N walks - the read in flight is already the question being asked.
	 * True for exactly the span some `reconcileTail` walk of this view is out.
	 */
	historyReadPending: boolean;
	/** Owner frontend epoch — answers to pending gates are addressed by it. */
	ownerEpoch: string | null;
	/** HTTP receipt cursor for reconnects (epoch + after_seq). */
	receipt: { epoch: string; seq: number } | null;
	/** Terminal event observed for the current turn; clears the wait latch. */
	terminal: string | null;
	/**
	 * How many `turn_end` / `agent_end` events this viewer has applied.
	 *
	 * A counter rather than an event name because consecutive endings can have
	 * the same name. The code-memory panel uses each observed ending to request
	 * a fresh reading; these are completion pulses, not unique logical turns
	 * (a run can emit both endings). Starts and steering only clear the wait
	 * latch and must not trigger extra reads. A late join counts from that join,
	 * not from the session's history.
	 */
	turnsCompleted: number;
	/**
	 * How many `agent_end` events this viewer has applied: one per RUN, where
	 * `turnsCompleted` counts every round (`turn_end`) as well.
	 *
	 * The owner emits exactly one terminal `agent_end` per run
	 * (`local_operator/harness/loop.py`, `AgentLoop.run`'s contract), and a
	 * queued prompt is one run of the owner's drain, so this is the pulse at
	 * which a spooled send can have become durable — once, where
	 * `turnsCompleted` would pulse for every tool round and again for the run's
	 * own close. Same lifetime rule as `turnsCompleted`.
	 */
	runsEnded: number;
	/**
	 * Set on an unrecoverable stream failure: the ONE sentence the reader sees,
	 * and the one action that helps. A structured notice rather than a transport
	 * `detail` string, because the two transports name the same failure in
	 * different words and neither belongs on screen (design round 1, D1).
	 */
	failure: SessionFailureNotice | null;
	/**
	 * The live stream has told us it could not deliver deltas, and the painted
	 * conversation may be behind the owner's.
	 *
	 * THE NOTICE THE VIEW WAS MISSING. The backend replaces any frame over its
	 * 1 MiB socket cap with a passive notice; before this flag the desktop app
	 * folded the notice's empty `changes`, painted a trace-tier line, and went on
	 * claiming the conversation was live - a long-lived session froze with no
	 * affordance. Set by a `frontend.update` carrying `degraded` or `paused`, or
	 * by an `event` notice whose `action` is `reload`; cleared only by a frame
	 * that can PROVE the view current again - a snapshot, a `frontend.replace`,
	 * or an accepted `frontend.update` that carries neither flag.
	 *
	 * Deliberately NOT `status`: the stream is still open in the paused case, and
	 * `status` already means "can the transport reach the owner" to the pane's
	 * failure notice, the working line and the composer. Two facts, two fields;
	 * the banner is the one surface that reads this one.
	 */
	liveUpdatesPaused: boolean;
	/**
	 * WHICH notice raised the banner, because the two have different proof
	 * requirements for clearing it.
	 *
	 * A `frontend.update` notice means one delta was too large to send; the body
	 * it carried is gone, but the next complete projection can replace it. An
	 * `event` notice means a TRANSCRIPT fact was dropped (the incident is a lost
	 * `agent_end`), and no later tick repairs it: only a full snapshot, an
	 * accepted replacement, or the reader's reload proves the transcript whole.
	 * Kept as its own field rather than inferred from copy or status, because a
	 * clean roster tick arrives within a tick of the notice and must not take
	 * the banner away on the event-origin path (UX round 1, U1).
	 */
	liveUpdatesNotice: "none" | "update" | "event";
	/**
	 * The last reload press spent the stream's retry budget without an answer.
	 *
	 * The band says so in the same place the paused sentence lives, so a press
	 * that failed does not simply revert to a button with no explanation (UX
	 * round 1, U5). Cleared by the next notice, the next press, and every frame
	 * that proves the view current.
	 */
	liveUpdatesReloadFailed: boolean;
	/**
	 * A "Reload from history" press is out, and no frame has proved the view
	 * current since.
	 *
	 * Its only job is the banner's own loading state: the press re-arms the
	 * stream (a fresh subscription answers with a snapshot), and until that
	 * snapshot lands the reader is owed the acknowledgement that their press did
	 * something. A separate field from `liveUpdatesPaused` because the two have
	 * different lifetimes - the press does not clear the banner, only the
	 * answer does - and collapsing them would either hide the notice on a press
	 * that failed or leave the button live for a second press that stacks
	 * reconnects.
	 */
	liveUpdatesReloading: boolean;
	/**
	 * True while the painted rows came from the LOCAL PAINT CACHE rather than
	 * from the owner (M2), which is what a notification click's first frame is.
	 *
	 * A state flag rather than a rendering hint: the rows stay at full `ink` (a
	 * cached row is a real row, and opacity is banned as a state signal here), and
	 * what says "this may be behind" is one caption in the pane's status slot.
	 * Cleared by the SNAPSHOT, not by the first frame of any kind: a frontend
	 * update, an attention delta or an event all leave the cached rows in place, so
	 * only an authoritative reconcile makes them not-cached.
	 */
	stale: boolean;
	/**
	 * Where the reader was in the painted conversation when this window last
	 * showed it, or null when the paint carried no place (a cold mount, or the
	 * tail, which is the scroller's own default).
	 *
	 * Read ONCE by the pane's mount to put a scrolled-up reader back where they
	 * left (only within the paint cache's 5-minute scroll TTL after the position
	 * was measured); a return that was pinned or expired stays at the tail and
	 * nothing is written.
	 */
	paintScroll: PaintedScroll | null;
	/**
	 * A turn was running when this window last showed the conversation.
	 *
	 * A CLAIM carried by the paint, not the owner's state: the in-flight rows are
	 * dropped on write, so a seeded transcript reads as settled, and the pane
	 * otherwise paints idle chrome over a running session for the whole
	 * revalidate (UX review, 2026-11-12: no working line, no stop affordance).
	 * It is presentation only - it never reaches the send mode, the interrupt
	 * path or `frontend` - and the snapshot clears it in the same commit that
	 * replaces the rows.
	 */
	paintBusy: boolean;
	/**
	 * Whether the paint this pane seeded from is the WHOLE conversation, or null
	 * when no cached paint seeded it.
	 *
	 * The layout's own fact (`paint-top-anchor.ts`): a cached fragment that is
	 * shorter than the pane must be bottom-aligned, because the taller page that
	 * replaces it would move every row by the pane's leftover height. Unlike
	 * `stale` and `paintBusy`, this describes row coverage, not the connection:
	 * a metadata-only snapshot cannot retire it. An applied history page does.
	 */
	paintComplete: boolean | null;
	/**
	 * Cached open-frame run facts seeded from the paint cache so condensed
	 * `<TurnSummary>` bars paint exact counts and `partial` status on Frame 1.
	 * Retired in the same commit where usable history lands.
	 */
	cachedOpenFrame: OpenFrameFacts | null;
	/**
	 * Display-only hint seeded from the paint cache that older rows exist above
	 * the cached window (keeps `transcript.hasMore = false` / `oldestId = null`
	 * so paging cursors never fire against stale rows). Retired when usable
	 * history lands.
	 */
	cachedHasMore: boolean;
	/**
	 * True when the backend says this conversation is not on this machine (M6).
	 *
	 * A terminal state, not a failure: it does not enter the retry budget and it
	 * raises no `failure` notice, because retrying asks the same question and gets
	 * the same answer. Only the transport knows it — the desktop plane answers 404
	 * for a session id this host does not have — and the click path is what
	 * reaches it, because it deliberately spends no validating round trip.
	 */
	missing: boolean;
	/**
	 * True when the conversation that is `missing` was deleted as a TEMPORARY chat
	 * (`features.temporary_chats`): the core's tombstone answers the snapshot read
	 * with 404 `session_temporary_deleted`. The pane then paints the temporary
	 * tombstone rather than the generic "no longer on this machine". Optional and
	 * absent on every other path, which is the generic notice.
	 */
	temporaryDeleted?: boolean;
	/**
	 * True when the conversation is `missing` because the device that owns it no
	 * longer lets this one view it (403 `remote_view_denied`).
	 *
	 * It shares `missing` rather than standing beside it, so every reader that
	 * already stands down for a conversation it cannot have (the composer, the
	 * working claims, the history slot) stands down here too. Two things differ:
	 * the notice names the reason, and its action is `retry`, because the owner
	 * can grant access again. The next connection clears both flags.
	 */
	accessEnded?: boolean;
	/** The painted conversation, durable and live, oldest first. */
	transcript: TranscriptState;
	/** Older durable rows are being fetched. */
	loadingOlder: boolean;
	/**
	 * The last "load earlier" ask, from ANY caller, failed - and nothing has been
	 * applied since.
	 *
	 * THE FAILED ROW HAS ONE OWNER, and it is this hook (loader-continuity R2).
	 * The scroll pump used to keep its own `failed` state, set from `!ok`, so it
	 * could only ever see its own asks and it read "someone else is loading" and
	 * "the session changed in flight" as failures: a healthy conversation painted
	 * the red "Could not load earlier messages" row, while a REAL failure from the
	 * align fetch, the jump walk or the mentioned-files scan never reached it.
	 * Set on a `failed` outcome from any caller; cleared by any `applied` outcome,
	 * by `/clear`, and by a session switch.
	 */
	olderFailed: boolean;
	/**
	 * How many `subagent_start|subagent_progress|subagent_end` events this viewer
	 * has seen for each child, keyed by job id (`docs/run-sidebar.md` § 5.3).
	 *
	 * A PULSE, not a transcript: the child's own transcript is a file on disk, and
	 * this is the parent stream's signal that something about a child changed —
	 * emitted at tool-batch boundaries and never per stream delta
	 * (`harness/types.py:1580-1591`), which is exactly the boundary the file is
	 * written at. A reader that wants the child's newest rows therefore needs a
	 * counter it can watch, and the counter must be part of the view because the
	 * renderer cannot observe an event the stream has already consumed.
	 *
	 * Seeded from the snapshot's own `live_events`, so a viewer that JOINS a turn
	 * in flight starts with the beats already recorded rather than at zero — a
	 * counter that began at zero for a child that had been working for a minute
	 * would make the first refetch look like the first change.
	 */
	subagentPulses: Readonly<Record<string, number>>;
	/**
	 * Call ids whose FIRST label read is still in flight.
	 *
	 * A viewer that joins a turn in flight is handed settled rows with no
	 * arguments (the seed keeps only each call's `tool_execution_end`), and the
	 * row's object column then falls back to the first line of the call's OUTPUT
	 * (`outputFallbackLine`). That stand-in is right for a call that truly has no
	 * arguments to find, but on the first frame of an open it is wrong for almost
	 * every row: the arguments are one `/history` read away, so the operator saw a
	 * run of `bash … {"text": 200, …` rows that corrected themselves only later.
	 * While a row's id is in here the row renders the column EMPTY instead. The
	 * id leaves when the walk's FIRST request settles - answered or failed, which
	 * is the moment "a read is in flight" stops being true - or after
	 * `LABEL_HOLD_MAX_MS` if that request never answers at all, whichever comes
	 * first. After that the stand-in comes back exactly as before, while the
	 * retries that are still running fill the row's label in when they land.
	 *
	 * First attempts for the CONVERSATION only, not per mount: a retry must not
	 * blank a stand-in the reader has already seen, and neither must a switch back
	 * to a conversation whose rows were painted before (round 1, QA Q1).
	 */
	labelPending: ReadonlySet<string>;
	/**
	 * The ids whose HOLD a refusal ended, and whose MARK therefore stands in its place.
	 *
	 * WHY IT IS NOT A HOLD (round 4). A walk that spends `LABEL_GAP_ATTEMPTS` attempts
	 * on failures stands down having named nothing, and at that instant the rule has
	 * no hold to justify: no read is in flight for these calls any more (term (a)),
	 * and asking term (b) - "a durable round ending can still name it" - holds them to
	 * the backstop, which measured 25 182 ms of blank-then-mark on the app (review
	 * round 3's Q-2 route) where main settles in ~188-324 ms.
	 *
	 * WHY IT IS NOT A RELEASE EITHER. The two routes that reach that stand-down are
	 * indistinguishable at the moment of the decision. A permanently refusing owner
	 * means no read can ever name these calls, so their stand-in - the first line of
	 * the call's OUTPUT - is the truth, and main is right to paint it. An owner that
	 * refuses now and answers at the next round ending means a read IS coming, and a
	 * row that stated the output in the meantime is the operator's reported symptom,
	 * exactly: `26 stand-in frames -> command`, output text on screen from 125 ms to
	 * 4 790 ms, measured on this branch's own rig when the release was taken at the
	 * stand-down.
	 *
	 * SO THE REFUSAL CHANGES WHAT THE ROW SHOWS WHILE THE QUESTION IS OPEN, not which
	 * of the two answers it guesses. The hold ends - the row is no longer owed a
	 * blank - and the MARK takes its place: one glyph meaning "a value belongs here
	 * and is not known yet", which states no fact and therefore cannot be the wrong
	 * one. It has THREE exits, and the third is the one easiest to reason wrongly about:
	 * (1) a later read that names the call gives the command; (2) a RELEASE EVENT at
	 * which the rule no longer owes the row - `releaseLabelPending` prunes the mark by
	 * the same `labelOwed` predicate that releases the hold - gives the stand-in; and
	 * (3) the backstop's own deadline gives the stand-in too, for a conversation whose
	 * reads never settle. The turn's own ending is NOT a fourth exit: nothing is keyed
	 * to it, and it clears a mark only through (2), at the next release event - which is
	 * what the refused-plus-round-ending arm measures, the stand-in at ~4 s rather than
	 * at the bound. Nor is it a licence to release early: a round ending is exactly
	 * where the retry that names these calls is issued from, and while that retry is out
	 * the row is owed a read again (term (a)), so the retry's own answer - command or
	 * stand-in - is what the reader gets.
	 *
	 * THE MARK ARRIVES AT THE RELEASE rather than after `LABEL_HOLD_MARK_MS`: the hold
	 * it replaced is already over, so there is no blank left for a clock to age, and
	 * the reader gets the cue in the frame the refusal was learned (measured 123 ms
	 * against the 25 182 ms the hold cost). That timing is a DESIGN decision this
	 * branch's coder took on the manager's instruction and handed to the designer
	 * (design round 4): the mark's own design - one static textless glyph, `--lo-ink-dim`,
	 * no motion, no count, no output text, `title` suppressed - is unchanged.
	 */
	labelMarked: ReadonlySet<string>;
	/**
	 * Whether a held column should show the LATE-HOLD mark instead of nothing.
	 *
	 * A blank cell cannot tell the reader that an answer is coming, and on this bound
	 * the blank can last as long as a read does (design round 2, D6). Two seconds
	 * into a hold - long enough that a merely slow read has answered
	 * (`LABEL_HOLD_MARK_MS`) - the held cells paint a static, textless, DIM mark: no
	 * motion, no count, no output text, and it resolves to the command or to the
	 * stand-in exactly as the blank did. One flag for the batch rather than a clock
	 * per row: the hold is armed per batch, and per-row ink on the first frame is
	 * what D3 declined.
	 */
	labelHoldLate: boolean;
};

/** The shared empty `labelPending`, so an unchanged view keeps its identity. */
const NO_LABELS_PENDING: ReadonlySet<string> = new Set();

/** The shared empty `labelMarked`, for the same reason. */
const NO_LABELS_MARKED: ReadonlySet<string> = new Set();

/**
 * `set` without `drop`, keeping its IDENTITY when nothing was removed.
 *
 * The view is committed on every page, and a set that is rebuilt unconditionally
 * re-renders the pane for a release that released nothing. Returning the same
 * reference is what tells React the answer did not change.
 */
function withoutLabels(
	set: ReadonlySet<string>,
	drop: Iterable<string>,
): ReadonlySet<string> {
	let left: Set<string> | null = null;
	for (const id of drop) {
		if (!set.has(id)) continue;
		left = left ?? new Set(set);
		left.delete(id);
	}
	return left ?? set;
}

export type CanonicalSessionHandle = CanonicalSessionView & {
	/**
	 * Read the latest accepted stream cursor directly from `receiptRef` without
	 * forcing React state commits when only the receipt moved.
	 */
	getReceipt: () => DesktopStreamCursor | null;
	/**
	 * Fetch the page of durable rows before the oldest painted one.
	 *
	 * Resolves `true` when a page was applied and `false` when the request
	 * failed or there was nothing to ask for. It never rejects: the rows already
	 * painted stay correct through a failure, so this is not exceptional
	 * control flow. The boolean exists because scroll-driven paging has to bound
	 * its own retries, and a caller that cannot tell success from failure either
	 * retries forever or never.
	 */
	loadOlder: () => Promise<boolean>;
	/**
	 * The same ask as `loadOlder`, answering WHAT HAPPENED rather than whether a
	 * page was applied. `loadOlder` is `outcome.kind === "applied"` of this. New
	 * callers that must tell a failure from a lost race use this one.
	 */
	loadOlderDetailed: () => Promise<LoadOlderOutcome>;
	/**
	 * Lazily hydrate one server-projected `collapsed_segment` span (`[spanStartId..spanEndId]`)
	 * or fetch its next chunk (`afterId`) via `sessions.historySpan`. Single-flight per
	 * span+cursor and fenced against session/view switches; rejects on transport error so
	 * the bar can render an inline Retry control without collapsing.
	 */
	expandSpan: (
		spanStartId: string,
		spanEndId: string,
		afterId?: string,
		onBeforeCommit?: () => void,
	) => Promise<DesktopHistorySpanPage | null>;
	/**
	 * Fetch a condensed history window centered on `aroundId` (`sessions.history`
	 * with `aroundId` + `condensed: true`) so Find / Jump can reach an interior
	 * row buried inside an unhydrated `collapsed_segment` or off-page without
	 * walking every older page. Returns `true` when entries were spliced.
	 */
	loadAround: (aroundId: string) => Promise<boolean>;
	/** View-only clear (the `/clear` contract): nothing is deleted. */
	clearView: () => void;
	/**
	 * Paint a model the user chose, before the owner's frame confirms it.
	 *
	 * Optimistic registration, the shape `feat/submit-latency` (#118) uses for a
	 * sent message: the renderer paints its own intent immediately and reconciles
	 * against the authoritative frame rather than waiting for it. Deliberately a
	 * value the VIEW carries rather than a mutation of `frontend`, so a consumer
	 * that ignores it keeps seeing the owner's truth.
	 */
	paintPendingModel: (model: CanonicalModel) => void;
	/**
	 * Drop that paint without confirming it — the owner refused, or the call
	 * itself failed before any owner saw it.
	 */
	clearPendingModel: () => void;
	/**
	 * Paint a renderer-local line (a command receipt, a refusal, a hint). It
	 * is not history and never reaches the backend; it exists so a slash
	 * command's answer lands where the user typed it.
	 */
	addNote: (text: string, level?: "info" | "warning" | "error") => void;
	/**
	 * Re-arm this session's stream and history read.
	 *
	 * The action behind the failure state's Retry, and the reason that state is
	 * actionable rather than terminal: the transport failures this hook recovers
	 * from are almost always a backend being replaced underneath it, so the same
	 * subscription that just failed is expected to succeed a moment later. Does
	 * nothing when the session has no stream owner (a different session was
	 * opened, or this one unmounted).
	 */
	retry: () => void;
	/**
	 * Repaint this conversation from authoritative history.
	 *
	 * The action behind the live-update banner's "Reload from history" control.
	 * It re-opens the subscription WITHOUT a receipt cursor, which is what makes
	 * the backend answer with a complete snapshot instead of resuming after the
	 * frames the stream already dropped (`resync`'s own note). The snapshot is
	 * then the frame that proves the view current and clears the banner; a
	 * client-side clear at press time would take the notice away before anything
	 * had repainted, which is the claim the banner exists to refuse.
	 *
	 * Echo rows and the composer's `sendUnsettled` survive because the repaint
	 * MERGES: the snapshot's page is applied over the transcript the pane already
	 * holds (`applyHistoryPage`, durable rows win by id), and the draft row that
	 * carries the send lives in the store, which this action never touches.
	 */
	reloadFromHistory: () => void;
	/**
	 * Ask for the authoritative history read again, now.
	 *
	 * The action behind the older-history slot's "Try again" while hydration is
	 * UNPROVEN (the slot's `unproven` arm): the pane holds rows, `has_more` says
	 * the end, and no read has proven that end yet, so the reader gets one
	 * control that re-asks the same read the cold open fired.
	 *
	 * Deliberately NOT `retry` (that re-arms the stream as well - a heavier
	 * repair than this question needs) and not `loadOlder` (that pages back from
	 * a cursor; an unproven transcript has none). It fires the walk a cold open
	 * fires - with the same generation guard and the same request budget - and
	 * does nothing once a page has proven hydration, because then the arm it
	 * serves is no longer on screen.
	 */
	rehydrate: () => void;
	/**
	 * Read this session's history TAIL once, apply it, and say whether the page
	 * carried the outcome of the pass that STARTED at or after `since` (epoch ms).
	 *
	 * `since` is the pass's own instant, taken from the receipt that scheduled the
	 * read, and it is what makes the read's answer about THAT pass: an unscoped
	 * "the page carries a compaction row" reported success on any session the user
	 * had compacted before, which skipped the schedule's own backstop exactly in
	 * the repeat case it exists for (review round 3, R3-2/Q8).
	 *
	 * `epoch` is the view's epoch when the read was scheduled
	 * (`TranscriptState.viewEpoch`). A `/clear` inside the window bumps it, and a
	 * page that arrives afterwards is discarded rather than repainting rows the
	 * user had just emptied — a scheduled read must not reverse an explicit
	 * command (U11/Q7/R3-7).
	 *
	 * WHY THIS EXISTS AT ALL (UX round 2, U6 = QA round 2, Q2). A DECLINED
	 * `/compact` leaves a durable `compaction_refused` row and emits NO events
	 * (`serving.py::_record_compaction_refusal` appends it and calls `_notify()`,
	 * which publishes busy/pending-gate/projection state rather than a transcript
	 * delta), so a pane that never reads history again never learns the pass did
	 * not run: the composer empties and nothing takes its place — and there is no
	 * dialog to close either, because this change deleted it. Both review rounds
	 * measured the same thing (zero `/v1/desktop/sessions/*` reads in the 12-60 s
	 * after the command) and the row DOES paint on the next read, so the missing
	 * half is the read itself.
	 *
	 * `true` means the outcome is on screen now, which is the caller's cue to stop
	 * asking; `false` covers "nothing there yet", "the read failed" and "that is no
	 * longer the session on screen", which are the same answer to a bounded
	 * schedule. Deliberately NOT `loadOlder` (that pages back from the oldest
	 * painted row) and deliberately not `retry` (that re-arms the stream as well,
	 * which is a heavier repair than this question needs).
	 */
	refreshTail: (since: number, epoch: number) => Promise<boolean>;
	/**
	 * Whether an authoritative page for THIS session is still owed.
	 *
	 * The composed fact the composer band's loading state and the transcript
	 * pane's own hold are both claims about, and neither half of the view states
	 * it alone. `hydrated` answers "has a page been applied for this session",
	 * which a pane with NO session answers "no" to forever: a New chat is a
	 * staged DRAFT, the stream is deliberately off until the user's first send
	 * creates a session, so that answer describes a wait that is not happening.
	 * Both readers waited on it: the band showed the hydration skeleton in place
	 * of the greeting and the suggestion chips, and the pane held
	 * `Loading conversation…` and its shimmer above the splash the band had
	 * restored - two contradictory claims on one screen.
	 *
	 * Both readers are claims this hook composes once: `enabled`/`sessionId` are
	 * "there is a stream that owes us a page", `isSession` is the caller's answer
	 * to whether that id is a SESSION's, and `hydrated` is "a page has been
	 * applied". The rule lives here, and it is said once:
	 *
	 *   - `enabled`/`sessionId` are "there is a stream that owes us a page". A
	 *     draft has neither, and a caller that holds the stream off on purpose
	 *     must not strand the composer in a wait that can never end. That trade
	 *     is deliberate and it runs the OTHER way too: a disabled stream means
	 *     "nothing owed", including for a session that already has rows, so a
	 *     caller that backgrounds a stream it could resume must not read this
	 *     field as "there is nothing here" and paint the empty-conversation band
	 *     over rows that had simply not arrived. Both call sites pass
	 *     `Boolean(sessionId)` today, so no caller is in that state - the
	 *     sentence is here for the one that would be.
	 *   - `isSession` is the caller's answer to "is that id a SESSION's?", the one
	 *     fact this hook cannot derive - a NEW chat's draft now has a stream of
	 *     its own (`sessions.draft`'s minted id, the bridge that holds the warm)
	 *     and the two ids have the same shape. A draft's subscription is not a
	 *     page anyone is waiting for: no conversation exists yet, so the pane
	 *     keeps its empty state until the send creates one (UX round 1, U1: the
	 *     pane held `Loading conversation…` over that state for the ~200 ms the
	 *     draft's first frame took). Until drafts could warm, `enabled` was false
	 *     for them, and this term is what keeps that answer once the pane holds a
	 *     draft stream.
	 *   - `hydrated` stays false for a session whose stream failed, so a real
	 *     conversation whose cold history is in flight (or whose read failed)
	 *     keeps waiting instead of asserting it is empty over rows that had
	 *     simply not arrived (design D7).
	 *
	 * Deliberately NOT a redefinition of `hydrated`: that field's scope is a page
	 * that exists, and a reader of it must keep reading it that way.
	 */
	awaitingHydration: boolean;
};

const TERMINAL_EVENTS = new Set([
	"agent_end",
	"agent_start",
	"provider_start",
	"steering_delivered",
	"turn_end",
	"turn_start",
]);

/**
 * How long an unconfirmed model paint is worth keeping.
 *
 * The cold path measures 1.1-4.2 s, so this is well past any real switch — its
 * job is the case where the confirmation never arrives at all (a dropped frame
 * on a stream that did not report a gap). Without it the band would keep a
 * "not yet confirmed" mark for the rest of the session, which is a claim about
 * the present that stops being true the moment the wait it describes is over.
 */
const PENDING_MODEL_TIMEOUT_MS = 15_000;

/**
 * How many times a stream that cannot be (re)established is retried, and the
 * delay before each one.
 *
 * WHY a schedule this wide, when the previous code retried ONCE. The failure
 * this replaces was a desktop token rotation during an IN-PLACE backend
 * restart: the relay is rebuilt by main, so a retry is the entire recovery -
 * but the old code only retried when it already held a receipt cursor, and a
 * stream that never opened has none, so the consumer sat at "connecting"
 * forever and the only cure was restarting the app.
 *
 * The budget has to outlast the restart it is racing. `restart()` disposes the
 * old relay, waits up to 10s for the process to exit, sleeps 2s, and only then
 * starts a backend that reports healthy after another ~1-4s, so the stream can
 * be refused for ~12-16s. These six delays sum to 23.5s plus per-attempt
 * latency, which covers it with room to spare; they are capped at 8s so the
 * last probes do not walk out to a minute. Exhausting them is not a silent
 * stop: the view lands on `unavailable` with the reason and a Retry the user
 * can press.
 */
const STREAM_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 8000];
const STREAM_MAX_ATTEMPTS = STREAM_RETRY_DELAYS_MS.length;

/**
 * How long one connection may go without its first `snapshot` before the pane
 * stops waiting for it.
 *
 * WHY THE PANE NEEDS ITS OWN BOUND. The click used to spend a `sessions.get`
 * guard read, and that read's 20 s deadline was - by accident - the only thing
 * that ended an open against an owner that accepts the connection and then says
 * nothing (the `SIGSTOP` case: the desktop plane acquires the session bridge
 * BEFORE it answers the stream's headers, so the subscription neither errors nor
 * opens). With the read gone the stream is the open's only signal, and a stream
 * that never speaks raised no `error`, no `end` and no frame: the pane sat on
 * "Loading conversation..." indefinitely, measured at +20 s, +40 s and +75 s by
 * design round 1 (D1). Main's relay does end a silent socket at 45 s, but the
 * browser transport has no such watchdog and the renderer must not depend on
 * which transport it runs over, nor on the backend bounding its own reads.
 *
 * 60 s is a fallback ceiling for a cold owner still binding its initial snapshot
 * (healthy opens paint in milliseconds and never wait on it; `sessions.message`
 * normally answers with a `queued` receipt before this). It is per CONNECTION,
 * not per open: the retry schedule
 * above handles connections that fail fast (a restarting backend), and each
 * retry re-arms this bound, so a flapping backend is still owned by that budget
 * rather than cut short here. Firing it lands on the same `unavailable` state
 * and the same lost-connection sentence and Reconnect control the exhausted
 * retry budget does - no new copy, one way out.
 */
export const STREAM_SNAPSHOT_DEADLINE_MS = 60_000;

/**
 * How long after the snapshot bound fires the pane asks ONCE more by itself.
 *
 * The bound is terminal so that a frozen owner costs one bounded wait and not
 * minutes of retries. But an owner that was only stalled (a long synchronous
 * tool step, then the loop answers again) left the pane on "Lost the connection"
 * until the user pressed Reconnect, although the conversation was answering
 * again: design round 2, D5, measured 19 s of a live runtime with nothing
 * re-checking, where the tree before the bound self-healed. One silent re-check
 * is the smallest thing that restores that: the same `reopen` the Reconnect
 * control runs, fired once. While it runs the pane shows the ordinary
 * "Loading conversation..." state rather than the notice - it IS connecting
 * again, and saying so is honest - and a snapshot paints the rows (measured on
 * the built app, owner resumed at +23 s: notice at +21.5 s, loading at +30 s,
 * rows at +33 s, no press). If that connection also stays silent, its own bound
 * lands on the same notice and nothing asks again - the budget is exactly one
 * extra connection per stall, re-earned only by a snapshot.
 */
export const STREAM_SNAPSHOT_RECHECK_MS = 10_000;

/**
 * THE PEER AVAILABILITY WAVE'S CLIENT BOUND.
 *
 * A declared read may be answered `building`; the owner's own wait for a
 * cold index is 4 s INSIDE that hop, and the contract's answer for a failed
 * wave is a bounded `unavailable` beside the reconcile correction. Core can
 * still answer a literal `building` while its failed latch suppresses the
 * completion wake (real slow-owner reproduction, 2026-10-13: building at
 * +4.01 s, no wake, explicit later retry after real ready succeeded), and the
 * renderer cannot see that latch. So after a `building` ANSWER the wave gets
 * one client bound: if no ready fact arrives within it, the transcript states
 * the truthful unavailable (`journalSourceUnavailable`) and only a real ready
 * answer or the user's own retry path clears it. This is a statement, never
 * a re-read - the repair loop is wake-driven and this timer dispatches
 * nothing.
 */
export const PEER_SOURCE_WAVE_BOUND_MS = 10_000;

/**
 * Delay before retry number `attempt` (1-based). Past the end of the schedule
 * the last delay repeats, so a caller that counts wrong cannot wait forever.
 */
export function streamRetryDelayMs(attempt: number): number {
	const index = Math.max(1, Math.min(attempt, STREAM_RETRY_DELAYS_MS.length));
	return STREAM_RETRY_DELAYS_MS[index - 1] ?? 8000;
}

/**
 * How many times a failed `/history` reconcile is retried before it is
 * surfaced.
 *
 * A failed reconcile is survivable while durable rows are painted - they stay
 * correct - which is why the old code discarded the rejection. It is NOT
 * survivable on an empty transcript: that is precisely the case where the
 * history read is the only thing that can tell an empty conversation from one
 * whose rows are still in flight, and the read failing left the app asserting
 * "empty" over a conversation with hundreds of rows. So the retry is bounded
 * and its failure is published rather than swallowed.
 */
const HISTORY_RECONCILE_ATTEMPTS = 3;

/** Flush cadence when no animation frame arrives (hidden window). */
const HIDDEN_FLUSH_MS = 250;

/*
 * The frame size above which the stream's own `JSON.parse` earns a mark pair.
 *
 * WHY A GATE RATHER THAN A MARK PER FRAME: a live stream delivers one frame per
 * token, each a few hundred bytes, and a mark pair per token would flood the
 * timeline with entries that answer nothing the flush measure beside it does
 * not already answer. The frames this lane is about are the OPEN pages — the
 * S3 fixture's snapshot is ~130 KB in one record — so a threshold far above a
 * token frame and far below a page keeps the marks that matter and nothing
 * else. 32 KiB is two orders of magnitude above a token frame and a quarter of
 * the smallest page seen on the remote lane (134 KB).
 */
const OPEN_PARSE_MARK_MIN_BYTES = 32 * 1024;

/**
 * How many unlabelled calls the retry bookkeeping remembers.
 *
 * Evicted oldest-first, so the entries that go are the ones nothing has asked
 * about for longest. Generous against any real seed — the owner caps its own at
 * 100 ends — and it exists only so a pathological session cannot grow the map
 * without bound.
 */
const LABEL_GAP_MAX_TRACKED = 512;

/**
 * The events after which a round's tool rows are IN the durable transcript.
 *
 * The runtime appends a round's assistant row and its tool results as the round
 * closes, so these are the only moments at which reading history back can learn
 * a call's arguments that a mid-turn seed could not carry. Deliberately NOT the
 * whole of `TERMINAL_EVENTS`: `agent_start` and `provider_start` are the same
 * set's other members and mark nothing durable at all.
 */
const DURABLE_ROUND_ENDINGS = new Set(["turn_end", "agent_end"]);
/**
 * Reads one settled job may owe before the pane stops asking for its result
 * row. Three, because Core can advance the cursor for the music record or spend
 * row written just before the `job_result` row, so the first read may land
 * before the row is durable; the next cursor move (the row itself) asks again.
 */
const JOB_RESULT_READ_ATTEMPTS = 3;

/**
 * How many read-backs one unlabelled call is worth.
 *
 * The first read usually closes the gap for a call whose rows had already
 * landed; the second catches one that was still running at the join. Past that,
 * the call has no arguments anywhere to find — a plan the harness rejected
 * emits no start and leaves no assistant row — and a permanent retry would buy a
 * history page per turn for the rest of the conversation to learn nothing.
 */
const LABEL_GAP_ATTEMPTS = 2;

/**
 * How many durable rows the SETTLE path may read back per conversation.
 *
 * A settle's read is SPECULATIVE, and it is the only read in this file that is:
 * the runtime appends a round's assistant row and its tool results together, so
 * a call that has just settled may belong to a step that is still open, and the
 * row the read is looking for does not exist yet. The read is still worth
 * taking - for a single-call step it is the row behind the paint, and it is what
 * makes the ordinary case right in the first frame - but it must not cost the
 * call its retry budget, which is spent at a durable round ending where a read
 * can always succeed (see `settled` and the retry path in the flush). What is
 * left to bound is the waste, and `LABEL_GAP_ATTEMPTS` cannot bound it because a
 * settle is not charged there: this is the whole of the speculative path's
 * allowance - one `RECONCILE_WALK_MAX_ROWS` walk per conversation, spent a tail
 * page at a time when the frame states its call's start (see the floor the
 * settle's own `started_at_epoch` feeds), and never spent again inside one
 * renderer. Review round 1, R2.
 */
export const LABEL_SETTLE_ROWS_MAX = 500;

/**
 * How many durable rows one reconcile is allowed to read back in total.
 *
 * The read walks BACKWARDS in pages until a fetched page overlaps the row the
 * snapshot painted, so the bound is on the WALK rather than on one request: a
 * page of `RECONCILE_TAIL_ENTRIES` rows that does not reach back to the
 * snapshot's newest row is exactly the case a single read cannot close. Past
 * this the reconcile stands down — the route has no forward cursor, so a wider
 * absence cannot be closed from this side at all and is the owner's to fix in
 * the snapshot it publishes.
 */
export const RECONCILE_WALK_MAX_ROWS = RECONCILE_TAIL_MAX_ENTRIES;

/**
 * How many `sessions.history` REQUESTS one reconcile walk may make.
 *
 * A second bound on the same walk, because the row bound only bounds a route
 * that fills its pages. `rows` grows by what a page actually returns, so an
 * owner that answers a request for 100 rows with 1 row and `has_more: true`
 * costs five hundred sequential requests before the row bound is reached — the
 * walk's cost would be the server's to choose rather than ours. Six is above
 * every shape the row bound can produce when pages are full (500 rows in
 * `RECONCILE_TAIL_ENTRIES`-sized pages is five), so it never bites the honest
 * case and always stops the dishonest one. Round 1, R4.
 */
export const RECONCILE_WALK_MAX_REQUESTS = 6;

/**
 * The longest a first-paint label hold may last, in milliseconds.
 *
 * SET FROM THE TRANSPORT'S OWN BOUND FOR THIS OP, NOT FROM A COMFORT NUMBER.
 * The hold leaves a row's object column EMPTY so the first frame cannot show a
 * call's output where its command belongs (see `labelPending`), and the only
 * question this constant answers is "when is a read that has not answered no
 * longer in flight?" - which nothing in this file can know, and the transport
 * can: `desktopRequestTimeoutMs("sessions.history")` is the deadline the
 * renderer itself aborts that request at (`desktopRequestDeadlineMs`'s 20 s
 * control bound plus `DESKTOP_DEADLINE_MARGIN_MS`). A cap at or below it fires
 * while a legitimately slow read is still running and paints the stand-in
 * anyway - the operator's own flash, reintroduced by the backstop that exists to
 * prevent it.
 *
 * MEASURED, both ways: a 3 s cap painted the stand-in for 66 ms before a 3.07 s
 * page landed (design round 1), and both the base and the previous head showed
 * stand-ins ahead of a 6 s page (360 frames each: reviewer and QA). A 2 s cap
 * would be worse. So the number here is the transport's, and the hold itself is
 * normally ended by the ANSWER rather than by the clock.
 *
 * IT BOUNDS ONE ATTEMPT, AND IT IS RE-ARMED PER ATTEMPT (round 2, U4; round 3,
 * Q-4). The transport's deadline is what turns a wedged invoke into a rejection -
 * the sentence that used to stand here claimed the opposite of what `withDeadline`
 * does (round 2, n3). Round 3 measured that this paragraph described code which
 * did not exist: the effect was a single shot armed once per batch, so it painted
 * the stand-in WHILE A READ WAS IN FLIGHT - 26 rows showing the call's OUTPUT from
 * 25 124 ms with the read issued at 20 005 ms still running, a 4.97 s window of the
 * wrong text - and the wedge ended at 25 159 ms, 5.2 s into attempt two's own
 * window. The effect now defers to the read it is waiting for: while anything held
 * is in flight it re-arms, and it fires only when nothing is.
 *
 * WHAT THAT COSTS, MEASURED ON THE BUILT APP rather than reasoned from the
 * constants (round 3's own rig, re-pointed at this head; `--history-mode never`,
 * 80 s, stride 2). The owner accepts `/history` and never answers, so the wire is
 * read #1 at 0 ms and read #2 at 20 004 ms (attempt one ended by the transport's
 * own 20 s bound) and nothing after: attempt two ends at 40.0 s, which is this
 * band's two attempts spent, and the walk stands down. The column is blank
 * 123 -> 2 126 ms, carries the mark from 2 126 ms, and releases the stand-in at
 * **50 126 ms** - two of these windows, the second fire finding nothing in flight.
 * The previous head measured **25.0 s** here and `main` **3.2 s** (round 3, Q-4).
 *
 * SO ~50 s IS THE WORST CASE, and it is the number this paragraph used to assert
 * as a claim: round 3 refuted it against the old effect, where it would have needed
 * two arming events and the arm produced one. It is the same arithmetic the fix
 * makes true - one window for the re-armed fire, plus the last attempt's own
 * deadline inside it - and it buys the window in the sentence above: the app never
 * states a call's OUTPUT as the row's identity while a read is out for that call.
 * The mark stands through the whole of it, so a reader is not left looking at an
 * unexplained blank column; what is long is not unstated, which is the point of
 * `LABEL_HOLD_MARK_MS`.
 *
 * WHAT IT TRADES, stated rather than implied: against an owner that accepts
 * `/history` and never answers, rows stay objectless until the transport gives
 * up at this same bound, instead of for 3 s (round 1's design D1 / QA Q3 read
 * the opposite trade as the honest one for a wedged owner; the operator's
 * 2026-09-25 decision reverses it, because a hold cut short by a clock is the
 * exact screen the report is about, while a hold bounded by the transport is a
 * read that is still genuinely in flight).
 *
 * `LABEL_HOLD_MARK_MS` below is the other half of the same problem for a read that
 * IS still in flight, and round 4 makes one case of its own: a hold that ends in a
 * REFUSAL becomes a mark immediately rather than after that window.
 */
export const LABEL_HOLD_MAX_MS = desktopRequestTimeoutMs("sessions.history");

/**
 * How long a held column stays BLANK before it shows the late-hold mark, in
 * milliseconds.
 *
 * Design round 2's D6, and its number: a blank cell cannot tell the reader an
 * answer is coming, while the stand-in is a wrong fact and a spinner is motion the
 * round declined. Two seconds is late enough that a merely slow read - the repo's
 * own read figure is 0.5-1.5 s - has answered and painted its command, so the mark
 * appears on the reads that are actually worth a cue and not on the ones that were
 * about to land. The cost, stated: a read answering in 2.0-2.5 s paints the mark
 * and then the command 100-500 ms later, one extra state on a row that was
 * going to change at that instant anyway.
 *
 * MEASURED ON THE ARMED TREE, not inferred from the constant (design round 3,
 * § 2): arrival at 2 004 / 2 006 / 2 007 / 2 022 / 2 026 ms from the hold batch
 * across five panes, and 0 marks on a 1 500 ms read whose hold ended at
 * 1 566 ms. The threshold was re-decided at that point and kept: raising it to
 * 3 000 ms would leave the reported case - a 3.0 s page - unmarked for the whole
 * hold, which is the case D6 was raised against.
 *
 * THE NUMBER WAS DEAD UNTIL ROUND 3 (D7): the flag it feeds had no writer, so the
 * constant was read by nothing at all. `labelMarkEffect` below is what reads it.
 *
 * ROUND 4 GIVES IT A SECOND, EARLIER READER, AND THAT TIMING IS THE DESIGNER'S
 * SURFACE RATHER THAN THIS FILE'S. When a walk stands down on a REFUSAL - the read
 * path refused and named nothing - the hold does not survive to be aged by this
 * clock: it ends, and the MARK takes its place in the same frame (measured 123 ms,
 * against 25 182 ms for holding to the backstop). The reader gets a cue promptly
 * instead of a blank column for 25 s, and no call's OUTPUT can be painted while a
 * later read may still name it. The mark itself is unchanged - same glyph, same ink,
 * same absence of motion, count and title - so what moved is only WHEN it appears on
 * that route, which design round 4 is asked to judge; see `labelMarked`.
 */
export const LABEL_HOLD_MARK_MS = 2_000;

/**
 * What one reconcile walk is trying to label, when it is a label read at all.
 *
 * - `targets`: the calls this read is FOR (the seed's unlabelled calls plus a
 *   round end's retries);
 * - `order`: every call the seed settled, oldest first, INCLUDING the ones a
 *   page already labelled — the positions `labelTargetsBehind` needs to tell a
 *   target older than what was read from one the running round has not
 *   written yet;
 * - `every`: `order` and `targets` as one set, the ids a fetched page is
 *   scanned for;
 * - `found`: calls the snapshot's own tail page already named, so the walk
 *   starts knowing how far back that page reached;
 * - `pending`: the ids this walk put in `labelPending`, released when it ends.
 */
type LabelWalk = {
	targets: ReadonlySet<string>;
	order: readonly string[];
	every: ReadonlySet<string>;
	found: ReadonlySet<string>;
	pending: readonly string[];
	/**
	 * Call id -> the epoch MILLISECONDS each call started, from the seed's own
	 * frames (`seedCallStarts`). The walk stops once a page's oldest row predates
	 * the oldest unlabelled target's instant (`pagePassedOldestStart`) — the one
	 * floor that does not depend on finding a turn's opening row.
	 */
	starts: ReadonlyMap<string, number>;
	/**
	 * The targets still waiting at a gate (`seedWaitingComposes`): the only startless
	 * calls whose missing instant does NOT refuse the floor (round 6, R16).
	 */
	waiting: ReadonlySet<string>;
};

/**
 * What a walk leaves behind for `walkTail` to seal against (#876): the record
 * keys of everything it fetched, the oldest entry it reached, whether the journal
 * continues behind that entry, and which of the walk's two seams it reached.
 */
type WalkSeam = {
	keys: Set<string>;
	oldest: { id: string; ts?: number | null; generation?: string } | null;
	hasMore: boolean;
	joined: boolean;
	reachedHeld: boolean;
	echoBeforeMs: number;
};

// An indexed snapshot is already the first page in the walk. Its exact
// exclusive boundary can continue the chain without re-reading that page.
type TailEdge = {
	id: string;
	ts: number;
	generation?: string;
	/** Connection debt exists before a building index publishes a generation. */
	bridge?: boolean;
	continueBefore?: boolean;
};

type HistoryWalkScope = {
	canAdmitPage: () => boolean;
	ownsWork: () => boolean;
	refused: boolean;
};

/** A reconcile that is not a label read: connect to the painted rows and to what the pane held, nothing more. */
const NO_LABEL_WALK: LabelWalk = {
	targets: new Set(),
	order: [],
	every: new Set(),
	found: new Set(),
	pending: [],
	starts: new Map(),
	waiting: new Set(),
};

/**
 * Mounted transcripts, by session, that an optimistic echo can reach.
 *
 * The seam exists because the STORE paints the echo (it is the only place that
 * knows the session id and the admission request id at the same moment, and it
 * must do so before its first `await`), while this hook owns `commitView`. A
 * direct import the other way would make the store depend on React state.
 */
const echoTargets = new Map<
	string,
	(mutate: (state: TranscriptState) => TranscriptState) => void
>();

/**
 * Mounted panes, by session, that can re-read their own canonical snapshot.
 *
 * Exists for one case the stream cannot cover: a mutation made from ANOTHER
 * surface of the app, on a session this window may be displaying. The owner
 * pushes a frame when its own scheduler changes (`_notify_change`), so a live
 * session heals itself - but a COLD session (no runtime) is synthesised from the
 * derived wake index at subscribe time, and nothing pushes when the index moves
 * underneath it. `docs/composer-wakes.md` section 11.6 records that gap for the
 * composer's chip and the run pane's Wakes section: "a cold session's chip does
 * not track the index until re-entry".
 *
 * The Schedules page is the surface that CREATES that situation: cancelling a
 * wake there on a conversation open in the chat pane would otherwise leave the
 * pane asserting a wake that no longer exists, one screen away from the row that
 * just removed it. So the mutation asks the pane to re-read, and the pane does it
 * by re-opening its subscription without a cursor (see the resync in the effect
 * below), which is the only read that re-synthesises a cold snapshot.
 *
 * Keyed by session id and holding ONE entry per session, like `echoTargets`: the
 * pane for a session is a single subscriber, and a later mount (a session switch
 * back) re-registers over the previous entry, whose cleanup is identity-checked.
 */
const resyncTargets = new Map<string, () => void>();

/**
 * What each conversation's label read-back has learned and already paid for.
 *
 * PER CONVERSATION, NOT PER MOUNT, and that is the whole point of it being a
 * module-level map rather than the refs it replaces. A session switch unmounts
 * the pane, so anything held in a ref dies with it and the conversation is met
 * as a stranger on the way back — which is what round 1 measured (QA Q1):
 * switching away from a turn in progress and back re-blanked rows whose
 * stand-in the reader had ALREADY seen, for the length of the re-open read.
 * A row that has been painted once has been painted; only a first paint may be
 * held empty.
 *
 * What it holds, per conversation:
 *
 * - `attempts`: call id -> how many read-backs have been spent on it. The same
 *   bookkeeping the ref held before, now surviving the switch;
 * - `depth`: the deepest a label read has had to go, in rows, so a later retry
 *   starts where the last walk ended instead of re-paying its way down (see
 *   `labelDepth` in the walk below);
 * - `order`: the last snapshot seed's settled calls, oldest first, which the
 *   round-end retry needs to tell "older than what was read" from "the running
 *   round has not written it yet".
 *
 * BOUNDED BY CONVERSATIONS, the same way `paintCache` is bounded by bytes: at
 * most `LABEL_GAP_SESSIONS_MAX` of them are kept, oldest-inserted evicted first,
 * and each conversation's `attempts` is itself capped at
 * `LABEL_GAP_MAX_TRACKED` (evicted oldest-first as it fills). The entry is
 * touched on every use so the conversations in play are the ones retained.
 */
type LabelGapState = {
	attempts: Map<string, number>;
	/**
	 * The ids whose first paint this conversation has ALREADY held empty.
	 *
	 * Its own record rather than a reading of `attempts`, and only ever added to:
	 * `attempts` is the retry BUDGET and an id leaves it the moment the transcript
	 * learns its arguments, which is exactly when the hold has done its job. Keyed
	 * off that map the hold was re-armed for calls whose labels an earlier read had
	 * already FOUND — the same blanking Q1 measured, on a more common path (round
	 * 2, N1; the reviewer reproduced it 3 of 3 targets with one benign live frame
	 * between two mounts, and QA's shipped-app run could not reach it at all).
	 */
	painted: Set<string>;
	/**
	 * The ids a read was IN FLIGHT for when this paint was cached or handed on.
	 *
	 * The paint cache carries the rows and the ids whose object column must stay
	 * empty, and what makes that hold honest is that a read could still answer for
	 * them. At a cache write there is no view to ask, and "held" alone is not the
	 * answer: an id can be held with its budget spent (nothing will ever name it -
	 * the stand-in is the truth) or with a retry already abandoned. So the walk
	 * records here the ids it actually asked for, and only those are carried across
	 * a remount - which is what stops a cached id from sitting blank on a
	 * justification that is no longer true (review round 1, m1).
	 *
	 * ITS LIFETIME IS THE READ'S, NOT THE MOUNT'S (agent review round 3, M2's second
	 * half). A walk drops exactly the ids IT added when it ends - not `clear()`, which
	 * let the settle path's read and a retry for the same conversation wipe each
	 * other's pending ids - and the pane's own tear-down drops the rest of what it
	 * added, because a read abandoned at unmount is not a read the successor mount can
	 * name. The state itself outlives the mount (the map is keyed by conversation), so
	 * nothing else would clear those.
	 */
	inFlight: Set<string>;
	depth: number;
	order: readonly string[];
	/**
	 * Call id -> the epoch MILLISECONDS the call started, from the seed's own
	 * frames (`seedCallStarts`). The walk's floor: see `pagePassedOldestStart`.
	 */
	starts: Map<string, number>;
	/**
	 * The startless calls that are still WAITING at a gate (`seedWaitingComposes`):
	 * the one kind whose missing instant may NOT refuse the floor, and so held per
	 * conversation like the instants themselves.
	 */
	waiting: Set<string>;
	/**
	 * The calls a LIVE settle named, still unlabelled (bounded).
	 *
	 * Their own record rather than a reading of `attempts`, because a settle is
	 * not charged there: it is charged when a durable round ending makes it a
	 * retry candidate, which is the moment a read for it can succeed. Keeping the
	 * ids here is what lets that retry find them at all - a call that settled live
	 * and has fallen out of the seed window is named by nothing else, which is the
	 * gap this path exists to close (review round 1, R1).
	 */
	settled: Set<string>;
	/**
	 * Rows the speculative settle reads have spent, against
	 * `LABEL_SETTLE_ROWS_MAX`.
	 *
	 * Per conversation, like the map above it. A walk the seed or a retry also
	 * needed is FREE - it was happening anyway, which is what makes N settles in
	 * one flush cost one walk - so only a walk a settle ALONE caused is charged
	 * here (review round 1, R2).
	 */
	settleRows: number;
};

const LABEL_GAP_SESSIONS_MAX = 8;

/**
 * How many ids the hold's painted-once record keeps per conversation.
 *
 * Four times the attempt budget, because this one is never pruned by progress:
 * it grows with the conversation's settled calls and is only there to stop a
 * SECOND hold for a row this window has already left empty once. Evicted
 * oldest-first, so what it can still re-hold after 2048 calls is the oldest tail
 * of a very long conversation.
 */
const LABEL_GAP_MAX_PAINTED = 2_048;

/**
 * How many calls' start instants one conversation remembers.
 *
 * The owner caps its own seed at `LIVE_EVENT_END_ROWS_MAX` (100) ends, so this is
 * several seeds' worth of history for the retry path, which needs an instant for
 * calls whose own frames have left the seed. Evicted oldest-first.
 */
const LABEL_GAP_MAX_STARTS = 1_024;

/**
 * How many waiting calls one conversation remembers.
 *
 * Same order of magnitude as the instants it accompanies, and bounded like them
 * because a long turn keeps announcing calls it has dispatched and not started.
 */
const LABEL_GAP_MAX_WAITING = 1_024;

/**
 * The key an absent session id gets.
 *
 * The hook is called with `sessionId | undefined` before a conversation is
 * picked, and that state has no rows to hold: the key is one no owner can mint
 * (session ids are hex), so an absent session shares a single throwaway entry
 * rather than growing one per render.
 */
const NO_SESSION_KEY = "";

const labelGaps = new Map<string, LabelGapState>();

/**
 * The gap state for a conversation, re-inserting it so it is the newest entry.
 *
 * The re-insert is what makes the four-line eviction below an LRU rather than a
 * "first ever seen": a session the reader is moving between stays, and a
 * conversation opened once an hour ago is the one that goes.
 */
function labelGapFor(sessionId: string | undefined): LabelGapState {
	const key = sessionId ?? NO_SESSION_KEY;
	const existing = labelGaps.get(key);
	if (existing) {
		labelGaps.delete(key);
		labelGaps.set(key, existing);
		return existing;
	}
	const fresh: LabelGapState = {
		attempts: new Map(),
		painted: new Set(),
		inFlight: new Set(),
		depth: 0,
		order: [],
		starts: new Map(),
		waiting: new Set(),
		settled: new Set(),
		settleRows: 0,
	};
	labelGaps.set(key, fresh);
	while (labelGaps.size > LABEL_GAP_SESSIONS_MAX) {
		const oldest = labelGaps.keys().next().value;
		if (oldest === undefined || oldest === key) break;
		labelGaps.delete(oldest);
	}
	return fresh;
}

/**
 * Whether the OWNER'S TURN is still running, which is what makes a spent read
 * budget NON-terminal (the rule's second term).
 *
 * IT ASKS THE SESSION'S OWN LIVE STATE, NOT THE NEWEST ROW (agent review round
 * 3, M3). The version this replaces walked the transcript backwards to the
 * newest assistant-or-tool record and asked whether THAT was unsettled. On the
 * conversation this branch exists for, every newest row is a settled tool call -
 * the tail is `tool(done) | assistant(settled) | tool(done) | ... | tool(done)` -
 * so it returned false on a live owner mid-turn, and term (b) could never hold
 * on exactly the route the standing-down walk released: 68 stand-in -> command
 * flips, unmoved across two heads and two independent lanes.
 *
 * `frontend.streaming` IS the fact that question is about, and taking it from
 * here is a second READING rather than a second DEFINITION: the working line's
 * visibility and the pane's `busy` both derive from this one flag
 * (`chat-page.tsx` reads `canonical.frontend?.streaming` into `busy`, which
 * arrives at the transcript as `waiting`), which is why the working line was on
 * screen through the holds this predicate was calling over. It is live for the
 * whole provider call whatever the record list currently holds, and the owner's
 * terminal event settles the flag and the rows together - so term (b) ends when
 * the last thing that could name a call ends.
 *
 * A terminal event for the turn, or a stream that failed, ends it - nothing more
 * can name a call after that, so the release below is prompt.
 *
 * ACROSS A STREAM GAP THE LAST READING IS THE ONE TO USE, NOT THE ABSENCE OF ONE
 * (round 4, M4). `frontend` is nulled on both gap arms - the `gap` frame and
 * `open{gap}` - with the reading the pane was painting kept in `heldFrontend` for
 * exactly that reason, so reading `frontend` alone answered "the turn is over" for
 * the whole ~1.5-4 s of a routine reconnect. Both terms of the rule then failed on
 * one instant: the stand-down ends term (a) by design, and term (b) read false, so
 * `markRefusedTargets` marked the rows and `releaseLabelPending` pruned that very
 * mark by this same predicate in the SAME tick - the refusal's cue added and
 * removed at once, the row settling on the call's OUTPUT, and the reconnect's own
 * snapshot repainting the command afterwards. That is the flip this branch exists
 * to remove, on the app's most ordinary route: the reviewer measured
 * `rowsShowingOutput` 68 with one stand-in frame.
 *
 * WHY THE HELD READING IS THE HONEST ONE HERE RATHER THAN THE CONVENIENT ONE. A
 * gap is not a statement that the turn ended; it is the announcement that receipt
 * continuity broke and an authoritative snapshot is on its way - and a snapshot's
 * own seed is one of the things that can name a call, which is why `firstAttempts`
 * exists. So on the one question this predicate answers ("can something still name
 * this call?") the gap is when the answer is most clearly yes, and the reading the
 * app still holds is the one that says so. The narrower alternative - suppress the
 * release while `status === "reconnecting"` - was rejected because it would state
 * the same fact in a second place and leave this predicate answering a question
 * nobody asked; `heldFrontend` is the pane's own value for the session's state (the
 * readings strip and the destination pickers paint `frontend ?? heldFrontend`), so
 * taking the liveness from the same pair keeps ONE definition of "the turn is
 * running". It is a no-op wherever `frontend` is non-null, because `heldFrontend`
 * mirrors it on every commit that sets one.
 *
 * WHAT IT CANNOT DO: keep a row held past the session's own bounds. A gap that
 * never resolves still ends the hold at `LABEL_HOLD_MAX_MS`, and a terminal event
 * or a stream failure still ends it immediately - the two arms above.
 *
 * WHY IT EXISTS AT ALL (round 2, M3): with only the budget term, a SPENT budget
 * released the row, and a durable round ending that named those calls then
 * repainted them - 24 stand-in -> command flips on a route no shipped case
 * covered. "Spent" is not the same fact as "no round ending can still come".
 */
function turnRunning(state: {
	terminal: string | null;
	failure: unknown;
	frontend: { streaming: boolean } | null;
	heldFrontend: { streaming: boolean } | null;
}): boolean {
	if (state.terminal) return false;
	if (state.failure) return false;
	return (state.frontend ?? state.heldFrontend)?.streaming === true;
}

/**
 * Whether the paint should CLAIM a turn was running.
 *
 * WHY IT IS NOT `turnRunning` ABOVE (UX blocker U6 / QA Q2, #1883 round 1). That
 * predicate answers the LABEL HOLD's question, and its first term is "no
 * terminal event has been seen since" - which is FALSE the instant a turn
 * STARTS: `TERMINAL_EVENTS` includes `turn_start`, `agent_start`,
 * `provider_start` and `steering_delivered`. So `busy: turnRunning(...)` wrote
 * `false` for every turn this pane watched begin, and a cached return painted
 * idle chrome over a running session - a CDP breakpoint at the write read
 * `busy:false` while the UI showed the working line, and a turn started in the
 * mounted pane then left painted no working line for the whole revalidate
 * (3/3; it only worked when the leaving pane had seen the turn through a
 * SNAPSHOT, which clears `terminal`).
 *
 * WHAT IT ASKS INSTEAD is the signal the pane's working line is drawn from,
 * `chat-page.tsx`'s `turnAlive`: `frontend.streaming`, with the held reading
 * across a receipt gap (the same pair `turnRunning` reads last), plus the app's
 * own admitted send, which is the working line's `starting` arm and exists
 * before any owner frame does. A terminal event does NOT end it - the owner's
 * own statement does (a frontend update or the snapshot, both of which carry
 * `streaming`), which is exactly how a turn that finished while the reader was
 * away loses the line in the commit that replaces the rows. A failure ends it,
 * as it does everywhere else in this file.
 */
export function paintTurnBusy(
	state: {
		/*
		 * `terminal` is deliberately NOT part of this type (U6): the label hold's
		 * latch is set by a turn's START, so reading it here is the defect. Leaving
		 * it out makes re-adding that term a compile error rather than a regression
		 * only a rendered frame would catch.
		 */
		failure: unknown;
		frontend: { streaming: boolean } | null;
		heldFrontend: { streaming: boolean } | null;
		/*
		 * THE CLAIM THIS MOUNT WAS SEEDED WITH (`view.paintBusy`), which the snapshot
		 * withdraws in the commit that replaces its rows (agent review round 2, C7).
		 * Without this term a mount seeded from a cached paint has NOTHING to carry
		 * forward: its `frontend`/`heldFrontend` are null until the snapshot lands
		 * (one measured trace puts that wait at a median of ~1.3 s), so a reader who
		 * leaves again inside that window wrote `busy:false` over a running turn —
		 * and the third return painted idle chrome over it. Only a SEEDED claim reaches here as
		 * `true`; the snapshot sets the field `false`, so a withdrawn claim cannot
		 * outlive its answer.
		 */
		paintBusy: boolean;
	},
	/** Whether an admitted send has no answer yet; see `pendingSendForView`. */
	sendPending: boolean,
): boolean {
	if (state.failure) return false;
	if ((state.frontend ?? state.heldFrontend)?.streaming === true) return true;
	// A seeded claim the snapshot has not yet withdrawn. `failure` above already
	// refuted it: a failure is the owner's statement that the turn ended.
	if (state.paintBusy === true) return true;
	return sendPending;
}

/**
 * Whether a call's label is still OWED, which is the question the hold asks.
 *
 * TWO TERMS, and the second is round 2's M3: (a) a call no page has named whose
 * per-call read budget (\`LABEL_GAP_ATTEMPTS\`) is not spent still has a read
 * coming - the page of a walk that stopped short, a retry at a durable round
 * ending, or the next snapshot's seed; (b) a call whose budget IS spent is still
 * owed while the owner's turn is running, because a durable round ending can
 * still name it. Only when the budget is spent AND the turn is over (nothing
 * pending and no round ending still expected) is nothing able to name the call
 * any more - and THAT is the terminal case the stand-in is the truth for.
 *
 * \`labelled\` is the caller's view of what has been named (\`argsByCall\` at the
 * moment of the decision, or the walk's own found set); the budget is read off
 * the shared per-conversation bookkeeping, which is what makes this stable across
 * a remount.
 */
function labelOwed(
	gap: LabelGapState,
	labelled: ReadonlySet<string> | ReadonlyMap<string, unknown>,
	callId: string,
	turnIsRunning: boolean,
): boolean {
	if (labelled.has(callId)) return false;
	/*
	 * TERM (a): A READ IS PENDING FOR THIS CALL - which is the WALK being in flight
	 * for it, not "its budget is unspent". The two differ exactly where round 2
	 * found the hold both too strong (Q-2: the refusing-owner route spent its retry
	 * and stood down with the budget still reading 1 of 2, so nothing but the wall
	 * clock could release it - 25.0 s of blank where the previous code settled in
	 * 198 ms) and too weak (M2: a walk that ENDED left the cache carrying nothing).
	 * A read the walk has stopped making is not pending, whatever the budget says.
	 */
	if (gap.inFlight.has(callId)) return true;
	/*
	 * TERM (b): spent or not, a durable round ending can still name it (M3). The
	 * caller reads it off the session's own live state (`turnRunning`, which asks
	 * `frontend.streaming`) rather than off the newest record, because on the
	 * conversation this rule exists for every newest record is a settled tool call.
	 */
	return turnIsRunning;
}

/**
 * Forget every conversation's label bookkeeping.
 *
 * Exported with the `__` marker for the reason `__resetPaintCache` is: a test
 * that opens the same conversation twice is testing two JOINS, not one join
 * followed by a switch back, and only a test can say which of the two it means.
 */
export function __resetLabelGapBookkeeping(): void {
	labelGaps.clear();
}

/**
 * Register a pane as the place a re-read of this session's snapshot lands, and
 * return the matching unregister.
 *
 * Exported with the same `__` marker as `__registerEchoTarget`, and for its
 * reason: a rule about delivery that a test has to be able to drive against the
 * REAL registry rather than a recorder standing in for it.
 */
export function __registerCanonicalResync(
	sessionId: string,
	resync: () => void,
): () => void {
	resyncTargets.set(sessionId, resync);
	return () => {
		// Only if still ours: a remount for the same session registers before the
		// old effect cleans up, and an unconditional delete would drop the live
		// registration.
		if (resyncTargets.get(sessionId) === resync)
			resyncTargets.delete(sessionId);
	};
}

/**
 * Re-read a session's canonical snapshot, if this window is displaying it.
 *
 * Returns whether a pane took the request. `false` is not a failure: it means
 * no pane holds that session (the common case - the user is on the Schedules
 * page, not in the conversation), so the next subscribe reads the new state
 * anyway. Never queues, unlike an echo: a stale snapshot IS the next frame a
 * pane gets when it mounts, whereas an echo is a paint nothing else can produce.
 */
export function resyncCanonicalSession(sessionId: string): boolean {
	const resync = resyncTargets.get(sessionId);
	if (!resync) return false;
	resync();
	return true;
}

/**
 * The optimistic rows this app has painted, retained until they are RESOLVED.
 *
 * WHAT REPLACED THE ONE-SHOT BUFFER, AND WHY RETENTION IS THE WHOLE CHANGE. The
 * old buffer (`pendingEchoes`) was a delivery queue: an entry was consumed the
 * moment a transcript drained it, which was right while the composer held the
 * user's text across the create hop. It no longer does - the paint happens at
 * the PRESS, before `sessions.create`, and the box empties with it (see
 * `admitChatDraft`) - so a consumed entry would leave the message represented
 * only by one pane's local state, and the three things this change is for are
 * exactly what that cannot survive: the identity flip (a remount), a switch
 * away and back (another remount), and a reload.
 *
 * An entry therefore OUTLIVES its delivery, keyed by the identity the pane
 * shows (`draft:<uuid>` before the create answers, the session id after -
 * `movePendingSendIdentity` re-keys it inside the store's own synchronous block),
 * and is dropped only when the claim is resolved: a mounted pane observes the
 * owner's durable row for that id (`resolveObservedPendingSends`), the user
 * retires a failure, or the draft is abandoned (`discardPendingSends`).
 *
 * DELIVERY STILL MUST NOT DEPEND ON MOUNT ORDER, and it does not: a paint for
 * an identity with no registered transcript is retained rather than dropped, and
 * the first transcript to register drains every retained entry
 * (`__registerEchoTarget`). The difference from the old buffer is only what
 * happens AFTER a drain - nothing is taken, so the next mount seeds the same
 * rows again through `seedPendingSends`, idempotently by record id.
 */

/** Shared by a cloud press and its HTTP attempt. The runner can publish a
 * lookalike before admission returns, including while files are uploading. */
export type CloudSteerReceipt = {
	phase: "preparing" | "sending" | "accepted";
	candidate?: { id: string; accept: () => void };
};

export type PendingSend = {
	/** Set by the new-chat press, before the draft is re-keyed to a session. */
	opening?: boolean;
	/** The press can fall between two live rows, when neither looks active. */
	busy?: boolean;
	/** The identity this entry is addressed by right now. */
	identity: string;
	/**
	 * The admission request id: the row's record id, the id the owner's durable
	 * row coalesces onto (`appendPendingUser`), and what a resolution names.
	 */
	id: string;
	/**
	 * What the row paints. Mutable because the credential seam's substitution
	 * arrives AFTER the paint on the New-chat path (there is no session to store
	 * into before the create answers) and must land on the same row:
	 * `replacePendingSendText` is a splice under the same id, never a second
	 * record.
	 */
	text: string;
	images: TranscriptImage[];
	/**
	 * The document blocks the press uploaded. Carried with the entry for the same
	 * reason `images` is: the row is painted from this entry on every mount, so a
	 * row that lost its files on a remount would show a message short of what was
	 * sent (contract v1 §5).
	 */
	documents: TranscriptDocument[];
	/**
	 * THE CLAIM'S OUTCOME IS KNOWN, and the entry is kept only to keep painting the
	 * row (design review round 1's D1/D2, extended by what the re-shoot measured).
	 * The server's complete read answered the claim NO (`resolveHeldFromServer`),
	 * so nothing is "still going out" - but the row is the message's home and a
	 * later mount re-paints it from `undelivered`, so the entry has to survive.
	 * Every "is a send pending" reader skips settled entries
	 * (`pendingSendForView`); the row readers do not (`seedPendingSends`, the
	 * drain). Without the distinction, a settled entry answered for the NEXT
	 * message sent on the same conversation - it is the oldest entry, so the wait
	 * line anchored to a claim already answered and the rung was withheld from the
	 * whole new flight (measured on the away step: a second message's row on
	 * screen with no line over it).
	 */
	settled?: boolean;
	/** A lost cloud steer reply can still be confirmed by the runner.
	 * Keep the retry row idle and identify exactly which draft it belongs to. */
	unconfirmedCloudDraft?: string;
	cloudSteer?: CloudSteerReceipt;
	/**
	 * THE PRESS'S OWN ANCHOR FOR THE WAIT CLOCK (agent review round 2, R2-5), on
	 * the entry because the entry is what survives every remount: the latch that
	 * first read `draft.submittedAt` is per-mount, so a switch-away inside the
	 * receipt-to-owner gap (which deletes the draft row, `finishDraft`) remounted
	 * with nothing to anchor to and blanked the seconds - the same blanking the
	 * latch's snapshot closed for a single mount. The value is written at the
	 * press, so every reader of the entry sees one number.
	 */
	submittedAt?: number;
	/**
	 * Whoever asked to be told the row reached a transcript. Fires ONCE, at the
	 * first paint - synchronously when a target is mounted, from the drain when
	 * one is not - because that is the moment taking the text out of the box
	 * costs the user nothing (the composer is the only caller that acts on it;
	 * see `admitChatDraft`'s `onEchoPainted`).
	 */
	onPainted?: () => void;
	/** Whether `onPainted` has fired: a later drain must not fire it twice. */
	painted?: boolean;
};

const pendingSends = new Map<string, Map<string, PendingSend>>();

/*
 * What the registry may retain, and WHY THE LIMITS ARE WHAT THEY ARE.
 *
 * This is a retention bound, not housekeeping. An entry holds the user's
 * message text AND its images as base64 (`TranscriptImage`), and it now
 * survives delivery, so a send nothing ever resolves is that content held in
 * renderer memory for as long as the window lives. Resolution is the normal way
 * an entry leaves (the owner's row observed, the user's Edit, the draft
 * discarded); these limits exist for the rows nothing resolves.
 *
 * Per identity: a send paints at most one entry per request id, and the
 * legitimate case for more than one is a retry whose payload the user edited
 * (a new id; an unchanged retry re-paints under the SAME id and replaces its
 * entry). 4 covers that with room to spare, and past it the OLDEST goes, since
 * the newest paint is the one the user is waiting to see.
 *
 * Across identities: a user can stage drafts faster than panels mount, so the
 * map itself is capped and evicts by insertion order - `Map` preserves it, and
 * the oldest identity is the one least likely to ever be looked at.
 *
 * Both bounds only ever drop an OPTIMISTIC row, and the worst case of a drop
 * is the pre-PR behaviour: the row arrives when the owner's own frame does. The
 * durable row is the backend's either way; what an eviction never takes is the
 * draft row's own claim fields (`submittedText`, `submittedAt`, `error`),
 * which are the conversation store's and are what a later pane or the restart
 * re-synthesis reads to put the failed row back.
 */
const MAX_PENDING_SENDS_PER_IDENTITY = 4;
const MAX_PENDING_SEND_IDENTITIES = 16;

/** Keep the same bubble when a cloud runner assigns its own message ID.
 * A provisional match applies this only to the rendered view. */
export function retainCloudPrompt(
	state: TranscriptState,
	rowId: string,
	mountKey: string,
): TranscriptState {
	const at = state.index.get(rowId);
	if (at === undefined) return state;
	const row = state.records[at];
	if (row.kind !== "user" || row.mountKey === mountKey) return state;
	const records = state.records.slice();
	records[at] = { ...row, mountKey };
	return { ...state, records };
}

// Both the press and a fresh mount must identify the same opening request.
// Keep just the id with the transcript: message_start releases the registry
// entry before a recovery delta can supply its durable row.
function withPendingSend(
	state: TranscriptState,
	entry: PendingSend,
): TranscriptState {
	// A provisional text match shares the optimistic bubble on screen only.
	// A refusal leaves the historical row intact and restores the retry row.
	const candidate = entry.cloudSteer?.candidate;
	if (candidate && state.index.has(candidate.id))
		return retainCloudPrompt(state, candidate.id, entry.id);
	const next = appendPendingUser(
		state,
		entry.id,
		entry.text,
		entry.images,
		undefined,
		entry.documents,
		entry.busy,
	);
	// A follow-up can be pressed before the opener reaches history. Only
	// the opening request itself may claim or release its recovery hold.
	if (!entry.opening || (entry.settled && next.openingSendId !== entry.id))
		return next;
	const openingSendId = entry.settled ? undefined : entry.id;
	return next.openingSendId === openingSendId
		? next
		: { ...next, openingSendId };
}

/**
 * Put one entry's row into a registered transcript's state, and let the entry
 * say it painted the first time.
 *
 * The callback fires AFTER the mutation, in the same synchronous block, so the
 * two state updates a composer cares about (the row appearing, the box emptying)
 * are batched into one commit - and only ONCE per entry, so the drain that
 * follows a seed cannot fire it a second time.
 */
function applyPendingSend(
	target: (mutate: (state: TranscriptState) => TranscriptState) => void,
	entry: PendingSend,
): void {
	target((state) => withPendingSend(state, entry));
	if (!entry.painted) {
		entry.painted = true;
		entry.onPainted?.();
	}
}

/**
 * Splice new text into a record only while it is still this app's own
 * optimistic row.
 *
 * Local to this module on purpose: this is a mutation of ONE local record, not
 * a transcript rule, and the reducer deliberately has no exported spelling for
 * "rewrite the echo" - the durable semantics (upsert, coalescing) live there,
 * while the only writer of a local row's TEXT is the credential seam's late
 * substitution. `index` is untouched because the record keeps its position;
 * the owner's row having replaced ours makes this a no-op, which is exactly
 * right (the wire text won, the seam lost the race).
 */
function replaceLocalRecordText(
	state: TranscriptState,
	id: string,
	text: string,
): TranscriptState {
	const at = state.index.get(id);
	const record = at === undefined ? undefined : state.records[at];
	if (
		at === undefined ||
		!record ||
		record.kind !== "user" ||
		!record.local ||
		record.text === text
	)
		return state;
	const records = state.records.slice();
	/*
	 * THE SEAL IS DERIVED FROM THE TEXT, so a replacement has to re-derive it:
	 * the credential seam rewrites a pending send's text after the row is painted
	 * (`replacePendingSendText`, `canonical-sessions-store.ts`), and a `skill` left
	 * over from the pre-substitution string would keep painting the placeholder
	 * request in the row's header until the owner's durable row replaced it
	 * (agent review round 1, MINOR-2). The other direction is the stale seal (agent
	 * review round 2, MINOR-2; QA round 2, Q6): a replacement that is no longer a
	 * payload has to LOSE the key, or the row keeps a seal no string on it
	 * describes. `skillOf` is the reducer's own derivation, and the key is
	 * absent-not-undefined for the reason its callers give.
	 */
	const { skill: _staleSeal, ...rest } = record;
	const skill = skillOf(text);
	records[at] = skill ? { ...rest, text, skill } : { ...rest, text };
	return { ...state, records };
}

/**
 * Paint the user's message optimistically under `identity`, RETAINING the entry
 * until it is resolved.
 *
 * Called at the PRESS - before `sessions.create` on the New-chat path and
 * before the message request on every path - so the row is on screen for the
 * whole engage and the composer can release the text at the same commit. The
 * application is synchronous when a transcript for `identity` is mounted
 * (the existing-session path, and the draft pane, whose registration is keyed
 * by the pane's own identity); retained when none is (the flip's replacement
 * panel does not exist yet), and drained by whichever registers first.
 */
export function paintPendingSend(
	identity: string,
	send: {
		id: string;
		text: string;
		images: TranscriptImage[];
		/** Files the press already uploaded; absent means none. */
		documents?: TranscriptDocument[];
		onPainted?: () => void;
		/** A restored failure can keep its row without claiming a live turn. */
		settled?: boolean;
		unconfirmedCloudDraft?: string;
		cloudSteer?: CloudSteerReceipt;
		opening?: boolean;
		busy?: boolean;
		/** The press's clock anchor; see `PendingSend.submittedAt`. */
		submittedAt?: number;
	},
): void {
	let entries = pendingSends.get(identity);
	if (!entries) {
		if (pendingSends.size >= MAX_PENDING_SEND_IDENTITIES) {
			// Insertion order: the least recently painted identity goes whole.
			const oldest = pendingSends.keys().next();
			if (!oldest.done) pendingSends.delete(oldest.value);
		}
		entries = new Map();
		pendingSends.set(identity, entries);
	}
	/*
	 * `set` rather than a push: a re-paint under the same id (a retry whose
	 * payload is unchanged) replaces the entry, and `Map` keeps its insertion
	 * position, so the oldest-first bound still measures by FIRST paint while
	 * the row keeps one identity.
	 */
	const entry: PendingSend = {
		identity,
		id: send.id,
		text: send.text,
		images: send.images,
		documents: send.documents ?? [],
		onPainted: send.onPainted,
		settled: send.settled,
		unconfirmedCloudDraft: send.unconfirmedCloudDraft,
		cloudSteer: send.cloudSteer,
		// Binding changes the pane's address, not which request opened it.
		// A same-id retry inherits that fact, never the failed attempt's settlement.
		opening: entries.get(send.id)?.opening ?? send.opening,
		busy: send.busy,
		submittedAt: send.submittedAt,
	};
	entries.set(entry.id, entry);
	while (entries.size > MAX_PENDING_SENDS_PER_IDENTITY) {
		const oldest = entries.keys().next();
		if (oldest.done) break;
		entries.delete(oldest.value);
	}
	const target = echoTargets.get(identity);
	if (target) applyPendingSend(target, entry);
}

/**
 * The send this identity has painted and the owner has not answered.
 *
 * THE ONE PREDICATE for "a send this pane made is still going out": the pane's
 * collapse, the band's emptiness and the page's wait-line latch all read it, and
 * the registry drops an entry exactly when the claim stops being true (the
 * owner's row observed, or the user resolving a failure). A SETTLED entry is not
 * dropped - the row it painted is still the message's home - but it is not a
 * send still going out, so it does not answer here (`settled`).
 *
 * Oldest first, so when a retry has painted a second entry the row a reader has
 * been waiting on longest is the one named.
 */
export function pendingSendForView(
	identity: string | null | undefined,
): PendingSend | null {
	if (!identity) return null;
	const entries = pendingSends.get(identity);
	if (!entries) return null;
	for (const entry of entries.values()) {
		if (!entry.settled) return entry;
	}
	return null;
}

/**
 * Snapshot outstanding sends in insertion order. A single Cloud projection
 * can acknowledge several prompts, and an interrupt must only retire prompts
 * already present when the user pressed Stop.
 */
export function pendingSendsForView(
	identity: string,
	options?: { includeUnconfirmedCloud?: boolean },
): PendingSend[] {
	const entries = pendingSends.get(identity);
	return entries
		? Array.from(entries.values()).filter(
				(entry) =>
					!entry.settled ||
					(options?.includeUnconfirmedCloud && entry.unconfirmedCloudDraft),
			)
		: [];
}

/**
 * Drop one entry, because its claim is over: the owner's durable row was
 * observed, the user's Edit retired a failure, or the draft was abandoned.
 */
export function resolvePendingSend(identity: string, id: string): void {
	const entries = pendingSends.get(identity);
	if (!entries) return;
	entries.delete(id);
	if (entries.size === 0) pendingSends.delete(identity);
}

/**
 * Mark a retained entry's claim as ANSWERED, keeping the entry for its row.
 *
 * The resolution path's counterpart to `resolvePendingSend`: the server's
 * complete read said the message never landed, so no owner row will ever arrive
 * to resolve the entry - but the row it painted is the message's own statement
 * and must keep painting (the design's D1/D2). A later mount re-paints the same
 * entry settled (`resynthesisePendingSend`); this call covers the tab that never
 * reloaded, so the very frame the resolution lands on stops answering "still
 * going out" to every reader of `pendingSendForView`.
 */
export function settlePendingSend(
	identity: string,
	id: string,
	unconfirmedCloudDraft?: string,
): void {
	const entry = pendingSends.get(identity)?.get(id);
	if (!entry) return;
	entry.settled = true;
	entry.unconfirmedCloudDraft = unconfirmedCloudDraft;
	entry.cloudSteer = undefined;
	// Keep the failed row for Edit, but stop protecting it from replacement.
	if (entry.opening)
		echoTargets.get(identity)?.((state) =>
			state.openingSendId === id
				? { ...state, openingSendId: undefined }
				: state,
		);
}

/**
 * Whether the identifier already has an entry - settled or not.
 *
 * The re-synthesis pass's guard, and it has to see settled entries: a resolved
 * row is re-painted on a later mount precisely because the entry is RETAINED,
 * so "an entry exists" is what stops a second one being painted over it. This is
 * the membership question, where `pendingSendForView` is the liveness one.
 */
export function hasPendingSend(
	identity: string | null | undefined,
	id: string,
): boolean {
	if (!identity) return false;
	return pendingSends.get(identity)?.has(id) === true;
}

/**
 * Whether this identity RETAINS an entry at all, settled or not.
 *
 * THE ROW-EXISTENCE QUESTION, as distinct from `pendingSendForView`'s liveness
 * one (agent review round 2's re-shoot). The composer stands down while a row is
 * on screen to speak the failure it is the home of (S4/J4) - and a settled
 * claim's row is still a row. The settled distinction exists for the wait line's
 * sake; using the LIVENESS predicate for this gate handed the sentence back to
 * the composer the moment a failure settled its own claim, which is the
 * duplicate statement (row + alert) J4 forbids. Measured on the round-2
 * re-shoot's first run.
 */
export function retainsPendingSend(
	identity: string | null | undefined,
): boolean {
	if (!identity) return false;
	return (pendingSends.get(identity)?.size ?? 0) > 0;
}

/**
 * Replace one entry's text in place, under the same id.
 *
 * The credential seam's substitution is the only caller: on the New-chat path
 * it runs after the paint (there is no session to store into before the create
 * answers), and the row the user is already looking at must update once rather
 * than be re-painted as a second message. `rendered` is the same message with
 * its markers substituted, so identity and position are unchanged - a text
 * splice applied now if a transcript is mounted, and left for the next seed if
 * not.
 */
export function replacePendingSendText(
	identity: string,
	id: string,
	text: string,
): void {
	const entry = pendingSends.get(identity)?.get(id);
	if (!entry) return;
	entry.text = text;
	const target = echoTargets.get(identity);
	if (target) target((state) => replaceLocalRecordText(state, id, text));
}

/**
 * Move every entry for one identity to another - the identity flip's re-key.
 *
 * Run in the SAME synchronous block that patches `draft.sessionId` (see
 * `admitChatDraft`), so the replacement panel's first frame
 * (`seedPendingSends`) already holds the row it was showing under the draft
 * key: no duplicate, no gap, and the record's own id is what the following
 * frames coalesce on.
 */
export function movePendingSendIdentity(from: string, to: string): void {
	if (from === to) return;
	const entries = pendingSends.get(from);
	if (!entries) return;
	pendingSends.delete(from);
	const destination = pendingSends.get(to) ?? new Map<string, PendingSend>();
	for (const [id, entry] of entries) {
		entry.identity = to;
		destination.set(id, entry);
	}
	pendingSends.set(to, destination);
}

/**
 * Drop every retained entry. Compilation is per-bundle, so this is WINDOW
 * state; a suite that reuses one conversation id across cases needs each case
 * to start from an empty registry rather than inheriting the previous case's
 * unresolved send. Never called by the app; exported beside
 * `__registerEchoTarget` for the same reason that is, and the harness owns the
 * state its own cases share (see `__resetPaintCache`).
 */
export function __resetPendingSends(): void {
	pendingSends.clear();
}

/**
 * Drop every entry for an identity that will not be coming back.
 *
 * Called when a draft is abandoned (`discardDraft`), so the text and images do
 * not sit in memory waiting for a pane that has no reason to mount. Safe to
 * call for an identity with nothing retained.
 */
export function discardPendingSends(identity: string | { cloud: true }): void {
	if (typeof identity === "string") {
		pendingSends.delete(identity);
		return;
	}
	// An accepted echo can outlive both the draft and its sidebar row.
	for (const [key, entries] of pendingSends) {
		if (
			isCloudStreamSession(key) ||
			[...entries.values()].some((e) => e.cloudSteer || e.unconfirmedCloudDraft)
		)
			pendingSends.delete(key);
	}
}

/**
 * The pane's own resolution pass: drop every entry whose id the transcript now
 * holds as the OWNER's row.
 *
 * WHY THE PANE DOES THIS AND NOT THE STORE. Only a transcript can answer the
 * question - a durable row is a record, and the store never sees one. The
 * predicate is the same one `appendPendingUser`'s `local` flag exists for: our
 * optimistic row carries `local`; the owner's `message_start` (or a durable
 * history row) for the same id does not, and its arrival is the app's proof
 * that the claim ended. Cheap by construction: it walks the entries (at most 4)
 * rather than the records, on each committed transcript change.
 */
export function resolveObservedPendingSends(
	identity: string,
	transcript: TranscriptState,
): void {
	const entries = pendingSends.get(identity);
	if (!entries) return;
	for (const id of [...entries.keys()]) {
		const at = transcript.index.get(id);
		const record = at === undefined ? undefined : transcript.records[at];
		if (record?.kind === "user" && record.local !== true)
			resolvePendingSend(identity, id);
	}
}

/**
 * Register a transcript as the target for a conversation identity, draining
 * whatever was painted before it existed, and return the matching unregister.
 *
 * Extracted from the effect below so the delivery rule is exercised against the
 * REAL registry rather than a recorder standing in for it. That distinction is
 * not academic: review round 1's blocker — the draft-path echo being dropped
 * because nothing was listening yet — was invisible to every existing test
 * precisely because they aliased this seam to a stub that always recorded.
 *
 * NOTHING IS TAKEN, unlike the buffer this replaces: the entries stay, because
 * the next mount - the identity flip, a switch back, a reload - must seed the
 * same rows again. Re-applying is harmless by construction (`appendPendingUser`
 * no-ops for an id already present, and a `local` row can never overwrite the
 * owner's), which is what makes the retention safe where the old take-and-delete
 * rule existed to stop a replayed retraction from deleting a durable row.
 */
export function __registerEchoTarget(
	identity: string,
	apply: (mutate: (state: TranscriptState) => TranscriptState) => void,
): () => void {
	echoTargets.set(identity, apply);
	const entries = pendingSends.get(identity);
	if (entries) {
		for (const entry of entries.values()) applyPendingSend(apply, entry);
	}
	return () => {
		// Only if still ours: a remount for the same identity registers before the
		// old effect cleans up, and an unconditional delete would drop the live
		// registration.
		if (echoTargets.get(identity) === apply) echoTargets.delete(identity);
	};
}

/**
 * The transcript a panel starts from, with everything retained for its identity
 * applied - so the FIRST frame it paints can hold the row.
 *
 * Why this exists rather than letting the drain do it: on the New-chat path the
 * panel that receives the row is a fresh mount (the identity flips from the
 * draft key to the session id, which is what makes it remount), and its paint
 * arrives through a PASSIVE effect - after the commit that painted its first
 * frames. Those frames would therefore hold an empty transcript and a
 * `connecting` status while the user's message was already in flight (UX
 * round 1, U3). Seeding the initial state closes that gap at its source: the
 * retained rows are in the state React paints first, and the drain that follows
 * re-applies them to no effect (`appendPendingUser` is a no-op for an id
 * already present).
 *
 * A PEEK, deliberately, not a take - and now not even destructive of the
 * registry: `resolvePendingSend` is the only thing that removes an entry, and
 * a render is free to be discarded, so a seed must not mutate shared state. The
 * drain stays the only writer, and both readers replay the same rows.
 */
export function seedPendingSends(
	identity: string,
	state: TranscriptState,
): TranscriptState {
	const entries = pendingSends.get(identity);
	if (!entries) return state;
	let seeded = state;
	for (const entry of entries.values()) seeded = withPendingSend(seeded, entry);
	return seeded;
}

/**
 * Whether a change of the pane's stream id is a change of CONVERSATION - i.e.
 * whether `useCanonicalSessionStream`'s reset effect must replace the transcript.
 *
 * Extracted rather than computed inline for the reason `draftIdentityFor` and
 * `panelIdentityFor` state: a rule that only exists inside an effect cannot be
 * exercised outside a renderer, and this one is load-bearing.
 *
 * THE MINT'S BRIDGE ID IS NOT A SESSION (UX round 1, U1). A draft pane's stream
 * id moves `undefined` -> the id `sessions.draft` minted when the first
 * keystroke's mint answers, while the conversation the pane SHOWS
 * (`panelIdentityFor(draftKey, id)`) is unchanged - still the draft key. The
 * reset used to read that swap as "a different session", replace the transcript
 * with the new id's cached paint (a draft bridge has none), and take the row the
 * press had just painted with it: measured on a warm-capable daemon (installed
 * `lop` 0.63.2, which advertises `session_draft_warm`) as the press reading
 * `rows:0` with the row reappearing only at the flip, Enter beating the mint's
 * answer in the 25 ms the rig types and presses. A bridge id names no session
 * page, so a swap to (or between) bridge ids never replaces the transcript; a
 * REAL session id still does, which is the rule's other arm.
 */
export function streamChangeKeepsTranscript(
	previous: string | undefined,
	next: string | undefined,
	/** Whether `next` is a session this pane can be owed a page for. */
	nextIsSession: boolean,
	/**
	 * Whether `previous` was a SESSION, rather than a draft's stream (nothing, or
	 * the mint's bridge id). A draft pane now stays MOUNTED through its own
	 * admission (`panelMountKeyFor`), so the move from a draft's stream to the
	 * session the create answered is the same conversation gaining its id, and the
	 * row the press painted must survive it: resetting here is what would blank
	 * the pane the remount used to repaint. A pane that is switched to another
	 * conversation is remounted, so it never reaches this with a draft behind it.
	 */
	previousIsSession = true,
): boolean {
	if (previous === next) return true;
	if (!previousIsSession) return true;
	return !nextIsSession;
}

/**
 * Remove an echo whose send was refused before anything was admitted. Never
 * call this for an ambiguous failure: see `admitChatDraft`.
 *
 * Queued like the paint it undoes, and for the same reason: a refusal can
 * resolve before the panel mounts, and a retraction that was dropped while the
 * paint it cancels was queued would leave the echo painted for a message that
 * was provably never admitted.
 */
/**
 * What became of an attempt to retract an unconfirmed echo.
 *
 * `retracted` - the row was this app's own echo and is gone, so the message is
 * not on the owner's transcript and the content belongs back with the user.
 * `owner` - the row is the owner's, which means the message WAS delivered and the
 * failure was the response to it; nothing may be retracted.
 * `queued` - no transcript is mounted for this session, so the retraction is
 * parked exactly as the echo was and the pane's own reconciliation decides it
 * when a panel mounts.
 */
export type EchoRetraction = "retracted" | "owner" | "queued";

/**
 * Retract an echo whose send failed, but ONLY while it is still our own echo.
 *
 * The counterpart of `retractPendingUser` for the case where the app cannot say
 * whether the message reached the session. Both rows would carry the same id, so
 * the id cannot answer the question - `appendPendingUser`'s `local` flag does, and
 * an owner row (its `message_start`, or a durable history row) never has it. See
 * `removeLocalRecord` for why that distinction is worth a field on the record.
 */
export function retractLocalEcho(
	sessionId: string,
	id: string,
): EchoRetraction {
	const target = echoTargets.get(sessionId);
	if (!target) {
		/*
		 * Nothing is mounted, so the row this retracts was never painted
		 * anywhere: there is no record to remove, and resolving the entry IS the
		 * whole act - a later seed must not paint a message the app knows is not
		 * on the owner's transcript. "queued" is still the right answer for the
		 * caller: the decision has been taken and no mounted pane can have seen
		 * anything else.
		 */
		resolvePendingSend(sessionId, id);
		return "queued";
	}
	let outcome: EchoRetraction = "queued";
	target((state) => {
		const record = state.records[state.index.get(id) ?? -1];
		if (!record || record.kind !== "user") return state;
		if (!record.local) {
			outcome = "owner";
			return state;
		}
		outcome = "retracted";
		return removeRecord(state, id);
	});
	/*
	 * EITHER ANSWER RESOLVES THE ENTRY. `retracted` means the row just came off
	 * the screen, so a later seed must not paint it back; `owner` means the id's
	 * record is the owner's own - the claim is answered, whether or not this
	 * pane's resolution effect has run yet. Leaving the entry in either case is
	 * the one way the new retention could resurrect a message that is provably
	 * not ours to show.
	 */
	resolvePendingSend(sessionId, id);
	return outcome;
}

export function retractPendingUser(sessionId: string, id: string): void {
	/*
	 * The ENTRY goes with the record, and it has to: with retention, a dropped
	 * record that still had an entry would be painted again by the next seed -
	 * and this call means the message is provably not on the owner's transcript,
	 * so nothing must bring its row back.
	 */
	resolvePendingSend(sessionId, id);
	const target = echoTargets.get(sessionId);
	if (target) target((state) => removeRecord(state, id));
}

/**
 * Whether the row an admission request id names is STILL ours - the verdict
 * `retractLocalEcho` reads, without its act.
 *
 * §F3's arm (agent review round 4, R17): an UNKNOWN outcome KEEPS the message
 * on screen - the row wears `Not delivered · Send again · Edit` until the
 * server's own answer resolves the claim - so the send path may not have the
 * removal `retractLocalEcho` performs. `owner` still means the message was
 * delivered, and nothing may be reported as failed. `local` and `unseen` (the
 * row is our own echo, or no transcript is mounted to hold it - in which case
 * the pane's own reconciliation reads it again when one mounts), both leave the
 * row alone and let the payload come home to the composer as well.
 */
export function peekLocalEcho(
	sessionId: string,
	id: string,
): "owner" | "local" | "unseen" {
	const target = echoTargets.get(sessionId);
	if (!target) return "unseen";
	let outcome: "owner" | "local" | "unseen" = "unseen";
	target((state) => {
		const record = state.records[state.index.get(id) ?? -1];
		if (!record || record.kind !== "user") return state;
		outcome = record.local ? "local" : "owner";
		return state;
	});
	return outcome;
}

/**
 * The paint a conversation starts from: the cached rows, and whether anything
 * was cached at all.
 *
 * The optimistic sends go on top at the CALLER (`seedPendingSends`), because
 * only the caller knows the pane's own identity: the cache is addressed by
 * session id, while the row a press just painted may still be addressed by the
 * draft key. Same order either way - a send is NEWER than the cached rows - and
 * one seeding site is one place for the rule to live.
 */
const RUNNING_CATALOGUE_STATUS_CODES: ReadonlySet<string> = new Set([
	"waiting",
	"busy",
	"delegating",
	"approval",
	"answer",
	"wedged",
]);

/**
 * Catalogue status codes that positively mean the parent turn is actively
 * running (used to seed `paintBusy` on cold/attaching opens without a cached
 * busy bit). Deliberately excludes `delegating` (idle parent with background
 * subagents), gate-parked (`approval`, `answer`, `waiting`), broken
 * (`wedged`, `error`), and unread/recent states.
 */
const ACTIVE_BUSY_CATALOGUE_STATUS_CODES: ReadonlySet<string> = new Set([
	"busy",
	"running",
	"streaming",
]);

const ACTIVE_BUSY_LIVE_STATES: ReadonlySet<string> = new Set([
	"busy",
	"running",
	"streaming",
]);

/**
 * Whether an in-memory sidebar catalogue row says `sessionId` is actively
 * running/streaming right now. Fails closed on absent, link-down, unreachable,
 * or gate-parked (`row.pending`) rows. When `row.status.code` is present, its
 * derived backend precedence is authoritative and never falls through to a
 * possibly-stale `row.live_state` (e.g. after real-time `session_status` edge
 * settlement before the next catalogue poll).
 */
export function catalogueRowIndicatesBusy(
	row: CanonicalSessionRow | undefined,
): boolean {
	if (!row || row.link_down === true || row.reachable === false) return false;
	if (row.pending) return false;
	const code = row.status?.code;
	if (typeof code === "string" && code.length > 0) {
		return ACTIVE_BUSY_CATALOGUE_STATUS_CODES.has(code);
	}
	if (
		typeof row.live_state === "string" &&
		ACTIVE_BUSY_LIVE_STATES.has(row.live_state)
	) {
		return true;
	}
	return false;
}

function catalogueRowFor(
	sessionId: string | undefined,
): CanonicalSessionRow | undefined {
	if (!sessionId) return undefined;
	return useCanonicalSessionsStore
		.getState?.()
		?.sessions?.find((row) => row.session_id === sessionId);
}

/**
 * Reconcile a cached `paintBusy` claim against the live catalogue row.
 *
 * When a cached paint recorded a running turn (`busy === true`), but the live
 * catalogue has already moved strictly past `savedAt` and reports a settled
 * (non-running, non-busy, non-blocked, reachable) state, return `false` so a
 * finished turn paints condensed on Frame 1 instead of expanding and collapsing
 * when the snapshot lands.
 */
export function catalogueReconciledPaintBusy(
	busy: boolean,
	savedAt: number,
	row: CanonicalSessionRow | undefined,
): boolean {
	if (!busy) return false;
	/*
	 * Preserve `cachedBusy` when the row is absent, down, unreachable, or remote
	 * (round 4, m3): an unreachable peer row carries stale status, and a remote
	 * peer's `updated_at * 1000` comes from the peer's clock rather than the
	 * local clock that stamped `savedAt`, so clock skew must never clear a live
	 * turn prematurely.
	 */
	if (
		!row ||
		row.link_down === true ||
		row.reachable === false ||
		row.locality === "remote"
	)
		return true;
	const updatedMs =
		typeof row.updated_at === "number" &&
		Number.isFinite(row.updated_at) &&
		row.updated_at > 0
			? row.updated_at * 1000
			: null;
	if (updatedMs === null || updatedMs <= savedAt) return true;
	const code = row.status?.code;
	if (code && RUNNING_CATALOGUE_STATUS_CODES.has(code)) return true;
	if (row.live_state === "busy") return true;
	if (row.pending) return true;
	if (row.background_work === true) return true;
	if (!code && typeof row.live_state !== "string") return true;
	return false;
}

function paintSeed(
	sessionId: string,
	cached: PaintedConversation | null,
): {
	transcript: TranscriptState;
	stale: boolean;
	owedLabels: ReadonlySet<string>;
	markLabels: ReadonlySet<string>;
	scroll: PaintedScroll | null;
	busy: boolean;
	/**
	 * The paint's `complete`; null when this window has no entry (the view seeds
	 * the same null, so `hasEntry` is false and the anchor rule has no fragment
	 * to place).
	 */
	complete: boolean | null;
	cachedFrontend: CanonicalFrontendState | null;
	openFrame: OpenFrameFacts | null;
	hasMore: boolean;
} {
	if (!cached) {
		return {
			transcript: EMPTY_TRANSCRIPT,
			stale: false,
			owedLabels: NO_LABELS_PENDING,
			markLabels: NO_LABELS_MARKED,
			scroll: null,
			// First open with no cached paint: seed busy truth from the sidebar
			// catalogue row when it is already known to be running/streaming in
			// memory so a cold/attaching first frame does not paint idle chrome.
			busy: catalogueRowIndicatesBusy(catalogueRowFor(sessionId)),
			complete: null,
			cachedFrontend: null,
			openFrame: null,
			hasMore: false,
		};
	}
	const catalogueRow = cached.busy ? catalogueRowFor(sessionId) : undefined;
	return {
		transcript: cached.transcript,
		stale: true,
		// The rows this paint was still waiting on, so the FIRST frame already knows
		// which object columns must stay empty. See `owedLabels` in `paint-cache.ts`
		// for why the store carries them beside the rows rather than leaving each
		// mount to guess.
		owedLabels: cached.owedLabels,
		// And the ones whose hold a refusal ended, whose mark was standing instead.
		// Same argument one state over: rows cannot say whether a column owes the
		// mark or may fall back to the call's OUTPUT.
		markLabels: cached.markLabels,
		// Where the reader was, when still within the 5-minute scroll TTL, so a
		// quick return does not re-anchor at the tail (QA measured 0 of 12 returns
		// keeping their place) while a stale place opens at the latest progress.
		scroll: freshPaintScroll(cached),
		// A turn was running when this window last showed the conversation. Cross-checked
		// against a strictly newer idle catalogue row so finished turns condense on Frame 1.
		busy: catalogueReconciledPaintBusy(
			cached.busy,
			cached.savedAt,
			catalogueRow,
		),
		// And whether those rows are all of it: the column bottom-aligns a
		// fragment for as long as this pane is stale, so the return does not jump
		// when the page lands.
		complete: cached.complete,
		cachedFrontend: cached.cachedFrontend ?? null,
		openFrame: cached.openFrame ?? null,
		hasMore: cached.hasMore === true,
	};
}

/** An unresolved cut, an off-tail page, and a collapsed range are not emptiness. */
function pageIsCompleteEmpty(page: DesktopHistoryPage): boolean {
	return (
		!page.reconcile &&
		!page.cursor_missing &&
		!page.has_more &&
		page.journal_order_state !== "building" &&
		page.journal_order_state !== "unavailable" &&
		!page.next_before_id &&
		page.entries.length === 0 &&
		!page.collapsed_segments?.length
	);
}

// References to immutable pre-seed rows, not a transcript-sized copy.
type EmptySnapshotCut = {
	boundary: number;
	rows: Pick<TranscriptState, "records" | "index">;
};

/*
 * `entryRecordKey` - the id a durable page entry paints under (#876) - lives in
 * `open-frame.ts` now (agent review round 4, B3): the plan's identity for the page
 * the facts came with needs the same mapping, and two spellings of "which rows did
 * this page carry?" is exactly the defect that round found.
 */

/**
 * A journal page named these entries, so they are journal rows the pane holds
 * and stop being "only a reconnect replay delivered them" (`replayBornIds`).
 * Module-level so the effects that call it need no dependency on it.
 */
function forgetReplayBorn(
	replayBorn: Set<string>,
	entries: DesktopHistoryPage["entries"],
): void {
	if (replayBorn.size === 0) return;
	for (const entry of entries) replayBorn.delete(entryRecordKey(entry));
}

/**
 * A journal page delivered these entries, so their `record.ts` is the JOURNAL's
 * (`entry.ts * 1000`) rather than a receipt stamp - the property `pageBornIds`
 * exists to gate (agent review round 1, F7).
 *
 * EVERY SITE THAT APPLIES A PAGE CALLS THIS, which is round 2's M1: the rule was
 * registered on the FRAMES path alone, so a held row delivered by a `/history`
 * read or by the events-stream snapshot carried no journal instant, the
 * reconciliation arm declined, and the walk ran - conservative, but it left the
 * arm F4 made reachable dead for exactly the panes whose rows came from a read.
 * One spelling, called wherever `forgetReplayBorn` is called, because the two
 * always answer the same event: a page named these entries.
 */
function markPageBorn(
	pageBorn: Set<string>,
	entries: DesktopHistoryPage["entries"],
	segments?: DesktopHistoryPage["collapsed_segments"],
): void {
	for (const entry of entries) pageBorn.add(entryRecordKey(entry));
	for (const seg of segments ?? []) pageBorn.add(seg.id);
}

/**
 * Pure check for whether toggling transcript display mode requires one fast
 * condensed reload from the backend: `by-response -> by-turn` always re-collapses
 * locally in 0 ms, while `by-turn -> by-response` only needs a reload when at
 * least one unhydrated `collapsed_segment` hides mid-turn narration prose.
 */
const SAFE_AROUND_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

// These facts only license asking for the ID. Only a page carrying the ID
// can promote the echo: the renderer's stamp is not journal order.
type EchoProbeSources = { beforeMs?: number; resumed?: ReadonlySet<string> };
type EchoProbe = EchoProbeSources & { isCurrent: () => boolean };

function mergeEchoProbeSources(
	previous: EchoProbeSources | undefined,
	next: EchoProbeSources,
): EchoProbeSources {
	return {
		beforeMs: Math.max(previous?.beforeMs ?? 0, next.beforeMs ?? 0),
		resumed: next.resumed ?? previous?.resumed,
	};
}

function echoWindowStartMs(page: DesktopHistoryPage): number {
	if (!page.has_more || page.cursor_missing) return 0;
	const row = Math.round((page.entries[0]?.ts ?? 0) * 1000);
	const span = Math.round((page.collapsed_segments?.[0]?.first_ts ?? 0) * 1000);
	return row > 0 && span > 0 ? Math.min(row, span) : row || span;
}

/**
 * Settle passes (one per run ending or snapshot) an unsettled echo may cost
 * before the pane stops asking the owner about it.
 *
 * Derived from what a real queued send needs, not chosen: the owner admits at
 * most `MAX_QUEUED_PROMPTS` = 32 prompts (`local_operator/session/runtime/
 * serving.py`) and drains them one run at a time, recording each as its run
 * starts (`_drain_prompt_queue`). A send queued at depth k is therefore carried
 * by the k+1-th run ending after the press at the latest (the busy run's own
 * ending, then one per run ahead of it), so a full queue needs 33 passes and a
 * depth-1 send, the reported shape (session `727c04e9a051`), at most 2. The
 * margin above 33 covers the snapshot passes a switch-back adds. What it
 * bounds is the echo whose outcome stays unknown and which the owner never
 * records: without it, that row is read at every run ending for the pane's
 * life.
 */
export const SETTLE_ECHO_MAX_PASSES = 40;

export function needsNarrationModeReload(
	records: readonly TranscriptRecord[],
	previousMode: DesktopDisplayMode,
	nextMode: DesktopDisplayMode,
): boolean {
	if (previousMode === nextMode || nextMode !== "by-response") return false;
	return records.some(
		(record) =>
			record.kind === "collapsed_segment" && record.hasNarrationRows === true,
	);
}

/**
 * Whether a frame is a JOURNAL-ORDER CORRECTION rather than frontend state.
 *
 * The bridge publishes `journal_order_ready` as an `event` frame whose payload
 * names rows the journal has since placed, and it deliberately keeps those
 * frames through the open handshake even when their receipt is at or below the
 * snapshot's watermark - "a snapshot's sequence watermark cannot supersede an
 * off-page correction" (`docs/DESKTOP_API.md`; the backend's own condition is
 * `desktop_sessions.py::events`' `order_fact and not already_replayed`), because
 * a bounded snapshot page need not contain the IDs the correction refers to.
 *
 * So the receipt high-water mark must not decide whether one is applied: its
 * ordering is the JOURNAL's, not the stream's.
 */
const isJournalOrderCorrection = (frame: DesktopSessionFrame): boolean =>
	frame.type === "event" && frame.payload?.type === "journal_order_ready";

/**
 * Door 1 of the diff-binding admission (`diff-history-model.ts`): a page THIS
 * view asked for with `open_frame=1` (which carries `diff_bindings=1`, see
 * `desktop-contract.ts`) is the core's projection, so its binding rows are
 * admitted - re-validated against the session the view REQUESTED, never the
 * row's own claim. A page asked for without the open frame is raw and admits
 * nothing. Returns the page so it can sit in a promise chain.
 */
function admitPageDiffBindings(
	page: DesktopHistoryPage,
	requestedSessionId: string | null | undefined,
	projected: boolean,
): DesktopHistoryPage {
	if (projected && requestedSessionId)
		admitProjectedDiffBindings(page.entries ?? [], requestedSessionId);
	return page;
}

export function useCanonicalSessionStream(
	sessionId: string | undefined,
	enabled: boolean,
	/**
	 * Whether `sessionId` is a SESSION this pane can be OWED a page for, or a
	 * DRAFT's bridge subscription (`sessions.draft`'s minted id).
	 *
	 * The two ids have the same shape and only the caller knows which one it
	 * holds: `SessionPanel` passes `sessionId ?? draft?.warmId`, so the pane's own
	 * `sessionId` is the answer. A draft's stream exists to hold the engage open,
	 * not to deliver a page - nothing here is "still loading" until the user's
	 * first send creates a conversation (see `awaitingHydration`). Every
	 * pre-draft caller passes a session id and keeps the `true` default.
	 */
	isSession = true,
	/**
	 * The conversation identity THIS PANE addresses - `panelIdentityFor(draftKey,
	 * id)`, i.e. the draft key before the create answers and the session id
	 * after.
	 *
	 * It is the key of the echo registry and of the first-frame seed, and it is
	 * deliberately not `sessionId`: for a fresh draft the stream id is the minted
	 * warm (or nothing at all), while the row a press paints is addressed by the
	 * pane's own key. Defaults to `sessionId`, which is what every pre-draft
	 * caller's identity is.
	 */
	identity: string | undefined = sessionId,
	/**
	 * THE REST OF THIS PANE'S NEGOTIATION, as one object so that `identity` above
	 * stays the LAST positional argument (agent review round 1, F1).
	 *
	 * WHY AN OBJECT. The identity is the key of the echo registry and of the
	 * first-frame seed, and `scripts/warm-session.test.mjs` pins that the panel
	 * hands it as the fourth argument. Adding a fifth positional input behind it
	 * turned that pin red for a reason that has nothing to do with what the pin
	 * protects, and every future input would repeat the mistake. The object is also
	 * where a caller states what it does NOT know: an omitted field is the
	 * fail-closed default, not an invitation.
	 */
	options: {
		/**
		 * THE OPEN-FRAME NEGOTIATION (`docs/DESKTOP_API.md`, "The open frame"), read
		 * by the CALLER off the backend's capabilities and passed in rather than
		 * looked up here.
		 *
		 * WHY A PARAMETER. This module is the one the renderer's load rigs bundle
		 * with a React stand-in and no query client (`session-load-sequence`,
		 * `reconnect-page-gap`), so it must not import the capability hook: the
		 * capability is the PANE's question (its own `chat-page` already resolves it,
		 * from cache, before this hook is called), and this hook's job is to act on
		 * the answer.
		 *
		 * WHY IT IS COPIED INTO A REF. Gating the stream on it as a dependency would
		 * RESUBSCRIBE this pane the moment it flipped false -> true - a second open
		 * frame, a second snapshot, a second commit: exactly the extra painted state
		 * the contract is being adopted to remove. The ref is written on every render
		 * and read at the moment each request is built (the subscription's own open,
		 * and every `/history` read the walk or the pager issues later), so a request
		 * carries the answer that was known when it was made.
		 *
		 * FALSE IS THE FAIL-CLOSED DEFAULT and every caller that has no capability
		 * read to hand keeps it: today's page, today's condensation, the align walk
		 * included. An open that races the capability read is false for the same
		 * reason - never a page whose unit changed under a reader that has not read
		 * `runs`. Every read AFTER that picks the flag up, so nothing stays stuck.
		 */
		openFrame?: boolean;
		inlineUi?: boolean;
		/** Dependent provider-login read opt-in; defaults false for read-only panes (m2). */
		inlineUiProviderLogin?: boolean;
		journalOrder?: boolean;
		/**
		 * THE COMPLETE PEER-SOURCE CAPABILITY (`features.peer_journal_source`),
		 * read by the CALLER off the backend's capabilities like its sibling above.
		 * What it gates: the `peer_journal_source=1` declaration on a peer
		 * conversation's reads and its events subscription, and the facts-only
		 * `source_read=metadata` lookup the cached-ID order repair takes for one.
		 * FALSE is the fail-closed default: every request keeps today's bytes and
		 * a remote conversation keeps its legacy ordering lane.
		 *
		 * Unlike `openFrame` there is no "unit" a late flip could mis-serve - the
		 * declaration rides each request at the moment it is built, and each
		 * reconnect re-evaluates it for the stream - which is why it is a plain
		 * ref like `journalOrder` and not a state input.
		 */
		peerJournalSource?: boolean;
		/**
		 * CONDENSED HISTORY CAPABILITY (`features.condensed_history >= 1`).
		 * Negotiated for local sessions only; absent or false keeps legacy/open-frame
		 * history reads byte-for-byte unchanged.
		 */
		condensedHistory?: boolean;
		displayMode?: DesktopDisplayMode;
		hideCrossSession?: boolean;
		sideConversation?: boolean;
		/** Capture the actual chat view at frame receipt, before rAF (never on replay). */
		captureLiveAsks?: () => LiveAskDelivery | undefined;
	} = {},
): CanonicalSessionHandle {
	const captureLiveAsks = useRef(options.captureLiveAsks);
	captureLiveAsks.current = options.captureLiveAsks;
	const sideConversation = options.sideConversation === true;
	const openFrame = options.openFrame === true;
	const inlineUi = options.inlineUi === true;
	const inlineUiProviderLogin =
		inlineUi && options.inlineUiProviderLogin === true;
	const journalOrder = options.journalOrder === true;
	const journalOrderRef = useRef(journalOrder);
	journalOrderRef.current = journalOrder;
	const openFrameRef = useRef(openFrame);
	openFrameRef.current = openFrame;
	const inlineUiRef = useRef(inlineUi);
	inlineUiRef.current = inlineUi;
	const inlineUiProviderLoginRef = useRef(inlineUiProviderLogin);
	inlineUiProviderLoginRef.current = inlineUiProviderLogin;
	const condensedHistory = options.condensedHistory === true;
	const condensedHistoryRef = useRef(condensedHistory);
	condensedHistoryRef.current = condensedHistory;
	const displayMode: DesktopDisplayMode = options.displayMode ?? "by-turn";
	const displayModeRef = useRef<DesktopDisplayMode>(displayMode);
	displayModeRef.current = displayMode;
	const hideCrossSession = options.hideCrossSession === true;
	const hideCrossSessionRef = useRef(hideCrossSession);
	hideCrossSessionRef.current = hideCrossSession;
	/*
	 * Whether `sessionId` names a real session or a draft bridge, updated on
	 * every render so the live stream's 404 arm always reads the current answer
	 * without putting `isSession` in the connect/teardown effect's deps. When a
	 * warmed draft materializes into its adopted session id (`draft.warmId ===
	 * sessionId`), `streamId` is unchanged while `isSession` flips `false ->
	 * true`; keeping the live SSE open avoids dropping the backend bridge
	 * refcount to zero (which cancels an in-flight warm) and avoids a ~400 ms
	 * reconnect before the first thinking frame can land.
	 */
	const isSessionRef = useRef(isSession);
	isSessionRef.current = isSession;
	/**
	 * The session a live subscription declared `open_frame=1&diff_bindings=1`
	 * for, or `null` when it did not. The snapshot frame's binding rows are
	 * admitted against THIS view's id - never the row's own `session_id`
	 * claim - and only when the frame was projected (see `admitPageDiffBindings`).
	 */
	const streamBindingScopeRef = useRef<string | null>(null);
	const peerJournalSource = options.peerJournalSource === true;
	const peerJournalSourceRef = useRef(peerJournalSource);
	peerJournalSourceRef.current = peerJournalSource;
	/**
	 * The CURRENT subscription's own complete-contract declaration, as sent:
	 * `{sessionId, peer}` while a stream this hook opened is live, null
	 * otherwise. Reads consult it because the declaration is also the permission
	 * to answer `building`, and only a subscription that made the same
	 * declaration receives the availability wake that settles it (see
	 * `peerScopedNow`).
	 */
	const streamPeerSourceRef = useRef<{
		sessionId: string;
		peer: boolean;
	} | null>(null);
	/**
	 * THE DECLARATION'S READ WITNESS: bumped on every connect and every close,
	 * so a peer response can commit only while the subscription it declared for
	 * is still the current one. A close, a rebind or a reconnect in between
	 * means the availability wake this read's facts need has nowhere to arrive,
	 * and its bodies were projected for a declaration that no longer exists
	 * (agent review of S1, finding 3: "a lookup already dispatched can commit
	 * after closure" - reconnect within one view does not rotate the order
	 * revision, so this is the fence that actually observes it).
	 */
	const peerStreamEpochRef = useRef(0);
	/**
	 * THE AVAILABILITY WAVE'S CLIENT LATCH: a timer token armed when a declared
	 * read answers `building`. When it fires still-current, the wave expired
	 * without a ready fact and the transcript states that truthfully. Nothing
	 * re-arms it but a new answer, so this is a statement, never a poll.
	 */
	const sourceWaveTimerRef = useRef(0);
	const sourceWaveTokenRef = useRef(0);
	/**
	 * ONE DECLARED REBIND per visit: a conversation that connected before the
	 * catalogue placed it remote (or before the capability arrived) gets
	 * exactly one fresh declared subscription; every later change rides the
	 * ordinary reconnect paths. The value is the session id the rebind was
	 * spent on, so a new conversation is a new budget while a re-render of this
	 * one is not.
	 */
	const peerRebindRef = useRef<string | null>(null);
	const ensurePeerRebindRef = useRef<(() => void) | null>(null);
	/**
	 * The declaration's two conversation-independent halves: the capability is
	 * advertised AND the catalogue places this conversation on another device.
	 * `remoteOwnedId` is the one evidence this app has for the second half (a
	 * placement fact, or the row's own wire fields); absence is "not asked / not
	 * answered" and is never read as remote, so a local conversation - and a
	 * deep-linked peer the catalogue has not carried yet - stays byte-legacy.
	 */
	const peerDeclarable = useCallback(() => {
		// No conversation, nothing to declare: the hook runs with an undefined id
		// on New chat, where every request builder is already behind this flag.
		if (!sessionId) return false;
		if (!journalOrderRef.current || !peerJournalSourceRef.current) return false;
		const state = useCanonicalSessionsStore.getState();
		return remoteOwnedId(state.sessions, state.placementFacts, sessionId);
	}, [sessionId]);
	/**
	 * Whether this conversation should negotiate `condensed=1`: capability
	 * advertised AND local session (peer sessions keep their existing path and
	 * return `condensed_state: "unsupported"`).
	 */
	const condensedNow = useCallback(() => {
		if (!sessionId || !condensedHistoryRef.current) return false;
		const state = useCanonicalSessionsStore.getState();
		return !remoteOwnedId(state.sessions, state.placementFacts, sessionId);
	}, [sessionId]);
	const condensedQueryArgs = useCallback((): {
		condensed?: true;
		displayMode?: DesktopDisplayMode;
		hideCrossSession?: true;
	} => {
		if (!condensedNow()) return {};
		return {
			condensed: true,
			displayMode: displayModeRef.current,
			...(hideCrossSessionRef.current ? { hideCrossSession: true } : {}),
		};
	}, [condensedNow]);
	/**
	 * Whether a READ of this conversation may declare the complete contract
	 * right now: `peerDeclarable` AND this conversation's own live subscription
	 * went out with the same declaration.
	 *
	 * WHY THE SUBSCRIPTION COUPLING IS LOAD-BEARING: a declared read may be
	 * answered `building` - an honest state whose only settlement is the
	 * availability lane's wake, delivered to subscribers that declared. A read
	 * that declared while the stream had not would emit facts this viewer
	 * cannot settle, which is the partial transport release the contract
	 * forbids; and a read that stays legacy cannot mint that debt, because an
	 * undeclared peer answer degrades to `unsupported`, which stores nothing.
	 * A catalogue fact that lands after the connection leaves the READS legacy
	 * until the stream's next connect re-evaluates it - the same fail-closed
	 * direction every other negotiation here takes.
	 *
	 * Read at the moment each request is built, never baked into state. A
	 * `useCallback` (as the hooks that capture it already do for `commitView`)
	 * because it IS a reactive input of theirs: its identity moves with
	 * `sessionId`, and its other reads are refs, which are deliberately not
	 * declared.
	 */
	const peerScopedNow = useCallback(() => {
		const stream = streamPeerSourceRef.current;
		return (
			peerDeclarable() &&
			stream !== null &&
			stream.sessionId === sessionId &&
			stream.peer
		);
	}, [peerDeclarable, sessionId]);
	/**
	 * Whether the CURRENT live subscription of this conversation declared the
	 * complete contract - the LANE a page commit belongs to.
	 *
	 * WHY THIS IS WEAKER THAN `peerScopedNow`, ON PURPOSE. A READ asks "may I
	 * declare right now?" - capability and placement AND the live stream, all
	 * re-evaluated at dispatch, fail-closed. A COMMIT asks "which lane do the
	 * bytes I am folding belong to?" - and the answer is the subscription that
	 * delivered them, which stays declared for its whole lifetime. Reading the
	 * stricter predicate at apply time would flap a lane mid-stream whenever a
	 * catalogue fact moved, and folding a peer subscription's page under legacy
	 * rules (or the reverse) is exactly the inconsistency the lane flag exists
	 * to prevent. A reconnect is what changes a lane, and it changes this
	 * witness at the same moment.
	 */
	const streamDeclaredNow = useCallback(() => {
		const stream = streamPeerSourceRef.current;
		return stream !== null && stream.sessionId === sessionId && stream.peer;
	}, [sessionId]);
	const currentProjection = useCallback(
		() =>
			requestedHistoryProjection({
				...condensedQueryArgs(),
				openFrame: openFrameRef.current,
			}),
		[condensedQueryArgs],
	);
	const seedPaintRef = useRef<PaintedConversation | null | undefined>(
		undefined,
	);
	if (seedPaintRef.current === undefined) {
		seedPaintRef.current = enabled
			? readCompatiblePaint(sessionId, currentProjection())
			: null;
	}
	/*
	 * THE PREWARMED SNAPSHOT, WHEN THIS MOUNT CAN START FROM ONE.
	 *
	 * A conversation switch used to pay two commits: the paint-seeded mount, then
	 * the prewarmed stream's snapshot fold one microtask + rAF later (`routed` /
	 * `content` fire on that second commit - the tail the open receipt measures).
	 * A prewarm opened on hover (or at the click) usually holds its `open` +
	 * `snapshot` before React commits the switch; reading that buffered snapshot
	 * HERE lets the initial state BE the snapshot's state, so the first commit is
	 * the one the trace sees. The replay still runs: its snapshot frame is
	 * recognised as covered by the seed cursor (`prewarmedSnapshotCovered`) and
	 * keeps only the bookkeeping the fold would have done, so there is no second
	 * setState for it.
	 *
	 * Fails closed at every step: no prewarm, a prewarm `takePrewarmedStream`
	 * would refuse (negotiation or cursor mismatch), a delta-resume prewarm, a
	 * cold/attaching/empty/unverified snapshot, or a buffer with state-bearing
	 * frames before the snapshot all leave today's paint-seed + replay path.
	 */
	const readPrewarmSnapshotSeed = useCallback(
		(targetSessionId: string): PrewarmedSnapshotSeed | null => {
			const peek = peekPrewarmedSnapshot(targetSessionId);
			if (peek === null) return null;
			if (peek.deltaResume === true) return null;
			const capabilities = recordedStreamCapabilityFlags();
			const condensed = condensedQueryArgs();
			const inlineUi =
				inlineUiRef.current === true && capabilities?.inlineUi === true;
			const wanted = {
				inlineUi,
				inlineUiProviderLogin:
					inlineUi &&
					inlineUiProviderLoginRef.current === true &&
					capabilities?.inlineUiProviderLogin === true,
				openFrame: openFrameRef.current === true,
				journalOrder: journalOrderRef.current === true,
				peerJournalSource: peerDeclarable(),
				condensed: condensed.condensed === true,
				displayMode: condensed.displayMode ?? "by-turn",
				hideCrossSession: condensed.hideCrossSession === true,
			};
			const held = peek.negotiation;
			if (
				wanted.inlineUi !== held.inlineUi ||
				wanted.inlineUiProviderLogin !== held.inlineUiProviderLogin ||
				wanted.openFrame !== held.openFrame ||
				wanted.journalOrder !== held.journalOrder ||
				wanted.peerJournalSource !== held.peerJournalSource ||
				wanted.condensed !== held.condensed ||
				(wanted.condensed &&
					(wanted.displayMode !== held.displayMode ||
						wanted.hideCrossSession !== held.hideCrossSession))
			)
				return null;
			// The cursor this pane's first connect() will send is the paint cache's,
			// so the held prewarm is adopted only if its own request cursor matches.
			const resume = readPaintCursor(seedPaintRef.current ?? null);
			if ((resume?.epoch ?? undefined) !== peek.epoch) return null;
			if ((resume?.afterSeq ?? undefined) !== peek.afterSeq) return null;
			const frame = parsePrewarmedSnapshotFrame(targetSessionId, peek.data);
			if (frame === null) return null;
			return buildPrewarmedSnapshotSeed({
				sessionId: targetSessionId,
				frame,
				projection: currentProjection(),
				baseTranscript: seedPaintRef.current?.transcript ?? EMPTY_TRANSCRIPT,
				peerSource: wanted.peerJournalSource === true,
			});
		},
		[condensedQueryArgs, currentProjection, peerDeclarable],
	);
	const prewarmSnapshotSeedRef = useRef<
		PrewarmedSnapshotSeed | null | undefined
	>(undefined);
	if (prewarmSnapshotSeedRef.current === undefined) {
		prewarmSnapshotSeedRef.current =
			enabled && sessionId ? readPrewarmSnapshotSeed(sessionId) : null;
	}
	/**
	 * The mount whose initial state already IS the prewarmed snapshot: the
	 * session and projection it was seeded for. Skipped while those stay equal
	 * (so the skip is idempotent across a StrictMode effect re-invocation); a real
	 * session or projection change clears it and runs the ordinary reset
	 * (agent review round 1, minor).
	 */
	const seededSnapshotMountRef = useRef<{
		sessionId: string;
		projection: string;
	} | null>(
		enabled && sessionId && prewarmSnapshotSeedRef.current != null
			? { sessionId, projection: currentProjection() }
			: null,
	);
	// Undefined precedes any journal page; null means a mix we cannot attest to.
	const paintProjectionRef = useRef<HistoryProjection | null | undefined>(
		seedPaintRef.current?.projection,
	);
	const paintCursorProvenRef = useRef(
		seedPaintRef.current !== null || prewarmSnapshotSeedRef.current !== null,
	);
	const noteMergedProjection = useCallback(
		(projection: HistoryProjection | null) => {
			const held = paintProjectionRef.current;
			paintProjectionRef.current =
				held === undefined || held === projection ? projection : null;
		},
		[],
	);
	const [view, setView] = useState<CanonicalSessionView>(() => {
		const seed =
			enabled && sessionId
				? paintSeed(sessionId, seedPaintRef.current ?? null)
				: null;
		const snapshotSeed =
			enabled && sessionId ? (prewarmSnapshotSeedRef.current ?? null) : null;
		const base: CanonicalSessionView = {
			status: "connecting",
			verifiedSessionId: null,
			frontend: null,
			// Nothing has been painted yet, so there is no reading to hold: a pane
			// that has never had a snapshot is genuinely without readings, and a
			// held copy here would be a claim this mount never received.
			heldFrontend: null,
			cachedFrontend: seed?.cachedFrontend ?? null,
			contextCarried: false,
			pendingModel: null,
			history: null,
			cold: false,
			attaching: false,
			subscriptionId: null,
			ownerEpoch: null,
			receipt: null,
			terminal: null,
			turnsCompleted: 0,
			runsEnded: 0,
			failure: null,
			// A mount has received no stream notice yet, so nothing has said this
			// view is behind. Setting it optimistically would paint a banner over
			// every cold open and train the reader to ignore the one that matters.
			liveUpdatesPaused: false,
			liveUpdatesNotice: "none",
			liveUpdatesReloadFailed: false,
			liveUpdatesReloading: false,
			/*
			 * SEEDED, and only here. A panel mounted while a send for its own identity
			 * is already painted must paint that row in its FIRST frame: on the
			 * New-chat path this mount IS the identity flip the send triggers, and a
			 * drain reaches the panel through a passive effect - one commit too late -
			 * unless the initial state already holds it. See `seedPendingSends` for why
			 * this is a peek rather than a take, and why the drain that follows is
			 * harmless.
			 *
			 * The echo is applied OVER the cached paint rather than instead of it.
			 * They are different claims about the same first frame: the paint is this
			 * window's memory of the conversation (the click-path states this branch
			 * exists for are painted from it), and the echo is a message just sent
			 * into that conversation. Seeding the echo alone would drop the rows the
			 * click path came for; seeding the paint alone would drop the echo. So the
			 * echo composes on top of the paint and neither seam is lost.
			 */
			transcript: identity
				? seedPendingSends(identity, seed?.transcript ?? EMPTY_TRANSCRIPT)
				: EMPTY_TRANSCRIPT,
			// A cached paint is a real memory of a real transcript, but it is not the
			// owner's current state — so it says so until the snapshot lands.
			stale: seed?.stale ?? false,
			// Place and liveness travel with the paint. Coverage travels with the rows
			// until the snapshot or its already-scheduled reconcile supplies history.
			paintScroll: seed?.scroll ?? null,
			paintBusy: seed?.busy ?? false,
			paintComplete: seed ? seed.complete : null,
			cachedOpenFrame: seed?.openFrame ?? null,
			cachedHasMore: seed?.hasMore ?? false,
			missing: false,
			loadingOlder: false,
			olderFailed: false,
			// No child has been heard from yet: the snapshot that follows seeds the
			// counter from its own `live_events`.
			subagentPulses: {},
			/*
			 * The rows a cached paint was still waiting on, in the SAME frame as the
			 * rows themselves. A cache that paints result text into the object column
			 * and corrects it one read later is the jitter this hold exists to prevent,
			 * and the only place the distinction can be made is here: the rows cannot
			 * say whether their arguments are absent or merely not read yet.
			 *
			 * EMPTY for a mount with no cache: there is nothing painted to hold, and the
			 * snapshot's own flush registers its targets (`firstAttempts`).
			 */
			labelPending: seed?.owedLabels ?? NO_LABELS_PENDING,
			labelMarked: seed?.markLabels ?? NO_LABELS_MARKED,
			labelHoldLate: false,
			/*
			 * NOT hydrated, even when the initial transcript above was seeded from a
			 * pending echo. The two are different claims: an echo is this renderer's own
			 * optimistic paint of a message it just sent, while `hydrated` means an
			 * AUTHORITATIVE page for this session has been applied. A seeded echo is
			 * therefore no evidence at all about whether the conversation is empty - it
			 * is evidence that we sent something - and the panel still waits for the
			 * snapshot or the `/history` reconcile before the composer may say the
			 * conversation has nothing in it. (#118's seeding does not need hydration for
			 * what it is for: the echo makes `transcript.records` non-empty on the first
			 * frame, which is what suppresses the greeting and paints the message.)
			 */
			hydrated: false,
			// No walk of this mount has been dispatched yet; the first read raises
			// this, and its exit lowers it again.
			historyReadPending: false,
		};
		if (snapshotSeed === null) return base;
		/*
		 * THE PREWARMED SNAPSHOT IS THE INITIAL STATE (see
		 * `readPrewarmSnapshotSeed`): the fields below are the ones the flush's
		 * snapshot arm publishes on its commit, so the first commit already IS the
		 * state the replay's snapshot frame would have produced - and the covered
		 * snapshot arm then folds nothing, leaving that commit as the only one.
		 * `heldFrontend` follows `frontend` as the flush's own tail does.
		 */
		return {
			...base,
			status: "live",
			verifiedSessionId: snapshotSeed.verifiedSessionId,
			frontend: snapshotSeed.frontend,
			heldFrontend: snapshotSeed.frontend,
			// The readings are the owner's own snapshot now, not a cached display
			// copy: the cache's sanitized frontend is retired exactly as the
			// snapshot arm retires it.
			cachedFrontend: null,
			contextCarried: false,
			history: snapshotSeed.history,
			cold: snapshotSeed.cold,
			attaching: snapshotSeed.attaching,
			ownerEpoch: snapshotSeed.ownerEpoch,
			receipt: snapshotSeed.cursor,
			subagentPulses: snapshotSeed.subagentPulses,
			transcript: identity
				? seedPendingSends(identity, snapshotSeed.transcript)
				: snapshotSeed.transcript,
			stale: false,
			paintScroll: null,
			paintBusy: false,
			paintComplete: null,
			cachedOpenFrame: null,
			cachedHasMore: false,
			hydrated: snapshotSeed.hydrated,
		};
	});

	/*
	 * THE ONE WRITER OF THE VIEW, and it lands the new value on a ref BEFORE React
	 * sees anything.
	 *
	 * WHY THIS EXISTS AT ALL (review round 1, M3): the echo registry ANSWERS A
	 * QUESTION about the transcript - `peekLocalEcho` reports whether the row
	 * under an admission request id is still this app's own echo or the owner's -
	 * and that answer decides whether a failed payload is treated as delivered or
	 * handed back to the composer beside the kept row. The answer was read from
	 * inside the update,
	 * so REACT'S SCHEDULING decided it: an update already queued in the same batch
	 * (which is exactly the case that matters, the owner's row arriving as the
	 * failure resolves) meant the updater had not run when the registry asked, the
	 * answer fell back to "queued", and a delivered message was handed back to the
	 * composer as a draft - the duplicate QA measured. Computing against the ref and
	 * then committing the VALUE makes every read of the view synchronous and every
	 * mutation exactly-once, without making React render any differently.
	 *
	 * Every mutation in this hook goes through here, and that is checkable rather than
	 * aspirational: `setView` appears in this file exactly ONCE, on the line below, and
	 * `scripts/canonical-chat.test.mjs` pins the count. A bare `setView(` beside it is a
	 * write the ref cannot see, and the next commit from here spreads the stale ref over
	 * it - which is not theoretical: it is what left released labels held in round 8.
	 */
	const viewRef = useRef(view);
	// Only this visit owns the requests. Page folds consult their exact bounds
	// synchronously; neither pending flags nor promises enter the paint cache.
	type SpanFlight = {
		spanEndId: string;
		afterId?: string;
		promise: Promise<DesktopHistorySpanPage | null>;
		beforeCommit: Set<() => void>;
	};
	const spanInflightRef = useRef(new Map<string, SpanFlight>());
	/*
	 * The flush loop's handle on `settleHeldEchoes`, which is declared after it;
	 * always the latest closure, so a settle asked for by a snapshot runs for
	 * the session on screen.
	 */
	const settleHeldEchoesRef = useRef<(probe?: EchoProbe) => Promise<void>>(
		async () => {},
	);
	const commitView = useCallback(
		(
			update: (current: CanonicalSessionView) => CanonicalSessionView,
		): CanonicalSessionView => {
			const next = update(viewRef.current);
			if (next === viewRef.current) return next;
			const previous = viewRef.current.transcript;
			// Building -> ready is the same journal learning its coordinates, not
			// a rotation. A replacement view or a different known domain is not.
			if (
				previous.viewEpoch !== next.transcript.viewEpoch ||
				(previous.journalGeneration !== undefined &&
					previous.journalGeneration !== next.transcript.journalGeneration)
			)
				spanInflightRef.current.clear();
			viewRef.current = next;
			setView(next);
			return next;
		},
		[],
	);
	/*
	 * THE VIEW IS A CALLER THAT HOLDS A NOTICE, SO IT RE-WORDS IT WHEN THE
	 * LANGUAGE CHANGES (agent review round 1, M2). `session-failure-notice.ts`
	 * resolves copy at call time - rather than freezing it into module constants -
	 * precisely so the sentence a reader sees can follow the language they read.
	 * The view stores the notice for as long as the failure is terminal (until a
	 * retry succeeds or the panel remounts), so a switch made while the notice is
	 * on screen used to leave the old language there: measured as stored English
	 * after `setLocale("fr")`. Re-resolving from the notice's OWN `kind` and
	 * committing the result keeps the one sentence authority intact; nothing here
	 * knows the copy.
	 *
	 * WHY THE STORE'S LISTENER RATHER THAN `useI18nLocale()`: this hook is bundled
	 * by dozens of component harnesses whose `react` stand-ins implement only the
	 * five hooks the hook itself used. `useSyncExternalStore` is not one of them,
	 * and widening every shim to add one subscription would be a larger change
	 * than the bug. `subscribeLocale` is the store's own published seam (the same
	 * one `console-mirror.tsx` uses), and `commitView` returning the SAME state
	 * when the resolution has not changed makes a mount, or a locale the notice
	 * already speaks, cost no render.
	 */
	useEffect(() => {
		return subscribeLocale(() => {
			commitView((current) => {
				const { failure } = current;
				// A notice built without a `kind` (a component fixture, a story) has
				// nothing to re-resolve from and is left exactly as it was.
				if (!failure?.kind) return current;
				const next = noticeFor(failure.kind);
				return next.statement === failure.statement &&
					next.action === failure.action
					? current
					: { ...current, failure: next };
			});
		});
	}, [commitView]);
	/*
	 * Which session the transcript IN `view` belongs to, so the reset effect
	 * below can tell another session's rows from this one's own seeded echo.
	 *
	 * WHY THIS EXISTS RATHER THAN A SECOND SEED. `seedPendingSends` above puts a
	 * retained row in a panel's FIRST frame - and the effect below used to
	 * overwrite that same state with `EMPTY_TRANSCRIPT` one commit later, because
	 * its only question was "did the session id change". On the New-chat path the
	 * panel that mounts IS the identity flip, so its first render is the seeded
	 * one and the reset then wiped the echo it had just been given: measured in
	 * the live app, the row was seeded (records: 1 at +74 ms) and the mounted
	 * transcript read 0 records for the whole eleven seconds the pane was waiting,
	 * with the message appearing only when the owner's durable row arrived with
	 * the first frame (UX round 2, U1). Seeding again in the effect would be a
	 * second mechanism doing the initializer's job and would still lean on effect
	 * ORDER (the drain registration is declared below), so the reset asks whether
	 * this state is already this session's instead.
	 *
	 * A ref rather than state: it is read inside the effect's updater, must not
	 * schedule a render of its own, and only ever changes at a session boundary -
	 * the same moments the effect itself runs.
	 *
	 * A SESSION BOUNDARY, NOT EVERY STREAM-ID CHANGE: the mint's bridge id is not
	 * a session, and the swap to it must not read as one (see
	 * `streamChangeKeepsTranscript`, UX round 1's U1).
	 */
	const transcriptSession = useRef<string | undefined>(sessionId);
	/** Whether `transcriptSession` named a SESSION or a draft's stream; see
	 * `streamChangeKeepsTranscript`'s `previousIsSession`. */
	const transcriptWasSession = useRef(isSession);
	// Mutable side-channel for the frame pump; React state is the published,
	// coalesced view. Frames arriving between renders collect here.
	const pending = useRef<DesktopSessionFrame[]>([]);
	// Read outside the React updater (see the flush comment), so the painted set
	// is tracked here rather than through the view state itself.
	const paintedIds = useRef<TranscriptState["index"]>(EMPTY_TRANSCRIPT.index);
	/*
	 * Record ids a RECONNECT REPLAY put on the pane and no journal page has named
	 * since (#876, review round 4's R4-2). They are on screen and they are NOT
	 * evidence that the pane holds a journal row.
	 *
	 * THE INVARIANT. Rows born live on a CONTINUOUS stream are contiguous with
	 * what the pane held: the stream had no gap, so each is the next row after the
	 * last. Rows born by a REPLAY across a reconnect gap are not - the replay is
	 * exactly the discontinuity, and its newest row can sit hundreds of rows past
	 * the pane's newest held one. `heldIds` (the connection proof in `flush`) is
	 * "does a fetched page overlap a journal row this pane holds"; a replayed
	 * `message_end` is durable by `isDurableOwnerRow`, so when the replay and the
	 * snapshot fall in DIFFERENT flushes a journal-tail page ending on that row
	 * "connected" through it, the gate deferred with no read, and the pane painted
	 * the cached block, then the tail, with the rows between missing and no
	 * `hasMore`. In the SAME flush the proof is captured before the batch's
	 * commits and so never saw the replayed row; this set makes the split flush
	 * behave identically.
	 *
	 * Written where a flush folds replay events with no snapshot beside them
	 * or a disjoint snapshot still needs its bridge. Events AFTER a snapshot
	 * ride a continuous stream and are deliberately not tracked. Ordinarily a
	 * journal page releases its ids; a disjoint walk instead carries the whole
	 * chain until it joins or hands off to the pager. A missed deletion costs
	 * one extra read and can never paint a hole: the safe direction.
	 *
	 * IT TRAVELS THROUGH THE PAINT CACHE (review round 1, R1-1). The cache stores
	 * the settled rows a replay delivered like any others, and a mount that seeded
	 * them as ordinary held rows would launder them back into evidence: the user
	 * leaves between the replay's flush and the snapshot's, returns, and the page
	 * "connects" through the cached row. So the unmount writes this set beside the
	 * rows (`replayBorn` in the cache record) and a cached mount restores it,
	 * intersected with the seeded index; a different session starts empty, and a
	 * cache record without the field restores as empty (the previous behaviour).
	 *
	 * PATHS BY WHICH A REPLAY-BORN ROW COULD STILL REACH `heldIds`, audited rather
	 * than assumed: the live `replayBornIds` check (this); the paint cache (above);
	 * `seedPendingSends` and a pending echo (local/provisional, so not durable by
	 * `isDurableOwnerRow`); the snapshot seed `applyLiveSeed` (applied in the
	 * snapshot arm AFTER the page, so it is the continuous state the owner states
	 * at that instant, not a replay across the gap, and it mints streaming or
	 * unsettled rows that are not durable); `addNote` (`local:` ids, not durable);
	 * `loadOlder`/walk/tail-refresh pages (journal pages, which is what held means).
	 * Not exercised by a test: the seed row path, which is argued from the code.
	 */
	const replayBornIds = useRef<Set<string>>(new Set());
	/**
	 * The rows a PAGE delivered (`/history` or a snapshot), by record key - the only
	 * rows whose instant is the JOURNAL's (agent review round 1, F7).
	 *
	 * WHY THE DISTINCTION IS LOAD-BEARING. `record.ts` is `entry.ts * 1000` for a row
	 * a page carried - the journal's own clock - but `Date.now()` at receipt for a
	 * row that arrived live (`applyEvent`). The open-frame arm of the tail gate
	 * compares a held row's instant against the attested start of a page whose
	 * instants are the journal's, and that comparison is the arm's whole safety
	 * argument: a live row receipted after the start but journaled before it would
	 * read as "inside" and skip a walk the pane owes. So only page-born rows may
	 * carry an instant into that arm. A row that arrived live and has NOT been
	 * carried by a page since is simply left out, which makes the arm fall back to
	 * the walk - the conservative direction, never a dropped range.
	 */
	const pageBornIds = useRef<Set<string>>(new Set());
	/*
	 * Call ids a mid-turn snapshot's seed could not label, how many times we have
	 * read back for each, how deep that read had to go, and the seed order a
	 * round-end retry measures itself against. See `seedCallsMissingLabels`: the
	 * seed keeps only the settling frame, so a viewer that joins a turn in flight
	 * is handed rows with no arguments, and the arguments live in the durable
	 * transcript - which does not hold the round that is still running yet.
	 *
	 * THAT is why this outlives its flush. A single read-back at the snapshot can
	 * only label the calls whose rows became durable BEFORE the join; the round
	 * in flight becomes durable at its own turn end, so the read has to be
	 * repeated once per round for as long as the gap lasts. Capped per id rather
	 * than globally, because the gap closes for most calls on the first retry and
	 * a call that can never be labelled must not buy a history page per turn for
	 * the rest of the conversation: a rejected plan never emitted a start and has
	 * no assistant row either, so nothing will ever name it.
	 *
	 * IT ALSO OUTLIVES THE MOUNT, unlike the three refs it replaces: the state
	 * lives in `labelGaps` keyed by conversation, so a switch away and back does
	 * not make a conversation that has already painted its rows a stranger whose
	 * first paint may be held empty again (round 1, QA Q1).
	 */
	const labelGapRef = useRef<LabelGapState>(labelGapFor(sessionId));
	/**
	 * The ids THIS MOUNT has a label read out for, so teardown drops its own.
	 *
	 * `labelGapRef.current.inFlight` outlives the mount - it lives in `labelGaps`
	 * keyed by conversation - but the READS do not: this pane's walks are abandoned
	 * the moment it goes away. Without this set, the tear-down can only clear the
	 * whole in-flight set (which takes a successor's ids with it) or nothing (which
	 * leaves this pane's ids justifying a hold on a read nobody can still name).
	 * `labelGapRef.current` is re-pointed at another conversation on a session
	 * change, so the tear-down reads this set BEFORE the pointer moves - the stream
	 * effect's cleanup runs first, on the deps that moved.
	 */
	const inFlightOwned = useRef<Set<string>>(new Set());
	/*
	 * `labelGapRef.current.attempts` is the per-call count the comment above is
	 * about.
	 *
	 * `labelGapRef.current.depth` is the deepest a label read has had to go in
	 * this conversation, in rows, so a later label read never starts shallower
	 * than one that already needed that depth. The calls a round-end retry is for
	 * are the OLDEST of the gap - the newer ones were labelled by the first read
	 * - so the retry used to be sized `reconcileLimit(remaining)`, a read that got
	 * SMALLER exactly as the calls it was for got further away, and on the
	 * reported session it labelled none of them. It is floored only by a walk that
	 * actually LABELLED a call at that depth (round 1, R1): a walk that read deep
	 * and found nothing has learned nothing about where the next read should
	 * start, and flooring on it is how one unpresent call made every later retry
	 * in the session a 500-row read.
	 *
	 * `labelGapRef.current.order` is the newest snapshot seed's settled calls,
	 * oldest first: the positions a round-end retry (which arrives with no
	 * snapshot) measures its walk against, so a retry for calls of the round still
	 * running stops where the durable rows end instead of paging to the walk's
	 * bound.
	 */
	const receiptRef = useRef<{ epoch: string; seq: number } | null>(
		prewarmSnapshotSeedRef.current?.cursor ?? null,
	);
	const initialCursorRef = useRef<
		| { epoch: string; afterSeq: number; deltaResume?: boolean }
		| null
		| undefined
	>(undefined);
	if (initialCursorRef.current === undefined) {
		initialCursorRef.current = readPaintCursor(seedPaintRef.current);
	}
	const seedCursorRef = useRef<{
		epoch: string;
		afterSeq: number;
		deltaResume?: boolean;
	} | null>(initialCursorRef.current);
	const seedCachedColdRef = useRef<boolean>(
		seedPaintRef.current?.cachedCold === true,
	);
	const seedDeltaResumeBaselineRef = useRef<DeltaResumeFrontendBaseline | null>(
		seedPaintRef.current?.deltaResumeBaseline ?? null,
	);
	/**
	 * Tracks whether the pane's current hydration originated from a `cold: true`
	 * snapshot (even when that snapshot's history page already set
	 * `view.hydrated = true`). Cleared on the first `cold: true -> false`
	 * transition (which schedules one `reconcileTail` to recover durable rows
	 * appended during `[cold_snapshot, bind]`) or on a direct live `snapshot`.
	 */
	const hydratedFromColdRef = useRef(false);
	const reconnectRef = useRef<{
		epoch?: string;
		afterSeq?: number;
		deltaResume?: boolean;
	}>(initialCursorRef.current ?? {});
	const invalidatePaint = useCallback((id: string) => {
		dropPaint(id);
		// The instant paint and the baseline/cursor that attest to it are a unit.
		// A retry must not request a zero-snapshot resume over withdrawn rows.
		seedPaintRef.current = null;
		seedCursorRef.current = null;
		seedCachedColdRef.current = false;
		seedDeltaResumeBaselineRef.current = null;
		reconnectRef.current = {};
	}, []);
	// Lazy allocation avoids instantiating a discarded `AbortController` on every
	// render, and `getSessionSignal()` replaces an aborted controller immediately
	// so effect-order differences on an in-place session switch never pass a dead
	// signal into `connect()` or early history reads.
	const sessionAbortRef = useRef<AbortController | null>(null);
	const getSessionSignal = useCallback((): AbortSignal => {
		if (!sessionAbortRef.current || sessionAbortRef.current.signal.aborted) {
			sessionAbortRef.current = new AbortController();
		}
		return sessionAbortRef.current.signal;
	}, []);
	/**
	 * Ends this pane's access to the conversation; owned by the effect that holds
	 * the stream, for the reason `retryRef` is.
	 */
	const endAccessRef = useRef<(() => void) | null>(null);
	/**
	 * Which ASK a read belongs to: bumped when access ends and again when a new
	 * connection asks afresh. A refusal still in flight from before the reader
	 * pressed Try again answers the old question, and must not close the new one.
	 */
	const accessAskRef = useRef(0);
	/**
	 * Every read of this conversation's content goes through here, so the owner's
	 * refusal is acted on whichever request hears it first. The stream alone is
	 * not enough: an idle remote conversation can be read with no stream at all.
	 *
	 * Only the declared code counts. Any other failure reaches the caller's own
	 * retry untouched, so a dropped connection keeps its rows.
	 *
	 * NOT `async`, and the caller gets the request's OWN promise: a wrapper would
	 * hand every page over a microtask later than the request settled, and an open
	 * is ordered on that turn. The check hangs off the side instead, attached first
	 * so it has run before the caller's own `catch`.
	 */
	const readSession = useCallback(
		<T>(
			request: Parameters<typeof desktopResult>[0],
			options?: Parameters<typeof desktopResult>[1],
		): Promise<T> => {
			const generation = generationRef.current;
			const ask = accessAskRef.current;
			const read = desktopResult<T>(request, options);
			read.catch((error: unknown) => {
				if (
					error instanceof DesktopControlError &&
					error.status === 403 &&
					error.code === REMOTE_VIEW_DENIED_CODE &&
					generationRef.current === generation &&
					accessAskRef.current === ask
				)
					endAccessRef.current?.();
			});
			return read;
		},
		[],
	);
	const getReceipt = useCallback(() => receiptRef.current, []);
	/**
	 * The user-visible Retry, owned by the effect that holds the stream.
	 *
	 * A ref rather than a callback returned from the effect because the action
	 * has to be reachable from the published view while the effect stays the
	 * only thing that opens a subscription: the handle's `retry` reads this at
	 * call time, so it always names the CURRENT session's recovery or nothing at
	 * all.
	 */
	const retryRef = useRef<(() => void) | null>(null);
	/**
	 * The banner's reload, on `retryRef`'s lifetime rule: addressable only while
	 * this effect owns the stream, so a press after a session switch cannot
	 * reconnect the conversation the pane has left.
	 */
	const reloadRef = useRef<(() => void) | null>(null);
	/*
	 * `rehydrate`'s own door, on the same lifetime rule as `retryRef`: non-null
	 * only while this effect owns the stream, so a click after the session
	 * changed (or after unmount) cannot re-read the old session.
	 */
	const hydrateRef = useRef<(() => void) | null>(null);
	const retireHistoryWorkRef = useRef<(() => void) | null>(null);
	const generationRef = useRef(0);
	/**
	 * Identity of the LIVE SUBSCRIPTION, superseded on every `connect`.
	 *
	 * The session `generation` above answers "is this still the same visit", which
	 * is the right question for an effect teardown and the wrong one for a queued
	 * frame: a resync or a peer rebind opens a new subscription INSIDE one visit,
	 * so a callback the old subscription already handed to the transport would
	 * still pass a generation check. `connect` reads and increments this, and the
	 * callback refuses anything that is not its own connection.
	 */
	const connectionRef = useRef(0);
	// A gap on the same socket can fence HTTP pages without replacing their work.
	const historyBoundaryRef = useRef(0);
	const historyReadAuthority = useCallback(() => {
		const generation = generationRef.current;
		const connection = peerStreamEpochRef.current;
		const boundary = historyBoundaryRef.current;
		const viewEpoch = viewRef.current.transcript.viewEpoch;
		return {
			key: `${generation}#${connection}#${boundary}#${viewEpoch}`,
			isCurrent: () =>
				generationRef.current === generation &&
				peerStreamEpochRef.current === connection &&
				historyBoundaryRef.current === boundary &&
				viewRef.current.transcript.viewEpoch === viewEpoch,
		};
	}, []);

	useEffect(() => {
		if (!sessionId || !enabled) return;
		const generation = ++generationRef.current;
		// Snapshot bodies must be judged against the negotiation that produced them,
		// even if options or the live connection changed before this rAF.
		const snapshotSources = new WeakMap<
			object,
			{
				orderRead: JournalOrderRead;
				connection: number;
				projection: HistoryProjection;
				identityVerified: boolean;
			}
		>();
		/*
		 * The frame pump's receipt high-water mark. It is LOCAL to this stream
		 * effect, not the reconnect cursor: a fresh `open` starts a new receipt
		 * domain, while the reconnect cursor survives to ask for the missing tail.
		 * `receiptRef` below remains the published/reconnect cursor and is updated
		 * only for frames accepted by this guard.
		 */
		let acceptedReceipt: { epoch: string; seq: number } | null = null;
		/*
		 * The seed cursor of the prewarmed snapshot this visit mounted from, armed
		 * ONLY when the subscription ADOPTED that prewarm: the covered-snapshot
		 * frame guard below may skip a frame only for the connection the seed's
		 * state came from, never for a later stream that opened its own connection.
		 * Cleared at every `connect()` and set by the adoption decision.
		 */
		let adoptedSeedCursor: DesktopStreamCursor | null = null;
		/*
		 * The covered prewarmed replay snapshots this connection delivered, each
		 * mapped to the trace token that saw it. The flush that applies the batch
		 * stamps the trace's `flush` mark from here, so `replay`..`flush` measures
		 * the wait the rAF flush added (zero when the snapshot applied in its
		 * delivery task; see open-trace.ts's replay fields).
		 */
		const coveredReplayFrames = new WeakMap<
			object,
			{ sessionId: string | undefined; token: number | null }
		>();
		let askReplayCutoff: (DesktopStreamCursor & { connection: number }) | null =
			null;
		const askIngress = new WeakMap<
			object,
			{ connection: number; deliver?: LiveAskDelivery }
		>();
		/*
		 * WHETHER A SNAPSHOT'S HISTORY PAGE IS FENCED OUT - THE PAGE, NEVER THE
		 * FRAME. A snapshot is tagged with the order revision current when it was
		 * parsed; if a generation install moved the revision before the frame is
		 * applied (the mount-time order repair's `sessions.get` landing first is
		 * the measured case), its page may have been projected under the domain
		 * that install replaced. The page is kept only when it names, as a
		 * non-empty string, the generation the transcript now holds: generation
		 * equality is what says the page's ordering is the installed one, and the
		 * install at journal-order.ts is `orderRevision`'s only incrementer. The one
		 * other writer, `clearTranscript`, resets the revision and the generation
		 * together, and a page then meets no current generation and is fenced - the
		 * conservative direction. A page with no generation proves nothing, so it
		 * is dropped too.
		 *
		 * The frame itself always applies. Skipping the whole snapshot is what left
		 * the pane on "Loading conversation…" for good: the connection's first
		 * snapshot is the only frame that publishes `frontend`, the snapshot
		 * deadline was already cleared when the frame arrived, and nothing retried.
		 * A dropped page is owed to the `/history` reconcile walk instead (see
		 * `fencedPage` in the flush).
		 */
		const snapshotPageFenced = (
			frame: Extract<DesktopSessionFrame, { type: "snapshot" }>,
			transcript: TranscriptState,
		) => {
			const dispatched = snapshotSources.get(frame)?.orderRead;
			if (
				dispatched === undefined ||
				currentOrderRevision(transcript) === dispatched.revision
			)
				return false;
			const generation = frame.payload.history.journal_generation;
			return !(
				typeof generation === "string" &&
				generation.length > 0 &&
				generation === transcript.journalGeneration
			);
		};
		let dispose: (() => void) | null = null;
		/*
		 * True while WE are the reason the stream is being torn down.
		 *
		 * The two transports disagree about what an `end` means, and this hook has
		 * to survive both: Electron's relay says nothing when a subscription is
		 * dropped, while the browser EventSource path emits `end` from its own
		 * dispose (see `subscribeDesktopStream`). Treated as a failure, that
		 * self-inflicted `end` consumed a second retry attempt per failure AND
		 * re-entered `connect()` from inside the teardown - so the budget was spent
		 * at double rate and two subscriptions raced, which is the opposite of the
		 * bounded recovery this exists for.
		 */
		let closingIntentionally = false;
		let raf = 0;
		let fallback = 0;
		/** Failed connection attempts since the last snapshot; see
		 * `STREAM_RETRY_DELAYS_MS` for the budget this counts against. */
		let attempt = 0;
		let retryTimer = 0;
		let reconcileTimer = 0;
		// Recovery belongs to the history currently being painted, not merely to
		// the session visit. When an open/reset replaces it, old promises no longer
		// own the pending indicator, label holds, or the right to retry or seal.
		const newHistoryWork = () => ({
			pending: 0,
			latest: 0,
			labels: new Map<string, symbol>(),
		});
		let historyWork = newHistoryWork();
		let earlyEchoProbe:
			| { sources: EchoProbeSources; viewEpoch: number }
			| undefined;
		const supersedeHistoryWork = () => {
			historyBoundaryRef.current += 1;
			if (reconcileTimer) window.clearTimeout(reconcileTimer);
			reconcileTimer = 0;
			for (const id of historyWork.labels.keys()) {
				labelGapRef.current.inFlight.delete(id);
				inFlightOwned.current.delete(id);
			}
			historyWork = newHistoryWork();
			earlyEchoProbe = undefined;
		};
		const replaceHistorySource = (state: CanonicalSessionView) => {
			supersedeHistoryWork();
			return state.historyReadPending || state.loadingOlder || state.olderFailed
				? {
						...state,
						historyReadPending: false,
						loadingOlder: false,
						olderFailed: false,
					}
				: state;
		};
		retireHistoryWorkRef.current = supersedeHistoryWork;
		let verifiedResumeOpen: DesktopSessionFrame | undefined;
		// A retry can retain the actual (unsanitized) live view. Its proof is
		// local to this stream effect, never a paint-cache or cross-session fact.
		let liveBridgeEpoch: string | undefined;
		let liveRetry: DesktopStreamCursor | undefined;
		let verifiedLiveOpen: DesktopSessionFrame | undefined;
		// A delta-resumed open announces the end of replay, not delivery of
		// that prefix. Echo settlement and cached paint share this one barrier.
		let replayCut:
			| {
					cutoff: DesktopStreamCursor;
					viewEpoch: number;
					ids?: ReadonlySet<string>;
					sawHeartbeat: boolean;
			  }
			| undefined;
		const replayPending = () =>
			Boolean(
				replayCut &&
					acceptedReceipt?.epoch === replayCut.cutoff.epoch &&
					acceptedReceipt.seq < replayCut.cutoff.seq &&
					!replayCut.sawHeartbeat,
			);
		const takeResumedEchoes = () => {
			if (!replayCut || replayPending()) return;
			const cut = replayCut;
			replayCut = undefined;
			if (
				acceptedReceipt?.epoch === cut.cutoff.epoch &&
				viewRef.current.transcript.viewEpoch === cut.viewEpoch
			)
				return cut.ids;
		};
		const flushEarlyEchoProbe = () => {
			if (
				!earlyEchoProbe ||
				historyWork.pending > 0 ||
				reconcileTimer ||
				generationRef.current !== generation
			)
				return;
			const { sources, viewEpoch } = earlyEchoProbe;
			earlyEchoProbe = undefined;
			if (viewRef.current.transcript.viewEpoch !== viewEpoch) return;
			const authority = historyReadAuthority();
			const subscription = dispose;
			void settleHeldEchoesRef.current({
				...sources,
				isCurrent: () => authority.isCurrent() && dispose === subscription,
			});
		};
		const probeEarlyEchoes = (sources: EchoProbeSources) => {
			const transcript = viewRef.current.transcript;
			if (transcript.journalMode || !transcript.echoCandidates?.length) return;
			const previous =
				earlyEchoProbe?.viewEpoch === transcript.viewEpoch
					? earlyEchoProbe.sources
					: undefined;
			earlyEchoProbe = {
				sources: mergeEchoProbeSources(previous, sources),
				viewEpoch: transcript.viewEpoch,
			};
			flushEarlyEchoProbe();
		};
		/**
		 * History reads spent per settled job whose `job_result` row has not
		 * painted (`settled-job-rows.ts`). Bounded so a result that never becomes
		 * visible - filtered by the backend, or swept from the roster - cannot
		 * drip a read behind every later cursor move.
		 */
		const jobResultReads = new Map<string, number>();
		/** Armed per connection until its first snapshot; see `STREAM_SNAPSHOT_DEADLINE_MS`. */
		let snapshotTimer = 0;
		/** The one silent re-check after a fired bound; see `STREAM_SNAPSHOT_RECHECK_MS`. */
		let recheckTimer = 0;
		let rechecked = false;
		const clearSnapshotTimer = () => {
			if (!snapshotTimer) return;
			window.clearTimeout(snapshotTimer);
			snapshotTimer = 0;
		};

		/**
		 * Read the durable tail back and merge it, walking further back until a
		 * fetched page has reached BOTH seams this walk owes: the rows the frame
		 * batch painted, and the rows this pane held before it (#876).
		 *
		 * WHY A SNAPSHOT ALONE CANNOT BUY THIS READ. A snapshot's history page used to
		 * be read `through_id=<the owner's published history_cursor>`, so its newest
		 * entry WAS that cursor by construction — the two agreed even when the cursor
		 * was stale. That made the page unverifiable from the frame: a page stopping
		 * short of the durable tail (rows written after the cursor was captured, e.g.
		 * while this reader was on another conversation) was non-empty and reported
		 * `cursor_missing: false`, indistinguishable from a complete one. Comparing
		 * `history.entries` against `frontend.snapshot.history_cursor` therefore proved
		 * nothing — they were one value on two fields.
		 *
		 * THE SENTENCE THAT REPLACED IT is that the two owner shapes ARE now
		 * distinguishable from the frame alone, by the one test no cursor-bounded page
		 * can pass: a page whose newest entry is NOT the published cursor has served
		 * rows PAST its own watermark, which only a page read from the journal's tail
		 * can do. So a page that is non-empty, ends on a row this viewer already had on
		 * screen, and extends past the cursor is the journal tail and this viewer is at
		 * it: nothing exists between them to fetch, and the read is skipped (see
		 * `needsReconcile` below). Everything else still reads, including the shape
		 * this read was written for — a page ending AT the cursor, and a page whose
		 * newest row this viewer never painted.
		 *
		 * AND THAT SKIP IS BOUNDED BY THE SEAM, NOT THE FRAME (#876). "The page is
		 * the journal's tail" is a fact about the journal; it says nothing about
		 * whether the page CONNECTS to what this pane holds. A reopen whose cached
		 * block sat hours behind the page took the skip as unconditional and lost
		 * the five hours between them — so the journal-tail arm of the gate asks the
		 * held question too (`pageIsPaintedTail` below), and the walk carries the
		 * same seam as its second connection.
		 *
		 * THE BOUND, which is different in the two cases:
		 *
		 *  - something WAS painted (the common case): the first read is the tail,
		 *    and it is the only one unless it fails a CONNECTION — the walk then
		 *    continues until both are made: to the rows this batch painted, and to
		 *    the rows the pane HELD before it (`heldIds`, captured before this
		 *    flush's own commits; a held set that included this batch's rows would
		 *    make the test true by construction, which is #876's stand-down). The
		 *    walk is stopped by `has_more` or by `RECONCILE_WALK_MAX_ROWS` (500
		 *    rows, read in `RECONCILE_TAIL_ENTRIES`-sized pages). A snapshot whose
		 *    page already connects costs exactly one page, which is what this path
		 *    paid before the guard existed.
		 *  - NOTHING was painted (a cold or cursor-less snapshot, an attention
		 *    frame naming an unpainted anchor with no snapshot in the batch): no
		 *    fetched page can ever satisfy the connection test, so a walk would run
		 *    to its bound for nothing — five sequential reads, and five full file
		 *    passes on the owner side, where one page is the whole coverage. One
		 *    page, then out.
		 *
		 *    A LABEL walk is the exception, and it is why this bound is stated as
		 *    "one page unless the read has a goal": a round-end retry paints no
		 *    snapshot and the calls it is for are the OLDEST of the gap, so it pages
		 *    with `before_id` until every target is named, until a page holds the row
		 *    that opened the turn (`pageOpensTurn`), or until the row or request
		 *    bound stops it — see `walkTail`. Continuing in
		 *    `RECONCILE_TAIL_ENTRIES`-sized pages was also wrong for it: a further
		 *    page is sized `reconcileLimit(stillBehind)`, and never below the depth a
		 *    walk has already had to reach.
		 *
		 * `painted` is built from the FRAMES, not from the painted view: an
		 * updater runs lazily, so at this point the view may not hold what this
		 * very flush painted, and a connection test against a stale view would
		 * walk back on every open. `heldIds` is the opposite side of the same
		 * capture, for the opposite reason: it must NOT include this flush's own
		 * rows, so it is read from `paintedIds` before any commit this flush can
		 * run.
		 */
		/**
		 * Charge one read's worth of the per-call budget, and record that a read is IN
		 * FLIGHT for those calls.
		 *
		 * ONE PLACE, because both facts are inseparable: an id's budget is spent by a
		 * read that asked about it, and while that read is out the backstop may not fire
		 * (round 2, U4). The failure arm charges too - a read that FAILED is an attempt
		 * spent even though it named nothing, which is what keeps the refusing-owner
		 * route settling promptly instead of at the backstop (round 2, Q-2: 25.0 s
		 * against the 0.2 s it used to take).
		 */
		const chargeLabelAttempts = (ids: Iterable<string>) => {
			for (const id of ids)
				labelGapRef.current.attempts.set(
					id,
					(labelGapRef.current.attempts.get(id) ?? 0) + 1,
				);
		};

		/**
		 * Let the stand-in speak for the rows whose label can no longer be found.
		 *
		 * RELEASED WHEN THE LABEL IS SETTLED, NOT WHEN A READ ENDS. A read ending is
		 * not the same fact as "this call cannot be labelled": a walk that stopped
		 * short, a page that did not reach a call's assistant row, a failed attempt
		 * with a retry left, a snapshot whose seed will nominate the call again - in
		 * every one of those a read is still coming, and painting the stand-in in the
		 * meantime is the repaint the hold exists to prevent (review round 1, M1 and
		 * U1: the release was per-WALK, so a row could flip on the very next page of
		 * the same walk). So an id leaves the hold when - and only when - the view has
		 * the command (`argsByCall`, whatever read produced it) or the call's per-call
		 * read budget is spent with nothing found anywhere (`labelOwed`), which is the
		 * terminal case the stand-in is the truth for.
		 *
		 * NO IDS NAMED MEANS EVERY HELD ID: a RETRY walk's targets are already in
		 * `painted`, so its `pending` set is empty and a release keyed to that set
		 * could never settle the ids the retry just spent the budget of.
		 *
		 * THROUGH THE ONE WRITER, and the wall-clock backstop is deliberately NOT
		 * cancelled here: it follows the SET (see the effect below), so a partial
		 * release leaves the remaining rows their own deadline rather than a row held
		 * with no bound at all.
		 */
		const releaseLabelPending = (ids?: readonly string[]) => {
			commitView((state) => {
				const releasing = new Set<string>();
				for (const id of ids ?? state.labelPending) {
					if (!state.labelPending.has(id)) continue;
					if (
						labelOwed(
							labelGapRef.current,
							state.transcript.argsByCall,
							id,
							turnRunning(state),
						)
					)
						continue;
					releasing.add(id);
				}
				/*
				 * AND THE MARKED SET IS PRUNED BY THE SAME PREDICATE (round 4). A marked id is
				 * one whose hold a refusal ended while it was still owed, so "still owed" is the
				 * whole of its claim - and the moment that stops being true the stand-in is the
				 * truth, exactly as it is for a held id. Without this the mark would outlive its
				 * own justification and hold a row to the backstop after a round ending whose
				 * retry refused too: measured on the app's refused-plus-round-ending arm, whose
				 * stand-in belongs at ~4.1 s rather than at the 25 s bound.
				 *
				 * READ OFF THE WHOLE SET rather than the caller's `ids`: a walk names the calls it
				 * was for, and a marked id whose walk has ended is decided by the rule like any
				 * other. `argsByCall` is the `labelled` view here, so an id a page has since named
				 * is pruned in the same pass.
				 */
				let marked: Set<string> | null = null;
				for (const id of state.labelMarked) {
					if (
						labelOwed(
							labelGapRef.current,
							state.transcript.argsByCall,
							id,
							turnRunning(state),
						)
					)
						continue;
					marked = marked ?? new Set(state.labelMarked);
					marked.delete(id);
				}
				if (releasing.size === 0 && !marked) return state;
				const left = new Set(state.labelPending);
				for (const id of releasing) left.delete(id);
				return {
					...state,
					labelPending: left.size ? left : NO_LABELS_PENDING,
					labelMarked:
						marked && marked.size === 0
							? NO_LABELS_MARKED
							: (marked ?? state.labelMarked),
				};
			});
		};

		/**
		 * End the hold on the rows this REFUSAL released, and keep their mark standing.
		 *
		 * THE OTHER EXIT OF A WALK THAT NAMED NOTHING. `releaseLabelPending` answers "is
		 * this call owed to a read?" and, on the refusing route, answering it alone paints
		 * the call's OUTPUT - right for an owner that will refuse forever, wrong for one
		 * whose round ending is about to name the call, and the two are the same walk up
		 * to the instant the answer would arrive (see `labelMarked` on the view). So a
		 * refused stand-down does not decide between them: it ends the hold, because no
		 * read is in flight for these ids any more, and hands the ids to the mark, which
		 * states no fact and therefore cannot state the wrong one.
		 *
		 * ONLY THE IDS THE REFUSAL ACTUALLY RELEASED. An id absent from `labelPending`
		 * was not held by this walk - a page named it, or its hold had already ended - and
		 * marking it would put the cue on a row whose exit this refusal did not decide.
		 * Marking is also idempotent, so the retries of one refusal cost nothing here.
		 */
		const markRefusedTargets = (ids: Iterable<string>) => {
			commitView((state) => {
				let left: Set<string> | null = null;
				let marked: Set<string> | null = null;
				for (const id of ids) {
					if (!state.labelPending.has(id)) continue;
					left = left ?? new Set(state.labelPending);
					left.delete(id);
					marked = marked ?? new Set(state.labelMarked);
					marked.add(id);
				}
				if (!left || !marked) return state;
				return {
					...state,
					labelPending: left.size ? left : NO_LABELS_PENDING,
					labelMarked: marked,
				};
			});
		};

		const reconcileTail = async (
			generation: number,
			painted: ReadonlySet<string>,
			labels: LabelWalk = NO_LABEL_WALK,
			/**
			 * Which attempt this is on the NOTHING-PAINTED failure path below, 1-based so
			 * it names a delay in `STREAM_RETRY_DELAYS_MS` directly. A parameter rather
			 * than a local because the retry re-enters this function: a counter inside it
			 * would reset to the first delay on every re-entry, which is a backoff that
			 * never backs off. Callers that are not retrying (`flush`, `reopen`) omit it.
			 */
			historyAttempt = 1,
			/**
			 * Reports what each page of this walk COST, in rows, so the caller can
			 * charge a bounded budget to the read it caused. Only the settle path
			 * passes one: its read is speculative, and `LABEL_SETTLE_ROWS_MAX` is
			 * what bounds the waste where the per-call attempt budget cannot
			 * (review round 1, R2).
			 */
			onSpend?: (rows: number) => void,
			/**
			 * The rows THIS PANE HELD before the batch, as record ids — the seam
			 * BEHIND the fetched pages that the walk must also reach before it may
			 * stand down (#876; `walkTail` carries both connections). Defaults to
			 * `painted`: a caller with no separate held set (the retry paths, whose
			 * connection target IS what is already on screen) means the two sets are
			 * one.
			 */
			held: ReadonlySet<string> = painted,
			/**
			 * The oldest row the batch's own snapshot page DELIVERED, or `null` when
			 * the batch carried none (every retry path, and any flush without a
			 * snapshot). It is the only edge a seal may cut at when the walk itself
			 * fetched nothing: a row the journal handed over, as opposed to a row that
			 * merely happens to be new on the pane (#876, review round 3).
			 */
			batchEdge: TailEdge | null = null,
			echoBeforeMs = 0,
			emptySnapshotCut?: EmptySnapshotCut,
			canAdmitPage = historyReadAuthority().isCurrent,
			latest = true,
		) => {
			const work = historyWork;
			const ownsWork = () =>
				generationRef.current === generation && historyWork === work;
			// Gap/close can invalidate the walk's data without ending its bounded
			// HTTP refusal recovery. Only an actual replacement retires its work.
			const scope: HistoryWalkScope = {
				canAdmitPage,
				ownsWork,
				refused: false,
			};
			work.pending += 1;
			if (latest) work.latest += 1;
			if (generationRef.current === generation) {
				commitView((current) =>
					current.historyReadPending
						? current
						: {
								...current,
								historyReadPending: true,
								syncingLatest: latest || current.syncingLatest,
							},
				);
			}
			/*
			 * `labelPending` is released on EVERY exit of this walk except the one that
			 * hands the same walk to a timer (the nothing-painted backoff below), which
			 * carries the ids with it. A walk that ends by label, by bound, by failure
			 * or by a newer generation all mean the same thing to a row: its first read
			 * is over, so the stand-in may speak again.
			 */
			/*
			 * THIS WALK IS A PENDING READ FOR ITS TARGETS, which is what term (a) of the
			 * rule reads: while the walk is out - including between its own pages - the rows
			 * it is for are held. Dropped when the walk ends, or kept when a retry timer
			 * takes it over, because that read is still pending.
			 *
			 * `inFlightOwned` records what this MOUNT put there so a tear-down can drop
			 * its own and nothing else (see its declaration).
			 */
			const labelOwner = Symbol();
			for (const id of labels.targets) {
				work.labels.set(id, labelOwner);
				labelGapRef.current.inFlight.add(id);
				inFlightOwned.current.add(id);
			}
			let handedOff = false;
			try {
				handedOff = await walkTail(
					generation,
					painted,
					held,
					batchEdge,
					labels,
					historyAttempt,
					echoBeforeMs,
					scope,
					onSpend,
					emptySnapshotCut,
				);
			} finally {
				/*
				 * The walk is over unless a timer owns it: drop the pending read and let the
				 * release answer the rule.
				 *
				 * WHAT THAT ANSWER IS DEPENDS ON THE TURN, and the refusing-owner route changed
				 * with `turnRunning` (agent review round 3, M3). Term (a) is now false - the read
				 * the walk stopped making is not pending - but the call is still owed while the
				 * owner's turn runs, because a durable round ending can still name it. Measured
				 * on the built app: 26 rows mark from 2 196 ms and the stand-in lands at
				 * 25 197 ms (the backstop's first fire, nothing in flight), where round 3's head
				 * settled at 413 ms because term (b) was inert and a walk that fell short
				 * released everything it could not name - which is exactly the release that the
				 * round's own `turn_end` then repainted, 68 stand-in -> command flips. The turn
				 * ending is what releases them promptly, and the round's own cases assert both
				 * directions. No ids are named to the release, because a RETRY walk is already
				 * painted (its own `pending` is empty) and the RULE, not the walk, decides what
				 * is owed.
				 *
				 * DROPPED BY TARGET, NOT `clear()` (agent review round 3, M2's second half):
				 * the settle path's read and this walk's retry can both be out for one
				 * conversation, and a wholesale clear let whichever finished first wipe the
				 * other's pending ids - a release on a read that was still running.
				 */
				/*
				 * The read is over - or a timer owns it, and the backoff gap until it
				 * re-enters is not painted (the row's own words are true across that
				 * gap, and the alternative is a count nobody can lower if the timer is
				 * torn down before it fires). Only the LAST walk out clears the paint;
				 * the write is unconditional because false on a view that is already
				 * false is free, and a live walk's count keeps it true.
				 */
				work.pending -= 1;
				if (latest) work.latest -= 1;
				if (
					ownsWork() &&
					(work.pending === 0 || (latest && work.latest === 0))
				) {
					commitView((current) => ({
						...current,
						historyReadPending: work.pending > 0,
						syncingLatest: work.latest > 0 || replayPending(),
					}));
				}
				if (!handedOff && ownsWork()) {
					const refusedTargets: string[] | undefined = scope.refused
						? []
						: undefined;
					for (const id of labels.targets) {
						if (work.labels.get(id) !== labelOwner) continue;
						work.labels.delete(id);
						inFlightOwned.current.delete(id);
						labelGapRef.current.inFlight.delete(id);
						refusedTargets?.push(id);
					}
					// A refusal transfers only this walk's own holds to marks, even
					// across a gap. Do it before the release can show their output.
					if (refusedTargets?.length) markRefusedTargets(refusedTargets);
					releaseLabelPending();
					// Only the last current walk out can release a probe after sealing.
					flushEarlyEchoProbe();
				}
			}
		};

		/**
		 * The body of `reconcileTail`; answers whether a timer now owns the walk.
		 *
		 * THE ONE EXIT THAT SEALS (#876). `walkPages` has a dozen ways out, and the
		 * hole this exists for is the same however the walk left: it fetched the
		 * tail, never reached the rows the pane held, and stopped (a bound, the
		 * failure stand-down, the label floor, a page budget). Each of those used
		 * to leave the held block painted beside the fetched tail with the gap
		 * between them unmarked, and the cursor still pointing BEFORE the held
		 * block, so no later "load earlier" could ever page into the gap. Doing the
		 * seal here, after `walkPages` returns, covers every exit with one
		 * statement instead of one per `return`, and a new exit added to the walk
		 * later is covered without anyone remembering to.
		 *
		 * WHICH EXITS DO NOT SEAL, and why each is not a hole:
		 *  - a timer owns the walk (`handedOff`): the walk is not over, and the
		 *    re-entry carries the same held set;
		 *  - the generation moved: this pane no longer shows these rows;
		 *  - the connection or history was replaced (including `/clear`): the
		 *    old seam cannot set paging over the replacement viewport;
		 *  - the held seam was reached (`reachedHeld`), or nothing was held: the
		 *    fetched chain is contiguous with every row the pane has;
		 *  - the journal ran out (`!hasMore`): there is nothing behind the fetched
		 *    chain to be missing, so a held row older than it is not a hole but a
		 *    row the journal no longer has, which this change leaves to the
		 *    behaviour it always had;
		 *  - no page was fetched: there is no fetched edge to seal AT.
		 */
		const walkTail = async (
			generation: number,
			painted: ReadonlySet<string>,
			held: ReadonlySet<string>,
			batchEdge: TailEdge | null,
			labels: LabelWalk,
			historyAttempt: number,
			echoBeforeMs: number,
			scope: HistoryWalkScope,
			onSpend?: (rows: number) => void,
			emptySnapshotCut?: EmptySnapshotCut,
		): Promise<boolean> => {
			const seam: WalkSeam = {
				keys: new Set(),
				oldest: null,
				hasMore: false,
				joined: false,
				reachedHeld: held.size === 0,
				// Prefer the walked boundary; the busy snapshot is the fallback
				// if the route fails without providing a usable page.
				echoBeforeMs,
			};
			const handedOff = await walkPages(
				generation,
				painted,
				held,
				batchEdge,
				labels,
				historyAttempt,
				seam,
				scope,
				onSpend,
				emptySnapshotCut,
			);
			if (handedOff || !scope.canAdmitPage()) return handedOff;
			// Only the current walk can retire its exclusions. An interrupted walk
			// leaves every page untrusted across replacement or a cache handoff.
			if (batchEdge?.bridge) {
				for (const id of painted) replayBornIds.current.delete(id);
				for (const id of seam.keys) replayBornIds.current.delete(id);
			}
			// Some snapshots owe the existing tail walk (e.g. an empty or
			// cursor-missing page). Let the whole walk carry the echo first;
			// its last bounded page can then expose the same stale-echo debt.
			if (seam.echoBeforeMs > 0 && viewRef.current.frontend?.streaming === true)
				probeEarlyEchoes({ beforeMs: seam.echoBeforeMs });
			if (seam.reachedHeld) return handedOff;
			/*
			 * A BATCH THAT ALREADY TOUCHES WHAT THE PANE HELD IS ONE BLOCK, so a chain
			 * joined to it is joined to the held rows too, whatever else ended the walk.
			 * `painted === held` is a caller with no separate batch (the retry paths),
			 * where the intersection is the whole set and proves nothing.
			 *
			 * BOTH SIDES ARE RECORD KEYS (review round 4, R4-1): `painted` is built from
			 * `entryRecordKey` of the batch's page entries and `held` from the view's
			 * record ids, so a page that touches the held block only through a TOOL row
			 * (`tool:<call_id>`, the top of every busy turn) is seen as touching it.
			 */
			const batchTouchesHeld =
				painted !== held && [...painted].some((id) => held.has(id));
			if (batchTouchesHeld && seam.joined) return handedOff;
			let edge: TailEdge | null;
			if (seam.oldest) {
				// A journal that ends at the fetched chain has nothing behind it to be
				// missing: `hasMore` would be a claim the journal contradicts.
				if (!seam.hasMore) return handedOff;
				edge = {
					id: seam.oldest.id,
					generation: seam.oldest.generation,
					ts: Math.round((seam.oldest.ts ?? 0) * 1000),
				};
			} else {
				/*
				 * No page of the walk arrived (an empty answer, or the read failed). A
				 * seal needs an edge the journal DELIVERED and a held block provably
				 * disjoint from it, and the only candidate left is the batch's own
				 * snapshot page: its oldest entry (`batchEdge`), sealed only when that
				 * page does not touch the held rows (`batchTouchesHeld`) and says the
				 * journal goes on behind it. No snapshot page (`batchEdge` null) means
				 * there is no proof of a disjoint block at all, so nothing is sealed.
				 *
				 * WHY NOT "THE OLDEST DURABLE ROW THE PANE DID NOT HOLD BEFORE". That was
				 * the edge in rounds 1-2 and it was wrong three ways: a tool that settled
				 * mid-flush (CI: 93 rows -> 2), a row born live in a flush that carried no
				 * page (review round 3, R3-1: any tool that starts and ends in one flush),
				 * and a pre-flush index that a walk's own commits never refreshed (QA
				 * round 3, Q3-1). Each is a row that is NEW on the pane without being a
				 * row the journal delivered, and its `ts` is the viewer's clock, newer
				 * than the whole held block. Keying the edge to the page removes the
				 * class rather than one member of it.
				 */
				if (batchTouchesHeld || !batchEdge) return handedOff;
				edge = batchEdge;
			}
			if (!edge) return handedOff;
			const sealed = commitView((current) => {
				const transcript = sealDisjointBlock(
					current.transcript,
					{ ...edge, recover: batchEdge?.bridge },
					seam.keys,
				);
				return transcript === current.transcript
					? current
					: { ...current, transcript };
			});
			// The ref is "the index the last commit left behind": the next flush asks
			// it what the pane holds, and a dropped row it still listed would make a
			// page "connect" to a row that is no longer on screen.
			paintedIds.current = sealed.transcript.index;
			return handedOff;
		};

		/** The walk itself; see `walkTail` for what happens when it ends. */
		const walkPages = async (
			generation: number,
			painted: ReadonlySet<string>,
			held: ReadonlySet<string>,
			batchEdge: TailEdge | null,
			labels: LabelWalk,
			historyAttempt: number,
			seam: WalkSeam,
			scope: HistoryWalkScope,
			onSpend?: (rows: number) => void,
			emptySnapshotCut?: EmptySnapshotCut,
		): Promise<boolean> => {
			const { canAdmitPage, ownsWork } = scope;
			const fetchedIds = new Set<string>();
			let beforeId = batchEdge?.continueBefore ? batchEdge.id : undefined;
			let rows = 0;
			let requests = 0;
			/** Whether some page has overlapped the painted rows yet; latched. */
			let joined = beforeId !== undefined;
			/**
			 * Whether some fetched page has reached the rows THIS PANE HELD before the
			 * batch — the walk's second seam (#876). `joined` alone asked "does the
			 * fetch meet what this BATCH painted", which the first tail fetch
			 * satisfies by construction whenever the batch carried a snapshot page;
			 * the seam behind that page — the cached block a reopen came back with —
			 * needs its own reach, or the walk stands down over a hole. Nothing held
			 * (a cold open) is satisfied by definition: no seam exists behind the page
			 * for a walk to close.
			 */
			let reachedHeld = held.size === 0;
			/** Whether a fetched page has reached the row this turn opened with. */
			let reachedTurnStart = false;
			/*
			 * WHETHER THE PANE WAS COLD WHEN THIS WALK STARTED, captured here rather
			 * than read from `state` at commit time (remote-load-hydration). The first
			 * request goes out a synchronous instant after this line, so this is the
			 * cold value the ANSWER was given under - and the answer's meaning depends
			 * on it: a peer's empty page answered while cold proves nothing (see the
			 * proof rule in the page commit below), while one answered after a warm
			 * may. Reading `state.cold` at commit instead would let a warm that landed
			 * WHILE the read was in flight re-classify the stale cold answer as
			 * authoritative - the exact over-claim this capture exists to keep out.
			 */
			const coldAtDispatch = viewRef.current.cold;
			/*
			 * THE RECEIPT THE PANE HAD WHEN THIS READ WENT OUT, captured beside the
			 * other dispatch witnesses. It is what lets a page commit answer the one
			 * question content cannot: was a row on screen written by a frame NEWER
			 * than this read? (`applyHistoryPage`'s `readWitness`.)
			 */
			const receiptNow = receiptRef.current;
			const readWitnessAtDispatch: DesktopStreamCursor | null = receiptNow
				? { epoch: receiptNow.epoch, seq: receiptNow.seq }
				: null;
			/*
			 * THE LABEL GOAL, the half the walk used to lack. It stopped as soon as a
			 * page CONNECTED to a painted row, but the label gap needs a page that
			 * reaches back to the OLDEST missing call's assistant row, which on a turn
			 * of more than a page of calls is many rows past the connection. So the walk
			 * now also keeps paging until no target is still behind what it has read
			 * (`labelTargetsBehind`), and connecting is one required condition rather
			 * than a sufficient one (`reconcileWalkDone`). Measured on the reported
			 * session (`<session>`, 134 calls in one turn): the old rule left 23 calls
			 * labelled only by their output after the first read, and the round-end
			 * retry labelled none of them.
			 */
			const found = new Set(labels.found);
			const behind = () =>
				labelTargetsBehind(labels.order, labels.targets, found);
			/**
			 * The target calls still BEHIND what has been read, by the walk's own rule
			 * (`labelTargetsBehindIds`): evicted-and-unfound targets, then targets older
			 * than the oldest call a page has named. Round 4's R11 is why the floor is
			 * given this set rather than every unfound target — a call of the round still
			 * running is newer than everything found and no page can label it yet, so
			 * letting it refuse the floor bought pages that could not end the walk.
			 */
			const behindIds = (): string[] =>
				labelTargetsBehindIds(labels.order, labels.targets, found);
			/**
			 * The orphans still unfound, with the instant their own result row was
			 * journaled: the floor's second input (R6a). An orphan whose instant the
			 * page did not state contributes nothing, which leaves the floor to the
			 * seed's targets.
			 */
			const behindOrphanInstants = (): Map<string, number> => {
				const behind = new Map<string, number>();
				for (const id of orphans) {
					if (found.has(id)) continue;
					const at = orphanStarts.get(id);
					if (at !== undefined) behind.set(id, at);
				}
				return behind;
			};
			/*
			 * Calls a page showed the RESULT of without ever showing the row that
			 * named them, and which no other page has named since (`pageOrphanResults`,
			 * round 1's QA Q4). They are targets too: their arguments are one row
			 * older than the page that produced them, which is a page this walk can
			 * reach. `orphans` is what is still unfound, `known` is every call id the
			 * walk can account for, and `orphanGrace` bounds the cost of one that has
			 * no start to find anywhere — one page of courtesy, then the walk stops
			 * treating it as behind rather than paging to the bound for it. Without
			 * the grace a repeatedly-pruned transcript would buy a page per open for
			 * rows that cannot be labelled at all.
			 */
			const known = new Set(labels.every);
			for (const id of found) known.add(id);
			const orphans = new Set<string>();
			/** Call id -> the epoch ms its own result row was journaled (R6a). */
			const orphanStarts = new Map<string, number>();
			let orphanGrace = 1;
			// The first read is sized to FINISH the job in one request where it can
			// (`reconcileLimit`), and never smaller than the deepest first read this
			// session has already needed: the calls a retry is for are the OLDEST
			// ones, so a retry that reads less than the read that missed them cannot
			// reach them either.
			const labelling = labels.targets.size > 0;
			let limit = Math.max(
				reconcileLimit(behind()),
				labelling ? labelGapRef.current.depth : 0,
			);
			/**
			 * The painted path's own budget: one immediate retry, then a quiet stand-down
			 * (see the failure arm). Counted here rather than passed because this path
			 * never re-enters the function.
			 */
			let failures = 0;
			while (
				rows < RECONCILE_WALK_MAX_ROWS &&
				requests < RECONCILE_WALK_MAX_REQUESTS
			) {
				requests += 1;
				let page: DesktopHistoryPage;
				const atDispatch = viewRef.current;
				const orderRead = journalOrderRead(atDispatch.transcript);
				const orderAtDispatch = orderRead.revision;
				const condensedArgs = condensedQueryArgs();
				const openFrameRead = openFrameRef.current;
				try {
					page = await readSession<DesktopHistoryPage>(
						{
							op: "sessions.history",
							inlineUi: true,
							inlineUiProviderLogin: inlineUiProviderLoginRef.current,
							sessionId,
							...(beforeId ? { beforeId } : {}),
							// Never past the walk's own bound: the route clamps at 500 anyway,
							// and asking for more than the bound leaves is a page the loop
							// would refuse to continue from.
							limit: condensedArgs.condensed
								? 12
								: Math.min(limit, RECONCILE_WALK_MAX_ROWS - rows),
							openFrame: openFrameRead,
							...condensedArgs,
							...(journalOrderRef.current
								? {
										journalOrder: true,
										orderIds: journalLookupIds(
											viewRef.current.transcript,
										).slice(0, 512),
										// Peer-scoped like the stream's own declaration; see `peerScopedNow`.
										...(peerScopedNow() ? { peerJournalSource: true } : {}),
									}
								: {}),
						},
						{ signal: getSessionSignal() },
					);
					if (!canAdmitPage()) return false;
					admitPageDiffBindings(
						page,
						sessionId,
						openFrameRef.current || Boolean(condensedArgs.condensed),
					);
				} catch {
					// A replacement owns any new work; a mere transport break doesn't.
					if (!ownsWork()) return false;
					/*
					 * The failure arm, where this branch's hardening meets #152's walk, and the
					 * two cases here are not the same case:
					 *
					 *  - ROWS ARE PAINTED, the common one. A failed read costs nothing: the
					 *    rows on screen are correct and the stream keeps delivering, so one
					 *    immediate retry and then a quiet stand-down, exactly as #152 reasoned
					 *    it - blanking the conversation would be worse than the rows that are
					 *    missing.
					 *  - NOTHING IS PAINTED. This read is the ONLY thing that can tell an empty
					 *    conversation from one whose rows have not arrived, so a failure here
					 *    must not be swallowed: it is retried on the stream's own backoff
					 *    schedule and then PUBLISHED, because a view that claims "empty" over
					 *    a conversation holding hundreds of rows is the defect this branch is
					 *    about. It is also the arm that puts `Retry` on screen while a stream
					 *    retry is still pending. `hydrated` stays false throughout, so the
					 *    composer cannot offer the greeting while this is being tried.
					 */
					if (viewRef.current.transcript.records.length > 0) {
						if (failures++ > 0) {
							/*
							 * ROUND 4: the route refused for the whole walk. Recorded HERE, where the
							 * conclusion is actually drawn, rather than inferred from "the walk found
							 * nothing" at the exit - a walk that stops short has found nothing too, and
							 * its rows are owed to the next page, not to a refusal. This conclusion
							 * belongs to this walk, not other reads of the same conversation.
							 */
							scope.refused = true;
							return false;
						}
						continue;
					}
					if (historyAttempt < HISTORY_RECONCILE_ATTEMPTS) {
						reconcileTimer = window.setTimeout(() => {
							// Keep counting refusals in backoff, but do not mint new page
							// authority for a retry carrying the old walk's seam.
							if (!ownsWork()) return;
							reconcileTimer = 0;
							void reconcileTail(
								generation,
								painted,
								labels,
								historyAttempt + 1,
								onSpend,
								held,
								batchEdge,
								seam.echoBeforeMs,
								emptySnapshotCut,
								canAdmitPage,
							);
						}, streamRetryDelayMs(historyAttempt));
						return true;
					}
					// Nothing is painted and nothing could be read: this conversation is
					// unreachable, and saying so with a way back is the only honest state
					// left. `hydrated` stays false, so the composer may not claim the
					// conversation is empty either.
					//
					// AND IT TAKES THE HELD READINGS WITH IT (agent review round 1,
					// MINOR 3). This is a FOURTH terminal `unavailable` writer, and the
					// hold's contract says every terminal state drops it: a reading kept
					// past the point where the app has given up on the conversation is the
					// one thing R2 forbids. It was the state MAJOR 1 turned into a mask,
					// because `frontend` is deliberately left painted here and the mirror
					// had therefore refilled the hold from it.
					//
					// `commitView` rather than `setView` is MAIN's shape, kept: the fold
					// that brought #495 renamed this arm's writer, and the held-readings
					// change is re-applied on top of it rather than the other way round.
					commitView((state) => ({
						...state,
						status: "unavailable",
						failure: historyUnreadable(),
						heldFrontend: null,
						cachedFrontend: null,
						attaching: false,
						paintBusy: false,
						// The read gave up, so the banner's press has no answer coming.
						...(state.liveUpdatesReloading
							? { liveUpdatesReloadFailed: true }
							: {}),
						liveUpdatesReloading: false,
					}));
					return false;
				} finally {
					/*
					 * No read is in flight for this walk's targets any more, which is the
					 * fact the paint cache needs (see `inFlight`) and the release below
					 * does not: the release asks whether the LABEL is settled, not whether
					 * a read is running.
					 */
					/*
					 * A read has ENDED, which is not the same fact as "this call is settled":
					 * `releaseLabelPending` releases the ids the view can now answer for (the
					 * call is labelled, or its read budget is spent with nothing found) and
					 * leaves the rest held, because a read for them is still coming - the next
					 * page of this walk, a retry at a durable round ending, or the next
					 * snapshot's seed. `finally` so it covers every arm of the catch,
					 * including the ones that return, and so the generation-discard path below
					 * is covered by the same statement that covers the answered one (review
					 * round 1, n2: the earlier wording described only the answered arm).
					 */
					/*
					 * Every held id, not the walk's own `pending` set: a RETRY walk's
					 * targets are already in `painted`, so its `pending` is empty and a
					 * release keyed to it could never settle the ids the retry just spent
					 * the budget of. Re-evaluating what is held is also what makes this
					 * call idempotent and safe from every arm.
					 */
					if (canAdmitPage()) releaseLabelPending();
				}
				if (!canAdmitPage()) return false;
				if (
					currentOrderRevision(viewRef.current.transcript) !== orderAtDispatch
				) {
					/*
					 * Never merge across a replaced order domain. Hydration only proves
					 * there are rows to show, not that a disjoint snapshot reached the
					 * held block. A metadata GET can install the first generation while
					 * either the head or a predecessor is out. Reissue that same cursor
					 * under the new revision, just as for an unhydrated pane (#1130).
					 *
					 * BOUNDED BY THIS LOOP'S OWN `RECONCILE_WALK_MAX_REQUESTS`: the
					 * re-dispatch is a `continue`, and `requests` was already charged for
					 * the dropped read. A generation that keeps churning therefore costs at
					 * most the walk's ordinary request budget, never an unbounded loop.
					 */
					if (!viewRef.current.hydrated || batchEdge?.bridge) continue;
					return false;
				}
				// An empty snapshot still owes a read. Withdraw the old paint only
				// when a bound owner's cursorless, empty snapshot agrees with the
				// complete tail read. A lonely empty label/attention read must not
				// contradict an already painted owner page (#876).
				const emptyCut =
					beforeId === undefined &&
					emptySnapshotCut?.boundary === historyBoundaryRef.current &&
					!atDispatch.cold &&
					!atDispatch.attaching &&
					!viewRef.current.cold &&
					!viewRef.current.attaching &&
					pageIsCompleteEmpty(page)
						? emptySnapshotCut.rows
						: undefined;
				const confirmedEmpty = emptyCut !== undefined;
				if (
					confirmedEmpty ||
					(!page.cursor_missing &&
						!page.reconcile &&
						(page.entries.length > 0 ||
							(page.collapsed_segments?.length ?? 0) > 0))
				) {
					const delivered = deliveredHistoryProjection(
						page,
						requestedHistoryProjection({
							...condensedArgs,
							openFrame: openFrameRead,
						}),
					);
					if (confirmedEmpty) paintProjectionRef.current = delivered;
					else noteMergedProjection(delivered);
					paintCursorProvenRef.current = true;
				}
				if (confirmedEmpty) {
					if (sessionId) invalidatePaint(sessionId);
					supersedeHistoryWork();
				}
				const oldest = page.entries[0];
				rows += page.entries.length;
				onSpend?.(page.entries.length);
				// Merged even when it is the page we already have: durable rows win
				// by id, so a repeat is free and a partial one is completed.
				if (!batchEdge?.bridge)
					forgetReplayBorn(replayBornIds.current, page.entries);
				markPageBorn(
					pageBornIds.current,
					page.entries,
					page.collapsed_segments,
				);
				commitView((state) => {
					if (currentOrderRevision(state.transcript) !== orderAtDispatch)
						return state;
					const transcript = applyHistoryPage(state.transcript, page, {
						expandingSpans: spanInflightRef.current,
						authoritative: true,
						orderRead,
						peerSource: streamDeclaredNow(),
						bridgeBefore:
							batchEdge?.bridge && !page.cursor_missing && !page.reconcile
								? beforeId
								: undefined,
						...(emptyCut
							? {
									replace: true,
									// The flush may have folded the seed and newer events
									// before dispatch. Compare at the cut, not the read.
									preserveOnReplace: (record: TranscriptRecord) =>
										!isDurableOwnerRow(record) ||
										emptyCut.records[emptyCut.index.get(record.id) ?? -1] !==
											record,
								}
							: {}),
						/*
						 * The receipt the pane had when THIS read went out: a row a newer
						 * live frame wrote must not be rewritten by an older answer
						 * (`pageRowIsOlderThanLiveRow`). Captured at dispatch, not read
						 * here, because the walk's own await may have let newer frames in.
						 */
						readWitness: readWitnessAtDispatch,
					});
					/*
					 * THE IDS **THIS COMMIT** LABELLED ARE RELEASED IN THE SAME COMMIT, and
					 * this is the half of the hold a separate update could not get right.
					 *
					 * WHY HERE, AND WHY ONLY THESE. The page that carries a call's arguments
					 * is applied here, one statement after the fetch that answered - so a
					 * release written on the fetch's side of the await is a separate update,
					 * and wherever a renderer commits those two apart the reader sees the
					 * reported jitter exactly: the row drops its empty column for the output
					 * stand-in, then paints its command on the next frame. Folded in, the
					 * commit that gives a row its arguments is the commit that lets it go.
					 *
					 * AND THE SET IS THIS PAGE'S, NOT THE WALK'S (review round 1, M1). The
					 * first version deleted `labels.pending` - every target the walk holds -
					 * so a target this page did not reach was let go and repainted when the
					 * NEXT page of the same walk named it: measured at 24 stand-in-to-command
					 * repaints on the suite's own fall-short route, 68 on the failure arm.
					 * The ids named by this page's own rows are the only ones this commit can
					 * answer for; the rest stay held, and the walk's own exit or the backstop
					 * releases them once their read budget is spent.
					 */
					const named = pageLabels(page.entries, known);
					const provesHistory =
						page.entries.length > 0 ||
						(page.collapsed_segments?.length ?? 0) > 0 ||
						!coldAtDispatch;
					const left = new Set(state.labelPending);
					for (const id of named) left.delete(id);
					return {
						...state,
						...(confirmedEmpty
							? {
									stale: false,
									syncingLatest: replayPending(),
									paintScroll: null,
									history: null,
									historyReadPending: false,
									loadingOlder: false,
									olderFailed: false,
								}
							: {}),
						/*
						 * A PAGE PROVES HYDRATION WHEN IT COULD SEE THE CONVERSATION
						 * (remote-load-hydration). A resolved page normally is the proof the
						 * snapshot could not give - applied-or-empty alike, because the backend
						 * answered with this session's durable tail. The exception is a read
						 * answered by a COLD facade: there is no runtime holding this
						 * conversation, so the empty page it serves is "nothing to paint yet"
						 * (the wire's own word - an empty page beside `cold: true` is the
						 * renderer's signal to reconcile through `/history`, which is the read
						 * that got here), and it is byte-identical to a genuinely empty
						 * conversation's page (`entries: []`, `has_more: false`,
						 * `cursor_missing: false`). Marking hydration proven from it let the
						 * pane claim an empty conversation - and, once rows arrived, the end of
						 * history - over a conversation nobody had read; a stored remote
						 * session's first open is where that was measured.
						 *
						 * THE RULE TURNS ON THE READ'S COLD STATE, NOT ON WHERE THE ROWS LIVE,
						 * because the read itself is the only place the two can be told apart -
						 * and even there only by whether the facade had an owner. This device's
						 * own journal read answers the same empty page for a missing file as
						 * for an unwritten one, and the daemon's local and peer readers are
						 * byte-identical on the wire; "is this conversation a peer's" is a fact
						 * of the catalogue, which lands seconds later (a federated read) and
						 * cannot classify the answer that already arrived. So EVERY empty page
						 * read while cold proves nothing, and the warm transition re-arms the
						 * read instead (the `warmedUnproven` trigger in `flush`); once warm,
						 * emptiness is the conversation's own statement and this commits true.
						 * The cost is stated: a LOCAL empty session holds the placeholder
						 * until its runtime warms, which in a visible window is the lease's own
						 * second.
						 *
						 * The terms, each one necessary: a NON-EMPTY page is rows, which prove
						 * themselves wherever they live; `!coldAtDispatch` is "the read went
						 * out to a session that had an owner" - and it is captured when the
						 * walk STARTED (see `walkTail`), so a warm that lands while the read
						 * is in flight cannot re-classify the stale cold answer.
						 */
						hydrated: state.hydrated || provesHistory,
						paintComplete:
							beforeId === undefined && !page.cursor_missing && provesHistory
								? null
								: state.paintComplete,
						cachedOpenFrame:
							beforeId === undefined && !page.cursor_missing && provesHistory
								? null
								: state.cachedOpenFrame,
						cachedHasMore:
							beforeId === undefined && !page.cursor_missing && provesHistory
								? false
								: state.cachedHasMore,
						labelPending: left.size ? left : NO_LABELS_PENDING,
						/*
						 * A MARKED ID THIS PAGE NAMED STOPS BEING MARKED (round 4). The mark is a
						 * row's WHOLE object column while it stands, so an id left in this set after a
						 * read named it would hide the command that just arrived - the row would keep
						 * the cue and never show the answer it was waiting for.
						 */
						labelMarked: withoutLabels(state.labelMarked, named),
						transcript,
					};
				});
				/*
				 * Nothing to latch: the release is per id and idempotent ("the ids the view
				 * can answer for, if they are still held"), so the `finally` owns the whole
				 * question and a second call from here would only be a second no-op.
				 */
				/*
				 * §F2's LAST BULLET, ON THE READ THE CONTRACT NAMES (UX round 1's U5b): a
				 * held send is resolved by the server's OWN answer, and on a reconnect that
				 * answer is this one - the authoritative tail, fetched once per reconcile
				 * (the snapshot's own page is the other, and both are offered; whichever
				 * arrives first settles the claim). Only the TAIL page can conclude
				 * anything (`beforeId === undefined` is the first, tail-most page of the
				 * walk) and only a page that is not `cursor_missing` counts as complete: a
				 * walked-back window is not the tail, so its silence about a recent
				 * message proves nothing.
				 *
				 * AND THE PAGE TRAVELS WHOLE, not as a bare id list: `complete` is the
				 * page's CONTINUITY, and the store draws the `undelivered` verdict only
				 * when the page also REACHES back past the claim (issue #847). Handing over
				 * the ids alone was what let a shallow-but-complete tail page answer "did
				 * not land" for a message older than its window.
				 */
				if (sessionId && beforeId === undefined) {
					useCanonicalSessionsStore
						.getState()
						.resolveHeldFromServer(
							sessionId,
							page.entries,
							!page.cursor_missing,
						);
				}
				// No seam to walk (or to seal) after an authoritative empty tail.
				if (confirmedEmpty) {
					releaseLabelPending();
					return false;
				}
				/*
				 * How many target calls were still behind what had been read when this
				 * page arrived; a page that names one LOWERS it, which is the only
				 * thing that makes this read worth remembering (see the depth floor
				 * below). Counting `found` instead was wrong: `found` also holds the
				 * calls the snapshot's own page already labelled, so every page that
				 * merely repeated them grew it and every walk looked like one that had
				 * earned its depth (round 1, R1 - it floored a session's retries at 217
				 * rows for a walk that had labelled nothing).
				 */
				const behindBefore = behind();
				for (const id of pageLabels(page.entries, known)) {
					found.add(id);
					known.add(id);
				}
				/*
				 * The turn's opening row, once a page has reached it, is the end of the
				 * road (`pageOpensTurn`): every call the seed names was journaled at or
				 * after it, so nothing further back can label anything. Latched, and
				 * tested below with the other exits.
				 */
				if (pageOpensTurn(page.entries)) reachedTurnStart = true;
				if (labelling) {
					const pageOrphans = pageOrphanResults(page.entries, known);
					for (const id of pageOrphans) {
						orphans.add(id);
						known.add(id);
					}
					/*
					 * The orphan's assistant row is the row just above its result, so the
					 * result's own `ts` is the instant that stands in for its start — see
					 * `pageOrphanResultInstants` for why that is the floor that lets the
					 * walk take the ONE extra page finding it (round 3, R6a).
					 */
					for (const [id, at] of pageOrphanResultInstants(
						page.entries,
						pageOrphans,
					))
						orphanStarts.set(id, at);
					for (const id of [...orphans]) if (found.has(id)) orphans.delete(id);
					// One page of courtesy for a result whose start is a row or two
					// older; past it the call has no start to find here.
					if (orphans.size > 0 && orphanGrace-- <= 0) orphans.clear();
				}
				/*
				 * Nothing on screen means nothing to connect TO, so the connection half
				 * is satisfied by definition and only the label goal can keep the walk
				 * going — which is exactly the round-end retry's case: it paints no
				 * snapshot, and it used to stop after one page by this very test while
				 * the calls it was for sat further back.
				 */
				// Latched: once a page connected, the pages behind it are older still
				// and cannot un-connect the walk.
				joined =
					joined ||
					painted.size === 0 ||
					page.entries.some(
						(entry) =>
							painted.has(entryRecordKey(entry)) || fetchedIds.has(entry.id),
					) ||
					(page.collapsed_segments ?? []).some((seg) => painted.has(seg.id));
				/*
				 * The held seam, latched the same way and deliberately NOT through
				 * `fetchedIds`: that arm says the chain is contiguous, which `beforeId`
				 * already guarantees — only a page carrying a HELD row proves the chain
				 * has reached what this pane had. `entryRecordKey` is what makes the
				 * comparison exact for tool rows.
				 */
				reachedHeld =
					reachedHeld ||
					page.entries.some((entry) => held.has(entryRecordKey(entry))) ||
					(page.collapsed_segments ?? []).some((seg) => held.has(seg.id));
				for (const entry of page.entries) fetchedIds.add(entry.id);
				// What `walkTail` seals against if the walk ends short: the fetched
				// chain's oldest edge and whether the journal goes on behind it. Pages
				// are contiguous (`beforeId` is exclusive), so the last non-empty
				// page's first entry IS the chain's oldest.
				// A replacement cannot join against its own partially walked chain.
				const remember = (id: string) => {
					seam.keys.add(id);
					if (batchEdge?.bridge && !held.has(id)) replayBornIds.current.add(id);
				};
				for (const entry of page.entries) remember(entryRecordKey(entry));
				for (const seg of page.collapsed_segments ?? []) remember(seg.id);
				const oldestSeg = page.collapsed_segments?.[0];
				const nextCursor =
					typeof page.next_before_id === "string" &&
					page.next_before_id.length > 0
						? page.next_before_id
						: undefined;
				const oldestEdge =
					oldest && oldestSeg
						? (oldestSeg.first_ts ?? Number.POSITIVE_INFINITY) <
							(oldest.ts ?? Number.POSITIVE_INFINITY)
							? {
									id: nextCursor ?? oldestSeg.span_start_id,
									ts: oldestSeg.first_ts,
								}
							: { id: nextCursor ?? oldest.id, ts: oldest.ts }
						: oldest
							? { id: nextCursor ?? oldest.id, ts: oldest.ts }
							: oldestSeg
								? {
										id: nextCursor ?? oldestSeg.span_start_id,
										ts: oldestSeg.first_ts,
									}
								: null;
				if (oldestEdge)
					seam.oldest = { ...oldestEdge, generation: page.journal_generation };
				if (!page.cursor_missing) seam.echoBeforeMs = echoWindowStartMs(page);
				seam.hasMore = page.has_more;
				seam.joined = joined;
				seam.reachedHeld = reachedHeld;
				// The orphan results count as missing until their own rows are read.
				const stillBehind = behind() + orphans.size;
				/*
				 * The floor for the next label read, and only when this page EARNED it:
				 * a page that read `rows` rows and labelled nothing has said nothing
				 * about where a later read should start, and recording it is how one
				 * call with no rows anywhere turned every later retry in the session
				 * into a bound-sized read (round 1, R1).
				 */
				if (labelling && behind() < behindBefore)
					labelGapRef.current.depth = Math.min(
						RECONCILE_TAIL_MAX_ENTRIES,
						Math.max(labelGapRef.current.depth, rows),
					);
				// No `beforeId`-progress clause belongs here. The reader's `before_id`
				// is EXCLUSIVE (it breaks before appending the boundary row), so a page
				// can never hand back its own boundary row as its oldest; and a
				// transcript replaced under the walk is caught by the `fetchedIds`
				// overlap test above, which sees the tail it hands back.
				/*
				 * The turn's opening row is a floor for a LABEL walk only. A walk that
				 * is merely connecting (an ordinary reconcile with no targets) is
				 * merging durable rows on the way down to the row the snapshot painted;
				 * it may legitimately have to pass a turn's opening row to get there, and
				 * stopping it early would leave older rows unfetched on screen. The
				 * argument for the floor is about the SEED's calls, which is the label
				 * walk's subject and nobody else's.
				 */
				/*
				 * The two floors, and why both are here rather than one of them. The
				 * turn boundary answers "no call of this turn can be older than this
				 * row" and needs a turn row to exist behind the page; a journal that is
				 * ONE long turn has none, which is the shape round 2's Q1 measured (4
				 * requests and 409 rows where `origin/main` reads one page). The start
				 * instants answer the same question per CALL — this call's own assistant
				 * row is written at or AFTER this call's start, never before it
				 * (`seedCallStarts` states the measurement and why that direction is the
				 * safe one) — which holds on any journal shape. Whichever is reached
				 * first ends the walk,
				 * and `labelling` gates both: a connecting walk may legitimately have to
				 * pass either to reach the row the snapshot painted.
				 */
				/*
				 * THE FLOORS STOP LABELLING, NOT THE WALK (#876). `pagePassedOldestStart`
				 * and `reachedTurnStart` answer "no further page can NAME a target call" —
				 * facts about the label goal. They used to return outright, which was also
				 * a quiet exit for the CONNECTION duties the same walk carries: a label
				 * walk that hit its floor before reaching the pane's held rows stood down
				 * over the seam, and on a reopen that seam is the reported missing hours.
				 * A floor therefore zeroes the label debt and the walk's own done test
				 * decides — it keeps its remaining purpose (a connection still unmade)
				 * until that test or a bound ends it.
				 */
				let labelFloor = false;
				if (labelling) {
					const behindTargets = behindIds();
					const floored = pagePassedOldestStart(
						page.entries,
						behindTargets,
						labels.starts,
						behindOrphanInstants(),
						// Every startless call may refuse the floor but one still waiting at a
						// gate: it cannot have a durable row yet, so no page can label it and
						// the floor has nothing to protect (round 6, R16). These are the
						// EXEMPT ones, which is why the filter keeps the waiting set.
						new Set(
							behindTargets.filter((callId) => labels.waiting.has(callId)),
						),
					);
					labelFloor = floored || reachedTurnStart;
				}
				if (
					reconcileWalkDone(joined && reachedHeld, labelFloor ? 0 : stillBehind)
				)
					return false;
				const oldestCursor =
					(typeof page.next_before_id === "string" &&
					page.next_before_id.length > 0
						? page.next_before_id
						: undefined) ??
					oldest?.id ??
					page.collapsed_segments?.[0]?.span_start_id;
				if (!oldestCursor || !page.has_more) return false;
				beforeId = oldestCursor;
				// A further page is sized for what is still missing behind it; a walk
				// that only needs to connect keeps the ordinary page.
				limit =
					stillBehind > 0
						? reconcileLimit(stillBehind)
						: RECONCILE_TAIL_ENTRIES;
			}
			return false;
		};

		// Reuse one backstop timer across steady rAF streaming rather than calling
		// `setTimeout` + `clearTimeout` on every 16 ms frame. On expiry, flush only
		// if frames are still queued (e.g. hidden/throttled tab); unmount clears it.
		const onFallbackTimeout = () => {
			fallback = 0;
			if (generationRef.current !== generation) return;
			if (pending.current.length > 0) flush();
		};
		const armFallback = () => {
			if (!fallback) {
				fallback = window.setTimeout(onFallbackTimeout, HIDDEN_FLUSH_MS);
			}
		};

		const flush = () => {
			if (raf) {
				cancelAnimationFrame(raf);
				raf = 0;
			}
			if (generationRef.current !== generation) return;
			const frames = pending.current;
			pending.current = [];
			if (frames.length === 0) return;
			// The trace's `flush` mark for a covered prewarmed replay: the moment
			// this batch began applying, so `replay`..`flush` shows the wait the
			// rAF flush added (equal when the snapshot flushed in its delivery task).
			for (let i = 0; i < frames.length; i += 1) {
				const mark = coveredReplayFrames.get(frames[i]);
				if (mark === undefined) continue;
				openTrace.noteReplay(mark.sessionId, mark.token, { kind: "flushed" });
				break;
			}

			// Single cheap classification pass so steady text/delta flushes skip
			// snapshot/reconcile/label bookkeeping and inert batches exit early.
			let hasSnapshot = false;
			let hasFrontendUpdate = false;
			let hasAttention = false;
			let hasAside = false;
			let hasToolEnd = false;
			let hasRoundEnd = false;
			let hasHeartbeat = false;
			let hasColdFalse = false;
			let hasColdTrue = false;
			let hasOpen = false;
			let movesView = false;
			for (let i = 0; i < frames.length; i += 1) {
				const frame = frames[i];
				const type = frame.type;
				if (type === "heartbeat") {
					hasHeartbeat = true;
					continue;
				}
				if (type === "aside_delta") {
					hasAside = true;
					continue;
				}
				movesView = true;
				if (type === "open") {
					hasOpen = true;
				} else if (type === "snapshot") {
					hasSnapshot = true;
					if (frame.payload.cold === false) hasColdFalse = true;
					else if (frame.payload.cold === true) hasColdTrue = true;
				} else if (type === "frontend.update") {
					hasFrontendUpdate = true;
					if (frame.payload.cold === false) hasColdFalse = true;
					else if (frame.payload.cold === true) hasColdTrue = true;
				} else if (type === "frontend.replace") {
					if (frame.payload.cold === false) hasColdFalse = true;
					else if (frame.payload.cold === true) hasColdTrue = true;
				} else if (type === "attention") {
					hasAttention = true;
				} else if (type === "event") {
					const evType = String(frame.payload.type ?? "");
					if (evType === "tool_execution_end") hasToolEnd = true;
					if (DURABLE_ROUND_ENDINGS.has(evType)) hasRoundEnd = true;
				}
			}

			// Inert batch (`heartbeat` and/or `aside_delta` only): advance receipt
			// cursor and deliver aside chunks without allocating Sets/Maps or
			// entering `commitView`.
			if (!movesView) {
				if (hasAside) {
					applyAsideDeltas(frames);
					for (let i = 0; i < frames.length; i += 1) {
						const frame = frames[i];
						if (frame.type === "heartbeat" || !("seq" in frame)) continue;
						const cursor: DesktopStreamCursor = {
							epoch: frame.epoch,
							seq: frame.seq,
						};
						if (!isNewerDesktopFrame(acceptedReceipt, cursor)) continue;
						acceptedReceipt = cursor;
						receiptRef.current = cursor;
					}
				}
				if (replayCut) {
					if (hasHeartbeat) replayCut.sawHeartbeat = true;
					const resumed = takeResumedEchoes();
					if (resumed) probeEarlyEchoes({ resumed });
					if (
						!replayPending() &&
						!historyWork.latest &&
						viewRef.current.syncingLatest
					)
						commitView((current) => ({ ...current, syncingLatest: false }));
				}
				return;
			}

			// Compute `heldIds` / `heldInstants` lazily BEFORE `commitView` only if
			// this batch has a snapshot or actually triggers a reconcile walk.
			let heldCache: {
				ids: Set<string>;
				instants: Map<string, number | null>;
			} | null = null;
			const getHeld = () => {
				if (heldCache !== null) return heldCache;
				const ids = new Set<string>();
				const instants = new Map<string, number | null>();
				const transcript = viewRef.current.transcript;
				for (const id of replayBornIds.current)
					if (!transcript.index.has(id)) replayBornIds.current.delete(id);
				for (const id of pageBornIds.current)
					if (!transcript.index.has(id)) pageBornIds.current.delete(id);
				for (const record of transcript.records) {
					if (
						isDurableOwnerRow(record) &&
						!replayBornIds.current.has(record.id) &&
						!isEphemeralNestedToolRecord(record, transcript.journalCallOwners)
					) {
						ids.add(record.id);
						instants.set(
							record.id,
							pageBornIds.current.has(record.id) ? record.ts : null,
						);
					}
				}
				heldCache = { ids, instants };
				return heldCache;
			};

			let batchEdge: TailEdge | null = null;
			if (hasSnapshot) {
				for (const frame of frames) {
					if (frame.type !== "snapshot") continue;
					const page = frame.payload.history;
					const first = page.entries[0];
					// A page that is the whole journal has nothing behind it to be missing.
					if (!first || !page.has_more) continue;
					const ts = Math.round((first.ts ?? 0) * 1000);
					if (ts > 0 && (!batchEdge || ts < batchEdge.ts))
						batchEdge = { id: first.id, ts };
				}
			}
			/*
			 * The off-record chunks first, and outside the state update: see
			 * `applyAsideDeltas` for why they can be neither a reducer branch nor a write
			 * from inside the updater.
			 */
			if (hasAside) applyAsideDeltas(frames);
			let bridgePage: DesktopHistoryPage | undefined;
			const pageIsPaintedTail = (
				frame: Extract<DesktopSessionFrame, { type: "snapshot" }>,
			) => {
				// ONE rule with the seed fold (`prewarmed-snapshot-seed.ts`).
				const claim = snapshotPageIsPaintedTail(frame.payload, getHeld());
				if (claim.bridgeTail) bridgePage = frame.payload.history;
				return claim.paintedTail;
			};
			const paintedAnchor = (anchor: string | null | undefined) =>
				anchor != null && paintedIds.current.has(anchor);
			let fencedPage = false;
			const owedJobs = hasFrontendUpdate
				? jobResultsOwedRead(
						frames.flatMap((frame) =>
							frame.type === "frontend.update"
								? [frame.payload as CursorUpdate]
								: [],
						),
						viewRef.current.frontend?.jobs ?? [],
						viewRef.current.transcript.records,
						(id) => paintedIds.current.has(id),
					).filter(
						(id) => (jobResultReads.get(id) ?? 0) < JOB_RESULT_READ_ATTEMPTS,
					)
				: EMPTY_STRING_LIST;
			for (const id of owedJobs)
				jobResultReads.set(id, (jobResultReads.get(id) ?? 0) + 1);
			// A coalesced job or attention read must not short-circuit the
			// snapshot's independent obligation to connect to the held block.
			let needsReconcile = owedJobs.length > 0;
			if (hasSnapshot || hasAttention) {
				for (const frame of frames) {
					if (frame.type === "snapshot" && !pageIsPaintedTail(frame))
						needsReconcile = true;
					if (
						frame.type === "attention" &&
						!paintedAnchor(frame.payload.anchor_id)
					)
						needsReconcile = true;
				}
			}
			const warmedUnproven =
				viewRef.current.cold && !viewRef.current.hydrated && hasColdFalse;

			const argsByCall = viewRef.current.transcript.argsByCall;
			const needsLabelWork =
				hasSnapshot ||
				hasRoundEnd ||
				hasToolEnd ||
				labelGapRef.current.attempts.size > 0;
			let labelledSet: Set<string> | null = null;
			const getLabelledSet = (): Set<string> => {
				if (labelledSet === null) {
					labelledSet = new Set<string>(argsByCall.keys());
				}
				return labelledSet;
			};
			const isLabelled = (callId: string): boolean =>
				labelledSet !== null ? labelledSet.has(callId) : argsByCall.has(callId);
			const seedEvents: Record<string, unknown>[] = [];
			const paintedEntryIds = new Set<string>();
			if (hasSnapshot) {
				const labelled = getLabelledSet();
				for (const frame of frames) {
					if (frame.type !== "snapshot") continue;
					const pageFenced = snapshotPageFenced(
						frame,
						viewRef.current.transcript,
					);
					if (!pageFenced)
						markPageBorn(pageBornIds.current, frame.payload.history.entries);
					for (const entry of frame.payload.history.entries) {
						if (!pageFenced) paintedEntryIds.add(entryRecordKey(entry));
						const calls = entry.payload?.tool_calls;
						if (!Array.isArray(calls)) continue;
						for (const call of calls as Record<string, unknown>[]) {
							if (call && typeof call.id === "string") labelled.add(call.id);
						}
					}
					for (const data of frame.payload.frontend.snapshot.live_events ??
						[]) {
						const message = (data as { message?: { id?: unknown } }).message;
						if (!pageFenced && typeof message?.id === "string")
							paintedEntryIds.add(message.id);
					}
					seedEvents.push(
						...(frame.payload.frontend.snapshot.live_events ?? []),
					);
				}
			}
			if (owedJobs.length > 0)
				for (const key of viewRef.current.transcript.index.keys())
					paintedEntryIds.add(key);

			let seedMissing: string[] = EMPTY_STRING_LIST;
			let retryLabels: string[] = EMPTY_STRING_LIST;
			let settleAsk: string[] = EMPTY_STRING_LIST;
			let missingLabels: string[] = EMPTY_STRING_LIST;
			let firstAttempts: string[] = EMPTY_STRING_LIST;
			if (needsLabelWork) {
				if (seedEvents.length > 0) {
					const labelled = getLabelledSet();
					seedMissing = labelGapCandidates(
						labelGapRef.current.attempts,
						seedCallsMissingLabels(seedEvents, labelled),
						labelled,
						LABEL_GAP_ATTEMPTS,
					);
				}
				if (
					hasRoundEnd &&
					(labelGapRef.current.attempts.size > 0 ||
						labelGapRef.current.settled.size > 0)
				) {
					retryLabels = labelGapCandidates(
						labelGapRef.current.attempts,
						[
							...labelGapRef.current.attempts.keys(),
							...labelGapRef.current.settled,
						],
						getLabelledSet(),
						LABEL_GAP_ATTEMPTS,
					);
				}
				if (hasToolEnd) {
					const settledEvents: Record<string, unknown>[] = [];
					for (const frame of frames) {
						if (frame.type !== "event") continue;
						const event = frame.payload as Record<string, unknown>;
						if (String(event.type ?? "") !== "tool_execution_end") continue;
						if (!String(event.tool_call_id ?? "")) continue;
						settledEvents.push(event);
					}
					const settleCandidates: string[] = [];
					for (const event of settledEvents) {
						const callId = String(event.tool_call_id ?? "");
						if (isLabelled(callId)) continue;
						if (labelGapRef.current.settled.has(callId)) continue;
						settleCandidates.push(callId);
					}
					for (const callId of settleCandidates) {
						labelGapRef.current.settled.add(callId);
					}
					while (labelGapRef.current.settled.size > LABEL_GAP_MAX_TRACKED) {
						const oldest = labelGapRef.current.settled.values().next().value;
						if (oldest === undefined) break;
						labelGapRef.current.settled.delete(oldest);
					}
					for (const [callId, at] of seedCallStarts(settledEvents))
						labelGapRef.current.starts.set(callId, at);
					while (labelGapRef.current.starts.size > LABEL_GAP_MAX_STARTS) {
						const oldest = labelGapRef.current.starts.keys().next().value;
						if (oldest === undefined) break;
						labelGapRef.current.starts.delete(oldest);
					}
					if (
						settleCandidates.length > 0 &&
						labelGapRef.current.settleRows < LABEL_SETTLE_ROWS_MAX
					) {
						settleAsk = settleCandidates;
					}
				}
				if (
					seedMissing.length > 0 ||
					retryLabels.length > 0 ||
					settleAsk.length > 0
				) {
					missingLabels = [
						...new Set([...seedMissing, ...retryLabels, ...settleAsk]),
					];
					firstAttempts = missingLabels.filter(
						(id) => !labelGapRef.current.painted.has(id),
					);
				}
				if (seedEvents.length > 0) {
					labelGapRef.current.order = seedCallsMissingLabels(
						seedEvents,
						new Set(),
					);
					for (const [callId, at] of seedCallStarts(seedEvents))
						labelGapRef.current.starts.set(callId, at);
					while (labelGapRef.current.starts.size > LABEL_GAP_MAX_STARTS) {
						const oldest = labelGapRef.current.starts.keys().next().value;
						if (oldest === undefined) break;
						labelGapRef.current.starts.delete(oldest);
					}
					for (const callId of seedWaitingComposes(seedEvents))
						labelGapRef.current.waiting.add(callId);
					for (const callId of seedSettledCalls(seedEvents))
						labelGapRef.current.waiting.delete(callId);
					while (labelGapRef.current.waiting.size > LABEL_GAP_MAX_WAITING) {
						const oldest = labelGapRef.current.waiting.values().next().value;
						if (oldest === undefined) break;
						labelGapRef.current.waiting.delete(oldest);
					}
				}
				if (labelGapRef.current.attempts.size > 0) {
					for (const id of [...labelGapRef.current.attempts.keys()]) {
						if (isLabelled(id)) labelGapRef.current.attempts.delete(id);
					}
				}
				if (seedMissing.length > 0 || retryLabels.length > 0) {
					chargeLabelAttempts([...seedMissing, ...retryLabels]);
				}
				while (labelGapRef.current.attempts.size > LABEL_GAP_MAX_TRACKED) {
					const oldest = labelGapRef.current.attempts.keys().next().value;
					if (oldest === undefined) break;
					labelGapRef.current.attempts.delete(oldest);
				}
			}
			// Capture pre-commit `heldIds` BEFORE `commitView` whenever a reconcile
			// walk is already known to be owed (including `hasSnapshot`, where a
			// fenced page may trigger the walk inside `commitView`, and any batch
			// that can flip `hydratedFromCold` from `true` to `false`).
			if (
				hasSnapshot ||
				needsReconcile ||
				missingLabels.length > 0 ||
				warmedUnproven ||
				(hasColdFalse &&
					(hydratedFromColdRef.current ||
						hasColdTrue ||
						(seedCachedColdRef.current && hasOpen)))
			) {
				getHeld();
			}
			const markHud = perfHudActive();
			if (markHud) performance.mark("lop:transcript:flush:start");

			let nextHydratedFromCold = hydratedFromColdRef.current;
			let warmedFromCold = false;
			let settleIdle = false;
			let echoBeforeMs = 0;
			let emptySnapshotCut: EmptySnapshotCut | undefined;
			let liveAsks:
				| { rows: PendingAsk[]; deliver: LiveAskDelivery }
				| undefined;
			commitView((current) => {
				// Copy-on-write: keep `current` identity until a view field actually changes.
				let next = current;
				let receiptMoved = false;
				// Replay collects until the snapshot lands; applying an old delta
				// over newer snapshot text is exactly the bug this ordering exists
				// to prevent. Replayed EVENTS fold into a scratch transcript instead:
				// the snapshot's durable page is applied over it afterwards, so a row
				// that became durable wins and an in-flight tail survives — and the
				// scratch is painted when the batch ends without one (see the fold
				// below the loop), because the frames of one reconnect are not obliged
				// to arrive in one flush.
				let snapshotted = next.frontend !== null;
				// Reset per run: the updater is pure in shape and may run twice.
				fencedPage = false;
				nextHydratedFromCold = hydratedFromColdRef.current;
				warmedFromCold = false;
				let replayTranscript: TranscriptState | null = null;
				const now = Date.now();
				for (const frame of frames) {
					if (frame.type === "heartbeat") {
						// DesktopSessionBridge.events yields its replay and drains the
						// outbox *before* its idle-queue heartbeat. A filtered cutoff
						// can therefore drain without advancing the applied receipt.
						if (replayCut) replayCut.sawHeartbeat = true;
						continue;
					}
					if (frame.type === "gap") {
						// No new history has been accepted yet. Fence old pages and
						// their paging, but let their walker finish its own holds.
						historyBoundaryRef.current += 1;
						earlyEchoProbe = undefined;
						replayCut = undefined;
						/*
						 * A gap has no receipt cursor of its own. It marks the replay
						 * boundary, so the next `open` establishes a fresh high-water
						 * mark rather than rejecting the reconnect's lower sequence.
						 */
						acceptedReceipt = null;
						askReplayCutoff = null;
						liveAsks = undefined;
						// Receipt continuity broke: the authoritative snapshot that follows
						// is the only thing that can say what happened in the interval, so
						// painted FRONTEND state is dropped and the view says "reconnecting"
						// rather than claiming a state it cannot prove.
						//
						// The transcript's live rows are KEPT and marked rather than
						// dropped — dropping them is what made a blip look like the answer
						// being erased and rewritten from its last chunk. See
						// `markLiveRecordsTruncated` for what is marked and why exactly
						// those rows.
						//
						// THE READINGS ARE KEPT TOO, in `heldFrontend`, and that is the
						// difference between a gap and a lie: the pane still knows the
						// model, the effort, the context window and the spend it was last
						// told, and blanking them made a ~1.5-4 s reconnect look like a
						// conversation being reloaded from scratch. `next.frontend` is read
						// here because this is the LAST batch in which it is still the
						// value the pane painted - one line later it is null.
						next = {
							...next,
							verifiedSessionId: null,
							frontend: null,
							heldFrontend: next.frontend ?? next.heldFrontend,
							history: null,
							loadingOlder: false,
							olderFailed: false,
							attaching: false,
							terminal: null,
							status: "reconnecting",
							transcript: markLiveRecordsTruncated(next.transcript),
						};
						nextHydratedFromCold = false;
						warmedFromCold = false;
						snapshotted = false;
						continue;
					}
					// From here the frame is a receipt with an epoch/seq cursor.
					//
					/*
					 * THE OPEN FRAME'S `seq` IS A CUTOFF, NOT A STATE POSITION, so it
					 * cannot seed the high-water mark: the bridge sets it to
					 * `bridge.sequence` and then replays every retained frame with
					 * `after_seq < seq <= cutoff` before the snapshot
					 * (`docs/DESKTOP_API.md`). Seeding from it rejects the whole replay
					 * AND the snapshot on every real open - the pane stuck at
					 * "connecting". The mark is therefore CLEARED at the open, and what
					 * makes that safe is the connection witness above: a superseded
					 * subscription's frames can no longer arrive here, so a fresh
					 * connection is free to restate the world from its own replay.
					 */
					const liveResumed = frame === verifiedLiveOpen;
					const isDeltaResumeOpen =
						frame.type === "open" &&
						!frame.payload.gap &&
						frame.payload.delta_resumed === true &&
						next.frontend === null &&
						next.cachedFrontend !== null &&
						seedCursorRef.current !== null &&
						seedCursorRef.current.deltaResume === true &&
						reconnectRef.current.deltaResume === true &&
						seedCursorRef.current.epoch === frame.epoch &&
						Number.isSafeInteger(frame.seq) &&
						frame.seq >= seedCursorRef.current.afterSeq;
					if (frame.type === "open") {
						const source = askIngress.get(frame);
						askReplayCutoff =
							source &&
							source.connection === connectionRef.current &&
							frame.session_id === sessionId &&
							Number.isSafeInteger(frame.seq)
								? {
										epoch: frame.epoch,
										seq: frame.seq,
										connection: source.connection,
									}
								: null;
						liveAsks = undefined;
						// On a verified zero-snapshot `delta_resume`, seed the high-water
						// mark at the cached `afterSeq` (never the `open` frame's replay
						// `cutoff`) so strictly-newer replayed frames `after_seq < seq <=
						// cutoff` apply in order while duplicate `<= after_seq` frames are
						// rejected.
						// A live resume keeps the already applied receipt, NOT the
						// open watermark: frames up to that watermark still follow.
						if (!liveResumed) {
							liveBridgeEpoch = undefined;
							acceptedReceipt =
								isDeltaResumeOpen && seedCursorRef.current !== null
									? { epoch: frame.epoch, seq: seedCursorRef.current.afterSeq }
									: adoptedSeedCursor !== null &&
											adoptedSeedCursor.epoch === frame.epoch
										? adoptedSeedCursor
										: null;
						}
					} else if ("seq" in frame) {
						// `"seq" in frame` is what narrows away the two cursor-less
						// members (`gap`/`heartbeat`, both handled above); every remaining
						// shape carries the receipt pair.
						const cursor: DesktopStreamCursor = {
							epoch: frame.epoch,
							seq: frame.seq,
						};
						/*
						 * A JOURNAL-ORDER CORRECTION IS ORDERED BY THE JOURNAL, NOT BY THIS
						 * RECEIPT, AND IT MUST NOT BECOME THE RECEIPT.
						 *
						 * Why it may be applied below the watermark: the bridge sends those
						 * AFTER the snapshot at or below its seq on purpose
						 * (`desktop_sessions.py::events`' `frame["seq"] > snapshot["seq"] or
						 * (order_fact and not already_replayed)`; `docs/DESKTOP_API.md`: "a
						 * snapshot's sequence watermark cannot supersede an off-page
						 * correction" - the frame is metadata-only and its IDs need not be in
						 * a bounded page). Refusing it on seq alone is the #994 mis-ordering
						 * returning.
						 *
						 * Why it may not ADVANCE the mark (agent review round 4): a
						 * correction at 6 arriving after a snapshot at 7 would otherwise
						 * lower the mark to 6, and the next genuinely stale frame at 7 - a
						 * reset replay, a `message_start` - would be admitted, which is this
						 * PR's own first bug reached through the new door. So it advances
						 * neither `acceptedReceipt` nor the published `receiptRef`, and it is
						 * the one frame type that can be applied while the mark stays put.
						 */
						const orderCorrection = isJournalOrderCorrection(frame);
						if (
							!orderCorrection &&
							!isNewerDesktopFrame(acceptedReceipt, cursor, {
								// The snapshot is the state AT the watermark, so it may sit on
								// it (see the option's own note); nothing else may.
								allowEqual: frame.type === "snapshot",
							})
						)
							continue;
						if (!orderCorrection) acceptedReceipt = cursor;
					}
					// The cursor as it stood BEFORE this frame is read first and kept
					// beside the assignment, because `frontend.replace` below is ordered
					// against it: checking the value this very frame is about to write
					// would reject every replacement (remediation contract § C).
					const priorCursor = receiptRef.current;
					// Plain/gapped opens have not applied any state. Only a verified
					// delta resume may publish a position at open (the seed we just
					// accepted); replay and snapshots publish their own positions.
					if (
						(frame.type === "open"
							? isDeltaResumeOpen
							: "seq" in frame && !isJournalOrderCorrection(frame)) &&
						acceptedReceipt !== null
					) {
						receiptRef.current = acceptedReceipt;
						receiptMoved = true;
					}

					if (frame.type === "open") {
						next = replaceHistorySource(next);
						replayCut = undefined;
						const verifiedProbeOpen = verifiedResumeOpen === frame;
						if (verifiedProbeOpen) verifiedResumeOpen = undefined;
						if (
							(liveResumed || verifiedProbeOpen) &&
							acceptedReceipt &&
							Number.isSafeInteger(frame.seq) &&
							frame.seq >= acceptedReceipt.seq
						) {
							const cached =
								verifiedProbeOpen && seedPaintRef.current?.transcript;
							const ids = cached ? unsettledEchoIds(cached) : undefined;
							replayCut = {
								cutoff: { epoch: frame.epoch, seq: frame.seq },
								viewEpoch: next.transcript.viewEpoch,
								ids: ids?.length ? new Set(ids) : undefined,
								sawHeartbeat: false,
							};
						}
						next = {
							...next,
							subscriptionId: frame.payload.subscription_id,
							subscriptionSessionId: sessionId,
							historyReadPending: false,
						};
						if (frame.payload.gap) {
							/*
							 * THE SEEDED VIEW STANDS FOR THE GAP REPLAY (agent review round 1,
							 * BLOCKER 1). A cursor-less prewarm answers `open{gap: true}` (the
							 * bridge has no earlier epoch to match against), and its buffered
							 * snapshot is the frame this mount ALREADY applied as the seed. Blanking
							 * `frontend`/`history` and truncating the rows here would leave the
							 * adopted pane with no live state: the covered snapshot arm keeps only
							 * bookkeeping and never folds that snapshot back in. So for the adopted
							 * connection whose epoch is the seed's, the gap answer costs nothing -
							 * `snapshotted = false` still lets a snapshot the seed does not cover (or
							 * replay events) fold through the ordinary replay path below.
							 */
							if (
								adoptedSeedCursor !== null &&
								frame.epoch === adoptedSeedCursor.epoch
							) {
								nextHydratedFromCold = false;
								warmedFromCold = false;
								snapshotted = false;
							} else {
								// The same hold as the `gap` arm above, for the same reason:
								// an `open{gap}` is the reopen AFTER a broken receipt, and the
								// readings it must not blank are the ones on screen right now.
								const held = next.frontend ?? next.heldFrontend;
								next = {
									...next,
									verifiedSessionId: null,
									frontend: null,
									heldFrontend: held,
									history: null,
									attaching: false,
									transcript: markLiveRecordsTruncated(next.transcript),
								};
								/*
								 * AND THE PAINT SAYS IT IS NOT LIVE, WHICH IS THE HALF THAT
								 * MAKES THE HOLD HONEST.
								 *
								 * A `gap` FRAME does this itself (the arm above), because the
								 * server sends one before it closes. This arm had no such write,
								 * and with the hold in place that becomes a lie rather than a
								 * blank: a reconnect the renderer asks for ITSELF (the resync
								 * after another surface changed something, `reopen`) reaches an
								 * `open{gap}` with `status` still `live`, so four held readings
								 * would be painted as current over a stream that has not
								 * replayed anything yet.
								 *
								 * FROM `live` ONLY, AND THAT IS A CORRECTION RATHER THAN A
								 * TIDY-UP (agent review round 1, MAJOR 1). The write is about the
								 * resync from a live pane. `unavailable` is a TERMINAL state the
								 * app has already given up on, and the pane gates BOTH the
								 * failure notice and its Reconnect control on
								 * `status === "unavailable" && failure`
								 * (`canonical-transcript.tsx`). Overwriting it here left
								 * `failure` standing while the status said `reconnecting`, so the
								 * diagnosis and the only control that can act disappeared behind
								 * a line claiming progress. Two doors reach that state with a
								 * non-null hold: the `HISTORY_UNREADABLE` arm below, and the
								 * retry arm, which deliberately PRESERVES `unavailable` +
								 * `failure` across its own `connect()`.
								 *
								 * The road not taken, recorded: clearing `failure` in this same
								 * write. The failure is a true statement the app has already
								 * made, and the retry arm keeps it ON PURPOSE; a status write is
								 * not the place to retract a diagnosis.
								 *
								 * Keyed on there being something TO hold, which is also what
								 * makes the FIRST open of a fresh mount correct: it answers
								 * `gap: true` too (there is no earlier epoch for the bridge to
								 * match against), and calling that pane "reconnecting" would
								 * replace its honest "connecting" - a pane that has never
								 * connected - with a claim that it once was.
								 */
								if (held && next.status === "live")
									next = { ...next, status: "reconnecting" };
								nextHydratedFromCold = false;
								warmedFromCold = false;
								snapshotted = false;
							}
						} else if (liveResumed) {
							verifiedLiveOpen = undefined;
							next = { ...next, status: "live", failure: null };
						} else if (next.status === "reconnecting" && next.frontend) {
							// An old server (or a declined resume) follows with a snapshot,
							// even without a gap. Keep painting the old view but do not
							// let it suppress that authoritative snapshot in the next batch.
							next = {
								...next,
								verifiedSessionId: null,
								heldFrontend: next.frontend,
								frontend: null,
							};
							snapshotted = false;
						} else if (isDeltaResumeOpen && next.cachedFrontend !== null) {
							/*
							 * Zero-snapshot SSE delta resume (`delta_resume=1`): the server
							 * verified cursor continuity (`gap === false`, matching `epoch`)
							 * and will deliver only frames strictly after `after_seq` with no
							 * full `snapshot`. Promote the eligible `cachedFrontend` plus its
							 * non-display idle capability/receipt baseline into active state
							 * so replayed `event`, `frontend.update`, and `frontend.replace`
							 * frames immediately fold on top of the exact cached window.
							 */
							const baseline = seedDeltaResumeBaselineRef.current;
							const promoted: CanonicalFrontendState = baseline
								? { ...next.cachedFrontend, ...baseline }
								: next.cachedFrontend;
							const resumedCold = seedCachedColdRef.current;
							const resumedAttaching =
								resumedCold && frame.payload.attaching === true;
							next = {
								...next,
								status: "live",
								// Only this subscription's resume of verified paint for the
								// same room can stand in for a fresh authoritative snapshot.
								verifiedSessionId:
									verifiedProbeOpen &&
									frame.session_id === sessionId &&
									promoted.session_id === sessionId &&
									seedPaintRef.current?.verifiedSessionId === sessionId
										? sessionId
										: null,
								stale: false,
								paintBusy: resumedAttaching
									? next.paintBusy ||
										catalogueRowIndicatesBusy(catalogueRowFor(sessionId))
									: false,
								paintScroll: null,
								cachedFrontend: resumedAttaching ? next.cachedFrontend : null,
								frontend: promoted,
								ownerEpoch: promoted.epoch,
								cold: resumedCold,
								attaching: resumedAttaching,
								contextCarried: false,
								failure: null,
								hydrated: next.hydrated || next.transcript.records.length > 0,
								liveUpdatesPaused: false,
								liveUpdatesNotice: "none",
								liveUpdatesReloadFailed: false,
								liveUpdatesReloading: false,
							};
							nextHydratedFromCold = resumedCold;
							warmedFromCold = false;

							snapshotted = true;
							replayTranscript = null;
						}
						continue;
					}
					if (
						frame.type === "event" &&
						frame.payload.type === "history_delta" &&
						frame.payload.reset === true
					) {
						// A reset supersedes the old cache/read even if its replacement
						// contains no cacheable rows. This runs for replay and live folds.
						supersedeHistoryWork();
						if (sessionId) invalidatePaint(sessionId);
						next = {
							...next,
							stale: false,
							hydrated: true,
							historyReadPending: false,
							loadingOlder: false,
							olderFailed: false,
							history: null,
							paintScroll: null,
							paintComplete: null,
							cachedOpenFrame: null,
							cachedHasMore: false,
						};
					}
					/*
					 * THE PREWARMED SNAPSHOT THIS MOUNT SEEDED FROM, REPLAYED.
					 *
					 * The pane's initial state already IS this snapshot
					 * (`readPrewarmSnapshotSeed` + `PrewarmedSnapshotSeed`): the rows
					 * were folded and `frontend` published in the mount commit, so the
					 * ordinary snapshot arm below - which exists to turn a replay into
					 * exactly that state - must not fold it again (that second setState
					 * is the extra commit and paint the open receipt measured). Only the
					 * bookkeeping that is NOT view state is kept, mirroring the arm:
					 * projection/cursor proofs, diff bindings, replay-born and page-born
					 * marks, held-send resolution, the settle/echo triggers and the cold
					 * flags. The frame guard above has already advanced `acceptedReceipt`
					 * and `receiptRef` to this cursor (armed from the adoption decision),
					 * and a same-epoch snapshot at or below the seed cursor is the state
					 * the seed already holds.
					 */
					if (
						frame.type === "snapshot" &&
						prewarmedSnapshotCovered(adoptedSeedCursor, frame)
					) {
						const source = snapshotSources.get(frame);
						const pageFenced = snapshotPageFenced(frame, next.transcript);
						if (pageFenced) fencedPage = true;
						const snapshot = frame.payload;
						const pageUsable = !snapshot.history.cursor_missing && !pageFenced;
						const pageProvesHistory =
							pageUsable &&
							(snapshot.history.entries.length > 0 ||
								(snapshot.history.collapsed_segments?.length ?? 0) > 0);
						paintCursorProvenRef.current = pageProvesHistory;
						liveBridgeEpoch =
							pageProvesHistory &&
							source?.identityVerified &&
							source.connection === connectionRef.current &&
							snapshot.cold === false
								? frame.epoch
								: undefined;
						if (snapshot.frontend.snapshot.streaming === false) {
							settleIdle = true;
						} else if (
							pageProvesHistory &&
							next.transcript.echoCandidates?.length
						) {
							echoBeforeMs = echoWindowStartMs(snapshot.history);
						}
						if (pageUsable) {
							const projection = source
								? deliveredHistoryProjection(
										snapshot.history,
										source.projection,
									)
								: null;
							if (pageProvesHistory) paintProjectionRef.current = projection;
							admitPageDiffBindings(
								snapshot.history,
								streamBindingScopeRef.current,
								streamBindingScopeRef.current !== null,
							);
							forgetReplayBorn(replayBornIds.current, snapshot.history.entries);
							markPageBorn(
								pageBornIds.current,
								snapshot.history.entries,
								snapshot.history.collapsed_segments,
							);
						}
						if (sessionId) {
							useCanonicalSessionsStore
								.getState()
								.resolveHeldFromServer(
									sessionId,
									snapshot.history.entries,
									pageUsable,
								);
						}
						liveAsks = undefined;
						nextHydratedFromCold = snapshot.cold === true;
						warmedFromCold = false;
						snapshotted = true;
						replayTranscript = null;
						continue;
					}
					if (
						frame.type === "snapshot" &&
						adoptedSeedCursor !== null &&
						snapshotted
					) {
						/*
						 * A snapshot this adopted connection delivered that the seed does
						 * NOT cover - a newer watermark, or another epoch. The seeded view
						 * already carries a `frontend`, which would normally route this
						 * frame away from the replay arm (`!snapshotted`); fold it through
						 * that arm instead so the authoritative state replaces the seed.
						 */
						snapshotted = false;
					}
					if (!snapshotted) {
						if (frame.type === "event") {
							replayTranscript = applyEvent(
								replayTranscript ?? next.transcript,
								frame.payload,
								now,
								{
									/*
									 * The replay's own cursor, and the point of passing it: a frame this
									 * viewer has already folded — a window re-sent because the receipt
									 * cursor was behind the applied position — carries a seq at or behind
									 * the row's, and `message_update` refuses it rather than appending the
									 * fragment a second time. Without this, folding the replay over the
									 * PAINTED transcript re-applies every re-sent delta and the text
									 * doubles (the operator's "chunks not in the proper overlap/order").
									 */
									frame: { epoch: frame.epoch, seq: frame.seq },
								},
							);
						}
						if (frame.type === "snapshot") {
							if (
								isStaleTurnOwner(
									next.transcript,
									frame.payload.frontend.epoch,
									frame.payload.frontend.sequence,
								)
							)
								continue;
							next = replaceHistorySource(next);
							const source = snapshotSources.get(frame);
							// Per frame, against the transcript as this batch has left it, so
							// several snapshots in one flush are each judged on their own.
							const pageFenced = snapshotPageFenced(frame, next.transcript);
							if (pageFenced) fencedPage = true;
							const snapshot = frame.payload;
							// A fenced page is unusable exactly where a `cursor_missing` one
							// is: not folded, not complete for the held-send test, and not
							// proof of hydration. Everything else in this arm still applies.
							const pageUsable =
								!snapshot.history.cursor_missing && !pageFenced;
							const pageProvesHistory =
								pageUsable &&
								(snapshot.history.entries.length > 0 ||
									(snapshot.history.collapsed_segments?.length ?? 0) > 0);
							// A new snapshot's cursor must not attest to carried rows when
							// its page is fenced, incomplete, or awaiting confirmation.
							paintCursorProvenRef.current = pageProvesHistory;
							liveBridgeEpoch =
								pageProvesHistory &&
								source?.identityVerified &&
								source.connection === connectionRef.current &&
								snapshot.cold === false
									? frame.epoch
									: undefined;
							if (snapshot.frontend.snapshot.streaming === false) {
								settleIdle = true;
							} else if (
								pageProvesHistory &&
								next.transcript.echoCandidates?.length
							) {
								echoBeforeMs = echoWindowStartMs(snapshot.history);
							}
							// Order matters and is the contract: replayed events, then
							// the durable page (authoritative for every id it names),
							// then the live seed for the turn still in flight.
							let transcript = replayTranscript ?? next.transcript;
							if (pageUsable) {
								const projection = source
									? deliveredHistoryProjection(
											snapshot.history,
											source.projection,
										)
									: null;
								const replaceProjection =
									pageProvesHistory &&
									paintProjectionRef.current !== undefined &&
									paintProjectionRef.current !== projection;
								const beforeReplay = next.transcript;
								if (pageProvesHistory) paintProjectionRef.current = projection;
								// The open page's fold, measured on its own (remote-lag close-out
								// instrumentation): the snapshot's page is the one reducer call that
								// runs on the open path's critical task, and the 400-row page is
								// where per-row cost would show.
								if (markHud) performance.mark("lop:open:history:start");
								admitPageDiffBindings(
									snapshot.history,
									streamBindingScopeRef.current,
									streamBindingScopeRef.current !== null,
								);
								transcript = applyHistoryPage(transcript, snapshot.history, {
									expandingSpans: spanInflightRef.current,
									authoritative: true,
									orderRead: source?.orderRead,
									bridgeTail: snapshot.history === bridgePage,
									peerSource: streamDeclaredNow(),
									...(replaceProjection
										? {
												replace: true,
												// A local send or a replayed event is not projected history.
												preserveOnReplace: (record: TranscriptRecord) =>
													!isDurableOwnerRow(record) ||
													beforeReplay.records[
														beforeReplay.index.get(record.id) ?? -1
													] !== record,
											}
										: {}),
									/*
									 * The snapshot is the frame being folded, so its own cursor is
									 * the witness: a row the batch's EARLIER frames (or the replay
									 * before it) wrote is newer than this page and keeps its text.
									 * `applyLiveSeed` follows and folds the seed's own events.
									 */
									readWitness: { epoch: frame.epoch, seq: frame.seq },
								});
								if (markHud) {
									performance.mark("lop:open:history:end");
									performance.measure(
										"lop:open:history",
										"lop:open:history:start",
										"lop:open:history:end",
									);
									performance.clearMarks("lop:open:history:start");
									performance.clearMarks("lop:open:history:end");
									performance.clearMeasures("lop:open:history");
								}
								// The page names these rows, so they are journal rows now.
								forgetReplayBorn(
									replayBornIds.current,
									snapshot.history.entries,
								);
								// And their instants are the journal's (round 2, M1).
								markPageBorn(
									pageBornIds.current,
									snapshot.history.entries,
									snapshot.history.collapsed_segments,
								);
							}
							/*
							 * AND A SNAPSHOT RESOLVES A HELD SEND (§F2's last bullet, UX round 1's
							 * U5b). This frame is "the frame that follows a reconnect or a fresh
							 * subscription" (the note below says the same of the pulse seed), and
							 * its page is the server's own statement of what this conversation
							 * holds — the acknowledgement §F2 says a held state clears from, never
							 * from the local send. The store decides: an answer that NAMES the held
							 * request landed; one that does not proves it did not only on a page
							 * that is both COMPLETE (no `cursor_missing`) and DEEP ENOUGH to see
							 * back to the claim (the store's own reach test, issue #847 — the page
							 * travels whole rather than as an id list because of it). Passed
							 * unconditionally because both arms are cheap and the claim's existence
							 * is the store's test.
							 */
							if (sessionId) {
								useCanonicalSessionsStore
									.getState()
									.resolveHeldFromServer(
										sessionId,
										snapshot.history.entries,
										pageUsable,
									);
							}
							// A cold session (no live owner) snapshots with no history
							// cursor and therefore an empty page, and a replaced cursor
							// reports cursor_missing. Both are the contract's "reconcile
							// through /history" case: the authoritative tail is fetched
							// once per snapshot and merged durable-wins.
							// The live seed's fold, measured on its own (remote-lag close-out
							// instrumentation), for the same reason as the page above: it is the
							// other reducer call on the open path's critical task.
							if (
								pageUsable &&
								!snapshot.cold &&
								!snapshot.attaching &&
								snapshot.frontend.epoch &&
								snapshot.frontend.snapshot.history_cursor === null &&
								pageIsCompleteEmpty(snapshot.history) &&
								source?.connection === connectionRef.current
							) {
								emptySnapshotCut = {
									boundary: historyBoundaryRef.current,
									rows: transcript,
								};
							}
							if (markHud) performance.mark("lop:open:seed:start");
							transcript = applyLiveSeed(
								transcript,
								snapshot.frontend.snapshot,
								now,
								// The seed states the turn as of THIS snapshot, so rows it mints
								// or extends record the snapshot frame's cursor as their
								// position — a later replay of an older frame is then refused
								// rather than appended (see the reducer's cursor gate).
								{ epoch: frame.epoch, seq: frame.seq },
								{
									ownerAuthority:
										!snapshot.cold &&
										!snapshot.attaching &&
										Boolean(snapshot.frontend.epoch) &&
										snapshot.frontend.epoch ===
											snapshot.frontend.snapshot.epoch,
								},
							);
							if (markHud) {
								performance.mark("lop:open:seed:end");
								performance.measure(
									"lop:open:seed",
									"lop:open:seed:start",
									"lop:open:seed:end",
								);
								performance.clearMarks("lop:open:seed:start");
								performance.clearMarks("lop:open:seed:end");
								performance.clearMeasures("lop:open:seed");
							}
							const coldAttaching =
								snapshot.cold === true && snapshot.attaching === true;
							const carriedReading = subordinateOccupancy(
								next.frontend ?? next.heldFrontend,
								snapshot.frontend.snapshot,
								snapshot.cold === true || snapshot.attaching === true,
							);
							const carriedMetadata = subordinateColdMetadata(
								next.frontend ?? next.heldFrontend ?? next.cachedFrontend,
								snapshot.frontend.snapshot,
								coldAttaching,
							);
							// When a cold snapshot beats the live runtime attach
							// (`cold === true && attaching === true`), keep the paint's busy
							// claim (or seed it from an actively running sidebar catalogue row
							// on a cache-less first open) until the attach settles so the
							// thinking/working line does not flicker off mid-open.
							const nextPaintBusy =
								coldAttaching && snapshot.frontend.snapshot.streaming !== true
									? next.paintBusy ||
										catalogueRowIndicatesBusy(catalogueRowFor(sessionId))
									: false;
							next = {
								...next,
								contextCarried: Object.keys(carriedReading).length > 0,
								// The pulse is SEEDED here rather than merged: a snapshot is the
								// authoritative statement of what this viewer has seen, and it is
								// the frame that follows a reconnect or a fresh subscription —
								// exactly the moments a counter carried over from before would be
								// counting events the new subscription never delivered.
								subagentPulses: seedSubagentPulses(
									snapshot.frontend.snapshot.live_events,
								),
								status: "live",
								verifiedSessionId:
									source?.identityVerified &&
									source.connection === connectionRef.current
										? sessionId
										: null,
								// The fresh owner has answered; its readings and liveness can
								// paint immediately, even if history still owes a tail.
								stale: false,
								// Once attach settles (or when the snapshot is not cold+attaching),
								// the snapshot's own `frontend.streaming` is the authority and
								// clears the seeded claim; while `cold && attaching`, keep busy
								// truth alive until attach completes.
								paintBusy: nextPaintBusy,
								paintScroll: null,
								// Do not move the same cached suffix to the top just because
								// its owner answered without a usable page. Retire its anchor
								// only when the first history that can replace it is applied.
								paintComplete: pageProvesHistory ? null : next.paintComplete,
								cachedOpenFrame: pageProvesHistory
									? null
									: next.cachedOpenFrame,
								cachedHasMore: pageProvesHistory ? false : next.cachedHasMore,
								cachedFrontend: coldAttaching ? next.cachedFrontend : null,
								frontend: {
									...snapshot.frontend.snapshot,
									/*
									 * A cold/attaching snapshot is the DURABLE reading, not the
									 * live one; it must not walk a painted measurement back. See
									 * `subordinateOccupancy` and `subordinateColdMetadata`.
									 */
									...carriedReading,
									...carriedMetadata,
									attention: mergeCompletionAttention(
										next.frontend?.attention,
										snapshot.frontend.snapshot.attention,
										sessionId,
									),
								},
								/*
								 * A FENCED PAGE IS NOT PUBLISHED. `view.history` is read only by
								 * `openFrameFacts` (runs, `opening_user_id`, `head_cut`), and those
								 * facts describe the page they came with: a page that was never
								 * folded would key the collapse model to rows of a replaced domain
								 * (PR #1130 review round 1, m2). The prior value stays instead. On
								 * a first connection that is `null`, which `openFrameFacts` already
								 * reads as "nothing to read": today's behaviour for any page
								 * without facts. The walk does not publish its pages here either,
								 * so `null` holds until the next usable snapshot.
								 */
								history: pageFenced ? next.history : snapshot.history,
								cold: snapshot.cold,
								attaching: coldAttaching,
								ownerEpoch: snapshot.frontend.epoch,
								failure: null,
								// A page that was APPLIED is proof, and its absence is not: with
								// `cursor_missing` the snapshot deliberately carries no usable
								// page, so the answer is still owed to the `/history` reconcile
								// this batch fires (see `reconcileTail`). `next.hydrated` is
								// OR-ed in so a later snapshot cannot un-prove what an earlier
								// page already established.
								//
								// AN EMPTY PAGE PROVES NOTHING EITHER (UX round 1, U2). A
								// snapshot whose page carries no entries — a session with an
								// empty or absent journal — used to satisfy this on
								// `!cursor_missing` alone and set `hydrated`, so the composer
								// could then claim the conversation was EMPTY while the
								// authoritative read was still failing. That is the walked
								// defect: press Reconnect with the backend down and the history
								// error is replaced by "What can I help you with today?" over a
								// conversation whose history nobody has read. An empty page is
								// exactly the case `/history` exists to settle, and it is
								// already asked once per snapshot, so the greeting waits for
								// that answer.
								hydrated: next.hydrated || pageProvesHistory,
								/*
								 * A SNAPSHOT IS THE FIRST PROOF THE VIEW IS CURRENT AGAIN. It is the
								 * frame a reconnect or a fresh subscription starts from, so whatever
								 * the paused stream could not deliver is behind this point by
								 * construction. Cleared here rather than in the resync itself: the
								 * BANNER must outlive the press that asked (see
								 * `reloadFromHistory`), and only the answer may take it down.
								 */
								liveUpdatesPaused: false,
								liveUpdatesNotice: "none",
								liveUpdatesReloadFailed: false,
								// The answer arrived, so the press's own acknowledgement retires with
								// the banner it was for.
								liveUpdatesReloading: false,
								transcript,
							};
							liveAsks = undefined;
							// Track whether the latest snapshot was cold so the first
							// subsequent `cold: true -> false` update/replace reconciles any
							// durable rows written during `[cold_snapshot, bind]`. A direct
							// live snapshot (`cold: false`) needs no extra `/history` read.
							nextHydratedFromCold = snapshot.cold === true;
							warmedFromCold = false;
							snapshotted = true;
							replayTranscript = null;
						}
						continue;
					}
					if (frame.type === "attention") {
						if (next.frontend)
							next = {
								...next,
								frontend: {
									...next.frontend,
									attention: mergeCompletionAttention(
										next.frontend.attention,
										frame.payload,
										sessionId,
									),
								},
							};
						continue;
					}
					if (frame.type === "frontend.update") {
						const update = frame.payload;
						/*
						 * A DEGRADED FRAME CARRIES NO `changes` AT ALL. The runtime's
						 * `relay_frame_or_degraded` emits exactly `{epoch, sequence, degraded,
						 * degraded_reason, paused}` when it sheds an oversized body, so the
						 * whole handler reads the delta through one normalized object. The
						 * pre-change spread tolerated `undefined`; anything added later must
						 * not be the line that makes the feature's own frame throw (UX round 1,
						 * U2).
						 */
						const changes = update.changes ?? {};
						/*
						 * THE STREAM'S OWN NOTICE, read BEFORE the state fold and independently
						 * of its sequence gate. A degraded or paused frame is a statement about
						 * the TRANSPORT (the backend replaced a frame over its 1 MiB cap, or
						 * stopped publishing this session's deltas) rather than a delta about
						 * the facade, so an older sequence does not make it untrue - and
						 * swallowing it behind `next.frontend.sequence < update.sequence` is
						 * how the view froze with no affordance in the first place.
						 *
						 * A NEW NOTICE ALWAYS RE-OPENS THE PRESS. `liveUpdatesReloading` is
						 * hoisted out of the `!liveUpdatesPaused` guard: a second notice while
						 * the banner is already up is the answer that the press did not repair
						 * the stream, and leaving the flag true would replace the control with a
						 * status word that never becomes pressable again (code review round 1,
						 * M1). The origin is overwritten too: a later update-origin notice must
						 * not inherit an event-origin notice's stricter clear rule.
						 */
						if (update.degraded === true || update.paused === true) {
							next = {
								...next,
								liveUpdatesPaused: true,
								liveUpdatesNotice: "update",
								liveUpdatesReloading: false,
								liveUpdatesReloadFailed: false,
							};
						}
						if (
							!next.frontend ||
							isStaleTurnOwner(next.transcript, update.epoch, update.sequence)
						)
							continue;
						// An owner epoch rollover (a cold session's first owner binding,
						// or a replaced owner) arrives as an update whose changes carry
						// the NEW epoch and every field. Adopt it wholesale; from then on
						// the ordinary same-epoch sequence check applies. An update for
						// some other epoch that does not announce itself is stale.
						const rollover =
							update.epoch !== next.ownerEpoch &&
							changes.epoch === update.epoch;
						/*
						 * THE FULL-STATE SHAPE, read before the sequence gate. `changes`
						 * carrying the epoch is what `replace_and_notify` publishes - the
						 * backend's own shed-body re-seat - and it reuses the sequence the
						 * degraded delta already consumed. Strictly-newer alone therefore
						 * DROPS the one frame that repairs a degraded view, so a
						 * same-sequence update is accepted only in this shape; an ordinary
						 * delta at an equal sequence is still rejected as a replay (code
						 * review round 3, MAJOR-1a).
						 */
						const fullState =
							update.changes !== undefined && changes.epoch === update.epoch;
						if (
							rollover ||
							(update.epoch === next.ownerEpoch &&
								(next.frontend.sequence < update.sequence ||
									(next.frontend.sequence === update.sequence && fullState)))
						) {
							const nextCold =
								typeof update.cold === "boolean" ? update.cold : next.cold;
							const nextAttaching =
								update.cold === false || update.attaching === false
									? false
									: typeof update.attaching === "boolean"
										? update.attaching && nextCold
										: rollover
											? false
											: next.attaching && nextCold;
							const mergedFrontend: CanonicalFrontendState = {
								...next.frontend,
								...changes,
								// An omitted seed on a full state cannot attest to rows carried
								// from the previous projection (possibly a different owner).
								...(fullState && changes.live_events === undefined
									? { live_events: [] }
									: {}),
								/*
								 * THE LIVE ROSTER'S DELTA, folded over the roster this view already
								 * paints. `changes.jobs` (the snapshot's full list) OUTRANKS it when
								 * both are present - see the module's own note - so the delta is
								 * applied only when the update did not carry the whole list. `== null`
								 * covers a producer that states an absent roster as null; folding a
								 * delta over `null` would throw inside the frame loop.
								 */
								...(changes.jobs == null && update.job_deltas
									? {
											jobs: applyJobDeltas(
												next.frontend.jobs ?? [],
												update.job_deltas,
											),
										}
									: {}),
								attention: mergeCompletionAttention(
									next.frontend.attention,
									changes.attention,
									sessionId,
								),
								sequence: update.sequence,
							};
							const carriedMeta = subordinateColdMetadata(
								next.frontend ?? next.cachedFrontend,
								mergedFrontend,
								nextAttaching,
							);
							const nextFrontend =
								Object.keys(carriedMeta).length > 0
									? { ...mergedFrontend, ...carriedMeta }
									: mergedFrontend;
							// Bind every warm owner, including an update-only cold→warm
							// transition. Ordinary roster/spend ticks are not lifecycle reads.
							const transcript =
								!nextCold &&
								!nextAttaching &&
								!update.degraded &&
								!update.paused &&
								nextFrontend.epoch === update.epoch &&
								(fullState ||
									next.cold ||
									next.attaching ||
									next.transcript.turnAuthority?.ownerEpoch !== update.epoch ||
									"streaming" in changes ||
									"activity_started_at" in changes ||
									"generation" in changes ||
									"active_duration_s" in changes ||
									"last_turn_outcome" in changes ||
									"pending_gate" in changes)
									? applyFrontendTurn(
											next.transcript,
											nextFrontend,
											now,
											{ epoch: frame.epoch, seq: frame.seq },
											fullState,
										)
									: next.transcript;
							// A side effect may come only from an accepted live delta on the
							// verified subscription. A resume can already have frontend state
							// while replay is still arriving, so "has a snapshot" isn't enough.
							const source = askIngress.get(frame);
							if (
								!fullState &&
								!rollover &&
								!next.cold &&
								!nextAttaching &&
								!next.liveUpdatesPaused &&
								!update.degraded &&
								!update.paused &&
								next.verifiedSessionId === sessionId &&
								frame.session_id === sessionId &&
								source?.deliver &&
								source.connection === connectionRef.current &&
								askReplayCutoff?.connection === source.connection &&
								frame.epoch === askReplayCutoff.epoch &&
								frame.seq > askReplayCutoff.seq &&
								Array.isArray(changes.asks) &&
								(Array.isArray(next.frontend.asks) ||
									next.frontend.asks_open === 0)
							) {
								const previous = Array.isArray(next.frontend.asks)
									? next.frontend.asks
									: [];
								const rows = changes.asks.filter(
									(row) =>
										row?.browser_handoff &&
										!previous.some(
											(known) =>
												known?.ask_id === row.ask_id && known.browser_handoff,
										),
								);
								if (rows.length) liveAsks = { rows, deliver: source.deliver };
							}
							// Field deltas, not a full repaint: spread only the changed
							// keys over the current state.
							if (rollover) next = replaceHistorySource(next);
							next = {
								...next,
								// THE OWNER SPOKE: whatever it says about occupancy is its own
								// live reading, so a carried qualification ends here.
								contextCarried: false,
								ownerEpoch: rollover ? update.epoch : next.ownerEpoch,
								frontend: nextFrontend,
								transcript,
								attaching: nextAttaching,
								paintBusy:
									nextAttaching && nextFrontend.streaming !== true
										? next.paintBusy
										: false,
								cachedFrontend: nextAttaching ? next.cachedFrontend : null,
								/*
								 * AND THE COLD PAIR RIDES THIS FRAME TOO (remote-load-hydration, QA round 1
								 * Q1). The daemon merges the same fields the snapshot carries onto every
								 * update it publishes, because the frame that tells a retained-dial cold
								 * viewer its owner came back is exactly this one (a rollover update: new
								 * epoch, full changes, `cold: false` - see `_frontend` in the daemon). The
								 * fold spread `changes` only, so the flip used to be dropped on the floor
								 * here: the view stayed `cold: true` and the warm re-arm could never see
								 * it. Written only when the envelope states it - the field is ADDITIVE,
								 * and an absent one must not un-state what a snapshot established.
								 */
								...(typeof update.cold === "boolean"
									? { cold: update.cold }
									: {}),
							};
							if (update.cold === false) {
								if (nextHydratedFromCold) {
									warmedFromCold = true;
									nextHydratedFromCold = false;
								}
							} else if (update.cold === true) {
								nextHydratedFromCold = true;
								warmedFromCold = false;
							}
							/*
							 * THE CLEAR RULE IS ORIGIN-AWARE, because the two notices lose
							 * different kinds of fact (code review round 2, MAJOR-1).
							 *
							 * An `"update"`-origin notice lost a frontend body, and a
							 * full-state update at the SAME epoch - `replace_and_notify`, the
							 * backend's own shed-body re-seat - restores exactly that body.
							 * `changes.epoch === update.epoch` is the marker of the full-state
							 * shape: an ordinary delta never carries the epoch. A rollover is a
							 * special case of the same predicate, not a separate one.
							 *
							 * An `"event"`-origin notice lost a TRANSCRIPT fact. No update can
							 * carry rows, so not even a rollover proves the transcript whole;
							 * only a snapshot or an accepted replacement may clear it.
							 */
							if (
								fullState &&
								next.liveUpdatesNotice === "update" &&
								next.liveUpdatesPaused
							)
								next = {
									...next,
									liveUpdatesPaused: false,
									liveUpdatesNotice: "none",
									liveUpdatesReloading: false,
									liveUpdatesReloadFailed: false,
								};
						} else if (
							update.epoch === next.ownerEpoch &&
							update.sequence === next.frontend.sequence &&
							((next.attaching &&
								(update.cold === false || update.attaching === false)) ||
								(next.cold && update.cold === false))
						) {
							// Envelope-only cold/attach settlement at the same owner epoch and
							// sequence without a field-delta advance (e.g. cold attach finished
							// idle or gave up, or a cold facade bound warm at equal sequence).
							// Do not fold stale `changes`; only retire the envelope state so
							// `paintBusy` never sticks and `cold: true -> false` reconciles.
							next = {
								...next,
								...(typeof update.cold === "boolean"
									? { cold: update.cold }
									: {}),
								attaching: false,
								paintBusy: false,
								cachedFrontend: null,
							};
							if (update.cold === false && nextHydratedFromCold) {
								warmedFromCold = true;
								nextHydratedFromCold = false;
							}
						}
						continue;
					}
					if (frame.type === "frontend.replace") {
						liveAsks = undefined;
						/*
						 * An accepted move's own authoritative repaint, and the reason it is
						 * not a delta.
						 *
						 * A move rewrites the facade's cwd without moving the owner's clock,
						 * so the bridge publishes this explicit replacement rather than a
						 * same-sequence `frontend.update` - which the rule just above would
						 * (and must) reject as stale, leaving a mounted viewer on the
						 * directory the session has already left (backend review R4).
						 *
						 * It replaces the PAINT PROJECTION: history, durable rows, hydration
						 * and the subscription id all survive. The accepted warm owner can
						 * still retire an in-memory running claim it says is no longer true.
						 * `cold` comes from the frame too - it is the facade's ACTUAL
						 * cold status at publish time, which is what a cold move changes.
						 *
						 * Attention still goes through the receipt-revision helper: the paint
						 * copy inside a replacement can be older than attention the stream has
						 * already delivered, and attention may only ever rise.
						 *
						 * The `frontend.update` rule above is left exactly as it was. This
						 * branch is only about ACCEPTING the replacement: the next real owner
						 * delta at sequence N+1 must still apply over a replacement at N, and
						 * an ordinary stale delta must still be rejected.
						 *
						 * THE BANNER CLEARS INSIDE THIS ARM, not before it: a replacement for
						 * another session or one refused as stale proves nothing about THIS
						 * view, and clearing on it would retract the notice without a repaint -
						 * exactly the claim the banner exists to refuse.
						 */
						if (
							next.frontend &&
							!isStaleTurnOwner(
								next.transcript,
								frame.payload.frontend.epoch,
								frame.payload.frontend.sequence,
							) &&
							acceptFrontendReplace(priorCursor, sessionId, frame)
						) {
							const replaced = frame.payload.frontend;
							const priorFrontend = next.frontend;
							if (replaced.epoch !== next.ownerEpoch)
								next = replaceHistorySource(next);
							const nextAttaching =
								frame.payload.cold === true && frame.payload.attaching === true;
							const carriedReplacement = subordinateOccupancy(
								next.frontend,
								replaced.snapshot,
								frame.payload.cold === true,
							);
							const carriedMeta = subordinateColdMetadata(
								next.frontend ?? next.cachedFrontend,
								replaced.snapshot,
								nextAttaching,
							);
							next = {
								...next,
								cachedFrontend: nextAttaching ? next.cachedFrontend : null,
								attaching: nextAttaching,
								paintBusy:
									nextAttaching && replaced.snapshot.streaming !== true
										? next.paintBusy ||
											catalogueRowIndicatesBusy(catalogueRowFor(sessionId))
										: false,
								contextCarried: Object.keys(carriedReplacement).length > 0,
								frontend: {
									...replaced.snapshot,
									/*
									 * A replacement can be published from the cold/attaching
									 * window (`publish_frontend_replace` sends the facade's own
									 * `state()`), so its occupancy is durable rather than live and
									 * must obey the same rule as a cold snapshot's.
									 */
									...carriedReplacement,
									...carriedMeta,
									attention: mergeCompletionAttention(
										priorFrontend.attention,
										replaced.snapshot.attention,
										sessionId,
									),
								},
								ownerEpoch: replaced.epoch,
								cold: frame.payload.cold,
								transcript:
									!frame.payload.cold &&
									!frame.payload.attaching &&
									replaced.epoch &&
									replaced.epoch === replaced.snapshot.epoch
										? applyFrontendTurn(
												next.transcript,
												replaced.snapshot,
												now,
												{ epoch: frame.epoch, seq: frame.seq },
												true,
											)
										: next.transcript,
								...(next.liveUpdatesPaused
									? {
											liveUpdatesPaused: false,
											liveUpdatesNotice: "none",
											liveUpdatesReloading: false,
											liveUpdatesReloadFailed: false,
										}
									: {}),
							};
							if (frame.payload.cold === false) {
								if (nextHydratedFromCold) {
									warmedFromCold = true;
									nextHydratedFromCold = false;
								}
							} else if (frame.payload.cold === true) {
								nextHydratedFromCold = true;
								warmedFromCold = false;
							}
						}
						continue;
					}
					if (frame.type === "event") {
						const eventType = String(frame.payload.type ?? "");
						/*
						 * THE SECOND NOTICE SHAPE. The bridge's paused stream is announced as
						 * an `event` whose `action` is `reload`: not an AgentEvent, but the
						 * same statement about the stream as `frontend.update.paused` and
						 * the same banner. It is REMEMBERED AS EVENT-ORIGIN, because the
						 * fact it names is a dropped transcript event: a clean roster tick
						 * within the next second must not take the warning down (UX round 1,
						 * U1), and only a snapshot, an accepted replacement, or the reader's
						 * reload may.
						 *
						 * AND IT ENDS THE FRAME HERE. `applyEvent` paints a
						 * `type: "notice"` payload as a transcript row, which would state
						 * the same fact a second time beside the band that now owns it
						 * (code review round 1, M4). `continue` is the whole fix: nothing
						 * else in this frame is a transcript fact.
						 */
						if (frame.payload.action === "reload") {
							next = {
								...next,
								liveUpdatesPaused: true,
								liveUpdatesNotice: "event",
								liveUpdatesReloading: false,
								liveUpdatesReloadFailed: false,
							};
							continue;
						}
						if (TERMINAL_EVENTS.has(eventType)) {
							next = {
								...next,
								terminal: eventType,
							};
						}
						if (DURABLE_ROUND_ENDINGS.has(eventType)) {
							// Separate from the wait latch: starts/steering end a wait,
							// not a round whose namespace consumers need to re-read.
							next = { ...next, turnsCompleted: next.turnsCompleted + 1 };
						}
						if (eventType === "agent_end")
							next = { ...next, runsEnded: next.runsEnded + 1 };
						const transcript = applyEvent(next.transcript, frame.payload, now, {
							/*
							 * The live frame's own cursor: the row records the position its
							 * text belongs to, so a re-delivery of the same frame (an
							 * interleaved flush after a reconnect) is refused rather than
							 * appended twice.
							 */
							frame: { epoch: frame.epoch, seq: frame.seq },
							/*
							 * READ AT APPLY TIME, not captured: the store is written by the
							 * interrupt's receipt, which lands BEFORE the killed call's end event
							 * comes back through this stream — the same ordering the strip's own
							 * `stoppedTurns` docstring states. `getState()` rather than a selector
							 * because this value is needed inside a socket callback rather than
							 * during a render, which is the shape `chat-page`'s `send` already uses
							 * for the same reason.
							 */
							userStoppedAt: sessionId
								? (useCanonicalSessionsStore.getState().stoppedTurns[
										sessionId
									] ?? null)
								: null,
							/*
							 * The queued-engine mode for the settle-only `ask` rule (design
							 * §3 rows 2/6), read at apply time from the very frontend state
							 * this pane is painting (`queuedAskEngineLive`). An absent read —
							 * no snapshot yet, a core that predates the `asks` field — keeps
							 * today's mount, and the settle marker still drops a divert.
							 */
							queuedAskEngine: queuedAskEngineLive(next.frontend),
						});
						if (transcript !== next.transcript) {
							next = { ...next, transcript };
						}
						/*
						 * The child pulse (§ 5.3), bumped in this branch because this is the
						 * one place a live event is applied — a second listener would be a
						 * second consumer of the same stream, and the two could disagree
						 * about which events happened.
						 *
						 * The event set, the id rule and the bump all live in
						 * `applySubagentPulse`, and this call site holds none of them: the
						 * member and the filter cannot drift from the module's because there
						 * is no second copy to drift. The step returns the SAME map for an
						 * event that is not a beat, which is what keeps an unrelated frame
						 * from looking like a change to the reader.
						 *
						 * It rides the same `next` object as everything else, so a beat that
						 * arrives in a coalesced frame does not cost an extra render: the
						 * reader that watches this counter is re-rendered because the frame
						 * arrived, not because the pulse is a separate piece of state.
						 */
						const pulsed = applySubagentPulse(
							next.subagentPulses,
							frame.payload,
						);
						if (pulsed !== next.subagentPulses) {
							next = { ...next, subagentPulses: pulsed };
						}
					}
				}
				/*
				 * Replayed events are painted even when no snapshot landed in the SAME
				 * batch.
				 *
				 * A receipt gap's replay is a run of real event frames between the `open`
				 * and the snapshot that follows, and the frames of one reconnect are not
				 * obliged to arrive in one flush: the rAF (or its 250 ms backstop) can fall
				 * between them. The scratch state was folded to be applied at the snapshot
				 * and then thrown away when the snapshot turned out to be in a later batch
				 * -- so the events the receipt cursor had just caught up on were silently
				 * lost, and the rows they carried only reappeared if some later read
				 * happened to cover them. Painting them here costs nothing when the
				 * snapshot IS in the same batch (it is applied over this state, and the
				 * durable page wins by id), and it is the difference between losing text
				 * and holding it when the batch boundary falls inside the replay.
				 */
				if (!snapshotted && replayTranscript) {
					/*
					 * What the replay ADDED, noted before it is assigned: these rows were
					 * delivered across the gap, so they prove nothing about the journal
					 * rows the pane held (see `replayBornIds`). An id the pane already had
					 * (a replayed `message_end` on a held row) is not new and stays held.
					 * A ref write inside the updater is safe: `commitView` runs it once,
					 * synchronously, outside React's own updater queue - which is also why
					 * `paintedIds.current` is assigned from here a few lines below.
					 */
					for (const id of replayTranscript.index.keys())
						if (!next.transcript.index.has(id)) replayBornIds.current.add(id);
					next = { ...next, transcript: replayTranscript };
				}
				if (markHud) {
					performance.mark("lop:transcript:flush:end");
					performance.measure(
						"lop:transcript:flush",
						"lop:transcript:flush:start",
						"lop:transcript:flush:end",
					);
					const measures = performance.getEntriesByName(
						"lop:transcript:flush",
						"measure",
					);
					if (measures.length > 200) {
						performance.clearMeasures("lop:transcript:flush");
					}
					performance.clearMarks("lop:transcript:flush:start");
					performance.clearMarks("lop:transcript:flush:end");
				}
				paintedIds.current = next.transcript.index;
				// Retained verbatim for `scripts/btw-aside.test.mjs`'s bail-out check.
				if (!batchMovesView(frames)) return current;
				// Commit the barrier with its rows: no intervening confirmed frame
				// between a cold attach and its required tail walk. A label-only
				// read or ordinary streaming activity is not newest-edge work.
				const syncingLatest =
					replayPending() ||
					historyWork.latest > 0 ||
					needsReconcile ||
					fencedPage ||
					warmedUnproven ||
					warmedFromCold;
				if (syncingLatest !== Boolean(next.syncingLatest))
					next = { ...next, syncingLatest };
				if (firstAttempts.length > 0) {
					// In the same commit as the rows they describe, so no frame paints
					// a seeded row's stand-in before the hold is in place.
					const held = new Set(next.labelPending);
					for (const id of firstAttempts) held.add(id);
					next = { ...next, labelPending: held };
				}
				if (next.frontend !== null && next.frontend !== next.heldFrontend)
					next = { ...next, heldFrontend: next.frontend };
				// Only stamp `view.receipt` when another view field actually moved;
				// callers needing the exact cursor without re-renders use `getReceipt()`.
				if (
					next !== current &&
					receiptMoved &&
					next.receipt !== receiptRef.current
				) {
					next = { ...next, receipt: receiptRef.current };
				}
				return next;
			});
			// The fold above is synchronous; validate again against the latest queue
			// when a delayed browser receipt comes back, not just this batch's rows.
			const askConnection = connectionRef.current;
			const readLiveAsks = () => {
				const latest = viewRef.current;
				return generationRef.current === generation &&
					connectionRef.current === askConnection &&
					latest.status === "live" &&
					latest.verifiedSessionId === sessionId &&
					!latest.liveUpdatesPaused
					? (latest.frontend?.asks ?? [])
					: [];
			};
			liveAsks?.deliver(liveAsks.rows, readLiveAsks);
			hydratedFromColdRef.current = nextHydratedFromCold;
			if (warmedFromCold) {
				// Seed connection proof from already-held durable rows so a warm
				// transition batch carrying no snapshot stops walking as soon as the
				// tail overlaps what the cold snapshot painted.
				for (const key of getHeld().ids) paintedEntryIds.add(key);
			}
			if (firstAttempts.length > 0) {
				/*
				 * Painted once is forever FOR THIS CONVERSATION: recorded here, in the
				 * same breath as the hold, so a later mount cannot hold the same row
				 * again however the attempt map has moved on (round 2, N1).
				 */
				for (const id of firstAttempts) labelGapRef.current.painted.add(id);
				while (labelGapRef.current.painted.size > LABEL_GAP_MAX_PAINTED) {
					const oldest = labelGapRef.current.painted.values().next().value;
					if (oldest === undefined) break;
					labelGapRef.current.painted.delete(oldest);
				}
			}
			/*
			 * A walk a settle ALONE asked for is paid out of the settle budget; one the
			 * seed, a retry or the reconcile also needed is FREE, because it was
			 * happening anyway. That is the coalescing: N settles in one flush are one
			 * walk, and a settle whose call a page already names costs nothing further.
			 */
			const reconcileOwed = needsReconcile || fencedPage;
			const settleOnly =
				settleAsk.length > 0 &&
				seedMissing.length === 0 &&
				retryLabels.length === 0 &&
				!reconcileOwed &&
				/* The warm's own read is not "happening anyway": it is not the
				 * settle's debt, so a settle-only batch does not pay for it. */
				!warmedUnproven &&
				!warmedFromCold;
			const walkOwed =
				reconcileOwed ||
				missingLabels.length > 0 ||
				warmedUnproven ||
				warmedFromCold;
			if (walkOwed) {
				if (
					bridgePage &&
					bridgePage === viewRef.current.history &&
					!fencedPage
				) {
					const first = bridgePage.entries[0];
					const cursor =
						bridgePage.next_before_id ||
						first?.id ||
						bridgePage.collapsed_segments?.[0]?.span_start_id;
					if (cursor)
						batchEdge = {
							id: cursor,
							ts: Math.round((first?.ts ?? 0) * 1000),
							generation: bridgePage.journal_generation,
							bridge: true,
							// The accepted snapshot already proves the head, even
							// while building. Other triggers may still owe a tail read.
							continueBefore:
								(!bridgePage.journal_generation ||
									bridgePage.journal_generation ===
										viewRef.current.transcript.journalGeneration) &&
								!warmedFromCold &&
								!warmedUnproven &&
								!hasAttention &&
								!owedJobs.length &&
								!missingLabels.length,
						};
					// A gap/resync can supersede this walk with a second copy of
					// the same snapshot. Until joined, that tail is paint, not proof
					// of overlap with the old block (including through the cache).
					for (const segment of bridgePage.collapsed_segments ?? [])
						paintedEntryIds.add(segment.id);
					const held = getHeld().ids;
					for (const id of paintedEntryIds)
						if (!held.has(id)) replayBornIds.current.add(id);
				}
				const targets = new Set(missingLabels);
				const order = labelGapRef.current.order;
				void reconcileTail(
					generation,
					paintedEntryIds,
					missingLabels.length > 0
						? {
								targets,
								order,
								starts: labelGapRef.current.starts,
								waiting: labelGapRef.current.waiting,
								every: new Set([...order, ...targets]),
								found: new Set(
									pageLabels(
										frames.flatMap((frame) =>
											frame.type === "snapshot"
												? frame.payload.history.entries
												: [],
										),
										new Set(order),
									),
								),
								pending: firstAttempts,
							}
						: NO_LABEL_WALK,
					/*
					 * The first attempt, stated rather than defaulted: the settle
					 * budget's callback rides behind it (see `onSpend`).
					 */
					1,
					settleOnly
						? (spent: number) => {
								labelGapRef.current.settleRows += spent;
							}
						: undefined,
					/*
					 * The seam this batch cannot prove from its own rows: the held set,
					 * captured before this flush's commits (see the top of `flush`). #876.
					 */
					getHeld().ids,
					batchEdge,
					echoBeforeMs,
					emptySnapshotCut,
					undefined,
					reconcileOwed || warmedUnproven || warmedFromCold,
				);
			}
			// A snapshot with an owed walk lets it own the history-window probe.
			// Replay eligibility is checked only after the accepted frames fold.
			const resumed = replayCut && takeResumedEchoes();
			if (settleIdle) {
				earlyEchoProbe = undefined;
				void settleHeldEchoesRef.current();
			} else if (resumed || (!walkOwed && echoBeforeMs > 0)) {
				probeEarlyEchoes({
					beforeMs: walkOwed ? undefined : echoBeforeMs,
					resumed,
				});
			}
			// Witness the actual flush, not the wire callback that only enqueued
			// frames. React/CSS settlement is a separate driver observation AFTER
			// this completion; no payload or model value enters the witness.
			if (modelAuthorityObserverArmed())
				for (const frame of frames) {
					if (!("epoch" in frame && "seq" in frame)) continue;
					observeModelAuthority({
						carrier: "canonical-sse",
						sessionId,
						epoch: frame.epoch,
						seq: frame.seq,
						disposition: "processed",
					});
				}
		};

		/**
		 * Tear the current subscription down, marking it as OUR decision so the
		 * browser transport's `end` is not mistaken for a dead stream.
		 */
		const closeStream = () => {
			const closing = dispose;
			dispose = null;
			verifiedResumeOpen = undefined;
			verifiedLiveOpen = undefined;
			replayCut = undefined;
			earlyEchoProbe = undefined;
			/*
			 * THE DECLARATION DIES WITH ITS SUBSCRIPTION. Reads consult this ref to
			 * decide whether they may declare, and a handle that no longer exists
			 * must not authorize one - its wakes have nowhere to arrive. Cleared
			 * before the early return so even a no-op close clears it.
			 */
			streamPeerSourceRef.current = null;
			peerStreamEpochRef.current += 1;
			/*
			 * THE WAVE TIMER DIES WITH THE SUBSCRIPTION (review round 1, m3; the CI
			 * hang). It is the one new handle this diff opens, so closing the stream that
			 * armed it must cancel it: an armed `setTimeout` outliving its view is what
			 * keeps the Node event loop alive past the last test.
			 */
			if (sourceWaveTimerRef.current) {
				window.clearTimeout(sourceWaveTimerRef.current);
				sourceWaveTimerRef.current = 0;
			}
			sourceWaveTokenRef.current += 1;
			if (!closing) return;
			closingIntentionally = true;
			// Cleared in `finally`, not left standing: the browser transport emits its
			// `end` SYNCHRONOUSLY from inside this call, while Electron's says nothing
			// at all - so a flag that outlived the call would swallow the NEXT real
			// failure's retry on the native path.
			try {
				closing();
			} finally {
				closingIntentionally = false;
			}
		};

		/*
		 * THE OWNER ANSWERED THAT THIS DEVICE MAY NOT VIEW THE CONVERSATION.
		 *
		 * An answer, so nothing here waits or retries, and nothing this window kept
		 * stays: not the rows, not the frames still queued to paint, not the readings
		 * or the pending ask in `frontend`, not the cached paint a later click would
		 * open with. The transcript is a fresh one rather than a `/clear`ed one -
		 * a clear records an instant that keeps older rows out, and those are exactly
		 * the rows to load when access returns. `viewEpoch` still moves, so a page
		 * already in flight belongs to a view that is gone.
		 *
		 * Dismissed cards and drafts are kept: the conversation still exists and can
		 * come back. Expanded turns are not, because the transcript forgets them when
		 * `viewEpoch` moves, so after Try again they load collapsed.
		 */
		const endAccess = () => {
			// A draft's bridge is not a conversation anyone was reading; see the 404 arm.
			if (!isSessionRef.current || viewRef.current.accessEnded) return;
			accessAskRef.current += 1;
			clearSnapshotTimer();
			if (retryTimer) window.clearTimeout(retryTimer);
			retryTimer = 0;
			if (recheckTimer) window.clearTimeout(recheckTimer);
			recheckTimer = 0;
			if (raf) cancelAnimationFrame(raf);
			raf = 0;
			if (fallback) window.clearTimeout(fallback);
			fallback = 0;
			pending.current = [];
			attempt = 0;
			closeStream();
			supersedeHistoryWork();
			acceptedReceipt = null;
			receiptRef.current = null;
			if (sessionId) invalidatePaint(sessionId);
			paintProjectionRef.current = undefined;
			paintCursorProvenRef.current = false;
			hydratedFromColdRef.current = false;
			paintedIds.current = EMPTY_TRANSCRIPT.index;
			replayBornIds.current = new Set();
			pageBornIds.current = new Set();
			commitView((current) => ({
				...current,
				subscriptionId: null,
				status: "unavailable",
				missing: isCloudStreamSession(sessionId) === false,
				accessEnded: isCloudStreamSession(sessionId) === false,
				failure: null,
				verifiedSessionId: null,
				frontend: null,
				heldFrontend: null,
				cachedFrontend: null,
				contextCarried: false,
				pendingModel: null,
				history: null,
				cold: false,
				attaching: false,
				terminal: null,
				transcript: {
					...EMPTY_TRANSCRIPT,
					viewEpoch: current.transcript.viewEpoch + 1,
				},
				stale: false,
				paintScroll: null,
				paintBusy: false,
				paintComplete: null,
				cachedOpenFrame: null,
				cachedHasMore: false,
				subagentPulses: {},
				labelPending: NO_LABELS_PENDING,
				labelMarked: NO_LABELS_MARKED,
				labelHoldLate: false,
				hydrated: false,
				historyReadPending: false,
				loadingOlder: false,
				olderFailed: false,
				liveUpdatesPaused: false,
				liveUpdatesReloading: false,
				liveUpdatesReloadFailed: false,
			}));
		};

		const connect = () => {
			const sourceRead = journalOrderRead(viewRef.current.transcript);
			// The open trace live when this connection opened. Its `snapshot` stage
			// is noted against this token, not just the session id, so on A->B->A a
			// late snapshot from the first A's connection cannot stamp the second
			// A's trace (a reconnect under the second A captures the new token).
			const openTraceToken = openTrace.currentToken();
			/*
			 * The prewarmed-snapshot seed this visit mounted from, for THIS connection
			 * only: `isInitialCachedPaint` below must omit journal `orderIds` on the
			 * first ask (the prewarm was opened without them, and `takePrewarmedStream`
			 * refuses any request carrying ids), and the adoption decision arms the
			 * seed cursor the replay's snapshot is recognised by. Both are spent here;
			 * a later reconnect is an ordinary subscription.
			 */
			const prewarmSeedForConnect = prewarmSnapshotSeedRef.current ?? null;
			adoptedSeedCursor = null;
			// The trace's `seed` mark: whether this open's pane mounted from the
			// prewarmed snapshot. First write wins, so a later reconnect does not
			// relabel the visit.
			openTrace.noteReplay(sessionId, openTraceToken, {
				kind: "seed",
				seeded: prewarmSeedForConnect !== null,
			});
			/*
			 * EVERY NEW CONNECTION ASKS THE OWNER AGAIN, whoever opened it (Try again,
			 * a resync, a capability change), so the notice goes here rather than in
			 * each of them: rows that load must never sit under a claim that they
			 * cannot. If the answer is still no, `endAccess` puts it back.
			 */
			if (viewRef.current.accessEnded) {
				accessAskRef.current += 1;
				commitView((current) => ({
					...current,
					missing: false,
					accessEnded: undefined,
					status: "connecting",
				}));
			}
			/*
			 * THE CONNECTION'S OWN IDENTITY, AND WHY A GENERATION IS NOT ENOUGH.
			 * `generation` names the session VISIT; this names the SUBSCRIPTION. A
			 * resync, a reopen, a peer rebind and a retry all open a new connection
			 * while the visit stays the same, and a frame callback captured by the
			 * OLD connection can still be queued when the new one opens (the preload
			 * resolves its stream id through a promise, so a frame already delivered
			 * to the handler can reach the consumer after `dispose()`).
			 *
			 * Without this, such a frame is accepted as ordinary state: it carries
			 * the old connection's cursor, so a same-epoch high-water check reads it
			 * as an advance, and a DIFFERENT epoch is accepted by definition (cross-
			 * epoch frames are always applied, because an owner rebuild restarts the
			 * numbering). Both directions let a superseded subscription's snapshot or
			 * reset replace the paint its successor already committed - the reported
			 * "history jumps back to an older state" arriving from a disposed stream
			 * rather than from an out-of-order receipt.
			 */
			const connection = ++connectionRef.current;
			commitView(replaceHistorySource);
			/*
			 * AND THE OLD CONNECTION'S QUEUED FRAMES ARE LEFT TO FLUSH. An earlier
			 * draft of this guard flushed `pending` here and that was wrong twice:
			 * the newest frames of the connection being replaced are exactly the
			 * ones a re-render-triggered resync arrives on top of, so dropping them
			 * discarded the snapshot of a stream that had just opened and left the
			 * pane waiting for a first snapshot that had already been delivered.
			 * That missing-frame path is reproduced by the review's timing probe;
			 * CI also stopped mid-file behind an `act(...)` warning wall, but that
			 * symptom is not proof of the mechanism or of a render loop. The frames
			 * cannot be stale: `open` clears the receipt mark, and the callback
			 * guard above refuses anything a superseded connection sends from here
			 * on.
			 */
			clearSnapshotTimer();
			snapshotTimer = window.setTimeout(() => {
				snapshotTimer = 0;
				if (generationRef.current !== generation) return;
				// Terminal, not a retry: a connection that accepted and then said
				// nothing for the whole bound is the frozen-owner case, and asking it
				// again six more times would turn one 20 s wait into minutes. The
				// user's Reconnect (`reopen`) re-arms everything.
				closeStream();
				commitView((current) => ({
					...current,
					subscriptionId: null,
					status: "unavailable",
					failure: streamFailureNotice(DESKTOP_STREAM_DETAIL.ended),
					// The connection is terminal for this attempt: no answer is coming for
					// the banner's press, so the band must say the reload failed and give
					// the control back.
					...(current.liveUpdatesReloading
						? { liveUpdatesReloadFailed: true }
						: {}),
					liveUpdatesReloading: false,
					// A connection that accepted and then said nothing is the frozen-owner
					// case, and it is TERMINAL for this attempt: the pane states the
					// failure and offers Reconnect rather than holding readings over a
					// stream that is not coming back on its own. Held here would be the
					// one thing R2 forbids - a reading kept past the point where anything
					// says it is still being refreshed.
					heldFrontend: null,
					cachedFrontend: null,
					attaching: false,
					paintBusy: false,
				}));
				if (rechecked) return;
				rechecked = true;
				recheckTimer = window.setTimeout(() => {
					recheckTimer = 0;
					if (generationRef.current !== generation) return;
					reopen();
				}, STREAM_SNAPSHOT_RECHECK_MS);
			}, STREAM_SNAPSHOT_DEADLINE_MS);
			/*
			 * THE STREAM'S OWN DECLARATION, decided here because THIS is the request
			 * that must be able to settle what it starts: a connection that declared
			 * is what lets later reads of this conversation declare (the availability
			 * wake rides it), and one that did not leaves every read legacy until the
			 * next connect re-evaluates it. `peerDeclarable` deliberately does NOT
			 * consult the stream ref - this is the subscription creating it.
			 */
			const peerDeclared = peerDeclarable();
			/*
			 * THE REQUEST GOES OUT HERE, and the trace times it here rather than
			 * after the fact. Everything the renderer spends before this line - the
			 * click's store write and every synchronous subscriber it wakes, the
			 * render and commit of the new conversation, and the wait for this
			 * passive effect to be flushed - is spent WITHOUT a request in flight,
			 * so a switch can sit silent for seconds while the daemon is idle. That
			 * is the operator's report of 2026-11-08 (5.8 s from click to request on
			 * the slow switches, 0.25 s on the fast ones, with the daemon answering
			 * in 248 ms either way), and the stage is what separates it from the
			 * backend's own time in the same line.
			 *
			 * Noted from the DECISION below rather than here, under the token this
			 * connection captured. A connection that ADOPTED the click's prewarm was
			 * asked for at the click, so the click's own stamp is the honest one and
			 * stamping here again would report the commit instead of the request; a
			 * connection that had to ask for itself is exactly the refused-prewarm case,
			 * and only there does this stamp replace the click's fallback (agent review
			 * round 1, MAJOR 1). The token still stops a resync that opens a second
			 * connection for the same conversation from stamping a newer trace with an
			 * older request.
			 */
			// The scope this subscription's snapshot frames are projected for: the
			// open frame / condensed projection (and so `diff_bindings=1`) is decided
			// HERE, per subscribe.
			const condensedArgs = condensedQueryArgs();
			const projection = requestedHistoryProjection({
				...condensedArgs,
				openFrame: openFrameRef.current,
			});
			streamBindingScopeRef.current =
				openFrameRef.current || condensedArgs.condensed
					? (sessionId ?? null)
					: null;
			/*
			 * On a session-id change (including `undefined -> id` on cold send or
			 * `warmId -> fallbackId` on unadopted create), Effect 1 runs BEFORE
			 * Effect 2 clears `reconnectRef.current` and `receiptRef.current`. Do
			 * not carry the previous stream's resume cursor onto the new session,
			 * and omit `orderIds` when the transcript holds zero durable journal
			 * state (e.g. only `local === true` optimistic echoes from
			 * `paintPendingSend`, no `oldestId`, and no `journalBodyOwedIds`) so
			 * `takePrewarmedStream` adopts the newly created session's prewarm
			 * instead of refusing it as `why=resuming`.
			 */
			const sameStreamSession = transcriptSession.current === sessionId;
			// On an in-place session switch Effect 1 runs before Effect 2 resets
			// `reconnectRef`; read the new session's cached delta cursor directly so
			// `takePrewarmedStream` adopts a cursor-tagged hover/click prewarm instead
			// of rejecting it with `refusal: "resuming"`.
			const switchSeed = sameStreamSession
				? null
				: readCompatiblePaint(sessionId, projection);
			const reconnect = sameStreamSession
				? paintProjectionRef.current === projection
					? reconnectRef.current
					: {}
				: (readPaintCursor(switchSeed) ?? {});
			const transcript = viewRef.current.transcript;
			// On an initial cached-paint connect (`stale`), omit `orderIds` even when
			// sending a cached `(epoch, afterSeq)` delta cursor so `takePrewarmedStream`
			// adopts the click/hover prewarmed stream carrying the same cursor.
			const isInitialCachedPaint =
				viewRef.current.stale || prewarmSeedForConnect !== null;
			const hasDurableJournalState =
				sameStreamSession &&
				!isInitialCachedPaint &&
				(transcript.records.some(
					(record) => !(record.kind === "user" && record.local === true),
				) ||
					Boolean(transcript.oldestId) ||
					journalBodyOwedIds(transcript).length > 0);
			const hasReconnectCursor =
				typeof reconnect.epoch === "string" &&
				reconnect.epoch.length > 0 &&
				typeof reconnect.afterSeq === "number";
			const cachedFrontendReady = sameStreamSession
				? viewRef.current.cachedFrontend !== null &&
					viewRef.current.frontend === null &&
					receiptRef.current === null
				: switchSeed?.cachedFrontend != null;
			// Consume the proof once. A retry that itself fails before the
			// handshake, a projection switch, or a cursor advanced in backoff
			// must get a new authoritative snapshot.
			let awaitingLiveOpen =
				sameStreamSession &&
				liveRetry &&
				liveRetry === acceptedReceipt &&
				liveRetry === receiptRef.current &&
				liveRetry.epoch === reconnect.epoch &&
				liveRetry.seq === reconnect.afterSeq
					? liveRetry
					: undefined;
			liveRetry = undefined;
			const deltaResume =
				awaitingLiveOpen !== undefined ||
				(hasReconnectCursor &&
					reconnect.deltaResume === true &&
					cachedFrontendReady);
			dispose = subscribeDesktopStream(
				{
					sessionId,
					epoch: reconnect.epoch,
					afterSeq: reconnect.afterSeq,
					...(sideConversation ? { sideConversation: true } : {}),
					...(deltaResume ? { deltaResume: true } : {}),
					openFrame: openFrameRef.current,
					inlineUi,
					inlineUiProviderLogin,
					...condensedArgs,
					...(journalOrderRef.current
						? {
								journalOrder,
								orderIds: hasDurableJournalState
									? journalLookupIds(transcript).slice(0, 512)
									: [],
								...(peerDeclared ? { peerJournalSource: true } : {}),
							}
						: {}),
				},
				(event) => {
					if (generationRef.current !== generation) return;
					/*
					 * A SUPERSEDED CONNECTION COMMITS NOTHING - see `connection` at
					 * `connect`. Checked before the event kind, because a queued `data`
					 * frame and a queued `end` are the same hazard: the one would paint
					 * an older projection and the other would tear down the successor.
					 */
					if (connectionRef.current !== connection) return;
					// `end` and `error` are the same event for this consumer: the stream
					// is gone. `end` is not ignorable, because the only paths that end a
					// stream we did not ask to end are a transport failure or main's relay
					// being disposed under a backend restart - and an intentionally
					// disposed subscription carries a bumped generation, so anything that
					// reaches here was NOT ours. Ignoring it was half of the reported bug:
					// the renderer got a dead stream and no reason to do anything about
					// it.
					if (event.kind === "error" || event.kind === "end") {
						// Our own teardown's `end`, not a dead stream: nothing to recover
						// from and nothing to report.
						if (closingIntentionally) return;
						// The failure paths below own the outcome now, including the retry
						// that re-arms the bound for its own connection.
						clearSnapshotTimer();
						closeStream();
						/*
						 * Matched on the declared code, never on the 403 alone: the same
						 * status is what a rotated token gets, and that one is worth
						 * retrying. A backend that does not declare the code falls
						 * through to the ordinary retries below.
						 */
						if (
							event.kind === "error" &&
							event.status === 403 &&
							event.code === REMOTE_VIEW_DENIED_CODE &&
							isSessionRef.current
						) {
							endAccess();
							return;
						}
						/*
						 * 404 is about the SESSION, not the transport: the desktop plane
						 * answers it for an id this host does not have. It is terminal by
						 * construction — retrying asks the same question and gets the same
						 * answer — so it does not enter the retry budget and raises no
						 * `failure` notice, which is transport vocabulary. The click path
						 * is what reaches it, because it deliberately spends no validating
						 * round trip on the latency path (M6).
						 */
						if (event.kind === "error" && event.status === 404) {
							// Unlike a transport close, a missing session retires history work.
							commitView(replaceHistorySource);
							// A cloud session's 404 comes from the remote bridge, not this host's
							// registry: never tombstone the conversation as missing locally. Close
							// the stream and mark it unavailable without `missing` or `accessEnded`.
							if (isCloudStreamSession(sessionId)) {
								commitView((current) => ({
									...current,
									subscriptionId: null,
									status: "unavailable",
									missing: false,
									accessEnded: false,
									failure: null,
									attaching: false,
								}));
								return;
							}
							/*
							 * A DRAFT'S BRIDGE IS NOT A CONVERSATION (the operator's report,
							 * 2026-10-23). `isSession` is false when `sessionId` is the id a
							 * `sessions.draft` mint handed this pane (`SessionPanel`'s
							 * `sessionId ?? draft?.warmId`) - a registry bridge the pane streams on
							 * only while it waits for the first send, never a conversation it could
							 * lose. So a 404 here says the REGISTRY entry is gone (the daemon
							 * restarted, or the draft expired) and nothing about any conversation:
							 * the row has no `sessionId`, is a new chat, and the missing notice the
							 * session arm below paints would contradict the header that says "New
							 * chat with <team>".
							 *
							 * The store retires the dead id and re-mints the mint's request id
							 * (`retireDraftWarm` carries the why): the next keystroke or send asks
							 * fresh, and a replayed receipt cannot name this id again. The view
							 * stays on its draft: no `missing`, no `unavailable`, no dropped paint -
							 * the pane is a working new chat and the composer is untouched. The
							 * subscription id goes with the closed stream; the effect re-runs on the
							 * now-id-less stream and returns before opening anything.
							 */
							if (!isSessionRef.current) {
								if (sessionId)
									useCanonicalSessionsStore
										.getState()
										.retireDraftWarm(sessionId);
								commitView((current) => ({
									...current,
									subscriptionId: null,
								}));
								return;
							}
							// Its paint goes with it: a later click on the same id would
							// otherwise paint rows for a transcript that no longer exists,
							// with nothing to tell the reader they are fiction. Its expansions
							// go too (agent review round 1, R1-2): `forgetTurnCollapseOpen` is
							// the same sibling of `dropPaint` the store's own doc names, and an
							// id this host does not have should not keep a remembered set.
							// The settle latch goes with them (agent review round 1 on #1142,
							// R1-3): it remembers a run for the same conversation id, and the
							// store's own doc names this event as its forget site.
							if (sessionId) {
								dropPaint(sessionId);
								forgetTurnCollapseOpen(sessionId);
								forgetWatchedRun(sessionId);
								forgetInlineCardDismissals(sessionId);
								/*
								 * AND A DRAFT THAT NAMED IT STOPS NAMING IT, BEFORE THE MISSING
								 * STATE IS COMMITTED (the operator's report, 2026-10-22). A
								 * staged draft's `sessionId` is a POINTER the pane resolves
								 * (`panelSessionIdOfView`), not a conversation the user opened -
								 * so when this host answers 404 the pointer is stale by definition
								 * and the store owns retiring it (`retireDraftsForSession`). Doing
								 * it here rather than in a view's effect is what keeps the terminal
								 * notice off a screen that is supposed to be a NEW chat: the store
								 * update lands in the same batch as the `missing` commit, so the
								 * pane re-keys onto the draft and its first frame is a working
								 * composer instead of "This conversation is gone". A 404 on a
								 * conversation with no draft row is a no-op.
								 */
								useCanonicalSessionsStore
									.getState()
									.retireDraftsForSession(sessionId);
							}
							commitView((current) => ({
								...current,
								subscriptionId: null,
								status: "unavailable",
								missing: true,
								failure: null,
								...(current.liveUpdatesReloading
									? { liveUpdatesReloadFailed: true }
									: {}),
								liveUpdatesReloading: false,
								// 404 is about the SESSION, so it is the one terminal state
								// that must take the readings with it: the conversation this
								// machine does not have has no model, no context window and no
								// spend to report, and holding them would describe a session
								// that, as far as this host can answer, does not exist. The
								// same reasoning that drops the paint above (see its comment)
								// applies to every other reading of the same session.
								heldFrontend: null,
								cachedFrontend: null,
								attaching: false,
								paintBusy: false,
								cachedOpenFrame: null,
								cachedHasMore: false,
							}));
							/*
							 * WHY IT IS GONE, asked once: the stream's 404 carries no body
							 * through the relay, so the snapshot read is what can name a
							 * temporary chat the core deleted (its tombstone code). Only under
							 * the capability, and the answer lands only if this subscription is
							 * still the current one; any other outcome leaves the generic notice.
							 */
							if (
								sessionId &&
								useCanonicalSessionsStore.getState().temporaryChats
							) {
								void desktopResult(
									{ op: "sessions.get", sessionId },
									{ signal: getSessionSignal() },
								).catch((error: unknown) => {
									if (generationRef.current !== generation) return;
									if (
										!(error instanceof DesktopControlError) ||
										!isTemporaryDeleted(error.code)
									)
										return;
									commitView((current) =>
										current.missing
											? { ...current, temporaryDeleted: true }
											: current,
									);
								});
							}
							return;
						}
						const detail =
							event.kind === "error"
								? (event.detail ?? t("ui.common.errors.event_stream_failed"))
								: t("ui.common.errors.event_stream_closed");
						// The subscription the watch lease names died with the stream. Held,
						// it makes the lease keep posting a subscription id the backend no
						// longer holds (the 422 the operator's log shows), so it is dropped
						// here and re-established by the next `open` frame.
						commitView((current) => ({ ...current, subscriptionId: null }));
						if (attempt >= STREAM_MAX_ATTEMPTS) {
							commitView((current) => ({
								...current,
								status: "unavailable",
								// The transport's detail is machine register and differs per
								// transport; the reader gets the product sentence for that
								// condition instead (D1).
								failure: streamFailureNotice(detail),
								// The retry budget is spent: the banner's press has no answer left
								// to wait for, so the band says it failed and re-arms the press.
								...(current.liveUpdatesReloading
									? { liveUpdatesReloadFailed: true }
									: {}),
								liveUpdatesReloading: false,
								// The retry budget is spent, and that is the state R3 keeps
								// terminal: what says the connection is not live is the
								// failure notice and its Reconnect, so a reading held past it
								// would be the only thing on the pane still claiming to
								// describe a stream. Cleared with the budget.
								heldFrontend: null,
								cachedFrontend: null,
								attaching: false,
								paintBusy: false,
							}));
							return;
						}
						attempt += 1;
						/*
						 * The retry below is a WINDOW WITH NO SUBSCRIPTION, and that is a fact
						 * #118's `useWarmSession` depends on - so it is recorded here rather
						 * than left to be discovered. That hook's precondition is that the warm
						 * is issued from inside the panel holding this subscription, because
						 * the desktop bridge is reference-counted and DETACHING CANCELS AN
						 * IN-FLIGHT WARM; a warm sent while this effect is between attempts
						 * therefore loses its head start and the send engages inline, which is
						 * the degraded case that hook documents as "exactly today's behaviour,
						 * never worse" - nothing on the send path waits on warm state. The
						 * alternative was the state this replaces (no subscription ever came
						 * back, so every send paid the cold engage until the app was
						 * restarted), so the gap is strictly the smaller cost. Do not "fix" it
						 * by holding a stream open across the backoff: a refused subscription
						 * does not hold the bridge either.
						 */
						// The receipt cursor still bounds what a reconnect has to replay, so
						// it is retained when there is one - but a retry no longer REQUIRES
						// one. A stream that never opened has no receipt, and gating on it is
						// what left the consumer waiting forever.
						const receipt = receiptRef.current;
						const live = viewRef.current;
						if (receipt) {
							if (
								isSessionRef.current &&
								live.status === "live" &&
								live.subscriptionSessionId === sessionId &&
								live.verifiedSessionId === sessionId &&
								live.frontend?.session_id === sessionId &&
								live.ownerEpoch &&
								live.ownerEpoch === live.frontend.epoch &&
								live.hydrated &&
								!live.stale &&
								!live.cold &&
								!live.attaching &&
								!live.liveUpdatesPaused &&
								!live.liveUpdatesReloading &&
								!live.historyReadPending &&
								paintCursorProvenRef.current &&
								pending.current.length === 0 &&
								live.receipt === receipt &&
								receipt.epoch &&
								receipt.epoch === liveBridgeEpoch &&
								Number.isSafeInteger(receipt.seq) &&
								receipt.seq >= 0
							)
								liveRetry = receipt;
							reconnectRef.current = {
								epoch: receipt.epoch,
								afterSeq: receipt.seq,
							};
						}
						commitView((current) =>
							current.status === "unavailable" && attempt > 1
								? current
								: { ...current, status: "reconnecting", failure: null },
						);
						retryTimer = window.setTimeout(() => {
							retryTimer = 0;
							if (generationRef.current !== generation) return;
							connect();
						}, streamRetryDelayMs(attempt));
						return;
					}
					if (event.data === undefined) return;
					// A covered prewarmed replay snapshot whose batch is only its own `open`
					// frames (set inside the try below): flushed once the frame handler has
					// returned, so a flush error is reported like the rAF flush's instead
					// of being swallowed as a malformed frame.
					let inlineReplayFlush = false;
					try {
						/*
						 * THE PARSE'S OWN SPAN (remote-lag close-out instrumentation, see
						 * `OPEN_PARSE_MARK_MIN_BYTES`). The open path's one synchronous task was
						 * measured at 440 ms; the split between this parse, the flush and the
						 * commit is what decides where the fix goes, and it exists nowhere in
						 * the timeline otherwise.
						 */
						const raw = event.data;
						const parseStart = event.receipt ? performance.now() : 0;
						const markParse =
							raw.length >= OPEN_PARSE_MARK_MIN_BYTES && perfHudActive();
						if (markParse) performance.mark("lop:open:parse:start");
						// The mount's peek may already have parsed this exact string
						// (`prewarmed-snapshot-seed.ts`); reuse it instead of paying a
						// second JSON.parse over the same ~200 KB snapshot.
						let frame =
							reusedPrewarmedSnapshotFrame(sessionId, raw) ??
							(JSON.parse(raw) as DesktopSessionFrame);
						// No foreign payload may advance a receipt or settle an echo. A
						// failed live handshake still has to retire the old baseline.
						if (
							frame.session_id !== undefined &&
							frame.session_id !== sessionId
						) {
							if (frame.type !== "open" || !awaitingLiveOpen) return;
							frame = { type: "gap", session_id: sessionId };
						}
						const retryCursor = awaitingLiveOpen;
						awaitingLiveOpen = undefined;
						const parseEnd = event.receipt ? performance.now() : 0;
						if (markParse) {
							performance.mark("lop:open:parse:end");
							performance.measure(
								"lop:open:parse",
								"lop:open:parse:start",
								"lop:open:parse:end",
							);
							performance.clearMarks("lop:open:parse:start");
							performance.clearMarks("lop:open:parse:end");
							performance.clearMeasures("lop:open:parse");
						}
						if (frame.type === "snapshot") {
							const frontend = frame.payload?.frontend?.snapshot;
							const innerId = frontend?.session_id;
							// Older projections can omit an ID and still feed the scoped
							// chat stream. A contradiction cannot paint or move its cursor;
							// an omission is compatible, but not proof for a draft handoff.
							if (
								!frontend ||
								typeof frontend !== "object" ||
								(innerId !== undefined && innerId !== sessionId)
							)
								return;
							snapshotSources.set(frame, {
								orderRead: sourceRead,
								connection,
								projection,
								identityVerified:
									frame.session_id === sessionId && innerId === sessionId,
							});
						}
						// Early composer unlock on the exact microtask an admission
						// signal, matching durable user row, or matching `message_start`
						// arrives over SSE (never waiting on rAF or slow HTTP retries).
						if (frame.type === "admission.accepted") {
							const reqId = (frame.payload as { request_id?: unknown })
								?.request_id;
							if (typeof reqId === "string" && reqId.length > 0) {
								noteAdmissionAccepted?.(sessionId, reqId);
							}
							// Avoid a flush when only the receipt changes, except when
							// a cached-echo probe is waiting on that receipt's cutoff.
							if (pending.current.length === 0 && !replayCut) {
								if ("seq" in frame) {
									const cursor: DesktopStreamCursor = {
										epoch: frame.epoch,
										seq: frame.seq,
									};
									if (isNewerDesktopFrame(acceptedReceipt, cursor)) {
										acceptedReceipt = cursor;
										receiptRef.current = cursor;
									}
								}
								return;
							}
						} else if (frame.type === "admission.failed") {
							const payload = frame.payload as {
								request_id?: unknown;
								detail?: unknown;
								code?: unknown;
							};
							if (
								typeof payload?.request_id === "string" &&
								payload.request_id.length > 0
							) {
								noteAdmissionFailed?.(
									sessionId,
									payload.request_id,
									typeof payload.detail === "string"
										? payload.detail
										: undefined,
									typeof payload.code === "string" ? payload.code : undefined,
								);
							}
							if (pending.current.length === 0 && !replayCut) {
								if ("seq" in frame) {
									const cursor: DesktopStreamCursor = {
										epoch: frame.epoch,
										seq: frame.seq,
									};
									if (isNewerDesktopFrame(acceptedReceipt, cursor)) {
										acceptedReceipt = cursor;
										receiptRef.current = cursor;
									}
								}
								return;
							}
						} else if (
							frame.type === "snapshot" &&
							hasActiveAdmissionTracking?.()
						) {
							const entries = frame.payload.history?.entries;
							if (Array.isArray(entries)) {
								for (let i = entries.length - 1; i >= 0; i -= 1) {
									const entry = entries[i];
									const role = (
										entry?.payload as { role?: unknown } | undefined
									)?.role;
									// Gate on tracked admission IDs so historical user rows do
									// not flood and evict `confirmedAdmissions`.
									if (
										role === "user" &&
										typeof entry.id === "string" &&
										(isTrackedAdmissionId?.(entry.id) ?? true)
									) {
										confirmDurableAdmission?.(entry.id);
										noteAdmissionAccepted?.(sessionId, entry.id);
									}
								}
							}
						} else if (
							frame.type === "event" &&
							frame.payload &&
							hasActiveAdmissionTracking?.()
						) {
							const ev = frame.payload as Record<string, unknown>;
							const evType = ev.type;
							const evMessage = ev.message as
								| { id?: unknown; role?: unknown }
								| undefined;
							const reqId =
								typeof ev.request_id === "string"
									? ev.request_id
									: typeof ev.entry_id === "string"
										? ev.entry_id
										: typeof ev.id === "string"
											? ev.id
											: typeof evMessage?.id === "string"
												? evMessage.id
												: null;
							if (reqId) {
								if (
									evType === "message_start" &&
									(evMessage?.role === undefined || evMessage.role === "user")
								) {
									noteAdmissionAccepted?.(sessionId, reqId);
								} else if (
									evType === "user_message" ||
									(evType === "message_end" && evMessage?.role === "user")
								) {
									confirmDurableAdmission?.(reqId);
									noteAdmissionAccepted?.(sessionId, reqId);
								}
							}
						}
						// Reaching a snapshot (or a verified zero-snapshot `delta_resumed`
						// `open` over a waiting `cachedFrontend`) proves the stream really
						// works: reset retry backoff and retire the snapshot deadline so a
						// delta-resumed stream never times out waiting for an omitted snapshot.
						if (frame.type === "snapshot") {
							// The open trace's `snapshot` stage (received + parsed, not
							// yet folded); first write wins, so later snapshots are free.
							if (event.receipt)
								console.warn(
									formatSnapshotReceipt(
										event.receipt,
										openTraceToken,
										parseStart,
										parseEnd,
									),
								);
							if (event.receipt)
								reportOpenTraceReceipt(openTraceToken, event.receipt);
							openTrace.note(sessionId, "snapshot", openTraceToken);
							attempt = 0;
							clearSnapshotTimer();
							// A later stall is a new one and earns its own re-check.
							rechecked = false;
						} else if (
							frame.type === "open" &&
							frame.payload.gap === false &&
							frame.payload.delta_resumed === true &&
							(retryCursor
								? frame.session_id === sessionId &&
									typeof frame.payload.subscription_id === "string" &&
									frame.payload.subscription_id.length > 0 &&
									frame.epoch === retryCursor.epoch &&
									Number.isSafeInteger(frame.seq) &&
									frame.seq >= retryCursor.seq &&
									frame.payload.attaching !== true
								: viewRef.current.frontend === null &&
									viewRef.current.cachedFrontend !== null &&
									seedCursorRef.current !== null &&
									seedCursorRef.current.deltaResume === true &&
									reconnectRef.current.deltaResume === true &&
									seedCursorRef.current.epoch === frame.epoch &&
									Number.isSafeInteger(frame.seq) &&
									frame.seq >= seedCursorRef.current.afterSeq)
						) {
							// Only this subscription's verified open may arm a probe.
							// Queued paint frames themselves survive close by design.
							if (retryCursor) verifiedLiveOpen = frame;
							else verifiedResumeOpen = frame;
							openTrace.note(sessionId, "snapshot", openTraceToken);
							attempt = 0;
							clearSnapshotTimer();
							rechecked = false;
						}
						if (
							frame.type === "open" ||
							(frame.type === "frontend.update" &&
								Array.isArray(frame.payload?.changes?.asks))
						)
							askIngress.set(frame, {
								connection,
								deliver:
									frame.type === "frontend.update"
										? captureLiveAsks.current?.()
										: undefined,
							});
						/*
						 * A COVERED PREWARMED REPLAY SNAPSHOT IS APPLIED IN ITS DELIVERY TASK.
						 *
						 * A mount seeded from the prewarmed snapshot
						 * (`readPrewarmSnapshotSeed`) already holds this snapshot's state, so
						 * its replay is bookkeeping only (`prewarmedSnapshotCovered` in the
						 * flush). Queued behind `requestAnimationFrame` it re-ran in the frame
						 * that stamps `painted`, adding a frame of flush work between
						 * `content` and the paint probe on every seeded switch. When the
						 * pending batch holds nothing state-bearing but this covered snapshot
						 * (the replay's own `open` frames), flush it here, in the same task the
						 * replay was delivered in, before paint. Any other pending frame (a
						 * delta, a live event) still goes through the rAF flush.
						 */
						const coveredReplaySnapshot =
							frame.type === "snapshot" &&
							prewarmedSnapshotCovered(adoptedSeedCursor, frame);
						if (coveredReplaySnapshot) {
							coveredReplayFrames.set(frame, {
								sessionId,
								token: openTraceToken,
							});
							openTrace.noteReplay(sessionId, openTraceToken, {
								kind: "delivered",
							});
						}
						const replayBatchOnly =
							coveredReplaySnapshot &&
							pending.current.every((queued) => queued.type === "open");
						pending.current.push(frame);
						if (replayBatchOnly) {
							inlineReplayFlush = true;
						} else {
							// One flush per animation frame while the window paints. A
							// hidden or backgrounded window stops delivering animation
							// frames entirely, so a timer backstop keeps state (and the
							// notification path that reads it) current at a coarser rate.
							// In practice this window is never told to stop painting (see
							// `window-attention.ts`), so an unattended one asks for no
							// frame and the backstop alone drives it.
							if (!raf && windowAttention.attended())
								raf = requestAnimationFrame(flush);
							armFallback();
						}
					} catch {
						// A malformed frame is skipped, never fatal: the next snapshot
						// heals any state it would have touched.
					}
					if (inlineReplayFlush) flush();
				},
				(decision) => {
					/*
					 * THE PANE'S OWN ASK, AND ONLY WHEN IT IS ITS OWN. `requested` means this
					 * call opened a connection - the prewarm was refused (a cursor, a journal
					 * order, a negotiation it could not phrase, or a stream that died in
					 * flight) - so the click's fallback stamp is a request that did not leave
					 * at the click, and this is where the real one did. `adopted` writes
					 * nothing: the connection was asked for at the click, and the click's stamp
					 * is already the truthful number for it.
					 */
					if (decision === "requested")
						openTrace.note(sessionId, "request", openTraceToken);
					else if (prewarmSeedForConnect !== null)
						adoptedSeedCursor = prewarmSeedForConnect.cursor;
					/*
					 * THE SEEDED CLAIM IS WITHDRAWN (agent review round 1, MAJOR 1). The
					 * prewarm this mount seeded from was REFUSED, so the seeded state
					 * cannot stand as the live view: the rows drop back to held paint
					 * (`frontend: null`, verified id gone, stale) so the fresh
					 * connection's authoritative snapshot folds through the ordinary
					 * replay arm. Left standing, `frontend !== null` makes the view
					 * `snapshotted`, and a gap:false fresh open's snapshot would hit none
					 * of the snapshot arms and be silently dropped.
					 */
					if (decision === "requested" && prewarmSeedForConnect !== null)
						commitView((current) =>
							current.frontend === null
								? current
								: {
										...current,
										frontend: null,
										heldFrontend: current.frontend,
										verifiedSessionId: null,
										status: "connecting",
										stale: true,
									},
						);
				},
			);
			if (
				prewarmSeedForConnect !== null &&
				prewarmSnapshotSeedRef.current === prewarmSeedForConnect
			)
				prewarmSnapshotSeedRef.current = null;
			/*
			 * RECORDED ONLY NOW, once the handle exists: from here until the next
			 * closeStream the reads that consult `peerScopedNow` may declare, and from
			 * the moment this handle is gone they must not. The pair is the same
			 * `peerDeclared` this subscription's args carried, never a re-derivation -
			 * the record must equal the request that went out.
			 */
			streamPeerSourceRef.current = { sessionId, peer: peerDeclared };
			peerStreamEpochRef.current += 1;
		};

		/*
		 * Re-read the owner's snapshot because a DIFFERENT surface of this app just
		 * changed something this pane displays.
		 *
		 * The cursor is dropped first, and that is the whole point: a reconnect that
		 * keeps `epoch`/`afterSeq` asks only for what happened SINCE those frames,
		 * while the state that moved here (a cold session's wake list, synthesised
		 * from the derived index at subscribe time) is older than the cursor. Asking
		 * without one is what makes the backend answer with a fresh snapshot, and a
		 * snapshot is the only read that re-synthesises the cold path.
		 *
		 * Deliberately NOT published as a user action: the caller is a mutation
		 * elsewhere in the app that has already succeeded, so there is nothing to
		 * press and nothing to explain. The pane's own `retry` stays the only control
		 * on this handle, and its budget reset (`attempt = 0`) is not needed here.
		 *
		 * A pending RETRY is cancelled first, and that ordering is load-bearing
		 * rather than tidy: this used to assume "a resync only runs while a
		 * subscription is live", which is false inside the backoff window above
		 * (`dispose` is null and `retryTimer` is armed to call `connect()` itself).
		 * A wake write from the Schedules page landing in that window would connect
		 * here, then have the timer connect a SECOND stream over it - the first
		 * handle overwritten and never disposed, so it keeps delivering frames into
		 * this reducer and outlives the pane's unmount, whose cleanup closes only the
		 * newest (the reviewer's R4: code-read, and the fix is the ordering).
		 */
		const resync = () => {
			if (retryTimer !== 0) {
				window.clearTimeout(retryTimer);
				retryTimer = 0;
			}
			reconnectRef.current = {};
			receiptRef.current = null;
			closeStream();
			connect();
		};

		/*
		 * The user's own way back, published on the handle as `retry`.
		 *
		 * Deliberately re-arms BOTH halves rather than only the stream: the state
		 * that offers this action is "we could not reach this conversation", and
		 * which half failed (the stream, the history read, or both) is not
		 * something the reader can tell or should have to. Resetting the counters
		 * first matters - otherwise a Retry after exhaustion would immediately
		 * exhaust its budget again and do nothing visible.
		 */
		const reopen = () => {
			attempt = 0;
			// A user's Reconnect makes the pending silent re-check redundant, and a
			// re-check that already ran must not be armed again by its own bound.
			if (recheckTimer) {
				window.clearTimeout(recheckTimer);
				recheckTimer = 0;
			}
			/*
			 * Cancel the pending retries BEFORE re-arming both halves.
			 *
			 * A timer armed before this press fires AFTER it and calls `connect()` a
			 * second time, overwriting the single `dispose` closure - so the
			 * subscription this press opens can never be disposed and keeps delivering
			 * frames until the panel unmounts (R1-1). The effect owns exactly one
			 * subscription and one outstanding read, and this is where that is
			 * enforced; the backoff's own timer clears before it re-arms for the same
			 * reason.
			 */
			if (retryTimer) {
				// `window.clearTimeout`, symmetric with the `window.setTimeout` that
				// armed it: the two have to name the same timer host, and the harness
				// that drives this hook substitutes `window` to prove a queued retry
				// was really cancelled.
				window.clearTimeout(retryTimer);
				retryTimer = 0;
			}
			if (reconcileTimer) {
				window.clearTimeout(reconcileTimer);
				reconcileTimer = 0;
			}
			commitView((current) => ({
				...current,
				failure: null,
				status:
					current.status === "unavailable" ? "connecting" : current.status,
				/*
				 * THE USER'S PRESS CLEARS THE SOURCE-UNAVAILABLE FLAG (design round 1,
				 * §3, the doc comment this finally makes true). The notice offers
				 * `Reconnect`, so pressing it must take the notice away AT ONCE - that
				 * is the acknowledgement - rather than leaving it until a ready answer
				 * happens to arrive. Clearing here (same commit that clears `failure`)
				 * is the smallest honest feedback: no spinner, no "Retrying…" label.
				 * If the wave fails again, the 10 s bound or an `unavailable` answer
				 * re-asserts the flag.
				 */
				transcript: markSourceUnavailable(current.transcript, false),
			}));
			if (!dispose) connect();
			if (!viewRef.current.hydrated) {
				// The painted set comes from the VIEW here, not from a batch of frames:
				// a Retry arrives with no frames in hand, and what the walk's connection
				// test needs is what is on screen now.
				void reconcileTail(
					generation,
					new Set(viewRef.current.transcript.index.keys()),
				);
			}
		};

		connect();
		// Non-null only while this effect owns the stream, so a Retry pressed after
		// the session changed (or after unmount) cannot re-open the old session.
		retryRef.current = reopen;
		endAccessRef.current = endAccess;
		/*
		 * THE BANNER'S RELOAD. It is `resync` rather than `reopen`: the reader has
		 * not reported a dead connection (the stream may be open and merely unable
		 * to deliver deltas), so the repair is the one that discards the cursor and
		 * asks for a complete projection - not the one that resets the retry
		 * budget and the failure state as well.
		 *
		 * `liveUpdatesReloading` is written in the same commit as the press so the
		 * control acknowledges it before the socket round trip; the banner itself
		 * stays until a snapshot or a clean update proves the view current.
		 */
		reloadRef.current = () => {
			/*
			 * ONE PRESS, ONE RECONNECT. The button is `aria-disabled` while the
			 * press is out, but a double click can beat the render, and two
			 * cursor-less subscriptions would churn the stream for no question
			 * (UX round 1, U8).
			 */
			if (viewRef.current.liveUpdatesReloading) return;
			commitView((current) => ({
				...current,
				liveUpdatesReloading: true,
				liveUpdatesReloadFailed: false,
			}));
			/*
			 * THE SIBLING'S BUDGET, because this is the sibling's repair. A Reload
			 * after the retry budget is spent must get a full window, not the one
			 * attempt `resync` leaves it with (UX round 1, U5); the timers are
			 * cancelled for the same reason `reopen` cancels them - a timer armed
			 * before the press fires after it and opens a second subscription over
			 * the first.
			 */
			attempt = 0;
			if (retryTimer) {
				window.clearTimeout(retryTimer);
				retryTimer = 0;
			}
			if (recheckTimer) {
				window.clearTimeout(recheckTimer);
				recheckTimer = 0;
			}
			resync();
		};
		/*
		 * `rehydrate` fires the walk `reopen` fires for an unhydrated view, without
		 * the stream re-arm - the slot's "Try again" is a question about the
		 * READ, not about the connection. Gated on `!hydrated` for the same reason
		 * `reopen`'s walk is: a click that lands after a page proved hydration has
		 * nothing to re-ask.
		 */
		hydrateRef.current = () => {
			/*
			 * AND A PRESS WHILE A READ IS ALREADY OUT IS ANSWERED BY THAT READ (UX
			 * round 1, U1): N presses must not stack N walks for one question - the
			 * read in flight is already asking it, and the pending paint is the
			 * view's half of the same acknowledgement.
			 */
			if (!viewRef.current.hydrated && historyWork.pending === 0) {
				void reconcileTail(
					generation,
					new Set(viewRef.current.transcript.index.keys()),
				);
			}
		};
		// Same lifetime rule for the resync: it is addressable by session id from
		// another feature, and it must not outlive the pane it re-reads for.
		const unregisterResync = __registerCanonicalResync(sessionId, resync);
		/*
		 * LATE DECLARATION ADOPTION, exactly once per conversation visit.
		 *
		 * A connection that went out undeclared stays usable but legacy; the
		 * catalogue's placement fact and the capability can both land AFTER it, on
		 * an otherwise healthy long-lived stream, and then nothing re-evaluates
		 * the declaration (the effect's inputs are stable callbacks, and the
		 * placement is read through `getState`). This is the one deliberate
		 * exception: when either half arrives for a conversation whose live
		 * stream did not declare, close it and open ONE fresh declared
		 * subscription. Not a second one for this visit - the ordinary reconnect
		 * paths own everything after, and a conversation whose declaration is
		 * already live is left alone.
		 */
		const ensurePeerRebind = () => {
			if (!enabled || !sessionId) return;
			if (peerRebindRef.current === sessionId) return;
			const stream = streamPeerSourceRef.current;
			if (stream === null || stream.sessionId !== sessionId) return;
			if (stream.peer) return;
			if (!peerDeclarable()) return;
			peerRebindRef.current = sessionId;
			closeStream();
			connect();
		};
		ensurePeerRebindRef.current = ensurePeerRebind;
		/*
		 * THE CATALOGUE'S PLACEMENT ARRIVING LATE. The store is the only carrier
		 * of `placementFacts`; subscribing here (rather than widening the effect
		 * deps) keeps the ONE rebind budget explicit: the listener answers every
		 * store change, the predicate decides, and `peerRebindRef` spends it.
		 */
		const unsubscribePeerRebind = useCanonicalSessionsStore.subscribe(() => {
			ensurePeerRebind();
		});

		return () => {
			generationRef.current += 1;
			retryRef.current = null;
			endAccessRef.current = null;
			hydrateRef.current = null;
			retireHistoryWorkRef.current = null;
			reloadRef.current = null;
			ensurePeerRebindRef.current = null;
			unsubscribePeerRebind();
			if (sourceWaveTimerRef.current) {
				window.clearTimeout(sourceWaveTimerRef.current);
				sourceWaveTimerRef.current = 0;
			}
			unregisterResync();
			/*
			 * CLOSE, not the bare handle (agent review of S1, finding 3):
			 * `closeStream` also clears the declaration ref (reads may no longer
			 * declare through a subscription that is gone) and bumps the read
			 * epoch (a peer response still in flight loses its witness). The
			 * `closingIntentionally` bracket inside it is what keeps the
			 * transport's own `end` from being read as a failure.
			 */
			closeStream();
			if (raf) cancelAnimationFrame(raf);
			if (fallback) clearTimeout(fallback);
			if (retryTimer) clearTimeout(retryTimer);
			if (reconcileTimer) clearTimeout(reconcileTimer);
			if (labelHoldTimerRef.current) {
				window.clearTimeout(labelHoldTimerRef.current);
				labelHoldTimerRef.current = 0;
			}
			if (labelMarkTimerRef.current) {
				window.clearTimeout(labelMarkTimerRef.current);
				labelMarkTimerRef.current = 0;
			}
			if (recheckTimer) window.clearTimeout(recheckTimer);
			clearSnapshotTimer();
			pending.current = [];
		};
	}, [
		readSession,
		commitView,
		invalidatePaint,
		sessionId,
		enabled,
		/*
		 * `isSession` is intentionally read through `isSessionRef` (not a dep):
		 * when a warmed draft materializes into its adopted session id
		 * (`draft.warmId === sessionId`), `sessionId` is unchanged and `isSession`
		 * flips `false -> true`. Re-running this effect would tear down the live
		 * `/events` SSE stream, drop the backend bridge refcount to zero (cancelling
		 * an in-flight warm), and force a fresh reconnect before the first thinking
		 * frame can land. Any subsequent 404 on the preserved stream reads
		 * `isSessionRef.current === true` and takes the real session 404 arm.
		 */
		// An initial legacy-shaped subscription cannot acquire overlays simply
		// because the capability poll finished; reopen with the fresh declaration.
		inlineUi,
		inlineUiProviderLogin,
		sideConversation,
		journalOrder,
		peerDeclarable,
		peerScopedNow,
		streamDeclaredNow,
		condensedQueryArgs,
		historyReadAuthority,
		noteMergedProjection,
		getSessionSignal,
	]);

	/*
	 * THE CAPABILITY ARRIVING LATE: the other half of the one-shot rebind
	 * above. The connect effect itself already restarts on `journalOrder`
	 * (capability arrival for the ORDER lane); this effect covers the
	 * complete-contract capability, and the store subscription inside the
	 * connect effect covers the catalogue's placement. The predicate inside
	 * decides everything and spends the same single budget.
	 */
	/*
	 * `peerJournalSource` IS THE TRIGGER, NOT A BODY READ: the effect's own body
	 * calls `ensurePeerRebindRef.current?.()`, and that predicate reads the
	 * capability LIVE (through `peerDeclarable`'s ref). React's rule cannot see
	 * that, so it reads the dep as excess and would have it dropped - and dropping
	 * it is exactly the defect this effect exists to fix: a capability that arrives
	 * late must adopt the conversation via ONE rebind, which only happens if THIS
	 * effect re-runs when the capability moves. Intentional omission-of-a-body-read,
	 * so the ignore is the honest spelling rather than a silent dependency.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: peerJournalSource is the trigger (read live through the rebind ref), not a body reference
	useEffect(() => {
		if (!sessionId || !enabled) return;
		ensurePeerRebindRef.current?.();
	}, [sessionId, enabled, peerJournalSource]);

	// A different session is a different transcript; the reconnect cursor is
	// per-session too, so both reset together.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset on session change only
	useEffect(() => {
		/*
		 * THE SEEDED MOUNT KEEPS ITS STATE. When the initial state was built from
		 * the prewarmed stream's snapshot (`prewarmed-snapshot-seed.ts`), this
		 * effect's first run would reset exactly what the seed published - `frontend`
		 * to null, `status` to "connecting", `hydrated` to false, `receiptRef` to
		 * null - and turn the single seed commit back into two. Nothing has changed
		 * session: the effect's refs are already initialised for this conversation
		 * in the same render that seeded the view, so the first run is a no-op the
		 * seed makes destructive. Every later run (a real session change) resets as
		 * before.
		 */
		const seededMount = seededSnapshotMountRef.current;
		if (
			seededMount !== null &&
			seededMount.sessionId === sessionId &&
			seededMount.projection === currentProjection()
		)
			return;
		seededSnapshotMountRef.current = null;
		/*
		 * A warmed draft adopted in place (`streamId` unchanged, `isSession`
		 * flipping `false -> true`) keeps its live SSE stream, `frontend`,
		 * `status`, `hydrated`, and receipt cursor intact rather than wiping back
		 * to `frontend: null` / `status: "connecting"`. Advance
		 * `transcriptWasSession` so any later change to a different session id
		 * treats this adopted session as a real session and resets normally. If
		 * the draft bridge stream had already failed (`unavailable`) or parked in
		 * retry backoff (`reconnecting`) while masked by the draft chrome, kick
		 * `retryRef.current` immediately so the newly created session connects
		 * right away instead of staying stranded or stalled behind backoff.
		 */
		if (
			sessionId !== undefined &&
			transcriptSession.current === sessionId &&
			!transcriptWasSession.current &&
			isSession
		) {
			transcriptWasSession.current = true;
			if (
				viewRef.current.status === "unavailable" ||
				viewRef.current.status === "reconnecting"
			) {
				retryRef.current?.();
			}
			return;
		}
		const nextSeedPaint =
			transcriptSession.current === sessionId
				? (seedPaintRef.current ?? null)
				: readCompatiblePaint(sessionId, currentProjection());
		const nextSeedCursor = readPaintCursor(nextSeedPaint);
		seedPaintRef.current = nextSeedPaint;
		seedCursorRef.current = nextSeedCursor;
		seedCachedColdRef.current = nextSeedPaint?.cachedCold === true;
		seedDeltaResumeBaselineRef.current =
			nextSeedPaint?.deltaResumeBaseline ?? null;
		reconnectRef.current = nextSeedCursor ?? {};
		receiptRef.current = null;
		// The transcript is replaced below, so a previous session's anchors must
		// not suppress the first reconcile of the new one.
		paintedIds.current = EMPTY_TRANSCRIPT.index;
		/*
		 * Kept when the state already belongs to THIS session. The panel that
		 * mounts on the New-chat flip is exactly that case: it mounted with the id
		 * it keeps, carrying the row `seedPendingSends` gave its first frame, and
		 * replacing that with an empty transcript is the defect UX round 2's U1
		 * measured. A real change of session id still resets, because the state on
		 * screen then belongs to a conversation nobody is looking at.
		 *
		 * AND THE MINT'S BRIDGE ID KEEPS IT TOO (UX round 1, U1): the draft pane's
		 * stream id moves `undefined` -> the minted warm id mid-press, the
		 * conversation does not change, and this reset used to wipe the row the
		 * press had just painted. The rule and the measurement are on
		 * `streamChangeKeepsTranscript`.
		 */
		const sameSession = streamChangeKeepsTranscript(
			transcriptSession.current,
			sessionId,
			isSession,
			transcriptWasSession.current,
		);
		transcriptSession.current = sessionId;
		transcriptWasSession.current = isSession;
		// The cached rows when this window has shown the conversation before, so a
		// switch paints in its first frame; empty otherwise. The paint is NOT
		// written from here — the panel is keyed by conversation (`panelMountKeyFor`),
		// so a switch unmounts this hook, and the cleanup effect below is the only
		// moment that always happens. The one in-place change is the pane's own
		// draft learning its session id, which is the same conversation.
		const seed = nextSeedPaint;
		if (!sameSession) {
			paintProjectionRef.current = seed?.projection;
			paintCursorProvenRef.current = seed !== null;
		}
		/*
		 * THE SEED IS A PAINT LIKE ANY OTHER (#876). `paintedIds` is "the index
		 * the LAST flush left behind", and for a conversation this window has shown
		 * before, the cached rows ARE what it left behind; nothing else assigns the
		 * ref before the first batch's own flush, so without this it read EMPTY on
		 * a seeded mount, and every question of the form "does an arriving frame
		 * connect to what this pane holds" — the reconcile gate, the walk's held
		 * seam — was answered for a pane holding nothing. That is the state #876
		 * was reported in: a window whose own cache said "you have five hours of
		 * this conversation" got a reconnect that read back past none of them.
		 */
		paintedIds.current = sameSession
			? viewRef.current.transcript.index
			: (seed?.transcript ?? EMPTY_TRANSCRIPT).index;
		/*
		 * THE REPLAY-BORN SET FOLLOWS THE TRANSCRIPT. A cached paint restores the ids
		 * it was stored with (a replay-born row is still no evidence of a held journal
		 * row after a trip through the cache); a same-session state keeps what the pane
		 * already knew; a different session starts empty. Intersected with the index
		 * the pane will actually hold, so a stale id cannot outlive its row.
		 */
		const restoredReplayBorn = new Set<string>(
			sameSession ? replayBornIds.current : [],
		);
		for (const id of seed?.replayBorn ?? []) restoredReplayBorn.add(id);
		const seededIndex = sameSession
			? viewRef.current.transcript.index
			: (seed?.transcript ?? EMPTY_TRANSCRIPT).index;
		for (const id of restoredReplayBorn)
			if (!seededIndex.has(id)) restoredReplayBorn.delete(id);
		replayBornIds.current = restoredReplayBorn;
		/*
		 * AND THE PAGE-BORN SET DOES NOT TRAVEL AT ALL (agent review round 1, F7):
		 * the ids a session's page mints recur across sessions (`u1`, `a1`), so a set
		 * carried over a switch would certify a LIVE row's receipt stamp as a journal
		 * instant under an id its own page never delivered. A fresh session starts
		 * empty, which only ever costs the arm a walk.
		 */
		if (!sameSession) {
			pageBornIds.current = new Set();
			hydratedFromColdRef.current = false;
		}
		commitView((current) => ({
			...current,
			verifiedSessionId: null,
			frontend: null,
			/*
			 * The held readings follow the TRANSCRIPT's rule, not `frontend`'s, and
			 * the two differ here on purpose. `frontend` is always dropped - a new
			 * subscription owes its own snapshot whatever the id - but a held
			 * reading is only ever the previous state of THIS conversation, so it
			 * survives a remount that keeps the conversation (the New-chat identity
			 * flip, which mounts this hook with the id it keeps) and goes with a
			 * genuine session change, where the readings on screen describe a
			 * conversation nobody is looking at any more.
			 */
			heldFrontend: sameSession ? current.heldFrontend : null,
			cachedFrontend: sameSession
				? current.cachedFrontend
				: (seed?.cachedFrontend ?? null),
			// The carried qualification follows the readings it qualifies: a genuine
			// session change leaves nothing painted, so nothing is carried into it
			// (review round 3, M2).
			contextCarried: sameSession ? current.contextCarried : false,
			// A different session's unconfirmed paint describes the model of a
			// conversation that is no longer on screen.
			pendingModel: null,
			history: null,
			cold: sameSession ? current.cold : false,
			attaching: sameSession ? current.attaching : false,
			terminal: null,
			/*
			 * The completion counter shares the transcript's lifetime, so it is kept
			 * under the same rule. It is a monotonic count the code-memory panel
			 * compares against its own last reading, and resetting it on a remount
			 * that deliberately keeps the transcript would describe a turn this
			 * viewer never saw end. A genuine session change still restarts it — the
			 * previous conversation's endings say nothing about the new one.
			 */
			turnsCompleted: sameSession ? current.turnsCompleted : 0,
			runsEnded: sameSession ? current.runsEnded : 0,
			// All three follow the SAME rule: keep this conversation's own state, and
			// reset it only when the conversation really changed. `stale` and `missing`
			// travel with the transcript they describe - a kept transcript with a
			// reset "this paint is old" flag would claim rows the owner never sent.
			transcript: sameSession
				? current.transcript
				: (seed?.transcript ?? EMPTY_TRANSCRIPT),
			stale: sameSession ? current.stale : seed !== null,
			// The paint's place and its liveness follow the same rule as `stale`: they
			// describe the rows, so a same-session remount keeps what it has (the
			// place is spent by then - `null` keeps it from being restored twice),
			// and a genuine change takes the new paint's (only if its scroll is
			// still within the 5-minute TTL, since `seed` may be held in a ref).
			paintScroll: sameSession ? null : seed ? freshPaintScroll(seed) : null,
			paintBusy: sameSession
				? current.paintBusy
				: seed
					? catalogueReconciledPaintBusy(
							seed.busy,
							seed.savedAt,
							seed.busy ? catalogueRowFor(sessionId) : undefined,
						)
					: catalogueRowIndicatesBusy(catalogueRowFor(sessionId)),
			paintComplete: sameSession
				? current.paintComplete
				: (seed?.complete ?? null),
			cachedOpenFrame: sameSession
				? current.cachedOpenFrame
				: (seed?.openFrame ?? null),
			cachedHasMore: sameSession
				? current.cachedHasMore
				: (seed?.hasMore ?? false),
			missing: sameSession ? current.missing : false,
			// WHY it is missing travels with `missing` (review R1-3): the hook stays
			// mounted across a switch, so a kept flag would paint the temporary
			// tombstone over the next conversation's ordinary 404.
			temporaryDeleted: sameSession ? current.temporaryDeleted : undefined,
			accessEnded: sameSession ? current.accessEnded : undefined,
			status: "connecting",
			// A different session's children are different children, and a pulse
			// carried across is a counter no reader can match to a job.
			subagentPulses: {},
			// The previous session's pending label reads name its own calls.
			/*
			 * The rows the cached paint was still waiting on, for the same reason the
			 * initial state above seeds them: this mount paints rows in its FIRST frame,
			 * and a row whose arguments are one read away must not paint its result line
			 * in the meantime.
			 */
			labelPending: seed?.owedLabels ?? NO_LABELS_PENDING,
			labelMarked: seed?.markLabels ?? NO_LABELS_MARKED,
			labelHoldLate: false,
			// And this session's history is unknown again: the previous session's
			// page proves nothing about this one, so the composer must not state
			// that this conversation is empty until its own page lands.
			hydrated: false,
			// Belt to the early return's braces: whatever a superseded page in
			// flight does, a freshly opened session is not loading older rows.
			loadingOlder: false,
			// And no read of ITS history is out: a superseded walk's paint must not
			// follow the reader to the next conversation.
			historyReadPending: false,
			// A failure belongs to the journal it happened on; a new session has not
			// failed to load anything yet.
			olderFailed: false,
		}));
		// The retry bookkeeping is per SESSION: a previous session's outstanding call
		// ids would each buy a history page for the new one, sized by the old gap,
		// that can only be a no-op. `reconnectRef`, `receiptRef` and `paintedIds` are
		// cleared here for the same reason.
		/*
		 * The conversation's own bookkeeping, NOT a fresh one: `labelGapFor` returns
		 * what an earlier visit to this conversation already learned and paid for.
		 * Resetting here is what made a switch back re-hold rows the reader had
		 * already seen (round 1, QA Q1).
		 */
		labelGapRef.current = labelGapFor(sessionId);
		/*
		 * `isSession` rides the deps because the rule reads it: the property is
		 * "is this change a change of conversation", and `undefined` -> the mint's
		 * bridge id is not one (UX round 1, U1).
		 */
	}, [sessionId, isSession, currentProjection]);

	/*
	 * The identity this pane addresses, read through a ref so the PAINT'S CLEANUP
	 * depends on the conversation alone (agent review round 2, C8).
	 *
	 * A fresh draft's identity moves `draftKey` -> the created session's id while
	 * `sessionId` - the stream id - stays the same, so an `identity` dependency
	 * fired this cleanup MID-SESSION: it wrote a paint for a conversation the
	 * reader was still looking at, and dropped this mount's `inFlight` label reads
	 * with it. The registry entry a send paints is keyed by the identity of the
	 * moment, so the cleanup must read the CURRENT one; a ref is how it sees the
	 * render that was last committed, not the one that created this closure (the
	 * rule `viewRef` above already follows).
	 */
	const identityRef = useRef(identity);
	identityRef.current = identity;
	/*
	 * Cache this conversation's paint on the way out.
	 *
	 * The panel is keyed by conversation (`panelMountKeyFor`), so a switch to
	 * another conversation UNMOUNTS this hook rather than re-running it with a new
	 * id (a draft learning its own session id is the same conversation) — which makes this cleanup
	 * the only moment that always happens. It is also the right moment for the
	 * reason the cache exists: the rows the ref holds here are exactly the rows
	 * that were last on screen.
	 *
	 * Read from the ref rather than from `view`: a cleanup closes over the render
	 * that created it, and for an unmount that render is not the last one.
	 */
	useEffect(() => {
		if (!sessionId) return;
		// Reuse a live controller already allocated by an earlier effect in this
		// commit (e.g. `connect()` on an in-place session switch) so cleanup aborts
		// all reads started for `sessionId` without handing out a dead signal.
		const abortController =
			sessionAbortRef.current && !sessionAbortRef.current.signal.aborted
				? sessionAbortRef.current
				: new AbortController();
		sessionAbortRef.current = abortController;
		return () => {
			spanInflightRef.current.clear();
			abortController.abort();
			if (sessionAbortRef.current === abortController) {
				sessionAbortRef.current = null;
			}
			const painted = viewRef.current.transcript;
			// Nothing to cache for a conversation this window never painted: an
			// empty transcript would be a cache hit that correctly paints nothing.
			//
			// QUEUED, NOT WRITTEN HERE (architect job 2c7355d0a83d): this cleanup
			// runs inside the click's own task/frame, and `writePaint` walks every
			// record and re-measures up to 200 of them. `queueWritePaint` defers
			// that work to a task of its own while keeping the semantics a read
			// depends on: a read of this conversation first applies its queued
			// write, so a re-entry before the task runs sees the same entry the
			// synchronous write would have left.
			if (painted.records.length > 0)
				queueWritePaint(sessionId, {
					transcript: painted,
					projection: paintProjectionRef.current ?? null,
					/*
					 * What this paint was still waiting on, carried beside the rows: the
					 * next mount paints them in its first frame, and the rows alone cannot
					 * tell an outstanding read from a spent one.
					 *
					 * INTERSECTED WITH THE WALK'S OWN REQUEST, not just "held" (review
					 * round 1, m1). A held id whose budget is spent is one NO read will
					 * name - the stand-in is the true answer for it - and carrying it would
					 * make the next mount hold a row on a justification that is false.
					 */
					owedLabels: new Set(
						[...viewRef.current.labelPending].filter((id) =>
							labelOwed(
								labelGapRef.current,
								viewRef.current.transcript.argsByCall,
								id,
								turnRunning(viewRef.current),
							),
						),
					),
					/*
					 * AND THE MARKED SET TRAVELS WHOLE (round 4). These ids are not held - a refusal
					 * ended their hold - so `owedLabels` above cannot carry them, and the next mount
					 * would paint the call's OUTPUT on its first frame for a conversation whose read
					 * path was refusing. No intersection with `labelOwed` here, deliberately: what
					 * the mark needs is not "is a read owed" but "has no read named this yet", and
					 * an id whose read answered would have left the set in the commit that named it.
					 */
					markLabels: new Set(viewRef.current.labelMarked),
					/*
					 * THE REPLAY-BORN SET TRAVELS TOO (#876, review round 1's R1-1): a
					 * settled row a replay delivered is cached with the rest, and a mount
					 * that seeded it as an ordinary held row would defer a journal-tail
					 * page over the hole beneath it. The rows still display; only the claim
					 * is withheld. `writePaint` intersects it with the rows that survive.
					 */
					replayBorn: new Set(replayBornIds.current),
					/*
					 * AND THE TURN'S LIVENESS AT THIS INSTANT, read from the same ref as the
					 * rows. The in-flight rows themselves are dropped by `writePaint` (a
					 * cached streaming row can never advance), so without this bit every
					 * cached transcript reads as settled and a return paints idle chrome
					 * over a running turn until the snapshot lands (UX review, 2026-11-12).
					 *
					 * `paintTurnBusy`, NOT `turnRunning`: the latter is false for any turn
					 * whose `turn_start` this pane saw (U6/Q2). The pending-send half is
					 * read here rather than in the predicate so the registry stays the one
					 * source of what this pane was still waiting on.
					 *
					 * AND THE SEEDED CLAIM IS THE PREDICATE'S THIRD TERM (agent review
					 * round 2, C7): a mount seeded from a cached paint has no live reading
					 * until the snapshot lands, so a reader who leaves AGAIN inside that
					 * window would otherwise write `busy:false` over the working line their
					 * own frame was painting. The term lives in the pure function so a test
					 * can assert the rule itself; the snapshot's commit is what withdraws
					 * it (`view.paintBusy: false`).
					 */
					busy: paintTurnBusy(
						viewRef.current,
						pendingSendForView(identityRef.current) !== null,
					),
					/*
					 * Keep the seed's coverage if no usable history has replaced it.
					 * The cached transcript has no paging cursor, so a rapid departure
					 * before the tail lands must not demote a complete short conversation.
					 */
					complete: viewRef.current.paintComplete ?? undefined,
					cachedFrontend:
						viewRef.current.frontend ??
						viewRef.current.heldFrontend ??
						viewRef.current.cachedFrontend,
					// Preserve the seed's proof on a rapid leave only if the following
					// delta-resume gate still accepts that same untouched seed.
					verifiedSessionId:
						viewRef.current.frontend !== null
							? viewRef.current.verifiedSessionId
							: seedPaintRef.current?.verifiedSessionId,
					openFrame:
						openFrameFacts(viewRef.current.history) ??
						viewRef.current.cachedOpenFrame,
					hasMore: painted.hasMore || viewRef.current.cachedHasMore,
					streamEpoch:
						receiptRef.current?.epoch ?? seedCursorRef.current?.epoch,
					lastSeq: receiptRef.current?.seq ?? seedCursorRef.current?.afterSeq,
					// Gate `deltaResumeEligible` and `cachedCold` strictly on live
					// `view.frontend` (NEVER `heldFrontend` after a `gap`/`open{gap}`
					// where `receiptRef` may already hold a post-gap cursor over pre-gap
					// rows), and require proven hydration with no `reconcileTail` read
					// still in flight so unmounting mid-reconcile cannot strand durable
					// rows behind a zero-snapshot resume.
					deltaResumeEligible:
						viewRef.current.frontend !== null
							? paintCursorProvenRef.current &&
								!viewRef.current.attaching &&
								!viewRef.current.liveUpdatesPaused &&
								viewRef.current.hydrated &&
								!viewRef.current.historyReadPending
							: viewRef.current.heldFrontend === null &&
								seedCursorRef.current?.deltaResume === true &&
								receiptRef.current === null,
					cachedCold:
						viewRef.current.frontend !== null
							? viewRef.current.cold
							: seedCachedColdRef.current,
					deltaResumeBaseline:
						viewRef.current.frontend !== null
							? undefined
							: seedDeltaResumeBaselineRef.current,
				});
			/*
			 * AND THIS PANE'S OUTSTANDING READS GO WITH IT (agent review round 3, M2's
			 * second half). `inFlight` is term (a) of the rule, so an id left in it
			 * outlives the pane that put it there: the walk that owned it is abandoned
			 * at this instant, and a switch back would then hold that row on a read
			 * nobody can still name - to the backstop, rather than to any read.
			 *
			 * AFTER THE WRITE, deliberately. The cache's question is what THIS paint was
			 * waiting on, and a read that was genuinely out when the reader left is
			 * exactly what `owedLabels` is for: measured on the hanging-read control,
			 * the real tear-down writes owed 68 and the cached mount paints 0
			 * stand-ins. Dropping first would erase the very fact the field carries and
			 * put the 68 stand-ins back on the first frame - which is why this runs
			 * here rather than in the stream effect's cleanup, where React would reach
			 * it first.
			 *
			 * DROPPING THIS MOUNT'S OWN IDS rather than `clear()`: a retry the walk
			 * handed to its own timer can be out for the same conversation, and wiping
			 * the whole set would take that read's justification with it. The successor
			 * mount makes its own entries after this runs.
			 */
			for (const id of inFlightOwned.current)
				labelGapRef.current.inFlight.delete(id);
			inFlightOwned.current.clear();
		};
		/*
		 * `sessionId` ALONE: a draft learning its own id is the same conversation
		 * (C8 above), and `identity` is read through the ref for exactly that reason.
		 */
	}, [sessionId]);

	/*
	 * The first-paint hold's wall-clock backstop, and the ONE place its deadline is
	 * armed.
	 *
	 * WHY ONE PLACE. The hold does not arrive from a single source: the seed's
	 * flush registers its targets in the commit that paints their rows, and a
	 * cached paint arrives holding its own rows in the very FIRST frame
	 * (`paintSeed`), before any flush has run. A cap armed only by the flush would
	 * leave a cache-held row objectless for as long as the owner stayed quiet. So
	 * the deadline follows the SET rather than its writers: armed when the set
	 * becomes non-empty, cleared when it empties, and fired unconditionally, because
	 * a request that never answers is exactly the case a stricter test cannot
	 * recognise.
	 *
	 * WHAT IT IS SET FROM is the transport's own bound for this op rather than a
	 * comfort number - see `LABEL_HOLD_MAX_MS`, which is where design round 1's 2 s,
	 * QA's 3 s and the 6 s page it still painted through are accounted for.
	 *
	 * A deadline already running is NOT restarted when a row is added to the set.
	 * Restarting on every change would let a busy stream - a turn settling calls
	 * every second, for hours - hold the earliest rows blank far past any bound a
	 * reader could be shown as one. A row added late therefore shares the batch's
	 * own deadline, which is the oldest arming still in the set's lifetime.
	 */
	const labelHoldTimerRef = useRef(0);
	useEffect(() => {
		/*
		 * BOTH SETS ARE ON THIS DEADLINE (round 4). A marked id has no hold left to end,
		 * so `fire` below is the only thing that can ever resolve it to the stand-in, and
		 * the marked set is therefore armed by the same rule the held one follows: the
		 * deadline follows the sets, armed when either becomes non-empty, cleared when
		 * both are empty, and a batch already running is not restarted by an arrival.
		 */
		if (view.labelPending.size === 0 && view.labelMarked.size === 0) {
			if (labelHoldTimerRef.current) {
				window.clearTimeout(labelHoldTimerRef.current);
				labelHoldTimerRef.current = 0;
			}
			return;
		}
		if (labelHoldTimerRef.current) return;
		/*
		 * The fire, and its ONE REFUSAL (agent review round 3, U4/Q-4).
		 *
		 * A read that is still out for a held id is not a read that has stopped
		 * answering, and the batch deadline cannot tell the two apart - it was armed
		 * once, when the set became non-empty. Firing on the clock alone therefore
		 * painted the stand-in WHILE A READ WAS IN FLIGHT: measured on the abort-then-
		 * retry arm, 26 rows showed the call's OUTPUT in the command column for 4.97 s
		 * from 25 124 ms while the read issued at 20 005 ms was still running, and on
		 * the wedge the hold ended at 25 159 ms, 5.2 s into attempt two's own 20 s
		 * window. So the deadline defers to the read: while anything held is in flight
		 * it RE-ARMS rather than fires, and the bound is per ATTEMPT rather than per
		 * batch.
		 *
		 * WHAT THAT COSTS, measured rather than claimed (see the constant's own
		 * comment for the number and the route): a wedged owner holds longer than one
		 * window, because the timer now waits for the attempts to run out instead of
		 * cutting in front of them. That is the trade this rule makes everywhere else -
		 * blank over a wrong fact - and it is bounded, because the transport's deadline
		 * ends each attempt and `LABEL_GAP_ATTEMPTS` bounds how many there are.
		 *
		 * IT CANNOT LOOP FOREVER: `inFlight` only ever holds ids whose walk is out, and
		 * a walk is out for at most `LABEL_GAP_ATTEMPTS` transport windows. The moment
		 * the last one ends, the next fire finds nothing in flight and releases.
		 */
		const fire = () => {
			labelHoldTimerRef.current = 0;
			const held = viewRef.current.labelPending;
			const marked = viewRef.current.labelMarked;
			if (held.size === 0 && marked.size === 0) return;
			const gap = labelGapRef.current;
			/*
			 * THE DEFERRAL COVERS BOTH SETS. A marked id whose retry is out is a read that
			 * can still name the call - the same fact this refusal exists for on a held one
			 * (U4) - and a marked row that fired early would put the call's OUTPUT in the
			 * command column while that read was still running, which is the 4.97 s the
			 * round measured.
			 */
			for (const id of held) {
				if (gap.inFlight.has(id)) {
					labelHoldTimerRef.current = window.setTimeout(
						fire,
						LABEL_HOLD_MAX_MS,
					);
					return;
				}
			}
			for (const id of marked) {
				if (gap.inFlight.has(id)) {
					labelHoldTimerRef.current = window.setTimeout(
						fire,
						LABEL_HOLD_MAX_MS,
					);
					return;
				}
			}
			commitView((state) =>
				state.labelPending.size === 0 && state.labelMarked.size === 0
					? state
					: {
							...state,
							labelPending: NO_LABELS_PENDING,
							labelMarked: NO_LABELS_MARKED,
						},
			);
		};
		labelHoldTimerRef.current = window.setTimeout(fire, LABEL_HOLD_MAX_MS);
	}, [commitView, view.labelPending, view.labelMarked]);

	/**
	 * The late-hold mark's arm, and the ONLY writer of `labelHoldLate`.
	 *
	 * WHY IT EXISTS (design round 3, D7 - BLOCKER). The round-2 commit threaded the
	 * flag view -> pane -> row and had `ToolLedgerRow` render the mark off it, but
	 * nothing ever set it true: `git grep labelHoldLate` found the type declaration,
	 * two `false` initialisers and the consumers, and `LABEL_HOLD_MARK_MS` was named
	 * only in comments. So `summaryHold` was a constant false, the mark's
	 * `data-label-hold` and its `title` suppression were unreachable, and the app
	 * shipped a described cue no reader could see - 5 395 head pane frames and 0
	 * marks, and the built chunk writing `labelHoldLate:!1` twice and `:!0` never.
	 *
	 * ARMED PER HOLD BATCH, exactly as the view type's own doc says a batch is
	 * defined: the window starts when the held set becomes non-empty and is NOT
	 * restarted when another row joins it - the same rule the backstop follows, and
	 * for the same reason. A row added late joins the batch that is already late and
	 * is marked with it rather than given a fresh two seconds of blank, so a busy
	 * stream cannot hold a reader on blank cells indefinitely by adding to the set.
	 *
	 * CLEARED when the held set empties, which covers both exits the mark has: the
	 * rows resolve (the command arrives, or the terminal release paints the
	 * stand-in) and the release empties the set. A PARTIAL release leaves it
	 * standing, and that is the intent rather than an oversight: the one flag is
	 * read per row through `labelPending === true && labelHoldLate === true`, so the
	 * rows that are still owed keep their mark and the rows that resolved drop it in
	 * the same commit.
	 *
	 * A FRESH MOUNT STARTS BLANK. The flag is seeded `false` on both seeds and this
	 * effect arms its own window from that mount's own set, so a cached switch-back
	 * is not marked on its first frame: the design round's decision that the first
	 * paint is untouched and the mark is a late state only holds across the mount.
	 *
	 * WHAT IT IS NOT: a bound. It cannot release anything - it writes one boolean and
	 * never touches `labelPending` - so arming it cannot make a hold shorter, and a
	 * mark that stands past the point a read answers is resolved by the same release
	 * the blank was.
	 */
	const labelMarkTimerRef = useRef(0);
	useEffect(() => {
		if (view.labelPending.size === 0) {
			if (labelMarkTimerRef.current) {
				window.clearTimeout(labelMarkTimerRef.current);
				labelMarkTimerRef.current = 0;
			}
			// The clear is conditional so an already-clean view keeps its identity,
			// which is the same reason `NO_LABELS_PENDING` is shared.
			commitView((state) =>
				state.labelHoldLate ? { ...state, labelHoldLate: false } : state,
			);
			return;
		}
		if (view.labelHoldLate) return;
		if (labelMarkTimerRef.current) return;
		labelMarkTimerRef.current = window.setTimeout(() => {
			labelMarkTimerRef.current = 0;
			commitView((state) =>
				state.labelPending.size === 0 || state.labelHoldLate
					? state
					: { ...state, labelHoldLate: true },
			);
		}, LABEL_HOLD_MARK_MS);
	}, [commitView, view.labelPending, view.labelHoldLate]);
	// The conversation currently on screen, read at resolution time rather than
	// closed over, so an in-flight page can tell whether it is still wanted.
	const sessionRef = useRef(sessionId);
	sessionRef.current = sessionId;
	/*
	 * A per-VIEW generation of the conversation on screen: bumped every time
	 * `sessionId` changes, so leaving A and coming back to A is a NEW view.
	 *
	 * WHY THE BARE ID IS NOT ENOUGH (loader-continuity round 1, R1-3). A page still
	 * out for A when the reader goes A -> B -> A compared equal to the returning
	 * view by id, so it was treated as current: it landed on A's freshly reset
	 * transcript (`oldestId` null), where the reducer's first-page rule seeded the
	 * cursor from that deep page, and the rows between it and the tail were never
	 * fetched - the dead-zone class this loader exists to close, by a narrow race.
	 * Comparing the epoch makes "the same conversation" mean "the same visit to it".
	 * Written in render, like `sessionRef`, so it is already correct in the first
	 * frame of the new view and idempotent under a repeated render.
	 */
	const epochRef = useRef({ id: sessionId, epoch: 0 });
	if (epochRef.current.id !== sessionId)
		epochRef.current = { id: sessionId, epoch: epochRef.current.epoch + 1 };

	/*
	 * The older-page loader. One per mounted hook, and NOT keyed to a session: it
	 * is single-flight PER conversation (`load(key, ...)`), so a page still out for
	 * the conversation the reader just left neither blocks the new one nor is
	 * applied to it (it resolves `stale`).
	 *
	 * There is deliberately no cursor kept here. The store's own `oldestId` is the
	 * only statement of where history stops (`applyHistoryPage` advances it for
	 * every continuation, even a page that adds no record); the ref that used to
	 * shadow it after a `cursor_missing` existed only because the store could not
	 * advance, and a second authority is how the reader came to ask for one page
	 * for ever.
	 */
	const olderLoader = useRef<ReturnType<typeof createOlderLoader> | null>(null);
	if (olderLoader.current === null) olderLoader.current = createOlderLoader();
	const orderRepairFlight = useRef<string | null>(null);
	const orderRepairStamp = useRef<{
		fields: string;
		demand: TranscriptState["orderDemand"];
	} | null>(null);
	/*
	 * THE REFUSED-FLIGHT BACKOFF (see `orderRepairBackoffMs`): the last refused
	 * repair read's authority, demand, count and time, plus the ONE timer that
	 * turns the wait into a wake. Without it a refusal - a 20 s deadline under a
	 * slow server - was re-dispatched the moment the next state change landed,
	 * which measured as a 20.08 s loop in the 2026-12-27 incident.
	 */
	const orderRepairBackoff = useRef<OrderRepairBackoff | null>(null);
	const orderRepairBackoffTimer = useRef(0);
	const [orderRepairWake, setOrderRepairWake] = useState(0);
	useEffect(() => {
		const transcript = view.transcript;
		// A render retargets the hook before the session effect replaces its
		// view. Never send the previous transcript's raw IDs to the new route.
		if (!enabled || transcript !== viewRef.current.transcript) return;
		const unresolved = journalLookupIds(transcript);
		if (
			!sessionId ||
			!journalOrder ||
			(!transcript.orderNeedsReconcile &&
				(!transcript.journalGeneration || unresolved.length === 0))
		)
			return;
		const authority = historyReadAuthority();
		if (orderRepairFlight.current === authority.key) return;
		// Token renders cannot retry missing IDs. Source demand is compared by
		// reference OUTSIDE the serialized fields: X -> Y -> X or a generic wake
		// can leave all those fields equal while still owning a new causal fact.
		const stampFor = (state: TranscriptState) => ({
			fields: JSON.stringify([
				orderRepairWake,
				sessionId,
				authority.key,
				state.viewEpoch,
				currentOrderRevision(state),
				state.orderNeedsReconcile,
				state.orderWantedGeneration,
				journalLookupIds(state),
			]),
			demand: state.orderDemand,
		});
		const stamp = stampFor(transcript);
		if (
			orderRepairStamp.current?.fields === stamp.fields &&
			orderRepairStamp.current.demand === stamp.demand
		)
			return;
		/*
		 * A REFUSED FLIGHT IS NOT IMMEDIATELY RE-ASKED. On the same authority,
		 * arriving `orderDemand` updates stay inside the backoff window so live
		 * SSE frames cannot defeat backoff and trigger back-to-back 20 s timeout
		 * storms under load. Arm ONE timer for the rest of the wait and return,
		 * leaving the stamp unsealed so the timer's wake picks up the latest debt.
		 * A new authority (session switch, reconnect, gap boundary, view epoch)
		 * clears stale backoff/timers and asks immediately.
		 */
		if (
			orderRepairBackoff.current !== null &&
			orderRepairBackoff.current.key !== authority.key
		) {
			orderRepairBackoff.current = null;
			if (orderRepairBackoffTimer.current !== 0) {
				window.clearTimeout(orderRepairBackoffTimer.current);
				orderRepairBackoffTimer.current = 0;
			}
		}
		const backoffWait = orderRepairRetryWaitMs({
			backoff: orderRepairBackoff.current,
			key: authority.key,
			demand: transcript.orderDemand,
			now: Date.now(),
		});
		if (backoffWait > 0) {
			if (orderRepairBackoffTimer.current === 0) {
				orderRepairBackoffTimer.current = window.setTimeout(() => {
					orderRepairBackoffTimer.current = 0;
					setOrderRepairWake((wake) => wake + 1);
				}, backoffWait);
			}
			return;
		}
		if (orderRepairBackoffTimer.current !== 0) {
			window.clearTimeout(orderRepairBackoffTimer.current);
			orderRepairBackoffTimer.current = 0;
		}
		orderRepairStamp.current = stamp;
		const requested = sessionId;
		const epoch = transcript.viewEpoch;
		orderRepairFlight.current = authority.key;
		let completed: TranscriptState | null = null;
		let refused = false;
		let lastDispatched = transcript;
		/*
		 * One sweep's response: the authoritative session GET's frame, or the
		 * facts-only lookup's own page (the owner's answer is page-shaped - the
		 * frozen four-key envelope plus source facts - with `entries` always
		 * empty). The kind is carried with the bytes so `page`/`commit` route
		 * without re-deriving it, and `commit` can hold each kind to its own
		 * authority: only the authoritative one may install a domain or settle a
		 * demand.
		 */
		type OrderRepairResponse =
			| {
					kind: "authority";
					frame: Extract<DesktopSessionFrame, { type: "snapshot" }>;
					peer: boolean;
					streamEpoch: number;
			  }
			| {
					kind: "lookup";
					page: DesktopHistoryPage;
					peer: boolean;
					streamEpoch: number;
			  }
			| {
					kind: "payload";
					page: DesktopHistoryPage;
					peer: boolean;
					streamEpoch: number;
			  };
		/*
		 * THE ANSWER'S WAVE BOOKKEEPING, kept beside `commit` because it needs the
		 * same response and the same refs. `ready` cancels the latch timer (the
		 * fact arrived - the commit itself clears the flag); `unavailable` is an
		 * explicit truthful terminal answer, stated at once; `building` arms the
		 * bounded client latch, whose expiry is the only writer of the truthful
		 * unavailable state (no polling, no re-arm without a new answer).
		 * `unsupported` is intrinsic - a local-only daemon cannot order a peer
		 * source - so it gets no latch and no retry pressure, per the contract's
		 * own vocabulary.
		 */
		const sourceWaveAfterAnswer = (response: OrderRepairResponse): void => {
			if (!response.peer) return;
			/*
			 * A STALE ANSWER WRITES NOTHING (review round 1, m3). `commitView` dropped
			 * this response if the view it was dispatched for is gone; the wave
			 * bookkeeping must apply the same fences, or a response that landed after a
			 * `/clear` (view epoch moved) or a close/rebind (stream epoch moved) would
			 * arm or flag a view that is not the one on screen. Read the CURRENT state
			 * and check both epochs plus the session before touching the timer or the
			 * flag.
			 */
			if (
				sessionRef.current !== requested ||
				viewRef.current.transcript.viewEpoch !== epoch ||
				peerStreamEpochRef.current !== response.streamEpoch
			)
				return;
			const page =
				response.kind === "authority"
					? response.frame.payload.history
					: response.page;
			const state = page.journal_order_state;
			if (state === "ready") {
				if (sourceWaveTimerRef.current) {
					window.clearTimeout(sourceWaveTimerRef.current);
					sourceWaveTimerRef.current = 0;
				}
				/*
				 * A GENUINE READY ANSWER CLEARS THE FLAG EXPLICITLY (review round 1, M2).
				 * Relying on the ready commit's side effect was not "clearing on retry" -
				 * the retry affordance this state is supposed to hang off has to see the
				 * flag go away when the answer it asked for arrives, so this writer states
				 * that transition rather than leaving it implicit.
				 */
				commitView((current) => {
					const transcript = markSourceUnavailable(current.transcript, false);
					return transcript === current.transcript
						? current
						: { ...current, transcript };
				});
				return;
			}
			if (state === "unavailable") {
				if (sourceWaveTimerRef.current) {
					window.clearTimeout(sourceWaveTimerRef.current);
					sourceWaveTimerRef.current = 0;
				}
				/*
				 * A FENCE-MISMATCH CORRECTION IS SELF-HEALING, NOT TERMINAL (review round
				 * 1, m2). An `unavailable` answer carrying `reconcile: true` + a generation
				 * is the rebuilt-source correction: the reducer recorded it as an OWED
				 * authoritative read that follows immediately and clears the state, so
				 * flagging here only flickers an error for a state the app is actively
				 * fixing. Only a terminal `unavailable` (no owed read behind it) is stated.
				 */
				if (page.reconcile === true) return;
				commitView((current) => {
					const transcript = markSourceUnavailable(current.transcript, true);
					return transcript === current.transcript
						? current
						: { ...current, transcript };
				});
				return;
			}
			if (state !== "building") return;
			if (sourceWaveTimerRef.current) {
				window.clearTimeout(sourceWaveTimerRef.current);
				sourceWaveTimerRef.current = 0;
			}
			const token = ++sourceWaveTokenRef.current;
			/*
			 * THE TIMER IS THE ONE NEW HANDLE THIS DIFF OPENS, and it MUST NOT
			 * OUTLIVE ITS VIEW (review round 1, m3; this is the CI `Desktop Tests`
			 * HANG signature): an armed `setTimeout` keeping the Node event loop alive
			 * is exactly how a suite reaches its last test and never prints a summary.
			 * Cancelled from three places - here on a newer answer, in the effect
			 * cleanup, and in `closeStream` (below) - and the callback re-checks the
			 * session, the token AND both epochs before it writes.
			 */
			sourceWaveTimerRef.current = window.setTimeout(() => {
				sourceWaveTimerRef.current = 0;
				if (sourceWaveTokenRef.current !== token) return;
				if (sessionRef.current !== requested) return;
				if (viewRef.current.transcript.viewEpoch !== epoch) return;
				if (peerStreamEpochRef.current !== response.streamEpoch) return;
				commitView((current) => {
					const transcript = markSourceUnavailable(current.transcript, true);
					return transcript === current.transcript
						? current
						: { ...current, transcript };
				});
			}, PEER_SOURCE_WAVE_BOUND_MS);
		};
		void repairJournalOrder({
			getTranscript: () => viewRef.current.transcript,
			isCurrent: () =>
				sessionRef.current === requested && authority.isCurrent(),
			// Authority and typed peer reads must budget every negotiated flag,
			// including inline UI. Never seal a larger batch than goes on wire.
			sweep: (state, attemptedFor: JournalRepairSeal, sweepOptions) => {
				const peer = peerScopedNow();
				const allowOrderOnly =
					sweepOptions?.allowOrderOnly !== false &&
					canUseOrderOnlyAuthority(state);
				const plan = (kind: "authority" | "lookup" | "payload") =>
					journalRepairPlan(
						kind,
						requested,
						inlineUiProviderLoginRef.current,
						peer,
						state.journalGeneration,
						allowOrderOnly,
					);
				if (!peer || state.orderNeedsReconcile) return plan("authority");
				const generation = state.journalGeneration;
				/*
				 * No installable domain and no owed reconcile: every typed purpose is
				 * fenced on `expected_journal_generation`, so there is nothing a peer
				 * read could settle in this state - `none` says that instead of
				 * emitting an unfenced read, and the loop ends the flight rather
				 * than falling back to the local authority shape.
				 */
				if (typeof generation !== "string" || generation.length === 0)
					return {
						kind: "none" as const,
						path: `/v1/desktop/sessions/${requested}/history`,
						query: new URLSearchParams(),
					};
				/*
				 * FACTS FIRST, BODIES SECOND, one kind per iteration: an id that lacks
				 * a same-domain FACT takes the metadata lookup (a coordinate is the
				 * cheap half and ranks the row immediately); an id whose fact is in
				 * hand but whose BODY is not admitted takes the payload subset. Both
				 * carry the domain fence, so a mismatch is answered `unavailable` +
				 * `reconcile` and never facts or bodies for another domain.
				 */
				if (journalFactsNeeded(state, attemptedFor("lookup")).length)
					return plan("lookup");
				if (journalBodyOwedIds(state).length) return plan("payload");
				/*
				 * NOTHING NEW FOR EITHER STAGE. `none` ends the flight honestly; a stale
				 * fact id already sealed THIS flight is deliberately NOT offered to the
				 * lookup stage (review round 1, M1) - the loop would find nothing new to
				 * ask and end anyway, after re-cutting a batch it cannot dispatch.
				 */
				return {
					kind: "none" as const,
					path: `/v1/desktop/sessions/${requested}/history`,
					query: new URLSearchParams(),
				};
			},
			read: async (
				orderIds,
				kind,
				readOptions,
			): Promise<OrderRepairResponse> => {
				// Seal only the fact actually dispatched, including a helper follow-up.
				// A further wake after the flight's bound must remain unattempted debt.
				lastDispatched = viewRef.current.transcript;
				orderRepairStamp.current = stampFor(lastDispatched);
				/*
				 * THE READ'S WITNESS, captured at dispatch: the declaration this read
				 * presents AND the subscription epoch it presents it under. `commit`
				 * compares the epoch before a peer response may land, so a response
				 * whose subscription has since closed or rebound cannot commit.
				 */
				const peer = peerScopedNow();
				const streamEpoch = peerStreamEpochRef.current;
				const { request } = journalRepairPlan(
					kind,
					requested,
					inlineUiProviderLoginRef.current,
					peer,
					lastDispatched.journalGeneration,
					readOptions?.orderOnly === true &&
						canUseOrderOnlyAuthority(lastDispatched),
				);
				if (kind === "lookup" || kind === "payload") {
					const page = await readSession<DesktopHistoryPage>(
						{ ...request, orderIds },
						{ signal: getSessionSignal() },
					);
					return { kind, page, peer, streamEpoch };
				}
				const frame = await readSession<
					Extract<DesktopSessionFrame, { type: "snapshot" }>
				>({ ...request, orderIds }, { signal: getSessionSignal() });
				return { kind: "authority", frame, peer, streamEpoch };
			},
			page: (response) =>
				response.kind === "authority"
					? response.frame.payload.history
					: response.page,
			lookupPath: `/v1/desktop/sessions/${requested}`,
			commit: (response, revision, orderRead) => {
				/*
				 * THE READ WITNESS GATE: a peer response commits only while the
				 * subscription epoch it was dispatched under is current. A close, a
				 * rebind or a reconnect in between means the availability wake this
				 * read's facts would need has nowhere to arrive, and its bodies were
				 * projected for a declaration that no longer exists. Both lanes are
				 * fenced by the visit and history boundary in `isCurrent`.
				 */
				if (
					response.peer &&
					peerStreamEpochRef.current !== response.streamEpoch
				)
					return;
				commitView((current) => {
					if (
						sessionRef.current !== requested ||
						currentOrderRevision(current.transcript) !== revision ||
						current.transcript.viewEpoch !== epoch
					)
						return current;
					return {
						...current,
						transcript:
							response.kind === "authority"
								? response.peer
									? applyPeerSourceFacts(
											current.transcript,
											response.frame.payload.history,
											{ authoritative: true, orderRead },
										)
									: applyJournalOrderMetadata(
											current.transcript,
											response.frame.payload.history,
											orderRead,
										)
								: response.kind === "payload"
									? applyPeerSourcePayload(
											current.transcript,
											response.page,
											orderRead,
											revision,
										)
									: applyPeerSourceFacts(current.transcript, response.page, {
											authoritative: false,
										}),
					};
				});
				sourceWaveAfterAnswer(response);
			},
		})
			.then((outcome) => {
				completed = outcome.kind === "complete" ? outcome.transcript : null;
			})
			.catch((error: unknown) => {
				refused = true;
				console.warn("[canonical] source-order reconcile refused", error);
			})
			.finally(() => {
				if (orderRepairFlight.current !== authority.key) return;
				orderRepairFlight.current = null;
				if (!authority.isCurrent()) return;
				/*
				 * A REFUSED FLIGHT RECORDS ITS BACKOFF AND WAKES THE EFFECT. The wake
				 * runs the effect once; the backoff check above turns it into the one
				 * timer that re-asks when the window closes (even if new `orderDemand`
				 * updates arrive on the SSE stream in the meantime). A flight that was
				 * ANSWERED - `waiting` and `stale` included - clears the count: the
				 * server is reachable.
				 */
				const latest = viewRef.current.transcript;
				if (refused) {
					const previous = orderRepairBackoff.current;
					orderRepairBackoff.current = {
						key: authority.key,
						demand: transcript.orderDemand,
						failures:
							(previous?.key === authority.key ? previous.failures : 0) + 1,
						failedAt: Date.now(),
					};
					setOrderRepairWake((wake) => wake + 1);
					return;
				}
				if (orderRepairBackoff.current?.key === authority.key)
					orderRepairBackoff.current = null;
				// Source carriage can leave only unknown/missing cached IDs. Seal
				// that final set too, so the next token cannot restart the sweep.
				const seal = completed ?? lastDispatched;
				if (
					completed &&
					sessionRef.current === requested &&
					latest.viewEpoch === epoch &&
					!latest.orderNeedsReconcile
				)
					orderRepairStamp.current = stampFor(seal);
				if (
					sessionRef.current !== requested ||
					latest.viewEpoch !== epoch ||
					currentOrderRevision(latest) !== currentOrderRevision(seal) ||
					latest.orderWantedGeneration !== seal.orderWantedGeneration ||
					latest.orderNeedsReconcile !== seal.orderNeedsReconcile ||
					latest.orderDemand !== seal.orderDemand ||
					JSON.stringify(journalLookupIds(latest)) !==
						JSON.stringify(journalLookupIds(seal))
				) {
					// The effect for this new source may have run while the old
					// flight held the latch. Wake it once; never seal untried IDs.
					setOrderRepairWake((wake) => wake + 1);
				}
			});
	}, [
		readSession,
		commitView,
		sessionId,
		journalOrder,
		peerScopedNow,
		view.transcript,
		orderRepairWake,
		enabled,
		historyReadAuthority,
		getSessionSignal,
	]);
	/*
	 * THE BACKOFF TIMER DIES WITH THE MOUNT, like the wave timer before it: an
	 * armed `setTimeout` that outlives its component is what keeps a Node test
	 * event loop alive and what calls a state setter on an unmounted hook. The
	 * repair effect itself re-runs on every transcript change, so its cleanup is
	 * not the place for this - one unmount-only clear.
	 */
	useEffect(
		() => () => {
			if (orderRepairBackoffTimer.current) {
				window.clearTimeout(orderRepairBackoffTimer.current);
				orderRepairBackoffTimer.current = 0;
			}
		},
		[],
	);

	const loadOlderForView = useCallback(
		async (bootstrap = false) => {
			const loader = olderLoader.current;
			if (!sessionId || !loader) return { kind: "nothing-to-load" } as const;
			// The session this request is being made for. A page that resolves after
			// the reader has switched conversations describes a transcript that is no
			// longer on screen, and `applyHistoryPage` would happily splice it into the
			// new one (clause H); the loader checks `isCurrent` before it applies.
			const requested = sessionId;
			const authority = historyReadAuthority();
			const isCurrent = () =>
				sessionRef.current === requested && authority.isCurrent();
			const openingCursor = viewRef.current.transcript.oldestId;
			const openingStillCurrent = () =>
				viewRef.current.transcript.hiddenAgentContextPage === true &&
				viewRef.current.transcript.oldestId === openingCursor;
			// Single-flight is per VIEW for the same reason `isCurrent` is: a page left
			// out for a previous visit to this conversation resolves `stale`, and handing
			// that promise to the returning reader would answer their ask with a dropped
			// page instead of one for the transcript they are looking at.
			const outcome = await loader.load(`${requested}#${authority.key}`, {
				expandingSpans: spanInflightRef.current,
				getTranscript: () => viewRef.current.transcript,
				readPage: (beforeId) => {
					// Read once: the page is judged under the flag it was ASKED with.
					const projected = openFrameRef.current;
					const condensedArgs = condensedQueryArgs();
					return readSession<DesktopHistoryPage>(
						{
							op: "sessions.history",
							inlineUi: true,
							inlineUiProviderLogin: inlineUiProviderLoginRef.current,
							sessionId: requested,
							beforeId,
							limit: condensedArgs.condensed ? 12 : 100,
							openFrame: projected,
							...condensedArgs,
							...(journalOrderRef.current
								? {
										journalOrder: true,
										orderIds: journalLookupIds(
											viewRef.current.transcript,
										).slice(0, 512),
										// Peer-scoped like the stream's own declaration; see `peerScopedNow`.
										...(peerScopedNow() ? { peerJournalSource: true } : {}),
									}
								: {}),
						},
						{ signal: getSessionSignal() },
					).then((page) => {
						if (!isCurrent()) return page;
						if (
							!page.cursor_missing &&
							!page.reconcile &&
							(page.entries.length || page.collapsed_segments?.length)
						) {
							noteMergedProjection(
								deliveredHistoryProjection(
									page,
									requestedHistoryProjection({
										...condensedArgs,
										openFrame: projected,
									}),
								),
							);
						}
						return admitPageDiffBindings(
							page,
							requested,
							projected || Boolean(condensedArgs.condensed),
						);
					});
				},
				reanchorOnCursorMiss: !bootstrap,
				isCurrent: () => isCurrent() && (!bootstrap || openingStillCurrent()),
				commit: (update) =>
					commitView((current) => {
						const transcript = update(current.transcript);
						return transcript === current.transcript
							? current
							: { ...current, transcript };
					}).transcript,
				/*
				 * The in-flight flag is written for the conversation that OWNS the page,
				 * so a switch mid-request cannot leave the OLD session's spinner disabled
				 * ("Loading earlier messages" with no request out and no way to retry).
				 */
				setLoading: (loading) => {
					if (!isCurrent()) return;
					commitView((current) =>
						current.loadingOlder === loading
							? current
							: { ...current, loadingOlder: loading },
					);
				},
				peerSource: streamDeclaredNow,
			});
			/*
			 * The failed row's single writer (R2): every caller lands here, so a failure
			 * from the align fetch, the jump walk or the mentioned-files scan reaches the
			 * slot, and any applied page clears it. `stale` and `nothing-to-load` touch
			 * nothing - they say nothing about the health of the journal on screen.
			 */
			if (isCurrent()) {
				if (outcome.kind === "failed")
					commitView((current) =>
						current.olderFailed ? current : { ...current, olderFailed: true },
					);
				else if (outcome.kind === "applied")
					commitView((current) =>
						current.olderFailed ? { ...current, olderFailed: false } : current,
					);
			}
			return outcome;
		},
		[
			readSession,
			commitView,
			sessionId,
			peerScopedNow,
			streamDeclaredNow,
			condensedQueryArgs,
			getSessionSignal,
			historyReadAuthority,
			noteMergedProjection,
		],
	);
	const loadOlderDetailed = useCallback(
		() => loadOlderForView(),
		[loadOlderForView],
	);
	const loadOlder = useCallback(
		async (): Promise<boolean> =>
			(await loadOlderDetailed()).kind === "applied",
		[loadOlderDetailed],
	);

	const openingAttempts = useRef<{
		key: string;
		cursors: Set<string>;
	} | null>(null);
	useEffect(() => {
		const { hiddenAgentContextPage, oldestId, hasMore, records } =
			view.transcript;
		if (
			!enabled ||
			!isSession ||
			!sessionId ||
			!view.hydrated ||
			view.stale ||
			view.status !== "live" ||
			view.historyReadPending ||
			view.loadingOlder ||
			view.olderFailed ||
			!hiddenAgentContextPage ||
			records.length !== 0 ||
			!hasMore ||
			!oldestId ||
			viewRef.current.transcript !== view.transcript
		)
			return;
		// An older Core may have filled the authoritative opening with hidden
		// agent context. The empty pane has no scroll geometry or older-history slot;
		// use the normal single flight until a row paints or the raw cursor stops
		// progressing. Never buy the same cursor twice, even on a cycling reply.
		const { key } = historyReadAuthority();
		if (openingAttempts.current?.key !== key)
			openingAttempts.current = { key, cursors: new Set() };
		const { cursors } = openingAttempts.current;
		if (cursors.has(oldestId)) return;
		cursors.add(oldestId);
		void loadOlderForView(true);
	}, [
		enabled,
		isSession,
		sessionId,
		loadOlderForView,
		historyReadAuthority,
		view.hydrated,
		view.stale,
		view.status,
		view.historyReadPending,
		view.loadingOlder,
		view.olderFailed,
		view.transcript,
	]);

	const refreshingTailRef = useRef<ReturnType<
		typeof historyReadAuthority
	> | null>(null);
	/*
	 * The bounded re-read the direct `/compact` path schedules; the handle's own
	 * note carries the finding it closes. One page, no cursor — the tail, where a
	 * pass's outcome lands — applied through the same `applyHistoryPage` the
	 * stream's reconciliation uses.
	 *
	 * The in-flight guard is `loadOlder`'s, for the same reason: two overlapping
	 * schedules would apply the same page twice, and a page resolving after the
	 * reader moved on describes a transcript that is no longer on screen.
	 */
	const refreshTail = useCallback(
		async (since: number, epoch: number): Promise<boolean> => {
			if (
				!sessionId ||
				sessionRef.current !== sessionId ||
				viewRef.current.transcript.viewEpoch !== epoch ||
				refreshingTailRef.current?.isCurrent()
			)
				return false;
			const requested = sessionId;
			const authority = historyReadAuthority();
			refreshingTailRef.current = authority;
			const sourceRevision = currentOrderRevision(viewRef.current.transcript);
			/*
			 * The receipt when this refresh was dispatched: a row a NEWER live frame
			 * wrote must not be rewritten by this answer (`pageRowIsOlderThanLiveRow`).
			 * Copied, because `receiptRef` moves with every accepted frame.
			 */
			const receiptNow = receiptRef.current;
			const tailWitness: DesktopStreamCursor | null = receiptNow
				? { epoch: receiptNow.epoch, seq: receiptNow.seq }
				: null;
			try {
				const condensedArgs = condensedQueryArgs();
				const projected = openFrameRef.current;
				const page = await readSession<DesktopHistoryPage>(
					{
						op: "sessions.history",
						inlineUi: true,
						inlineUiProviderLogin: inlineUiProviderLoginRef.current,
						sessionId: requested,
						limit: condensedArgs.condensed ? 12 : 100,
						openFrame: projected,
						...condensedArgs,
						...(journalOrderRef.current
							? {
									journalOrder: true,
									orderIds: journalLookupIds(viewRef.current.transcript).slice(
										0,
										512,
									),
									// Peer-scoped like the stream's own declaration; see `peerScopedNow`.
									...(peerScopedNow() ? { peerJournalSource: true } : {}),
								}
							: {}),
					},
					{ signal: getSessionSignal() },
				);
				if (
					sessionRef.current !== requested ||
					!authority.isCurrent() ||
					currentOrderRevision(viewRef.current.transcript) !== sourceRevision
				)
					return false;
				admitPageDiffBindings(
					page,
					requested,
					projected || Boolean(condensedArgs.condensed),
				);
				if (
					!page.cursor_missing &&
					!page.reconcile &&
					(page.entries.length || page.collapsed_segments?.length)
				) {
					noteMergedProjection(
						deliveredHistoryProjection(
							page,
							requestedHistoryProjection({
								...condensedArgs,
								openFrame: projected,
							}),
						),
					);
				}
				commitView((current) =>
					currentOrderRevision(current.transcript) !== sourceRevision
						? current
						: {
								...current,
								/*
								 * `keepPaging`: this is a TAIL read, so its `has_more` describes the
								 * session rather than this reader's position — letting it through put
								 * "load earlier" back on a fully-loaded transcript and resumed the
								 * mentioned-files scan's paging (R3-5).
								 */
								transcript: applyHistoryPage(current.transcript, page, {
									expandingSpans: spanInflightRef.current,
									keepPaging: true,
									peerSource: streamDeclaredNow(),
									// The receipt when this refresh was dispatched; see
									// `pageRowIsOlderThanLiveRow`.
									readWitness: tailWitness,
								}),
							},
				);
				forgetReplayBorn(replayBornIds.current, page.entries);
				markPageBorn(
					pageBornIds.current,
					page.entries,
					page.collapsed_segments,
				);
				/*
				 * Scoped to THIS pass: an outcome written at or after the receipt that
				 * scheduled the read. An older pass's row — any session's whose last 100
				 * entries contain one — reports `false`, which is what keeps the second
				 * scheduled read a real backstop.
				 */
				return tailCarriesOutcome(page.entries, since);
			} catch {
				// The rows already painted are still correct; the next scheduled read is
				// the retry, and there is no view state to unwind.
				return false;
			} finally {
				if (refreshingTailRef.current === authority)
					refreshingTailRef.current = null;
			}
		},
		[
			readSession,
			commitView,
			sessionId,
			peerScopedNow,
			streamDeclaredNow,
			condensedQueryArgs,
			getSessionSignal,
			historyReadAuthority,
			noteMergedProjection,
		],
	);

	// Registered for as long as this pane is on screen, so the store's echo
	// reaches the transcript the user is looking at. Registration is keyed by
	// the PANE'S OWN IDENTITY rather than by session: a fresh draft has no
	// session id yet, and the row its press paints is addressed by the draft key
	// - while two panels for one session would be the same conversation, and the
	// last mounted one is the one being looked at.
	useEffect(() => {
		if (!identity) return;
		const apply = (mutate: (state: TranscriptState) => TranscriptState) => {
			commitView((current) => {
				const transcript = mutate(current.transcript);
				return transcript === current.transcript
					? current
					: { ...current, transcript };
			});
		};
		/*
		 * The same function the delivery test drives, so the registration and
		 * drain the app performs are the ones under test. Draining here is what
		 * makes the New-chat path work: a paint fired while no transcript was
		 * mounted is retained, and this is the first moment a transcript can
		 * receive it. At the press itself the DRAFT pane's own registration is the
		 * target - one identity earlier than the session - so the row paints
		 * synchronously with the press and the composer clears with it.
		 */
		return __registerEchoTarget(identity, apply);
	}, [commitView, identity]);

	/*
	 * THE OWNER'S ROW ENDS THE CLAIM. When a non-local user record for a
	 * retained id is in the transcript, the message is on the owner's side and
	 * the optimistic entry has nothing left to say - `resolveObservedPendingSends`
	 * drops it, so the pane's collapse, the band and the wait-line latch all stop
	 * reading a claim whose row is now durable. Walks the ENTRIES (at most four),
	 * not the records, on each committed transcript change.
	 */
	useEffect(() => {
		if (!identity) return;
		resolveObservedPendingSends(identity, view.transcript);
	}, [identity, view.transcript]);

	const clearView = useCallback(() => {
		if (sessionId) invalidatePaint(sessionId);
		retireHistoryWorkRef.current?.();
		commitView((current) => ({
			...current,
			transcript: clearTranscript(current.transcript),
			syncingLatest: false,
			stale: false,
			historyReadPending: false,
			loadingOlder: false,
			paintScroll: null,
			paintComplete: null,
			cachedOpenFrame: null,
			cachedHasMore: false,
			cachedFrontend: null,
			// The failure described rows the reader has just cleared.
			olderFailed: false,
			/*
			 * The held copy goes with it, and costs nothing visible: `/clear` is
			 * VIEW-only, so `frontend` is still painted and the readings still come
			 * from it. What this buys is the invariant - `heldFrontend` is only ever
			 * the fallback for a pane that was painting an authoritative frontend a
			 * moment ago, and a cleared view is the one state that deliberately has
			 * nothing behind it. If a gap follows, the hold is re-taken from the
			 * still-live `frontend` by the gap arm itself.
			 */
			heldFrontend: null,
		}));
	}, [commitView, invalidatePaint, sessionId]);

	const retry = useCallback(() => {
		retryRef.current?.();
	}, []);

	const reloadFromHistory = useCallback(() => {
		reloadRef.current?.();
	}, []);

	const rehydrate = useCallback(() => {
		hydrateRef.current?.();
	}, []);

	const addNote = useCallback(
		(text: string, level: "info" | "warning" | "error" = "info") => {
			commitView((current) => ({
				...current,
				transcript: appendLocalNote(current.transcript, text, level),
			}));
		},
		[commitView],
	);

	const paintPendingModel = useCallback(
		(model: CanonicalModel) => {
			commitView((current) => ({ ...current, pendingModel: model }));
		},
		[commitView],
	);

	const clearPendingModel = useCallback(() => {
		commitView((current) =>
			current.pendingModel === null
				? current
				: { ...current, pendingModel: null },
		);
	}, [commitView]);

	/*
	 * Reconcile the paint against the authoritative frames.
	 *
	 * An effect over the published frontend rather than a clause inside the frame
	 * reducer: the reducer is a pure fold of the stream with one job, and this is a
	 * comparison of two fields with two different lifetimes. It compares when
	 * there is something new to compare — a new owner snapshot, or a paint the
	 * user just made — and clears only when the owner's own spec names the painted
	 * model: a frame that merely arrives is not evidence the switch landed.
	 *
	 * The dependency array is what the comment above used to claim without having
	 * it: the effect ran after EVERY render with no array at all, which is extra
	 * comparisons rather than a bug, but left the file describing a trigger it did
	 * not have (reviewer round 1, minor 3). `view.frontend` and `view.pendingModel`
	 * are both read here and are the only two things that can change the answer, so
	 * the array is exact — and with it in place the `useExhaustiveDependencies`
	 * suppression that used to sit here had nothing left to suppress (`biome`
	 * reported it as `suppressions/unused`), so it is gone rather than kept as
	 * decoration.
	 */
	useEffect(() => {
		const pending = view.pendingModel;
		if (!pending) return;
		const painted = modelSelector(pending);
		if (!painted) return;
		const frontend = view.frontend;
		if (frontendNamesModel(frontend, painted)) {
			commitView((current) => ({ ...current, pendingModel: null }));
		}
	}, [commitView, view.frontend, view.pendingModel]);

	// The bounded backstop for a confirmation that never arrives; see the constant.
	useEffect(() => {
		if (!view.pendingModel) return;
		const timer = window.setTimeout(
			() => commitView((current) => ({ ...current, pendingModel: null })),
			PENDING_MODEL_TIMEOUT_MS,
		);
		return () => window.clearTimeout(timer);
	}, [commitView, view.pendingModel]);

	/*
	 * Lazy expand for one collapsed segment span (`sessions.historySpan`).
	 * Single-flight per visit, exact span and continuation so rapid double
	 * clicks or concurrent jump+click coalesce onto one request, and fenced on
	 * both session epoch and `/clear` viewEpoch so a slow response never splices
	 * into another conversation or a cleared pane. `onBeforeCommit` runs right
	 * before `commitView` splices the hydrated rows so the transcript can
	 * re-capture the bar's `getBoundingClientRect().top` and lock the scroll
	 * anchor within <= 1 px across the async splice.
	 */
	const expandSpan = useCallback(
		(
			spanStartId: string,
			spanEndId: string,
			afterId?: string,
			onBeforeCommit?: () => void,
		): Promise<DesktopHistorySpanPage | null> => {
			if (!sessionId || !spanStartId || !spanEndId) {
				return Promise.resolve(null);
			}
			const requested = sessionId;
			const epoch = epochRef.current.epoch;
			const viewEpochAtDispatch = viewRef.current.transcript.viewEpoch;
			const key = collapsedSegmentId(spanStartId);
			const holdsSpan = (state: TranscriptState) => {
				const row = state.records[state.index.get(key) ?? -1];
				return (
					row?.kind === "collapsed_segment" &&
					row.spanStartId === spanStartId &&
					row.spanEndId === spanEndId &&
					row.continuationAfterId === afterId
				);
			};
			if (!holdsSpan(viewRef.current.transcript)) return Promise.resolve(null);
			const existing = spanInflightRef.current.get(spanStartId);
			if (existing?.spanEndId === spanEndId && existing.afterId === afterId) {
				if (onBeforeCommit) existing.beforeCommit.add(onBeforeCommit);
				return existing.promise;
			}
			const beforeCommit = new Set<() => void>();
			if (onBeforeCommit) beforeCommit.add(onBeforeCommit);
			const inflight: SpanFlight = {
				spanEndId,
				afterId,
				promise: Promise.resolve(null),
				beforeCommit,
			};
			// Register before dispatch so even a synchronous failure unwinds it.
			spanInflightRef.current.set(spanStartId, inflight);
			const ownsSpan = (state: TranscriptState) =>
				spanInflightRef.current.get(spanStartId) === inflight &&
				epochRef.current.epoch === epoch &&
				sessionRef.current === requested &&
				state.viewEpoch === viewEpochAtDispatch &&
				holdsSpan(state);
			const task = (async (): Promise<DesktopHistorySpanPage | null> => {
				try {
					const page = await readSession<DesktopHistorySpanPage>(
						{
							op: "sessions.historySpan",
							sessionId: requested,
							fromId: spanStartId,
							toId: spanEndId,
							...(afterId ? { afterId } : {}),
							inlineUi: inlineUiRef.current,
							inlineUiProviderLogin: inlineUiProviderLoginRef.current,
							journalOrder: journalOrderRef.current,
						},
						{ signal: getSessionSignal() },
					);
					if (!ownsSpan(viewRef.current.transcript)) return null;
					admitProjectedDiffBindings(page.entries ?? [], requested);
					for (const notify of beforeCommit) notify();
					commitView((current) => {
						if (!ownsSpan(current.transcript)) return current;
						const transcript = applyHistorySpan(
							current.transcript,
							spanStartId,
							page,
						);
						return transcript === current.transcript
							? current
							: { ...current, transcript };
					});
					forgetReplayBorn(replayBornIds.current, page.entries);
					markPageBorn(pageBornIds.current, page.entries);
					return page;
				} finally {
					if (spanInflightRef.current.get(spanStartId) === inflight) {
						spanInflightRef.current.delete(spanStartId);
					}
				}
			})();
			inflight.promise = task;
			return task;
		},
		[readSession, commitView, sessionId, getSessionSignal],
	);

	const loadAround = useCallback(
		async (aroundId: string): Promise<boolean> => {
			if (
				!sessionId ||
				!aroundId ||
				!condensedNow() ||
				!SAFE_AROUND_ID_RE.test(aroundId)
			) {
				return false;
			}
			const requested = sessionId;
			const epoch = epochRef.current.epoch;
			const viewEpochAtDispatch = viewRef.current.transcript.viewEpoch;
			try {
				const page = await readSession<DesktopHistoryPage>(
					{
						op: "sessions.history",
						inlineUi: inlineUiRef.current,
						inlineUiProviderLogin: inlineUiProviderLoginRef.current,
						sessionId: requested,
						aroundId,
						limit: 12,
						openFrame: openFrameRef.current,
						condensed: true,
						displayMode: displayModeRef.current,
						...(hideCrossSessionRef.current ? { hideCrossSession: true } : {}),
						...(journalOrderRef.current
							? {
									journalOrder: true,
									orderIds: journalLookupIds(viewRef.current.transcript).slice(
										0,
										512,
									),
								}
							: {}),
					},
					{ signal: getSessionSignal() },
				);
				if (
					epochRef.current.epoch !== epoch ||
					sessionRef.current !== requested ||
					viewRef.current.transcript.viewEpoch !== viewEpochAtDispatch
				) {
					return false;
				}
				if (
					page.entries.length === 0 &&
					(page.collapsed_segments?.length ?? 0) === 0
				) {
					return false;
				}
				admitPageDiffBindings(page, requested, true);
				commitView((current) => {
					if (current.transcript.viewEpoch !== viewEpochAtDispatch) {
						return current;
					}
					const transcript = applyHistoryPage(current.transcript, page, {
						expandingSpans: spanInflightRef.current,
						keepPaging: true,
						peerSource: streamDeclaredNow(),
					});
					return transcript === current.transcript
						? current
						: { ...current, transcript };
				});
				forgetReplayBorn(replayBornIds.current, page.entries);
				markPageBorn(
					pageBornIds.current,
					page.entries,
					page.collapsed_segments,
				);
				return true;
			} catch {
				return false;
			}
		},
		[
			readSession,
			commitView,
			condensedNow,
			sessionId,
			streamDeclaredNow,
			getSessionSignal,
		],
	);

	/*
	 * A HELD SEND IS SETTLED BY ASKING THE OWNER ABOUT ITS OWN ID (operator
	 * report, 2026-11-30, session `727c04e9a051`): a message sent while the
	 * owner was busy is spooled and recorded minutes later, under rows this
	 * pane already holds, and no read the pane otherwise makes is guaranteed to
	 * carry that row — so the echo stayed tail-pinned, below a later message,
	 * with its press-time label (`unsettledEchoIds` has the whole account). The
	 * owner's record for the request id is the only authority for the row's
	 * slot and instant: one page anchored on the id (`aroundId`) carries it, and
	 * `applyHistoryPage` ends the hold by carriage, exactly as a tail read that
	 * happened to reach it would.
	 *
	 * WHEN: once per RUN ending (`agent_end`, not each `turn_end`) or after
	 * an idle snapshot. A busy page can also expose a held echo older than
	 * its bounded window, and a verified resume has no snapshot to heal an
	 * acknowledged cached echo. Each such open-time probe buys at most one
	 * extra read per eligible id per pane, after the incoming page or replay
	 * had its chance to carry the id. A miss moves nothing and does not spend
	 * a queued send's run-ending retry budget. With no echo debt, no read.
	 *
	 * Not for a peer's conversation: the owner cannot anchor a peer's window
	 * (the backend answers an empty page by design), so the read would be paid
	 * for an answer known in advance.
	 */
	/*
	 * The settle's bookkeeping, scoped to ONE conversation (agent review round
	 * 1, R2): `token` moves on every session change, so a pass still reading
	 * for the conversation left behind can neither clear the new one's
	 * single-flight nor spend or latch its owed rerun.
	 * - `running`: single-flight; one pass reads at a time.
	 * - `again`: coalesces an owed rerun while a read is out. A run ending or
	 *   idle snapshot (`true`) supersedes an open-time probe; a probe never
	 *   broadens to a full pass just because it waited.
	 * - `passes` bounds normal retries; `probed` deduplicates early reads
	 *   across repeated busy reconnects without consuming those retries.
	 */
	const settleStateRef = useRef({
		token: 0,
		running: false,
		again: undefined as true | EchoProbe | undefined,
		passes: new Map<string, number>(),
		probed: new Set<string>(),
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: the session change IS the trigger.
	useEffect(() => {
		const settle = settleStateRef.current;
		settle.token += 1;
		settle.running = false;
		settle.again = undefined;
		settle.passes.clear();
		settle.probed.clear();
	}, [sessionId]);
	const settleHeldEchoes = useCallback(
		async (probe?: EchoProbe) => {
			if (probe && !probe.isCurrent()) return;
			const settle = settleStateRef.current;
			if (settle.running) {
				if (!probe) settle.again = true;
				else if (settle.again !== true) {
					const previous = settle.again?.isCurrent() ? settle.again : undefined;
					settle.again = {
						...mergeEchoProbeSources(previous, probe),
						isCurrent: probe.isCurrent,
					};
				}
				return;
			}
			// The ref, not the render's `sessionId`: a rerun owed from an earlier
			// pass must ask about the conversation on screen, never a stale one.
			const requested = sessionRef.current;
			if (!requested) return;
			const ids = unsettledEchoIds(viewRef.current.transcript);
			if (ids.length === 0) return;
			const store = useCanonicalSessionsStore.getState();
			if (remoteOwnedId(store.sessions, store.placementFacts, requested))
				return;
			// Known failures have no owner row. The pass only owns IDs that existed
			// when it started, not a new send painted during an older read.
			const undelivered = new Set(
				Object.values(store.drafts).flatMap((draft) =>
					draft.undelivered ? [draft.undelivered.recordId] : [],
				),
			);
			const echoAt = (id: string) => {
				const { transcript } = viewRef.current;
				const record = transcript.records[transcript.index.get(id) ?? -1];
				return !transcript.journalMode &&
					record?.kind === "user" &&
					!isDurableOwnerRow(record)
					? record
					: undefined;
			};
			const token = settle.token;
			const epoch = epochRef.current.epoch;
			const viewEpochAtDispatch = viewRef.current.transcript.viewEpoch;
			const signal = getSessionSignal();
			const stale = () =>
				signal.aborted ||
				settle.token !== token ||
				epochRef.current.epoch !== epoch ||
				sessionRef.current !== requested ||
				viewRef.current.transcript.viewEpoch !== viewEpochAtDispatch;
			settle.running = true;
			try {
				for (const aroundId of ids) {
					if (probe && !probe.isCurrent()) return;
					const echo = echoAt(aroundId);
					// An earlier anchor read can already have settled this ID.
					if (
						!echo ||
						!SAFE_AROUND_ID_RE.test(aroundId) ||
						undelivered.has(aroundId)
					)
						continue;
					if (probe) {
						if (
							settle.probed.has(aroundId) ||
							!(
								echo.ts < (probe.beforeMs ?? 0) ||
								(echo.local !== true && probe.resumed?.has(aroundId))
							)
						)
							continue;
						settle.probed.add(aroundId);
					} else {
						const passes = settle.passes.get(aroundId) ?? 0;
						if (passes >= SETTLE_ECHO_MAX_PASSES) continue;
						settle.passes.set(aroundId, passes + 1);
					}
					const readWitness = receiptRef.current;
					let page: DesktopHistoryPage | undefined;
					try {
						page = await readSession<DesktopHistoryPage>(
							{
								op: "sessions.history",
								inlineUi: inlineUiRef.current,
								inlineUiProviderLogin: inlineUiProviderLoginRef.current,
								sessionId: requested,
								aroundId,
								limit: 12,
								openFrame: openFrameRef.current,
								...condensedQueryArgs(),
								...(journalOrderRef.current
									? {
											journalOrder: true,
											orderIds: journalLookupIds(
												viewRef.current.transcript,
											).slice(0, 512),
										}
									: {}),
							},
							{ signal },
						);
					} catch {
						// A failed read concludes nothing: the hold stands, and the next
						// run ending asks again.
						if (stale()) return;
						continue;
					}
					if (stale()) return;
					// Only the owner's user message under this ID answers for the send.
					// A cursor miss, missing result or same-ID non-user row proves
					// nothing; do not fold any of that response into the transcript.
					if (
						!echoAt(aroundId) ||
						page?.cursor_missing ||
						!page?.entries?.some(
							(entry) =>
								entry.id === aroundId &&
								entry.type === "message" &&
								entry.payload?.role === "user",
						)
					)
						continue;
					const carried = page;
					admitPageDiffBindings(
						carried,
						requested,
						openFrameRef.current || condensedNow(),
					);
					commitView((current) => {
						if (current.transcript.viewEpoch !== viewEpochAtDispatch)
							return current;
						const transcript = applyHistoryPage(current.transcript, carried, {
							expandingSpans: spanInflightRef.current,
							keepPaging: true,
							peerSource: streamDeclaredNow(),
							readWitness,
						});
						return transcript === current.transcript
							? current
							: { ...current, transcript };
					});
					forgetReplayBorn(replayBornIds.current, carried.entries);
					markPageBorn(
						pageBornIds.current,
						carried.entries,
						carried.collapsed_segments,
					);
				}
			} finally {
				/*
				 * IN `finally`, so every exit — a stale return included — releases
				 * the single-flight and pays the owed rerun (review round 1, R2). A
				 * pass whose conversation was left behind touches nothing: the session
				 * change already reset this state for the new one.
				 */
				if (settle.token === token) {
					settle.running = false;
					const again = settle.again;
					settle.again = undefined;
					if (again && !signal.aborted)
						void settleHeldEchoesRef.current(
							again === true ? undefined : again,
						);
				}
			}
		},
		[
			readSession,
			commitView,
			condensedNow,
			condensedQueryArgs,
			streamDeclaredNow,
			getSessionSignal,
		],
	);
	settleHeldEchoesRef.current = settleHeldEchoes;
	useEffect(() => {
		// Zero is a fresh mount or a switched conversation: no run has ended
		// under this view yet; its snapshot asks instead (the flush loop).
		if (view.runsEnded === 0) return;
		void settleHeldEchoes();
	}, [view.runsEnded, settleHeldEchoes]);

	/*
	 * MODE & CROSS-SESSION RELOAD:
	 * - `by-response -> by-turn` is always 0 ms local re-collapse; the reverse
	 *   needs one fast condensed reload ONLY when an unhydrated
	 *   `collapsed_segment` hides mid-turn narration (`hasNarrationRows === true`).
	 * - Toggling `hideCrossSession` in condensed mode reloads so server-omitted
	 *   `peer`/`send` entries, `all_cross_session` segments, and cross-session
	 *   counts match the new setting cleanly.
	 * Window-bounded `replaceCollapsed: true` replaces unhydrated bars inside
	 * the reloaded tail while preserving hydrated spans and older loaded turns.
	 */
	const previousCondensedViewRef = useRef<{
		sessionId: string | undefined;
		mode: DesktopDisplayMode;
		hideCrossSession: boolean;
	}>({ sessionId, mode: displayMode, hideCrossSession });
	const modeReloadSeqRef = useRef(0);
	useEffect(() => {
		const prev = previousCondensedViewRef.current;
		previousCondensedViewRef.current = {
			sessionId,
			mode: displayMode,
			hideCrossSession,
		};
		if (!sessionId || !enabled || prev.sessionId !== sessionId) return;
		if (!condensedNow()) return;
		const narrationNeedsReload = needsNarrationModeReload(
			viewRef.current.transcript.records,
			prev.mode,
			displayMode,
		);
		const crossSessionToggled = prev.hideCrossSession !== hideCrossSession;
		if (!narrationNeedsReload && !crossSessionToggled) {
			return;
		}
		const requested = sessionId;
		const authority = historyReadAuthority();
		const seq = ++modeReloadSeqRef.current;
		const targetDisplayMode = displayMode;
		const targetHideCrossSession = hideCrossSession;
		const loadedRuns = Math.max(
			12,
			Math.min(
				50,
				viewRef.current.transcript.records.filter(
					(record) => record.kind === "user",
				).length + 4,
			),
		);
		void readSession<DesktopHistoryPage>(
			{
				op: "sessions.history",
				inlineUi: inlineUiRef.current,
				inlineUiProviderLogin: inlineUiProviderLoginRef.current,
				sessionId: requested,
				limit: loadedRuns,
				openFrame: openFrameRef.current,
				condensed: true,
				displayMode: targetDisplayMode,
				...(targetHideCrossSession ? { hideCrossSession: true } : {}),
				...(journalOrderRef.current
					? {
							journalOrder: true,
							orderIds: journalLookupIds(viewRef.current.transcript).slice(
								0,
								512,
							),
						}
					: {}),
			},
			{ signal: getSessionSignal() },
		)
			.then((page) => {
				if (
					modeReloadSeqRef.current !== seq ||
					!authority.isCurrent() ||
					sessionRef.current !== requested ||
					displayModeRef.current !== targetDisplayMode ||
					hideCrossSessionRef.current !== targetHideCrossSession
				) {
					return;
				}
				admitPageDiffBindings(page, requested, true);
				if (page.entries.length || page.collapsed_segments?.length) {
					// This is a windowed merge; hydrated/older rows still carry the
					// prior shape. Don't bless the whole paint as the new mode.
					noteMergedProjection(
						deliveredHistoryProjection(page, currentProjection()),
					);
				}
				commitView((current) => {
					const transcript = applyHistoryPage(current.transcript, page, {
						expandingSpans: spanInflightRef.current,
						keepPaging: true,
						replaceCollapsed: true,
						peerSource: streamDeclaredNow(),
					});
					return transcript === current.transcript
						? current
						: { ...current, transcript };
				});
				forgetReplayBorn(replayBornIds.current, page.entries);
				markPageBorn(
					pageBornIds.current,
					page.entries,
					page.collapsed_segments,
				);
			})
			.catch(() => {
				// Best-effort refresh: existing condensed bars remain interactive and
				// expandable on demand even if the reload fails.
			});
	}, [
		readSession,
		commitView,
		condensedNow,
		currentProjection,
		displayMode,
		enabled,
		getSessionSignal,
		hideCrossSession,
		historyReadAuthority,
		noteMergedProjection,
		sessionId,
		streamDeclaredNow,
	]);

	const paintedTranscript = useMemo(
		() => transcriptForPaint(view.transcript),
		[view.transcript],
	);
	return useMemo(
		() => ({
			...view,
			// A retarget can replace the stream without remounting the pane. Never
			// spend the new warm latch or watch lease on the previous stream's open.
			subscriptionId:
				enabled && view.subscriptionSessionId === sessionId
					? view.subscriptionId
					: null,
			transcript: paintedTranscript,
			syncingLatest:
				enabled &&
				Boolean(sessionId) &&
				isSession &&
				paintedTranscript.records.length > 0 &&
				!paintedTranscript.openingSendId &&
				view.status !== "unavailable" &&
				(view.stale ||
					view.status === "reconnecting" ||
					view.attaching ||
					view.syncingLatest === true),
			frontend: turnReadingsForPaint(
				view.frontend,
				view.transcript.turnAuthority ?? {},
			),
			heldFrontend: turnReadingsForPaint(
				view.heldFrontend,
				view.transcript.turnAuthority ?? {},
			),
			/*
			 * Composed here rather than at the consumer, and not stored in the view
			 * state: it is derived from the hook's own arguments, which the state
			 * does not observe, so a stored copy would go stale the moment the panel
			 * changed session. See `CanonicalSessionHandle.awaitingHydration` for why
			 * the composer needs it and why `hydrated` is left alone.
			 */
			awaitingHydration:
				enabled && Boolean(sessionId) && isSession && !view.hydrated,
			getReceipt,
			loadOlder,
			loadOlderDetailed,
			expandSpan,
			loadAround,
			refreshTail,
			clearView,
			addNote,
			paintPendingModel,
			clearPendingModel,
			retry,
			rehydrate,
			reloadFromHistory,
		}),
		[
			view,
			paintedTranscript,
			enabled,
			sessionId,
			isSession,
			getReceipt,
			loadOlder,
			loadOlderDetailed,
			expandSpan,
			loadAround,
			refreshTail,
			clearView,
			addNote,
			paintPendingModel,
			clearPendingModel,
			retry,
			rehydrate,
			reloadFromHistory,
		],
	);
}
