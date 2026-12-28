/**
 * One voice per message in the sidebar's list-pane error sentences.
 *
 * THE LIVE INCIDENT (2026-12-27 12:19 EST, host load ~90, desktop server slow):
 * both the capabilities read and the chats catalogue read timed out on the same
 * 20 s transport deadline, so `chat-sidebar.tsx` rendered the same sentence
 * twice - the capabilities paragraph at the top of the entities region ("The
 * app waits up to 20 seconds for this read ... Nothing was read; ask again.
 * Showing the last chats loaded.") and the foot line under the chats list ("The
 * app waits up to 20 seconds for this read ..."), each with its own Retry.
 *
 * The decision is the shipped module, bundled in memory; nothing is faked. What
 * is NOT here: that the component MOUNTS the two sites. That wiring is pinned by
 * `scripts/provider-status.test.mjs`'s neighbours only for decisions, and the
 * component reads `errorVoice.capabilities` / `errorVoice.foot` / `errorVoice.footJoins`
 * directly - the three fields asserted below are the ones its JSX reads.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		contents:
			'export { sidebarErrorVoice } from "./src/renderer/src/features/chat/sidebar-error-voice";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	write: false,
});
const { sidebarErrorVoice } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** The transport's read-deadline sentence both timed-out reads carry verbatim. */
const DEADLINE =
	"The app waits up to 20 seconds for this read, and it was still running when the app stopped waiting. Nothing was read; ask again.";

test("the same message from both sites is stated once, by the capabilities paragraph", () => {
	assert.deepEqual(
		sidebarErrorVoice({ capabilities: DEADLINE, foot: DEADLINE }),
		{ capabilities: true, foot: false, footJoins: true },
	);
});

test("two different messages keep both sites, exactly as before", () => {
	// The catalogue's own refusal is a fact about the list that the capability
	// sentence does not state - only a repeated MESSAGE is a duplicate.
	assert.deepEqual(
		sidebarErrorVoice({
			capabilities: "The desktop plane is unavailable.",
			foot: DEADLINE,
		}),
		{ capabilities: true, foot: true, footJoins: false },
	);
});

test("one site alone keeps its own sentence and its own retry", () => {
	assert.deepEqual(sidebarErrorVoice({ capabilities: DEADLINE, foot: null }), {
		capabilities: true,
		foot: false,
		footJoins: false,
	});
	assert.deepEqual(sidebarErrorVoice({ capabilities: null, foot: DEADLINE }), {
		capabilities: false,
		foot: true,
		footJoins: false,
	});
});

test("whitespace around a message does not hide a repeat, and an empty message speaks nothing", () => {
	assert.deepEqual(
		sidebarErrorVoice({
			capabilities: ` ${DEADLINE}\n`,
			foot: DEADLINE,
		}),
		{ capabilities: true, foot: false, footJoins: true },
	);
	assert.deepEqual(sidebarErrorVoice({ capabilities: "   ", foot: DEADLINE }), {
		capabilities: false,
		foot: true,
		footJoins: false,
	});
	assert.deepEqual(sidebarErrorVoice({ capabilities: null, foot: null }), {
		capabilities: false,
		foot: false,
		footJoins: false,
	});
});
