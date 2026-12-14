import { useEffect, useRef } from "react";

import { cn } from "@shared/lib/utils";

import { acquireAudioMeterStream } from "./audio-meter-stream";
import {
	type AudioLevelState,
	INITIAL_AUDIO_LEVEL_STATE,
	advanceAudioLevel,
} from "./audio-recording-levels";
import {
	WAVEFORM_DEFAULT_BAR_COUNT,
	WAVEFORM_DEFAULT_SPACING_RATIO,
	WAVEFORM_QUIET_BAR_MARGIN,
	computeWaveformBarLayout,
	levelToBarHeight,
	resolveWaveformBufferCapacity,
	sliceNewestSamples,
} from "./audio-recording-waveform-layout";

const FRAMES_TO_SKIP = 4; // Throttle visual pushes to ~15/s (matches level reducer decay)
const DEFAULT_MIN_BAR_HEIGHT = 2;
const DEFAULT_MAX_BAR_HEIGHT = 34;

/*
 * The recording pulse, kept in one shared module: `styles/**` is shared
 * infrastructure and this animation is composer recording chrome.
 *
 * It is an expanding ring, not a `box-shadow`. The system has exactly one
 * shadow and it belongs to objects that leave the flow — menu, dialog, drawer,
 * popover, tooltip, select (docs/branding.md § 2). A status dot sitting in a
 * composer is not one of those, and a shadow keyframe here is also the one
 * shape of ring that an ancestor's `overflow: hidden` can clip away.
 *
 * Two things about the split into a static dot and an animated ring are
 * load-bearing:
 *
 * - The dot is the state; the ring is only emphasis. Under
 *   `prefers-reduced-motion` the global rule in `styles/index.css` caps every
 *   animation at 0.01ms with a single iteration, so this one finishes at once
 *   and — `animation-fill-mode` being `none` — the animated element reverts to
 *   its unanimated style. The ring's unanimated style is `opacity: 0`, so it
 *   is simply absent rather than frozen half-drawn. Pulsing the dot's own
 *   opacity instead would have put the state itself on the animated element,
 *   and whatever resting opacity that dot declared is then what a
 *   reduced-motion user is left looking at. Here they get a solid accent dot
 *   beside the word "Recording", which is the whole message.
 * - The ring takes `border-accent`, so no theme has its colour guessed.
 *
 * The 1.6s period is deliberately outside the 80/120/180/240ms ramp. That ramp
 * governs entrances and state changes, where the duration is time the user is
 * made to wait; a continuous "still recording" signal is a heartbeat, and at
 * 240ms it would strobe. `Spinner`'s rotation is the same exception.
 */
// i18n: ignore CSS @keyframes declaration, not user-facing copy.
const PULSE_KEYFRAMES = `
@keyframes recording-ping {
  from {
    transform: scale(1);
    opacity: 0.6;
  }
  to {
    transform: scale(2.4);
    opacity: 0;
  }
}`;

export type RecordingPulseDotProps = {
	/**
	 * While acquiring the microphone, render a quiet static `bg-ink-disabled` dot
	 * with no pulse ring; once live, render the solid `bg-accent` dot plus its
	 * expanding `border-accent` ring.
	 */
	preparing?: boolean;
};

/**
 * Reduced-motion-safe recording indicator dot shared by the chat composer,
 * canvas inline edit, and Team Bridge composer.
 */
export const RecordingPulseDot = ({
	preparing = false,
}: RecordingPulseDotProps): JSX.Element => (
	<>
		{/* i18n: ignore CSS @keyframes style sheet, not user-facing copy. */}
		{!preparing && <style>{PULSE_KEYFRAMES}</style>}
		<span className="relative block size-2 shrink-0" aria-hidden="true">
			{!preparing && (
				<span className="absolute inset-0 rounded-full border border-accent opacity-0 animate-[recording-ping_1.6s_ease-out_infinite]" />
			)}
			<span
				className={cn(
					"block size-2 rounded-full",
					preparing ? "bg-ink-disabled" : "bg-accent",
				)}
			/>
		</span>
	</>
);

RecordingPulseDot.displayName = "RecordingPulseDot";

export type AudioRecordingWaveformProps = {
	isRecording: boolean;
	/** Borrowed from the recorder; never opens a second microphone stream. */
	stream: MediaStream | null;
	/** Canvas CSS classes (must provide height and a semantic text color role, e.g. `text-accent`). */
	className?: string;
	/** Fixed visible bar count (default 120); ignored when `barPitch` is set. */
	barCount?: number;
	/**
	 * Width-responsive CSS pixel pitch per bar slot (e.g. `5` for ~3px bars + 2px gaps).
	 * When set, visible bars adapt to the canvas box width from the rolling history buffer.
	 */
	barPitch?: number;
	/**
	 * Rolling history buffer length (defaults to 240 when `barPitch` is set, or
	 * `barCount` otherwise).
	 */
	bufferCapacity?: number;
	/** Floor bar height in CSS pixels. Default 2. */
	minBarHeight?: number;
	/** Ceiling bar height in CSS pixels (leave edge breathing room inside canvas height). Default 34. */
	maxBarHeight?: number;
	/** Fraction of each bar slot reserved for spacing (0..1). Default 0.4. */
	spacingRatio?: number;
};

/**
 * Live audio waveform canvas backed by the shared analyser session and
 * adaptive-gain level reducer. Must be rendered inside an `aria-hidden="true"`
 * wrapper by its host so focusable-canvas accessibility rules stay satisfied.
 */
export const AudioRecordingWaveform = ({
	isRecording,
	stream,
	className,
	barCount = WAVEFORM_DEFAULT_BAR_COUNT,
	barPitch,
	bufferCapacity,
	minBarHeight = DEFAULT_MIN_BAR_HEIGHT,
	maxBarHeight = DEFAULT_MAX_BAR_HEIGHT,
	spacingRatio = WAVEFORM_DEFAULT_SPACING_RATIO,
}: AudioRecordingWaveformProps): JSX.Element => {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const animationFrameRef = useRef<number | undefined>(undefined);
	const analyserRef = useRef<AnalyserNode | null>(null);
	/*
	 * `getFloatTimeDomainData` takes a view over a plain `ArrayBuffer`
	 * (`Float32Array<ArrayBuffer>`), not a `Float32Array` over
	 * `ArrayBufferLike`: a SharedArrayBuffer-backed view is not a writable
	 * destination the analyser will fill. This buffer is only ever created by
	 * the `new Float32Array(fftSize)` call below.
	 *
	 * A float view, where the treatment this replaced took bytes: the level is
	 * the window's RMS, and 8-bit samples quantize quiet speech into the same
	 * few levels the old display failed to show.
	 */
	const dataArrayRef = useRef<Float32Array<ArrayBuffer> | null>(null);
	const resolvedCapacity = resolveWaveformBufferCapacity({
		barCount,
		barPitch,
		bufferCapacity,
	});
	const levelsRef = useRef<number[]>(Array(resolvedCapacity).fill(0));
	const levelStateRef = useRef<AudioLevelState>(INITIAL_AUDIO_LEVEL_STATE);
	const frameCountRef = useRef(0);

	// Layout/height parameters live in a ref so prop tweaks never tear down a live AudioContext.
	const layoutConfigRef = useRef({
		barCount,
		barPitch,
		bufferCapacity: resolvedCapacity,
		minBarHeight,
		maxBarHeight,
		spacingRatio,
	});
	layoutConfigRef.current = {
		barCount,
		barPitch,
		bufferCapacity: resolvedCapacity,
		minBarHeight,
		maxBarHeight,
		spacingRatio,
	};

	useEffect(() => {
		if (!isRecording || !stream) {
			return;
		}
		const canvas = canvasRef.current;
		if (!canvas) {
			return;
		}
		const ctx = canvas.getContext("2d");
		if (!ctx) {
			return;
		}

		let cancelled = false;
		let appliedDpr = 0;

		/*
		 * The lane's box is not a constant: the field's column changes when the
		 * sidebar collapses or a panel is dragged, and a bitmap sized once at mount
		 * stretches its last frame into whatever box it lands in. So EVERY draw
		 * re-checks the bitmap against the box it is painted into (design review
		 * round 1, D3). A window-resize listener misses every other way the column
		 * can move, and the draw loop is already running at the only rate that
		 * matters.
		 */
		const syncCanvasToBox = (): { width: number; height: number } => {
			const { width, height } = canvas.getBoundingClientRect();
			const dpr = window.devicePixelRatio || 1;
			const w = Math.max(1, Math.round(width * dpr));
			const h = Math.max(1, Math.round(height * dpr));
			if (canvas.width !== w || canvas.height !== h || appliedDpr !== dpr) {
				// Assigning width/height resets the context, transform included,
				// which is why the scale is re-applied here - the only place it is.
				canvas.width = w;
				canvas.height = h;
				ctx.scale(dpr, dpr);
				appliedDpr = dpr;
			}
			return { width, height };
		};

		// Initialize rolling level buffer and reducer memory for this take.
		levelsRef.current = Array(resolvedCapacity).fill(0);
		levelStateRef.current = INITIAL_AUDIO_LEVEL_STATE;
		frameCountRef.current = 0;

		const drawWaveform = () => {
			const { width, height } = syncCanvasToBox();
			ctx.clearRect(0, 0, Math.max(0, width), Math.max(0, height));

			const config = layoutConfigRef.current;
			const layout = computeWaveformBarLayout({
				width,
				height,
				barCount: config.barCount,
				barPitch: config.barPitch,
				bufferCapacity: config.bufferCapacity,
				spacingRatio: config.spacingRatio,
			});
			if (!layout) {
				return;
			}

			/*
			 * A canvas 2D context cannot resolve `var()`, so the accent has to be
			 * read back as a computed value - PER DRAW, because a theme swap rebinds
			 * the custom properties mid-take and a value cached at mount would leave
			 * the bars in the retired theme's accent (design review round 1, D7).
			 * Reading `color` rather than the custom property is what removes the
			 * need for a literal fallback: the element carries `text-accent`, and
			 * `color` always computes to a real colour, whereas a custom property
			 * read returns "" before the theme is applied.
			 */
			const accent = getComputedStyle(canvas).color;
			const visibleLevels = sliceNewestSamples(
				levelsRef.current,
				layout.visibleCount,
			);
			const centerY = height / 2;

			for (let i = 0; i < visibleLevels.length; i++) {
				const barHeight = levelToBarHeight(
					visibleLevels[i],
					config.minBarHeight,
					config.maxBarHeight,
				);
				const x = i * layout.slotWidth + layout.barSpacing / 2;
				const y = centerY - barHeight / 2;

				// The muted tint marks bars with no signal: the level pipeline's
				// zero (and the release's vanishing tail) rather than a height a
				// quiet-but-live bar could reach.
				const isMinimalData =
					barHeight <= config.minBarHeight + WAVEFORM_QUIET_BAR_MARGIN;
				ctx.fillStyle = isMinimalData
					? `color-mix(in srgb, ${accent} 30%, transparent)`
					: accent;

				// Draw rounded rectangle (pill shape)
				ctx.beginPath();
				ctx.roundRect(x, y, layout.barWidth, barHeight, layout.radius);
				ctx.fill();
			}
		};

		/*
		 * Update loop: read the analyser's time-domain window, run it through the
		 * level pipeline, and draw. The window's RMS is the loudness the bars
		 * show - not the frequency average the old display used, whose value for
		 * speech stayed near the floor whatever was said.
		 */
		const updateLoop = () => {
			if (cancelled) {
				return;
			}
			if (analyserRef.current && dataArrayRef.current) {
				analyserRef.current.getFloatTimeDomainData(dataArrayRef.current);
				let sum = 0;
				const data = dataArrayRef.current;
				for (let i = 0; i < data.length; i++) {
					sum += data[i] * data[i];
				}
				const rms = data.length ? Math.sqrt(sum / data.length) : 0;
				frameCountRef.current += 1;
				// The pipeline advances one bar per PUSH, not per frame: its decay
				// and release are per-tick rates, and a per-frame advance would
				// make them drift with the display's refresh rate.
				if (frameCountRef.current > FRAMES_TO_SKIP) {
					const step = advanceAudioLevel(levelStateRef.current, rms);
					levelStateRef.current = step.state;
					levelsRef.current.shift();
					levelsRef.current.push(step.level);
					frameCountRef.current = 0;
					drawWaveform();
				}
			}
			animationFrameRef.current = requestAnimationFrame(updateLoop);
		};

		// The take already owns the microphone. Meter those exact samples without
		// opening a second stream, even if the effect remounts mid-take.
		const session = acquireAudioMeterStream({
			stream,
			createAudioContext: () =>
				new (
					window.AudioContext ||
					(window as unknown as { webkitAudioContext: typeof AudioContext })
						.webkitAudioContext
				)(),
			onAnalyser: (analyser) => {
				if (cancelled) {
					return;
				}
				analyserRef.current = analyser;
				dataArrayRef.current = new Float32Array(analyser.fftSize);
				// Paint the muted baseline immediately on frame 0 so the strip never
				// flashes blank while waiting for the first throttled push.
				drawWaveform();
				updateLoop();
			},
			onError: (error) => {
				if (cancelled) {
					return;
				}
				console.warn(
					"Could not access microphone for waveform visualization:",
					error,
				);
				drawWaveform();
				// Fallback to a random animation. Deliberately NOT through the level
				// pipeline: it is fed a made-up band rather than an amplitude, and
				// normalizing a random walk would just pin it to the lane's top.
				const randomLoop = () => {
					if (cancelled) {
						return;
					}
					const randLevel = 0.15 + Math.random() * 0.75;
					frameCountRef.current += 1;
					if (frameCountRef.current > FRAMES_TO_SKIP) {
						levelsRef.current.shift();
						levelsRef.current.push(randLevel);
						frameCountRef.current = 0;
						drawWaveform();
					}
					animationFrameRef.current = requestAnimationFrame(randomLoop);
				};
				randomLoop();
			},
		});

		return () => {
			cancelled = true;
			if (animationFrameRef.current !== undefined) {
				cancelAnimationFrame(animationFrameRef.current);
				animationFrameRef.current = undefined;
			}
			analyserRef.current = null;
			dataArrayRef.current = null;
			session.stop();
		};
	}, [isRecording, stream, resolvedCapacity]);

	return <canvas ref={canvasRef} className={className} />;
};

AudioRecordingWaveform.displayName = "AudioRecordingWaveform";
