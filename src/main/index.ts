import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { existsSync, realpathSync, statSync } from "node:fs";
import { access, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { electronApp, is } from "@electron-toolkit/utils";
import {
	BrowserWindow,
	type BrowserWindowConstructorOptions,
	Menu,
	type NativeImage,
	WebContentsView,
	app,
	clipboard,
	dialog,
	globalShortcut,
	ipcMain,
	nativeImage,
	nativeTheme,
	protocol,
	session,
	shell,
	systemPreferences,
	utilityProcess,
	webContents,
} from "electron";
import icon from "../../resources/icon.png?asset";
import { t } from "../i18n/index";
import { LANGUAGE_SETTING_KEY, subscribeLocale } from "../i18n/locale";
import {
	APP_ATTENTION_QUEUED_ASKS_CHANNEL,
	APP_ATTENTION_QUEUED_ASKS_RESYNC_CHANNEL,
	acceptQueuedAskReport,
} from "../shared/app-attention-queued-asks";
import type {
	AttachmentUploadResult,
	AttachmentUploadSource,
} from "../shared/attachment-upload";
import { BACKEND_RESTART_CHANNEL } from "../shared/backend-startup";
import {
	BACKEND_RECONNECT_CHANNEL,
	BACKEND_STATUS_CHANNEL,
	BACKEND_STATUS_EVENT,
} from "../shared/backend-status";
import {
	COMPUTER_IPC_CHANNELS,
	COMPUTER_PRODUCT_NAME,
} from "../shared/computer-use";
import {
	type DirectoryListing,
	EXTERNAL_OPEN_REFUSED_CHANNEL,
	type ExternalOpenOutcome,
	type FileActionOutcome,
	MAX_FILE_READ_BYTES,
	type ProbedFile,
	type ReadFileBytesResponse,
	desktopRequestSchema,
} from "../shared/desktop-contract";
import type {
	DesktopFeedState,
	DesktopResponse,
} from "../shared/desktop-contract";
import type { DesktopFeedFrame } from "../shared/desktop-session-contract";
import { isHeifPath } from "../shared/heif-preview";
import {
	MINI_VIEW_DIALOG,
	MINI_VIEW_REGISTRATION,
	MINI_VIEW_REGISTRATION_GET,
	type MiniViewDialogPayload,
} from "../shared/mini-view";
import {
	OPEN_CATALOGUE_FLAG,
	OPEN_SESSION_FLAG,
	readLaunchTarget,
} from "../shared/open-session";
import {
	type WindowChromeMode,
	windowChromeArgumentFor,
} from "../shared/window-chrome";
import {
	glassGateLine,
	groundWithGlass,
	windowGlassArgument,
} from "../shared/window-glass";
import { VOICE_PAGE_CHANNELS } from "../voice-page/channels";
import { AppAttentionService } from "./app-attention-service";
import { ATTEST_DEBUG_SWITCHES, dialAttest } from "./app-attest";
import { createAppIconBadge } from "./app-icon-badge";
import { appIconBadgeBitmap } from "./app-icon-badge-bitmap";
import { applicationMenuLabels } from "./application-menu-labels";
import {
	ASK_ATTEST_PROBE_WORLD_ID,
	ASK_ENGAGE_BEAT_MS,
	AskAnswerProver,
	type AskAttestHost,
	AskListenerWarmer,
	OpenAskTracker,
	RecentUserInput,
	askAttestSocketPath,
} from "./ask-attest";
import { uploadAttachment } from "./attachment-upload";
import {
	BackendInstaller,
	BackendServiceManager,
	INTERPRETER_RESOLUTION_WORST_MS,
	LAUNCHER_PROBE_WORST_MS,
	LocalOperatorStartupMode,
	OWNED_STOP_WORST_MS,
	READINESS_POLL_INTERVAL_MS,
} from "./backend";
import { resolveBackendAttachForThisProcess } from "./backend/attach-backend";
import { READINESS_WALL_WORST_MS } from "./backend/backend-service";
import { backendConfig, launchEnv } from "./backend/config";
import { OWNED_RECORD_WINDOW_MS, PROBE_TIMEOUT_MS } from "./backend/discovery";
import { sessionHasRuntime } from "./backend/fleet-drain";
import { LogFileType, logger } from "./backend/logger";
import { engageSessionThroughStream } from "./backend/session-engage";
import {
	browserHostEnabled,
	browserHostStopPending,
	routeBrowserMenu,
	routeBrowserZoomInput,
	startBrowserHost,
	stopBrowserHost,
} from "./browser";
import { disposeAllRecordingEncoders } from "./browser/actions/recording-encoder-host";
import {
	ADDRESS_OVERLAY_VISIBLE_MAX_MS,
	addressListDocumentUrlFor,
	addressOverlayDocumentUrlFor,
	documentUrlFor,
	resolveAddressOverlayGate,
} from "./browser/address-overlay";
import { runBrowserMenuAction } from "./browser/browser-chord";
import {
	CONSENT_ATTENTION_CHANNEL,
	type ConsentAttentionPayload,
} from "./browser/consent-click";
import { redactNavigationWarning } from "./browser/errors";
import { browserUserAgent } from "./browser/profile";
import { createSessionCookieQuitHold } from "./browser/session-cookie-quit-hold";
import { applyRendererPrioritySwitches } from "./chromium-switches";
import {
	ComputerHostManager,
	registerComputerHostIPC,
	resolveComputerHostAutoStart,
} from "./computer-host";
import { consoleCaptureUrlFor } from "./console/capture-url";
import {
	dropHeadlessOpenReceipt,
	guardForegroundReceipts,
	isAdmittedSender,
	registerDesktopIPC,
	registerQwenVoiceIPC,
} from "./desktop-ipc";
import { DesktopNotifier } from "./desktop-notifier";
import {
	DEV_DRIVER_SCRIPT_RESULT,
	DEV_DRIVER_SCRIPT_STEP,
	describeDevDriverArming,
	describeDevDriverScript,
	devDriverArgument,
	devDriverQuietUpdatesReason,
	devDriverSceneArgument,
	devDriverScriptArgument,
	headlessExerciserAllowed,
	resolveDevDriverArming,
	resolveDevDriverScript,
	resolveDevDriverStartupScene,
} from "./dev-driver";
import { readAttachArguments } from "./dev-driver-attach";
import { registerDevDriverIPC } from "./dev-driver-ipc";
import {
	DEV_DRIVER_SCRIPT_CAP_MS,
	parseDevDriverScript,
	runDevDriverScript,
} from "./dev-driver-script";
import { devRendererUrl } from "./dev-renderer-url";
import { shouldToggleDevTools } from "./dev-shortcuts";
import {
	listDirectory,
	probeFiles,
	resolveUserPath as resolveUserPathWith,
} from "./directory-listing";
import {
	FAVICON_SCHEME_ENTRY,
	installFaviconProtocol,
} from "./favicon-protocol";
import { GateAnnounceStore } from "./gate-announce-store";
import {
	readHeifPreview,
	stopHeifPreviews,
	stopHeifPreviewsNow,
} from "./heif-preview";
import { type MiniViewRegistrar, createRegistrar } from "./hotkey-registration";
import { runLaunchProbeIfRequested } from "./launch-probe";
import { isProcessAlive, startLauncherWatch } from "./launcher-watch";
import type { LauncherWatch } from "./launcher-watch";
import { LinkPreviewArtifactCache } from "./link-preview/artifact-cache";
import { createLinkPreviewService } from "./link-preview/service";
import {
	type QuickSendWatcher,
	quickSendConfigDir,
	readQuickSendValue,
	watchLocalConfig,
	watchQuickSend,
} from "./local-config";
import { createMainLocale } from "./main-locale";
import {
	MESH_PAIRING_DEBUG_SWITCHES,
	MESH_PAIRING_PROBE_WORLD_ID,
	MeshPairingConfirmations,
	type PairingAnswerHost,
	answerMeshPairing,
	confirmMeshPairing,
	meshPairingEligibility,
	refusalEnv,
} from "./mesh-pairing-attest";
import { type MessageAttestHost, proveOperatorMessage } from "./message-attest";
import { type MiniView, createMiniView, miniViewUrlFor } from "./mini-view";
import { installTypeOfServiceGuard } from "./net-tos-guard";
import {
	NOTIFICATION_SOUND_PLAY_CHANNEL,
	configureNotificationSound,
} from "./notification-sound";
import {
	NOTIFICATION_TEST_CHANNEL,
	sendTestNotification,
} from "./notification-test";
import { paletteDoorChannel } from "./palette-door";
import { pdfViewerStatus } from "./pdf-viewer-status";
import {
	rememberPickedDirectory,
	withRememberedDirectory,
} from "./picker-directory";
import {
	hasInBundlePythonRuntime,
	pruneStalePythonBytecodeCache,
} from "./python-bytecode-cache";
import {
	createQuitExitDeadline,
	quitExitDeadlineMs,
} from "./quit-exit-deadline";
import { createQuitState } from "./quit-state";
import { RecordingShortcutCoordinator } from "./recording-shortcut";
import { createRelaunchPending } from "./relaunch-pending";
import { createRendererConsoleForwarder } from "./renderer-console-log";
import { SessionNotificationAvatars } from "./session-notification-avatars";
import {
	SHELL_PATH_ANSWER_GRACE_MS,
	SHELL_PATH_TIMEOUT_MS,
	createUserShellPath,
} from "./shell-path";
import {
	getSiteFaviconProtocolStore,
	getSiteFaviconResolver,
} from "./site-favicons-electron";
import { SupplementFrameMounts } from "./supplement-mounts";
import {
	SUPPLEMENT_SCHEME_ENTRY,
	installSupplementProtocol,
} from "./supplement-protocol";
import { TeamBridgeImageCache } from "./team-bridge-image-cache";
import { TeamBridgeNotificationImages } from "./team-bridge-notification-images";
import { TeamBridgeNotifier } from "./team-bridge-notifier";
import { TeamBridgeNotifyStore } from "./team-bridge-notify-store";
import {
	TELEMETRY_CONSENT_CHANGED_CHANNEL,
	TELEMETRY_CONSENT_FILE,
	TELEMETRY_CONSENT_GET_CHANNEL,
	TELEMETRY_CONSENT_SET_CHANNEL,
	type TelemetryConsentRecord,
	type TelemetryConsentState,
	readTelemetryConsent,
	resolveEffectiveTelemetry,
	writeTelemetryConsent,
} from "./telemetry-consent";
import {
	appVersionArguments,
	describeTelemetryLaunch,
	resolveTelemetryLaunch,
	telemetryArgument,
} from "./telemetry-launch";
import { titlebarOptions } from "./titlebar-options";
import { UpdateService, holdLaunchForLiveInstall } from "./update-service";
import { ViewerEndpoint } from "./viewer-endpoint";
import { ViewerRecordPublisher } from "./viewer-record";
import { type ByokPagePort, ByokVoice } from "./voice/byok-voice";
import {
	BYOK_VOICE_PARTITION,
	type ByokPageView,
	ByokVoicePage,
} from "./voice/byok-voice-page";
import { QwenGatewayHost, launcherPathFor } from "./voice/qwen-gateway";
import {
	DEFAULT_QWEN_RIG_DIR,
	QwenSpeechProcess,
	qwenMemoryBudget,
	resolveQwenPorts,
	s2sLauncherPathFor,
} from "./voice/qwen-rig";
import { QwenVoice } from "./voice/qwen-voice";
import {
	QWEN_VOICE_PARTITION,
	QwenVoicePage,
	type VoicePageSession,
	type VoicePageView,
	noQwenVoicePage,
	voicePageAllowed,
} from "./voice/qwen-voice-page";
import {
	readQwenVoiceEnabled,
	writeQwenVoiceEnabled,
} from "./voice/qwen-voice-setting";
import { resolveLaunchWindowChrome } from "./window-chrome";
import {
	type ResolvedLaunchGlass,
	resolveLaunchWindowGlass,
} from "./window-glass";
import { openVettedExternal, popupVerdict } from "./window-guards";
import {
	guardDownloads,
	guardNavigation,
	guardPermissions,
	guardPreviewResponses,
	guardWindowOpen,
} from "./window-guards-electron";
import {
	LAUNCHER_EXIT_DEADLINE_MS,
	LAUNCHER_POLL_INTERVAL_MS,
	WINDOW_MIN_HEIGHT,
	WINDOW_MIN_WIDTH,
	type WindowShow,
	createHeadlessFirstRunSetup,
	describeWindowLaunch,
	hotkeysAllowed,
	resolveAboutPanelAction,
	resolveLauncherWatchPlan,
	resolveWindowLaunchPlan,
	runHeadlessFirstRunAttempt,
	windowIntentPayload,
} from "./window-mode";
import {
	OPERATOR_SHOW,
	type RaiseReport,
	type RaiseRequester,
	type RaiseTrigger,
	type SecondLaunchRequest,
	applySecondLaunch,
	canCreateWindowFor,
	canRetargetWindow,
	presentWindow,
	raiseWindow,
	readSecondLaunchRequest,
	reportConversationReplaced,
	reportParked,
	reportParkedDelivered,
	reportParkedEvicted,
	reportParkedInUse,
	reportParkedLeftWaiting,
	reportParksAtQuit,
	reportSkippedWhileQuitting,
} from "./window-raise";
import { attachWindowSurface } from "./window-surface";

/*
 * THE RELEASE GATE'S LAUNCH PROBE, FIRST, before any statement of this module
 * that touches the window, the Dock, the profile lock or the backend. Reaching
 * this line at all is what the gate measures (the launcher exec'd, `app.asar`
 * passed integrity, this bytecode loaded under the bundle's own V8); see
 * `./launch-probe.ts` for why it replaced the node-mode checks. On a match it
 * calls `app.exit(0)`, which before `ready` ends the process inside the same
 * tick: measured with the npm Electron (44.3.0), a `writeSync` placed after
 * `app.exit(0)`, a `requestSingleInstanceLock()`, a timer and a `whenReady`
 * handler all never ran. So the rest of this module never executes on a probe
 * launch, and the probe cannot reach the operator's running instance.
 */
runLaunchProbeIfRequested(app);

/*
 * Keep renderer V8 compile/GC threads out of macOS background QoS (`PRI=4T`)
 * when the window blurs or occludes, preventing XNU starvation behind a V8
 * safepoint lock. Must run strictly before `app.whenReady()`.
 */
applyRendererPrioritySwitches(app.commandLine);

/*
 * Before the first socket this process opens: a reset connection must reject its
 * `fetch`, not reach the `uncaughtException` handler below, which stops the
 * owned backend and exits the app. Cause, numbers and removal condition are in
 * `./net-tos-guard.ts`.
 */
installTypeOfServiceGuard((error) => {
	logger.warn(
		`Absorbed a socket type-of-service failure (nodejs/undici#6075): ${String(error)}`,
		LogFileType.BACKEND,
	);
});

const BASE64_FILE_EXTENSIONS = ["csv", "tsv", "xls", "xlsx", "ods"];

/**
 * The ONE path-resolution rule for every local-file IPC handler.
 *
 * The RULE itself lives in `./directory-listing` and is executed from there by
 * `scripts/directory-listing.test.mjs`, because this file boots Electron on
 * import and so cannot be exercised by a test — and the rule is load-bearing for
 * the composer's `@` picker as well as for the Files panel. What stays here is
 * the one thing only this process can supply: `app.getPath("home")`.
 *
 * `cwd` is for the two callers that have one — `probe-files` and
 * `list-directory`, the pair a picker asks per keystroke — where a relative
 * candidate is resolvable against the session's working directory. It is applied
 * only to a relative path, so an absolute path is always taken literally.
 */
const resolveUserPath = (filePath: string, cwd?: string): string =>
	resolveUserPathWith(filePath, cwd, app.getPath("home"));

export type ReadFileResponse =
	| { success: true; data: string }
	| { success: false; error: unknown }; // or use `string` if you always send error.message

/*
 * How this process wants its window to behave. Resolved at load, from
 * `LOCAL_OPERATOR_UI_WINDOW_MODE` / `--window-mode=` and `--window-size=`,
 * so every launch path is covered by one switch: `pnpm dev`, `pnpm start`,
 * `npx electron .` in a rig, and `npx local-operator-ui` (which spawns
 * Electron with this process's environment, so it inherits the value).
 *
 * Why it sits this high in the file: `app.dock` is set up below, before
 * anything is ready, and `headless` is the mode that must not take a Dock
 * tile. Resolving the plan first is what lets the Dock decision be made once,
 * from the same table the window itself is built from, rather than re-read from
 * the environment at a second call site that could disagree.
 *
 * Read from `launchEnv` — the environment this process was LAUNCHED with — and
 * not from `process.env`, because `./backend/config` has already folded a
 * `.env` from the working directory into `process.env` with dotenv
 * `override: true` by the time this runs (see the comment on `launchEnv`). A
 * window mode is a fact about the launch: a file in the checkout must not be
 * able to turn a deliberately `headless` run into one that raises a window and
 * takes the operator's focus.
 */
const windowLaunch = resolveWindowLaunchPlan({
	env: launchEnv,
	argv: process.argv,
	/*
	 * The facts that let a flagless launch be recognised as a run rather than as
	 * the operator's app — see the `driven` block in window-mode.ts for why the
	 * shape is sound and why it cannot touch the shipped app.
	 *
	 * `app.isPackaged` is read here, at module load, rather than inside the
	 * resolver: it describes the LAUNCH (the installed `.app` is packaged, a
	 * checkout and the npm CLI are not), and the resolver stays free of Electron
	 * so its rules can be tested as arithmetic instead of by booting an app.
	 *
	 * `process.stdin`/`process.stdout` are read as the process was STARTED with
	 * them, for the same reason `launchEnv` exists: a terminal attached later
	 * cannot make this a person's launch.
	 */
	packaged: app.isPackaged,
	stdinIsTTY: process.stdin.isTTY,
	stdoutIsTTY: process.stdout.isTTY,
	platform: process.platform,
});
for (const problem of windowLaunch.problems) {
	logger.warn(`[window-mode] ${problem}`, LogFileType.BACKEND);
	/*
	 * Also on stdout, because a rejected mode is a fact about the LAUNCH, not
	 * about the backend: `LOCAL_OPERATOR_UI_WINDOW_MODE=hedless` falling back
	 * to `normal` is exactly what turns a typo into an interruption, and the
	 * warning above only reaches a log file the rig does not read. A rig greps
	 * stdout; a person reads the terminal.
	 */
	console.log(`[window-mode] ${problem}`);
}

/*
 * Opt-in for the renderer's settled-open receipt POST from a `headless` launch:
 * a driven QA run that measures click -> settled sets
 * `LOCAL_OPERATOR_UI_OPEN_RECEIPT=1` (or `on`) in its launch environment. Read
 * from `launchEnv` (pre-dotenv) for the same reason the window mode is: a
 * checkout `.env` must not switch on a diagnostic a harness drops by default.
 */
const openReceiptsOptedIn =
	launchEnv.LOCAL_OPERATOR_UI_OPEN_RECEIPT === "1" ||
	launchEnv.LOCAL_OPERATOR_UI_OPEN_RECEIPT === "on";

/*
 * Ending a headless run, and the one outcome it may not have: still being here.
 *
 * Every path that ends a headless run goes through these two functions, because
 * the same defect appeared on each of them separately — a window close, a
 * launcher that went away, a signal — and each time the app was left running
 * with no window and no user. The graceful path is always tried first
 * (`app.quit()`, which is what the shipped app takes), and the deadline is the
 * guarantee underneath it.
 *
 * What the deadline does NOT cover, stated because it decides what a harness
 * author may rely on: the escalation is `app.exit`, whose `process.on("exit")`
 * handler runs `backendService.emergencyStopOwned()`, which can only `SIGKILL` a
 * child that was SPAWNED AND REGISTERED as the owned backend. A boot still
 * installing its managed runtime has no such field yet, and a deadline that
 * lands in that window can leave that work behind. The owned backend this repo
 * actually runs (the `serve` child) is registered long before a harness drives
 * the window, which is why 10 s is chosen deliberately over the app's own
 * `QUIT_CLEANUP_FAILSAFE_MS` (115 s, the sum of the bounds above): a launcher-gone run is a run nobody is
 * watching, and the cost of waiting is another instance of exactly the kind this
 * module exists to remove. Ordinary launcher shutdown still exits 0; the
 * `[window-mode]` line distinguishes forced from graceful shutdown. A recorded
 * first-run setup failure is different: it exits 1 even if the deadline wins.
 */
let headlessExitDeadline: NodeJS.Timeout | null = null;
function armHeadlessExitDeadline(why: string): void {
	if (headlessExitDeadline) return;
	const deadline = setTimeout(() => {
		const line = `${why}; the quit did not finish within ${LAUNCHER_EXIT_DEADLINE_MS} ms, exiting`;
		logger.error(`[window-mode] ${line}`, LogFileType.BACKEND);
		console.log(`[window-mode] ${line}`);
		/*
		 * REVIEW F2: this forced exit is a terminal too — the bounded way a quit
		 * that cannot finish ends — so a reopen refused during that teardown is
		 * completed here exactly as at the `will-quit` sites (the one helper below:
		 * idempotent, an empty call is a no-op). Without it, a record whose refusal
		 * line already said `reopen=deferred` could die on this exit.
		 */
		scheduleReopenAtQuitTerminal();
		// Read the outcome at exit: another quit path may have armed this timer
		// before startup failed, and blocked cleanup cannot report it for us.
		app.exit(headlessFirstRunSetup.failed() ? 1 : 0);
	}, LAUNCHER_EXIT_DEADLINE_MS);
	// Never a reason for the process to stay alive by itself.
	deadline.unref();
	headlessExitDeadline = deadline;
}

/**
 * End this headless run. `why` is the plain sentence a person reads on stdout;
 * `detail` is the technical reading that goes to the backend log with it, so the
 * console line stays about the outcome (`pid 1` is trivia to whoever ran
 * `pnpm dev:headless`) while a post-mortem still gets the observation.
 */
function endHeadlessRun(why: string, detail?: string): void {
	logger.info(`[window-mode] ${why}; quitting`, LogFileType.BACKEND);
	console.log(`[window-mode] ${why}; quitting`);
	/*
	 * The mechanism on its OWN line, at file level.
	 *
	 * Round 2 (D7) asked for the outcome/mechanism split to reach the terminal, and
	 * round 3 (R7) caught that my first attempt only renamed the problem: the
	 * logger mirrors to stdout, so folding the observation into the message put the
	 * parenthetical beside the plain sentence anyway. `debug` is the file channel —
	 * the console transport is level `info` — so the mechanism lands in the log and
	 * the line a person reads stays about the outcome. In a `pnpm dev` run the
	 * console is at `debug` and will show this too, which is the right way round:
	 * whoever is running the dev app is the one who wants to know why it left.
	 */
	if (detail) {
		logger.debug(
			`[window-mode] launcher probe: ${detail}`,
			LogFileType.BACKEND,
		);
	}
	armHeadlessExitDeadline(why);
	app.quit();
}

/** The launcher watch, held so `before-quit` can stop it. */
let launcherWatch: LauncherWatch | null = null;

process.prependListener("warning", redactNavigationWarning);

// Set application name
app.setName("Local Operator");
/*
 * The Dock tile on macOS, which a headless run must not have.
 *
 * A `headless` run is an app nobody is using: the window is never shown, so the
 * tile leads nowhere, and it accumulates — one per boot, for every harness and
 * every QA matrix. Measured on this repo, a single evidence session left ~30 of
 * them in the operator's Dock, which is how the underlying leak (instances that
 * outlived their launcher) was noticed in the first place. `app.dock.hide()` is
 * the whole fix for the visible half; `launcher-watch.ts` is the other half.
 *
 * The icon is only set where a tile exists to carry it: on a hidden dock the
 * call would say nothing, and the reason it is here at all is the shipped app.
 *
 * AND A NON-HIDDEN LAUNCH ASSERTS THE TILE RATHER THAN ASSUMING IT. The mode
 * table says a `normal` launch is NOT launcher-bound and its window is a
 * person's to close, which is only true if the app participates in the Dock —
 * and measured on the operator's machine (2026-09-30) a `normal` launch can
 * still come up in the ACCESSORY policy: the auto-update relaunch left pid
 * 32713 (v0.31.24) with no Dock tile, its menu reading "app not running",
 * while its own log said `window mode normal is not launcher-bound` and its
 * window was on screen. The chain that produced it is not the mode resolver —
 * two byte-identical relaunches came up regular and accessory — so the policy
 * is asserted here, where the mode is already known, instead of trusted from
 * whatever the launch context handed the process. The dock-policy show call is
 * must be gated on isVisible(): Electron's DockShow can transfer activation
 * even for an already-regular active app. It is NOT an ordinary window raise:
 * the dock show/hide pair sets the app's DOCK participation, which is the policy
 * `windowLaunch.hideDock` already decides — the raise-family ban in
 * `scripts/window-mode.test.mjs` is about windows (show/focus/maximize), so its
 * one-line allow for this call is line-narrow and documented there.
 *
 * WHAT THIS CANNOT DO, stated where the assertion is: a detach that happens
 * after startup is not prevented by it. It guarantees the tile EXISTS at
 * launch; whether the record keeps presenting it is the OS's. The mid-life case
 * belongs to `reassertDockParticipation` below, and the probe is what says which
 * call heals it: a PLAIN activation does not clear the detach, the explicit
 * dock-policy show call does.
 */
const image = nativeImage.createFromPath(icon);
if (process.platform === "darwin" && app.dock) {
	if (windowLaunch.hideDock) {
		app.dock.hide();
	} else {
		if (!app.dock.isVisible()) {
			app.dock.show();
		}
		app.dock.setIcon(image);
	}
}

/**
 * Re-assert this process's Dock participation when the user touches the app.
 *
 * WHY IT EXISTS BESIDE THE STARTUP ASSERT: the startup assert guarantees a tile
 * at launch and CANNOT heal a detach that happens later — measured on the
 * operator's machine (2026-09-30) instance A lost its tile (record
 * `ApplicationType=UIElement`, no Dock tile, the tile's menu reading "app not
 * running") HOURS after a regular launch, with its window on screen, and kept it
 * until the process was replaced. A Dock click is the one moment macOS is already
 * asking this app to present, so it is where the policy is re-asserted.
 *
 * THE GUARD IS THE POINT: a `headless` run must never gain a tile from a stray
 * activate, so the re-assert is impossible when `windowLaunch.hideDock` is set —
 * the SAME fact the startup branch above reads, so the two cannot disagree. The
 * mini-view/popup surfaces exist only in `normal` launches, which is why one
 * guard covers them.
 *
 * The dock-policy show call is idempotent for an app that is already regular
 * and is NOT a window raise (see the startup block above for the same
 * argument; the raise-family scan's one-line allow covers this call too).
 *
 * WHAT THE PROBE SHOWED ABOUT THE ALTERNATIVE: a PLAIN activation does not clear
 * the detach — measured, `open -a` and `osascript … activate` both left a
 * forced-accessory instance accessory, while an explicit dock-policy show call
 * restored it. So the healing has to be this call, not a hope that macOS
 * restores the tile on its own.
 */
function reassertDockParticipation(): void {
	if (process.platform !== "darwin" || !app.dock) return;
	if (windowLaunch.hideDock) return;
	// DockShow can hand activation to the Dock and then take it back. Only
	// repair accessory policy; never bounce an already-regular active app.
	if (app.dock.isVisible()) return;
	app.dock.show();
}

/*
 * Whether this LAUNCH allows telemetry at all — half of the decision.
 *
 * WHY THIS IS A DECISION RATHER THAN A CONSTRUCTOR CALL. A test, harness, QA or
 * CI run boots this real app, and the shipped build carries the live project key
 * by default. `resolveTelemetryLaunch` owns the two ways the launch says "no" —
 * the `LOCAL_OPERATOR_UI_TELEMETRY` switch, and a build with no key — and reads
 * the switch from `launchEnv`, so a `.env` in the checkout can neither silence a
 * real user nor speak for a rig.
 *
 * THE OTHER HALF IS THE USER'S CONSENT (2026-11-24, `./telemetry-consent`).
 * Telemetry is default-OFF and opt-in: even a launch that allows it sends
 * nothing until the user opts in from Settings → Privacy. See
 * `telemetryConsentState()` below.
 *
 * MAIN CONSTRUCTS NO POSTHOG CLIENT (2026-11-24). It used to build a
 * `posthog-node` client whose only job was exception autocapture — stack
 * traces, which can carry paths and message text. Opted-in telemetry is scoped
 * to counting active users, so that client is gone rather than gated: the
 * renderer's `posthog-js` is the app's only analytics client, and there is no
 * queue to flush at exit.
 */
const telemetryLaunch = resolveTelemetryLaunch({
	env: launchEnv,
	projectKey: backendConfig.VITE_PUBLIC_POSTHOG_KEY,
});
const telemetryLine = describeTelemetryLaunch(telemetryLaunch);
if (telemetryLine) console.log(telemetryLine);

/*
 * THE USER'S TELEMETRY CHOICE, held here once read so every window is composed
 * from the same answer. `undefined` = not read yet: the file is read lazily,
 * on first need, because `userData` honours `--user-data-dir` and callers only
 * need it once windows exist. A failed write leaves this untouched, so the
 * in-memory answer never claims a choice the disk does not hold.
 */
let telemetryConsentRecord: TelemetryConsentRecord | null | undefined;

function telemetryConsentPath(): string {
	return join(app.getPath("userData"), TELEMETRY_CONSENT_FILE);
}

const telemetryConsentFs = {
	readFile: (path: string): string | null =>
		existsSync(path) ? readFileSync(path, "utf8") : null,
	writeFile: (path: string, contents: string): void => {
		writeFileSync(path, contents, { encoding: "utf8", mode: 0o600 });
		// `mode` applies only when the file is created; a leftover temp from a
		// crashed write keeps its old mode, so restate it before the rename.
		chmodSync(path, 0o600);
	},
	rename: (from: string, to: string): void => renameSync(from, to),
};

/** Launch verdict AND the user's consent; no record is OFF. */
function telemetryConsentState(): TelemetryConsentState {
	if (telemetryConsentRecord === undefined) {
		telemetryConsentRecord = readTelemetryConsent(
			telemetryConsentFs,
			telemetryConsentPath(),
		);
		// Said once, like the launch's own off line: a run that sent nothing
		// because nobody opted in must be distinguishable from outside the app.
		if (telemetryLaunch.enabled && telemetryConsentRecord?.optedIn !== true) {
			console.log(
				"[telemetry] off: the user has not opted in (Settings → Privacy)",
			);
		}
	}
	return resolveEffectiveTelemetry({
		launchAllows: telemetryLaunch.enabled,
		record: telemetryConsentRecord,
	});
}

/**
 * Persist a choice and tell every window, so an open Settings page, the
 * analytics client and the feature-flag provider in each window switch at once
 * without a restart. Throws when the file cannot be written.
 */
function setTelemetryConsent(optedIn: boolean): TelemetryConsentState {
	telemetryConsentRecord = writeTelemetryConsent(
		telemetryConsentFs,
		telemetryConsentPath(),
		optedIn,
	);
	const state = telemetryConsentState();
	console.log(
		`[telemetry] user ${optedIn ? "opted in" : "opted out"}; effective=${state.effective ? "on" : "off"}`,
	);
	for (const window of BrowserWindow.getAllWindows())
		if (!window.isDestroyed())
			window.webContents.send(TELEMETRY_CONSENT_CHANGED_CHANNEL, state);
	return state;
}

// Create application menu without developer tools in production
/**
 * Where a picker opens when this session has nothing to remember yet: the
 * directory Electron used before 43 made Downloads the default. Read at call
 * time rather than cached at import, because these handlers only ever run after
 * `app.whenReady()` and `app.getPath` is not safe before that.
 */
function pickerFallbackDirectory(): string {
	return app.getPath("home");
}

/**
 * The copyright line, read from the app's own manifest.
 *
 * Why read it rather than repeat it here: `build.copyright` in package.json is
 * the one place the project states this, and it is what electron-builder stamps
 * into the packaged bundle's `NSHumanReadableCopyright`. A second copy in this
 * file would drift from that silently; this cannot. The read is a few KB once at
 * startup, and a failure omits the line rather than failing the launch - an About
 * panel without a copyright is a cosmetic loss and a launch that dies is not.
 */
function bundledCopyright(): string | undefined {
	try {
		const manifest = JSON.parse(
			readFileSync(join(app.getAppPath(), "package.json"), "utf8"),
		) as { build?: { copyright?: unknown } };
		const copyright = manifest.build?.copyright;
		return typeof copyright === "string" && copyright.length > 0
			? copyright
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The About panel's own identity, for the launches that have no bundle of ours.
 *
 * macOS fills this panel from the APP BUNDLE, and an unpackaged launch - which is
 * how every rig, QA harness and `npx electron .` boots this app - has no bundle
 * of its own: the panel is Electron.app's, so it renders "Electron / Version
 * 44.3.0 (44.3.0)" under Electron's icon while the app's real identity is
 * `productName` "Local Operator". Registering the options explicitly is what
 * makes the panel describe the app rather than the runtime hosting it, and it is
 * done for every mode that may raise the panel at all, because the label must not
 * depend on which mode asked for it.
 *
 * `applicationVersion` is the app's own version (`package.json`, the version
 * source of truth). The parenthesised `version` is a BUILD string: macOS puts it
 * in the second half of the version line, and left to itself it fills that half
 * with the same number again, so "Version 0.26.11 (0.26.11)" is a line that tells
 * a reader nothing about the run in front of them. Naming the desktop host, and
 * whether the bundle is the shipped one, is what makes a panel from an agent run
 * legible as one.
 */
function configureAboutPanel(): void {
	if (process.platform !== "darwin") return;

	const copyright = bundledCopyright();
	app.setAboutPanelOptions({
		/*
		 * The name the panel must read. It is the app's own name, not a copy of the
		 * bundle's: `app.name` resolves from `productName` in the app's package.json
		 * - the same string electron-builder writes into a packaged bundle - so the
		 * panel and the menu beside it cannot name the app differently.
		 */
		applicationName: app.name,
		applicationVersion: app.getVersion(),
		version: `Electron ${process.versions.electron}${app.isPackaged ? "" : ", unpackaged"}`,
		// Omitted entirely when there is no line to read, rather than passed as
		// undefined: the panel keeps the bundle's own for a packaged build, which is
		// the same string.
		...(copyright === undefined ? {} : { copyright }),
	});
}

/**
 * Create the application menu.
 *
 * macOS-only items are prepended below, and the About item carries a handler of
 * its own rather than Electron's `about` role: see the comment on it.
 */
function createApplicationMenu(): void {
	// Check if we're in development mode
	const isDev = Boolean(devRendererUrl(app.isPackaged));
	/*
	 * Resolved per BUILD, not once at import: the labels live in the catalogue and
	 * the main process's locale follows the backend (see `main-locale.ts`), so a
	 * menu built before the backend answers must be rebuilt when it does. A
	 * module-scope constant here would freeze the first language for the life of
	 * the process.
	 */
	const labels = applicationMenuLabels();

	// Define zoom functions

	// Create menu template
	const template: Electron.MenuItemConstructorOptions[] = [
		{
			label: labels.file,
			submenu: [{ role: "quit" }],
		},
		{
			label: labels.edit,
			submenu: [
				{ role: "undo" },
				{ role: "redo" },
				{ type: "separator" as const },
				{ role: "cut" },
				{ role: "copy" },
				{ role: "paste" },
				{ role: "delete" },
				{ type: "separator" as const },
				{ role: "selectAll" },
			],
		},
		{
			label: labels.view,
			submenu: [
				{
					id: "app-new-tab",
					label: labels.newBrowserTab,
					accelerator: "CmdOrCtrl+T",
					/*
					 * THE NATIVE ACCELERATOR ROUTE FOR CMD+T, which had no menu item at all.
					 * The browser owns the command through the same predicate as Reload
					 * (`ownsPage` for a focused driven page, `ownsChrome` for browser chrome);
					 * outside the browser this is deliberately a no-op, never a window close.
					 * When the chrome's own `before-input-event` already claimed the press it
					 * prevents this accelerator, so rapid/legit presses stay exactly once.
					 */
					click: (_item, target) =>
						runBrowserMenuAction(
							"new-tab",
							target,
							mainWindow,
							routeBrowserMenu,
						),
				},
				{
					id: "app-reload",
					label: labels.reload,
					accelerator: "CmdOrCtrl+R",
					click: (_item, target) =>
						runBrowserMenuAction(
							"reload",
							target,
							mainWindow,
							routeBrowserMenu,
						),
				},
				{
					id: "app-force-reload",
					label: labels.forceReload,
					accelerator: "CmdOrCtrl+Shift+R",
					click: (_item, target) =>
						runBrowserMenuAction(
							"hard-reload",
							target,
							mainWindow,
							routeBrowserMenu,
						),
				},
				{ type: "separator" as const },
				{
					id: "app-actual-size",
					label: labels.actualSize,
					accelerator: "CmdOrCtrl+0",
					click: (
						_item: Electron.MenuItem,
						target: Electron.BaseWindow | undefined,
					) => {
						if (!(target instanceof BrowserWindow)) return;
						if (target === mainWindow && routeBrowserMenu("zoom-reset")) return;
						target.webContents.setZoomFactor(1);
					},
				},
				{
					id: "app-zoom-in",
					label: labels.zoomIn,
					accelerator: "CmdOrCtrl+Plus", // On macOS, this often requires Shift as well (Cmd+Shift+=)
					click: (
						_item: Electron.MenuItem,
						target: Electron.BaseWindow | undefined,
					) => {
						if (!(target instanceof BrowserWindow)) return;
						if (target === mainWindow && routeBrowserMenu("zoom-in")) return;
						target.webContents.setZoomFactor(
							target.webContents.getZoomFactor() + 0.1,
						);
					},
				},
				{
					id: "app-zoom-out",
					label: labels.zoomOut,
					accelerator: "CmdOrCtrl+-",
					click: (
						_item: Electron.MenuItem,
						target: Electron.BaseWindow | undefined,
					) => {
						if (!(target instanceof BrowserWindow)) return;
						if (target === mainWindow && routeBrowserMenu("zoom-out")) return;
						target.webContents.setZoomFactor(
							target.webContents.getZoomFactor() - 0.1,
						);
					},
				},
				{ type: "separator" as const },
				{
					id: "app-computer",
					label: COMPUTER_PRODUCT_NAME,
					submenu: [
						{
							id: "app-computer-open",
							label: t("ui.command_palette.command_palette.open"),
							click: () => {
								if (
									resolveComputerHostAutoStart({
										hotkeysEnabled: hotkeysAllowed(windowLaunch.mode),
										argv: process.argv,
										// Read launchEnv (pre-dotenv snapshot) so a cwd .env cannot
										// alter companion disable/isolated-launch policy.
										env: launchEnv,
									}).allow
								) {
									void computerHost?.showHud("desktop-ui").catch(() => {});
								}
								if (mainWindow && !mainWindow.isDestroyed()) {
									mainWindow.webContents.send(
										COMPUTER_IPC_CHANNELS.menuAction,
										"open-pill",
									);
								}
							},
						},
						{
							id: "app-computer-permissions",
							label: t("ui.browser.extensions.details_permissions"),
							click: () => {
								if (
									resolveComputerHostAutoStart({
										hotkeysEnabled: hotkeysAllowed(windowLaunch.mode),
										argv: process.argv,
										env: launchEnv,
									}).allow
								) {
									void computerHost
										?.openPermissionsGuide({
											permission: "accessibility",
											open: true,
										})
										.catch(() => {});
								}
								if (mainWindow && !mainWindow.isDestroyed()) {
									mainWindow.webContents.send(
										COMPUTER_IPC_CHANNELS.menuAction,
										"permissions",
									);
								}
							},
						},
						{
							id: "app-computer-shortcuts",
							label: t(
								"ui.settings.navigation.settings_sidebar.keyboard_shortcuts",
							),
							click: () => {
								if (mainWindow && !mainWindow.isDestroyed()) {
									mainWindow.webContents.send(
										COMPUTER_IPC_CHANNELS.menuAction,
										"shortcuts",
									);
								}
							},
						},
					],
				},
				{ type: "separator" as const },
				{ role: "togglefullscreen" },
			],
		},
		{
			label: labels.window,
			submenu: [
				{ role: "minimize" },
				{ role: "zoom" },
				...(process.platform === "darwin"
					? ([
							{ type: "separator" as const },
							{ role: "front" },
							/*
							 * `close` is what gives the window the standard Cmd+W, and on macOS
							 * it is not implied by anything else here: the Window menu carried
							 * `minimize`/`zoom`/`front` and no close item, so the gesture the
							 * in-flight update panel invites ("quit and leave it closed until
							 * the app opens again by itself") resolved to nothing at all - the
							 * red button worked and the keyboard did not (UX U9). It belongs
							 * here rather than in File because the app's own File menu holds a
							 * lone `quit`, and this gesture has to reach the same
							 * `window-all-closed` path the red button takes, which is the one
							 * this change made safe for an install in flight.
							 */
							{
								id: "app-close",
								// One honest label for both owners: the SAME accelerator closes a
								// browser TAB while the browser has focus and the WINDOW elsewhere,
								// and a menu label cannot follow focus that lives in a page view
								// (UX r1 U4). The roles it replaced were "Close Window"/"Close".
								label: labels.closeTabOrWindow,
								accelerator: "CmdOrCtrl+W",
								click: (_item, target) =>
									runBrowserMenuAction(
										"close-tab",
										target,
										mainWindow,
										routeBrowserMenu,
									),
							},
							{ type: "separator" as const },
							{ role: "window" },
						] as Electron.MenuItemConstructorOptions[])
					: ([
							{
								id: "app-close",
								// One honest label for both owners: the SAME accelerator closes a
								// browser TAB while the browser has focus and the WINDOW elsewhere,
								// and a menu label cannot follow focus that lives in a page view
								// (UX r1 U4). The roles it replaced were "Close Window"/"Close".
								label: labels.closeTabOrWindow,
								accelerator: "CmdOrCtrl+W",
								click: (_item, target) =>
									runBrowserMenuAction(
										"close-tab",
										target,
										mainWindow,
										routeBrowserMenu,
									),
							},
						] as Electron.MenuItemConstructorOptions[])),
			],
		},
		{
			role: "help",
			submenu: [
				{
					label: labels.learnMore,
					click: async () => {
						await shell.openExternal("https://local-operator.com");
					},
				},
			],
		},
	];

	// Add developer tools option only in development mode
	if (isDev) {
		// Compared against the RESOLVED label rather than the word it used to be
		// spelled with: the template now carries a catalogue value, and a literal
		// here would silently stop matching once the locale moved.
		const viewMenu = template.find((menu) => menu.label === labels.view);
		if (viewMenu?.submenu && Array.isArray(viewMenu.submenu)) {
			viewMenu.submenu.push(
				{ type: "separator" as const },
				{ role: "toggleDevTools" },
			);
		}
	}

	// Add macOS specific menu items
	if (process.platform === "darwin") {
		template.unshift({
			label: app.name,
			submenu: [
				/*
				 * The About action is a handler of its own rather than Electron's `about`
				 * role, because a role's click goes straight to AppKit's panel and there is
				 * nothing in between to gate: `headless` must raise no window at all
				 * (`resolveAboutPanelAction`), and the panel's OWN identity is registered
				 * once at startup (`configureAboutPanel`). The label keeps the role's
				 * phrasing and takes the name from `app.name` the way the role did.
				 */
				{
					label: labels.about(app.name),
					click: () => {
						if (resolveAboutPanelAction(windowLaunch.mode) === "suppress") {
							// A line rather than silence: an action that nothing reached and a
							// panel that failed to appear are otherwise the same absence, to the
							// operator and to a rig.
							logger.info(
								`[about-panel] suppressed by window mode ${windowLaunch.mode}: a ${windowLaunch.mode} run raises no window`,
								LogFileType.BACKEND,
							);
							return;
						}
						app.showAboutPanel();
					},
				},
				{ type: "separator" as const },
				{ role: "services" },
				{ type: "separator" as const },
				{ role: "hide" },
				{ role: "hideOthers" },
				{ role: "unhide" },
				{ type: "separator" as const },
				{ role: "quit" },
			],
		});
	}

	// Build and set the menu
	const menu = Menu.buildFromTemplate(template);
	Menu.setApplicationMenu(menu);
}

/**
 * What a request asks of a window: how far it may come forward, which site is
 * asking, and — when the caller can say — who the requester is.
 *
 * ONE type for both branches of `openSessionInWindow`, because they have to
 * answer the same question. The existing-window branch applies it as a raise;
 * the branch that has to CREATE a window has to apply it to that window's first
 * present instead, and review round 1's MAJOR was exactly that the create branch
 * answered with this process's own plan — so a `headless` request that named a
 * conversation against an app with no window created one and SHOWED it.
 */
interface RaiseRequest {
	show: WindowShow;
	trigger: RaiseTrigger;
	requester?: RaiseRequester;
}

/** The plan this process's OWN launch presents a window under. */
const ownLaunchRequest = (): RaiseRequest => ({
	show: windowLaunch.show,
	trigger: "initial-present",
});

/**
 * The ONE trusted renderer URL: the dev server while developing, the packaged
 * document otherwise. Module scope because `createWindow` (which installs the
 * navigation guard) lives here while `registerDesktopIPC` (which checks the same
 * value against a sender's frame) lives inside `whenReady`; two spellings of "the
 * trusted frame" is how one of them drifts.
 */
const rendererDocumentUrl = (): string =>
	devRendererUrl(app.isPackaged) ||
	pathToFileURL(join(__dirname, "../renderer/index.html")).href;

/**
 * Every document of this app's own renderer that the main window's session may
 * show: the app and the Quick send mini view (a second document of the same
 * bundle with the same preload, whose composer asks for the microphone).
 */
const trustedRendererDocuments = (): readonly string[] => [
	rendererDocumentUrl(),
	miniViewUrlFor(rendererDocumentUrl()),
];

/**
 * The single door from a renderer-reachable code path to the OS's URL handlers
 * (`window.open` and the `open-external` IPC both land here). The scheme and
 * shape rules are `window-guards.ts`'s; this binds them to `shell`, and the
 * outcome travels to whoever asked (round-2 R-4).
 */
const openExternalVetted = (raw: unknown): Promise<ExternalOpenOutcome> =>
	openVettedExternal(
		raw,
		(url) => shell.openExternal(url),
		(message) => logger.warn(message, LogFileType.BACKEND),
	);

/**
 * The macOS microphone pane. A MAIN-ONLY path (plan §4): the URL is a fixed
 * constant with no input, so it is not the renderer's vetted door, whose
 * `x-apple.systempreferences:` scheme is refused on purpose.
 */
const MICROPHONE_SETTINGS_URL =
	"x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";

const openMicrophoneSettings = (): void => {
	if (process.platform !== "darwin") return;
	void shell.openExternal(MICROPHONE_SETTINGS_URL);
};

/**
 * The sign-in popup's window options, supplied to `guardWindowOpen` at every
 * install site - the main window and the mini view. ONE spelling, because the
 * two guards must create the same window; the values are the pre-guard
 * handler's, plus `disableDialogs` (round-2 S-7).
 */
const authPopupWindowOptions: BrowserWindowConstructorOptions = {
	width: 800,
	height: 700, // Increased height for better visibility
	minWidth: 600,
	minHeight: 500,
	center: true,
	frame: true,
	autoHideMenuBar: false,
	backgroundColor: "#FFFFFF",
	webPreferences: {
		contextIsolation: true,
		nodeIntegration: false,
		webSecurity: true,
		allowRunningInsecureContent: false,
		sandbox: true, // Enable sandbox for additional security
		// Disable various features that aren't needed for auth
		enableWebSQL: false,
		navigateOnDragDrop: false,
		spellcheck: false,
		/*
		 * A JS dialog in a popup must not be able to wedge it (round-2 S-7): a
		 * renderer-reached `confirm()`/`alert()` needs no permission and blocks
		 * every later evaluation on the page behind its modal.
		 */
		disableDialogs: true,
	},
};

/**
 * ONE launch, ONE gate line. `createWindow` can run more than once in a process
 * (macOS recreates the window after the last one closes, and a second launch can
 * ask for another), but the capability decision belongs to the launch - repeating
 * it would make a bug report's log look like the gate changed mid-run.
 */
let glassGateLogged = false;

function createWindow(
	initialSession: string | null = null,
	openCatalogue = false,
	request: RaiseRequest = ownLaunchRequest(),
): BrowserWindow {
	/*
	 * THE WINDOW'S CHROME, resolved before the window exists because two of its
	 * halves are constructor-only: `titleBarStyle` has no setter, and
	 * `backgroundColor` is what the OS paints before the renderer's first frame - a
	 * dark palette that gets Electron's default `#FFF` there flashes white on every
	 * launch. The colours come from the PERSISTED file rather than from the renderer
	 * for the obvious reason: the renderer does not exist yet, and the theme it would
	 * report lives in its `localStorage`.
	 *
	 * `launchEnv`, not `process.env`, for the reason the window mode is read that way:
	 * `./backend/config` has already folded a `.env` from the working directory over
	 * `process.env`, and a file in the checkout must not be able to decide how the
	 * window is framed.
	 *
	 * A problem here is a warning and never a refusal. The mode is recoverable from
	 * inside the app (Settings > Appearance), and the launch that reached for
	 * `--window-chrome=native` because the integrated frame had made its window
	 * impossible to move is exactly the case the switch exists for - refusing to
	 * start would be the worst answer available to the one launch that needs help.
	 */
	const chrome = resolveLaunchWindowChrome({
		argv: process.argv,
		env: launchEnv,
		userDataDir: app.getPath("userData"),
		platform: process.platform,
	});
	for (const problem of chrome.problems) {
		logger.warn(`[window-chrome] ${problem}`, LogFileType.BACKEND);
		console.log(`[window-chrome] ${problem}`);
	}

	/*
	 * THE WINDOW GLASS, resolved here for the reason the chrome is: its
	 * construction half (a transparent first-paint ground and a vibrancy or
	 * background material) has to be in the constructor options, before any
	 * renderer exists. OFF BY DEFAULT: with no persisted choice every launch
	 * starts on the shipped opaque window (users on a capable Mac can opt in via
	 * Settings, at 80% default intensity); every platform the gate refuses
	 * (Windows until verified, Linux, Reduce transparency, GPU off or
	 * software-only, no backdrop blur) stays opaque - the palette ground, plus
	 * darwin's inert `visualEffectState: "active"` (no vibrancy, material or
	 * transparent ground). See `src/shared/window-glass.ts`.
	 *
	 * The gate line is written once per launch (below) so a bug report can be
	 * bucketed supported/unsupported and by reason without asking the user to run
	 * anything.
	 */
	const glass = resolveLaunchWindowGlass({
		userDataDir: app.getPath("userData"),
	});
	if (!glassGateLogged) {
		glassGateLogged = true;
		logger.info(
			glassGateLine(glass.capability, glass.settings, process.platform),
			LogFileType.BACKEND,
		);
	}

	/*
	 * Resolved once, before any window exists, so an agent-driven run can say
	 * how it wants the window to behave: `headless` (created, never shown) and
	 * `inactive` (shown without activating the app) are how a QA rig or a
	 * `pnpm dev` check stops taking the operator's keyboard focus on every
	 * launch. See `window-mode.ts` for the modes and AGENTS.md for when to use
	 * which. `normal` is the shipped behaviour, unchanged.
	 */
	// Create the browser window.
	const mainWindow = new BrowserWindow({
		/*
		 * The frame, per platform, from a pure function so the matrix is exercised on
		 * any host (`scripts/titlebar-options.test.mjs`). macOS hides its title bar
		 * and keeps the native traffic lights, which is why the renderer reserves their
		 * 32px lane at the top of the shell (`chat-layout.tsx`) - the lane exists
		 * because this line does, and shipping one without the other is either 32px of
		 * blank space under a native title bar or lights drawn over the app's own row.
		 */
		...titlebarOptions(process.platform, {
			mode: chrome.mode,
			colors: chrome.colors,
		}),
		/*
		 * The ground the OS paints before the renderer's first frame, WITH the glass
		 * over it when it is active. Without a ground Electron's default is `#FFF`, so
		 * every launch on a dark palette opened with a white flash - the same defect
		 * `INSTALL_WINDOW_CANVAS` fixed for the installer window. The palette ground
		 * comes first and the glass overrides it only when ACTIVE; inactive keeps that
		 * ground on every platform and darwin adds only the inert `visualEffectState`
		 * above (`groundWithGlass`, pinned by `scripts/window-glass.test.mjs`).
		 */
		...groundWithGlass(
			chrome.colors.ground,
			glass.settings,
			glass.capability,
			process.platform,
		),
		width: windowLaunch.width,
		height: windowLaunch.height,
		// The layout is verified down to 800x600 and not below: the app rail,
		// the per-route list pane and the canvas all have their own minimums,
		// and past this point they start taking room from each other rather
		// than from the window. The auth popup below sets its own floor the
		// same way. The floor lives in `window-mode.ts` because that is what
		// clamps a requested `--window-size` to it.
		minWidth: WINDOW_MIN_WIDTH,
		minHeight: WINDOW_MIN_HEIGHT,
		show: false,
		/*
		 * `headless` is never shown, so no key window can be made out of it; this
		 * keeps that true of the window object itself rather than of the code
		 * path. It is NOT a safety net against a stray `show()`: on macOS
		 * `NativeWindowMac::Show()` activates the app for any non-panel window
		 * whatever `focusable` says (measured — a non-focusable window, shown,
		 * made the app frontmost while `isFocused()` still read false). The guard
		 * against a window being raised is that `window-raise.ts` is the only
		 * module that raises one, and this flag is the second line of defence.
		 */
		focusable: windowLaunch.focusable,
		autoHideMenuBar: true,
		title: "Local Operator",
		icon,
		webPreferences: {
			preload: join(__dirname, "../preload/index.js"),
			sandbox: false,
			// Only enable devTools when running with 'pnpm dev'
			// Disable for 'pnpm start' and production builds
			devTools: Boolean(devRendererUrl(app.isPackaged)),
			// Security settings
			nodeIntegration: false,
			contextIsolation: true,
			webSecurity: true,
			allowRunningInsecureContent: false,
			// Chromium throttles timers and animation frames in a window it
			// believes nobody is looking at, which would make a headless test
			// run measure a different app than the one users get. Measured on
			// Electron 35 / macOS: a `show: false` window does keep
			// `visibilityState` at "visible" and keeps rAF ticking, but that
			// comes from Electron's MacWebContentsOcclusion default rather
			// than from anything this app controls, so hold the page at full
			// rate explicitly instead of trusting the platform. `normal`
			// keeps Electron's own default.
			backgroundThrottling: windowLaunch.backgroundThrottling,
			/*
			 * The conversation this window is being created FOR, in the renderer
			 * process's own argv so preload can read it before the first paint (B3).
			 *
			 * Omitted entirely rather than set to an empty value on an ordinary
			 * launch: the preload parses a flag out of argv, and an empty one would
			 * be a value it then has to decide means "no session".
			 *
			 * `openCatalogue` is the THIRD intent (R2-1): a burst digest's click has
			 * no single conversation to name, and "no flag at all" already means
			 * "restore what you had open" — so it needs a flag of its own rather than
			 * sharing that absence.
			 *
			 * AND the renderer dev driver's arming entry, which is the other thing this
			 * app puts in a renderer's argv — usually absent, because it is present only
			 * in a launch that opted in. See `devDriverWebPreferences` above and
			 * `src/main/dev-driver.ts` for what arms a run and what the entry is read by.
			 *
			 * WHY ONE SPREAD AND NOT TWO: both sources write `additionalArguments`, so a
			 * second spread REPLACES the first's array rather than adding to it — and
			 * either one alone still produces a well-formed window, so the loss would be
			 * silent. `rendererArgumentFlags` below concatenates them, and is `{}` when
			 * neither applies, so "adds no option at all" stays literally true.
			 */
			...rendererArgumentFlags(
				initialSession,
				openCatalogue,
				chrome.mode,
				glass,
			),
		},
	});

	/*
	 * The live half of the chrome: the palette's colours on every theme change, the
	 * reported corner ground, the three state pushes and the app-menu popup. Attached
	 * AFTER construction because it needs the window, and disposed on `closed` so a
	 * second window (the auth popup is one) does not inherit the handlers and a
	 * closed one leaves no `ipcMain` handler pointing at a destroyed object.
	 *
	 * It contains no `show`, `showInactive`, `focus`, `maximize` or `setFullScreen`
	 * call, which is what keeps this window's chrome work compatible with the
	 * `headless` mode an agent run uses - `maximize()` on a hidden window SHOWS it,
	 * so a style change that reached for one would put a window on the operator's
	 * screen. `scripts/window-mode.test.mjs` scans for that family and names this
	 * module among the ones that must not contain one.
	 */
	/*
	 * The glass is attached BEFORE the chrome, inside `attachWindowSurface`, which is
	 * where the ordering (and why it matters) lives and is tested.
	 */
	const surface = attachWindowSurface({
		window: mainWindow,
		glass,
		userDataDir: app.getPath("userData"),
		chrome: {
			mode: chrome.mode,
			colors: chrome.colors,
			headless: windowLaunch.mode === "headless",
			// Match ComputerHostManager.start's ownership gate and config root.
			// A headless/inactive, disabled, or isolated `--user-data-dir` profile
			// must not recolour a live companion. Read `launchEnv` (pre-dotenv) so
			// a cwd `.env` cannot alter companion auto-start policy.
			computerConfigDir: resolveComputerHostAutoStart({
				hotkeysEnabled: hotkeysAllowed(windowLaunch.mode),
				argv: process.argv,
				env: launchEnv,
			}).allow
				? quickSendConfigDir()
				: undefined,
			log: (line) => logger.info(line, LogFileType.BACKEND),
		},
		log: (line) => logger.info(line, LogFileType.BACKEND),
		/*
		 * EVERY GLASS STATE THIS WINDOW PAINTS, FOR THE POPOUT: the mini view is a
		 * second BrowserWindow on the same material and its document has no channel
		 * of its own (it must not own the setting). Forwarded here rather than
		 * broadcast from the controller so the popout's window, not "every window",
		 * is the recipient.
		 */
		onGlassState: (state) => miniView?.applyGlassState(state),
	});
	mainWindow.on("closed", () => surface.chrome.dispose());
	mainWindow.on("closed", () => surface.glass.dispose());
	/*
	 * THE MINI VIEW MUST NOT DEFEAT THE WINDOWS/LINUX QUIT CONTRACT (quick-send
	 * design §C.5's platform note, read against this app's existing behaviour).
	 * On macOS closing the main window leaves the app running, so the hidden mini
	 * view simply stays and the hotkey keeps working — the Dock-only case the
	 * feature is built for. On Windows and Linux, closing every window is how the
	 * app quits (`window-all-closed`), and a hidden window that nothing closes is
	 * an app that never reaches it: a process with no visible surface and no way
	 * back. So the mini view is torn down with the main window THERE, and only
	 * there — the window-all-closed handler is untouched.
	 */
	if (process.platform !== "darwin") {
		mainWindow.on("closed", () => miniView?.dispose());
	}

	/*
	 * A window created to show a specific conversation HOLDS its first present.
	 *
	 * Presenting on `ready-to-show` is a WINDOW milestone, not a "conversation
	 * applied" one, and the difference is visible: the renderer rehydrates its
	 * persisted active conversation and paints that first, so showing here puts
	 * the wrong conversation on screen and then swaps it — which reads as a click
	 * that landed on the wrong row (B3). The release is the renderer's own
	 * report that the conversation is up (its watch heartbeat), with a bounded
	 * fallback so a renderer that never reports cannot strand a hidden window.
	 */
	if (initialSession)
		holdPresentUntilConversation(mainWindow, initialSession, request);

	// Renderer warnings and errors reach a durable file, not just devTools.
	// devTools are off outside `pnpm dev`, so a `console.warn` in a shipped
	// build previously landed nowhere a user could send us — which made the
	// receipt-backoff diagnostic unreadable on the machines where it matters.
	// Only warning (2) and error (3) are forwarded; identical bursts are
	// coalesced within a 5 s window so a runaway renderer error loop cannot roll
	// over `backend-service.log` while preserving every distinct error and repeat
	// count.
	const rendererConsoleLog = createRendererConsoleForwarder({
		write: (level, line) => {
			const write = level >= 3 ? logger.error : logger.warn;
			write.call(logger, line, LogFileType.BACKEND);
		},
	});
	mainWindow.webContents.on("console-message", (...args: unknown[]) => {
		// Electron 45+ emits a single event object `{ level, message }` and warns
		// when positional arguments are accessed; accept the object form first and
		// fall back to legacy positional arguments.
		const event = args[0] as
			| { level?: string | number; message?: string }
			| undefined;
		const level = event?.level ?? (args[1] as string | number | undefined);
		const message =
			typeof event?.message === "string"
				? event.message
				: typeof args[2] === "string"
					? args[2]
					: "";
		rendererConsoleLog.forward(level, message);
	});
	mainWindow.on("closed", () => rendererConsoleLog.dispose());

	// Record main-window renderer stalls and recovery duration to the durable
	// backend log so any future main-thread freeze leaves telemetry on disk.
	let rendererUnresponsiveAt: number | null = null;
	mainWindow.webContents.on("unresponsive", () => {
		rendererUnresponsiveAt ??= Date.now();
		logger.warn(
			"[renderer] main window became unresponsive",
			LogFileType.BACKEND,
		);
	});
	mainWindow.webContents.on("responsive", () => {
		const elapsedMs =
			rendererUnresponsiveAt === null
				? null
				: Date.now() - rendererUnresponsiveAt;
		rendererUnresponsiveAt = null;
		logger.info(
			elapsedMs === null
				? "[renderer] main window became responsive again"
				: `[renderer] main window became responsive again after ${elapsedMs}ms`,
			LogFileType.BACKEND,
		);
	});

	/*
	 * ONE PRESENT PER WINDOW, WHATEVER THE EVENT DOES. `ready-to-show` can fire more
	 * than once for the same window (a reload fires it again), and both review
	 * streams measured the cost: two identical `[window-raise]` lines and two
	 * `[window-mode] state:` lines ~80 ms apart for one window, while "one line per
	 * raise" is this feature's own promise. The first fire is when the window is
	 * ready; a later one is a page that reloaded on a window already on screen, and
	 * presenting it again would not be a raise.
	 */
	let presentHandled = false;
	mainWindow.on("ready-to-show", () => {
		if (presentHandled) return;
		presentHandled = true;
		refreshAppIconBadge();
		/*
		 * `normal` raises and focuses the window: the ordinary launch, which is a
		 * person starting the app. `inactive` orders the window without
		 * activating the app, so an agent run can be watched without interrupting
		 * anyone. `headless` does not show it at all: the window still renders at
		 * its full size, so `capturePage` and CDP see a complete frame.
		 *
		 * WHICH plan, though, is the REQUEST's and not this process's: a window
		 * created because a second launch named a conversation is presented as far
		 * as THAT launch asked, so a `headless` request creates a window it never
		 * shows even here (review round 1, MAJOR).
		 *
		 * A window created for a conversation is the exception, and it is held by
		 * `holdPresentUntilConversation` above rather than presented here: see the
		 * call site for why "loaded" is not "showing the right conversation".
		 */
		if (!heldForConversation.has(mainWindow.id)) {
			presentWindow(mainWindow, request.show, {
				trigger: request.trigger,
				requester: request.requester,
				report: reportRaise,
			});
		}

		if (windowLaunch.mode === "normal") return;
		/*
		 * A non-normal run states what its window actually did, in its own
		 * output, once the frame has settled. The window server will not tell a
		 * rig this: `System Events` reports no windows for a process without
		 * Accessibility permission and none for a background process even with
		 * it, so "the app never showed anything" is otherwise unprovable from
		 * outside. One line, greppable, is what makes the claim checkable by
		 * whoever reads a QA run's log.
		 *
		 * Read `visible` and not `focused`: `focusable: false` forces
		 * `isFocused()` false, so a headless run would print `focused=false`
		 * even while it held the operator's focus. `visible=false` is the fact,
		 * and no app is activated by a window it never shows.
		 */
		setTimeout(() => {
			if (!mainWindow || mainWindow.isDestroyed()) return;
			const [width, height] = mainWindow.getSize();
			const [contentWidth, contentHeight] = mainWindow.getContentSize();
			console.log(
				`[window-mode] state: visible=${mainWindow.isVisible()} focused=${mainWindow.isFocused()} focusable=${mainWindow.isFocusable()} size=${width}x${height} content=${contentWidth}x${contentHeight}`,
			);
		}, 1500);
	});

	/*
	 * THE MAIN WINDOW'S HOST-POWER GUARDS (UI security lane U-a; the rules and
	 * their rationale are `window-guards.ts`, the wiring is `window-guards-
	 * electron.ts`). Navigation, `window.open` and permissions were all unguarded
	 * for renderer-side content, which includes agent-generated HTML in the canvas
	 * preview. Registered BEFORE the first load below so the initial navigation is
	 * already under the rule.
	 *
	 * The popup branch keeps the sandboxed sign-in window exactly as it was; what
	 * changed is WHICH urls reach it (host match, not substring) and that every
	 * other url is scheme-gated before `shell.openExternal` instead of passed
	 * through as a raw string.
	 */
	guardNavigation(
		mainWindow.webContents,
		trustedRendererDocuments,
		(m) => logger.warn(m, LogFileType.BACKEND),
		supplementMounts,
	);
	guardWindowOpen(
		mainWindow.webContents,
		popupVerdict,
		openExternalVetted,
		authPopupWindowOptions,
		(m) => logger.warn(m, LogFileType.BACKEND),
		(url, reason) =>
			mainWindow.webContents.send(EXTERNAL_OPEN_REFUSED_CHANNEL, {
				url,
				reason,
			}),
	);

	// HMR for renderer base on electron-vite cli.
	// Load the remote URL for development or the local html file for production.
	// Through `devRendererUrl` like every other read, so the loaded document and
	// `rendererDocumentUrl` (the frame the IPC trusts) can never disagree.
	const devUrl = devRendererUrl(app.isPackaged);
	if (is.dev && devUrl) {
		mainWindow.loadURL(devUrl);
	} else {
		mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
	}

	/*
	 * THE BROWSER HOST IS PART OF CREATING A WINDOW (review round 2, R2-2; moved
	 * here in round 3, R3-5). It used to be attached by the startup path, so every
	 * OTHER way a window comes into existence — a notification click, a viewer
	 * resume, a second instance — recreated chat without the capability, and the
	 * dock handler could not repair it because it is gated on zero windows.
	 * Attaching it here is what makes the fix unconditional: there is one place a
	 * window is built, so there is no call site left to forget, and the
	 * source-shape guard that stood in for it asserts the shape rather than a
	 * caller's diligence.
	 *
	 * Through `attachBrowserHostToWindow` rather than directly, because the host's
	 * own state lives inside `whenReady` and this factory is at module scope; the
	 * pointer is set before the first window is built. Not awaited, and it does
	 * not need to be: the host needs the window to exist, nothing after this call
	 * needs the host, and it owns its own teardown (its `closed` listener stops
	 * it). It reports its own failures and never rejects, so a browser capability
	 * that cannot start is a logged line rather than a reason the app does not
	 * come up.
	 */
	attachBrowserHostToWindow?.(mainWindow);
	return mainWindow;
}

// Initialize backend service manager and installer
//
// The one resolver for the user's own PATH, built HERE because this is the only
// file that owns both consumers: the backend manager below, and the browser host
// that starts the console. Handing the same instance to both is what keeps "what
// is this user's PATH" a single answer in this process - see `./shell-path` for
// the measurement (a launchd-started app sees `/usr/bin:/bin:/usr/sbin:/sbin`,
// so neither a console surface nor `execute_bash` could find Homebrew). Started
// lazily on the first ask, so a run that needs neither starts no shell.
const userShellPath = createUserShellPath({
	log: (message) => logger.info(message, LogFileType.BACKEND),
});
/*
 * WHAT THIS LAUNCH WAS TOLD ABOUT ITS BACKEND, resolved ONCE here and acted on by
 * both consumers: the manager attaches to it, and this file refuses to run the
 * setup installer when the named backend cannot be attached to
 * (`./backend/attach-backend` holds what the switch is for, why the URL is the
 * opt-in, and why the token half is not a second credential). Resolving it in one
 * place is the point - a second read of the environment could disagree with this
 * one, and the installer would then run against a backend the manager was
 * already attached to.
 */
const backendAttach = resolveBackendAttachForThisProcess();
const backendService = new BackendServiceManager({
	userShellPath,
	attach: backendAttach,
});
/*
 * WHETHER THIS PROCESS HAS BEGUN QUITTING, and has not been cancelled since.
 *
 * Read by every site that must not answer a request with a window once a quit
 * is under way - the `second-instance` target, the macOS `activate` handler and
 * the window-create path - and set at `before-quit`'s FIRST entry, ahead of the
 * session-cookie hold, which can wait while the window is already doomed (the
 * operator's #636 report is exactly that state: a relaunch answered by a
 * process whose window is gone but whose lock and teardown are not). The ONE
 * release is the setup window's declined "Quit without setup?" - the one
 * cancellation a running quit has - wired through `BackendInstaller` below; a
 * cancelled quit that left the state set refused every later second launch and
 * Dock click for the process's life (round-1 review, F-1). `./quit-state`
 * carries the full contract and the sweep of the other close guards;
 * `scripts/window-mode.test.mjs` pins the setter/release wiring and
 * `scripts/python-bytecode-cache.test.mjs` drives the declined answer against
 * the shipped installer.
 */
const quitState = createQuitState();
/*
 * #755: THE RECORD OF A REOPEN REFUSED DURING THIS QUIT. The two refusals that
 * mean "the user asked for the app" (a second launch, a Dock click) record what
 * was asked for here; the quit's terminal (`will-quit`, which already names
 * itself "the completion") spends the record by scheduling ONE successor
 * instance, and the successor boots after this process exits under the
 * recorded plan. `./relaunch-pending` owns the shape, the exactly-once rule
 * and why the record is in-memory only.
 */
const relaunchPending = createRelaunchPending();
const backendInstaller = new BackendInstaller({
	// The installer's one route back from a cancelled quit: the declined dialog
	// answer (`./quit-state` owns why there is exactly one such site). The
	// refused reopen's record is let go BESIDE that release: a cancelled quit
	// must not leak a spawn into some later, unrelated exit
	// (`./relaunch-pending` owns why scheduling happens only at the terminal).
	onQuitCancelled: () => {
		quitState.cancel();
		activeUpdateService?.resumeAfterCancelledQuit();
		resumeAppIconBadge();
		/*
		 * AND THE QUIT'S HARD DEADLINE IS RELEASED WITH IT, because this is the
		 * quit's ONE cancellation: the process goes on running, and a deadline
		 * left armed from the cancelled quit would later kill a healthy one
		 * (`./quit-exit-deadline` owns why this is the only release).
		 */
		quitExitDeadline.release();
		relaunchPending.clear();
	},
});

/**
 * Report a start failure unless a shutdown is already in flight.
 *
 * `dialog.showErrorBox` is a native modal and parks the main thread, and the
 * quit path cannot proceed past a parked thread: the owned cleanup never
 * finishes, the quit's failsafe is a timer on that same thread and so never
 * fires, and the app sits windowless until something kills it (QA round 4,
 * Q-20: a SIGTERM during the first start left the app alive 50 s later). When
 * a shutdown is in flight the failure is logged instead, where the post-mortem
 * reads it. */
const reportBackendFailure = (message: string, fileType: LogFileType): void => {
	if (backendService.isShuttingDown()) {
		logger.error(
			`Backend Error (not shown; the app is shutting down): ${message}`,
			fileType,
		);
		return;
	}
	dialog.showErrorBox("Backend Error", message);
};

/**
 * A launch that NAMED its backend, and cannot have it, says so and stops - it
 * never installs a runtime instead.
 *
 * WHY THERE IS NO FALLBACK HERE. The installer exists to produce a backend, so
 * using it to answer "the backend you named is not usable" would replace a
 * specific, diagnosable failure (wrong token, nothing listening, wrong port) with
 * several minutes of downloading and a different daemon at the end of it. For the
 * rig this switch exists for, that is worse than useless: the run would report
 * success while measuring a backend it never chose.
 *
 * WHY IT DOES NOT RAISE A DIALOG, unlike every other backend failure here. Two
 * reasons, and the first is a standing invariant:
 *   - `reportBackendFailure` above is this file's ONE native modal, and it is
 *     asserted to be the only one (`owned-serve-lifecycle.test.mjs`): a second
 *     `dialog.showErrorBox` is a modal that can park a quit again. This path has
 *     no business becoming the second.
 *   - The launches this switch exists for are headless, and a native error box has
 *     nobody to dismiss it there - it parks the main thread and leaves a process
 *     with no window and no exit, which is the state a rig reads as a hang rather
 *     than as a failure. A named line on stderr plus exit code 1 is the honest
 *     face of it for the person at a terminal and for the rig alike.
 */
const reportAttachFailure = (detail: string): void => {
	logger.error(`[attach] ${detail}`, LogFileType.BACKEND);
	console.error(`[attach] ${detail}`);
};

/*
 * The `[window-mode]` line that says what this process's window will do is
 * printed by the branch below that actually OWNS an instance, not here.
 *
 * Why it moved (UX review U1): `app.requestSingleInstanceLock` is taken a few
 * statements later, and a launch that loses it creates no window and never will.
 * Printing "window created and never shown" there — before the single-instance
 * question has even been asked — leaves the losing run with two lines that
 * disagree, and hides the one fact it needs: that its request went to the app
 * that already holds the profile, and what that app will do with it.
 */

/*
 * One line per raise, into the app's own log file, naming the trigger and what
 * the raise did (see `window-raise.ts`). The operator's report — "the app steals
 * my focus whenever a chat completes" — was unanswerable in production because
 * nothing recorded who had just raised the window; this is what makes the next
 * one attributable. `never` raises nothing and logs nothing, so a headless run
 * still leaves no trace by raising.
 *
 * THE ONE LINE THIS LOG CARRIES THAT IS NOT A RAISE is
 * `reportConversationReplaced`'s (`window-raise.ts`): under `never` a delivery
 * reaches the renderer and reports nothing at all while the panel still re-keys on
 * the session, so that line is the only account of a replacement having happened —
 * which is why it is written for EVERY delivery that replaces a conversation rather
 * than for the viewer's alone (UX round 1, U1/U2; round 2, U7).
 */
const reportRaise: RaiseReport = (line) => {
	logger.info(`[window-raise] ${line}`, LogFileType.BACKEND);
};

/**
 * What the LOSING launch prints, and the whole of it (UX review U1, and U5/U7 in
 * round 2).
 *
 * It created no window, so a `[window-mode]` line about a window would be a line
 * about something that does not exist. What a person or a rig can act on instead
 * is four facts: this run did not start, the app ALREADY OPEN is the instance
 * answering (with the profile path as the proof a rig needs), what that instance
 * will do with the request, and how to get a fresh instance of your own.
 *
 * The effect sentence is this process's OWN resolved mode, because that is the mode
 * it just handed over — and it stops short of promising anything now: a `headless`
 * request's conversation is delivered when the app has a window to deliver it to, not
 * when the request lands, which is what the mechanism can actually do (UX review
 * round 2, U5). WHICH window that is, said exactly (UX review round 2, U6): the one
 * already open, or — when that one is in use, and always when the app has none — the
 * next window the app CREATES, because a parked request is drained by a window's
 * creation and by nothing else.
 */
function describeForwardedLaunch(
	profile: string,
	session: string | null,
): string {
	/*
	 * THE CONVERSATION IT HANDED OVER IS NAMED (UX review round 3, U4). The id is
	 * the only thing that ties this sentence to a conversation, and without it a
	 * person reading their terminal cannot tell which one the app is about to open
	 * — or which one did not arrive. Named only when there is one: a launch that
	 * named nothing says so rather than leaving the reader to guess (`named no
	 * conversation`), because "no id" and "an id this line forgot" must not read
	 * alike (UX round 3, U3).
	 */
	const named =
		session === null ? null : `the conversation it named (${session})`;
	const handed =
		named === null ? "it named no conversation" : `${named} rides with it`;
	/*
	 * THE SESSION-LESS ARM IS NOT THE SAME PROMISE (review round 4, MINOR). The
	 * documented session-less agent launch (`pnpm app:headless`, and any second
	 * launch that names nothing) parks no conversation, so a sentence promising to
	 * open one — and quoting the queue's bound, which nothing is using — described a
	 * request that was never made. What is true there is that nothing is waiting to
	 * be opened and the mode's own promise about the window still holds; what is true
	 * on the named arm is unchanged, bound included, because that is where a
	 * conversation can be dropped.
	 */
	const effect =
		windowLaunch.show === "never"
			? named === null
				? `${handed}, so nothing is waiting to be opened, and it will not raise a window in the meantime`
				: `${handed}: the app will open it in the window it already has open, or in the next window it creates when that window is in use or there is none, and it will not raise a window in the meantime (up to ${PARKED_LAUNCH_LIMIT} conversations wait; an older one is dropped and logged)`
			: windowLaunch.show === "inactive"
				? `${handed}; the app may order its window forward without activating it`
				: `${handed}; the app will raise its window`;
	return `[second-instance] this launch did not start a window of its own: the app already open is the instance answering (profile: ${profile}), and this launch's window mode (${windowLaunch.mode}) was handed to it — ${effect}. Quit that app to start a fresh instance. Exiting.`;
}

/**
 * The raise plan a second launch's request maps to: the mode IT resolved, this
 * site's name for the log line, and who asked.
 *
 * A tiny adapter, but the site's name has to be applied HERE rather than inside
 * `openSessionInWindow`: that function is shared with the banner and viewer
 * requests, and naming the trigger there is what collapsed three different
 * causes into one line (review round 1, UX U2).
 */
const secondInstanceRequest = (request: SecondLaunchRequest): RaiseRequest => ({
	show: request.show,
	trigger: "second-instance",
	requester: request.requester ?? undefined,
});

/*
 * The renderer dev driver's opt-in, resolved here for the same reason the
 * window mode is: it is a fact about the LAUNCH, decided once, and a rig reads
 * it on stdout. Nothing is registered or exposed unless this says armed, so a
 * launch that did not ask for the driver has no `dev-driver-*` channel and no
 * bridge in the renderer at all — which is what
 * `node scripts/renderer-driver.mjs --gate-check` measures on a real boot
 * rather than trusting this comment. `src/main/dev-driver.ts` holds the rules
 * and `docs/agent-driver.md` is the contract for anyone using it.
 *
 * From `launchEnv`, for the reason given at the window mode above and measured
 * on real boots by `--gate-check`'s `.env` cases: the opt-in is a control
 * surface on a trusted process, so a `.env` in the working directory must not be
 * able to arm it, and an explicit `=0` at the shell must not be overridden by
 * one.
 */
const devDriverArming = resolveDevDriverArming({
	env: launchEnv,
	windowMode: windowLaunch.mode,
});
const devDriverLine = describeDevDriverArming(devDriverArming);
if (devDriverLine) console.log(devDriverLine);

/*
 * S1: the dev-driver STEP RUNNER's gate (`scripts/mac-proof-capture.mjs`), a
 * fact about the LAUNCH like the arming above and read from `launchEnv` for the
 * same reason (a checkout's `.env` cannot supply the script). Silent unless the
 * opt-in was given. The default-profile candidates are every name this app's
 * userData has been derived from: the running name, the product name the
 * packaged app uses, and the two unpackaged names (package `name`, Electron's
 * own default). A profile equal to, inside, or containing any of them refuses -
 * a script never runs against a profile the operator could be using.
 */
const devDriverScript = (() => {
	const realpathOrSelf = (path: string): string => {
		try {
			return realpathSync(path);
		} catch {
			return path;
		}
	};
	try {
		const appData = app.getPath("appData");
		return resolveDevDriverScript({
			env: launchEnv,
			armed: devDriverArming.armed,
			windowMode: windowLaunch.mode,
			userData: app.getPath("userData"),
			defaultUserData: [
				...new Set([
					app.getName(),
					"Local Operator",
					"local-operator-ui",
					"Electron",
				]),
			].map((name) => join(appData, name)),
			realpath: realpathOrSelf,
			// APFS is case-insensitive by default: compare folded there (R1-3).
			caseInsensitive: process.platform === "darwin",
		});
	} catch (error) {
		// A path Electron cannot answer is not a profile this gate can vouch for.
		return {
			honoured: false,
			scriptPath: null,
			refusal: launchEnv.LOCAL_OPERATOR_UI_DEV_DRIVER_SCRIPT
				? `the profile paths could not be read (${error instanceof Error ? error.message : String(error)})`
				: null,
		};
	}
})();
const devDriverScriptLine = describeDevDriverScript(devDriverScript);
if (devDriverScriptLine) console.log(devDriverScriptLine);

/** Whether the runner has started, so a recreated window never re-runs a script. */
let devDriverScriptStarted = false;

/**
 * S1: start the step runner on the FIRST main window, once its page loaded.
 *
 * Inert unless the gate passed: the early return is the whole function in every
 * ordinary launch, and the IPC listener is registered only past it, so a normal
 * run has no `dev-driver-script-*` channel (pinned by
 * `scripts/dev-driver-script-gate.test.mjs`). Results are accepted only from
 * this window's own main frame. A script that fails to parse, or a run that
 * ends (DONE or FAILED), quits through `endHeadlessRun` - the same bounded
 * terminal every other non-product run takes - so the harness never has to
 * kill a healthy app to finish.
 */
function startDevDriverScriptOnce(window: BrowserWindow): void {
	if (
		!devDriverScript.honoured ||
		!devDriverScript.scriptPath ||
		!devDriverArming.outDir ||
		devDriverScriptStarted
	)
		return;
	devDriverScriptStarted = true;
	const outDir = devDriverArming.outDir;
	let script: ReturnType<typeof parseDevDriverScript>;
	try {
		script = parseDevDriverScript(
			readFileSync(devDriverScript.scriptPath, "utf8"),
		);
	} catch (error) {
		console.log(
			`[dev-driver-script] refused: ${error instanceof Error ? error.message : String(error)}`,
		);
		endHeadlessRun("the dev-driver script was refused");
		return;
	}
	let nextId = 1;
	const pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	ipcMain.on(DEV_DRIVER_SCRIPT_RESULT, (event, message) => {
		if (
			window.isDestroyed() ||
			event.sender !== window.webContents ||
			event.senderFrame !== window.webContents.mainFrame
		)
			return;
		const id = (message as { id?: unknown })?.id;
		const waiter = typeof id === "number" ? pending.get(id) : undefined;
		if (!waiter) return;
		pending.delete(id as number);
		const result = message as { ok: boolean; value?: unknown; error?: string };
		if (result.ok) waiter.resolve(result.value);
		else waiter.reject(new Error(result.error ?? "the verb failed"));
	});
	const send = (verb: string, payload?: unknown): Promise<unknown> =>
		new Promise((resolve, reject) => {
			if (window.isDestroyed()) {
				reject(new Error("the window is gone"));
				return;
			}
			const id = nextId++;
			pending.set(id, { resolve, reject });
			window.webContents.send(DEV_DRIVER_SCRIPT_STEP, { id, verb, payload });
		});
	window.webContents.once("did-finish-load", () => {
		void runDevDriverScript(script, {
			verbs: async () => (await send("__verbs")) as string[],
			call: (verb, payload) => send(verb, payload),
			capture: async (label) =>
				(await send("__capture", { label })) as {
					path: string;
					pixels: { width: number; height: number };
				},
			mediaSourceId: () => window.getMediaSourceId(),
			windowFacts: () => ({
				visible: !window.isDestroyed() && window.isVisible(),
				focused: !window.isDestroyed() && window.isFocused(),
			}),
			outDir,
			ackExists: (path) => existsSync(path),
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
			now: () => Date.now(),
			log: (line) => console.log(line),
		}).then(({ ok }) =>
			endHeadlessRun(
				ok ? "the dev-driver script finished" : "the dev-driver script failed",
			),
		);
	});
}

/*
 * THE PAPERCLIP'S PICKER, REPLACED ONLY FOR AN ARMED DRIVER RUN. The queue is
 * emptied by the first `show-open-dialog` it answers, so one press stages the
 * paths this launch was told about and a second press opens the real dialog
 * again rather than replaying the first answer. Unarmed launches parse nothing:
 * an operator's own file dialog is never answered by a flag.
 */
const attachQueue = devDriverArming.armed
	? readAttachArguments(process.argv)
	: { paths: [], problems: [] };
for (const problem of attachQueue.problems)
	console.error(`[dev-driver] ${problem}`);
if (devDriverArming.armed && attachQueue.paths.length > 0)
	console.log(
		`[dev-driver] attach queue: ${attachQueue.paths.length} path(s) will answer the next file dialog`,
	);

/*
 * S1's address-overlay gate, resolved ONCE here for the same reason the window
 * mode and the dev driver are: it is a fact about the LAUNCH, decided before a
 * window or a host exists. It needs the exact opt-in AND the already-armed dev
 * driver AND `headless`; anything else refuses with a printed reason. Pure in
 * `browser/address-overlay.ts`, so its edges are asserted without an app.
 *
 * S3 adds one more opt-in (`…_VISIBLE=1`) on top of S1+S2: same pure function,
 * `packaged: app.isPackaged` so an installed build can never arm it, and the only
 * accepted mode becomes `inactive`. Nothing here re-derives those conditions; the
 * `visible` field is read by the launcher watch, the lifetime cap and the host.
 *
 * Nothing here reaches the product: an ordinary launch has no opt-in, so the
 * host receives no `addressOverlay` option, registers no probe channel and
 * creates no native child. The in-flow address editor and its list are untouched.
 */
const addressOverlayGate = resolveAddressOverlayGate({
	env: launchEnv,
	devDriverArmed: devDriverArming.armed,
	windowMode: windowLaunch.mode,
	packaged: app.isPackaged,
});
/**
 * S4b's product chrome, with no user-facing switch.
 *
 * DARWIN ONLY, and that is evidence rather than preference: every measured fact
 * about the native child is macOS (S1–S3; the Windows/Linux rows are BLOCKED),
 * so the other platforms keep the Tier 1 field-only popout. A probe launch wins:
 * when `addressOverlayGate.enabled`, the probe's own channels and child are the
 * ones wired, so an evidence run never shares a controller with the product.
 */
const addressOverlayProduct =
	process.platform === "darwin" && !addressOverlayGate.enabled;
if (addressOverlayProduct) {
	console.log(
		"[address-overlay] product chrome armed (darwin): permanent address row, native list child",
	);
}
if (addressOverlayGate.asked) {
	console.log(
		addressOverlayGate.enabled
			? addressOverlayGate.visible
				? "[address-overlay] ARMED (S3 VISIBLE probe, inactive window, 120 s cap, no product path)"
				: `[address-overlay] ARMED (S${addressOverlayGate.list ? "2 probe: mirror list" : "1 probe: native child"}, no product path)`
			: `[address-overlay] not armed: ${addressOverlayGate.reason}`,
	);
}

/*
 * The renderer's half of that decision, as `webPreferences` for whichever window
 * is created. Empty in an unarmed launch, so a normal run's window options are
 * the options they would have had: the preload reads this entry out of its own
 * `argv` and exposes `window.__loDevDriver` only when it is there, while main
 * independently registers the `dev-driver-*` channels only when armed. Spelled as
 * a spread rather than as `additionalArguments: []` so that "unarmed adds no
 * option at all" is literally true of the object, not merely equivalent.
 */
const devDriverWebPreferences =
	devDriverArming.armed && devDriverArming.outDir
		? {
				additionalArguments: [
					devDriverArgument(devDriverArming.outDir),
					// S1: the preload installs its step listener only when this is
					// present, i.e. only when the script gate above passed.
					...(devDriverScript.honoured ? [devDriverScriptArgument()] : []),
				],
			}
		: {};

/*
 * The renderer's half of the telemetry decision, ALWAYS written.
 *
 * WHY THIS ONE IS NOT CONDITIONAL, when the dev driver's entry above is. Even
 * though telemetry is now default-off (opt-in consent), the renderer's rule is
 * that silence is never read as "on", and an explicit entry on every window
 * keeps a future window path that forgot it from being indistinguishable from a
 * host that is not an app window at all. A function rather than a constant:
 * the answer is launch AND the user's current consent, which can change while
 * the app runs. Spelling the decision out on every window makes the renderer's
 * fail-closed default (`resolveTelemetryEnabled`: an explicit `true` from the
 * bridge AND a non-blank key in the build it made) safe to hold. The two words
 * are the whole vocabulary, and they live in `./telemetry-launch`, which the
 * preload reads back out of its own argv.
 *
 * The app's version rides beside it (`appVersionArguments`), for the renderer
 * to register as PostHog's `app_version` super property before its first
 * event: `app.getVersion()` is the same value the About panel and the updater
 * report, and argv is the only channel that reaches the renderer synchronously
 * — see `APP_VERSION_ARG` for why the async `get-app-version` IPC cannot. A
 * version without a version's shape is simply not written; the renderer then
 * registers nothing rather than a bogus value.
 */
function telemetryWebPreferences(): { additionalArguments: string[] } {
	return {
		additionalArguments: [
			// The EFFECTIVE answer at the moment the window is created (launch AND
			// consent); later changes reach the window over
			// `TELEMETRY_CONSENT_CHANGED_CHANNEL`.
			telemetryArgument(telemetryConsentState().effective),
			...appVersionArguments(app.getVersion()),
		],
	};
}

// Radient tokens and OAuth state used to live in an electron-store session
// file here. The backend AuthStore owns provider credentials now and the
// desktop bearer is process-scoped, so main keeps no credential store.

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
// Define mainWindow at a higher scope to be accessible in event handlers
let mainWindow: BrowserWindow | null = null;
// When a person last pressed something in it, for `ask-attest.ts`.
const recentUserInput = new RecentUserInput();
const askAnswers = new AskAnswerProver();
// A replacement Windows taskbar target needs a fresh native write, not a new
// unread observer. This callback never creates, presents or retains a window.
let refreshAppIconBadge = (): void => {};
let stopAppIconBadge = (): void => {};
let resumeAppIconBadge = (): void => {};

// Kept outside the quick-send availability gate: recording has its own window door.
const recordingShortcut = new RecordingShortcutCoordinator(
	process.env,
	process.platform,
	(message) =>
		logger.warn(`recording-shortcut: ${message}`, LogFileType.BACKEND),
);

/*
 * THE QWEN VOICE RIG (`./voice/qwen-voice.ts`): main owns both processes and
 * the speak guard. Module scope so `will-quit` can stop it by its recorded PIDs.
 * Built lazily from `app` paths, which exist from module load.
 */
const qwenPorts = resolveQwenPorts(process.env.LOP_QWEN_PORTS, app.isPackaged);
const qwenRigDir = process.env.LOP_QWEN_RIG_DIR || DEFAULT_QWEN_RIG_DIR;
const qwenStateDir = join(app.getPath("userData"), "qwen-voice");
/** Layers 1 and 3 share this one number (§9). */
const qwenMemBudgetBytes = qwenMemoryBudget(process.env);
/*
 * THE BRING-YOUR-OWN-KEY HALF (`./voice/byok-voice.ts`): the app's own voice
 * page hears, the daemon's ElevenLabs path transcribes and speaks. Built on
 * first use like the Gateway's page (`session.fromPartition` needs `app` ready),
 * and created only in a normal window, for the same reason: nobody is at a
 * headless run's screen, and the microphone prompt would land on the wrong
 * process.
 */
let byokPageInstance: ByokVoicePage | null = null;
/**
 * The person's voice level, held HERE until a page exists. The renderer pushes
 * it on mount, which is before voice is ever on; building the page (its session
 * partition and its permission handlers) for a number would make every launch
 * pay for a voice nobody started. The page takes it when it is created, and
 * again on every recreate (`ByokVoicePage` re-applies it on load).
 */
let byokVolumePercent = 100;
/** "Keep reading while I talk", held here the same way until a page exists. */
let byokKeepReading = false;
const byokPage = (): ByokVoicePage => {
	if (byokPageInstance === null) {
		byokPageInstance = createByokPage();
		if (byokVolumePercent !== 100)
			byokPageInstance.setVolume(byokVolumePercent);
		if (byokKeepReading) byokPageInstance.setKeepReading(byokKeepReading);
	}
	return byokPageInstance;
};
const createByokPage = (): ByokVoicePage => {
	return new ByokVoicePage({
		session: session.fromPartition(
			BYOK_VOICE_PARTITION,
		) as unknown as VoicePageSession,
		createView: (options) =>
			new WebContentsView(
				options as unknown as ConstructorParameters<typeof WebContentsView>[0],
			) as unknown as ByokPageView,
		rendererUrl: rendererDocumentUrl(),
		preloadPath: join(__dirname, "../preload/voice-page.js"),
		mediaAccess: {
			status: () => systemPreferences.getMediaAccessStatus("microphone"),
			ask: async () => systemPreferences.askForMediaAccess("microphone"),
		},
		log: (message) => logger.info(message, LogFileType.BACKEND),
		onStopped: (reason) => byokVoice.pageStopped(reason),
		onRestarted: () => byokVoice.pageRestarted(),
	});
};
const byokPagePort: ByokPagePort = voicePageAllowed(
	windowLaunch.mode,
	process.env,
)
	? {
			allowed: true,
			open: () => byokPage().open(),
			close: () => byokPageInstance?.close(),
			play: (message) => byokPageInstance?.play(message),
			stop: () => byokPageInstance?.stop(),
			setMuted: (muted) => byokPage().setMuted(muted),
			setVolume: (percent) => {
				byokVolumePercent = percent;
				byokPageInstance?.setVolume(percent);
			},
			setKeepReading: (on) => {
				byokKeepReading = on;
				byokPageInstance?.setKeepReading(on);
			},
			prepareMicrophone: (options) => byokPage().prepareMicrophone(options),
		}
	: {
			allowed: false,
			open: () => {},
			close: () => {},
			play: () => {},
			stop: () => {},
			setMuted: () => {},
			setVolume: () => {},
			setKeepReading: () => {},
			prepareMicrophone: async (_options) => "unknown",
		};
const byokVoice: ByokVoice = new ByokVoice({
	page: byokPagePort,
	media: (input, bytes) => backendService.requestDesktopMedia(input, bytes),
	toRenderer: (channel, payload) => {
		const window = mainWindow;
		if (!window || window.isDestroyed()) return false;
		window.webContents.send(channel, payload);
		return true;
	},
	report: (state) => qwenVoice.byokReport(state),
	log: (message) => logger.info(message, LogFileType.BACKEND),
});
/*
 * THE PAGE'S THREE VOICES UP, each admitted from the page's own contents only:
 * the main window's renderer (or anything else) cannot inject a take or a
 * progress report. `ByokVoice` validates each payload again.
 */
for (const [channel, handle] of [
	[VOICE_PAGE_CHANNELS.take, (p: unknown) => byokVoice.onTake(p)],
	[VOICE_PAGE_CHANNELS.vad, (p: unknown) => byokVoice.onVad(p)],
	[VOICE_PAGE_CHANNELS.progress, (p: unknown) => byokVoice.onProgress(p)],
] as const) {
	ipcMain.on(channel, (event, payload: unknown) => {
		if (byokPageInstance?.owns(event.sender)) handle(payload);
	});
}

const qwenVoice: QwenVoice = new QwenVoice({
	byok: byokVoice,
	gateway: new QwenGatewayHost(
		launcherPathFor(app.getAppPath(), process.resourcesPath, app.isPackaged),
		qwenRigDir,
		qwenPorts,
		join(qwenStateDir, "gateway"),
		(message) => qwenVoice.onGatewayMessage(message),
		(modulePath, args, options) => {
			const child = utilityProcess.fork(modulePath, args, {
				...options,
				serviceName: "Local Operator voice",
			});
			return {
				get pid() {
					return child.pid;
				},
				postMessage: (message) => child.postMessage(message),
				onMessage: (listener) => {
					child.on("message", listener);
				},
				onExit: (listener) => {
					child.on("exit", listener);
				},
				kill: () => child.kill(),
			};
		},
		(message) => logger.info(message, LogFileType.BACKEND),
		(detail) => qwenVoice.processExited("gateway", detail),
	),
	speech: new QwenSpeechProcess(
		s2sLauncherPathFor(app.getAppPath(), process.resourcesPath, app.isPackaged),
		qwenRigDir,
		qwenPorts,
		qwenStateDir,
		{
			log: (message) => logger.info(message, LogFileType.BACKEND),
			onUnexpectedExit: (detail) => qwenVoice.processExited("speech", detail),
			budgetBytes: qwenMemBudgetBytes,
			onBudgetExceeded: (limit) => qwenVoice.budgetExceeded(limit),
		},
	),
	toRenderer: (channel, payload) => {
		const window = mainWindow;
		if (!window || window.isDestroyed()) return false;
		window.webContents.send(channel, payload);
		return true;
	},
	/*
	 * THE HIDDEN VOICE PAGE (plan §1): Qwen's own WebUI in an unattached view,
	 * so no browser tab, no "Enable microphone" click and no permission prompt
	 * in someone else's browser. Agent-driven runs create no page - they must
	 * never cost a renderer for voice nobody is listening to.
	 *
	 * BUILT ON FIRST USE, not here: `session.fromPartition` is only valid after
	 * `app.whenReady()`, and this coordinator is constructed at module load. The
	 * first use is a start, which cannot happen before there is a window.
	 */
	page: (() => {
		/*
		 * NO PAGE OUTSIDE A NORMAL WINDOW (review R2): a headless or inactive run
		 * has nobody at the screen, and the OS microphone prompt would land on
		 * whatever process this launch belongs to - QA watched it sit unanswered
		 * for four minutes against the session host.
		 */
		if (!voicePageAllowed(windowLaunch.mode, process.env))
			return noQwenVoicePage();
		let page: QwenVoicePage | null = null;
		const instance = (): QwenVoicePage => {
			page ??= new QwenVoicePage({
				// The seams are structural subsets of Electron's Session and
				// WebContentsView; Electron's overloaded `on` is not assignable to
				// one signature, so the adapter casts once, here.
				session: session.fromPartition(
					QWEN_VOICE_PARTITION,
				) as unknown as VoicePageSession,
				createView: (options) =>
					new WebContentsView(
						options as unknown as ConstructorParameters<
							typeof WebContentsView
						>[0],
					) as unknown as VoicePageView,
				mediaAccess: {
					status: () => systemPreferences.getMediaAccessStatus("microphone"),
					ask: async () => systemPreferences.askForMediaAccess("microphone"),
				},
				gatewayOrigin: `http://127.0.0.1:${qwenPorts.gateway}`,
				devTools: process.env.LOP_QWEN_VOICE_DEBUG === "1",
				log: (message) => logger.info(message, LogFileType.BACKEND),
				onStopped: (reason) => qwenVoice.pageFailed(reason),
			});
			return page;
		};
		return {
			allowed: true,
			open: (url: string) => instance().open(url),
			close: () => page?.close(),
			/*
			 * NO PAGE IS CREATED FOR A MUTE: with none, the coordinator's own copy is
			 * re-applied when the page is first opened (`QwenVoice.openPage`).
			 */
			setMuted: (muted: boolean) => page?.setMuted(muted),
			// The options MUST cross: they carry the 5 s bound and `onSettled`. A
			// zero-argument lambda here dropped both, and the page fell back to
			// `timeoutMs ?? 0` - wait forever (QA round 2: 2m12s on "Starting
			// voice", no `mic` field ever reported).
			prepareMicrophone: async (options) =>
				instance().prepareMicrophone(options),
		};
	})(),
	log: (message) => logger.info(message, LogFileType.BACKEND),
});

/*
 * THE VOICE SWITCH, read synchronously before anything voice runs. Default OFF:
 * a fresh profile has no file, so nothing below is ever started for it.
 */
void qwenVoice.setEnabled(readQwenVoiceEnabled(app.getPath("userData")));

/**
 * A TERMINATING SIGNAL STOPS THE RIG FIRST (QA round 1, Q-3). Measured: `kill
 * -TERM` took the whole Electron group down in under 2 s, but the s2s group
 * (5.69 GB) survived with `s2s.json` still naming it - `before-quit`,
 * `will-quit` and `process.on("exit")` never ran, because the SIGTERM handler
 * below hands a signal with no quit under way back to Chromium.
 *
 * So the signal paths stop the rig themselves, synchronously, and clear the
 * record: nothing runs behind them to reap it. Idempotent (a second signal does
 * nothing).
 *
 * NOTHING HERE NEEDS A BOUND (review round 2, minor 2): `stopNow`/
 * `killNow` only issue signals, check group liveness and unlink the record -
 * all synchronous, no await and no child to wait on. The old 3 s `app.exit(1)`
 * timer was unreachable anyway (an unconditional `clearTimeout` ran before the
 * event loop could fire it), so it bounded nothing and made
 * `SIGNAL_STOP_BOUND_MS` look like a live guard; both are gone rather than
 * left as decoration.
 */
let signalStoppedVoice = false;
const stopVoiceOnTerminatingSignal = (signal: NodeJS.Signals): void => {
	if (signalStoppedVoice) return;
	signalStoppedVoice = true;
	logger.info(
		`Received ${signal}; stopping the voice rig before exit.`,
		LogFileType.BACKEND,
	);
	try {
		qwenVoice.stopNow(true);
	} catch (error) {
		logger.warn(
			`voice stop on ${signal} failed: ${error instanceof Error ? error.message : String(error)}`,
			LogFileType.BACKEND,
		);
	}
};

/**
 * The one-shot mount permits for supplement frames (turn-supplements memo §4.1,
 * lane U-b). Module scope because its two halves live in two places that must
 * agree: `createWindow` hands it to the navigation guard, and
 * `registerDesktopIPC` hands it to the arm channel the renderer calls before
 * mounting a frame. One instance per app — the main window and the mini view
 * are both the app's own documents, and a permit is URL-matched, not
 * window-matched.
 */
const supplementMounts = new SupplementFrameMounts();

/*
 * CUSTOM PRIVILEGED SCHEMES (`lo-supplement:` and `lo-favicon:`), registered at
 * module scope in ONE `protocol.registerSchemesAsPrivileged` call because
 * Electron accepts `registerSchemesAsPrivileged` only ONCE before `app.ready`.
 * Both handlers (`installSupplementProtocol` and `installFaviconProtocol`) are
 * installed in `whenReady` below before creating the first window.
 */
protocol.registerSchemesAsPrivileged([
	SUPPLEMENT_SCHEME_ENTRY,
	FAVICON_SCHEME_ENTRY,
]);

/*
 * The quick-send mini view and its registration (design D6/§G.1). Module scope
 * so `before-quit` can dispose them and `window-all-closed`'s platform contract
 * can still reach the window; all three are non-null only in a `normal`
 * launch, which is the design's whole gate (`hotkeysAllowed`).
 */
let miniView: MiniView | null = null;
let miniViewRegistrar: MiniViewRegistrar | null = null;
let computerHost: ComputerHostManager | null = null;
let quickSendWatcher: QuickSendWatcher | null = null;
let localConfigWatcher: QuickSendWatcher | null = null;

/*
 * The update service of the most recent window, kept here rather than in the
 * window's own scope for one reason: the two app-level decisions that need it
 * (`window-all-closed` below, and `before-quit`) run after the window's `closed`
 * handler has already disposed that service. Deliberately not nulled there - the
 * question "is an update installing" is about the machine, not about a window,
 * and it must still be answerable in the instant between the last window going
 * and the app deciding what to do about it. A new window replaces it.
 */
let activeUpdateService: UpdateService | null = null;
/**
 * The conversation this launch was asked to show, from `--open-session`.
 *
 * Read from argv at module load and applied to the FIRST window this process
 * creates, because that is the launch the click performed (`lop resume-click`'s
 * third rung spawns the app with the id). It reaches the renderer through
 * `webPreferences.additionalArguments` rather than through an IPC after the
 * load, so the renderer can paint THIS conversation in its first frame instead
 * of rehydrating the last one it had open and then swapping (B3).
 */
const launchTarget = readLaunchTarget(process.argv);
const launchSession =
	launchTarget.kind === "session" ? launchTarget.sessionId : null;
/**
 * Whether THIS launch asked for the catalogue rather than a conversation.
 *
 * A separate flag from `launchSession`'s absence, because the two are different
 * intents (review round 2, R2-1): no flag means "restore the last conversation",
 * and `--open-catalogue` means "open the list". The windowless half of a burst
 * digest's click is the case that needed the second one.
 */
const launchCatalogue = launchTarget.kind === "catalogue";

/**
 * The argv a renderer process is created with, resolved once for every caller.
 *
 * `{}` on an ordinary launch rather than an empty array: the preload parses a
 * flag out of argv, and a value it then has to decide means "no session" is a
 * second spelling of absence to keep in step.
 */
function launchArgumentFlags(
	initialSession: string | null,
	openCatalogue: boolean,
): { additionalArguments?: string[] } {
	if (initialSession) {
		return { additionalArguments: [`${OPEN_SESSION_FLAG}=${initialSession}`] };
	}
	if (openCatalogue) return { additionalArguments: [OPEN_CATALOGUE_FLAG] };
	return {};
}

/** Evaluate only after discovery, at actual window construction. launchEnv is
 * captured before dotenv; a checkout file must never activate this test seam.
 * realpath refuses missing directories and symlink escapes, including an argv
 * profile that Electron did not actually select. No scene means no path reads. */
function ownerAuditStartupArguments(): string[] {
	if (!launchEnv.LOCAL_OPERATOR_UI_DEV_DRIVER_SCENE) return [];
	let paths: Parameters<typeof resolveDevDriverStartupScene>[0]["paths"] = null;
	try {
		const requested = process.argv
			.find((arg) => arg.startsWith("--user-data-dir="))
			?.slice("--user-data-dir=".length);
		if (
			requested &&
			launchEnv.LOCAL_OPERATOR_UI_DEV_DRIVER_ROOT &&
			launchEnv.HOME &&
			launchEnv.LOCAL_OPERATOR_CONFIG_DIR &&
			process.env.HOME &&
			process.env.LOCAL_OPERATOR_CONFIG_DIR &&
			realpathSync(process.env.HOME) === realpathSync(launchEnv.HOME) &&
			realpathSync(process.env.LOCAL_OPERATOR_CONFIG_DIR) ===
				realpathSync(launchEnv.LOCAL_OPERATOR_CONFIG_DIR)
		) {
			paths = {
				root: realpathSync(launchEnv.LOCAL_OPERATOR_UI_DEV_DRIVER_ROOT),
				home: realpathSync(launchEnv.HOME),
				config: realpathSync(launchEnv.LOCAL_OPERATOR_CONFIG_DIR),
				requestedUserData: realpathSync(requested),
				actualUserData: realpathSync(app.getPath("userData")),
			};
		}
	} catch {
		/* Missing isolation is refusal, never an alternate launch path. */
	}
	const scene = resolveDevDriverStartupScene({
		env: launchEnv,
		armed: devDriverArming.armed,
		packaged: app.isPackaged,
		windowMode: windowLaunch.mode,
		backendManagerDisabled: process.env.VITE_DISABLE_BACKEND_MANAGER === "true",
		selectedBackendUrl: backendService.getBackendUrl(),
		paths,
	});
	return scene ? [devDriverSceneArgument(scene)] : [];
}

/**
 * Everything this app puts in a renderer process's argv, in one value.
 *
 * WHY IT EXISTS. There are three sources now — the conversation or catalogue a
 * window was created for (`launchArgumentFlags`), the dev driver's arming
 * entry, and the telemetry decision (`telemetryWebPreferences`, which is on
 * every window) — and all of them express themselves through the SAME
 * `webPreferences.additionalArguments` slot. Spreading them as separate entries
 * at the call site does not union them: a later spread overwrites the earlier
 * one's array, so an armed run that also names a session would carry one flag
 * and silently drop the other, with a well-formed window either way. This is the
 * one place that decides, so the sources can never disagree about who wins.
 *
 * Empty means `{}` and not `additionalArguments: []`, for the reason
 * `launchArgumentFlags` gives: "this launch adds no option at all" has to be
 * true of the object, not merely equivalent to it. With telemetry always
 * present that branch is unreachable from the call sites below, and it is kept
 * deliberately: this function's contract is "compose whatever applies", not
 * "there is always something".
 */
function rendererArgumentFlags(
	initialSession: string | null,
	openCatalogue: boolean,
	chromeMode: WindowChromeMode,
	glass: ResolvedLaunchGlass,
): { additionalArguments?: string[] } {
	const flags = [
		/*
		 * The chrome facts, and they are ALWAYS written - unlike the conversation or
		 * the dev driver's arming entry, which appear only when they apply. The
		 * renderer chooses between two incompatible layouts on this value, so a reader
		 * that had to infer it from an absent entry would be guessing; see
		 * `readWindowChromeArgument` for why the guess fails towards `native`.
		 */
		windowChromeArgumentFor(process.platform, chromeMode),
		/* The glass fact, ALWAYS written (`off` included) for the chrome entry's
		 * reason: the first paint's ground depends on it. */
		windowGlassArgument(glass.state, glass.scheme),
		...(launchArgumentFlags(initialSession, openCatalogue)
			.additionalArguments ?? []),
		...(devDriverWebPreferences.additionalArguments ?? []),
		...ownerAuditStartupArguments(),
		...telemetryWebPreferences().additionalArguments,
	];
	return flags.length > 0 ? { additionalArguments: flags } : {};
}

/**
 * A conversation a SECOND launch asked for before this process could open it.
 *
 * A second instance's `commandLine` can arrive while the first is still
 * starting — before `whenReady` has produced a window to send to — so the id is
 * parked here rather than dropped. Dropping it is precisely the class of silent
 * no-op the click path is being fixed for.
 *
 * The SHOW travels with it, and so does the trigger and the requester: the raise
 * that follows the delivery is the requester's to decide (`window-raise.ts`), and
 * a queued launch's decision cannot be re-derived later — by the time the queue
 * flushes, the argv and the payload it arrived with are gone. A `headless`
 * request in this state would otherwise create and present a window (review round
 * 1, MAJOR).
 */
/**
 * Requests PARKED because this app has no window and may not make one it can show.
 *
 * A QUEUE, not a slot (review round 2, MAJOR-1). With one slot, two `headless`
 * requests naming different conversations at a windowless app collapsed to the
 * last, and the first was in no log, no window and no later delivery — while its
 * losing launch had been told, in its own output, that the conversation would be
 * delivered. Every parked request waits now, and the next window drains them in
 * ARRIVAL ORDER: the first becomes that window's initial session (its first frame,
 * not a swap) and the rest are delivered to it once its renderer can hear them.
 *
 * WHO WINS WHEN A PARKED CONVERSATION MEETS A WINDOW OPENED FOR SOMETHING ELSE.
 * The request that CREATED the window, always: a catalogue click, a viewer
 * `resume_session`, a banner click or a person's launch that names a conversation
 * decides what that window opens, and every parked conversation is delivered to it
 * afterwards in arrival order. So the last parked conversation is what the operator
 * lands on, none is dropped, and parking never overrides the creator's intent and
 * never blocks a window some request needs now.
 */
export interface ParkedLaunch {
	session: string;
	request: RaiseRequest;
}

const parkedLaunches: ParkedLaunch[] = [];

/**
 * How many conversations may wait for a window at once.
 *
 * The queue is in-memory and unbounded otherwise, and an unbounded queue on a
 * long-lived app is a leak the operator pays for in memory to hold requests that
 * are, by now, stale (review round 3, NIT-3). The bound is generous against every
 * real shape of the burst it protects against — a scratch profile's worth of
 * agent launches arriving while the app has no window — and the OLDEST entry is
 * the one dropped, because the newest request is the one a person is most likely
 * still waiting on. Dropping is never silent: `reportParkedEvicted` names it, and
 * the bound is stated in AGENTS.md and in the losing launch's own sentence.
 */
const PARKED_LAUNCH_LIMIT = 16;

/**
 * Park a conversation for the next window, holding the bound above.
 *
 * `request` is the raise plan of the launch that asked, so the eventual delivery
 * raises as far as THAT launch allowed rather than as far as this process's plan
 * does — the whole point of the queue.
 *
 * `why` names WHICH rule parked it, because the two are different promises and one
 * line has to tell them apart: `unreachable` is a request that must not be shown
 * arriving where there is nothing to show it on, and `in-use` is a delivery that
 * would have taken the conversation the operator is working in. Both words go into
 * the queue identically — the reason only decides the line, so a park cannot be
 * half-applied. `reportParkedInUse` carries what the second one costs a caller.
 *
 * EVERY LINE ABOUT THIS ENTRY CARRIES THE ENTRY'S OWN PLAN (`request.show`), not
 * the `never` an ordinary park usually is: a second launch parked before the app
 * could answer it declared a mode for itself, and a log that prints `never` for a
 * `focus`-class request is the same inaccuracy the in-use path was given its own
 * plan argument to avoid (review round 1, MINOR-2).
 */
function parkLaunch(
	session: string,
	request: RaiseRequest,
	why: "unreachable" | "in-use" = "unreachable",
): void {
	parkedLaunches.push({ session, request });
	const parkLine = {
		trigger: request.trigger,
		requester: request.requester,
		report: reportRaise,
	};
	if (why === "in-use") reportParkedInUse(session, request.show, parkLine);
	else reportParked(session, parkLine, request.show);
	if (parkedLaunches.length <= PARKED_LAUNCH_LIMIT) return;
	const evicted = parkedLaunches.shift();
	if (evicted) {
		reportParkedEvicted(
			evicted.session,
			{
				trigger: evicted.request.trigger,
				requester: evicted.request.requester,
				report: reportRaise,
			},
			evicted.request.show,
		);
	}
}

/**
 * Deliver the parked conversations to a window, ONE AT A TIME, taking each out of
 * the queue only when its send has actually happened.
 *
 * WHY NOT A SPLICE UP FRONT (review round 3, MINOR-1 / QA round 3, Q-1). The
 * previous form emptied the queue into a single `did-finish-load` callback, so a
 * window that was closed — or whose renderer died — before that event took EVERY
 * claimed conversation with it: no line, no re-park, nothing left to open, while
 * each losing launch had been told the conversation is delivered by the next window
 * the app creates. The queue is the only place a conversation can wait for another window, so
 * an entry leaves it when the send happens and not when the window is created. If
 * the window dies first the entries are still in the queue and the log says so
 * (`reportParkedLeftWaiting`), so the operator's next window opens them.
 */
function claimParkedFor(
	window: BrowserWindow,
	deliver: (session: string, request: RaiseRequest) => void,
	painted?: ParkedLaunch,
): number {
	const claimed = parkedLaunches.slice(0, parkedLaunches.length);
	if (claimed.length === 0) return 0;
	window.webContents.once("did-finish-load", () => {
		for (const queued of claimed) {
			/*
			 * Still ours to deliver? A window that died can have had its claim
			 * superseded by another window that drained the same entry — delivering it
			 * twice would open the conversation twice, and the `includes` check is what
			 * makes "already delivered" and "still waiting" different states.
			 */
			const at = parkedLaunches.indexOf(queued);
			if (at === -1) continue;
			parkedLaunches.splice(at, 1);
			/*
			 * `painted` is the entry this window was CREATED for, and it is delivered
			 * like every other one — but not by `send`: the renderer was launched with
			 * it as its initial session, so this window's first frame IS the delivery,
			 * and sending it as well would open the conversation twice.
			 */
			if (queued !== painted) deliver(queued.session, queued.request);
			/*
			 * THE DELIVERED LINE FOLLOWS THE DELIVERY (QA round 1, Q-1 / review round 1,
			 * MAJOR-2). It used to be reported BEFORE `deliver` ran, which was sound only
			 * while `deliver` could not refuse: it can — the drain hands entries back to
			 * the gated `openSessionInWindow` — and the log then asserted
			 * `applied=delivered` for the same id it re-parked one line later with zero
			 * sends, so a conversation could be reported as arrived while it waited for
			 * yet another window. Reported after the send, the line is a statement about
			 * something that happened.
			 *
			 * `queued.request.show` rather than the `never` default, for the reason
			 * `parkLaunch` gives: one entry must not be described under two modes in one
			 * log.
			 */
			reportParkedDelivered(
				queued.session,
				{
					trigger: queued.request.trigger,
					requester: queued.request.requester,
					report: reportRaise,
				},
				queued.request.show,
			);
		}
	});
	window.once("closed", () => {
		/*
		 * PER ENTRY, each with its OWN requester (review round 4, NIT). One line naming
		 * several conversations could only borrow one requester's trigger, and "who
		 * asked for this one" is the whole question these lines exist to answer.
		 */
		for (const queued of claimed) {
			if (!parkedLaunches.includes(queued)) continue;
			// `queued.request.show` for the reason `parkLaunch` gives: this entry's own
			// plan, not the `never` an ordinary park usually is (review round 1, MINOR-2).
			reportParkedLeftWaiting(
				[queued.session],
				{
					trigger: queued.request.trigger,
					requester: queued.request.requester,
					report: reportRaise,
				},
				queued.request.show,
			);
		}
	});
	return claimed.length;
}

/**
 * This app's viewer record and control endpoint, created inside `whenReady`.
 *
 * Module scope so `will-quit` can clean them up: a record left behind
 * advertises a port nothing is listening on, which costs the next click its
 * whole dial timeout before it falls back to spawning a terminal. `null` means
 * the app never reached the point of creating them, not that a failure was
 * swallowed.
 */
let viewerRecord: ViewerRecordPublisher | null = null;
let viewerEndpoint: ViewerEndpoint | null = null;

/**
 * Open a conversation in a window, creating one if there is none. Assigned once
 * `whenReady` has the window-creation path in scope; `null` before that.
 */
let openConversationInWindow:
	| ((sessionId: string | null, request: RaiseRequest) => void)
	| null = null;

/**
 * Open this app's own window — the default view — for a request that arrived at
 * a windowless instance with nothing to deliver.
 *
 * The SAME SEAM AS `openConversationInWindow`, and for the same reason: the
 * window-creation path is defined inside `whenReady`, while the
 * `second-instance` handler lives at module scope. `null` before the app is
 * ready, where there is nothing to open yet — and the handler that would use it
 * cannot have fired, because the lock is taken at module scope and the app
 * creates its first window on the ready path.
 */
let openOwnWindow: ((request: RaiseRequest) => void) | null = null;

/**
 * Attach the browser host to a freshly created window. Assigned once
 * `whenReady` has the host's own state in scope; `null` before that.
 *
 * The SAME SEAM AS `openConversationInWindow` ABOVE, and for the same reason: the
 * host cannot start before the app is ready (it needs `app.getVersion()`,
 * `app.getPath("userData")` and the resolved renderer URL, all of which exist
 * only inside the ready callback), while the window is built by a module-scope
 * factory. Wiring it here rather than inside the factory's caller is what makes
 * R2-2 unconditional: every way a window comes into existence — a notification
 * click, a viewer resume, a second instance, the dock — goes through
 * `createWindow`, so none of them can forget the host (review round 3, R3-5).
 */
let attachBrowserHostToWindow: ((window: BrowserWindow) => void) | null = null;

/**
 * How long a click-created window may stay hidden waiting for the renderer to
 * report the conversation on screen.
 *
 * A BOUNDED fallback, not a timeout to tune: without it a renderer that never
 * reports (a crash loop, a backend that never answers the subscribe) would
 * strand a window the user cannot see and cannot close — strictly worse than
 * the flash the hold exists to prevent. 3 s is the launch-path budget the
 * design already names for "the app was not running", so a window shown by the
 * fallback still lands inside the target.
 */
const CONVERSATION_PAINT_FALLBACK_MS = 3_000;

/**
 * Windows whose first present is held until the renderer reports a specific
 * conversation on screen, keyed by window id.
 *
 * The report is the renderer's ordinary watch heartbeat (`desktop-watch-
 * heartbeat`, which names the conversation it is displaying) rather than a new
 * channel: that heartbeat already carries exactly this fact and is already sent
 * when the panel mounts, so a second signal would be a second thing that can
 * disagree with it.
 *
 * The REQUEST is stored with it, because the present that finally happens is
 * still the requester's to decide. A `headless` request that named a conversation
 * creates a window here, holds it, and must release it into nothing (review round
 * 1, MAJOR); by the time the release fires, the argv and the payload it arrived
 * with are gone, so the plan cannot be re-derived from them.
 */
const heldForConversation = new Map<
	number,
	{ session: string; timer: NodeJS.Timeout; request: RaiseRequest }
>();

/** Hold this window's first present until `session` is on screen. */
function holdPresentUntilConversation(
	window: BrowserWindow,
	session: string,
	request: RaiseRequest,
): void {
	const timer = setTimeout(() => {
		releaseHeldWindow(window.id);
	}, CONVERSATION_PAINT_FALLBACK_MS);
	timer.unref?.();
	heldForConversation.set(window.id, { session, timer, request });
}

/**
 * Show a window whose present was held, once its conversation is on screen.
 *
 * Idempotent, and answers whether it actually released one: both the renderer's
 * report and the fallback timer call it, and whichever arrives second must be a
 * no-op rather than a second `presentWindow`.
 */
function releaseHeldWindow(windowId: number): boolean {
	const held = heldForConversation.get(windowId);
	if (!held) return false;
	clearTimeout(held.timer);
	heldForConversation.delete(windowId);
	const window = BrowserWindow.fromId(windowId);
	if (window && !window.isDestroyed()) {
		/*
		 * The present is the REQUEST's, deferred until the conversation was on
		 * screen: the requester that created this window is what the line should
		 * name, and it is the requester's plan that decides whether anything comes
		 * forward at all — a `headless` request releases into nothing here.
		 */
		presentWindow(window, held.request.show, {
			trigger: held.request.trigger,
			requester: held.request.requester,
			report: reportRaise,
		});
	}
	return true;
}

/**
 * Release any window waiting for `session` to be reported on screen.
 *
 * Keyed on the CONVERSATION rather than on a window id, because that is what
 * the renderer reports: the heartbeat names the conversation it is displaying,
 * not the window it is running in. A held window for a different conversation
 * stays held until its own report or its fallback fires.
 */
function releaseHeldWindowFor(session: string): void {
	// EVERY window holding this conversation, not the first one found: the map is
	// keyed by window id and two windows can be waiting on the same conversation
	// (the notifier's comments describe exactly that case). Releasing one and
	// returning leaves the other to serve out the full fallback with its window
	// still off screen, which reads as a click that did nothing. The iteration is
	// safe against mutation because `releaseHeldWindow` deletes through the same
	// map, and Map iteration continues past a deletion.
	for (const [windowId, held] of heldForConversation) {
		if (held.session !== session) continue;
		releaseHeldWindow(windowId);
	}
}

// Define zoom functions for before-input-event, ensuring mainWindow is available
const zoomInFromEvent = () => {
	if (mainWindow) {
		const webContents = mainWindow.webContents;
		const currentZoom = webContents.getZoomFactor();
		webContents.setZoomFactor(currentZoom + 0.1);
	}
};

const zoomOutFromEvent = () => {
	if (mainWindow) {
		const webContents = mainWindow.webContents;
		const currentZoom = webContents.getZoomFactor();
		webContents.setZoomFactor(currentZoom - 0.1);
	}
};

const actualSizeFromEvent = () => {
	if (mainWindow) {
		mainWindow.webContents.setZoomFactor(1.0);
	}
};

// The quit state lives at the top of this file, beside the installer that can
// release it (`quitState`; `./quit-state` owns the contract): the handler below
// SETS it at the first `before-quit` entry, and every answer site reads it per
// request.

// --- Single Instance Lock ---
/*
 * THE WINDOW INTENT RIDES THE REQUEST THAT LOSES. `second-instance` hands the
 * winner the loser's argv and this payload; the loser's ENVIRONMENT never
 * crosses, and the documented agent launches put the mode there
 * (`pnpm app:headless` is `LOCAL_OPERATOR_UI_WINDOW_MODE=headless electron .`) —
 * so without this, an agent's deliberately invisible run was answered as an
 * ordinary launch and raised the operator's window (the defect this change
 * fixes, measured). `--window-mode` on the losing launch's command line is read
 * as well, for the launchers that drop the environment (`open --args`), and
 * `window-raise.ts` settles which of the two wins.
 *
 * `windowLaunch` is resolved above, at module load, which is what makes the
 * resolved MODE available here rather than a re-read of a mutated `process.env`.
 */
const gotTheLock = app.requestSingleInstanceLock(
	windowIntentPayload(windowLaunch.mode, {
		// What the winner's log line names when it acts on this request (UX U2).
		// Declared by this process about itself, so it is diagnostic only: nothing
		// here is ever decided from it.
		pid: process.pid,
		cwd: process.cwd(),
	}),
);

if (!gotTheLock) {
	logger.warn("Another instance is already running. Quitting this instance.");
	/*
	 * WHAT THE LOSING LAUNCH SAYS (UX review U1).
	 *
	 * Three facts, and nothing else: no window was created here, the request went
	 * to the app that holds the profile, and what that app will do with it. The
	 * effect is this process's OWN resolved mode, because that is the mode it just
	 * handed over — a run that asked for `headless` can be told, in its own output,
	 * that nothing will be raised on its behalf. Exit code 0 and a line that
	 * disagrees with itself was the previous answer to three different outcomes.
	 */
	console.log(
		describeForwardedLaunch(
			app.getPath("userData"),
			readSecondLaunchRequest({ commandLine: process.argv }).session,
		),
	);
	app.quit();
} else {
	// This process owns the instance, so the line describes a window that will
	// exist. Quiet in `normal`, where a reader needs nothing and the shipped app's
	// stdout stays clean; the smoke-test path returns from `whenReady` later and is
	// unaffected either way.
	if (windowLaunch.mode !== "normal") {
		console.log(`[window-mode] ${describeWindowLaunch(windowLaunch)}`);
	}
	app.on(
		"second-instance",
		(_event, commandLine, workingDirectory, additionalData) => {
			/*
			 * A second launch means "recreate, then navigate" (m2), not "raise whatever
			 * is there": the same queue the banner click uses, so the two cannot
			 * disagree about what a request to open a conversation does — and the same
			 * window-raise policy, applied to the REQUESTING launch's intent rather
			 * than to this process's own plan. See `window-raise.ts` for why that
			 * distinction is the whole fix.
			 */
			applySecondLaunch(
				readSecondLaunchRequest({
					commandLine,
					additionalData,
					workingDirectory,
				}),
				{
					window: mainWindow,
					/*
					 * Read PER REQUEST rather than captured once: this handler outlives every
					 * window, and the state is LIVE — set at each quit's first `before-quit`
					 * entry, released when the setup dialog declines to stop a run — so a
					 * request that arrives during a quit is refused instead of answered with
					 * a window the shutdown would take down, and a request after a CANCELLED
					 * quit is answered normally (`./quit-state` owns the transitions;
					 * `window-raise.ts` owns the refusal and its line).
					 */
					quitting: quitState.isQuitting(),
					/*
					 * #755: A REFUSED SECOND LAUNCH LEAVES A RECORD. The request that would have been
					 * refused whole is one the user made, so beside the refusal it is recorded and
					 * the quit's terminal completes it with one successor instance
					 * (`./relaunch-pending` owns the shape and the exactly-once rule). `commandLine`
					 * is THIS request's own, so what the successor replays cannot drift from what
					 * was refused, and the recorder's answer is what makes the refusal line say
					 * `reopen=deferred` (`window-raise.ts` owns the token).
					 */
					onRefusedWhileQuitting: (request) =>
						relaunchPending.record({
							kind: "second-instance",
							show: request.show,
							argv: commandLine,
						}),
					openConversation: openConversationInWindow
						? (session, request) =>
								openConversationInWindow?.(
									session,
									secondInstanceRequest(request),
								)
						: null,
					/*
					 * No window, and nothing to deliver to it: a request that may come forward
					 * opens the app's own window, exactly as the app's own launch does. It used
					 * to do nothing at all (`if (!target.window) return`), so the operator
					 * launching the app again while it ran saw nothing appear — and a
					 * conversation parked by a `headless` request was never opened by the
					 * launch that should have opened it. The window this creates consumes
					 * whatever is parked as its initial session.
					 */
					openWindow: openOwnWindow
						? (request) => openOwnWindow?.(secondInstanceRequest(request))
						: null,
					// Parked, not dropped: a second instance can arrive while the first is
					// still starting, and a discarded id is a click that silently did
					// nothing — the defect this path exists to remove. The request is parked
					// WITH it, so the flush cannot re-derive it from argv that is gone, and
					// the queue holds EVERY parked request rather than the last one
					// (review round 2, MAJOR-1).
					queue: (session, request) => {
						parkLaunch(session, secondInstanceRequest(request));
					},
					report: reportRaise,
				},
			);

			// Backend-owned OAuth completes on the backend's loopback callback;
			// the legacy radient:// deep link is no longer consumed here.
			void commandLine;
		},
	);
}

app
	.whenReady()
	.then(async () => {
		// Set app user model id for windows
		electronApp.setAppUserModelId("com.local-operator");

		// Set the process-wide fallback UA BEFORE any session, window, or view
		// exists so SharedWorker and ServiceWorker contexts inherit the reduced
		// Chrome-shaped UA instead of Electron's default (which carries Electron/
		// and the app name).
		app.userAgentFallback = browserUserAgent();

		/*
		 * SESSION-LEVEL GUARDS, installed once before any window exists (UI
		 * security lane U-a). The default session is shared by the main window, the
		 * Quick send mini view and every iframe they host, so a policy set here
		 * covers the canvas preview's frame too - and the console capture window,
		 * which is created with NO `partition` (`console/capture.ts`), so these
		 * handlers DO apply to it; it is not one of the trusted renderers, so any
		 * capability it ever asked for would be refused, and nothing in that module
		 * asks today (round-2 R-5). The driven browser uses its own partition,
		 * where `browser/profile.ts` installs the same pair.
		 *
		 * - permissions: deny by default (Electron otherwise approves EVERYTHING,
		 *   for any frame), granting only what the app's own documents use.
		 * - the backend's static serve family gets a CSP and nosniff on its
		 *   RESPONSE, because the daemon serves it bare and that module is another
		 *   repository's.
		 * - downloads: deny by default (security review S-4) - an unhandled
		 *   `will-download` runs the save routine, so without this any script that
		 *   reaches an app document could start a download; the app's own export
		 *   blobs are the one class kept (they keep the ordinary save dialog).
		 */
		guardPermissions(session.defaultSession, trustedRendererDocuments, (m) =>
			logger.warn(m, LogFileType.BACKEND),
		);
		guardPreviewResponses(session.defaultSession);
		guardDownloads(session.defaultSession, trustedRendererDocuments, (m) =>
			logger.warn(m, LogFileType.BACKEND),
		);

		// Smoke-test hook for the npx sanity check in CI. Reaching this point
		// proves what the old check only assumed: the main bundle actually loaded
		// and executed under the resolved Electron. Issue #88 shipped because the
		// bundle died at require time with cachedDataRejected while the node
		// wrapper stayed alive, so a liveness probe on the wrapper pid saw nothing
		// wrong. Quit immediately: the check wants the signal, not a window, and
		// on a headless runner there is nobody to close one.
		// The version rides on the SAME line as the marker on purpose. The smoke
		// test decides the moment it can, so a version printed on a second line
		// could still be in flight when the marker is matched; one line means the
		// check either has both facts or has neither.
		if (process.env.LOCAL_OPERATOR_UI_SMOKE_TEST === "true") {
			console.log(
				`LOCAL_OPERATOR_UI_READY electron=${process.versions.electron}`,
			);
			app.exit(0);
			return;
		}

		/*
		 * A launch whose attach pair is broken stops HERE, before discovery, before
		 * any window and long before the installer.
		 *
		 * WHY SO EARLY. Half an attach pair is not a degraded attach and it is not an
		 * absent one: nothing downstream can tell the difference between "this rig
		 * forgot the token" and "this machine has no backend", so discovery would
		 * find nothing, `start()` would find it may not spawn, and the next branch is
		 * the installer - which is exactly the silent substitution the switch
		 * forbids. Naming the missing half at the top of the launch is the only place
		 * the two are still distinguishable.
		 */
		if (backendAttach.kind === "incomplete") {
			reportAttachFailure(backendAttach.detail);
			app.exit(1);
			return;
		}

		/*
		 * A launch that finds its own install still running gets out of the way.
		 *
		 * WHY IT IS THIS EARLY, AND WHAT IT SAVES. An install four minutes into its
		 * work was aborted on 2026-09-18 (`Aborting update attempt because there are 1
		 * running instances of the target app`, `SQRLInstallerErrorDomain Code=-9`)
		 * because the app was open while it was installing: ShipIt asks whether any
		 * instance of the target app is running as its LAST check before the swap, so
		 * any instance at all spends the whole wait. Building a window and starting a
		 * backend is what makes an instance; a process that only has to raise one
		 * banner and quit is not one for the two seconds it lives, and nothing below
		 * here is started for it - no menu, no backend, no browser host, no window.
		 *
		 * WHAT IT DOES NOT TOUCH. The marker, the install's launchd job and the
		 * staging tree are left exactly as they are, because they are the install's
		 * and its own watchdog is what completes it; a marker that is stale, or one
		 * whose job is gone, is not this path at all and opens normally so recovery
		 * can explain what happened; and the notice's promise that the app returns is
		 * kept by the same watchdog ensure every other quit path uses, which happens
		 * before this process stops being able to make it.
		 *
		 * The decision and its bounds are `holdLaunchForLiveInstall` in
		 * `update-service.ts`; this is only the place in the launch that acts on it.
		 */
		if (
			holdLaunchForLiveInstall({
				log: (message) => logger.info(message, LogFileType.UPDATE_SERVICE),
			})
		) {
			return;
		}

		/*
		 * THE MAIN PROCESS'S OWN LOCALE SOURCE (agent review round 1, R1-1).
		 *
		 * The banners this process raises are keyed copy now, so the process has to
		 * know the language - and the only authoritative source is the backend
		 * `language` setting, which is read through the SAME configured transport the
		 * renderer's capabilities query uses. Priming the DEVICE reading here is the
		 * RFC's pre-connection rule: a notification raised before the first
		 * capabilities answer speaks the OS's language, not English. Refreshes are
		 * wired below (backend ready, the feed's config frame, and an accepted
		 * settings write), and each one re-reads instead of trusting a pushed value.
		 *
		 * Placed after the launch hold deliberately: that path has already applied
		 * its own marker/device reading and is about to exit, so it pays for
		 * nothing here.
		 */
		const mainLocale = createMainLocale({
			app,
			request: (request) => backendService.requestDesktop(request),
			log: (message) => logger.info(message, LogFileType.BACKEND),
		});
		mainLocale.applyDevice();

		/*
		 * The app's own menu, installed BEFORE THIS HANDLER AWAITS ANYTHING.
		 *
		 * Why the position is load-bearing rather than tidy (code review round 1,
		 * F1): until this runs, Electron's DEFAULT application menu is live, and its
		 * first item is `About Electron` carrying Electron's own `about` role - a
		 * click with no handler of ours in the path, so the window mode cannot
		 * suppress it and a `headless` run has an un-gated About item for as long as
		 * this install has not happened. It used to sit below the backend startup in
		 * this handler, which is seconds of an agent-triggerable panel for every
		 * launch that has to install or reach a backend.
		 *
		 * Nothing below is needed to build it: the template reads `app.name`,
		 * `process.env.ELECTRON_RENDERER_URL` and the module-level `mainWindow`
		 * (through handlers that check it at click time), all of which exist here.
		 * It sits after the smoke-test branch above on purpose - that path exits the
		 * process immediately and wants no menu - and still before any `await` in
		 * this handler.
		 */
		configureAboutPanel();
		createApplicationMenu();
		/*
		 * REBUILD THE MENU WHEN THE LANGUAGE MOVES. Electron installs one menu object
		 * for the whole app, so a label resolved at build time keeps that language
		 * until the template is rebuilt. `subscribeLocale` fires only on a real
		 * CHANGE (`src/i18n/locale.ts` notifies nothing for a repeated identical
		 * answer), so a re-read that agrees does not rebuild the menu under a click.
		 *
		 * The trigger is the main process's own locale mirror, which is the same
		 * value `t()` renders here: a subscription to anything else would rebuild the
		 * menu in a language the next label lookup does not agree with.
		 */
		subscribeLocale(createApplicationMenu);

		/*
		 * A headless run does not outlive the process that launched it.
		 *
		 * The window is never shown and macOS keeps a windowless app alive, so an
		 * app whose harness died has nothing that would ever end it: one survivor per
		 * boot, each holding its memory and a Dock tile. Measured on this repo, a QA
		 * round's 13 boots left 13 survivors, all reparented to launchd, one of them
		 * still answering on its debugging port. `resolveLauncherWatchPlan` decides
		 * whether this run is launcher-bound at all (only `headless` with a real
		 * launcher is); the reason is printed either way, so a rig reads the policy
		 * rather than inferring it from the mode. Read from `launchEnv` for the reason
		 * the window mode above is: the `LOCAL_OPERATOR_UI_HEADLESS_KEEP_ALIVE`
		 * opt-out is a fact about the LAUNCH, so a `.env` in the checkout must not be
		 * able to make a run outlive the harness that started it.
		 */
		const launcher = resolveLauncherWatchPlan({
			mode: windowLaunch.mode,
			launcherPid: process.ppid,
			env: launchEnv,
			// S3 only: the one visible run nobody is watching still must not
			// outlive its launcher. False for every product launch.
			// The S1 step runner too: an `inactive` scripted run is a visible
			// window nobody is at, so it is launcher-bound and capped (below).
			boundedVisibleProbe:
				addressOverlayGate.visible || devDriverScript.honoured,
		});
		logger.info(`[window-mode] ${launcher.reason}`, LogFileType.BACKEND);
		if (windowLaunch.mode !== "normal") {
			console.log(`[window-mode] ${launcher.reason}`);
		}
		if (launcher.watch && launcher.launcherPid !== null) {
			launcherWatch = startLauncherWatch({
				launcherPid: launcher.launcherPid,
				intervalMs: LAUNCHER_POLL_INTERVAL_MS,
				isAlive: isProcessAlive,
				parentPid: () => process.ppid,
				onLauncherGone: ({ message, detail }) =>
					endHeadlessRun(message, detail),
			});
		}
		/*
		 * S3's hard cap. The launcher watch above covers the harness dying; this
		 * covers the harness hanging, the operator walking away, and any path where
		 * the visible probe's own reaping fails. It is deliberately the same
		 * `endHeadlessRun` terminal every other non-product run takes — a bounded quit
		 * with a deadline underneath it — rather than a bare `app.exit`, so the overlay
		 * and the pages are disposed in their normal order first. `unref()`
		 * because the cap must never be the reason a process is alive.
		 */
		if (addressOverlayGate.visible) {
			const cap = setTimeout(() => {
				endHeadlessRun(
					`the visible address-overlay probe reached its ${ADDRESS_OVERLAY_VISIBLE_MAX_MS / 1000} s cap`,
				);
			}, ADDRESS_OVERLAY_VISIBLE_MAX_MS);
			cap.unref();
			console.log(
				`[address-overlay] visible probe cap: ${ADDRESS_OVERLAY_VISIBLE_MAX_MS / 1000} s from launch`,
			);
		}
		/*
		 * S1's hard cap, the scripted run's twin of the probe cap above: the
		 * launcher watch covers a harness that died, this covers one that hung.
		 * Same bounded terminal, same `unref()`.
		 */
		if (devDriverScript.honoured) {
			const scriptCap = setTimeout(() => {
				endHeadlessRun(
					`the dev-driver script reached its ${DEV_DRIVER_SCRIPT_CAP_MS / 1000} s cap`,
				);
			}, DEV_DRIVER_SCRIPT_CAP_MS);
			scriptCap.unref();
		}
		if (
			windowLaunch.mode === "headless" ||
			addressOverlayGate.visible ||
			devDriverScript.honoured
		) {
			/*
			 * A signal is the case the graceful path does NOT reach on its own.
			 * Chromium's SIGTERM shutdown closes the window and then leaves the
			 * process up (macOS keeps a windowless app), and an app-initiated quit
			 * emits no `window-all-closed` at all — measured, SIGTERM to a booted
			 * headless app left it alive at 45 s and 70 s, with the quit never
			 * completing and the `will-quit` failsafe never reached. Handling the
			 * signal here turns it into the same bounded exit every other path gets
			 * and is also what makes Ctrl-C in a terminal end `pnpm dev:headless`.
			 */
			for (const signal of ["SIGTERM", "SIGINT"] as const) {
				process.on(signal, () => endHeadlessRun(`received ${signal}`));
			}
		}
		if (
			windowLaunch.mode !== "headless" &&
			!addressOverlayGate.visible &&
			!devDriverScript.honoured
		) {
			/*
			 * SIGTERM DURING A QUIT IS A CONTRACT, NOT A SURPRISE (2026-10-11).
			 *
			 * The installer's spawner (`src/main/update-shipit.ts`) asks a wedged
			 * app to go with SIGTERM after its first grace, and the incident's own
			 * resolve was exactly that signal by hand: `kill -TERM 81333` and
			 * ShipIt exec'd 0.4 s later. That signal deserves a deterministic,
			 * logged exit rather than whatever the platform happens to do with a
			 * windowless Electron: measured on this repo, Chromium's SIGTERM
			 * shutdown CLOSES THE WINDOWS AND LEAVES THE PROCESS UP, which is once
			 * more the silence this change exists to end. The exit is 0, because
			 * the quit the user asked for is completing rather than failing - and
			 * `scheduleReopenAtQuitTerminal` completes a recorded reopen, standing
			 * down when the update lane's own watchdog owns the relaunch.
			 *
			 * GATED ON `quitState.isQuitting()`, deliberately. A TERM with NO quit
			 * under way is not reinterpreted here: the handler removes itself and
			 * re-raises, handing the signal back to the disposition it had before
			 * the handler existed (Electron's own shutdown, or the process
			 * default) - a person's `kill` keeps meaning exactly what it meant.
			 * The headless modes keep the handlers above, which own SIGINT too;
			 * this one is SIGTERM only because it is the escalator's signal.
			 * `scripts/launcher-watch.test.mjs` pins the gate. S3's visible probe is
			 * excluded from this handler on purpose: it already registers the direct
			 * handlers above (same lifetime contract as headless, plus its cap), and
			 * registering both would let this one re-raise TERM into the handler that
			 * just took it.
			 */
			const onSigtermDuringQuit = () => {
				if (!quitState.isQuitting()) {
					/*
					 * Not ours: restore the previous disposition by removing this
					 * listener and re-raising. libuv restores the saved sigaction
					 * when the last listener for a signal goes, so the re-raise
					 * reaches whatever handled TERM before this block did.
					 *
					 * THE RIG IS STOPPED HERE, BEFORE THE HAND-OFF (QA round 1,
					 * Q-3): Chromium's shutdown runs no quit path, so this is the
					 * only chance to take the 5.7 GB s2s group with us.
					 */
					stopVoiceOnTerminatingSignal("SIGTERM");
					process.removeListener("SIGTERM", onSigtermDuringQuit);
					process.kill(process.pid, "SIGTERM");
					return;
				}
				logger.info(
					"Received SIGTERM during a quit; exiting so the quit reaches its terminal (an update installer may be waiting on this pid).",
					LogFileType.BACKEND,
				);
				scheduleReopenAtQuitTerminal();
				app.exit(0);
			};
			process.on("SIGTERM", onSigtermDuringQuit);
			/*
			 * Ctrl-C in the dev terminal is the same class of exit: Chromium runs
			 * no quit path for SIGINT either, so the rig is stopped here and the
			 * signal then re-raised to its previous disposition.
			 */
			const onSigint = () => {
				stopVoiceOnTerminatingSignal("SIGINT");
				process.removeListener("SIGINT", onSigint);
				process.kill(process.pid, "SIGINT");
			};
			process.on("SIGINT", onSigint);
		}

		// F12 toggles DevTools in development only. Not the toolkit's
		// `optimizer.watchWindowShortcuts`: it also cancels Ctrl+R in packaged
		// builds and Cmd/Ctrl+minus by default, so the Console never saw reverse
		// search and Zoom Out never fired (#1085).
		app.on("browser-window-created", (_, window) => {
			// Update relaunch can detach Dock participation after startup. Healing
			// on real window events never shows/focuses a window of its own.
			window.on("show", () => refreshAppIconBadge());
			window.webContents.on("before-input-event", (event, input) => {
				if (!shouldToggleDevTools(input, is.dev)) return;
				event.preventDefault();
				const { webContents } = window;
				if (webContents.isDevToolsOpened()) webContents.closeDevTools();
				else webContents.openDevTools({ mode: "undocked" });
			});
		});

		// One guarded sender for every main-process caller, so a read receipt
		// requires a genuinely foreground window no matter which path emits it.
		// The notifier holds its own reference to this sender, so guarding only
		// the renderer IPC entry would leave that path ungated.
		// LauncherEntry needs the installed desktop identity, not a made-up count
		// or a promise that every Linux desktop supports this protocol.
		const desktopName = process.env.CHROME_DESKTOP;
		const desktopIdentity =
			process.platform === "linux" &&
			typeof desktopName === "string" &&
			/^[A-Za-z0-9_.-]+\.desktop$/.test(desktopName) &&
			[
				process.env.XDG_DATA_HOME || join(app.getPath("home"), ".local/share"),
				...(process.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share")
					.split(":")
					.filter((root) => root.startsWith("/")),
			].some((root) => existsSync(join(root, "applications", desktopName)));
		if (desktopIdentity && desktopName) app.setDesktopName(desktopName);
		const nativeBadge = createAppIconBadge<NativeImage>({
			platform: process.platform,
			setDockBadge: (label) => {
				if (!app.dock) throw new Error("Dock unavailable");
				app.dock.setBadge(label);
			},
			setOverlayIcon: (image, description) => {
				if (!mainWindow || mainWindow.isDestroyed())
					throw new Error("Taskbar target unavailable");
				mainWindow.setOverlayIcon(image, description);
			},
			createOverlayImage: (label) =>
				nativeImage.createFromBitmap(appIconBadgeBitmap(label), {
					width: 16,
					height: 16,
					scaleFactor: 1,
				}),
			setBadgeCount: (count) => app.setBadgeCount(count),
			linuxDesktopIdentity: desktopIdentity,
			describe: ({ unreadCount, pending }) =>
				pending
					? unreadCount > 0
						? t("ui.nativeBadge.attentionPending", { count: unreadCount })
						: t("ui.nativeBadge.pending")
					: t("ui.nativeBadge.attention", { count: unreadCount }),
		});
		// Headless hides the Dock tile: hosted scene evidence reads the real
		// Dock API through CDP, not Dock pixels. This opt-in exposes only the
		// adapter's last projection, never a mutation or acknowledgement port.
		if (
			process.env.LOCAL_OPERATOR_UI_APP_ICON_BADGE_SCENE === "1" &&
			process.env.CI === "true" &&
			process.env.GITHUB_ACTIONS === "true" &&
			process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
			process.platform === "darwin" &&
			!app.isPackaged &&
			windowLaunch.show === "never"
		) {
			const sceneGlobal = globalThis as typeof globalThis & {
				__lopAppIconBadgeSceneRead?: typeof nativeBadge.readForScene;
			};
			sceneGlobal.__lopAppIconBadgeSceneRead = () => nativeBadge.readForScene();
		}
		if (process.platform === "darwin") {
			logger.info(
				"[app-badge] notificationAuthorization=unknown (no supported Electron badge permission query)",
				LogFileType.BACKEND,
			);
		}
		let lastBadgeLog: string | undefined;
		const publishBadge = (
			snapshot: { unreadCount: number; pending: boolean },
			enabled?: boolean,
			reassert = true,
		) => {
			// Keep the existing headless guard in the one Dock policy helper.
			// setBadge alone succeeds even with no running tile after ShipIt.
			if (reassert) reassertDockParticipation();
			nativeBadge.update(snapshot, enabled);
			const state = nativeBadge.readForScene();
			// isVisible reports regular activation policy, not painted Dock pixels
			// or notification authorization. Read after the gated show decision;
			// an asynchronous repair can still report accessory until it completes.
			const policy =
				process.platform === "darwin" && app.dock
					? app.dock.isVisible()
						? "regular"
						: "accessory"
					: "unavailable";
			const label =
				process.platform === "darwin" && app.dock
					? app.dock.getBadge()
					: "platform-native";
			const line = `[app-badge] label=${label} count=${state.unreadCount} pending=${state.pending} policy=${policy} enabled=${enabled !== false}`;
			if (line !== lastBadgeLog) {
				lastBadgeLog = line;
				logger.info(line, LogFileType.BACKEND);
			}
		};
		const appAttention = new AppAttentionService({
			request: (input) => backendService.requestDesktop(input),
			supportsUnreadEvents: desktopRequestSchema.safeParse({
				op: "team_bridge.unread.events",
				after: "0",
				wait: 20,
			}).success,
			publish: publishBadge,
			clear: () => {
				// Quit/reset clears must never request Dock activation-policy repair.
				publishBadge({ unreadCount: 0, pending: false }, undefined, false);
				nativeBadge.reset();
			},
			// Fire-and-forget: the sign-out must not wait on a directory sweep. A delete that
			// fails is retried by the next `clear()` and otherwise waits for the NEXT LAUNCH:
			// this process reaps orphaned files in `open()` and in every `clearLocked()`, and
			// nowhere else (review round 1, F-4; corrected in round 2). Both caches are
			// constructed just below this statement — see why there, beside those
			// constructions — and these closures only reach them when a transition actually
			// fires, which is after this synchronous block has finished.
			principalChanged: () => {
				// `fence()`, not `clear()`, for both caches and for the same reason: the
				// transition drops everything only once this process has confirmed a principal,
				// so the `null -> <account>` report every launch produces does not delete a cache
				// the feature exists to keep.
				void linkPreviewArtifacts.fence();
				void teamBridgeImages.fence();
			},
			/*
			 * THE SAME PRINCIPAL, AS A STATE RATHER THAN ONLY AS AN EVENT.
			 *
			 * `principalChanged` above is fired from one witness (`observeResponse`), so it
			 * never fires for a principal that changed while this process was closed, and
			 * it fires spuriously at every launch. This port carries the answer instead:
			 * fired from a renderer status AND from the reconcile poll, it lets the image
			 * cache bind its bytes to the principal the app can actually see, and drop
			 * them when that is a different account or a verified sign-out.
			 */
			principalResolved: (accountId) => {
				void linkPreviewArtifacts.bind(accountId);
				void teamBridgeImages.bind(accountId);
			},
		});
		/*
		 * LINK PREVIEWS' BYTE CACHE — built BELOW the attention service, deliberately.
		 *
		 * WHY NOT ABOVE IT, where it reads more naturally: `scripts/app-icon-badge.test.mjs`
		 * slices this file from `const publishBadge =` to `const appAttention =` and
		 * evaluates that region through `new Function` with an explicit name list.
		 * A construction inside that region fails there with `ReferenceError:
		 * LinkPreviewArtifactCache is not defined` — a real regression in a test this
		 * change does not own (QA round 2, Q-2), so the cache is built here instead.
		 * The port above is outside that region and only reaches this binding when a
		 * principal transition actually fires, which cannot happen before this
		 * synchronous block finishes.
		 *
		 * WHAT IT IS FOR. It holds third-party image BYTES for 24 h, and a sign-out or
		 * account switch must not leave the departing account's images on disk — so it
		 * consumes BOTH principal ports above, exactly as the Team Bridge image cache
		 * does: `principalResolved` binds it to the account the app can see (same keeps,
		 * different drops, a verified sign-out drops), `principalChanged` drops it at the
		 * transition. A per-entry account fingerprint already stops a replayed id being
		 * served under another receipt (see `link-preview/artifact-cache.ts`); this is
		 * the other half: the bytes stop existing.
		 *
		 * WHAT MAIN DOES NOT DO HERE, because the next reader will be tempted: it does
		 * not fetch, parse, or validate any remote document. Issues with a preview
		 * (dial-tone page, private host, disabled feature) belong to core's routes; main
		 * only forwards and keeps the bytes.
		 *
		 * OPENED IN THE BACKGROUND: `open()` ensures the directory, reads the index and
		 * sweeps once, and until it settles every lookup is a miss and every store is a
		 * no-op — a cold cache, not an error. Blocking the window on a directory scan to
		 * save one image download would trade the first paint for it.
		 */
		const linkPreviewArtifacts = new LinkPreviewArtifactCache({
			// The documented home: <userData>/cache/link-previews, one file per
			// artifact id with an `index.json` beside them.
			dir: join(app.getPath("userData"), "cache", "link-previews"),
		});
		void linkPreviewArtifacts.open().catch(() => {});
		/*
		 * TEAM BRIDGE MESSAGE IMAGES' BYTE CACHE — built here, for the same two reasons
		 * the link-preview cache is: this region is outside the slice
		 * `scripts/app-icon-badge.test.mjs` evaluates (see the note above), and a cache
		 * needs `app.getPath("userData")`, which only exists once the app is ready.
		 *
		 * WHAT IT IS FOR. Entering a channel re-downloaded every visible image and
		 * nothing survived a restart. This holds the bytes behind one
		 * `team_bridge.attachment` receipt for seven days, bounded, and is consulted by
		 * the media relay before it fetches — same request, same bearer, same route, no
		 * new IPC op and no renderer contract change. It does NOT park blob URLs: the
		 * network cost goes, the IPC cost stays (`team-bridge-image-cache.ts` states
		 * that decision where the next reader will look for it).
		 *
		 * AND A SIGN-OUT MUST NOT LEAVE THEM BEHIND, which is why this cache consumes BOTH
		 * of the attention service's principal ports above: `principalResolved` binds the
		 * bytes to the account the app can see and drops them for a different one or a
		 * verified sign-out (the state check, fed by a renderer status AND by the
		 * reconcile poll), while `principalChanged` drops them at the transition itself,
		 * before the next read can race the switch. A per-entry account fingerprint
		 * already stops a replayed key being served under another receipt; the drop is
		 * the other half, where the bytes stop existing.
		 *
		 * ATTACHED, NOT PASSED, to the media relay: `backendService` is constructed at
		 * module load, long before this block, so the cache reaches it through
		 * `attachTeamBridgeImageCache` — one owner for "does this process cache
		 * message images", and a `null` there means every read is a fetch.
		 *
		 * OPENED IN THE BACKGROUND, like its link-preview neighbour: until `open()`
		 * settles every lookup is a miss and every store is a no-op. A cold cache is
		 * not an error, and blocking the first paint on a directory scan to save one
		 * image download would be the wrong trade. No principal is passed here on
		 * purpose: at this instant the app has not answered a status yet, so "unknown"
		 * is the truth, and `bind` resolves it on the first answer. Passing `null` as
		 * "signed out" would delete the cache at every launch — the thing it exists to
		 * avoid — and buys nothing, because a read can only be answered for the account
		 * whose fingerprint stored the entry.
		 */
		const teamBridgeImages = new TeamBridgeImageCache({
			// The documented home: <userData>/cache/team-bridge-images, one hashed file
			// per receipt with an `index.json` beside them.
			dir: join(app.getPath("userData"), "cache", "team-bridge-images"),
		});
		void teamBridgeImages.open().catch(() => {});
		backendService.attachTeamBridgeImageCache(teamBridgeImages);
		refreshAppIconBadge = () => {
			if (process.platform === "win32") nativeBadge.invalidateOverlayTarget();
			appAttention.projection.refresh();
		};
		const stopBadgeLocale = subscribeLocale(() =>
			appAttention.projection.refresh(),
		);
		stopAppIconBadge = () => appAttention.stop();
		resumeAppIconBadge = () => appAttention.resume();
		app.once("will-quit", stopBadgeLocale);
		// Packaged only: core refuses every other build, so there is nothing to warm.
		const askListeners = app.isPackaged
			? new AskListenerWarmer(
					(sessionId) => {
						const socket = statSync(
							askAttestSocketPath(quickSendConfigDir(), sessionId),
							{ throwIfNoEntry: false },
						);
						return socket ? `${socket.ino}:${socket.ctimeMs}` : null;
					},
					(sessionId) =>
						dialAttest(
							askAttestSocketPath(quickSendConfigDir(), sessionId),
							null,
						),
				)
			: null;
		// Fail-safe tracker gating `operator_message_attest` to sessions that may
		// have an open ask; avoids cold-socket nested codesign contention on plain
		// chats while keeping attestation live for every open or newly-opened ask.
		const openAskTracker = new OpenAskTracker({
			onSessionOpenAsk: askListeners
				? (sessionId) => {
						void askListeners.warmSession(sessionId);
					}
				: undefined,
		});
		const sendDesktop = guardForegroundReceipts(
			() => mainWindow,
			async (input, signal) => {
				if (
					dropHeadlessOpenReceipt(input, {
						headless: windowLaunch.mode === "headless",
						optedIn: openReceiptsOptedIn,
					})
				)
					return { status: 204, body: null };
				const isAsksList =
					(input as { op?: unknown } | null)?.op === "asks.list";
				const asksListVersion = isAsksList
					? openAskTracker.snapshotVersion
					: undefined;
				let response: DesktopResponse;
				try {
					response = await backendService.requestDesktop(input, signal);
				} catch (error) {
					if (isAsksList) openAskTracker.observeAsksListFailure();
					throw error;
				}
				/*
				 * The voice slot's reads and the `/voice/text` answers, seen by MAIN:
				 * the only way a reply or gate text becomes speakable is that it came
				 * back from the daemon through here (the speak guard).
				 */
				qwenVoice.noteDesktopAnswer(input, response);
				appAttention.observeResponse(input, response);
				if (isAsksList) {
					openAskTracker.observeAsksListResponse(response, asksListVersion);
					if (askListeners && response.status === 200)
						void askListeners.observe(
							(response.body as { result?: { asks?: unknown } } | null)?.result
								?.asks,
						);
				}
				return response;
			},
		);
		/*
		 * The configured notification sound for all four banner owners
		 * (`notification-sound.ts`). Configured BEFORE any of them can raise a
		 * banner; until its first read settles every banner keeps today's OS
		 * chime. The renderer fallback (Windows/Linux, or macOS when staging
		 * failed) needs a window; with none the banner simply goes out silent.
		 */
		const notificationSound = configureNotificationSound({
			request: (input) => backendService.requestDesktop(input),
			media: (input) => backendService.requestDesktopMedia(input, null),
			playInRenderer: (bytes) => {
				const window = mainWindow;
				if (!window || window.isDestroyed()) return false;
				window.webContents.send(NOTIFICATION_SOUND_PLAY_CHANNEL, bytes);
				return true;
			},
			log: (line) => logger.info(line, LogFileType.BACKEND),
		});
		/*
		 * The bound agent's picture on a session banner (operator request
		 * 2026-11-23). Off until core advertises
		 * `desktop_session_notification_avatar` on the backend-ready capability
		 * read below, so an older core is never asked for a route it lacks and
		 * its banners keep the app icon.
		 */
		let sessionNotificationAvatarAvailable = false;
		const sessionNotificationAvatars = new SessionNotificationAvatars({
			enabled: () => sessionNotificationAvatarAvailable,
			request: (input) => backendService.requestDesktopMedia(input, null),
			theme: () => (nativeTheme.shouldUseDarkColors ? "dark" : "light"),
			decode: (data) => {
				const icon = nativeImage.createFromBuffer(Buffer.from(data));
				return icon.isEmpty() ? undefined : icon;
			},
		});
		const desktopNotifier = new DesktopNotifier(
			() => mainWindow,
			sendDesktop,
			// S1: a scripted run banners nothing, `inactive` included - its banners
			// would duplicate the operator's own app and could enter a frame.
			devDriverScript.honoured ? "never" : windowLaunch.show,
			{
				/*
				 * Whether a window we have a heartbeat from is still there.
				 *
				 * `forgetWindow` is called on `closed`, which covers every ordinary
				 * close — but a renderer process that dies takes its `webContents` id
				 * with it and no `closed` event reaches the notifier, and those ids
				 * are not reused. Filtering on liveness is what makes a stale
				 * `{visible: true, focused: true}` entry unable to suppress every
				 * completion for the rest of the run.
				 */
				windowAlive: (windowId) => {
					const contents = webContents.fromId(windowId);
					return Boolean(contents && !contents.isDestroyed());
				},
				// A banner click with no window recreates one and navigates it. The
				// queue lives in `openSessionInWindow` because window creation does.
				// A banner click's recreate path: the window it makes is presented as far
				// as THIS process's launch plan allows, because the click came from inside
				// this process. The trigger names the click rather than the delivery, so
				// the log tells the three conversation-carrying requests apart.
				reopen: (sessionId) =>
					openSessionInWindow(sessionId, {
						show: windowLaunch.show,
						trigger: "banner-click",
					}),
				/*
				 * The renderer's report that this conversation is on screen. Two
				 * consumers, and neither is delivery:
				 *
				 * - the viewer record's `current_session`, which is how a later click
				 *   routes here and how it skips a redundant switch;
				 * - the held first present of a click-created window, where this report
				 *   IS the "conversation applied" milestone `ready-to-show` is not
				 *   (B3).
				 */
				noteDisplayed: (sessionId) => {
					viewerRecord?.noteSession(sessionId);
					releaseHeldWindowFor(sessionId);
				},
			},
			// A clicked banner comes forward through this same raise policy, and its
			// line is what tells that trigger apart from the other four.
			reportRaise,
			{ images: sessionNotificationAvatars },
			/*
			 * Which pending gates were already announced, in `userData`. One banner per
			 * `(session, request_id)`: the gate's own identity, not the runtime epoch,
			 * so opening a cold conversation cannot re-announce a pending ask, and the
			 * file keeps an app restart from re-announcing a gate that is still
			 * pending. Only ids are stored — no title, question or detail.
			 */
			new GateAnnounceStore(
				join(app.getPath("userData"), "gate-notifications.json"),
				(message, error) =>
					logger.warn(`${message}: ${String(error)}`, LogFileType.BACKEND),
			),
		);
		/*
		 * Team Bridge message banners. A SEPARATE owner from the notifier above: its
		 * vocabulary is the renderer's (a conversation and a sender label), not the
		 * backend's composition, and its dedupe cursor is per conversation rather
		 * than per backend dedupe key.
		 *
		 * The store is a small file in `userData`: only conversation ids and the
		 * newest seq a banner was raised for. The window and the raise policy are
		 * the same ones every other banner click uses, so a click lands where the
		 * app already brings itself forward. `reopen` asks the app for a window the
		 * only way it knows how (the Dock-click path); the target stays pending for
		 * the new renderer to pull on mount.
		 */
		let notificationAvatarAvailable = false;
		let notificationEndpointAvatarAvailable = false;
		const notificationImages = new TeamBridgeNotificationImages({
			enabled: () => notificationAvatarAvailable,
			endpointAvatars: () => notificationEndpointAvatarAvailable,
			request: (input) => backendService.requestDesktopMedia(input, null),
			theme: () => (nativeTheme.shouldUseDarkColors ? "dark" : "light"),
			decode: (data) => {
				const icon = nativeImage.createFromBuffer(Buffer.from(data));
				return icon.isEmpty() ? undefined : icon;
			},
		});
		const teamBridgeNotifier = new TeamBridgeNotifier({
			// Native capability belongs only to the admitted Team Bridge notifier,
			// not a renderer IPC or the regular completion/gate notification path.
			attention: {
				request: () => app.dock?.bounce("informational") ?? -1,
				cancel: (id) => app.dock?.cancelBounce(id),
			},
			images: notificationImages,
			window: () => mainWindow,
			show: windowLaunch.show,
			icon: image,
			store: new TeamBridgeNotifyStore(
				join(app.getPath("userData"), "team-bridge-notifications.json"),
				(message, error) =>
					logger.warn(`${message}: ${String(error)}`, LogFileType.BACKEND),
			),
			host: {
				signalOpen: () => {
					const window = mainWindow;
					if (window && !window.isDestroyed()) {
						window.webContents.send("team-bridge:open");
					}
				},
				reopen: () => app.emit("activate"),
			},
			present: (window) =>
				raiseWindow(window, windowLaunch.show, {
					trigger: "banner-click",
					report: reportRaise,
				}),
		});
		// Read `features.notification_contract` whenever the backend becomes
		// reachable, NOT here: the desktop token is minted inside
		// `backendService.start()` below, so a capability request issued now
		// would hit a dead port on the ordinary self-managed cold start, be
		// swallowed, and leave the notifier on its legacy path against a backend
		// that composes — two banners for one turn, which is the defect this
		// change exists to remove.
		//
		// Registering the observer (rather than calling after `start()`) is what
		// keeps it correct on every later transition too: a health-check restart
		// or external-backend discovery can put a DIFFERENT backend version
		// underneath a running app, in both directions. Re-reading is also the
		// downgrade path in docs/design/descriptive-notifications.md 4.3.
		//
		// Not awaited: a slow backend must not delay first paint. The notifier
		// defers the legacy toast until the read settles, so nothing can slip
		// through the window in between.
		backendService.onBackendReady(() => {
			appAttention.reset();
			openAskTracker.reset();
			// The reset dropped the window's queued-ask claim; only the window can answer
			// it again (`shared/app-attention-queued-asks.ts`).
			requestQueuedAskResync();
			// Negotiate outside delivery. A restarted/older core drops all image
			// eligibility until its own capability answers; never 404-probe per event.
			notificationAvatarAvailable = false;
			notificationEndpointAvatarAvailable = false;
			notificationImages.clear();
			sessionNotificationAvatarAvailable = false;
			sessionNotificationAvatars.clear();
			void backendService
				.requestDesktop({ op: "capabilities" })
				.then((response) => {
					const body = response.body as {
						result?: { features?: Record<string, unknown> };
					} | null;
					notificationAvatarAvailable =
						Number(
							body?.result?.features?.team_bridge_notification_avatar ?? 0,
						) >= 1;
					// An agent's own picture on a banner needs core's endpoint relay;
					// without it the agent keeps the glyph composite.
					notificationEndpointAvatarAvailable =
						Number(body?.result?.features?.team_bridge_endpoint_avatar ?? 0) >=
						1;
					sessionNotificationAvatarAvailable =
						Number(
							body?.result?.features?.desktop_session_notification_avatar ?? 0,
						) >= 1;
					// Gated on the capability reading TRUE after any backend-ready, not on a
					// false -> true flip: this event cleared the cache just above, so the
					// replay only refills what it emptied, and no path runs from cache
					// completion back here. One reconciliation per negotiation, no retry.
					if (notificationAvatarAvailable)
						teamBridgeNotifier.replayDirectories();
				})
				.catch(() => undefined);
			/*
			 * And the main process's locale, for the same reason and on the same
			 * transitions: a restarted or newly discovered backend can carry a
			 * different `language` answer, and every later banner reads the store at
			 * draw time.
			 */
			void mainLocale.refresh();
			// Same transitions: a different backend can carry a different sound
			// setting, or none (an older core drops back to today's chime).
			void notificationSound?.refresh();
			void desktopNotifier.refreshNotificationContract();
			// The feed's own gate: it reads `features.desktop_feed` and opens
			// nothing without it, so an older backend keeps the per-session path and
			// the renderer's 5 s catalogue poll verbatim. Read from the ready hook
			// for the same reason the contract read is: the token this relay needs
			// is minted inside `start()`.
			const feedRelay = backendService.getDesktopFeedRelay();
			openAskTracker.setFeedConnected(feedRelay.isConnected);
			void feedRelay.start();
			void publishViewerPresence();
			computerHost?.onBackendConnected();
		});
		// Close Computer's resident session SSE stream and any active live voice
		// WebSocket BEFORE `backendService.stop()` signals `lop serve`, so Desktop's
		// own sockets do not pin uvicorn in `Waiting for connections to close`.
		backendService.onBeforeStop(() => {
			computerHost?.onBackendStopping();
		});
		backendService.observeStream((sessionId, data) =>
			desktopNotifier.observeRaw(sessionId, data),
		);
		backendService.observeLocalStream((sessionId, data) => {
			openAskTracker.observeStreamRaw(sessionId, data);
		});
		// The ONE trusted renderer URL: the dev server while developing, the packaged
		// document otherwise. Named rather than inlined because a second consumer
		// (the browser IPC namespace) checks the same value, and two spellings of
		// "the trusted frame" is how one of them drifts.
		const rendererUrl = rendererDocumentUrl();
		/*
		 * The capture view's own document, derived from the trusted renderer URL rather than
		 * spelled a second time: in development it is the same dev server with a different
		 * entry, and in a packaged build it is the sibling of `index.html` in
		 * `out/renderer`. Deriving it means a dev server on another port, or a moved bundle,
		 * cannot leave the capture path pointing at a document that is not there — which
		 * would fail as a blank frame rather than as a missing file. The two shapes and the
		 * dev one that is easy to get wrong (code review round 1's B1) live, with their
		 * test, in `console/capture-url.ts`.
		 */
		const consoleCaptureUrl = consoleCaptureUrlFor(rendererUrl);
		/*
		 * S1's inert document, derived from the same trusted URL rather than spelled
		 * a second time: a dev server on another port or a moved bundle cannot leave
		 * the overlay pointing at a document that is not there. The host only receives
		 * it when the gate passed; the URL itself is never renderer- or caller-supplied.
		 */
		const addressOverlayDocumentUrl =
			addressOverlayGate.list || addressOverlayProduct
				? addressListDocumentUrlFor(rendererUrl)
				: addressOverlayDocumentUrlFor(rendererUrl);
		/*
		 * S6c: the approvals card is default-on. The kill switch is read in the
		 * host (`approvalsOverlayEnabled`), so the trusted document URL is derived
		 * on every launch and the host receives the option; setting the switch
		 * makes the host create no controller and no child.
		 */
		const approvalsOverlayDocumentUrl = documentUrlFor(
			rendererUrl,
			"browser-approvals-overlay.html",
		);
		// The hidden H.264 encoder document (`record_start {quality: "high"}`),
		// derived from the same trusted URL for the same reason.
		const recordingEncoderDocumentUrl = documentUrlFor(
			rendererUrl,
			"recording-encoder.html",
		);
		/*
		 * The machine-wide feed's two consumers, and the split between them is the
		 * design: main takes the notifications (so a completion banners with no
		 * window at all — the operator's own reported case) and the window takes
		 * everything else it renders (attention merges, catalogue invalidations).
		 *
		 * A frame for a window that is not there is DROPPED, never queued: the
		 * feed is live-only with no replay, so a repainted sidebar after the window
		 * returns comes from the catalogue refetch on mount, not from a stale
		 * backlog of attention deltas.
		 */
		backendService.observeDesktopFeed(
			(frame: DesktopFeedFrame) => {
				/*
				 * Main's OWN read of the voice slot, before the window's: the rig
				 * starts on an enable even with no window open to see the frame.
				 */
				qwenVoice.observeFrame(frame);
				appAttention.observe(frame);
				openAskTracker.observeFeedFrame(frame);
				// An open frame replaces the epoch. Re-ask anyway: the window pushes on a
				// change only, so a claim that drifted (a reload, a window that was closed
				// when it changed) would otherwise stand until the next real change.
				if (frame.type === "open") requestQueuedAskResync();
				if (frame.type === "notification") {
					desktopNotifier.observe(frame.session_id, frame);
					return;
				}
				/*
				 * A config frame naming the language key is an INVALIDATION, not the
				 * value: the payload's `language` is a convenience for clients that
				 * mirror config, while the authoritative answer is the capabilities
				 * read this triggers. Re-reading keeps one source of truth and means a
				 * frame written by a foreign process cannot pin a tag of its choosing.
				 *
				 * BEFORE the window check on purpose: the frame matters with no window
				 * at all (the app alive in the dock), and the locale store is main's,
				 * not the renderer's. The frame is still forwarded below when a window
				 * exists.
				 */
				if (
					frame.type === "config" &&
					frame.payload.changed_keys.includes(LANGUAGE_SETTING_KEY)
				) {
					void mainLocale.refresh();
				}
				// Same reasoning for the sound settings: main owns the banners, so
				// the re-read must not depend on a window existing.
				if (frame.type === "config")
					notificationSound?.observeConfigChange(frame.payload.changed_keys);
				// Drop feed heartbeats before IPC serialization; main's relay watchdog
				// already consumed them and the renderer ignores `heartbeat` frames.
				if (frame.type === "heartbeat") return;
				const window = mainWindow;
				if (!window || window.isDestroyed()) return;
				window.webContents.send("desktop-feed-frame", frame);
			},
			(state: DesktopFeedState) => {
				openAskTracker.setFeedConnected(state.connected);
				if (!state.connected) {
					appAttention.reset();
					requestQueuedAskResync();
				}
				const window = mainWindow;
				if (!window || window.isDestroyed()) return;
				window.webContents.send("desktop-feed-state", state);
			},
		);
		/*
		 * What the presence claim says about this app, read at every beat.
		 *
		 * Read through the notifier rather than recomputed here from `mainWindow`:
		 * the conversation it names is the one the completion gate uses, and a
		 * second opinion about which conversation is on screen is exactly the
		 * disagreement this lease must not have (it decides whether the backend
		 * banners a completion at all).
		 */
		backendService.providePresenceContext(() => desktopNotifier.presence());
		// A renderer that mounts after a reconnect asks for the CURRENT state, so a
		// healthy feed does not have to produce a transition before the sidebar can
		// stop saying "not connected".
		ipcMain.on(
			"desktop-feed-watch",
			(event, includeWorkspaceEpoch?: boolean) => {
				const window = mainWindow;
				if (
					!window ||
					window.isDestroyed() ||
					event.sender !== window.webContents
				)
					return;
				const relay = backendService.getDesktopFeedRelay();
				// An opt-in after open or a route remount needs the current epoch,
				// not a second SSE connection or another set of session headlines.
				window.webContents.send("desktop-feed-state", {
					connected: relay.isConnected,
					...(includeWorkspaceEpoch === true
						? { workspaceEpoch: relay.workspaceEpoch }
						: {}),
				} satisfies DesktopFeedState);
			},
		);

		/**
		 * Main's request for the window's queued-ask claim (`shared/
		 * app-attention-queued-asks.ts`). The window pushes on CHANGE only, so every
		 * path that drops the claim main already holds owes this call; without it a
		 * conversation whose queued ask did not change would read as needing the user
		 * from the reset until the next change.
		 */
		function requestQueuedAskResync(): void {
			const window = mainWindow;
			if (!window || window.isDestroyed()) return;
			window.webContents.send(APP_ATTENTION_QUEUED_ASKS_RESYNC_CHANNEL);
		}

		/*
		 * WHICH CONVERSATIONS HOLD AN OPEN QUEUED ASK.
		 *
		 * The window is the only reader of the queued-ask index and a feed frame
		 * carries no ask count, so the window tells main (`AppAttentionProjection`
		 * then reads an `answer` status beside one of these ids as already counted).
		 * The payload is re-validated HERE rather than trusted: this process never
		 * believes a renderer shape, and the sender trust is the same pair every
		 * neighbouring handler applies (`event.sender` and its MAIN FRAME - a report
		 * can only mask a gate, so a subframe has no business pushing one).
		 * `acceptQueuedAskReport` is the whole decision, tested in
		 * `scripts/app-attention.test.mjs`. A refusal leaves the claim already held
		 * alone - `null` is not "nobody has a queued ask" (`[]` is, and it must land).
		 * Fire-and-forget on purpose: the report owes no reply, and main's answer is
		 * the badge it already publishes.
		 */
		ipcMain.on(APP_ATTENTION_QUEUED_ASKS_CHANNEL, (event, payload: unknown) => {
			const window = mainWindow;
			const acceptance = acceptQueuedAskReport(
				{
					windowGone: !window || window.isDestroyed(),
					senderIsMainWindow: !!window && event.sender === window.webContents,
					senderIsMainFrame:
						!!window && event.senderFrame === window.webContents.mainFrame,
				},
				payload,
			);
			if (!acceptance.apply) return;
			appAttention.projection.setQueuedAskSessions(
				acceptance.ids,
				appAttention.projection.currentGeneration,
			);
		});

		/*
		 * The viewer record and the control endpoint that backs it: the artifact
		 * `lop resume-click` reads to decide that a click belongs HERE rather than
		 * in a new terminal. Published by MAIN, never by the renderer — a renderer
		 * reload would advertise a port that died with the document (see
		 * `viewer-record.ts`).
		 */
		const record = new ViewerRecordPublisher();
		const endpoint = new ViewerEndpoint(
			{
				resumeSession: async (sessionId) => {
					openSessionInWindow(sessionId, {
						show: windowLaunch.show,
						trigger: "viewer-resume",
					});
					return `showing ${sessionId}`;
				},
				focusWindow: async () => {
					const window = mainWindow;
					if (window && !window.isDestroyed()) {
						raiseWindow(window, windowLaunch.show, {
							trigger: "viewer-focus",
							report: reportRaise,
						});
						return "raised the window";
					}
					// No window to focus. Recreate one — the same "recreate then
					// navigate" rule the click path follows (m2), because a request to
					// bring this app forward from an app alive in the dock is exactly
					// the case that used to be a no-op. The request names ITS OWN
					// trigger (round-1 review, F-3): the window this creates presents —
					// and is refused, if the app is quitting — as `viewer-focus`, where
					// the default request would have said `initial-present`, this
					// process's own launch, which this is not.
					setupMainWindowWithUpdateService(null, false, {
						show: windowLaunch.show,
						trigger: "viewer-focus",
					});
					return "opened a window";
				},
			},
			record.controlKey,
		);
		viewerRecord = record;
		viewerEndpoint = endpoint;

		/**
		 * Bind the endpoint and publish the record, once the backend says it reads
		 * one. Idempotent: the ready hook can fire twice in a tick.
		 */
		let viewerPublished = false;
		async function publishViewerPresence(): Promise<void> {
			if (viewerPublished) return;
			let features: Record<string, unknown> | undefined;
			try {
				const response = await backendService.requestDesktop({
					op: "capabilities",
				});
				const body = response.body as {
					result?: { features?: Record<string, unknown> };
				} | null;
				features = body?.result?.features;
			} catch {
				// No answer says nothing about what the backend supports, so nothing
				// is published. A backend old enough to need that care is also one
				// whose click falls through to the terminal rung, unchanged.
				return;
			}
			if (!(Number(features?.desktop_presence ?? 0) >= 1)) return;
			try {
				// Bind BEFORE publishing: a record advertising a port nothing
				// listens on costs a click its whole dial timeout.
				const port = await endpoint.start();
				record.setControlPort(port);
				record.start();
				viewerPublished = true;
			} catch (error) {
				logger.warn(
					`Viewer endpoint did not bind, so no record is published: ${String(error)}`,
					LogFileType.BACKEND,
				);
			}
		}
		/*
		 * The global hotkey's whole wiring (design §D.2/§G): the hidden mini
		 * window, the registrar over Electron's own `globalShortcut`, the config
		 * watch, and the registration state pushed to every renderer.
		 *
		 * NORMAL LAUNCHES, PLUS THE DEV DRIVER'S HEADLESS EXERCISER (M-B1). The
		 * design's §C.4 rule reads from the same launch plan every window is built
		 * from: an ordinary rig-shaped run gets no window and no registration —
		 * "an agent run never answers the operator's keyboard" is a property of
		 * the launch rather than of the code paths inside. The one exception is
		 * the armed dev driver in a `headless` run, where a window the app OWNS is
		 * what lets a rig exercise the send path at all (the desktop plane admits
		 * by frame, `desktop-ipc.ts`; a scene-built window is refused before any
		 * request leaves the app). It registers NOTHING — `hotkeysAllowed` gates
		 * the registrar and the watcher below — and it is never shown:
		 * presentation stays `presentMiniView`'s gate, which a headless plan
		 * refuses.
		 *
		 * PLACED BEFORE `registerDesktopIPC` because that registration carries
		 * this feature's write-through tap: a `keymap.*` write arriving over
		 * `desktop-request` re-applies the registration the moment the backend
		 * accepts it, without waiting for the poll (the watcher stays the
		 * mechanism of record for the TUI, `lop config edit` and hand edits).
		 *
		 * WHY THE WINDOW IS CREATED AT READY RATHER THAN ON FIRST PRESS: the
		 * hotkey must answer on the first press, and a window created at that
		 * moment would pay its renderer's whole boot inside the interaction.
		 *
		 * K6, DECIDED (manager, remediation round 1): the hidden renderer stays
		 * for the app's life. Measured cost: ≈160–172 MB working set for the mini
		 * renderer in this branch's evidence runs (QA round 1 re-measured
		 * 173–195 MB under fleet load) against the design's advisory ">150 MB ⇒
		 * switch to destroy-after-idle". The acceptance criterion that outranks
		 * the advisory is the first press: a window created on demand pays the
		 * renderer's whole boot inside the interaction the hotkey exists to make
		 * instant. If memory is ever flagged, the follow-up is lazily-created —
		 * not a lighter always-on window.
		 */
		const miniViewExerciser = headlessExerciserAllowed({
			arming: devDriverArming,
			windowMode: windowLaunch.mode,
		});
		if (hotkeysAllowed(windowLaunch.mode) || miniViewExerciser) {
			const quickSend = createMiniView({
				url: miniViewUrlFor(rendererUrl),
				preloadPath: join(__dirname, "../preload/index.js"),
				show: windowLaunch.show,
				/*
				 * The launch's window-glass resolution: the popout is a floating HUD
				 * on the window's material, and it must be BUILT with it (a Windows
				 * material cannot be added to a live window). Resolved at this point,
				 * before the main window exists, from the same persisted file.
				 */
				glass: resolveLaunchWindowGlass({
					userDataDir: app.getPath("userData"),
				}),
				/*
				 * The launch's chrome facts, resolved through the same function the
				 * main window called — read here rather than threaded through
				 * `createWindow`'s signature, which would touch call sites outside
				 * this feature's slice for a value that is a launch fact (argv, the
				 * launch env, the persisted file) and cannot differ between the two
				 * calls. The mini view's visible consumer of it is the platform
				 * half: the header's keycap spells ⌘⌥⇧Space against Ctrl+Alt+Shift+Space
				 * from exactly this entry.
				 */
				chromeMode: resolveLaunchWindowChrome({
					argv: process.argv,
					env: launchEnv,
					userDataDir: app.getPath("userData"),
					platform: process.platform,
				}).mode,
				report: reportRaise,
			});
			miniView = quickSend;
			/*
			 * THE MINI VIEW IS A MAIN WINDOW TOO (security review S-3): it carries
			 * the app preload and `sandbox: false` and received none of the guards
			 * above, so the next content surface mounted there - not the composer
			 * that mounts today - would inherit an unguarded window with a bridge.
			 * Navigation and popups are per-webContents; permissions and downloads
			 * are already covered because it shares `session.defaultSession`. The
			 * initial load is `createMiniView`'s own `loadURL`, which Electron does
			 * not emit navigation events for, so attaching here cannot miss it.
			 */
			guardNavigation(
				quickSend.window.webContents,
				trustedRendererDocuments,
				(m) => logger.warn(m, LogFileType.BACKEND),
				supplementMounts,
			);
			guardWindowOpen(
				quickSend.window.webContents,
				popupVerdict,
				openExternalVetted,
				authPopupWindowOptions,
				(m) => logger.warn(m, LogFileType.BACKEND),
				(url, reason) =>
					quickSend.window.webContents.send(EXTERNAL_OPEN_REFUSED_CHANNEL, {
						url,
						reason,
					}),
			);
		}
		if (hotkeysAllowed(windowLaunch.mode)) {
			const initial = readQuickSendValue();
			miniViewRegistrar = createRegistrar({
				shortcut: globalShortcut,
				platform: process.platform,
				/*
				 * The LAUNCH env, like the window mode: `XDG_SESSION_TYPE` is a fact
				 * about the session this process started in, and a `.env` in the
				 * checkout must not be able to decide whether this machine gets a
				 * dead key (the Wayland refusal).
				 */
				env: launchEnv,
				onTrigger: () => miniView?.toggle(),
				onState: (state) => {
					/*
					 * THE PUSH IS THE SURFACE (design §G.3): the settings row renders
					 * the live state, so every window hears about every change — a
					 * chord that failed to register is visible without a reload.
					 */
					for (const window of BrowserWindow.getAllWindows()) {
						if (window.isDestroyed()) continue;
						window.webContents.send(MINI_VIEW_REGISTRATION, state);
					}
				},
			});
			if (initial.problem !== undefined) {
				logger.warn(
					`mini-view: ${initial.problem} — using the shipped default`,
					LogFileType.BACKEND,
				);
			}
			const applied = miniViewRegistrar.apply(initial.value);
			/*
			 * THE STARTUP LINE (§G.1/§G.5), on stdout as well as the log so a rig
			 * can read it the way it reads `[window-mode]` — the state a dead key
			 * would hide behind is exactly the state a tooling run needs to see.
			 */
			console.log(
				applied.status === "registered"
					? `mini-view: registered ${applied.accelerator} (value ${applied.value})`
					: `mini-view: not registered (${applied.status}: ${applied.reason ?? "no reason given"})`,
			);
			quickSendWatcher = watchQuickSend({
				onValue: (value) => {
					const state = miniViewRegistrar?.apply(value);
					if (state)
						logger.info(
							`mini-view: config changed, registration is ${state.status}`,
							LogFileType.BACKEND,
						);
				},
				onProblem: (message) =>
					logger.warn(`mini-view: ${message}`, LogFileType.BACKEND),
				baseline: initial.present ? initial.value : undefined,
			});
		}
		// Recording remains live in window modes where global hotkeys are off.
		localConfigWatcher = watchLocalConfig({
			onConfigChange: () => recordingShortcut.refresh(),
			onProblem: (message) =>
				logger.warn(`recording-shortcut: ${message}`, LogFileType.BACKEND),
		});
		if (!hotkeysAllowed(windowLaunch.mode)) {
			if (miniViewExerciser) {
				const line =
					"mini-view: exerciser window created (dev driver armed; no registration in this mode)";
				logger.info(line, LogFileType.BACKEND);
				console.log(line);
			}
			const line = `mini-view: not registered (window mode ${windowLaunch.mode})`;
			logger.info(line, LogFileType.BACKEND);
			console.log(line);
		}

		/*
		 * The registration READ (design §D.3): the settings row asks once on
		 * mount and is pushed to thereafter. Authorized like every other window
		 * channel — the app's own window, its main frame — because the answer
		 * names the chord this machine listens for.
		 */
		ipcMain.removeHandler(MINI_VIEW_REGISTRATION_GET);
		ipcMain.handle(MINI_VIEW_REGISTRATION_GET, (event) => {
			const owner = mainWindow;
			if (
				!owner ||
				owner.isDestroyed() ||
				event.sender !== owner.webContents ||
				event.senderFrame !== owner.webContents.mainFrame
			) {
				throw new Error("This window cannot read the hotkey registration.");
			}
			const state = miniViewRegistrar?.getState() ?? null;
			if (state) {
				return state;
			}
			/*
			 * A window exists and the app is running in some other mode (or the
			 * registrar has not answered yet): the honest answer is what the
			 * launch said — the registration was denied by the MODE, and the row
			 * should say so rather than showing a fabricated `registered`.
			 */
			return {
				value: "",
				accelerator: "",
				status: "unavailable" as const,
				reason: `window mode ${windowLaunch.mode} registers no global shortcuts`,
			};
		});

		/*
		 * Local Operator Computer companion lifecycle and Settings/HUD IPC bridge.
		 *
		 * Strictly guarded behind `hotkeysAllowed(windowLaunch.mode)` for startup
		 * so headless QA and `--lo-launch-probe` runs spawn zero native companions,
		 * touch zero hotkeys, and open zero microphones. IPC handlers remain
		 * registered (main-window mainFrame only) so Settings can always query
		 * honest status even in non-interactive modes.
		 */
		computerHost = new ComputerHostManager({
			isPackaged: app.isPackaged,
			appRoot: app.getAppPath(),
			resourcesPath: process.resourcesPath,
			appVersion: app.getVersion(),
			getBackendRelay: () => ({
				url: backendService.getBackendUrl(),
				token: backendService.getDesktopToken(),
			}),
			getActiveSessionId: () => {
				const liveSessionId =
					desktopNotifier.presence().sessionId?.trim() || "";
				return liveSessionId || null;
			},
			onCancelPlayback: (sessionId) => {
				qwenVoice.cancelPlayback(sessionId);
			},
			onCompanionVoiceActiveChange: (active) => {
				qwenVoice.setCompanionMicActive(active);
			},
			isVoiceOutputEnabled: () => qwenVoice.isEnabled(),
			onSpeakMessage: async (sessionId, messageId, signal) => {
				if (!qwenVoice.isEnabled()) return;
				const response = await sendDesktop({
					op: "voice.text",
					sessionId,
					source: { kind: "message", messageId },
				});
				// Stop can win while Core verifies the message. Never restart playback
				// with a late voice.text response after the HUD was dismissed.
				if (signal.aborted || response.status < 200 || response.status >= 300)
					return;
				const text = (response.body as { result?: { text?: unknown } } | null)
					?.result?.text;
				if (typeof text === "string" && text.trim()) {
					qwenVoice.speak({ text, kind: "reply" });
				}
			},
			log: {
				info: (line) => logger.info(line, LogFileType.BACKEND),
				warn: (line) => logger.warn(line, LogFileType.BACKEND),
				error: (line, err) => logger.error(line, LogFileType.BACKEND, err),
			},
			onStatusChange: (status) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(
						COMPUTER_IPC_CHANNELS.statusChanged,
						status,
					);
				}
			},
			onShortcutChange: (state) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(
						COMPUTER_IPC_CHANNELS.shortcutChanged,
						state,
					);
				}
			},
			onVoiceLockNotice: (notice) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(
						COMPUTER_IPC_CHANNELS.voiceLockNotice,
						notice,
					);
				}
			},
		});
		registerComputerHostIPC({
			ipcMain,
			manager: computerHost,
			openFolder: (path) => shell.openPath(path),
			isAuthorizedSender: (event) => {
				const owner = mainWindow;
				return Boolean(
					owner &&
						!owner.isDestroyed() &&
						event.sender === owner.webContents &&
						event.senderFrame === owner.webContents.mainFrame,
				);
			},
		});
		// Read `launchEnv` (pre-dotenv snapshot) so a cwd `.env` can never disable
		// or alter LOCAL_OPERATOR_COMPUTER_DISABLE / LOCAL_OPERATOR_COMPUTER_ALLOW_ISOLATED.
		const computerAutoStart = resolveComputerHostAutoStart({
			hotkeysEnabled: hotkeysAllowed(windowLaunch.mode),
			argv: process.argv,
			env: launchEnv,
		});
		if (computerAutoStart.allow) {
			void computerHost.start().catch((error) => {
				logger.warn(
					`computer-host: startup deferred/failed: ${String(error)}`,
					LogFileType.BACKEND,
				);
			});
		} else if (hotkeysAllowed(windowLaunch.mode) && computerAutoStart.reason) {
			logger.info(
				`computer-host: skipping companion auto-start (${computerAutoStart.reason})`,
				LogFileType.BACKEND,
			);
			computerHost.markOffline(computerAutoStart.reason);
		}

		/*
		 * The `lo-supplement:` protocol handler, installed BEFORE the first window
		 * is created so no frame can ever beat it to a handler-less scheme. Its
		 * fetch is the same media relay every other authenticated read uses — the
		 * bearer is added in main and never crosses to the renderer — and its
		 * response carries the §4.1 policy beside the document's own `<meta>` copy.
		 */
		installSupplementProtocol(
			async (sessionId, digest) => {
				const response = await backendService.requestDesktopMedia(
					{ op: "sessions.supplementDocument", sessionId, digest },
					null,
				);
				if (response.kind !== "json") return { html: null };
				const body = response.body as { html?: unknown } | null;
				return {
					html: body && typeof body.html === "string" ? body.html : null,
				};
			},
			(m) => logger.warn(m, LogFileType.BACKEND),
		);

		/*
		 * The `lo-favicon:` protocol handler, installed BEFORE the first window is
		 * created so restored tabs can load persistent origin-cached icons on
		 * Frame 1. Resolves strictly against the active browser host's sanitized
		 * `TabFaviconStore` (404 before startup or after teardown).
		 */
		installFaviconProtocol(() => getSiteFaviconProtocolStore());

		const linkPreview = createLinkPreviewService({
			transport: {
				request: (input) => sendDesktop(input),
				media: (input) => backendService.requestDesktopMedia(input, null),
			},
			cache: linkPreviewArtifacts,
		});

		/*
		 * Mesh pairing confirmations (security review round 1, US-R1-1): one
		 * outstanding token per window, bound to the sending document. The document
		 * GENERATION is main's count of cross-document commits and renderer losses on
		 * that webContents, so a token minted for one loaded page cannot be spent by
		 * the next even where Chromium reuses the frame host (same frame token).
		 * Listeners attach on the first read - generation 0 is "the page that asked
		 * first" - and every bump also burns that window's token outright.
		 */
		const meshPairingConfirmations = new MeshPairingConfirmations();
		const pairingDocumentGenerations = new WeakMap<
			Electron.WebContents,
			number
		>();
		const pairingDocumentGeneration = (contents: Electron.WebContents) => {
			const known = pairingDocumentGenerations.get(contents);
			if (known !== undefined) return known;
			pairingDocumentGenerations.set(contents, 0);
			const id = contents.id;
			const bump = () => {
				pairingDocumentGenerations.set(
					contents,
					(pairingDocumentGenerations.get(contents) ?? 0) + 1,
				);
				meshPairingConfirmations.forget(id);
			};
			contents.on("did-navigate", bump);
			contents.on("render-process-gone", bump);
			contents.once("destroyed", () => meshPairingConfirmations.forget(id));
			return 0;
		};

		/*
		 * The provenance reads ask answers and chat messages SHARE: the shared gate's
		 * facts, the sending document and the person's recent input on the main
		 * window's own page. Both provers must decide from the same facts read the
		 * same way, so they are built once here instead of copied per prover. Only
		 * the main window can be proven, so the sender is checked against it alone,
		 * exactly as for the pairing card; any other window reads as having no
		 * document and its body simply goes out.
		 */
		const operatorAttestReads = (event: Electron.IpcMainInvokeEvent) => {
			const owner = mainWindow;
			const admitted = () =>
				owner !== null &&
				!owner.isDestroyed() &&
				isAdmittedSender(event, [{ window: owner, url: rendererUrl }]);
			return {
				facts: () => ({
					platform: process.platform,
					packaged: app.isPackaged,
					// argv plus any debug switch appended at runtime, as for pairing.
					argv: [
						...process.argv,
						...ATTEST_DEBUG_SWITCHES.filter((name) =>
							app.commandLine.hasSwitch(name.slice(2)),
						),
					],
					// Refusal-only superset of both envs; see the pairing facts above.
					env: refusalEnv(launchEnv, process.env),
					windowMode: windowLaunch.mode,
					window:
						admitted() && owner
							? {
									visible: owner.isVisible(),
									minimized: owner.isMinimized(),
									focused: owner.isFocused(),
									devToolsOpened: owner.webContents.isDevToolsOpened(),
									debuggerAttached: owner.webContents.debugger.isAttached(),
								}
							: null,
				}),
				document: () => {
					const frame = event.senderFrame;
					if (!admitted() || !owner || !frame || frame.isDestroyed())
						return null;
					return {
						webContentsId: event.sender.id,
						processId: frame.processId,
						frameToken: frame.frameToken,
						generation: pairingDocumentGeneration(owner.webContents),
					};
				},
				recentPress: () =>
					owner !== null && !owner.isDestroyed()
						? recentUserInput.last(owner.webContents)
						: null,
				// Isolated world, `userGesture` false: see the pairing probe above.
				userActivation: async () =>
					owner !== null && !owner.isDestroyed()
						? (await owner.webContents.executeJavaScriptInIsolatedWorld(
								ASK_ATTEST_PROBE_WORLD_ID,
								[{ code: "navigator.userActivation.isActive === true" }],
								false,
							)) === true
						: false,
			};
		};

		registerDesktopIPC(
			() => mainWindow,
			rendererUrl,
			sendDesktop,
			() => backendService.getStreamRelay(),
			(input, bytes) => backendService.requestDesktopMedia(input, bytes),
			desktopNotifier,
			(sessionId) => viewerRecord?.releaseSession(sessionId),
			/*
			 * The hotkey's write-through tap (design §G.2): a `keymap.*` write the
			 * backend accepted re-reads the file and re-applies immediately. The
			 * callback re-reads rather than carrying a value, so the fast path
			 * and the poll share one source of truth.
			 */
			() => {
				recordingShortcut.refresh();
				const reading = readQuickSendValue();
				if (reading.problem !== undefined) {
					logger.warn(
						`mini-view: the settings write landed but the config re-read failed: ${reading.problem}`,
						LogFileType.BACKEND,
					);
					return;
				}
				miniViewRegistrar?.apply(reading.value);
			},
			/*
			 * The mini view's window is a SECOND trusted document (design §D.1):
			 * its composer resolves the seat and sends through the desktop plane
			 * exactly as the main window's chat does, so it passes the same gate.
			 * Its own document URL travels with it — `trustedDesktopFrame` checks
			 * the pair, so a window can never be admitted on another document's
			 * URL. Empty until the mini view exists, and empty again after
			 * `before-quit` disposes it, which is the same lifecycle the
			 * registration follows.
			 */
			() =>
				miniView === null
					? []
					: [{ window: miniView.window, url: miniViewUrlFor(rendererUrl) }],
			/*
			 * The supplement-frame mount permits (turn-supplements memo §4.1), the
			 * same instance `createWindow` gave the navigation guard: the arm channel
			 * and the guard are two halves of one decision and must share one list.
			 */
			supplementMounts,
			teamBridgeNotifier,
			/*
			 * The language setting's write-through tap: an accepted `settings.edit` /
			 * `settings.reset` of the language key re-reads the backend's resolved
			 * tag instead of trusting the value the renderer sent. The setting is the
			 * one owner; main only mirrors what the backend answers.
			 */
			() => {
				void mainLocale.refresh();
			},
			(input) => recordingShortcut.admit(input),
			/*
			 * The link-preview proxy, LAST for the reason the signature's own note gives:
			 * every earlier caller passes these positionally. It rides the same sender
			 * gate as every other channel above it.
			 */
			linkPreview,
			/*
			 * Main's own mesh pairing ops (`mesh-pairing-attest.ts`): the launch's
			 * static eligibility, the one-shot confirmation (click-provenance gate,
			 * isolated-world activation pre-filter, then the person's approval of
			 * the exact answer on a native sheet built from main's own read), and
			 * the answer (consume for the identical answer, re-check, attest over
			 * `mesh-pairing.sock`, then this same forwarder). ONLY the
			 * main window may confirm or answer (the tray lives there; the mini view
			 * has no pairing card), so the sender is re-checked against it alone.
			 */
			async (event, pairingRequest) => {
				const launchFacts = () => ({
					platform: process.platform,
					packaged: app.isPackaged,
					/*
					 * argv PLUS any debug switch main appended to Chromium's own
					 * command line at runtime (`app.commandLine.appendSwitch`), which
					 * `process.argv` never shows.
					 */
					argv: [
						...process.argv,
						...MESH_PAIRING_DEBUG_SWITCHES.filter((name) =>
							app.commandLine.hasSwitch(name.slice(2)),
						),
					],
					/*
					 * Refusal-only: this env feeds nothing but the `dev_flag` check in
					 * `pairingStaticRefusal`, which REFUSES when a driver variable is
					 * set. So unlike the launch facts above (window mode, driver
					 * arming), where a cwd `.env` must not be able to ADD anything and
					 * `launchEnv` alone is the safe read, here the safe read is the
					 * superset of the launch snapshot and the folded env: the snapshot
					 * alone would miss a driver variable a `.env` added and so weaken
					 * the refusal. `refusalEnv` keeps any non-empty value per key, so
					 * a `.env` line blanking a launch-time driver variable cannot mask
					 * it either: a driver variable set in EITHER env refuses.
					 */
					env: refusalEnv(launchEnv, process.env),
					windowMode: windowLaunch.mode,
				});
				if (pairingRequest.op === "pairings.eligibility")
					return meshPairingEligibility(launchFacts());
				const owner = mainWindow;
				// Re-read on every call: the window may close, or the sender's
				// document change, between the confirmation and the answer.
				const admitted = () =>
					owner !== null &&
					!owner.isDestroyed() &&
					isAdmittedSender(event, [{ window: owner, url: rendererUrl }]);
				const host: PairingAnswerHost = {
					facts: () => ({
						...launchFacts(),
						window:
							admitted() && owner
								? {
										visible: owner.isVisible(),
										minimized: owner.isMinimized(),
										focused: owner.isFocused(),
										devToolsOpened: owner.webContents.isDevToolsOpened(),
										debuggerAttached: owner.webContents.debugger.isAttached(),
									}
								: null,
					}),
					document: () => {
						const frame = event.senderFrame;
						if (!admitted() || !owner || !frame || frame.isDestroyed())
							return null;
						return {
							webContentsId: event.sender.id,
							processId: frame.processId,
							frameToken: frame.frameToken,
							generation: pairingDocumentGeneration(owner.webContents),
						};
					},
					/*
					 * In an ISOLATED world (code review F2): a page script can redefine
					 * `navigator.userActivation` in its own world, not in this one.
					 * `userGesture` is FALSE on purpose: `true` would GRANT the page an
					 * activation, which is exactly the fact being asked about.
					 */
					userActivation: async () =>
						owner !== null && !owner.isDestroyed()
							? (await owner.webContents.executeJavaScriptInIsolatedWorld(
									MESH_PAIRING_PROBE_WORLD_ID,
									[{ code: "navigator.userActivation.isActive === true" }],
									false,
								)) === true
							: false,
					/*
					 * Main's OWN read of the cards (security review round 2, US-R2-1):
					 * the sheet's labels and the answerability check never come from
					 * the renderer's request.
					 */
					readPairings: () => sendDesktop({ op: "pairings.list" }),
					/*
					 * The TRUSTED CONTROL: a native message box attached to the main
					 * window (window-modal - a sheet on macOS), which no page script,
					 * CDP session or dev driver can click. Button 0 is the action and
					 * the ONLY answer that approves. Cancel is the default AND the
					 * cancel button, so a held or repeated Return from the code field
					 * and Escape both dismiss rather than approve. `signal` closes it
					 * at the card's expiry (Electron resolves that as the cancel id).
					 */
					showSheet: async (sheet, signal) => {
						if (owner === null || owner.isDestroyed()) return false;
						const { response } = await dialog.showMessageBox(owner, {
							type: "question",
							buttons: [sheet.actionLabel, sheet.cancelLabel],
							defaultId: 1,
							cancelId: 1,
							noLink: true,
							message: sheet.message,
							detail: sheet.detail,
							signal,
						});
						return response === 0 && !signal.aborted;
					},
					confirmations: meshPairingConfirmations,
					configDir: () => quickSendConfigDir(),
					forward: sendDesktop,
				};
				return pairingRequest.op === "pairings.confirm"
					? confirmMeshPairing(pairingRequest, host)
					: answerMeshPairing(pairingRequest, host);
			},
			/*
			 * Every queued-ask answer passes here on its way out (`ask-attest.ts`): main
			 * tries to prove it is the operator's, silently, then sends the same body.
			 * Only the main window can be proven, so the sender is checked against it
			 * alone, exactly as for the pairing card; any other window just sends.
			 */
			(event, answer, forward) => {
				const host: AskAttestHost = {
					...operatorAttestReads(event),
					readAsks: () => sendDesktop({ op: "asks.list" }),
					configDir: () => quickSendConfigDir(),
					log: (line) => logger.warn(line, LogFileType.BACKEND),
					/*
					 * START A PARKED RUNTIME (a-f372): the listener lives inside it, and
					 * asks are often answered hours later. A bare `sessions.warm` from main
					 * spawns nothing (`session-engage.ts` header), so this does what opening
					 * the session does. A runtime that is already up without a listener (an
					 * older core) will never have one: say so at once instead of waiting.
					 */
					ensureListener: async (sessionId, signal) => {
						if (
							sessionHasRuntime(
								await backendService.servingSessionFleet(),
								sessionId,
							) !== false
						)
							return existsSync(
								askAttestSocketPath(quickSendConfigDir(), sessionId),
							);
						const relay = backendService.getStreamRelay();
						const outcome = await engageSessionThroughStream({
							sessionId,
							beatMs: ASK_ENGAGE_BEAT_MS,
							subscribe: (id, emit) =>
								relay.subscribe({ sessionId: id }, (frame) => {
									if (frame.kind === "data")
										emit({ kind: "data", data: frame.data });
									else if (frame.kind === "error")
										emit({ kind: "error", detail: frame.detail });
									else emit({ kind: "end" });
								}),
							unsubscribe: (streamId) => relay.unsubscribe(streamId),
							watch: (subscriptionId) =>
								backendService.requestDesktop({
									op: "sessions.watch",
									sessionId,
									subscriptionId,
									visible: true,
									canNotify: false,
								}),
							warm: (id) =>
								backendService.requestDesktop({
									op: "sessions.warm",
									sessionId: id,
								}),
							// Once the attempt is over (abort), stop holding: a live runtime
							// reads true, an abandoned one ends the engage on its next poll.
							hasRuntime: async () =>
								signal.aborted
									? true
									: sessionHasRuntime(
											await backendService.servingSessionFleet(),
											sessionId,
										),
							sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
							now: () => Date.now(),
							log: (line) => logger.info(line, LogFileType.BACKEND),
						});
						if (!outcome.engaged)
							logger.warn(
								`Ask attest: no runtime for ${sessionId}: ${outcome.reason ?? "no reason given"}`,
								LogFileType.BACKEND,
							);
						return outcome.engaged;
					},
				};
				return askAnswers.send(answer, host, forward);
			},
			// Non-tab favicons for `web_search` / `web_fetch` header icons.
			getSiteFaviconResolver(),
			/*
			 * Every chat message passes here on its way out (`message-attest.ts`): when
			 * the operator typed it into this app's main window, main silently attests
			 * the exact text to the session's runtime (`operator_message_attest`), so a
			 * chat answer the runtime settles with `ask_withdraw answered_in_chat` can
			 * count as the operator's. The gate and reads are the ask answer's own
			 * (`operatorAttestReads`); an ordinary message never starts a runtime, the
			 * proof runs beside the already-forwarded send (never before it), and any
			 * miss logs asynchronously and never gates.
			 */
			(event, message, forward) => {
				const host: MessageAttestHost = {
					...operatorAttestReads(event),
					configDir: () => quickSendConfigDir(),
					shouldAttest: (sessionId) => openAskTracker.shouldAttest(sessionId),
					log: (line) => logger.warn(line, LogFileType.BACKEND),
				};
				return proveOperatorMessage(message, host, forward);
			},
		);
		/*
		 * THE USER'S TELEMETRY CONSENT (Settings → Privacy). Only the main window's
		 * trusted main frame may read or change it — the mini-view and every other
		 * document is refused, like the other desktop controls. `set` persists to
		 * `userData` and broadcasts to every window so the renderer's analytics
		 * client starts or stops immediately.
		 */
		const authorizeTelemetryConsent = (event: Electron.IpcMainInvokeEvent) => {
			if (!isAdmittedSender(event, [{ window: mainWindow, url: rendererUrl }]))
				throw new Error("This window cannot change telemetry consent.");
		};
		ipcMain.handle(TELEMETRY_CONSENT_GET_CHANNEL, (event) => {
			authorizeTelemetryConsent(event);
			return telemetryConsentState();
		});
		ipcMain.handle(TELEMETRY_CONSENT_SET_CHANNEL, (event, optedIn: unknown) => {
			authorizeTelemetryConsent(event);
			// Only a literal `true` is consent; anything else is an opt-out.
			return setTelemetryConsent(optedIn === true);
		});
		registerQwenVoiceIPC(() => mainWindow, rendererUrl, {
			getEnabled: () => qwenVoice.isEnabled(),
			setEnabled: async (on) => {
				if (!writeQwenVoiceEnabled(app.getPath("userData"), on))
					throw new Error("Could not save the voice setting.");
				await qwenVoice.setEnabled(on);
				for (const window of BrowserWindow.getAllWindows())
					if (!window.isDestroyed())
						window.webContents.send("voice.qwen.enabled", on);
				return on;
			},
			result: (input) => qwenVoice.result(input),
			speak: (input) => qwenVoice.speak(input),
			start: (reason) => qwenVoice.start(reason),
			getStatus: () => qwenVoice.getStatus(),
			openMicSettings: openMicrophoneSettings,
			pause: () => qwenVoice.pause(),
			resume: () => qwenVoice.resume(),
			setMuted: (muted) => qwenVoice.setMuted(muted),
			setVolume: (percent) => byokPagePort.setVolume(percent),
			setKeepReading: (on) => byokVoice.setKeepReading(on),
			cancelPlayback: () => qwenVoice.cancelPlayback(),
		});

		// Both app documents may read recording state; only the main window's
		// main frame may publish panel/fixed claims.
		const recordingSenders = () => [
			...(mainWindow === null
				? []
				: [{ window: mainWindow, url: rendererUrl }]),
			...(miniView === null
				? []
				: [{ window: miniView.window, url: miniViewUrlFor(rendererUrl) }]),
		];
		/*
		 * Settings' "Send test notification" (`notification-test.ts`): one real
		 * banner through the shared sound helper. Only the main window's main
		 * frame may ask; a headless run answers `suppressed` and raises nothing.
		 */
		ipcMain.removeHandler(NOTIFICATION_TEST_CHANNEL);
		ipcMain.handle(NOTIFICATION_TEST_CHANNEL, (event) => {
			const owner = mainWindow;
			if (
				!owner ||
				owner.isDestroyed() ||
				!isAdmittedSender(event, [{ window: owner, url: rendererUrl }])
			)
				throw new Error("This window cannot send a test notification.");
			return sendTestNotification({
				windowRaise: windowLaunch.show,
				sound: () => notificationSound,
			});
		});
		ipcMain.removeHandler("recording-shortcut:get");
		ipcMain.handle("recording-shortcut:get", (event) => {
			if (!isAdmittedSender(event, recordingSenders()))
				throw new Error("This window cannot read the recording shortcut.");
			return recordingShortcut.getState();
		});
		ipcMain.removeAllListeners("recording-shortcut:claims");
		ipcMain.on("recording-shortcut:claims", (event, rev, claims) => {
			const owner = mainWindow;
			if (
				!owner ||
				owner.isDestroyed() ||
				!isAdmittedSender(event, [{ window: owner, url: rendererUrl }])
			) {
				return;
			}
			recordingShortcut.setClaims(rev, claims);
		});
		/*
		 * THE PASTE'S PLAIN TEXT, SYNCHRONOUSLY (issue #1573). On macOS a paste
		 * whose pasteboard holds a file hands the renderer's `paste` event only
		 * `types: ["Files"]` with `getData("text/plain") === ""`, yet Chromium's
		 * default insert still types the pasteboard's plain string - the file's
		 * name - into the composer (measured on Electron 45.1.0, QA round 1). The
		 * handler must decide inside the event whether to cancel that insert, so
		 * it asks here with `sendSync`; the reply waits for Electron 45's
		 * promise-only `clipboard.readText()`, and the renderer stays blocked only
		 * for that one read.
		 *
		 * The same two documents that mount the chat composer may ask (main window
		 * and mini view). A refused or failed read STILL answers `""`: a `sendSync`
		 * with no `returnValue` never returns, which would freeze the renderer, and
		 * `""` is the fail-safe answer (the paste keeps its default insert).
		 */
		ipcMain.removeAllListeners("clipboard:paste-plain-text");
		ipcMain.on("clipboard:paste-plain-text", (event) => {
			if (!isAdmittedSender(event, recordingSenders())) {
				event.returnValue = "";
				return;
			}
			// Bound `sendSync` wait so a wedged OS pasteboard never freezes the renderer.
			let settled = false;
			const finish = (value: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				event.returnValue = value;
			};
			const timeout = setTimeout(() => finish(""), 1500);
			timeout.unref?.();
			clipboard.readText().then(
				(text) => finish(text),
				() => finish(""),
			);
		});
		ipcMain.removeAllListeners("recording-shortcut:pending");
		ipcMain.on("recording-shortcut:pending", (event, value) => {
			const owner = mainWindow;
			if (
				!owner ||
				owner.isDestroyed() ||
				!isAdmittedSender(event, [{ window: owner, url: rendererUrl }]) ||
				(value !== undefined && typeof value !== "string")
			) {
				return;
			}
			recordingShortcut.markPending(value);
		});
		recordingShortcut.onChange((state) => {
			for (const window of [mainWindow, miniView?.window]) {
				if (window && !window.isDestroyed())
					window.webContents.send("recording-shortcut:change", state);
			}
		});

		/*
		 * The renderer dev driver's channels, present ONLY in an armed launch.
		 *
		 * Placed next to `registerDesktopIPC` because it is the same kind of
		 * thing — a main-owned surface the window may call — and registered
		 * BEFORE the first window is created, so the window cannot invoke a
		 * `dev-driver-*` channel before its handler exists and get Electron's
		 * "No handler registered" for a driver that is in fact armed. (The
		 * preload learns the frames directory from its own synchronous `argv`
		 * entry rather than from an IPC handshake — see the note on
		 * `DEV_DRIVER_ARG` in `src/main/dev-driver.ts` for why — so what the
		 * ordering protects is the capture call a scene makes later, not a
		 * handshake.) It reuses the same single trusted-renderer URL: a second
		 * spelling of "the trusted document" is how one of the two drifts.
		 */
		if (devDriverArming.armed && devDriverArming.outDir) {
			registerDevDriverIPC({
				window: () => mainWindow,
				expectedUrl: rendererUrl,
				outDir: devDriverArming.outDir,
				identity: {
					windowMode: windowLaunch.mode,
					appVersion: app.getVersion(),
					platform: process.platform,
				},
			});
		}

		/*
		 * Opening a file, and revealing one, both go through `resolveUserPath`.
		 *
		 * They used to spell the path themselves, which is how a `~/…` target
		 * failed: `shell.openPath` does not expand a tilde, so every path the
		 * transcript now renders as a link - and every path the agent writes that
		 * way, which is most of them - opened nothing at all. `read-file`,
		 * `save-file` and `file-exists` already routed through the helper; these
		 * two are the handlers that did not, and the ONE resolution rule is what
		 * keeps them agreeing with the rest of the app about which file a path
		 * names.
		 *
		 * Both answer with an OUTCOME rather than `void`, because both used to
		 * discard the half that says whether anything happened: `shell.openPath`
		 * RETURNS its error string (it does not throw), and `showItemInFolder`
		 * returns nothing at all - and reveals the parent of a path that does not
		 * exist without complaint. The transcript's link toolbar renders that
		 * answer (`No file at …`) instead of a press that looks broken.
		 */
		ipcMain.handle(
			"open-file",
			async (_, filePath: string): Promise<FileActionOutcome> => {
				const resolved = resolveUserPath(filePath);
				try {
					const failure = await shell.openPath(resolved);
					if (failure) {
						return { ok: false, resolved, error: failure };
					}
					return { ok: true, resolved };
				} catch (error) {
					console.error("Error opening file:", error);
					return {
						ok: false,
						resolved,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			},
		);

		ipcMain.handle(
			"read-file",
			async (
				_,
				filePath: string,
				encoding: BufferEncoding = "utf-8",
			): Promise<ReadFileResponse> => {
				try {
					const data = await readFile(resolveUserPath(filePath), encoding);
					return { success: true, data };
				} catch (error) {
					logger.error("Error reading file:", LogFileType.BACKEND, error);
					return { success: false, error };
				}
			},
		);

		/*
		 * WHO MAY ASK MAIN TO LOOK AT A LOCAL FILE (`probe-files`, `read-file-bytes`).
		 *
		 * Previews now route AGENT-SUPPLIED paths into these two channels (message
		 * attachments, composer tiles, Files-grid thumbnails), and their path rule
		 * is only `~`/cwd resolution, a `stat` and the 64 MiB cap - there is no root
		 * list, because the app is the user's own and the user may open any file
		 * they can read. What keeps a foreign document away from them is therefore
		 * the SENDER: the main frame of one of the app's own windows, on that
		 * window's own trusted document - the same test the desktop plane applies
		 * (`isAdmittedSender`). Two windows qualify and each is admitted only on its
		 * own URL: the main window, and the Quick send mini view, whose composer
		 * renders attachment tiles and resolves `@` mentions through these channels.
		 * A sandboxed preview frame never gets this far (it has no `window.api`),
		 * so this is a second lock, not the only one.
		 */
		const trustedLocalFileSenders = () => [
			{ window: mainWindow, url: rendererUrl },
			...(miniView === null
				? []
				: [{ window: miniView.window, url: miniViewUrlFor(rendererUrl) }]),
		];
		const authorizeLocalFileSender = (
			event: Parameters<typeof isAdmittedSender>[0],
			what: string,
		): void => {
			if (!isAdmittedSender(event, trustedLocalFileSenders())) {
				throw new Error(`This window cannot ${what}.`);
			}
		};

		/*
		 * Existence and identity for the Files panel, in one batched call.
		 *
		 * The renderer cannot stat (`nodeIntegration: false`,
		 * `contextIsolation: true`), and per-tile calls would be a stat storm while
		 * a turn is streaming: one probe per record delta, each carrying up to 64
		 * paths, is the shape that stays cheap. The answer carries the RESOLVED
		 * path, which is what makes it usable as the store's dedupe key —
		 * `~/a.md` and `/Users/you/a.md` are one file, and the panel must not show
		 * them as two.
		 *
		 * A path that resolves into nowhere is reported `exists: false` rather than
		 * dropped: "the agent wrote this and it is gone" is a fact the tile states,
		 * and silently filtering it would recreate the original complaint from the
		 * other side.
		 *
		 * The probing itself — and the reason it must never be synchronous — lives
		 * in `probeFiles` in `./directory-listing`, where
		 * `scripts/directory-listing.test.mjs` exercises it without booting
		 * Electron: a remote session's transcript mentions `/home/ec2-user/...`
		 * paths, and on macOS `/home` is an autofs map whose missing-path lookups
		 * cost a measured 266-275 ms each, so the synchronous shape this wiring
		 * used to carry (a `statSync` per path, inside this handler) blocked the
		 * main thread for 8.00 s on a 30-path batch and held a warm remote open at
		 * 2.4-3.2 s before first paint. This handler is wiring only: filter the
		 * non-strings, hand over `home`, answer.
		 */
		ipcMain.handle(
			"probe-files",
			async (
				event,
				paths: unknown,
				cwd?: string,
				options?: { fresh?: boolean },
			): Promise<ProbedFile[]> => {
				authorizeLocalFileSender(event, "probe files");
				const asked = Array.isArray(paths)
					? paths.filter((path): path is string => typeof path === "string")
					: [];
				/*
				 * `fresh` is the watcher's opt-out of the answer cache (see
				 * `probeFiles`); it is read as a strict boolean because the option
				 * arrives over IPC, and anything else is the default - a caller
				 * cannot turn caching off for everyone by sending garbage.
				 */
				const fresh = options?.fresh === true;
				return await probeFiles(
					asked,
					cwd,
					app.getPath("home"),
					undefined,
					undefined,
					fresh,
				);
			},
		);

		/*
		 * One directory's listable entries, for a picker that offers rows from the
		 * filesystem.
		 *
		 * WHY THIS EXISTS AT ALL: the renderer cannot read a directory and
		 * `probe-files` answers existence, not membership, so a picker over the working
		 * directory has nothing to offer without it. It is ONE level by construction:
		 * a recursive walk on a keystroke path is the cost `scan_directory` in the
		 * harness spends a module docstring refusing, and deepening is the caller's
		 * business — it asks again for the directory the user typed a `/` into.
		 *
		 * The path goes through the SAME `resolveUserPath` as every other local-file
		 * handler, so `~`, a relative path and an absolute path mean here exactly what
		 * they mean to `probe-files` — the two calls a picker makes per keystroke
		 * cannot disagree about which directory they are describing.
		 */
		ipcMain.handle(
			"list-directory",
			async (_, dir: unknown, cwd?: string): Promise<DirectoryListing> => {
				const target = typeof dir === "string" && dir.length > 0 ? dir : ".";
				/*
				 * AWAITED, not returned bare, because this handler is on the ONE process
				 * that serves every other IPC in the app. `listDirectory` reads the
				 * directory asynchronously and bounds its own candidate list
				 * (`DIRECTORY_SCAN_LIMIT`), which is what keeps a pathological directory
				 * from stalling the window: a synchronous `readdir` of 200,000 entries
				 * measured 236ms of blocked main thread on a 60ms-debounced keystroke path.
				 */
				return await listDirectory(resolveUserPath(target, cwd));
			},
		);

		// Same sender gate as file reads; only the existing guest's status enum escapes.
		ipcMain.handle("pdf-viewer-status", async (event, blobUrl: unknown) => {
			authorizeLocalFileSender(event, "inspect its PDF viewer");
			return pdfViewerStatus(event.sender, blobUrl, trustedRendererDocuments());
		});

		/*
		 * Bytes for the in-app viewers, capped and named.
		 *
		 * Why not `read-file`: a PDF or a PNG has no text encoding, and the
		 * alternative this replaces was base64 - a third again the size, decoded on
		 * the far side, held as a string in the renderer and (for a document the
		 * user then edited) written into `localStorage`. `Uint8Array` crosses IPC
		 * by structured clone with no encoding step at all.
		 *
		 * The cap is checked BEFORE the read, against `stat`, so a 2 GB file is
		 * refused without allocating anything. That is what makes the refusal
		 * specific enough for the viewer to say "too large to preview" and offer
		 * the OS instead of showing a spinner that never finishes.
		 */
		ipcMain.handle(
			"read-file-bytes",
			async (
				event,
				filePath: string,
				maxBytes: number = MAX_FILE_READ_BYTES,
				preview?: unknown,
			): Promise<ReadFileBytesResponse> => {
				if (!isAdmittedSender(event, trustedLocalFileSenders())) {
					// Answered, not thrown: every caller of this channel is a
					// `useFileBlobUrl` that renders `unavailable` from the shape, and
					// a refusal that threw would surface as an `unreadable` with the
					// engine's wrapping instead of this sentence.
					return {
						success: false,
						code: "unreadable",
						error: "This window cannot read local files.",
					};
				}
				const cap =
					Number.isFinite(maxBytes) && maxBytes > 0
						? Math.min(maxBytes, MAX_FILE_READ_BYTES)
						: MAX_FILE_READ_BYTES;
				try {
					const resolved = resolveUserPath(filePath);
					// Same sender and input cap as raw reads; only explicitly opted-in
					// HEIF previews ask the OS for a display derivative.
					if (
						process.platform === "darwin" &&
						(preview === "thumbnail" || preview === "viewer") &&
						isHeifPath(resolved)
					) {
						return await readHeifPreview(resolved, preview, cap);
					}
					let fileStat: Awaited<ReturnType<typeof stat>>;
					try {
						fileStat = await stat(resolved);
					} catch (statError) {
						const code = (statError as NodeJS.ErrnoException | null)?.code;
						if (code === "ENOENT" || code === "ENOTDIR") {
							return {
								success: false,
								code: "not-found",
								error: `No file at ${resolved}`,
							};
						}
						throw statError;
					}
					if (!fileStat.isFile()) {
						return {
							success: false,
							code: "not-a-file",
							error: `${resolved} is not a regular file`,
						};
					}
					if (fileStat.size > cap) {
						return {
							success: false,
							code: "too-large",
							error: `${resolved} is ${fileStat.size} bytes, over the ${cap}-byte preview cap`,
							sizeBytes: fileStat.size,
						};
					}
					// Avoid a redundant memcpy when `readFile` returned an unpooled,
					// exclusively owned Buffer (the common case for files >= half of
					// `Buffer.poolSize`). Pooled slices are still copied so structured
					// clone never retains the shared pool buffer on the renderer side.
					const buffer = await readFile(resolved);
					const bytes =
						buffer.byteOffset === 0 &&
						buffer.byteLength === buffer.buffer.byteLength &&
						buffer.buffer instanceof ArrayBuffer
							? new Uint8Array(buffer.buffer)
							: new Uint8Array(buffer);
					return {
						success: true,
						data: bytes,
						sizeBytes: buffer.byteLength,
					};
				} catch (error) {
					logger.error("Error reading file bytes:", LogFileType.BACKEND, error);
					return {
						success: false,
						code: "unreadable",
						error: error instanceof Error ? error.message : String(error),
					};
				}
			},
		);

		/*
		 * One composer attachment, read and POSTed to the daemon.
		 *
		 * The sender gate is the SAME as `read-file-bytes` above and for the same
		 * reason: this channel turns a path into bytes leaving the machine. It is
		 * additionally the only door that attaches the daemon's bearer token, so a
		 * foreign frame that somehow acquired `window.api` could not reach the
		 * attachment store without it.
		 *
		 * Answers a discriminant rather than throwing, because the composer renders
		 * the `error` string in its refusal and a structured-clone-stripped Error
		 * would arrive with nothing it can read.
		 */
		ipcMain.handle(
			"upload-attachment",
			async (
				event,
				source: AttachmentUploadSource,
			): Promise<AttachmentUploadResult> => {
				if (!isAdmittedSender(event, trustedLocalFileSenders())) {
					return {
						success: false,
						code: "unreadable",
						error: "This window cannot read local files.",
					};
				}
				// Only the path form has a path to resolve; a pasted file's bytes
				// arrive in the data URL it was stored as.
				const resolved =
					source.kind === "path"
						? { ...source, path: resolveUserPath(source.path) }
						: source;
				return uploadAttachment({
					source: resolved,
					backendUrl: backendService.getBackendUrl(),
					token: backendService.getDesktopToken(),
				});
			},
		);

		/*
		 * Vetted, not forwarded: the renderer's `window.api.openExternal` takes any
		 * string, and `shell.openExternal` launches whatever the OS maps the scheme
		 * to. Every caller in the renderer passes an http(s) link (or an update
		 * remedy's page). The outcome travels back to the caller (round-2 R-4): a
		 * refusal is what the caller's toast renders, instead of a press that
		 * resolved quietly and looked broken. The anchor path has no caller to
		 * answer - its refusals are pushed on `EXTERNAL_OPEN_REFUSED_CHANNEL` (see
		 * `guardWindowOpen`'s `notifyRefused`).
		 */
		ipcMain.handle("open-external", async (_, url) => openExternalVetted(url));

		ipcMain.handle(
			"show-item-in-folder",
			async (_, filePath: string): Promise<FileActionOutcome> => {
				const resolved = resolveUserPath(filePath);
				/*
				 * The existence check is the handler's own, because
				 * `showItemInFolder` has no answer to give: it returns nothing and
				 * reveals the parent directory of a path that is not there, so
				 * without this the reader watches Finder open somewhere they did
				 * not ask for and reads that as the app being wrong about the path.
				 *
				 * `throwIfNoEntry: false` rather than a try/catch around the happy
				 * path, the same way `directory-exists` does it: a missing path is an
				 * ordinary `undefined`, and only a genuine fault (permission, a
				 * broken mount) reaches the catch.
				 */
				try {
					await stat(resolved);
				} catch (statError) {
					const code = (statError as NodeJS.ErrnoException | null)?.code;
					if (code === "ENOENT" || code === "ENOTDIR") {
						return { ok: false, resolved, error: `No file at ${resolved}` };
					}
					return {
						ok: false,
						resolved,
						error:
							statError instanceof Error
								? statError.message
								: String(statError),
					};
				}
				try {
					shell.showItemInFolder(resolved);
					return { ok: true, resolved };
				} catch (error) {
					console.error("Error showing item in folder:", error);
					return {
						ok: false,
						resolved,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			},
		);

		ipcMain.handle(
			"save-file",
			async (
				_,
				filePath: string,
				content: string,
				encoding: BufferEncoding = "utf-8",
			) => {
				try {
					await writeFile(resolveUserPath(filePath), content, encoding);
				} catch (error) {
					logger.error("Error saving file:", LogFileType.BACKEND, error);
					throw error; // Re-throw the error to be caught by the renderer
				}
			},
		);

		ipcMain.handle("file-exists", async (_, filePath: string) => {
			try {
				await access(resolveUserPath(filePath));
				return true;
			} catch {
				return false;
			}
		});

		/*
		 * Distinct from `file-exists` because the working-directory chip needs
		 * "is this a directory the agent can start in", and `existsSync` answers
		 * yes for `/etc/hosts` - a regular file, which `sessions.create` then
		 * rejects much later with an error rendered far from the control that
		 * caused it. `statSync` is the only call that separates the two, and it
		 * has to run here: the renderer has no fs access by design.
		 *
		 * `throwIfNoEntry: false` rather than a try/catch around the happy path,
		 * so a missing path is an ordinary `undefined` and only a genuine fault
		 * (permission, a broken mount) reaches the catch. Both answer `false`:
		 * the caller's question is "can the agent work here", and a directory it
		 * cannot stat is not one.
		 */
		ipcMain.handle("directory-exists", async (_, dirPath: string) => {
			try {
				return (await stat(resolveUserPath(dirPath))).isDirectory();
			} catch {
				return false;
			}
		});

		ipcMain.handle("show-open-dialog", async (event, options) => {
			/*
			 * THE DIALOG BELONGS TO THE WINDOW THAT ASKED (mini restyle, risk R3).
			 * The handler used to parent every picker to `mainWindow`, so a file
			 * picker opened from the mini view sheared onto the MAIN window while
			 * the mini - which hides itself on blur by design - read the focus
			 * change as "the user left" and dismissed out from under its own
			 * dialog. Parenting to the sender's window makes the sheet part of the
			 * mini, and the broadcast latch below covers the platforms and
			 * situations where focus still moves.
			 */
			// The armed rig's queue answers FIRST, before any window is needed: a
			// paperclip press in a headless scene has a parent, but the answer must not
			// depend on the dialog sheet's own plumbing. See `dev-driver-attach.ts`.
			if (attachQueue.paths.length > 0) {
				const filePaths = attachQueue.paths.splice(0);
				console.log(
					`[dev-driver] answered the file dialog with ${filePaths.length} queued path(s)`,
				);
				return { canceled: false, filePaths };
			}
			const parent = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
			if (!parent) {
				logger.error(
					"Cannot show open dialog: no window can own it.",
					LogFileType.BACKEND,
				);
				return { canceled: true, filePaths: [] };
			}
			/* The mini window, pinned in a local: `miniView` is module state and the
			   awaits below invalidate the narrowing. */
			const mini = miniView;
			const fromMini =
				mini !== null &&
				!mini.window.isDestroyed() &&
				event.sender === mini.window.webContents;
			const dialogPayload: MiniViewDialogPayload = { open: true };
			if (fromMini)
				mini.window.webContents.send(MINI_VIEW_DIALOG, dialogPayload);
			try {
				const result = await dialog.showOpenDialog(
					parent,
					withRememberedDirectory(
						"open-file",
						options,
						pickerFallbackDirectory(),
					),
				);
				rememberPickedDirectory("open-file", result.filePaths);
				return result;
			} finally {
				if (fromMini && mini !== null && !mini.window.isDestroyed())
					mini.window.webContents.send(MINI_VIEW_DIALOG, {
						open: false,
					} satisfies MiniViewDialogPayload);
			}
		});

		// --- Directory Selection IPC Handler ---
		ipcMain.handle("select-directory", async () => {
			// Ensure mainWindow is available
			if (!mainWindow) {
				logger.error(
					"Cannot show select directory dialog: mainWindow is not available.",
					LogFileType.BACKEND,
				);
				return undefined;
			}
			const directoryOptions: Electron.OpenDialogOptions = {
				properties: ["openDirectory"],
				title: "Select Working Directory", // More appropriate title
				buttonLabel: "Select Folder", // Correct button label
			};
			const result = await dialog.showOpenDialog(
				mainWindow,
				withRememberedDirectory(
					"select-directory",
					directoryOptions,
					pickerFallbackDirectory(),
				),
			);
			rememberPickedDirectory("select-directory", result.filePaths, true);

			if (!result.canceled && result.filePaths.length > 0) {
				return result.filePaths[0]; // Return the selected path
			}
			return undefined; // Return undefined if canceled or no path selected
		});

		ipcMain.handle("select-file", async () => {
			if (!mainWindow) {
				logger.error(
					"Cannot show open file dialog: mainWindow is not available.",
					LogFileType.BACKEND,
				);
				return undefined;
			}
			const fileOptions: Electron.OpenDialogOptions = {
				properties: ["openFile"],
				title: "Select File",
				buttonLabel: "Open",
			};
			const result = await dialog.showOpenDialog(
				mainWindow,
				withRememberedDirectory(
					"select-file",
					fileOptions,
					pickerFallbackDirectory(),
				),
			);
			rememberPickedDirectory("select-file", result.filePaths);

			if (!result.canceled && result.filePaths.length > 0) {
				const filePath = result.filePaths[0];
				try {
					const extension = filePath.split(".").pop() || "";
					const isSpreadsheet = BASE64_FILE_EXTENSIONS.includes(
						extension.toLowerCase(),
					);

					const data = await readFile(
						filePath,
						isSpreadsheet ? "base64" : "utf8",
					);
					return { path: filePath, content: data };
				} catch (error) {
					logger.error("Error reading file:", LogFileType.BACKEND, error);
					return undefined;
				}
			}
			return undefined;
		});

		// Add IPC handlers for system information
		ipcMain.handle("get-app-version", () => {
			return app.getVersion();
		});

		// Add IPC handler to get the user's home directory
		ipcMain.handle("get-home-directory", () => {
			return app.getPath("home");
		});

		ipcMain.handle("get-platform-info", () => {
			return {
				platform: process.platform,
				arch: process.arch,
				nodeVersion: process.versions.node,
				electronVersion: process.versions.electron,
				chromeVersion: process.versions.chrome,
			};
		});

		/*
		 * The server-status signal, answered by MAIN.
		 *
		 * The renderer used to decide "is the server online" by fetching `/health`
		 * itself, from the packaged app's `file://` document. That makes a CORS
		 * decision - and, on a claimed daemon, the origin allowlist - into a liveness
		 * signal, so a change in the backend's origin handling reports a healthy
		 * server as down. That is the reported failure. Main sends no Origin and
		 * holds the bearer, so it is the only process that can answer honestly, and
		 * the only one that knows whether the daemon it attached to is still the
		 * daemon it attached to.
		 *
		 * A pull (`backend-status`) plus a push (`backend-status-changed`): the pull
		 * so a window that opens later is not left waiting for the next transition,
		 * the push so a state change reaches the renderer within one probe interval.
		 */
		ipcMain.handle(BACKEND_STATUS_CHANNEL, () =>
			backendService.getStatusSnapshot(),
		);
		/*
		 * The banner's Retry, as a verb rather than a re-read.
		 *
		 * Re-reading the snapshot cannot cause a reconnection - main's own recovery
		 * timer is the only thing that could - so a renderer that only pulled the
		 * snapshot rendered a Retry that did nothing in the one state that offers
		 * one. This asks main to try now and answers with what it observed.
		 */
		ipcMain.handle(BACKEND_RECONNECT_CHANNEL, () =>
			backendService.reconnectNow(),
		);
		/*
		 * The start-up panel's Restart. Quiet: its outcome is drawn by the same
		 * panel from the start-up record, so a failure must not also raise a
		 * modal over the window that already shows it.
		 */
		ipcMain.handle(BACKEND_RESTART_CHANNEL, async () => {
			await backendService.restart({ quiet: true });
			return backendService.getStatusSnapshot();
		});
		backendService.onStatusChange((snapshot) => {
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send(BACKEND_STATUS_EVENT, snapshot);
			}
			activeUpdateService?.observeAttachedPromotion();
		});

		// Reclaim leaked `<userData>/python-bytecode-cache` entries accumulated by
		// older builds that forced `PYTHONPYCACHEPREFIX` on out-of-bundle installs.
		// Deferred, bounded, non-blocking, and unref'd so it never delays startup
		// or holds the app open on quit.
		const bytecodePruneAbort = new AbortController();
		const bytecodePruneTimer = setTimeout(() => {
			void pruneStalePythonBytecodeCache({
				userDataDir: app.getPath("userData"),
				hasInBundlePython: () => hasInBundlePythonRuntime(),
				signal: bytecodePruneAbort.signal,
			})
				.then((result) => {
					if (result.removedEntries > 0) {
						logger.info(
							`Pruned ${result.removedEntries} stale python-bytecode-cache entry(s) (${result.remainingEntries} remaining).`,
							LogFileType.BACKEND,
						);
					}
				})
				.catch((error) => {
					logger.warn(
						`Stale python-bytecode-cache cleanup skipped: ${error instanceof Error ? error.message : String(error)}`,
						LogFileType.BACKEND,
					);
				});
		}, 20_000);
		bytecodePruneTimer.unref();
		app.once("before-quit", () => {
			clearTimeout(bytecodePruneTimer);
			bytecodePruneAbort.abort();
		});

		// Check if backend manager is disabled via environment variable
		const isBackendManagerDisabled =
			process.env.VITE_DISABLE_BACKEND_MANAGER === "true";

		/*
		 * Discovery runs UNCONDITIONALLY, including when the manager is disabled.
		 * The flag means "do not spawn or kill a daemon", never "assume one
		 * exists": running it only in the enabled branch is why an app configured
		 * with the flag could not see the operator's own TUI-started daemon - it
		 * never looked, so it never found it, and every conversation opened empty
		 * (design §3.7).
		 */
		const hasExternalBackend = await backendService.checkExistingBackend();

		/*
		 * A NAMED BACKEND THAT COULD NOT BE ATTACHED TO ENDS HERE.
		 *
		 * Everything below answers `hasExternalBackend === false` by finding or
		 * making a backend: discovery is skipped, `start()` is reached, and on the
		 * managed-path conditions the installer runs. All of those are the wrong
		 * answer to "the daemon you named is not serving, or does not accept this
		 * token" - they turn a diagnosable misconfiguration into a DIFFERENT daemon,
		 * minutes later, inside the same process. The manager recorded why the
		 * attach failed at the point it failed, so this reports that and stops.
		 */
		if (backendAttach.kind === "attach" && !hasExternalBackend) {
			reportAttachFailure(
				backendService.lastAttachFailure() ??
					`This launch named ${backendAttach.baseUrl} as its backend, but nothing was attached to it.`,
			);
			app.exit(1);
			return;
		}

		/*
		 * Only an app permitted to manage a daemon may install or start one. A
		 * disabled manager keeps looking (its probe loop re-discovers on every
		 * tick) and reports what it finds, which is what lets a daemon started
		 * after the app gets picked up without a restart.
		 */
		if (hasExternalBackend && isBackendManagerDisabled) {
			// A daemon was found with the manager disabled: nothing to install and
			// nothing to spawn, which is the whole of that flag's meaning.
			logger.info(
				"Discovered a daemon; the backend manager is configured not to spawn or kill one.",
				LogFileType.BACKEND,
			);
		} else if (!hasExternalBackend && isBackendManagerDisabled) {
			// Nothing was found and this app may not start a daemon. `start()` is
			// still the right call: with the flag set it spawns nothing - it
			// publishes the state and ARMS THE PROBE LOOP, so a daemon the operator
			// starts a minute from now is attached without restarting the app. Its
			// `false` is the honest answer here and must not quit the app.
			//
			// `reuseDiscovery` because the pass above ran in this same startup tick:
			// the verdict it recorded (nothing found, and whether a live record
			// forbids spawning) is what this call decides on, so a second sweep of
			// the record directory could only repeat it.
			await backendService.start({ reuseDiscovery: true });
		}

		/*
		 * For windowed first-run installs, open the main window immediately after
		 * installation finishes (so `<BackendStartupPanel />` shows live startup
		 * progress, Retry, and Copy diagnostics) rather than leaving a ~96s
		 * windowless gap while up to 3 × 30s backend start attempts run.
		 */
		let deferPostInstallStart = false;

		if (!hasExternalBackend && !isBackendManagerDisabled) {
			// Check if local-operator command exists globally
			const hasGlobalCommand = await backendService.checkLocalOperatorExists();

			// If local-operator doesn't exist globally and our backend is not installed
			if (!hasGlobalCommand && !(await backendInstaller.isInstalled())) {
				// The installer's finally may emit the last-window close before this await returns.
				headlessFirstRunSetup.begin();
				let installSuccess: boolean;
				try {
					installSuccess = await backendInstaller.install(windowLaunch.show);
				} catch (error) {
					if (windowLaunch.mode !== "headless") throw error;
					if (quitState.isQuitting()) return;
					logger.error(
						"Backend installation threw",
						LogFileType.INSTALLER,
						error,
					);
					if (headlessFirstRunSetup.settle("install-failed")) return;
					throw error;
				}
				if (windowLaunch.mode === "headless" && quitState.isQuitting()) return;
				// If installation was cancelled or failed, quit the app
				if (!installSuccess) {
					if (headlessFirstRunSetup.settle("install-failed")) return;
					logger.error(
						"Backend installation cancelled or failed, quitting app",
						LogFileType.INSTALLER,
					);
					app.quit();
					return; // Exit early to prevent window creation
				}

				// Windowed launch: open the main window right away and start the
				// backend immediately afterward so the user sees live startup progress
				// and actionable recovery controls with zero windowless gap.
				if (windowLaunch.mode !== "headless") {
					deferPostInstallStart = true;
				} else {
					// Headless launch: settle backend startup synchronously before exit/handoff.
					logger.info(
						"Attempting to start backend service after installation",
						LogFileType.INSTALLER,
					);
					let startAttempts = 0;
					let backendStarted = false;

					while (
						startAttempts < FIRST_RUN_MAX_START_ATTEMPTS &&
						!backendStarted
					) {
						if (quitState.isQuitting()) return;
						try {
							const started = await runHeadlessFirstRunAttempt(
								// Native failure dialogs can stop the main thread (and its watchdog).
								() => backendService.start({ quiet: true }),
								HEADLESS_FIRST_RUN_ATTEMPT_MS,
							);
							if (started === null) {
								if (quitState.isQuitting()) return;
								logger.error(
									`Backend start attempt ${startAttempts + 1} did not settle within ${HEADLESS_FIRST_RUN_ATTEMPT_MS} ms`,
									LogFileType.INSTALLER,
								);
								headlessFirstRunSetup.settle("start-failed");
								return;
							}
							backendStarted = started;
							if (!backendStarted) {
								logger.error(
									`Backend start attempt ${startAttempts + 1} failed`,
									LogFileType.INSTALLER,
								);
								// Wait before retrying
								await new Promise((resolve) =>
									setTimeout(resolve, FIRST_RUN_START_BACKOFF_MS),
								);
							}
						} catch (error) {
							logger.error(
								`Error starting backend (attempt ${startAttempts + 1}):`,
								LogFileType.INSTALLER,
								error,
							);
						}
						startAttempts++;
					}

					if (quitState.isQuitting()) return;
					if (
						headlessFirstRunSetup.settle(
							backendStarted ? "reachable" : "start-failed",
							!backendStarted && BrowserWindow.getAllWindows().length > 0,
						)
					)
						return;
					if (!backendStarted) {
						if (backendService.startupFailureReported()) {
							logger.error(
								"Failed to start backend after installation; keeping the window, whose start-up panel reports the cause.",
								LogFileType.INSTALLER,
							);
						} else if (backendService.isStartBlockedByOccupiedAddress()) {
							logger.error(
								"Failed to start backend after installation: every address this app may serve on is held by something it does not own. Continuing without quitting; the status surface names the holder and the app keeps probing.",
								LogFileType.INSTALLER,
							);
						} else {
							logger.error(
								"Failed to start backend after installation, quitting app",
								LogFileType.INSTALLER,
							);
							const logPath =
								typeof logger.getLogPath === "function"
									? logger.getLogPath()
									: null;
							reportBackendFailure(
								logPath
									? `Failed to start the Local Operator backend service after installation. Check the logs at ${logPath} or restart Local Operator.`
									: "Failed to start the Local Operator backend service after installation. Please restart the application.",
								LogFileType.INSTALLER,
							);
							app.quit();
							return;
						}
					}
				}
			} else {
				// Start our backend service (for existing installations).
				// `reuseDiscovery` for the reason the disabled-manager branch states,
				// and pointedly NOT on the post-install retries above: an install can
				// take minutes, and a daemon that appeared while it ran has to be found
				// rather than spawned over.
				const backendStarted = await backendService.start({
					reuseDiscovery: true,
				});
				if (!backendStarted) {
					/*
					 * AN ADDRESS THIS APP DOES NOT OWN IS NOT A REASON TO TAKE THE APP DOWN.
					 *
					 * Measured 2026-09-23: the configured address was held by a different
					 * local-operator install's stray `lop serve`. The app refused it by identity
					 * (correct) and refused to spawn its own over it (also correct - the token is
					 * minted before the spawn, so minting over an occupied address overwrites
					 * that daemon's credential). Then it quit, and the operator had no app for
					 * twelve minutes while a backend they did not own held their port.
					 *
					 * Nothing about that state justifies losing the window. The backend manager
					 * has already published which holder refused it, the probe loop is armed, and
					 * a fallback daemon may be running on the other address the renderer trusts
					 * - so the app opens, says what is on the address, and keeps trying. Falling
					 * THROUGH rather than returning is the point: the early `return` on the other
					 * arms exists to skip window creation, and skipping it here would leave the
					 * operator with the same nothing, only quieter.
					 */
					if (backendService.startupFailureReported()) {
						/*
						 * A failed start this app RECORDED - exit code, stderr, the errno
						 * a blocked executable leaves - keeps the window: its start-up
						 * panel names the cause and offers Restart and Copy diagnostics.
						 * The modal-and-quit below said "restart the application" and
						 * nothing else, and took the only place the cause could be read
						 * away with it (PostHog D2: 26% of Windows users' sessions carry
						 * "Server is offline" errors).
						 */
						logger.error(
							"Failed to start backend with existing installation; keeping the window, whose start-up panel reports the cause.",
							LogFileType.BACKEND,
						);
					} else if (backendService.isStartBlockedByOccupiedAddress()) {
						logger.error(
							"Failed to start backend with existing installation: every address this app may serve on is held by something it does not own. Continuing without quitting; the status surface names the holder and the app keeps probing.",
							LogFileType.BACKEND,
						);
					} else {
						logger.error(
							"Failed to start backend with existing installation, quitting app",
							LogFileType.BACKEND,
						);
						const logPath =
							typeof logger.getLogPath === "function"
								? logger.getLogPath()
								: null;
						reportBackendFailure(
							logPath
								? `Failed to start the Local Operator backend service. Check the logs at ${logPath} or restart Local Operator.`
								: "Failed to start the Local Operator backend service. Please restart the application.",
							LogFileType.BACKEND,
						);
						app.quit();
						return;
					}
				}
			}
		}

		// --- Helper to manage main window and update service lifecycle ---
		let updateService: UpdateService | null = null;

		/*
		 * Create the window AND attach everything that window's lifetime owns.
		 *
		 * THE BROWSER HOST IS PART OF CREATING A WINDOW, not a step the startup path
		 * happens to take next (review round 2, R2-2). It used to be started at two
		 * call sites — the initial launch and the dock ``activate`` — while the
		 * click/viewer/second-instance path in ``openSessionInWindow`` created a
		 * window and started nothing. After the last window closed, a notification
		 * click therefore recreated chat with the browser capability silently
		 * missing, and activating the now-existing window could not repair it
		 * because the dock handler is gated on zero windows.
		 *
		 * Starting it HERE is what makes every creation path share the contract
		 * rather than duplicating #160's registration: there is one place a window
		 * comes into existence, so there is one place the host attaches to it. The
		 * host owns its own teardown (its ``closed`` listener stops it), which is why
		 * nothing here has to unwind it.
		 */
		/**
		 * Consent attentions parked because the window they were raised for is GONE.
		 *
		 * A BANNER OUTLIVES ITS WINDOW and its click still arrives: macOS keeps a raised
		 * banner in Notification Center, the notifier's `click` listener is a closure on
		 * an object main still references, and on macOS the app stays alive in the Dock
		 * after `window.on("closed")` — which is the operator's own reported state ("I
		 * click it and nothing happens"). Measured on Electron 44.3.0 (UX review round 1,
		 * U2): with the window destroyed, reading `webContents` throws
		 * `Object has been destroyed`, so the click threw in main instead of landing
		 * anywhere. `consentClickHandler` no longer captures the window and hands the
		 * request here instead.
		 *
		 * A WINDOW IS CREATED WITH THE OPERATOR'S OWN PLAN, exactly as a Dock click does
		 * (see the `activate` handler): a banner click is a person asking for the app, and
		 * answering it under a `headless` launch plan would put a real request on a screen
		 * nobody can reach. In a launch that cannot show a window no banner is raised at
		 * all (`consent-notifier.ts` gates on `show === "focus"`), so this path cannot be
		 * reached by an unattended run.
		 *
		 * THE QUEUE IS BOUNDED and the OLDEST is dropped, for `PARKED_LAUNCH_LIMIT`'s
		 * reason: an unbounded in-memory queue on a long-lived app is a leak, and the
		 * newest click is the one a person is most likely still waiting on. Sixteen is the
		 * approvals queue's own cap, so the bound cannot be reached by a real click pattern
		 * without the approvals cap having been reached first.
		 */
		const parkedConsentAttentions: ConsentAttentionPayload[] = [];
		const PARKED_CONSENT_LIMIT = 16;

		function parkConsentAttention(payload: ConsentAttentionPayload): void {
			parkedConsentAttentions.push(payload);
			while (parkedConsentAttentions.length > PARKED_CONSENT_LIMIT) {
				parkedConsentAttentions.shift();
			}
		}

		/**
		 * Deliver every parked attention to a window whose RENDERER CAN HEAR IT.
		 *
		 * `did-finish-load` and not the creation, for the reason the parked-conversation
		 * queue states one screen up: a `webContents.send` into a window that has not
		 * loaded is dropped silently, so a send at creation would turn the reported no-op
		 * into a rarer one. An entry whose window died before its first paint goes back on
		 * the queue rather than out with the window.
		 */
		function claimParkedConsentAttention(window: BrowserWindow): void {
			if (parkedConsentAttentions.length === 0) return;
			const claimed = parkedConsentAttentions.splice(
				0,
				parkedConsentAttentions.length,
			);
			window.webContents.once("did-finish-load", () => {
				for (const payload of claimed) {
					if (window.isDestroyed()) {
						parkConsentAttention(payload);
						continue;
					}
					window.webContents.send(CONSENT_ATTENTION_CHANNEL, payload);
				}
			});
		}

		function setupMainWindowWithUpdateService(
			initialSession: string | null = null,
			openCatalogue = false,
			request: RaiseRequest = ownLaunchRequest(),
		) {
			/*
			 * THE CREATE GATE for every caller (round-1 review, F-2/F-3): the consent
			 * toast's reopen, the viewer's `focusWindow` recreate when no window is
			 * up, the Dock click and any future caller — this is the one function
			 * every creation goes through, so one check covers them. A window created
			 * now would be answered by a process that is tearing down (the #636
			 * defect, one request-source further out), so the request is refused WHOLE
			 * and reported under ITS OWN trigger (`trigger=banner-click`,
			 * `viewer-focus`, ...) — the line answers who asked. Non-quitting creation
			 * is untouched: the state is false on every other path.
			 */
			if (quitState.isQuitting()) {
				reportSkippedWhileQuitting(request, request.show);
				return;
			}
			/*
			 * A conversation PARKED by a request that could not be shown — a `headless`
			 * launch that named one while this app had no window — rides into the window
			 * that exists now, whatever created it: the operator's own next launch, a Dock
			 * click, a banner click.
			 *
			 * As the window's INITIAL session when the creator named none, because the
			 * renderer paints that conversation in its first frame: sending it afterwards
			 * shows the previous conversation and then swaps it, which is the mis-landing
			 * B3 removed. The creator's own intent wins when it named a conversation of
			 * its own; the parked one is delivered below instead of being dropped.
			 */
			/*
			 * CLAIMED, NOT TAKEN (review round 4, MAJOR-1). This entry used to be
			 * `shift()`ed out of the queue here, before the window existed — so a window
			 * that died before its first paint destroyed it: not delivered, not
			 * re-queued, no state line, and nothing left to report at quit. It stays in
			 * the queue and leaves it on the rule every other entry follows: when it has
			 * actually reached a renderer, i.e. on this window's `did-finish-load`, which
			 * is also where the claim below removes it.
			 */
			const parked =
				initialSession === null && !openCatalogue
					? parkedLaunches[0]
					: undefined;
			mainWindow = createWindow(
				parked?.session ?? initialSession,
				openCatalogue,
				request,
			);
			// The `webContents` id this window's watch state is keyed on, captured
			// here because `mainWindow` is null by the time `closed` runs.
			const windowId = mainWindow.webContents.id;
			startDevDriverScriptOnce(mainWindow);

			/*
			 * EVERY remaining parked conversation goes to this window, in arrival order.
			 * They cannot be its initial session — the creator named that (or the one
			 * above already took it) — so they are delivered once the window can hear
			 * them: a `webContents.send` before the renderer has loaded is a message with
			 * no listener, and dropping one is the silent no-op this path exists to
			 * remove. Draining the QUEUE here rather than one slot is what makes "nothing
			 * is lost" true for the second and later requests as well (review round 2,
			 * MAJOR-1).
			 */
			/*
			 * The delivery is `openSessionInWindow`, which lives inside `whenReady`:
			 * handed in rather than reached for, so the claim's rules stay testable and
			 * the queue stays where the window lifecycle can see it.
			 *
			 * AND IT IS NOT RE-GATED (`fromPark`). The entry being delivered is one this
			 * app already refused — or could not show — and this window exists to honour
			 * that promise, so asking the gate again lets the app refuse its own
			 * delivery: measured (QA round 1, Q-1 / review round 1, MAJOR-2), a drained
			 * entry against a window that was focused by the time it loaded produced
			 * `applied=delivered` and then `applied=parked+in-use` for the same id, with
			 * zero `desktop-open-conversation` sends and the entry back on the queue's
			 * tail — so a parked conversation could need more than one window, which is
			 * exactly what parking promises it will not.
			 */
			claimParkedFor(
				mainWindow,
				(session, request) =>
					openSessionInWindow(session, request, { fromPark: true }),
				parked,
			);

			/*
			 * AND THE CLICK THAT COULD NOT BE DELIVERED TO THE WINDOW IT WAS RAISED FOR
			 * (UX review round 1, U2). Claimed here rather than in the click's own path,
			 * because the window this creates is created HERE: the click parks the request
			 * and asks for a window, and the delivery belongs to whatever window exists
			 * when a renderer can hear it.
			 */
			claimParkedConsentAttention(mainWindow);

			// Watched from creation, so the press that sends an ask answer was seen by
			// main whatever happened first (`ask-attest.ts`).
			if (mainWindow) recentUserInput.watch(mainWindow.webContents);

			// Add before-input-event listener for zoom control
			if (mainWindow) {
				mainWindow.webContents.on("before-input-event", (event, input) => {
					const isCmdOrCtrl = input.control || input.meta; // Ctrl on Win/Linux, Cmd on macOS

					// Browser focus routes first, through the same classifier/menu door
					// as the native page hook. Outside it app zoom keeps its meaning.
					if (event.defaultPrevented) return;
					if (routeBrowserZoomInput(event, input)) return;
					if (
						isCmdOrCtrl &&
						input.type === "keyDown" &&
						!input.alt &&
						!input.isComposing
					) {
						if (input.key === "+" || input.key === "=") {
							zoomInFromEvent();
							event.preventDefault();
						} else if (input.key === "-") {
							zoomOutFromEvent();
							event.preventDefault();
						} else if (input.key === "0") {
							actualSizeFromEvent();
							event.preventDefault();
						}
					}
				});
			}

			const existingUpdater = updateService;
			if (existingUpdater) {
				existingUpdater.setDesktopWindow(mainWindow);
			} else {
				updateService = new UpdateService(mainWindow, backendService, {
					// S3: an armed (rig) boot of the shipped bundle neither repairs that
					// bundle's seal nor checks for updates. Null for every product launch.
					quietReason: devDriverQuietUpdatesReason(devDriverArming),
					...(windowLaunch.mode === "normal" && {
						overnightWindowless: () =>
							!quitState.isQuitting() &&
							!browserHostStopPending() &&
							BrowserWindow.getAllWindows().length === 0,
					}),
				});
				updateService.setupIpcHandlers();
				updateService.handlePlatformSpecifics();
			}
			activeUpdateService = updateService;

			// Clean up update service and mainWindow reference when the window is closed
			mainWindow.on("closed", () => {
				if (updateService?.canScheduleOvernight() && !quitState.isQuitting()) {
					// macOS keeps the app in the Dock on a last-window close. Only
					// this no-editor interval can authorize an unattended cutover.
					updateService.setDesktopWindow(null);
				} else {
					updateService?.dispose();
					updateService = null;
				}
				// THE MISSING CALLER. Without it the notifier kept
				// `{visible: true, focused: true}` for this window id for the life of
				// the process, and since `webContents` ids are not reused, every
				// `when_unfocused` completion was then suppressed for good.
				desktopNotifier.forgetWindow(windowId);
				// A window that is gone is showing nothing, and the record must not
				// keep naming a conversation no window has (m2): a click for THAT
				// session would read `current_session` as a match, skip the switch,
				// and land the user on whatever the recreated window happened to
				// rehydrate.
				if (BrowserWindow.getAllWindows().length === 0)
					viewerRecord?.noteSession("");
				if (heldForConversation.has(windowId)) {
					// A held window destroyed before its conversation reported: drop the
					// fallback timer rather than let it fire against a dead id.
					const held = heldForConversation.get(windowId);
					if (held) clearTimeout(held.timer);
					heldForConversation.delete(windowId);
				}
				recordingShortcut.clearClaims();
				mainWindow = null;
			});

			// `focused_at` is the routing tiebreak when several viewers could take a
			// click, and only the GAINING edge carries that information.
			mainWindow.on("focus", () => viewerRecord?.noteFocused());

			// Only the first window schedules a check. The retained service's
			// periodic check serializes with an overnight attempt on re-open.
			if (!existingUpdater) {
				const updater = updateService;
				setTimeout(() => {
					if (
						updater === updateService &&
						mainWindow &&
						!quitState.isQuitting()
					)
						void updater?.checkForAllUpdates(true);
				}, 3000);
			}

			// A recreated window gets the latest file value without a per-keypress read.
			recordingShortcut.refresh();
			// Register local shortcuts for focused window
			mainWindow.webContents.on("before-input-event", (event, input) => {
				/*
				 * THE PALETTE'S DOOR (issues #659, #850): Cmd/Ctrl+P opens the palette on
				 * EVERYTHING, Cmd/Ctrl+Shift+P opens it on COMMANDS. WHICH press means which
				 * door — the per-platform modifier and the auto-repeat refusal included —
				 * is `paletteDoorChannel` in `./palette-door`, kept PURE so that
				 * `scripts/palette-main-door.test.mjs` can drive the whole matrix without
				 * the focused, visible window this hook is gated on (QA round 1, Q-B1/Q-B2:
				 * a `headless` lane cannot show a window, so the old branch could not be
				 * exercised there at all).
				 *
				 * What is left HERE is what is genuinely about the window. The hook lives in
				 * main rather than the renderer because it fires wherever the WINDOW has
				 * focus; what each press then DOES (open / close / switch) is the renderer's
				 * decision (`paletteDoorOutcome`), and main only says which door was pressed.
				 */
				const paletteChannel = paletteDoorChannel(process.platform, input);
				if (
					paletteChannel !== null &&
					mainWindow?.isFocused() &&
					mainWindow?.isVisible()
				) {
					event.preventDefault();
					mainWindow.webContents.send(paletteChannel);
					return;
				}

				// Main owns this door because the renderer may never receive the key.
				if (recordingShortcut.matches(input)) {
					if (mainWindow?.isFocused() && mainWindow?.isVisible()) {
						event.preventDefault();
						mainWindow.webContents.send("start-speech-to-text");
					}
				}
			});
		}

		/*
		 * The browser host: the loopback endpoint a lop session drives, the tab
		 * registry it addresses, and the persistent jar both share.
		 *
		 * WHY it is tied to the WINDOW's lifetime rather than the app's: every driven
		 * view is a child of that window's content view, and `WebContentsView` does NOT
		 * take its webContents down when the window closes (Electron's own documented
		 * leak). So closing the window stops the host — which closes every view,
		 * releases every debugger session and removes the state file — and a window
		 * re-created by a dock click starts a fresh one. A session holding a handle
		 * gets the ordinary `tab_closed` and re-`open`s, which is the designed
		 * recovery rather than a special case.
		 *
		 * THE TAB LIST SURVIVES it, which is the tab-restore work (design 7) and the
		 * reason the stop path captures and flushes `session.json` before it destroys
		 * anything: a window re-creation reopens the tabs the user had, and a session
		 * still holding `ui:<oldTabId>:<oldNonce>` gets the same `tab_closed` it always
		 * did, because a restored tab comes back with a fresh id and no nonce.
		 *
		 * A failure here must never be why the app does not start: the host is a
		 * capability, not a dependency of the window. It is reported and the app
		 * carries on, the same direction `state.py` takes for discovery.
		 */
		let browserHostRunning = false;
		async function startBrowserHostForWindow(
			window: BrowserWindow,
		): Promise<void> {
			if (browserHostRunning || !browserHostEnabled()) return;
			browserHostRunning = true;
			window.on("closed", () => {
				browserHostRunning = false;
				void stopBrowserHost();
			});
			try {
				await startBrowserHost({
					window,
					expectedUrl: rendererUrl,
					appVersion: app.getVersion(),
					onPendingConsentChanged: (pending) =>
						appAttention.projection.setBrowserPending(pending),
					userDataDir: app.getPath("userData"),
					// The launch plan's own answer, forwarded rather than re-derived: the
					// browser host uses it to suppress consent banners in a run with nobody at
					// the screen, and re-deciding it there would be a second policy beside
					// `window-mode.ts`.
					windowShow: windowLaunch.show,
					// The vetted door to the OS's URL handlers, for the passkey notice's
					// "Open in system browser" (see `src/main/browser/passkey-notice.ts`).
					openExternal: openExternalVetted,
					// The other half of the plan the browser host forwards to a popup's
					// `webPreferences`: a hidden popup must render like a shown one, so the
					// mode's own answer travels with the mode rather than being re-derived
					// (docs/design/browser-oauth-popups.md 2.5).
					backgroundThrottling: windowLaunch.backgroundThrottling,
					// A consent banner's click comes forward through the app's own raise policy,
					// and this is where its one line goes — the same logger every other raise
					// reports to, so `trigger=banner-click` is greppable beside them.
					reportRaise,
					/*
					 * AND WHERE IT GOES WHEN THERE IS NO WINDOW TO COME FORWARD IN. The request
					 * is parked and a window is created under the OPERATOR's plan (a banner click
					 * is a person asking for the app), and `claimParkedConsentAttention` above
					 * delivers it once that window's renderer can hear it. Without this, a click
					 * with no window reported at best — and before this round it threw on a
					 * destroyed window.
					 */
					reopenConsent: (payload: ConsentAttentionPayload) => {
						parkConsentAttention(payload);
						/*
						 * THE APP'S OWN QUESTION ABOUT ITS WINDOW, not a census of every
						 * window this process has (agent review round 2, U8): the console's
						 * offscreen capture view is a `BrowserWindow` too, so
						 * `getAllWindows().length === 0` was false while none of them could
						 * show a conversation - a banner click then parked its request with
						 * no window created, which is the no-op this path exists to remove.
						 * `mainWindow` is what every other decision in this file asks about,
						 * and `isDestroyed()` is the "still usable" half of the same test
						 * (line 780's form).
						 */
						if (!mainWindow || mainWindow.isDestroyed()) {
							setupMainWindowWithUpdateService(null, false, {
								show: OPERATOR_SHOW,
								trigger: "banner-click",
							});
						}
					},
					// The console's completion banner is raised through this app's ONE
					// notifier (design 12.3: a second raiser would duplicate the TTL dedupe,
					// the window state, the raise policy and the click path). It is still the
					// notifier that decides whether a banner is delivered: this forwards it.
					notifier: desktopNotifier,
					// The console's offscreen capture view (design 13.2/13.3): its own
					// document, and the preload every renderer in this app gets, which is what
					// lets main feed the reconstruction to it.
					consoleCaptureUrl,
					// S1: only a gated headless probe arm gets this option at all. The
					// URL is this app's own packaged document, not a caller's string.
					...(addressOverlayGate.enabled || addressOverlayProduct
						? {
								addressOverlay: {
									enabled: true,
									list: addressOverlayGate.list || addressOverlayProduct,
									visible: addressOverlayGate.visible,
									product: addressOverlayProduct,
									documentUrl: addressOverlayDocumentUrl,
								},
							}
						: {}),
					approvalsOverlay: {
						enabled: true,
						documentUrl: approvalsOverlayDocumentUrl,
						preloadPath: join(
							__dirname,
							"../preload/browser-approvals-overlay.js",
						),
					},
					// The hidden H.264 encoder behind `record_start {quality: "high"}`:
					// the app's own bundled document and preload, derived like the
					// documents above and never caller-supplied.
					recordingEncoder: {
						documentUrl: recordingEncoderDocumentUrl,
						preloadPath: join(__dirname, "../preload/recording-encoder.js"),
					},
					preloadPath: join(__dirname, "../preload/index.js"),
					/*
					 * The console's surfaces are handed the user's own PATH, from the same
					 * resolver the backend spawn uses (above). Without it a surface inherits
					 * this app's launchd environment, in which `brew` - and every other tool
					 * the user installed - does not exist, so the console cannot run the
					 * tooling the agent is meant to acquire through it.
					 */
					userShellPath,
					log: (message) => logger.info(message, LogFileType.BACKEND),
					// The human/agent arbiter's observed hold durations (counts and
					// milliseconds only), at debug level so the hold cap can be revisited
					// with data.
					debug: (message) => logger.debug(message, LogFileType.BACKEND),
				});
			} catch (error) {
				browserHostRunning = false;
				logger.error(
					`Could not start the browser host: ${String(error)}`,
					LogFileType.BACKEND,
				);
			}
		}
		/*
		 * Open a conversation in this app's window, creating one if it has none.
		 *
		 * ONE function for every requester — a banner click, `resume_session` on
		 * the viewer endpoint, a second launch — because they are the same request
		 * and three implementations is how they drift into disagreeing about what
		 * "open" means. The create branch passes the id into the window's argv so
		 * the renderer can paint it in its FIRST frame, and the held present keeps
		 * the window off screen until that paint is confirmed (B3).
		 *
		 * `null` is the CATALOGUE, not a missing value: a burst digest's click
		 * names several conversations, so the window it recreates must open on the
		 * list rather than on one of them (R1-2). The CREATE branch has to say so
		 * explicitly (review round 2, R2-1): omitting the argv flag is what an
		 * ordinary launch does, and the renderer's rule for that case is "restore
		 * the last conversation" — so `null` travels to `createWindow` as the
		 * catalogue intent rather than as an absent value.
		 *
		 * `show` is the requester's, defaulting to THIS process's launch plan: a
		 * second launch may only come forward as far as IT asked, while the banner
		 * and viewer paths are requests from inside this process, where the launch
		 * plan already is the caller's intent.
		 *
		 * THE TWO BRANCHES DO NOT ASK THE SAME QUESTION about a request that must not
		 * be applied. With no window, the question is whether one may be CREATED
		 * (`canCreateWindowFor`); with one, it is whether that window's conversation
		 * may be REPLACED (`canRetargetWindow`) — which is refused for exactly one
		 * delivery, the one that would leave no trace: a `second-instance` launch under
		 * a `never` plan. A refused delivery parks on the same queue as the other. Both
		 * rules live in `window-raise.ts` with the policy they belong to; the gate
		 * itself is the existing-window branch below.
		 *
		 * `fromPark` IS THE ONE EXEMPTION, and it is not a bypass: it marks a delivery
		 * the app is making because a request was ALREADY parked — the drain below,
		 * honouring a promise this process made to the launch that asked. Asking the
		 * gate a second time lets the app refuse its own delivery, which is what was
		 * measured (QA round 1, Q-1 / review round 1, MAJOR-2): `applied=delivered`
		 * then `applied=parked+in-use` for one id, zero sends, the entry back on the
		 * queue's tail.
		 */
		function openSessionInWindow(
			sessionId: string | null,
			request: RaiseRequest,
			{ fromPark = false }: { fromPark?: boolean } = {},
		): void {
			const window = mainWindow;
			if (window && !window.isDestroyed()) {
				/*
				 * THE DELIVERY GATE — the only place a request may replace what an
				 * EXISTING window is showing.
				 *
				 * WHY IT IS HERE AND NOWHERE ELSE. This is the one function that retargets a
				 * window: a banner click, the viewer's `resume_session`, a second launch and
				 * the parked-conversation drain all arrive through it (the create branch
				 * below, and `secondInstanceRequest`, are the same request arriving where
				 * there is no window yet). Putting the rule anywhere else — the renderer's
				 * handler, the notifier, a per-caller check — is how the fourth requester
				 * ends up outside it, and the rule then holds for three quarters of the
				 * requests that can move this app's screen.
				 *
				 * WHAT IT COSTS WITHOUT THIS. A tool-spawned launch on the operator's own
				 * profile — the driven shape, which resolves `headless` — can name a
				 * conversation, find this window already up, and be applied to it. The
				 * request raises as far as it asked, which for `never` is nowhere, so the
				 * window does not move and `raiseWindow` reports NOTHING (silence is that
				 * mode's documented promise). What does move is the conversation: the
				 * renderer re-keys the panel on the session (`panelIdentityFor`), the
				 * composer subtree unmounts, and the caret dies with it. The operator's only
				 * symptom is a keystroke landing nowhere, in a window that never visibly
				 * changed, with no line in the log to explain it.
				 *
				 * SO THE RULE IS NARROW, and deliberately so (UX round 1, U1-U3): only a
				 * delivery that would LEAVE NO TRACE and is not the operator's own is PARKED
				 * — `second-instance` under a `show === "never"` plan, against a window he is
				 * using. `canRetargetWindow` carries the table and the residual (that one cell
				 * rests on the losing launch's own `--window-mode`). A `viewer-resume` and a
				 * `banner-click` are applied as they were before this gate existed, because
				 * refusing either costs more than the caret it saves: the viewer verb is what
				 * the operator's own notification click routes through, and the ladder reads
				 * any ack as "displayed", so a refusal that still answers `showing <id>` turns
				 * his own click into a silent no-op. A refused delivery still parks on the same
				 * queue the create branch uses, so nothing is applied, nothing is raised and
				 * nothing is dropped, and it opens in his next window (`reportParkedInUse`
				 * says so); what is delivered rather than refused is LOGGED below
				 * (`reportConversationReplaced`), for every delivery that replaces a conversation
				 * rather than for the viewer's alone, so a caret lost to one is attributable rather
				 * than invisible (UX round 2, U7).
				 *
				 * ONLY A NAMED conversation reaches the gate. `null` is the CATALOGUE, and
				 * it is not someone's conversation being installed over the operator's: its
				 * only source is a burst digest's banner click (`reopen(null)`), which is a
				 * person clicking, and it arrives here only from the no-window path anyway.
				 * Gating it would also mean parking an id to name — the queue is keyed by
				 * conversation, and "the list" is not one.
				 */
				if (
					!fromPark &&
					sessionId !== null &&
					!canRetargetWindow(request, window.isFocused())
				) {
					parkLaunch(sessionId, request, "in-use");
					return;
				}
				// Send before raising: naming the conversation first means whatever
				// comes forward is already correct, rather than showing the old one
				// for as long as the switch takes (B3).
				window.webContents.send("desktop-open-conversation", { sessionId });
				/*
				 * THE REPLACEMENT IS LOGGED, which is the other half of no longer refusing the
				 * viewer's delivery (UX round 1, U1/U2) — and it is logged by the SEND rather
				 * than by a `trigger` comparison (UX round 2, U7), because every delivery
				 * that reaches here replaces the window's conversation. Two of them used to
				 * leave no line at all: a `second-instance` request under `inactive` against
				 * a window on screen, whose raise line records `applied=showInactive` and
				 * nothing about the conversation, and one under `never` against a BLURRED
				 * window, which this gate APPLIES — nothing is being typed into — and which
				 * then reports nothing anywhere, since `never` raises and reports nothing.
				 * `sessionId !== null` is the guard rather than a trigger: a CATALOGUE open
				 * installs no conversation over one.
				 */
				if (sessionId !== null) {
					reportConversationReplaced(sessionId, request.show, {
						trigger: request.trigger,
						requester: request.requester,
						report: reportRaise,
					});
				}
				raiseWindow(window, request.show, {
					trigger: request.trigger,
					requester: request.requester,
					report: reportRaise,
				});
				return;
			}
			/*
			 * THE CREATE GATE (round-1 review, F-2). A window created here would be
			 * answered by a process already tearing down — the #636 defect, one
			 * request-source further out — so the request is refused WHOLE, and the
			 * refusal sits ahead of the park below ON PURPOSE: a park promises a next
			 * window this process will never create, so letting this branch park would
			 * trade one broken promise for another. The direct callers that create
			 * without coming through here (the consent reopen and the viewer's
			 * `focusWindow` recreate) are refused by the same gate inside
			 * `setupMainWindowWithUpdateService`, which every creation reaches.
			 */
			if (quitState.isQuitting()) {
				reportSkippedWhileQuitting(request, request.show);
				return;
			}
			// A request that must not be shown does not create a window at all: it parks
			// its conversation for the operator's next window to open, so nothing
			// invisible is left holding a screen nobody can reach. See
			// `canCreateWindowFor` for why that is the worse of the two failures.
			if (!canCreateWindowFor(request.show)) {
				// SAID OUT LOUD, because it is the only account of a request that is
				// waiting: the winner creates no window and raises nothing, so without this
				// line "what happened to what I asked for" has no answer in the log even
				// though the losing launch was told it would be delivered (UX round 2, U5).
				// `parkLaunch` is what holds the queue's bound and reports an eviction.
				if (sessionId !== null) parkLaunch(sessionId, request);
				return;
			}
			// Otherwise the request goes to the CREATE branch too: a window this process
			// has to create for an `inactive` request must be presented by that request's
			// plan, not by this process's own (review round 1, MAJOR).
			setupMainWindowWithUpdateService(sessionId, sessionId === null, request);
		}
		openConversationInWindow = openSessionInWindow;
		/*
		 * A request that arrives at a windowless app with nothing to deliver opens the
		 * app's own window (the default view) rather than being ignored. The parked
		 * conversation — a `headless` launch that named one — rides in as that window's
		 * initial session, which is what makes "the operator's next window opens it"
		 * true on this path as well as on the Dock click.
		 */
		openOwnWindow = (request) =>
			setupMainWindowWithUpdateService(null, false, request);
		// The host's state is in scope from here, and this runs before the first
		// window is built below — as `openConversationInWindow` must be too.
		attachBrowserHostToWindow = (window) => {
			void startBrowserHostForWindow(window);
		};

		/*
		 * Initial window + update service setup. The browser host is attached by
		 * `createWindow`, because that is the one place a
		 * window comes into existence (review round 2, R2-2).
		 *
		 * NOTHING IS FLUSHED HERE ANY MORE. A launch parked by the second-instance
		 * handler — shipped before a window existed, or parked because it must not be
		 * shown — is consumed by `setupMainWindowWithUpdateService` itself, which is
		 * the one place every creation path goes through: startup, the Dock click and
		 * a click's recreate. A flush kept out here would run on one of those paths
		 * and forget the others.
		 */
		setupMainWindowWithUpdateService(launchSession, launchCatalogue);

		if (deferPostInstallStart) {
			void (async () => {
				logger.info(
					"Starting backend service after installation with main window open",
					LogFileType.INSTALLER,
				);
				let startAttempts = 0;
				let backendStarted = false;
				while (
					startAttempts < FIRST_RUN_MAX_START_ATTEMPTS &&
					!backendStarted
				) {
					if (quitState.isQuitting()) return;
					try {
						backendStarted = await backendService.start();
						if (!backendStarted) {
							logger.error(
								`Post-install backend start attempt ${startAttempts + 1} failed`,
								LogFileType.INSTALLER,
							);
							if (startAttempts + 1 < FIRST_RUN_MAX_START_ATTEMPTS) {
								await new Promise((resolve) =>
									setTimeout(resolve, FIRST_RUN_START_BACKOFF_MS),
								);
							}
						}
					} catch (error) {
						logger.error(
							`Error starting backend after installation (attempt ${startAttempts + 1}):`,
							LogFileType.INSTALLER,
							error,
						);
					}
					startAttempts++;
				}
				if (quitState.isQuitting() || backendStarted) return;
				if (BrowserWindow.getAllWindows().length > 0) {
					// Keep the open window so `<BackendStartupPanel />` surfaces the
					// failure cause, Restart server, and Copy diagnostics controls.
					logger.error(
						"Failed to start backend after installation; keeping the main window open so the startup panel can guide recovery.",
						LogFileType.INSTALLER,
					);
					return;
				}
				if (
					!backendService.startupFailureReported() &&
					!backendService.isStartBlockedByOccupiedAddress()
				) {
					const logLocation =
						typeof logger.getLogPath === "function"
							? `at ${logger.getLogPath()} `
							: "";
					reportBackendFailure(
						`Failed to start the Local Operator backend service after installation. Check the logs ${logLocation}or restart Local Operator.`,
						LogFileType.INSTALLER,
					);
					app.quit();
				}
			})();
		}

		app.on("activate", () => {
			/*
			 * A USER TOUCH RE-ASSERTS THE DOCK TILE: a Dock click is the reported mid-life
			 * detach's own repair path (see `reassertDockParticipation`). It runs before
			 * the window logic so a click that finds a window already open — the broken
			 * state, where the tile leads nowhere — still heals the tile.
			 */
			reassertDockParticipation();
			// On macOS it's common to re-create a window in the app when the
			// dock icon is clicked and there are no other windows open. The browser
			// host comes with the window (see `setupMainWindowWithUpdateService`),
			// so there is nothing to attach here — and attaching it a second time
			// would be the duplicate registration R2-2 ruled out.
			//
			// IT PRESENTS UNDER THE OPERATOR'S PLAN, NOT THIS PROCESS'S LAUNCH PLAN
			// (UX review round 2, U6). A Dock click is a person asking for the app, and
			// a `headless`-plan process answering it with `presentWindow(..., "never")`
			// would leave a real, invisible window holding whatever was parked — the
			// queue emptied into a screen nobody can reach. The mode governs the launch;
			// this is the other direction, and `OPERATOR_SHOW` is the plan that says so.
			if (BrowserWindow.getAllWindows().length === 0) {
				/*
				 * A DOCK CLICK DURING A QUIT GETS A LINE, NOT A WINDOW — the same defect
				 * as a relaunch during teardown, arriving on the operator's own act: the
				 * click lands in the seconds between the window closing and the process
				 * going, and the window it used to open died with that shutdown. The
				 * refusal is reported like every other declined request
				 * (`applied=skipped+quitting`), because a person who clicked the Dock icon
				 * is owed the reason nothing appeared — and the NEXT click, after the
				 * process is gone, launches a window normally.
				 */
				if (quitState.isQuitting()) {
					/*
					 * #755: the click is refused and RECORDED — it is the operator asking for
					 * the app, so the quit's terminal completes it with one successor instance
					 * (`./relaunch-pending`). No argv HERE: a Dock click names nothing to
					 * replay, and what "a plain launch" then means is the shape's question —
					 * `[]` (macOS starts the bundle) for a packaged build, this process's own
					 * command line for a dev-shaped one, or the successor would be bare
					 * Electron with no app path (review F1; `relaunch-pending.ts` owns the
					 * composition). The recorder's answer is what makes the refusal line say
					 * `reopen=deferred`.
					 */
					const deferredReopen = relaunchPending.record({
						kind: "activate",
						show: OPERATOR_SHOW,
						argv: null,
					});
					reportSkippedWhileQuitting(
						{ trigger: "activate", report: reportRaise },
						OPERATOR_SHOW,
						deferredReopen,
					);
					return;
				}
				setupMainWindowWithUpdateService(null, false, {
					show: OPERATOR_SHOW,
					/*
					 * The request names itself on its raise line. It used to present as
					 * `initial-present` — this process's own launch — which is what a Dock
					 * click is not, and the log's whole job is attribution; the refusal
					 * above is the same request and must carry the same name.
					 */
					trigger: "activate",
				});
			}
		});
	})
	.catch((error) => {
		logger.error("Error initializing app:", LogFileType.BACKEND, error);
		app.quit();
	});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on("window-all-closed", () => {
	/*
	 * A serving headless run has one window, no user, and no way back: if its
	 * window has closed the run is over. First-run setup is the exception above
	 * platform policy: its own close hands off to backend start, not to a user.
	 * This is the WINDOW path and not the signal one —
	 * measured, a driver closing the window over CDP reaches this branch and the
	 * app is gone in about a second, while an app-initiated quit (a signal) does
	 * not emit `window-all-closed` at all, which is why the signal path handles
	 * itself above rather than leaning on this. Without either, a closed window
	 * left the process running with nothing in it: off macOS that is already
	 * `app.quit()` below, and the `darwin` branch deliberately keeps a windowless
	 * app in the Dock.
	 */
	if (windowLaunch.mode === "headless") {
		if (
			headlessFirstRunSetup.windowClosed(
				BrowserWindow.getAllWindows().length > 0,
				quitState.isQuitting(),
			) !== "end"
		)
			return;
		/*
		 * Prefixed like every other end path (round 2, D8): this line is how a rig
		 * learns which path ended a run, and it was the one that did not carry the
		 * prefix. Printed as well as logged, for the same reason the others are.
		 */
		logger.info(
			"[window-mode] all windows closed in a headless run; quitting",
			LogFileType.BACKEND,
		);
		console.log("[window-mode] all windows closed in a headless run; quitting");
		app.quit();
		return;
	}

	// On macOS, keep the app active in the dock
	if (process.platform === "darwin") {
		/*
		 * One close is not an ordinary close. A window closed while an update
		 * install is in flight leaves this process running with no window, and a
		 * running instance of this app is exactly what Squirrel's last validation
		 * aborts the install on - so the user has cancelled their update by the
		 * most familiar gesture on the platform while believing the app is closed,
		 * and nothing tells them otherwise (UX U1). The panel's own button quits
		 * for the install; this makes the red button mean the same thing while an
		 * install is known, which is the only window in which it does.
		 */
		if (activeUpdateService?.quitForInFlightInstall("last window closed")) {
			app.quit();
			return;
		}
		/*
		 * A CLOSE THAT ARRIVES DURING A QUIT IS THE QUIT'S OWN CLOSE, not the red
		 * button, so the keep-active contract below does not describe it. The
		 * operator's windowed first quit reaches here (measured, QA round 1 Q-1:
		 * `All windows closed, but keeping app active (macOS platform)` is the last
		 * line the first quit logs) and the completion belongs to `will-quit`'s pass,
		 * whose continuation is the terminal that exits the process. Logged apart so
		 * a post-mortem can tell the two closes apart.
		 */
		if (quitState.isQuitting()) {
			logger.info(
				"All windows closed as part of a quit in progress; will-quit owns the completion",
				LogFileType.BACKEND,
			);
			return;
		}
		logger.info(
			"All windows closed, but keeping app active (macOS platform)",
			LogFileType.BACKEND,
		);
		return;
	}

	// For Windows and Linux, we need to check if we're in the installation process,
	// auto-update process, or if the user has explicitly closed all windows

	// Check if we're in the installation process by looking at the backendInstaller state
	// If the backend service is not yet started, we're likely in the installation process
	if (
		backendService.getStartupMode() === LocalOperatorStartupMode.NOT_STARTED
	) {
		logger.info(
			"All windows closed during startup/installation, exit will not be handled by window-all-closed event",
			LogFileType.BACKEND,
		);
		return;
	}

	// If we get here, the user has explicitly closed all windows, so quit the app
	logger.info(
		"All windows closed by user, quitting app via window-all-closed event (non-macOS platform)",
		LogFileType.BACKEND,
	);
	app.quit();
});

// Electron does not await async listeners. Prevent the first quit, await the
// same owned cleanup the updater uses, then retry without replacing any hooks.
/*
 * ...and never leave the user without a way out.
 *
 * Derived from the work the retry waits on, not asserted: `stop(false)` waits
 * for the start promise to settle, and that promise can be inside interpreter
 * resolution and the owned stop's own escalation, with the readiness poll's
 * last interval on top. Round 2's version of this constant named only the probe
 * budget and the stop escalation, which omitted the resolution execs and the
 * discovery window entirely - so the "60000 ms" it claimed could be reached
 * mid-cleanup and report a failure that had not happened (review round 3, F12).
 * Each term is the exported bound it comes from; changing any of them moves
 * this one.
 *
 * The console term is no longer a `where`/`which` ceiling - naming the global
 * launcher is a synchronous search of the installers' bin directories - but the
 * launcher-USABILITY probe that replaced that question is not synchronous, and it
 * sits on this path: `startOwned` awaits `checkLocalOperatorExists`, and
 * `stop(false)` awaits the start promise that is inside it. So the term is the
 * probe's own worst case, derived from its exported ceiling (`LAUNCHER_PROBE_WORST_MS`)
 * rather than restated here.
 *
 * What it does NOT cover, stated because a bound that only holds while the
 * thread is free is not a bound: it is a timer, so it cannot fire while the
 * main thread is parked. The one way this path parked it - a failure modal
 * raised while a quit was in flight - is removed (`reportBackendFailure`, QA
 * round 4 Q-20); any future blocking call on the quit path re-opens the hole.
 */
const QUIT_FAILSAFE_MARGIN_MS = 5_000;
const QUIT_CLEANUP_FAILSAFE_MS =
	LAUNCHER_PROBE_WORST_MS +
	INTERPRETER_RESOLUTION_WORST_MS +
	OWNED_STOP_WORST_MS +
	READINESS_POLL_INTERVAL_MS +
	QUIT_FAILSAFE_MARGIN_MS;

const FIRST_RUN_MAX_START_ATTEMPTS = 3;
const FIRST_RUN_START_BACKOFF_MS = 2_000;

// Each headless attempt gets the launcher/interpreter and stop allowance, the
// entire readiness wall budget, and the shell PATH resolver's limit. Reserve
// two default address probes and room for registration/discovery work on top.
// This is an enforced attempt budget, not a bound on the number of records.
const HEADLESS_FIRST_RUN_ATTEMPT_MS =
	QUIT_CLEANUP_FAILSAFE_MS +
	READINESS_WALL_WORST_MS +
	SHELL_PATH_TIMEOUT_MS +
	SHELL_PATH_ANSWER_GRACE_MS +
	2 * OWNED_RECORD_WINDOW_MS +
	2 * PROBE_TIMEOUT_MS;
// Reserve all three attempt slots, including the existing wait after the last
// false result, plus handoff/timer margin. Last-window close still arms once.
const HEADLESS_FIRST_RUN_DEADLINE_MS =
	FIRST_RUN_MAX_START_ATTEMPTS *
		(HEADLESS_FIRST_RUN_ATTEMPT_MS + FIRST_RUN_START_BACKOFF_MS) +
	QUIT_FAILSAFE_MARGIN_MS;
const headlessFirstRunSetup = createHeadlessFirstRunSetup({
	mode: windowLaunch.mode,
	timeoutMs: HEADLESS_FIRST_RUN_DEADLINE_MS,
	onDeferred: () =>
		logger.info(
			"[window-mode] headless first-run setup in flight; deferring last-window quit",
			LogFileType.BACKEND,
		),
	onFailure: (reason) => {
		const detail =
			reason === "deadline"
				? `deadline: backend did not become reachable within ${HEADLESS_FIRST_RUN_DEADLINE_MS} ms of last-window close`
				: reason;
		endHeadlessRun(`headless first-run setup failed (${detail})`);
	},
});
let backendQuitPending = false;
/*
 * REVIEW F3: the install stand-down is worth exactly ONE line — it reports a
 * RECORDED reopen left for the update lane, so it may not print when no record
 * existed, nor once per terminal call when one did.
 */
let relaunchStandDownLogged = false;
/*
 * #755: THE ONE WAY A RECORDED REOPEN IS COMPLETED. Called at every terminal
 * the quit owns — the synchronous `will-quit` pass (for a refusal that landed
 * before it: during the session-cookie hold or the window close), the
 * owned-cleanup continuation and its catch, and the failsafe — because the
 * refusal that needs completing is the one that arrived DURING the teardown,
 * i.e. after the first of these already ran — AND at the exits OUTSIDE that
 * pass that can still strand a record (review F2): the headless exit deadline
 * and the `uncaughtException` crash exit. The helper is idempotent
 * (`./relaunch-pending`), so the order and repetition of the sites cannot
 * multiply the successor; each one is an exit the quit cannot be cancelled
 * from, which is why the spawn cannot leak into a later, unrelated exit.
 */
const scheduleReopenAtQuitTerminal = (): void => {
	/*
	 * #755's INSTALL GUARD (memo §1.2, ratified): when the update lane already
	 * owns this quit's return — `quitForInFlightInstall` ran for a live pending
	 * install and arranged the relaunch watchdog — a successor must not race it:
	 * a running instance is what Squirrel's last check aborts the install on. The
	 * record is left unspent and dies with the process; the update lane's own
	 * watchdog is what brings the app back. The line below prints only when a
	 * record was actually waiting, and once (review F3): with nothing recorded
	 * there is nothing to account for, and the terminal calls must not read as
	 * one event per call.
	 */
	if (activeUpdateService?.inFlightInstallOwnsRelaunch() === true) {
		if (relaunchPending.hasPending() && !relaunchStandDownLogged) {
			relaunchStandDownLogged = true;
			logger.info(
				"[relaunch] not scheduling a successor: an in-flight update install owns this quit's relaunch",
				LogFileType.BACKEND,
			);
		}
		return;
	}
	relaunchPending.scheduleOnExit({
		relaunch: (args) => {
			try {
				app.relaunch({ args: [...args] });
				logger.info(
					`[relaunch] successor scheduled to complete the deferred reopen: ${
						args.length === 0 ? "(plain reopen)" : args.join(" ")
					}`,
					LogFileType.BACKEND,
				);
			} catch (error) {
				/*
				 * WRAP IT, LOG IT, CONTINUE (memo I1): the exit that follows is the quit the
				 * user asked for whether or not the successor could be arranged, and a throw
				 * escaping a terminal is the one way this feature could cancel a quit it has
				 * no business touching.
				 */
				logger.error(
					"[relaunch] scheduling the successor failed; the quit continues",
					LogFileType.BACKEND,
					error,
				);
			}
		},
	});
};

/**
 * Hand off a pre-staged stay-closed app update at a clean explicit-Quit exit
 * terminal only. Stands down when first-run setup failed or when the user
 * already asked to reopen during teardown (`relaunchPending.hasPending()`).
 */
const handoffStagedUpdateOnCleanQuit = (): void => {
	if (headlessFirstRunSetup.failed() || relaunchPending.hasPending()) return;
	activeUpdateService?.handoffStagedUpdateForExplicitQuit();
};

/*
 * THE QUIT'S HARD DEADLINE, AND WHY IT LIVES BESIDE THE TERMINAL IT COMPLETES.
 *
 * The 2026-10-11 incident left the process alive with no window for 26 m 49 s
 * after every logged stage of the quit had finished - the session-cookie hold
 * released, the owned backend's generation stopped, the browser and console
 * hosts stopped, `App is about to quit` written - and nothing between that point
 * and `will-quit` has a terminal, a bound or a log. `will-quit` itself has all
 * three once reached; a quit that never reaches it had none. This deadline is
 * armed in `before-quit`'s synchronous part, is UNREF'D (it must never be a
 * reason for the process to stay), is released ONLY by the quit's one
 * cancellation, and on firing names the phase it found the quit stuck in before
 * completing the exit obligations and leaving with failure.
 *
 * The duration is DERIVED from the bounds in front of the phase it bounds - the
 * session-cookie hold and the quit's own cleanup failsafe - rather than stated
 * as a number, so a future bound change moves it; `./quit-exit-deadline` owns
 * the terms and `scripts/update-shipit.test.mjs` ties them to it numerically.
 *
 * `app.exit(1)` because this is a FAILED quit: the process is being abandoned
 * mid-teardown, the same verdict the will-quit failsafe records with its own
 * exit. `scheduleReopenAtQuitTerminal` still runs first, so a recorded reopen is
 * completed - and it stands down, unchanged, when the update lane's watchdog
 * owns the relaunch (that is #755's install guard, not this deadline's to
 * restate).
 */
const QUIT_EXIT_DEADLINE_MS = quitExitDeadlineMs({
	quitCleanupFailsafeMs: QUIT_CLEANUP_FAILSAFE_MS,
});
const quitExitDeadline = createQuitExitDeadline({
	timeoutMs: QUIT_EXIT_DEADLINE_MS,
	onFire: (firedInStage) => {
		logger.error(
			`The quit did not finish within ${QUIT_EXIT_DEADLINE_MS} ms (stalled ${firedInStage}); exiting with failure so the process cannot sit alive with no window`,
			LogFileType.BACKEND,
		);
		scheduleReopenAtQuitTerminal();
		app.exit(1);
	},
});

app.on("will-quit", (event) => {
	/*
	 * The deadline's phase marker, moved to the one stage that HAS a terminal
	 * of its own: from here the owned-cleanup guard below is what bounds the
	 * quit, and the marker is what tells a post-mortem whether this handler was
	 * ever reached at all.
	 */
	quitExitDeadline.phase("will-quit");
	/*
	 * The viewer record and endpoint are this branch's, and they go BEFORE the
	 * owned-cleanup guard: that guard returns early when there is nothing owned to
	 * stop, and a record left behind advertises a port nothing is listening on,
	 * which costs the next click its whole dial timeout. The endpoint closes first
	 * so no dial can arrive against a removed record.
	 *
	 * Idempotent on purpose, and the main-side quit path is why: `app.quit()` in the
	 * cleanup below re-enters this handler, so both calls are reached twice. Neither
	 * is damaged by that - `ViewerEndpoint.close` null-guards its server and
	 * `ViewerRecord.stop` clears its timer - and the alternative reading, that the
	 * replaced handler's global process-killing cleanup should come back with them,
	 * is not one this rebase takes: #180 replaced that block with the owned-cleanup
	 * path deliberately (review round 4, the quit-path rebase).
	 */
	viewerEndpoint?.close();
	viewerRecord?.stop();
	/*
	 * The voice rig goes with the app: its Gateway and the s2s process group,
	 * by the PIDs recorded at start, synchronously - `will-quit` cannot await,
	 * and a model process left behind holds gigabytes. Idempotent, like the two
	 * lines above, because this handler is re-entered.
	 */
	qwenVoice.stopNow();
	/*
	 * #755: a refusal recorded BEFORE this pass — during the session-cookie hold
	 * or the window close — is completed here; the three sites below catch the
	 * refusal that lands after it, mid-teardown, which is the common case (the
	 * helper is idempotent, `./relaunch-pending` owns why).
	 */
	scheduleReopenAtQuitTerminal();
	// Wait for the exact sips children to close before unlinking their snapshots.
	// Share the existing bounded quit hold rather than adding a second terminal.
	const previewCleanup = stopHeifPreviews();
	// The answers `before-quit` released get the same hold until they have left.
	const answersLeaving = askAnswers.leaving();
	const backendClean = backendService.isOwnedCleanupComplete();
	if (backendClean && !previewCleanup && !answersLeaving) {
		if (headlessFirstRunSetup.failed()) {
			event.preventDefault();
			app.exit(1);
		} else {
			handoffStagedUpdateOnCleanQuit();
		}
		return;
	}
	event.preventDefault();
	if (backendQuitPending) return;
	backendQuitPending = true;
	const failsafe = setTimeout(() => {
		logger.error(
			`Owned backend cleanup did not finish within ${QUIT_CLEANUP_FAILSAFE_MS} ms; exiting with failure`,
			LogFileType.BACKEND,
		);
		/* Even the failed exit completes a recorded reopen — no silent drops (#755). */
		scheduleReopenAtQuitTerminal();
		app.exit(1);
	}, QUIT_CLEANUP_FAILSAFE_MS);
	// It must not be a reason for the process to stay alive by itself: the cleanup
	// it is watching is what holds the loop.
	failsafe.unref();
	void Promise.all([
		backendClean ? undefined : backendService.stop(false),
		previewCleanup,
		answersLeaving,
	])
		.then(() => {
			clearTimeout(failsafe);
			handoffStagedUpdateOnCleanQuit();
			/*
			 * #755: THE COMMON CASE — the refusal landed mid-teardown, after the
			 * synchronous pass above already looked (`./relaunch-pending` owns why an
			 * empty call must not latch). Idempotent: a refusal caught earlier is
			 * scheduled once.
			 */
			scheduleReopenAtQuitTerminal();
			/*
			 * `app.exit(0)`, NOT `app.quit()`, AND THAT IS THE FIX.
			 *
			 * A quit that `will-quit` cancelled IS restarted by `app.quit()` from this
			 * continuation — measured on this machine (2026-09-30, Electron 44.3.0) and
			 * reproduced independently by review round 1's minimal probe: the second
			 * quit emits its own `before-quit` and reaches `will-quit` again.
			 *
			 * WHY THE TERMINAL IS UNCONDITIONAL (review round 1, M1; QA round 1, Q-1).
			 * The pass that cancelled this quit runs AGAIN after the re-quit an
			 * `app.quit()` here would provoke, and that re-entered pass can still see
			 * `isOwnedCleanupComplete()` false — a mini-view or quick-send start holding
			 * a `startPromise` is the windowed state — so it prevents again, and the
			 * `backendQuitPending` guard (already true) returns WITHOUT arming anything
			 * while the failsafe above was cleared when this continuation ran: nothing
			 * is left to finish the quit, and the process sits windowless until a second
			 * one. `app.exit` cannot be cancelled by that re-entry, which is what makes
			 * this a terminal rather than another round trip through the quit sequence.
			 *
			 * THE OPERATOR'S FIRST QUIT WEDGED EARLIER THAN THIS, and its fix is in
			 * `before-quit`'s SYNCHRONOUS part rather than here: the mini view's close
			 * refusal (a `preventDefault()` that turns a close into a hide) cancelled the
			 * whole quit before `will-quit` was reached at all, so this handler never
			 * ran on the first quit (QA round 1's Q-1 trace: `will-quit entry` appears
			 * only on the SECOND quit). This comment describes the terminal's own
			 * escape hatch, not that defect.
			 *
			 * `app.exit` still fires the process-level `exit` handler
			 * (`emergencyStopOwned`, telemetry shutdown), and the failsafe above keeps its
			 * own `app.exit(1)`. A first-run failure retains its failure status even
			 * if this cleanup succeeded.
			 */
			if (headlessFirstRunSetup.failed()) app.exit(1);
			else app.exit(0);
		})
		.catch((error) => {
			clearTimeout(failsafe);
			logger.error(
				"Owned backend cleanup failed; exiting with failure",
				LogFileType.BACKEND,
				error,
			);
			/* No silent drops on the failure path either (#755). */
			scheduleReopenAtQuitTerminal();
			app.exit(1);
		});
});

// Handle before-quit event to ensure proper cleanup
/*
 * The session-cookie hold: the quit waits on the browser host's stop, so the
 * snapshot that stop writes is on disk before the app goes away.
 *
 * The stop reads the cookie jar over CDP, so it is asynchronous and its duration
 * is the host's to inflate; a quit that exited mid-snapshot would leave the next
 * launch with nothing to restore, and with a marker the next start rejects.
 * EVERY quit while that stop is owed is held, including a second one the user
 * makes while the first is still waiting — the quit that releases them is the
 * hold's own, issued once the stop has settled or the budget has expired, and it
 * is the only pass that may proceed. Module scope so the mark distinguishing
 * those two survives between quits, and the decision itself lives in
 * `createSessionCookieQuitHold`, which is testable without booting the app. The
 * hold is bounded (`SESSION_COOKIE_QUIT_BUDGET_MS`); past the budget it releases
 * the quit, leaves the marker behind for the next start to reject, and says so in
 * the log — "quitting anyway" is that line, not an exit, and in a frozen teardown
 * the process can outlive it (the pre-existing stall QA's SIGSTOPped run hit 42 s
 * later, in a build without this hold's involvement).
 *
 * WHY THIS HOLDS `before-quit` AND NOT `will-quit`, where it was authored: the
 * `will-quit` listener above also owns the backend's owned cleanup, and that
 * handler has to reach its `event.preventDefault()` in the SYNCHRONOUS part of
 * the listener - Electron reads the cancelled flag when the synchronous part
 * returns, so a preventDefault that lands after an `await` cancels nothing, and
 * `scripts/owned-serve-lifecycle.test.mjs` pins that (two synchronous emits, both
 * counted as prevented). Awaiting this hold inside that listener would defer its
 * gate by a microtask and silently drop the owned cleanup. Holding here instead
 * keeps that gate synchronous AND serialises the two shutdown obligations rather
 * than racing them: the stop settles first, the re-quit it asks for then reaches
 * the owned cleanup, and only the pass with both behind it exits. The hold module
 * is unchanged and says nothing about which event it is asked from.
 */
const holdQuitForSessionCookieSnapshot = createSessionCookieQuitHold({
	isPending: browserHostStopPending,
	stop: stopBrowserHost,
	quit: () => app.quit(),
	log: (message) => logger.warn(message, LogFileType.BACKEND),
});

app.on("before-quit", async (event) => {
	/*
	 * THE QUIT IS RECORDED BEFORE ANYTHING CAN WAIT ON IT. A request that arrives
	 * after this line must not be answered with a window — the window is doomed
	 * from here, whether the hold below passes now or holds the quit for the
	 * session-cookie budget first — so the state is set at the FIRST entry, ahead
	 * of the hold. The only release is the setup dialog's declined answer, beside
	 * its own cancellation (`./quit-state` owns why it is the only one).
	 */
	quitState.begin();
	// An ask answer still waiting for its proof goes out now, unproven, rather than
	// dying with the process. Synchronous, because the windows close when this part
	// returns; `will-quit` then gives it a moment to leave.
	askAnswers.forwardWaiting();
	activeUpdateService?.stopOvernightChecks();
	headlessFirstRunSetup.clearDeadline();
	stopAppIconBadge();
	/*
	 * AND THE HARD DEADLINE IS ARMED HERE, IN THE SYNCHRONOUS PART - beside the
	 * quit's record, BEFORE the session-cookie hold can wait (the hold can spend
	 * its whole budget while the window is already doomed, and a deadline armed
	 * after it would miss exactly the waits the quit's contract already bounds).
	 * The phase marker it carries is moved by this handler's own stages, so the
	 * line the deadline writes on firing names where the quit stopped. See
	 * `./quit-exit-deadline` for the contract; `scripts/window-mode.test.mjs`
	 * pins these sites.
	 */
	quitExitDeadline.arm("before the session-cookie hold");

	/*
	 * THE WINDOW-CLOSE INTERCEPTIONS ARE STOOD DOWN HERE, IN THE SYNCHRONOUS PART
	 * OF THIS HANDLER, BEFORE THE FIRST `await` (remediation round 1: QA round 1's
	 * Q-1 and the operator's own report, then reproduced on an instrumented build
	 * of this branch).
	 *
	 * ELECTRON CLOSES EVERY WINDOW THE MOMENT THIS LISTENER'S SYNCHRONOUS PART
	 * RETURNS — it does not await the listener (measured: `will-quit` fires 0-2 ms
	 * after a `before-quit` that awaits 1000 ms). The mini view's close handler
	 * turns a close into a HIDE (`event.preventDefault()`), which is right for the
	 * accidental close it was written for and fatal here: a refused close CANCELS
	 * the whole quit, so `will-quit` is never reached at all, its owned-cleanup
	 * fallback never runs, and the process sits alive with no window until the user
	 * quits a SECOND time — the operator's report, and the instrumented trace:
	 * `before-quit stop RESOLVED`, `All windows closed …`, then a hundred seconds of
	 * silence and `will-quit entry` only on the second quit.
	 *
	 * The teardown below stands the same interception down, but it runs AFTER the
	 * awaited owned-backend stop — seconds too late, and it is what the mini view's
	 * own docstring already promises (`dispose()` … sets `disposed` first).
	 * Everything in this block is synchronous, so none of it needs to wait.
	 */
	globalShortcut.unregisterAll();
	miniViewRegistrar?.dispose();
	quickSendWatcher?.stop();
	localConfigWatcher?.stop();
	miniView?.dispose();
	if (windowLaunch.mode === "headless") {
		launcherWatch?.stop();
		armHeadlessExitDeadline("the app is quitting");
	}
	/*
	 * Hold the quit for the browser host's stop, then let the ordinary pass
	 * through: the stop settles or the budget expires, the hold asks for the quit
	 * that reaches the body below. A second quit arriving while that stop is still
	 * running is held against the same stop — see the hold's own module for why a
	 * spent flag could not do that and exited with the snapshot still running.
	 *
	 * `before-quit` starts the stop and cannot await it, so the wait lives here;
	 * the `will-quit` listener owns the owned cleanup and runs once this has
	 * settled. A stop that FAILS still re-quits - see the hold's own module for why
	 * that is the difference between a shutdown and an app that refuses to close
	 * without saying so.
	 */
	// Encoder windows go down in the synchronous part, ahead of every await below:
	// Electron closes the windows when this listener's synchronous part returns, and
	// a hidden renderer left running past that is a process the quit has to wait for.
	disposeAllRecordingEncoders();
	if (await holdQuitForSessionCookieSnapshot(event)) return;

	quitExitDeadline.phase("after the session-cookie hold");
	logger.info("App is about to quit", LogFileType.BACKEND);

	/*
	 * THE OWNED BACKEND'S STOP IS STARTED ON THE HANDLER THAT CAN WAIT; the
	 * `will-quit` intercept above carries it whenever it is slower than the window
	 * close.
	 *
	 * ELECTRON DOES NOT AWAIT LISTENERS. Measured (2026-09-30, Electron 44.3.0, and
	 * reproduced by review round 1's probes): a `before-quit` listener that awaits
	 * 1000 ms still saw `will-quit` fire 0-2 ms later. So what the await below buys
	 * is the stop being STARTED here and typically resolved before the quit reaches
	 * `will-quit` — not a guarantee that it has. Every stop slower than the
	 * window-close interval lands in `will-quit`'s fallback, which is why that
	 * intercept stays and why ITS completion terminal is the one that has to be
	 * reliable (review round 1, M1/M2).
	 *
	 * A REJECTED STOP MUST NOT TAKE THE REST OF THE SHUTDOWN WITH IT (review round
	 * 1, m1): there is no `unhandledRejection` handler under `src/main`, so an
	 * unconfirmed exit would reject this listener and skip the park report, the
	 * headless deadline, the mini-view teardown, the update hand-off and the
	 * browser-host stop — all of which belong to this quit however the backend's
	 * stop ended.
	 */
	if (!backendService.isOwnedCleanupComplete()) {
		try {
			await backendService.stop(false);
		} catch (error) {
			logger.error(
				"Owned backend stop rejected during quit; continuing the shutdown",
				LogFileType.BACKEND,
				error,
			);
		}
	}

	/*
	 * A WAITING CONVERSATION DIES WITH THE PROCESS, AND SAYS SO (review round 3,
	 * NIT-3). The queue is in-memory, so a park still waiting here is gone for good
	 * — and its losing launch was told it would be delivered by the next window the
	 * app creates. The line is the only place that promise can be seen to end, which
	 * is what makes a park that never arrived distinguishable from one the log
	 * simply lost.
	 *
	 * It lives HERE rather than in `will-quit`, where it was first written, because
	 * `scripts/owned-serve-lifecycle.test.mjs` slices and runs that handler on its
	 * own: a read of this module's queue is a reference that slice cannot satisfy,
	 * and a shutdown narrative belongs on the handler that already owns one.
	 */
	if (parkedLaunches.length > 0) {
		reportParksAtQuit(
			parkedLaunches.map((parked) => parked.session),
			reportRaise,
		);
	}
	/*
	 * The shortcut registrations, the mini view's close interception and the
	 * launcher watch were already stood down in the SYNCHRONOUS part of this
	 * handler — see the block beside `quitState.begin()` for why they cannot wait
	 * for the stop above (a window that refuses its close cancels the whole quit,
	 * and Electron closes the windows the moment this listener's sync part ends).
	 */
	/*
	 * Any quit, not only the panel's button.
	 *
	 * The relaunch promise used to belong to one control: quitting any other way
	 * while an install was in flight left it resting on whatever watchdog the
	 * install still happened to have, and on nothing at all once that watchdog's
	 * bounds had run out (UX U2). A quit is a quit for the install either way, so
	 * the app that is going away makes sure something will bring it back - and
	 * `window-all-closed` above is the same call, which is why the work is done
	 * once per quit.
	 */
	activeUpdateService?.quitForInFlightInstall("app quit");
	// Close every driven view, release the debugger sessions and remove the state
	// file, so a session stopping at the same moment does not read a record naming
	// a process that is already gone. Not awaited: `before-quit` is synchronous,
	// and each of these steps is also safe to lose (see `stopBrowserHost`).
	// Encoder windows were already destroyed at the top of this handler, in its
	// synchronous part (D21); a recording in flight is lost with the app, exactly as
	// the standard path's is. A second pass here is the idempotent backstop for a
	// quit that re-entered after the hold.
	disposeAllRecordingEncoders();
	void stopBrowserHost();
	void computerHost?.stop();
	/*
	 * The synchronous tail is done. What remains is the window close Electron
	 * runs as this listener's synchronous part ends, and the `will-quit` pass
	 * behind it - the phase that had no terminal on 2026-10-11. Marking it is
	 * what lets the deadline's line name this stage instead of leaving a
	 * post-mortem to infer it (tonight's could not name any stage at all).
	 */
	quitExitDeadline.phase("awaiting the window close");
});

// The exit event is synchronous: only the current captured handle is eligible.
process.on("exit", () => {
	// app.exit/fatal paths bypass will-quit; do not leave the private originals
	// for a JS timer or promise that will no longer get a turn.
	try {
		stopHeifPreviewsNow();
	} catch (error) {
		logger.error(
			"HEIF preview emergency cleanup failed",
			LogFileType.BACKEND,
			error,
		);
	}
	/*
	 * The voice rig too: an exit that never reached `will-quit` (app.exit, a
	 * fatal path) must not leave the ~5 GB s2s group behind. `stopNow` is
	 * synchronous and idempotent, so a quit that already ran it is unaffected.
	 */
	try {
		qwenVoice.stopNow();
	} catch (error) {
		logger.error("Voice rig emergency stop failed", LogFileType.BACKEND, error);
	}
	try {
		computerHost?.stopNow();
	} catch (error) {
		logger.error(
			"Computer companion emergency stop failed",
			LogFileType.BACKEND,
			error,
		);
	}
	try {
		backendService.emergencyStopOwned();
	} catch (error) {
		logger.error(
			"Owned backend emergency cleanup failed",
			LogFileType.BACKEND,
			error,
		);
	}
});

process.on("uncaughtException", (error) => {
	logger.error("Uncaught exception", LogFileType.BACKEND, error);
	void backendService
		.stop(false)
		.catch((stopError) => {
			logger.error(
				"Owned backend cleanup failed",
				LogFileType.BACKEND,
				stopError,
			);
		})
		.finally(() => {
			/*
			 * REVIEW F2: the crash exit is the other exit outside the `will-quit` pass,
			 * and a record CAN exist when it fires — a refusal that landed during the
			 * teardown, then a crash — so the record is spent here like at every other
			 * terminal (idempotent; an empty call is a no-op) before the process goes.
			 * The exit itself is unchanged, and the relauncher still waits for it: the
			 * spike measured `app.relaunch` + `process.exit` → successor.
			 */
			scheduleReopenAtQuitTerminal();
			process.exit(1);
		});
});
