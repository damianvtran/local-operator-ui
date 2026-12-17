import { VOICE_LOCK_AUDIO_CONSTRAINTS } from "./voice-lock-dictation";

/**
 * Recorded audio clip captured through the browser/Electron `MediaRecorder`
 * or WebAudio PCM WAV recorder for Voice Lock calibration or Test Mic.
 */
export type RecordedVoiceClip = {
	file: File;
	durationMs: number;
};

export type VoiceClipRecorderHandle = {
	/** Live microphone stream owned by this capture (shared with waveform visuals). */
	readonly stream: MediaStream;
	/** Optional live WebAudio analyser bound to `stream` (never opens a second mic). */
	readonly analyser: AnalyserNode | null;
	/** Stop recording and resolve with the recorded clip. */
	stop: () => Promise<RecordedVoiceClip>;
	/** Cancel recording immediately and release every microphone track. */
	cancel: () => void;
};

export type VoiceCaptureStep = "normal" | "quiet" | "sample";

export type LocalClipQualityIssue =
	| "too_short"
	| "too_quiet"
	| "clipped"
	| "noisy";

export type LocalClipQualityMetrics = {
	voicedMs: number;
	medianVoicedRms: number;
	p75VoicedRms: number;
	noiseFloor: number;
	clippedFrameRatio: number;
};

export type LocalClipQualityResult =
	| { ok: true; metrics: LocalClipQualityMetrics }
	| {
			ok: false;
			issue: LocalClipQualityIssue;
			metrics: LocalClipQualityMetrics;
	  };

export type SpeechDetectorAction =
	| "none"
	| "auto_complete"
	| "early_short"
	| "safety_cap";

export type SpeechDetectorFrameResult = {
	state: "listening" | "speaking";
	voicedMs: number;
	targetMs: number;
	rms: number;
	lowSignal: boolean;
	clipping: boolean;
	action: SpeechDetectorAction;
	speechStartMs: number | null;
	speechEndMs: number | null;
};

export type SpeechDetector = {
	pushFrame: (
		samples: Float32Array,
		nowMs: number,
		frameDurationMs: number,
	) => SpeechDetectorFrameResult;
	getMetrics: () => LocalClipQualityMetrics;
	getSpeechWindow: () => {
		speechStartMs: number | null;
		speechEndMs: number | null;
	};
};

export type GuidedVoiceCaptureProgress = {
	voicedMs: number;
	targetMs: number;
	elapsedMs: number;
	rms: number;
	lowSignal: boolean;
	clipping: boolean;
};

export type GuidedVoiceCaptureHandle = {
	readonly stream: MediaStream;
	readonly analyser: AnalyserNode | null;
	/** Finalize capture immediately (e.g. user clicked "Done speaking"). */
	finishNow: () => Promise<void>;
	/** Stop capture and resolve with the finalized clip. */
	stop: () => Promise<RecordedVoiceClip>;
	/** Cancel capture immediately and release every microphone track and audio node. */
	cancel: () => void;
};

/** Target cumulative voiced speech before normal auto-complete (ms). */
export const GUIDED_TARGET_VOICED_MS = 2500;
/** Minimum voiced duration accepted locally (headroom above backend 1.8 s floor). */
export const GUIDED_MIN_VOICED_MS = 2000;
/** Continuous trailing silence required after reaching target voiced duration (ms). */
export const GUIDED_TRAILING_SILENCE_MS = 1100;
/** Trailing silence after onset that triggers early-short retry if voiced < 2000 ms. */
export const GUIDED_EARLY_PAUSE_MS = 1400;
/** Extended silence after >= 2000 ms voiced speech so concise fast readers auto-complete cleanly. */
const GUIDED_MIN_VOICED_SILENCE_MS = 1800;
/** Hard safety cap after speech onset so a stuck mic never records indefinitely (ms). */
export const GUIDED_SAFETY_CAP_MS = 14_000;
/** Default idle nudge delay while listening with no speech onset (ms). */
export const GUIDED_IDLE_NUDGE_MS = 8000;

const CALIBRATION_WINDOW_MS = 350;
const ONSET_SUSTAIN_MS = 180;
const NOISE_FLOOR_MIN = 0.0015;
const NOISE_FLOOR_MAX = 0.015;
const NOISE_FLOOR_MAX_QUIET = 0.012;
const AMBIENT_CEILING_NORMAL = 0.015;
const AMBIENT_CEILING_QUIET = 0.0055;
const EARLY_ONSET_NORMAL = 0.022;
const EARLY_ONSET_QUIET = 0.0055;
const PRE_ROLL_KEEP_MS = 500;
const TRIM_PRE_SPEECH_MS = 300;
const TRIM_POST_SPEECH_MS = 350;
const TARGET_WAV_SAMPLE_RATE = 16_000;
const CLIPPING_SAMPLE_THRESHOLD = 0.992;
const CLIPPING_CONSECUTIVE_SAMPLES = 3;
const LOW_SIGNAL_SUSTAIN_MS = 500;

type AudioContextConstructor = typeof AudioContext;

function createCancelledError(): Error {
	const err = new Error("Recording cancelled.");
	err.name = "AbortError";
	return err;
}

/** Whether an error from Voice Lock recorders represents an intentional abort/cancel. */
export function isVoiceClipCancelledError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

function resolveAudioContextCtor(): AudioContextConstructor | null {
	const host = globalThis as {
		AudioContext?: AudioContextConstructor;
		webkitAudioContext?: AudioContextConstructor;
	};
	return host.AudioContext ?? host.webkitAudioContext ?? null;
}

const PREFERRED_MIME_TYPES = [
	"audio/webm;codecs=opus",
	"audio/webm",
	"audio/ogg;codecs=opus",
	"audio/mp4",
] as const;

function pickRecorderMimeType(): string | undefined {
	if (
		typeof MediaRecorder === "undefined" ||
		typeof MediaRecorder.isTypeSupported !== "function"
	) {
		return undefined;
	}
	for (const candidate of PREFERRED_MIME_TYPES) {
		if (MediaRecorder.isTypeSupported(candidate)) return candidate;
	}
	return undefined;
}

function extensionForMimeType(mimeType: string): string {
	if (mimeType.includes("ogg")) return "ogg";
	if (mimeType.includes("mp4")) return "m4a";
	if (mimeType.includes("wav")) return "wav";
	return "webm";
}

function stopStreamTracks(stream: MediaStream | null | undefined): void {
	for (const track of stream?.getTracks() ?? []) {
		track.stop();
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function computeFrameRms(samples: Float32Array): number {
	if (samples.length === 0) return 0;
	let sumSq = 0;
	for (let i = 0; i < samples.length; i += 1) {
		const s = samples[i] ?? 0;
		sumSq += s * s;
	}
	const rms = Math.sqrt(sumSq / samples.length);
	return Number.isFinite(rms) ? rms : 0;
}

function hasSustainedClipping(samples: Float32Array): boolean {
	let run = 0;
	for (let i = 0; i < samples.length; i += 1) {
		if (Math.abs(samples[i] ?? 0) >= CLIPPING_SAMPLE_THRESHOLD) {
			run += 1;
			if (run >= CLIPPING_CONSECUTIVE_SAMPLES) return true;
		} else {
			run = 0;
		}
	}
	return false;
}

function percentile(values: readonly number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const clamped = clamp(p, 0, 1);
	const index = clamped * (sorted.length - 1);
	const lo = Math.floor(index);
	const hi = Math.ceil(index);
	if (lo === hi) return sorted[lo] ?? 0;
	const frac = index - lo;
	return (sorted[lo] ?? 0) * (1 - frac) + (sorted[hi] ?? 0) * frac;
}

/**
 * Pure, deterministic speech endpoint & quality detector for the guided Voice
 * Lock walkthrough.
 *
 * Why hysteresis + adaptive noise floor:
 * - Calibrating ambient noise over the first 350 ms prevents room HVAC or fan
 *   hum from prematurely triggering speech onset.
 * - Requiring 180 ms of sustained energy above the onset threshold rejects
 *   keyboard clicks, desk taps, and brief coughs.
 * - Lowering the hold threshold once speaking has begun keeps soft syllables
 *   and Step 2 ("lean back / speak more quietly") from falsely breaking
 *   mid-sentence.
 */
export function createSpeechDetector(options: {
	step: VoiceCaptureStep;
}): SpeechDetector {
	const isQuiet = options.step === "quiet";
	// Step 2 ("quiet") aligns onset/hold/low-signal floors with
	// `evaluateLocalClipQuality`'s 0.0045 quiet floor so soft speech (0.006–0.012
	// RMS over 0.002–0.003 room noise) triggers speaking cleanly while keeping
	// `liveLowSignalFloor > holdFloor` so the live "Speak a little louder" cue is
	// genuinely reachable in `[holdFloor, liveLowSignalFloor)`.
	const onsetFloor = isQuiet ? 0.0055 : 0.018;
	const holdFloor = isQuiet ? 0.0035 : 0.011;
	const liveLowSignalFloor = isQuiet ? 0.0045 : 0.013;
	const onsetMultiplier = isQuiet ? 2.0 : 2.6;
	const holdMultiplier = isQuiet ? 1.4 : 1.8;
	const defaultNoiseFloor = isQuiet ? 0.0025 : 0.004;
	const noiseFloorMax = isQuiet ? NOISE_FLOOR_MAX_QUIET : NOISE_FLOOR_MAX;
	const ambientCeiling = isQuiet
		? AMBIENT_CEILING_QUIET
		: AMBIENT_CEILING_NORMAL;
	const earlyOnsetThreshold = isQuiet ? EARLY_ONSET_QUIET : EARLY_ONSET_NORMAL;

	let firstFrameMs: number | null = null;
	let calibrated = false;
	const ambientCalibrationRms: number[] = [];
	let noiseFloor = defaultNoiseFloor;

	let state: "listening" | "speaking" = "listening";
	let onsetCandidateStartMs: number | null = null;
	let onsetCandidateMs = 0;
	let onsetCandidateRms: number[] = [];
	let onsetCandidateClipped = 0;

	let speechStartMs: number | null = null;
	let speechEndMs: number | null = null;
	let voicedMs = 0;
	let trailingSilenceMs = 0;
	let lowSignalRunMs = 0;
	const voicedRmsList: number[] = [];
	let voicedFrameCount = 0;
	let clippedFrameCount = 0;

	const seedAmbientNoiseFloor = () => {
		if (ambientCalibrationRms.length > 0) {
			noiseFloor = clamp(
				percentile(ambientCalibrationRms, 0.1),
				NOISE_FLOOR_MIN,
				noiseFloorMax,
			);
		} else {
			noiseFloor = defaultNoiseFloor;
		}
	};

	// Return `"speaking"` so callers assign `state` directly and TypeScript's
	// control-flow analysis tracks the transition out of `"listening"`.
	const commitOnset = (nowMs: number): "speaking" => {
		speechStartMs = onsetCandidateStartMs;
		speechEndMs = nowMs;
		voicedMs += onsetCandidateMs;
		trailingSilenceMs = 0;
		for (const r of onsetCandidateRms) {
			voicedRmsList.push(r);
		}
		voicedFrameCount += onsetCandidateRms.length;
		clippedFrameCount += onsetCandidateClipped;
		onsetCandidateStartMs = null;
		onsetCandidateMs = 0;
		onsetCandidateRms = [];
		onsetCandidateClipped = 0;
		return "speaking";
	};

	const resetOnsetCandidate = () => {
		onsetCandidateStartMs = null;
		onsetCandidateMs = 0;
		onsetCandidateRms = [];
		onsetCandidateClipped = 0;
	};

	const getMetrics = (): LocalClipQualityMetrics => ({
		voicedMs,
		medianVoicedRms: percentile(voicedRmsList, 0.5),
		p75VoicedRms: percentile(voicedRmsList, 0.75),
		noiseFloor,
		clippedFrameRatio:
			voicedFrameCount > 0 ? clippedFrameCount / voicedFrameCount : 0,
	});

	return {
		pushFrame(
			samples: Float32Array,
			nowMs: number,
			frameDurationMs: number,
		): SpeechDetectorFrameResult {
			const dt = Math.max(0, frameDurationMs);
			const rms = computeFrameRms(samples);
			const clipping = hasSustainedClipping(samples);

			if (firstFrameMs === null) {
				firstFrameMs = nowMs;
			}

			// Phase 1: Initial 350 ms ambient room-noise floor calibration.
			// Never let immediate-onset speech (starting at t = 0..130 ms while the
			// phrase is already on screen) poison `noiseFloor`: only sub-ceiling
			// ambient frames seed the 10th-percentile floor, and sustained speech
			// frames above `earlyOnsetThreshold` promote immediately to `"speaking"`.
			if (!calibrated) {
				if (rms < ambientCeiling) {
					ambientCalibrationRms.push(rms);
				}
				seedAmbientNoiseFloor();

				if (rms >= earlyOnsetThreshold) {
					if (onsetCandidateStartMs === null) {
						onsetCandidateStartMs = Math.max(0, nowMs - dt);
					}
					onsetCandidateMs += dt;
					onsetCandidateRms.push(rms);
					if (clipping) onsetCandidateClipped += 1;

					if (onsetCandidateMs >= ONSET_SUSTAIN_MS) {
						calibrated = true;
						state = commitOnset(nowMs);
						return {
							state,
							voicedMs,
							targetMs: GUIDED_TARGET_VOICED_MS,
							rms,
							lowSignal: false,
							clipping,
							action: "none",
							speechStartMs,
							speechEndMs,
						};
					}
				} else {
					resetOnsetCandidate();
				}

				if (nowMs - firstFrameMs >= CALIBRATION_WINDOW_MS) {
					calibrated = true;
				}
				return {
					state,
					voicedMs,
					targetMs: GUIDED_TARGET_VOICED_MS,
					rms,
					lowSignal: false,
					clipping: false,
					action: "none",
					speechStartMs,
					speechEndMs,
				};
			}

			const onsetThreshold = Math.max(noiseFloor * onsetMultiplier, onsetFloor);
			const holdThreshold = Math.max(noiseFloor * holdMultiplier, holdFloor);

			if (state === "listening") {
				if (rms >= onsetThreshold) {
					if (onsetCandidateStartMs === null) {
						onsetCandidateStartMs = Math.max(0, nowMs - dt);
					}
					onsetCandidateMs += dt;
					onsetCandidateRms.push(rms);
					if (clipping) onsetCandidateClipped += 1;

					if (onsetCandidateMs >= ONSET_SUSTAIN_MS) {
						state = commitOnset(nowMs);
					}
				} else {
					resetOnsetCandidate();
					// Track noise floor downward smoothly during quiet intervals so
					// ambient estimates remain anchored to the lowest room frames.
					if (rms < noiseFloor) {
						noiseFloor = clamp(
							noiseFloor * 0.9 + rms * 0.1,
							NOISE_FLOOR_MIN,
							noiseFloorMax,
						);
					}
				}

				return {
					state,
					voicedMs,
					targetMs: GUIDED_TARGET_VOICED_MS,
					rms,
					lowSignal: false,
					clipping: state === "speaking" && clipping,
					action: "none",
					speechStartMs,
					speechEndMs,
				};
			}

			// State === "speaking"
			if (rms >= holdThreshold) {
				voicedMs += dt;
				trailingSilenceMs = 0;
				speechEndMs = nowMs;
				voicedRmsList.push(rms);
				voicedFrameCount += 1;
				if (clipping) clippedFrameCount += 1;
				if (rms < liveLowSignalFloor) {
					lowSignalRunMs += dt;
				} else {
					lowSignalRunMs = 0;
				}
			} else {
				trailingSilenceMs += dt;
				lowSignalRunMs = 0;
				if (rms < noiseFloor) {
					noiseFloor = clamp(
						noiseFloor * 0.97 + rms * 0.03,
						NOISE_FLOOR_MIN,
						noiseFloorMax,
					);
				}
			}

			let action: SpeechDetectorAction = "none";
			if (
				speechStartMs !== null &&
				nowMs - speechStartMs >= GUIDED_SAFETY_CAP_MS
			) {
				action = "safety_cap";
			} else if (
				voicedMs >= GUIDED_TARGET_VOICED_MS &&
				trailingSilenceMs >= GUIDED_TRAILING_SILENCE_MS
			) {
				action = "auto_complete";
			} else if (
				voicedMs >= GUIDED_MIN_VOICED_MS &&
				trailingSilenceMs >= GUIDED_MIN_VOICED_SILENCE_MS
			) {
				action = "auto_complete";
			} else if (
				trailingSilenceMs >= GUIDED_EARLY_PAUSE_MS &&
				voicedMs < GUIDED_MIN_VOICED_MS
			) {
				action = "early_short";
			}

			return {
				state,
				voicedMs,
				targetMs: GUIDED_TARGET_VOICED_MS,
				rms,
				lowSignal: lowSignalRunMs >= LOW_SIGNAL_SUSTAIN_MS,
				clipping,
				action,
				speechStartMs,
				speechEndMs,
			};
		},
		getMetrics,
		getSpeechWindow: () => ({ speechStartMs, speechEndMs }),
	};
}

/**
 * Conservative local quality check run before advancing or uploading.
 *
 * Designed strictly to catch unmistakable capture defects (too short,
 * distortion clipping, near-inaudible whisper, or severe background noise <6 dB)
 * while letting borderline recordings proceed to server scoring so users do not
 * hit false-positive retries — especially on Step 2 ("quiet"), whose loudness
 * floor is intentionally relaxed to 0.0045 RMS.
 */
export function evaluateLocalClipQuality(
	metrics: LocalClipQualityMetrics,
	step: VoiceCaptureStep,
): LocalClipQualityResult {
	if (metrics.voicedMs < GUIDED_MIN_VOICED_MS) {
		return { ok: false, issue: "too_short", metrics };
	}
	if (metrics.clippedFrameRatio >= 0.015) {
		return { ok: false, issue: "clipped", metrics };
	}
	const quietFloor = step === "quiet" ? 0.0045 : 0.008;
	if (metrics.medianVoicedRms < quietFloor) {
		return { ok: false, issue: "too_quiet", metrics };
	}
	const snrDb =
		20 *
		Math.log10(
			Math.max(metrics.p75VoicedRms, 1e-6) / Math.max(metrics.noiseFloor, 1e-4),
		);
	if (snrDb < 6.0) {
		return { ok: false, issue: "noisy", metrics };
	}
	return { ok: true, metrics };
}

/**
 * Resample mono floating-point PCM to `toRate` using box-averaged decimation
 * when downsampling (reducing aliasing on 48 kHz -> 16 kHz capture) and linear
 * interpolation otherwise. Pure TypeScript, zero native/ML dependencies.
 */
export function resampleMonoPcm(
	samples: Float32Array,
	fromRate: number,
	toRate: number,
): Float32Array {
	if (
		samples.length === 0 ||
		fromRate <= 0 ||
		toRate <= 0 ||
		Math.round(fromRate) === Math.round(toRate)
	) {
		return samples;
	}
	const ratio = fromRate / toRate;
	const outLength = Math.max(1, Math.round(samples.length / ratio));
	const output = new Float32Array(outLength);

	if (ratio > 1) {
		for (let i = 0; i < outLength; i += 1) {
			const start = Math.floor(i * ratio);
			const end = Math.min(
				samples.length,
				Math.max(start + 1, Math.floor((i + 1) * ratio)),
			);
			let sum = 0;
			for (let j = start; j < end; j += 1) {
				sum += samples[j] ?? 0;
			}
			output[i] = sum / (end - start);
		}
		return output;
	}

	for (let i = 0; i < outLength; i += 1) {
		const pos = i * ratio;
		const lo = Math.floor(pos);
		const hi = Math.min(samples.length - 1, lo + 1);
		const frac = pos - lo;
		output[i] = (samples[lo] ?? 0) * (1 - frac) + (samples[hi] ?? 0) * frac;
	}
	return output;
}

/**
 * Encode mono floating-point PCM samples (`-1..1`) into a standard 44-byte
 * RIFF/WAVE 16-bit signed little-endian PCM `Blob` (`audio/wav`).
 */
export function encodePcm16Wav(
	samples: Float32Array,
	sampleRate: number,
): Blob {
	const safeRate = Math.max(8000, Math.round(sampleRate));
	const dataByteLength = samples.length * 2;
	const buffer = new ArrayBuffer(44 + dataByteLength);
	const view = new DataView(buffer);

	const writeAscii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i += 1) {
			view.setUint8(offset + i, text.charCodeAt(i));
		}
	};

	writeAscii(0, "RIFF");
	view.setUint32(4, 36 + dataByteLength, true);
	writeAscii(8, "WAVE");
	writeAscii(12, "fmt ");
	view.setUint32(16, 16, true); // PCM fmt chunk size
	view.setUint16(20, 1, true); // PCM format (uncompressed)
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, safeRate, true);
	view.setUint32(28, safeRate * 2, true); // byteRate = sampleRate * numChannels * bitsPerSample/8
	view.setUint16(32, 2, true); // blockAlign = numChannels * bitsPerSample/8
	view.setUint16(34, 16, true); // bitsPerSample
	writeAscii(36, "data");
	view.setUint32(40, dataByteLength, true);

	let offset = 44;
	for (let i = 0; i < samples.length; i += 1) {
		const clamped = clamp(samples[i] ?? 0, -1, 1);
		const int16 =
			clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
		view.setInt16(offset, int16, true);
		offset += 2;
	}

	return new Blob([buffer], { type: "audio/wav" });
}

type TimestampedPcmChunk = {
	samples: Float32Array;
	startMs: number;
	endMs: number;
};

function sliceTrimmedPcm(
	chunks: readonly TimestampedPcmChunk[],
	sampleRate: number,
	speechStartMs: number | null,
	speechEndMs: number | null,
): { samples: Float32Array; durationMs: number } {
	if (chunks.length === 0) {
		return { samples: new Float32Array(0), durationMs: 0 };
	}
	const firstStartMs = chunks[0]?.startMs ?? 0;
	let totalLen = 0;
	for (const chunk of chunks) totalLen += chunk.samples.length;
	const merged = new Float32Array(totalLen);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk.samples, offset);
		offset += chunk.samples.length;
	}
	if (speechStartMs === null || speechEndMs === null || sampleRate <= 0) {
		return {
			samples: merged,
			durationMs: Math.round((merged.length / Math.max(sampleRate, 1)) * 1000),
		};
	}
	const trimStartMs = Math.max(
		firstStartMs,
		speechStartMs - TRIM_PRE_SPEECH_MS,
	);
	const trimEndMs = speechEndMs + TRIM_POST_SPEECH_MS;
	const startIdx = clamp(
		Math.floor(((trimStartMs - firstStartMs) / 1000) * sampleRate),
		0,
		merged.length,
	);
	const endIdx = clamp(
		Math.ceil(((trimEndMs - firstStartMs) / 1000) * sampleRate),
		startIdx,
		merged.length,
	);
	const sliced = merged.subarray(startIdx, endIdx);
	return {
		samples: sliced,
		durationMs: Math.round((sliced.length / sampleRate) * 1000),
	};
}

/**
 * Start a guided Voice Lock walkthrough capture with live speech detection,
 * silence-trimmed 16 kHz PCM WAV encoding (with `MediaRecorder` fallback when
 * WebAudio `ScriptProcessorNode` is unavailable), and strict track-ownership
 * hygiene.
 */
export async function startGuidedVoiceCapture(options: {
	step: VoiceCaptureStep;
	fileBaseName: string;
	signal?: AbortSignal;
	idleNudgeMs?: number;
	onStateChange?: (
		state: "listening" | "speaking",
		meta?: { speechDetected: boolean },
	) => void;
	onProgress?: (progress: GuidedVoiceCaptureProgress) => void;
	onCaptured?: (
		clip: RecordedVoiceClip,
		quality: LocalClipQualityResult,
	) => void;
	onIdleNudge?: () => void;
	onError?: (error: Error) => void;
}): Promise<GuidedVoiceCaptureHandle> {
	if (options.signal?.aborted) {
		throw createCancelledError();
	}
	if (
		typeof navigator === "undefined" ||
		!navigator.mediaDevices?.getUserMedia
	) {
		throw new Error("Microphone recording is not available on this device.");
	}

	const stream = await navigator.mediaDevices.getUserMedia({
		audio: VOICE_LOCK_AUDIO_CONSTRAINTS,
	});

	if (options.signal?.aborted) {
		stopStreamTracks(stream);
		throw createCancelledError();
	}

	// Attempt live WebAudio PCM ring-buffer capture first (gives exact VAD,
	// dead-silence trimming, and crisp 16 kHz mono WAV upload).
	const AudioCtx = resolveAudioContextCtor();
	let audioCtx: AudioContext | null = null;
	let analyser: AnalyserNode | null = null;
	let sourceNode: MediaStreamAudioSourceNode | null = null;
	let processorNode: ScriptProcessorNode | null = null;
	let silentGain: GainNode | null = null;

	const teardownWebAudio = () => {
		if (processorNode) {
			processorNode.onaudioprocess = null;
			try {
				processorNode.disconnect();
			} catch {
				// Best-effort disconnect on teardown.
			}
			processorNode = null;
		}
		if (silentGain) {
			try {
				silentGain.disconnect();
			} catch {
				// Best-effort disconnect on teardown.
			}
			silentGain = null;
		}
		if (sourceNode) {
			try {
				sourceNode.disconnect();
			} catch {
				// Best-effort disconnect on teardown.
			}
			sourceNode = null;
		}
		analyser = null;
		if (audioCtx && audioCtx.state !== "closed") {
			audioCtx.close().catch(() => {});
		}
		audioCtx = null;
	};

	if (AudioCtx) {
		try {
			const ctx = new AudioCtx();
			// Assign immediately so any throw during source/analyser/processor
			// setup closes the freshly constructed AudioContext in `teardownWebAudio`.
			audioCtx = ctx;
			if (
				typeof ctx.createMediaStreamSource === "function" &&
				typeof ctx.createAnalyser === "function"
			) {
				const src = ctx.createMediaStreamSource(stream);
				sourceNode = src;
				const node = ctx.createAnalyser();
				node.fftSize = 1024;
				node.smoothingTimeConstant = 0.6;
				src.connect(node);
				analyser = node;

				if (
					typeof ctx.createScriptProcessor === "function" &&
					typeof ctx.createGain === "function"
				) {
					const proc = ctx.createScriptProcessor(2048, 1, 1);
					processorNode = proc;
					const gain = ctx.createGain();
					silentGain = gain;
					gain.gain.value = 0;
					src.connect(proc);
					proc.connect(gain);
					gain.connect(ctx.destination);
				}
			} else {
				teardownWebAudio();
			}
		} catch {
			teardownWebAudio();
		}
	}

	// Path A: Full PCM ring-buffer + speech detector + 16 kHz WAV encoder.
	if (audioCtx && processorNode) {
		const sampleRate =
			typeof audioCtx.sampleRate === "number" && audioCtx.sampleRate > 0
				? audioCtx.sampleRate
				: 48_000;
		const detector = createSpeechDetector({ step: options.step });
		const chunks: TimestampedPcmChunk[] = [];
		let currentState: "listening" | "speaking" = "listening";
		let settled = false;
		let cancelled = false;
		let idleTimer: ReturnType<typeof setTimeout> | null = null;
		let pendingStopResolve: ((clip: RecordedVoiceClip) => void) | null = null;
		let pendingStopReject: ((error: Error) => void) | null = null;

		const clearIdleTimer = () => {
			if (idleTimer !== null) {
				clearTimeout(idleTimer);
				idleTimer = null;
			}
		};

		const cleanup = () => {
			clearIdleTimer();
			options.signal?.removeEventListener("abort", onAbort);
			teardownWebAudio();
			stopStreamTracks(stream);
		};

		const cancel = () => {
			if (settled) return;
			settled = true;
			cancelled = true;
			cleanup();
			pendingStopReject?.(createCancelledError());
		};

		const onAbort = () => cancel();
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const finalize = (forceEarlyShort = false): RecordedVoiceClip | null => {
			if (settled) return null;
			settled = true;
			cleanup();
			if (cancelled || options.signal?.aborted) {
				pendingStopReject?.(createCancelledError());
				return null;
			}

			const metrics = detector.getMetrics();
			const quality: LocalClipQualityResult = forceEarlyShort
				? { ok: false, issue: "too_short", metrics }
				: evaluateLocalClipQuality(metrics, options.step);
			const window = detector.getSpeechWindow();
			const trimmed = sliceTrimmedPcm(
				chunks,
				sampleRate,
				window.speechStartMs,
				window.speechEndMs,
			);
			const resampled = resampleMonoPcm(
				trimmed.samples,
				sampleRate,
				TARGET_WAV_SAMPLE_RATE,
			);
			const wavBlob = encodePcm16Wav(resampled, TARGET_WAV_SAMPLE_RATE);
			const clip: RecordedVoiceClip = {
				file: new File([wavBlob], `${options.fileBaseName}.wav`, {
					type: "audio/wav",
				}),
				durationMs: trimmed.durationMs,
			};
			if (pendingStopResolve) {
				pendingStopResolve(clip);
			} else {
				options.onCaptured?.(clip, quality);
			}
			return clip;
		};

		const idleDelay = options.idleNudgeMs ?? GUIDED_IDLE_NUDGE_MS;
		if (idleDelay > 0 && options.onIdleNudge) {
			idleTimer = setTimeout(() => {
				if (!settled && !cancelled && currentState === "listening") {
					options.onIdleNudge?.();
				}
			}, idleDelay);
		}

		// Resume AudioContext if Electron/Chromium started it suspended.
		if (
			audioCtx.state === "suspended" &&
			typeof audioCtx.resume === "function"
		) {
			void audioCtx.resume().catch(() => {});
		}

		const captureOriginMs = performance.now();
		let accumulatedMs = 0;

		processorNode.onaudioprocess = (event: AudioProcessingEvent) => {
			if (settled || cancelled || options.signal?.aborted) return;
			const channel = event.inputBuffer.getChannelData(0);
			const copy = new Float32Array(channel.length);
			copy.set(channel);
			const frameDurationMs = (copy.length / sampleRate) * 1000;
			const startMs = captureOriginMs + accumulatedMs;
			accumulatedMs += frameDurationMs;
			const endMs = captureOriginMs + accumulatedMs;

			chunks.push({ samples: copy, startMs, endMs });

			const frame = detector.pushFrame(copy, endMs, frameDurationMs);
			if (frame.state !== currentState) {
				currentState = frame.state;
				if (currentState === "speaking") {
					clearIdleTimer();
				}
				options.onStateChange?.(currentState, {
					speechDetected: currentState === "speaking",
				});
			}

			// While still waiting for onset, drop stale room-silence chunks beyond
			// the rolling 500 ms pre-roll so memory stays strictly bounded and no
			// dead leading silence enters the uploaded clip.
			if (currentState === "listening") {
				const keepAfter = endMs - PRE_ROLL_KEEP_MS;
				while (chunks.length > 1 && (chunks[0]?.endMs ?? 0) < keepAfter) {
					chunks.shift();
				}
			}

			options.onProgress?.({
				voicedMs: frame.voicedMs,
				targetMs: frame.targetMs,
				elapsedMs: accumulatedMs,
				rms: frame.rms,
				lowSignal: frame.lowSignal,
				clipping: frame.clipping,
			});

			if (frame.action === "auto_complete" || frame.action === "safety_cap") {
				finalize(false);
			} else if (frame.action === "early_short") {
				finalize(true);
			}
		};

		options.onStateChange?.("listening");

		return {
			stream,
			analyser,
			finishNow: async () => {
				finalize(false);
			},
			stop: () =>
				new Promise<RecordedVoiceClip>((resolve, reject) => {
					if (settled) {
						reject(new Error("Recording already finished."));
						return;
					}
					pendingStopResolve = resolve;
					pendingStopReject = reject;
					finalize(false);
				}),
			cancel,
		};
	}

	// Path B: MediaRecorder fallback (jsdom / headless mocks / browsers lacking ScriptProcessorNode).
	if (typeof MediaRecorder === "undefined") {
		teardownWebAudio();
		stopStreamTracks(stream);
		throw new Error("Microphone recording is not available on this device.");
	}

	let recorder: MediaRecorder;
	const chosenMime = pickRecorderMimeType();
	try {
		recorder = chosenMime
			? new MediaRecorder(stream, { mimeType: chosenMime })
			: new MediaRecorder(stream);
	} catch (error) {
		teardownWebAudio();
		stopStreamTracks(stream);
		throw error;
	}

	const chunks: Blob[] = [];
	const startedAt = performance.now();
	let settled = false;
	let cancelled = false;
	let tickTimer: ReturnType<typeof setInterval> | null = null;
	let safetyTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingStopResolve: ((clip: RecordedVoiceClip) => void) | null = null;
	let pendingStopReject: ((error: Error) => void) | null = null;
	let pendingFinishResolve: (() => void) | null = null;

	const clearTimers = () => {
		if (tickTimer !== null) {
			clearInterval(tickTimer);
			tickTimer = null;
		}
		if (safetyTimer !== null) {
			clearTimeout(safetyTimer);
			safetyTimer = null;
		}
	};

	const cancel = () => {
		if (settled) return;
		cancelled = true;
		clearTimers();
		teardownWebAudio();
		options.signal?.removeEventListener("abort", onAbort);
		if (recorder.state !== "inactive") {
			try {
				recorder.stop();
			} catch {
				stopStreamTracks(stream);
				settled = true;
			}
		} else {
			stopStreamTracks(stream);
			settled = true;
		}
		pendingFinishResolve?.();
		pendingFinishResolve = null;
	};

	const onAbort = () => cancel();
	options.signal?.addEventListener("abort", onAbort, { once: true });

	recorder.ondataavailable = (event) => {
		if (event.data && event.data.size > 0) {
			chunks.push(event.data);
		}
	};

	recorder.onstop = () => {
		clearTimers();
		teardownWebAudio();
		options.signal?.removeEventListener("abort", onAbort);
		stopStreamTracks(stream);
		if (settled) {
			pendingFinishResolve?.();
			pendingFinishResolve = null;
			return;
		}
		settled = true;
		if (cancelled || options.signal?.aborted) {
			pendingStopReject?.(createCancelledError());
			pendingFinishResolve?.();
			pendingFinishResolve = null;
			return;
		}
		const durationMs = Math.max(0, performance.now() - startedAt);
		const mimeType = recorder.mimeType || chosenMime || "audio/webm";
		const baseMime = mimeType.split(";")[0]?.trim() || "audio/webm";
		const ext = extensionForMimeType(baseMime);
		const blob = new Blob(chunks, { type: baseMime });
		const clip: RecordedVoiceClip = {
			file: new File([blob], `${options.fileBaseName}.${ext}`, {
				type: baseMime,
			}),
			durationMs,
		};
		if (pendingStopResolve) {
			pendingStopResolve(clip);
		} else {
			// Without PCM frame metrics in fallback mode, let the server remain authoritative.
			const fallbackMetrics: LocalClipQualityMetrics = {
				voicedMs: Math.max(durationMs, GUIDED_TARGET_VOICED_MS),
				medianVoicedRms: 0.05,
				p75VoicedRms: 0.08,
				noiseFloor: 0.006,
				clippedFrameRatio: 0,
			};
			options.onCaptured?.(clip, { ok: true, metrics: fallbackMetrics });
		}
		pendingFinishResolve?.();
		pendingFinishResolve = null;
	};

	recorder.onerror = () => {
		clearTimers();
		teardownWebAudio();
		options.signal?.removeEventListener("abort", onAbort);
		stopStreamTracks(stream);
		if (settled) return;
		settled = true;
		const err = new Error("Microphone recording failed.");
		pendingStopReject?.(err);
		options.onError?.(err);
		pendingFinishResolve?.();
		pendingFinishResolve = null;
	};

	try {
		if (options.signal?.aborted) {
			throw createCancelledError();
		}
		recorder.start();
	} catch (error) {
		clearTimers();
		teardownWebAudio();
		options.signal?.removeEventListener("abort", onAbort);
		stopStreamTracks(stream);
		throw error;
	}

	// In fallback mode there is no PCM VAD to auto-detect speech onset, so move
	// directly to "speaking" to expose the "Done speaking" button cleanly while
	// flagging `speechDetected: false` so retry coaching remains visible.
	options.onStateChange?.("speaking", { speechDetected: false });

	tickTimer = setInterval(() => {
		if (settled || cancelled || options.signal?.aborted) return;
		const elapsedMs = Math.max(0, performance.now() - startedAt);
		options.onProgress?.({
			voicedMs: elapsedMs,
			targetMs: GUIDED_TARGET_VOICED_MS,
			elapsedMs,
			rms: 0.04,
			lowSignal: false,
			clipping: false,
		});
	}, 100);

	safetyTimer = setTimeout(() => {
		if (
			!settled &&
			!cancelled &&
			!options.signal?.aborted &&
			recorder.state !== "inactive"
		) {
			recorder.stop();
		}
	}, GUIDED_SAFETY_CAP_MS);

	return {
		stream,
		analyser,
		finishNow: () =>
			new Promise<void>((resolve) => {
				if (settled || cancelled || options.signal?.aborted) {
					resolve();
					return;
				}
				const settleInactive = () => {
					settled = true;
					teardownWebAudio();
					options.signal?.removeEventListener("abort", onAbort);
					stopStreamTracks(stream);
					pendingFinishResolve = null;
					if (chunks.length > 0) {
						const durationMs = Math.max(0, performance.now() - startedAt);
						const mimeType = recorder.mimeType || chosenMime || "audio/webm";
						const baseMime = mimeType.split(";")[0]?.trim() || "audio/webm";
						const ext = extensionForMimeType(baseMime);
						const blob = new Blob(chunks, { type: baseMime });
						const clip: RecordedVoiceClip = {
							file: new File([blob], `${options.fileBaseName}.${ext}`, {
								type: baseMime,
							}),
							durationMs,
						};
						const fallbackMetrics: LocalClipQualityMetrics = {
							voicedMs: Math.max(durationMs, GUIDED_TARGET_VOICED_MS),
							medianVoicedRms: 0.05,
							p75VoicedRms: 0.08,
							noiseFloor: 0.006,
							clippedFrameRatio: 0,
						};
						options.onCaptured?.(clip, { ok: true, metrics: fallbackMetrics });
					} else {
						options.onError?.(new Error("Recorder was not active."));
					}
					resolve();
				};
				pendingFinishResolve = resolve;
				clearTimers();
				if (recorder.state !== "inactive") {
					try {
						recorder.stop();
					} catch {
						settleInactive();
					}
				} else {
					settleInactive();
				}
			}),
		stop: () =>
			new Promise<RecordedVoiceClip>((resolve, reject) => {
				if (settled) {
					reject(new Error("Recording already finished."));
					return;
				}
				if (cancelled || options.signal?.aborted) {
					reject(createCancelledError());
					return;
				}
				pendingStopResolve = resolve;
				pendingStopReject = reject;
				clearTimers();
				teardownWebAudio();
				options.signal?.removeEventListener("abort", onAbort);
				if (recorder.state !== "inactive") {
					recorder.stop();
				} else {
					settled = true;
					stopStreamTracks(stream);
					reject(new Error("Recorder was not active."));
				}
			}),
		cancel,
	};
}

/**
 * Start a bounded microphone capture for Voice Lock calibration or Test Mic.
 *
 * Mirrors the desktop composer's track-ownership hygiene:
 * - An `AbortSignal` aborts in-flight `getUserMedia` acquisition and stops late
 *   tracks immediately WITHOUT constructing or starting `MediaRecorder` or an
 *   `AudioContext` (D1 / M2).
 * - Every acquired `MediaStreamTrack` and `AudioContext` is released on stop,
 *   cancel, abort, auto-stop, or error so a modal close or unmount can never
 *   leak a live microphone.
 * - Exposes `stream` and `analyser` on the returned handle so `<VoiceLockWaveform>`
 *   reuses the exact same microphone stream without opening a second one.
 * - Optional `onLevel` computes real WebAudio time-domain RMS input level
 *   (`0..1`) strictly for live mic feedback — never a synthetic cosine score.
 */
export async function startVoiceClipRecorder(options: {
	maxDurationMs: number;
	fileBaseName: string;
	signal?: AbortSignal;
	withAnalyser?: boolean;
	onTick?: (elapsedMs: number) => void;
	onLevel?: (level: number) => void;
	onAutoStop?: (clip: RecordedVoiceClip) => void;
}): Promise<VoiceClipRecorderHandle> {
	if (options.signal?.aborted) {
		throw createCancelledError();
	}
	if (
		typeof navigator === "undefined" ||
		!navigator.mediaDevices?.getUserMedia ||
		typeof MediaRecorder === "undefined"
	) {
		throw new Error("Microphone recording is not available on this device.");
	}

	const stream = await navigator.mediaDevices.getUserMedia({
		audio: VOICE_LOCK_AUDIO_CONSTRAINTS,
	});

	// Invalidate late mic grants arriving after modal dismiss, unmount, or consent revocation.
	if (options.signal?.aborted) {
		stopStreamTracks(stream);
		throw createCancelledError();
	}

	let recorder: MediaRecorder;
	const chosenMime = pickRecorderMimeType();
	try {
		recorder = chosenMime
			? new MediaRecorder(stream, { mimeType: chosenMime })
			: new MediaRecorder(stream);
	} catch (error) {
		stopStreamTracks(stream);
		throw error;
	}

	// Optional WebAudio RMS analyser for real-time mic input level & waveform feedback.
	let audioCtx: AudioContext | null = null;
	let analyser: AnalyserNode | null = null;
	let floatSamples: Float32Array<ArrayBuffer> | null = null;
	let byteSamples: Uint8Array<ArrayBuffer> | null = null;

	const closeAudioMeter = () => {
		analyser = null;
		floatSamples = null;
		byteSamples = null;
		if (audioCtx && audioCtx.state !== "closed") {
			audioCtx.close().catch(() => {});
		}
		audioCtx = null;
	};

	if (options.onLevel || options.withAnalyser) {
		const AudioCtx = resolveAudioContextCtor();
		if (AudioCtx) {
			try {
				const ctx = new AudioCtx();
				// Assign immediately so throws in `createAnalyser` / `createMediaStreamSource`
				// still close `ctx` inside `closeAudioMeter`.
				audioCtx = ctx;
				const node = ctx.createAnalyser();
				node.fftSize = 1024;
				const source = ctx.createMediaStreamSource(stream);
				source.connect(node);
				analyser = node;
				floatSamples = new Float32Array(new ArrayBuffer(node.fftSize * 4));
				byteSamples = new Uint8Array(new ArrayBuffer(node.fftSize));
			} catch {
				closeAudioMeter();
			}
		}
	}

	const readRmsLevel = (): number => {
		if (!analyser) return 0;
		if (typeof analyser.getFloatTimeDomainData === "function" && floatSamples) {
			analyser.getFloatTimeDomainData(floatSamples);
			let sumSq = 0;
			for (let i = 0; i < floatSamples.length; i += 1) {
				const s = floatSamples[i] ?? 0;
				sumSq += s * s;
			}
			const rms = Math.sqrt(sumSq / floatSamples.length);
			return Math.max(0, Math.min(1, rms * 4));
		}
		if (typeof analyser.getByteTimeDomainData === "function" && byteSamples) {
			analyser.getByteTimeDomainData(byteSamples);
			let sumSq = 0;
			for (let i = 0; i < byteSamples.length; i += 1) {
				const centered = ((byteSamples[i] ?? 128) - 128) / 128;
				sumSq += centered * centered;
			}
			const rms = Math.sqrt(sumSq / byteSamples.length);
			return Math.max(0, Math.min(1, rms * 4));
		}
		return 0;
	};

	const chunks: Blob[] = [];
	const startedAt = performance.now();
	let settled = false;
	let cancelled = false;
	let tickTimer: ReturnType<typeof setInterval> | null = null;
	let levelTimer: ReturnType<typeof setInterval> | null = null;
	let maxTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingResolve: ((clip: RecordedVoiceClip) => void) | null = null;
	let pendingReject: ((error: Error) => void) | null = null;

	const clearTimers = () => {
		if (tickTimer !== null) {
			clearInterval(tickTimer);
			tickTimer = null;
		}
		if (levelTimer !== null) {
			clearInterval(levelTimer);
			levelTimer = null;
		}
		if (maxTimer !== null) {
			clearTimeout(maxTimer);
			maxTimer = null;
		}
	};

	const cancel = () => {
		if (settled) return;
		cancelled = true;
		clearTimers();
		closeAudioMeter();
		options.signal?.removeEventListener("abort", onAbort);
		if (recorder.state !== "inactive") {
			try {
				recorder.stop();
			} catch {
				stopStreamTracks(stream);
				settled = true;
			}
		} else {
			stopStreamTracks(stream);
			settled = true;
		}
	};

	const onAbort = () => {
		cancel();
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });

	recorder.ondataavailable = (event) => {
		if (event.data && event.data.size > 0) {
			chunks.push(event.data);
		}
	};

	recorder.onstop = () => {
		clearTimers();
		closeAudioMeter();
		options.signal?.removeEventListener("abort", onAbort);
		stopStreamTracks(stream);
		if (settled) return;
		settled = true;
		if (cancelled || options.signal?.aborted) {
			pendingReject?.(createCancelledError());
			return;
		}
		const durationMs = Math.max(0, performance.now() - startedAt);
		const mimeType = recorder.mimeType || chosenMime || "audio/webm";
		const baseMime = mimeType.split(";")[0]?.trim() || "audio/webm";
		const ext = extensionForMimeType(baseMime);
		const blob = new Blob(chunks, { type: baseMime });
		const clip: RecordedVoiceClip = {
			file: new File([blob], `${options.fileBaseName}.${ext}`, {
				type: baseMime,
			}),
			durationMs,
		};
		if (pendingResolve) {
			pendingResolve(clip);
		} else {
			options.onAutoStop?.(clip);
		}
	};

	recorder.onerror = () => {
		clearTimers();
		closeAudioMeter();
		options.signal?.removeEventListener("abort", onAbort);
		stopStreamTracks(stream);
		if (settled) return;
		settled = true;
		pendingReject?.(new Error("Microphone recording failed."));
	};

	try {
		if (options.signal?.aborted) {
			throw createCancelledError();
		}
		recorder.start();
	} catch (error) {
		clearTimers();
		closeAudioMeter();
		options.signal?.removeEventListener("abort", onAbort);
		stopStreamTracks(stream);
		throw error;
	}

	if (options.onTick) {
		tickTimer = setInterval(() => {
			if (!settled && !cancelled && !options.signal?.aborted) {
				options.onTick?.(Math.max(0, performance.now() - startedAt));
			}
		}, 100);
	}

	if (options.onLevel && analyser) {
		levelTimer = setInterval(() => {
			if (!settled && !cancelled && !options.signal?.aborted) {
				options.onLevel?.(readRmsLevel());
			}
		}, 60);
	}

	maxTimer = setTimeout(() => {
		if (
			!settled &&
			!cancelled &&
			!options.signal?.aborted &&
			recorder.state !== "inactive"
		) {
			recorder.stop();
		}
	}, options.maxDurationMs);

	return {
		stream,
		analyser,
		stop: () =>
			new Promise<RecordedVoiceClip>((resolve, reject) => {
				if (settled) {
					reject(new Error("Recording already finished."));
					return;
				}
				if (cancelled || options.signal?.aborted) {
					reject(createCancelledError());
					return;
				}
				pendingResolve = resolve;
				pendingReject = reject;
				clearTimers();
				closeAudioMeter();
				options.signal?.removeEventListener("abort", onAbort);
				if (recorder.state !== "inactive") {
					recorder.stop();
				} else {
					settled = true;
					stopStreamTracks(stream);
					reject(new Error("Recorder was not active."));
				}
			}),
		cancel,
	};
}
