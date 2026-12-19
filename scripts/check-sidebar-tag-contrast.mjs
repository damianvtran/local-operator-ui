#!/usr/bin/env node
/**
 * The contrast proof for the sidebar's derived tag colours.
 *
 *     node scripts/check-sidebar-tag-contrast.mjs
 *
 * For EVERY theme in `themes.generated.css` (all 59, light and dark) and EVERY one
 * of the 8 tag slots declared in `index.css`, it computes the WCAG ratio of
 *
 *   - the DOT   (`--lo-tag-<n>`)      against each sidebar ground, floor 3:1
 *     (a shape that is never the only carrier: the tag's name is beside it), and
 *   - the NAME  (`--lo-tag-ink-<n>`)  against each sidebar ground, floor 4.5:1
 *     (text),
 *
 * and the plate glyph (`--lo-tag-ink-<n>` on `--lo-tag-plate-<n>`, floor 3:1), and
 * exits 1 on any miss. The grounds are the ones a chat row sits on: the
 * sidebar's own `surface`, the row's `row-hover` and `row-selected` fills, and
 * `canvas` (the page rung a narrow window can show the sidebar over).
 *
 * THE TOKENS ARE READ FROM THE STYLESHEET, never restated here: `--lo-tag-<n>` is
 * `light-dark(oklch(...), oklch(...))` and `--lo-tag-ink-<n>` is a `color-mix` in
 * oklab toward `--color-ink`, so a number changed in `index.css` is the number
 * measured. Which half of `light-dark()` applies is the theme's `color-scheme`.
 *
 * WHAT IT DOES NOT SEE (a check's scope is a claim): the user's Contrast preset
 * (which moves ink and grounds at runtime, measured separately by
 * `check-contrast-presets.mjs` for the theme tokens themselves), Window Glass's
 * translucent grounds, and a custom theme. Forced-colors hides the dot and lets the
 * system palette colour the name, so it is not a case here.
 *
 * COLOUR MATHS: OKLCH -> OKLab -> linear sRGB (Ottosson's matrices), the colour
 * rounded to 8-bit sRGB as a display receives it, `color-mix(in oklab)` as a
 * straight mix of OKLab components. A slot out of the sRGB gamut is a failure of
 * its own: a browser would map it, and the proof would be measuring a colour
 * nobody sees.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "./entry-point.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STYLES = join(ROOT, "src/renderer/src/styles");

const HEX6 = /^#([0-9a-f]{6})$/i;
const COLOR_SCHEME = /color-scheme:\s*(light|dark)/;

export const SLOTS = 8;
export const DOT_FLOOR = 3;
export const NAME_FLOOR = 4.5;
/** The glyph on a fallback picture plate: a non-text mark, so the dot's floor. */
export const GLYPH_FLOOR = 3;
export const GROUNDS = ["surface", "row-hover", "row-selected", "canvas"];

/* ------------------------------------------------------------ colour maths */

const toLinear = (c) =>
	c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const toGamma = (c) =>
	c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;

export function hexToLinear(hex) {
	const match = HEX6.exec(hex.trim());
	if (!match) throw new Error(`not a 6-digit hex colour: ${hex}`);
	const n = Number.parseInt(match[1], 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) =>
		toLinear(v / 255),
	);
}

export function linearToOklab([r, g, b]) {
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return [
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
	];
}

export function oklabToLinear([L, a, b]) {
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
}

const oklchToOklab = ([L, C, H]) => {
	const h = (H * Math.PI) / 180;
	return [L, C * Math.cos(h), C * Math.sin(h)];
};

/** Linear sRGB -> the 8-bit colour a display gets, back as linear; `gamut` says if it was inside. */
function quantise(linear) {
	const EPS = 0.0005;
	const gamut = linear.every((c) => c >= -EPS && c <= 1 + EPS);
	const linearOut = linear.map((c) => {
		const clamped = Math.min(1, Math.max(0, c));
		return toLinear(Math.round(toGamma(clamped) * 255) / 255);
	});
	return { linear: linearOut, gamut };
}

export function luminance([r, g, b]) {
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}

/* ---------------------------------------------------------------- the CSS */

/** The two oklch() colours of `--lo-tag-<n>: light-dark(oklch(...), oklch(...))`. */
export function readSlots(indexCss) {
	const slots = [];
	const OKLCH = "oklch\\(\\s*([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)\\s*\\)";
	for (let n = 0; n < SLOTS; n++) {
		const dot = new RegExp(
			`--lo-tag-${n}:\\s*light-dark\\(\\s*${OKLCH}\\s*,\\s*${OKLCH}\\s*\\)\\s*;`,
		).exec(indexCss);
		if (!dot) throw new Error(`--lo-tag-${n} is not light-dark(oklch, oklch)`);
		const nums = dot.slice(1).map(Number);
		const name = new RegExp(
			`--lo-tag-ink-${n}:\\s*color-mix\\(\\s*in oklab,\\s*var\\(--lo-tag-${n}\\)\\s+([\\d.]+)%,\\s*var\\(--color-ink\\)\\s*\\)\\s*;`,
		).exec(indexCss);
		if (!name)
			throw new Error(
				`--lo-tag-ink-${n} is not a color-mix toward --color-ink`,
			);
		const plate = new RegExp(
			`--lo-tag-plate-${n}:\\s*color-mix\\(\\s*in oklab,\\s*var\\(--lo-tag-${n}\\)\\s+([\\d.]+)%,\\s*var\\(--color-sunken\\)\\s*\\)\\s*;`,
		).exec(indexCss);
		if (!plate)
			throw new Error(
				`--lo-tag-plate-${n} is not a color-mix toward --color-sunken`,
			);
		slots.push({
			light: nums.slice(0, 3),
			dark: nums.slice(3, 6),
			dotShare: Number(name[1]) / 100,
			plateShare: Number(plate[1]) / 100,
		});
	}
	return slots;
}

/** Every `[data-theme="x"] { ... }` block: its colour-scheme and hex tokens. */
export function readThemes(themesCss) {
	const themes = [];
	for (const m of themesCss.matchAll(
		/\[data-theme="([^"]+)"\]\s*\{([^}]*)\}/g,
	)) {
		const body = m[2];
		const scheme = COLOR_SCHEME.exec(body)?.[1];
		if (!scheme) throw new Error(`theme ${m[1]} declares no color-scheme`);
		const tokens = {};
		for (const t of body.matchAll(/--lo-([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g))
			tokens[t[1]] = t[2];
		themes.push({ name: m[1], scheme, tokens });
	}
	return themes;
}

/** The measured colours of one slot in one scheme and theme: dot and name, as linear sRGB. */
export function slotColours(slot, scheme, ink, sunken) {
	const dotLab = oklchToOklab(slot[scheme]);
	const dot = quantise(oklabToLinear(dotLab));
	// `color-mix(in oklab, dot <share>, ink)`: mixed from the colour as authored.
	const inkLab = linearToOklab(ink);
	const mixed = dotLab.map(
		(v, i) => v * slot.dotShare + inkLab[i] * (1 - slot.dotShare),
	);
	const name = quantise(oklabToLinear(mixed));
	const sunkenLab = linearToOklab(sunken);
	const plate = quantise(
		oklabToLinear(
			dotLab.map(
				(v, i) => v * slot.plateShare + sunkenLab[i] * (1 - slot.plateShare),
			),
		),
	);
	return { dot, name, plate };
}

/** Measure everything; `misses` is empty when every theme x slot x ground clears its floor. */
export function measure(
	indexCss = readFileSync(join(STYLES, "index.css"), "utf8"),
	themesCss = readFileSync(join(STYLES, "themes.generated.css"), "utf8"),
) {
	const slots = readSlots(indexCss);
	const themes = readThemes(themesCss);
	const misses = [];
	const min = {
		dot: { ratio: Number.POSITIVE_INFINITY },
		name: { ratio: Number.POSITIVE_INFINITY },
		glyph: { ratio: Number.POSITIVE_INFINITY },
	};
	const minBy = {
		light: { dot: Number.POSITIVE_INFINITY, name: Number.POSITIVE_INFINITY },
		dark: { dot: Number.POSITIVE_INFINITY, name: Number.POSITIVE_INFINITY },
	};
	let pairs = 0;
	for (const theme of themes) {
		const ink = hexToLinear(theme.tokens.ink);
		const sunken = hexToLinear(theme.tokens.sunken);
		slots.forEach((slot, n) => {
			const { dot, name, plate } = slotColours(slot, theme.scheme, ink, sunken);
			const glyph = contrast(name.linear, plate.linear);
			pairs++;
			if (glyph < min.glyph.ratio)
				min.glyph = { ratio: glyph, theme: theme.name, slot: n };
			if (glyph < GLYPH_FLOOR)
				misses.push({
					theme: theme.name,
					slot: n,
					kind: "glyph",
					ratio: Number(glyph.toFixed(2)),
					floor: GLYPH_FLOOR,
				});
			for (const [kind, colour, floor] of [
				["dot", dot, DOT_FLOOR],
				["name", name, NAME_FLOOR],
			]) {
				if (!colour.gamut)
					misses.push({
						theme: theme.name,
						slot: n,
						kind,
						why: "out of gamut",
					});
				for (const ground of GROUNDS) {
					const g = hexToLinear(theme.tokens[ground]);
					const ratio = contrast(colour.linear, g);
					pairs++;
					if (ratio < min[kind].ratio)
						min[kind] = { ratio, theme: theme.name, slot: n, ground };
					minBy[theme.scheme][kind] = Math.min(
						minBy[theme.scheme][kind],
						ratio,
					);
					if (ratio < floor)
						misses.push({
							theme: theme.name,
							slot: n,
							kind,
							ground,
							ratio: Number(ratio.toFixed(2)),
							floor,
						});
				}
			}
		});
	}
	return {
		themes: themes.length,
		light: themes.filter((t) => t.scheme === "light").length,
		dark: themes.filter((t) => t.scheme === "dark").length,
		slots: slots.length,
		pairs,
		min,
		minBy,
		misses,
	};
}

if (isEntryPoint(import.meta.url)) {
	const result = measure();
	const r = (v) => v.toFixed(2);
	console.log(
		`themes ${result.themes} (${result.light} light, ${result.dark} dark) x slots ${result.slots} x grounds ${GROUNDS.length}: ${result.pairs} measurements`,
	);
	console.log(
		`min dot  ${r(result.min.dot.ratio)}:1 (floor ${DOT_FLOOR}) at ${result.min.dot.theme} slot ${result.min.dot.slot} on ${result.min.dot.ground}; light ${r(result.minBy.light.dot)}, dark ${r(result.minBy.dark.dot)}`,
	);
	console.log(
		`min name ${r(result.min.name.ratio)}:1 (floor ${NAME_FLOOR}) at ${result.min.name.theme} slot ${result.min.name.slot} on ${result.min.name.ground}; light ${r(result.minBy.light.name)}, dark ${r(result.minBy.dark.name)}`,
	);
	console.log(
		`min glyph ${r(result.min.glyph.ratio)}:1 (floor ${GLYPH_FLOOR}) at ${result.min.glyph.theme} slot ${result.min.glyph.slot}`,
	);
	if (result.misses.length > 0) {
		console.error(`${result.misses.length} misses, first 15:`);
		for (const miss of result.misses.slice(0, 15))
			console.error(JSON.stringify(miss));
		process.exit(1);
	}
	console.log("every theme x slot x ground clears its floor");
}
