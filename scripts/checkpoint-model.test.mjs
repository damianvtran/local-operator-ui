import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE CHECKPOINT RAIL'S PURE RULES — subtle mark state table, mark state
 * precedence, turn counting, locale clock formatting, and user-only tick
 * accessible names.
 *
 * The wire fields here are the backend's own: `ts` is epoch SECONDS — a
 * fixture built in milliseconds would sail through every label assertion
 * wrongly, so the clock cases construct their instant and divide.
 */

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/canonical/checkpoint-model"; export { setLocale } from "./src/i18n";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	write: false,
	tsconfig: "tsconfig.web.json",
});
const model = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** One user checkpoint, with the fields a case is not about filled in plausibly. */
const checkpoint = (over = {}) => ({
	id: "u1",
	kind: "user",
	turn: 1,
	ts: 1780000000,
	seq: 10,
	text: "a message",
	...over,
});

test("the state ladder's classes are the subtle dark-tick table", () => {
	assert.deepEqual(model.CHECKPOINT_MARK_CLASS, {
		rest: "scale-x-50 bg-ink-disabled",
		preview: "scale-x-85 bg-ink-dim",
		active: "scale-x-100 bg-ink-muted",
		unloaded: "scale-x-35 bg-ink-disabled opacity-70",
	});
});

test("checkpointMarkState's precedence is active > preview > unloaded > rest", () => {
	assert.equal(
		model.checkpointMarkState({
			id: "u5",
			previewId: "u5",
			activeId: "u5",
			loaded: false,
		}),
		"active",
		"the reading position outranks a preview and the resident window",
	);
	assert.equal(
		model.checkpointMarkState({
			id: "u5",
			previewId: "u5",
			activeId: null,
			loaded: false,
		}),
		"preview",
		"a previewed mark previews even when its turn is unloaded",
	);
	assert.equal(
		model.checkpointMarkState({
			id: "u5",
			previewId: null,
			activeId: null,
			loaded: false,
		}),
		"unloaded",
		"unloaded outranks rest",
	);
	assert.equal(
		model.checkpointMarkState({ id: "u5", previewId: null, activeId: null }),
		"rest",
		"rest is the default; loaded defaults to true",
	);
});

test("the accessible name is the user-message form, with or without a real clock", () => {
	/* 2026-09-28 14:32 LOCAL, the unit the journal itself carries. */
	const ts = new Date(2026, 8, 28, 14, 32).getTime() / 1000;
	assert.equal(
		model.checkpointAriaLabel(checkpoint({ ts }), 2),
		"Jump to your message in turn 1 of 2, 2:32 PM",
	);
	/* A zero/garbage ts drops the time half rather than printing 12:00 AM. */
	assert.equal(
		model.checkpointAriaLabel(checkpoint({ ts: 0 }), 4),
		"Jump to your message in turn 1 of 4",
	);
	assert.equal(
		model.checkpointAriaLabel(checkpoint({ ts: Number.NaN }), 4),
		"Jump to your message in turn 1 of 4",
	);
});

test("the clock is the locale's, not a hand-built English pattern (QA round 1, Q1)", () => {
	const ts = new Date(2026, 8, 28, 14, 32).getTime() / 1000;
	try {
		model.setLocale("en");
		assert.equal(model.checkpointClockLabel(ts), "2:32 PM");
		model.setLocale("fr");
		const french = model.checkpointClockLabel(ts);
		assert.equal(
			french,
			"14:32",
			"a 24-hour locale tells the time its own way",
		);
		assert.ok(
			!/\b(AM|PM)\b/.test(french),
			"no English meridiem survives into a non-English clock",
		);
		const label = model.checkpointAriaLabel(checkpoint({ ts }), 2);
		assert.ok(
			label.includes("14:32"),
			"and the tick's accessible name carries that same clock",
		);
		assert.ok(
			!/\bPM\b/.test(label),
			"the sentence as a whole carries no English meridiem",
		);
	} finally {
		model.setLocale("en");
	}
});

test("turn naming helpers are absent from checkpoint-model", () => {
	for (const removed of [
		"checkpointGeneratingName",
		"checkpointTurnLabel",
		"checkpointLeadLabel",
		"checkpointTitle",
		"checkpointNamingPending",
		"checkpointSummary",
		"CHECKPOINT_OUTCOME_LABELS",
		"checkpointNamingStateFor",
		"checkpointPendingIds",
	]) {
		assert.equal(
			removed in model,
			false,
			`${removed} should be removed with turn naming`,
		);
	}
});

test("Turn N of M counts the highest turn ordinal", () => {
	const list = [
		checkpoint({ id: "u1", kind: "user", turn: 1 }),
		checkpoint({ id: "u2", kind: "user", turn: 2 }),
		checkpoint({ id: "u3", kind: "user", turn: 4 }),
	];
	assert.equal(model.checkpointTurnCount(list), 4);
	assert.equal(model.checkpointTurnCount([]), 0);
});
