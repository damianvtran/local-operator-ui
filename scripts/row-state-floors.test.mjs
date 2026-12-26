import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The row states' floors, executable in the direction that FAILS.
 *
 * Why this file exists, and it is not a formality: `ROW_HOVER_CHROMA_FLOOR` and
 * `ROW_SELECTED_CHROMA_FLOOR` sat in `contrast-contract.mjs` DECLARED AND
 * ASSERTED NOWHERE - they were consumed by two failure-message strings and
 * compared against nothing - so a row state could desaturate to zero and pass
 * every check in the file. That is how 39 of the 59 themes shipped a hover
 * 60-77% less saturated than the panel it sits on, which is the operator's
 * report. The refinement round asserts them, and a bound asserted is still not a
 * bound proven: a floor whose comparison has a typo, or whose tolerance swallows
 * every reachable value, reads exactly like a floor that holds.
 *
 * So each case below lowers or widens a real palette value and requires the real
 * gate to FAIL with the message that names the bound. A case that stops failing
 * - because the assertion was deleted, inverted, or given slack that swallows
 * the mutation - fails THIS file, which is the property the previous round's
 * wiring did not have: it proved the constant was consumed, not that it could
 * fire.
 *
 * THE GATE IS RUN AGAINST A TEMPORARY COPY OF THE TWO TREES IT READS, and the
 * copy is the point rather than an implementation detail: `palettes/` is shared
 * with every parallel test in this suite (`palette-contract`,
 * `theme-registry-exhaustiveness`, `chat-sidebar-selection` all read it), and
 * mutating it in place for the length of a subprocess run is a race. The copy
 * costs under a second, and it is torn down in `after`.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PALETTES = join("src", "renderer", "src", "shared", "themes", "palettes");

const probeRoot = mkdtempSync(join(tmpdir(), "lo-row-state-floors-"));
// Copy only the gate scripts and `src/` subtrees `contrast-contract.mjs` reads
// (omitting `src/i18n`, `src/main`, and unrelated scripts) so every recursive
// `cpSync` stays well below `no-hardlink-write.mjs`'s 4,000-entry ceiling.
mkdirSync(join(probeRoot, "scripts"), { recursive: true });
for (const file of [
	"scripts/contrast-contract.mjs",
	"scripts/derive-glass-floors.mjs",
	"scripts/entry-point.mjs",
	"scripts/palette-source.mjs",
]) {
	cpSync(join(ROOT, file), join(probeRoot, file));
}
for (const dir of [
	"src/shared",
	"src/renderer/src/styles",
	"src/renderer/src/shared",
	"src/renderer/src/features",
]) {
	mkdirSync(dirname(join(probeRoot, dir)), { recursive: true });
	cpSync(join(ROOT, dir), join(probeRoot, dir), { recursive: true });
}
after(() => rmSync(probeRoot, { recursive: true, force: true }));

function invokeGate() {
	return spawnSync(
		process.execPath,
		[join(probeRoot, "scripts", "contrast-contract.mjs")],
		{ encoding: "utf8" },
	);
}

/** The gate's own verdict, as text. */
function runGate() {
	const run = invokeGate();
	return `${run.stdout ?? ""}${run.stderr ?? ""}`;
}

/**
 * Rewrite one role's literal in one palette of the COPY, and hand back the
 * original text so a case's mutations do not leak into the next one.
 */
function setHex(file, role, hex) {
	const path = join(probeRoot, PALETTES, file);
	const before = readFileSync(path, "utf8");
	const literal = new RegExp(`(\\n\\t\\t${role}: ")([#0-9A-Fa-f]+)(",)`);
	assert.ok(literal.test(before), `${file} does not declare \`${role}\``);
	writeFileSync(path, before.replace(literal, `$1${hex}$3`));
	return () => writeFileSync(path, before);
}

/** One mutated role, one expected failure: the whole shape of a case. */
function fires(file, role, hex, expected) {
	const restore = setHex(file, role, hex);
	try {
		return runGate();
	} finally {
		restore();
	}
}

const TOKYO_NIGHT = "tokyo-night.ts";

test("the unmutated tree passes the gate this file mutates", () => {
	/*
	 * The control, and it is what makes every case below a reading rather than an
	 * assumption: if the copy were broken - a missing sibling module, a palette
	 * the parser cannot read - every case would "fail" and prove nothing.
	 */
	const out = runGate();
	assert.match(out, /Contrast contract holds: \d+ assertions across 59 themes/);
});

test("picker hover keeps the anchored palette treatment separate from dialog and fallback rows", () => {
	const css = "src/renderer/src/styles/index.css";
	const host = "src/renderer/src/features/chat/pickers/picker-host.tsx";
	// Change the shipped selectors/classes in the passing copy, not the pins.
	const baseline = invokeGate();
	assert.equal(baseline.status, 0, baseline.stderr);
	// Exercise the exclusions independently; each protects a different row state.
	for (const [file, from, to, diagnostic] of [
		[
			css,
			"color-mix(in srgb, var(--picker-paper), var(--lo-ink) 6%)",
			"color-mix(in srgb, var(--picker-paper), var(--color-accent) 6%)",
			"anchored picker option row pointer tone",
		],
		/*
		 * Each exclusion of the ANCHORED hover selector, removed on its own. The
		 * fragment is the anchored rule's whole `:not(...)` list because the Model
		 * rows' own hover rule repeats the same `[aria-selected="true"],` lines -
		 * a bare exclusion fragment is no longer unique to the anchored rule.
		 */
		...[
			'\n\t\t\t[aria-selected="true"],',
			'\n\t\t\t[aria-disabled="true"],',
			',\n\t\t\t[data-picked="true"]',
		].map((exclusion) => {
			const block =
				'[data-quick-picker][data-picker-placement="anchored"]\n\t\t[role="option"][data-hovered="true"]:not(\n\t\t\t[aria-selected="true"],\n\t\t\t[aria-disabled="true"],\n\t\t\t[data-picked="true"]';
			return [
				css,
				block,
				block.replace(exclusion, ""),
				"anchored picker option row pointer scope",
			];
		}),
		[
			host,
			"!modelRow &&\n\t\t\t\t\t\t!anchored &&\n\t\t\t\t\t\tisHovered &&",
			"!anchored &&\n\t\t\t\t\t\tisHovered &&",
			"non-anchored picker option row pointer tint",
		],
		[
			host,
			"!modelRow &&\n\t\t\t\t\t\t!anchored &&\n\t\t\t\t\t\t(isPicked ||",
			"!anchored &&\n\t\t\t\t\t\t(isPicked ||",
			"non-anchored picker option row structural mark",
		],
	]) {
		const path = join(probeRoot, file);
		const before = readFileSync(path, "utf8");
		assert.equal(before.split(from).length, 2, `Unique mutation: ${from}`);
		try {
			writeFileSync(path, before.replace(from, to));
			const run = invokeGate();
			assert.equal(run.status, 1, `Gate must reject mutation: ${from}`);
			assert.ok(run.stderr.includes(`FAIL  ${diagnostic}:`), run.stderr);
		} finally {
			writeFileSync(path, before);
		}
	}
});

test("the Settings flat-surface contract accepts the tree and rejects selected-fill returns", () => {
	// A rejection is meaningful only after this exact copied tree passes. Mutate
	// the shipped rail, not the gate, so stale pins cannot masquerade as coverage.
	assert.match(
		runGate(),
		/Contrast contract holds: \d+ assertions across 59 themes/,
	);
	const path = join(
		probeRoot,
		"src/renderer/src/features/settings/components/settings-sidebar.tsx",
	);
	const before = readFileSync(path, "utf8");
	for (const [from, to, diagnostic] of [
		[
			"bg-transparent",
			"bg-row-selected",
			"settings rail continuous resting surface",
		],
		[
			'isActive ? "font-semibold text-ink" : "text-ink-muted"',
			'isActive ? rowCurrent : "text-ink-muted"',
			"settings rail current-page ink and weight",
		],
	]) {
		assert.ok(
			before.includes(from),
			`Settings mutation anchor missing: ${from}`,
		);
		try {
			writeFileSync(path, before.replace(from, to));
			assert.ok(runGate().includes(`FAIL  ${diagnostic}:`));
		} finally {
			writeFileSync(path, before);
		}
	}
});

test("the cast floor fires when a hover desaturates below its panel's half", () => {
	/*
	 * `tokyoNight` is the palette the defect was measured on: its panel carries
	 * C* 13.92, so the hover's floor is 0.5 x 13.92 = 6.96, and the value below
	 * carries C* 2.03 at the SAME `L*` step - the exact shape of the shipped
	 * value that started this round (C* 4.79 against 13.44, with the ΔE00 band it
	 * was scored on *being* that removal).
	 *
	 * Every tokyoNight fixture in this file was re-seated by the darker-grounds
	 * pass (2026-11-03): the panel moved #313448 -> #26293D (delta L* -5.07), so
	 * each mutation moved by the same delta L*, holding its own a and b. That
	 * keeps each case the same shape relative to the panel it is read against.
	 */
	const out = fires(TOKYO_NIGHT, "rowHover", "#313134", "cast floor");
	assert.match(
		out,
		/tokyoNight: `rowHover` #313134 carries C\* 2\.03, under the cast floor 6\.96/,
	);
});

test("the cast ceiling fires when a hover is a more saturated plane than its panel", () => {
	const out = fires(TOKYO_NIGHT, "rowHover", "#292F4D", "cast ceiling");
	assert.match(
		out,
		/tokyoNight: `rowHover` #292F4D carries C\* 20\.41, past the/,
	);
});

test("the L* rank floor fires when the selection stops out-ranking the hover", () => {
	const out = fires(TOKYO_NIGHT, "rowSelected", "#2C304A", "L* rank");
	assert.match(
		out,
		/tokyoNight: `rowSelected` #2C304A is 3\.46 `L\*` from `surface` where `rowHover` #2F303D is 3\.11/,
	);
});

test("the C* rank floor fires when the hover carries as much cast as the selection", () => {
	/*
	 * BOTH roles are mutated, because this is the rank the fleet's own floor
	 * cannot produce from one side: the hover's ceiling IS the panel's cast and
	 * the selection's floor IS the panel's cast, so the pair has to be brought to
	 * the same cast from both ends. It is also the shape of 14 shipped palettes,
	 * whose chroma rank was INVERTED - the hover quieter than the panel, the
	 * selection at it.
	 */
	const restoreHover = setHex(TOKYO_NIGHT, "rowHover", "#2D3043");
	const restoreSelected = setHex(TOKYO_NIGHT, "rowSelected", "#313447");
	try {
		const out = runGate();
		assert.match(
			out,
			/tokyoNight: `rowSelected` #313447 carries C\* 12\.77 where `rowHover` #2D3043 carries 12\.93/,
		);
	} finally {
		restoreSelected();
		restoreHover();
	}
});

test("the hover's share of the selection's step fires when the hover stops spending it", () => {
	/*
	 * Clause 2 of the operator's ask - "more should be a brightening against the
	 * backdrop" than the shipped 30% - as the relationship it is. The mutation is
	 * a legal value on every other bound: a 1.58 `L*` step clears the 1.5 floor.
	 */
	const out = fires(TOKYO_NIGHT, "rowHover", "#2B2D39", "the hover's share");
	assert.match(
		out,
		/tokyoNight: `rowHover` #2B2D39 takes 1\.58 `L\*` of the [\d.]+ the selection takes \(\d+%\), under the 50%/,
	);
});

test("the field floor fires on a fill indistinguishable from its own panel", () => {
	/*
	 * The replacement for the withdrawn ΔE00 4.0 band, and the case that says why
	 * it had to be replaced rather than lowered: this value is a legal light step
	 * away from its panel by eye - ΔE00 0.58 - and it is a palette's own colour, so
	 * every other assertion in the file has something to say about it instead.
	 */
	const out = fires(TOKYO_NIGHT, "rowHover", "#272A3D", "the field floor");
	assert.match(
		out,
		/tokyoNight: `rowHover` #272A3D is ΔE00 0\.58 from `surface` #26293D \(the field floor is 2\)/,
	);
});

test("a ledger row that is no longer needed fails the gate", () => {
	/*
	 * `catppuccinMacchiato` is in `ROW_STATE_MEASURED_SHORTFALL` for a pair rank
	 * of 0.94 `L*`, and the row is a CLAIM: this pair ranks 1.22 and the row is
	 * therefore stale. Without this case the ledgers would be the one part of the
	 * change that never fails when it stops being true - which is how the earlier
	 * round's thirteen pins outlived their causes.
	 */
	const restoreHover = setHex("catppuccin-macchiato.ts", "rowHover", "#30313E");
	const restoreSelected = setHex(
		"catppuccin-macchiato.ts",
		"rowSelected",
		"#2E334E",
	);
	try {
		const out = runGate();
		assert.match(
			out,
			/^FAIL\s+the fleet: the rank row for `catppuccinMacchiato`'s `rowSelected` is stale/m,
		);
	} finally {
		restoreSelected();
		restoreHover();
	}
});
