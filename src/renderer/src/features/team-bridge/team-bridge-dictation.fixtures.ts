/**
 * A scripted dictation surface for STORIES AND TESTS - never imported by the app.
 *
 * Why it exists: the composer's recording states are produced by the browser's
 * own recorder and by one transcription request, neither of which a storyboard
 * or a jsdom probe can supply. Faking them at this seam keeps the component
 * under test the SHIPPING one - its hook, its strip, its row heights - while the
 * two things it talks to (a microphone and the transcription relay) are the
 * fixture. What that means for the evidence is stated in the story file and in
 * the PR body: the frames show the real component's real states, over a fake
 * take.
 */

export type DictationTakeOutcome =
	/** The take transcribes to this sentence. */
	| { kind: "text"; text: string }
	/** The service answers with no speech in the take. */
	| { kind: "empty" }
	/** A transient upstream fault: the take is offered back. */
	| { kind: "transient-failure" }
	/** The request never answers, so the transcribing row stays up. */
	| { kind: "pending" };

type Restore = () => void;

const fakeStream = (): MediaStream =>
	({
		getTracks: () => [{ stop: () => {} }],
	}) as unknown as MediaStream;

/*
 * Speech-shaped loop parameters modeled on `scripts/stt-recording-display-audio.mjs`:
 * one 0.8s loud phrase, 0.2s pause, one 0.8s softer phrase, 0.2s pause. Keeps
 * Storybook's `Recording` story exercising the real `AnalyserNode` ->
 * `getFloatTimeDomainData` -> `advanceAudioLevel` -> canvas pipeline without
 * outputting anything to the host speakers.
 */
const SYNTHETIC_LOOP_SECONDS = 2;
const SYNTHETIC_SEGMENTS = [
	{ start: 0, end: 0.8, gain: 0.5, speech: true },
	{ start: 0.8, end: 1.0, gain: 0, speech: false },
	{ start: 1.0, end: 1.8, gain: 0.12, speech: true },
	{ start: 1.8, end: 2.0, gain: 0, speech: false },
] as const;

const voicedCarrier = (time: number): number =>
	0.62 * Math.sin(2 * Math.PI * 172 * time) +
	0.3 * Math.sin(2 * Math.PI * 344 * time + 0.4) +
	0.22 * Math.sin(2 * Math.PI * 690 * time + 1.1) +
	0.12 * Math.sin(2 * Math.PI * 1240 * time + 2.3);

type AudioContextConstructor = typeof AudioContext;

const resolveAudioContextCtor = (): AudioContextConstructor | null => {
	const host = window as unknown as {
		AudioContext?: AudioContextConstructor;
		webkitAudioContext?: AudioContextConstructor;
	};
	const ctor = host.AudioContext ?? host.webkitAudioContext;
	// Require `createMediaStreamDestination` on the prototype so minimal JSDOM
	// AudioContext spies (which only mock `createAnalyser`/`createMediaStreamSource`)
	// fall back cleanly without being constructed by the fixture.
	if (
		typeof ctor !== "function" ||
		typeof ctor.prototype?.createMediaStreamDestination !== "function"
	) {
		return null;
	}
	return ctor;
};

const createSyntheticSpeechStream = (
	activeDisposers: Set<() => void>,
): MediaStream => {
	const AudioContextCtor = resolveAudioContextCtor();
	if (!AudioContextCtor) {
		return fakeStream();
	}

	let audioCtx: AudioContext | null = null;
	try {
		audioCtx = new AudioContextCtor();
		const sampleRate = audioCtx.sampleRate || 44100;
		const totalSamples = Math.round(sampleRate * SYNTHETIC_LOOP_SECONDS);
		const buffer = audioCtx.createBuffer(1, totalSamples, sampleRate);
		const channel = buffer.getChannelData(0);

		let seed = 0x20260929;
		const nextUnit = (): number => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed / 2 ** 32;
		};

		for (let i = 0; i < totalSamples; i++) {
			const time = i / sampleRate;
			const segment = SYNTHETIC_SEGMENTS.find(
				(candidate) => time >= candidate.start && time < candidate.end,
			);
			const within = segment ? time - segment.start : 0;
			const envelope = segment?.speech
				? 0.15 + 0.85 * Math.abs(Math.sin(2 * Math.PI * 2.7 * within))
				: 1;
			const breath = (nextUnit() - 0.5) * 0.06;
			const sample = segment?.speech
				? segment.gain * envelope * (voicedCarrier(time) + breath)
				: 0.006 * (nextUnit() * 2 - 1);
			channel[i] = Math.max(-1, Math.min(1, sample));
		}

		const destination = audioCtx.createMediaStreamDestination();
		const source = audioCtx.createBufferSource();
		source.buffer = buffer;
		source.loop = true;
		// Connected ONLY to the MediaStreamDestination (never `audioCtx.destination`)
		// so the synthetic signal stays silent to the host's speakers.
		source.connect(destination);
		source.start();
		if (audioCtx.state === "suspended") {
			void audioCtx.resume().catch(() => {});
		}

		const ctxToClose = audioCtx;
		const tracks = destination.stream.getTracks();
		const rawStops = tracks.map((track) => track.stop.bind(track));
		let disposed = false;

		const dispose = () => {
			if (disposed) return;
			disposed = true;
			activeDisposers.delete(dispose);
			try {
				source.stop();
			} catch {
				// Already stopped.
			}
			try {
				source.disconnect();
			} catch {
				// Already disconnected.
			}
			for (const rawStop of rawStops) {
				rawStop();
			}
			if (ctxToClose.state !== "closed") {
				void ctxToClose.close().catch(() => {});
			}
		};

		// Close the synthetic AudioContext as soon as the recorder stops its tracks.
		for (let i = 0; i < tracks.length; i++) {
			const rawStop = rawStops[i];
			tracks[i].stop = () => {
				rawStop();
				dispose();
			};
		}
		activeDisposers.add(dispose);
		return destination.stream;
	} catch {
		if (audioCtx && audioCtx.state !== "closed") {
			void audioCtx.close().catch(() => {});
		}
		return fakeStream();
	}
};

class FixtureMediaRecorder {
	state: "inactive" | "recording" = "inactive";
	stream: MediaStream;
	ondataavailable: ((event: { data: Blob }) => void) | null = null;
	onstop: ((event: Event) => void) | null = null;

	constructor(stream: MediaStream) {
		this.stream = stream;
	}

	start() {
		this.state = "recording";
	}

	stop() {
		if (this.state === "inactive")
			throw new Error("InvalidStateError: the recorder is not recording");
		this.state = "inactive";
		/*
		 * The real recorder delivers its chunks asynchronously, so the fixture does
		 * too. A synchronous delivery would let a caller's own stop arm overwrite
		 * `onstop` after the take had already been read - a path the product never
		 * takes, in a fixture that is meant to be the product's shape.
		 */
		setTimeout(() => {
			this.ondataavailable?.({
				data: new Blob(["fixture-take"], { type: "audio/webm" }),
			});
			this.onstop?.(new Event("stop"));
		}, 30);
	}
}

/**
 * Install the fixture and return the restore that puts every global back.
 *
 * @param outcome - what the transcription request does with a take.
 */
export function installDictationFixture(
	outcome: DictationTakeOutcome,
): Restore {
	const bridge = window as unknown as {
		api?: { desktop?: Record<string, unknown> };
	};
	const scope = globalThis as unknown as {
		MediaRecorder?: unknown;
		navigator: Navigator;
	};
	const previousRecorder = scope.MediaRecorder;
	const previousDesktop = bridge.api?.desktop;
	const previousMediaDevices = scope.navigator.mediaDevices;
	const activeDisposers = new Set<() => void>();

	Object.defineProperty(scope.navigator, "mediaDevices", {
		configurable: true,
		value: {
			getUserMedia: async () => createSyntheticSpeechStream(activeDisposers),
		},
	});
	scope.MediaRecorder = FixtureMediaRecorder as unknown as typeof MediaRecorder;
	if (bridge.api) {
		bridge.api.desktop = {
			...(previousDesktop ?? {}),
			media: async () => {
				if (outcome.kind === "pending") return new Promise(() => {});
				if (outcome.kind === "transient-failure")
					return {
						status: 503,
						kind: "error",
						detail: "the transcription service is briefly unavailable",
					};
				return {
					status: 200,
					kind: "json",
					body: {
						result: { text: outcome.kind === "text" ? outcome.text : "" },
					},
				};
			},
		};
	}

	return () => {
		for (const dispose of [...activeDisposers]) {
			dispose();
		}
		activeDisposers.clear();
		scope.MediaRecorder = previousRecorder;
		if (bridge.api) bridge.api.desktop = previousDesktop;
		Object.defineProperty(scope.navigator, "mediaDevices", {
			configurable: true,
			value: previousMediaDevices,
		});
	};
}
