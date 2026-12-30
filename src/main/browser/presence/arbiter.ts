import {
	HOLD_SAMPLE_LIMIT,
	HUMAN_HOLD_MAX_MS,
	HUMAN_KEY_QUIET_MS,
	TURN_MAX_CHARS,
} from "./constants";

/**
 * Who may act on a tab right now: the person using it, or the agent driving it.
 *
 * THE COOPERATION CONTRACT, in one paragraph. A person's input is NEVER dropped,
 * delayed or shielded: this is their window, and half-dropping a gesture (a
 * mouseDown without its mouseUp) is a worse bug than any it would prevent. It is
 * the AGENT that yields. An actuating command arriving while a person is
 * mid-gesture waits for them to finish, bounded by `HUMAN_HOLD_MAX_MS`, and is
 * then refused with `busy` / `human_active` — which the agent retries, so it
 * carries on by itself once the person stops. A person who wants the agent to
 * stop acting altogether presses Take over: actuating commands are refused with
 * `busy` / `user_takeover` until they resume, while reads keep working. None of
 * this touches who OWNS the tab; ownership, hand-over and revoke are the
 * registry's and are unchanged.
 *
 * WHAT IS STORED: booleans, counts and timestamps. NEVER a key's identity, typed
 * text or a coordinate — the person may be typing a password into this tab, and
 * the only thing the agent is ever told is "N clicks, typing, scrolling".
 * `scripts/browser-presence-arbiter.test.mjs` asserts the stored shape.
 *
 * PURE, with the clock and the timer handed in, so the hold logic is tested
 * without real time. It does not consult window focus: an event reached the
 * page, so someone caused it.
 */

/** The methods that act on a page. Reads are never held and never refused. */
export const ACTUATING_METHODS: ReadonlySet<string> = new Set([
	"click",
	"type",
	"press",
	"paste",
	"select",
	"setvalue",
	"hover",
	"scroll",
	"goto",
	"upload",
	"download",
]);

/**
 * What a takeover refuses: everything that acts, `close`, and long-lived CDP
 * capture starters (`network_start`, `record_start`). None of these three is
 * held by the quiet gate (they are not input aimed at the page), but an agent
 * must not close a tab a person has claimed or re-attach CDP and start
 * `Network.enable` / screencast recording while a person holds the tab.
 */
export const TAKEOVER_REFUSED_METHODS: ReadonlySet<string> = new Set([
	...ACTUATING_METHODS,
	"close",
	"network_start",
	"record_start",
]);

function named(value: unknown): boolean {
	return typeof value === "string" && value.trim() !== "";
}

/**
 * Whether this command ACTS on an existing tab's page.
 *
 * `open` IS TWO VERBS UNDER ONE NAME, which is why this takes the params and
 * the two sets above are not consulted directly. With a `tab` AND a `url` it
 * navigates that tab exactly as `goto` does - and it is what a session sends
 * for the model's `open <url>` whenever it already holds a tab - so it is held
 * and refused like `goto`. With a `tab` and no `url` it resumes the tab where
 * it stands (how a hand-over is taken): nothing on the page changes, so it is
 * a read. With no `tab` it creates a new tab and there is no person's page to
 * protect.
 */
export function actuates(
	method: string,
	params: Record<string, unknown>,
): boolean {
	if (method === "open") return named(params.tab) && named(params.url);
	return ACTUATING_METHODS.has(method);
}

/** Whether a takeover refuses this command: what `actuates`, `close`, and
 * CDP-attaching capture starters (`network_start`, `record_start`). */
export function refusedUnderTakeover(
	method: string,
	params: Record<string, unknown>,
): boolean {
	if (method === "open") return actuates(method, params);
	return TAKEOVER_REFUSED_METHODS.has(method);
}

/**
 * A mouse event that reached a tab's page, reduced to what the arbiter may
 * keep. `primaryDown`/`primaryUp` are the LEFT button's edges; `move` is any
 * other pointer event (a move, another button's edge), which carries only
 * whether the left button is still held.
 */
export type HumanMouseEvent =
	| "primaryDown"
	| "primaryUp"
	| "otherDown"
	| "move"
	| "mouseLeave"
	| "mouseWheel";

/** What a person did on a tab since the agent was last told. Counts only. */
export interface HumanActivity {
	clicks: number;
	keys: number;
	scrolled: boolean;
	/** Some of it happened while an agent command was running. */
	during: boolean;
}

export type HoldRefusal = "human_active" | "user_takeover";

/** Thrown by a wait that ends in a refusal. The host turns it into the wire's
 * `busy` error; the arbiter itself knows nothing about the wire. */
export class HoldRefused extends Error {
	constructor(readonly reason: HoldRefusal) {
		super(reason);
		this.name = "HoldRefused";
	}
}

export interface ArbiterHoldStats {
	count: number;
	medianMs: number;
	maxMs: number;
}

export interface ArbiterClock {
	now(): number;
	/** Call `fn` after `ms`; returns a cancel. */
	setTimer(fn: () => void, ms: number): () => void;
}

/** One command's wait allowance, shared by its pre-lane and pre-dispatch
 * checks so two short holds cannot add up to more than the cap. */
export interface HoldBudget {
	remainingMs: number;
}

interface TabState {
	pointerDown: boolean;
	lastKeyAt: number;
	clicks: number;
	keys: number;
	scrolled: boolean;
	during: boolean;
	/** How many agent commands are between `commandStarted` and `commandEnded`. */
	inFlight: number;
	/** Open attribution is per owner, unlike the physical gesture and activity
	 * counters above. See `personActedLast`. */
	press: PressAttribution | null;
	/** The last `params.turn` an agent command on this tab carried. */
	lastTurn: string | null;
	/** Set while a person has taken over. `turn` is the last one the tab's
	 * driving session had sent when they did (null = none seen yet); `at` is the
	 * clock reading at the press, which `turn_started_at` is compared with. */
	takeover: { turn: string | null; at: number } | null;
	/** Wake every wait on this tab: something it depends on changed. */
	waiters: Set<() => void>;
}

interface PressAttribution {
	/** The registry's in-memory owner generation; never projected or logged. */
	generation: string;
	personPressedLast: boolean;
	dispatches: number;
}

function boundedTurn(turn: unknown): string | null {
	if (typeof turn !== "string") return null;
	const trimmed = turn.trim();
	return trimmed && trimmed.length <= TURN_MAX_CHARS ? trimmed : null;
}

/** `params.turn_started_at` as the wire defines it: an integer count of unix
 * milliseconds. Anything else (absent, a string, a fraction, NaN, an infinity,
 * zero or below) is "no stamp", and no stamp never lifts a takeover. */
function turnStamp(startedAt: unknown): number | null {
	return typeof startedAt === "number" &&
		Number.isSafeInteger(startedAt) &&
		startedAt > 0
		? startedAt
		: null;
}

/** What one agent command says about the run it belongs to (`params.turn`,
 * `params.turn_started_at`). Both are taken as given and validated here. */
export interface TurnMark {
	turn: unknown;
	startedAt: unknown;
}

export class HumanArbiter {
	private readonly tabs = new Map<number, TabState>();
	private readonly holds: number[] = [];

	constructor(
		private readonly clock: ArbiterClock,
		private readonly generationOf: (tabId: number) => string | null = () =>
			null,
	) {}

	private tab(tabId: number): TabState {
		let state = this.tabs.get(tabId);
		if (!state) {
			state = {
				pointerDown: false,
				lastKeyAt: Number.NEGATIVE_INFINITY,
				clicks: 0,
				keys: 0,
				scrolled: false,
				during: false,
				inFlight: 0,
				press: null,
				lastTurn: null,
				takeover: null,
				waiters: new Set(),
			};
			this.tabs.set(tabId, state);
		}
		return state;
	}

	private wake(state: TabState): void {
		for (const waiter of [...state.waiters]) waiter();
	}

	// ---- feeds ---------------------------------------------------------------

	/**
	 * A mouse event reached the tab's page. `synthetic` is true when the host's
	 * own CDP input is in flight (`CdpPool.isDispatchingInput`): Electron reports
	 * those through the same event, DOM `isTrusted` cannot tell them apart, and
	 * only main knows which is which.
	 *
	 * ONLY THE PRIMARY BUTTON HOLDS THE AGENT. A held left button is a gesture
	 * in progress (a drag, a selection, a press not yet released). A right or
	 * middle press is counted as a click and nothing more: its release is
	 * routinely swallowed by the context menu it opens, and a hold that waited
	 * for it would never end.
	 *
	 * AND A HELD BUTTON IS RE-READ FROM EVERY LATER EVENT THAT CAN SAY. The
	 * release itself can be lost (a native drag takes it), so `primaryHeld` -
	 * whether the event's own modifiers still report the left button down -
	 * clears the hold on the first event that shows it up, and no timeout has
	 * to guess how long a real drag may take. The caller passes `true` for an
	 * event that carries no such information, which never clears anything.
	 *
	 * HOW FAR THAT REACHES TODAY (`input-feed.ts` has the measurements): on
	 * Electron 45.1.0 only the wheel carries the button state; mouse moves do
	 * not. So a lost release is cleared by the person's next scroll, their next
	 * left click, the pointer leaving the page, the window losing focus or the
	 * tab being switched away from - and NOT by merely moving the pointer.
	 * Until one of those the agent's acting commands answer `human_active`.
	 */
	mouse(
		tabId: number,
		type: HumanMouseEvent,
		synthetic: boolean,
		primaryHeld = false,
	): void {
		if (synthetic) return;
		if (type === "move" || type === "primaryUp" || type === "mouseLeave") {
			// A release, a leave, or any other event that shows the button is up.
			// Nothing a person DID is counted here, so it creates no state and
			// wakes waits only when it changed something.
			const held = this.tabs.get(tabId);
			if (!held?.pointerDown) return;
			if (type === "move" && primaryHeld) return;
			held.pointerDown = false;
			// A real primary release completes a held click gesture whose DOM
			// `click` fires on mouse-up: carry attribution into the current owner
			// generation if authority transferred while the button was held down
			// (agent review round 3, F6). A stray release without a held press
			// already returned above.
			if (type === "primaryUp") this.personPressed(tabId, held);
			if (held.inFlight > 0) held.during = true;
			this.wake(held);
			return;
		}
		const state = this.tab(tabId);
		if (type === "primaryDown") {
			state.pointerDown = true;
			state.clicks += 1;
			this.personPressed(tabId, state);
		} else {
			if (type === "otherDown") {
				state.clicks += 1;
				this.personPressed(tabId, state);
			}
			// The wheel is reported but never gates: it cannot redirect an action
			// aimed at a node.
			else state.scrolled = true;
			if (!primaryHeld) state.pointerDown = false;
		}
		if (state.inFlight > 0) state.during = true;
		this.wake(state);
	}

	/** A key went down in the tab's page. Which key is deliberately not a
	 * parameter. */
	keyDown(tabId: number, synthetic: boolean): void {
		if (synthetic) return;
		const state = this.tab(tabId);
		state.keys += 1;
		state.lastKeyAt = this.clock.now();
		this.personPressed(tabId, state);
		if (state.inFlight > 0) state.during = true;
		this.wake(state);
	}

	/** The tab stopped being presented, or the window lost focus: a button that
	 * was down will not report its release here, so it is not left stuck. */
	pointerLost(tabId: number): void {
		const state = this.tabs.get(tabId);
		if (!state?.pointerDown) return;
		state.pointerDown = false;
		this.wake(state);
	}

	pointerLostEverywhere(): void {
		for (const tabId of this.tabs.keys()) this.pointerLost(tabId);
	}

	// ---- the quiet gate ------------------------------------------------------

	/** No button held, and no key in the last `HUMAN_KEY_QUIET_MS`. */
	quiet(tabId: number): boolean {
		const state = this.tabs.get(tabId);
		if (!state) return true;
		return (
			!state.pointerDown &&
			this.clock.now() - state.lastKeyAt >= HUMAN_KEY_QUIET_MS
		);
	}

	newBudget(): HoldBudget {
		return { remainingMs: HUMAN_HOLD_MAX_MS };
	}

	/**
	 * Wait until the tab is quiet. Resolves with how long it held (0 = it was
	 * already quiet). Rejects with `HoldRefused`: `user_takeover` the moment a
	 * person takes over, `human_active` when the budget is spent.
	 *
	 * `onHold` fires once, when a wait actually begins, so the caller can show
	 * the waiting state without painting it for a gate that passed at once.
	 */
	async untilQuiet(
		tabId: number,
		budget: HoldBudget,
		onHold?: () => void,
		// The one command whose new turn is about to end the takeover (see
		// `turnEndsTakeover`): it still waits for a quiet tab, it is just not
		// refused for a pause that its own authorization will lift.
		lifting = false,
	): Promise<number> {
		const state = this.tab(tabId);
		const startedAt = this.clock.now();
		let held = false;
		for (;;) {
			if (state.takeover && !lifting) throw new HoldRefused("user_takeover");
			const now = this.clock.now();
			const spent = now - startedAt;
			if (!state.pointerDown && now - state.lastKeyAt >= HUMAN_KEY_QUIET_MS) {
				if (held) {
					budget.remainingMs = Math.max(0, budget.remainingMs - spent);
					this.recordHold(spent);
				}
				return held ? spent : 0;
			}
			const left = budget.remainingMs - spent;
			if (left <= 0) {
				budget.remainingMs = 0;
				this.recordHold(spent);
				throw new HoldRefused("human_active");
			}
			if (!held) {
				held = true;
				onHold?.();
			}
			// A held button has no time at which it ends, so only the budget bounds
			// it; a key press is quiet again at a known moment.
			const untilKeyQuiet = state.pointerDown
				? left
				: state.lastKeyAt + HUMAN_KEY_QUIET_MS - now;
			await this.change(state, Math.max(1, Math.min(left, untilKeyQuiet)));
		}
	}

	/** Resolve on the next change to this tab's state, or after `ms`. */
	private change(state: TabState, ms: number): Promise<void> {
		return new Promise((resolve) => {
			const done = (): void => {
				cancel();
				state.waiters.delete(done);
				resolve();
			};
			const cancel = this.clock.setTimer(done, ms);
			state.waiters.add(done);
		});
	}

	/**
	 * An abortable pause (the glide wait). Resolves after `ms`; rejects with
	 * `user_takeover` if a person takes over meanwhile, so a pointer that is
	 * still travelling never finishes its click on a page they just claimed.
	 */
	async pause(tabId: number, ms: number): Promise<void> {
		const state = this.tab(tabId);
		const until = this.clock.now() + ms;
		for (;;) {
			if (state.takeover) throw new HoldRefused("user_takeover");
			const left = until - this.clock.now();
			if (left <= 0) return;
			await this.change(state, left);
		}
	}

	private recordHold(ms: number): void {
		this.holds.push(Math.round(ms));
		if (this.holds.length > HOLD_SAMPLE_LIMIT) this.holds.shift();
	}

	/** The observed hold durations, so `HUMAN_HOLD_MAX_MS` can be revisited
	 * with data (see its comment). */
	holdStats(): ArbiterHoldStats {
		if (!this.holds.length) return { count: 0, medianMs: 0, maxMs: 0 };
		const sorted = [...this.holds].sort((a, b) => a - b);
		const middle = Math.floor(sorted.length / 2);
		const medianMs =
			sorted.length % 2
				? sorted[middle]
				: Math.round((sorted[middle - 1] + sorted[middle]) / 2);
		return {
			count: sorted.length,
			medianMs,
			maxMs: sorted[sorted.length - 1],
		};
	}

	// ---- commands ------------------------------------------------------------

	commandStarted(tabId: number): void {
		this.tab(tabId).inFlight += 1;
	}

	commandEnded(tabId: number): void {
		const state = this.tabs.get(tabId);
		if (state && state.inFlight > 0) state.inFlight -= 1;
	}

	// ---- whose press it was --------------------------------------------------

	private attribution(tabId: number, state: TabState): PressAttribution | null {
		const generation = this.generationOf(tabId);
		if (state.press?.generation !== generation) {
			// Discard completed press history across ownership transfers, but
			// preserve an active held press (`pointerDown`) so an open triggered
			// during a split gesture is not attributed to the receiving driver.
			state.press = generation
				? {
						generation,
						personPressedLast: state.pointerDown,
						dispatches: 0,
					}
				: null;
		}
		return state.press;
	}

	private personPressed(tabId: number, state: TabState): void {
		const press = this.attribution(tabId, state);
		if (press) press.personPressedLast = true;
	}

	/** Lease the post-dispatch attribution to THIS generation's state. Cleanup
	 * captures the entry, not the id: a late finally cannot touch its successor. */
	beginActuation(tabId: number): (() => void) | undefined {
		const press = this.attribution(tabId, this.tab(tabId));
		if (!press) return;
		press.personPressedLast = false;
		press.dispatches += 1;
		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			press.dispatches -= 1;
		};
	}

	/** Whether an authorized agent actuation dispatch is currently in flight on
	 * this tab's current owner generation. */
	isActuating(tabId: number): boolean {
		const state = this.tabs.get(tabId);
		const press = state && this.attribution(tabId, state);
		return (press?.dispatches ?? 0) > 0;
	}

	/**
	 * Whether something the page does NOW is the person's doing rather than the
	 * agent's. The caller first checks Take over against the current owner.
	 * Otherwise, prefer an unfinished dispatch by that owner; with no live
	 * dispatch, the last click or key decides.
	 *
	 * WHY "WHO PRESSED LAST" AND NOT A TIME WINDOW after the agent's dispatch: a
	 * page may open its tab from a timer or after a fetch, any time later, and a
	 * window long enough for the slow ones would hand a person's own click to the
	 * agent whenever it fell inside. Order needs no number. A wheel or a pointer
	 * move is not a press and changes nothing here.
	 *
	 * WHY THE DISPATCH LEASE EXISTS (round 1, F1, and what its first fix left).
	 * Press order alone is decided by milliseconds while the agent's click is
	 * under way: the click glides for up to 220 ms before it is dispatched, and
	 * the tab its handler opens is routed some 20-30 ms after that. A person who
	 * pressed during the glide was last when the tab arrived (told 1 of 20 on
	 * the built app), and marking the agent's press at the dispatch still lost
	 * the one whose press fell between the dispatch and the routing (told 19 of
	 * 20). The command's own run is the one interval the host can state without
	 * a clock: what the page opens while the agent's click is being performed
	 * is the click's. A person's press in that interval is still RECORDED, so
	 * it stands as the last press once the command has answered.
	 *
	 * With no press seen (e.g. a page opens a tab as it loads), or when a
	 * person's press overlaps an actual agent dispatch before routing has
	 * settled, bias toward telling the agent. This is not causal attribution.
	 */
	personActedLast(tabId: number): boolean {
		const state = this.tabs.get(tabId);
		const press = state && this.attribution(tabId, state);
		return !!press && press.dispatches === 0 && press.personPressedLast;
	}

	/**
	 * What a person did since the agent was last told, and reset. Null when
	 * nothing happened, so a result carries no key at all in the common case.
	 */
	drain(tabId: number): HumanActivity | null {
		const state = this.tabs.get(tabId);
		if (!state) return null;
		if (!state.clicks && !state.keys && !state.scrolled) {
			state.during = false;
			return null;
		}
		const activity: HumanActivity = {
			clicks: state.clicks,
			keys: state.keys,
			scrolled: state.scrolled,
			during: state.during,
		};
		state.clicks = 0;
		state.keys = 0;
		state.scrolled = false;
		state.during = false;
		return activity;
	}

	// ---- explicit takeover ---------------------------------------------------

	/**
	 * WHEN A TAKEOVER ENDS BY ITSELF. Three ways only: Resume, a change of the
	 * tab's authority (both `resume` below), and this one - the person has
	 * WRITTEN TO THE AGENT AGAIN after pressing Take over. The agent cannot end
	 * the pause itself.
	 *
	 * What the wire carries (`docs/design/ui-browser-tab.md` 11.10 in the
	 * harness repository): `turn`, an opaque token the session replaces only
	 * when a PERSON-AUTHORED message (a send, a steer, an answer to an ask)
	 * enters the conversation, and `turn_started_at`, the unix milliseconds at
	 * which that message did. A command lifts the takeover only when ALL hold:
	 *
	 * - it comes from the tab's driving session (the host passes no mark at all
	 *   for any other caller);
	 * - its `turn` differs from the one recorded when Take over was pressed (or
	 *   none had been recorded);
	 * - its `turn_started_at` is a valid stamp STRICTLY LATER than the press.
	 *
	 * WHY THE STAMP, and why a changed `turn` alone is not enough: the host only
	 * knows the last `turn` it happened to see. A person who sends a request and
	 * then presses Take over before that run's first browser command (to sign
	 * in first, say) is holding a pause that the run's first command would end,
	 * because its turn is new to the host. The stamp says the message came
	 * BEFORE the press, so the pause stands.
	 *
	 * EVERYTHING UNCERTAIN FAILS TOWARDS "STILL PAUSED": no turn, no stamp (a
	 * harness older than the key, a restarted session, a run begun by a wake), a
	 * malformed stamp, a stamp equal to the press (the same millisecond is not
	 * "after"), a stamp from a clock stepped backwards. Resume always works.
	 * Both processes read the same machine's wall clock (the wire is loopback),
	 * so no skew allowance is made; `clock.now()` must therefore be wall time.
	 */
	private lifts(
		takeover: { turn: string | null; at: number },
		mark: TurnMark | null,
	): boolean {
		if (!mark) return false;
		const seen = boundedTurn(mark.turn);
		const stamp = turnStamp(mark.startedAt);
		return (
			seen !== null &&
			stamp !== null &&
			seen !== takeover.turn &&
			stamp > takeover.at
		);
	}

	/**
	 * Whether a command carrying this mark WOULD end the takeover, without
	 * changing anything.
	 *
	 * The gate runs before the command's ownership is proven (it has to: it sits
	 * outside the tab lane, and the proof is checked inside it). So the gate may
	 * only PREDICT; `observeTurn`, which records the turn and ends the pause, is
	 * called once the caller is authorized. Otherwise any caller holding the
	 * tab's handle could end a person's pause by naming a turn.
	 */
	turnEndsTakeover(tabId: number, mark: TurnMark | null): boolean {
		const takeover = this.tabs.get(tabId)?.takeover;
		return takeover != null && this.lifts(takeover, mark);
	}

	/**
	 * Record an AUTHORIZED command's turn; returns whether the tab is (still)
	 * under takeover. `mark` is null for a caller that is not the tab's driving
	 * session: it is told the state and changes none of it.
	 *
	 * The turn recorded at the press is never rewritten while the pause lasts:
	 * a steer keeps the session's token moving on its own schedule, and the
	 * comparison is always with what was current WHEN THE PERSON PRESSED.
	 */
	observeTurn(tabId: number, mark: TurnMark | null): boolean {
		const state = this.tab(tabId);
		if (!mark) return state.takeover !== null;
		if (state.takeover && this.lifts(state.takeover, mark))
			state.takeover = null;
		const seen = boundedTurn(mark.turn);
		if (seen !== null) state.lastTurn = seen;
		return state.takeover !== null;
	}

	takenOver(tabId: number): boolean {
		return this.tabs.get(tabId)?.takeover != null;
	}

	/** A person pressed Take over. Every wait on the tab ends at once. */
	takeOver(tabId: number): void {
		const state = this.tab(tabId);
		if (state.takeover) return;
		state.takeover = { turn: state.lastTurn, at: this.clock.now() };
		this.wake(state);
	}

	/** A person pressed Resume, or the tab's authority changed. Returns whether
	 * anything was cleared. */
	resume(tabId: number): boolean {
		const state = this.tabs.get(tabId);
		if (!state?.takeover) return false;
		state.takeover = null;
		this.wake(state);
		return true;
	}

	/**
	 * The tab is gone. Pending waits END AT ONCE, as quiet: nobody is using a
	 * tab that does not exist, so a wait that was holding for a button (which
	 * will now never report its release) must not run out its budget and
	 * answer `human_active` for it. The command it belongs to then fails on the
	 * missing tab, which is the true answer.
	 */
	forget(tabId: number): void {
		const state = this.tabs.get(tabId);
		if (!state) return;
		this.tabs.delete(tabId);
		// The waits hold this object, not the map entry, so it is what they read
		// when woken.
		state.pointerDown = false;
		state.lastKeyAt = Number.NEGATIVE_INFINITY;
		state.takeover = null;
		this.wake(state);
	}

	/** Test seam: the stored shape, to prove nothing but counts is kept. */
	inspect(tabId: number): Record<string, unknown> | null {
		const state = this.tabs.get(tabId);
		if (!state) return null;
		const { waiters: _waiters, press: _press, ...rest } = state;
		return JSON.parse(JSON.stringify(rest));
	}
}
