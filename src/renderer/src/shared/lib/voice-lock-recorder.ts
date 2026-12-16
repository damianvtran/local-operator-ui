import { VOICE_LOCK_AUDIO_CONSTRAINTS } from "./voice-lock-dictation";

/**
 * Recorded audio clip captured through the browser/Electron `MediaRecorder`
 * for Voice Lock calibration (5–8 s) or Test Mic (3–5 s).
 */
export type RecordedVoiceClip = {
	file: File;
	durationMs: number;
};

export type VoiceClipRecorderHandle = {
	/** Stop recording and resolve with the recorded clip. */
	stop: () => Promise<RecordedVoiceClip>;
	/** Cancel recording immediately and release every microphone track. */
	cancel: () => void;
};

type AudioContextConstructor = typeof AudioContext;

function createCancelledError(): Error {
	const err = new Error("Recording cancelled.");
	err.name = "AbortError";
	return err;
}

/** Whether an error from `startVoiceClipRecorder` represents an intentional abort/cancel. */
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
 * - Optional `onLevel` computes real WebAudio time-domain RMS input level
 *   (`0..1`) strictly for live mic feedback — never a synthetic cosine score.
 */
export async function startVoiceClipRecorder(options: {
	maxDurationMs: number;
	fileBaseName: string;
	signal?: AbortSignal;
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

	// Optional WebAudio RMS analyser for real-time mic input level feedback.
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

	if (options.onLevel) {
		const AudioCtx = resolveAudioContextCtor();
		if (AudioCtx) {
			try {
				const ctx = new AudioCtx();
				const node = ctx.createAnalyser();
				node.fftSize = 1024;
				const source = ctx.createMediaStreamSource(stream);
				source.connect(node);
				audioCtx = ctx;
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
