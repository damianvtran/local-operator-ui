import type {
	PresencePageAnswer,
	PresencePageState,
} from "../actions/page-programs/presence";
import { BrowserHostError } from "../errors";
import {
	type HoldBudget,
	type HoldRefusal,
	HoldRefused,
	type HumanActivity,
	type HumanArbiter,
	type TurnMark,
	actuates,
	refusedUnderTakeover,
} from "./arbiter";
import { MOVE_AWAIT_MAX_MS } from "./constants";
import type { PresenceTexts } from "./labels";
import {
	type PresenceActivity,
	type PresenceSnapshot,
	TabPresence,
	sanitizeIntent,
} from "./state";

/**
 * The agent presence overlay's main-process half: one `TabPresence` and the
 * arbiter's view per tab, the pushes to the page, and the timers the pure
 * modules do not own.
 *
 * WHAT IT DECIDES THAT THE PURE MODULES CANNOT:
 *
 * - WHETHER TO PAINT AT ALL. The page is pushed to only while the overlay is
 *   being rendered for someone: the tab is the presented one, or a recording is
 *   running on it. Otherwise the state is kept here and nothing is sent, and the
 *   glide wait is not paid — background agent work is not slowed by a pointer
 *   nobody can see. Becoming presented pushes the current state with no travel.
 * - WHICH TABS HAVE ONE. Only a tab an agent may drive (agent-owned, or handed
 *   over). A person's own tab never gets a node in its page.
 *
 * EVERYTHING HERE IS BEST-EFFORT DECORATION except the two refusals
 * (`human_active`, `user_takeover`), which are the cooperation contract. A push
 * that fails, a page that has no `<html>`, a point that cannot be measured: the
 * action proceeds exactly as it would without the overlay. That is why every
 * page call is caught here and why the action context's `presence` is optional.
 *
 * NOTHING THE MODEL WROTE IS LOGGED OR STORED: the intent lives in the tab's
 * in-memory snapshot and in the page's closed shadow root, and nowhere else.
 */

/** A viewport point in top-level CSS pixels. */
export interface PresencePoint {
	x: number;
	y: number;
}

/** The slice of a tab record this module reads. Structural, so tests hand it a
 * plain object. */
export interface PresenceTab {
	tabId: number;
	owner: string;
	handedTo: string | null;
	nonce: string | null;
}

export interface PresenceControllerOptions {
	arbiter: HumanArbiter;
	now(): number;
	setTimer(fn: () => void, ms: number): () => void;
	/** Whether this tab's overlay is being rendered for someone right now. */
	rendering(tab: PresenceTab): boolean;
	zoomOf(tab: PresenceTab): number;
	/** Evaluate in the tab's isolated world. Rejects when the page cannot run it. */
	run(tab: PresenceTab, code: string): Promise<unknown>;
	/** The tab by id, or null once it is gone. */
	tab(tabId: number): PresenceTab | null;
	texts(snapshot: PresenceSnapshot): PresenceTexts;
	/** The page program and its config, as source text. */
	program: { source: string; config: string };
	/** The coarse activity or the control state of some tab changed. */
	onChanged(): void;
	/** Called whenever an agent is about to actuate on `tabId` (when current and
	 * not taken over), so direct human page interaction is cleared immediately. */
	onActuation?: (tabId: number) => void;
	/** Debug-level log. Durations and counts only. */
	debug(message: string): void;
}

export type PresenceControl = "agent" | "user";

interface Entry {
	model: TabPresence;
	/** The authority (`nonce`) the takeover was pressed under. A hand-over or its
	 * revocation re-mints the nonce, which ends a takeover without this module
	 * having to be told about either. */
	takeoverNonce: string | null;
	cancelTimer: (() => void) | null;
	/** Pushes are sent in order, one at a time. */
	chain: Promise<void>;
	/** What the page last said about itself. */
	reduced: boolean;
	dead: boolean;
	wasRendering: boolean;
	published: string;
	/** How many captures are in progress on this tab. While it is above zero
	 * EVERY push says `hidden`, whatever caused the push (`withHidden`). */
	hides: number;
	/** A push has told the page to hide and none has told it to show since. */
	hiddenSent: boolean;
}

/** What a command says about its run, as the arbiter reads it. */
function turnMarkOf(params: Record<string, unknown>): TurnMark {
	return { turn: params.turn, startedAt: params.turn_started_at };
}

/** An agent may drive this tab: it owns it, or a person handed it over. */
export function agentDrivable(tab: PresenceTab): boolean {
	return tab.owner === "agent" || tab.handedTo !== null;
}

const REFUSALS: Record<HoldRefusal, string> = {
	human_active:
		"the user is interacting with this browser tab right now; wait a few seconds and retry this action once",
	user_takeover:
		"the user took control of this browser tab; actions on it are refused until they resume, and reads still work",
};

/** The wire's refusal for a hold that did not end in permission. `busy`, with a
 * `reason`: a new error code would be dropped by every released session. */
export function refusal(reason: HoldRefusal, tabId: number): BrowserHostError {
	return new BrowserHostError("busy", REFUSALS[reason], { tab: tabId, reason });
}

function rethrow(error: unknown, tabId: number): never {
	if (error instanceof HoldRefused) throw refusal(error.reason, tabId);
	throw error;
}

interface AuthorizedActuation {
	tab: PresenceTab;
	generation: string;
	/** True for driving-session commands that carry an admitted hold budget and
	 * also claim post-dispatch popup attribution on the arbiter. */
	attribute: boolean;
	end?: () => void;
}

export class PresenceController {
	private readonly entries = new Map<number, Entry>();
	/** One command's hold allowance, keyed by its `params` object so the
	 * pre-lane check and the pre-dispatch check spend the same budget. Keyed by
	 * identity rather than by tab because a second command's pre-lane check can
	 * be waiting while the first is still in the lane. */
	private readonly budgets = new WeakMap<object, HoldBudget>();
	private readonly actuations = new WeakMap<object, AuthorizedActuation>();
	/** In-flight actuation count for authorized non-driving (proof-less) callers
	 * so `isActuating` still fences inline autofill without affecting arbiter
	 * popup attribution (`personActedLast`). */
	private readonly prooflessActuations = new Map<number, number>();

	constructor(private readonly options: PresenceControllerOptions) {}

	get arbiter(): HumanArbiter {
		return this.options.arbiter;
	}

	/**
	 * The tab's record, created on first use - and ONLY for a tab that still
	 * exists. Null once the tab is gone.
	 *
	 * A command can outlive its tab: it was waiting for a person, or gliding,
	 * when the tab closed, and it carries on with the record it resolved
	 * earlier. Creating an entry for it then would leave one behind for a tab
	 * nothing will ever `forget` again (agent review round 1, m5). So the three
	 * places that may START a tab's presence (`begin`, `hold`, `takeOver`) ask
	 * here, and everything else uses `entries.get` and does nothing without one.
	 */
	private ensure(tab: PresenceTab): Entry | null {
		let entry = this.entries.get(tab.tabId);
		if (!entry) {
			if (!this.options.tab(tab.tabId)) return null;
			entry = {
				model: new TabPresence(this.options.now()),
				takeoverNonce: null,
				cancelTimer: null,
				chain: Promise.resolve(),
				reduced: false,
				dead: false,
				wasRendering: false,
				published: "",
				hides: 0,
				hiddenSent: false,
			};
			this.entries.set(tab.tabId, entry);
		}
		return entry;
	}

	// ---- pushes --------------------------------------------------------------

	private pageState(
		tab: PresenceTab,
		snapshot: PresenceSnapshot,
		hidden: boolean,
	): PresencePageState {
		const texts = this.options.texts(snapshot);
		return {
			active: snapshot.active,
			leaving: snapshot.leaving,
			fadeMs: snapshot.fadeMs,
			x: snapshot.x,
			y: snapshot.y,
			glyph: snapshot.glyph,
			clickSeq: snapshot.clickSeq,
			moveMs: snapshot.moveDurationMs,
			raiseSeq: snapshot.raiseSeq,
			scrollDirection: snapshot.scrollDirection,
			executing: snapshot.executing,
			waiting: snapshot.phase === "waiting",
			elapsedMs: Math.max(0, this.options.now() - snapshot.since),
			zoom: this.options.zoomOf(tab),
			hidden,
			locale: texts.locale,
			intent: snapshot.intent,
			label: texts.label,
			labelId: texts.labelId,
			thinking: texts.thinking,
			thinkingElapsed: texts.thinkingElapsed,
			workingElapsed: texts.workingElapsed,
			intentElapsed: texts.intentElapsed,
		};
	}

	/**
	 * Send the tab's whole state to its page, after any push already queued.
	 *
	 * The short form is tried first and the program itself is sent only when the
	 * page says it has none (a new document, or one that was never painted): the
	 * program is tens of kilobytes and a push happens several times per action.
	 * That also makes navigation need no bookkeeping here — the page is the
	 * authority on whether it is installed.
	 */
	private push(
		tab: PresenceTab,
		options: { jump?: boolean } = {},
	): Promise<void> {
		const entry = this.entries.get(tab.tabId);
		if (!entry) return Promise.resolve();
		const rendering = this.options.rendering(tab);
		const wasRendering = entry.wasRendering;
		entry.wasRendering = rendering;
		// Nobody can see it. If the page still carries the overlay from when
		// somebody could (the tab was switched away from, or a recording ended by
		// itself), this is the push that takes it off; otherwise nothing is sent.
		if (!rendering && !wasRendering) return entry.chain;
		const snapshot = entry.model.snapshot();
		// Hidden for as long as ANY capture is in progress, not just in the push
		// that began it: a hold starting, a takeover or a new document during
		// the capture pushes too, and must not put the pointer back in the shot.
		const state = this.pageState(tab, snapshot, entry.hides > 0);
		entry.hiddenSent = state.hidden;
		if (options.jump) state.moveMs = 0;
		if (!rendering) {
			// Not a change to what the agent is doing - the model is untouched -
			// only to whether this page is showing it.
			state.active = false;
			state.leaving = false;
			state.moveMs = 0;
		}
		const data = JSON.stringify(state);
		const send = async (): Promise<void> => {
			try {
				let answer = (await this.options.run(
					tab,
					`(globalThis.__lopPresence ? globalThis.__lopPresence.apply(${data}) : "install")`,
				)) as PresencePageAnswer | "install";
				if (answer === "install") {
					if (!state.active) return;
					answer = (await this.options.run(
						tab,
						`(${this.options.program.source})(${this.options.program.config}).apply(${data})`,
					)) as PresencePageAnswer;
				}
				if (answer && typeof answer === "object") {
					entry.reduced = answer.reduced === true;
					entry.dead = answer.dead === true;
				}
			} catch {
				// A page mid-navigation, a document with no <html>, a renderer that is
				// gone: the overlay is absent until the next push. Never the action's
				// problem, and never logged with the state (it holds the intent).
			}
		};
		entry.chain = entry.chain.then(send, send);
		return entry.chain;
	}

	private arm(tabId: number): void {
		const entry = this.entries.get(tabId);
		if (!entry) return;
		entry.cancelTimer?.();
		entry.cancelTimer = null;
		const deadline = entry.model.nextDeadline();
		if (deadline === null) return;
		entry.cancelTimer = this.options.setTimer(
			() => {
				entry.cancelTimer = null;
				const tab = this.options.tab(tabId);
				if (!tab) {
					this.forget(tabId);
					return;
				}
				if (entry.model.tick(this.options.now())) void this.push(tab);
				this.settle(tab);
			},
			Math.max(0, deadline - this.options.now()),
		);
	}

	/** After any change: re-arm the timer and tell the chrome if the coarse
	 * state moved. Never per pointer move — the published value is two enums. */
	private settle(tab: PresenceTab): void {
		const entry = this.entries.get(tab.tabId);
		if (!entry) return;
		this.arm(tab.tabId);
		const published = `${entry.model.activity()}/${this.control(tab)}`;
		if (published === entry.published) return;
		entry.published = published;
		this.options.onChanged();
	}

	// ---- what the chrome reads -------------------------------------------------

	control(tab: PresenceTab): PresenceControl {
		return this.takenOver(tab) ? "user" : "agent";
	}

	/** `{activity, control}` for a tab an agent may drive, else null. */
	chromeState(
		tab: PresenceTab,
	): { activity: PresenceActivity; control: PresenceControl } | null {
		if (!agentDrivable(tab)) return null;
		const entry = this.entries.get(tab.tabId);
		return {
			activity: entry ? entry.model.activity() : "idle",
			control: this.control(tab),
		};
	}

	// ---- explicit takeover -----------------------------------------------------

	/**
	 * Whether a person holds this tab. A takeover pressed under one authority
	 * does not survive into another: the nonce is re-minted by a hand-over and
	 * by its revocation, so comparing it is the whole of "cleared on ownership
	 * change" and needs no hook in either path.
	 */
	takenOver(tab: PresenceTab): boolean {
		const entry = this.entries.get(tab.tabId);
		if (!entry || !this.options.arbiter.takenOver(tab.tabId)) return false;
		if (this.takeoverMatches(tab, entry)) return true;
		this.release(tab);
		return false;
	}

	private takeoverMatches(tab: PresenceTab, entry: Entry): boolean {
		return agentDrivable(tab) && entry.takeoverNonce === tab.nonce;
	}

	private hasCurrentTakeover(tab: PresenceTab): boolean {
		const entry = this.entries.get(tab.tabId);
		return (
			!!entry &&
			this.takeoverMatches(tab, entry) &&
			this.options.arbiter.takenOver(tab.tabId)
		);
	}

	/** Popup routing observes control; it must not release any pending holds. */
	personActedLast(tab: PresenceTab): boolean {
		return (
			this.hasCurrentTakeover(tab) ||
			this.options.arbiter.personActedLast(tab.tabId)
		);
	}

	private release(tab: PresenceTab): void {
		this.options.arbiter.resume(tab.tabId);
		const entry = this.entries.get(tab.tabId);
		if (!entry) return;
		entry.takeoverNonce = null;
		entry.model.setFrozen(false, this.options.now());
	}

	/** A person pressed Take over. False when the tab is not an agent's to
	 * pause. A command already past its dispatch finishes and returns its real
	 * result; one still gliding or holding is refused at once. */
	takeOver(tab: PresenceTab): boolean {
		if (!agentDrivable(tab)) return false;
		const entry = this.ensure(tab);
		if (!entry) return false;
		entry.takeoverNonce = tab.nonce;
		this.options.arbiter.takeOver(tab.tabId);
		entry.model.setFrozen(true, this.options.now());
		void this.push(tab);
		this.settle(tab);
		return true;
	}

	/** A person pressed Resume. Nothing is drawn until the agent next acts. */
	resume(tab: PresenceTab): boolean {
		if (!agentDrivable(tab)) return false;
		this.release(tab);
		this.settle(tab);
		return true;
	}

	// ---- the gate (host.dispatch, OUTSIDE the tab lane) ------------------------

	/**
	 * Admit one agent command, or refuse it. The host calls this ONLY for the
	 * tab's driving session.
	 *
	 * Called before the tab lane on purpose: a command that is waiting for a
	 * person holds nothing, so the person's own find-in-page (which takes the same
	 * lane) is never refused because an agent is queued behind their typing.
	 *
	 * Reads pass straight through — they are never held and never refused, under
	 * takeover included. What acts is decided by `actuates`, which reads the
	 * params: `open` navigates an existing tab only when it names one AND a URL.
	 */
	async admit(
		tab: PresenceTab,
		method: string,
		params: Record<string, unknown>,
	): Promise<void> {
		if (!agentDrivable(tab)) return;
		const arbiter = this.options.arbiter;
		// PREDICTED, not applied: this runs before the caller's ownership is
		// proven, so nothing here may record its turn or end a person's pause.
		// `authorized` does both, inside the lane, once the proof has passed.
		const lifting = arbiter.turnEndsTakeover(tab.tabId, turnMarkOf(params));
		if (this.takenOver(tab) && !lifting && refusedUnderTakeover(method, params))
			throw refusal("user_takeover", tab.tabId);
		if (!actuates(method, params)) return;
		const budget = arbiter.newBudget();
		this.budgets.set(params, budget);
		await this.hold(tab, budget, lifting);
	}

	/**
	 * The command's ownership has been proven: record its turn, and end the
	 * takeover if a person has written to the agent since they pressed it (the
	 * rule is `HumanArbiter.lifts`).
	 *
	 * `driving` is whether the caller is the session this tab is driven by
	 * (`registry.mayDrive`). ONLY THAT SESSION'S TURN COUNTS. Passing the
	 * ownership gate proves less than it sounds like: a caller without an owner
	 * proof falls through it on the handle alone, so "authorized" would let any
	 * holder of the handle end a person's pause by naming a turn and a time
	 * (agent review round 1, M1). Any other caller is told the state, changes
	 * none of it, and is refused like a command that carried no turn.
	 *
	 * Refuses again afterwards, because the prediction `admit` made can be stale
	 * by now (the person pressed Take over while the command waited for the
	 * lane), and an acting command must never run on a tab they hold.
	 */
	authorized(
		tab: PresenceTab,
		method: string,
		params: Record<string, unknown>,
		driving: boolean,
	): void {
		if (!agentDrivable(tab)) return;
		const before = this.takenOver(tab);
		const taken = this.options.arbiter.observeTurn(
			tab.tabId,
			driving ? turnMarkOf(params) : null,
		);
		if (before && !taken) {
			// The person spoke to the agent again: the pause ends by itself, and
			// the control in the address row says so (the only notice they get).
			this.release(tab);
			this.settle(tab);
		}
		if (taken && refusedUnderTakeover(method, params))
			throw refusal("user_takeover", tab.tabId);
		// Snapshot the authorized command's generation. The registry mutates this
		// same record in place on hand-over; keeping the object alone is not proof
		// that the driver who sent this command still holds the tab. Track both
		// driving callers (arbiter attribution + `isActuating`) and proof-less
		// authorized callers (`isActuating` + `onActuation`, without altering
		// `personActedLast`).
		if (tab.nonce && actuates(method, params)) {
			this.actuations.set(params, {
				tab,
				generation: tab.nonce,
				attribute: driving && this.budgets.has(params),
			});
		}
	}

	/** Whether an agent actuation dispatch is currently in flight on `tabId`. */
	isActuating(tabId: number): boolean {
		return (
			this.options.arbiter.isActuating(tabId) ||
			(this.prooflessActuations.get(tabId) ?? 0) > 0
		);
	}

	/** Spend the remaining quiet budget after the glide. A check may finish
	 * after a transfer, or be followed by read-only validation, so it cannot
	 * mark a dispatch. Only the action's actual send edge can do that. */
	async recheck(
		tab: PresenceTab,
		params: Record<string, unknown>,
	): Promise<void> {
		if (!agentDrivable(tab)) return;
		const admitted = this.budgets.get(params);
		await this.hold(tab, admitted ?? this.options.arbiter.newBudget());
	}

	/** Attribution and actuation signaling, not another permission/hold gate.
	 * Scope the residual race between actual dispatch and event routing to the
	 * authorized driver, and always notify `onActuation` while the tab is
	 * current and not taken over (including proof-less callers). */
	markActuation(tab: PresenceTab, params: Record<string, unknown>): void {
		if (this.options.tab(tab.tabId) !== tab || this.hasCurrentTakeover(tab))
			return;
		const action = this.actuations.get(params);
		if (!action) {
			this.options.onActuation?.(tab.tabId);
			return;
		}
		if (action.tab !== tab || action.generation !== tab.nonce) return;
		this.options.onActuation?.(tab.tabId);
		if (action.end) return;
		if (action.attribute) {
			action.end = this.options.arbiter.beginActuation(tab.tabId);
		} else {
			const tabId = tab.tabId;
			this.prooflessActuations.set(
				tabId,
				(this.prooflessActuations.get(tabId) ?? 0) + 1,
			);
			let ended = false;
			action.end = () => {
				if (ended) return;
				ended = true;
				const next = (this.prooflessActuations.get(tabId) ?? 1) - 1;
				if (next > 0) this.prooflessActuations.set(tabId, next);
				else this.prooflessActuations.delete(tabId);
			};
		}
	}

	finishActuation(params: Record<string, unknown>): void {
		const action = this.actuations.get(params);
		this.actuations.delete(params);
		action?.end?.();
	}

	private async hold(
		tab: PresenceTab,
		budget: HoldBudget,
		lifting = false,
	): Promise<void> {
		const entry = this.ensure(tab);
		// The tab closed while this command was on its way here: there is no
		// person to wait for. The command fails on the missing tab by itself.
		if (!entry) return;
		let showed = false;
		try {
			const heldMs = await this.options.arbiter.untilQuiet(
				tab.tabId,
				budget,
				() => {
					showed = true;
					entry.model.hold(true, this.options.now());
					void this.push(tab);
					this.settle(tab);
				},
				lifting,
			);
			if (heldMs > 0) this.logHold(tab.tabId, heldMs, "released");
		} catch (error) {
			if (error instanceof HoldRefused)
				this.logHold(tab.tabId, -1, error.reason);
			rethrow(error, tab.tabId);
		} finally {
			if (showed) {
				entry.model.hold(false, this.options.now());
				void this.push(tab);
				this.settle(tab);
			}
		}
	}

	/** Durations only. The cap these are compared against is derived rather than
	 * measured (`HUMAN_HOLD_MAX_MS`), so the distribution is put in the log. */
	private logHold(tabId: number, heldMs: number, outcome: string): void {
		const stats = this.options.arbiter.holdStats();
		this.options.debug(
			`[browser] presence hold tab=${tabId} outcome=${outcome}${heldMs >= 0 ? ` held_ms=${Math.round(heldMs)}` : ""} n=${stats.count} median_ms=${stats.medianMs} max_ms=${stats.maxMs}`,
		);
	}

	/** What a person did since the agent was last told; resets the counters. */
	drain(tab: PresenceTab): HumanActivity | null {
		return this.options.arbiter.drain(tab.tabId);
	}

	// ---- one command's presentation (performOnAuthorizedDocument) --------------

	begin(
		tab: PresenceTab,
		method: string,
		params: Record<string, unknown>,
	): boolean {
		if (!agentDrivable(tab) || this.takenOver(tab)) return false;
		const entry = this.ensure(tab);
		if (!entry) return false;
		const began = entry.model.begin(
			method,
			sanitizeIntent(params.intent),
			params,
			this.options.now(),
			// Only a command that acts re-raises the node; see `raiseSeq`.
			actuates(method, params),
		);
		if (!began) return false;
		this.options.arbiter.commandStarted(tab.tabId);
		void this.push(tab, { jump: true });
		this.settle(tab);
		return true;
	}

	end(tab: PresenceTab): void {
		if (!this.options.tab(tab.tabId)) {
			// The command closed its own tab; there is nothing left to present.
			this.forget(tab.tabId);
			return;
		}
		const entry = this.entries.get(tab.tabId);
		if (!entry) return;
		this.options.arbiter.commandEnded(tab.tabId);
		entry.model.end(this.options.now());
		void this.push(tab);
		this.settle(tab);
	}

	/**
	 * Glide to a point and wait for the glide — only when someone can see it.
	 *
	 * The wait is the one latency this feature adds to an action, so it is paid
	 * only while the overlay is rendered and motion is allowed, it never exceeds
	 * `MOVE_AWAIT_MAX_MS`, and a person taking over ends it at once.
	 */
	async moveTo(tab: PresenceTab, point: PresencePoint): Promise<void> {
		const entry = this.entries.get(tab.tabId);
		if (!entry) return;
		const ms = entry.model.moveTo(point.x, point.y);
		const rendering = this.options.rendering(tab);
		void this.push(tab);
		if (!rendering || entry.reduced || entry.dead || ms <= 0) return;
		try {
			await this.options.arbiter.pause(
				tab.tabId,
				Math.min(ms, MOVE_AWAIT_MAX_MS),
			);
		} catch (error) {
			rethrow(error, tab.tabId);
		}
	}

	/** The pointer is where the action happens: take the action's glyph. */
	arrive(tab: PresenceTab): void {
		this.entries.get(tab.tabId)?.model.arrive();
		void this.push(tab);
	}

	/** One click is about to be dispatched. Not awaited: the ring starts with
	 * the dispatch and never delays it. */
	burst(tab: PresenceTab): void {
		this.entries.get(tab.tabId)?.model.burst();
		void this.push(tab);
	}

	/**
	 * Run a capture with the overlay out of the picture.
	 *
	 * An agent's `screenshot` must show the page, not the agent's own pointer.
	 * The hide is awaited — the page answers once it has painted — and undone in
	 * `finally`. A recording does NOT go through here: showing the pointer is
	 * what a recording of an agent's work is for.
	 *
	 * THE HIDE IS A LATCH, NOT A PUSH (agent review round 1, m4). `hides` counts
	 * the captures in progress and every push reads it, so a push caused by
	 * anything else while the capture runs (a hold starting, a Take over, a new
	 * document re-installing the overlay) still says `hidden`. As one flag in
	 * one push, any of those un-hid the pointer in the middle of the shot.
	 * Counted rather than boolean so two overlapping captures cannot have the
	 * first one's `finally` un-hide the second's.
	 */
	async withHidden<T>(tab: PresenceTab, fn: () => Promise<T>): Promise<T> {
		const entry = this.entries.get(tab.tabId);
		if (!entry) return fn();
		entry.hides += 1;
		try {
			// Nothing on the page and nobody rendering it: no push, so a capture
			// of a tab with no pointer costs exactly what it always did. (An
			// unwatched tab that still carries a stale overlay does get the push
			// that removes it.) The latch above is set either way, for whatever
			// may start showing while `fn` runs.
			if (
				entry.model.snapshot().active ||
				(!this.options.rendering(tab) && entry.wasRendering)
			)
				await this.push(tab, { jump: true });
			return await fn();
		} finally {
			entry.hides -= 1;
			// Shown again only if a push actually hid it, and only by the last
			// capture to finish.
			if (entry.hides === 0 && entry.hiddenSent)
				void this.push(tab, { jump: true });
		}
	}

	// ---- lifecycle -------------------------------------------------------------

	/** The layout changed (a tab was activated, the chrome hid, a recording
	 * started): a tab that just became rendered gets its state, in place. */
	renderingChanged(): void {
		for (const [tabId, entry] of this.entries) {
			const tab = this.options.tab(tabId);
			if (!tab) continue;
			const rendering = this.options.rendering(tab);
			if (rendering && !entry.wasRendering) void this.push(tab, { jump: true });
			if (!rendering && entry.wasRendering) {
				// It left the screen with the overlay on it. `push` takes the overlay
				// off: a tab nobody is watching must not carry a stale pointer into
				// the agent's next screenshot, and its liveness loop has nobody to be
				// alive for.
				this.options.arbiter.pointerLost(tabId);
				void this.push(tab);
			}
		}
	}

	/** The tab's document changed. The new one has no overlay; if the pointer is
	 * still showing, put it back where it was once the document exists. */
	documentChanged(tabId: number): void {
		const entry = this.entries.get(tabId);
		const tab = this.options.tab(tabId);
		if (!entry || !tab || !entry.model.snapshot().active) return;
		void this.push(tab, { jump: true });
	}

	/** Whether this tab's overlay is being rendered for someone right now. The
	 * geometry reads are skipped when it is not: a pointer nobody can see needs
	 * no point, and an unwatched action then sends exactly the CDP commands it
	 * always sent. */
	rendering(tab: PresenceTab): boolean {
		return agentDrivable(tab) && this.options.rendering(tab);
	}

	/** Test seam: whether a tab has a record here, and its capture latch. Null
	 * for a tab this controller holds nothing for. */
	inspect(tabId: number): { hides: number; active: boolean } | null {
		const entry = this.entries.get(tabId);
		return entry
			? { hides: entry.hides, active: entry.model.snapshot().active }
			: null;
	}

	/** The tab is gone. */
	forget(tabId: number): void {
		const entry = this.entries.get(tabId);
		entry?.cancelTimer?.();
		this.entries.delete(tabId);
		this.prooflessActuations.delete(tabId);
		this.options.arbiter.forget(tabId);
	}
}
