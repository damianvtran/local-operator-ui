/**
 * Streamed text is never held back, and a burst fades in as a wipe
 * (`utils/streaming-ink.ts`, `.lo-stream-ink` in `styles/index.css`).
 *
 *     node --test scripts/streaming-no-lag.test.mjs
 *
 * The removed `canonical/paced-text.ts` tests pinned the paced reveal: its
 * drain curve, `MIN_CPS`, 32 ms timer
 * tick and word-snapped prefixes ARE the lag the operator reported on v0.64.19
 * ("it's not accelerating to match the true TPS emission"), so the tests that
 * encoded them are gone with it rather than adapted. What it pinned that still
 * matters is pinned again here or where it now lives:
 *  - no hook exists between the record and the renderer: `canonical-transcript`
 *    no longer imports a pacer and the transcript-level test in
 *    `transcript-arrival-cold-open.test.mjs` shows a 300-char delta in the DOM
 *    in its own commit (it FAILS on the paced build, which kept ~48 chars);
 *  - the ink duration token and the compaction horizon agree (below);
 *  - reduced motion, a non-arrival mount and re-activation never retract or
 *    hold text: `streaming-live-markdown.test.mjs` (a mounted row is static,
 *    a correction is static) and the settle test there;
 *  - the stagger plan (`inkPlan` / `inkRuns`): capped, bounded, append-stable
 *    and a partition of the text, so selection and copy see the same text.
 * What the browser does with it (frame cadence, the fade ramp, display lag in
 * frames) is the replay bench's job (`streaming-replay-bench.stories.tsx`).
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = resolve(ROOT, "node_modules", ".cache", "streaming-no-lag");
mkdirSync(CACHE, { recursive: true });
const bundle = await build({
	entryPoints: [
		resolve(ROOT, "src/renderer/src/features/chat/utils/streaming-ink.ts"),
	],
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const bundlePath = resolve(CACHE, "streaming-ink.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const ink = await import(pathToFileURL(bundlePath).href);
const {
	inkDelivery,
	inkPlan,
	inkRuns,
	INK_DURATION_MS,
	INK_STAGGER_CAP_MS,
	INK_STAGGER_MIN_CHARS,
	INK_MAX_RUNS,
	INK_SETTLE_MS,
} = ink;

const css = readFileSync(
	resolve(ROOT, "src/renderer/src/styles/index.css"),
	"utf8",
);
const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
const planFor = (length) => inkPlan(length, inkDelivery(0, length, 0), 0);
const stagger = (text, plan = planFor(text.length)) => inkRuns(text, plan);

test("a token-sized delta has no stagger: one run, zero delay", () => {
	for (const text of [
		"",
		"a",
		" and then",
		"x".repeat(INK_STAGGER_MIN_CHARS),
	]) {
		assert.deepEqual(stagger(text), [{ text, delayMs: 0 }]);
	}
});

test("the stagger is capped however big the burst: 300, 3,000 and 60,000 chars", () => {
	for (const n of [60, 600, 12_000]) {
		const text = words(n);
		const runs = stagger(text);
		const delays = runs.map((run) => run.delayMs);
		assert.equal(delays[0], 0, `${text.length} chars: head starts at once`);
		assert.ok(
			Math.max(...delays) <= INK_STAGGER_CAP_MS,
			`${text.length} chars: last run starts within ${INK_STAGGER_CAP_MS} ms (got ${Math.max(...delays)})`,
		);
		assert.deepEqual(
			delays,
			[...delays].sort((a, b) => a - b),
			"left to right",
		);
		assert.ok(runs.length <= INK_MAX_RUNS + 1, `${runs.length} runs: bounded`);
	}
	// A modest batch is not stretched to the cap: 40 chars ~ 20 ms.
	const mid = stagger(words(12));
	assert.ok(Math.max(...mid.map((r) => r.delayMs)) < INK_STAGGER_CAP_MS);
});

test("runs partition the text exactly and cut only at word gaps, never inside a surrogate pair, word or CRLF", () => {
	const samples = [
		words(80),
		`${words(30)}\r\n\r\n${words(30)}`,
		`${"😀 ".repeat(40)}end`,
		`${"é".repeat(5)} ${"a̐".repeat(30)} ${words(20)}`,
		`   ${words(40)}   `,
	];
	for (const text of samples) {
		const runs = stagger(text);
		assert.equal(runs.map((r) => r.text).join(""), text);
		for (const run of runs.slice(1)) {
			assert.match(run.text, /^[ \t\n\r]/, "a run opens with the word gap");
			assert.doesNotMatch(run.text, /^[\udc00-\udfff]/);
		}
		// \r never ends a run whose next run starts with \n.
		for (const [i, run] of runs.slice(0, -1).entries())
			assert.ok(
				!(run.text.endsWith("\r") && runs[i + 1].text.startsWith("\n")),
			);
	}
});

test("Han and kana prose, which has no word gaps, is still cut into runs", () => {
	const text = "これは長い日本語の文章です。".repeat(30);
	const runs = stagger(text);
	assert.ok(runs.length > 4, `got ${runs.length}`);
	assert.equal(runs.map((r) => r.text).join(""), text);
});

test("append-stable under a frozen plan: later text only changes the last run", () => {
	const text = words(60);
	const plan = planFor(text.length);
	const before = inkRuns(text, plan);
	const after = inkRuns(`${text}xyz and more words`, plan);
	for (let i = 0; i < before.length - 1; i++) {
		assert.deepEqual(after[i], before[i], `run ${i} unchanged`);
	}
	assert.ok(after[before.length - 1].text.startsWith(before.at(-1).text));
	// The same text re-planned at its new length would re-time the head.
	assert.notEqual(plan.delayAt(80), planFor(text.length * 4).delayAt(80));
});

test("INK_DURATION_MS equals the --duration-ink token the .lo-stream-ink rule animates with", () => {
	const ts = readFileSync(
		resolve(ROOT, "src/renderer/src/features/chat/utils/streaming-ink.ts"),
		"utf8",
	);
	const token = css.match(/--duration-ink:\s*(\d+)ms\s*;/);
	assert.ok(token, "index.css declares --duration-ink in ms");
	const rule = css.match(/\.lo-stream-ink\s*\{[^}]*\}/);
	assert.ok(rule, "index.css has a .lo-stream-ink rule");
	assert.match(
		rule[0],
		/animation:\s*lo-stream-ink\s+var\(--duration-ink\)/,
		"the rule uses the token, not a literal",
	);
	const horizon = ts.match(/export const INK_DURATION_MS = (\d+);/);
	assert.ok(horizon, "streaming-ink.ts exports a literal INK_DURATION_MS");
	assert.equal(Number(horizon[1]), Number(token[1]));
	assert.equal(INK_DURATION_MS, Number(token[1]));
	// A staggered batch's last run is still fading this long after its commit;
	// compacting sooner would cut that fade.
	assert.equal(INK_SETTLE_MS, INK_DURATION_MS + INK_STAGGER_CAP_MS);
	// ~160-220 ms per character is what reads as smooth at 60 and 120 Hz.
	assert.ok(INK_DURATION_MS >= 160 && INK_DURATION_MS <= 220);
});

test("a staggered run waits at the dim start (fill backwards) and reduced motion cannot make it wait", () => {
	const rule = css.match(/\.lo-stream-ink\s*\{[^}]*\}/)[0];
	assert.match(
		rule,
		/\bbackwards\b/,
		"the delay is held at the `from` opacity",
	);
	assert.match(rule, /--lo-stream-ink-from:\s*0\.\d+/);
	const reduced = css.match(
		/@media \(prefers-reduced-motion: reduce\) \{\s*\*,[^}]*\}/,
	);
	assert.ok(reduced, "the global reduced-motion cap is present");
	assert.match(reduced[0], /animation-delay:\s*0s\s*!important/);
	assert.match(reduced[0], /animation-duration:\s*0\.01ms\s*!important/);
	// Opacity only (the arrival slice test forbids the other property outright).
	const keyframes = css.match(/@keyframes lo-stream-ink\s*\{[\s\S]*?\n\}/)[0];
	assert.doesNotMatch(keyframes, /transform|translate|scale|height|margin/);
});

test("no pacer is wired between the record and the renderer", () => {
	const transcript = readFileSync(
		resolve(
			ROOT,
			"src/renderer/src/features/chat/canonical/canonical-transcript.tsx",
		),
		"utf8",
	);
	assert.doesNotMatch(transcript, /usePacedText|from "\.\/paced-text"/);
});
