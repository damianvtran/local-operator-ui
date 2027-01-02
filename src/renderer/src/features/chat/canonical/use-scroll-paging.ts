import {
	pinScrollerToTail,
	registerScrollerWriteSink,
	releaseTailPin,
} from "@shared/hooks/scroll-to-tail";
import {
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import type { LoadOlderOutcome } from "./load-older";
import type { OlderHistoryState } from "./older-history-slot";
import {
	type AnchorSample,
	GESTURE_GAP_MS,
	HARD_TOP_PX,
	MAX_AUTO_ATTEMPTS,
	type PagingGeometry,
	type PagingState,
	SETTLE_MS,
	TAIL_EPS_PX,
	anchorDrift,
	anchorDriftForCurrentInput,
	backfillOverflowPx,
	decide,
	initialPagingState,
	noteAborted,
	noteFailed,
	noteInput,
	noteSettled,
	slotClaimsLoad,
} from "./scroll-paging";
import { layoutTransactionDrift } from "./transcript-dom-window";
import {
	type AnchorFilter,
	createScrollLayoutCoordinator,
} from "./transcript-scroll-layout";

/**
 * The DOM half of scroll-driven history paging: read real input, ask
 * `scroll-paging.ts` whether it may be spent, and hold the reader's place while
 * the answer lands.
 *
 * Everything that decides is in the pure module. What lives here is the part
 * that cannot be decided in the abstract — which browser events are a reader
 * and which are the layout, how the top-down scroller reports its distance to
 * the top and to the tail, and when a mutation has finished settling. Keeping the
 * split at that line is what makes the policy testable: the state machine has a
 * node:test suite, and this file has no branches of its own worth arguing
 * about.
 *
 * ## Why events and not the `scroll` event
 *
 * A `scroll` event is the SYMPTOM of motion and says nothing about its cause.
 * The transcript's offset moves when a token streams in, when an image resolves
 * its intrinsic height, when the window is resized, when a markdown block
 * reflows, and when this very hook corrects the anchor. Arming a demand from
 * `scroll` would mean a transcript could page itself backwards through an
 * entire conversation while the reader sat still and watched one turn stream —
 * which is precisely the class of bug the terminal UI's `_transcript_scrolled`
 * docstring exists to rule out ("never infer demand from layout motion").
 *
 * So demand comes from the input devices themselves: `wheel` (mouse and
 * trackpad, including the momentum phase, which keeps emitting events),
 * `keydown` for the scrolling keys, and `touchmove`. The one reader gesture
 * with no input event of its own is a scrollbar DRAG, so that case is bridged
 * explicitly: a `pointerdown` landing in the scrollbar gutter opens a window in
 * which `scroll` events are attributed to the reader, and it closes on
 * `pointerup`. Outside that window a `scroll` event is only ever an
 * observation.
 *
 * ## Why the anchor is held rather than restored
 *
 * Mounting rows above the viewport moves the reader's content down the virtual
 * canvas as each new row authors its height — over several layout passes, not
 * one. A single correction scheduled after the mount therefore lands after the
 * frames that needed it, and the reader watches the transcript lurch and snap
 * back. The terminal UI measured exactly this and documents it on
 * `insert_blocks`; the fix there and here is the same shape. The anchor row's
 * identity and viewport offset are captured BEFORE the reveal and re-asserted
 * on every extent change until the content stops moving, so the correction
 * lands in the same frame as the growth that caused it.
 *
 * In this scroller the browser does most of that work already — it is an
 * ordinary top-down `flex-col` box with `overflow-anchor: auto`, so Blink moves
 * `scrollTop` with content that lands above the reader, atomically with layout,
 * and the hook writes nothing while they travel. (The scroller used to be
 * `column-reverse`; Chromium 136 re-derives that box's scroll origin on the
 * compositor as the extent changes, which is the bump a reader scrolling up
 * through arriving content felt.) The hold is the guard for the paths the
 * browser does not cover: the history wall, where anchoring is suppressed at
 * `scrollTop` 0; a settled reader whose row moves without the extent changing;
 * and the first growth that makes an unscrollable scroller scrollable.
 */

/**
 * How long after a reveal the anchor keeps being re-asserted.
 *
 * Long enough to outlast the slowest settle a reveal can cause: a page of 100
 * rows whose markdown, code blocks and images each author their height on a
 * later layout pass. Measured on the 260-row fixture, a durable page's extent
 * finished growing within ~400ms; 1200ms is three times that, and the hold is
 * self-cancelling (`anchorDrift` returns 0 on a stable extent) so overshooting
 * costs a comparison per frame rather than a correction.
 *
 * The hold does not distinguish WHOSE growth it corrects, and during the window
 * that has one consequence worth naming. Growth BELOW the held row moves
 * nothing above it, so the correction computes zero and the reader sees their
 * own expansion open normally. Growth ABOVE the held row is what the hold
 * exists to absorb — including a reader who, inside the same 1200ms, expands a
 * tool row's diff body (`max-h-[740px]`) on a row above the anchor: the
 * correction holds the anchor still and so scrolls their expansion back out of
 * view. That is the feature applied to an unexpected actor rather than a defect
 * — holding reading position while content grows above IS what the reader asked
 * for by scrolling up — and it is bounded by the window and by the body's own
 * cap. Distinguishing reader-initiated growth from a landing page would mean
 * attributing every extent change to a cause, which is the inference clause A
 * deliberately refuses to make.
 *
 * Exported for `scripts/transcript-paging-hook.test.mjs`, whose expiry hand-over
 * case (round 1, R1-1) has to wait past the window - the suite then waits on the
 * same constant the hold is bounded by rather than a copy.
 */
export const ANCHOR_HOLD_MS = 1200;

function isAnchorHeader(row: HTMLElement) {
	return (
		row.hasAttribute("data-lo-layout-anchor") ||
		row.hasAttribute("data-run-ids")
	);
}

// Select and remeasure the same *point*. A turn's trigger can sit below its
// avatar inside the slot. Comparing the trigger to the shell manufactures that
// inset as drift on every recut, even with no change to the transcript.
function measureRow(row: HTMLElement) {
	const header = isAnchorHeader(row);
	// A header owns only its trigger, not its entire expanded body. Otherwise
	// a late diff above a visible child would hold the offscreen parent.
	const target = header
		? (row.querySelector<HTMLElement>("button[aria-expanded]") ?? row)
		: row;
	return {
		point: header ? "header" : "record",
		rect: target.getBoundingClientRect(),
	} as const;
}

const scrollRange = (
	el: Pick<HTMLElement, "scrollHeight" | "clientHeight">,
): number => Math.max(0, el.scrollHeight - el.clientHeight);

const distanceFromTop = (el: Pick<HTMLElement, "scrollTop">): number =>
	Math.max(0, el.scrollTop);

const distanceFromTail = (
	el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">,
): number => Math.max(0, scrollRange(el) - el.scrollTop);

type ScrollPosition = { fromTop: number; range: number };
type ScrollMetrics = {
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
};

/** Lightweight check for nested scrollable hints on wheel events without CSS attribute-substring selectors. */
function hasNestedScrollHint(node: Element): boolean {
	if (node.tagName === "TEXTAREA") return true;
	const classList = node.classList;
	if (
		classList.contains("overflow-auto") ||
		classList.contains("overflow-y-auto") ||
		classList.contains("overflow-scroll") ||
		classList.contains("overflow-y-scroll")
	) {
		return true;
	}
	const inlineStyle = (node as HTMLElement).style;
	return Boolean(
		inlineStyle && (inlineStyle.overflow || inlineStyle.overflowY),
	);
}

// Only a held reader can claim layout motion. Shrink must make the previous
// position impossible AND leave us at the new limit. Even one pixel back
// inside the range belongs to the reader. Away from the top wall, Blink's
// `overflow-anchor: auto` shifts `scrollTop` by `+growth` on prepend.
function rangeShift(previous: ScrollPosition, range: number, fromTop: number) {
	const growth = range - previous.range;
	if (growth < 0 && previous.fromTop > range && fromTop === range)
		return "clamp";
	if (!growth || Math.abs(growth - (fromTop - previous.fromTop)) > 1)
		return null;
	// Matching deltas alone are ambiguous. Only the same row at the same
	// screen position can confirm an overflow-anchor translation.
	return "translation";
}

/** How long a scrollbar drag's attribution window outlives its `pointerup`. */
const DRAG_TAIL_MS = 120;

/**
 * Frames a widen waits for React to commit before it settles anyway.
 *
 * Eight frames is ~130ms at 60Hz — an order of magnitude more than the one or
 * two frames a `setState` needs, and short enough that a stall cannot leave the
 * pump wedged. Exceeding it settles on a possibly-stale `hiddenRows`, which
 * costs at most one redundant decision: the next real gesture re-measures from
 * the DOM, so the error does not accumulate.
 */
const COMMIT_WAIT_FRAMES = 8;

export type ScrollPagingOptions = {
	/** The scroll container (normal top-down `flex-col`). */
	containerRef: RefObject<HTMLDivElement>;
	/** The host's existing Jump to latest command, if this pane has one. */
	onJumpToLatest?: () => void;
	/**
	 * Whether a fresh mount or view switch opens pinned to the live tail.
	 * Defaults to `true`; pass `false` when restoring a scrolled-up reading
	 * position (`restoredScroll?.pinned === false`).
	 */
	startPinned?: boolean;
	/** The fixed history box, excluded from the one-screen threshold. */
	startSlotRef?: RefObject<HTMLDivElement>;
	/** False for a stale paint, navigation mismatch, or newly admitted send. */
	startMarkerEnabled?: boolean;
	/** Cached rows already had a box; their first authoritative paint must retain it. */
	cachedStartReserve?: boolean;
	/**
	 * Identity of the conversation on screen. Any change discards the latch, the
	 * retained demand, the anchor and the chain budgets — clause H: a session
	 * switch is not a scroll gesture and must inherit nothing from one.
	 */
	sessionKey: string | null;
	/** A view-only clear invalidates the old pump and its opening opportunity. */
	viewEpoch: number;
	/** The pane knows when it can speak, and when an opening must not auto-fill. */
	openingPresentation: "pending" | "ready" | "skip";
	/** Rows the render window is holding back. */
	hiddenRows: number;
	/** Durable pages remain on the backend. */
	hasMore: boolean;
	/**
	 * Whether the conversation's history has been READ — `use-canonical-session`'s
	 * `hydrated`, the proof that the transcript can speak about this
	 * conversation at all.
	 *
	 * WHAT IT GATES (remote-load-hydration): the `exhausted` arm, i.e. the "Start
	 * of conversation" statement. `hasMore: false` on its own is the cursor's
	 * opinion, and it is wrong exactly when the read that produced it could not
	 * see the conversation — a stored remote session's cold open gets an empty
	 * page from a facade with no owner, which the session hook refuses to count
	 * as proof. Rendering that as the conversation's end is the defect this input
	 * exists to remove: unproven hydration gets the loading paint while a read is
	 * out and the retry-able "not loaded" arm otherwise, never the end copy. A
	 * genuinely hydrated end still states itself.
	 *
	 * REQUIRED rather than defaulted, unlike `olderFailed`: a silent default here
	 * would decide the one claim this fact exists to police. The callers with no
	 * hydration concept pass their own answer (the transcript passes the session
	 * view's `hydrated`; direct mounts state theirs).
	 */
	hydrationProven: boolean;
	/**
	 * Whether a history read is OUT for this session — the session view's
	 * `historyReadPending`, true for exactly the span a `reconcileTail` walk is
	 * in flight (remote-load-hydration, UX round 1 U1).
	 *
	 * WHAT IT GATES: the `unproven` arm's own press. The arm's "Try again" fires
	 * the same read the cold open fires, and without this it repainted a
	 * byte-identical row for the read's whole duration — a press that costs the
	 * reader nothing to repeat and tells them nothing, which is the one moment
	 * this whole change exists to serve. While the read is out the unproven arm
	 * paints the sibling `loading` row ("Loading earlier messages"), which is
	 * also the double-press guard's visible half (the session hook refuses to
	 * fire a second walk while one is out). When the read settles still unproven
	 * the arm states the fact again; a proven read moves it to the end copy.
	 *
	 * REQUIRED, like `hydrationProven` and for the same reason: a default would
	 * decide the one acknowledgment this input exists to carry. Callers with no
	 * owed page pass `false` (nothing is ever loading for them).
	 */
	historyReadPending: boolean;
	/** Reveal the next batch of already-fetched rows. Synchronous and free. */
	onWiden: () => void;
	/**
	 * Fetch the next durable page. Resolves `true` when a page was applied and
	 * `false` when the request failed, which is the signal the bounded-retry
	 * rule needs; it never rejects.
	 */
	onLoadOlder: () => Promise<boolean>;
	/**
	 * The outcome-aware form of `onLoadOlder`. When present it is what the pump
	 * calls, and it can tell a FAILURE from a lost race: `failed` counts toward
	 * the automatic budget, `stale` and `nothing-to-load` do not (`noteAborted`),
	 * and `applied` settles. Optional so a caller that only has the boolean (the
	 * child reader's preview, the stories) keeps working; the boolean form maps
	 * `false` to a failure exactly as it always did.
	 */
	onLoadOlderOutcome?: () => Promise<LoadOlderOutcome>;
	/**
	 * The last "load earlier" ask failed and nothing has been applied since, as
	 * the SESSION HOOK reports it (`CanonicalSessionView.olderFailed`). The failed
	 * row has one owner, and this is not it: the pump used to keep its own copy,
	 * which only saw its own asks and mistook a lost race for a failure. Optional
	 * and false by default so the stories that build these props keep type-checking.
	 */
	olderFailed?: boolean;
	/** A page fetch is in flight, as the session hook sees it. */
	loadingOlder: boolean;
	/**
	 * Rows currently mounted. Drives the pre-paint anchor correction: it changes
	 * exactly when a reveal lands, which is when the reader would otherwise see
	 * the content jump.
	 */
	rowCount: number;
	/**
	 * Rows the reader can actually SEE right now — the count `widenTarget`
	 * searches against (`turn-collapse-model.ts: paintedRows`), sampled through
	 * the transcript's own collapse inputs rather than re-derived here.
	 *
	 * It is the ONE currency a settle is judged in, and it is read through BOTH
	 * doors: a local widen reveals rows the transcript already had, so the
	 * anchor-drift proxy can never say whether a widen showed the reader
	 * anything, while this count can.
	 *
	 * OPTIONAL on purpose. A caller with no collapse model to derive it from (a
	 * surface that reveals rows without collapsing any) simply leaves it out, and
	 * the settle falls back to the proxy — which is the same "not measured"
	 * signal `noteSettled`'s `paintedDelta: null` already means, not a second
	 * mode. Omitting it is how such a caller says it has nothing better to offer
	 * than the proxy, not a silent way to opt out of the invariant.
	 *
	 * NO CALLER OMITS IT TODAY (agent review round 1, M2): this hook's only
	 * caller is `canonical-transcript.tsx`, and the child reader renders that same
	 * `CanonicalTranscript`, so every production settle arrives with a painted
	 * count and the proxy is a fallback with no production path. It stays optional
	 * for the surface described above, not because one exists.
	 */
	paintedRows?: () => number;
	/**
	 * Changes when the observed content node appears or is replaced, so the
	 * ResizeObserver re-attaches deterministically rather than incidentally.
	 */
	contentKey: string | number;
	/**
	 * The synthetic send floor currently applied to the transcript column
	 * (`style.minHeight = calc(75% + top)`), as the transcript's own floor ref
	 * holds it: `{ top }` while active, `null` otherwise. The floor is empty
	 * padding below the last row, NOT content — the start slot's `tall` test
	 * reads it so the first overflow the floor creates does not un-hide the slot
	 * above the rows and drop the whole conversation for the frames until the
	 * floor and scrollTop re-sync (operator report 2026-12-30, form 1; agent
	 * review round 1 D2/L5).
	 */
	sendFloor?: { readonly current: { readonly top: number } | null };
	/**
	 * Defer THIS mount's first forced-geometry work (the session reset's offset
	 * baseline and the opening tail snap) out of the mount commit's task into the
	 * next animation frame. A traced conversation switch sets it: that commit is
	 * the click task the snapshot IPC waits behind, and a rAF callback still runs
	 * BEFORE that frame's style/layout/paint, so the first painted frame keeps
	 * the tail position. Later effect runs in the same pane stay synchronous.
	 */
	deferMountLayout?: boolean;
};

type DisclosureOwner = string | HTMLButtonElement;

export type ScrollPagingHandle = {
	/** Suspend before expansion; reclaim only after the matching close has laid out. */
	disclosurePin: (
		owner: DisclosureOwner,
		open: boolean,
		exiting?: Element | null,
	) => void;
	layout: import("./transcript-scroll-layout").ScrollLayoutCoordinator;
	/** What the top slot should render. */
	slotState: OlderHistoryState;
	showConversationStart: boolean;
	compactStartSlot: boolean;
	/**
	 * The affordance's activation: an explicit ask. It re-arms the clamp latch,
	 * forgives the failure budget, and bypasses both the prefetch zone and the
	 * settle debounce, because a reader who clicked is not making a prediction
	 * about where they are.
	 */
	requestOlder: () => void;
	/**
	 * Whether the automatic COMPLETION WALK may ask for a page right now
	 * (loader-continuity 1b, design spec section 7 clause b): the reader is
	 * following the tail AND has given the pointer no reason to be answered —
	 * no input for `SETTLE_MS` — AND the pane is actually following that tail
	 * (`followingTail` in this module's own terms).
	 *
	 * WHY IT LIVES HERE. The walk is the one ask with no gesture behind it, so
	 * it has to be authorised by the reader's POSITION rather than by their
	 * demand, and the position is this module's: `followingTail` and the input
	 * clock are derived from one number (`scrollTop`) and one ref
	 * (`state.lastInputAt`), and a second copy of that derivation in the
	 * transcript is exactly the "two authorities" this change removes. Read at
	 * the MOMENT OF THE ASK rather than from a render-time snapshot: a
	 * `followingTail` captured one commit ago would authorise a page the reader
	 * has since scrolled away from.
	 *
	 * A tail-following reader is `scrollable` by construction, so the walk
	 * cannot fire on the unscrollable pane the reveal chain (clause L) owns:
	 * that pane has `scrollTop === 0`, which IS the tail, and the two would
	 * otherwise both be asking.
	 */
	mayAutoWalk: () => boolean;
	/**
	 * Whether the reader is at the tail RIGHT NOW, without the input clock.
	 *
	 * `mayAutoWalk` answers two questions at once — "has the reader been quiet for
	 * `SETTLE_MS`" AND "are they at the tail" — and its callers sometimes need to
	 * tell them apart. The completion walk's settle wake does (agent review round 2,
	 * R2-1): it exists for the case where THE CLOCK is the only missing clause, and
	 * a walk that is off the tail must wait for a real transition rather than re-arm
	 * a timer forever against a clause nothing will change. Reading the tail half
	 * alone is what makes "the clock is the only thing left" decidable.
	 */
	followingTail: () => boolean;
	/** Let the existing scroll owner apply a measured change above the prompt. */
	syncTailLayout: (promptShift?: number) => void;
	/**
	 * Acknowledge a write to the scroller's offset that THIS HOOK did not make,
	 * so the `scroll` event it fires is read as our own motion rather than as
	 * reader input (clause A).
	 *
	 * WHY A CALLER NEEDS THIS AT ALL. `onScroll` cannot tell a writer from a
	 * reader: it reads the offset this module's own corrections (and now its
	 * callers) leave behind, and treats every other `scroll` as the reader's or
	 * the browser's. A write from outside (the transcript's press-anchor
	 * correction, U1 of #708) carries a `scroll` event that the handler takes the
	 * reader path for — and a BAR PRESS has
	 * `onPointerDown` on this scroller, so `dragUntil` is open and the handler
	 * does more than re-read the hold: it calls `input(moved > 0 ? "up" : "down",
	 * ...)`, recording a correction as the reader dragging older-ward and arming
	 * a paging demand no gesture asked for (review round 2, MINOR-3).
	 *
	 * WHAT IS ACKNOWLEDGED IS THE OFFSET, NOT A COUNT (agent review round 3, R3-1),
	 * so two of our writes coalescing into one frame cannot leave a claim behind
	 * for the reader's next scroll to be swallowed by. A write clamped at either
	 * end of the scroller's range (or one that lands on the number already there)
	 * moves nothing and emits no `scroll` event, so it is not claimed at all.
	 * Callers pass the offset around the assignment, so neither rule can be
	 * forgotten at a call site: the caller writes
	 *
	 * ```ts
	 * const before = region.scrollTop;
	 * region.scrollTop += delta;
	 * acknowledgeOwnWrite(before, region.scrollTop);
	 * ```
	 */
	acknowledgeOwnWrite: (before: number, after: number) => void;
};

/**
 * The rows a reveal PAINTED, for the settle — or `null` when the caller has no
 * painted-row accessor to difference, which is `noteSettled`'s own "not measured"
 * signal and puts the settle back on the anchor-displacement proxy.
 *
 * Both doors call this with the sample they took at dispatch, so the page's and
 * the widen's settle cannot be judged in different currencies. Clamped at zero
 * for the same reason `anchorDrift`'s positive part is: a reveal that lost rows
 * must not read as growth.
 */
const paintDelta = (
	sample: number | null,
	read: (() => number) | undefined,
): number | null =>
	sample === null || !read ? null : Math.max(0, read() - sample);

const onPixelGrid = (top: number, scale: number) =>
	Number.isInteger(top) && Number.isInteger(top * scale);

/**
 * Also stay strictly inside the device pixel. A float32 conversion at large
 * offsets can round an apparent interior point to a tie, or erase the move
 * itself and teach a false no-op. Require exact targets on both paths.
 */
function interiorDeviceStep(before: number, target: number, scale: number) {
	return (
		scale > 0 &&
		Math.fround(scale) === scale &&
		onPixelGrid(before, scale) &&
		(target - before) * scale < 0.5 &&
		Math.fround(target) === target &&
		Math.fround(target * scale) === target * scale
	);
}

/**
 * Whether the mounted transcript is tall enough that the start slot must stop
 * being hidden (`compactStartSlot`). The plain test is the scroller's overflow
 * minus the slot's own reserve — the reserve alone must not make a one-screen
 * transcript eligible.
 *
 * THE SEND FLOOR IS NOT CONTENT: while the transcript pads a freshly sent
 * prompt with `column.style.minHeight = calc(75% + top)`, a short conversation
 * overflows the scroller for the first time. Counting that overflow un-hides
 * the 44px slot ABOVE the rows for the frames until the floor re-syncs and
 * scrollTop catches up — the whole conversation drops and returns (operator
 * report 2026-12-30, form 1; agent review round 1 D2/L5). When a floor is set
 * and the rows themselves end inside one screen, the slot stays compact.
 */
export function startSlotTall(
	el: HTMLElement,
	slot: HTMLElement | null | undefined,
	floor: { readonly top: number } | null,
): boolean {
	const slotHeight = slot?.offsetHeight ?? 0;
	const overflow = el.scrollHeight - el.clientHeight - slotHeight;
	if (overflow <= 1) return false;
	if (!floor) return true;
	const content = el.querySelector<HTMLElement>("[data-lo-transcript-content]");
	if (!content || !content.style.minHeight) return true;
	const box = content.getBoundingClientRect();
	let bottom = box.top;
	for (const child of content.children) {
		const rect = child.getBoundingClientRect();
		if (rect.bottom > bottom) bottom = rect.bottom;
	}
	return bottom - box.top > el.clientHeight + slotHeight + 1;
}

export function useScrollPaging({
	containerRef,
	onJumpToLatest,
	startPinned = true,
	startSlotRef,
	startMarkerEnabled = false,
	cachedStartReserve = false,
	sessionKey,
	viewEpoch,
	openingPresentation,
	hiddenRows,
	hasMore,
	hydrationProven,
	historyReadPending,
	onWiden,
	onLoadOlder,
	onLoadOlderOutcome,
	olderFailed = false,
	loadingOlder,
	contentKey,
	rowCount,
	paintedRows,
	sendFloor,
	deferMountLayout = false,
}: ScrollPagingOptions): ScrollPagingHandle {
	const state = useRef<PagingState>(initialPagingState());
	// Bumped by the session-change reset below; see the guard on the ask's outcome.
	const sessionEpoch = useRef(0);
	// Committed backfill eligibility (`openingPresentation === "ready"` with
	// proven, non-pending, non-failed rows). Updated in `useLayoutEffect` so an
	// abandoned render never starts backfill.
	const backfillReady = useRef(false);
	// Anti-spin episode ledger: when a backfill episode ends while still
	// underfilled (hit budget, failed, or aborted), record the geometry so
	// unchanged renders do not spin. Cleared as soon as geometry shrinks, the
	// viewport grows, history appears, failure clears, or the view resets.
	const backfillStoppedAt = useRef<{
		clientHeight: number;
		scrollHeight: number;
		hiddenRows: number;
		hasMore: boolean;
	} | null>(null);
	// The slot's rendered state is the only thing this hook publishes, so it is
	// the only thing that re-renders the transcript. Everything else lives in
	// refs: a demand arming or a settle timer firing must not repaint a list
	// that repaints per token already.
	// No `failed` state of its own: see `olderFailed`. The pump's own `failures`
	// counter (rule G, the automatic retry budget) stays in the policy state.
	/*
	 * Whether the pump is between dispatching a reveal and the reader being able
	 * to see it — the same fact the policy holds in `busy` and `pageWidenOwed`,
	 * mirrored into React state because one surface READS it: the top slot.
	 *
	 * Why the slot needs it (design round 1 D1-3, UX round 1 U1-2). Measured on
	 * the real surface, one flick painted the row four times in 1.34s:
	 *
	 *   "40 earlier messages above - scroll up to load" -> "Load earlier messages"
	 *   -> "Loading earlier messages" -> "100 earlier messages above - scroll up
	 *   to load" -> "40 earlier messages above - scroll up to load"
	 *
	 * (The windowed sentence carries no count any more — design round 1, D1 of the
	 * loader-continuity remediation — so the two counting strings below are what
	 * the row then read, not what it reads now.)
	 *
	 * The two sentences in the middle of that are the pre-fix instruction this
	 * whole change exists to remove, painted at a reader who is pinned at the hard
	 * top mid-push and can act on neither: they say "scroll up to load" while the
	 * app is loading exactly that, and the same sentence reappears 105ms later
	 * with a different count. Holding the loading paint for as long as a reveal is
	 * in flight OR owed leaves one statement per act and hands the reader the
	 * count only once it is the count they can see.
	 *
	 * It is a mirror, not a second state machine: it is written in exactly one
	 * place (the pump, from the decisions the policy just returned) and every
	 * value it takes is derived from `busy`/`pageWidenOwed`.
	 */
	const [revealInFlight, setRevealInFlight] = useState(false);
	/*
	 * Whether a reveal the reader COULD SEE has landed SINCE the last failure,
	 * which supersedes a standing `olderFailed` row (agent review round 1, M3).
	 *
	 * THE PROBLEM IT CLOSES. `olderFailed` is set by any failed ask and cleared
	 * only by an applied one (`use-canonical-session.ts`), and `slotState` lets it
	 * outrank `windowed`/`idle` unconditionally (design §1.5 D4/D9). So one
	 * transient blip left "Could not load earlier messages - Try again" painted
	 * for the rest of the session, even while later LOCAL widens were revealing
	 * rows the reader could already see: the row described a past blip rather
	 * than the present, and stopped telling the reader that scrolling still works.
	 *
	 * WHY IT LIVES HERE AND NOT UPSTREAM. A local widen never reaches the
	 * session's loader, so the session cannot know one succeeded; this hook is the
	 * only place that observes the settle. It does not re-derive "the reader saw
	 * it": it reads the policy's own verdict off the settled state
	 * (`chainInvisible === 0`), so there is still ONE counting path. The row's
	 * state is the slot's to compose, and this is one more input to that
	 * composition - `olderFailed` keeps its single writer upstream.
	 *
	 * IT IS NOT A FORGIVENESS. The backend may still be down: this only stops the
	 * row from over-claiming while rows are on screen. When the local window runs
	 * out the pump asks again, that ask fails, `noteFailed` fires and the flag is
	 * cleared - so the failed row returns with the failure that is actually
	 * current.
	 *
	 * THE DESIGN ROUND SHOULD JUDGE whether a visible local reveal ought to clear
	 * the failed row at all, or whether the row should instead keep a softer form
	 * of the failure while local rows are still available; the behaviour is
	 * defensible (the row states what is true now) but it is a UX call, not a
	 * mechanical one.
	 */
	const [failureSuperseded, setFailureSuperseded] = useState(false);

	// Monotonic commit counter bumped in `useLayoutEffect` whenever row count,
	// hidden count, or `hasMore` commits. Lets `awaitLanding` settle on the first
	// real post-load commit even when `snapWindowToRunBoundary` absorbs the entire
	// landed page (`hiddenRows === 0`), avoiding an 8-rAF (~167 ms/page) stall.
	const commitSeq = useRef(0);
	/*
	 * THE MOUNT'S DEFERRED GEOMETRY (`deferMountLayout`, a traced switch mount).
	 * Both fragments below are queued onto ONE animation frame: the first drains
	 * them at the start of the next frame, before that frame would paint, so the
	 * layout read/write they perform is not forced inside the mount commit's
	 * task (the click task, which the snapshot IPC waited behind). The flag is
	 * spent after the mount commit's own effect run; every later run of either
	 * effect is synchronous, exactly as before.
	 */
	const deferMountGeometry = useRef(deferMountLayout === true);
	/*
	 * THE OTHER TWO MOUNT GEOMETRY READS (perf/post-routed-work). The click task's
	 * post-`routed` layout and passive effects used to read layout twice more: the
	 * reserve effect's `refresh()` (the scroller's clientHeight and the start
	 * slot's scroll extent/rects, in the layout phase) and the scroll-listener
	 * effect's initial `distanceFromTop()` baseline (in the passive flush). Both
	 * forced a synchronous style/layout of the rows the click commit had just
	 * written, in the very task the open trace's `taskEnd` measures. Each is now
	 * queued onto the same mount frame `deferToMountFrame` already drains at the
	 * start of the next frame, before that frame paints - the baseline after the
	 * restore, both in the frame whose own layout the tail snap pays for anyway.
	 * Spent on the first run of each effect; every later run stays synchronous.
	 */
	const deferReserveMount = useRef(deferMountLayout === true);
	const deferListenerBaseline = useRef(deferMountLayout === true);
	const deferredMountWork = useRef<Array<() => void>>([]);
	const mountFrame = useRef<number | null>(null);
	const deferToMountFrame = useCallback((work: () => void) => {
		if (typeof requestAnimationFrame !== "function") {
			work();
			return;
		}
		deferredMountWork.current.push(work);
		if (mountFrame.current !== null) return;
		mountFrame.current = requestAnimationFrame(() => {
			mountFrame.current = null;
			const queued = deferredMountWork.current.splice(0);
			for (const run of queued) run();
		});
	}, []);
	useEffect(
		() => () => {
			if (
				mountFrame.current !== null &&
				typeof cancelAnimationFrame === "function"
			)
				cancelAnimationFrame(mountFrame.current);
			mountFrame.current = null;
			deferredMountWork.current = [];
		},
		[],
	);

	// Latest values for the rAF pump, which must not be re-created per render.
	const live = useRef({
		hiddenRows,
		hasMore,
		hydrationProven,
		loadingOlder,
		onWiden,
		onLoadOlder,
		onLoadOlderOutcome,
		paintedRows,
		commitSeq: 0,
	});
	live.current = {
		hiddenRows,
		hasMore,
		hydrationProven,
		loadingOlder,
		onWiden,
		onLoadOlder,
		onLoadOlderOutcome,
		paintedRows,
		commitSeq: commitSeq.current,
	};

	const anchor = useRef<{
		sample: AnchorSample | null;
		until: number;
		inputRevision: number;
	}>({ sample: null, until: 0, inputRevision: 0 });
	/*
	 * THE TOP VISIBLE ROW AS IT SAT AT THE LAST TAIL WRITE.
	 *
	 * A pinned reader's offset can move without the reader: the browser's scroll
	 * anchoring lowers `scrollTop` to absorb a reflow above the viewport, and
	 * that reflow may also leave the range longer than before (a fold closing
	 * above a streaming tail). The offset alone is then the same shape as a
	 * reader departing, but the ROW does not move on screen for layout, while a
	 * real reader scroll moves it by the same delta they travelled. Sample the
	 * anchor when a tail write lands so `writeLayout` can ask that question
	 * (2026-12-23: a 6px layout drop inside a +124px chunk was misread as a
	 * departure, lost the tail pin and then paid one forced layout read per
	 * streaming commit for the rest of the turn).
	 */
	const tailAnchor = useRef<AnchorSample | null>(null);
	/*
	 * The offset our own write of `scrollTop` produced, or null. The `scroll`
	 * event that write fires is our own motion and must never be attributed to
	 * the reader (clause A).
	 *
	 * AN OFFSET, NOT A COUNT (agent review round 3, R3-1). A count is consumed one
	 * event at a time, so two of our writes coalescing into ONE frame - the hook's
	 * own `correctAnchor` and the transcript's press-anchor write land in the same
	 * layout phase - left a residue that swallowed the reader's NEXT genuine
	 * scroll: MINOR-3 mirrored, and a swallowed scroll is the failure this lane
	 * exists to remove. The offset cannot leave that residue: the pair's second
	 * write simply overwrites the first, and the one event the browser emits for
	 * the pair matches it.
	 *
	 * Consumed on the FIRST scroll event to arrive, whether or not the offsets
	 * match. Our write happens in the layout phase and the browser queues its
	 * event before any reader input can be processed, so that event IS ours; if
	 * the offsets disagree (a browser clamp we did not predict) the event is
	 * treated as the reader's motion rather than silently absorbed, which is the
	 * honest reading and leaves nothing pending.
	 */
	const ownWritePosition = useRef<number | null>(null);
	// Authoritative tail-pinning state on the normal top-down `flex-col` axis.
	// Single source of truth exposed via `layout.following()`.
	const pinnedRef = useRef(startPinned);
	const suspendedPin = useRef<{
		owner: DisclosureOwner;
		revision: number;
		exit?: MutationObserver;
	} | null>(null);
	const clearSuspendedPin = useCallback(() => {
		suspendedPin.current?.exit?.disconnect();
		suspendedPin.current = null;
	}, []);
	// Last `scrollTop` and scroll range written or observed by this hook, so
	// `ResizeObserver` and pre-paint effects detect an upward compositor scroll
	// ahead of passive input delivery, and `onScroll` distinguishes genuine
	// downward travel toward the tail from an `overflow-anchor` prepend shift.
	const lastObservedTop = useRef(0);
	const lastObservedRange = useRef(0);
	// Last real reader scroll direction ("up" | "down" | null). Re-pinning on
	// settle within `TAIL_EPS_PX` is allowed only after downward travel, never
	// after an upward 1..24px departure from the tail.
	const lastReaderDirection = useRef<"up" | "down" | null>(null);
	const [atVisitedStart, setAtVisitedStart] = useState(false);
	const visitedStart = useRef(false);
	const visitEnabled = useRef(false);
	const startVisit = useRef<{
		fromTop: number;
		clientHeight: number;
		scrollHeight: number;
		at: number;
		source: "gesture" | "key" | "drag";
		moved: boolean;
	} | null>(null);
	const publishStart = useCallback((visible: boolean) => {
		if (visible === visitedStart.current) return;
		visitedStart.current = visible;
		setAtVisitedStart(visible);
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: arrival belongs to this exact view, not just this reused scroller
	useLayoutEffect(() => {
		visitEnabled.current = startMarkerEnabled;
		startVisit.current = null;
		publishStart(false);
	}, [startMarkerEnabled, sessionKey, viewEpoch, publishStart]);
	/*
	 * The same acknowledgement, offered to a caller that writes the offset itself
	 * (the transcript's press-anchor correction). `before` is read for the clamp
	 * rule: a write the browser leaves at its old value emits no event at all, so
	 * claiming it would leave the claim pending for the reader's next scroll.
	 */
	const acknowledgeOwnWrite = useCallback(
		(before: number, after: number) => {
			lastObservedTop.current = after;
			const currentEl = containerRef.current;
			if (currentEl) lastObservedRange.current = scrollRange(currentEl);
			if (after === before) return;
			ownWritePosition.current = after;
			if (travel.current.at !== 0) {
				travel.current.fromTop = Math.max(
					0,
					travel.current.fromTop + (after - before),
				);
			}
			const motion = nativeScroll.current;
			if (motion) {
				motion.fromTop = Math.max(0, after);
				const el = containerRef.current;
				if (el) motion.range = scrollRange(el);
			}
			const pending = startVisit.current;
			// A correction can share its scroll event with native motion before
			// ResizeObserver runs. Baseline the written offset and its extent together
			// so only travel beyond the correction can count toward a visit.
			if (pending?.source === "gesture") startVisit.current = null;
			else if (pending) {
				const el = containerRef.current;
				if (el) {
					pending.clientHeight = el.clientHeight;
					pending.scrollHeight = el.scrollHeight;
				}
				pending.fromTop = Math.max(0, after);
				pending.moved = false;
			}
		},
		[containerRef],
	);
	/*
	 * The reader's own motion, as the SCROLLER reported it at the last input.
	 *
	 * Measured from the offsets rather than from `deltaY`, because a wheel delta
	 * is device-scaled and a trackpad's is a lie: the same gesture reports
	 * different numbers on different hardware and neither number says how far the
	 * content actually moved. `at: 0` means "no input yet", which is what makes
	 * the first input carry no travel — there is no previous sample to difference
	 * it against, and inventing one (the reader's distance from the top, say)
	 * would report a flick's worth of travel for a reader who has only just put
	 * their fingers on the pad.
	 */
	const travel = useRef({
		fromTop: 0,
		at: 0,
		extent: 0,
		clamped: false,
		revision: 0,
	});
	const pump = useRef<number>(0);
	const settleTimer = useRef<number>(0);
	/**
	 * Reader-scroll settle, after which the standing hold re-reads the
	 * reader's place (`refreshReaderHold`). Debounced because a sample taken
	 * mid-gesture is a position the reader is still leaving.
	 */
	const scrollSettle = useRef<number>(0);
	const scrollSettleArmedAt = useRef<number>(0);
	const scrollSettleDelay = useRef<number>(0);
	const scrollSettleLastArmAt = useRef<number>(0);
	// Only a scroll (not a queued scrollend) can prove movement. A busy
	// streaming commit can outlast the debounce between keyboard frames;
	// free gestures may also resume after a scrollend, without new input.
	const nativeScroll = useRef<{
		phase: "waiting" | "moving" | "idle";
		source: "key" | "wheel" | "touch" | "drag" | "scroll";
		lastStepAt: number;
		// Keys animate to a target. Free gestures can reverse between events.
		// On the normal top-down axis, `-1` moves up (toward 0) and `+1` moves down (toward tail).
		direction: 1 | -1 | 0;
		fromTop: number;
		range: number;
		/** scrollend beat the virtual refill; no visible record to hold yet. */
		awaitingLanding?: boolean;
		/** Native travel already applied before an acknowledged layout write. */
		pendingStep?: number;
	} | null>(null);
	// Space, the scrollbar and ordinary scroll events can move a restored
	// reader without a wheel pulse. Watch the offset, not a paging demand.
	const watchOffset = useCallback(
		(el: HTMLDivElement, fromTop: number, preReadRange?: number) => {
			nativeScroll.current ??= {
				source: "scroll",
				phase: "idle",
				direction: 0,
				lastStepAt: performance.now(),
				fromTop,
				range: preReadRange ?? scrollRange(el),
			};
			return nativeScroll.current;
		},
		[],
	);
	/**
	 * True while a scroll-to-tail flight (`scroll-to-tail.ts`) is moving this
	 * scroller. Every hold path stands down for its duration: the flight writes
	 * `scrollTop` each frame, so any sample taken now is a position the reader is
	 * passing through, and a correction toward it is a backward jump the next
	 * frame happens to overwrite (UX measured -670 -> -8270 mid-flight, PR #2068
	 * R1-2/U1). The two arms that re-armed it were a settle timer still pending
	 * from the reader's last scroll and a scroll event the single own-write slot
	 * could not claim (the browser's anchoring shift, -661 vs our -606).
	 */
	const flying = useRef(false);
	const shiftEcho = useRef<((delta: number) => void) | undefined>(undefined);
	const reserveLocked = useRef(false);
	const reserveView = useRef({ sessionKey, viewEpoch, cached: false });
	const [compactStartSlot, setCompactStartSlot] = useState(false);

	const observeStart = useCallback(
		(
			el: HTMLDivElement,
			fromTop: number,
			motion: "scroll" | "resize" | "layout",
			preRead?: Pick<ScrollMetrics, "clientHeight" | "scrollHeight">,
		) => {
			const pending = startVisit.current;
			if (!pending && !visitedStart.current) return;
			const clientHeight = preRead ? preRead.clientHeight : el.clientHeight;
			const scrollHeight = preRead ? preRead.scrollHeight : el.scrollHeight;
			const slot = startSlotRef?.current;
			const overflow = scrollHeight - clientHeight;
			// Chromium rounds the extent to CSS pixels; scrollTop can be fractional.
			// Don't let the 44px reserve alone make a one-screen transcript eligible.
			const reserve = slot?.offsetHeight ?? 0;
			const canVisit =
				clientHeight > 0 && reserve > 0 && overflow - reserve > 1;
			const atTop = canVisit && fromTop <= 1;
			if (!atTop) publishStart(false);
			if (!pending) return;
			const resized =
				pending.clientHeight !== clientHeight ||
				pending.scrollHeight !== scrollHeight;
			if (resized || motion === "layout") {
				// A reveal or a correction changes the measuring point, not the
				// reader's intent. Keep a held drag or native key animation alive,
				// but require actual travel from the new baseline.
				if (pending.source === "gesture") startVisit.current = null;
				else
					Object.assign(pending, {
						fromTop,
						clientHeight,
						scrollHeight,
						moved: false,
					});
				return;
			}
			if (motion !== "scroll" || fromTop === pending.fromTop) return;
			// Moving downward (away from the oldest row) increases `fromTop`.
			if (fromTop > pending.fromTop) {
				if (pending.source === "drag") pending.fromTop = fromTop;
				else startVisit.current = null;
				return;
			}
			pending.fromTop = fromTop;
			if (!canVisit) return;
			pending.moved = true;
			pending.at = performance.now();
			// A render-window clamp is not proof of arrival. Do not let a visit
			// there become visible just because the last page commits next.
			const history = live.current;
			if (
				atTop &&
				history.hydrationProven &&
				!history.hasMore &&
				history.hiddenRows === 0
			) {
				if (pending.source !== "drag") startVisit.current = null;
				publishStart(true);
			}
		},
		[publishStart, startSlotRef],
	);

	// The backfill pump can run before the scroll event, just like a tail write.
	// Distinguish a real departure from growth below a follower or a layout clamp.
	const departedTail = useCallback(
		(top: number, range: number) =>
			top < lastObservedTop.current - 0.5 &&
			top < range - 0.5 &&
			range >= lastObservedRange.current - 0.5,
		[],
	);

	/** The scroller's geometry, in the terms the policy is written in. */
	const measure = useCallback(
		(preRead?: ScrollMetrics): PagingGeometry | null => {
			const el = containerRef.current;
			if (!el) return null;
			const scrollTop = preRead ? preRead.scrollTop : el.scrollTop;
			const scrollHeight = preRead ? preRead.scrollHeight : el.scrollHeight;
			const clientHeight = preRead ? preRead.clientHeight : el.clientHeight;
			// Normal top-down `flex-col`: `scrollTop` runs from 0 at the oldest row
			// to `overflowPx` at the live tail.
			const overflowPx = Math.max(0, scrollHeight - clientHeight);
			const fromTop = Math.max(0, scrollTop);
			const fromTail = Math.max(0, overflowPx - scrollTop);
			return {
				distanceFromTopPx: fromTop,
				clientHeight,
				hiddenRows: live.current.hiddenRows,
				hasMore: live.current.hasMore,
				scrollable: overflowPx > 1,
				underfilled:
					clientHeight > 0 && overflowPx < backfillOverflowPx(clientHeight),
				// The pin is the authority: a follower whose extent just grew is still
				// following in the frame before the observer carries them. Inside the
				// epsilon an unpinned reader is still "at the tail" for paging, which
				// must not buy history for someone reading the newest rows.
				followingTail:
					fromTail <= TAIL_EPS_PX ||
					(pinnedRef.current && !departedTail(fromTop, overflowPx)),
			};
		},
		[containerRef, departedTail],
	);

	/**
	 * The row occupying the top of the viewport, by backend id, with its offset.
	 *
	 * Identity rather than index because the whole point of the measurement is
	 * to survive rows being inserted above it, which renumbers every index. The
	 * rows already carry `data-record-id`, so nothing new is minted for this.
	 */
	const sampleAnchor = useCallback(
		(survives?: AnchorFilter): AnchorSample | null => {
			const el = containerRef.current;
			if (!el) return null;
			const { top, bottom } = el.getBoundingClientRect();
			const rows = el.querySelectorAll<HTMLElement>(
				"[data-record-id], [data-lo-layout-anchor]",
			);
			let start = 0;
			if (rows.length > 8) {
				// Rows inside the normal-flow transcript column are vertically monotonic;
				// binary search cuts `getBoundingClientRect` reads from O(N) to O(log N).
				let lo = 0;
				let hi = rows.length;
				while (lo < hi) {
					const mid = (lo + hi) >>> 1;
					if (measureRow(rows[mid]).rect.bottom <= top) lo = mid + 1;
					else hi = mid;
				}
				start = lo;
			}
			for (let i = start; i < rows.length; i += 1) {
				const row = rows[i];
				const { rect, point } = measureRow(row);
				// The first row whose BOTTOM is still below the viewport top: the row
				// the reader is actually looking at, including one scrolled halfway off.
				// A large step can land entirely inside a spacer before the window's
				// next frame. The first mounted row below it isn't the landing.
				if (rect.top >= bottom) break;
				if (rect.bottom > top) {
					// The old slice can still cover the *bottom* of the viewport.
					// If a spacer precedes that row and covers the top, wait for
					// the real top record rather than leasing the half-visible slice.
					if (rect.top > top && nativeScroll.current) {
						const previous = row.closest(
							"[data-lo-entry-key]",
						)?.previousElementSibling;
						if (
							previous &&
							!previous.hasAttribute("data-lo-entry-key") &&
							previous.getBoundingClientRect().bottom > top
						)
							return null;
					}
					const id = row.dataset.recordId ?? row.dataset.loLayoutAnchor;
					// A widened fold can replace both the slot and its header id.
					// Stay inside the old viewport and take the next exposed row.
					if (!id || (survives && !survives(id))) continue;
					return {
						id,
						point,
						viewportOffset: rect.top - top,
						extent: el.scrollHeight,
					};
				}
			}
			return null;
		},
		[containerRef],
	);

	/**
	 * Measure the SPECIFIC row being held, by id.
	 *
	 * Distinct from `sampleAnchor`, which answers "what is at the top now" and is
	 * only right for CHOOSING an anchor. Re-sampling it to CORRECT one is the bug
	 * that made the widen path drag the reader: mounting rows above the viewport
	 * changes which row is topmost, so the re-sample returned a different id,
	 * `anchorDrift` saw a mismatch, and returned 0 — the correction stood down at
	 * exactly the moment it was needed. Measured before this fix: a local widen
	 * displaced the held row by 6609px in one frame while a durable page (which
	 * mounts nothing new above the window) moved it 24px.
	 */
	const measureHeld = useCallback(
		(id: string, point?: AnchorSample["point"]): AnchorSample | null => {
			const el = containerRef.current;
			if (!el) return null;
			// Guard `CSS.escape` for minimal/JSDOM hosts where global `CSS` is absent.
			// A projected Ask keeps its leased request id as an alias when its
			// primary record id switches to the durable receipt's journal id.
			let row: HTMLElement | null = null;
			if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
				const escapedId = CSS.escape(id);
				// The first expanded child can share its id with both the summary
				// and the slot. Prefer the actual record if we sampled that child;
				// fall back to the surviving header only when it has folded away.
				if (point === "record")
					row = el.querySelector<HTMLElement>(
						`[data-record-id="${escapedId}"]:not([data-run-ids]), [data-ask-request-id="${escapedId}"]`,
					);
				row ??= el.querySelector<HTMLElement>(
					`[data-record-id="${escapedId}"], [data-lo-layout-anchor="${escapedId}"], [data-ask-request-id="${escapedId}"]`,
				);
			} else {
				const candidates = el.querySelectorAll<HTMLElement>(
					"[data-record-id], [data-lo-layout-anchor], [data-ask-request-id]",
				);
				for (const candidate of candidates) {
					if (
						candidate.dataset.recordId === id ||
						candidate.dataset.loLayoutAnchor === id ||
						candidate.dataset.askRequestId === id
					) {
						if (point !== "record" || !isAnchorHeader(candidate)) {
							row = candidate;
							break;
						}
						row ??= candidate;
					}
				}
			}
			if (!row) return null;
			const measured = measureRow(row);
			return {
				id,
				point: measured.point,
				viewportOffset: measured.rect.top - el.getBoundingClientRect().top,
				extent: el.scrollHeight,
			};
		},
		[containerRef],
	);

	/*
	 * The standing reader-hold (fold rounds, 2026-09-27).
	 *
	 * The reveal's hold (`holdAnchor`) was bounded to `ANCHOR_HOLD_MS` because its
	 * only client was a growth this module had just dispatched; outside that
	 * window every offset change was assumed to be the reader's and none of it
	 * ours to undo. The operator's report names the case that assumption missed:
	 * the reader holds a reading position, a fold's body collapses somewhere else
	 * in the conversation, and the extent change drags their view - "even in that
	 * case where they collapse, it shouldn't result in the conversation
	 * shifting". So the place they left the scroll at is held until THEY move it:
	 * the sample is taken once their own gesture has settled (a wheel notch
	 * mid-gesture is them still moving, not a place), it carries no time bound
	 * (the invariant is a position, not a window), and it is dropped the moment
	 * they return to the tail (there, following the tail governs, and a hold would
	 * fight the pinning the transcript wants).
	 *
	 * The correction itself is unchanged and deliberate: `correctAnchor` writes
	 * `scrollTop` in the same frame as the layout change (the `useLayoutEffect`
	 * below runs on every commit; the observer above catches changes with no
	 * commit), so the reader never sees the lurch this exists to remove. The
	 * drift computation refuses to act at all when the extent did not change -
	 * a stable extent means the READER moved, and correcting that would scroll
	 * the transcript out from under them (see `anchorDrift`).
	 */
	const refreshReaderHold = useCallback(() => {
		const motion = nativeScroll.current;
		if (motion?.source === "key" && motion.phase === "moving") return;
		if (motion) motion.phase = "idle";
		const el = containerRef.current;
		if (!el || flying.current) return;
		/*
		 * A reveal's hold is FINITE and has priority while it lives: it was sampled
		 * BEFORE the growth this module dispatched, and re-sampling mid-settling
		 * would adopt a position that is still drifting. It hands over at its own
		 * expiry - `correctAnchor`'s expiry arm re-reads the reader's place then,
		 * and a settled non-input motion re-reads it here.
		 *
		 * The window test is what makes "while it lives" true (review round 1,
		 * R1-1): a FINITE hold past its expiry is not a hold, and returning for it
		 * anyway made both of those re-reads dead - the expired sample stayed the
		 * invariant, and the next correction reverted the motion it had missed
		 * instead of adopting it as the reader's new place.
		 */
		if (
			anchor.current.sample !== null &&
			Number.isFinite(anchor.current.until) &&
			performance.now() <= anchor.current.until
		)
			return;
		const range = scrollRange(el);
		const fromTail = distanceFromTail(el);
		// Taking the pin re-bases the departure guard (`writeLayout`) on the
		// geometry it was taken at: the observer does not track an unpinned
		// reader, so the range it last saw can be arbitrarily old.
		if (
			range <= 1 ||
			(fromTail <= TAIL_EPS_PX && lastReaderDirection.current === "down")
		) {
			pinnedRef.current = true;
			lastObservedTop.current = el.scrollTop;
			lastObservedRange.current = range;
			// A pin re-taken here is a NEW viewport: seed the row comparison
			// instead of inheriting a sample from before the reader left.
			tailAnchor.current = sampleAnchor();
		}
		if (range <= 1) {
			anchor.current = { sample: null, until: 0, inputRevision: 0 };
			return;
		}
		if (pinnedRef.current) {
			anchor.current = { sample: null, until: 0, inputRevision: 0 };
			return;
		}
		const sample = sampleAnchor();
		if (motion) motion.awaitingLanding = !sample;
		if (!sample) return;
		watchOffset(el, distanceFromTop(el));
		anchor.current = {
			sample,
			until: Number.POSITIVE_INFINITY,
			inputRevision: travel.current.revision,
		};
	}, [containerRef, sampleAnchor, watchOffset]);

	// The compositor can advance scrollTop before dispatching scroll, even
	// after an idle gap. Never rebase during render or trust an uncommitted row.
	const pendingTravel = useCallback(() => {
		const motion = nativeScroll.current;
		const el = containerRef.current;
		if (!motion || !el) return false;
		const fromTop = distanceFromTop(el);
		if (fromTop === motion.fromTop) return false;
		if (!anchor.current.sample || motion.pendingStep) return true;
		const shift = rangeShift(motion, scrollRange(el), fromTop);
		return shift !== "clamp";
	}, [containerRef]);

	const navigating = useRef(false);
	const layoutNoop = useRef<{
		el: HTMLDivElement;
		scale: number;
		step: number;
	} | null>(null);
	const writeLayout = useCallback(
		(drift: number | "tail", transaction = false) => {
			const el = containerRef.current;
			if (!el) return;
			const before = el.scrollTop;
			const range = scrollRange(el);
			if (drift === "tail") {
				/*
				 * THE DEPARTURE RACE, guarded at the one place a tail write is made so
				 * no caller (the resize observer, the row-arrival snap, a layout
				 * transaction) can forget it. The compositor can move the offset UP
				 * before the passive `wheel`/`scroll` that would release the pin is
				 * delivered; a tail write in that gap is the pull-back the reader
				 * feels as the transcript fighting them. An offset below the last one
				 * this hook wrote or observed, and short of the range, is that reader:
				 * release the pin and write nothing.
				 *
				 * LAYOUT can lower the offset too, and only when the range got shorter:
				 * a fold closing above a follower either clamps them onto the new
				 * range (the second term) or, when the same frame also grew the tail
				 * (a turn settling: its tools fold while its foot appears), leaves
				 * them short of it by that growth after the browser re-anchors. A
				 * reader's own step never shortens the range, so a shorter range is
				 * read as layout and the follower is carried to the tail as usual.
				 * Misreading the rare frame where both happen costs that reader one
				 * step back; misreading the other way strands a follower above the
				 * end of every turn.
				 */
				if (departedTail(before, range)) {
					/*
					 * A LAYOUT-DRIVEN DROP CAN GROW THE RANGE. The guard above
					 * treats a lower offset as the reader unless the range
					 * shortened; that misses the frame where what shrank above
					 * the viewport was outweighed by what streamed in below, so
					 * the browser's scroll anchoring lowered the offset and the
					 * range is still longer than the last one observed. Ask the
					 * held top row instead: scroll anchoring keeps it at the
					 * same viewport offset, a reader's travel moves it. When the
					 * row is gone (or was never sampled) the old reading stands:
					 * releasing the pin is the safe side for a real departure.
					 */
					const prior = tailAnchor.current;
					const held =
						prior === null ? null : measureHeld(prior.id, prior.point);
					const layoutDriven =
						prior !== null &&
						held !== null &&
						Math.abs(held.viewportOffset - prior.viewportOffset) < 0.5;
					if (!layoutDriven) {
						pinnedRef.current = false;
						lastReaderDirection.current = "up";
						lastObservedTop.current = before;
						lastObservedRange.current = range;
						tailAnchor.current = null;
						return;
					}
				}
				// Skip no-op tail writes (< 0.5px) so we never cancel a native departure
				// or emit a spurious scroll event; still refresh `lastObservedTop` so a
				// prior range-shrink clamp cannot fool the race guard above.
				if (Math.abs(range - before) < 0.5) {
					lastObservedTop.current = before;
					lastObservedRange.current = range;
					tailAnchor.current = sampleAnchor() ?? null;
					return;
				}
				el.scrollTop = range;
				const after = el.scrollTop;
				lastObservedTop.current = after;
				lastObservedRange.current = range;
				tailAnchor.current = sampleAnchor() ?? null;
				acknowledgeOwnWrite(before, after);
				return;
			}
			const target = Math.max(0, Math.min(range, before + drift));
			// Only an interior positive step short of either clamp rules out a wall clamp.
			// Electron page zoom is in DPR; the transcript has no CSS zoom.
			const numeric = transaction;
			const step = target - before;
			const small =
				numeric && target > 0 && target < range && step > 0 && step < 0.5;
			const scale = small
				? el.ownerDocument.defaultView?.devicePixelRatio
				: undefined;
			const eligible =
				scale !== undefined && interiorDeviceStep(before, target, scale);
			const known = layoutNoop.current;
			// DPR alone doesn't prove rounding. Reuse only an observed unchanged
			// interval on this scroller, in the same direction and on both grids.
			// Never rebase the sample: the next commit sees the entire drift.
			if (
				eligible &&
				known?.el === el &&
				known.scale === scale &&
				step <= known.step
			) {
				lastObservedTop.current = before;
				return;
			}

			el.scrollTop = target;
			const after = el.scrollTop;
			lastObservedTop.current = after;
			if (small) {
				layoutNoop.current =
					eligible && after === before ? { el, scale, step } : null;
			} else if (
				numeric &&
				known &&
				(known.el !== el ||
					!onPixelGrid(before, known.scale) ||
					!onPixelGrid(after, known.scale))
			) {
				layoutNoop.current = null;
			}
			acknowledgeOwnWrite(before, after);
		},
		[
			containerRef,
			acknowledgeOwnWrite,
			departedTail,
			measureHeld,
			sampleAnchor,
		],
	);

	/** Re-assert the held anchor. Cheap, and a no-op on a stable extent. */
	const correctAnchor = useCallback(() => {
		if (navigating.current || flying.current) return;
		const motion = nativeScroll.current;
		const held = anchor.current.sample;
		const el = containerRef.current;
		if (!held || !el) return;
		/*
		 * THE TAIL GATE. When pinned to the tail the reader is following, not
		 * holding: newest content stays pinned via `ResizeObserver` / pre-paint
		 * snap, and any leftover sample is dropped.
		 */
		if (pinnedRef.current) {
			anchor.current = { sample: null, until: 0, inputRevision: 0 };
			return;
		}
		// Never write `scrollTop` during active non-wall scrolling; Blink's
		// `overflow-anchor: auto` handles prepends atomically in layout.
		const { scrollTop, scrollHeight, clientHeight } = el;
		if (motion && motion.phase === "moving" && scrollTop > HARD_TOP_PX) {
			return;
		}
		const fromTop = Math.max(0, scrollTop);
		const range = Math.max(0, scrollHeight - clientHeight);
		const changed = motion !== null && fromTop !== motion.fromTop;
		const shift = changed && rangeShift(motion, range, fromTop);
		if (changed && (!shift || motion.pendingStep)) return;
		// Short-circuit before synchronous `querySelector` + `getBoundingClientRect`
		// when scrollHeight matches the held extent and no viewport clamp or motion
		// range change occurred: `anchorDriftForCurrentInput` is guaranteed 0 here.
		if (
			shift !== "clamp" &&
			scrollHeight === held.extent &&
			anchor.current.inputRevision === travel.current.revision &&
			(motion === null ||
				(!changed && motion.range === range && !motion.pendingStep))
		) {
			if (performance.now() > anchor.current.until) {
				refreshReaderHold();
			}
			return;
		}
		const after = measureHeld(held.id, held.point);
		if (
			shift === "translation" &&
			after?.viewportOffset !== held.viewportOffset
		)
			return;
		// A range-only commit is a new baseline too: that growth can't also
		// explain the next step. Reuse the row measurement and offset above.
		if (motion && !motion.pendingStep && after) {
			motion.range = Math.max(0, after.extent - el.clientHeight);
			motion.fromTop = fromTop;
			if (after.viewportOffset === held.viewportOffset)
				anchor.current.sample = after;
		}
		// A viewport-only clamp is proven layout even at equal scrollHeight.
		const drift = (
			shift === "clamp" ? layoutTransactionDrift : anchorDriftForCurrentInput
		)(held, after, anchor.current.inputRevision, travel.current.revision);
		if (drift === null) {
			anchor.current.sample = null;
			return;
		}
		const expired = performance.now() > anchor.current.until;
		if (drift !== 0) {
			// In normal top-down flow, a positive drift means content above pushed
			// the held row downward; increasing `scrollTop` by `drift` restores it.
			writeLayout(drift);
		}
		if (expired) {
			/*
			 * The reveal's window has passed but the reader is still away from the
			 * tail: their place becomes the standing sample rather than the hold
			 * simply dying. It is taken AFTER the correction above, so a layout
			 * change landing on this same frame is still absorbed before the
			 * standing sample re-reads the position.
			 */
			refreshReaderHold();
			return;
		}
		if (drift === 0) return;
		// The sample's extent is refreshed, not the offset: the offset is the
		// invariant being defended, and re-reading it would let each correction
		// ratify whatever the previous one failed to fix.
		anchor.current.sample = { ...held, extent: el.scrollHeight };
	}, [containerRef, measureHeld, refreshReaderHold, writeLayout]);

	const followingLayout = useCallback(() => pinnedRef.current, []);
	const layout = useMemo(
		() =>
			createScrollLayoutCoordinator({
				captureMutation: (prepend, survives) => {
					// Away from the hard top wall, Blink's `overflow-anchor: auto`
					// handles history prepends and row mutations atomically with zero
					// JS `scrollTop` writes. Compensate ONLY a prepend at the hard top
					// wall (`scrollTop <= HARD_TOP_PX`), where Blink suppresses scroll
					// anchoring.
					if (
						!prepend ||
						pinnedRef.current ||
						flying.current ||
						navigating.current
					)
						return null;
					const el = containerRef.current;
					if (!el || el.scrollTop > HARD_TOP_PX || el.clientHeight <= 0)
						return null;
					const { clientHeight } = el;
					const sample = sampleAnchor(survives);
					if (!sample) return null;
					const input = travel.current.revision;
					return {
						sample,
						commit() {
							if (
								input !== travel.current.revision ||
								pinnedRef.current ||
								flying.current ||
								navigating.current ||
								el !== containerRef.current ||
								el.clientHeight !== clientHeight ||
								el.scrollTop > HARD_TOP_PX
							)
								return;
							const after = measureHeld(sample.id, sample.point);
							if (!after) return;
							const drift = after.viewportOffset - sample.viewportOffset;
							if (drift > 0.5) {
								writeLayout(drift, false);
							}
						},
					};
				},
				held: () =>
					anchor.current.inputRevision === travel.current.revision &&
					anchor.current.until > performance.now()
						? anchor.current.sample
						: null,
				sample: sampleAnchor,
				measure: measureHeld,
				inputRevision: () => travel.current.revision,
				nativeKeyActive: () => {
					const motion = nativeScroll.current;
					if (motion?.source !== "key" || motion.phase === "idle") return false;
					const el = containerRef.current;
					return el !== null && el.ownerDocument.activeElement === el;
				},
				// Strict tail-pinning state — never conflated with the 24px epsilon so
				// a reader's deliberate small upward departure is never pulled back.
				following: followingLayout,
				write: (drift) => writeLayout(drift, true),
				rebase: refreshReaderHold,
				replaceHeld: (sample) => {
					anchor.current.sample = sample;
					anchor.current.inputRevision = travel.current.revision;
				},
				onMissingAnchor: (id) =>
					console.warn("Transcript layout lost its leased anchor", id),
				onNavigation: (active) => {
					if (active) {
						nativeScroll.current = null;
						pinnedRef.current = false;
						tailAnchor.current = null;
					}
					// A leased navigation can write and release before its scroll
					// event arrives. Take the new drag baseline on release too.
					if (active || navigating.current) {
						const el = containerRef.current;
						if (el && startVisit.current?.source === "drag") {
							observeStart(el, distanceFromTop(el), "layout");
						} else {
							startVisit.current = null;
						}
					}
					navigating.current = active;
				},
				// Suspend layout transactions during flights, pending compositor travel,
				// or any active native scroll gesture so `layout.begin()`/`commit()`
				// never fights `overflow-anchor: auto` while the reader is scrolling.
				suspended: () => {
					if (flying.current || pendingTravel()) return true;
					const motion = nativeScroll.current;
					return Boolean(motion && motion.phase !== "idle");
				},
			}),
		[
			sampleAnchor,
			measureHeld,
			followingLayout,
			pendingTravel,
			writeLayout,
			refreshReaderHold,
			containerRef,
			observeStart,
		],
	);

	/** Hold the reader's place across the next `ANCHOR_HOLD_MS` of settling. */
	const holdAnchor = useCallback(() => {
		anchor.current = {
			sample: sampleAnchor(),
			until: performance.now() + ANCHOR_HOLD_MS,
			inputRevision: travel.current.revision,
		};
	}, [sampleAnchor]);

	/**
	 * Fold a settle into the policy, and let a reveal the reader COULD SEE
	 * supersede a standing failure row (agent review round 1, M3).
	 *
	 * `chainInvisible === 0` after a settle is the POLICY's own reading that the
	 * reveal was visible (`noteSettled` resets the counter only for a visible
	 * reveal, and a settle that increments it can never land on 0). Reading that
	 * rather than re-testing the paint here is what keeps a single counting path:
	 * this file never decides "did the reader see it", it only reads the answer
	 * `scroll-paging.ts` already gave. See `failureSuperseded`.
	 */
	const settle = useCallback((settled: PagingState): PagingState => {
		if (settled.chainInvisible === 0) setFailureSuperseded(true);
		return settled;
	}, []);

	/**
	 * One decision, coalesced to an animation frame.
	 *
	 * Every path that can change the answer calls this; the rAF is what turns a
	 * fling's dozens of wheel events into one evaluation per painted frame.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: the pre-dispatch extent is read through the ref at the moment of the ask; a dependency on `containerRef.current` would re-create the pump on every render, which is the indirection the ref exists to provide.
	const schedule = useCallback(() => {
		if (pump.current) return;
		pump.current = requestAnimationFrame(() => {
			pump.current = 0;
			const el = containerRef.current;
			const geo = measure();
			if (!el || !geo) return;
			// A prefetch inside the near zone would install its own anchor in
			// the middle of native travel. Preserve the demand until landing;
			// the actual wall still needs the reveal to make progress.
			const motion = nativeScroll.current;
			if (
				motion &&
				motion.phase !== "idle" &&
				(motion.source === "key" || motion.phase === "moving") &&
				geo.distanceFromTopPx > HARD_TOP_PX
			)
				return;
			/*
			 * ONE clock for the decision and for the paint it drives (agent review
			 * round 1, R1-1). `decide` and `slotClaimsLoad` both read `now` against
			 * `lastInputAt`; handing them two separate `performance.now()` reads let
			 * them straddle the `SETTLE_MS` boundary and disagree by up to a frame —
			 * the row could claim a load the same frame refused, or stay silent on
			 * the frame that dispatched one. Reading it once makes the two opinions
			 * provably identical.
			 */
			const frameNow = performance.now();
			const stopped = backfillStoppedAt.current;
			if (stopped !== null) {
				const clearStop =
					!geo.underfilled ||
					el.scrollHeight < stopped.scrollHeight - 1 ||
					geo.clientHeight > stopped.clientHeight + 1 ||
					(!stopped.hasMore && geo.hasMore) ||
					(stopped.hiddenRows === 0 && geo.hiddenRows > 0);
				if (clearStop) {
					backfillStoppedAt.current = null;
				}
			}
			if (
				state.current.backfilling &&
				!state.current.busy &&
				(!backfillReady.current || navigating.current || flying.current)
			) {
				state.current = {
					...state.current,
					backfilling: false,
					continuation: false,
					pageWidenOwed: false,
				};
			}
			if (
				state.current.backfilling &&
				!state.current.busy &&
				live.current.loadingOlder
			) {
				setRevealInFlight(true);
				return;
			}
			let backfillDeferred = false;
			const canBackfill =
				backfillReady.current &&
				!live.current.loadingOlder &&
				!state.current.backfilling &&
				!state.current.busy &&
				!state.current.armed &&
				!state.current.retained &&
				!state.current.pageWidenOwed &&
				!navigating.current &&
				!flying.current &&
				state.current.failures < MAX_AUTO_ATTEMPTS &&
				geo.clientHeight > 0 &&
				geo.followingTail &&
				geo.underfilled === true &&
				(geo.hiddenRows > 0 || geo.hasMore) &&
				backfillStoppedAt.current === null;
			if (canBackfill) {
				if (
					Number.isFinite(state.current.lastInputAt) &&
					frameNow - state.current.lastInputAt < SETTLE_MS
				) {
					// Never fight an active reader gesture; re-check once input settles.
					backfillDeferred = true;
				} else {
					state.current = {
						...state.current,
						backfilling: true,
						continuation: false,
						chainWiden: 0,
						chainFetch: 0,
						chainInvisible: 0,
						actAsks: 0,
						revealsThisAct: 0,
						actFetchSpent: false,
					};
				}
			}
			const wasBackfilling = state.current.backfilling;
			const { action, state: next } = decide(state.current, geo, frameNow);
			state.current = next;
			if (
				wasBackfilling &&
				!next.backfilling &&
				action === "none" &&
				geo.followingTail &&
				geo.underfilled === true &&
				(geo.hiddenRows > 0 || geo.hasMore)
			) {
				backfillStoppedAt.current = {
					clientHeight: geo.clientHeight,
					scrollHeight: el.scrollHeight,
					hiddenRows: geo.hiddenRows,
					hasMore: geo.hasMore,
				};
			}
			/*
			 * The slot's paint follows the policy's own view of what is on its way:
			 * a reveal just dispatched, one in flight, one owed, or a demand that is
			 * armed AND inside the zone the policy spends from — the same
			 * computation `decide` makes, taken from `spendWindows` instead of being
			 * re-derived here.
			 *
			 * The window test is not decoration. Without it EVERY armed demand paints
			 * "Loading earlier messages", spinner and `aria-live` announcement
			 * included, including one `decide` has already refused: a reader following
			 * the tail arms a demand that the `followingTail` guard then returns on,
			 * and it stays armed — measured against this module,
			 * `{"action":"none","armed":true,"busy":false}`, re-decided every 120ms —
			 * until a downward input or a session change, so the row claimed a load
			 * that was not happening. With it, the paint stops at the same edge the
			 * policy does.
			 *
			 * It NARROWS rather than closes the gap between a widen landing and the
			 * fetch that frees it, and the earlier claim that it closed that gap was
			 * wrong. The button still paints in that gap — 27, 181, 184, 310 and
			 * 1657ms across the fling-shaped acts, from the `slotTransitions` in the
			 * committed measurements — because the reader is outside the zone when
			 * the widen lands, which is exactly when the policy has nothing in flight.
			 * What makes it acceptable is where it happens rather than how long it
			 * lasts: the slot is at least 350px above the viewport in every one of
			 * those windows, so no reader sees the churn. Both halves are in the set's
			 * README.
			 */
			/*
			 * The paint is the POLICY's own answer, not a second expression over
			 * its state: `slotClaimsLoad` is the one place the "is a load on its
			 * way?" test lives, and it mirrors the stop-door's own terms — a
			 * demand armed by a clamped PRESS is a wait for the reader's stop, and
			 * a demand minted by a travel release at the wall is refused by the
			 * act's budget, so neither may paint "Loading earlier messages". See
			 * its own note.
			 */
			setRevealInFlight(
				action !== "none" || slotClaimsLoad(next, geo, frameNow),
			);
			const waitsForSettle =
				next.armed || next.pageWidenOwed || backfillDeferred;
			if (!waitsForSettle && settleTimer.current) {
				// Another frame already answered or retired the demand. The old
				// wakeup cannot contribute to this act (or the next one).
				window.clearTimeout(settleTimer.current);
				settleTimer.current = 0;
			}
			if (action === "none") {
				// An armed demand waiting only on the settle debounce needs someone to
				// ask again once the debounce expires: no further input is coming, by
				// definition of having settled. So does a rule-6 debt whose landing
				// decide fell inside the debounce (round-1 review F1), or an eligible
				// backfill waiting for recent reader input to settle.
				if (waitsForSettle && !settleTimer.current) {
					settleTimer.current = window.setTimeout(() => {
						settleTimer.current = 0;
						schedule();
					}, SETTLE_MS);
				}
				return;
			}
			// Backfill only runs while following the tail, where the pager carries
			// the reader to the range itself and no top-row anchor hold applies.
			if (!next.backfilling) holdAnchor();
			if (action === "widen") {
				const before = live.current.hiddenRows;
				/*
				 * The rows the reader is LOOKING at, before the widen commits — the
				 * baseline the settle below differences against (see its
				 * `paintedDelta`).
				 */
				const paintedBefore = live.current.paintedRows?.() ?? null;
				live.current.onWiden();
				// Settle on the OBSERVED reveal, not on a frame count.
				//
				// `onWiden` is a `setState`, so the rows it reveals exist after a
				// React commit - and one `requestAnimationFrame` is not a commit.
				// Settling after a fixed frame handed the next decision the same
				// `hiddenRows` it had just acted on, so the continuation spent
				// another widen on rows already revealed, three times, and retired
				// `chainWiden` before the window had finished opening. Measured in
				// the running app: 100 rows mounted, 160 durable rows still behind
				// them, and zero `sessions.history` requests - the reader sat at the
				// top of a conversation the app had decided was fully revealed.
				//
				// Polling the value the decision actually reads is the fix that does
				// not depend on knowing how many frames React needs. The cap is a
				// guard against a widen that legitimately reveals nothing (the
				// window already held every row), which must still settle.
				// The epoch guard R1-4 put on the ask's outcome, carried onto the rAF
				// continuation the outcome schedules (loader-continuity round 2, R2-1). The
				// session-change reset has already replaced the policy state by the time
				// this frame runs, so settling here would clear the NEW conversation's
				// failure budget and set `pageWidenOwed` on rows that are not its own -
				// a widen nobody asked for. Captured at dispatch, compared at the write,
				// dropped on mismatch; nothing needs handing on, because the reset armed
				// its own continuation.
				const widenedFor = sessionEpoch.current;
				let waited = 0;
				const awaitCommit = () => {
					if (sessionEpoch.current !== widenedFor) return;
					if (
						live.current.hiddenRows !== before ||
						waited >= COMMIT_WAIT_FRAMES
					) {
						/*
						 * THE WIDEN'S OWN PAINT, in the reader's currency. A local widen
						 * reveals rows the transcript already had, so this delta is the
						 * ONLY measure of whether the reader saw anything: the anchor-drift
						 * proxy cannot see a reveal that painted no row (nothing crossed
						 * the viewport top), and scoring such a widen VISIBLE is exactly
						 * what reset `chainInvisible` and refused the continuation — the
						 * wedge. Clamped at zero for the same reason `anchorDrift`'s
						 * positive part is: a reveal that lost rows must not read as
						 * growth.
						 */
						state.current = settle(
							noteSettled(state.current, {
								network: false,
								hiddenRowsAfter: live.current.hiddenRows,
								paintedDelta: paintDelta(
									paintedBefore,
									live.current.paintedRows,
								),
							}),
						);
						schedule();
						return;
					}
					waited += 1;
					requestAnimationFrame(awaitCommit);
				};
				requestAnimationFrame(awaitCommit);
				return;
			}
			/*
			 * What the page DID, not whether it was applied. The boolean form is kept
			 * for callers that have no better answer and maps to the two outcomes it
			 * can express; the outcome form is what the session hook offers, and it is
			 * what lets a lost race (`stale`, `nothing-to-load`) release the pump
			 * WITHOUT counting a failure or painting the failed row.
			 */
			/*
			 * THE REVEAL'S OWN GROWTH, MEASURED WHERE THE READER IS (loader-continuity
			 * 1b; agent review round 1, R1-3). The policy's "did the reader see it"
			 * question is about pixels ON SCREEN, and the quantity that answers it is
			 * the displacement of the row the reader was looking at — the same
			 * `sampleAnchor`/`measureHeld`/`anchorDrift` instrument the anchor hold
			 * already uses, so there is one measurement rather than two.
			 *
			 * WHY NOT THE SCROLLER'S `scrollHeight` (the first cut did, and it was
			 * wrong in the live case this feature exists for): the extent grows for
			 * ANY reason, including a turn streaming BELOW a tail-following reader,
			 * and that growth would be credited to the reveal — an invisible reveal
			 * would read as visible, the chain would end, and the act's round trip
			 * would stay spent. A row's viewport offset moves only when content is
			 * added ABOVE it, so the drift's positive part is exactly the reveal's own
			 * growth; content below the anchor contributes zero.
			 *
			 * `null` when there is no anchor to measure (a session switch mid flight,
			 * an empty transcript) — the policy treats a missing measurement as visible
			 * rather than inventing an invisible reveal.
			 */
			const paintedBefore = live.current.paintedRows?.() ?? null;
			const anchorBefore = sampleAnchor();
			const ask: () => Promise<LoadOlderOutcome> = async () => {
				/*
				 * A REJECTED LOADER IS A FAILURE, NOT A STRAND.
				 *
				 * `busy` is cleared by `noteSettled`/`noteFailed`/`noteAborted` and by
				 * nothing else, and `decide` returns `none` while it is set — so an
				 * ask whose promise REJECTS used to leave the policy busy for ever:
				 * no settle, no failure row, no timer (the `armed || pageWidenOwed`
				 * branch is what schedules one), and `revealInFlight` frozen at
				 * `true`, i.e. the slot painting "Loading earlier messages" for the
				 * rest of the conversation's life with no way back. Today's loaders
				 * catch internally, so it was latent rather than live; it costs one
				 * `try` to close, and closing it here covers the boolean
				 * `onLoadOlder` form as well as the outcome form.
				 */
				try {
					return live.current.onLoadOlderOutcome
						? await live.current.onLoadOlderOutcome()
						: (await live.current.onLoadOlder())
							? { kind: "applied", newRecords: 0, exhausted: false }
							: { kind: "failed", reason: "request" };
				} catch (error) {
					/*
					 * A rejected loader is classified exactly like a `false` — the pump must
					 * not be stranded — but not SILENTLY (agent review round 1, N2): without
					 * this line a genuine backend fault is indistinguishable from a benign
					 * decline. `console.warn` carrying the rejection is the channel this
					 * module's neighbours use (`use-thread-search.ts`, `use-checkpoints.ts`);
					 * it is a developer-facing breadcrumb, because the reader is already told
					 * what happened by the failure row.
					 */
					console.warn("older history load was rejected:", error);
					return { kind: "failed", reason: "request" };
				}
			};
			// The conversation this ask was made for. The session-change effect has
			// already replaced the policy state (and armed a fresh `continuation`), so
			// an outcome that resolves for the PREVIOUS conversation describes nothing
			// this state holds: folding a late `stale` in would `noteAborted` the new
			// conversation and clear the one auto-continuation a short, unscrollable
			// pane has (loader-continuity round 1, R1-4).
			//
			// A generation rather than the key itself: A -> B -> A returns to an equal
			// key with a policy state that was reset twice in between.
			const askedFor = sessionEpoch.current;
			const dispatchedBackfill = next.backfilling;
			const commitBefore = commitSeq.current;
			const recordBackfillStop = () => {
				if (!dispatchedBackfill) return;
				const currentEl = containerRef.current;
				if (!currentEl) return;
				const currentGeo = measure();
				if (
					currentGeo?.followingTail &&
					currentGeo.underfilled &&
					(currentGeo.hiddenRows > 0 || currentGeo.hasMore)
				) {
					backfillStoppedAt.current = {
						clientHeight: currentGeo.clientHeight,
						scrollHeight: currentEl.scrollHeight,
						hiddenRows: currentGeo.hiddenRows,
						hasMore: currentGeo.hasMore,
					};
				}
			};
			void ask().then((outcome) => {
				if (sessionEpoch.current !== askedFor) return;
				if (outcome.kind === "failed") {
					state.current = noteFailed(state.current);
					recordBackfillStop();
					/*
					 * A failure is the present fact again, so a reveal that had
					 * superseded an earlier one no longer speaks for this state: the
					 * failed row must be able to return when the local rows run out
					 * and the ask that replaces them fails (agent review round 1,
					 * M3).
					 */
					setFailureSuperseded(false);
					requestAnimationFrame(schedule);
					return;
				}
				if (outcome.kind !== "applied") {
					state.current = noteAborted(state.current);
					recordBackfillStop();
					requestAnimationFrame(schedule);
					return;
				}
				/*
				 * Settle on the OBSERVED landing, exactly as the widen path does, and for
				 * the same reason: `loadOlder` resolves as soon as it has SCHEDULED the
				 * view update that carries the page's rows
				 * (`use-canonical-session.ts`), so a settle read in this microtask sees
				 * the pre-landing `hiddenRows` — and that zero is precisely the state
				 * rule 6 is about. Measured on the real surface: a durable page landed
				 * with `rows 200 -> 200` and `hiddenRows 0 -> 60`, i.e. the reader's
				 * arrival was answered and nothing on screen changed. Polling `commitSeq`
				 * alongside `hiddenRows` settles on the very first committed frame even
				 * when `snapWindowToRunBoundary` absorbs the entire page (`hiddenRows`
				 * stays 0), eliminating the 8-rAF (~167 ms/page) dead stall; the frame
				 * cap remains as the backstop for silent pages that move neither count.
				 */
				const landedFor = sessionEpoch.current;
				let waited = 0;
				const awaitLanding = () => {
					if (sessionEpoch.current !== landedFor) return;
					const after = live.current.hiddenRows;
					if (
						live.current.commitSeq > commitBefore ||
						after > 0 ||
						waited >= COMMIT_WAIT_FRAMES
					) {
						/*
						 * The reveal's growth, read at the settle rather than at a
						 * fixed frame: the rows a page mounts author their height over
						 * several layout passes, so a measurement taken on the frame
						 * the promise resolves would read the pre-landing extent and
						 * call every page invisible. This is the same "settle on the
						 * OBSERVED landing" rule the debt above uses, applied to the
						 * reader's own currency.
						 */
						const el = containerRef.current;
						const anchorAfter =
							anchorBefore === null
								? null
								: measureHeld(anchorBefore.id, anchorBefore.point);
						state.current = settle(
							noteSettled(state.current, {
								hiddenRowsAfter: after,
								/*
								 * The rows the page PAINTED, in the reader's own currency and
								 * through the same accessor the widen door samples — the page
								 * door's half of the one measurement the settle is judged in.
								 * Measured here, at the observed landing, for the reason the
								 * extent is: a page's rows author their height (and the collapse
								 * re-partitions) over several layout passes, so a reading taken
								 * when the promise resolves would call every page invisible.
								 * Clamped at zero like the widen door's.
								 */
								paintedDelta: paintDelta(
									paintedBefore,
									live.current.paintedRows,
								),
								/*
								 * The drift's positive part: how far the held row was pushed DOWN, which
								 * is how much content landed above it. A negative drift (the reader's own
								 * motion, or a browser re-clamp) reads as no growth rather than as
								 * negative growth — the invisible test is `growthPx < floor`, and a
								 * negative number must not buy a chain.
								 */
								growthPx:
									anchorBefore === null
										? null
										: Math.max(0, anchorDrift(anchorBefore, anchorAfter)),
								clientHeight: el?.clientHeight ?? 0,
								newRecords: outcome.newRecords,
							}),
						);
						schedule();
						return;
					}
					waited += 1;
					requestAnimationFrame(awaitLanding);
				};
				requestAnimationFrame(awaitLanding);
			});
		});
	}, [holdAnchor, measure, sampleAnchor, measureHeld, settle]);

	const clearReaderSettle = useCallback(() => {
		if (scrollSettle.current) window.clearTimeout(scrollSettle.current);
		scrollSettle.current = 0;
		scrollSettleArmedAt.current = 0;
		scrollSettleDelay.current = 0;
		scrollSettleLastArmAt.current = 0;
	}, []);

	const armReaderSettle = useCallback(() => {
		// Single deadline-tracking timer: extend the settle target on each wheel or
		// scroll event without churning `clearTimeout`/`setTimeout` at 120Hz.
		const now = performance.now();
		scrollSettleLastArmAt.current = now;
		if (scrollSettle.current) return;
		scrollSettleArmedAt.current = now;
		scrollSettleDelay.current = SETTLE_MS;
		const onSettle = () => {
			scrollSettle.current = 0;
			const effectiveNow = Math.max(
				performance.now(),
				scrollSettleArmedAt.current + scrollSettleDelay.current,
			);
			const remaining =
				scrollSettleLastArmAt.current + SETTLE_MS - effectiveNow;
			if (remaining >= 1) {
				scrollSettleArmedAt.current = effectiveNow;
				scrollSettleDelay.current = Math.ceil(remaining);
				scrollSettle.current = window.setTimeout(
					onSettle,
					scrollSettleDelay.current,
				);
				return;
			}
			scrollSettleArmedAt.current = 0;
			scrollSettleDelay.current = 0;
			scrollSettleLastArmAt.current = 0;
			refreshReaderHold();
			if (nativeScroll.current) schedule();
		};
		scrollSettle.current = window.setTimeout(onSettle, SETTLE_MS);
	}, [refreshReaderHold, schedule]);

	/** Fold one real gesture in, then re-decide. */
	const input = useCallback(
		(
			direction: "up" | "down",
			continuous: boolean,
			deliberate: PagingState["deliberate"] = false,
			preRead?: ScrollMetrics,
		) => {
			nativeScroll.current = null;
			const el = containerRef.current;
			const at = performance.now();
			const metrics: ScrollMetrics | undefined =
				preRead ??
				(el
					? {
							scrollTop: el.scrollTop,
							scrollHeight: el.scrollHeight,
							clientHeight: el.clientHeight,
						}
					: undefined);
			const geo = measure(metrics);
			const atHardTop =
				(geo?.distanceFromTopPx ?? Number.POSITIVE_INFINITY) <= HARD_TOP_PX;
			/*
			 * What the reader's own input actually did, in the one term the policy
			 * still reasons about (rule 4's travel record): a distance travelled
			 * since the previous input, in px.
			 *
			 * It is read from the scroller's OFFSETS at input time, which is the
			 * only measurement that is the same on every input device — and read
			 * HERE, at the input event, rather than from a `scroll` listener, so a
			 * landing, a streamed token or the anchor correction can never look like
			 * the reader moving (clause A).
			 */
			const held = travel.current;
			const first = held.at === 0;
			const fromTop = metrics ? Math.max(0, metrics.scrollTop) : held.fromTop;
			const extent = metrics ? metrics.scrollHeight : held.extent;
			// On a normal top-down axis, scrolling up DECREASES `fromTop`, and the
			// top wall is fixed at `0`, so growth while clamped at 0 produces zero
			// spurious upward travel.
			const moved = first ? 0 : held.fromTop - fromTop;
			travel.current = {
				fromTop,
				at,
				extent,
				clamped: atHardTop,
				revision: held.revision,
			};
			state.current = noteInput(state.current, {
				direction,
				continuous,
				deliberate,
				atHardTop,
				at,
				// `moved` is the NET the reader's own offsets produced; a downward
				// notch is answered on `noteInput`'s own branch, where travel toward
				// the top would mean nothing.
				travelledPx: Math.max(0, moved),
			});
			travel.current = {
				...travel.current,
				revision: travel.current.revision + 1,
			};
			if (deliberate) {
				/*
				 * Re-armed on the just-bumped revision, so `correctAnchor` can hold the
				 * retry's landing on the frame it lands rather than a frame late — the
				 * other half of the deliberate-ask exception above.
				 */
				holdAnchor();
			}
			if (!deliberate) {
				/*
				 * EXCEPT ON A DELIBERATE ASK. The slot's "Try again" and `Home` exist to
				 * show the reader the rows the failed ask did not, so the retry is the
				 * one input that keeps their place ACROSS the reveal: the hold is
				 * re-read below, on the input's own revision, instead of being left null
				 * until the settle `SETTLE_MS` later — which is the window in which a
				 * landing paints uncorrected, the measured one-frame lurch on the retry
				 * path (design §4).
				 */
				anchor.current.sample = null;
				anchor.current.until = 0;
			}
			/*
			 * The reader is moving, so the standing hold drops for the duration of
			 * the gesture and re-reads their place once the scrolling stops. It is
			 * scheduled HERE as well as on `scroll` because an input at a range edge
			 * moves nothing - there is no scroll event to come - and the hold must
			 * still re-arm for the place they are actually at.
			 */
			armReaderSettle();
			schedule();
		},
		[armReaderSettle, containerRef, holdAnchor, measure, schedule],
	);

	const requestOlder = useCallback(() => {
		input("up", false, "history-control");
	}, [input]);

	// Clause H. Invalidate the old pump in the commit that changes its view, before
	// a queued rAF can see the new pane's rows with the old pane's demand.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset on view identity only
	useLayoutEffect(() => {
		state.current = initialPagingState();
		sessionEpoch.current += 1;
		pinnedRef.current = startPinned;
		const sampleMountBaseline = () => {
			const el = containerRef.current;
			lastObservedTop.current = el ? el.scrollTop : 0;
			lastObservedRange.current = el ? scrollRange(el) : 0;
		};
		if (
			deferMountGeometry.current &&
			typeof requestAnimationFrame === "function"
		)
			deferToMountFrame(sampleMountBaseline);
		else sampleMountBaseline();
		lastReaderDirection.current = null;
		clearReaderSettle();
		ownWritePosition.current = null;
		nativeScroll.current = null;
		backfillStoppedAt.current = null;
		anchor.current = {
			sample: null,
			until: 0,
			inputRevision: travel.current.revision,
		};
		// A row sampled in the previous conversation cannot speak for this one.
		tailAnchor.current = null;
		/*
		 * The DOM half's measurement state belongs to the conversation too
		 * (review round 1, R1-6). Left alone, the first input of a NEW conversation
		 * is differenced against the PREVIOUS conversation's offsets, so the travel
		 * handed to the policy describes a layout change rather than the reader's own
		 * motion — the one thing clause A requires it to be. `at: 0` is what "no
		 * previous sample" means here, so the first notch of a fresh conversation
		 * carries no travel, exactly as the first notch of the first-ever
		 * conversation does.
		 */
		travel.current = {
			fromTop: 0,
			at: 0,
			extent: 0,
			clamped: false,
			revision: travel.current.revision + 1,
		};
		setRevealInFlight(false);
		// A failure from the previous conversation says nothing about this one, and
		// neither does a reveal that superseded it: this is the same reset the
		// session's own `olderFailed` gets. See `failureSuperseded`.
		setFailureSuperseded(false);
		return clearSuspendedPin;
	}, [sessionKey, viewEpoch, clearSuspendedPin]);

	// Share the same ownership checks for React, resize delivery and a late
	// send-floor measurement. writeLayout also checks undispatched travel.
	const syncTailLayout = useCallback(
		(promptShift = 0) => {
			if (navigating.current) return;
			if (flying.current) {
				if (promptShift) shiftEcho.current?.(promptShift);
			} else if (pinnedRef.current) writeLayout("tail");
		},
		[writeLayout],
	);

	// Pre-paint tail snap on mount, view switches, content appearance, and row
	// arrivals — strictly dependency-scoped so per-token streaming renders never
	// force layout inside an unconditional commit effect. A traced switch mount
	// runs the mount commit's own snap at the next frame's start instead (see
	// `deferMountGeometry`); every later run stays synchronous.
	// biome-ignore lint/correctness/useExhaustiveDependencies: intentionally triggered on view/content/row changes only
	useLayoutEffect(() => {
		if (deferMountGeometry.current) {
			deferMountGeometry.current = false;
			if (typeof requestAnimationFrame === "function") {
				deferToMountFrame(() => {
					if (navigating.current) return;
					if (!flying.current && pinnedRef.current) writeLayout("tail");
				});
				return;
			}
		}
		syncTailLayout();
	}, [
		sessionKey,
		viewEpoch,
		rowCount,
		hiddenRows,
		contentKey,
		syncTailLayout,
		deferToMountFrame,
		writeLayout,
	]);

	const hasOpeningRows = rowCount > 0;
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-evaluate backfill on view identity changes too
	useLayoutEffect(() => {
		// Publish the committed presentation, not a render that React might
		// abandon. The frame measures geometry after the pane's restore effects.
		const prevReady = backfillReady.current;
		const ready =
			openingPresentation === "ready" &&
			hydrationProven &&
			hasOpeningRows &&
			!historyReadPending &&
			!olderFailed;
		backfillReady.current = ready;
		if (!prevReady && ready) {
			// Rising edge (e.g. reconnect or history read settled): clear any prior
			// transient stop (such as a `{ kind: "stale" }` abort during reconnect)
			// while steady `ready === true` preserves a budget-cap stop.
			backfillStoppedAt.current = null;
		}
		if ((ready && !loadingOlder) || (!ready && state.current.backfilling)) {
			schedule();
		}
	}, [
		sessionKey,
		viewEpoch,
		openingPresentation,
		hydrationProven,
		hasOpeningRows,
		historyReadPending,
		loadingOlder,
		olderFailed,
		schedule,
	]);

	/*
	 * A failure is the present fact again, so a reveal that superseded an earlier
	 * one stops speaking for it (agent review round 1, M3). The pump's own ask has
	 * its own reset at the failure it observes; this covers the writers the hook
	 * never sees — `olderFailed`'s single writer is the session hook, and the align
	 * fetch, the jump walk and the mentioned-files scan all land there too.
	 *
	 * The RISING edge is what matters, and it is not the whole story: a repeat
	 * failure from one of those other writers while `olderFailed` is already true
	 * carries no edge, so a widen that intervened keeps the row on `windowed`
	 * until the pump's own next ask fails. That is the state the reader is
	 * actually in — rows ARE being revealed — and the row returns to `failed` the
	 * moment the local rows run out and the ask behind them fails, which is the
	 * honest statement of the backend being down.
	 */
	const prevOlderFailed = useRef(olderFailed);
	useEffect(() => {
		if (olderFailed) {
			setFailureSuperseded(false);
		} else if (prevOlderFailed.current) {
			// A failure cleared (e.g. reader retried or transport recovered): allow a
			// fresh backfill episode if the pane is still underfilled.
			backfillStoppedAt.current = null;
		}
		prevOlderFailed.current = olderFailed;
	}, [olderFailed]);

	// A disclosure can grow and shrink below a fixed scrollTop without a single
	// scroll event. Only the press that suspended a follower can restore it, and
	// only at the physical limit (scrollHeight rounds, scrollTop need not).
	const disclosurePin = useCallback(
		(owner: DisclosureOwner, open: boolean, exiting?: Element | null) => {
			const el = containerRef.current;
			if (!el) return;
			const atTail = () =>
				!flying.current && !navigating.current && distanceFromTail(el) <= 0.5;
			const held = suspendedPin.current;
			if (open) {
				// A rapid reopen cancels the exit, not the original suspension.
				if (held?.owner === owner) held.exit?.disconnect();
				if (pinnedRef.current && atTail()) {
					clearSuspendedPin();
					suspendedPin.current = { owner, revision: travel.current.revision };
				}
				// A stale downward settle must not reclaim the pin mid-expansion.
				lastReaderDirection.current = null;
				releaseTailPin(el);
				return;
			}
			if (held?.owner !== owner) return;
			const finish = () => {
				if (suspendedPin.current !== held) return;
				clearSuspendedPin();
				if (
					el === containerRef.current &&
					held.revision === travel.current.revision &&
					atTail()
				)
					pinScrollerToTail(el);
			};
			// An animated summary retains its height on the closing commit. Wait
			// for this body's removal (including reduced motion and the fallback),
			// never for an unrelated later shrink of the transcript.
			if (
				exiting?.parentElement &&
				held.revision === travel.current.revision &&
				!atTail()
			) {
				const parent = exiting.parentElement;
				held.exit = new window.MutationObserver(() => {
					if (!parent.contains(exiting)) finish();
				});
				held.exit.observe(parent, { childList: true });
			} else finish();
		},
		[containerRef, clearSuspendedPin],
	);

	/*
	 * Offer `acknowledgeOwnWrite` (and a hold release) to the page's
	 * scroll-to-tail motion, which writes this scroller from outside the
	 * transcript. See `ScrollerWriteSink` in `scroll-to-tail.ts` for why both
	 * halves are needed: unclaimed animation frames could be read as a drag, and
	 * a standing hold would pull the flight back toward the reader's old place on
	 * the next streaming resize. Releasing the hold is the same reset the tail
	 * gate in `correctAnchor` performs once the reader reaches the tail; a send
	 * only performs it at the start of the trip instead of the end.
	 *
	 * A LAYOUT effect, because the pin is taken and released through this sink
	 * from other layout effects in the very commit that mounts the scroller: the
	 * transcript's restore falls back to "open on the tail, pinned" when the
	 * saved row is gone, and a press anchor releases the pin before paint. With
	 * a passive registration those calls found no sink and were silently lost -
	 * the fallback opened at the tail of the provisional extent and then stayed
	 * behind as measurement and streaming lengthened it.
	 */
	useLayoutEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		return registerScrollerWriteSink(el, {
			acknowledge: acknowledgeOwnWrite,
			releaseHold: () => {
				nativeScroll.current = null;
				anchor.current = { sample: null, until: 0, inputRevision: 0 };
				// The layout transaction is the same hold by another route (R1-1),
				// and a settle still pending from the reader's last scroll would
				// re-sample mid-flight (R1-2).
				layout.drop();
				startVisit.current = null;
				publishStart(false);
				clearReaderSettle();
			},
			setFlight: (active, shift) => {
				if (active) clearSuspendedPin();
				flying.current = active;
				shiftEcho.current = shift;
				// Re-check backfill when scroll-to-tail finishes: a penultimate eased
				// frame can round scrollTop to the tail while `flying` is still true,
				// so the final write emits no scroll event after landing.
				if (!active) schedule();
			},
			pinToTail: () => {
				pinnedRef.current = true;
				lastReaderDirection.current = null;
				lastObservedTop.current = el.scrollTop;
				lastObservedRange.current = scrollRange(el);
				// A scroll-to-tail flight or a disclosure close lands somewhere
				// else in the conversation; the row sample has to be this one.
				tailAnchor.current = sampleAnchor();
				anchor.current = { sample: null, until: 0, inputRevision: 0 };
				layout.drop();
			},
			releaseTailPin: () => {
				pinnedRef.current = false;
				tailAnchor.current = null;
				lastObservedTop.current = el.scrollTop;
				lastObservedRange.current = scrollRange(el);
			},
		});
	}, [
		containerRef,
		acknowledgeOwnWrite,
		layout,
		publishStart,
		schedule,
		clearReaderSettle,
		clearSuspendedPin,
		sampleAnchor,
	]);

	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;

		// A scrollbar drag emits no input event of its own, so `scroll` is
		// attributed to the reader only inside this window. See the header.
		let dragUntil = 0;
		let markerPointerId: number | null = null;
		let lastFromTop = 0;
		if (deferListenerBaseline.current) {
			deferListenerBaseline.current = false;
			deferToMountFrame(() => {
				lastFromTop = distanceFromTop(el);
			});
		} else {
			lastFromTop = distanceFromTop(el);
		}

		// Input only opens a sample, even at the current clamp: a pending reveal
		// can move that clamp during the native animation. A restored view that
		// stays clamped has no travel to credit.
		const beginStartVisit = (
			source: "gesture" | "key" | "drag",
			preRead?: ScrollMetrics,
		) => {
			const slot = startSlotRef?.current;
			if (
				!visitEnabled.current ||
				!slot ||
				flying.current ||
				navigating.current
			)
				return;
			const scrollTop = preRead ? preRead.scrollTop : el.scrollTop;
			const clientHeight = preRead ? preRead.clientHeight : el.clientHeight;
			const scrollHeight = preRead ? preRead.scrollHeight : el.scrollHeight;
			if (
				clientHeight <= 0 ||
				scrollHeight - clientHeight - slot.offsetHeight <= 1
			)
				return;
			startVisit.current = {
				fromTop: Math.max(0, scrollTop),
				clientHeight,
				scrollHeight,
				at: performance.now(),
				source,
				moved: false,
			};
		};
		const endStartVisit = () => {
			startVisit.current = null;
		};
		const beginGesture = (
			source: "wheel" | "touch" | "drag",
			previous = nativeScroll.current,
			preReadRange?: number,
		) => {
			nativeScroll.current = {
				source,
				lastStepAt: performance.now(),
				phase: source === "drag" ? "moving" : "waiting",
				direction: 0,
				// Two input pulses can straddle a compositor step but precede its
				// single scroll event. The second pulse isn't an acknowledgement.
				fromTop:
					previous?.fromTop ??
					(source === "touch" ? lastFromTop : travel.current.fromTop),
				range: previous?.range ?? preReadRange ?? scrollRange(el),
				pendingStep: previous?.pendingStep,
			};
			// A click's drag grace must not reattribute a wheel or touch step.
			if (source !== "drag") dragUntil = Number.NEGATIVE_INFINITY;
		};
		const onScrollEnd = () => {
			// Chromium can deliver the preceding scrollend before the first
			// scroll of this key, with the *new* offset already in the DOM.
			const motion = nativeScroll.current;
			if (
				motion?.phase === "moving" &&
				motion.fromTop === distanceFromTop(el)
			) {
				// A wheel coast can produce scrollend on *each* step. Rebase now
				// but keep the offset witness for the next compositor update.
				motion.phase = "idle";
				clearReaderSettle();
				refreshReaderHold();
				schedule();
			}
			const pending = startVisit.current;
			// scrollend has no input identity. An interrupted PageUp can end
			// after the next keydown but before that key moves anything. Only
			// settle a key sample that has seen movement since the latest key.
			if (
				pending?.source === "gesture" ||
				(pending?.source === "key" && pending.moved)
			)
				endStartVisit();
		};
		const onWheel = (event: WheelEvent) => {
			if (event.deltaY === 0 || event.defaultPrevented || event.ctrlKey) return;
			// A scrollable tool result consumes its own wheel until the boundary.
			// Only an event that can chain out belongs to this transcript.
			// Walk `parentElement` with lightweight tag/classList/inline-style checks
			// instead of running a CSS `[style*='overflow']` selector at 120Hz.
			for (
				let node: Element | null =
					event.target instanceof Element ? event.target : null;
				node && node !== el;
				node = node.parentElement
			) {
				if (!hasNestedScrollHint(node)) continue;
				if (!el.contains(node)) break;
				if (node.scrollHeight <= node.clientHeight) continue;
				const style = window.getComputedStyle(node);
				const overflow = style.overflowY || style.overflow;
				if (overflow !== "auto" && overflow !== "scroll") continue;
				if (
					style.overscrollBehaviorY === "contain" ||
					style.overscrollBehaviorY === "none" ||
					(event.deltaY < 0
						? node.scrollTop > 0
						: node.scrollTop + node.clientHeight < node.scrollHeight)
				)
					return;
			}
			const metrics: ScrollMetrics = {
				scrollTop: el.scrollTop,
				scrollHeight: el.scrollHeight,
				clientHeight: el.clientHeight,
			};
			const range = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
			if (event.deltaY < 0) {
				if (range > 1) {
					pinnedRef.current = false;
					tailAnchor.current = null;
				}
				lastReaderDirection.current = "up";
				beginStartVisit("gesture", metrics);
			} else {
				lastReaderDirection.current = "down";
				endStartVisit();
			}
			const previous = nativeScroll.current;
			input(event.deltaY < 0 ? "up" : "down", true, false, metrics);
			beginGesture("wheel", previous, range);
		};
		const onTouch = (event: TouchEvent) => {
			if (event.defaultPrevented || event.touches?.length > 1) return;
			beginStartVisit("gesture");
			// touchmove can precede its first offset change. Wait for travel on
			// THIS scroller before spending demand (not a nested tool's drag).
			beginGesture("touch");
			armReaderSettle();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return;
			const pageKey =
				event.key === "ArrowUp" ||
				event.key === "ArrowDown" ||
				event.key === "PageUp" ||
				event.key === "PageDown" ||
				event.key === "End";
			if (
				pageKey &&
				(event.target !== el ||
					event.isComposing ||
					event.altKey ||
					event.ctrlKey ||
					event.metaKey ||
					event.shiftKey ||
					el.ownerDocument.getSelection()?.isCollapsed === false)
			)
				return;
			switch (event.key) {
				case "Home":
					// The one keystroke that means "start of conversation". Deliberate,
					// so it re-arms the latch: the terminal UI gives `ctrl+home` the
					// same standing for the same reason.
					if (scrollRange(el) > 1) {
						pinnedRef.current = false;
						tailAnchor.current = null;
					}
					lastReaderDirection.current = "up";
					beginStartVisit("key");
					input("up", false, true);
					break;
				case "ArrowUp":
				case "PageUp":
					/*
					 * `event.repeat` is the `continuous` flag, which is what removes this
					 * route's asymmetry with the wheel (design review round 1, D6). A held
					 * key auto-repeats, and a repeat IS a free-running gesture exactly as a
					 * wheel notch is: the reader is holding the capture down and the OS is
					 * reporting it. Passed as `false` (as it was), a reader holding PageUp
					 * at the wall could never reach the clamped-press arm, so the stop
					 * door opened only for notches more than `GESTURE_GAP_MS` apart --
					 * measured 1 page at 250ms spacing against 5 for the same cadence on the
					 * wheel. A single discrete press stays discrete, which is what the
					 * latch's own contract wants.
					 */
					if (scrollRange(el) > 1) {
						pinnedRef.current = false;
						tailAnchor.current = null;
					}
					lastReaderDirection.current = "up";
					beginStartVisit("key");
					input("up", event.repeat);
					break;
				case " ":
					// Space belongs to the focused control first. On the scroller,
					// Shift+Space is a native backward page, not a paging request.
					if (
						event.target === el &&
						!event.isComposing &&
						!event.altKey &&
						!event.ctrlKey &&
						!event.metaKey
					) {
						dragUntil = Number.NEGATIVE_INFINITY;
						markerPointerId = null;
						if (event.shiftKey) {
							if (scrollRange(el) > 1) {
								pinnedRef.current = false;
								tailAnchor.current = null;
							}
							lastReaderDirection.current = "up";
							beginStartVisit("key");
						} else {
							lastReaderDirection.current = "down";
							endStartVisit();
						}
					}
					break;
				case "ArrowDown":
				case "PageDown":
				case "End":
					lastReaderDirection.current = "down";
					endStartVisit();
					input("down", false);
					break;
				default:
					break;
			}
			if (pageKey) {
				// A click to focus may still be inside the drag grace period. The
				// key supersedes that attribution; a new pointerdown can take it back.
				dragUntil = Number.NEGATIVE_INFINITY;
				markerPointerId = null;
				const { clamped, fromTop, extent } = travel.current;
				const up = event.key === "PageUp" || event.key === "ArrowUp";
				const fromTail = distanceFromTail(el);
				if (up ? clamped : fromTail <= 0.5) {
					if (!up && event.key === "End") {
						pinnedRef.current = true;
						lastObservedTop.current = el.scrollTop;
						lastObservedRange.current = scrollRange(el);
						tailAnchor.current = sampleAnchor();
					}
					refreshReaderHold();
				} else if (
					event.key === "End" &&
					onJumpToLatest &&
					event.cancelable &&
					el.ownerDocument.activeElement === el
				) {
					// Native End targets a moving extent and Chromium can cancel it
					// on growth alone. The host already owns a cancellable flight to
					// the live tail, including reduced motion and conversation changes.
					event.preventDefault();
					onJumpToLatest();
				} else {
					nativeScroll.current = {
						source: "key",
						lastStepAt: travel.current.at,
						phase: "waiting",
						direction: up ? -1 : 1,
						fromTop,
						range: Math.max(0, extent - el.clientHeight),
					};
				}
			}
		};
		const onPointerDown = (event: PointerEvent) => {
			/*
			 * Any pointer press on the scroller opens the attribution window, not
			 * just one landing in the scrollbar gutter.
			 *
			 * The gutter test this replaces computed the scrollbar's band from
			 * `clientLeft`/`clientWidth`, which is correct arithmetic for a
			 * classic scrollbar and wrong wherever the platform draws an OVERLAY
			 * one: macOS overlay scrollbars take no layout width, so
			 * `clientWidth` spans the full box, the band is empty, and the test
			 * could never be true. Measured: a real press-drag-release on the
			 * scrollbar reached the hard top and issued 0 requests, while a wheel
			 * from the same position issued a page — the reader's most explicit
			 * "take me back" gesture was the one input the policy ignored.
			 *
			 * Widening it to the whole element costs nothing and is more honest:
			 * a press followed by scrolling is a reader dragging something (the
			 * scrollbar, or a text selection that auto-scrolls), and neither is
			 * layout motion. Presses that scroll nothing open a window that
			 * expires unused, because `onScroll` still requires the offset to
			 * have actually changed.
			 */
			dragUntil = Number.POSITIVE_INFINITY;
			if (!nativeScroll.current && !navigating.current && !flying.current)
				watchOffset(el, distanceFromTop(el));
			if (event.isPrimary && event.button === 0) {
				markerPointerId = event.pointerId;
				beginStartVisit("drag");
			}
		};
		const releaseStartDrag = () => {
			markerPointerId = null;
			if (startVisit.current?.source === "drag") endStartVisit();
		};
		const onPointerRelease = (event: PointerEvent) => {
			if (dragUntil === Number.POSITIVE_INFINITY)
				dragUntil = performance.now() + DRAG_TAIL_MS;
			if (event.pointerId !== markerPointerId) return;
			// Native motion can already be in the DOM while its scroll event is
			// still queued. Reconcile it on pointerup, without granting the start
			// claim the paging policy's grace period or spending the own-write slot.
			if (
				event.type === "pointerup" &&
				startVisit.current?.source === "drag" &&
				!flying.current &&
				!navigating.current
			) {
				const { scrollTop } = el;
				const ownWrite = ownWritePosition.current;
				if (ownWrite === null || Math.abs(scrollTop - ownWrite) > 1)
					observeStart(el, distanceFromTop(el), "scroll");
			}
			releaseStartDrag();
		};
		const onScroll = () => {
			let motion = nativeScroll.current;
			const { scrollTop: currentTop, scrollHeight, clientHeight } = el;
			const fromTop = Math.max(0, currentTop);
			const range = Math.max(0, scrollHeight - clientHeight);
			const fromTail = Math.max(0, range - currentTop);
			const metrics: ScrollMetrics = {
				scrollTop: currentTop,
				scrollHeight,
				clientHeight,
			};
			const prevObserved = lastObservedTop.current;
			const prevRange = lastObservedRange.current;
			const prevFromTail = Math.max(0, prevRange - prevObserved);
			lastObservedTop.current = currentTop;
			lastObservedRange.current = range;
			const step = motion?.pendingStep ?? 0;
			if (motion) motion.pendingStep = 0;
			// A correction and the next real step can share one scroll event.
			// The latest acknowledged position (including a committed translation)
			// supersedes the last event for drag attribution as well as travel.
			const previous =
				motion?.fromTop ?? Math.max(0, ownWritePosition.current ?? lastFromTop);
			const moved = fromTop - previous + step;
			let dragDelta = moved;
			lastFromTop = fromTop;
			if (ownWritePosition.current !== null) {
				// Both are read back from scrollTop; even a one-pixel step is real.
				const ours = currentTop === ownWritePosition.current;
				ownWritePosition.current = null;
				/*
				 * Our own correction: attribute nothing (clause A's second half).
				 * The claim was taken from our own write, so it is spent either
				 * way - a stale claim is exactly what R3-1 removed.
				 */
				if (ours && !step) {
					observeStart(el, fromTop, "layout", metrics);
					return;
				}
			}
			// An explicit flight's last write at the tail is an observation, not a
			// new trip that could suppress the landing's backfill decision.
			if (
				!motion &&
				moved !== 0 &&
				fromTail > 1 &&
				!anchor.current.sample &&
				!flying.current &&
				!navigating.current
			)
				motion = watchOffset(el, previous, range);
			let stationary = false;
			if (motion) {
				if (
					motion.source === "key" &&
					motion.phase === "idle" &&
					performance.now() - motion.lastStepAt >= GESTURE_GAP_MS
				) {
					motion.source = "scroll";
					motion.direction = 0;
				}
				const direction = motion.direction || Math.sign(moved);
				const delta = direction * moved;
				const growth = range - motion.range;
				const held = anchor.current.sample;
				// In normal top-down flow, Blink's `overflow-anchor: auto` shifts
				// `fromTop` by `+growth` on prepend (direction +1).
				const matchedGrowth = growth !== 0 && Math.abs(moved - growth) <= 1;
				const shift = held && !step && rangeShift(motion, range, fromTop);
				stationary = shift === "clamp";
				if (shift === "translation" && held) {
					const after = measureHeld(held.id, held.point);
					if (after) {
						// With rounded growth the visible residual can even point
						// the other way. Don't infer a drag against the row's travel:
						// `moved` is measured from the top, so a reader's own step
						// carries the row the OPPOSITE way (offset up, row down). A
						// residual with the offset's own sign is the browser rounding
						// its translation, not a drag.
						const residual = after.viewportOffset - held.viewportOffset;
						stationary = residual === 0;
						if (residual * moved > 0) dragDelta = 0;
					}
				}
				if (stationary) dragDelta = 0;
				const progressed =
					motion.source !== "key" ||
					growth === 0 ||
					direction < 0 ||
					delta > growth + 1;
				if (!stationary && delta > 0 && progressed) {
					const firstTouch =
						motion.source === "touch" && motion.phase === "waiting";
					if (firstTouch && !matchedGrowth) {
						input(direction < 0 ? "up" : "down", true, false, metrics);
						nativeScroll.current = motion;
					}
					// A delayed step or continued momentum past a reveal supersedes
					// both the pager's sample and any transaction retaining that row.
					anchor.current.sample = null;
					layout.drop();
					motion.phase = firstTouch && matchedGrowth ? "waiting" : "moving";
					motion.lastStepAt = performance.now();
					if (motion.source === "key") {
						clearReaderSettle();
					}
				} else if (motion.phase === "moving" && matchedGrowth) {
					// Even mid-trip a content-only scroll can emit its own scrollend.
					// Wait for fresh travel, or settle normally if the reader stopped.
					motion.phase = "waiting";
				}
				// A forced clamp can dispatch before ResizeObserver. Keep the old
				// range as proof until the held row has actually been reconciled.
				if (shift !== "clamp") {
					motion.fromTop = fromTop;
					motion.range = range;
				}
			}
			// Update authoritative tail-pinning state on non-own scroll events.
			if (range <= 1) {
				pinnedRef.current = true;
				tailAnchor.current = sampleAnchor();
			} else if (!flying.current && !navigating.current) {
				// No dead zone: a sub-pixel step off the tail is still the reader
				// leaving. The one decrease that is NOT theirs is layout clamping
				// the offset onto a range that just got shorter (a fold closing
				// under a pinned reader) - and there `scrollHeight` is rounded while
				// the real limit is not, so the clamped offset can sit up to half a
				// pixel short of the range we compute.
				const clampFloor = range < prevRange ? range - 0.5 : range;
				const movedUp =
					(currentTop < prevObserved || moved < 0) && currentTop < clampFloor;
				// Require `fromTail` to actually decrease so Blink's `overflow-anchor`
				// `+growth` shift on a prepend above can never masquerade as downward
				// reader travel toward the tail.
				const movedDown =
					!stationary &&
					currentTop > prevObserved + 0.5 &&
					fromTail < prevFromTail - 0.5;
				// Offset-only travel (e.g. a scrollbar) needn't bump the input revision.
				if (movedUp || movedDown) clearSuspendedPin();
				if (movedUp) {
					pinnedRef.current = false;
					tailAnchor.current = null;
					lastReaderDirection.current = "up";
				} else if (fromTail > TAIL_EPS_PX) {
					pinnedRef.current = false;
					tailAnchor.current = null;
				} else if (movedDown) {
					lastReaderDirection.current = "down";
					if (fromTail <= 2) {
						pinnedRef.current = true;
						tailAnchor.current = sampleAnchor();
					}
				}
			}
			const pending = startVisit.current;
			if (
				pending &&
				pending.source !== "drag" &&
				performance.now() - pending.at >= GESTURE_GAP_MS
			)
				endStartVisit();
			observeStart(
				el,
				fromTop,
				flying.current || navigating.current ? "layout" : "scroll",
				metrics,
			);
			/*
			 * Anything else that moved the viewport - the reader's own drag, the
			 * browser's anchoring, a re-clamp - re-reads the standing hold once the
			 * motion settles. See `refreshReaderHold` for the rules it applies.
			 * Not while a flight owns the offset (`flying`): the landing's own
			 * unclaimed event schedules the re-read once it is over.
			 */
			// While still waiting for the first native step, a stream's own
			// range changes must not restart the input settle indefinitely.
			if (
				!flying.current &&
				!(motion?.phase === "waiting" && scrollSettle.current) &&
				!(motion?.source === "key" && motion.phase === "moving")
			)
				armReaderSettle();
			if (dragDelta !== 0 && performance.now() <= dragUntil) {
				input(dragDelta < 0 ? "up" : "down", true, false, metrics);
				beginGesture("drag", nativeScroll.current, range);
				return;
			}
			// An observation. It can still complete a decision an earlier gesture
			// armed (the offset it was waiting on has now changed), but it can never
			// arm one.
			schedule();
		};

		const routeScroll = (event: Event) => {
			if (event.target !== el) return;
			onScroll();
		};
		el.addEventListener("wheel", onWheel, { passive: true });
		el.addEventListener("touchmove", onTouch, { passive: true });
		el.addEventListener("keydown", onKeyDown);
		el.addEventListener("scroll", routeScroll, {
			passive: true,
			capture: true,
		});
		el.addEventListener("scrollend", onScrollEnd);
		el.addEventListener("pointerdown", onPointerDown);
		window.addEventListener("blur", releaseStartDrag);
		window.addEventListener("pointerup", onPointerRelease);
		window.addEventListener("pointercancel", onPointerRelease);
		return () => {
			el.removeEventListener("wheel", onWheel);
			el.removeEventListener("touchmove", onTouch);
			el.removeEventListener("keydown", onKeyDown);
			el.removeEventListener("scroll", routeScroll, true);
			el.removeEventListener("scrollend", onScrollEnd);
			el.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("blur", releaseStartDrag);
			window.removeEventListener("pointerup", onPointerRelease);
			window.removeEventListener("pointercancel", onPointerRelease);
			// Reset the handles, do not merely cancel them. `schedule` uses
			// `pump.current` as a "already queued this frame" latch, so a handle
			// left non-zero after its frame was cancelled makes every later
			// `schedule()` return early and the hook goes permanently deaf. This
			// effect re-runs whenever its deps change, which happens on the first
			// commit after mount - so the wedge was not a rare race, it was the
			// steady state: measured in the running app, wheel events reached the
			// listener (6 of 6) and the pump never evaluated a single decision.
			if (pump.current) cancelAnimationFrame(pump.current);
			pump.current = 0;
			if (settleTimer.current) clearTimeout(settleTimer.current);
			settleTimer.current = 0;
			clearReaderSettle();
			nativeScroll.current = null;
		};
	}, [
		armReaderSettle,
		clearReaderSettle,
		containerRef,
		deferToMountFrame,
		input,
		layout,
		measureHeld,
		observeStart,
		onJumpToLatest,
		clearSuspendedPin,
		refreshReaderHold,
		sampleAnchor,
		schedule,
		startSlotRef,
		watchOffset,
	]);

	/*
	 * Tail-follow and anchor hold driven by the extent itself rather than by the
	 * events that happened to change it.
	 *
	 * A `ResizeObserver` on the content wrapper fires after layout on the same
	 * frame as each authored height, with zero forced layout. When pinned to the
	 * live tail it keeps `scrollTop` at `scrollRange(el)` unless the compositor
	 * has already scrolled upward ahead of passive input delivery.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: `contentKey` is not read in the body; it is here because the effect must RE-RUN when the observed content node appears, which the analyser cannot infer from a querySelector
	useEffect(() => {
		const el = containerRef.current;
		// By its own marker, never by position. `firstElementChild` was the
		// content wrapper only in a production build: in development the
		// transcript renders a `sr-only` performance readout ahead of it, so the
		// observer watched a zero-height span that never changes size and the
		// anchor was never re-asserted. A structural assumption that holds in one
		// build mode and not the other is not an assumption worth keeping.
		const content = el?.querySelector<HTMLElement>(
			"[data-lo-transcript-content]",
		);
		// A transcript that mounts EMPTY has no content node yet, and this effect's
		// other deps do not change when the first row arrives — so the attachment
		// was incidental rather than guaranteed. `contentKey` changes when the
		// transcript stops being empty, which is exactly when the node appears.
		if (!el || !content) return;
		const observer = new ResizeObserver(() => {
			// Follow the live tail without a commit (a streamed token changes the
			// content's size and nothing else). `writeLayout` yields to a reader
			// the compositor has already moved; see its departure race guard.
			syncTailLayout();
			correctAnchor();
			if (startVisit.current || visitedStart.current) {
				observeStart(el, distanceFromTop(el), "resize");
			}
			schedule();
		});
		observer.observe(content);
		observer.observe(el);
		return () => observer.disconnect();
	}, [
		containerRef,
		correctAnchor,
		observeStart,
		schedule,
		contentKey,
		syncTailLayout,
	]);

	// Geometry the policy reads can change without any event at all — a durable
	// page landing turns `hiddenRows` positive, exhausting the backend turns
	// `hasMore` false — so a change in either is a reason to re-decide.
	//
	// The rule sees these as "more dependencies than necessary" because
	// `schedule` reads them through the `live` ref rather than from the closure.
	// That indirection is the point: the rAF pump must not be re-created per
	// render, so its inputs travel by ref and the re-decide has to be triggered
	// by the values themselves.
	// biome-ignore lint/correctness/useExhaustiveDependencies: values are read through a ref by design
	useEffect(() => {
		schedule();
	}, [schedule, hiddenRows, hasMore, rowCount]);

	/*
	 * Correct the anchor BEFORE the browser paints the rows that moved it.
	 *
	 * The ResizeObserver above is the general safety net - it catches growth
	 * nobody enumerated, like a late image - but it is delivered AFTER layout,
	 * so the frame that mounted the new rows is painted uncorrected and the
	 * reader sees exactly one lurch before it snaps back. Measured: a 6338px
	 * single-frame displacement with a net drift of 0.00px, which is the
	 * signature of a correction arriving one frame late rather than not at all.
	 * A net-zero jump is still a jump; it is the frame-to-frame number that
	 * describes what the eye sees.
	 *
	 * `useLayoutEffect` runs after the DOM is updated and before paint, so the
	 * correction lands in the same frame as the layout change that caused it -
	 * and it runs on EVERY COMMIT, not on `rowCount` alone (fold rounds,
	 * 2026-09-27). The widening is itself a measured finding: `rowCount` changes
	 * when rows ARRIVE, but a fold's body unmounting changes the transcript's
	 * height WITHOUT changing it, and the collapse's 228px displaced every
	 * settled row in the frame no correction ran (the operator's report: "even
	 * in that case where they collapse, it shouldn't result in the conversation
	 * shifting"). The drift computation is what keeps the every-commit run free:
	 * a commit that moved nothing computes zero and writes nothing.
	 */
	// Advance `commitSeq` whenever landed rows/paging metadata actually commit
	// to the DOM, without firing on `revealInFlight`-only re-renders.
	useLayoutEffect(() => {
		void rowCount;
		void hiddenRows;
		void hasMore;
		commitSeq.current += 1;
		live.current.commitSeq = commitSeq.current;
	}, [rowCount, hiddenRows, hasMore]);

	useLayoutEffect(() => {
		// `rowCount` stays read for the reason it exists in this signature: it is
		// the caller's row-arrival signal, now one of the commits this runs on
		// rather than the only trigger.
		void rowCount;
		// Re-sample the filled window before paint, but not if another step
		// has already superseded this landing. No reads on ordinary commits.
		const motion = nativeScroll.current;
		if (motion?.awaitingLanding && motion.phase === "idle" && !pendingTravel())
			refreshReaderHold();
		// Short-circuit before touching any DOM layout property (`scrollTop`,
		// `getBoundingClientRect`) when no anchor sample is held (e.g. tail-pinned
		// streaming commits).
		if (anchor.current.sample === null) return;
		correctAnchor();
	});

	/*
	 * One statement per act, and the loading paint outranks the two sentences that
	 * ask for a gesture. `loadingOlder` is the session hook's own in-flight flag
	 * and `revealInFlight` the policy's, so the row stays on "Loading earlier
	 * messages" from the moment a reveal is dispatched until the page's rows are
	 * actually on screen — including the window in which a landed page's rows are
	 * still held back and the count would otherwise be painted at a reader who
	 * cannot see it yet. See the note on `revealInFlight`.
	 *
	 * A FAILURE OUTRANKS THE TWO SENTENCES THAT ASK FOR A GESTURE (design §1.5
	 * D4/D9). The row used to paint `failed` only once the automatic retry budget
	 * was spent AND nothing was held back, so a reader whose asks were all failing
	 * while rows were still windowed read "Earlier history above — scroll up to
	 * load": it asked them to do the one thing that could not work. `olderFailed`
	 * is the session's single owner of that fact and now decides on its own —
	 * UNLESS a reveal the reader could see has landed since the failure
	 * (`failureSuperseded`, agent review round 1, M3), because then the row's
	 * advice is true again and a past blip must not keep claiming the reader has
	 * no way forward.
	 *
	 * AND THE END CLAIM IS GATED ON PROOF (remote-load-hydration). "Start of
	 * conversation" is a statement about the CONVERSATION, and `hasMore: false`
	 * alone cannot carry it: a read that never saw the conversation reports the
	 * same false `has_more` as a conversation with nothing behind it (the stored
	 * remote session's cold open — an empty page from a facade with no owner).
	 * `hydrationProven` is the transcript's own proof that a page has been read
	 * for this session, so the exhausted arm requires it and an unproven
	 * transcript gets the retry-able "not loaded" arm instead — never the end
	 * copy, and never a dead end. AND THE PRESS ON THAT ARM IS ACKNOWLEDGED:
	 * `historyReadPending` paints the sibling `loading` row while the read the
	 * press fired is out, because a control whose press repaints an identical
	 * row is a control that reads as dead (UX round 1, U1).
	 */
	const slotState: OlderHistoryState =
		loadingOlder || revealInFlight
			? "loading"
			: olderFailed && !failureSuperseded
				? "failed"
				: hiddenRows > 0
					? "windowed"
					: hasMore
						? "idle"
						: hydrationProven
							? "exhausted"
							: historyReadPending
								? "loading"
								: "unproven";

	// A paused plan can be the only reason a short view overflows. Make the
	// start reachable while it's open, but remeasure in the closing commit:
	// waiting for ResizeObserver would paint the empty 44px header for a frame.
	const borrowedStart = useRef<{ plan: Element; refresh: () => void } | null>(
		null,
	);
	useLayoutEffect(() => {
		const borrowed = borrowedStart.current;
		if (borrowed && !borrowed.plan.isConnected) borrowed.refresh();
	});

	// A freshly painted conversation that fits needs no empty 44px header. Once
	// a view has used the reserve for paging, cached rows, or genuinely tall
	// history, keep it until the view changes: taking it away on a resize or the
	// last page could move the reader's oldest row. When a compact tail first
	// grows past one screen the new reserve is above it, not under the tail.
	// biome-ignore lint/correctness/useExhaustiveDependencies: remeasure in the commit that changes the view or mounts different rows
	useLayoutEffect(() => {
		const el = containerRef.current;
		const slot = startSlotRef?.current;
		const previous = reserveView.current;
		const sameSession =
			sessionKey !== null && previous.sessionKey === sessionKey;
		// A replacing read advances the epoch just like clear, but only this
		// same-session cached-to-authoritative handoff still has painted rows.
		const cachedHandoff =
			sameSession &&
			previous.cached &&
			!cachedStartReserve &&
			slot &&
			startMarkerEnabled &&
			hydrationProven &&
			rowCount > 0;
		if (
			previous.sessionKey !== sessionKey ||
			(previous.viewEpoch !== viewEpoch && !cachedHandoff)
		) {
			reserveLocked.current = false;
		}
		reserveView.current = { sessionKey, viewEpoch, cached: cachedStartReserve };
		if (cachedStartReserve || (slot && slotState !== "exhausted")) {
			reserveLocked.current = true;
		}
		if (!el || !slot || reserveLocked.current) {
			setCompactStartSlot(false);
			return;
		}
		const refresh = () => {
			if (el.clientHeight <= 0 || reserveLocked.current) return;
			if (borrowedStart.current?.plan.isConnected) return;
			borrowedStart.current = null;
			const tall = startSlotTall(el, slot, sendFloor?.current ?? null);
			if (tall) {
				const plan = el.querySelector('[data-inline-todos="paused"]');
				if (plan) borrowedStart.current = { plan, refresh };
				else {
					reserveLocked.current = true;
					observer.disconnect();
				}
			}
			setCompactStartSlot(!tall);
		};
		const observer = new ResizeObserver(refresh);
		observer.observe(el);
		if (slot.parentElement) observer.observe(slot.parentElement);
		if (deferReserveMount.current) {
			deferReserveMount.current = false;
			/*
			 * A traced switch mount measures the start slot on the mount frame, not in
			 * the click task. `flushSync` keeps the compact-slot decision in the frame
			 * that paints: the state lands before that frame's style/layout/paint, so
			 * the first painted frame is the one an unbudgeted mount produced.
			 */
			deferToMountFrame(() => {
				flushSync(refresh);
			});
		} else {
			refresh();
		}
		return () => {
			observer.disconnect();
			borrowedStart.current = null;
		};
	}, [
		cachedStartReserve,
		containerRef,
		contentKey,
		hydrationProven,
		rowCount,
		sessionKey,
		slotState,
		startMarkerEnabled,
		startSlotRef,
		viewEpoch,
	]);

	/*
	 * The completion walk's authorisation, in the module's own terms. See the
	 * handle's docstring for why it reads the live geometry and the policy's own
	 * clock instead of taking a snapshot: `state.current` is the same object
	 * `decide` reduces, so "the reader has been quiet for `SETTLE_MS`" here
	 * means exactly what it means to a spend.
	 */
	const mayAutoWalk = useCallback((): boolean => {
		if (performance.now() - state.current.lastInputAt < SETTLE_MS) return false;
		return measure()?.followingTail === true;
	}, [measure]);
	/** The tail half alone, for callers that already hold the clock (see the type). */
	const followingTail = useCallback(
		(): boolean => measure()?.followingTail === true,
		[measure],
	);

	return {
		layout,
		disclosurePin,
		slotState,
		showConversationStart:
			startMarkerEnabled &&
			slotState === "exhausted" &&
			!compactStartSlot &&
			atVisitedStart,
		compactStartSlot: compactStartSlot && slotState === "exhausted",
		requestOlder,
		mayAutoWalk,
		followingTail,
		syncTailLayout,
		acknowledgeOwnWrite,
	};
}
