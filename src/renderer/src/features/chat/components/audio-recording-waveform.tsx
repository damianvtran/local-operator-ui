import { useEffect, useRef } from "react";

import { cn } from "@shared/lib/utils";

import { acquireAudioMeterStream } from "./audio-meter-stream";
import {
	AUDIO_LEVEL_TICKS_PER_SECOND,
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

// The dictation strip moves a 4px slot per tick. Subdivide the history
// at CSS-pixel steps (60/s); a fresh attack never waits for one of them.
const HISTORY_FRAME_MS = 1000 / (4 * AUDIO_LEVEL_TICKS_PER_SECOND);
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
	const resolvedCapacity = resolveWaveformBufferCapacity({
		barCount,
		barPitch,
		bufferCapacity,
	});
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

		// Keep one older sample for interpolation at the left edge, even when
		// the canvas spans the entire buffer. All state belongs to this take.
		let levels = Array<number>(layoutConfigRef.current.bufferCapacity + 1).fill(
			0,
		);
		const reducedMotion = window.matchMedia?.(
			"(prefers-reduced-motion: reduce)",
		);
		let animationFrame: number;
		let origin: number | undefined;
		let tick = 0;
		let lastFrame = 0;
		let nextPaint = 0;
		let skipped = 0;
		let peak = 0;
		let committed = INITIAL_AUDIO_LEVEL_STATE;
		let preview = committed;

		const drawWaveform = (progress: number) => {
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
			const quiet = `color-mix(in srgb, ${accent} 30%, transparent)`;
			const first = levels.length - layout.visibleCount;
			const centerY = height / 2;
			ctx.lineCap = "round";
			let thickness = 0;
			let muted: boolean | undefined;
			for (let i = 0; i < layout.visibleCount; i++) {
				// Morph adjacent heights in fixed slots, so silent dots don't slide
				// or shimmer. Never interpolate away the live bar's instant attack.
				const before = levels[first + i - 1];
				const next = levels[first + i];
				const level =
					i === layout.visibleCount - 1 && next > before
						? next
						: before + (next - before) * progress;
				const barHeight = levelToBarHeight(
					level,
					config.minBarHeight,
					config.maxBarHeight,
				);
				if (barHeight <= 0) continue;
				const diameter = Math.min(layout.barWidth, barHeight);

				// The muted tint marks bars with no signal: the level pipeline's
				// zero (and the release's vanishing tail) rather than a height a
				// quiet-but-live bar could reach.
				const isMinimalData =
					barHeight <= config.minBarHeight + WAVEFORM_QUIET_BAR_MARGIN;
				// A round-capped segment has the same pill outline without
				// constructing a rounded rect for every bar. Batch like strokes.
				if (muted !== isMinimalData || thickness !== diameter) {
					if (muted !== undefined) ctx.stroke();
					muted = isMinimalData;
					thickness = diameter;
					ctx.lineWidth = thickness;
					ctx.strokeStyle = muted ? quiet : accent;
					ctx.beginPath();
				}
				// Short floor bars can be wider than tall (Team Bridge).
				const centerX = (i + 0.5) * layout.slotWidth;
				const dx = (layout.barWidth - diameter) / 2;
				const dy = (barHeight - diameter) / 2;
				ctx.moveTo(centerX - dx, centerY - dy);
				ctx.lineTo(centerX + dx, centerY + dy);
			}
			if (muted !== undefined) ctx.stroke();
		};

		const start = (analyser?: AnalyserNode) => {
			// Float samples preserve quiet speech that byte quantization loses.
			const data = analyser && new Float32Array(analyser.fftSize);
			drawWaveform(0);
			const update = (now: number) => {
				if (cancelled) return;
				origin ??= now;
				const position = ((now - origin) * AUDIO_LEVEL_TICKS_PER_SECOND) / 1000;
				const slot = Math.floor(position);
				const elapsed = slot - tick;
				const size = layoutConfigRef.current.bufferCapacity + 1;
				const previousLive = levels[levels.length - 1];
				if (levels.length !== size) {
					const retained = sliceNewestSamples(levels, size);
					levels = [...Array(size - retained.length).fill(0), ...retained];
				}
				if (elapsed > 0) {
					// Commit the peak just once. A suspended rAF can skip many
					// slots; leave those empty in one bounded buffer operation.
					levels.copyWithin(0, elapsed);
					levels.fill(0, Math.max(0, size - elapsed));
					committed = preview;
					skipped = elapsed - 1;
					peak = 0;
					tick = slot;
				}

				if (analyser && data) {
					analyser.getFloatTimeDomainData(data);
					let sum = 0;
					for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
					const rms =
						data.length && Number.isFinite(sum)
							? Math.sqrt(sum / data.length)
							: 0;
					if (elapsed > 0 || rms > peak) {
						peak = rms;
						// Preview from the same completed state for the entire slot.
						// Faster refresh must not speed up release or gain.
						preview = advanceAudioLevel(committed, peak, skipped).state;
						levels[size - 1] = preview.shown;
					}
				} else if (elapsed > 0) {
					// The fallback is decorative, not an amplitude to normalize.
					levels[size - 1] = 0.15 + Math.random() * 0.75;
				}
				// Pick the refresh nearest the next motion step. A hard deadline
				// makes tiny rAF jitter alternate 1- and 3-frame gaps at 120 Hz.
				const due = now + (now - lastFrame) / 2 >= nextPaint;
				lastFrame = now;
				const live = levels[size - 1];
				// Even at rest, re-check theme and geometry once per history tick.
				if (
					elapsed > 0 ||
					live > previousLive ||
					(due && live > 0 && !reducedMotion?.matches)
				) {
					drawWaveform(reducedMotion?.matches ? 1 : position - slot);
					nextPaint = now + HISTORY_FRAME_MS;
				}
				animationFrame = requestAnimationFrame(update);
			};
			animationFrame = requestAnimationFrame(update);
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
				start(analyser);
			},
			onError: (error) => {
				if (cancelled) {
					return;
				}
				console.warn(
					"Could not access microphone for waveform visualization:",
					error,
				);
				start();
			},
		});

		return () => {
			cancelled = true;
			cancelAnimationFrame(animationFrame);
			session.stop();
		};
	}, [isRecording, stream]);

	return <canvas ref={canvasRef} className={className} />;
};

AudioRecordingWaveform.displayName = "AudioRecordingWaveform";
