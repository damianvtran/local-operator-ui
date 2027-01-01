import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	type BrowserWindow,
	type DidCreateWindowDetails,
	type Event,
	Menu,
	WebContentsView,
	type WebFrameMain,
	app,
	clipboard,
	ipcMain,
	shell,
	systemPreferences,
	webContents,
	webFrameMain,
} from "electron";
import { t } from "../../i18n";
import {
	type BrowserChord,
	browserChordIntent,
} from "../../shared/browser-chord";
import type { ExtensionUpdateReport } from "../../shared/browser-extensions";
import { startConsoleHost } from "../console";
import type { ConsoleCompletionNotifier } from "../console/completion";
import { isConsoleDispatchMethod } from "../console/dispatch";
import { ConsoleError } from "../console/errors";
import {
	type AddressOverlayProbeAction,
	DEV_DRIVER_ADDRESS_OVERLAY_EVENT,
} from "../dev-driver";
import type { UserShellPath } from "../shell-path";
import {
	WebauthnChooser,
	type WebauthnRequestSource,
	attachWebauthnChooser,
	installWebauthn,
} from "../webauthn";
import type { WindowShow } from "../window-mode";
import {
	type RaiseReport,
	focusBrowserChordTarget,
	presentPopupWindow,
} from "../window-raise";
import { providerFrameFocused } from "./actions/auth-prompt-input";
import {
	HumanClipboardActivations,
	allowAgentClipboardWrite,
	clearHostClipboardArm,
	isHumanClipboardActivationKey,
	onHostClipboardArm,
} from "./actions/clipboard-shim";
import { ISOLATED_WORLD_ID } from "./actions/page";
import { discardRecordingForAuthPrompt } from "./actions/recording";
import {
	createRecordingEncoderService,
	disposeAllRecordingEncoders,
} from "./actions/recording-encoder-host";
import {
	AddressOverlayController,
	type AddressOverlayFacts,
} from "./address-overlay";
import { ApprovalStore, type ConsentDecision } from "./approvals";
import {
	ApprovalsOverlayController,
	approvalsExpiryDelay,
	approvalsOverlayEnabled,
} from "./approvals-overlay";
import {
	browserChromeOwnsChord,
	browserPageOwnsChord,
	browserWindowForeground,
	createBrowserChordRouter,
} from "./browser-chord";
import { observeBrowserLocale } from "./browser-locale";
import { CdpPool } from "./cdp";
import chromeSurfacePreload from "./chrome-surface.preload.js?asset";
import { CompositeBridge, type CompositeSource } from "./composite-bridge";
import {
	type ConsentAttentionPayload,
	consentClickHandler,
} from "./consent-click";
import { ConsentNotifier } from "./consent-notifier";
import { DownloadArmer } from "./downloads";
import type { DriveableView } from "./electron-types";
import { BrowserHostError } from "./errors";
import { extensionIdOfUrl, extensionsAdapter } from "./extensions/adapter";
import {
	AuthRequests,
	inlineAutofillProvider,
	isInlineMenuDocument,
	providerDocumentInfo,
} from "./extensions/auth-request";
import webStorePreload from "./extensions/chrome-web-store/chrome-web-store.preload.js?asset";
import { installExtensionDialogs } from "./extensions/dialogs";
import { ExtensionManager } from "./extensions/manager";
import {
	isExtensionDocumentUrl,
	mustReloadOnOwnerChange,
	refusesExtensionSubframe,
} from "./extensions/subframe-policy";
import { TabEngagement } from "./extensions/tab-engagement";
import {
	WEBSTORE_ORIGIN,
	WEB_STORE_PRELOAD_ID,
	registerWebStoreBridge,
} from "./extensions/webstore";
import {
	applyGoogleAuthUserAgent,
	googleAuthCommitUserAgentPlan,
	isGoogleAuthUrl,
} from "./google-auth-identity";
import {
	BrowserHost,
	isReportableLoadFailure,
	sessionRequesterOf,
} from "./host";
import { armInternalNavigation, displayUrlFor } from "./internal-pages";
import {
	PRODUCT_ADDRESS_OVERLAY_EVENT,
	type RegisterBrowserIpcOptions,
	registerBrowserIpc,
	unregisterBrowserIpc,
} from "./ipc";
import {
	type BrowserAvailability,
	MAX_START_ATTEMPTS,
	StartupRollback,
	startWithRetries,
} from "./lifecycle";
import {
	hasLogCapture,
	recordConsoleMessage,
	startLogCapture,
	stopLogCapture,
} from "./log-capture";
import {
	MediaPermissions,
	SYSTEM_SETTINGS_URL,
	type SystemMediaAccess,
} from "./media-permissions";
import {
	type NativeAuthSource,
	NativePasskeyNotice,
	dismissNativePasskeyNoticeOnEscape,
	dismissPasskeyNotice,
	passkeyNoticeFor,
} from "./native-passkey-notice";
import { paneNavigationDirection } from "./navigation-chord";
import { OwnershipLedger } from "./ownership";
import { buildPageContextMenuItems } from "./page-context-menu";
import { keepPageOutOfWindowDragRegions } from "./page-drag-regions";
import {
	PASSKEY_PENDING_MS,
	PASSKEY_PENDING_WITH_PLATFORM_MS,
	PasskeyNotices,
	type PasskeyOpenOutcome,
	continuePasskeyNoticeInUserTab,
	openPasskeyNoticeInSystemBrowser,
	passkeyShimSource,
	shouldInjectPasskeyShim,
} from "./passkey-notice";
import {
	type PopupOpenerOwner,
	decidePopup,
	isLinkTabRecord,
	linkLoadLeftNoPage,
	routePopup,
} from "./popups";
import { feedInputEvent, feedMouseEvent } from "./presence/input-feed";
import {
	BROWSER_PARTITION,
	type ClearWhat,
	type HistoryClearer,
	browserStoragePath,
	browserUserAgent,
	clearBrowsingData,
	clearOriginData,
	flushBrowserStorage,
	installBrowserSessionHandlers,
	resolveBrowserSession,
} from "./profile";
import {
	BACKGROUND_VIEWPORT,
	type TabRecord,
	TabRegistry,
	parseSurface,
	sessionMayAdopt,
	surfaceToken,
} from "./registry";
import { type RpcServer, startRpcServer } from "./rpc";
import {
	type RestoreReport,
	SessionCookieVault,
	sessionCookiePaths,
} from "./session-cookies";
import {
	HIDDEN_COOKIE_JAR_WEB_PREFERENCES,
	browserProfileCipher,
	createHiddenCookieJarTarget,
} from "./session-cookies-electron";
import {
	BrowserSessionStore,
	SESSION_FILENAME,
	captureTabs,
	readSession,
	scrubSessionFileCallbacks,
} from "./session-store";
import { permittedScheme } from "./settle";
import {
	BrowserStateWriter,
	mintSessionKey,
	stateFilePath,
} from "./state-file";
import {
	makeFaviconFetch,
	makeNativeImageDecoder,
} from "./tab-favicon-electron";
import { HeldPopups, holdsPopup } from "./user-attention";
import {
	configurePslRules,
	domainScopeAvailable,
} from "./vendor/driver/origin-policy";
import { PSL_RULES } from "./vendor/driver/psl.gen";
import {
	BackgroundThrottleKeeper,
	setBrowserViewPresented,
} from "./view-presentation";

// Unpresented tabs stay hidden (`setVisible(false)`) and detached from
// `window.contentView`, and remain background-throttled at rest rather than
// globally disabling Chromium occlusion throttling. `BackgroundThrottleKeeper`
// wakes eligible agent tabs on demand under a lease (with a bounded idle grace
// window), pairing `setBackgroundThrottling(false)`, CDP focus emulation, and
// a one-shot wake frame subscription pulse without keeping idle or user tabs
// burning CPU/GPU frames in the background.

/**
 * The browser host: wiring, lifecycle, and the per-view security handlers.
 * Design: docs/design/ui-browser-tab.md 5.1 (the session), 11.1-11.6 (views,
 * layout, focus, session wiring, navigation/popups/permissions/downloads), 11.7
 * (the trust boundary), 3(a) (the loopback endpoint).
 *
 * WHY one entry point: the pieces have a strict order — the partition must exist
 * before any view, the user agent must be set before any view, the RPC port must
 * be bound before the state file names it — and every one of them must be torn
 * down together when the app quits. Spread across call sites, one of them ends up
 * half-applied.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO: it never shows, raises or activates
 * anything (see the repo's window-mode guard, which scans this directory) — a
 * popup's presentation goes through `window-raise.ts`'s `presentPopupWindow`,
 * the same way a consent banner's click comes forward. It also never attaches a
 * view to `session.defaultSession`, and it never exposes CDP on a socket. The
 * driven views are children of the window's content view and nothing else.
 */

/**
 * Whether a navigation must be refused: http(s) only, `about:blank` the one
 * allowed `about:` URL, compared on a PARSED url — design 11.6 is explicit that
 * a `startsWith` comparison is not a check. `file:`, `javascript:`, `data:`,
 * `blob:`, `chrome:`, `devtools:` and every `about:` other than `about:blank`
 * are refused. Shared by the driven views and by the windows they open, because
 * a popup enforces the same scheme rule as the view it came from.
 */
function refusesNavigation(rawUrl: string): boolean {
	try {
		const url = new URL(rawUrl);
		if (url.protocol === "about:") return url.href !== "about:blank";
		return !permittedScheme(url);
	} catch {
		return true;
	}
}

export interface StartBrowserHostOptions {
	/** The app's main window: the surface the browser views are added to. */
	window: BrowserWindow;
	/** The trusted renderer URL, for the IPC sender check. */
	expectedUrl: string;
	/** App-owned boolean only: no origin, requester, or content leaves the host. */
	onPendingConsentChanged?: (pending: boolean) => void;
	appVersion: string;
	/** `userData` — where the approvals store, `session.json` and the extensions
	 * directory live. */
	userDataDir: string;
	/**
	 * The launch plan's own answer to "would this window be brought forward?".
	 *
	 * Passed in rather than read here so this module never has to decide whether a
	 * window may come up: `window-raise.ts` is the only module that does, and the
	 * one thing the value is used for is the OPPOSITE direction — suppressing a
	 * consent banner when nobody is at the screen (design 11.4).
	 */
	windowShow: "focus" | "inactive" | "never";
	/**
	 * The app's vetted door to the OS URL handlers (`openVettedExternal` bound to
	 * `shell.openExternal`, in `src/main/index.ts`). Injected rather than imported
	 * so this module never holds a second opinion about what may leave the app, and
	 * so a rig can stub the opener instead of launching a real browser.
	 */
	openExternal: (url: string) => Promise<PasskeyOpenOutcome>;
	/**
	 * The launch plan's `backgroundThrottling`, forwarded for the same reason
	 * `windowShow` is: a hidden popup must render like a shown one (a capture of it
	 * is evidence), so `headless`/`inactive` runs hold the page at full rate and
	 * `normal` keeps the platform's own throttling — one decision, made in
	 * `window-mode.ts`, applied here rather than re-derived.
	 */
	backgroundThrottling: boolean;
	/**
	 * Where a raise reports its one line, so a consent banner's click is
	 * attributable the way every other raise is.
	 *
	 * OPTIONAL, and it is the app's own logger that supplies it: the raise itself is
	 * `window-raise.ts`'s decision, and this module's only part in it is to say that
	 * the OPERATOR asked — which is what the `banner-click` trigger records.
	 */
	reportRaise?: RaiseReport;
	/**
	 * Where a consent click goes when the window it was raised for is GONE.
	 *
	 * A banner outlives its window (macOS keeps it in Notification Center) and the
	 * click then arrives with nothing to deliver to — the operator's own reported
	 * state, since the app stays alive in the Dock. Window creation is the app's
	 * business, so this module does not make one: it hands the request up, exactly as
	 * `window-raise.ts` owns the raise and `desktop-notifier.ts` owns the completion
	 * banner's recreate path. Absent, the click reports the no-window line and
	 * returns — the behaviour the app had before the guard, minus the throw.
	 */
	reopenConsent?: (payload: ConsentAttentionPayload) => void;
	/**
	 * The app's notifier, forwarded verbatim to the console host so a console
	 * surface's completion can be raised as a banner (design 12.3). The console rides
	 * this endpoint (design 10.1) but NOT this notifier's opinions: the notifier owns
	 * the delivery gate, the claim and the click, and this module only hands it over.
	 */
	notifier?: ConsoleCompletionNotifier;
	/**
	 * The console's offscreen capture document and the preload it needs (design
	 * 13.2/13.3). Both come from the app because only the app knows where its own
	 * bundle lives: the console host is handed URLs, never paths it guesses.
	 *
	 * Absent means no capture view, which the host reports as the typed
	 * `capture_unavailable` refusal rather than as a blank frame.
	 */
	consoleCaptureUrl?: string;
	preloadPath?: string;
	/**
	 * The user's own login-shell PATH (`../shell-path`), forwarded to the console
	 * host so a surface behaves like the user's terminal. The app builds ONE of
	 * these and hands it here and to the backend, so the two consumers cannot
	 * answer "what is this user's PATH" differently.
	 */
	userShellPath?: UserShellPath;
	/**
	 * S1's inert address overlay, resolved by the app from its launch gate.
	 *
	 * Absent means off, which is every ordinary launch: the host then owns no
	 * controller at all, registers no probe channel and adds no native child. The
	 * document URL is the app's own trusted packaged document, derived from the
	 * same renderer URL the sender checks use — never a caller-supplied path.
	 */
	addressOverlay?: {
		enabled: boolean;
		list?: boolean;
		/** S3: the launch gate's visible-probe fact, forwarded to facts only. */
		visible?: boolean;
		/**
		 * S4b: the launch's PRODUCT chrome. True on darwin for an ordinary launch;
		 * false when a probe gate armed instead, so the probe keeps its own channel
		 * and the product never writes to the dev-driver's event stream.
		 */
		product?: boolean;
		documentUrl: string;
	};
	/**
	 * The approvals card (default-on since S6d). `src/main/index.ts` passes it on
	 * every launch; the kill switch (`..._OVERLAY_DISABLE=1`) is read here, so a
	 * disabled launch builds no controller and no child. Absent means no card
	 * only for an embedder or a test that omits it. The document URL is the app's
	 * trusted packaged sibling.
	 */
	approvalsOverlay?: {
		enabled: boolean;
		documentUrl: string;
		/** S6b's purpose-built preload for the card document. */
		preloadPath: string;
	};
	/**
	 * The hidden H.264 encoder window behind `record_start {quality: "high"}`. Both
	 * values are the app's own bundled files, derived from the trusted renderer URL
	 * and `__dirname` in `src/main/index.ts`, never caller-supplied. Absent means
	 * `high` is refused `record_quality_unavailable` and `standard` is unchanged.
	 */
	recordingEncoder?: {
		documentUrl: string;
		preloadPath: string;
	};
	log: (message: string) => void;
	/** Debug-level log: the human/agent arbiter's observed hold durations
	 * (counts and milliseconds only). Falls back to `log`. */
	debug?: (message: string) => void;
}

export interface BrowserHostHandle {
	chords: ReturnType<typeof createBrowserChordRouter>;
	host: BrowserHost;
	port: number;
	profileDir: string;
	agentTabs: () => number;
	/** What the last restore of session-only cookies did. Exposed so an evidence
	 * run can report it without reading the log, and so a test can assert the
	 * restore ran before any page loaded. */
	sessionCookies: () => RestoreReport | null;
	/** The S1 probe, internal to this host: present only when the launch gate
	 * passed. It is deliberately NOT a browser-tool wire method — the agent-facing
	 * protocol is unchanged, and this surface takes an exact enum action and no
	 * arguments. */
	addressOverlay?: (
		action: AddressOverlayProbeAction,
		argument?: unknown,
	) => Promise<AddressOverlayFacts>;
	stop: () => Promise<void>;
}

/**
 * The running host, for the app's quit path.
 *
 * Module-level because the quit path is registered at the bottom of
 * `src/main/index.ts`, where the host handle is not in scope. A single slot is
 * honest about the fact that this app runs one host.
 */
let activeHost: BrowserHostHandle | null = null;

/**
 * The quit path's history flush.
 *
 * REGISTERED ONCE, at module load, and it reads `activeHost` at the moment the
 * event fires: an `app.on` per host would accumulate a listener per restart,
 * each holding a dead host. The stop path ALSO flushes (`stop()` above): a
 * window close is not a quit, and the history the user just visited must be on
 * disk either way. `before-quit` is kept because a quit can begin before the
 * stop's async work reaches the host.
 */
app.on("before-quit", () => {
	activeHost?.host.flushHistory();
	activeHost?.host.flushFavicons();
});

/**
 * Return the active browser host's sanitized favicon store for the renderer's
 * `lo-favicon://` protocol handler, or `null` before startup / after teardown.
 */
export function getActiveBrowserFaviconStore() {
	return activeHost?.host.tabFavicons ?? null;
}

/** Explicit menu clicks use the same owner decision as keys. Outside the browser
 * the caller retains its original app-window action, never a global tab binding. */
/** Cap per-tab passkey frame tracking so pages creating iframes stay bounded. */
const MAX_PASSKEY_FRAME_STATE = 128;

/** Session frame preload id supplying Chrome's `window.chrome` surface on http(s). */
const CHROME_SURFACE_PRELOAD_ID = "local-operator-chrome-surface";

/** The pre-existing app zoom listener is registered before the browser hook.
 * Route its browser-owned zoom keys here FIRST, including rejected repeats/IME,
 * so they cannot change the app before our hook sees the same input. */
export function routeBrowserZoomInput(
	event: { preventDefault(): void },
	input: import("../../shared/browser-chord").BrowserChordInput,
): boolean {
	const candidate = browserChordIntent(
		{ ...input, isAutoRepeat: false, isComposing: false },
		process.platform,
	);
	if (!candidate?.startsWith("zoom-") || !activeHost) return false;
	return activeHost.chords.chromeInput(event, input);
}

export function routeBrowserMenu(intent: BrowserChord): boolean {
	return activeHost?.chords.menu(intent) ?? false;
}

/** The in-flight stop, so a second caller waits for the first instead of
 * returning while the first is still writing the session-cookie snapshot. */
let stopping: Promise<void> | null = null;

/** Whether a stop is still owed: a running host, or a stop that has not settled.
 * Read by the app's quit path, which has to hold the quit until the
 * session-cookie snapshot the stop writes is on disk. */
export function browserHostStopPending(): boolean {
	return activeHost !== null || stopping !== null || starting !== null;
}

/**
 * Stop the host if one is running.
 *
 * Safe to call when nothing started (a disabled host, a failed start) and safe to
 * call twice. What it is NOT relied on for is discovery: if the process dies
 * without this running, the leftover state file names a dead pid, which the
 * Python side classifies as ABSENT without probing — a crash leaves a harmless
 * record rather than a phantom host.
 *
 * Idempotent AND awaitable: a second caller gets the first call's promise rather
 * than an immediate return. The session-cookie snapshot runs inside this stop, so
 * a quit path that awaited a no-op second call could exit before the snapshot was
 * on disk while reporting that it had stopped cleanly.
 */
export async function stopBrowserHost(): Promise<void> {
	if (stopping) return stopping;
	if (starting) {
		cancelStartup = true;
		stopping = starting
			.catch(() => null)
			.then(async () => {
				const current = activeHost;
				activeHost = null;
				if (current) await current.stop();
				else unregisterBrowserIpc();
			})
			.finally(() => {
				stopping = null;
			});
		return stopping;
	}
	const handle = activeHost;
	activeHost = null;
	if (!handle) {
		unregisterBrowserIpc();
		return;
	}
	stopping = handle.stop().finally(() => {
		stopping = null;
	});
	return stopping;
}

/**
 * Is the browser host enabled for this run?
 *
 * On by default, which is a decision rather than an oversight: the state file is
 * how a session DISCOVERS the host, so a host that only starts behind a setting
 * is invisible until the user finds the setting. The environment variable exists
 * for isolated runs (QA, the evidence script) that must be able to assert "no
 * host, no state file" without going through the UI.
 */
export function browserHostEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const flag = env.LOCAL_OPERATOR_UI_BROWSER_HOST?.trim().toLowerCase();
	return !(flag === "0" || flag === "false" || flag === "off");
}

// Stable across same-process window reattachment, different after an app restart.
// This labels a transport generation only; tabs still require their durable proof.
const hostInstanceId = randomUUID();
let starting: Promise<BrowserHostHandle> | null = null;
let startingWindow: BrowserWindow | null = null;
let cancelStartup = false;

export function startBrowserHost(
	options: StartBrowserHostOptions,
): Promise<BrowserHostHandle> {
	if (starting) {
		if (startingWindow === options.window) return starting;
		return starting
			.catch(() => null)
			.then(async () => {
				await stopBrowserHost();
				return startBrowserHost(options);
			});
	}
	if (stopping) return stopping.then(() => startBrowserHost(options));
	if (activeHost) return Promise.resolve(activeHost);
	cancelStartup = false;
	startingWindow = options.window;
	let availability: BrowserAvailability = {
		status: "starting",
		attempt: 1,
		maxAttempts: MAX_START_ATTEMPTS,
		message: null,
		canRetry: false,
	};
	const bindings: Partial<RegisterBrowserIpcOptions> = {};
	const notify = (): void => {
		if (!options.window.isDestroyed())
			options.window.webContents.send("browser-state-changed");
	};
	// Install handlers synchronously, before an initializer can await anything.
	// They belong to the window lifecycle, not to one attempt; retries replace
	// only the ready bindings, so a renderer never sees a missing read handler.
	// Clear any handlers a PREVIOUS invocation of this window left behind (an
	// exhausted startup keeps them live on purpose, because the window is still
	// open and the renderer must read the typed `unavailable` projection rather
	// than a missing-handler error) so a later start re-registers idempotently
	// instead of hitting Electron's "Attempted to register a second handler"
	// throw. Synchronous, with no await between remove and register, so no read
	// can interleave and observe the gap.
	unregisterBrowserIpc();
	registerBrowserIpc({
		window: () => options.window,
		/**
		 * The launch plan's own answer, not a second reading of the mode: `headless`
		 * is the only mode whose `windowShow` is `"never"` (`src/main/window-mode.ts`
		 * WINDOW_BEHAVIOUR), so this is the headless fact the tab menu's popup gate
		 * consumes.
		 */
		headless: options.windowShow === "never",
		extensions: (request) =>
			bindings.extensions?.(request) ??
			Promise.resolve({ extensions: [], ok: false }),
		expectedUrl: options.expectedUrl,
		host: () => bindings.host?.() ?? null,
		onTrustedTabSelection: (tabId) => bindings.onTrustedTabSelection?.(tabId),
		webauthn: () => bindings.webauthn?.() ?? null,
		// Read through `bindings` per call like every other slot: a retried start
		// replaces the slot, and a handler must never hold a stale attempt's notices.
		passkeyNotice: {
			dismiss: (tabId, at) =>
				bindings.passkeyNotice?.dismiss(tabId, at) ?? false,
			openInSystemBrowser: async (tabId, at) =>
				bindings.passkeyNotice?.openInSystemBrowser(tabId, at) ?? {
					ok: false,
					reason: "the passkey notice is not available",
				},
			continueInUserTab: async (tabId, at) =>
				bindings.passkeyNotice?.continueInUserTab?.(tabId, at) ?? {
					ok: false,
					reason: t("ui.browser.browser_passkey_notice.continue_unavailable"),
				},
		},
		userAttention: {
			open: (tabId) => bindings.userAttention?.open(tabId) ?? false,
		},
		mediaPermission: {
			decide: async (tabId, id, decision, trusted, isCurrent) =>
				(await bindings.mediaPermission?.decide(
					tabId,
					id,
					decision,
					trusted,
					isCurrent,
				)) ?? false,
			openSystemSettings: async (tabId, id) =>
				(await bindings.mediaPermission?.openSystemSettings(tabId, id)) ??
				false,
		},
		// Per call through `bindings`, so a retried start's bridge answers.
		composite: {
			ack: (payload) => bindings.composite?.ack(payload) ?? false,
			consumer: (ready) => bindings.composite?.consumer(ready),
		},
		focusPage: () => {
			const record = bindings.host?.()?.registry.activeTab;
			const target = record?.presented
				? webContents.fromId(record.view.webContents.id)
				: null;
			if (target)
				focusBrowserChordTarget(options.window, target, options.windowShow);
		},
		availability: () => availability,
		clearData: async (what) => {
			if (!bindings.clearData)
				throw new Error("browser_unavailable: The browser is not ready.");
			return bindings.clearData(what);
		},
		revealDownloads: async () => {
			if (!bindings.revealDownloads)
				throw new Error("browser_unavailable: The browser is not ready.");
			return bindings.revealDownloads();
		},
		// The recovery click on the `unavailable` state (round 1, D1a). It restarts
		// THIS module's host for the same window — the same call `createWindow`
		// makes — so the retry travels the one lifecycle path rather than a second,
		// parallel start. A doubled click needs no guard of its own:
		// `startBrowserHost` is already single-flight (a second call for the same
		// window returns the in-flight `starting` promise), which QA's concurrent
		// probe confirmed — three simultaneous retries produced ONE startup
		// sequence. Adding a local guard beside that would be a second mechanism
		// for a rule the module already owns (round 2, Q-R2-2).
		retry: async () => {
			await startBrowserHost(options).catch(() => {});
		},
		/*
		 * S1's probe channel is registered ONLY when this launch's gate passed, and
		 * then it reads the current attempt's callback through `bindings` (a retry
		 * replaces it) rather than capturing a controller here.
		 */
		...(options.addressOverlay?.product === true
			? {
					addressOverlayProduct: (payload: unknown): Promise<unknown> => {
						const project = bindings.addressOverlayProject;
						if (!project) {
							throw new Error(
								"address_overlay_unavailable: the overlay controller is not running.",
							);
						}
						return project(payload);
					},
				}
			: {}),
		...(options.addressOverlay?.enabled
			? {
					addressOverlayProbe: (
						action: AddressOverlayProbeAction,
						argument?: unknown,
					): Promise<AddressOverlayFacts> => {
						const probe = bindings.addressOverlayProbe;
						if (!probe) {
							throw new Error(
								"address_overlay_unavailable: the overlay controller is not running.",
							);
						}
						return probe(action, argument);
					},
					/* S2's projection. Registered only with the S1 probe, because the
					 * projection can only drive a child the probe's gate also armed. The
					 * current attempt's handler is read through `bindings` per call, like
					 * the probe above, so a retry cannot leave a stale controller. */
					...(options.addressOverlay.list === true
						? {
								addressOverlayProject: (payload: unknown): Promise<unknown> => {
									const project = bindings.addressOverlayProject;
									if (!project) {
										throw new Error(
											"address_overlay_unavailable: the overlay controller is not running.",
										);
									}
									return project(payload);
								},
							}
						: {}),
				}
			: {}),
		log: options.log,
	});
	starting = startWithRetries({
		cancelled: () => cancelStartup || options.window.isDestroyed(),
		publish: (next) => {
			availability = next;
			notify();
		},
		log: options.log,
		start: async () => {
			const handle = await initializeBrowserHost(options, bindings);
			availability = {
				...availability,
				status: "ready",
				message: null,
				canRetry: false,
			};
			notify();
			return handle;
		},
	}).finally(() => {
		starting = null;
		startingWindow = null;
	});
	return starting;
}

async function initializeBrowserHost(
	options: StartBrowserHostOptions,
	bindings: Partial<RegisterBrowserIpcOptions>,
): Promise<BrowserHostHandle> {
	const { log } = options;
	const rollback = new StartupRollback();
	let published = false;
	const checkpoint = (): void => {
		if (cancelStartup || options.window.isDestroyed())
			throw new Error("The browser window closed during startup.");
	};
	try {
		// Safeguard: ensure Worker/ServiceWorker contexts inherit the reduced UA
		// even if the browser host is initialized independently of main startup.
		app.userAgentFallback = browserUserAgent();
		// The session is resolved ONCE, before any view exists. `session
		// .fromPartition` returns the same object for the same `persist:` name, so
		// "one jar shared by every tab" is Chromium's mechanism rather than this
		// host's bookkeeping (design 5.1).
		const browserSession = resolveBrowserSession();
		// Register compatibility/policy preloads BEFORE the first browser view or
		// restored extension worker. The desktop renderer stays in its own session.
		const extensionsBinding = extensionsAdapter(browserSession);
		// The store-page shim: a session-wide FRAME preload, gated inside the file
		// to the exact store origin + top frame (extensions/chrome-web-store). Every
		// IPC it calls is re-gated in main (extensions/webstore.ts). Registered
		// once per persistent session, like the adapter.
		if (
			!browserSession
				.getPreloadScripts()
				.some((script) => script.id === WEB_STORE_PRELOAD_ID)
		)
			browserSession.registerPreloadScript({
				id: WEB_STORE_PRELOAD_ID,
				type: "frame",
				filePath: webStorePreload,
			});
		// `window.chrome` (`loadTimes`, `csi`, `app`) installed at document start in
		// main world via `contextBridge.executeInMainWorld` inside the preload.
		// Scoped by `matches` to http(s) frames only: never `chrome-extension:`,
		// `about:` or `file:`. Exposes no bridge to the page; `sandbox` and
		// `contextIsolation` on views are untouched.
		const unregisterChromeSurfacePreload = () => {
			try {
				browserSession.unregisterPreloadScript(CHROME_SURFACE_PRELOAD_ID);
			} catch {
				// Already unregistered or session gone.
			}
		};
		if (
			!browserSession
				.getPreloadScripts()
				.some((script) => script.id === CHROME_SURFACE_PRELOAD_ID)
		)
			browserSession.registerPreloadScript({
				id: CHROME_SURFACE_PRELOAD_ID,
				type: "frame",
				filePath: chromeSurfacePreload,
				matches: ["http://*/*", "https://*/*"],
			});
		rollback.add(unregisterChromeSurfacePreload);
		/**
		 * The per-tab download arm (§8), created BEFORE the session handlers because the
		 * `will-download` hook installed with them must have somewhere to ask from the
		 * first download this process sees.
		 *
		 * Its view of the registry is a DEFERRED lookup rather than a reference: the
		 * registry is built a few lines below, and the lookup only ever runs inside a
		 * download, which cannot happen before a tab exists. The alternative — moving
		 * the session handlers after the registry — would break the ordering rule those
		 * handlers exist for (the user agent must be set before any view exists).
		 */
		let registryForDownloads: TabRegistry | null = null;
		let hostForFocus: BrowserHost | null = null;
		let cdpForClipboard: CdpPool | null = null;
		/** Single-use tracker for real human pointer/key activations that justify
		 * native `clipboard-sanitized-write` on agent-owned tabs. Cleared on
		 * arm, blur, tab switch, owner change, navigation, close, and stop. */
		const humanClipboardActivations = new HumanClipboardActivations();
		const detachClipboardArmObserver = onHostClipboardArm((webContentsId) => {
			humanClipboardActivations.clear(webContentsId);
		});
		rollback.add(() => {
			detachClipboardArmObserver();
			humanClipboardActivations.clearAll();
		});
		/**
		 * The webContents id of the tab that opened each popup WINDOW this host created.
		 *
		 * WHY THIS IS RECORDED RATHER THAN READ OFF THE CHILD (operator report,
		 * 2026-11-06). The download decision needs to know which TAB a popup's download
		 * belongs to (`downloads.ts`'s `ownerTab`), and Electron's
		 * `webContents.opener` cannot answer it: it is a `WebFrameMain` — a frame
		 * routing id, not a webContents id — and it is null for the `noopener` and
		 * form-`target=_blank` children this host still creates as windows. The spawner
		 * is not a mystery either way: the child is created in `did-create-window`,
		 * inside the closure of the tab that opened it, so the relationship is recorded
		 * there as a fact instead of inferred afterwards.
		 *
		 * ONE HOP BY CONSTRUCTION: `wirePopup` gives every popup window a deny-all open
		 * handler, so a popup cannot open a popup. Entries are removed when the child
		 * closes, so what lives here is at most one id per LIVE popup window.
		 */
		const popupOpener = new Map<number, number>();
		/** Live child popup windows (`wirePopup`) so `mayPresentExtensionPopup` can
		 * recognize a focused OAuth/sign-in popup alongside the main window. */
		const livePopupWindows = new Set<BrowserWindow>();
		rollback.add(() => livePopupWindows.clear());
		const downloads = new DownloadArmer({
			tabForWebContents: (webContentsId) =>
				registryForDownloads?.byWebContents(webContentsId)?.tabId ?? null,
			// The one-hop attribution for a download a popup started: the popup is not a
			// registry tab, so the direct lookup above misses and this answers with the
			// tab whose arm decides. See `popupOpener` for why the relationship is
			// recorded by this host rather than read from Electron's `opener`.
			openerWebContentsId: (webContentsId) =>
				popupOpener.get(webContentsId) ?? null,
			// WHO OWNED THE TAB, recorded on the decision (review round 2, U10). Read from
			// the registry at the moment the note is written, because the row may render it
			// after the tab is closed — and "· on another tab" about a tab that no longer
			// exists is a marker pointing at nothing. `null` when the lookup cannot answer
			// (a tab already gone), which the row renders the old way rather than guessing.
			ownerKindFor: (tabId) => registryForDownloads?.get(tabId)?.owner ?? null,
			// The human download destination (LOH-13 slice C): the person's
			// own downloads folder, read from the app at decision time. Main
			// composes it here for the same reason the reveal channel takes
			// no path: no renderer or page string ever becomes a directory.
			humanDownloadDir: () => app.getPath("downloads"),
			// NO `humanDeadlineMs` WIRING (review round 2, MAJOR): the wall-clock
			// budget this used to pass settled — and cancelled, discarding the
			// partial — a legitimate in-flight human download at 120 s. A human
			// capture now ends only on a guard, the quiet window, or the tab.
			// `COMMAND_TIMEOUTS_S.download` remains the AGENT call's own budget,
			// passed by its caller and unchanged.
			log,
			onActivity: () => {
				// The project is the ONE projection: `chromeState` carries the activity and
				// the strip re-reads on the same event a tab change uses, which is the rule
				// `browser-projection-store.ts` states for the consent band — one event, one
				// read, no second projection that can disagree.
				if (options.window.isDestroyed()) return;
				options.window.webContents.send("browser-state-changed");
			},
		});
		// Set before the first view: Electron documents that `setUserAgent` "doesn't
		// affect existing WebContents", so a later call would leave the first tab
		// presenting the default Electron UA.
		/*
		 * CAMERA AND MICROPHONE (`media-permissions.ts`): the one permission the
		 * session does not refuse outright. Built before the session handlers, which
		 * route `media` to it, and given the registry through the same deferred
		 * lookup the download hook uses — a media request needs a tab, so it can
		 * never run before the registry below exists.
		 */
		const mediaPermissions = new MediaPermissions({
			filePath: join(options.userDataDir, "browser", "media-permissions.json"),
			system: systemMediaAccess(),
			tabFor: (webContentsId) => {
				const record = registryForDownloads?.byWebContents(webContentsId);
				return record ? { tabId: record.tabId, owner: record.owner } : null;
			},
			onChanged: () => notifyChanged(),
			log,
			// Review Q3/U10: a page that never learns of an element grant (Google
			// Meet) is reloaded once; see `ELEMENT_FOLLOW_UP_MS`.
			reloadTab: (tabId) => {
				const contents = registryForDownloads?.get(tabId)?.view.webContents;
				if (contents && !contents.isDestroyed()) contents.reload();
			},
		});
		rollback.add(() => mediaPermissions.dispose());
		const detachSessionHandlers = installBrowserSessionHandlers(
			browserSession,
			{
				allowClipboardWrite: (webContentsId) => {
					const record = registryForDownloads?.byWebContents(webContentsId);
					if (!record) return false;
					// User tabs rely on Chromium's native focus + transient activation
					// gate (`clipboard-read` remains denied, so gesture-less writes fail).
					if (record.owner === "user") return true;
					// Agent tabs require either a live single-use click arm OR a live
					// focused/active/presented tab with NO focus emulation and a single-use
					// verified human activation within 5 s.
					return allowAgentClipboardWrite({
						webContentsId,
						windowFocused:
							!options.window.isDestroyed() && options.window.isFocused(),
						isActiveTab:
							registryForDownloads?.activeTab?.tabId === record.tabId,
						presented: record.presented === true,
						emulatingFocus:
							cdpForClipboard?.isEmulatingFocus(webContentsId) ?? true,
						humanActivations: humanClipboardActivations,
					});
				},
				media: {
					request: (input, callback) =>
						mediaPermissions.request(input, callback),
					check: (input) => mediaPermissions.check(input),
				},
				onPermissionRequested: (details) => {
					// Report every permission ask (handler, permission, origin, answer)
					// so site permission behaviour is always diagnosable in the app log.
					const devices = details.mediaTypes
						? ` [${details.mediaTypes.join(",") || "unnamed"}]`
						: "";
					log(
						`[browser] ${details.granted ? "granted" : "denied"} ${details.permission}${devices} (${details.source}) from ${details.origin || "(unknown origin)"}`,
					);
				},
				onDownload: (item, webContentsId) =>
					downloads.decide(item, webContentsId),
				onDownloadDecided: (outcome) => {
					// ONE line per decision, and only the ACCEPTED half here: a cancelled
					// download's line is written where the cancellation happened (`profile.ts`),
					// which is where its reason is read from.
					if (outcome.savePath) {
						log(
							`[browser] saved a download from ${outcome.url} to ${outcome.savePath}`,
						);
					}
				},
				log,
			},
		);

		rollback.add(detachSessionHandlers);
		// Policy and data share one immutable vendoring pin. A writable userData
		// file must not silently redefine which public suffixes admit broad grants.
		configurePslRules(PSL_RULES);

		/*
		 * Passkeys: the platform authenticator, and the chooser behind a request that
		 * matches more than one discoverable credential.
		 *
		 * INSTALLED HERE rather than per tab: the authenticator is a property of the
		 * process (Electron's `app.configureWebAuthn`), so a per-tab call would be the
		 * same answer repeated. `installWebauthn` is inert unless the running app is a
		 * team-signed bundle whose signature carries the matching
		 * `keychain-access-groups` entitlement — see that module for the measurement
		 * that makes the gate load-bearing (an unentitled authenticator leaves the
		 * page's `credentials.create()` promise hanging), and for the single log line
		 * naming why it is off.
		 *
		 * THE SESSION LISTENER IS REGISTERED EVEN WHEN THE AUTHENTICATOR IS OFF. The
		 * event is not macOS-only: Electron also fires it when a roaming FIDO2
		 * authenticator returns several discoverable credentials, and with no listener
		 * at all the request is cancelled with `NotAllowedError` — so the listener is
		 * the difference between "the user chose" and a failure nobody can explain.
		 */
		const webauthnInstall = await installWebauthn({ log });
		checkpoint();
		/*
		 * WHICH TAB ASKED, resolved from the event's own frame (UX round 1, U3).
		 *
		 * The chooser is a modal over a surface whose page is suppressed while it is
		 * up, so naming the site is not the same as naming the page the decision is
		 * about. Electron hands the initiating frame with the event, `fromFrame` is the
		 * documented route from a frame to its webContents, and this host's registry is
		 * the only thing that maps that to a tab id and the title both surfaces already
		 * show. Called lazily (one event at a time, long after startup), which is why it
		 * may close over `registry` declared further down.
		 */
		const describeSource = (frame: unknown): WebauthnRequestSource => {
			/*
			 * THE NULL GUARD IS LOAD-BEARING, and it is measured rather than defensive:
			 * Electron documents `frame` as "may be null if accessed after the frame has
			 * either navigated or been destroyed", and `webContents.fromFrame(null)` does
			 * not return undefined for it — it throws `Invalid value used as weak map key`
			 * from inside Electron, which the `select-webauthn-account` listener would then
			 * propagate out of Electron's own emit. The passkey arm reaches this with a
			 * synthetic emit (its `frame` is null on purpose), which is how the throw was
			 * found; the same null arrives in production from a frame that navigated while
			 * the request was in flight.
			 */
			if (!frame || typeof frame !== "object") {
				return { tabId: null, pageTitle: null };
			}
			const contents = webContents.fromFrame(frame as WebFrameMain);
			const record =
				contents === undefined
					? undefined
					: registry.byWebContentsId(contents.id);
			if (!record) return { tabId: null, pageTitle: null };
			const title = record.view.webContents.isDestroyed()
				? ""
				: record.view.webContents.getTitle();
			// A page that has not been titled yet reports its URL as its title; both are
			// honest, and an empty string is not a title at all.
			return {
				tabId: record.tabId,
				pageTitle: title || null,
				documentEpoch: record.documentEpoch,
			};
		};
		const engagement = new TabEngagement();
		const nativePasskeyNotice = new NativePasskeyNotice();
		/*
		 * PENDING PASSKEY REQUESTS (`extensions/auth-request.ts` has the why and the
		 * full model). Two sources, one projection:
		 *
		 *   - a provider DOCUMENT a person's own engagement let into an agent tab
		 *     (`will-frame-navigate` below), which is a request only when the document
		 *     is one only a ceremony uses or the tab's own signal corroborates it;
		 *   - a NATIVE request this tab's document started (Electron's own chooser,
		 *     which is how Apple platform passkeys arrive).
		 *
		 * Neither holds the tab. A REQUEST refuses only the three actions that would
		 * destroy it (`close`, `navigate`, and driving the provider's own prompt
		 * document). A provider frame PRESENT in the tab — a passive card too —
		 * additionally refuses capture, positional input inside its rect and
		 * targetless keys while it has focus (`AuthRequests.quarantine`). A passive
		 * card is still never recorded or projected: no notice, no WAITING row.
		 */
		let authSweepTimer: ReturnType<typeof setInterval> | null = null;
		const stopAuthSweep = (): void => {
			if (authSweepTimer) clearInterval(authSweepTimer);
			authSweepTimer = null;
		};
		const syncAuthSweep = (): void => {
			if (authRequests.hasRequests()) {
				if (!authSweepTimer) {
					authSweepTimer = setInterval(() => authRequests.sweepAll(), 1_000);
					// Never let a pending passkey sweep keep the Node/Electron event loop
					// (or a test runner) alive on its own; lifecycle stop clears it.
					authSweepTimer.unref?.();
				}
				return;
			}
			stopAuthSweep();
		};
		rollback.add(stopAuthSweep);
		const authRequests = new AuthRequests({
			log,
			onBegin: () => {
				syncAuthSweep();
				notifyChanged();
			},
			onChange: () => notifyChanged(),
			onEnd: () => {
				syncAuthSweep();
				notifyChanged();
			},
			// Ends a native record's underlying chooser requests when the record
			// expires by age, document commit or forget, so Electron's callback
			// settles exactly once instead of leaving a dangling promise.
			onSettleNative: (requestIds) => {
				for (const id of requestIds) webauthn.cancelRequest(id);
			},
			// Ceremony liveness is scoped to THIS provider's passkey-prompt document
			// class in the committed tree: an inline autofill `menu.html`, a passive
			// card of another origin, or an unrelated extension's iframe never keeps
			// a ceremony's close/navigate refusal alive.
			hasCeremonyFrame: (webContentsId, providerId) => {
				const record = registry.byWebContentsId(webContentsId);
				const contents = record?.view.webContents as unknown as
					| Electron.WebContents
					| undefined;
				if (!contents || contents.isDestroyed()) return false;
				const frame = contents.mainFrame;
				return frame.framesInSubtree.some((child) => {
					if (child === frame) return false;
					const info = providerDocumentInfo(child.url);
					return (
						info !== null &&
						info.docClass === "passkey" &&
						(providerId === null || info.providerId === providerId)
					);
				});
			},
			// The committed frame tree of the view still holds an extension document.
			// A view that is gone holds nothing.
			hasProviderFrame: (webContentsId) => {
				const record = registry.byWebContentsId(webContentsId);
				const contents = record?.view.webContents as unknown as
					| Electron.WebContents
					| undefined;
				if (!contents || contents.isDestroyed()) return false;
				const frame = contents.mainFrame;
				return frame.framesInSubtree.some(
					(child) => child !== frame && isExtensionDocumentUrl(child.url),
				);
			},
			// Committed-tree backstop for inline autofill menus (`menu.html`) so
			// keyboard-autofill quarantine stays active even if a frame was already
			// committed before admission tracking saw it.
			hasInlineMenuFrame: (webContentsId) => {
				const record = registry.byWebContentsId(webContentsId);
				const contents = record?.view.webContents as unknown as
					| Electron.WebContents
					| undefined;
				if (!contents || contents.isDestroyed()) return false;
				const frame = contents.mainFrame;
				return frame.framesInSubtree.some(
					(child) => child !== frame && isInlineMenuDocument(child.url),
				);
			},
			// Committed-tree check for inline autofill frames (`menu.html` /
			// `modal.html`) so frame-less placeholders never conflate passive
			// `notification.html` with inline autofill UI.
			hasInlineAutofillFrame: (webContentsId) => {
				const record = registry.byWebContentsId(webContentsId);
				const contents = record?.view.webContents as unknown as
					| Electron.WebContents
					| undefined;
				if (!contents || contents.isDestroyed()) return false;
				const frame = contents.mainFrame;
				return frame.framesInSubtree.some(
					(child) =>
						child !== frame && inlineAutofillProvider(child.url) !== null,
				);
			},
		});
		const webauthn = new WebauthnChooser({
			notify: (request, frame) => {
				// A window torn down while a chooser was open is the ordinary race: the
				// request has nowhere to go, and the chooser's own timeout settles the
				// page rather than leaving it hanging.
				if (options.window.isDestroyed()) return;
				options.window.webContents.send("browser-webauthn-request", request);
				const source =
					request.tabId === null ? undefined : registry.get(request.tabId);
				let authSource: NativeAuthSource | undefined;
				if (source && !source.view.webContents.isDestroyed()) {
					try {
						const contents = source.view
							.webContents as unknown as Electron.WebContents;
						// A top-document action must not project a cross-origin child
						// frame's authentication. The existing human chooser is unchanged.
						const url =
							frame === contents.mainFrame
								? new URL(contents.mainFrame.url)
								: null;
						if (url?.protocol === "https:" || url?.protocol === "http:")
							authSource = {
								owner: source.owner,
								documentEpoch: source.documentEpoch,
								origin: url.origin,
							};
					} catch {
						// An unresolvable source must not become an attributed auth request.
					}
				}
				if (
					nativePasskeyNotice.started(
						request,
						registry.activeTab ?? null,
						engagement,
						authSource,
					)
				)
					syncPasskeyNotice();
				/*
				 * A native request on an AGENT tab a PERSON engages is a ceremony: the
				 * person must answer a system sheet that only this document's promise
				 * is waiting for, so `close` and `navigate` on that tab are the two
				 * actions that must not happen. Apple platform passkeys arrive exactly
				 * here. The tab keeps serving everything else. Unengaged, nothing is
				 * recorded or refused (review R8/U6/Q4): nobody is completing it, and
				 * the host's own chooser above still shows it.
				 */
				if (authSource?.owner === "agent" && request.tabId !== null) {
					const record = registry.get(request.tabId);
					if (record && !record.view.webContents.isDestroyed()) {
						authRequests.beginNative({
							webContentsId: record.view.webContents.id,
							tabId: record.tabId,
							requestId: request.requestId,
							engaged: engagement.has(record.tabId),
						});
					}
				}
			},
			/*
			 * AND THE OTHER DIRECTION: every settle is pushed, not only every arrival.
			 *
			 * Without this the renderer cannot tell a live request from one main has
			 * already cancelled, so a chooser whose request expired while the user was
			 * away stays on screen offering rows that can no longer do anything (design
			 * round 1, D2) — and the click is then discarded silently. The outcome travels
			 * with the push because the two cases differ for the user: their own answer is
			 * already off the screen, an expiry has to be explained.
			 */
			onSettled: (requestId, outcome) => {
				if (nativePasskeyNotice.settled(requestId)) syncPasskeyNotice();
				// The request is over: the tab's `close`/`navigate` work again.
				if (authRequests.settleByRequestId(requestId)) syncPasskeyNotice();
				if (options.window.isDestroyed()) return;
				options.window.webContents.send("browser-webauthn-settled", {
					requestId,
					outcome,
				});
			},
			describeSource,
			log,
		});
		/*
		 * ONE LISTENER PER SESSION, for the life of the host that owns it.
		 *
		 * `attachWebauthnChooser` replaces any listener a previous host start left on
		 * this session and returns the detach the stop path calls (reviewer round 1,
		 * finding 2, MAJOR): a macOS window close followed by a Dock click starts a
		 * second host, and a listener registered per start would leave two choosers
		 * answering one Electron callback — whose contract is to be invoked exactly
		 * once.
		 */
		rollback.add(() => webauthn.dispose());
		const detachWebauthn = attachWebauthnChooser(browserSession, webauthn, log);
		rollback.add(detachWebauthn);

		/**
		 * The suggestion history's clear entry points, handed to the session's
		 * clear paths BELOW the host is built. A holder rather than a direct
		 * reference because `SessionCookieVault` is constructed first and its
		 * `clearSessionData` callback runs long after this function returns; by then
		 * the slot names the live host's store.
		 */
		const historyClearer: { current: HistoryClearer | null } = {
			current: null,
		};

		/*
		 * Session-only cookie persistence, restored BEFORE anything can load a page.
		 *
		 * This is the only moment at which the jar holds nothing but what the previous
		 * run stored: a restore that ran after a tab had navigated would race the
		 * site's own cookie writes and lose to whichever came second, and the point is
		 * to put the previous session's cookies back the way the site left them. The
		 * jar channel is a CDP attachment to a hidden `WebContentsView` in the same
		 * partition — the only in-process channel that carries a CHIPS partition key
		 * (see `session-cookies.ts` for the measurements) — and that view is never
		 * attached to a window, so it is never laid out, painted or focused.
		 */
		const cookieJar = createHiddenCookieJarTarget(
			new WebContentsView({
				webPreferences: { ...HIDDEN_COOKIE_JAR_WEB_PREFERENCES },
			}),
		);
		rollback.add(() => cookieJar.dispose());
		const sessionCookies = new SessionCookieVault({
			jar: cookieJar.jar,
			cipher: browserProfileCipher(),
			...sessionCookiePaths(options.userDataDir),
			flushStore: () => browserSession.cookies.flushStore(),
			clearSessionData: (what) =>
				clearBrowsingData(browserSession, what, historyClearer.current),
			log,
		});
		let restoreReport: RestoreReport | null = null;
		try {
			restoreReport = await sessionCookies.restore();
		} catch (error) {
			// A restore that throws must not stop the browser starting: the user loses
			// session cookies they were going to lose anyway, and the vault has already
			// failed closed on its own paths.
			log(`[browser] session cookies: the restore failed (${String(error)})`);
		}
		checkpoint();
		/*
		 * THE PASSKEY NOTICE (docs/design/browser-challenges-and-passkeys.md 3.6).
		 *
		 * INJECTED WITH `frame.executeJavaScript`, NOT THROUGH CDP. The CDP route
		 * (`Page.addScriptToEvaluateOnNewDocument`) was built first and measured: it
		 * needs the `Page` domain enabled, which `actions/gate.ts` disables again after
		 * every agent navigation (taking the script with it), and a permanently enabled
		 * `Page` domain is one of the untested Cloudflare-stall discriminators that file
		 * documents. Running the idempotent shim from the frame's own commit and
		 * finish-load events touches neither the debugger nor that domain, and works
		 * for a tab nobody has attached to. The cost is a window between commit and the
		 * first inline script in which a call is not observed.
		 *
		 * A configured Touch ID authenticator is device-bound, not access to the
		 * user's synced/manager passkeys. Keep rejection recovery armed in signed
		 * builds too. Pending notices remain gate-off only: a native sheet awaiting
		 * a touch is not evidence of an unavailable provider.
		 *
		 * `registry` is declared further down; `ownerOf` runs only after it is built (a
		 * tab cannot exist before that), so the forward reference is safe and avoids
		 * moving the registry's construction.
		 */
		const passkeyNotices = new PasskeyNotices({
			now: () => Date.now(),
			log,
			ownerOf: (tabId) => registry.get(tabId)?.owner ?? null,
			// A frame key is `<processId>:<routingId>`, which is how main addressed the
			// frame when it injected the shim; the facts are read from the live frame.
			frameFacts: (frameKey) => {
				const [processId, routingId] = frameKey.split(":").map(Number);
				const frame = webFrameMain.fromId(processId, routingId);
				if (!frame || frame.isDestroyed()) return null;
				return { origin: frame.origin, embedded: frame.parent !== null };
			},
		});
		// Assigned right after `cdp` / `registry` exist; callbacks only fire after
		// startup wiring when an eligible background agent tab wakes or quiesces.
		let cdpForLiveness: CdpPool | null = null;
		let compositeBridge: CompositeBridge | null = null;
		const throttleKeeper = new BackgroundThrottleKeeper({
			isComposited: (contents) =>
				contents.id !== undefined &&
				(compositeBridge?.isSubscribed(contents.id) ?? false),
			onWake: (contents) =>
				cdpForLiveness
					? cdpForLiveness.wakeBackgroundFocusEmulation(
							contents as unknown as Parameters<
								CdpPool["wakeBackgroundFocusEmulation"]
							>[0],
						)
					: false,
			onQuiesce: (contents) => {
				cdpForLiveness?.suspendBackgroundFocusEmulation(
					contents as unknown as Parameters<
						CdpPool["suspendBackgroundFocusEmulation"]
					>[0],
				);
			},
		});
		rollback.add(() => throttleKeeper.dispose());
		const cdp = new CdpPool({
			log,
			isFocused: (webContentsId) => {
				if (options.window.isDestroyed() || !options.window.isFocused()) {
					return false;
				}
				const focusedTabId = hostForFocus?.focusedPageTabId;
				if (focusedTabId === null || focusedTabId === undefined) return false;
				return (
					registryForDownloads?.get(focusedTabId)?.view.webContents.id ===
					webContentsId
				);
			},
			// Default false when omitted keeps standalone transient focus toggles;
			// actively leased / grace-window background agent tabs keep focus
			// emulation armed and poke non-throttling after input.
			isBackgroundLive: (webContentsId) =>
				throttleKeeper.isBackgroundLiveById(webContentsId),
			onBackgroundFocusArmed: (webContentsId) =>
				throttleKeeper.pulseIfNeededById(webContentsId),
			onUnpresentedActionEnd: (webContentsId) => {
				const record = registryForDownloads?.byWebContents(webContentsId);
				if (record) {
					throttleKeeper.poke(
						record.view.webContents as unknown as Electron.WebContents,
					);
				}
			},
		});
		cdpForLiveness = cdp;
		cdpForClipboard = cdp;
		rollback.add(() => cdp.close());
		/**
		 * Popup windows an agent's page opened, held hidden until the user clicks
		 * their notification row (`user-attention.ts`'s `HeldPopups` has the why).
		 */
		const heldPopups = new HeldPopups<BrowserWindow>();
		/** Child views by tab id, so close and quit can release each one, and a
		 * webContents that dies on its own can be matched back to its tab. */
		const views = new Map<number, WebContentsView>();
		const releases = new Set<Promise<unknown>>();
		let stateWriter: BrowserStateWriter | null = null;

		/**
		 * Where the address-overlay controller's health pushes land. Declared before
		 * the controller because the controller is constructed first and only the
		 * host knows how to broadcast; assigned once `notifyChanged` exists. A
		 * failure can only arrive after a layout pass, which is after that
		 * assignment, so the placeholder never swallows a real change.
		 */
		let notifyAddressOverlayHealth: () => void = () => {};

		/**
		 * S1's child, created only when the launch gate passed. The controller is
		 * lightweight here: no native child exists until an explicit probe show
		 * (`AddressOverlayController.show`). It is declared before the registry
		 * because the registry's post-layout observer is the only source of page
		 * geometry it trusts.
		 */
		const addressOverlay =
			options.addressOverlay?.enabled === true
				? new AddressOverlayController({
						window: options.window,
						documentUrl: options.addressOverlay.documentUrl,
						javascript: options.addressOverlay.list === true,
						visible: options.addressOverlay.visible === true,
						product: options.addressOverlay.product === true,
						// The only consumer of a validated row click: the owner window's own
						// renderer. Guarded because a stop can race a queued mouse event.
						onEvent: (event) => {
							if (options.window.isDestroyed()) return;
							options.window.webContents.send(
								options.addressOverlay?.product === true
									? PRODUCT_ADDRESS_OVERLAY_EVENT
									: DEV_DRIVER_ADDRESS_OVERLAY_EVENT,
								event,
							);
						},
						// The renderer reads Tier 1 out of the projection, so a child that
						// fails while the field is already raised must push one.
						onHealthChange: () => notifyAddressOverlayHealth(),
						log,
						appMetrics: () =>
							app.getAppMetrics().map((metric) => ({
								pid: metric.pid,
								type: metric.type,
							})),
					})
				: null;

		/*
		 * S6a's card child. It reads the registry's post-layout snapshot for the
		 * same reason the address overlay does: the snapshot is the only trusted
		 * statement of the page's rectangle and presentation. It is declared before
		 * the registry so the observer can call it, and before `approvals` so the
		 * store's change hook can push the live count into it.
		 */
		/*
		 * The host is constructed after this controller, and `respondToConsent`
		 * lives on it; the indirection keeps ONE decision implementation (the
		 * store's `respond` + `onChanged`) instead of a second copy here.
		 */
		let respondToConsent:
			| ((entryId: string, decision: ConsentDecision) => unknown)
			| null = null;
		const approvalsOverlay =
			options.approvalsOverlay?.enabled === true &&
			approvalsOverlayEnabled(process.env)
				? new ApprovalsOverlayController({
						window: options.window,
						documentUrl: options.approvalsOverlay.documentUrl,
						preloadPath: options.approvalsOverlay.preloadPath,
						opaque: process.platform !== "darwin",
						// The projection is the renderer's only view of the shield; a
						// dismissal from the card itself must push it (F1).
						onChanged: () => notifyChanged(),
						// The card is informational: close it without answering the chooser.
						// The same slot carries a native request and a provider-document
						// ceremony, one identity per request (`passkeyNoticeFor`, review
						// Q3). Dismissal is presentation only: it never settles, reloads or
						// cancels the request it describes.
						onNoticeDismiss: (notice) => {
							if (
								dismissPasskeyNotice(notice, authRequests, nativePasskeyNotice)
							)
								syncPasskeyNotice();
						},
						log,
						respond: (entryId, decision) => {
							if (!respondToConsent) {
								throw new Error("browser_unavailable");
							}
							return respondToConsent(entryId, decision);
						},
						// The registry narrows its page handle to the fields the action
						// context uses; the underlying object is an Electron WebContents,
						// whose `focus()` is what the gated helper needs.
						pageWebContents: () =>
							(registry.activeTab?.view.webContents ?? null) as unknown as {
								isDestroyed(): boolean;
								focus(): void;
							} | null,
						focusTarget: (target) =>
							focusBrowserChordTarget(
								options.window,
								target,
								options.windowShow,
							),
					})
				: null;

		/**
		 * The tab-restore file (design 7.2): the hand-over of session state between two
		 * runs of the app.
		 *
		 * Declared BEFORE the registry, because the registry's change hook captures a
		 * snapshot on every create, close and navigation. Owning it here also puts it
		 * beside the approvals store and outside the Chromium profile, so "clear
		 * browsing data" and "forget my tabs" stay separate actions.
		 */
		const sessionStore = new BrowserSessionStore({
			dir: join(options.userDataDir, "browser"),
			log,
		});

		/**
		 * One banner per INCREASE in the live request count (design 9.2; the notifier's
		 * own header states the rule). Not per pending ENTRY: with a real queue, a busy
		 * minute of arrivals would otherwise raise one banner per request. Declared here
		 * because the approvals store's change hook raises it, and `windowShow` is the
		 * plan the CLICK comes forward under — this module still never decides whether a
		 * window comes forward (design 11.4), it hands the plan to `window-raise.ts`.
		 */
		const consentNotifier = new ConsentNotifier({
			show: options.windowShow,
			/*
			 * The click's own rule lives in `consentClickHandler` (see it: the delivered
			 * payload, the order, and the raise are all asserted there), and this is the
			 * wiring that gives it the real window and the real plan. `windowShow` is the
			 * plan the click comes forward under — this module still never decides whether a
			 * window comes forward (design 11.4), it hands the plan to `window-raise.ts`.
			 */
			onAttention: consentClickHandler({
				/*
				 * THE WINDOW IS ASKED FOR, NOT CAPTURED, and the difference is the U2 fix:
				 * this host is stopped the moment its window closes (`src/main/index.ts`'s
				 * `closed` hook), but a banner already raised is still in Notification
				 * Center and its click still lands here. A captured window would be a
				 * destroyed one by then, and reading it throws.
				 */
				window: () => options.window,
				show: options.windowShow,
				report: options.reportRaise,
				reopen: options.reopenConsent,
			}),
			log,
		});

		/**
		 * The snapshot every change writes, debounced by the store.
		 *
		 * NOT GATED ON A "the process is stopping" FLAG ANY MORE (review round 3,
		 * B2's MAJOR). The gate was a function-local boolean set inside `stop()`, and
		 * the ordering that defeats the stop decision is the one where the views are
		 * already destroyed when `stop()` runs: each `destroyed` handler fires
		 * `notifyChanged` while that boolean is still false, so the short capture was
		 * staged, the stop decision refused it - and the store's own `flush()` wrote
		 * it anyway. The binding part of that rule is the store's `seal()`, which is
		 * what no longer accepts a capture after the stop decision; a flag that has to
		 * be set first only covers the orderings that happen to run through `stop()`.
		 * One mechanism, at the only writer, instead of two that can disagree.
		 */
		const captureSession = (): void => {
			// Startup and rollback are not user tab edits. Never persist a partial
			// restore (or the empty teardown) over the saved tab history.
			if (!published) return;
			sessionStore.record(
				captureTabs(
					registry.list(),
					registry.activeTab?.tabId ?? null,
					host.failedTabIds(),
				),
			);
		};

		// The notice follows the presented agent tab without projecting a WAITING
		// entry or changing what any tool is allowed to do.
		const syncPasskeyNotice = (): void => {
			// A presentation failure must not escape the chooser's notify callback:
			// that would turn a cosmetic failure into a cancelled WebAuthn request.
			try {
				const active = registryForDownloads?.activeTab ?? null;
				// One card, two sources, ONE identity per request
				// (`native-passkey-notice.ts` `passkeyNoticeFor`). A passive autofill
				// card never reaches this function — nothing is recorded for it
				// (`extensions/auth-request.ts`).
				approvalsOverlay?.setNotice(
					passkeyNoticeFor(active, authRequests, nativePasskeyNotice),
				);
			} catch (error) {
				log(`[browser] passkey notice presentation failed: ${String(error)}`);
			}
		};
		const notifyChanged = (): void => {
			syncPasskeyNotice();
			stateWriter?.publishNow();
			// A WINDOW CLOSE DESTROYS ITS WEB CONTENTS BEFORE `closed` REACHES THIS
			// HOST. `stop()` then tears tabs down, and each teardown notifies; reading
			// `webContents` from a destroyed `BrowserWindow` throws "Object has been
			// destroyed". Guarding both objects keeps the quit-time teardown silent,
			// which is the S1 acceptance row's "no destroyed-object callbacks".
			if (
				!options.window.isDestroyed() &&
				!options.window.webContents.isDestroyed()
			) {
				options.window.webContents.send("browser-state-changed");
			}
			// The tab list is durable state now (design 7.2): a create, a close and a
			// navigation are what changes it, and every one of those paths ends here.
			// Teardown fires it too; what keeps a teardown capture out of the file is
			// the store's own seal, not a check here.
			captureSession();
		};
		notifyAddressOverlayHealth = notifyChanged;
		// The agent presence overlay lives on the host, which is built AFTER the
		// registry it needs; the registry's own callbacks reach it through these two,
		// which do nothing until it exists.
		let presenceLayoutChanged: () => void = () => {};
		let forgetPresence: (tabId: number) => void = () => {};
		// Same late binding, for what a tab's page opened (`opened_tabs`).
		let forgetOpenedTabs: (tabId: number) => void = () => {};
		let invalidateHandoff: (tabId: number) => void = () => {};
		let lastLayoutActiveTabId: number | null = null;
		const registry = new TabRegistry(
			(createOptions, tabId) => {
				const view = buildView(options.window);
				const eligible =
					!createOptions.restored && createOptions.owner === "agent";
				if (eligible) throttleKeeper.setEligible(view.webContents, true);
				views.set(tabId, view);
				wireView(view, tabId);
				extensionsBinding.adapter.addTab(view.webContents, options.window);
				// Extensions are session-wide: their content scripts run in agent
				// tabs too, and Electron cannot scope them per webContents. What CAN
				// be refused is an extension's own UI frame (a password manager's
				// inline menu is a chrome-extension:// subframe) inside a tab an
				// agent owns (design §4.4). Re-evaluated per navigation; a hand-over
				// reloads a tab holding one (registry.ownerChanged below). Rule:
				// subframe-policy.ts — with ONE exception, decided here.
				view.webContents.on("will-frame-navigate", (event) => {
					if (
						!refusesExtensionSubframe({
							isMainFrame: event.isMainFrame,
							url: event.url,
							owner: registry.get(tabId)?.owner,
						})
					)
						return;
					/*
					 * THE DELIBERATE HUMAN ROUTE, two-tier admission:
					 *   - Passkey prompt documents (`notification.html`,
					 *     `universal-sign-on.html`): admitted under tab-level engagement
					 *     (`engagement.has(tabId)`) or explicit Take Over.
					 *   - Inline autofill documents (`menu.html`, `modal.html`): admitted
					 *     ONLY under direct human page interaction
					 *     (`engagement.hasPageInteraction(tabId)`) or explicit Take Over,
					 *     and NEVER while an agent actuation or CDP input is in flight.
					 *     Strictly presence-only: quarantined while visible, never a
					 *     ceremony request or WAITING row.
					 *   - Every other extension subframe, and any extension main frame,
					 *     stays refused.
					 */
					const providerDoc = !event.isMainFrame
						? providerDocumentInfo(event.url)
						: null;
					const windowFocused =
						!options.window.isDestroyed() && options.window.isFocused();
					const record = registry.get(tabId);
					const activePresented =
						registry.activeTab?.tabId === tabId && record?.presented === true;
					// Close the focus-acquiring click race where Blink focuses `<input>`
					// and fires `will-frame-navigate` before Electron's `"focus"` event.
					if (windowFocused && activePresented) engagement.windowFocused(tabId);
					const takenOverActive =
						windowFocused &&
						activePresented &&
						record !== undefined &&
						hostForFocus?.presenceController.takenOver(record) === true;
					const agentActuating =
						cdp.isDispatchingInput(view.webContents.id) ||
						hostForFocus?.presenceController.isActuating(tabId) === true;
					if (
						!event.isMainFrame &&
						providerDoc &&
						authRequests.admit({
							webContentsId: view.webContents.id,
							tabId,
							url: event.url,
							// The person's own engagement of THIS focused, active, presented
							// tab: the lock on the ambiguous document, checked inside `admit`
							// so nothing loads while hidden or unfocused (already-open frames
							// continue across Touch ID / unlock blur via `*Continues`).
							engaged:
								(windowFocused && activePresented && engagement.has(tabId)) ||
								takenOverActive,
							pageEngaged:
								(windowFocused &&
									activePresented &&
									engagement.hasPageInteraction(tabId)) ||
								takenOverActive,
							agentActuating,
							isInstalled: (id) => extensions.isActive(id),
							// Tracked so a request cannot end while this frame is still on
							// its way to committing (review R3).
							frame: (event as { frame?: Electron.WebFrameMain | null }).frame,
							// The tab's own passkey signal makes the generic host document
							// a real ceremony; only a still-PENDING signal counts, never a
							// retained NotAllowedError notice (review B5). A signal that
							// arrives after this admission reclassifies it
							// (`authRequests.corroborate`, console-message below).
							corroborated: passkeyNotices.pendingFor(tabId) !== null,
						})
					) {
						// A clip running now may already carry the prompt: discarded
						// (`actions/recording.ts`). New captures are refused while the
						// frame is present (`AuthRequests.quarantine`); reads and input
						// outside the prompt continue — the tab is the agent's.
						discardRecordingForAuthPrompt(view.webContents.id);
						return;
					}
					event.preventDefault();
					if (providerDoc) {
						const reason = !extensions.isActive(providerDoc.providerId)
							? "its extension is not installed and loaded"
							: providerDoc.docClass === "inline_autofill"
								? agentActuating
									? "an agent action is in flight on this tab"
									: "no person has directly interacted with this page"
								: "no person has engaged this tab";
						const kind =
							providerDoc.docClass === "inline_autofill"
								? "inline autofill frame"
								: "prompt frame";
						log(
							`[browser] tab ${tabId}: refused a password-manager ${kind} (${reason}); the agent keeps working`,
						);
					}
				});
				return view as unknown as DriveableView;
			},
			releaseTab,
			notifyChanged,
			(snapshot) => {
				// Engagement belongs to the tab a person selected; activating any other
				// tab ends it (`tab-engagement.ts`). Clear pending human clipboard
				// activations on any active tab switch as well.
				if (snapshot.activeTabId !== lastLayoutActiveTabId) {
					lastLayoutActiveTabId = snapshot.activeTabId;
					humanClipboardActivations.clearAll();
				}
				engagement.activated(snapshot.activeTabId, snapshot.presented);
				addressOverlay?.onLayout(snapshot);
				approvalsOverlay?.onLayout(snapshot);
				// A tab that just became the presented one gets its agent pointer, in
				// place; one that just stopped being presented has it taken off.
				presenceLayoutChanged();
				syncPasskeyNotice();
				// addTab marks even a background tab active inside the adapter. Reassert
				// the registry's user-selected tab after EVERY layout, including when an
				// agent created a hidden view without changing activeTabId.
				const record =
					snapshot.activeTabId === null
						? null
						: registry.get(snapshot.activeTabId);
				if (record)
					extensionsBinding.adapter.selectTab(
						record.view.webContents as unknown as Electron.WebContents,
					);
			},
			(view, presented) => {
				const nativeView = view as unknown as WebContentsView;
				// Closing a window can start host teardown after its native object is
				// gone. Skip only parenting: every remaining tab must still be released.
				if (!options.window.isDestroyed()) {
					const parent = options.window.contentView;
					if (presented) {
						// Attach BEFORE restoring throttling and focus emulation: calling
						// `setBackgroundThrottling(true)` on a detached view flips Page
						// Visibility visible -> hidden (measured Electron 45.1.0), and the
						// rebuild on attach fires the opposite change. Attaching first keeps
						// one visibility state across the whole presentation change so pages
						// that react to `visibilitychange` (Okta's hosted sign-in reloads
						// itself) never see a spurious transition.
						setBrowserViewPresented(parent, nativeView, true);
						throttleKeeper.setPresented(nativeView.webContents, true);
						cdp.reconcileFocusEmulation(
							nativeView.webContents as unknown as Parameters<
								CdpPool["reconcileFocusEmulation"]
							>[0],
							true,
						);
						return parent.children.includes(nativeView);
					}
					throttleKeeper.setPresented(nativeView.webContents, false);
					cdp.reconcileFocusEmulation(
						nativeView.webContents as unknown as Parameters<
							CdpPool["reconcileFocusEmulation"]
						>[0],
						false,
					);
					setBrowserViewPresented(parent, nativeView, false);
					return false;
				}
				throttleKeeper.setPresented(nativeView.webContents, presented);
				cdp.reconcileFocusEmulation(
					nativeView.webContents as unknown as Parameters<
						CdpPool["reconcileFocusEmulation"]
					>[0],
					presented,
				);
				return false;
			},
			// Before the views are hidden/detached: the composite must subscribe to a
			// still-attached page (composite-bridge.ts, "SUBSCRIBE BEFORE DETACH").
			() => compositeBridge?.sync(),
		);
		/*
		 * THE TWO ENFORCEMENT POINTS, installed together because they must agree:
		 * `registry` refuses the actions that would destroy a pending request
		 * (`close`, `navigate`, the provider's own prompt document) and, while a
		 * provider frame is present, the captures and prompt-bound input; `cdp`
		 * refuses the document-replacing and capture commands that would reach the
		 * page another way. Reads, scroll and input outside the prompt pass, and
		 * neither one holds a tab.
		 */
		registry.setAuthRequestGate(authRequests);
		cdp.setAuthRequestGate(authRequests);
		// An agent navigation ends the person's engagement of that tab (review
		// R11, `extensions/tab-engagement.ts`).
		registry.setAgentNavigationListener((tabId) => engagement.clear(tabId));

		/*
		 * The live picture of an overlay-suppressed page (composite-bridge.ts). Only
		 * the ACTIVE tab, only while an APP OVERLAY is the reason it is hidden —
		 * never the browser's own start/failure page, a route teardown (null rect)
		 * or a background agent tab — and pixels go only to this window's shell.
		 */
		compositeBridge = new CompositeBridge({
			eligible: () => {
				if (options.window.isDestroyed()) return null;
				const record = registry.activeTab;
				if (!record || !registry.hiddenByOverlay(record.tabId)) return null;
				const rect = registry.presentationContentRect;
				if (!rect || rect.width <= 0 || rect.height <= 0) return null;
				const source = record.view.webContents as unknown as CompositeSource;
				if (source.isDestroyed()) return null;
				return {
					tabId: record.tabId,
					source,
					documentEpoch: record.documentEpoch,
					rect,
				};
			},
			target: () =>
				options.window.isDestroyed() || options.window.webContents.isDestroyed()
					? null
					: options.window.webContents,
			log,
		});
		const liveComposite = compositeBridge;
		// A committed document (epoch bump) is a different page: restart the picture.
		registry.onEpoch(() => liveComposite.sync());
		// The shell reloading or crashing loses its canvas without an unmount, so
		// its consumer registration is void until the new document re-registers.
		const resetCompositeConsumer = (details?: {
			isMainFrame?: boolean;
			isSameDocument?: boolean;
		}): void => {
			if (details && "isMainFrame" in details) {
				if (!details.isMainFrame || details.isSameDocument) return;
			}
			liveComposite.setConsumer(false);
		};
		const onShellGone = (): void => liveComposite.setConsumer(false);
		options.window.webContents.on(
			"did-start-navigation",
			resetCompositeConsumer,
		);
		options.window.webContents.on("render-process-gone", onShellGone);
		const disposeComposite = (): void => {
			liveComposite.dispose();
			if (options.window.isDestroyed()) return;
			options.window.webContents.removeListener(
				"did-start-navigation",
				resetCompositeConsumer,
			);
			options.window.webContents.removeListener(
				"render-process-gone",
				onShellGone,
			);
		};
		rollback.add(disposeComposite);
		registryForDownloads = registry;
		const userTabFocused = (contents?: Electron.WebContents) => {
			const active = registry.activeTab;
			return (
				options.windowShow === "focus" &&
				!options.window.isDestroyed() &&
				options.window.isFocused() &&
				options.window.isVisible() &&
				active?.owner === "user" &&
				active.presented &&
				(contents === undefined ||
					(active.view.webContents as unknown as Electron.WebContents) ===
						contents)
			);
		};
		const extensionDialogs = installExtensionDialogs(
			options.window,
			() =>
				options.windowShow === "focus" &&
				!options.window.isDestroyed() &&
				options.window.isFocused(),
		);
		const extensions = new ExtensionManager(
			browserSession,
			{
				window: options.window,
				show: options.windowShow,
				backgroundThrottling: options.backgroundThrottling,
				mayPresentExtensionPopup: () => {
					if (options.windowShow !== "focus") return false;
					if (userTabFocused()) return true;
					const active = registry.activeTab;
					if (
						!options.window.isDestroyed() &&
						options.window.isFocused() &&
						options.window.isVisible() &&
						active?.owner === "agent" &&
						active.presented &&
						!active.view.webContents.isDestroyed() &&
						!cdp.isDispatchingInput(active.view.webContents.id) &&
						hostForFocus?.presenceController.isActuating(active.tabId) !==
							true &&
						(engagement.hasPageInteraction(active.tabId) ||
							hostForFocus?.presenceController.takenOver(active) === true ||
							authRequests.promptPresent(active.view.webContents.id))
					) {
						return true;
					}
					return [...livePopupWindows].some(
						(w) => !w.isDestroyed() && w.isVisible() && w.isFocused(),
					);
				},
				root: join(app.getPath("userData"), "browser-extensions"),
				changed: notifyChanged,
				confirmInstall: extensionDialogs.confirmInstall,
				confirmRemove: extensionDialogs.confirmRemove,
				confirmNativeHost: extensionDialogs.confirmNativeHost,
				createTab: async (rawUrl, activate) => {
					const url = new URL(rawUrl);
					// A page of an ACTIVE extension may open as a user tab (review
					// U1); requireSurface keeps it out of agent reach.
					const extensionId = extensionIdOfUrl(url.href);
					if (
						url.protocol !== "http:" &&
						url.protocol !== "https:" &&
						url.href !== "about:blank" &&
						!(extensionId && extensions.isActive(extensionId))
					)
						throw new Error("Unsupported extension navigation");
					const record = registry.create({ owner: "user", activate });
					try {
						await record.view.webContents.loadURL(url.href);
					} catch (error) {
						registry.destroy(record.tabId);
						throw error;
					}
					return record.view.webContents as unknown as Electron.WebContents;
				},
				activeTab: () =>
					(registry.activeTab?.view.webContents as unknown as
						| Electron.WebContents
						| undefined) ?? null,
				selectTab: (contents) => {
					const record = registry.byWebContentsId(contents.id);
					if (record?.owner === "user") registry.activate(record.tabId);
				},
				removeTab: (contents) => {
					const record = registry.byWebContentsId(contents.id);
					if (record?.owner === "user") registry.destroy(record.tabId);
				},
			},
			extensionsBinding,
		);
		bindings.extensions = async (request) => {
			let ok = true;
			let updates: ExtensionUpdateReport | undefined;
			switch (request.op) {
				case "list":
					break;
				case "set-enabled":
					ok = await extensions.setEnabled(request.id, request.enabled);
					break;
				case "uninstall":
					ok = await extensions.uninstall(request.id);
					break;
				case "open-popup":
					ok = await extensions.openPopup(request.id);
					break;
				case "open-options":
					ok = await extensions.openOptions(request.id);
					break;
				case "cancel":
					extensions.cancel(request.id);
					break;
				case "check-updates":
					updates = await extensions.checkUpdates();
					break;
				case "retry":
					ok = await extensions.retry(request.id);
					break;
				case "open-listing":
					ok = await extensions.openListing(request.id);
					break;
				case "open-homepage":
					ok = await extensions.openHomepage(request.id);
					break;
				case "revoke-native-host":
					ok = extensions.revokeNativeHost(request.id, request.host);
					break;
				case "clear-native-refusal":
					ok = extensions.clearNativeRefusal(request.id, request.host);
					break;
				case "open-store": {
					// A USER tab, activated: this is the desktop menu press.
					const record = registry.create({ owner: "user", activate: true });
					try {
						await record.view.webContents.loadURL(`${WEBSTORE_ORIGIN}/`);
					} catch {
						// R1-5: no empty tab left behind (mirrors createTab above).
						registry.destroy(record.tabId);
						ok = false;
					}
					break;
				}
			}
			return {
				extensions: extensions.list(),
				installing: extensions.installs(),
				ok,
				...(updates === undefined ? {} : { updates }),
			};
		};
		// R1-4: a hand-over away from the user re-applies the subframe rule to
		// frames that loaded while the tab was the user's, by reloading it.
		registry.ownerChanged = (record, departedDocumentEpoch) => {
			invalidateHandoff(record.tabId);
			// What the tab's page opened was the departing driver's news; whoever
			// holds it now did not cause it. Unconditional: there is no later
			// transition that would make the old counts true of the new owner.
			forgetOpenedTabs(record.tabId);
			humanClipboardActivations.clear(record.view.webContents.id);
			clearHostClipboardArm(record.view.webContents.id);
			throttleKeeper.setEligible(
				record.view.webContents as unknown as Electron.WebContents,
				record.owner === "agent",
			);
			const isCurrent = () =>
				registry.get(record.tabId) === record &&
				record.documentEpoch === departedDocumentEpoch + 1;
			// Engagement belongs to the old authority. Don't clear newer engagement
			// if an epoch listener has already made another transition.
			if (isCurrent()) engagement.clear(record.tabId);
			// A pending request belonged to the authority that was answering it. The
			// new owner starts from nothing, so no stale projection and no refusal
			// outlives the hand-over (auth-request.ts item 5).
			if (isCurrent())
				authRequests.forget(
					record.view.webContents.id,
					"the tab changed hands",
				);
			// Settlement also removes that request's notice via onSettled. A bulk
			// clear here could hide new requests opened by epoch or settle callbacks.
			webauthn.cancelForTab(record.tabId, departedDocumentEpoch);
			// A callback may have closed or changed ownership again. Only the
			// current agent generation may need the subframe policy re-applied.
			if (!isCurrent() || record.owner === "user") return;
			const contents = record.view
				.webContents as unknown as Electron.WebContents;
			if (contents.isDestroyed()) return;
			const subframes = contents.mainFrame.framesInSubtree
				.filter((frame) => frame !== contents.mainFrame)
				.map((frame) => frame.url);
			if (mustReloadOnOwnerChange(record.owner, subframes)) contents.reload();
		};
		rollback.add(() => {
			registry.ownerChanged = null;
		});
		const removeWebStoreBridge = registerWebStoreBridge({
			ipc: ipcMain,
			session: browserSession,
			manager: extensions,
			isBrowserTab: (contents) => !!registry.byWebContentsId(contents.id),
			mayInstallFrom: (contents) => {
				const record = registry.byWebContentsId(contents.id);
				return record?.owner === "user" && userTabFocused(contents);
			},
		});
		rollback.add(removeWebStoreBridge);
		rollback.add(() => extensions.dispose());
		rollback.add(async () => {
			published = false;
			sessionStore.discard();
			registry.destroyAll();
			await Promise.allSettled([...releases]);
		});
		// Added AFTER the registry's rollback entry, so reverse-order rollback runs
		// this FIRST: the overlay's webContents must be closed before the pages it
		// sits above are destroyed, or a teardown can call into a destroyed view.
		rollback.add(() => addressOverlay?.dispose("startup-rollback"));
		rollback.add(() => approvalsOverlay?.dispose("startup-rollback"));

		/**
		 * Release everything one tab holds: its child view, its debugger session and
		 * (through `cdp.detach`) its CDP subscribers and log ring buffer.
		 *
		 * THE one removal path. The registry's `onRemove` calls it for every close it
		 * drives, and the `destroyed` handler calls it for a death this process did
		 * not ask for, because a second copy of this sequence is exactly how one of
		 * the three leaks: the destroyed path used to skip the debugger release, so a
		 * renderer crash retained the `CdpPool` entry, its subscriber set and the
		 * per-tab ring buffer until host stop while the ordinary close released all
		 * three (R5).
		 */
		// Assigned once `host` exists (below). `releaseTab` is hoisted above the
		// host's `const`, so reading `host` from it before that line would be a
		// temporal-dead-zone throw that skips the rest of the release; before the
		// host exists there are no links to forget, so the no-op is exact.
		let forgetPasskeyContinue: (tabId: number) => void = () => {};
		let forgetFavicon: (tabId: number) => void = () => {};
		function releaseTab(tabId: number, webContentsId: number): void {
			// Revoke clipboard authority before handoff invalidation can publish.
			humanClipboardActivations.clear(webContentsId);
			clearHostClipboardArm(webContentsId);
			invalidateHandoff(tabId);
			webauthn.cancelForTab(tabId);
			if (nativePasskeyNotice.clearTab(tabId)) syncPasskeyNotice();
			// A closed tab has no request: the projection and the sweeper go with it,
			// so a stale notice cannot outlive the tab it described.
			authRequests.forget(webContentsId);
			engagement.clear(tabId);
			// A closed tab has no pointer, no takeover and no pending hold.
			forgetPresence(tabId);
			// Nor anything left to say about what its page opened: its unadopted link
			// tabs are destroyed just below and its popup windows close with it.
			forgetOpenedTabs(tabId);
			// Either end of a passkey-continue link closing ends the link: a copy
			// closed before its sign-in finished must never refresh the agent tab,
			// and a closed agent tab has nothing to refresh.
			forgetPasskeyContinue(tabId);
			// Link tabs this tab's page opened die with it unless a session adopted
			// them (R1-1): an agent's unadopted link tab is counted against
			// MAX_AGENT_TABS and no scope will ever close it. `destroy` re-enters this
			// function for each, so a chain of link tabs unwinds too.
			for (const spawned of registry.unadoptedLinkTabs(tabId))
				registry.destroy(spawned.tabId);
			// Before the page's own release: the overlay's child is bound to this tab's
			// geometry, and a later explicit show must lazily create a fresh one.
			addressOverlay?.onTabReleased(tabId);
			const view = views.get(tabId);
			if (view && !view.webContents.isDestroyed())
				extensionsBinding.adapter.removeTab(view.webContents);
			views.delete(tabId);
			// A CLOSED TAB MUST NOT STAY ARMED: the capture writes into a directory the
			// harness composed for a call that is now over, and the arm exists only as long
			// as the tab it belongs to (see `DownloadArmer`'s one-arm-per-tab rule).
			downloads.forget(tabId);
			forgetFavicon(tabId);
			const release = cdp
				.detach(webContentsId)
				.finally(() => releaseView(options.window, view));
			releases.add(release);
			void release.catch(() => {}).finally(() => releases.delete(release));
		}

		const ownership = new OwnershipLedger({
			mayAdopt: (token, requester) => {
				// A tab the session's own page opened by a link is adoptable by that
				// session exactly like one the user handed it: without this, `tabs`
				// lists the new tab and `open tab=<handle>` is refused with "tab does
				// not belong to allocation". Another session still cannot claim it.
				return sessionMayAdopt(registry.requireSurface(token), requester);
			},
			// A scope ending closes the tabs it allocated; closing an opener closes its
			// unadopted link tabs through `releaseTab`. This covers the opener that is
			// NOT closed by the scope (a handed-over tab whose hand-over was revoked,
			// which returns to the user) and a stale opener token.
			closeSpawnedBy: (openerTokens) => {
				for (const token of openerTokens) {
					const parsed = parseSurface(token);
					if (!parsed) continue;
					for (const spawned of registry.unadoptedLinkTabs(parsed.tabId))
						registry.destroy(spawned.tabId);
				}
			},
			closeTab: async (token) =>
				registry.closeOwnedSurface(token, () =>
					approvals.forgetDocument(token),
				),
			isLive: (token) => {
				try {
					registry.requireSurface(token);
					return true;
				} catch {
					return false;
				}
			},
		});

		/*
		 * The card must leave when the LAST live request expires, not only when a
		 * request/respond/tab event happens to call back. Arm one timer at the
		 * earliest live `expiresAt`; `pendingEntries()` filters by `now`, so the
		 * callback re-pushes the expiry-aware count with no extra traffic.
		 */
		let approvalsExpiryTimer: ReturnType<typeof setTimeout> | null = null;
		let syncApprovalsOverlay = (): void => {};
		const approvals = new ApprovalStore({
			dir: join(options.userDataDir, "browser"),
			onChanged: () => {
				// The same destroyed-window ordering `notifyChanged` documents: this
				// fires from `resetPending()` inside the stop path.
				if (
					!options.window.isDestroyed() &&
					!options.window.webContents.isDestroyed()
				) {
					options.window.webContents.send("browser-consent-changed");
				}
				// One banner per pending request, raised HERE rather than from the renderer:
				// the renderer is exactly what may be behind another window, which is the
				// case the banner exists for (design 9.2).
				consentNotifier.announce(approvals.pendingEntries());
				// S6a's card is auto-presented from the same live queue the shield
				// counts. It is unfocused and has no decision path; this is the only
				// producer of its visibility.
				syncApprovalsOverlay();
			},
			log,
		});
		syncApprovalsOverlay = () => {
			// The app icon uses this SAME expiry clock even without an overlay.
			// No parallel timer/renderer lifetime or second approval model.
			if (!approvalsOverlay && !options.onPendingConsentChanged) return;
			if (approvalsExpiryTimer) {
				clearTimeout(approvalsExpiryTimer);
				approvalsExpiryTimer = null;
			}
			// The queue's `requester` is an authority boundary; the card gets the
			// session id so the renderer-pushed display label can name WHO asked
			// (F2), never the requested site's host.
			const entries = approvals.pendingEntries().map((entry) => ({
				...entry,
				requesterSessionId: sessionRequesterOf(entry.requester),
			}));
			options.onPendingConsentChanged?.(entries.length > 0);
			approvalsOverlay?.setModel({ entries });
			if (entries.length === 0) return;
			const delay = approvalsExpiryDelay(entries);
			// A small positive margin lets the store's own `now` pass the boundary
			// before the count is read, rather than racing the same millisecond.
			if (delay !== null) {
				approvalsExpiryTimer = setTimeout(syncApprovalsOverlay, delay + 25);
				approvalsExpiryTimer.unref?.();
			}
		};
		syncApprovalsOverlay();

		const profileDir = browserStoragePath(browserSession) ?? "";
		const facts = {
			proto: 1,
			appVersion: options.appVersion,
			profileDir,
			profilePersistent: browserSession.isPersistent(),
			userAgent: browserUserAgent(),
			domainScope: domainScopeAvailable(),
		};

		const host = new BrowserHost({
			registry,
			cdp,
			liveness: throttleKeeper,
			isActiveExtension: (id) => extensions.isActive(id),
			approvals,
			ownership,
			downloads,
			recordingEncoder: options.recordingEncoder
				? createRecordingEncoderService({
						documentUrl: options.recordingEncoder.documentUrl,
						preloadPath: options.recordingEncoder.preloadPath,
						log,
					})
				: undefined,
			log,
			debug: options.debug,
			onChanged: notifyChanged,
			facts: () => facts,
			forgetSiteData: (origin) => {
				// "Forget this site" is also the reset for its camera/microphone answer.
				mediaPermissions.forgetOrigin(origin);
				return clearOriginData(browserSession, origin, historyClearer.current);
			},
			historyFilePath: join(options.userDataDir, "browser-history.json"),
			faviconFilePath: join(options.userDataDir, "browser-favicons.json"),
			addressOverlayMode: () =>
				addressOverlay
					? addressOverlay.mode()
					: {
							mode: "suspend",
							reason:
								options.addressOverlay?.product === true
									? "unavailable"
									: "platform",
						},
			passkeyNotice: (tabId) => passkeyNotices.viewFor(tabId),
			// A live passkey request on the tab: the chrome suppresses the page
			// shim's "could not complete" band while a real prompt is on screen, and
			// a passive autofill card never appears here at all.
			pendingAuthRequest: (tabId) => authRequests.viewForTab(tabId),
			onAgentActuation: (tabId) => engagement.agentActed(tabId),
			nativeAuth: nativePasskeyNotice,
			waitingOnUser: () => heldPopups.entries(),
			mediaPermission: (tabId) => mediaPermissions.viewFor(tabId),
			approvalsCard: approvalsOverlay
				? {
						open: (input) => approvalsOverlay.open({ focus: true, ...input }),
						close: () => approvalsOverlay.close("shield"),
						setContext: (context) => approvalsOverlay.setContext(context),
						state: () => approvalsOverlay.state(),
					}
				: undefined,
		});
		hostForFocus = host;
		presenceLayoutChanged = () => host.presenceController.renderingChanged();
		forgetPresence = (tabId) => host.presenceController.forget(tabId);
		forgetOpenedTabs = (tabId) => host.forgetOpenedTabs(tabId);
		invalidateHandoff = (tabId) => host.invalidateBrowserHandoff(tabId);
		registry.beforeSelection = () => host.invalidateBrowserHandoff();
		forgetPasskeyContinue = (tabId) =>
			host.passkeyContinueLinks.forgetTab(tabId);
		forgetFavicon = (tabId) => host.tabFavicons.forget(tabId);
		const fetchFaviconBytes = makeFaviconFetch(browserSession);
		const faviconDecoder = makeNativeImageDecoder();
		// Main can resolve language after renderer renegotiation. Publish from the
		// actual locale owner, not from the renderer's earlier request or a timer.
		const stopLocaleUpdates = observeBrowserLocale(options.window);
		rollback.add(stopLocaleUpdates);
		respondToConsent = (entryId, decision) =>
			host.respondToConsent(entryId, decision);
		// The store exists from here on; every later clear reaches it. Assigned
		// together with `historyFilePath`, so a host without a store leaves the
		// slot null and the clear paths simply do not touch history.
		historyClearer.current = {
			clear: () => {
				host.clearHistory();
				host.clearFavicons();
			},
			clearOrigin: (origin) => {
				host.clearOriginHistory(origin);
				host.clearOriginFavicons(origin);
			},
		};

		// Logical ownership includes the standalone BODY / pane header. Native
		// commands still require the real foreground window and visible chrome;
		// a renderer report is never a substitute for those main-owned facts.
		const ownsChrome = () =>
			browserChromeOwnsChord({
				logicalFocus: host.chordFocus,
				chromeVisible: host.browserPresentation() !== null,
				window: options.window,
			});
		const chords = createBrowserChordRouter({
			platform: process.platform,
			presentation: () => host.browserPresentation(),
			handoffPending: () =>
				host.browserHandoffPending && browserWindowForeground(options.window),
			ownsChrome,
			ownsPage: () => {
				const record = host.browserPresentation() ? registry.activeTab : null;
				return browserPageOwnsChord({
					activeTab: record
						? {
								tabId: record.tabId,
								webContentsId: record.view.webContents.id,
								presented: record.presented,
							}
						: null,
					// Read lazily after the window/presented floor: a startup or test host
					// may carry a webContents slice without the getter.
					focusedContents: () =>
						webContents.getFocusedWebContents()?.id ?? null,
					focusedViewTabId: host.focusedPageTabId,
					window: options.window,
				});
			},
			reload: (hard) => {
				host.reloadActive(hard);
			},
			zoom: (command) => {
				const presentation = host.browserPresentation();
				if (presentation?.tabId != null)
					void host
						.controlPage(
							presentation.tabId,
							command,
							"",
							true,
							false,
							presentation,
						)
						.catch((error) =>
							log(
								`Page zoom refused: ${error instanceof Error ? error.message : "unavailable"}`,
							),
						);
			},
			history: (direction) => {
				host.historyActive(direction);
			},
			send: (message) =>
				options.window.webContents.send("browser-chord", message),
			focusChrome: () =>
				focusBrowserChordTarget(
					options.window,
					options.window.webContents,
					options.windowShow,
				),
		});
		const onChromeInput = (event: Event, input: Electron.Input): void => {
			// The app zoom listener may already have routed this through our menu
			// door. Do not execute it twice; no timing/debounce heuristic is needed.
			if (event.defaultPrevented) return;
			const handled = chords.chromeInput(event, input);
			// Per-input suppression, NOT a 150ms command debounce. Key-up or any
			// unrelated key restores menu shortcuts. Focus departure resets too.
			options.window.webContents.setIgnoreMenuShortcuts(handled);
		};
		const resetChordFocus = (): void => {
			host.setChordFocus(false);
		};
		const resetPageFocus = (): void => {
			host.clearPageFocus();
			// The person is in the app's chrome or chat, not in an agent tab.
			engagement.clearAll();
			humanClipboardActivations.clearAll();
		};
		const resetMenuShortcutSuppression = () => {
			// `webContents` itself throws on a destroyed window (see `notifyChanged`).
			if (options.window.isDestroyed()) return;
			if (!options.window.webContents.isDestroyed())
				options.window.webContents.setIgnoreMenuShortcuts(false);
		};
		host.onChordFocusChanged = (focused) => {
			if (!focused) resetMenuShortcutSuppression();
		};
		options.window.webContents.on("before-input-event", onChromeInput);
		// The window's own renderer taking focus means the user is in chrome or chat,
		// not a driven page. A view's own `blur` covers the same move; this is the
		// belt for a focus change that never emits one (destroyed/restored views).
		options.window.webContents.on("focus", resetPageFocus);
		// OS blur is not departure from the browser's DOM owner. Native guards
		// above refuse inactive windows; retaining the logical owner removes the
		// reactivation/menu race against an asynchronous renderer focus report.
		options.window.on("blur", resetMenuShortcutSuppression);
		// Engagement is a LIVE signal (review B3): a person who left the app is not
		// engaging any tab, so a provider document cannot load on the strength of
		// a selection made before they left (`tab-engagement.ts`).
		const endEngagementOnBlur = (): void => {
			engagement.windowBlurred();
			humanClipboardActivations.clearAll();
			// A button held when the window lost focus will not report its release
			// to this page; do not leave the agent waiting on it.
			host.presenceController.arbiter.pointerLostEverywhere();
		};
		const onWindowFocus = (): void => {
			const active = registry.activeTab;
			engagement.windowFocused(active?.presented ? active.tabId : null);
		};
		options.window.on("blur", endEngagementOnBlur);
		options.window.on("focus", onWindowFocus);
		options.window.on("closed", resetChordFocus);
		// A renderer that reloads (HMR, Cmd+R on a non-browser route) or crashes runs
		// no unmount cleanup, so its `focusout`/`report(false)` never arrives and the
		// flag would stay true while the window keeps focus: chat would then have
		// Cmd+R/W/T/L claimed and sent to a renderer with no listener (review R7).
		// Only a MAIN-FRAME, cross-document navigation counts; an in-page route
		// change keeps the same renderer and its own focus reports.
		const resetOnNavigation = (details: {
			isMainFrame: boolean;
			isSameDocument: boolean;
		}): void => {
			if (details.isMainFrame && !details.isSameDocument) {
				resetChordFocus();
				host.resetBrowserPresentation();
			}
		};
		options.window.webContents.on("did-start-navigation", resetOnNavigation);
		const resetHandoffOnCrash = () => {
			resetChordFocus();
			host.resetBrowserPresentation();
		};
		options.window.webContents.on("render-process-gone", resetHandoffOnCrash);
		const detachChords = (): void => {
			host.clearChordState();
			// A WINDOW CLOSE DESTROYS THE WINDOW BEFORE THIS HOST STOPS: the `closed`
			// hook calls `stop()`, and every `webContents` access below then throws
			// "Object has been destroyed". Nothing is left to detach from in that case;
			// the listeners died with the renderer. S1's clean-stop row is what made
			// this ordering visible.
			if (options.window.isDestroyed()) return;
			options.window.webContents.removeListener(
				"before-input-event",
				onChromeInput,
			);
			options.window.webContents.removeListener("focus", resetPageFocus);
			options.window.removeListener("blur", resetMenuShortcutSuppression);
			options.window.removeListener("blur", endEngagementOnBlur);
			options.window.removeListener("focus", onWindowFocus);
			options.window.removeListener("closed", resetChordFocus);
			options.window.webContents.removeListener(
				"did-start-navigation",
				resetOnNavigation,
			);
			options.window.webContents.removeListener(
				"render-process-gone",
				resetHandoffOnCrash,
			);
		};
		// An initialization failure after wiring must not leave an old input
		// router beside the next attempt's router or keep menu suppression alive.
		rollback.add(detachChords);
		// Vendor startup can open a welcome/sign-in tab through the real registry;
		// restore only after every per-view callback has a fully constructed host.
		// NOT awaited (review R1-3): worker readiness can take seconds (measured
		// 2.0–8.4 s for 1Password) and must never delay the browser becoming
		// usable; each extension reports its own status as it loads.
		void extensions.restore().catch((error: unknown) => {
			log(`[browser] extension restore failed: ${String(error)}`);
		});

		// Restore BEFORE any interaction is possible, and after the session handlers
		// exist (the user agent must already be set: Electron documents that
		// `setUserAgent` does not affect existing WebContents, so a restore that beat
		// it would leave the first tab presenting the default Electron UA).
		//
		// NOT awaited. The call allocates every view as a dormant `about:blank`
		// tab and settles the active tab synchronously, so the strip is correct on
		// the first paint with zero background network/CPU/GPU work while the
		// browser panel is closed; each restored tab hydrates lazily on first
		// presentation (or explicit reload/history/hand-over).
		// Old files can hold a sign-in callback (`?code=…`) written before captures
		// scrubbed them; rewrite the file without those entries before anything
		// reads it, so the secret leaves the disk on this launch.
		scrubSessionFileCallbacks(sessionStore.filePath, log);
		const recorded = readSession(sessionStore.filePath, log);
		host.restoreTabs(recorded);
		if (recorded.length) {
			log(
				`[browser] restored ${recorded.length} tab(s) from ${SESSION_FILENAME}; every restored tab is user-owned and holds no handle (design 7.3)`,
			);
		}

		/*
		 * The console rides THIS endpoint, THIS record and THIS key (design 10.1), so it
		 * starts beside the server rather than behind one of its own. Two consequences
		 * worth naming:
		 *
		 *  - the dispatch below is the only place the two namespaces meet, and it routes
		 *    by the console's own predicate rather than by a prefix match, so a browser
		 *    method can never be answered by a console result;
		 *  - a console that is off (the kill switch, or node-pty failing to load) is
		 *    still a TYPED answer to a console method — `console_unavailable` naming
		 *    which of the conditions failed — rather than a transport error, because the
		 *    tool's gate and the record's `console` field are what keep the agent from
		 *    calling in the first place, and a caller that got through anyway deserves
		 *    the reason.
		 */
		const consoleStartup = await startConsoleHost({
			window: options.window,
			expectedUrl: options.expectedUrl,
			appVersion: options.appVersion,
			notifier: options.notifier,
			/*
			 * The capture view's document and preload, forwarded rather than re-derived:
			 * only the app knows where its own bundle lives, and a console host that
			 * guessed would answer a screenshot with a blank frame rather than with its
			 * own typed refusal. WITHOUT THESE TWO the host builds no capture view at all,
			 * which the live proof rig caught as `capture_unavailable` on a surface with
			 * no displayed pane — the exact shape of a seam that is wired in tests and
			 * forgotten in the one call site that matters.
			 */
			consoleCaptureUrl: options.consoleCaptureUrl,
			preloadPath: options.preloadPath,
			userShellPath: options.userShellPath,
			log,
		});

		rollback.add(() => consoleStartup.stop());
		checkpoint();
		const sessionKey = mintSessionKey();
		const server: RpcServer = await startRpcServer({
			key: sessionKey,
			instanceId: hostInstanceId,
			dispatch: async (method, params, requestId) => {
				if (!isConsoleDispatchMethod(method)) {
					return host.dispatch(method, params, requestId);
				}
				if (!consoleStartup.ok) {
					throw new ConsoleError(
						"console_unavailable",
						`this app's console is not available (${consoleStartup.reason}): ${consoleStartup.detail}`,
						{ reason: consoleStartup.reason },
					);
				}
				return consoleStartup.dispatch(method, params);
			},
			log,
			capabilities: () => ({ console: consoleStartup.ok }),
		});

		rollback.add(() => server.close());
		checkpoint();
		stateWriter = new BrowserStateWriter(
			stateFilePath(),
			() => {
				const consoleCounts = consoleStartup.ok
					? consoleStartup.counts()
					: {
							total: 0,
							agent: 0,
							live: 0,
							archived: 0,
							maxLive: 0,
							hostEpoch: undefined,
							startedAt: undefined,
							generation: undefined,
							sampledAt: undefined,
						};
				return {
					tabs: registry.count(),
					agentTabs: registry.agentTabCount(),
					profileDir,
					console: consoleStartup.ok,
					consoleSurfaces: consoleCounts.total,
					consoleAgentSurfaces: consoleCounts.agent,
					consoleLive: consoleCounts.live,
					consoleArchived: consoleCounts.archived,
					consoleMaxLive: consoleCounts.maxLive,
					// Console recreation and a window rebind are distinct lifecycle events.
					// Never infer the former from the app's stable process instance alone.
					...(consoleStartup.ok && {
						consoleHostEpoch: consoleCounts.hostEpoch,
						consoleStartedAt: consoleCounts.startedAt,
						consoleGeneration: consoleCounts.generation,
						consoleSampledAt: consoleCounts.sampledAt,
					}),
				};
			},
			{
				appVersion: options.appVersion,
				instanceId: hostInstanceId,
				onError: (error) => log(`[browser] state file: ${String(error)}`),
			},
		);
		rollback.add(() => stateWriter?.clear());
		stateWriter.start(server.port, sessionKey);

		/**
		 * The probe's answer, enriched with the ACTIVE PAGE's structural facts from
		 * the registry this host owns. The controller deliberately has no registry
		 * reference; the matrix's "page bounds and visibility identical before/show/
		 * after" is a claim about the page, so the host merges it here rather than
		 * teaching the child about its sibling.
		 */
		const probeAddressOverlay = async (
			action: AddressOverlayProbeAction,
			argument?: unknown,
		): Promise<AddressOverlayFacts> => {
			if (!addressOverlay) {
				throw new Error(
					"address_overlay_unavailable: this host owns no controller.",
				);
			}
			const facts = await addressOverlay.probe(action, argument);
			const record = registry.activeTab;
			const page = record
				? {
						tabId: record.tabId,
						presented: record.presented,
						bounds: record.view.getBounds?.() ?? null,
						visible: record.view.getVisible?.() ?? false,
					}
				: null;
			return { ...facts, page };
		};
		/**
		 * S2's projection entry. The controller revalidates every field against its
		 * own layout snapshot; this function only proves the host still owns one.
		 * It returns the controller's decision, never a fabricated acceptance.
		 */
		const projectAddressOverlay = (payload: unknown): Promise<unknown> => {
			if (!addressOverlay) {
				throw new Error(
					"address_overlay_unavailable: this host owns no controller.",
				);
			}
			return addressOverlay.project(payload);
		};
		if (addressOverlay) {
			// Reads the CURRENT controller through the bindings slot per call. A retry
			// replaces the slot and no handler can keep a stale attempt's controller.
			bindings.addressOverlayProbe = probeAddressOverlay;
			if (options.addressOverlay?.list === true) {
				bindings.addressOverlayProject = projectAddressOverlay;
			}
		}

		Object.assign(bindings, {
			window: () => options.window,
			expectedUrl: options.expectedUrl,
			host: () => host,
			onTrustedTabSelection: (tabId) => {
				if (registry.activeTab?.tabId === tabId)
					engagement.selected(
						tabId,
						true,
						!options.window.isDestroyed() && options.window.isFocused(),
					);
			},
			webauthn: () => webauthn,
			composite: {
				ack: (payload) => liveComposite.ack(payload),
				consumer: (ready) => liveComposite.setConsumer(ready),
			},
			passkeyNotice: {
				dismiss: (tabId, at) => {
					const dismissed = passkeyNotices.dismiss(tabId, at);
					if (dismissed) notifyChanged();
					return dismissed;
				},
				openInSystemBrowser: (tabId, at) =>
					openPasskeyNoticeInSystemBrowser({
						notices: passkeyNotices,
						tabId,
						at,
						currentUrl: (id) => {
							const record = registry.get(id);
							return record && !record.view.webContents.isDestroyed()
								? record.view.webContents.getURL() || null
								: null;
						},
						openExternal: (url) => options.openExternal(url),
						log,
					}),
				// The user's own tab for an agent tab's passkey sign-in: the host's
				// user-tab path (`continueAgentTabInUserTab`) reads the agent tab's URL
				// itself, so this slot passes only ids.
				continueInUserTab: (tabId, at) =>
					continuePasskeyNoticeInUserTab({
						notices: passkeyNotices,
						tabId,
						at,
						ownerOf: (id) => registry.get(id)?.owner ?? null,
						// Copying a URL neither moves nor settles a native chooser request
						// in the original tab, including one that starts during the copy.
						openUserTab: (id) => host.continueAgentTabInUserTab(id),
						log,
					}),
			},
			userAttention: {
				open: (tabId) => {
					if (!registry.get(tabId)) return false;
					registry.activate(tabId);
					engagement.selected(
						tabId,
						true,
						!options.window.isDestroyed() && options.window.isFocused(),
					);
					for (const popup of heldPopups.take(tabId))
						presentPopupWindow(popup, options.windowShow, {
							trigger: "popup-attention-open",
							report: options.reportRaise,
						});
					notifyChanged();
					return true;
				},
			},
			clearData: async (what: ClearWhat) => {
				await sessionCookies.clearBrowsingData(what);
				// "Everything" includes the remembered camera/microphone answers.
				if (what === "everything") mediaPermissions.clearAll();
			},
			mediaPermission: {
				decide: async (tabId, id, decision, trusted, isCurrent) => {
					const accepted = await mediaPermissions.decide(tabId, id, decision, {
						trusted,
						isCurrent,
					});
					if (accepted) notifyChanged();
					return accepted;
				},
				// U6/D3: the system-blocked notice's one-click way to the fix. The
				// renderer names the notice; main picks the pane, and the URL comes
				// only from the fixed `SYSTEM_SETTINGS_URL` allowlist.
				openSystemSettings: async (tabId, id) => {
					const pane = mediaPermissions.systemSettingsPaneFor(tabId, id);
					if (!pane || process.platform !== "darwin") return false;
					try {
						await shell.openExternal(SYSTEM_SETTINGS_URL[pane]);
						return true;
					} catch (error) {
						log(`[browser] could not open System Settings: ${String(error)}`);
						return false;
					}
				},
			},
			// THE REVEAL TAKES NO PATH FROM THE RENDERER (§16.4): it opens the directory the
			// host is actually writing into, so the one place a page-derived string could
			// have become a path stays out of the IPC surface as well. `shell.openPath`
			// answers "" on success and a message on failure, which is returned rather than
			// thrown: a reveal that fails is a Finder problem, not a fault in the agent's
			// download.
			revealDownloads: async () => {
				// `downloadDir` rather than the chrome projection's own `dir`: this button is
				// about the FOLDER the host writes into, not about the tab the user happens to be
				// looking at, so it must not go blank when the active tab has no download of its
				// own (review round 1, U2 scoped the strip per tab and this is the other half of
				// that decision).
				const dir = downloads.downloadDir();
				if (!dir) return "no download directory yet";
				return shell.openPath(dir);
			},
			log,
		});

		log(
			`[browser] host on ${server.address}:${server.port} (proto ${facts.proto}), profile ${profileDir || "(in-memory)"}, agent tabs ${registry.agentTabCount()}/${8}, console ${consoleStartup.ok ? `on (${consoleStartup.counts().total} surface(s))` : `off (${consoleStartup.reason})`}`,
		);

		const handle: BrowserHostHandle = {
			chords,
			host,
			port: server.port,
			profileDir,
			agentTabs: () => registry.agentTabCount(),
			sessionCookies: () => restoreReport,
			...(addressOverlay ? { addressOverlay: probeAddressOverlay } : {}),
			// stopLocaleUpdates() stays stop()'s first statement, as in rollback: a
			// locale push must not reach a host mid-teardown while extensions.dispose()
			// is awaited (pinned by scripts/i18n/census-locale-switch.test.mjs).
			stop: async () => {
				stopLocaleUpdates();
				removeWebStoreBridge();
				await extensions.dispose();
				detachChords();
				host.flushHistory();
				host.flushFavicons();
				/*
				 * The quit-time capture, taken BEFORE the views are destroyed
				 * (`captureTabs` reads each view's live navigation history and a destroyed
				 * view has none) - and the one place a capture may be REFUSED.
				 *
				 * A capture taken while the process is coming down can be short for a reason
				 * that is not the user's doing: the views may already be gone (SIGTERM, an
				 * update restart, a renderer crash). Measured: a SIGTERM quit left
				 * `{"version":1,"tabs":[]}` in 8 of 8 runs while a window close kept the
				 * tabs. `stopSnapshotDecision` refuses a capture shorter than the record
				 * already on disk, so the worst case is a tab the user had just closed
				 * coming back rather than a session disappearing. This is also why the flush
				 * lives here rather than in `before-quit`: stopping the host is what happens
				 * on a quit AND on a window close, so one call site covers both instead of a
				 * quit-only hook that a window close would skip.
				 *
				 * THE DECISION AND THE WRITE ARE ONE CALL, on the store
				 * (`commitStopCapture`), because splitting them was round 3's MAJOR: the
				 * refusal has to take back what is staged and stop accepting more, or the
				 * `flush()` two lines down writes the capture the decision just refused.
				 */
				const atStop = captureTabs(
					registry.list(),
					registry.activeTab?.tabId ?? null,
					host.failedTabIds(),
				);
				const decision = sessionStore.commitStopCapture(atStop);
				if (!decision.write) {
					log(
						`[browser] not overwriting ${SESSION_FILENAME} at stop: ${decision.reason}`,
					);
				}
				// Nothing durable is written after this point: the store is sealed with the
				// decision, and the per-view `destroyed` handlers below still fire a capture
				// each (a strip that no longer exists is another way to lose the session).
				sessionStore.flush();
				// The overlay child goes before the page views: its webContents is a
				// child of the same window, and disposal is idempotent with rollback.
				addressOverlay?.dispose("host-stop");
				if (approvalsExpiryTimer) {
					clearTimeout(approvalsExpiryTimer);
					approvalsExpiryTimer = null;
				}
				approvalsOverlay?.dispose("host-stop");
				// Every hidden encoder window, before the views: a recording's own abort
				// reaches the same dispose through `cdp.close()`, and this is the one that
				// does not depend on a tab still being attached (D21).
				disposeAllRecordingEncoders();
				// Before the views: ends the frame subscription, drops every buffered
				// frame and tells the shell to clear its canvas.
				disposeComposite();
				stopAuthSweep();
				throttleKeeper.dispose();
				registry.destroyAll();
				await Promise.allSettled([...releases]);
				await cdp.close();
				await server.close();
				// After the socket is closed no new console command can arrive, so every
				// pty `consoleStartup.stop()` reaps is one nobody is mid-call on. Start
				// it without awaiting first so the 1300 ms PTY reaping window overlaps
				// with the browser teardown and CDP session-cookie snapshot (neither
				// touches console state), then await it below before releasing the hold
				// so `node-pty` settles before Electron enters `node::FreeEnvironment()`.
				let consoleStop: Promise<void>;
				try {
					consoleStop = consoleStartup.stop().catch((error) => {
						log(`[browser] console host stop failed (${String(error)})`);
					});
				} catch (error) {
					log(`[browser] console host stop failed (${String(error)})`);
					consoleStop = Promise.resolve();
				}
				unregisterBrowserIpc();
				detachSessionHandlers();
				detachClipboardArmObserver();
				humanClipboardActivations.clearAll();
				livePopupWindows.clear();
				// Answers every held camera/microphone callback and drops the notices on
				// the normal stop too, not only on a failed start (review R2).
				mediaPermissions.dispose();
				unregisterChromeSurfacePreload();
				// Before the views go: a pending chooser's callback is the page's promise,
				// and the page is about to stop existing. The listener goes with it, so a
				// second host start in this process cannot find two of them.
				detachWebauthn();
				webauthn.dispose();
				stateWriter?.clear();
				approvals.resetPending();
				ownership.clear();
				flushBrowserStorage(browserSession);
				// The snapshot reads the jar through the hidden view, so it has to happen
				// BEFORE that view is released. It is also what removes the marker that
				// tells the next start whether this shutdown was clean, so it is the last
				// thing this feature writes.
				try {
					await sessionCookies.snapshot();
				} catch (error) {
					log(
						`[browser] session cookies: the snapshot failed (${String(error)})`,
					);
				}
				await consoleStop;
				cookieJar.dispose();
				log("[browser] host stopped");
			},
		};
		checkpoint();
		published = true;
		activeHost = handle;
		rollback.commit();
		return handle;

		/**
		 * Build one driven view. These webPreferences are the security contract
		 * (design 11.5): the shared persistent partition, `sandbox: true`,
		 * `contextIsolation: true`, `nodeIntegration: false`, and NO preload at all.
		 * The app's own renderer is `sandbox: false` only because it carries the
		 * preload and the desktop IPC surface — which is exactly what a driven page
		 * must never reach, so the two are configured in opposite directions on
		 * purpose rather than by inheritance.
		 */
		function buildView(window: BrowserWindow): WebContentsView {
			const view = new WebContentsView({
				webPreferences: {
					partition: BROWSER_PARTITION,
					contextIsolation: true,
					nodeIntegration: false,
					webSecurity: true,
					allowRunningInsecureContent: false,
					sandbox: true,
					// NEVER throttled from creation: a detached WebContentsView with
					// throttling on reports document.visibilityState "hidden"; toggling
					// throttling (and CDP focus emulation) later flips the page to
					// "visible" and fires `visibilitychange`, which makes Okta's hosted
					// sign-in page reload a single-use OAuth callback URL (measured:
					// reload replays `/oauth2/v1/authorize/callback` -> Okta
					// SOCIAL_TRANSACTION_EXPIRED). Keeping the preference false makes every
					// new document start with a stable "visible" state across navigations.
					backgroundThrottling: false,
					// No `preload`: a driven page has no bridge to anything.
				},
			});
			// Native isolated zoom is per WebContents, not Chromium's origin-wide
			// default. Cookies/policy still use the same persistent partition.
			view.webContents.setZoomMode("isolated");
			view.webContents.setZoomFactor(1);
			// A page's own `app-region: drag` would make that part of OUR window
			// title bar the moment this view is presented: the person's click is
			// swallowed as a window drag and a double-click zooms the window, while
			// the agent's CDP input keeps working (operator report, 0.67.0). And
			// Electron keeps that region for the life of the tab, across every
			// later navigation, unless a document reports an empty one. Armed
			// here, before the view can be attached, so no tab view exists without
			// it; `page-drag-regions.ts` has the mechanism and the measurements.
			keepPageOutOfWindowDragRegions(view.webContents, ISOLATED_WORLD_ID);
			window.contentView.addChildView(view);
			// SIZED BEFORE THE FIRST HIDE, and the order is load-bearing: measured on
			// Electron 44, a WebContentsView that is hidden first and sized afterwards
			// keeps a 0×0 layout viewport — its renderer reads `innerWidth === 0` and
			// every point query (`document.elementsFromPoint`, the primitive behind the
			// `hit_test` action) answers an empty stack. The registry's layout pass
			// re-applies this same rect on creation, but too late to matter. The rect is
			// its `BACKGROUND_VIEWPORT`, the size a tab that never becomes the surface
			// is promised by design 11.4/6.4.
			view.setBounds(BACKGROUND_VIEWPORT);
			// Hidden until the registry's layout pass decides otherwise: only the active
			// tab occupies the content rect, so a tab created in the background paints
			// nothing over the app's own UI while it loads.
			view.setVisible(false);
			// Size while attached FIRST, preserving the background viewport. Hiding
			// alone still lets a navigation commit take native input from any UI
			// field; only an explicitly presented page belongs in this window.
			setBrowserViewPresented(window.contentView, view, false);
			// A freshly built view is unpresented (hidden + detached). The view keeps
			// `backgroundThrottling: false` so Page Visibility stays stable while
			// detached; the keeper tracks liveness leases without toggling it.
			throttleKeeper.attach(view.webContents);
			throttleKeeper.setPresented(view.webContents, false);
			return view;
		}

		/** Per-webContents handlers. Session-level handlers were installed once,
		 * above; these are per view because that is where Electron puts them. */
		function wireView(view: WebContentsView, tabId: number): void {
			const contents = view.webContents;
			contents.once("destroyed", () => {
				throttleKeeper.forget(contents);
			});
			// The view's own focus is the native fact the menu/accelerator route needs:
			// `getFocusedWebContents()` can stay null while a WebContentsView holds focus
			// (measured on Electron 44.3.0), and a menu click may arrive with no callback
			// window. `ownsPage` combines this with the active/presented check.
			contents.on("focus", () => {
				host.setPageFocused(tabId, true);
				// Main owns "the user clicked into the page": a parent DOM blur cannot
				// see it (S3 V-FOCUS-CLICK is blocked), and the native focus event is
				// the fact itself. This lowers the product popout for that tab only.
				addressOverlay?.dismissForTab(tabId, "page_focus");
			});
			contents.on("blur", () => {
				host.setPageFocused(tabId, false);
				humanClipboardActivations.clear(contents.id);
			});
			/*
			 * Google sign-in trust identity: switch `webContents` userAgent (which
			 * drives BOTH `navigator.userAgent` and request `User-Agent`) to native
			 * Electron UA as early as navigation start for Google auth URLs, and
			 * reset to session default Chrome UA on non-Google destinations.
			 *
			 * WHY THE RESET IS NOT APPLIED AT COMMIT: Chromium's
			 * `WebContentsImpl::SetUserAgentOverride` reloads the page
			 * (`ReloadType::BYPASSING_CACHE`) whenever the override changes while the
			 * frame tree is still loading and the visible entry was loaded with an
			 * override — and a document that has just committed is always still
			 * loading. A navigation that STARTS on a Google host and is redirected
			 * off it (Google OAuth's 302 to the site's own callback) commits with
			 * the Electron override still armed, so clearing it from `did-navigate`
			 * replayed the URL the commit had just consumed: Atlas/Okta's single-use
			 * `/oauth2/v1/authorize/callback` was fetched a second time and Okta
			 * answered `access_denied / Social transaction expired` (same-URL reload
			 * ~2 ms after the commit, before the page's own scripts could run).
			 * The clear therefore waits for `did-stop-loading`, where the frame tree
			 * is no longer loading and the override change cannot reload anything.
			 * A redirect cannot be caught earlier: `did-start-navigation` only fires
			 * for the URL a navigation started at, and changing the UA from
			 * `did-redirect-navigation` trips Chromium's own
			 * `CHECK(!ua_change_requires_reload_)` (Electron aborts with SIGTRAP).
			 * Switching TO the Electron UA at commit is unchanged and deliberate: it
			 * is what gives a redirect-landed Google page its Electron
			 * `navigator.userAgent` (Chromium reloads the idempotent Google auth page
			 * once; without it the trust check sees the session Chrome UA).
			 */
			let pendingGoogleUaReset = false;
			contents.on(
				"did-start-navigation",
				(_event, url, _isInPlace, isMainFrame) => {
					if (!isMainFrame) return;
					pendingGoogleUaReset = false;
					applyGoogleAuthUserAgent(contents, url);
				},
			);
			contents.on("did-stop-loading", () => {
				if (!pendingGoogleUaReset) return;
				if (contents.isDestroyed()) {
					pendingGoogleUaReset = false;
					return;
				}
				// Still loading (a superseding load started before this stop): keep the
				// reset armed for that load's own did-stop-loading.
				if (contents.isLoading()) return;
				pendingGoogleUaReset = false;
				const current = contents.getURL();
				// A redirect chain may have carried us somewhere else since the
				// deferred decision; only clear the override off Google auth hosts.
				if (isGoogleAuthUrl(current)) return;
				applyGoogleAuthUserAgent(contents, current);
			});
			/*
			 * THE PASSKEY SHIM'S ONE-WAY SIGNAL (see `passkey-notice.ts`). The frame comes
			 * from Electron's event, not from the message, so the origin the user is shown
			 * is the requesting frame's real one. `frame.parent !== null` marks an embedded
			 * frame. Main only READS the line; nothing is sent back into the page.
			 *
			 * Idempotency per navigation commit is tracked HERE in main rather than via a
			 * Symbol on `CredentialsContainer.prototype`: `did-frame-finish-load` only
			 * retries when `did-frame-navigate` did not succeed for the same commit.
			 */
			const passkeyFrameState = new Map<
				string,
				{
					generation: number;
					state: "pending" | "done" | "failed";
					retryOnFailure: boolean;
				}
			>();
			const rememberPasskeyFrame = (
				frameKey: string,
				entry: {
					generation: number;
					state: "pending" | "done" | "failed";
					retryOnFailure: boolean;
				},
			) => {
				passkeyFrameState.delete(frameKey);
				passkeyFrameState.set(frameKey, entry);
				while (passkeyFrameState.size > MAX_PASSKEY_FRAME_STATE) {
					const oldest = passkeyFrameState.keys().next().value;
					if (oldest === undefined) break;
					passkeyFrameState.delete(oldest);
				}
			};
			const injectPasskeyShim = (
				frame: WebFrameMain | undefined | null,
				frameKey: string,
				generation: number,
			) => {
				// http(s) documents only: `about:blank`, `file:` and extension pages have
				// no origin the notice could name, and nothing there needs a notice.
				if (
					!frame ||
					frame.isDestroyed() ||
					!shouldInjectPasskeyShim(frame.url)
				) {
					const current = passkeyFrameState.get(frameKey);
					if (current && current.generation === generation) {
						current.state = "failed";
					}
					return;
				}
				frame
					.executeJavaScript(
						passkeyShimSource(
							passkeyNotices.nonceFor(tabId, frameKey),
							// Pending is observed in BOTH gate states: a configured
							// Touch ID authenticator does not serve every request
							// (usb/hybrid-only allowCredentials never reach it).
							webauthnInstall.configured
								? PASSKEY_PENDING_WITH_PLATFORM_MS
								: PASSKEY_PENDING_MS,
						),
					)
					.then(
						() => {
							const current = passkeyFrameState.get(frameKey);
							if (current && current.generation === generation) {
								current.state = "done";
								current.retryOnFailure = false;
							}
						},
						() => {
							// A frame that navigated or died mid-injection: if finish-load
							// already arrived while this commit's injection was pending,
							// retry once; otherwise finish-load will see `state === "failed"`.
							const current = passkeyFrameState.get(frameKey);
							if (!current || current.generation !== generation) return;
							current.state = "failed";
							if (current.retryOnFailure) {
								current.retryOnFailure = false;
								const nextGeneration = current.generation + 1;
								current.generation = nextGeneration;
								current.state = "pending";
								const [pid, rid] = frameKey.split(":").map(Number);
								injectPasskeyShim(
									webFrameMain.fromId(pid, rid),
									frameKey,
									nextGeneration,
								);
							}
						},
					);
			};
			contents.on(
				"did-frame-navigate",
				(
					_event,
					_url,
					_code,
					_text,
					_isMainFrame,
					frameProcessId,
					frameRoutingId,
				) => {
					const frameKey = `${frameProcessId}:${frameRoutingId}`;
					const generation =
						(passkeyFrameState.get(frameKey)?.generation ?? 0) + 1;
					rememberPasskeyFrame(frameKey, {
						generation,
						state: "pending",
						retryOnFailure: false,
					});
					injectPasskeyShim(
						webFrameMain.fromId(frameProcessId, frameRoutingId),
						frameKey,
						generation,
					);
				},
			);
			contents.on(
				"did-frame-finish-load",
				(_event, _isMainFrame, frameProcessId, frameRoutingId) => {
					const frameKey = `${frameProcessId}:${frameRoutingId}`;
					const current = passkeyFrameState.get(frameKey);
					if (current?.state === "done") return;
					if (current?.state === "pending") {
						current.retryOnFailure = true;
						return;
					}
					const generation = (current?.generation ?? 0) + 1;
					rememberPasskeyFrame(frameKey, {
						generation,
						state: "pending",
						retryOnFailure: false,
					});
					injectPasskeyShim(
						webFrameMain.fromId(frameProcessId, frameRoutingId),
						frameKey,
						generation,
					);
				},
			);
			contents.on("console-message", (event) => {
				// ONLY the message is used for passkey attribution: the event's `frame`
				// is the top frame even for a child's line (measured), so the frame is
				// resolved from the nonce instead.
				const { message, level, lineNumber, sourceId } = event as unknown as {
					message: string;
					level: string | number;
					lineNumber?: number;
					sourceId?: string;
				};
				if (passkeyNotices.observe(tabId, message)) {
					// LATE CORROBORATION (review B5): 1Password's generic host document
					// is admitted before the page's pending `credentials.get()` is
					// observed, so it went in as a passive card. A pending signal now
					// makes the still-present frame the ceremony it is (notice, and
					// close/navigate refused). A NotAllowedError notice does not.
					if (passkeyNotices.pendingFor(tabId))
						authRequests.corroborate(contents.id);
					notifyChanged();
				}
				// Native Electron console capture replaces CDP `Runtime.enable` so
				// agent tabs capture console output and uncaught exceptions without
				// triggering V8 Error.prepareStackTrace traps.
				if (hasLogCapture(contents.id)) {
					recordConsoleMessage(contents.id, {
						level,
						message,
						lineNumber,
						sourceId,
					});
				}
			});
			/*
			 * A PAGE PRESS IS A DISMISSAL EVEN WHEN THE PAGE ALREADY HAS FOCUS
			 * (operator report, 2026-10-24). The focus handler above fires once,
			 * when focus ARRIVES; a second click into an already-focused page
			 * produces no focus event, and the owner input's blur then carries the
			 * null `relatedTarget` the row deliberately keeps (that value is also a
			 * window deactivation). The page's own input pipeline sees every press,
			 * so it is the one fact that can lower the field in that case.
			 * `dismissForTab` is scoped to the bound/active tab. It performs one
			 * idempotent hide (and one log line) per page press even when no child
			 * is shown: the press is the edit-session dismissal, so it must not
			 * wait for a projection (the pending-first-answer case has none). The
			 * renderer's abandonment is a no-op when there is no edit. The
			 * suggestion child's row-commit observer is a different WebContents
			 * and is not involved.
			 */
			// A document that just became ready has no agent pointer in it; if one
			// is showing on this tab, put it back in place.
			contents.on("dom-ready", () =>
				host.presenceController.documentChanged(tabId),
			);
			contents.on("before-mouse-event", (_event, mouse) => {
				// THE HUMAN/AGENT ARBITER'S FEED FOR THE BUTTONS, and it is first
				// because the return below drops everything but the two button
				// edges. A person's press, release, move and leave on this page are
				// recorded as booleans and counts - never coordinates - so an agent
				// command arriving mid-gesture waits for them instead of acting
				// under their hand. The host's own CDP input reaches this same
				// event, so it is fenced the way the engagement gesture below is.
				// THE WHEEL IS NOT SEEN HERE: this event never fires for it; see
				// the `input-event` listener below.
				feedMouseEvent(
					host.presenceController.arbiter,
					tabId,
					mouse,
					cdp.isDispatchingInput(contents.id),
				);
				if (mouse.type === "mouseLeave") {
					engagement.pagePointerLeft(tabId);
					return;
				}
				if (mouse.type !== "mouseDown" && mouse.type !== "mouseUp") return;
				if (mouse.type === "mouseDown")
					addressOverlay?.dismissForTab(tabId, "page_pointer");
				// Chromium can deliver a primary press before window focus, then
				// deliver its release (and run the page's click handler) after focus.
				// Observe both edges here, before the page can request a prompt, and
				// fence BOTH against CDP input. Never infer authority from DOM events.
				const presented = registry.get(tabId)?.presented === true;
				const gesture = {
					synthetic: cdp.isDispatchingInput(contents.id),
					primary: mouse.button === "left",
					windowFocused:
						!options.window.isDestroyed() && options.window.isFocused(),
					active: registry.activeTab?.tabId === tabId,
					presented,
				};
				// A real human primary click on the presented tab must immediately
				// disarm any expiring post-agent-click file-chooser intercept timer so
				// clicking `<input type="file">` is never blocked.
				if (
					mouse.type === "mouseDown" &&
					!gesture.synthetic &&
					gesture.primary &&
					gesture.active &&
					presented
				) {
					cdp.releaseFileChooserInterceptNow(contents.id);
				}
				// Track real human primary pointer activation for native
				// `clipboard-sanitized-write` on focused, active, presented agent tabs.
				if (
					!gesture.synthetic &&
					gesture.primary &&
					gesture.windowFocused &&
					gesture.active &&
					presented
				) {
					humanClipboardActivations.record(contents.id);
				}
				if (mouse.type === "mouseDown") engagement.pagePressed(tabId, gesture);
				else engagement.pageReleased(tabId, gesture);
			});
			// THE ARBITER'S FEED FOR SCROLLING. `before-mouse-event` reports button
			// edges and moves but not the wheel (measured on Electron 45.1.0: a
			// wheel that scrolled the page by 120 px raised nothing there), so a
			// person's scrolling is read from the event that does carry it. Only
			// THAT it happened is kept, and the host's own CDP input is fenced
			// out; the agent's `scroll` verb is a page expression, not input, and
			// never arrives here at all.
			contents.on("input-event", (_event, input) => {
				feedInputEvent(
					host.presenceController.arbiter,
					tabId,
					input,
					cdp.isDispatchingInput(contents.id),
				);
			});
			// The user's own navigation starts here; a page/agent-initiated one shares
			// the event, which is why the design scopes "navigating dismisses" to the
			// bound tab's main frame and not to a background tab's load.
			contents.on(
				"did-start-navigation",
				(_event, _url, isInPlace, isMainFrame) => {
					// A SAME-DOCUMENT NAVIGATION IS NOT A NAVIGATION the user made: a SPA
					// route change or a hash rewrite while the field is raised must not
					// discard the draft. The owner-level listener excludes it for the same
					// reason (nit round 1, NIT-1 / UX U4).
					if (isMainFrame && !isInPlace) {
						host.invalidateBrowserHandoff(tabId);
						addressOverlay?.dismissForTab(tabId, "navigation");
					}
				},
			);

			// Popups: `about:blank` and http(s) are admitted, everything else is refused
			// with a log line (docs/design/browser-oauth-popups.md 1.1). What an admitted
			// one BECOMES is decided in `did-create-window` below: an opener-bearing
			// popup is a real child window, an opener-less link is a tab.
			// The deny-all that used to live here was measured against a real page whose
			// sign-in legitimately uses `window.open` — the console's MSAL `loginPopup` —
			// and lost: a denied `window.open` returns `null`, and the opener/postMessage
			// contract cannot be rebuilt from the URL. The main window's own handler is
			// still deliberately not copied: its trusted-auth-domain allowlist exists for
			// the app's own OAuth popup, while a driven page is arbitrary web content, so
			// the boundary here is the hardened window plus the per-view cap — not a
			// domain list that would have to name every IdP a page may meet.
			const popupChildren = new Set<BrowserWindow>();
			/** Who owns the opening tab NOW (a hand-over changes it). A tab already
			 * gone reads as `user`; the link route then makes nothing (no opener
			 * record), and a window dies with its destroyed opener. */
			const openerOwner = (): PopupOpenerOwner | null =>
				registry.get(tabId)?.owner ?? null;
			/** Whether the opening tab is ITSELF a link tab (a page-spawned tab). Read
			 * fresh beside `openerOwner` for the same hand-over reason: a link tab handed
			 * to a session is agent-owned, and the agent cap bounds it instead of the
			 * depth rule. `isLinkTabRecord` owns the derivation, and a restored tab has no
			 * `openedByTab` (`registry.ts` clears it on restore), so it opens as before. */
			const openerIsLinkTab = (): boolean =>
				isLinkTabRecord(registry.get(tabId));
			/**
			 * What only the open handler can see, carried to `did-create-window` for
			 * the same child. `postBody` is NOT in the latter's details on Electron
			 * 44.3.0 (measured: `"postBody" in details === false` for a form
			 * `target=_blank`), so reading it there routed every form POST to the tab
			 * route, which replays a POST body as a GET. Matched by url, oldest first;
			 * bounded so a handler whose child never materialised cannot grow it.
			 */
			const pendingOpens: Array<{
				url: string;
				hasPostBody: boolean;
				referrer: { url: string; policy: string } | null;
			}> = [];
			contents.setWindowOpenHandler((details) => {
				const decision = decidePopup(
					{ url: details.url, disposition: details.disposition },
					{
						mode: options.windowShow,
						live: popupChildren.size,
						openerOwner: openerOwner(),
						// Not consulted by `decidePopup` (the depth rule is route-scoped and runs
						// in `routePopup`), but supplied truthfully anyway: the policy is one
						// object, and a call site that passed `false` here would be the silent
						// re-opening of the hole. The child a link tab spawns is created and then
						// destroyed in the route's deny path, as `user_opener_cap` already is.
						openerIsLinkTab: openerIsLinkTab(),
					},
				);
				if (!decision.allow) {
					log(
						`[browser] refused a popup from a driven page: [URL omitted] (${decision.reason})`,
					);
					// A DENIED POPUP IS AN ANSWER TO AN ARMED CALL, not silence: a page that
					// downloads through `window.open` never reaches `will-download`, so
					// without this the call waits out its budget and claims nothing started.
					downloads.noteRefusedPopup(tabId, decision.reason);
					// And an answer to the click that asked for it: nothing on the page
					// changed, which reads to an agent as a click that missed.
					host.notePageOpenRefused(tabId);
					return { action: "deny" };
				}
				pendingOpens.push({
					url: details.url,
					hasPostBody: details.postBody != null,
					referrer: details.referrer ?? null,
				});
				if (pendingOpens.length > 8) pendingOpens.shift();
				// The "opened a popup" line is written by `did-create-window` below: the
				// opener is only readable once the child exists, and the line has to say
				// which way the popup went (a tab or a window).
				return {
					action: "allow",
					overrideBrowserWindowOptions: {
						width: 640,
						height: 720,
						minWidth: 480,
						minHeight: 560,
						center: true,
						frame: true,
						autoHideMenuBar: true,
						// Nothing shows itself: presentation happens only through
						// `presentPopupWindow` (window-raise.ts), under the launch plan's own
						// gate. Under `never` the window exists hidden and drivable over CDP.
						show: false,
						// Defence in depth beside the plan gate: a window that will never be
						// shown must also not be focusable — the same pairing `window-mode.ts`
						// applies to the main window in `headless`.
						focusable: decision.presentation !== "never",
						backgroundColor: "#FFFFFF",
						webPreferences: {
							/*
							 * EXPLICIT, and load-bearing (design 2.3): `partition` is NOT among the
							 * security-related prefs Electron merges from the parent, and a popup
							 * created in a different session is not RELATED to its opener —
							 * Chromium severs `window.opener`, which is the entire contract a
							 * popup-based sign-in needs. The `about:blank` case lands in this same
							 * session by prefs-copy instead of by this line.
							 */
							partition: BROWSER_PARTITION,
							sandbox: true,
							contextIsolation: true,
							nodeIntegration: false,
							webSecurity: true,
							allowRunningInsecureContent: false,
							spellcheck: false,
							navigateOnDragDrop: false,
							// Not security-inherited either: a hidden popup must render like a
							// shown one so a capture of it is evidence (design 2.5).
							backgroundThrottling: options.backgroundThrottling,
							// No `preload` — a popup has no bridge to anything, like the view.
						},
					},
				};
			});
			contents.on("did-create-window", (child, details) => {
				// THE DISCRIMINATOR (design 1.1): does the new page have an opener? A
				// plain `target=_blank` link, a `rel=noopener` one, an iframe link and
				// `window.open(url, n, "noopener")` arrive with `opener === null`; a
				// sign-in popup that needs `window.opener`/`postMessage` cannot. It is
				// read HERE and not in the open handler because the child does not exist
				// until now, and not from `disposition`, which is `foreground-tab` for a
				// link and a bare `window.open` alike (measured, Electron 44.3.0).
				const hasOpener = child.webContents.opener !== null;
				const pendingAt = pendingOpens.findIndex(
					(pending) => pending.url === details.url,
				);
				const pending =
					pendingAt >= 0 ? pendingOpens.splice(pendingAt, 1)[0] : undefined;
				// Checked before EVERY route (R1-2): a record that is gone must not fall
				// back to `user`, whose `focus` would raise the app for a closed tab.
				const record = registry.get(tabId);
				const routed = routePopup(
					{
						url: details.url,
						disposition: details.disposition,
						hasOpener,
						hasPostBody: pending?.hasPostBody ?? false,
						// Chromium starts the navigation inside the child before this event
						// for cmd/shift/middle clicks (measured 44.3.0): destroying it does
						// not cancel the request, so a tab would fetch the link twice.
						alreadyLoading: child.webContents.isLoading(),
						openerActive: registry.activeTab?.tabId === tabId,
						openedTabs: registry.openedTabCount(tabId),
					},
					{
						mode: options.windowShow,
						live: popupChildren.size,
						openerOwner: record ? record.owner : null,
						openerIsLinkTab: isLinkTabRecord(record),
					},
				);
				const seen = `[URL omitted] (disposition=${details.disposition}, opener=${hasOpener ? "yes" : "no"}`;
				if (routed.route === "tab" && record) {
					log(
						`[browser] tab ${tabId} opened a popup: ${seen}, route=tab, owner=${routed.owner})`,
					);
					openPopupAsTab(
						child,
						details,
						record,
						routed,
						pending?.referrer ?? details.referrer ?? null,
					);
					return;
				}
				if (routed.route === "window") {
					log(
						`[browser] tab ${tabId} opened a popup: ${seen}, route=window, presentation=${routed.presentation})`,
					);
					// Recorded BEFORE the window is wired: a popup that posts its form during
					// its first load must be attributable from its first byte, and the arm that
					// owns it is the tab that opened it.
					const childId = child.webContents.id;
					popupOpener.set(childId, contents.id);
					child.on("closed", () => popupOpener.delete(childId));
					wirePopup(child, popupChildren, routed.presentation, tabId);
					// A window the agent cannot list, read or drive (`held`): the probe is
					// the window's own liveness, so one the page closed again is not news.
					host.notePageOpened(tabId, "held", () => !child.isDestroyed());
					return;
				}
				// A refused route (the per-opener bound, an opener that died between the
				// handler and now): the child exists and nothing owns it.
				log(
					`[browser] refused a popup from a driven page: [URL omitted] (${routed.route === "deny" ? routed.reason : "opener_gone"})`,
				);
				// The same answer as the open handler's denial: the child existed and the
				// ROUTE refused it, so an armed call on this tab is told rather than left to
				// report that nothing started.
				downloads.noteRefusedPopup(
					tabId,
					routed.route === "deny" ? routed.reason : "opener_gone",
				);
				host.notePageOpenRefused(tabId);
				child.destroy();
			});

			// Navigation limits, shared with every popup this view opens: http(s) only,
			// compared on a PARSED url — design 11.6 is explicit that a `startsWith`
			// comparison is not a check.
			const onWillNavigate = (event: Event, rawUrl: string): void => {
				if (refusesNavigation(rawUrl)) {
					event.preventDefault();
					log(`[browser] refused a navigation to ${rawUrl}`);
				}
			};
			contents.on("will-navigate", onWillNavigate);
			contents.on("will-redirect", onWillNavigate);

			// THE PAGE CONTEXT MENU (LOH-13 slice A, gap 3). A driven page is a
			// native view above all renderer DOM, so this `context-menu` event
			// is the only place a right-click over the page exists. The item
			// RULE lives in `page-context-menu.ts` (pure, tested); this block
			// only turns it into a native menu for THIS view - back/forward
			// walk this contents' own history, not the active tab's, so a
			// menu can never steer a tab it was not opened on. Navigation and
			// editing only: no downloads, no devtools, no consent actions.
			contents.on("context-menu", (_event, params) => {
				const navigation = contents.navigationHistory;
				const items = buildPageContextMenuItems({
					linkUrl: params.linkURL ?? "",
					pageUrl: contents.getURL(),
					canGoBack: navigation ? navigation.canGoBack() : false,
					canGoForward: navigation ? navigation.canGoForward() : false,
					isEditable: params.isEditable,
					selectionText: params.selectionText ?? "",
					editFlags: params.editFlags,
				});
				const menu = Menu.buildFromTemplate(
					items.map((item) => {
						if (item.id === "separator") return { type: "separator" as const };
						return {
							label: item.label,
							enabled: item.enabled,
							click: () => {
								// The user's own Back/Forward may return to an internal page
								// (internal-pages.ts); a page's history.back() may not.
								if (item.id === "back" || item.id === "forward")
									armInternalNavigation(contents);
								if (item.id === "back") navigation?.goBack();
								else if (item.id === "forward") navigation?.goForward();
								else if (item.id === "reload") contents.reload();
								else if (item.id === "copy-link")
									clipboard.writeText(params.linkURL ?? "");
								else if (item.id === "copy-page")
									clipboard.writeText(displayUrlFor(contents));
								else if (item.id === "undo") contents.undo();
								else if (item.id === "redo") contents.redo();
								else if (item.id === "cut") contents.cut();
								else if (item.id === "copy") contents.copy();
								else if (item.id === "paste") contents.paste();
								else if (item.id === "select-all") contents.selectAll();
								else if (item.id === "open-link")
									void host
										.openLinkInNewTab(params.linkURL ?? "")
										.catch(() => {});
							},
						};
					}),
				);
				menu.popup({ window: options.window });
			});

			/*
			 * THE NAVIGATION CHORDS (issue #675), answered for the PANE's own history
			 * while THIS view's webContents has focus. The window-level half — the
			 * app's router — is renderer-owned (`@shared/navigation-gesture`), because
			 * a run-details reader and canvas editors may already claim Cmd/Ctrl+[;
			 * this hook fires before the driven page sees the key at all, so the pane
			 * is the page's single owner, the way a browser answers the chord with
			 * its own history (the same movement as its toolbar's back/forward,
			 * `host.historyActive`).
			 *
			 * MOUSE side-buttons are deliberately NOT wired here: Electron's only mouse
			 * input event carries left/middle/right (`MouseInputEvent`), so a
			 * side-button press over a driven page has no event to answer; where
			 * Chromium itself claims those buttons it walks this webContents' stack,
			 * and otherwise the driven page receives them as DOM events we do not own
			 * by design (no preload). The app's own windows answer them in the
			 * renderer.
			 */
			contents.on("before-input-event", (event, input) => {
				// The arbiter's key feed: THAT a key went down, never which one - the
				// person may be typing a password. An agent's own `press` arrives here
				// too and is fenced by the CDP key counter.
				if (input.type === "keyDown") {
					host.presenceController.arbiter.keyDown(
						tabId,
						cdp.isDispatchingKey(contents.id),
					);
				}
				const record = registry.get(tabId);
				const owns =
					record === registry.activeTab &&
					record?.presented === true &&
					host.browserPresentation()?.tabId === tabId &&
					browserWindowForeground(options.window);
				// Fence BOTH page chords and direct human key engagement against ALL
				// in-flight CDP input so agent `Input.dispatchKeyEvent` (e.g.
				// Control+Tab, Meta+2, or plain keys) can never fire chrome chords or
				// forge `trusted: true` tab/page engagement.
				const dispatchingInput = cdp.isDispatchingInput(contents.id);
				const handled =
					dismissNativePasskeyNoticeOnEscape({
						event,
						input,
						ownsFocusedPage:
							owns &&
							host.focusedPageTabId === tabId &&
							!options.window.isDestroyed() &&
							options.window.isFocused(),
						agentKey: cdp.isDispatchingKey(contents.id),
						providerFocused: providerFrameFocused(contents),
						dismiss: () =>
							approvalsOverlay?.dismissVisibleNotice(tabId) ?? false,
					}) ||
					(!dispatchingInput && chords.input(event, input, "page", owns));
				contents.setIgnoreMenuShortcuts(handled);
				if (
					owns &&
					input.type === "keyDown" &&
					!dispatchingInput &&
					!handled &&
					!event.defaultPrevented
				) {
					engagement.pageKeyPressed(tabId, {
						synthetic: false,
						windowFocused:
							!options.window.isDestroyed() && options.window.isFocused(),
						active: registry.activeTab?.tabId === tabId,
						presented: registry.get(tabId)?.presented === true,
					});
				}
				if (
					owns &&
					!handled &&
					!event.defaultPrevented &&
					!dispatchingInput &&
					!options.window.isDestroyed() &&
					options.window.isFocused() &&
					isHumanClipboardActivationKey(input)
				) {
					humanClipboardActivations.record(contents.id);
				}
			});

			// THE CHROME'S OWN FEEDBACK, and the reason it is wired per view rather than
			// read on demand: the URL bar shows the tab's LIVE url, "updated from
			// navigation events, never from what was requested" (design 6.1). Without
			// these listeners the strip and the bar would only move when an ACTION ran —
			// so a redirect, a client-side route change, a load that never finishes and a
			// page that sets its own title would all leave the chrome showing the state
			// from the last click. Measured: the loading frame in
			// `scripts/browser-chrome-proof.mjs` showed a Reload control while main's own
			// `loading` read true, and the field was empty through a whole slow load.
			//
			// Deliberately NOT `notifyChanged`, which also publishes the state file and
			// re-captures the session: a load emits start/stop pairs and a page emits
			// title changes as it runs scripts, and none of those change what is durable.
			// One event, so the renderer re-reads the projection it already owns.
			const notifyChrome = (): void => {
				options.window.webContents.send("browser-state-changed");
			};
			contents.on("did-start-loading", () => {
				if (contents.isLoadingMainFrame()) host.browserNavigationStarted(tabId);
				// A navigation is under way, so the last refusal is stale — otherwise the
				// failure panel would outlive the retry the user just pressed.
				host.clearLoadFailure(tabId);
				notifyChrome();
			});
			contents.on("did-stop-loading", notifyChrome);
			contents.on("page-title-updated", (_event, title) => {
				// The title belongs to the document that just announced it, so the URL
				// is read from the view at this moment rather than remembered from the
				// last navigation: a title event that races a commit must not attach a
				// page's title to the URL it just left.
				host.recordHistoryTitle(contents.getURL(), title);
				notifyChrome();
			});
			// A crashed page keeps its webContents (unlike a closed tab), so the
			// `destroyed` handler below never runs for it. The S1 overlay is bound to
			// this tab's rectangle and must go with the renderer it was covering.
			contents.on("render-process-gone", () => {
				host.invalidateBrowserHandoff(tabId);
				addressOverlay?.onPageGone(tabId);
				if (host.tabFavicons.onGone(tabId) && !options.window.isDestroyed())
					notifyChrome();
			});
			contents.on(
				"did-fail-load",
				(_event, code, description, url, isMainFrame) => {
					// Sub-frame failures are ordinary (an ad iframe), and this run's own error
					// frame is a main-frame refusal, which is the one that changes the state the
					// chrome shows.
					if (!isMainFrame) return;
					// A failed load ends the pending destination `openUserUrl` recorded: the
					// load will not commit, so a lingering note would keep the start page
					// suppressed over the failure panel. Unconditional for main-frame
					// failures (not only reportable ones): an aborted navigation ends the
					// attempt just as an ERR_CONNECTION_REFUSED does.
					host.clearPendingUrl(tabId);
					// The remote document CANNOT report this: a refused main-frame load leaves
					// Chromium's own blank surface in the view, so the reason travels in the
					// projection and the chrome paints it (design round 1, D1).
					if (isReportableLoadFailure(code)) {
						host.recordLoadFailure(tabId, {
							code,
							description,
							url,
						});
					}
					notifyChrome();
				},
			);

			// A driven page must never be able to embed one.
			contents.on("will-attach-webview", (event) => {
				event.preventDefault();
				log("[browser] refused a webview attachment inside a driven page");
			});

			// Any top-level navigation bumps the tab's epoch, so refs taken before it
			// are refused rather than pushed against a document that no longer exists
			// (design 6.4). One place, so agent navigations, the user's own and
			// page-initiated ones are all covered.
			contents.on("did-navigate", (_event, url) => {
				host.invalidateBrowserHandoff(tabId);
				registry.bumpEpoch(tabId);
				// A notice describes the document that asked; a new document is not it.
				passkeyNotices.clearNotice(tabId);
				// Same for a camera/microphone prompt: the asking document is gone, so
				// its held request is answered `false` rather than granted to the next.
				mediaPermissions.clearTab(tabId);
				// The tab is on a document now, so whatever the last navigation was refused
				// for no longer describes what is on screen.
				host.clearLoadFailure(tabId);
				// The load this URL was pending for has committed; the projection's `url`
				// (this very document) is the truth from here.
				host.clearPendingUrl(tabId);
				host.noteTabNavigated(tabId);
				host.tabFavicons.onNavigate(tabId, url);
				webauthn.cancelForTab(tabId);
				nativePasskeyNotice.clearTab(tabId);
				// Every frame of the old document is gone, including a provider frame
				// admitted without a handle; nothing else ends such a request (review
				// R10/Q5: no production caller reached `committed` before).
				authRequests.committed(contents.id);
				// Commit-time UA reconciliation (see the Google-UA note beside the
				// did-start-navigation handler): a Google document takes the Electron
				// UA now; a non-Google document that committed with that override still
				// armed has its reset DEFERRED to did-stop-loading, because clearing the
				// override here would make Chromium reload the just-committed URL.
				{
					const uaPlan = googleAuthCommitUserAgentPlan(
						url,
						contents.getUserAgent(),
					);
					if (uaPlan === "apply") {
						pendingGoogleUaReset = false;
						applyGoogleAuthUserAgent(contents, url);
					} else if (uaPlan === "defer-reset") {
						pendingGoogleUaReset = true;
					}
				}
				// Clear any human clipboard activation, agent click arm, or lingering
				// post-click file-chooser intercept on navigation so the new document
				// never inherits the prior document's gesture.
				humanClipboardActivations.clear(contents.id);
				clearHostClipboardArm(contents.id);
				cdp.clearFileChooserIntercept(contents.id);
				// Chromium resets renderer focus emulation on cross-document commit;
				// re-assert before SPA timers/transitions can run on an unpresented tab.
				cdp.refreshUnpresentedFocusEmulation(
					contents as unknown as Parameters<
						CdpPool["refreshUnpresentedFocusEmulation"]
					>[0],
				);
				// Returning to an approved site must not expose logs buffered while
				// an autonomous unapproved document occupied this same WebContents.
				// Only agent-owned tabs retain a log capture ring across navigations.
				stopLogCapture(contents.id);
				if (registry.get(tabId)?.owner === "agent") {
					startLogCapture(contents.id);
				}
				log(`[browser] tab ${tabId} navigation committed`);
				// The suggestion history records every committed top-level navigation;
				// the store drops anything that is not HTTP(S), so `about:blank` and a
				// refused scheme never enter it. This is a user-visible memory, not
				// agent telemetry: it is the same URL the chrome already shows.
				host.recordHistoryVisit(url);
				// A real navigation is durable state (the session file records the URL), so
				// this is the full path rather than the light notification above.
				notifyChanged();
			});
			contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
				if (!isMainFrame) return;
				registry.bumpEpoch(tabId, false);
				log(`[browser] tab ${tabId} same-document navigation committed`);
				// A same-document route change is still a destination the user reached
				// (a dashboard's `/settings` tab), and it is what they will retype.
				host.recordHistoryVisit(url);
				notifyChanged();
			});

			// A webContents that dies on its own (a renderer crash, a close from
			// elsewhere) must not leave a tab record pointing at nothing: the handle has
			// to fail closed, which means the record has to go. The document receipt the
			// record's token was granted goes with it — this is the third path that ends a
			// token (the ownership close and the chrome's close button are the others),
			// and a receipt outliving its token is unbounded growth in a long-lived app
			// (review round 1, N1). Read both BEFORE `forget`, which is what clears them.
			contents.on("destroyed", () => {
				const record = registry.get(tabId);
				if (record) {
					const token = surfaceToken(record);
					if (token) approvals.forgetDocument(token);
					registry.forget(tabId);
				}
				humanClipboardActivations.clear(contents.id);
				clearHostClipboardArm(contents.id);
				passkeyFrameState.clear();
				passkeyNotices.forget(tabId);
				mediaPermissions.forget(tabId);
				host.tabFavicons.forget(tabId);
				// A focus fact must not outlive the view whose focus it recorded.
				host.setPageFocused(tabId, false);
				// A failure recorded against a tab whose view died describes nothing.
				host.clearLoadFailure(tabId);
				// Nor does a destination a dead view will never commit.
				host.clearPendingUrl(tabId);
				// The same release the registry's own close performs. A view that is
				// already destroyed makes the detach's own `try` a no-op and the child-view
				// removal a no-op too, so this is safe to run on a death we did not ask for.
				releaseTab(tabId, contents.id);
			});
			const faviconDeps = {
				fetchBytes: fetchFaviconBytes,
				decodeBuffer: faviconDecoder.decodeBuffer,
				decodeBitmap: faviconDecoder.decodeBitmap,
				isLive: () => !contents.isDestroyed() && Boolean(registry.get(tabId)),
				currentUrl: () => (contents.isDestroyed() ? "" : contents.getURL()),
				onChange: () => {
					if (!options.window.isDestroyed()) notifyChrome();
				},
			};
			contents.on("did-finish-load", () => {
				if (contents.isDestroyed() || !registry.get(tabId)) return;
				void host.tabFavicons.ensureOriginFallback(
					tabId,
					contents.getURL(),
					faviconDeps,
				);
			});
			contents.on("page-favicon-updated", (_event, favicons) => {
				if (contents.isDestroyed() || !registry.get(tabId)) return;
				void host.tabFavicons.handleUrls(
					tabId,
					favicons,
					contents.getURL(),
					faviconDeps,
				);
			});
		}

		/**
		 * Everything a popup child gets, attached synchronously in
		 * `did-create-window` — during creation, before the child's first response or
		 * script runs, so every later navigation and redirect is covered. The initial
		 * URL was vetted by the open handler one event earlier, which is why
		 * `will-navigate`'s documented blind spot (it is for renderer-initiated
		 * navigations; the browser-side initial load is not covered) is acceptable
		 * here: the first hop IS the vetted one, and every hop after it walks through
		 * these listeners.
		 *
		 * NO grandchildren: a child opens with its own deny-all handler, because no
		 * known auth flow nests popups and unbounded nesting is what the per-view cap
		 * would otherwise have to chase.
		 *
		 * NO registry OR STATE FILE: an OPENER-BEARING popup is not a tab and must not
		 * become one — the proof asserts the tab count does not move. It appears nowhere
		 * in `session.json` either; closing the app ends it. (An opener-LESS popup — an
		 * ordinary link — never reaches this function: `did-create-window` routes it
		 * to `openPopupAsTab`, because nothing about it needs a window and a window
		 * `tabs` never lists was the operator-visible bug, design 1.1.)
		 *
		 * THE `tabId` IS THE OPENER'S, AND IT IS NOT A REGISTRY ENTRY (agent review round
		 * 1, R1-1). It names the armed `download` call a denied grandchild popup belongs
		 * to, so the model is told which refusal stopped its download instead of
		 * waiting out the budget to be told nothing started — the same sentence the two
		 * other denial points already send.
		 *
		 * The child closes when its opener does (Electron's documented default —
		 * `outlivesOpener` is deliberately absent), which is what covers the tab-close
		 * path: `releaseView` destroys the view's webContents, and the popup goes with
		 * it.
		 */
		function wirePopup(
			child: BrowserWindow,
			popupChildren: Set<BrowserWindow>,
			presentation: WindowShow,
			tabId: number,
		): void {
			popupChildren.add(child);
			livePopupWindows.add(child);
			const childContents = child.webContents;
			extensionsBinding.adapter.addTab(childContents, child);
			child.on("closed", () => {
				popupChildren.delete(child);
				livePopupWindows.delete(child);
				if (!childContents.isDestroyed())
					extensionsBinding.adapter.removeTab(childContents);
			});
			/**
			 * Whether this popup has been presented, for the count a refusal raised
			 * INSIDE it goes on (`opened_tabs.refused`).
			 *
			 * Such a refusal is counted against the tab the agent drives: the popup
			 * is not one it can see, and that tab's results are the only ones the
			 * refusal can reach. UNLESS THE POPUP IS ON SCREEN (agent review round 1,
			 * F2). Whose doing a refusal was is read from the OPENER tab's presses,
			 * and a press inside a popup window never reaches that arbiter (only tab
			 * views feed it). An agent cannot act in a popup at all, so once one has
			 * been presented - the person opened it from its sidebar row, and is the
			 * only one who can press in it - what its page is refused is theirs, and
			 * "1 popup was refused" on the agent's next result would describe
			 * something the agent did not do and cannot see. A popup still hidden
			 * (held, or any popup in a headless app) has nobody in it: that refusal
			 * is the page's own doing after the agent's action, and is counted.
			 *
			 * The armed `download` call is told either way (`noteRefusedPopup`):
			 * that answer is about a download that did not start, not about whose
			 * press it was.
			 */
			const popupOnScreen = (): boolean =>
				!child.isDestroyed() && child.isVisible();
			childContents.setWindowOpenHandler(() => {
				log("[browser] refused a popup from a popup: [URL omitted]");
				// A GRANDCHILD POPUP IS A DENIAL LIKE THE OTHER TWO (agent review round 1,
				// R1-1): a page that downloads through a popup opened from inside its popup
				// never reaches `will-download`, so without this it got the exact silence
				// the operator reported. The token is this host's own label, and the url
				// stays out of the sentence for the reason `noteRefusedPopup` states.
				downloads.noteRefusedPopup(tabId, "popup_from_popup");
				if (!popupOnScreen()) host.notePageOpenRefused(tabId);
				return { action: "deny" };
			});
			const onWillNavigate = (event: Event, rawUrl: string): void => {
				if (refusesNavigation(rawUrl)) {
					event.preventDefault();
					log(`[browser] refused a popup navigation to ${rawUrl}`);
				}
			};
			childContents.on("will-navigate", onWillNavigate);
			childContents.on("will-redirect", onWillNavigate);
			// A driven page must never be able to embed one — the same rule the view
			// enforces above, for the same reason.
			childContents.on("will-attach-webview", (event) => {
				event.preventDefault();
				log("[browser] refused a webview attachment inside a popup");
			});
			/*
			 * THE NAVIGATION CHORDS, answered for the POPUP's own history (issue
			 * #675's round-1 review, M2). A popup is where an auth flow actually runs —
			 * several hops deep — so back/forward there is the same gesture the driven
			 * view answers with ITS history; the reading is the popup's OWN
			 * `navigationHistory` rather than `host.historyActive`, which speaks for
			 * the active TAB and would walk a different surface than the one in front
			 * of the user.
			 *
			 * MOUSE side-buttons stay absent for the reason the view's hook states:
			 * Electron's only mouse input event carries left/middle/right, so there is
			 * no event to answer.
			 */
			childContents.on("before-input-event", (event, input) => {
				const direction = paneNavigationDirection(input);
				if (!direction) return;
				event.preventDefault();
				const navigation = childContents.navigationHistory;
				if (direction === "back") navigation.goBack();
				else navigation.goForward();
			});
			// The post-creation call covers the `about:blank` children whose
			// `WebPreferences` are copied from the opener rather than taken from our
			// options: a hidden popup must still render like a shown one, so a capture
			// of it is a full-fidelity frame (`webContents.setBackgroundThrottling` is
			// the documented way to say so after creation).
			if (!options.backgroundThrottling) {
				childContents.setBackgroundThrottling(false);
			}
			/*
			 * AN AGENT'S POPUP IS HELD, NOT SHOWN (operator report 2026-11-15, "the
			 * browser is stealing the view"). `inactive` kept the focus but still put a
			 * window in front of whatever the operator was doing; now the window exists
			 * and runs hidden, the sidebar lists it, and it is presented only when the
			 * user clicks that row (`userAttention.open`). Ownership is read NOW, not
			 * from the open handler's decision, so a tab handed over in between is
			 * judged by who drives it at creation. A user's own popup — the one they
			 * just clicked for — keeps its presentation.
			 */
			if (holdsPopup(registry.get(tabId)?.owner ?? null, presentation)) {
				heldPopups.hold(tabId, child);
				child.on("closed", () => {
					if (heldPopups.release(child)) notifyChanged();
				});
				log(`[browser] tab ${tabId} popup held until the user opens it`);
				notifyChanged();
				return;
			}
			presentPopupWindow(child, presentation, {
				trigger: "popup-open",
				report: options.reportRaise,
			});
		}

		/**
		 * An ordinary link becomes a TAB, never an OS window (design 1.1).
		 *
		 * The child `did-create-window` handed over was a real window; it is destroyed
		 * unseen (`show: false`, so it never painted) and the URL is loaded in a
		 * registry tab instead, owned like the opener: an agent's tab yields an agent
		 * tab in the same session (never activated, so the operator's tab does not
		 * move — design 11.4), a user's tab yields a user tab that comes to the front
		 * only when the browser would (the opener was the active tab and the request
		 * was not a background tab). `openedBy` lets the opening session adopt it with
		 * `open tab=`; without it `tabs` would list a tab the session cannot use.
		 *
		 * GET only: a form POST `target=_blank` keeps the window path, because
		 * replaying a body into a fresh view was measured flaky (design 1.1, D4).
		 */
		function openPopupAsTab(
			child: BrowserWindow,
			details: DidCreateWindowDetails,
			opener: TabRecord,
			routed: { owner: PopupOpenerOwner; activate: boolean },
			referrer: { url: string; policy: string } | null,
		): void {
			child.destroy();
			let created: TabRecord;
			try {
				created = registry.create({
					owner: routed.owner,
					sessionId: opener.sessionId,
					openedBy: routed.owner === "agent" ? opener.sessionId : null,
					openedByTab: opener.tabId,
					activate: routed.activate,
				});
			} catch (error) {
				// `tab_limit`: the agent-tab cap is shared with every other way a tab is
				// made, and a page cannot be allowed to exhaust it silently.
				log(
					`[browser] refused a popup tab from tab ${opener.tabId}: [URL omitted] (${error instanceof BrowserHostError ? error.code : "create_failed"})`,
				);
				// Until now this refusal reached the log and nobody else: the link's
				// window was already destroyed, so the click simply did nothing.
				host.notePageOpenRefused(opener.tabId);
				return;
			}
			if (routed.owner === "agent") {
				throttleKeeper.touch(
					created.view.webContents as unknown as Electron.WebContents,
				);
			}
			// A real tab the opening session's `tabs` lists (`opened`). The probe is
			// the registry's record identity: a link that turns out to be a download
			// has its blank tab destroyed below, and that must stop being counted.
			host.notePageOpened(
				opener.tabId,
				"opened",
				() => registry.get(created.tabId) === created,
			);
			const contents = created.view.webContents;
			// `createUserTab`'s order: load, then attach, then tell the chrome. The
			// referrer is the opener's, as a browser sends it (R1-3).
			void contents
				.loadURL(details.url, referrer ? { httpReferrer: referrer } : undefined)
				.then(
					() => true,
					() => {
						// Error text is not logged: it can carry the page URL (payload/URL
						// log removal). A link that is a DOWNLOAD (or a navigation the page cancelled) fails
						// the load with ERR_ABORTED or, when the host's download policy
						// refuses the file, ERR_FAILED (-2, measured) — and commits nothing:
						// the view stays blank. There is no page to show or read, and an agent
						// tab would stay attached and counted against the cap (R1-5). A real
						// failure (DNS, refused, TLS) commits its error page and keeps the tab,
						// because that page is the answer a user or an agent should read.
						// Not while something else is loading: a superseded load also rejects
						// with a blank URL (M-1), and that tab is in use.
						const destroyed = contents.isDestroyed();
						if (
							linkLoadLeftNoPage({
								destroyed,
								url: destroyed ? "" : contents.getURL(),
								loading: destroyed ? false : contents.isLoading(),
							})
						) {
							log(
								`[browser] popup tab ${created.tabId} closed: [URL omitted] produced no page (load_failed)`,
							);
							return false;
						}
						log(
							`[browser] popup tab ${created.tabId} did not finish loading (load_failed)`,
						);
						return true;
					},
				)
				.then(async (keep) => {
					// The opener (and with it this tab) may have closed during the load.
					if (!registry.get(created.tabId) || contents.isDestroyed()) return;
					if (!keep) {
						registry.destroy(created.tabId);
						return;
					}
					if (registry.get(created.tabId)?.owner === "agent") {
						await cdp.attach(contents).catch(() => {});
					}
				})
				.finally(() => notifyChanged());
		}
	} catch (error) {
		published = false;
		for (const key of Object.keys(bindings))
			delete bindings[key as keyof RegisterBrowserIpcOptions];
		await rollback.run(log);
		throw error;
	}
}

/**
 * Release a view's resources.
 *
 * `close()` on the webContents is required on EVERY path: with
 * `WebContentsView`, Electron documents that the webContents is NOT destroyed
 * for you and that the consequence is a leak, so a tab close that only removed
 * the child view would leak a whole renderer process (design 11.1, probe P10).
 */
function releaseView(
	window: BrowserWindow,
	view: WebContentsView | undefined,
): void {
	if (!view) return;
	try {
		if (!view.webContents.isDestroyed()) view.webContents.close();
	} catch {
		// Already gone.
	}
	try {
		window.contentView.removeChildView(view);
	} catch {
		// The window itself may be closing; nothing to detach from.
	}
}

/** The app version the state file publishes, read here so `src/main/index.ts`
 * stays the only module that decides when the host starts. */
export function browserHostAppVersion(): string {
	return app.getVersion();
}

/**
 * The OS (TCC) half of a camera/microphone grant. macOS gates this app's
 * devices separately from any in-app answer; `askForMediaAccess` exists only
 * there. Elsewhere there is no app-level prompt to show, so the adapter answers
 * "granted" and Chromium's own device access is the only gate.
 */
function systemMediaAccess(): SystemMediaAccess {
	if (process.platform !== "darwin") {
		return { status: () => "granted", ask: async () => true };
	}
	const device = (kind: "audio" | "video") =>
		kind === "audio" ? "microphone" : "camera";
	return {
		status: (kind) => systemPreferences.getMediaAccessStatus(device(kind)),
		ask: (kind) => systemPreferences.askForMediaAccess(device(kind)),
	};
}
