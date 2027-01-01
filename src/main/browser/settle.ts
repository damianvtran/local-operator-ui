import {
	BrowserHostError,
	sanitizeErrorTextForUrls,
	sanitizeUrlForError,
} from "./errors";

/**
 * Navigation settling against real Electron events.
 *
 * Design: docs/design/ui-browser-tab.md 12.1's substitution table. The
 * extension's `settle()` waits on `chrome.webNavigation.onCompleted` /
 * `onErrorOccurred`; Electron has no such pair, and the design is explicit that
 * the mapping is not one-to-one:
 *
 * - `did-finish-load` is NOT `onCompleted`. It fires when the load stopped
 *   being busy, which for a page whose subresources are still arriving is
 *   earlier than Chromium's own "completed".
 * - `did-fail-load` fires for SUBFRAMES too, so it must be filtered on
 *   `isMainFrame` or an ad iframe's failure aborts a navigation that in fact
 *   succeeded. `errorCode === -3` (ABORTED) is filtered as well: Chromium
 *   reports it for a navigation the page itself superseded, which is normal on
 *   any site that redirects client-side.
 * - `did-navigate-in-page` is the `onHistoryStateUpdated` analogue: a
 *   same-document route change (a SPA pushState) leaves the document in place
 *   but changes the URL, and an agent waiting on `did-finish-load` alone would
 *   hang on it.
 *
 * The failure modes are typed the same way the extension types them
 * (`nav_failed` / `nav_timeout`) so the session's existing copy applies.
 */

/** Chromium's net error for a navigation its own renderer aborted. */
const ERR_ABORTED = -3;

/**
 * The subset of `WebContents` this module needs.
 *
 * Structural, so the settle logic is testable with a fake event emitter rather
 * than a real browser — but the listeners are declared PER EVENT, with the real
 * Electron 44 argument lists (`node_modules/electron/electron.d.ts`,
 * Electron 44.3.0: `did-navigate-in-page` at :16907-16911, `did-fail-load` at
 * :16863-16883), rather than as one widened `(event: string, ...args: never[])`
 * pair. The widening was a real defect: under it every listener had to be cast
 * `as never` at its registration site, which type-erased the argument list and
 * hid a mis-ordered `did-navigate-in-page` handler for a whole review round
 * (R1). With the real signatures written down, a handler that names the URL it
 * receives where Electron passes `isMainFrame` is a compile error.
 */
export interface SettleableContents {
	on(event: "did-finish-load", listener: () => void): unknown;
	on(
		event: "did-fail-load",
		listener: (
			event: unknown,
			errorCode: number,
			errorDescription: string,
			url: string,
			isMainFrame: boolean,
		) => void,
	): unknown;
	on(
		event: "did-navigate-in-page",
		listener: (
			event: unknown,
			url: string,
			isMainFrame: boolean,
			frameProcessId: number,
			frameRoutingId: number,
		) => void,
	): unknown;
	on(event: "destroyed", listener: () => void): unknown;
	removeListener(event: "did-finish-load", listener: () => void): unknown;
	removeListener(
		event: "did-fail-load",
		listener: (
			event: unknown,
			errorCode: number,
			errorDescription: string,
			url: string,
			isMainFrame: boolean,
		) => void,
	): unknown;
	removeListener(
		event: "did-navigate-in-page",
		listener: (
			event: unknown,
			url: string,
			isMainFrame: boolean,
			frameProcessId: number,
			frameRoutingId: number,
		) => void,
	): unknown;
	removeListener(event: "destroyed", listener: () => void): unknown;
	isDestroyed(): boolean;
}

/**
 * Resolve when the view's main frame finishes its next navigation.
 *
 * `timeoutMs` is a CEILING on waiting, not a prediction: a page that never
 * finishes (a hung server, an endless redirect) must fail with a typed
 * `nav_timeout` rather than park the tab's command lane forever.
 */
export function settle(
	contents: SettleableContents,
	timeoutMs = 30_000,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		let done = false;
		const finish = (error?: Error): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			contents.removeListener("did-finish-load", onFinish);
			contents.removeListener("did-fail-load", onFail);
			contents.removeListener("did-navigate-in-page", onInPage);
			contents.removeListener("destroyed", onDestroyed);
			if (error) reject(error);
			else resolve();
		};
		const onFinish = (): void => finish();
		// `did-navigate-in-page` fires "in ANY frame" (electron.d.ts:16901), so the
		// guard is on the THIRD argument. Naming the second argument here instead
		// was the R1 bug: it binds the url string, `url === false` is never true,
		// and a sub-frame hash change settled a navigation whose main frame was
		// still loading — the caller then reported a half-loaded page.
		const onInPage = (
			_event: unknown,
			_url: string,
			isMainFrame: boolean,
		): void => {
			if (!isMainFrame) return;
			finish();
		};
		const onFail = (
			_event: unknown,
			errorCode: number,
			errorDescription: string,
			_url: string,
			isMainFrame: boolean,
		): void => {
			if (!isMainFrame) return;
			if (errorCode === ERR_ABORTED) return;
			finish(
				new BrowserHostError(
					"nav_failed",
					errorDescription ?? "navigation failed",
					{ error_code: errorCode ?? 0 },
				),
			);
		};
		// A view closed mid-navigation is not a timeout: the handle is gone, and
		// saying so lets the session drop it and re-`open` rather than retrying
		// against a tab that cannot come back.
		const onDestroyed = (): void =>
			finish(
				new BrowserHostError(
					"tab_closed",
					"that browser tab closed while it was loading; dropped the handle. Use 'open' with a URL to get a new tab",
				),
			);
		const timer = setTimeout(
			() =>
				finish(
					new BrowserHostError("nav_timeout", "navigation timed out", {
						timeout_ms: timeoutMs,
					}),
				),
			timeoutMs,
		);
		contents.on("did-finish-load", onFinish);
		contents.on("did-fail-load", onFail);
		contents.on("did-navigate-in-page", onInPage);
		contents.on("destroyed", onDestroyed);
	});
}

/**
 * The URL schemes a driven view may be pointed at.
 *
 * A copy of the session-side rule (`_BROWSER_URL_SCHEMES`) rather than an
 * import: the two sides are separate release lines, and an independent re-check
 * is the point — the extension re-checks for the same reason. Compared on a
 * PARSED url, never with `startsWith`: a `startsWith("http")` test admits
 * `httpfoo:` and a `startsWith("https://good.com")` test admits
 * `https://good.com.evil.test`.
 */
export function permittedScheme(url: URL): boolean {
	return url.protocol === "http:" || url.protocol === "https:";
}

const ABORT_NET_CODE_RE = /\(\s*-3\s*\)/;
const NET_CODE_PAREN_RE = /\(\s*(-?\d+)\s*\)/;

/** The `webContents` surface `settleNavigation` observes. */
export interface NavigationSettleContents {
	on(event: string, listener: (...args: never[]) => void): unknown;
	removeListener(event: string, listener: (...args: never[]) => void): unknown;
	isLoading(): boolean;
	getURL(): string;
}

/** Whether a `loadURL` rejection is Chromium's `ERR_ABORTED` (-3) family.
 *
 * Electron formats a page supersession as `ERR_ABORTED (-3) loading '<url>'` and
 * an explicit `webContents.stop()` as ` (-3) loading '<url>'` (empty error name),
 * so test the numeric net code and the `ERR_ABORTED` name, never the prefix alone.
 */
export function isNavigationAbortError(error: unknown): boolean {
	const record =
		error && typeof error === "object"
			? (error as { code?: unknown; errno?: unknown })
			: null;
	if (record?.code === "ERR_ABORTED" || record?.errno === ERR_ABORTED)
		return true;
	const message =
		error instanceof Error
			? error.message
			: String(
					(record as { message?: unknown } | null)?.message ?? error ?? "",
				);
	return message.includes("ERR_ABORTED") || ABORT_NET_CODE_RE.test(message);
}

function netErrorCode(error: unknown, fallback: number): number {
	const record =
		error && typeof error === "object" ? (error as { errno?: unknown }) : null;
	if (typeof record?.errno === "number") return record.errno;
	const message = error instanceof Error ? error.message : String(error ?? "");
	const match = NET_CODE_PAREN_RE.exec(message);
	return match ? Number(match[1]) : fallback;
}

/**
 * Wait for the page an agent navigation actually lands on, without mistaking a
 * superseded `loadURL` promise for a failed navigation — and without passing a
 * real cancellation on a stale document that merely committed earlier.
 *
 * WHY `loadURL`'s promise cannot be raced directly (what `navigateView` used to
 * do): `webContents.loadURL` rejects with `ERR_ABORTED (-3)` the moment a page's
 * own script (`location.replace`, `location.href`) supersedes the load while
 * subresources are still in flight — which is how identity providers advance to
 * `/v3/signin/challenge/pwd`. At that rejection the successor's
 * `did-start-navigation` has already fired and `isLoading()` is still `true`;
 * `did-navigate` and `did-finish-load` for the successor follow on Chromium's own
 * schedule. Racing `loadURL`'s rejection threw `ERR_ABORTED` out of a navigation
 * that was succeeding, and `tabActions.open`'s catch then destroyed the tab.
 *
 * OUTCOME IS DRIVEN ONLY BY CHROMIUM EVENTS AND THE `loadURL` PROMISE (plus the
 * `timeoutMs` ceiling) — never by a timer guessing that a successor arrived:
 *
 * - Three generation counters pair events that belong to the SAME navigation:
 *   `startedNavId` increments on each main-frame cross-document
 *   `did-start-navigation`; `committedNavId` is the `startedNavId` of the latest
 *   `did-navigate`; `finishedNavId` is the `committedNavId` at `did-finish-load`.
 *   A `did-finish-load` while `startedNavId > committedNavId` belongs to a page
 *   a newer, still-uncommitted navigation is replacing, and never settles.
 * - Non-abort `loadURL` rejection or main-frame `did-fail-load` (`code !== -3`)
 *   rejects at once as typed `nav_failed` with its `error_code` and a sanitized
 *   `loading '<scheme://host[:port]/pathname>'` message (no query or fragment).
 * - `will-navigate` / `will-redirect` `preventDefault` (policy/guard denial)
 *   rejects `nav_failed` on microtasks after the event dispatch (two microtask
 *   turns let `loadURL`'s own rejection reaction run first so its exact net code
 *   is kept). `Fetch` origin-gate refusals still override in `withOriginGate`.
 * - An abort (`-3`) `loadURL` rejection never rejects by itself while a successor
 *   may be in flight. After it, the wait resolves ONLY when the newest started
 *   cross-document navigation has BOTH committed AND finished loading
 *   (`startedNavId === committedNavId === finishedNavId > 0`) on a non-blank URL.
 *   When load stops (`did-stop-loading`) with a successor that never committed or
 *   never finished loading, it rejects `nav_failed` (`error_code: -3`) — even if
 *   an earlier document committed or finished, so a stop after an intermediate
 *   commit never reports that stale page as success.
 * - Normal (non-abort) loads keep `settle`'s semantics: `did-finish-load` or a
 *   main-frame `did-navigate-in-page` with no newer uncommitted navigation
 *   resolves; `nav_timeout` at `timeoutMs` and `tab_closed` on `destroyed` match
 *   `settle`. `startLoad` is called synchronously after listeners attach.
 */
export function settleNavigation(
	contents: NavigationSettleContents,
	startLoad: () => Promise<void>,
	timeoutMs = 30_000,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		let done = false;
		let loadSettled = false;
		let inPageSeen = false;
		let loadError: unknown = null;
		let startedNavId = 0;
		let committedNavId = 0;
		let finishedNavId = 0;

		const finish = (error?: unknown): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			contents.removeListener("did-start-navigation", onStart);
			contents.removeListener("did-navigate", onNavigate);
			contents.removeListener("did-finish-load", onFinish);
			contents.removeListener("did-fail-load", onFail);
			contents.removeListener("did-navigate-in-page", onInPage);
			contents.removeListener("did-stop-loading", onStopLoading);
			contents.removeListener("will-navigate", onWillNavigateOrRedirect);
			contents.removeListener("will-redirect", onWillNavigateOrRedirect);
			contents.removeListener("destroyed", onDestroyed);
			if (error !== undefined) reject(error);
			else resolve();
		};

		const loadErrorToNavFailed = (err: unknown): BrowserHostError => {
			const raw = err instanceof Error ? err.message : String(err ?? "");
			return new BrowserHostError(
				"nav_failed",
				sanitizeErrorTextForUrls(raw || "navigation failed"),
				{ error_code: netErrorCode(err, ERR_ABORTED) },
			);
		};

		const nonBlankUrl = (): string => {
			try {
				const url = contents.getURL();
				return url && url !== "about:blank" ? url : "";
			} catch {
				return "";
			}
		};

		const isLatestNavigationLanded = (): boolean =>
			startedNavId > 0 &&
			startedNavId === committedNavId &&
			committedNavId === finishedNavId &&
			Boolean(nonBlankUrl());

		/** Load ended without finishing (`did-stop-loading` or stop-state check). */
		const settleStoppedLoad = (): void => {
			if (done) return;
			// A real successor page only after BOTH its commit and its finish load.
			if (loadError !== null && isLatestNavigationLanded()) {
				finish();
				return;
			}
			finish(
				loadError !== null
					? loadErrorToNavFailed(loadError)
					: new BrowserHostError(
							"nav_failed",
							"navigation stopped before a page finished loading",
							{ error_code: ERR_ABORTED },
						),
			);
		};

		// Two microtask turns (no timer): after `loadURL`'s own reaction microtask
		// queued during the same synchronous event dispatch has run.
		const afterLoadReaction = (check: () => void): void => {
			queueMicrotask(() => {
				void Promise.resolve().then(check);
			});
		};

		const onStart = (...args: never[]): void => {
			const [, , isInPlace, isMainFrame] = args as unknown[];
			if (isMainFrame !== true || isInPlace === true) return;
			startedNavId += 1;
		};
		const onNavigate = (): void => {
			committedNavId = startedNavId;
		};
		const onFinish = (): void => {
			finishedNavId = committedNavId;
			if (done || startedNavId !== committedNavId) return;
			if (loadError === null && (loadSettled || startedNavId > 0)) {
				// Non-abort load: `settle`'s own rule, guarded against a newer
				// uncommitted cross-document navigation having already started OR
				// a trailing finish from a load that predates `settleNavigation`
				// (neither this load's `loadURL` nor any main-frame navigation has
				// started yet).
				finish();
				return;
			}
			if (isLatestNavigationLanded()) finish();
		};
		const onFail = (...args: never[]): void => {
			const [, code, description, failUrl, isMainFrame] = args as unknown[];
			if (isMainFrame !== true) return;
			const numericCode = typeof code === "number" ? code : 0;
			if (numericCode === ERR_ABORTED) return;
			const desc =
				typeof description === "string" && description
					? description
					: "navigation failed";
			const text = failUrl
				? `${desc} loading '${sanitizeUrlForError(String(failUrl))}'`
				: desc;
			finish(
				new BrowserHostError("nav_failed", sanitizeErrorTextForUrls(text), {
					error_code: numericCode,
				}),
			);
		};
		const onInPage = (...args: never[]): void => {
			const [, , isMainFrame] = args as unknown[];
			// A hash navigation can report its only completion event before
			// loadURL resolves. Once a document has started, pushState is not
			// evidence of its completion; wait for that document's own finish.
			if (isMainFrame !== true || startedNavId !== 0) return;
			inPageSeen = true;
			if (loadSettled && loadError === null) finish();
		};
		const onStopLoading = (): void => {
			if (done) return;
			afterLoadReaction(() => {
				if (!done) settleStoppedLoad();
			});
		};
		const onWillNavigateOrRedirect = (...args: never[]): void => {
			const evt = args[0] as { defaultPrevented?: boolean } | undefined;
			const targetUrl = typeof args[1] === "string" ? (args[1] as string) : "";
			if (!evt) return;
			// Read `defaultPrevented` after all synchronous listeners ran; reject
			// on microtasks once `loadURL`'s own rejection had its turn.
			queueMicrotask(() => {
				if (!evt.defaultPrevented) return;
				afterLoadReaction(() => {
					if (done) return;
					if (loadError !== null) {
						finish(loadErrorToNavFailed(loadError));
						return;
					}
					const cleanUrl = sanitizeUrlForError(targetUrl);
					finish(
						new BrowserHostError(
							"nav_failed",
							cleanUrl
								? `navigation was cancelled before completing (ERR_ABORTED (-3)) loading '${cleanUrl}'`
								: "navigation was cancelled before completing",
							{ error_code: ERR_ABORTED },
						),
					);
				});
			});
		};
		const onDestroyed = (): void =>
			finish(
				new BrowserHostError(
					"tab_closed",
					"that browser tab closed while it was loading; dropped the handle. Use 'open' with a URL to get a new tab",
				),
			);

		const timer = setTimeout(() => {
			finish(
				new BrowserHostError("nav_timeout", "navigation timed out", {
					timeout_ms: timeoutMs,
				}),
			);
		}, timeoutMs);

		contents.on("did-start-navigation", onStart);
		contents.on("did-navigate", onNavigate);
		contents.on("did-finish-load", onFinish);
		contents.on("did-fail-load", onFail);
		contents.on("did-navigate-in-page", onInPage);
		contents.on("did-stop-loading", onStopLoading);
		contents.on("will-navigate", onWillNavigateOrRedirect);
		contents.on("will-redirect", onWillNavigateOrRedirect);
		contents.on("destroyed", onDestroyed);

		let started: Promise<void>;
		try {
			started = Promise.resolve(startLoad());
		} catch (error) {
			started = Promise.reject(error);
		}
		void started.then(
			() => {
				loadSettled = true;
				// Like `settle`, `loadURL` resolving alone is not the signal:
				// `did-finish-load` / `did-navigate-in-page` reports the page.
				if (inPageSeen && startedNavId === 0) finish();
			},
			(error: unknown) => {
				loadSettled = true;
				loadError = error;
				if (done) return;
				if (!isNavigationAbortError(error)) {
					finish(loadErrorToNavFailed(error));
					return;
				}
				// An abort is not a verdict: if the successor has already committed
				// and finished it is ready now; otherwise its own commit/finish/stop
				// or denial events above decide, with `timeoutMs` as the ceiling.
				if (isLatestNavigationLanded()) {
					finish();
					return;
				}
				let loadingNow = false;
				try {
					loadingNow = contents.isLoading();
				} catch {
					loadingNow = false;
				}
				if (
					!loadingNow &&
					startedNavId === committedNavId &&
					committedNavId === finishedNavId
				) {
					// Nothing loading and no newer navigation pending: a stop that
					// landed before its `did-stop-loading` event reached us.
					settleStoppedLoad();
				}
			},
		);
	});
}
