import { electronAPI } from "@electron-toolkit/preload";
import {
	type IpcRendererEvent,
	contextBridge,
	ipcRenderer,
	webUtils,
} from "electron";
import type { ProgressInfo, UpdateInfo } from "electron-updater";
import {
	TELEMETRY_CONSENT_CHANGED_CHANNEL,
	TELEMETRY_CONSENT_GET_CHANNEL,
	TELEMETRY_CONSENT_SET_CHANNEL,
	type TelemetryConsentState,
} from "../main/telemetry-consent";
import {
	readAppVersionArgument,
	readTelemetryArgument,
} from "../main/telemetry-launch";
import type {
	BackendUpdateCompletion,
	BackendUpdateErrorReport,
	BackendUpdateInfo,
	BackendUpdateStatus,
} from "../main/update-service";
import {
	APP_ATTENTION_QUEUED_ASKS_CHANNEL,
	APP_ATTENTION_QUEUED_ASKS_RESYNC_CHANNEL,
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
	type DaemonStatusSnapshot,
} from "../shared/backend-status";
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
import type {
	HumanTabAction,
	HumanTabActionOutcome,
} from "../shared/browser-tab-action";
import type {
	TabActionsMenuRequest,
	TabActionsMenuSelection,
} from "../shared/browser-tab-actions-menu";
import type {
	CombinedUpdateResult,
	CombinedUpdateTargets,
} from "../shared/combined-update";
import {
	COMPUTER_IPC_CHANNELS,
	type ComputerApproveAndGuideRequest,
	type ComputerApproveAndGuideResponse,
	type ComputerBlocklistMutationResult,
	type ComputerBlocklistSnapshot,
	type ComputerCompanionStatus,
	type ComputerMenuAction,
	type ComputerPermissionGuideRequest,
	type ComputerPermissionGuideResponse,
	type ComputerRestartResponse,
	type ComputerShortcutState,
	type ComputerVoiceLockNotice,
	type ComputerVoiceSampleRequest,
	type ComputerVoiceSampleResponse,
	type ComputerVoiceToggleRequest,
	type ComputerVoiceToggleResponse,
	type ComputerVoiceUtteranceRequest,
	type ComputerVoiceUtteranceResponse,
	type ValidateComputerShortcutResult,
	requiresDeviceControlGrant,
	usesDeviceControlPane,
} from "../shared/computer-use";
import {
	type DesktopMediaRequest,
	type DesktopRequest,
	type DesktopStreamEvent,
	EXTERNAL_OPEN_REFUSED_CHANNEL,
	type ExternalOpenOutcome,
	type ExternalOpenRefusedPayload,
	type FileActionOutcome,
	type QwenByokMessage,
	type QwenVoiceEvent,
	type QwenVoiceResult,
	type QwenVoiceStatus,
	type QwenVoiceTake,
} from "../shared/desktop-contract";
import type { DesktopFeedState } from "../shared/desktop-contract";
import type { DesktopFeedFrame } from "../shared/desktop-session-contract";
import { DESKTOP_STREAM_DETAIL } from "../shared/desktop-stream-notice";
import type { HeifPreviewSize } from "../shared/heif-preview";
import {
	LINK_PREVIEW_ARTIFACT_CHANNEL,
	LINK_PREVIEW_RESOLVE_CHANNEL,
	type LinkPreviewArtifactRequest,
	type LinkPreviewArtifactResult,
	type LinkPreviewResolveRequest,
	type LinkPreviewResolveResult,
} from "../shared/link-preview";
import {
	MINI_VIEW_DIALOG,
	MINI_VIEW_DISMISS,
	MINI_VIEW_PAINTED,
	MINI_VIEW_REGISTRATION,
	MINI_VIEW_REGISTRATION_GET,
	MINI_VIEW_RESIZE,
	MINI_VIEW_SUMMONED,
	type MiniViewDialogPayload,
	type MiniViewDismissReason,
	type MiniViewRegistrationState,
	type MiniViewSummonedPayload,
	isMiniViewDialogPayload,
	isMiniViewRegistrationState,
	isMiniViewSummonedPayload,
} from "../shared/mini-view";
import {
	NOTIFICATION_SOUND_PLAY_CHANNEL,
	NOTIFICATION_TEST_CHANNEL,
} from "../shared/notification-sound";
import { readLaunchTarget, readOpenSessionArgv } from "../shared/open-session";
import {
	SITE_FAVICONS_RESOLVE_CHANNEL,
	type SiteFaviconsResolveResult,
} from "../shared/site-favicon";
import { receiptEpochMs } from "../shared/snapshot-receipt";
import type {
	TeamBridgeNotificationSender,
	TeamBridgeNotifyAuthority,
	TeamBridgeNotifyOwner,
	TeamBridgeNotifyRequest,
	TeamBridgeOpenResult,
	TeamBridgeReadReceipt,
	TeamBridgeReadTarget,
} from "../shared/team-bridge-notify";
import {
	type WebauthnRequestPayload,
	type WebauthnSettledOutcome,
	isWebauthnSettledOutcome,
	parseWebauthnRequest,
} from "../shared/webauthn-request";
import {
	DEFAULT_WINDOW_CHROME_FACTS,
	WINDOW_CHROME_MENU_CHANNEL,
	WINDOW_CHROME_REPORT_CHANNEL,
	WINDOW_CHROME_STATE_CHANNEL,
	type WindowChromeColors,
	type WindowChromeFacts,
	type WindowChromeState,
	readWindowChromeArgument,
} from "../shared/window-chrome";
import {
	type GlassScheme,
	type GlassSettings,
	WINDOW_GLASS_GET_CHANNEL,
	WINDOW_GLASS_RENDERER_CHANNEL,
	WINDOW_GLASS_SCHEME_CHANNEL,
	WINDOW_GLASS_SET_CHANNEL,
	WINDOW_GLASS_STATE_CHANNEL,
	type WindowGlassFacts,
	type WindowGlassState,
	readWindowGlassArgument,
} from "../shared/window-glass";
import { installDevDriverBridge } from "./dev-driver";

type BufferedStreamFrame = {
	frame: DesktopStreamEvent;
	receivedAt: number;
	receivedEpochMs: number;
};

type StreamSubscription = {
	streamId: string | null;
	onEvent: (event: DesktopStreamEvent) => void;
	pending: BufferedStreamFrame[] | null;
	disposed: boolean;
	detached: boolean;
};

// Ref-counted single IPC multiplexer for `desktop-stream-event` and
// `desktop-stream-batch`. Avoids per-stream IPC listeners and per-frame
// `settled.then(...)` Promise allocations once a stream's `streamId` resolves,
// while buffering frames received before the initial `invoke` settles.
const resolvedStreamSubs = new Map<string, StreamSubscription>();
const pendingStreamSubs = new Set<StreamSubscription>();
let activeStreamSubCount = 0;

function deliverStreamFrame(
	sub: StreamSubscription,
	frame: DesktopStreamEvent,
	receivedAt: number,
	receivedEpochMs: number,
): void {
	if (sub.disposed) return;
	if (frame.receipt) {
		// Clone receipt per delivered subscription so unrelated listeners never
		// mutate a shared IPC object.
		const receipt = {
			...frame.receipt,
			preloadReceiptEpochMs: receivedEpochMs,
			preloadReadyMs: performance.now() - receivedAt,
		};
		sub.onEvent({ ...frame, receipt });
		return;
	}
	sub.onEvent(frame);
}

function dispatchStreamFrame(frame: DesktopStreamEvent): void {
	const receivedAt = frame.receipt ? performance.now() : 0;
	const receivedEpochMs = frame.receipt ? receiptEpochMs() : 0;
	const direct = resolvedStreamSubs.get(frame.streamId);
	if (direct) {
		deliverStreamFrame(direct, frame, receivedAt, receivedEpochMs);
		return;
	}
	if (pendingStreamSubs.size === 0) return;
	for (const sub of pendingStreamSubs) {
		if (sub.pending === null) sub.pending = [];
		sub.pending.push({ frame, receivedAt, receivedEpochMs });
	}
}

const onStreamEventIpc = (_event: unknown, frame: DesktopStreamEvent) => {
	dispatchStreamFrame(frame);
};

const onStreamBatchIpc = (_event: unknown, frames: DesktopStreamEvent[]) => {
	if (!Array.isArray(frames)) return;
	for (let i = 0; i < frames.length; i += 1) {
		dispatchStreamFrame(frames[i]);
	}
};

function attachStreamMultiplexer(): void {
	if (activeStreamSubCount === 0) {
		ipcRenderer.on("desktop-stream-event", onStreamEventIpc);
		ipcRenderer.on("desktop-stream-batch", onStreamBatchIpc);
	}
	activeStreamSubCount += 1;
}

function detachStreamMultiplexer(sub: StreamSubscription): void {
	if (sub.detached) return;
	sub.detached = true;
	activeStreamSubCount = Math.max(0, activeStreamSubCount - 1);
	if (activeStreamSubCount === 0) {
		ipcRenderer.removeListener("desktop-stream-event", onStreamEventIpc);
		ipcRenderer.removeListener("desktop-stream-batch", onStreamBatchIpc);
	}
}

// Custom APIs for renderer
const api = {
	desktop: {
		request: (request: DesktopRequest, abortId?: string) =>
			abortId
				? ipcRenderer.invoke("desktop-request", request, abortId)
				: ipcRenderer.invoke("desktop-request", request),
		abortRequest: (abortId: string) => {
			if (typeof abortId === "string" && abortId.length > 0) {
				ipcRenderer.send("desktop-request-abort", abortId);
			}
		},
		openAuthorization: (operationId: string, reopen = false) =>
			ipcRenderer.invoke("desktop-open-authorization", operationId, reopen),
		media: (request: DesktopMediaRequest, bytes: Uint8Array | null) =>
			ipcRenderer.invoke("desktop-media", request, bytes),
		/**
		 * Arm one supplement-frame mount (turn-supplements memo §4.1): the EXACT
		 * `data:` URL the renderer is about to set as `src`, sent immediately
		 * before the frame mounts. Main's navigation guard consumes the permit for
		 * that one child-frame navigation and denies every later one; the answer's
		 * `ok` is false for a URL main refuses to hold (not a `data:text/html`
		 * mount). Electron only - browser development and Storybook have no
		 * channel, and the mount path must not require one (`armSupplementFrame` is
		 * optional on `DesktopAPI`).
		 */
		armSupplementFrame: (url: string): Promise<{ ok: boolean }> =>
			ipcRenderer.invoke("desktop-supplement-frame-arm", url),
		watchHeartbeat: (args: {
			sessionId: string;
			subscriptionId: string;
			visible: boolean;
			focused: boolean;
		}) => ipcRenderer.invoke("desktop-watch-heartbeat", args),
		/**
		 * Tell main this pane has STOPPED displaying `sessionId` (review round 2,
		 * R2-4).
		 *
		 * Fired from the watch lease's cleanup, so navigating away from a
		 * conversation withdraws the machine-wide claim that it is on screen. Without
		 * it the last heartbeat stood until the window closed, and the backend —
		 * which treats fresh presence as authoritative — suppressed that
		 * conversation's banner while no pane displayed it.
		 *
		 * Fire-and-forget: the teardown of an effect cannot await, and a withdrawal
		 * that is lost costs the same as the absence of this call, which is the
		 * behaviour it is replacing.
		 */
		releaseWatchHeartbeat: (args: { sessionId: string }) =>
			ipcRenderer.invoke("desktop-watch-release", args),
		closeWindow: () => ipcRenderer.invoke("desktop-close-window"),
		/**
		 * Team Bridge banners: the renderer composes the two display strings from
		 * conversation metadata; main validates, dedupes and delivers them. A click
		 * wakes `onOpen`, which carries no payload: the target stays parked in main
		 * until the renderer pulls it via `pendingOpen`, so a click that lands while
		 * the renderer is loading is delivered on the next pull rather than dropped.
		 */
		teamBridge: {
			setAuthority: (authority: TeamBridgeNotifyAuthority): Promise<void> =>
				ipcRenderer.invoke("team-bridge:authority", authority),
			readTargets: (
				owner: TeamBridgeNotifyOwner,
			): Promise<TeamBridgeReadTarget[]> =>
				ipcRenderer.invoke("team-bridge:read-targets", owner),
			dismissRead: (receipt: TeamBridgeReadReceipt): Promise<void> =>
				ipcRenderer.invoke("team-bridge:dismiss-read", receipt),
			notify: (input: TeamBridgeNotifyRequest): Promise<{ shown: boolean }> =>
				ipcRenderer.invoke("team-bridge:notify", input),
			/** Main derives the current viewer/epoch; the renderer supplies only the
			 * already-fetched tenant roster for cache eviction and warming. */
			syncDirectory: (input: {
				tenantId: string;
				members: TeamBridgeNotificationSender[];
			}): Promise<void> => ipcRenderer.invoke("team-bridge:directory", input),
			onOpen: (callback: () => void) => {
				const handler = () => callback();
				ipcRenderer.on("team-bridge:open", handler);
				return () => {
					ipcRenderer.removeListener("team-bridge:open", handler);
				};
			},
			pendingOpen: (): Promise<TeamBridgeOpenResult | null> =>
				ipcRenderer.invoke("team-bridge:pending-open"),
		},
		/**
		 * Link previews, as a PROXY and nothing else.
		 *
		 * Core resolves a message's links (it fetches, guards addresses, sniffs the
		 * images and stores them under scope-derived ids); this app asks it for one
		 * card, then asks it for an artifact's BYTES, which main keeps on disk so a
		 * re-render does not re-download them. The renderer never learns a third-party
		 * origin it could fetch from, and neither does main: the only identifier that
		 * crosses this bridge is core's artifact id.
		 *
		 * `expectedAccountId` is on BOTH calls because core gates the preview routes on
		 * the account the caller claims (a receipt it compares against the identity the
		 * install holds) exactly as it does for `teamBridge.*`. Main holds no identity
		 * of its own to substitute, so the renderer passes the one it already sends on
		 * every Team Bridge request.
		 */
		linkPreview: {
			resolve: (
				request: LinkPreviewResolveRequest,
			): Promise<LinkPreviewResolveResult> =>
				ipcRenderer.invoke(LINK_PREVIEW_RESOLVE_CHANNEL, request),
			artifact: (
				request: LinkPreviewArtifactRequest,
			): Promise<LinkPreviewArtifactResult> =>
				ipcRenderer.invoke(LINK_PREVIEW_ARTIFACT_CHANNEL, request),
		},
		siteFavicons: {
			resolve: (request: {
				urls: string[];
			}): Promise<SiteFaviconsResolveResult> =>
				ipcRenderer.invoke(SITE_FAVICONS_RESOLVE_CHANNEL, request),
		},
		/**
		 * The conversation main launched this window to show, read from THIS
		 * process's argv (`webPreferences.additionalArguments`, set only when the
		 * window was created for a click).
		 *
		 * A synchronous value rather than an event, and that is the whole point
		 * (B3): the renderer rehydrates its persisted active conversation and paints
		 * it in the first frame, so an id that arrives after the load shows the user
		 * the wrong conversation and then swaps it. `null` on an ordinary launch.
		 */
		initialSession: readOpenSessionArgv(process.argv),
		/**
		 * Whether main created this window to open the CATALOGUE, read from the same
		 * argv as `initialSession` and for the same reason (review round 2, R2-1).
		 *
		 * A second field rather than an overloaded `initialSession`, because the two
		 * intents are no longer the same value: `initialSession: null` on an ordinary
		 * launch means "restore what you had open", and that is exactly the wrong
		 * answer for a click on a burst digest. Resolved through
		 * `readLaunchTarget`, so the precedence lives in one place.
		 */
		initialCatalogue: readLaunchTarget(process.argv).kind === "catalogue",
		feed: {
			subscribe: (onFrame: (frame: DesktopFeedFrame) => void) => {
				const handler = (_event: unknown, frame: DesktopFeedFrame) =>
					onFrame(frame);
				ipcRenderer.on("desktop-feed-frame", handler);
				return () => {
					ipcRenderer.removeListener("desktop-feed-frame", handler);
				};
			},
			watchState: (
				onState: (state: DesktopFeedState) => void,
				includeWorkspaceEpoch?: boolean,
			) => {
				const handler = (_event: unknown, state: DesktopFeedState) =>
					onState(state);
				ipcRenderer.on("desktop-feed-state", handler);
				// Ask for the CURRENT state as well as every transition: a subscriber
				// that mounts after a reconnect would otherwise render "disconnected"
				// until the next transition, which may never come on a healthy feed.
				ipcRenderer.send("desktop-feed-watch", includeWorkspaceEpoch === true);
				return () => {
					ipcRenderer.removeListener("desktop-feed-state", handler);
				};
			},
		},
		/*
		 * THE QWEN VOICE RIG (`src/main/voice/qwen-voice.ts`). Every value crosses as
		 * data; main validates it, and `speak` is honoured only for a text main
		 * relayed itself (`QwenVoiceBridge` in the contract).
		 */
		qwenVoice: {
			getEnabled: (): Promise<boolean> =>
				ipcRenderer.invoke("voice.qwen.enabled.get"),
			setEnabled: (on: boolean): Promise<boolean> =>
				ipcRenderer.invoke("voice.qwen.enabled.set", on === true),
			onEnabled: (listener: (enabled: boolean) => void) => {
				const handler = (_event: unknown, enabled: boolean) =>
					listener(enabled === true);
				ipcRenderer.on("voice.qwen.enabled", handler);
				return () => {
					ipcRenderer.removeListener("voice.qwen.enabled", handler);
				};
			},
			onTake: (listener: (take: QwenVoiceTake) => void) => {
				const handler = (_event: unknown, take: QwenVoiceTake) =>
					listener(take);
				ipcRenderer.on("voice.qwen.take", handler);
				return () => {
					ipcRenderer.removeListener("voice.qwen.take", handler);
				};
			},
			result: (result: QwenVoiceResult): Promise<boolean> =>
				ipcRenderer.invoke("voice.qwen.result", result),
			speak: (input: {
				text: string;
				kind: "reply" | "gate";
			}): Promise<{ spoken: boolean; reason?: string }> =>
				ipcRenderer.invoke("voice.qwen.speak", input),
			start: (): Promise<QwenVoiceStatus> =>
				ipcRenderer.invoke("voice.qwen.start"),
			getStatus: (): Promise<QwenVoiceStatus> =>
				ipcRenderer.invoke("voice.qwen.status.get"),
			openMicrophoneSettings: (): Promise<void> =>
				ipcRenderer.invoke("voice.qwen.open-mic-settings"),
			/*
			 * THE STRIP'S TWO CONTROLS. Both answer the new status, which is what
			 * the strip paints; mute is coerced here as well as in main because this
			 * object is the boundary a renderer value crosses.
			 */
			pause: (): Promise<QwenVoiceStatus> =>
				ipcRenderer.invoke("voice.qwen.pause"),
			resume: (): Promise<QwenVoiceStatus> =>
				ipcRenderer.invoke("voice.qwen.resume"),
			setMuted: (muted: boolean): Promise<QwenVoiceStatus> =>
				ipcRenderer.invoke("voice.qwen.mute", muted === true),
			setVolume: (percent: number): Promise<void> =>
				ipcRenderer.invoke("voice.qwen.volume", percent),
			setKeepReading: (on: boolean): Promise<void> =>
				ipcRenderer.invoke("voice.qwen.keep-reading", on === true),
			cancelPlayback: (): Promise<void> =>
				ipcRenderer.invoke("voice.qwen.cancel-playback"),
			onStatus: (listener: (status: QwenVoiceStatus) => void) => {
				const handler = (_event: unknown, status: QwenVoiceStatus) =>
					listener(status);
				ipcRenderer.on("voice.qwen.status", handler);
				return () => {
					ipcRenderer.removeListener("voice.qwen.status", handler);
				};
			},
			onEvent: (listener: (event: QwenVoiceEvent) => void) => {
				const handler = (_event: unknown, event: QwenVoiceEvent) =>
					listener(event);
				ipcRenderer.on("voice.qwen.event", handler);
				return () => {
					ipcRenderer.removeListener("voice.qwen.event", handler);
				};
			},
			onByok: (listener: (message: QwenByokMessage) => void) => {
				const handler = (_event: unknown, message: QwenByokMessage) =>
					listener(message);
				ipcRenderer.on("voice.qwen.byok", handler);
				return () => {
					ipcRenderer.removeListener("voice.qwen.byok", handler);
				};
			},
		},
		onOpenConversation: (
			callback: (sessionId: string | null, surface?: string) => void,
		) => {
			/*
			 * `null` is a TARGET, not a malformed payload: a burst digest's click
			 * names several conversations and opens the catalogue, which the store
			 * models as "no active session". Dropping it here would turn that click
			 * back into the silent no-op this path exists to remove, so the filter
			 * admits an explicit null and refuses only a value that is neither.
			 *
			 * `surface` is the console's half of the same click (design 12.3): one
			 * additive optional field on this payload, so an older renderer opens the
			 * conversation exactly as before and a newer one also claims the right slot
			 * for the console pane and selects that surface. It is passed through only
			 * when it is a string - absent and malformed are the same thing here, and the
			 * caller's second argument is optional for exactly that reason.
			 */
			const handler = (
				_event: unknown,
				payload: { sessionId?: unknown; surface?: unknown },
			) => {
				const surface =
					typeof payload?.surface === "string" ? payload.surface : undefined;
				if (typeof payload?.sessionId === "string")
					callback(payload.sessionId, surface);
				else if (payload?.sessionId === null) callback(null, surface);
			};
			ipcRenderer.on("desktop-open-conversation", handler);
			return () => {
				ipcRenderer.removeListener("desktop-open-conversation", handler);
			};
		},
		stream: {
			subscribe: (
				args: {
					sessionId: string;
					epoch?: string;
					afterSeq?: number;
					deltaResume?: boolean;
					openFrame?: boolean;
					inlineUi?: boolean;
					inlineUiProviderLogin?: boolean;
					journalOrder?: boolean;
					orderIds?: string[];
					peerJournalSource?: boolean;
					condensed?: boolean;
					displayMode?: "by-turn" | "by-response";
					hideCrossSession?: boolean;
					sideConversation?: boolean;
				},
				// The contract's own type rather than a fourth transcription of the
				// frame: a local copy is where a new field (here `status`, which
				// carries a 404) gets dropped silently between main and the renderer.
				onEvent: (event: DesktopStreamEvent) => void,
			): { streamId: Promise<string>; dispose: () => void } => {
				/*
				 * `settled` is the ONLY handle anything here waits on, and the reason
				 * is that a bare rejection is invisible: `streamId` is returned to
				 * the renderer but nothing awaits it before `dispose`, and the frame
				 * handler below is the only thing that would ever have read the
				 * error. A refused subscription therefore left the consumer at
				 * "connecting" forever - no `open` frame, no error, no retry - which
				 * is what turned a refused stream into an apparently empty
				 * conversation.
				 *
				 * So the rejection is converted into the contract's own error frame,
				 * on the same callback the consumer already handles, and `null` is
				 * the "no stream to scope frames to" sentinel for the two paths
				 * below. Main emits its own refusal frames for the cases it can name
				 * (see `DesktopStreamRelay.subscribe`); this is the backstop for
				 * everything else an invoke can reject with, and its copy is generic
				 * for the same reason the relay's is fixed - an arbitrary exception
				 * string can carry a URL.
				 */
				const sub: StreamSubscription = {
					streamId: null,
					onEvent,
					pending: null,
					disposed: false,
					detached: false,
				};
				pendingStreamSubs.add(sub);
				attachStreamMultiplexer();
				const settled = ipcRenderer
					.invoke("desktop-stream-subscribe", args)
					.then(
						(handle: { streamId: string }) => {
							const streamId = handle.streamId;
							pendingStreamSubs.delete(sub);
							const buffered = sub.pending;
							sub.pending = null;
							if (sub.disposed) {
								void ipcRenderer.invoke("desktop-stream-unsubscribe", streamId);
								return streamId;
							}
							sub.streamId = streamId;
							resolvedStreamSubs.set(streamId, sub);
							if (buffered) {
								for (let i = 0; i < buffered.length; i += 1) {
									if (sub.disposed) break;
									const entry = buffered[i];
									if (entry.frame.streamId === streamId) {
										deliverStreamFrame(
											sub,
											entry.frame,
											entry.receivedAt,
											entry.receivedEpochMs,
										);
									}
								}
							}
							return streamId;
						},
						() => {
							// Two-arg `.then(onFulfilled, onRejected)` isolates IPC subscribe
							// rejections from synchronous throws inside `onEvent` during
							// buffered frame replay so the multiplexer refcount stays intact.
							pendingStreamSubs.delete(sub);
							sub.pending = null;
							detachStreamMultiplexer(sub);
							if (!sub.disposed) {
								onEvent({
									streamId: "",
									kind: "error",
									detail: DESKTOP_STREAM_DETAIL.openFailed,
								});
							}
							return null;
						},
					);
				return {
					streamId: settled.then((streamId) => streamId ?? ""),
					dispose: () => {
						if (sub.disposed) return;
						sub.disposed = true;
						pendingStreamSubs.delete(sub);
						sub.pending = null;
						if (sub.streamId !== null) {
							resolvedStreamSubs.delete(sub.streamId);
							void ipcRenderer.invoke(
								"desktop-stream-unsubscribe",
								sub.streamId,
							);
						}
						detachStreamMultiplexer(sub);
					},
				};
			},
		},
	},
	/**
	 * Whether THIS launch may report to PostHog, read synchronously from this
	 * process's own argv.
	 *
	 * The window's `additionalArguments`, composed by `rendererArgumentFlags` in
	 * `src/main/index.ts` from the launch fact in `src/main/telemetry-launch.ts`.
	 * It travels this way because the renderer's own configuration is inlined at
	 * BUILD time (its `VITE_*` values), so a variable set at launch cannot reach
	 * it — which is exactly why a rig that merely omitted the key still shipped
	 * one, the defect this closes.
	 *
	 * FAIL-CLOSED: `readTelemetryArgument` answers `null` for an absent or
	 * unintelligible entry and `?? false` is what gets exposed, so a host that is
	 * not a window main created (Storybook, a bare renderer, a future window path
	 * that forgot the entry) reports nothing rather than reporting by default.
	 * The renderer's reader is `resolveTelemetryEnabled` in
	 * `shared/config/telemetry.ts`, which holds the same rule.
	 */
	telemetryEnabled: readTelemetryArgument(process.argv)?.enabled ?? false,
	/*
	 * THE USER'S OPT-IN (2026-11-24, `src/main/telemetry-consent.ts`). Main owns
	 * the persisted choice; `telemetryEnabled` above is only the answer at window
	 * creation. `set` persists and main broadcasts the new state to every window,
	 * which is how analytics start or stop LIVE without a restart. Only the main
	 * window's trusted frame is admitted by main; elsewhere the calls reject.
	 */
	telemetryConsent: {
		get: (): Promise<TelemetryConsentState> =>
			ipcRenderer.invoke(TELEMETRY_CONSENT_GET_CHANNEL),
		set: (optedIn: boolean): Promise<TelemetryConsentState> =>
			ipcRenderer.invoke(TELEMETRY_CONSENT_SET_CHANNEL, optedIn === true),
		onChange: (listener: (state: TelemetryConsentState) => void) => {
			const handler = (_event: unknown, state: TelemetryConsentState) =>
				listener(state);
			ipcRenderer.on(TELEMETRY_CONSENT_CHANGED_CHANNEL, handler);
			return () => {
				ipcRenderer.removeListener(TELEMETRY_CONSENT_CHANGED_CHANNEL, handler);
			};
		},
	},
	/*
	 * The installed app's version (`app.getVersion()` in main), read from the
	 * same argv and for the same reason: the renderer registers it as PostHog's
	 * `app_version` super property inside `init`, before its first event, and
	 * only a synchronous source can be there in time (`APP_VERSION_ARG` in
	 * `src/main/telemetry-launch.ts`). `null` when absent or malformed, and the
	 * renderer then registers nothing.
	 */
	appVersion: readAppVersionArgument(process.argv),
	/*
	 * WHICH CONVERSATIONS HOLD AN OPEN QUEUED ASK (`shared/app-attention-queued-asks.ts`).
	 *
	 * The window is the only reader of the queued-ask index, and the feed frame for a
	 * conversation carries no ask count, so the dock/tray projection can only know
	 * this if the window says it. `report` is a claim, sent on change; `onResync` is
	 * main asking for it again after a reset it could not let the window see.
	 */
	appAttention: {
		reportQueuedAskSessions: (ids: readonly string[]): void => {
			ipcRenderer.send(APP_ATTENTION_QUEUED_ASKS_CHANNEL, [...ids]);
		},
		onQueuedAskSessionsResync: (callback: () => void): (() => void) => {
			const handler = () => callback();
			ipcRenderer.on(APP_ATTENTION_QUEUED_ASKS_RESYNC_CHANNEL, handler);
			return () => {
				ipcRenderer.removeListener(
					APP_ATTENTION_QUEUED_ASKS_RESYNC_CHANNEL,
					handler,
				);
			};
		},
	},
	/**
	 * The window chrome: the synchronous facts the shell lays out from, the report
	 * the renderer sends back on every theme change, and the state main pushes.
	 *
	 * `facts` is read from THIS process's argv, which main composed in
	 * `rendererArgumentFlags`. It is synchronous because the shell cannot wait for
	 * it: `data-chrome-platform` decides whether every column's first row starts 32px
	 * lower (the macOS lane) or at y 0, and a value that arrives after the first paint
	 * is a visible jump on every launch.
	 *
	 * The default is `native`, the mode that paints the layout the app shipped before
	 * this work. A window main did not create (Storybook, a bare renderer, a future
	 * second window path that forgot the entry) gets no lane and no insets, which is
	 * wrong only in that it is not seamless - the alternative is a 32px band of dead
	 * space under a native title bar.
	 */
	windowChrome: {
		facts: (): WindowChromeFacts =>
			readWindowChromeArgument(process.argv) ?? DEFAULT_WINDOW_CHROME_FACTS,
		report: (report: {
			themeId?: string;
			colors?: Partial<WindowChromeColors>;
			accent?: string;
			cornerGround?: string;
		}): Promise<boolean> =>
			ipcRenderer.invoke(WINDOW_CHROME_REPORT_CHANNEL, report),
		popupAppMenu: (): Promise<boolean> =>
			ipcRenderer.invoke(WINDOW_CHROME_MENU_CHANNEL),
		onState: (callback: (state: WindowChromeState) => void): (() => void) => {
			const handler = (_event: IpcRendererEvent, state: WindowChromeState) =>
				callback(state);
			ipcRenderer.on(WINDOW_CHROME_STATE_CHANNEL, handler);
			return () => {
				ipcRenderer.removeListener(WINDOW_CHROME_STATE_CHANNEL, handler);
			};
		},
	},
	/**
	 * The window glass (optional translucency, off by default; opt-in where the
	 * capability gate passes). `facts` is read from
	 * THIS process's argv, which main composed from the persisted file, so the very
	 * first paint already knows whether the ground is transparent and at which
	 * alphas - see `src/shared/window-glass.ts`. `null` is "off": the shipped look.
	 * The rest is the Settings row's channel; every one is answered only for the
	 * window that owns the glass.
	 */
	windowGlass: {
		facts: (): WindowGlassFacts => readWindowGlassArgument(process.argv),
		get: (): Promise<WindowGlassState | null> =>
			ipcRenderer.invoke(WINDOW_GLASS_GET_CHANNEL),
		set: (patch: Partial<GlassSettings>): Promise<WindowGlassState | null> =>
			ipcRenderer.invoke(WINDOW_GLASS_SET_CHANNEL, patch),
		reportScheme: (scheme: GlassScheme): Promise<boolean> =>
			ipcRenderer.invoke(WINDOW_GLASS_SCHEME_CHANNEL, scheme),
		/**
		 * The renderer's one capability fact: whether `backdrop-filter` exists here.
		 * Main starts the gate undecided and re-evaluates on this answer, so a
		 * renderer that cannot blur never keeps a translucent window.
		 */
		reportRenderer: (report: {
			backdropFilter: boolean;
		}): Promise<WindowGlassState | null> =>
			ipcRenderer.invoke(WINDOW_GLASS_RENDERER_CHANNEL, report),
		onState: (callback: (state: WindowGlassState) => void): (() => void) => {
			const handler = (_event: IpcRendererEvent, state: WindowGlassState) =>
				callback(state);
			ipcRenderer.on(WINDOW_GLASS_STATE_CHANNEL, handler);
			return () => {
				ipcRenderer.removeListener(WINDOW_GLASS_STATE_CHANNEL, handler);
			};
		},
	},
	// Add methods to open files and URLs
	openFile: (filePath: string): Promise<FileActionOutcome> =>
		ipcRenderer.invoke("open-file", filePath),
	readFile: (filePath: string, encoding?: BufferEncoding) =>
		ipcRenderer.invoke("read-file", filePath, encoding),
	/**
	 * The filesystem path behind a `File` the OS handed the renderer.
	 *
	 * WHY THIS LIVES IN THE PRELOAD. Electron 44 removed the `File.path`
	 * augmentation that used to carry it, and its replacement,
	 * `webUtils.getPathForFile`, has to be called from a context that can import
	 * `electron` - which context isolation deliberately keeps out of the renderer.
	 * The `File` travels across the bridge as an argument, which is the shape
	 * Electron's own documentation for this API shows (`webUtils` -> "If you want
	 * to call this API from a renderer process with context isolation enabled,
	 * place the API call in your preload script and expose it using the
	 * contextBridge API").
	 *
	 * WHY THE RENDERER ASKS AT ALL: the composer's attach button already stores a
	 * real path for everything it adds, and the send reads that path's bytes in main
	 * (`encodeAttachments` -> `api.readFile`). A dropped file expressed as a
	 * data URL instead would be a second kind of attachment - one whose base64 copy
	 * is written into the persisted draft store, which is where a large image turns
	 * into a localStorage quota problem the path form simply does not have.
	 *
	 * NEVER THROWS, and that is the interface rather than defensiveness: the
	 * underlying call throws for an argument that is not a `File` and answers `""`
	 * for one that was constructed in JS rather than backed by a file on disk (a
	 * file dragged out of another page). Both are "this file has no path" for a
	 * caller, so both come back as an empty string and the drop handler falls back
	 * to reading the bytes.
	 */
	getPathForFile: (file: File): string => {
		try {
			return webUtils.getPathForFile(file);
		} catch {
			return "";
		}
	},
	/**
	 * The clipboard's plain text, read SYNCHRONOUSLY - for a composer's `paste`
	 * handler only (issue #1573, `pasteInsertsOnlyFileNames`).
	 *
	 * WHY SYNC, AND WHY NOT `clipboard` HERE. A macOS paste that carries a file
	 * gives the event `types: ["Files"]` and no `text/plain`, while Chromium's
	 * default insert still types the pasteboard's plain string (the file name).
	 * Cancelling that insert has to be decided before the handler returns, and
	 * `navigator.clipboard.readText()` is async. Electron 45's `clipboard`
	 * module is promise-only too, so main reads it and answers a `sendSync`.
	 * Never throws; `""` means "nothing to read" and keeps the default insert.
	 */
	readPasteTextSync: (): string => {
		try {
			const text = ipcRenderer.sendSync("clipboard:paste-plain-text");
			return typeof text === "string" ? text : "";
		} catch {
			return "";
		}
	},
	/**
	 * Bytes for the in-app viewers. No encoding: a PDF is not text, and base64
	 * would inflate it by a third on both sides of the boundary.
	 */
	readFileBytes: (filePath: string, maxBytes?: number) =>
		ipcRenderer.invoke("read-file-bytes", filePath, maxBytes),
	// Display bytes only; open, upload and save continue using the raw path.
	readHeifPreview: (
		filePath: string,
		size: HeifPreviewSize,
		maxBytes?: number,
	) => ipcRenderer.invoke("read-file-bytes", filePath, maxBytes, size),
	// No script or path input: main inspects only this window's existing PDF guest.
	pdfViewerStatus: (blobUrl: string) =>
		ipcRenderer.invoke("pdf-viewer-status", blobUrl),
	/**
	 * Upload one composer attachment to the daemon's attachment store.
	 *
	 * The bytes never enter this context: main reads the file, posts the
	 * multipart body, and answers the stored record (attachment contract v1
	 * §1.1). The composer replaces a non-image chip with this record's digest on
	 * the wire, and refuses the send when the answer is a failure.
	 */
	uploadAttachment: (
		source: AttachmentUploadSource,
	): Promise<AttachmentUploadResult> =>
		ipcRenderer.invoke("upload-attachment", source),
	/**
	 * Resolve-and-stat a batch of paths. The answer carries the resolved path,
	 * which is the Files panel's identity for a file.
	 */
	probeFiles: (paths: string[], cwd?: string, options?: { fresh?: boolean }) =>
		ipcRenderer.invoke("probe-files", paths, cwd, options),
	/**
	 * One directory's listable entries, for a picker that offers rows from the
	 * filesystem. One level per call; deepening is the caller asking again for the
	 * directory the user typed a `/` into.
	 */
	listDirectory: (dir: string, cwd?: string) =>
		ipcRenderer.invoke("list-directory", dir, cwd),

	/**
	 * Hand a URL to the OS, through the main process's vetted door. The outcome
	 * is the door's verdict (round-2 R-4): the toolbar's Open shows a refusal
	 * rather than resolving quietly.
	 */
	openExternal: (url: string): Promise<ExternalOpenOutcome> =>
		ipcRenderer.invoke("open-external", url),
	/**
	 * A refused external open, pushed to the window whose content asked. The
	 * `openExternal` call answers its caller directly; this is the half a
	 * markdown anchor's click has (round-2 R-4): it left through the main
	 * process's `window.open` door, so main is where the refusal is known and
	 * the renderer is where it must be shown.
	 */
	onExternalOpenRefused: (
		callback: (payload: ExternalOpenRefusedPayload) => void,
	): (() => void) => {
		const handler = (
			_event: IpcRendererEvent,
			payload: ExternalOpenRefusedPayload,
		) => {
			if (payload && typeof payload.reason === "string") callback(payload);
		};
		ipcRenderer.on(EXTERNAL_OPEN_REFUSED_CHANNEL, handler);
		return () => {
			ipcRenderer.removeListener(EXTERNAL_OPEN_REFUSED_CHANNEL, handler);
		};
	},
	/**
	 * A notification sound main could not hand to the OS (Windows/Linux, or a
	 * macOS staging failure): gain-baked WAV bytes for the renderer's own
	 * player. Anything but bytes is dropped here, so the player never builds a
	 * source out of whatever else might arrive on the channel.
	 */
	onNotificationSound: (
		callback: (bytes: Uint8Array) => void,
	): (() => void) => {
		const handler = (_event: IpcRendererEvent, bytes: unknown) => {
			if (bytes instanceof Uint8Array && bytes.byteLength > 0) callback(bytes);
		};
		ipcRenderer.on(NOTIFICATION_SOUND_PLAY_CHANNEL, handler);
		return () => {
			ipcRenderer.removeListener(NOTIFICATION_SOUND_PLAY_CHANNEL, handler);
		};
	},
	/**
	 * Raise one real banner with the configured notification sound (Settings'
	 * "Send test notification"; `main/notification-test.ts`).
	 */
	sendTestNotification: (): Promise<
		{ shown: true } | { shown: false; reason: "unsupported" | "suppressed" }
	> => ipcRenderer.invoke(NOTIFICATION_TEST_CHANNEL),
	showItemInFolder: (filePath: string): Promise<FileActionOutcome> =>
		ipcRenderer.invoke("show-item-in-folder", filePath),

	// System information
	systemInfo: {
		getAppVersion: () => ipcRenderer.invoke("get-app-version"),
		getPlatformInfo: () => ipcRenderer.invoke("get-platform-info"),
	},

	/**
	 * The server-status signal, answered by the MAIN process.
	 *
	 * The renderer used to read `/health` from its own document; from the
	 * packaged app that is a `file://` origin, so a CORS decision (and, on a
	 * claimed daemon, the origin allowlist) decided whether a live server looked
	 * online. Main sends no Origin and holds the bearer, so it answers the
	 * question the renderer actually has - and it is the only process that knows
	 * whether the daemon it attached to is still the daemon it attached to.
	 *
	 * `getStatus` is the pull, `onStatusChange` the push; both carry the same
	 * snapshot, so a window that opens between transitions is never stale.
	 *
	 * `reconnect` is the third verb, and it is the difference between a control
	 * that retries and one that only re-reads: main owns the re-discovery timer,
	 * so only main can be asked to try NOW.
	 */
	backend: {
		getStatus: (): Promise<DaemonStatusSnapshot> =>
			ipcRenderer.invoke(BACKEND_STATUS_CHANNEL),
		reconnect: (): Promise<DaemonStatusSnapshot> =>
			ipcRenderer.invoke(BACKEND_RECONNECT_CHANNEL),
		/*
		 * The start-up panel's Restart: stop this app's own server and start it
		 * again. Distinct from `reconnect`, which only re-discovers - a server
		 * that failed to start is not one waiting to be found.
		 */
		restart: (): Promise<DaemonStatusSnapshot> =>
			ipcRenderer.invoke(BACKEND_RESTART_CHANNEL),
		onStatusChange: (callback: (snapshot: DaemonStatusSnapshot) => void) => {
			const handler = (_event: unknown, snapshot: DaemonStatusSnapshot) =>
				callback(snapshot);
			ipcRenderer.on(BACKEND_STATUS_EVENT, handler);
			return () => {
				ipcRenderer.removeListener(BACKEND_STATUS_EVENT, handler);
			};
		},
	},

	// Add methods for auto-updater
	// Local desktop preferences aren't install operations and are optional in
	// web-only/settings fixtures, even when those fixtures emulate the updater.
	preferences: {
		overnightUpdates: (value?: boolean) =>
			ipcRenderer.invoke("overnight-update-preference", value),
	},
	updater: {
		/**
		 * Check for a UI update.
		 *
		 * `manual` marks a check the user asked for, which the main process lets
		 * re-offer a release whose artifact failed verification - the refusal
		 * panels tell the user to make space or re-download and then check again.
		 */
		checkForUpdates: (options?: { manual?: boolean }) =>
			ipcRenderer.invoke("check-for-updates", options),
		checkForBackendUpdates: () =>
			ipcRenderer.invoke("check-for-backend-updates"),
		/**
		 * Check the app channel and the server channel, and resolve what the whole
		 * check found out.
		 *
		 * The affirmation is read from the RESULT rather than from the updater's
		 * `*-not-available` events, because a sentence about the user's whole
		 * installation cannot be assembled from one channel's event: offering a
		 * server update and affirming "you are up to date" in the same turn is the
		 * defect this return value removes.
		 *
		 * `silent` suppresses this check's own per-channel `*-not-available`
		 * events; it is the caller's own flag rather than something the main
		 * process infers, so a caller that passes `manual` for the re-offer rule
		 * says nothing about notifications by omission.
		 */
		checkForAllUpdates: (options?: { manual?: boolean; silent?: boolean }) =>
			ipcRenderer.invoke("check-for-all-updates", options),
		/** The last install that did not complete, for Settings -> App updates. */
		getLastInstallAttempt: () => ipcRenderer.invoke("get-last-install-attempt"),
		updateBackend: (targetVersion?: string) =>
			ipcRenderer.invoke("update-backend", targetVersion),
		downloadUpdate: () => ipcRenderer.invoke("download-update"),
		quitAndInstall: () => ipcRenderer.invoke("quit-and-install"),
		installCombinedUpdate: (
			targets: CombinedUpdateTargets,
		): Promise<CombinedUpdateResult> =>
			ipcRenderer.invoke("install-combined-update", targets),
		/**
		 * Quit so an install that is already running can finish.
		 *
		 * Separate from `quitAndInstall`, which runs the pre-flight and starts a new
		 * install: this one only gets the app out of the way of the install already
		 * in flight, because Squirrel cancels that install while an instance of the
		 * app is running.
		 */
		quitForUpdateInstall: () => ipcRenderer.invoke("quit-for-update-install"),
		/**
		 * Move a copy running from the installer disk image into Applications and
		 * relaunch from there (the `running-from-disk-image` refusal's action).
		 * Resolves `{ ok: true }` just before the app relaunches, else the reason
		 * and a localized sentence for the panel.
		 */
		moveToApplications: () => ipcRenderer.invoke("move-to-applications"),
		onUpdateAvailable: (callback: (info: UpdateInfo) => void) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-available", handler);
			return () => {
				ipcRenderer.removeListener("update-available", handler);
			};
		},
		onUpdateNotAvailable: (callback: (info: UpdateInfo) => void) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-not-available", handler);
			return () => {
				ipcRenderer.removeListener("update-not-available", handler);
			};
		},
		onUpdateDevMode: (callback: (message: string) => void) => {
			const handler = (_event, message) => callback(message);
			ipcRenderer.on("update-dev-mode", handler);
			return () => {
				ipcRenderer.removeListener("update-dev-mode", handler);
			};
		},
		onUpdateNpxAvailable: (callback: (info: BackendUpdateInfo) => void) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-npx-available", handler);
			return () => {
				ipcRenderer.removeListener("update-npx-available", handler);
			};
		},
		onBackendUpdateAvailable: (callback: (info: BackendUpdateInfo) => void) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("backend-update-available", handler);
			return () => {
				ipcRenderer.removeListener("backend-update-available", handler);
			};
		},
		onBackendUpdateDevMode: (callback: (message: string) => void) => {
			const handler = (_event, message) => callback(message);
			ipcRenderer.on("backend-update-dev-mode", handler);
			return () => {
				ipcRenderer.removeListener("backend-update-dev-mode", handler);
			};
		},
		onBackendUpdateNotAvailable: (
			callback: (info: BackendUpdateStatus) => void,
		) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("backend-update-not-available", handler);
			return () => {
				ipcRenderer.removeListener("backend-update-not-available", handler);
			};
		},
		onBackendUpdateCompleted: (
			callback: (completion: BackendUpdateCompletion | null) => void,
		) => {
			/*
			 * The payload is passed through, not discarded, and it is allowed to be
			 * null: a plain successful update still sends null, while the two cases
			 * where the server serving the conversation did NOT move (a daemon this
			 * app adopted, an attempt that landed unattended) send both readings
			 * (reviews R1-3, UX U1/U6).
			 */
			const handler = (_event, completion) => callback(completion ?? null);
			ipcRenderer.on("backend-update-completed", handler);
			return () => {
				ipcRenderer.removeListener("backend-update-completed", handler);
			};
		},
		onBackendUpdateProgress: (
			callback: (progress: {
				/**
				 * `draining` is the WAIT before the REBUILD install: the app holds the
				 * checkout rebuild back while sessions on this machine finish the turns
				 * they are running (`backend/fleet-drain.ts`) - the one route whose tree
				 * rewrite can cut a turn; restarts stopped waiting on 2026-09-29. It is
				 * its own phase rather than part of `installing` because it can last
				 * minutes and no install has begun - reporting it as installing would make
				 * the panel's "this can take a minute or two" the wrong sentence for the
				 * whole of it.
				 */
				phase: "draining" | "installing" | "restarting";
				/**
				 * How long the PRESS has been waiting for the fleet, when the phase is
				 * `draining` (design round 1, D3). The one number the app has for a wait
				 * that can run to ten minutes; absent on the other phases, and absent from
				 * an older producer. Declared here since 2026-09-29: the sibling
				 * declaration in `index.d.ts` carried it alone before, and a renderer
				 * reading this type saw a shape the shipped event always had.
				 */
				waitedMs?: number;
				/**
				 * True when the running attempt is the checkout REBUILD rather than the
				 * release path. The two promise different things while they run - the
				 * release path installs under generations, a rebuild rewrites the install
				 * in place - so the panel cannot write one sentence for both (review
				 * round 3, U3). It rides the phase rather than a second channel because
				 * it is a property of the run the phase describes, and it must not be
				 * guessed from the offer, which has been dismissed by the time the run is
				 * minutes old.
				 */
				sourceRebuild?: boolean;
			}) => void,
		) => {
			const handler = (_event, progress) => callback(progress);
			ipcRenderer.on("backend-update-progress", handler);
			return () => {
				ipcRenderer.removeListener("backend-update-progress", handler);
			};
		},
		/**
		 * A server update that failed, with the reason the main process wrote.
		 *
		 * The main process has always sent this - it is how a failed pip run, an
		 * unreadable venv or a server that did not come back up is reported - and
		 * nothing subscribed to it. The channel was therefore dead, and the panel the
		 * renderer keeps up while an update is in flight had only the invoke's own
		 * rejection to leave on: `update-backend` RESOLVES false on failure, so the
		 * panel stayed on "Updating server" forever while the message that explains
		 * why was dropped (operator report, 2026-09-15).
		 *
		 * The payload carries the phase that wrote it (`check` or `update`), so the
		 * renderer shows an attempt's reason on the attempt's own panel rather than
		 * inferring which report this is from whether an attempt happens to be
		 * running (review R2-1).
		 */
		onBackendUpdateError: (
			callback: (report: BackendUpdateErrorReport) => void,
		) => {
			const handler = (_event, report) => callback(report);
			ipcRenderer.on("backend-update-error", handler);
			return () => {
				ipcRenderer.removeListener("backend-update-error", handler);
			};
		},
		/**
		 * A server the app cannot update itself, with the command that can.
		 *
		 * The main process has always sent this; nothing subscribed to it, so the
		 * renderer guessed the command from the word "manually" in an error
		 * string instead.
		 */
		onBackendUpdateManualRequired: (
			callback: (info: {
				message: string;
				command: string;
				detail?: string;
				latestVersion?: string | null;
				currentVersion?: string | null;
				/** The version the INSTALL reports, when it is not the running one. */
				installVersion?: string | null;
				runningVersion?: string | null;
				sourceBuild?: boolean;
				/** Whether the install is one of the app's own - see the panel's copy. */
				appOwned?: boolean;
			}) => void,
		) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("backend-update-manual-required", handler);
			return () => {
				ipcRenderer.removeListener("backend-update-manual-required", handler);
			};
		},
		onUpdateDownloaded: (callback: (info: UpdateInfo) => void) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-downloaded", handler);
			return () => {
				ipcRenderer.removeListener("update-downloaded", handler);
			};
		},
		onUpdateError: (callback: (error: string) => void) => {
			const handler = (_event, error) => callback(error);
			ipcRenderer.on("update-error", handler);
			return () => {
				ipcRenderer.removeListener("update-error", handler);
			};
		},
		/**
		 * An install the app refused to start, with the reason and the remedy.
		 *
		 * Separate from `onUpdateError`: these are deliberate refusals (the
		 * installed bundle's seal, the artifact's checksum, free disk space), not
		 * failures of a check that already happened.
		 */
		onUpdateInstallBlocked: (
			callback: (info: {
				code: string;
				version: string | null;
				message: string;
				remedy: { text: string; url?: string; command?: string };
				detail?: string;
			}) => void,
		) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-install-blocked", handler);
			return () => {
				ipcRenderer.removeListener("update-install-blocked", handler);
			};
		},
		/**
		 * A previous install that Squirrel never completed, reported on the next
		 * start because a failed install produces no error the app can observe.
		 */
		onUpdateInstallFailed: (
			callback: (info: {
				targetVersion: string;
				message: string;
				remedy: { text: string; url?: string; command?: string };
				detail: string;
				/** How many times this target has failed on this machine. */
				attempts?: number;
			}) => void,
		) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-install-failed", handler);
			return () => {
				ipcRenderer.removeListener("update-install-failed", handler);
			};
		},
		onUpdateProgress: (callback: (progressObj: ProgressInfo) => void) => {
			const handler = (_event, progressObj) => callback(progressObj);
			ipcRenderer.on("update-progress", handler);
			return () => {
				ipcRenderer.removeListener("update-progress", handler);
			};
		},
		/**
		 * An install that is running right now, found when the app started.
		 *
		 * Its own event rather than an error: nothing has failed. The app came back
		 * while Squirrel was still installing, and the panel it feeds exists to say
		 * so and to offer the one action that can still let the install finish.
		 */
		onUpdateInstallInFlight: (
			callback: (info: {
				targetVersion: string;
				message: string;
				detail: string;
			}) => void,
		) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-install-in-flight", handler);
			return () => {
				ipcRenderer.removeListener("update-install-in-flight", handler);
			};
		},
		/**
		 * The step an install is on, while it runs before the app quits.
		 *
		 * The wait the person actually sits through: the pre-flight hashes the
		 * artifact and runs `codesign` over the installed bundle, and the staging
		 * extracts it and probes the result. Three phases rather than a percentage,
		 * because each step is one indivisible call the app gets no progress out of.
		 */
		onUpdateInstallProgress: (
			callback: (info: {
				phase: "verifying" | "staging" | "starting";
			}) => void,
		) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-install-progress", handler);
			return () => {
				ipcRenderer.removeListener("update-install-progress", handler);
			};
		},
		/**
		 * An install that landed, reported once on the launch after it.
		 *
		 * The fast path's window is seconds, so the app coming back is no longer the
		 * report that the update went in - this is.
		 */
		onUpdateInstallSucceeded: (
			callback: (info: { version: string }) => void,
		) => {
			const handler = (_event, info) => callback(info);
			ipcRenderer.on("update-install-succeeded", handler);
			return () => {
				ipcRenderer.removeListener("update-install-succeeded", handler);
			};
		},
		onBeforeQuitForUpdate: (callback: () => void) => {
			const handler = () => callback();
			ipcRenderer.on("before-quit-for-update", handler);
			return () => {
				ipcRenderer.removeListener("before-quit-for-update", handler);
			};
		},
	},

	/**
	 * The browser feature's chrome controls.
	 *
	 * A namespace of its own rather than more operations on `desktop`, because
	 * `desktop`'s vocabulary maps to BACKEND HTTP paths: routing a browser
	 * operation through that allowlist would give the renderer a way to name
	 * browser commands through a channel designed for something else. Every
	 * handler behind these channels checks the sender in main.
	 *
	 * None of these carries a surface token, and that is deliberate: the
	 * capability to drive a tab belongs to a lop session, not to the app's own
	 * page. The renderer addresses tabs by `tabId`, and the one place authority
	 * moves to a session (the hand-over) mints a nonce main never sends back here.
	 */
	browser: {
		pageControl: (
			tabId: number,
			action: "open" | "close" | "search" | "print" | "in" | "out" | "reset",
			query: string,
			forward: boolean,
			next: boolean,
			presentation?: BrowserPresentationIdentity,
		): Promise<unknown> =>
			ipcRenderer.invoke(
				"browser-page-control",
				tabId,
				action,
				query,
				forward,
				next,
				presentation,
			),
		setChordFocus: (focused: boolean, fence?: number): Promise<void> =>
			ipcRenderer.invoke("browser-set-chord-focus", focused, fence),
		reopenTab: (
			sessionId?: string | null,
			presentation?: BrowserPresentationIdentity,
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-reopen-tab", sessionId ?? null, presentation),
		focusPage: (presentation?: BrowserPresentationIdentity): Promise<void> =>
			ipcRenderer.invoke("browser-focus-page", presentation),
		/** S6b: open/close the native approvals card. The renderer passes the
		 * locale and direction it resolved: the card is a SECOND DOCUMENT whose
		 * lang/dir must follow the app, and the renderer is the process that owns
		 * the negotiation.
		 *
		 * This is NOT because main lacks copy (it imports `t()` for its own
		 * notifications, and `main-locale.ts` mirrors the backend's resolved tag
		 * there). The card's document is the renderer's to describe, and the same
		 * call carries the theme and palette, so lang/dir travel with them rather
		 * than main re-deriving what the caller already knows. */
		openApprovalsCard: (input: {
			entryId?: string;
			locale?: string;
			dir?: "ltr" | "rtl";
			theme?: "light" | "dark";
			palette?: string | null;
			paletteVars?: Record<string, string> | null;
			fontScale?: number;
		}): Promise<unknown> =>
			ipcRenderer.invoke("browser-approvals-card-open", input),
		closeApprovalsCard: (): Promise<unknown> =>
			ipcRenderer.invoke("browser-approvals-card-close"),
		setApprovalsCardContext: (input: {
			locale?: string;
			dir?: "ltr" | "rtl";
			theme?: "light" | "dark";
			palette?: string | null;
			paletteVars?: Record<string, string> | null;
			fontScale?: number;
			requesterLabels?: Readonly<Record<string, string>>;
		}): Promise<unknown> =>
			ipcRenderer.invoke("browser-approvals-card-context", input),
		onChord: (
			callback: (
				message: import("../shared/browser-chord").BrowserChordMessage,
			) => void,
		) => {
			const listener = (
				_event: unknown,
				message: import("../shared/browser-chord").BrowserChordMessage,
			) => callback(message);
			ipcRenderer.on("browser-chord", listener);
			return () => ipcRenderer.removeListener("browser-chord", listener);
		},
		state: (): Promise<unknown> => ipcRenderer.invoke("browser-state"),
		/** S4b's product popout. `project` carries display data and the strip's own
		 * measured anchor, never a destination or a child rectangle; `onEvent`
		 * receives a validated `{type:"commit",seq,index}` or a main-decided
		 * `{type:"dismiss",reason}`. */
		addressOverlay: {
			project: (payload: unknown): Promise<unknown> =>
				ipcRenderer.invoke("browser-address-overlay-project", payload),
			onEvent: (callback: (event: unknown) => void) => {
				const listener = (_event: unknown, payload: unknown) =>
					callback(payload);
				ipcRenderer.on("browser-address-overlay-event", listener);
				return () =>
					ipcRenderer.removeListener("browser-address-overlay-event", listener);
			},
		},
		/** `sessionId` attributes the tab to the conversation it was opened from
		 * (design R1); `null` is a tab that belongs to no conversation, which is what
		 * the route and a draft pane open. Main validates it rather than trusting it. */
		reorderTabs: (ids: number[]): Promise<unknown> =>
			ipcRenderer.invoke("browser-reorder-tabs", ids),
		actOnTab: (
			tabId: number,
			action: HumanTabAction,
		): Promise<HumanTabActionOutcome> =>
			ipcRenderer.invoke("browser-tab-action", tabId, action),
		newTab: (
			sessionId?: string | null,
			presentation?: BrowserPresentationIdentity,
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-new-tab", sessionId ?? null, presentation),
		/** A local web link the user clicked (a preview on their own machine): main
		 * opens it in a new user tab attributed to `sessionId` and already loading
		 * the URL. The OS door keeps refusing these hosts. `presentation` fences the
		 * intent like `newTab`'s: a hand-off in progress (or a stale stamp) answers
		 * `false` instead of opening a tab. */
		openUrl: (
			url: string,
			sessionId?: string | null,
			presentation?: BrowserPresentationIdentity,
		): Promise<unknown> =>
			ipcRenderer.invoke(
				"browser-open-url",
				url,
				sessionId ?? null,
				presentation,
			),
		/** The strip's actions menu: a native popup owned by main (LOH-13
		 * operator report). The request is validated there; the answer is the
		 * selected item id or null for a dismissal. */
		tabActionsMenu: (
			request: TabActionsMenuRequest,
		): Promise<TabActionsMenuSelection> =>
			ipcRenderer.invoke("browser-tab-actions-menu", request),
		closeTab: (
			tabId: number,
			presentation?: BrowserPresentationIdentity,
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-close-tab", tabId, presentation),
		/** A bulk close: `{ mode: "ids", tabIds }` for tabs the user could see, or
		 * `{ mode: "conversation", sessionId }` which MAIN resolves at execution time
		 * (design R5 — a list computed in the renderer would miss a tab an agent opened
		 * while the band was open). Main validates the shape rather than trusting it. */
		closeTabs: (intent: unknown): Promise<unknown> =>
			ipcRenderer.invoke("browser-close-tabs", intent),
		activateTab: (
			tabId: number,
			trusted?: boolean,
			presentation?: BrowserPresentationIdentity,
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-activate-tab", tabId, trusted, presentation),
		beginHandoff: (
			request: BrowserHandoffRequest,
		): Promise<BrowserHandoffReservation | null> =>
			ipcRenderer.invoke("browser-begin-handoff", request),
		presentHandoff: (
			reservation: BrowserHandoffReservation,
			rect: {
				x: number;
				y: number;
				width: number;
				height: number;
				borderRadius?: number;
			},
		): Promise<boolean> =>
			ipcRenderer.invoke("browser-present-handoff-v2", reservation, rect),
		confirmHandoff: (
			reservation: BrowserHandoffReservation,
		): Promise<boolean> =>
			ipcRenderer.invoke("browser-confirm-handoff", reservation),
		cancelHandoff: (
			sequence: number,
			slot: BrowserHandoffSlot,
			expectedFence: number,
		): Promise<void> =>
			ipcRenderer.invoke(
				"browser-cancel-handoff",
				sequence,
				slot,
				expectedFence,
			),
		addressHistory: (
			request: AddressHistoryRequest,
		): Promise<AddressHistoryResponse> =>
			ipcRenderer.invoke("browser-address-history", request),
		navigate: (url: string, expectedTabId?: number): Promise<unknown> =>
			ipcRenderer.invoke("browser-navigate", url, expectedTabId),
		home: (): Promise<unknown> => ipcRenderer.invoke("browser-home"),
		reload: (
			hard = false,
			presentation?: BrowserPresentationIdentity,
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-reload", hard, presentation),
		stop: (): Promise<unknown> => ipcRenderer.invoke("browser-stop"),
		history: (
			direction: "back" | "forward",
			presentation?: BrowserPresentationIdentity,
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-history", direction, presentation),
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
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-set-content-rect", rect, fence, takeover),
		setViewVisible: (
			visible: boolean,
			ownPage = false,
			ownStatePage = ownPage,
			fence?: number,
		): Promise<unknown> =>
			ipcRenderer.invoke(
				"browser-set-visible",
				visible,
				ownPage,
				ownStatePage,
				fence,
			),
		handOver: (tabId: number, sessionId: string): Promise<unknown> =>
			ipcRenderer.invoke("browser-hand-over", tabId, sessionId),
		revokeHandOver: (tabId: number): Promise<unknown> =>
			ipcRenderer.invoke("browser-revoke-hand-over", tabId),
		// Take over / Resume agent: a pause on the agent's ACTIONS on one tab.
		// Not an authority transfer; main refuses both for a tab no agent drives.
		takeOver: (tabId: number): Promise<unknown> =>
			ipcRenderer.invoke("browser-take-over", tabId),
		resumeAgent: (tabId: number): Promise<unknown> =>
			ipcRenderer.invoke("browser-resume-agent", tabId),
		respondToConsent: (
			entryId: string,
			decision: "once" | "session" | "site" | "domain" | "deny",
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-consent-respond", entryId, decision),
		revokeApproval: (origin: string): Promise<unknown> =>
			ipcRenderer.invoke("browser-revoke-approval", origin),
		revokeAllApprovals: (): Promise<unknown> =>
			ipcRenderer.invoke("browser-revoke-all-approvals"),
		forgetSite: (origin: string): Promise<unknown> =>
			ipcRenderer.invoke("browser-forget-site", origin),
		clearData: (what: "cookies" | "cache" | "everything"): Promise<unknown> =>
			ipcRenderer.invoke("browser-clear-data", what),
		/**
		 * Answer a surfaced passkey chooser.
		 *
		 * `credentialId` is one of the ids MAIN offered, echoed back, or `null` for a
		 * dismissal. Main validates membership and rejects the echo of an unknown
		 * request id, so this carries no authority of its own — it is the user's
		 * choice travelling one way.
		 */
		respondToWebauthn: (
			requestId: string,
			credentialId: string | null,
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-webauthn-respond", requestId, credentialId),
		/** A `navigator.credentials.get()` matched more than one passkey, and the
		 * user has to be asked which one to use. Shapes are validated here the way
		 * every other inbound payload is: main is trusted, but a malformed payload
		 * must not reach the renderer as a dialog with no accounts to show. */
		onWebauthnRequest: (
			callback: (payload: WebauthnRequestPayload) => void,
		): (() => void) => {
			const handler = (_event: unknown, raw: unknown) => {
				const payload = parseWebauthnRequest(raw);
				if (payload) callback(payload);
			};
			ipcRenderer.on("browser-webauthn-request", handler);
			return () => {
				ipcRenderer.removeListener("browser-webauthn-request", handler);
			};
		},
		/**
		 * The choosers still waiting, OLDEST FIRST.
		 *
		 * Main is the source of truth for the queue, and this is the pull that makes a
		 * request recoverable: one raised while the surface that renders choosers was
		 * not mounted was pushed to nobody, so the surface asks instead of assuming it
		 * saw every event.
		 */
		pendingWebauthnRequests: async (): Promise<WebauthnRequestPayload[]> => {
			const raw = await ipcRenderer.invoke("browser-webauthn-pending");
			if (!Array.isArray(raw)) return [];
			return raw
				.map((entry) => parseWebauthnRequest(entry))
				.filter((entry): entry is WebauthnRequestPayload => entry !== null);
		},
		/**
		 * A chooser main has settled, so the surface can drop it.
		 *
		 * Without this a request that expired while the user was elsewhere leaves a
		 * dialog on screen whose rows can no longer do anything, and the click is
		 * discarded silently — the outcome travels with the event because an expiry
		 * has to be explained and the user's own answer does not.
		 */
		onWebauthnSettled: (
			callback: (payload: {
				requestId: string;
				outcome: WebauthnSettledOutcome;
			}) => void,
		): (() => void) => {
			const handler = (_event: unknown, raw: unknown) => {
				if (typeof raw !== "object" || raw === null) return;
				const payload = raw as { requestId?: unknown; outcome?: unknown };
				if (typeof payload.requestId !== "string" || !payload.requestId) return;
				// An outcome main does not define is dropped rather than passed on: the
				// surface maps it to copy, and an unknown one would index that map with
				// nothing behind it.
				if (!isWebauthnSettledOutcome(payload.outcome)) return;
				callback({
					requestId: payload.requestId,
					outcome: payload.outcome,
				});
			};
			ipcRenderer.on("browser-webauthn-settled", handler);
			return () => {
				ipcRenderer.removeListener("browser-webauthn-settled", handler);
			};
		},
		/** Reveal the directory the host is writing downloads into (§16.4). No
		 * argument: the renderer asks for "the download directory" and main opens the
		 * one IT used, so no path from this side ever reaches `shell.openPath`. */
		revealDownloads: (): Promise<unknown> =>
			ipcRenderer.invoke("browser-reveal-downloads"),
		/** Extension manager ops (list, enable/disable, remove, open popup/options,
		 * open the store, check for updates). Main re-validates every field; there
		 * is no install op here by design. */
		extensions: (
			request: import("../shared/browser-extensions").ExtensionsRequest,
		): Promise<import("../shared/browser-extensions").ExtensionsResponse> =>
			ipcRenderer.invoke("browser-extensions", request),
		/**
		 * The passkey notice's two actions (docs/design/browser-challenges-and-passkeys.md
		 * 3.6). Each names a tab and the notice's `at` and nothing else: the URL the open
		 * hands to the system browser is read by main from the tab itself, so this bridge
		 * carries no URL a caller could retarget.
		 */
		dismissPasskeyNotice: (tabId: number, at: number): Promise<unknown> =>
			ipcRenderer.invoke("browser-passkey-notice-dismiss", tabId, at),
		openPasskeyNotice: (tabId: number, at: number): Promise<unknown> =>
			ipcRenderer.invoke("browser-passkey-notice-open", tabId, at),
		/** An agent tab's notice: open the same page in a new tab the user owns.
		 * Ids only, like the two above; main reads the agent tab's URL. */
		continuePasskeyNoticeInUserTab: (
			tabId: number,
			at: number,
		): Promise<unknown> =>
			ipcRenderer.invoke("browser-passkey-notice-continue", tabId, at),
		/** Dismiss the strip a passkey-continue copy shows. Tab id only. */
		dismissPasskeyContinued: (tabId: number): Promise<unknown> =>
			ipcRenderer.invoke("browser-passkey-continued-dismiss", tabId),
		/** A sidebar notification row's click: bring the tab an agent is waiting
		 * on the user in forward, with its held popups (`user-attention.ts`). The
		 * ONLY path that does; `false` when the tab is gone. */
		openUserAttention: (tabId: number): Promise<unknown> =>
			ipcRenderer.invoke("browser-open-user-attention", tabId),
		/**
		 * Answer the camera/microphone prompt. `trusted` is the click's
		 * `event.isTrusted`; main refuses a decision without it, and the id is the
		 * prompt's host-minted identity (see `media-permissions.ts`).
		 */
		decideMediaPermission: (
			tabId: number,
			id: string,
			decision: MediaPermissionDecision,
			trusted: boolean,
			presentation: BrowserPresentationIdentity,
		): Promise<boolean> =>
			ipcRenderer.invoke(
				"browser-media-permission-decide",
				tabId,
				id,
				decision,
				trusted,
				presentation,
			),
		/** The system-blocked notice's "Open System Settings": main opens the
		 * fixed macOS pane for that notice (see `media-permissions.ts`). */
		openMediaSystemSettings: (
			tabId: number,
			id: string,
			presentation: BrowserPresentationIdentity,
		): Promise<boolean> =>
			ipcRenderer.invoke(
				"browser-media-permission-open-settings",
				tabId,
				id,
				presentation,
			),
		/** The recovery click on the `unavailable` state (design round 1, D1a).
		 * No argument: the host restarts the same window's browser, so there is
		 * nothing for a caller to retarget. */
		retry: (): Promise<unknown> => ipcRenderer.invoke("browser-retry"),
		/** Live composite of an overlay-suppressed page (main's
		 * `composite-bridge.ts`): a full BGRA frame, drawn then ACKed so main sends
		 * the next. Display-only; never persisted or forwarded. */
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
		): (() => void) => {
			const handler = (_event: unknown, frame: unknown) =>
				callback(frame as Parameters<typeof callback>[0]);
			ipcRenderer.on("browser-composite-frame", handler);
			return () => {
				ipcRenderer.removeListener("browser-composite-frame", handler);
			};
		},
		/** The composite's generation ended: drop what is drawn. */
		onCompositeClear: (
			callback: (clear: { generation: number; reason: string }) => void,
		): (() => void) => {
			const handler = (_event: unknown, clear: unknown) =>
				callback(clear as Parameters<typeof callback>[0]);
			ipcRenderer.on("browser-composite-clear", handler);
			return () => {
				ipcRenderer.removeListener("browser-composite-clear", handler);
			};
		},
		ackCompositeFrame: (ack: {
			generation: number;
			frameSeq: number;
		}): Promise<boolean> => ipcRenderer.invoke("browser-composite-ack", ack),
		setCompositeConsumer: (ready: boolean): Promise<void> =>
			ipcRenderer.invoke("browser-composite-consumer", ready),
		onStateChanged: (callback: () => void): (() => void) => {
			const handler = () => callback();
			ipcRenderer.on("browser-state-changed", handler);
			return () => {
				ipcRenderer.removeListener("browser-state-changed", handler);
			};
		},
		onConsentChanged: (callback: () => void): (() => void) => {
			const handler = () => callback();
			ipcRenderer.on("browser-consent-changed", handler);
			return () => {
				ipcRenderer.removeListener("browser-consent-changed", handler);
			};
		},
		/** A consent banner was clicked. The renderer decides where to land; the
		 * WINDOW is raised in main, by the wiring that owns the click, because
		 * `window-raise.ts` is the only module that may raise one. */
		onConsentAttention: (
			callback: (payload: {
				entryId: string;
				/** The conversation whose agent asked, or null for a request no
				 * conversation owns (see `sessionRequesterOf`). */
				requesterSessionId: string | null;
			}) => void,
		): (() => void) => {
			const handler = (
				_event: unknown,
				payload: { entryId?: unknown; requesterSessionId?: unknown },
			) => {
				if (typeof payload?.entryId === "string") {
					callback({
						entryId: payload.entryId,
						// Validated rather than trusted: `undefined` from an older main is
						// the same fact as `null` — no conversation owns the request — and
						// the renderer's fallback is the browser route either way.
						requesterSessionId:
							typeof payload.requesterSessionId === "string"
								? payload.requesterSessionId
								: null,
					});
				}
			};
			ipcRenderer.on("browser-consent-attention", handler);
			return () => {
				ipcRenderer.removeListener("browser-consent-attention", handler);
			};
		},
	},

	/**
	 * The console feature's controls, and its one push channel.
	 *
	 * A namespace of its own rather than more operations on `desktop`, for the
	 * browser namespace's own reason: `desktop`'s vocabulary maps to BACKEND HTTP
	 * paths, and a console operation routed through that allowlist would give the
	 * renderer a way to name a local surface through a channel designed for the
	 * backend. Every handler behind these channels checks the sender in main.
	 *
	 * THE TWO HALVES ARE DIFFERENT SHAPES ON PURPOSE. The control plane is
	 * request/response (`invoke`): state, create, the pane's own lifecycle, typing,
	 * keys, the reported rect, the secure toggle. The DATA plane is a subscription —
	 * `subscribe` answers with the bytes to replay and the offset to resume from, and
	 * the frames then arrive on `console-output`/`console-exit`, keyed by surface so
	 * a late frame from a stream nobody is watching cannot land on another surface's
	 * consumer. A pty is a byte stream; `desktop-request` is the wrong size class and
	 * the wrong direction, which is why this namespace exists at all.
	 */
	console: {
		state: (sessionId?: string | null): Promise<unknown> =>
			ipcRenderer.invoke("console-state", sessionId ?? null),
		/** Completed agent surfaces only; retained history stays on disk. */
		cleanupOwner: (sessionId: string): Promise<unknown> =>
			ipcRenderer.invoke("console-cleanup-owner", sessionId),
		/** Attach the pending local draft's console surfaces to the conversation a
		 * successful first send created (same handle, same pty, same history). A no-op
		 * when the draft never opened one. */
		adoptPending: (sessionId: string): Promise<unknown> =>
			ipcRenderer.invoke("console-adopt-pending", { sessionId }),
		/** Create a surface the USER asked for. Main sets the origin to `user`; the
		 * renderer cannot name it, because provenance is not a renderer's to claim. */
		createSurface: (request: {
			sessionId: string;
			cwd?: string;
			command?: string;
			cols?: number;
			rows?: number;
		}): Promise<unknown> =>
			ipcRenderer.invoke("console-create-surface", request),
		/** Close or dismiss one surface (design 6.7, 7.3): `kill: true` signals a
		 * running surface's process — the pane asks first — and `retain: false`
		 * removes its history so a relaunch cannot restore it. An ended surface is
		 * closed with `retain: false` only: there is no process left to signal, and
		 * "dismissed" means gone from the retained registry rather than hidden.
		 *
		 * Both flags are the CALLER's, because the meaning depends on the state the
		 * pane is looking at (see the handler in `src/main/console/ipc.ts`). */
		closeSurface: (
			surface: string,
			options?: { kill?: boolean; retain?: boolean },
		): Promise<unknown> =>
			ipcRenderer.invoke("console-close-surface", surface, options ?? {}),
		/** A pane is now showing this surface. Never resizes it. */
		openPane: (surface: string): Promise<unknown> =>
			ipcRenderer.invoke("console-open-pane", surface),
		/** No pane is showing any surface. Never resizes anything. */
		closePane: (): Promise<unknown> => ipcRenderer.invoke("console-close-pane"),
		/** The pane switched to another surface. Never resizes either of them. */
		selectSurface: (surface: string): Promise<unknown> =>
			ipcRenderer.invoke("console-select-surface", surface),
		/** Human typing. Never persisted, never logged, never readable back.
		 * `paste` asks main to bracket the text when the shell enabled bracketed
		 * paste (the ask card's suggested command arrives as a paste). The two-
		 * argument call is unchanged on the wire: no options, no third argument. */
		input: (
			surface: string,
			text: string,
			options?: { paste?: boolean },
		): Promise<unknown> =>
			options === undefined
				? ipcRenderer.invoke("console-input", surface, text)
				: ipcRenderer.invoke("console-input", surface, text, options),
		keys: (surface: string, keys: string[]): Promise<unknown> =>
			ipcRenderer.invoke("console-keys", surface, keys),
		/** The pane's own measurements. Main decides the grid from them. */
		setContentRect: (
			surface: string,
			report: {
				contentRect: { x: number; y: number; width: number; height: number };
				cellWidth: number;
				cellHeight: number;
				visible: boolean;
				theme?: string | null;
			},
		): Promise<unknown> =>
			ipcRenderer.invoke("console-content-rect", surface, report),
		setSecure: (surface: string, on: boolean): Promise<unknown> =>
			ipcRenderer.invoke("console-secure-toggle", surface, on),
		/**
		 * Subscribe to one surface's stream, replaying from `fromByte`.
		 *
		 * Answers with the bytes to replay FIRST (base64) and the offset the live
		 * frames resume from, so the two-step cannot race: a read and a subscribe
		 * issued as two calls would leave a window in which a byte is lost or doubled.
		 */
		subscribe: (
			surface: string,
			fromByte: number,
		): Promise<{
			surface: string;
			replay_base64: string;
			from_byte: number;
			to_byte: number;
			truncated: boolean;
		}> => ipcRenderer.invoke("console-subscribe", surface, fromByte),
		unsubscribe: (surface: string): Promise<unknown> =>
			ipcRenderer.invoke("console-unsubscribe", surface),
		/**
		 * Main broadcast something about a surface's state — today only a grid it
		 * decided (§8.2 step 2(c)).
		 *
		 * The frame carries no payload on purpose: the mirror applies a grid "only as
		 * the value main returned", so the pane re-reads `state()` and applies that.
		 * A listener therefore acts by re-reading, never by trusting a number that
		 * arrived on a push channel.
		 *
		 * It is also what the pane's blip rides (design 12.2): a completion arrives as
		 * this signal plus the listing it is re-read from, rather than as a second
		 * description of the same event on a channel of its own.
		 */
		onStateChanged: (callback: () => void): (() => void) => {
			const handler = () => callback();
			ipcRenderer.on("console-state-changed", handler);
			return () => {
				ipcRenderer.removeListener("console-state-changed", handler);
			};
		},
		/** One coalesced frame of pty output, base64-encoded. */
		onOutput: (
			callback: (payload: {
				surface: string;
				seq: number;
				bytes_base64: string;
			}) => void,
		): (() => void) => {
			const handler = (
				_event: unknown,
				payload: { surface?: unknown; seq?: unknown; bytes_base64?: unknown },
			) => {
				if (
					typeof payload?.surface === "string" &&
					typeof payload.seq === "number" &&
					typeof payload.bytes_base64 === "string"
				) {
					callback({
						surface: payload.surface,
						seq: payload.seq,
						bytes_base64: payload.bytes_base64,
					});
				}
			};
			ipcRenderer.on("console-output", handler);
			return () => {
				ipcRenderer.removeListener("console-output", handler);
			};
		},
		/** The surface's process ended. Delivered once per surface. */
		onExit: (
			callback: (payload: { surface: string; exit_code: number }) => void,
		): (() => void) => {
			const handler = (
				_event: unknown,
				payload: { surface?: unknown; exit_code?: unknown },
			) => {
				if (
					typeof payload?.surface === "string" &&
					typeof payload.exit_code === "number"
				) {
					callback({ surface: payload.surface, exit_code: payload.exit_code });
				}
			};
			ipcRenderer.on("console-exit", handler);
			return () => {
				ipcRenderer.removeListener("console-exit", handler);
			};
		},
		/**
		 * An agent asked for a pane (`console_create` with `reveal`).
		 *
		 * The renderer owns the two rules main cannot apply: `session` opens the pane
		 * only when the app is already displaying that session, and `open` claims the
		 * right slot without ever raising the window. Main has already applied the
		 * rule it owns — an `open` that would have needed a raise was downgraded
		 * before this frame was sent.
		 */
		onReveal: (
			callback: (payload: {
				surface: string;
				session_id: string;
				mode: "none" | "session" | "open";
			}) => void,
		): (() => void) => {
			const handler = (
				_event: unknown,
				payload: { surface?: unknown; session_id?: unknown; mode?: unknown },
			) => {
				if (
					typeof payload?.surface === "string" &&
					typeof payload.session_id === "string" &&
					(payload.mode === "none" ||
						payload.mode === "session" ||
						payload.mode === "open")
				) {
					callback({
						surface: payload.surface,
						session_id: payload.session_id,
						mode: payload.mode,
					});
				}
			};
			ipcRenderer.on("console-reveal", handler);
			return () => {
				ipcRenderer.removeListener("console-reveal", handler);
			};
		},
	},
	/*
	 * The capture view's bridge (design 13.2/13.3).
	 *
	 * SEPARATE FROM `console` ON PURPOSE, and the reason is authority rather than
	 * tidiness: every console op authorizes the app's OWN window's main frame, so a
	 * renderer that exists to be photographed could not call one even if the
	 * namespace were shared. What this carries is the whole of a reconstruction -
	 * a measurement request, the record's bytes, and two answers - and nothing that
	 * could read, type into or resize a surface.
	 */
	desktopCapture: {
		onMeasure: (callback: () => void): (() => void) => {
			const handler = () => callback();
			ipcRenderer.on("console-capture-measure", handler);
			return () => {
				ipcRenderer.removeListener("console-capture-measure", handler);
			};
		},
		measured: (report: {
			cellWidth: number;
			cellHeight: number;
		}): void => {
			ipcRenderer.send("console-capture-measured", report);
		},
		onFeed: (
			callback: (payload: {
				nonce?: number;
				surface?: string;
				cols: number;
				rows: number;
				theme: string | null;
				bytes_base64: string;
			}) => void,
		): (() => void) => {
			// The payload is main's, and this channel's only sender is main; the
			// callback validates what it needs before using any of it.
			const handler = (_event: IpcRendererEvent, payload: unknown) =>
				callback(payload as Parameters<typeof callback>[0]);
			ipcRenderer.on("console-capture-feed", handler);
			return () => {
				ipcRenderer.removeListener("console-capture-feed", handler);
			};
		},
		settled: (report: { renderer: string }): void => {
			ipcRenderer.send("console-capture-settled", report);
		},
	},

	/*
	 * The mini view's bridge (design §D.3).
	 *
	 * A NAMESPACE OF ITS OWN rather than an extension of `desktop`: these calls
	 * are about the app's own window and registration state, not about the
	 * backend, and the mini renderer needs `onSummoned`/`dismiss` even when no
	 * backend has ever answered. Every listener verifies the payload's shape
	 * before handing it on, the same rule every other channel here keeps.
	 */
	miniView: {
		/** Main -> this window: the composer is on screen and may take the keystroke. */
		onSummoned: (
			callback: (payload: MiniViewSummonedPayload) => void,
		): (() => void) => {
			const handler = (_event: IpcRendererEvent, payload: unknown) => {
				if (isMiniViewSummonedPayload(payload)) callback(payload);
			};
			ipcRenderer.on(MINI_VIEW_SUMMONED, handler);
			return () => {
				ipcRenderer.removeListener(MINI_VIEW_SUMMONED, handler);
			};
		},
		/** This window -> main: put the mini window away, naming the act. */
		dismiss: (reason: MiniViewDismissReason): Promise<void> =>
			ipcRenderer.invoke(MINI_VIEW_DISMISS, reason),
		/**
		 * This window -> main: the content height this frame needs (design R2's
		 * measure -> IPC -> resize). Fire-and-forget by design: the frame measures
		 * on every layout settle, there is no answer to await, and main owns the
		 * clamp - see `MINI_VIEW_RESIZE` in `src/shared/mini-view.ts`.
		 */
		resize: (height: number): void => {
			ipcRenderer.send(MINI_VIEW_RESIZE, { height });
		},
		/**
		 * This window -> main: the document has committed its first paint, so the
		 * window may be shown without flashing white (see `MINI_VIEW_PAINTED`).
		 * Fire-and-forget, and sent once per load.
		 */
		painted: (): void => {
			ipcRenderer.send(MINI_VIEW_PAINTED);
		},
		/**
		 * Main -> this window: a native dialog the window opened is up, or answered.
		 * The frame latches its blur-hide guard for the duration (see
		 * `MINI_VIEW_DIALOG`).
		 */
		onDialog: (
			callback: (payload: MiniViewDialogPayload) => void,
		): (() => void) => {
			const handler = (_event: IpcRendererEvent, payload: unknown) => {
				if (isMiniViewDialogPayload(payload)) callback(payload);
			};
			ipcRenderer.on(MINI_VIEW_DIALOG, handler);
			return () => {
				ipcRenderer.removeListener(MINI_VIEW_DIALOG, handler);
			};
		},
		/** Main -> every renderer: the live global-shortcut state. */
		onRegistration: (
			callback: (state: MiniViewRegistrationState) => void,
		): (() => void) => {
			const handler = (_event: IpcRendererEvent, state: unknown) => {
				if (isMiniViewRegistrationState(state)) callback(state);
			};
			ipcRenderer.on(MINI_VIEW_REGISTRATION, handler);
			return () => {
				ipcRenderer.removeListener(MINI_VIEW_REGISTRATION, handler);
			};
		},
		/** The current state, for a freshly mounted settings row or the mini header. */
		getRegistration: (): Promise<MiniViewRegistrationState> =>
			ipcRenderer.invoke(MINI_VIEW_REGISTRATION_GET),
	},

	recordingShortcut: {
		get: () => ipcRenderer.invoke("recording-shortcut:get"),
		markPending: (value?: string): void => {
			ipcRenderer.send("recording-shortcut:pending", value);
		},
		onChange: (callback: (state: unknown) => void): (() => void) => {
			const handler = (_event: IpcRendererEvent, state: unknown) =>
				callback(state);
			ipcRenderer.on("recording-shortcut:change", handler);
			return () =>
				ipcRenderer.removeListener("recording-shortcut:change", handler);
		},
		syncClaims: (rev: number, claims: unknown): void => {
			ipcRenderer.send("recording-shortcut:claims", rev, claims);
		},
	},

	/** Local Operator Computer companion Settings & direct-control bridge. */
	computer: {
		// Electron reports the product version, not the kernel or user agent.
		// Share only the label decision, even before the companion connects.
		usesDeviceControlPane: usesDeviceControlPane(
			process.platform,
			process.getSystemVersion?.(),
		),
		// macOS 27.3+ requires the all-applications device_control grant for input.
		requiresDeviceControlGrant: requiresDeviceControlGrant(
			process.platform,
			process.getSystemVersion?.(),
		),
		getStatus: (): Promise<ComputerCompanionStatus> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.status),
		onStatusChanged: (
			callback: (status: ComputerCompanionStatus) => void,
		): (() => void) => {
			const handler = (_event: IpcRendererEvent, status: unknown) => {
				if (status !== null && typeof status === "object") {
					callback(status as ComputerCompanionStatus);
				}
			};
			ipcRenderer.on(COMPUTER_IPC_CHANNELS.statusChanged, handler);
			return () =>
				ipcRenderer.removeListener(
					COMPUTER_IPC_CHANNELS.statusChanged,
					handler,
				);
		},
		onStatus: (
			callback: (status: ComputerCompanionStatus) => void,
		): (() => void) => {
			const handler = (_event: IpcRendererEvent, status: unknown) => {
				if (status !== null && typeof status === "object") {
					callback(status as ComputerCompanionStatus);
				}
			};
			ipcRenderer.on(COMPUTER_IPC_CHANNELS.statusChanged, handler);
			return () =>
				ipcRenderer.removeListener(
					COMPUTER_IPC_CHANNELS.statusChanged,
					handler,
				);
		},
		getShortcut: (): Promise<ComputerShortcutState> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.shortcutGet),
		validateShortcut: (
			chord: string,
		): Promise<ValidateComputerShortcutResult> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.shortcutValidate, chord),
		testShortcut: (
			timeoutMs?: number,
		): Promise<{ delivered: boolean; state: ComputerShortcutState }> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.shortcutTest, timeoutMs),
		saveShortcut: (chord: string): Promise<ComputerShortcutState> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.shortcutSave, chord),
		onShortcutChanged: (
			callback: (state: ComputerShortcutState) => void,
		): (() => void) => {
			const handler = (_event: IpcRendererEvent, state: unknown) => {
				if (state !== null && typeof state === "object") {
					callback(state as ComputerShortcutState);
				}
			};
			ipcRenderer.on(COMPUTER_IPC_CHANNELS.shortcutChanged, handler);
			return () =>
				ipcRenderer.removeListener(
					COMPUTER_IPC_CHANNELS.shortcutChanged,
					handler,
				);
		},
		openPermissionsGuide: (
			request: ComputerPermissionGuideRequest,
		): Promise<ComputerPermissionGuideResponse> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.permissionsGuide, request),
		approveAndGuide: (
			request?: ComputerApproveAndGuideRequest,
		): Promise<ComputerApproveAndGuideResponse> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.approveAndGuide, request ?? {}),
		getBlocklist: (): Promise<ComputerBlocklistSnapshot> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.blocklistGet),
		resetBlocklist: (revision: string): Promise<boolean> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.blocklistReset, revision),
		showBlocklistFolder: (): Promise<boolean> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.blocklistFolder),
		addBlockedApp: (appId: string): Promise<ComputerBlocklistMutationResult> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.blocklistAdd, appId),
		removeBlockedApp: (
			appId: string,
		): Promise<ComputerBlocklistMutationResult> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.blocklistRemove, appId),
		toggleVoice: (
			request: ComputerVoiceToggleRequest,
		): Promise<ComputerVoiceToggleResponse> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.voiceToggle, request),
		voiceSample: (
			request: ComputerVoiceSampleRequest,
		): Promise<ComputerVoiceSampleResponse> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.voiceSample, request),
		onVoiceLockNotice: (
			callback: (notice: ComputerVoiceLockNotice) => void,
		): (() => void) => {
			const handler = (_event: IpcRendererEvent, notice: unknown) => {
				if (
					notice !== null &&
					typeof notice === "object" &&
					typeof (notice as ComputerVoiceLockNotice).code === "string" &&
					typeof (notice as ComputerVoiceLockNotice).message === "string"
				) {
					callback({
						code: (notice as ComputerVoiceLockNotice).code,
						message: (notice as ComputerVoiceLockNotice).message,
						canOpenSettings: Boolean(
							(notice as ComputerVoiceLockNotice).canOpenSettings,
						),
					});
				}
			};
			ipcRenderer.on(COMPUTER_IPC_CHANNELS.voiceLockNotice, handler);
			return () =>
				ipcRenderer.removeListener(
					COMPUTER_IPC_CHANNELS.voiceLockNotice,
					handler,
				);
		},
		showHud: (bindingId: string): Promise<{ visible: boolean }> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.hudShow, bindingId),
		hideHud: (bindingId: string): Promise<{ visible: boolean }> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.hudHide, bindingId),
		displayHud: (payload: {
			bindingId: string;
			messageId: string;
			text: string;
		}): Promise<{ displayed: boolean }> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.hudDisplay, payload),
		restart: (reason?: string): Promise<ComputerRestartResponse> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.restart, reason),
		relayVoiceUtterance: (
			request: ComputerVoiceUtteranceRequest,
		): Promise<ComputerVoiceUtteranceResponse> =>
			ipcRenderer.invoke(COMPUTER_IPC_CHANNELS.voiceUtterance, request),
		onMenuAction: (
			callback: (action: ComputerMenuAction) => void,
		): (() => void) => {
			const handler = (_event: IpcRendererEvent, action: unknown) => {
				if (
					action === "open-pill" ||
					action === "permissions" ||
					action === "shortcuts" ||
					action === "voice-lock"
				) {
					callback(action);
				}
			};
			ipcRenderer.on(COMPUTER_IPC_CHANNELS.menuAction, handler);
			return () =>
				ipcRenderer.removeListener(COMPUTER_IPC_CHANNELS.menuAction, handler);
		},
	},

	/** Opens a native dialog to select a directory */
	selectDirectory: (): Promise<string | undefined> =>
		ipcRenderer.invoke("select-directory"),

	/** Opens a native dialog to select a file and returns its path and content */
	selectFile: (): Promise<{ path: string; content: string } | undefined> =>
		ipcRenderer.invoke("select-file"),

	/** Gets the user's home directory path */
	getHomeDirectory: (): Promise<string> =>
		ipcRenderer.invoke("get-home-directory"),

	/** Saves a file to the specified path */
	saveFile: (
		filePath: string,
		content: string,
		encoding?: BufferEncoding,
	): Promise<void> =>
		ipcRenderer.invoke("save-file", filePath, content, encoding),

	/** Checks if a file exists at the specified path */
	fileExists: (filePath: string): Promise<boolean> =>
		ipcRenderer.invoke("file-exists", filePath),

	/**
	 * Checks that a path exists AND is a directory. `fileExists` cannot answer
	 * this: it says yes for a regular file, so a working directory of
	 * `/etc/hosts` passed validation and failed at session creation instead.
	 */
	directoryExists: (dirPath: string): Promise<boolean> =>
		ipcRenderer.invoke("directory-exists", dirPath),

	// Add methods for installer
	ipcRenderer: {
		send: (channel: string, ...args: unknown[]) => {
			/*
			 * The installer window's OUTBOUND channels, and the reason this list is
			 * explicit rather than a prefix match: these three are the whole surface the
			 * setup window can reach, so a channel added here is a capability added to a
			 * first-run screen. `installation-progress-replay` asks the main process for
			 * the phase this window was too young to hear (on macOS the managed runtime
			 * is prepared before the window exists); `retry-installation` restarts a
			 * failed attempt in place. Dropping either from this list is silent - the
			 * window keeps painting its last state and nothing in the renderer errors -
			 * which is why the parser test that pins the contract also pins this list.
			 */
			/*
			 * Spelled as literals rather than imported from
			 * `src/shared/install-progress.ts`, and that is deliberate: the preload is a
			 * SEPARATE BUNDLE from the renderer, so importing the contract would put a
			 * second copy of it in the preload's graph for four strings - and this file
			 * is the boundary, so the values it accepts should be readable here rather
			 * than assembled. The list is pinned against the contract's own constants by
			 * a test instead, which fails on drift without coupling the two bundles.
			 */
			const validChannels = [
				"cancel-installation",
				"retry-installation",
				"installation-progress-replay",
				"open-install-logs",
			];
			if (validChannels.includes(channel)) {
				ipcRenderer.send(channel, ...args);
			}
		},
		on: (channel: string, func: (...args: unknown[]) => void) => {
			const validChannels = ["installation-progress"];
			if (validChannels.includes(channel)) {
				// Remove existing listeners to avoid duplicates
				ipcRenderer.removeAllListeners(channel);
				// Add the new listener
				ipcRenderer.on(channel, (_, ...args) => func(...args));
				return () => {
					ipcRenderer.removeAllListeners(channel);
				};
			}
			return undefined;
		},
	},
};

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
	try {
		contextBridge.exposeInMainWorld("electron", electronAPI);
		contextBridge.exposeInMainWorld("api", api);
	} catch (error) {
		console.error(error);
	}
} else {
	// @ts-ignore (define in dts)
	window.electron = electronAPI;
	// @ts-ignore (define in dts)
	window.api = api;
}

/*
 * The renderer dev driver, exposed only in an armed launch.
 *
 * Asked AFTER the app's own namespaces: it is a test surface, and a failure in
 * it must never be able to take the real bridge down with it (the calls above
 * are the app's; this one is a harness's). `installDevDriverBridge` answers
 * false — and exposes nothing at all — when main was not asked for the driver,
 * which is every normal launch. The decision lives in `src/main/dev-driver.ts`
 * and is measured on a real boot by `node scripts/renderer-driver.mjs
 * --gate-check`.
 */
installDevDriverBridge();
