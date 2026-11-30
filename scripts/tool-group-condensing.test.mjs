import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

/*
 * REGRESSION SUITE FOR UNIFIED SINGLE-TIER TOOL-GROUP CONDENSING.
 *
 * Covers the six contracts of the unified tool-group bar:
 * 1. `tool-group-header-model.ts` pure formatting rules (active intent, active
 *    tool fallbacks, thinking-gap, 1 / 2-short / 2-long / 3+ settled intents,
 *    tooltip truncation, no-intent duration/prose/partial fallbacks, single
 *    peer `Message from <name>`, quiet group count, zero failure tally).
 * 2. `transcript-reducer.ts` intent preservation across `tool_call_compose` ->
 *    `tool_execution_start` -> `tool_execution_end` and `collapsed_segment.intents`.
 * 3. `IntentShimmer` 150ms dwell, 400ms thinking-gap grace, 200ms exit
 *    cross-fade, monotonic phase anchor, and zero doubled `textContent`.
 * 4. Full live turn lifecycle in mounted `CanonicalTranscript`: exact
 *    `TurnSummary` DOM identity across `compose:0 -> call_1 -> call_2 ->
 *    empty message_start -> streaming prose -> settled -> next turn`, zero
 *    `TraceFold`s, `WorkingLine` yielding, and streaming prose visibility in
 *    both `by-turn` and `by-response` modes.
 * 5. Head-cut multi-checkpoint stability (settled bars above never un-condense
 *    when a new live tool starts at the tail; zero multi-bucket count soup).
 * 6. Flat expansion of 10 consecutive tools with zero nested folds.
 */

const dom = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;
const originals = new Map();

const pendingRafs = new Set();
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
	requestAnimationFrame: (cb) => {
		const id = setTimeout(() => {
			pendingRafs.delete(id);
			cb(Date.now());
		}, 0);
		pendingRafs.add(id);
		return id;
	},
	cancelAnimationFrame: (id) => {
		pendingRafs.delete(id);
		clearTimeout(id);
	},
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
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia ??= shims.matchMedia;
window.Element.prototype.scrollIntoView = () => {};

const { createRoot } = await import("react-dom/client");
const { act } = await import("react");

after(() => {
	for (const id of pendingRafs) clearTimeout(id);
	pendingRafs.clear();
	dom.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const bundle = await build({
	stdin: {
		contents: [
			'export { applyEvent, applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { buildRows } from "./src/renderer/src/features/chat/canonical/transcript-rows";',
			'export { collapsePlan } from "./src/renderer/src/features/chat/canonical/turn-collapse-model";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { TurnSummary } from "./src/renderer/src/features/chat/components/trace/turn-summary";',
			'export { buildToolGroupHeader, dedupeIntents, normalizeIntent } from "./src/renderer/src/features/chat/components/trace/tool-group-header-model";',
			'export { IntentShimmer, PROCESS_TITLE_MINIMUM_MS, THINKING_GAP_GRACE_MS, EXIT_FADE_MS } from "./src/renderer/src/features/chat/components/trace/intent-shimmer";',
			'export { setLocale } from "@shared/i18n";',
			'export { __resetTurnCollapseOpen } from "./src/renderer/src/shared/store/turn-collapse-open";',
			'export { __resetWatchedRuns } from "./src/renderer/src/shared/store/turn-collapse-watched";',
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
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});
const bundlePath = new URL(
	`./_tool-group-condensing-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	applyEvent,
	applyHistoryPage,
	EMPTY_TRANSCRIPT,
	buildRows,
	collapsePlan,
	CanonicalTranscript,
	TurnSummary,
	buildToolGroupHeader,
	dedupeIntents,
	normalizeIntent,
	IntentShimmer,
	PROCESS_TITLE_MINIMUM_MS,
	THINKING_GAP_GRACE_MS,
	EXIT_FADE_MS,
	setLocale,
	__resetTurnCollapseOpen,
	__resetWatchedRuns,
} = await import(bundlePath.href);
await unlink(bundlePath);

const TS = 1_760_000_000_000;
const MULTI_BUCKET_SOUP_RE = /\d+\s+reads?\s*·\s*\d+\s+shell/i;
const FAILED_RE = /\bfailed\b/i;
const PHASE_DELAY_RE = /^(?:0ms|-\d+ms)$/;

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const makeUser = (id, text = "Check the build", ts = TS) => ({
	kind: "user",
	id,
	ts,
	text,
	images: [],
});

const makeAssistant = (id, text, extra = {}) => ({
	kind: "assistant",
	id,
	ts: TS + 5_000,
	text,
	streaming: false,
	stopReason: "stop",
	error: false,
	...extra,
});

const makeTool = (id, extra = {}) => ({
	kind: "tool",
	id: id.startsWith("tool:") ? id : `tool:${id}`,
	toolCallId: id.replace(/^tool:/, ""),
	toolName: "read",
	intent: null,
	args: { path: `src/${id}.ts` },
	phase: "done",
	argumentBytes: 12,
	output: "ok",
	isError: false,
	durationS: 0.4,
	startedAt: TS + 100,
	endedAt: TS + 500,
	ts: TS + 100,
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

async function mountComponent(t, initialElement) {
	const container = window.document.createElement("div");
	window.document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		container.remove();
	});
	const render = async (el) => {
		await act(async () => {
			root.render(el);
		});
	};
	await render(initialElement);
	return { container, render };
}

test("1. tool-group-header-model formats active, settled intent, no-intent fallback, and receipt states cleanly", () => {
	assert.equal(
		normalizeIntent("  Reading   the   config \n "),
		"Reading the config",
	);
	assert.equal(normalizeIntent("   "), null);
	assert.deepEqual(
		dedupeIntents([
			"Check config",
			"  Check   config ",
			"Run tests",
			"check config",
		]),
		["Check config", "Run tests"],
	);

	// Active with intent
	const activeIntent = buildToolGroupHeader({
		active: true,
		intents: ["Checking tests"],
		activeTool: {
			toolName: "bash",
			intent: "Running unit tests",
			summary: "pnpm test",
			phase: "running",
			op: null,
		},
		actionCount: 2,
	});
	assert.equal(activeIntent.kind, "intent");
	assert.equal(activeIntent.text, "Running unit tests");

	// Active without intent: running / composing / queued / thinking-gap
	const activeRunning = buildToolGroupHeader({
		active: true,
		intents: [],
		activeTool: {
			toolName: "bash",
			intent: null,
			summary: "pnpm lint",
			phase: "running",
			op: null,
		},
		actionCount: 1,
	});
	assert.equal(activeRunning.kind, "active-tool");
	assert.match(activeRunning.text, /pnpm lint/);

	const activeComposing = buildToolGroupHeader({
		active: true,
		intents: [],
		activeTool: {
			toolName: "read",
			intent: null,
			summary: "",
			phase: "composing",
			op: null,
		},
		inFlightComposingCount: 3,
		actionCount: 3,
	});
	assert.equal(activeComposing.text, "Composing 3 calls");

	const activeQueued = buildToolGroupHeader({
		active: true,
		intents: [],
		activeTool: {
			toolName: "read",
			intent: null,
			summary: "",
			phase: "queued",
			op: null,
		},
		actionCount: 1,
	});
	assert.equal(activeQueued.text, "Waiting to run");

	const thinkingGap = buildToolGroupHeader({
		active: true,
		intents: ["Reading config"],
		activeTool: null,
		actionCount: 2,
	});
	assert.equal(thinkingGap.kind, "thinking-gap");
	assert.equal(thinkingGap.text, "Thinking");

	// Settled: 1 intent -> clean alone, no step count or duration noise
	const oneIntent = buildToolGroupHeader({
		active: false,
		intents: ["Checking auth middleware"],
		actionCount: 1,
		durationS: 12,
	});
	assert.equal(oneIntent.text, "Checking auth middleware");
	assert.doesNotMatch(oneIntent.text, /step|12s/);

	// Settled: 2 short intents (<= 56 chars) joined by separator
	const twoShort = buildToolGroupHeader({
		active: false,
		intents: ["Read schema", "Run migration tests"],
		actionCount: 2,
		durationS: 8,
	});
	assert.equal(twoShort.text, "Read schema · Run migration tests");

	// Settled: 2 long intents (> 56 chars) -> culminating intent alone, full list in tooltip
	const twoLong = buildToolGroupHeader({
		active: false,
		intents: [
			"Inspecting authentication middleware configuration across services",
			"Verifying session token refresh behavior under concurrent requests",
		],
		actionCount: 2,
		durationS: 14,
	});
	assert.equal(
		twoLong.text,
		"Verifying session token refresh behavior under concurrent requests",
	);
	assert.ok(
		twoLong.tooltip?.includes(
			"Inspecting authentication middleware configuration across services",
		),
	);

	// Settled: 8 unique intents -> culminating intent on line, tooltip lists 6 + "+2 more"
	const eightIntents = Array.from(
		{ length: 8 },
		(_, i) => `Step intent ${i + 1}`,
	);
	const manyIntents = buildToolGroupHeader({
		active: false,
		intents: eightIntents,
		actionCount: 8,
		durationS: 90,
	});
	assert.equal(manyIntents.text, "Step intent 8");
	assert.ok(manyIntents.tooltip?.includes("+2 more"));
	assert.ok(manyIntents.tooltip?.includes("8 steps"));
	assert.ok(
		manyIntents.tooltip?.includes("1m 30s") ||
			manyIntents.tooltip?.includes("1m30s"),
	);

	// Settled fallback without intents: Worked for <duration>
	const workedDuration = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 5,
		durationS: 120,
		proseSummary: "Explored 3 files and ran 2 commands",
	});
	assert.equal(workedDuration.text, "Worked for 2m");
	assert.doesNotMatch(workedDuration.text, FAILED_RE);

	// Settled fallback without intents and without duration: proseSummary if complete, +steps if partial
	const proseOnly = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 4,
		durationS: null,
		partial: false,
		proseSummary: "Explored 4 files",
	});
	assert.equal(proseOnly.text, "Explored 4 files");

	const partialHeadCut = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 4,
		durationS: null,
		partial: true,
		proseSummary: "Explored 4 files",
	});
	assert.equal(partialHeadCut.text, "Worked · 4+ steps");

	// Receipt-only single peer -> Message from <name>
	const singlePeer = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 0,
		receiptSender: "Team Bridge & Platform Scout (scout)",
		label: "Peer message",
	});
	assert.equal(
		singlePeer.text,
		"Message from Team Bridge & Platform Scout (scout)",
	);

	// Quiet receipt group -> Peer messages · 12 · 2h14m
	const quietGroup = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 0,
		label: "Peer messages",
		group: { count: 12, spanS: 8040 },
		receiptCount: 12,
	});
	assert.match(quietGroup.text, /^Peer messages · 12 · 2h14m$/);
});

test("2. transcript-reducer preserves intent across compose -> start -> end and projects collapsed_segment.intents", () => {
	let state = EMPTY_TRANSCRIPT;
	// Frame 1: tool_call_compose sets intent
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "read",
			intent: "Reading session contract",
			argument_bytes: 24,
		},
		TS + 100,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:compose:0")?.intent,
		"Reading session contract",
	);

	// Frame 2: later compose promotion omits intent -> must preserve previous intent
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "call_1",
			supersedes_tool_call_id: "compose:0",
			tool_name: "read",
			argument_bytes: 48,
			dictation_complete: true,
		},
		TS + 200,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:call_1")?.intent,
		"Reading session contract",
	);

	// Frame 3: tool_execution_start omits event.intent and args.i -> must keep compose intent
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_1",
			tool_name: "read",
			args: { path: "src/shared/desktop-session-contract.ts" },
			started_at_epoch: (TS + 300) / 1000,
		},
		TS + 300,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:call_1")?.intent,
		"Reading session contract",
	);

	// Frame 4: tool_execution_end omits event.intent -> must preserve intent
	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "call_1",
			tool_name: "read",
			result: { content: [{ type: "text", text: "ok" }] },
			is_error: false,
			duration_s: 0.4,
		},
		TS + 700,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:call_1")?.intent,
		"Reading session contract",
	);

	// Orphan late-join tool_execution_end carrying args.i recovers intent
	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "orphan_1",
			tool_name: "bash",
			args: { command: "pnpm lint", i: "Checking formatting" },
			result: { content: [{ type: "text", text: "clean" }] },
			is_error: false,
			duration_s: 1.2,
		},
		TS + 900,
	);
	assert.equal(
		state.records.find((r) => r.id === "tool:orphan_1")?.intent,
		"Checking formatting",
	);

	// Server-projected collapsed_segment carries normalized intents when provided
	const paged = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [],
		collapsed_segments: [
			{
				id: "seg-1",
				ts: TS / 1000,
				segment_key: "seg:a1",
				first_id: "tool:t1",
				span_start_id: "e1",
				span_end_id: "e3",
				row_count: 3,
				paintable_count: 3,
				saw_work: true,
				is_step: true,
				closes_quietly: false,
				quiet_close_id: null,
				after_answer: false,
				completed: false,
				has_narration_rows: false,
				all_cross_session: false,
				label_kind: null,
				action_count: 3,
				failed_count: 0,
				worked_seconds: 5,
				partial: false,
				complete: true,
				cross_session_action_count: 0,
				cross_session_worked_seconds: null,
				action_buckets: [],
				intents: ["  Read schema  ", "", "Run checks"],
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
	const segRec = paged.records.find((r) => r.kind === "collapsed_segment");
	assert.deepEqual(segRec?.intents, ["Read schema", "Run checks"]);
});

test("3. IntentShimmer enforces 150ms dwell, 400ms thinking-gap grace, 200ms exit cross-fade, monotonic phase, and zero text doubling", async (t) => {
	const mounted = await mountComponent(
		t,
		h(IntentShimmer, { text: "Reading config", active: true }),
	);
	const root = mounted.container.querySelector(".lo-intent-shimmer");
	const wave = mounted.container.querySelector(".lo-intent-shimmer-wave");
	assert.ok(root && wave);
	assert.equal(
		root.textContent,
		"Reading config",
		"wave layer uses ::before attr() so textContent is never doubled",
	);
	assert.equal(root.getAttribute("data-active"), "true");
	assert.equal(wave.getAttribute("data-run"), "true");
	assert.equal(wave.getAttribute("data-shimmer-text"), "Reading config");
	const initialPhase = root.style.getPropertyValue("--lo-shimmer-phase");
	assert.match(
		initialPhase,
		PHASE_DELAY_RE,
		"phase anchored to monotonic clock",
	);

	// Rapid swap within <150ms is held by dwell timer
	await mounted.render(
		h(IntentShimmer, { text: "Running lint", active: true }),
	);
	assert.equal(
		root.textContent,
		"Reading config",
		"rapid sub-150ms swap is held to prevent strobing",
	);
	assert.equal(
		root.style.getPropertyValue("--lo-shimmer-phase"),
		initialPhase,
		"phase anchor stays invariant across updates",
	);

	// After dwell elapses, new intent commits cleanly
	await act(async () => {
		await waitMs(PROCESS_TITLE_MINIMUM_MS + 40);
	});
	assert.equal(root.textContent, "Running lint");
	assert.equal(wave.getAttribute("data-shimmer-text"), "Running lint");

	// Inter-tool thinking gap is held for 400ms before switching to "Thinking"
	await mounted.render(
		h(IntentShimmer, { text: "Thinking", active: true, thinkingGap: true }),
	);
	await act(async () => {
		await waitMs(180);
	});
	assert.equal(
		root.textContent,
		"Running lint",
		"previous intent stays visible across brief <400ms thinking gap",
	);
	await act(async () => {
		await waitMs(THINKING_GAP_GRACE_MS - 120);
	});
	assert.equal(
		root.textContent,
		"Thinking",
		"after 400ms grace, transitions cleanly to Thinking",
	);

	// Settling (`active: true -> false`) immediately displays settled text,
	// keeps `data-run="true"` during the 200ms cross-fade, then drops `data-run`.
	await mounted.render(
		h(IntentShimmer, { text: "Reading config · Running lint", active: false }),
	);
	assert.equal(
		root.textContent,
		"Reading config · Running lint",
		"settling bypasses dwell immediately",
	);
	assert.equal(root.getAttribute("data-active"), null);
	assert.equal(
		wave.getAttribute("data-run"),
		"true",
		"wave stays running during 200ms exit cross-fade",
	);
	await act(async () => {
		await waitMs(EXIT_FADE_MS + 50);
	});
	assert.equal(
		wave.getAttribute("data-run"),
		null,
		"after 200ms exit fade, settled bar carries zero active animations",
	);
	assert.equal(wave.getAttribute("data-shimmer-text"), null);
});

test("4. Full live turn lifecycle preserves exact TurnSummary DOM identity, yields WorkingLine, and keeps streaming prose visible", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let state = {
		...EMPTY_TRANSCRIPT,
		records: [makeUser("u-life", "Verify schema and tests", TS)],
		index: new Map([["u-life", 0]]),
	};
	const renderProps = (transcript, waiting = true) =>
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-lifecycle", cwd: "/tmp", epoch: 1 },
				transcript,
				gate: null,
				waiting,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
			}),
		);

	const { container, render } = await mountComponent(
		t,
		renderProps(state, true),
	);

	// Step 1: tool:compose:0 condenses immediately into an active TurnSummary
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "compose:0",
			tool_name: "read",
			intent: "Reading schema",
			argument_bytes: 20,
		},
		TS + 100,
	);
	await render(renderProps(state, true));
	const bar0 = container.querySelector("[data-turn-summary]");
	assert.ok(bar0, "tool #1 condenses immediately");
	assert.equal(
		container.querySelector("[data-fold-ids]"),
		null,
		"zero TraceFolds",
	);
	assert.equal(bar0.getAttribute("data-segment-active"), "true");
	assert.equal(bar0.textContent?.trim(), "Reading schema");
	assert.equal(
		container.querySelectorAll("[data-lo-working-line]").length,
		0,
		"WorkingLine yields while active bar shimmers",
	);

	// Step 2: promote compose:0 -> call_1 -> start (omitting intent) -> end
	state = applyEvent(
		state,
		{
			type: "tool_call_compose",
			tool_call_id: "call_1",
			supersedes_tool_call_id: "compose:0",
			tool_name: "read",
			argument_bytes: 40,
			dictation_complete: true,
		},
		TS + 200,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_1",
			tool_name: "read",
			args: { path: "schema.ts" },
			started_at_epoch: (TS + 250) / 1000,
		},
		TS + 250,
	);
	await render(renderProps(state, true));
	assert.equal(
		container.querySelector("[data-turn-summary]") === bar0,
		true,
		"exact TurnSummary DOM node survives compose:0 -> call_1 promotion",
	);

	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "call_1",
			tool_name: "read",
			result: { content: [{ type: "text", text: "ok" }] },
			is_error: false,
			duration_s: 0.4,
		},
		TS + 500,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_2",
			tool_name: "bash",
			intent: "Running tests",
			args: { command: "pnpm test" },
			started_at_epoch: (TS + 600) / 1000,
		},
		TS + 600,
	);
	await render(renderProps(state, true));
	assert.equal(
		container.querySelector("[data-turn-summary]") === bar0,
		true,
		"exact TurnSummary DOM node survives 2nd tool arrival",
	);
	assert.equal(container.querySelector("[data-fold-ids]"), null);

	state = applyEvent(
		state,
		{
			type: "tool_execution_end",
			tool_call_id: "call_2",
			tool_name: "bash",
			result: { content: [{ type: "text", text: "pass" }] },
			is_error: false,
			duration_s: 1.2,
		},
		TS + 900,
	);

	// Step 3: empty message_start (text: "") keeps bar active and mounted
	const emptyStream = makeAssistant("a-life", "", {
		streaming: true,
		stopReason: null,
		ts: TS + 950,
	});
	state = {
		...state,
		records: [...state.records, emptyStream],
		index: new Map([...state.records, emptyStream].map((r, i) => [r.id, i])),
	};
	await render(renderProps(state, true));
	assert.equal(
		container.querySelector("[data-turn-summary]") === bar0,
		true,
		"exact TurnSummary DOM node survives empty message_start",
	);
	assert.equal(bar0.getAttribute("data-segment-active"), "true");

	// Step 4: visible streaming answer prose paints outside bar; bar settles in place
	const streamingAnswer = makeAssistant("a-life", "All checks passed.", {
		streaming: true,
		stopReason: null,
		ts: TS + 1_000,
	});
	state = {
		...state,
		records: [...state.records.slice(0, -1), streamingAnswer],
		index: new Map(
			[...state.records.slice(0, -1), streamingAnswer].map((r, i) => [r.id, i]),
		),
	};
	await render(renderProps(state, true));
	assert.equal(
		container.querySelector("[data-turn-summary]") === bar0,
		true,
		"exact TurnSummary DOM node survives streaming answer arrival",
	);
	assert.equal(
		bar0.getAttribute("data-segment-active"),
		null,
		"bar settles cleanly once streaming answer prose paints below",
	);
	assert.ok(
		container.querySelector('[data-record-id="a-life"]'),
		"streaming assistant prose stays visibly pinned outside collapsed bar",
	);
	assert.match(bar0.textContent ?? "", /Reading schema · Running tests/);
	assert.equal(
		container.querySelectorAll("[data-lo-working-line]").length,
		1,
		"WorkingLine reappears for responding phase once bar settles",
	);

	// Also verify streaming prose pin directly in both by-turn and by-response modes
	const rows = buildRows(state.records, []);
	for (const mode of ["by-turn", "by-response"]) {
		const plan = collapsePlan(rows, { live: true, mode });
		const hidden = new Set(
			plan.runs.flatMap((r) => r.segments.flatMap((s) => s.segmentIds)),
		);
		assert.equal(
			hidden.has("a-life"),
			false,
			`streaming assistant prose is never swallowed in ${mode} mode`,
		);
	}

	// Step 5: answer settles and next user turn starts -> bar0 NEVER remounts
	const settledAnswer = makeAssistant("a-life", "All checks passed.", {
		streaming: false,
		stopReason: "stop",
		ts: TS + 1_200,
	});
	const nextUser = makeUser("u-life-2", "Next question", TS + 2_000);
	state = {
		...state,
		records: [...state.records.slice(0, -1), settledAnswer, nextUser],
		index: new Map(
			[...state.records.slice(0, -1), settledAnswer, nextUser].map((r, i) => [
				r.id,
				i,
			]),
		),
	};
	await render(renderProps(state, false));
	assert.equal(
		container.querySelector("[data-turn-summary]") === bar0,
		true,
		"exact TurnSummary DOM node persists into settled state and next turn",
	);
});

test("5. Head-cut multi-checkpoint session keeps settled bars stable when a new live tool starts and emits zero count soup", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	// Head-cut session (no opening user row): 2 settled checkpoints with mixed tool families
	const settledRecords = [
		makeTool("hc-r1", {
			toolName: "read",
			intent: null,
			durationS: 1,
			ts: TS + 100,
		}),
		makeTool("hc-b1", {
			toolName: "bash",
			intent: null,
			args: { command: "git status" },
			durationS: 2,
			ts: TS + 200,
		}),
		makeTool("hc-e1", {
			toolName: "edit",
			intent: null,
			args: { path: "a.ts" },
			durationS: 1,
			ts: TS + 300,
		}),
		makeAssistant("hc-a1", "Checkpoint 1 done.", { ts: TS + 400 }),
		makeTool("hc-r2", {
			toolName: "read",
			intent: "Auditing build outputs",
			durationS: 2,
			ts: TS + 500,
		}),
		makeTool("hc-b2", {
			toolName: "bash",
			intent: "Running verification",
			args: { command: "pnpm check-types" },
			durationS: 3,
			ts: TS + 600,
		}),
		makeAssistant("hc-a2", "Checkpoint 2 done.", { ts: TS + 700 }),
	];
	const renderFor = (records, waiting) =>
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-headcut-multi", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
					hasMore: true,
				},
				gate: null,
				waiting,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
			}),
		);

	const { container, render } = await mountComponent(
		t,
		renderFor(settledRecords, false),
	);
	const settledBarsBefore = [
		...container.querySelectorAll("[data-turn-summary]"),
	];
	assert.equal(
		settledBarsBefore.length,
		2,
		"both settled checkpoints condensed",
	);
	assert.doesNotMatch(
		container.textContent ?? "",
		MULTI_BUCKET_SOUP_RE,
		"zero multi-bucket count soup",
	);

	// New live tool starts at the tail of this head-cut run: neither settled bar
	// above may un-condense or remount!
	const withLiveTail = [
		...settledRecords,
		makeTool("hc-live", {
			toolName: "bash",
			phase: "running",
			intent: "Checking deploy status",
			args: { command: "kubectl get pods" },
			durationS: null,
			endedAt: null,
			ts: TS + 800,
		}),
	];
	await render(renderFor(withLiveTail, true));
	const barsAfter = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(
		barsAfter.length,
		3,
		"2 settled bars remain condensed plus 1 new active live bar",
	);
	assert.equal(
		barsAfter[0] === settledBarsBefore[0],
		true,
		"first head-cut settled bar kept exact DOM identity (never reverted)",
	);
	assert.equal(
		barsAfter[1] === settledBarsBefore[1],
		true,
		"second settled bar kept exact DOM identity",
	);
	assert.equal(barsAfter[0].getAttribute("data-segment-active"), null);
	assert.equal(barsAfter[1].getAttribute("data-segment-active"), null);
	assert.equal(barsAfter[2].getAttribute("data-segment-active"), "true");
	assert.equal(barsAfter[2].textContent?.trim(), "Checking deploy status");
	assert.equal(container.querySelector("[data-fold-ids]"), null);
	assert.doesNotMatch(
		container.textContent ?? "",
		MULTI_BUCKET_SOUP_RE,
		"still zero multi-bucket count soup",
	);
});

test("6. Expanding a 10-tool bar renders 10 flat ToolRows inside the left rail with zero nested folds", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const records = [
		makeUser("u-flat", "Inspect 10 files", TS),
		...Array.from({ length: 10 }, (_, i) =>
			makeTool(`flat-${i}`, {
				intent: `Inspecting file ${i + 1}`,
				ts: TS + 100 + i * 100,
			}),
		),
		makeAssistant("a-flat", "All 10 files inspected.", { ts: TS + 5_000 }),
	];
	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-flat-10", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
				},
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
			}),
		),
	);
	const summary = container.querySelector("[data-turn-summary]");
	assert.ok(summary, "10-tool turn condenses into one bar");
	assert.equal(
		summary.textContent?.trim().startsWith("Inspecting file 10"),
		true,
		"shows culminating intent cleanly",
	);
	const trigger = summary.querySelector("button[aria-expanded]");
	await act(async () => {
		trigger.click();
	});
	assert.equal(
		container.querySelector("[data-fold-ids]"),
		null,
		"zero nested TraceFolds inside expanded bar",
	);
	const flatTools = summary.querySelectorAll('[data-record-kind="tool"]');
	assert.equal(flatTools.length, 10, "all 10 ToolRows render flat directly");
	const rail = summary.querySelector(".border-s.border-hairline");
	assert.ok(
		rail,
		"expanded flat rows render inside quiet logical hairline rail",
	);
});

/* ---------------- Wave 1 remediation regression coverage ---------------- */

test("7. R1-B1: active shimmer stops on answerless turn end, status=unavailable, and parked gate", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const runningRecords = [
		makeUser("u-b1", "Check deploy", TS),
		makeTool("t-b1", {
			toolName: "bash",
			phase: "running",
			intent: "Checking cluster health",
			args: { command: "kubectl get pods" },
			durationS: null,
			endedAt: null,
			ts: TS + 100,
		}),
	];
	const doneRecords = [
		makeUser("u-b1", "Check deploy", TS),
		makeTool("t-b1", {
			toolName: "bash",
			phase: "done",
			intent: "Checking cluster health",
			args: { command: "kubectl get pods" },
			durationS: 3,
			endedAt: TS + 3_100,
			ts: TS + 100,
		}),
	];
	const renderWith = (records, over = {}) =>
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-b1", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
				},
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
				...over,
			}),
		);

	// (a) Active turn -> answerless turn end (`waiting: false`, tool settled):
	// watchedRun stays latched, yet shimmer MUST stop and settle cleanly.
	const { container, render } = await mountComponent(
		t,
		renderWith(runningRecords, { waiting: true }),
	);
	const barEl = container.querySelector("[data-turn-summary]");
	assert.equal(barEl !== null, true);
	assert.equal(barEl.getAttribute("data-segment-active"), "true");

	await render(renderWith(doneRecords, { waiting: false }));
	assert.equal(
		container.querySelector("[data-turn-summary]") === barEl,
		true,
		"answerless end keeps exact TurnSummary node",
	);
	assert.equal(
		barEl.getAttribute("data-segment-active"),
		null,
		"answerless agent_end stops shimmer cleanly instead of pulsing forever",
	);
	assert.equal(
		barEl.textContent?.trim(),
		"Checking cluster health",
		"settled text renders intent instead of Thinking",
	);

	// (b) Transport becomes unavailable while a tool record is still running:
	await render(
		renderWith(runningRecords, {
			waiting: true,
			status: "unavailable",
			failure: { kind: "network", message: "Stream disconnected" },
		}),
	);
	const barUnavailable = container.querySelector("[data-turn-summary]");
	assert.equal(barUnavailable !== null, true);
	assert.equal(
		barUnavailable.getAttribute("data-segment-active"),
		null,
		"status=unavailable stops shimmer even if a tool record is still running",
	);

	// (c) Turn parks on an ask/approval gate: shimmer MUST stay off above the dock,
	// then resume cleanly if the gate clears while the tool is still running.
	const gate = {
		request_id: "gate-b1",
		kind: "approval",
		title: "Approve rollout?",
		detail: "kubectl apply",
		options: [{ label: "Approve" }, { label: "Deny" }],
		secret: false,
		question_index: 0,
		question_total: 1,
	};
	await render(renderWith(runningRecords, { waiting: false, gate }));
	const barParked = container.querySelector("[data-turn-summary]");
	assert.equal(barParked !== null, true);
	assert.equal(
		barParked.getAttribute("data-segment-active"),
		null,
		"parked gate suppresses active shimmer above the approval dock",
	);
	assert.equal(
		barParked.textContent?.includes("Thinking"),
		false,
		"parked bar never pulses Thinking above the dock",
	);
	await render(renderWith(runningRecords, { waiting: true, gate: null }));
	assert.equal(
		barParked.getAttribute("data-segment-active"),
		"true",
		"clearing the gate while running resumes shimmer on the same bar",
	);
});

test("8. D1 + R1-M2: TurnSummary active->settled with TurnTimestamp preserves DOM identity, focus, and 200ms exit cross-fade", async (t) => {
	const makeSummary = (active, stampTs) =>
		h(TurnSummary, {
			recordIds: ["u1", "t1", "a1"],
			segmentIds: ["t1"],
			anchorRecordId: "t1",
			durationS: active ? null : 12,
			actionCount: 1,
			active,
			intents: ["Auditing deployment config"],
			activeTool: active
				? {
						toolName: "read",
						intent: "Auditing deployment config",
						phase: "running",
						summary: "deploy.yaml",
						op: "",
					}
				: null,
			stampTs,
			open: false,
			onOpenChange: () => {},
		});

	const { container, render } = await mountComponent(
		t,
		makeSummary(true, null),
	);
	const buttonBefore = container.querySelector("button[aria-expanded]");
	const shimmerBefore = container.querySelector(".lo-intent-shimmer");
	assert.equal(buttonBefore !== null, true);
	assert.equal(shimmerBefore !== null, true);
	assert.equal(
		buttonBefore.className.includes("min-w-0"),
		true,
		"inline Disclosure button carries min-w-0 for truncation beside TurnTimestamp",
	);
	buttonBefore.focus();
	assert.equal(
		document.activeElement === buttonBefore,
		true,
		"keyboard focus sits on the disclosure button before settle",
	);

	// Transition active -> settled AND introduce trailing TurnTimestamp in the same commit.
	await render(makeSummary(false, TS + 12_000));
	const buttonAfter = container.querySelector("button[aria-expanded]");
	const shimmerAfter = container.querySelector(".lo-intent-shimmer");
	assert.equal(
		buttonAfter === buttonBefore,
		true,
		"introducing TurnTimestamp never unmounts/remounts the disclosure button",
	);
	assert.equal(
		shimmerAfter === shimmerBefore,
		true,
		"introducing TurnTimestamp never unmounts/remounts IntentShimmer",
	);
	assert.equal(
		document.activeElement === buttonBefore,
		true,
		"keyboard focus stays on the disclosure button across settle",
	);

	// 40ms after settle, the 200ms exit cross-fade is still running (`data-run="true"`).
	await waitMs(40);
	const waveMidExit = container.querySelector(".lo-intent-shimmer-wave");
	assert.equal(
		waveMidExit?.getAttribute("data-run"),
		"true",
		"200ms exit cross-fade survives TurnTimestamp mount",
	);

	// After 220ms total, exit cross-fade finishes and stops the animation cleanly.
	await waitMs(220);
	assert.equal(
		waveMidExit?.getAttribute("data-run"),
		null,
		"exit cross-fade stops cleanly after EXIT_FADE_MS",
	);
});

test("9. R1-M1: live en -> fr locale switch repaints condensed bar header in mounted CanonicalTranscript", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	// Two bash tools with no intents and no durationS -> uses `proseSummary`
	// cached inside `collapsePlan` ("Ran 2 commands"), which must repaint on
	// a pure locale switch without any row changes.
	const records = [
		makeUser("u-loc", "Run checks", TS),
		makeTool("t-loc-1", {
			toolName: "bash",
			intent: null,
			args: { command: "pnpm lint" },
			durationS: null,
			endedAt: null,
			ts: TS + 100,
		}),
		makeTool("t-loc-2", {
			toolName: "bash",
			intent: null,
			args: { command: "pnpm test" },
			durationS: null,
			endedAt: null,
			ts: TS + 200,
		}),
		makeAssistant("a-loc", "Done.", { ts: TS + 500 }),
	];

	t.after(() => {
		setLocale("en");
	});

	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-locale", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
				},
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				onReconnect: () => {},
			}),
		),
	);
	const barEl = container.querySelector("[data-turn-summary]");
	assert.equal(barEl !== null, true);
	assert.match(barEl.textContent ?? "", /Ran 2 commands/);

	await act(async () => {
		setLocale("fr");
	});
	assert.match(
		barEl.textContent ?? "",
		/2 commandes exécutées/,
		"pure locale switch repaints collapsePlan-derived bar header live",
	);
	assert.doesNotMatch(
		barEl.textContent ?? "",
		/Ran 2 commands/,
		"old English summary is replaced immediately on live locale switch",
	);
});

test("10. R1-m2 & R1-m3: bare running tool renders 'Running bash' and active false->true bypasses 150ms dwell", async (t) => {
	// R1-m2: running tool with empty summary & no intent never shows bare "Running"
	const header = buildToolGroupHeader({
		active: true,
		intents: [],
		activeTool: {
			toolName: "bash",
			intent: null,
			phase: "running",
			summary: "",
			op: "",
		},
		actionCount: 1,
	});
	assert.equal(header.text, "Running bash");

	// R1-m3: re-activating IntentShimmer (`active: false -> true`) swaps text
	// immediately on the first active frame instead of dwelling on stale settled copy.
	const { container, render } = await mountComponent(
		t,
		h(IntentShimmer, { text: "Worked for 12s", active: false }),
	);
	assert.equal(container.textContent, "Worked for 12s");
	await render(h(IntentShimmer, { text: "Running tests", active: true }));
	assert.equal(
		container.textContent,
		"Running tests",
		"re-activating shimmer bypasses 150ms dwell immediately",
	);
});

test("11. R1-m1 & R1-m4: partial a11y label sits on native button preserving group family and tooltip has no duplicate phrasing", async (t) => {
	// R1-m4: partial action tooltip states minimum count once, never "2+ steps · At least 2 actions..."
	const partialHeader = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 2,
		partial: true,
		durationS: null,
	});
	assert.equal(
		partialHeader.tooltip,
		"At least 2 actions — earlier rows of this turn are not loaded",
	);

	// R1-m1: partial quiet receipt group places aria-label on native <button>
	// (never on a bare <span>) and preserves the group family label.
	const { container } = await mountComponent(
		t,
		h(TurnSummary, {
			recordIds: ["p1", "p2"],
			segmentIds: ["p1", "p2"],
			anchorRecordId: "p1",
			durationS: null,
			actionCount: 0,
			partial: true,
			active: false,
			label: "Peer messages",
			group: { count: 2, spanS: null },
			stampTs: null,
			open: false,
			onOpenChange: () => {},
		}),
	);
	const shimmer = container.querySelector(".lo-intent-shimmer");
	assert.equal(
		shimmer?.getAttribute("aria-label"),
		null,
		"bare IntentShimmer span never carries aria-label",
	);
	const button = container.querySelector("button[aria-expanded]");
	assert.equal(
		button?.getAttribute("aria-label"),
		"Peer messages At least 2 messages — earlier rows are not loaded",
		"native button carries partial aria-label preserving group family",
	);
});
