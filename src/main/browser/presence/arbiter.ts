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
	"select",
	"setvalue",
	"hover",
	"scroll",
	"goto",
	"upload",
	"download",
]);

/**
 * What a takeover refuses: everything that acts, and `close`. Closing is not
 * held by the quiet gate (it is not input aimed at the page), but an agent must
 * not close a tab a person has claimed.
 */
export const TAKEOVER_REFUSED_METHODS: ReadonlySet<string> = new Set([
	...ACTUATING_METHODS,
	"close",
]);

export type HumanMouseEvent =
	| "mouseDown"
	| "mouseUp"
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
	/** The last `params.turn` an agent command on this tab carried. */
	lastTurn: string | null;
	/** Set while a person has taken over. `turn` is the run that was current
	 * when they did (null = none seen yet). */
	takeover: { turn: string | null } | null;
	/** Wake every wait on this tab: something it depends on changed. */
	waiters: Set<() => void>;
}

function boundedTurn(turn: unknown): string | null {
	if (typeof turn !== "string") return null;
	const trimmed = turn.trim();
	return trimmed && trimmed.length <= TURN_MAX_CHARS ? trimmed : null;
}

export class HumanArbiter {
	private readonly tabs = new Map<number, TabState>();
	private readonly holds: number[] = [];

	constructor(private readonly clock: ArbiterClock) {}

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
	 */
	mouse(tabId: number, type: HumanMouseEvent, synthetic: boolean): void {
		if (synthetic) return;
		const state = this.tab(tabId);
		if (type === "mouseDown") {
			state.pointerDown = true;
			state.clicks += 1;
		} else if (type === "mouseUp" || type === "mouseLeave") {
			if (!state.pointerDown) return;
			state.pointerDown = false;
		} else {
			// The wheel is reported but never gates: it cannot redirect an action
			// aimed at a node.
			state.scrolled = true;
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
	 * An agent command arrived carrying `turn` (absent from a harness that
	 * predates it, and from frames that never carry one, such as `tabs` and
	 * `close`). Returns whether the tab is under takeover AFTER accounting for it.
	 *
	 * `turn` is opaque here. The harness rotates it only when a PERSON-AUTHORED
	 * message (a send, a steer, an answer) enters the run; wakes, peer messages
	 * and continuations keep it. So a takeover ends by itself exactly when the
	 * person has spoken to the agent again: the turn differs from the one
	 * recorded when they took over.
	 *
	 * AN ABSENT TURN IS NO INFORMATION, never a change. And when no turn had
	 * been seen before the takeover, the first one to arrive is recorded rather
	 * than treated as new - it may well be the turn that was already under way,
	 * and ending a person's pause on a guess is the wrong direction to be wrong
	 * in. A harness that sends no turn never ends a takeover this way; Resume
	 * does.
	 */
	/**
	 * Whether a command carrying this turn WOULD end the takeover, without
	 * changing anything.
	 *
	 * The gate runs before the command's ownership is proven (it has to: it sits
	 * outside the tab lane, and the proof is checked inside it). So the gate may
	 * only PREDICT; `observeTurn`, which records the turn and ends the pause, is
	 * called once the caller is authorized. Otherwise any caller holding the
	 * tab's handle could end a person's pause by naming a turn.
	 */
	turnEndsTakeover(tabId: number, turn: unknown): boolean {
		const takeover = this.tabs.get(tabId)?.takeover;
		const seen = boundedTurn(turn);
		return (
			takeover != null &&
			seen !== null &&
			takeover.turn !== null &&
			takeover.turn !== seen
		);
	}

	/** Record an AUTHORIZED command's turn; returns whether the tab is (still)
	 * under takeover. */
	observeTurn(tabId: number, turn: unknown): boolean {
		const state = this.tab(tabId);
		const seen = boundedTurn(turn);
		if (seen !== null) {
			if (state.takeover) {
				if (state.takeover.turn === null) state.takeover.turn = seen;
				else if (state.takeover.turn !== seen) state.takeover = null;
			}
			state.lastTurn = seen;
		}
		return state.takeover !== null;
	}

	takenOver(tabId: number): boolean {
		return this.tabs.get(tabId)?.takeover != null;
	}

	/** A person pressed Take over. Every wait on the tab ends at once. */
	takeOver(tabId: number): void {
		const state = this.tab(tabId);
		if (state.takeover) return;
		state.takeover = { turn: state.lastTurn };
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

	/** The tab is gone. Pending waits are woken so they can end on their own
	 * terms (the command they belong to fails on the missing tab). */
	forget(tabId: number): void {
		const state = this.tabs.get(tabId);
		if (!state) return;
		this.tabs.delete(tabId);
		this.wake(state);
	}

	/** Test seam: the stored shape, to prove nothing but counts is kept. */
	inspect(tabId: number): Record<string, unknown> | null {
		const state = this.tabs.get(tabId);
		if (!state) return null;
		const { waiters: _waiters, ...rest } = state;
		return JSON.parse(JSON.stringify(rest));
	}
}
