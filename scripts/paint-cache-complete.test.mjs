import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE PAINT CACHE'S `complete` FLAG: are the cached rows the WHOLE
 * conversation, or only the newest suffix of it?
 *
 * WHY THE CACHE HAS TO SAY (P2 of the session-switch plan, probe evidence in
 * `short-cache-probe.md`). The cache keeps at most `PAINT_CACHE_MAX_ROWS` rows
 * and `PAINT_CACHE_SESSION_BYTES` bytes, newest-first, so a cached return to a
 * heavy conversation paints a SUFFIX. The transcript column top-anchors a
 * conversation that is shorter than the pane (`mb-auto`, canonical-transcript
 * .tsx), which is right for a genuinely short conversation and wrong for a
 * suffix: at snapshot landing the page makes the column overflow, the auto
 * margin resolves to zero, and the rows bottom-pack - measured on a built
 * renderer at 500/700 KB tool results, the last row moved 212.6 px and the
 * first visible row 200.6 px in ONE frame (26/26 and 16/16 runs).
 *
 * WHAT IS ASSERTED HERE is the store's own contract, in the store's own terms -
 * no DOM, no React:
 *
 * - complete ONLY when nothing was trimmed AND no older rows are owed;
 * - owed means: the page said so (`hasMore`), no page named a start at all
 *   (`oldestId` null - a live-only pane), or a settings prune
 *   is waiting on its older native target (`profileHistoryPending`);
 * - a pane still STALE at its write carries the seed's claim instead of
 *   re-deriving it, because the cache cleared that transcript's cursor and the
 *   derivation can only answer "incomplete" there (agent review F1);
 * - a trim by either ceiling makes it incomplete, because a suffix that
 *   dropped rows is the exact shape the jump was measured on;
 * - a paint trimmed to nothing still leaves no entry - the flag must not
 *   resurrect a cache hit.
 *
 * The module reaches `transcript-reducer` and therefore this app's i18n core;
 * that is why the bundle below aliases the renderer's path aliases rather than
 * importing the source directly, as `paint-cache-anchor.test.mjs` does.
 */

const bundle = await build({
	stdin: {
		contents: 'export * from "./src/renderer/src/shared/store/paint-cache";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
});
const paintCache = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const TS = 1_760_000_000_000;
const session = "s1";

const user = (id, over = {}) => ({
	kind: "user",
	id,
	ts: TS,
	text: "Which invoices were late last month?",
	images: [],
	...over,
});
const answer = (id, over = {}) => ({
	kind: "assistant",
	id,
	ts: TS,
	text: "Four invoices were late.",
	streaming: false,
	stopReason: null,
	error: false,
	...over,
});
const streaming = (id) => ({ ...answer(id), streaming: true });

/*
 * A pane whose page named the cursor at its first row and said there is
 * nothing older: the shape a fully loaded short conversation has. Every case
 * that wants a different page knowledge overrides the three fields.
 */
const transcriptOf = (records, over = {}) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: records.length > 0 ? records[0].id : null,
	oldestTs: records.length > 0 ? TS : 0,
	hasMore: false,
	argsByCall: new Map(),
	compacting: false,
	compactingSince: 0,
	viewEpoch: 0,
	...over,
});

const reset = () => paintCache.__resetPaintCache();

test("a conversation the page loaded whole is cached complete", () => {
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
	});
	const paint = paintCache.readPaint(session);
	assert.ok(paint, "the paint was written");
	assert.equal(
		paint.complete,
		true,
		"nothing was trimmed and the page named the conversation's start: these rows are all of it, so the pane may top-anchor them",
	);
	// Untrimmed paints retain `oldestId`/`hasMore` so delta-resumed revisits keep
	// an accurate paging cursor (`hasMore` is false and `oldestId` is the first row).
	assert.equal(paint.transcript.hasMore, false);
	assert.equal(paint.transcript.oldestId, "u1");
});

test("a page that owes older rows is cached incomplete", () => {
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u2"), answer("a2")], { hasMore: true }),
	});
	assert.equal(
		paintCache.readPaint(session)?.complete,
		false,
		"the backend said more rows exist above these, so this paint is a suffix whatever its size",
	);
});

test("a pane no page named a start for is cached incomplete", () => {
	reset();
	// A pane that is NOT stale - no cached entry is behind these rows, so they are
	// the live ones: nothing here says the conversation begins at u3, and an
	// absent cursor is not a statement that the transcript is whole. This is the
	// demotion the cache intends, and it stays (agent review F1): only a pane still
	// painting a seeded entry has a coverage claim its own rows cannot re-derive.
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u3")], { oldestId: null, oldestTs: 0 }),
	});
	assert.equal(
		paintCache.readPaint(session)?.complete,
		false,
		"no page named the start, so completeness is unknown and is not claimed",
	);
});

test("a stale pane's leave keeps the coverage its seed claimed", () => {
	reset();
	// The population agent review F1 / QA Q1 measured: a short conversation the
	// last visit proved whole, left AGAIN before its snapshot landed. The return's
	// transcript has no paging cursor (the cache clears it on the way in), so
	// re-deriving would demote the entry and the NEXT return would bottom-align
	// it, then move every row up when the page landed (253.1 px on one turn).
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")]),
	});
	const seeded = paintCache.readPaint(session);
	assert.equal(
		seeded?.complete,
		true,
		"the first visit's page proved the whole conversation",
	);
	assert.equal(
		seeded?.transcript.oldestId,
		"u1",
		"an untrimmed paint preserves its paging cursor",
	);
	paintCache.writePaint(session, {
		transcript: { ...seeded.transcript, oldestId: null, oldestTs: 0 },
		complete: seeded.complete,
	});
	assert.equal(
		paintCache.readPaint(session)?.complete,
		true,
		"the claim the stale pane was painting travels with its rows, so the next return still top-anchors",
	);
});

test("a stale pane cannot claim coverage its seed did not have", () => {
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u2")], { hasMore: true }),
	});
	const seeded = paintCache.readPaint(session);
	assert.equal(seeded?.complete, false, "the page said older rows exist");
	paintCache.writePaint(session, {
		transcript: seeded.transcript,
		complete: seeded.complete,
	});
	assert.equal(
		paintCache.readPaint(session)?.complete,
		false,
		"an incomplete seed stays incomplete; carrying is not an upgrade",
	);
});

test("a carried claim cannot outvote a trim", () => {
	reset();
	// Rows that arrived live during the stale window can push the paint over a
	// ceiling, and what survives is then a suffix whatever the seed knew.
	const rows = Array.from({ length: 205 }, (_, index) => user(`u${index}`));
	paintCache.writePaint(session, {
		transcript: transcriptOf(rows),
		complete: true,
	});
	assert.equal(
		paintCache.readPaint(session)?.complete,
		false,
		"the trim decides before the carried claim does",
	);
});

test("a pane whose snapshot landed derives from its page again", () => {
	reset();
	// Once the page lands the pane is not stale and the hook carries nothing: the
	// cursor and `hasMore` are the authority, as before the seed-window fix.
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u5"), answer("a5")]),
	});
	assert.equal(
		paintCache.readPaint(session)?.complete,
		true,
		"the snapshot named the conversation's start and owed nothing older",
	);
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u5"), answer("a5")], { hasMore: true }),
	});
	assert.equal(
		paintCache.readPaint(session)?.complete,
		false,
		"and the same pane owing older rows is incomplete, with nothing carried to override it",
	);
});

test("a row-cap trim is cached incomplete", () => {
	reset();
	const rows = Array.from({ length: 205 }, (_, index) => user(`u${index}`));
	paintCache.writePaint(session, {
		transcript: { ...transcriptOf(rows), fork: { at: 100, reached: true } },
	});
	const paint = paintCache.readPaint(session);
	assert.equal(
		paint?.transcript.fork,
		undefined,
		"a trimmed tail cannot mark its first surviving user",
	);
	assert.equal(paint?.transcript.records.length, 200, "the row ceiling");
	assert.equal(
		paint?.complete,
		false,
		"five rows were dropped from the front, so the retained rows are a suffix even though the page said there was nothing older",
	);
});

test("a byte-cap trim is cached incomplete", () => {
	reset();
	// 60 rows of ~40 KB: ~2.4 MB against the 2 MiB per-conversation ceiling, so
	// the trim is by bytes rather than by count - the measured jump's shape.
	const heavy = "x".repeat(40 * 1024);
	const rows = Array.from({ length: 60 }, (_, index) =>
		answer(`a${index}`, { text: heavy }),
	);
	paintCache.writePaint(session, { transcript: transcriptOf(rows) });
	const paint = paintCache.readPaint(session);
	assert.ok(
		paint && paint.transcript.records.length < rows.length,
		"the byte ceiling dropped rows",
	);
	assert.equal(
		paint.complete,
		false,
		"the retained rows are the newest suffix, so the pane must not top-anchor them",
	);
});

test("a settings prune still waiting on its older target is cached incomplete", () => {
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u4"), answer("a4")], {
			profileHistoryPending: [{ id: "u4" }],
		}),
	});
	assert.equal(
		paintCache.readPaint(session)?.complete,
		false,
		"a pruned history has older rows this pane will re-read, so what it holds is not the whole conversation",
	);
});

test("a paint trimmed to nothing is still no entry at all", () => {
	reset();
	paintCache.writePaint(session, {
		transcript: transcriptOf([streaming("a1")]),
		busy: true,
	});
	assert.equal(
		paintCache.readPaint(session),
		null,
		"only in-flight rows: dropping them all leaves nothing to paint, and a completeness flag cannot make that a hit",
	);
	assert.equal(paintCache.paintMissReason(session), "empty-after-trim");
});

test("sanitizeCachedFrontend strips live/attention/gate/actionable state and keeps display readings", () => {
	reset();
	const raw = {
		state_version: 2,
		session_id: session,
		epoch: "e-1",
		sequence: 42,
		attention: {
			unseen: true,
			anchor_id: "a1",
			epoch: "e-1",
			sequence: 42,
		},
		asks: [{ id: "ask-1", status: "open", question: "Continue?" }],
		asks_open: 1,
		asks_truncated: true,
		cwd: "/Users/me/project",
		conversation_title: "Switch smoothness",
		conversation_title_user_set: true,
		conversation_title_forked: false,
		goal: "Ship zero-jitter switching",
		goal_status: "active",
		goal_judge: { state: "stalled", reason: "timeout" },
		active_agent: "coder",
		active_team: "lopdev",
		selected_model: { provider: "anthropic", model: "claude-opus-4" },
		effective_model: { provider: "anthropic", model: "claude-opus-4" },
		model_access: { state: "expired", message: "Sign in again" },
		streaming: true,
		loop: { status: "running", iteration: 3 },
		generation: 1,
		pending_gate: { kind: "approval", id: "gate-1" },
		history_cursor: "a1",
		live_events: [{ type: "delta", text: "half" }],
		queued_steering: [{ id: "steer-1", text: "pause after step" }],
		jobs: [
			{ id: "j1", kind: "subagent", status: "running" },
			{ id: "j2", kind: "bash", status: "done" },
		],
		todos: [{ text: "verify", status: "pending" }],
		wakes: [],
		monitors: [],
		mcp_servers: [],
		model_catalogue: [],
		context_tokens: 12_500,
		context_is_estimate: false,
		context_window: 200_000,
		context_breakdown: null,
		cumulative_parent_cost: 0.42,
		subagent_cost: 0.05,
		cost_knowledge: "exact",
		active_duration_s: 38,
		activity_started_at: 1_760_000_000,
		activity_phase: "thinking",
		activity_phase_started_at: 1_760_000_000,
	};
	const openFrame = {
		runs: new Map([["a1", { actionCount: 3, partial: false }]]),
		page: { carried: new Set(["u1", "a1"]), tailId: "a1" },
	};
	paintCache.writePaint(session, {
		transcript: transcriptOf([user("u1"), answer("a1")], { hasMore: true }),
		cachedFrontend: raw,
		openFrame,
	});
	const paint = paintCache.readPaint(session);
	assert.ok(paint?.cachedFrontend, "cachedFrontend is retained for Frame 1");
	assert.equal(
		"attention" in paint.cachedFrontend,
		false,
		"attention must be omitted so read receipts never act on cached state",
	);
	assert.equal(
		"asks" in paint.cachedFrontend,
		false,
		"asks must be omitted so ask capability/items never read stale cached claims",
	);
	assert.equal("asks_open" in paint.cachedFrontend, false);
	assert.equal("asks_truncated" in paint.cachedFrontend, false);
	assert.deepEqual(paint.cachedFrontend.live_events, []);
	assert.equal(paint.cachedFrontend.pending_gate, null);
	assert.equal(paint.cachedFrontend.streaming, false);
	assert.equal(paint.cachedFrontend.activity_started_at, null);
	assert.equal(paint.cachedFrontend.activity_phase, "");
	assert.equal(paint.cachedFrontend.activity_phase_started_at, null);
	assert.equal(paint.cachedFrontend.model_access, null);
	assert.equal(paint.cachedFrontend.loop, null);
	assert.equal(paint.cachedFrontend.goal_judge, null);
	assert.deepEqual(paint.cachedFrontend.queued_steering, []);
	assert.deepEqual(
		paint.cachedFrontend.jobs,
		[],
		"jobs must be cleared so finished subagents/jobs never flash a stale running chip",
	);
	// Safe display readings survive intact.
	assert.equal(paint.cachedFrontend.cwd, "/Users/me/project");
	assert.equal(paint.cachedFrontend.goal, "Ship zero-jitter switching");
	assert.equal(paint.cachedFrontend.goal_status, "active");
	assert.equal(paint.cachedFrontend.active_agent, "coder");
	assert.equal(paint.cachedFrontend.active_team, "lopdev");
	assert.equal(paint.cachedFrontend.context_tokens, 12_500);
	assert.equal(paint.cachedFrontend.cumulative_parent_cost, 0.42);
	assert.equal(paint.cachedFrontend.active_duration_s, 38);
	assert.equal(paint.cachedFrontend.todos.length, 1);
	// Open-frame facts, display-only hasMore hint, and untrimmed paging cursor survive.
	assert.equal(paint.openFrame, openFrame);
	assert.equal(paint.hasMore, true);
	assert.equal(paint.transcript.hasMore, true);
	assert.equal(paint.transcript.oldestId, "u1");
});

test("trimRecords O(N) WeakMap measure matches exact JSON UTF-8 byte length across unicode, trims, and cyclic records", () => {
	reset();
	const encoder = new TextEncoder();
	const exactBytes = (records) =>
		records.length === 0 ? 0 : encoder.encode(JSON.stringify(records)).length;

	// Multi-byte UTF-8 rows (emoji + CJK + accented Latin).
	const unicodeRows = [
		user("u-utf8", { text: "日本語テスト 🚀 café naïve résumé" }),
		answer("a-utf8", { text: "完了しました ✅ — Δ = 0px" }),
	];
	paintCache.writePaint("utf8", { transcript: transcriptOf(unicodeRows) });
	const utf8Paint = paintCache.readPaint("utf8");
	assert.equal(utf8Paint?.bytes, exactBytes(utf8Paint.transcript.records));

	// Re-writing the exact same immutable record instances hits the WeakMap cache and matches bytes identically.
	paintCache.writePaint("utf8-repeat", {
		transcript: transcriptOf(unicodeRows),
	});
	const repeatPaint = paintCache.readPaint("utf8-repeat");
	assert.equal(repeatPaint?.bytes, utf8Paint?.bytes);
	assert.equal(repeatPaint?.bytes, exactBytes(repeatPaint.transcript.records));

	// Byte-cap trim keeps the exact newest suffix that fits (> 2 MiB UTF-8) and marks hasMore = true.
	const bigRows = Array.from({ length: 50 }, (_, index) =>
		answer(`b${index}`, { text: `λ${index}:${"é".repeat(25 * 1024)}` }),
	);
	paintCache.writePaint("big", { transcript: transcriptOf(bigRows) });
	const bigPaint = paintCache.readPaint("big");
	assert.ok(bigPaint && bigPaint.transcript.records.length < bigRows.length);
	assert.equal(bigPaint.bytes, exactBytes(bigPaint.transcript.records));
	assert.ok(bigPaint.bytes <= paintCache.PAINT_CACHE_SESSION_BYTES);
	assert.equal(bigPaint.hasMore, true);
	// Adding the next older dropped row must exceed the per-session byte budget.
	const droppedIndex = bigRows.length - bigPaint.transcript.records.length - 1;
	assert.ok(
		exactBytes(bigRows.slice(droppedIndex)) >
			paintCache.PAINT_CACHE_SESSION_BYTES,
	);

	// A cyclic older record stops accumulation cleanly while keeping newer serializable rows.
	const cyclic = user("u-cyclic");
	cyclic.self = cyclic;
	const cleanTail = answer("a-clean", { text: "still cached" });
	paintCache.writePaint("cyclic-older", {
		transcript: transcriptOf([cyclic, cleanTail]),
	});
	const cyclicPaint = paintCache.readPaint("cyclic-older");
	assert.deepEqual(
		cyclicPaint?.transcript.records.map((r) => r.id),
		["a-clean"],
	);
	assert.equal(cyclicPaint?.bytes, exactBytes(cyclicPaint.transcript.records));
	assert.equal(cyclicPaint?.hasMore, true);
});

test("writePaint strips finished ephemeral nested eval sub-calls while preserving delta_resume=1, durable diff bindings, and clean anchors", () => {
	reset();
	const encoder = new TextEncoder();
	const exactBytes = (records) =>
		records.length === 0 ? 0 : encoder.encode(JSON.stringify(records)).length;
	const hexDone = "1234567890abcdef1234567890abcdef";
	const hexBind = "fedcba0987654321fedcba0987654321";

	const finishedNested = {
		kind: "tool",
		id: `tool:eval-1:${hexDone}`,
		ts: TS + 100,
		toolCallId: `eval-1:${hexDone}`,
		toolName: "browser",
		intent: "Confirming exact mailbox in Recently deleted",
		args: { action: "read" },
		phase: "done",
		argumentBytes: 0,
		output: "ok",
		isError: false,
		durationS: 0.2,
		startedAt: null,
		endedAt: TS + 300,
		images: [],
		added: 0,
		removed: 0,
		diff: null,
		diffFull: null,
		stopped: false,
	};
	const durableNestedDiff = {
		...finishedNested,
		id: `tool:eval-1:${hexBind}`,
		toolCallId: `eval-1:${hexBind}`,
		toolName: "write",
		diff: ["+saved"],
		diffFull: { state: "archived", rows: 1 },
		captureOnly: true,
		sourceEntryId: "bind-1",
		journalSeq: 1,
		journalGeneration: "gen-pc-1",
	};
	const settledUser = user("u-1139", {
		journalSeq: 2,
		journalGeneration: "gen-pc-1",
		sourceEntryId: "u-1139",
		sourceAdmissionAnchor: `tool:eval-1:${hexDone}`,
		sourceAdmissionProofFallback: "u-0",
	});
	const settledAnswer = answer("a-1147", {
		journalSeq: 3,
		journalGeneration: "gen-pc-1",
		sourceEntryId: "a-1147",
	});
	const idleFrontend = {
		session_id: session,
		epoch: "ep-1",
		sequence: 42,
		streaming: false,
		live_events: [],
		pending_gate: null,
		queued_steering: [],
		jobs: [],
		loop: null,
		goal_judge: null,
		model_access: null,
		activity_started_at: null,
		activity_phase: "",
		activity_phase_started_at: null,
		asks: [],
		asks_open: 0,
		asks_truncated: false,
		attention: { unseen: false, revision: [1, 1] },
	};

	paintCache.writePaint(session, {
		transcript: transcriptOf(
			[
				user("u-0", { journalSeq: 0, journalGeneration: "gen-pc-1" }),
				finishedNested,
				durableNestedDiff,
				settledUser,
				settledAnswer,
			],
			{ journalMode: true, journalGeneration: "gen-pc-1" },
		),
		projection: "condensed:by-turn:show",
		cachedFrontend: idleFrontend,
		busy: false,
		streamEpoch: "ep-1",
		lastSeq: 42,
		verifiedSessionId: session,
	});
	const cached = paintCache.readPaint(session);
	assert.ok(cached);
	assert.deepEqual(
		cached.transcript.records.map((r) => r.id),
		["u-0", `tool:eval-1:${hexBind}`, "u-1139", "a-1147"],
		"finished ephemeral nested eval sub-call is stripped while durable diff_binding_v1 survives",
	);
	assert.equal(
		paintCache.canDeltaResumePaint(cached),
		true,
		"stripping finished ephemeral nested eval sub-calls must preserve zero-snapshot delta_resume=1",
	);
	assert.equal(cached.complete, true);
	const cachedUser = cached.transcript.records.find((r) => r.id === "u-1139");
	assert.equal(
		cachedUser?.sourceAdmissionAnchor,
		undefined,
		"dangling sourceAdmissionAnchor on a durable placed record is stripped in paint cache",
	);
	assert.equal(cachedUser?.sourceAdmissionProofFallback, undefined);
	assert.equal(
		cached.bytes,
		exactBytes(cached.transcript.records),
		"byte count matches cleaned retained records exactly",
	);

	// A still-running nested eval sub-call still counts as droppedLive and
	// disqualifies delta_resume=1 because the turn is mid-flight.
	paintCache.writePaint("running-nested", {
		transcript: transcriptOf(
			[
				user("u-0", { journalSeq: 0, journalGeneration: "gen-pc-1" }),
				{ ...finishedNested, phase: "running" },
			],
			{ journalMode: true, journalGeneration: "gen-pc-1" },
		),
		projection: "condensed:by-turn:show",
		cachedFrontend: idleFrontend,
		busy: false,
		streamEpoch: "ep-1",
		lastSeq: 43,
		verifiedSessionId: "running-nested",
	});
	const runningCached = paintCache.readPaint("running-nested");
	assert.ok(runningCached);
	assert.equal(
		paintCache.canDeltaResumePaint(runningCached),
		false,
		"dropping an in-flight running nested eval sub-call must still disqualify delta_resume=1",
	);
});

test("M1 & m2: mid-run writePaint strips orphaned unbound live nested edit when outer eval dropped, preserves durable diff_binding_v1, and freezes anchor-cleaned rows in DEV", async () => {
	reset();
	const hexUnbound = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
	const hexSettledOuter = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
	const hexDurable = "cccccccccccccccccccccccccccccccc";

	const runningOuterEval = {
		kind: "tool",
		id: "tool:eval-running",
		ts: TS + 10,
		toolCallId: "eval-running",
		toolName: "eval",
		intent: null,
		args: { code: "tool('edit')" },
		phase: "running",
		argumentBytes: 0,
		output: null,
		isError: false,
		durationS: null,
		startedAt: TS + 10,
		endedAt: null,
		images: [],
		added: 0,
		removed: 0,
		diff: null,
		diffFull: null,
		stopped: false,
	};
	const unboundNestedEdit = {
		...runningOuterEval,
		id: `tool:eval-running:${hexUnbound}`,
		ts: TS + 20,
		toolCallId: `eval-running:${hexUnbound}`,
		toolName: "edit",
		phase: "done",
		output: "updated",
		endedAt: TS + 25,
		added: 1,
		removed: 1,
		diff: ["-old", "+new"],
		diffFull: null,
	};
	const settledOuterEval = {
		...runningOuterEval,
		id: "tool:eval-settled",
		ts: TS + 5,
		toolCallId: "eval-settled",
		phase: "done",
		output: "ok",
		endedAt: TS + 8,
		sourceEntryId: "e-eval-settled",
		journalSeq: 1,
		journalGeneration: "gen-m1-pc",
	};
	const unboundBesideSettledOuter = {
		...unboundNestedEdit,
		id: `tool:eval-settled:${hexSettledOuter}`,
		ts: TS + 6,
		toolCallId: `eval-settled:${hexSettledOuter}`,
	};
	const durableNestedEdit = {
		...unboundNestedEdit,
		id: `tool:eval-running:${hexDurable}`,
		ts: TS + 22,
		toolCallId: `eval-running:${hexDurable}`,
		diffFull: { state: "archived", rows: 2 },
		captureOnly: true,
		sourceEntryId: "bind-m1-pc",
		journalSeq: 2,
		journalGeneration: "gen-m1-pc",
	};

	paintCache.writePaint("mid-run-unbound-edit", {
		transcript: transcriptOf(
			[
				user("u-0", { journalSeq: 0, journalGeneration: "gen-m1-pc" }),
				settledOuterEval,
				unboundBesideSettledOuter,
				runningOuterEval,
				unboundNestedEdit,
				durableNestedEdit,
			],
			{ journalMode: true, journalGeneration: "gen-m1-pc" },
		),
		projection: "condensed:by-turn:show",
		busy: true,
		streamEpoch: "ep-m1",
		lastSeq: 9,
		verifiedSessionId: "mid-run-unbound-edit",
	});
	const cached = paintCache.readPaint("mid-run-unbound-edit");
	assert.ok(cached);
	assert.deepEqual(
		cached.transcript.records.map((r) => r.id),
		[
			"u-0",
			"tool:eval-settled",
			`tool:eval-settled:${hexSettledOuter}`,
			`tool:eval-running:${hexDurable}`,
		],
		"mid-run writePaint strips finished unbound nested edit whose running outer eval was dropped while keeping durable diff_binding_v1 and nested edits whose outer eval survived",
	);

	// m2: Verify anchor-stripped records are deep-frozen under DEV immutability enforcement.
	const devBundle = await build({
		stdin: {
			contents: 'export * from "./src/renderer/src/shared/store/paint-cache";',
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		mainFields: ["module", "main"],
		conditions: ["import"],
		alias: {
			"@shared": "./src/renderer/src/shared",
			"@features": "./src/renderer/src/features",
		},
		loader: { ".css": "empty" },
		jsx: "automatic",
		define: { "import.meta.env": JSON.stringify({ DEV: true }) },
	});
	const devPaintCache = await import(
		`data:text/javascript;base64,${Buffer.from(devBundle.outputFiles[0].text).toString("base64")}`
	);
	devPaintCache.writePaint("dev-freeze-check", {
		transcript: transcriptOf(
			[
				user("u-0", { journalSeq: 0, journalGeneration: "gen-dev-1" }),
				user("u-1", {
					journalSeq: 1,
					journalGeneration: "gen-dev-1",
					sourceEntryId: "u-1",
					sourceAdmissionAnchor: "missing-anchor",
				}),
			],
			{ journalMode: true, journalGeneration: "gen-dev-1" },
		),
		projection: "condensed:by-turn:show",
		busy: false,
		streamEpoch: "ep-dev",
		lastSeq: 1,
		verifiedSessionId: "dev-freeze-check",
	});
	const devCached = devPaintCache.readPaint("dev-freeze-check");
	assert.ok(devCached);
	const cleaned = devCached.transcript.records.find((r) => r.id === "u-1");
	assert.equal(cleaned?.sourceAdmissionAnchor, undefined);
	assert.equal(
		Object.isFrozen(cleaned),
		true,
		"needsDanglingAnchorStrip must freeze cleaned records via freezeRecordDeep (m2)",
	);
});
