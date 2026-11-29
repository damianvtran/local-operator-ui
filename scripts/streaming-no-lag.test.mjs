/**
 * Streamed text has no JS pacing or delayed fade. The live renderer tests
 * assert exact DOM, starts, stable nodes and compaction on delivery; the
 * transcript fixture checks real store text reaches it without a drain.
 * These guards tie the renderer's settle clock to the CSS opacity ramp and
 * keep reduced motion authoritative, without shipping a second clock.
 *
 *     node --test scripts/streaming-no-lag.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const css = readFileSync(
	resolve(ROOT, "src/renderer/src/styles/index.css"),
	"utf8",
);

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
	assert.equal(Number(token[1]), 200);
});

test("new ink has one immediate opacity ramp, and reduced motion settles it", () => {
	const rule = css.match(/\.lo-stream-ink\s*\{[^}]*\}/);
	assert.ok(rule, "index.css has a .lo-stream-ink rule");
	assert.match(rule[0], /--lo-stream-ink-from:\s*0\.25;/);
	assert.match(
		rule[0],
		/animation:\s*lo-stream-ink var\(--duration-ink\) var\(--ease-out-quart\);/,
	);
	assert.doesNotMatch(rule[0], /animation-delay:/);
	const reduced = css.match(
		/@media \(prefers-reduced-motion: reduce\) \{\s*\*,[^}]*\}/,
	);
	assert.ok(reduced, "the global reduced-motion cap is present");
	assert.match(reduced[0], /animation-delay:\s*0s\s*!important/);
	assert.match(reduced[0], /animation-duration:\s*0\.01ms\s*!important/);
	// Match the whole rule so a second (geometry-changing) property fails.
	assert.match(
		css,
		/@keyframes lo-stream-ink\s*\{\s*from\s*\{\s*opacity: var\(--lo-stream-ink-from, 0\.55\);\s*\}\s*to\s*\{\s*opacity: 1;\s*\}\s*\}/,
	);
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
