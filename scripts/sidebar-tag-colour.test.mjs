import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";
import {
	DOT_FLOOR,
	GROUNDS,
	NAME_FLOOR,
	SLOTS,
	contrast,
	hexToLinear,
	measure,
	oklabToLinear,
	readSlots,
} from "./check-sidebar-tag-contrast.mjs";

/*
 * THE SIDEBAR'S DERIVED TAG COLOURS: the mapping is frozen, the tokens are
 * measured on every theme, and the checker is shown to be able to fail.
 */

const SOURCE = "src/renderer/src/features/chat/sidebar-tag-colour.ts";
const bundle = await build({
	entryPoints: [SOURCE],
	bundle: true,
	format: "esm",
	write: false,
});
const colour = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const indexCss = readFileSync("src/renderer/src/styles/index.css", "utf8");
const themesCss = readFileSync(
	"src/renderer/src/styles/themes.generated.css",
	"utf8",
);

const BLOCK_COMMENTS = /\/\*[\s\S]*?\*\//g;
const HEX = /#[0-9a-fA-F]{3,8}\b/;
const LIGHT_SLOT_0 = /--lo-tag-0: light-dark\(oklch\(0\.52/;
const INK_4 = /(--lo-tag-ink-4: color-mix\(in oklab, var\(--lo-tag-4\)) 50%/;
const DARK_SLOT_4 = /oklch\(0\.72 0\.1 195\)/;

/** id -> slot, recorded once. A change here recolours every reader's tags. */
const FROZEN = {
	"tag-review": 7,
	"tag-project": 1,
	"tag-home": 0,
	"tag-work": 5,
	a: 0,
	b: 1,
	c: 6,
	"": 1,
	"tag:review": 2,
	"7f3c1c3e-9d2b-4a60-8a47-0c1d5b2e9f10": 7,
	"9a8b7c6d-1111-2222-3333-444455556666": 0,
	"Ünïcode ✓": 4,
	"tag-1": 1,
	"tag-2": 0,
	"tag-3": 3,
	"tag-4": 2,
	"tag-5": 5,
	"tag-6": 4,
	"tag-7": 7,
	"tag-8": 6,
};

test("FNV-1a is the published function (reference vectors)", () => {
	assert.equal(colour.fnv1a(""), 0x811c9dc5);
	assert.equal(colour.fnv1a("a"), 0xe40c292c);
	assert.equal(colour.fnv1a("foobar"), 0xbf9cf968);
});

test("the id -> slot mapping is frozen, and stable across calls", () => {
	for (const [id, slot] of Object.entries(FROZEN)) {
		assert.equal(colour.tagColourSlot(id), slot, `id ${JSON.stringify(id)}`);
		assert.equal(colour.tagColourSlot(id), slot);
	}
	assert.equal(colour.TAG_COLOUR_SLOTS, SLOTS);
});

test("all eight slots are used, roughly evenly", () => {
	const counts = new Array(SLOTS).fill(0);
	for (let i = 0; i < 4000; i++) counts[colour.tagColourSlot(`tag-${i}`)]++;
	for (const count of counts)
		assert.ok(count > 400 && count < 600, `${counts}`);
});

test("the derivation reads no clock and no randomness", () => {
	const source = readFileSync(SOURCE, "utf8").replace(BLOCK_COMMENTS, "");
	for (const forbidden of ["Math.random", "Date", "crypto", "performance"])
		assert.equal(source.includes(forbidden), false, forbidden);
});

test("the colour strings name tokens the stylesheet declares, and no hex", () => {
	for (const id of Object.keys(FROZEN)) {
		const slot = colour.tagColourSlot(id);
		assert.equal(colour.tagDotColour(id), `var(--lo-tag-${slot})`);
		assert.equal(colour.tagNameColour(id), `var(--lo-tag-ink-${slot})`);
	}
	for (let n = 0; n < SLOTS; n++) {
		assert.match(indexCss, new RegExp(`--lo-tag-${n}: light-dark\\(oklch\\(`));
		assert.match(
			indexCss,
			new RegExp(
				`--lo-tag-ink-${n}: color-mix\\(in oklab, var\\(--lo-tag-${n}\\) 50%`,
			),
		);
	}
	const block = indexCss.slice(
		indexCss.indexOf("--lo-tag-0:"),
		indexCss.indexOf("--lo-tag-ink-7:"),
	);
	assert.equal(HEX.test(block), false, "no hex in the tokens");
});

test("the OKLCH maths is the CSS Color 4 maths (a known colour)", () => {
	// oklch(0.628 0.2577 29.23) is sRGB red to within rounding.
	const h = (29.23 * Math.PI) / 180;
	const [r, g, b] = oklabToLinear([
		0.628,
		0.2577 * Math.cos(h),
		0.2577 * Math.sin(h),
	]);
	assert.ok(Math.abs(r - 1) < 0.01 && Math.abs(g) < 0.01 && Math.abs(b) < 0.01);
	// WCAG: black on white is 21:1.
	assert.equal(contrast(hexToLinear("#000000"), hexToLinear("#ffffff")), 21);
});

test("every one of the 59 themes x 8 slots x each ground clears its floor", () => {
	const result = measure(indexCss, themesCss);
	assert.equal(result.themes, 59);
	assert.equal(result.slots, 8);
	assert.equal(
		result.pairs,
		59 * 8 * (GROUNDS.length * 2 + 1),
		"dot and name on every ground, plus the plate glyph",
	);
	assert.deepEqual(result.misses, []);
	assert.ok(result.min.dot.ratio >= DOT_FLOOR, `${result.min.dot.ratio}`);
	assert.ok(result.min.name.ratio >= NAME_FLOOR, `${result.min.name.ratio}`);
});

test("NEGATIVE CONTROL: the checker fails a light dot and an unmixed name", () => {
	// A pale light-scheme dot (L 0.9) cannot hold 3:1 on a light ground.
	const pale = indexCss.replace(
		LIGHT_SLOT_0,
		"--lo-tag-0: light-dark(oklch(0.9",
	);
	assert.notEqual(pale, indexCss);
	const dotMiss = measure(pale, themesCss).misses;
	assert.ok(dotMiss.some((m) => m.kind === "dot" && m.slot === 0));
	// A name that keeps 100% of the dot (no mix toward ink) fails on light themes.
	const unmixed = indexCss.replace(INK_4, "$1 100%");
	assert.notEqual(unmixed, indexCss);
	assert.ok(measure(unmixed, themesCss).misses.some((m) => m.kind === "name"));
	// An out-of-gamut chroma is a failure of its own, not a silent clip.
	const loud = indexCss.replace(DARK_SLOT_4, "oklch(0.72 0.35 195)");
	assert.notEqual(loud, indexCss);
	assert.ok(
		measure(loud, themesCss).misses.some((m) => m.why === "out of gamut"),
	);
});

test("readSlots reads what the stylesheet declares", () => {
	const slots = readSlots(indexCss);
	assert.equal(slots.length, SLOTS);
	assert.deepEqual(
		slots.map((s) => s.light[2]),
		[10, 55, 100, 150, 195, 240, 285, 330],
	);
	for (const slot of slots) assert.equal(slot.dotShare, 0.5);
});
