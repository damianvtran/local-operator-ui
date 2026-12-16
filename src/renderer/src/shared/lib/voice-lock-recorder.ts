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
 * Mirrors the desktop composer's track-ownership hygiene: every acquired
 * `MediaStreamTrack` is stopped on stop, cancel, auto-stop, or error so a
 * modal close can never leak a live microphone.
 */
export async function startVoiceClipRecorder(options: {
	maxDurationMs: number;
	fileBaseName: string;
	onTick?: (elapsedMs: number) => void;
	onAutoStop?: (clip: RecordedVoiceClip) => void;
}): Promise<VoiceClipRecorderHandle> {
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

	const chunks: Blob[] = [];
	const startedAt = performance.now();
	let settled = false;
	let cancelled = false;
	let tickTimer: ReturnType<typeof setInterval> | null = null;
	let maxTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingResolve: ((clip: RecordedVoiceClip) => void) | null = null;
	let pendingReject: ((error: Error) => void) | null = null;

	const clearTimers = () => {
		if (tickTimer !== null) {
			clearInterval(tickTimer);
			tickTimer = null;
		}
		if (maxTimer !== null) {
			clearTimeout(maxTimer);
			maxTimer = null;
		}
	};

	recorder.ondataavailable = (event) => {
		if (event.data && event.data.size > 0) {
			chunks.push(event.data);
		}
	};

	recorder.onstop = () => {
		clearTimers();
		stopStreamTracks(stream);
		if (settled) return;
		settled = true;
		if (cancelled) {
			pendingReject?.(new Error("Recording cancelled."));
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
		stopStreamTracks(stream);
		if (settled) return;
		settled = true;
		pendingReject?.(new Error("Microphone recording failed."));
	};

	try {
		recorder.start();
	} catch (error) {
		clearTimers();
		stopStreamTracks(stream);
		throw error;
	}

	if (options.onTick) {
		tickTimer = setInterval(() => {
			if (!settled && !cancelled) {
				options.onTick?.(Math.max(0, performance.now() - startedAt));
			}
		}, 100);
	}

	maxTimer = setTimeout(() => {
		if (!settled && !cancelled && recorder.state !== "inactive") {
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
				pendingResolve = resolve;
				pendingReject = reject;
				clearTimers();
				if (recorder.state !== "inactive") {
					recorder.stop();
				} else {
					settled = true;
					stopStreamTracks(stream);
					reject(new Error("Recorder was not active."));
				}
			}),
		cancel: () => {
			if (settled) return;
			cancelled = true;
			clearTimers();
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
		},
	};
}
