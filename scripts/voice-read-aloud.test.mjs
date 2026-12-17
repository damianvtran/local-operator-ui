import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE READ-ALOUD QUEUE'S PURE HALVES: the store's queue/run/playing/skipped
 * actions (voice-store.ts) and the answering-window rules of the turn fold
 * (voice-turns.ts), driven with no React and no rig. The controller's runner is
 * the thin loop over these actions; the races it has to keep are pinned here as
 * the state transitions it relies on.
 */

const bundle = await build({
	stdin: {
		contents: `
			export { useVoiceStore } from "./src/renderer/src/features/voice/voice-store";
			export * from "./src/renderer/src/features/voice/voice-turns";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const { useVoiceStore, initialVoiceTurns, stepVoiceTurns } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const S = "s1";
const reset = () => {
	useVoiceStore.setState({
		active: { session_id: S, enabled_at: 1 },
		rig: { rig: "ready", clients: 1 },
		queue: [],
		run: null,
		playing: null,
		skipped: {},
		spoken: {},
		lastSpoken: null,
		speakRequest: null,
		activity: null,
	});
};

test("queue: enqueue grows the run and dedupes by id (queued, spoken, in flight, playing)", () => {
	reset();
	const store = useVoiceStore.getState();
	store.enqueue({ sessionId: S, messageId: "m1" });
	store.enqueue({ sessionId: S, messageId: "m2" });
	store.enqueue({ sessionId: S, messageId: "m1" });
	assert.deepEqual(useVoiceStore.getState().queue, [
		{ sessionId: S, messageId: "m1" },
		{ sessionId: S, messageId: "m2" },
	]);
	assert.deepEqual(useVoiceStore.getState().run, { pos: 0, total: 2 });
	// Already spoken: never queued again.
	useVoiceStore.getState().setLastSpoken({
		sessionId: S,
		text: "Meta.",
		truncated: false,
		messageId: "m3",
		source: "summary",
		at: 1,
	});
	useVoiceStore.getState().enqueue({ sessionId: S, messageId: "m3" });
	assert.equal(useVoiceStore.getState().queue.length, 2);
	// The message in flight and the one playing are not queued twice either.
	useVoiceStore
		.getState()
		.setSpeakRequest({ sessionId: S, messageId: "m4", at: 2 });
	useVoiceStore.getState().enqueue({ sessionId: S, messageId: "m4" });
	useVoiceStore.getState().setSpeakRequest(null);
	useVoiceStore.getState().notePlayback("started", S, 3);
	useVoiceStore.getState().enqueue({ sessionId: S, messageId: "m3" });
	assert.equal(useVoiceStore.getState().queue.length, 2);
	// NOTE: m3 was lastSpoken and started, so it is `playing`; dedupe holds.
	assert.equal(useVoiceStore.getState().playing?.messageId, "m3");
});

test("shiftQueue advances pos and clears the run when empty", () => {
	reset();
	const store = useVoiceStore.getState();
	store.enqueue({ sessionId: S, messageId: "m1" });
	store.enqueue({ sessionId: S, messageId: "m2" });
	store.enqueue({ sessionId: S, messageId: "m3" });
	const first = useVoiceStore.getState().shiftQueue();
	assert.equal(first.messageId, "m1");
	assert.deepEqual(useVoiceStore.getState().run, { pos: 1, total: 3 });
	const second = useVoiceStore.getState().shiftQueue();
	assert.equal(second.messageId, "m2");
	assert.deepEqual(useVoiceStore.getState().run, { pos: 2, total: 3 });
	useVoiceStore.getState().shiftQueue();
	assert.equal(useVoiceStore.getState().shiftQueue(), undefined);
	assert.equal(useVoiceStore.getState().run, null);
});

test("clearQueue marks every waiting message 'Not played' and ends the run; a typed clear after a Replay mid-queue keeps the rest counting", () => {
	reset();
	const store = useVoiceStore.getState();
	store.enqueue({ sessionId: S, messageId: "m1" });
	store.enqueue({ sessionId: S, messageId: "m2" });
	store.enqueue({ sessionId: S, messageId: "m3" });
	// Replay press on a queued message removes it from the queue and shrinks the run.
	store.removeQueued("m2");
	assert.deepEqual(
		useVoiceStore.getState().queue.map((q) => q.messageId),
		["m1", "m3"],
	);
	assert.deepEqual(useVoiceStore.getState().run, { pos: 0, total: 2 });
	// Typed reply: the rest is dropped and reads Not played.
	useVoiceStore.getState().clearQueue(500);
	assert.deepEqual(useVoiceStore.getState().queue, []);
	assert.equal(useVoiceStore.getState().run, null);
	assert.deepEqual(Object.keys(useVoiceStore.getState().skipped).sort(), [
		"m1",
		"m3",
	]);
	assert.equal(useVoiceStore.getState().skipped.m1.sessionId, S);
	// Queueing a dropped message again clears its skipped mark.
	store.enqueue({ sessionId: S, messageId: "m1" });
	assert.equal(useVoiceStore.getState().skipped.m1, undefined);
});

test("notePlayback('cancelled') marks the PLAYING message, not lastSpoken (barge-in target fix)", () => {
	reset();
	const store = useVoiceStore.getState();
	// m-old plays from 2 s ago.
	store.setLastSpoken({
		sessionId: S,
		text: "Old words.",
		truncated: false,
		messageId: "m-old",
		source: "summary",
		at: 1000,
	});
	useVoiceStore.getState().notePlayback("started", S, 2000);
	// The replacement's speak is already written when BYOK's cancel lands.
	store.setLastSpoken({
		sessionId: S,
		text: "New words.",
		truncated: false,
		messageId: "m-new",
		source: "summary",
		at: 4000,
	});
	useVoiceStore.getState().notePlayback("cancelled", S, 6000);
	assert.equal(useVoiceStore.getState().spoken["m-old"].interrupted, true);
	assert.equal(useVoiceStore.getState().spoken["m-new"].interrupted, false);
	assert.equal(useVoiceStore.getState().playing, null);
});

test("notePlayback('started') records who is playing from lastSpoken; an old playback's ended is ignored while the replacement is starting", () => {
	reset();
	const store = useVoiceStore.getState();
	store.setLastSpoken({
		sessionId: S,
		text: "First.",
		truncated: false,
		messageId: "m1",
		source: "summary",
		at: 1,
	});
	useVoiceStore.getState().notePlayback("started", S, 2);
	assert.deepEqual(useVoiceStore.getState().playing, {
		sessionId: S,
		messageId: "m1",
		kind: "queue",
	});
	// Replacement requested under m2: its request must not be closed by m1's end.
	store.setLastSpoken({
		sessionId: S,
		text: "Second.",
		truncated: false,
		messageId: "m2",
		source: "summary",
		replay: true,
		at: 3,
	});
	useVoiceStore
		.getState()
		.setSpeakRequest({ sessionId: S, messageId: "m2", at: 4 });
	// Past the phantom first-second window: the old playback really was cut.
	useVoiceStore.getState().notePlayback("cancelled", S, 12_000);
	// m1 is marked stopped, and m2's request stays open.
	assert.equal(useVoiceStore.getState().spoken.m1.interrupted, true);
	assert.equal(useVoiceStore.getState().speakRequest?.messageId, "m2");
});

test("slot move and rig loss clear the queue and mark waiting messages Not played", () => {
	reset();
	const store = useVoiceStore.getState();
	store.enqueue({ sessionId: S, messageId: "m1" });
	useVoiceStore.getState().shiftQueue();
	useVoiceStore.getState().enqueue({ sessionId: S, messageId: "m2" });
	useVoiceStore.getState().setActive({ session_id: "other", enabled_at: 2 });
	let state = useVoiceStore.getState();
	assert.deepEqual(state.queue, []);
	assert.equal(state.run, null);
	assert.equal(state.playing, null);
	assert.equal(state.skipped.m2.sessionId, S);

	reset();
	useVoiceStore.getState().enqueue({ sessionId: S, messageId: "m1" });
	useVoiceStore.getState().setRig({ rig: "ready", clients: 0 });
	state = useVoiceStore.getState();
	assert.deepEqual(state.queue, []);
	assert.equal(state.skipped.m1.sessionId, S);
});

test("markInterrupted marks exactly the one message", () => {
	reset();
	const store = useVoiceStore.getState();
	for (const id of ["m1", "m2"]) {
		store.setLastSpoken({
			sessionId: S,
			text: id,
			truncated: false,
			messageId: id,
			source: "summary",
			at: 1,
		});
	}
	useVoiceStore.getState().markInterrupted("m1");
	assert.equal(useVoiceStore.getState().spoken.m1.interrupted, true);
	assert.equal(useVoiceStore.getState().spoken.m2.interrupted, false);
});

/* THE ANSWERING WINDOW (voice-turns.ts) ---------------------------------- */

const ev = (payload) => ({ kind: "event", event: payload });
const arm = (id = "t1") => ({ kind: "armed", requestId: id });
const takeRow = (id = "t1") =>
	ev({
		type: "message_start",
		message: { id, role: "user", content: [{ type: "text", text: "Hi." }] },
	});
const typedRow = (injected, id = "typed-1") =>
	ev({
		type: "message_start",
		message: {
			id,
			role: "user",
			content: [{ type: "text", text: "Typed." }],
			...(injected === undefined
				? {}
				: { provider_payload: { harness_injected: injected } }),
		},
	});
const start = ev({ type: "agent_start" });
const end = ev({ type: "agent_end" });
const said = (id, text = "Answer.") =>
	ev({
		type: "message_end",
		message: { id, role: "assistant", content: [{ type: "text", text }] },
	});

function run(inputs, from = initialVoiceTurns()) {
	let state = from;
	const spoken = [];
	const clears = [];
	for (const input of inputs) {
		const step = stepVoiceTurns(state, input);
		state = step.state;
		spoken.push(...step.speak);
		if (step.clear) clears.push(step.clear);
	}
	return { state, spoken, clears };
}

test("answering window: a bound take opens it; turns in series are queued (each immediately), until the person types", () => {
	const first = run([arm(), takeRow(), start, said("m1"), end]);
	assert.deepEqual(first.spoken, [{ kind: "message", messageId: "m1" }]);
	assert.equal(first.state.run, true, "window stays open past agent_end");
	// A wake / peer reply turn right after: spoken too (this is the queue's job).
	const second = run([start, said("m2"), end], first.state);
	assert.deepEqual(second.spoken, [{ kind: "message", messageId: "m2" }]);
	// Then the person types a message: the window closes and says why.
	const typed = run([typedRow(), start, said("m3"), end], second.state);
	assert.deepEqual(typed.spoken, []);
	assert.deepEqual(typed.clears, ["typed"]);
	assert.equal(typed.state.run, false);
});

test("answering window: a harness-injected user row does not close it; a new take does ('take')", () => {
	const first = run([arm(), takeRow(), start, said("m1"), end]);
	const injected = run(
		[typedRow(true, "loop-1"), start, said("m2"), end],
		first.state,
	);
	assert.deepEqual(injected.clears, []);
	assert.deepEqual(injected.spoken, [{ kind: "message", messageId: "m2" }]);
	// New take: clears with reason "take", and the take's own row is not typed.
	const next = run([arm("t2")], injected.state);
	assert.deepEqual(next.clears, ["take"]);
	assert.equal(next.state.run, false);
});

test("mid-turn: a Spoken: paragraph on an intermediate message is queued when a later message proves it was not the last", () => {
	const spoken = (id, text) =>
		ev({
			type: "message_end",
			message: { id, role: "assistant", content: [{ type: "text", text }] },
		});
	const out = run([
		arm(),
		takeRow(),
		start,
		spoken("m1", "Checking.\n\nSpoken: First summary."),
		said("m2", "Then this happened.\n\nSpoken: Second summary."),
		end,
	]);
	// m1 was proven mid-turn by m2; m2 is the turn's last and speaks at the end.
	assert.deepEqual(out.spoken, [
		{ kind: "message", messageId: "m1" },
		{ kind: "message", messageId: "m2" },
	]);
});

test("mid-turn: an interrupted turn's last message is not read (candidate never emitted)", () => {
	const out = run([
		arm(),
		takeRow(),
		start,
		said("m1", "Partial.\n\nSpoken: Not yet."),
		ev({ type: "agent_end", aborted: true }),
	]);
	assert.deepEqual(out.spoken, []);
});

test("mid-turn: fallback intermediates (no Spoken: paragraph) stay silent", () => {
	const out = run([
		arm(),
		takeRow(),
		start,
		said("m1", "I'll check the file."),
		said("m2", "Done.\n\nSpoken: The file is clean."),
		end,
	]);
	assert.deepEqual(out.spoken, [{ kind: "message", messageId: "m2" }]);
});

test("window closes on a lost snapshot binding (unbound silently), so a later typed turn stays silent", () => {
	const first = run([arm(), takeRow(), start, said("m1")]);
	const dropped = run(
		[{ kind: "streaming", streaming: false, snapshot: true, generation: 2 }],
		first.state,
	);
	assert.equal(dropped.state.run, false);
	const later = run([start, said("m2"), end], dropped.state);
	assert.deepEqual(later.spoken, []);
});
