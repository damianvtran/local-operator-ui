import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

/*
 * Regression and performance verification for transcript ordering, condensing
 * stability, and live streaming UI update performance:
 *   C1: Provisional user echo preserves arrival order among unplaced rows
 *   C2: Busy/steered provisional user echo does not trap old-turn continuations
 *   C3: Legacy non-journalMode live starts use monotonic timestamps
 *   A2: snapWindowToRunBoundary keeps 720-row allowance for settled top runs
 *   A3: ownerInFlight bridges the 1-frame admitted -> turnAlive handoff gap
 *   A4: Synchronous watchedRun latching avoids 1-frame collapse flash
 *   A5: New run preserves prior tail TurnSummary key, DOM identity & open state
 *   B1-B7: O(1) streaming upsert fast path, zero render-time DOM scans/reflows,
 *          zero collapsePlan/foldRuns churn on prose tokens, and memoized
 *          TraceFold / TurnSummary / ToolRow / TranscriptEntrySlot.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;
const shims = {
	window,
	document: window.document,
	HTMLElement: window.HTMLElement,
	Node: window.Node,
	Element: window.Element,
	SVGElement: window.SVGElement,
	MouseEvent: window.MouseEvent,
	KeyboardEvent: window.KeyboardEvent,
	FocusEvent: window.FocusEvent,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	localStorage: window.localStorage,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	CSS: globalThis.CSS?.escape ? globalThis.CSS : { escape: (v) => String(v) },
	requestAnimationFrame: (callback) => window.setTimeout(callback, 0),
	cancelAnimationFrame: (id) => window.clearTimeout(id),
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	NodeFilter: window.NodeFilter,
	HTMLInputElement: window.HTMLInputElement,
	IntersectionObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
	},
	matchMedia: (query) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		dispatchEvent: () => false,
	}),
};
for (const [key, value] of Object.entries(shims)) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia ??= shims.matchMedia;
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;

const external = [
	"react",
	"react-dom",
	"react-dom/client",
	"react/jsx-runtime",
	"@tanstack/react-query",
];

const bundle = await build({
	stdin: {
		contents: [
			'export * as Reducer from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export * as Collapse from "./src/renderer/src/features/chat/canonical/turn-collapse-model";',
			'export * as Working from "./src/renderer/src/features/chat/canonical/working-line-model";',
			'export * as CollapseOpen from "./src/renderer/src/shared/store/turn-collapse-open";',
			'export * as CollapseWatched from "./src/renderer/src/shared/store/turn-collapse-watched";',
			'export { CanonicalTranscript, dbgRowGroupsRebuilds } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { ToolRow } from "./src/renderer/src/features/chat/components/trace/tool-row";',
			'export { TraceFold } from "./src/renderer/src/features/chat/components/trace/trace-fold";',
			'export { TurnSummary } from "./src/renderer/src/features/chat/components/trace/turn-summary";',
			'export { TranscriptEntrySlot } from "./src/renderer/src/features/chat/canonical/transcript-entry-slot";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	external,
});

const bundlePath = new URL(
	`./_transcript-perf-and-order-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let mod;
try {
	mod = await import(bundlePath.href);
} finally {
	await unlink(bundlePath).catch(() => {});
}
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
after(() => {
	dom.window.close();
});

const {
	Reducer: R,
	Collapse: C,
	Working: W,
	CollapseOpen,
	CollapseWatched,
	CanonicalTranscript,
	dbgRowGroupsRebuilds,
	ToolRow,
	TraceFold,
	TurnSummary,
	TranscriptEntrySlot,
} = mod;

const TS = 1_760_000_000_000;

const msg = (id, role = "user", text = id) => ({
	id,
	role,
	content: [{ type: "text", text }],
	tool_calls: [],
});

const historyEntry = (id, seq, ts = 1000 + seq, payload = msg(id)) => ({
	id,
	type: "message",
	ts,
	payload,
	...(seq !== undefined ? { journal_seq: seq } : {}),
});

const userRec = (id, text = "hello", ts = TS) => ({
	kind: "user",
	id,
	ts,
	text,
	images: [],
});

const assistantRec = (id, text = "answer", extra = {}) => ({
	kind: "assistant",
	id,
	ts: TS + 1000,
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
	startedAt: TS + 200,
	endedAt: TS + 400,
	ts: TS + 200,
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

const buildState = (records, extra = {}) => ({
	...R.EMPTY_TRANSCRIPT,
	records,
	index: new Map(records.map((record, idx) => [record.id, idx])),
	...extra,
});

async function mountTranscript(t, initialRecords, initialProps = {}) {
	CollapseOpen.__resetTurnCollapseOpen();
	CollapseWatched.__resetWatchedRuns();
	const container = window.document.createElement("div");
	window.document.body.appendChild(container);
	const containerRef = { current: container };
	const root = createRoot(container);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		container.remove();
	});
	let currentRecords = initialRecords;
	let currentProps = initialProps;
	const renderNow = async (
		nextRecords = currentRecords,
		nextProps = currentProps,
	) => {
		currentRecords = nextRecords;
		currentProps = nextProps;
		const transcript = buildState(nextRecords, nextProps.transcriptExtra);
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client: queryClient },
					h(CanonicalTranscript, {
						transcript,
						frontend: nextProps.frontend ?? {
							session_id: nextProps.sessionId ?? "perf-session",
							streaming: Boolean(nextProps.waiting),
							cwd: "/tmp",
						},
						status: nextProps.status ?? "live",
						waiting: Boolean(nextProps.waiting),
						starting: Boolean(nextProps.starting),
						startingAfterId: nextProps.startingAfterId ?? null,
						startingSession: false,
						gate: null,
						loadingOlder: false,
						onLoadOlder: async () => false,
						containerRef,
						isSmallView: false,
						failure: null,
						awaitingHydration: false,
						onReconnect: () => {},
						...nextProps.extra,
					}),
				),
			);
		});
	};
	await renderNow(initialRecords, initialProps);
	return { container, render: renderNow };
}

/* -------------------------------- C1 tests ------------------------------- */

test("C1: provisional user echo stays in arrival order among unplaced rows (local & peer lanes)", () => {
	for (const peerSource of [false, true]) {
		// Building index: initial rows have no journal_seq yet.
		let state = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [
					historyEntry("u1", undefined, 100, msg("u1", "user", "first")),
					historyEntry("a1", undefined, 101, msg("a1", "assistant", "reply")),
				],
				has_more: false,
				cursor_missing: false,
				journal_generation: "g1",
				journal_order_state: "building",
			},
			{ authoritative: true, peerSource },
		);
		// Flip into journalMode with unplaced rows + a provisional user send.
		state = { ...state, journalMode: true };
		state = R.appendPendingUser(state, "u2", "second", [], 200_000);
		assert.deepEqual(
			state.records.map((r) => r.id),
			["u1", "a1", "u2"],
			`peerSource=${peerSource}: provisional echo must stay after unplaced prior rows`,
		);

		// Ready domain with placed u0, unplaced live turn (a0, t0), then rapid u1 & u2.
		let live = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [historyEntry("u0", 0, 100, msg("u0", "user", "zero"))],
				has_more: false,
				cursor_missing: false,
				journal_generation: "g2",
				journal_order_state: "ready",
			},
			{ authoritative: true, peerSource },
		);
		live = R.applyEvent(
			live,
			{ type: "message_start", message: msg("a0", "assistant", "") },
			101_000,
		);
		live = R.applyEvent(
			live,
			{
				type: "message_update",
				message: msg("a0", "assistant", ""),
				delta: "working...",
			},
			101_100,
		);
		live = R.applyEvent(
			live,
			{
				type: "message_end",
				message: msg("a0", "assistant", "done"),
			},
			101_200,
		);
		// Now u1 and u2 are sent rapidly before journal_order_ready confirms either.
		live = R.appendPendingUser(live, "u1", "follow up 1", [], 102_000);
		live = R.appendPendingUser(live, "u2", "follow up 2", [], 103_000);
		assert.deepEqual(
			live.records.map((r) => r.id),
			["u0", "a0", "u1", "u2"],
			`peerSource=${peerSource}: rapid provisional sends preserve exact arrival order`,
		);
	}
});

/* -------------------------------- C2 tests ------------------------------- */

test("C2: busy/steered provisional echo does not trap old-turn continuations, while idle echo holds new replies behind it", () => {
	for (const peerSource of [false, true]) {
		// Case A: prior turn is actively running (streaming assistant a1 at seq 1).
		let busy = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [historyEntry("u1", 0, 100, msg("u1", "user", "start"))],
				has_more: false,
				cursor_missing: false,
				journal_generation: "g1",
				journal_order_state: "ready",
			},
			{ authoritative: true, peerSource },
		);
		busy = R.applyEvent(
			busy,
			{ type: "message_start", message: msg("a1", "assistant", "") },
			101_000,
		);
		busy = R.applyEvent(
			busy,
			{
				type: "message_update",
				message: msg("a1", "assistant", ""),
				delta: "checking files",
			},
			101_100,
		);
		busy = R.applyEvent(busy, {
			type: "journal_order_ready",
			journal_generation: "g1",
			rows: [{ id: "a1", journal_seq: 1, role: "assistant" }],
		});
		// User queues/steers u2 while a1 is still streaming.
		busy = R.appendPendingUser(busy, "u2", "also check tests", [], 102_000);
		// Prior turn emits a continuation tool row while u2 is still provisional.
		busy = R.applyEvent(
			busy,
			{
				type: "tool_execution_start",
				tool_call_id: "t1",
				tool_name: "read",
				args: { path: "a.ts" },
			},
			102_100,
		);
		assert.deepEqual(
			busy.records.map((r) => r.id),
			["u1", "a1", "tool:t1", "u2"],
			`peerSource=${peerSource}: continuation tool row from active turn stays above queued provisional user echo`,
		);

		// Case B: prior turn is IDLE (settled a1 at seq 1), user sends u2, reply a2 arrives before confirm.
		let idle = R.applyHistoryPage(
			R.EMPTY_TRANSCRIPT,
			{
				entries: [
					historyEntry("u1", 0, 100, msg("u1", "user", "hi")),
					historyEntry("a1", 1, 101, msg("a1", "assistant", "hello")),
				],
				has_more: false,
				cursor_missing: false,
				journal_generation: "g1",
				journal_order_state: "ready",
			},
			{ authoritative: true, peerSource },
		);
		idle = R.appendPendingUser(idle, "u2", "next question", [], 102_000);
		idle = R.applyEvent(
			idle,
			{ type: "message_start", message: msg("a2", "assistant", "") },
			102_100,
		);
		idle = R.applyEvent(
			idle,
			{
				type: "message_update",
				message: msg("a2", "assistant", ""),
				delta: "answer to u2",
			},
			102_200,
		);
		assert.deepEqual(
			idle.records.map((r) => r.id),
			["u1", "a1", "u2", "a2"],
			`peerSource=${peerSource}: reply to idle provisional send must stay below the user echo`,
		);
	}
});

/* -------------------------------- C3 tests ------------------------------- */

test("C3: legacy non-journalMode live starts use monotonic timestamps without skewing tool startedAt", () => {
	// History entry has server timestamp ahead of client clock.
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [
				{
					id: "u-hist",
					type: "message",
					ts: 2_000, // 2_000_000 ms
					payload: msg("u-hist", "user", "earlier"),
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	assert.ok(!state.journalMode);

	const skewedClientNow = 1_500_000;
	state = R.applyEvent(
		state,
		{ type: "message_start", message: msg("u-live", "user", "live user") },
		skewedClientNow,
	);
	state = R.applyEvent(
		state,
		{ type: "message_start", message: msg("a-live", "assistant", "") },
		skewedClientNow + 10,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "c1",
			tool_name: "bash",
			args: { command: "ls" },
		},
		skewedClientNow + 50,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "c2",
			tool_name: "read",
			args: { path: "a.ts" },
			started_at_epoch: 1500.08,
		},
		skewedClientNow + 80,
	);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u-hist", "u-live", "a-live", "tool:c1", "tool:c2"],
	);
	for (const id of ["u-hist", "u-live", "a-live", "tool:c1"]) {
		const rec = state.records.find((r) => r.id === id);
		assert.ok(
			rec.ts >= 2_000_000,
			`${rec.id} ts (${rec.ts}) must not fall behind earlier history`,
		);
	}
	const tool = state.records.find((r) => r.id === "tool:c1");
	assert.equal(
		tool.startedAt,
		skewedClientNow + 50,
		"tool startedAt preserves truthful wall-clock fallback",
	);
	const datedTool = state.records.find((r) => r.id === "tool:c2");
	assert.equal(
		datedTool.startedAt,
		1_500_080,
		"tool with stated started_at_epoch preserves its server epoch",
	);
});

/* -------------------------------- A2 tests ------------------------------- */

test("A2: snapWindowToRunBoundary preserves 720-row allowance for settled top run even while live tail run is active", () => {
	const row = (record, gap = "trace") => ({ record, gap, closesTurn: false });
	// Settled top run: 1 user + 400 tools + 1 closing answer = 402 rows.
	const settledRun = [
		row(userRec("u1", "first", TS), "first"),
		...Array.from({ length: 400 }, (_, i) =>
			row(toolRec(`s-${i}`, { ts: TS + 100 + i }), i === 0 ? "turn" : "trace"),
		),
		row(assistantRec("a1", "settled answer", { ts: TS + 10_000 }), "item"),
	];
	// New live tail run: 1 user + 10 running/recent tools = 11 rows.
	const liveTail = [
		row(userRec("u2", "second", TS + 20_000), "turn"),
		...Array.from({ length: 10 }, (_, i) =>
			row(
				toolRec(`l-${i}`, {
					ts: TS + 20_100 + i,
					phase: i === 9 ? "running" : "done",
				}),
				i === 0 ? "turn" : "trace",
			),
		),
	];
	const allRows = [...settledRun, ...liveTail]; // 413 rows total
	// Window of 60 lands at index 353 (inside settledRun, extra = 353 > 300, <= 720).
	const snappedIdle = C.snapWindowToRunBoundary(allRows, 60, 300, 720, false);
	const snappedLive = C.snapWindowToRunBoundary(allRows, 60, 300, 720, true);
	assert.equal(snappedIdle, allRows.length);
	assert.equal(
		snappedLive,
		allRows.length,
		"sending a new live message must not slice rows off a settled older run at the window top",
	);

	// Control: when the 402-row run ITSELF is the live tail run, cap stays at maxExtra (300).
	const liveBigRun = [
		row(userRec("u-big", "big live", TS), "first"),
		...Array.from({ length: 400 }, (_, i) =>
			row(
				toolRec(`b-${i}`, {
					ts: TS + 100 + i,
					phase: i === 399 ? "running" : "done",
				}),
				i === 0 ? "turn" : "trace",
			),
		),
	];
	assert.equal(
		C.snapWindowToRunBoundary(liveBigRun, 60, 300, 720, true),
		60,
		"in-flight tail run itself remains bounded by maxExtra (300)",
	);
});

/* ---------------------------- A3 / A4 / A5 tests ------------------------- */

test("A3: ownerInFlight bridges the 1-frame admitted->turnAlive handoff gap without altering deriveWorkingLine", async (t) => {
	const echo = userRec("req-1", "run checks", TS);
	const running = toolRec("c1", { phase: "running", ts: TS + 100 });
	const settled = toolRec("c1", { phase: "done", ts: TS + 100 });
	const streaming = assistantRec("a1", "working...", {
		streaming: true,
		stopReason: null,
		ts: TS + 200,
	});
	const finished = assistantRec("a1", "all done", {
		streaming: false,
		stopReason: "stop",
		ts: TS + 300,
	});

	assert.equal(W.ownerInFlight([echo], "req-1"), false);
	assert.equal(W.ownerInFlight([echo, running], "req-1"), true);
	assert.equal(W.ownerInFlight([echo, streaming], "req-1"), true);
	assert.equal(W.ownerInFlight([echo, settled], "req-1"), false);
	assert.equal(W.ownerInFlight([echo, settled, finished], "req-1"), false);
	// Existing deriveWorkingLine unit contract remains unchanged.
	assert.equal(
		W.deriveWorkingLine({
			waiting: false,
			compacting: false,
			starting: true,
			startingAfterId: "req-1",
			gate: false,
			unavailable: false,
			records: [echo, running],
		}),
		null,
	);

	// Mounted transcript: starting=true, waiting=false (frontend.streaming lagging 1 frame)
	// with a running tool must keep paneIsLive=true so the active run does NOT condense.
	const mounted = await mountTranscript(
		t,
		[
			echo,
			toolRec("done-1", { ts: TS + 10 }),
			toolRec("done-2", { ts: TS + 20 }),
			toolRec("done-3", { ts: TS + 30 }),
			running,
		],
		{ waiting: false, starting: true, startingAfterId: "req-1" },
	);
	assert.equal(
		mounted.container.querySelector("[data-turn-summary]"),
		null,
		"active run must not prematurely condense during 1-frame admitted->turnAlive handoff",
	);
	assert.equal(
		CollapseWatched.watchedRunOf("perf-session"),
		"req-1",
		"live handoff latches watchedRun because paneIsLive is true",
	);

	// R1-7 / U5: once the stream is terminally unavailable, `hasStartingInFlight`
	// must NOT keep `paneIsLive = true` stuck (tested on a fresh mount without a
	// prior live watchedRun latch).
	await mountTranscript(
		t,
		[
			echo,
			toolRec("done-1", { ts: TS + 10 }),
			toolRec("done-2", { ts: TS + 20 }),
			toolRec("done-3", { ts: TS + 30 }),
			running,
		],
		{
			sessionId: "a3-unavailable",
			waiting: false,
			starting: true,
			startingAfterId: "req-1",
			status: "unavailable",
			extra: { failure: { kind: "network", message: "disconnected" } },
		},
	);
	assert.equal(
		CollapseWatched.watchedRunOf("a3-unavailable"),
		null,
		"terminal unavailable stream must gate hasStartingInFlight so paneIsLive does not stick true",
	);
});

test("A4: synchronous watchedRun latching avoids 1-frame collapse flash when newest answerless run grows", async (t) => {
	const base = [
		userRec("u1", "start", TS),
		toolRec("t1", { ts: TS + 100 }),
		toolRec("t2", { ts: TS + 200 }),
		toolRec("t3", { ts: TS + 300 }),
	];
	// Initial idle open: arrives collapsed (baseline).
	const mounted = await mountTranscript(t, base, {
		sessionId: "a4-session",
		waiting: false,
	});
	assert.ok(
		mounted.container.querySelector("[data-turn-summary]") !== null,
		"initial idle mount arrives collapsed",
	);
	// Now a new tool row appends to the tail of the newest answerless run while
	// `waiting` is still false: synchronous latching must immediately uncondense
	// on the SAME commit (never staying collapsed for an extra post-effect frame).
	await mounted.render([...base, toolRec("t4", { ts: TS + 400 })], {
		sessionId: "a4-session",
		waiting: false,
	});
	assert.equal(
		mounted.container.querySelector("[data-turn-summary]"),
		null,
		"tail growth on an answerless newest run latches watchedRun synchronously",
	);
	assert.equal(
		CollapseWatched.watchedRunOf("a4-session"),
		"u1",
		"watchedRun persists to the conversation store",
	);
});

test("A5: opening a new run preserves prior tail TurnSummary DOM identity and expanded state", async (t) => {
	// A settled run closing quietly (`no_reply`) with a non-internal tail
	// segment (`t4`, `t5`): while it is the newest run, `appendable === true`
	// gives that tail bar `qg:tool:t4`; when `u2` opens a new run below,
	// `appendable` flips `true -> false` (`qg:tool:t4` -> `seg:tool:t5`).
	const tailRun = [
		userRec("u1", "first task", TS),
		assistantRec("a1", "primary answer", { ts: TS + 100 }),
		toolRec("t4", { ts: TS + 200 }),
		toolRec("t5", { toolName: "no_reply", args: {}, ts: TS + 300 }),
	];
	// Case 1: reader expands the non-internal tail bar, then sends a new message.
	const mountedOpen = await mountTranscript(t, tailRun, {
		sessionId: "a5-open",
		waiting: false,
	});
	const barBeforeOpen = mountedOpen.container.querySelector(
		"[data-turn-summary]",
	);
	assert.ok(barBeforeOpen !== null, "tail bar renders");
	const trigger = barBeforeOpen.querySelector("button[aria-expanded]");
	assert.ok(trigger !== null);
	await act(async () => {
		trigger.click();
	});
	assert.equal(trigger.getAttribute("aria-expanded"), "true");

	await mountedOpen.render(
		[...tailRun, userRec("u2", "second task", TS + 5000)],
		{ sessionId: "a5-open", waiting: true },
	);
	const barAfterOpen = mountedOpen.container.querySelector(
		"[data-turn-summary]",
	);
	assert.equal(
		barAfterOpen,
		barBeforeOpen,
		"expanded tail TurnSummary DOM node must not remount when a new run opens",
	);
	assert.equal(
		barAfterOpen
			.querySelector("button[aria-expanded]")
			?.getAttribute("aria-expanded"),
		"true",
		"expanded non-internal tail bar must stay expanded when a new run opens",
	);

	// U1: focusing/selecting a child inside the expanded non-internal `qg:` tail
	// bar and then blurring/clearing must NOT vanish the bar into loose rows or
	// evict its `qg:` key and snap it shut on blur.
	const childRow = barAfterOpen.querySelector('[data-record-id="tool:t4"]');
	assert.ok(childRow !== null, "expanded tail bar mounts its child row");
	const childButton = childRow.querySelector("button");
	assert.ok(
		childButton !== null,
		"expanded tail bar child row mounts a focusable button",
	);
	await act(async () => {
		childButton.focus();
		childButton.dispatchEvent(
			new window.FocusEvent("focusin", { bubbles: true }),
		);
	});
	assert.equal(
		mountedOpen.container.querySelector("[data-turn-summary]"),
		barBeforeOpen,
		"focusing a child inside expanded non-internal qg: bar keeps bar mounted",
	);
	assert.equal(
		barBeforeOpen
			.querySelector("button[aria-expanded]")
			?.getAttribute("aria-expanded"),
		"true",
		"focusing a child inside expanded non-internal qg: bar keeps aria-expanded='true'",
	);
	await act(async () => {
		childButton.blur();
		childButton.dispatchEvent(
			new window.FocusEvent("focusout", {
				bubbles: true,
				relatedTarget: null,
			}),
		);
	});
	assert.equal(
		mountedOpen.container.querySelector("[data-turn-summary]"),
		barBeforeOpen,
		"blurring child inside expanded non-internal qg: bar keeps bar mounted",
	);
	assert.equal(
		barBeforeOpen
			.querySelector("button[aria-expanded]")
			?.getAttribute("aria-expanded"),
		"true",
		"blurring child inside expanded non-internal qg: bar keeps it open",
	);
	// Also exercise `focusHold` via `selectedRecordId` (text selection inside
	// `[data-record-id="tool:t4"]`), which directly flips `turn-collapse-model`'s
	// pre-transfer focus hold on the `seg:` key.
	const origGetSelection = window.getSelection.bind(window);
	let activeSelectionText = "file-t4.ts";
	let activeSelectionNode = childRow;
	window.getSelection = () => ({
		rangeCount: activeSelectionText ? 1 : 0,
		anchorNode: activeSelectionText ? activeSelectionNode : null,
		focusNode: activeSelectionText ? activeSelectionNode : null,
		toString: () => activeSelectionText,
		getRangeAt: () => ({
			intersectsNode: (node) =>
				Boolean(activeSelectionText && node.contains(activeSelectionNode)),
		}),
	});
	t.after(() => {
		window.getSelection = origGetSelection;
	});
	await act(async () => {
		window.document.dispatchEvent(new window.Event("selectionchange"));
	});
	assert.equal(
		mountedOpen.container.querySelector("[data-turn-summary]"),
		barBeforeOpen,
		"focusHold/selection inside expanded non-internal qg: bar must keep bar mounted",
	);
	assert.equal(
		barBeforeOpen
			.querySelector("button[aria-expanded]")
			?.getAttribute("aria-expanded"),
		"true",
		"focusHold/selection inside expanded non-internal qg: bar must keep bar open",
	);
	activeSelectionText = "";
	activeSelectionNode = null;
	await act(async () => {
		window.document.dispatchEvent(new window.Event("selectionchange"));
	});
	window.getSelection = origGetSelection;
	assert.equal(
		mountedOpen.container.querySelector("[data-turn-summary]"),
		barBeforeOpen,
		"clearing focusHold/selection inside expanded non-internal qg: bar must keep bar mounted",
	);
	assert.equal(
		barBeforeOpen
			.querySelector("button[aria-expanded]")
			?.getAttribute("aria-expanded"),
		"true",
		"clearing focusHold/selection must NOT snap expanded non-internal qg: bar shut",
	);

	// Case 2: collapsed tail bar also keeps the exact same DOM node (no remount).
	const mountedClosed = await mountTranscript(t, tailRun, {
		sessionId: "a5-closed",
		waiting: false,
	});
	const barBeforeClosed = mountedClosed.container.querySelector(
		"[data-turn-summary]",
	);
	assert.ok(barBeforeClosed !== null);
	await mountedClosed.render(
		[...tailRun, userRec("u2", "second task", TS + 5000)],
		{ sessionId: "a5-closed", waiting: true },
	);
	const barAfterClosed = mountedClosed.container.querySelector(
		"[data-turn-summary]",
	);
	assert.equal(
		barAfterClosed,
		barBeforeClosed,
		"collapsed tail TurnSummary DOM node must not remount when a new run opens",
	);
});

/* ------------------------------ B1-B7 tests ------------------------------ */

test("B3: journalMode upsert fast path skips full re-sort & index rebuild on streaming message_update", () => {
	const entries = [];
	for (let i = 0; i < 60; i++) {
		entries.push(
			historyEntry(
				`u-${i}`,
				i * 2,
				1000 + i * 2,
				msg(`u-${i}`, "user", `q ${i}`),
			),
		);
		entries.push(
			historyEntry(
				`a-${i}`,
				i * 2 + 1,
				1001 + i * 2,
				msg(`a-${i}`, "assistant", `a ${i}`),
			),
		);
	}
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries,
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-perf",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	state = R.applyEvent(
		state,
		{ type: "message_start", message: msg("a-stream", "assistant", "") },
		2_000_000,
	);
	// First delta already has `sourceAdmissionAnchor` stamped by `message_start`.
	const stableIndex = state.index;
	let indexRebuilds = 0;
	for (let k = 0; k < 50; k++) {
		state = R.applyEvent(
			state,
			{
				type: "message_update",
				message: msg("a-stream", "assistant", ""),
				delta: `token-${k} `,
			},
			2_000_010 + k,
		);
		if (state.index !== stableIndex) indexRebuilds += 1;
	}
	assert.equal(
		indexRebuilds,
		0,
		"streaming message_update deltas must hit the O(1) upsert fast path without rebuilding index or re-sorting",
	);
	assert.equal(
		state.records.at(-1).text,
		Array.from({ length: 50 }, (_, k) => `token-${k} `).join(""),
	);
});

test("B1/B2/B4/B5/B6: streaming deltas do zero render-time DOM scans/reflows, zero collapsePlan re-runs, and memoized trace components", async (t) => {
	// Verify TraceFold, TurnSummary, ToolRow, and TranscriptEntrySlot are all React.memo wrapped.
	const MEMO_TYPE = Symbol.for("react.memo");
	assert.equal(ToolRow.$$typeof, MEMO_TYPE, "ToolRow is memoized");
	assert.equal(TraceFold.$$typeof, MEMO_TYPE, "TraceFold is memoized");
	assert.equal(TurnSummary.$$typeof, MEMO_TYPE, "TurnSummary is memoized");
	assert.equal(
		TranscriptEntrySlot.$$typeof,
		MEMO_TYPE,
		"TranscriptEntrySlot is memoized",
	);

	// Build a realistic 15-turn transcript with tool runs + a streaming tail answer.
	const records = [];
	for (let turn = 0; turn < 15; turn++) {
		const baseTs = TS + turn * 10_000;
		records.push(userRec(`u-${turn}`, `Question ${turn}`, baseTs));
		for (let j = 0; j < 4; j++) {
			records.push(toolRec(`t-${turn}-${j}`, { ts: baseTs + 100 + j * 50 }));
		}
		records.push(
			assistantRec(`a-${turn}`, `Settled answer ${turn}`, {
				ts: baseTs + 5000,
			}),
		);
	}
	const streamBase = TS + 200_000;
	records.push(userRec("u-live", "Stream me a response", streamBase));
	records.push(
		assistantRec("a-live", "Initial ", {
			streaming: true,
			stopReason: null,
			ts: streamBase + 100,
		}),
	);

	const mounted = await mountTranscript(t, records, {
		sessionId: "b-perf-session",
		waiting: true,
	});

	// Spy on querySelectorAll("[data-lo-entry-key]") and getBoundingClientRect
	// across 30 streamed prose tokens.
	let entryKeyQueries = 0;
	let rectReads = 0;
	const origQsa = mounted.container.querySelectorAll.bind(mounted.container);
	mounted.container.querySelectorAll = (selector) => {
		if (String(selector).includes("data-lo-entry-key")) entryKeyQueries += 1;
		return origQsa(selector);
	};
	const origRect = window.HTMLElement.prototype.getBoundingClientRect;
	window.HTMLElement.prototype.getBoundingClientRect = function (...args) {
		rectReads += 1;
		return origRect.apply(this, args);
	};
	t.after(() => {
		window.HTMLElement.prototype.getBoundingClientRect = origRect;
	});

	const planBefore = C.dbgCollapsePlanCalls.count;
	const rowGroupsBefore = dbgRowGroupsRebuilds.count;
	const settledBarsBefore = Array.from(
		mounted.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.ok(settledBarsBefore.length >= 15, "settled turn bars mounted");

	let accumulated = "Initial ";
	for (let token = 0; token < 30; token++) {
		accumulated += `word${token} `;
		const nextRecords = records.slice();
		// Advance `frame` on every delta just like live `transcript-reducer.ts`
		// so `isPureAssistantProseDelta` is exercised under real streaming frames.
		nextRecords[nextRecords.length - 1] = {
			...nextRecords[nextRecords.length - 1],
			text: accumulated,
			frame: { epoch: 1, seq: token + 1 },
		};
		await mounted.render(nextRecords, {
			sessionId: "b-perf-session",
			waiting: true,
		});
	}

	const planDelta = C.dbgCollapsePlanCalls.count - planBefore;
	const rowGroupsDelta = dbgRowGroupsRebuilds.count - rowGroupsBefore;
	assert.equal(
		planDelta,
		0,
		"prose-only streaming tokens must trigger 0 collapsePlan recomputations",
	);
	assert.equal(
		rowGroupsDelta,
		0,
		"prose-only streaming tokens with advancing frame must trigger 0 rowGroups/foldRuns rebuilds",
	);
	assert.equal(
		entryKeyQueries,
		0,
		"streaming commits must perform 0 querySelectorAll('[data-lo-entry-key]') scans",
	);
	assert.equal(
		rectReads,
		0,
		"streaming commits must perform 0 getBoundingClientRect() layout reflow reads",
	);

	const settledBarsAfter = Array.from(
		mounted.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(settledBarsAfter.length, settledBarsBefore.length);
	for (let i = 0; i < settledBarsBefore.length; i++) {
		assert.equal(
			settledBarsAfter[i],
			settledBarsBefore[i],
			`settled bar ${i} must never remount during streaming`,
		);
	}
});

/* ------------------------- Round 1 regression tests ---------------------- */

test("R1-4: upsert fast path bypasses when rememberJournalCalls updates call slots or when sourceAdmissionAnchor was removed", () => {
	// Part 1: rememberJournalCalls updates journalCallOwners/journalCallSlots on
	// an in-place message_update and on a replayed message_end.
	let state = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [historyEntry("u0", 0, 1000, msg("u0", "user", "go"))],
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-r14",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	state = R.applyEvent(
		state,
		{ type: "message_start", message: msg("a1", "assistant", "") },
		1_001_000,
	);
	state = R.applyEvent(
		state,
		{
			type: "message_update",
			message: msg("a1", "assistant", ""),
			delta: "running ",
		},
		1_001_010,
	);
	// Two sibling tool calls arrive in reverse slot order (c2 before c1).
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "c2",
			tool_name: "read",
			args: { path: "b.ts" },
		},
		1_001_020,
	);
	state = R.applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "c1",
			tool_name: "read",
			args: { path: "a.ts" },
		},
		1_001_030,
	);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u0", "a1", "tool:c2", "tool:c1"],
	);
	// An in-place message_update carries tool_calls declaring slot 0=c1, 1=c2.
	state = R.applyEvent(
		state,
		{
			type: "message_update",
			message: {
				...msg("a1", "assistant", ""),
				tool_calls: [{ id: "c1" }, { id: "c2" }],
			},
			delta: "tools",
		},
		1_001_040,
	);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u0", "a1", "tool:c1", "tool:c2"],
		"in-place message_update with new tool_calls must reorder sibling calls",
	);

	// Also verify a replayed message_end (already settled streaming=false) with
	// updated tool_calls bypasses the fast path and reorders sibling calls.
	let replayed = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [historyEntry("u0", 0, 1000, msg("u0", "user", "go"))],
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-r14-replay",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	replayed = R.applyEvent(
		replayed,
		{ type: "message_end", message: msg("a2", "assistant", "calling") },
		1_002_000,
	);
	replayed = R.applyEvent(
		replayed,
		{
			type: "tool_execution_start",
			tool_call_id: "d2",
			tool_name: "read",
			args: { path: "d2.ts" },
		},
		1_002_010,
	);
	replayed = R.applyEvent(
		replayed,
		{
			type: "tool_execution_start",
			tool_call_id: "d1",
			tool_name: "read",
			args: { path: "d1.ts" },
		},
		1_002_020,
	);
	assert.deepEqual(
		replayed.records.map((r) => r.id),
		["u0", "a2", "tool:d2", "tool:d1"],
	);
	replayed = R.applyEvent(
		replayed,
		{
			type: "message_end",
			message: {
				...msg("a2", "assistant", "calling"),
				tool_calls: [{ id: "d1" }, { id: "d2" }],
			},
		},
		1_002_030,
	);
	assert.deepEqual(
		replayed.records.map((r) => r.id),
		["u0", "a2", "tool:d1", "tool:d2"],
		"replayed message_end updating tool_calls must reorder sibling calls",
	);

	// Part 2: when a row's sourceAdmissionAnchor was removed (e.g. retired
	// compose placeholder via removeMatching), the next in-place update must
	// bypass the fast path and self-heal its sourceAdmissionAnchor.
	let anchored = R.applyHistoryPage(
		R.EMPTY_TRANSCRIPT,
		{
			entries: [historyEntry("u0", 0, 1000, msg("u0", "user", "start"))],
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-r14-anchor",
			journal_order_state: "ready",
		},
		{ authoritative: true },
	);
	anchored = R.applyEvent(
		anchored,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "read",
			argument_bytes: 12,
		},
		1_003_000,
	);
	anchored = R.applyEvent(
		anchored,
		{ type: "message_start", message: msg("a-after", "assistant", "") },
		1_003_010,
	);
	assert.equal(
		anchored.records.find((r) => r.id === "a-after")?.sourceAdmissionAnchor,
		"tool:compose:0",
		"a-after initially anchors behind the compose placeholder",
	);
	// Create the real tool row first, then retire the placeholder via
	// `tool_call_compose` with `supersedes_tool_call_id: "compose:0"` (which
	// runs `supersedesRetire` -> `removeMatching` on `tool:compose:0`).
	anchored = R.applyEvent(
		anchored,
		{
			type: "tool_execution_start",
			tool_call_id: "real-0",
			tool_name: "read",
			args: { path: "x.ts" },
		},
		1_003_020,
	);
	anchored = R.applyEvent(
		anchored,
		{
			type: "tool_call_compose",
			tool_call_id: "real-0",
			tool_name: "read",
			argument_bytes: 12,
			supersedes_tool_call_id: "compose:0",
		},
		1_003_030,
	);
	assert.equal(
		anchored.index.has("tool:compose:0"),
		false,
		"retired placeholder is removed from index",
	);
	assert.equal(
		anchored.records.find((r) => r.id === "a-after")?.sourceAdmissionAnchor,
		"tool:compose:0",
		"before update, a-after still carries the removed anchor",
	);
	anchored = R.applyEvent(
		anchored,
		{
			type: "message_update",
			message: msg("a-after", "assistant", ""),
			delta: "healed",
		},
		1_003_040,
	);
	const healedAnchor = anchored.records.find(
		(r) => r.id === "a-after",
	)?.sourceAdmissionAnchor;
	assert.ok(
		healedAnchor !== undefined &&
			healedAnchor !== "tool:compose:0" &&
			anchored.index.has(healedAnchor),
		`in-place update must self-heal a removed sourceAdmissionAnchor (got ${String(healedAnchor)})`,
	);
});

test("R1-5 / U2: clearing selection releases deferredFolds immediately and arriving clears on unchanged rows", async (t) => {
	// Part 1: deferredFolds releases immediately when selectionchange clears
	// selection without changing `rows`/`chatEntries`.
	const initial = [
		userRec("u1", "inspect", TS),
		toolRec("t1", { ts: TS + 100 }),
		toolRec("t2", { ts: TS + 200 }),
	];
	const mounted = await mountTranscript(t, initial, {
		sessionId: "r15-deferred-session",
		waiting: true,
	});
	const firstSlot = mounted.container.querySelector(
		'[data-lo-entry-key="tool:t1"]',
	);
	assert.ok(firstSlot !== null, "initial 2-tool inline slot mounts");

	const origGetSelection = window.getSelection.bind(window);
	let selectedText = "file-t1.ts";
	window.getSelection = () => ({
		rangeCount: selectedText ? 1 : 0,
		anchorNode: selectedText ? firstSlot : null,
		focusNode: selectedText ? firstSlot : null,
		toString: () => selectedText,
		getRangeAt: () => ({
			intersectsNode: (node) =>
				Boolean(
					selectedText && (node === firstSlot || node.contains(firstSlot)),
				),
		}),
	});
	t.after(() => {
		window.getSelection = origGetSelection;
	});
	await act(async () => {
		window.document.dispatchEvent(new window.Event("selectionchange"));
	});
	// Append a 3rd tool so `foldRuns` produces a foldable run group; active
	// selection inside the inline slot must defer TraceFold formation.
	const threeTools = [...initial, toolRec("t3", { ts: TS + 300 })];
	await mounted.render(threeTools, {
		sessionId: "r15-deferred-session",
		waiting: true,
	});
	assert.equal(
		mounted.container.querySelector("[data-fold-ids]"),
		null,
		"selection inside inline slot defers TraceFold formation",
	);

	// Clear the selection WITHOUT changing `records`/`rows`/`chatEntries`:
	// TraceFold must form immediately on `selectionchange`.
	selectedText = "";
	await act(async () => {
		window.document.dispatchEvent(new window.Event("selectionchange"));
	});
	window.getSelection = origGetSelection;
	assert.notEqual(
		mounted.container.querySelector("[data-fold-ids]"),
		null,
		"clearing selection immediately releases selection-deferred inline run into TraceFold",
	);

	// Part 2: `arriving` becomes empty on the next render with unchanged `rows`.
	// Mount a live transcript, wait for initial commit (seeds ledger), then
	// append a collapsed 3-tool TraceFold (live arrival), then expand that fold
	// with UNCHANGED `rows`: its newly mounted child rows must NOT receive
	// stale `.lo-transcript-arrival`.
	const arrivalBase = [userRec("u-arr", "go", TS)];
	const arrivalMounted = await mountTranscript(t, arrivalBase, {
		sessionId: "r15-arriving-session",
		waiting: true,
	});
	const withFold = [
		...arrivalBase,
		toolRec("af1", { ts: TS + 100 }),
		toolRec("af2", { ts: TS + 200 }),
		toolRec("af3", { ts: TS + 300 }),
	];
	await arrivalMounted.render(withFold, {
		sessionId: "r15-arriving-session",
		waiting: true,
	});
	const foldTrigger = arrivalMounted.container.querySelector(
		"[data-fold-ids] button[aria-expanded]",
	);
	assert.ok(
		foldTrigger !== null,
		"live 3-tool run arrives as collapsed TraceFold",
	);
	// Click trigger to expand while `rows` is unchanged: `arriving` must now be
	// empty (ledger.ids already recorded the rows in the prior layout effect).
	await act(async () => {
		foldTrigger.click();
	});
	const childToolRow = arrivalMounted.container.querySelector(
		'[data-record-id="tool:af1"]',
	);
	assert.ok(childToolRow !== null, "expanding TraceFold mounts child rows");
	assert.equal(
		childToolRow.classList.contains("lo-transcript-arrival"),
		false,
		"re-render with unchanged rows must not serve stale arriving IDs",
	);
});

test("R1-3 / U3: structural swap with !domWindow.enabled reads live grown slot height via slotElementsRef (0 DOM scans)", async (t) => {
	// Initial mount: 2 inline tools (`t1`, `t2`) in a live turn.
	const initial = [
		userRec("u1", "work", TS),
		toolRec("g1", { ts: TS + 100 }),
		toolRec("g2", { ts: TS + 200 }),
	];
	const origRect = window.HTMLElement.prototype.getBoundingClientRect;
	let slotHeight = 24;
	const rectReadsByKey = new Map();
	window.HTMLElement.prototype.getBoundingClientRect = function () {
		const key = this.dataset?.loEntryKey;
		if (key) {
			rectReadsByKey.set(key, (rectReadsByKey.get(key) ?? 0) + 1);
			return {
				top: 100,
				bottom: 100 + slotHeight,
				left: 0,
				right: 600,
				width: 600,
				height: slotHeight,
				x: 0,
				y: 100,
			};
		}
		if (this.hasAttribute?.("data-lo-transcript-scroll")) {
			return {
				top: 0,
				bottom: 800,
				left: 0,
				right: 600,
				width: 600,
				height: 800,
				x: 0,
				y: 0,
			};
		}
		return {
			top: 100,
			bottom: 100 + slotHeight,
			left: 0,
			right: 600,
			width: 600,
			height: slotHeight,
			x: 0,
			y: 100,
		};
	};
	t.after(() => {
		window.HTMLElement.prototype.getBoundingClientRect = origRect;
	});

	const mounted = await mountTranscript(t, initial, {
		sessionId: "r13-grown-slot",
		waiting: true,
	});
	// Simulate the inline slot growing from 24px (cached at initial mount in
	// `slotExtents`) to 180px before collapsing into a TraceFold.
	slotHeight = 180;
	rectReadsByKey.clear();
	let entryKeyQueries = 0;
	const origQsa = mounted.container.querySelectorAll.bind(mounted.container);
	mounted.container.querySelectorAll = (selector) => {
		if (String(selector).includes("data-lo-entry-key")) entryKeyQueries += 1;
		return origQsa(selector);
	};

	// Trigger structural representation swap (`inline` -> `fold`) by appending a 3rd tool.
	await mounted.render([...initial, toolRec("g3", { ts: TS + 300 })], {
		sessionId: "r13-grown-slot",
		waiting: true,
	});

	assert.equal(
		entryKeyQueries,
		0,
		"structural swap must read outgoing slot via slotElementsRef with 0 querySelectorAll scans",
	);
	assert.ok(
		(rectReadsByKey.get("tool:g1") ?? 0) > 0,
		"structural swap with !domWindow.enabled must read live outgoing slot height via getBoundingClientRect",
	);
	const foldSlotShell = mounted.container.querySelector(
		'[data-lo-entry-key="tool:g1"] [data-lo-transition-phase]',
	);
	assert.ok(
		foldSlotShell !== null,
		"TraceFold slot mounted with transition shell",
	);
});
