import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build, stop } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";

/*
 * THE SEEDED-SWITCH FIRST-COMMIT ROW BUDGET (perf/switch-row-budget).
 *
 * WHY. A prewarmed replay mounts the transcript with its snapshot already in
 * hand (`useDeferredTranscriptMount` mounts the real pane inside the click
 * commit), and the pane used to commit its whole snap-expanded window - up to
 * `PAINT_CACHE_MAX_ROWS` (200) rows - in that one commit. The open trace put
 * click->routed at 74 ms median (45% of click->painted). The click commit now
 * mounts only the newest `SWITCH_FIRST_PAINT_ROWS` rows and appends the rest
 * after the first paint.
 *
 * WHAT IS REAL: the shipped `CanonicalTranscript` mounted through React in
 * jsdom with the shims `deferred-pane-mount.test.mjs` uses, and the shipped
 * `openTrace` singleton the click handler starts. WHAT IS AUTHORED: the
 * fixture transcript (one user row and 199 settled assistant rows - a single
 * turn, the shape the completed-run snap expands to the whole cached window)
 * and, in the restore case, the scroller/row geometry the restore arithmetic
 * reads (jsdom lays nothing out).
 *
 * Cases:
 *   (a) the click commit mounts only the newest budgeted rows, the rest land
 *       after the frame's paint, and the final row set is the untraced one;
 *   (b) an untraced mount is unchanged (all rows in the first commit);
 *   (c) a saved reading place keeps its anchor row in the first commit and
 *       its restore write, and the append adds rows above without re-pinning;
 *   (d) a live row arriving before the append does not reorder or duplicate;
 *   (e) the first-commit plan is not announced as a settle.
 */

const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
const rafQueue = [];
let nextRafId = 1;
const shims = {
	CSS: globalThis.CSS?.escape ? globalThis.CSS : { escape: (v) => String(v) },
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
	requestAnimationFrame: (callback) => {
		const id = nextRafId++;
		rafQueue.push({ id, callback });
		return id;
	},
	cancelAnimationFrame: (id) => {
		const idx = rafQueue.findIndex((entry) => entry.id === id);
		if (idx >= 0) rafQueue.splice(idx, 1);
	},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		targets = new Set();
		constructor(callback) {
			this.callback = callback;
		}
		observe(target) {
			this.targets.add(target);
		}
		unobserve(target) {
			this.targets.delete(target);
		}
		disconnect() {
			this.targets.clear();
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
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia ??= shims.matchMedia;
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrapDOM.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false, gcTime: 0 } },
});

/*
 * Stub the translated catalogues as `deferred-pane-mount.test.mjs` does: no
 * assertion reads rendered copy and bundling 28 MB of JSON slows the test.
 */
const CATALOGUE_JSON_RE = /catalogues\/.*\.json$/;
const ANY_RE = /.*/;
const catalogueStub = {
	name: "catalogue-stub",
	setup(builder) {
		builder.onResolve({ filter: CATALOGUE_JSON_RE }, () => ({
			path: "catalogue",
			namespace: "catalogue-stub",
		}));
		builder.onLoad({ filter: ANY_RE, namespace: "catalogue-stub" }, () => ({
			contents: "export default {};",
			loader: "js",
		}));
	},
};

const bundle = await build({
	stdin: {
		contents:
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";\n' +
			'export { SWITCH_FIRST_PAINT_ROWS, SWITCH_FIRST_PAINT_RELEASE_FALLBACK_MS } from "./src/renderer/src/features/chat/canonical/canonical-transcript";\n' +
			'export { openTrace } from "./src/renderer/src/features/chat/open-trace";\n' +
			'export { writePaint, __resetPaintCache } from "./src/renderer/src/shared/store/paint-cache";',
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
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	plugins: [catalogueStub],
});
const bundlePath = new URL(
	`./_switch-row-budget-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
await stop();
const {
	CanonicalTranscript,
	SWITCH_FIRST_PAINT_ROWS,
	SWITCH_FIRST_PAINT_RELEASE_FALLBACK_MS,
	openTrace,
	writePaint,
	__resetPaintCache,
} = await import(bundlePath.href);
await unlink(bundlePath);

const SID = "switchrowbudget01";
const TS = 1_760_000_000_000;

const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	viewEpoch: 0,
	oldestId: records[0]?.id ?? null,
	oldestTs: records[0]?.ts ?? 0,
	hasMore: false,
	argsByCall: new Map(),
});

const userRecord = (id, over = {}) => ({
	kind: "user",
	id,
	ts: TS,
	text: "Which invoices were late last month, and by how many days?",
	images: [],
	...over,
});
const answerRecord = (id, over = {}) => ({
	kind: "assistant",
	id,
	ts: TS,
	text: "Four invoices were late: 1042, 1088, 1103 and 1177.",
	streaming: false,
	stopReason: null,
	error: false,
	...over,
});
const toolRecord = (id, over = {}) => ({
	kind: "tool",
	id,
	ts: TS,
	toolCallId: id,
	toolName: "bash",
	intent: null,
	args: { command: "pnpm test:desktop" },
	phase: "done",
	argumentBytes: 20,
	output: "tests 40\npass 40\n",
	isError: false,
	durationS: 0.4,
	startedAt: null,
	endedAt: null,
	images: [],
	added: 0,
	removed: 0,
	diff: null,
	stopped: false,
	neverSent: false,
	notRunReason: null,
	...over,
});

/**
 * One settled turn: a single user row and 199 assistant rows. The completed-run
 * snap expands the 60-row window to the whole 200-row list (the worst case the
 * budget bounds).
 */
const oneTurnRows = (count = 200) => [
	userRecord("user:0"),
	...Array.from({ length: count - 1 }, (_, i) =>
		answerRecord(`answer:${i + 1}`, { ts: TS + i + 1 }),
	),
];

/** `turns` settled turns of user + tool + answer (a collapsing transcript). */
const settledTurns = (turns = 20) =>
	Array.from({ length: turns }, (_, i) => [
		userRecord(`user:${i}`, { ts: TS + i * 10 }),
		toolRecord(`tool:${i}`, { ts: TS + i * 10 + 1, durationS: 1 }),
		answerRecord(`answer:${i}`, { ts: TS + i * 10 + 2 }),
	]).flat();

/**
 * `turns` settled turns of 4 rows each: user, two tools, answer. The budgeted
 * 30-row cut of a 48-row window lands inside turn 4 (a mid-run cut), the shape
 * that used to arm the completion walk from the budgeted slice.
 */
const twoToolTurns = (turns = 12) =>
	Array.from({ length: turns }, (_, i) => [
		userRecord(`user:${i}`, { ts: TS + i * 10 }),
		toolRecord(`tool:${i}a`, { ts: TS + i * 10 + 1, durationS: 1 }),
		toolRecord(`tool:${i}b`, { ts: TS + i * 10 + 2, durationS: 1 }),
		answerRecord(`answer:${i}`, { ts: TS + i * 10 + 3 }),
	]).flat();

const snapshotFrontend = {
	session_id: SID,
	epoch: "owner-epoch",
	sequence: 4,
	state_version: 1,
	live_cursor: "",
	conversation_title: "Switch row budget",
	conversation_title_user_set: false,
	conversation_title_forked: false,
	goal: "",
	active_agent: "",
	active_team: "",
	selected_model: null,
	effective_model: null,
	streaming: false,
	generation: 1,
	pending_gate: null,
	history_cursor: "",
	live_events: [],
	live_tool_started_at: {},
	queued_steering: [],
	jobs: [],
	todos: [],
	wakes: [],
	mcp_servers: [],
	model_catalogue: [],
	context_tokens: null,
	context_is_estimate: null,
	context_window: null,
	context_breakdown: null,
	cumulative_parent_cost: null,
	subagent_cost: null,
	cost_knowledge: "unknown",
	last_usage: null,
	attention: null,
};

/**
 * Mounts the shipped transcript in a fresh root with the props the chat page
 * passes it, and returns handles for asserting on the committed DOM.
 */
function mount(t, initial = {}) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const containerRef = { current: null };
	const render = (props = {}) =>
		act(() =>
			root.render(
				h(
					QueryClientProvider,
					{ client: queryClient },
					h(CanonicalTranscript, {
						frontend: null,
						transcript: transcriptOf(oneTurnRows()),
						conversationId: SID,
						pagingSessionId: SID,
						gate: null,
						waiting: false,
						loadingOlder: false,
						onLoadOlder: async () => false,
						containerRef,
						isSmallView: false,
						status: "live",
						failure: null,
						awaitingHydration: false,
						hydrationProven: true,
						onReconnect: () => {},
						restoredScroll: null,
						...initial,
						...props,
					}),
				),
			),
		);
	t.after(() => {
		rafQueue.length = 0;
		act(() => root.unmount());
		container.remove();
		openTrace.fail(SID, "left");
	});
	return {
		container,
		render,
		placeholder: () =>
			container.querySelector("[data-lo-transcript-placeholder]"),
		content: () => container.querySelector("[data-lo-transcript-content]"),
		rowIds: () =>
			[...container.querySelectorAll("[data-record-id]")].map(
				(element) => element.dataset.recordId,
			),
	};
}

/** Runs the queued animation-frame callbacks (start of that frame, pre-paint). */
function flushFrame() {
	for (let round = 0; round < 4 && rafQueue.length > 0; round += 1) {
		const batch = rafQueue.splice(0);
		act(() => {
			for (const entry of batch) entry.callback(16);
		});
	}
}

/**
 * Runs the queued animation frames (the deferred mount geometry and the
 * budget's frame), then the posted task that follows that frame's paint
 * (`afterNextPaint`'s message), inside `act`.
 */
async function flushFirstPaint() {
	flushFrame();
	// The posted message is a macrotask; a few turns let it run and its
	// release commit flush.
	await act(async () => {
		for (let i = 0; i < 3; i += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
	flushFrame();
}

test("(a) a seeded traced switch commits only the newest budgeted rows, then appends the rest after the first paint", async (t) => {
	const rows = oneTurnRows();
	const expected = rows.map((record) => record.id);
	openTrace.begin(SID, "sidebar");
	const pane = mount(t);
	pane.render({ frontend: snapshotFrontend });
	const firstIds = pane.rowIds();
	assert.ok(
		pane.content(),
		"the snapshot-in-hand pane mounts in the click commit",
	);
	assert.equal(pane.placeholder(), null, "no placeholder on the seeded path");
	assert.equal(
		firstIds.length,
		SWITCH_FIRST_PAINT_ROWS,
		"the click commit mounts only the first-paint row budget",
	);
	assert.equal(SWITCH_FIRST_PAINT_ROWS <= 40, true);
	assert.deepEqual(
		firstIds,
		expected.slice(-SWITCH_FIRST_PAINT_ROWS),
		"the budgeted rows are the NEWEST rows, in order",
	);
	// The frame's own rAF callbacks (deferred geometry) are not the append: the
	// budget is spent only in the task posted after that frame's paint.
	flushFrame();
	assert.equal(
		pane.rowIds().length,
		SWITCH_FIRST_PAINT_ROWS,
		"the append waits for the first frame's paint, not its rAF",
	);
	await flushFirstPaint();
	assert.deepEqual(
		pane.rowIds(),
		expected,
		"the remaining cached rows append after first paint, same set and order",
	);
});

test("(g) a mid-run cut in the budgeted commit does not dispatch a completion-walk page", async (t) => {
	const rows = twoToolTurns(12);
	const transcript = { ...transcriptOf(rows), hasMore: true };
	const onLoadOlder = t.mock.fn(() => Promise.resolve(false));
	openTrace.begin(SID, "sidebar");
	const pane = mount(t, { transcript, onLoadOlder });
	pane.render({ frontend: snapshotFrontend });
	assert.equal(
		pane.rowIds().length > 0 && pane.rowIds().length < rows.length,
		true,
		"the click commit is the budgeted slice of the 48-row store",
	);
	assert.equal(
		onLoadOlder.mock.callCount(),
		0,
		"the budgeted slice must not arm the completion walk or call onLoadOlder",
	);
	await flushFirstPaint();
	assert.equal(
		onLoadOlder.mock.callCount(),
		0,
		"the released full window has no head-cut run to walk",
	);
	// The settled rows are the untraced mount's rows.
	const settledIds = pane.rowIds();
	openTrace.fail(SID, "left");
	const plain = mount(t, { transcript, onLoadOlder });
	plain.render({ frontend: snapshotFrontend });
	assert.deepEqual(
		plain.rowIds(),
		settledIds,
		"the released window shows the same rows an unbudgeted mount does",
	);
	assert.equal(
		onLoadOlder.mock.callCount(),
		0,
		"the unbudgeted mount dispatches no walk page either",
	);
});

test("(b) an untraced mount commits the same settled row set unchanged", (t) => {
	const rows = oneTurnRows();
	const expected = rows.map((record) => record.id);
	const pane = mount(t);
	pane.render();
	assert.equal(
		pane.placeholder(),
		null,
		"no placeholder for an untraced mount",
	);
	assert.deepEqual(
		pane.rowIds(),
		expected,
		"an untraced mount still paints every row in its first commit",
	);
});

test("(c) a saved reading place keeps its anchor in the first commit and its restore write through the append", async (t) => {
	const rows = oneTurnRows();
	const records = transcriptOf(rows);
	const anchorIndex = 100;
	const anchorId = rows[anchorIndex].id;
	const scrollerGeometry = { clientHeight: 600, scrollHeight: 2000 };
	const rowTops = new Map([[anchorId, 260]]);
	const writes = [];
	const proto = window.HTMLElement.prototype;
	const saved = {
		getBoundingClientRect: Object.getOwnPropertyDescriptor(
			proto,
			"getBoundingClientRect",
		),
		clientHeight: Object.getOwnPropertyDescriptor(proto, "clientHeight"),
		scrollHeight: Object.getOwnPropertyDescriptor(proto, "scrollHeight"),
		scrollTop: Object.getOwnPropertyDescriptor(proto, "scrollTop"),
	};
	const rect = (top, height) => ({
		top,
		bottom: top + height,
		height,
		left: 0,
		right: 800,
		width: 800,
		x: 0,
		y: top,
		toJSON: () => ({}),
	});
	const isScroller = (el) => el?.hasAttribute?.("data-lo-canonical-transcript");
	Object.defineProperty(proto, "getBoundingClientRect", {
		configurable: true,
		writable: true,
		value() {
			if (isScroller(this)) return rect(0, scrollerGeometry.clientHeight);
			const top = this.dataset?.recordId
				? rowTops.get(this.dataset.recordId)
				: undefined;
			return top === undefined ? rect(0, 0) : rect(top, 60);
		},
	});
	Object.defineProperty(proto, "clientHeight", {
		configurable: true,
		get() {
			return isScroller(this) ? scrollerGeometry.clientHeight : 0;
		},
	});
	Object.defineProperty(proto, "scrollHeight", {
		configurable: true,
		get() {
			return isScroller(this) ? scrollerGeometry.scrollHeight : 0;
		},
	});
	Object.defineProperty(proto, "scrollTop", {
		configurable: true,
		get() {
			if (!isScroller(this)) return 0;
			return this.__authoredScroll ?? 500;
		},
		set(value) {
			if (!isScroller(this)) return;
			this.__authoredScroll = value;
			writes.push(value);
		},
	});
	t.after(() => {
		for (const [key, descriptor] of Object.entries(saved)) {
			if (descriptor) Object.defineProperty(proto, key, descriptor);
			else delete proto[key];
		}
	});
	openTrace.begin(SID, "sidebar");
	const pane = mount(t);
	pane.render({
		frontend: snapshotFrontend,
		transcript: records,
		restoredScroll: { pinned: false, id: anchorId, offsetPx: 100 },
	});
	// The budget never drops rows between the saved place and the tail: the
	// anchor's row is in the first commit even though it is 100 rows from it.
	const firstIds = pane.rowIds();
	assert.equal(
		firstIds.length,
		rows.length - anchorIndex,
		"the first commit mounts the rows from the saved place to the tail",
	);
	assert.ok(
		firstIds.includes(anchorId),
		"the restored anchor row is mounted in the click commit",
	);
	// Flush the frame: restoreReader runs its deferred rAF against the anchor.
	await flushFirstPaint();
	assert.deepEqual(
		writes,
		[660],
		"one acknowledged restore write (500 + 260 - 0 - 100) and no tail re-pin",
	);
	assert.deepEqual(
		pane.rowIds(),
		rows.map((record) => record.id),
		"the append above the anchor settles to the whole window",
	);
	const anchor = [...pane.container.querySelectorAll("[data-record-id]")].find(
		(element) => element.dataset.recordId === anchorId,
	);
	assert.ok(anchor, "the anchor row stays mounted after the append");
	assert.equal(
		anchor.getBoundingClientRect().top,
		260,
		"the anchor's authored position is unchanged (no scroll jump)",
	);
	assert.deepEqual(
		writes,
		[660],
		"the append above the anchor writes no further scroll offset",
	);
});

test("(d) a live row arriving before the append neither reorders nor duplicates rows", async (t) => {
	const rows = oneTurnRows();
	openTrace.begin(SID, "sidebar");
	const pane = mount(t);
	pane.render({ frontend: snapshotFrontend });
	assert.equal(pane.rowIds().length, SWITCH_FIRST_PAINT_ROWS);
	const live = [...rows, answerRecord("answer:200", { ts: TS + 500 })];
	const expected = live.map((record) => record.id);
	pane.render({
		frontend: snapshotFrontend,
		transcript: transcriptOf(live),
	});
	const midIds = pane.rowIds();
	assert.equal(midIds.length, SWITCH_FIRST_PAINT_ROWS, "still budgeted");
	assert.deepEqual(
		midIds,
		expected.slice(-SWITCH_FIRST_PAINT_ROWS),
		"the live tail row is in the budgeted newest rows in order",
	);
	await flushFirstPaint();
	const finalIds = pane.rowIds();
	assert.deepEqual(finalIds, expected, "the appended window keeps live order");
	assert.equal(
		new Set(finalIds).size,
		finalIds.length,
		"no duplicate rows from the race between a live update and the append",
	);
});

test("(e) the budgeted first commit is not announced as a settle", async (t) => {
	const records = transcriptOf(settledTurns(20));
	openTrace.begin(SID, "sidebar");
	const pane = mount(t);
	pane.render({ frontend: snapshotFrontend, transcript: records });
	const region = () => {
		const node = pane.container.querySelector("[data-condense-announcement]");
		return node ? node.textContent.trim() : "";
	};
	assert.ok(
		pane.container.querySelector("[data-turn-summary]"),
		"the settled turns mount bars",
	);
	assert.equal(region(), "", "the budgeted click commit announces nothing");
	await flushFirstPaint();
	assert.ok(
		pane.rowIds().length > SWITCH_FIRST_PAINT_ROWS,
		"the released commit mounted the rest of the turns",
	);
	assert.equal(
		region(),
		"",
		"the released full window is the load's first pass and stays silent",
	);
	// And the settled DOM row set is the one an unbudgeted mount renders.
	const budgetedIds = pane.rowIds();
	const budgetedBars = pane.container.querySelectorAll(
		"[data-turn-summary]",
	).length;
	openTrace.fail(SID, "left");
	const plain = mount(t);
	plain.render({ frontend: snapshotFrontend, transcript: records });
	assert.deepEqual(
		plain.rowIds(),
		budgetedIds,
		"the released window mounts the same rows an untraced mount does",
	);
	assert.equal(
		plain.container.querySelectorAll("[data-turn-summary]").length,
		budgetedBars,
		"the same bars stand over the same hidden rows once settled",
	);
});

test("(f) a deferred switch whose snapshot was NOT in hand at the mount stays unbudgeted", async (t) => {
	const rows = oneTurnRows();
	const expected = rows.map((record) => record.id);
	openTrace.begin(SID, "sidebar");
	const pane = mount(t);
	pane.render({ frontend: null });
	assert.ok(pane.placeholder(), "the click commit is still the placeholder");
	assert.equal(pane.rowIds().length, 0, "no rows in the placeholder commit");
	pane.render({ frontend: snapshotFrontend });
	assert.ok(pane.content(), "the snapshot commit mounts the transcript");
	assert.deepEqual(
		pane.rowIds(),
		expected,
		"the deferred mount commits its whole window, unbudgeted",
	);
	await flushFirstPaint();
	assert.deepEqual(pane.rowIds(), expected, "and settles to the same rows");
});

/*
 * (h) THE OPEN TRACE'S TWO ROW COUNTS (perf/first-frame-rows). `paintRows` is
 * the seeded paint-cache window; `paintMounted` is the rows the pane's first
 * commit actually laid out. The budgeted seeded switch reads 200 and 30 - a
 * reader cannot mistake the cached window for the rows painted at first paint.
 */
test("(h) the trace reports the seeded window and the rows the first commit mounted separately", async (t) => {
	const rows = oneTurnRows();
	__resetPaintCache();
	writePaint(SID, { transcript: transcriptOf(rows) });
	const lines = [];
	const warn = console.warn;
	console.warn = (line) => lines.push(String(line));
	try {
		openTrace.begin(SID, "sidebar");
		const pane = mount(t);
		pane.render({ frontend: snapshotFrontend });
		assert.equal(pane.rowIds().length, SWITCH_FIRST_PAINT_ROWS);
		await flushFirstPaint();
		openTrace.fail(SID, "left");
	} finally {
		console.warn = warn;
	}
	__resetPaintCache();
	const line = lines.find(
		(entry) =>
			entry.includes("[open-trace]") && entry.includes(`session=${SID}`),
	);
	assert.ok(line, "the switch wrote its open-trace line");
	const fields = Object.fromEntries(
		[...line.matchAll(/([A-Za-z0-9_]+)=([^\s]+)/g)].map((match) => [
			match[1],
			match[2],
		]),
	);
	assert.equal(fields.paint, "cache", "the seeded cache entry was read");
	assert.equal(
		fields.paintRows,
		String(rows.length),
		"paintRows stays the seeded cache window",
	);
	assert.equal(
		fields.paintMounted,
		String(SWITCH_FIRST_PAINT_ROWS),
		"paintMounted is the bounded rows the first commit laid out",
	);
});

/*
 * (i) THE CLOCK BACKSTOP (perf/first-frame-rows). An invisible window suspends
 * animation frames, so the painted-frame boundary the budget release waits for
 * may never arrive. The fallback restores the rest of the window instead of
 * leaving the pane on the budgeted rows until the window is shown again.
 */
test("(i) a switch with no rendered frame restores the rest of the window on the backstop", async (t) => {
	const rows = oneTurnRows();
	const expected = rows.map((record) => record.id);
	openTrace.begin(SID, "sidebar");
	const pane = mount(t);
	pane.render({ frontend: snapshotFrontend });
	assert.equal(pane.rowIds().length, SWITCH_FIRST_PAINT_ROWS);
	// Run NO frame callbacks: the painted-frame boundary never arrives.
	await act(async () => {
		await new Promise((resolve) =>
			setTimeout(resolve, SWITCH_FIRST_PAINT_RELEASE_FALLBACK_MS + 80),
		);
	});
	assert.deepEqual(
		pane.rowIds(),
		expected,
		"the full window lands without a frame rather than stranding the budgeted rows",
	);
});
