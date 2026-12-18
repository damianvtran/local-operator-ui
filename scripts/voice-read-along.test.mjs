/**
 * THE READING HIGHLIGHT'S MAP (`read-along.ts`): where each spoken piece sits in
 * the card's text.
 *
 * The pieces below are the server's own output (`segments.speak_segments` at
 * origin/main of local-operator, run on these texts), not hand-cut: the first is
 * one sentence and the rest pack up to 200 characters. `md` shows the cleaning
 * the card does not undergo - emphasis marks dropped, a link reduced to its
 * label, code and a bare URL spoken as a short word - which is why the pieces
 * are FOUND in the card by their letters and digits and never cut out by length.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	entryPoints: ["src/renderer/src/features/voice/read-along.ts"],
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const { readAlong, readStateOf } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const FIXTURES = {
	long: {
		display:
			"Use SessionStart: it runs at the start and after every memory reset, so the record is back before the first action. PreToolUse is for blocking risky actions, and PostToolUse only adds a note afterwards. A fourth hook, Stop, runs when the agent finishes a turn and can ask it to continue. A fifth, UserPromptSubmit, runs before your message reaches the model. A sixth, Notification, fires when the agent needs your attention. None of these three reload the memory by themselves, which is why SessionStart is the one to reach for.",
		segments: [
			"Use SessionStart: it runs at the start and after every memory reset, so the record is back before the first action. ",
			"PreToolUse is for blocking risky actions, and PostToolUse only adds a note afterwards. A fourth hook, Stop, runs when the agent finishes a turn and can ask it to continue. ",
			"A fifth, UserPromptSubmit, runs before your message reaches the model. A sixth, Notification, fires when the agent needs your attention. ",
			"None of these three reload the memory by themselves, which is why SessionStart is the one to reach for.",
		],
	},
	md: {
		display:
			"**Short version:** the fix is in `byok-voice.ts`, see [the PR](https://github.com/x/y/pull/1) for details. It sends the index of each piece as it starts, so the card can follow along. Nothing else changes, and the full reply stays on screen for you to read at your own pace. Check https://example.com/docs when you have a minute.",
		segments: [
			"Short version: the fix is in byok-voice.ts, see the PR for details. ",
			"It sends the index of each piece as it starts, so the card can follow along. Nothing else changes, and the full reply stays on screen for you to read at your own pace. ",
			"Check link when you have a minute.",
		],
	},
};
const states = (map, index) =>
	map.parts.map((_, n) => readStateOf(map, n, index));

test("a plain summary tiles into one part per piece, in order, losing no words", () => {
	const { display, segments } = FIXTURES.long;
	const map = readAlong(display, segments);
	assert.equal(map.parts.length, segments.length);
	assert.deepEqual(map.partOfPiece, [0, 1, 2, 3]);
	// The parts and their gaps put the card's text back exactly.
	assert.equal(map.parts.map((p) => p.text + p.gap).join(""), display);
	// Each part begins with its piece.
	map.parts.forEach((part, n) =>
		assert.ok(part.text.startsWith(segments[n].slice(0, 20)), `part ${n}`),
	);
	// The wash never ends in a gap.
	for (const part of map.parts) assert.equal(part.text, part.text.trimEnd());
});

test("the current part is now, earlier ones done, later ones next", () => {
	const map = readAlong(FIXTURES.long.display, FIXTURES.long.segments);
	assert.deepEqual(states(map, -1), ["next", "next", "next", "next"]);
	assert.deepEqual(states(map, 0), ["now", "next", "next", "next"]);
	assert.deepEqual(states(map, 2), ["done", "done", "now", "next"]);
	assert.deepEqual(states(map, 3), ["done", "done", "done", "now"]);
	// An index past the end (a longer reply than the map) holds on the last part.
	assert.deepEqual(states(map, 9), ["done", "done", "done", "now"]);
});

test("a card with markdown, a link and a URL still finds every piece", () => {
	const { display, segments } = FIXTURES.md;
	assert.ok(segments[2].includes("link"), "the server spoke the URL as a word");
	const map = readAlong(display, segments);
	assert.equal(map.parts.length, 3);
	assert.equal(map.parts.map((p) => p.text + p.gap).join(""), display);
	assert.ok(map.parts[1].text.startsWith("It sends the index"));
	assert.ok(map.parts[2].text.startsWith("Check https://example.com"));
});

test("a piece that is not in the card (the truncation tail) joins the part before it", () => {
	const { display, segments } = FIXTURES.long;
	const withTail = [
		...segments,
		"That's where I'll stop. The rest is on screen.",
	];
	const map = readAlong(display, withTail);
	assert.equal(map.parts.length, segments.length);
	assert.equal(map.partOfPiece[4], 3);
	assert.deepEqual(states(map, 4), ["done", "done", "done", "now"]);
});

test("one piece, no pieces, empty text, or words that are not in the card draw no highlight", () => {
	const { display, segments } = FIXTURES.long;
	assert.equal(readAlong(display, [segments[0]]), null);
	assert.equal(readAlong(display, []), null);
	assert.equal(readAlong("", segments), null);
	assert.equal(
		readAlong(
			"A completely different paragraph that was never spoken.",
			segments,
		),
		null,
	);
});

test("letter case, accents and a non-Latin script are matched by their letters", () => {
	const map = readAlong("Hello there. ÉCOLE NOUVELLE ouvre. 你好世界。再见。", [
		"Hello there. ",
		"école nouvelle ouvre. ",
		"你好世界。",
		"再见。",
	]);
	assert.equal(map.parts.length, 4);
	assert.equal(map.parts[2].text, "你好世界。");
});

test("a repeated opening does not pull a later piece back to the first", () => {
	const text = "Done. Done. Done and dusted, the rest follows.";
	const map = readAlong(text, [
		"Done. ",
		"Done. ",
		"Done and dusted, the rest follows.",
	]);
	assert.equal(map.parts.length, 3);
	assert.deepEqual(
		map.parts.map((p) => p.text),
		["Done.", "Done.", "Done and dusted, the rest follows."],
	);
});

test("a short piece that repeats words from the one before does not start inside it, or inside a word", () => {
	// 1: "so it works" also occurs inside "also it works" (mid-word).
	const one = [
		"Done. ",
		"It was fine and also it works across the board, every single check, and nothing broke at all. ",
		"So it works.",
	];
	const mapOne = readAlong(one.join(""), one);
	assert.equal(mapOne.parts.length, 3);
	assert.ok(mapOne.parts[1].text.endsWith("nothing broke at all."));
	assert.equal(mapOne.parts[2].text, "So it works.");
	// 2: "passed" occurs earlier in the previous piece, before it is used up.
	const two = [
		"Hello there. ",
		"I changed the settings page and everything passed after the rerun, so the branch is ready to review whenever you like. ",
		"Passed.",
	];
	const mapTwo = readAlong(two.join(""), two);
	assert.equal(mapTwo.parts.length, 3);
	assert.equal(mapTwo.parts[2].text, "Passed.");
	// 3: sentences that open alike (the 24-letter probe is the same for all).
	const three = [
		"Updated the config for server one. ",
		"Updated the config for server two. Updated the config for server three. ",
		"Updated the config for server four. Updated the config for server five.",
	];
	const mapThree = readAlong(three.join(""), three);
	assert.equal(mapThree.parts.length, 3);
	assert.ok(
		mapThree.parts[1].text.startsWith("Updated the config for server two"),
	);
	assert.ok(
		mapThree.parts[2].text.startsWith("Updated the config for server four"),
	);
});

test("text with no spaces (Chinese, Japanese): pieces cut at the 200 character limit begin mid-run and are still found, at the cut", () => {
	// Distinct sentences, so each cut has one right answer (a text that repeats
	// itself is ambiguous in any script, as it is in English).
	const make = (stems) =>
		Array.from(
			{ length: 30 },
			(_, n) => `${stems[n % stems.length]}${n}。`,
		).join("");
	for (const text of [
		make(["今天我们完成了语音朗读高亮功能", "这个部分用来标出正在朗读的句子"]),
		make([
			"今日は音声の読み上げを完成させました",
			"この部分は読み上げ中の文を示します",
		]),
	]) {
		const cuts = [200, 400];
		const pieces = [
			text.slice(0, cuts[0]),
			text.slice(cuts[0], cuts[1]),
			text.slice(cuts[1]),
		];
		const map = readAlong(text, pieces);
		assert.ok(map);
		assert.deepEqual(map.partOfPiece, [0, 1, 2]);
		assert.deepEqual(
			map.parts.map((part) => part.text.length),
			[200, 200, text.length - 400],
			"each part starts exactly where its piece does",
		);
		assert.equal(map.parts.map((p) => p.text + p.gap).join(""), text);
	}
});
