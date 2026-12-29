import {
	AUDIO_LEVEL_TICKS_PER_SECOND,
	INITIAL_AUDIO_LEVEL_STATE,
	advanceAudioLevel,
} from "@features/chat/components/audio-recording-levels";
import { cn } from "@shared/lib/utils";
import { type FC, useEffect, useRef } from "react";

export type VoiceLockWaveformState =
	| "listening"
	| "speaking"
	| "retry"
	| "paused"
	| "idle";

export type VoiceLockWaveformProps = {
	variant?: "hero" | "compact";
	state: VoiceLockWaveformState;
	/** Borrowed from the active recorder; this component never calls `getUserMedia`. */
	stream: MediaStream | null;
	/** Shared WebAudio analyser owned by the recorder (avoids creating a second AudioContext). */
	analyser?: AnalyserNode | null;
	/** Optional externally driven 0..1 level for Test Mic fallback or Storybook frames. */
	level?: number;
	clipping?: boolean;
	lowSignal?: boolean;
	className?: string;
};

const BAR_COUNT = 31;
const CENTER_INDEX = 15;
const HALF_BUCKETS = 16; // center + 15 mirrored side bars
const BAR_WIDTH = 4;
const BAR_GAP = 4;
const BAR_RADIUS = 2;
const MIN_BAR_HEIGHT = 6;
const ATTACK_FACTOR = 0.42;
const RELEASE_FACTOR = 0.14;
const BREATHING_PERIOD_MS = 2600;
const REDUCED_MOTION_STEP_MS = 200;
const VOCAL_MIN_HZ = 100;
const VOCAL_MAX_HZ = 3800;

type AudioContextConstructor = typeof AudioContext;

function resolveAudioContextCtor(): AudioContextConstructor | null {
	const host = globalThis as {
		AudioContext?: AudioContextConstructor;
		webkitAudioContext?: AudioContextConstructor;
	};
	return host.AudioContext ?? host.webkitAudioContext ?? null;
}

/** Precompute symmetric Gaussian envelope and outer alpha taper across 31 bars. */
const BAR_ENVELOPE: readonly number[] = Array.from(
	{ length: BAR_COUNT },
	(_, i) => {
		const normPos = (i - CENTER_INDEX) / CENTER_INDEX;
		return Math.exp(-0.5 * (normPos / 0.58) ** 2);
	},
);

const BAR_ALPHA: readonly number[] = Array.from(
	{ length: BAR_COUNT },
	(_, i) => {
		const normPos = (i - CENTER_INDEX) / CENTER_INDEX;
		return 0.35 + 0.65 * (1 - Math.abs(normPos)) ** 1.4;
	},
);

function buildLogVocalRanges(
	binCount: number,
	sampleRate: number,
): Array<[number, number]> {
	const nyquist = Math.max(1, sampleRate / 2);
	const hzPerBin = nyquist / Math.max(1, binCount);
	const logMin = Math.log(VOCAL_MIN_HZ);
	const logMax = Math.log(Math.min(VOCAL_MAX_HZ, nyquist * 0.95));
	const ranges: Array<[number, number]> = [];
	for (let k = 0; k < HALF_BUCKETS; k += 1) {
		const f0 = Math.exp(logMin + ((logMax - logMin) * k) / HALF_BUCKETS);
		const f1 = Math.exp(logMin + ((logMax - logMin) * (k + 1)) / HALF_BUCKETS);
		const start = Math.max(
			1,
			Math.min(binCount - 1, Math.floor(f0 / hzPerBin)),
		);
		const end = Math.max(
			start + 1,
			Math.min(binCount, Math.ceil(f1 / hzPerBin)),
		);
		ranges.push([start, end]);
	}
	return ranges;
}

function drawRoundedBar(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	width: number,
	height: number,
	radius: number,
): void {
	const r = Math.min(radius, width / 2, height / 2);
	if (typeof ctx.roundRect === "function") {
		ctx.beginPath();
		ctx.roundRect(x, y, width, height, r);
		ctx.fill();
		return;
	}
	ctx.beginPath();
	ctx.moveTo(x + r, y);
	ctx.lineTo(x + width - r, y);
	ctx.quadraticCurveTo(x + width, y, x + width, y + r);
	ctx.lineTo(x + width, y + height - r);
	ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
	ctx.lineTo(x + r, y + height);
	ctx.quadraticCurveTo(x, y + height, x, y + height - r);
	ctx.lineTo(x, y + r);
	ctx.quadraticCurveTo(x, y, x + r, y);
	ctx.closePath();
	ctx.fill();
}

/**
 * Symmetric 31-bar Apple-style live vocal waveform for the Voice Lock
 * walkthrough dialog (`hero`) and live Test Mic strip (`compact`).
 *
 * Colour is cached from `getComputedStyle(canvas).color` and refreshed via
 * `MutationObserver` on theme/class mutations so all 59 user-selectable themes
 * stay live without per-frame style recalculation or `color-mix()` string churn.
 */
export const VoiceLockWaveform: FC<VoiceLockWaveformProps> = ({
	variant = "hero",
	state,
	stream,
	analyser = null,
	level,
	clipping = false,
	lowSignal = false,
	className,
}) => {
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const stateRef = useRef({ state, level, clipping, lowSignal });
	stateRef.current = { state, level, clipping, lowSignal };
	const wakeLoopRef = useRef<(() => void) | null>(null);

	const colorClass =
		state === "speaking"
			? clipping
				? "text-danger"
				: lowSignal
					? "text-warning"
					: "text-accent"
			: state === "listening"
				? "text-accent"
				: state === "retry"
					? "text-warning"
					: "text-ink-dim";

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;

		let cancelled = false;
		let ownedCtx: AudioContext | null = null;
		let activeAnalyser: AnalyserNode | null = analyser;

		if (!activeAnalyser && stream) {
			const AudioCtx = resolveAudioContextCtor();
			if (AudioCtx) {
				try {
					const localCtx = new AudioCtx();
					if (
						typeof localCtx.createMediaStreamSource === "function" &&
						typeof localCtx.createAnalyser === "function"
					) {
						const src = localCtx.createMediaStreamSource(stream);
						const node = localCtx.createAnalyser();
						node.fftSize = 1024;
						node.smoothingTimeConstant = 0.6;
						src.connect(node);
						ownedCtx = localCtx;
						activeAnalyser = node;
					} else {
						localCtx.close().catch(() => {});
					}
				} catch {
					if (ownedCtx) {
						ownedCtx.close().catch(() => {});
						ownedCtx = null;
					}
				}
			}
		}

		const fftSize = activeAnalyser?.fftSize ?? 1024;
		const binCount = activeAnalyser?.frequencyBinCount ?? fftSize / 2;
		const sampleRate =
			ownedCtx?.sampleRate ?? activeAnalyser?.context?.sampleRate ?? 48_000;
		const timeData = new Float32Array(fftSize);
		const freqData = new Uint8Array(binCount);
		const vocalRanges = buildLogVocalRanges(binCount, sampleRate);

		const barHeights = new Float32Array(BAR_COUNT).fill(MIN_BAR_HEIGHT);
		let levelState = INITIAL_AUDIO_LEVEL_STATE;
		let lastLevelTickMs = performance.now();
		let lastReducedStepMs = 0;
		let appliedDpr = 0;
		let rafId: number | null = null;

		const reducedMotionQuery =
			typeof window !== "undefined" && typeof window.matchMedia === "function"
				? window.matchMedia("(prefers-reduced-motion: reduce)")
				: null;

		let ink = "";
		const refreshInk = () => {
			ink = getComputedStyle(canvas).color;
		};
		refreshInk();
		const colorSchemeQuery =
			typeof window !== "undefined" && typeof window.matchMedia === "function"
				? window.matchMedia("(prefers-color-scheme: dark)")
				: null;
		const onThemeChange = () => {
			refreshInk();
			if (!cancelled && rafId === null) {
				renderFrame(performance.now(), true);
			}
		};
		const themeObserver =
			typeof MutationObserver !== "undefined"
				? new MutationObserver(onThemeChange)
				: null;
		if (themeObserver && typeof document !== "undefined") {
			themeObserver.observe(document.documentElement, {
				attributes: true,
				attributeFilter: ["data-theme", "class", "style"],
			});
			if (document.body) {
				themeObserver.observe(document.body, {
					attributes: true,
					attributeFilter: ["data-theme", "class", "style"],
				});
			}
			themeObserver.observe(canvas, {
				attributes: true,
				attributeFilter: ["class", "style"],
			});
		}
		colorSchemeQuery?.addEventListener?.("change", onThemeChange);

		const syncCanvas = (): { width: number; height: number } => {
			const rect = canvas.getBoundingClientRect();
			const width = rect.width;
			const height = rect.height;
			const dpr =
				(typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1;
			const w = Math.max(1, Math.round(width * dpr));
			const h = Math.max(1, Math.round(height * dpr));
			if (canvas.width !== w || canvas.height !== h || appliedDpr !== dpr) {
				canvas.width = w;
				canvas.height = h;
				ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
				appliedDpr = dpr;
			}
			return { width, height };
		};

		const readLiveAudio = (
			now: number,
		): { overall: number; buckets: number[] } => {
			const buckets = new Array<number>(HALF_BUCKETS).fill(0);
			if (
				activeAnalyser &&
				typeof activeAnalyser.getFloatTimeDomainData === "function"
			) {
				activeAnalyser.getFloatTimeDomainData(timeData);
				let sumSq = 0;
				for (let i = 0; i < timeData.length; i += 1) {
					const s = timeData[i] ?? 0;
					sumSq += s * s;
				}
				const rms =
					timeData.length > 0 && Number.isFinite(sumSq)
						? Math.sqrt(sumSq / timeData.length)
						: 0;
				const elapsedTicks = Math.floor(
					((now - lastLevelTickMs) * AUDIO_LEVEL_TICKS_PER_SECOND) / 1000,
				);
				if (elapsedTicks > 0) {
					const step = advanceAudioLevel(
						levelState,
						rms,
						Math.max(0, elapsedTicks - 1),
					);
					levelState = step.state;
					lastLevelTickMs = now;
				}
				const overall = levelState.shown;

				if (typeof activeAnalyser.getByteFrequencyData === "function") {
					activeAnalyser.getByteFrequencyData(freqData);
					for (let k = 0; k < HALF_BUCKETS; k += 1) {
						const [start, end] = vocalRanges[k] ?? [1, 2];
						let sum = 0;
						for (let b = start; b < end; b += 1) {
							sum += (freqData[b] ?? 0) / 255;
						}
						buckets[k] = sum / Math.max(1, end - start);
					}
				} else {
					for (let k = 0; k < HALF_BUCKETS; k += 1) {
						buckets[k] = overall;
					}
				}
				return { overall, buckets };
			}

			// Fallback / Storybook preview driven by explicit `level` prop.
			const external = Math.max(0, Math.min(1, stateRef.current.level ?? 0));
			const phase = now * 0.0045;
			for (let k = 0; k < HALF_BUCKETS; k += 1) {
				const harmonic =
					0.65 +
					0.25 * Math.sin(phase + k * 0.55) +
					0.1 * Math.cos(phase * 1.7 - k * 0.9);
				buckets[k] = Math.max(0, Math.min(1, external * harmonic));
			}
			return { overall: external, buckets };
		};

		const renderFrame = (now: number, forceStatic = false) => {
			const { width, height } = syncCanvas();
			if (width <= 0 || height <= 0) return;
			ctx.clearRect(0, 0, width, height);

			const current = stateRef.current;
			const reducedMotion = reducedMotionQuery?.matches ?? false;
			const maxBarHeight = Math.max(MIN_BAR_HEIGHT, Math.round(height * 0.8));
			const totalSpan = BAR_COUNT * BAR_WIDTH + (BAR_COUNT - 1) * BAR_GAP;
			const scale = totalSpan > width && totalSpan > 0 ? width / totalSpan : 1;
			const barW = BAR_WIDTH * scale;
			const barStep = (BAR_WIDTH + BAR_GAP) * scale;
			const drawSpan = BAR_COUNT * barW + (BAR_COUNT - 1) * (BAR_GAP * scale);
			const startX = (width - drawSpan) / 2;
			const centerY = height / 2;

			const stateAlphaMultiplier =
				current.state === "listening"
					? 0.55
					: current.state === "speaking"
						? 1
						: current.state === "retry"
							? 0.85
							: 0.35;

			const audio =
				current.state === "speaking" || current.state === "listening"
					? readLiveAudio(now)
					: null;

			const canStepSpeaking =
				!reducedMotion ||
				forceStatic ||
				now - lastReducedStepMs >= REDUCED_MOTION_STEP_MS;
			if (current.state === "speaking" && canStepSpeaking) {
				lastReducedStepMs = now;
			}

			for (let i = 0; i < BAR_COUNT; i += 1) {
				const distFromCenter = Math.abs(i - CENTER_INDEX);
				const envelope = BAR_ENVELOPE[i] ?? 0.5;
				let targetHeight = MIN_BAR_HEIGHT;

				if (current.state === "listening") {
					if (reducedMotion) {
						// Static gentle centered silhouette under reduced motion.
						targetHeight = MIN_BAR_HEIGHT + 4 * envelope;
					} else {
						const wavePhase =
							((now % BREATHING_PERIOD_MS) / BREATHING_PERIOD_MS) * Math.PI * 2;
						const ripple =
							0.5 + 0.5 * Math.sin(wavePhase - distFromCenter * 0.32);
						const ambientLift = Math.min(4, (audio?.overall ?? 0) * 10);
						targetHeight =
							MIN_BAR_HEIGHT + (5 * ripple + ambientLift) * envelope;
					}
				} else if (current.state === "speaking") {
					if (canStepSpeaking) {
						const bucket = audio?.buckets[distFromCenter] ?? 0;
						const combined = Math.min(
							1,
							0.55 * (audio?.overall ?? 0) + 0.65 * bucket,
						);
						const dynamicSpan = maxBarHeight - MIN_BAR_HEIGHT;
						targetHeight =
							MIN_BAR_HEIGHT +
							dynamicSpan * Math.min(1, combined * (0.28 + 0.85 * envelope));
					} else {
						targetHeight = barHeights[i] ?? MIN_BAR_HEIGHT;
					}
				} else {
					// retry, paused, idle: settle cleanly flat at floor height.
					targetHeight = MIN_BAR_HEIGHT;
				}

				const prev = barHeights[i] ?? MIN_BAR_HEIGHT;
				if (forceStatic || (reducedMotion && current.state !== "speaking")) {
					barHeights[i] = targetHeight;
				} else {
					const factor = targetHeight >= prev ? ATTACK_FACTOR : RELEASE_FACTOR;
					barHeights[i] = prev + (targetHeight - prev) * factor;
				}
			}

			ctx.fillStyle = ink;
			for (let i = 0; i < BAR_COUNT; i += 1) {
				const h = Math.max(
					MIN_BAR_HEIGHT,
					Math.min(maxBarHeight, barHeights[i] ?? MIN_BAR_HEIGHT),
				);
				ctx.globalAlpha = Math.max(
					0.05,
					Math.min(1, (BAR_ALPHA[i] ?? 0.5) * stateAlphaMultiplier),
				);
				const x = startX + i * barStep;
				const y = centerY - h / 2;
				drawRoundedBar(ctx, x, y, barW, h, BAR_RADIUS * scale);
			}
			ctx.globalAlpha = 1;
		};

		const needsAnimationLoop = (): boolean => {
			const s = stateRef.current.state;
			const reducedMotion = reducedMotionQuery?.matches ?? false;
			if (s === "speaking") return true;
			if (s === "listening") return !reducedMotion;
			return false;
		};

		const loop = (now: number) => {
			if (cancelled) return;
			renderFrame(now, false);
			if (needsAnimationLoop()) {
				rafId = window.requestAnimationFrame(loop);
			} else {
				// Let bars settle cleanly toward floor height if transitioning to retry/paused/idle.
				let settling = false;
				for (let i = 0; i < BAR_COUNT; i += 1) {
					if (
						Math.abs((barHeights[i] ?? MIN_BAR_HEIGHT) - MIN_BAR_HEIGHT) > 0.4
					) {
						settling = true;
						break;
					}
				}
				if (settling && !(reducedMotionQuery?.matches ?? false)) {
					rafId = window.requestAnimationFrame(loop);
				} else {
					rafId = null;
				}
			}
		};

		const wake = () => {
			if (cancelled) return;
			refreshInk();
			if (rafId !== null) return;
			if (
				typeof window !== "undefined" &&
				typeof window.requestAnimationFrame === "function" &&
				(needsAnimationLoop() ||
					(!(reducedMotionQuery?.matches ?? false) &&
						barHeights.some((h) => Math.abs(h - MIN_BAR_HEIGHT) > 0.4)))
			) {
				rafId = window.requestAnimationFrame(loop);
			} else {
				renderFrame(performance.now(), true);
			}
		};
		wakeLoopRef.current = wake;

		renderFrame(performance.now(), !needsAnimationLoop());
		if (
			needsAnimationLoop() &&
			typeof window !== "undefined" &&
			typeof window.requestAnimationFrame === "function"
		) {
			rafId = window.requestAnimationFrame(loop);
		}

		let observer: ResizeObserver | null = null;
		if (typeof ResizeObserver !== "undefined") {
			observer = new ResizeObserver(() => {
				if (!cancelled && rafId === null) {
					renderFrame(performance.now(), true);
				}
			});
			observer.observe(canvas);
		}

		return () => {
			cancelled = true;
			if (wakeLoopRef.current === wake) {
				wakeLoopRef.current = null;
			}
			if (
				rafId !== null &&
				typeof window !== "undefined" &&
				typeof window.cancelAnimationFrame === "function"
			) {
				window.cancelAnimationFrame(rafId);
			}
			observer?.disconnect();
			themeObserver?.disconnect();
			colorSchemeQuery?.removeEventListener?.("change", onThemeChange);
			if (ownedCtx && ownedCtx.state !== "closed") {
				ownedCtx.close().catch(() => {});
			}
		};
	}, [analyser, stream]);

	// Wake or repaint whenever visual state or external preview level changes,
	// without tearing down the shared AudioContext or smoothing buffer.
	// biome-ignore lint/correctness/useExhaustiveDependencies: stateRef holds latest props; this effect strictly triggers wake() on prop transitions.
	useEffect(() => {
		wakeLoopRef.current?.();
	}, [state, clipping, lowSignal, level]);

	return (
		<div
			aria-hidden="true"
			data-voice-lock-waveform=""
			data-voice-lock-waveform-state={state}
			className={cn(
				"relative flex items-center justify-center",
				variant === "hero" ? "h-20 w-full" : "h-10 w-full",
				className,
			)}
		>
			<canvas ref={canvasRef} className={cn("h-full w-full", colorClass)} />
		</div>
	);
};
