/**
 * Long-session pane cost: the regression pins for the per-new-message and
 * per-token fast paths.
 *
 * The operator's long session ("aida", 296k-row transcript; the pane holds a
 * growing window of rows) made the pane feel slow whenever new messages landed.
 * What was measured, and what each test here keeps true:
 *
 *  1. `buildRows` re-walked every record (span partition + election +
 *     prominence + row loop) whenever the window changed — a new tool row, a
 *     settled row, any in-place update that was not a streaming assistant
 *     token. It now rebuilds only from the span that is OPEN at the first
 *     changed record and reuses every row before it (and every unchanged row
 *     object after it). The pins: the incremental rows equal a fresh build,
 *     prefix row objects survive, and the streaming fast path carries the
 *     build facts so the first structural change after tokens still rebuilds
 *     only its span.
 *  2. `projectInlineAsks` scanned the whole window (`records.some(kind ===
 *     "ask_response")`) on every token. The projection now carries the fact
 *     across the streaming fast path and the layout memo passes it as a hint.
 *  3. `journalLookupIds` ran two filter passes + map + Set over the whole
 *     window on every token (from the hook's repair effect). It is one pass
 *     now, memoized per immutable state object, with the same list and order.
 *  4. A live tool start (`tool_execution_start`, which learns arguments into
 *     `argsByCall` BEFORE ordering) used to fail the tail-append fast path's
 *     `argsByCall` identity check — AND the pin `applyHistoryPage` stamped was
 *     the pre-merge map, so the first live append after any page that learned
 *     arguments also failed. Either way the whole journal was re-ranked
 *     (O(N log N)) for one appended row. The pins: no full rank for a live
 *     append (or a second one) after a history page, order preserved, and a
 *     genuine anchor change still falls through to the full ranker.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = process.cwd();
const bundle = await build({
	stdin: {
		contents: [
			'export { buildRows } from "./src/renderer/src/features/chat/canonical/transcript-rows";',
			'export { projectTranscriptRows } from "./src/renderer/src/features/chat/canonical/transcript-row-projection";',
			'export { projectInlineAsks } from "./src/renderer/src/features/chat/canonical/inline-asks";',
			'export { dbgJournalOrderFullRanks, journalLookupIds, journalOrderedRecords } from "./src/renderer/src/features/chat/canonical/journal-order";',
			'export { EMPTY_TRANSCRIPT, applyEvent, applyHistoryPage } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
		].join("\n"),
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": `${ROOT}/src/renderer/src/shared`,
		"@shared/i18n": `${ROOT}/src/i18n`,
	},
});
const M = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/* ------------------------------- fixtures ------------------------------- */

let seq = 0;
const TS = 1_000_000;
const user = (id, extra = {}) => ({
	kind: "user",
	id,
	ts: TS + ++seq,
	text: `ask ${id}`,
	images: [],
	...extra,
});
const answer = (id, text = "answer prose", extra = {}) => ({
	kind: "assistant",
	id,
	ts: TS + ++seq,
	text,
	streaming: false,
	complete: true,
	callsTools: false,
	stopReason: "endTurn",
	error: false,
	...extra,
});
const streaming = (id, text, extra = {}) => ({
	kind: "assistant",
	id,
	ts: TS + ++seq,
	text,
	streaming: true,
	complete: false,
	callsTools: false,
	stopReason: null,
	error: false,
	...extra,
});
const tool = (id, extra = {}) => ({
	kind: "tool",
	id: `tool:${id}`,
	ts: TS + ++seq,
	toolCallId: id,
	toolName: "bash",
	args: { command: "ls" },
	intent: null,
	phase: "done",
	argumentBytes: 0,
	output: "out",
	isError: false,
	durationS: null,
	startedAt: null,
	endedAt: null,
	images: [],
	added: 0,
	removed: 0,
	diff: null,
	diffTruncatedRows: 0,
	diffFull: null,
	details: null,
	stopped: false,
	notRunReason: null,
	notRunKind: null,
	neverSent: false,
	...extra,
});
const notice = (id, extra = {}) => ({
	kind: "notice",
	id,
	ts: TS + ++seq,
	text: "notice",
	level: "info",
	...extra,
});

const described = (rows) =>
	rows.map((row) => ({
		id: row.record.id,
		gap: row.gap,
		closesTurn: row.closesTurn,
		prominentProse: Boolean(row.prominentProse),
		forkPoint: Boolean(row.forkPoint),
	}));

/* ------------------------ incremental buildRows ------------------------- */

test("buildRows rebuilds only from the first changed span; equal to a fresh build, prefix rows reused", () => {
	const records = [
		user("u1"),
		answer("a1"),
		user("u2"),
		tool("c1"),
		answer("a2"),
	];
	const first = M.buildRows(records, [], undefined);
	const freshFirst = M.buildRows(records, [], undefined);
	assert.deepEqual(described(first), described(freshFirst));

	// Tail append: the new row joins (or opens a span after) the last span.
	const appended = [...records, notice("n1")];
	const afterAppend = M.buildRows(appended, first, undefined);
	assert.deepEqual(
		described(afterAppend),
		described(M.buildRows(appended, [], undefined)),
		"append result matches a fresh build",
	);
	assert.equal(
		afterAppend[0],
		first[0],
		"rows before the changed span are the SAME objects",
	);
	assert.equal(
		afterAppend[3],
		first[3],
		"earlier span's rows reused (unchanged suffix rows keep identity)",
	);
	assert.equal(
		afterAppend.at(-1).record,
		appended.at(-1),
		"the appended record is the tail row",
	);

	// Middle change (a rewritten earlier record): the spans after it are
	// re-walked, and rows whose record + facts did not move are still reused.
	const rewritten = appended.slice();
	rewritten[1] = answer("a1", "answer prose rewritten", { streaming: false });
	const afterRewrite = M.buildRows(rewritten, afterAppend, undefined);
	assert.deepEqual(
		described(afterRewrite),
		described(M.buildRows(rewritten, [], undefined)),
		"middle rewrite matches a fresh build",
	);
	assert.equal(afterRewrite[0], afterAppend[0], "row before the change reused");
	assert.equal(
		afterRewrite[3],
		afterAppend[3],
		"unchanged later row keeps its object identity",
	);

	// Removal at a span opening (the removed user row lets the previous span
	// run on over what used to be the next span) — the differential check that
	// found the first-cut bug.
	const removed = rewritten.slice();
	removed.splice(2, 1);
	const afterRemove = M.buildRows(removed, afterRewrite, undefined);
	assert.deepEqual(
		described(afterRemove),
		described(M.buildRows(removed, [], undefined)),
		"removal result matches a fresh build",
	);
});

test("projectTranscriptRows streaming fast path carries the build facts into the next structural change", () => {
	const base = [user("u1"), streaming("s1", "hello")];
	const p1 = M.projectTranscriptRows(base, null, undefined, undefined);
	const tick = [base[0], streaming("s1", "hello world")];
	tick[1] = { ...base[1], text: "hello world" };
	const p2 = M.projectTranscriptRows(tick, p1, undefined, undefined);
	assert.equal(p2.rows.length, p1.rows.length);
	assert.equal(
		p2.rows.at(-1).record.text,
		"hello world",
		"fast path patched the tail row",
	);

	const appended = [...tick, tool("c1")];
	const p3 = M.projectTranscriptRows(appended, p2, undefined, undefined);
	const fresh = M.projectTranscriptRows(appended, null, undefined, undefined);
	assert.deepEqual(
		described(p3.rows),
		described(fresh.rows),
		"post-token structural change matches a fresh projection",
	);
	assert.equal(
		p3.rows[0],
		p2.rows[0],
		"prefix row object survived both the token tick and the append",
	);
});

test("projection carries hasAskResponse across the streaming fast path and clears when the ask leaves", () => {
	const ask = {
		kind: "ask_response",
		id: "askr1",
		ts: TS,
		askId: "ask-1",
		status: "answered",
		questions: [{ id: "q", question: "Pick", options: [{ label: "A" }] }],
		answers: { q: "A" },
		answersByQuestion: {},
		secretLost: false,
	};
	const withAsk = [ask, streaming("s1", "hello")];
	const p1 = M.projectTranscriptRows(withAsk, null, undefined, undefined);
	assert.equal(p1.hasAskResponse, true);

	const tick = [ask, { ...withAsk[1], text: "hello again" }];
	const p2 = M.projectTranscriptRows(tick, p1, undefined, undefined);
	assert.equal(
		p2.hasAskResponse,
		true,
		"carried across the streaming fast path",
	);

	const gone = [tick[1]];
	const p3 = M.projectTranscriptRows(gone, p2, undefined, undefined);
	assert.equal(p3.hasAskResponse, false, "cleared once the ask row is gone");

	// The hint is an answer, not a new rule: hinted and unhinted layouts agree.
	for (const projection of [p2, p3]) {
		assert.deepEqual(
			M.projectInlineAsks(
				[],
				projection.shown,
				undefined,
				projection.hasAskResponse,
			),
			M.projectInlineAsks([], projection.shown),
			"projectInlineAsks hint matches the scan",
		);
	}
});

/* ----------------------------- journal order ---------------------------- */

const msgEntries = () => {
	const entries = [];
	let journalSeq = 0;
	const push = (id, ts, payload) =>
		entries.push({
			id,
			type: "message",
			ts,
			journal_seq: journalSeq++,
			payload,
		});
	push("u1", 10, {
		role: "user",
		content: [{ type: "text", text: "run the tests" }],
	});
	push("a1", 11, {
		role: "assistant",
		content: [{ type: "text", text: "running" }],
		tool_calls: [{ id: "call-1", function: { name: "bash", arguments: "{}" } }],
	});
	push("t1", 12, {
		role: "tool",
		tool_call_id: "call-1",
		tool_name: "bash",
		content: [{ type: "text", text: "ok" }],
		provider_payload: { tool_name: "bash", duration_s: 0.1, details: {} },
	});
	push("a2", 13, {
		role: "assistant",
		content: [{ type: "text", text: "all green" }],
		tool_calls: [],
	});
	return entries;
};

const pagedState = () =>
	M.applyHistoryPage(
		M.EMPTY_TRANSCRIPT,
		{
			entries: msgEntries(),
			has_more: false,
			cursor_missing: false,
			journal_generation: "gen-1",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);

test("a live tool append after a history page stays on the O(1) tail path (no full re-rank)", () => {
	let state = pagedState();
	const idsBefore = state.records.map((r) => r.id);
	M.dbgJournalOrderFullRanks.count = 0;
	state = M.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call-live-1",
			tool_name: "bash",
			args: { command: "ls" },
		},
		TS + 100,
	);
	assert.equal(
		M.dbgJournalOrderFullRanks.count,
		0,
		"first live append after a page (which learned arguments) must not re-rank the journal",
	);
	assert.deepEqual(
		state.records.slice(0, idsBefore.length).map((r) => r.id),
		idsBefore,
		"loaded rows keep their order",
	);
	assert.equal(state.records.at(-1).id, "tool:call-live-1");

	// A second live append (learns another argument entry) is still the tail path.
	state = M.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call-live-2",
			tool_name: "bash",
			args: { command: "pwd" },
		},
		TS + 101,
	);
	assert.equal(
		M.dbgJournalOrderFullRanks.count,
		0,
		"second append stays incremental",
	);
	assert.equal(state.records.at(-1).id, "tool:call-live-2");

	// A genuine anchor change must still be detected: an existing call whose
	// anchorId moved cannot stay on the fast path.
	const callArgs = state.argsByCall.get("call-1");
	const tampered = {
		...state,
		argsByCall: new Map(state.argsByCall).set("call-1", {
			...callArgs,
			anchorId: "some-other-row",
		}),
	};
	const tail = {
		...state.records.at(-1),
		id: "tool:probe",
		toolCallId: "probe",
	};
	const ranked = M.journalOrderedRecords(
		tampered,
		[...state.records, tail],
		true,
	);
	assert.equal(
		M.dbgJournalOrderFullRanks.count,
		1,
		"an anchor fact that moved declines the fast path and re-ranks",
	);
	assert.equal(ranked.length, state.records.length + 1);
});

/* ----------------------------- lookup ids ------------------------------- */

test("journalLookupIds memoizes per state object and keeps its list", () => {
	let state = pagedState();
	state = M.applyEvent(
		state,
		{
			type: "message_start",
			message: {
				role: "assistant",
				content: [],
				tool_calls: [],
				id: "live-1",
			},
		},
		TS + 200,
	);
	const first = M.journalLookupIds(state);
	assert.deepEqual(
		first,
		["live-1"],
		"the unplaced live row is the lookup demand",
	);
	assert.equal(
		M.journalLookupIds(state),
		first,
		"same state object returns the memoized list",
	);

	// A token update creates a new state object: recomputed, same contents.
	const ticked = M.applyEvent(
		state,
		{
			type: "message_update",
			delta: " tok",
			message: { role: "assistant", content: [], tool_calls: [], id: "live-1" },
		},
		TS + 201,
	);
	const next = M.journalLookupIds(ticked);
	assert.notEqual(next, first, "a new state object is its own memo entry");
	assert.deepEqual(next, first);
});
