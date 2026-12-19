/**
 * Shared long-form chunked dictation controller (PR 5).
 *
 * Manages multi-minute to multi-hour voice dictation backed by the local
 * daemon's `/v1/stt/sessions*` proxy (which delegates to Radient's chunked
 * transcription sessions + server-side Silero VAD):
 *
 * - Rotates a fresh `MediaRecorder` every 30 s on the SAME live `MediaStream`
 *   (zero track teardown between segments) so every uploaded chunk carries
 *   complete, independently decodable container headers (`moov`/EBML) for
 *   Symphonia without re-prompting for microphone permission or dropping speech.
 * - Serializes chunk uploads strictly (`chunk_index: 0, 1, 2, ...`) with
 *   deterministic `idempotency_key: "${takeId}-${chunkIndex}"` and up to 2
 *   transient retries with exponential backoff.
 * - Streams progressive text into the draft via `onChunkTranscript` as each
 *   voiced chunk returns — NEVER auto-sending intermediate chunks.
 * - Updates silence-saved metrics silently on `skipped_silence: true` chunks.
 * - Supports Pause / Resume, Finish (final segment + `/complete` tail flush),
 *   and Discard (`DELETE /v1/stt/sessions/:id` + mic release).
 * - Falls back seamlessly to single-shot `POST /v1/stt/transcriptions` with
 *   zero lost audio when `create` answers `501` (`transcription_sessions_disabled`)
 *   or `404` (older daemon), or skips chunked mode outright when Voice Lock
 *   `voiceprint` mode is active.
 */

import { TranscriptionApi } from "../api/local-operator/transcription-api";
import {
	TranscriptionRequestError,
	isTransientTranscriptionFailure,
} from "../api/local-operator/transcription-failure";
import type {
	CRUDResponse,
	CompleteTranscriptionSessionParams,
	CreateTranscriptionSessionParams,
	TranscriptionSessionChunkData,
	TranscriptionSessionCompleteData,
	TranscriptionSessionCreateData,
	UploadTranscriptionSessionChunkParams,
} from "../api/local-operator/types";
import { joinTranscript } from "./join-transcript";

/** Rotation cadence for independently decodable container segments (30 s). */
export const CHUNK_ROTATION_MS = 30_000;

/** Maximum active recording duration for a chunked session (4 hours). */
export const MAX_SESSION_RECORDING_MS = 4 * 60 * 60 * 1000;

/**
 * Fallback ceiling applied ONLY when the daemon/server refuses chunked
 * sessions (`501` or `404`) and the take stays on single-shot mode (2 min).
 */
export const LEGACY_SINGLE_SHOT_MAX_MS = 120_000;

/** Draft length above which dictated transcripts collapse into a summary card. */
export const LONG_TRANSCRIPT_COLLAPSE_CHARS = 2_000;

/** Maximum automatic retries per chunk on transient errors (2 retries = 3 total tries). */
export const CHUNK_UPLOAD_MAX_RETRIES = 2;

/** Exponential backoff delays before each chunk retry (500 ms, then 1500 ms). */
export const CHUNK_UPLOAD_RETRY_DELAYS_MS: readonly number[] = [500, 1500];

/** Strict Radient transcription session ID grammar (`tsess_...`). */
export const STT_SESSION_ID_RE = /^tsess_[0-9a-fA-F-]+$/;
const WHITESPACE_SPLIT_RE = /\s+/;

export type LongDictationState =
	| "idle"
	| "recording"
	| "paused"
	| "finishing"
	| "completed"
	| "cancelled"
	| "failed";

export type LongDictationMode = "pending" | "session" | "single-shot";

export type LongDictationFallbackReason =
	| "voiceprint_active"
	| "disabled_501"
	| "not_found_404"
	| "create_error";

export type LongDictationStats = {
	chunksUploaded: number;
	silenceChunksSkipped: number;
	voicedSecs: number;
	silenceSkippedSecs: number;
	totalSourceSecs: number;
	totalCostUsd: number;
	costReductionPct: number | null;
};

export type LongDictationFinishResult =
	| {
			mode: "session";
			sessionId: string;
			/** Full text emitted across chunks and final completion flush. */
			transcript: string;
			/** Text added specifically by the `/complete` flush (empty if all chunks already streamed). */
			trailingText: string;
			durationSecs: number;
			stats: LongDictationStats;
			complete: TranscriptionSessionCompleteData;
	  }
	| {
			mode: "single-shot";
			blob: Blob;
			durationSecs: number;
			fallbackReason: LongDictationFallbackReason | null;
	  }
	| {
			mode: "cancelled";
			durationSecs: number;
	  };

export type LongDictationTransport = {
	createSession: (
		params?: CreateTranscriptionSessionParams,
	) => Promise<CRUDResponse<TranscriptionSessionCreateData>>;
	uploadChunk: (
		params: UploadTranscriptionSessionChunkParams,
	) => Promise<CRUDResponse<TranscriptionSessionChunkData>>;
	completeSession: (
		params: CompleteTranscriptionSessionParams,
	) => Promise<CRUDResponse<TranscriptionSessionCompleteData>>;
	cancelSession: (sessionId: string) => Promise<unknown>;
};

export type LongDictationControllerOptions = {
	/** Already-acquired microphone stream; tracks are stopped on finish/discard. */
	stream: MediaStream;
	/** Daemon session transport (defaults to `createDesktopLongDictationTransport`). */
	transport: LongDictationTransport;
	/** Deterministic per-take ID used for `idempotency_key: "${takeId}-${chunkIndex}"`. */
	takeId?: string;
	/**
	 * When true, biometric Voice Lock `voiceprint` isolation is explicitly active;
	 * stay on single-shot `/v1/stt/transcriptions` where Stage A isolation lives.
	 */
	voiceprintActive?: boolean;
	/**
	 * When to call `stt.session.create`:
	 * - `"eager"` (default): immediately on `start()` while segment 0 records.
	 * - `"pre-rotation"`: shortly before the first 30 s rotation (or immediately
	 *   on `pause()`), keeping short uninterrupted takes on the 1-RTT single-shot
	 *   fast path while seamlessly promoting long or paused takes before segment 0 closes.
	 */
	sessionOpenStrategy?: "eager" | "pre-rotation";
	/** Lead time before first rotation for `"pre-rotation"` mode (ms). */
	preRotationLeadMs?: number;
	/** Segment rotation interval in ms (defaults to `CHUNK_ROTATION_MS`). */
	chunkRotationMs?: number;
	/** Session active-recording ceiling in ms (defaults to `MAX_SESSION_RECORDING_MS`). */
	maxSessionMs?: number;
	/** Single-shot fallback ceiling in ms after `501`/`404` (defaults to `LEGACY_SINGLE_SHOT_MAX_MS`). */
	legacySingleShotMaxMs?: number;
	/** Backoff delays between transient chunk upload retries. */
	retryDelaysMs?: readonly number[];
	/** Optional Local Operator chat session ID for voice spend attribution. */
	chatSessionId?: string;
	/** Optional async resolver for a pending chat session ID. */
	resolveChatSessionId?: (
		signal: AbortSignal,
	) => Promise<string | undefined> | string | undefined;
	/** Optional extra fields forwarded on `POST /v1/stt/sessions`. */
	createParams?: Omit<
		CreateTranscriptionSessionParams,
		"session_id" | "idempotency_key"
	>;
	/** MIME type for recorded container blobs (defaults to `"audio/webm"`). */
	mimeType?: string;
	/** Injectable `MediaRecorder` factory for unit tests. */
	createRecorder?: (stream: MediaStream) => MediaRecorder;
	/** Injectable abortable sleep for deterministic retry tests. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Injectable monotonic clock in ms (defaults to `performance.now`). */
	now?: () => number;
	/** Injectable timer scheduler for unit tests. */
	setTimeoutFn?: typeof setTimeout;
	/** Injectable timer canceler for unit tests. */
	clearTimeoutFn?: typeof clearTimeout;
	/**
	 * Fired as each voiced chunk (or final completion flush) produces text.
	 * Callers append this text into the draft and MUST NEVER auto-send on it.
	 */
	onChunkTranscript?: (
		text: string,
		stats: LongDictationStats,
		chunk: TranscriptionSessionChunkData,
	) => void;
	/** Fired whenever session duration/silence/cost metrics update. */
	onStatsChange?: (stats: LongDictationStats) => void;
	/** Fired on every lifecycle state transition. */
	onStateChange?: (state: LongDictationState) => void;
	/** Fired when the controller resolves into `"session"` or `"single-shot"` mode. */
	onModeChange?: (
		mode: Exclude<LongDictationMode, "pending">,
		reason: LongDictationFallbackReason | "session_opened",
	) => void;
	/** Fired whenever the active `MediaRecorder` instance rotates or stops. */
	onRecorderChange?: (recorder: MediaRecorder | null) => void;
	/** Fired when a chunk upload fails after exhausting retries. */
	onChunkError?: (error: unknown, chunkIndex: number) => void;
	/** Fired when the active recording hits its duration ceiling and auto-finishes. */
	onAutoFinish?: (outcome: LongDictationFinishResult) => void;
	/** Fired if an auto-finish fails. */
	onAutoFinishError?: (error: unknown) => void;
};

/**
 * Format an elapsed duration as `m:ss` under 1 hour, or `h:mm:ss` at >= 1 hour.
 * Machine-voice numeral (not localized prose).
 */
export function formatLongDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
	const whole = Math.floor(seconds);
	const hours = Math.floor(whole / 3600);
	const minutes = Math.floor((whole % 3600) / 60);
	const secs = whole % 60;
	if (hours > 0) {
		return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
	}
	return `${minutes}:${String(secs).padStart(2, "0")}`;
}

/**
 * Count words in a transcript draft using `Intl.Segmenter` when available so
 * CJK and other non-space-delimited scripts report accurate word counts,
 * falling back to whitespace splitting on runtimes without `Intl.Segmenter`.
 */
export function countTranscriptWords(text: string, locale?: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
		try {
			const segmenter = new Intl.Segmenter(locale || undefined, {
				granularity: "word",
			});
			let count = 0;
			for (const part of segmenter.segment(trimmed)) {
				if (part.isWordLike) count += 1;
			}
			return count;
		} catch {
			// Fall back to whitespace splitting on an unrecognised locale tag.
		}
	}
	return trimmed.split(WHITESPACE_SPLIT_RE).length;
}

/**
 * Whether a composer draft should render the Long Transcript Collapsible Card.
 * Only triggers when the draft includes dictated text and exceeds 2,000 chars.
 */
export function shouldCollapseLongTranscript(
	text: string,
	hasDictatedContent: boolean,
): boolean {
	return hasDictatedContent && text.length > LONG_TRANSCRIPT_COLLAPSE_CHARS;
}

function readErrorStatus(error: unknown): number | null {
	if (error instanceof TranscriptionRequestError) return error.status;
	if (typeof error === "object" && error !== null && "status" in error) {
		const raw = (error as { status?: unknown }).status;
		if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	}
	return null;
}

function readErrorRefusalCode(error: unknown): string | undefined {
	if (error instanceof TranscriptionRequestError) {
		return error.refusalCode ?? error.code;
	}
	if (typeof error === "object" && error !== null) {
		const record = error as { refusalCode?: unknown; code?: unknown };
		if (typeof record.refusalCode === "string") return record.refusalCode;
		if (typeof record.code === "string") return record.code;
	}
	return undefined;
}

/**
 * Whether a `createSession` refusal means chunked sessions are unavailable on
 * this daemon (`404`) or dark-flagged off on Radient (`501` /
 * `transcription_sessions_disabled`) and the active recording should fall back
 * cleanly to single-shot `POST /v1/stt/transcriptions`.
 */
export function isSessionFallbackError(error: unknown): boolean {
	const status = readErrorStatus(error);
	const code = readErrorRefusalCode(error);
	return (
		status === 501 ||
		status === 404 ||
		code === "transcription_sessions_disabled"
	);
}

/**
 * Whether a failed chunk upload should be retried with the same deterministic
 * `idempotency_key`. Never retries `501`, `404`, `402`, `401`, `403`, `409`,
 * `410` (`session_expired`), `413`, `422`, or aborts; retries transient `5xx`
 * (excluding `501`) and `429`.
 */
export function isRetryableChunkError(error: unknown): boolean {
	if (!error) return false;
	if (error instanceof Error && error.name === "AbortError") return false;
	if (isSessionFallbackError(error)) return false;
	const status = readErrorStatus(error);
	const code = readErrorRefusalCode(error);
	if (
		code === "session_expired" ||
		status === 401 ||
		status === 402 ||
		status === 403 ||
		status === 404 ||
		status === 409 ||
		status === 410 ||
		status === 413 ||
		status === 422 ||
		status === 501
	) {
		return false;
	}
	if (status === 429) return true;
	if (isTransientTranscriptionFailure(error)) return true;
	// Support duck-typed errors in unit tests that omit TranscriptionRequestError.
	if (
		!(error instanceof TranscriptionRequestError) &&
		status !== null &&
		status >= 500 &&
		status <= 599 &&
		status !== 501
	) {
		return true;
	}
	return false;
}

/**
 * Extract only the trailing flush text from `/complete` so we never duplicate
 * chunks already streamed via `onChunkTranscript` and never drop carry-over audio.
 *
 * Wire precedence matching PR 4 / agent-server:
 * 1. Explicit `flush_text` / `trailing_text` when non-empty.
 * 2. When `chunks` array is present, join ONLY chunks with `is_flush === true`
 *    (returning `""` if none are flush chunks — never re-appending streamed chunks).
 * 3. Treat `transcript ?? text` as the full assembled transcript and return only
 *    the non-overlapping suffix beyond `streamedText`.
 */
export function extractTrailingFlushText(
	streamedText: string,
	complete: TranscriptionSessionCompleteData,
): string {
	for (const candidate of [complete.flush_text, complete.trailing_text]) {
		if (typeof candidate === "string" && candidate.trim().length > 0) {
			return candidate.trim();
		}
	}
	if (Array.isArray(complete.chunks)) {
		let flushText = "";
		for (const chunk of complete.chunks) {
			if (chunk?.is_flush !== true) continue;
			const trimmed = typeof chunk.text === "string" ? chunk.text.trim() : "";
			if (!trimmed) continue;
			flushText = joinTranscript(flushText, trimmed);
		}
		return flushText;
	}
	const fullCandidate =
		typeof complete.transcript === "string" &&
		complete.transcript.trim().length > 0
			? complete.transcript
			: typeof complete.text === "string"
				? complete.text
				: "";
	const full = fullCandidate.trim();
	if (!full) return "";
	const streamed = streamedText.trim();
	if (!streamed) return full;
	if (full === streamed) return "";
	if (full.startsWith(streamed)) {
		return full.slice(streamed.length).trim();
	}
	// Normalized whitespace fallback in case server joined chunks with slightly
	// different spacing around punctuation.
	const normFull = full.replace(/\s+/g, " ");
	const normStreamed = streamed.replace(/\s+/g, " ");
	if (normFull === normStreamed) return "";
	if (normFull.startsWith(normStreamed)) {
		return normFull.slice(normStreamed.length).trim();
	}
	return "";
}

/** Default authenticated desktop IPC transport backed by `TranscriptionApi`. */
export function createDesktopLongDictationTransport(
	baseUrl: string,
): LongDictationTransport {
	return {
		createSession: (params) =>
			TranscriptionApi.createTranscriptionSession(baseUrl, params),
		uploadChunk: (params) =>
			TranscriptionApi.uploadTranscriptionSessionChunk(baseUrl, params),
		completeSession: (params) =>
			TranscriptionApi.completeTranscriptionSession(baseUrl, params),
		cancelSession: (sessionId) =>
			TranscriptionApi.cancelTranscriptionSession(baseUrl, sessionId),
	};
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const settle = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", settle);
			resolve();
		};
		const timer = setTimeout(settle, ms);
		signal?.addEventListener("abort", settle, { once: true });
	});
}

function positiveFinite(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

function extensionForMime(mimeType: string): string {
	const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
	if (base.includes("mp4") || base.includes("m4a")) return "m4a";
	if (base.includes("ogg")) return "ogg";
	if (base.includes("wav")) return "wav";
	return "webm";
}

function emptyStats(): LongDictationStats {
	return {
		chunksUploaded: 0,
		silenceChunksSkipped: 0,
		voicedSecs: 0,
		silenceSkippedSecs: 0,
		totalSourceSecs: 0,
		totalCostUsd: 0,
		costReductionPct: null,
	};
}

function stopRecorderForBlob(
	recorder: MediaRecorder,
	chunks: Blob[],
	fallbackMimeType: string,
	stopPromise?: Promise<Blob>,
): Promise<Blob> {
	const mimeType = recorder.mimeType || fallbackMimeType;
	if (recorder.state === "inactive") {
		return Promise.resolve(new Blob(chunks, { type: mimeType }));
	}
	const pending =
		stopPromise ??
		new Promise<Blob>((resolve) => {
			let settled = false;
			recorder.onstop = () => {
				if (settled) return;
				settled = true;
				resolve(
					new Blob(chunks, { type: recorder.mimeType || fallbackMimeType }),
				);
			};
		});
	try {
		recorder.stop();
	} catch {
		return Promise.resolve(new Blob(chunks, { type: mimeType }));
	}
	return pending;
}

/**
 * Reusable chunked long-dictation controller.
 *
 * Owns `MediaRecorder` segment rotation on a single live `MediaStream`,
 * sequential chunk uploading with deterministic idempotency keys and bounded
 * transient retries, Pause/Resume, Finish tail-drain, Discard cancellation,
 * and zero-loss `501`/`404` fallback to single-shot transcription.
 */
export class LongDictationController {
	private readonly stream: MediaStream;
	private readonly transport: LongDictationTransport;
	private readonly takeId: string;
	private readonly voiceprintActive: boolean;
	private readonly sessionOpenStrategy: "eager" | "pre-rotation";
	private readonly preRotationLeadMs: number;
	private readonly chunkRotationMs: number;
	private readonly maxSessionMs: number;
	private readonly legacySingleShotMaxMs: number;
	private readonly retryDelaysMs: readonly number[];
	private readonly explicitChatSessionId?: string;
	private readonly resolveChatSessionId?: (
		signal: AbortSignal,
	) => Promise<string | undefined> | string | undefined;
	private readonly createParams?: Omit<
		CreateTranscriptionSessionParams,
		"session_id" | "idempotency_key"
	>;
	private readonly mimeType: string;
	private readonly createRecorder: (stream: MediaStream) => MediaRecorder;
	private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	private readonly now: () => number;
	private readonly setTimeoutFn: typeof setTimeout;
	private readonly clearTimeoutFn: typeof clearTimeout;
	private readonly onChunkTranscript?: LongDictationControllerOptions["onChunkTranscript"];
	private readonly onStatsChange?: LongDictationControllerOptions["onStatsChange"];
	private readonly onStateChange?: LongDictationControllerOptions["onStateChange"];
	private readonly onModeChange?: LongDictationControllerOptions["onModeChange"];
	private readonly onRecorderChange?: LongDictationControllerOptions["onRecorderChange"];
	private readonly onChunkError?: LongDictationControllerOptions["onChunkError"];
	private readonly onAutoFinish?: LongDictationControllerOptions["onAutoFinish"];
	private readonly onAutoFinishError?: LongDictationControllerOptions["onAutoFinishError"];

	private state: LongDictationState = "idle";
	private mode: LongDictationMode = "pending";
	private fallbackReason: LongDictationFallbackReason | null = null;
	private sessionId: string | null = null;
	private resolvedChatSessionId: string | undefined;
	private sessionOpenPromise: Promise<string | null> | null = null;

	private recorder: MediaRecorder | null = null;
	private currentChunks: Blob[] = [];
	private readonly recorderStops = new WeakMap<MediaRecorder, Promise<Blob>>();
	private recorderCount = 0;

	private rotationTimer: ReturnType<typeof setTimeout> | null = null;
	private preRotationTimer: ReturnType<typeof setTimeout> | null = null;
	private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;

	private accumulatedActiveMs = 0;
	private segmentStartedAt: number | null = null;

	private nextChunkIndex = 0;
	private uploadChain: Promise<void> = Promise.resolve();
	private chunkError: unknown = null;
	private streamedText = "";
	private stats: LongDictationStats = emptyStats();

	private abortController = new AbortController();
	private pausePromise: Promise<void> | null = null;
	private rotationPromise: Promise<void> | null = null;
	private finishPromise: Promise<LongDictationFinishResult> | null = null;
	private tracksReleased = false;
	private cancelledSessionSent = false;

	constructor(options: LongDictationControllerOptions) {
		this.stream = options.stream;
		this.transport = options.transport;
		this.takeId =
			options.takeId ??
			(typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
				? crypto.randomUUID()
				: `take-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
		this.voiceprintActive = Boolean(options.voiceprintActive);
		this.sessionOpenStrategy = options.sessionOpenStrategy ?? "eager";
		this.chunkRotationMs = options.chunkRotationMs ?? CHUNK_ROTATION_MS;
		this.preRotationLeadMs =
			options.preRotationLeadMs ??
			Math.min(5_000, Math.floor(this.chunkRotationMs / 4));
		this.maxSessionMs = options.maxSessionMs ?? MAX_SESSION_RECORDING_MS;
		this.legacySingleShotMaxMs =
			options.legacySingleShotMaxMs ?? LEGACY_SINGLE_SHOT_MAX_MS;
		this.retryDelaysMs = options.retryDelaysMs ?? CHUNK_UPLOAD_RETRY_DELAYS_MS;
		this.explicitChatSessionId = options.chatSessionId;
		this.resolvedChatSessionId = options.chatSessionId;
		this.resolveChatSessionId = options.resolveChatSessionId;
		this.createParams = options.createParams;
		this.mimeType = options.mimeType ?? "audio/webm";
		this.createRecorder =
			options.createRecorder ?? ((stream) => new MediaRecorder(stream));
		this.sleep = options.sleep ?? defaultSleep;
		this.now = options.now ?? (() => performance.now());
		this.setTimeoutFn =
			options.setTimeoutFn ?? globalThis.setTimeout.bind(globalThis);
		this.clearTimeoutFn =
			options.clearTimeoutFn ?? globalThis.clearTimeout.bind(globalThis);
		this.onChunkTranscript = options.onChunkTranscript;
		this.onStatsChange = options.onStatsChange;
		this.onStateChange = options.onStateChange;
		this.onModeChange = options.onModeChange;
		this.onRecorderChange = options.onRecorderChange;
		this.onChunkError = options.onChunkError;
		this.onAutoFinish = options.onAutoFinish;
		this.onAutoFinishError = options.onAutoFinishError;
	}

	/** Current lifecycle state. */
	getState(): LongDictationState {
		return this.state;
	}

	/** Current transport mode (`pending` until session open settles, `session`, or `single-shot`). */
	getMode(): LongDictationMode {
		return this.mode;
	}

	/** Active Radient transcription session ID (`tsess_...`), or null. */
	getSessionId(): string | null {
		return this.sessionId;
	}

	/** Active `MediaRecorder` instance, or null when paused/stopped. */
	getRecorder(): MediaRecorder | null {
		return this.recorder;
	}

	/** Total number of `MediaRecorder` rotations started during this take. */
	getRecorderCount(): number {
		return this.recorderCount;
	}

	/** Active recording elapsed milliseconds (excludes time spent paused). */
	getElapsedMs(): number {
		const live =
			this.segmentStartedAt !== null
				? Math.max(0, this.now() - this.segmentStartedAt)
				: 0;
		return this.accumulatedActiveMs + live;
	}

	/** Snapshot of accumulated chunk / silence / cost metrics. */
	getStats(): LongDictationStats {
		return { ...this.stats };
	}

	/** Cumulative text emitted across voiced chunks (and completion flush). */
	getStreamedText(): string {
		return this.streamedText;
	}

	/** Start recording immediately on the live `MediaStream`. */
	start(): void {
		if (this.state !== "idle") return;
		this.startFreshRecorder();
		this.segmentStartedAt = this.now();
		this.setState("recording");

		if (this.voiceprintActive) {
			this.enterSingleShot("voiceprint_active", false);
			return;
		}

		if (this.sessionOpenStrategy === "eager") {
			void this.openTranscriptionSession();
		} else {
			const openDelay = Math.max(
				0,
				this.chunkRotationMs - this.preRotationLeadMs,
			);
			this.preRotationTimer = this.setTimeoutFn(() => {
				this.preRotationTimer = null;
				if (this.state === "recording" && this.mode === "pending") {
					void this.openTranscriptionSession();
				}
			}, openDelay);
		}

		this.armRotationTimer();
		this.armMaxDurationTimer(this.maxSessionMs);
	}

	/**
	 * Pause recording: freezes the elapsed timer, halts rotation, closes and
	 * flushes the current segment in session mode while keeping the microphone
	 * `MediaStream` open for seamless Resume.
	 */
	async pause(): Promise<void> {
		if (this.state !== "recording") return;
		this.freezeActiveTime();
		this.clearTimers();
		this.setState("paused");

		const runPause = async () => {
			if (this.rotationPromise) {
				await this.rotationPromise;
			}
			if (this.state !== "paused" || this.abortController.signal.aborted) {
				return;
			}
			const activeRecorder = this.recorder;
			const activeChunks = this.currentChunks;

			if (this.mode === "pending") {
				// Halt capture immediately during the `create` round-trip so room
				// speech while paused is never captured into segment 0.
				if (
					activeRecorder &&
					activeRecorder.state === "recording" &&
					typeof activeRecorder.pause === "function"
				) {
					try {
						activeRecorder.pause();
					} catch {
						// Ignore if mock/platform refuses pause.
					}
				}
				await this.openTranscriptionSession();
				if (this.state !== "paused" || this.abortController.signal.aborted) {
					return;
				}
			}

			if (this.mode === "session" && this.sessionId !== null) {
				if (activeRecorder && this.recorder === activeRecorder) {
					this.recorder = null;
					this.currentChunks = [];
					this.onRecorderChange?.(null);
					const blob = await stopRecorderForBlob(
						activeRecorder,
						activeChunks,
						this.mimeType,
						this.recorderStops.get(activeRecorder),
					);
					if (!this.abortController.signal.aborted && blob.size > 0) {
						this.enqueueChunk(blob);
					}
				}
				return;
			}

			// Single-shot mode (voiceprint or 501/404 fallback): pause the single
			// MediaRecorder in place so the container stays intact until Finish.
			if (
				activeRecorder &&
				activeRecorder.state === "recording" &&
				typeof activeRecorder.pause === "function"
			) {
				try {
					activeRecorder.pause();
				} catch {
					// Keep recording buffer intact if runtime lacks pause().
				}
			}
		};

		const promise = runPause().finally(() => {
			if (this.pausePromise === promise) this.pausePromise = null;
		});
		this.pausePromise = promise;
		await promise;
	}

	/**
	 * Resume a paused take: starts a fresh `MediaRecorder` on the same live
	 * `MediaStream` in session mode (or resumes the single recorder in
	 * single-shot fallback mode) and re-arms rotation and duration timers.
	 */
	async resume(): Promise<void> {
		if (this.state !== "paused") return;
		if (this.pausePromise) {
			await this.pausePromise;
		}
		if (this.state !== "paused" || this.abortController.signal.aborted) return;

		this.segmentStartedAt = this.now();
		this.setState("recording");

		if (this.mode === "session" && this.sessionId !== null) {
			this.startFreshRecorder();
			this.armRotationTimer();
			this.armMaxDurationTimer(
				Math.max(0, this.maxSessionMs - this.accumulatedActiveMs),
			);
			return;
		}

		// Single-shot mode: resume existing paused recorder if available.
		if (
			this.recorder &&
			this.recorder.state === "paused" &&
			typeof this.recorder.resume === "function"
		) {
			try {
				this.recorder.resume();
			} catch {
				this.startFreshRecorder();
			}
		} else if (!this.recorder || this.recorder.state === "inactive") {
			this.startFreshRecorder();
		}

		if (
			this.fallbackReason === "disabled_501" ||
			this.fallbackReason === "not_found_404" ||
			this.fallbackReason === "create_error"
		) {
			this.armMaxDurationTimer(
				Math.max(0, this.legacySingleShotMaxMs - this.accumulatedActiveMs),
			);
		}
	}

	/**
	 * Finish the recording: closes the final segment, releases microphone tracks,
	 * awaits the sequential upload queue, and calls `POST .../complete` to drain
	 * any trailing carry-over speech in session mode — or returns the complete
	 * single-shot `Blob` when in single-shot mode.
	 */
	finish(): Promise<LongDictationFinishResult> {
		if (this.finishPromise) return this.finishPromise;
		this.finishPromise = this.runFinish();
		return this.finishPromise;
	}

	/**
	 * Discard / cancel the active recording: aborts in-flight chunk retries,
	 * stops the recorder, releases all microphone tracks immediately, and sends
	 * a best-effort `DELETE /v1/stt/sessions/:id` when a session was created.
	 */
	async discard(): Promise<void> {
		if (
			this.state === "cancelled" ||
			this.state === "completed" ||
			this.state === "idle"
		) {
			this.releaseTracks();
			return;
		}

		this.freezeActiveTime();
		this.clearTimers();
		this.setState("cancelled");
		this.abortController.abort();

		const activeRecorder = this.recorder;
		this.recorder = null;
		this.currentChunks = [];
		this.onRecorderChange?.(null);
		if (activeRecorder) {
			// Assign a no-op rather than null so queued dataavailable events during stop() cannot throw.
			activeRecorder.ondataavailable = () => {};
			activeRecorder.onstop = null;
			if (activeRecorder.state !== "inactive") {
				try {
					activeRecorder.stop();
				} catch {
					// Already stopped.
				}
			}
		}
		this.releaseTracks();

		const sid = this.sessionId;
		if (sid && !this.cancelledSessionSent) {
			this.cancelledSessionSent = true;
			try {
				await this.transport.cancelSession(sid);
			} catch {
				// Best-effort cleanup: Discard must never strand the composer.
			}
		}
	}

	/** Alias for `discard()` matching session terminology. */
	cancel(): Promise<void> {
		return this.discard();
	}

	private async runFinish(): Promise<LongDictationFinishResult> {
		if (this.state === "cancelled") {
			this.releaseTracks();
			return { mode: "cancelled", durationSecs: this.getElapsedMs() / 1000 };
		}
		if (this.state === "failed") {
			this.releaseTracks();
			throw this.chunkError ?? new Error("Transcription session failed.");
		}

		this.freezeActiveTime();
		this.clearTimers();
		const durationSecs = this.getElapsedMs() / 1000;
		this.setState("finishing");

		if (this.pausePromise) {
			await this.pausePromise;
		}
		if (this.rotationPromise) {
			await this.rotationPromise;
		}

		// If `openTranscriptionSession()` is already in flight (e.g. eager open), wait for its
		// answer so a newly created session is completed rather than orphaned.
		// In `pre-rotation` mode when `openTranscriptionSession()` never started, skip straight
		// to the 1-RTT single-shot path.
		if (this.sessionOpenPromise && this.mode === "pending") {
			await this.sessionOpenPromise;
		}

		const activeRecorder = this.recorder;
		const activeChunks = this.currentChunks;
		this.recorder = null;
		this.currentChunks = [];
		this.onRecorderChange?.(null);

		let finalBlob: Blob | null = null;
		if (activeRecorder) {
			finalBlob = await stopRecorderForBlob(
				activeRecorder,
				activeChunks,
				this.mimeType,
				this.recorderStops.get(activeRecorder),
			);
		}
		this.releaseTracks();

		if (this.isCancelled()) {
			return { mode: "cancelled", durationSecs };
		}

		if (this.mode !== "session" || this.sessionId === null) {
			this.setState("completed");
			const fallbackMime = activeRecorder?.mimeType || this.mimeType;
			return {
				mode: "single-shot",
				blob: finalBlob ?? new Blob([], { type: fallbackMime }),
				durationSecs,
				fallbackReason: this.fallbackReason,
			};
		}

		if (finalBlob && finalBlob.size > 0) {
			this.enqueueChunk(finalBlob);
		}

		await this.uploadChain;

		if (this.isCancelled()) {
			return { mode: "cancelled", durationSecs };
		}
		if (this.chunkError !== null) {
			this.setState("failed");
			throw this.chunkError;
		}

		const chatSessionId = await this.getChatSessionId();
		if (this.isCancelled()) {
			return { mode: "cancelled", durationSecs };
		}

		let completeEnvelope: CRUDResponse<TranscriptionSessionCompleteData>;
		try {
			completeEnvelope = await this.transport.completeSession({
				sessionId: this.sessionId,
				...(chatSessionId ? { chatSessionId } : {}),
			});
		} catch (error) {
			if (this.isCancelled()) {
				return { mode: "cancelled", durationSecs };
			}
			this.setState("failed");
			throw error;
		}

		if (this.isCancelled()) {
			return { mode: "cancelled", durationSecs };
		}

		const complete = completeEnvelope.result ?? {
			session_id: this.sessionId,
			state: "completed",
			transcript: "",
		};
		this.applyCompleteStats(complete);

		const trailingText = extractTrailingFlushText(this.streamedText, complete);
		if (trailingText) {
			this.streamedText = joinTranscript(this.streamedText, trailingText);
			this.onChunkTranscript?.(
				trailingText,
				{ ...this.stats },
				{
					chunk_index: this.nextChunkIndex,
					text: trailingText,
					skipped_silence: false,
				},
			);
		}

		this.setState("completed");
		return {
			mode: "session",
			sessionId: this.sessionId,
			transcript: this.streamedText,
			trailingText,
			durationSecs,
			stats: { ...this.stats },
			complete,
		};
	}

	private openTranscriptionSession(): Promise<string | null> {
		if (this.sessionOpenPromise) return this.sessionOpenPromise;
		if (this.mode === "single-shot") return Promise.resolve(null);
		if (this.sessionId) return Promise.resolve(this.sessionId);

		const run = async (): Promise<string | null> => {
			try {
				const chatSessionId = await this.getChatSessionId();
				if (this.abortController.signal.aborted) return null;

				const response = await this.transport.createSession({
					...(this.createParams ?? {}),
					idempotency_key: `${this.takeId}-create`,
					...(chatSessionId ? { session_id: chatSessionId } : {}),
				});
				const sid = response?.result?.session_id;
				if (typeof sid !== "string" || !STT_SESSION_ID_RE.test(sid)) {
					this.enterSingleShot("create_error", true);
					return null;
				}
				if (this.abortController.signal.aborted || this.state === "cancelled") {
					if (!this.cancelledSessionSent) {
						this.cancelledSessionSent = true;
						void this.transport.cancelSession(sid).catch(() => {});
					}
					return null;
				}
				this.sessionId = sid;
				this.mode = "session";
				this.onModeChange?.("session", "session_opened");
				return sid;
			} catch (error) {
				if (this.abortController.signal.aborted || this.state === "cancelled") {
					return null;
				}
				if (isSessionFallbackError(error)) {
					const status = readErrorStatus(error);
					this.enterSingleShot(
						status === 404 ? "not_found_404" : "disabled_501",
						true,
					);
					return null;
				}
				// Preserve the live single-container recording if session creation
				// hit a transient or billing error, keeping the 120 s single-shot
				// ceiling so an unbounded container never hits the 16 MiB relay cap.
				this.enterSingleShot("create_error", true);
				return null;
			}
		};

		this.sessionOpenPromise = run();
		return this.sessionOpenPromise;
	}

	private enterSingleShot(
		reason: LongDictationFallbackReason,
		applyLegacyCeiling: boolean,
	): void {
		if (this.mode === "single-shot") return;
		this.mode = "single-shot";
		this.fallbackReason = reason;
		if (this.rotationTimer !== null) {
			this.clearTimeoutFn(this.rotationTimer);
			this.rotationTimer = null;
		}
		if (this.preRotationTimer !== null) {
			this.clearTimeoutFn(this.preRotationTimer);
			this.preRotationTimer = null;
		}
		if (applyLegacyCeiling) {
			if (this.state === "recording") {
				const remaining = Math.max(
					0,
					this.legacySingleShotMaxMs - this.getElapsedMs(),
				);
				this.armMaxDurationTimer(remaining);
			}
		} else if (this.maxDurationTimer !== null) {
			this.clearTimeoutFn(this.maxDurationTimer);
			this.maxDurationTimer = null;
		}
		this.onModeChange?.("single-shot", reason);
	}

	private rotateSegment(): Promise<void> {
		const run = async (): Promise<void> => {
			this.rotationTimer = null;
			if (this.state !== "recording" || this.mode === "single-shot") return;

			if (this.sessionId === null) {
				const sid = await this.openTranscriptionSession();
				if (
					!sid ||
					this.state !== "recording" ||
					this.mode !== "session" ||
					this.abortController.signal.aborted
				) {
					// Fallback to single-shot happened before stopping MediaRecorder #0,
					// keeping the single container intact with zero lost audio.
					return;
				}
			}

			const prevRecorder = this.recorder;
			const prevChunks = this.currentChunks;
			if (!prevRecorder) return;

			// Start the next MediaRecorder on the SAME live MediaStream before/as the
			// previous one stops so container headers are fresh and no speech drops.
			let startedNextEarly = false;
			try {
				this.startFreshRecorder();
				startedNextEarly = true;
			} catch {
				// Fallback for platforms/mocks that allow only one recorder per stream:
				// start the next recorder right after the previous one stops.
				this.recorder = null;
				this.currentChunks = [];
			}

			// Chain the closing segment's blob promise synchronously onto `uploadChain`
			// so a rapid Pause/Finish can never overtake this segment's chunk_index.
			const blobPromise = stopRecorderForBlob(
				prevRecorder,
				prevChunks,
				this.mimeType,
				this.recorderStops.get(prevRecorder),
			);
			this.enqueueChunkPromise(blobPromise);

			await blobPromise;

			if (this.isCancelled()) {
				return;
			}

			if (!startedNextEarly && this.state === "recording") {
				this.startFreshRecorder();
			}

			if (this.state === "recording" && this.mode === "session") {
				this.armRotationTimer();
			}
		};

		const promise = run().finally(() => {
			if (this.rotationPromise === promise) this.rotationPromise = null;
		});
		this.rotationPromise = promise;
		return promise;
	}

	private enqueueChunk(blob: Blob): void {
		this.enqueueChunkPromise(Promise.resolve(blob));
	}

	private enqueueChunkPromise(blobPromise: Promise<Blob>): void {
		this.uploadChain = this.uploadChain.then(async () => {
			const blob = await blobPromise;
			if (
				this.abortController.signal.aborted ||
				this.chunkError !== null ||
				blob.size === 0
			) {
				return;
			}
			const sessionId = this.sessionId;
			if (!sessionId) return;

			const chunkIndex = this.nextChunkIndex;
			this.nextChunkIndex += 1;
			const idempotencyKey = `${this.takeId}-${chunkIndex}`;

			const chunkMime = blob.type || this.mimeType;
			const ext = extensionForMime(chunkMime);
			const file = new File([blob], `chunk-${chunkIndex}.${ext}`, {
				type: chunkMime,
			});
			const chatSessionId = await this.getChatSessionId();

			const maxAttempts = this.retryDelaysMs.length + 1;
			for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
				if (this.abortController.signal.aborted) return;
				try {
					const response = await this.transport.uploadChunk({
						sessionId,
						file,
						chunkIndex,
						idempotencyKey,
						...(chatSessionId ? { chatSessionId } : {}),
					});
					if (this.abortController.signal.aborted) return;
					const data = response?.result;
					if (data) {
						this.applyChunkResult(data);
					}
					return;
				} catch (error) {
					if (this.abortController.signal.aborted) return;
					const delayMs = this.retryDelaysMs[attempt];
					if (delayMs !== undefined && isRetryableChunkError(error)) {
						await this.sleep(delayMs, this.abortController.signal);
						continue;
					}
					this.failOnTerminalChunkError(error, chunkIndex);
					return;
				}
			}
		});
	}

	private failOnTerminalChunkError(error: unknown, chunkIndex: number): void {
		if (this.chunkError !== null) return;
		this.chunkError = error;
		this.freezeActiveTime();
		this.clearTimers();

		const activeRecorder = this.recorder;
		this.recorder = null;
		this.currentChunks = [];
		this.onRecorderChange?.(null);
		if (activeRecorder) {
			// Assign a no-op rather than null so queued dataavailable events during stop() cannot throw.
			activeRecorder.ondataavailable = () => {};
			activeRecorder.onstop = null;
			if (activeRecorder.state !== "inactive") {
				try {
					activeRecorder.stop();
				} catch {
					// Already stopped.
				}
			}
		}
		this.releaseTracks();
		// Stop any queued chunk uploads/retries without marking the take cancelled.
		this.abortController.abort();
		this.setState("failed");
		this.onChunkError?.(error, chunkIndex);
	}

	private applyChunkResult(data: TranscriptionSessionChunkData): void {
		const voicedSecs = positiveFinite(data.voiced_secs);
		const silenceSkippedSecs = positiveFinite(data.silence_skipped_secs);
		const sourceSecs =
			positiveFinite(data.source_secs) || voicedSecs + silenceSkippedSecs;
		const costUsd = positiveFinite(data.cost_usd);
		const trimmed = typeof data.text === "string" ? data.text.trim() : "";
		const isSkippedSilence =
			data.skipped_silence === true ||
			data.skipped_reason === "no_speech" ||
			(!trimmed && voicedSecs === 0 && silenceSkippedSecs > 0);

		this.stats = {
			...this.stats,
			chunksUploaded: this.stats.chunksUploaded + 1,
			silenceChunksSkipped:
				this.stats.silenceChunksSkipped + (isSkippedSilence ? 1 : 0),
			voicedSecs: this.stats.voicedSecs + voicedSecs,
			silenceSkippedSecs: this.stats.silenceSkippedSecs + silenceSkippedSecs,
			totalSourceSecs: this.stats.totalSourceSecs + sourceSecs,
			totalCostUsd: this.stats.totalCostUsd + costUsd,
		};
		this.onStatsChange?.({ ...this.stats });

		if (isSkippedSilence || !trimmed) {
			return;
		}
		this.streamedText = joinTranscript(this.streamedText, trimmed);
		this.onChunkTranscript?.(trimmed, { ...this.stats }, data);
	}

	private applyCompleteStats(complete: TranscriptionSessionCompleteData): void {
		const totalSourceSecs =
			positiveFinite(complete.source_secs_total) ||
			positiveFinite(complete.total_source_secs);
		const totalVoicedSecs =
			positiveFinite(complete.voiced_secs_total) ||
			positiveFinite(complete.total_voiced_secs);
		const totalSilenceSkippedSecs =
			positiveFinite(complete.silence_skipped_secs_total) ||
			positiveFinite(complete.total_silence_skipped_secs);
		const totalCostUsd =
			positiveFinite(complete.cost_usd_total) ||
			positiveFinite(complete.total_cost_usd);
		const rawReduction =
			typeof complete.reduction_pct === "number" &&
			Number.isFinite(complete.reduction_pct)
				? complete.reduction_pct
				: typeof complete.cost_reduction_pct === "number" &&
						Number.isFinite(complete.cost_reduction_pct)
					? complete.cost_reduction_pct
					: null;
		const costReductionPct =
			rawReduction !== null ? rawReduction : this.stats.costReductionPct;

		this.stats = {
			...this.stats,
			voicedSecs: totalVoicedSecs > 0 ? totalVoicedSecs : this.stats.voicedSecs,
			silenceSkippedSecs:
				totalSilenceSkippedSecs > 0
					? totalSilenceSkippedSecs
					: this.stats.silenceSkippedSecs,
			totalSourceSecs:
				totalSourceSecs > 0 ? totalSourceSecs : this.stats.totalSourceSecs,
			totalCostUsd: totalCostUsd > 0 ? totalCostUsd : this.stats.totalCostUsd,
			costReductionPct,
		};
		this.onStatsChange?.({ ...this.stats });
	}

	private startFreshRecorder(): void {
		const chunks: Blob[] = [];
		const next = this.createRecorder(this.stream);
		next.ondataavailable = (event: BlobEvent) => {
			if (event.data && event.data.size > 0) {
				chunks.push(event.data);
			}
		};
		// Wire `onstop` immediately on start so both unexpected hardware stops and
		// held-stop teardown paths resolve cleanly with the captured segment blob.
		const stopPromise = new Promise<Blob>((resolve) => {
			let settled = false;
			next.onstop = () => {
				if (settled) return;
				settled = true;
				resolve(new Blob(chunks, { type: next.mimeType || this.mimeType }));
			};
		});
		this.recorderStops.set(next, stopPromise);
		next.start();
		this.recorder = next;
		this.currentChunks = chunks;
		this.recorderCount += 1;
		this.onRecorderChange?.(next);
	}

	private armRotationTimer(): void {
		if (this.rotationTimer !== null) {
			this.clearTimeoutFn(this.rotationTimer);
		}
		this.rotationTimer = this.setTimeoutFn(() => {
			void this.rotateSegment();
		}, this.chunkRotationMs);
	}

	private armMaxDurationTimer(delayMs: number): void {
		if (this.maxDurationTimer !== null) {
			this.clearTimeoutFn(this.maxDurationTimer);
		}
		this.maxDurationTimer = this.setTimeoutFn(
			() => {
				this.maxDurationTimer = null;
				if (this.state !== "recording") return;
				void this.finish()
					.then((outcome) => {
						this.onAutoFinish?.(outcome);
					})
					.catch((error) => {
						this.onAutoFinishError?.(error);
					});
			},
			Math.max(0, delayMs),
		);
	}

	private clearTimers(): void {
		if (this.rotationTimer !== null) {
			this.clearTimeoutFn(this.rotationTimer);
			this.rotationTimer = null;
		}
		if (this.preRotationTimer !== null) {
			this.clearTimeoutFn(this.preRotationTimer);
			this.preRotationTimer = null;
		}
		if (this.maxDurationTimer !== null) {
			this.clearTimeoutFn(this.maxDurationTimer);
			this.maxDurationTimer = null;
		}
	}

	private freezeActiveTime(): void {
		if (this.segmentStartedAt !== null) {
			this.accumulatedActiveMs += Math.max(
				0,
				this.now() - this.segmentStartedAt,
			);
			this.segmentStartedAt = null;
		}
	}

	private releaseTracks(): void {
		if (this.tracksReleased) return;
		this.tracksReleased = true;
		for (const track of this.stream.getTracks()) {
			try {
				track.stop();
			} catch {
				// Track already ended.
			}
		}
	}

	private isCancelled(): boolean {
		return this.state === "cancelled";
	}

	private setState(next: LongDictationState): void {
		if (this.state === next) return;
		this.state = next;
		this.onStateChange?.(next);
	}

	private async getChatSessionId(): Promise<string | undefined> {
		if (this.resolvedChatSessionId) return this.resolvedChatSessionId;
		if (this.explicitChatSessionId) {
			this.resolvedChatSessionId = this.explicitChatSessionId;
			return this.resolvedChatSessionId;
		}
		if (!this.resolveChatSessionId) return undefined;
		try {
			const resolved = await this.resolveChatSessionId(
				this.abortController.signal,
			);
			if (resolved) this.resolvedChatSessionId = resolved;
			return this.resolvedChatSessionId;
		} catch {
			return undefined;
		}
	}
}
