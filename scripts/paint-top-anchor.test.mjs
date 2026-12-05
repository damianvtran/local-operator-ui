import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * WHICH PAINTS KEEP THE TRANSCRIPT'S TOP ANCHOR.
 *
 * A pane showing a CACHED FRAGMENT, even after live metadata arrives,
 * must not top-anchor before its durable page lands, because
 * the page that replaces it is taller and the auto margin that centred the
 * fragment would resolve to zero at that moment, moving every row by the
 * pane's leftover height (measured at 200.6 px for the first visible row,
 * 212.6 px for the last, in one frame). Everything else keeps today's layout:
 * a pane with no remaining claim, and a complete cached conversation (a genuinely
 * short conversation belongs at the top).
 *
 * WHAT THIS FILE PINS is the truth table of the pure decision the transcript
 * column reads, with no DOM and no React - the mount that consumes it is
 * `transcript-stale-paint-anchor.test.mjs`'s subject.
 */

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/canonical/paint-top-anchor";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
});
const { paintKeepsTopAnchor } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("an incomplete cached paint drops the top anchor", () => {
	assert.equal(paintKeepsTopAnchor(false), false);
});

test("a complete cached paint keeps the top anchor", () => {
	assert.equal(paintKeepsTopAnchor(true), true);
});

test("without a coverage claim the ordinary top anchor applies", () => {
	assert.equal(paintKeepsTopAnchor(null), true, "history has arrived");
	assert.equal(paintKeepsTopAnchor(), true, "no cached paint seeded the pane");
});
