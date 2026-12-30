import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE AMBIGUOUS ARRIVAL HOLD (operator report 2026-12-30, form 2: "text from
 * farther up the conversation is inserted for one frame, then goes back").
 *
 * WHAT HAPPENS ON THE BASE TREE. A live answer row (`message_start`) arriving
 * while a provisional echo has no journal coordinate is anchored behind the
 * echo by arrival order and PAINTED there. The daemon's journal can put it on
 * either side of the echo, and both happen in the wild:
 *
 *   ordering A - the previous turn's answer row was journaled BEFORE the new
 *     message (it starts streaming while the send is being admitted):
 *     base paints it BELOW the echo, then hoists it ABOVE when its coordinate
 *     (or the durable page carrying it) lands. Probe: frames/probe-base-second
 *     .json (168 echo -> 302 [u1, echo, a1] -> 493 [u1, a1, echo]).
 *   ordering B - the send was journaled at admission, before any answer row:
 *     base paints it below and it stays below (correct). The busy-echo
 *     insert-before guess breaks exactly this case (the 23 ms swap a probe of
 *     that candidate measured: 172 echo -> 1988 [u1, a1, echo] -> 2011
 *     [u1, echo, a1]); that candidate was reverted.
 *
 * THE FIX. `stampBehind` marks every live arrival it stamps behind a pending
 * echo (`arrivalBesideEcho`). `heldArrivalIds` (journal-order.ts) names those
 * rows while they have no own journal coordinate; `canonical-transcript.tsx`
 * filters them out of `visibleJournal` (before the row projection, slots,
 * extents and counts) until the journal proves the side - the row's own
 * coordinate lands or a page proves it - with an 800 ms bound so a row can be
 * delayed but never hidden. The rows stay in `records`, so ranking, lookups
 * and every reducer invariant are unchanged. The echo's own placement is NOT
 * proof (it ends `provisional` while the answer is still unplaced).
 *
 * This file pins the predicate on the real reducer for both orderings, busy
 * and idle echoes, the new-chat first send and the legacy lane, asserting the
 * VISIBLE sequence (records minus held) never paints the answer on one side of
 * the echo and then the other, and that the held row paints exactly once in
 * the position the journal proved.
 */

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { heldArrivalIds, heldArrivalDeadline, heldArrivalDue } from "./src/renderer/src/features/chat/canonical/journal-order";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@shared/i18n": "./src/i18n",
	},
	write: false,
});
const R = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const msg = (id, role = "assistant", text = "") => ({
	role,
	id,
	content: text ? [{ type: "text", text }] : [],
});
const page = (rows) => ({
	entries: rows.map(([id, role, text, ts]) => ({
		id,
		ts,
		type: "message",
		payload: { kind: "message", ...msg(id, role, text) },
	})),
	has_more: false,
	cursor_missing: false,
	journal_generation: "g1",
	journal_order_state: "ready",
});
const jor = (state, id, seq, role) =>
	R.applyEvent(state, {
		type: "journal_order_ready",
		journal_generation: "g1",
		rows: [{ id, journal_seq: seq, role }],
	});
const start = (state, id, role, text = "", now = 102_100) =>
	R.applyEvent(
		state,
		{ type: "message_start", message: msg(id, role, text) },
		now,
	);
// The EXACT production predicate: the view calls `heldArrivalIds(records, state)`
// with the transcript itself, so the lane rules live inside it (review round 1
// L3: a test-local predicate could mask a production hold on the peer lane).
const held = (state) => R.heldArrivalIds(state.records, state);
const ids = (state) => state.records.map((record) => record.id);
/** What the transcript view actually paints: records minus the held arrivals. */
const visible = (state) => {
	const hide = held(state);
	return state.records
		.filter((record) => !hide.has(record.id))
		.map((record) => record.id);
};

function seededPlace() {
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		page([["u1", "user", "first question", 1]]),
		{ authoritative: true },
	);
	state = jor(state, "u1", 1, "user");
	return state;
}

/**
 * Follow one live answer arriving while a new echo is still provisional,
 * handing the owner's coordinates in one of the two journal orders. Returns
 * every VISIBLE arrangement the view would have painted along the way.
 */
function replay({ order, busy = false }) {
	let state = seededPlace();
	state = R.appendPendingUser(
		state,
		"u2",
		"second question",
		[],
		102_000,
		undefined,
		busy,
	);
	const frames = [visible(state)];
	// The answer starts streaming while the echo has no coordinate yet.
	state = start(state, "a1", "assistant");
	frames.push(visible(state));
	assert.ok(held(state).has("a1"), "the unproven arrival is held out of paint");
	assert.ok(!held(state).has("u2"), "the echo itself is never held");
	state = R.applyEvent(
		state,
		{
			type: "message_update",
			message: msg("a1", "assistant", ""),
			delta: "answer to u1",
		},
		102_200,
	);
	frames.push(visible(state));
	assert.ok(held(state).has("a1"), "streaming deltas do not release the row");
	// The owner's journal states the echo's coordinate first, then the answer's.
	// Ordering A: answer seq 4, message seq 11. Ordering B: message seq 5,
	// answer seq 9.
	if (order === "A") {
		state = jor(state, "u2", 11, "user");
		frames.push(visible(state));
		assert.ok(
			held(state).has("a1"),
			"placing the echo is not proof - the answer's own side is still unknown",
		);
		state = jor(state, "a1", 4, "assistant");
	} else {
		state = jor(state, "u2", 5, "user");
		frames.push(visible(state));
		assert.ok(
			held(state).has("a1"),
			"placing the echo is not proof - the answer's own coordinate is still unknown",
		);
		state = jor(state, "a1", 9, "assistant");
	}
	frames.push(visible(state));
	assert.equal(
		held(state).size,
		0,
		"answer coordinate proven: nothing left held",
	);
	return { state, frames };
}

test("ordering A (answer journaled before the message): the answer appears once, above the echo", () => {
	const { state, frames } = replay({ order: "A" });
	// Before proof the view paints only the prompt: the answer is not shown on
	// the wrong side at any frame.
	assert.deepEqual(frames[0], ["u1", "u2"]);
	assert.deepEqual(frames[1], ["u1", "u2"]);
	assert.deepEqual(frames[2], ["u1", "u2"]);
	assert.deepEqual(frames[3], ["u1", "u2"]);
	// One appearance, in the position the journal proved.
	assert.deepEqual(frames[4], ["u1", "a1", "u2"]);
	assert.deepEqual(ids(state), ["u1", "a1", "u2"]);
	// No frame ever painted the answer below the echo and then above it.
	assert.ok(
		!frames.some((frame) => {
			const at = frame.indexOf("a1");
			return at !== -1 && at > frame.indexOf("u2");
		}),
		"the answer was never painted below the echo",
	);
});

test("ordering B (message journaled at admission): the answer appears once, below the echo", () => {
	const { state, frames } = replay({ order: "B" });
	assert.deepEqual(frames[0], ["u1", "u2"]);
	assert.deepEqual(frames[1], ["u1", "u2"]);
	assert.deepEqual(frames[2], ["u1", "u2"]);
	assert.deepEqual(frames[3], ["u1", "u2"]);
	assert.deepEqual(frames[4], ["u1", "u2", "a1"]);
	assert.deepEqual(ids(state), ["u1", "u2", "a1"]);
	assert.ok(
		!frames.some((frame) => {
			const at = frame.indexOf("a1");
			return at !== -1 && at < frame.indexOf("u2");
		}),
		"the answer was never painted above the echo",
	);
});

test("a busy (steered) echo follows the same hold - no insert-before guess is painted", () => {
	for (const order of ["A", "B"]) {
		const { frames } = replay({ order, busy: true });
		const final = order === "A" ? ["u1", "a1", "u2"] : ["u1", "u2", "a1"];
		for (const frame of frames.slice(0, -1))
			assert.deepEqual(
				frame,
				["u1", "u2"],
				`ordering ${order}: nothing unproven painted`,
			);
		assert.deepEqual(
			frames.at(-1),
			final,
			`ordering ${order}: proven position`,
		);
	}
});

test("the base tree paints the answer below the echo in ordering A - the defect this hold removes", () => {
	// The record list still shows the arrival guess and the later hoist (order
	// A): the hold is the view-level seam over these same records.
	let state = seededPlace();
	state = R.appendPendingUser(state, "u2", "second question", [], 102_000);
	state = start(state, "a1", "assistant");
	assert.deepEqual(
		ids(state),
		["u1", "u2", "a1"],
		"arrival guess: answer below the echo",
	);
	assert.equal(
		state.records.find((r) => r.id === "a1").arrivalBesideEcho,
		true,
	);
	state = jor(state, "u2", 11, "user");
	state = jor(state, "a1", 4, "assistant");
	assert.deepEqual(
		ids(state),
		["u1", "a1", "u2"],
		"hoisted once the coordinate lands",
	);
});

test("a new chat's first send: the reply is not painted until its side is proven, then once below the prompt", () => {
	// A new chat on a journal-capable daemon: its transcript starts from the
	// authoritative (empty) page, which is what turns the journal lane on.
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [],
			has_more: false,
			cursor_missing: false,
			journal_generation: "g1",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	assert.equal(state.journalMode, true);
	state = R.appendPendingUser(state, "u1", "hello", [], 102_000);
	state = start(state, "u1", "user", "hello");
	state = start(state, "a1", "assistant", "", 102_200);
	assert.deepEqual(
		visible(state),
		["u1"],
		"the reply waits for its coordinate",
	);
	assert.ok(held(state).has("a1"));
	state = jor(state, "u1", 1, "user");
	assert.deepEqual(
		visible(state),
		["u1"],
		"the prompt's coordinate alone is not proof",
	);
	state = jor(state, "a1", 2, "assistant");
	assert.deepEqual(visible(state), ["u1", "a1"]);
	assert.equal(held(state).size, 0);
});

test("a durable row for the echo is not proof of the answer's side - only the answer's own coordinate is", () => {
	let state = seededPlace();
	state = R.appendPendingUser(state, "u2", "second question", [], 102_000);
	state = start(state, "a1", "assistant");
	assert.ok(held(state).has("a1"));
	// A durable user row for the echo does not place the answer beside it: the
	// answer's own coordinate is the proof.
	state = R.applyEvent(state, {
		type: "history_delta",
		messages: [msg("u2", "user", "second question")],
	});
	assert.ok(
		held(state).has("a1"),
		"the echo's durable row does not place the answer that arrived beside it",
	);
	state = jor(state, "a1", 4, "assistant");
	assert.equal(held(state).size, 0);
});

test("the legacy (non-journal) and peer lanes are untouched: no local coordinate to wait for", () => {
	const marked = {
		kind: "assistant",
		id: "a1",
		ts: 1,
		text: "",
		streaming: true,
		stopReason: null,
		error: false,
		arrivalBesideEcho: true,
	};
	assert.equal(
		R.heldArrivalIds([marked], {
			journalMode: false,
			journalPeerSource: false,
			journalGeneration: undefined,
			journalCallOwners: undefined,
		}).size,
		0,
	);
	assert.equal(
		R.heldArrivalIds([], {
			journalMode: true,
			journalPeerSource: false,
			journalGeneration: "g1",
			journalCallOwners: undefined,
		}).size,
		0,
	);
	// A peer-source session is BOTH journalMode and journalPeerSource: the
	// production predicate itself must spare it (L3).
	let peer = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		page([["u1", "user", "first question", 1]]),
		{ authoritative: true, peerSource: true },
	);
	assert.equal(peer.journalMode, true, "peer lane runs in journal mode");
	assert.equal(peer.journalPeerSource, true, "and is marked peer-sourced");
	peer = R.appendPendingUser(peer, "u2", "second question", [], 102_000);
	peer = start(peer, "a1", "assistant");
	assert.equal(
		peer.records.find((r) => r.id === "a1").arrivalBesideEcho,
		true,
		"the row is marked beside the echo",
	);
	assert.equal(
		held(peer).size,
		0,
		"the production predicate spares the peer lane despite the mark",
	);
});

test("chained arrivals behind an echo (two rows of the previous turn): both orderings stay monotonic and end in journal order", () => {
	// Review round 1 B1: `stampBehind` marked only the FIRST row behind a
	// pending echo. The second row of the previous turn (a2) was unmarked, so
	// ordering A painted it below the echo then hoisted it, and ordering B - the
	// hold made ordering B paint a2 before a1 and then swap them.
	const monotonic = (frames) => {
		for (let i = 1; i < frames.length; i++) {
			const before = frames[i - 1].filter((id) => frames[i].includes(id));
			const after = frames[i].filter((id) => frames[i - 1].includes(id));
			if (before.join() !== after.join()) return false;
		}
		return true;
	};
	for (const order of ["A", "B"]) {
		let state = seededPlace();
		state = R.appendPendingUser(state, "u2", "second question", [], 102_000);
		const frames = [visible(state)];
		state = start(state, "a1", "assistant");
		state = start(state, "a2", "assistant");
		frames.push(visible(state));
		assert.ok(held(state).has("a1"), `${order}: first arrival held`);
		assert.ok(held(state).has("a2"), `${order}: chained arrival held`);
		if (order === "A") {
			state = jor(state, "u2", 11, "user");
			frames.push(visible(state));
			state = jor(state, "a1", 3, "assistant");
			frames.push(visible(state));
			state = jor(state, "a2", 4, "assistant");
			frames.push(visible(state));
		} else {
			state = jor(state, "u2", 5, "user");
			frames.push(visible(state));
			state = jor(state, "a1", 9, "assistant");
			frames.push(visible(state));
			state = jor(state, "a2", 10, "assistant");
			frames.push(visible(state));
		}
		const final =
			order === "A" ? ["u1", "a1", "a2", "u2"] : ["u1", "u2", "a1", "a2"];
		assert.deepEqual(frames.at(-1), final, `${order}: final == journal order`);
		assert.deepEqual(ids(state), final, `${order}: records == journal order`);
		assert.ok(
			monotonic(frames),
			`${order}: no frame reorders rows an earlier frame painted: ${JSON.stringify(frames)}`,
		);
		assert.ok(
			!frames.some(
				(frame) =>
					frame.includes("a1") &&
					frame.includes("a2") &&
					frame.indexOf("a2") < frame.indexOf("a1"),
			),
			`${order}: the siblings were never painted out of journal order`,
		);
		assert.equal(held(state).size, 0, `${order}: nothing left held`);
	}
});

test("an answer arriving after the echo was placed is still ambiguous: held, then painted once above (round 1 D1)", () => {
	let state = seededPlace();
	state = R.appendPendingUser(state, "u2", "second question", [], 102_000);
	state = jor(state, "u2", 11, "user");
	assert.notEqual(
		state.records.find((r) => r.id === "u2").provisional,
		true,
		"the echo is placed: its provisional hold is over",
	);
	const frames = [visible(state)];
	state = start(state, "a1", "assistant");
	frames.push(visible(state));
	assert.ok(
		held(state).has("a1"),
		"an answer stamped behind an already-placed echo is held",
	);
	state = jor(state, "a1", 4, "assistant");
	frames.push(visible(state));
	assert.deepEqual(frames, [
		["u1", "u2"],
		["u1", "u2"],
		["u1", "a1", "u2"],
	]);
	assert.equal(held(state).size, 0);
});

test("a bound live nested tool call is never held: it has no coordinate to release it (round 1 L4)", () => {
	const nested = {
		kind: "tool",
		id: "nested1",
		ts: 1,
		toolCallId: `call_outer:${"a".repeat(32)}`,
		name: "eval",
		args: {},
		status: "running",
		arrivalBesideEcho: true,
	};
	const plain = { ...nested, id: "tool1", toolCallId: "call_outer" };
	const shape = {
		journalMode: true,
		journalPeerSource: false,
		journalGeneration: "g1",
		journalCallOwners: new Map(),
	};
	const withNested = R.heldArrivalIds([nested], shape);
	assert.equal(withNested.size, 0, "the unbound nested call is not held");
	const withPlain = R.heldArrivalIds([plain], shape);
	assert.ok(
		withPlain.has("tool1"),
		"an ordinary marked tool row is still held",
	);
});

test("the hold deadline is fixed at an id's first sighting: streaming deltas cannot extend it (round 1 L2)", () => {
	const deadlines = new Map();
	const t0 = 1_000_000;
	assert.equal(R.heldArrivalDeadline(deadlines, "a1", t0, 800), t0 + 800);
	// A streamed delta rebuilds `records` and re-observes the same id later:
	// the view re-registers it, and the deadline must not move.
	assert.equal(R.heldArrivalDeadline(deadlines, "a1", t0 + 500, 800), t0 + 800);
	assert.equal(R.heldArrivalDeadline(deadlines, "a1", t0 + 799, 800), t0 + 800);
	assert.deepEqual(R.heldArrivalDue(deadlines, t0 + 799), []);
	assert.deepEqual(R.heldArrivalDue(deadlines, t0 + 800), ["a1"]);
	// A row first seen later gets its own deadline.
	assert.equal(
		R.heldArrivalDeadline(deadlines, "a2", t0 + 300, 800),
		t0 + 1100,
	);
	assert.deepEqual(R.heldArrivalDue(deadlines, t0 + 800), ["a1"]);
});
