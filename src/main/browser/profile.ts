import os from "node:os";
import {
	type DownloadItem,
	type Event,
	type Session,
	type WebContents,
	app,
	session,
} from "electron";
import { forgetClientHintOptIns, installClientHints } from "./client-hints";
import type { DownloadDecision } from "./downloads";
import type { DownloadItemLike } from "./electron-types";
import type { MediaCheckInput, MediaRequestInput } from "./media-permissions";

/**
 * The persistent browsing profile, and the session-level handlers that go with
 * it. Design: docs/design/ui-browser-tab.md 5 (R1), 11.5 (wiring), 11.6
 * (navigation, popups, permissions, downloads).
 *
 * WHY a shared persistent partition and not one per tab: a login performed once
 * must be usable by every later tab, and must survive an app restart — that is
 * the whole point of R1. `session.fromPartition` returns the SAME Session object
 * for the same `persist:` name, so "shared" is Chromium's own mechanism rather
 * than something this host maintains. It is also a precondition of the
 * extensions work (Electron refuses to load an extension into an in-memory
 * session), so there is exactly one correct name here, not two policies.
 *
 * WHY the app's own renderer is NOT in this session: it sets no partition
 * (`src/main/index.ts`), so it keeps the default session. That difference is
 * load-bearing rather than incidental — it is the second structural barrier
 * between the app's UI code and the browser jar (design 11.7), behind the
 * no-CORS rule that keeps the page from calling the agent's RPC.
 */

/** The one partition name for every browser tab any actor opens. */
export const BROWSER_PARTITION = "persist:local-operator-browser";

/**
 * The browser session's user agent.
 *
 * Chromium's own Chrome-shaped string from the running runtime, with NO product
 * token: the `Electron/` suffix is dropped, and so is the
 * `LocalOperator/<version>` one this used to carry.
 *
 * WHY THE TOKEN IS GONE, and the measurement that settled it. The design
 * (`docs/design/ui-browser-tab.md` 16.4 in `damianvtran/local-operator`) framed
 * this as a judgement call with three honest options and recommended (c) — a
 * Chrome string with a `LocalOperator/` product token — naming the experiment
 * that settles it: "probing the operator's own sites". That experiment has now
 * been run on exactly the site in the operator's own report, same URL, same
 * minute-scale window, no CDP, one variable changed:
 *
 *   - plain Chrome-shaped UA: the managed challenge completes in ~2 s
 *     (title "Page not found – Muddy River News", no challenge element,
 *     rAF ~430/s);
 *   - the same string plus `LocalOperator/<version>`: the page stays on
 *     "Performing security verification" for 30 s, with the page ALIVE
 *     (rAF ~385/s, `document.visibilityState === "visible"`).
 *
 * So the stalled arm is not a frozen or throttled renderer: Cloudflare serves
 * the interstitial and then never completes it for a UA it does not trust. The
 * answer to 16.4's question is therefore (b), not (c) — and a browser that cannot
 * get past a challenge is not one a user can use, however honestly it identifies
 * itself. What is given up by dropping the token is stated plainly: this app is no
 * longer distinguishable by UA. Anything that wants to identify it must do so on
 * a channel it owns (its own requests and its own endpoints), not by a suffix on
 * a string that third-party sites read and act on.
 *
 * Composed from `process.versions.chrome` rather than hardcoded: a frozen Chrome
 * version in a UA advertises a browser that shipped years ago, which is its own
 * compatibility problem on sites that gate features by version.
 *
 * THE BUILD COMPONENT IS `0.0.0`, WHICH IS WHAT CHROME ITSELF SENDS. Chrome
 * froze `MINOR.BUILD.PATCH` in the UA string with the desktop UA reduction
 * (Chrome 101/107), so a full build number is a marker no Chrome emits — the same
 * class of artifact this change exists to remove (reviewer round 1, finding 3).
 * Measured on this machine, one command, no operator page and no screenshot:
 *
 *   Google Chrome 153.0.8010.53 presents
 *     … HeadlessChrome/153.0.0.0 Safari/537.36
 *
 * (headless branding aside, the VERSION is the reduction under test), against
 * this app's own string composed from the same runtime's build. The full
 * `process.versions.chrome` stays out of the STRING only — nothing else reads it
 * from here.
 *
 * ONE CAVEAT THE FILE HAS TO CARRY (reviewer round 1, finding 4), because the
 * section above is about a measurement this file cannot show: the plain-window
 * pair is what discriminates the UA, and the app's OWN shape was unchanged by it
 * — `--arm ua` fails 3/3 on both trees, which is why
 * `docs/design/browser-challenges-and-passkeys.md` § 2.1 says the operator's
 * symptom is not proven fixed and § 2.2 lists the discriminators still untested.
 * A reader who takes the pair above as "the app's stall was the UA" has read more
 * than was measured.
 *
 * The evidence arm that measures this is `scripts/browser-challenge-proof.mjs`'s
 * real-site arm, which asserts the UA each attempt ACTUALLY presented
 * (`navigator.userAgent`) rather than the one it asked for — an arm that sets a UA
 * on a session the page is not in reports Electron's default and passes a
 * challenge the real shape fails.
 */
export function browserUserAgent(): string {
	const chrome = process.versions.chrome ?? "0";
	// The MAJOR version only: `Chrome/<major>.0.0.0` is the shape the brand ships.
	const major = chrome.split(".")[0] || "0";
	const platform =
		process.platform === "darwin"
			? "Macintosh; Intel Mac OS X 10_15_7"
			: process.platform === "win32"
				? "Windows NT 10.0; Win64; x64"
				: "X11; Linux x86_64";
	return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Valid BCP-47 language tag after stripping any `;q=...` parameter suffix. */
const BCP47_LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** Cap Accept-Language entries so bloated OS language lists stay Chrome-shaped. */
const MAX_ACCEPT_LANGUAGES = 6;

/** Fallback Accept-Language list when the OS/runtime reports no valid tags. */
const DEFAULT_ACCEPT_LANGUAGES = "en-US,en";

/**
 * Build the session's `Accept-Language` list for `Session.setUserAgent(ua, acceptLanguages)`.
 *
 * WHY WE NEVER EMIT `;q=` WEIGHTS: measured live on Electron 45.1.0, Electron /
 * Chromium computes q-values itself from the comma-separated tag list and
 * DOUBLES any `;q=` suffix supplied here (producing malformed headers like
 * `en-US;q=0.9;q=0.9`). Passing bare BCP-47 tags produces standard Chrome
 * headers (`en-US,en;q=0.9`).
 *
 * Ordering: preserves `[locale, ...preferred]` order, deduplicates
 * case-insensitively, inserts each regional tag's base language (`xx`) after
 * the last tag sharing that base language when not already explicitly present
 * (e.g. `["en-US", "en-CA"]` -> `"en-US,en-CA,en"`), and caps at 6 tags.
 */
export function browserAcceptLanguages(
	locale?: string,
	preferred?: readonly string[],
): string {
	const raw = [locale, ...(preferred ?? [])];
	const explicit: string[] = [];
	const seen = new Set<string>();
	for (const candidate of raw) {
		if (typeof candidate !== "string") continue;
		const semi = candidate.indexOf(";");
		const tag = (semi >= 0 ? candidate.slice(0, semi) : candidate).trim();
		if (!tag || !BCP47_LANGUAGE_TAG.test(tag)) continue;
		const lower = tag.toLowerCase();
		if (seen.has(lower)) continue;
		seen.add(lower);
		explicit.push(tag);
	}
	if (explicit.length === 0) return DEFAULT_ACCEPT_LANGUAGES;

	// Find the last index of each base language so regional variants stay
	// grouped before their fallback base tag (e.g. `en-US,en-CA,en`).
	const lastIndexByBase = new Map<string, number>();
	for (let i = 0; i < explicit.length; i += 1) {
		const dash = explicit[i].indexOf("-");
		if (dash > 0) {
			const baseLower = explicit[i].slice(0, dash).toLowerCase();
			if (!seen.has(baseLower)) {
				lastIndexByBase.set(baseLower, i);
			}
		}
	}

	const ordered: string[] = [];
	for (let i = 0; i < explicit.length; i += 1) {
		const tag = explicit[i];
		ordered.push(tag);
		const dash = tag.indexOf("-");
		if (dash > 0) {
			const baseLower = tag.slice(0, dash).toLowerCase();
			if (lastIndexByBase.get(baseLower) === i && !seen.has(baseLower)) {
				seen.add(baseLower);
				ordered.push(baseLower);
			}
		}
		if (ordered.length >= MAX_ACCEPT_LANGUAGES) break;
	}
	return ordered.slice(0, MAX_ACCEPT_LANGUAGES).join(",");
}

/**
 * SESSION PERMISSION POLICY: default-deny, matching safe Chromium defaults only.
 *
 * Everything sensitive (`clipboard-read`, `notifications`, `geolocation`, `midi`,
 * `hid`, `usb`, `serial`, `display-capture`, `persistent-storage`,
 * `top-level-storage-access`, cross-origin `clipboard-sanitized-write`,
 * cross-origin `storage-access`, `unknown`, etc.) stays DENIED on both handlers.
 *
 * The narrow exceptions match real Chrome without widening capability:
 * - `media` (camera/microphone): routed to the user-mediated prompt in
 *   `media-permissions.ts` when the `media` hook is installed (denied when absent).
 * - `background-sync`: allowed on both handlers across frames (matches Chrome
 *   default; carries no cross-origin credential or clipboard capability).
 * - `storage-access` (check handler, main frame only): answers `"granted"` for
 *   top-level `navigator.permissions.query({ name: "storage-access" })` as Chrome
 *   does, while cross-origin iframes stay denied on BOTH check and request so
 *   third-party cookies cannot silently unpartition.
 * - `clipboard-sanitized-write`: check handler answers `true` for main frame
 *   only (so `navigator.permissions.query({ name: "clipboard-write" })` natively
 *   answers `"granted"` in the top document and `"denied"` in iframes, without a
 *   main-world JS shim). Request handler requires BOTH `isMainFrame` AND
 *   `hooks.allowClipboardWrite(webContents.id)` (fail-closed when absent).
 *   Measured on Electron 45.1.0: Chromium asks `clipboard-sanitized-write` only
 *   when the document is focused and carries transient user activation; a
 *   gesture-less write or `readText()` asks `clipboard-read`, which stays denied.
 *
 * Both handlers still REPORT every ask (with which handler asked and what was
 * answered), because a permission that silently stops being requested is the one
 * thing this log exists to make visible.
 */
/** What the session handlers tell the rest of the app. */
export interface BrowserSessionHooks {
	/** A page asked for a permission (camera, geolocation, clipboard…). Reported
	 * for every ask, with the answer, because the trace somebody needs when a page's
	 * feature stops working is "what was requested, by which handler, and what did
	 * the host answer" — not silence. */
	onPermissionRequested?: (details: {
		/** The asking view's id, or -1 when Electron gave none (the startup
		 * probes the check handler runs with no `WebContents`). */
		webContentsId: number;
		origin: string;
		permission: string;
		/** What the session answered. Always false today (see the policy comment
		 * above the handlers); carried rather than assumed, so a future grant cannot
		 * hide behind a log line that always says "denied". */
		granted: boolean;
		/**
		 * Which of Electron's two handlers asked. They are not interchangeable, and a
		 * page that fails "even though the grant says yes" is exactly the case this
		 * disambiguates: the check handler runs FIRST and for probes, the request
		 * handler runs for the ask the page actually made.
		 */
		source: "request" | "check";
		/**
		 * For `media` only: the devices the ask named (a request's `mediaTypes`,
		 * a check's single `mediaType`); `[]` for a request that named none (the
		 * `<usermedia>` element's). Without it a correct camera-check denial after a
		 * microphone grant reads like a bug in the log (review R3).
		 */
		mediaTypes?: readonly string[];
	}) => void;
	/**
	 * Optional override for the session's `Accept-Language` list (comma-separated
	 * BCP-47 tags with NO `;q=` weights). Defaults to the OS locale + preferred
	 * system languages normalized by `browserAcceptLanguages()`.
	 */
	acceptLanguages?: string;
	/**
	 * Decide whether a main-frame `clipboard-sanitized-write` request on
	 * `webContentsId` may proceed. Absent = fail closed (every write request is
	 * refused, so a test or minimal install never grants clipboard writes).
	 */
	allowClipboardWrite?: (webContentsId: number) => boolean;
	/**
	 * Camera/microphone: the ONE permission that is not a constant refusal.
	 *
	 * ABSENT means `media` is denied like everything else, so a test or a session
	 * that installs the handlers alone never grants a capture device. Present, the
	 * request handler hands `media` requests (and only those) to `request`, which
	 * answers the callback exactly once — possibly much later, after the user
	 * decides — and the check handler answers `media` checks from `check`, which is
	 * true only for what the user already allowed. See `media-permissions.ts` for
	 * the human-only invariant.
	 */
	media?: {
		request: (
			input: MediaRequestInput,
			callback: (granted: boolean) => void,
		) => void;
		check: (input: MediaCheckInput) => boolean;
	};
	/**
	 * Decide one download attempt, for EVERY download on this session.
	 *
	 * WHY THE WHOLE DECISION AND NOT A NOTIFICATION (design §8): `will-download` is
	 * session-level (Electron's split — one browser session, N views), so the one
	 * handler Electron will call cannot know which tab a download belongs to unless
	 * this module asks the thing that does know which view the WebContents is. The
	 * hook therefore receives the item AND the id of the WebContents that started
	 * it, and answers whether the attempt may proceed and where it must be written.
	 *
	 * WHY THE DEFAULT IS A REFUSAL. Before the file-transfer feature this handler
	 * called `preventDefault()` unconditionally, on the reasoning recorded at the
	 * call site below. That remains the behaviour for a download the app was not
	 * asked to make — an ABSENT hook (a test that installs handlers alone, the
	 * cookie jar's own session) must never quietly save files.
	 */
	onDownload?: (
		item: DownloadItemLike,
		webContentsId: number,
	) => DownloadDecision;
	/** What was decided, for the app log and the chrome's download row. */
	onDownloadDecided?: (outcome: DownloadOutcome) => void;
	/** A line worth putting in the app log. */
	log?: (message: string) => void;
}

/** One attempt and what the host decided about it (never model-facing). */
export interface DownloadOutcome {
	webContentsId: number;
	url: string;
	filename: string;
	/** Where it was written, or null when the attempt was cancelled. */
	savePath: string | null;
	reason: string;
}

/**
 * Resolve the one browser session. Must be called after `app.whenReady()`:
 * `session` is not usable before it.
 */
export function resolveBrowserSession(): Session {
	return session.fromPartition(BROWSER_PARTITION);
}

/** Whether a session actually got the persistence it asked for. Published by
 * `status`, because "does my login survive a restart" should be one command. */
export function browserStoragePath(browserSession: Session): string | null {
	// `getStoragePath()` returns null for an in-memory session. It is the ONE
	// correct source for this path (design 5.3): the leaf directory name
	// Chromium picks for a partition is undocumented, so a hand-constructed
	// path here would be a guess that reads like a fact.
	return browserSession.getStoragePath();
}

/**
 * Install everything that belongs to the SESSION rather than to a view.
 *
 * The split is Electron's, not a preference: `setPermissionRequestHandler`,
 * `setPermissionCheckHandler`, `setUserAgent`, `will-download` are session-level
 * (there is exactly one browser session), while `setWindowOpenHandler` and the
 * navigation events are per-webContents and are installed per view by
 * `cdp.ts`/`index.ts`. Installing a session handler per view would be N copies
 * of one policy, which is how two views end up disagreeing.
 */
export function installBrowserSessionHandlers(
	browserSession: Session,
	hooks: BrowserSessionHooks = {},
): () => void {
	// Set BEFORE any view exists: Electron documents that `setUserAgent` "doesn't
	// affect existing WebContents", so a later call would silently leave the
	// first tab presenting the default Electron UA or bare Accept-Language.
	const acceptLanguages =
		hooks.acceptLanguages ??
		browserAcceptLanguages(
			app?.getLocale?.(),
			app?.getPreferredSystemLanguages?.(),
		);
	browserSession.setUserAgent(browserUserAgent(), acceptLanguages);
	// The string alone is not the identity: without this the tab's document
	// requests carry NO `Sec-CH-UA*` at all (measured; Electron has no browser-side
	// client-hints delegate), which is the inconsistency Google's sign-in check
	// can see. See `client-hints.ts` for the measurement and why the brand list is
	// the engine's own.
	const clientHints = installClientHints(
		browserSession,
		{
			chromeVersion: process.versions.chrome ?? "0",
			platform: process.platform,
			arch: process.arch,
			// macOS: the product version Chromium reports (`27.2.0` measured in both
			// this runtime and Chrome); Linux: the kernel release, as Chromium sends;
			// Windows: unused (`composeClientHints` omits that one hint there).
			// `getSystemVersion` is Electron's; a plain-Node test host has none.
			platformVersion:
				process.platform === "darwin" && process.getSystemVersion
					? process.getSystemVersion()
					: os.release(),
		},
		hooks.log,
		{ sessionUserAgent: browserUserAgent() },
	);

	// ONE REPORT, both handlers. The answer is a constant refusal; what the handlers
	// differ on is what Electron hands each of them, and the report says which one
	// asked (`source`) so a page that fails "even though the log says granted" is
	// diagnosable. Electron "automatically approve[s] all permission requests
	// unless the developer has manually configured a custom handler", and "most web
	// APIs do a permission check then make a request if the check is denied" — so
	// BOTH handlers must be installed; one alone is a hole.
	const report = <T extends boolean = false>(
		source: "request" | "check",
		webContentsId: number | null,
		permission: string,
		origin: string,
		granted: T = false as T,
		mediaTypes?: readonly string[],
	): T => {
		hooks.onPermissionRequested?.({
			webContentsId: webContentsId ?? -1,
			origin,
			permission,
			granted,
			source,
			...(mediaTypes ? { mediaTypes } : {}),
		});
		return granted;
	};
	const topUrlOf = (webContents: WebContents | null | undefined): string => {
		try {
			return webContents && !webContents.isDestroyed()
				? webContents.getURL()
				: "";
		} catch {
			return "";
		}
	};
	browserSession.setPermissionRequestHandler(
		(webContents, permission, callback, details) => {
			const media = hooks.media;
			if (permission === "media" && media && webContents) {
				const mediaDetails = details as {
					securityOrigin?: string;
					requestingUrl?: string;
					mediaTypes?: string[];
				};
				const requestingOrigin =
					mediaDetails?.securityOrigin || mediaDetails?.requestingUrl || "";
				// The answer may come long after this handler returns (the user is
				// being asked), so the report is written when it is known, not now.
				media.request(
					{
						webContentsId: webContents.id,
						topUrl: topUrlOf(webContents),
						requestingOrigin,
						mediaTypes: mediaDetails?.mediaTypes,
					},
					(granted) =>
						callback(
							report(
								"request",
								webContents.id,
								permission,
								requestingOrigin,
								granted === true,
								mediaDetails?.mediaTypes ?? [],
							),
						),
				);
				return;
			}
			const requestingUrl =
				typeof details?.requestingUrl === "string" ? details.requestingUrl : "";
			if (permission === "background-sync") {
				callback(
					report(
						"request",
						webContents?.id ?? null,
						permission,
						requestingUrl,
						true,
					),
				);
				return;
			}
			if (permission === "clipboard-sanitized-write") {
				const isMainFrame =
					(details as { isMainFrame?: boolean } | undefined)?.isMainFrame ===
					true;
				// Fail closed when `webContents` is absent, frame is not explicitly
				// main, or `hooks.allowClipboardWrite` is absent.
				const granted =
					Boolean(webContents) &&
					isMainFrame &&
					hooks.allowClipboardWrite?.(webContents.id) === true;
				callback(
					report(
						"request",
						webContents?.id ?? null,
						permission,
						requestingUrl,
						granted,
					),
				);
				return;
			}
			callback(
				report("request", webContents?.id ?? null, permission, requestingUrl),
			);
		},
	);
	browserSession.setPermissionCheckHandler(
		(webContents, permission, requestingOrigin, details) => {
			const media = hooks.media;
			if (permission === "media" && media) {
				const origin = requestingOrigin || details?.requestingUrl || "";
				const mediaType = (details as { mediaType?: string } | undefined)
					?.mediaType;
				return report(
					"check",
					webContents?.id ?? null,
					permission,
					origin,
					media.check({
						webContentsId: webContents?.id ?? null,
						topUrl: topUrlOf(webContents),
						requestingOrigin: origin,
						mediaType,
					}) === true,
					mediaType ? [mediaType] : [],
				);
			}
			const isMainFrame =
				(details as { isMainFrame?: boolean } | undefined)?.isMainFrame ===
				true;
			// Safe Chromium defaults only: background-sync (all frames), main-frame
			// clipboard-sanitized-write (native clipboard-write query), and main-frame
			// storage-access (third-party iframes, missing webContents, and unknown
			// frame contexts fail closed on both handlers).
			const granted =
				permission === "background-sync" ||
				((permission === "clipboard-sanitized-write" ||
					permission === "storage-access") &&
					Boolean(webContents) &&
					isMainFrame);
			return report(
				"check",
				webContents?.id ?? null,
				permission,
				// Electron calls this handler with an empty origin during the
				// per-webContents startup probes (media, geolocation, app install), so the
				// documented `requestingUrl` is preferred when it is there: an
				// "(unknown origin)" line for a probe the PAGE caused is exactly the line
				// somebody needs when a site's permission stops working.
				requestingOrigin || details?.requestingUrl || "",
				granted,
			);
		},
	);

	// Downloads. THE PRE-FEATURE RULE IS STILL THE DEFAULT — a download the app was
	// not asked to make is cancelled, because one landing in the user's own
	// Downloads folder under a page-chosen name is a worse outcome than a message
	// saying so. What changed is that a tab with an ARMED `download` call answers
	// instead: the harness composes the directory, the host writes the file there
	// under a sanitised name, and Python decides about the bytes afterwards
	// (design §5, §10). The decision itself lives in `downloads.ts`; this handler
	// owns only the two Electron facts it cannot get for itself — the item, and the
	// WebContents that started it.
	const onDownload = (
		event: Event,
		item: DownloadItem,
		webContents: WebContents,
	): void => {
		const webContentsId = webContents?.id ?? -1;
		const decision = hooks.onDownload?.(item, webContentsId) ?? {
			cancel: true,
			reason: "background downloads are not supported",
		};
		if (decision.cancel) event.preventDefault();
		const outcome: DownloadOutcome = {
			webContentsId,
			url: item.getURL(),
			filename: item.getFilename(),
			savePath: decision.cancel ? null : item.getSavePath(),
			reason: decision.reason,
		};
		if (decision.cancel) {
			hooks.log?.(
				`[browser] cancelled a download from ${outcome.url}: ${decision.reason}`,
			);
		}
		hooks.onDownloadDecided?.(outcome);
	};
	browserSession.on("will-download", onDownload);
	// The persistent partition survives a host/window lifecycle. Keeping this
	// attempt's listener would route one download through several stale owners.
	// Remove only our listener; the permission-denying session policy stays set.
	return () => {
		browserSession.removeListener("will-download", onDownload);
		clientHints.detach();
	};
}

/** Which of the three honest buttons was pressed (design 5.4). */
export type ClearWhat = "cookies" | "cache" | "everything";

/**
 * The suggestion history, as this module is allowed to see it.
 *
 * STRUCTURAL, because the store is the host's document and this module owns the
 * Chromium session: passing the store itself would make `profile.ts` depend on
 * the suggestion index, and passing nothing would leave "clear everything"
 * silently keeping a list of every page the user visited.
 */
export interface HistoryClearer {
	clear(): void;
	clearOrigin(origin: string): void;
}

/**
 * Clear browsing data.
 *
 * Three named operations rather than one, and the design is explicit about why:
 * "Clear cookies and site data", "Clear cache" and "Clear everything" each do
 * one thing a user can predict. `clearData` is used rather than the older
 * narrower `clearStorageData` because it is the documented "more thorough"
 * call, and `flushStorageData` is called FIRST so a just-written cookie is on
 * disk rather than in a buffer this is about to redefine.
 *
 * Deliberately NOT cleared: the approval store and `session.json`. They are
 * policy, not browsing data (design 5.4/9.4) — "clear browsing data" and "revoke
 * approvals" are different user intentions, and clearing cookies must not
 * silently restore a deny state.
 */
export async function clearBrowsingData(
	browserSession: Session,
	what: ClearWhat,
	history?: HistoryClearer | null,
): Promise<void> {
	browserSession.flushStorageData();
	if (what === "cache") {
		// CACHE IS NOT HISTORY: clearing a cache is a performance action, and
		// forgetting every page the user visited because a page loaded slowly would
		// be a surprise they could not undo.
		await browserSession.clearCache();
		return;
	}
	if (what === "cookies") {
		// COOKIES ARE NOT HISTORY either: logging out of every site must leave the
		// suggestions the user relies on alone, exactly as it leaves `session.json`
		// and the approval store alone. Only the explicit "everything" clears it.
		await browserSession.clearData({
			dataTypes: [
				"cookies",
				"localStorage",
				"indexedDB",
				"serviceWorkers",
				"fileSystems",
				"webSQL",
				"backgroundFetch",
			],
		});
		// A site's `Accept-CH` opt-in is site data it wrote; logging out of every
		// site must not leave a per-site pattern that re-identifies the user.
		forgetClientHintOptIns(browserSession);
		return;
	}
	// "everything": the same call with no filter, plus the cache — `clearData`'s
	// `cache` type does not include the HTTP disk cache on every platform, and a
	// user who asked for everything should not keep it.
	await browserSession.clearData();
	await browserSession.clearCache();
	forgetClientHintOptIns(browserSession);
	// HISTORY IS PART OF "EVERYTHING": a user who asked for all browsing data to
	// be gone would be misled by a local list of every URL they visited surviving
	// the clear. The snapshot is deleted synchronously inside `clear()`, so this
	// await cannot return before the document is gone.
	history?.clear();
}

/**
 * Clear ONE origin's browsing data, for "forget this site" (design 9.4).
 *
 * The per-origin counterpart of `clearBrowsingData`, and it is a separate
 * function rather than a parameter on it because the two answer different user
 * intentions: the three named buttons are "log me out of everything / of this
 * app's cache", while this one is "this site, gone". It clears cookies and the
 * site's own storage, and it deliberately does NOT touch the approval store —
 * `forgetSite` in the host calls this AND revokes, and the copy in the chrome
 * says both, because a user who thinks one of the two happened and got the other
 * has been misled about their privacy either way.
 *
 * `originMatchingMode: "origin-in-all-contexts"` rather than the default: the
 * default (`third-parties-included`) also removes data other sites stored in a
 * third-party context on this origin's pages, which is a broader blast radius
 * than the user asked for.
 */
export async function clearOriginData(
	browserSession: Session,
	origin: string,
	history?: HistoryClearer | null,
): Promise<void> {
	browserSession.flushStorageData();
	await browserSession.clearData({
		origins: [origin],
		originMatchingMode: "origin-in-all-contexts",
		dataTypes: [
			"cookies",
			"localStorage",
			"indexedDB",
			"serviceWorkers",
			"fileSystems",
			"webSQL",
			"backgroundFetch",
			"cache",
		],
	});
	// "Forget this site" is one intention, so the suggestion history for the
	// origin goes with its cookies. Other origins' rows are untouched.
	history?.clearOrigin(origin);
	forgetClientHintOptIns(browserSession, origin);
}

/** Write any buffered DOMStorage to disk. Called on quit so a hard kill does not
 * lose storage that was just written. */ export function flushBrowserStorage(
	browserSession: Session,
): void {
	try {
		browserSession.flushStorageData();
	} catch {
		// A session torn down under us is not an error worth failing a quit over.
	}
}
