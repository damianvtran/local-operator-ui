/**
 * The collapsed-turn model's arithmetic (the frozen design's §4-§5), asked of
 * the shipped module rather than of a rendering.
 *
 * WHY A UNIT TEST AND NOT A FRAME. The frames say the collapsed and expanded
 * states look right; they cannot say that a steer folds into the run it
 * interrupted, that a window-cut run never collapses, that `Took` is the wall
 * span and not the foot's summed tool seconds, or that an aborted call is not a
 * failure. Those are the decisions an edit breaks silently, so they are
 * asserted here over the rows the transcript actually builds, with the exact
 * shapes §5's matrix names.
 *
 * WHAT THIS CANNOT SAY. That the bar looks like the ledger's own row, that its
 * chevron is the app's disclosure, or that the failure control lands on the
 * failed row — the frames and `scripts/turn-collapse-behaviour.test.mjs` do
 * that. This file says the plan is right.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";
import { FakeJournal } from "./loader-journal-fixture.mjs";

const ROOT = process.cwd();

const bundle = await build({
	stdin: {
		contents: [
			'export { captureInternalEpisodeIdentity, retainInternalEpisodeKeys, expandedRunsOf, writeRunExpanded, forgetTurnCollapseOpen, __resetTurnCollapseOpen } from "./src/renderer/src/shared/store/turn-collapse-open";',
			'export * from "./src/renderer/src/features/chat/canonical/open-frame";',
			'export * from "./src/renderer/src/features/chat/canonical/turn-collapse-model";',
			'export { runsOf, closingAnswerIds, buildRows, ledgerName } from "./src/renderer/src/features/chat/canonical/transcript-rows";',
			'export { projectTranscriptRows, topRunOf } from "./src/renderer/src/features/chat/canonical/transcript-row-projection";',
			'export { rememberSentAsk } from "./src/renderer/src/features/chat/canonical/inline-asks";',
			'export { foldRuns } from "./src/renderer/src/features/chat/canonical/trace-fold-model";',
			'export { isQuietTurnCall, isQuietTurnClose } from "./src/renderer/src/features/chat/canonical/turn-segments";',
			'export { applyEvent, applyHistoryPage, applyHistorySpan, applyLiveSeed, appendPendingUser, transcriptForPaint, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { visibleRecords } from "./src/renderer/src/features/chat/canonical/cross-session-visibility";',
		].join("\n"),
		resolveDir: ROOT,
	},
	alias: {
		"@features": `${ROOT}/src/renderer/src/features`,
		"@shared": `${ROOT}/src/renderer/src/shared`,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});

const moduleUrl = `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`;
const {
	captureInternalEpisodeIdentity,
	retainInternalEpisodeKeys: retainInternalEpisodeKeysV2,
	expandedRunsOf,
	writeRunExpanded,
	forgetTurnCollapseOpen,
	__resetTurnCollapseOpen,
	ALIGN_WALK_MAX_PAGES,
	INVOCATION_LUMP_GAP_MS,
	INVOCATION_LUMP_MAX_SPAN_MS,
	WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	alignWalkDecision,
	alignWalkRunFromPlan,
	alignWalkRunKey,
	alignWalkRunKeyConfirmed,
	alignWalkStateFor,
	initialAlignWalkState,
	collapsePlan,
	collapsePlanOptionsKey,
	collapseRowsKey,
	olderRowsThanWindow,
	isFailedCall,
	paintedRows,
	runsOf,
	snapWindowToRunBoundary,
	staysVisibleWhileCollapsed,
	widenTarget,
	windowTopRun,
	windowTopRunIsHeadCut,
	runIsCondensed,
	closingAnswerIds,
	buildRows,
	projectTranscriptRows,
	rememberSentAsk,
	topRunOf,
	applyHistoryPage,
	applyHistorySpan,
	appendPendingUser,
	applyEvent,
	applyLiveSeed,
	transcriptForPaint,
	isQuietTurnClose,
	EMPTY_TRANSCRIPT,
	visibleRecords,
	quietGroupClauseFacts,
	quietGroupsOf,
	quietGroupOfSegment,
	openFrameFacts,
	openFrameAttestedStart,
	openFrameCoversHeld,
	foldRuns,
	ledgerName,
	isTraceFoldable,
	isPinnedNotifyCall,
	isQuietTurnCall,
	trimSegmentReplacedRow,
	trimSegmentRows,
} = await import(moduleUrl);

/* ------------------------------- fixtures ------------------------------- */

const TS = 1_000_000;

/**
 * A row the model reads: the record's own fields plus the gap tier `buildRows`
 * would have given it. Gaps follow the real rule (the row after a user row is
 * `turn`, adjacent trace-tier rows are `trace`, everything else `item`), because
 * the bar's margin is the FIRST HIDDEN row's gap and a fixture that invented one
 * would test a tier the app never emits.
 */
const row = (id, kind, extra = {}, gap = "item") => ({
	record: { kind, id, ts: TS, ...extra },
	gap,
	closesTurn: false,
});

const user = (id, extra = {}) =>
	row(id, "user", { text: "hi", ...extra }, "turn");
const tool = (id, extra = {}, gap = "turn") =>
	row(
		id,
		"tool",
		{
			toolName: "bash",
			isError: false,
			stopped: false,
			neverSent: false,
			notRunReason: null,
			endedAt: null,
			...extra,
		},
		gap,
	);
const answer = (id, extra = {}) =>
	row(id, "assistant", { text: "done", streaming: false, ...extra }, "item");

const planOf = (rows, live = false) => collapsePlan(rows, { live });

/**
 * Every bar's expansion key, as the reader's store would hold it. A segment key
 * is derived from the span's own anchor row (\`SegmentPlan.key\`), NOT from the
 * run's key, so a fixture that opens a bar names the bar's key rather than the run's.
 */
const segmentKeysOf = (rows) =>
	collapsePlan(rows, { live: false }).runs.flatMap((run) =>
		run.segments.map((segment) => segment.key),
	);

test("streaming the painted tail reuses the loaded partition without reading old tool payloads", () => {
	const records = Array.from({ length: 500 }, (_, i) => [
		user(`u${i}`).record,
		tool(`t${i}`).record,
		tool(`s${i}`).record,
		answer(`a${i}`).record,
	]).flat();
	let reads = 0;
	// Both a full row build and a fresh window partition inspect this tool.
	// Reference comparison is allowed; reading its fields on a token is not.
	Object.defineProperty(records[1], "kind", {
		get() {
			reads++;
			return "tool";
		},
	});
	const tail = { ...records.at(-1), text: "First", streaming: true };
	records[records.length - 1] = tail;
	const initial = projectTranscriptRows(records, null);
	const top = topRunOf(initial, 60);
	assert.ok(top && reads > 0);
	reads = 0;
	const tick = records.slice();
	const next = { ...tail, text: "First token", frame: { epoch: "e", seq: 2 } };
	tick[tick.length - 1] = next;
	const live = projectTranscriptRows(tick, initial);
	assert.equal(topRunOf(live, 60), top);
	assert.equal(reads, 0);
	assert.equal(live.rows[1], initial.rows[1]);
	assert.equal(live.rows.at(-1).record, next);
	assert.equal(initial.rows.at(-1).record, tail);
	assert.deepEqual(live.rows, buildRows(tick, []));
	// A wider read and an interrupted render returning to the old size must
	// each resolve the right edge, even though they share a partition.
	assert.deepEqual(topRunOf(live, 311), windowTopRun(live.rows, 311));
	assert.deepEqual(topRunOf(initial, 60), top);
});

test("typed Ask projection reuses the entire prefix on assistant deltas", () => {
	let reads = 0;
	const receipt = {
		kind: "ask_response",
		id: "ask-response-request",
		askId: "request",
		ts: 200,
		status: "answered",
		secretLost: false,
		get questions() {
			reads++;
			return [{ id: "q", question: "Which?", secret: false, options: [] }];
		},
		answers: { q: ["All of them"] },
	};
	const tail = answer("stream", { streaming: true }).record;
	const first = projectTranscriptRows([receipt, tail], null);
	assert.equal(first.rows[0].record.kind, "user");
	assert.ok(reads > 0);
	reads = 0;
	const next = { ...tail, text: "More" };
	const tick = projectTranscriptRows([receipt, next], first);
	assert.equal(tick.turnPartition, first.turnPartition);
	assert.equal(tick.shown[0], first.shown[0]);
	assert.equal(tick.shown[1], next);
	assert.equal(first.shown[1], tail, "the preceding view stays immutable");
	assert.equal(tick.records[0], receipt, "the journal is not projected");
	assert.equal(reads, 0);
});

test("a late Ask acceptance invalidates a streaming prefix without changing the journal", () => {
	const askId = "repeat";
	const request = tool("ask", {
		toolName: "ask",
		phase: "done",
		queuedAskId: askId,
	}).record;
	const receipt = {
		kind: "ask_response",
		id: "ask-response-repeat",
		askId,
		ts: TS + 2,
		status: "answered",
		secretLost: false,
		questions: [{ id: "q", question: "Which?", secret: false, options: [] }],
		answers: { q: ["hi"] },
	};
	const tail = answer("stream", { streaming: true }).record;
	const journal = [request, user("actual").record, receipt, tail];
	const cold = projectTranscriptRows(journal, null);
	assert.equal(cold.shown[2], receipt);
	const sent = { askId, sessionId: "here", viewEpoch: 0, createdAt: TS };
	const accepted = projectTranscriptRows(journal, cold, sent);
	assert.notEqual(accepted.turnPartition, cold.turnPartition);
	assert.equal(accepted.shown[2].kind, "user");
	assert.equal(accepted.shown[2].askReply.askId, askId);
	assert.equal(journal[2], receipt);
	const tick = projectTranscriptRows(
		[...journal.slice(0, -1), { ...tail, text: "More" }],
		accepted,
		sent,
	);
	assert.equal(tick.turnPartition, accepted.turnPartition);
	assert.equal(tick.shown[2], accepted.shown[2]);
	assert.equal(projectTranscriptRows(journal, tick).shown[2], receipt);
	const later = rememberSentAsk(sent, { ...sent, askId: "another" });
	assert.equal(
		projectTranscriptRows(journal, tick, later).shown[2].kind,
		"user",
	);
	for (const changed of [{ sessionId: "there" }, { viewEpoch: 1 }]) {
		const reset = rememberSentAsk(later, {
			...sent,
			askId: "next",
			...changed,
		});
		assert.equal(projectTranscriptRows(journal, tick, reset).shown[2], receipt);
	}
});

test("only a completed chat withdrawal in the current Ask lifecycle suppresses a reply", () => {
	const askId = "request";
	const withdraw = tool("withdraw", {
		toolName: "ask_withdraw",
		phase: "done",
		args: { ask_id: askId, reason: "answered_in_chat" },
	}).record;
	const receipt = {
		kind: "ask_response",
		id: "ask-response-request",
		askId,
		ts: TS + 1,
		status: "answered",
		questions: [{ id: "q", question: "Which?", secret: false, options: [] }],
		answers: { q: ["Friday"] },
	};
	const kind = (...rows) =>
		projectTranscriptRows([...rows, receipt], null).shown.at(-1).kind;
	assert.equal(kind(withdraw), "ask_response");
	for (const change of [
		{ phase: "running" },
		{ stopped: true },
		{ neverSent: true },
		{ notRunKind: "skipped" },
		{ isError: true },
	])
		assert.equal(kind({ ...withdraw, ...change }), "user");
	const next = tool("next", {
		toolName: "ask",
		phase: "done",
		queuedAskId: askId,
	}).record;
	assert.equal(kind(withdraw, next), "user");
});

test("late edits, hidden rows, paging and streaming boundaries take the full projection", () => {
	const head = user("u1").record;
	const done = answer("a1").record;
	const hidden = answer("hidden", { text: "", callsTools: true }).record;
	const prompt = user("u2").record;
	const prefix = [head, done, hidden, prompt];
	const tail = answer("live", { streaming: true }).record;
	const delta = { ...tail, text: "corrected" };
	const initial = projectTranscriptRows([...prefix, tail], null);
	topRunOf(initial, 2);
	for (const records of [
		[head, { ...done, callsTools: true }, hidden, prompt, delta],
		[head, done, { ...hidden, text: "late" }, prompt, delta],
		[user("older").record, ...prefix, delta],
		[...prefix, { ...delta, id: "replacement" }],
		[...prefix, { ...delta, streaming: false }],
		[...prefix, { ...delta, text: "" }],
		[...prefix, tool("new").record],
	]) {
		const current = projectTranscriptRows(records, initial);
		const full = buildRows(records, []);
		assert.notEqual(current.turnPartition, initial.turnPartition);
		assert.deepEqual(current.rows, full);
		assert.deepEqual(topRunOf(current, 2), windowTopRun(full, 2));
		// The first token after any of these changes must use the new history.
		const resumed = projectTranscriptRows([...prefix, delta], current);
		assert.deepEqual(resumed.rows, buildRows([...prefix, delta], []));
	}
});

/* ------------------------- the run partition (F2) ------------------------ */

test("a steer folds into the run it interrupted; a settled turn opens the next", () => {
	/*
	 * The partition is STRUCTURAL. Steering is not marked on the durable wire —
	 * the harness stores a steer as an ordinary user message and the live
	 * steering event is consumed by the stream, not the transcript — so the only
	 * facts available are the closure ones: a settled assistant as the last
	 * content row, or a `complete === true` marker.
	 */
	const steered = runsOf([
		user("u1"),
		tool("t1"),
		user("s1"),
		tool("t2", {}, "trace"),
		answer("a1"),
	]);
	assert.equal(steered.length, 1, "one turn, not two");
	assert.equal(
		steered[0].key,
		"a1",
		"the run is keyed by its closing answer (the head-independent identity)",
	);
	assert.equal(
		steered[0].closingAnswerId,
		"a1",
		"the answer after the steer closes the one turn",
	);

	const twoTurns = runsOf([
		user("u1"),
		tool("t1"),
		answer("a1"),
		user("u2"),
		tool("t2", {}, "trace"),
		answer("a2"),
	]);
	assert.deepEqual(
		twoTurns.map((run) => run.key),
		["a1", "a2"],
		"a settled answer makes the next user message a new turn, keyed on its answer",
	);
	assert.equal(twoTurns[0].boundary, "answer");
	assert.equal(twoTurns[0].closingAnswerId, "a1");
	assert.equal(twoTurns[1].boundary, "end");

	const marked = runsOf([
		user("u1"),
		tool("t1"),
		{
			record: {
				kind: "notice",
				id: "m1",
				ts: TS,
				text: "Interrupted",
				level: "info",
				complete: true,
			},
			gap: "item",
			closesTurn: false,
		},
		user("u2"),
		answer("a2"),
	]);
	assert.deepEqual(
		marked.map((run) => run.key),
		["m1", "a2"],
		"a completion marker ends the turn even with no answer painted",
	);
	assert.equal(marked[0].boundary, "marker");
});

test("a head-cut run's identity survives the head arriving later", () => {
	/*
	 * The key is what the reader's expansion and the bar's React key hang on,
	 * and a head-cut run's first row is NOT stable: the day a page brings the
	 * opening user row in, that row is no longer first. The closing answer (or,
	 * with none to key on, the run's last row) is the same row in both lists —
	 * rows only ever arrive ABOVE a run's head.
	 */
	const cut = runsOf([tool("t1"), tool("t2", {}, "trace"), answer("a1")]);
	assert.equal(cut.length, 1);
	assert.equal(cut[0].opensWithUserRow, false);
	assert.equal(cut[0].key, "a1", "the closing answer keys the cut run");
	const whole = runsOf([
		user("u1"),
		tool("t1"),
		tool("t2", {}, "trace"),
		answer("a1"),
	]);
	assert.equal(whole[0].key, cut[0].key, "the head landing does not move it");
	assert.equal(
		runsOf([tool("t3")])[0].key,
		"t3",
		"with no answer to key on, the run's last row is the stable half",
	);
	assert.equal(
		runsOf([user("u2"), tool("t3")])[0].key,
		"t3",
		"and it is the same row before and after the head lands",
	);
});

/* --------------------------- the case matrix (§5) ------------------------ */

test("a run with nothing in between does not collapse", () => {
	// §5 case 1: `[user][answer]` renders exactly as today, foot included.
	const plan = planOf([user("u1"), answer("a1")]);
	assert.equal(plan.runs[0].collapses, false);
	assert.deepEqual(plan.runs[0].hidden, []);
});

test("a completed run collapses over its in-between rows, bar at the first hidden row's gap", () => {
	// §5 case 2, and the gap rule from §4.5: the bar takes the FIRST hidden
	// row's tier — the tool after a user row carries the turn's own 32px.
	const plan = planOf([user("u1"), tool("t1"), answer("a1")]);
	const run = plan.runs[0];
	assert.equal(run.collapses, true);
	assert.deepEqual(
		run.hidden.map((hidden) => hidden.record.id),
		["t1"],
	);
	assert.equal(run.gap, "turn", "the bar takes the first hidden row's gap");
	assert.equal(run.facts.actions, 1);
	assert.equal(run.facts.title, "Ran 1 command");
});

test("the operator's own message to a child is pinned, never folded under the command count (M1)", () => {
	// The row arrives in the hub shape (the core stamps `hub_receipt` on it)
	// but with `actor: "operator"`: it is the human's instruction, so it takes
	// a user row's place in the plan - visible between the two spans it splits -
	// while an actor-less `to_child` steer keeps folding as the parent's relay.
	const operatorRow = (id) =>
		row(
			id,
			"custom",
			{
				customType: "hub_message",
				text: "Skip Fabrikam",
				level: "info",
				receipt: {
					body: "Skip Fabrikam",
					envelope: "",
					direction: "to_child",
					label: "",
					jobId: "",
					sender: {
						pid: "",
						conversationName: "",
						cwd: "",
						sessionId: "",
						modelLabel: "",
					},
					expectsReply: false,
					steer: true,
					actor: "operator",
					surface: "desktop",
				},
			},
			"trace",
		);
	const plan = planOf([
		user("u1"),
		tool("t1"),
		operatorRow("op1"),
		tool("t2"),
		answer("a1"),
	]);
	const run = plan.runs[0];
	assert.equal(run.collapses, true);
	assert.deepEqual(
		run.hidden.map((hidden) => hidden.record.id),
		["t1", "t2"],
		"both calls condense; the operator's row does not",
	);
	assert.equal(
		run.segments.length,
		2,
		"the operator's row splits the condensed span in two",
	);
	// The same row WITHOUT the actor is the parent's steer and folds as before.
	const parentSteer = (id) => {
		const r = operatorRow(id);
		r.record.receipt = { ...r.record.receipt, actor: "", surface: "" };
		return r;
	};
	const relayed = planOf([
		user("u1"),
		tool("t1"),
		parentSteer("ps1"),
		tool("t2"),
		answer("a1"),
	]).runs[0];
	assert.ok(
		relayed.hidden.some((hidden) => hidden.record.id === "ps1"),
		"a parent steer still folds",
	);
});

test("narration-only in-betweens collapse and state no duration: no call measured any work", () => {
	/*
	 * §5 case 3: a receipt span with zero calls states no action clause and no
	 * duration. Paintable assistant prose (`p1`) stays visible inline and splits
	 * the bar around it, leaving the wake receipt (`w1`) as its own zero-action
	 * collapsed span.
	 */
	const plan = planOf([
		user("u1"),
		answer("a1", { ts: TS + 4_000, settledAt: TS + 4_000 }),
		row("mark", "notice", {
			text: "Completed",
			level: "info",
			complete: true,
		}),
		row("w1", "wake", { text: "wake" }),
		row("p1", "assistant", { text: "Checking the ledger.", streaming: false }),
		answer("a2"),
	]);
	const run = plan.runs[0];
	assert.equal(run.collapses, true);
	assert.deepEqual(
		run.hidden.map((hidden) => hidden.record.id),
		["w1"],
		"the wake receipt collapses on its own while paintable assistant prose stays visible inline",
	);
	assert.equal(run.facts.actions, 0);
	assert.equal(run.facts.title, null, "no actions, no hover sentence");
	assert.equal(
		run.facts.durationS,
		null,
		"the duration is WORKED time (the foot's quantity): no call, nothing to state",
	);
});

test("a steer's rows count in the run's totals, and the steer itself stays on screen (V3)", () => {
	// §5 case 5, the one whose numbers move: the foot used to reset at the steer.
	// The steer's ROW is no longer inside the collapse (V3), so the run has a bar
	// on either side of the reader's own message.
	const plan = planOf([
		user("u1"),
		tool("t1"),
		user("s1"),
		tool("t2", {}, "trace"),
		answer("a1"),
	]);
	assert.equal(plan.runs.length, 1);
	const run = plan.runs[0];
	assert.equal(run.collapses, true);
	assert.deepEqual(
		run.hidden.map((hidden) => hidden.record.id),
		["t1", "t2"],
		"the steer message is between the two bars, not inside one",
	);
	assert.equal(
		run.segments.length,
		2,
		"one bar per hidden span: the steer splits the run's work",
	);
	assert.equal(
		run.facts.actions,
		2,
		"both calls count, the one before the steer included",
	);
});

test("an interrupted run keeps its marker and its answer in place", () => {
	// §5 cases 6-7. With an answer: the bar hides the work and the aborted
	// answer carries its own `Stopped before finishing` caption (the row's
	// business, not the bar's); the bar carries no interrupt word in v1.
	const withAnswer = planOf([
		user("u1"),
		tool("t1"),
		answer("a1", { stopReason: "aborted" }),
	]);
	assert.equal(withAnswer.runs[0].collapses, true);
	assert.equal(
		withAnswer.runs[0].stampTs,
		TS,
		"the closing answer still stamps",
	);

	const markerOnly = planOf([
		user("u1"),
		tool("t1"),
		{
			record: {
				kind: "notice",
				id: "m1",
				ts: TS,
				text: "Interrupted",
				level: "info",
				complete: true,
			},
			gap: "item",
			closesTurn: false,
		},
	]);
	const run = markerOnly.runs[0];
	assert.equal(run.collapses, true);
	assert.deepEqual(
		run.hidden.map((hidden) => hidden.record.id),
		["t1"],
		"the marker is pinned, the work hides",
	);
	assert.equal(run.stampTs, null, "no answer, no stamp — the foot's own rule");
});

/*
 * ------------------- on-load window alignment (operator report) ------------
 *
 * The operator's report (2026-09-28): opening a long conversation showed
 * in-between rows on completed turns, and the bars only appeared after
 * scrolling the run's head into view. The window's top edge is the cause: a
 * raw row count lands mid-run, and a cut run cannot collapse. These tests pin
 * the two halves of the fix — the snap that moves the edge onto a boundary it
 * can see, and the head-cut predicate the load path fetches against.
 */

const LONG = [
	user("u1"),
	tool("t1"),
	tool("t2"),
	answer("a1"),
	user("u2"),
	tool("t3"),
	tool("t4"),
	tool("t5"),
	answer("a2"),
	user("u3"),
	tool("t6"),
	answer("a3"),
];

test("the window edge snaps up to the run boundary it lands in", () => {
	// Size 5 lands the top at index 7, inside run 2 (which opens at 4): the
	// snap adds the three rows that close the run, so the list starts whole.
	assert.equal(snapWindowToRunBoundary(LONG, 5, 300), 8);
	const windowed = LONG.slice(LONG.length - 8);
	assert.deepEqual(
		runsOf(windowed).map((run) => run.opensWithUserRow),
		[true, true],
	);
});

test("a snap beyond the bound stands down, and the edge already on a boundary does not move", () => {
	assert.equal(snapWindowToRunBoundary(LONG, 5, 2), 5);
	// Size 3 lands the top exactly on `u2` — a boundary already.
	assert.equal(snapWindowToRunBoundary(LONG, 3, 300), 3);
	// A window wider than the transcript has no edge to move.
	assert.equal(snapWindowToRunBoundary(LONG, 60, 300), 60);
});

test("an edge inside a head-cut run cannot snap — that is the load path's case", () => {
	// The fetched list starts mid-run: no opening row exists to snap to.
	const cut = [
		tool("t0"),
		tool("t1"),
		answer("a1"),
		user("u2"),
		tool("t2"),
		answer("a2"),
	];
	assert.equal(snapWindowToRunBoundary(cut, 4, 300), 4);
	assert.equal(windowTopRunIsHeadCut(cut, 4), true);
	// Once the head is loaded the same window snaps and stops asking.
	const whole = [user("u1"), ...cut];
	assert.equal(windowTopRunIsHeadCut(whole, 4), false);
	assert.equal(snapWindowToRunBoundary(whole, 4, 300), 7);
});

test("the head-cut predicate is false when the edge lands in a whole run", () => {
	assert.equal(windowTopRunIsHeadCut(LONG, 5), false);
	assert.equal(windowTopRunIsHeadCut(LONG, 9), false);
	assert.equal(windowTopRunIsHeadCut(LONG, 60), false);
});

test("a dead run with no settled row collapses to the bar alone", () => {
	// §5 case 8 (the residual edge F2 names): nothing settled, no marker, so
	// there is no tail — and a following user message folds in as a steer.
	const plan = planOf([user("u1"), tool("t1")]);
	assert.equal(plan.runs[0].collapses, true);
	assert.deepEqual(
		plan.runs[0].hidden.map((hidden) => hidden.record.id),
		["t1"],
	);

	const withSteer = planOf([user("u1"), tool("t1"), user("s1")]);
	assert.deepEqual(
		withSteer.runs.map((run) => run.key),
		["s1"],
		"the following message is a steer, however unideal that is (R2)",
	);
});

test("a head-cut run with its closing answer loaded condenses from the loaded span, with no fabricated duration", () => {
	/*
	 * END-LOADED ELIGIBILITY (operator report, 2026-09-29; adopted from the dsh
	 * comparison). The fetched list starts mid-run — the operator's "the
	 * previous message is a few chunk loads up" — and the run used to render
	 * its raw rows until the reader pulled the head in. The bar may only ever
	 * describe rows on hand, and that is exactly what this plans: the loaded
	 * calls, and NO `Took` (the span would have to start at the first loaded
	 * row, a number the turn never had).
	 */
	const plan = planOf([
		tool("t1"),
		tool("t2", {}, "trace"),
		answer("a1", { ts: TS + 5_000 }),
	]);
	const run = plan.runs[0];
	assert.equal(
		run.collapses,
		true,
		"the closing answer is on hand, so it folds",
	);
	assert.deepEqual(
		run.hidden.map((hidden) => hidden.record.id),
		["t1", "t2"],
		"the loaded rows are what it hides",
	);
	assert.equal(
		run.facts.durationS,
		null,
		"never fabricated from the first loaded row",
	);
	assert.equal(run.facts.actions, 2, "counted over the loaded rows only");
	assert.equal(
		run.stampTs,
		TS + 5_000,
		"the closing answer still stamps the turn",
	);
});

test("a head-cut run with no closing answer condenses honestly as partial with no fabricated duration", () => {
	// Single-tier immediate condensing: even a head-cut run without a closing
	// answer condenses from its loaded span, with `partial: true` and `durationS: null`.
	const plan = planOf([
		tool("t1", { durationS: 4 }),
		tool("t2", { durationS: 5 }, "trace"),
	]);
	assert.equal(plan.runs[0].collapses, true);
	assert.equal(plan.runs[0].segments[0].collapsed, true);
	assert.equal(plan.runs[0].segments[0].facts.partial, true);
	assert.equal(plan.runs[0].segments[0].facts.durationS, null);
	assert.equal(plan.runs[0].hidden.length, 2);
});

test("the focus hold marks a run focusHeld while keeping its bar mounted", () => {
	const rows = [user("u1"), tool("t1"), answer("a1")];
	assert.equal(
		collapsePlan(rows, { live: false }).runs[0].collapses,
		true,
		"the baseline: the completed run folds",
	);
	const held = collapsePlan(rows, { live: false, focusHold: "t1" });
	assert.equal(
		held.runs[0].collapses,
		true,
		"the bar stays mounted (never vanishes into loose rows)",
	);
	assert.equal(
		held.runs[0].segments[0].focusHeld,
		true,
		"the span containing the focused row carries focusHeld so it stays auto-opened",
	);
	assert.deepEqual(
		held.runs[0].hidden.map((hidden) => hidden.record.id),
		["t1"],
		"the plan still states what the bar owns",
	);
	assert.equal(
		collapsePlan(rows, { live: false, focusHold: "u1" }).runs[0].segments[0]
			.focusHeld,
		undefined,
		"a focused row OUTSIDE the hidden span does not hold it",
	);
	const two = collapsePlan(
		[
			user("u1"),
			tool("t1"),
			answer("a1"),
			user("u2"),
			tool("t2", {}, "trace"),
			answer("a2"),
		],
		{ live: false, focusHold: "t2" },
	);
	assert.equal(
		two.runs[0].segments[0].focusHeld,
		undefined,
		"a bar over a run the reader is not in is unaffected",
	);
	assert.equal(
		two.runs[1].segments[0].focusHeld,
		true,
		"only the focused run carries focusHeld",
	);
	assert.equal(
		collapsePlan(rows, {
			live: false,
			focusHold: "t1",
			openRuns: new Set(segmentKeysOf(rows)),
		}).runs[0].segments[0].focusHeld,
		undefined,
		"an already-OPEN bar needs no focusHeld",
	);
});

test("the live run condenses immediately as active; finished runs above it stay settled", () => {
	// Single-tier immediate condensing: a finished older turn settles (`active: false`)
	// while the live newest turn condenses immediately (`collapsed: true, active: true`).
	const rows = [
		user("u1"),
		tool("t1"),
		answer("a1"),
		user("u2"),
		tool("t2", {}, "trace"),
	];
	const plan = planOf(rows, true);
	assert.equal(plan.runs[0].collapses, true, "the finished turn condenses");
	assert.equal(
		plan.runs[0].segments[0].active,
		false,
		"finished turn is settled",
	);
	assert.equal(
		plan.runs[1].collapses,
		true,
		"the live run condenses immediately from row #1",
	);
	assert.equal(plan.runs[1].segments[0].active, true, "live run is active");
	const idle = planOf(rows, false);
	assert.equal(idle.runs[1].collapses, true);
	assert.equal(idle.runs[1].segments[0].active, false, "idle run is settled");
});

/*
 * THE SETTLE LATCH (operator report, 2026-10-16): "when I send a steering
 * message, it alternates between condensing the messages before it and
 * expanding them".
 *
 * WHY A LATCH AND NOT ANOTHER STATELESS ARM. The pane's `live` flag dips at
 * tool-segment boundaries (`frontend.streaming`, sampled through a real steer
 * send: `scripts/stt-dictation-proof.mjs`, "the snapshot's `streaming` flag was
 * dipping at a tool-segment boundary"). Every flip used to re-decide the newest
 * run's in-flight spans: the dip read as "the turn is over" and condensed them
 * (`liveFrom = -1`), the re-entry handed them back - a fold/unfold pair per
 * flip, no reader action, the reported alternation. The 2026-10-01 settled-close
 * rule (`de9575328`) fixes the steady-live case; a dip bypasses it entirely.
 *
 * The distinction a dip needs is "will this turn resume?" - which the rows
 * cannot state (a first-cycle dip and a genuinely dead run are the SAME rows:
 * no close, no marker). So the pane LATCHES the run it has watched live
 * (`watchedRunId`: the newest run's opening row id), and a watched run's plan
 * stops reading `live` at all: its hide set is a function of the rows alone.
 * That makes it idempotent under any number of liveness transitions, which is
 * the property these tests pin.
 */
const latchRows = () => [
	user("u1"),
	tool("t1", { ts: TS + 1_000, durationS: 3 }),
	answer("a1", { ts: TS + 3_000, settledAt: TS + 3_000, stopReason: "stop" }),
	tool("t2", { ts: TS + 4_000, durationS: 4 }),
	user("s1", { ts: TS + 5_000, text: "steer" }),
	tool("t3", { ts: TS + 6_000, durationS: 5 }),
];

/** The rows behind CLOSED bars - the operator-visible unmount set. */
const hidesOf = (plan) =>
	plan.runs.flatMap((run) =>
		run.segments
			.filter((segment) => segment.collapsed)
			.flatMap((segment) => segment.rows.map((r) => r.record.id)),
	);

test("the settle latch: a liveness flip cannot move a watched run's hide set or active state (operator report, 2026-10-16)", () => {
	const rows = latchRows();
	const activeStatesOf = (plan) =>
		plan.runs.flatMap((run) =>
			run.segments.map((segment) => [segment.collapsed, segment.active]),
		);
	const live = planOf(rows, true);
	/*
	 * All three tool spans condense immediately (`t1`, `t2`, `t3`), with only
	 * the live tail span (`t3`) marked `active: true`.
	 */
	assert.deepEqual(hidesOf(live), ["t1", "t2", "t3"]);
	const dip = collapsePlan(rows, { live: false, watchedRunId: "u1" });
	assert.deepEqual(
		hidesOf(dip),
		hidesOf(live),
		"the dip (a liveness flip) does not move the watched run's hide set",
	);
	assert.deepEqual(
		activeStatesOf(dip),
		[
			[true, false],
			[true, false],
			[true, false],
		],
		"active shimmer dims honestly when live drops and all tools are done (R1-B1)",
	);
	// Repeated transitions reach the same plan: idempotent, not just stable once.
	assert.deepEqual(
		activeStatesOf(collapsePlan(rows, { live: true, watchedRunId: "u1" })),
		activeStatesOf(live),
		"the re-entry hands back the same active states",
	);
	assert.deepEqual(
		activeStatesOf(collapsePlan(rows, watchedOptions())),
		activeStatesOf(dip),
		"a second dip stays put",
	);
	// And the per-segment shapes, so a change to the bars' own arithmetic is seen.
	const run = live.runs.at(-1);
	assert.deepEqual(
		run?.segments.map((segment) => [segment.collapsed, segment.active]),
		[
			[true, false],
			[true, false],
			[true, true],
		],
		"t1 and pre-steer t2 settled; tail t3 is active",
	);
});

/** The same options object twice, because the idempotence claim is about a
 * second pass over the SAME inputs rather than a new shape. */
const watchedOptions = () => ({ live: false, watchedRunId: "u1" });

test("the latch names ONE run: an unwatched newest run settles and a watched idle run dims shimmer cleanly (R1-B1)", () => {
	const rows = [user("u2"), tool("t4")];
	const unwatched = collapsePlan(rows, { live: false, watchedRunId: "u1" });
	assert.equal(unwatched.runs[0].collapses, true);
	assert.equal(
		unwatched.runs[0].segments[0].active,
		false,
		"an unwatched idle run settles cleanly",
	);
	const watched = collapsePlan(rows, { live: false, watchedRunId: "u2" });
	assert.equal(watched.runs[0].collapses, true);
	assert.equal(
		watched.runs[0].segments[0].active,
		false,
		"a watched run with all tools done does not keep shimmer stuck when live drops",
	);
	const watchedLive = collapsePlan(rows, { live: true, watchedRunId: "u2" });
	assert.equal(
		watchedLive.runs[0].segments[0].active,
		true,
		"while live=true (activeTurn=true) it shimmers actively",
	);
	// The settle still dims it once the answer lands.
	const settled = collapsePlan(
		[
			...rows,
			answer("a2", {
				ts: TS + 7_000,
				settledAt: TS + 7_000,
				stopReason: "stop",
			}),
		],
		{ live: false, watchedRunId: "u2" },
	);
	assert.equal(settled.runs[0].collapses, true);
	assert.equal(
		settled.runs[0].segments[0].active,
		false,
		"the run's own answer settles it",
	);
});

test("a liveness dip cannot settle a run whose own rows say a tool is still running", () => {
	const rows = [
		user("u1"),
		tool("t1", { ts: TS + 1_000, durationS: 3 }),
		answer("a1", { ts: TS + 3_000, settledAt: TS + 3_000, stopReason: "stop" }),
		tool("t2", { ts: TS + 4_000, phase: "running" }),
		row("a2", "assistant", {
			ts: TS + 5_000,
			text: "writing",
			streaming: true,
		}),
	];
	const live = planOf(rows, true);
	const dip = planOf(rows, false);
	assert.deepEqual(
		hidesOf(live),
		["t1", "t2"],
		"t1 and t2 condense while streaming prose a2 stays visible",
	);
	assert.equal(
		live.runs[0].segments[0].active,
		false,
		"settled t1 stays settled",
	);
	assert.equal(
		live.runs[0].segments[1].active,
		true,
		"running t2 stays active",
	);
	assert.deepEqual(
		hidesOf(dip),
		hidesOf(live),
		"a dip moves no row: the run's own rows still say it is in flight",
	);
	assert.equal(
		dip.runs[0].segments[1].active,
		true,
		"running t2 stays active through a liveness dip",
	);
	// Once both t2 and a2 settle, t2 settles cleanly.
	const settled = rows.map((entry) =>
		entry.record.id === "t2"
			? tool("t2", { ts: TS + 4_000, phase: "done" })
			: entry.record.id === "a2"
				? row("a2", "assistant", { ts: TS + 5_000, text: "writing" })
				: entry,
	);
	assert.equal(
		planOf(settled, false).runs[0].segments[1].active,
		false,
		"once the rows settle, active flips false",
	);
});

test("a warm idle snapshot retires the orphaned thinking bar, not a long-running call", () => {
	const startedAt = TS + 1_000;
	const muchLater = startedAt + 3_932_000;
	const frame = (seq) => ({ epoch: "thinking-fixture", seq });
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "agent_start", generation: 7 },
		TS,
		{ frame: frame(1) },
	);
	state = applyEvent(
		state,
		{
			type: "message_start",
			message: { role: "user", id: "request", content: "Check the reviews." },
		},
		TS,
		{ frame: frame(2) },
	);
	const start = {
		type: "tool_execution_start",
		tool_call_id: "wait-for-reviews",
		tool_name: "wait",
		args: { intent: "Collecting pending review and repair results" },
		started_at_epoch: startedAt / 1_000,
	};
	state = applyEvent(state, start, startedAt, { frame: frame(3) });
	const active = (transcript, live) =>
		collapsePlan(buildRows(transcript.records, []), {
			live,
			watchedRunId: "request",
		})
			.runs.flatMap((run) => run.segments)
			.some((segment) => segment.active);
	const frontend = {
		epoch: "long-wait-owner",
		sequence: 1,
		streaming: true,
		generation: 7,
		active_duration_s: 500,
		live_events: [start],
		activity_started_at: TS / 1_000,
	};
	const idleFrontend = {
		...frontend,
		sequence: 2,
		streaming: false,
		live_events: [],
		activity_started_at: null,
	};
	const stillWorking = applyLiveSeed(state, frontend, muchLater, frame(4));
	assert.equal(stillWorking.records.at(-1).startedAt, startedAt);
	assert.equal(
		active(stillWorking, true),
		true,
		"a genuine long wait is still active",
	);
	assert.equal(
		active(stillWorking, false),
		true,
		"a renderer liveness dip alone proves nothing",
	);

	// Miss both the tool end and agent end. This is the owner snapshot the
	// renderer sees when it reconnects, without a usable history tail yet.
	const idle = applyLiveSeed(stillWorking, idleFrontend, muchLater, frame(5));
	assert.equal(
		active(transcriptForPaint(idle), false),
		false,
		"even without a logical witness, the reattached view cannot vouch for the clock",
	);
	assert.equal(
		idle.records.at(-1).phase,
		"running",
		"the no-witness fold is not logically settled",
	);
	const confirmed = applyLiveSeed(
		idle,
		{ ...idleFrontend, sequence: 3, active_duration_s: 782.797 },
		muchLater,
		frame(6),
	);
	assert.equal(active(confirmed, false), false);
	assert.equal(confirmed.records.at(-1).phase, "done");
	assert.equal(
		confirmed.records.at(-1).toolCallId,
		"wait-for-reviews",
		"the tool remains in the ledger",
	);
});

test("a no_reply with an unknown outcome cannot prove a quiet close", () => {
	const row = {
		type: "message_start",
		message: { role: "user", id: "request", content: "Check the reviews." },
	};
	const start = {
		type: "tool_execution_start",
		tool_call_id: "quiet",
		tool_name: "no_reply",
	};
	let state = applyEvent(EMPTY_TRANSCRIPT, row, TS);
	state = applyEvent(state, start, TS + 1);
	const closed = applyEvent(state, { type: "agent_end" }, TS + 2);
	const receipt = closed.records.at(-1);
	assert.equal(receipt.phase, "done");
	assert.ok(receipt.unconfirmedStart !== undefined);
	assert.equal(isQuietTurnClose(receipt), false);
	assert.ok(
		runsOf(buildRows(closed.records, [])).every((run) => !run.quietCloseId),
	);
	const resolved = applyEvent(
		closed,
		{ ...start, type: "tool_execution_end", result: { content: [] } },
		TS + 3,
	);
	assert.equal(
		isQuietTurnClose(resolved.records.at(-1)),
		true,
		"an actual result can establish a quiet close",
	);
});

/*
 * A LEAD-IN IS NOT THE TURN'S HANDOVER (operator report, 2026-10-21: steering
 * "alternates between condensing the messages before it and expanding them").
 *
 * `settledTail` closed a run on any settled assistant row. But an assistant row
 * that CARRIES TOOL CALLS is narration - "Reading the ledger first." followed by
 * the call it announces - and its calls are still owed, so a user row arriving
 * between the narration and the call's tool row is a STEER into this turn. Read
 * as a close it flushed the run, made the steer a new turn, withdrew `live` from
 * everything before it and condensed it: one bar where the reader had just been
 * reading rows, replaced a pass later by the rows again when the tool row landed
 * and the tail was no longer an "answer". The transcript already states this
 * rule once, for the answer rail (`turn-segments.ts::isFinalResponse`); the run
 * closure now reads the same fact instead of contradicting it.
 */
test("a lead-in's user row steers into the turn instead of opening the next one", () => {
	const leadIn = {
		streaming: false,
		callsTools: true,
		stopReason: "toolUse",
	};
	const rows = [
		user("u1"),
		tool("t1"),
		answer("a1", leadIn),
		user("s1", { text: "also check the ledger" }),
		tool("t2", {}, "trace"),
		answer("a2", { text: "done" }),
	];
	const runs = runsOf(rows);
	assert.equal(runs.length, 1, "the steer did not split the turn in two");
	assert.equal(
		runs[0].closingAnswerId,
		"a2",
		"the turn closes on its answer, not on its narration",
	);
	// The control: the same rows with a real handover DO open the next turn.
	const handedOver = rows.map((entry) =>
		entry.record.id === "a1"
			? answer("a1", { streaming: false, callsTools: false })
			: entry,
	);
	assert.equal(
		runsOf(handedOver).length,
		2,
		"a settled answer with no calls still ends the turn",
	);
	/*
	 * THE RESIDUE, PINNED (agent review round 1, F2): the rows genuinely cannot
	 * tell a steer from a user message after a turn whose declared calls never
	 * landed. A terminal marker can, and still closes the run - so the merge costs
	 * a mis-grouped bar only when the turn died invisibly, never when it said so.
	 */
	const withMarker = rows.flatMap((entry, index) =>
		index === 2
			? [
					entry,
					row("m1", "custom", {
						text: "the turn died",
						level: "error",
						customType: "session_incident",
					}),
				]
			: [entry],
	);
	assert.equal(
		runsOf(withMarker).length,
		2,
		"a terminal marker after the lead-in closes it: the next user row opens a turn",
	);
});

/*
 * THE RELEASE THE FIX RELIES ON, DRIVEN THROUGH THE REDUCER (ux round 1, U2;
 * review round 2, M2). `runStatesItsOwnLiveness` keeps a run open while its rows
 * claim to be live; `agent_end` is what makes them stop, and this pins that the
 * turn then condenses - for a clean end and for an abort, which is the one
 * settle that happens without a `message_end` (the reducer's own sweep).
 */
const liveTurn = () => {
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", "Which invoices?") },
		TS,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "t1",
			tool_name: "bash",
			args: { command: "pnpm test" },
		},
		TS + 500,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "t1",
			tool_name: "bash",
			result: { content: [{ type: "text", text: "ok\n" }] },
			is_error: false,
			duration_s: 2,
		},
		TS + 1_500,
	);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "") },
		TS + 2_000,
	);
	return state;
};

for (const aborted of [false, true]) {
	test(`agent_end (${aborted ? "aborted" : "clean"}) settles the rows and condenses the turn`, () => {
		const state = applyEvent(
			liveTurn(),
			{ type: "agent_end", aborted },
			TS + 3_000,
		);
		const rows = buildRows(state.records, []);
		const answer = state.records.find((record) => record.id === "a1");
		assert.equal(
			answer?.kind === "assistant" && answer.streaming,
			false,
			"the turn end settled the streaming row",
		);
		const plan = collapsePlan(rows, { live: false });
		assert.equal(plan.runs.length, 1, "one turn, not a split");
		assert.equal(
			plan.runs[0].collapses,
			true,
			"and it condenses: nothing is left claiming to be live",
		);
	});
}

/*
 * THE WINDOW SNAP MOVES THE SLICE ON THE DIP FRAME (agent review round 1,
 * R1-1). `openingIndex` is slice-relative: for a run whose head the window
 * cuts it names the run's first VISIBLE row, and the snap grows the window to
 * the run's true head exactly when the pane reads not-live (the completed-run
 * allowance in `snapWindowToRunBoundary` opens from 300 to 720) - so an
 * equality test at the opening index reads a DIFFERENT row on the one frame
 * the latch exists for, folds the tail (the reviewer measured: 60 rows painted
 * -> 3, the 59 post-steer work rows behind bars), and the re-entry unfolds it:
 * the reported alternation survives for tall newest runs. Containment over the
 * run's own rows is the invariant both moves preserve.
 */
const BAND_WINDOW = 60;
/* The component's own `WINDOW_ALIGN_MAX_EXTRA` (canonical-transcript.tsx); the
 * completed-run allowance is the model's exported 720. Named for the band,
 * because `SNAP_MAX_EXTRA` already belongs to the align tests below. */
const BAND_MAX_EXTRA = 300;

/** The reviewer's failing shape: one 644-row newest run, head-cut at a 60-row window. */
const tallRunRows = () => {
	const rows = [user("u1")];
	for (let i = 1; i <= 12; i += 1)
		rows.push(tool(`t${i}`, { ts: TS + i * 1_000 }));
	rows.push(
		answer("a1", {
			ts: TS + 20_000,
			settledAt: TS + 20_000,
			stopReason: "stop",
		}),
	);
	for (let i = 13; i <= 582; i += 1)
		rows.push(tool(`t${i}`, { ts: TS + 30_000 + i * 1_000 }));
	rows.push(user("s1", { ts: TS + 900_000, text: "also check the ledger" }));
	for (let i = 0; i < 59; i += 1)
		rows.push(tool(`w${i}`, { ts: TS + 950_000 + i * 1_000 }));
	return rows;
};

/** One component frame: the snap at `live`, the slice it hands the plan, and the plan. */
const snapFrame = (rows, live, watchedRunId) => {
	const align = snapWindowToRunBoundary(
		rows,
		BAND_WINDOW,
		BAND_MAX_EXTRA,
		WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
		live,
		windowTopRun(rows, BAND_WINDOW),
	);
	const visible = rows.slice(rows.length - align);
	return {
		align,
		visible,
		plan: collapsePlan(visible, { live, watchedRunId }),
	};
};

/** The rows a frame PAINTS - visible minus everything behind a closed bar. */
const paintedOf = (frame) => {
	const hidden = new Set(hidesOf(frame.plan));
	return new Set(
		frame.visible
			.filter((row) => !hidden.has(row.record.id))
			.map((row) => row.record.id),
	);
};

test("a head-cut window whose snap grows on the dip frame cannot fold a watched run (R1-1)", () => {
	const rows = tallRunRows();
	assert.equal(
		rows.length,
		644,
		"the reviewer's shape: one 644-row newest run",
	);
	const live = snapFrame(rows, true, null);
	/*
	 * WHILE LIVE THE SNAP STAYS AT THE ORDINARY BOUND: the run extends past it,
	 * the window cuts its head, and the id the write side latches is the run's
	 * first VISIBLE row - `s1`, not the true opening `u1`.
	 */
	assert.equal(live.align, BAND_WINDOW, "the live frame keeps the raw window");
	const newest = live.plan.runs.at(-1);
	assert.equal(
		live.visible[newest.run.openingIndex]?.record.id,
		"s1",
		"a head-cut run's opening AS THE SLICE SEES IT is its first visible row",
	);
	/*
	 * THE DIP: the snap's completed-run allowance opens and the slice grows to the
	 * run's true head - and the latch's id must still be found, because it is one
	 * of the run's own rows. The hides are then the pre-close span alone, and no
	 * row the live frame painted may be lost (the reviewer's own metric; under the
	 * opening-index equality this frame hid 641 rows and lost the 59 `w*` rows).
	 */
	const latchId = "s1";
	const dip = snapFrame(rows, false, latchId);
	assert.equal(dip.align, 644, "the dip frame's snap reaches the true opening");
	assert.equal(
		dip.plan.runs.at(-1)?.segments.at(-1)?.collapsed,
		true,
		"the watched post-steer tail bar stays condensed through the dip",
	);
	assert.equal(
		dip.plan.runs.at(-1)?.segments.at(-1)?.active,
		false,
		"active shimmer dims honestly when live drops and all tools are done",
	);
	const paintedLive = paintedOf(live);
	const paintedDip = paintedOf(dip);
	const lost = [...paintedLive].filter((id) => !paintedDip.has(id));
	assert.deepEqual(
		lost,
		[],
		"no row the live frame painted is lost to the dip",
	);
	assert.ok(
		paintedDip.has("s1"),
		"the steer row stays on screen through the dip",
	);
	// The re-entry: back to the raw window; the same latch, nothing handed back.
	const again = snapFrame(rows, true, latchId);
	const paintedAgain = paintedOf(again);
	assert.deepEqual(
		[...paintedAgain].filter((id) => !paintedDip.has(id)),
		[],
		"the re-entry paints what the dip painted; the fold/unfold pair is gone",
	);
});

/*
 * THE BAR'S `+` READS THE ANCHORED LIVENESS TOO (agent review round 1, R1-2):
 * `partial` spent raw `live`, so a watched run whose fact was corrected by rows
 * that arrived after the page (the B2 shape) dropped the `+` for a frame at
 * every dip while the hide set held still - a transient leaking into a visual.
 */
test("the latch's partial `+` does not flicker with `live` (R1-2)", () => {
	const page = { ids: new Set(["tool:t1", "tool:t2", "a0"]), newestKey: "a0" };
	const rows = [
		tool("tool:t1", { ts: TS, durationS: 20 }),
		tool("tool:t2", { ts: TS + 1, durationS: 20 }),
		answer("a0", { ts: TS + 2 }),
		tool("tool:w1", { ts: TS + 3, durationS: 1 }),
		tool("tool:w2", { ts: TS + 4, durationS: 1 }),
		tool("tool:w3", { ts: TS + 5, durationS: 1 }),
		answer("a1", { ts: TS + 6 }),
	];
	const options = (live) => ({
		live,
		watchedRunId: "tool:t1",
		runFacts: new Map([
			[
				"a0",
				{
					actions: 30,
					workedSeconds: 60,
					failed: 0,
					complete: true,
					closingAnswerId: "a1",
				},
			],
		]),
		factPage: page,
	});
	let hides = null;
	for (const live of [true, false, true, false]) {
		const run = collapsePlan(rows, options(live)).runs[0];
		assert.equal(
			run.segments[0].facts.partial,
			true,
			`the watched run's corrected fact keeps its floor reading on live=${live}`,
		);
		const next = hidesOf(collapsePlan(rows, options(live)));
		if (hides !== null) {
			assert.deepEqual(next, hides, `the hide set holds still on live=${live}`);
		} else {
			hides = next;
		}
	}
});

test("in-turn receipts hide with the work; the pinned kinds keep their place", () => {
	// §5 case 15, NARROWED for the operator's feedback (2026-09-29, issue #5):
	// peer and wake receipts collapse with the work, and the rows that remain
	// pinned are the ones a collapsed turn cannot be read without.
	const plan = planOf([
		user("u1"),
		{
			record: {
				kind: "peer",
				id: "r1",
				ts: TS,
				body: "from a peer",
				/* The full sender shape the reducer guarantees (see `peerFields`):
				 * the quiet group's sender summary reads it, and `{}` used to throw. */
				sender: {
					pid: "",
					conversationName: "",
					cwd: "",
					sessionId: "",
					modelLabel: "",
				},
			},
			gap: "turn",
			closesTurn: false,
		},
		{
			record: { kind: "wake", id: "r2", ts: TS + 1, text: "a wake delivery" },
			gap: "item",
			closesTurn: false,
		},
		tool("t1", {}, "trace"),
		answer("a1"),
	]);
	assert.deepEqual(
		plan.runs[0].hidden.map((hidden) => hidden.record.id),
		["r1", "r2", "t1"],
		"the receipts hide with the work",
	);
	const withMemory = planOf([
		user("u1"),
		{
			record: { kind: "compaction", id: "c9", ts: TS + 2, text: "compacted" },
			gap: "turn",
			closesTurn: false,
		},
		tool("t1", {}, "trace"),
		answer("a1"),
	]);
	assert.deepEqual(
		withMemory.runs[0].hidden.map((hidden) => hidden.record.id),
		["c9", "t1"],
		"mid-turn compaction rolls up inside the tool group instead of splitting it",
	);
});

test("a receipt after the answer is not part of the collapsed span", () => {
	// The collapse summarises the PREFIX of the turn; what arrived after the
	// hand-over (a job result, an incident) stays where it landed.
	const receipt = {
		record: {
			kind: "custom",
			id: "c1",
			ts: TS + 1_000,
			customType: "job_result",
			level: "info",
			category: null,
			provider: null,
			headline: "Job done.",
			detail: null,
			text: "Job done.",
		},
		gap: "item",
		closesTurn: false,
	};
	const after = planOf([user("u1"), tool("t1"), answer("a1"), receipt]);
	assert.deepEqual(
		after.runs[0].hidden.map((hidden) => hidden.record.id),
		["t1"],
		"the receipt after the answer is not hidden",
	);
	const before = planOf([
		user("u1"),
		{ ...receipt, gap: "turn" },
		tool("t1", {}, "trace"),
		answer("a1"),
	]);
	assert.deepEqual(
		before.runs[0].hidden.map((hidden) => hidden.record.id),
		["c1", "t1"],
		"inside the span the same receipt is the noise the collapse exists for",
	);
});

/* -------------------------------- pins ---------------------------------- */

test("the pin list is one predicate, and every kind is decided by it", () => {
	assert.equal(
		staysVisibleWhileCollapsed({ kind: "compaction", id: "x", ts: TS }),
		false,
		"mid-turn compaction rolls into tool groups rather than splitting them",
	);
	/*
	 * ISSUE #5 (operator feedback, 2026-09-29): the receipts collapse with the
	 * work. The v1 pins argued "a message the reader never saw"; real turns
	 * showed they are in-turn evidence and the visual weight the collapse
	 * exists for.
	 */
	for (const kind of ["peer", "wake"]) {
		assert.equal(
			staysVisibleWhileCollapsed({ kind, id: "x", ts: TS }),
			false,
			`${kind} receipts collapse with the work`,
		);
	}
	assert.equal(
		staysVisibleWhileCollapsed({
			kind: "notice",
			id: "x",
			ts: TS,
			text: "Interrupted",
			level: "info",
			complete: true,
		}),
		true,
		"a completion marker",
	);
	assert.equal(
		staysVisibleWhileCollapsed({
			kind: "notice",
			id: "x",
			ts: TS,
			text: "note",
			level: "info",
		}),
		false,
		"an info notice is the noise",
	);
	assert.equal(
		staysVisibleWhileCollapsed({
			kind: "custom",
			id: "x",
			ts: TS,
			customType: "session_incident",
			level: "error",
			category: null,
			provider: null,
			headline: "The session died.",
			detail: null,
			text: "The session died.",
		}),
		true,
		"the incident that says why the turn stopped",
	);
	assert.equal(
		staysVisibleWhileCollapsed({
			kind: "custom",
			id: "x",
			ts: TS,
			customType: "job_result",
			level: "info",
			category: null,
			provider: null,
			headline: "Job done.",
			detail: null,
			text: "Job done.",
		}),
		false,
		"a job receipt hides",
	);
	assert.equal(
		staysVisibleWhileCollapsed({ kind: "tool", id: "x", ts: TS }),
		false,
	);
	assert.equal(
		staysVisibleWhileCollapsed({
			kind: "assistant",
			id: "x",
			ts: TS,
			text: "in between",
			streaming: false,
		}),
		false,
	);
	/*
	 * THE SUPPLEMENT BLOCK (turn-supplements memo §2.11/§3.3 U3): it is NOT a
	 * pin, deliberately. The pin list is the boundary vocabulary
	 * (`boundaryKindOf`), and the block is a STATEMENT that terminates the
	 * turn's span instead of living inside it — the trailing-statement walk
	 * keeps it visible from outside. Adding it here would put it inside the
	 * span's keep list and hide the fact that the span ends at it.
	 */
	assert.equal(
		staysVisibleWhileCollapsed({
			kind: "supplement",
			id: "x",
			ts: TS,
			anchor: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
			job: "3f9c1a7e5b20",
			version: 1,
			state: "done",
			files: [],
			filesMore: 0,
			more: [],
			components: [],
			error: "",
			dismissed: false,
			live: false,
		}),
		false,
		"a supplement block is a statement, not a pin inside the span",
	);
});

/* ---------------------- the supplement block's seat (U-b) ---------------- */

test("a supplement row sits outside the condensed span it follows", () => {
	/*
	 * The memo's fold requirement (turn-supplements §2.11, lane U-b), pinned as
	 * the reader-visible consequence rather than as the predicate: the block is
	 * placed AFTER the answer it belongs to, and the condensed span may not
	 * swallow it — it reports what the turn PRODUCED. With the block last in the
	 * turn, the collapse hides the turn's calls and nothing else.
	 */
	const block = row("s1", "supplement", {
		anchor: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
		job: "3f9c1a7e5b20",
		version: 1,
		state: "done",
		files: [],
		filesMore: 0,
		more: [],
		components: [],
		error: "",
		dismissed: false,
		live: false,
	});
	const plan = planOf([
		user("u1"),
		tool("t1", {}, "trace"),
		answer("a1"),
		block,
	]);
	assert.deepEqual(
		plan.runs[0].hidden.map((hidden) => hidden.record.id),
		["t1"],
		"the calls condense; the supplement block stays on screen",
	);
});

test("the block's condensed read flips exactly with the bar (design D1.1)", () => {
	/*
	 * `runIsCondensed` is the ONE reading of the collapse plan the supplement
	 * block's one-line form may come from: a bar that RENDERS closed condenses
	 * it, the reader's own expansion (the same `openRuns` set the bar's `open`
	 * prop reads) restores it in the same pass, and a plan with no bars never
	 * condenses anything.
	 */
	const block = row("s1", "supplement", {
		anchor: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
		job: "3f9c1a7e5b20",
		version: 1,
		state: "done",
		files: [],
		filesMore: 0,
		more: [],
		components: [],
		error: "",
		dismissed: false,
		live: false,
	});
	const plan = planOf([
		user("u1"),
		tool("t1", {}, "trace"),
		answer("a1"),
		block,
	]);
	const run = plan.runs[0];
	assert.ok(
		run.segments.length > 0,
		"the fixture must produce a bar for this case to mean anything",
	);
	assert.equal(
		runIsCondensed(run, undefined),
		true,
		"a closed bar condenses the block",
	);
	assert.equal(
		runIsCondensed(run, new Set(run.segments.map((segment) => segment.key))),
		false,
		"the reader's open bar restores it",
	);
	assert.equal(
		runIsCondensed({ segments: [] }, undefined),
		false,
		"no bars, no condensation",
	);
});

/* ----------------------------- the duration ------------------------------ */

test("Took is the WORKED time: the seconds the span's own calls reported, summed (D1)", () => {
	/*
	 * One quantity on both sides of the answer (design review round 1 on #708,
	 * D1): the bar states what the foot states, `workedSeconds`. Model time, queue
	 * time and the answer's own settle instant are not in it - the wall span the
	 * first cut stated was 16.7x the foot's figure on the operator-shaped journal.
	 */
	const plan = planOf([
		user("u1", { ts: 1_000 }),
		tool("t1", { ts: 1_100, endedAt: 3_500, durationS: 2.5 }, "turn"),
		tool("t2", { ts: 4_000, endedAt: 90_000, durationS: 1 }, "item"),
		answer("a1", { ts: 2_000, settledAt: 4_500_000 }),
	]);
	assert.equal(
		plan.runs[0].facts.durationS,
		3.5,
		"2.5s + 1s reported by the calls; the answer settling hours later adds nothing",
	);
});

test("a span whose calls reported under a second, or nothing, states no duration", () => {
	const under = planOf([
		user("u1", { ts: 1_000 }),
		tool("t1", { ts: 1_100, durationS: 0.999 }, "turn"),
		answer("a1", { ts: 1_999 }),
	]);
	assert.equal(under.runs[0].facts.durationS, null, "0.999s is not `1s`");

	const exact = planOf([
		user("u1", { ts: 1_000 }),
		tool("t1", { ts: 1_100, durationS: 1 }, "turn"),
		answer("a1", { ts: 2_000 }),
	]);
	assert.equal(exact.runs[0].facts.durationS, 1, "a full second is shown");

	const unreported = planOf([
		user("u1", { ts: 1_000 }),
		tool("t1", { ts: 1_100, durationS: null }, "turn"),
		answer("a1", { ts: 9_000 }),
	]);
	assert.equal(
		unreported.runs[0].facts.durationS,
		null,
		"a call that reported no figure contributes none, and a span of them states none",
	);
});

test("the bars and the foot state ONE quantity: the pre-answer bars sum to the turn's figure (D1)", () => {
	/*
	 * The reconciliation the reader is invited to make: with a pinned row
	 * splitting the work, the action counts of the bars add up to the turn's, and
	 * so must the durations. Three bars of 60s, 30s and 10s of reported work.
	 */
	const plan = planOf([
		user("u1", { ts: 1_000 }),
		tool("t1", { ts: 2_000, durationS: 60 }, "turn"),
		row(
			"n1",
			"assistant",
			{
				text: "First batch verified.",
				streaming: false,
				callsTools: true,
				stopReason: "toolUse",
				ts: 3_000,
			},
			"item",
		),
		tool("t2", { ts: 4_000, durationS: 30 }, "item"),
		row(
			"n2",
			"assistant",
			{
				text: "Second batch verified.",
				streaming: false,
				callsTools: true,
				stopReason: "toolUse",
				ts: 5_000,
			},
			"item",
		),
		tool("t3", { ts: 6_000, durationS: 10 }, "item"),
		answer("a1", { ts: 99_999_000, settledAt: 99_999_000 }),
	]);
	const run = plan.runs[0];
	const bars = run.segments.filter((segment) => !segment.afterAnswer);
	assert.deepEqual(
		bars.map((segment) => segment.facts.durationS),
		[60, 30, 10],
	);
	assert.equal(
		bars.reduce((sum, segment) => sum + (segment.facts.durationS ?? 0), 0),
		run.facts.durationS,
		"bars sum to the turn's figure",
	);
	assert.equal(run.facts.durationS, 100);
	assert.equal(
		bars.reduce((sum, segment) => sum + segment.facts.actions, 0),
		run.facts.actions,
		"and so do the counts",
	);
});

/* ------- the completion walk's bound and gates (1b, spec section 7) ------- */

test("the completion walk's decision is the whole bound and its whole gate, by construction", () => {
	/*
	 * LOADER-CONTINUITY 1b, design spec section 7. The open-time alignment used
	 * to spend a FLAT two pages (`ALIGN_FETCH_MAX`), which is what left the
	 * operator's bar stating "97 actions" against a run of 423 calls: a turn
	 * whose head lay further up the journal than two pages could never complete
	 * its own condensation. It is now a bounded WALK, and this is the table the
	 * walk consults -- decided by construction, so the bound cannot be observed
	 * only by re-mounting a component (a strict-mode remount once made a
	 * per-instance cap of two read as three).
	 */
	assert.equal(ALIGN_WALK_MAX_PAGES, 12, "one act's worth of pages");
	const step = (spent, over = {}) =>
		alignWalkDecision(spent, {
			hasMore: true,
			loadingOlder: false,
			headCut: true,
			mayWalk: true,
			halted: false,
			...over,
		});
	assert.deepEqual(step(0), { fetch: true, spent: 1 });
	assert.deepEqual(
		step(ALIGN_WALK_MAX_PAGES - 1),
		{ fetch: true, spent: ALIGN_WALK_MAX_PAGES },
		"the last page inside the bound is spent",
	);
	assert.deepEqual(
		step(ALIGN_WALK_MAX_PAGES),
		{ fetch: false, spent: ALIGN_WALK_MAX_PAGES },
		"and the next one is not: the bound holds",
	);
	for (const [reason, over] of [
		["nothing left on the backend", { hasMore: false }],
		["a page is already in flight", { loadingOlder: true }],
		["no cut to complete", { headCut: false }],
		[
			"the reader is not following the tail, or has just given input",
			{ mayWalk: false },
		],
		["a page did not apply", { halted: true }],
	]) {
		assert.deepEqual(
			step(3, over),
			{ fetch: false, spent: 3 },
			`no page while ${reason}`,
		);
	}
});

/* --------------------------- the failed count (F4) ----------------------- */

test("failed counts genuine errors only: not aborts, not never-sent, not skips", () => {
	for (const [name, extra, expected] of [
		["a genuine error", { isError: true }, true],
		["an aborted call", { isError: false, stopped: true }, false],
		[
			"an abort whose raw flag still says error",
			{ isError: true, stopped: true },
			false,
		],
		["a call no tool received", { neverSent: true }, false],
		[
			"a call parked with a verdict",
			{ notRunReason: "invalid arguments" },
			false,
		],
		/*
		 * The class arm (the sibling's landed `not_run_kind` reading): a row that
		 * states an interrupted class is an interrupt even if a producer set
		 * neither `stopped` nor the reason pair - the same reading their reducer
		 * and row ladder make, consumed here through `isInterruptedFault`.
		 */
		[
			"a skipped call by class alone",
			{ isError: true, notRunKind: "skipped" },
			false,
		],
		[
			"an aborted call by class alone",
			{ isError: true, notRunKind: "aborted" },
			false,
		],
		["a success", {}, false],
	]) {
		assert.equal(
			isFailedCall({ kind: "tool", id: "t", ts: TS, ...extra }),
			expected,
			name,
		);
	}
	assert.equal(isFailedCall({ kind: "assistant", id: "a", ts: TS }), false);

	const plan = planOf([
		user("u1"),
		tool("t1", { isError: true }, "turn"),
		tool("t2", { isError: false, stopped: true }, "trace"),
		tool("t3", { isError: true }, "trace"),
		answer("a1"),
	]);
	assert.equal(plan.runs[0].facts.failed, 2, "t1 and t3");
	assert.equal(
		plan.runs[0].facts.firstFailedId,
		"t1",
		"the jump names the first failure, which is the row a reader wants opened",
	);
	assert.equal(
		plan.runs[0].facts.actions,
		3,
		"the aborted call is still an action",
	);
});

test("the hover sentence is the fold's own, phrased from the run's calls", () => {
	const plan = planOf([
		user("u1"),
		tool("t1", { toolName: "read" }, "turn"),
		tool("t2", { toolName: "read" }, "trace"),
		answer("a1"),
	]);
	assert.equal(plan.runs[0].facts.title, "Explored 2 files");
});

/* ------------------------------ the labels ------------------------------- */

test("every plan carries the run's ids and the closing answer's instant", () => {
	const plan = planOf([user("u1"), tool("t1"), answer("a1", { ts: TS + 7 })]);
	assert.deepEqual(plan.runs[0].recordIds, ["u1", "t1", "a1"]);
	assert.equal(plan.runs[0].stampTs, TS + 7);
});

test("closingAnswerIds still adds one answer per turn and nothing else", () => {
	/*
	 * The re-expression is behaviour-preserving for this function — the caption
	 * rule and the foot gate on it, and the unification must not move a single
	 * caption. The shapes here are the ones where the partition could drift:
	 * a steer, a settled steer, a headless prefix.
	 */
	const records = [
		user("u1"),
		answer("a1"),
		user("u2"),
		tool("t1"),
		user("s1"),
		tool("t2"),
		answer("a2"),
		user("u3"),
	];
	const closing = closingAnswerIds(records.map((wrapped) => wrapped.record));
	assert.deepEqual([...closing].sort(), ["a1", "a2"].sort());
});

/* ------------------ the partition's two edge shapes (R1-3) --------------- */

/*
 * Both shapes below run the REAL reducer and the REAL row builder — the
 * accepted-trigger edge lives in the space between them (a settled assistant
 * that paints nothing), which hand-built rows cannot express. Agent review
 * round 1, R1-3.
 */

const userMessage = (id, text) => ({
	id,
	role: "user",
	content: [{ type: "text", text }],
	tool_calls: [],
});
const assistantMessage = (id, text) => ({
	id,
	role: "assistant",
	content: text ? [{ type: "text", text }] : [],
	tool_calls: [],
});

test("R1-3(a): a prose-free settled answer does not close the run — the next message folds in", () => {
	/*
	 * R2's "worse" direction, pinned as accepted: a turn whose final assistant
	 * is tool-call-only is a real kept shape, invisible in row space, so the
	 * partition's closure test cannot see it — the next user message folds in
	 * as a steer. The design round states the accepted trigger set for this
	 * fold-in; the test exists so the behaviour is a decision, not a surprise.
	 */
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", "Which invoices?") },
		TS,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "t1",
			tool_name: "bash",
			args: { command: "pnpm test" },
		},
		TS + 500,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "t1",
			tool_name: "bash",
			result: { content: [{ type: "text", text: "ok\n" }] },
			is_error: false,
			duration_s: 1,
		},
		TS + 1_500,
	);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "") },
		TS + 2_000,
	);
	state = applyEvent(
		state,
		{ type: "message_end", message: assistantMessage("a1", "") },
		TS + 2_500,
	);
	state = applyEvent(
		state,
		{ type: "message_start", message: userMessage("u2", "And the credits?") },
		TS + 3_000,
	);
	const settled = state.records.find((record) => record.id === "a1");
	assert.equal(
		settled?.kind === "assistant" && settled.streaming,
		false,
		"the tool-call-only answer IS settled on the record list",
	);
	const rows = buildRows(state.records, []);
	assert.equal(
		rows.some((row) => row.record.id === "a1"),
		false,
		"but it paints no row — the partition cannot see the closure it made",
	);
	const runs = runsOf(rows);
	assert.equal(runs.length, 1, "so u2 folds into u1's run as a steer");
	assert.equal(
		runs[0].key,
		"u2",
		"keyed on its last row: the closure `a1` paints no row to key on",
	);
});

test("R1-3(b): a steer landing after settled mid-turn prose opens its own run", () => {
	/*
	 * R2's "stray bubble" direction: the closure test reads the SETTLED prose
	 * as an ending, so the steer opens a run of its own and the reader's
	 * second message stands alone. Letter of the frozen predicate; pinned so a
	 * future change to the closure must face this too.
	 */
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", "Which invoices?") },
		TS,
	);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("n1", "") },
		TS + 1_000,
	);
	state = applyEvent(
		state,
		{
			type: "message_update",
			delta: "Checking",
			message: assistantMessage("n1", ""),
		},
		TS + 1_500,
	);
	state = applyEvent(
		state,
		{
			type: "message_end",
			message: assistantMessage("n1", "Checking the ledger."),
		},
		TS + 2_000,
	);
	state = applyEvent(
		state,
		{ type: "message_start", message: userMessage("u2", "And the credits?") },
		TS + 2_500,
	);
	const rows = buildRows(state.records, []);
	const runs = runsOf(rows);
	assert.deepEqual(
		runs.map((run) => run.key),
		["n1", "u2"],
		"the steer opens a run: the settled prose counted as the ending",
	);
});

/* --------------- the cross-session filter, upstream of the plan ----------- */

test("hidden cross-session rows never reach the bar: counts equal the visible span", () => {
	/*
	 * The filter's seam (`canonical-transcript.tsx`'s `shownRecords`) sits
	 * UPSTREAM of this model - the plan is handed
	 * `collapsePlan(buildRows(visibleRecords(records, hide)))` - so the assertions
	 * worth making are compositional: a hidden `send` must not be in the
	 * partition, must not be counted among the bar's actions, and the model's
	 * own pin list must be what decides the receipt's fate with the option off.
	 *
	 * The unfiltered plan is computed too, because "no count leak" is only
	 * pinned by showing the raw count WOULD have included the send: the defect
	 * this guards is a filter applied to paint but not to the accounting.
	 */
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", "go") },
		TS,
	);
	for (const [callId, name, at] of [
		["c-send", "send", 100],
		["c-bash", "bash", 300],
	]) {
		state = applyEvent(
			state,
			{
				type: "tool_execution_start",
				tool_call_id: callId,
				tool_name: name,
				args: {},
			},
			TS + at,
		);
		state = applyEvent(
			state,
			{
				type: "tool_execution_end",
				tool_call_id: callId,
				tool_name: name,
				result: { content: [{ type: "text", text: "ok" }] },
				is_error: false,
				duration_s: 1,
			},
			TS + at + 50,
		);
	}
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "done") },
		TS + 500,
	);
	state = applyEvent(
		state,
		{ type: "message_end", message: assistantMessage("a1", "done") },
		TS + 600,
	);
	const [opening, ...rest] = state.records;
	/* The peer receipt inside the span, in the pinned-row test's own shape. */
	const records = [
		opening,
		{
			kind: "peer",
			id: "p1",
			ts: TS + 50,
			body: "from a peer",
			sender: {
				pid: "",
				conversationName: "",
				cwd: "",
				sessionId: "",
				modelLabel: "",
			},
		},
		...rest,
	];
	const sendId = records.find(
		(record) => record.kind === "tool" && record.toolName === "send",
	).id;

	/* Off: the bare reference, the same plan, the model's own pin list. */
	assert.equal(visibleRecords(records, false), records);
	const planOff = planOf(buildRows(visibleRecords(records, false), []));
	assert.deepEqual(planOff, planOf(buildRows(records, [])));
	assert.ok(
		planOff.runs[0].recordIds.includes(sendId),
		"with the option off the send row is part of the run",
	);
	/*
	 * The receipt follows the MODEL's pin list rather than this test's memory
	 * of it: #634 dropped `peer`/`wake` from the pins (issue #5 - inside a
	 * completed turn the delivery receipts are the bulk of the visual weight),
	 * so with the option off the peer sits in the run and among the collapsed
	 * rows. What the filter owns is the list it hands over - the bare reference
	 * above - and the on-half below pins that it cannot leave a count or an id
	 * behind for either row.
	 */
	assert.ok(
		planOff.runs[0].recordIds.includes("p1") &&
			planOff.runs[0].hidden.some((row) => row.record.id === "p1"),
		"with the option off the peer receipt is in the run and collapses with the work",
	);

	/* On: neither row reaches the partition, and the count drops by the send. */
	const planOn = planOf(buildRows(visibleRecords(records, true), []));
	assert.equal(
		planOn.runs[0].facts.actions,
		1,
		"only the bash row is counted - no residual count for the hidden send",
	);
	assert.equal(
		planOf(buildRows(records, [])).runs[0].facts.actions,
		2,
		"unfiltered the send WOULD be counted, so the filter is what removed it",
	);
	assert.ok(
		!planOn.runs[0].recordIds.includes(sendId) &&
			!planOn.runs[0].recordIds.includes("p1"),
		"neither hidden row is in the bar's ids",
	);
	assert.ok(
		!String(planOn.runs[0].facts.title).toLowerCase().includes("send"),
		"the bar's sentence names no hidden tool",
	);
});

/* ---------- the window widen, measured in the reader's currency (1b) ---------- */

/*
 * WHAT THESE PIN. The render window is a RAW row count, but a completed run
 * folds into one bar, so a raw step over a transcript of finished turns paints
 * almost nothing new (measured against the operator's real-shape journal: a
 * 618-row run painted 4..7 rows across window 60..300 - every widen step
 * invisible, ten gestures of nothing). `widenTarget` picks the next window
 * size by what the reader SEES. The painted-row count below is computed HERE
 * from `collapsePlan` on purpose, independent of the shipped `paintedRows`, so
 * the assertion cannot agree with the code by construction.
 */
const SNAP_MAX_EXTRA = 300;
/*
 * THE RENDER'S OWN DERIVATION, restated (agent review round 1, R1-1/R1-4). It is
 * `canonical-transcript.tsx`'s two calls with the SAME two bounds — `alignSize`
 * from the snap, then the plan over the mounted slice — so the assertions below
 * are against the window the component mounts rather than a replica that stops
 * at the ordinary allowance. The first cut passed only `SNAP_MAX_EXTRA`, which is
 * exactly why the completed-run case was invisible to this file.
 */
const paintedAt = (
	rows,
	size,
	{
		live = false,
		openRuns,
		mode,
		completedRunMaxExtra = WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	} = {},
) => {
	const total = rows.length;
	const align = snapWindowToRunBoundary(
		rows,
		size,
		SNAP_MAX_EXTRA,
		completedRunMaxExtra,
	);
	const visible = total > align ? rows.slice(total - align) : rows;
	const plan = collapsePlan(visible, { live, openRuns, mode });
	return (
		visible.length -
		plan.runs.reduce(
			(sum, run) =>
				sum +
				run.segments
					.filter((s) => s.collapsed && !openRuns?.has(s.key))
					.reduce((n, s) => n + s.rows.length, 0),
			0,
		)
	);
};

/** `turns` finished turns of `toolsPerTurn` calls each: user, tools, answer. */
const finishedTurns = (turns, toolsPerTurn) => {
	const rows = [];
	for (let turn = 0; turn < turns; turn += 1) {
		rows.push(user(`u${turn}`, { ts: TS + turn * 100_000 }));
		for (let index = 0; index < toolsPerTurn; index += 1) {
			rows.push(
				tool(
					`t${turn}-${index}`,
					{ ts: TS + turn * 100_000 + 1_000 + index },
					"trace",
				),
			);
		}
		rows.push(answer(`a${turn}`, { ts: TS + turn * 100_000 + 90_000 }));
	}
	return rows;
};

/**
 * A fetched set that STARTS mid-run, with the window edge inside that head-cut
 * run: the journal's own shape (`read_transcript_page` returns 100 entries and
 * the conversation's long turn continues above them). 105 rows, so a 60-row
 * window's top edge (index 45) lands inside the first, head-cut run.
 */
const headCutRows = () => [
	...Array.from({ length: 100 }, (_, i) =>
		tool(`hc${i}`, { ts: TS + i, durationS: 2 }, "trace"),
	),
	user("u2", { ts: TS + 10_000 }),
	answer("a2", { ts: TS + 11_000 }),
	user("u3", { ts: TS + 12_000 }),
	tool("t3", { ts: TS + 13_000 }, "trace"),
	answer("a3", { ts: TS + 14_000 }),
];

test("widenTarget: a plain +step over finished turns paints fewer than 8 new rows, the target does not", () => {
	assert.equal(
		typeof widenTarget,
		"function",
		"widenTarget must be exported by the turn-collapse model",
	);
	const rows = finishedTurns(30, 24);
	const window = 60;
	const base = paintedAt(rows, window);
	const plain = paintedAt(rows, window + 60);
	assert.ok(
		plain - base < 8,
		`the defect this fixes: a raw +60 paints ${plain - base} new rows (base ${base}, plain ${plain})`,
	);
	const target = widenTarget(rows, window, {
		step: 60,
		maxRows: window + 12 * 60,
		live: false,
		snapMaxExtra: SNAP_MAX_EXTRA,
		completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	});
	assert.ok(target > window + 60, `the target keeps stepping (got ${target})`);
	assert.ok(
		paintedAt(rows, target) - base >= 8,
		`and lands where the reader sees at least 8 new rows (painted ${paintedAt(rows, target)} vs base ${base})`,
	);
	assert.ok(
		target <= window + 12 * 60 && target <= rows.length,
		"never past maxRows or the transcript",
	);
});

test("widenTarget: a completed tall run is mounted whole, so a gesture reaches PAST it (R1-1)", () => {
	/*
	 * ONE tall run whose opening row IS loaded (so the completed-run allowance
	 * mounts it whole — the state the completion walk produces at open), with
	 * finished turns above it. Two halves are pinned here, and they are the pair
	 * agent review round 1 found disagreeing:
	 *
	 *   - the metric describes the MOUNT (the run's own span, not the raw 60-row
	 *     window), so `paintedRows(rows, mount)` is the count the render paints;
	 *   - the widen, measured from that mount, steps past the run it already shows
	 *     in full and lands where a gesture can actually paint something — the
	 *     older turns above it.
	 *
	 * Before this round the replica in this file stopped at the ordinary snap
	 * bound, so the run was never mounted at window 60 and the case could not be
	 * expressed at all.
	 */
	const older = [];
	for (let turn = 0; turn < 5; turn += 1) {
		older.push(user(`ou${turn}`, { ts: TS + turn * 300_000 }));
		for (let index = 0; index < 20; index += 1) {
			older.push(
				tool(
					`ot${turn}-${index}`,
					{ ts: TS + turn * 300_000 + 1_000 + index },
					"trace",
				),
			);
		}
		older.push(answer(`oa${turn}`, { ts: TS + turn * 300_000 + 90_000 }));
	}
	const tall = [
		user("u1", { ts: TS + 2_000_000 }),
		...Array.from({ length: 616 }, (_, index) =>
			tool(`t${index}`, { ts: TS + 2_000_000 + index }, "trace"),
		),
		answer("a1", { ts: TS + 3_000_000 }),
	];
	assert.equal(tall.length, 618, "fixture: the operator's one long run");
	const rows = [...older, ...tall];
	const options = {
		step: 60,
		live: false,
		snapMaxExtra: SNAP_MAX_EXTRA,
		completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	};
	const mount = snapWindowToRunBoundary(
		rows,
		60,
		SNAP_MAX_EXTRA,
		WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	);
	assert.equal(
		mount,
		tall.length,
		"the allowance mounts the completed run whole",
	);
	assert.equal(
		paintedRows(rows, mount, options),
		paintedAt(rows, mount),
		"and the metric agrees with the render about that mount",
	);
	const before = paintedRows(rows, mount, options);
	const target = widenTarget(rows, mount, {
		...options,
		maxRows: mount + 12 * 60,
	});
	assert.ok(
		target > mount,
		`the search steps past the mounted run rather than inside it (${target} > ${mount})`,
	);
	assert.ok(
		paintedRows(rows, target, options) - before >= 8,
		`and paints at least the minimum a reader can be said to have been shown (${before} -> ${paintedRows(rows, target, options)})`,
	);
});

test("widenTarget: nothing to collapse behaves as a plain +step, and never overshoots the transcript", () => {
	const chat = [];
	for (let turn = 0; turn < 100; turn += 1) {
		chat.push(user(`cu${turn}`), answer(`ca${turn}`));
	}
	const options = {
		step: 60,
		maxRows: 60 + 12 * 60,
		live: false,
		snapMaxExtra: SNAP_MAX_EXTRA,
		completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	};
	assert.equal(widenTarget(chat, 60, options), 120);
	assert.equal(widenTarget(chat, 180, options), 200, "clamped to the total");
	assert.equal(widenTarget(chat, 200, options), 200, "already everything");
	/*
	 * A LIVE newest run now condenses immediately into one active bar, so a tall
	 * live tool run compresses into 1 painted bar and `widenTarget` walks past it
	 * toward the opening row rather than stopping after 1 step of hidden tools.
	 */
	const running = [
		user("ru"),
		...Array.from({ length: 699 }, (_, i) => tool(`rt${i}`, {}, "trace")),
	];
	assert.equal(widenTarget(running, 60, { ...options, live: true }), 700);
});

test("widenTarget: an open run counts as painted, exactly as the render pass does", () => {
	const rows = finishedTurns(30, 24);
	const options = {
		step: 60,
		maxRows: 60 + 12 * 60,
		live: false,
		snapMaxExtra: SNAP_MAX_EXTRA,
		completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	};
	const allOpen = new Set(segmentKeysOf(rows));
	const openTarget = widenTarget(rows, 60, { ...options, openRuns: allOpen });
	assert.equal(openTarget, 120, "one step is already a visible reveal");
	assert.ok(
		paintedAt(rows, openTarget, { openRuns: allOpen }) -
			paintedAt(rows, 60, { openRuns: allOpen }) >=
			8,
		"and the rows it reveals really do paint",
	);
	assert.ok(
		openTarget < widenTarget(rows, 60, options),
		`an open run reaches the reader sooner than a collapsed one (${openTarget} < ${widenTarget(rows, 60, options)})`,
	);
});

/* ------------- the paint count's own mode (M1 / Q1, issue #756) ------------- */

/*
 * WHAT THESE PIN. `paintedRows` is the widen's currency - the step keeps walking
 * while the window has not PAINTED `minVisibleRows` more rows - and it reads the
 * same `collapsePlan` the render paints from. The plan's mode is an OPTIONAL
 * field, so leaving it off means `by-turn`; a render in `by-response` whose
 * metric was built without one therefore counted the narration rows as hidden
 * while the reader was looking at them, and the search could step past the size
 * that actually painted a reveal (agent review round 1 M1, QA round 1 Q1). The
 * two cases below are the two halves of the fix: the metric must read the
 * reader's mode, and its absence must still be exactly the shipped arithmetic.
 *
 * The fixture is the reviewer's own shape - a settled turn that NARRATED
 * mid-turn, 30 rows a turn, so the window really cuts: by-turn hides the
 * narration inside the bar, by-response keeps it on screen.
 */
const narratedTurns = (turns) => {
	const rows = [];
	for (let turn = 0; turn < turns; turn += 1) {
		const at = TS + turn * 100_000;
		rows.push(user(`nu${turn}`, { ts: at }));
		for (let i = 0; i < 13; i += 1)
			rows.push(tool(`nt${turn}-${i}`, { ts: at + 1_000 + i }, "trace"));
		/*
		 * The narration: settled assistant text that CARRIES its own calls (the wire
		 * fact `isFinalResponse` reads) and has a call after it, so `cyclesOf` reads
		 * it as narration rather than a close - hidden by `by-turn`, kept by
		 * `by-response`. That difference is the whole fixture; omitting `callsTools`
		 * let V5 pin the row in by-turn and erase it (review round 3, finding 3).
		 */
		rows.push(
			answer(`nn${turn}`, {
				ts: at + 50_000,
				text: "still working",
				callsTools: true,
			}),
		);
		for (let i = 0; i < 14; i += 1)
			rows.push(tool(`nb${turn}-${i}`, { ts: at + 60_000 + i }, "trace"));
		rows.push(answer(`na${turn}`, { ts: at + 90_000 }));
	}
	return rows;
};

const MODE_OPTIONS = {
	step: 20,
	live: false,
	snapMaxExtra: SNAP_MAX_EXTRA,
	completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
};

/*
 * THE PRE-MODE ARITHMETIC, verbatim: `paintedRows` exactly as it shipped before
 * the mode existed, calling `collapsePlan` with no mode field at all. The
 * default-untouched proof compares the threaded function against THIS rather
 * than against its own by-turn branch, so "absent means the shipped behaviour"
 * is pinned as a property of the code and not restated in prose.
 */
const paintedRowsBeforeModes = (rows, windowSize, options) => {
	const total = rows.length;
	const alignSize = snapWindowToRunBoundary(
		rows,
		windowSize,
		options.snapMaxExtra,
		options.completedRunMaxExtra,
		options.live ?? false,
	);
	const visible = total > alignSize ? rows.slice(total - alignSize) : rows;
	const plan = collapsePlan(visible, {
		live: options.live ?? false,
		openRuns: options.openRuns,
	});
	let hidden = 0;
	for (const run of plan.runs) {
		for (const segment of run.segments) {
			if (segment.collapsed && !options.openRuns?.has(segment.key)) {
				hidden += segment.rows.length;
			}
		}
	}
	return visible.length - hidden;
};

/** The shipped `widenTarget`, verbatim, over the pre-mode count. */
const widenTargetBeforeModes = (rows, mountedSize, options) => {
	const total = rows.length;
	const minVisibleRows = options.minVisibleRows ?? 8;
	const maxRows = Math.min(total, options.maxRows ?? total);
	const { step } = options;
	const before = paintedRowsBeforeModes(rows, mountedSize, options);
	let size = Math.min(maxRows, mountedSize + step);
	while (
		size < maxRows &&
		paintedRowsBeforeModes(rows, size, options) - before < minVisibleRows
	) {
		size = Math.min(maxRows, size + step);
	}
	return size;
};

/**
 * The smallest candidate a mode's own paint count calls a reveal: the definition
 * `widenTarget` states, written here over `paintedAt` so the assertion is
 * against the reader's paint rather than against the function's own arithmetic.
 */
const smallestReveal = (rows, mountedSize, options, mode) => {
	const minVisibleRows = options.minVisibleRows ?? 8;
	const maxRows = Math.min(rows.length, options.maxRows ?? rows.length);
	const before = paintedAt(rows, mountedSize, { mode });
	let size = Math.min(maxRows, mountedSize + options.step);
	while (
		size < maxRows &&
		paintedAt(rows, size, { mode }) - before < minVisibleRows
	) {
		size = Math.min(maxRows, size + options.step);
	}
	return size;
};

test("paintedRows: the count is the READER's mode, so both by-turn and by-response match actual paint with visible narration (M1/Q1)", () => {
	const rows = narratedTurns(30);
	for (const size of [20, 40, 60, 120, 200, 320]) {
		const before = paintedRowsBeforeModes(rows, size, MODE_OPTIONS);
		const byTurn = paintedRows(rows, size, {
			...MODE_OPTIONS,
			mode: "by-turn",
		});
		const byResponse = paintedRows(rows, size, {
			...MODE_OPTIONS,
			mode: "by-response",
		});
		assert.equal(
			byTurn,
			before,
			`an explicit by-turn is the pre-mode arithmetic at window ${size}`,
		);
		assert.equal(
			byTurn,
			paintedAt(rows, size, { mode: "by-turn" }),
			`the metric must match the by-turn paint at window ${size}`,
		);
		assert.equal(
			byResponse,
			paintedAt(rows, size, { mode: "by-response" }),
			`the metric must match the by-response paint at window ${size}`,
		);
		assert.equal(
			byResponse,
			byTurn,
			`${size}: both modes keep paintable narration visible inline (${byTurn} === ${byResponse})`,
		);
	}
});

test("widenTarget: the step's stop is measured in the reader's mode (M1/Q1)", () => {
	const rows = narratedTurns(30);
	const mounted = 60;
	const byTurnTarget = widenTarget(rows, mounted, MODE_OPTIONS);
	const byResponseTarget = widenTarget(rows, mounted, {
		...MODE_OPTIONS,
		mode: "by-response",
	});
	assert.equal(
		byTurnTarget,
		smallestReveal(rows, mounted, MODE_OPTIONS, "by-turn"),
	);
	assert.equal(
		byResponseTarget,
		smallestReveal(rows, mounted, MODE_OPTIONS, "by-response"),
		"the by-response step must stop on the size that paints eight more by-response rows",
	);
	assert.ok(
		paintedAt(rows, byResponseTarget, { mode: "by-response" }) -
			paintedAt(rows, mounted, { mode: "by-response" }) >=
			8,
		"and that size really is a reveal in the reader's own currency",
	);
	assert.equal(
		byResponseTarget,
		byTurnTarget,
		`both modes keep paintable narration visible and reach the reveal at the same window (${byResponseTarget} === ${byTurnTarget})`,
	);
});

test("paintedRows/widenTarget: absent, and explicit by-turn, are the shipped arithmetic byte for byte (M1 default-untouched proof)", () => {
	const rows = narratedTurns(30);
	for (const size of [20, 60, 120, 320]) {
		assert.equal(
			paintedRows(rows, size, MODE_OPTIONS),
			paintedRowsBeforeModes(rows, size, MODE_OPTIONS),
			`no mode is the pre-mode count at window ${size}`,
		);
		assert.equal(
			paintedRows(rows, size, { ...MODE_OPTIONS, mode: "by-turn" }),
			paintedRowsBeforeModes(rows, size, MODE_OPTIONS),
			`an explicit by-turn is the pre-mode count at window ${size}`,
		);
	}
	assert.equal(
		widenTarget(rows, 60, MODE_OPTIONS),
		widenTargetBeforeModes(rows, 60, MODE_OPTIONS),
		"no mode is the pre-mode step",
	);
	assert.equal(
		widenTarget(rows, 60, { ...MODE_OPTIONS, mode: "by-turn" }),
		widenTargetBeforeModes(rows, 60, MODE_OPTIONS),
		"an explicit by-turn is the pre-mode step",
	);
});

/* ---- the completed-run snap: the open frame the operator asked for (1b/A) ---- */

/*
 * WHAT THESE PIN. The bar's facts are computed over the MOUNTED window, so a run taller than the snap's
 * general bound states a partial count with no `Took` at open — the operator's symptom 1 ("the full set of
 * condensed messages don't load") with no gesture available to fix it, because a reader following the tail
 * is never widened (1a's guard, correctly). The rule: once the run's own opening row is IN THE STORE (rows
 * load tail-first and contiguously, so that row's presence is proof the whole run is loaded — and it is
 * what the completion walk now fetches), the snap may extend all the way to that row, up to a named cap.
 */
test("a run proven complete may be snapped to its own opening row, past the general bound", () => {
	const rows = finishedTurns(30, 24); // 780 rows, 26 per turn
	// Window 60 lands inside run 27 (rows 702..727), whose opening is 18 rows above the edge.
	assert.equal(
		snapWindowToRunBoundary(rows, 60, 300),
		78,
		"the general snap covers it: 18 <= the ordinary bound",
	);
	// A run taller than the general bound: one long run whose opening is far above the window edge.
	const tall = [
		user("tu", { ts: TS }),
		...Array.from({ length: 500 }, (_, i) =>
			tool(`tt${i}`, { ts: TS + 1_000 + i }, "trace"),
		),
		answer("ta", { ts: TS + 900_000 }),
	];
	assert.equal(
		snapWindowToRunBoundary(tall, 60, 300),
		60,
		"beyond the ordinary bound the snap refuses (the shipped behaviour)",
	);
	const completed = snapWindowToRunBoundary(
		tall,
		60,
		300,
		WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	);
	assert.ok(
		completed > 60,
		`a PROVEN-COMPLETE run must be reachable (got ${completed})`,
	);
	assert.equal(
		snapWindowToRunBoundary(
			tall,
			60,
			300,
			WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
		),
		completed,
	);
	// The completed run's opening row is in the list, and the snapped window therefore shows it.
	assert.equal(
		runsOf(tall.slice(tall.length - completed))[0].opensWithUserRow,
		true,
		"the snapped window opens on the run's own first row",
	);
	assert.equal(completed, tall.length, "and it covers the whole run");
});

test("the completed-run allowance is capped, and never applies to a head-cut run", () => {
	assert.equal(WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA, 720);
	const huge = [
		...Array.from({ length: 60 }, (_, i) =>
			tool(`ht${i}`, { ts: TS + i, durationS: 2 }, "trace"),
		),
		// 900 rows of one run AFTER the head-cut request: the enclosing run's extra exceeds the cap.
		user("hu", { ts: TS + 1_000 }),
		...Array.from({ length: 900 }, (_, i) =>
			tool(`hn${i}`, { ts: TS + 2_000 + i }, "trace"),
		),
		answer("ha", { ts: TS + 900_000 }),
	];
	// Window 60 with total 961: top = 901, inside the head-cut... no: build the cut case explicitly.
	const cut = [
		...Array.from({ length: 740 }, (_, i) =>
			tool(`ct${i}`, { ts: TS + i }, "trace"),
		),
		answer("ca", { ts: TS + 900_000 }),
	];
	assert.equal(
		windowTopRunIsHeadCut(cut, 60),
		true,
		"the fixture really is head-cut, or the case proves nothing",
	);
	assert.equal(
		snapWindowToRunBoundary(cut, 60, 300, WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA),
		60,
		"a head-cut run has no boundary to snap to, however large the allowance",
	);
	assert.ok(
		snapWindowToRunBoundary(
			huge,
			60,
			300,
			WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
		) <=
			60 + 720,
		"and the cap holds for a run taller than it",
	);
});

/* ------------- the walk's memory, per head-cut run (1b/B) ------------- */

test("the walk's budget belongs to a RUN: a second cut run gets its own, strictly once each", () => {
	/*
	 * The operator runs long-lived sessions: a conversation that outlives its first walk must still
	 * complete the bars of turns that settle LATER. The budget is therefore keyed by the run under the
	 * window's edge (its stable `runsOf` key), not by a counter that only resets on a session change.
	 */
	assert.equal(typeof alignWalkStateFor, "function");
	assert.equal(typeof alignWalkRunKey, "function");
	/*
	 * The fixture is the journal's own shape: the fetched set STARTS mid-run (no
	 * opening user row for the first run), and the window edge lands inside that
	 * first run — which is the state a completion walk exists for. A fully headed
	 * list has no head-cut run at all, so it cannot express this case.
	 */
	const rows = headCutRows();
	const keyA = alignWalkRunKey(rows, { live: false });
	assert.ok(keyA !== null, "this fixture opens on a condensed, head-cut bar");
	// Walk A to its bound.
	let state = initialAlignWalkState();
	state = alignWalkStateFor(state, keyA);
	let spentA = 0;
	for (let i = 0; i < ALIGN_WALK_MAX_PAGES + 3; i += 1) {
		const decision = alignWalkDecision(state.spent, {
			hasMore: true,
			loadingOlder: false,
			headCut: true,
			mayWalk: true,
			halted: state.halted,
		});
		state = { ...state, spent: decision.spent };
		if (decision.fetch) spentA += 1;
	}
	assert.equal(
		spentA,
		ALIGN_WALK_MAX_PAGES,
		"run A spends the bound, and only the bound",
	);
	// The SAME run again: no more work, however many effect runs pass.
	assert.equal(
		alignWalkStateFor(state, keyA).spent,
		ALIGN_WALK_MAX_PAGES,
		"the same run is never retried for the same content",
	);
	// A DIFFERENT head-cut run: its own budget.
	const stateB = alignWalkStateFor(state, "another-run-key");
	assert.equal(stateB.key, "another-run-key");
	assert.equal(stateB.spent, 0, "a later settled run gets its own walk");
	assert.equal(stateB.halted, false);
	assert.equal(
		alignWalkDecision(stateB.spent, {
			hasMore: true,
			loadingOlder: false,
			headCut: true,
			mayWalk: true,
			halted: stateB.halted,
		}).fetch,
		true,
		"and it starts spending immediately",
	);
	// `halted` is per run too: run A's failure does not silence run B.
	const haltedA = { ...state, halted: true };
	assert.equal(alignWalkStateFor(haltedA, "another-run-key").halted, false);
	assert.equal(
		alignWalkStateFor(haltedA, keyA).halted,
		true,
		"run A's own halt survives its own key",
	);
});

test("the walk is armed by the BAR, not by the window edge (QA round 1, Q-2)", () => {
	/*
	 * THE REGRESSION THIS PINS. The trigger used to be
	 * `windowTopRunIsHeadCut(rows, windowSize)`, which answers FALSE for a list
	 * SHORTER than the window — `windowTopRun` needs an edge to land in, and a list
	 * of 55 rows inside a 60-row window has none. That is the operator's restored
	 * journal: the first page lands 55 rows, the bar reads `30 actions` of 423, and
	 * the walk never fired at all (measured: 0 asks over 40 s of no input). The
	 * question the bar itself answers is the one that must arm it.
	 */
	const short = [
		...Array.from({ length: 50 }, (_, i) =>
			tool(`sh${i}`, { ts: TS + i }, "trace"),
		),
		answer("sha", { ts: TS + 900_000 }),
	];
	assert.equal(short.length, 51, "fixture: fewer rows than the window");
	assert.equal(
		windowTopRunIsHeadCut(short, 60),
		false,
		"the old trigger is blind here — that IS the defect",
	);
	assert.equal(
		collapsePlan(short, { live: false }).runs[0].collapses,
		true,
		"…while the run paints a condensed bar, which is what owes a walk",
	);
	assert.equal(
		alignWalkRunKey(short, { live: false }),
		runsOf(short)[0].key,
		"the key is the bar's own run, whatever the window edge does",
	);
});

test("alignWalkRunKey: null for a headed run, a live run, and a bar the reader has open", () => {
	const headed = [
		user("hu", { ts: TS }),
		...Array.from({ length: 100 }, (_, i) =>
			tool(`ht${i}`, { ts: TS + i, durationS: 2 }, "trace"),
		),
		answer("ha", { ts: TS + 900_000 }),
	];
	assert.equal(
		alignWalkRunKey(headed, { live: false }),
		null,
		"a run whose opening row is loaded owes no walk",
	);
	const cut = headCutRows();
	const key = alignWalkRunKey(cut, { live: false });
	assert.equal(key, runsOf(cut)[0].key, "the cut run's own key");
	assert.equal(
		alignWalkRunKey(cut, {
			live: false,
			openRuns: new Set(segmentKeysOf(cut)),
		}),
		null,
		"a bar the reader has OPEN paints its rows: there is no partial statement to complete",
	);
	/*
	 * The live case: a live run condenses immediately as an active bar (`active: true`),
	 * and `alignWalkRunKey` stands down for active bars — the walk is for a SETTLED
	 * turn's partial bar.
	 */
	const liveRun = Array.from({ length: 50 }, (_, i) =>
		tool(`lv${i}`, { ts: TS + i }, "trace"),
	);
	assert.equal(
		collapsePlan(liveRun, { live: true }).runs[0].segments[0].active,
		true,
		"fixture: the live run renders an active bar",
	);
	assert.equal(alignWalkRunKey(liveRun, { live: true }), null);
});

/* ------------- the store confirmation (agent review round 1, R1) ------------- */

test("alignWalkRunKeyConfirmed: a window-cut run the STORE holds whole is not a cut (round 1, R1)", () => {
	const WINDOW = 60;
	/*
	 * R1's counterexample: ONE settled run taller than the snap's completed
	 * allowance, its opening user row LOADED. The ordinary snap (720 here) cannot
	 * reach that opening row, so the raw edge sits inside the run — and the plan,
	 * built over `visible`, reads `opensWithUserRow: false` while nothing in the
	 * store is cut.
	 */
	const tall = [
		user("r1u0", { ts: TS }),
		...Array.from({ length: 1000 }, (_, i) =>
			tool(`r1t${i}`, { ts: TS + i, durationS: 2 }, "trace"),
		),
		answer("r1a0", { ts: TS + 2_000_000 }),
	];
	const alignSize = snapWindowToRunBoundary(
		tall,
		WINDOW,
		SNAP_MAX_EXTRA,
		WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
		false,
	);
	assert.ok(
		alignSize < tall.length,
		"fixture: the window really cuts the store",
	);
	const visible = tall.slice(tall.length - alignSize);
	const plan = collapsePlan(visible, { live: false });
	assert.equal(
		windowTopRunIsHeadCut(tall, alignSize),
		false,
		"the store's run under the same edge IS headed — its opening row is loaded",
	);
	assert.equal(
		alignWalkRunFromPlan(plan),
		runsOf(tall)[0].key,
		"the plan alone calls it cut: the R1 defect, on the same rows",
	);
	assert.equal(
		alignWalkRunKeyConfirmed(plan, windowTopRun(tall, alignSize)),
		null,
		"the store says otherwise, so the walk stands down without fetching",
	);
	/*
	 * The other direction: a store whose head really IS mid-run still yields the
	 * run's key, so the confirmation suppresses only the false cut.
	 */
	const cut = headCutRows();
	const cutSize = snapWindowToRunBoundary(
		cut,
		WINDOW,
		SNAP_MAX_EXTRA,
		WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
		false,
	);
	const cutVisible = cut.slice(cut.length - cutSize);
	const cutKey = runsOf(cut)[0].key;
	assert.equal(
		windowTopRunIsHeadCut(cut, cutSize),
		true,
		"fixture: the store's head is genuinely missing",
	);
	assert.equal(
		alignWalkRunKeyConfirmed(
			collapsePlan(cutVisible, { live: false }),
			windowTopRun(cut, cutSize),
		),
		cutKey,
		"a real cut still yields the key",
	);
	/*
	 * And when the window covers the whole list the plan IS the store's own view —
	 * the journal's first page (55 rows into a 60-row window) — so no second
	 * opinion is needed and the cut still fires.
	 */
	const short = [
		...Array.from({ length: 50 }, (_, i) =>
			tool(`r1sh${i}`, { ts: TS + i }, "trace"),
		),
		answer("r1sha", { ts: TS + 900_000 }),
	];
	assert.ok(short.length <= WINDOW, "fixture: the window covers the list");
	assert.equal(
		alignWalkRunKeyConfirmed(
			collapsePlan(short, { live: false }),
			windowTopRun(short, WINDOW),
		),
		runsOf(short)[0].key,
		"a cut the plan can already see the whole of is the store's own answer",
	);
});

/* ------------- the metric in the render's currency (agent review R1-1) ------------- */

test("paintedRows agrees with the render on a COMPLETE run past the ordinary snap bound (R1-1)", () => {
	/*
	 * The shape the allowance was added for, and the one the metric could not see:
	 * ONE run of 501 rows whose opening row IS loaded (proven complete), a window of
	 * 60. The ordinary snap (300) cannot reach its opening row; the completed-run
	 * allowance mounts all 501. Before the allowance was threaded through
	 * `paintedRows`, the metric described the raw 60-row window while the component
	 * mounted 501 — so the widen searched its whole bound for a painted delta of 0
	 * (agent review round 1, R1-1).
	 */
	const rows = [
		user("cu", { ts: TS }),
		...Array.from({ length: 499 }, (_, i) =>
			tool(`ct${i}`, { ts: TS + i }, "trace"),
		),
		answer("ca", { ts: TS + 900_000 }),
	];
	assert.equal(rows.length, 501);
	assert.equal(
		snapWindowToRunBoundary(rows, 60, SNAP_MAX_EXTRA),
		60,
		"the ordinary snap cannot reach the run's opening row",
	);
	assert.equal(
		snapWindowToRunBoundary(
			rows,
			60,
			SNAP_MAX_EXTRA,
			WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
		),
		rows.length,
		"the completed-run allowance mounts the whole run",
	);
	const options = {
		step: 60,
		snapMaxExtra: SNAP_MAX_EXTRA,
		completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	};
	assert.equal(
		paintedRows(rows, 60, options),
		paintedAt(rows, 60),
		"the metric and the render's own derivation agree about the same window",
	);
	assert.notEqual(
		paintedRows(rows, 60, options),
		paintedRows(rows, 60, { ...options, completedRunMaxExtra: 0 }),
		"and the allowance is load-bearing: without it the count describes a window nobody mounts",
	);
});

/* ------------- the bar's own honesty marker (design round 1, D1) ------------- */

test("the facts carry `partial` exactly while the run's head is cut (design D1)", () => {
	const cut = collapsePlan(headCutRows(), { live: false }).runs[0];
	assert.equal(
		cut.facts.partial,
		true,
		"a head-cut run states a MINIMUM: `N+ actions`, and no `Took`",
	);
	assert.equal(cut.facts.durationS, null, "and no duration to state either");
	const headed = [
		user("hu", { ts: TS }),
		...Array.from({ length: 100 }, (_, i) =>
			tool(`ht${i}`, { ts: TS + i, durationS: 2 }, "trace"),
		),
		answer("ha", { ts: TS + 900_000 }),
	];
	const complete = collapsePlan(headed, { live: false }).runs[0];
	assert.equal(
		complete.facts.partial,
		false,
		"a complete run states its count",
	);
	assert.ok(
		complete.facts.durationS !== null,
		"and its span, which is the pair the marker is the absence of",
	);
});

/* ------- the turn-ending response (issue #665), on the operator's journal ------ */

/**
 * These four use ONLY the exports that predate the segments change (`runsOf`,
 * `closingAnswerIds`, `buildRows`, `collapsePlan`, `.hidden`, `.facts`), on
 * purpose: they must FAIL on the tree before it, for the behaviour and not for a
 * missing import - the fail-before proof the regressions owe.
 */
function operatorRun() {
	const journal = FakeJournal.operator();
	const state = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{ entries: journal.entries, has_more: false, cursor_missing: false },
		{ replace: true },
	);
	const rows = buildRows(state.records, []);
	const at = new Map(journal.entries.map((e, i) => [e.id, i]));
	return {
		journal,
		state,
		rows,
		at,
		plan: collapsePlan(rows, { live: false }),
	};
}

test("#665: the turn's answer is row 1196, not the post-dispose reply at 1229", () => {
	const { state, rows, at } = operatorRun();
	const closing = [...closingAnswerIds(state.records)].map((id) => at.get(id));
	assert.deepEqual(closing, [1196], "the caption belongs to the real answer");
	assert.deepEqual(
		rows.filter((r) => r.closesTurn).map((r) => at.get(r.record.id)),
		[1196],
	);
	assert.equal(at.get(runsOf(rows)[0].closingAnswerId), 1196);
});

test("#665: the answer is never hidden behind the bar", () => {
	const { plan, at } = operatorRun();
	const hidden = new Set(plan.runs[0].hidden.map((r) => at.get(r.record.id)));
	assert.equal(
		hidden.has(1196),
		false,
		"the answer stays mounted while collapsed",
	);
	assert.equal(
		hidden.has(1229),
		false,
		"and so does the run's LAST close (V2): the post-dispose reply is the last word",
	);
	/*
	 * THE BAR'S CONTENTS, not only its existence (agent review round 1, finding 4):
	 * `hidden.length > 0` keeps passing if a later widening of the visible set eats
	 * the follow-up's own bar down to one row. The follow-up's span is the run's
	 * LAST segment, and its `segmentIds` are exactly the rows that bar stands in
	 * for - the post-answer receipts and the calls they prompted.
	 */
	const followUps = plan.runs[0].segments.filter((s) => s.afterAnswer);
	assert.equal(
		followUps.at(-1)?.afterAnswer,
		true,
		"the last bar is the follow-up's",
	);
	/*
	 * Paintable mid-turn assistant narration (`entry-001208`, `entry-001211`,
	 * `entry-001214`, `entry-001223`, `entry-001226`) stays visible inline and
	 * splits tool groups cleanly around it, while every follow-up tool call still
	 * condenses into its own bar and the two post-answer peer receipts stay in
	 * their own compact internal episode above notice `entry-001206`.
	 */
	assert.deepEqual(
		followUps.map((s) => s.segmentIds),
		[
			["entry-001203", "entry-001204"],
			["tool:call-1208-0"],
			["tool:call-1211-0"],
			["tool:call-1214-0", "tool:call-1217-0", "tool:call-1220-0"],
			["tool:call-1223-0"],
			["tool:call-1226-0", "tool:call-1226-1"],
		],
		"the follow-up tool work condenses around visible narration rows, row for row",
	);
});

test("#665: the turn's action count is the turn's own, not the reply's work folded in", () => {
	const { plan } = operatorRun();
	assert.equal(
		plan.runs[0].facts.actions,
		415,
		"415 through the answer; 8 more are the follow-up's",
	);
});

test("#665: a pinned row between two hidden spans does not sit after a bar that precedes it", () => {
	const { plan, rows, at } = operatorRun();
	const order = [];
	const hidden = new Set(plan.runs[0].hidden.map((r) => r.record.id));
	// The slots a bar-per-span walk produces, from the model's hidden rows and the
	// rows that stay: the first hidden row of each contiguous span names its bar.
	let previousHidden = false;
	for (const row of rows) {
		const isHidden = hidden.has(row.record.id);
		if (isHidden && !previousHidden) order.push(`bar@${at.get(row.record.id)}`);
		if (!isHidden && row.record.kind === "compaction")
			order.push(`compaction@${at.get(row.record.id)}`);
		previousHidden = isHidden;
	}
	const bars = plan.runs[0].segments?.length ?? 1;
	assert.equal(
		order.filter((o) => o.startsWith("bar")).length,
		bars,
		"one bar per contiguous hidden span: the model must emit as many segments as there are spans",
	);
});

/* -------------- the quiet turn: the close, the gate, the group (S2) ------------- */

/*
 * THE QUIET CLOSE (design §5, rev 2). Core persists `no_reply` as two ordinary
 * tool rows; this side's job is structural: the settled call CLOSES its cycle
 * (the tail settles, the span condenses), it never becomes the elected answer
 * (nothing may caption, stamp or foot a message the reader was never handed),
 * and the row itself paints nothing. The group fold rides the same rows - see
 * `QuietGroup` for the shape and the shared parity fixture below for the
 * cross-client contract.
 */

const quiet = (id, extra = {}) =>
	tool(id, { toolName: "no_reply", phase: "done", ...extra }, "trace");
const peerRow = (id, extra = {}) =>
	row(
		id,
		"peer",
		{
			body: "peer",
			sender: {
				pid: "",
				conversationName: "",
				cwd: "",
				sessionId: "",
				modelLabel: "",
			},
			...extra,
		},
		"trace",
	);

test("the R1 pin: a settled quiet close anchors the bar, and the bar carries the turn - no answer, no stamp, no foot", () => {
	const rows = [
		user("u1"),
		peerRow("p1"),
		tool("t1", { durationS: 3 }, "trace"),
		quiet("q1"),
	];
	const [plan] = planOf(rows).runs;
	assert.equal(
		plan.run.quietCloseId,
		"q1",
		"the run carries the quiet close as its own anchor",
	);
	assert.equal(
		plan.run.closingAnswerId,
		null,
		"and carries it nowhere near the answer: no caption, no stamp, no foot",
	);
	assert.equal(plan.answerId, null, "nothing is elected");
	const [seg] = plan.segments;
	assert.equal(seg.collapsed, true, "the bar is present");
	assert.deepEqual(
		seg.segmentIds,
		["p1", "t1", "q1"],
		"the quiet row hides inside its own bar",
	);
	assert.equal(seg.completed, true, "the completed mark is the bar's");
	assert.equal(
		seg.facts.actions,
		1,
		"actions=1: only the work tool - the quiet call is excluded",
	);
	assert.equal(seg.facts.durationS, 3);
	assert.equal(seg.stampTs, null, "no stamp");
	assert.equal(
		seg.label,
		"Peer message",
		"below the group minimum the opener's own label survives",
	);
	const built = buildRows(
		rows.map((r) => r.record),
		[],
	);
	assert.equal(
		built.some((r) => r.closesTurn),
		false,
		"no row carries closesTurn, so no caption and no foot exist anywhere",
	);
});

test("the gate's third anchor: a head-cut quiet run still condenses, on quietCloseId and not on a fake answer", () => {
	const rows = [peerRow("p1"), tool("t1", {}, "trace"), quiet("q1")];
	const [plan] = planOf(rows, true).runs;
	assert.equal(plan.run.opensWithUserRow, false, "the head is cut");
	assert.equal(plan.run.closingAnswerId, null);
	assert.equal(plan.run.quietCloseId, "q1");
	assert.equal(
		plan.collapses,
		true,
		"without the third anchor this run would refuse to build a bar",
	);
	const [seg] = plan.segments;
	assert.equal(seg.collapsed, true);
	assert.equal(seg.completed, true);
	assert.equal(
		seg.facts.partial,
		true,
		"head-cut: the count is a minimum and the bar says so",
	);
	assert.equal(seg.facts.durationS, null, "and no duration is fabricated");
});

test("a quiet close settles the tail; the earlier answer is neither swallowed nor re-elected", () => {
	/*
	 * `U A1(stop) P T Q`: the first close was already handed over, so the quiet
	 * tail must elect NOTHING - re-electing A1 would label the run's end with an
	 * earlier answer (the same shape a textless tail has always had).
	 */
	const rows = [
		user("u1"),
		answer("a1"),
		peerRow("p1"),
		tool("t1", {}, "trace"),
		quiet("q1"),
	];
	const [plan] = planOf(rows).runs;
	assert.equal(plan.answerId, null, "no answer is elected for the run");
	assert.deepEqual(
		plan.segments.map((s) => s.segmentIds),
		[["p1", "t1", "q1"]],
		"the peer span condenses as one bar",
	);
	assert.equal(plan.segments[0].collapsed, true);
	assert.equal(
		plan.hidden.some((r) => r.record.id === "a1"),
		false,
		"the earlier answer stays visible; the bar never takes it",
	);
});

test("a live receipt appended after a quiet close lumps when close (<= 5m), opens a fresh live bar when separated (> 5m), and folds back into a quiet group once settled", () => {
	const settled = [
		user("u1", { ts: TS - 60_000 }),
		peerRow("p1", { ts: TS }),
		tool("t1", { ts: TS + 2_000, durationS: 2 }, "trace"),
		quiet("q1", { ts: TS + 3_000 }),
	];
	const before = planOf(settled, true).runs[0];
	assert.equal(before.segments[0].collapsed, true, "settled: the bar draws");
	assert.equal(before.segments[0].key, "qg:p1");

	// Close live receipt (30s later <= 5m): lumps into ONE bar under the same key
	// `qg:p1` with honest `activeElapsedBaseS` and tail-scoped `activeStartedAtMs`.
	const closeLive = planOf(
		[...settled, peerRow("p2-close", { ts: TS + 33_000 })],
		true,
	).runs[0];
	assert.equal(closeLive.segments.length, 1, "close live receipt lumps in");
	assert.equal(closeLive.segments[0].key, "qg:p1");
	assert.equal(closeLive.segments[0].active, true);
	assert.equal(closeLive.segments[0].facts.activeElapsedBaseS, 2);
	assert.equal(closeLive.segments[0].facts.activeStartedAtMs, TS + 33_000);

	/*
	 * While a time-separated `p2` (3h later > 5m) is LIVE, separating it from the
	 * already-settled `[p1, t1, q1]` invocation keeps `p1`'s settled bar intact
	 * under its stable key `qg:p1` while giving the new invocation its own fresh
	 * active bar `qg:p2` so its elapsed clock and intents never mix with `p1`.
	 */
	const LATER = TS + 3 * 3600_000;
	const EVEN_LATER = LATER + 3 * 3600_000;
	const afterLive = planOf([...settled, peerRow("p2", { ts: LATER })], true)
		.runs[0];
	assert.equal(afterLive.segments.length, 2);
	assert.equal(
		afterLive.segments[0].collapsed,
		true,
		"settled prefix stays a bar",
	);
	assert.equal(
		afterLive.segments[0].active,
		false,
		"settled prefix stays inactive",
	);
	assert.equal(
		afterLive.segments[0].key,
		"qg:p1",
		"settled prefix keeps stable key",
	);
	assert.equal(
		afterLive.segments[1].collapsed,
		true,
		"live tail is its own bar",
	);
	assert.equal(afterLive.segments[1].active, true, "live tail is active");
	assert.equal(afterLive.segments[1].key, "qg:p2");
	/*
	 * Once `p2` closes quietly and settles, both quiet invocations merge back
	 * into ONE `QuietGroup` bar under the same stable key `qg:p1`.
	 */
	const settledGroup = planOf(
		[
			...settled,
			peerRow("p2", { ts: LATER }),
			quiet("q2", { ts: LATER + 2_000 }),
		],
		false,
	).runs[0];
	assert.equal(
		settledGroup.segments.length,
		1,
		"settled quiet invocations merge into one group",
	);
	assert.equal(settledGroup.segments[0].key, "qg:p1", "the key never moves");
	assert.equal(settledGroup.segments[0].facts.group?.count, 2);
	assert.equal(settledGroup.segments[0].label, "Peer messages");
	/*
	 * When a third receipt `p3` arrives live 3h later, the settled 2-receipt
	 * prefix keeps its `QuietGroup` (`Peer messages`, count 2, key `qg:p1`) while
	 * live `p3` renders its own active bar (`qg:p3`).
	 */
	const grownLive = planOf(
		[
			...settled,
			peerRow("p2", { ts: LATER }),
			quiet("q2", { ts: LATER + 2_000 }),
			peerRow("p3", { ts: EVEN_LATER }),
		],
		true,
	).runs[0];
	assert.equal(grownLive.segments.length, 2);
	assert.equal(
		grownLive.segments[0].key,
		"qg:p1",
		"prefix group keeps stable key",
	);
	assert.equal(grownLive.segments[0].active, false);
	assert.equal(grownLive.segments[0].facts.group?.count, 2);
	assert.equal(grownLive.segments[0].label, "Peer messages");
	assert.equal(grownLive.segments[1].key, "qg:p3");
	assert.equal(grownLive.segments[1].active, true);
	assert.equal(grownLive.segments[1].label, "Peer message");
});

test("a receipt-origin live group compacts before settlement without changing shared group facts", () => {
	/* Live receipt presentation is origin-based; QuietGroup still counts >=2. */
	const opening = [user("u1"), answer("a1", { stopReason: "stop" })];
	const live = [
		row("w1", "wake", { text: "a wake delivery" }, "trace"),
		peerRow("p1"),
		tool("t1", {}, "trace"),
		tool("t2", {}, "trace"),
	];
	const running = planOf([...opening, ...live], true).runs[0];
	assert.equal(
		running.segments.length,
		1,
		"one span over the receipts and their calls",
	);
	assert.equal(
		running.segments[0].collapsed,
		true,
		"positive internal origin: settlement is not needed for compact presentation",
	);
	assert.equal(
		running.segments[0].facts.group?.count,
		2,
		"and it is already a group on paper",
	);
	const settled = planOf([...opening, ...live, quiet("q1")], true).runs[0];
	assert.equal(
		settled.segments[0].collapsed,
		true,
		"a close inside: the bar takes over",
	);
	const grown = planOf([...opening, ...live, quiet("q1"), peerRow("p2")], true)
		.runs[0];
	assert.equal(
		grown.segments[0].collapsed,
		true,
		"and stays one line while it grows",
	);
});

test("F3: the below-minimum span and the group it grows into carry the SAME key", () => {
	/*
	 * The operator's no-re-jitter requirement, at the transition the design round
	 * flagged: `[peer][tool][quiet]` is a bar long before it is a group, and the
	 * second receipt must not rename it - a key jump (`seg:` -> `qg:`) would drop
	 * the reader's stored expansion (the bar re-collapses under them) and re-fire
	 * the settle announcement for the same bar.
	 */
	const settled = [
		user("u1"),
		peerRow("p1"),
		tool("t1", {}, "trace"),
		quiet("q1"),
	];
	const single = planOf(settled).runs[0];
	const group = planOf([...settled, peerRow("p2")], false).runs[0];
	assert.equal(
		single.segments[0].key,
		"qg:p1",
		"the pre-group span is already named for its first receipt",
	);
	assert.equal(group.segments[0].key, "qg:p1", "and the group keeps that name");
	assert.equal(single.segments[0].collapsed, true);
	assert.equal(group.segments[0].collapsed, true);
	assert.equal(group.segments[0].facts.group?.count, 2);
	// The scanner entry names the same key from the same row:
	const scanned = quietGroupsOf(
		[...settled, peerRow("p2")].map((r) => r.record),
	);
	assert.equal(scanned[0].key, group.segments[0].key);
});

test("F1: compaction rolls into ordinary tool groups while quietGroupsOf still splits quiet groups at compaction", () => {
	const rows = [
		user("u1"),
		peerRow("p1"),
		peerRow("p2"),
		row("c1", "compaction", { text: "Context compacted", before: 41_000 }),
		peerRow("p3"),
		peerRow("p4"),
	];
	const plan = planOf(rows).runs[0];
	assert.deepEqual(
		plan.segments.map((s) => s.key),
		["qg:p1"],
		"mid-turn compaction rolls up inside the single collapsed span instead of splitting it",
	);
	assert.deepEqual(
		plan.segments.map((s) => s.collapsed),
		[true],
	);
	const scanned = quietGroupsOf(rows.map((r) => r.record));
	assert.deepEqual(
		scanned.map((g) => g.key),
		["qg:p1", "qg:p3"],
		"the scanner keeps compaction as a quiet-group splitter for quiet-groups parity",
	);
	assert.deepEqual(
		scanned.map((g) => g.rowIds),
		[
			["p1", "p2"],
			["p3", "p4"],
		],
		"quietGroupsOf membership stays aligned with quiet-groups.parity.json",
	);
});

test("facts freeze when the group closes, and the open tail may grow (the latch, design §5)", () => {
	const closedBefore = quietGroupsOf(
		[peerRow("p1"), peerRow("p2"), user("u1")].map((r) => r.record),
	);
	assert.equal(closedBefore[0].open, false, "a later visible row closes it");
	const closedAfter = quietGroupsOf(
		[
			peerRow("p1"),
			peerRow("p2"),
			user("u1"),
			peerRow("p3"),
			peerRow("p4"),
		].map((r) => r.record),
	);
	assert.equal(closedAfter.length, 2, "the new receipts form their own group");
	assert.deepEqual(
		closedAfter[0],
		closedBefore[0],
		"the closed group is byte-identical after the append",
	);
	const openBefore = quietGroupsOf(
		[peerRow("p3"), peerRow("p4")].map((r) => r.record),
	);
	assert.equal(openBefore[0].open, true, "the tail group is open");
	const openAfter = quietGroupsOf(
		[peerRow("p3"), peerRow("p4"), peerRow("p5")].map((r) => r.record),
	);
	assert.equal(openAfter[0].key, "qg:p3", "the key never moves while it grows");
	assert.equal(
		openAfter[0].count,
		3,
		"the open tail group may increase its count",
	);
});

/* ------------------- the shared parity fixture (design §5) ------------------- */

/*
 * The fixture is the CROSS-CLIENT contract (see its own header): the native,
 * relay-web and TUI slices copy it and check their derivation against the same
 * cases. Here it is checked against the UI's own entry points - the whole-list
 * scanner for the definition, and the segment-level lookup for the span cases
 * (head-cut times and the "a bar states a whole group, never a fragment" rule).
 */
const QUIET_GROUPS_PARITY = JSON.parse(
	readFileSync(
		new URL("./fixtures/quiet-groups.parity.json", import.meta.url),
		"utf8",
	),
);

/** A fixture row, expanded to the fields the group vocabulary reads. */
const fixtureRecord = (row) => {
	switch (row.kind) {
		case "user":
			return { kind: "user", id: row.id, ts: row.ts, text: row.text ?? "hi" };
		case "peer":
			return {
				kind: "peer",
				id: row.id,
				ts: row.ts,
				body: row.body ?? "peer",
				sender: {
					pid: "",
					conversationName: "",
					cwd: "",
					sessionId: "",
					modelLabel: "",
					...(row.sender ?? {}),
				},
			};
		case "wake":
			return { kind: "wake", id: row.id, ts: row.ts, text: row.text ?? "wake" };
		case "custom":
			return {
				kind: "custom",
				id: row.id,
				ts: row.ts,
				customType: row.customType,
				text: row.text ?? "",
				level: row.level ?? "info",
				/*
				 * A CUSTOM ROW'S durable hub shape: a fixture case that means a
				 * reply-requesting or steered delivery states it the way the reducer
				 * holds it (`receipt: {expectsReply, steer}`), which is the fact
				 * `quietGroupClauseFacts` reads.
				 */
				...(row.receipt ? { receipt: row.receipt } : {}),
			};
		case "tool":
			return {
				kind: "tool",
				id: row.id,
				ts: row.ts,
				toolName: row.toolName,
				phase: row.phase ?? "done",
				isError: row.isError ?? false,
				stopped: false,
				neverSent: false,
				notRunReason: null,
				durationS: row.durationS ?? null,
			};
		case "assistant":
			return {
				kind: "assistant",
				id: row.id,
				ts: row.ts,
				text: row.text ?? "text",
				streaming: false,
				stopReason: row.stopReason ?? "stop",
			};
		case "notice":
			return {
				kind: "notice",
				id: row.id,
				ts: row.ts,
				text: row.text ?? "notice",
				level: row.level ?? "info",
				complete: row.complete ?? false,
			};
		case "compaction":
			return {
				kind: "compaction",
				id: row.id,
				ts: row.ts,
				text: row.text ?? "Context compacted",
				before: row.before ?? 41_000,
			};
		default:
			throw new Error(`unhandled fixture row kind: ${row.kind}`);
	}
};

test("the quiet-group derivation matches the shared parity fixture, case by case", () => {
	for (const entry of QUIET_GROUPS_PARITY.cases) {
		const records = entry.rows.map(fixtureRecord);
		const actual = entry.span
			? quietGroupOfSegment(
					records,
					{ from: entry.span[0], to: entry.span[1] },
					{
						spanHeadLoaded: entry.spanHeadLoaded ?? true,
						open: entry.open,
					},
				)
			: quietGroupsOf(records);
		/*
		 * THE CLAUSE FACTS ARE COMPARED SEPARATELY, and the group comparison
		 * projects them out. `expected` embeds `clauseFacts` because the fixture is
		 * one file for every client, while the derivation returns a group; comparing
		 * the two objects whole would mean the derivation minting a field no
		 * renderer reads. Pinning the facts on their own is what catches the drift
		 * that started this file: the counts matched while one client stated the
		 * work clause and the other did not.
		 */
		const withoutClauses = (value) => {
			if (Array.isArray(value)) return value.map(withoutClauses);
			if (typeof value !== "object" || value === null) return value;
			const { clauseFacts: _clauseFacts, ...rest } = value;
			return rest;
		};
		assert.deepEqual(
			withoutClauses(actual),
			withoutClauses(entry.expected),
			entry.name,
		);
		const groups = Array.isArray(actual)
			? actual
			: actual === null
				? []
				: [actual];
		const wants = Array.isArray(entry.expected)
			? entry.expected.map((group) => group.clauseFacts)
			: entry.expected === null
				? []
				: [entry.expected.clauseFacts];
		/*
		 * `partial` is the head-cut read, which the fixture states with
		 * `spanHeadLoaded: false` - the same clause the bar's count label makes
		 * (`N+`) - so the facts pin the minimum marker too.
		 */
		assert.deepEqual(
			groups.map((group) =>
				quietGroupClauseFacts(group, {
					partial: entry.spanHeadLoaded === false,
				}),
			),
			wants,
			`${entry.name} (clause facts)`,
		);
	}
});

/* ------------- the open frame's facts (C1, lane U1) ------------- */

/*
 * WHAT THESE PIN. The operator's headline complaint is that a long turn's bar
 * paints a fragment and then re-condenses as the align walk pulls the head in -
 * `30 actions` at open, `Took 2h23m · 423 actions` thirteen pages later (PR
 * #702's body). The server's per-run facts make the bar exact on the frame it
 * is first seen. Three properties have to hold for that to be a fix rather than
 * a second opinion about the same turn:
 *
 *  1. the facts reach the HEAD-CUT span, and only it - a run whose head is
 *     loaded is already exact, and the server's total covers rows the turn's
 *     own figures deliberately exclude (a follow-up after the answer);
 *  2. the ladder still sums (design D1): bars over a run that a pinned row
 *     splits must still add up to the turn's figure, which is why the cut span
 *     takes the run's total MINUS its siblings' own work;
 *  3. `complete: false` keeps the `+`, because a count the index could not
 *     compute exactly must never read as exact.
 *
 * The adapter's own rules (`runs_state`, `settled`, the attested start) are
 * pinned beside them, because they are what decides whether ANY of this
 * happens: `building`, `unsupported` and an absent `runs` are one fact, and a
 * peer's conversation must be indistinguishable from an old backend here.
 */

/** A fact as the model takes it, so a fixture states only what it is about. */
const fact = (actions, workedSeconds, extra = {}) => ({
	actions,
	workedSeconds,
	failed: 0,
	complete: true,
	/*
	 * NULL BY DEFAULT, and that is the honest default for these fixtures: a run
	 * whose opening user row the wire did not name is a fragment to the model the
	 * moment its span opens at a user row (see `headLoadedIsTheRunsOwn`). A test
	 * about a HEADED run therefore has to name the opener it means.
	 */
	openingUserId: null,
	/*
	 * The re-key identity and the cross-session split (agent review round 1, F2
	 * and F3). NULL is "the wire said nothing": the model refuses a fact it cannot
	 * split when the reader hides cross-session rows, and treats an un-named
	 * closing answer as "no stable identity to find this run by".
	 */
	closingAnswerId: null,
	crossSessionActions: null,
	crossSessionWorkedSeconds: null,
	...extra,
});

test("v2 contained scope: a head-cut run's bar states the RUN's figures, not the loaded fragment (the operator's `423 actions`)", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [
		tool("t1", { durationS: 20 }),
		tool("t2", { durationS: 30 }),
		answer("a1"),
	];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(423, 8639, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("v2 contained scope: a fact that the index could not compute exactly keeps the bar's `+`", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [tool("t1", { durationS: 4 }), answer("a1")];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(9, 40, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("v2 contained scope: the bars still sum to the turn: a pinned row splitting a head-cut run, with facts (D1)", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [
		tool("t1", { durationS: 20 }),
		row("cmp-v2", "compaction", { text: "Compacted" }),
		tool("t2", { durationS: 30 }),
		tool("t3", { durationS: 40 }),
		answer("a1"),
	];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(423, 1000, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("facts never reach a run whose head is loaded: the rows in hand are already exact", () => {
	/*
	 * THE SCOPE OF THE WHOLE MECHANISM. A fact is the RUN's total, and the
	 * client's run-level figures are the TURN's - through the answer, excluding
	 * whatever followed it (#665 pinned that separation). So a headed run must
	 * keep the figures its own rows give, or a bar would start counting the
	 * follow-up's calls. The fact here is deliberately absurd: nothing about it
	 * may move.
	 */
	const rows = [
		user("u1", { ts: TS }),
		tool("t1", { ts: TS + 1, durationS: 20 }),
		answer("a1", { ts: TS + 5_000 }),
	];
	const plain = planOf(rows).runs[0];
	const withFacts = collapsePlan(rows, {
		live: false,
		runFacts: new Map([["a1", fact(999, 9_999, { openingUserId: "u1" })]]),
	}).runs[0];
	assert.deepEqual(
		withFacts.facts,
		plain.facts,
		"the turn's figures are untouched",
	);
	assert.deepEqual(
		withFacts.segments.map((segment) => segment.facts),
		plain.segments.map((segment) => segment.facts),
		"and so is every bar",
	);
});

test("v2 contained scope: alignWalkRunKeyConfirmed: a run whose bar TOOK the facts retires the walk", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [tool("t1", { durationS: 2 }), answer("a1")];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(99, 90, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("openFrameFacts: only `ready` carries facts, and only a SETTLED run's are readable", () => {
	const page = (extra) => ({
		entries: [{ id: "u1", ts: 100, type: "message", payload: {} }],
		has_more: true,
		cursor_missing: false,
		...extra,
	});
	const settled = {
		run_key: "a1",
		opening_user_id: "u1",
		closing_answer_id: "a1",
		settled: true,
		outcome: "complete",
		action_count: 12,
		failed_count: 1,
		worked_seconds: 90,
		started_ts: 100,
		ended_ts: 190,
		complete: true,
	};
	/*
	 * The ladder of "no facts": every one of these is the SAME behaviour for a
	 * reader (today's page, today's condensation, the align walk included), and
	 * `unsupported` - what a peer's conversation answers - must be treated
	 * exactly like the field being absent.
	 */
	for (const runsState of [
		"building",
		"unavailable",
		"unsupported",
		undefined,
	]) {
		assert.equal(
			openFrameFacts(page({ runs_state: runsState, runs: [settled] })),
			null,
			`${runsState} is not facts`,
		);
	}
	assert.equal(
		openFrameFacts(page({ runs_state: "ready" })),
		null,
		"no runs, no facts",
	);
	assert.equal(
		openFrameFacts(page({ runs_state: "ready", runs: [] })),
		null,
		"an empty list is not facts either",
	);
	const ready = openFrameFacts(
		page({ runs_state: "ready", runs: [settled], head_cut: true }),
	);
	assert.ok(ready, "a settled run on a ready page is readable");
	assert.deepEqual(ready.runs.get("a1"), {
		actions: 12,
		workedSeconds: 90,
		failed: 1,
		complete: true,
		/*
		 * Carried through for the model's own use (clarity 2's rule), and the same
		 * fact answers to all three ids the contract names - which is what the
		 * assertion below the loop is about.
		 */
		openingUserId: "u1",
		closingAnswerId: "a1",
		crossSessionActions: null,
		crossSessionWorkedSeconds: null,
	});
	assert.equal(
		ready.runs.get("u1"),
		ready.runs.get("a1"),
		"and the same fact is reachable by the run's opening user row",
	);
	/*
	 * A live tail carries `settled: false` and no counts: a number taken
	 * mid-turn is one the client would have to correct after the paint, which is
	 * the change this contract exists to remove.
	 */
	const live = {
		run_key: "a2",
		opening_user_id: "u2",
		closing_answer_id: null,
		settled: false,
	};
	assert.equal(
		openFrameFacts(page({ runs_state: "ready", runs: [live] })),
		null,
		"an unsettled run is no facts at all",
	);
	/*
	 * And a fact this build cannot read whole is not a zero: a settled run with
	 * no `action_count` is dropped rather than read as `0 actions`.
	 */
	const noCount = { ...settled, run_key: "a3", action_count: null };
	assert.deepEqual(
		openFrameFacts(page({ runs_state: "ready", runs: [noCount] })),
		null,
		"a missing count is not an exact zero",
	);
	const mixed = openFrameFacts(
		page({ runs_state: "ready", runs: [noCount, live, settled] }),
	);
	assert.deepEqual(
		[...mixed.runs.keys()].sort(),
		["a1", "u1"],
		"the readable run still lands - under its key AND its opening user row (the aliases)",
	);
});

test("openFrameAttestedStart: only a page that BEGINS at a run's opening user row attests a start", () => {
	const entries = [
		{ id: "u1", ts: 100, type: "message", payload: {} },
		{ id: "t1", ts: 101, type: "message", payload: {} },
	];
	const run = (extra = {}) => ({
		run_key: "a1",
		opening_user_id: "u1",
		closing_answer_id: "a1",
		settled: true,
		...extra,
	});
	const page = (extra) => ({
		entries,
		has_more: true,
		cursor_missing: false,
		runs_state: "ready",
		runs: [run()],
		...extra,
	});
	assert.deepEqual(
		openFrameAttestedStart(page()),
		{ id: "u1", tsMs: 100_000 },
		"the page's first row IS the oldest run's opening user row",
	);
	/*
	 * The three ways the attestation is refused, each one a page whose start
	 * says nothing about where its own span begins - and the caller's
	 * reconciliation arm must fall back to the walk on every one of them.
	 */
	assert.equal(
		openFrameAttestedStart(page({ head_cut: true })),
		null,
		"a cap-refused extension: the page is the plain tail",
	);
	assert.equal(
		openFrameAttestedStart(
			page({ runs: [run({ opening_user_id: "somewhere-else" })] }),
		),
		null,
		"a run opening off a row this page does not begin with",
	);
	assert.equal(
		openFrameAttestedStart(page({ runs: [run({ opening_user_id: null })] })),
		null,
		"a run that opens off a non-user row attests nothing",
	);
	assert.equal(
		openFrameAttestedStart(page({ runs_state: "building" })),
		null,
		"no facts, no attestation",
	);
	assert.equal(
		openFrameAttestedStart(
			page({ entries: [{ id: "u1", ts: 0, type: "message", payload: {} }] }),
		),
		null,
		"a page with no instant cannot place anything older than itself",
	);
	assert.equal(
		openFrameAttestedStart(page({ entries: [] })),
		null,
		"and neither can an empty page",
	);
});

test("openFrameCoversHeld: a held row INSIDE an attested span is covered; anything outside it is not", () => {
	/*
	 * THE ARM'S WHOLE SAFETY IS ITS TWO STRICT BOUNDS, so each is asserted in
	 * both directions. The page: rows at 100s..110s, the oldest run's opening
	 * user row first, so the facts attest where the page begins.
	 */
	const entries = [
		{ id: "u1", ts: 100, type: "message", payload: {} },
		{ id: "t1", ts: 105, type: "message", payload: {} },
		{ id: "a1", ts: 110, type: "message", payload: {} },
	];
	const page = (extra = {}) => ({
		entries,
		has_more: true,
		cursor_missing: false,
		runs_state: "ready",
		runs: [
			{
				run_key: "a1",
				opening_user_id: "u1",
				closing_answer_id: "a1",
				settled: true,
			},
		],
		...extra,
	});
	const carried = new Set(["u1", "t1", "a1"]);
	const held = (pairs) => new Map(pairs);
	const ms = (seconds) => seconds * 1000;

	assert.equal(
		openFrameCoversHeld(page(), held([["t9", ms(106)]]), carried),
		true,
		"a row inside the page's span is covered even though the page does not carry its id",
	);
	assert.equal(
		openFrameCoversHeld(page(), held([["t9", ms(100)]]), carried),
		false,
		"a row AT the attested start is the #876 seam - same second, unknowable order",
	);
	assert.equal(
		openFrameCoversHeld(page(), held([["t9", ms(99)]]), carried),
		false,
		"a block behind the page walks: #883's guarantee",
	);
	assert.equal(
		openFrameCoversHeld(page(), held([["t9", ms(110)]]), carried),
		false,
		"a row AT the page's newest entry is a cut-at-a-cursor page's blind spot (#876)",
	);
	assert.equal(
		openFrameCoversHeld(page(), held([["t9", ms(140)]]), carried),
		false,
		"and a row above it is the live tail, where rows journaled in between can be missing",
	);
	assert.equal(
		openFrameCoversHeld(page(), held([["u1", ms(100)]]), carried),
		true,
		"a row the page CARRIES needs no placement at all - the overlap proof",
	);
	assert.equal(
		openFrameCoversHeld(page(), held([["t9", ms(106)]]), new Set()),
		true,
		"the carried set is the caller's mapping and an id it does not name is placed by the clock",
	);
	/*
	 * Every way the page can attest nothing. Each must answer false, because the
	 * caller's alternative is the walk and a page it cannot place must not stand
	 * one down.
	 */
	assert.equal(
		openFrameCoversHeld(
			page({ head_cut: true }),
			held([["t9", ms(106)]]),
			carried,
		),
		false,
	);
	assert.equal(
		openFrameCoversHeld(
			page({ runs_state: "building" }),
			held([["t9", ms(106)]]),
			carried,
		),
		false,
	);
	assert.equal(
		openFrameCoversHeld(page({ runs: [] }), held([["t9", ms(106)]]), carried),
		false,
	);
	assert.equal(
		openFrameCoversHeld(null, held([["t9", ms(106)]]), carried),
		false,
	);
	assert.equal(
		openFrameCoversHeld(
			page({
				runs: [
					{
						run_key: "a1",
						opening_user_id: "u2",
						closing_answer_id: "a1",
						settled: true,
					},
				],
			}),
			held([["t9", ms(106)]]),
			carried,
		),
		false,
		"a start the facts do not attest is no start",
	);
});

/* --------- the two contract clarifications the core lane added ---------- */

/*
 * `docs/DESKTOP_API.md` states two consequences of the cut that a client gets
 * wrong if it reads `head_cut` as "this page is incomplete" and `!head_cut` as
 * "this page is whole". Both are asserted through the shipped adapter, so the
 * rule is exercised by the same reading of the wire the app performs.
 */

test("v2 contained scope: clarity 1: a `head_cut` page whose facts cover the run is the FINAL layout, and the fact answers to any of the three ids", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [
		tool("t1", { durationS: 2 }),
		tool("t2", { durationS: 3 }),
		answer("a1"),
	];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(423, 8639, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("v2 contained scope: clarity 2: a page that begins at a STEER still states the run's whole figures", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [
		user("steer-v2", { role: "steer" }),
		tool("t1", { durationS: 2 }),
		answer("a1"),
	];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(50, 3600, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
/* ===================================================================== *
 * AGENT REVIEW ROUND 1 (`#925`): the three findings the model owns.
 *
 * F2 - the facts count rows the reader HIDES (`send`, peer receipts) when
 *      `hide_cross_session` is on, so a subtraction from the server's total put
 *      them back into the bar. F3 - the fact was looked up by the run's LIVE
 *      key, so a follow-up after the answer re-keyed the run and the bar fell
 *      back to a fragment, arming the post-paint walk. F4 - the attested start
 *      read `runs[0]`, which the core publishes ONE RUN EARLY on purpose.
 * ===================================================================== */

test("v2 contained scope: a fact is corrected by the rows that arrived after its page - and only those (B2)", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [
		tool("t1", { durationS: 2 }),
		tool("tool:appended", { durationS: 3 }),
		answer("a1"),
	];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(33, 60, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("v2 contained scope: a SERVED page with its own facts and identity adds nothing (B3)", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [tool("tool:served", { durationS: 3 }), answer("a1")];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(9, 24, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("v2 contained scope: a fact is split by the hidden cross-session work, or refused (F2)", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [
		tool("t1", { durationS: 20 }),
		tool("t2", { durationS: 30 }),
		answer("a1"),
	];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(3, 70, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("v2 contained scope: a woken run states the wire's own totals, and its re-key keeps the fact (F3, B1)", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [
		tool("t1", { durationS: 10 }),
		answer("a1"),
		row("w1", "wake", { text: "Synthetic wake" }),
		tool("t2", { durationS: 5 }),
		tool("t3", { durationS: 5 }),
	];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(33, 63, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("v2 contained scope: a figure below the rows the bar itself hides keeps its `+` (M2)", () => {
	// The old wire-remainder assertion described absent rows as disclosure
	// children. Keep its upstream stimulus; direct population is authoritative.
	const rows = [
		tool("t1", { durationS: 10 }),
		tool("t2", { durationS: 10 }),
		tool("t3", { durationS: 10 }),
		answer("a1"),
	];
	const plan = collapsePlan(rows, {
		live: false,
		runFacts: new Map([
			[
				"a1",
				fact(1, 40, {
					openingUserId: "offpage-user",
					closingAnswerId: "a1",
					crossSessionActions: 1,
					crossSessionWorkedSeconds: 10,
				}),
			],
		]),
	});
	for (const run of plan.runs) {
		assert.equal(
			run.factApplied,
			false,
			"no aggregate was used by a disclosure",
		);
		for (const segment of run.segments) {
			const direct = segment.rows.filter(
				(r) => r.record.kind === "tool" && r.record.toolName !== "no_reply",
			);
			assert.equal(
				segment.facts.actions,
				direct.length,
				"counts only what expansion contains",
			);
			if (segment.facts.partial)
				assert.equal(
					segment.facts.durationS,
					null,
					"no parent duration on a head-cut span",
				);
		}
	}
});
test("openFrameAttestedStart finds the run the page BEGINS in, one run early or not (F4)", () => {
	/*
	 * THE CORE'S OWN SHAPE. `publish_runs` starts one run early on purpose
	 * (`test_publish_runs_starts_one_run_early_so_a_straddle_is_covered`,
	 * `open_frame.py`): `runs[0]` is the run BEFORE the page, because the page's
	 * window can begin inside it and a reader that knew only the runs starting on
	 * the page would have nowhere to hang that straddle. Reading `runs[0]` here
	 * made the reconciliation arm unreachable against the real backend - the
	 * failure is safe, but the arm never fired.
	 */
	const entries = [
		{ id: "u2", ts: 200, type: "message", payload: {} },
		{ id: "t1", ts: 201, type: "tool", payload: {} },
	];
	const runs = [
		{
			run_key: "a0",
			opening_user_id: "u1",
			closing_answer_id: "a0",
			settled: true,
			action_count: 1,
		},
		{
			run_key: "a2",
			opening_user_id: "u2",
			closing_answer_id: "a2",
			settled: true,
			action_count: 1,
		},
	];
	const early = openFrameAttestedStart({
		entries,
		runs,
		runs_state: "ready",
		head_cut: false,
		has_more: true,
		cursor_missing: false,
	});
	assert.deepEqual(
		early,
		{ id: "u2", tsMs: 200_000 },
		"the run whose opening row is the page's first entry, not the one before it",
	);
	/*
	 * The exact-window shape (what the bench's stub served) attests the same
	 * start, so both readings of the wire agree - and a page whose first entry is
	 * NO run's opening row still attests nothing.
	 */
	const exact = openFrameAttestedStart({
		entries,
		runs: [runs[1]],
		runs_state: "ready",
		head_cut: false,
		has_more: true,
		cursor_missing: false,
	});
	assert.deepEqual(exact, { id: "u2", tsMs: 200_000 });
	assert.equal(
		openFrameAttestedStart({
			entries: [{ id: "t1", ts: 201, type: "tool", payload: {} }],
			runs,
			runs_state: "ready",
			head_cut: false,
			has_more: true,
			cursor_missing: false,
		}),
		null,
		"a page that begins inside a run attests no run boundary",
	);
});

// Existing small-array fixtures use the public snapshot API, not a second
// production alias policy. Large/current-authority cases below call it directly.
const retainInternalEpisodeKeys = (previous, current) =>
	retainInternalEpisodeKeysV2(
		captureInternalEpisodeIdentity(
			previous.map((e) => ({ ...e, eligible: true })),
			new Set(previous.map((e) => e.key)),
		),
		current.map((e) => ({ ...e, eligible: true })),
	).episodes;

/* Active internal episodes: SOURCE regressions, never body/code classifiers. */
const internalOpening = () => [
	user("ia-user"),
	answer("ia-final", { stopReason: "stop" }),
];
const internalSpanOf = (plan, id) =>
	plan.runs.flatMap((r) => r.segments).find((s) => s.segmentIds.includes(id));
const allCollapsedIds = (plan) =>
	new Set(
		plan.runs.flatMap((r) =>
			r.segments.filter((s) => s.collapsed).flatMap((s) => s.segmentIds),
		),
	);
function assertAllAnswersVisible(plan, ids) {
	const hidden = allCollapsedIds(plan);
	for (const id of ids)
		assert.equal(
			hidden.has(id),
			false,
			`answer ${id} stays outside EVERY collapsed span`,
		);
}
const jobReceipt = (id, extra = {}) =>
	row(
		id,
		"custom",
		{
			customType: "job_result",
			text: "Synthetic background completion",
			headline: "Synthetic completed result",
			detail: "Full synthetic output",
			level: "info",
			attribution: "system",
			...extra,
		},
		"trace",
	);
const hubReceipt = (id, extra = {}) =>
	row(
		id,
		"custom",
		{
			customType: "hub_message",
			text: "Synthetic typed incoming note",
			level: "info",
			receipt: {
				body: "Typed note",
				envelope: "Raw synthetic source",
				direction: "to_parent",
				label: "Synthetic worker",
				jobId: "synthetic-job",
				sender: {
					pid: "",
					conversationName: "",
					cwd: "",
					sessionId: "",
					modelLabel: "",
				},
				expectsReply: false,
				steer: false,
				...extra,
			},
		},
		"trace",
	);

test("active internal receipt compacts without settlement while ALL material answers stay visible", () => {
	const ordinary = planOf(
		[user("ordinary"), tool("ordinary-call", { phase: "running" })],
		true,
	);
	assert.equal(
		ordinary.runs[0].segments[0].collapsed,
		true,
		"ordinary live tool condenses immediately into an active bar",
	);
	assert.equal(ordinary.runs[0].segments[0].active, true);
	const rows = [
		...internalOpening(),
		peerRow("ia-peer"),
		tool(
			"ia-eval",
			{
				toolName: "eval",
				phase: "running",
				args: { code: "tool('no_reply')" },
			},
			"trace",
		),
	];
	const before = planOf(internalOpening(), false);
	const during = planOf(rows, true);
	const segment = internalSpanOf(during, "ia-peer");
	assert.equal(segment.collapsed, true);
	assert.equal(segment.completed, false);
	assert.equal(segment.internal.live, true);
	assert.equal(
		segment.facts.group,
		null,
		"a singleton does not redefine QuietGroup >=2",
	);
	assert.equal(segment.key, "qg:ia-peer");
	assert.equal(
		segment.facts.actions,
		1,
		"outer eval remains a real inspectable action",
	);
	assert.deepEqual(segment.segmentIds, ["ia-peer", "ia-eval"]);
	assertAllAnswersVisible(before, ["ia-final"]);
	assertAllAnswersVisible(during, ["ia-final"]);
	const after = planOf([...rows, quiet("ia-close")], false);
	assert.equal(internalSpanOf(after, "ia-peer").key, segment.key);
	assert.equal(internalSpanOf(after, "ia-peer").completed, true);
	assertAllAnswersVisible(after, ["ia-final"]);
});

test("unanswered human work condenses immediately as an active bar when tools run", () => {
	for (const prefix of [
		[user("pending")],
		[user("pending"), tool("requested")],
		[user("pending"), answer("lead-in", { stopReason: "toolUse" })],
	]) {
		const plan = planOf(
			[
				...prefix,
				peerRow("pending-p"),
				jobReceipt("pending-j"),
				tool("pending-t", { phase: "running" }, "trace"),
			],
			true,
		);
		assert.equal(
			plan.runs.every((r) => r.segments.every((s) => s.collapsed && s.active)),
			true,
		);
	}
});

test("completed quiet work stays completed while a time-separated live invocation opens its own bar, then merges into one mixed group once settled quietly", () => {
	const LATER = TS + 3 * 3600_000;
	const rows = [
		...internalOpening(),
		peerRow("grow-p", { ts: TS }),
		tool("grow-t", { ts: TS + 1_000 }, "trace"),
		quiet("grow-q", { ts: TS + 2_000 }),
	];
	const completed = internalSpanOf(planOf(rows, false), "grow-p");
	const thinking = internalSpanOf(planOf(rows, true), "grow-p");
	assert.equal(thinking.collapsed, true);
	assert.equal(
		thinking.internal.live,
		false,
		"no new tail row means completed work stays completed",
	);
	const runningPlan = planOf(
		[
			...rows,
			jobReceipt("grow-j", { ts: LATER }),
			tool(
				"grow-eval",
				{ toolName: "eval", phase: "running", ts: LATER + 1_000 },
				"trace",
			),
		],
		true,
	);
	const priorBar = internalSpanOf(runningPlan, "grow-p");
	const liveBar = internalSpanOf(runningPlan, "grow-j");
	assert.equal(priorBar.key, completed.key, "prior settled bar keeps its key");
	assert.equal(priorBar.collapsed, true);
	assert.equal(
		priorBar.completed,
		true,
		"completed quiet work stays completed",
	);
	assert.equal(priorBar.active, false);
	assert.equal(priorBar.internal.live, false);
	assert.equal(priorBar.facts.actions, 1);
	assert.deepEqual(priorBar.segmentIds, ["grow-p", "grow-t", "grow-q"]);
	assert.equal(liveBar.key, "qg:grow-j");
	assert.equal(liveBar.collapsed, true);
	assert.equal(liveBar.completed, false);
	assert.equal(liveBar.active, true);
	assert.equal(liveBar.internal.live, true);
	assert.equal(liveBar.internal.receipts, 1);
	assert.equal(liveBar.facts.actions, 1);
	assert.deepEqual(liveBar.segmentIds, ["grow-j", "grow-eval"]);

	// Once the second invocation also finishes quietly, both quiet receipts
	// collapse into one mixed settled group under the original key.
	const settledMixed = internalSpanOf(
		planOf(
			[
				...rows,
				jobReceipt("grow-j", { ts: LATER }),
				tool(
					"grow-eval",
					{ toolName: "eval", phase: "done", ts: LATER + 1_000 },
					"trace",
				),
				quiet("grow-q2", { ts: LATER + 2_000 }),
			],
			false,
		),
		"grow-p",
	);
	assert.equal(settledMixed.key, completed.key);
	assert.equal(settledMixed.collapsed, true);
	assert.equal(settledMixed.completed, true);
	assert.equal(settledMixed.internal.receipts, 2);
	assert.equal(settledMixed.facts.actions, 2);
	assert.deepEqual(settledMixed.segmentIds, [
		"grow-p",
		"grow-t",
		"grow-q",
		"grow-j",
		"grow-eval",
		"grow-q2",
	]);
});

test("all typed delivery families can open one live episode without a quiet outcome", () => {
	const origins = [
		peerRow("family-p"),
		hubReceipt("family-h"),
		row("family-w", "wake", { text: "Synthetic wake" }),
		jobReceipt("family-j"),
		row("family-m", "custom", {
			customType: "monitor_prompt",
			level: "info",
			text: "Synthetic monitor",
		}),
	];
	for (const origin of origins) {
		const segment = internalSpanOf(
			planOf(
				[
					...internalOpening(),
					origin,
					tool("family-t", { phase: "running" }, "trace"),
				],
				true,
			),
			origin.record.id,
		);
		assert.equal(segment.collapsed, true, origin.record.kind);
		assert.equal(segment.completed, false);
	}
});

test("mixed jobs, stream completion notices and tools roll up without body-label deduplication", () => {
	const ended = applyEvent(
		EMPTY_TRANSCRIPT,
		{
			type: "subagent_end",
			job_id: "synthetic-job",
			label: "Synthetic decision",
			status: "completed",
		},
		TS,
	);
	const completion = ended.records.find(
		(r) => r.id === "subagent:synthetic-job",
	);
	assert.ok(
		completion,
		"actual typed producer creates the reserved completion id",
	);
	const rows = [
		...internalOpening(),
		jobReceipt("physical-job-1"),
		jobReceipt("physical-job-2"),
		tool("job-tool-1", {}, "trace"),
		{ record: completion, gap: "trace", closesTurn: false },
		jobReceipt("physical-job-3"),
		tool("job-tool-2", {}, "trace"),
		jobReceipt("physical-job-4"),
		tool("job-read", { phase: "running" }, "trace"),
	];
	const plan = planOf(rows, true);
	const segment = internalSpanOf(plan, "physical-job-1");
	assert.equal(segment.collapsed, true);
	assert.deepEqual(
		segment.segmentIds,
		rows.slice(2).map((r) => r.record.id),
	);
	assert.equal(
		segment.internal.receipts,
		5,
		"four physical job receipts + typed completion, never labels",
	);
	assert.equal(
		segment.facts.group.count,
		4,
		"shared QuietGroup golden contract still counts its own triggers",
	);
	assertAllAnswersVisible(plan, ["ia-final"]);
});

test("real progress, final, steer, ask, error notice and ambiguous assistant rows remain boundaries while failed tools and non-error hub_messages roll into group", () => {
	const boundaries = [
		answer("material-progress", {
			text: "Real user progress",
			stopReason: "toolUse",
		}),
		answer("material-final", { stopReason: "stop" }),
		answer("empty-future", {
			text: "",
			streaming: false,
			stopReason: undefined,
		}),
		answer("stream-future", {
			text: "",
			streaming: true,
			stopReason: undefined,
		}),
		user("genuine-steer", { text: "A real user steer" }),
		tool("real-ask", { toolName: "ask", phase: "running" }, "trace"),
		row("interrupt", "notice", {
			complete: true,
			level: "error",
			text: "Interrupted",
		}),
		row("generic-info", "notice", {
			level: "info",
			text: "User-facing status, not a proved internal completion",
		}),
	];
	for (const boundary of boundaries) {
		const rows = [
			...internalOpening(),
			peerRow("bound-p"),
			tool("bound-t", {}, "trace"),
			boundary,
			jobReceipt("bound-j"),
			tool("bound-last", { phase: "running" }, "trace"),
		];
		const plan = planOf(rows, true);
		assert.equal(
			allCollapsedIds(plan).has(boundary.record.id),
			false,
			boundary.record.id,
		);
		assertAllAnswersVisible(plan, [
			"ia-final",
			...(boundary.record.kind === "assistant" ? [boundary.record.id] : []),
		]);
	}
	// Ordinary failed tools and non-error `hub_message` rows roll cleanly into
	// the tool group instead of splitting it.
	for (const rolledRow of [
		tool("real-error", { isError: true, phase: "done" }, "trace"),
		hubReceipt("attention", { expectsReply: true }),
		hubReceipt("hub-steer", { steer: true }),
	]) {
		const rolledRows = [
			...internalOpening(),
			peerRow("bound-p"),
			tool("bound-t", {}, "trace"),
			rolledRow,
			jobReceipt("bound-j"),
			tool("bound-last", { phase: "running" }, "trace"),
		];
		assert.equal(
			allCollapsedIds(planOf(rolledRows, true)).has(rolledRow.record.id),
			true,
			`${rolledRow.record.id} rolls up into its tool group without splitting`,
		);
	}
});

test("empty streaming placeholder protects the first actual token and never remounts the prior internal key", () => {
	const rows = [
		...internalOpening(),
		peerRow("token-p"),
		tool("token-t", {}, "trace"),
	];
	const initial = internalSpanOf(planOf(rows, true), "token-p");
	for (const update of [
		{ text: "", streaming: true },
		{ text: "Real progress", streaming: true },
		{ text: "Real answer", streaming: false, stopReason: "stop" },
	]) {
		const plan = planOf([...rows, answer("token-a", update)], true);
		assertAllAnswersVisible(plan, ["ia-final", "token-a"]);
		const current = internalSpanOf(plan, "token-p");
		/* R3 restores default bounded keys to the visible answer. The raw planner
		 * cannot promise qg identity after that boundary arrives; the existing UI
		 * overlap transfer preserves the reader-open key. Pin both halves instead
		 * of requiring every closed/history bar to use a live qg key forever. */
		assert.equal(current.key, "seg:token-a");
		const retained = aliasesV2(
			snapshotV2([epV2(initial.key, initial.segmentIds)], [initial.key]),
			[epV2(current.key, current.segmentIds)],
			{ outsideCurrentIds: ["ia-final", "token-a"] },
		);
		assert.equal(retained.episodes[0].key, initial.key);
	}
});

test("generated image and video rows stay inline outside internal folds, while picture-only read calls roll up into the fold", () => {
	for (const kind of ["image", "video"]) {
		const artifact = tool(
			`artifact-${kind}`,
			{
				toolName: kind === "image" ? "generate_image" : "bash",
				images: [
					{
						id: `asset-${kind}`,
						attachment: "synthetic-digest",
						data: null,
						mimeType: kind === "image" ? "image/png" : "video/mp4",
						kind,
					},
				],
			},
			"trace",
		);
		for (const where of ["before", "inside"]) {
			const rows =
				where === "before"
					? [
							...internalOpening(),
							artifact,
							jobReceipt("asset-j"),
							tool("asset-read", { phase: "running" }, "trace"),
						]
					: [
							...internalOpening(),
							peerRow("asset-p"),
							artifact,
							jobReceipt("asset-j"),
							tool("asset-read", { phase: "running" }, "trace"),
						];
			const plan = planOf(rows, true);
			assert.equal(
				allCollapsedIds(plan).has(artifact.record.id),
				false,
				`${kind}/${where} is inline`,
			);
			assert.equal(internalSpanOf(plan, "asset-j").collapsed, true);
		}
	}

	// Plain picture-only `read` tool calls roll up cleanly into the internal fold
	// so `<FoldMedia>` shows their preview collage without splitting the group.
	const imageRead = tool(
		"read-screenshot",
		{
			toolName: "read",
			images: [
				{
					id: "read-img-1",
					attachment: "synthetic-read-digest",
					data: null,
					mimeType: "image/png",
					kind: "image",
				},
			],
		},
		"trace",
	);
	const readPlan = planOf(
		[
			...internalOpening(),
			peerRow("read-p"),
			imageRead,
			jobReceipt("read-j"),
			tool("read-next", { phase: "running" }, "trace"),
		],
		true,
	);
	assert.equal(
		allCollapsedIds(readPlan).has(imageRead.record.id),
		true,
		"picture-only read call rolls into the internal fold instead of splitting it",
	);
	assert.equal(
		readPlan.runs.flatMap((r) => r.segments).length,
		1,
		"peer + image read + job receipt + running tool stay in ONE unified tool group",
	);
});

test("old unstamped hub-like users remain human; quiet failures and eval text never prove a quiet close", () => {
	const legacyUser = user("legacy-hub", {
		text: "<parent-message>synthetic literal text</parent-message>",
	});
	const plan = planOf(
		[
			...internalOpening(),
			peerRow("legacy-p"),
			legacyUser,
			tool(
				"legacy-eval",
				{ toolName: "eval", phase: "running", output: "no_reply" },
				"trace",
			),
		],
		true,
	);
	assert.equal(allCollapsedIds(plan).has(legacyUser.record.id), false);
	for (const change of [
		{ isError: true },
		{ stopped: true },
		{ neverSent: true },
	]) {
		const rows = [
			...internalOpening(),
			peerRow("failed-quiet-p"),
			quiet("failed-quiet", change),
		];
		const p = planOf(rows, true);
		// Failed/stopped/never-sent quiet calls roll up inside the tool group
		// without proving a quiet close (`completed === false`).
		assert.equal(allCollapsedIds(p).has("failed-quiet"), true);
		assert.equal(internalSpanOf(p, "failed-quiet-p").completed, false);
	}
	const unanchored = row("attention-ineligible", "custom", {
		customType: "completion_attention",
		text: "",
		level: "info",
		eligible: false,
	});
	const p = planOf(
		[
			...internalOpening(),
			peerRow("eligible-p"),
			tool("eligible-e", { toolName: "eval", phase: "done" }, "trace"),
			unanchored,
		],
		true,
	);
	assert.equal(internalSpanOf(p, "eligible-p").completed, false);
});

test("bounded internal identity and expansion survive prepend/replay but never guess after cache truncation", () => {
	__resetTurnCollapseOpen();
	const previous = [{ key: "qg:loaded", segmentIds: ["loaded", "call"] }];
	const current = [{ key: "qg:head", segmentIds: ["head", "loaded", "call"] }];
	const kept = retainInternalEpisodeKeys(previous, current);
	assert.equal(kept[0].key, "qg:loaded");
	assert.equal(retainInternalEpisodeKeys(kept, current)[0].key, "qg:loaded");
	writeRunExpanded("synthetic-one", "qg:loaded", true);
	assert.equal(expandedRunsOf("synthetic-one").has(kept[0].key), true);
	writeRunExpanded("synthetic-one", kept[0].key, false);
	assert.equal(expandedRunsOf("synthetic-one").has(kept[0].key), false);
	assert.equal(expandedRunsOf("synthetic-two").size, 0);
	forgetTurnCollapseOpen("synthetic-one");
	assert.equal(expandedRunsOf("synthetic-one").size, 0);
	const split = [
		{ key: "qg:a", segmentIds: ["loaded"] },
		{ key: "qg:b", segmentIds: ["call"] },
	];
	assert.deepEqual(
		retainInternalEpisodeKeys(previous, split).map((s) => s.key),
		["qg:a", "qg:b"],
	);
	const large = [
		{
			key: "qg:large",
			segmentIds: Array.from({ length: 4097 }, (_, i) => `id${i}`),
		},
	];
	assert.equal(
		retainInternalEpisodeKeys(large, [
			{ key: "qg:new", segmentIds: ["id0"] },
		])[0].key,
		"qg:new",
		"incomplete cache is not uniqueness proof",
	);
	const many = Array.from({ length: 129 }, (_, i) => ({
		key: `qg:id${i}`,
		segmentIds: [`id${i}`],
	}));
	assert.equal(
		retainInternalEpisodeKeys(many, [{ key: "qg:new", segmentIds: ["id0"] }])[0]
			.key,
		"qg:id0",
		"owner ordinals are not the disclosure key cap",
	);
});

/*
 * THE MINIMUM-ONLY HEAD-CUT FACTS, pinned on a shape the rule still folds.
 *
 * The head-cut IS `span.from === 0` - the loaded page starts inside the run -
 * so it cannot be combined with "an answer precedes the episode": there is
 * nothing before index 0 to precede it. What the folding episode therefore
 * needs here is a SECOND receipt, which is the rule's other arm: a genuine run
 * of exchanges. The single-receipt variant of this same shape now PAINTS (see
 * the test below), which is QA round 1's Q1.
 */
test("head-cut receipt counts are minimum-only, with no invented whole-episode duration", () => {
	const segment = internalSpanOf(
		planOf(
			[
				jobReceipt("cut-job"),
				jobReceipt("cut-job-2"),
				tool("cut-call", { phase: "running" }, "trace"),
			],
			true,
		),
		"cut-job",
	);
	assert.equal(segment.collapsed, true);
	assert.equal(segment.facts.partial, true);
	assert.equal(segment.internal.firstTs, null);
	assert.equal(segment.facts.durationS, null);
});

/*
 * QA round 1, Q1 - the plan-level contract for an episode that OPENS the run
 * with ONE receipt: there is no settled work before it and no run of exchanges
 * to batch, so it paints. Rendering proves the content reaches the reader
 * (`canonical-notice.test.mjs`); this pins the plan.
 */
test("a lone opening receipt stays visible inline (alone or beside a tool), while the following tool condenses as active", () => {
	for (const origin of [
		jobReceipt("open-job"),
		peerRow("open-peer"),
		row("open-wake", "wake", { text: "Synthetic wake" }),
	]) {
		// Lone receipt alone (0 tools, no preceding settled answer) stays visible.
		const lone = planOf([origin], true);
		assert.equal(
			allCollapsedIds(lone).has(origin.record.id),
			false,
			`${origin.record.id} lone`,
		);
		// Beside a running tool, the lone opening receipt stays pinned inline
		// (so a failed job verdict or opening peer request is never swallowed),
		// while the following tool condenses cleanly beneath it as an active bar.
		const planWithTool = planOf(
			[origin, tool("open-call", { phase: "running" }, "trace")],
			true,
		);
		assert.equal(
			allCollapsedIds(planWithTool).has(origin.record.id),
			false,
			`${origin.record.id} opening receipt remains visible inline beside tool`,
		);
		const withTool = internalSpanOf(planWithTool, "open-call");
		assert.equal(withTool.collapsed, true, origin.record.id);
		assert.equal(withTool.active, true, origin.record.id);
		assert.equal(withTool.internal, null, origin.record.id);
	}
});

test("all material artifact owners stay inline, including generated loading/error and owned files", () => {
	for (const name of ["generate_image", "generate_video"])
		for (const phase of ["running", "done"]) {
			const media = tool(
				"owner",
				{ toolName: name, phase, isError: phase === "done" },
				"trace",
			);
			const p = planOf(
				[
					...internalOpening(),
					peerRow("owner-p"),
					media,
					jobReceipt("owner-j"),
				],
				true,
			);
			assert.equal(allCollapsedIds(p).has("owner"), false);
		}
	for (const state of [
		"decided",
		"queued",
		"running",
		"cancelling",
		"done",
		"failed",
		"cancelled",
		"skipped",
	]) {
		const supplement = row("files-owner", "supplement", {
			anchor: "ia-final",
			job: "synthetic-files",
			state,
			version: 1,
			files: [
				{
					path: "synthetic/report.pdf",
					name: "report.pdf",
					kind: "pdf",
					sizeBytes: 10,
					mtime: TS,
					why: "synthetic output",
				},
			],
			filesMore: 0,
			more: [],
			components: [],
			error: state === "failed" ? "Synthetic failure" : "",
			live: state === "running",
			dismissed: state === "skipped",
		});
		const p = planOf(
			[
				...internalOpening(),
				peerRow("files-p"),
				tool("files-t", {}, "trace"),
				supplement,
				jobReceipt("files-j"),
			],
			true,
		);
		assert.equal(allCollapsedIds(p).has("files-owner"), false);
		assert.equal(
			runIsCondensed(p.runs[0], new Set(), { artifactOwner: "ia-final" }),
			false,
			"an internal bar cannot close its final-owned files",
		);
	}
});

/* Unified v2 count regression. Parent statistics are NOT disclosure children. */
test("head-cut peer + spawn counts one contained action despite huge parent/job stats", () => {
	const rows = [
		peerRow("count-p"),
		tool("count-t", { toolName: "sessions", durationS: 2.6 }),
		answer("count-a"),
	];
	const options = {
		live: false,
		runFacts: new Map([
			[
				"count-a",
				fact(113319, 50340, {
					openingUserId: "offpage",
					closingAnswerId: "count-a",
				}),
			],
		]),
		factPage: { ids: new Set(rows.map((r) => r.record.id)) },
	};
	/*
	 * THE RULE (QA round 1, Q1). `[peer, tool]` opens the run: one receipt and no
	 * settled answer before it, so there is neither settled work to continue nor
	 * a run of exchanges to batch, and the span is NOT an internal episode. That
	 * is the stronger form of this test's original point - with no episode there
	 * is nothing to condense the receipt into, so the parent's 113,319 actions
	 * have nothing to inflate.
	 *
	 * WHY THE ASSERTION IS `internal === null` AND NOT `collapsed === false`:
	 * this shape is the run's TAIL with the answer at the end, and an ordinary
	 * (non-internal) span still condenses here exactly as it did on base. What
	 * the rule governs is the internal-episode classification, not whether an
	 * ordinary span folds - that distinction is the whole point of the gate. The
	 * foldable head-cut shape that still pins minimum-only counts and a collapsed
	 * internal episode is the >=2-receipt case in this file.
	 */
	const before = collapsePlan(rows, options);
	const bar = before.runs
		.flatMap((r) => r.segments)
		.find((s) => s.segmentIds.includes("count-p"));
	assert.equal(bar.internal, null, "the opening receipt is not an episode");
	assert.deepEqual(bar.segmentIds, ["count-p", "count-t"]);
	assert.equal(
		before.runs[0].factApplied,
		false,
		"wire-backed aggregate was not applied to disclosure rows",
	);
	assert.equal(
		before.runs.flatMap((r) => r.segments).some((s) => s.facts.actions > 1),
		false,
		"no bar may state the parent's aggregate as this span's own work",
	);
	for (const segment of before.runs.flatMap((r) => r.segments))
		assert.equal(segment.segmentIds.includes("count-a"), false);
	const after = collapsePlan(rows, {
		...options,
		runFacts: new Map([
			[
				"count-a",
				fact(226638, 100680, {
					openingUserId: "offpage",
					closingAnswerId: "count-a",
				}),
			],
		]),
	});
	const other = after.runs
		.flatMap((r) => r.segments)
		.find((s) => s.segmentIds.includes("count-p"));
	assert.deepEqual(
		[other.key, other.facts.actions, other.segmentIds],
		[bar.key, 1, bar.segmentIds],
	);
	const appended = collapsePlan(
		[rows[0], rows[1], tool("count-second", { durationS: 1 }), rows[2]],
		options,
	);
	assert.equal(appended.runs[0].segments[0].facts.actions, 2);
	const receiptOnly = collapsePlan(
		[
			peerRow("jobs-p"),
			row("jobs-complete", "custom", {
				customType: "job_result",
				text: "Synthetic result",
				level: "info",
				detail: "Synthetic child report",
				untrustedFixtureStats: { action_count: 113319, worked_seconds: 50340 },
			}),
			row("subagent:jobs-info", "notice", {
				text: "Synthetic status",
				level: "info",
				untrustedFixtureStats: { action_count: 113319 },
			}),
			answer("jobs-a"),
		],
		{ live: false },
	);
	assert.equal(
		receiptOnly.runs[0].segments[0].facts.actions,
		0,
		"nested stats do not become inline actions",
	);
});

/* Architect brief twelve discriminating groups: partial bounded evidence ONLY. */
const epV2 = (key, ids, eligible = true) => ({
	key,
	segmentIds: ids,
	eligible,
});
const snapshotV2 = (
	episodes,
	held = episodes.map((e) => e.key),
	focus = null,
	outside = [],
) => captureInternalEpisodeIdentity(episodes, new Set(held), focus, outside);
const aliasesV2 = (prior, current, extra = {}) =>
	retainInternalEpisodeKeysV2(prior, current, extra);
test("v2 alias 1: 129 complete tiny owners no longer evict one held disclosure", () => {
	const old = Array.from({ length: 129 }, (_, i) =>
		epV2(`qg:p${i}`, [`p${i}`]),
	);
	const evidence = snapshotV2(old, ["qg:p0"]);
	assert.equal(evidence.complete, true);
	assert.equal(evidence.owners.size, 129);
	assert.equal(evidence.keys.size, 1);
	const now = old.map((e, i) =>
		i === 0 ? epV2("qg:head", ["head", "p0"]) : e,
	);
	assert.equal(aliasesV2(evidence, now).episodes[0].key, "qg:p0");
});
test("v2 alias 2: huge CURRENT may stream from complete prior; next prior must refuse", () => {
	const current = [
		epV2("qg:new", [
			"new",
			"anchor",
			...Array.from({ length: 5000 }, (_, i) => `n:${i}`),
		]),
	];
	const bounded = snapshotV2([epV2("qg:anchor", ["anchor"])]);
	assert.equal(
		aliasesV2(bounded, current, { currentIdsUnique: true }).episodes[0].key,
		"qg:anchor",
	);
	assert.equal(
		aliasesV2(bounded, current).reason,
		"current-uniqueness-unproved",
	);
	const overflow = snapshotV2(current);
	assert.equal(overflow.complete, false);
	assert.equal(overflow.owners.size, 0);
	/*
	 * `prior-id-limit`, not a generic "previous-incomplete": the projection
	 * propagates the CAPTURE's own reason (`if (!previous.complete) return
	 * refuse(previous.reason ?? "incomplete-prior")`) because the precise cause is
	 * what a reader of a refusal needs - "the prior snapshot overflowed 4096 IDs"
	 * says what to do next, while a blanket "incomplete" does not.
	 */
	assert.equal(
		aliasesV2(overflow, [epV2("qg:later", ["later", "anchor"])]).reason,
		"prior-id-limit",
	);
});
test("v2 alias 3+4: oversized previous and indistinguishable unseen splits cannot be blessed", () => {
	const huge = epV2("qg:a", [
		"a",
		...Array.from({ length: 4095 }, (_, i) => `inside:${i}`),
		"z",
	]);
	assert.equal(
		aliasesV2(snapshotV2([huge]), [
			epV2("qg:head-c", ["head-c", "a", "z"]),
			epV2("qg:inside:2000", ["inside:2000"]),
		]).reason,
		// Same deliberate propagation as alias 2: an oversized PRIOR snapshot is
		// discarded wholesale, and the capture's own reason is what travels.
		"prior-id-limit",
	);
	const now = [
		epV2("qg:head-c", ["head-c", "a", "c", "z"]),
		epV2("qg:b", ["b"]),
	];
	assert.equal(
		aliasesV2(snapshotV2([epV2("qg:a", ["a", "b", "c", "z"])]), now).episodes[0]
			.key,
		"qg:head-c",
	);
	assert.equal(
		aliasesV2(snapshotV2([epV2("qg:a", ["a", "c", "z"])]), now).episodes[0].key,
		"qg:a",
	);
});
test("v2 alias 5: unheld merge, two held merge, split-three and key collisions refuse", () => {
	const a = epV2("qg:a", ["a", "z"]);
	const b = epV2("qg:b", ["b"]);
	const merged = [epV2("qg:head-c", ["head-c", "a", "b", "z"])];
	for (const held of [["qg:a"], ["qg:a", "qg:b"]])
		assert.equal(
			aliasesV2(snapshotV2([a, b], held), merged).episodes[0].key,
			"qg:head-c",
		);
	assert.equal(
		aliasesV2(snapshotV2([epV2("qg:a", ["a", "b", "z"])]), [
			epV2("qg:head-c", ["head-c", "a"]),
			epV2("qg:b", ["b"]),
			epV2("qg:z", ["z"]),
		]).episodes[0].key,
		"qg:head-c",
	);
	// Deliberately MALFORMED unrelated key: a generic caller must not silently
	// alias a candidate onto an already-claimed held key (not canonical input).
	assert.equal(
		aliasesV2(snapshotV2([a]), [
			epV2("qg:head-c", ["head-c", "a", "z"]),
			epV2("qg:a", ["unrelated"]),
		]).reason,
		"key-collision",
	);
});
test("v2 alias 6: loaded prepend, mounted head slice and true head loss remain distinct", () => {
	const evidence = snapshotV2([epV2("qg:a", ["a", "b", "z"])]);
	assert.equal(
		aliasesV2(evidence, [epV2("qg:prefix", ["prefix", "a", "b", "z"])])
			.episodes[0].key,
		"qg:a",
	);
	assert.equal(
		aliasesV2(evidence, [epV2("qg:b", ["b", "z"])]).episodes[0].key,
		"qg:b",
		"missing current anchor cannot prove source head loss or a mounted slice",
	);
	assert.equal(
		aliasesV2(evidence, [epV2("qg:b", ["b", "z"])], {
			outsideCurrentIds: ["a"],
		}).episodes[0].key,
		"qg:b",
		"anchor presence outside candidate is not same-episode proof",
	);
});
test("v2 alias 7: duplicates, malformed keys, opaque colons and ineligible qg spans", () => {
	const old = snapshotV2([epV2("qg:a:b", ["a:b"])]);
	assert.equal(
		aliasesV2(old, [epV2("qg:new", ["new", "a:b"])]).episodes[0].key,
		"qg:a:b",
	);
	for (const now of [
		[epV2("qg:c", ["c", "a:b"]), epV2("qg:d", ["d", "a:b"])],
		[epV2("qg:c", ["c", "a:b", "new", "new"])],
	])
		assert.equal(aliasesV2(old, now).reason, "duplicate-current-id");
	assert.equal(
		aliasesV2(snapshotV2([epV2("not-qg", ["a"])]), [epV2("qg:c", ["c", "a"])])
			.episodes[0].key,
		"qg:c",
	);
	assert.equal(
		aliasesV2(old, [epV2("qg:c", ["c", "a:b"], false)]).episodes[0].key,
		"qg:c",
	);
});
test("v2 alias 8: reorder/split and hydration material boundaries conservative refusal", () => {
	const old = snapshotV2([epV2("qg:a", ["a", "b", "c"])]);
	assert.equal(
		aliasesV2(old, [epV2("qg:head-c", ["head-c", "c", "b", "a"])]).episodes[0]
			.key,
		"qg:head-c",
	);
	assert.equal(
		aliasesV2(old, [epV2("qg:head-c", ["head-c", "a", "c"])], {
			outsideCurrentIds: ["b"],
		}).episodes[0].key,
		"qg:head-c",
	);
	for (const kind of ["artifact", "failed", "ask"])
		assert.equal(
			aliasesV2(old, [epV2(`qg:${kind}`, [kind, "a", "b", "c"], false)])
				.episodes[0].key,
			`qg:${kind}`,
		);
	// Same-ID field changes with unchanged candidate membership are NOT a typed
	// transition certificate. This partial helper does not close that gate.
});
test("v2 alias 9: different-ID adoption and cleared/session-scoped evidence cannot infer text aliases", () => {
	const old = snapshotV2([epV2("qg:a", ["a"])]);
	assert.equal(
		aliasesV2(old, [epV2("qg:new-id", ["new-id"])]).episodes[0].key,
		"qg:new-id",
	);
	const reset = snapshotV2([], []);
	for (const transition of ["session", "draft", "clear", "remount"])
		assert.equal(
			aliasesV2(reset, [epV2(`qg:${transition}`, [transition, "a"])])
				.episodes[0].key,
			`qg:${transition}`,
		);
});
test("v2 alias 10: focus-only candidate has no second disclosure boolean owner", () => {
	const old = snapshotV2([epV2("qg:a", ["a", "focused"])], [], "focused");
	assert.equal(old.keys.size, 1);
	assert.equal(
		aliasesV2(old, [epV2("qg:prefix", ["prefix", "a", "focused"])]).episodes[0]
			.key,
		"qg:a",
	);
	assert.equal(
		aliasesV2(old, [epV2("qg:c", ["c", "a"]), epV2("qg:focused", ["focused"])])
			.episodes[0].key,
		"qg:c",
	);
});
test("v2 alias 11: identity capture never refreshes disclosure open/session LRU", () => {
	__resetTurnCollapseOpen();
	for (let i = 0; i < 129; i++) writeRunExpanded("alias-lru", `qg:${i}`, true);
	const held = expandedRunsOf("alias-lru");
	assert.equal(held.size, 128);
	assert.equal(held.has("qg:0"), false);
	snapshotV2([epV2("qg:1", ["1"])], [...held]);
	assert.deepEqual(expandedRunsOf("alias-lru"), held);
	writeRunExpanded("alias-lru", "qg:1", false);
	assert.equal(expandedRunsOf("alias-lru").has("qg:1"), false);
	for (let i = 0; i < 8; i++)
		writeRunExpanded(`alias-session-${i}`, "qg:s", true);
	assert.equal(expandedRunsOf("alias-lru").size, 0);
	__resetTurnCollapseOpen();
});
test("v2 alias 12: overflow never retains stale partial maps/current arrays", () => {
	const latest = snapshotV2([
		epV2(
			"qg:n0",
			Array.from({ length: 4097 }, (_, i) => `n${i}`),
		),
	]);
	assert.equal(latest.complete, false);
	assert.equal(latest.owners.size, 0);
	assert.equal(latest.keys.size, 0);
	assert.equal(
		Object.hasOwn(latest, "episodes"),
		false,
		"no retained current full array",
	);
});

/*
 * REVIEWER ROUND 1 - F2/F3/F4, each measured against the base snapshot with the
 * same builders before it was fixed.
 */
test("F2: only the episode in the cycle still being written is unsettled", () => {
	/*
	 * The announce effect must silence the UNSETTLED episode while the turn thinks
	 * and nothing else. Keying it on episode membership also silenced every
	 * settled history episode during a live pass, so none was recorded and the
	 * first settle re-announced them all (reviewer replica ['qg:w1','seg:a5']).
	 */
	const rows = [
		user("f2-u"),
		answer("f2-a0"),
		peerRow("f2-w1"),
		tool("f2-t1", {}, "trace"),
		answer("f2-a1"),
		peerRow("f2-w2"),
		tool("f2-t2", { phase: "running" }, "trace"),
	];
	const live = planOf(rows, true);
	assert.equal(internalSpanOf(live, "f2-w1").internal.unsettled, false);
	assert.equal(internalSpanOf(live, "f2-w2").internal.unsettled, true);
	const settledRows = rows.map((entry) =>
		entry.record.id === "f2-t2"
			? tool("f2-t2", { phase: "done" }, "trace")
			: entry,
	);
	const settled = planOf(settledRows, false);
	assert.equal(
		internalSpanOf(settled, "f2-w2").internal.unsettled,
		false,
		"nothing is in flight once the rows settle",
	);
	/*
	 * THE DIP SHAPE (2026-10-21). `live` false while a tool row still says it is
	 * running is exactly what a liveness dip paints, and the row is the better
	 * witness: the episode is still being written whatever the pane's sampled
	 * flag says. See `planRun`'s `runStatesItsOwnLiveness`.
	 */
	const dip = planOf(rows, false);
	assert.equal(
		internalSpanOf(dip, "f2-w2").internal.unsettled,
		true,
		"a running row keeps the episode unsettled through a liveness dip",
	);
});

test("F2: an episode stays unsettled when a streaming answer appends after it", () => {
	/* `internal.live` carries a tail-position condition and flips false on the
	 * append; the announce gate needs the fact that does not. */
	const plan = planOf(
		[
			user("f2s-u"),
			answer("f2s-a0"),
			peerRow("f2s-w1"),
			tool("f2s-t1", {}, "trace"),
			answer("f2s-a1", { streaming: true, complete: false }),
		],
		true,
	);
	const span = internalSpanOf(plan, "f2s-w1");
	assert.equal(span.internal.live, false);
	assert.equal(span.internal.unsettled, true);
});

test("the settle latch: a watched episode's gate cannot move on a liveness flip - the F2 dip", () => {
	/*
	 * THE DIP THE LATCH MISSED (convergence round, 2026-10-17). `liveFrom` is
	 * frozen for a watched run, but the one-bar gate and the episode facts still
	 * read the raw flag: on a dip the episode's suppression paused (a SECOND bar
	 * flashed in) and `live`/`unsettled` flipped - the painted plan of the run
	 * the latch exists to protect moved on a transient. The gate and the facts
	 * now ride the same `anchored` reading `liveFrom` does (see `planRun`).
	 */
	const rows = [
		user("dip-u"),
		tool("dip-t0", { durationS: 3 }),
		answer("dip-a0", { settledAt: TS + 3_000, stopReason: "stop" }),
		peerRow("dip-w1"),
		tool("dip-t1", { phase: "running", output: null }),
	];
	/** Every segment's paint-relevant outcome, in one stable shape. */
	const outcomes = (plan) =>
		plan.runs.flatMap((run) =>
			run.segments.map((segment) => ({
				key: segment.key,
				collapsed: segment.collapsed,
				completed: segment.completed,
				internal:
					segment.internal === null || segment.internal === undefined
						? null
						: {
								live: segment.internal.live,
								unsettled: segment.internal.unsettled,
								receipts: segment.internal.receipts,
							},
			})),
		);
	const live = outcomes(
		collapsePlan(rows, { live: true, watchedRunId: "dip-u" }),
	);
	const dipped = outcomes(
		collapsePlan(rows, { live: false, watchedRunId: "dip-u" }),
	);
	assert.deepEqual(
		dipped,
		live,
		"the dip reaches the SAME plan for the watched run",
	);
	assert.deepEqual(
		outcomes(collapsePlan(rows, { live: true, watchedRunId: "dip-u" })),
		live,
		"and the re-entry reaches it again - idempotent, not stable once",
	);
	/*
	 * THE F2 SHAPE under single-tier condensing: the episode condenses immediately
	 * as an active bar beside the settled bar above — on BOTH sides of the flip.
	 */
	const episodeOf = (plan) => internalSpanOf(plan, "dip-w1");
	assert.equal(
		episodeOf(collapsePlan(rows, { live: true, watchedRunId: "dip-u" }))
			.collapsed,
		true,
		"the live pass condenses the episode immediately",
	);
	assert.equal(
		episodeOf(collapsePlan(rows, { live: true, watchedRunId: "dip-u" })).active,
		true,
		"the live episode is marked active",
	);
	assert.equal(
		episodeOf(collapsePlan(rows, { live: false, watchedRunId: "dip-u" }))
			.collapsed,
		true,
		"and the dip keeps it condensed",
	);
	assert.equal(
		episodeOf(collapsePlan(rows, { live: false, watchedRunId: "dip-u" }))
			.active,
		true,
		"and keeps it active across the dip",
	);
	/*
	 * UNWATCHED CONTROL (the R2 residual): a run whose rows are ALL settled - the
	 * inter-cycle gap the latch was built for, where a resumed turn and a dead run
	 * are the same rows - still folds on a dip. The freeze above is the rows' for
	 * a visibly-live run and the latch's for this one, never a blanket rule.
	 */
	const settledRows = [
		user("dip-u"),
		tool("dip-t0", { durationS: 3 }),
		answer("dip-a0", { settledAt: TS + 3_000, stopReason: "stop" }),
		peerRow("dip-w1"),
		tool("dip-t2", { durationS: 2 }),
	];
	assert.notDeepEqual(
		outcomes(collapsePlan(settledRows, { live: false })),
		outcomes(collapsePlan(settledRows, { live: true })),
		"an unwatched run with no live row is not frozen: its dip still moves the plan",
	);
	assert.equal(
		internalSpanOf(collapsePlan(settledRows, { live: false }), "dip-w1")
			.collapsed,
		true,
		"the unwatched dip folds the episode into its bar",
	);
});

test("the settle latch: the watched episode's bar still arrives when the settle lands - no permanent suppression", () => {
	/*
	 * The anchored reading must not suppress past settlement: once a settled
	 * close lands beyond the episode, `span.to >= liveFrom` reads false for the
	 * watched run too, the gate stops, and the bar is the settle outcome PR-4 #2
	 * expects (the mounted half pins the one announcement).
	 */
	const rows = [
		user("pst-u"),
		tool("pst-t0", { durationS: 3 }),
		answer("pst-a0", { settledAt: TS + 3_000, stopReason: "stop" }),
		peerRow("pst-w1"),
		tool("pst-t1", { durationS: 4 }),
		answer("pst-a1", { settledAt: TS + 15_000, stopReason: "stop" }),
	];
	const settled = collapsePlan(rows, { live: false, watchedRunId: "pst-u" });
	const episode = internalSpanOf(settled, "pst-w1");
	assert.equal(
		episode.collapsed,
		true,
		"the settled episode wears its own bar",
	);
	assert.equal(
		episode.internal.unsettled,
		false,
		"and it is no longer unsettled",
	);
	assert.equal(episode.internal.live, false, "nor live");
});

test("the settle latch: a latch that does not hold the run leaves the plan byte-identical - the scoping control", () => {
	/*
	 * THE SCOPING CONTROL (settle-latch convergence round, 2026-10-17). The
	 * latch spends `watched` on the NEWEST run that HOLDS its row id
	 * (`runHoldsRowId`, containment) and nowhere else; every silence this round
	 * pins is downstream of that spend. Pin the other side here: an id the newest
	 * run does not hold changes nothing - every projection, live or quiet, equals
	 * the no-latch plan, including the dip whose fold the R2 residual keeps for
	 * unwatched runs. The mounted announce-side control is not constructible in
	 * the desktop harness (measured: a live pass re-latches the newest run, a
	 * quiet arrival marshals its receipts into quiet-group bars remembered
	 * without appearing, and a conversation switch resets the bookkeeping), so
	 * this byte-identity carries the "unwatched timing is unchanged" control.
	 */
	const rows = [
		user("scp-u"),
		tool("scp-t0", { durationS: 3 }),
		answer("scp-a0", { settledAt: TS + 3_000, stopReason: "stop" }),
		peerRow("scp-w1"),
		tool("scp-t1", { phase: "running", output: null }),
	];
	const outcomes = (options) =>
		collapsePlan(rows, options).runs.flatMap((run) =>
			run.segments.map((segment) => ({
				key: segment.key,
				collapsed: segment.collapsed,
				completed: segment.completed,
				internal:
					segment.internal === null || segment.internal === undefined
						? null
						: {
								live: segment.internal.live,
								unsettled: segment.internal.unsettled,
								receipts: segment.internal.receipts,
							},
			})),
		);
	for (const live of [true, false]) {
		assert.deepEqual(
			outcomes({ live, watchedRunId: "scp-observer" }),
			outcomes({ live }),
			`a foreign latch id changes nothing (live: ${live})`,
		);
		assert.deepEqual(
			outcomes({ live, watchedRunId: null }),
			outcomes({ live }),
			`an explicit null latch changes nothing (live: ${live})`,
		);
	}
	/*
	 * CONTAINMENT IS PER-NEWEST-RUN: an id REAL in the rows but not in the
	 * newest run is equally inert - the latch cannot freeze a run it never
	 * watched. The close before the second user row is what makes it a second
	 * RUN at all: a user row inside an open turn is a steer and stays in the
	 * same run (measured while authoring this case - the merged run legitimately
	 * held the id).
	 */
	const twoRun = [
		...rows,
		answer("scp-a1", { settledAt: TS + 9_000, stopReason: "stop" }),
		user("scp-u2"),
		tool("scp-t2", { phase: "running", output: null }),
	];
	const brief = (options) =>
		collapsePlan(twoRun, options).runs.flatMap((run) =>
			run.segments.map((segment) => ({
				key: segment.key,
				collapsed: segment.collapsed,
				internal:
					segment.internal === null || segment.internal === undefined
						? null
						: segment.internal.unsettled,
			})),
		);
	for (const live of [true, false]) {
		assert.deepEqual(
			brief({ live, watchedRunId: "scp-u" }),
			brief({ live }),
			`an older run's row id is not the newest run's to hold (live: ${live})`,
		);
	}
});

test("F3: a settled bar's own media keeps that bar when a receipt arrives after it", () => {
	/*
	 * Pinning media run-wide once ANY receipt existed tore the picture out of the
	 * settled bar that owned it: base holds `seg:f3-a1[f3-media]` collapsed and the
	 * pin dropped that bar entirely, painting the media loose.
	 */
	const plan = planOf(
		[
			user("f3-u"),
			tool("f3-media", { toolName: "generate_image", phase: "done" }, "trace"),
			answer("f3-a1"),
			peerRow("f3-p1"),
			tool("f3-t1", {}, "trace"),
		],
		false,
	);
	const bar = internalSpanOf(plan, "f3-media");
	assert.equal(bar.collapsed, true, "the settled bar still holds its media");
	assert.equal(bar.key, "seg:f3-a1");
	assert.equal(bar.internal ?? null, null);
});

test("F3: media owned AFTER the first receipt stays inline", () => {
	const plan = planOf(
		[
			user("f3b-u"),
			answer("f3b-a1"),
			peerRow("f3b-p1"),
			tool("f3b-media", { toolName: "generate_image", phase: "done" }, "trace"),
			tool("f3b-t1", {}, "trace"),
		],
		false,
	);
	assert.equal(
		allCollapsedIds(plan).has("f3b-media"),
		false,
		"a picture produced inside the episode is never hidden by it",
	);
});

test("F4: a reader-opened live episode stays collapsed and keeps its identity with or without an open key", () => {
	/*
	 * With the old one-bar suppression gate retired, the live episode condenses
	 * immediately as an active bar and keeps the exact same key when opened.
	 */
	const rows = [
		user("f4-u"),
		tool("f4-t0", {}, "trace"),
		answer("f4-a0"),
		peerRow("f4-w2"),
		tool("f4-t2", { phase: "running" }, "trace"),
	];
	const closed = internalSpanOf(planOf(rows, true), "f4-w2");
	assert.equal(
		closed.collapsed,
		true,
		"the live episode condenses immediately",
	);
	assert.equal(closed.active, true, "and is marked active");
	const opened = internalSpanOf(
		collapsePlan(rows, { live: true, openRuns: new Set([closed.key]) }),
		"f4-w2",
	);
	assert.equal(opened.collapsed, true, "the reader's open episode survives");
	assert.equal(opened.key, closed.key, "and keeps its identity");
});

test("olderRowsExist: a head-cut live episode condenses the opening receipt and sets internal metadata only when older rows are known to exist", () => {
	/*
	 * When `olderRowsExist` is false (or omitted), the lone opening receipt stays
	 * pinned inline while the running tool condenses cleanly beneath it with no
	 * internal-episode metadata. When `olderRowsExist` is true (head cut), the
	 * opening receipt joins the active condensed internal episode.
	 */
	const rows = [
		peerRow("oe-peer"),
		tool("oe-tool", { phase: "running" }, "trace"),
	];
	const nonePlan = collapsePlan(rows, { live: true, olderRowsExist: false });
	assert.equal(allCollapsedIds(nonePlan).has("oe-peer"), false);
	const none = internalSpanOf(nonePlan, "oe-tool");
	assert.equal(none.collapsed, true);
	assert.equal(none.active, true);
	assert.equal(none.internal, null);
	const unsetPlan = collapsePlan(rows, { live: true });
	assert.equal(allCollapsedIds(unsetPlan).has("oe-peer"), false);
	const unset = internalSpanOf(unsetPlan, "oe-tool");
	assert.equal(unset.collapsed, true);
	assert.equal(
		unset.internal,
		null,
		"omitted defaults to no internal metadata",
	);
	const older = internalSpanOf(
		collapsePlan(rows, { live: true, olderRowsExist: true }),
		"oe-peer",
	);
	assert.equal(older.collapsed, true);
	assert.equal(older.active, true);
	assert.notEqual(older.internal, null);
});

test("olderRowsExist does not seed internal metadata on a run whose own head is loaded", () => {
	/* `[user, peer, tool]` has its opening user row on hand, so it condenses as
	 * an ordinary active bar without internal-episode metadata. */
	const rows = [
		user("ow-user"),
		peerRow("ow-peer"),
		tool("ow-tool", { phase: "running" }, "trace"),
	];
	const span = internalSpanOf(
		collapsePlan(rows, { live: true, olderRowsExist: true }),
		"ow-peer",
	);
	assert.equal(span.collapsed, true);
	assert.equal(span.active, true);
	assert.equal(span.internal, null);
});

test("olderRowsExist is part of the plan's options key", () => {
	/* Without it the caller's plan memo would not re-plan when a page lands. */
	assert.notEqual(
		collapsePlanOptionsKey({ live: true, olderRowsExist: true }),
		collapsePlanOptionsKey({ live: true, olderRowsExist: false }),
	);
	assert.equal(
		collapsePlanOptionsKey({ live: true }),
		collapsePlanOptionsKey({ live: true, olderRowsExist: false }),
		"omitted equals false",
	);
});

test("olderRowsThanWindow: either an unloaded page or a window-hidden head means older rows exist", () => {
	/*
	 * The caller's derivation of `olderRowsExist`, as a pure function so each arm
	 * is pinned in milliseconds. The `hidden > 0` arm is ALSO mount-tested
	 * (`rows hidden by the render window...` in the behaviour file, 362 rows); see
	 * the helper's doc comment for why that fixture has to be that tall.
	 */
	assert.equal(olderRowsThanWindow(true, 0), true, "hasMore alone");
	assert.equal(olderRowsThanWindow(true, 12), true, "hasMore wins over hidden");
	assert.equal(olderRowsThanWindow(false, 0), false, "nothing older anywhere");
	assert.equal(olderRowsThanWindow(false, 1), true, "hidden alone");
	assert.equal(
		olderRowsThanWindow(undefined, 0),
		false,
		"absent hasMore is false",
	);
	assert.equal(
		olderRowsThanWindow(undefined, 3),
		true,
		"absent hasMore, hidden",
	);
});

test("olderRowsExist seeds only the LIVE span: a settled head-cut bar is not an episode (R2-2)", () => {
	/* `[peer, 4 tools, answer]`, settled. It condenses as an ordinary bar whether
	 * or not older rows exist, so the seed must not change what it is: same key,
	 * no episode. Otherwise the head landing re-keys `qg:p` -> `seg:a`. */
	const rows = [
		peerRow("sl-peer"),
		tool("sl-t1"),
		tool("sl-t2"),
		tool("sl-t3"),
		tool("sl-t4"),
		answer("sl-final"),
	];
	const of = (older) =>
		internalSpanOf(
			collapsePlan(rows, { live: false, olderRowsExist: older }),
			"sl-peer",
		);
	const without = of(false);
	const withOlder = of(true);
	assert.equal(withOlder.internal, null, "not an episode");
	assert.equal(withOlder.key, without.key, "the same key either way");
	assert.equal(withOlder.collapsed, without.collapsed);
});

test("a live head-cut episode states minimum-only counts and no invented duration", () => {
	/* Restored from the original head-cut count test (R2-4): the live episode that
	 * the older-rows seed keeps condensed still counts one contained action, one
	 * receipt and no duration - the figures a cut span can honestly state. */
	const rows = [
		peerRow("lc-peer"),
		tool("lc-t", { phase: "running", durationS: 2.6 }),
	];
	const span = internalSpanOf(
		collapsePlan(rows, { live: true, olderRowsExist: true }),
		"lc-peer",
	);
	assert.equal(span.facts.actions, 1);
	assert.equal(span.internal.receipts, 1);
	assert.equal(
		span.facts.durationS,
		null,
		"a cut head cannot state a duration",
	);
});

test("paintedRows and widenTarget measure with the render's older-rows input (R2-3)", () => {
	/* The widen's currency must be the render's. With a run taller than the snap's
	 * reach the window edge lands on the peer, `hidden > 0`, the render condenses
	 * the live episode - so the metric must count it as hidden too. */
	const rows = [user("pw-user"), answer("pw-final")];
	for (let i = 0; i < 300; i += 1) rows.push(tool(`pw-pre-${i}`));
	rows.push(peerRow("pw-peer"));
	for (let i = 0; i < 58; i += 1) rows.push(tool(`pw-post-${i}`));
	rows.push(tool("pw-live", { phase: "running" }, "trace"));
	const opts = {
		step: 60,
		live: true,
		snapMaxExtra: 300,
		completedRunMaxExtra: 720,
	};
	const painted = paintedRows(rows, 60, opts);
	assert.ok(
		painted < 60,
		`the live episode is counted as hidden, got ${painted}`,
	);
});

// R3-2 architect ruling: older rows prove a cut, not an unseen settled answer.
// Keep the live-only seed; a settled fragment must wait for an actual answer
// anchor before a lone receipt can make it an internal episode.
test("R3-2: settled answerless head-cut receipt+tool work condenses as partial without internal metadata", () => {
	const rows = [
		peerRow("r3-peer"),
		tool("r3-t1"),
		tool("r3-t2"),
		tool("r3-t3"),
	];
	const span = internalSpanOf(
		collapsePlan(rows, { live: false, olderRowsExist: true }),
		"r3-peer",
	);
	assert.equal(
		span.collapsed,
		true,
		"head-cut tool work condenses immediately with partial honesty",
	);
	assert.equal(span.facts.partial, true);
	assert.equal(span.facts.durationS, null);
	assert.equal(
		span.internal,
		null,
		"older rows alone do not seed internal-episode metadata on a settled fragment",
	);
});

test("R3-2: settled receipt work folds once its preceding answer actually loads", () => {
	const rows = [
		answer("r3-anchor"),
		peerRow("r3-peer"),
		tool("r3-t1"),
		tool("r3-t2"),
		tool("r3-t3"),
	];
	const span = internalSpanOf(
		collapsePlan(rows, { live: false, olderRowsExist: true }),
		"r3-peer",
	);
	assert.equal(
		span.collapsed,
		true,
		"loaded settled answer establishes the continuation",
	);
	assert.equal(span.internal.receipts, 1);
});

test("R3: announcement ownership aliases only previously known qg episodes, with pinned exclusion and bounded refusals", () => {
	const origin = epV2("qg:ann-p", ["ann-p", "ann-t"]);
	const bounded = epV2("seg:ann-final", ["ann-p", "ann-t", "ann-t2"]);
	const prior = snapshotV2([origin], [origin.key], null, ["ann-final"]);
	assert.equal(
		aliasesV2(prior, [bounded], { outsideCurrentIds: ["ann-final"] })
			.episodes[0].key,
		origin.key,
	);
	// This is the effect's ownership predicate: UNKNOWN live keys never enter
	// knownKeys. Structural eligibility alone cannot burn their future sentence.
	const unannounced = snapshotV2([origin], []);
	assert.equal(unannounced.keys.size, 0);
	assert.equal(aliasesV2(unannounced, [bounded]).episodes[0].key, bounded.key);
	const swallowsPinned = epV2("seg:other", ["ann-p", "ann-t", "ann-final"]);
	assert.equal(
		aliasesV2(prior, [swallowsPinned]).episodes[0].key,
		"seg:other",
		"a prior visible anchor cannot become episode-private work",
	);
	const split = [epV2("seg:one", ["ann-p"]), epV2("seg:two", ["ann-t"])];
	assert.deepEqual(
		aliasesV2(prior, split).episodes.map((e) => e.key),
		["seg:one", "seg:two"],
	);
	const reorder = epV2("seg:order", ["ann-t", "ann-p"]);
	assert.equal(aliasesV2(prior, [reorder]).episodes[0].key, reorder.key);
	const lost = epV2("seg:lost", ["ann-t"]);
	assert.equal(aliasesV2(prior, [lost]).episodes[0].key, lost.key);
	const overflow = snapshotV2([
		epV2(
			"qg:overflow",
			Array.from({ length: 4097 }, (_, i) => `overflow-${i}`),
		),
	]);
	assert.equal(overflow.reason, "prior-id-limit");
	assert.equal(aliasesV2(overflow, [bounded]).reason, "prior-id-limit");
});

test("a peer turn whose only own row is a settled no_reply paints no bar, in either record order", () => {
	/*
	 * `[user][tools][answer][peer][no_reply]` is the reload order; the live path
	 * can land the peer record after the quiet row. Both leave a span with no
	 * label, count or duration, which must stay loose (its rows paint nothing)
	 * instead of becoming an empty check-and-chevron bar.
	 */
	const orders = {
		reload: [peerRow("p1"), quiet("q1")],
		live: [quiet("q1"), peerRow("p1")],
	};
	for (const [name, tail] of Object.entries(orders)) {
		const rows = [
			user("u1"),
			tool("t1", { durationS: 3 }, "trace"),
			answer("a1"),
			...tail,
		];
		const [plan] = planOf(rows).runs;
		for (const seg of plan.segments) {
			const empty =
				seg.label === null &&
				seg.facts.actions === 0 &&
				seg.facts.durationS === null &&
				seg.facts.group === null &&
				seg.internal === null;
			assert.equal(
				seg.collapsed && empty,
				false,
				`${name}: no empty collapsed bar (${seg.segmentIds})`,
			);
		}
		const work = plan.segments.find((seg) => seg.segmentIds.includes("t1"));
		assert.equal(work?.collapsed, true, `${name}: the real work bar remains`);
		assert.equal(work?.facts.actions, 1, `${name}: Took/actions unchanged`);
	}
});

const emptyBarsOf = (rows) =>
	planOf(rows).runs.flatMap((run) =>
		run.segments.filter(
			(seg) => seg.collapsed && seg.label === null && seg.facts.actions === 0,
		),
	);

test("a bare no_reply close after an unlabelled boundary paints no empty bar", () => {
	// Fails on main: a quiet close with no answer after a new user message
	// (and one after an answer) became a collapsed bar with nothing to show.
	assert.equal(
		emptyBarsOf([user("u1"), answer("a1"), user("u2"), quiet("q1")]).length,
		0,
	);
	assert.equal(emptyBarsOf([user("u1"), quiet("q1")]).length, 0);
	assert.equal(emptyBarsOf([user("u1"), answer("a1"), quiet("q1")]).length, 0);
});

test("a lone custom or supplement span stays loose instead of an empty bar", () => {
	// Deliberate widening: the predicate is not specific to no_reply.
	const custom = row(
		"c1",
		"custom",
		{
			customType: "job_result",
			level: "info",
			category: null,
		},
		"trace",
	);
	const supplement = row(
		"s1",
		"supplement",
		{
			anchor: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
			job: "3f9c1a7e5b20",
			version: 1,
		},
		"trace",
	);
	for (const r of [custom, supplement])
		assert.equal(emptyBarsOf([user("u1"), r]).length, 0, r.record.kind);
});

/*
 * A PENDING MUSIC JOB STAYS INLINE IN AN ORDINARY HUMAN TURN (desktop-app run
 * 42747060041, macOS step 16). The real app folded a queued `generate_music`
 * call under "1 action" with "1 job running", so the inline generating card
 * (`data-music-generating=<job>`) never mounted. The record carried the job id
 * the whole way; the base partition simply pinned material owners only inside
 * internal receipt episodes. The fixture is Core 859729bd's own output (see its
 * `_provenance`), run through the same reducer -> rows -> plan path the pane uses.
 */
test("a Core-shaped pending music job is not folded out of an ordinary turn", () => {
	const fixture = JSON.parse(
		readFileSync(
			new URL("./fixtures/music-pending-core-859729bd.json", import.meta.url),
			"utf8",
		),
	);
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: fixture.entries,
	});
	const call = state.records.find(
		(record) =>
			record.kind === "tool" &&
			record.toolCallId === fixture.core_tool_result.tool_call_id,
	);
	assert.ok(call, "the durable generate_music row projects to a tool record");
	assert.equal(call.details?.job_id, "11f41d8c66d0");
	assert.equal(call.details?.material, "music");
	const plan = collapsePlan(buildRows(state.records, []), { live: false });
	const hidden = plan.runs.flatMap((run) =>
		run.hidden.map((row) => row.record.id),
	);
	assert.ok(
		!hidden.includes(call.id),
		`the music job owner must paint inline, hidden=${JSON.stringify(hidden)}`,
	);

	// The live half: the same Core ToolResult as `tool_execution_end.result`.
	const live = [
		{ type: "agent_start", generation: 1 },
		{
			type: "tool_execution_start",
			tool_call_id: fixture.core_tool_result.tool_call_id,
			tool_name: "generate_music",
			args: { prompt: "Native owned pending" },
		},
		{
			type: "tool_execution_end",
			tool_call_id: fixture.core_tool_result.tool_call_id,
			tool_name: "generate_music",
			result: fixture.core_tool_result,
			is_error: false,
		},
	].reduce(
		(next, event, at) => applyEvent(next, event, TS + at),
		applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries: fixture.entries.slice(0, 1),
		}),
	);
	const liveCall = live.records.find(
		(record) => record.id === `tool:${fixture.core_tool_result.tool_call_id}`,
	);
	assert.equal(liveCall?.details?.job_id, "11f41d8c66d0");

	// A music call WITHOUT a job (a refusal) keeps the ordinary fold.
	const refused = structuredClone(fixture.entries);
	refused[2].payload.provider_payload.details = {
		capabilities: { models: [] },
	};
	const refusedState = applyHistoryPage(EMPTY_TRANSCRIPT, { entries: refused });
	const refusedPlan = collapsePlan(buildRows(refusedState.records, []), {
		live: false,
	});
	assert.ok(
		refusedPlan.runs
			.flatMap((run) => run.hidden.map((row) => row.record.id))
			.includes(call.id),
		"a job-less music call still folds",
	);
});

/*
 * A MUSIC JOB AFTER OTHER CALLS STAYS OUT OF THE ACTION FOLD (post-release QA on
 * v0.55.0, Q-1 on #1800). The normal agent turn reads guide://music-generation
 * and a skill or two BEFORE calling `generate_music`; that fourth call cleared
 * `FOLD_MIN_ACTIONS`, so the generating card sat inside a closed
 * "3 files · 1 generate_music" fold even though `collapsePlan` pinned the row.
 * These drive Core 859729bd's real music rows behind three real `read` calls,
 * through reducer -> rows -> foldRuns -> collapsePlan, with the transcript's own
 * `isTraceFoldable` predicate.
 */
const musicAfterReads = (mutate) => {
	const fixture = JSON.parse(
		readFileSync(
			new URL("./fixtures/music-pending-core-859729bd.json", import.meta.url),
			"utf8",
		),
	);
	const [userEntry, musicCall, musicResult, answer] = fixture.entries;
	const reads = [1, 2, 3].map((n) => ({
		id: `read-${n}`,
		path: `~/notes/file-${n}.md`,
	}));
	const at = (ts) => userEntry.ts + ts;
	const readCall = {
		id: "a-reads",
		ts: at(0.01),
		type: "message",
		payload: {
			kind: "message",
			role: "assistant",
			tool_calls: reads.map((r) => ({
				id: r.id,
				name: "read",
				arguments: { path: r.path },
			})),
			stop_reason: "toolUse",
		},
	};
	const readResults = reads.map((r, i) => ({
		id: `t-${r.id}`,
		ts: at(0.02 + i * 0.001),
		type: "message",
		payload: {
			kind: "message",
			role: "tool",
			content: [{ text: `contents of ${r.path}` }],
			tool_call_id: r.id,
			tool_name: "read",
		},
	}));
	const entries = [
		userEntry,
		readCall,
		...readResults,
		musicCall,
		musicResult,
		answer,
	];
	mutate?.(entries);
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, { entries });
	const rows = buildRows(state.records, []);
	const groups = foldRuns(rows, {
		nameOf: (row) => ledgerName(row.record),
		failedOf: () => false,
		isFoldable: (row) => isTraceFoldable(row.record),
	});
	const musicId = state.records.find(
		(r) => r.kind === "tool" && r.toolName === "generate_music",
	)?.id;
	const plan = collapsePlan(rows, { live: false });
	return { state, rows, groups, musicId, plan, fixture };
};

const foldedIdsOf = (groups) =>
	groups
		.filter((group) => group.kind === "run")
		.map((group) => group.rows.map((row) => row.record.id));

const looseIdsOf = (groups) =>
	groups.filter((group) => group.kind === "row").map((g) => g.row.record.id);

test("a running music job after three reads is not folded into their action group", () => {
	const { rows, groups, musicId, plan } = musicAfterReads();
	assert.ok(musicId, "the generate_music row projects to a tool record");
	const folds = foldedIdsOf(groups);
	assert.equal(folds.length, 1, JSON.stringify(folds));
	assert.deepEqual(
		folds[0],
		["tool:read-1", "tool:read-2", "tool:read-3"],
		"the reads still fold on their own count",
	);
	assert.ok(
		looseIdsOf(groups).includes(musicId),
		"the music call paints as its own row, outside any fold",
	);
	const hidden = plan.runs.flatMap((run) => run.hidden.map((r) => r.record.id));
	assert.ok(!hidden.includes(musicId), JSON.stringify(hidden));

	// NEGATIVE CONTROL: the pre-fix predicate - the transcript's exact old rule,
	// every non-quiet tool (canonical-transcript.tsx at 87cc0d9) - swallows the
	// music call into a four-action fold, which is the Q-1 frame.
	const before = foldRuns(rows, {
		nameOf: (row) => ledgerName(row.record),
		failedOf: () => false,
		isFoldable: (row) =>
			row.record.kind === "tool" && !isQuietTurnCall(row.record),
	});
	assert.ok(
		foldedIdsOf(before).some((ids) => ids.includes(musicId)),
		"control: the old wiring folds the music call",
	);
});

test("a finished music job after three reads stays out of the action fold too", () => {
	const { groups, musicId, plan } = musicAfterReads((entries) => {
		const result = entries.find((e) => e.id === "t-native-pending-result");
		result.payload.provider_payload.details = {
			...result.payload.provider_payload.details,
			stage: "completed",
			tracks: [{ id: "aud_1", status: "succeeded" }],
		};
	});
	assert.ok(looseIdsOf(groups).includes(musicId));
	assert.ok(!foldedIdsOf(groups).flat().includes(musicId));
	assert.ok(
		!plan.runs
			.flatMap((run) => run.hidden.map((r) => r.record.id))
			.includes(musicId),
	);
});

test("ordinary tool runs and a job-less music call still fold as before", () => {
	// A fourth ordinary call instead of the music job: one four-action fold.
	const { groups } = musicAfterReads((entries) => {
		const call = entries.find((e) => e.id === "a-native-pending-call");
		call.payload.tool_calls[0].name = "read";
		call.payload.tool_calls[0].arguments = { path: "~/notes/file-4.md" };
		const result = entries.find((e) => e.id === "t-native-pending-result");
		result.payload.tool_name = "read";
		result.payload.provider_payload = undefined;
	});
	const folds = foldedIdsOf(groups);
	assert.equal(folds.length, 1);
	assert.equal(folds[0].length, 4, JSON.stringify(folds));

	// A music call that registered NO job (a refusal) has no card to protect.
	const refused = musicAfterReads((entries) => {
		const result = entries.find((e) => e.id === "t-native-pending-result");
		result.payload.provider_payload.details = { capabilities: { models: [] } };
	});
	assert.ok(
		foldedIdsOf(refused.groups).some((ids) => ids.includes(refused.musicId)),
		"a job-less music call still folds with its neighbours",
	);
});

/*
 * AN IN-FLIGHT MUSIC CALL BREAKS THE RUN FROM ITS FIRST FRAME (agent review
 * round 1, R1 on #1893). Before the tool result lands the call has no `job_id`,
 * so `ownsDetachedMusicJob` cannot see it; were it foldable, the live fold would
 * form as "3 files · 1 generate_music" and then shrink to "3 files" when the
 * result arrived. Here the result and answer are dropped and the call is driven
 * live (`tool_execution_start`, no end), so the record is genuinely unfinished.
 */
test("an unfinished music call after three reads never joins their fold", () => {
	// The durable reads, then the music call driven live with no end event yet.
	const { state: readsOnly, fixture } = musicAfterReads((entries) => {
		const drop = new Set([
			"a-native-pending-call",
			"t-native-pending-result",
			"a-native-pending-answer",
		]);
		for (let i = entries.length - 1; i >= 0; i -= 1) {
			if (drop.has(entries[i].id)) entries.splice(i, 1);
		}
	});
	const callId = fixture.core_tool_result.tool_call_id;
	const live = [
		{ type: "agent_start", generation: 1 },
		{
			type: "tool_execution_start",
			tool_call_id: callId,
			tool_name: "generate_music",
			args: { prompt: "Native owned pending" },
		},
	].reduce((next, event, at) => applyEvent(next, event, TS + at), readsOnly);
	const rows = buildRows(live.records, []);
	const groups = foldRuns(rows, {
		nameOf: (row) => ledgerName(row.record),
		failedOf: () => false,
		isFoldable: (row) => isTraceFoldable(row.record),
	});
	const musicId = `tool:${callId}`;
	const record = live.records.find((r) => r.id === musicId);
	assert.ok(record, "the live generate_music call projects to a tool record");
	assert.notEqual(record.phase, "done", `phase is ${record.phase}`);
	assert.equal(
		record.details?.job_id,
		undefined,
		"no job id before the result",
	);
	assert.ok(
		looseIdsOf(groups).includes(musicId),
		"the unfinished music call paints as its own row",
	);
	assert.deepEqual(foldedIdsOf(groups), [
		["tool:read-1", "tool:read-2", "tool:read-3"],
	]);
	// Once it settles with a job the fold's membership is the same: no shrink.
	assert.deepEqual(foldedIdsOf(musicAfterReads().groups), foldedIdsOf(groups));
	// A music call that FINISHES with no job (a refusal) is still foldable.
	assert.equal(
		isTraceFoldable({ ...record, phase: "done", details: {} }),
		true,
	);
});

test("A2: snapWindowToRunBoundary preserves 720-row allowance for settled top run even while live tail run is active", () => {
	const snapTs = 1_760_000_000_000;
	const makeRow = (record, gap = "trace") => ({
		record,
		gap,
		closesTurn: false,
	});
	const userRec = (id, text, ts = snapTs) => ({
		kind: "user",
		id,
		ts,
		text,
		images: [],
	});
	const assistantRec = (id, text, extra = {}) => ({
		kind: "assistant",
		id,
		ts: snapTs + 1000,
		text,
		streaming: false,
		stopReason: "stop",
		error: false,
		...extra,
	});
	const toolRec = (id, extra = {}) => ({
		kind: "tool",
		id: `tool:${id}`,
		toolCallId: id,
		toolName: "read",
		intent: null,
		args: { path: `file-${id}.ts` },
		phase: "done",
		argumentBytes: 0,
		output: "ok",
		isError: false,
		durationS: 0.2,
		startedAt: snapTs + 200,
		endedAt: snapTs + 400,
		ts: snapTs + 200,
		images: [],
		added: 0,
		removed: 0,
		diff: null,
		diffTruncatedRows: 0,
		diffFull: null,
		stopped: false,
		notRunReason: null,
		notRunKind: null,
		neverSent: false,
		...extra,
	});

	// Settled top run: 1 user + 400 tools + 1 closing answer = 402 rows.
	const settledRun = [
		makeRow(userRec("u1", "first", snapTs), "first"),
		...Array.from({ length: 400 }, (_, i) =>
			makeRow(
				toolRec(`s-${i}`, { ts: snapTs + 100 + i }),
				i === 0 ? "turn" : "trace",
			),
		),
		makeRow(
			assistantRec("a1", "settled answer", { ts: snapTs + 10_000 }),
			"item",
		),
	];
	// New live tail run: 1 user + 10 running/recent tools = 11 rows.
	const liveTail = [
		makeRow(userRec("u2", "second", snapTs + 20_000), "turn"),
		...Array.from({ length: 10 }, (_, i) =>
			makeRow(
				toolRec(`l-${i}`, {
					ts: snapTs + 20_100 + i,
					phase: i === 9 ? "running" : "done",
				}),
				i === 0 ? "turn" : "trace",
			),
		),
	];
	const allRows = [...settledRun, ...liveTail]; // 413 rows total
	// Window of 60 lands at index 353 (inside settledRun, extra = 353 > 300, <= 720).
	const snappedIdle = snapWindowToRunBoundary(allRows, 60, 300, 720, false);
	const snappedLive = snapWindowToRunBoundary(allRows, 60, 300, 720, true);
	assert.equal(snappedIdle, allRows.length);
	assert.equal(
		snappedLive,
		allRows.length,
		"sending a new live message must not slice rows off a settled older run at the window top",
	);

	// Control: when the 402-row run ITSELF is the live tail run, cap stays at maxExtra (300).
	const liveBigRun = [
		makeRow(userRec("u-big", "big live", snapTs), "first"),
		...Array.from({ length: 400 }, (_, i) =>
			makeRow(
				toolRec(`b-${i}`, {
					ts: snapTs + 100 + i,
					phase: i === 399 ? "running" : "done",
				}),
				i === 0 ? "turn" : "trace",
			),
		),
	];
	assert.equal(
		snapWindowToRunBoundary(liveBigRun, 60, 300, 720, true),
		60,
		"in-flight tail run itself remains bounded by maxExtra (300)",
	);
});

test("trimSegmentReplacedRow recomputes duration, summary, phantom-bar suppression, partially hydrated placeholders, and quiet-group rowIds", () => {
	// 1. [read(0.1s), ask(relay, 2.5s)] -> trimming ask drops the 2.5s duration and
	// "1 question" count so the remaining read summarizes as "Explored 1 file".
	const readAskRows = [
		user("u-trim-1"),
		tool(
			"tool:read-fast",
			{
				toolName: "read",
				args: { path: "foo.ts" },
				intent: "Reading foo",
				durationS: 0.1,
			},
			"turn",
		),
		tool(
			"tool:ask-slow",
			{
				toolName: "ask",
				args: { relay: "origin/a-1" },
				intent: "Relaying approval",
				durationS: 2.5,
			},
			"trace",
		),
		answer("a-trim-1"),
	];
	const readAskPlan = collapsePlan(readAskRows, {
		live: false,
		inlineBoundaryAfter: new Set(["tool:ask-slow"]),
	});
	const readAskSeg = readAskPlan.runs[0].segments[0];
	assert.equal(readAskSeg.facts.durationS, 2.6);
	assert.equal(readAskSeg.facts.title, "1 file · 1 question");
	const trimmedRead = trimSegmentReplacedRow(readAskSeg, "tool:ask-slow");
	assert.ok(trimmedRead, "read row remains collapsible");
	assert.equal(trimmedRead.facts.actions, 1);
	assert.equal(
		trimmedRead.facts.durationS,
		null,
		"0.1s read below 1s threshold must not retain ask's 2.5s duration",
	);
	assert.equal(trimmedRead.facts.title, "Explored 1 file");
	assert.deepEqual(
		trimmedRead.facts.countUnits.map((u) => `${u.key}:${u.count}`),
		["class:files:1"],
	);
	assert.equal(trimmedRead.facts.proseSummary, "Explored 1 file");
	assert.deepEqual(trimmedRead.facts.intents, ["Reading foo"]);
	assert.deepEqual(trimmedRead.segmentIds, ["tool:read-fast"]);

	// 2. [custom_note, ask(relay, 2.0s)] -> trimming ask leaves 0 actions and null
	// duration so trimSegmentReplacedRow returns null (no phantom "Worked for 2s" bar).
	const noteAskRows = [
		user("u-trim-2"),
		row(
			"note-1",
			"custom",
			{ customType: "system_notice", level: "info", text: "Background notice" },
			"turn",
		),
		tool(
			"tool:ask-note",
			{
				toolName: "ask",
				args: { relay: "origin/a-2" },
				intent: "Relaying note ask",
				durationS: 2.0,
			},
			"trace",
		),
		answer("a-trim-2"),
	];
	const noteAskPlan = collapsePlan(noteAskRows, {
		live: false,
		inlineBoundaryAfter: new Set(["tool:ask-note"]),
	});
	const noteAskSeg = noteAskPlan.runs[0].segments[0];
	assert.deepEqual(noteAskSeg.segmentIds, ["note-1", "tool:ask-note"]);
	assert.equal(noteAskSeg.facts.durationS, 2.0);
	assert.equal(
		trimSegmentReplacedRow(noteAskSeg, "tool:ask-note"),
		null,
		"non-receipt custom row alone after trimming ask must not paint a phantom 0-action bar",
	);

	// 3. Partially hydrated [collapsed_segment(hydratedIds: ["tool:h1"]), tool:h1, ask] ->
	// trimming ask strips placeholder-owned hydratedIds and hits the sole-placeholder path
	// without double-counting tool:h1 or leaking the ask's intent/duration.
	const phRecord = {
		kind: "collapsed_segment",
		id: "seg-ph-1",
		ts: TS + 10,
		runKey: "a-trim-3",
		segmentKey: "seg:ph-1",
		firstId: "tool:h1",
		spanStartId: "entry-h1",
		spanEndId: "entry-h2",
		firstSeq: 1,
		lastSeq: 2,
		firstTs: TS + 10,
		lastTs: TS + 12,
		rowCount: 2,
		paintableCount: 2,
		afterAnswer: false,
		labelKind: null,
		internal: null,
		group: null,
		completed: true,
		sawWork: true,
		closesQuietly: false,
		stampTs: null,
		actionCount: 2,
		crossSessionActionCount: 0,
		actionBuckets: [{ name: "read", count: 2 }],
		failedCount: 0,
		workedSeconds: 0.4,
		crossSessionWorkedSeconds: 0,
		partial: false,
		complete: true,
		intents: ["Inspecting schema"],
		receiptSender: null,
		media: [],
		mediaCount: 0,
		hydratedIds: ["tool:h1"],
		continuationAfterId: "entry-h1",
		remainingRows: 1,
	};
	const phRows = [
		user("u-trim-3"),
		{ record: phRecord, gap: "turn", closesTurn: false },
		tool(
			"tool:h1",
			{
				toolName: "read",
				args: { path: "schema.ts" },
				intent: "Hydrated read intent",
				durationS: 0.2,
			},
			"trace",
		),
		tool(
			"tool:ask-ph",
			{
				toolName: "ask",
				args: { relay: "origin/a-3" },
				intent: "Relaying schema ask",
				durationS: 3.0,
			},
			"trace",
		),
		answer("a-trim-3"),
	];
	const phPlan = collapsePlan(phRows, {
		live: false,
		inlineBoundaryAfter: new Set(["tool:ask-ph"]),
	});
	const phSeg = phPlan.runs[0].segments[0];
	const trimmedPh = trimSegmentReplacedRow(phSeg, "tool:ask-ph");
	assert.ok(trimmedPh, "partially hydrated placeholder bar survives trim");
	assert.equal(
		trimmedPh.facts.actions,
		2,
		"does not double-count hydrated row",
	);
	assert.equal(trimmedPh.facts.durationS, null, "drops ask 3s duration");
	assert.deepEqual(trimmedPh.facts.intents, ["Inspecting schema"]);
	assert.equal(trimmedPh.facts.proseSummary, "Explored 2 files");

	// 4. Quiet group [peer1, read(1.5s), peer2] -> trimming a row drops it from
	// facts.group.rowIds, recomputes group.actions down to 0, and clears durationS.
	const qgRows = [
		user("u-qg"),
		peerRow("peer-1", { ts: TS + 100 }),
		tool(
			"tool:qg-read",
			{
				ts: TS + 102,
				phase: "done",
				toolName: "read",
				args: { path: "notes.md" },
				durationS: 1.5,
			},
			"trace",
		),
		peerRow("peer-2", { ts: TS + 105 }),
		answer("a-qg", { ts: TS + 110 }),
	];
	const qgPlan = collapsePlan(qgRows, { live: false });
	const qgSeg = qgPlan.runs[0].segments[0];
	assert.ok(qgSeg.facts.group, "segment forms a quiet group");
	assert.deepEqual(qgSeg.facts.group.rowIds, [
		"peer-1",
		"tool:qg-read",
		"peer-2",
	]);
	assert.equal(qgSeg.facts.group.actions, 1);
	assert.equal(qgSeg.facts.durationS, 1.5);
	const trimmedQg = trimSegmentReplacedRow(qgSeg, "tool:qg-read");
	assert.ok(trimmedQg?.facts.group);
	assert.deepEqual(trimmedQg.facts.group.rowIds, ["peer-1", "peer-2"]);
	assert.equal(trimmedQg.facts.group.count, 2);
	assert.equal(trimmedQg.facts.group.actions, 0);
	assert.equal(trimmedQg.facts.actions, 0);
	assert.equal(trimmedQg.facts.durationS, null);

	// 5. trimSegmentRows advances firstId when removing the segment's leading row.
	const leadTrim = trimSegmentRows(
		readAskSeg,
		new Set(["tool:read-fast"]),
		false,
		"tool:ask-slow",
	);
	assert.ok(leadTrim);
	assert.equal(leadTrim.firstId, "tool:ask-slow");
	assert.deepEqual(leadTrim.segmentIds, ["tool:ask-slow"]);
});

/* ---------------- wake / invocation separation & timing ------------------ */

test("FM-1 (screenshot repro): live wake after settled quiet wake keeps separate bar, fresh clock, and zero stale intents", () => {
	const NOW = TS + 4 * 3600 * 1000;
	const FOUR_HOURS_AGO = TS;
	const rows = [
		user("u-fm1", { ts: FOUR_HOURS_AGO - 60_000 }),
		answer("a-fm1", {
			ts: FOUR_HOURS_AGO - 50_000,
			stopReason: "stop",
			text: "Yesterday answer",
		}),
		peerRow("p-aida", {
			ts: FOUR_HOURS_AGO - 30_000,
			sender: { conversationName: "Aida" },
		}),
		row("inc-mcp", "custom", {
			ts: FOUR_HOURS_AGO - 20_000,
			customType: "session_mcp_unavailable",
			level: "error",
			text: "session mcp unavailable",
		}),
		row(
			"w1",
			"wake",
			{ ts: FOUR_HOURS_AGO, text: "Scheduled wake 1" },
			"trace",
		),
		tool(
			"t1",
			{
				ts: FOUR_HOURS_AGO + 4_000,
				durationS: 4,
				phase: "done",
				intent: "Old check",
			},
			"trace",
		),
		quiet("q1", { ts: FOUR_HOURS_AGO + 5_000 }),
		row("w2", "wake", { ts: NOW - 1_000, text: "Scheduled wake 2" }, "trace"),
		tool(
			"t2a",
			{
				ts: NOW - 500,
				phase: "composing",
				startedAt: null,
				endedAt: null,
				durationS: null,
				intent: null,
			},
			"trace",
		),
		tool(
			"t2b",
			{
				ts: NOW,
				phase: "composing",
				startedAt: null,
				endedAt: null,
				durationS: null,
				intent: null,
			},
			"trace",
		),
	];
	const [run] = collapsePlan(rows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW - 1_000,
	}).runs;
	assert.equal(
		run.segments.length,
		3,
		"Aida peer + settled wake1 + active wake2",
	);

	const [aidaSeg, oldWakeSeg, liveWakeSeg] = run.segments;
	assert.equal(aidaSeg.facts.receiptSender, "Aida");
	assert.equal(aidaSeg.active, false);

	assert.deepEqual(oldWakeSeg.segmentIds, ["w1", "t1", "q1"]);
	assert.equal(oldWakeSeg.key, "qg:w1");
	assert.equal(oldWakeSeg.active, false);
	assert.equal(oldWakeSeg.turnActive, false);
	assert.equal(oldWakeSeg.completed, true);
	assert.equal(oldWakeSeg.facts.durationS, 4);
	assert.deepEqual(oldWakeSeg.facts.intents, ["Old check"]);

	assert.deepEqual(liveWakeSeg.segmentIds, ["w2", "t2a", "t2b"]);
	assert.equal(liveWakeSeg.key, "qg:w2");
	assert.equal(liveWakeSeg.active, true);
	assert.equal(liveWakeSeg.turnActive, true);
	assert.equal(liveWakeSeg.completed, false);
	assert.equal(liveWakeSeg.facts.inFlightComposingCount, 2);
	assert.equal(
		liveWakeSeg.facts.activeStartedAtMs,
		NOW - 500,
		"active timer starts from wake2/composing1, NEVER 4 hours ago",
	);
	assert.deepEqual(liveWakeSeg.facts.intents, []);
	assert.equal(liveWakeSeg.facts.latestIntent, null);
});

test("FM-2: collapsed_segment with closesQuietly=true stays single-placeholder settled ahead of a live wake", () => {
	const NOW = TS + 4 * 3600 * 1000;
	const collapsedWake = {
		kind: "collapsed_segment",
		id: "seg-span:w1",
		ts: TS,
		segmentKey: "qg:w1",
		firstId: "w1",
		spanStartId: "w1",
		spanEndId: "q1",
		rowCount: 3,
		paintableCount: 3,
		sawWork: true,
		isStep: true,
		closesQuietly: true,
		quietCloseId: "q1",
		afterAnswer: true,
		completed: true,
		hasNarrationRows: false,
		allCrossSession: false,
		labelKind: { kind: "wake" },
		actionCount: 1,
		failedCount: 0,
		workedSeconds: 4,
		partial: false,
		complete: true,
		crossSessionActionCount: 0,
		crossSessionWorkedSeconds: 0,
		actionBuckets: [{ name: "bash", count: 1 }],
		intents: ["Old"],
		receiptSender: null,
		group: null,
		internal: { receipts: 1, firstTs: TS, live: false, unsettled: false },
		hasInternalOrigin: true,
		exitsReceiptContext: true,
		media: [],
		mediaCount: 0,
		stampTs: null,
		carriesTurnHead: false,
	};
	const rows = [
		user("u-fm2", { ts: TS - 60_000 }),
		answer("a-fm2", { ts: TS - 50_000, stopReason: "stop" }),
		{ record: collapsedWake, gap: "item", closesTurn: false },
		row("w2", "wake", { ts: NOW - 1_000, text: "Wake 2" }, "trace"),
		tool(
			"t2",
			{
				ts: NOW - 200,
				phase: "composing",
				startedAt: null,
				endedAt: null,
				durationS: null,
				intent: "Fresh work",
			},
			"trace",
		),
	];
	const [run] = collapsePlan(rows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW - 1_000,
	}).runs;
	assert.equal(run.segments.length, 2);
	const [settledPh, liveTail] = run.segments;
	assert.equal(settledPh.key, "qg:w1");
	assert.equal(settledPh.active, false);
	assert.equal(settledPh.turnActive, false);
	assert.equal(settledPh.completed, true);
	assert.deepEqual(settledPh.facts.intents, ["Old"]);
	assert.equal(settledPh.collapsedSpan?.spanStartId, "w1");

	assert.equal(liveTail.key, "qg:w2");
	assert.equal(liveTail.active, true);
	assert.equal(liveTail.turnActive, true);
	assert.equal(liveTail.facts.activeStartedAtMs, NOW - 200);
	assert.deepEqual(liveTail.facts.intents, ["Fresh work"]);
	assert.equal(liveTail.facts.latestIntent, "Fresh work");
});

test("FM-3: hidden wake (no wake row) after quiet close separates cleanly into settled prefix and live bar", () => {
	const NOW = TS + 4 * 3600 * 1000;
	const rows = [
		user("u-fm3", { ts: TS - 60_000 }),
		answer("a-fm3", { ts: TS - 50_000, stopReason: "stop" }),
		row("w1", "wake", { ts: TS, text: "Wake 1" }, "trace"),
		tool("t1", { ts: TS + 3_000, durationS: 3, intent: "Old check" }, "trace"),
		quiet("q1", { ts: TS + 4_000 }),
		tool(
			"t2",
			{
				ts: NOW,
				phase: "composing",
				startedAt: null,
				endedAt: null,
				durationS: null,
				intent: null,
			},
			"trace",
		),
	];
	const [run] = collapsePlan(rows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW - 500,
	}).runs;
	assert.equal(run.segments.length, 2);
	assert.deepEqual(run.segments[0].segmentIds, ["w1", "t1", "q1"]);
	assert.equal(run.segments[0].active, false);
	assert.equal(run.segments[0].key, "qg:w1");
	assert.deepEqual(run.segments[1].segmentIds, ["t2"]);
	assert.equal(run.segments[1].active, true);
	assert.equal(run.segments[1].key, "qg:t2");
	assert.equal(run.segments[1].facts.activeStartedAtMs, NOW);
	assert.deepEqual(run.segments[1].facts.intents, []);
});

test("FM-4 & FM-5: non-no_reply silent-end wake separates via wire invocation_start, live agent_start, and legacy activeTurnStartedAtMs fallback + clamp", () => {
	const NOW = TS + 4 * 3600 * 1000;

	// A. Wire `entry.invocation_start: true` via applyHistoryPage (sparse on records).
	const wireState = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "u-w",
				ts: (TS - 60_000) / 1000,
				type: "message",
				payload: { role: "user", content: [{ type: "text", text: "Monitor" }] },
			},
			{
				id: "a-w",
				ts: (TS - 50_000) / 1000,
				type: "message",
				payload: {
					role: "assistant",
					content: [{ type: "text", text: "Armed." }],
					stop_reason: "stop",
				},
			},
			{
				id: "w1-w",
				ts: TS / 1000,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "wake_prompt",
					details: { text: "Wake 1" },
				},
			},
			{
				id: "t1-w",
				ts: (TS + 4_000) / 1000,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "c1",
					tool_name: "bash",
					content: [{ type: "text", text: "ok" }],
					is_error: false,
					provider_payload: { duration_s: 4, intent: "Old poll" },
				},
			},
			{
				id: "w2-w",
				ts: (NOW - 1_000) / 1000,
				type: "message",
				invocation_start: true,
				payload: {
					kind: "custom",
					custom_type: "wake_prompt",
					details: { text: "Wake 2" },
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	const w1Rec = wireState.records.find((r) => r.id === "w1-w");
	const w2Rec = wireState.records.find((r) => r.id === "w2-w");
	assert.equal(
		"invocationStart" in w1Rec,
		false,
		"invocationStart omitted when absent",
	);
	assert.equal(
		w2Rec?.invocationStart,
		true,
		"wire invocation_start stamps record",
	);
	const wireLive = applyEvent(
		wireState,
		{
			type: "tool_call_compose",
			tool_call_id: "c2",
			tool_name: "bash",
			argument_bytes: 16,
		},
		NOW,
	);
	const wirePlan = collapsePlan(buildRows(wireLive.records, []), {
		live: true,
		activeTurn: true,
	}).runs[0];
	assert.equal(
		wirePlan.segments.length,
		2,
		"wire invocationStart splits non-no_reply wakes",
	);
	assert.deepEqual(wirePlan.segments[0].segmentIds, ["w1-w", "tool:c1"]);
	assert.equal(wirePlan.segments[0].active, false);
	assert.equal(wirePlan.segments[0].turnActive, false);
	assert.deepEqual(wirePlan.segments[1].segmentIds, ["w2-w", "tool:c2"]);
	assert.equal(wirePlan.segments[1].active, true);
	assert.equal(wirePlan.segments[1].facts.activeStartedAtMs, NOW);

	// B. Live `agent_start` stamps first paintable work record (skipping empty
	// assistant shell), survives tool updates/rekey/older-core refresh, and clears
	// on agent_end / authoritative replace / applyLiveSeed.
	let liveState = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "u-l",
				ts: (TS - 60_000) / 1000,
				type: "message",
				payload: { role: "user", content: [{ type: "text", text: "Watch" }] },
			},
			{
				id: "a-l",
				ts: (TS - 50_000) / 1000,
				type: "message",
				payload: {
					role: "assistant",
					content: [{ type: "text", text: "Watching." }],
					stop_reason: "stop",
				},
			},
			{
				id: "w1-l",
				ts: TS / 1000,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "wake_prompt",
					details: { text: "Old wake" },
				},
			},
			{
				id: "t1-l",
				ts: (TS + 4_000) / 1000,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "old-c1",
					tool_name: "bash",
					content: [{ type: "text", text: "ok" }],
					is_error: false,
					provider_payload: { duration_s: 4 },
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	liveState = applyEvent(
		liveState,
		{ type: "agent_start", generation: 2 },
		NOW - 800,
	);
	assert.equal(liveState.pendingInvocationStart, true);
	// Empty assistant shell must NOT consume pendingInvocationStart.
	liveState = applyEvent(
		liveState,
		{
			type: "message_start",
			message: { id: "a-empty", role: "assistant", content: [] },
		},
		NOW - 700,
	);
	assert.equal(liveState.pendingInvocationStart, true);
	// First composing placeholder consumes pendingInvocationStart and survives rekey + start.
	liveState = applyEvent(
		liveState,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "bash",
			argument_bytes: 12,
		},
		NOW - 600,
	);
	assert.equal(liveState.pendingInvocationStart, undefined);
	assert.equal(
		liveState.records.find((r) => r.id === "tool:compose:0")?.invocationStart,
		true,
	);
	liveState = applyEvent(
		liveState,
		{
			type: "tool_call_compose",
			tool_call_id: "new-c2",
			supersedes_tool_call_id: "compose:0",
			tool_name: "bash",
			argument_bytes: 24,
			dictation_complete: true,
		},
		NOW - 500,
	);
	assert.equal(
		liveState.records.find((r) => r.id === "tool:new-c2")?.invocationStart,
		true,
		"supersedesRekey preserves invocationStart",
	);
	liveState = applyEvent(
		liveState,
		{
			type: "tool_execution_start",
			tool_call_id: "new-c2",
			tool_name: "bash",
			args: { command: "ls" },
			started_at_epoch: (NOW - 400) / 1000,
		},
		NOW - 400,
	);
	assert.equal(
		liveState.records.find((r) => r.id === "tool:new-c2")?.invocationStart,
		true,
		"tool_execution_start preserves invocationStart",
	);
	const liveAgentStartPlan = collapsePlan(buildRows(liveState.records, []), {
		live: true,
		activeTurn: true,
	}).runs[0];
	assert.equal(liveAgentStartPlan.segments.length, 2);
	assert.deepEqual(liveAgentStartPlan.segments[0].segmentIds, [
		"w1-l",
		"tool:old-c1",
	]);
	assert.equal(liveAgentStartPlan.segments[0].active, false);
	assert.equal(liveAgentStartPlan.segments[0].turnActive, false);
	assert.deepEqual(liveAgentStartPlan.segments[1].segmentIds, ["tool:new-c2"]);
	assert.equal(liveAgentStartPlan.segments[1].active, true);
	assert.equal(
		liveAgentStartPlan.segments[1].facts.activeStartedAtMs,
		NOW - 400,
	);

	// agent_start followed by non-reset history_delta stamps the newly arriving
	// live wake_prompt receipt directly, and clears pendingInvocationStart.
	let deltaState = applyEvent(
		liveState,
		{ type: "agent_start", generation: 3 },
		NOW,
	);
	assert.equal(deltaState.pendingInvocationStart, true);
	deltaState = applyEvent(
		deltaState,
		{
			type: "history_delta",
			reset: false,
			messages: [
				{
					id: "w3-delta",
					custom_type: "wake_prompt",
					details: { text: "Live delta wake" },
				},
			],
		},
		NOW + 50,
	);
	assert.equal(deltaState.pendingInvocationStart, undefined);
	assert.equal(
		deltaState.records.find((r) => r.id === "w3-delta")?.invocationStart,
		true,
		"non-reset history_delta consumes pendingInvocationStart onto new wake",
	);

	// agent_start followed by agent_end clears pending flag.
	const pendingThenEnded = applyEvent(
		applyEvent(deltaState, { type: "agent_start", generation: 4 }, NOW + 60),
		{ type: "agent_end", generation: 4 },
		NOW + 100,
	);
	assert.equal(pendingThenEnded.pendingInvocationStart, undefined);

	// C. Legacy/old-core fallback: NO no_reply, NO invocationStart -> splits via activeTurnStartedAtMs.
	const legacyRows = [
		user("u-leg", { ts: TS - 60_000 }),
		answer("a-leg", { ts: TS - 50_000, stopReason: "stop" }),
		tool(
			"t-old",
			{ ts: TS, endedAt: TS + 4_000, durationS: 4, intent: "Old" },
			"trace",
		),
		tool(
			"t-new",
			{
				ts: NOW,
				phase: "composing",
				startedAt: null,
				endedAt: null,
				durationS: null,
				intent: "New",
			},
			"trace",
		),
	];
	const [legacyRun] = collapsePlan(legacyRows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW - 5_000,
	}).runs;
	assert.equal(legacyRun.segments.length, 2);
	assert.deepEqual(legacyRun.segments[0].segmentIds, ["t-old"]);
	assert.equal(legacyRun.segments[0].active, false);
	assert.equal(legacyRun.segments[0].turnActive, false);
	assert.deepEqual(legacyRun.segments[1].segmentIds, ["t-new"]);
	assert.equal(legacyRun.segments[1].active, true);
	assert.equal(legacyRun.segments[1].facts.activeStartedAtMs, NOW);
	assert.deepEqual(legacyRun.segments[1].facts.intents, ["New"]);

	// Defense-in-depth clamp in factsOf: even an unsplit single-row active bar
	// with a stale 4h-old timestamp clamps activeStartedAtMs to activeTurnStartedAtMs.
	const clampedRows = [
		user("u-clamp", { ts: TS - 60_000 }),
		tool("t-stale", {
			ts: TS,
			phase: "composing",
			startedAt: null,
			endedAt: null,
			durationS: null,
		}),
	];
	const [clampedRun] = collapsePlan(clampedRows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW - 3_000,
	}).runs;
	assert.equal(clampedRun.segments.length, 1);
	assert.equal(clampedRun.segments[0].active, true);
	assert.equal(clampedRun.segments[0].facts.activeStartedAtMs, NOW - 3_000);
});

test("FM-7 (negative control): mid-turn busy=true wake stays in ONE bar anchored to the turn's first tool", () => {
	const NOW = TS + 60_000;
	const rows = [
		user("u-fm7", { ts: NOW - 30_000 }),
		tool(
			"t1",
			{
				ts: NOW - 28_000,
				startedAt: NOW - 28_000,
				endedAt: NOW - 26_000,
				durationS: 2,
				phase: "done",
				intent: "First step",
			},
			"turn",
		),
		row("w-busy", "wake", { ts: NOW - 15_000, text: "Mid-turn wake" }, "trace"),
		tool(
			"t2",
			{
				ts: NOW - 12_000,
				startedAt: NOW - 12_000,
				endedAt: null,
				durationS: null,
				phase: "running",
				intent: "Second step",
			},
			"trace",
		),
	];
	const [run] = collapsePlan(rows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW - 30_000,
	}).runs;
	assert.equal(
		run.segments.length,
		1,
		"mid-turn wake must NOT split the active turn",
	);
	assert.deepEqual(run.segments[0].segmentIds, ["t1", "w-busy", "t2"]);
	assert.equal(run.segments[0].active, true);
	assert.equal(
		run.segments[0].facts.activeStartedAtMs,
		NOW - 28_000,
		"clock stays anchored to T1",
	);
	assert.deepEqual(run.segments[0].facts.intents, [
		"First step",
		"Second step",
	]);
});

test("FM-8: settled answering wake after quiet wake renders two distinct bars with separate intents and durations", () => {
	const NOW = TS + 4 * 3600 * 1000;
	const rows = [
		user("u-fm8", { ts: TS - 60_000 }),
		row("w1", "wake", { ts: TS, text: "Wake 1" }, "turn"),
		tool("t1", { ts: TS + 20_000, durationS: 20, intent: "Old" }, "trace"),
		quiet("q1", { ts: TS + 21_000 }),
		row("w2", "wake", { ts: NOW, text: "Wake 2" }, "trace"),
		tool("t2", { ts: NOW + 10_000, durationS: 10, intent: "New" }, "trace"),
		answer("a-fm8", { ts: NOW + 11_000, stopReason: "stop", text: "Done." }),
	];
	const [run] = collapsePlan(rows, { live: false }).runs;
	assert.equal(run.segments.length, 2);
	const [quietBar, answerBar] = run.segments;
	assert.notEqual(quietBar.key, answerBar.key, "distinct keys");
	assert.deepEqual(quietBar.segmentIds, ["w1", "t1", "q1"]);
	assert.equal(quietBar.completed, true);
	assert.equal(quietBar.facts.durationS, 20);
	assert.deepEqual(quietBar.facts.intents, ["Old"]);

	assert.deepEqual(answerBar.segmentIds, ["w2", "t2"]);
	assert.equal(answerBar.facts.durationS, 10);
	assert.deepEqual(answerBar.facts.intents, ["New"]);
	assert.equal(answerBar.facts.latestIntent, "New");
	assert.equal(answerBar.key, "seg:a-fm8");

	// Non-newest run with a 1-row tail >5m after a quiet close and no visible row after it must never collide on key.
	const twoRunRows = [
		user("u-old", { ts: TS - 60_000 }),
		row("w-old1", "wake", { ts: TS, text: "Old 1" }, "turn"),
		tool("t-old1", { ts: TS + 2_000, durationS: 2 }, "trace"),
		quiet("q-old1", { ts: TS + 3_000 }),
		tool("t-old2", { ts: TS + 10 * 60_000, durationS: 5 }, "trace"),
		user("u-new", { ts: NOW }),
		answer("a-new", { ts: NOW + 1_000, stopReason: "stop" }),
	];
	const oldRun = collapsePlan(twoRunRows, { live: false }).runs[0];
	assert.equal(oldRun.segments.length, 2);
	assert.notEqual(
		oldRun.segments[0].key,
		oldRun.segments[1].key,
		"split prefix and 1-row tail in a non-newest run keep unique keys",
	);
});

test("clock skew safety: live wake arriving slightly before agent_start / activeTurnStartedAtMs stays attached to its tools", () => {
	const NOW = TS + 4 * 3600 * 1000;
	// Case 1: wake ts is 500ms before activeTurnStartedAtMs (within 2s skew floor), no prior wake.
	const skewRows = [
		user("u-skew", { ts: TS - 60_000 }),
		answer("a-skew", { ts: TS - 50_000, stopReason: "stop" }),
		row("w-skew", "wake", { ts: NOW - 500, text: "Wake" }, "item"),
		tool(
			"t-skew",
			{
				ts: NOW + 200,
				phase: "composing",
				startedAt: null,
				endedAt: null,
				durationS: null,
			},
			"trace",
		),
	];
	const [skewRun] = collapsePlan(skewRows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW,
	}).runs;
	assert.equal(skewRun.segments.length, 1, "500ms skew does not orphan wake");
	assert.deepEqual(skewRun.segments[0].segmentIds, ["w-skew", "t-skew"]);

	// Case 2: wake arrived 4s before agent_start (within 10s adjacency window) AND
	// tool carries live `invocationStart: true` -> step-back keeps wake attached.
	const queueDelayRows = [
		user("u-qdelay", { ts: TS - 60_000 }),
		answer("a-qdelay", { ts: TS - 50_000, stopReason: "stop" }),
		row("w-prior", "wake", { ts: TS, text: "Prior wake" }, "item"),
		tool("t-prior", { ts: TS + 2_000, durationS: 2 }, "trace"),
		row("w-cur", "wake", { ts: NOW - 4_000, text: "Current wake" }, "trace"),
		tool(
			"t-cur",
			{
				ts: NOW + 200,
				phase: "composing",
				startedAt: null,
				endedAt: null,
				durationS: null,
				invocationStart: true,
			},
			"trace",
		),
	];
	const [queueRun] = collapsePlan(queueDelayRows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW,
	}).runs;
	assert.equal(queueRun.segments.length, 2);
	assert.deepEqual(queueRun.segments[0].segmentIds, ["w-prior", "t-prior"]);
	assert.deepEqual(
		queueRun.segments[1].segmentIds,
		["w-cur", "t-cur"],
		"adjacent current wake stays attached to its own tool",
	);
});

/* ---------------- Wave 1 remediation regressions (R1-R7, D1) ------------- */

test("R1: durable invocation_start carries past hidden/catchup wakes and empty tool-call-only assistant rows (same-page, span hydration, and cross-page argsByCall)", () => {
	const NOW = TS + 4 * 3600 * 1000;
	const priorEntries = [
		{
			id: "u-r1",
			ts: (TS - 60_000) / 1000,
			type: "message",
			payload: { role: "user", content: [{ type: "text", text: "Monitor" }] },
		},
		{
			id: "a-r1",
			ts: (TS - 50_000) / 1000,
			type: "message",
			payload: {
				role: "assistant",
				content: [{ type: "text", text: "Ready." }],
				stop_reason: "stop",
			},
		},
		{
			id: "w1-r1",
			ts: TS / 1000,
			type: "message",
			payload: {
				kind: "custom",
				custom_type: "wake_prompt",
				details: { text: "Old wake" },
			},
		},
		{
			id: "t1-r1",
			ts: (TS + 3_000) / 1000,
			type: "message",
			payload: {
				role: "tool",
				tool_call_id: "r1-c1",
				tool_name: "bash",
				content: [{ type: "text", text: "ok" }],
				is_error: false,
				provider_payload: { duration_s: 3 },
			},
		},
	];

	// 1. Same-page hidden wake_prompt (`details.hidden: true, invocation_start: true`)
	// followed by empty assistant shell + tool row carries invocationStart onto tool:r1-c2.
	const hiddenWakeState = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			...priorEntries,
			{
				id: "w2-hidden",
				ts: (NOW - 2_000) / 1000,
				type: "message",
				invocation_start: true,
				payload: {
					kind: "custom",
					custom_type: "wake_prompt",
					details: { text: "Patience fire", hidden: true },
				},
			},
			{
				id: "a2-empty",
				ts: (NOW - 1_500) / 1000,
				type: "message",
				payload: {
					role: "assistant",
					content: [],
					tool_calls: [
						{ id: "r1-c2", name: "bash", arguments: { command: "date" } },
					],
				},
			},
			{
				id: "t2-r1",
				ts: NOW / 1000,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "r1-c2",
					tool_name: "bash",
					content: [{ type: "text", text: "Tue" }],
					is_error: false,
					provider_payload: { duration_s: 1 },
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	assert.equal(
		hiddenWakeState.records.find((r) => r.id === "tool:r1-c2")?.invocationStart,
		true,
		"hidden wake carries invocationStart past empty assistant onto tool row",
	);
	const hiddenWakeRun = collapsePlan(buildRows(hiddenWakeState.records, []), {
		live: false,
	}).runs[0];
	assert.equal(hiddenWakeRun.segments.length, 2);
	assert.deepEqual(hiddenWakeRun.segments[0].segmentIds, [
		"w1-r1",
		"tool:r1-c1",
	]);
	assert.deepEqual(hiddenWakeRun.segments[1].segmentIds, ["tool:r1-c2"]);

	// 2. Cross-page empty tool-call-only assistant (`invocation_start: true`) loaded
	// on an OLDER page backfills `invocationStart: true` onto `tool:r1-c3` already
	// painted on the NEWER page (even when `tool:r1-c3` already carries args!).
	let crossPageState = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "t3-r1",
				ts: NOW / 1000,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "r1-c3",
					tool_name: "bash",
					content: [{ type: "text", text: "ok" }],
					is_error: false,
					provider_payload: { duration_s: 2 },
				},
			},
		],
		has_more: true,
		cursor_missing: false,
	});
	// Simulate live args already present before the older page arrives.
	crossPageState = applyEvent(
		crossPageState,
		{
			type: "tool_execution_start",
			tool_call_id: "r1-c3",
			tool_name: "bash",
			args: { command: "uname" },
		},
		NOW - 500,
	);
	assert.equal(
		crossPageState.records.find((r) => r.id === "tool:r1-c3")?.invocationStart,
		undefined,
	);
	crossPageState = applyHistoryPage(
		crossPageState,
		{
			entries: [
				...priorEntries,
				{
					id: "a3-empty",
					ts: (NOW - 1_000) / 1000,
					type: "message",
					invocation_start: true,
					payload: {
						role: "assistant",
						content: [],
						tool_calls: [
							{ id: "r1-c3", name: "bash", arguments: { command: "uname" } },
						],
					},
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ pagedBefore: "t3-r1" },
	);
	assert.equal(
		crossPageState.records.find((r) => r.id === "tool:r1-c3")?.invocationStart,
		true,
		"older page backfills invocationStart onto already-painted tool via argsByCall",
	);

	// 3. Span hydration (`applyHistorySpan`) carries invocation_start past hidden wake + empty assistant.
	const spanBase = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: priorEntries.slice(0, 2),
		collapsed_segments: [
			{
				id: "seg-span:w1-r1",
				segment_key: "seg:w1-r1",
				first_id: "w1-r1",
				span_start_id: "w1-r1",
				span_end_id: "t4-r1",
				first_ts: TS / 1000,
				row_count: 4,
				paintable_count: 3,
				saw_work: true,
				is_step: true,
				closes_quietly: false,
				quiet_close_id: null,
				after_answer: true,
				completed: false,
				has_narration_rows: false,
				all_cross_session: false,
				label_kind: { kind: "wake" },
				action_count: 2,
				failed_count: 0,
				worked_seconds: 4,
				partial: false,
				complete: true,
				cross_session_action_count: 0,
				cross_session_worked_seconds: 0,
				action_buckets: [{ name: "bash", count: 2 }],
				group: null,
				internal: null,
				media: [],
				media_count: 0,
				stamp_ts: null,
				carries_turn_head: false,
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	const hydratedSpan = applyHistorySpan(spanBase, "w1-r1", {
		entries: [
			...priorEntries.slice(2),
			{
				id: "a4-empty",
				ts: (NOW - 1_000) / 1000,
				type: "message",
				invocation_start: true,
				payload: {
					role: "assistant",
					content: [],
					tool_calls: [
						{ id: "r1-c4", name: "bash", arguments: { command: "pwd" } },
					],
				},
			},
			{
				id: "t4-r1",
				ts: NOW / 1000,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "r1-c4",
					tool_name: "bash",
					content: [{ type: "text", text: "/tmp" }],
					is_error: false,
					provider_payload: { duration_s: 1 },
				},
			},
		],
		has_more_in_span: false,
		next_after_id: null,
		remaining_rows: 0,
	});
	assert.equal(
		hydratedSpan.records.find((r) => r.id === "tool:r1-c4")?.invocationStart,
		true,
		"applyHistorySpan preserves invocationStart from empty assistant onto tool row",
	);
});

test("R2: split tail invocation derives labelKind locally instead of inheriting prior non-no_reply peer label", () => {
	const NOW = TS + 4 * 3600 * 1000;
	const priorPeer = [
		user("u-r2", { ts: TS - 60_000 }),
		answer("a0-r2", { ts: TS - 50_000, stopReason: "stop" }),
		peerRow("p1-r2", { ts: TS }),
		tool("c1-r2", { ts: TS + 2_000, durationS: 2 }, "trace"),
	];

	// (a) Live wake after non-no_reply peer -> label "Wake" (NOT "Peer message").
	const liveWake = collapsePlan(
		[
			...priorPeer,
			row(
				"w2-r2",
				"wake",
				{ ts: NOW - 1_000, text: "Scheduled wake", invocationStart: true },
				"trace",
			),
			tool(
				"c2-r2",
				{
					ts: NOW,
					phase: "running",
					startedAt: NOW,
					endedAt: null,
					durationS: null,
				},
				"trace",
			),
		],
		{ live: true, activeTurn: true, activeTurnStartedAtMs: NOW - 1_000 },
	).runs[0];
	assert.equal(liveWake.segments.length, 2);
	assert.equal(liveWake.segments[0].label, "Peer message");
	assert.equal(liveWake.segments[1].label, "Wake");
	assert.deepEqual(liveWake.segments[1].labelKind, { kind: "wake" });

	// (b) Answering wake after non-no_reply peer -> label "Wake" (NOT "Peer message").
	const answeringWake = collapsePlan(
		[
			...priorPeer,
			row(
				"w2-ans",
				"wake",
				{ ts: NOW - 5_000, text: "Answering wake", invocationStart: true },
				"trace",
			),
			tool("c2-ans", { ts: NOW - 1_000, durationS: 4 }, "trace"),
			answer("a1-r2", { ts: NOW, stopReason: "stop", text: "Done." }),
		],
		{ live: false },
	).runs[0];
	assert.equal(answeringWake.segments.length, 2);
	assert.equal(answeringWake.segments[0].label, "Peer message");
	assert.equal(answeringWake.segments[1].label, "Wake");
	assert.deepEqual(answeringWake.segments[1].labelKind, { kind: "wake" });

	// (c) Hidden wake (tool only, no trigger row) after non-no_reply peer -> label null (NOT "Peer message").
	const hiddenWake = collapsePlan(
		[
			...priorPeer,
			tool(
				"c2-hid",
				{
					ts: NOW,
					phase: "running",
					startedAt: NOW,
					endedAt: null,
					durationS: null,
					invocationStart: true,
				},
				"trace",
			),
		],
		{ live: true, activeTurn: true, activeTurnStartedAtMs: NOW - 500 },
	).runs[0];
	assert.equal(hiddenWake.segments.length, 2);
	assert.equal(hiddenWake.segments[0].label, "Peer message");
	assert.equal(hiddenWake.segments[1].label, null);
	assert.equal(hiddenWake.segments[1].labelKind, null);
});

test("R3: non-substantive split sides never mint phantom no_reply-only bars or leak trailing rows", () => {
	// 1. Leading bare no_reply before real tool work: must NOT split into [q1] + [c2].
	const leadingQuiet = collapsePlan(
		[
			user("u-r3a", { ts: TS - 60_000 }),
			quiet("q1-r3a", { ts: TS }),
			tool("c2-r3a", { ts: TS + 2_000, durationS: 2 }, "trace"),
			answer("a-r3a", { ts: TS + 3_000, stopReason: "stop" }),
		],
		{ live: false },
	).runs[0];
	assert.equal(
		leadingQuiet.segments.length,
		1,
		"no phantom no_reply-only bar before real tool work",
	);
	assert.equal(leadingQuiet.segments[0].collapsed, true);
	assert.deepEqual(leadingQuiet.segments[0].segmentIds, ["q1-r3a", "c2-r3a"]);

	// 2. Trailing running no_reply after a settled quiet wake: must NOT split or leak q2.
	const trailingRunningQuiet = collapsePlan(
		[
			user("u-r3b", { ts: TS - 60_000 }),
			answer("a-r3b", { ts: TS - 50_000, stopReason: "stop" }),
			row("w1-r3b", "wake", { ts: TS, text: "Wake 1" }, "trace"),
			tool("t1-r3b", { ts: TS + 2_000, durationS: 2 }, "trace"),
			quiet("q1-r3b", { ts: TS + 3_000 }),
			tool(
				"q2-r3b",
				{
					toolName: "no_reply",
					phase: "running",
					ts: TS + 10_000,
					startedAt: TS + 10_000,
					endedAt: null,
					durationS: null,
				},
				"trace",
			),
		],
		{ live: true, activeTurn: true },
	).runs[0];
	assert.equal(
		trailingRunningQuiet.segments.length,
		1,
		"trailing running no_reply stays folded instead of leaking",
	);
	assert.equal(trailingRunningQuiet.segments[0].collapsed, true);

	// 3. Trailing info-level custom (e.g. session_mcp_unavailable at info) after a quiet close.
	const trailingInfoCustom = collapsePlan(
		[
			user("u-r3c", { ts: TS - 60_000 }),
			answer("a-r3c", { ts: TS - 50_000, stopReason: "stop" }),
			row("w1-r3c", "wake", { ts: TS, text: "Wake 1" }, "trace"),
			tool("t1-r3c", { ts: TS + 2_000, durationS: 2 }, "trace"),
			quiet("q1-r3c", { ts: TS + 3_000 }),
			row(
				"q-info-r3c",
				"custom",
				{
					ts: TS + 4_000,
					customType: "session_mcp_unavailable",
					level: "info",
					text: "mcp unavailable",
				},
				"trace",
			),
		],
		{ live: false },
	).runs[0];
	assert.equal(
		trailingInfoCustom.segments.length,
		1,
		"trailing info custom stays folded instead of creating an empty uncollapsed bar",
	);
	assert.equal(trailingInfoCustom.segments[0].collapsed, true);
});

test("R4: live wake arriving before agent_start stays attached even after >25s LLM thinking", () => {
	const NOW = TS + 4 * 3600 * 1000;
	let state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "u-r4",
				ts: (TS - 60_000) / 1000,
				type: "message",
				payload: { role: "user", content: [{ type: "text", text: "Monitor" }] },
			},
			{
				id: "a-r4",
				ts: (TS - 50_000) / 1000,
				type: "message",
				payload: {
					role: "assistant",
					content: [{ type: "text", text: "Armed." }],
					stop_reason: "stop",
				},
			},
			{
				id: "w1-r4",
				ts: TS / 1000,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "wake_prompt",
					details: { text: "Old wake" },
				},
			},
			{
				id: "t1-r4",
				ts: (TS + 3_000) / 1000,
				type: "message",
				payload: {
					role: "tool",
					tool_call_id: "r4-c1",
					tool_name: "bash",
					content: [{ type: "text", text: "ok" }],
					is_error: false,
					provider_payload: { duration_s: 3 },
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});

	// 1. Live history_delta delivers w2 at T, then agent_start arrives at T + 100ms.
	state = applyEvent(
		state,
		{
			type: "history_delta",
			reset: false,
			messages: [
				{
					id: "w2-r4",
					custom_type: "wake_prompt",
					details: { text: "New wake" },
				},
			],
		},
		NOW,
	);
	state = applyEvent(state, { type: "agent_start", generation: 2 }, NOW + 100);
	assert.equal(
		state.records.find((r) => r.id === "w2-r4")?.invocationStart,
		true,
		"agent_start immediately stamps trailing adjacent wake",
	);
	assert.equal(state.pendingInvocationStart, undefined);

	// 2. After 25 seconds of LLM thinking, tool_call_compose arrives.
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "r4-c2",
			tool_name: "bash",
			argument_bytes: 20,
		},
		NOW + 25_000,
	);
	const plan = collapsePlan(buildRows(state.records, []), {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW + 100,
	}).runs[0];
	assert.equal(plan.segments.length, 2);
	assert.deepEqual(plan.segments[0].segmentIds, ["w1-r4", "tool:r4-c1"]);
	assert.deepEqual(
		plan.segments[1].segmentIds,
		["w2-r4", "tool:r4-c2"],
		"w2 stays attached to tool:r4-c2 despite 25s thinking gap",
	);

	// 3. Defense-in-depth: even if invocationStart landed on tool:r4-c2 directly
	// (e.g. without live agent_start tail stamp), step-back compares against
	// activeTurnStartedAtMs so w2 still stays attached after 25s thinking.
	const fallbackRows = [
		user("u-r4b", { ts: TS - 60_000 }),
		answer("a-r4b", { ts: TS - 50_000, stopReason: "stop" }),
		row("w1-r4b", "wake", { ts: TS, text: "Old wake" }, "trace"),
		tool("c1-r4b", { ts: TS + 3_000, durationS: 3 }, "trace"),
		row("w2-r4b", "wake", { ts: NOW, text: "New wake" }, "trace"),
		tool(
			"c2-r4b",
			{
				ts: NOW + 25_000,
				phase: "composing",
				startedAt: null,
				endedAt: null,
				durationS: null,
				invocationStart: true,
			},
			"trace",
		),
	];
	const fallbackPlan = collapsePlan(fallbackRows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW + 100,
	}).runs[0];
	assert.equal(fallbackPlan.segments.length, 2);
	assert.deepEqual(fallbackPlan.segments[0].segmentIds, ["w1-r4b", "c1-r4b"]);
	assert.deepEqual(fallbackPlan.segments[1].segmentIds, ["w2-r4b", "c2-r4b"]);
});

test("R5: opening an Approval or Ask gate (activeBlocked: true) keeps the live wake separated from the prior 4h-old wake", () => {
	const NOW = TS + 4 * 3600 * 1000;

	// 1. Live wake after quiet close, parked on a queued-ask gate (`live: true, activeTurn: false, activeBlocked: true`).
	const gateQueuedRows = [
		user("u-r5a", { ts: TS - 60_000 }),
		answer("a-r5a", { ts: TS - 50_000, stopReason: "stop" }),
		row("w1-r5a", "wake", { ts: TS, text: "Old wake" }, "trace"),
		tool(
			"c1-r5a",
			{ ts: TS + 3_000, durationS: 3, intent: "Old check" },
			"trace",
		),
		quiet("q1-r5a", { ts: TS + 4_000 }),
		row("w2-r5a", "wake", { ts: NOW - 1_000, text: "Gated wake" }, "trace"),
	];
	const gateQueuedRun = collapsePlan(gateQueuedRows, {
		live: true,
		activeTurn: false,
		activeBlocked: true,
		activeTurnStartedAtMs: NOW - 1_000,
	}).runs[0];
	assert.equal(
		gateQueuedRun.segments.length,
		2,
		"gate-parked wake must NOT collapse back into prior wake",
	);
	assert.deepEqual(gateQueuedRun.segments[0].segmentIds, [
		"w1-r5a",
		"c1-r5a",
		"q1-r5a",
	]);
	assert.deepEqual(gateQueuedRun.segments[1].segmentIds, ["w2-r5a"]);
	assert.equal(
		gateQueuedRun.segments[1].active,
		false,
		"shimmer/clock stay suppressed while parked on gate",
	);

	// 2. Legacy old-core wake (no no_reply, no invocationStart) parked on approval gate.
	const legacyGatedRows = [
		user("u-r5b", { ts: TS - 60_000 }),
		answer("a-r5b", { ts: TS - 50_000, stopReason: "stop" }),
		row("w1-r5b", "wake", { ts: TS, text: "Old wake" }, "trace"),
		tool(
			"t1-r5b",
			{ ts: TS + 3_000, endedAt: TS + 3_000, durationS: 3 },
			"trace",
		),
		row("w2-r5b", "wake", { ts: NOW - 2_000, text: "Approval wake" }, "trace"),
		tool(
			"t2-r5b",
			{
				ts: NOW - 1_000,
				phase: "queued",
				startedAt: null,
				endedAt: null,
				durationS: null,
			},
			"trace",
		),
	];
	const legacyGatedRun = collapsePlan(legacyGatedRows, {
		live: true,
		activeTurn: false,
		activeBlocked: true,
		activeTurnStartedAtMs: NOW - 2_000,
	}).runs[0];
	assert.equal(
		legacyGatedRun.segments.length,
		2,
		"legacy fallback still splits while parked on approval/ask gate",
	);
	assert.deepEqual(legacyGatedRun.segments[0].segmentIds, ["w1-r5b", "t1-r5b"]);
	assert.deepEqual(legacyGatedRun.segments[1].segmentIds, ["w2-r5b", "t2-r5b"]);
	assert.equal(legacyGatedRun.segments[1].active, false);
});

test("D1: sole answering wake after settled quiet wake keeps stampTs so combined multi-wake foot is withheld", () => {
	const NOW = TS + 4 * 3600 * 1000;
	const rows = [
		user("u-d1", { ts: TS - 60_000 }),
		row("w1-d1", "wake", { ts: TS, text: "Quiet wake" }, "turn"),
		tool("t1-d1", { ts: TS + 20_000, durationS: 20, intent: "Old" }, "trace"),
		quiet("q1-d1", { ts: TS + 21_000 }),
		row("w2-d1", "wake", { ts: NOW, text: "Answering wake" }, "trace"),
		tool("t2-d1", { ts: NOW + 10_000, durationS: 10, intent: "New" }, "trace"),
		answer("a2-d1", { ts: NOW + 11_000, stopReason: "stop", text: "Done." }),
	];
	const [run] = collapsePlan(rows, { live: false }).runs;
	assert.equal(run.segments.length, 2);
	const [quietBar, answerBar] = run.segments;
	assert.equal(
		quietBar.stampTs,
		null,
		"prior quiet wake bar carries no answer stamp",
	);
	assert.equal(
		answerBar.stampTs,
		NOW + 11_000,
		"sole answering wake bar keeps stampTs to withhold combined 30s foot caption",
	);
});

test("R6: 3+ consecutive non-quiet hidden wakes stay separate bars while 3 settled quiet wakes stay one QuietGroup", () => {
	const NOW = TS + 4 * 3600 * 1000;

	// 1. 3 consecutive non-quiet hidden wakes -> 3 distinct bars, unique keys.
	const hiddenThree = [
		user("u-r6a", { ts: TS - 60_000 }),
		answer("a-r6a", { ts: TS - 50_000, stopReason: "stop" }),
		tool(
			"t1-r6",
			{ ts: TS, durationS: 2, invocationStart: true, intent: "Run 1" },
			"trace",
		),
		tool(
			"t2-r6",
			{
				ts: TS + 3600_000,
				durationS: 3,
				invocationStart: true,
				intent: "Run 2",
			},
			"trace",
		),
		tool(
			"t3-r6",
			{
				ts: NOW,
				phase: "running",
				startedAt: NOW,
				endedAt: null,
				durationS: null,
				invocationStart: true,
				intent: "Run 3",
			},
			"trace",
		),
	];
	const [threeRun] = collapsePlan(hiddenThree, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW - 500,
	}).runs;
	assert.equal(
		threeRun.segments.length,
		3,
		"all 3 non-quiet hidden wakes stay separate",
	);
	assert.deepEqual(
		threeRun.segments.map((s) => s.segmentIds),
		[["t1-r6"], ["t2-r6"], ["t3-r6"]],
	);
	assert.equal(
		new Set(threeRun.segments.map((s) => s.key)).size,
		3,
		"all 3 segment keys are unique",
	);
	assert.equal(threeRun.segments[0].active, false);
	assert.equal(threeRun.segments[0].turnActive, false);
	assert.equal(threeRun.segments[1].active, false);
	assert.equal(threeRun.segments[1].turnActive, false);
	assert.equal(threeRun.segments[2].active, true);

	// 2. 3 settled quiet wakes + 4th active wake -> 1 settled QuietGroup (Wakes · 3) + 1 active wake bar.
	const quietThreePlusLive = [
		user("u-r6b", { ts: TS - 60_000 }),
		answer("a-r6b", { ts: TS - 50_000, stopReason: "stop" }),
		row("w1-q", "wake", { ts: TS, text: "W1", invocationStart: true }, "trace"),
		tool("t1-q", { ts: TS + 1_000, durationS: 1 }, "trace"),
		quiet("q1-q", { ts: TS + 2_000 }),
		row(
			"w2-q",
			"wake",
			{ ts: TS + 60_000, text: "W2", invocationStart: true },
			"trace",
		),
		tool("t2-q", { ts: TS + 61_000, durationS: 1 }, "trace"),
		quiet("q2-q", { ts: TS + 62_000 }),
		row(
			"w3-q",
			"wake",
			{ ts: TS + 120_000, text: "W3", invocationStart: true },
			"trace",
		),
		tool("t3-q", { ts: TS + 121_000, durationS: 1 }, "trace"),
		quiet("q3-q", { ts: TS + 122_000 }),
		row(
			"w4-q",
			"wake",
			{ ts: NOW - 1_000, text: "W4", invocationStart: true },
			"trace",
		),
		tool(
			"t4-q",
			{
				ts: NOW,
				phase: "running",
				startedAt: NOW,
				endedAt: null,
				durationS: null,
			},
			"trace",
		),
	];
	const [quietRun] = collapsePlan(quietThreePlusLive, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: NOW - 1_000,
	}).runs;
	assert.equal(
		quietRun.segments.length,
		2,
		"3 settled quiet wakes stay grouped as Wakes · 3 ahead of active W4",
	);
	assert.equal(quietRun.segments[0].key, "qg:w1-q");
	assert.equal(quietRun.segments[0].facts.group?.count, 3);
	assert.equal(quietRun.segments[0].label, "Wakes");
	assert.equal(quietRun.segments[0].active, false);
	assert.equal(quietRun.segments[1].key, "qg:w4-q");
	assert.equal(quietRun.segments[1].active, true);
	assert.equal(quietRun.segments[1].label, "Wake");
});

test("R7: updating an existing provisional user echo after agent_start clears pendingInvocationStart", () => {
	let state = appendPendingUser(EMPTY_TRANSCRIPT, "u-echo", "hello", TS);
	state = applyEvent(state, { type: "agent_start", generation: 1 }, TS + 10);
	assert.equal(state.pendingInvocationStart, true);
	state = applyEvent(
		state,
		{
			type: "message_start",
			message: {
				id: "u-echo",
				role: "user",
				content: [{ type: "text", text: "hello" }],
			},
		},
		TS + 20,
	);
	assert.equal(
		state.pendingInvocationStart,
		undefined,
		"existing user update clears pendingInvocationStart so no stale flag lingers",
	);
});

test("non-error notify tool rows stay pinned inline while failed/never-sent/stopped notify calls still condense", () => {
	const notifyRow = (id, extra = {}) =>
		tool(
			id,
			{
				toolName: "notify",
				args: { title: "Build finished" },
				phase: "done",
				isError: false,
				...extra,
			},
			"trace",
		);

	// 1. Successful notify between two bash calls splits the turn into two collapsed
	// tool segments and stays pinned inline (never hidden inside either bar).
	const rows = [
		user("u-notify"),
		tool("tool:bash-1", { toolName: "bash", ts: TS + 10 }),
		notifyRow("tool:notify-ok", { ts: TS + 20 }),
		tool("tool:bash-2", { toolName: "bash", ts: TS + 30 }),
		answer("a-notify", { ts: TS + 40 }),
	];
	const plan = collapsePlan(rows, { live: false });
	assert.equal(plan.runs.length, 1);
	const hiddenIds = new Set(
		plan.runs[0].segments.flatMap((segment) => segment.segmentIds),
	);
	assert.equal(
		hiddenIds.has("tool:notify-ok"),
		false,
		"non-error notify stays mounted outside collapsed segments",
	);
	assert.equal(hiddenIds.has("tool:bash-1"), true);
	assert.equal(hiddenIds.has("tool:bash-2"), true);
	assert.equal(plan.runs[0].segments.length, 2);

	// 2. In-flight notify calls (`running`/`composing`/`queued`) have no `<FlagLine>`
	// yet and stay foldable so they never strand a raw ToolRow mid-turn (D5);
	// once settled (`phase: "done"`), notify pins inline even on a live turn.
	for (const phase of ["composing", "queued", "running"]) {
		const inFlight = notifyRow(`tool:notify-${phase}`, { phase, ts: TS + 25 });
		assert.equal(
			isPinnedNotifyCall(inFlight.record),
			false,
			`in-flight notify (${phase}) must not pin before settling`,
		);
		assert.equal(
			isTraceFoldable(inFlight.record),
			true,
			`in-flight notify (${phase}) stays foldable inside its tool group`,
		);
	}
	const inFlightLiveRows = [
		user("u-notify-inflight"),
		tool("tool:read-i1", { toolName: "read", ts: TS + 10 }),
		notifyRow("tool:notify-inflight", { phase: "running", ts: TS + 20 }),
		tool("tool:read-i2", { toolName: "read", ts: TS + 30 }),
	];
	const inFlightPlan = collapsePlan(inFlightLiveRows, {
		live: true,
		activeTurn: true,
	});
	assert.equal(inFlightPlan.runs[0].segments.length, 1);
	assert.equal(
		inFlightPlan.runs[0].segments[0].segmentIds.includes(
			"tool:notify-inflight",
		),
		true,
		"in-flight notify rolls into the single active tool segment instead of splitting it",
	);

	const liveSettledRows = [
		user("u-notify-live"),
		tool("tool:read-1", { toolName: "read", ts: TS + 10 }),
		tool("tool:read-2", { toolName: "read", ts: TS + 15 }),
		tool("tool:read-3", { toolName: "read", ts: TS + 20 }),
		notifyRow("tool:notify-live-done", { phase: "done", ts: TS + 25 }),
	];
	const livePlan = collapsePlan(liveSettledRows, {
		live: true,
		activeTurn: true,
	});
	const liveHidden = new Set(
		livePlan.runs[0].segments.flatMap((segment) => segment.segmentIds),
	);
	assert.equal(liveHidden.has("tool:notify-live-done"), false);
	assert.equal(isTraceFoldable(liveSettledRows[4].record), false);
	const folded = foldRuns(liveSettledRows, {
		nameOf: (row) => ledgerName(row.record),
		failedOf: () => false,
		isFoldable: (row) => isTraceFoldable(row.record),
	});
	assert.ok(
		folded.some(
			(group) =>
				group.kind === "row" && group.row.record.id === "tool:notify-live-done",
		),
		"settled notify stays outside foldRuns action folds too",
	);

	// 3. Quiet groups split around a pinned notify row (matching collapsePlan's pinned seam).
	const qgRows = [
		user("u-notify-qg"),
		peerRow("peer-n1", { ts: TS + 10 }),
		notifyRow("tool:notify-qg", { ts: TS + 20 }),
		peerRow("peer-n2", { ts: TS + 30 }),
		answer("a-notify-qg", { ts: TS + 40 }),
	];
	assert.equal(
		quietGroupsOf(qgRows).length,
		0,
		"pinned notify splits surrounding peer receipts so quietGroupsOf never spans it",
	);

	// 4. Failed, never-sent, and stopped notify calls produced no notification and condense normally.
	const failedNotify = notifyRow("tool:notify-err", {
		isError: true,
		ts: TS + 20,
	});
	const neverSentNotify = notifyRow("tool:notify-unsent", {
		neverSent: true,
		ts: TS + 25,
	});
	const stoppedNotify = notifyRow("tool:notify-stopped", {
		stopped: true,
		ts: TS + 28,
	});
	assert.equal(isPinnedNotifyCall(failedNotify.record), false);
	assert.equal(isPinnedNotifyCall(neverSentNotify.record), false);
	assert.equal(isPinnedNotifyCall(stoppedNotify.record), false);
	const errPlan = collapsePlan(
		[
			user("u-notify-err"),
			tool("tool:bash-e1", { toolName: "bash", ts: TS + 10 }),
			failedNotify,
			neverSentNotify,
			stoppedNotify,
			tool("tool:bash-e2", { toolName: "bash", ts: TS + 30 }),
			answer("a-notify-err", { ts: TS + 40 }),
		],
		{ live: false },
	);
	assert.equal(errPlan.runs[0].segments.length, 1);
	const errHidden = new Set(errPlan.runs[0].segments[0].segmentIds);
	assert.equal(errHidden.has("tool:notify-err"), true);
	assert.equal(errHidden.has("tool:notify-unsent"), true);
	assert.equal(errHidden.has("tool:notify-stopped"), true);
});

test("RC-1 screenshot repro: pinned session_mcp_unavailable before 6 periodic wakes + answering wake folds into 1 QuietGroup prefix + 1 answering bar", () => {
	const HALF_HOUR = 30 * 60_000;
	const rows = [
		row(
			"w-open",
			"wake",
			{
				ts: TS,
				text: "(alarm) Scheduled wake w1 (200, every 30m)\n\nPoll status.",
			},
			"item",
		),
		row(
			"mcp-notice",
			"custom",
			{
				ts: TS + 1_000,
				customType: "session_mcp_unavailable",
				level: "warning",
				text: "MCP server unavailable for this session.",
			},
			"item",
		),
	];
	for (let k = 1; k <= 6; k += 1) {
		const base = TS + k * HALF_HOUR;
		rows.push(
			row(
				`w-p${k}`,
				"wake",
				{
					ts: base,
					text: `(alarm) Scheduled wake w1 (${200 + k}, every 30m)\n\nPoll status.`,
					invocationStart: true,
				},
				"trace",
			),
			tool(
				`t-p${k}`,
				{
					ts: base + 5_000,
					durationS: 5,
					intent: `Check #${k}`,
				},
				"trace",
			),
			quiet(`q-p${k}`, { ts: base + 6_000 }),
		);
	}
	const ansBase = TS + 7 * HALF_HOUR;
	rows.push(
		row(
			"w-ans",
			"wake",
			{
				ts: ansBase,
				text: "(alarm) Scheduled wake w1 (207, every 30m)\n\nPoll status.",
				invocationStart: true,
			},
			"trace",
		),
		tool(
			"t-ans",
			{ ts: ansBase + 4_000, durationS: 4, intent: "Draft report" },
			"trace",
		),
		answer("a-report", {
			ts: ansBase + 5_000,
			stopReason: "stop",
			text: "Status report ready.",
		}),
	);

	const [run] = collapsePlan(rows, { live: false }).runs;
	// Opening lone wake stays uncondensed inline (`collapsed: false`), `mcp-notice`
	// stays pinned, and the 6 periodic quiet wakes + answering wake condense into
	// exactly 2 collapsed bars (not 8 shattered bars).
	assert.equal(
		run.segments[0].collapsed,
		false,
		"lone opening wake stays inline",
	);
	const collapsedBars = run.segments.filter((seg) => seg.collapsed);
	assert.equal(
		collapsedBars.length,
		2,
		"6 periodic quiet wakes collapse into ONE prefix bar + 1 answering wake bar (not 8 shattered bars)",
	);
	const [prefix, tail] = collapsedBars;
	assert.equal(prefix.facts.group?.family, "wake");
	assert.equal(prefix.facts.group?.count, 6);
	assert.equal(prefix.label, "Wakes");
	assert.equal(prefix.facts.durationS, 30);
	assert.equal(prefix.facts.actions, 6);
	assert.equal(prefix.facts.firstTs, TS + HALF_HOUR);
	assert.equal(prefix.facts.lastTs, TS + 6 * HALF_HOUR + 6_000);
	assert.equal(tail.facts.group, null);
	assert.equal(tail.labelKind?.kind, "wake");
	assert.equal(tail.facts.durationS, 4);
	assert.equal(tail.facts.firstTs, ansBase);
	assert.equal(tail.facts.lastTs, ansBase + 4_000);
	assert.equal(tail.key, "seg:a-report");
});

test("time-proximity lumping: <= 5m lumps, > 5m splits, 15m span cap stops chaining, missing 0 ts fails closed", () => {
	// 1. Two wakes 2m apart (<= 5m) lump into ONE bar even when the second answers.
	const closeAnswerRows = [
		user("u-close", { ts: TS - 60_000 }),
		row(
			"w-c1",
			"wake",
			{ ts: TS, text: "Wake 1", invocationStart: true },
			"turn",
		),
		tool(
			"t-c1",
			{ ts: TS + 3_000, durationS: 3, intent: "First check" },
			"trace",
		),
		quiet("q-c1", { ts: TS + 4_000 }),
		row(
			"w-c2",
			"wake",
			{ ts: TS + 2 * 60_000, text: "Wake 2", invocationStart: true },
			"trace",
		),
		tool(
			"t-c2",
			{ ts: TS + 2 * 60_000 + 4_000, durationS: 4, intent: "Second check" },
			"trace",
		),
		answer("a-close", {
			ts: TS + 2 * 60_000 + 5_000,
			stopReason: "stop",
			text: "Combined update.",
		}),
	];
	const [closeRun] = collapsePlan(closeAnswerRows, { live: false }).runs;
	assert.equal(closeRun.segments.length, 1, "2m gap lumps into ONE bar");
	assert.equal(closeRun.segments[0].facts.group?.family, "wake");
	assert.equal(closeRun.segments[0].facts.group?.count, 2);
	assert.equal(closeRun.segments[0].facts.durationS, 7);

	// 2. Two wakes 5m01s apart (> 5m) split when the second answers.
	const splitAnswerRows = [
		user("u-far", { ts: TS - 60_000 }),
		row(
			"w-f1",
			"wake",
			{ ts: TS, text: "Wake 1", invocationStart: true },
			"turn",
		),
		tool("t-f1", { ts: TS + 3_000, durationS: 3 }, "trace"),
		quiet("q-f1", { ts: TS + 4_000 }),
		row(
			"w-f2",
			"wake",
			{
				ts: TS + 4_000 + INVOCATION_LUMP_GAP_MS + 1_000,
				text: "Wake 2",
				invocationStart: true,
			},
			"trace",
		),
		tool(
			"t-f2",
			{ ts: TS + 4_000 + INVOCATION_LUMP_GAP_MS + 5_000, durationS: 4 },
			"trace",
		),
		answer("a-far", {
			ts: TS + 4_000 + INVOCATION_LUMP_GAP_MS + 6_000,
			stopReason: "stop",
			text: "Later update.",
		}),
	];
	const [farRun] = collapsePlan(splitAnswerRows, { live: false }).runs;
	assert.equal(farRun.segments.length, 2, "5m01s gap splits into 2 bars");

	// 3. Anti-chaining 15m span cap: wakes at 0m, 4m, 8m, 12m lump (<= 15m),
	//    5th wake at 16m (> 15m span cap) splits even though idle gap is 4m <= 5m.
	assert.equal(INVOCATION_LUMP_GAP_MS, 5 * 60_000);
	assert.equal(INVOCATION_LUMP_MAX_SPAN_MS, 15 * 60_000);
	const chainRows = [user("u-chain", { ts: TS - 60_000 })];
	for (let k = 0; k < 5; k += 1) {
		const at = TS + k * 4 * 60_000;
		chainRows.push(
			row(
				`w-ch${k}`,
				"wake",
				{ ts: at, text: `Wake ${k}`, invocationStart: true },
				k === 0 ? "turn" : "trace",
			),
			tool(`t-ch${k}`, { ts: at + 2_000, durationS: 2 }, "trace"),
		);
		if (k < 4) chainRows.push(quiet(`q-ch${k}`, { ts: at + 3_000 }));
	}
	chainRows.push(
		answer("a-chain", {
			ts: TS + 16 * 60_000 + 5_000,
			stopReason: "stop",
			text: "Chained cap hit.",
		}),
	);
	const [chainRun] = collapsePlan(chainRows, { live: false }).runs;
	assert.equal(
		chainRun.segments.length,
		2,
		"16m wake breaks out of 0..12m cluster due to 15m span cap",
	);
	assert.equal(chainRun.segments[0].facts.group?.count, 4);
	assert.equal(chainRun.segments[1].facts.group, null);
	assert.deepEqual(chainRun.segments[1].segmentIds, ["w-ch4", "t-ch4"]);

	// 4. Missing/synthetic 0 timestamps fail closed (do NOT lump).
	const zeroTsRows = [
		user("u-zero", { ts: 0 }),
		row("w-z1", "wake", { ts: 0, text: "W1", invocationStart: true }, "turn"),
		tool("t-z1", { ts: 0, durationS: 2 }, "trace"),
		quiet("q-z1", { ts: 0 }),
		row("w-z2", "wake", { ts: 0, text: "W2", invocationStart: true }, "trace"),
		tool("t-z2", { ts: 0, durationS: 3 }, "trace"),
		answer("a-zero", { ts: 0, stopReason: "stop" }),
	];
	const [zeroRun] = collapsePlan(zeroTsRows, { live: false }).runs;
	assert.equal(
		zeroRun.segments.length,
		2,
		"synthetic 0 timestamps fail closed and do not lump",
	);
});

test("honest live clock (activeElapsedBaseS) and tail-scoped latestIntent when close live wake lumps onto prior wake", () => {
	const W1 = TS;
	const W2 = TS + 30_000;
	// Wake 1 ran 5s and closed quietly; Wake 2 starts 30s later with a running tool
	// whose intent has not arrived yet.
	const beforeIntent = [
		user("u-honest", { ts: W1 - 60_000 }),
		answer("a-honest", { ts: W1 - 50_000, stopReason: "stop" }),
		row(
			"w1-h",
			"wake",
			{ ts: W1, text: "Wake 1", invocationStart: true },
			"item",
		),
		tool(
			"t1-h",
			{ ts: W1 + 5_000, durationS: 5, intent: "Checking prior inbox" },
			"trace",
		),
		quiet("q1-h", { ts: W1 + 6_000 }),
		row(
			"w2-h",
			"wake",
			{ ts: W2, text: "Wake 2", invocationStart: true },
			"trace",
		),
		tool(
			"t2-h",
			{
				ts: W2 + 1_000,
				phase: "running",
				startedAt: W2 + 1_000,
				endedAt: null,
				durationS: null,
				intent: null,
			},
			"trace",
		),
	];
	const [run1] = collapsePlan(beforeIntent, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: W2,
	}).runs;
	assert.equal(run1.segments.length, 1, "30s gap lumps into ONE active bar");
	const seg1 = run1.segments[0];
	assert.equal(seg1.key, "qg:w1-h");
	assert.equal(seg1.active, true);
	assert.equal(
		seg1.facts.activeElapsedBaseS,
		5,
		"prior wake worked seconds (5s) carried as honest additive base across filtered no_reply",
	);
	assert.equal(
		seg1.facts.activeStartedAtMs,
		W2 + 1_000,
		"active clock anchored strictly to Wake 2 (never Wake 1's timestamp)",
	);
	assert.equal(
		seg1.facts.latestIntent,
		null,
		"tail-scoped latestIntent never leaks Wake 1's old intent onto live Wake 2",
	);
	assert.deepEqual(
		seg1.facts.intents,
		["Checking prior inbox"],
		"full-span intents still preserved for hover tooltip",
	);

	// Once Wake 2 emits its own intent, latestIntent updates while intents holds both.
	const withIntent = beforeIntent.slice(0, -1).concat(
		tool(
			"t2-h",
			{
				ts: W2 + 1_000,
				phase: "running",
				startedAt: W2 + 1_000,
				endedAt: null,
				durationS: null,
				intent: "Checking deploy health",
			},
			"trace",
		),
	);
	const [run2] = collapsePlan(withIntent, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: W2,
	}).runs;
	assert.equal(run2.segments[0].facts.latestIntent, "Checking deploy health");
	assert.deepEqual(run2.segments[0].facts.intents, [
		"Checking prior inbox",
		"Checking deploy health",
	]);
});

test("collapsed_segment projects lastTs & invocationStart and multi-placeholder merge reconstructs QuietGroup and stable anchor keys", () => {
	const page = {
		entries: [
			{
				id: "u-ph",
				ts: (TS - 60_000) / 1000,
				type: "message",
				payload: {
					kind: "message",
					role: "user",
					content: [{ text: "Monitor" }],
				},
			},
			{
				id: "a-ph",
				ts: (TS + 3 * 3600_000 + 6_000) / 1000,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "All checks reported." }],
					stop_reason: "stop",
				},
			},
		],
		collapsed_segments: [
			{
				id: "cs-1",
				run_key: "u-ph",
				segment_key: "qg:w-ph1",
				first_id: "w-ph1",
				span_start_id: "w-ph1",
				span_end_id: "q-ph1",
				first_ts: TS / 1000,
				last_ts: (TS + 5_000) / 1000,
				row_count: 3,
				paintable_count: 2,
				saw_work: true,
				is_step: false,
				closes_quietly: true,
				quiet_close_id: "q-ph1",
				invocation_start: true,
				after_answer: false,
				completed: true,
				has_narration_rows: false,
				all_cross_session: false,
				label_kind: { kind: "wake" },
				action_count: 1,
				failed_count: 0,
				worked_seconds: 4,
				partial: false,
				complete: true,
				action_buckets: [{ name: "bash", count: 1 }],
				intents: ["First poll"],
				group: null,
				internal: {
					receipts: 1,
					first_ts: TS / 1000,
					live: false,
					unsettled: false,
				},
				has_internal_origin: true,
				exits_receipt_context: true,
				media: [],
				media_count: 0,
				stamp_ts: null,
				carries_turn_head: false,
			},
			{
				id: "cs-2",
				run_key: "u-ph",
				segment_key: "qg:w-ph2",
				first_id: "w-ph2",
				span_start_id: "w-ph2",
				span_end_id: "q-ph2",
				first_ts: (TS + 90_000) / 1000,
				last_ts: (TS + 96_000) / 1000,
				row_count: 3,
				paintable_count: 2,
				saw_work: true,
				is_step: false,
				closes_quietly: true,
				quiet_close_id: "q-ph2",
				invocation_start: true,
				after_answer: false,
				completed: true,
				has_narration_rows: false,
				all_cross_session: false,
				label_kind: { kind: "wake" },
				action_count: 1,
				failed_count: 0,
				worked_seconds: 5,
				partial: false,
				complete: true,
				action_buckets: [{ name: "bash", count: 1 }],
				intents: ["Second poll"],
				group: null,
				internal: {
					receipts: 1,
					first_ts: (TS + 90_000) / 1000,
					live: false,
					unsettled: false,
				},
				has_internal_origin: true,
				exits_receipt_context: true,
				media: [],
				media_count: 0,
				stamp_ts: null,
				carries_turn_head: false,
			},
			{
				id: "cs-3",
				run_key: "u-ph",
				segment_key: "seg:a-ph",
				first_id: "w-ph3",
				span_start_id: "w-ph3",
				span_end_id: "t-ph3",
				first_ts: (TS + 3 * 3600_000) / 1000,
				last_ts: (TS + 3 * 3600_000 + 4_000) / 1000,
				row_count: 2,
				paintable_count: 2,
				saw_work: true,
				is_step: false,
				closes_quietly: false,
				quiet_close_id: null,
				invocation_start: true,
				after_answer: false,
				completed: false,
				has_narration_rows: false,
				all_cross_session: false,
				label_kind: { kind: "wake" },
				action_count: 1,
				failed_count: 0,
				worked_seconds: 3,
				partial: false,
				complete: true,
				action_buckets: [{ name: "bash", count: 1 }],
				intents: ["Final poll"],
				group: null,
				internal: {
					receipts: 1,
					first_ts: (TS + 3 * 3600_000) / 1000,
					live: false,
					unsettled: false,
				},
				has_internal_origin: true,
				exits_receipt_context: true,
				media: [],
				media_count: 0,
				stamp_ts: null,
				carries_turn_head: false,
			},
		],
		has_more: false,
		cursor_missing: false,
	};
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, page);
	const cs1 = state.records.find((r) => r.id === "cs-1");
	assert.equal(cs1?.kind, "collapsed_segment");
	assert.equal(cs1?.lastTs, TS + 5_000, "lastTs projected from seg.last_ts");
	assert.equal(
		cs1?.invocationStart,
		true,
		"invocationStart projected from seg.invocation_start",
	);

	// cs-1 and cs-2 are 90s apart (<= 5m) and merge into ONE wake QuietGroup prefix;
	// cs-3 is 3h later and separates cleanly; prefix anchors on `w-ph3` (next.firstId)
	// rather than `cs-3` so hydrating cs-3 never re-keys the prefix bar.
	const rows = buildRows(state.records, []);
	const [run] = collapsePlan(rows, { live: false }).runs;
	assert.equal(run.segments.length, 2);
	const [mergedPrefix, laterTail] = run.segments;
	assert.equal(mergedPrefix.facts.group?.family, "wake");
	assert.equal(mergedPrefix.facts.group?.count, 2);
	assert.equal(mergedPrefix.label, "Wakes");
	assert.equal(mergedPrefix.facts.durationS, 9);
	assert.equal(mergedPrefix.facts.firstTs, TS);
	assert.equal(mergedPrefix.facts.lastTs, TS + 96_000);
	assert.equal(
		mergedPrefix.key,
		"seg:w-ph3",
		"prefix bar anchors on next placeholder's firstId for hydration stability",
	);
	assert.equal(laterTail.firstId, "w-ph3");
	assert.equal(laterTail.facts.firstTs, TS + 3 * 3600_000);
	assert.equal(laterTail.facts.lastTs, TS + 3 * 3600_000 + 4_000);
});

test("R2: head-cut wake group and partial collapsed_segment retain tail lastTs while keeping firstTs null", () => {
	const HALF_HOUR = 30 * 60_000;
	const BASE = TS;
	const rows = [];
	for (let k = 1; k <= 6; k += 1) {
		const at = BASE + k * HALF_HOUR;
		rows.push(
			row(
				`hc-w${k}`,
				"wake",
				{ ts: at, text: `Wake ${k}`, invocationStart: true },
				k === 1 ? "first" : "trace",
			),
			tool(
				`hc-t${k}`,
				{
					ts: at + 4_000,
					durationS: 4,
					intent: `Poll ${k}`,
				},
				"trace",
			),
			quiet(`hc-q${k}`, { ts: at + 5_000 }),
		);
	}
	const ansAt = BASE + 7 * HALF_HOUR;
	rows.push(
		row(
			"hc-w7",
			"wake",
			{ ts: ansAt, text: "Wake 7", invocationStart: true },
			"trace",
		),
		tool(
			"hc-t7",
			{ ts: ansAt + 5_000, durationS: 5, intent: "Report" },
			"trace",
		),
		answer("hc-a1", { ts: ansAt + 6_000, stopReason: "stop" }),
	);
	const [run] = collapsePlan(rows, { live: false, olderRowsExist: true }).runs;
	assert.equal(run.segments.length, 2);
	const [headCutGroup, answeringWake] = run.segments;
	assert.equal(headCutGroup.facts.partial, true);
	assert.equal(headCutGroup.facts.firstTs, null);
	assert.equal(headCutGroup.facts.group?.firstTs, null);
	assert.equal(headCutGroup.facts.group?.lastTs, null);
	assert.equal(
		headCutGroup.facts.lastTs,
		BASE + 6 * HALF_HOUR + 5_000,
		"head-cut span retains the loaded tail's known lastTs",
	);
	assert.equal(answeringWake.facts.firstTs, ansAt);

	// Also verify a partial collapsed_segment placeholder keeps lastTs while firstTs stays null.
	const phState = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [],
		collapsed_segments: [
			{
				id: "cs-hc",
				run_key: "hc-run",
				segment_key: "qg:hc-1",
				first_id: "hc-1",
				span_start_id: "hc-1",
				span_end_id: "hc-q6",
				first_ts: (BASE + HALF_HOUR) / 1000,
				last_ts: (BASE + 6 * HALF_HOUR + 5_000) / 1000,
				row_count: 18,
				paintable_count: 12,
				saw_work: true,
				is_step: false,
				closes_quietly: true,
				quiet_close_id: "hc-q6",
				invocation_start: true,
				after_answer: false,
				completed: true,
				has_narration_rows: false,
				all_cross_session: false,
				label_kind: { kind: "group", family: "wake" },
				action_count: 6,
				failed_count: 0,
				worked_seconds: 24,
				partial: true,
				complete: false,
				action_buckets: [{ name: "bash", count: 6 }],
				intents: ["Poll 6"],
				group: {
					key: "qg:hc-1",
					family: "wake",
					count: 6,
					first_ts: null,
					last_ts: null,
					senders: [],
					actions: 6,
					failed: 0,
					open: false,
				},
				internal: {
					receipts: 6,
					first_ts: (BASE + HALF_HOUR) / 1000,
					live: false,
					unsettled: false,
				},
				has_internal_origin: true,
				exits_receipt_context: true,
				media: [],
				media_count: 0,
				stamp_ts: null,
				carries_turn_head: false,
			},
		],
		has_more: true,
		cursor_missing: false,
	});
	const [phRun] = collapsePlan(buildRows(phState.records, []), {
		live: false,
		olderRowsExist: true,
	}).runs;
	assert.equal(phRun.segments[0].facts.partial, true);
	assert.equal(phRun.segments[0].facts.firstTs, null);
	assert.equal(phRun.segments[0].facts.lastTs, BASE + 6 * HALF_HOUR + 5_000);
});

test("D2: QuietGroupOpenTail keeps all 12 settled quiet peers intact under qg:p1 when live #13 arrives 3s later", () => {
	const spanMs = 8_040_000; // 2h14m across 12 peers (~12m11s apart)
	const rows = [user("u-qg", { ts: TS - 10_000 })];
	for (let i = 0; i < 12; i += 1) {
		const at = TS + Math.round((i * spanMs) / 11);
		rows.push(
			peerRow(`p${i + 1}`, { ts: at }),
			tool(`t${i + 1}`, { ts: at + 1_000, durationS: 2.5 }, "trace"),
			quiet(`q${i + 1}`, { ts: at + 2_000 }),
		);
	}
	const liveStart = TS + spanMs + 3_000; // 1s after q12 (<= 5m!)
	rows.push(
		peerRow("p13", { ts: liveStart }),
		tool(
			"t13",
			{
				ts: liveStart + 500,
				phase: "running",
				startedAt: liveStart + 500,
				endedAt: null,
				durationS: null,
			},
			"trace",
		),
	);

	const [run] = collapsePlan(rows, {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: liveStart,
	}).runs;
	assert.equal(
		run.segments.length,
		2,
		"12-peer quiet group stays separated from incoming live peer #13",
	);
	const [settledGroup, liveTail] = run.segments;
	assert.equal(settledGroup.key, "qg:p1");
	assert.equal(
		settledGroup.facts.group?.count,
		12,
		"live #13 within 5m must never steal peer #12 out of the settled 12-peer QuietGroup",
	);
	assert.equal(settledGroup.active, false);
	assert.equal(liveTail.firstId, "p13");
	assert.equal(liveTail.active, true);
});

test("R4: settled collapsed_segment merged with close live raw wake derives live/unsettled from raw tail", () => {
	const HALF_HOUR = 30 * 60_000;
	const coldState = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "u-r4",
				ts: (TS - 60_000) / 1000,
				type: "message",
				payload: {
					kind: "message",
					role: "user",
					content: [{ text: "Monitor" }],
				},
			},
			{
				id: "a-pre-r4",
				ts: (TS + 10_000) / 1000,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "Monitoring." }],
					stop_reason: "stop",
				},
			},
		],
		collapsed_segments: [
			{
				id: "cs-r4-1",
				run_key: "u-r4",
				segment_key: "qg:w-r4-1",
				first_id: "w-r4-1",
				span_start_id: "w-r4-1",
				span_end_id: "q-r4-1",
				first_ts: (TS + HALF_HOUR) / 1000,
				last_ts: (TS + HALF_HOUR + 5_000) / 1000,
				row_count: 3,
				paintable_count: 2,
				saw_work: true,
				is_step: false,
				closes_quietly: true,
				quiet_close_id: "q-r4-1",
				invocation_start: true,
				after_answer: true,
				completed: true,
				has_narration_rows: false,
				all_cross_session: false,
				label_kind: { kind: "wake" },
				action_count: 1,
				failed_count: 0,
				worked_seconds: 4,
				partial: false,
				complete: true,
				action_buckets: [{ name: "bash", count: 1 }],
				intents: ["Poll 1"],
				group: null,
				internal: {
					receipts: 1,
					first_ts: (TS + HALF_HOUR) / 1000,
					live: false,
					unsettled: false,
				},
				has_internal_origin: true,
				exits_receipt_context: true,
				media: [],
				media_count: 0,
				stamp_ts: null,
				carries_turn_head: false,
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	const liveAt = TS + HALF_HOUR + 30_000;
	const withLiveTail = [
		...coldState.records,
		row(
			"w-r4-live",
			"wake",
			{ ts: liveAt, text: "Wake live", invocationStart: true },
			"trace",
		).record,
		tool(
			"t-r4-live",
			{
				ts: liveAt + 2_000,
				phase: "running",
				startedAt: liveAt + 1_000,
				endedAt: null,
				durationS: null,
			},
			"trace",
		).record,
	];
	const [tailRun] = collapsePlan(buildRows(withLiveTail, []), {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: liveAt,
	}).runs;
	assert.equal(tailRun.segments.length, 1);
	assert.equal(tailRun.segments[0].internal?.live, true);
	assert.equal(tailRun.segments[0].internal?.unsettled, true);

	// With a streaming assistant following t-r4-live, span.to is not the run tail
	// so live is false while unsettled remains true (matching raw internalEpisodeOf).
	const withStreamingAssistant = [
		...coldState.records,
		row(
			"w-r4-live",
			"wake",
			{ ts: liveAt, text: "Wake live", invocationStart: true },
			"trace",
		).record,
		tool("t-r4-live", { ts: liveAt + 2_000, durationS: 2 }, "trace").record,
		answer("a-r4-stream", {
			ts: liveAt + 3_000,
			streaming: true,
			stopReason: null,
		}).record,
	];
	const [streamRun] = collapsePlan(buildRows(withStreamingAssistant, []), {
		live: true,
		activeTurn: true,
		activeTurnStartedAtMs: liveAt,
	}).runs;
	assert.equal(streamRun.segments[0].internal?.unsettled, true);
	assert.equal(streamRun.segments[0].internal?.live, false);
});

test("R5: large backward clock jump (-3h) fails closed and splits instead of clamping to 0ms", () => {
	const makeWithDelta = (deltaMs) => [
		user("u-r5", { ts: TS - 60_000 }),
		row(
			"w-r5-1",
			"wake",
			{ ts: TS, text: "Wake 1", invocationStart: true },
			"item",
		),
		tool("t-r5-1", { ts: TS + 4_000, durationS: 4 }, "trace"),
		quiet("q-r5-1", { ts: TS + 5_000 }),
		row(
			"w-r5-2",
			"wake",
			{ ts: TS + 5_000 + deltaMs, text: "Wake 2", invocationStart: true },
			"trace",
		),
		tool("t-r5-2", { ts: TS + 9_000 + deltaMs, durationS: 4 }, "trace"),
		answer("a-r5", { ts: TS + 10_000 + deltaMs, stopReason: "stop" }),
	];
	const [backwardRun] = collapsePlan(makeWithDelta(-3 * 3600_000), {
		live: false,
	}).runs;
	assert.equal(
		backwardRun.segments.length,
		2,
		"backward -3h clock jump fails closed and splits into 2 bars",
	);
	const [minorSkewRun] = collapsePlan(makeWithDelta(-500), {
		live: false,
	}).runs;
	assert.equal(
		minorSkewRun.segments.length,
		1,
		"minor -500ms clock skew within INVOCATION_FLOOR_SKEW_MS still lumps",
	);
});

test("recentBrowsing anchors the header favicon across up to two non-browser tool rows, then clears", () => {
	const browser = (id, extra = {}) =>
		tool(id, {
			toolName: "browser",
			phase: "done",
			args: { url: "https://docs.example/api", tab: "#7" },
			...extra,
		});
	const read = (id) => tool(id, { toolName: "read", phase: "done" });
	const factsOfRows = (rows) =>
		planOf([user("u1"), ...rows], true).runs[0].segments[0].facts;

	// One or two interleaved non-browser tool rows after a browser call keep the
	// anchor (its site fields parsed from the browser args).
	const afterOne = factsOfRows([browser("t1"), read("t2")]);
	assert.deepEqual(afterOne.recentBrowsing, {
		browsingUrl: "https://docs.example/api",
		browsingTabId: 7,
	});
	const afterTwo = factsOfRows([browser("t1"), read("t2"), read("t3")]);
	assert.deepEqual(afterTwo.recentBrowsing, {
		browsingUrl: "https://docs.example/api",
		browsingTabId: 7,
	});

	// Three non-browser rows after the browser call put it outside the recency
	// window, so the anchor clears.
	const afterThree = factsOfRows([
		browser("t1"),
		read("t2"),
		read("t3"),
		read("t4"),
	]);
	assert.equal(afterThree.recentBrowsing, null);

	// A later browser call re-anchors with its own site, and the active tool
	// keeps reporting its target.
	const refreshed = factsOfRows([
		browser("t1"),
		read("t2"),
		read("t3"),
		read("t4"),
		tool("t5", {
			toolName: "browser",
			phase: "running",
			args: { url: "https://other.example/x", tab: 11 },
		}),
	]);
	assert.deepEqual(refreshed.recentBrowsing, {
		browsingUrl: "https://other.example/x",
		browsingTabId: 11,
	});
	assert.equal(refreshed.activeTool?.browsingUrl, "https://other.example/x");
	assert.equal(refreshed.activeTool?.browsingTabId, 11);

	// A URL-less browser action still anchors with an empty target, so the
	// favicon selector can fall back to the session's held tab.
	const urlLess = factsOfRows([
		tool("t1", {
			toolName: "browser",
			phase: "done",
			args: { action: "click" },
		}),
		read("t2"),
	]);
	assert.deepEqual(urlLess.recentBrowsing, {});
});

test("recentBrowsing clears when an opaque collapsed_segment follows the browser call", () => {
	const collapsedRecord = {
		kind: "collapsed_segment",
		id: "seg-ph-browse",
		ts: TS + 20,
		runKey: "a-browse-clear",
		segmentKey: "seg:ph-browse",
		firstId: "tool:old",
		spanStartId: "entry-old",
		spanEndId: "entry-old2",
		firstSeq: 1,
		lastSeq: 1,
		firstTs: TS + 20,
		lastTs: TS + 21,
		rowCount: 1,
		paintableCount: 1,
		afterAnswer: false,
		labelKind: null,
		internal: null,
		group: null,
		completed: true,
		sawWork: true,
		closesQuietly: false,
		stampTs: null,
		actionCount: 1,
		crossSessionActionCount: 0,
		actionBuckets: [{ name: "read", count: 1 }],
		failedCount: 0,
		workedSeconds: 0.4,
		crossSessionWorkedSeconds: 0,
		partial: false,
		complete: true,
		intents: ["Inspecting schema"],
		receiptSender: null,
		media: [],
		mediaCount: 0,
	};
	const plan = planOf(
		[
			user("u1"),
			tool("t1", {
				toolName: "browser",
				phase: "done",
				args: { url: "https://docs.example/api", tab: 7 },
			}),
			{ record: collapsedRecord, gap: "trace", closesTurn: false },
			tool("t2", { toolName: "read", phase: "running" }),
		],
		true,
	);
	const segments = plan.runs[0].segments;
	for (const segment of segments) {
		assert.equal(
			segment.facts.recentBrowsing,
			null,
			"the opaque collapsed span clears any browser anchor before it",
		);
	}
});

/* "Show progress updates" off: settled between-step notes join their bar. */
const NOTE = { callsTools: true, stopReason: "toolUse", text: "Checking." };
const FINAL = { callsTools: false, stopReason: "stop", text: "All checked." };
let noteSeq = 0;
const noteRecord = {
	U: (id) => user(id).record,
	N: (id) => answer(id, NOTE).record,
	A: (id) => answer(id, FINAL).record,
	T: (id) =>
		tool(id, { toolCallId: id, args: {}, phase: "done", durationS: 1 }).record,
	P: (id) =>
		row(id, "peer", {
			body: "Batch ready.",
			sender: { pid: "", conversationName: "feeder", cwd: "", sessionId: "" },
		}).record,
	W: (id) => row(id, "wake", { text: "Timer fired." }).record,
	X: (id) => row(id, "notice", { text: "Info.", level: "info" }).record,
	I: (id) =>
		row(id, "notice", {
			text: "Interrupted",
			level: "warning",
			complete: true,
		}).record,
	E: (id) =>
		row(id, "custom", {
			customType: "session_incident",
			text: "[session incident] A result could not be saved.",
			level: "error",
		}).record,
	C: (id) => ({ ...noteRecord.S(id), closesQuietly: true }),
	J: (id) =>
		row(id, "custom", {
			customType: "job_result",
			text: "Job done.",
			level: "info",
		}).record,
	Z: (id) =>
		tool(id, { toolCallId: id, toolName: "no_reply", args: {}, phase: "done" })
			.record,
	F: (id) =>
		tool(id, { toolCallId: id, toolName: "notify", args: {}, phase: "done" })
			.record,
	S: (id) =>
		row(id, "collapsed_segment", {
			runKey: "run",
			segmentKey: `seg:${id}`,
			firstId: `${id}-first`,
			spanStartId: `${id}-first`,
			spanEndId: `${id}-last`,
			rowCount: 2,
			paintableCount: 2,
			afterAnswer: false,
			labelKind: null,
			internal: null,
			group: null,
			completed: true,
			isStep: true,
			sawWork: true,
			closesQuietly: false,
			stampTs: null,
			actionCount: 3,
			crossSessionActionCount: 0,
			actionBuckets: [{ name: "read", count: 3 }],
			failedCount: 0,
			workedSeconds: 2,
			crossSessionWorkedSeconds: 0,
			partial: false,
			complete: true,
			intents: [],
			receiptSender: null,
			media: [{ recordId: id, id: `${id}:0`, data: "", mimeType: "image/png" }],
			mediaCount: 1,
		}).record,
	// The condensed span that holds the message a self-started reply answers.
	H: (id) => ({ ...noteRecord.S(id), isStep: false, hasInternalOrigin: true }),
};
/** `"U N T A"` -> rows `U0 N1 T2 A3`, through the transcript's own `buildRows`. */
const noteRows = (shape, patch = {}) => {
	noteSeq += 1;
	return buildRows(
		shape.split(" ").map((kind, i) => ({
			...noteRecord[kind](`${kind}${i}`),
			ts: TS + noteSeq * 100_000 + i * 1000,
			...patch[`${kind}${i}`],
		})),
		[],
	);
};
const barsOf = (plan) =>
	plan.runs.flatMap((run) =>
		run.segments
			.filter((segment) => segment.collapsed)
			.map((segment) => segment.rows.map((r) => r.record.id).join(" ")),
	);
const shownOf = (rows, plan) => {
	const hidden = new Set(barsOf(plan).flatMap((ids) => ids.split(" ")));
	return rows
		.map((r) => r.record.id)
		.filter((id) => !hidden.has(id))
		.join(" ");
};
const foldPlan = (rows, options = {}) =>
	collapsePlan(rows, { live: false, foldProgressNotes: true, ...options });

test("progress notes off: each settled shape folds its notes in order and keeps what it owes", () => {
	const shapes = [
		// shape, shown when Off, bars when Off
		["U N T N T A", "U0 A5", ["N1 T2 N3 T4"]],
		["U N S N S A", "U0 A5", ["N1 S2 N3 S4"]],
		// A steer stays put; the notes either side of it fold.
		["U N T U N T A", "U0 U3 A6", ["N1 T2", "N4 T5"]],
		// Interrupted: the turn's last words are all the reader has.
		["U N T N T I", "U0 N3 I5", ["N1 T2", "T4"]],
		// A follow-up cycle folds into its own bar, below the first answer.
		["U N T A W N T A", "U0 A3 A7", ["N1 T2", "W4 N5 T6"]],
		// A note with only its own card beside it has no bar to join.
		["U N F A", "U0 N1 F2 A3", []],
	];
	for (const mode of ["by-turn", "by-response"])
		for (const [shape, shown, bars] of shapes) {
			const rows = noteRows(shape);
			const plan = foldPlan(rows, { mode });
			assert.equal(shownOf(rows, plan), shown, `${mode} ${shape}`);
			assert.deepEqual(barsOf(plan), bars, `${mode} ${shape}`);
		}
});

test("progress notes off: a stopped or quiet turn keeps its last words when later work lands", () => {
	const shapes = [
		["U N T N T I W A", "N3"],
		["U N T N T I W N T A", "N3"],
		["U N T N T I J N T A", "N3"],
		["U N T N T I P N T A", "N3"],
		["U N T N T E W N T A", "N3"],
		["U N S N S I W N S A", "N3"],
		["U N T Z W N T A", "N1"],
		["U N T N T Z J N T A", "N3"],
		["U N S N C W N S A", "N3"],
		// Each ending keeps its own last words.
		["U N T I W N T N T I W N T A", "N1 N7"],
		// A reply after the note is the last word, so the note folds.
		["U N T A I W N T A", ""],
	];
	for (const mode of ["by-turn", "by-response"])
		for (const [shape, notes] of shapes) {
			const rows = noteRows(shape);
			assert.equal(
				shownOf(rows, foldPlan(rows, { mode }))
					.split(" ")
					.filter((id) => id.startsWith("N"))
					.join(" "),
				notes,
				`${mode} ${shape}`,
			);
		}
});

test("progress notes off: an error incident mid-turn folds nothing until the turn itself ends", () => {
	for (const shape of ["U N T N T E", "U N T N T E N T"])
		for (const live of [true, false]) {
			const rows = noteRows(shape);
			assert.deepEqual(
				barsOf(foldPlan(rows, { live })),
				barsOf(collapsePlan(rows, { live })),
				`${shape} live=${live}`,
			);
		}
	const ended = noteRows("U N T N T E N T A");
	assert.equal(shownOf(ended, foldPlan(ended)), "U0 N3 E5 A8");
	// A later run proves that the one the incident stopped is over.
	const older = noteRows("U N T N T E U A");
	assert.equal(shownOf(older, foldPlan(older)), "U0 N3 E5 U6 A7");
});

test("progress notes off: a self-started reply folds the same loaded raw or condensed", () => {
	// Core labels every span of such a reply after what started it.
	const condensedReply = (shape, kind, patch = {}) =>
		noteRows(shape, {
			...patch,
			...Object.fromEntries(
				shape.split(" ").flatMap((letter, i) =>
					"SCH".includes(letter)
						? [
								[
									`${letter}${i}`,
									{
										labelKind: { kind },
										hasInternalOrigin: letter === "H",
										...patch[`${letter}${i}`],
									},
								],
							]
						: [],
				),
			),
		});
	const prose = (rows, mode) =>
		shownOf(rows, foldPlan(rows, { mode }))
			.split(" ")
			.filter((id) => "NA".includes(id[0]))
			.join(" ");
	const shapes = [
		// raw (R is the message), condensed, prose left on screen
		["U A R N T N T A", "U A H N S N S A", "A1 A7"],
		// A separate reply without calls stays, like the final answer.
		["U A R N T A N T A", "U A H N S A N S A", "A1 A5 A8"],
		// Each stopped or quiet turn still keeps its last words.
		["U A R N T N T I R N T A", "U A H N S N S I H N S A", "A1 N5 A11"],
		["U A R N T N Z R N T A", "U A H N S N C H N S A", "A1 N5 A10"],
	];
	for (const mode of ["by-turn", "by-response"])
		for (const [kind, letter] of [
			["wake", "W"],
			["peer", "P"],
			["job", "J"],
		]) {
			for (const [raw, condensed, shown] of shapes) {
				const at = `${mode} ${kind} ${condensed}`;
				assert.equal(prose(noteRows(raw.replaceAll("R", letter)), mode), shown);
				assert.equal(prose(condensedReply(condensed, kind), mode), shown, at);
			}
			// Work after a reply that declares no stop has not settled the turn.
			const unsettled = { A5: { stopReason: null } };
			assert.equal(
				prose(noteRows(`U A ${letter} N T A T`, unsettled), mode),
				"A1 N3 A5",
			);
			assert.equal(
				prose(condensedReply("U A H N S A S", kind, unsettled), mode),
				"A1 N3 A5",
				`${mode} ${kind} unsettled`,
			);
			// A span that holds a message, or does not say, still starts a cycle.
			for (const hasInternalOrigin of [true, undefined])
				assert.equal(
					prose(
						condensedReply("U A H N S N S A", kind, {
							S6: { hasInternalOrigin },
						}),
						mode,
					),
					"A1 N5 A7",
					`${mode} ${kind} hasInternalOrigin=${hasInternalOrigin}`,
				);
		}
});

test("progress notes off: a message after a stopped turn stays wherever the shipped plan shows it", () => {
	const plain = { labelKind: { kind: "wake" }, hasInternalOrigin: false };
	for (const mode of ["by-turn", "by-response"]) {
		const visible = (rows, options) =>
			shownOf(rows, collapsePlan(rows, { live: false, mode, ...options }));
		for (const ending of ["I", "E"])
			for (const message of ["P", "W", "J"]) {
				const shape = `U N N S ${ending} ${message}`;
				const rows = noteRows(shape, { S3: plain });
				const on = `U0 N1 N2 ${ending}4 ${message}5`;
				assert.equal(visible(rows), on, `On ${mode} ${shape}`);
				assert.equal(visible(rows, { foldProgressNotes: false }), on);
				assert.equal(
					visible(rows, { foldProgressNotes: true }),
					on, // N1 has no work beside it to fold into, N2 is the last word.
					`Off ${mode} ${shape}`,
				);
			}
		// The earlier note still folds around the same trailing message.
		const folding = noteRows("U N T N S I P", { S4: plain });
		assert.equal(
			visible(folding, { foldProgressNotes: true }),
			"U0 N3 I5 P6",
			mode,
		);
		// A message the shipped plan puts in a bar stays in one.
		const barred = noteRows("U N T P T N T A");
		assert.deepEqual(barsOf(collapsePlan(barred, { live: false, mode })), [
			"T2 P3 T4",
			"T6",
		]);
		assert.deepEqual(barsOf(foldPlan(barred, { mode })), ["N1 T2 P3 T4 N5 T6"]);
	}
});

test("progress notes off: a merged bar over unloaded spans sums them and asks for each", () => {
	const plan = foldPlan(noteRows("U N S N S A"));
	const [segment] = plan.runs[0].segments;
	assert.equal(segment.facts.actions, 6);
	assert.equal(segment.facts.durationS, 4);
	assert.equal(segment.condensedMediaCount, 2);
	assert.deepEqual(
		segment.collapsedSpans.map((span) => span.spanStartId),
		["S2-first", "S4-first"],
	);
});

test("progress notes off: nothing folds while its cycle is still being written", () => {
	for (const shape of ["U N T N T", "U N T U N T"])
		for (const mode of ["by-turn", "by-response"])
			for (const live of [true, false]) {
				const rows = noteRows(shape);
				const options = { live, mode, watchedRunId: "U0" };
				assert.deepEqual(
					foldPlan(rows, options),
					collapsePlan(rows, options),
					`${shape} live=${live}`,
				);
			}
	// A wake reopens the run: the settled cycle stays folded, the new one is shown.
	const reopened = noteRows("U N T A W N T");
	assert.equal(
		shownOf(reopened, foldPlan(reopened, { live: true })),
		"U0 A3 N5",
	);
});

test("progress notes off: a row the shipped plan leaves loose never joins a note's bar", () => {
	for (const [shape, kept] of [
		["P N T A", "P0"],
		["U P N T A", "P1"],
		["U X N T A", "X1"],
	]) {
		const rows = noteRows(shape);
		const shipped = shownOf(rows, collapsePlan(rows, { live: false }));
		assert.ok(shipped.split(" ").includes(kept), `${shape}: shown when On`);
		const folded = shownOf(rows, foldPlan(rows)).split(" ");
		assert.ok(folded.includes(kept), `${shape}: still shown when Off`);
		assert.ok(!folded.some((id) => id.startsWith("N")), `${shape}: note folds`);
	}
});

test("progress notes off: every row that is not plainly a routine note stays on screen", () => {
	const kept = {
		"unknown callsTools": { callsTools: undefined },
		"null callsTools": { callsTools: null },
		"no calls": { callsTools: false },
		"stop with calls": { stopReason: "stop" },
		"no stop reason": { stopReason: null },
		error: { error: true },
		truncated: { truncated: "prefix" },
		"inline UI": { inlineUi: { v: 1, widgets: [] } },
		image: { images: [{ recordId: "N1", id: "N1:0", mimeType: "image/png" }] },
		streaming: { streaming: true },
	};
	const control = noteRows("U N T N T A");
	assert.equal(shownOf(control, foldPlan(control)), "U0 A5");
	for (const [name, patch] of Object.entries(kept)) {
		const rows = noteRows("U N T N T A", { N1: patch });
		assert.ok(shownOf(rows, foldPlan(rows)).split(" ").includes("N1"), name);
	}
	// Prose that introduces an ask is marked by `buildRows`, not by its own fields.
	const ask = noteRows("U N T N T A", { T2: { toolName: "ask" } });
	assert.equal(ask[1].prominentProse, true);
	assert.ok(shownOf(ask, foldPlan(ask)).split(" ").includes("N1"));
});

test("progress notes on, or not stated, is the shipped plan; off moves the plan's key", () => {
	const options = { live: false };
	for (const shape of ["U N T N T A", "P N T A", "U N S N S A"]) {
		const rows = noteRows(shape);
		assert.deepEqual(
			collapsePlan(rows, { ...options, foldProgressNotes: false }),
			collapsePlan(rows, options),
		);
	}
	const absent = collapsePlanOptionsKey(options);
	assert.equal(
		collapsePlanOptionsKey({ ...options, foldProgressNotes: false }),
		absent,
	);
	assert.notEqual(
		collapsePlanOptionsKey({ ...options, foldProgressNotes: true }),
		absent,
	);
	// The layout fact the fold reads is in the rows half of the key.
	const rows = noteRows("U N T N T A");
	assert.notEqual(
		collapseRowsKey(rows),
		collapseRowsKey(
			rows.map((r, i) => (i === 1 ? { ...r, prominentProse: true } : r)),
		),
	);
});

test("progress notes off: the widen counts the rows this rendering paints", () => {
	const rows = noteRows("U N T N T A");
	const options = {
		step: 60,
		snapMaxExtra: 300,
		completedRunMaxExtra: WINDOW_ALIGN_COMPLETED_RUN_MAX_EXTRA,
	};
	assert.equal(paintedRows(rows, 60, options), 4);
	assert.equal(
		paintedRows(rows, 60, { ...options, foldProgressNotes: true }),
		2,
	);
});

test("progress notes off: an answer's files condense exactly when they do with notes shown", () => {
	for (const [shape, condensed] of [
		["U T A", true],
		["U N T A", true],
		["U N T N T A", false],
	]) {
		const rows = noteRows(shape);
		const artifactOwner = rows.at(-1).record.id;
		for (const plan of [collapsePlan(rows, { live: false }), foldPlan(rows)])
			assert.equal(
				runIsCondensed(plan.runs[0], new Set(), { artifactOwner }),
				condensed,
				shape,
			);
	}
});
