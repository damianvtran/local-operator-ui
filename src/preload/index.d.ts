import type { ElectronAPI } from "@electron-toolkit/preload";
import type { ProgressInfo, UpdateInfo } from "electron-updater";
import type { PdfViewerStatus } from "../main/pdf-viewer-status";
import type { TelemetryConsentState } from "../main/telemetry-consent";
import type { UpdateCheckVerdict } from "../main/update-check-verdict";
import type {
	BackendUpdateCompletion,
	BackendUpdateErrorReport,
	BackendUpdateStatus,
} from "../main/update-service";
import type {
	AttachmentUploadResult,
	AttachmentUploadSource,
} from "../shared/attachment-upload";
import type { DaemonStatusSnapshot } from "../shared/backend-status";
import type {
	AddressHistoryRequest,
	AddressHistoryResponse,
} from "../shared/browser-address-history";
import type {
	BrowserHandoffRequest,
	BrowserHandoffReservation,
	BrowserHandoffSlot,
	BrowserPresentationIdentity,
} from "../shared/browser-handoff";
import type { MediaPermissionDecision } from "../shared/browser-media-permission";
import type { HumanTabActionOutcome } from "../shared/browser-tab-action";
import type {
	TabActionsMenuRequest,
	TabActionsMenuSelection,
} from "../shared/browser-tab-actions-menu";
import type {
	CombinedUpdateResult,
	CombinedUpdateTargets,
} from "../shared/combined-update";
import type {
	ComputerApproveAndGuideRequest,
	ComputerApproveAndGuideResponse,
	ComputerBlocklistMutationResult,
	ComputerBlocklistSnapshot,
	ComputerCompanionStatus,
	ComputerMenuAction,
	ComputerPermissionGuideRequest,
	ComputerPermissionGuideResponse,
	ComputerRestartResponse,
	ComputerShortcutState,
	ComputerVoiceLockNotice,
	ComputerVoiceSampleRequest,
	ComputerVoiceSampleResponse,
	ComputerVoiceToggleRequest,
	ComputerVoiceToggleResponse,
	ComputerVoiceUtteranceRequest,
	ComputerVoiceUtteranceResponse,
	ValidateComputerShortcutResult,
} from "../shared/computer-use";
import type {
	DesktopAPI,
	DirectoryListing,
	ExternalOpenOutcome,
	ExternalOpenRefusedPayload,
	FileActionOutcome,
	ProbedFile,
	ReadFileBytesResponse,
} from "../shared/desktop-contract";
import type { HeifPreviewSize } from "../shared/heif-preview";
import type {
	MiniViewDialogPayload,
	MiniViewDismissReason,
	MiniViewRegistrationState,
	MiniViewSummonedPayload,
} from "../shared/mini-view";
import type {
	ChordClaim,
	RecordingShortcutState,
} from "../shared/recording-shortcut";
import type {
	WindowChromeColors,
	WindowChromeFacts,
	WindowChromeState,
} from "../shared/window-chrome";
import type {
	GlassScheme,
	GlassSettings,
	WindowGlassFacts,
	WindowGlassState,
} from "../shared/window-glass";
import type { DevDriverBridge } from "./dev-driver";

// Matching same type in `src/main/index.ts`
type ReadFileResponse =
	| { success: true; data: string }
	| { success: false; error: unknown }; // or use `string` if you always send error.message

declare global {
	interface Window {
		electron: ElectronAPI;
		/**
		 * The renderer dev driver, present ONLY in an armed launch.
		 *
		 * Optional on purpose: it is absent in every normal run, and typing it as
		 * always-present would invite renderer code to call it without asking.
		 * `docs/agent-driver.md` says what arming requires.
		 */
		__loDevDriver?: DevDriverBridge;
		api: {
			/**
			 * Whether THIS launch may report to PostHog.
			 *
			 * From `window`'s `additionalArguments` via the preload, never from a
			 * `VITE_*` value: those are inlined at build time, so a build made with
			 * the project key carries it whatever the launch says. `false` in every
			 * launch that did not resolve to telemetry on — including one whose
			 * switch was set to a value the app does not understand, and any host
			 * that is not an app window (see `src/main/telemetry-launch.ts`).
			 */
			telemetryEnabled: boolean;
			/**
			 * The user's telemetry opt-in, owned by main
			 * (`src/main/telemetry-consent.ts`). Default off: no record is "not
			 * opted in". `effective` = launch allows AND opted in.
			 */
			telemetryConsent: {
				get(): Promise<TelemetryConsentState>;
				set(optedIn: boolean): Promise<TelemetryConsentState>;
				onChange(listener: (state: TelemetryConsentState) => void): () => void;
			};
			/**
			 * The installed app's version (`app.getVersion()`), from the window's
			 * `additionalArguments` via the preload, so it is readable synchronously
			 * before PostHog's first event. `null` outside an app window or when main
			 * had no version-shaped value to send.
			 */
			appVersion: string | null;
			/**
			 * The window's claim about which conversations hold an open queued ask, and
			 * main's request to send it again (`shared/app-attention-queued-asks.ts`).
			 *
			 * An `answer` status beside one of these ids is already counted by the
			 * window's own ask badge, so app-main must not count it as a blocking gate
			 * too; an `approval` stays a gate either way.
			 */
			appAttention: {
				reportQueuedAskSessions: (ids: readonly string[]) => void;
				onQueuedAskSessionsResync: (callback: () => void) => () => void;
			};
			/**
			 * The window chrome, the same three calls the preload exposes.
			 *
			 * `facts` is a function rather than a value so the renderer reads it once, in
			 * `main.tsx`, before React renders - the attributes it returns decide whether
			 * every column's first row starts 32px lower, and a value read after the first
			 * paint is a visible jump on every launch.
			 */
			windowChrome: {
				facts: () => WindowChromeFacts;
				report: (report: {
					themeId?: string;
					colors?: Partial<WindowChromeColors>;
					accent?: string;
					cornerGround?: string;
				}) => Promise<boolean>;
				popupAppMenu: () => Promise<boolean>;
				onState: (callback: (state: WindowChromeState) => void) => () => void;
			};
			/** The window glass bridge; see `src/shared/window-glass.ts`. */
			windowGlass: {
				facts: () => WindowGlassFacts;
				get: () => Promise<WindowGlassState | null>;
				set: (
					patch: Partial<GlassSettings>,
				) => Promise<WindowGlassState | null>;
				reportScheme: (scheme: GlassScheme) => Promise<boolean>;
				/** The renderer's `backdrop-filter` support; the gate re-decides on it. */
				reportRenderer: (report: {
					backdropFilter: boolean;
				}) => Promise<WindowGlassState | null>;
				onState: (callback: (state: WindowGlassState) => void) => () => void;
			};
			desktop: DesktopAPI;
			/**
			 * The mini view's bridge (design §D.3): the summon/dismiss pair and the
			 * global-shortcut registration state the settings row and the mini
			 * header read. Types come from `src/shared/mini-view.ts`, the one source
			 * main, the preload and this file all import, so a channel or a payload
			 * shape cannot drift between them.
			 */
			recordingShortcut: {
				get: () => Promise<RecordingShortcutState>;
				markPending: (value?: string) => void;
				onChange: (
					callback: (state: RecordingShortcutState) => void,
				) => () => void;
				syncClaims: (rev: number, claims: ChordClaim[]) => void;
			};
			miniView: {
				onSummoned: (
					callback: (payload: MiniViewSummonedPayload) => void,
				) => () => void;
				dismiss: (reason: MiniViewDismissReason) => Promise<void>;
				/** The content height this frame needs; main clamps and resizes. */
				resize: (height: number) => void;
				/** This document has committed its first paint; the window may be shown. */
				painted: () => void;
				/** A native dialog on this window opened or closed (blur latch). */
				onDialog: (
					callback: (payload: MiniViewDialogPayload) => void,
				) => () => void;
				onRegistration: (
					callback: (state: MiniViewRegistrationState) => void,
				) => () => void;
				getRegistration: () => Promise<MiniViewRegistrationState>;
			};
			/**
			 * The browser feature's chrome controls. Shapes are `unknown` because
			 * main owns the projection: the renderer renders what it is given, and a
			 * mirrored interface here would be a second copy of a shape that can
			 * drift from the one main actually sends.
			 */
			browser: {
				pageControl: (
					tabId: number,
					action:
						| "open"
						| "close"
						| "search"
						| "print"
						| "in"
						| "out"
						| "reset",
					query: string,
					forward: boolean,
					next: boolean,
					presentation?: BrowserPresentationIdentity,
				) => Promise<unknown>;
				setChordFocus: (focused: boolean, fence?: number) => Promise<void>;
				reopenTab: (
					sessionId?: string | null,
					presentation?: BrowserPresentationIdentity,
				) => Promise<unknown>;
				focusPage: (
					presentation?: BrowserPresentationIdentity,
				) => Promise<void>;
				/** S6b: the native approvals card. The renderer passes the resolved
				 * locale and direction; main has no catalogue. */
				openApprovalsCard: (input: {
					entryId?: string;
					locale?: string;
					dir?: "ltr" | "rtl";
					theme?: "light" | "dark";
					palette?: string | null;
					paletteVars?: Record<string, string> | null;
					fontScale?: number;
				}) => Promise<unknown>;
				closeApprovalsCard: () => Promise<unknown>;
				setApprovalsCardContext: (input: {
					locale?: string;
					dir?: "ltr" | "rtl";
					theme?: "light" | "dark";
					palette?: string | null;
					paletteVars?: Record<string, string> | null;
					fontScale?: number;
					requesterLabels?: Readonly<Record<string, string>>;
				}) => Promise<unknown>;
				onChord: (
					callback: (
						message: import("../shared/browser-chord").BrowserChordMessage,
					) => void,
				) => () => void;
				state: () => Promise<unknown>;
				/** S4b's product popout: a display projection in, a validated commit
				 * or a main-decided dismissal out. Absent on a launch with no
				 * controller (pre-S4b builds, tests). */
				addressOverlay: {
					project: (payload: unknown) => Promise<unknown>;
					onEvent: (callback: (event: unknown) => void) => () => void;
				};
				/** `sessionId` attributes the new tab to the conversation it was opened
				 * from; `null` (and absent) mean it belongs to no conversation. */
				reorderTabs: (ids: number[]) => Promise<unknown>;
				actOnTab: (
					tabId: number,
					action: "duplicate" | "reload" | "mute" | "unmute",
				) => Promise<HumanTabActionOutcome>;
				/** The tab strip's actions menu, popped as a NATIVE menu by main.
				 * Resolves with the selected item id, or null when the menu was
				 * dismissed (or cannot be shown, as in a headless run). */
				tabActionsMenu: (
					request: TabActionsMenuRequest,
				) => Promise<TabActionsMenuSelection>;
				newTab: (
					sessionId?: string | null,
					presentation?: BrowserPresentationIdentity,
				) => Promise<unknown>;
				/** A local web link the user clicked: main opens it in a new user tab
				 * already loading `url`, attributed to `sessionId` (null when absent).
				 * `presentation` is the hand-off fence `newTab` carries; main answers
				 * `false` for a refused intent. */
				openUrl: (
					url: string,
					sessionId?: string | null,
					presentation?: BrowserPresentationIdentity,
				) => Promise<unknown>;
				closeTab: (
					tabId: number,
					presentation?: BrowserPresentationIdentity,
				) => Promise<unknown>;
				/** A bulk close. `{ mode: "ids", tabIds }`, or `{ mode: "conversation",
				 * sessionId }` which main resolves against the live registry. */
				closeTabs: (intent: unknown) => Promise<unknown>;
				activateTab: (
					tabId: number,
					trusted?: boolean,
					presentation?: BrowserPresentationIdentity,
				) => Promise<unknown>;
				beginHandoff?: (
					request: BrowserHandoffRequest,
				) => Promise<BrowserHandoffReservation | null>;
				presentHandoff?: (
					reservation: BrowserHandoffReservation,
					rect: {
						x: number;
						y: number;
						width: number;
						height: number;
						borderRadius?: number;
					},
				) => Promise<boolean>;
				confirmHandoff?: (
					reservation: BrowserHandoffReservation,
				) => Promise<boolean>;
				cancelHandoff?: (
					sequence: number,
					slot: BrowserHandoffSlot,
					expectedFence: number,
				) => Promise<void>;
				/** Local address suggestions. The expected tab is the one the field's
				 * draft belongs to; main refuses a request for a tab that is no longer
				 * active. */
				addressHistory: (
					request: AddressHistoryRequest,
				) => Promise<AddressHistoryResponse>;
				navigate: (url: string, expectedTabId?: number) => Promise<unknown>;
				/** Home: no argument, because main owns the start state. */
				home: () => Promise<unknown>;
				reload: (
					hard?: boolean,
					presentation?: BrowserPresentationIdentity,
				) => Promise<unknown>;
				stop: () => Promise<unknown>;
				/** The recovery click on the `unavailable` state (round 1, D1a): no argument,
				 * because the host restarts the same window's browser. */
				retry: () => Promise<unknown>;
				history: (
					direction: "back" | "forward",
					presentation?: BrowserPresentationIdentity,
				) => Promise<unknown>;
				setContentRect: (
					rect: {
						x: number;
						y: number;
						width: number;
						height: number;
						borderRadius?: number;
					} | null,
					fence?: number,
					takeover?: BrowserHandoffReservation,
				) => Promise<unknown>;
				setViewVisible: (
					visible: boolean,
					/** Why the view is hidden, when it is: the browser's own state
					 * page rather than an overlay. See `registry.ts:chromeVisible`. */
					ownPage?: boolean,
					/** The browser's own content state even while an overlay hides it;
					 * controls are refused on it (QA Q3-1). */
					ownStatePage?: boolean,
					fence?: number,
				) => Promise<unknown>;
				handOver: (tabId: number, sessionId: string) => Promise<unknown>;
				revokeHandOver: (tabId: number) => Promise<unknown>;
				/** Pause the agent's actions on one tab (it can still read it). */
				takeOver: (tabId: number) => Promise<unknown>;
				/** Let the agent act on that tab again. */
				resumeAgent: (tabId: number) => Promise<unknown>;
				respondToConsent: (
					entryId: string,
					decision: "once" | "session" | "site" | "domain" | "deny",
				) => Promise<unknown>;
				revokeApproval: (origin: string) => Promise<unknown>;
				revokeAllApprovals: () => Promise<unknown>;
				forgetSite: (origin: string) => Promise<unknown>;
				clearData: (
					what: "cookies" | "cache" | "everything",
				) => Promise<unknown>;
				/**
				 * Answer a surfaced passkey chooser: an offered credential id, or `null` for a
				 * dismissal. Main validates the id against the accounts it offered.
				 */
				respondToWebauthn: (
					requestId: string,
					credentialId: string | null,
				) => Promise<unknown>;
				/**
				 * A `navigator.credentials.get()` matched more than one passkey. The renderer
				 * has to ask which one; an unanswered request is cancelled with
				 * `NotAllowedError` once the chooser's own timeout expires.
				 *
				 * `tabId`/`pageTitle` name the PAGE that asked when main could resolve it from
				 * the event's frame, and are null otherwise — the view is suppressed while the
				 * chooser is up, so the page is the one thing the user cannot see for
				 * themselves.
				 */
				onWebauthnRequest: (
					callback: (payload: {
						requestId: string;
						relyingPartyId: string;
						accounts: Array<{
							credentialId: string;
							name: string | null;
							displayName: string | null;
						}>;
						tabId: number | null;
						pageTitle: string | null;
					}) => void,
				) => () => void;
				/**
				 * The choosers still waiting, oldest first, as main holds them.
				 *
				 * The pull half of the queue: a request raised while nothing was mounted was
				 * pushed to nobody, so the surface asks main rather than assuming it saw every
				 * event.
				 */
				pendingWebauthnRequests: () => Promise<
					Array<{
						requestId: string;
						relyingPartyId: string;
						accounts: Array<{
							credentialId: string;
							name: string | null;
							displayName: string | null;
						}>;
						tabId: number | null;
						pageTitle: string | null;
					}>
				>;
				/**
				 * A chooser main has settled. `outcome` is `chosen` or `dismissed` for the
				 * user's own answers; anything else means the request ended without them and
				 * the surface has to say so rather than leave a dead dialog up.
				 */
				onWebauthnSettled: (
					callback: (payload: {
						requestId: string;
						outcome:
							| "chosen"
							| "dismissed"
							| "expired"
							| "host-stopped"
							| "credential-not-offered";
					}) => void,
				) => () => void;
				/** Reveal the host's own download directory (§16.4). Takes no path, and
				 * ANSWERS whether it opened: `shell.openPath` returns its failure rather than
				 * throwing, so the answer is what a caller needs to show one. */
				revealDownloads: () => Promise<{ opened: boolean; message: string }>;
				/** Dismiss the passkey notice `at` on `tabId`; false when it was replaced. */
				dismissPasskeyNotice: (tabId: number, at: number) => Promise<boolean>;
				/** Answer the camera/microphone prompt `id` on `tabId`; false when it was
				 * replaced or the click was not trusted. */
				decideMediaPermission: (
					tabId: number,
					id: string,
					decision: MediaPermissionDecision,
					trusted: boolean,
					presentation: BrowserPresentationIdentity,
				) => Promise<boolean>;
				/** Open the macOS Privacy pane for the system-blocked notice `id`;
				 * false when it was replaced or the platform has no such pane. */
				openMediaSystemSettings: (
					tabId: number,
					id: string,
					presentation: BrowserPresentationIdentity,
				) => Promise<boolean>;
				/** Extension manager ops; see src/shared/browser-extensions.ts. */
				extensions: (
					request: import("../shared/browser-extensions").ExtensionsRequest,
				) => Promise<import("../shared/browser-extensions").ExtensionsResponse>;
				/** Open the tab's own page in the system browser through the vetted door.
				 * Takes no URL: main reads the tab's URL itself. */
				openPasskeyNotice: (
					tabId: number,
					at: number,
				) => Promise<{ ok: true } | { ok: false; reason: string }>;
				/** An agent tab's passkey notice: open the same page in a new user tab,
				 * where password-manager extensions work. Takes no URL. */
				continuePasskeyNoticeInUserTab: (
					tabId: number,
					at: number,
				) => Promise<{ ok: true } | { ok: false; reason: string }>;
				/** Dismiss the "finish signing in here" strip of a passkey-continue
				 * copy. False when that tab had none. */
				dismissPasskeyContinued: (tabId: number) => Promise<boolean>;
				/** A sidebar notification row's click (`user-attention.ts`): the tab
				 * becomes active and its held popups are presented. */
				openUserAttention: (tabId: number) => Promise<unknown>;
				/** Live composite of an overlay-suppressed page (main's
				 * `composite-bridge.ts`). Full BGRA frames; display-only. */
				onCompositeFrame: (
					callback: (frame: {
						generation: number;
						tabId: number;
						webContentsId: number;
						documentEpoch: number;
						frameSeq: number;
						width: number;
						height: number;
						pixels: Uint8Array;
					}) => void,
				) => () => void;
				onCompositeClear: (
					callback: (clear: { generation: number; reason: string }) => void,
				) => () => void;
				ackCompositeFrame: (ack: {
					generation: number;
					frameSeq: number;
				}) => Promise<boolean>;
				setCompositeConsumer: (ready: boolean) => Promise<void>;
				onStateChanged: (callback: () => void) => () => void;
				onConsentChanged: (callback: () => void) => () => void;
				onConsentAttention: (
					callback: (payload: {
						entryId: string;
						/** The conversation whose agent asked, or null for a request no
						 * conversation owns (`sessionRequesterOf` in main). Declared here as
						 * the implementation does, because this file is the renderer's
						 * contract and the two are read from opposite sides of the process. */
						requesterSessionId: string | null;
					}) => void,
				) => () => void;
			};
			/**
			 * The console feature's controls, and its one push channel.
			 *
			 * The control plane is request/response and the data plane is a
			 * subscription: `subscribe` answers with the bytes to replay first and the
			 * offset the live frames resume from, so the replay-then-stream step cannot
			 * race. Main owns the grid, so `setContentRect` reports measurements and
			 * never applies a size.
			 */
			console: {
				state: (sessionId?: string | null) => Promise<unknown>;
				cleanupOwner?: (sessionId: string) => Promise<unknown>;
				/** Attach the pending local draft's console surfaces to the conversation
				 * a successful first send created. Same handle, same pty, same history. */
				adoptPending: (sessionId: string) => Promise<unknown>;
				/** A surface the USER asked for. Main sets the origin to `user`. */
				createSurface: (request: {
					sessionId: string;
					cwd?: string;
					command?: string;
					cols?: number;
					rows?: number;
				}) => Promise<unknown>;
				closeSurface: (
					surface: string,
					options?: { kill?: boolean; retain?: boolean },
				) => Promise<unknown>;
				openPane: (surface: string) => Promise<unknown>;
				closePane: () => Promise<unknown>;
				selectSurface: (surface: string) => Promise<unknown>;
				input: (
					surface: string,
					text: string,
					options?: { paste?: boolean },
				) => Promise<unknown>;
				keys: (surface: string, keys: string[]) => Promise<unknown>;
				setContentRect: (
					surface: string,
					report: {
						contentRect: {
							x: number;
							y: number;
							width: number;
							height: number;
						};
						cellWidth: number;
						cellHeight: number;
						visible: boolean;
						theme?: string | null;
					},
				) => Promise<unknown>;
				setSecure: (surface: string, on: boolean) => Promise<unknown>;
				subscribe: (
					surface: string,
					fromByte: number,
				) => Promise<{
					surface: string;
					replay_base64: string;
					from_byte: number;
					to_byte: number;
					truncated: boolean;
				}>;
				unsubscribe: (surface: string) => Promise<unknown>;
				/**
				 * Main broadcast a state change — today only a grid it decided (§8.2 step
				 * 2(c)). No payload: the mirror applies a grid only as the value main
				 * returned, so a listener re-reads `state()` rather than trusting a number
				 * pushed to it.
				 */
				onStateChanged: (callback: () => void) => () => void;
				onOutput: (
					callback: (payload: {
						surface: string;
						seq: number;
						bytes_base64: string;
					}) => void,
				) => () => void;
				onExit: (
					callback: (payload: { surface: string; exit_code: number }) => void,
				) => () => void;
				onReveal: (
					callback: (payload: {
						surface: string;
						session_id: string;
						mode: "none" | "session" | "open";
					}) => void,
				) => () => void;
				/**
				 * A signal, not the state: refetch `state()` when it fires.
				 *
				 * `console-state` is the one projection (design 10.2), so this carries
				 * nothing and the renderer re-reads rather than receiving a second, partial
				 * description of the same surfaces that could drift from the first.
				 */
				onStateChanged: (callback: () => void) => () => void;
			};
			/**
			 * The capture view's own bridge (design 13.2/13.3).
			 *
			 * A SEPARATE NAMESPACE FROM `console`, deliberately: the console namespace
			 * authorizes the app's window's main frame, and a renderer that exists to be
			 * photographed must not be able to read, type into or resize a surface. This
			 * one carries exactly what a reconstruction needs - a measurement request, the
			 * record's bytes, and two answers - and nothing that could act on a surface.
			 */
			desktopCapture: {
				/** Main asks for the cell's pixel size, once per window. */
				onMeasure: (callback: () => void) => () => void;
				/** The page's answer: the same measurement the pane reports to main. */
				measured: (report: { cellWidth: number; cellHeight: number }) => void;
				/** Main feeds one surface's record to paint. */
				onFeed: (
					callback: (payload: {
						nonce?: number;
						surface?: string;
						cols: number;
						rows: number;
						theme: string | null;
						bytes_base64: string;
					}) => void,
				) => () => void;
				/** The page's "I have painted", with the renderer it painted with. */
				settled: (report: { renderer: string }) => void;
			};
			/**
			 * The server-status signal, from the MAIN process.
			 *
			 * Not a health probe made by the renderer: main sends no Origin and holds
			 * the bearer, so this answer cannot be turned into "server down" by a CORS
			 * or allowlist decision (see `shared/backend-status.ts`).
			 *
			 * `reconnect` asks main to re-discover NOW (the connectivity banner's
			 * Retry) and answers with the snapshot it ended on.
			 */
			backend: {
				getStatus: () => Promise<DaemonStatusSnapshot>;
				reconnect: () => Promise<DaemonStatusSnapshot>;
				/** Stop and start this app's own server (the start-up panel's Restart). */
				restart?: () => Promise<DaemonStatusSnapshot>;
				onStatusChange: (
					callback: (snapshot: DaemonStatusSnapshot) => void,
				) => () => void;
			};
			/**
			 * Open a path in the OS's own application. Answers with an outcome rather
			 * than `void`: `shell.openPath` RETURNS its failure as a string rather
			 * than throwing, so a caller that ignores the answer cannot tell an
			 * opened file from one that opened nothing.
			 */
			openFile: (filePath: string) => Promise<FileActionOutcome>;
			readFile: (
				filePath: string,
				encoding?: BufferEncoding,
			) => Promise<ReadFileResponse>;
			/**
			 * The filesystem path behind a `File` the OS handed the renderer, or `""`
			 * when it has none.
			 *
			 * The preload's only non-IPC member: it wraps Electron's
			 * `webUtils.getPathForFile`, which the renderer cannot call under context
			 * isolation. Always answers a string - a `File` that was constructed in JS
			 * rather than backed by a file on disk has no path, and that is an answer
			 * rather than a failure.
			 */
			getPathForFile: (file: File) => string;
			/**
			 * The clipboard's plain text, synchronously, for a composer `paste`
			 * handler deciding whether to cancel the browser's insert (issue
			 * #1573): a macOS file paste omits `text/plain` from the event while
			 * Chromium still inserts the file's name. Blocks the renderer for one
			 * main-process read; call it only from inside a paste handler. `""`
			 * when there is nothing to read or the read failed.
			 */
			readPasteTextSync: () => string;
			/**
			 * Bytes for the in-app viewers (PDF, image, audio). The failure case is a
			 * discriminant rather than an `Error`, because structured clone strips a
			 * custom Error's prototype and `instanceof` would never be true here.
			 */
			readFileBytes: (
				filePath: string,
				maxBytes?: number,
			) => Promise<ReadFileBytesResponse>;
			readHeifPreview: (
				filePath: string,
				size: HeifPreviewSize,
				maxBytes?: number,
			) => Promise<ReadFileBytesResponse>;
			/** Parse status of this app window's already mounted native PDF guest. */
			pdfViewerStatus: (blobUrl: string) => Promise<PdfViewerStatus>;
			/**
			 * Upload one composer attachment to the daemon's attachment store. Main owns
			 * the read and the multipart POST; the renderer receives the stored record
			 * or a typed refusal carrying the sentence it renders (contract v1 §1.1).
			 */
			uploadAttachment: (
				source: AttachmentUploadSource,
			) => Promise<AttachmentUploadResult>;
			/**
			 * Resolve and stat a batch of paths, returning the RESOLVED path each one
			 * maps to. That resolved path is the Files panel's identity for a file.
			 */
			probeFiles: (
				paths: string[],
				cwd?: string,
				options?: { fresh?: boolean },
			) => Promise<ProbedFile[]>;
			/**
			 * One directory's listable entries, sorted by name, at most
			 * `DIRECTORY_ENTRY_LIMIT` of them per call.
			 */
			listDirectory: (dir: string, cwd?: string) => Promise<DirectoryListing>;
			openExternal: (url: string) => Promise<ExternalOpenOutcome>;
			/**
			 * Subscribe to refusals of the anchor path - a click that left through the
			 * main process's `window.open` door has no caller to answer, so main pushes
			 * the refusal (round-2 R-4). Returns the unsubscribe.
			 */
			onExternalOpenRefused: (
				callback: (payload: ExternalOpenRefusedPayload) => void,
			) => () => void;
			/**
			 * Reveal a path in the OS file manager. The main process stats the path
			 * first, because `showItemInFolder` returns nothing and will happily
			 * reveal the parent of a path that does not exist.
			 */
			/**
			 * Subscribe to notification sounds main asks this window to play (its
			 * fallback when the OS cannot play them). Returns the unsubscribe.
			 */
			onNotificationSound?: (
				callback: (bytes: Uint8Array) => void,
			) => () => void;
			/**
			 * Raise one real banner with the configured notification sound.
			 * Optional: absent outside Electron (Storybook, browser development).
			 */
			sendTestNotification?: () => Promise<
				{ shown: true } | { shown: false; reason: "unsupported" | "suppressed" }
			>;
			showItemInFolder: (filePath: string) => Promise<FileActionOutcome>;
			systemInfo: {
				getAppVersion: () => Promise<string>;
				getPlatformInfo: () => Promise<{
					platform: string;
					arch: string;
					nodeVersion: string;
					electronVersion: string;
					chromeVersion: string;
				}>;
			};
			preferences?: {
				/** Null means the desktop cannot confirm a usable setting. */
				overnightUpdates: (value?: boolean) => Promise<boolean | null>;
			};
			updater: {
				/** `manual` marks a check the user asked for (see the preload note). */
				checkForUpdates: (options?: { manual?: boolean }) => Promise<{
					updateInfo: UpdateInfo;
					// biome-ignore lint/suspicious/noExplicitAny: Complex type from electron-updater
					cancellationToken: any;
				}>;
				checkForBackendUpdates: () => Promise<{
					currentVersion: string;
					latestVersion: string;
					updateCommand: string;
					canManageUpdate?: boolean;
					remedy?: string;
				} | null>;
				// The aggregate check's own answer, and the ONLY source of the "up to
				// date" affirmation: a value that says the whole check proved both
				// channels current, never merely that one of them had nothing to
				// offer. See `src/main/update-check-verdict.ts`. `silent` is the
				// caller's own flag for suppressing this check's per-channel
				// `*-not-available` events.
				checkForAllUpdates: (options?: {
					manual?: boolean;
					silent?: boolean;
				}) => Promise<UpdateCheckVerdict>;
				/** The last install that did not complete, if the app recorded one. */
				getLastInstallAttempt: () => Promise<{
					targetVersion: string;
					runningVersion: string;
					startedAt: string | null;
					detectedAt: string;
					detail: string;
					attempts: number;
				} | null>;
				updateBackend: (targetVersion?: string) => Promise<boolean>;
				// biome-ignore lint/suspicious/noExplicitAny: Return type from electron-updater is complex
				downloadUpdate: () => Promise<any[]>;
				quitAndInstall: () => Promise<boolean>;
				installCombinedUpdate: (
					targets: CombinedUpdateTargets,
				) => Promise<CombinedUpdateResult>;
				/**
				 * Quit so an install that is already running can finish, rather than
				 * starting a new one: Squirrel cancels an install while an instance of
				 * the app is running, and this is the app getting out of its way.
				 */
				quitForUpdateInstall: () => Promise<boolean>;
				moveToApplications: () => Promise<
					| { ok: true }
					| { ok: false; reason: string; message: string; detail: string }
				>;
				onUpdateAvailable: (callback: (info: UpdateInfo) => void) => () => void;
				onUpdateNotAvailable: (
					callback: (info: UpdateInfo) => void,
				) => () => void;
				onUpdateDevMode: (callback: (message: string) => void) => () => void;
				onUpdateNpxAvailable: (
					callback: (info: {
						currentVersion: string;
						latestVersion: string;
						updateCommand: string;
					}) => void,
				) => () => void;
				onBackendUpdateAvailable: (
					callback: (info: {
						currentVersion: string;
						latestVersion: string;
						updateCommand: string;
						canManageUpdate?: boolean;
						remedy?: string;
						startupMode?: string;
						/**
						 * How the install was classified, for the details line. Never carries
						 * the running/install skew: the two readings are structured fields so
						 * the panel can say both in prose (review D3).
						 */
						detail?: string;
						/** True when the install follows a source tree, not the release. */
						sourceBuild?: boolean;
						/** Whether the press cannot interrupt a running session (`entry-point` route only). */
						nonDisruptive?: boolean;
						/**
						 * The version the daemon SERVING this app reports, when it was
						 * readable. `currentVersion` above is the install on disk, which an
						 * update is what moves; the two differ between a landed install and
						 * the restart, and on every daemon this app did not start.
						 */
						runningVersion?: string | null;
						/**
						 * True when this event answers a check the user asked for, as
						 * opposed to the periodic or start-up check. The by-hand panel
						 * is only dismissed by the user's own check (review U12).
						 */
						manual?: boolean;
						/**
						 * Whether the app may restart the daemon serving this app.
						 *
						 * The reading that decides the managed arm's consequence sentence: the plan
						 * states it from the INSTALL's layout and cannot know who started the
						 * server, so an adopted daemon's offer used to promise a restart that
						 * cannot happen (UX U9). False means the server keeps running the old
						 * build until it restarts on its own, and nothing in flight is dropped.
						 */
						restartable?: boolean;
						/**
						 * Whether the environment `update-backend` would move is the app's own.
						 *
						 * The second ownership reading (design D5): `restartable` answers who
						 * started the DAEMON, which is also true in GLOBAL_INSTALL mode, while
						 * this answers whose INSTALL the press would move - so it is what lets
						 * the skew panel offer its restart control only where that press is the
						 * restart the label promises.
						 */
						appOwnedEnvironment?: boolean;
						combinedInstallable?: boolean;
					}) => void,
				) => () => void;
				onBackendUpdateDevMode: (
					callback: (message: string) => void,
				) => () => void;
				onBackendUpdateNotAvailable: (
					callback: (info: BackendUpdateStatus) => void,
				) => () => void;
				onBackendUpdateCompleted: (
					callback: (completion: BackendUpdateCompletion | null) => void,
				) => () => void;
				/**
				 * Which phase the running update is in, announced as it changes.
				 *
				 * The install and the restart are one unchanging panel otherwise, and on a
				 * cold cache they are ~47 s and ~15 s of it (UX U4).
				 */
				onBackendUpdateProgress: (
					callback: (progress: {
						/**
						 * `draining` is the wait before the REBUILD install: the app holds the checkout
						 * rebuild back while the sessions on this machine finish the turns they are
						 * running - the one route whose tree rewrite can cut a turn; restarts stopped
						 * waiting on 2026-09-29. It is its own phase because it can last minutes and
						 * no install has begun.
						 */
						phase: "draining" | "installing" | "restarting";
						/**
						 * How long the PRESS has been waiting for the fleet, when the phase is
						 * `draining` (design round 1, D3).
						 *
						 * The one number the app already has for a wait that can run to ten
						 * minutes: without it the frame is byte-identical to a hung one, and the
						 * draining arm is the only in-flight phase with nothing on screen that
						 * moves. Absent on the other phases, and absent from an older producer.
						 */
						waitedMs?: number;
						/** True when the run is the checkout REBUILD rather than the release path. */
						sourceRebuild?: boolean;
					}) => void,
				) => () => void;
				/**
				 * A server update that failed: the reason from the main process, and the
				 * phase that wrote it (`check` for a version check the user may have
				 * pressed, `update` for the update attempt itself).
				 */
				onBackendUpdateError: (
					callback: (report: BackendUpdateErrorReport) => void,
				) => () => void;
				onBackendUpdateManualRequired: (
					callback: (info: {
						message: string;
						command: string;
						detail?: string;
						/** The version the panel is waiting for, and what is running. */
						latestVersion?: string | null;
						currentVersion?: string | null;
						/** The version the INSTALL reports, when it is not the running one. */
						installVersion?: string | null;
						runningVersion?: string | null;
						sourceBuild?: boolean;
						/** Whether the install is one of the app's own - see the panel's copy. */
						appOwned?: boolean;
					}) => void,
				) => () => void;
				onUpdateDownloaded: (
					callback: (info: UpdateInfo) => void,
				) => () => void;
				onUpdateError: (callback: (error: string) => void) => () => void;
				/** Reasons the app refused to start an install, with the remedy. */
				onUpdateInstallBlocked: (
					callback: (info: {
						code: string;
						version: string | null;
						message: string;
						remedy: { text: string; url?: string; command?: string };
						detail?: string;
					}) => void,
				) => () => void;
				/** A previous install that never completed, reported on the next start. */
				onUpdateInstallFailed: (
					callback: (info: {
						targetVersion: string;
						message: string;
						remedy: { text: string; url?: string; command?: string };
						detail: string;
						/** How many times this target has failed here. */
						attempts?: number;
						/** True when opening the app is what cancelled the install. */
						cancelledByRelaunch?: boolean;
					}) => void,
				) => () => void;
				/** An install that is still running right now, found on this start. */
				onUpdateInstallInFlight: (
					callback: (info: {
						targetVersion: string;
						message: string;
						detail: string;
					}) => void,
				) => () => void;
				onUpdateProgress: (
					callback: (progressObj: ProgressInfo) => void,
				) => () => void;
				/** The step a pre-quit install is on, so the panel can name the wait. */
				onUpdateInstallProgress: (
					callback: (info: {
						phase: "verifying" | "staging" | "starting";
					}) => void,
				) => () => void;
				/** An install that landed, reported once on the launch after it. */
				onUpdateInstallSucceeded: (
					callback: (info: { version: string }) => void,
				) => () => void;
				onBeforeQuitForUpdate: (callback: () => void) => () => void;
			};
			ipcRenderer: {
				send: (channel: string, ...args: unknown[]) => void;
				on: (
					channel: string,
					func: (...args: unknown[]) => void,
				) => (() => void) | undefined;
			};
			/** Local Operator Computer companion Settings & direct-control bridge. */
			computer: {
				readonly usesDeviceControlPane: boolean;
				readonly requiresDeviceControlGrant: boolean;
				getStatus: () => Promise<ComputerCompanionStatus>;
				onStatusChanged: (
					callback: (status: ComputerCompanionStatus) => void,
				) => () => void;
				onStatus: (
					callback: (status: ComputerCompanionStatus) => void,
				) => () => void;
				getShortcut: () => Promise<ComputerShortcutState>;
				validateShortcut: (
					chord: string,
				) => Promise<ValidateComputerShortcutResult>;
				testShortcut: (
					timeoutMs?: number,
				) => Promise<{ delivered: boolean; state: ComputerShortcutState }>;
				saveShortcut: (chord: string) => Promise<ComputerShortcutState>;
				onShortcutChanged: (
					callback: (state: ComputerShortcutState) => void,
				) => () => void;
				openPermissionsGuide: (
					request: ComputerPermissionGuideRequest,
				) => Promise<ComputerPermissionGuideResponse>;
				approveAndGuide: (
					request?: ComputerApproveAndGuideRequest,
				) => Promise<ComputerApproveAndGuideResponse>;
				getBlocklist: () => Promise<ComputerBlocklistSnapshot>;
				resetBlocklist: (revision: string) => Promise<boolean>;
				showBlocklistFolder: () => Promise<boolean>;
				addBlockedApp: (
					appId: string,
				) => Promise<ComputerBlocklistMutationResult>;
				removeBlockedApp: (
					appId: string,
				) => Promise<ComputerBlocklistMutationResult>;
				toggleVoice: (
					request: ComputerVoiceToggleRequest,
				) => Promise<ComputerVoiceToggleResponse>;
				voiceSample: (
					request: ComputerVoiceSampleRequest,
				) => Promise<ComputerVoiceSampleResponse>;
				onVoiceLockNotice: (
					callback: (notice: ComputerVoiceLockNotice) => void,
				) => () => void;
				showHud: (bindingId: string) => Promise<{ visible: boolean }>;
				hideHud: (bindingId: string) => Promise<{ visible: boolean }>;
				displayHud: (payload: {
					bindingId: string;
					messageId: string;
					text: string;
				}) => Promise<{ displayed: boolean }>;
				restart: (reason?: string) => Promise<ComputerRestartResponse>;
				relayVoiceUtterance: (
					request: ComputerVoiceUtteranceRequest,
				) => Promise<ComputerVoiceUtteranceResponse>;
				onMenuAction: (
					callback: (action: ComputerMenuAction) => void,
				) => () => void;
			};
			/** Opens a native dialog to select a directory */
			selectDirectory: () => Promise<string | undefined>;
			/** Opens a native dialog to select a file and returns its path and content */
			selectFile: () => Promise<{ path: string; content: string } | undefined>;
			/** Gets the user's home directory path */
			getHomeDirectory: () => Promise<string>;
			/** Saves a file to the specified path */
			saveFile: (
				filePath: string,
				content: string,
				encoding?: BufferEncoding,
			) => Promise<void>;
			/** Checks if a file exists at the specified path */
			fileExists: (filePath: string) => Promise<boolean>;
			/** Checks that a path exists and is a directory, not a regular file */
			directoryExists: (dirPath: string) => Promise<boolean>;
		};
	}
}
