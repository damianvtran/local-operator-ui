import { ISOLATED_WORLD_ID } from "./page";
import { SETTLE_QUIET_PAGE_SOURCE } from "./page-programs.gen";

/**
 * How long `click` and `press` wait, after their dispatch, before they answer.
 *
 * WHAT THIS REPLACED. Both verbs slept a fixed 1200 ms so that a navigation the
 * page started late was still attributed to the action (`navigated`), still
 * decided by the per-hop origin gate that is armed around the command
 * (`actions/gate.ts`), and still described by the url/title in the answer. Every
 * click paid it, including one on a page that did nothing at all. The wait is now
 * ended by evidence that the page has reacted and gone still, and 1200 ms is only
 * the ceiling.
 *
 * WHAT IS WATCHED, each by a signal the host already has or gets for free:
 *
 *   navigation  `did-start-navigation` on the MAIN frame. A cross-document one
 *               ends the wait at once (the caller then waits for the load, as
 *               before). A same-document one (`pushState`, a hash change) is
 *               recorded and the wait carries on, so the route's own render is
 *               covered by the quiet rule below.
 *   requests    XHR / fetch / script requests the tab STARTED after the dispatch
 *               (`session.webRequest`, observation only). While one is in flight
 *               the wait stays open: "click, fetch, then redirect or re-render"
 *               is how most of the web navigates late, and the request is the
 *               one cheap fact that predicts it.
 *   DOM quiet   `settle-quiet.ts`, one awaited call in the isolated world.
 *
 * The wait ends as `quiet` when no request is in flight and the DOM has been
 * still for `quietMs` since the later of the dispatch, the last mutation and the
 * last request ending.
 *
 * THE MEASUREMENT BEHIND THE NUMBERS (2026-12-01, built app, headless, scratch
 * profile, `scripts/browser-settle-proof.mjs` with a temporary event trace in the
 * 1200 ms window; 413 actions: 376 on loopback fixtures, 37 on public sites —
 * en.wikipedia.org 11+2 no-navigation, news.ycombinator.com 12,
 * developer.mozilla.org 6, react.dev 8). Times are from the dispatch RETURNING.
 *
 *   navigation start, immediate navigations (link, form submit, `location=`,
 *     `setTimeout(0)`, sync `pushState`)
 *       click fixtures  n=35  median 1   p95 2   max 2 ms
 *       press fixtures  n=27  median 2   p95 7   max 7 ms
 *       public sites    n=27  median 1   p95 2   max 2 ms
 *   request start (the click's own fetch/XHR/script)
 *       fixtures        n=162 median 0   p95 1   max 3 ms
 *   request end -> navigation start      n=98  median 2  p95 2  max 4 ms
 *   request end -> first DOM mutation    n=82  median 0  p95 1  max 2 ms
 *     (react.dev, 3 samples with a request in the window: 46-54 ms)
 *   gap between consecutive mutations after a click, public sites
 *       n=143 gaps over 12 actions  median 3  p95 258  max 609 ms;
 *       113 of 143 are <= 60 ms, 121 are <= 120 ms
 *
 * WHAT THE NUMBERS DO NOT COVER, said plainly: ATTRIBUTION of a bare-timer
 * navigation. A page that navigates on a timer alone
 * (`setTimeout(() => location = ..., 600)`) gives no signal until the timer
 * fires: nothing is in flight and the DOM is still. Fixtures at 300, 600 and
 * 1000 ms confirm it (navigation start at 302-304, 602-603, 1002-1004 ms with no
 * earlier event). Those are no longer attributed to the action: the answer says
 * `navigated: false` with the page the action left on, and the navigation
 * commits after the command returned. The boundary moved from 1200 ms to
 * `quietMs` after the page's last observable activity.
 *
 * WHAT DID NOT MOVE: PROTECTION. Only the answer is early. The per-hop origin
 * gate stays armed on the tab until 1200 ms after the dispatch, whatever
 * commands arrive in between (`armed-window.ts`), and the clipboard arm
 * expires at the same instant, so that late navigation is still decided before
 * it is fetched, exactly as when the command was still holding the tab. And a
 * navigation that does commit is never handed over silently: every ref minted
 * before it is refused by the document epoch (`registry.bumpEpoch` on
 * `did-navigate`), the next command's entry authorization judges the new
 * document (`authorizedPerform`), and its page line carries the new URL.
 *
 * Likewise the second, late burst of mutations a heavy SPA route makes (the
 * 258-609 ms gaps above) is not waited for; a read taken after the answer sees
 * whatever the page shows by then, as it always did past 1200 ms.
 */

/**
 * The floor: the wait never ends as `quiet` sooner than this after the dispatch.
 * It bounds how long an immediate navigation or the action's own request takes
 * to become visible to the host: max 7 ms over n=89 navigations and max 3 ms
 * over n=162 request starts (table above). 50 ms is 7x the observed max.
 */
export const NAV_START_GRACE_MS = 50;

/**
 * How long the DOM must be still. It bounds two things: the page's reaction to a
 * response (request end -> navigation or first mutation: max 4 ms over n=180 on
 * fixtures, 54 ms on the public samples) and the gaps inside one burst of
 * rendering (median 3 ms; 113 of 143 public-site gaps <= 60 ms). 120 ms is 2x
 * the largest reaction observed. It does NOT bound a page's second, late burst
 * (p95 258 ms, max 609 ms): no value under the cap would, and waiting for it is
 * what the old fixed sleep cost on every click.
 */
export const QUIET_MS = 120;

/**
 * The ceiling, and the old fixed wait: with no usable signal (a page that never
 * goes quiet, a request that never ends, a view the probe cannot run in) the
 * action answers exactly when it did before this existed. Not a new number.
 */
export const SETTLE_CAP_MS = 1200;

export interface ActionSettleTiming {
	navGraceMs: number;
	quietMs: number;
	capMs: number;
}

export const ACTION_SETTLE_TIMING: ActionSettleTiming = {
	navGraceMs: NAV_START_GRACE_MS,
	quietMs: QUIET_MS,
	capMs: SETTLE_CAP_MS,
};

/** How a wait ended. `navigation` is a cross-document main-frame navigation. */
export type SettleReason = "navigation" | "quiet" | "cap";

export interface SettleOutcome {
	reason: SettleReason;
	/** A main-frame navigation started inside the wait, of either kind. */
	navigationSeen: boolean;
	waitedMs: number;
	/** When the first main-frame navigation started, from the dispatch. */
	navigationAtMs: number | null;
	/** Requests the wait tracked, and how many were still open when it ended. */
	requests: number;
	openRequests: number;
	/** False when the DOM probe could not run, so only navigation and the cap
	 * could end the wait. */
	probed: boolean;
}

export interface ActionSettleOptions {
	now(): number;
	/** Returns the cancel. */
	setTimer(fn: () => void, ms: number): () => void;
	/** Ask the page to report DOM quiet; answered through `domQuiet` or
	 * `probeUnavailable`. Called again after a request ends. */
	armProbe(quietMs: number, budgetMs: number): void;
	timing?: ActionSettleTiming;
}

/**
 * The wait as a state machine: events in, one outcome out, the clock handed in.
 * Nothing here touches Electron, so every ordering — a navigation at each delay,
 * a late mutation, a request that outlives the quiet window, the cap — is a unit
 * test with a fake clock (`scripts/browser-action-settle.test.mjs`).
 *
 * LISTEN BEFORE THE DISPATCH, START AFTER IT. `navigationStarted` and
 * `requestStarted` are accepted before `start()`: a synchronous `pushState` and
 * the click's own fetch are seen 1-14 ms BEFORE the dispatch call returns
 * (measured), so the listeners must be live first. Time is counted from `start`.
 */
export class ActionSettle {
	private readonly timing: ActionSettleTiming;
	private readonly open = new Set<string>();
	private requests = 0;
	private startedAt: number | null = null;
	private navigationAt: number | null = null;
	private crossDocument = false;
	private lastRequestEndAt: number | null = null;
	private probeArmed = false;
	private probed = true;
	private cancelCap: (() => void) | null = null;
	private cancelFloor: (() => void) | null = null;
	private outcome: SettleOutcome | null = null;
	// ASSIGNED IN THE CONSTRUCTOR, never initialised here with an arrow: the
	// shipping main bundle is V8 bytecode, and its transform refuses an arrow
	// inside a class property ("Unable to transform arrow inside class
	// property"; `host.ts` records the release that cost). CI's bytecode build
	// caught exactly that on this field.
	private resolve!: (outcome: SettleOutcome) => void;
	readonly done: Promise<SettleOutcome>;

	constructor(private readonly options: ActionSettleOptions) {
		this.timing = options.timing ?? ACTION_SETTLE_TIMING;
		this.done = new Promise<SettleOutcome>((resolve) => {
			this.resolve = resolve;
		});
	}

	/** The dispatch returned: the wait begins. */
	start(): void {
		if (this.startedAt !== null || this.outcome) return;
		this.startedAt = this.options.now();
		if (this.crossDocument) {
			this.finish("navigation");
			return;
		}
		this.cancelCap = this.options.setTimer(
			() => this.finish("cap"),
			this.timing.capMs,
		);
		this.arm();
	}

	/** A MAIN-frame navigation started. */
	navigationStarted(sameDocument: boolean): void {
		if (this.outcome) return;
		if (this.navigationAt === null) this.navigationAt = this.options.now();
		if (sameDocument) return;
		this.crossDocument = true;
		if (this.startedAt !== null) this.finish("navigation");
	}

	requestStarted(id: string): void {
		if (this.outcome || this.open.has(id)) return;
		this.open.add(id);
		this.requests += 1;
	}

	requestFinished(id: string): void {
		if (this.outcome || !this.open.delete(id)) return;
		this.lastRequestEndAt = this.options.now();
		// The response is in: the page's reaction (a redirect, a re-render) is
		// what the next quiet window is for.
		if (this.open.size === 0 && this.startedAt !== null) this.arm();
	}

	/** The page reports `quietMs` without a mutation. */
	domQuiet(): void {
		if (this.outcome || !this.probeArmed) return;
		this.probeArmed = false;
		if (this.open.size > 0) return; // re-armed when the last request ends
		const now = this.options.now();
		const since = this.lastRequestEndAt;
		if (since !== null && now - since < this.timing.quietMs) {
			// A request ended inside the window that just closed, so the page has
			// not had `quietMs` to react to it yet.
			this.arm();
			return;
		}
		const floor = (this.startedAt ?? now) + this.timing.navGraceMs;
		if (now < floor) {
			this.cancelFloor = this.options.setTimer(() => {
				this.cancelFloor = null;
				if (this.open.size === 0 && !this.probeArmed) this.finish("quiet");
			}, floor - now);
			return;
		}
		this.finish("quiet");
	}

	/** The probe could not run or did not report quiet inside its budget: there
	 * is no DOM signal, so only a navigation or the cap ends the wait. */
	probeUnavailable(): void {
		if (this.outcome || !this.probeArmed) return;
		this.probeArmed = false;
		this.probed = false;
	}

	private arm(): void {
		if (this.probeArmed || !this.probed || this.startedAt === null) return;
		if (this.cancelFloor) {
			this.cancelFloor();
			this.cancelFloor = null;
		}
		const left = this.timing.capMs - (this.options.now() - this.startedAt);
		if (left <= 0) return;
		this.probeArmed = true;
		this.options.armProbe(this.timing.quietMs, left);
	}

	private finish(reason: SettleReason): void {
		if (this.outcome) return;
		this.cancelCap?.();
		this.cancelFloor?.();
		const now = this.options.now();
		const startedAt = this.startedAt ?? now;
		this.outcome = {
			reason,
			navigationSeen: this.navigationAt !== null,
			waitedMs: now - startedAt,
			navigationAtMs:
				this.navigationAt === null ? null : this.navigationAt - startedAt,
			requests: this.requests,
			openRequests: this.open.size,
			probed: this.probed,
		};
		this.resolve(this.outcome);
	}
}

// ---- the wiring to a real view ----------------------------------------------

/**
 * The request types that keep a wait open. `xhr` is fetch and XMLHttpRequest;
 * `script` is a lazily imported route chunk, which is how a code-split SPA
 * navigates. Images, fonts, styles, media, pings and sockets are left out: they
 * follow a render rather than precede a navigation, and a beacon or a stream
 * would hold every click on such a page to the cap. A main-frame document is
 * the navigation itself, which has its own signal.
 */
const TRACKED_TYPES: ReadonlySet<string> = new Set(["xhr", "script"]);

interface RequestDetails {
	id: number;
	webContentsId?: number;
	resourceType: string;
}

interface WebRequestLike {
	onSendHeaders(listener: ((details: RequestDetails) => void) | null): void;
	onCompleted(listener: ((details: RequestDetails) => void) | null): void;
	onErrorOccurred(listener: ((details: RequestDetails) => void) | null): void;
}

interface RequestSink {
	started(id: string): void;
	finished(id: string): void;
}

/**
 * One set of `webRequest` observers per session, shared by every wait running on
 * it.
 *
 * ONE LISTENER PER EVENT PER SESSION is Electron's rule (`client-hints.ts` owns
 * `onBeforeSendHeaders` and `onHeadersReceived` under the same rule). These
 * three are the observation-only events — no callback, so they cannot delay or
 * alter a request — and nothing else in the app registers them. They are
 * installed when the first wait on a session begins and removed when the last
 * ends, so browsing outside an agent action pays nothing.
 *
 * MEASURED on the built app: the click's own fetch is reported 0-3 ms after the
 * dispatch returns (n=162). A view whose session cannot be observed (a test
 * fake) simply contributes no request signal.
 */
const watchers = new WeakMap<object, Map<number, Set<RequestSink>>>();

function watchRequests(
	contents: { id: number; session?: { webRequest?: WebRequestLike } },
	sink: RequestSink,
): () => void {
	const webRequest = contents.session?.webRequest;
	if (
		!webRequest ||
		typeof webRequest.onSendHeaders !== "function" ||
		typeof webRequest.onCompleted !== "function" ||
		typeof webRequest.onErrorOccurred !== "function"
	)
		return () => undefined;
	let byContents = watchers.get(webRequest);
	if (!byContents) {
		const created = new Map<number, Set<RequestSink>>();
		byContents = created;
		watchers.set(webRequest, created);
		const each = (
			details: RequestDetails,
			fn: (sink: RequestSink, id: string) => void,
		): void => {
			if (!TRACKED_TYPES.has(details.resourceType)) return;
			if (typeof details.webContentsId !== "number") return;
			for (const target of created.get(details.webContentsId) ?? [])
				fn(target, String(details.id));
		};
		webRequest.onSendHeaders((details) =>
			each(details, (target, id) => target.started(id)),
		);
		webRequest.onCompleted((details) =>
			each(details, (target, id) => target.finished(id)),
		);
		webRequest.onErrorOccurred((details) =>
			each(details, (target, id) => target.finished(id)),
		);
	}
	const sinks = byContents.get(contents.id) ?? new Set<RequestSink>();
	sinks.add(sink);
	byContents.set(contents.id, sinks);
	const installed = byContents;
	return () => {
		sinks.delete(sink);
		if (sinks.size === 0) installed.delete(contents.id);
		if (installed.size > 0 || watchers.get(webRequest) !== installed) return;
		watchers.delete(webRequest);
		webRequest.onSendHeaders(null);
		webRequest.onCompleted(null);
		webRequest.onErrorOccurred(null);
	};
}

/** Chromium's net error for a navigation its own renderer aborted. */
const ERR_ABORTED = -3;

/** The slice of a driven view's `webContents` the wait reads. */
export interface SettleContents {
	id: number;
	session?: { webRequest?: WebRequestLike };
	on(event: string, listener: (...args: never[]) => void): unknown;
	removeListener(event: string, listener: (...args: never[]) => void): unknown;
	executeJavaScriptInIsolatedWorld(
		worldId: number,
		scripts: Array<{ code: string }>,
	): Promise<unknown>;
}

/**
 * How the load a navigation started came to an end.
 *
 *   finished   `did-finish-load`: the page arrived.
 *   failed     a main-frame `did-fail-load` that is not an abort: an error page.
 *   stopped    `did-stop-loading` with neither of the above: THE NAVIGATION NEVER
 *              COMMITTED. A link answered `204 No Content`, or a response that
 *              turned into a download, starts a navigation and then simply
 *              ends it: Electron emits nothing from `DidFinishNavigation` for a
 *              navigation that did not commit, so no `did-finish-load` and no
 *              `did-fail-load` ever follows, and a wait on those two alone sat
 *              out its whole 10 s ceiling (review round 1, M2: 10.02 s for a
 *              204 link and for every `download` on an attachment link). The
 *              tab going idle is the one event that does arrive.
 *   timeout    still loading at the ceiling.
 *   destroyed  the view closed under the wait.
 *   none       no cross-document navigation was pending.
 */
export type LoadEnd =
	| "none"
	| "finished"
	| "failed"
	| "stopped"
	| "timeout"
	| "destroyed";

export interface ActionSettleHandle {
	/** Call when the dispatch has returned. Resolves when the wait is over. */
	wait(): Promise<SettleOutcome>;
	/**
	 * Wait for the load of the cross-document navigation this action started, so
	 * the url/title in the answer describe the page that arrived rather than the
	 * one being left. Resolves AT ONCE when no load is pending — a navigation can
	 * start, and its load end, before the dispatch even returns, and waiting for
	 * an event that has already happened would sit out the whole ceiling.
	 */
	loaded(timeoutMs: number): Promise<LoadEnd>;
	/**
	 * Whether the tab's main frame COMMITTED a navigation while this was armed:
	 * a new document (`did-navigate`) or a same-document route change. This, and
	 * not "a navigation started", is what `navigated` reports: a navigation that
	 * starts and never commits (see `LoadEnd` `stopped`) took the tab nowhere,
	 * and saying `navigated: true` beside an unchanged URL told the agent its
	 * click had done something it had not.
	 */
	committed(): boolean;
	/** Remove every listener. Idempotent; call it in a `finally`. */
	dispose(): void;
}

/**
 * Arm the wait on a real view. Call BEFORE the dispatch (see `ActionSettle`),
 * `wait()` after it, `dispose()` on every path out.
 */
export function watchAction(
	contents: SettleContents,
	timing: ActionSettleTiming = ACTION_SETTLE_TIMING,
): ActionSettleHandle {
	const machine = new ActionSettle({
		timing,
		now: () => performance.now(),
		setTimer: (fn, ms) => {
			const timer = setTimeout(fn, ms);
			return () => clearTimeout(timer);
		},
		armProbe: (quietMs, budgetMs) => {
			// Numbers only are interpolated, so no caller text reaches the page.
			const code = `(${SETTLE_QUIET_PAGE_SOURCE})(${Number(quietMs)}, ${Math.ceil(Number(budgetMs))})`;
			let asked: Promise<unknown>;
			try {
				asked = contents.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [
					{ code },
				]);
			} catch {
				machine.probeUnavailable();
				return;
			}
			Promise.resolve(asked).then(
				(value) => {
					// Only the program's own answer counts: anything else (a view
					// that cannot run it, a document that was replaced under it)
					// is no DOM signal, and the wait falls back to the cap.
					if ((value as { quiet?: unknown } | null)?.quiet === true)
						machine.domQuiet();
					else machine.probeUnavailable();
				},
				() => machine.probeUnavailable(),
			);
		},
	});
	// `did-start-navigation` hands over `(details, url, isInPlace, isMainFrame)`:
	// the MAIN-frame flag is the FOURTH argument. Reading the third as it — which
	// the fixed-sleep code did — inverted the test: it ignored every
	// cross-document navigation and treated every same-document one as a load to
	// wait for, which then waited out the whole 10 s load ceiling (measured:
	// 11.2 s for a click that only called `pushState`, fixtures and react.dev).
	let committed = false;
	/** Whether the navigation now pending has committed its document. */
	let arrived = false;
	let pending = false;
	let ended: LoadEnd = "none";
	let waiter: ((end: LoadEnd) => void) | null = null;
	const endLoad = (end: LoadEnd): void => {
		if (!pending) return;
		pending = false;
		ended = end;
		const resolve = waiter;
		waiter = null;
		resolve?.(end);
	};
	const onStart = (...args: never[]): void => {
		const [, , isInPlace, isMainFrame] = args as unknown[];
		if (isMainFrame !== true) return;
		if (isInPlace === true) {
			// A same-document navigation is committed by the time it is announced,
			// and no load follows it.
			committed = true;
		} else {
			pending = true;
			arrived = false;
			ended = "none";
		}
		machine.navigationStarted(isInPlace === true);
	};
	// `did-navigate` is main-frame only: a new document committed.
	const onCommit = (): void => {
		committed = true;
		arrived = true;
	};
	// A `did-finish-load` BEFORE the commit is the page being left finishing its
	// own load (a click on a page whose images were still arriving): the new
	// document cannot finish before it commits. Taking it for the answer would
	// report the old page's url/title and, with nothing committed, say the tab
	// had not navigated while it was navigating.
	const onFinish = (): void => {
		if (arrived) endLoad("finished");
	};
	// `did-fail-load` is `(event, code, description, url, isMainFrame)`. An abort
	// is NOT an end: Chromium reports it for a navigation the page superseded
	// with another, and that one is still loading (`settle.ts` has the rule).
	const onFail = (...args: never[]): void => {
		const [, code, , , isMainFrame] = args as unknown[];
		if (isMainFrame === true && code !== ERR_ABORTED) endLoad("failed");
	};
	// The tab stopped loading altogether. After a commit `did-finish-load` has
	// already ended the wait; reaching this with the load still pending means
	// the navigation ended without one (`LoadEnd` `stopped`).
	const onStop = (): void => endLoad("stopped");
	const onDestroyed = (): void => endLoad("destroyed");
	contents.on("did-start-navigation", onStart);
	contents.on("did-navigate", onCommit);
	contents.on("did-finish-load", onFinish);
	contents.on("did-fail-load", onFail);
	contents.on("did-stop-loading", onStop);
	contents.on("destroyed", onDestroyed);
	const unwatch = watchRequests(contents, {
		started: (id) => machine.requestStarted(id),
		finished: (id) => machine.requestFinished(id),
	});
	let disposed = false;
	return {
		wait: () => {
			machine.start();
			return machine.done;
		},
		loaded: (timeoutMs) => {
			if (!pending) return Promise.resolve(ended);
			return new Promise<LoadEnd>((resolve) => {
				const timer = setTimeout(() => endLoad("timeout"), timeoutMs);
				waiter = (end) => {
					clearTimeout(timer);
					resolve(end);
				};
			});
		},
		committed: () => committed,
		dispose: () => {
			if (disposed) return;
			disposed = true;
			contents.removeListener("did-start-navigation", onStart);
			contents.removeListener("did-navigate", onCommit);
			contents.removeListener("did-finish-load", onFinish);
			contents.removeListener("did-fail-load", onFail);
			contents.removeListener("did-stop-loading", onStop);
			contents.removeListener("destroyed", onDestroyed);
			unwatch();
		},
	};
}

/** The log line for one wait: durations and counts only, never a URL. It is
 * what `scripts/browser-settle-proof.mjs` reads back to check the constants
 * above against what the app actually does. */
export function describeSettle(
	action: string,
	tabId: number,
	outcome: SettleOutcome,
	load: LoadEnd = "none",
): string {
	const nav =
		outcome.navigationAtMs === null
			? "none"
			: String(Math.round(outcome.navigationAtMs));
	return `[browser] settle tab=${tabId} action=${action} outcome=${outcome.reason} waited_ms=${Math.round(outcome.waitedMs)} nav_ms=${nav} requests=${outcome.requests} open=${outcome.openRequests} probed=${outcome.probed} load=${load}`;
}
