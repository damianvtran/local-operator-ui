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
			'export { foldImages } from "./src/renderer/src/features/chat/canonical/trace-fold-model";',
			'export { collapsePlan } from "./src/renderer/src/features/chat/canonical/turn-collapse-model";',
			'export { MemoryRouter } from "react-router-dom";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { inlineAsks } from "./src/renderer/src/features/chat/canonical/inline-asks";',
			'export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";',
			'export { copyTextForRecord } from "./src/renderer/src/features/chat/canonical/transcript-copy";',
			'export { TurnSummary, ACTIVE_ELAPSED_REVEAL_S } from "./src/renderer/src/features/chat/components/trace/turn-summary";',
			'export { buildToolGroupHeader, dedupeIntents, normalizeIntent } from "./src/renderer/src/features/chat/components/trace/tool-group-header-model";',
			'export { IntentShimmer, SHIMMER_PERIOD_MS, PROCESS_TITLE_MINIMUM_MS, THINKING_GAP_GRACE_MS, EXIT_FADE_MS } from "./src/renderer/src/features/chat/components/trace/intent-shimmer";',
			'export { setLocale, t as translate } from "@shared/i18n";',
			'export { __resetTurnCollapseOpen } from "./src/renderer/src/shared/store/turn-collapse-open";',
			'export { __resetWatchedRuns } from "./src/renderer/src/shared/store/turn-collapse-watched";',
			'export { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";',
			'export { useCanvasStore } from "@shared/store/canvas-store";',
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
	foldImages,
	collapsePlan,
	CanonicalTranscript,
	MemoryRouter,
	inlineAsks,
	askQueueView,
	copyTextForRecord,
	TurnSummary,
	ACTIVE_ELAPSED_REVEAL_S,
	buildToolGroupHeader,
	dedupeIntents,
	normalizeIntent,
	IntentShimmer,
	SHIMMER_PERIOD_MS,
	PROCESS_TITLE_MINIMUM_MS,
	THINKING_GAP_GRACE_MS,
	EXIT_FADE_MS,
	setLocale,
	translate,
	__resetTurnCollapseOpen,
	__resetWatchedRuns,
	useCanvasStore,
	useCanonicalSessionsStore,
} = await import(bundlePath.href);
await unlink(bundlePath);

const TS = 1_760_000_000_000;
const MULTI_BUCKET_SOUP_RE = /\d+\s+reads?\s*·\s*\d+\s+shell/i;
const FAILED_RE = /\bfailed\b/i;
const PHASE_DELAY_RE = /^(?:0ms|-\d+ms)$/;
const RUNNING_SECONDS_RE = /^\d+s$/;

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
		intents: [],
		activeTool: null,
		actionCount: 2,
	});
	assert.equal(thinkingGap.kind, "thinking-gap");
	assert.equal(thinkingGap.text, "Thinking");

	// Earlier settled segment inside a STILL-ACTIVE turn (`active: false, turnActive: true`):
	// keeps dimmed latest intent while the turn is running (unless receipt-only or no intents).
	const midTurnSettled = buildToolGroupHeader({
		active: false,
		turnActive: true,
		intents: [
			"Verifying recovered review verdict",
			"Checking recorded approval status",
		],
		actionCount: 2,
		durationS: 12,
	});
	assert.equal(midTurnSettled.kind, "intent");
	assert.equal(midTurnSettled.text, "Checking recorded approval status");
	assert.ok(
		midTurnSettled.tooltip?.includes("Verifying recovered review verdict"),
	);

	// Completed turn (`active: false, turnActive: false`): NEVER present-participle intent,
	// always clear past tense (`Worked for <duration>`) while tooltip preserves intents.
	const oneIntentSettled = buildToolGroupHeader({
		active: false,
		turnActive: false,
		intents: ["Checking Anthropic IPO reporting"],
		actionCount: 1,
		durationS: 12,
	});
	assert.equal(oneIntentSettled.kind, "summary");
	assert.equal(oneIntentSettled.text, "Worked for 12s");
	assert.ok(
		oneIntentSettled.tooltip?.includes("Checking Anthropic IPO reporting"),
		"tooltip preserves normalized intent on settled bar",
	);

	// Sub-second duration never prints "Worked for 0s" (clamps cleanly to "Worked for 1s")
	const subSecondSettled = buildToolGroupHeader({
		active: false,
		turnActive: false,
		intents: ["Checking config"],
		actionCount: 1,
		durationS: 0.4,
	});
	assert.equal(subSecondSettled.text, "Worked for 1s");

	// Completed turn with 8 unique intents -> "Worked for 1m30s", tooltip lists 6 + "+2 more"
	const eightIntents = Array.from(
		{ length: 8 },
		(_, i) => `Step intent ${i + 1}`,
	);
	const manyIntents = buildToolGroupHeader({
		active: false,
		turnActive: false,
		intents: eightIntents,
		actionCount: 8,
		durationS: 90,
	});
	assert.equal(manyIntents.text, "Worked for 1m30s");
	assert.ok(manyIntents.tooltip?.includes("Step intent 1"));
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

	// Settled without duration (e.g. legacy/sub-1s): past-tense proseSummary if complete,
	// "Worked · N+ steps" if partial, while preserving chronological intents in tooltip.
	const proseOnly = buildToolGroupHeader({
		active: false,
		intents: ["Reading auth config"],
		actionCount: 4,
		durationS: null,
		partial: false,
		proseSummary: "Explored 4 files",
	});
	assert.equal(proseOnly.text, "Explored 4 files");
	assert.ok(proseOnly.tooltip?.includes("Reading auth config"));

	const partialHeadCut = buildToolGroupHeader({
		active: false,
		intents: ["Reading auth config"],
		actionCount: 4,
		durationS: null,
		partial: true,
		proseSummary: "Explored 4 files",
	});
	assert.equal(partialHeadCut.text, "Worked · 4+ steps");
	assert.ok(partialHeadCut.tooltip?.includes("Reading auth config"));

	const stepsFallback = buildToolGroupHeader({
		active: false,
		intents: ["Inspecting logs"],
		actionCount: 3,
		durationS: null,
		partial: false,
		proseSummary: null,
	});
	assert.equal(stepsFallback.text, "Worked · 3 steps");
	assert.ok(stepsFallback.tooltip?.includes("Inspecting logs"));

	// Receipt-only single peer -> Message from <name> (even inside active turn)
	const singlePeer = buildToolGroupHeader({
		active: false,
		turnActive: true,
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

test("a cold inter-tool gap uses the most recent intent; repeated intents stay deduped only in the tooltip", () => {
	const activity = {
		active: true,
		intents: ["Reading config", "Running checks", "Reading config"],
		actionCount: 3,
	};
	const gap = buildToolGroupHeader(activity);
	assert.equal(gap.text, "Reading config");
	assert.equal(gap.kind, "intent");
	assert.equal(
		gap.tooltip.split("\n").filter((line) => line === gap.text).length,
		1,
	);
	assert.equal(
		buildToolGroupHeader({ ...activity, active: false, turnActive: true }).text,
		"Reading config",
	);
	const next = buildToolGroupHeader({
		...activity,
		activeTool: {
			phase: "running",
			toolName: "bash",
			intent: "Comparing reports",
			summary: "",
			op: "",
		},
	});
	assert.equal(next.text, "Comparing reports");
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
	const liveTs = Date.now();
	let state = {
		...EMPTY_TRANSCRIPT,
		records: [makeUser("u-life", "Verify schema and tests", liveTs)],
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
		liveTs + 100,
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
		bar0.querySelector("[data-segment-elapsed]"),
		null,
		"elapsed clock stays hidden under 10s",
	);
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
		liveTs + 200,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_1",
			tool_name: "read",
			args: { path: "schema.ts" },
			started_at_epoch: (liveTs + 250) / 1000,
		},
		liveTs + 250,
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
		liveTs + 500,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call_2",
			tool_name: "bash",
			intent: "Running tests",
			args: { command: "pnpm test" },
			started_at_epoch: (liveTs + 600) / 1000,
		},
		liveTs + 600,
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
		liveTs + 900,
	);

	// Step 3: empty message_start (text: "") keeps bar active and mounted
	const emptyStream = makeAssistant("a-life", "", {
		streaming: true,
		stopReason: null,
		ts: liveTs + 950,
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
	// while the turn is still streaming (`turnActive: true`), keeping dimmed latest intent.
	const streamingAnswer = makeAssistant("a-life", "All checks passed.", {
		streaming: true,
		stopReason: null,
		ts: liveTs + 1_000,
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
	assert.equal(bar0.textContent?.trim(), "Running tests");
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

	// Step 5: answer settles and next user turn starts -> bar0 NEVER remounts,
	// switches cleanly to past-tense "Worked for 1s", carries no clock timestamp,
	// and the settled final answer carries its own `data-stamp="answer"`.
	const settledAnswer = makeAssistant("a-life", "All checks passed.", {
		streaming: false,
		stopReason: "stop",
		ts: liveTs + 1_200,
	});
	const nextUser = makeUser("u-life-2", "Next question", liveTs + 2_000);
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
	assert.equal(
		bar0.textContent?.trim(),
		"Worked for 2s",
		"settled completed turn switches from present-participle intent to past tense",
	);
	assert.equal(
		bar0.querySelector('time[data-stamp="answer"]'),
		null,
		"collapsed tool group bar carries no wall-clock timestamp",
	);
	assert.ok(
		container
			.querySelector('[data-record-id="a-life"]')
			?.querySelector('time[data-stamp="answer"]'),
		"final settled agent answer carries its own timestamp",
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
	const liveTailNow = Date.now();
	const withLiveTail = [
		...settledRecords,
		makeTool("hc-live", {
			toolName: "bash",
			phase: "running",
			intent: "Checking deploy status",
			args: { command: "kubectl get pods" },
			durationS: null,
			startedAt: liveTailNow - 2_000,
			endedAt: null,
			ts: liveTailNow - 2_000,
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
		summary.textContent?.trim(),
		"Worked for 4s",
		"settled 10-tool bar displays past-tense duration summary without clock timestamp",
	);
	assert.equal(
		summary.querySelector('time[data-stamp="answer"]'),
		null,
		"tool group bar carries no wall-clock timestamp",
	);
	assert.ok(
		container
			.querySelector('[data-record-id="a-flat"]')
			?.querySelector('time[data-stamp="answer"]'),
		"final agent message carries the answer timestamp",
	);
	const tooltipHolder = summary.querySelector("[title]");
	assert.ok(
		tooltipHolder?.getAttribute("title")?.includes("Inspecting file 1"),
		"hover tooltip preserves chronological intents",
	);
	assert.ok(
		tooltipHolder?.getAttribute("title")?.includes("+4 more"),
		"hover tooltip summarizes overflow intents cleanly",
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
	const step = flatTools[0].querySelector(
		'[data-calm-receipt] button[aria-expanded="false"]',
	);
	assert.ok(step.textContent.includes("Inspecting file 1"));
	assert.ok(!step.textContent.includes("src/flat-0.ts"));
	assert.ok(!step.querySelector(".font-mono"));
	assert.ok(step.querySelector(".lucide-chevron-right"));
	await act(async () => step.click());
	assert.equal(trigger.getAttribute("aria-expanded"), "true");
	assert.ok(flatTools[0].textContent.includes("src/flat-0.ts"));
	assert.ok(flatTools[0].textContent.includes("0.4s"));
	assert.ok(flatTools[0].textContent.includes("ok"));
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
		"Worked for 3s",
		"settled answerless turn switches to past-tense summary instead of Thinking or -ing",
	);
	assert.ok(
		barEl
			.querySelector("[title]")
			?.getAttribute("title")
			?.includes("Checking cluster health"),
		"hover tooltip preserves the normalized intent",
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

test("8. D1 + R1-M2: TurnSummary full-row trigger preserves DOM identity, focus, and 200ms exit cross-fade on settle", async (t) => {
	const makeSummary = (active) =>
		h(TurnSummary, {
			recordIds: ["u1", "t1", "a1"],
			segmentIds: ["t1"],
			anchorRecordId: "t1",
			durationS: active ? null : 12,
			actionCount: 1,
			active,
			turnActive: active,
			activeStartedAtMs: active ? Date.now() - 2_000 : null,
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
			open: false,
			onOpenChange: () => {},
		});

	const { container, render } = await mountComponent(t, makeSummary(true));
	const buttonBefore = container.querySelector("button[aria-expanded]");
	const shimmerBefore = container.querySelector(".lo-intent-shimmer");
	assert.equal(buttonBefore !== null, true);
	assert.equal(shimmerBefore !== null, true);
	assert.equal(
		buttonBefore.className.includes("min-h-8"),
		true,
		"full-row trigger uses comfortable 32px height (min-h-8)",
	);
	assert.equal(
		buttonBefore.className.includes("w-[calc(100%+1rem)]"),
		true,
		"full-row trigger spans the full row width",
	);
	assert.equal(
		buttonBefore.className.includes("w-fit"),
		false,
		"full-row trigger never shrinks to tight w-fit pill",
	);
	assert.equal(
		container.querySelector("time"),
		null,
		"TurnSummary never renders a wall-clock timestamp",
	);
	buttonBefore.focus();
	assert.equal(
		document.activeElement === buttonBefore,
		true,
		"keyboard focus sits on the disclosure button before settle",
	);

	// Transition active -> settled in the same commit.
	await render(makeSummary(false));
	const buttonAfter = container.querySelector("button[aria-expanded]");
	const shimmerAfter = container.querySelector(".lo-intent-shimmer");
	assert.equal(
		buttonAfter === buttonBefore,
		true,
		"settling never unmounts/remounts the disclosure button",
	);
	assert.equal(
		shimmerAfter === shimmerBefore,
		true,
		"settling never unmounts/remounts IntentShimmer",
	);
	assert.equal(
		document.activeElement === buttonBefore,
		true,
		"keyboard focus stays on the disclosure button across settle",
	);
	assert.equal(
		shimmerAfter.textContent,
		"Worked for 12s",
		"settled bar transitions immediately to past-tense summary",
	);
	assert.equal(
		container.querySelector("time"),
		null,
		"settled TurnSummary still carries zero wall-clock timestamps",
	);

	// 40ms after settle, the 200ms exit cross-fade is still running (`data-run="true"`).
	await waitMs(40);
	const waveMidExit = container.querySelector(".lo-intent-shimmer-wave");
	assert.equal(
		waveMidExit?.getAttribute("data-run"),
		"true",
		"200ms exit cross-fade stays alive across settle",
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

test("ask cards replace with one public durable answer outside the tool fold", async (t) => {
	const sessionId = "inline-fixture";
	const ask = {
		ask_id: "ask-multi",
		questions: [
			{ id: "checks", question: "Which checks?" },
			{ id: "fixture_key", question: "What test key?", secret: true },
			{ id: "optional", question: "Any other requests?" },
		],
	};
	const cells = {
		checks: ["Smoke", "Integration"],
		fixture_key: ["raw-not-for-transcript"],
	};
	const user = {
		id: "u-ask",
		type: "message",
		ts: TS / 1000,
		payload: { role: "user", content: "Check the staging build" },
	};
	const page = (entries) =>
		applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries,
			has_more: false,
			cursor_missing: false,
		});
	const durable = page([
		user,
		{
			id: "receipt-ask-multi",
			type: "message",
			ts: TS / 1000 + 30,
			payload: {
				kind: "custom",
				custom_type: "ask_response",
				details: {
					ask_id: ask.ask_id,
					status: "answered",
					questions: ask.questions,
					answers: cells,
				},
			},
		},
		{
			id: "a-after-ask",
			type: "message",
			ts: TS / 1000 + 60,
			payload: { role: "assistant", content: "The staging build passed." },
		},
	]);
	const record = durable.records.find((r) => r.kind === "ask_response");
	assert.deepEqual(record.answers.fixture_key, ["[FIXTURE_KEY]"]);
	assert.equal(
		copyTextForRecord(record).includes("raw-not-for-transcript"),
		false,
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	t.after(() => client.clear());
	const props = (askStatus, transcript, key = "live", route = sessionId) =>
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				key,
				transcript,
				inlineAskFeed: {
					sessionId: route,
					items: inlineAsks(
						sessionId,
						askQueueView({ asks: askStatus ? [{ ...ask, ...askStatus }] : [] })
							.rows,
					),
					onAnswer: () => {},
				},
				gate: null,
				status: "live",
				containerRef: { current: null },
				isSmallView: false,
				onLoadOlder: async () => true,
				onReconnect: () => {},
			}),
		);
	const { container, render } = await mountComponent(
		t,
		props({ status: "open" }, page([user])),
	);
	assert.equal(
		container.querySelector("[data-inline-ask] button").textContent,
		"Answer",
	);
	const open = container.querySelector("[data-inline-ask]");
	const assertGroupedRows = (card, group, stage) => {
		assert.ok(
			card.matches(".rounded-lg.border.border-hairline"),
			`${stage}: shared outer border and radius`,
		);
		// Inset the content, not the card, so the rules can span its full width.
		assert.ok(!card.matches(".px-3, .py-3"), `${stage}: no outer inset`);
		const header = card.firstElementChild;
		assert.equal(
			header?.textContent,
			`${ask.questions.length} questions`,
			`${stage}: question-count header`,
		);
		assert.ok(
			header.matches(".border-b.border-hairline.px-3.py-2"),
			`${stage}: padded header with a bottom rule`,
		);
		assert.ok(
			header.querySelector(':scope > svg[aria-hidden="true"]'),
			`${stage}: decorative header icon`,
		);
		assert.ok(
			group?.matches(".divide-y.divide-hairline"),
			`${stage}: dividers belong to the question group`,
		);
		const rows = [...group.children];
		assert.equal(rows.length, ask.questions.length, `${stage}: direct rows`);
		for (const row of rows) {
			assert.ok(row.matches(".px-3.py-2"), `${stage}: padded question row`);
			assert.ok(
				!row.matches(".divide-y") && !row.querySelector(":scope > .divide-y"),
				`${stage}: no divider inside a question row`,
			);
		}
		return rows;
	};
	const pendingRows = assertGroupedRows(
		open,
		open.querySelector(":scope > div[id]"),
		"pending",
	);
	const questionStyle = pendingRows[0].querySelector("p").className;
	const assertAnswer = (stage) => {
		const receipts = [...container.querySelectorAll("[data-ask-receipt]")];
		assert.equal(receipts.length, 1, `${stage}: one visible receipt`);
		const [card] = receipts;
		assert.equal(card.closest("[data-turn-summary]"), null, stage);
		assert.equal(card.querySelector("button"), null, stage);
		const rows = assertGroupedRows(
			card,
			card.querySelector(":scope > div > dl"),
			stage,
		);
		for (const row of rows) {
			assert.deepEqual(
				[...row.children].map((el) => el.localName),
				["dt", "dd"],
				`${stage}: question and answer share one row`,
			);
		}
		const questions = [...card.querySelectorAll("dt")];
		assert.deepEqual(
			questions.map((el) => el.textContent),
			ask.questions.map((q) => q.question),
			stage,
		);
		assert.ok(
			questions.every((el) => el.className === questionStyle),
			`${stage}: question treatment stays the same`,
		);
		assert.deepEqual(
			[...card.querySelectorAll("dd")].map((el) => el.textContent),
			["Smoke, Integration", "[FIXTURE_KEY]", "No answer given"],
			stage,
		);
		assert.equal(
			container.textContent.includes("raw-not-for-transcript"),
			false,
			stage,
		);
	};
	const accepted = { status: "answered", delivered: false, answers: cells };
	const delivered = { ...accepted, delivered: true };
	await render(props(accepted, page([user])));
	await t.test("queue acknowledgement", () => assertAnswer("acknowledged"));
	await render(props(delivered, page([user])));
	await t.test("delivery before history is painted", () =>
		assertAnswer("delivered"),
	);
	await render(props(delivered, durable));
	await t.test("completed turn with both feeds present", () =>
		assertAnswer("completed"),
	);
	await render(props(null, durable, "reloaded"));
	await t.test("reloaded from history without the queue", () =>
		assertAnswer("reloaded"),
	);
	await render(props(delivered, page([user]), "cold"));
	assert.equal(
		container.querySelector("[data-ask-receipt]"),
		null,
		"cold historical deliveries are not moved to the tail",
	);
	await render(props({ status: "open" }, page([user]), "cold"));
	await render(props(delivered, { ...page([user]), viewEpoch: 1 }, "cold"));
	assert.equal(
		container.querySelector("[data-ask-receipt]"),
		null,
		"an epoch reset drops prior ownership",
	);
	await render(props({ status: "open" }, page([user]), "cold"));
	await render(props(delivered, page([user]), "cold", "another-session"));
	assert.equal(
		container.querySelector("[data-ask-receipt]"),
		null,
		"a stale feed cannot cross a route switch",
	);
});

test("12. Live elapsed working clock: hidden <10s, reveals 1m 9s at >=10s, hides on settle, never resets across tools, and leaks zero timers", async (t) => {
	assert.equal(ACTIVE_ELAPSED_REVEAL_S, 10);
	assert.equal(SHIMMER_PERIOD_MS, 1500);

	// Track active setInterval handles to prove zero timer leak on settle/unmount.
	const origSetInterval = globalThis.setInterval;
	const origClearInterval = globalThis.clearInterval;
	const liveIntervals = new Set();
	globalThis.setInterval = (...args) => {
		const id = origSetInterval(...args);
		liveIntervals.add(id);
		return id;
	};
	globalThis.clearInterval = (id) => {
		liveIntervals.delete(id);
		return origClearInterval(id);
	};
	t.after(() => {
		globalThis.setInterval = origSetInterval;
		globalThis.clearInterval = origClearInterval;
	});

	const now = Date.now();
	const makeElapsedBar = (active, activeStartedAtMs) =>
		h(TurnSummary, {
			recordIds: ["u-el", "tool:e1"],
			segmentIds: ["tool:e1"],
			anchorRecordId: "tool:e1",
			durationS: active ? null : 69,
			actionCount: 2,
			active,
			turnActive: active,
			activeStartedAtMs,
			intents: ["Diagnosing shimmer contrast gap across all 59 themes"],
			activeTool: active
				? {
						toolName: "bash",
						intent: "Diagnosing shimmer contrast gap across all 59 themes",
						phase: "running",
						summary: "pnpm check-themes",
						op: "",
					}
				: null,
			open: false,
			onOpenChange: () => {},
		});

	// (a) Under 10s -> elapsed span omitted, 1Hz timer running
	const { container, render } = await mountComponent(
		t,
		makeElapsedBar(true, now - 4_000),
	);
	assert.equal(
		container.querySelector("[data-segment-elapsed]"),
		null,
		"elapsed clock is hidden below 10s threshold",
	);
	assert.equal(liveIntervals.size, 1, "one 1Hz interval active while running");

	// The 10s reveal and later ticks extend the existing wave, not a new animation.
	const header = container.querySelector(".lo-intent-shimmer");
	const wave = header.querySelector(".lo-intent-shimmer-wave");
	const phase = header.style.getPropertyValue("--lo-shimmer-phase");
	for (const [seconds, label] of [
		[69, "1m 9s"],
		[70, "1m 10s"],
	]) {
		await render(makeElapsedBar(true, now - seconds * 1000));
		const elapsedEl = header.querySelector("[data-segment-elapsed]");
		assert.equal(elapsedEl.textContent, label);
		assert.equal(
			wave.querySelector("[data-text].tabular-nums").dataset.text,
			label,
		);
		assert.equal(wave.dataset.chevron, "forward");
		assert.equal(header.querySelector(".lo-intent-shimmer-wave"), wave);
		assert.equal(header.style.getPropertyValue("--lo-shimmer-phase"), phase);
		assert.equal(
			header.textContent.split(label).length,
			2,
			"clock appears only once in readable text",
		);
		assert.equal(
			header.querySelectorAll("svg").length,
			1,
			"one actual disclosure glyph",
		);
	}

	// (c) Settling hides elapsed clock immediately and clears interval (zero timers)
	await render(makeElapsedBar(false, null));
	assert.equal(
		container.querySelector("[data-segment-elapsed]"),
		null,
		"elapsed clock disappears on settle",
	);
	assert.equal(
		liveIntervals.size,
		0,
		"zero intervals remain active once settled",
	);
	assert.equal(
		container.querySelector(".lo-intent-shimmer")?.textContent,
		"Worked for 1m9s",
	);

	// (d) Honest start anchor in turn-collapse-model via REAL reducer sequences:
	// never resets to 0s when tool #1 ends (`startedAt` cleared to null on
	// `tool_execution_end`) and tool #2 starts, OR after durable `applyHistoryPage`
	// reload + live tool #2.
	const anchorT1 = Math.floor((now - 69_000) / 1000) * 1000;
	const endT1 = anchorT1 + 5_000;
	const anchorT2 = Math.floor((now - 3_000) / 1000) * 1000;
	let liveState = EMPTY_TRANSCRIPT;
	liveState = applyEvent(
		liveState,
		{
			type: "message_start",
			message: {
				id: "u-multi-live",
				role: "user",
				content: [{ type: "text", text: "Check themes" }],
			},
		},
		anchorT1 - 1_000,
	);
	liveState = applyEvent(
		liveState,
		{
			type: "tool_execution_start",
			tool_call_id: "m1",
			tool_name: "read",
			intent: "Reading theme definitions",
			args: { path: "themes.ts" },
			started_at_epoch: anchorT1 / 1000,
		},
		anchorT1,
	);
	liveState = applyEvent(
		liveState,
		{
			type: "tool_execution_end",
			tool_call_id: "m1",
			tool_name: "read",
			result: {
				content: [{ type: "text", text: "ok" }],
				details: { duration_s: 5 },
			},
			duration_s: 5,
			is_error: false,
		},
		endT1,
	);
	liveState = applyEvent(
		liveState,
		{
			type: "tool_execution_start",
			tool_call_id: "m2",
			tool_name: "bash",
			intent: "Measuring contrast ratios",
			args: { command: "pnpm check-themes" },
			started_at_epoch: anchorT2 / 1000,
		},
		anchorT2,
	);
	const m1AfterEnd = liveState.records.find((r) => r.id === "tool:m1");
	assert.equal(
		m1AfterEnd?.startedAt,
		null,
		"sanity check: real reducer clears startedAt on tool_execution_end",
	);
	const livePlan = collapsePlan(buildRows(liveState.records, []), {
		live: true,
	});
	const liveSeg = livePlan.runs[0]?.segments[0];
	assert.equal(liveSeg?.active, true);
	assert.equal(liveSeg?.turnActive, true);
	assert.equal(
		liveSeg?.facts.activeStartedAtMs,
		anchorT1,
		"live sequence: activeStartedAtMs stays anchored to tool #1 start after tool #2 starts",
	);

	// Durable reload + live tool #2 (`applyHistoryPage` entries carry Unix seconds and
	// project done tool rows with startedAt: null, endedAt: null)
	let durableState = applyHistoryPage(
		EMPTY_TRANSCRIPT,
		{
			entries: [
				{
					id: "u-dur",
					ts: (anchorT1 - 1_000) / 1000,
					type: "message",
					payload: { role: "user", content: "Check themes" },
				},
				{
					id: "a-dur-calls",
					ts: anchorT1 / 1000,
					type: "message",
					payload: {
						role: "assistant",
						content: "",
						tool_calls: [
							{
								id: "d1",
								name: "read",
								arguments: {
									path: "themes.ts",
									i: "Reading theme definitions",
								},
							},
						],
					},
				},
				{
					id: "r-dur-1",
					ts: endT1 / 1000,
					type: "message",
					payload: {
						role: "tool",
						tool_call_id: "d1",
						tool_name: "read",
						content: [{ type: "text", text: "ok" }],
						provider_payload: { duration_s: 5 },
					},
				},
			],
			has_more: false,
			cursor_missing: false,
		},
		{ authoritative: true },
	);
	durableState = applyEvent(
		durableState,
		{
			type: "tool_execution_start",
			tool_call_id: "d2",
			tool_name: "bash",
			intent: "Measuring contrast ratios",
			args: { command: "pnpm check-themes" },
			started_at_epoch: anchorT2 / 1000,
		},
		anchorT2,
	);
	const d1Record = durableState.records.find((r) => r.id === "tool:d1");
	assert.equal(d1Record?.startedAt, null);
	assert.equal(d1Record?.endedAt, null);
	const durablePlan = collapsePlan(buildRows(durableState.records, []), {
		live: true,
	});
	const durableSeg = durablePlan.runs[0]?.segments[0];
	assert.equal(
		durableSeg?.facts.activeStartedAtMs,
		anchorT1,
		"durable history + live tool #2: activeStartedAtMs derives tool #1 start from ts - durationS and never resets to tool #2",
	);
});

test("13. Active turn earlier segment keeps dimmed latest intent; completed turn switches every bar to past tense", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const liveNow = Date.now();
	// In-flight turn split by visible mid-turn assistant narration:
	// - earlier segment (tool:early) is settled (`active: false`) inside an active turn (`turnActive: true`)
	// - tail segment (tool:tail) is actively running (`active: true, turnActive: true`)
	const inFlightRecords = [
		makeUser("u-split", "Verify approval and run build", liveNow - 20_000),
		makeTool("early", {
			phase: "done",
			intent: "Verifying recovered review verdict",
			durationS: 4,
			startedAt: liveNow - 18_000,
			endedAt: liveNow - 14_000,
			ts: liveNow - 18_000,
		}),
		makeAssistant(
			"mid-split-note",
			"Review verdict verified; checking approval status next.",
			{
				callsTools: true,
				stopReason: "toolUse",
				ts: liveNow - 10_000,
			},
		),
		makeTool("tail", {
			phase: "running",
			intent: "Checking recorded approval status",
			durationS: null,
			startedAt: liveNow - 2_000,
			endedAt: null,
			ts: liveNow - 2_000,
		}),
	];
	const finishedRecords = [
		...inFlightRecords.slice(0, 3),
		makeTool("tail", {
			phase: "done",
			intent: "Checking recorded approval status",
			durationS: 6,
			startedAt: liveNow - 2_000,
			endedAt: liveNow + 4_000,
			ts: liveNow - 2_000,
		}),
		makeAssistant("a-split", "Approval verified and build passed.", {
			ts: liveNow + 5_000,
		}),
	];
	const renderFor = (records, waiting) =>
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-split-tense", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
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
		renderFor(inFlightRecords, true),
	);
	const barsInFlight = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(barsInFlight.length, 2);
	assert.equal(
		barsInFlight[0].getAttribute("data-segment-active"),
		null,
		"earlier segment inside active turn does not shimmer",
	);
	assert.equal(
		barsInFlight[0].querySelector("[data-segment-elapsed]"),
		null,
		"earlier segment inside active turn shows no live elapsed clock",
	);
	assert.equal(
		barsInFlight[0].textContent?.trim(),
		"Verifying recovered review verdict",
		"earlier segment inside still-active turn keeps dimmed latest intent",
	);
	assert.equal(
		barsInFlight[1].getAttribute("data-segment-active"),
		"true",
		"live tail segment shimmers",
	);
	assert.equal(
		barsInFlight[1].textContent?.trim(),
		"Checking recorded approval status",
	);

	// Once the turn finishes, BOTH bars switch cleanly to past tense, neither carries
	// a wall-clock timestamp, and the final answer carries the answer timestamp.
	await render(renderFor(finishedRecords, false));
	const barsDone = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(barsDone.length, 2);
	assert.equal(barsDone[0].textContent?.trim(), "Worked for 4s");
	assert.equal(barsDone[1].textContent?.trim(), "Worked for 6s");
	assert.equal(
		container.querySelectorAll('[data-turn-summary] time[data-stamp="answer"]')
			.length,
		0,
		"zero wall-clock timestamps on any condensed tool group bar",
	);
	assert.ok(
		container
			.querySelector('[data-record-id="a-split"]')
			?.querySelector('time[data-stamp="answer"]'),
		"closing final agent message carries its own answer timestamp",
	);
});

test("14. Failed/error/stopped/never-sent tool calls roll up inside one tool group without splitting (including after internal receipts)", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const liveNow = Date.now();
	// Internal receipt (peer message) followed by alternating OK and failed/stopped/never-sent
	// tool calls: every tool call MUST roll up into ONE tool group rather than popping out
	// in red and splitting the group.
	const records = [
		makeUser("u-err", "Start run", liveNow - 30_000),
		makeAssistant("a-err-0", "Handing off to review.", {
			ts: liveNow - 28_000,
		}),
		{
			kind: "peer",
			id: "peer-err-1",
			ts: liveNow - 25_000,
			body: "Review started.",
			sender: {
				pid: "",
				conversationName: "reviewer",
				cwd: "",
				sessionId: "",
				modelLabel: "",
			},
		},
		makeTool("e-ok-1", {
			phase: "done",
			intent: "Reading config",
			durationS: 1,
			startedAt: liveNow - 24_000,
			endedAt: liveNow - 23_000,
			ts: liveNow - 24_000,
		}),
		makeTool("e-fail-1", {
			phase: "done",
			toolName: "bash",
			intent: "Running first check",
			args: { command: "pnpm lint" },
			isError: true,
			durationS: 2,
			startedAt: liveNow - 22_000,
			endedAt: liveNow - 20_000,
			ts: liveNow - 22_000,
		}),
		makeTool("e-stopped-1", {
			phase: "done",
			toolName: "bash",
			intent: "Retrying check",
			args: { command: "pnpm lint" },
			stopped: true,
			durationS: 1,
			startedAt: liveNow - 19_000,
			endedAt: liveNow - 18_000,
			ts: liveNow - 19_000,
		}),
		makeTool("e-neversent-1", {
			phase: "done",
			toolName: "edit",
			intent: "Updating patch",
			neverSent: true,
			notRunReason: "Invalid arguments",
			durationS: null,
			startedAt: null,
			endedAt: null,
			ts: liveNow - 17_000,
		}),
		makeTool("e-live-1", {
			phase: "running",
			toolName: "bash",
			intent: "Tightening final checks",
			args: { command: "pnpm test" },
			durationS: null,
			startedAt: liveNow - 2_000,
			endedAt: null,
			ts: liveNow - 2_000,
		}),
	];

	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-err-rollup", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
				},
				gate: null,
				waiting: true,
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
	const bars = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(
		bars.length,
		1,
		"failed/stopped/never-sent tools roll up into ONE tool group instead of splitting it",
	);
	assert.equal(
		container.querySelector('[data-record-id="tool:e-fail-1"]'),
		null,
		"failed tool does not pop out inline while group is collapsed",
	);
	// Expanding the single bar reveals the failed tool row inside it
	const trigger = bars[0].querySelector("button[aria-expanded]");
	await act(async () => {
		trigger.click();
	});
	assert.ok(
		bars[0].querySelector('[data-record-id="tool:e-fail-1"]'),
		"failed tool remains inspectable inside the expanded tool group",
	);
	assert.ok(
		bars[0].querySelector('[data-record-id="tool:e-neversent-1"]'),
		"never-sent tool remains inspectable inside the expanded tool group",
	);
});

test("15. Between-call assistant prose stays visible and splits tool groups while empty tool-only assistant rows merge", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	// Turn with:
	// - empty tool-call-only assistant row between t1 and t2 -> MUST merge into ONE group
	// - paintable mid-turn narration (`callsTools: true`, non-empty text) -> MUST stay visible and split groups
	// - t3 running/settled after narration -> own tool group
	// - final closing answer -> carries `<time data-stamp="answer">`, while mid-turn narration does NOT.
	const records = [
		makeUser("u-nar", "Ship the release", TS),
		makeTool("nar-t1", {
			phase: "done",
			toolName: "read",
			intent: "Reading delivery guide",
			durationS: 2,
			startedAt: TS + 100,
			endedAt: TS + 2_100,
			ts: TS + 100,
		}),
		makeAssistant("nar-empty", "", {
			callsTools: true,
			stopReason: "toolUse",
			ts: TS + 2_200,
		}),
		makeTool("nar-t2", {
			phase: "done",
			toolName: "read",
			intent: "Checking project rules",
			durationS: 3,
			startedAt: TS + 2_300,
			endedAt: TS + 5_300,
			ts: TS + 2_300,
		}),
		makeAssistant(
			"nar-mid",
			"Investigation is far enough along to brief the coder.",
			{
				callsTools: true,
				stopReason: "toolUse",
				ts: TS + 5_500,
			},
		),
		makeTool("nar-t3", {
			phase: "done",
			toolName: "bash",
			intent: "Running verification checks",
			durationS: 4,
			startedAt: TS + 5_600,
			endedAt: TS + 9_600,
			ts: TS + 5_600,
		}),
		makeAssistant("nar-final", "Release verified and ready.", {
			callsTools: false,
			stopReason: "stop",
			ts: TS + 10_000,
		}),
	];

	for (const mode of ["by-turn", "by-response"]) {
		const plan = collapsePlan(buildRows(records, []), { live: false, mode });
		assert.equal(plan.runs.length, 1);
		assert.equal(
			plan.runs[0].segments.length,
			2,
			`${mode}: empty assistant merges t1+t2, paintable narration splits t3 into second bar`,
		);
		assert.deepEqual(
			plan.runs[0].segments[0].segmentIds,
			["tool:nar-t1", "tool:nar-t2"],
			`${mode}: consecutive tools separated only by empty assistant row stay in ONE bar`,
		);
		assert.deepEqual(
			plan.runs[0].segments[1].segmentIds,
			["tool:nar-t3"],
			`${mode}: tool after paintable narration gets its own bar`,
		);
		assert.equal(
			plan.runs[0].answerId,
			"nar-final",
			`${mode}: only the closing answer is elected`,
		);
	}

	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-nar-split", cwd: "/tmp", epoch: 1 },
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
	const bars = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(
		bars.length,
		2,
		"mounted transcript splits into two bars around mid-turn narration",
	);
	const midRow = container.querySelector('[data-record-id="nar-mid"]');
	assert.ok(midRow, "mid-turn assistant narration renders visibly inline");
	assert.equal(
		midRow.querySelector('time[data-stamp="answer"]'),
		null,
		"mid-turn callsTools narration carries NO final-answer timestamp",
	);
	const finalRow = container.querySelector('[data-record-id="nar-final"]');
	assert.ok(
		finalRow?.querySelector('time[data-stamp="answer"]'),
		"true closing answer carries the final-answer timestamp",
	);
});

test("16. Picture-only read calls in receipt episodes roll into ONE tool group with FoldMedia collage while generate_image/video stay inline", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const liveNow = Date.now();
	const readImg = {
		id: "img-read-1",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		mimeType: "image/png",
		kind: "image",
	};
	const records = [
		makeUser("u-img", "Inspect screenshots", liveNow - 20_000),
		makeAssistant("a-img-0", "Initial review posted.", {
			ts: liveNow - 18_000,
		}),
		{
			kind: "peer",
			id: "peer-img-1",
			ts: liveNow - 15_000,
			body: "Uploaded two screenshots.",
			sender: {
				pid: "",
				conversationName: "designer",
				cwd: "",
				sessionId: "",
				modelLabel: "",
			},
		},
		makeTool("img-read-call", {
			phase: "done",
			toolName: "read",
			intent: "Inspecting dark screenshot",
			args: { path: "~/.local-operator/attachments/dea93.bin" },
			images: [readImg],
			durationS: 1,
			startedAt: liveNow - 14_000,
			endedAt: liveNow - 13_000,
			ts: liveNow - 14_000,
		}),
		makeTool("img-next-call", {
			phase: "running",
			toolName: "bash",
			intent: "Checking theme tokens",
			args: { command: "pnpm check-themes" },
			durationS: null,
			startedAt: liveNow - 3_000,
			endedAt: null,
			ts: liveNow - 3_000,
		}),
	];

	const plan = collapsePlan(buildRows(records, []), { live: true });
	const segments = plan.runs.flatMap((r) => r.segments);
	assert.equal(
		segments.length,
		1,
		"peer receipt + image read + live bash stay in ONE tool group",
	);
	assert.equal(
		foldImages(segments[0].rows).length,
		1,
		"foldImages collects the picture read attachment for FoldMedia",
	);

	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-img-read", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
				},
				gate: null,
				waiting: true,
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
	const bars = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(bars.length, 1, "mounted receipt turn has ONE tool group bar");
	assert.equal(
		container.querySelector('[data-record-id="tool:img-read-call"]'),
		null,
		"picture-only read call does not pop out inline while collapsed",
	);
	assert.equal(
		bars[0].querySelectorAll("img").length,
		1,
		"FoldMedia renders the picture collage thumbnail beneath the active collapsed bar",
	);
	// Expanding reveals the Read call with its image inside the group.
	await act(async () => {
		bars[0].querySelector("button[aria-expanded]").click();
	});
	assert.ok(
		bars[0].querySelector('[data-record-id="tool:img-read-call"]'),
		"expanding the bar reveals the Read call inside the tool group",
	);

	// Control: generate_image and video tool calls still stay pinned inline.
	const genPlan = collapsePlan(
		buildRows(
			[
				makeUser("u-gen", "Create assets", liveNow - 20_000),
				makeAssistant("a-gen-0", "Starting asset work.", {
					ts: liveNow - 18_000,
				}),
				{
					kind: "peer",
					id: "peer-gen-1",
					ts: liveNow - 15_000,
					body: "Ready",
					sender: {
						pid: "",
						conversationName: "art",
						cwd: "",
						sessionId: "",
						modelLabel: "",
					},
				},
				makeTool("gen-img", {
					phase: "done",
					toolName: "generate_image",
					images: [readImg],
					ts: liveNow - 14_000,
				}),
				makeTool("vid-tool", {
					phase: "done",
					toolName: "bash",
					images: [
						{
							id: "vid-1",
							attachment: "vid-digest",
							data: null,
							mimeType: "video/mp4",
							kind: "video",
						},
					],
					ts: liveNow - 13_000,
				}),
				makeTool("gen-tail", {
					phase: "running",
					toolName: "read",
					ts: liveNow - 12_000,
				}),
			],
			[],
		),
		{ live: true },
	);
	const collapsedIds = new Set(
		genPlan.runs[0].segments.flatMap((s) => s.segmentIds),
	);
	assert.equal(
		collapsedIds.has("tool:gen-img"),
		false,
		"generate_image stays pinned inline",
	);
	assert.equal(
		collapsedIds.has("tool:vid-tool"),
		false,
		"video tool attachment stays pinned inline",
	);
});

test("17. Active wait tool shows explicit wait intent or clean localized 'Waiting for jobs' fallback (never Thinking or raw UUIDs)", () => {
	setLocale("en");
	// (a) Explicit model or backend-synthesized wait intent renders directly.
	for (const intent of [
		"Awaiting remaining discovery reports",
		"Waiting for scout-mobile, scout-desktop",
	]) {
		const res = buildToolGroupHeader({
			active: true,
			intents: [intent],
			activeTool: {
				toolName: "wait",
				intent,
				phase: "running",
				summary: "deadbeef1234 · 25m",
				op: "",
			},
			actionCount: 1,
		});
		assert.equal(res.text, intent);
		assert.equal(res.kind, "intent");
	}

	// (b) Missing intent (older core or composing/queued before `i`) renders
	// clean "Waiting for jobs" — NEVER "Thinking", "Preparing action", raw
	// UUIDs, or "· 25m"!
	for (const phase of ["running", "composing", "queued"]) {
		const res = buildToolGroupHeader({
			active: true,
			intents: [],
			activeTool: {
				toolName: "wait",
				intent: null,
				phase,
				summary: "deadbeef1234 · 25m",
				op: "",
			},
			actionCount: 1,
		});
		assert.equal(
			res.text,
			"Waiting for jobs",
			`wait (${phase}) without intent shows clean localized 'Waiting for jobs'`,
		);
		assert.equal(res.kind, "active-tool");
		assert.equal(res.text.includes("Thinking"), false);
		assert.equal(res.text.includes("deadbeef"), false);
		assert.equal(res.text.includes("25m"), false);
	}

	// (c) Reducer preserves `intent` and `phase: "running"` across
	// `tool_execution_update` (`details: { waiting_on: 2 }`).
	let state = EMPTY_TRANSCRIPT;
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "wait-1",
			tool_name: "wait",
			intent: "Waiting for scout-mobile",
			args: { job_ids: ["deadbeef1234"], wait_ms: 1_500_000 },
		},
		TS,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_update",
			tool_call_id: "wait-1",
			tool_name: "wait",
			partial_result: { details: { waiting_on: 2 } },
		},
		TS + 5_000,
	);
	const waitRow = state.records.find((r) => r.id === "tool:wait-1");
	assert.equal(waitRow?.phase, "running");
	assert.equal(waitRow?.intent, "Waiting for scout-mobile");

	const plan = collapsePlan(
		buildRows(
			[makeUser("u-wait", "Coordinate scouts", TS - 1_000), waitRow],
			[],
		),
		{ live: true },
	);
	const seg = plan.runs[0].segments[0];
	assert.equal(seg.active, true);
	assert.equal(seg.facts.activeTool?.toolName, "wait");
	assert.equal(seg.facts.activeTool?.intent, "Waiting for scout-mobile");
	const header = buildToolGroupHeader({
		active: seg.active,
		turnActive: seg.turnActive,
		intents: seg.facts.intents,
		activeTool: seg.facts.activeTool,
		actionCount: seg.facts.actions,
	});
	assert.equal(header.text, "Waiting for scout-mobile");
});

test("18. Mid-turn context compaction rolls up inside tool groups instead of splitting them, while standalone post-answer compaction stays visible", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const compactionRecord = {
		kind: "compaction",
		id: "compact-mid-1",
		ts: TS + 2_500,
		text: "Compacted earlier context.",
		tokensBefore: 120_000,
		tokensAfter: 34_000,
	};
	const records = [
		makeUser("u-cmp", "Finish audit", TS),
		makeTool("cmp-t1", {
			phase: "done",
			toolName: "read",
			intent: "Reading audit logs",
			durationS: 2,
			startedAt: TS + 100,
			endedAt: TS + 2_100,
			ts: TS + 100,
		}),
		compactionRecord,
		makeTool("cmp-t2", {
			phase: "done",
			toolName: "bash",
			intent: "Running final checks",
			durationS: 3,
			startedAt: TS + 2_600,
			endedAt: TS + 5_600,
			ts: TS + 2_600,
		}),
		makeAssistant("a-cmp", "Audit complete.", {
			callsTools: false,
			stopReason: "stop",
			ts: TS + 6_000,
		}),
	];

	const plan = collapsePlan(buildRows(records, []), { live: false });
	assert.equal(plan.runs.length, 1);
	assert.equal(
		plan.runs[0].segments.length,
		1,
		"[tool1, compaction, tool2] collapses into ONE tool group",
	);
	assert.deepEqual(
		plan.runs[0].segments[0].segmentIds,
		["tool:cmp-t1", "compact-mid-1", "tool:cmp-t2"],
		"mid-turn compaction stays inside the single tool group span",
	);

	// Mounted DOM: 1 bar, compaction hidden while collapsed and visible inside expanded rail.
	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-cmp-rollup", cwd: "/tmp", epoch: 1 },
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
	const bars = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(
		bars.length,
		1,
		"mid-turn compaction does not split rendered TurnSummary bars",
	);
	assert.equal(
		container.querySelector('[data-record-id="compact-mid-1"]'),
		null,
		"mid-turn compaction is tucked inside the collapsed bar",
	);
	await act(async () => {
		bars[0].querySelector("button[aria-expanded]").click();
	});
	assert.ok(
		bars[0].querySelector('[data-record-id="compact-mid-1"]'),
		"expanding the bar reveals the compaction row inside the expanded rail",
	);

	// Standalone post-answer `/compact` remains visible via `isStatementRow`.
	const standaloneRecords = [
		makeUser("u-cmp-post", "Summarize", TS + 10_000),
		makeTool("cmp-post-t1", {
			phase: "done",
			toolName: "read",
			intent: "Reading summary",
			durationS: 1,
			ts: TS + 10_100,
		}),
		makeAssistant("a-cmp-post", "Done.", {
			callsTools: false,
			stopReason: "stop",
			ts: TS + 12_000,
		}),
		{
			kind: "compaction",
			id: "compact-post-1",
			ts: TS + 12_500,
			text: "Manual compaction after answer.",
			tokensBefore: 90_000,
			tokensAfter: 25_000,
		},
	];
	const standalonePlan = collapsePlan(buildRows(standaloneRecords, []), {
		live: false,
	});
	const standaloneHidden = new Set(
		standalonePlan.runs[0].segments.flatMap((s) => s.segmentIds),
	);
	assert.equal(
		standaloneHidden.has("compact-post-1"),
		false,
		"standalone post-answer compaction remains visible outside the collapsed tool group",
	);
});

test("19. R3 & D1/D3: post-answer live work keeps settled pre-answer bar in past tense, and full-row button owns hover-surface + tooltip", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const liveNow = Date.now();
	const records = [
		makeUser("u-post", "Audit and hand off", liveNow - 30_000),
		makeTool("pre-t1", {
			phase: "done",
			toolName: "bash",
			intent: "Running initial audit suite",
			durationS: 12,
			startedAt: null,
			endedAt: liveNow - 16_000,
			ts: liveNow - 28_000,
		}),
		makeAssistant("a-post", "Audit passed — handing off to review.", {
			callsTools: false,
			stopReason: "stop",
			ts: liveNow - 15_000,
		}),
		{
			kind: "peer",
			id: "peer-post-1",
			ts: liveNow - 10_000,
			body: "Starting follow-up check.",
			sender: {
				pid: "",
				conversationName: "reviewer",
				cwd: "",
				sessionId: "",
				modelLabel: "",
			},
		},
		makeTool("post-t2", {
			phase: "running",
			toolName: "bash",
			intent: "Verifying post-answer checks",
			durationS: null,
			startedAt: liveNow - 3_000,
			endedAt: null,
			ts: liveNow - 3_000,
		}),
	];

	const plan = collapsePlan(buildRows(records, []), { live: true });
	assert.equal(plan.runs.length, 1);
	const [preSeg, postSeg] = plan.runs[0].segments;
	assert.equal(preSeg.active, false, "pre-answer segment is settled");
	assert.equal(
		preSeg.turnActive,
		false,
		"R3: pre-answer settled bar stays turnActive: false even when post-answer work is live in the same run",
	);
	assert.equal(postSeg.active, true, "post-answer live tail is active");
	assert.equal(
		postSeg.turnActive,
		true,
		"post-answer live tail sits in the open cycle (turnActive: true)",
	);

	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-r3-d1-d3", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
				},
				gate: null,
				waiting: true,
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
	const bars = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(bars.length, 2);
	assert.equal(
		bars[0].textContent?.trim(),
		"Worked for 12s",
		"R3: settled pre-answer bar keeps past-tense summary instead of reverting to present participle",
	);
	assert.equal(
		bars[1].textContent?.trim(),
		"Verifying post-answer checks",
		"post-answer live bar shows live intent",
	);
	// D1 & D3: native full-row <button> carries hover:bg-row-hover-surface and title tooltip directly
	const preButton = bars[0].querySelector("button[aria-expanded]");
	assert.ok(
		preButton?.className.includes("hover:bg-row-hover-surface"),
		"D1: trigger button uses canvas-calibrated hover:bg-row-hover-surface",
	);
	assert.ok(
		preButton?.getAttribute("title")?.includes("Running initial audit suite"),
		"D3: full-width trigger button directly owns the native chronological intents title tooltip",
	);
	assert.equal(
		preButton?.querySelector("span[title]"),
		null,
		"D3: tooltip is on the full-width button, not trapped on an inner shrink-wrapped span",
	);
});

test("20. Non-error hub_message rows (expectsReply, steer, or legacy absent receipt) roll into tool groups while error incidents stay pinned", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const liveNow = Date.now();
	const makeHubCustom = (id, ts, receipt) => ({
		kind: "custom",
		id,
		ts,
		customType: "hub_message",
		level: "info",
		category: null,
		provider: null,
		headline: "Message from reviewer",
		detail: null,
		text: "Message from reviewer",
		...(receipt !== undefined ? { receipt } : {}),
	});
	const records = [
		makeUser("u-hub", "Run review wave", liveNow - 30_000),
		makeAssistant("a-hub-0", "Wave 1 dispatched.", {
			callsTools: false,
			stopReason: "stop",
			ts: liveNow - 28_000,
		}),
		{
			kind: "peer",
			id: "peer-hub-0",
			ts: liveNow - 25_000,
			body: "Starting review.",
			sender: {
				pid: "",
				conversationName: "reviewer",
				cwd: "",
				sessionId: "",
				modelLabel: "",
			},
		},
		makeTool("hub-t1", {
			phase: "done",
			toolName: "read",
			intent: "Reading PR diff",
			durationS: 2,
			ts: liveNow - 24_000,
		}),
		makeHubCustom("hub-reply", liveNow - 20_000, {
			direction: "to_parent",
			expectsReply: true,
			steer: false,
		}),
		makeHubCustom("hub-steer", liveNow - 18_000, {
			direction: "to_child",
			expectsReply: false,
			steer: true,
		}),
		makeHubCustom("hub-legacy", liveNow - 16_000, undefined),
		makeTool("hub-t2", {
			phase: "running",
			toolName: "bash",
			intent: "Applying review fixes",
			durationS: null,
			startedAt: liveNow - 2_000,
			endedAt: null,
			ts: liveNow - 2_000,
		}),
	];

	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-hub-rollup", cwd: "/tmp", epoch: 1 },
				transcript: {
					...EMPTY_TRANSCRIPT,
					records,
					index: new Map(records.map((r, i) => [r.id, i])),
				},
				gate: null,
				waiting: true,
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
	const bars = [...container.querySelectorAll("[data-turn-summary]")];
	assert.equal(
		bars.length,
		1,
		"non-error hub_message rows roll into ONE unified tool group without splitting",
	);
	for (const id of ["hub-reply", "hub-steer", "hub-legacy"]) {
		assert.equal(
			container.querySelector(`[data-record-id="${id}"]`),
			null,
			`${id} does not pop out inline while collapsed`,
		);
	}

	// Control: error-level custom session_incident still stays pinned inline.
	const errorRecords = [
		...records.slice(0, 4),
		{
			kind: "custom",
			id: "hub-err-incident",
			ts: liveNow - 19_000,
			customType: "session_incident",
			level: "error",
			category: "mcp",
			provider: null,
			headline: "MCP error",
			detail: null,
			text: "MCP error",
		},
		records[7],
	];
	const errorPlan = collapsePlan(buildRows(errorRecords, []), { live: true });
	const collapsedIds = new Set(
		errorPlan.runs.flatMap((r) => r.segments.flatMap((s) => s.segmentIds)),
	);
	assert.equal(
		collapsedIds.has("hub-err-incident"),
		false,
		"error-level custom session_incident stays pinned inline",
	);
});

test("21. Monitor, peer, hub, bridge and job rows use calm summaries without hiding human text, music or errors", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const mountStandalone = async (entriesOrRecords, isEntries = false) => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const transcript = isEntries
			? applyHistoryPage(EMPTY_TRANSCRIPT, {
					entries: entriesOrRecords,
					has_more: false,
					cursor_missing: false,
				})
			: {
					...EMPTY_TRANSCRIPT,
					records: entriesOrRecords,
					index: new Map(entriesOrRecords.map((r, i) => [r.id, i])),
				};
		return mountComponent(
			t,
			h(
				QueryClientProvider,
				{ client },
				h(CanonicalTranscript, {
					frontend: {
						session_id: "sess-calm-standalone",
						cwd: "/tmp",
						epoch: 1,
					},
					transcript,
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
	};

	const clickButton = async (button) => {
		assert.ok(button, "expected interactive disclosure button");
		await act(async () => {
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
	};

	// Monitor deliveries can be as short as a single line or carry a long diff.
	// The producer attributes both to the user; only the typed receipt identifies them.
	const opening =
		"(monitor) 'guard-701-main' m37 (via bash): 2 changes at 12:58 — check 18.";
	for (const [id, text] of [
		["short", opening],
		["joined", `Watch results:\n${opening}`],
		[
			"long",
			`${opening}\nDiff vs the previous check:\n${"+ passed\n".repeat(28)}- pending`,
		],
	]) {
		const { container } = await mountStandalone(
			[
				{
					id,
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "monitor_prompt",
						attribution: "user",
						details: {
							monitor_id: "m37",
							name: id === "joined" ? undefined : "guard-701-main",
							checks: 18,
							text,
						},
					},
				},
			],
			true,
		);
		const row = container.querySelector(`[data-record-id="${id}"]`);
		const button = row?.querySelector(
			'[data-calm-receipt] button[aria-expanded="false"]',
		);
		const label =
			id === "joined"
				? "Monitor update"
				: "Monitor update · guard-701-main · 2 changes";
		assert.equal(button?.textContent, label, id);
		assert.ok(button.querySelector(".lucide-chevron-right"));
		assert.equal(row.textContent, button.textContent);
		await clickButton(button);
		assert.equal(button.getAttribute("aria-expanded"), "true");
		assert.equal(row.textContent, `${label}${text}`);
		assert.equal(row.querySelector('p bdi[dir="auto"]')?.textContent, text);
		await clickButton(button);
		assert.equal(button.getAttribute("aria-expanded"), "false");
	}

	// Cached records from before hub receipts were structured still have the
	// custom type. They must never fall through to a raw envelope preview.
	{
		const text = "<parent-message>\nCheck the results.\n</parent-message>";
		const { container } = await mountStandalone([
			{
				kind: "custom",
				id: "old-hub",
				ts: TS,
				customType: "hub_message",
				level: "info",
				category: null,
				provider: null,
				attribution: "user",
				text,
				headline: "Check the results.",
				detail: text,
			},
		]);
		const row = container.querySelector('[data-record-id="old-hub"]');
		const button = row?.querySelector(
			'[data-calm-receipt] button[aria-expanded="false"]',
		);
		assert.equal(row?.textContent, "Peer message");
		await clickButton(button);
		assert.equal(row.textContent, `Peer message${text}`);
	}

	// 1. Standalone PeerRow (named, expandable): dimmed sans label, no snippet, 1-click expand, no dir="auto".
	{
		const { container } = await mountStandalone(
			[
				{
					id: "standalone-peer",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "peer_message",
						details: {
							body: "Standalone peer body text.",
							sender: {
								pid: "4242",
								conversation_name: "Team Bridge Scout",
								model_label: "claude-sonnet",
							},
						},
					},
				},
			],
			true,
		);
		const row = container.querySelector('[data-record-id="standalone-peer"]');
		assert.ok(row, "standalone peer row mounts");
		const calm = row.querySelector("[data-calm-receipt]");
		assert.ok(calm, "standalone peer renders CalmReceiptDisclosure");
		assert.equal(
			row.querySelector("[data-tool-row]"),
			null,
			"standalone peer must not render technical ToolLedgerRow",
		);
		const button = calm.querySelector("button[aria-expanded]");
		assert.equal(button?.getAttribute("aria-expanded"), "false");
		assert.equal(button?.textContent?.trim(), "Message from Team Bridge Scout");
		assert.equal(
			button?.getAttribute("title"),
			"Message from Team Bridge Scout",
		);
		assert.equal(
			calm.querySelector('[dir="auto"]'),
			null,
			"localized calm receipt label must inherit UI dir (never dir='auto')",
		);
		assert.ok(
			!row.textContent?.includes("Standalone peer body text."),
			"collapsed standalone peer omits body snippet",
		);
		await clickButton(button);
		assert.equal(button?.getAttribute("aria-expanded"), "true");
		assert.ok(row.textContent?.includes("pid 4242"));
		assert.ok(row.textContent?.includes("Standalone peer body text."));
	}

	// 2. Standalone PeerRow with !peerHasDetail: static non-interactive dimmed sans line (no button).
	{
		const { container } = await mountStandalone(
			[
				{
					id: "standalone-peer-empty",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "peer_message",
						details: {
							body: "",
							sender: { conversation_name: "quiet-peer" },
						},
					},
				},
			],
			true,
		);
		const calm = container.querySelector(
			'[data-record-id="standalone-peer-empty"] [data-calm-receipt]',
		);
		assert.ok(calm, "empty standalone peer still uses CalmReceiptDisclosure");
		assert.equal(
			calm.querySelector("button"),
			null,
			"empty standalone peer renders static fallback without interactive button",
		);
		assert.equal(calm.textContent?.trim(), "Message from quiet-peer");
	}

	// 3. Standalone HubRow (subagent with expectsReply): clean label without "· Reply requested", expands to full metadata + body.
	{
		const { container } = await mountStandalone(
			[
				{
					id: "standalone-hub-subagent",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "hub_message",
						attribution: "user",
						details: {
							direction: "to_parent",
							label: "design-reviewer",
							job_id: "job-99",
							expects_reply: true,
							body: "Check RTL alignment on Urdu.",
							text: "<subagent-message label='design-reviewer' job='job-99'>\nCheck RTL alignment on Urdu.\n</subagent-message>",
						},
					},
				},
			],
			true,
		);
		const row = container.querySelector(
			'[data-record-id="standalone-hub-subagent"]',
		);
		const calm = row?.querySelector("[data-calm-receipt]");
		assert.ok(
			calm,
			"standalone subagent hub row renders CalmReceiptDisclosure",
		);
		const button = calm.querySelector("button[aria-expanded]");
		assert.equal(button?.textContent?.trim(), "Message from design-reviewer");
		assert.ok(
			!button?.textContent?.includes("Reply requested"),
			"collapsed calm hub disclosure strips trailing Reply requested tag",
		);
		await clickButton(button);
		assert.ok(row?.textContent?.includes("design-reviewer · Reply requested"));
		assert.ok(row?.textContent?.includes("Check RTL alignment on Urdu."));
	}

	// 4. Standalone HubRow (parent steer): clean "Message from Parent agent", expands to "Parent agent · Steered · to_child".
	{
		const { container } = await mountStandalone(
			[
				{
					id: "standalone-hub-parent",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "hub_message",
						attribution: "user",
						details: {
							direction: "to_child",
							steer: true,
							body: "Keep PR scope narrow.",
							text: "<parent-message>\nKeep PR scope narrow.\n</parent-message>",
						},
					},
				},
			],
			true,
		);
		const row = container.querySelector(
			'[data-record-id="standalone-hub-parent"]',
		);
		const button = row?.querySelector(
			"[data-calm-receipt] button[aria-expanded]",
		);
		assert.equal(button?.textContent?.trim(), "Message from Parent agent");
		assert.ok(!button?.textContent?.includes("Steered"));
		await clickButton(button);
		assert.ok(row?.textContent?.includes("Parent agent · Steered · to_child"));
		assert.ok(row?.textContent?.includes("Keep PR scope narrow."));
	}

	// 5. Standalone HubRow (operator actor): stays operator user bubble untouched!
	{
		const { container } = await mountStandalone(
			[
				{
					id: "standalone-hub-operator",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "hub_message",
						attribution: "user",
						details: {
							direction: "to_child",
							steer: true,
							actor: "operator",
							surface: "desktop",
							body: "Ship this after CI turns green.",
							text: "<operator-message>\nThe operator — the human this session ultimately serves — is speaking to you directly, not your parent agent. Apply it from now on.\n\nShip this after CI turns green.\n</operator-message>",
						},
					},
				},
			],
			true,
		);
		const row = container.querySelector(
			'[data-record-id="standalone-hub-operator"]',
		);
		assert.ok(
			row?.querySelector("[data-lo-operator-row]"),
			"operator hub row keeps its user bubble untouched",
		);
		assert.equal(row?.querySelector("[data-calm-receipt]"), null);
		assert.ok(row?.textContent?.includes("Ship this after CI turns green."));
	}

	// 6. Standalone BridgeIncomingRow: calm "Message from Amina Patel", expands directly to BridgeDetailPane.
	{
		const { container } = await mountStandalone(
			[
				{
					id: "standalone-bridge",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "team_bridge_message",
						attribution: "user",
						details: {
							text: "External Team Bridge envelope",
							sender: { name: "Amina Patel" },
							conversation: { kind: "dm", label: "" },
							attachment_count: 0,
						},
					},
				},
			],
			true,
		);
		const row = container.querySelector('[data-record-id="standalone-bridge"]');
		const button = row?.querySelector(
			"[data-calm-receipt] button[aria-expanded]",
		);
		assert.equal(button?.textContent?.trim(), "Message from Amina Patel");
		assert.equal(row?.querySelector("[data-bridge-detail]"), null);
		await clickButton(button);
		assert.ok(row?.querySelector("[data-bridge-detail]"));
		assert.ok(row?.querySelector("[data-bridge-provenance]"));
		assert.ok(row?.textContent?.includes("Received from Amina Patel"));
	}

	// 7. Standalone non-music job_result (named + unnamed) vs music job_result vs error job_result.
	{
		const { container } = await mountStandalone([
			{
				kind: "custom",
				id: "standalone-job-named",
				ts: TS,
				customType: "job_result",
				level: "info",
				category: null,
				provider: null,
				headline:
					"background job 'nightly-verify' completed: All checks green.",
				detail: "42/42 assertions passed.",
				text: "background job 'nightly-verify' completed: All checks green.\n42/42 assertions passed.",
				attribution: "system",
			},
		]);
		const row = container.querySelector(
			'[data-record-id="standalone-job-named"]',
		);
		const button = row?.querySelector(
			"[data-calm-receipt] button[aria-expanded]",
		);
		assert.equal(button?.textContent?.trim(), "nightly-verify · completed");
		assert.ok(!row?.textContent?.includes("All checks green."));
		await clickButton(button);
		assert.ok(row?.textContent?.includes("All checks green."));
		assert.ok(row?.textContent?.includes("42/42 assertions passed."));
	}

	// A positive legacy fallback must never overwrite a negative verdict.
	for (const [job_status, header, expected] of [
		["failed", "completed", "failed"],
		["cancelled", "completed", "cancelled"],
		["completed", "failed", "failed"],
		["paused", null, "paused"],
		["invalid", "cancelled", "cancelled"],
	]) {
		const text = header
			? `background job 'checks' ${header}:\nPrivate log`
			: "Private log";
		const { container } = await mountStandalone(
			[
				{
					id: "outcome",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "job_result",
						details: { job_status, label: "local checks", text },
					},
				},
			],
			true,
		);
		const button = container.querySelector(
			'[data-record-id="outcome"] button[aria-expanded="false"]',
		);
		assert.equal(
			button?.textContent,
			`${job_status === "invalid" ? "checks" : "local checks"} · ${expected}`,
		);
		await clickButton(button);
		assert.ok(container.textContent.includes("Private log"));
	}

	// Music stays visible alongside the quiet status row.
	{
		const { container } = await mountStandalone(
			[
				{
					id: "standalone-job-music",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "job_result",
						details: {
							text: "background job 'synth-track' completed",
							material: "music",
							attribution: "Fixture",
							tracks: [
								{
									id: "track-0",
									title: "Calm Horizon",
									variant_index: 0,
								},
							],
							artifacts: [],
						},
					},
				},
			],
			true,
		);
		const row = container.querySelector(
			'[data-record-id="standalone-job-music"]',
		);
		assert.ok(row?.querySelector("[data-calm-receipt]"));
		assert.ok(row?.querySelector("[data-music-result]"));
		assert.ok(row?.textContent?.includes("Calm Horizon"));
	}

	// Error-level job_result keeps the complete failure visible.
	{
		const { container } = await mountStandalone([
			{
				kind: "custom",
				id: "standalone-job-error",
				ts: TS,
				customType: "job_result",
				level: "error",
				category: null,
				provider: null,
				headline: "background job 'deploy' failed: exit 1",
				detail: null,
				text: "background job 'deploy' failed: exit 1",
				attribution: "system",
			},
		]);
		const row = container.querySelector(
			'[data-record-id="standalone-job-error"]',
		);
		assert.ok(row?.querySelector("[data-calm-receipt] .text-danger"));
		assert.ok(
			row.textContent.includes("background job 'deploy' failed: exit 1"),
		);
		assert.ok(!row.querySelector("button[aria-expanded]"));
	}
});

test("monitor lifecycle warnings retain their identity and full notice without mistaking quoted quota errors for a provider failure", async (t) => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const rows = ["disabled", "stalled", "blind", "restored", "seeing"];
	for (const kind of rows) {
		const broken = ["disabled", "stalled", "blind"].includes(kind);
		const text = `(monitor) 'deployment checks' m37: ${kind}.\nLast diagnostic: rate limit or quota exceeded (HTTP 429).`;
		let transcript = applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries: [
				{
					id: kind,
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "monitor_prompt",
						attribution: "user",
						details: { name: "deployment checks", kind, text },
					},
				},
			],
			has_more: false,
			cursor_missing: false,
		});
		if (broken) {
			// A warning between otherwise foldable calls belongs outside the group.
			const records = [
				makeUser(`u-${kind}`),
				makeTool(`before-${kind}`),
				...transcript.records,
				makeTool(`after-${kind}`),
				makeAssistant(`a-${kind}`, "Done."),
			];
			transcript = {
				...transcript,
				records,
				index: new Map(records.map((r, index) => [r.id, index])),
			};
		}
		const { container } = await mountComponent(
			t,
			h(
				QueryClientProvider,
				{ client },
				h(CanonicalTranscript, {
					transcript,
					gate: null,
					waiting: false,
					loadingOlder: false,
					onLoadOlder: async () => true,
					containerRef: { current: null },
					isSmallView: true,
					status: "live",
					failure: null,
					onReconnect: () => {},
				}),
			),
		);
		const row = container.querySelector(
			`[data-record-kind="custom"][data-record-id="${kind}"]`,
		);
		assert.ok(row, "a broken monitor remains visible even amongst other work");
		const button = row.querySelector('button[aria-expanded="false"]');
		const label = broken ? "Monitor needs attention" : "Monitor update";
		assert.equal(button?.textContent, `${label} · deployment checks`);
		assert.equal(Boolean(row.querySelector(".text-warning")), broken);
		assert.ok(!row.querySelector("[data-provider-actions]"));
		await act(async () => button.click());
		assert.equal(row.querySelector("p")?.textContent, text);
	}
});

test("quota actions require a matching writable pane; errors open once, ordinary quotes remain plain", async (t) => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const calls = [];
	const recovery = {
		sessionId: "quota-a",
		switchModel: (anchor) => calls.push(anchor.textContent),
		askFailover: () => calls.push("draft"),
	};
	const text =
		"Rate limit exceeded (HTTP 429).\nRetry in 10 minutes.\nRequest log retained.";
	const entry = (id, payload) => ({
		id,
		ts: TS / 1000,
		type: "message",
		payload,
	});
	const incident = entry("incident", {
		kind: "custom",
		custom_type: "session_incident",
		details: {
			text: `[session incident (demo/model-a)] rate-limit: ${text}`,
			raw: text.split("\n")[0],
		},
	});
	const evidencedIncident = entry("incident-evidenced", {
		kind: "custom",
		custom_type: "session_incident",
		details: {
			text: `[session incident (demo/model-a)] rate-limit: ${text}`,
			raw: text.split("\n")[0],
			provider_limit: {
				version: 1,
				provider: "demo",
				model_id: "model-a",
				brand: "Demo",
				state: "limit_reached",
				kind: "subscription",
				resets_at_ms: TS + 60_000,
				observed_at_ms: TS,
				evidence_at_ms: TS - 1000,
				source: "cached",
			},
		},
	});
	const assistant = (is_error) =>
		entry("assistant", {
			kind: "message",
			role: "assistant",
			content: [{ text }],
			stop_reason: "stop",
			is_error,
		});
	const scene = (row, over = {}) =>
		h(
			MemoryRouter,
			{},
			h(
				QueryClientProvider,
				{ client },
				h(CanonicalTranscript, {
					frontend: { session_id: "quota-a", cwd: "/demo", epoch: 1 },
					providerRecovery: recovery,
					transcript: applyHistoryPage(EMPTY_TRANSCRIPT, {
						entries: [row],
						has_more: false,
						cursor_missing: false,
					}),
					gate: null,
					waiting: false,
					loadingOlder: false,
					onLoadOlder: async () => true,
					containerRef: { current: null },
					isSmallView: true,
					status: "live",
					failure: null,
					onReconnect: () => {},
					...over,
				}),
			),
		);
	const { container, render } = await mountComponent(t, scene(incident));
	for (const [item, expectedSummary] of [
		[incident, "Too many requests right now. Try again later."],
		[evidencedIncident, "Your subscription limit has been reached."],
		[assistant(true), "Too many requests right now. Try again later."],
	]) {
		await render(scene(item));
		const row = container.querySelector(`[data-record-id="${item.id}"]`);
		const trigger = row?.querySelector(
			'[data-calm-receipt] button[aria-expanded="false"]',
		);
		assert.ok(trigger?.textContent.includes(expectedSummary));
		assert.ok(!trigger.textContent.includes("provider limit reached"));
		assert.ok(!trigger.textContent.includes("usage limit"));
		assert.ok(row.textContent.includes("Retry in 10 minutes."));
		assert.ok(!row.textContent.includes("HTTP 429"));
		const actions = row.querySelector("[data-provider-actions]");
		assert.equal(
			actions?.querySelector("a")?.getAttribute("href"),
			"/settings?section=providers",
		);
		const buttons = actions.querySelectorAll("button");
		assert.equal(buttons.length, 2);
		await act(async () => {
			buttons[0].click();
			buttons[1].click();
		});
		assert.deepEqual(calls.splice(0), ["Switch model", "draft"]);
		assert.equal(trigger.getAttribute("aria-expanded"), "false");
		await act(async () => trigger.click());
		assert.equal(row.querySelector("[data-calm-receipt] p")?.textContent, text);
	}
	for (const over of [
		{ providerRecovery: null },
		{ providerRecovery: { ...recovery, sessionId: "other" } },
		{ attachmentScope: { sessionId: "quota-a", childId: "child" } },
		{ status: "unavailable" },
	]) {
		await render(scene(incident, over));
		assert.ok(!container.querySelector("[data-provider-actions] button"));
	}
	await render(scene(assistant(false)));
	assert.ok(container.textContent.includes("HTTP 429"));
	assert.ok(!container.querySelector("[data-provider-actions]"));

	// Core categorizes overload as a rate limit too, and may mention quota in
	// the recovery hint. Keep the actual cause visible (never claim a usage
	// limit or offer "Ask agent about failover"), while letting a writable pane
	// switch models on provider overload — and never on local disk compaction.
	const failure = (category, raw, hint, providerHead = "demo/model-a") =>
		entry(`incident-${category}`, {
			kind: "custom",
			custom_type: "session_incident",
			details: {
				raw,
				text: `[session incident${providerHead ? ` (${providerHead})` : ""}] ${category}: ${raw}\n${hint}`,
			},
		});
	for (const cause of [
		"HTTP 529: overloaded_error: Overloaded",
		"HTTP 503: service is at capacity. Try again shortly.",
	]) {
		await render(
			scene(failure("rate-limit", cause, "Check the provider quota.")),
		);
		assert.ok(container.textContent.includes(cause), container.textContent);
		assert.ok(!container.textContent.includes("usage limit"));
		assert.ok(!container.textContent.includes("provider limit reached"));
		const actions = container.querySelector("[data-provider-actions]");
		assert.ok(actions, "overload offers Switch model on a writable pane");
		const actionButtons = actions.querySelectorAll("button");
		assert.equal(actionButtons.length, 1);
		assert.equal(actionButtons[0].textContent, "Switch model");
		assert.equal(actions.querySelector("a"), null);
	}
	const compactionRow = entry("compaction", {
		kind: "custom",
		custom_type: "compaction_refused",
		details: {
			detail: "compaction failed: OSError: [Errno 122] Disk quota exceeded",
		},
	});
	await render(scene(compactionRow));
	assert.ok(
		container.textContent.includes(
			"compaction failed: OSError: [Errno 122] Disk quota exceeded",
		),
		container.textContent,
	);
	assert.ok(!container.textContent.includes("usage limit"));
	assert.ok(!container.textContent.includes("provider limit reached"));
	assert.ok(!container.querySelector("[data-provider-actions]"));
	await render(
		scene(
			failure(
				"rate-limit",
				"Rate limit exceeded (HTTP 429). Please try again in 10 minutes.",
				"Keep this diagnostic private.",
			),
		),
	);
	assert.ok(container.textContent.includes("Please try again in 10 minutes."));
	assert.ok(!container.textContent.includes("Keep this diagnostic private."));
	await render(
		scene(
			failure(
				"rate-limit",
				"You exceeded your current quota.",
				"Check billing.",
			),
		),
	);
	assert.ok(
		container.textContent.includes(
			"You may have reached an account limit. Try again later.",
		),
	);
	assert.equal(
		container.querySelectorAll("[data-provider-actions] button").length,
		2,
	);
	await render(
		scene(
			failure(
				"network",
				"The connection closed.",
				"Try sending the message again.",
			),
		),
	);
	const notice = container.querySelector(
		'[data-calm-receipt] button[aria-expanded="false"]',
	);
	assert.ok(notice?.textContent.includes("The connection closed."));
	// The separator travels with the model, and the chevron flows immediately
	// after the sentence rather than sitting beside the whole paragraph.
	const provider = notice.querySelector(".inline-block");
	assert.equal(provider?.textContent, "· demo/model-a");
	assert.ok(
		provider.parentElement.nextElementSibling?.querySelector(
			".lucide-chevron-right",
		),
	);
	assert.ok(container.textContent.includes("Try sending the message again."));
	const attributedNetworkActions = container.querySelector(
		"[data-provider-actions]",
	);
	assert.ok(
		attributedNetworkActions,
		"provider-attributed network incident offers Switch model on a writable pane",
	);
	assert.equal(attributedNetworkActions.querySelectorAll("button").length, 1);
	assert.equal(
		attributedNetworkActions.querySelector("button")?.textContent,
		"Switch model",
	);
	assert.equal(attributedNetworkActions.querySelector("a"), null);

	await render(
		scene(
			failure(
				"network",
				"The connection closed.",
				"Try sending the message again.",
				"",
			),
		),
	);
	assert.ok(
		!container.querySelector("[data-provider-actions]"),
		"provider-less network incident stays without Switch model",
	);
});

const providerLimitFixture = (overrides = {}) => ({
	version: 1,
	provider: "deepseek",
	model_id: "deepseek-chat",
	brand: "DeepSeek",
	state: "depleted",
	kind: "balance",
	resets_at_ms: null,
	observed_at_ms: TS - 1000,
	evidence_at_ms: TS - 1000,
	source: "incident",
	...overrides,
});

const cachedSubscriptionFixture = (overrides = {}) =>
	providerLimitFixture({
		state: "limit_reached",
		kind: "subscription",
		resets_at_ms: TS + 60_000,
		observed_at_ms: TS - 1000,
		evidence_at_ms: TS - 2000,
		source: "cached",
		...overrides,
	});

const providerWarningEntry = (
	id,
	{
		category = "rate-limit",
		provider = "deepseek/deepseek-chat",
		raw = "rate limit or quota exceeded (HTTP 429)",
		tail = "",
		evidence,
	} = {},
) => ({
	id,
	ts: TS / 1000,
	type: "message",
	payload: {
		kind: "custom",
		custom_type: "session_incident",
		details: {
			text: `[session incident (${provider})] ${category}: ${raw}${tail ? `\n${tail}` : ""}`,
			raw,
			...(evidence === undefined ? {} : { provider_limit: evidence }),
		},
	},
});

const providerWarningPage = (entry) => ({
	entries: [entry],
	has_more: false,
	cursor_missing: false,
});

const providerWarningState = (entry) =>
	applyHistoryPage(EMPTY_TRANSCRIPT, providerWarningPage(entry));

const providerWarningScene = (transcript, client, recovery = null) =>
	h(
		MemoryRouter,
		{ initialEntries: ["/chat/synthetic-provider-warning"] },
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				transcript,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => true,
				containerRef: { current: null },
				isSmallView: true,
				status: "live",
				failure: null,
				hydrated: true,
				onReconnect: () => {},
				frontend: {
					session_id: "synthetic-provider-warning",
					cwd: "/demo",
					epoch: 1,
				},
				providerRecovery: recovery,
			}),
		),
	);

test("provider-limit metadata is strictly validated and matched to the incident head", () => {
	const validEntry = providerWarningEntry("valid-evidence", {
		evidence: providerLimitFixture(),
	});
	const page = providerWarningPage(validEntry);
	const durable = applyHistoryPage(EMPTY_TRANSCRIPT, page);
	assert.deepEqual(
		durable.records[0].providerLimit,
		providerLimitFixture(),
		"valid matching evidence survives the durable reducer",
	);
	assert.equal(
		applyHistoryPage(durable, page).records[0],
		durable.records[0],
		"replaying identical evidence retains the immutable record reference",
	);
	const live = applyEvent(
		EMPTY_TRANSCRIPT,
		{
			type: "history_delta",
			messages: [
				{ ...validEntry.payload, id: validEntry.id, ts: validEntry.ts },
			],
		},
		TS,
	);
	assert.deepEqual(
		live.records[0].providerLimit,
		durable.records[0].providerLimit,
		"live history_delta and durable pages admit the same evidence",
	);
	assert.equal(
		providerWarningState(providerWarningEntry("old-row")).records[0]
			.providerLimit,
		undefined,
		"old rows without metadata stay legacy rows",
	);

	const slashEvidence = cachedSubscriptionFixture({
		provider: "openrouter",
		model_id: "mistralai/mistral-5-flash",
		// Cached evidence may be as old as the observation, but never newer.
		evidence_at_ms: TS - 1000,
	});
	assert.deepEqual(
		providerWarningState(
			providerWarningEntry("slash-model", {
				provider: "openrouter/mistralai/mistral-5-flash",
				evidence: slashEvidence,
			}),
		).records[0].providerLimit,
		slashEvidence,
		"model ids containing slashes still match the complete incident head exactly",
	);

	const radientEvidence = providerLimitFixture({
		provider: "radient",
		model_id: "auto",
		brand: "Radient",
		kind: "radient",
	});
	assert.deepEqual(
		providerWarningState(
			providerWarningEntry("radient-direct", {
				category: "billing",
				provider: "radient/auto",
				raw: "HTTP 402: insufficient credits",
				evidence: radientEvidence,
			}),
		).records[0].providerLimit,
		radientEvidence,
		"valid direct Radient metadata is admitted without changing its special rendering path",
	);

	const malformed = [
		["null", null],
		["array", []],
		["string", "evidence"],
		["version-number", providerLimitFixture({ version: 2 })],
		["version-string", providerLimitFixture({ version: "1" })],
		["provider-empty", providerLimitFixture({ provider: "" })],
		["model-blank", providerLimitFixture({ model_id: " " })],
		["brand-empty", providerLimitFixture({ brand: "" })],
		["state-unknown", providerLimitFixture({ state: "unknown" })],
		["kind-unknown", providerLimitFixture({ kind: "other" })],
		["source-unknown", providerLimitFixture({ source: "other" })],
		[
			"direct-reset-undefined",
			providerLimitFixture({ resets_at_ms: undefined }),
		],
		["direct-reset-string", providerLimitFixture({ resets_at_ms: "soon" })],
		["direct-reset-nan", providerLimitFixture({ resets_at_ms: Number.NaN })],
		[
			"direct-reset-infinite",
			providerLimitFixture({ resets_at_ms: Number.POSITIVE_INFINITY }),
		],
		["observed-nan", providerLimitFixture({ observed_at_ms: Number.NaN })],
		["observed-undefined", providerLimitFixture({ observed_at_ms: undefined })],
		["evidence-null", providerLimitFixture({ evidence_at_ms: null })],
		[
			"evidence-infinite",
			providerLimitFixture({ evidence_at_ms: Number.POSITIVE_INFINITY }),
		],
		[
			"observed-evidence-boolean",
			providerLimitFixture({ observed_at_ms: true, evidence_at_ms: true }),
		],
		[
			"cached-evidence-boolean",
			cachedSubscriptionFixture({ evidence_at_ms: false }),
		],
		[
			"direct-subscription",
			providerLimitFixture({
				state: "limit_reached",
				kind: "subscription",
				resets_at_ms: TS + 60_000,
			}),
		],
		[
			"direct-balance-nonnull-reset",
			providerLimitFixture({ resets_at_ms: TS + 60_000 }),
		],
		[
			"direct-radient-nonnull-reset",
			providerLimitFixture({
				kind: "radient",
				resets_at_ms: TS + 60_000,
			}),
		],
		[
			"direct-observation-mismatch",
			providerLimitFixture({ evidence_at_ms: TS - 2000 }),
		],
		[
			"direct-zero-timestamps",
			providerLimitFixture({ observed_at_ms: 0, evidence_at_ms: 0 }),
		],
		[
			"direct-negative-timestamps",
			providerLimitFixture({ observed_at_ms: -1, evidence_at_ms: -1 }),
		],
		[
			"cached-subscription-missing-reset",
			cachedSubscriptionFixture({ resets_at_ms: undefined }),
		],
		[
			"cached-subscription-null-reset",
			cachedSubscriptionFixture({ resets_at_ms: null }),
		],
		[
			"cached-subscription-string-reset",
			cachedSubscriptionFixture({ resets_at_ms: "soon" }),
		],
		[
			"cached-subscription-nan-reset",
			cachedSubscriptionFixture({ resets_at_ms: Number.NaN }),
		],
		[
			"cached-subscription-infinite-reset",
			cachedSubscriptionFixture({ resets_at_ms: Number.POSITIVE_INFINITY }),
		],
		[
			"cached-subscription-boolean-reset",
			cachedSubscriptionFixture({ resets_at_ms: true }),
		],
		[
			"cached-subscription-reset-equals-observation",
			cachedSubscriptionFixture({ resets_at_ms: TS - 1000 }),
		],
		[
			"cached-subscription-reset-before-observation",
			cachedSubscriptionFixture({ resets_at_ms: TS - 2000 }),
		],
		[
			"cached-depleted-subscription",
			cachedSubscriptionFixture({ state: "depleted" }),
		],
		[
			"cached-balance",
			cachedSubscriptionFixture({ state: "depleted", kind: "balance" }),
		],
		[
			"cached-radient",
			cachedSubscriptionFixture({ state: "depleted", kind: "radient" }),
		],
		[
			"cached-evidence-after-observation",
			cachedSubscriptionFixture({ evidence_at_ms: TS }),
		],
		["cached-zero-evidence", cachedSubscriptionFixture({ evidence_at_ms: 0 })],
		[
			"cached-negative-evidence",
			cachedSubscriptionFixture({ evidence_at_ms: -1 }),
		],
		[
			"cached-nan-evidence",
			cachedSubscriptionFixture({ evidence_at_ms: Number.NaN }),
		],
		[
			"cached-zero-timestamps",
			cachedSubscriptionFixture({
				observed_at_ms: 0,
				evidence_at_ms: 0,
				resets_at_ms: TS,
			}),
		],
		[
			"cached-negative-timestamps",
			cachedSubscriptionFixture({
				observed_at_ms: -1,
				evidence_at_ms: -1,
				resets_at_ms: TS,
			}),
		],
		[
			"cached-balance-zero-timestamps",
			cachedSubscriptionFixture({
				state: "depleted",
				kind: "balance",
				resets_at_ms: null,
				observed_at_ms: 0,
				evidence_at_ms: 0,
			}),
		],
		[
			"cached-balance-negative-evidence",
			cachedSubscriptionFixture({
				state: "depleted",
				kind: "balance",
				resets_at_ms: null,
				evidence_at_ms: -1,
			}),
		],
		[
			"cached-balance-evidence-after-observation",
			cachedSubscriptionFixture({
				state: "depleted",
				kind: "balance",
				resets_at_ms: null,
				observed_at_ms: TS - 1000,
				evidence_at_ms: TS,
			}),
		],
	];
	for (const [id, evidence] of malformed) {
		const entry = providerWarningEntry(`malformed-${id}`, { evidence });
		assert.equal(
			providerWarningState(entry).records[0].providerLimit,
			undefined,
			`${id} is ignored in a durable page`,
		);
		const live = applyEvent(
			EMPTY_TRANSCRIPT,
			{
				type: "history_delta",
				messages: [{ ...entry.payload, id: entry.id, ts: entry.ts }],
			},
			TS,
		);
		assert.equal(
			live.records[0].providerLimit,
			undefined,
			`${id} is ignored in a live delta`,
		);
	}
	const replacementId = "malformed-replacement";
	const validReplacement = providerWarningState(
		providerWarningEntry(replacementId, { evidence: providerLimitFixture() }),
	);
	const malformedPage = providerWarningPage(
		providerWarningEntry(replacementId, {
			evidence: cachedSubscriptionFixture({ resets_at_ms: null }),
		}),
	);
	const replaced = applyHistoryPage(validReplacement, malformedPage);
	assert.equal(
		replaced.records[0].providerLimit,
		undefined,
		"malformed replacement removes previously admitted evidence",
	);
	assert.equal(
		applyHistoryPage(replaced, malformedPage).records[0],
		replaced.records[0],
		"replaying malformed replacement keeps the neutral record reference stable",
	);
	const liveValid = applyEvent(
		EMPTY_TRANSCRIPT,
		{
			type: "history_delta",
			messages: [
				{
					...providerWarningEntry(replacementId, {
						evidence: providerLimitFixture(),
					}).payload,
					id: replacementId,
					ts: TS / 1000,
				},
			],
		},
		TS,
	);
	assert.ok(
		liveValid.records[0].providerLimit,
		"valid live evidence is admitted before replacement replay",
	);
	const liveReplaced = applyEvent(
		liveValid,
		{
			type: "history_delta",
			messages: [
				{
					...providerWarningEntry(replacementId, {
						evidence: cachedSubscriptionFixture({ resets_at_ms: null }),
					}).payload,
					id: replacementId,
					ts: TS / 1000,
				},
			],
		},
		TS,
	);
	assert.equal(
		liveReplaced.records[0].providerLimit,
		undefined,
		"malformed live replacement removes previously admitted evidence",
	);
	assert.equal(
		applyEvent(
			liveReplaced,
			{
				type: "history_delta",
				messages: [
					{
						...providerWarningEntry(replacementId, {
							evidence: cachedSubscriptionFixture({ resets_at_ms: null }),
						}).payload,
						id: replacementId,
						ts: TS / 1000,
					},
				],
			},
			TS,
		).records[0],
		liveReplaced.records[0],
		"replaying malformed live replacement keeps the neutral record reference stable",
	);
	for (const [id, evidence] of [
		["wrong-provider", providerLimitFixture({ provider: "other" })],
		["wrong-model", providerLimitFixture({ model_id: "other" })],
	]) {
		assert.equal(
			providerWarningState(providerWarningEntry(id, { evidence })).records[0]
				.providerLimit,
			undefined,
			`${id} never reaches the view`,
		);
	}
});

test("provider-limit summaries use definite evidence and preserve neutral and legacy behavior", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: TS });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	t.after(() => client.clear());
	const recovery = {
		sessionId: "synthetic-provider-warning",
		switchModel: () => {},
		askFailover: () => {},
	};
	const mounted = await mountComponent(
		t,
		providerWarningScene(
			providerWarningState(providerWarningEntry("initial-warning")),
			client,
			recovery,
		),
	);
	const show = async (id, options = {}) => {
		const entry = providerWarningEntry(id, options);
		await mounted.render(
			providerWarningScene(providerWarningState(entry), client, recovery),
		);
		const row = mounted.container.querySelector(`[data-record-id="${id}"]`);
		assert.ok(row, `${id} renders through CanonicalTranscript`);
		return row;
	};

	for (const [index, delta, time] of [
		[0, 30_000, "in 30 seconds"],
		[1, 59 * 60_000, "in 59 minutes"],
		[2, 3 * 3_600_000, "in 3 hours"],
		[3, 2 * 86_400_000, "in 2 days"],
	]) {
		const row = await show(`subscription-reset-${index}`, {
			evidence: cachedSubscriptionFixture({
				resets_at_ms: TS + delta,
			}),
		});
		assert.ok(
			row.textContent.includes(
				`Your subscription limit has been reached. It resets ${time}.`,
			),
			row.textContent,
		);
	}
	for (const [id, evidence] of [
		["subscription-null", cachedSubscriptionFixture({ resets_at_ms: null })],
		[
			"subscription-missing",
			cachedSubscriptionFixture({ resets_at_ms: undefined }),
		],
		[
			"subscription-equal-reset",
			cachedSubscriptionFixture({ resets_at_ms: TS - 1000 }),
		],
		["subscription-depleted", cachedSubscriptionFixture({ state: "depleted" })],
		[
			"direct-subscription",
			providerLimitFixture({
				kind: "subscription",
				state: "limit_reached",
				resets_at_ms: TS + 60_000,
			}),
		],
		[
			"cached-balance",
			cachedSubscriptionFixture({ state: "depleted", kind: "balance" }),
		],
		[
			"direct-balance-reset",
			providerLimitFixture({ resets_at_ms: TS + 60_000 }),
		],
		[
			"cached-balance-zero-timestamps",
			cachedSubscriptionFixture({
				state: "depleted",
				kind: "balance",
				resets_at_ms: null,
				observed_at_ms: 0,
				evidence_at_ms: 0,
			}),
		],
		[
			"cached-balance-negative-evidence",
			cachedSubscriptionFixture({
				state: "depleted",
				kind: "balance",
				resets_at_ms: null,
				evidence_at_ms: -1,
			}),
		],
		[
			"cached-balance-evidence-after-observation",
			cachedSubscriptionFixture({
				state: "depleted",
				kind: "balance",
				resets_at_ms: null,
				observed_at_ms: TS - 1000,
				evidence_at_ms: TS,
			}),
		],
	]) {
		const row = await show(id, { evidence });
		assert.ok(
			row.textContent.includes("Too many requests right now. Try again later."),
			row.textContent,
		);
		assert.ok(!row.textContent.includes("subscription limit"), row.textContent);
		assert.ok(!row.textContent.includes("run out of credits"), row.textContent);
		const disclosure = row.querySelector(
			'[data-calm-receipt] button[aria-expanded="false"]',
		);
		assert.ok(disclosure, `${id} keeps the original diagnostic disclosure`);
		await act(async () => disclosure.click());
		assert.ok(
			row.textContent.includes("rate limit or quota exceeded (HTTP 429)"),
			`${id} keeps the original diagnostic in the neutral fallback`,
		);
	}
	const elapsedReset = await show("subscription-reset-elapsed", {
		// evidence < observation < reset < render: the evidence remains valid,
		// while only the now-meaningless relative reset clause disappears.
		evidence: cachedSubscriptionFixture({ resets_at_ms: TS - 1 }),
	});
	assert.ok(
		elapsedReset.textContent.includes(
			"Your subscription limit has been reached.",
		),
		elapsedReset.textContent,
	);
	assert.ok(
		!elapsedReset.textContent.includes("It resets"),
		elapsedReset.textContent,
	);
	const invalidReset = await show("subscription-invalid-reset", {
		evidence: cachedSubscriptionFixture({ resets_at_ms: "soon" }),
	});
	assert.ok(
		invalidReset.textContent.includes(
			"Too many requests right now. Try again later.",
		),
		invalidReset.textContent,
	);
	assert.ok(
		!invalidReset.textContent.includes("subscription limit"),
		"malformed reset evidence invalidates the whole metadata object",
	);

	const balance = await show("deepseek-balance", {
		evidence: providerLimitFixture(),
	});
	assert.ok(
		balance.textContent.includes(
			"You've run out of credits on your DeepSeek account.",
		),
		balance.textContent,
	);
	assert.ok(balance.textContent.includes("Switch model"));
	assert.ok(balance.textContent.includes("Ask agent about failover"));
	assert.ok(balance.textContent.includes("Open provider settings"));
	const wrongBalanceState = await show("balance-not-depleted", {
		evidence: providerLimitFixture({ state: "limit_reached" }),
	});
	assert.ok(
		wrongBalanceState.textContent.includes(
			"Too many requests right now. Try again later.",
		),
		wrongBalanceState.textContent,
	);
	assert.ok(!wrongBalanceState.textContent.includes("run out of credits"));

	const plain = await show("plain-throttle");
	assert.ok(
		plain.textContent.includes("Too many requests right now. Try again later."),
		plain.textContent,
	);
	assert.ok(!plain.textContent.includes("provider limit reached"));
	const legacyQuota = await show("legacy-quota", {
		raw: "You exceeded your current quota.",
	});
	assert.ok(
		legacyQuota.textContent.includes(
			"You may have reached an account limit. Try again later.",
		),
		legacyQuota.textContent,
	);
	assert.ok(!legacyQuota.textContent.includes("subscription"));
	assert.ok(!legacyQuota.textContent.includes("credits"));
	const proseOnly = await show("prose-only-subscription", {
		raw: "Your subscription limit has been reached. It resets in 5 minutes.",
	});
	assert.ok(
		proseOnly.textContent.includes(
			"Too many requests right now. Try again later.",
		),
		proseOnly.textContent,
	);
	assert.ok(!proseOnly.textContent.includes("It resets in 5 minutes"));
	const mismatched = await show("mismatched-evidence", {
		evidence: providerLimitFixture({ provider: "other" }),
	});
	assert.ok(
		mismatched.textContent.includes(
			"Too many requests right now. Try again later.",
		),
		mismatched.textContent,
	);
	assert.ok(!mismatched.textContent.includes("run out of credits"));

	const billingRaw = "HTTP 402: vendor-billing-diagnostic";
	const billing = await show("direct-billing-evidence", {
		category: "billing",
		raw: billingRaw,
		evidence: providerLimitFixture(),
	});
	assert.ok(
		billing.textContent.includes(
			"You've run out of credits on your DeepSeek account.",
		),
		billing.textContent,
	);
	assert.ok(!billing.textContent.includes(billingRaw));
	// Main #2572 surfaces Switch model across every provider failure class,
	// including billing; only the failover replay stays quota/rate-limit-scoped.
	assert.ok(billing.textContent.includes("Switch model"));
	assert.ok(!billing.textContent.includes("Ask agent about failover"));
	assert.ok(billing.textContent.includes("Open provider settings"));
	const billingTrigger = billing.querySelector('button[aria-expanded="false"]');
	assert.ok(billingTrigger, "the replaced billing headline has a disclosure");
	await act(async () => billingTrigger.click());
	assert.ok(
		billing.textContent.includes(billingRaw),
		"the original billing diagnostic survives in the disclosure",
	);
	const oldBillingRaw = "HTTP 402: legacy-billing-diagnostic";
	const oldBilling = await show("direct-billing-legacy", {
		category: "billing",
		raw: oldBillingRaw,
	});
	assert.ok(
		oldBilling.textContent.includes(oldBillingRaw),
		oldBilling.textContent,
	);
	assert.ok(!oldBilling.textContent.includes("run out of credits"));

	const network = await show("network-with-metadata", {
		category: "network",
		raw: "connection reset without a limit",
		evidence: providerLimitFixture(),
	});
	assert.ok(
		network.textContent.includes("connection reset without a limit"),
		network.textContent,
	);
	assert.ok(!network.textContent.includes("run out of credits"));
	// Main #2572 now offers Switch model on any provider-attributed failure,
	// network included; metadata must not add a second, quota/billing action.
	const networkActions = network.querySelector("[data-provider-actions]");
	assert.ok(networkActions, "provider-attributed network keeps Switch model");
	assert.equal(networkActions.querySelectorAll("button").length, 1);
	assert.equal(
		networkActions.querySelector("button")?.textContent,
		"Switch model",
	);
	assert.equal(networkActions.querySelector("a"), null);
});

test("provider-limit summary defensively rejects evidence that bypasses the reducer", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: TS });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	t.after(() => client.clear());
	const recovery = {
		sessionId: "synthetic-provider-warning",
		switchModel: () => {},
		askFailover: () => {},
	};
	const id = "bypassed-invalid-evidence";
	const raw = "HTTP 429: original-provider-diagnostic";
	const tail = "original-provider-tail";
	const reduced = providerWarningState(providerWarningEntry(id, { raw, tail }));
	assert.equal(reduced.records[0].providerLimit, undefined);
	const bypassed = {
		...reduced,
		records: reduced.records.map((record) =>
			record.id === id
				? {
						...record,
						// Missing cached reset is invalid even though this object never
						// passed through providerLimitEvidence in the reducer.
						providerLimit: cachedSubscriptionFixture({ resets_at_ms: null }),
					}
				: record,
		),
	};
	const mounted = await mountComponent(
		t,
		providerWarningScene(bypassed, client, recovery),
	);
	const row = mounted.container.querySelector(`[data-record-id="${id}"]`);
	assert.ok(
		row,
		"the manually constructed record renders through CanonicalTranscript",
	);
	assert.ok(
		row.textContent.includes("Too many requests right now. Try again later."),
		row.textContent,
	);
	assert.ok(!row.textContent.includes("subscription limit"), row.textContent);
	assert.ok(!row.textContent.includes("run out of credits"), row.textContent);
	const assertActions = () => {
		for (const label of [
			"Switch model",
			"Ask agent about failover",
			"Open provider settings",
		]) {
			assert.ok(row.textContent.includes(label), `${label} remains available`);
		}
	};
	assertActions();
	const trigger = row.querySelector(
		'[data-calm-receipt] button[aria-expanded="false"]',
	);
	assert.ok(trigger, "the original diagnostic retains its disclosure");
	await act(async () => trigger.click());
	assert.ok(row.textContent.includes(raw), row.textContent);
	assert.ok(row.textContent.includes(tail), row.textContent);
	assertActions();
});

test("live and durable provider-limit summaries match without quota or usage lookups", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: TS });
	const raw = "HTTP 429: vendor-parity-diagnostic";
	const tail = "vendor tail diagnostic";
	const entry = providerWarningEntry("parity-warning", {
		raw,
		tail,
		evidence: cachedSubscriptionFixture({
			resets_at_ms: TS + 59 * 60_000,
		}),
	});
	const durable = providerWarningState(entry);
	const live = applyEvent(
		EMPTY_TRANSCRIPT,
		{
			type: "history_delta",
			messages: [{ ...entry.payload, id: entry.id, ts: entry.ts }],
		},
		TS,
	);
	assert.deepEqual(
		live.records[0].providerLimit,
		durable.records[0].providerLimit,
	);
	assert.equal(live.records[0].headline, durable.records[0].headline);
	assert.equal(live.records[0].detail, durable.records[0].detail);

	const originalApi = window.api;
	const originalFetch = globalThis.fetch;
	const operations = [];
	const fetchCalls = [];
	const answer = (operation) => {
		if (operation === "config.get")
			return {
				status: 200,
				body: {
					result: {
						values: { hosting: "local", model_name: "synthetic-model" },
					},
				},
			};
		if (operation === "capabilities")
			return { status: 200, body: { result: { features: {} } } };
		return { status: 404, body: { message: "not stubbed in this harness" } };
	};
	window.api = {
		desktop: {
			request: async (request) => {
				operations.push(request.op);
				return answer(request.op);
			},
		},
	};
	globalThis.fetch = async (input, init) => {
		let operation;
		try {
			operation = JSON.parse(String(init?.body ?? "{}")).op;
		} catch {
			operation = undefined;
		}
		fetchCalls.push({ url: String(input), operation });
		const response = answer(operation);
		return { ok: response.status < 400, json: async () => response };
	};
	t.after(() => {
		window.api = originalApi;
		globalThis.fetch = originalFetch;
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	t.after(() => client.clear());
	const mounted = await mountComponent(
		t,
		providerWarningScene(durable, client),
	);
	const durableRow = mounted.container.querySelector(
		'[data-record-id="parity-warning"]',
	);
	assert.ok(durableRow);
	const durableText = durableRow.textContent;
	const durableSummary = durableRow.querySelector(
		"[data-calm-receipt] button[aria-expanded]",
	)?.textContent;
	assert.ok(
		durableSummary?.includes(
			"Your subscription limit has been reached. It resets in 59 minutes.",
		),
		durableSummary,
	);
	assert.ok(!durableText.includes(raw));
	assert.ok(!durableText.includes(tail));

	await mounted.render(providerWarningScene(live, client));
	const liveRow = mounted.container.querySelector(
		'[data-record-id="parity-warning"]',
	);
	assert.ok(liveRow);
	const liveSummary = liveRow.querySelector(
		"[data-calm-receipt] button[aria-expanded]",
	)?.textContent;
	assert.equal(liveSummary, durableSummary);
	assert.equal(liveRow.textContent, durableText);
	const trigger = liveRow.querySelector('button[aria-expanded="false"]');
	assert.ok(trigger);
	await act(async () => trigger.click());
	assert.ok(liveRow.textContent.includes(raw));
	assert.ok(liveRow.textContent.includes(tail));

	const accountLookups = [
		...operations,
		...fetchCalls.flatMap((call) => [call.url, call.operation]),
	].filter(
		(value) =>
			typeof value === "string" &&
			/quota|usage|credits?|billing|account|providers\./i.test(value),
	);
	assert.deepEqual(
		accountLookups,
		[],
		"rendering structured evidence performs no quota, usage, or provider-account lookup",
	);
});

test("22. Expanding a TurnSummary keeps every receipt quiet and provides its details directly", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const page = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "g-u1",
				ts: TS / 1000,
				type: "message",
				payload: {
					kind: "message",
					role: "user",
					content: [{ text: "Coordinate release checks." }],
				},
			},
			{
				id: "g-a1",
				ts: TS / 1000 + 1,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "Initial pass complete." }],
					stop_reason: "stop",
				},
			},
			{
				id: "g-peer",
				ts: TS / 1000 + 2,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "peer_message",
					details: {
						body: "Sibling verified.",
						sender: { pid: "700", conversation_name: "sibling-session" },
					},
				},
			},
			{
				id: "g-hub",
				ts: TS / 1000 + 3,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "hub_message",
					attribution: "user",
					details: {
						direction: "to_parent",
						label: "qa-agent",
						expects_reply: true,
						body: "QA green.",
						text: "<subagent-message label='qa-agent'>\nQA green.\n</subagent-message>",
					},
				},
			},
			{
				id: "g-bridge",
				ts: TS / 1000 + 4,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "team_bridge_message",
					attribution: "user",
					details: {
						text: "Bridge msg",
						sender: { name: "Amina Patel" },
						conversation: { kind: "dm", label: "" },
					},
				},
			},
			{
				id: "g-job",
				ts: TS / 1000 + 5,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "job_result",
					attribution: "user",
					details: {
						job_id: "job-5",
						text: "background job 'lint-pass' completed:\nClean lint.",
					},
				},
			},
			{
				id: "g-monitor",
				ts: TS / 1000 + 6,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "monitor_prompt",
					details: {
						name: "review",
						checks: 9,
						text: "(monitor) 'review' m1: 1 change at 12:58 — check 9.\nWatcher found changes.",
					},
				},
			},
			{
				id: "g-a2",
				ts: TS / 1000 + 7,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "All signals confirmed." }],
					stop_reason: "stop",
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});

	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-in-group", cwd: "/tmp", epoch: 1 },
				transcript: page,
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

	const summaryBar = container.querySelector("[data-turn-summary]");
	assert.ok(summaryBar, "multi-receipt continuation folds into TurnSummary");
	const toggle = summaryBar.querySelector("button[aria-expanded]");
	await act(async () => {
		toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});

	assert.equal(summaryBar.querySelectorAll("[data-calm-receipt]").length, 5);
	for (const [id, summary, detail] of [
		["g-peer", "Message from sibling-session", "Sibling verified."],
		["g-hub", "Message from qa-agent", "Reply requested"],
		["g-bridge", "Message from Amina Patel", "Received from Amina Patel"],
		["g-job", "lint-pass · completed", "Clean lint."],
		[
			"g-monitor",
			"Monitor update · review · 1 change",
			"Watcher found changes.",
		],
	]) {
		const row = summaryBar.querySelector(`[data-record-id="${id}"]`);
		const button = row?.querySelector(
			'[data-calm-receipt] button[aria-expanded="false"]',
		);
		assert.equal(button?.textContent, summary, id);
		assert.ok(!row.textContent.includes(detail), id);
		await act(async () => button.click());
		assert.ok(row.textContent.includes(detail), id);
		assert.equal(toggle.getAttribute("aria-expanded"), "true");
	}
});

test("23. singleReceiptSenderOf handles team_bridge_message and collapsed_segment forwards receipt_sender", async (t) => {
	// A. Single collapsed team_bridge_message after a settled answer reports receiptSender.
	const singleBridgePage = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "tb-u1",
				ts: TS / 1000,
				type: "message",
				payload: {
					kind: "message",
					role: "user",
					content: [{ text: "Start" }],
				},
			},
			{
				id: "tb-a1",
				ts: TS / 1000 + 1,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "Ready." }],
					stop_reason: "stop",
				},
			},
			{
				id: "tb-msg-1",
				ts: TS / 1000 + 2,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "team_bridge_message",
					attribution: "user",
					details: {
						text: "Bridge payload",
						sender: { name: "Amina Patel" },
						conversation: { kind: "dm", label: "" },
					},
				},
			},
			{
				id: "tb-a2",
				ts: TS / 1000 + 3,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "Noted." }],
					stop_reason: "stop",
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	const bridgePlan = collapsePlan(buildRows(singleBridgePage.records, []), {});
	const bridgeSeg = bridgePlan.runs[0]?.segments.find((s) =>
		s.segmentIds.includes("tb-msg-1"),
	);
	assert.equal(bridgeSeg?.facts.receiptSender, "Amina Patel");
	assert.equal(
		buildToolGroupHeader({
			active: false,
			intents: bridgeSeg.facts.intents,
			actionCount: bridgeSeg.facts.actions,
			label: bridgeSeg.label,
			receiptSender: bridgeSeg.facts.receiptSender,
		}).text,
		"Message from Amina Patel",
	);

	// Two bridge receipts collapse as a group, so receiptSender stays null.
	const multiBridgePage = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "tb2-u1",
				ts: TS / 1000,
				type: "message",
				payload: {
					kind: "message",
					role: "user",
					content: [{ text: "Start" }],
				},
			},
			{
				id: "tb2-a1",
				ts: TS / 1000 + 1,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "Ready." }],
					stop_reason: "stop",
				},
			},
			{
				id: "tb2-m1",
				ts: TS / 1000 + 2,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "team_bridge_message",
					attribution: "user",
					details: { text: "One", sender: { name: "Amina Patel" } },
				},
			},
			{
				id: "tb2-m2",
				ts: TS / 1000 + 3,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "team_bridge_message",
					attribution: "user",
					details: { text: "Two", sender: { name: "Amina Patel" } },
				},
			},
			{
				id: "tb2-a2",
				ts: TS / 1000 + 4,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "Done." }],
					stop_reason: "stop",
				},
			},
		],
		has_more: false,
		cursor_missing: false,
	});
	const multiPlan = collapsePlan(buildRows(multiBridgePage.records, []), {});
	const multiSeg = multiPlan.runs[0]?.segments.find((s) =>
		s.segmentIds.includes("tb2-m1"),
	);
	assert.equal(multiSeg?.facts.receiptSender, null);

	// B. Server-projected collapsed_segment parses optional receipt_sender and forwards it to facts + TurnSummary.
	const baseSeg = {
		id: "seg-receipt-1",
		run_key: "u-seg",
		segment_key: "seg:seg-receipt-1",
		first_id: "peer-1",
		span_start_id: "peer-1",
		span_end_id: "peer-1",
		first_ts: TS / 1000 + 2,
		last_ts: TS / 1000 + 2,
		row_count: 1,
		paintable_count: 1,
		saw_work: false,
		is_step: true,
		closes_quietly: true,
		quiet_close_id: "q-1",
		after_answer: true,
		completed: true,
		has_narration_rows: false,
		all_cross_session: false,
		label_kind: { kind: "peer" },
		action_count: 0,
		failed_count: 0,
		worked_seconds: null,
		partial: false,
		complete: true,
		cross_session_action_count: 0,
		cross_session_worked_seconds: null,
		action_buckets: [],
		intents: [],
		group: null,
		internal: {
			receipts: 1,
			first_ts: TS / 1000 + 2,
			live: false,
			unsettled: false,
		},
		media: [],
		media_count: 0,
		stamp_ts: null,
		carries_turn_head: false,
	};
	const withSender = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			{
				id: "u-seg",
				ts: TS / 1000,
				type: "message",
				payload: { kind: "message", role: "user", content: [{ text: "Hi" }] },
			},
			{
				id: "a-seg",
				ts: TS / 1000 + 1,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [{ text: "Ready." }],
					stop_reason: "stop",
				},
			},
		],
		collapsed_segments: [
			{ ...baseSeg, receipt_sender: "  Team Bridge\u202E Scout  " },
		],
		has_more: false,
		cursor_missing: false,
	});
	const segRec = withSender.records.find((r) => r.kind === "collapsed_segment");
	assert.equal(segRec?.receiptSender, "Team Bridge Scout");
	const segPlan = collapsePlan(buildRows(withSender.records, []), {});
	const collapsedSeg = segPlan.runs[0]?.segments.find((s) =>
		s.segmentIds.includes("seg-receipt-1"),
	);
	assert.equal(collapsedSeg?.facts.receiptSender, "Team Bridge Scout");

	// Render through CanonicalTranscript to confirm TurnSummary prints "Message from Team Bridge Scout".
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const { container } = await mountComponent(
		t,
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-seg-sender", cwd: "/tmp", epoch: 1 },
				transcript: withSender,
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
	const renderedBar = container.querySelector("[data-turn-summary]");
	assert.ok(
		renderedBar?.textContent?.includes("Message from Team Bridge Scout"),
		`collapsed_segment with receipt_sender renders 'Message from Team Bridge Scout'; got: ${renderedBar?.textContent}`,
	);

	// Backwards-compatible with older cores omitting receipt_sender.
	const withoutSender = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [],
		collapsed_segments: [baseSeg],
		has_more: false,
		cursor_missing: false,
	});
	const legacySeg = withoutSender.records.find(
		(r) => r.kind === "collapsed_segment",
	);
	assert.equal(legacySeg?.receiptSender, undefined);

	// R-MINOR-1: factsOfCollapsedSegment only forwards receiptSender when actions === 0,
	// group === null, and internal.receipts <= 1 (matching factsOf / singleReceiptSenderOf).
	for (const [label, overrides] of [
		[
			"non-zero action_count suppresses receiptSender",
			{
				id: "seg-receipt-actions",
				segment_key: "seg:seg-receipt-actions",
				action_count: 2,
				action_buckets: [{ name: "read", count: 2 }],
				receipt_sender: "Should Not Leak",
			},
		],
		[
			"multi-receipt group suppresses receiptSender",
			{
				id: "seg-receipt-group",
				segment_key: "seg:seg-receipt-group",
				group: {
					key: "qg:multi",
					family: "peer",
					count: 2,
					first_ts: TS / 1000 + 2,
					last_ts: TS / 1000 + 4,
					senders: [{ label: "Scout", count: 2 }],
					actions: 0,
					failed: 0,
					open: false,
				},
				internal: {
					receipts: 2,
					first_ts: TS / 1000 + 2,
					live: false,
					unsettled: false,
				},
				receipt_sender: "Should Not Leak",
			},
		],
		[
			"internal.receipts > 1 without group suppresses receiptSender",
			{
				id: "seg-receipt-multi",
				segment_key: "seg:seg-receipt-multi",
				internal: {
					receipts: 3,
					first_ts: TS / 1000 + 2,
					live: false,
					unsettled: false,
				},
				receipt_sender: "Should Not Leak",
			},
		],
	]) {
		const page = applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries: [
				{
					id: "u-gate",
					ts: TS / 1000,
					type: "message",
					payload: { kind: "message", role: "user", content: [{ text: "Hi" }] },
				},
				{
					id: "a-gate",
					ts: TS / 1000 + 1,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [{ text: "Ready." }],
						stop_reason: "stop",
					},
				},
			],
			collapsed_segments: [{ ...baseSeg, ...overrides }],
			has_more: false,
			cursor_missing: false,
		});
		const plan = collapsePlan(buildRows(page.records, []), {});
		const seg = plan.runs[0]?.segments.find((s) =>
			s.segmentIds.includes(overrides.id),
		);
		assert.equal(seg?.facts.receiptSender, null, label);
	}
});

test("24. Wave 1 remediation: unnamed hub localized fallback, pid-only peer expandability, bdi isolation, and image spacing", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	t.after(() => {
		setLocale("en");
	});
	const mountEntries = async (entries) => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const transcript = applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries,
			has_more: false,
			cursor_missing: false,
		});
		return mountComponent(
			t,
			h(
				QueryClientProvider,
				{ client },
				h(CanonicalTranscript, {
					frontend: {
						session_id: "sess-remediation-r1",
						cwd: "/tmp",
						epoch: 1,
					},
					transcript,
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
	};

	// R-MAJOR-2: unnamed to_parent and directionless HubRow use localized fallback (never "Subagent"/"Hub").
	for (const [id, direction] of [
		["unnamed-hub-to-parent", "to_parent"],
		["unnamed-hub-bare", ""],
	]) {
		setLocale("en");
		const { container } = await mountEntries([
			{
				id,
				ts: TS / 1000,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "hub_message",
					attribution: "user",
					details: {
						direction,
						body: "Anonymous hub status update.",
						text: "Anonymous hub status update.",
					},
				},
			},
		]);
		const button = container.querySelector(
			`[data-record-id="${id}"] [data-calm-receipt] button[aria-expanded]`,
		);
		assert.equal(button?.textContent?.trim(), "Peer message", `${id} in en`);
		assert.ok(!button?.textContent?.includes("Subagent"));
		assert.ok(!button?.textContent?.includes("Hub"));

		await act(async () => {
			setLocale("es");
		});
		assert.equal(
			button?.textContent?.trim(),
			"Mensaje de par",
			`${id} localized in es`,
		);

		await act(async () => {
			setLocale("ur");
		});
		assert.equal(
			button?.textContent?.trim(),
			"ہم مرتبہ پیغام",
			`${id} localized in ur`,
		);
		setLocale("en");
	}

	// R-MINOR-2 + D2: pid-only standalone PeerRow with empty body stays expandable so `pid 92064` is reachable.
	{
		const { container } = await mountEntries([
			{
				id: "pid-only-peer",
				ts: TS / 1000,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "peer_message",
					details: {
						body: "",
						sender: { pid: "92064" },
					},
				},
			},
		]);
		const row = container.querySelector('[data-record-id="pid-only-peer"]');
		const button = row?.querySelector(
			"[data-calm-receipt] button[aria-expanded]",
		);
		assert.ok(
			button,
			"pid-only standalone peer with empty body remains expandable",
		);
		assert.equal(button?.textContent?.trim(), "Peer message");
		await act(async () => {
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		assert.equal(button?.getAttribute("aria-expanded"), "true");
		assert.ok(row?.textContent?.includes("pid 92064"));
		assert.ok(row?.querySelector('[data-calm-receipt] bdi[dir="auto"]'));
	}

	// D3: standalone HubRow with attached image wraps sibling images in spaced `mt-2` container.
	{
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const rec = {
			kind: "custom",
			id: "hub-with-img",
			ts: TS,
			customType: "hub_message",
			level: "info",
			category: null,
			provider: null,
			headline: "Screenshot attached",
			detail: null,
			text: "Screenshot attached",
			attribution: "user",
			receipt: {
				body: "See attached screenshot.",
				envelope: "",
				direction: "to_parent",
				label: "qa-agent",
				jobId: "",
				sender: {
					pid: "",
					conversationName: "",
					cwd: "",
					sessionId: "",
					modelLabel: "",
				},
				expectsReply: false,
				steer: false,
				actor: "",
				surface: "",
			},
			images: [
				{
					id: "img-1",
					data: "AAAA",
					attachment: null,
					mimeType: "image/png",
					name: "capture.png",
				},
			],
		};
		const { container } = await mountComponent(
			t,
			h(
				QueryClientProvider,
				{ client },
				h(CanonicalTranscript, {
					frontend: { session_id: "sess-hub-img", cwd: "/tmp", epoch: 1 },
					transcript: {
						...EMPTY_TRANSCRIPT,
						records: [rec],
						index: new Map([[rec.id, 0]]),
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
		const row = container.querySelector('[data-record-id="hub-with-img"]');
		const calm = row?.querySelector("[data-calm-receipt]");
		const imgWrapper = calm?.nextElementSibling;
		assert.ok(
			imgWrapper?.className?.includes("mt-2"),
			"standalone HubRow images sit inside a spaced mt-2 wrapper below the disclosure",
		);
	}
});

async function mountReceiptTranscript(t, initial, waiting = false, props = {}) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	t.after(() => client.clear());
	const scene = (transcript) =>
		h(
			QueryClientProvider,
			{ client },
			h(CanonicalTranscript, {
				frontend: { session_id: "sess-ask-wake-calm", cwd: "/tmp", epoch: 1 },
				...props,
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
	const { container, render } = await mountComponent(t, scene(initial));
	return { container, renderTranscript: (next) => render(scene(next)) };
}

test("file activities retain the target and signed changes; one disclosure reaches the inline tail", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const path = "C:\\project\\test files\\logic.ts";
	const diff = ["--- ", "+++ ", "-old", ...Array(60).fill("+new"), "+tail"];
	const records = [
		makeUser("files"),
		makeTool("read", { intent: "Checking defaults", added: 9 }),
		makeTool("edit", {
			toolName: "edit",
			args: { path, old_text: "private input" },
			intent: "Updating logic",
			added: 61,
			removed: 1,
			diff,
		}),
		makeTool("write", {
			toolName: "write",
			args: { path: "/root/new file.txt", content: "private input" },
			added: 1,
			diff: ["+created"],
		}),
		makeTool("failed", {
			toolName: "edit",
			isError: true,
			added: 9,
			output: "No match",
		}),
		makeTool("unknown", {
			toolName: "write",
			args: { content: "private input" },
		}),
		makeAssistant("done", "Checked."),
	];
	const { container } = await mountReceiptTranscript(t, {
		...EMPTY_TRANSCRIPT,
		records,
		index: new Map(records.map((r, i) => [r.id, i])),
	});
	await act(async () =>
		container.querySelector("[data-turn-summary] button").click(),
	);
	const trigger = (id) =>
		container.querySelector(
			`[data-record-id="tool:${id}"] [data-calm-receipt] button[aria-expanded]`,
		);
	const read = trigger("read");
	assert.match(read.textContent, /Checking defaults/);
	assert.match(read.textContent, /read\.ts/);
	assert.doesNotMatch(read.textContent, /src\/|\+9/);
	const edit = trigger("edit");
	assert.match(edit.textContent, /Updating logic/);
	assert.match(edit.textContent, /logic\.ts/);
	assert.doesNotMatch(edit.textContent, /project|private input/);
	assert.equal(edit.querySelector(".text-success").textContent, "+61");
	assert.equal(edit.querySelector(".text-danger").textContent, "-1");
	const write = trigger("write");
	assert.match(write.textContent, /new file\.txt/);
	assert.match(write.textContent, /\+1/);
	assert.doesNotMatch(write.textContent, /root|private input|-0/);
	assert.match(trigger("failed").textContent, /failed/);
	assert.doesNotMatch(trigger("failed").textContent, /\+9/);
	assert.doesNotMatch(trigger("unknown").textContent, /private input/);
	assert.equal(container.querySelector("[data-diff-line]"), null);
	await act(async () => edit.click());
	assert.ok(container.textContent.includes(path));
	assert.equal(container.querySelectorAll("[data-diff-line]").length, 62);
	assert.ok(container.textContent.includes("+tail"));
	await act(async () => write.click());
	assert.ok(container.textContent.includes("/root/new file.txt"));
	assert.ok(container.textContent.includes("+created"));
});

for (const childId of [null, "0f0f0f0f0f0f"]) {
	test(`a withheld giant write opens the separate ${childId ? "child" : "parent"} archive on click and reopen`, async (t) => {
		__resetTurnCollapseOpen();
		__resetWatchedRuns();
		const sessionId = "a1b2c3d4e5f6";
		const original = window.api;
		t.after(() => {
			window.api = original;
		});
		const requests = [];
		window.api = {
			desktop: {
				request: async (request) => {
					if (!request.op.endsWith(".diff")) return { status: 404, body: {} };
					requests.push(request);
					return {
						status: 200,
						body: {
							result: {
								state: "archived",
								start: 0,
								offset: 0,
								total_rows: 4,
								rows: ["--- ", "+++ ", "@@ -0,0 +1 @@", "+redacted"],
								hunk_header: null,
								next_start: 3,
								next_offset: 9,
								clipped_rows: [],
							},
						},
					};
				},
			},
		};
		// Core's test_first_and_only_huge_line_is_archived_not_lost: the
		// first row exceeds the preview budget, not the redacted archive's.
		const records = [
			makeUser("files"),
			makeTool("huge", {
				toolName: "write",
				args: { path: "/huge.txt", content: "private input" },
				diff: [
					"[output withheld: credential redaction requires a complete bounded diff]",
				],
				diffTruncatedRows: 1,
				diffFull: { state: "archived", rows: 4 },
			}),
			makeAssistant("answer", "Done."),
		];
		const { container } = await mountReceiptTranscript(
			t,
			{
				...EMPTY_TRANSCRIPT,
				records,
				index: new Map(records.map((r, i) => [r.id, i])),
			},
			false,
			childId
				? { frontend: null, attachmentScope: { sessionId, childId } }
				: { frontend: { session_id: sessionId, cwd: "/workspace", epoch: 1 } },
		);
		await act(async () =>
			container.querySelector("[data-turn-summary] button").click(),
		);
		const row = container.querySelector(
			'[data-record-id="tool:huge"] [data-calm-receipt]',
		);
		const trigger = row.querySelector("button[aria-expanded]");
		assert.equal(requests.length, 0);
		for (const count of [1, 2]) {
			await act(async () => trigger.click());
			assert.equal(requests.length, count);
			const request = requests.at(-1);
			assert.equal(request.op, childId ? "subagents.diff" : "sessions.diff");
			assert.equal(request.sessionId, sessionId);
			assert.equal(request.childId ?? null, childId);
			assert.equal(request.callId, "huge");
			assert.equal(request.start, 0);
			assert.equal(request.offset, 0);
			assert.equal(
				row.querySelector("[data-diff-history-range]")?.textContent,
				"Rows 1–2 of 2",
			);
			assert.ok(row.textContent.includes("+redacted"));
			assert.ok(row.querySelector("[data-diff-continues]"));
			for (const hidden of [
				"private input",
				"output withheld",
				"not available",
				"Back to preview",
			])
				assert.ok(!row.textContent.includes(hidden), hidden);
			await act(async () => trigger.click());
			assert.equal(row.querySelector("[data-diff-history]"), null);
		}
	});
}

test("a local filename opens its own Canvas, never the disclosure or an OS fallback", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const session = "a1b2c3d4e5f6";
	const previous = useCanonicalSessionsStore.getState().placementFacts;
	const original = window.api;
	const before = useCanvasStore.getState().conversations;
	t.after(() =>
		act(async () => {
			window.api = original;
			useCanonicalSessionsStore.setState({ placementFacts: previous });
			useCanvasStore.setState({ conversations: before });
		}),
	);
	const placement = async (locality) =>
		act(async () => {
			useCanonicalSessionsStore.setState({
				placementFacts: { [session]: { locality } },
			});
		});
	const probes = [];
	const reads = [];
	const requests = [];
	window.api = {
		probeFiles: async ([path], cwd) => {
			probes.push([path, cwd]);
			const resolved = path.startsWith("/") ? path : `${cwd}/${path}`;
			return [
				{
					input: path,
					resolved,
					exists: !path.includes("gone"),
					isFile: true,
					sizeBytes: 9,
					mtimeMs: 12,
				},
			];
		},
		readFile: async (path) => {
			reads.push(path);
			return { success: true, data: "on disk" };
		},
		desktop: {
			request: async (request) => {
				if (!request.op.endsWith(".diff")) return { status: 404, body: {} };
				requests.push(request);
				return {
					status: 200,
					body: {
						result: {
							state: "archived",
							start: 0,
							offset: 0,
							total_rows: 4,
							rows: ["--- ", "+++ ", "-before", "+after"],
							hunk_header: null,
							next_start: null,
							next_offset: null,
							clipped_rows: [],
						},
					},
				};
			},
		},
	};
	const group = async (tools, props) => {
		const records = [
			makeUser("files"),
			...tools,
			makeAssistant("answer", "Done."),
		];
		const { container } = await mountReceiptTranscript(
			t,
			{
				...EMPTY_TRANSCRIPT,
				records,
				index: new Map(records.map((r, i) => [r.id, i])),
			},
			false,
			props,
		);
		const bar = container.querySelector("[data-turn-summary] button");
		if (bar?.getAttribute("aria-expanded") === "false")
			await act(async () => bar.click());
		return (id) =>
			container.querySelector(
				`[data-record-kind="tool"][data-record-id="tool:${id}"] [data-calm-receipt]`,
			);
	};
	const file = (row) => row.querySelector('button[title="Open in canvas"]');
	const parent = await group(
		[
			makeTool("read", {
				intent: "Checking settings",
				args: { path: "docs/a file.md" },
			}),
			makeTool("long", {
				args: { path: `docs/${"long-name-".repeat(8)}config.TS` },
			}),
			makeTool("gone", { args: { path: "gone.md" } }),
			makeTool("unsupported", { args: { path: "/file.zip" } }),
			makeTool("virtual", { args: { path: "skill://virtual/file.ts" } }),
		],
		{
			conversationId: session,
			frontend: { session_id: session, cwd: "/workspace", epoch: 1 },
		},
	);
	assert.equal(file(parent("read")), null, "unknown placement");
	await placement("remote");
	assert.equal(file(parent("read")), null);
	await placement("local");
	assert.equal(file(parent("unsupported")), null);
	assert.equal(file(parent("virtual")), null);
	assert.equal(probes.length, 0, "no per-row probes");
	const read = parent("read");
	const primary = read.querySelector("button[aria-expanded]");
	assert.equal(read.querySelector("button button"), null);
	assert.ok(primary.textContent.includes("Checking settings"));
	assert.equal(
		primary.getAttribute("aria-label"),
		"Checking settings a file.md",
	);
	assert.equal(file(read).textContent, "a file.md");
	assert.equal(file(read).getAttribute("aria-label"), "a file.md");
	const long = file(parent("long"));
	assert.equal(long.querySelector(".shrink-0").textContent, ".TS");
	assert.equal(long.textContent, long.getAttribute("aria-label"));
	assert.ok(file(read).classList.contains("focus-visible:outline-offset-0!"));
	assert.ok(file(read).classList.contains("min-h-6"));
	assert.ok(file(read).classList.contains("px-1"));
	assert.ok(primary.parentElement.classList.contains("py-1"));
	assert.ok(file(read).parentElement.classList.contains("max-w-3/5"));
	await act(async () => file(read).focus());
	assert.equal(document.activeElement, file(read));
	await act(async () => file(read).click());
	assert.equal(primary.getAttribute("aria-expanded"), "false");
	assert.deepEqual(probes, [["docs/a file.md", "/workspace"]]);
	assert.deepEqual(reads, ["/workspace/docs/a file.md"]);
	const canvas = () => useCanvasStore.getState().conversations[session];
	assert.equal(canvas().files[0].content, "on disk");
	assert.equal(canvas().files[0].readMtimeMs, 12);
	await act(async () => file(read).click());
	await act(async () => file(parent("gone")).click());
	assert.equal(canvas().files.length, 1);
	assert.equal(
		reads.length,
		1,
		"reselects existing content and refuses missing files",
	);
	await act(async () => primary.click());
	assert.equal(primary.getAttribute("aria-expanded"), "true");
	assert.equal(probes.length, 3, "primary action never opens a document");

	const childId = "0f0f0f0f0f0f";
	const child = await group(
		[
			makeTool("archive", {
				toolName: "edit",
				args: null,
				details: { path: "/child/only.ts" },
				diff: ["--- ", "+++ ", "-before"],
				diffTruncatedRows: 1,
				added: 1,
				removed: 1,
				diffFull: { state: "archived", rows: 4 },
			}),
			makeTool("relative", { args: { path: "no-cwd.ts" } }),
		],
		{
			frontend: null,
			attachmentScope: { sessionId: session, childId },
			toolCanvasOwner: session,
		},
	);
	const row = child("archive");
	assert.equal(file(child("relative")), null, "never borrow the parent's cwd");
	assert.match(file(row).textContent, /only\.ts/);
	await act(async () => file(row).click());
	assert.equal(canvas().activeTabId, "doc:/child/only.ts");
	assert.equal(
		requests.length,
		0,
		"no archive fetch until the disclosure itself opens",
	);
	const trigger = row.querySelector("button[aria-expanded]");
	assert.ok(trigger.getAttribute("aria-label").includes("only.ts"));
	const description = document.getElementById(
		trigger.getAttribute("aria-describedby"),
	);
	assert.ok(description.textContent.includes("+1-1"));
	await act(async () => trigger.click());
	assert.equal(requests.length, 1);
	assert.equal(requests[0].op, "subagents.diff");
	assert.equal(requests[0].childId, childId);
	assert.equal(requests[0].callId, "archive");
	assert.ok(
		row.querySelector("[data-diff-history]").textContent.includes("+after"),
	);
	assert.equal(row.querySelector("[data-diff-view-full]"), null);
	await act(async () =>
		row.querySelector("[data-diff-history] nav button:last-of-type").click(),
	);
	assert.ok(row.querySelector("[data-diff-view-full]"));
	await act(async () => trigger.click());
	assert.equal(trigger.getAttribute("aria-expanded"), "false");
	assert.equal(row.querySelector("[data-diff-history]"), null);
	await act(async () => trigger.click());
	assert.ok(row.querySelector("[data-diff-history]"));
	assert.equal(requests.length, 2, "a rapid reopen bypasses preview again");
});

test("Urdu tool rows isolate paths, localized queued copy and Ask questions independently", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const path = "/src/config.ts";
	const question = "Deploy to staging?";
	const records = [
		makeUser("rtl-tools"),
		makeTool("path", { args: { path } }),
		makeTool("question", {
			toolName: "ask",
			args: { questions: [{ question }] },
		}),
		// A queued Ask has status copy, not a question yet. It must not take
		// the auto branch merely because its tool name is already known.
		makeTool("queued", {
			toolName: "ask",
			phase: "queued",
			args: null,
			argumentBytes: 0,
			startedAt: null,
			endedAt: null,
			durationS: null,
			output: null,
		}),
	];
	const { container } = await mountReceiptTranscript(
		t,
		{
			...EMPTY_TRANSCRIPT,
			records,
			index: new Map(records.map((r, i) => [r.id, i])),
		},
		true,
	);
	const group = container.querySelector("[data-turn-summary]");
	await act(async () =>
		group.querySelector('button[aria-expanded="false"]').click(),
	);
	const summary = (id) =>
		group.querySelector(
			`[data-record-id="tool:${id}"] [data-calm-receipt] bdi`,
		);
	const english = summary("queued").textContent;
	assert.equal(summary("queued").dir, "ltr");
	try {
		await act(async () => {
			setLocale("ur");
		});
		assert.equal(summary("path").textContent, "config.ts");
		assert.equal(summary("path").dir, "ltr");
		assert.notEqual(summary("queued").textContent, english);
		assert.equal(
			summary("queued").textContent,
			translate("ui.chat.canonical.tool.queued_empty"),
		);
		assert.equal(summary("queued").dir, "rtl");
		assert.equal(summary("question").textContent, question);
		assert.equal(summary("question").dir, "auto");
	} finally {
		await act(async () => {
			setLocale("en");
		});
	}
});

test("no-intent MCP calls retain distinct actions without disclosing stdout", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const calls = [
		{ id: "github", name: "mcp__github_get_me", arguments: {} },
		{ id: "slack", name: "mcp__slack_list_users", arguments: {} },
	];
	const message = (id, seconds, role, payload) => ({
		id,
		ts: TS / 1000 + seconds,
		type: "message",
		payload: { kind: "message", role, ...payload },
	});
	const page = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			message("request", 0, "user", {
				content: [{ text: "Check the directory." }],
			}),
			message("calls", 1, "assistant", {
				content: [],
				tool_calls: calls,
				stop_reason: "toolUse",
			}),
			...calls.map(({ id, name }, index) =>
				message(`result-${id}`, index + 2, "tool", {
					tool_call_id: id,
					tool_name: name,
					content: [{ text: `Private result from ${id}` }],
				}),
			),
			message("answer", 4, "assistant", {
				content: [{ text: "Done." }],
				stop_reason: "stop",
			}),
		],
		has_more: false,
		cursor_missing: false,
	});
	const { container } = await mountReceiptTranscript(t, page);
	const group = container.querySelector("[data-turn-summary]");
	await act(async () =>
		group.querySelector('button[aria-expanded="false"]').click(),
	);
	assert.ok(!group.textContent.includes("Private result"));
	for (const [id, action] of [
		["github", "get me"],
		["slack", "list users"],
	]) {
		const row = group.querySelector(`[data-record-id="tool:${id}"]`);
		const trigger = row.querySelector('button[aria-expanded="false"]');
		assert.equal(trigger.title, `Called ${action}`);
		assert.equal(trigger.querySelector("bdi").textContent, action);
		await act(async () => trigger.click());
		assert.ok(row.textContent.includes(`Private result from ${id}`));
	}
});

test("an open ask group keeps compose bytes, queue, running time and expanded final duration", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const start = Date.now() - 5000;
	let state = {
		...EMPTY_TRANSCRIPT,
		records: [makeUser("ask-user", "Review the options.", start)],
		index: new Map([["ask-user", 0]]),
	};
	const event = (ms, frame) => {
		state = applyEvent(
			state,
			{ tool_name: "ask", tool_call_id: "review", ...frame },
			start + ms,
		);
	};
	event(100, {
		type: "tool_call_compose",
		tool_call_id: "compose:0",
		intent: "Reviewing options",
		argument_bytes: 20,
	});
	const { container, renderTranscript } = await mountReceiptTranscript(
		t,
		state,
		true,
	);
	const group = container.querySelector("[data-turn-summary]");
	await act(async () =>
		group.querySelector('button[aria-expanded="false"]').click(),
	);
	const row = () => group.querySelector("[data-calm-receipt]");
	assert.ok(row().textContent.includes("composing · 20 B"));
	event(200, {
		type: "tool_call_compose",
		supersedes_tool_call_id: "compose:0",
		argument_bytes: 48,
		dictation_complete: true,
	});
	await renderTranscript(state);
	assert.ok(row().textContent.includes("queued · 48 B"));
	event(300, {
		type: "tool_execution_start",
		args: { questions: [{ question: "Approve staging?" }] },
		started_at_epoch: (start + 300) / 1000,
	});
	await renderTranscript(state);
	assert.ok(row().textContent.includes("Asking · Approve staging?"));
	assert.match(
		row().querySelector(".tabular-nums").textContent,
		RUNNING_SECONDS_RE,
	);
	event(7700, {
		type: "tool_execution_end",
		result: { content: [{ type: "text", text: "Approved." }] },
		is_error: false,
		duration_s: 7.4,
	});
	await renderTranscript(state);
	const trigger = row().querySelector('button[aria-expanded="false"]');
	assert.equal(trigger.title, "Asked · Approve staging?");
	assert.ok(!trigger.textContent.includes("7.4s"));
	assert.ok(!trigger.textContent.includes("Approved."));
	await act(async () => trigger.click());
	assert.equal(row().querySelector(".tabular-nums").textContent, "7.4s");
	assert.ok(row().textContent.includes("Approved."));
});

test("26. Ask and wake use the same quiet disclosure inside and outside groups", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const mountTranscript = (transcript) => mountReceiptTranscript(t, transcript);

	const clickButton = async (button) => {
		assert.ok(button, "expected interactive disclosure button");
		await act(async () => {
			button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
	};

	// A. Real internal-episode timeline: Worked bar -> standalone calm Asked -> timed-out AskCard -> Worked bar.
	{
		const page = applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries: [
				{
					id: "ep-u1",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "message",
						role: "user",
						content: [{ text: "Monitor the release and ask before cutover." }],
					},
				},
				{
					id: "ep-a1",
					ts: TS / 1000 + 1,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [{ text: "Watching the release pipeline." }],
						stop_reason: "stop",
					},
				},
				{
					id: "ep-wake",
					ts: TS / 1000 + 2,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "wake_prompt",
						details: {
							text: "(alarm) Scheduled wake w-9 (1, every 6h)\n\nCheck staging deploy health.",
						},
					},
				},
				{
					id: "ep-tool-1-call",
					ts: TS / 1000 + 3,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [],
						tool_calls: [
							{
								id: "call-bash-1",
								name: "bash",
								arguments: { command: "pnpm check-types" },
							},
						],
						stop_reason: "toolUse",
					},
				},
				{
					id: "ep-tool-1-res",
					ts: TS / 1000 + 74,
					type: "message",
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: "call-bash-1",
						tool_name: "bash",
						content: [{ text: "ok" }],
						provider_payload: { duration_s: 71 },
					},
				},
				{
					id: "ep-ask-call",
					ts: TS / 1000 + 75,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [],
						tool_calls: [
							{
								id: "call-ask-1",
								name: "ask",
								arguments: {
									questions: [
										{
											id: "q-env",
											question: "Should we proceed with the staging deploy?",
										},
									],
									timeout: "45m",
								},
							},
						],
						stop_reason: "toolUse",
					},
				},
				{
					id: "ep-ask-res",
					ts: TS / 1000 + 76,
					type: "message",
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: "call-ask-1",
						tool_name: "ask",
						content: [{ text: "Ask a-85c1 queued (timeout 45m)." }],
						provider_payload: {
							duration_s: 0.1,
							details: { status: "queued", ask_id: "a-85c1" },
						},
					},
				},
				{
					id: "ep-timeout",
					ts: TS / 1000 + 2776,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "ask_timeout",
						details: {
							ask_id: "a-85c1",
							waited_s: 2700,
							urgent: false,
							questions: [
								{
									id: "q-env",
									question: "Should we proceed with the staging deploy?",
								},
							],
						},
					},
				},
				{
					id: "ep-tool-2-call",
					ts: TS / 1000 + 2777,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [],
						tool_calls: [
							{
								id: "call-bash-2",
								name: "bash",
								arguments: { command: "pnpm build" },
							},
						],
						stop_reason: "toolUse",
					},
				},
				{
					id: "ep-tool-2-res",
					ts: TS / 1000 + 3179,
					type: "message",
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: "call-bash-2",
						tool_name: "bash",
						content: [{ text: "built" }],
						provider_payload: { duration_s: 402 },
					},
				},
				{
					id: "ep-a2",
					ts: TS / 1000 + 3180,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [{ text: "Completed the staging build after timeout." }],
						stop_reason: "stop",
					},
				},
			],
			has_more: false,
			cursor_missing: false,
		});

		const { container } = await mountTranscript(page);
		const askRow = container.querySelector(
			'[data-record-id="tool:call-ask-1"]',
		);
		assert.ok(askRow, "standalone ask tool row mounts outside TurnSummary");
		const calm = askRow.querySelector("[data-calm-receipt]");
		assert.ok(calm, "standalone ask renders CalmReceiptDisclosure");
		assert.equal(
			askRow.querySelector("[data-tool-row]"),
			null,
			"standalone ask does not render technical ToolLedgerRow",
		);
		const button = calm.querySelector("button[aria-expanded]");
		assert.equal(button?.getAttribute("aria-expanded"), "false");
		assert.equal(
			button
				?.querySelector("[data-trace-verb]")
				?.parentElement.textContent.trim(),
			"Asked · Should we proceed with the staging deploy?",
		);
		assert.equal(
			button?.getAttribute("title"),
			"Asked · Should we proceed with the staging deploy?",
		);
		assert.ok(
			!button?.textContent?.includes("45m"),
			"standalone calm ask never leaks scalar timeout 45m",
		);
		assert.ok(
			!button?.textContent?.includes("0.1s"),
			"standalone calm ask never renders technical duration",
		);
		assert.equal(
			button?.querySelector("svg.lucide-wrench"),
			null,
			"standalone calm ask omits technical wrench icon",
		);
		assert.equal(
			button?.querySelector('bdi[dir="auto"]')?.textContent,
			"Should we proceed with the staging deploy?",
			"question summary is bidi-isolated while localized verb inherits UI dir",
		);
		await clickButton(button);
		assert.equal(button?.getAttribute("aria-expanded"), "true");
		assert.ok(
			askRow.textContent?.includes("Ask a-85c1 queued (timeout 45m)."),
			"clicking standalone calm ask expands directly into ToolDetail in 1 click",
		);

		const timeoutRow = container.querySelector('[data-record-id="ep-timeout"]');
		const timeoutCard = timeoutRow?.querySelector(
			'[data-ask-receipt="ask_timeout"]',
		);
		assert.ok(timeoutCard, "timed-out ask renders bordered AskCard");
		assert.ok(
			timeoutCard.className.includes("rounded-lg") &&
				timeoutCard.className.includes("border-hairline") &&
				!timeoutCard.className.includes("border-s"),
			"timed-out ask uses bordered card style, not side-line",
		);
		assert.ok(
			timeoutCard.textContent?.includes(
				"Should we proceed with the staging deploy?",
			),
		);
	}

	// B. Standalone ask with timeout-only args, running ask, and error ask (each pinned by an internal episode boundary).
	{
		const makeAsk = (id, over = {}) => ({
			kind: "tool",
			id,
			toolCallId: id,
			toolName: "ask",
			ts: TS + 10_000,
			phase: "done",
			intent: null,
			args: { timeout: "45m" },
			argumentBytes: 18,
			notRunReason: null,
			notRunKind: null,
			neverSent: false,
			output: "Ask queued.",
			isError: false,
			durationS: 0.1,
			startedAt: TS + 10_000,
			endedAt: TS + 10_100,
			images: [],
			added: 0,
			removed: 0,
			diff: null,
			diffTruncatedRows: 0,
			diffFull: null,
			stopped: false,
			...over,
		});
		const episodePrefix = [
			{
				kind: "user",
				id: "b-u1",
				ts: TS,
				text: "Watch pipeline.",
				images: [],
			},
			{
				kind: "assistant",
				id: "b-a1",
				ts: TS + 1000,
				text: "Watching.",
				complete: true,
				streaming: false,
				stopReason: "stop",
				callsTools: false,
				error: false,
			},
			{
				kind: "wake",
				id: "b-wake",
				ts: TS + 2000,
				text: "(alarm) Scheduled wake w-1\n\nCheck deploy.",
			},
		];
		const timeoutOnly = makeAsk("ask-timeout-only");
		const runningAsk = makeAsk("ask-running", {
			phase: "running",
			args: { questions: [{ question: "Approve rollback?" }] },
			output: null,
			durationS: null,
		});
		const errorAsk = makeAsk("ask-error", {
			isError: true,
			args: { questions: [{ question: "Bad ask?" }], timeout: "45m" },
			output: "invalid ask",
		});
		for (const [rec, check] of [
			[
				timeoutOnly,
				(container) => {
					const onlyBtn = container.querySelector(
						'[data-record-id="ask-timeout-only"] [data-calm-receipt] button[aria-expanded]',
					);
					assert.equal(
						onlyBtn
							?.querySelector("[data-trace-verb]")
							?.parentElement.textContent.trim(),
						"Asked",
						"timeout-only standalone ask renders calm 'Asked' with zero '45m' leak",
					);
				},
			],
			[
				runningAsk,
				(container) => {
					const runningBtn = container.querySelector(
						'[data-record-id="ask-running"] [data-calm-receipt] button[aria-expanded]',
					);
					assert.equal(
						runningBtn
							?.querySelector("[data-trace-verb]")
							?.parentElement.textContent.trim(),
						"Asking · Approve rollback?",
						"in-flight standalone ask uses running verb 'Asking'",
					);
				},
			],
			[
				errorAsk,
				(container) => {
					const errorRow = container.querySelector(
						'[data-record-id="ask-error"]',
					);
					assert.ok(
						errorRow?.querySelector("[data-calm-receipt] .text-danger"),
					);
					assert.ok(errorRow?.textContent?.includes("Bad ask?"));
				},
			],
		]) {
			const records = [...episodePrefix, rec];
			const { container } = await mountTranscript({
				...EMPTY_TRANSCRIPT,
				records,
				index: new Map(records.map((r, i) => [r.id, i])),
			});
			check(container);
		}
	}

	const wakeLabel = (ts) =>
		`Wake at ${new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(ts)}`;
	// C. Standalone WakeRow: expandable with prompt, expandable with headline-only, and static when empty.
	{
		const wakeWithPrompt = {
			kind: "wake",
			id: "standalone-wake-prompt",
			ts: TS,
			text: "(alarm) Scheduled wake w-9 (1, every 6h) — cancel with /wake cancel w-9\n\nCheck CI status on PR #412.",
		};
		const wakeHeadlineOnly = {
			kind: "wake",
			id: "standalone-wake-head",
			ts: TS + 1000,
			text: "(alarm) Scheduled wake w-12 (2, every 1d)",
		};
		const wakeEmpty = {
			kind: "wake",
			id: "standalone-wake-empty",
			ts: TS + 2000,
			text: "",
		};
		for (const rec of [wakeWithPrompt, wakeHeadlineOnly, wakeEmpty]) {
			const { container } = await mountTranscript({
				...EMPTY_TRANSCRIPT,
				records: [rec],
				index: new Map([[rec.id, 0]]),
			});
			const row = container.querySelector(`[data-record-id="${rec.id}"]`);
			const calm = row?.querySelector("[data-calm-receipt]");
			assert.ok(calm, `${rec.id} renders CalmReceiptDisclosure`);
			assert.equal(
				row?.querySelector("[data-tool-row]"),
				null,
				`${rec.id} must not render technical ToolLedgerRow`,
			);
			const btn = calm.querySelector("button[aria-expanded]");
			if (rec.id === "standalone-wake-empty") {
				assert.equal(btn, null, "empty wake renders static dimmed line");
				assert.equal(calm.textContent?.trim(), wakeLabel(rec.ts));
			} else {
				assert.equal(btn?.textContent?.trim(), wakeLabel(rec.ts));
				assert.equal(btn?.querySelector("svg.lucide-clock"), null);
				await clickButton(btn);
				assert.equal(btn?.getAttribute("aria-expanded"), "true");
				if (rec.id === "standalone-wake-prompt") {
					assert.ok(row.textContent?.includes("w-9 (1, every 6h)"));
					assert.ok(row.textContent?.includes("Check CI status on PR #412."));
				} else {
					assert.ok(row.textContent?.includes("w-12 (2, every 1d)"));
				}
			}
		}
	}

	// D. The same controls appear inside an expanded group.
	{
		const groupedPage = applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries: [
				{
					id: "grp-aw-u1",
					ts: TS / 1000,
					type: "message",
					payload: {
						kind: "message",
						role: "user",
						content: [{ text: "Check deploy and ask me if needed." }],
					},
				},
				{
					id: "grp-aw-call-1",
					ts: TS / 1000 + 1,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [],
						tool_calls: [
							{
								id: "grp-call-ask",
								name: "ask",
								arguments: {
									questions: [{ question: "Confirm prod cutover?" }],
									timeout: "45m",
								},
							},
						],
						stop_reason: "toolUse",
					},
				},
				{
					id: "grp-aw-res-1",
					ts: TS / 1000 + 2,
					type: "message",
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: "grp-call-ask",
						tool_name: "ask",
						content: [{ text: "queued" }],
						provider_payload: { duration_s: 0.1 },
					},
				},
				{
					id: "grp-aw-wake",
					ts: TS / 1000 + 3,
					type: "message",
					payload: {
						kind: "custom",
						custom_type: "wake_prompt",
						details: {
							text: "(alarm) Scheduled wake w-3 (1, every 2h)\n\nRe-check staging.",
						},
					},
				},
				{
					id: "grp-aw-a1",
					ts: TS / 1000 + 4,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [{ text: "All checks settled." }],
						stop_reason: "stop",
					},
				},
			],
			has_more: false,
			cursor_missing: false,
		});

		const { container } = await mountTranscript(groupedPage);
		const summaryBar = container.querySelector("[data-turn-summary]");
		assert.ok(summaryBar, "turn folds into TurnSummary");
		await clickButton(summaryBar.querySelector("button[aria-expanded]"));
		assert.equal(
			summaryBar.querySelectorAll("[data-calm-receipt]").length,
			2,
			"both grouped rows use the shared disclosure",
		);
		const groupedAsk = summaryBar.querySelector(
			'[data-record-id="tool:grp-call-ask"]',
		);
		assert.ok(
			groupedAsk?.textContent?.includes("Confirm prod cutover?"),
			"grouped ask row displays the question instead of 45m",
		);
		assert.ok(
			!groupedAsk?.textContent?.includes("45m"),
			"grouped ask row never leaks 45m",
		);
		const groupedWake = summaryBar.querySelector(
			'[data-record-id="grp-aw-wake"]',
		);
		const wakeButton = groupedWake?.querySelector(
			'button[aria-expanded="false"]',
		);
		assert.equal(wakeButton?.textContent, wakeLabel(TS + 3000));
		await clickButton(wakeButton);
		assert.ok(groupedWake.textContent.includes("w-3 (1, every 2h)"));
		assert.ok(groupedWake.textContent.includes("Re-check staging."));
	}
});

test("wake group & single-wake headers, spanS>=1 guard, enriched tooltips, and TurnSummary activeElapsedBaseS", async () => {
	const T1 = new Date(2026, 11, 8, 23, 51, 0).getTime();
	const T2 = new Date(2026, 11, 9, 2, 21, 0).getTime();

	// 1. Multi-wake group with duration -> "7 wakes · worked 2m14s" + rich tooltip with intents & time range
	const multiWakeWorked = buildToolGroupHeader({
		active: false,
		intents: ["Checking inbox", "Polling deploys"],
		actionCount: 8,
		durationS: 134,
		label: "Wakes",
		labelKind: "group",
		group: { count: 7, spanS: 9000, family: "wake", firstTs: T1, lastTs: T2 },
		firstTs: T1,
		lastTs: T2,
		receiptCount: 7,
	});
	assert.equal(multiWakeWorked.text, "7 wakes · worked 2m14s");
	assert.ok(
		multiWakeWorked.tooltip?.includes("Checking inbox") &&
			multiWakeWorked.tooltip?.includes("Polling deploys") &&
			multiWakeWorked.tooltip?.includes("7 wakes") &&
			multiWakeWorked.tooltip?.includes("8 steps") &&
			multiWakeWorked.tooltip?.includes("worked 2m14s"),
		`wake group tooltip retains intents + metadata footer (got: ${multiWakeWorked.tooltip})`,
	);

	// 2. Multi-wake group with actions but unknown duration -> "7 wakes · 8 steps"
	const multiWakeSteps = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 8,
		durationS: null,
		label: "Wakes",
		labelKind: "group",
		group: { count: 7, spanS: 9000, family: "wake", firstTs: T1, lastTs: T2 },
		receiptCount: 7,
	});
	assert.equal(multiWakeSteps.text, "7 wakes · 8 steps");

	// 3. Receipt-only multi-wake group -> "3 wakes" (no "Wake messages", no bare wall-clock spanS)
	const receiptOnlyWakes = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 0,
		durationS: null,
		label: "Wakes",
		labelKind: "group",
		group: { count: 3, spanS: 7200, family: "wake", firstTs: T1, lastTs: T2 },
		receiptCount: 3,
	});
	assert.equal(receiptOnlyWakes.text, "3 wakes");
	assert.ok(
		receiptOnlyWakes.tooltip &&
			!receiptOnlyWakes.tooltip.includes("Wake messages"),
		"time window remains available in hover tooltip",
	);

	// 4. Head-cut multi-wake group -> "7+ wakes" + wakes_at_least tooltip
	const headCutWakes = buildToolGroupHeader({
		active: false,
		partial: true,
		intents: [],
		actionCount: 4,
		durationS: null,
		label: "Wakes",
		labelKind: "group",
		group: {
			count: 7,
			spanS: null,
			family: "wake",
			firstTs: null,
			lastTs: null,
		},
		receiptCount: 7,
	});
	assert.equal(headCutWakes.text, "7+ wakes");
	assert.equal(
		headCutWakes.tooltip,
		"At least 7 wakes; earlier rows of this turn are not loaded",
	);

	// 5. Single wake headers
	const singleWakeWorked = buildToolGroupHeader({
		active: false,
		intents: ["Checking status"],
		actionCount: 2,
		durationS: 5,
		label: "Wake",
		labelKind: "wake",
		firstTs: T1,
		lastTs: T1 + 5_000,
	});
	assert.equal(singleWakeWorked.text, "Wake · worked 5s");
	assert.ok(
		singleWakeWorked.tooltip?.includes("Checking status") &&
			singleWakeWorked.tooltip?.includes("2 steps") &&
			singleWakeWorked.tooltip?.includes("worked 5s"),
	);

	const singleWakeSteps = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 2,
		durationS: null,
		label: "Wake",
		labelKind: "wake",
	});
	assert.equal(singleWakeSteps.text, "Wake · 2 steps");

	const singleWakePartial = buildToolGroupHeader({
		active: false,
		partial: true,
		intents: [],
		actionCount: 2,
		durationS: null,
		label: "Wake",
		labelKind: "wake",
	});
	assert.equal(singleWakePartial.text, "Wake · 2+ steps");

	const singleWakeBare = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 0,
		durationS: null,
		label: "Wake",
		labelKind: "wake",
	});
	assert.equal(singleWakeBare.text, "Wake");

	// 6. spanS < 1 guard: non-wake quiet group never prints "0s" and preserves group metadata when intents exist
	const subSecondPeer = buildToolGroupHeader({
		active: false,
		intents: [],
		actionCount: 0,
		label: "Peer messages",
		group: { count: 2, spanS: 0.4, family: "peer" },
		receiptCount: 2,
	});
	assert.equal(subSecondPeer.text, "Peer messages · 2");
	assert.equal(subSecondPeer.text.includes("0s"), false);

	const peerWithIntents = buildToolGroupHeader({
		active: false,
		intents: ["Reading peer note"],
		actionCount: 1,
		durationS: 3,
		label: "Peer messages",
		group: { count: 2, spanS: 600, family: "peer" },
		receiptCount: 2,
	});
	assert.equal(peerWithIntents.text, "Peer messages · 2 · 10m");
	assert.ok(
		peerWithIntents.tooltip?.includes("Reading peer note") &&
			peerWithIntents.tooltip?.includes("Peer messages · 2"),
	);

	// 7. TurnSummary activeElapsedBaseS ticks honest additive time & head-cut wake aria-label uses wakes_at_least
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				h(
					TurnSummary,
					{
						recordIds: ["w1", "t1", "w2", "t2"],
						anchorRecordId: "w1",
						durationS: null,
						actionCount: 2,
						title: null,
						active: true,
						activeStartedAtMs: Date.now() - 3_000,
						activeElapsedBaseS: 8,
						intents: ["Old check", "Running new check"],
						latestIntent: "Running new check",
						open: false,
						onOpenChange: () => {},
					},
					null,
				),
			);
		});
		const liveText = host.textContent ?? "";
		assert.match(
			liveText,
			/\b1[0-4]s\b/,
			`activeElapsedBaseS (8s) + ~3s live reveals ~11s elapsed (got: ${liveText})`,
		);

		await act(async () => {
			root.render(
				h(
					TurnSummary,
					{
						recordIds: ["w1"],
						anchorRecordId: "w1",
						durationS: null,
						actionCount: 3,
						partial: true,
						title: null,
						label: "Wakes",
						labelKind: "group",
						group: { count: 7, spanS: null, family: "wake" },
						open: false,
						onOpenChange: () => {},
					},
					null,
				),
			);
		});
		const btn = host.querySelector("button[aria-expanded]");
		assert.equal(btn?.textContent?.trim(), "7+ wakes");
		assert.equal(
			btn?.getAttribute("aria-label"),
			"At least 7 wakes; earlier rows of this turn are not loaded",
		);

		// 8. R6: head-cut single wake with actions preserves Wake label on aria-label.
		await act(async () => {
			root.render(
				h(
					TurnSummary,
					{
						recordIds: ["w-hc", "t-hc-1", "t-hc-2"],
						anchorRecordId: "w-hc",
						durationS: null,
						actionCount: 2,
						partial: true,
						title: null,
						label: "Wake",
						labelKind: "wake",
						group: null,
						open: false,
						onOpenChange: () => {},
					},
					null,
				),
			);
		});
		const singlePartialBtn = host.querySelector("button[aria-expanded]");
		assert.equal(singlePartialBtn?.textContent?.trim(), "Wake · 2+ steps");
		assert.equal(
			singlePartialBtn?.getAttribute("aria-label"),
			"Wake · At least 2 actions — earlier rows of this turn are not loaded",
		);
	} finally {
		await act(async () => {
			root.unmount();
		});
		host.remove();
	}

	// 9. R1: explicit `latestIntent: null` on a close live wake thinking before its
	// first tool must not fall back to a prior lumped wake's stale intent in `intents`.
	const explicitNullIntent = buildToolGroupHeader({
		active: true,
		intents: ["Checking prior inbox"],
		latestIntent: null,
		actionCount: 1,
		label: "Wake",
		labelKind: "wake",
	});
	assert.equal(explicitNullIntent.text, "Thinking");
	assert.equal(explicitNullIntent.kind, "thinking-gap");
	assert.ok(
		explicitNullIntent.tooltip?.includes("Checking prior inbox"),
		`tooltip preserves prior lumped wake intent (got: ${explicitNullIntent.tooltip})`,
	);

	// Omitted `latestIntent` (`undefined`) still falls back to `intents` for legacy callers.
	const omittedIntent = buildToolGroupHeader({
		active: true,
		intents: ["Checking prior inbox"],
		actionCount: 1,
	});
	assert.equal(omittedIntent.text, "Checking prior inbox");
	assert.equal(omittedIntent.kind, "intent");
});
