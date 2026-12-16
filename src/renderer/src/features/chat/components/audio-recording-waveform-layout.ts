/*
 * PURE BAR-LAYOUT GEOMETRY FOR THE LIVE RECORDING WAVEFORM.
 *
 * Dictation and Team Bridge draw the newest samples at different pitches.
 * Keep their shared geometry testable without a DOM or AudioContext.
 */

/** Skip painting below this CSS width so collapsed panes never draw slivers. */
export const WAVEFORM_MIN_DRAW_WIDTH = 12;

/** Default bar count when the caller doesn't specify a pitch. */
export const WAVEFORM_DEFAULT_BAR_COUNT = 120;

/**
 * Default rolling history capacity in pitch-driven mode: wide desktop panes
 * (up to ~1200px at 5px pitch) fill edge-to-edge without stretching bars, and
 * widening a narrow pane mid-take immediately reveals earlier samples.
 */
export const WAVEFORM_DEFAULT_BUFFER_CAPACITY = 240;

/** Default fraction of each bar slot reserved for spacing (3px bar / 2px gap at 5px pitch). */
export const WAVEFORM_DEFAULT_SPACING_RATIO = 0.4;

/**
 * Equal ink and air keep the accent legible at ~2px per bar. Retain enough
 * history for a full 1200px canvas pane, even when the take starts narrow.
 */
export const DICTATION_WAVEFORM_LAYOUT = {
	barPitch: 4,
	spacingRatio: 0.5,
	bufferCapacity: 300,
} as const;

/** Heights within this margin (px) of `minBarHeight` read as silence / floor. */
export const WAVEFORM_QUIET_BAR_MARGIN = 0.5;

export type WaveformBarLayoutOptions = {
	width: number;
	height: number;
	barCount?: number;
	barPitch?: number;
	bufferCapacity: number;
	spacingRatio?: number;
};

export type WaveformBarLayout = {
	visibleCount: number;
	slotWidth: number;
	barWidth: number;
	barSpacing: number;
	radius: number;
};

/**
 * Determine how many rolling samples the waveform should retain in memory.
 * Pitch-driven strips default to `WAVEFORM_DEFAULT_BUFFER_CAPACITY` so wide
 * viewports fill cleanly; fixed-count lanes retain exactly `barCount`.
 */
export const resolveWaveformBufferCapacity = (options: {
	barCount?: number;
	barPitch?: number;
	bufferCapacity?: number;
}): number => {
	if (
		options.bufferCapacity !== undefined &&
		Number.isFinite(options.bufferCapacity) &&
		options.bufferCapacity >= 1
	) {
		return Math.floor(options.bufferCapacity);
	}
	if (
		options.barPitch !== undefined &&
		Number.isFinite(options.barPitch) &&
		options.barPitch > 0
	) {
		return WAVEFORM_DEFAULT_BUFFER_CAPACITY;
	}
	const count = options.barCount ?? WAVEFORM_DEFAULT_BAR_COUNT;
	return Number.isFinite(count) && count >= 1
		? Math.floor(count)
		: WAVEFORM_DEFAULT_BAR_COUNT;
};

/**
 * Compute visible bar count and per-bar horizontal metrics for the current
 * canvas box. Returns `null` when the box is too narrow (`< 12px`) or zero-height
 * so callers clear stale pixels and skip degenerate drawing.
 */
export const computeWaveformBarLayout = (
	options: WaveformBarLayoutOptions,
): WaveformBarLayout | null => {
	const { width, height, barCount, barPitch, bufferCapacity } = options;
	const rawRatio = options.spacingRatio ?? WAVEFORM_DEFAULT_SPACING_RATIO;
	const spacingRatio = Number.isFinite(rawRatio)
		? Math.min(0.95, Math.max(0, rawRatio))
		: WAVEFORM_DEFAULT_SPACING_RATIO;
	if (
		!Number.isFinite(width) ||
		!Number.isFinite(height) ||
		width < WAVEFORM_MIN_DRAW_WIDTH ||
		height <= 0 ||
		!Number.isFinite(bufferCapacity) ||
		bufferCapacity < 1
	) {
		return null;
	}
	const capacity = Math.floor(bufferCapacity);
	let visibleCount: number;
	let slotWidth: number;
	let barWidth: number;
	if (barPitch !== undefined && Number.isFinite(barPitch) && barPitch > 0) {
		// Dividing 898px among 224 slots gives every stroke a different
		// subpixel phase. Clip the spare part of a slot at the left instead.
		// Beyond capacity spread the gaps continuously, never the ink.
		visibleCount = Math.min(
			capacity,
			Math.max(1, Math.floor(width / barPitch)),
		);
		slotWidth = Math.max(barPitch, width / capacity);
		barWidth = barPitch * (1 - spacingRatio);
	} else {
		const fixed =
			barCount !== undefined && Number.isFinite(barCount) && barCount >= 1
				? Math.floor(barCount)
				: WAVEFORM_DEFAULT_BAR_COUNT;
		visibleCount = Math.min(capacity, fixed);
		slotWidth = width / visibleCount;
		barWidth = slotWidth * (1 - spacingRatio);
	}
	const barSpacing = slotWidth - barWidth;
	return {
		visibleCount,
		slotWidth,
		barWidth,
		barSpacing,
		radius: barWidth / 2,
	};
};

/**
 * Return the newest `visibleCount` samples from the history buffer in
 * oldest-to-newest (left-to-right) display order.
 */
export const sliceNewestSamples = (
	history: readonly number[],
	visibleCount: number,
): readonly number[] => {
	if (!Number.isFinite(visibleCount) || visibleCount <= 0) {
		return [];
	}
	const count = Math.floor(visibleCount);
	if (count >= history.length) {
		return history;
	}
	return history.slice(history.length - count);
};

/**
 * Map a normalized level (0..1) into a bounded bar height in CSS pixels.
 * Non-finite inputs settle at the floor rather than propagating NaN to canvas.
 */
export const levelToBarHeight = (
	level: number,
	minBarHeight: number,
	maxBarHeight: number,
): number => {
	const low = Math.min(minBarHeight, maxBarHeight);
	const high = Math.max(minBarHeight, maxBarHeight);
	const clamped = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
	return low + clamped * (high - low);
};
