import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";
import {
	DISTANCE_FLOOR,
	DOT_FLOOR,
	GROUNDS,
	NAME_FLOOR,
	SECTIONS,
	SLOTS,
	contrast,
	hexToLinear,
	measure,
	oklabToLinear,
	readSections,
	readSlots,
	readThemes,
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

/** rank -> slot, recorded once. A change here recolours every reader's tags. */
const FROZEN = [0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 7];
const FROZEN_RANKS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15];
/** An agent's plate still hashes its id (an agent has no rank). */
const FROZEN_PLATES = {
	"tag-review": 7,
	"tag-project": 1,
	a: 0,
	b: 1,
	"agent-alpha": null,
};

test("FNV-1a is the published function (reference vectors)", () => {
	assert.equal(colour.fnv1a(""), 0x811c9dc5);
	assert.equal(colour.fnv1a("a"), 0xe40c292c);
	assert.equal(colour.fnv1a("foobar"), 0xbf9cf968);
});

test("the rank -> slot mapping is frozen, stable, and the first eight ranks are distinct", () => {
	FROZEN_RANKS.forEach((rank, i) => {
		assert.equal(colour.tagColourSlot(rank), FROZEN[i], `rank ${rank}`);
		assert.equal(colour.tagColourSlot(rank), FROZEN[i]);
	});
	const first = new Set(
		Array.from({ length: 8 }, (_, r) => colour.tagColourSlot(r)),
	);
	assert.equal(first.size, 8, "eight tags, eight slots, no collision");
	assert.equal(colour.tagColourSlot(-1), 7, "never a negative slot");
	assert.equal(colour.TAG_COLOUR_SLOTS, SLOTS);
});

test("a tag's rank is its place by `order`, whatever order the list arrives in", () => {
	const tags = [
		{ id: "c", order: 7 },
		{ id: "a", order: 0 },
		{ id: "b", order: 3 },
	];
	assert.deepEqual(
		["a", "b", "c", "missing"].map((id) => colour.tagRank(tags, id)),
		[0, 1, 2, -1],
	);
	// A tie is broken by id, so two readers' lists agree.
	const tied = [
		{ id: "y", order: 1 },
		{ id: "x", order: 1 },
	];
	assert.deepEqual(
		["x", "y"].map((id) => colour.tagRank(tied, id)),
		[0, 1],
	);
});

test("a plate takes its slot from the agent's id, as it always did", () => {
	for (const [id, slot] of Object.entries(FROZEN_PLATES)) {
		if (slot === null) continue;
		assert.equal(
			colour.tagPlateColours(id).backgroundColor,
			`var(--lo-tag-plate-${slot})`,
			id,
		);
	}
});

test("section headings take their own tokens, never a tag slot's", () => {
	assert.equal(
		colour.sectionHeadingColour("pinned"),
		"var(--lo-section-ink-pinned)",
	);
	assert.equal(
		colour.sectionHeadingColour("unread"),
		"var(--lo-section-ink-unread)",
	);
	assert.equal(
		colour.sectionHeadingColour("running"),
		"var(--lo-section-ink-running)",
	);
	for (const key of ["today", "yesterday", "week", "older"])
		assert.equal(
			colour.sectionHeadingColour(key),
			"var(--lo-section-ink-time)",
		);
	assert.equal(colour.sectionHeadingColour("needs_you"), undefined);
	assert.equal(colour.sectionHeadingColour("agents"), undefined);
});

test("the derivation reads no clock and no randomness", () => {
	const source = readFileSync(SOURCE, "utf8").replace(BLOCK_COMMENTS, "");
	for (const forbidden of ["Math.random", "Date", "crypto", "performance"])
		assert.equal(source.includes(forbidden), false, forbidden);
});

test("the colour strings name tokens the stylesheet declares, and no hex", () => {
	for (const rank of FROZEN_RANKS) {
		const slot = colour.tagColourSlot(rank);
		assert.equal(colour.tagDotColour(rank), `var(--lo-tag-${slot})`);
		assert.equal(colour.tagNameColour(rank), `var(--lo-tag-ink-${slot})`);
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
		59 * 8 * (GROUNDS.length * 2 + 1) + 59 * 4 * GROUNDS.length,
		"dot and name on every ground, the plate glyph, and each section heading on every ground",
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

test("the section tokens sit outside the tag palette and clear every distance floor", () => {
	const sections = readSections(indexCss);
	assert.deepEqual(
		sections.map((x) => x.name),
		SECTIONS,
	);
	const tagHues = readSlots(indexCss).map((x) => x.light[2]);
	for (const section of sections) {
		assert.ok(
			!tagHues.includes(section.light[2]),
			`${section.name} reuses a tag hue`,
		);
		// Low chroma: it tints a heading, it does not compete with a tag's colour.
		assert.ok(section.light[1] <= 0.05, `${section.name} chroma`);
	}
	const result = measure(indexCss, themesCss);
	assert.deepEqual(result.misses, []);
	assert.equal(result.distances, 59 * (4 * 2 + 8 * (1 + 2 + 4)));
	for (const [kind, floor] of [
		["accent", DISTANCE_FLOOR.accent],
		["status:warning", DISTANCE_FLOOR.status],
		["status:danger", DISTANCE_FLOOR.status],
		["section", DISTANCE_FLOOR.section],
	])
		assert.ok(result.nearest[kind].value >= floor, kind);
	// The unread heading is neutral-cool: nowhere near the warning's amber.
	const unread = sections.find((x) => x.name === "unread");
	assert.ok(unread.light[2] > 180 && unread.light[2] < 260, "cool hue");
});

test("NEGATIVE CONTROL: a slot equal to a theme's accent, or a section equal to a tag, fails the distance floors", () => {
	const slots = readSlots(indexCss);
	const themes = readThemes(themesCss);
	const theme = themes.find((x) => x.scheme === "light");
	const [r, g, b] = oklabToLinear(oklchToLab(slots[3].light));
	const hex = `#${[r, g, b]
		.map((c) => {
			const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
			return Math.round(Math.min(1, Math.max(0, v)) * 255)
				.toString(16)
				.padStart(2, "0");
		})
		.join("")}`;
	// The theme's accent set to slot 3's own colour: the dot IS the accent.
	const same = themesCss.replace(
		new RegExp(
			`(\\[data-theme="${theme.name}"\\][^}]*--lo-accent:\\s*)#[0-9a-fA-F]{6}`,
		),
		`$1${hex}`,
	);
	assert.notEqual(same, themesCss);
	assert.ok(
		measure(indexCss, same).misses.some(
			(m) => m.kind === "accent" && m.theme === theme.name && m.slot === 3,
		),
		"a dot equal to the accent is caught",
	);
	// The warning token set to slot 1's colour is caught as a status miss.
	const [wr, wg, wb] = oklabToLinear(oklchToLab(slots[1].light));
	const warn = `#${[wr, wg, wb]
		.map((c) => {
			const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
			return Math.round(Math.min(1, Math.max(0, v)) * 255)
				.toString(16)
				.padStart(2, "0");
		})
		.join("")}`;
	const warned = themesCss.replace(
		new RegExp(
			`(\\[data-theme="${theme.name}"\\][^}]*--lo-warning:\\s*)#[0-9a-fA-F]{6}`,
		),
		`$1${warn}`,
	);
	assert.ok(
		measure(indexCss, warned).misses.some(
			(m) => m.kind === "status:warning" && m.slot === 1,
		),
	);
	// A section hue moved onto a tag slot's hue and chroma is caught as too close.
	const borrowed = indexCss
		.replace(
			/(--lo-section-pinned: light-dark\(oklch\(0\.52 )0\.04 307(\), oklch\(0\.72 )0\.04 307/,
			"$10.15 10$20.15 10",
		)
		.replace(
			/(--lo-section-ink-pinned: color-mix\(\s*in oklab,\s*var\(--lo-section-pinned\)) 65%/,
			"$1 50%",
		);
	assert.notEqual(borrowed, indexCss);
	const near = measure(borrowed, themesCss).misses;
	assert.ok(
		near.some((m) => m.kind === "section" && m.section === "pinned"),
		"a heading painted in a tag's colour is caught",
	);
});

const oklchToLab = ([L, C, H]) => {
	const h = (H * Math.PI) / 180;
	return [L, C * Math.cos(h), C * Math.sin(h)];
};
