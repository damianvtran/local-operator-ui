/**
 * The per-session paint cache: the rows a conversation was last seen with, so a
 * notification click can paint it instead of showing a skeleton.
 *
 * WHY IT EXISTS. The click's target is "the user can read the transcript", and
 * the transcript otherwise arrives from the backend's snapshot — a subscribe, a
 * bridge acquire, a cold attach and a 100-row history page, 0.5-1.5 s on this
 * machine. The rows are already in this window's memory for any conversation
 * the user has looked at, so the fast path paints those first and lets the
 * authoritative snapshot reconcile them underneath.
 *
 * IT CANNOT EXIST FOR A RECREATED WINDOW, and saying so is part of the design
 * rather than a limitation to work around: closing the last window destroys the
 * renderer, and this cache lives in the renderer. A click that recreates a
 * window always takes the skeleton branch. That is what makes the two click
 * cases two different latency claims instead of one averaged one.
 *
 * WHAT IS NOT CACHED, each for a reason that is about correctness rather than
 * size:
 *
 * - **In-flight rows** (`dropLiveRecords`): a streaming assistant row or a
 *   running tool row painted from a cache is a line that will never advance,
 *   because the deltas that would advance it were consumed by the previous
 *   mount. The stale indicator is what stops a cached paint from reading as live
 *   state, but an indicator cannot make a half-written row honest.
 * - **`argsByCall`**: the session-scale call-id -> arguments map exists to label
 *   live rows whose arguments have not landed yet, and it is rebuilt by the
 *   reconcile page. Retained rows carry their own `args` on the tool record, so
 *   dropping the map costs the stale paint nothing it can display and keeps one
 *   session's call history from dominating the byte budget.
 * - **The title and the attention state**: both belong to something other than
 *   the rows. The title is the catalogue row's, which the store already holds
 *   (the same row the sidebar marks unread), so a cached copy could only ever
 *   disagree with it. The attention state rides on `frontend`, and `frontend`
 *   is null until the owner's snapshot precisely so that
 *   `useCompletionView`'s read receipt cannot act on a state nobody published —
 *   restoring a cached `attention` would mean restoring a fabricated epoch and
 *   sequence beside it. The rows are the only thing this cache can honestly
 *   restore, and they are the only thing the click's latency claim is about.
 * - **The scroll position**: until 2026-11-12 this list said "not cached" and
 *   the transcript scroller's bottom anchoring was enough, because a click path
 *   always arrives at the tail. A ROUTE SWITCH is not a click path: leaving
 *   `/chat` for `/team-bridge` unmounts the panel, so a reader who had scrolled
 *   up came back at the bottom (measured by QA: 0 of 12 scrolled returns kept
 *   their place). `scroll` below carries the place instead, as an anchor row
 *   rather than an offset, so rows inserted above it by the reconcile cannot
 *   move it (see `PaintedScroll`). A scrolled-up place is restored only for
 *   `CONVERSATION_SCROLL_TTL_MS` (5 minutes) after it was measured: after that
 *   the conversation may have materially progressed and opens at the tail
 *   (`readPaint` still returns the cached rows). Pinned-to-bottom is still the
 *   default and needs no row anchor. A local follow-up can also leave a minimum
 *   height below its prompt, independently of whether the reader is pinned.
 * - **The turn's liveness**: `busy` carries the one bit the rows cannot - that
 *   a turn was running when this window last showed them - so a return to a
 *   running session does not paint idle chrome over it for the length of the
 *   revalidate. It is a FLAG, never the in-flight rows themselves: those still
 *   never enter the cache (a cached streaming row can never advance), and the
 *   snapshot overrides the flag the moment it lands.
 *
 * THE BOUND IS BYTES, NOT SESSIONS. A row is not a unit of size: measured over
 * the transcripts on this machine, the largest is 256 MB across 19,930 entries
 * (12.8 KB per entry) and the heaviest per-row session averages 65 KB per
 * entry, so a 100-row page ranges from ~1.3 MB to ~6.5 MB. A "keep 8 sessions"
 * bound would therefore let one heavy conversation hold tens of megabytes while
 * a light one held kilobytes. Sizes below are measured in the same unit the
 * bound is asserted in (`TextEncoder` bytes of the retained rows).
 */

import {
	isEphemeralNestedToolRecord,
	isJournalOrdinal,
	isUnboundNestedToolRecord,
	outerToolCallId,
} from "@features/chat/canonical/journal-order";
import type { OpenFrameFacts } from "@features/chat/canonical/open-frame";
import { freezeRecordDeep } from "@features/chat/canonical/record-immutability";
import {
	type TranscriptRecord,
	type TranscriptState,
	dropLiveRecords,
} from "@features/chat/canonical/transcript-reducer";
import type {
	CanonicalFrontendState,
	DesktopDisplayMode,
	DesktopHistoryPage,
} from "../../../../shared/desktop-session-contract";
import { CONVERSATION_SCROLL_TTL_MS } from "../lib/conversation-scroll-ttl";

export { CONVERSATION_SCROLL_TTL_MS };

export type HistoryProjection =
	| "raw"
	| "open-frame"
	| `condensed:${DesktopDisplayMode}:${"hide" | "show"}`;

/** Only the negotiation bits that can change which history rows exist. */
export function requestedHistoryProjection(options: {
	openFrame?: boolean;
	condensed?: boolean;
	displayMode?: DesktopDisplayMode;
	hideCrossSession?: boolean;
}): HistoryProjection {
	if (options.condensed)
		return `condensed:${options.displayMode ?? "by-turn"}:${options.hideCrossSession ? "hide" : "show"}`; // i18n: ignore internal transcript projection cache key; never shown
	return options.openFrame ? "open-frame" : "raw";
}

/** A capability/request is not proof that the owner returned that shape. */
export function deliveredHistoryProjection(
	page: DesktopHistoryPage,
	requested: HistoryProjection,
): HistoryProjection | null {
	if (page.condensed === true && page.condensed_state !== "unsupported") {
		// The body certifies condensation; only the matching request names its mode/filter.
		return requested !== "raw" && requested !== "open-frame" ? requested : null;
	}
	return page.runs_state && page.runs_state !== "unsupported"
		? "open-frame"
		: "raw";
}

/**
 * Total bytes across every cached conversation.
 *
 * Sized for condensed tail rows (~12-20 warm conversations) while staying a
 * small fraction of the resident renderer footprint; a recreated window starts
 * empty.
 */
export const PAINT_CACHE_TOTAL_BYTES = 16 * 1024 * 1024;

/**
 * Bytes any ONE conversation may hold.
 *
 * Without it a heavy session's retained rows could consume the whole budget and
 * evict every other conversation, so the conversation the user is about to
 * click would be the one with no cached paint. Trimming keeps the NEWEST rows,
 * which are the ones at the bottom of the scroller and the ones a click lands
 * looking at.
 */
export const PAINT_CACHE_SESSION_BYTES = 2 * 1024 * 1024;

/**
 * Rows any one conversation may hold, as a second ceiling.
 *
 * Two independent ceilings because neither implies the other: the byte cap
 * bounds memory, and this bounds the work of rebuilding the id index on read
 * for a transcript of many tiny rows.
 */
export const PAINT_CACHE_MAX_ROWS = 200;

/**
 * The reader's place in the transcript when the pane last stopped showing it.
 *
 * IDENTITY AND OFFSET, NOT `scrollTop`. `scrollTop` is a position in a content
 * length that the reconcile changes: rows inserted above the viewport leave an
 * absolute offset pointing at different text. A row id plus its distance from
 * the scrollport's top survives that, because it names the text the reader was
 * looking at rather than a number the text happens to be at today.
 *
 * `pinned` is the ordinary case and the default: a reader at the tail is at
 * `scrollTop = 0` in this reversed scroller, and a return must keep them there
 * whatever arrives below.
 */
export type PaintedScroll = (
	| { pinned: true }
	| {
			pinned: false;
			id: string;
			offsetPx: number;
			/** The anchor's collapsed disclosure occupied space at the saved offset. */
			userTurnClamped?: true;
	  }
) & {
	/** The local follow-up that earned room, not its old pixel measurements.
	 * The owner's acknowledgement keeps the request id but drops `local`. */
	sentPrompt?: string;
};

/** The tail, as a value that can be compared without a fresh object per read. */
export const PINNED_SCROLL: PaintedScroll = { pinned: true };

export type PaintedConversation = {
	transcript: TranscriptState;
	projection: HistoryProjection | null;
	/** `Date.now()` at write, for eviction order and for a test to read. */
	savedAt: number;
	/** The reader's place; see `PaintedScroll`. */
	scroll: PaintedScroll;
	/**
	 * `Date.now()` when `scroll` itself was measured, NOT when this entry was
	 * written (`savedAt` is the paint write, which also drives busy/idle
	 * reconciliation). Carrying `scroll` forward on a later `writePaint` keeps
	 * its original `scrollSavedAt`, so re-saving rows cannot freshen an old
	 * scrolled-up place past `CONVERSATION_SCROLL_TTL_MS`.
	 */
	scrollSavedAt: number;
	/**
	 * Was a turn running the last time this paint was on screen?
	 *
	 * The one bit that separates "a finished conversation" from "a running one
	 * the reader looked away from", and the rows cannot carry it: the in-flight
	 * rows are dropped on write, so every cached transcript reads as settled.
	 * Consumed as a CLAIM about the recent past, not as state: the seeded mount
	 * says a turn was running, and the snapshot - the only authority - keeps or
	 * withdraws it in the same commit that replaces the rows.
	 */
	busy: boolean;
	/**
	 * UTF-8 bytes of the retained rows, as this cache measured them at write.
	 *
	 * Part of the READ contract because the open trace reports the size of the
	 * paint a click actually got (`paintBytes`), and re-measuring on the click path
	 * would encode the same rows a second time - in exactly the place this cache
	 * exists to keep cheap.
	 */
	bytes: number;
	/**
	 * Call ids whose label read the paint was still waiting on when it was stored.
	 *
	 * WHY THIS TRAVELS WITH THE ROWS. A cached tool row carries no arguments (the
	 * seed it came from holds `tool_execution_end` frames, which state none), so
	 * the row's object column falls back to the first line of the call's OUTPUT
	 * unless the paint says the command is still coming. That distinction cannot
	 * be recovered from the rows: a call whose read had finished and found nothing
	 * is a row whose stand-in is the terminal truth, and a call whose read was
	 * still outstanding is a row that is one answer away from its command. Cached
	 * without it, the first frame after a switch back paints result text where the
	 * command belongs and then repaints the row when the read lands - the jitter
	 * the hold exists to prevent, moved one mount later.
	 */
	owedLabels: ReadonlySet<string>;
	/**
	 * Call ids whose HOLD a refusal ended and whose mark was standing when stored.
	 *
	 * The sibling of `owedLabels`, for the same reason one mount later. A refused
	 * stand-down releases the row's hold and keeps its mark standing (round 4): the
	 * read path has refused, no read has named the call, and the call's OUTPUT is
	 * therefore not yet a fact - but neither is a command. The rows alone cannot say
	 * which of the two states a column is in, so a cache without this paints result
	 * text in the command column on a switch back's FIRST frame and then repaints the
	 * row when a later read lands: the jitter this branch exists for, one mount later
	 * on a route that has just refused to answer.
	 */
	markLabels: ReadonlySet<string>;
	/**
	 * Record ids a reconnect REPLAY put on the pane that no journal page had named
	 * when the paint was stored (`replayBornIds` in `use-canonical-session.ts`).
	 *
	 * WHY IT TRAVELS WITH THE ROWS (#876, review round 1's R1-1). A settled row a
	 * replay delivered is cached like any other, and the next mount seeds the pane
	 * from it. Without this set that mount counts the row as held - "the pane
	 * holds a journal row" - when it is only a row the discontinuity delivered, and
	 * a journal-tail page ending on it defers with no read over the rows between:
	 * the original hole, arriving through the cache. The rows still DISPLAY (the
	 * cached pane shows what it showed); only the claim that they are evidence of a
	 * held journal range is withheld.
	 *
	 * IN-MEMORY, LIKE THE CACHE: it dies with the renderer, so a restored id can
	 * only be stale within one window's lifetime, and the reader prunes it against
	 * the seeded index. A record written without the field restores as empty, which
	 * is the behaviour before this existed.
	 */
	replayBorn: ReadonlySet<string>;
	/**
	 * Whether these rows are the WHOLE conversation, as opposed to its newest
	 * suffix.
	 *
	 * WHY THE PANE NEEDS IT (P2 of the session-switch plan). The two ceilings
	 * below keep a suffix, and a heavy session's suffix is often shorter than the
	 * transcript pane. The column top-anchors a conversation that fits
	 * (`mb-auto`, canonical-transcript.tsx), which is right for a genuinely short
	 * conversation and wrong for a suffix: when the taller page lands, the column
	 * overflows, the auto margin resolves to zero, and every row bottom-packs -
	 * measured on a built renderer, the first visible row moved 200.6 px and the
	 * last 212.6 px in ONE frame, 26/26 and 16/16 runs at 500/700 KB tool results.
	 *
	 * TRUE ONLY WHEN NOTHING WAS DROPPED AND NO OLDER ROWS ARE OWED. "Owed" is
	 * read from what the pane knew at write, because this module never sees the
	 * backend: a page that said more rows exist (`hasMore`), no page at all (no
	 * `oldestId` - a live-only pane, or a mount this cache itself seeded, which
	 * clears the cursor), and a settings prune still waiting on its older native
	 * target (`profileHistoryPending`). A trim by either ceiling is a suffix by
	 * definition, so it is incomplete whatever the page said.
	 *
	 * A CLAIM ABOUT COVERAGE, NOT FRESHNESS: `stale` says these rows may be
	 * behind; this says they are not merely the tail of the conversation. The pane
	 * reads the two separately: a metadata-only snapshot can end `stale` without
	 * replacing the cached rows' coverage.
	 */
	complete: boolean;
	/**
	 * Display-only snapshot readings for Frame-1 chrome on revisits.
	 *
	 * Sanitized by `sanitizeCachedFrontend`: `attention`, `asks`, `asks_open`,
	 * and `asks_truncated` are omitted (so read receipts and ask-queue
	 * capability/counts can never act on cached state), and live/actionable
	 * fields (`live_events`, `pending_gate`, `streaming`, live activity clocks,
	 * `model_access`, `loop`, `goal_judge`, `queued_steering`, and `jobs`) are
	 * cleared so finished subagents/loops/banners never flash falsely while the
	 * live snapshot is in flight. Kept beside the rows rather than as
	 * `view.frontend` so live-epoch invariants stay untouched until the
	 * authoritative snapshot lands.
	 */
	cachedFrontend?: CanonicalFrontendState | null;
	/**
	 * Lightweight open-frame run facts (`runs` + `page`) so condensed
	 * `<TurnSummary>` bars paint exact counts and `partial` status on Frame 1.
	 */
	openFrame?: OpenFrameFacts | null;
	/**
	 * Display-only hint (`cachedOlderRowsExist`) that older rows exist above the
	 * cached window. When rows were trimmed, `transcript.hasMore` and
	 * `transcript.oldestId` are cleared while this hint stays `true`.
	 */
	hasMore?: boolean;
	/**
	 * Last SSE stream epoch observed for these durable rows, used to resume
	 * revisits with `?epoch=...&after_seq=...` when neither trimmed nor missing
	 * dropped in-flight rows.
	 */
	streamEpoch?: string;
	/** Last SSE sequence number paired with `streamEpoch`. */
	lastSeq?: number;
	/**
	 * True when this paint cache entry has an exact durable+event cursor AND a
	 * complete `cachedFrontend` (no trimmed rows, no dropped in-flight rows, no
	 * live/actionable fields stripped by `sanitizeCachedFrontend`), so the caller
	 * may opt into `delta_resume=1` and promote `cachedFrontend` directly on
	 * `open{gap: false, delta_resumed: true}` without waiting for a full snapshot.
	 */
	deltaResumeEligible?: boolean;
	/** Verified identity travels only with paint eligible for a zero-snapshot resume. */
	verifiedSessionId?: string;
	/** Whether the facade was `cold` when `cachedFrontend` was captured. */
	cachedCold?: boolean;
	/**
	 * Non-display idle capability and completion-receipt fields stripped from
	 * `cachedFrontend` by `sanitizeCachedFrontend`.
	 *
	 * Kept off `cachedFrontend` so Frame-1 display chrome never fires read
	 * receipts or capability checks on unverified cache data. Restored ONLY when
	 * `open{gap: false, delta_resumed: true}` promotes `cachedFrontend` to live
	 * `view.frontend` without a snapshot.
	 */
	deltaResumeBaseline?: DeltaResumeFrontendBaseline | null;
};

/**
 * Idle capability and completion-receipt fields preserved beside sanitized
 * `cachedFrontend` solely for `open{gap: false, delta_resumed: true}` promotion.
 */
export type DeltaResumeFrontendBaseline = Pick<
	CanonicalFrontendState,
	"asks" | "asks_open" | "asks_truncated" | "attention"
>;

/**
 * Copy own defined idle capability/receipt keys stripped by
 * `sanitizeCachedFrontend`, preserving exact key presence so older backends
 * that omit `asks` / `asks_open` never gain synthetic `undefined` properties.
 */
function extractDeltaResumeBaseline(
	frontend: CanonicalFrontendState,
): DeltaResumeFrontendBaseline | null {
	const baseline: DeltaResumeFrontendBaseline = {};
	let hasAny = false;
	if ("asks" in frontend && frontend.asks !== undefined) {
		baseline.asks = Array.isArray(frontend.asks)
			? [...frontend.asks]
			: frontend.asks;
		hasAny = true;
	}
	if ("asks_open" in frontend && frontend.asks_open !== undefined) {
		baseline.asks_open = frontend.asks_open;
		hasAny = true;
	}
	if ("asks_truncated" in frontend && frontend.asks_truncated !== undefined) {
		baseline.asks_truncated = frontend.asks_truncated;
		hasAny = true;
	}
	if ("attention" in frontend && frontend.attention !== undefined) {
		baseline.attention = frontend.attention
			? {
					...frontend.attention,
					...(Array.isArray(frontend.attention.revision)
						? {
								revision: [
									frontend.attention.revision[0],
									frontend.attention.revision[1],
								] as [number, number],
							}
						: {}),
				}
			: frontend.attention;
		hasAny = true;
	}
	return hasAny ? baseline : null;
}

/**
 * Whether `sanitizeCachedFrontend` removes live/actionable fields that a
 * zero-snapshot `delta_resume=1` open cannot reconstruct when zero new frames
 * were published while away.
 */
function frontendHasStrippedLiveState(
	frontend: CanonicalFrontendState,
): boolean {
	return (
		frontend.streaming === true ||
		frontend.pending_gate != null ||
		(frontend.pending_gates?.length ?? 0) > 0 ||
		(typeof frontend.pending_gates_total === "number" &&
			frontend.pending_gates_total > 0) ||
		frontend.pending_gates_truncated === true ||
		(frontend.live_events?.length ?? 0) > 0 ||
		(frontend.queued_steering?.length ?? 0) > 0 ||
		(frontend.jobs?.length ?? 0) > 0 ||
		frontend.loop != null ||
		frontend.goal_judge != null ||
		frontend.model_access != null ||
		frontend.activity_started_at != null ||
		(typeof frontend.activity_phase === "string" &&
			frontend.activity_phase.length > 0) ||
		frontend.activity_phase_started_at != null ||
		(frontend.asks?.length ?? 0) > 0 ||
		(typeof frontend.asks_open === "number" && frontend.asks_open > 0) ||
		frontend.asks_truncated === true ||
		frontend.attention?.unseen === true
	);
}

/**
 * Whether a paint-cache entry is safe to resume with `delta_resume=1` (both
 * cursor parts present, sanitized `cachedFrontend` present, and no trimmed or
 * dropped live/actionable state).
 */
export function canDeltaResumePaint(
	cached: PaintedConversation | null | undefined,
): boolean {
	return (
		cached != null &&
		cached.projection !== null &&
		cached.deltaResumeEligible === true &&
		cached.cachedFrontend != null &&
		typeof cached.streamEpoch === "string" &&
		cached.streamEpoch.length > 0 &&
		typeof cached.lastSeq === "number" &&
		Number.isInteger(cached.lastSeq) &&
		cached.lastSeq >= 0
	);
}

/**
 * Strip live/interactive/attention/actionable state from a frontend snapshot
 * before storing it in the in-memory paint cache for display-only revisit
 * chrome (round 4, M2a + D2a).
 *
 * - `attention`, `asks`, `asks_open`, and `asks_truncated` are omitted rather
 *   than nulled so presence-based capability checks and read receipts never
 *   read stale claims.
 * - `jobs` is cleared so a subagent or tool job that finished while the user
 *   was away cannot flash a false "1 subagent running" chip or spinner before
 *   the authoritative snapshot lands; the reserved activity slot holds layout
 *   height cleanly while the live snapshot is in flight.
 */
export function sanitizeCachedFrontend(
	frontend: CanonicalFrontendState | null | undefined,
): CanonicalFrontendState | null {
	if (!frontend) return null;
	const {
		attention: _attention,
		asks: _asks,
		asks_open: _asksOpen,
		asks_truncated: _asksTruncated,
		pending_gates: _pendingGates,
		pending_gates_total: _pendingGatesTotal,
		pending_gates_truncated: _pendingGatesTruncated,
		...rest
	} = frontend;
	return {
		...rest,
		live_events: [],
		pending_gate: null,
		streaming: false,
		activity_started_at: null,
		activity_phase: "",
		activity_phase_started_at: null,
		model_access: null,
		loop: null,
		goal_judge: null,
		queued_steering: [],
		jobs: [],
	};
}

type Entry = PaintedConversation;

const cache = new Map<string, Entry>();

/**
 * Places measured for a conversation whose paint has not been written yet.
 *
 * WHY THIS EXISTS (agent review C1 / QA Q1 on #1883). The transcript measures
 * its scroller in a LAYOUT cleanup and the session hook writes the paint in the
 * PASSIVE one that follows - so on a session's FIRST leave the position is
 * recorded before any entry exists. The old `writePaintScroll` was a no-op
 * without an entry, so `writePaint` found nothing to carry forward and stored
 * the tail: 4 of 4 first leaves from a scrolled-up conversation came back at the
 * bottom, while later leaves kept their place. A place is measured once per
 * leave and consumed by the write that follows it, so this holds at most one
 * small object per conversation and normally for a single commit. Each entry
 * keeps the measurement's own `savedAt` beside `scroll` so a `writePaint` that
 * lands later consumes the place's age rather than stamping it fresh.
 *
 * BOUNDED ANYWAY (PENDING_SCROLL_MAX). The one way an entry outlives its mount is
 * a conversation with no rows (the hook skips `writePaint` for those, and an
 * empty transcript has no place worth restoring), so a run of opened-and-left
 * empty conversations could otherwise leave one id behind each. Eviction is by
 * insertion order, the same rule the paint cache itself uses.
 */
const pendingScroll = new Map<
	string,
	{ scroll: PaintedScroll; savedAt: number }
>();

/**
 * How many unwritten places may stand at once.
 *
 * Not a measured threshold: it bounds a map whose entries are an id and a
 * number, in a renderer that only ever needs the one the next `writePaint` will
 * read. Thirty-two is comfortably above the handful a reader produces between
 * two paints (one per leave) and small enough that the leftover-empty-session
 * case stays a rounding error beside the 4 MiB row budget. Exported so the
 * bound's test names the constant rather than a copy of its value.
 */
export const PENDING_SCROLL_MAX = 32;

/**
 * Why the last paint for an id left no entry, for the open trace's
 * `paintReason`.
 *
 * THE CACHE FORGETS, THE DIAGNOSTIC REMEMBERS. Every path that ends with no
 * entry under an id - a write whose rows were all in flight or all trimmed away,
 * and eviction dropping the oldest - deletes the key, so a later `readPaint`
 * cannot tell "this window never painted it" from "it was trimmed to nothing"
 * or "it was evicted". Those are different answers about the same click: a cache
 * that keeps nothing and one that was never asked look identical in a hit rate.
 * So the reason is kept beside the cache, and nothing that decides what to paint
 * reads it.
 */
export type PaintMiss = "empty-after-trim" | "evicted";

/**
 * How many miss notes to keep.
 *
 * Bounded because a session id comes from the backend and would otherwise be
 * remembered for every conversation this window ever painted. 64 is several
 * screens of recent switches - the whole window in which a revisit can be told
 * apart from a first open - and an aged-out note reads as `no-entry`, which is
 * the honest answer once the note is gone.
 */
const PAINT_MISS_NOTES = 64;
const misses = new Map<string, PaintMiss>();

function noteMiss(sessionId: string, reason: PaintMiss): void {
	// Delete before set so the re-inserted key is the newest, as the cache does.
	misses.delete(sessionId);
	misses.set(sessionId, reason);
	while (misses.size > PAINT_MISS_NOTES) {
		const oldest = misses.keys().next().value;
		if (oldest === undefined) break;
		misses.delete(oldest);
	}
}

const utf8Encoder = new TextEncoder();
const recordByteCache = new WeakMap<TranscriptRecord, number>();
const FALLBACK_TO_STRINGIFY = -1;
const measureAncestors: object[] = [];

// Matches only code units whose `JSON.stringify` UTF-8 output differs from 1
// byte per UTF-16 code unit (control chars `< 0x20`, `"`, `\`, and non-ASCII).
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ECMA-262 QuoteJSONString control-escape range U+0000..U+001F is the point
const JSON_SPECIAL_OR_NON_ASCII_RE = /[\u0000-\u001f"\\\u0080-\uffff]/g;

// Beyond this many escaped/non-ASCII matches in a single string, per-match
// `RegExpExecArray` allocation loses to V8's native `JSON.stringify` + UTF-8 encoder.
const JSON_REGEX_MATCH_FALLBACK = 16;

/**
 * Exact UTF-8 byte length of a JS string formatted per ECMA-262
 * `QuoteJSONString` (including opening/closing double quotes, control escapes,
 * UTF-8 multibyte code points, astral surrogate pairs, and ES2019 `\udxxx`
 * escaping for lone surrogates). Uses a native regex scan so plain ASCII and
 * lightly-escaped strings skip per-char JS loops without allocating a serialized
 * copy or `Uint8Array`, falling back to native `JSON.stringify` + `TextEncoder`
 * only on densely escaped or heavily non-ASCII strings.
 */
export function jsonQuotedStringUtf8Bytes(value: string): number {
	const len = value.length;
	if (len === 0) return 2;
	JSON_SPECIAL_OR_NON_ASCII_RE.lastIndex = 0;
	let match = JSON_SPECIAL_OR_NON_ASCII_RE.exec(value);
	if (match === null) return len + 2;
	// Baseline counts opening/closing quotes plus 1 byte per UTF-16 code unit;
	// each matched code unit adds only its byte delta above that baseline.
	let bytes = len + 2;
	let matches = 0;
	while (match !== null) {
		matches += 1;
		if (matches > JSON_REGEX_MATCH_FALLBACK) {
			return utf8Encoder.encode(JSON.stringify(value)).length;
		}
		const idx = match.index;
		const code = value.charCodeAt(idx);
		if (code === 0x22 || code === 0x5c) {
			bytes += 1;
		} else if (code < 0x20) {
			bytes +=
				code === 0x08 ||
				code === 0x09 ||
				code === 0x0a ||
				code === 0x0c ||
				code === 0x0d
					? 1
					: 5;
		} else if (code <= 0x7ff) {
			bytes += 1;
		} else if (code >= 0xd800 && code <= 0xdfff) {
			if (code <= 0xdbff && idx + 1 < len) {
				const next = value.charCodeAt(idx + 1);
				if (next >= 0xdc00 && next <= 0xdfff) {
					// Surrogate pair: 4 UTF-8 bytes minus 2 UTF-16 code units already counted.
					bytes += 2;
					JSON_SPECIAL_OR_NON_ASCII_RE.lastIndex = idx + 2;
					match = JSON_SPECIAL_OR_NON_ASCII_RE.exec(value);
					continue;
				}
			}
			// Lone surrogate: JSON.stringify emits `\udxxx` (6 ASCII bytes minus 1).
			bytes += 5;
		} else {
			// Other BMP code point `0x800..0xffff`: 3 UTF-8 bytes minus 1.
			bytes += 2;
		}
		match = JSON_SPECIAL_OR_NON_ASCII_RE.exec(value);
	}
	return bytes;
}

/**
 * Zero-allocation recursive JSON UTF-8 byte length.
 * Returns `Infinity` on cyclic/BigInt values and `FALLBACK_TO_STRINGIFY` (`-1`)
 * when an object defines custom `toJSON` or is a boxed primitive so the caller
 * falls back to `JSON.stringify` for exact parity.
 */
function measureJsonValueBytes(value: unknown, inArray: boolean): number {
	if (value === null) return 4;
	const kind = typeof value;
	if (kind === "string") return jsonQuotedStringUtf8Bytes(value as string);
	if (kind === "number") {
		return Number.isFinite(value as number) ? String(value).length : 4;
	}
	if (kind === "boolean") return value ? 4 : 5;
	if (kind === "undefined" || kind === "function" || kind === "symbol") {
		return inArray ? 4 : 0;
	}
	if (kind === "bigint") return Number.POSITIVE_INFINITY;

	const obj = value as object;
	if (
		typeof (obj as { toJSON?: unknown }).toJSON === "function" ||
		obj instanceof String ||
		obj instanceof Number ||
		obj instanceof Boolean
	) {
		return FALLBACK_TO_STRINGIFY;
	}
	if (measureAncestors.includes(obj)) {
		return Number.POSITIVE_INFINITY;
	}
	measureAncestors.push(obj);
	try {
		if (Array.isArray(obj)) {
			let bytes = 2; // []
			for (let i = 0; i < obj.length; i += 1) {
				if (i > 0) bytes += 1; // ,
				const itemBytes = measureJsonValueBytes(obj[i], true);
				if (itemBytes === FALLBACK_TO_STRINGIFY) return FALLBACK_TO_STRINGIFY;
				if (!Number.isFinite(itemBytes)) return Number.POSITIVE_INFINITY;
				bytes += itemBytes;
			}
			return bytes;
		}
		let bytes = 2; // {}
		let first = true;
		const record = obj as Record<string, unknown>;
		for (const key in record) {
			if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
			const prop = record[key];
			const propKind = typeof prop;
			if (
				propKind === "undefined" ||
				propKind === "function" ||
				propKind === "symbol"
			) {
				continue;
			}
			const propBytes = measureJsonValueBytes(prop, false);
			if (propBytes === FALLBACK_TO_STRINGIFY) return FALLBACK_TO_STRINGIFY;
			if (!Number.isFinite(propBytes)) return Number.POSITIVE_INFINITY;
			if (!first) bytes += 1; // ,
			first = false;
			bytes += jsonQuotedStringUtf8Bytes(key) + 1 + propBytes; // "key":value
		}
		return bytes;
	} finally {
		measureAncestors.pop();
	}
}

/**
 * Exact UTF-8 bytes of ONE record as serialized inside a JSON array, cached per
 * immutable `TranscriptRecord` object identity.
 *
 * `JSON.stringify` turns `undefined` array elements into `"null"` (4 bytes) and
 * throws on cyclic/unserializable values (`Infinity`, never admitted).
 */
function measureRecord(record: TranscriptRecord): number {
	if (record !== null && typeof record === "object") {
		const cached = recordByteCache.get(record);
		if (cached !== undefined) return cached;
	}
	let size: number;
	try {
		const fastSize = measureJsonValueBytes(record, true);
		if (fastSize === FALLBACK_TO_STRINGIFY) {
			const serialized = JSON.stringify(record);
			size =
				serialized === undefined ? 4 : utf8Encoder.encode(serialized).length;
		} else {
			size = fastSize;
		}
	} catch {
		return Number.POSITIVE_INFINITY;
	}
	if (!Number.isFinite(size)) return Number.POSITIVE_INFINITY;
	if (record !== null && typeof record === "object") {
		recordByteCache.set(record, size);
	}
	return size;
}

/**
 * The newest rows that fit both ceilings, oldest-first.
 *
 * Trimmed from the FRONT: the newest rows are what the reader is looking at,
 * and the reconcile page that follows is authoritative for everything older.
 *
 * Single O(N) reverse accumulation using exact per-record UTF-8 byte lengths
 * (`[r0,r1,...,rk-1]` = `2 + sum(bytes(r_i)) + (k - 1)` for `k > 0`), avoiding
 * repeated whole-array `JSON.stringify` + `TextEncoder` passes during unmount.
 */
function trimRecords(records: TranscriptState["records"]): {
	records: TranscriptState["records"];
	bytes: number;
	/** Whether either ceiling dropped a row; see `complete` on the entry. */
	trimmed: boolean;
} {
	const capped = records.slice(-PAINT_CACHE_MAX_ROWS);
	const trimmedByRows = capped.length < records.length;
	if (capped.length === 0) {
		return { records: capped, bytes: 0, trimmed: trimmedByRows };
	}
	let keptStart = capped.length;
	let keptBytes = 0;
	for (let index = capped.length - 1; index >= 0; index -= 1) {
		const rowBytes = measureRecord(capped[index]);
		if (!Number.isFinite(rowBytes)) break;
		const nextBytes = keptBytes === 0 ? 2 + rowBytes : keptBytes + 1 + rowBytes;
		if (nextBytes > PAINT_CACHE_SESSION_BYTES) break;
		keptBytes = nextBytes;
		keptStart = index;
	}
	if (keptStart === 0) {
		return { records: capped, bytes: keptBytes, trimmed: trimmedByRows };
	}
	return { records: capped.slice(keptStart), bytes: keptBytes, trimmed: true };
}

/**
 * A suffix of a disclosure is useful paint (and may hold the reader's anchor),
 * not proof that the whole span was read. Only mark owners on BOTH sides of
 * the actual cut. The temporary index is bounded by the retained window, even
 * when the dropped prefix is huge. Never advance a continuation past a hole.
 */
function markInterruptedSpans(
	rows: TranscriptState["records"],
	kept: TranscriptState["records"],
	generation: string,
): TranscriptState["records"] {
	const owners = new Map<string, string>();
	for (const row of kept) {
		if (
			row.spanOrigin?.[0] === generation &&
			row.journalGeneration === generation
		) {
			owners.set(row.spanOrigin[1], row.spanOrigin[2]);
		} else if (
			row.kind === "collapsed_segment" &&
			row.continuationAfterId &&
			row.journalGeneration === generation
		) {
			owners.set(row.spanStartId, row.spanEndId);
		}
	}
	if (!owners.size) return kept;
	const cut = new Map<string, NonNullable<TranscriptRecord["spanOrigin"]>>();
	for (
		let i = rows.length - kept.length - 1;
		i >= 0 && cut.size < owners.size;
		i--
	) {
		const origin = rows[i].spanOrigin;
		if (!origin || rows[i].journalGeneration !== generation) continue;
		const [source, start, end] = origin;
		if (source === generation && owners.get(start) === end && !cut.has(start)) {
			cut.set(start, [generation, start, end, 1]);
		}
	}
	if (!cut.size) return kept;
	const survivors: TranscriptRecord[] = [];
	for (const row of kept) {
		if (
			row.kind === "collapsed_segment" &&
			row.continuationAfterId &&
			row.journalGeneration === generation &&
			cut.get(row.spanStartId)?.[2] === row.spanEndId
		)
			continue;
		const origin = row.spanOrigin;
		if (origin && row.journalGeneration === generation) {
			const [source, start, end, interrupted] = origin;
			const spanOrigin = cut.get(start);
			if (!interrupted && source === generation && spanOrigin?.[2] === end) {
				survivors.push(freezeRecordDeep({ ...row, spanOrigin }));
				continue;
			}
		}
		survivors.push(row);
	}
	return survivors;
}

/**
 * Whether the pane's rows covered the WHOLE conversation when the paint was
 * taken.
 *
 * READ FROM THE INPUT TRANSCRIPT, before the stored copy clears the paging
 * cursor: the cache cannot KEEP a cursor (see `writePaint`), but the question
 * this answers is what the pane itself knew at that instant.
 *
 * AN ABSENT CURSOR IS NOT A STATEMENT OF COVERAGE. A snapshot page that carries
 * rows defines `oldestId`; the field is null only until one does (a cleared or
 * never-loaded view whose rows are live ones) and on every mount this cache
 * seeded, because the stored transcript carries no cursor. `hasMore` is the
 * backend's own "there are older rows", and `profileHistoryPending` is a local
 * prune that still owes its older native target - both make what the pane holds a
 * window rather than the conversation.
 */
function coversWholeConversation(transcript: TranscriptState): boolean {
	if (transcript.oldestId === null) return false;
	if (transcript.hasMore) return false;
	if ((transcript.profileHistoryPending?.length ?? 0) > 0) return false;
	return true;
}

/**
 * Cache the painted conversation for `sessionId`.
 *
 * Called at the moment the panel stops showing it, which is the last moment its
 * rows are known to be the ones that were on screen. What is stored is the
 * DURABLE subset of that paint: see the in-flight filter below.
 */
export function writePaint(
	sessionId: string,
	input: {
		transcript: TranscriptState;
		/** Null when the retained rows do not prove a single projection. */
		projection?: HistoryProjection | null;
		/** The call ids still waiting on a label read; see `owedLabels`. */
		owedLabels?: ReadonlySet<string>;
		/**
		 * The call ids whose hold a refusal ended but whose mark was standing; see
		 * `markLabels` on `PaintedConversation`.
		 */
		markLabels?: ReadonlySet<string>;
		/** Replay-born record ids not yet named by a page; see `replayBorn`. */
		replayBorn?: ReadonlySet<string>;
		/**
		 * The reader's place, when the caller has it. Omitted or `null` means "keep
		 * what `writePaintScroll` recorded for this session": an entry's own value, or the
		 * one measured before any entry existed (the first leave - the transcript's
		 * layout cleanup runs before this passive one). Either way the anchor is
		 * normally written FIRST and must survive this function replacing the entry.
		 * An explicit non-null `scroll` starts a new `CONVERSATION_SCROLL_TTL_MS` window
		 * now; an omitted or `null` one keeps the measurement time of the value it
		 * carries forward. `null` is treated identically to omitting the field,
		 * matching the prior `??` contract for callers holding nullable scroll state.
		 */
		scroll?: PaintedScroll | null;
		/**
		 * Whether a turn was running. Always supplied by the one caller that knows
		 * (the session hook derives it from the pane's own live reading at the same
		 * instant), because a carried-forward flag would resurrect a claim the last
		 * paint has no evidence for: absent means "settled", not "unchanged".
		 */
		busy?: boolean;
		/**
		 * The coverage claim to CARRY, for a pane that is still painting a cached
		 * paint when it writes. Such a pane's rows cannot answer
		 * `coversWholeConversation`: the stored transcript has no paging cursor
		 * (`oldestId` is cleared on the way in), so re-deriving would demote a
		 * complete short conversation to incomplete and the NEXT return would
		 * bottom-align it, then jump up when its page landed (agent review F1 / QA Q1,
		 * measured 253.1 px on a one-turn session). Supplied until a usable history
		 * page takes over; a trim still decides first (see `complete` below).
		 */
		complete?: boolean;
		/** Display-only frontend snapshot sanitized before storage. */
		cachedFrontend?: CanonicalFrontendState | null;
		/** Lightweight open-frame run facts for Frame-1 `<TurnSummary>` parity. */
		openFrame?: OpenFrameFacts | null;
		/** Display-only hint that older rows exist above the retained window. */
		hasMore?: boolean;
		/** SSE stream epoch at leave for cursor-resumable delta revisit. */
		streamEpoch?: string;
		/** SSE sequence cursor paired with `streamEpoch`. */
		lastSeq?: number;
		/**
		 * Optional caller override to disqualify zero-snapshot `delta_resume=1`
		 * (e.g. leaving mid-attach or while the stream's live updates are paused).
		 */
		deltaResumeEligible?: boolean;
		verifiedSessionId?: string | null;
		/** Whether the session facade was `cold` when this paint was captured. */
		cachedCold?: boolean;
		/**
		 * Carried idle capability/receipt baseline when re-saving an already-
		 * sanitized `cachedFrontend` on a rapid leave before any frame arrived.
		 */
		deltaResumeBaseline?: DeltaResumeFrontendBaseline | null;
	},
): void {
	/*
	 * A queued write for this conversation was made EARLIER (`queueWritePaint`):
	 * apply it first, so writes land in the order they were made and this newer
	 * write is the one left in the cache when the queued task runs.
	 */
	applyPendingWrite(sessionId);
	// In-flight rows are dropped HERE rather than asked of the caller. The
	// invariant is the cache's, not the call site's: a streaming assistant row or
	// a running tool row painted from a cache is a line that can never advance,
	// because the deltas that would advance it were consumed by the previous
	// mount. A caller that forgot would produce a permanently half-written row
	// that no caption can make honest.
	const durable = dropLiveRecords(input.transcript);
	const droppedLive = durable.records.length < input.transcript.records.length;
	// Strip finished ephemeral nested `eval` tool calls before caching without
	// flagging `droppedLive`: they never exist in `transcript.jsonl`, so dropping
	// them keeps idle sessions eligible for zero-snapshot `delta_resume=1` while
	// preventing orphaned sub-call rows from polluting cached paint or re-seeding
	// dangling arrival anchors after front-trimming/condensation.
	//
	// When `droppedLive` is already true (e.g. leaving mid-run dropped a running
	// outer `eval`), also strip finished unbound live nested `write`/`edit` rows
	// (`captureOnly !== true`, no `sourceEntryId`/`journalSeq`) whose outer
	// `tool:<outer>` is no longer in `durable.index`, while preserving durable
	// `diff_binding_v1` rows intact.
	const shouldStripNested = (record: TranscriptRecord): boolean => {
		if (record.kind !== "tool" || record.phase !== "done") return false;
		if (
			isEphemeralNestedToolRecord(record, input.transcript.journalCallOwners)
		) {
			return true;
		}
		if (
			droppedLive &&
			record.captureOnly !== true &&
			isUnboundNestedToolRecord(record, input.transcript.journalCallOwners)
		) {
			const outer = outerToolCallId(record.toolCallId);
			if (outer !== null) {
				const outerKey = `tool:${outer}`; // i18n: ignore internal record-index key; never rendered
				if (!durable.index.has(outerKey)) return true;
			}
		}
		return false;
	};
	const withoutEphemeralNested = durable.records.some(shouldStripNested)
		? durable.records.filter((record) => !shouldStripNested(record))
		: durable.records;
	const tail = trimRecords(withoutEphemeralNested);
	const generation = input.transcript.journalGeneration;
	const trimmedRecords =
		tail.trimmed && generation
			? markInterruptedSpans(withoutEphemeralNested, tail.records, generation)
			: tail.records;
	// A rapid switch before the owner page arrives must not promote the
	// already-trimmed seed to a resumable paint on its second write.
	const trimmed =
		tail.trimmed ||
		trimmedRecords.some(
			(row) => row.spanOrigin?.[3] === 1 && row.spanOrigin[0] === generation,
		);
	if (trimmedRecords.length === 0) {
		noteMiss(sessionId, "empty-after-trim");
		cache.delete(sessionId);
		// Nothing to place a reader in: a measured position for an empty
		// transcript is not a place this cache can keep.
		pendingScroll.delete(sessionId);
		return;
	}
	const survivingIndex = new Map(
		trimmedRecords.map((record, position) => [record.id, position]),
	);
	const needsDanglingAnchorStrip =
		typeof generation === "string" &&
		generation.length > 0 &&
		trimmedRecords.some(
			(record) =>
				!(record.kind === "user" && record.provisional === true) &&
				record.journalGeneration === generation &&
				isJournalOrdinal(record.journalSeq) &&
				record.sourceAdmissionAnchor !== undefined &&
				!survivingIndex.has(record.sourceAdmissionAnchor),
		);
	const records = needsDanglingAnchorStrip
		? trimmedRecords.map((record) => {
				if (
					!(record.kind === "user" && record.provisional === true) &&
					record.journalGeneration === generation &&
					isJournalOrdinal(record.journalSeq) &&
					record.sourceAdmissionAnchor !== undefined &&
					!survivingIndex.has(record.sourceAdmissionAnchor)
				) {
					const {
						sourceAdmissionAnchor: _arrival,
						sourceAdmissionProofFallback: _proof,
						...clean
					} = record;
					return freezeRecordDeep(clean);
				}
				return record;
			})
		: trimmedRecords;
	const bytes =
		needsDanglingAnchorStrip || records.length !== tail.records.length
			? records.reduce(
					(total, record, index) =>
						total + (index === 0 ? 2 : 1) + measureRecord(record),
					0,
				)
			: tail.bytes;
	// `index` is rebuilt here rather than stored: it is a Map, so it cannot be
	// measured or serialised, and a stale index beside trimmed rows would be an
	// index into the old array — `removeRecord` would then delete the wrong row.
	//
	// Keep BOTH `!trimmed` and `!droppedLive` strictly required for cursor resume
	// (and therefore for `delta_resume=1`): dropping in-flight rows discards
	// mid-turn chunks whose SSE sequence numbers are at or below `lastSeq`, so
	// resuming from `lastSeq` without a full snapshot would leave a missing
	// in-flight delta prefix.
	const canResumeCursor =
		!trimmed &&
		!droppedLive &&
		typeof input.streamEpoch === "string" &&
		input.streamEpoch.length > 0 &&
		typeof input.lastSeq === "number" &&
		Number.isInteger(input.lastSeq) &&
		input.lastSeq >= 0;
	const sanitizedFrontend = sanitizeCachedFrontend(input.cachedFrontend);
	const canDeltaResume =
		canResumeCursor &&
		sanitizedFrontend !== null &&
		input.cachedFrontend != null &&
		input.busy !== true &&
		input.deltaResumeEligible !== false &&
		typeof input.cachedFrontend.epoch === "string" &&
		input.cachedFrontend.epoch.length > 0 &&
		typeof input.cachedFrontend.sequence === "number" &&
		Number.isFinite(input.cachedFrontend.sequence) &&
		!frontendHasStrippedLiveState(input.cachedFrontend);
	const deltaResumeBaseline =
		canDeltaResume && input.cachedFrontend != null
			? (extractDeltaResumeBaseline(input.cachedFrontend) ??
				input.deltaResumeBaseline ??
				null)
			: null;
	const transcript: TranscriptState = {
		...input.transcript,
		records,
		index: survivingIndex,
		// Preserve `oldestId`/`oldestTs`/`hasMore` ONLY when `!trimmed`, so an
		// untrimmed cached revisit keeps a valid paging cursor across delta resume.
		// When either ceiling trimmed leading rows, clear the cursor so scrolling
		// up never splices against dropped front rows.
		// A trimmed tail can't prove which child user was first.
		fork: trimmed ? undefined : input.transcript.fork,
		oldestId: trimmed ? null : input.transcript.oldestId,
		oldestTs: trimmed ? 0 : input.transcript.oldestTs,
		hasMore: trimmed ? false : input.transcript.hasMore,
		argsByCall: new Map(),
		// Keep `hydratedSpans` only when no records were trimmed from the front:
		// trimming can drop hydrated raw rows, in which case keeping the span in
		// `hydratedSpans` would cause the reconcile snapshot to skip its
		// placeholder and leave a gap.
		hydratedSpans:
			!trimmed && input.transcript.hydratedSpans?.size
				? new Set(input.transcript.hydratedSpans)
				: undefined,
	};
	const now = Date.now();
	const pending = pendingScroll.get(sessionId);
	const prior = cache.get(sessionId);
	// The scroll's own clock travels with its source: only a non-null scroll
	// supplied on THIS call (or measured right now as a fallback) starts a fresh
	// window; `null` is treated as omitted per the `??` fallback contract.
	const scrollSource =
		input.scroll != null
			? { scroll: input.scroll, scrollSavedAt: now }
			: pending
				? { scroll: pending.scroll, scrollSavedAt: pending.savedAt }
				: prior
					? { scroll: prior.scroll, scrollSavedAt: prior.scrollSavedAt }
					: { scroll: PINNED_SCROLL, scrollSavedAt: now };
	const entry: Entry = {
		transcript,
		projection: input.projection === undefined ? "raw" : input.projection,
		savedAt: now,
		bytes,
		/*
		 * Intersected with the rows that SURVIVED the trim and are still tool rows
		 * with something to stand in for: a call id whose row was dropped would
		 * otherwise be held on a mount that has no row to hold, and one whose row
		 * carries arguments needs no hold at all.
		 */
		owedLabels: carriedLabelsFor(records, input.owedLabels),
		/*
		 * Filtered by the same rule and for the same reason as `owedLabels`: a marked id
		 * whose row was trimmed away has nothing to mark, and one whose row carries
		 * arguments shows its command whatever this set says.
		 */
		markLabels: carriedLabelsFor(records, input.markLabels),
		/*
		 * Only ids whose row SURVIVED the in-flight drop and the trim: an id with no
		 * row here has nothing to withhold, and a stale one must not shadow a real
		 * row that later arrives under it.
		 */
		replayBorn: new Set(
			[...(input.replayBorn ?? [])].filter((id) => transcript.index.has(id)),
		),
		/*
		 * The reader's place, resolved in the order the writes can arrive: an
		 * explicitly supplied one, then the layout cleanup's measurement that has no
		 * entry to sit on yet (the first-leave case), then whatever this entry held
		 * before it was replaced. Consumed here rather than read twice, so a place
		 * cannot be restored by two paints.
		 *
		 * VALIDATED AGAINST THE ROWS THAT SURVIVED (agent review C5): an anchor on a
		 * row the in-flight drop or the trim removed would restore nothing and fall
		 * back to the tail silently. An anchor the retained rows cannot answer is the
		 * tail, and storing that is what makes the fallback a decision this module
		 * made rather than a surprise at mount.
		 */
		scroll: retainedScroll(
			scrollSource.scroll,
			transcript.index,
			transcript.records,
		),
		scrollSavedAt: scrollSource.scrollSavedAt,
		busy: input.busy === true,
		/*
		 * A suffix is incomplete by construction, so the trim decides first and the
		 * pane's own page knowledge decides the rest. Dropping IN-FLIGHT rows does
		 * not count: those are rows that have not settled, so the page that follows
		 * can only add below what this paint shows - the direction new rows are
		 * allowed to arrive in.
		 *
		 * A CARRIED claim (a pane still using cached coverage) is taken as-is rather
		 * than OR-ed with the derivation: the cache cleared that transcript's cursor
		 * on the way in, so the derivation can only ever say "incomplete" there and
		 * the seed's answer is the only coverage this paint ever had. The trim still
		 * wins: rows that arrived before usable history can push the paint
		 * over a ceiling, and what survives is then a suffix whatever the entry said.
		 */
		complete:
			!trimmed && (input.complete ?? coversWholeConversation(input.transcript)),
		cachedFrontend: sanitizedFrontend,
		openFrame: input.openFrame ?? null,
		hasMore: trimmed || Boolean(input.hasMore ?? input.transcript.hasMore),
		...(canResumeCursor
			? { streamEpoch: input.streamEpoch, lastSeq: input.lastSeq }
			: {}),
		...(canDeltaResume ? { deltaResumeEligible: true } : {}),
		...(canDeltaResume &&
		input.verifiedSessionId === sessionId &&
		sanitizedFrontend?.session_id === sessionId
			? { verifiedSessionId: sessionId }
			: {}),
		...(deltaResumeBaseline !== null ? { deltaResumeBaseline } : {}),
		...(input.cachedCold === true ? { cachedCold: true } : {}),
	};
	// The measurement belongs to THIS write; a later paint of this conversation
	// measures its own.
	pendingScroll.delete(sessionId);
	// Delete before set so the re-inserted key is the newest for eviction order.
	cache.delete(sessionId);
	cache.set(sessionId, entry);
	// A stored paint ANSWERS the question the note existed to answer.
	misses.delete(sessionId);
	evict();
}

/**
 * A carried label set, as it applies to the rows this cache actually holds.
 *
 * One filter for both sets (`owedLabels`, `markLabels`), because the question is
 * the same for each: does a row exist here that is in the set AND can still use
 * the answer? Only a tool row with no arguments can - a dropped row has nothing to
 * hold or mark, and a row with arguments shows its command whatever the set says.
 *
 * An absent set is empty rather than a wildcard: a caller that stores rows
 * without saying what was owed is claiming every row is settled, which paints
 * the stand-ins and is exactly what the field exists to stop. Only a caller that
 * HAD a hold can say it had one.
 */
function carriedLabelsFor(
	records: TranscriptState["records"],
	supplied: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
	if (!supplied || supplied.size === 0) return EMPTY_OWED;
	const kept = new Set<string>();
	for (const record of records) {
		if (record.kind !== "tool" || record.args) continue;
		if (!record.toolCallId) continue;
		if (!supplied.has(record.toolCallId)) continue;
		kept.add(record.toolCallId);
	}
	return kept.size > 0 ? kept : EMPTY_OWED;
}

/** The shared empty carried set, so an unchanged paint keeps its identity. */
const EMPTY_OWED: ReadonlySet<string> = new Set();

/** A snapshot can include a newer user even when no row counts as arriving. */
export function retainedSentPrompt(
	records: TranscriptState["records"],
	id: string | null | undefined,
): string | null {
	if (!id) return null;
	for (let i = records.length - 1; i >= 0; i--) {
		const row = records[i];
		// Keep the space reserved for a sent prompt through a runner's
		// acknowledgement, but address the resulting slot by its durable id.
		if (row.kind === "user")
			return row.id === id || row.mountKey === id ? row.id : null;
		// The paint holds raw records. A pane may already have authorized this
		// exact receipt as its typed reply; it revalidates against projected
		// user rows on mount, before measuring. Never infer a new send here.
		if (row.kind === "ask_response" && row.id === id)
			return row.status === "answered" && !row.secretLost ? id : null;
	}
	return null;
}

/**
 * A place the cached rows can still answer, or the tail.
 *
 * Pinned is already the tail and needs no lookup; a scrolled place needs its row
 * in the retained index, because the seeded mount restores by `data-record-id`
 * and a row this paint did not keep has no element to restore to.
 */
function retainedScroll(
	scroll: PaintedScroll,
	index: ReadonlyMap<string, number>,
	records: TranscriptState["records"],
): PaintedScroll {
	// Losing the reader's anchor to trimming need not lose the newest prompt,
	// and keeping an older anchor must not resurrect a retracted prompt.
	const { sentPrompt, ...place } = scroll;
	const anchor =
		!place.pinned &&
		(index.has(place.id) ||
			// Condensed bars mount firstId, not their seg-span placeholder id.
			records.some(
				(record) =>
					record.kind === "collapsed_segment" && record.firstId === place.id,
			))
			? place
			: PINNED_SCROLL;
	const retained = retainedSentPrompt(records, sentPrompt);
	return retained ? { ...anchor, sentPrompt: retained } : anchor;
}

/**
 * `entry.scroll` only while a scrolled-up place is still within its TTL.
 *
 * Pure and non-mutating: expired, missing or non-finite timestamps read as
 * `PINNED_SCROLL` (`{ pinned: true }`) without touching the stored entry, so a
 * later fresh `writePaintScroll` is never shadowed by a read. Already-pinned
 * values are returned unchanged (including any `sentPrompt` marker).
 */
export function freshPaintScroll(
	entry: Pick<PaintedConversation, "scroll" | "scrollSavedAt">,
	now: number = Date.now(),
): PaintedScroll {
	if (entry.scroll.pinned) return entry.scroll;
	return Number.isFinite(entry.scrollSavedAt) &&
		now - entry.scrollSavedAt < CONVERSATION_SCROLL_TTL_MS
		? entry.scroll
		: PINNED_SCROLL;
}

/*
 * THE DEFERRED PAINT WRITE (`queueWritePaint`).
 *
 * WHY. The departing pane's `useEffect` cleanup runs inside the click's own
 * task/frame. `writePaint` walks every record (`dropLiveRecords`) and
 * re-measures up to 200 of them (`trimRecords`), which on a large transcript is
 * tens of milliseconds of main-thread work BEFORE the browser can lay out and
 * paint the conversation the reader actually clicked. Queueing the write to a
 * later task lets the switch paint first.
 *
 * SAME SEMANTICS AS RUNNING IT IN THE CLEANUP:
 *   - every queued write still lands, in the order queued;
 *   - a READ of the same conversation applies its queued writes first
 *     (`readPaint`, `paintMissReason`, `writePaintScroll` flush it), so a
 *     re-entry before the task runs sees exactly the entry the synchronous
 *     write would have left - no stale or absent entry is ever observed;
 *   - `dropPaint` cancels a queued write: a conversation the backend says is
 *     gone is not resurrected by a task that was already in flight.
 */
export type PaintWriteInput = Parameters<typeof writePaint>[1];

interface PendingPaintWrite {
	sessionId: string;
	input: PaintWriteInput;
}

/*
 * A QUEUE, not one slot per session: the same conversation can be left twice
 * before the task runs (a remount in the same task, an A->B->A burst from one
 * handler), and the two writes are not interchangeable - the second carries
 * scroll and coverage forward from the first.
 */
const pendingWrites: PendingPaintWrite[] = [];
let pendingWriteTaskPosted = false;
/**
 * Set while queued writes are being applied, so a `writePaint` called from that
 * loop does not re-enter and reorder the queue it is being drained from.
 */
let applyingPendingWrites = false;

/**
 * Runs `run` in a task of its own: a `MessageChannel` message. Not a timer
 * (clamped, and a hidden window throttles it), and not a microtask (which
 * would stay in the caller's task - the very thing being moved).
 */
function postPaintWriteTask(run: () => void): void {
	if (typeof MessageChannel === "function") {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			run();
		};
		channel.port2.postMessage(null);
		return;
	}
	setTimeout(run, 0);
}

/**
 * Applies every queued write for `sessionId`, oldest first. Called before any
 * read of that conversation and before a newer direct `writePaint`, so writes
 * land in the order they were made - exactly the order the synchronous writes
 * had.
 */
function applyPendingWrite(sessionId: string): void {
	if (applyingPendingWrites) return;
	applyingPendingWrites = true;
	try {
		for (let index = 0; index < pendingWrites.length; ) {
			const pending = pendingWrites[index];
			if (pending === undefined || pending.sessionId !== sessionId) {
				index += 1;
				continue;
			}
			pendingWrites.splice(index, 1);
			writePaint(pending.sessionId, pending.input);
		}
	} finally {
		applyingPendingWrites = false;
	}
}

/** Applies every queued write, in the order queued. */
function applyAllPendingWrites(): void {
	if (applyingPendingWrites) return;
	applyingPendingWrites = true;
	pendingWriteTaskPosted = false;
	try {
		for (const pending of pendingWrites.splice(0))
			writePaint(pending.sessionId, pending.input);
	} finally {
		applyingPendingWrites = false;
	}
}

/**
 * `writePaint`, queued for a task of its own instead of run in the caller's.
 * See the block above for the semantics a read preserves.
 */
export function queueWritePaint(
	sessionId: string,
	input: PaintWriteInput,
): void {
	pendingWrites.push({ sessionId, input });
	if (pendingWriteTaskPosted) return;
	pendingWriteTaskPosted = true;
	postPaintWriteTask(applyAllPendingWrites);
}

/** Test-only: queued writes not yet applied to the cache. */
export function __pendingPaintWrites(): number {
	return pendingWrites.length;
}

/**
 * The cached paint for `sessionId`, or null. Does not change eviction order.
 * Cached rows come back regardless of age; `scroll` obeys `freshPaintScroll`.
 *
 * A queued write for this conversation is applied first (`queueWritePaint`), so
 * a reader always sees what a synchronous write would already have stored.
 */
export function readPaint(sessionId: string): PaintedConversation | null {
	applyPendingWrite(sessionId);
	const entry = cache.get(sessionId);
	if (!entry) return null;
	const scroll = freshPaintScroll(entry);
	return scroll === entry.scroll ? entry : { ...entry, scroll };
}

export function readCompatiblePaint(
	sessionId: string | undefined,
	projection: HistoryProjection,
): PaintedConversation | null {
	const cached = sessionId ? readPaint(sessionId) : null;
	return cached?.projection === projection ? cached : null;
}

/** Call with the same compatible paint used for rows, never an independent cursor. */
export function readPaintCursor(cached: PaintedConversation | null): {
	epoch: string;
	afterSeq: number;
	deltaResume?: boolean;
} | null {
	return typeof cached?.streamEpoch === "string" &&
		cached.streamEpoch.length > 0 &&
		typeof cached.lastSeq === "number"
		? {
				epoch: cached.streamEpoch,
				afterSeq: cached.lastSeq,
				...(canDeltaResumePaint(cached) ? { deltaResume: true } : {}),
			}
		: null;
}

/**
 * Why `sessionId` has no paint, when this cache can still say: `empty-after-trim`
 * (the last write had nothing durable to keep) or `evicted` (the byte bound
 * dropped it). Null when it never painted here, or the note has aged out - both
 * of which the trace reports as `no-entry`. Diagnostic only.
 */
export function paintMissReason(sessionId: string): PaintMiss | null {
	applyPendingWrite(sessionId);
	return misses.get(sessionId) ?? null;
}

/** Forget one conversation. Used when the backend says it is gone (M6). */
export function dropPaint(sessionId: string): void {
	misses.delete(sessionId);
	cache.delete(sessionId);
	// A place measured for the paint that will never be written describes rows
	// this window no longer holds.
	pendingScroll.delete(sessionId);
	// A queued write for a conversation the backend says is gone must not put it
	// back when its task runs.
	for (let index = pendingWrites.length - 1; index >= 0; index -= 1) {
		if (pendingWrites[index]?.sessionId === sessionId)
			pendingWrites.splice(index, 1);
	}
}

/**
 * Record the reader's place for a conversation.
 *
 * Called from the transcript's LAYOUT-effect cleanup, which runs while the
 * scroller is still in the document (measurement is still meaningful) and, on
 * unmount, BEFORE the session hook's passive cleanup calls `writePaint` - so
 * the entry this writes is usually the one `writePaint` is about to replace,
 * and `writePaint` carries the value forward for exactly that ordering.
 *
 * WITHOUT AN ENTRY THE PLACE IS KEPT FOR THE WRITE THAT FOLLOWS, not dropped. A
 * session's first leave has no entry yet (the paint is written one cleanup
 * later), and discarding the measurement there lost the reader's place on 4 of
 * 4 first leaves (C1/Q1). The pending map is consumed by `writePaint`, which is
 * also what keeps this from minting an entry with rows this module never saw.
 * Each call restarts `CONVERSATION_SCROLL_TTL_MS` from this measurement.
 */
export function writePaintScroll(
	sessionId: string,
	scroll: PaintedScroll,
): void {
	// A queued paint write for this conversation is applied first, so the reader's
	// place lands on the entry that write leaves behind (the same order a
	// synchronous write in the cleanup would have given).
	applyPendingWrite(sessionId);
	const now = Date.now();
	const entry = cache.get(sessionId);
	if (entry) {
		entry.scroll = scroll;
		entry.scrollSavedAt = now;
		return;
	}
	// Delete before set so the re-inserted key is the newest for eviction order.
	pendingScroll.delete(sessionId);
	pendingScroll.set(sessionId, { scroll, savedAt: now });
	while (pendingScroll.size > PENDING_SCROLL_MAX) {
		const oldest = pendingScroll.keys().next().value;
		if (oldest === undefined) break;
		pendingScroll.delete(oldest);
	}
}

/**
 * Evict oldest-written first until the total fits.
 *
 * Insertion order is the eviction order (a `Map` preserves it), and every read
 * path leaves it alone: re-inserting on read would make eviction depend on
 * navigation history rather than on which paint is most likely to be wanted.
 */
function evict(): void {
	let total = 0;
	for (const entry of cache.values()) total += entry.bytes;
	while (total > PAINT_CACHE_TOTAL_BYTES && cache.size > 0) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		const entry = cache.get(oldest);
		cache.delete(oldest);
		// An evicted conversation's rows are gone; a place for the paint that was
		// never written describes the same gone rows.
		pendingScroll.delete(oldest);
		noteMiss(oldest, "evicted");
		total -= entry?.bytes ?? 0;
	}
}

/** Introspection for tests and for the byte-bound assertion. */
export function __paintCacheStats(): {
	sessions: number;
	bytes: number;
	rows: number;
} {
	// Queued writes are committed facts applied in a later task: report the cache
	// as it will be once they land, not as it briefly looks in between.
	applyAllPendingWrites();
	let bytes = 0;
	let rows = 0;
	for (const entry of cache.values()) {
		bytes += entry.bytes;
		rows += entry.transcript.records.length;
	}
	return { sessions: cache.size, bytes, rows };
}

/** Drop everything. Test-only; nothing in the app needs to empty the cache. */
export function __resetPaintCache(): void {
	cache.clear();
	pendingScroll.clear();
	misses.clear();
	pendingWrites.length = 0;
	/*
	 * The queue is dropped here, so the flag describing it must not outlive it:
	 * a task already posted for the dropped queue finds nothing to apply, and the
	 * next `queueWritePaint` must post its OWN task instead of trusting a flag
	 * left true by a queue that no longer exists (Desktop Tests shard 4).
	 */
	pendingWriteTaskPosted = false;
}
