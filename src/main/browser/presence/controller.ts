import type {
	PresencePageAnswer,
	PresencePageState,
} from "../actions/page-programs/presence";
import { BrowserHostError } from "../errors";
import {
	ACTUATING_METHODS,
	type HoldBudget,
	type HoldRefusal,
	HoldRefused,
	type HumanActivity,
	type HumanArbiter,
	TAKEOVER_REFUSED_METHODS,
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

export class PresenceController {
	private readonly entries = new Map<number, Entry>();
	/** One command's hold allowance, keyed by its `params` object so the
	 * pre-lane check and the pre-dispatch check spend the same budget. Keyed by
	 * identity rather than by tab because a second command's pre-lane check can
	 * be waiting while the first is still in the lane. */
	private readonly budgets = new WeakMap<object, HoldBudget>();

	constructor(private readonly options: PresenceControllerOptions) {}

	get arbiter(): HumanArbiter {
		return this.options.arbiter;
	}

	private entry(tabId: number): Entry {
		let entry = this.entries.get(tabId);
		if (!entry) {
			entry = {
				model: new TabPresence(this.options.now()),
				takeoverNonce: null,
				cancelTimer: null,
				chain: Promise.resolve(),
				reduced: false,
				dead: false,
				wasRendering: false,
				published: "",
			};
			this.entries.set(tabId, entry);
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
		options: { jump?: boolean; hidden?: boolean } = {},
	): Promise<void> {
		const entry = this.entry(tab.tabId);
		const rendering = this.options.rendering(tab);
		const wasRendering = entry.wasRendering;
		entry.wasRendering = rendering;
		// Nobody can see it. If the page still carries the overlay from when
		// somebody could (the tab was switched away from, or a recording ended by
		// itself), this is the push that takes it off; otherwise nothing is sent.
		if (!rendering && !wasRendering) return entry.chain;
		const snapshot = entry.model.snapshot();
		const state = this.pageState(tab, snapshot, options.hidden === true);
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
		this.arm(tab.tabId);
		const entry = this.entry(tab.tabId);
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
		if (agentDrivable(tab) && entry.takeoverNonce === tab.nonce) return true;
		this.release(tab);
		return false;
	}

	private release(tab: PresenceTab): void {
		const entry = this.entry(tab.tabId);
		this.options.arbiter.resume(tab.tabId);
		entry.takeoverNonce = null;
		entry.model.setFrozen(false, this.options.now());
	}

	/** A person pressed Take over. False when the tab is not an agent's to
	 * pause. A command already past its dispatch finishes and returns its real
	 * result; one still gliding or holding is refused at once. */
	takeOver(tab: PresenceTab): boolean {
		if (!agentDrivable(tab)) return false;
		const entry = this.entry(tab.tabId);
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
	 * Admit one agent command, or refuse it.
	 *
	 * Called before the tab lane on purpose: a command that is waiting for a
	 * person holds nothing, so the person's own find-in-page (which takes the same
	 * lane) is never refused because an agent is queued behind their typing.
	 *
	 * Reads pass straight through — they are never held and never refused, under
	 * takeover included. Returns whether the tab is under takeover, which is what
	 * a read's result reports as `control: "user"`.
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
		const lifting = arbiter.turnEndsTakeover(tab.tabId, params.turn);
		if (this.takenOver(tab) && !lifting && TAKEOVER_REFUSED_METHODS.has(method))
			throw refusal("user_takeover", tab.tabId);
		if (!ACTUATING_METHODS.has(method)) return;
		const budget = arbiter.newBudget();
		this.budgets.set(params, budget);
		await this.hold(tab, budget, lifting);
	}

	/**
	 * The command's ownership has been proven: record its turn, and end the
	 * takeover if that turn is a new person-authored one.
	 *
	 * Refuses again afterwards, because the prediction `admit` made can be stale
	 * by now (the person pressed Take over while the command waited for the
	 * lane), and an acting command must never run on a tab they hold.
	 */
	authorized(
		tab: PresenceTab,
		method: string,
		params: Record<string, unknown>,
	): void {
		if (!agentDrivable(tab)) return;
		const before = this.takenOver(tab);
		const taken = this.options.arbiter.observeTurn(tab.tabId, params.turn);
		if (before && !taken) {
			// The person spoke to the agent again: the pause ends by itself, and
			// the control in the address row says so (the only notice they get).
			this.release(tab);
			this.settle(tab);
		}
		if (taken && TAKEOVER_REFUSED_METHODS.has(method))
			throw refusal("user_takeover", tab.tabId);
	}

	/** The second check, immediately before an action's dispatch (after its
	 * glide). Spends what is left of the command's budget. */
	async recheck(
		tab: PresenceTab,
		params: Record<string, unknown>,
	): Promise<void> {
		if (!agentDrivable(tab)) return;
		const budget = this.budgets.get(params) ?? this.options.arbiter.newBudget();
		await this.hold(tab, budget);
	}

	private async hold(
		tab: PresenceTab,
		budget: HoldBudget,
		lifting = false,
	): Promise<void> {
		const entry = this.entry(tab.tabId);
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
		const entry = this.entry(tab.tabId);
		const began = entry.model.begin(
			method,
			sanitizeIntent(params.intent),
			params,
			this.options.now(),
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
		const entry = this.entry(tab.tabId);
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
		const entry = this.entry(tab.tabId);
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
		this.entry(tab.tabId).model.arrive();
		void this.push(tab);
	}

	/** One click is about to be dispatched. Not awaited: the ring starts with
	 * the dispatch and never delays it. */
	burst(tab: PresenceTab): void {
		this.entry(tab.tabId).model.burst();
		void this.push(tab);
	}

	/**
	 * Run a capture with the overlay out of the picture.
	 *
	 * An agent's `screenshot` must show the page, not the agent's own pointer.
	 * The hide is awaited — the page answers once it has painted — and undone in
	 * `finally`. A recording does NOT go through here: showing the pointer is
	 * what a recording of an agent's work is for.
	 */
	async withHidden<T>(tab: PresenceTab, fn: () => Promise<T>): Promise<T> {
		const entry = this.entries.get(tab.tabId);
		if (!entry) return fn();
		if (!this.options.rendering(tab)) {
			// Unwatched: there should be nothing to hide. If a stale overlay is
			// still in the page, this push removes it before the capture.
			if (entry.wasRendering) await this.push(tab);
			return fn();
		}
		if (!entry.model.snapshot().active) return fn();
		await this.push(tab, { hidden: true, jump: true });
		try {
			return await fn();
		} finally {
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

	/** The tab is gone. */
	forget(tabId: number): void {
		const entry = this.entries.get(tabId);
		entry?.cancelTimer?.();
		this.entries.delete(tabId);
		this.options.arbiter.forget(tabId);
	}
}
