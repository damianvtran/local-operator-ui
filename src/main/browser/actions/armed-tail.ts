/**
 * What an action leaves armed after it has answered.
 *
 * WHY THIS EXISTS. `click` and `press` used to hold the tab for a fixed 1200 ms
 * after their dispatch, and two protections were armed for exactly that long
 * because they lived inside the command: the per-hop origin gate
 * (`actions/gate.ts`), which refuses an unapproved main-frame document BEFORE it
 * is fetched, and the one-write clipboard arm (`clipboard-shim.ts`). The answer
 * now returns as soon as the page has settled (`action-settle.ts`), but how long
 * a page gets to act on an agent's click under those protections is a security
 * window, and returning sooner is not a reason to shorten it. So the two are
 * decoupled: the command answers early, and what it armed stays armed here until
 *
 *   - its deadline — 1200 ms after the dispatch, the window `main` always gave
 *     (`SETTLE_CAP_MS`; not a new number), or
 *   - the next command that ACTS on that tab takes it over (`takeOver`, called
 *     from the registry's lane and from the gate's own entry), which releases
 *     everything FIRST and waits for it, so a gate is never armed twice,
 *
 * whichever comes first. A command that only READS the page (`snapshot`, `read`,
 * `screenshot`, ...) is not a take-over: the usual next step after a click is a
 * snapshot, and if that ended the window a fast session would shorten it on
 * every action. It runs with the tail still armed (`enter`), and a deadline that
 * falls inside it is honoured when it leaves (`leave`), so a teardown never
 * lands in the middle of a command either way. A page that navigates on a bare timer 300, 600 or
 * 1000 ms after a click is therefore still decided pre-fetch, exactly as before,
 * even though the click that caused it has already answered `navigated: false`.
 *
 * `linger` is how an action says how much of the window is left; the gate, which
 * wraps the action and cannot see its dispatch, reads it in its own `finally`.
 *
 * The clock is handed in so every ordering is a unit test
 * (`scripts/browser-action-settle.test.mjs`).
 */
export interface ArmedTailsOptions {
	now(): number;
	/** Returns the cancel. */
	setTimer(fn: () => void, ms: number): () => void;
	/** A release that threw. Never model-facing. */
	log?(message: string): void;
}

type Release = () => void | Promise<void>;

interface Tail {
	release: Release;
	cancelTimer: () => void;
	/** Its deadline passed while a reading command held the tab. */
	expired: boolean;
}

export class ArmedTails {
	private readonly held = new Map<number, Set<Tail>>();
	/** Releases in progress, so a take-over can wait for one a timer started. */
	private readonly releasing = new Map<number, Set<Promise<void>>>();
	private readonly lingers = new Map<number, number>();
	/** Tabs a reading command is on right now (`enter`/`leave`). */
	private readonly reading = new Set<number>();

	private readonly options: ArmedTailsOptions;

	/** Without options the real clock is used. The default is built HERE, in the
	 * constructor, so the registry can hold `new ArmedTails()` as a plain field:
	 * the bytecode build refuses an arrow anywhere inside a class-property
	 * initialiser, a callback handed to a constructor included. */
	constructor(options?: ArmedTailsOptions) {
		this.options = options ?? {
			now: () => performance.now(),
			setTimer: (fn, ms) => {
				const timer = setTimeout(fn, ms);
				return () => clearTimeout(timer);
			},
		};
	}

	/** The action on this tab wants what is armed around it to stay armed for
	 * `ms` more. One-shot: cleared by the next take-over, so a later command that
	 * never dispatched anything cannot inherit it. */
	linger(tabId: number, ms: number): void {
		if (ms > 0) this.lingers.set(tabId, this.options.now() + ms);
		else this.lingers.delete(tabId);
	}

	/** How much of that is left, in ms; 0 when nothing asked. */
	lingerMs(tabId: number): number {
		const until = this.lingers.get(tabId);
		if (until === undefined) return 0;
		return Math.max(0, until - this.options.now());
	}

	/** Keep `release` pending for `ms`, or until the tab is taken over. With no
	 * time left it runs now, and the caller may await it. */
	keep(tabId: number, ms: number, release: Release): Promise<void> {
		if (!(ms > 0)) return this.run(tabId, release);
		const tail: Tail = {
			release,
			expired: false,
			cancelTimer: this.options.setTimer(() => {
				// Not in the middle of a command: `leave` releases it.
				if (this.reading.has(tabId)) {
					tail.expired = true;
					return;
				}
				this.held.get(tabId)?.delete(tail);
				void this.run(tabId, release);
			}, ms),
		};
		let tails = this.held.get(tabId);
		if (!tails) {
			tails = new Set();
			this.held.set(tabId, tails);
		}
		tails.add(tail);
		return Promise.resolve();
	}

	/** Whether anything is still armed for this tab. */
	armed(tabId: number): boolean {
		return (this.held.get(tabId)?.size ?? 0) > 0;
	}

	/** A command that only reads the page starts on this tab: what is armed stays
	 * armed, and no deadline releases it until `leave`. */
	enter(tabId: number): void {
		this.reading.add(tabId);
	}

	/** Any command on this tab ended: release what expired while it ran, and
	 * resolve once that has finished. A no-op for a tab nothing entered. */
	async leave(tabId: number): Promise<void> {
		if (!this.reading.delete(tabId)) return;
		const tails = this.held.get(tabId);
		if (!tails) return;
		const due = [...tails].filter((tail) => tail.expired);
		for (const tail of due) tails.delete(tail);
		if (tails.size === 0) this.held.delete(tabId);
		await Promise.all(due.map((tail) => this.run(tabId, tail.release)));
	}

	/** The next acting command (or the tab's closing) takes the tab: release everything
	 * now, and resolve only once every release — including one a deadline already
	 * started — has finished. */
	async takeOver(tabId: number): Promise<void> {
		this.lingers.delete(tabId);
		const tails = this.held.get(tabId);
		if (tails) {
			this.held.delete(tabId);
			for (const tail of tails) {
				tail.cancelTimer();
				void this.run(tabId, tail.release);
			}
		}
		const running = this.releasing.get(tabId);
		if (running?.size) await Promise.all([...running]);
	}

	private run(tabId: number, release: Release): Promise<void> {
		const done = (async () => {
			try {
				await release();
			} catch (error) {
				// A release is cleanup: it must not fail the command that happens to
				// be the one taking the tab over.
				this.options.log?.(
					`[browser] releasing what an action left armed on tab ${tabId} failed: ${String(error)}`,
				);
			}
		})();
		let running = this.releasing.get(tabId);
		if (!running) {
			running = new Set();
			this.releasing.set(tabId, running);
		}
		const set = running;
		set.add(done);
		void done.then(() => {
			set.delete(done);
			if (set.size === 0 && this.releasing.get(tabId) === set)
				this.releasing.delete(tabId);
		});
		return done;
	}
}
