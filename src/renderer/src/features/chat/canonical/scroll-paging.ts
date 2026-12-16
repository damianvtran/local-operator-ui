/**
 * When the transcript is allowed to reveal older conversation, and by how much
 * the scroller must be corrected so the reader does not see it happen.
 *
 * This module is deliberately pure: no React, no DOM, no timers. The hard part
 * of scroll-driven paging is not the fetch, it is the policy — which motion
 * counts as a request for more history, how many requests a fling is allowed to
 * become, and when a gesture that is merely resting against the top edge stops
 * being a request at all. That policy is a state machine, and a state machine
 * that can only be exercised by flinging a real trackpad is a state machine
 * nobody can prove. `scripts/transcript-paging.test.mjs` drives every clause
 * below in memory.
 *
 * The semantics mirror the terminal UI's bounded-resume paging
 * (in the sibling `local-operator` repository — `local_operator/tui/app.py`:
 * `_transcript_scrolled`, `_check_resume_page`; `local_operator/tui/widgets/
 * transcript.py`: the latch contract documented on `_on_user_scroll`), so a
 * reader who learned how history loads in the terminal
 * meets the same behaviour here. Where this file diverges it says so and why —
 * the two surfaces have different input vocabularies (a wheel is not a Textual
 * key binding) and different units (pixels, not terminal rows).
 *
 * The six rules, in the order they bite:
 *
 * 1. DEMAND IS INPUT, NEVER LAYOUT. Only a real upward gesture arms a demand.
 *    A resize, a streaming token lengthening the transcript, an image settling
 *    into its intrinsic height, or this module's own anchor correction all move
 *    the scroll offset, and none of them is a reader asking for more history.
 *    The caller is responsible for only reporting real input to `noteInput`;
 *    this module never infers demand from geometry alone.
 * 2. AT MOST ONE DEMAND, AT MOST ONE RETAINED, AND ONE FETCH PER ACT — EXCEPT
 *    WHERE THE READER IS PROVABLY NOT TRAVELLING. A fling
 *    is dozens of wheel events; it is one request for older messages. While a
 *    page is in flight a further gesture retains exactly one follow-up demand,
 *    and a downward gesture cancels it — the reader turned around, so the debt
 *    is void. An ACT spends at most one round trip, however many walls the
 *    reader's momentum crosses — in EITHER direction: a reversal inside one
 *    act (a downward notch, then up again, both inside `GESTURE_GAP_MS`) voids
 *    the retained demand and the latch, but it does NOT refill the budget, so
 *    a jiggle is still one act and one round trip (round-3 review F1/Q2). The
 *    operator's report is what an unbounded
 *    chain looks like ("it keeps loading in chunks and goes into a loop until
 *    it loads all the way back to the start"), and the terminal UI's contract
 *    is the same one — `_check_resume_page` spends one page, and the next
 *    request needs a fresh act. The act's network budget is `actFetchSpent`;
 *    the next fetch after it needs `GESTURE_GAP_MS` of quiet and a new push,
 *    or the deliberate affordance. A FAILED fetch does not spend the budget —
 *    rule G's bounded retry owns that case, so the reader's live gesture
 *    asking again is honoured (round-1 review F2). Local widens are not
 *    budgeted, because they show the reader rows already in hand rather than
 *    crossing the network.
 *
 *    THE EXCEPTION, and the number it carries (design review round 1, D5 — the
 *    rule above understated the act's spend by 12x and the code was right, so
 *    the TEXT moved). A reader pinned at the hard top is not travelling and not
 *    crossing any wall: their press moves the content by nothing, and the
 *    reported snag was this rule refusing them a page per press forever. So the
 *    STOP at a clamped edge buys a page (`decide`'s stop-door, gated on
 *    `pressDemand` — proven clamped provenance — `clampLatched`, `!actTravelled`
 *    and `actAsks < MAX_ACT_ASKS`). The act's bound is therefore expressed as a
 *    SUM rather than as one: one act buys at most `MAX_ACT_ASKS` (12) round
 *    trips, charged through `spend` whether the door was the reader's own
 *    arrival or a stop at the edge, and a travelling act still spends exactly
 *    one because its first real notch sets `actTravelled` and shuts the door for
 *    the rest of the act.
 * 3. SPEND WHEN THE MOTION HAS SETTLED, OR AT THE HARD TOP. A demand is spent
 *    after `SETTLE_MS` of input silence, or at the hard top where the content
 *    has stopped moving because it cannot move further. There is deliberately
 *    no third trigger: a reveal dispatched while the viewport TRAVELS lands
 *    under a moving reader, and every freshly mounted wall in front of that
 *    reader bought the next spend — the chain the operator reported as "it
 *    keeps me at the same percentage of scroll which then keeps me at the
 *    top". The discriminating readings are the committed frames: reveals
 *    dispatched on approach fall to 3→1, 3→1, 7→0, 6→1, and the anchor hold's
 *    own frame delta (`maxAnchorFrameDeltaPx`) is 0 on both arms. (The
 *    distance-from-top figure is NOT quoted for this — it spans the reader's
 *    own wheel motion and the fixed arm reproduces it; round-3 review F3.) The terminal UI behaves the same way and it is
 *    the feel this surface is asked to match: its `_check_resume_page` defers
 *    while the scroller is animating and spends at a stop or against the edge.
 * 4. THE LATCH DOES NOT RE-ARM UNDER A CLAMPED GESTURE. A held scrollbar or a
 *    trackpad resting at the top emits input indefinitely while the content is
 *    already as far up as it goes. That is one act, not a thousand, so after a
 *    demand has been spent at the hard top only a DELIBERATE act re-arms it —
 *    clicking the affordance, or a keystroke that means "start of
 *    conversation". This is the clause that stops a resting finger from
 *    walking the whole conversation into memory. The load affordance also works
 *    for already-fetched rows held back by the render window.
 * 5. LOCAL GROWTH BEFORE NETWORK GROWTH. Rows already fetched but not mounted
 *    (the render window) are free to reveal; a durable page is a round trip.
 *    Revealing both for one gesture would show the reader two reveals stacked,
 *    so the window is widened first and the network is only reached once the
 *    window holds everything it has.
 * 6. A LANDED DURABLE PAGE OWES THE WIDEN THAT MAKES IT VISIBLE. A page can
 *    land with its rows still held back by the render window — measured: rows
 *    200 -> 200 with `hiddenRows` 0 -> 60 — which is a reveal the reader cannot
 *    see while the slot tells them to scroll up for it. Exactly one widen is
 *    authorised per landed page, and only while that page's rows are actually
 *    held back, so the chain bound rule 5's history needed is untouched: the
 *    one widen a page needs to be seen at all is not a chain.
 */

/**
 * Input silence, in milliseconds, before an armed demand may be spent.
 *
 * 120ms is about two frames past the end of a trackpad gesture's momentum
 * reporting and well inside the ~200ms at which a delay reads as a response
 * rather than as lag. Lower and a fling's own gaps split it into several
 * demands; higher and a reader who stops at the top waits on us visibly.
 */
export const SETTLE_MS = 120;

/**
 * Quiet period after which further input counts as a NEW gesture.
 *
 * Bounds an ACT rather than a position: the clamp latch (rule 4) refuses to
 * re-arm while one gesture keeps reporting itself against the top edge, and
 * this is what tells it that gesture is over. 400ms clears a trackpad's
 * momentum tail — which keeps emitting for a few hundred ms after the fingers
 * lift, and would otherwise split one flick into several acts — while staying
 * far below the pause between two deliberate flicks.
 */
export const GESTURE_GAP_MS = 400;

/**
 * The prefetch zone: how close to the top of the content a demand may be spent,
 * as a fraction of the viewport with a floor and a ceiling.
 *
 * The terminal UI uses `RESUME_PAGE_TRIGGER_ROWS = 4` — four rows short of the
 * top, so the reader never hits a hard stop and concludes the conversation
 * starts there. Rows here have no fixed height (one is a line of prose, the
 * next is a fifty-line tool output), so the equivalent is expressed against the
 * one length that is always meaningful: the viewport. Half a viewport is the
 * distance a reader covers in roughly one deliberate scroll, which is the
 * budget the page has to arrive in.
 *
 * The floor keeps the zone usable in a short window (a narrow side panel), and
 * the ceiling stops a tall display from arming a demand while the reader is
 * still most of a screen away from needing it.
 */
export const ZONE_FRACTION = 0.5;
export const ZONE_MIN_PX = 320;
export const ZONE_MAX_PX = 900;

/**
 * Movement of the reader's OWN notches since the latch was set, above which the
 * gesture is travelling rather than resting.
 *
 * 64px sits above the 24px clamp-follow the browser performs when a landing
 * grows the extent under a pinned reader (measured: `scrollHeight` +24px with
 * `scrollTop` -24px and no input at all) and below the 80px a real travelling
 * notch moves at the wall. What it guards is rule 4's memory bound: a resting
 * finger's notches move the content by ZERO (measured: 62 consecutive clamped
 * notches, `scrollTop` constant), so they can never clear the latch.
 */
export const TRAVEL_MIN_PX = 64;

/**
 * Distance from the top edge within which the content counts as clamped.
 *
 * Not zero: fractional device pixels and the sub-pixel arithmetic of a
 * `column-reverse` scroller mean the hard top is reached at 0.5px as often as
 * at exactly 0.
 */
export const HARD_TOP_PX = 2;

/** Distance from the newest row within which the reader is following the tail. */
export const TAIL_EPS_PX = 24;

/**
 * Consecutive durable-page failures after which only a deliberate act retries.
 *
 * Bounded rather than absent because the common failure is transient (the
 * backend is restarting, the socket is reattaching) and asking the reader to
 * click through a blip is worse than trying again. Bounded rather than
 * unbounded because a persistent failure plus an automatic retry is a loop that
 * hammers a backend nobody is watching. The terminal UI caps its own
 * invalidation retries the same way (`_OLDER_PAGE_MAX_RETRIES`) and then states
 * the fault instead of live-locking.
 */
export const MAX_AUTO_ATTEMPTS = 3;

/**
 * Durable pages a transcript that cannot scroll may chain without a gesture.
 *
 * A conversation shorter than the viewport has no scrollbar, so there is no
 * upward gesture available to ask with, and a reader would be left looking at a
 * "Load earlier messages" button as the only way to see a conversation that
 * already fits on screen. Four pages of 100 rows is far past the point where the
 * scroller becomes scrollable in any real window, so the bound is a stop against
 * a pathological transcript (thousands of empty records), not a normal limit.
 */
export const MAX_CHAIN_FETCH = 4;

/**
 * Full viewports of older history kept above the resting tail viewport so the
 * screen stays full and "Load earlier messages" stays at least one screen up.
 */
export const BACKFILL_VIEWPORTS = 1;

/** Minimum overflow above the viewport required to satisfy automatic backfill. */
export const backfillOverflowPx = (clientHeight: number): number =>
	clientHeight > 0 ? Math.ceil(clientHeight * BACKFILL_VIEWPORTS) : 0;

/**
 * Durable pages one automatic viewport+buffer backfill episode may fetch.
 * Bounded at or below `MAX_ACT_ASKS` so condensed conversations reliably fill
 * the viewport plus buffer without unbounded network loops.
 */
export const MAX_BACKFILL_FETCH = 8;

/**
 * Consecutive INVISIBLE reveals one act may chain (loader-continuity 1b).
 *
 * THE REVEAL IN THE READER'S CURRENCY. Rule 2 spends one round trip per act,
 * which is right when the page it buys changes what is on screen and useless
 * when it does not: a page whose rows all fold into a bar, or an empty page
 * whose cursor simply moved, answers a gesture with nothing. Measured against
 * the operator's real-shape journal, a 618-row run painted 4-7 rows across
 * window 60..300 - TEN gestures of nothing, and the bar's own count and `Took`
 * clause only arrived after all thirteen pages had been pulled by hand. So an
 * act whose reveal the reader CANNOT SEE is not answered by it: the round trip
 * is refunded, the continuation is re-armed, and the counter below bounds the
 * chain. The first VISIBLE reveal ends it (that is what keeps round 1's runaway
 * chain closed - the chain stops at the first thing the reader can see).
 *
 * Twelve is `JUMP_MAX_PAGES`, the same budget a rail jump walks, and a test
 * pins the two equal so the reader's chain and a jump cannot disagree.
 */
export const MAX_CHAIN_INVISIBLE = 12;

/**
 * The most round trips ONE ACT may buy, summed over every door that can spend
 * without fresh input.
 *
 * WHY A SUM AND NOT JUST EACH DOOR'S OWN BOUND (QA round 1, Q-4 — measured, not
 * reasoned). Each door already had a bound: the unscrollable pane's chain
 * `MAX_CHAIN_FETCH`, the invisible-reveal chain `MAX_CHAIN_INVISIBLE`, rule 6's
 * owed widen (local, so no round trip). But they are doors on the SAME act, and
 * an act can walk through more than one: on the tall-run journal one real wheel
 * notch produced FIFTEEN `sessions.history` asks against a stated bound of
 * twelve, because the pane's first pages ran the short-content chain and the
 * reveals that landed kept the invisible chain open behind it. A bound that only
 * holds per door is not a bound the reader can rely on, and the number they can
 * rely on is the one this file states: one act, one chain's worth.
 *
 * It is `MAX_CHAIN_INVISIBLE` by construction rather than a second number — the
 * quantity being bounded is the same one (an act's worth of history), and the
 * tests pin the equality so the two cannot drift apart.
 *
 * WIDENS ARE NOT COUNTED. A widen reveals rows the transcript already has; it
 * costs no round trip, and the local growth path stays bounded by
 * `MAX_CHAIN_WIDEN`. The align WALK is not counted either: it is a different
 * actor (the app completing a settled turn's own bar at open, bounded per run by
 * `ALIGN_WALK_MAX_PAGES`) and it never spends on a reader's act.
 */
export const MAX_ACT_ASKS = MAX_CHAIN_INVISIBLE;

/**
 * Growth below which a reveal is INVISIBLE to the reader, in px.
 *
 * A floor rather than a fraction alone: a short window (a narrow side panel)
 * with a 35% threshold would call two rows of prose a visible reveal. 120px is
 * about six ordinary transcript rows - more than a mount can be mistaken for,
 * and far below the ~one-viewport growth a real page produces.
 */
export const INVISIBLE_GROWTH_MIN_PX = 120;

/**
 * Growth below which a reveal is INVISIBLE, as a fraction of the viewport.
 *
 * The other half of the same test: what a reader can SEE is a fraction of what
 * they can see at once, so a tall display needs more than a short one before a
 * reveal counts. 35% is roughly a third of a screen - clearly less than a
 * deliberate scroll - and the floor above keeps the small-viewport case honest.
 */
export const INVISIBLE_GROWTH_FRACTION = 0.35;

/**
 * Local-window widenings one reveal may chain.
 *
 * Free in the sense that matters here — no round trip — but not free to mount,
 * so it is still bounded. Twelve steps of `WINDOW_STEP` rows covers any
 * viewport; the bound exists so a bug in the geometry cannot spin.
 */
export const MAX_CHAIN_WIDEN = 12;

/**
 * Painted rows below which a reveal is INVISIBLE to the reader, in ROWS.
 *
 * The row-space twin of `INVISIBLE_GROWTH_MIN_PX`, and the currency the reader
 * actually consumes. The px constants measure anchor DISPLACEMENT, which is only
 * produced by a row crossing the viewport top — a local WIDEN whose landing
 * paints nothing displaces nothing, and its settle is `network: false`, so under
 * the px test it could not be scored invisible at all (see `noteSettled`). The
 * count this replaces it with is the same one `widenTarget` searches against
 * (`turn-collapse-model.ts: paintedRows`), sampled through the same accessor, so
 * there is one measurement rather than two.
 *
 * Eight is that function's `minVisibleRows` default: about half a viewport of
 * ordinary rows, and the smallest reveal a reader can be said to have been shown.
 */
export const INVISIBLE_PAINT_MIN_ROWS = 8;

/**
 * Reveals ONE ACT may chain, summed over BOTH doors.
 *
 * The cross-door ceiling neither per-door bound can state on its own: a reveal
 * the reader cannot see is re-armed through whichever door `growth` names at
 * that moment, so a condensed transcript alternates widen and page and is bounded
 * by neither `MAX_CHAIN_WIDEN` nor `MAX_CHAIN_INVISIBLE` alone. It is
 * `MAX_CHAIN_INVISIBLE` by the same construction argument as `MAX_ACT_ASKS` (one
 * act's worth of history), and it is counted on the reveal, which both doors
 * share, so the two cannot drift apart.
 */
export const MAX_CHAIN_REVEALS = MAX_CHAIN_INVISIBLE;

/**
 * Anchor drift below which no correction is applied.
 *
 * Sub-pixel drift is measurement noise from `getBoundingClientRect`, and
 * writing `scrollTop` to chase it would emit a scroll event per frame for a
 * displacement no reader can see.
 */
export const ANCHOR_EPSILON_PX = 0.5;

/** What a spent demand asks the view to do. */
export type PagingAction = "none" | "widen" | "fetch";

export type PagingState = {
	/** A demand is armed and waiting to be spent. */
	armed: boolean;
	/**
	 * The armed (or retained) demand came from an explicit ask rather than from
	 * a gesture, so it bypasses the zone and the settle debounce: a reader who
	 * clicked "Load earlier messages" is not making a prediction about where
	 * they are, they are stating what they want.
	 */
	deliberate: boolean | "history-control";
	/** One follow-up demand held while a reveal is in flight. */
	retained: boolean;
	/** A reveal is in flight; nothing else may be spent. */
	busy: boolean;
	/**
	 * The previous reveal settled and may legitimately be followed by another
	 * without fresh input — the local window still has rows in the zone, or the
	 * scroller is still not scrollable. Bounded by the chain counters.
	 */
	continuation: boolean;
	/**
	 * An automatic viewport+buffer backfill episode is active while the reader is
	 * resting at the tail on an underfilled transcript. Cleared immediately on
	 * any reader input, failure/abort, tail departure, exhaustion, or bound hit.
	 */
	backfilling: boolean;
	/** A demand has been spent at the hard top; see rule 4. */
	clampLatched: boolean;
	/**
	 * The act that is live right now has already spent its round trip.
	 *
	 * Rule 2's budget, and the one thing that bounds a document-order chain:
	 * a fling's momentum can cross wall after wall as each reveal mounts the
	 * next one, and every crossing looks like a fresh arrival. It is not — the
	 * act is one gesture, and the operator's report (a scroll-up that loads
	 * every remaining page in a loop) is what spending per crossing produces.
	 * Set by a `fetch` spend; cleared by a notch that OPENS A NEW ACT — the
	 * notch's own direction does not matter — and by a deliberate one; widens
	 * are deliberately not
	 * budgeted, because showing rows the reader already has is not a request.
	 */
	actFetchSpent: boolean;
	/**
	 * The reader's own notches have moved since the CURRENT latch was set.
	 *
	 * Movement, not position — and a record rather than a decision: the swallow
	 * branch of `noteInput` uses it to release the latch exactly once per ACT, so
	 * the arrival a travelling reader makes at the wall is a fresh arrival rather
	 * than a swallowed one, while a finger resting on the top edge (whose notches
	 * move the content by nothing) can never earn the release at all. Cleared when
	 * a notch opens a new act and when the reader turns around — one release per
	 * act is the same unit every other bound in this file is expressed in, and it
	 * is what a held gesture's 200 notches are measured against.
	 */
	travelledSinceLatch: boolean;
	/**
	 * Whether ANY notch in the CURRENT act reported the reader's own travel.
	 *
	 * The discriminator that separates the reported snag from the operator's
	 * earlier report, and the reason it is a field rather than a local: both are
	 * "push at the hard top inside one act", and the act budget refused them
	 * identically. What differs is how the reader GOT to the wall. A fling
	 * travelling under momentum crosses wall after wall as each reveal mounts the
	 * next one -- its notches move the content, and answering it once per wall is
	 * the loop (`MAX_ACT_ASKS`' own case, "a fling that crosses two walls spends
	 * exactly one fetch"). The snag is the opposite reader: pinned so hard the
	 * content CANNOT move, whose notches report zero travel for the whole act.
	 *
	 * Cleared where the other act fields are cleared (a notch that opens a new
	 * act), and set by any in-act notch that reported travel at or above
	 * `TRAVEL_MIN_PX` -- so an act that travelled keeps the original refusal, and
	 * the act budget's meaning for a travelling gesture is untouched.
	 *
	 * THE THRESHOLD IS `TRAVEL_MIN_PX`, NOT ZERO, and that is load-bearing rather
	 * than tidy (design review round 1, D2). `travelledPx` is sampled from the
	 * scroller's own offsets at the input event -- a signal this file elsewhere
	 * treats as noisy at the ±24px the browser's clamp-follow produces, and which
	 * `TRAVEL_MIN_PX` exists to require PROOF of before believing ("a clamped
	 * notch moves the content by ZERO"). A `> 0` test here would let one pixel of
	 * sub-pixel layout rounding or fractional DPI shut the stop-door for the rest
	 * of the act -- silently restoring the reported snag for exactly the reader
	 * this change is for. It must also agree in DIRECTION with
	 * `travelledSinceLatch` beside it, which needs >= `TRAVEL_MIN_PX` to OPEN a
	 * release: one threshold, used the same way, in both.
	 */
	actTravelled: boolean;
	/**
	 * The standing demand was armed by a CLAMPED PRESS at the wall.
	 *
	 * Provenance the stop-door needs and no other field carries. Two demands can
	 * stand at the same edge with the same geometry and differ in where they came
	 * from: one armed by a notch pressed against an edge that cannot move (the
	 * snag -- its reader has nothing else to give), and one armed OFF the wall
	 * that travelled on to the next one (rule A4's arrival, or a notch that left
	 * the top and came back). Only the first is a reader standing still asking
	 * again; the second already spent the act's round trip on its own arrival, and
	 * "a demand armed off the wall survives the clamped notches it is swallowed
	 * beside" pins that it is refused rather than spent.
	 *
	 * Set only by `noteInput`'s clamped-press arm, cleared by every other arm that
	 * puts a demand up, and carried across a settle only while the demand itself
	 * is retained.
	 */
	pressDemand: boolean;
	/**
	 * A reveal is OWED to the reader for the reveal that just settled: `decide`
	 * will spend one without fresh input.
	 *
	 * TWO DOORS reach here, and the name is kept from the narrower rule that first
	 * needed it (rule 6). Either a durable PAGE landed with rows still held back
	 * and owes the widen that shows what the reader just fetched, or a reveal
	 * settled with the reader unable to SEE it, whichever door it came through.
	 * The network door's half of the same fact is `chainInvisible > 0`; `decide`
	 * reads the two together and never independently.
	 */
	pageWidenOwed: boolean;
	/**
	 * The reader turned around while a reveal was in flight.
	 *
	 * Distinct from simply clearing `retained`, because the reveal still has to
	 * land and landing is what normally offers a continuation. Without this, a
	 * downward gesture would cancel the demand it can see and the settle would
	 * immediately mint another one: the cancellation would hold for one page and
	 * then quietly stop holding.
	 */
	turnedAround: boolean;
	/** When the last real input arrived, for the settle debounce. */
	lastInputAt: number;
	/** Consecutive durable-page failures. */
	failures: number;
	chainFetch: number;
	chainWiden: number;
	/**
	 * Round trips this ACT has bought, across every door — the reader's own
	 * demand, the unscrollable pane's short-content chain, and the
	 * invisible-reveal chain. Bounded by `MAX_ACT_ASKS`; reset when a new act
	 * opens (`noteInput`), never by a settle.
	 */
	actAsks: number;
	/**
	 * Reveals this ACT has bought, across BOTH doors — the single ceiling
	 * `MAX_CHAIN_REVEALS` states. Reset where `actAsks` is (a new act opens), so
	 * it bounds what happens with no input, exactly like the counters beside it.
	 */
	revealsThisAct: number;
	/**
	 * Consecutive reveals the reader could not SEE, in the current act.
	 *
	 * Distinct from `chainFetch`, which counts the pages an act bought: a chain
	 * of invisible pages is bounded by `MAX_CHAIN_INVISIBLE`, and a VISIBLE
	 * reveal resets this to zero (a page the reader saw answered their act, so
	 * the next one is a new question). Reset by any input, like the others.
	 */
	chainInvisible: number;
};

export type PagingInput = {
	direction: "up" | "down";
	/**
	 * A free-running gesture (wheel, trackpad, scrollbar drag, touch drag) as
	 * opposed to a discrete act (a keystroke, an affordance activation). Only
	 * the continuous kind is subject to the clamp latch, because only the
	 * continuous kind repeats without the reader doing anything further.
	 */
	continuous: boolean;
	/** An explicit ask: the affordance, or a start-of-conversation keystroke. */
	deliberate: PagingState["deliberate"];
	/** Whether the content was already against its top edge when this arrived. */
	atHardTop: boolean;
	/**
	 * How far the reader's own notches moved the content since the previous
	 * input, in px, with the browser's clamp-follow already subtracted by the
	 * DOM half: a landing that grows the extent under a pinned reader moves
	 * `scrollTop` by the growth, and that is the layout moving, not the reader.
	 */
	travelledPx: number;
	at: number;
};

export type PagingGeometry = {
	/** Pixels between the viewport's top edge and the top of the content. */
	distanceFromTopPx: number;
	clientHeight: number;
	/** Rows the render window is holding back. */
	hiddenRows: number;
	/** Durable pages remain on the backend. */
	hasMore: boolean;
	scrollable: boolean;
	/**
	 * Whether the scroller holds less than the automatic backfill buffer above
	 * the viewport (`scrollHeight - clientHeight < backfillOverflowPx(clientHeight)`).
	 * Optional so callers/tests that omit it keep `!scrollable` semantics.
	 */
	underfilled?: boolean;
	/** The reader is at, and following, the newest row. */
	followingTail: boolean;
};

const isUnderfilled = (geo: PagingGeometry): boolean =>
	geo.underfilled ?? !geo.scrollable;

export const initialPagingState = (): PagingState => ({
	armed: false,
	deliberate: false,
	retained: false,
	busy: false,
	continuation: false,
	backfilling: false,
	clampLatched: false,
	actFetchSpent: false,
	travelledSinceLatch: false,
	actTravelled: false,
	pressDemand: false,
	pageWidenOwed: false,
	turnedAround: false,
	// Not `Date.now()`: a state created at mount would otherwise hold the settle
	// debounce closed for its first 120ms, which is exactly the window the
	// short-transcript chain (rule 5's `!scrollable` path) needs to start in.
	lastInputAt: Number.NEGATIVE_INFINITY,
	failures: 0,
	chainFetch: 0,
	chainWiden: 0,
	chainInvisible: 0,
	actAsks: 0,
	revealsThisAct: 0,
});

/** The prefetch zone for a viewport of this height. See `ZONE_FRACTION`. */
export const prefetchZonePx = (clientHeight: number): number =>
	Math.min(
		ZONE_MAX_PX,
		Math.max(ZONE_MIN_PX, Math.round(clientHeight * ZONE_FRACTION)),
	);

/**
 * Fold one real input event into the demand state.
 *
 * Everything that distinguishes a gesture from a click is decided here rather
 * than at the DOM edge, so the DOM listeners stay a translation layer with no
 * policy in them.
 */
export const noteInput = (
	state: PagingState,
	input: PagingInput,
): PagingState => {
	if (input.direction === "down") {
		// Rule 2: the reader turned around. Everything pending is void — including
		// the clamp latch, because leaving the top is precisely the act that makes
		// the next arrival at the top a new arrival. `actFetchSpent` is NOT among
		// the voided fields: one act spends one round trip in either direction,
		// so a reversal only voids the retained demand. The budget refills when a
		// new act opens (`GESTURE_GAP_MS` of quiet and a fresh push) or on a
		// deliberate ask. Clearing it here let a down/up jiggle inside one act
		// spend twice (round-3 review F1 / QA Q2).
		return {
			...state,
			armed: false,
			deliberate: false,
			retained: false,
			// The notch that OPENS an act refills the budget whatever its
			// direction, and this branch returns before the shared act-open test
			// below can run — so it is mirrored here. A paused reader whose first
			// notch is downward is in a new act, and the push that follows must be
			// answered; only a reversal INSIDE one act keeps the act spent
			// (round-3 review F1, its own follow-up).
			actFetchSpent:
				input.at - state.lastInputAt >= GESTURE_GAP_MS
					? false
					: state.actFetchSpent,
			// A new act starts with its whole ask budget (see `MAX_ACT_ASKS`); a
			// reversal INSIDE one act keeps what it has spent, exactly as
			// `actFetchSpent` does above.
			actAsks:
				input.at - state.lastInputAt >= GESTURE_GAP_MS ? 0 : state.actAsks,
			// The reveal ceiling refills on the same terms as the ask budget: it
			// bounds what an act does WITHOUT input, so input that opens an act
			// starts it over.
			revealsThisAct:
				input.at - state.lastInputAt >= GESTURE_GAP_MS
					? 0
					: state.revealsThisAct,
			continuation: false,
			backfilling: false,
			clampLatched: false,
			// The travel the release below is earned by belongs to the latch, and
			// the reader has just left the wall: there is nothing left to release.
			travelledSinceLatch: false,
			// The act continues across a reversal, so this record does too; a
			// downward notch that moved the reader is still the reader moving.
			actTravelled: state.actTravelled || input.travelledPx >= TRAVEL_MIN_PX,
			// The reader turned around. A page that landed with rows held back is
			// still holding them back, but a reader scrolling AWAY from it is not
			// waiting to see it, and spending a widen on their behalf would grow
			// the content under the direction they are travelling.
			pageWidenOwed: false,
			turnedAround: state.busy,
			chainFetch: 0,
			chainWiden: 0,
			chainInvisible: 0,
			lastInputAt: input.at,
		};
	}
	/*
	 * Where an ACT ends, and why that is a separate question from settling.
	 *
	 * `GESTURE_GAP_MS` is the quiet period that separates two acts. It is longer
	 * than `SETTLE_MS` on purpose: settling decides when a demand may be SPENT
	 * (the motion has stopped), while this decides when a new demand may be
	 * ARMED (the reader has let go and pushed again). A trackpad's momentum
	 * phase emits for a few hundred ms after the fingers lift, so anything
	 * shorter would split one flick into several acts.
	 *
	 * Without this the latch was a position bound rather than a gesture bound:
	 * once it had been set at the hard top it refused every later notch from the
	 * same position forever, so a reader parked at the top of a partially-loaded
	 * conversation could flick as often as they liked and never get another page
	 * (measured: four separate gestures, 0 pages, the slot stuck on "Load
	 * earlier messages"). Under round 1's design the continuation chain hid this
	 * by mounting everything up front; with one reveal per act the latch had to
	 * learn where an act ends.
	 */
	const gestureEnded = input.at - state.lastInputAt >= GESTURE_GAP_MS;
	// A fresh upward gesture is a fresh budget: the chain counters exist to bound
	// what happens WITHOUT input, so input clears them. A notch that OPENS A NEW
	// ACT clears the act's network budget with them (rule 2): "one fetch per
	// act" is a fact about the act, so it cannot outlive the act it bounds.
	const base: PagingState = {
		...state,
		actFetchSpent: gestureEnded ? false : state.actFetchSpent,
		/*
		 * The act's ask budget refills where the act's fetch budget does — a new act
		 * is a new question, and `MAX_ACT_ASKS` is a fact about the act.
		 */
		actAsks: gestureEnded ? 0 : state.actAsks,
		// The cross-door reveal ceiling, on the same terms and for the same
		// reason: a new act is a new question.
		revealsThisAct: gestureEnded ? 0 : state.revealsThisAct,
		// The travel record belongs to the latch's own act; a notch that opens a
		// new act starts a new question, and the release it guards is one per
		// latch rather than one per reader.
		travelledSinceLatch: gestureEnded ? false : state.travelledSinceLatch,
		/*
		 * Set by ANY in-act notch that reported the reader's own travel, and reset
		 * where the act opens -- so the whole act is "did this act ever move the
		 * content", not "did the last notch". See `actTravelled`.
		 */
		actTravelled: gestureEnded
			? input.travelledPx >= TRAVEL_MIN_PX
			: state.actTravelled || input.travelledPx >= TRAVEL_MIN_PX,
		continuation: false,
		backfilling: false,
		// Only the press (not a subsequent ordinary input) gets the tail exception.
		deliberate: Boolean(state.deliberate),
		turnedAround: false,
		chainFetch: 0,
		chainInvisible: 0,
		chainWiden: 0,
		lastInputAt: input.at,
	};
	if (input.deliberate) {
		// Rule 4's escape hatch, and rule G's: an explicit ask re-arms the latch
		// and forgives the failure count, because the reader has now seen the
		// failure and chosen to try anyway.
		return {
			...base,
			clampLatched: false,
			failures: 0,
			deliberate: input.deliberate,
			// An explicit ask is its own act: whatever the previous gesture spent
			// says nothing about the click the reader just made.
			actFetchSpent: false,
			actAsks: 0,
			revealsThisAct: 0,
			actTravelled: false,
			pressDemand: false,
			...(state.busy ? { retained: true } : { armed: true }),
		};
	}
	// A gesture ENDS when input stops; the next notch after that is a new act.
	// See the note on `gestureEnded` above.
	if (
		input.atHardTop &&
		input.continuous &&
		state.clampLatched &&
		!gestureEnded
	) {
		// Rule 4. The gesture is still running but the content is not; this is the
		// same act that already spent its demand.
		//
		// Only the input clock moves - NOT the chain budgets, which is the whole
		// difference between a bound and a formality. `base` resets them on the
		// theory that a fresh gesture deserves a fresh budget, and a clamped notch
		// is precisely the input that is not fresh: 200 of them against the top
		// edge would hand out 200 new budgets of four pages each, and the counters
		// that bound the continuation (now the only thing bounding it, since the
		// chain no longer consults the latch) would never reach their limit.
		// The test that caught this drives 200 clamped notches and asserts zero
		// pages.
		//
		// `armed` travels through this branch UNTOUCHED, by the spread rather
		// than by intent - and that is load-bearing. A reader who leaves the wall,
		// re-arms on the way, and arrives back at it has their arrival notch
		// swallowed here (it is clamped and in-act), yet the demand it is beside
		// survives and `decide` spends it on the same frame. Written as
		// `{ ...base, lastInputAt }` this branch would drop that demand and the
		// reader would be refused the reveal their travel earned. It has its own
		// case now rather than being a property of a spread a refactor can delete.
		//
		// The one way OUT of this branch is A4's travel record: a notch that
		// PROVABLY moved the reader (>= TRAVEL_MIN_PX of their own motion, with the
		// browser's clamp-follow already subtracted) is a reader arriving at the
		// wall, not a finger resting on it, so the latch is released once and this
		// arrival becomes a fresh one. `travelledSinceLatch` bounds that to a
		// single release per latch: a resting finger's notches move the content by
		// zero, so they can never take this exit at all.
		if (input.travelledPx >= TRAVEL_MIN_PX && !state.travelledSinceLatch) {
			return {
				...base,
				armed: true,
				pressDemand: false,
				clampLatched: false,
				travelledSinceLatch: true,
			};
		}
		/*
		 * A READER PRESSING AT THE WALL IS STILL ASKING.
		 *
		 * This arm exists for the reported snag: "the scroll view gets snagged at
		 * the top and requires the user to jitter down and back up to trigger the
		 * scroll loading". A clamped notch moves the content by ZERO, so it can
		 * never earn the travel release above, and the spent demand it sits beside
		 * was already cleared by its own spend. Without this the reader's continued
		 * press left NOTHING armed, so the one signal a stop could be noticed on
		 * (an armed demand, which the DOM half schedules its settle re-decide for)
		 * was absent, and the only way back to a page was a direction reversal or
		 * `GESTURE_GAP_MS` of quiet -- not the stop itself. That is why the reported
		 * workaround is a jitter: a reversal is the one exit this branch leaves.
		 *
		 * It re-arms a DEMAND, never a spend. What the demand is worth is decided
		 * by `decide`, which offers the stop-door below only at `SETTLE_MS` of
		 * input quiet -- so a momentum tail that never stops still buys nothing,
		 * and this arm cannot mint a page per notch the way `base` would.
		 *
		 * Bounded by the act's own ask budget (`MAX_ACT_ASKS`, the same sum the
		 * continuation door charges), so a finger resting on the trackpad for a
		 * minute cannot walk more than one act's worth of history into memory: its
		 * thousands of notches mint one demand it never spends, because it never
		 * stops.
		 */
		if (!state.armed && state.clampLatched && !state.actTravelled) {
			return {
				...state,
				armed: true,
				pressDemand: true,
				backfilling: false,
				lastInputAt: input.at,
			};
		}
		return {
			...state,
			backfilling: false,
			lastInputAt: input.at,
		};
	}
	if (state.busy) return { ...base, retained: true, pressDemand: false };
	return { ...base, armed: true, pressDemand: false };
};

const spend = (
	state: PagingState,
	action: Exclude<PagingAction, "none">,
	geo: PagingGeometry,
): { action: PagingAction; state: PagingState } => ({
	action,
	state: {
		...state,
		armed: false,
		deliberate: false,
		busy: true,
		continuation: false,
		backfilling: state.backfilling,
		// Latch only when an INPUT demand was spent against the top edge. Two
		// conditions, each load-bearing:
		//
		// - `state.armed` — the latch is about input repeating without the reader
		//   doing anything further, so a continuation (which has no input behind
		//   it and is bounded by its own counters) must not set it. Rule L's
		//   unscrollable transcript sits at distance 0 by construction; latching
		//   there would end the chain after one page.
		// - at the top edge — a demand spent from inside the prefetch zone leaves
		//   the latch open, because the reader still has room to keep scrolling
		//   and every further notch is real movement rather than the same one
		//   reported again.
		clampLatched:
			state.clampLatched ||
			(state.armed && geo.distanceFromTopPx <= HARD_TOP_PX),
		// Note the asymmetry this creates, and why it is the point of A1/A2
		// rather than an oversight: a demand spent from inside the prefetch zone
		// (the reader settled there; the spend waited for that, rule 3) is not at
		// `distanceFromTopPx <= HARD_TOP_PX` and sets no latch, because the reader
		// still has room to keep scrolling. Their arrival at the wall is then a
		// fresh, unlatched demand, which buys the local widen that makes the page
		// they are waiting for visible -- one reveal for the page, one for the
		// widen, and progress on screen instead of a dead stop. The latch keeps
		// meaning exactly what rule 4 says it means: input repeating against an
		// edge that cannot move.
		//
		// A4's travel record is NOT reset here. `spend` opens a new latch, but the
		// release the record guards is bounded per ACT rather than per latch — see
		// `travelledSinceLatch` — and an act that has already been released once
		// must not be released again by the next arrival inside it.
		//
		// A WIDEN is the only spend that settles the rule-6 debt, because a widen is
		// the only action that puts the page's held-back rows on screen: a widen
		// therefore clears `pageWidenOwed` whether it was the debt itself or an
		// ordinary armed widen. A `fetch` cannot reach here with the flag set —
		// `decide` only offers `fetch` when `hiddenRows === 0`, and the flag is set
		// only when rows are held back — so this expression's effect on a fetch is
		// unreachable rather than meaningful, which is what the comment here used to
		// get the wrong way round (review round 1, R1-8).
		pageWidenOwed: state.pageWidenOwed && action !== "widen",
		// Rule 2's act budget, latched by a ROUND TRIP. A widen is the reader's own
		// rows being shown to them and spends nothing from the budget. Automatic
		// backfill is bounded by `MAX_BACKFILL_FETCH` / `MAX_ACT_ASKS` and must not
		// pre-spend a subsequent reader gesture's act fetch budget.
		actFetchSpent:
			action === "fetch" && !state.backfilling ? true : state.actFetchSpent,
		chainWiden: action === "widen" ? state.chainWiden + 1 : state.chainWiden,
		chainFetch: action === "fetch" ? state.chainFetch + 1 : state.chainFetch,
		/*
		 * The ACT's own ask count, summed across every door (a fetch from the reader's
		 * demand and one from a chain are the same thing to the backend and to the
		 * reader's data allowance). A widen is not a round trip and does not count.
		 */
		actAsks: action === "fetch" ? state.actAsks + 1 : state.actAsks,
		/*
		 * The reveal ceiling counts the REVEAL, not the round trip: a widen paints
		 * rows the reader already has, but it is still one of the reveals an act
		 * may spend without input, and `MAX_CHAIN_REVEALS` is about how many of
		 * those the reader's one gesture may become.
		 */
		revealsThisAct: state.revealsThisAct + 1,
		// `chainInvisible` is NOT advanced here: it counts what the reader SAW
		// (a settle), not what was spent. A spend is evidence of nothing.
		chainInvisible: state.chainInvisible,
	},
});

/**
 * The window a demand is spent from, right now.
 *
 * Exported because the DOM half has to answer the same question for the top
 * row's paint and cannot answer it by re-deriving it. `use-scroll-paging`
 * mirrored `state.armed` into the slot unconditionally, so any armed demand
 * painted "Loading earlier messages" at a reader following the tail — a demand
 * `decide` refuses there (the `followingTail` guard returns before the armed
 * branch) and keeps refusing until they travel closer. That is a false
 * statement, and a false `aria-live` announcement, in the one surface this
 * change exists to stop lying in (review round 2, R2-3a).
 *
 * A demand inside the zone is one the policy is about to spend: at the
 * reader's settle if they stop inside it, or at the wall if the motion carries
 * them there first (the wall is inside the zone by construction). Outside it
 * the demand is a request waiting for the reader to come back, and the row must
 * say so rather than claim a load.
 */
/**
 * Whether the slot may CLAIM a load right now: the one question the DOM half's
 * paint needs, answered by the policy that is about to act.
 *
 * Exported for the same reason `spendWindows` is, and replacing the inline
 * `armed && inZone` that used to live in `use-scroll-paging`'s paint: a second
 * copy of this test is how the slot came to claim a load the policy had already
 * decided against. The third term is the one that copy could not know about.
 *
 * `pressDemand` is a demand armed by a CLAMPED PRESS at an edge that cannot move
 * (see `pressDemand`). The door that answers it is the reader's STOP --
 * `SETTLE_MS` of input quiet -- so while the press is still arriving there is
 * nothing on its way, and painting "Loading earlier messages" would be the false
 * promise this file's rule 3 wait exists to avoid: the reader is told a load is
 * happening exactly while the policy is holding one back. The paint flips the
 * instant the stop is decided, because the armed demand already schedules the
 * pump's re-decide at `SETTLE_MS` (`use-scroll-paging`'s settle timer).
 *
 * Every other armed demand keeps the old claim: one that arrived by travelling
 * into the zone is spent at its own settle, which is the same instant, so the
 * claim is true when it is painted.
 */

export const slotClaimsLoad = (
	state: PagingState,
	geo: PagingGeometry,
	now: number,
): boolean => {
	if (state.busy || state.pageWidenOwed) return true;
	if (state.backfilling) {
		const growth: PagingAction =
			geo.hiddenRows > 0 ? "widen" : geo.hasMore ? "fetch" : "none";
		if (growth === "none" || !geo.followingTail || !isUnderfilled(geo)) {
			return false;
		}
		if (growth === "widen") {
			return (
				state.revealsThisAct < MAX_CHAIN_REVEALS &&
				state.chainWiden < MAX_CHAIN_WIDEN
			);
		}
		return (
			state.revealsThisAct + 1 < MAX_CHAIN_REVEALS &&
			state.actAsks < MAX_ACT_ASKS &&
			state.chainFetch < MAX_BACKFILL_FETCH &&
			state.failures < MAX_AUTO_ATTEMPTS
		);
	}
	if (!state.armed) return false;
	if (!spendWindows(geo).inZone) return false;
	/*
	 * AT THE WALL, CLAIM ONLY WHAT THE STOP-DOOR WILL ACTUALLY ANSWER.
	 *
	 * An armed demand inside the zone is normally a load on its way: `decide`
	 * spends it at the reader's settle, which is the same instant the paint
	 * describes. At the hard top that inference breaks, and it broke twice in
	 * opposite directions (design review round 1, D1):
	 *
	 * - a demand minted by the A4 TRAVEL RELEASE is a reader whose momentum just
	 *   carried them across a mounted wall. The act's budget refuses it (that is
	 *   the operator's earlier anti-loop report), so nothing is on its way -- yet
	 *   `armed && inZone` was true and the row claimed "Loading earlier messages",
	 *   measured standing 624ms and then WITHDRAWN with nothing loaded. That is a
	 *   new false claim, painted at the one reader the row is in view for.
	 * - a demand armed by a CLAMPED PRESS *will* be answered -- but only at the
	 *   reader's stop, so while the press is still arriving it is a wait, not a
	 *   load, and claiming it would be the false promise rule 3's wait exists to
	 *   avoid.
	 *
	 * Both are the same question, and it is the door's own: this predicate now
	 * mirrors `decide`'s `mayTakeTheStop` terms rather than approximating them.
	 */
	if (geo.distanceFromTopPx <= HARD_TOP_PX) {
		// `clampLatched` is the door's own named discriminator (agent review round
		// 2, R2-1). It is inert today -- no reachable state has an armed
		// `pressDemand` with the latch clear, because the arm sets it -- but the
		// door REQUIRES it and the paint must mirror the door, so leaving it out
		// would be a fail-open copy of a fail-closed test: the moment a future arm
		// raises a `pressDemand` without latching, the row would claim a load the
		// policy refuses, which is exactly D1's class.
		if (!state.pressDemand || !state.clampLatched) return false;
		if (state.actTravelled || state.actAsks >= MAX_ACT_ASKS) return false;
		return now - state.lastInputAt >= SETTLE_MS;
	}
	// Inside the zone but off the wall: spent at its own settle, so the claim is
	// true when it is painted.
	return true;
};

/**
 * The window a demand is spent from, right now.
 *
 * Exported because the DOM half has to answer the same question for the top
 * row's paint and cannot answer it by re-deriving it. `use-scroll-paging`
 * mirrored `state.armed` into the slot unconditionally, so any armed demand
 * painted "Loading earlier messages" at a reader following the tail — a demand
 * `decide` refuses there (the `followingTail` guard returns before the armed
 * branch) and keeps refusing until they travel closer. That is a false
 * statement, and a false `aria-live` announcement, in the one surface this
 * change exists to stop lying in (review round 2, R2-3a).
 *
 * A demand inside the zone is one the policy is about to spend: at the
 * reader's settle if they stop inside it, or at the wall if the motion carries
 * them there first (the wall is inside the zone by construction). Outside it
 * the demand is a request waiting for the reader to come back, and the row must
 * say so rather than claim a load.
 */

export function spendWindows(
	geo: PagingGeometry,
	zonePx = prefetchZonePx(geo.clientHeight),
): { inZone: boolean } {
	return { inZone: geo.distanceFromTopPx <= zonePx };
}

const retirePending = (state: PagingState): PagingState =>
	state.armed || state.continuation || state.pageWidenOwed || state.backfilling
		? {
				...state,
				armed: false,
				deliberate: false,
				pressDemand: false,
				continuation: false,
				pageWidenOwed: false,
				backfilling: false,
			}
		: state;

/**
 * Decide whether to spend a demand now, and on what.
 *
 * Called from a rAF-coalesced pump, so it must be cheap and must be safe to
 * call on frames where nothing should happen — which is most of them. It
 * returns the next state rather than mutating, so the caller can keep the whole
 * policy in one ref and the test can keep it in a local.
 */
export const decide = (
	state: PagingState,
	geo: PagingGeometry,
	now: number,
): { action: PagingAction; state: PagingState } => {
	if (state.busy) return { action: "none", state };

	// Rule 5: local window first, network second. `hiddenRows` is what the render
	// window is holding back; only when it holds nothing is a page the next
	// growth available.
	const growth: PagingAction =
		geo.hiddenRows > 0 ? "widen" : geo.hasMore ? "fetch" : "none";
	if (growth === "none") {
		// Nothing left to reveal. Disarm rather than hold a demand that a later
		// page arriving from elsewhere (a live turn, a session reload) would let
		// fire without the reader having asked for anything.
		return { action: "none", state: retirePending(state) };
	}

	const revealsLeft = state.revealsThisAct < MAX_CHAIN_REVEALS;
	const underfilled = isUnderfilled(geo);
	if (state.backfilling) {
		if (!geo.followingTail || !underfilled) {
			// Filled past the viewport+buffer target or the reader moved off the
			// tail: retire backfill cleanly and let ordinary rules handle any input.
			return decide(
				{
					...state,
					backfilling: false,
					continuation: false,
					pageWidenOwed: false,
					chainInvisible: 0,
				},
				geo,
				now,
			);
		}
		const asksLeft = state.actAsks < MAX_ACT_ASKS;
		const bound =
			growth === "widen"
				? revealsLeft && state.chainWiden < MAX_CHAIN_WIDEN
				: // Reserve one reveal slot for the paired local widen so a fetched
					// page never lands stranded behind `hiddenRows > 0`.
					state.revealsThisAct + 1 < MAX_CHAIN_REVEALS &&
					asksLeft &&
					state.chainFetch < MAX_BACKFILL_FETCH &&
					state.failures < MAX_AUTO_ATTEMPTS;
		if (bound) {
			return spend(
				{ ...state, pageWidenOwed: false, continuation: false },
				growth,
				geo,
			);
		}
		return {
			action: "none",
			state: {
				...state,
				backfilling: false,
				continuation: false,
				pageWidenOwed: false,
			},
		};
	}

	// A reader pinned to the newest row is reading the present. Growing the past
	// under them is at best invisible and at worst drags them; either way they
	// did not ask.
	//
	// `scrollable` is load-bearing, and leaving it out made clause L dead code.
	// Both terms are computed from ONE number: `followingTail` is
	// `|scrollTop| <= TAIL_EPS` and `scrollable` is `scrollHeight - clientHeight
	// > 1`. An unscrollable transcript has `scrollTop === 0` by construction, so
	// `!scrollable` STRICTLY IMPLIES `followingTail` — a bare tail guard returned
	// here every time and the short-content branch below could never be reached.
	// A reader looking at a conversation that does not fill its viewport is not
	// "following the tail" in any sense they would recognise: they can see the
	// whole thing at once, including its first row.
	//
	// THE DEMAND IS DROPPED HERE, NOT CARRIED (UI perf audit A4). A demand a
	// reader at the tail armed can never spend while they are there — this guard
	// returns before the armed branch on every frame — so retaining it bought
	// nothing and cost a re-decide forever: the DOM half re-arms its settle timer
	// for any armed demand (`use-scroll-paging.ts`), the same guard refuses again
	// 120ms later, and the pair re-runs until the reader leaves the tail or the
	// session changes. Measured against this module: an armed demand at the tail
	// is `{action:"none", armed:true}` on every pass. Dropping it ends the loop at
	// the only place that can: while the reader CAN spend, the guard does not run
	// and the demand is spent as before, and a reader who leaves the tail gives a
	// fresh gesture that arms a fresh demand — the retained one was never what
	// delivered their page.
	// Rule 6 and ordinary continuations share the act's reveal ceiling. A debt
	// bypasses the tail only if the debt door below can pay it with a local widen.
	const canPayWiden =
		state.pageWidenOwed &&
		growth === "widen" &&
		state.chainWiden < MAX_CHAIN_WIDEN &&
		revealsLeft;
	// A short range can put the older edge within the tail tolerance. Only the
	// control's press or an already-owed local widen gets through there, not an
	// ordinary gesture or a continuation that would fetch another page.
	const nearOlderEdge = geo.distanceFromTopPx <= TAIL_EPS_PX;
	const pressedNearTop =
		state.armed && state.deliberate === "history-control" && nearOlderEdge;
	if (
		geo.followingTail &&
		geo.scrollable &&
		!pressedNearTop &&
		!(canPayWiden && nearOlderEdge)
	) {
		// A refused debt is no more spendable than a refused demand. Drop both
		// here so the slot stops claiming a load and the pump stops retrying it.
		return { action: "none", state: retirePending(state) };
	}

	const zonePx = prefetchZonePx(geo.clientHeight);
	/*
	 * Rule 3's trigger, and the reason the spend waits for stillness.
	 *
	 * There used to be a third window here — a LEAD projected forward from the
	 * reader's measured speed, so a fast approach was spent while still moving.
	 * It was removed in response to the operator's report, and the report is
	 * what the removal rests on: a reveal dispatched mid-motion mounts rows
	 * under a moving viewport, the anchor hold is deliberately invalidated by
	 * every reader notch (#461), and the corrected frame arrives after the one
	 * the eye saw — while every freshly mounted wall in
	 * front of the reader bought the next spend, which is the operator's loop
	 * ("it keeps me at the same percentage of scroll which then keeps me at the
	 * top which then keeps loading in chunks"). The committed readings that
	 * discriminate are the on-approach dispatch counts (3→1, 3→1, 7→0, 6→1)
	 * and the anchor hold's own 0px frame delta on both arms;
	 * `maxDistanceFrameDeltaPx` is NOT quoted for this — it spans the reader's
	 * own wheel motion and the fixed arm reproduces it (round-3 review F3).
	 *
	 * So the two terms below are the whole trigger set, and both are stops rather
	 * than predictions: the settle debounce, and the hard top, where the content
	 * cannot move even though the finger still can. The terminal UI — the surface
	 * the operator asked this one to match — does the same thing literally: its
	 * `_check_resume_page` returns while `animator.is_being_animated` and spends
	 * at the stop.
	 */
	// ONE computation of the window, shared with the DOM half's paint (see
	// `spendWindows`): a second copy over there is how the slot came to claim a
	// load the policy had already refused.
	const { inZone } = spendWindows(geo, zonePx);
	const settled =
		now - state.lastInputAt >= SETTLE_MS ||
		geo.distanceFromTopPx <= HARD_TOP_PX;

	/*
	 * Rule 6's debt is paid FIRST, ahead of every prediction about where the
	 * reader is, because it is not a prediction: the rows exist, the slot has told
	 * the reader they are there, and the only open question is whether they can see
	 * them.
	 *
	 * Asked anywhere later it does not get asked at all, and that is measured
	 * rather than argued. A page that lands while the reader is still pushing
	 * leaves `armed` set (their retained demand), and the landing itself moves them
	 * clear of the windows — measured on the real surface, `distanceFromTopPx`
	 * 0 -> 1905px on the frame the page arrived, because the rows that make the
	 * page visible are the rows the window is holding back. The armed branch below
	 * then disarms ("the gesture landed without needing a page") and returns, so
	 * the debt was thrown away on the same frame it was owed: the reader sat at
	 * `hiddenRows: 100` with 62 further notches producing nothing, which is the
	 * stuck-then-jiggle report in its original form.
	 *
	 * The bound is the chain bound rule 5 has always used: one widen, counted
	 * against `chainWiden` — AND the act's own reveal ceiling, read directly
	 * rather than left to arrive through that per-door bound (agent review round
	 * 1, M1). The two constants happen to be equal today, but they bound
	 * different things (mounting steps vs. an act's reveals) and the file states
	 * they are independent, so a door that consulted only `chainWiden` would
	 * overshoot the act's ceiling the moment they diverge. `armed` and `retained`
	 * are cleared with it, because this widen IS the answer to whatever the
	 * reader asked — rule 2's one reveal per act, delivered late rather than
	 * never.
	 */
	if (canPayWiden) {
		// The debt waits for the reader to stop, like every other reveal (rule 3):
		// it is a fact about rows they cannot see yet, not a licence to mount
		// under motion. The debt itself survives the wait — `pageWidenOwed` is
		// cleared by the spend or when it is no longer wanted or payable — and
		// the pump re-runs this on the settle that follows.
		if (!settled) return { action: "none", state };
		return spend(
			{
				...state,
				pageWidenOwed: false,
				continuation: false,
				armed: false,
				retained: false,
				deliberate: false,
			},
			"widen",
			geo,
		);
	}

	if (state.armed) {
		if (state.deliberate) return spend(state, growth, geo);
		if (growth === "fetch" && state.failures >= MAX_AUTO_ATTEMPTS) {
			// Bounded retry, rule G. The affordance stays operable; this only
			// refuses the automatic path.
			return { action: "none", state: { ...state, armed: false } };
		}
		// Rule 3: the spend waits for the motion to settle, or for the edge. The
		// demand survives the wait — the pump re-decides when the debounce
		// expires (the rAF loop already schedules that timer for an armed
		// demand), so a reader who stops inside the zone is answered then.
		if (!settled) return { action: "none", state };
		if (!inZone) {
			// The gesture landed without needing a page. Leaving it armed would let
			// an unrelated later resize or clamp spend stale input — the same
			// reasoning as the terminal UI's `_resume_in_zone = False` early out.
			//
			// This disarm runs at the SETTLE now rather than mid-flight: a moving
			// demand is kept until the reader stops, because where they stop is
			// the fact the spend is about. (Mid-flight it used to be dropped the
			// moment the reader was outside the windows — which threw away the
			// very demand a travelling arrival needed; see the motion gate below.)
			return { action: "none", state: { ...state, armed: false } };
		}
		if (growth === "fetch" && state.actFetchSpent) {
			/*
			 * THE STOP AT THE WALL -- the other half of the snag fix, and the one
			 * place the act budget was over-applying.
			 *
			 * `actFetchSpent` exists to stop ONE FLING becoming N pages, and it does
			 * that by treating "this gesture already bought a round trip" as "this
			 * gesture is answered". The reported defect is what happens when that
			 * inference is applied to a reader who is still ASKING: a fling's notches
			 * never stop arriving, so every further push at the wall was refused until
			 * a direction reversal or `GESTURE_GAP_MS` of quiet reset the act. The two
			 * cases are not the same act and the difference is measurable: quiet.
			 *
			 * `SETTLE_MS` of input silence is the same signal rule 3 spends every other
			 * reveal on, and the same contract the terminal UI draws for the reader
			 * ("spend at a stop or against the edge" -- `_check_resume_page` returns
			 * while the animator runs and spends at the stop). NOTE it is stated as the
			 * raw quiet term rather than `settled` above: at the hard top `settled` is
			 * forced true, so it cannot tell a stop from a continuous press, and using
			 * it here would make every momentum notch spend.
			 *
			 * WHAT BOUNDS IT. The spend charges the act's ask budget through `spend`,
			 * and this door is offered only while that budget stands, so one
			 * press-session buys at most `MAX_ACT_ASKS` pages and a new one needs the
			 * 400ms `GESTURE_GAP_MS` quiet that defines a new act. A fling therefore
			 * still buys its one page; a reader standing at the wall gets one page per
			 * stop, up to the act's stated sum -- which is the terminal UI's own
			 * reading of the same edge.
			 */
			const stoppedHere = now - state.lastInputAt >= SETTLE_MS;
			/*
			 * THE PRESS MUST BE A *REST*, not a travelling arrival.
			 *
			 * `clampLatched` is the discriminator, and it is the file's own definition of
			 * the case: `spend` sets it exactly when a demand was spent against an edge
			 * that cannot move (`state.armed && distanceFromTopPx <= HARD_TOP_PX`). A
			 * reader whose momentum CARRIES them to a freshly mounted wall arrived
			 * there by travelling; their notches move the content, and the act budget
			 * is written for precisely that reader -- one crossing of many walls is one
			 * act, one round trip (see the case that pins it: "a fling that crosses two
			 * walls spends exactly one fetch", the operator's own earlier report).
			 * Without this term the door answers that reader once per mounted wall,
			 * which is the loop rule 2 exists to bound, and it breaks six pinned cases.
			 * The reader the snag is ABOUT is the opposite one: pinned so hard the
			 * content cannot move at all, which is what the latch records.
			 */
			const mayTakeTheStop =
				stoppedHere &&
				state.clampLatched &&
				!state.actTravelled &&
				state.pressDemand &&
				state.actAsks < MAX_ACT_ASKS;
			if (mayTakeTheStop) return spend(state, growth, geo);
			if (stoppedHere) {
				// A stop this door will not answer: the act travelled (its budget
				// is what bounds the mounted-wall crossing), or its asks are spent.
				// DROP it, exactly as the budget always did -- a kept demand would
				// outlive the act and be spent by the next one's first quiet frame,
				// which is not an ask that act's reader made.
				return { action: "none", state: { ...state, armed: false } };
			}
			// Still moving: KEEP the demand for the stop that is coming, which is
			// rule 3's own shape one clause up ("the demand survives the wait"). The
			// stop is the only frame this door can answer on, and dropping the
			// demand here is what made it unobservable -- see `noteInput`'s
			// clamped-press arm. The slot does not claim a load off a held demand
			// (`use-scroll-paging` paints on the same quiet test), so this is a
			// wait, not a false promise.
			return { action: "none", state };
		}
		return spend(state, growth, geo);
	}

	if (state.continuation) {
		/*
		 * ONE GESTURE, ONE REVEAL — and the chain exists only where no gesture is
		 * possible.
		 *
		 * Round 1 let a settled reveal continue whenever the reader was still in
		 * the prefetch zone, reasoning that a reveal too short to move them should
		 * not cost a second gesture. Measured in the running app, that reasoning
		 * was wrong in the direction that matters. One fling on a 260-row
		 * conversation ran the whole chain: rows 60 -> 100 -> 160 -> 200 -> 260,
		 * `scrollHeight` 6482 -> 27853, two durable pages and four window steps
		 * out of ONE act, ending with the reader 141 rows from where they started
		 * and 59 rows of already-mounted conversation stranded above them. Each
		 * reveal re-pinned them near the top edge, which put them back in the zone
		 * and authorised the next one. The zone test cannot terminate a chain
		 * whose own effect is to satisfy it.
		 *
		 * The premise was also false at this scale: a single `WINDOW_STEP` widen
		 * measured 6294px of new extent against a 489px viewport — twelve
		 * viewports, not "too short to notice". A reveal that small is a case the
		 * reader answers with another flick; a chain that large is one they cannot
		 * undo.
		 *
		 * So a scrollable transcript gets exactly one reveal per act, which is the
		 * terminal UI's own contract (one page per `_check_resume_page`), and the
		 * continuation survives for the single case that has no act available:
		 * a transcript that cannot scroll (clause L). There the reader has no
		 * gesture to give — there is no scrollbar and no overflow — so the chain
		 * is the only route to their history, and it stops the moment the content
		 * becomes scrollable and hands control back to them.
		 */
		/*
		 * Rule 6 is the one door this refusal leaves open, and it is narrow on
		 * purpose. A durable page that landed with its rows still held back is a
		 * reveal the reader has been told about (the slot says "Earlier history
		 * above - scroll up to load") and cannot see: measured, a page landed at
		 * `rows 200 -> 200, hiddenRows 0 -> 60` and then 62 further clamped notches
		 * produced nothing at all, because the widen that would show those rows
		 * needed an armed demand and the latch refuses to arm one from a clamped
		 * notch. Exactly ONE widen is authorised per landed page, and only while
		 * that page's rows are actually held back (`growth === "widen"`): a page
		 * with nothing hidden owes nothing, so the round-1 chain cannot re-enter
		 * through this door and the chain's own counters below still bound
		 * everything else.
		 */
		/*
		 * The second door rule 6 leaves open (loader-continuity 1b): a
		 * continuation armed by an INVISIBLE reveal. The act's round trip was
		 * refunded because it bought the reader nothing they could see, so
		 * refusing the chain here would strand them exactly where the operator
		 * was - gesture after gesture, no change on screen. `chainInvisible > 0`
		 * is what distinguishes this continuation from the ordinary one a
		 * landing mints, and the counter is bounded by `MAX_CHAIN_INVISIBLE`.
		 *
		 * `MAX_CHAIN_FETCH` IS DELIBERATELY NOT CONSULTED HERE (agent review round
		 * 1, R1-5): the invisible chain's own counter is the authority for it, and
		 * the round-1 chain's bound would refuse a legitimate reveal too early.
		 * What DOES bound the sum is `asksLeft` below - the act's own budget, which
		 * every door shares, and which is the reason the asymmetry is safe rather
		 * than a hole (QA round 1, Q-4: fifteen asks for one notch, measured).
		 */
		const asksLeft = state.actAsks < MAX_ACT_ASKS;
		const invisibleOwed =
			asksLeft &&
			state.chainInvisible > 0 &&
			state.chainInvisible < MAX_CHAIN_INVISIBLE;
		if (
			geo.scrollable &&
			!(state.pageWidenOwed && growth === "widen") &&
			!invisibleOwed
		) {
			return {
				action: "none",
				state: { ...state, continuation: false, pageWidenOwed: false },
			};
		}
		const bound =
			revealsLeft &&
			(growth === "widen"
				? state.chainWiden < MAX_CHAIN_WIDEN
				: invisibleOwed
					? state.failures < MAX_AUTO_ATTEMPTS
					: asksLeft &&
						state.chainFetch < MAX_CHAIN_FETCH &&
						state.failures < MAX_AUTO_ATTEMPTS);
		if (bound) {
			return spend(
				{ ...state, pageWidenOwed: false, continuation: false },
				growth,
				geo,
			);
		}
		return {
			action: "none",
			state: { ...state, continuation: false, pageWidenOwed: false },
		};
	}

	return { action: "none", state };
};

/**
 * A reveal landed. Service a retained demand if one is owed, otherwise offer a
 * continuation that `decide` will accept only if its own bounds still hold.
 */
export const noteSettled = (
	state: PagingState,
	{
		/**
		 * Whether the reveal that settled reached the NETWORK. A widen is purely
		 * local, so it is no evidence that a failing backend has recovered —
		 * clearing the budget on one let a reader with a dead backend buy three
		 * fresh fetch attempts per local widen.
		 */
		network = true,
		/**
		 * Rows the render window was still holding back when the reveal was
		 * OBSERVED on screen, read by the DOM half.
		 *
		 * Rule 6's whole input, and the reason it is passed rather than inferred: a
		 * page can land successfully and mount nothing (the window already held the
		 * rows in front of it), which is invisible on screen and must not read as a
		 * reveal. Only a DURABLE page can owe the widen, and only when the number is
		 * positive; a widen that settles with the same field set owes nothing, so
		 * the two growth paths cannot ping each other.
		 */
		hiddenRowsAfter = 0,
		/**
		 * Rows the reveal PAINTED, measured by the DOM half between the dispatch
		 * and the settle, in the same currency `widenTarget` searches with
		 * (`turn-collapse-model.ts: paintedRows`). `null` means "not measured" — a
		 * caller that supplies no painted-row accessor — and the px proxy below
		 * answers for it then.
		 *
		 * This is the ONE currency, and it is sampled through BOTH doors: the whole
		 * repair is that a WIDEN whose landing paints nothing can be scored
		 * invisible, which the px proxy could never do (see `invisible` below).
		 */
		paintedDelta = null,
		/**
		 * How much taller the content got, in px, measured by the DOM half
		 * between the dispatch and the settle. `null` means "not measured" (a
		 * local widen) and is treated as VISIBLE: the policy must not invent an
		 * invisible reveal out of a missing measurement.
		 */
		growthPx = null,
		/** The viewport height at the settle, for the fraction in the test. */
		clientHeight = 0,
		/**
		 * Records the page actually added. Zero is an invisible reveal BY
		 * DEFINITION (design spec 1.3): the cursor moved and the reader saw the
		 * same screen, so the page cannot be the answer to their act whatever
		 * the extent says.
		 */
		newRecords = null,
	}: {
		network?: boolean;
		hiddenRowsAfter?: number;
		paintedDelta?: number | null;
		growthPx?: number | null;
		clientHeight?: number;
		newRecords?: number | null;
	} = {},
): PagingState => {
	/*
	 * What the reader saw, in their own currency — and there is now ONE of them.
	 *
	 * `paintedDelta` is the rows the reveal painted, read through the same
	 * accessor `widenTarget` searches against, so "the reader could not see it"
	 * is one subtraction away whichever door the reveal came through. That is the
	 * whole repair. The px proxy beside it measures anchor DISPLACEMENT, which a
	 * WIDEN can never produce a reading from — its settle is `network: false` and
	 * the px arm was gated on the network door — so a local widen that painted
	 * nothing scored VISIBLE, reset `chainInvisible`, and had its continuation
	 * refused by the scrollable guard: the wedge the operator reported. The px
	 * arm answers only when `paintedDelta` is absent, and THAT PATH HAS NO
	 * PRODUCTION CALLER TODAY (agent review round 1, M2): `useScrollPaging` has
	 * exactly one caller, `canonical-transcript.tsx`, which always passes
	 * `paintedRows`, and the child reader renders that same `CanonicalTranscript`
	 * — so every production settle arrives with a painted count. It is kept, not
	 * deleted, as the pure suite's own control arm for the pre-change px-era
	 * cases (`settled()` in `scripts/transcript-paging.test.mjs` drives exactly
	 * this branch) and as the deliberate "not measured" fallback the optional
	 * `paintedRows` option still names: a future surface that reveals rows
	 * without a collapse model would get this rather than a crash.
	 *
	 * An empty page stays invisible BY DEFINITION: the cursor moved and the
	 * reader saw the same screen, whatever the extent says.
	 */
	const paintedInvisible =
		paintedDelta !== null && paintedDelta < INVISIBLE_PAINT_MIN_ROWS;
	const pxInvisible =
		paintedDelta === null &&
		network &&
		growthPx !== null &&
		growthPx <
			Math.max(
				INVISIBLE_GROWTH_MIN_PX,
				INVISIBLE_GROWTH_FRACTION * clientHeight,
			);
	const invisible =
		paintedInvisible || (network && newRecords === 0) || pxInvisible;
	// Newer-directed input voids the rest of the in-flight act, even if its
	// result is invisible or left a durable page behind the window. A fresh
	// older request clears turnedAround and can still be retained during flight.
	const pageWidenOwed = !state.turnedAround && network && hiddenRowsAfter > 0;
	return {
		...state,
		busy: false,
		failures: network ? 0 : state.failures,
		armed: state.retained,
		pressDemand: state.retained && state.pressDemand,
		deliberate: state.retained ? state.deliberate : false,
		retained: false,
		turnedAround: false,
		pageWidenOwed,
		/*
		 * Rule 6 needs the CONTINUATION, not just the flag, and this is the half the
		 * first cut got wrong — measured on the real surface, not reasoned: a page
		 * that lands while the reader is still pushing retains a demand
		 * (`state.retained`), and the line below used to refuse the continuation for
		 * exactly that reason. So the page landed with rows held back, the reader sat
		 * pinned at the hard top with those rows one widen away, the slot told them to
		 * scroll up for content a widen would show, and the widen never came until
		 * their NEXT act re-armed a demand — which is the stuck-then-jiggle report.
		 *
		 * A landed page that owes a widen therefore earns the continuation even if
		 * the reader kept pushing while it was in flight. The bound is unchanged:
		 * `continuation` is spent by that one widen, the door in `decide`
		 * closes with it, and a page with nothing hidden (`hiddenRowsAfter === 0`)
		 * still gets the old rule — so the 200-clamped-notches bound and the round-1
		 * chain it was written against both stand.
		 */
		/*
		 * THE INVISIBLE-REVEAL CHAIN (loader-continuity 1b, design spec 1.3/R3). See
		 * `MAX_CHAIN_INVISIBLE`: a reveal the reader cannot see is not an answer, so
		 * the act's round trip is REFUNDED (`actFetchSpent: false` - the next ask is
		 * the same act continuing, not a second gesture) and the continuation is
		 * armed within the counter's bound, unless the reader turned away. A VISIBLE
		 * reveal resets the counter to zero, and that reset is what ends the chain.
		 */
		actFetchSpent:
			invisible && !state.turnedAround ? false : state.actFetchSpent,
		chainInvisible: invisible
			? Math.min(state.chainInvisible + 1, MAX_CHAIN_INVISIBLE)
			: 0,
		continuation:
			!state.turnedAround &&
			(pageWidenOwed ||
				(invisible && state.chainInvisible + 1 < MAX_CHAIN_INVISIBLE) ||
				!state.retained),
		backfilling: state.backfilling && !state.turnedAround && !state.retained,
	};
};

/**
 * A durable page failed. The rows already painted are still correct, so nothing
 * is discarded; the demand is simply dropped and the failure counted. Nothing
 * re-arms on its own — the next demand has to come from input.
 *
 * THE ACT'S FETCH BUDGET IS CLEARED, not kept (round-1 review F2): the budget
 * bounds the operator's chain of SUCCESSFUL pages, and a failure is rule G's
 * case instead — the reader's own continued ask is the retry, and
 * `MAX_AUTO_ATTEMPTS` is what stops a loop. Keeping the budget spent here made
 * a failure terminal for the act, so a reader still pushing at the wall after a
 * blip had nothing coming until they paused, re-pushed or clicked; the terminal
 * UI draws the line the same way (a genuine fault gets an honest notice and the
 * next ask, not a spent act).
 */
export const noteFailed = (state: PagingState): PagingState => ({
	...state,
	busy: false,

	// The demand is gone, so its provenance goes with it: a stale `true`
	// would let `slotClaimsLoad` describe a press that is no longer standing
	// (agent review round 1, R1-2).
	pressDemand: false,
	failures: state.failures + 1,
	armed: false,
	deliberate: false,
	retained: false,
	turnedAround: false,
	continuation: false,
	backfilling: false,
	actFetchSpent: false,
	// Nothing landed, so nothing is owed. A rule-6 widen here would spend the
	// reader's trust on rows the failure did not produce.
	pageWidenOwed: false,
});

/**
 * A page was asked for and NOTHING HAPPENED TO THE READER'S HISTORY: the
 * conversation changed while it was in flight (`stale`), or there was nothing to
 * ask for (`nothing-to-load`). It is not a failure and not a landing.
 *
 * WHY IT IS ITS OWN TRANSITION. The pump used to read every non-applied result
 * as `false` and call `noteFailed`, so a healthy conversation that lost a race
 * (the open-time align fetch had a page out, the reader switched sessions
 * mid-request) counted toward `MAX_AUTO_ATTEMPTS` - three of them switched the
 * automatic path off - and painted the failed row. `failures` is therefore left
 * exactly as it was: aborts neither add to the count nor forgive it (only a real
 * landing or a deliberate ask does that).
 *
 * Everything else is what `noteFailed` does, and for the same reasons: the
 * demand is spent and dropped, nothing is owed because nothing landed, and
 * nothing re-arms on its own - the next demand has to come from input. The act's
 * fetch budget is cleared so a reader still pushing at the wall is not told the
 * act is spent by a request that never delivered anything.
 */
export const noteAborted = (state: PagingState): PagingState => ({
	...state,
	busy: false,

	// The demand is gone, so its provenance goes with it: a stale `true`
	// would let `slotClaimsLoad` describe a press that is no longer standing
	// (agent review round 1, R1-2).
	pressDemand: false,
	armed: false,
	deliberate: false,
	retained: false,
	turnedAround: false,
	continuation: false,
	backfilling: false,
	actFetchSpent: false,
	pageWidenOwed: false,
});

/**
 * Whether the automatic path has given up and only an explicit ask remains.
 *
 * NO PRODUCTION CALLER TODAY (agent review round 1, N1). The DOM half stopped
 * consulting it when the failed row's single owner became the session's
 * `olderFailed` (see `use-scroll-paging.ts`), a fact about the session rather
 * than about this policy's retry budget — so the hook no longer imports it. It
 * is deliberately KEPT rather than deleted: it is the module's own name for the
 * budget rule (`failures >= MAX_AUTO_ATTEMPTS`), and the pure suite asserts
 * that rule through it (`scripts/transcript-paging.test.mjs`), so removing it
 * would leave the rule reachable only by re-deriving it from the constant.
 */
export const isExhausted = (state: PagingState): boolean =>
	state.failures >= MAX_AUTO_ATTEMPTS;

// ------------------------------------------------------- anchor arithmetic

/**
 * Where one identified row sat, and how tall the content was when it sat there.
 *
 * `viewportOffset` is the row's top edge relative to the scroller's own top
 * edge — the number clause E is about, and the only one that survives the
 * scroller's coordinate system changing under it.
 */
export type AnchorSample = {
	id: string;
	/** A disclosure and the first record inside it can share a backend id. */
	point?: "header" | "record";
	viewportOffset: number;
	extent: number;
};

/**
 * Do not apply a reveal's sample after newer reader input has taken ownership
 * of the viewport. Layout-only growth stays eligible while that sample remains
 * current; the DOM caller expires it when a new input revision arrives.
 */
export const anchorDriftForCurrentInput = (
	before: AnchorSample | null,
	after: AnchorSample | null,
	heldInputRevision: number,
	currentInputRevision: number,
): number | null =>
	heldInputRevision === currentInputRevision
		? anchorDrift(before, after)
		: null;

/**
 * How far the anchor row moved because content was revealed above it.
 *
 * Zero unless the content actually grew. That guard is the whole correctness
 * argument, not an optimisation: with a stable extent, any change in the
 * anchor's viewport offset is the READER scrolling, and "correcting" that would
 * be this module scrolling the transcript back out from under them. The
 * transcript's `column-reverse` origin already holds the anchor for a
 * well-behaved prepend — the measured drift on that path is 0 — so this exists
 * as the guard for the paths where it does not: a row whose measured height
 * changes after mount, and a browser that re-clamps the offset when the
 * scrollable extent crosses the viewport for the first time.
 *
 * Returns the signed displacement in scroller pixels. The DOM caller applies it
 * as `scrollTop += drift`: this transcript uses `column-reverse`, so `scrollTop`
 * is negative and making it less negative moves the held row up by the measured
 * displacement. Keep the sign at the call site paired with the real-DOM geometry
 * check; the normal-scroller intuition would choose the wrong direction here.
 */
export const anchorDrift = (
	before: AnchorSample | null,
	after: AnchorSample | null,
): number => {
	if (!before || !after) return 0;
	// A different row means the one we were holding unmounted. There is nothing
	// to hold to, and picking the new topmost row would silently redefine the
	// invariant mid-measurement.
	if (before.id !== after.id) return 0;
	/*
	 * A stable extent means the reader moved, not the content — and correcting
	 * THAT would scroll the transcript out from under them. This is the one
	 * guard that keeps the correction from fighting its own reader, so it stays.
	 *
	 * It is also why the caller must only hold an anchor across a reveal it
	 * initiated (`holdAnchor` is called on the action, and the hold expires):
	 * outside that window every offset change is the reader's and none of it is
	 * ours to undo.
	 */
	if (before.extent === after.extent) return 0;
	const drift = after.viewportOffset - before.viewportOffset;
	return Math.abs(drift) < ANCHOR_EPSILON_PX ? 0 : drift;
};
