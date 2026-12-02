/**
 * The protection window an agent's click or key press opens on a tab.
 *
 * WHY THIS EXISTS. `click` and `press` used to hold the tab for a fixed 1200 ms
 * after their dispatch, and two protections were armed for exactly that long
 * because they lived inside the command: the per-hop origin gate
 * (`actions/gate.ts`), which refuses an unapproved main-frame document BEFORE it
 * is fetched, and the one-write clipboard arm (`clipboard-shim.ts`). The answer
 * now returns as soon as the page has settled (`action-settle.ts`), but how long
 * a page gets to act on an agent's click under those protections is a security
 * window, and returning sooner is not a reason to shorten it.
 *
 * THE WINDOW BELONGS TO THE TAB AND TO TIME, NOT TO A COMMAND. Every acting
 * dispatch sets an absolute deadline on its tab:
 *
 *     armedUntil = max(armedUntil, dispatchedAt + 1200 ms)
 *
 * and whatever was armed stays armed until that deadline, WHATEVER commands
 * arrive in between: a read, a scroll, a hover, a refused command, another
 * click (which can only move the deadline later). The first version of this
 * tied the window to the next command instead ("the next acting command takes
 * the tab over"), and review round 1 measured what that cost on the built app:
 * a `scroll` right after a click released the gate, and the page's timer hop to
 * an unapproved origin was fetched 63 times out of 63 (B1); two clicks back to
 * back left 8-12 ms with no gate at all between one teardown and the next arm,
 * and 21 of 100 hops timed into it were fetched (M1). A deadline has neither
 * failure: nothing a session sends can end it early, and a command that wants
 * the gate joins the one that is already armed (`gate.ts`).
 *
 * WHAT ENDS IT, and nothing else does:
 *
 *   the deadline   exactly, even with a command in flight: a slow read that
 *                  straddles it must not keep a person's own navigation gated
 *                  past the 1200 ms `main` gave (review round 1, m2);
 *   the tab going  closed, so there is no page left to protect;
 *   Take over      the person claimed the tab, and in a tab they claimed their
 *                  own navigation is not an agent's to gate (m3).
 *
 * 1200 ms is `SETTLE_CAP_MS`, the fixed wait this replaced: not a new number.
 *
 * The clock is handed in so every ordering is a unit test
 * (`scripts/browser-action-settle.test.mjs`).
 */
export interface ArmedWindowsOptions {
	now(): number;
	/** Returns the cancel. */
	setTimer(fn: () => void, ms: number): () => void;
	/** A release that threw. Never model-facing. */
	log?(message: string): void;
}

type Release = () => void | Promise<void>;

interface Window {
	until: number;
	cancelTimer: (() => void) | null;
	/** What to disarm when the window ends, by who armed it: registering under
	 * the same key again replaces, so one tab has one gate release however many
	 * commands joined that gate. */
	releases: Map<string, Release>;
	waiters: Array<() => void>;
}

export class ArmedWindows {
	private readonly options: ArmedWindowsOptions;
	private readonly windows = new Map<number, Window>();

	/** Without options the real clock is used. The default is built HERE, in the
	 * constructor, so the registry can hold `new ArmedWindows()` as a plain field:
	 * the bytecode build refuses an arrow anywhere inside a class-property
	 * initialiser, a callback handed to a constructor included. */
	constructor(options?: ArmedWindowsOptions) {
		this.options = options ?? {
			now: () => performance.now(),
			setTimer: (fn, ms) => {
				const timer = setTimeout(fn, ms);
				return () => clearTimeout(timer);
			},
		};
	}

	/** An acting dispatch just happened on this tab: its window runs `ms` from
	 * now. Only ever moves the deadline LATER. */
	extend(tabId: number, ms: number): void {
		if (!(ms > 0)) return;
		const until = this.options.now() + ms;
		let window = this.windows.get(tabId);
		if (!window) {
			window = {
				until: 0,
				cancelTimer: null,
				releases: new Map(),
				waiters: [],
			};
			this.windows.set(tabId, window);
		}
		if (until <= window.until) return;
		window.until = until;
		this.schedule(tabId, window);
	}

	/** How much of this tab's window is left, in ms; 0 when none is open. */
	leftMs(tabId: number): number {
		const window = this.windows.get(tabId);
		if (!window) return 0;
		return Math.max(0, window.until - this.options.now());
	}

	/** Whether a window is open on this tab right now. Read against the clock,
	 * not against the timer: a deadline is exact even when its timer is late. */
	open(tabId: number): boolean {
		return this.leftMs(tabId) > 0;
	}

	/**
	 * Run `release` when this tab's window ends. Returns false, registering
	 * nothing, when no window is open: the caller then releases by itself, now.
	 */
	onEnd(tabId: number, key: string, release: Release): boolean {
		const window = this.windows.get(tabId);
		if (!window || !this.open(tabId)) return false;
		window.releases.set(key, release);
		return true;
	}

	/** Resolves once no window is open on this tab (at once when none is). For
	 * the verbs whose own navigation must not be decided by a previous click's
	 * gate: they start where they started on `main`, after the window. */
	ended(tabId: number): Promise<void> {
		const window = this.windows.get(tabId);
		if (!window || !this.open(tabId)) return Promise.resolve();
		return new Promise((resolve) => {
			window.waiters.push(resolve);
		});
	}

	/** The tab closed, or a person took it over: the window ends now. Resolves
	 * once everything it armed has been released. */
	end(tabId: number): Promise<void> {
		return this.finish(tabId);
	}

	private schedule(tabId: number, window: Window): void {
		window.cancelTimer?.();
		const wait = Math.max(0, window.until - this.options.now());
		window.cancelTimer = this.options.setTimer(() => {
			window.cancelTimer = null;
			// A timer can fire a fraction of a millisecond early by this clock.
			// The deadline is the fact; wait the rest of it out.
			if (this.windows.get(tabId) === window && this.open(tabId)) {
				this.schedule(tabId, window);
				return;
			}
			void this.finish(tabId);
		}, wait);
	}

	private async finish(tabId: number): Promise<void> {
		const window = this.windows.get(tabId);
		if (!window) return;
		this.windows.delete(tabId);
		window.cancelTimer?.();
		window.cancelTimer = null;
		await Promise.all(
			[...window.releases.values()].map(async (release) => {
				try {
					await release();
				} catch (error) {
					// A release is cleanup: it must not fail whoever ended the window.
					this.options.log?.(
						`[browser] releasing what an action left armed on tab ${tabId} failed: ${String(error)}`,
					);
				}
			}),
		);
		for (const resolve of window.waiters) resolve();
	}
}
