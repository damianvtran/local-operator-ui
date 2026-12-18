import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE SPOKEN SUMMARY'S PURE HALVES: the detection rule the transcript draws the
 * block by, and the block's state table. Both are pure so a divergence from the
 * server's `select_spoken` (`local_operator/voice/speakable.py`) is a failing
 * line here rather than a block drawn from a paragraph other than the one spoken.
 * The rendered block, the strip and the History row are
 * `voice-composer.test.mjs`'s.
 */

const bundle = await build({
	stdin: {
		contents: `
			export { splitSpokenSummary } from "./src/renderer/src/features/voice/spoken-summary";
			export { spokenBlockView, spokenFactsOf, replyCutNote, replayOffer, replayFactsOf, replayWhat, summaryPlayView } from "./src/renderer/src/features/voice/spoken-summary-model";
			export { useVoiceStore } from "./src/renderer/src/features/voice/voice-store";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const {
	splitSpokenSummary,
	spokenBlockView,
	spokenFactsOf,
	replyCutNote,
	replayOffer,
	summaryPlayView,
	replayFactsOf,
	replayWhat,
	useVoiceStore,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const split = (text, streaming = false) =>
	splitSpokenSummary(text, { streaming });
const split2 = (text, streaming) => splitSpokenSummary(text, { streaming });

test("no marker: nothing to fold, the reply is untouched", () => {
	assert.equal(split("Just a reply.\n\nWith two paragraphs."), null);
	// The word in prose is not a marker; only a paragraph START is.
	assert.equal(split("The spoken: word in the middle.\n\nDone."), null);
	assert.equal(split("It was spoken: aloud\n\nSpoken text follows."), null);
	assert.equal(split(""), null);
});

test("the last paragraph is lifted out; the body keeps everything above it", () => {
	const got = split(
		"Intro line.\n\nSecond paragraph.\n\nSpoken: Use SessionStart.",
	);
	assert.deepEqual(got, {
		body: "Intro line.\n\nSecond paragraph.",
		summary: "Use SessionStart.",
		last: true,
	});
});

test("the label is case-insensitive and may be bold, italic or wrapped", () => {
	for (const label of [
		"spoken:",
		"SPOKEN:",
		"**Spoken:**",
		"**Spoken**:",
		"_Spoken:_",
		"__Spoken:__",
	]) {
		const got = split(`Body.\n\n${label} Short answer.`);
		assert.equal(got?.summary, "Short answer.", label);
		assert.equal(got?.body, "Body.", label);
	}
	// A paragraph wrapped whole in bold drops its closing marker.
	assert.equal(
		split("Body.\n\n**Spoken: Short answer.**")?.summary,
		"Short answer.",
	);
});

test("the LAST marker wins, and an earlier one stays as prose", () => {
	const got = split("Spoken: the first.\n\nMiddle.\n\nSpoken: the second.");
	assert.equal(got?.summary, "the second.");
	assert.equal(got?.body, "Spoken: the first.\n\nMiddle.");
});

test("a label alone on its own line takes the next paragraph", () => {
	const got = split("Body.\n\n**Spoken:**\n\nThe fix is in.");
	assert.equal(got?.summary, "The fix is in.");
	assert.equal(got?.body, "Body.");
	// Same paragraph, label on its own line: the rest of the paragraph is the words.
	assert.equal(
		split("Body.\n\nSpoken:\nThe fix is in.")?.summary,
		"The fix is in.",
	);
});

test("a marker with nothing after it is no block once the reply has settled", () => {
	// The server falls back to the whole reply for an empty one: nothing to draw.
	assert.equal(split("Body.\n\nSpoken:"), null);
	assert.equal(split("Body.\n\nSpoken:   \n\n"), null);
});

test("code fences hide a marker, and a blank line inside one ends nothing", () => {
	assert.equal(
		split("Example:\n\n```\nSpoken: not a marker\n```\n\nDone."),
		null,
	);
	assert.equal(split("Example:\n\n```\nline\n\nSpoken: still code\n```"), null);
	assert.equal(
		split("Example:\n\n~~~\nSpoken: tilde fence\n~~~\n\nDone."),
		null,
	);
	// An unclosed fence runs to the end: a streaming fence never leaks a marker.
	assert.equal(split("Example:\n\n```\nSpoken: not yet closed", true), null);
	// A marker AFTER a fence is real.
	assert.equal(
		split("```\nSpoken: code\n```\n\nSpoken: real one.")?.summary,
		"real one.",
	);
});

test("four leading spaces is an indented code block; three is a paragraph", () => {
	assert.equal(split("Body.\n\n    Spoken: indented code"), null);
	assert.equal(
		split("Body.\n\n   Spoken: three spaces")?.summary,
		"three spaces",
	);
	// Not a list item, quote or heading either.
	for (const lead of ["- ", "> ", "## "]) {
		assert.equal(split(`Body.\n\n${lead}Spoken: nope`), null, lead);
	}
});

test("CRLF text finds the same paragraph", () => {
	const got = split("Body.\r\n\r\nSpoken: Short answer.");
	assert.equal(got?.summary, "Short answer.");
	assert.equal(got?.body, "Body.");
});

test("text after the paragraph moves above it: the block is always last", () => {
	const got = split("Intro.\n\nSpoken: Short.\n\nAfterword.");
	assert.equal(got?.body, "Intro.\n\nAfterword.");
	assert.equal(got?.last, false);
});

test("streaming: the block begins with the label, and the raw label never shows", () => {
	// The label has arrived, its words have not.
	assert.deepEqual(split("Body.\n\nSpoken:", true), {
		body: "Body.",
		summary: "",
		last: true,
	});
	// Words streaming in.
	assert.equal(
		split("Body.\n\nSpoken: Use Session", true)?.summary,
		"Use Session",
	);
	// From `spoke` on, a half-written label is held back from the prose and NO
	// block is drawn: the label is not whole, so there is nothing to label yet.
	for (const partial of [
		"Spoke",
		"Spoken",
		"**Spoken",
		"_Spoke",
		"**Spoken**",
	]) {
		const got = split(`Body.\n\n${partial}`, true);
		assert.equal(got?.body, "Body.", partial);
		assert.equal(got?.held, true, partial);
		assert.equal(got?.summary, "", partial);
	}
	// The whole label (colon and any closing mark arriving) is the block.
	for (const whole of ["Spoken:", "**Spoken:*", "**Spoken**:", "_Spoken:"]) {
		const got = split(`Body.\n\n${whole}`, true);
		assert.equal(got?.body, "Body.", whole);
		assert.equal(got?.held, undefined, whole);
		assert.equal(got?.summary, "", whole);
	}
	// Fewer than five letters is an ordinary word: prose, and no block.
	for (const word of ["S", "Sp", "Spo", "Spok", "_Sp", "**Spo"])
		assert.equal(split(`Body.\n\n${word}`, true), null, word);
	assert.equal(split("Body.\n\nSpot the difference", true), null);
	// Not a prefix any more once the paragraph has moved on.
	assert.equal(split("Body.\n\nSpoken-word poetry is fun", true), null);
});

/*
 * THE STREAMING SWEEP (review m1, QA Q-4): every label form the server accepts,
 * revealed one character at a time, against the three promises - an ordinary
 * paragraph is never held or boxed past `Spoke`; a half label never reaches the
 * prose from `spoke` on and draws no block; a whole label draws the block, and
 * only the words. `violations` is the sweep's own judge, so the negative control
 * below can hand it a rule that breaks each promise and see it fire.
 */
const FORMS = [
	["Spoken:", ""],
	["**Spoken:**", ""],
	["**Spoken**:", ""],
	["__Spoken:__", ""],
	["_Spoken:_", ""],
	["*Spoken:*", ""],
	["*Spoken*:", ""],
	["spoken:", ""],
];

function violations(splitFn) {
	const found = [];
	for (const [label] of FORMS) {
		const words = "Use SessionStart.";
		const text = `Body.\n\n${label} ${words}`;
		const start = "Body.\n\n".length;
		// The label is whole at its colon: that is when the server's rule matches.
		const labelEnd = start + label.indexOf(":") + 1;
		for (let end = start + 1; end <= text.length; end += 1) {
			const got = splitFn(text.slice(0, end), true);
			const shown = text.slice(start, end);
			const letters = shown.replace(/^[*_]+/, "").length;
			const tag = `${label} @${end - start}`;
			if (end >= labelEnd) {
				// The label is whole: the block, the words only, no label in the body.
				if (!got || got.held || got.body !== "Body.")
					found.push(`${tag}: block expected`);
				else if (/spoken/i.test(got.summary))
					found.push(`${tag}: label in summary`);
			} else if (letters >= 5) {
				// Half a label, long enough to hold: hidden and no block.
				if (!got || got.held !== true || got.body !== "Body.")
					found.push(`${tag}: hold expected`);
			} else if (got !== null) {
				found.push(`${tag}: too short to hold`);
			}
		}
	}
	// An ordinary paragraph is prose at every length, bar the one-delta `Spoke`.
	for (const word of [
		"Spotify is great.",
		"Sport is fun.",
		"Spokesperson said no.",
		"Spoke to the team.",
		"Spoken language is odd.",
	]) {
		const text = `Body.\n\n${word}`;
		for (let end = "Body.\n\n".length + 1; end <= text.length; end += 1) {
			const got = splitFn(text.slice(0, end), true);
			const shown = text.slice("Body.\n\n".length, end);
			if (got !== null && !/^spoke(n)?$/i.test(shown))
				found.push(`${word} @${shown}: held or boxed`);
		}
	}
	return found;
}

test("streaming sweep: every label form, one character at a time", () => {
	assert.deepEqual(violations(split2), []);
});

test("streaming sweep: the negative control fires on each broken rule", () => {
	// Never holds: a half label reaches the prose.
	assert.ok(
		violations((text) => splitSpokenSummary(text, { streaming: false }))
			.length > 0,
	);
	// Holds from two characters, as the old rule did: "Spotify" is boxed.
	const eager = (text, streaming) => {
		const got = splitSpokenSummary(text, { streaming });
		if (got) return got;
		const tail = text.split("\n\n").at(-1);
		return tail.length >= 2 && "spoken:".startsWith(tail.toLowerCase())
			? {
					body: text.slice(0, text.lastIndexOf("\n\n")),
					summary: "",
					last: true,
				}
			: null;
	};
	assert.ok(violations(eager).some((v) => v.includes("too short")));
	// Draws a block for a held label.
	const boxed = (text, streaming) => {
		const got = splitSpokenSummary(text, { streaming });
		return got?.held ? { ...got, held: undefined } : got;
	};
	assert.ok(violations(boxed).length > 0);
});

const facts = {
	streaming: false,
	voiceHere: true,
	voiceOff: false,
	answerOwed: false,
	entry: undefined,
	playingThis: false,
	requested: false,
	muted: false,
	paused: false,
	queued: false,
	skipped: false,
	stopsCurrent: false,
};
const summaryEntry = {
	sessionId: "s",
	source: "summary",
	truncated: false,
	interrupted: false,
	muted: false,
	at: 1,
};
const view = (patch) => spokenBlockView({ ...facts, ...patch });
const shape = (tone, control, disabled = false, extra = {}) => ({
	tone,
	control,
	disabled,
	...extra,
});

const speechPath = shape("static", null, false, { speechPath: true });

test("block state: a chat without the voice slot draws the speech-path Play, not the lane's inert Replay (design D3/D5)", () => {
	// Voice off, with or without a record: the lane offers nothing; the block
	// hands the control to the speech-store Play (`speechPath`).
	assert.deepEqual(view({ voiceHere: false, voiceOff: true }), speechPath);
	assert.deepEqual(
		view({ voiceHere: false, voiceOff: true, entry: summaryEntry }),
		speechPath,
	);
	// Held by another conversation: the same Play (open question 3: allowed).
	assert.deepEqual(
		view({ voiceHere: false, voiceOff: false, entry: summaryEntry }),
		speechPath,
	);
	// Paused holder: the lane hides Replay, the card keeps a working Play.
	assert.deepEqual(view({ entry: summaryEntry, paused: true }), speechPath);
	// The holder keeps the lane, unchanged.
	assert.deepEqual(view({ entry: summaryEntry }), shape("spoken", "replay"));
});

test("summary Play: one state table - idle, loading, playing, finished, stopped early, error, gate", () => {
	const play = (patch) =>
		summaryPlayView({
			loading: false,
			playing: false,
			outcome: undefined,
			gateBlocked: false,
			...patch,
		});
	assert.deepEqual(play({}), {
		tone: "static",
		control: "play",
		disabled: false,
		error: false,
	});
	assert.equal(play({ loading: true }).control, "stop");
	assert.equal(play({ loading: true }).tone, "speaking");
	assert.equal(play({ playing: true }).control, "stop");
	assert.equal(play({ outcome: "finished" }).control, "replay");
	assert.equal(play({ outcome: "finished" }).tone, "spoken");
	assert.equal(play({ outcome: "stopped" }).tone, "stopped");
	assert.equal(play({ outcome: "stopped" }).control, "replay");
	const failed = play({ outcome: "error" });
	assert.equal(failed.control, "retry");
	assert.equal(failed.error, true);
	// The gate blocks only a press that would START audio; Stop is always live.
	assert.equal(play({ gateBlocked: true }).disabled, true);
	assert.equal(play({ outcome: "error", gateBlocked: true }).disabled, true);
	assert.equal(play({ playing: true, gateBlocked: true }).disabled, false);
	assert.equal(play({ loading: true, gateBlocked: true }).disabled, false);
});

test("no backstop: the model has none, so a short summary under a shorter body keeps its card", () => {
	// The design's D2 backstop deleted the summary's text from the chat (the
	// paragraph is already stripped from the body), so it is gone: a card draws
	// whenever the paragraph exists, whatever the body's length.
	const parsed = split(
		"Done.\n\nSpoken: A summary longer than the body above it.",
	);
	assert.equal(parsed.body, "Done.");
	assert.ok(parsed.summary.length > parsed.body.length);
	const card = view({ voiceHere: false, voiceOff: true });
	assert.equal(card.speechPath, true, "and the card offers its Play");
	// A reply that is only the paragraph has an empty body and still has a card.
	const only = split("Spoken: Just this.");
	assert.equal(only.body, "");
	assert.equal(only.summary, "Just this.");
});

test("D1: a streaming voice-off card has no Play until the reply is complete", () => {
	const streaming = view({ voiceHere: false, voiceOff: true, streaming: true });
	assert.equal(streaming.control, null);
	assert.equal(streaming.speechPath, undefined);
	assert.equal(streaming.disabled, false);
	// Same for a conversation another chat holds, and for a paused voice.
	assert.equal(view({ voiceHere: false, streaming: true }).control, null);
	assert.equal(view({ paused: true, streaming: true }).speechPath, undefined);
	// Complete: the speech-path Play is back.
	assert.equal(view({ voiceHere: false, voiceOff: true }).speechPath, true);
});

test("block state: each spoken state and the control it offers", () => {
	const entry = summaryEntry;
	const spoken = (patch) => view({ entry, ...patch });
	assert.deepEqual(spoken({}), shape("spoken", "replay"));
	assert.deepEqual(
		spoken({ entry: { ...entry, interrupted: true } }),
		shape("stopped", "replay"),
	);
	assert.deepEqual(
		spoken({ entry: { ...entry, truncated: true } }),
		shape("cut", "replay"),
	);
	// Never heard (spoken while muted): "Play", even with the speaker back on.
	assert.deepEqual(
		spoken({ entry: { ...entry, muted: true } }),
		shape("muted", "play"),
	);
	// Spoken from the reply, not the summary: the block is a plain record that
	// still offers Replay.
	assert.deepEqual(
		spoken({ entry: { ...entry, source: "reply" } }),
		shape("static", "replay"),
	);
});

test("block state: asked or playing is 'Speaking', never 'Spoken aloud'; Replay stays pressable (barge-in)", () => {
	const entry = summaryEntry;
	// U2: the record exists from the request; the label does not claim the audio.
	assert.deepEqual(
		view({ entry, requested: true }),
		shape("speaking", "replay"),
	);
	assert.deepEqual(
		view({ entry, playingThis: true }),
		shape("speaking", "replay"),
	);
	// Muted while it plays: nothing is heard, and Play is the word.
	assert.deepEqual(
		view({ entry, playingThis: true, muted: true }),
		shape("muted", "play"),
	);
	// Asked, and the server has not yet said what it speaks: still "Speaking".
	assert.deepEqual(view({ requested: true }), shape("speaking", "replay"));
	// A request for a message this window has no record of, once refused, is plain.
	assert.deepEqual(view({ requested: false }), shape("static", "replay"));
	// A streaming paragraph that already has a record is the record's state.
	assert.deepEqual(
		view({ streaming: true, entry, requested: true }),
		shape("speaking", "replay"),
	);
});

test("block state: queue tones - a QUEUED message (from the real store, no spoken record yet) says 'Up next' with its place in the run, a dropped one 'Not played'", () => {
	/*
	 * THROUGH THE REAL STORE (`spokenFactsOf` is the same derivation
	 * `useSpokenFacts` subscribes to): enqueue writes queue + run and NO spoken
	 * entry, so the unit test must not hand the table an entry a queued message
	 * never has (review round 1, BLOCKER).
	 */
	useVoiceStore.setState({
		active: { session_id: "s", enabled_at: 1 },
		rig: { rig: "ready", clients: 1 },
		queue: [],
		run: null,
		playing: null,
		skipped: {},
		spoken: {},
		lastSpoken: null,
		speakRequest: null,
		activity: null,
		exchange: null,
	});
	const store = useVoiceStore.getState();
	store.enqueue({ sessionId: "s", messageId: "m1" });
	store.enqueue({ sessionId: "s", messageId: "m2" });
	assert.equal(useVoiceStore.getState().spoken.m2, undefined);
	const factsOf = (id) => spokenFactsOf(useVoiceStore.getState(), "s", id);
	assert.deepEqual(
		spokenBlockView({ ...factsOf("m2"), streaming: false }),
		shape("queued", "replay", false, { queue: { pos: 2, total: 2 } }),
	);
	// Once m1 is taken off the queue, m2 is first in line but still 2 of the run.
	useVoiceStore.getState().shiftQueue();
	assert.deepEqual(
		spokenBlockView({ ...factsOf("m2"), streaming: false }),
		shape("queued", "replay", false, { queue: { pos: 2, total: 2 } }),
	);
	// Dropped before it was spoken: the store marks it skipped, the card says so.
	useVoiceStore.getState().clearQueue(500);
	assert.equal(factsOf("m2").skipped, true);
	assert.deepEqual(
		spokenBlockView({ ...factsOf("m2"), streaming: false }),
		shape("skipped", "replay"),
	);
	// A message never queued and never spoken is still the plain record.
	assert.deepEqual(
		spokenBlockView({ ...factsOf("m9"), streaming: false }),
		shape("static", "replay"),
	);
	// Voice off hands even a message the queue dropped to the speech-path Play.
	useVoiceStore.setState({ active: null });
	assert.deepEqual(
		spokenBlockView({ ...factsOf("m2"), streaming: false }),
		speechPath,
	);
});

test("block state: ONE replay rule - paused/held: none; voice off: inert with note; muted: Play; never disabled for busy", () => {
	const entry = summaryEntry;
	// Paused: the lane offers none (and the block draws the speech-path Play).
	assert.deepEqual(view({ entry, paused: true }), speechPath);
	assert.deepEqual(view({ entry, muted: true }), shape("spoken", "play"));
	const offer = (patch) =>
		replayOffer({
			voiceHere: true,
			voiceOff: false,
			paused: false,
			muted: false,
			...patch,
		});
	assert.deepEqual(offer({}), {
		word: "replay",
		disabled: false,
		voiceOff: false,
	});
	assert.equal(offer({ voiceHere: false, voiceOff: false }), null);
	assert.equal(offer({ paused: true }), null);
	assert.deepEqual(offer({ voiceHere: false, voiceOff: true }), {
		word: "replay",
		disabled: true,
		voiceOff: true,
	});
	assert.deepEqual(offer({ muted: true }), {
		word: "play",
		disabled: false,
		voiceOff: false,
	});
	// Stops-current marks the button's name when another message plays.
	assert.deepEqual(
		view({ entry, stopsCurrent: true }),
		shape("spoken", "replay", false, { stopsCurrent: true }),
	);
});

test("replay facts: voice here, voice off when no holder, paused and muted from the rig", () => {
	const state = {
		active: { session_id: "s", enabled_at: 1 },
		rig: { rig: "ready", clients: 1 },
		activity: null,
		speakRequest: null,
		exchange: null,
	};
	const read = (patch, id = "s") => replayFactsOf({ ...state, ...patch }, id);
	assert.deepEqual(read({}), {
		voiceHere: true,
		voiceOff: false,
		paused: false,
		muted: false,
	});
	// Busy is not a fact: playing or a request in flight never disables Replay.
	assert.equal("busy" in read({ activity: "speaking" }), false);
	assert.equal(read({ active: null, rig: undefined }, "s").voiceOff, true);
	assert.equal(read({}, "t").voiceOff, false);
	assert.equal(
		replayFactsOf({ ...state, active: null }, undefined).voiceOff,
		true,
	);
	assert.equal(read({}, "t").voiceHere, false);
	assert.equal(replayFactsOf(state, undefined).voiceHere, false);
	assert.equal(read({ rig: { rig: "ready", paused: true } }).paused, true);
	assert.equal(read({ rig: { rig: "ready", muted: true } }).muted, true);
});

test("replayWhat: quotes ~48 chars with an ellipsis and drops a closing full stop", () => {
	assert.equal(replayWhat(undefined), "");
	assert.equal(replayWhat("Spoken aloud."), "Spoken aloud");
	assert.equal(replayWhat("one\n\n two"), "one two");
	const long = "x".repeat(60);
	assert.equal(replayWhat(long).length, 48);
	assert.equal(replayWhat(long).endsWith("…"), true);
	assert.equal(replayWhat("x".repeat(48)).length, 48);
	// A full stop or space at the cut is dropped before the ellipsis: no "…. ".
	assert.equal(replayWhat(`${"a".repeat(46)} bc`), `${"a".repeat(46)}…`);
	assert.equal(replayWhat(`${"a".repeat(46)}. bc`), `${"a".repeat(46)}…`);
});

test("block state: streaming says 'to be spoken' only when an answer is owed", () => {
	const base = { streaming: true, answerOwed: true };
	assert.deepEqual(view(base), shape("upcoming", null));
	assert.deepEqual(view({ ...base, answerOwed: false }), shape("static", null));
});

test("the fallback footnote: only a cut reply, only with voice on", () => {
	const entry = (patch) => ({
		sessionId: "s",
		source: "reply",
		truncated: true,
		interrupted: false,
		muted: false,
		at: 1,
		...patch,
	});
	assert.equal(replyCutNote(entry({}), true), true);
	assert.equal(replyCutNote(entry({}), false), false);
	assert.equal(replyCutNote(entry({ truncated: false }), true), false);
	// A summary's own cut is the block's label, not a footnote.
	assert.equal(replyCutNote(entry({ source: "summary" }), true), false);
	assert.equal(replyCutNote(undefined, true), false);
});
