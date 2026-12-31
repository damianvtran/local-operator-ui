/**
 * Inline chart geometry, palette and interaction (inline chart spec sections
 * 1-6), pinned the way the three surfaces share them.
 *
 * WHY THESE. The operator reported axes that were "not proper", a squashed
 * scale, a tiny pie labelled in separate rows, slices that differed only by
 * shade, and no way to read a point's value. Each test below pins one of the
 * spec's numbers or behaviours that answer that report, so a later refactor
 * cannot quietly bring the old behaviour back:
 *
 *  - nice ticks and the zero rule (the operator's 84-154 USD series reads 80-160),
 *  - x-label thinning (32 labels at 360px never overlap; first and last shown),
 *  - the derived chart palette's golden vectors (relay web and React Native pin
 *    the same four vectors) and its 3.05:1 floor on every built-in palette,
 *  - pie folding into "Other (n)",
 *  - the one-tab-stop keyboard model and the collapsed "Chart data" disclosure,
 *    mounted in jsdom against the production host component.
 *
 * Harness: `account-profile-editor-dom.test.mjs`'s esbuild bundle with React
 * external and jsdom installed before the bundle is evaluated.
 */

import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import {
	CHART_SLOTS,
	chartDistance,
	chartGrounds,
	chartPalette,
} from "../src/shared/theme-engine/chart-palette.mjs";
import { ratio } from "../src/shared/theme-engine/color.mjs";
import { composeTheme } from "../src/shared/theme-engine/compose.mjs";
import { paletteBlock } from "../src/shared/theme-engine/css.mjs";
import { hexToOklch } from "../src/shared/theme-engine/oklch.mjs";
import { loadPalettes } from "./palette-source.mjs";
import { fastTestBundlePlugins } from "./test-bundle-plugins.mjs";

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/chat/canonical/inline-chart-model";',
			'export { InlineUiHost } from "./src/renderer/src/features/chat/canonical/inline-ui-host";',
			'export { compactTickFormat, placeTooltip, besideRoom, resetTextMeasurer, textWidth, TAP_SLOP } from "./src/renderer/src/features/chat/canonical/inline-chart-frame";',
			'export { heatFill, HEAT_FLOOR } from "./src/renderer/src/features/chat/canonical/inline-heatmap-chart";',
			'export { useEffect, useLayoutEffect, useState } from "react";',
			'export { setLocale } from "./src/renderer/src/shared/i18n";',
			'export { createElement } from "react";',
			'export { createRoot } from "react-dom/client";',
			'export { act } from "react";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	packages: "external",
	plugins: fastTestBundlePlugins({ keepLocales: ["en", "ur"] }),
	tsconfig: "tsconfig.app.json",
});
const bundlePath = new URL(
	`./_inline-chart-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);

/* The DOM arrives before the bundle so react-dom sees a window when it is first
   evaluated (see account-profile-editor-dom.test.mjs for why that matters). */
const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html>", { url: "http://localhost/" });
const { window } = dom;
// jsdom lays nothing out: every chart measures its box as 760px wide (the
// spec's wide reference width) unless a test sets `data-width` on a parent.
Object.defineProperty(window.HTMLElement.prototype, "clientWidth", {
	configurable: true,
	get() {
		const sized = this.closest?.("[data-width]");
		return sized ? Number(sized.getAttribute("data-width")) : 760;
	},
});
// No canvas in jsdom: the renderer falls back to its 6.6px-per-char estimate.
window.HTMLCanvasElement.prototype.getContext = () => null;
const shims = {
	window,
	document: window.document,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback) => setTimeout(callback, 0),
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
};
for (const key of [
	"Element",
	"Node",
	"HTMLElement",
	"HTMLButtonElement",
	"HTMLDivElement",
	"SVGElement",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"PointerEvent",
	"Event",
	"CustomEvent",
	"MutationObserver",
]) {
	if (key in window) shims[key] = window[key];
}
const originals = new Map();
for (const [key, value] of Object.entries(shims)) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia ??= () => ({
	matches: false,
	addEventListener() {},
	removeEventListener() {},
});

const chart = await import(bundlePath.href);
await unlink(bundlePath);
const { InlineUiHost, setLocale, createElement: h, createRoot, act } = chart;
setLocale("en");

const mounted = [];
const mount = async (value, width = 760) => {
	const container = document.createElement("div");
	container.setAttribute("data-width", String(width));
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => root.render(h(InlineUiHost, { value })));
	mounted.push(root);
	return container;
};
after(async () => {
	for (const root of mounted) await act(async () => root.unmount());
	window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

// The operator's Datadog spend series (screenshot, 2026-11-26).
const SPEND = {
	type: "line",
	title: "Datadog daily allocated spend through Nov 24 (UTC)",
	unit: "USD",
	data: [
		["Nov 16", 153.66],
		["Nov 17", 143.37],
		["Nov 18", 140.61],
		["Nov 19", 141.67],
		["Nov 20", 126.94],
		["Nov 21", 118.38],
		["Nov 22 · PDF ends", 109.2],
		["Nov 23", 124.37],
		["Nov 24 · rollout", 84.04],
	],
};

// ---- section 1-2: geometry -------------------------------------------------

test("plot height follows clamp(180, round(W x 0.34), 240)", () => {
	assert.equal(chart.plotHeight(760), 240);
	assert.equal(chart.plotHeight(360), 180);
	assert.equal(chart.plotHeight(600), 204);
	assert.equal(chart.plotHeight(2000), 240);
	assert.equal(chart.donutDiameter(760), 200);
	assert.equal(chart.donutDiameter(360), 180);
	assert.equal(chart.donutDiameter(190), 158);
});

test("nice ticks: the operator's 84-154 series reads 80-160 in steps of 20, without 0", () => {
	const values = SPEND.data.map(([, n]) => n);
	const wide = chart.niceTicks(values, 240, "near");
	assert.deepEqual(wide.ticks, [80, 100, 120, 140, 160]);
	assert.equal(wide.step, 20);
	assert.equal(chart.tickTarget(240), 5);
	// X1: the target never drops below 4, so the 180px narrow plot reads the
	// same 80-160 axis instead of 50-200 (design review D4).
	assert.equal(chart.tickTarget(180), 4);
	assert.equal(chart.tickTarget(120), 4);
	const narrow = chart.niceTicks(values, 180, "near");
	assert.deepEqual(narrow.ticks, [80, 100, 120, 140, 160]);
	assert.equal(narrow.step, 20);
});

test("tiny domains keep distinct ticks (no toFixed collapse to 0)", () => {
	const ticks = chart.niceTicks([1e-300, 2e-300], 240, "near");
	assert.equal(
		new Set(ticks.ticks).size,
		ticks.ticks.length,
		String(ticks.ticks),
	);
	assert.ok(ticks.min <= 1e-300 && ticks.max >= 2e-300);
	// Float noise still rounds away.
	assert.deepEqual(
		chart.niceTicks([0, 0.25, 0.4], 240, "always").ticks,
		[0, 0.1, 0.2, 0.3, 0.4],
	);
});

test("nice ticks: steps come from {1, 2, 2.5, 5} x 10^k and carry the step's decimals", () => {
	for (const [values, height] of [
		[[0.12, 0.93], 240],
		[[3, 17], 240],
		[[-42, 61], 180],
		[[1_234, 98_765], 240],
		[[0.0003, 0.0021], 200],
	]) {
		const ticks = chart.niceTicks(values, height, "always");
		const exponent = Math.floor(Math.log10(ticks.step));
		const mantissa = Number((ticks.step / 10 ** exponent).toFixed(6));
		assert.ok([1, 2, 2.5, 5].includes(mantissa), `${values}: ${ticks.step}`);
		assert.ok(ticks.ticks.length <= chart.tickTarget(height) + 1);
		assert.ok(ticks.min <= Math.min(0, ...values));
		assert.ok(ticks.max >= Math.max(0, ...values));
		for (const tick of ticks.ticks)
			assert.equal(
				Number(tick.toFixed(ticks.decimals)),
				tick,
				`${tick} carries more than ${ticks.decimals} decimals`,
			);
	}
	assert.equal(chart.niceTicks([0, 0.25, 0.4], 240, "always").step, 0.1);
	assert.equal(chart.niceTicks([0, 7.5], 240, "always").decimals, 0);
});

test("the zero rule: bars always include 0, lines only when 0 is within a third of the range", () => {
	assert.equal(chart.niceTicks([84, 154], 240, "always").min, 0);
	assert.ok(chart.niceTicks([84, 154], 240, "near").min > 0);
	// 0 lies within [min - range/3, max + range/3]: included.
	assert.equal(chart.niceTicks([20, 80], 240, "near").min, 0);
	// Negatives keep their own minimum.
	assert.ok(chart.niceTicks([-12, 30], 240, "always").min <= -12);
	// Flat data pads 10% of the value, or 1 at zero.
	const flat = chart.niceTicks([50, 50, 50], 240, "near");
	assert.ok(
		flat.min <= 45 && flat.max >= 55 && flat.min > 0,
		String(flat.ticks),
	);
	const zero = chart.niceTicks([0, 0], 240, "near");
	assert.ok(zero.min <= -1 && zero.max >= 1);
	assert.deepEqual(chart.PERCENT_TICKS.ticks, [0, 25, 50, 75, 100]);
});

test("bar breaks require one sign and at least twice the visible span after rounding", () => {
	assert.deepEqual(
		chart.barBreakTicks([41, 59], 180)?.ticks,
		[40, 45, 50, 55, 60],
	);
	assert.deepEqual(
		chart.barBreakTicks([-59, -41], 180)?.ticks,
		[-60, -55, -50, -45, -40],
	);
	for (const values of [
		[36, 59],
		[0, 85, 97],
		[-85, 97],
		[90, 90],
	]) {
		assert.equal(chart.barBreakTicks(values, 180), null, String(values));
	}
});

test("padded domains are finite and inclusive at chart number limits", () => {
	const large = Number.MAX_SAFE_INTEGER;
	const tiny = Number.MIN_VALUE;
	for (const values of [
		[large - 1, large],
		[-large, -large + 1],
		[large, large],
		[-large, large],
		[tiny, tiny],
		[tiny, 2 * tiny],
		[-tiny, tiny],
		[1e-309, 1.00000000001e-309],
	]) {
		const [lo, hi] = [Math.min(...values), Math.max(...values)];
		for (const ticks of [
			chart.niceTicks(values, 180, "near"),
			...chart.dualAxisTicks(values, values, 180),
		]) {
			assert.ok(ticks.min < lo && ticks.max > hi, `${values}: ${ticks.ticks}`);
			assert.ok(Number.isFinite(ticks.step) && ticks.step > 0);
			assert.ok(
				ticks.ticks.every(
					(tick, i) =>
						Number.isFinite(tick) && (i === 0 || tick > ticks.ticks[i - 1]),
				),
			);
			const at = chart.project(ticks, 12, 192);
			for (const n of values) assert.ok(at(n) > 12 && at(n) < 192);
		}
	}
});

function axisRows({ ticks, min, max }, height) {
	// Independent of the selection routine: compare the projected pixel rows
	// from each domain, not a loop index or a shared label coordinate.
	return ticks.map(
		(value) => Math.round(12 + height * ((max - value) / (max - min))) + 0.5,
	);
}

test("dual grids coarsen when decimal rounding makes same-count ticks miss the grid", () => {
	const height = 240;
	const [normalLeft, normalRight] = chart.dualAxisTicks(
		[62, 92],
		[128, 182],
		height,
	);
	assert.deepEqual(normalLeft.ticks, [60, 70, 80, 90, 100]);
	assert.deepEqual(normalRight.ticks, [120, 140, 160, 180, 200]);
	for (const sign of [1, -1]) {
		const integer = 1125899906842621;
		const values = [sign * (integer - 0.25), sign * integer];
		const [left, right] = chart.dualAxisTicks([85, 97], values, height);
		assert.ok(
			right.min < Math.min(...values) && right.max > Math.max(...values),
		);
		// The finer 0.2 candidate has alternating ULP spacings. Quarters are
		// representable here and give an actual linear grid, for either sign.
		assert.equal(right.step, 0.25);
		assert.ok(
			right.ticks
				.slice(1)
				.every((tick, i) => tick - right.ticks[i] === right.step),
		);
		assert.deepEqual(axisRows(right, height), axisRows(left, height));
	}
	const tiny = Number.MIN_VALUE;
	const [left, right] = chart.dualAxisTicks([85, 97], [-tiny, tiny], height);
	assert.ok(right.min < -tiny && right.max > tiny);
	assert.deepEqual(axisRows(right, height), axisRows(left, height));
});

test("dual grids keep tight decimal bounds when aligned rows straddle a snap boundary", () => {
	const height = chart.plotHeight(532);
	assert.equal(height, 181);
	const [left, right] = chart.dualAxisTicks(
		[1.28, 1.82],
		[0.062, 0.092],
		height,
	);
	assert.deepEqual(left.ticks, [1.2, 1.4, 1.6, 1.8, 2]);
	assert.deepEqual(right.ticks, [0.06, 0.07, 0.08, 0.09, 0.1]);
	const top = chart.PLOT_MARGIN.top;
	const leftY = chart.project(left, top, top + height);
	const rightY = chart.project(right, top, top + height);
	for (const [index, tick] of right.ticks.entries()) {
		const delta = Math.abs(rightY(tick) - leftY(left.ticks[index]));
		assert.ok(delta <= 2 * Number.EPSILON * height, `${tick}: ${delta}px`);
	}
});

test("ticks go compact from 10 000; values never do", () => {
	assert.equal(
		chart.compactTicks(chart.niceTicks([0, 12_500], 240, "always")),
		true,
	);
	// The DOMAIN decides: 9 000 rounds out to a 10 000 top tick, so it is compact too.
	assert.equal(
		chart.compactTicks(chart.niceTicks([0, 9_000], 240, "always")),
		true,
	);
	assert.equal(
		chart.compactTicks(chart.niceTicks([0, 8_000], 240, "always")),
		false,
	);
});

test("compact tick labels are unique per axis: the fewest exact decimals, else full numbers", () => {
	const labelsOf = (values, locale = "en") => {
		const ticks = chart.niceTicks(values, 240, "near");
		const format = chart.compactTickFormat(locale, ticks.ticks);
		return format ? ticks.ticks.map((tick) => format.format(tick)) : null;
	};
	// Code review R1's repros: one decimal printed 10.1K twice and 1M five times.
	const tightTicks = [10_050, 10_100, 10_150, 10_200, 10_250, 10_300];
	const tight = tightTicks.map(
		chart.compactTickFormat("en", tightTicks).format,
	);
	assert.deepEqual(tight, [
		"10.05K",
		"10.10K",
		"10.15K",
		"10.20K",
		"10.25K",
		"10.30K",
	]);
	const millionTicks = [1_000_000, 1_001_000, 1_002_000, 1_003_000, 1_004_000];
	const million = millionTicks.map(
		chart.compactTickFormat("en", millionTicks).format,
	);
	assert.deepEqual(million, ["1.000M", "1.001M", "1.002M", "1.003M", "1.004M"]);
	// Whole steps stay whole after padding; a 2.5K step keeps one decimal.
	assert.deepEqual(labelsOf([0, 4e12]), ["-2T", "0", "2T", "4T", "6T"]);
	const quarters = [0, 2_500, 5_000, 7_500, 10_000];
	const quarterFormat = chart.compactTickFormat("en", quarters);
	assert.deepEqual(
		quarters.map((tick) => quarterFormat.format(tick)),
		["0.0", "2.5K", "5.0K", "7.5K", "10.0K"],
	);
	// More than 3 decimals of mantissa: full grouped numbers instead (null).
	assert.equal(chart.compactTickFormat("en", [1_000_000, 1_000_050]), null);
	// Locales with other compact scales stay unique too.
	for (const locale of ["zh-CN", "hi", "fr", "ru"])
		for (const values of [
			[10_050, 10_300],
			[1_000_000, 1_004_000],
		]) {
			const labels = labelsOf(values, locale);
			if (labels)
				assert.equal(
					new Set(labels).size,
					labels.length,
					`${locale}: ${labels}`,
				);
		}
});

test("units: no space before %, ‰ and degrees, one space otherwise", () => {
	assert.equal(chart.withUnit("38.2", "%"), "38.2%");
	assert.equal(chart.withUnit("21", "°C"), "21°C");
	assert.equal(chart.withUnit("140.61", "USD"), "140.61 USD");
	assert.equal(chart.withUnit("7"), "7");
	assert.equal(chart.withUnit("7", ""), "7");
	assert.equal(chart.withUnit("90", "°"), "90°");
	assert.equal(chart.withUnit("3", "‰"), "3‰");
	// The author's label passes through verbatim, even one that reads like a
	// byte unit: the spec's numbers are already in that unit, so no rescaling
	// or locale unit symbol applies (see `withUnit`'s doc on the size guard).
	assert.equal(chart.withUnit("2.5", "MB"), "2.5 MB");
	assert.equal(chart.withUnit("12", "req/s"), "12 req/s");
	assert.equal(chart.axisText("Nov 24 · rollout"), "Nov 24");
	assert.equal(chart.axisText("Nov 24"), "Nov 24");
});

test("label planning: real anchored boxes keep 4px apart for any count and length", () => {
	const measure = (text) => Array.from(text).length * 6.6;
	const words = [
		"Q",
		"Nov 24",
		"2026-11-01",
		"Week 3 of the quarterly reporting period",
		"2025-11-16 14:00 UTC",
	];
	for (const width of [200, 360, 520, 760]) {
		const x0 = 40;
		const x1 = width - 12;
		for (let n = 1; n <= 32; n++) {
			for (const [w, word] of words.entries()) {
				const texts = Array.from({ length: n }, (_, i) =>
					`${word} ${(i * 7 + w) % 13}`.slice(0, 4 + ((i * 11 + w * 5) % 40)),
				);
				for (const line of [true, false]) {
					const slot = line ? (n > 1 ? (x1 - x0) / (n - 1) : 0) : (x1 - x0) / n;
					const xs = texts.map((_, i) =>
						line
							? n > 1
								? x0 + i * slot
								: (x0 + x1) / 2
							: x0 + (i + 0.5) * slot,
					);
					const anchors = texts.map((_, i) =>
						line && n > 1
							? i === 0
								? "start"
								: i === n - 1
									? "end"
									: "middle"
							: "middle",
					);
					const placed = chart.planXLabels({
						texts,
						xs,
						anchors,
						bounds: [0, width],
						measure,
					});
					const where = `W ${width} n ${n} ${word} ${line ? "line" : "bars"}`;
					assert.equal(placed[0].index, 0, `${where}: first shown`);
					if (n > 1 && width >= 200)
						assert.equal(placed.at(-1).index, n - 1, `${where}: last shown`);
					for (const label of placed) {
						const [left, right] = chart.labelBox(
							label.x,
							measure(label.text),
							label.anchor,
						);
						assert.ok(
							Math.abs(left - label.left) < 1e-9 &&
								Math.abs(right - label.right) < 1e-9,
						);
						const full = texts[label.index];
						assert.ok(
							label.text === full ||
								(label.text.endsWith("…") &&
									full.startsWith(label.text.slice(0, -1).trimEnd())),
							`${where}: ${label.text} is not ${full} or its truncation`,
						);
					}
					for (let i = 1; i < placed.length; i++)
						assert.ok(
							placed[i - 1].right + chart.LABEL_MIN_GAP <=
								placed[i].left + 1e-9,
							`${where}: labels ${placed[i - 1].index} and ${placed[i].index} overlap (${placed[i - 1].right} vs ${placed[i].left})`,
						);
				}
			}
		}
	}
	// Short labels at a roomy width all show.
	assert.deepEqual(
		chart
			.planXLabels({
				texts: ["A", "B", "C"],
				xs: [40, 200, 360],
				anchors: ["start", "middle", "end"],
				bounds: [0, 372],
				measure,
			})
			.map(({ index }) => index),
		[0, 1, 2],
	);
});

test("horizontal bars for many categories, long labels, or narrow and more than six", () => {
	const short = ["A", "B", "C"];
	assert.equal(chart.barsHorizontal(short, 760), false);
	assert.equal(chart.barsHorizontal(Array(13).fill("A"), 760), true);
	assert.equal(chart.barsHorizontal(["North America West"], 760), true);
	assert.equal(chart.barsHorizontal(Array(7).fill("A"), 400), true);
	assert.equal(chart.barsHorizontal(Array(7).fill("A"), 760), false);
});

// ---- section 3: pie folding ------------------------------------------------

test("pie: more than seven items fold the smallest into Other (n), last and colourless", () => {
	const data = Array.from({ length: 12 }, (_, i) => [`Item ${i + 1}`, 12 - i]);
	const slices = chart.pieSlices(
		[...data].reverse(),
		(count) => `Other (${count})`,
	);
	assert.equal(slices.length, 7);
	assert.deepEqual(
		slices.slice(0, 6).map((slice) => slice.label),
		["Item 1", "Item 2", "Item 3", "Item 4", "Item 5", "Item 6"],
	);
	assert.deepEqual(
		slices.map((slice) => slice.slot),
		[0, 1, 2, 3, 4, 5, null],
	);
	const other = slices[6];
	assert.equal(other.label, "Other (6)");
	assert.equal(other.amount, 6 + 5 + 4 + 3 + 2 + 1);
	assert.equal(other.folded.length, 6);
	const total = slices.reduce((sum, slice) => sum + slice.share, 0);
	assert.ok(Math.abs(total - 1) < 1e-12);
	assert.equal(slices[0].start, 0);
	assert.equal(slices.at(-1).end, Math.PI * 2);
	// Seven or fewer: no fold, sorted descending.
	const few = chart.pieSlices(
		[
			["a", 1],
			["b", 3],
			["c", 2],
		],
		() => "Other",
	);
	assert.deepEqual(
		few.map((slice) => slice.label),
		["b", "c", "a"],
	);
	assert.ok(few.every((slice) => slice.slot !== null));
});

test("label relaxation keeps order, an 18px gap and the bounds", () => {
	const ys = chart.relaxLabels([10, 12, 14, 200], 18, 8, 216);
	assert.deepEqual(ys.slice(0, 3), [10, 28, 46]);
	assert.equal(ys[3], 200);
	const squeezed = chart.relaxLabels([200, 205, 210], 18, 8, 216);
	assert.deepEqual(squeezed, [180, 198, 216]);
	assert.equal(chart.inRingInk("#FFFFFF"), "#000");
	assert.equal(chart.inRingInk("#1762B6"), "#fff");
	// Mid grey: black reaches 4.68:1, white 4.49:1, so black.
	assert.equal(chart.inRingInk("#777777"), "#000");
	assert.equal(chart.inRingInk("currentColor"), null);
});

// ---- section 4: colour -----------------------------------------------------

test("chart palette: golden vectors (shared with relay web and React Native)", () => {
	const golden = [
		[
			"localOperatorDark",
			["#1d1b17", "#26221c", "#2a261d"],
			"#38c96a",
			"#38C96A #92C1FD #17B6A8 #DCBC33 #AD87ED #FF96D3 #E18528",
		],
		[
			"localOperatorLight",
			["#f2ede3", "#f7f5ee", "#fcfbf7"],
			"#137742",
			"#137742 #1762B6 #059488 #9B3876 #977E0D #915006 #8F68CB",
		],
		[
			"highContrastLight",
			["#E6E6E6", "#F2F2F2", "#fafafa"],
			"#0846C1",
			"#0846C1 #756208 #159085 #9B3876 #CA5551 #107823 #8F68CB",
		],
		[
			"dracula",
			["#1D1F2B", "#232539", "#232539"],
			"#C096FC",
			"#C096FC #DCBC33 #17B6A8 #7BD77F #E18528 #FF96D3 #ED756E",
		],
	];
	for (const [name, grounds, accent, expected] of golden)
		assert.equal(chartPalette({ grounds, accent }).join(" "), expected, name);
});

const assertPalette = (name, palette) => {
	const grounds = chartGrounds(palette);
	const slots = chartPalette({ grounds, accent: palette.accent });
	assert.equal(slots.length, CHART_SLOTS, name);
	assert.equal(
		slots[0],
		palette.accent.toUpperCase(),
		`${name}: slot 1 is the accent`,
	);
	assert.equal(new Set(slots).size, CHART_SLOTS, `${name}: duplicate slot`);
	for (const slot of slots.slice(1))
		for (const ground of grounds)
			assert.ok(
				ratio(slot, ground) >= 3.05,
				`${name}: ${slot} on ${ground} is ${ratio(slot, ground).toFixed(2)}:1`,
			);
	// Distinct hues, not shades: derived slots sit on different base hues.
	const hues = slots.slice(1).map((slot) => Math.round(hexToOklch(slot).h));
	for (let i = 0; i < hues.length; i++)
		for (let j = i + 1; j < hues.length; j++) {
			const gap = Math.abs(hues[i] - hues[j]) % 360;
			assert.ok(Math.min(gap, 360 - gap) > 20, `${name}: hues ${hues}`);
		}
	return slots;
};

test("chart palette on every built-in palette: >= 3.05:1 on every ground, distinct hues", () => {
	const palettes = loadPalettes();
	assert.equal(palettes.length, 59);
	let minimumPair = Number.POSITIVE_INFINITY;
	for (const { id, palette } of palettes) {
		const slots = assertPalette(id, palette);
		for (let i = 0; i < slots.length; i++)
			for (let j = i + 1; j < slots.length; j++)
				minimumPair = Math.min(minimumPair, chartDistance(slots[i], slots[j]));
		// The emitter writes them, so built-ins get the tokens from the build.
		const block = paletteBlock(id, palette);
		for (let n = 1; n <= CHART_SLOTS; n++)
			assert.match(block, new RegExp(`--lo-chart-${n}: ${slots[n - 1]};`));
	}
	assert.ok(minimumPair > 0, String(minimumPair));
});

test("a composed palette (contrast preset + custom accent) derives its own chart slots", () => {
	const dark = loadPalettes().find(({ id }) => id === "localOperatorDark");
	const composed = composeTheme(dark.palette, {
		id: dark.id,
		contrast: 50,
		accent: { kind: "custom", hex: "#E0457B" },
	});
	assert.equal(composed.identity, false);
	const slots = assertPalette("composed", composed.palette);
	const block = paletteBlock(composed.id, composed.palette);
	assert.match(block, new RegExp(`--lo-chart-1: ${slots[0]};`));
	assert.notEqual(slots[0], "#38C96A");
	// A partial palette (no flat canvas/accent) emits no chart lines at all.
	assert.doesNotMatch(
		paletteBlock("partial", { mode: "dark", ink: "#ffffff" }),
		/--lo-chart-/,
	);
});

// ---- sections 1, 5, 6: the mounted renderer ---------------------------------

// The plot's SVG (inside the focus root), not a legend swatch's.
const svgOf = (container) =>
	container.querySelector("[role=group] svg[viewBox]");
const tabStops = (container) =>
	[...container.querySelectorAll("[tabindex]")].filter(
		(node) => node.getAttribute("tabindex") === "0",
	);
const press = async (node, key) =>
	act(async () => {
		node.dispatchEvent(
			new window.KeyboardEvent("keydown", { key, bubbles: true }),
		);
	});
const liveText = (container) =>
	container.querySelector('[aria-live="polite"]').textContent;
const chartDescriptions = (container) =>
	tabStops(container)[0]
		.getAttribute("aria-describedby")
		.split(" ")
		.map((id) => document.getElementById(id));
const rangeOf = (container) =>
	chartDescriptions(container).find((node) => !node.hidden);
const barsOf = (container) => [
	...svgOf(container).querySelectorAll('path[fill="currentColor"]'),
];
const barSubpaths = (bar) =>
	bar
		.getAttribute("d")
		.split("M ")
		.slice(1)
		.map((part) => part.trim().split(" "));

test("the line chart is drawn at its measured size: 240px plot at 760, 180 at 360", async () => {
	for (const [width, plot] of [
		[760, 240],
		[360, 180],
	]) {
		const container = await mount(SPEND, width);
		const svg = svgOf(container);
		const height = plot + 12 + 24;
		assert.equal(svg.getAttribute("viewBox"), `0 0 ${width} ${height}`);
		assert.equal(svg.getAttribute("width"), String(width));
		assert.equal(svg.getAttribute("height"), String(height));
		assert.notEqual(svg.getAttribute("preserveAspectRatio"), "none");
	}
});

test("the operator's series: ticks 80–160, unit in the heading and disclosed range, annotation only in the data", async () => {
	const container = await mount(SPEND);
	const texts = [...svgOf(container).querySelectorAll("text")].map(
		(node) => node.textContent,
	);
	for (const tick of ["80", "100", "120", "140", "160"])
		assert.ok(texts.includes(tick), `${tick} missing from ${texts}`);
	assert.ok(!texts.includes("0"));
	assert.ok(texts.includes("Nov 24"));
	assert.ok(!texts.some((text) => text.includes("rollout")));
	assert.ok(!texts.some((text) => text.includes("USD")));
	assert.equal(container.querySelector("figcaption + div").textContent, "USD");
	assert.equal(
		rangeOf(container).textContent,
		"Shown range: 80 USD to 160 USD.",
	);
});

test("clustered grouped bars visibly omit the dead range without losing zero", async () => {
	const box = await mount({
		type: "series",
		title: "Sample pass rates by group",
		unit: "%",
		mode: "grouped",
		labels: [
			"Alpha",
			"Bravo",
			"Charlie",
			"Delta",
			"Echo",
			"Foxtrot",
			"Golf",
			"Hotel",
			"India",
			"Juliet",
			"Kilo",
			"Lima",
			"Mike",
		],
		series: [
			{
				label: "Sample A",
				values: [89, 87, 94, 91, 95, 86, 93, 89, 91, 87, 96, 91, 90],
			},
			{
				label: "Sample B",
				values: [92, 85, 91, 94, 96, 88, 90, 93, 89, 91, 97, 93, 92],
			},
		],
	});
	const svg = svgOf(box);
	const ticks = [...svg.querySelectorAll("g > text")];
	assert.deepEqual(
		ticks.map((node) => node.textContent),
		["0", "80", "85", "90", "95", "100"],
	);
	assert.equal(rangeOf(box).textContent, "Axis break: 0% to 80% omitted.");
	assert.ok(svg.querySelector('path[fill="none"].stroke-ink-muted'));
	const bars = barsOf(box);
	assert.equal(bars.length, 26);
	const zero = Number(ticks[0].getAttribute("y")) - 0.5;
	for (const bar of bars) {
		const [main, stub] = barSubpaths(bar);
		assert.equal(
			Number(stub[1]),
			zero,
			"every stub starts at the actual zero tick",
		);
		assert.ok(
			Math.min(Number(stub[3]), Number(stub[6])) - Number(main[1]) >= 10,
			"the subpaths leave a real gap",
		);
	}
	const [, stub] = barSubpaths(bars[1]);
	const x = (Number(stub[0]) + Number(stub[5])) / 2;
	await pointer(svg, "pointermove", { x, y: zero - 2, pointerType: "mouse" });
	assert.equal(liveText(box), "Alpha, Sample B, 92%, 1 of 13");
	await pointer(svg, "pointermove", {
		x,
		y: Number(ticks[2].getAttribute("y")),
		pointerType: "mouse",
	});
	assert.equal(liveText(box), "Alpha, Sample B, 92%, 1 of 13");
	const root = tabStops(box)[0];
	await act(async () => root.focus());
	await press(root, "End");
	assert.ok(liveText(box).startsWith("Mike, "));
	assert.equal(
		chartDescriptions(box)[1].querySelectorAll("tbody tr").length,
		13,
	);
});

const horizontalSample = (sign) => ({
	type: "bar",
	title: "Sample changes by group",
	unit: "%",
	data: [85, 89, 91, 94, 90, 88, 97.25].map((n, i) => [
		`Sample group ${i + 1}`,
		sign * n,
	]),
});

function assertTickFit(nodes, width) {
	const boxes = [...nodes]
		.map((node) =>
			chart.labelBox(
				Number(node.getAttribute("x")),
				Array.from(node.textContent).length * 6.6,
				node.getAttribute("text-anchor"),
			),
		)
		.sort((a, b) => a[0] - b[0]);
	for (let i = 0; i < boxes.length; i++) {
		const [left, right] = boxes[i];
		assert.ok(left >= 0 && right <= width, String(boxes));
		if (i > 0) assert.ok(left >= boxes[i - 1][1] + 4, String(boxes));
	}
}

test("narrow horizontal bars keep a zero stub, a visible cut and the signed raw tooltip", async () => {
	for (const sign of [1, -1]) {
		const box = await mount(horizontalSample(sign), 172);
		const svg = svgOf(box);
		const valueLabels = [...svg.querySelectorAll("text.tabular-nums")];
		assertTickFit(valueLabels, 172);
		for (const tick of ["0", String(sign * 80), String(sign * 100)]) {
			assert.ok(
				valueLabels.some((node) => node.textContent === tick),
				`missing ${tick}`,
			);
		}
		const zero = Number(
			valueLabels.find((node) => node.textContent === "0").getAttribute("x"),
		);
		for (const bar of barsOf(box)) {
			const [main, stub] = barSubpaths(bar);
			assert.equal(Number(stub[0]), zero);
			assert.ok(Math.abs(Number(main[0]) - Number(stub[3])) >= 12);
		}
		assert.equal(
			rangeOf(box).textContent,
			sign > 0
				? "Axis break: 0% to 80% omitted."
				: "Axis break: -80% to 0% omitted.",
		);
		const root = tabStops(box)[0];
		await act(async () => root.focus());
		await press(root, "End");
		assert.equal(liveText(box), `Sample group 7, ${sign * 97.25}%, 7 of 7`);
	}
});

test("tight ratio bars fall back to a continuous zero scale instead of ellipsizing endpoints", async () => {
	for (const sign of [1, -1]) {
		const sample = {
			type: "bar",
			title: "Sample ratios by region",
			unit: "ratio",
			data: [
				["North America West", sign * 0.9821],
				["North America East", sign * 0.9823],
			],
		};
		const tight = await mount(sample, 172);
		const labels = [
			...svgOf(tight).querySelectorAll("svg > text.tabular-nums"),
		];
		assert.equal(rangeOf(tight), undefined);
		assert.ok(barsOf(tight).every((bar) => barSubpaths(bar).length === 1));
		assert.ok(labels.every((node) => !node.textContent.includes("…")));
		const ticks = labels.map((node) => node.textContent);
		assert.deepEqual(
			[ticks[0], ticks.at(-1)],
			sign > 0 ? ["0", "1.00"] : ["-1.00", "0"],
		);
		assertTickFit(labels, 172);
		const table = chartDescriptions(tight).at(-1);
		assert.equal(
			table.querySelector("tr:last-child td:last-child").textContent,
			String(sign * 0.9823),
		);

		const wide = await mount(sample, 360);
		const wideLabels = [
			...svgOf(wide).querySelectorAll("svg > text.tabular-nums"),
		];
		assertTickFit(wideLabels, 360);
		const wideTicks = wideLabels.map((node) => node.textContent);
		for (const tick of sign > 0
			? ["0", "0.9820", "0.9824"]
			: ["-0.9824", "-0.9820", "0"])
			assert.ok(wideTicks.includes(tick), `${tick} missing from ${wideTicks}`);
		assert.ok(wideTicks.every((tick) => !tick.includes("…")));
		assert.ok(rangeOf(wide).textContent.startsWith("Axis break:"));
		assert.ok(barsOf(wide).every((bar) => barSubpaths(bar).length === 2));
	}
});

test("signed fractional bars fit zero and both intact break endpoints at 328px", async () => {
	for (const sign of [1, -1]) {
		const sample = horizontalSample(sign);
		sample.unit = "ratio";
		sample.data = sample.data.map(([label, n]) => [label, n / 1000]);
		const box = await mount(sample, 328);
		const svg = svgOf(box);
		const labels = [...svg.querySelectorAll("svg > text.tabular-nums")];
		assertTickFit(labels, 328);
		const ticks = labels.map((node) => node.textContent);
		for (const tick of sign > 0
			? ["0", "0.080", "0.100"]
			: ["-0.100", "-0.080", "0"])
			assert.ok(ticks.includes(tick), `${tick} missing from ${ticks}`);
		assert.ok(ticks.every((tick) => !tick.includes("…")));
		assert.equal(
			rangeOf(box).textContent,
			sign > 0
				? "Axis break: 0 ratio to 0.080 ratio omitted."
				: "Axis break: -0.080 ratio to 0 ratio omitted.",
		);
		const [main, stub] = barSubpaths(barsOf(box).at(-1));
		const y = Number(stub[1]) + 3;
		for (const x of [
			(Number(stub[0]) + Number(stub[3])) / 2,
			Number(main[3]),
		]) {
			await pointer(svg, "pointermove", { x, y, pointerType: "mouse" });
			assert.equal(
				liveText(box),
				`Sample group 7, ${sign * 0.09725} ratio, 7 of 7`,
			);
		}
	}
});

test("mixed, zero and flat categorical bars and histogram/stacked/percent stay whole", async () => {
	const bar = { type: "bar", title: "Control" };
	const series = {
		type: "series",
		title: "Control",
		labels: ["a", "b"],
		series: [
			{ label: "A", values: [85, 97] },
			{ label: "B", values: [90, 95] },
		],
	};
	for (const value of [
		{
			...bar,
			data: [
				["a", -85],
				["b", 97],
			],
		},
		{
			...bar,
			data: [
				["a", 0],
				["b", 97],
			],
		},
		{
			...bar,
			data: [
				["a", 90],
				["b", 90],
			],
		},
		{
			...bar,
			type: "histogram",
			data: [
				["a", 85],
				["b", 97],
			],
		},
		{ ...series, mode: "stacked" },
		{ ...series, mode: "percent" },
		{
			...series,
			mode: "grouped",
			series: [series.series[0], { label: "B", values: [0, 95] }],
		},
	]) {
		const box = await mount(value);
		assert.equal(rangeOf(box), undefined, `${value.type} ${value.mode ?? ""}`);
		assert.ok(!svgOf(box).querySelector('path[fill="none"]'));
		assert.ok(barsOf(box).every((bar) => barSubpaths(bar).length === 1));
		const ticks = [...svgOf(box).querySelectorAll("g > text")].map(
			(node) => node.textContent,
		);
		if (value.mode === "percent")
			assert.deepEqual(ticks, ["0%", "25%", "50%", "75%", "100%"]);
		else assert.ok(ticks.includes("0"));
	}
});

test("dual line axes disclose their own padded bounds and share gridline positions", async () => {
	const box = await mount(
		{
			type: "series",
			title: "Rate and delay",
			mode: "dual",
			labels: ["Mon", "Tue"],
			unit: "%",
			rightUnit: "ms",
			series: [
				{ label: "Sample pass rate", axis: "left", values: [87.25, 96.5] },
				{ label: "Delay", axis: "right", values: [130, 180] },
			],
		},
		172,
	);
	assert.equal(
		rangeOf(box).textContent,
		"Sample pass rate (%) shown from 85 to 100. Delay (ms) shown from 125 to 200.",
	);
	const ticks = svgOf(box).querySelectorAll("g:has(> text)");
	assert.equal(ticks.length, 4);
	for (const tick of ticks) {
		const [left, right] = tick.querySelectorAll("text");
		assert.equal(left.getAttribute("y"), right.getAttribute("y"));
		assert.equal(
			left.getAttribute("y"),
			tick.querySelector("line").getAttribute("y1"),
		);
	}
	const root = tabStops(box)[0];
	await act(async () => root.focus());
	await press(root, "End");
	await press(root, "ArrowDown");
	assert.equal(liveText(box), "Tue, Delay, 180 ms, 2 of 2");
	assert.ok(
		box.querySelector("[data-lo-chart-tooltip]").textContent.includes("96.5%"),
	);
});

test("a right series mark lands on the gridline labelled with its precise value", async () => {
	const values = [1125899906842622, 1125899906842623];
	const box = await mount({
		type: "series",
		mode: "dual",
		title: "Sample revenue and order counts",
		labels: ["Mon", "Tue"],
		unit: "USD",
		rightUnit: "orders",
		series: [
			{ label: "Revenue", axis: "left", values: [85, 97] },
			{ label: "Orders", axis: "right", values },
		],
	});
	const svg = svgOf(box);
	const rightMarks = [...svg.querySelectorAll("g.text-chart-2 > circle")];
	assert.equal(rightMarks.length, values.length);
	const grid = [...svg.querySelectorAll("g:has(> line)")];
	const number = new Intl.NumberFormat("en", { minimumFractionDigits: 1 });
	for (const [index, value] of values.entries()) {
		const label = number.format(value);
		const row = grid.find(
			(group) => group.querySelector("text:last-child")?.textContent === label,
		);
		assert.ok(row, `missing gridline for ${label}`);
		const gridY = Number(row.querySelector("line").getAttribute("y1"));
		const markY = Number(rightMarks[index].getAttribute("cy"));
		assert.equal(Math.round(markY) + 0.5, gridY, label);
	}
	assert.equal(
		rangeOf(box).textContent,
		"Revenue (USD) shown from 80 to 100. Orders shown from 1,125,899,906,842,621.5 to 1,125,899,906,842,623.5.",
	);
	assert.equal(
		chartDescriptions(box).at(-1).querySelector("th:last-child").textContent,
		"Orders (orders)",
	);
});

const rateScatter = {
	type: "scatter",
	title: "Sample rates and temperature",
	xLabel: "Temperature (°F)",
	yLabel: "Pass rate (%)",
	data: [
		[71.5, 88.2],
		[74.1, 91],
		[72.4, 89],
		[75.6, 96.4],
	],
};

test("scatter discloses each cropped numeric axis independently without a break", async () => {
	const box = await mount(rateScatter, 172);
	const svg = svgOf(box);
	assertTickFit(svg.querySelectorAll("svg > text"), 172);
	assert.equal(
		rangeOf(box).textContent,
		"Temperature (°F) shown from 70 to 76. Pass rate (%) shown from 87.5 to 97.5.",
	);
	assert.equal(svg.querySelector("path"), null);
	const points = [...svg.querySelectorAll("circle")];
	const [rightmost] = points.slice(-1);
	await pointer(svg, "pointermove", {
		x: Number(rightmost.getAttribute("cx")),
		y: Number(rightmost.getAttribute("cy")),
		pointerType: "mouse",
	});
	assert.ok(
		box.querySelector("[data-lo-chart-tooltip]").textContent.includes("75.6"),
	);
	assert.ok(
		box.querySelector("[data-lo-chart-tooltip]").textContent.includes("96.4"),
	);
	const one = await mount(
		{
			...rateScatter,
			data: [
				[-2, 88.2],
				[2, 96.4],
			],
		},
		172,
	);
	assert.equal(
		rangeOf(one).textContent,
		"Pass rate (%) shown from 87.5 to 97.5.",
	);
	const both = await mount(
		{
			...rateScatter,
			data: [
				[-2, -3],
				[2, 3],
			],
		},
		172,
	);
	assert.equal(rangeOf(both), undefined);
	const same = await mount(
		{ ...rateScatter, xLabel: "Rate (%)", yLabel: "Rate (%)" },
		172,
	);
	assert.equal(
		rangeOf(same).textContent,
		"X: Rate (%) shown from 70 to 76. Y: Rate (%) shown from 87.5 to 97.5.",
	);
});

test("Urdu axis descriptions isolate percent signs, minus signs and authored axis labels", async () => {
	const html = document.documentElement;
	const prior = html.dir;
	await act(async () => {
		html.dir = "rtl";
		setLocale("ur");
	});
	try {
		// The no-canvas test measurer counts Intl's invisible bidi marks as
		// glyphs. Give the translated break room; the 172px tests cover fit.
		const positive = await mount(horizontalSample(1), 328);
		const negative = await mount(horizontalSample(-1), 328);
		const scatter = await mount(rateScatter, 172);
		const minus80 = new Intl.NumberFormat("ur").format(-80);
		assert.ok(rangeOf(positive).textContent.startsWith("محور میں وقفہ:"));
		for (const [box, before, after] of [
			[positive, "0%", "80%"],
			[negative, `${minus80}%`, "0%"],
			[scatter, "Temperature (°F)", "70"],
		]) {
			assert.equal(tabStops(box)[0].dir, "ltr");
			const note = rangeOf(box).querySelector("bdi").textContent;
			assert.ok(
				note.includes(`\u2068${before}\u2069`) &&
					note.includes(`\u2068${after}\u2069`),
				JSON.stringify(note),
			);
		}
	} finally {
		await act(async () => {
			html.dir = prior;
			setLocale("en");
		});
	}
});

test("one tab stop; arrows, Home/End and Escape drive the active mark and the live region", async () => {
	const container = await mount(SPEND);
	const stops = tabStops(container);
	assert.equal(stops.length, 1, "exactly one tab stop on the chart");
	const root = stops[0];
	assert.equal(root.getAttribute("role"), "group");
	assert.equal(root.getAttribute("aria-roledescription"), "chart");
	const [note, rawData] = chartDescriptions(container);
	assert.equal(note.textContent, "Shown range: 80 USD to 160 USD.");
	assert.ok(rawData.hidden);
	assert.equal(rawData.querySelectorAll("tbody tr").length, 9);
	await act(async () => root.focus());
	assert.equal(liveText(container), "Nov 16, 153.66 USD, 1 of 9");
	await press(root, "ArrowRight");
	await press(root, "ArrowRight");
	assert.equal(liveText(container), "Nov 18, 140.61 USD, 3 of 9");
	const tooltip = container.querySelector("[data-lo-chart-tooltip]");
	assert.ok(tooltip, "tooltip shows for the active mark");
	assert.ok(tooltip.hasAttribute("data-lo-floating"));
	assert.match(tooltip.className, /pointer-events-none/);
	assert.doesNotMatch(tooltip.className, /\bborder\b/);
	await press(root, "End");
	assert.equal(liveText(container), "Nov 24 · rollout, 84.04 USD, 9 of 9");
	assert.match(
		container.querySelector("[data-lo-chart-tooltip]").textContent,
		/Nov 24 · rollout/,
	);
	await press(root, "Home");
	assert.match(liveText(container), /1 of 9$/);
	await press(root, "Escape");
	assert.equal(container.querySelector("[data-lo-chart-tooltip]"), null);
	assert.equal(document.activeElement, root, "Escape keeps focus");
	await press(root, "ArrowLeft");
	assert.match(liveText(container), /^Nov 16/);
});

test("Up/Down move between series and the tooltip lists every series at that x", async () => {
	const container = await mount({
		type: "series",
		title: "Revenue and refunds",
		mode: "grouped",
		unit: "USD",
		labels: ["Q1", "Q2", "Q3"],
		series: [
			{ label: "Revenue", values: [62, 80, 78] },
			{ label: "Refunds", values: [-12, -9, -18] },
		],
	});
	const root = tabStops(container)[0];
	await act(async () => root.focus());
	await press(root, "ArrowDown");
	assert.equal(liveText(container), "Q1, Refunds, -12 USD, 1 of 3");
	const tooltip = container.querySelector("[data-lo-chart-tooltip]");
	assert.match(tooltip.textContent, /Revenue.*62 USD.*Refunds.*-12 USD/);
	await press(root, "ArrowUp");
	assert.match(liveText(container), /^Q1, Revenue, 62 USD/);
});

test("Chart data is collapsed by default and lists every row when expanded", async () => {
	const container = await mount(SPEND);
	const toggle = [...container.querySelectorAll("button")].find((button) =>
		button.textContent.includes("Chart data"),
	);
	assert.ok(toggle, "Chart data button");
	assert.equal(toggle.getAttribute("aria-expanded"), "false");
	const shown = () =>
		[...container.querySelectorAll("[data-lo-chart-data] table")].filter(
			(table) => !table.closest("[hidden]"),
		);
	assert.equal(shown().length, 0, "no visible table while collapsed");
	await act(async () => toggle.click());
	assert.equal(toggle.getAttribute("aria-expanded"), "true");
	const [table] = shown();
	assert.equal(table.querySelectorAll("tbody tr").length, 9);
	assert.match(table.textContent, /Nov 22 · PDF ends/);
	assert.match(table.textContent, /109\.2/);
	assert.match(table.querySelector("thead").textContent, /USD/);
});

test("a 12-item pie draws seven slices, Other last, and its table keeps all twelve", async () => {
	const data = Array.from({ length: 12 }, (_, i) => [
		`Plan ${i + 1}`,
		40 - i * 3,
	]);
	const container = await mount({ type: "pie", title: "Seats", data });
	const slices = svgOf(container).querySelectorAll("path[d]");
	assert.equal(slices.length, 7);
	assert.match(slices[6].getAttribute("class"), /text-ink-dim/);
	assert.match(slices[0].getAttribute("class"), /text-chart-1/);
	assert.match(slices[1].getAttribute("class"), /text-chart-2/);
	assert.match(svgOf(container).textContent, /Other \(6\)/);
	const described = document.getElementById(
		tabStops(container)[0].getAttribute("aria-describedby"),
	);
	assert.equal(described.querySelectorAll("tbody tr").length, 12);
	// The donut's SVG is the 200px ring plus 24 of label room at 760.
	assert.equal(svgOf(container).getAttribute("height"), "224");
	// Keyboard reaches the folded slice; its readout lists folded items.
	const root = tabStops(container)[0];
	await act(async () => root.focus());
	await press(root, "End");
	assert.match(liveText(container), /^Other \(6\)/);
	assert.match(
		container.querySelector("[data-lo-chart-tooltip]").textContent,
		/Plan 7/,
	);
});

test("heatmap: null cells hatch and read No data; arrows walk columns and rows", async () => {
	const container = await mount({
		type: "heatmap",
		title: "Requests by shift",
		unit: "requests",
		columns: ["Early", "Late"],
		rowLabels: ["Mon", "Tue"],
		rows: [
			[18, 50],
			[12, null],
		],
	});
	const cells = svgOf(container).querySelectorAll("rect");
	assert.equal(cells.length, 4);
	assert.match(cells[3].getAttribute("fill"), /^url\(#/);
	const root = tabStops(container)[0];
	await act(async () => root.focus());
	await press(root, "ArrowRight");
	await press(root, "ArrowDown");
	assert.equal(liveText(container), "Tue, Late, No data, 4 of 4");
});

test("the mounted axis never repeats a compact tick label", async () => {
	const container = await mount({
		type: "line",
		title: "Tight",
		data: [
			["a", 10_050],
			["b", 10_180],
			["c", 10_300],
		],
	});
	const ticks = [
		...svgOf(container).querySelectorAll("text[dominant-baseline]"),
	].map((node) => node.textContent);
	assert.ok(ticks.length >= 4, String(ticks));
	assert.equal(new Set(ticks).size, ticks.length, String(ticks));
});

// ---- round-1 remediation: mounted regressions --------------------------------

/* The drawn x labels as boxes, measured with the renderer's OWN `textWidth`
   (here, in jsdom, its 6.6px/char path, exactly what the planner used). */
const xLabelBoxes = (container) =>
	[...svgOf(container).querySelectorAll("text[data-lo-chart-xlabel]")].map(
		(node) => {
			const width = chart.textWidth(node.textContent, "");
			const [left, right] = chart.labelBox(
				Number(node.getAttribute("x")),
				width,
				node.getAttribute("text-anchor"),
			);
			return {
				category: Number(node.getAttribute("data-lo-chart-xlabel")),
				text: node.textContent,
				left,
				right,
			};
		},
	);
const assertDisjoint = (boxes, width, where) => {
	for (const box of boxes)
		assert.ok(
			box.left >= -1e-9 && box.right <= width + 1e-9,
			`${where}: ${box.text} leaves the chart`,
		);
	for (let i = 1; i < boxes.length; i++)
		assert.ok(
			boxes[i - 1].right + 4 <= boxes[i].left + 1e-9,
			`${where}: "${boxes[i - 1].text}" [${boxes[i - 1].left}, ${boxes[i - 1].right}] and "${boxes[i].text}" [${boxes[i].left}, ${boxes[i].right}] overlap`,
		);
};

test("x labels: long and timestamp labels never overlap at 360 or 760 (QA Q1, review R2)", async () => {
	const cases = {
		weeks: Array.from(
			{ length: 8 },
			(_, i) => `Week ${i + 1} of the quarterly reporting period`,
		),
		weeks32: Array.from(
			{ length: 32 },
			(_, i) => `Week ${i + 1} of the quarterly reporting period`,
		),
		stamps: [
			"2025-11-16 14:00 UTC",
			"2025-11-17 14:00 UTC",
			"2025-11-18 14:00 UTC",
		],
		stamps32: Array.from(
			{ length: 32 },
			(_, i) => `2025-11-${String((i % 30) + 1).padStart(2, "0")} 14:00 UTC`,
		),
		iso32: Array.from(
			{ length: 32 },
			(_, i) => `2026-11-${String((i % 30) + 1).padStart(2, "0")}`,
		),
		q4: Array.from({ length: 14 }, (_, i) => `Week ${i + 1} of Q4`),
	};
	for (const [name, labels] of Object.entries(cases))
		for (const width of [360, 760])
			for (const type of ["line", "bar"]) {
				if (type === "bar" && labels.length > 6) continue; // those go horizontal
				const container = await mount(
					{
						type,
						title: name,
						data: labels.map((label, i) => [label, 10 + (i % 5)]),
					},
					width,
				);
				if (container.querySelector("[data-lo-chart-kind=horizontal]"))
					continue;
				const boxes = xLabelBoxes(container);
				const where = `${name} ${type} @${width}`;
				assert.equal(boxes[0].category, 0, `${where}: first shown`);
				assert.equal(
					boxes.at(-1).category,
					labels.length - 1,
					`${where}: last shown`,
				);
				assertDisjoint(boxes, width, where);
			}
});

test("label widths come from a real canvas measureText once mounted", async () => {
	const calls = [];
	const fake = {
		font: "",
		measureText(text) {
			calls.push([this.font, text]);
			return { width: Array.from(text).length * 12 };
		},
	};
	const original = window.HTMLCanvasElement.prototype.getContext;
	window.HTMLCanvasElement.prototype.getContext = () => fake;
	chart.resetTextMeasurer();
	try {
		const labels = Array.from(
			{ length: 12 },
			(_, i) => `Label ${String(i + 1).padStart(2, "0")}`,
		);
		const container = await mount(
			{
				type: "line",
				title: "Measured",
				data: labels.map((label, i) => [label, i]),
			},
			360,
		);
		assert.ok(
			calls.some(([, text]) => text === "Label 01"),
			"axis labels went through measureText",
		);
		assert.ok(
			calls.every(([font]) => font.startsWith("13px ")),
			"measured at the rendered 13px text-meta size",
		);
		// At 12px/char the shown boxes are disjoint; with the 6.6px estimate the
		// planner would have packed in more labels than fit, so this discriminates.
		const boxes = [
			...svgOf(container).querySelectorAll("text[data-lo-chart-xlabel]"),
		].map((node) => {
			const [left, right] = chart.labelBox(
				Number(node.getAttribute("x")),
				Array.from(node.textContent).length * 12,
				node.getAttribute("text-anchor"),
			);
			return { text: node.textContent, left, right };
		});
		assertDisjoint(boxes, 360, "canvas-measured");
	} finally {
		window.HTMLCanvasElement.prototype.getContext = original;
		chart.resetTextMeasurer();
	}
});

test("a highlighted heatmap row label sizes the gutter for its bold weight at the rendered 13px size, so it never clips (design review D1)", async () => {
	const original = window.HTMLCanvasElement.prototype.getContext;
	const fonts = [];
	const fake = {
		font: "",
		measureText(text) {
			fonts.push(this.font);
			// Highlighted labels are semibold, and semibold is wider; model that
			// face the way a real canvas reports it, at the px size the font
			// string asks for (the label's rendered `text-meta` = 13px).
			const px = Number(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? 12);
			const weight = this.font.startsWith("600 ") ? 1.25 : 1;
			return { width: Array.from(text).length * px * weight };
		},
	};
	window.HTMLCanvasElement.prototype.getContext = () => fake;
	chart.resetTextMeasurer();
	try {
		const container = await mount(
			{
				type: "heatmap",
				title: "Queue",
				columns: ["Mon", "Tue"],
				rowLabels: ["Monday", "Wednesday"],
				rows: [
					[1, 2],
					[3, 4],
				],
				highlight: ["Wednesday"],
			},
			760,
		);
		assert.ok(
			fonts.includes("600 13px sans-serif"),
			`the bold face is measured at the rendered meta size: ${[...new Set(fonts)]}`,
		);
		const label = [...svgOf(container).querySelectorAll("text")].find(
			(node) => node.textContent === "Wednesday",
		);
		assert.ok(label, "the highlighted label survives truncation in full");
		const x = Number(label.getAttribute("x"));
		// Rendered semibold at 13px (the DOM's measured bbox was 73.48px).
		const boldWidth = "Wednesday".length * 13 * 1.25;
		// End-anchored at x0 - 8: its left edge must sit inside the SVG. Measured
		// at the old 12px step (67.5px bold) the gutter was 7.5px short of the
		// real face, and the label began past the SVG's left edge.
		assert.ok(
			x - boldWidth >= -0.5,
			`bold label starts at ${x - boldWidth} (anchor x ${x}, width ${boldWidth})`,
		);
		const regular = [...svgOf(container).querySelectorAll("text")].find(
			(node) => node.textContent === "Monday",
		);
		assert.ok(
			Number(regular.getAttribute("x")) - "Monday".length * 13 * 1.25 >= -0.5,
		);
	} finally {
		window.HTMLCanvasElement.prototype.getContext = original;
		chart.resetTextMeasurer();
	}
});

test("a highlighted heatmap column label keeps clear of the SVG's right edge (design re-check D1)", async () => {
	const container = await mount(
		{
			type: "heatmap",
			title: "Traffic",
			columns: ["Morning", "Afternoon", "Evening"],
			rowLabels: ["Mon", "Tue"],
			rows: [
				[1, 2, 3],
				[4, 5, 6],
			],
			highlightColumns: ["Evening"],
		},
		760,
	);
	const width = 760;
	const boxes = [
		...svgOf(container).querySelectorAll("text[data-lo-chart-xlabel]"),
	].map((node) => {
		const w = chart.textWidth(node.textContent, "");
		const [left, right] = chart.labelBox(
			Number(node.getAttribute("x")),
			w,
			node.getAttribute("text-anchor"),
		);
		return {
			text: node.textContent,
			left,
			right,
			highlighted: node.getAttribute("data-lo-chart-highlight"),
		};
	});
	const last = boxes.at(-1);
	assert.equal(last.text, "Evening");
	assert.equal(last.highlighted, "true");
	// End-anchored: flush at the SVG width its ink touched the edge exactly.
	assert.ok(
		last.right <= width - 4 + 1e-9,
		`last column label ends at ${last.right} of ${width}`,
	);
	assert.ok(last.left >= 0, `last column label starts at ${last.left}`);
});

test("tooltip placement: clamped inside the plot; the donut's sits beside the ring", () => {
	// QA Q3: flipped below a stacked segment it used to run 48px past the plot.
	const flipped = chart.placeTooltip({
		anchor: { x: 300, y: 20, below: 200 },
		w: 140,
		h: 112,
		width: 760,
		bottom: 252,
	});
	assert.ok(
		flipped.top >= 0 && flipped.top + 112 <= 252,
		JSON.stringify(flipped),
	);
	const tall = chart.placeTooltip({
		anchor: { x: 10, y: 5 },
		w: 140,
		h: 300,
		width: 760,
		bottom: 252,
	});
	assert.equal(tall.top, 0);
	assert.equal(tall.left, 4);
	// Design D1: never inside the outer radius, on the slice's own side.
	const ring = { left: 280, right: 480 };
	const right = chart.placeTooltip({
		anchor: { x: 400, y: 12, beside: { ...ring, side: 1 } },
		w: 150,
		h: 180,
		width: 760,
		bottom: 224,
	});
	assert.equal(right.left, 488);
	assert.equal(right.top, 0);
	const left = chart.placeTooltip({
		anchor: { x: 300, y: 200, beside: { ...ring, side: -1 } },
		w: 150,
		h: 60,
		width: 760,
		bottom: 224,
	});
	assert.equal(left.left + 150, 272);
	assert.equal(left.top, 224 - 60);
	// No room on the slice's side: the other side, still off the ring.
	const swapped = chart.placeTooltip({
		anchor: { x: 360, y: 100, beside: { left: 170, right: 370, side: 1 } },
		w: 150,
		h: 60,
		width: 440,
		bottom: 224,
	});
	assert.equal(swapped.left + 150, 162);
	assert.deepEqual(chart.besideRoom({ left: 160, right: 360, side: 1 }, 520), {
		left: 148,
		right: 148,
	});
});

/* jsdom lays nothing out; give the tooltip a real size so placement runs. */
const withTooltipSize = async (w, h, body) => {
	const proto = window.HTMLElement.prototype;
	const saved = ["offsetWidth", "offsetHeight"].map((key) => [
		key,
		Object.getOwnPropertyDescriptor(proto, key),
	]);
	for (const [key, size] of [
		["offsetWidth", w],
		["offsetHeight", h],
	])
		Object.defineProperty(proto, key, {
			configurable: true,
			get() {
				return this.hasAttribute?.("data-lo-chart-tooltip") ? size : 0;
			},
		});
	try {
		return await body();
	} finally {
		for (const [key, descriptor] of saved)
			if (descriptor) Object.defineProperty(proto, key, descriptor);
			else delete proto[key];
	}
};

const CASH = {
	type: "series",
	title: "Monthly cash movements",
	mode: "stacked",
	unit: "USD thousands",
	labels: ["January", "February", "March", "April"],
	series: [
		{ label: "Receipts", values: [50, 60, 70, 65] },
		{ label: "Refunds", values: [-12, -9, -18, -11] },
	],
};

test("stacked: a negative segment's tooltip stays in the plot; mixed signs drop the share", async () => {
	await withTooltipSize(140, 112, async () => {
		const container = await mount(CASH);
		const root = tabStops(container)[0];
		await act(async () => root.focus());
		await press(root, "ArrowRight");
		await press(root, "ArrowRight");
		await press(root, "ArrowDown");
		assert.match(
			liveText(container),
			/^March, Refunds, -18 USD thousands, 3 of 4$/,
		);
		const tooltip = container.querySelector("[data-lo-chart-tooltip]");
		const plotBottom = Number(svgOf(container).getAttribute("height")) - 24;
		const top = Number.parseFloat(tooltip.style.top);
		assert.ok(
			top >= 0 && top + 112 <= plotBottom,
			`top ${top}, plot bottom ${plotBottom}`,
		);
		// D2/X6: 70 and -18 mix signs, so no "of total" beside the net Total.
		assert.doesNotMatch(tooltip.textContent, /of total/);
		assert.match(tooltip.textContent, /Total.*52 USD thousands/);
	});
	// All one sign: the share stays.
	const positive = await mount({
		...CASH,
		series: [CASH.series[0], { label: "Fees", values: [5, 6, 7, 8] }],
	});
	const root = tabStops(positive)[0];
	await act(async () => root.focus());
	assert.match(
		positive.querySelector("[data-lo-chart-tooltip]").textContent,
		/of total/,
	);
});

const PLANS = {
	type: "pie",
	title: "Seats",
	unit: "seats",
	data: Array.from({ length: 12 }, (_, i) => [`Plan ${i + 1}`, 40 - i * 3]),
};

test("wide donut: the tooltip sits beside the ring, never inside its outer radius (D1)", async () => {
	await withTooltipSize(150, 120, async () => {
		const container = await mount(PLANS, 760);
		const root = tabStops(container)[0];
		await act(async () => root.focus());
		const cx = 380;
		const outer = 100;
		for (let slice = 0; slice < 7; slice++) {
			const tooltip = container.querySelector("[data-lo-chart-tooltip]");
			const left = Number.parseFloat(tooltip.style.left);
			const top = Number.parseFloat(tooltip.style.top);
			assert.ok(
				left >= cx + outer + 8 || left + 150 <= cx - outer - 8,
				`slice ${slice}: left ${left}`,
			);
			assert.ok(top >= 0 && top + 120 <= 224, `slice ${slice}: top ${top}`);
			await press(root, "ArrowRight");
		}
	});
});

/* jsdom has no PointerEvent: a MouseEvent of the pointer type carrying the
   pointer fields React reads. */
const pointer = (
	target,
	type,
	{ x = 0, y = 0, pointerType = "touch", id = 1 } = {},
) =>
	act(async () => {
		const event = new window.MouseEvent(type, {
			bubbles: true,
			cancelable: true,
			clientX: x,
			clientY: y,
		});
		Object.defineProperty(event, "pointerType", { value: pointerType });
		Object.defineProperty(event, "pointerId", { value: id });
		target.dispatchEvent(event);
	});
const opacities = (container) =>
	[...svgOf(container).querySelectorAll("path[d]")].map((node) =>
		node.getAttribute("opacity"),
	);

test("touch: tap decided on pointer-up within the slop; cancel and outside taps clear (X7, U1)", async () => {
	const container = await mount(PLANS, 760);
	const slices = svgOf(container).querySelectorAll("path[d]");
	const undimmed = () => opacities(container).every((value) => value === "1");
	// pointerdown alone pins nothing: a scroll may be starting.
	await pointer(slices[1], "pointerdown", { x: 10, y: 10 });
	assert.ok(undimmed(), "nothing active on pointerdown");
	await pointer(slices[1], "pointerup", { x: 13, y: 14 });
	assert.equal(opacities(container)[0], "0.35");
	assert.equal(opacities(container)[1], "1");
	assert.match(liveText(container), /^Plan 2/);
	// Touch on the wide donut: the centre readout is the tooltip (R4).
	assert.equal(container.querySelector("[data-lo-chart-tooltip]"), null);
	// Tapping the same slice dismisses.
	await pointer(slices[1], "pointerdown", { x: 10, y: 10 });
	await pointer(slices[1], "pointerup", { x: 10, y: 10 });
	assert.ok(undimmed(), "same-slice tap dismisses");
	// A drag past the slop is not a tap.
	await pointer(slices[2], "pointerdown", { x: 10, y: 10 });
	await pointer(slices[2], "pointermove", {
		x: 10,
		y: 10 + chart.TAP_SLOP + 12,
	});
	await pointer(slices[2], "pointerup", { x: 10, y: 30 });
	assert.ok(undimmed(), "a drag does not pin");
	// The browser taking over for a scroll clears a pinned mark and its dimming.
	await pointer(slices[2], "pointerdown");
	await pointer(slices[2], "pointerup");
	assert.equal(opacities(container)[0], "0.35");
	await pointer(slices[3], "pointerdown");
	await pointer(slices[3], "pointermove", { y: 40 });
	await pointer(slices[3], "pointercancel", { y: 40 });
	assert.ok(undimmed(), "pointercancel clears pinned state");
	assert.equal(liveText(container), "");
	// Tapping outside the chart dismisses.
	await pointer(slices[2], "pointerdown");
	await pointer(slices[2], "pointerup");
	assert.equal(opacities(container)[0], "0.35");
	await pointer(document.body, "pointerdown");
	assert.ok(undimmed(), "outside tap dismisses");
	// A mouse still hovers immediately.
	await pointer(slices[4], "pointermove", { pointerType: "mouse" });
	assert.equal(opacities(container)[0], "0.35");
});

test("touch on a line: a still tap pins; a horizontal drag scrubs", async () => {
	const container = await mount(SPEND, 760);
	const svg = svgOf(container);
	const dots = [...svg.querySelectorAll("circle")].map((node) =>
		Number(node.getAttribute("cx")),
	);
	await pointer(svg, "pointerdown", { x: dots[2], y: 100 });
	assert.equal(liveText(container), "");
	await pointer(svg, "pointerup", { x: dots[2] + 3, y: 102 });
	assert.match(liveText(container), /^Nov 18,/);
	await pointer(svg, "pointerdown", { x: dots[4], y: 100 });
	await pointer(svg, "pointermove", { x: dots[6], y: 101 });
	assert.match(liveText(container), /^Nov 22 · PDF ends,/);
	await pointer(svg, "pointerup", { x: dots[6], y: 101 });
	assert.match(
		liveText(container),
		/^Nov 22 · PDF ends,/,
		"a scrub leaves its last mark pinned",
	);
	await pointer(svg, "pointercancel");
	assert.equal(liveText(container), "");
});

test("RTL locales: chart root and SVG stay LTR, so anchors and geometry do not flip (X8)", async () => {
	document.documentElement.setAttribute("dir", "rtl");
	try {
		for (const value of [SPEND, PLANS, CASH]) {
			const container = await mount(value, 760);
			container.setAttribute("dir", "rtl");
			const root = tabStops(container)[0];
			assert.equal(root.getAttribute("dir"), "ltr");
			assert.equal(root.style.direction, "ltr");
			assert.equal(svgOf(container).getAttribute("direction"), "ltr");
		}
		const line = await mount(SPEND, 360);
		const boxes = xLabelBoxes(line);
		assert.equal(
			svgOf(line)
				.querySelector('text[data-lo-chart-xlabel="0"]')
				.getAttribute("text-anchor"),
			"start",
		);
		assert.ok(boxes[0].left < boxes.at(-1).left, "first label on the left");
	} finally {
		document.documentElement.removeAttribute("dir");
	}
});

test("pie shares: whole percent everywhere, <1% under half a percent (X9)", async () => {
	const value = {
		type: "pie",
		title: "Share",
		data: [
			["Big", 6_180],
			["Middle", 3_790],
			["Tiny", 20],
			["Speck", 10],
		],
	};
	const wide = await mount(value, 760);
	const text = svgOf(wide).textContent;
	assert.match(text, /Big 62%/);
	assert.match(text, /Middle 38%/);
	const also = wide.querySelector("p").textContent;
	assert.match(also, /Tiny <1%/);
	assert.match(also, /Speck <1%/);
	const root = tabStops(wide)[0];
	await act(async () => root.focus());
	await press(root, "End");
	assert.match(liveText(wide), /^Speck, 10, <1% of total, 4 of 4$/);
	assert.match(
		wide.querySelector("[data-lo-chart-tooltip]").textContent,
		/<1% of total/,
	);
	const narrow = await mount(value, 360);
	const legend = [...narrow.querySelectorAll("li")].map(
		(node) => node.textContent,
	);
	assert.deepEqual(legend, ["Big62%", "Middle38%", "Tiny<1%", "Speck<1%"]);
	// The exact-values table keeps one decimal.
	const described = document.getElementById(
		tabStops(narrow)[0].getAttribute("aria-describedby"),
	);
	assert.match(described.textContent, /61\.8%/);
});

test("narrow donut in-ring ink follows a theme switch that lands with the first measurement (QA Q2)", async () => {
	// Golden vectors (spec section 4) per data-theme, served as computed custom props.
	const palettes = {
		dark: [
			"#38C96A",
			"#92C1FD",
			"#17B6A8",
			"#DCBC33",
			"#AD87ED",
			"#FF96D3",
			"#E18528",
		],
		light: [
			"#137742",
			"#1762B6",
			"#059488",
			"#9B3876",
			"#977E0D",
			"#915006",
			"#8F68CB",
		],
	};
	const real = globalThis.getComputedStyle;
	globalThis.getComputedStyle = (node) => {
		const style = real(node);
		return new Proxy(style, {
			get(target, property) {
				if (property === "getPropertyValue")
					return (name) => {
						const slot = /^--color-chart-(\d)$/.exec(name);
						const theme =
							document.documentElement.getAttribute("data-theme") ?? "dark";
						return slot
							? palettes[theme][Number(slot[1]) - 1]
							: target.getPropertyValue(name);
					};
				const member = target[property];
				return typeof member === "function" ? member.bind(target) : member;
			},
		});
	};
	document.documentElement.setAttribute("data-theme", "dark");
	/* The provider's switch lands in a passive effect of the SAME commit that
	   first enables the colour read (a sibling before the chart, so it runs
	   before any effect the chart attaches in that commit). */
	const { useEffect, useLayoutEffect, useState } = chart;
	const value = {
		type: "pie",
		title: "Accounts",
		unit: "accounts",
		data: [
			["Team", 42],
			["Individual", 28],
			["Org", 18],
			["Edu", 12],
		],
	};
	function Setter({ ready }) {
		useEffect(() => {
			if (ready) document.documentElement.setAttribute("data-theme", "light");
		}, [ready]);
		return null;
	}
	function Harness() {
		const [ready, setReady] = useState(false);
		useLayoutEffect(() => setReady(true), []);
		return [
			h(Setter, { key: "setter", ready }),
			h(InlineUiHost, { key: "chart", value }),
		];
	}
	try {
		const container = document.createElement("div");
		container.setAttribute("data-width", "360");
		document.body.append(container);
		const root = createRoot(container);
		await act(async () => root.render(h(Harness)));
		mounted.push(root);
		await act(async () => {}); // deliver the MutationObserver record
		assert.equal(document.documentElement.getAttribute("data-theme"), "light");
		const ring = svgOf(container).querySelector("text[fill]");
		assert.equal(ring.textContent, "42%");
		// #137742 (light accent): white 5.61:1, black 3.75:1, so white.
		assert.equal(ring.getAttribute("fill"), "#fff");
	} finally {
		globalThis.getComputedStyle = real;
		document.documentElement.removeAttribute("data-theme");
	}
});

test("heatmap floor: a 0 cell is visibly off every ground in the reference themes (D3, X10)", () => {
	assert.equal(chart.HEAT_FLOOR, 28);
	assert.match(chart.heatFill(0), /var\(--color-accent\) 28%/);
	assert.match(chart.heatFill(1), /var\(--color-accent\) 100%/);
	assert.match(chart.heatFill(0.5), /var\(--color-accent\) 64%/);
});

test("tiny values render without duplicate tick keys (R6, X11)", async () => {
	const errors = [];
	const original = console.error;
	console.error = (...args) => errors.push(args.join(" "));
	try {
		const container = await mount({
			type: "line",
			title: "Tiny",
			data: [
				["a", 1e-300],
				["b", 2e-300],
			],
		});
		assert.ok(svgOf(container));
		await mount({
			type: "scatter",
			title: "Tiny",
			xLabel: "x",
			yLabel: "y",
			data: [
				[1e-300, 1e-300],
				[2e-300, 3e-300],
			],
		});
	} finally {
		console.error = original;
	}
	assert.deepEqual(
		errors.filter((line) => /same key/i.test(line)),
		[],
	);
});

// ---- round-2 remediation -------------------------------------------------------

const tickTexts = (container) =>
	[...svgOf(container).querySelectorAll("text[dominant-baseline]")].map(
		(node) => node.textContent,
	);

test("C1: compact ticks are exact, never rounded to a neighbouring step", async () => {
	// [0, 10 300] steps by 2.5K: a 0-decimal compact format printed 3K, 8K and
	// 13K for 2 500, 7 500 and 12 500 on another surface (cross-surface C1).
	const bars = await mount({
		type: "bar",
		title: "Requests",
		data: [
			["a", 0],
			["b", 5_150],
			["c", 10_300],
		],
	});
	const quarter = tickTexts(bars);
	for (const wrong of ["3K", "8K", "13K"])
		assert.ok(!quarter.includes(wrong), `${wrong} in ${quarter}`);
	assert.ok(
		quarter.includes("2.5K") || quarter.includes("2,500"),
		String(quarter),
	);
	const million = chart.compactTickFormat("en", [1e6, 1.25e6, 1.5e6]);
	assert.deepEqual(
		[1e6, 1.25e6, 1.5e6].map((tick) => million.format(tick)),
		["1.00M", "1.25M", "1.50M"],
	);
	// A tiny domain takes the plain path with the step's own decimals.
	const tiny = await mount({
		type: "line",
		title: "Tiny",
		data: [
			["a", 1e-6],
			["b", 1.25e-6],
		],
	});
	const tinyTicks = tickTexts(tiny);
	assert.deepEqual(tinyTicks, [
		"0.0000009",
		"0.0000010",
		"0.0000011",
		"0.0000012",
		"0.0000013",
	]);
	assert.equal(
		chartDescriptions(tiny)[1].querySelector("tbody tr:last-child td")
			.textContent,
		"0.00000125",
	);
	assert.equal(new Set(tinyTicks).size, tinyTicks.length, String(tinyTicks));
	// The round-1 cases stay unique.
	for (const values of [
		[10_050, 10_300],
		[1_000_000, 1_004_000],
	]) {
		const ticks = chart.niceTicks(values, 240, "near").ticks;
		const format = chart.compactTickFormat("en", ticks);
		const labels = ticks.map((tick) => format.format(tick));
		assert.equal(new Set(labels).size, labels.length, String(labels));
	}
});

test("C3: ticks keep 1e12+1...1e12+4 distinct", async () => {
	const values = [1e12 + 1, 1e12 + 2, 1e12 + 3, 1e12 + 4];
	const ticks = chart.niceTicks(values, 240, "near").ticks;
	assert.equal(new Set(ticks).size, ticks.length, String(ticks));
	for (const value of values) assert.ok(ticks.includes(value), String(ticks));
	const container = await mount({
		type: "line",
		title: "Big",
		data: values.map((value, index) => [`p${index}`, value]),
	});
	const labels = tickTexts(container);
	assert.ok(labels.includes("1,000,000,000,001"), String(labels));
	assert.equal(new Set(labels).size, labels.length, String(labels));
});

test("C2/R9: hourly heatmap edge column labels never collapse to a bare ellipsis", async () => {
	const hours = Array.from(
		{ length: 24 },
		(_, hour) => `${String(hour).padStart(2, "0")}:00`,
	);
	for (const width of [328, 360, 760]) {
		const container = await mount(
			{
				type: "heatmap",
				title: "Tickets by hour",
				columns: hours,
				rowLabels: ["Mon", "Tue"],
				rows: [hours.map((_, i) => i), hours.map((_, i) => 24 - i)],
			},
			width,
		);
		const boxes = xLabelBoxes(container);
		const where = `heatmap W ${width}`;
		assert.equal(boxes[0].category, 0, `${where}: first shown`);
		assert.equal(boxes.at(-1).category, 23, `${where}: last shown`);
		for (const box of boxes) {
			const full = hours[box.category];
			assert.ok(
				box.text === full ||
					(box.text.endsWith("…") && Array.from(box.text).length - 1 >= 3),
				`${where}: ${box.text} for ${full}`,
			);
		}
		assertDisjoint(boxes, width, where);
	}
});

test("D7: a thinned axis accepts an 8px gap before dropping more labels", () => {
	// Design review D7's measured geometry: SpendNarrow at 328px, x0 45, x8
	// 332, `Nov 16` 38.85px, `Nov 24` 40.43px, the inner labels ~40.1px. The
	// every-other step leaves 11.3px before `Nov 24`; it must keep 5 labels.
	const texts = SPEND.data.map(([label]) => chart.axisText(label));
	const widths = { "Nov 16": 38.85, "Nov 24": 40.43 };
	const measure = (text) =>
		widths[text] ??
		(text === "…" ? 8 : text.length < 6 ? text.length * 6.7 : 40.1);
	const xs = texts.map((_, i) => 45 + (i * (332 - 45)) / 8);
	const anchors = texts.map((_, i) =>
		i === 0 ? "start" : i === 8 ? "end" : "middle",
	);
	const placed = chart.planXLabels({
		texts,
		xs,
		anchors,
		bounds: [0, 344],
		measure,
	});
	assert.deepEqual(
		placed.map(({ index }) => index),
		[0, 2, 4, 6, 8],
	);
	const gap = placed.at(-1).left - placed.at(-2).right;
	assert.ok(gap >= 8 && gap < 12, `gap ${gap}`);
	// An unthinned axis still needs the 12px aim: 3 labels 10px apart thin.
	const three = chart.planXLabels({
		texts: ["aaaa", "bbbb", "cccc"],
		xs: [0, 50, 100],
		anchors: ["start", "middle", "end"],
		bounds: [0, 100],
		measure: (text) => (text === "…" ? 8 : text.length * 10),
	});
	assert.deepEqual(
		three.map(({ index }) => index),
		[0, 2],
	);
});

test("Q4: when first and last both have to shrink, both truncate evenly 12px apart", () => {
	const measure = (text) => Array.from(text).length * 6.6;
	const texts = Array.from(
		{ length: 8 },
		(_, i) => `Week ${i + 1} of the quarterly reporting period`,
	);
	const x0 = 40;
	const x1 = 348;
	const xs = texts.map((_, i) => x0 + (i * (x1 - x0)) / 7);
	const anchors = texts.map((_, i) =>
		i === 0 ? "start" : i === 7 ? "end" : "middle",
	);
	const [first, last, ...rest] = chart.planXLabels({
		texts,
		xs,
		anchors,
		bounds: [0, 360],
		measure,
	});
	assert.equal(rest.length, 0);
	assert.equal(first.index, 0);
	assert.equal(last.index, 7);
	assert.ok(first.text.endsWith("…"), first.text);
	assert.ok(last.text.endsWith("…"), last.text);
	assert.ok(
		last.left - first.right >= 12 - 1e-9,
		`${first.right} ${last.left}`,
	);
	assert.ok(
		Math.abs(measure(first.text) - measure(last.text)) <= 6.6 + 1e-9,
		`${first.text} vs ${last.text}`,
	);
	// A short first label keeps its text; the last takes the rest.
	const [short, long] = chart.planXLabels({
		texts: ["Wk 1", texts[7]],
		xs: [x0, 300],
		anchors: ["start", "end"],
		bounds: [0, 312],
		measure,
	});
	assert.equal(short.text, "Wk 1");
	assert.ok(long.text.endsWith("…"), long.text);
	assert.ok(long.left - short.right >= 12 - 1e-9);
	assert.ok(long.left - short.right < 12 + 6.6);
});

test("R10: a 99.5-99.9% pie slice reads >99% beside a non-zero neighbour", async () => {
	const narrow = await mount(
		{
			type: "pie",
			title: "Share",
			data: [
				["Main", 9_960],
				["Speck", 40],
			],
		},
		360,
	);
	assert.deepEqual(
		[...narrow.querySelectorAll("li")].map((node) => node.textContent),
		["Main>99%", "Speck<1%"],
	);
	// A lone non-zero slice is the whole pie: 100%.
	const whole = await mount(
		{
			type: "pie",
			title: "Share",
			data: [
				["Only", 5],
				["None", 0],
			],
		},
		360,
	);
	assert.match(
		[...whole.querySelectorAll("li")].map((node) => node.textContent)[0],
		/^Only100%$/,
	);
});
