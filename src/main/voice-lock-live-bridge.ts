/**
 * Stage B Voice Lock live audio bridge for Electron main (`computer-host.ts`).
 *
 * Bridges the macOS Swift companion's `POST /voice/stream` HTTP/1.1 chunked
 * binary loopback stream (`[1-byte type][4-byte uint32 BE len][payload]`)
 * directly to the local-operator daemon's `WS /v1/desktop/voice/live` loopback
 * WebSocket (`desktop_voice.py:105-159`), forwarding Hop 1 binary PCM16 frames
 * and `audio.silence_gap` JSON frames verbatim with zero ML weights and zero
 * external npm dependencies.
 *
 * FAIL-OPEN INVARIANT:
 * Voice Lock is a best-effort background-noise / speaker-filtering aid, never a
 * security gate. Any live-service or Voice Lock failure silently falls back to
 * Stage A continuous listening without stopping the microphone or showing error
 * notices. Only explicit normal stops, companion microphone hardware failures
 * (`input_failed`), `superseded`, or `voice_not_enabled` / `voice_capture_stale`
 * end capture without falling back to Stage A.
 */

export const VOICE_STREAM_FRAME_PCM16 = 0x01;
export const VOICE_STREAM_FRAME_SILENCE_GAP = 0x02;
export const VOICE_STREAM_FRAME_KEEPALIVE = 0x03;

export const VOICE_STREAM_HEADER_BYTES = 5;
export const VOICE_STREAM_OFFSET_BYTES = 8;
export const VOICE_STREAM_MAX_PCM_BYTES = 65_536;
export const VOICE_STREAM_MAX_PAYLOAD_BYTES =
	VOICE_STREAM_OFFSET_BYTES + VOICE_STREAM_MAX_PCM_BYTES;

/** Format of Hop 1 PCM frames: 16 kHz mono Int16 LE (matches the daemon's `_LIVE_PCM_SAMPLE_RATE_HZ`). */
export const VOICE_STREAM_PCM_SAMPLE_RATE_HZ = 16_000;
export const VOICE_STREAM_PCM_BYTES_PER_SECOND =
	VOICE_STREAM_PCM_SAMPLE_RATE_HZ * 2;
/** Pre-roll kept before `speech_detected` so a truncated first phoneme still transcribes. */
export const VOICE_LOCK_LIVE_UTTERANCE_PREROLL_BYTES = Math.round(
	VOICE_STREAM_PCM_BYTES_PER_SECOND * 0.3,
);
/**
 * Upper bound on the PCM the bridge holds for the in-flight utterance. Memory
 * only, never written anywhere: 12 s is one spoken command, far past anything
 * the operator says to the Pill in one breath. The window is dropped at the
 * utterance's verdict, on a user discard/stop, and the moment the host takes it.
 */
export const VOICE_LOCK_LIVE_UTTERANCE_MAX_BYTES =
	VOICE_STREAM_PCM_BYTES_PER_SECOND * 12;

/** Clean user-initiated shutdown close code. */
export const VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE = 1000;
/** Live disabled: unlike a transport outage, this also suspends host routing. */
export const VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE = 4501;
/**
 * Genuine non-Voice-Lock session endings that must tear down cleanly rather than
 * switching to Stage A listening (hardware failure, handoff to another window,
 * or voice explicitly turned off for this conversation).
 */
const NON_VOICE_LOCK_END_REASONS = new Set([
	"input_failed",
	"superseded",
	"voice_not_enabled",
	"voice_capture_stale",
]);

const DEFAULT_WS_OPEN_TIMEOUT_MS = 5_000;
const DEFAULT_FLUSH_DRAIN_MS = 1_200;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const TRAILING_SLASH_RE = /\/+$/;
const ERROR_CODE_PREFIX_RE = /^[a-z0-9_]+$/;

export type VoiceStreamFrameType =
	| typeof VOICE_STREAM_FRAME_PCM16
	| typeof VOICE_STREAM_FRAME_SILENCE_GAP
	| typeof VOICE_STREAM_FRAME_KEEPALIVE;

export interface VoiceStreamFrame {
	type: VoiceStreamFrameType;
	payload: Uint8Array;
}

export type VoiceLockLiveStatusCue =
	| "listening"
	| "speech_detected"
	| "verifying"
	| "filtered_bystander"
	| "insufficient_audio"
	| "reconnecting";

export interface VoiceLockLiveSessionReadyEvent {
	type: "session.ready";
	session_id: string;
	live_session_id: string;
	sensitivity: string;
	heartbeat_interval_ms?: number;
	max_duration_secs?: number;
	resumed?: boolean;
}

export interface VoiceLockLiveStatusEvent {
	type: "status";
	state: VoiceLockLiveStatusCue;
	episode_id?: number | null;
	/**
	 * Additive turn-outcome hint. Present only on the daemon's own turn deadline
	 * (`status: listening` + `reason: "turn_timeout"`, `emit_turn_timeout`); an
	 * ordinary return to listening carries none, and older daemons omit it.
	 */
	reason?: string | null;
}

export interface VoiceLockLiveTranscriptAdmittedEvent {
	type: "transcript.admitted";
	segment_seq: number;
	episode_id?: number | null;
	text: string;
	path: string;
	admission?: unknown;
	speaker_isolation?: Record<string, unknown> | null;
}

export interface VoiceLockLiveTranscriptRefusedEvent {
	type: "transcript.refused";
	segment_seq?: number;
	episode_id?: number | null;
	status: number;
	code: string;
	text?: string | null;
}

export interface VoiceLockLiveReconnectingEvent {
	type: "session.reconnecting";
	reason?: string | null;
	close_code?: number | null;
	attempt?: number | null;
}

export interface VoiceLockLivePongEvent {
	type: "pong";
	ts_ms?: number | null;
}

export interface VoiceLockLiveSessionClosedEvent {
	type: "session.closed";
	reason?: string | null;
	close_code?: number | null;
	fallback?: "stage_a" | null;
}

/**
 * Who ended the session. `ComputerHostManager` needs it for one decision: a close
 * that neither this side nor the companion asked for (`"remote"`, e.g. the hub
 * closing `1000` at its maximum duration) leaves the companion's microphone
 * capturing with nobody consuming it, so it must be switched off explicitly.
 */
export type VoiceLockLiveCloseInitiator = "local" | "companion" | "remote";

export interface VoiceLockLiveClosedOutcome {
	closeCode: number;
	reason: string | null;
	fallbackToStageA: boolean;
	normal: boolean;
	initiator: VoiceLockLiveCloseInitiator;
}

/**
 * The ONE utterance the live bridge was still carrying when the live service
 * failed (e.g. `4503 upstream_error` while verifying). Handed to the host once
 * so the Stage A fallback can transcribe and admit the words the operator
 * already spoke instead of dropping them.
 */
export interface VoiceLockLiveInterruptedUtterance {
	/** Raw 16 kHz mono Int16 LE PCM of the interrupted utterance. */
	pcm: Uint8Array;
	sampleRateHz: number;
}

export interface VoiceLockLiveNoticeMapping {
	code: string;
	message: string;
	canOpenSettings: boolean;
	/** Settings panel the notice's action opens; `null` when there is nothing to change there. */
	settingsPanel: "voice" | "account" | null;
	/** `info` for a handoff the user caused elsewhere; everything else is a `warning`. */
	severity: "warning" | "info";
}

/**
 * Minimal WebSocket surface consumed by `VoiceLockLiveBridge`.
 * Compatible with Node 22+ / Electron 45 native `globalThis.WebSocket` and
 * lightweight test doubles without pulling in external npm packages.
 */
export interface VoiceLockLiveWebSocket {
	readonly readyState: number;
	send(data: string | Uint8Array): void;
	close(code?: number, reason?: string): void;
	addEventListener(
		type: "open",
		listener: () => void,
		options?: { once?: boolean },
	): void;
	addEventListener(
		type: "message",
		listener: (event: { data: unknown }) => void,
		options?: { once?: boolean },
	): void;
	addEventListener(
		type: "close",
		listener: (event: { code?: number; reason?: string }) => void,
		options?: { once?: boolean },
	): void;
	addEventListener(
		type: "error",
		listener: (event: unknown) => void,
		options?: { once?: boolean },
	): void;
}

export type VoiceLockLiveWebSocketFactory = (
	url: string,
	headers: Record<string, string>,
) => VoiceLockLiveWebSocket;

/**
 * Node / Electron undici WebSocket accepts `{ headers }` as its second argument
 * (non-standard WebSocketInit extension), allowing loopback Bearer auth without
 * adding `ws` to `package.json`.
 */
type NodeWebSocketCtor = new (
	url: string,
	init?: { headers?: Record<string, string> },
) => VoiceLockLiveWebSocket;

export function openDefaultLiveWebSocket(
	url: string,
	headers: Record<string, string>,
): VoiceLockLiveWebSocket {
	const Ctor = globalThis.WebSocket as unknown as NodeWebSocketCtor | undefined;
	if (typeof Ctor !== "function") {
		throw new Error("Native WebSocket is not available in this runtime.");
	}
	return new Ctor(url, { headers });
}

/** Convert an HTTP(S) daemon base URL into `ws(s)://<host>/v1/desktop/voice/live?session_id=...`. */
export function buildLiveVoiceWsUrl(
	daemonBaseUrl: string,
	sessionId: string,
): string {
	const trimmed = daemonBaseUrl.replace(TRAILING_SLASH_RE, "");
	let wsBase: string;
	if (trimmed.startsWith("https://")) {
		wsBase = `wss://${trimmed.slice("https://".length)}`;
	} else if (trimmed.startsWith("http://")) {
		wsBase = `ws://${trimmed.slice("http://".length)}`;
	} else if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) {
		wsBase = trimmed;
	} else {
		wsBase = `ws://${trimmed}`;
	}
	return `${wsBase}/v1/desktop/voice/live?session_id=${encodeURIComponent(sessionId)}`;
}

/** Strictly returns `true` ONLY for WS close code `4501`. */
export function isStageAFallbackCloseCode(closeCode: number): boolean {
	return closeCode === VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE;
}

/**
 * Map a fail-closed live WS close code + daemon reason token into a Voice Lock
 * notice. The renderer and the HUD both localize from `code`; `message` is only
 * the English fallback for a companion that predates `POST /voice/cue`.
 *
 * Copy rules: say what happened and what to do next, in the user's words. No
 * transport terms, and never the dictation sentence about "unfiltered dictation
 * inserted" (nothing is inserted in always-on listening; the microphone was
 * turned off). Every service-side failure shares one code, `live_unavailable`,
 * because the user's next step is the same for all of them: try again.
 */
export function mapLiveCloseToFailClosedNotice(
	closeCode: number,
	reason: string | null,
): VoiceLockLiveNoticeMapping {
	const token = (reason ?? "").trim();

	if (closeCode === 4402 || token === "insufficient_credits") {
		return {
			code: "insufficient_credits",
			message:
				"Listening was turned off because you're out of Radient credits. Add credits to turn it back on.", // i18n: ignore main-process HUD fallback, renderer and HUD localize by notice.code
			canOpenSettings: true,
			settingsPanel: "account",
			severity: "warning",
		};
	}

	if (
		token === "profile_deleted" ||
		token === "voice_profile_not_found" ||
		token === "voice_lock_not_configured" ||
		closeCode === 4404
	) {
		return {
			code: "voice_profile_not_found",
			message:
				"Voice Lock needs a calibrated voice profile. Calibrate your voice in Settings \u2192 Speech voicing.", // i18n: ignore main-process HUD fallback, renderer and HUD localize by notice.code
			canOpenSettings: true,
			settingsPanel: "voice",
			severity: "warning",
		};
	}

	if (token === "voice_profile_recalibration_required") {
		return {
			code: "voice_profile_recalibration_required",
			message:
				"Voice Lock needs a calibrated voice profile. Calibrate your voice in Settings \u2192 Speech voicing.", // i18n: ignore main-process HUD fallback, renderer and HUD localize by notice.code
			canOpenSettings: true,
			settingsPanel: "voice",
			severity: "warning",
		};
	}

	if (
		closeCode === 4403 ||
		token === "personal_auth_required" ||
		token === "account_deleted"
	) {
		return {
			code: "personal_auth_required",
			message:
				"Voice Lock requires a personal Radient sign-in. Sign in to Radient in Settings.", // i18n: ignore main-process HUD fallback, renderer and HUD localize by notice.code
			canOpenSettings: true,
			settingsPanel: "voice",
			severity: "warning",
		};
	}

	if (closeCode === 4429 || token === "stream_limit_reached") {
		return {
			code: "stream_limit_reached",
			message:
				"Voice Lock is already listening in two other windows or devices. Stop one of them, then try again.", // i18n: ignore main-process HUD fallback, renderer and HUD localize by notice.code
			canOpenSettings: false,
			settingsPanel: null,
			severity: "warning",
		};
	}

	if (token === "superseded") {
		return {
			code: "superseded",
			message: "Listening moved to another window, so it was turned off here.", // i18n: ignore main-process HUD fallback, renderer and HUD localize by notice.code
			canOpenSettings: false,
			settingsPanel: null,
			severity: "info",
		};
	}

	if (token === "voice_not_enabled" || token === "voice_capture_stale") {
		return {
			code: "voice_not_enabled",
			message: "Voice is no longer on for this conversation.", // i18n: ignore main-process HUD fallback, renderer and HUD localize by notice.code
			canOpenSettings: false,
			settingsPanel: null,
			severity: "warning",
		};
	}

	// Everything else is trouble on the service side (4503 isolation or upstream
	// failures, 4408 heartbeat timeout, 4400 protocol error, 4401 invalid ticket,
	// an abnormal 1006 drop, a refused handshake). Settings cannot fix any of them,
	// so the notice offers no settings action.
	return {
		code: "live_unavailable",
		message:
			"Voice Lock couldn't verify your voice, so listening stopped. Try again in a moment.", // i18n: ignore main-process HUD fallback, renderer and HUD localize by notice.code
		canOpenSettings: false,
		settingsPanel: null,
		severity: "warning",
	};
}

/**
 * Incremental zero-dependency parser for Swift companion `POST /voice/stream`
 * frames: `[1-byte type: 0x01|0x02|0x03][4-byte uint32 BE len][payload]`.
 */
export class VoiceStreamFrameDecoder {
	private pending: Uint8Array = new Uint8Array(0);

	push(chunk: Uint8Array): VoiceStreamFrame[] {
		if (chunk.byteLength === 0) {
			return [];
		}
		let buf: Uint8Array;
		if (this.pending.byteLength === 0) {
			buf = chunk;
		} else {
			buf = new Uint8Array(this.pending.byteLength + chunk.byteLength);
			buf.set(this.pending, 0);
			buf.set(chunk, this.pending.byteLength);
		}

		const frames: VoiceStreamFrame[] = [];
		const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
		let offset = 0;

		while (buf.byteLength - offset >= VOICE_STREAM_HEADER_BYTES) {
			const rawType = buf[offset];
			if (
				rawType !== VOICE_STREAM_FRAME_PCM16 &&
				rawType !== VOICE_STREAM_FRAME_SILENCE_GAP &&
				rawType !== VOICE_STREAM_FRAME_KEEPALIVE
			) {
				throw new Error(
					`Invalid /voice/stream frame type: 0x${rawType.toString(16)}`,
				);
			}
			const payloadLen = view.getUint32(offset + 1, false);
			if (payloadLen > VOICE_STREAM_MAX_PAYLOAD_BYTES) {
				throw new Error(
					`Oversized /voice/stream frame payload: ${payloadLen} bytes`,
				);
			}
			const frameBytes = VOICE_STREAM_HEADER_BYTES + payloadLen;
			if (buf.byteLength - offset < frameBytes) {
				break;
			}
			const payloadStart = offset + VOICE_STREAM_HEADER_BYTES;
			const payload = buf.slice(payloadStart, payloadStart + payloadLen);
			frames.push({ type: rawType, payload });
			offset += frameBytes;
		}

		this.pending =
			offset < buf.byteLength ? buf.slice(offset) : new Uint8Array(0);
		return frames;
	}

	reset(): void {
		this.pending = new Uint8Array(0);
	}
}

export interface VoiceLockLiveBridgeOptions {
	bindingId: string;
	sessionId: string;
	daemonBaseUrl: string;
	daemonToken: string;
	openCompanionStream: (signal: AbortSignal) => Promise<Response>;
	createWebSocket?: VoiceLockLiveWebSocketFactory;
	wsOpenTimeoutMs?: number;
	flushDrainMs?: number;
	onReady?: (event: VoiceLockLiveSessionReadyEvent) => void;
	onFirstAudio?: () => void;
	onFirstGap?: () => void;
	onStatus?: (event: VoiceLockLiveStatusEvent) => void;
	onTranscriptAdmitted?: (event: VoiceLockLiveTranscriptAdmittedEvent) => void;
	onTranscriptRefused?: (event: VoiceLockLiveTranscriptRefusedEvent) => void;
	onReconnecting?: (event: VoiceLockLiveReconnectingEvent) => void;
	/** Called ONCE when the live session terminates (normal, authorized Stage A fallback, or fail-closed). */
	onClosed?: (outcome: VoiceLockLiveClosedOutcome) => void;
	log?: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string, err?: unknown) => void;
	};
}

export type VoiceLockLiveStartResult =
	| { ok: true }
	| { ok: false; outcome: VoiceLockLiveClosedOutcome }
	| {
			ok: false;
			companionError: { code: string; message: string; httpStatus?: number };
	  };

const WS_OPEN = 1;
const WS_CONNECTING = 0;

/**
 * Owns ONE live loopback bridge between Swift `POST /voice/stream` and
 * `local-operator` `WS /v1/desktop/voice/live`.
 */
export class VoiceLockLiveBridge {
	readonly bindingId: string;
	readonly sessionId: string;

	private readonly daemonBaseUrl: string;
	private readonly daemonToken: string;
	private readonly openCompanionStream: (
		signal: AbortSignal,
	) => Promise<Response>;
	private readonly createWebSocket: VoiceLockLiveWebSocketFactory;
	private readonly wsOpenTimeoutMs: number;
	private readonly defaultFlushDrainMs: number;
	private readonly onReady?: (event: VoiceLockLiveSessionReadyEvent) => void;
	private onFirstAudio?: () => void;
	private onFirstGap?: () => void;
	private readonly onStatus?: (event: VoiceLockLiveStatusEvent) => void;
	private readonly onTranscriptAdmitted?: (
		event: VoiceLockLiveTranscriptAdmittedEvent,
	) => void;
	private readonly onTranscriptRefused?: (
		event: VoiceLockLiveTranscriptRefusedEvent,
	) => void;
	private readonly onReconnecting?: (
		event: VoiceLockLiveReconnectingEvent,
	) => void;
	private readonly onClosed?: (outcome: VoiceLockLiveClosedOutcome) => void;
	private readonly log: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string, err?: unknown) => void;
	};

	private ws: VoiceLockLiveWebSocket | null = null;
	private streamController: AbortController | null = null;
	private streamPumpPromise: Promise<void> | null = null;
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private lastSentOffset: bigint | null = null;
	/** Set once by whichever side ends the session first; `null` means the daemon did. */
	private closeInitiator: "local" | "companion" | null = null;
	/** The user abandoned the utterance: end without `session.flush`. */
	private discardRequested = false;
	private cancelDrain: (() => void) | null = null;
	private lastSessionClosed: {
		reason: string | null;
		closeCode: number | null;
		fallback: "stage_a" | null;
	} | null = null;
	private liveSessionId: string | null = null;
	/**
	 * Rolling PCM window of Hop 1 audio, capped to one utterance (plus pre-roll).
	 * `utteranceOnsetBytes` is the cumulative byte count where the in-flight
	 * utterance began (`null` between utterances, i.e. nothing to recover).
	 */
	private pcmWindow: Uint8Array[] = [];
	private pcmWindowBytes = 0;
	private pcmTotalBytes = 0;
	private utteranceOnsetBytes: number | null = null;
	private lastStatusCue: VoiceLockLiveStatusCue | null = null;
	private lastPongAtMs: number | null = null;
	private lastCompanionKeepaliveAtMs: number | null = null;
	private stopping = false;
	private closedNotified = false;
	private settledOutcome: VoiceLockLiveClosedOutcome | null = null;
	private closedResolve:
		| ((outcome: VoiceLockLiveClosedOutcome) => void)
		| null = null;
	private readonly closedPromise: Promise<VoiceLockLiveClosedOutcome>;

	constructor(options: VoiceLockLiveBridgeOptions) {
		this.bindingId = options.bindingId;
		this.sessionId = options.sessionId;
		this.daemonBaseUrl = options.daemonBaseUrl;
		this.daemonToken = options.daemonToken;
		this.openCompanionStream = options.openCompanionStream;
		this.createWebSocket = options.createWebSocket ?? openDefaultLiveWebSocket;
		this.wsOpenTimeoutMs =
			options.wsOpenTimeoutMs ?? DEFAULT_WS_OPEN_TIMEOUT_MS;
		this.defaultFlushDrainMs = options.flushDrainMs ?? DEFAULT_FLUSH_DRAIN_MS;
		this.onReady = options.onReady;
		this.onFirstAudio = options.onFirstAudio;
		this.onFirstGap = options.onFirstGap;
		this.onStatus = options.onStatus;
		this.onTranscriptAdmitted = options.onTranscriptAdmitted;
		this.onTranscriptRefused = options.onTranscriptRefused;
		this.onReconnecting = options.onReconnecting;
		this.onClosed = options.onClosed;
		this.log = options.log ?? {
			info: () => {},
			warn: () => {},
			error: () => {},
		};
		this.closedPromise = new Promise<VoiceLockLiveClosedOutcome>((resolve) => {
			this.closedResolve = resolve;
		});
	}

	get isClosed(): boolean {
		return this.closedNotified;
	}

	get currentLiveSessionId(): string | null {
		return this.liveSessionId;
	}

	get currentStatusCue(): VoiceLockLiveStatusCue | null {
		return this.lastStatusCue;
	}

	get lastPongMs(): number | null {
		return this.lastPongAtMs;
	}

	get lastKeepaliveMs(): number | null {
		return this.lastCompanionKeepaliveAtMs;
	}

	/**
	 * Opens the daemon WS first, then opens Swift `POST /voice/stream` and starts
	 * forwarding frames. If the daemon refuses or immediately closes (`4501` or
	 * fail-closed error) before stream startup finishes, returns that outcome
	 * cleanly so `toggleVoice` can react immediately without leaving a dangling mic.
	 */
	async start(): Promise<VoiceLockLiveStartResult> {
		const wsUrl = buildLiveVoiceWsUrl(this.daemonBaseUrl, this.sessionId);
		let ws: VoiceLockLiveWebSocket;
		try {
			ws = this.createWebSocket(wsUrl, {
				Authorization: `Bearer ${this.daemonToken}`,
			});
		} catch (error) {
			const outcome = this.finalizeClosed(
				1006,
				error instanceof Error ? error.message : String(error),
			);
			return { ok: false, outcome };
		}
		this.ws = ws;

		// Attach ALL listeners synchronously before awaiting open so an immediate
		// server frame (`session.ready` or `session.closed` 4501) is never missed.
		let opened = false;
		const openResult = await new Promise<
			{ ok: true } | { ok: false; outcome: VoiceLockLiveClosedOutcome }
		>((resolve) => {
			let settled = false;
			const settle = (
				result:
					| { ok: true }
					| { ok: false; outcome: VoiceLockLiveClosedOutcome },
			) => {
				if (settled) return;
				settled = true;
				clearTimeout(openTimer);
				resolve(result);
			};

			const openTimer = setTimeout(() => {
				if (ws.readyState === WS_CONNECTING) {
					try {
						ws.close();
					} catch {
						// Ignore close race on timed-out handshake.
					}
				}
				settle({
					ok: false,
					outcome: this.finalizeClosed(4408, "heartbeat_timeout"),
				});
			}, this.wsOpenTimeoutMs);
			openTimer.unref?.();

			// If stop() runs concurrently while the WS handshake is still CONNECTING,
			// settle start() promptly with the normal close outcome rather than waiting
			// for the handshake timeout or a synthetic 1006 transport drop.
			void this.closedPromise.then((outcome) => {
				settle({ ok: false, outcome });
			});

			ws.addEventListener(
				"open",
				() => {
					if (this.closedNotified || this.stopping) {
						return;
					}
					opened = true;
					this.armPingTimer(DEFAULT_HEARTBEAT_INTERVAL_MS);
					settle({ ok: true });
				},
				{ once: true },
			);

			ws.addEventListener("message", (event) => {
				this.handleDaemonMessage(event.data);
			});

			ws.addEventListener("error", () => {
				// Node/WHATWG WebSocket fires `error` immediately before `close` (often 1006).
				// Wait for `close` unless we haven't opened yet and close doesn't follow promptly.
				// A user stop during the handshake closes the socket on purpose; that is
				// not an error worth a warning.
				if (!opened && !this.closedNotified && !this.stopping) {
					this.log.warn("[computer] live voice WS error during handshake");
				}
			});

			ws.addEventListener(
				"close",
				(event) => {
					const rawCode =
						typeof event.code === "number" && event.code > 0
							? event.code
							: 1006;
					const rawReason =
						typeof event.reason === "string" && event.reason.length > 0
							? event.reason
							: null;
					const outcome = this.finalizeClosed(rawCode, rawReason);
					settle({ ok: false, outcome });
				},
				{ once: true },
			);
		});

		if (!openResult.ok) {
			return openResult;
		}
		if (this.closedNotified || this.stopping) {
			const outcome = await this.closedPromise;
			return { ok: false, outcome };
		}

		const streamController = new AbortController();
		this.streamController = streamController;
		let response: Response;
		try {
			response = await this.openCompanionStream(streamController.signal);
		} catch (error) {
			this.streamController = null;
			if (this.closedNotified || this.stopping) {
				const outcome = await this.closedPromise;
				return { ok: false, outcome };
			}
			this.closeInitiator ??= "companion";
			this.stopping = true;
			this.clearPingTimer();
			this.closeWsQuietly(
				VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE,
				"companion_failed",
			);
			this.finalizeClosed(
				VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE,
				"companion_failed",
			);
			const rawMessage = error instanceof Error ? error.message : String(error);
			const colonIdx = rawMessage.indexOf(": ");
			const prefixCode =
				colonIdx > 0 && ERROR_CODE_PREFIX_RE.test(rawMessage.slice(0, colonIdx))
					? rawMessage.slice(0, colonIdx)
					: null;
			return {
				ok: false,
				companionError: {
					code: prefixCode ?? "host_unavailable",
					message: prefixCode ? rawMessage.slice(colonIdx + 2) : rawMessage,
				},
			};
		}

		if (this.closedNotified || this.stopping) {
			streamController.abort();
			try {
				await response.body?.cancel();
			} catch {
				// Ignore body cancel errors on early shutdown.
			}
			const outcome = await this.closedPromise;
			return { ok: false, outcome };
		}

		if (!response.ok || !response.body) {
			const payload = (await response.json().catch(() => ({}))) as {
				error?: { code?: string; message?: string };
			};
			this.closeInitiator ??= "companion";
			this.stopping = true;
			this.clearPingTimer();
			this.closeWsQuietly(
				VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE,
				"companion_refused",
			);
			this.finalizeClosed(
				VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE,
				"companion_refused",
			);
			return {
				ok: false,
				companionError: {
					code:
						payload.error?.code ??
						(response.ok ? "voice_stream_failed" : `http_${response.status}`),
					message:
						payload.error?.message ??
						`Companion /voice/stream returned HTTP ${response.status}`, // i18n: ignore main-process diagnostic
					httpStatus: response.status,
				},
			};
		}

		this.streamPumpPromise = this.pumpCompanionStream(
			response.body,
			streamController.signal,
		);
		return { ok: true };
	}

	/**
	 * Cleanly stops the live bridge.
	 *
	 * Ordering when `disableCompanion` is supplied (user toggled Continuous Listening off):
	 * 1. Disable companion first so Swift flushes the final buffered PCM tail onto `/voice/stream`
	 *    and sends the HTTP chunked EOF terminator `0\r\n\r\n`.
	 * 2. Wait briefly (bounded) for the stream reader to finish forwarding that tail over WS.
	 * 3. Send `{"type":"session.flush"}` on WS so the daemon commits any open burst.
	 * 4. Wait briefly (bounded) for final `transcript.admitted`/`transcript.refused`/`session.closed`,
	 *    then close WS `1000`.
	 */
	async stop(options: {
		flush: boolean;
		flushDrainMs?: number;
		disableCompanion?: () => Promise<void>;
	}): Promise<void> {
		if (!options.flush) this.requestDiscard();
		if (this.stopping) {
			// A second stop must not wait behind a companion disable or a flush drain.
			if (!options.flush && !this.closedNotified) this.stopNow();
			await this.closedPromise.catch(() => {});
			return;
		}
		this.closeInitiator ??= "local";
		this.stopping = true;
		this.clearPingTimer();

		const drainMs = Math.max(
			0,
			options.flushDrainMs ?? this.defaultFlushDrainMs,
		);

		if (options.disableCompanion) {
			await options.disableCompanion().catch(() => {});
			if (this.streamPumpPromise) {
				await Promise.race([
					this.streamPumpPromise.catch(() => {}),
					delayMs(Math.min(500, Math.max(50, drainMs))),
				]);
			}
		}

		this.streamController?.abort();

		// Re-read `discardRequested` here, not only at the call: the companion's
		// `stream.discard` marker can arrive during the pump wait above, after this
		// stop was asked to flush.
		if (
			options.flush &&
			!this.discardRequested &&
			this.ws &&
			this.ws.readyState === WS_OPEN
		) {
			try {
				this.ws.send(JSON.stringify({ type: "session.flush" }));
			} catch {
				// Socket may already be closing.
			}
			if (drainMs > 0 && !this.closedNotified) {
				const drainCancelled = new Promise<void>((resolve) => {
					this.cancelDrain = resolve;
				});
				await Promise.race([
					this.closedPromise,
					delayMs(drainMs),
					drainCancelled,
				]);
				this.cancelDrain = null;
			}
		}

		this.closeWsQuietly(VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE, "normal");
		this.finalizeClosed(VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE, "normal");
		await this.streamPumpPromise?.catch(() => {});
	}

	/**
	 * Marks the in-flight utterance as abandoned so the session ends without
	 * `session.flush`. Called for the companion's in-band `stream.discard` marker
	 * and for a `direct_cancel` that means "drop it" (Esc, HUD dismissed).
	 */
	requestDiscard(): void {
		this.discardRequested = true;
		this.cancelDrain?.();
		this.streamController?.abort();
		this.clearUtteranceAudio();
	}

	/**
	 * The utterance the live service dropped mid-sentence, taken at most once.
	 *
	 * `null` between utterances, after a verdict (the words were already
	 * admitted, refused, filtered or timed out), and after the host took it. The
	 * returned PCM is a copy; the bridge's window is scrubbed as it is handed over.
	 */
	takeInterruptedUtteranceAudio(): VoiceLockLiveInterruptedUtterance | null {
		if (this.utteranceOnsetBytes === null || this.pcmWindowBytes === 0) {
			this.clearUtteranceAudio();
			return null;
		}
		const retainedFrom = this.pcmTotalBytes - this.pcmWindowBytes;
		const startOffset = Math.min(
			this.pcmWindowBytes,
			Math.max(0, this.utteranceOnsetBytes - retainedFrom),
		);
		const pcm = new Uint8Array(this.pcmWindowBytes - startOffset);
		let written = 0;
		let skipped = 0;
		for (const chunk of this.pcmWindow) {
			if (skipped + chunk.byteLength <= startOffset) {
				skipped += chunk.byteLength;
				continue;
			}
			const from = skipped < startOffset ? startOffset - skipped : 0;
			const slice = chunk.subarray(from);
			pcm.set(slice, written);
			written += slice.byteLength;
			skipped += chunk.byteLength;
		}
		this.clearUtteranceAudio();
		return { pcm, sampleRateHz: VOICE_STREAM_PCM_SAMPLE_RATE_HZ };
	}

	/** Drops the held utterance audio (and its pre-roll) from memory. */
	private clearUtteranceAudio(): void {
		// Window and counters drop together so a stale byte offset can never
		// index into the next utterance's audio.
		this.pcmWindow = [];
		this.pcmWindowBytes = 0;
		this.pcmTotalBytes = 0;
		this.utteranceOnsetBytes = null;
	}

	/**
	 * Appends forwarded PCM to the rolling window and keeps it bounded: one
	 * utterance (12 s) while an utterance is in flight, else only the pre-roll.
	 * Memory only — the window is scrubbed at the utterance's verdict and never
	 * leaves the process except as the Stage A replay of that one utterance.
	 */
	private appendUtteranceAudio(pcm: Uint8Array): void {
		if (pcm.byteLength === 0) return;
		this.pcmWindow.push(pcm);
		this.pcmWindowBytes += pcm.byteLength;
		this.pcmTotalBytes += pcm.byteLength;
		const maxWindow =
			this.utteranceOnsetBytes === null
				? VOICE_LOCK_LIVE_UTTERANCE_PREROLL_BYTES
				: VOICE_LOCK_LIVE_UTTERANCE_MAX_BYTES;
		let excess = this.pcmWindowBytes - maxWindow;
		while (excess > 0 && this.pcmWindow.length > 0) {
			const head = this.pcmWindow[0];
			if (head.byteLength <= excess) {
				this.pcmWindow.shift();
				this.pcmWindowBytes -= head.byteLength;
				excess -= head.byteLength;
			} else {
				this.pcmWindow[0] = head.subarray(excess);
				this.pcmWindowBytes -= excess;
				excess = 0;
			}
		}
	}

	/**
	 * Marks the start of an in-flight utterance, keeping a short pre-roll.
	 * Idempotent: a repeated `speech_detected`/`verifying` for the same episode
	 * must not move the onset forward and drop the head of the utterance.
	 */
	private startUtteranceAudio(): void {
		if (this.utteranceOnsetBytes !== null) return;
		this.utteranceOnsetBytes =
			this.pcmTotalBytes - VOICE_LOCK_LIVE_UTTERANCE_PREROLL_BYTES;
	}

	/** Synchronous teardown for `process.on("exit")`. */
	stopNow(): void {
		this.closeInitiator ??= "local";
		this.stopping = true;
		this.clearPingTimer();
		this.streamController?.abort();
		this.clearUtteranceAudio();
		this.closeWsQuietly(VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE, "normal");
		this.finalizeClosed(VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE, "normal");
	}

	private async pumpCompanionStream(
		body: ReadableStream<Uint8Array>,
		signal: AbortSignal,
	): Promise<void> {
		const reader = body.getReader();
		const decoder = new VoiceStreamFrameDecoder();
		const textDecoder = new TextDecoder();
		let cleanEof = false;

		try {
			while (!signal.aborted && !this.closedNotified) {
				const { done, value } = await reader.read();
				if (done) {
					cleanEof = true;
					break;
				}
				if (!value || value.byteLength === 0) continue;
				const frames = decoder.push(value);
				for (const frame of frames) {
					if (this.closedNotified || this.discardRequested || signal.aborted)
						break;
					this.forwardCompanionFrame(frame, textDecoder);
				}
			}
		} catch {
			if (!signal.aborted && !this.stopping && !this.closedNotified) {
				this.log.warn("[computer] /voice/stream reader ended with error");
			}
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// Reader already released.
			}
		}

		// If the companion cleanly ended the stream on its own (e.g. user clicked Stop or ESC
		// directly on the native macOS Pill HUD), flush and close the daemon WS cleanly so
		// billing settles promptly without leaving a dangling socket.
		//
		// Unless the companion marked the utterance as abandoned (`stream.discard`: the
		// user pressed Esc or Stop, or dismissed the HUD). Then the session ends with no
		// `session.flush`, so the half sentence is dropped instead of becoming a turn.
		if (cleanEof && !this.stopping && !this.closedNotified) {
			this.closeInitiator ??= "companion";
			void this.stop({
				flush: !this.discardRequested,
				flushDrainMs: this.defaultFlushDrainMs,
			});
			return;
		}

		// On unexpected /voice/stream read/decode errors or abrupt companion TCP drops:
		// cancel any remaining body, stop keepalive pings, and close the daemon WS so the
		// hub releases the live-stream slot/billing reservation immediately; ComputerHostManager
		// will fail open to Stage A (or tear down silently if the companion is gone).
		if (
			!cleanEof &&
			!signal.aborted &&
			!this.stopping &&
			!this.closedNotified
		) {
			void body.cancel().catch(() => {});
			this.closeInitiator ??= "companion";
			this.clearPingTimer();
			this.closeWsQuietly(
				VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE,
				"companion_stream_error",
			);
			this.finalizeClosed(1006, "companion_stream_error");
		}
	}

	private forwardCompanionFrame(
		frame: VoiceStreamFrame,
		textDecoder: TextDecoder,
	): void {
		const ws = this.ws;
		if (!ws || ws.readyState !== WS_OPEN || this.closedNotified) {
			return;
		}

		if (frame.type === VOICE_STREAM_FRAME_KEEPALIVE) {
			this.lastCompanionKeepaliveAtMs = Date.now();
			// Type 0x03 is loopback control and is never forwarded. Besides liveness it
			// carries `stream.discard`, written by the companion immediately before EOF
			// when the user abandons what they were saying. It travels in-band because
			// the matching `direct_cancel` uses a separate long-poll and can arrive after
			// the EOF, which is too late to stop the flush.
			if (frame.payload.byteLength > 0 && frame.payload.byteLength <= 256) {
				try {
					const control = JSON.parse(textDecoder.decode(frame.payload)) as {
						type?: unknown;
						reason?: unknown;
					};
					if (control?.type === "stream.discard") {
						// This marker, not a later EOF or long-poll, is the discard boundary.
						// Even a trailing frame in this same read must never leave Desktop.
						this.closeInitiator ??= "companion";
						this.requestDiscard();
						if (control.reason === "input_failed" && !this.stopping) {
							// A device failure is not a deliberate end-of-speech. Close
							// without session.flush, even when EOF follows in this read.
							this.finalizeClosed(1006, "input_failed");
							this.closeWsQuietly(
								VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE,
								"input_failed",
							);
						} else {
							this.stopNow();
						}
					}
				} catch {
					// A malformed keepalive is still only a keepalive.
				}
			}
			return;
		}

		if (frame.type === VOICE_STREAM_FRAME_PCM16) {
			const payload = frame.payload;
			const pcmLen = payload.byteLength - VOICE_STREAM_OFFSET_BYTES;
			if (
				pcmLen < 2 ||
				pcmLen % 2 !== 0 ||
				pcmLen > VOICE_STREAM_MAX_PCM_BYTES
			) {
				this.log.warn(
					`[computer] dropping malformed PCM frame from /voice/stream (len=${payload.byteLength})`,
				);
				return;
			}
			const view = new DataView(
				payload.buffer,
				payload.byteOffset,
				payload.byteLength,
			);
			const sampleOffset = view.getBigUint64(0, true);
			if (this.lastSentOffset !== null && sampleOffset < this.lastSentOffset) {
				this.log.warn(
					`[computer] dropping non-monotonic PCM frame (offset=${sampleOffset}, last=${this.lastSentOffset})`,
				);
				return;
			}
			this.lastSentOffset = sampleOffset;
			try {
				ws.send(payload);
				// `payload` is [8-byte sample offset][pcm16le]; only the samples are
				// the utterance. Held while an utterance is in flight so a live
				// failure mid-sentence can replay those words to Stage A.
				this.appendUtteranceAudio(payload.subarray(VOICE_STREAM_OFFSET_BYTES));
				this.onFirstAudio?.();
				this.onFirstAudio = undefined;
			} catch {
				this.log.warn("[computer] failed forwarding PCM frame to daemon WS");
			}
			return;
		}

		if (frame.type === VOICE_STREAM_FRAME_SILENCE_GAP) {
			const rawJson = textDecoder.decode(frame.payload);
			let parsed: {
				type?: unknown;
				duration_ms?: unknown;
				pcm_offset_samples?: unknown;
			};
			try {
				parsed = JSON.parse(rawJson) as typeof parsed;
			} catch {
				this.log.warn(
					"[computer] dropping malformed JSON silence_gap frame from /voice/stream",
				);
				return;
			}
			if (
				parsed.type !== "audio.silence_gap" ||
				typeof parsed.duration_ms !== "number" ||
				!Number.isFinite(parsed.duration_ms) ||
				parsed.duration_ms <= 0 ||
				typeof parsed.pcm_offset_samples !== "number" ||
				!Number.isFinite(parsed.pcm_offset_samples) ||
				parsed.pcm_offset_samples < 0
			) {
				return;
			}
			const gapOffset = BigInt(Math.trunc(parsed.pcm_offset_samples));
			if (this.lastSentOffset !== null && gapOffset < this.lastSentOffset) {
				this.log.warn(
					`[computer] dropping non-monotonic silence_gap (offset=${gapOffset}, last=${this.lastSentOffset})`,
				);
				return;
			}
			this.lastSentOffset = gapOffset;
			try {
				ws.send(
					JSON.stringify({
						type: "audio.silence_gap",
						duration_ms: parsed.duration_ms,
						pcm_offset_samples: Math.trunc(parsed.pcm_offset_samples),
					}),
				);
				this.onFirstGap?.();
				this.onFirstGap = undefined;
			} catch {
				this.log.warn("[computer] failed forwarding silence_gap to daemon WS");
			}
		}
	}

	private handleDaemonMessage(raw: unknown): void {
		// Only an intentional flush may still deliver a tail. WS messages can
		// already be queued locally when Stop/Hide aborts the HTTP capture.
		if (this.discardRequested || this.closedNotified) return;
		if (this.lastSessionClosed) {
			// There is no valid message after a terminal verdict. In particular,
			// a second close frame must never override a refusal or grant fallback.
			this.lastSessionClosed.fallback = null;
			return;
		}
		let text: string;
		if (typeof raw === "string") {
			text = raw;
		} else if (raw instanceof ArrayBuffer) {
			text = new TextDecoder().decode(new Uint8Array(raw));
		} else if (ArrayBuffer.isView(raw)) {
			text = new TextDecoder().decode(
				new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
			);
		} else {
			return;
		}

		let parsed: Record<string, unknown>;
		try {
			const val = JSON.parse(text);
			if (!val || typeof val !== "object" || Array.isArray(val)) return;
			parsed = val as Record<string, unknown>;
		} catch {
			return;
		}

		const type = typeof parsed.type === "string" ? parsed.type : "";
		switch (type) {
			case "session.ready": {
				const readySessionId =
					typeof parsed.session_id === "string" ? parsed.session_id.trim() : "";
				if (!readySessionId || readySessionId !== this.sessionId) {
					this.log.warn(
						"[computer] voice_lock_live session.ready session_id mismatch",
					);
					this.closeWsQuietly(4409, "session_mismatch");
					this.finalizeClosed(4409, "session_mismatch");
					return;
				}
				const ready: VoiceLockLiveSessionReadyEvent = {
					type: "session.ready",
					session_id: readySessionId,
					live_session_id: String(parsed.live_session_id ?? ""),
					sensitivity: String(parsed.sensitivity ?? "standard"),
					heartbeat_interval_ms:
						typeof parsed.heartbeat_interval_ms === "number"
							? parsed.heartbeat_interval_ms
							: undefined,
					max_duration_secs:
						typeof parsed.max_duration_secs === "number"
							? parsed.max_duration_secs
							: undefined,
					resumed: Boolean(parsed.resumed),
				};
				this.liveSessionId = ready.live_session_id || null;
				this.lastStatusCue = "listening";
				// A resumed `session.ready` continues the same live turn, so an
				// in-flight utterance stays held for a possible later fallback. A
				// fresh (non-resumed) session has no inherited utterance.
				if (!ready.resumed) this.clearUtteranceAudio();
				if (
					ready.heartbeat_interval_ms &&
					Number.isFinite(ready.heartbeat_interval_ms) &&
					ready.heartbeat_interval_ms >= 5_000
				) {
					this.armPingTimer(ready.heartbeat_interval_ms);
				}
				this.onReady?.(ready);
				return;
			}
			case "status": {
				const state = parsed.state;
				if (
					state !== "listening" &&
					state !== "speech_detected" &&
					state !== "verifying" &&
					state !== "filtered_bystander" &&
					state !== "insufficient_audio"
				) {
					return;
				}
				this.lastStatusCue = state;
				const reason =
					typeof parsed.reason === "string" && parsed.reason.trim()
						? parsed.reason.trim()
						: null;
				// The utterance window follows the same cues the Pill shows: it starts
				// at speech onset and is dropped at the verdict that ends the check.
				// A mid-utterance live failure leaves it in hand (`fallbackToStageA`)
				// for the host to replay; every verdict clears it.
				if (state === "speech_detected" || state === "verifying") {
					this.startUtteranceAudio();
				} else {
					this.clearUtteranceAudio();
				}
				this.onStatus?.({
					type: "status",
					state,
					episode_id:
						typeof parsed.episode_id === "number" ? parsed.episode_id : null,
					...(reason ? { reason } : {}),
				});
				return;
			}
			case "transcript.admitted": {
				this.clearUtteranceAudio();
				const admittedText = typeof parsed.text === "string" ? parsed.text : "";
				const speakerIsolation =
					parsed.speaker_isolation &&
					typeof parsed.speaker_isolation === "object" &&
					!Array.isArray(parsed.speaker_isolation)
						? (parsed.speaker_isolation as Record<string, unknown>)
						: null;
				this.onTranscriptAdmitted?.({
					type: "transcript.admitted",
					segment_seq:
						typeof parsed.segment_seq === "number" ? parsed.segment_seq : 0,
					episode_id:
						typeof parsed.episode_id === "number" ? parsed.episode_id : null,
					text: admittedText,
					path:
						typeof parsed.path === "string"
							? parsed.path
							: "radient_voice_lock_live",
					admission: parsed.admission,
					speaker_isolation: speakerIsolation,
				});
				return;
			}
			case "transcript.refused": {
				this.clearUtteranceAudio();
				this.onTranscriptRefused?.({
					type: "transcript.refused",
					segment_seq:
						typeof parsed.segment_seq === "number"
							? parsed.segment_seq
							: undefined,
					episode_id:
						typeof parsed.episode_id === "number" ? parsed.episode_id : null,
					status: typeof parsed.status === "number" ? parsed.status : 409,
					code:
						typeof parsed.code === "string" && parsed.code.trim().length > 0
							? parsed.code.trim()
							: "admission_failed",
					text: typeof parsed.text === "string" ? parsed.text : null,
				});
				return;
			}
			case "session.reconnecting": {
				this.onReconnecting?.({
					type: "session.reconnecting",
					reason: typeof parsed.reason === "string" ? parsed.reason : null,
					close_code:
						typeof parsed.close_code === "number" ? parsed.close_code : null,
					attempt: typeof parsed.attempt === "number" ? parsed.attempt : null,
				});
				return;
			}
			case "pong": {
				this.lastPongAtMs = Date.now();
				return;
			}
			case "session.closed": {
				const closeCode =
					typeof parsed.close_code === "number" ? parsed.close_code : null;
				const reason = typeof parsed.reason === "string" ? parsed.reason : null;
				const fallback =
					parsed.fallback === "stage_a" &&
					(parsed.reason == null || typeof parsed.reason === "string")
						? ("stage_a" as const)
						: null;
				this.lastSessionClosed = { reason, closeCode, fallback };
				return;
			}
			default:
				return;
		}
	}

	private armPingTimer(intervalMs: number): void {
		this.clearPingTimer();
		const bounded = Math.max(5_000, Math.min(60_000, Math.round(intervalMs)));
		this.pingTimer = setInterval(() => {
			if (this.closedNotified || this.stopping) {
				this.clearPingTimer();
				return;
			}
			if (this.ws && this.ws.readyState === WS_OPEN) {
				try {
					this.ws.send(JSON.stringify({ type: "ping", ts_ms: Date.now() }));
				} catch {
					// Ignore send error; close event will handle teardown.
				}
			}
		}, bounded);
		this.pingTimer.unref?.();
	}

	private clearPingTimer(): void {
		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = null;
		}
	}

	private closeWsQuietly(code: number, reason: string): void {
		const ws = this.ws;
		if (!ws) return;
		if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) {
			try {
				ws.close(code, reason);
			} catch {
				// Already closed/closing.
			}
		}
	}

	private finalizeClosed(
		rawCloseCode: number,
		reason: string | null,
	): VoiceLockLiveClosedOutcome {
		if (this.closedNotified && this.settledOutcome) {
			return this.settledOutcome;
		}
		this.closedNotified = true;
		this.clearPingTimer();
		this.streamController?.abort();

		// Prefer the authoritative WS close code; use session.closed.close_code ONLY
		// when the transport reports 1005 (no status received) or 1006 (abnormal drop)
		// right after the daemon already delivered its structured session.closed frame.
		const effectiveCode =
			(rawCloseCode === 1005 || rawCloseCode === 1006) &&
			this.lastSessionClosed?.closeCode
				? this.lastSessionClosed.closeCode
				: rawCloseCode;
		const effectiveReason = this.lastSessionClosed?.reason ?? reason;
		const normal =
			this.stopping || effectiveCode === VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE;
		// Voice Lock fails open silently: every live-service or Voice Lock error
		// switches cleanly to Stage A continuous listening. Only normal stops,
		// companion mic hardware failures, superseded sessions, or voice-disabled
		// sessions tear down capture without falling back.
		const normalizedReason = effectiveReason?.trim() ?? "";
		const isNonVoiceLockEnd =
			normal ||
			(this.closeInitiator === "companion" &&
				normalizedReason === "input_failed") ||
			NON_VOICE_LOCK_END_REASONS.has(normalizedReason);
		const fallbackToStageA = !isNonVoiceLockEnd;

		const outcome: VoiceLockLiveClosedOutcome = {
			closeCode: effectiveCode,
			reason: effectiveReason,
			fallbackToStageA,
			normal,
			initiator: this.closeInitiator ?? "remote",
		};
		// Only a fall-through to Stage A can still use the in-flight utterance
		// audio; a normal stop, discard or hardware failure scrubs it here.
		if (!fallbackToStageA) this.clearUtteranceAudio();
		this.settledOutcome = outcome;
		this.closedResolve?.(outcome);
		try {
			this.onClosed?.(outcome);
		} catch {
			// Callback error must never break teardown.
		}
		return outcome;
	}
}

function delayMs(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}
