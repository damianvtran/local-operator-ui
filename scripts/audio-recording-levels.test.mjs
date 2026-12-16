import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The recording waveform's level pipeline, through the REAL module.
 *
 * WHY THIS FILE EXISTS. The operator's report (via Aida, 2026-09-29) was that
 * the waveform's peaks were unreadable, and the repair is an adaptive gain
 * whose whole point is a claim about a SEQUENCE of levels: quiet speech stays
 * visible, loud input stays bounded, and dynamics between them stay legible
 * rather than flattening at either end. A still cannot show any of those and
 * neither can the app's live path in CI - so the pipeline is a pure reducer
 * and this file drives it tick by tick, the same way the component does.
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT COVER: the canvas drawing (the bars'
 * geometry) and the analyser wiring (that `getFloatTimeDomainData` fills the
 * buffer the reducer reads). The live-app frames in
 * `docs/evidence/stt-recording-display/` own the drawing, and the rig's own
 * run owns the wiring.
 */

const bundle = await build({
	stdin: {
		contents: `
			export {
				AUDIO_HEADROOM,
				AUDIO_LEVEL_GAMMA,
				AUDIO_NOISE_FLOOR,
				AUDIO_REFERENCE_DECAY,
				AUDIO_REFERENCE_FLOOR,
				AUDIO_RELEASE,
				INITIAL_AUDIO_LEVEL_STATE,
				advanceAudioLevel,
			} from "./src/renderer/src/features/chat/components/audio-recording-levels";
			export {
				DICTATION_WAVEFORM_LAYOUT,
				WAVEFORM_DEFAULT_BAR_COUNT,
				WAVEFORM_DEFAULT_BUFFER_CAPACITY,
				WAVEFORM_MIN_DRAW_WIDTH,
				computeWaveformBarLayout,
				levelToBarHeight,
				resolveWaveformBufferCapacity,
				sliceNewestSamples,
			} from "./src/renderer/src/features/chat/components/audio-recording-waveform-layout";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});

const {
	AUDIO_HEADROOM,
	AUDIO_LEVEL_GAMMA,
	AUDIO_REFERENCE_FLOOR,
	AUDIO_RELEASE,
	INITIAL_AUDIO_LEVEL_STATE,
	DICTATION_WAVEFORM_LAYOUT,
	WAVEFORM_DEFAULT_BAR_COUNT,
	WAVEFORM_DEFAULT_BUFFER_CAPACITY,
	WAVEFORM_MIN_DRAW_WIDTH,
	advanceAudioLevel,
	computeWaveformBarLayout,
	levelToBarHeight,
	resolveWaveformBufferCapacity,
	sliceNewestSamples,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/*
 * The pipeline's own ceiling, DERIVED rather than restated: a full-scale input
 * drives the gain to 1/headroom, and the curve compresses that. Pinning the
 * literal here instead would let a constants change silently stop testing
 * anything about the bound.
 */
const BOUNDED_LEVEL = (1 / AUDIO_HEADROOM) ** AUDIO_LEVEL_GAMMA;

/** Drive the reducer over a series of raw amplitudes, as the component does. */
const run = (series, initial = INITIAL_AUDIO_LEVEL_STATE) => {
	let state = initial;
	const levels = [];
	for (const raw of series) {
		const step = advanceAudioLevel(state, raw);
		state = step.state;
		levels.push(step.level);
	}
	return { levels, state };
};

test("quiet speech renders visibly, not as a sliver", () => {
	/*
	 * The defect's own input: a voice that sits well below the analyser's
	 * midpoint. The old linear map drew ~3% of the lane for this; the
	 * normalization must hold it at a readable fraction (the reference floor is
	 * what pins it there) and must never exceed the lane.
	 *
	 * The upper bound is TIGHT on purpose (reviewer round 1, F2): at `<= 1`
	 * this end was vacuous, and a mutation of the reference floor to 0.001 -
	 * which the file's seven checks did not notice - sends quiet speech to
	 * ~0.87, i.e. the quiet end of the lane reading as full voice. The band is
	 * where a steady-state quiet passage must land: above the visible minimum,
	 * below the loud half.
	 */
	const { levels } = run(Array.from({ length: 40 }, () => 0.03));
	assert.ok(
		levels.every((level) => level >= 0.35 && level <= 0.55),
		`quiet speech must stay visible and quiet, got ${JSON.stringify(levels.slice(0, 6))}`,
	);
});

test("loud input is bounded well below the lane's ceiling", () => {
	const { levels } = run(Array.from({ length: 20 }, () => 1));
	assert.ok(
		levels.every(
			(level) => level <= BOUNDED_LEVEL + 1e-9 && level >= BOUNDED_LEVEL - 0.05,
		),
		`a full-scale input must top out at the headroom bound (${BOUNDED_LEVEL.toFixed(3)}), got ${levels[0]}`,
	);
	// The clamp, exercised through the same public surface: out-of-range inputs
	// cannot push the level past the bound either way.
	const over = run(Array.from({ length: 5 }, () => 2.5));
	assert.ok(over.levels.every((level) => level <= BOUNDED_LEVEL + 1e-9));
	assert.equal(run([Number.NaN]).levels[0], 0);
});

test("a full-scale input settles inside the lane's headroom band", () => {
	/*
	 * The bound as ABSOLUTE numbers (reviewer round 1, F2). The test above
	 * derives its expectation from `AUDIO_HEADROOM` itself, so a mutation of
	 * that constant carries the expectation along with it and the suite stays
	 * green - measured: `headroom` 1.25 -> 1.0 and -> 1.05 both passed. The
	 * band pins the margin the constant buys: full scale must land clearly
	 * below the lane's ceiling (a 1.0 headroom would draw at 1.0, a 1.05 at
	 * ~0.97) while staying a full-height reading rather than a squashed one
	 * (1.5 would drop it to ~0.78).
	 */
	const { levels } = run(Array.from({ length: 40 }, () => 1));
	const plateau = levels.at(-1);
	assert.ok(
		plateau >= 0.82 && plateau <= 0.92,
		`a full-scale input must settle inside the headroom band, got ${plateau.toFixed(3)}`,
	);
});

test("dynamics stay visible between a quiet and a loud passage", () => {
	/*
	 * The "not a flat line" half: within one frame's history the reducer must
	 * keep separating a soft syllable from a loud one by a visible margin,
	 * rather than normalizing both to the same height.
	 */
	const alternating = Array.from({ length: 16 }, (_, index) =>
		index % 2 === 0 ? 0.04 : 0.2,
	);
	const { levels } = run(alternating);
	const quiet = levels.filter((_, index) => index % 2 === 0).slice(1);
	const loud = levels.filter((_, index) => index % 2 === 1).slice(1);
	const quietMean = quiet.reduce((a, b) => a + b, 0) / quiet.length;
	const loudMean = loud.reduce((a, b) => a + b, 0) / loud.length;
	assert.ok(
		loudMean - quietMean >= 0.2 && quietMean >= 0.35,
		`the two passages must stay legible apart (quiet ${quietMean.toFixed(2)}, loud ${loudMean.toFixed(2)})`,
	);
});

test("silence draws at the floor rather than at the recent loudness", () => {
	const { levels } = run(Array.from({ length: 10 }, () => 0.005));
	assert.ok(
		levels.every((level) => level <= 0.02),
		JSON.stringify(levels),
	);
});

test("after a loud passage quiet speech becomes visible again", () => {
	/*
	 * The recovery claim, in the shape the strip actually shows: a burst, then
	 * a quiet speaker. Right after the burst the level must DROP (the loud
	 * bars and quiet bars must not merge), then quiet speech must climb
	 * back to a readable height over the following ticks.
	 */
	const { levels } = run(
		[0.6, 0.6, 0.6, 0.6, 0.6].concat(Array(50).fill(0.03)),
	);
	assert.ok(
		levels[6] < 0.35,
		`the post-burst dip must be visible, got ${levels[6].toFixed(2)}`,
	);
	assert.ok(
		levels.at(-1) >= 0.4,
		`quiet speech must recover within the window, got ${levels.at(-1).toFixed(2)}`,
	);
});

test("the level falls with the release rate rather than snapping", () => {
	const { levels } = run([0.6, 0.6, 0.6].concat(Array(4).fill(0)));
	// From the burst's plateau, the fall is eased through the release term:
	// each tick closes half the remaining gap rather than jumping to zero.
	const plateau = levels[2];
	assert.ok(plateau >= 0.8);
	assert.ok(levels[3] > plateau * 0.3 && levels[3] < plateau);
	assert.ok(levels[4] < levels[3] && levels[4] > 0);
	// `AUDIO_RELEASE` is the term doing it: pin the relationship rather than a
	// hand-computed number, so the test survives a retune of the constant.
	assert.ok(AUDIO_RELEASE > 0 && AUDIO_RELEASE <= 1);
});

test("skipping unsampled slots ages both gain and release like silence", () => {
	const { state } = run([0.6]);
	for (const gap of [1, 5, 100]) {
		for (const raw of [0, 0.03]) {
			const expected = run([...Array(gap).fill(0), raw], state).state;
			const actual = advanceAudioLevel(state, raw, gap).state;
			assert.ok(Math.abs(actual.shown - expected.shown) < 1e-12);
			assert.ok(Math.abs(actual.reference - expected.reference) < 1e-12);
		}
	}
});

test("the reducer is pure: same inputs, same outputs, no mutation", () => {
	const frozen = Object.freeze({ ...INITIAL_AUDIO_LEVEL_STATE });
	const first = run([0.02, 0.3, 0.05].concat(Array(5).fill(0.1)), frozen);
	const second = run([0.02, 0.3, 0.05].concat(Array(5).fill(0.1)), frozen);
	assert.deepEqual(first.levels, second.levels);
	assert.equal(frozen.reference, AUDIO_REFERENCE_FLOOR);
	// The reference is strictly positive by construction, so the gain can
	// never divide by zero however quiet the room is.
	assert.ok(first.state.reference > 0);
});

test("dictation keeps slim, evenly spaced bars from a narrow field to a full canvas pane", () => {
	for (const [width, count] of [
		[180, 45],
		[898, 224], // Reported lane: 120 fixed bars used to stretch to 4.49px each.
		[1200, 300],
		[1201, 300], // Crossing capacity shouldn't lose 60 bars at once.
		[1499.5, 300],
	]) {
		const layout = computeWaveformBarLayout({
			...DICTATION_WAVEFORM_LAYOUT,
			bufferCapacity: resolveWaveformBufferCapacity(DICTATION_WAVEFORM_LAYOUT),
			width,
			height: 36,
		});
		assert.ok(layout);
		assert.equal(layout.visibleCount, count);
		assert.equal(layout.slotWidth, Math.max(4, width / 300));
		assert.equal(layout.barWidth, 2);
		assert.equal(layout.barSpacing, layout.slotWidth - 2);
		assert.equal(layout.radius, layout.barWidth / 2);
	}
});

test("responsive bar layout scales cleanly from ultra-narrow to wide panes", () => {
	assert.equal(
		resolveWaveformBufferCapacity({ barPitch: 5 }),
		WAVEFORM_DEFAULT_BUFFER_CAPACITY,
	);
	assert.equal(
		resolveWaveformBufferCapacity({ barCount: 120 }),
		WAVEFORM_DEFAULT_BAR_COUNT,
	);

	// Ultra-narrow (< 12px) and degenerate boxes skip drawing cleanly.
	assert.equal(
		computeWaveformBarLayout({
			width: WAVEFORM_MIN_DRAW_WIDTH - 1,
			height: 24,
			barPitch: 5,
			bufferCapacity: 240,
		}),
		null,
	);
	assert.equal(
		computeWaveformBarLayout({
			width: 300,
			height: 0,
			barPitch: 5,
			bufferCapacity: 240,
		}),
		null,
	);

	// Minimum drawable width (12px) paints crisp bars rather than skipping.
	const tiny = computeWaveformBarLayout({
		width: WAVEFORM_MIN_DRAW_WIDTH,
		height: 24,
		barPitch: 5,
		bufferCapacity: 240,
	});
	assert.ok(tiny);
	assert.equal(tiny.visibleCount, 2);

	// Narrow Team Bridge pane: fewer crisp bars instead of squashing 120 bars.
	const narrow = computeWaveformBarLayout({
		width: 180,
		height: 24,
		barPitch: 5,
		bufferCapacity: 240,
	});
	assert.ok(narrow);
	assert.equal(narrow.visibleCount, 36);
	assert.equal(narrow.slotWidth, 5);
	assert.equal(narrow.barWidth, 3);
	assert.equal(narrow.barSpacing, 2);
	assert.equal(narrow.radius, 1.5);

	// Wide desktop pane: fills edge-to-edge up to buffer capacity without stretching.
	const wide = computeWaveformBarLayout({
		width: 1500,
		height: 24,
		barPitch: 5,
		bufferCapacity: 240,
	});
	assert.ok(wide);
	assert.equal(wide.visibleCount, 240);
	assert.equal(wide.slotWidth, 1500 / 240);
	assert.equal(wide.barWidth, 3);

	// Without a pitch, the fixed count still takes precedence over lane width.
	const fixed = computeWaveformBarLayout({
		width: 600,
		height: 36,
		barCount: 120,
		bufferCapacity: 120,
	});
	assert.ok(fixed);
	assert.equal(fixed.visibleCount, 120);
	assert.equal(fixed.barWidth, 3);
	assert.equal(fixed.barSpacing, 2);
});

test("bar height bounds and newest-samples slicing keep newest speech on the right", () => {
	assert.equal(levelToBarHeight(0, 2, 22), 2);
	assert.equal(levelToBarHeight(1, 2, 22), 22);
	assert.equal(levelToBarHeight(0.5, 2, 22), 12);
	// Out-of-range and NaN values stay strictly within [minBarHeight, maxBarHeight].
	assert.equal(levelToBarHeight(-0.5, 2, 22), 2);
	assert.equal(levelToBarHeight(4, 2, 22), 22);
	assert.equal(levelToBarHeight(Number.NaN, 2, 22), 2);

	const history = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6];
	assert.deepEqual(sliceNewestSamples(history, 3), [0.4, 0.5, 0.6]);
	assert.deepEqual(sliceNewestSamples(history, 10), history);
	assert.deepEqual(sliceNewestSamples(history, 0), []);
});
