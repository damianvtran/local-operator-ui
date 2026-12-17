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
 * CRITICAL FAIL-CLOSED INVARIANT:
 * - WS close code `4501` (`live_transcription_disabled` / `live_disabled_locally`)
 *   is the ONLY close code after which Electron main may fall back to Stage A
 *   `POST /v1/desktop/voice/utterance`.
 * - Every other error close code (`4400`, `4401`, `4402`, `4403`, `4404`, `4408`,
 *   `4409`, `4429`, `4503`, abnormal `1006`, handshake refusal) MUST fail closed
 *   without falling forward to unfiltered STT, Stage A, or an infinite retry loop.
 */

export const VOICE_STREAM_FRAME_PCM16 = 0x01;
export const VOICE_STREAM_FRAME_SILENCE_GAP = 0x02;
export const VOICE_STREAM_FRAME_KEEPALIVE = 0x03;

export const VOICE_STREAM_HEADER_BYTES = 5;
export const VOICE_STREAM_OFFSET_BYTES = 8;
export const VOICE_STREAM_MAX_PCM_BYTES = 65_536;
export const VOICE_STREAM_MAX_PAYLOAD_BYTES =
	VOICE_STREAM_OFFSET_BYTES + VOICE_STREAM_MAX_PCM_BYTES;

/** Clean user-initiated shutdown close code. */
export const VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE = 1000;
/**
 * THE ONLY close code after which Electron main may fall back to Stage A
 * `POST /v1/desktop/voice/utterance` (daemon contract `desktop_voice.py:155-157`).
 */
export const VOICE_LOCK_LIVE_STAGE_A_FALLBACK_CODE = 4501;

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
	| "insufficient_audio";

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

export interface VoiceLockLiveClosedOutcome {
	closeCode: number;
	reason: string | null;
	fallbackToStageA: boolean;
	normal: boolean;
}

export interface VoiceLockLiveNoticeMapping {
	code: string;
	message: string;
	canOpenSettings: boolean;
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
 * Map a fail-closed live WS close code + daemon reason token into a structured
 * Voice Lock notice (`code` for renderer localization + concise single-line
 * HUD fallback, never raw JSON).
 */
export function mapLiveCloseToFailClosedNotice(
	closeCode: number,
	reason: string | null,
): VoiceLockLiveNoticeMapping {
	const token = (reason ?? "").trim();

	if (closeCode === 4402 || token === "insufficient_credits") {
		return {
			code: "insufficient_credits",
			message: "Voice Lock paused — insufficient Radient credits.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: true,
		};
	}

	if (token === "profile_deleted" || token === "voice_profile_not_found") {
		return {
			code: "voice_profile_not_found",
			message: "Voice Lock requires calibration in Settings › Speech.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: true,
		};
	}

	if (token === "voice_profile_recalibration_required") {
		return {
			code: "voice_profile_recalibration_required",
			message: "Voice Lock requires calibration in Settings › Speech.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: true,
		};
	}

	if (token === "voice_lock_not_configured" || closeCode === 4404) {
		return {
			code: "voice_profile_not_found",
			message: "Voice Lock requires calibration in Settings › Speech.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: true,
		};
	}

	if (
		closeCode === 4403 ||
		closeCode === 4401 ||
		token === "personal_auth_required" ||
		token === "account_deleted" ||
		token === "live_ticket_invalid"
	) {
		return {
			code: "personal_auth_required",
			message: "Voice Lock requires a personal Radient sign-in.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: true,
		};
	}

	if (closeCode === 4429 || token === "stream_limit_reached") {
		return {
			code: "stream_limit_reached",
			message: "Voice Lock live stream limit reached (max 2 active streams).", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: false,
		};
	}

	if (token === "superseded") {
		return {
			code: "superseded",
			message: "Voice Lock live session moved to another window.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: false,
		};
	}

	if (token === "voice_not_enabled") {
		return {
			code: "voice_not_enabled",
			message:
				"Voice Lock live session stopped — voice is not enabled for this chat.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: false,
		};
	}

	if (token === "isolation_unacknowledged") {
		return {
			code: "isolation_unacknowledged",
			message: "Voice Lock could not verify speaker filtering.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: true,
		};
	}

	if (closeCode === 4400 || token === "protocol_error") {
		return {
			code: "isolation_unavailable",
			message: "Voice Lock live stream closed due to a protocol error.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: false,
		};
	}

	if (closeCode === 4408 || token === "heartbeat_timeout") {
		return {
			code: "isolation_unavailable",
			message: "Voice Lock live connection timed out.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
			canOpenSettings: true,
		};
	}

	return {
		code: "isolation_unavailable",
		message: "Voice Lock is temporarily unavailable.", // i18n: ignore main-process HUD fallback, renderer localizes by notice.code
		canOpenSettings: true,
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
	onStatus?: (event: VoiceLockLiveStatusEvent) => void;
	onTranscriptAdmitted?: (event: VoiceLockLiveTranscriptAdmittedEvent) => void;
	onTranscriptRefused?: (event: VoiceLockLiveTranscriptRefusedEvent) => void;
	onReconnecting?: (event: VoiceLockLiveReconnectingEvent) => void;
	/** Called ONCE when the live session terminates (normal, 4501 Stage A fallback, or fail-closed). */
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
	private lastSessionClosed: {
		reason: string | null;
		closeCode: number | null;
		fallback: "stage_a" | null;
	} | null = null;
	private liveSessionId: string | null = null;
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
				if (!opened && !this.closedNotified) {
					this.log.warn("[computer] live voice WS error during handshake");
				}
			});

			ws.addEventListener(
				"close",
				(event) => {
					const rawCode =
						typeof event.code === "number" && event.code > 0
							? event.code
							: (this.lastSessionClosed?.closeCode ?? 1006);
					const rawReason =
						this.lastSessionClosed?.reason ??
						(typeof event.reason === "string" && event.reason.trim().length > 0
							? event.reason.trim()
							: null);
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
		if (this.stopping) {
			await this.closedPromise.catch(() => {});
			return;
		}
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

		if (options.flush && this.ws && this.ws.readyState === WS_OPEN) {
			try {
				this.ws.send(JSON.stringify({ type: "session.flush" }));
			} catch {
				// Socket may already be closing.
			}
			if (drainMs > 0 && !this.closedNotified) {
				await Promise.race([this.closedPromise, delayMs(drainMs)]);
			}
		}

		this.closeWsQuietly(VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE, "normal");
		this.finalizeClosed(VOICE_LOCK_LIVE_NORMAL_CLOSE_CODE, "normal");
		await this.streamPumpPromise?.catch(() => {});
	}

	/** Synchronous teardown for `process.on("exit")`. */
	stopNow(): void {
		this.stopping = true;
		this.clearPingTimer();
		this.streamController?.abort();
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
					if (this.closedNotified) break;
					this.forwardCompanionFrame(frame, textDecoder);
				}
			}
		} catch (error) {
			if (!signal.aborted && !this.stopping && !this.closedNotified) {
				this.log.warn(
					`[computer] /voice/stream reader ended with error: ${String(error)}`,
				);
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
		if (cleanEof && !this.stopping && !this.closedNotified) {
			void this.stop({ flush: true, flushDrainMs: this.defaultFlushDrainMs });
			return;
		}

		// Fail closed on unexpected /voice/stream read/decode errors or abrupt companion TCP
		// drops: cancel any remaining body, stop keepalive pings, close the daemon WS so the
		// hub releases the live-stream slot/billing reservation immediately, and emit 1006 so
		// ComputerHostManager disables the companion mic and surfaces a fail-closed notice.
		if (
			!cleanEof &&
			!signal.aborted &&
			!this.stopping &&
			!this.closedNotified
		) {
			void body.cancel().catch(() => {});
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
			} catch (error) {
				this.log.warn(
					`[computer] failed forwarding PCM frame to daemon WS: ${String(error)}`,
				);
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
			} catch (error) {
				this.log.warn(
					`[computer] failed forwarding silence_gap to daemon WS: ${String(error)}`,
				);
			}
		}
	}

	private handleDaemonMessage(raw: unknown): void {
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
				const ready: VoiceLockLiveSessionReadyEvent = {
					type: "session.ready",
					session_id: String(parsed.session_id ?? this.sessionId),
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
				this.onStatus?.({
					type: "status",
					state,
					episode_id:
						typeof parsed.episode_id === "number" ? parsed.episode_id : null,
				});
				return;
			}
			case "transcript.admitted": {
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
					parsed.fallback === "stage_a" ? ("stage_a" as const) : null;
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
		// CRITICAL FAIL-CLOSED RULE: `4501` is the ONLY close code permitting Stage A fallback.
		// Defense-in-depth: when the daemon delivered an explicit `session.closed` frame,
		// also require `fallback === "stage_a"` so `fallback: null` can never fall back.
		const fallbackAllowedBySessionClosed =
			this.lastSessionClosed === null ||
			this.lastSessionClosed.fallback === "stage_a";
		const fallbackToStageA =
			!this.stopping &&
			isStageAFallbackCloseCode(effectiveCode) &&
			fallbackAllowedBySessionClosed;

		const outcome: VoiceLockLiveClosedOutcome = {
			closeCode: effectiveCode,
			reason: effectiveReason,
			fallbackToStageA,
			normal,
		};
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
