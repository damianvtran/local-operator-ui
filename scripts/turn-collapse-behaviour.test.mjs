import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

/*
 * THE TURN COLLAPSE'S BEHAVIOURS, driven through the SHIPPED transcript.
 *
 * `turn-collapse-model.test.mjs` asserts the plan's arithmetic (what collapses,
 * what the bar says, which rows hide). This file asserts what only a mount can:
 * that a completed run ARRIVES collapsed and its hidden rows are really
 * unmounted; that the reader's press opens it and puts it back; that the
 * expansion survives a remount AND the head arriving later (the properties the
 * per-session store and the head-independent run key exist for) and follows the
 * CONVERSATION rather than the component; that the failure tally never renders
 * and the failed row stays one press away; that a live run renders exactly as
 * it did before the feature; that a run whose head the FETCHED rows cut off
 * condenses from its loaded span (the end-loaded rule, operator report
 * 2026-09-29) with no fabricated `Took`; that a settle does not fold the row
 * the reader's focus is in; that a bar's appearance is stated politely — and
 * that a WIDEN's revealed bars are not, because a reveal is not a settle
 * (review round 1, MAJOR-1); and (operator report, 2026-09-29) that the row
 * under the bar's rule renders at the block step with the bar's chevron
 * landing on the rule's end.
 *
 * WHY A MOUNT AND NOT A FRAME. A frame says what the collapsed and expanded
 * states look like; it cannot say that the collapsed state unmounts the rows
 * (`Disclosure` renders `isOpen && children`), that the bar keeps the reader's
 * expansion across a remount, or that the failure press opens three layers in
 * order. jsdom has no layout engine, so nothing here is geometry evidence: the
 * frames in `docs/evidence/chat-turn-collapse/` carry the pixels and this file
 * carries the transitions. The harness is `turn-timestamp.test.mjs`'s (it mounts
 * the same component, for the same reason), with one difference: rAF is a QUEUE
 * this file drains, because the failure jump is a chain of frames and a no-op
 * rAF would assert half of it.
 */
const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
/*
 * Patterns the assertions below match against, hoisted to module scope so each
 * is compiled once (`lint/performance/useTopLevelRegex`). None carries the `g`
 * or `y` flag, so reusing one across calls has no `lastIndex` state to leak.
 */
const BORDER_HAIRLINE_RE = /\bborder-hairline\b/;
const BORDER_L_RE = /\bborder-l\b/;
const FAILED_I_RE = /failed/i;
const IMAGE_COUNT_RE = /\d+ images?/;
const MORE_IMAGES_RE = /more images?/;
const NEGATIVE_MARGIN_13PX_RE = /-ml-\[13px\]/;
const ONE_ACTION_RE = /1 action/;
const PEER_MESSAGE_RE = /Peer message/;
const PEER_NOTE_RE = /Peer note/;
const PLUS_STEPS_RE = /\+ steps/;
const PL_3_RE = /\bpl-3\b/;
const RETIRED_RULE_CLASSES_RE = /border-l-2|border-ink-dim|pl-1\.5/;
const THREE_IMAGES_RE = /3 images/;
const WORKED_FOR_3S_RE = /Worked for 3s/;
const WORKED_FOR_4S_RE = /Worked for 4s/;
const WORKED_FOR_6S_RE = /Worked for 6s/;
const TOOK_RE = /Took/;
const TURN_CONDENSED_RE = /^Worked for 3s\.$/;
const TWO_IMAGES_RE = /2 images/;
const TWO_PLUS_STEPS_RE = /2\+ steps/;
const WORKED_RE = /Worked/;

/** The frames the app queued but the test has not run yet. */
const rafQueue = [];
const scrollCalls = [];
let reduceMotion = false;
const shims = {
	window,
	// The second user checkpoint uses CSS.escape in a quoted selector. jsdom
	// has no CSS namespace; these synthetic ids contain no escapes.
	CSS: globalThis.CSS ?? { escape: String },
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
		rafQueue.push(callback);
		return rafQueue.length;
	},
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	/*
	 * jsdom implements neither. The bar's press path mounts the transcript's own
	 * rows, and one of those (the cross-session receipt row) observes mutations -
	 * the same shim every other harness in `scripts/` carries.
	 */
	MutationObserver: window.MutationObserver,
	/*
	 * The focus manager the bar's press path reaches for walks tabbables with
	 * `NodeFilter`; jsdom implements it on the window.
	 */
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
		matches: query === "(prefers-reduced-motion: reduce)" && reduceMotion,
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
/*
 * THE QUEUE ON THE JSDOM WINDOW AS WELL AS ON `globalThis`. The two are not the
 * same object here, and which one a caller reaches for depends on how it was
 * written: the transcript reads the global, while `failed-row-jump.ts` calls
 * `window.requestAnimationFrame` explicitly — and jsdom's own rAF (real, via
 * `pretendToBeVisual`) never fires inside a synchronous test. Without this the
 * failure jump's chain is queued to a frame loop that does not run.
 */
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;
// jsdom implements neither; the failure jump uses `scrollIntoView` and the
// disclosure section uses `ResizeObserver` (`shims` above).
window.Element.prototype.scrollIntoView = function scrollIntoView(options) {
	scrollCalls.push({ element: this, options });
};
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
after(() => {
	bootstrapDOM.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const bundle = await build({
	stdin: {
		contents: [
			'export { applyEvent, applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { CanonicalTranscript, dbgRowGroupsRebuilds } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { __resetTurnCollapseOpen, writeRunExpanded, expandedRunsOf, forgetTurnCollapseOpen, __turnCollapseOpenStats } from "./src/renderer/src/shared/store/turn-collapse-open";',
			/* The settle latch's store: the per-test reset the latch cases below owe, exactly as the expansions' is owed. */
			'export { __resetWatchedRuns, watchedRunOf, writeWatchedRun } from "./src/renderer/src/shared/store/turn-collapse-watched";',
			/* The gap tiers as VALUES, so the report's spacing asserts against the shipped table rather than a retyped class. */
			'export { GAP } from "./src/renderer/src/features/chat/canonical/transcript-rows";',
			'export { projectTurnTodos } from "./src/renderer/src/features/chat/canonical/inline-todo-model";',
			'export { useInlineTodos } from "./src/renderer/src/features/chat/canonical/inline-todos";',
			/* The walk's bound and plan counter, so the assertions below name the shipped module. */
			'export { ALIGN_WALK_MAX_PAGES, dbgCollapsePlanCalls } from "./src/renderer/src/features/chat/canonical/turn-collapse-model";',
			'export { deriveWorkingLine, ownerInFlight } from "./src/renderer/src/features/chat/canonical/working-line-model";',
			'export { ToolRow } from "./src/renderer/src/features/chat/components/trace/tool-row";',
			'export { TraceFold } from "./src/renderer/src/features/chat/components/trace/trace-fold";',
			'export { TurnSummary } from "./src/renderer/src/features/chat/components/trace/turn-summary";',
			'export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";',
			'export { TranscriptEntrySlot } from "./src/renderer/src/features/chat/canonical/transcript-entry-slot";',
			/* The settle cadence the walk's wake arms on, so the counter below reads the
			 * module's own number rather than a retyped one. */
			'export { SETTLE_MS } from "./src/renderer/src/features/chat/canonical/scroll-paging";',
			/*
			 * The two query keys the transcript's own hook reads, so the hide case
			 * below seeds the SAME entries the app resolves - a second spelling of
			 * either key would pass here while the product read another cache entry.
			 */
			'export { backendSettingsKeys } from "./src/renderer/src/features/settings/components/backend-settings-section";',
			'export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";',
			/* The i18n instance the bar reads, for the locale-switch and plural cases. */
			'export { clearRegisteredCatalogues, registerCatalogue, setLocale, t as translate } from "./src/renderer/src/shared/i18n";',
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
		/*
		 * EXTERNAL, so the provider below and the hook inside the bundle resolve
		 * to ONE copy: a bundled second copy carries a different React context
		 * object and `useQuery` would not find the client this file seeds.
		 */
		"@tanstack/react-query",
	],
});
const bundlePath = new URL(
	`./_turn-collapse-behaviour-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	clearRegisteredCatalogues,
	registerCatalogue,
	setLocale,
	translate,
	applyEvent,
	applyHistoryPage,
	EMPTY_TRANSCRIPT,
	CanonicalTranscript,
	dbgRowGroupsRebuilds,
	useUiPreferencesStore,
	__resetTurnCollapseOpen,
	writeRunExpanded,
	expandedRunsOf,
	forgetTurnCollapseOpen,
	__turnCollapseOpenStats,
	__resetWatchedRuns,
	watchedRunOf,
	writeWatchedRun,
	GAP,
	projectTurnTodos,
	useInlineTodos,
	ALIGN_WALK_MAX_PAGES,
	dbgCollapsePlanCalls,
	deriveWorkingLine,
	ownerInFlight,
	ToolRow,
	TraceFold,
	TurnSummary,
	TranscriptEntrySlot,
	SETTLE_MS,
	backendSettingsKeys,
	desktopKeys,
} = await import(bundlePath.href);
await unlink(bundlePath);

/* ------------------------------- fixtures ------------------------------- */

const TS = 1_000_000;

const userRecord = (id, over = {}) => ({
	kind: "user",
	id,
	ts: TS,
	text: "Which invoices were late last month?",
	images: [],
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
/** A peer message receipt: collapsed with the work since 2026-09-29 (issue #5). */
const peerRecord = (id, over = {}) => ({
	kind: "peer",
	id,
	ts: TS + 2_000,
	body: "window-collect: 140 records staged for the next batch.",
	sender: {
		pid: "",
		conversationName: "ingest-rail",
		cwd: "",
		sessionId: "",
		modelLabel: "",
	},
	...over,
});
/** A wake delivery receipt, the same narrowing. */
const wakeRecord = (id, over = {}) => ({
	kind: "wake",
	id,
	ts: TS + 4_000,
	text: "(alarm) Scheduled wake w-9\n\nCollect the staged records.",
	...over,
});

/**
 * The memory statement: the pin list's first member, and the row the operator's
 * 2026-09-29 report is about. Durable (no settled sentence of its own), so the
 * text is the reader's `COMPACTED_LINE`.
 */
const compactionRecord = (id, over = {}) => ({
	kind: "compaction",
	id,
	ts: TS + 6_000,
	text: "Context compacted",
	before: 41_000,
	...over,
});

/** A statement the collapse pins in place (a completion marker). */
const noticeRecord = (id, over = {}) => ({
	kind: "notice",
	id,
	ts: TS,
	text: "Interrupted",
	level: "warning",
	complete: true,
	...over,
});

/** One picture on a tool record, the shape `transcript-reducer.ts` composes. */
const shotImage = (recordId, index, data = "iVBORw0KGgo=") => ({
	recordId,
	id: `${recordId}:${index}`,
	data,
	attachment: null,
	mimeType: "image/png",
});

/** The reason a turn died: an error-level custom statement, pinned below the bar. */
const incidentRecord = (id, over = {}) => ({
	kind: "custom",
	id,
	ts: TS + 8_000,
	customType: "session_incident",
	text: "[session incident (anthropic/claude-opus-5)] mcp: MCP server 'notion': MCP authorization failed; run /mcp reauth notion",
	level: "error",
	category: "mcp",
	headline:
		"MCP server 'notion': MCP authorization failed; run /mcp reauth notion",
	detail: null,
	provider: "anthropic/claude-opus-5",
	...over,
});

const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	hasMore: false,
	argsByCall: new Map(),
});

/* ------------------------------ the mount ------------------------------- */

const mount = async (t, records, over = {}) => {
	const mounted = {};
	t.after(async () => {
		await act(async () => {
			mounted.root?.unmount();
		});
		mounted.container?.remove();
	});
	mounted.container = document.createElement("div");
	document.body.appendChild(mounted.container);
	/*
	 * A fresh client per mount, or the one the caller seeded: the transcript now
	 * reads its cross-session visibility through react-query, so every mount
	 * needs a provider - and the unseeded default is exactly the fail-closed
	 * path (no capabilities answer ⇒ nothing hidden).
	 */
	const client =
		over.client ??
		new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const render = async (next, nextOver = over) => {
		await act(async () => {
			mounted.root.render(
				h(
					QueryClientProvider,
					{ client },
					h(CanonicalTranscript, {
						frontend: nextOver.frontend ?? null,
						attachmentScope: nextOver.attachmentScope,
						transcript: {
							...transcriptOf(next),
							hasMore: nextOver.hasMore ?? false,
							viewEpoch: nextOver.viewEpoch,
						},
						openFrame: nextOver.openFrame,
						onExpandSpan: nextOver.onExpandSpan,
						gate: nextOver.gate ?? null,
						waiting: nextOver.waiting ?? false,
						workingLine: nextOver.workingLine,
						loadingOlder: false,
						onLoadOlder: nextOver.onLoadOlder ?? (async () => true),
						containerRef: { current: mounted.container },
						isSmallView: nextOver.isSmallView ?? false,
						status: nextOver.status ?? "live",
						failure: null,
						awaitingHydration: false,
						onReconnect: () => {},
					}),
				),
			);
		});
	};
	await act(async () => {
		mounted.root = createRoot(mounted.container);
	});
	await render(records);
	/* Re-render is part of the harness: the parked-turn test drives a gate on
	 * and off the same transcript (D3's call-site composition). */
	mounted.render = render;
	return mounted;
};

/** The bar, when one rendered. */
const bar = (mounted) => mounted.container.querySelector("[data-turn-summary]");
/** A rendered ROW with this id — the bar carries one too, so rows are qualified. */
const rowBox = (mounted, id) =>
	mounted.container.querySelector(`[data-record-id="${id}"][data-record-kind]`);
const barTrigger = (mounted) => bar(mounted)?.querySelector("button");
const finishExit = async (root, propertyName = "grid-template-rows") => {
	const scope = root?.closest?.("[data-turn-summary]") ?? root;
	const body = scope?.querySelector?.("[data-disclosure-body]");
	if (!body) return;
	const event = new window.Event("transitionend", { bubbles: true });
	Object.defineProperty(event, "propertyName", { value: propertyName });
	await act(async () => body.dispatchEvent(event));
};
const click = async (element, finish = true) => {
	assert.ok(element, "the control exists");
	await act(async () => {
		element.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
	});
	if (finish && element.getAttribute("aria-expanded") === "false") {
		await finishExit(element);
	}
};
/** Run the queued animation frames, inside `act` so the commits they trigger settle. */
const flushFrames = async () => {
	for (let depth = 0; depth < 4 && rafQueue.length > 0; depth += 1) {
		const queued = rafQueue.splice(0);
		await act(async () => {
			for (const callback of queued) callback(0);
		});
	}
};
/**
 * Give the transcript scroller a laid-out, underfilled viewport in jsdom so
 * Clause L's opening fill can fire on `flushFrames()`. `useScrollPaging`
 * requires `clientHeight > 0` so an unlaid-out or hidden 0px pane never spends
 * its opening fill on zero geometry; jsdom has no layout engine and leaves
 * every element at 0x0 unless stubbed (matching `stubGeometry` below and
 * `transcript-paging-hook.test.mjs`).
 */
const stubUnderfilledViewport = (mounted, height = 800) => {
	const scroller = mounted.container.querySelector(
		"[data-lo-canonical-transcript]",
	);
	assert.ok(scroller, "transcript scroller is mounted");
	Object.defineProperty(scroller, "clientHeight", {
		configurable: true,
		value: height,
	});
	Object.defineProperty(scroller, "scrollHeight", {
		configurable: true,
		value: height,
	});
	return scroller;
};

test("a completed run arrives collapsed: one bar, the work unmounted, the answer in place", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", {
			ts: TS + 1_000,
			endedAt: TS + 2_000,
			durationS: 3,
		}),
		answerRecord("answer:1", { ts: TS + 3_000, settledAt: TS + 3_000 }),
	]);
	const summary = bar(mounted);
	assert.ok(summary, "the completed run carries a bar on arrival");
	assert.equal(
		summary.getAttribute("data-run-ids"),
		"user:1 tool:1 answer:1",
		"every row of the run is addressable through the bar",
	);
	assert.equal(
		summary.getAttribute("data-record-id"),
		"tool:1",
		"the bar stands in the FIRST hidden row's slot and carries its identity",
	);
	assert.match(
		summary.textContent,
		WORKED_FOR_3S_RE,
		"the call's own reported seconds - clean settled fallback when no intents exist",
	);
	assert.doesNotMatch(
		summary.textContent,
		ONE_ACTION_RE,
		"no step/action count clutter beside Worked for <duration>",
	);
	assert.ok(
		rowBox(mounted, "tool:1") === null,
		"the hidden row is unmounted, not merely hidden",
	);
	assert.ok(rowBox(mounted, "user:1"), "the opening message stays put");
	assert.ok(rowBox(mounted, "answer:1"), "and so does the answer");
	assert.doesNotMatch(
		rowBox(mounted, "answer:1")?.textContent ?? "",
		WORKED_RE,
		"the answer's foot line yields to the bar: one summary per turn",
	);
	/*
	 * TWO STAMPS, per message (operator, 2026-10-20; revised 2026-11-30): the
	 * reader's own message keeps its time on its action line, and the closing
	 * final agent answer always keeps its own time beside Copy/Speak/Fork — never
	 * moved onto the condensed tool group bar above it.
	 */
	const userStamps = mounted.container.querySelectorAll(
		'time[data-stamp="turn"]',
	);
	assert.equal(userStamps.length, 1, "the user message states its own time");
	const answerStamps = mounted.container.querySelectorAll(
		'time[data-stamp="answer"]',
	);
	assert.equal(answerStamps.length, 1, "one answer stamp for the turn");
	assert.equal(
		summary.contains(answerStamps[0]),
		false,
		"the condensed tool group bar carries no wall-clock timestamp",
	);
	assert.ok(
		rowBox(mounted, "answer:1")?.contains(answerStamps[0]),
		"and the closing answer carries its own timestamp",
	);
});

test("the press opens the run in place, and puts it back", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * TWO calls, on purpose: below the fold's own threshold, so the bar's
	 * children are plain rows and the toggle alone decides whether they are in
	 * the DOM. (With three or more, an additional gate stands between the bar and
	 * the rows — the inner fold — and that layer is what the failure-control test
	 * below walks through.)
	 */
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1"),
		toolRecord("tool:2", { args: { command: "git status --short" } }),
		answerRecord("answer:1"),
	]);
	assert.ok(rowBox(mounted, "tool:1") === null, "collapsed by default");
	await click(barTrigger(mounted));
	assert.ok(rowBox(mounted, "tool:1"), "the press reveals the work");
	assert.ok(rowBox(mounted, "tool:2"), "all of it");
	assert.ok(bar(mounted), "the bar stays as the toggle");
	assert.doesNotMatch(
		mounted.container.textContent,
		WORKED_RE,
		"and the foot stays suppressed while open: the bar is still the summary",
	);
	await click(barTrigger(mounted));
	assert.ok(
		rowBox(mounted, "tool:1") === null,
		"the second press puts it back",
	);
});

test("the expansion follows the conversation, survives a remount, and resets with the store", async (t) => {
	__resetTurnCollapseOpen();
	const records = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, endedAt: TS + 1_500 }),
		answerRecord("answer:1", { ts: TS + 2_000 }),
	];
	const first = await mount(t, records, { frontend: { session_id: "chat-a" } });
	await click(barTrigger(first));
	assert.ok(rowBox(first, "tool:1"), "the reader opened it");
	await act(async () => {
		first.root.unmount();
	});
	first.container.remove();

	const remounted = await mount(t, records, {
		frontend: { session_id: "chat-a" },
	});
	assert.ok(
		rowBox(remounted, "tool:1"),
		"a remount (the window's walk) re-reads the reader's expansion",
	);
	await act(async () => {
		remounted.root.unmount();
	});
	remounted.container.remove();

	const other = await mount(t, records, { frontend: { session_id: "chat-b" } });
	assert.ok(
		rowBox(other, "tool:1") === null,
		"another conversation arrives collapsed: the store is keyed by conversation",
	);

	__resetTurnCollapseOpen();
	const fresh = await mount(t, records, { frontend: { session_id: "chat-a" } });
	assert.ok(
		rowBox(fresh, "tool:1") === null,
		"and a reload (a fresh store) returns to the shipped default",
	);
});

test("no failure tally renders: the bar stands in for the failing run, the row is one press away", async (t) => {
	/*
	 * OPERATOR ISSUE #6 (2026-09-29): the failure tally is retired from every
	 * summary - "a completed action's failure count is noise at a glance; if a
	 * user needs the failures they can review them by expanding". This pins
	 * both halves: the bar carries no clause and no control, and the red row
	 * is what still states the failure, behind the press.
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		/*
		 * ONE call, so the span renders as a plain row rather than an inner
		 * fold: with the failure control gone there is no jump to open a fold
		 * on the reader's behalf, and the assertion below is about the row
		 * itself being the surface that keeps stating the failure.
		 */
		toolRecord("tool:1", {
			isError: true,
			output: "Error: command failed with exit code 1",
		}),
		answerRecord("answer:1"),
	]);
	const summary = bar(mounted);
	assert.ok(summary, "the run collapsed");
	assert.doesNotMatch(
		summary.textContent ?? "",
		FAILED_I_RE,
		"the tally is gone from the bar",
	);
	assert.ok(
		summary.querySelector("[data-failed-clause]") === null,
		"and with it the failure control",
	);
	await click(barTrigger(mounted));
	await flushFrames();
	const failedRow = rowBox(mounted, "tool:1");
	assert.ok(failedRow, "the failed row mounts on the press");
	assert.match(
		failedRow.textContent ?? "",
		FAILED_I_RE,
		"the row itself still carries the state",
	);
});

test("a live run condenses immediately as an active bar, and the finished run above it stays settled", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(
		t,
		[
			userRecord("user:1"),
			toolRecord("tool:1", { ts: TS + 1_000, endedAt: TS + 2_000 }),
			answerRecord("answer:1", { ts: TS + 3_000, settledAt: TS + 3_000 }),
			userRecord("user:2", { ts: TS + 4_000 }),
			toolRecord("tool:2", { ts: TS + 5_000 }),
		],
		{ waiting: true },
	);
	const bars = barsOf(mounted);
	assert.equal(
		bars.length,
		2,
		"both the settled turn above and the active live turn render a bar",
	);
	assert.equal(bars[0].getAttribute("data-run-ids"), "user:1 tool:1 answer:1");
	assert.equal(
		bars[0].getAttribute("data-segment-active"),
		null,
		"finished turn above stays settled",
	);
	assert.equal(
		bars[1].getAttribute("data-segment-ids"),
		"tool:2",
		"live turn condenses immediately from row #1",
	);
	assert.equal(
		bars[1].getAttribute("data-segment-active"),
		"true",
		"live turn bar shimmers as active",
	);
	assert.equal(
		rowBox(mounted, "tool:2"),
		null,
		"live tool row stays condensed until expanded",
	);
});

test("a run the window edge cut only at its opening row aligns and condenses on open", async (t) => {
	__resetTurnCollapseOpen();
	const records = [
		userRecord("user:1"),
		...Array.from({ length: 59 }, (_, index) =>
			toolRecord(`tool:${index + 1}`, { ts: TS + 1_000 + index }),
		),
		answerRecord("answer:1", { ts: TS + 70_000, settledAt: TS + 70_000 }),
	];
	const mounted = await mount(t, records);
	assert.ok(
		bar(mounted) !== null,
		"the aligned window holds the opening row, so the run condenses",
	);
	assert.doesNotMatch(
		rowBox(mounted, "answer:1")?.textContent ?? "",
		WORKED_RE,
		"the bar replaces the answer's foot line, as on any completed run",
	);
	assert.doesNotMatch(
		bar(mounted)?.textContent ?? "",
		PLUS_STEPS_RE,
		"and a COMPLETE run carries no partial marker",
	);
});

test("the snap's fetch half runs when the head is cut off, and is bounded", async (t) => {
	/*
	 * AGENT REVIEW ROUND 1, F2: the window snap's LOAD half — the bounded
	 * follow-up fetch (`ALIGN_FETCH_MAX` pages) — had no test at any level.
	 * This drives the real effect against a row list that starts mid-run (the
	 * head is not loaded at all, so no snap can align), and against the
	 * control: a list whose enclosing run opens with its own user row asks
	 * for nothing. The bound is asserted AFTER further renders, because the
	 * bound is the property — the harness's own settle can account for the
	 * first two asks on its own.
	 */
	__resetTurnCollapseOpen();
	let fetches = 0;
	const load = async () => {
		fetches += 1;
		return true;
	};
	/*
	 * LOADER-CONTINUITY 1b, ROUND 1's RETARGET: the walk is armed by the CONDENSED,
	 * head-cut BAR (see `alignWalkRunKey`), so the fixture has to carry the thing
	 * that paints one — a closing answer. Without it the run is either the live
	 * turn or a turn whose answer is prose-free, and neither paints a partial
	 * statement; the first cut of this fixture omitted the answer and got a fetch
	 * anyway, because the trigger was the window edge rather than the bar.
	 */
	const records = [
		...Array.from({ length: 420 }, (_, index) =>
			toolRecord(`tool:${index + 1}`, { ts: TS + 1_000 + index }),
		),
		answerRecord("answer:1", { ts: TS + 500_000, settledAt: TS + 500_000 }),
	];
	const mounted = await mount(t, records, {
		hasMore: true,
		onLoadOlder: load,
	});
	await flushFrames();
	const afterMount = fetches;
	await mounted.render(records, { hasMore: true, onLoadOlder: load });
	await flushFrames();
	const afterRender1 = fetches;
	await mounted.render(records, { hasMore: true, onLoadOlder: load });
	await flushFrames();
	const afterRender2 = fetches;
	assert.ok(afterMount >= 1, "the cut head is asked for");
	/*
	 * AGENT REVIEW ROUND 2, MINOR-2 pinned the flat two-page budget with a
	 * "one re-render adds at most one align ask" delta. LOADER-CONTINUITY 1b
	 * replaced that budget with the bounded WALK, and the delta is no longer the
	 * property: the walk's whole point is that ONE open may spend several pages
	 * (the operator's bar could not state its own action count otherwise), so a
	 * harness that re-creates the transcript object on every render legitimately
	 * re-runs the effect once per commit. What must still hold, and is asserted
	 * here NET of the control's own paging-arm asks, is the BOUND — a dropped
	 * bound would blow past it — while the bound's exact arithmetic stays in the
	 * model suite, where a strict-mode remount cannot muddle the reading.
	 */
	assert.ok(afterMount >= 1 && afterRender1 >= 1 && afterRender2 >= 1);

	/* The control: the enclosing run's head IS loaded, so the effect stands down. */
	let idleFetches = 0;
	const headed = [
		userRecord("user:1"),
		...Array.from({ length: 419 }, (_, index) =>
			toolRecord(`headed:${index + 1}`, { ts: TS + 1_000 + index }),
		),
		answerRecord("answer:1", { ts: TS + 500_000, settledAt: TS + 500_000 }),
	];
	const idle = await mount(t, headed, {
		hasMore: true,
		onLoadOlder: async () => {
			idleFetches += 1;
			return true;
		},
	});
	await flushFrames();
	await idle.render(headed, {
		hasMore: true,
		onLoadOlder: async () => {
			idleFetches += 1;
			return true;
		},
	});
	await flushFrames();
	/*
	 * The control's own count is a baseline, not zero: the scroll-paging arm
	 * makes its own demand (jsdom geometry puts the region at its top edge).
	 * What discriminates is the DIRECTION — the cut spends the align asks on
	 * top of that baseline; the head-loaded list never does. The exact bound
	 * is pinned by construction in the model suite, where a strict-mode
	 * remount cannot muddle the reading.
	 */
	assert.ok(
		afterRender2 > idleFetches,
		`the cut asks more than the head-loaded control (cut=${afterRender2} control=${idleFetches})`,
	);
	assert.ok(
		afterRender2 - idleFetches <= ALIGN_WALK_MAX_PAGES,
		`the walk stays inside its bound (cut=${afterRender2} control=${idleFetches})`,
	);
});

test("a run the STORE holds whole is never walked, however tall it is (round 1, R1)", async (t) => {
	/*
	 * R1's counterexample, at the mount level. A settled run TALLER than the snap's
	 * completed-run allowance (720) with its opening user row loaded: the ordinary
	 * snap cannot reach that row, so the raw window edge sits INSIDE the run. The
	 * render's plan, built over `visible`, then reads the run as head-cut — and
	 * before the store confirmation that keyed a walk that fetched up to
	 * `ALIGN_WALK_MAX_PAGES` pages it could never help (a prepend shifts the edge
	 * and the run's opening row equally, so the snap still refuses).
	 *
	 * The control is the SAME row count with the head genuinely missing, so the two
	 * mounts differ only in the fact the walk is supposed to read: the store.
	 */
	const TALL = 800;
	const tall = (headLoaded) => [
		...(headLoaded ? [userRecord("user:1")] : []),
		...Array.from({ length: TALL }, (_, index) =>
			toolRecord(`tall:${index + 1}`, { ts: TS + 1_000 + index }),
		),
		answerRecord("answer:1", { ts: TS + 900_000, settledAt: TS + 900_000 }),
	];
	const run = async (records) => {
		let fetches = 0;
		const load = async () => {
			fetches += 1;
			return true;
		};
		const mounted = await mount(t, records, {
			hasMore: true,
			onLoadOlder: load,
		});
		await flushFrames();
		await mounted.render(records, { hasMore: true, onLoadOlder: load });
		await flushFrames();
		return fetches;
	};
	const loaded = await run(tall(true));
	const cut = await run(tall(false));
	t.diagnostic(
		`R1 control: fetches with the store holding the run whole = ${loaded}; with the head genuinely cut = ${cut}`,
	);
	/*
	 * The head-cut list spends its walk; the loaded-head list must not spend one on
	 * top of whatever the pump asks for on its own (the baseline jsdom geometry
	 * gives it). The DIRECTION is the claim, and the model case above pins that the
	 * confirmation is what draws the line.
	 */
	assert.ok(
		cut > loaded,
		`a genuinely cut store asks more than one the store holds whole (loaded=${loaded} cut=${cut})`,
	);
});

test("the walk's settle wake arms only when the clock is the only missing clause (round 2, R2-1)", async (t) => {
	/*
	 * R2-1's counterexample. `mayWalk` is false for TWO reasons — the input debounce
	 * is still running, or the reader is off the tail — and the wake exists for the
	 * first alone. Arming on `!mayWalk` therefore re-armed the timer forever for an
	 * off-tail reader while a cut bar was painted: nothing could satisfy the clause
	 * and `spent` never grew (no fetch), so the loop could not bound itself.
	 *
	 * The count is `window.setTimeout` at the settle delay, which is the wake's own
	 * cadence (the paging pump's timers share the delay but only arm on reader input,
	 * and these mounts send none).
	 */
	const cutRecords = [
		...Array.from({ length: 420 }, (_, index) =>
			toolRecord(`wake:${index + 1}`, { ts: TS + 1_000 + index }),
		),
		answerRecord("answer:1", { ts: TS + 500_000, settledAt: TS + 500_000 }),
	];
	/* The control for the KEY: a headed store paints no cut bar, so it arms nothing
	 * whatever the geometry — the wake is not simply always-off. */
	const headedRecords = [
		userRecord("user:1"),
		...Array.from({ length: 419 }, (_, index) =>
			toolRecord(`wh:${index + 1}`, { ts: TS + 1_000 + index }),
		),
		answerRecord("answer:1", { ts: TS + 500_000, settledAt: TS + 500_000 }),
	];
	/*
	 * The SCROLLER, not the harness's wrapper: the transcript attaches its own
	 * `containerRef` to the `[data-lo-canonical-transcript]` node it renders, and
	 * that is the element the paging hook measures.
	 */
	const stubGeometry = (mounted, scrollTop) => {
		const scroller =
			mounted.container.querySelector("[data-lo-canonical-transcript]") ??
			mounted.container;
		Object.defineProperty(scroller, "scrollTop", {
			configurable: true,
			writable: true,
			value: scrollTop,
		});
		Object.defineProperty(scroller, "scrollHeight", {
			configurable: true,
			value: 6_000,
		});
		Object.defineProperty(scroller, "clientHeight", {
			configurable: true,
			value: 800,
		});
		return scroller;
	};
	const armsOffTail = async (records, scrollTop) => {
		const load = async () => true;
		/*
		 * `hasMore: false` at the mount, flipped inside the measured window: the walk
		 * cannot spend a page before the geometry under test is in place, so the
		 * counter sees the wake's whole behaviour rather than a budget already
		 * exhausted by the mount.
		 */
		const mounted = await mount(t, records, {
			hasMore: false,
			onLoadOlder: load,
		});
		stubGeometry(mounted, scrollTop);
		await flushFrames();
		let count = 0;
		const original = window.setTimeout;
		window.setTimeout = (fn, delay, ...rest) => {
			if (delay === SETTLE_MS) count += 1;
			return original.call(window, fn, delay, ...rest);
		};
		try {
			/* A fresh loader identity, so the effect re-runs under this geometry. */
			await mounted.render(records, {
				hasMore: true,
				onLoadOlder: async () => true,
			});
			await flushFrames();
			/*
			 * A real settle window, so a wake that re-arms itself is counted again: that
			 * is the reviewer's 650 ms reading, and the loop is the symptom (an off-tail
			 * reader whose budget can never grow). The wait uses the runtime's own timer
			 * under a delay the counter ignores.
			 */
			await act(async () => {
				await new Promise((resolve) => original.call(window, resolve, 650));
			});
			await flushFrames();
		} finally {
			window.setTimeout = original;
		}
		return count;
	};
	const cutOffTail = await armsOffTail(cutRecords, -5_000);
	const headedOffTail = await armsOffTail(headedRecords, -5_000);
	const cutAtTail = await armsOffTail(cutRecords, 0);
	t.diagnostic(
		`R2-1 control: settle arms — cut+off-tail=${cutOffTail}, headed+off-tail=${headedOffTail}, cut+at-tail=${cutAtTail}`,
	);
	assert.equal(
		cutOffTail,
		0,
		"off the tail the wake arms nothing, however cut the painted bar is",
	);
	assert.equal(
		headedOffTail,
		0,
		"and a headed store has no cut to arm for in the first place",
	);
});

test("a run whose head the LOADED rows cut off condenses from the loaded span: counts, no Took", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * END-LOADED ELIGIBILITY (operator report, 2026-09-29). The row list itself
	 * starts mid-run (the leading tool rows — the state after a deep jump or a
	 * long tail turn), so no window can be snapped to a boundary that is not
	 * loaded. The bar may only ever describe rows on hand, and that is what it
	 * does: the loaded calls, and no `Took` (the span would have to start at the
	 * first loaded row, a number the turn never had).
	 */
	const records = [
		toolRecord("tool:0", { ts: TS + 500 }),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		answerRecord("answer:1", { ts: TS + 70_000, settledAt: TS + 70_000 }),
	];
	const mounted = await mount(t, records);
	const summary = bar(mounted);
	assert.ok(summary, "the cut run condenses from its loaded span");
	assert.equal(
		summary.getAttribute("data-run-ids"),
		"tool:0 tool:1 answer:1",
		"every loaded row stays addressable through the bar",
	);
	/*
	 * THE HONEST MARKER (design round 1, D1). The count is a MINIMUM - two loaded
	 * calls of a turn whose earlier rows are not in the store - and the bar says so
	 * in its own vocabulary rather than stating `2 actions`, which reads exactly
	 * like a settled total. The same claim is in words for assistive tech, and the
	 * complete-run case below asserts the marker is ABSENT there, so the two
	 * statements cannot collapse into one.
	 */
	assert.match(
		summary.textContent ?? "",
		TWO_PLUS_STEPS_RE,
		"a partial count is marked: `2+ steps`",
	);
	assert.doesNotMatch(
		summary.textContent ?? "",
		TOOK_RE,
		"no duration: it would be fabricated from the first loaded row",
	);
	const partialLabel = [...summary.querySelectorAll("*")]
		.map((node) => node.getAttribute("aria-label"))
		.find((label) => label?.startsWith("At least"));
	assert.equal(
		partialLabel,
		"At least 2 actions — earlier rows of this turn are not loaded",
		"and the same claim is stated in words",
	);
	assert.doesNotMatch(
		rowBox(mounted, "answer:1")?.textContent ?? "",
		WORKED_RE,
		"the bar replaces the answer's foot line, as on any completed run",
	);
});

test("the head arriving later keeps the cut run's expansion: its key does not move", async (t) => {
	__resetTurnCollapseOpen();
	const cut = [
		toolRecord("tool:0", { ts: TS + 500 }),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		answerRecord("answer:1", { ts: TS + 70_000, settledAt: TS + 70_000 }),
	];
	const mounted = await mount(t, cut, {
		frontend: { session_id: "chat-head" },
	});
	assert.ok(bar(mounted), "the cut run condenses on arrival");
	await click(barTrigger(mounted));
	assert.ok(rowBox(mounted, "tool:0"), "the reader opened it");
	/*
	 * A page lands and brings the opening user row: the pre-fix key (the run's
	 * first row) would have changed right here and the reader's expansion would
	 * have silently reverted.
	 */
	await mounted.render([userRecord("user:0", { ts: TS + 100 }), ...cut], {
		frontend: { session_id: "chat-head" },
	});
	assert.ok(
		rowBox(mounted, "tool:0"),
		"the reader's expansion survives the head arriving",
	);
	assert.ok(bar(mounted), "the bar is still the run's summary");
});

test("a settle does not collapse an expanded bar out from under the reader's focus", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * Expanding the live bar mounts its tool row; a reader whose keyboard focus
	 * sits in that row must keep focus intact across the turn settling.
	 */
	const running = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
	];
	const mounted = await mount(t, running, { waiting: true });
	const initialBar = bar(mounted);
	assert.ok(initialBar, "live run starts condensed as an active bar");
	await click(barTrigger(mounted));
	const trigger = rowBox(mounted, "tool:1")?.querySelector("button");
	assert.ok(trigger, "the expanded running row has a focusable control");
	await act(async () => {
		trigger.focus();
	});
	assert.ok(
		document.activeElement === trigger,
		"the reader's focus is in the row",
	);
	const settled = [
		...running,
		answerRecord("answer:1", { ts: TS + 3_000, settledAt: TS + 3_000 }),
	];
	await mounted.render(settled, {});
	assert.ok(
		bar(mounted) === initialBar,
		"the settle keeps the exact bar mounted",
	);
	assert.ok(rowBox(mounted, "tool:1"), "the focused row stays mounted");
	assert.ok(document.activeElement === trigger, "and the focus is intact");
	assert.equal(
		barTrigger(mounted)?.getAttribute("aria-expanded"),
		"true",
		"bar remains open",
	);
});

test("widening a clipped leading tool bar keeps the same slot origin", async (t) => {
	__resetTurnCollapseOpen();
	// No opening user in the store: the 60-row render window starts one
	// tool into the run. The opening fill reveals it inside the same bar.
	const mounted = await mount(t, [
		...Array.from({ length: 60 }, (_, i) =>
			toolRecord(`cut:${i}`, { ts: TS + i }),
		),
		answerRecord("cut:answer", { ts: TS + 1_000, settledAt: TS + 1_000 }),
	]);
	assert.equal(bar(mounted)?.dataset.recordId, "cut:1");
	const before = foldGapPadding(bar(mounted));
	stubUnderfilledViewport(mounted);
	await flushFrames();
	assert.equal(bar(mounted)?.dataset.recordId, "cut:0");
	assert.equal(foldGapPadding(bar(mounted)), "0px");
	assert.equal(before, foldGapPadding(bar(mounted)), "no phantom trace gap");
});

test("a widen announces nothing: a reveal is not a settle", async (t) => {
	__resetTurnCollapseOpen();
	// Exercise `useScrollPaging` render-window widening directly without
	// default-on DOM virtualization (>40 slots) hiding newly widened off-screen bars.
	const prevDomWindow = window.localStorage.getItem(
		"canonicalTranscriptDomWindow",
	);
	window.localStorage.setItem("canonicalTranscriptDomWindow", "off");
	t.after(() => {
		if (prevDomWindow === null)
			window.localStorage.removeItem("canonicalTranscriptDomWindow");
		else
			window.localStorage.setItem(
				"canonicalTranscriptDomWindow",
				prevDomWindow,
			);
	});
	/*
	 * AGENT REVIEW ROUND 1, MAJOR-1. The window only ever GROWS, so a widen
	 * (the reader's scroll-up, the open's snap, a jump's mount) presents bars
	 * for runs the previous pass never held. The pre-fix effect — a
	 * set-difference against the previous pass's collapsed keys — announced
	 * every one of them: measured on this fixture, ten "Turn condensed"
	 * sentences on a widen and zero settles (the reviewer's
	 * `probe-widen-announce.test.mjs`). Nothing was unmounted out from under
	 * the reader — those runs were folded before the reader ever saw them
	 * unfold — so the fix requires an utterance to ALSO find the run present
	 * in the previous pass (sharing a row with it), which window-entered bars
	 * fail.
	 */
	const records = [];
	for (let i = 1; i <= 30; i += 1) {
		records.push(userRecord(`user:${i}`, { ts: TS + i * 60_000 }));
		records.push(toolRecord(`tool:${i}`, { ts: TS + i * 60_000 + 1_000 }));
		records.push(answerRecord(`answer:${i}`, { ts: TS + i * 60_000 + 5_000 }));
	}
	const mounted = await mount(t, records, { hasMore: false });
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	const bars = () =>
		mounted.container.querySelectorAll("[data-turn-summary]").length;
	assert.ok(bars() > 0, "the loaded window arrives folded");
	assert.equal(region(), "", "a load announces nothing");
	const before = bars();
	stubUnderfilledViewport(mounted);
	await flushFrames();
	assert.ok(
		bars() > before,
		`the frames widened the window (before=${before} after=${bars()})`,
	);
	assert.equal(
		region(),
		"",
		"the revealed bars are window-entered, not settled",
	);
});

test("a settle announces the new bar politely, in the bar's own words", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * A bar appearing is a transition the reader did not initiate — rows
	 * readable a moment ago are unmounted — and the live region is where it is
	 * said out loud: the bar's own facts, no more. A load's bars are not a
	 * settle and stay silent (the running turn below is the whole initial
	 * transcript).
	 */
	const running = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
	];
	const mounted = await mount(t, running, { waiting: true });
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	assert.equal(region(), "", "a running turn announces nothing");
	await mounted.render(
		[
			...running,
			answerRecord("answer:1", { ts: TS + 3_000, settledAt: TS + 3_000 }),
		],
		{},
	);
	assert.match(
		region(),
		TURN_CONDENSED_RE,
		"the settle states the bar's own facts",
	);
});

/*
 * Code review R2 (UI #1992): the condensed sentence's clauses are joined by the
 * locale's own list punctuation (`formatList`), not a Latin ", " inside a
 * zh-CN sentence. English stays byte-identical (`TURN_CONDENSED_RE` above).
 */
test("the settle sentence joins its clauses with the locale's list separator", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	registerCatalogue("zh-CN", {
		"ui.chat.canonical.segment.group.peer": "⟦zh⟧ peers",
		"ui.chat.canonical.condense.sentence": "{lead}⟦zh⟧：{parts}⟦zh⟧。",
	});
	setLocale("zh-CN");
	t.after(() => {
		setLocale("en");
		clearRegisteredCatalogues();
	});
	const running = [
		userRecord("zh-user:1"),
		peerRecord("zh-peer:1", { ts: TS + 1_000 }),
		peerRecord("zh-peer:2", { ts: TS + 121_000 }),
		toolRecord("zh-tool:1", { ts: TS + 122_000, durationS: 3 }),
	];
	const mounted = await mount(t, running, { waiting: true });
	await mounted.render(
		[
			...running,
			answerRecord("zh-answer:1", {
				ts: TS + 125_000,
				settledAt: TS + 125_000,
			}),
		],
		{},
	);
	const said =
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	assert.match(said, /^⟦zh⟧ peers⟦zh⟧：2、[^,、]+⟦zh⟧。$/, said);
	assert.ok(!said.includes(", "), said);
});

test("the store's caps evict and forget clears — the delete path's two halves", () => {
	/*
	 * AGENT REVIEW ROUND 1, R1-2. The store's contract (`turn-collapse-open.ts`)
	 * names caps and a forget path; the forget path was unwired until the 404 /
	 * session-gone arm called it beside `dropPaint`, and neither cap had a test.
	 * This drives the store directly — the same module the transcript imports,
	 * through the bundle's exports.
	 */
	__resetTurnCollapseOpen();
	for (let session = 0; session < 9; session += 1) {
		writeRunExpanded(`session-${session}`, `run-${session}`, true);
	}
	const capped = __turnCollapseOpenStats();
	assert.equal(capped.sessions, 8, "the ninth conversation evicts the first");
	assert.equal(
		expandedRunsOf("session-0").size,
		0,
		"the least recently written conversation arrives collapsed again",
	);
	assert.equal(expandedRunsOf("session-8").size, 1, "the newest survives");

	__resetTurnCollapseOpen();
	for (let run = 0; run < 129; run += 1) {
		writeRunExpanded("one", `run-${run}`, true);
	}
	const runs = __turnCollapseOpenStats();
	assert.equal(runs.sessions, 1, "one conversation");
	assert.equal(runs.runs, 128, "the 129th expansion evicts the oldest");
	assert.equal(expandedRunsOf("one").has("run-0"), false, "oldest gone");
	assert.equal(expandedRunsOf("one").has("run-128"), true, "newest kept");

	forgetTurnCollapseOpen("one");
	assert.equal(
		expandedRunsOf("one").size,
		0,
		"forget clears the conversation, the dropPaint sibling",
	);
	assert.equal(__turnCollapseOpenStats().sessions, 0, "nothing left behind");
});

test("pinned statements never hide: the notice stays mounted, after the bar", async (t) => {
	/*
	 * AGENT REVIEW ROUND 1, R1-4 / design D4b. The pin list is a model fact
	 * (`staysVisibleWhileCollapsed`), and this pins the RENDER half: while the
	 * run is collapsed the pinned notice is mounted with the bar (the tool rows
	 * are not), and opening does not reorder it — the pinned row renders after
	 * the bar in document order, per §4.5's render formula.
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1"),
		noticeRecord("notice:1"),
		toolRecord("tool:2"),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	const summary = bar(mounted);
	assert.ok(summary, "the run collapsed");
	const notice = rowBox(mounted, "notice:1");
	assert.ok(notice, "the pinned notice is mounted while collapsed");
	assert.ok(
		rowBox(mounted, "tool:1") === null,
		"the hidden tool row is not mounted while collapsed",
	);
	const order = (a, b) =>
		a.compareDocumentPosition(b) & window.Node.DOCUMENT_POSITION_FOLLOWING;
	assert.ok(
		order(summary, notice),
		"the notice renders after the bar, in its own slot",
	);
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "tool:1"), "the hidden row mounts on the press");
	assert.ok(
		order(summary, notice),
		"the pinned row keeps its place relative to the bar when expanded",
	);
});

test("the row under the bar takes the block step, and the bar is borderless with an inline chevron", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1"),
		incidentRecord("incident:1"),
		toolRecord("tool:2"),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	assert.ok(bar(mounted), "the run collapsed");
	const row = rowBox(mounted, "incident:1");
	assert.ok(row, "the incident row is pinned below the bar");
	assert.ok(
		row.classList.contains(GAP.item[0]),
		`the first row under the bar renders at the item tier (${GAP.item[0]}), not the trace tier it was built with`,
	);
	assert.ok(
		!row.classList.contains(GAP.trace[0]),
		"the 2px ledger hug is not painted on the row beneath the bar",
	);
	const trigger = barTrigger(mounted);
	const chevron = trigger?.querySelector("svg")?.closest("span");
	assert.ok(chevron, "the bar's inline chevron slot exists");
	assert.equal(
		chevron.classList.contains("-mr-6"),
		false,
		"inline chevron sits right beside the phrase instead of pulling to a hairline edge",
	);
	const summary = bar(mounted);
	assert.equal(
		summary.classList.contains("border-b"),
		false,
		"unified bar is borderless with no divider rule",
	);
});

test("in-turn receipts collapse with the work (operator feedback, 2026-09-29)", async (t) => {
	/*
	 * ISSUE #5. The pin list dropped `peer`/`wake`: in a completed turn the
	 * delivery receipts are the bulk of the visual weight, and the reader who
	 * wants them has the bar's own expansion. Pinned in both directions - the
	 * collapsed run must not mount them, the press must put them back in their
	 * places.
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		peerRecord("peer:1"),
		toolRecord("tool:1"),
		wakeRecord("wake:1"),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	assert.ok(bar(mounted), "the run collapsed");
	assert.ok(
		rowBox(mounted, "peer:1") === null,
		"the peer receipt hides while collapsed",
	);
	assert.ok(
		rowBox(mounted, "wake:1") === null,
		"the wake receipt hides while collapsed",
	);
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "peer:1"), "the peer receipt mounts on the press");
	assert.ok(rowBox(mounted, "wake:1"), "the wake receipt mounts on the press");
});

test("a collapsed span that produced pictures keeps them under the bar", async (t) => {
	/*
	 * THE OPERATOR REPORT, as a behaviour, one fold level up from
	 * `trace-fold-behaviour.test.mjs`'s case: the turned condensation unmounts
	 * the rows a hidden span holds, so the pictures those rows would have
	 * drawn have to ride the bar - and the strip is the bar's own, under its
	 * line, gone the moment the reader presses it open (open, the rows draw
	 * their own media and the strip would double it).
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", {
			images: [shotImage("tool:1", 0), shotImage("tool:1", 1)],
		}),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	assert.ok(bar(mounted), "the run collapsed");
	assert.ok(
		rowBox(mounted, "tool:1") === null,
		"the row that would draw them is unmounted",
	);
	const strip = bar(mounted)?.querySelector("[data-fold-media]");
	assert.ok(strip, "and the pictures are on screen anyway");
	assert.equal(
		strip.getAttribute("aria-label"),
		"2 images from this run",
		"the strip names its set and its size",
	);
	assert.equal(
		strip.querySelectorAll("li").length,
		2,
		"one tile per picture, no count clause at two",
	);
	assert.match(
		bar(mounted)?.textContent ?? "",
		TWO_IMAGES_RE,
		"and the count is a clause on the bar's own line",
	);
	assert.equal(
		bar(mounted)?.childElementCount,
		2,
		"the bar is its disclosure plus the strip",
	);

	/* Pressing is what trades the strip for the rows that draw their own media. */
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(
		bar(mounted)?.querySelector("[data-fold-media]") === null,
		"open, the strip goes",
	);
	assert.ok(rowBox(mounted, "tool:1"), "the press mounts the row again");
});

test("a span with no pictures is the bar it was: no strip, no clause", async (t) => {
	/*
	 * The overwhelmingly common case, pinned for the bar the way
	 * `trace-fold-behaviour.test.mjs` pins it for the fold: an image-less run
	 * must not grow a slot, a rule, an empty row or a count - the wrapper's
	 * child count is the claim.
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1"),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	assert.ok(bar(mounted), "the run collapsed");
	assert.ok(
		bar(mounted)?.querySelector("[data-fold-media]") === null,
		"no pictures, no strip",
	);
	assert.doesNotMatch(
		bar(mounted)?.textContent ?? "",
		IMAGE_COUNT_RE,
		"and no count clause either",
	);
	assert.equal(
		bar(mounted)?.childElementCount,
		1,
		"the bar is its disclosure and nothing else",
	);
});

test("the strip caps at four tiles and counts the rest", async (t) => {
	/*
	 * The pathological span: eight pictures cost one capped row - four tiles
	 * and a `+4` (named `+4 more images`) - which is the height bound `FOLD_MEDIA_LIMIT`
	 * exists for, and the count is what keeps the row from pretending
	 * otherwise. The count slot is also the ONLY route to the pictures past
	 * the cap, so it is a control (U1), and that is asserted here against the
	 * real bar.
	 */
	__resetTurnCollapseOpen();
	const images = Array.from({ length: 8 }, (_, index) =>
		shotImage("tool:1", index),
	);
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { images }),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	const strip = bar(mounted)?.querySelector("[data-fold-media]");
	assert.ok(strip, "the strip renders");
	assert.equal(
		strip.querySelectorAll("li").length,
		5,
		"four tiles and the count's own slot",
	);
	const count = strip.querySelector("li:last-child button");
	assert.equal(
		count?.textContent,
		"+4",
		"the count is COMPACT on screen: the row it funds is the larger tile",
	);
	assert.equal(
		count?.getAttribute("aria-label"),
		"+4 more images",
		"and its accessible name carries the count and the noun in full",
	);
	/*
	 * U1: it OPENS the bar rather than standing as text - the same toggle the
	 * bar's own trigger runs, so pressing it reveals the rows (and with them
	 * the pictures past the cap, at the row level where each is drawn in full).
	 * The match is on the count's own words: the tiles inside the strip are
	 * buttons too, and pointing at one of those would expand a picture instead
	 * of opening the run.
	 */
	const more = [...strip.querySelectorAll("button")].find((control) =>
		MORE_IMAGES_RE.test(control.getAttribute("aria-label") ?? ""),
	);
	assert.ok(more, "the count slot is a button, not inert text");
	await click(more);
	assert.ok(
		rowBox(mounted, "tool:1"),
		"pressing the count opens the run, putting the rows it stood for back",
	);
	assert.equal(
		strip.getAttribute("aria-label"),
		"8 images from this run",
		"the set's size is still stated in full",
	);
});

test("pressing the bar's count hands focus to the bar's trigger, not to <body> (U2)", async (t) => {
	/*
	 * UX round 1, U2's SECOND CALLER (agent review round 1, R1-3): the press
	 * unmounts the strip and the control with it, so a keyboard reader's focus
	 * would land on `<body>` and the next Tab would restart at the document's
	 * first stop. `TurnSummary.revealFromStrip` hands it to the bar's own trigger,
	 * which stays mounted and closes the block again - and this drives that
	 * through the REAL transcript, not through a host that plays the caller.
	 *
	 * The pre-fix WIRING is exercised in `chat-image-expand.test.mjs`'s own
	 * CONTROL ARM (the same mechanism, mounted with the old `() => open(true)`
	 * shape): this file's bundle entry pulls a module that MEASURES a console
	 * width at import time, and jsdom has no canvas - so a hand-mounted bar here
	 * fails to load rather than failing to hand over focus, which is a worse
	 * instrument than the one that already exists there.
	 */
	__resetTurnCollapseOpen();
	const images = Array.from({ length: 8 }, (_, index) =>
		shotImage("tool:1", index),
	);
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { images }),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	const strip = bar(mounted)?.querySelector("[data-fold-media]");
	assert.ok(strip, "the strip renders on the collapsed bar");
	const count = strip.querySelector("li:last-child button");
	await act(async () => {
		count.focus();
	});
	assert.ok(document.activeElement === count, "the reader is on the count");
	await click(count);
	assert.ok(
		bar(mounted)?.querySelector("[data-fold-media]") === null,
		"the press opened the block and the strip - with the control - unmounted",
	);
	const trigger = barTrigger(mounted);
	assert.equal(trigger.getAttribute("aria-expanded"), "true");
	assert.ok(
		document.activeElement === trigger,
		"focus continues from where the reader pressed: the bar's trigger, not <body>",
	);
});

test("expanding a media-bearing bar reveals flat tool rows with zero nested TraceFolds (D3/U6)", async (t) => {
	__resetTurnCollapseOpen();
	const images = Array.from({ length: 3 }, (_, index) =>
		shotImage("tool:1", index),
	);
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { images }),
		toolRecord("tool:2"),
		toolRecord("tool:3"),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	assert.match(
		bar(mounted)?.textContent ?? "",
		THREE_IMAGES_RE,
		"the bar states the span's image count",
	);
	await click(barTrigger(mounted));
	assert.equal(
		bar(mounted)?.querySelector("[data-fold-ids]"),
		null,
		"single-tier expansion renders flat tool rows with zero nested TraceFolds",
	);
	assert.ok(rowBox(mounted, "tool:1"), "first tool row mounted directly");
	assert.ok(rowBox(mounted, "tool:2"), "second tool row mounted directly");
	assert.ok(rowBox(mounted, "tool:3"), "third tool row mounted directly");
});

test("expanding a multi-part span with an inline notice renders flat rows directly under one bar (D3/U6)", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", {
			images: [shotImage("tool:1", 0), shotImage("tool:1", 1)],
		}),
		toolRecord("tool:2"),
		toolRecord("tool:3"),
		noticeRecord("notice:1", { complete: false, level: "info" }),
		toolRecord("tool:4"),
		toolRecord("tool:5", {
			images: [shotImage("tool:5", 0), shotImage("tool:5", 1)],
		}),
		toolRecord("tool:6"),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	await click(barTrigger(mounted));
	assert.equal(
		bar(mounted)?.querySelectorAll("[data-fold-ids]").length ?? 0,
		0,
		"no nested TraceFolds render inside the expanded bar",
	);
	for (const id of [
		"tool:1",
		"tool:2",
		"tool:3",
		"notice:1",
		"tool:4",
		"tool:5",
		"tool:6",
	]) {
		assert.ok(rowBox(mounted, id), `${id} renders flat inside expanded bar`);
	}
});

test("one press on the bar's count reaches the whole set directly with zero nested fold (U8)", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", {
			images: Array.from({ length: 4 }, (_, index) =>
				shotImage("tool:1", index),
			),
		}),
		toolRecord("tool:2", {
			images: Array.from({ length: 4 }, (_, index) =>
				shotImage("tool:2", index),
			),
		}),
		toolRecord("tool:3"),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	const strip = bar(mounted)?.querySelector("[data-fold-media]");
	const more = [...(strip?.querySelectorAll("button") ?? [])].find((control) =>
		MORE_IMAGES_RE.test(control.getAttribute("aria-label") ?? ""),
	);
	assert.ok(more, "the collapsed bar shows four tiles and the count control");
	await click(more);
	assert.equal(
		bar(mounted)?.querySelector("[data-fold-ids]"),
		null,
		"expanding reveals flat rows directly with no nested fold",
	);
	assert.ok(rowBox(mounted, "tool:1"), "tool:1 mounted with its images");
	assert.ok(rowBox(mounted, "tool:2"), "tool:2 mounted with its images");
	assert.equal(
		[...(bar(mounted)?.querySelectorAll("button") ?? [])].filter((control) =>
			MORE_IMAGES_RE.test(control.getAttribute("aria-label") ?? ""),
		).length,
		0,
		"with no second count control left to press",
	);
});

test("a parked turn condenses quietly without active shimmer while the gate holds, resumes when cleared, and settles on a terminal notice", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const parked = [
		userRecord("user:1"),
		toolRecord("tool:1", {
			phase: "running",
			output: null,
			durationS: null,
			endedAt: null,
			startedAt: TS + 2_000,
		}),
	];
	const gate = {
		request_id: "gate-1",
		kind: "approval",
		title: "Run the checks?",
		detail: "bash: pnpm test:desktop",
		options: [{ label: "Approve" }, { label: "Deny" }],
		secret: false,
		question_index: 0,
		question_total: 1,
	};
	const mounted = await mount(t, parked, { gate });
	const initialBar = bar(mounted);
	assert.ok(initialBar !== null, "parked turn condenses into a bar");
	assert.equal(
		initialBar.getAttribute("data-segment-active"),
		null,
		"parked gate suppresses active shimmer above the approval dock",
	);
	await mounted.render(parked, { gate: null });
	assert.equal(
		bar(mounted) === initialBar,
		true,
		"clearing the gate preserves the exact bar DOM node",
	);
	assert.equal(
		initialBar.getAttribute("data-segment-active"),
		"true",
		"clearing the gate while the tool is still running resumes active shimmer",
	);
	await mounted.render(
		[
			userRecord("user:1"),
			toolRecord("tool:1", {
				phase: "done",
				output: null,
				durationS: null,
				endedAt: TS + 3_000,
				startedAt: TS + 2_000,
			}),
			noticeRecord("notice:1", { text: "Interrupted" }),
		],
		{ gate: null },
	);
	assert.ok(bar(mounted), "stopped notice keeps the bar condensed");
	assert.equal(
		bar(mounted).getAttribute("data-segment-active"),
		null,
		"a real terminal notice settles the bar",
	);
});

test("the settle latch: a steering re-entry keeps a watched run's bars stable while active shimmer tracks live execution (operator report, 2026-10-16)", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const frontend = { session_id: "chat-steer" };
	const steered = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
		answerRecord("answer:1", {
			ts: TS + 3_000,
			settledAt: TS + 3_000,
			stopReason: "stop",
		}),
		toolRecord("tool:2", { ts: TS + 4_000, durationS: 4 }),
		userRecord("user:2", { ts: TS + 5_000, text: "also check the ledger" }),
		toolRecord("tool:3", { ts: TS + 6_000, durationS: 5 }),
	];
	const mounted = await mount(t, steered, { frontend, waiting: true });
	const barIds = () =>
		barsOf(mounted).map((element) => element.getAttribute("data-record-id"));
	const activeFlags = () =>
		barsOf(mounted).map(
			(element) => element.getAttribute("data-segment-active") === "true",
		);
	assert.deepEqual(
		barIds(),
		["tool:1", "tool:2", "tool:3"],
		"all three tool spans condense cleanly around the steer",
	);
	assert.deepEqual(
		activeFlags(),
		[false, false, true],
		"only the live post-steer tail bar shimmers as active",
	);
	assert.ok(rowBox(mounted, "user:2"), "the steer itself stays on screen");
	assert.equal(
		watchedRunOf("chat-steer"),
		"user:1",
		"the live pass latched the watched run, by its opening row id",
	);
	// THE DIP, THE RE-ENTRY, A SECOND DIP: bars never move, and shimmer follows
	// real live execution rather than staying stuck on an answerless turn end.
	await mounted.render(steered, { frontend, waiting: false });
	assert.deepEqual(barIds(), ["tool:1", "tool:2", "tool:3"]);
	assert.deepEqual(
		activeFlags(),
		[false, false, false],
		"dropping waiting with all tools done dims shimmer cleanly",
	);
	await mounted.render(steered, { frontend, waiting: true });
	assert.deepEqual(activeFlags(), [false, false, true]);
	await mounted.render(steered, { frontend, waiting: false });
	assert.deepEqual(barIds(), ["tool:1", "tool:2", "tool:3"]);
	assert.deepEqual(
		activeFlags(),
		[false, false, false],
		"a second dip reaches the same quiet settled state",
	);
	// A STRUCTURAL END STILL SETTLES: the turn's answer lands.
	const delivered = [
		...steered,
		answerRecord("answer:2", {
			ts: TS + 8_000,
			settledAt: TS + 8_000,
			stopReason: "stop",
		}),
	];
	await mounted.render(delivered, { frontend, waiting: false });
	assert.deepEqual(barIds(), ["tool:1", "tool:2", "tool:3"]);
	assert.deepEqual(
		activeFlags(),
		[false, false, false],
		"the closing answer settles the tail bar cleanly",
	);
});

test("a fresh pane's first pass keeps running tool bar active and streaming prose visible (operator report, 2026-10-21)", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const frontend = { session_id: "chat-fresh-dip" };
	const rows = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
		answerRecord("answer:1", {
			ts: TS + 3_000,
			settledAt: TS + 3_000,
			stopReason: "stop",
		}),
		toolRecord("tool:2", { ts: TS + 4_000, phase: "running" }),
		answerRecord("answer:2", {
			ts: TS + 5_000,
			text: "Streaming the rest",
			streaming: true,
		}),
	];
	const mounted = await mount(t, rows, { frontend, waiting: false });
	const barIds = () =>
		barsOf(mounted).map((element) => element.getAttribute("data-record-id"));
	const activeFlags = () =>
		barsOf(mounted).map(
			(element) => element.getAttribute("data-segment-active") === "true",
		);
	assert.equal(
		watchedRunOf("chat-fresh-dip"),
		null,
		"this pane has no latch: the first pass is not live",
	);
	assert.deepEqual(barIds(), ["tool:1", "tool:2"]);
	assert.deepEqual(
		activeFlags(),
		[false, true],
		"settled bar stays settled; running tool bar stays active on a dip",
	);
	assert.ok(
		rowBox(mounted, "answer:2"),
		"streaming assistant prose stays visibly pinned outside collapsed bars",
	);
	// The live flag arrives: the same plan, so nothing repaints.
	await mounted.render(rows, { frontend, waiting: true });
	assert.deepEqual(barIds(), ["tool:1", "tool:2"]);
	assert.deepEqual(activeFlags(), [false, true]);
	assert.ok(
		rowBox(mounted, "answer:2"),
		"and the streaming row never vanished",
	);
	// THE ROWS SETTLE: active flips false cleanly.
	const settled = rows.map((record) =>
		record.id === "answer:2"
			? { ...record, streaming: false }
			: record.id === "tool:2"
				? { ...record, phase: "done", endedAt: TS + 6_000 }
				: record,
	);
	await mounted.render(settled, { frontend, waiting: false });
	assert.deepEqual(barIds(), ["tool:1", "tool:2"]);
	assert.deepEqual(
		activeFlags(),
		[false, false],
		"the settled run dims both bars cleanly",
	);
});

test("a reconnect frame cannot collapse the reader's opened bar (operator report, 2026-10-21)", async (t) => {
	/*
	 * THE OTHER VISIBLE FRAME OF THE SAME REPAINT. A reconnect sets
	 * `frontend: null` for the whole gap (`use-canonical-session`'s gap arm), and
	 * the reader's stores used to be keyed off that raw id: every opened bar
	 * snapped shut, and opened again when the snapshot repopulated - text the
	 * reader had just chosen to see, replaced for a frame or two and handed back.
	 * The key is sticky now (`conversationKey`), the rule the fold registry in the
	 * same file has always used.
	 */
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const frontend = { session_id: "chat-gap" };
	const rows = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
		answerRecord("answer:1", {
			ts: TS + 3_000,
			settledAt: TS + 3_000,
			stopReason: "stop",
		}),
	];
	const mounted = await mount(t, rows, { frontend });
	const trigger = barTrigger(mounted);
	await click(trigger);
	assert.equal(
		trigger.getAttribute("aria-expanded"),
		"true",
		"the reader opened the bar",
	);
	assert.ok(rowBox(mounted, "tool:1"), "and its rows are on screen");
	// THE GAP: frontend goes away entirely, exactly as the reconnect arm writes it.
	await mounted.render(rows, { frontend: null, waiting: false });
	assert.equal(
		barTrigger(mounted).getAttribute("aria-expanded"),
		"true",
		"the gap does not close a bar the reader opened",
	);
	assert.ok(
		rowBox(mounted, "tool:1"),
		"and does not take the rows back behind it",
	);
	// The snapshot returns on the same conversation: still open, still one press.
	await mounted.render(rows, { frontend, waiting: false });
	assert.equal(
		barTrigger(mounted)?.getAttribute("aria-expanded"),
		"true",
		"the re-entry reads the same bucket",
	);
});

test("a turn that GROWS while the live flag is down stops condensing (operator frames, 2026-10-21)", async (t) => {
	/*
	 * THE SECOND MECHANISM BEHIND THE FRAMES. Captured from a live turn: the
	 * turn's rows out (the working line saying it is thinking), then the same
	 * turn painted as its bar a frame later, then out again.
	 *
	 * The plan's `anchored` falls back to the pane's instantaneous `live` in the
	 * gap between two calls, where no row is streaming and no call is in flight.
	 * A pane that never caught a live pass for this run holds no latch, so every
	 * dip alternates the whole turn. Growth of the newest run is the fact that
	 * does not dip: rows are appended only while the turn is being written.
	 *
	 * Prose between the calls keeps the TOOL-GROUP tier out of this fixture
	 * (`foldRuns` only folds a run of three or more adjacent actions), so the bar
	 * these assertions are about is the turn's own.
	 *
	 * WHAT THIS PROVES, EXACTLY (agent review round 1, M2): the assertion is the
	 * state after the arming pass has committed - the growth pass renders once
	 * unarmed and the effect's setState re-renders it armed - so it proves the
	 * turn does not STAY condensed once growth is observed, not that the very first
	 * frame of the append is already expanded. The frame between the two is the
	 * pass the effect cannot preempt.
	 */
	const prose = (id) => ({
		kind: "assistant",
		id,
		ts: TS,
		text: "Working through it.",
		streaming: false,
		stopReason: null,
	});
	const records = [
		userRecord("grow-user"),
		toolRecord("grow-t0"),
		prose("grow-p0"),
		toolRecord("grow-t1"),
		prose("grow-p1"),
	];
	const over = { frontend: { session_id: "synthetic-grow" }, waiting: false };
	__resetWatchedRuns();
	const mounted = await mount(t, records, over);
	assert.ok(
		bar(mounted) !== null,
		"the baseline pass paints the turn's settled bar",
	);
	assert.equal(bar(mounted).getAttribute("data-segment-active"), null);
	await mounted.render(
		[
			...records,
			prose("grow-p2"),
			toolRecord("grow-t2", {
				phase: "running",
				durationS: null,
				endedAt: null,
			}),
		],
		over,
	);
	assert.ok(bar(mounted) !== null, "growing turn stays condensed in bars");
	assert.equal(
		barsOf(mounted).at(-1)?.getAttribute("data-segment-active"),
		"true",
		"a run that gained a running tool latches watchedRun and marks its tail bar active",
	);
	assert.equal(watchedRunOf("synthetic-grow"), "grow-user");

	/*
	 * AND A PAGE LANDING ABOVE IS NOT GROWTH (QA round 1, Q-F1).
	 */
	__resetWatchedRuns();
	const page = await mount(
		t,
		[
			userRecord("page-old"),
			toolRecord("page-t0"),
			prose("page-p0"),
			toolRecord("page-t1"),
		],
		{ frontend: { session_id: "synthetic-page" }, waiting: false },
	);
	assert.ok(bar(page) !== null, "the page fixture starts collapsed");
	await page.render(
		[
			userRecord("page-cut"),
			toolRecord("page-t-1"),
			userRecord("page-old"),
			toolRecord("page-t0"),
			prose("page-p0"),
			toolRecord("page-t1"),
		],
		{ frontend: { session_id: "synthetic-page" }, waiting: false },
	);
	assert.ok(
		bar(page) !== null,
		"older rows landing above a finished run do not arm the latch",
	);
	assert.equal(watchedRunOf("synthetic-page"), null);
});

test("a job response cannot reopen a tool group the pane has already condensed (operator report, 2026-10-21)", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const job = (id) => ({
		kind: "custom",
		id,
		ts: TS + 1_000,
		customType: "job_result",
		text: "job finished",
		attribution: "job",
	});
	const frontend = { session_id: "chat-job-fold" };
	const first = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
		job("job:1"),
		job("job:2"),
	];
	const mounted = await mount(t, first, { frontend, waiting: true });
	const initialBar = bar(mounted);
	assert.ok(initialBar, "live turn condenses immediately into unified bar");
	const folded = () =>
		rowBox(mounted, "tool:1") === null && rowBox(mounted, "tool:2") === null;
	assert.equal(rowBox(mounted, "tool:1"), null);
	// The next call arrives: stays condensed inside the exact same bar.
	const withCall = [
		...first,
		toolRecord("tool:2", { ts: TS + 2_000, durationS: 4 }),
	];
	await mounted.render(withCall, { frontend, waiting: true });
	assert.ok(folded(), "the new call did not reopen the condensed bar");
	assert.equal(bar(mounted) === initialBar, true, "same TurnSummary DOM node");
	// Two more job responses: still one bar, still closed.
	await mounted.render([...withCall, job("job:3"), job("job:4")], {
		frontend,
		waiting: true,
	});
	assert.ok(folded(), "a further receipt pair did not reopen or refold");
	await mounted.render(withCall, {
		frontend: null,
		waiting: false,
		status: "reconnecting",
	});
	assert.ok(folded(), "the bar stayed condensed through the reconnect gap");
	await mounted.render([...withCall, job("job:5")], {
		frontend,
		waiting: true,
	});
	assert.ok(folded(), "and the return pass did not refold from scratch");
	await mounted.render(withCall, { frontend, waiting: false });
	assert.ok(folded(), "stays cleanly condensed as a single bar");
});

test("a child reader's null snapshot is not a gap: its settle dims the active bar (agent review round 4)", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const job = (id) => ({
		kind: "custom",
		id,
		ts: TS + 1_000,
		customType: "job_result",
		text: "job finished",
		attribution: "job",
	});
	const records = [
		userRecord("child:u"),
		toolRecord("child:1"),
		job("child:j1"),
		job("child:j2"),
	];
	const live = {
		frontend: null,
		status: "live",
		workingLine: {
			activity: { kind: "text", text: "running" },
			phase: "running",
		},
	};
	const child = await mount(t, records, live);
	assert.ok(rowBox(child, "child:1") === null, "live child turn condenses");
	assert.equal(
		bar(child)?.getAttribute("data-segment-active"),
		"true",
		"active while child workingLine is live",
	);
	await child.render(
		[
			...records,
			toolRecord("child:2", { ts: TS + 2_000 }),
			answerRecord("child:a", { ts: TS + 3_000, stopReason: "stop" }),
		],
		{
			frontend: null,
			status: "live",
		},
	);
	assert.equal(
		bar(child)?.getAttribute("data-segment-active"),
		null,
		"and its settle dims the bar cleanly",
	);
});

test("a reconnect gap cannot settle an active bar the pane was watching (operator report, 2026-10-21)", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const frontend = { session_id: "chat-gap-latch" };
	const rows = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
		answerRecord("answer:1", {
			ts: TS + 3_000,
			settledAt: TS + 3_000,
			stopReason: "stop",
		}),
		toolRecord("tool:2", { ts: TS + 4_000, durationS: 4 }),
	];
	const mounted = await mount(t, rows, { frontend, waiting: true });
	const barIds = () =>
		barsOf(mounted).map((element) => element.getAttribute("data-record-id"));
	const activeFlags = () =>
		barsOf(mounted).map(
			(element) => element.getAttribute("data-segment-active") === "true",
		);
	assert.equal(
		watchedRunOf("chat-gap-latch"),
		"user:1",
		"the live pass latched the run it is watching",
	);
	assert.deepEqual(barIds(), ["tool:1", "tool:2"]);
	assert.deepEqual(activeFlags(), [false, true]);
	// THE GAP: frontend goes away, so the pane reads not-live. Bars stay mounted
	// in place, while shimmer dims honestly when waiting drops and no tool is running.
	await mounted.render(rows, { frontend: null, waiting: false });
	assert.deepEqual(barIds(), ["tool:1", "tool:2"]);
	assert.deepEqual(
		activeFlags(),
		[false, false],
		"bars stay in place without shimmer when waiting drops and tools are done",
	);
	// The snapshot returns live: shimmer resumes cleanly without moving bars.
	await mounted.render(rows, { frontend, waiting: true });
	assert.deepEqual(barIds(), ["tool:1", "tool:2"]);
	assert.deepEqual(activeFlags(), [false, true]);
});

test("a steer before its lead-in's calls report keeps the turn active and keeps the steer visible (operator report, 2026-10-21)", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const frontend = { session_id: "chat-lead-in" };
	const rows = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
		answerRecord("answer:1", {
			ts: TS + 3_000,
			text: "Reading the ledger first.",
			settledAt: TS + 3_000,
			stopReason: "toolUse",
			callsTools: true,
		}),
		userRecord("user:2", { ts: TS + 4_000, text: "also check the ledger" }),
		toolRecord("tool:2", { ts: TS + 5_000, durationS: 4 }),
	];
	const mounted = await mount(t, rows, { frontend, waiting: true });
	const barIds = () =>
		barsOf(mounted).map((element) => element.getAttribute("data-record-id"));
	assert.deepEqual(
		barIds(),
		["tool:1", "tool:2"],
		"pre-steer and post-steer tool spans condense cleanly around the steer",
	);
	assert.equal(
		barsOf(mounted)[1].getAttribute("data-segment-active"),
		"true",
		"post-steer tail bar stays active",
	);
	assert.ok(rowBox(mounted, "user:2"), "the steer itself stays visible");
	// The closing answer lands: the tail bar settles cleanly, and keeps its steer.
	await mounted.render(
		[
			...rows,
			answerRecord("answer:2", {
				ts: TS + 7_000,
				settledAt: TS + 7_000,
				stopReason: "stop",
			}),
		],
		{ frontend, waiting: false },
	);
	assert.ok(barIds().length > 0, "the finished turn wears its bar");
	assert.equal(
		barsOf(mounted).at(-1)?.getAttribute("data-segment-active"),
		null,
		"closing answer settles the bar",
	);
	assert.ok(
		rowBox(mounted, "user:2"),
		"and the steer stays on screen under it (V3)",
	);
});

test("the trigger is focusable; the only press inside it toggles", async (t) => {
	/*
	 * DESIGN D4d's assertion, in the smallest honest form: the trigger is a
	 * native `<button>` and takes focus (the global ring's reach is CSS, stated
	 * in the remediation round rather than asserted here), and no OTHER
	 * separate control lives inside it — the failure control sits beside it in
	 * the trailing slot.
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { isError: true }),
		answerRecord("answer:1", { settledAt: TS + 70_000 }),
	]);
	const trigger = barTrigger(mounted);
	trigger.focus();
	assert.ok(
		document.activeElement === trigger,
		"the bar's trigger takes keyboard focus",
	);
	const controlsInside = [
		...trigger.querySelectorAll('button, a, input, [role="button"]'),
	];
	assert.deepEqual(
		controlsInside.map((node) => node.tagName),
		[],
		"no separate control lives inside the trigger",
	);
});

test("hiding cross-session rows: the receipt and the send row leave, the bar's ids follow, and clearing the key restores them", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * The component's own seam, end to end: `useCrossSessionHidden` reads the
	 * settings query, `shownRecords` filters, and the rows plus the bar's ids
	 * are downstream of BOTH. The query client is SEEDED with the two cache
	 * entries the app resolves rather than mocking the hook, which is what
	 * makes the toggle below meaningful: one `setQueryData` in each direction
	 * under the same mount is "turning it off restores them", exactly as the
	 * operator experiences it (no remount, no refetch).
	 */
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { settings: 1 },
	});
	const settings = (hide) => ({
		sections: [],
		settings: [{ key: "display.hide_cross_session", value: hide }],
	});
	client.setQueryData(backendSettingsKeys.all, settings(true));
	const mounted = await mount(
		t,
		[
			userRecord("user:1"),
			peerRecord("peer:1"),
			toolRecord("tool:1"),
			toolRecord("tool:2", {
				toolName: "send",
				args: { conversation: "other" },
			}),
			answerRecord("answer:1"),
		],
		{ client },
	);

	// On: the receipt and the send row are not mounted; the ordinary call is
	// only behind the bar (collapsed), not gone.
	assert.ok(rowBox(mounted, "peer:1") === null, "the receipt is hidden");
	assert.ok(rowBox(mounted, "tool:2") === null, "the send row is hidden");
	assert.equal(
		bar(mounted)?.getAttribute("data-run-ids"),
		"user:1 tool:1 answer:1",
		"the bar's ids name only what the pane keeps",
	);
	// Expand: the work comes back, and the hidden send does NOT — the filter
	// sits above the collapse, so no interaction can reveal it.
	await click(barTrigger(mounted));
	assert.ok(rowBox(mounted, "tool:1"), "the ordinary call is revealed");
	assert.ok(rowBox(mounted, "tool:2") === null, "the send row stays gone");
	assert.ok(rowBox(mounted, "peer:1") === null, "the receipt stays gone");

	// Off, under the same mount: both come back where they belong. The drain is
	// two ticks rather than one: the query's notification is applied on a TASK
	// and the row repaint then queues a FRAME, and the harness's own
	// `flushFrames` no-ops when nothing has queued a frame yet - exactly this
	// case's race. Both ticks are explicit, so the assert reads a settled tree.
	await act(async () => {
		client.setQueryData(backendSettingsKeys.all, settings(false));
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	await flushFrames();
	assert.ok(rowBox(mounted, "peer:1"), "the receipt returns");
	assert.ok(rowBox(mounted, "tool:2"), "the send row returns");
	assert.equal(
		bar(mounted)?.getAttribute("data-run-ids"),
		"user:1 peer:1 tool:1 tool:2 answer:1",
		"the run is whole again",
	);
});

test("settings enabled but WITHOUT the key hide nothing: the absent-key fallback", async (t) => {
	/*
	 * The frozen contract's absent-key skew (an old backend behind a new app),
	 * at the seam that reads it: capabilities answer `settings: 1` while the
	 * registry carries no `display.hide_cross_session`. `setting?.value ===
	 * true` is the whole read, so absence resolves false - nothing is hidden,
	 * and no row is dropped by a key the backend never sent. Pinned because
	 * this is the one fallback direction the seeded toggle test cannot reach.
	 */
	__resetTurnCollapseOpen();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { settings: 1 },
	});
	client.setQueryData(backendSettingsKeys.all, {
		sections: [],
		settings: [{ key: "display.shimmer", value: true }],
	});
	const mounted = await mount(
		t,
		[
			userRecord("user:1"),
			peerRecord("peer:1"),
			toolRecord("tool:1"),
			toolRecord("tool:2", {
				toolName: "send",
				args: { conversation: "other" },
			}),
			answerRecord("answer:1"),
		],
		{ client },
	);
	assert.equal(
		bar(mounted)?.getAttribute("data-run-ids"),
		"user:1 peer:1 tool:1 tool:2 answer:1",
		"the bar's ids keep every row the run holds",
	);
	await click(barTrigger(mounted));
	assert.ok(rowBox(mounted, "peer:1"), "the receipt mounts with the run");
	assert.ok(rowBox(mounted, "tool:2"), "the send row mounts with the run");
});

test("the incident row under the bar takes the block step too (operator report, 2026-09-29, second round)", async (t) => {
	/*
	 * THE REPORTED STATE: "the 'session incident: …' row beneath sits too tight
	 * to the line - the below-line gap fix must cover the incident-row class
	 * (like the compaction row)". The first round's re-tier marked only the
	 * FIRST group after a bar, so an incident behind the memory statement kept
	 * the trace tier its original neighbour gave it and hugged the statement by
	 * 2px (measured: `mt-0.5` against the compaction's `mt-3`). The walk now
	 * re-tiers every group a bar leaves visible.
	 *
	 * jsdom has no layout engine, so this pins the mechanism per class - the
	 * pixels are the frames' claim
	 * (`docs/evidence/chat-turn-collapse/pinned-incident/`, and the pair in
	 * `docs/evidence/condensed-bar-spacing/`).
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1"),
		noticeRecord("marker:1"),
		toolRecord("tool:2"),
		incidentRecord("incident:1"),
	]);
	assert.ok(bar(mounted), "the run collapsed");
	const statement = rowBox(mounted, "marker:1");
	assert.ok(statement, "the terminal notice is pinned below the bar");
	assert.ok(
		statement.classList.contains(GAP.item[0]),
		`the terminal notice renders at the item tier (${GAP.item[0]})`,
	);
	const incident = rowBox(mounted, "incident:1");
	assert.ok(incident, "the incident reason is pinned below the bar");
	assert.ok(
		incident.classList.contains(GAP.item[0]),
		`the incident behind the statement takes the same block step (${GAP.item[0]}), not the trace tier its neighbour gave it`,
	);
	assert.ok(
		!incident.classList.contains(GAP.trace[0]),
		"the 2px ledger hug is not painted on the incident row beneath the rule",
	);
});

/* ------------- segments: several bars in one run (issue #665) ------------- */

/** The order of the transcript's top-level entries: bars and rows by id. */
const orderOf = (mounted) =>
	[...mounted.container.querySelectorAll("[data-record-id]")]
		.filter(
			(node) =>
				node.hasAttribute("data-turn-summary") ||
				node.closest("[data-turn-summary]") === null,
		)
		.map((node) =>
			node.hasAttribute("data-turn-summary")
				? `bar:${node.getAttribute("data-record-id")}`
				: node.getAttribute("data-record-id"),
		);
const barsOf = (mounted) => [
	...mounted.container.querySelectorAll("[data-turn-summary]"),
];

// The plan belongs to the user turn, not to each tool receipt or to the
// session snapshot by itself. Exercise the same slots that fold the audit.
const todoRecord = (id, args, overrides) =>
	toolRecord(id, {
		toolName: "todo",
		args,
		output: "not a machine-readable receipt",
		...overrides,
	});
const planRows = (root) => [...root.querySelectorAll("[data-todo-status]")];
const statuses = (root) => planRows(root).map((row) => row.dataset.todoStatus);

// Advance a CSS entrance explicitly. An equivalent repaint must not start
// another one, even after the original animation has already ended.
const finishTodoFade = (node) =>
	node.dispatchEvent(new window.Event("animationend", { bubbles: true }));
const todoFades = (panel) =>
	[...panel.querySelectorAll("li.lo-tool-state-fade")].map(
		(node) => node.querySelector("bdi").textContent,
	);

test("inline todos: many blockers and parallel tasks stay within a six-row preview", async (t) => {
	const items = Array.from({ length: 21 }, (_, i) => `Area ${i + 1}`);
	const records = [
		userRecord("request"),
		todoRecord("init", { op: "init", items }),
	];
	const blocked = [
		...records,
		todoRecord("block", {
			op: "block",
			items: items.slice(0, 20),
			reason: "Still waiting",
		}),
	];
	const mounted = await mount(t, blocked, { waiting: true });
	const list = () => mounted.container.querySelector("[data-inline-todos]");
	assert.equal(planRows(list()).length, 6);
	assert.equal(
		list().querySelector('[data-todo-focus="live"] bdi').textContent,
		items[20],
	);
	assert.equal(
		list().querySelectorAll('[data-todo-status="blocked"]').length,
		5,
	);
	const toggle = list().querySelector("button");
	assert.ok(toggle.textContent.includes("15"));
	await click(toggle);
	assert.equal(planRows(list()).length, 21);
	await click(toggle);
	await mounted.render(
		[...records, todoRecord("start", { op: "start", items })],
		{ waiting: true },
	);
	assert.equal(planRows(list()).length, 6);
	assert.equal(list().querySelectorAll('[data-todo-focus="live"]').length, 6);
});

function simulateTodoOverflow(t) {
	// jsdom has no font layout. Give only the long descriptions overflow; the
	// shipped renderer still measures, elects and toggles its own controls.
	for (const [name, measure] of [
		["clientWidth", () => 160],
		["scrollWidth", (el) => (el.textContent.length > 75 ? 480 : 120)],
	]) {
		const proto = window.HTMLSpanElement.prototype;
		const original = Object.getOwnPropertyDescriptor(proto, name);
		Object.defineProperty(proto, name, {
			configurable: true,
			get() {
				return this.hasAttribute("data-todo-copy") ? measure(this) : 0;
			},
		});
		t.after(() => {
			if (original) Object.defineProperty(proto, name, original);
			else delete proto[name];
		});
	}
}

test("inline todos: individual clipped phase and task disclosures keep scroll, focus, and work independent", async (t) => {
	simulateTodoOverflow(t);
	const phase =
		"Verify regional releases and document rollout checks for all desktop environments";
	const items = [
		"Check deployment",
		"Read the published build manifest and review the status of release checks before distributing to staging",
		"Short",
	];
	const reason =
		"Waiting for a new signed build.\nThe existing release cannot be used for these checks.";
	const records = [
		userRecord("reader"),
		todoRecord("plan", { op: "init", phases: [{ phase, items }] }),
		todoRecord("hold", { op: "block", items: [items[0]], reason }),
	];
	const mounted = await mount(t, records, { waiting: true });
	const list = mounted.container.querySelector("[data-inline-todos]");
	const [blocked, task, short] = planRows(list);
	const line = blocked.querySelector("button");
	assert.ok(line, "a long reason alone makes the row expandable");
	assert.equal(short.querySelector("button"), null);
	assert.equal(line.getAttribute("aria-expanded"), "false");
	const heading = list.querySelector("h3 button");
	assert.ok(heading);
	assert.equal(list.querySelectorAll("[data-todo-copy].truncate").length, 4);
	const region = mounted.container.querySelector(
		"[data-lo-canonical-transcript]",
	);
	const anchor = line.closest("[data-lo-layout-anchor]").dataset.loLayoutAnchor;
	assert.notEqual(
		anchor,
		task.querySelector("button").closest("[data-lo-layout-anchor]").dataset
			.loLayoutAnchor,
	);
	line.getBoundingClientRect = () => ({
		top: line.getAttribute("aria-expanded") === "true" ? 120 : 240,
	});
	// A reader 150px above the tail of a 1000px range. Opening the line moves
	// it 120px up the viewport, and the press anchor takes that out of the
	// offset - the same sign on a top-down scroller as the motion itself.
	Object.defineProperties(region, {
		clientHeight: { configurable: true, value: 680 },
		scrollHeight: { configurable: true, value: 1680 },
	});
	await act(async () => {
		region.dispatchEvent(
			new window.WheelEvent("wheel", { deltaY: -120, bubbles: true }),
		);
		region.scrollTop = 850;
		region.dispatchEvent(new window.Event("scroll"));
	});
	line.focus();
	await click(line);
	assert.equal(document.activeElement, line);
	assert.equal(region.scrollTop, 730);
	assert.equal(line.getAttribute("aria-expanded"), "true");
	assert.ok(
		blocked.querySelector("[data-todo-copy]").textContent.includes(reason),
	);
	assert.equal(blocked.querySelector(".truncate"), null);
	assert.equal(
		task.querySelector("button").getAttribute("aria-expanded"),
		"false",
	);
	assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "false");
	await click(heading);
	assert.equal(heading.getAttribute("aria-expanded"), "true");
	assert.equal(line.getAttribute("aria-expanded"), "true");
	await mounted.render(structuredClone(records), { waiting: true });
	assert.equal(blocked.querySelector("button"), line);
	await click(line);
	assert.equal(line.getAttribute("aria-expanded"), "false");
	assert.equal(heading.getAttribute("aria-expanded"), "true");
	await mounted.render([...records, answerRecord("note"), peerRecord("peer")], {
		waiting: true,
	});
	const foot = region.querySelector(
		"[data-lo-transcript-foot] [data-inline-todos]",
	);
	assert.ok(foot);
	assert.equal(
		foot.querySelector("h3 button").getAttribute("aria-expanded"),
		"true",
	);
	assert.equal(
		planRows(foot)[0].querySelector("button").closest("[data-lo-layout-anchor]")
			.dataset.loLayoutAnchor,
		anchor,
	);
});

test("inline todos: a detached reader keeps the visible line and keyboard focus across live slot handoffs", async (t) => {
	simulateTodoOverflow(t);
	const items = Array.from(
		{ length: 21 },
		(_, i) =>
			`Region ${i}: check the release notes and signed desktop build before beginning the rollout`,
	);
	const records = [
		userRecord("reader"),
		todoRecord("plan", { op: "init", items }),
	];
	const foot = [...records, answerRecord("note"), peerRecord("peer")];
	const mounted = await mount(t, records, { waiting: true });
	const region = mounted.container.querySelector(
		"[data-lo-canonical-transcript]",
	);
	const list = () => region.querySelector("[data-inline-todos]");
	const line = () => planRows(list())[13].querySelector("button");
	await click(list().querySelector("button"));
	const original = line();
	original.focus();
	await click(original);

	// jsdom has no layout. Moving the list below the prose shifts every task
	// down 140px at a fixed scrollTop. Geometry belongs to the *current* slot,
	// including newly mounted rows, not the pressed button. Rows are placed by
	// the reader's distance above the tail of a 2000px range, so the offsets
	// below read the same on the top-down scroller as the distances they mean.
	const RANGE = 2000;
	Object.defineProperties(region, {
		clientHeight: { configurable: true, value: 680 },
		scrollHeight: { configurable: true, value: RANGE + 680 },
	});
	/** The reader's own travel: input first, then the offset and its event. */
	const travel = async (aboveTail, deltaY) => {
		await act(async () => {
			region.dispatchEvent(
				new window.WheelEvent("wheel", { deltaY, bubbles: true }),
			);
			region.scrollTop = RANGE - aboveTail;
			region.dispatchEvent(new window.Event("scroll"));
		});
	};
	const proto = window.Element.prototype;
	const rect = proto.getBoundingClientRect;
	proto.getBoundingClientRect = function () {
		if (this === region) return { top: 40, bottom: 720 };
		// Show less is expanded too, and the work slot itself has a layout
		// anchor outside the list. Neither identifies the reader's open line.
		if (this.matches("[data-inline-todos] > button"))
			return { top: 90, bottom: 118 };
		const row = this.closest("[data-todo-index]");
		if (!row) return rect.call(this);
		const shift = row.closest("[data-lo-transcript-foot]") ? 140 : 0;
		const top =
			Number(row.dataset.todoIndex) * 30 -
			300 +
			shift +
			(RANGE - region.scrollTop);
		return {
			top,
			bottom: top + (row.querySelector('[aria-expanded="true"]') ? 118 : 30),
		};
	};
	t.after(() => {
		proto.getBoundingClientRect = rect;
	});
	// A clipped disclosure at the very bottom still owns a visible line,
	// even without a pre-existing record hold for the pager to retarget.
	await travel(599.5, -120);
	const y = original.getBoundingClientRect().top;
	assert.equal(y, 689.5);
	await mounted.render(foot);
	assert.ok(
		line() === original,
		"a handoff must not replace the focused button",
	);
	assert.equal(line().getBoundingClientRect().top, y);
	assert.equal(document.activeElement, line());
	assert.equal(line().getAttribute("aria-expanded"), "true");

	// The next handoff follows where the reader moved, not the last press.
	await travel(240, 120);
	const moved = line().getBoundingClientRect().top;
	const other = document.createElement("button");
	mounted.container.append(other);
	other.focus();
	await mounted.render(records);
	assert.equal(line().getBoundingClientRect().top, moved);
	assert.equal(document.activeElement, other);
	// Scrolling down onto the tail takes the pin back.
	await travel(0, 120);
	await mounted.render(foot);
	assert.equal(region.scrollTop, RANGE, "a tail follower stays pinned");
});

test("inline todos: fade a live arrival once, then only new or changed tasks; preserve focused spinner", async (t) => {
	const prompt = userRecord("motion");
	const before = [prompt, toolRecord("existing")];
	const live = { waiting: true };
	const mounted = await mount(t, before, live);
	const records = [
		...before,
		todoRecord("init", { op: "init", items: ["Focus", "Test", "Ship"] }),
	];
	await mounted.render(records, live);
	const panel = mounted.container.querySelector("[data-inline-todos]");
	assert.ok(
		panel.classList.contains("lo-transcript-arrival"),
		"the new list fades as one unit",
	);
	assert.deepEqual(todoFades(panel), []);
	const spinner = panel.querySelector(".animate-spin");
	finishTodoFade(panel);
	const added = [
		...records,
		todoRecord("add", { op: "add", items: ["Review"] }),
	];
	await mounted.render(added, live);
	assert.deepEqual(todoFades(panel), ["Review"]);
	finishTodoFade(planRows(panel)[3]);
	const changed = [
		...added,
		todoRecord("done", { op: "done", items: ["Test"] }),
	];
	await mounted.render(changed, live);
	assert.deepEqual(todoFades(panel), ["Test"]);
	finishTodoFade(planRows(panel)[1]);
	await mounted.render(structuredClone(changed), live);
	assert.deepEqual(todoFades(panel), []);
	assert.equal(panel.classList.contains("lo-transcript-arrival"), false);
	assert.equal(mounted.container.querySelector("[data-inline-todos]"), panel);
	assert.equal(panel.querySelector(".animate-spin"), spinner);
});

test("inline todos: memoize equivalent projections but invalidate on active, reason, status and owner changes", (t) => {
	const root = createRoot(document.createElement("div"));
	t.after(() => act(() => root.unmount()));
	const records = [
		userRecord("request"),
		todoRecord("init", { op: "init", items: ["Check", "Ship"] }),
	];
	let current;
	function Probe(props) {
		current = useInlineTodos({
			live: true,
			session: "first",
			motionReady: true,
			onPress() {},
			spanStatus: {},
			loadSpan() {},
			records,
			...props,
		});
		return null;
	}
	const read = (one, extra) => {
		const wire = [
			{
				name: "Todos",
				items: [
					{ text: "Check", status: "pending", ...one },
					{ text: "Ship", status: "pending" },
				],
			},
		];
		act(() => root.render(h(Probe, { wire, ...extra })));
		return current;
	};
	const first = read({});
	assert.ok(first.current);
	assert.ok(
		read(
			{},
			{ records: [...structuredClone(records), toolRecord("extra")] },
		) === first,
	);
	assert.ok(read({}, { proseOnly: true }) === first);
	const active = read({ active: true }, { proseOnly: true });
	assert.ok(active !== first);
	assert.equal(active.current.plan.todos[0].items[0].active, true);
	const blocked = read({ status: "blocked", reason: "Network" });
	assert.equal(blocked.current.plan.todos[0].items[0].status, "blocked");
	const changed = read({ status: "blocked", reason: "Approval" });
	assert.equal(changed.current.plan.todos[0].items[0].reason, "Approval");
	assert.ok(
		changed.current.host === first.current.host,
		"one host through real status changes",
	);
	const switched = read({}, { session: "second", proseOnly: true });
	assert.ok(
		switched.current.host !== first.current.host,
		"no cross-session reuse",
	);
	const sent = read({}, { records: [...records, userRecord("second")] });
	assert.equal(sent.current, undefined);
	assert.ok(sent.receipts.has("init"));
});

test("inline todos: live work keeps the same expanded list and running spinner through prose and new activity", async (t) => {
	const phases = [
		{ phase: "Prepare", items: ["Check", "Plan", "Review"] },
		{ phase: "Release", items: ["Sign", "Verify", "Publish", "Watch"] },
	];
	const records = [
		userRecord("request"),
		todoRecord("init", { op: "init", phases }),
		todoRecord("start", { op: "start", items: ["Check"] }),
	];
	const mounted = await mount(t, records, { waiting: true });
	const panel = mounted.container.querySelector("[data-inline-todos]");
	await click(panel.querySelector("button"));
	const spinner = panel.querySelector(".animate-spin");
	assert.ok(spinner);
	const note = answerRecord("note", { streaming: true });
	for (const suffix of [
		[toolRecord("other")],
		[note],
		[{ ...note, text: `${note.text} Next.` }],
		[answerRecord("note"), peerRecord("peer")],
		[answerRecord("note"), toolRecord("next")],
	]) {
		await mounted.render([...structuredClone(records), ...suffix]);
		const lists = mounted.container.querySelectorAll("[data-inline-todos]");
		assert.equal(lists.length, 1);
		assert.ok(lists[0] === panel, `list remounted on ${suffix.at(-1).id}`);
		assert.ok(panel.querySelector(".animate-spin") === spinner);
		assert.ok(
			!panel.closest(".lo-transcript-arrival"),
			"a new bar must not fade the existing plan",
		);
		assert.equal(planRows(panel).length, 7);
		assert.deepEqual(todoFades(panel), []);
	}
	assert.ok(
		barsOf(mounted).at(-1).classList.contains("lo-transcript-arrival"),
		"new activity itself still fades in",
	);
});

test("inline todos: cold history, preview toggles and repeated paused reveals stay still", async (t) => {
	const tasks = Array.from({ length: 8 }, (_, i) => `Item ${i}`);
	const records = [
		userRecord("motion"),
		todoRecord("init", { op: "init", items: tasks }),
	];
	const mounted = await mount(t, records, { waiting: true });
	const list = () => mounted.container.querySelector("[data-inline-todos]");
	const initial = list();
	assert.equal(initial.classList.contains("lo-transcript-arrival"), false);
	const toggle = initial.querySelector("button");
	const spinner = initial.querySelector(".animate-spin");
	toggle.focus();
	await click(toggle);
	assert.deepEqual(todoFades(initial), []);
	assert.equal(initial.querySelector(".animate-spin"), spinner);
	assert.equal(document.activeElement, toggle);
	await mounted.render([...records, answerRecord("answer")], {});
	const progress = mounted.container.querySelector("[data-todo-progress]");
	progress.focus();
	for (const open of [true, false, true]) {
		await click(progress);
		assert.equal(progress.getAttribute("aria-expanded"), String(open));
		assert.equal(document.activeElement, progress);
		assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "false");
		if (open) {
			assert.equal(planRows(list()).length, tasks.length);
			assert.equal(list().classList.contains("lo-transcript-arrival"), false);
			assert.deepEqual(todoFades(list()), []);
		} else assert.equal(list(), null);
	}
});

test("inline todos: reduced motion suppresses list, row and paused reveal fades", async (t) => {
	reduceMotion = true;
	t.after(() => {
		reduceMotion = false;
	});
	const base = [userRecord("motion"), toolRecord("existing")];
	const mounted = await mount(t, base, { waiting: true });
	const records = [
		...base,
		todoRecord("init", { op: "init", items: ["First", "Second"] }),
	];
	const list = () => mounted.container.querySelector("[data-inline-todos]");
	await mounted.render(records, { waiting: true });
	assert.equal(list().classList.contains("lo-transcript-arrival"), false);
	await mounted.render(
		[...records, todoRecord("add", { op: "add", items: ["More"] })],
		{ waiting: true },
	);
	assert.deepEqual(todoFades(list()), []);
	await mounted.render([...records, answerRecord("answer")], {});
	await click(mounted.container.querySelector("[data-todo-progress]"));
	assert.equal(list().classList.contains("lo-transcript-arrival"), false);
});

test("inline todos: latest work only, independent progress disclosure, sent follow-up", async (t) => {
	__resetTurnCollapseOpen();
	const items = ["Group rows", "Keep headings", "Check keyboard"];
	const before = [
		userRecord("prompt"),
		todoRecord("init", { op: "init", items }),
		toolRecord("first"),
	];
	const mounted = await mount(t, before, { waiting: true });
	const { container } = mounted;
	const panel = () => container.querySelector("[data-inline-todos]");
	const progress = () => container.querySelector("[data-todo-progress]");
	assert.deepEqual(statuses(container), ["pending", "pending", "pending"]);
	assert.equal(
		panel().querySelector("h3"),
		null,
		"implicit phase is headerless",
	);
	const wheels = panel().querySelectorAll(
		'[data-todo-focus="live"] .animate-spin',
	);
	assert.equal(wheels.length, 1);
	assert.ok(wheels[0].classList.contains("size-4"));
	assert.ok(wheels[0].classList.contains("motion-reduce:animate-none"));
	assert.equal(wheels[0].getAttribute("aria-hidden"), "true");
	assert.equal(progress(), null);
	const records = [
		...before,
		answerRecord("interim", { text: "Headings are ready." }),
		todoRecord("done", { op: "done", items: items.slice(0, 2) }),
		toolRecord("second"),
	];
	await mounted.render(records, { waiting: true });
	assert.deepEqual(statuses(container), ["done", "done", "pending"]);
	assert.equal(
		panel().closest("[data-live-todo-slot]")?.nextElementSibling,
		barsOf(mounted).at(-1),
	);
	assert.equal(
		panel().querySelector("[data-todo-focus]").dataset.todoFocus,
		"live",
	);
	const settled = [...records, answerRecord("answer")];
	await mounted.render(settled, {});
	const bars = barsOf(mounted);
	assert.equal(bars.length, 2);
	assert.equal(container.querySelectorAll("[data-todo-progress]").length, 1);
	assert.ok(bars[1].contains(progress()));
	assert.equal(panel(), null);
	assert.ok(progress().textContent.includes("2/3"));
	const work = bars[1].querySelector("button");
	assert.notEqual(work, progress());
	await click(progress());
	assert.equal(work.getAttribute("aria-expanded"), "false");
	assert.equal(panel().previousElementSibling, bars[1]);
	assert.equal(
		panel().querySelector("[data-todo-focus]").dataset.todoFocus,
		"paused",
	);
	assert.equal(panel().querySelector(".animate-spin"), null);
	assert.equal(
		document
			.getElementById(progress().getAttribute("aria-controls"))
			.closest("section"),
		panel(),
	);
	await click(work);
	assert.ok(rowBox(mounted, "done"), "the audit is still accessible");
	assert.equal(container.querySelectorAll("[data-inline-todos]").length, 1);
	await click(work);
	await mounted.render(
		[
			...settled,
			userRecord("follow-up", {
				local: true,
				provisional: true,
				busyEcho: true,
			}),
		],
		{ waiting: true },
	);
	assert.equal(panel(), null);
	assert.equal(progress().getAttribute("aria-expanded"), "false");
	await click(progress());
	assert.deepEqual(statuses(container), ["done", "done", "pending"]);
});

test("inline todos: a typed Ask answer follows intervening work and closes the old plan", async (t) => {
	__resetTurnCollapseOpen();
	const items = Array.from({ length: 26 }, (_, i) => `Check invoice ${i}`);
	const question = "Which invoices should I export?";
	const text = "Export the ones from last Friday instead.";
	const before = [
		userRecord("prompt"),
		todoRecord("init", { op: "init", items }),
		toolRecord("request", {
			toolName: "ask",
			queuedAskId: "export",
			args: { question, options: ["All", "Late", "None"] },
		}),
		todoRecord("done", { op: "done", items }),
		answerRecord("final"),
		peerRecord("first"),
		peerRecord("second"),
	];
	const sent = {
		kind: "ask_response",
		id: "reply",
		ts: TS + 3000,
		askId: "export",
		toolCallId: "request",
		status: "answered",
		questions: [
			{
				id: "q1",
				question,
				secret: false,
				options: before[2].args.options.map((label) => ({ label })),
			},
		],
		answers: { q1: [text] },
		secretLost: false,
	};
	const mounted = await mount(t, before);
	const { container } = mounted;
	const progress = () => container.querySelector("[data-todo-progress]");
	const panel = () => container.querySelector("[data-inline-todos]");
	await mounted.render([...before, toolRecord("unrelated")], { waiting: true });
	assert.ok(progress()?.textContent.includes("26/26"), "pre-receipt gap");
	assert.equal(panel(), null);
	await click(progress());
	assert.equal(statuses(container).length, 26);
	await mounted.render([...before, sent], { waiting: true });
	const users = container.querySelectorAll('[data-record-kind="user"]');
	assert.equal(users.length, 2);
	assert.equal(users[0].dataset.recordId, "prompt");
	assert.equal(users[1].dataset.recordId, sent.id);
	assert.ok(users[1].querySelector('[data-ask-reply="export"]'));
	assert.ok(users[1].textContent.includes(text));
	assert.ok(
		container.textContent.indexOf(text) >
			container.textContent.indexOf(before[4].text),
	);
	assert.equal(panel(), null);
	assert.ok(progress()?.textContent.includes("26/26"));
	assert.equal(container.querySelectorAll("[data-todo-progress]").length, 1);
	assert.equal(progress().getAttribute("aria-expanded"), "false");
	await click(progress());
	assert.equal(statuses(container).length, 26);
	await click(progress());
	const add = todoRecord("more", {
		op: "add",
		items: ["Export", "Read back", "Compare"],
	});
	await mounted.render([...before, sent, add], { waiting: true });
	assert.ok(panel()?.textContent.includes("Export"));
	assert.ok(progress()?.textContent.includes("26/26"), "previous snapshot");
	await mounted.render([...before, add], { waiting: true });
	assert.ok(panel()?.textContent.includes("Export"), "direct update resumes");
});

test("inline todos: returning during unrelated activity keeps a completed plan at its own work", async (t) => {
	__resetTurnCollapseOpen();
	const items = Array.from({ length: 30 }, (_, i) => `Review item ${i}`);
	const work = [
		userRecord("prompt"),
		todoRecord("init", { op: "init", items }),
		todoRecord("done", { op: "done", items }),
	];
	const resumed = [
		...work,
		...Array.from({ length: 5 }, (_, i) => peerRecord(`peer-${i}`)),
		{
			kind: "ask_response",
			id: "answered",
			ts: TS + 3000,
			askId: "continue",
			status: "answered",
			questions: [
				{
					id: "q",
					question: "Continue?",
					options: [{ label: "Yes" }, { label: "No" }],
					secret: false,
				},
			],
			answers: { q: ["Yes"] },
			secretLost: false,
		},
		toolRecord("unrelated", { ts: TS + 4000 }),
	];
	const mounted = await mount(t, resumed, { waiting: true });
	const { container } = mounted;
	const progress = () => container.querySelector("[data-todo-progress]");
	assert.equal(projectTurnTodos(resumed).plans[0].anchor, "done");
	assert.equal(statuses(container).length, 0);
	assert.ok(progress()?.textContent.includes("30/30"));
	const messages = container.querySelectorAll('[data-record-kind="user"]');
	assert.equal(messages.length, 1, "an option is not a typed reply");
	assert.ok(container.querySelector('[data-ask-receipt="ask_response"]'));
	assert.ok(barsOf(mounted)[0].contains(progress()));
	await click(progress());
	assert.equal(statuses(container).length, 30, "reader can inspect all tasks");
	await click(progress());
	for (const op of ["drop", "block"]) {
		await mounted.render([...work.slice(0, 2), todoRecord(op, { op, items })]);
		assert.equal(statuses(container).length, 0, op);
		assert.ok(progress());
	}
});

test("inline todos: authoritative completion folds even while live, no receipt-only plan", async (t) => {
	const items = ["Implement", "Verify"];
	const prompt = userRecord("request");
	const init = todoRecord("init", { op: "init", items });
	const partial = todoRecord(
		"partial",
		{ op: "done", items: [items[0], "missing"] },
		{ isError: true },
	);
	const frontend = {
		todos: [
			{
				name: "Todos",
				items: [
					{ text: items[0], status: "done" },
					{ text: items[1], status: "pending" },
				],
			},
		],
	};
	const live = { waiting: true, frontend };
	const mounted = await mount(t, [prompt, init, partial], live);
	const { container } = mounted;
	assert.deepEqual(statuses(container), ["done", "pending"]);
	const closed = {
		todos: [
			{ name: "Todos", items: items.map((text) => ({ text, status: "done" })) },
		],
	};
	await mounted.render([prompt, init, partial], {
		waiting: true,
		frontend: closed,
	});
	// A live session used to keep even a fully closed plan expanded. Only
	// pending work gets that treatment now; the snapshot is still available.
	assert.equal(container.querySelector("[data-inline-todos]"), null);
	const receipt = container.querySelector("[data-todo-progress]");
	assert.ok(receipt.textContent.includes("2/2"));
	await click(receipt);
	assert.deepEqual(statuses(container), ["done", "done"]);
	assert.equal(container.querySelector("[data-todo-focus]"), null);
	for (const row of [
		todoRecord("view", { op: "view" }),
		partial,
		{ ...init, stopped: true },
		{ ...init, neverSent: true },
		{ ...init, phase: "running" },
		toolRecord("ordinary"),
	]) {
		await mounted.render([prompt, row], live);
		assert.equal(
			container.querySelector("[data-inline-todos],[data-todo-progress]"),
			null,
			row.id,
		);
	}
});

test("inline todos: parallel steps after peer update, named phases and compact expansion", async (t) => {
	const pending = Array.from({ length: 8 }, (_, i) => `Check ${i}`);
	const records = [
		userRecord("prompt"),
		todoRecord("init", {
			op: "init",
			phases: [
				{ phase: "Discovery", items: ["Read", "Trace"] },
				{ phase: "Verification", items: pending },
			],
		}),
		todoRecord("done", { op: "done", phase: "Discovery" }),
		todoRecord("first-focus", { op: "start", items: [pending[0]] }),
		todoRecord("parallel", {
			op: "start",
			items: pending.slice(2, 4),
			phase: "Verification",
		}),
		todoRecord("blocked", {
			op: "block",
			items: [pending[7]],
			reason: "Waiting for a display",
		}),
		answerRecord("note"),
		peerRecord("peer"),
	];
	const mounted = await mount(t, records, { waiting: true });
	const panel = mounted.container.querySelector("[data-inline-todos]");
	assert.equal(planRows(panel).length, 6);
	assert.equal(
		panel.querySelectorAll('[data-todo-focus="live"] .animate-spin').length,
		2,
	);
	assert.deepEqual(
		[...panel.querySelectorAll("[data-todo-focus] bdi")].map(
			(el) => el.textContent,
		),
		pending.slice(2, 4),
	);
	assert.ok(panel.textContent.includes("Waiting for a display"));
	assert.equal(panel.querySelectorAll("h3").length, 2);
	const expand = panel.querySelector("button");
	await click(expand);
	assert.equal(planRows(panel).length, 10);
	await click(expand);
	assert.equal(planRows(panel).length, 6);
});

// Same condensed action-bucket shape as both read_condensed_page paths. No
// tool args are available until historySpan hydration, nor should a reader
// have to expand the work log just to see the current plan.
const coldTodoPage = (indexed = false) => {
	const message = (id, role, ts, text) => ({
		id,
		ts,
		type: "message",
		payload: { role, content: [{ type: "text", text }] },
		...(indexed ? { journal_seq: ts - 1000 } : {}),
	});
	return {
		entries: [
			message("prompt", "user", 1000, "Check these tasks"),
			message("answer", "assistant", 1007, "Checked the inputs."),
		],
		condensed: true,
		condensed_state: indexed ? "indexed" : "streaming",
		has_more: false,
		cursor_missing: false,
		collapsed_segments: [
			{
				id: "seg-span:call-0",
				run_key: "answer",
				segment_key: "seg:answer",
				first_id: "tool:test-0",
				span_start_id: "call-0",
				span_end_id: "receipt-2",
				first_ts: 1002,
				last_ts: 1006,
				...(indexed ? { first_seq: 1, last_seq: 6 } : {}),
				row_count: 6,
				paintable_count: 3,
				saw_work: true,
				is_step: true,
				action_count: 3,
				failed_count: 0,
				complete: true,
				partial: false,
				action_buckets: ["init", "done", "start"].map((op) => ({
					name: "todo",
					op,
					count: 1,
				})),
				media: [],
				media_count: 0,
				stamp_ts: 1007,
				carries_turn_head: true,
			},
		],
	};
};
const coldTodos = [
	{
		name: "Todos",
		items: ["Read", "Audit", "Build", "Style", "Test", "Ship"].map(
			(text, i) => ({
				text,
				status: i < 2 ? "done" : "pending",
				active: i === 2 || i === 3,
			}),
		),
	},
];
for (const indexed of [false, true]) {
	test(`inline todos: ${indexed ? "indexed" : "streaming"} cold reopen and unrelated follow-up`, async (t) => {
		__resetTurnCollapseOpen();
		const { records } = applyHistoryPage(
			EMPTY_TRANSCRIPT,
			coldTodoPage(indexed),
		);
		assert.deepEqual(
			records.map((r) => r.kind),
			["user", "collapsed_segment", "assistant"],
		);
		const frontend = { todos: coldTodos };
		const mounted = await mount(t, records, { frontend });
		assert.equal(barsOf(mounted).length, 1);
		const progress = () =>
			mounted.container.querySelector("[data-todo-progress]");
		assert.ok(
			progress()?.textContent.includes("2/6"),
			"a cold work summary carries the same progress as raw history",
		);
		// jsdom has no layout. Simulate the same upward drift in the reversed
		// scrollport that the existing work-disclosure anchor test exercises.
		const region = mounted.container.querySelector(
			"[data-lo-canonical-transcript]",
		);
		const button = progress();
		const rect = button.getBoundingClientRect;
		button.getBoundingClientRect = () => ({
			top: button.getAttribute("aria-expanded") === "true" ? 120 : 300,
		});
		region.scrollTop = 0;
		await click(button);
		assert.equal(
			region.scrollTop,
			-180,
			"only the actual transcript scrollport compensates the press",
		);
		assert.equal(mounted.container.scrollTop, 0);
		button.getBoundingClientRect = rect;
		assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "false");
		assert.deepEqual(statuses(mounted.container), [
			"done",
			"done",
			"pending",
			"pending",
			"pending",
			"pending",
		]);
		assert.equal(
			mounted.container.querySelectorAll('[data-todo-focus="paused"]').length,
			2,
		);
		assert.equal(
			mounted.container.querySelector("[data-inline-todos] .animate-spin"),
			null,
		);
		await mounted.render(
			[...records, userRecord("another"), toolRecord("unrelated")],
			{ frontend, waiting: true },
		);
		assert.equal(mounted.container.querySelector("[data-inline-todos]"), null);
		assert.equal(
			mounted.container.querySelectorAll("[data-todo-progress]").length,
			1,
		);
		assert.ok(bar(mounted).contains(progress()));
	});
}

test("inline todos: older compact plan hydrates only its own span on demand, without opening work", async (t) => {
	__resetTurnCollapseOpen();
	const { records } = applyHistoryPage(EMPTY_TRANSCRIPT, coldTodoPage());
	const second = [
		userRecord("later"),
		todoRecord("fresh", { op: "init", items: ["New task"] }),
		answerRecord("later-answer"),
	];
	const requests = [];
	const opts = {
		frontend: {
			todos: [
				{ name: "Todos", items: [{ text: "New task", status: "pending" }] },
			],
		},
		onExpandSpan: async (...args) => {
			requests.push(args.slice(0, 2));
			return { has_more_in_span: false };
		},
	};
	const mounted = await mount(t, [...records, ...second], opts);
	assert.equal(requests.length, 0);
	const history = bar(mounted).querySelector("[data-todo-load]");
	assert.ok(
		history,
		"a second init must not erase access to the older compact plan",
	);
	await click(history);
	assert.deepEqual(requests, [["call-0", "receipt-2"]]);
	assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "false");
	await mounted.render(
		[
			records[0],
			todoRecord("old-init", { op: "init", items: ["Original task"] }),
			records[2],
			...second,
		],
		opts,
	);
	assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "false");
	const plan = mounted.container.querySelector("[data-inline-todos]");
	assert.equal(plan.querySelector("bdi")?.textContent, "Original task");
	assert.equal(plan.classList.contains("lo-transcript-arrival"), false);
});

test("inline todos: read-only, failed and unknown newer spans never borrow the session's plan", () => {
	const { records } = applyHistoryPage(EMPTY_TRANSCRIPT, coldTodoPage());
	const [prompt, segment, answer] = records;
	const view = {
		...segment,
		actionBuckets: [{ name: "todo", op: "view", count: 1 }],
	};
	const failed = {
		...segment,
		actionBuckets: [{ name: "todo", op: "init", count: 1 }],
		failedCount: 1,
	};
	const unknown = {
		...segment,
		id: "another-span",
		actionBuckets: [{ name: "todo", count: 1 }],
	};
	for (const span of [view, failed, unknown])
		assert.equal(
			projectTurnTodos([prompt, span, answer], coldTodos).plans.length,
			0,
		);
	for (const writer of [unknown, todoRecord("unknown", null)]) {
		assert.equal(
			projectTurnTodos([...records, userRecord("next"), writer], coldTodos)
				.plans.length,
			0,
			"missing operation metadata cannot assign newer state to an older writer",
		);
	}
	assert.deepEqual(
		projectTurnTodos(
			[...records, userRecord("next"), view],
			coldTodos,
		).plans.map((turn) => turn.owner),
		[prompt.id],
	);
});

const earlierPlan = [
	userRecord("old"),
	todoRecord("init", { op: "init", items: ["First", "Verify"] }),
	todoRecord("done", { op: "done", items: ["Verify"] }),
	answerRecord("answer"),
	userRecord("new"),
];
const planSnapshot = (items, name = "Todos") => [
	{
		name,
		items: items.map((text) => ({
			text,
			status: text === "Verify" ? "done" : "pending",
		})),
	},
];
test("inline todos: new frontend arrives before its init receipt without rewriting older work", () => {
	const next = todoRecord(
		"next",
		{ op: "init", items: ["New task", "Verify"] },
		{ phase: "running" },
	);
	const wire = planSnapshot(["New task", "Verify"]);
	wire[0].items[1].status = "pending";
	const { plans } = projectTurnTodos([...earlierPlan, next], wire);
	assert.equal(plans.length, 1);
	assert.deepEqual(
		plans[0].plan.todos[0].items.map(({ text, status }) => [text, status]),
		[
			["First", "pending"],
			["Verify", "done"],
		],
	);
});
test("inline todos: new init receipt rejects stale wire with overlapping, reordered, duplicated or regrouped tasks", () => {
	for (const items of [
		["Verify"],
		["Verify", "First"],
		["Verify", "Verify"],
		["First", "Verify"],
	]) {
		const next = todoRecord("next", { op: "init", items });
		const stale = planSnapshot(
			["First", "Verify"],
			items[0] === "First" ? "Earlier" : "Todos",
		);
		const { plans } = projectTurnTodos([...earlierPlan, next], stale);
		const current = plans[1].plan;
		assert.deepEqual(
			current.todos[0].items.map((item) => item.text),
			items,
		);
		assert.equal(current.doneTodos, 0);
		assert.equal(current.todos[0].name, null);
	}
});

test("inline todos: history snapshots keep their own phases and start selections across re-init", () => {
	const earlier = [
		userRecord("one"),
		todoRecord("init", { op: "init", items: ["First", "Second"] }),
		todoRecord("add", {
			op: "add",
			phase: "Test",
			items: ["Verify", "Verify"],
		}),
		todoRecord("start", { op: "start", items: ["First", "Second"] }),
		todoRecord("drop", null, { details: { op: "drop", resolved: ["First"] } }),
		toolRecord("last"),
	];
	const wire = [
		{ name: "Todos", items: [{ text: "New task", status: "done" }] },
	];
	const next = [
		userRecord("two"),
		todoRecord("new", { op: "init", items: ["New task"] }),
	];
	const { plans } = projectTurnTodos([...earlier, ...next], wire);
	assert.deepEqual(
		plans.map(({ anchor, owner, plan }) => [
			owner,
			anchor,
			plan.doneTodos,
			plan.droppedTodos,
			plan.totalTodos,
		]),
		[
			// A later unrelated tool no longer moves this plan's receipt.
			["one", "drop", 0, 1, 3],
			["two", "new", 1, 0, 1],
		],
	);
	assert.equal(plans[0].plan.todos[0].items[0].active, false);
	assert.equal(plans[0].plan.todos[0].items[1].active, true);
	assert.equal(plans[0].plan.todos[1].name, "Test");
	assert.equal(
		projectTurnTodos(
			[...earlier, next[0], todoRecord("view", { op: "view" })],
			wire,
		).plans[0].plan.totalTodos,
		3,
		"unrelated session data must not replace the first turn",
	);
});

test("a pinned row between two hidden spans stays BETWEEN their bars, before and after a press", async (t) => {
	/*
	 * The E8 reorder, as a rendered assertion. One bar at the first hidden row's
	 * slot used to put a pinned row AFTER a bar that preceded it - and moved it
	 * when the bar opened. Each span is its own bar now, so the order is fixed.
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		incidentRecord("incident:1", { ts: TS + 2_000 }),
		toolRecord("tool:2", { ts: TS + 3_000 }),
		answerRecord("answer:1", { ts: TS + 4_000, settledAt: TS + 4_000 }),
	]);
	const expected = [
		"user:1",
		"bar:tool:1",
		"incident:1",
		"bar:tool:2",
		"answer:1",
	];
	assert.deepEqual(orderOf(mounted), expected, "collapsed order");
	assert.equal(barsOf(mounted).length, 2, "two bars in one run");
	// Pressing the SECOND bar opens only the second span.
	await click(barsOf(mounted)[1].querySelector("button"));
	assert.deepEqual(
		orderOf(mounted).filter((id) => !id.startsWith("tool:")),
		expected,
		"opening a bar reorders nothing that stays visible",
	);
	assert.ok(rowBox(mounted, "tool:2"), "the second span's row is now mounted");
	assert.ok(
		rowBox(mounted, "tool:1") === null,
		"the first span is still condensed",
	);
	assert.equal(
		barsOf(mounted)[0].querySelector("button").getAttribute("aria-expanded"),
		"false",
	);
});

test("one answer stamp per turn with several bars: the answer's foot keeps it", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		answerRecord("mid:1", {
			ts: TS + 2_000,
			callsTools: true,
			stopReason: "toolUse",
			text: "Checking the remaining invoices.",
		}),
		toolRecord("tool:2", { ts: TS + 3_000 }),
		answerRecord("answer:1", { ts: TS + 4_000, settledAt: TS + 4_000 }),
	]);
	assert.equal(
		mounted.container.querySelectorAll('time[data-stamp="answer"]').length,
		1,
	);
	assert.equal(
		mounted.container.querySelectorAll('time[data-stamp="turn"]').length,
		1,
	);
	assert.ok(
		rowBox(mounted, "answer:1").querySelector('time[data-stamp="answer"]'),
		"the stamp is on the answer's own foot, since no single bar states the turn",
	);
	assert.match(rowBox(mounted, "answer:1").textContent, WORKED_RE);
});

test("a post-terminal reply is a follow-up bar AFTER the answer, with the completion mark", async (t) => {
	/*
	 * The operator's shape, minimal: the answer, the disposal marker and incident,
	 * a peer note, then one more short reply with its work. The answer must stay
	 * mounted with the turn's own foot; the reply's work is a labelled bar below.
	 */
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		answerRecord("answer:1", { ts: TS + 2_000, settledAt: TS + 2_000 }),
		noticeRecord("marker:1", {
			ts: TS + 3_000,
			text: "Stopped with an error",
			level: "error",
		}),
		peerRecord("peer:1", { ts: TS + 4_000 }),
		toolRecord("tool:2", { ts: TS + 5_000 }),
		answerRecord("answer:2", {
			ts: TS + 6_000,
			settledAt: TS + 6_000,
			text: "Status note.",
		}),
	]);
	const bars = barsOf(mounted);
	assert.equal(bars.length, 2, "the turn's bar and the follow-up's");
	assert.equal(bars[0].hasAttribute("data-segment-complete"), false);
	assert.equal(
		bars[1].getAttribute("data-segment-complete"),
		"true",
		"only the follow-up is marked complete",
	);
	assert.doesNotMatch(bars[1].textContent, PEER_NOTE_RE, "the retired word");
	assert.ok(rowBox(mounted, "answer:1"), "the ANSWER stays mounted");
	assert.ok(
		rowBox(mounted, "answer:1").hasAttribute("data-turn-answer") ||
			rowBox(mounted, "answer:1").querySelector("[data-turn-answer]"),
		"and wears the answer mark",
	);
	assert.equal(
		mounted.container.querySelectorAll("[data-turn-answer]").length,
		1,
		"the status note does not",
	);
	const order = orderOf(mounted);
	assert.ok(
		order.indexOf("answer:1") < order.indexOf("marker:1") &&
			order.indexOf("marker:1") < order.indexOf("bar:peer:1"),
		`answer, marker, then the follow-up bar: ${order.join(" ")}`,
	);
});

test("the answer's rail is an opt-in setting: off by default, on under the key, always marked for rigs", async (t) => {
	/*
	 * `display.turn_answer_rail` through the component's own seam, the way the
	 * cross-session toggle above is driven: the query client is seeded with the
	 * two cache entries the app resolves, and one `setQueryData` per direction
	 * under the same mount is the operator flipping the setting in Settings.
	 * `data-turn-answer` is set from the election alone, so it must be present
	 * in every state (rigs read it instead of a class name); only the CLASSES
	 * follow the setting. Operator report 2026-09-30: the always-on 2px rule of
	 * #708 "looks ugly" and "cramped".
	 */
	__resetTurnCollapseOpen();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const records = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		peerRecord("peer:1", { ts: TS + 2_000 }),
		answerRecord("answer:1", { ts: TS + 3_000, settledAt: TS + 3_000 }),
	];
	const answerEl = (mounted) =>
		mounted.container.querySelector("[data-turn-answer]");
	// No answer to the capabilities query at all: the fail-closed default.
	const mounted = await mount(t, records, { client });
	assert.ok(answerEl(mounted), "the election hook is set with no setting");
	assert.equal(answerEl(mounted).className.includes("border-l"), false);
	assert.equal(answerEl(mounted).className.includes("-ml-"), false);
	assert.ok(answerEl(mounted).className.includes("w-full"));

	const seed = async (settings) => {
		await act(async () => {
			client.setQueryData(desktopKeys.capabilities, {
				desktop_available: true,
				features: { settings: 1 },
			});
			client.setQueryData(backendSettingsKeys.all, { sections: [], settings });
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await flushFrames();
	};
	await seed([{ key: "display.turn_answer_rail", value: true }]);
	const on = answerEl(mounted).className;
	assert.match(on, BORDER_HAIRLINE_RE);
	assert.match(on, BORDER_L_RE);
	assert.match(on, PL_3_RE);
	assert.match(
		on,
		NEGATIVE_MARGIN_13PX_RE,
		"margin nets rule + padding to zero",
	);
	assert.doesNotMatch(on, RETIRED_RULE_CLASSES_RE, "not #708's");
	assert.equal(
		mounted.container.querySelectorAll("[data-turn-answer]").length,
		1,
		"one elected answer",
	);

	/*
	 * THE CAPABILITY PLANE IS THE OTHER HALF OF FAIL-CLOSED (agent review round 1,
	 * R3; QA round 1, Q-1). A cached `true` plus a plane that stops advertising
	 * `settings` used to keep the rail on: `enabled: false` stops the query
	 * refetching but leaves the cache in place, and the hook read that cache. The
	 * rail must drop the moment the capability does, without waiting for a reload.
	 */
	await act(async () => {
		client.setQueryData(desktopKeys.capabilities, {
			desktop_available: true,
			features: {},
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	await flushFrames();
	assert.equal(
		answerEl(mounted).className.includes("border-l"),
		false,
		"a plane that stops advertising `settings` draws no rail, cached true or not",
	);
	assert.ok(answerEl(mounted), "the election hook is still set for rigs");

	await seed([{ key: "display.turn_answer_rail", value: true }]);
	/*
	 * TWO ticks, for the reason the cross-session toggle above gives: the query's
	 * notification is applied on a TASK and the row's repaint then queues a FRAME,
	 * and a capability flip re-enables the query, so the settle is one step later
	 * than the seeded-write path.
	 */
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	await flushFrames();
	assert.match(
		answerEl(mounted).className,
		BORDER_HAIRLINE_RE,
		"the rail returns when the plane advertises `settings` again",
	);

	await seed([{ key: "display.turn_answer_rail", value: "true" }]);
	assert.equal(answerEl(mounted).className.includes("border-l"), false);
	assert.ok(answerEl(mounted), "still marked for rigs with the rail off");
	await seed([{ key: "display.shimmer", value: true }]);
	assert.equal(
		answerEl(mounted).className.includes("border-l"),
		false,
		"a backend without the key draws none",
	);
	await seed([{ key: "display.turn_answer_rail", value: false }]);
	assert.equal(answerEl(mounted).className.includes("border-l"), false);
});

test("a reveal names the bar that holds the row: data-segment-ids decides among several", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		answerRecord("mid:1", {
			ts: TS + 2_000,
			callsTools: true,
			stopReason: "toolUse",
			text: "Moving to the second check.",
		}),
		toolRecord("tool:2", { ts: TS + 3_000 }),
		answerRecord("answer:1", { ts: TS + 4_000, settledAt: TS + 4_000 }),
	]);
	const [first, second] = barsOf(mounted);
	assert.equal(first.getAttribute("data-segment-ids"), "tool:1");
	assert.equal(second.getAttribute("data-segment-ids"), "tool:2");
	assert.equal(
		first.getAttribute("data-run-ids"),
		second.getAttribute("data-run-ids"),
		"the run's ids stay whole on every bar (the existing contract)",
	);
});

/* ------------- pressing a bar keeps it where it was (UX U1) --------------- */

test("only a stationary follower resumes after a tail disclosure closes", async (t) => {
	for (const [kind, fraction, departure] of [
		["summary", 0, 0],
		["summary", 0.5, 0],
		["summary", 0, 9],
		["todo", 0, 0],
		["todo", 0, 9],
	]) {
		await t.test(
			`${kind}, rounding ${fraction}px, departure ${departure}px`,
			async (t) => {
				__resetTurnCollapseOpen();
				const records = [
					userRecord("press-user"),
					...(kind === "todo"
						? [
								todoRecord("press-plan", {
									op: "init",
									items: ["Inspect", "Report"],
								}),
							]
						: Array.from({ length: 9 }, (_, i) =>
								toolRecord(`press-tool-${i}`),
							)),
					answerRecord("press-answer"),
				];
				const mounted = await mount(t, records);
				const region = mounted.container.querySelector(
					"[data-lo-canonical-transcript]",
				);
				const trigger = () =>
					kind === "todo"
						? region.querySelector("[data-todo-progress]")
						: barTrigger(mounted);
				// The summary still occupies space during its animated exit. Only the
				// final removal shortens the extent, without a scroll or a new record.
				const body =
					kind === "todo" ? "[data-inline-todos]" : "[data-disclosure-body]";
				let extent = 1680;
				Object.defineProperties(region, {
					clientHeight: { configurable: true, value: 680 },
					scrollHeight: {
						configurable: true,
						get: () => extent + (region.querySelector(body) ? 318 : 0),
					},
				});
				region.scrollTop = 1000 - fraction;
				await click(trigger());
				assert.equal(region.scrollHeight, 1998);
				assert.equal(
					region.scrollTop,
					1000 - fraction,
					"opening holds the bar",
				);
				if (departure) {
					await act(async () => {
						region.dispatchEvent(
							new window.WheelEvent("wheel", {
								deltaY: -departure,
								bubbles: true,
							}),
						);
						region.scrollTop -= departure;
						region.dispatchEvent(new window.Event("scroll"));
					});
				}
				await click(trigger());
				assert.equal(region.scrollHeight, 1680);
				assert.equal(
					region.scrollTop,
					1000 - fraction - departure,
					"close does not drag the reader",
				);
				extent += 79;
				await mounted.render([
					...records,
					userRecord("press-next"),
					answerRecord("press-reply"),
				]);
				assert.equal(
					region.scrollTop,
					departure ? 1000 - departure : 1079,
					"only a follower receives the append",
				);
			},
		);
	}
});

test("U1: opening a bar moves the scroller by exactly how far the bar moved, and only then", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		answerRecord("answer:1", { ts: TS + 2_000, settledAt: TS + 2_000 }),
	]);
	/*
	 * The transcript's own scroller: the harness hands `mounted.container` in as
	 * the ref, but React writes the real element over it, so the container itself
	 * is not what the effect scrolls.
	 */
	const region = mounted.container.querySelector(
		"[data-lo-canonical-transcript]",
	);
	assert.ok(region, "the scroller is mounted");
	const summary = bar(mounted);
	/*
	 * jsdom has no layout, so the bar's rect is stated: 300px into the scroller
	 * while shut, and 320px higher (-20) once its span is mounted above the
	 * pinned tail - the measured bottom-of-transcript case, where the browser's
	 * scroll anchoring does not hold the pressed bar.
	 */
	const real = summary.getBoundingClientRect;
	let drift = -320;
	summary.getBoundingClientRect = () => {
		const open =
			summary.querySelector("button")?.getAttribute("aria-expanded") === "true";
		const top = open ? 300 + drift : 300;
		return { top, bottom: top + 33, left: 0, right: 0, width: 0, height: 33 };
	};
	// A follower on the tail of a 1000px range. The span mounting under the
	// bar lengthens the transcript, and the tail follow carries the bar 320px
	// up with it - which is the motion the press anchor takes back out.
	Object.defineProperties(region, {
		clientHeight: { configurable: true, value: 680 },
		scrollHeight: { configurable: true, value: 1680 },
	});
	region.scrollTop = 1000;
	await click(barTrigger(mounted));
	assert.equal(
		region.scrollTop,
		680,
		"the scroller follows the bar down by the 320px it moved",
	);
	// Where the browser already held the bar the delta is zero: no write.
	await click(barTrigger(mounted)); // closes
	region.scrollTop = 1000;
	drift = 0;
	await click(barTrigger(mounted));
	assert.equal(region.scrollTop, 1000, "an anchored bar is left alone");
	summary.getBoundingClientRect = real;
});

/* -------- a live ladder: bars above, the running turn untouched (D5) ------- */

test("D5: a turn still running condenses immediately while the turns above it wear their settled bars", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(
		t,
		[
			userRecord("user:1"),
			toolRecord("tool:1", { ts: TS + 1_000, durationS: 4 }),
			answerRecord("mid:1", {
				ts: TS + 2_000,
				callsTools: true,
				stopReason: "toolUse",
				text: "First half done.",
			}),
			toolRecord("tool:2", { ts: TS + 3_000, durationS: 6 }),
			answerRecord("answer:1", { ts: TS + 4_000, settledAt: TS + 4_000 }),
			userRecord("user:2", { ts: TS + 5_000 }),
			toolRecord("tool:3", { ts: TS + 6_000, durationS: 2 }),
			answerRecord("mid:2", {
				ts: TS + 7_000,
				callsTools: true,
				stopReason: "toolUse",
				text: "Checking the live branch.",
			}),
			toolRecord("tool:4", { ts: TS + 8_000, durationS: 2 }),
		],
		{ waiting: true },
	);
	const bars = barsOf(mounted);
	assert.equal(
		bars.length,
		4,
		"the settled turn's two bars plus the live turn's two condensed spans",
	);
	assert.deepEqual(
		bars.map((node) => node.getAttribute("data-segment-ids")),
		["tool:1", "tool:2", "tool:3", "tool:4"],
	);
	assert.match(bars[0].textContent, WORKED_FOR_4S_RE);
	assert.match(bars[1].textContent, WORKED_FOR_6S_RE);
	assert.equal(bars[0].getAttribute("data-segment-active"), null);
	assert.equal(bars[1].getAttribute("data-segment-active"), null);
	assert.equal(bars[3].getAttribute("data-segment-active"), "true");
	assert.ok(
		rowBox(mounted, "mid:2"),
		"mid-turn narration stays visible between bars",
	);
});

/* --------------- the mark's name, and the close's compensation -------------- */

test("QA-1/QA-3: the completion word ends the bar's accessible name, and only where it is earned", async (t) => {
	/*
	 * The mark itself is an `aria-hidden` glyph, so without words the fact it
	 * states is unavailable to a screen-reader user. The words join the trigger's
	 * own accessible name (the button carries no `aria-label`, so its content IS
	 * its name) - and the ORDER is the claim: they come after the facts, read the
	 * way the row renders, so a marked bar is `Peer message Took 1s 1 action
	 * completed` rather than a word wedged between the label and its count. The
	 * unlabelled marked shape (a resync window's bar) reads `Took 9s 8 actions
	 * completed` by the same rule, which is why the assertion below is on the LAST
	 * part rather than on a full literal alone.
	 *
	 * The name is computed the way an accessibility tree computes it: document
	 * order, `aria-hidden` subtrees dropped, an `aria-label` standing in for its
	 * subtree. jsdom has no AX tree, so this is the closest faithful reading; the
	 * strings were cross-checked against QA round 3's AX read.
	 */
	const nameParts = (node) => {
		const parts = [];
		const walk = (n) => {
			if (n.nodeType === 3) {
				const text = n.textContent.replace(/\s+/g, " ").trim();
				if (text) parts.push(text);
				return;
			}
			if (n.nodeType !== 1) return;
			if (n.getAttribute("aria-hidden") === "true") return;
			const label = n.getAttribute("aria-label");
			if (label) {
				parts.push(label);
				return;
			}
			for (const child of n.childNodes) walk(child);
		};
		walk(node);
		return parts;
	};

	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 1 }),
		answerRecord("mid:1", {
			ts: TS + 2_000,
			callsTools: true,
			stopReason: "toolUse",
			text: "Continuing to second step.",
		}),
		toolRecord("tool:2", { ts: TS + 3_000, durationS: 2 }),
		answerRecord("answer:1", { ts: TS + 4_000, settledAt: TS + 4_000 }),
		noticeRecord("marker:1", {
			ts: TS + 5_000,
			text: "Stopped with an error",
			level: "error",
		}),
		peerRecord("peer:1", { ts: TS + 6_000 }),
		toolRecord("tool:3", { ts: TS + 7_000, durationS: 1 }),
		answerRecord("answer:2", {
			ts: TS + 8_000,
			settledAt: TS + 8_000,
			text: "Status note.",
		}),
	]);
	const bars = barsOf(mounted);
	assert.equal(bars.length, 3);
	const parts = bars.map((node) => nameParts(node.querySelector("button")));
	/*
	 * Joined with a single space, which is how an accessibility tree renders the
	 * parts: these three strings are the names QA round 3 read off the AX tree of
	 * the real app.
	 */
	const names = parts.map((list) => list.join(" "));
	assert.deepEqual(
		names,
		["Worked for 1s", "Worked for 2s", "Worked for 1s completed"],
		"the unmarked bars claim nothing; the marked one names its completion last",
	);
	const [first, second, marked] = parts;
	for (const [index, parts] of [first, second, marked].entries()) {
		assert.equal(
			parts.includes("completed"),
			index === 2,
			`bar ${index}: the word appears only where the mark is earned`,
		);
	}
	assert.equal(
		marked.at(-1),
		"completed",
		"and it ends the accessible name cleanly",
	);
	assert.ok(
		marked.indexOf("completed") > marked.indexOf("Worked for 1s"),
		"the word follows the bar's summary text",
	);
});

test("QA-2: closing a bar returns the reader's place, one acknowledged write per movement", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		answerRecord("answer:1", { ts: TS + 2_000, settledAt: TS + 2_000 }),
	]);
	const region = mounted.container.querySelector(
		"[data-lo-canonical-transcript]",
	);
	assert.ok(region, "the scroller is mounted");
	const summary = bar(mounted);
	/*
	 * The measured close: the span's rows unmount and the bar drops back down the
	 * viewport by the span's length (QA round 2 measured ~2.5 span-lengths of
	 * drift on a real press). Stated here as a 320px step, so the compensation is
	 * read as an exact number.
	 */
	/*
	 * The bar's position follows the DISCLOSURE's own state, as it does in the
	 * browser: a press flips `aria-expanded` synchronously, and the commit that
	 * mounts (or unmounts) the span is what moves the bar.
	 */
	const isOpen = () =>
		summary.querySelector("button")?.getAttribute("aria-expanded") === "true";
	summary.getBoundingClientRect = () => {
		const top = isOpen() ? -20 : 300;
		return { top, bottom: top + 33, left: 0, right: 0, width: 0, height: 33 };
	};
	region.scrollTop = 0;
	/*
	 * Counted from here, so the seed above is not a movement: what the assertions
	 * count is what the reader's two presses move, and the values are the offsets
	 * the component assigns (`scrollTop += moved`).
	 */
	const writes = [];
	let held = region.scrollTop;
	Object.defineProperty(region, "scrollTop", {
		configurable: true,
		get: () => held,
		set: (value) => {
			writes.push(value);
			held = value;
		},
	});
	await click(barTrigger(mounted));
	await click(barTrigger(mounted)); // re-press: the same button closes it
	assert.equal(
		writes.length,
		2,
		`one write per movement; got ${JSON.stringify(writes)}`,
	);
	assert.deepEqual(
		writes,
		[-320, 0],
		"the open writes where the bar moved to, the close writes the reader's place back",
	);
	assert.equal(region.scrollTop, 0, "the reader's place is returned to them");
});

/* ----- liveness is the in-flight cycle's: a wake does not un-condense (PR-4) ---- */

/*
 * THE OPERATOR'S JITTER REPORT (2026-10-01), mounted: "messages are condensed,
 * and then if a peer message or job completes and the agent goes into thinking,
 * the last condensed sequence suddenly un-condenses". A wake does not open a run
 * (only a user row does), so it re-opens the run that had just settled, and the
 * pane's `waiting` used to expand the whole of it.
 */
const settledTurn = [
	userRecord("user:1"),
	toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
	answerRecord("answer:1", {
		ts: TS + 3_000,
		settledAt: TS + 3_000,
		stopReason: "stop",
	}),
];
const wakeCycle = (extra = []) => [
	wakeRecord("wake:1", { ts: TS + 10_000 }),
	...extra,
];

test("PR-4: a wake re-opening a settled turn keeps its bar - the same element, still condensed - while the agent thinks", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, settledTurn);
	const first = bar(mounted);
	assert.ok(first, "the settled turn arrives condensed");
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	const states = [
		[...settledTurn, ...wakeCycle()],
		[
			...settledTurn,
			...wakeCycle([
				answerRecord("answer:2", {
					ts: TS + 11_000,
					streaming: true,
					text: "Checking the stag",
				}),
			]),
		],
		[
			...settledTurn,
			...wakeCycle([
				toolRecord("tool:2", {
					ts: TS + 11_000,
					phase: "running",
					output: null,
				}),
			]),
		],
	];
	for (const [i, records] of states.entries()) {
		await mounted.render(records, { waiting: true });
		assert.ok(
			bar(mounted) === first,
			`state ${i}: the bar is the same element`,
		);
		assert.ok(
			rowBox(mounted, "tool:1") === null,
			`state ${i}: its work is still unmounted`,
		);
		assert.equal(
			region(),
			"",
			`state ${i}: nothing is announced while the cycle runs`,
		);
	}
	// The in-flight cycle condenses immediately as an active tail bar below the settled bar.
	const allBars = barsOf(mounted);
	assert.equal(allBars.length, 2);
	assert.equal(allBars[0] === first, true, "settled bar above untouched");
	assert.equal(allBars[0].getAttribute("data-segment-active"), null);
	assert.equal(
		allBars[1].getAttribute("data-segment-active"),
		"true",
		"in-flight wake cycle shimmers as active",
	);
});

test("PR-4: the cycle settling dims the tail bar in place, announces once, and moves nothing above it", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, settledTurn);
	const first = bar(mounted);
	const running = [
		...settledTurn,
		...wakeCycle([toolRecord("tool:2", { ts: TS + 11_000, durationS: 4 })]),
	];
	await mounted.render(running, { waiting: true });
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	assert.equal(barsOf(mounted).length, 2, "settled bar + active tail bar");
	const liveTailBar = barsOf(mounted)[1];
	assert.equal(liveTailBar.getAttribute("data-segment-active"), "true");
	const settled = [
		...running,
		answerRecord("answer:2", {
			ts: TS + 15_000,
			settledAt: TS + 15_000,
			stopReason: "stop",
		}),
	];
	await mounted.render(settled, { waiting: false });
	assert.equal(barsOf(mounted).length, 2, "still two bars once settled");
	assert.ok(barsOf(mounted)[0] === first, "the first bar is the same element");
	assert.ok(
		barsOf(mounted)[1] === liveTailBar,
		"the tail bar settles in place without remounting",
	);
	assert.equal(
		barsOf(mounted)[1].getAttribute("data-record-id"),
		"wake:1",
		"the bar sits at the tail, in the cycle's own first slot",
	);
	assert.equal(barsOf(mounted)[1].getAttribute("data-segment-active"), null);
	assert.equal(
		region(),
		"Wake · worked 4s.",
		"exactly one polite settle sentence for the newly settled bar",
	);
	// Another token-less commit changes nothing.
	await mounted.render([...settled], { waiting: false });
	assert.equal(barsOf(mounted).length, 2);
});

test("the settle latch: a dip in a watched episode's cycle moves nothing, and the settle still dims and announces once", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const frontend = { session_id: "chat-f2-dip" };
	const running = [
		...settledTurn,
		...wakeCycle([toolRecord("tool:2", { ts: TS + 11_000, durationS: 4 })]),
	];
	const mounted = await mount(t, running, { frontend, waiting: true });
	const first = bar(mounted);
	const second = barsOf(mounted)[1];
	assert.equal(barsOf(mounted).length, 2, "settled bar + active tail bar");
	assert.equal(second.getAttribute("data-segment-active"), "true");
	assert.equal(
		watchedRunOf("chat-f2-dip"),
		"user:1",
		"the live pass armed the latch for this conversation, by its opening row",
	);
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	// THE DIP: same two bars, same DOM nodes, silence (no early announce),
	// while shimmer dims honestly when waiting drops with no running tool.
	await mounted.render(running, { frontend, waiting: false });
	assert.equal(barsOf(mounted).length, 2, "the dip adds no bar");
	assert.ok(barsOf(mounted)[0] === first, "standing bar is the same element");
	assert.ok(barsOf(mounted)[1] === second, "tail bar is the same element");
	assert.equal(
		second.getAttribute("data-segment-active"),
		null,
		"shimmer dims cleanly when waiting drops and tools are done",
	);
	assert.equal(region(), "", "nothing is announced while the cycle runs");
	// THE RE-ENTRY reaches the same plan again and resumes shimmer cleanly.
	await mounted.render(running, { frontend, waiting: true });
	assert.equal(barsOf(mounted).length, 2);
	assert.ok(barsOf(mounted)[0] === first);
	assert.ok(barsOf(mounted)[1] === second);
	assert.equal(second.getAttribute("data-segment-active"), "true");
	// THE SETTLE: the tail bar dims in place and announces once.
	const settled = [
		...running,
		answerRecord("answer:2", {
			ts: TS + 15_000,
			settledAt: TS + 15_000,
			stopReason: "stop",
		}),
	];
	await mounted.render(settled, { frontend, waiting: false });
	assert.equal(barsOf(mounted).length, 2);
	assert.ok(barsOf(mounted)[0] === first);
	assert.ok(barsOf(mounted)[1] === second);
	assert.equal(second.getAttribute("data-segment-active"), null);
	assert.equal(
		barsOf(mounted)[1].getAttribute("data-record-id"),
		"wake:1",
		"the bar sits at the tail, in the cycle's own first slot",
	);
	assert.equal(
		region(),
		"Wake · worked 4s.",
		"exactly one sentence, and it arrives at the settle",
	);
});

test("the settle latch: a dip cannot speak a watched episode's sentence early - the sentence waits for the close", async (t) => {
	/*
	 * THE ANNOUNCE SEAM OF THE DIP (convergence round, 2026-10-17; the F2 case
	 * covers the gate). The announce effect read the pane's RAW quiet flag beside
	 * the episode's own settledness; on a dip the pane reads not-live for a beat,
	 * so an episode STILL BEING WRITTEN passed as settled: the sentence landed at
	 * the dip, its key was recorded, and the real settle went silent. The watched
	 * run's half now anchors like everything else in `planRun`: silence follows
	 * `internal.unsettled`, and only a landed close flips it.
	 */
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const frontend = { session_id: "chat-f1-dip" };
	const rows = [
		userRecord("f1d-u"),
		answerRecord("f1d-a", {
			ts: TS + 2_000,
			settledAt: TS + 2_000,
			stopReason: "stop",
		}),
		peerRecord("f1d-p", { ts: TS + 3_000 }),
		toolRecord("f1d-t", { ts: TS + 4_000, durationS: 4 }),
	];
	const mounted = await mount(t, rows, { frontend, waiting: true });
	const first = bar(mounted);
	assert.equal(barsOf(mounted).length, 1, "the live episode is the one bar");
	assert.equal(
		watchedRunOf("chat-f1-dip"),
		"f1d-u",
		"the live pass armed the latch for this conversation",
	);
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	assert.equal(region(), "", "nothing is announced while the cycle runs");
	assert.equal(
		first.getAttribute("data-segment-active"),
		"true",
		"while live it reads active",
	);
	// THE DIP: silent, same bar, same element; shimmer dims without speaking early.
	await mounted.render(rows, { frontend, waiting: false });
	assert.equal(
		region(),
		"",
		"a dip does not speak the sentence early - no close has landed",
	);
	assert.equal(barsOf(mounted).length, 1, "the dip adds no bar");
	assert.ok(bar(mounted) === first, "the bar is the same element");
	assert.equal(
		bar(mounted).getAttribute("data-segment-active"),
		null,
		"shimmer dims while waiting is false and no tool is running",
	);
	// THE RE-ENTRY: silent again, shimmer resumes.
	await mounted.render(rows, { frontend, waiting: true });
	assert.equal(bar(mounted).getAttribute("data-segment-active"), "true");
	assert.equal(region(), "", "nor the re-entry");
	// THE CLOSE LANDS: the one sentence, here.
	const settled = [
		...rows,
		answerRecord("f1d-a2", {
			ts: TS + 15_000,
			settledAt: TS + 15_000,
			stopReason: "stop",
		}),
	];
	await mounted.render(settled, { frontend, waiting: false });
	assert.equal(
		region(),
		"Worked for 4s.",
		"the sentence lands once, at the close",
	);
	// AND NOT AGAIN: a further pass holds the same one sentence.
	await mounted.render(settled, { frontend, waiting: false });
	assert.equal(region(), "Worked for 4s.", "the sentence does not repeat");
	assert.equal(
		barsOf(mounted).length,
		1,
		"the settled episode keeps its one bar",
	);
});

test("PR-4: a bar the reader opened stays that bar, and open, across the wake and the settle", async (t) => {
	__resetTurnCollapseOpen();
	const mounted = await mount(t, settledTurn);
	await click(barTrigger(mounted));
	const opened = bar(mounted);
	assert.ok(rowBox(mounted, "tool:1"), "the reader opened the first bar");
	const running = [
		...settledTurn,
		...wakeCycle([toolRecord("tool:2", { ts: TS + 11_000, durationS: 4 })]),
	];
	await mounted.render(running, { waiting: true });
	assert.ok(bar(mounted) === opened, "the wake keeps the SAME bar element");
	assert.ok(rowBox(mounted, "tool:1"), "and it is still the one that is open");
	await mounted.render(
		[
			...running,
			answerRecord("answer:2", {
				ts: TS + 15_000,
				settledAt: TS + 15_000,
				stopReason: "stop",
			}),
		],
		{ waiting: false },
	);
	const bars = barsOf(mounted);
	assert.equal(bars.length, 2);
	assert.ok(bars[0] === opened, "the settle keeps it too");
	assert.equal(
		bars[0].querySelector("button").getAttribute("aria-expanded"),
		"true",
	);
	assert.equal(
		bars[1].querySelector("button").getAttribute("aria-expanded"),
		"false",
		"the NEW bar is not the open one: no stored key names a different span",
	);
	assert.ok(
		rowBox(mounted, "tool:1"),
		"the first span's row is still on screen",
	);
	assert.ok(rowBox(mounted, "tool:2") === null, "the new span is condensed");
});

test("PR-4: a stale expansion key of an older shape renders collapsed and does not throw", async (t) => {
	__resetTurnCollapseOpen();
	// What the in-memory store could still hold from the previous key shape: the
	// run's bare key (the answer's id) and a `<run key>#<row>` pair.
	writeRunExpanded("chat-stale", "answer:1", true);
	writeRunExpanded("chat-stale", "answer:1#tool:1", true);
	writeRunExpanded("chat-stale", "seg:no-such-row", true);
	const mounted = await mount(t, settledTurn, {
		frontend: { session_id: "chat-stale" },
	});
	assert.ok(bar(mounted), "the bar renders");
	assert.equal(
		bar(mounted).querySelector("button").getAttribute("aria-expanded"),
		"false",
		"a key that names nothing opens nothing",
	);
	assert.ok(rowBox(mounted, "tool:1") === null);
});

/* -------- reconciliation of #744 and #745: a bar keeps its identity (PR-4/PR-5) -------- */

/*
 * A bar's identity is DOM identity, so these tests tag the element the reader
 * pressed with an expando and look for the tag afterwards: a remount builds a new
 * element, so the tag is gone and the test fails, which a key-text assertion
 * cannot do (the review that prompted this found the earlier "same element"
 * assertion was never reached on base). `data-mount-tag` is an own property of the
 * jsdom element, never an attribute React could re-render.
 */
const tagged = (mounted) => {
	const element = bar(mounted);
	element.__mountTag = "pressed";
	return element;
};
const pressedBar = (mounted) =>
	barsOf(mounted).find((element) => element.__mountTag === "pressed") ?? null;

/*
 * Answers are declared `stop`, as every text-bearing assistant row in a journal is
 * (`transcript-reducer.ts` keeps the provider's stop_reason). That is not
 * decoration: an answer with NO declaration that a later step follows (no trigger
 * between them) is demoted to narration and absorbed into its span, which moves
 * the span's end and so its key - a hand-built-fixture-only shape, named as a
 * residual in `turn-segments.test.mjs`. #744's own tests used undeclared answers
 * and expected the later work to fold into the SAME bar; with a declared `stop` the
 * first answer stays on screen, so the later work is a SECOND bar after it.
 */
const stopAnswer = (id, ts) =>
	answerRecord(id, { ts, settledAt: ts, stopReason: "stop" });

test("RECONCILE (a): the bar the reader pressed is the SAME element - not a remount - after a wake and after the wake settles, and it is the one that is open", async (t) => {
	__resetTurnCollapseOpen();
	const first = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		toolRecord("tool:2", { ts: TS + 2_000 }),
		stopAnswer("answer:1", TS + 3_000),
	];
	const frontend = { session_id: "chat-reconcile-a" };
	const mounted = await mount(t, first, { frontend });
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "tool:1"), "the reader opened it");
	const pressed = tagged(mounted);
	const wakeStates = [
		[...first, wakeRecord("wake:1", { ts: TS + 10_000 })],
		[
			...first,
			wakeRecord("wake:1", { ts: TS + 10_000 }),
			toolRecord("tool:3", { ts: TS + 11_000, phase: "running", output: null }),
		],
		[
			...first,
			wakeRecord("wake:1", { ts: TS + 10_000 }),
			toolRecord("tool:3", { ts: TS + 11_000 }),
			stopAnswer("answer:2", TS + 12_000),
		],
	];
	for (const [i, records] of wakeStates.entries()) {
		await mounted.render(records, { frontend, waiting: i < 2 });
		await flushFrames();
		assert.ok(
			pressedBar(mounted) === pressed,
			`state ${i}: the pressed bar is the element that was mounted (no remount)`,
		);
		assert.equal(
			pressed.querySelector("button").getAttribute("aria-expanded"),
			"true",
			`state ${i}: and it is still the open one`,
		);
		assert.ok(rowBox(mounted, "tool:1"), `state ${i}: its rows are shown`);
	}
	const bars = barsOf(mounted);
	assert.equal(bars.length, 2, "the settled wake cycle is a second bar");
	assert.equal(
		bars[1].querySelector("button").getAttribute("aria-expanded"),
		"false",
		"the stored key names the FIRST bar only; the wake's bar is not opened by it",
	);
	assert.ok(rowBox(mounted, "tool:3") === null, "the wake's work is condensed");
});

test("RECONCILE (a'): a later answer with no wake row between leaves the pressed bar mounted and open, and the later work is its own bar", async (t) => {
	__resetTurnCollapseOpen();
	const first = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		toolRecord("tool:2", { ts: TS + 2_000 }),
		stopAnswer("answer:1", TS + 3_000),
	];
	const frontend = { session_id: "chat-reconcile-a2" };
	const mounted = await mount(t, first, { frontend });
	await click(barTrigger(mounted));
	await flushFrames();
	const pressed = tagged(mounted);
	await mounted.render(
		[
			...first,
			toolRecord("tool:3", { ts: TS + 4_000 }),
			stopAnswer("answer:2", TS + 5_000),
		],
		{ frontend },
	);
	await flushFrames();
	assert.ok(
		pressedBar(mounted) === pressed,
		"the pressed bar was not remounted",
	);
	assert.ok(
		rowBox(mounted, "tool:1") && rowBox(mounted, "tool:2"),
		"still open",
	);
	assert.ok(
		rowBox(mounted, "tool:3") === null,
		"the later work is its own, condensed bar",
	);
	assert.equal(barsOf(mounted).length, 2);
});

test("RECONCILE (b)+(a): a head-cut bar the reader opened stays open and mounted when the head lands, and again when a later answer arrives", async (t) => {
	__resetTurnCollapseOpen();
	const frontend = { session_id: "chat-reconcile-b" };
	const cut = [
		toolRecord("tool:0", { ts: TS + 500 }),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		stopAnswer("answer:1", TS + 2_000),
	];
	const mounted = await mount(t, cut, { frontend });
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "tool:0"), "the reader opened the cut bar");
	const pressed = tagged(mounted);
	const headed = [userRecord("user:0", { ts: TS + 100 }), ...cut];
	await mounted.render(headed, { frontend });
	await flushFrames();
	assert.ok(
		pressedBar(mounted) === pressed,
		"the head landing did not remount it",
	);
	assert.ok(rowBox(mounted, "tool:0"), "and it is still open");
	await mounted.render(
		[
			...headed,
			toolRecord("tool:2", { ts: TS + 3_000 }),
			stopAnswer("answer:2", TS + 4_000),
		],
		{ frontend },
	);
	await flushFrames();
	assert.ok(pressedBar(mounted) === pressed, "nor did the later answer");
	assert.ok(
		rowBox(mounted, "tool:0") && rowBox(mounted, "tool:1"),
		"still open",
	);
});

test("RECONCILE (d): keys of an older shape, a gone run and a neighbour's row render collapsed and open nothing - the bare run key of the PREVIOUS shape never names the wake's bar", async (t) => {
	__resetTurnCollapseOpen();
	const frontend = { session_id: "chat-reconcile-d" };
	/* Under the old shape `answer:1` / `answer:2` named bars; under this one they
	 * are visible rows, never bars, and `seg:answer:2` names the bar ENDING at
	 * answer:2 - which a stored `answer:2#...` must not reach. */
	for (const key of [
		"answer:1",
		"answer:2",
		"answer:1#tool:1",
		"answer:2#wake:1",
		"user:1",
		"gone:1",
		"gone:1#tool:9",
		"seg:",
		"seg:no-such-row",
	]) {
		writeRunExpanded("chat-reconcile-d", key, true);
	}
	const mounted = await mount(
		t,
		[
			userRecord("user:1"),
			toolRecord("tool:1", { ts: TS + 1_000 }),
			stopAnswer("answer:1", TS + 3_000),
			wakeRecord("wake:1", { ts: TS + 10_000 }),
			toolRecord("tool:3", { ts: TS + 11_000 }),
			stopAnswer("answer:2", TS + 12_000),
		],
		{ frontend },
	);
	const bars = barsOf(mounted);
	assert.equal(bars.length, 2, "both spans condense");
	for (const element of bars) {
		assert.equal(
			element.querySelector("button").getAttribute("aria-expanded"),
			"false",
			"no stale key opens either bar",
		);
	}
	assert.ok(rowBox(mounted, "tool:1") === null);
	assert.ok(rowBox(mounted, "tool:3") === null);
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "tool:1"), "the reader can still open one");
	assert.ok(rowBox(mounted, "tool:3") === null, "and only that one");
});

test("PR-4: a turn closed by a terminal marker stays condensed when a wake re-opens it (no assistant close to settle on)", async (t) => {
	__resetTurnCollapseOpen();
	const closed = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		toolRecord("tool:2", { ts: TS + 2_000 }),
		noticeRecord("marker:1", { ts: TS + 3_000 }),
	];
	const mounted = await mount(t, closed);
	const first = bar(mounted);
	assert.ok(first, "the interrupted turn condenses on arrival");
	await mounted.render(
		[
			...closed,
			wakeRecord("wake:1", { ts: TS + 10_000 }),
			toolRecord("tool:3", { ts: TS + 11_000, phase: "running", output: null }),
		],
		{ waiting: true },
	);
	assert.ok(bar(mounted) === first, "the same bar element");
	assert.ok(rowBox(mounted, "tool:1") === null, "still condensed");
	assert.equal(
		barsOf(mounted).length,
		2,
		"new wake cycle condenses as tail bar",
	);
	assert.equal(barsOf(mounted)[0].getAttribute("data-segment-active"), null);
	assert.equal(
		barsOf(mounted)[1].getAttribute("data-segment-active"),
		"true",
		"only the cycle being written is marked active",
	);
});

test("PR-4: a lead-in (stopReason toolUse) merges cleanly into one active bar once its call arrives", async (t) => {
	__resetTurnCollapseOpen();
	const turn = [
		userRecord("user:1"),
		toolRecord("tool:1", { ts: TS + 1_000 }),
		toolRecord("tool:2", { ts: TS + 2_000 }),
		answerRecord("lead:1", {
			ts: TS + 3_000,
			settledAt: TS + 3_000,
			stopReason: "toolUse",
			text: "Let me check the staging table.",
		}),
	];
	const mounted = await mount(t, turn, { waiting: true });
	assert.ok(bar(mounted) !== null, "pre-lead-in work condenses cleanly");
	await mounted.render(
		[
			...turn,
			toolRecord("tool:3", { ts: TS + 4_000, phase: "running", output: null }),
		],
		{ waiting: true },
	);
	assert.equal(
		barsOf(mounted).at(-1)?.getAttribute("data-segment-active"),
		"true",
		"follow-up tool after lead-in condenses as an active bar",
	);
});

/* -------- case 2: the expanded bar survives a wake re-closing the run ------- */

test("case 2: a wake's reply re-closes the run, and the expanded bar stays the same element", async (t) => {
	/*
	 * The lane's case-2 remount through the shipped transcript: the wake lands, its
	 * reply cycle re-closes the run, the elected answer moves - and under the old
	 * rule the bar the reader had expanded was RENAMED, so React unmounted it and
	 * the press was lost. The span's own anchor does not move, so the same element
	 * stays, still open. (The pane's liveness while the reply streams is covered by
	 * PR-4's mounted cases; this test isolates the identity across the same settle
	 * the reader sees.)
	 */
	__resetTurnCollapseOpen();
	const before = [
		userRecord("user:1"),
		toolRecord("tool:1"),
		answerRecord("answer:1"),
	];
	const after = [
		...before,
		wakeRecord("wake:1"),
		toolRecord("tool:2", { ts: TS + 5_000 }),
		answerRecord("answer:2", { ts: TS + 6_000 }),
	];
	const mounted = await mount(t, before);
	const bars = () => [
		...mounted.container.querySelectorAll("[data-turn-summary]"),
	];
	assert.equal(bars().length, 1, "the settled run condenses on load");
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "tool:1"), "the press opens the run");
	/* Tagged by IDENTITY, not by key text: a remount is a new element. */
	bars()[0].__caseTwoProbe = "kept";
	await mounted.render(after);
	await flushFrames();
	assert.equal(bars().length, 2, "the wake's reply cycle adds its own bar");
	assert.ok(
		rowBox(mounted, "tool:1"),
		"the reader's expansion is still open on the first bar",
	);
	assert.equal(
		bars()[0].__caseTwoProbe,
		"kept",
		"and it is the same element, not a remount",
	);
	assert.ok(
		expandedRunsOf(null).has("seg:answer:1"),
		"the stored expansion still names the first bar",
	);
});

/* ---------------------- the quiet turn on screen (S2) ---------------------- */

/** The quiet turn's closing call: an ordinary tool row the UI never paints. */
const quietRecord = (id, over = {}) =>
	toolRecord(id, {
		toolName: "no_reply",
		output: "Quiet.",
		durationS: 0.01,
		...over,
	});

test("the quiet close: the bar stands in, the row never paints, and the copy is the facts without a caption or foot", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * THE R1 PIN'S SHAPE (`[peer][tool][no_reply]`, head-cut: no opening user
	 * row). The bar must carry the turn - a completed mark, the count with only
	 * the work tool in it - while the quiet row itself is never on screen, at
	 * either state, and no caption or foot exists anywhere.
	 */
	const mounted = await mount(t, [
		peerRecord("peer:1"),
		toolRecord("tool:1", { durationS: 3 }),
		quietRecord("quiet:1"),
	]);
	const summary = bar(mounted);
	assert.ok(
		summary,
		"the bar is present (the quiet close is the gate's anchor)",
	);
	assert.equal(
		summary.getAttribute("data-segment-complete"),
		"true",
		"the completed mark is on the bar",
	);
	assert.match(
		summary.textContent,
		/1\+ step/,
		"actions=1: only the work tool; head-cut states the minimum",
	);
	assert.doesNotMatch(
		summary.textContent,
		/Took/,
		"no fabricated duration for a head-cut span",
	);
	assert.ok(
		rowBox(mounted, "quiet:1") === null,
		"the quiet row paints nothing (hidden at paint, not by the bar)",
	);
	assert.equal(
		mounted.container.querySelector("[data-turn-foot]"),
		null,
		"no foot: nothing carries closesTurn on a quiet turn",
	);
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "peer:1"), "the press brings the receipt back");
	assert.ok(rowBox(mounted, "tool:1"), "and the work tool");
	assert.ok(
		rowBox(mounted, "quiet:1") === null,
		"the quiet row is STILL not painted when the bar is open",
	);
});

test("a run of receipts bars as ONE group line — family, count, receipt span — and the press lists the receipts", async (t) => {
	__resetTurnCollapseOpen();
	/* Twelve receipts over 2h14m, each with its quiet close: the design's copy. */
	const rows = [userRecord("user:1")];
	for (let i = 0; i < 12; i += 1) {
		const at = TS + Math.round((i * 8_040_000) / 11);
		rows.push(peerRecord(`peer:${i}`, { ts: at }));
		rows.push(toolRecord(`tool:${i}`, { ts: at + 1_000 }));
		rows.push(quietRecord(`quiet:${i}`, { ts: at + 2_000 }));
	}
	const mounted = await mount(t, rows);
	const summary = bar(mounted);
	assert.ok(summary, "one bar stands over the whole group");
	assert.match(
		summary.textContent,
		/Peer messages/,
		"the family word is plural",
	);
	assert.match(summary.textContent, /12/, "the count is the receipts");
	assert.match(summary.textContent, /2h14m/, "the span is the receipt time");
	assert.doesNotMatch(
		summary.textContent,
		/action|Took/,
		"a group bar speaks in receipts, not in the action clauses",
	);
	assert.ok(
		rowBox(mounted, "peer:0") === null,
		"collapsed: no receipt is mounted",
	);
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "peer:0"), "the press mounts the first receipt");
	assert.ok(rowBox(mounted, "peer:11"), "and the last");
	assert.ok(
		rowBox(mounted, "quiet:0") === null,
		"the quiet rows still paint nothing inside the open bar",
	);
});

test("a receipt appended to the open group's tail updates the count without remounting the bar (no jitter)", async (t) => {
	__resetTurnCollapseOpen();
	const base = [
		userRecord("user:1"),
		peerRecord("peer:1"),
		quietRecord("quiet:1"),
		peerRecord("peer:2"),
		quietRecord("quiet:2"),
	];
	const mounted = await mount(t, base);
	const before = bar(mounted);
	assert.ok(before, "the group bar draws");
	assert.match(before.textContent, /2/, "two receipts");
	const beforeText = before.textContent;
	/*
	 * The third receipt arrives. Its append must change the COUNT and nothing
	 * structural: the same bar element (same React key - the group's own
	 * `qg:<first row>`), no remount, no second bar, no re-expansion.
	 */
	await mounted.render([...base, peerRecord("peer:3"), quietRecord("quiet:3")]);
	await flushFrames();
	const after = bar(mounted);
	assert.ok(after === before, "the very same element, updated in place");
	assert.notEqual(after.textContent, beforeText, "the copy updated");
	assert.match(after.textContent, /3/, "three receipts");
	assert.equal(
		mounted.container.querySelectorAll("[data-turn-summary]").length,
		1,
		"still one bar",
	);
});

test("F3: the receipt that forms the group neither re-collapses the bar nor re-announces it", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * The design-round finding at the operator's requirement: the below-minimum
	 * quiet bar and the group it grows into are ONE bar to the reader. The second
	 * receipt must land inside the reader's open expansion (same key -> same
	 * element) and the settle announcement must not fire again for it.
	 */
	const settled = [
		userRecord("user:1"),
		peerRecord("peer:1"),
		toolRecord("tool:1", { ts: TS + 1_000, durationS: 3 }),
		quietRecord("quiet:1", { ts: TS + 2_000 }),
	];
	const mounted = await mount(t, settled);
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	const summary = bar(mounted);
	assert.ok(summary, "the bar draws");
	await click(barTrigger(mounted));
	await flushFrames();
	assert.ok(rowBox(mounted, "peer:1"), "the reader expanded it");
	const announced = region();
	await mounted.render([...settled, peerRecord("peer:2", { ts: TS + 4_000 })]);
	await flushFrames();
	assert.ok(
		bar(mounted) === summary,
		"the very same bar element, not a remount",
	);
	assert.ok(
		rowBox(mounted, "peer:2"),
		"the new receipt mounts inside the open expansion",
	);
	assert.equal(
		region(),
		announced,
		"no second announcement: the bar is the same bar",
	);
	assert.equal(
		bar(mounted).getAttribute("data-segment-ids"),
		"peer:1 tool:1 quiet:1 peer:2",
		"the bar now hides the grown span, row for row",
	);
});

const activeSourceRows = () => [
	userRecord("active-u"),
	answerRecord("active-final", { stopReason: "stop" }),
	peerRecord("active-p"),
	toolRecord("active-t", {
		toolName: "eval",
		phase: "running",
		output: "Full original synthetic result",
	}),
];
for (const isSmallView of [false, true])
	test(`active receipt disclosure preserves append, actual phase clock, and every material answer (${isSmallView ? "small" : "wide"})`, async (t) => {
		__resetTurnCollapseOpen();
		const frontend = { session_id: `synthetic-active-${isSmallView}` };
		const phase = {
			phase: "thinking",
			activity: { kind: "thinking" },
			startedAt: Date.now() - 8000,
			clock: true,
		};
		const options = {
			frontend,
			waiting: true,
			workingLine: phase,
			isSmallView,
		};
		const rows = activeSourceRows();
		const mounted = await mount(t, rows, options);
		const first = bar(mounted);
		assert.ok(first);
		assert.ok(rowBox(mounted, "active-p") === null);
		assert.ok(rowBox(mounted, "active-final"));
		assert.equal(first.getAttribute("data-segment-active"), "true");
		assert.equal(first.getAttribute("data-segment-complete"), null);
		assert.doesNotMatch(first.textContent, /Took/);
		assert.ok(
			first.textContent.trim().length > 0,
			"active bar displays current tool/phase headline",
		);
		assert.equal(
			mounted.container.querySelectorAll("[data-lo-working-line]").length,
			0,
			"WorkingLine yields while the active tool-group bar owns liveness",
		);
		await click(first.querySelector("button"));
		assert.ok(rowBox(mounted, "active-p"));
		assert.ok(rowBox(mounted, "active-t"));
		await mounted.render([...rows, peerRecord("active-p2")], options);
		assert.ok(bar(mounted) === first);
		assert.equal(
			first.querySelector("button").getAttribute("aria-expanded"),
			"true",
		);
		assert.ok(rowBox(mounted, "active-p2"));
		const stopped = [
			...rows.map((r) => (r.id === "active-t" ? { ...r, phase: "done" } : r)),
			peerRecord("active-p2"),
			quietRecord("active-q"),
		];
		await mounted.render(stopped, {
			...options,
			waiting: false,
			workingLine: null,
		});
		assert.ok(bar(mounted) === first);
		assert.equal(
			first.querySelector("button").getAttribute("aria-expanded"),
			"true",
		);
		await mounted.render(
			[...stopped, answerRecord("active-material", { stopReason: "stop" })],
			{ ...options, waiting: false, workingLine: null },
		);
		assert.ok(bar(mounted) === first);
		assert.ok(rowBox(mounted, "active-final"));
		assert.ok(rowBox(mounted, "active-material"));
	});

test("active summary yields WorkingLine while active bar shimmers; head cut keeps active bar", async (t) => {
	__resetTurnCollapseOpen();
	const rows = activeSourceRows();
	const mounted = await mount(t, rows, {
		waiting: true,
		workingLine: {
			phase: "thinking",
			activity: { kind: "thinking" },
			clock: true,
		},
	});
	assert.ok(bar(mounted).querySelector("[data-lo-working-line]") === null);
	assert.equal(
		mounted.container.querySelector(
			"[data-lo-transcript-foot] [data-lo-working-line]",
		),
		null,
		"WorkingLine yields in footer while active tool-group bar shimmers",
	);
	const since = Date.now() - 8000;
	await mounted.render(rows.slice(2), {
		waiting: true,
		hasMore: true,
		workingLine: {
			phase: "thinking",
			activity: { kind: "thinking" },
			clock: true,
			startedAt: since,
		},
	});
	assert.ok(bar(mounted) !== null);
	assert.equal(bar(mounted).getAttribute("data-segment-active"), "true");
	assert.equal(
		mounted.container.querySelectorAll("[data-lo-working-line]").length,
		0,
	);
	assert.doesNotMatch(bar(mounted).textContent, /Took/);
});

for (const frontend of [null, { session_id: "synthetic-main-transition" }]) {
	test(`closed future-token disclosure keeps visible anchors and announces once (${frontend ? "main" : "embedded"})`, async (t) => {
		__resetTurnCollapseOpen();
		const rows = activeSourceRows();
		const mounted = await mount(t, rows, { waiting: true, frontend });
		const output = mounted.container.querySelector(
			"[data-condense-announcement]",
		);
		assert.ok(output !== null);
		const utterances = [];
		const observer = new window.MutationObserver(() => {
			if (output.textContent) utterances.push(output.textContent);
		});
		observer.observe(output, {
			childList: true,
			characterData: true,
			subtree: true,
		});
		t.after(() => observer.disconnect());
		const updates = [
			{ text: "", streaming: true },
			{ text: "Actual material progress", streaming: true },
			{ text: "Actual material answer", streaming: false, stopReason: "stop" },
		];
		for (const shape of updates) {
			await mounted.render([...rows, answerRecord("future-answer", shape)], {
				waiting: true,
				frontend,
			});
			/* R3 restores default CLOSED keys to seg:<visible-final>. Unlike a
			 * reader-open disclosure, this closed bar has no qg ownership to retain.
			 * Pin visible-final exclusion and exact children, not its DOM node. */
			const current = bar(mounted);
			assert.ok(current !== null);
			assert.equal(
				current.querySelector("button").getAttribute("aria-expanded"),
				"false",
			);
			assert.deepEqual(
				(current.getAttribute("data-segment-ids") ?? "").split(" "),
				["active-p", "active-t"],
			);
			assert.ok(
				rowBox(mounted, "active-final") !== null,
				"prior final remains visible",
			);
			if (shape.text)
				assert.ok(
					rowBox(mounted, "future-answer") !== null,
					"real first token remains visible",
				);
			if (shape.streaming)
				assert.equal(utterances.length, 0, "no announcement while thinking");
		}
		assert.equal(utterances.length, 1, "exactly one settlement sentence");
		await mounted.render(
			[...rows, answerRecord("future-answer", updates.at(-1))],
			{ waiting: false, frontend },
		);
		assert.equal(
			utterances.length,
			1,
			"same settled episode does not announce twice",
		);
	});

	test(`OPEN future-token disclosure retains its element and focused child (${frontend ? "main" : "embedded"})`, async (t) => {
		__resetTurnCollapseOpen();
		const rows = activeSourceRows();
		const mounted = await mount(t, rows, { waiting: true, frontend });
		await click(barTrigger(mounted));
		const opened = bar(mounted);
		const child = rowBox(mounted, "active-t")?.querySelector("button");
		assert.ok(
			child != null,
			"the real expanded child exposes a focusable control",
		);
		await act(async () => child.focus());
		assert.ok(document.activeElement === child);
		for (const shape of [
			{ text: "", streaming: true },
			{ text: "Actual material progress", streaming: true },
			{ text: "Actual material answer", streaming: false, stopReason: "stop" },
		]) {
			await mounted.render([...rows, answerRecord("future-answer", shape)], {
				waiting: true,
				frontend,
			});
			assert.ok(
				bar(mounted) === opened,
				"proved overlap retains the OPEN qg component",
			);
			assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "true");
			assert.ok(
				document.activeElement === child,
				"focused child survives the visible boundary",
			);
			assert.ok(rowBox(mounted, "active-final") !== null);
			if (shape.text) assert.ok(rowBox(mounted, "future-answer") !== null);
		}
	});
}

/* V2 rendered SOURCE controls; JSX/focus still requires actual later execution. */
test("v2 expanded disclosure counts exactly its own receipt and spawn, never wire totals", async (t) => {
	const records = [
		peerRecord("count-peer"),
		toolRecord("count-tool", { toolName: "task", durationS: 2.6 }),
		answerRecord("count-final", { stopReason: "stop" }),
	];
	const fixture = (n) => ({
		runs: new Map([
			[
				"count-final",
				{
					actions: n,
					workedSeconds: n === 113319 ? 50340 : 100680,
					failed: 0,
					complete: true,
					openingUserId: "offpage",
					closingAnswerId: "count-final",
					crossSessionActions: 0,
					crossSessionWorkedSeconds: 0,
				},
			],
		]),
		page: { ids: new Set(records.map((r) => r.id)) },
	});
	const mounted = await mount(t, records, { openFrame: fixture(113319) });
	// This file's real helpers: ONE bar per fixture, so `bar`/`barTrigger`.
	const theBar = bar(mounted);
	assert.ok(theBar);
	const button = barTrigger(mounted);
	assert.match(button.textContent, /1\+ step/);
	assert.doesNotMatch(button.textContent, /113319|13h59|Took/);
	await click(button);
	assert.ok(rowBox(mounted, "count-peer"));
	assert.ok(rowBox(mounted, "count-tool"));
	assert.equal(theBar.contains(rowBox(mounted, "count-final")), false);
	await mounted.render(records, { openFrame: fixture(226638) });
	assert.ok(bar(mounted) === theBar);
	assert.equal(button.getAttribute("aria-expanded"), "true");
	assert.doesNotMatch(button.textContent, /226638|113319|Took/);
});
test("v2 one open bar survives 129 unrelated complete owners without opening neighbors", async (t) => {
	__resetTurnCollapseOpen();
	const records = [
		userRecord("alias-user"),
		answerRecord("alias-final", { stopReason: "stop" }),
	];
	for (let i = 0; i < 129; i++)
		records.push(
			peerRecord(`alias-peer-${i}`),
			toolRecord(`alias-tool-${i}`),
			answerRecord(`alias-answer-${i}`, { stopReason: "stop" }),
		);
	const over = {
		frontend: { session_id: "synthetic-alias-129" },
		viewEpoch: 1,
	};
	const mounted = await mount(t, records, over);
	assert.ok(bar(mounted) !== null);
	await click(barTrigger(mounted));
	assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "true");
	const prepended = [
		...records.slice(0, 2),
		peerRecord("alias-prefix"),
		...records.slice(2),
	];
	await mounted.render(prepended, over);
	/*
	 * WHAT THIS PINS, and what it no longer does. The key is retained across the
	 * prepend (the plan hands the SAME `qg:alias-peer-0` back, measured), so the
	 * reader's open state follows it. The bar's DOM NODE is replaced anyway:
	 * upstream's transcript slots (#1021, `candidateSlots`) key a bar's wrapper on
	 * its FIRST RECORD ID, and a prepend into the bar changes that id. The same
	 * assertion fails on base `4ec2dd1` production code, so it is not this
	 * change's regression; what the reader sees is pinned instead: exactly ONE
	 * bar open, it is the bar that was opened, its rows are mounted, and no
	 * neighbour opened. Node identity is deliberately not asserted.
	 */
	const bars = [...mounted.container.querySelectorAll("[data-turn-summary]")];
	const openBars = bars.filter(
		(el) =>
			el.querySelector("button")?.getAttribute("aria-expanded") === "true",
	);
	assert.ok(
		openBars.length === 1,
		`one bar open after the prepend, found ${openBars.length} of ${bars.length}`,
	);
	assert.ok(
		(openBars[0].getAttribute("data-segment-ids") ?? "")
			.split(" ")
			.includes("alias-tool-0"),
		"the open bar is the one the reader opened",
	);
	assert.ok(rowBox(mounted, "alias-tool-0") !== null, "its rows are mounted");
	// Explicit clear invalidates alias evidence without treating unchanged
	// owner/view epochs as a positive source-transition certificate.
	await mounted.render([], { ...over, viewEpoch: 2 });
	await mounted.render(prepended, { ...over, viewEpoch: 2 });
	/*
	 * The collapsed half of the pair belongs HERE, not beside the open half:
	 * the 129-owner prepend is not a source transition, so it leaves the
	 * reader's bar open, and only the explicit epoch clear above is one, so
	 * only now does the bar stand collapsed again.
	 */
	assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "false");
	__resetTurnCollapseOpen();
});

test("F6: a group bar's printed receipt count and its announcement agree", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * Reviewer F6. A `subagent:` notice is an episode origin but not a quiet-group
	 * trigger, so `[wake, subagent notice, wake]` has `facts.group.count === 2`
	 * and `internal.receipts === 3`. The bar prints the receipts figure; the live
	 * region announced the group figure, so a screen-reader user was told a
	 * different number from the one on screen. One source for both.
	 */
	const running = [
		userRecord("f6-user", { ts: TS }),
		answerRecord("f6-final", { ts: TS + 1_000, stopReason: "stop" }),
		wakeRecord("f6-w1", { ts: TS + 2_000 }),
		noticeRecord("subagent:f6", {
			ts: TS + 3_000,
			level: "info",
			complete: false,
			text: "Subagent finished",
		}),
		wakeRecord("f6-w2", { ts: TS + 4_000 }),
		toolRecord("f6-tool", { ts: TS + 5_000, durationS: 1 }),
	];
	const mounted = await mount(t, running, { waiting: true });
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	await mounted.render(
		[
			...running,
			answerRecord("f6-final-2", { ts: TS + 6_000, stopReason: "stop" }),
		],
		{},
	);
	const printed = [...bar(mounted).textContent.matchAll(/\d+/g)].map(
		(m) => m[0],
	);
	assert.ok(printed.includes("3"), `the bar prints 3 receipts: ${printed}`);
	assert.match(region(), /\b3\b/, `the announcement says 3: "${region()}"`);
	assert.doesNotMatch(region(), /\b2\b/, "and never the group-only figure");
});

test("U1: a head-cut group's sentence carries the bar's minimum marker", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	/*
	 * Design review round 1, U1. The fixture is a run with NO opening user row
	 * (the loaded edge): every count in it is a minimum, and the bar says so -
	 * `2+` with "At least 2 messages - earlier rows are not loaded" on the count
	 * span. Before the fix the live region said "Peer messages: 2." - a bare
	 * figure more exact than anything on screen.
	 */
	const cut = [
		peerRecord("hc-p1", { ts: TS + 1_000 }),
		peerRecord("hc-p2", { ts: TS + 2_000 }),
		toolRecord("hc-tool", { ts: TS + 3_000, durationS: 1, phase: "running" }),
	];
	const mounted = await mount(t, cut, { waiting: true, hasMore: true });
	assert.equal(
		bar(mounted)?.getAttribute("data-segment-active"),
		"true",
		"while running, bar is active",
	);
	await mounted.render(
		[
			peerRecord("hc-p1", { ts: TS + 1_000 }),
			peerRecord("hc-p2", { ts: TS + 2_000 }),
			toolRecord("hc-tool", { ts: TS + 3_000, durationS: 1, phase: "done" }),
			answerRecord("hc-final", { ts: TS + 5_000, stopReason: "stop" }),
		],
		{ hasMore: true, waiting: false },
	);
	assert.match(
		bar(mounted)?.textContent ?? "",
		/2\+/,
		"once settled, the head-cut group bar paints its minimum marker",
	);
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	assert.equal(
		region(),
		"Peer messages: at least 2.",
		"the sentence states the same minimum in words",
	);
});

test("a lone opening receipt with 0 tools stays loose; once a tool runs it condenses immediately", async (t) => {
	__resetTurnCollapseOpen();
	const lone = await mount(t, [peerRecord("hm-peer")], {
		waiting: true,
		hasMore: false,
	});
	assert.ok(
		bar(lone) === null,
		"lone opening receipt with 0 tools stays loose",
	);
	assert.ok(rowBox(lone, "hm-peer"), "and its content is mounted");
	const withTool = [
		peerRecord("hm-peer"),
		toolRecord("hm-tool", { toolName: "eval", phase: "running" }),
	];
	const more = await mount(t, withTool, { waiting: true, hasMore: true });
	assert.ok(bar(more), "running tool condenses immediately as active bar");
	assert.equal(bar(more).getAttribute("data-segment-active"), "true");
	const none = await mount(t, withTool, { waiting: true, hasMore: false });
	assert.ok(
		bar(none),
		"running tool condenses immediately even with hasMore=false",
	);
	assert.equal(bar(none).getAttribute("data-segment-active"), "true");
});

test("rows hidden by the render window count as older rows (hidden > 0 arm)", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * Caller arm 2: `hasMore` is FALSE, every row is loaded, but the render window
	 * shows only the newest, so the visible head is a CUT and a peer at its edge
	 * must condense like the `hasMore` case.
	 *
	 * THE FIXTURE MUST EXCEED THE SNAP'S REACH, and an earlier one did not. The
	 * window snaps its top edge onto the run's opening user row when that row is
	 * within `WINDOW_ALIGN_MAX_EXTRA` (300) rows of the edge, so a 62-row run is
	 * mounted whole and `hidden` is 0 - its precondition was false. 300 tools
	 * between the answer and the peer put the edge exactly on the peer (362 rows,
	 * `alignSize` 60, `hidden` 302). The assertions are booleans on purpose: a
	 * failing `assert.equal(<jsdom node>, null)` makes node format the node and
	 * the process balloons past 2 GB, which is how that earlier failure presented
	 * as a kill instead of a message.
	 */
	const records = [
		userRecord("hid-user"),
		answerRecord("hid-final", { stopReason: "stop" }),
	];
	for (let i = 0; i < 300; i += 1)
		records.push(toolRecord(`hid-pre-${i}`, { phase: "done" }));
	records.push(peerRecord("hid-peer"));
	for (let i = 0; i < 58; i += 1)
		records.push(toolRecord(`hid-post-${i}`, { phase: "done" }));
	records.push(toolRecord("hid-live", { phase: "running" }));
	const mounted = await mount(t, records, { waiting: true, hasMore: false });
	assert.ok(rowBox(mounted, "hid-user") === null, "precondition: head hidden");
	assert.ok(
		rowBox(mounted, "hid-final") === null,
		"precondition: answer hidden",
	);
	assert.ok(bar(mounted) !== null, "hidden rows are older rows: it condenses");
	assert.ok(
		rowBox(mounted, "hid-peer") === null,
		"the peer sits behind its bar",
	);
});

test("a settled head-cut bar keeps its key, open state and silence when the head lands", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * R2-2. `[peer, 4 tools, settled answer]` with `hasMore` is a SETTLED cut bar:
	 * it condenses as an ordinary bar either way, so the older-rows seed must not
	 * turn it into an internal episode keyed `qg:p` - when the head then lands the
	 * span becomes ordinary again (`seg:a`), the key changes and the reader's open
	 * disclosure closes with a false settle announcement. Base stays open and silent.
	 */
	const cut = [
		peerRecord("hl-peer"),
		toolRecord("hl-t1", { ts: TS + 3_000 }),
		toolRecord("hl-t2", { ts: TS + 4_000 }),
		toolRecord("hl-t3", { ts: TS + 5_000 }),
		toolRecord("hl-t4", { ts: TS + 6_000 }),
		answerRecord("hl-final", { ts: TS + 7_000, stopReason: "stop" }),
	];
	const mounted = await mount(t, cut, { hasMore: true });
	assert.ok(bar(mounted) !== null, "the settled cut bar stands");
	await click(barTrigger(mounted));
	assert.equal(barTrigger(mounted).getAttribute("aria-expanded"), "true");
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	await mounted.render([userRecord("hl-user", { ts: TS + 1_000 }), ...cut], {
		hasMore: false,
	});
	assert.equal(
		barTrigger(mounted).getAttribute("aria-expanded"),
		"true",
		"the reader's open bar survives the head landing",
	);
	assert.equal(region(), "", "and nothing is announced");
});

test("R3: a closed appendable episode announces once - at its close, not at a quiet beat (settle-latch convergence round)", async (t) => {
	__resetTurnCollapseOpen();
	/*
	 * RETIMED EXPRESSION (settle-latch convergence round, 2026-10-17). The
	 * original case read the pane's quiet flag as the episode's arrival:
	 * `waiting: false` with the tool done was treated as the settle, the sentence
	 * was asserted at that beat, and the close was asserted silent. This pane is
	 * one the latch has WATCHED (a session-less mount shares the `""` bucket, and
	 * the live pass below arms it), and a liveness dip reads exactly like that
	 * beat - flag quiet, no settled close landed, the next step re-enters live -
	 * so the sentence may no longer land there. What moved is the dip expression
	 * of (a)+(b): the quiet beat and the re-entry stay silent, and the close that
	 * actually ends the cycle announces once. The intent is unchanged: a live
	 * episode is not recorded as announced, the arrival announces exactly once,
	 * re-entry does not repeat it, and the anchor the closed span gains adds no
	 * second sentence.
	 */
	const head = [
		userRecord("ak-user"),
		answerRecord("ak-final", { stopReason: "stop" }),
	];
	const live = [
		...head,
		peerRecord("ak-peer"),
		toolRecord("ak-tool", { phase: "running" }),
	];
	const mounted = await mount(t, live, { waiting: true });
	assert.equal(
		watchedRunOf(null),
		"ak-user",
		"the live pass armed the latch for this pane's bucket",
	);
	const region = () =>
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent ?? "";
	assert.equal(region(), "", "live episode is not recorded as announced");
	const settled = [
		...head,
		peerRecord("ak-peer"),
		toolRecord("ak-tool", { phase: "done" }),
	];
	// THE QUIET BEAT: no sentence - the pane is quiet, but nothing has closed.
	await mounted.render(settled, { waiting: false });
	assert.equal(
		region(),
		"",
		"a quiet beat does not announce the still-open episode",
	);
	// Re-entering a live pass must not speak it either.
	await mounted.render(settled, { waiting: true });
	assert.equal(region(), "", "nor does the re-entry");
	// THE CLOSE lands: exactly one sentence, and the span gains its visible anchor.
	const closed = [
		...settled,
		toolRecord("ak-tool2"),
		answerRecord("ak-close", { stopReason: "stop" }),
	];
	await mounted.render(closed, { waiting: false });
	const first = region();
	assert.equal(first, "Ran 2 commands.", "the close announces once");
	await mounted.render(closed, { waiting: false });
	assert.equal(region(), first, "and never twice");
	assert.ok(rowBox(mounted, "ak-final") !== null, "first final stays outside");
	assert.ok(
		rowBox(mounted, "ak-close") !== null,
		"new visible anchor stays outside",
	);
});

test("R3: actionable lone peer before a genuine final is a visible negative control", async (t) => {
	const mounted = await mount(
		t,
		[
			peerRecord("negative-peer", {
				body: "Please check the deployment status before proceeding.",
			}),
			answerRecord("negative-final", {
				text: "The deployment is paused pending the requested check.",
				streaming: true,
				stopReason: null,
			}),
		],
		{ waiting: true },
	);
	assert.ok(
		rowBox(mounted, "negative-peer") !== null,
		"actionable receipt stays inline",
	);
	assert.ok(
		rowBox(mounted, "negative-final") !== null,
		"genuine final stays visible",
	);
	assert.ok(
		bar(mounted) === null,
		"no preceding loaded answer or second receipt licenses an internal episode",
	);
});

/** Real operator journal: the answer promises an MP3, and the supplement that
 * follows it must never become the trace disclosure's child. Image/file peers
 * augment this same record to pin the shared mechanism, not an audio exception. */
test("8d652185377c highlights remain answer siblings with the trace closed and open", async (t) => {
	__resetTurnCollapseOpen();
	const fixture = JSON.parse(
		await readFile(
			new URL("./fixtures/turn-highlights-8d652185377c.json", import.meta.url),
			"utf8",
		),
	);
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: fixture.entries,
		has_more: false,
		cursor_missing: false,
	});
	const supplement = state.records.find(
		(record) => record.kind === "supplement",
	);
	assert.ok(
		supplement,
		"actual journal resolves through the production reducer",
	);
	const records = state.records.map((record) =>
		record === supplement
			? {
					...record,
					files: [
						{
							path: "bird.png",
							name: "bird.png",
							kind: "image",
							sizeBytes: 120,
							mtime: 0,
							why: "regression neighbor",
						},
						{
							path: "bird-notes.txt",
							name: "bird-notes.txt",
							kind: "text",
							sizeBytes: 40,
							mtime: 0,
							why: "regression neighbor",
						},
					],
				}
			: record,
	);
	const mounted = await mount(t, state.records);
	const assertDurable = (neighbors = false) => {
		const strip = rowBox(mounted, supplement.id);
		assert.ok(
			strip,
			"here it is must have visible highlights, not just promised prose",
		);
		assert.equal(
			strip.closest("[data-turn-summary]"),
			null,
			"highlight strip is never a descendant of the collapsible trace",
		);
		assert.ok(
			strip.querySelector("[data-supplement-sound-title]"),
			"real MP3 callout",
		);
		if (neighbors) {
			assert.ok(
				strip.querySelector("[data-supplement-images]"),
				"image grid shares durable placement",
			);
			assert.ok(
				strip.querySelector("[data-supplement-file]"),
				"ordinary file shares durable placement",
			);
		}
		return strip;
	};
	assert.ok(bar(mounted), "real session's action group starts closed");
	const strip = assertDurable();
	await click(barTrigger(mounted));
	assert.equal(
		assertDurable(),
		strip,
		"expanding the trace preserves the strip's DOM identity",
	);
	await click(barTrigger(mounted));
	assert.equal(
		assertDurable(),
		strip,
		"collapsing the trace preserves the strip's DOM identity",
	);
	await mounted.render(records);
	assertDurable(true);
	await click(barTrigger(mounted));
	assertDurable(true);
});

// R1-1: an open steering draft must not outlive the job it could still steer.
// Keep a file on the done row so this tests the form guard, not row removal.
test("a condensed Highlights adjustment closes when preparation settles", async (t) => {
	__resetTurnCollapseOpen();
	const supplement = {
		kind: "supplement",
		id: "supplement:answer:adjust",
		ts: TS + 4000,
		anchor: "answer:adjust",
		job: "0123456789ab",
		version: 1,
		state: "running",
		live: true,
		dismissed: false,
		error: "",
		files: [
			{
				path: "notes.txt",
				name: "notes.txt",
				kind: "text",
				sizeBytes: 40,
				mtime: 0,
				why: "regression",
			},
		],
		filesMore: 0,
		more: [],
		components: [],
	};
	const rows = [
		userRecord("user:adjust"),
		toolRecord("tool:adjust"),
		answerRecord("answer:adjust"),
		supplement,
	];
	const options = {
		attachmentScope: { sessionId: "faced00d0001", childId: null },
	};
	const mounted = await mount(t, rows, options);
	await click(mounted.container.querySelector("[data-supplement-adjust]"));
	assert.ok(
		mounted.container.querySelector("[data-supplement-adjust-form]"),
		"preparing job accepts an adjustment",
	);
	await mounted.render(
		rows.map((row) =>
			row === supplement ? { ...row, state: "done", live: false } : row,
		),
		options,
	);
	assert.ok(
		mounted.container.querySelector(
			"[data-supplement-condensed] [data-supplement-file]",
		),
		"the done Highlights row remains present and condensed",
	);
	assert.equal(
		Boolean(mounted.container.querySelector("[data-supplement-adjust-form]")),
		false,
		"a settled job exposes no live steer input",
	);
});

/** A sanitized receipt shape from the inbound producer, never the private body. */
test("Bridge incoming reducer rows condense across quiet cycles without hiding the operator boundaries", async (t) => {
	__resetTurnCollapseOpen();
	const fixture = JSON.parse(
		await readFile(
			new URL("./fixtures/bridge-incoming.json", import.meta.url),
			"utf8",
		),
	);
	const reduced = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: fixture.entries,
		has_more: false,
		cursor_missing: false,
	}).records;
	assert.equal(reduced.length, 2);
	const records = [
		userRecord("bridge-user"),
		answerRecord("bridge-final", { stopReason: "stop" }),
		reduced[0],
		toolRecord("bridge-history", {
			toolName: "bridge",
			args: { op: "channel_history", channel_id: "synthetic-conversation" },
		}),
		toolRecord("bridge-post", {
			toolName: "bridge",
			args: {
				op: "channel_post",
				channel_id: "synthetic-conversation",
				text: "Acknowledged.",
			},
		}),
		toolRecord("bridge-quiet-1", { toolName: "no_reply" }),
		reduced[1],
		toolRecord("bridge-send", {
			toolName: "send",
			args: { target: "synthetic-peer", message: "Received." },
		}),
		toolRecord("bridge-quiet-2", { toolName: "no_reply" }),
	];
	const mounted = await mount(t, records);
	assert.ok(rowBox(mounted, "bridge-user"), "true user remains visible");
	assert.ok(rowBox(mounted, "bridge-final"), "true final remains visible");
	assert.equal(
		mounted.container.querySelectorAll("[data-turn-summary]").length,
		1,
		"one internal episode, not a separate top-level notice per Bridge receipt",
	);
	assert.equal(
		rowBox(mounted, "bridge-receipt-1"),
		null,
		"receipt folds with the work",
	);
	await click(barTrigger(mounted));
	assert.ok(rowBox(mounted, "bridge-receipt-1"));
	assert.ok(rowBox(mounted, "bridge-receipt-2"));
	const receipt = rowBox(mounted, "bridge-receipt-1");
	assert.equal(receipt.textContent, "Message from Example member");
	await click(
		receipt.querySelector('[data-calm-receipt] button[aria-expanded="false"]'),
	);
	assert.match(receipt.textContent, /Received/);
	assert.doesNotMatch(
		rowBox(mounted, "bridge-receipt-1").textContent,
		/team bridge message:/,
	);
	assert.ok(!bar(mounted).contains(rowBox(mounted, "bridge-final")));
});

/*
 * PR #1977 review R3: with no `team_bridge_card_body` capability (an older
 * backend; this mount advertises none) the open pane must be today's pane:
 * the "unavailable" sentence in BridgeDetail's outcome slot ABOVE the
 * provenance line, and no body section mounted (so no request either).
 */
test("Bridge incoming pane on a backend without the body read keeps today's sentence above the provenance line", async (t) => {
	__resetTurnCollapseOpen();
	const fixture = JSON.parse(
		await readFile(
			new URL("./fixtures/bridge-incoming.json", import.meta.url),
			"utf8",
		),
	);
	const reduced = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: fixture.entries,
		has_more: false,
		cursor_missing: false,
	}).records;
	const mounted = await mount(t, [
		userRecord("bridge-legacy-user"),
		answerRecord("bridge-legacy-final", { stopReason: "stop" }),
		reduced[0],
		toolRecord("bridge-legacy-quiet", { toolName: "no_reply" }),
	]);
	await click(barTrigger(mounted));
	const row = rowBox(mounted, "bridge-receipt-1");
	assert.ok(row, "the receipt is visible once the fold opens");
	await click(row.querySelector("button[aria-expanded]"));
	const outcome = row.querySelector('[data-detail-section="bridge-outcome"]');
	const provenance = row.querySelector("[data-bridge-provenance]");
	assert.ok(outcome && provenance, "pane open with outcome and provenance");
	assert.equal(outcome.textContent, "Message body unavailable.");
	assert.ok(
		outcome.compareDocumentPosition(provenance) &
			outcome.ownerDocument.defaultView.Node.DOCUMENT_POSITION_FOLLOWING,
		"the sentence sits above the provenance line, where it always was",
	);
	assert.equal(
		row.querySelector("[data-bridge-body-state]"),
		null,
		"no body section is mounted without the capability",
	);
});

test("Bridge incoming action fold retains both receipts through live settle and the next activation", async (t) => {
	__resetTurnCollapseOpen();
	const fixture = JSON.parse(
		await readFile(
			new URL("./fixtures/bridge-incoming.json", import.meta.url),
			"utf8",
		),
	);
	const receipts = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: fixture.entries,
		has_more: false,
		cursor_missing: false,
	}).records;
	const records = [
		userRecord("bridge-live-user"),
		receipts[0],
		toolRecord("bridge-live-history", {
			toolName: "bridge",
			args: { op: "channel_history" },
		}),
		receipts[1],
		toolRecord("bridge-live-post", {
			toolName: "bridge",
			args: { op: "channel_post", text: "Acknowledged." },
		}),
		toolRecord("bridge-live-send", {
			toolName: "send",
			args: { target: "synthetic-peer", message: "Received." },
		}),
	];
	const mounted = await mount(t, records, { waiting: true });
	const summary = bar(mounted);
	assert.ok(
		summary,
		"unified active TurnSummary exists while the turn is live",
	);
	assert.equal(
		mounted.container.querySelector("[data-fold-ids]"),
		null,
		"zero TraceFolds render in unified transcript flow",
	);
	assert.match(summary.dataset.segmentIds ?? "", /bridge-receipt-1/);
	assert.match(summary.dataset.segmentIds ?? "", /bridge-receipt-2/);
	assert.equal(rowBox(mounted, "bridge-receipt-1"), null);
	const settled = [
		...records,
		toolRecord("bridge-live-close", { toolName: "no_reply" }),
	];
	await mounted.render(settled, { waiting: false });
	await mounted.render([...settled, { ...receipts[0], id: "bridge-next" }], {
		waiting: true,
	});
	assert.ok(
		rowBox(mounted, "bridge-live-user"),
		"operator boundary survives activation",
	);
	assert.equal(
		rowBox(mounted, "bridge-receipt-1"),
		null,
		"settled episode does not reopen on next activation",
	);
});

test("Bridge current and legacy metadata agree across live delta, lazy history and reload without admitting a body", async (t) => {
	__resetTurnCollapseOpen();
	const fixture = JSON.parse(
		await readFile(
			new URL("./fixtures/bridge-incoming.json", import.meta.url),
			"utf8",
		),
	);
	const entries = structuredClone(fixture.entries);
	entries[0].payload.details.bridge_receipt = {
		v: 1,
		sender: { name: "Example member", kind: "human" },
		conversation: { kind: "dm" },
		attachment_count: 1,
		body: "Never admitted text",
		admission: { state: "admitted" },
	};
	const live = applyEvent(EMPTY_TRANSCRIPT, {
		type: "history_delta",
		messages: entries.map((entry) => ({ id: entry.id, ...entry.payload })),
	});
	const tail = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [entries[1]],
		has_more: true,
		cursor_missing: false,
	});
	const replay = applyHistoryPage(tail, {
		entries: [entries[0]],
		has_more: false,
		cursor_missing: false,
	});
	assert.deepEqual(
		live.records.map((r) => r.bridgeReceipt),
		replay.records.map((r) => r.bridgeReceipt),
	);
	assert.equal(replay.records[0].bridgeReceipt.attachmentCount, 1);
	const mounted = await mount(t, replay.records, {
		frontend: { session_id: "synthetic-bridge-reload" },
	});
	for (
		let depth = 0;
		depth < 2 && !rowBox(mounted, "bridge-receipt-1");
		depth += 1
	) {
		await click(
			mounted.container.querySelector(
				'[data-fold-ids] button[aria-expanded="false"], [data-turn-summary] button[aria-expanded="false"]',
			),
		);
	}
	const receipt = rowBox(mounted, "bridge-receipt-1");
	assert.ok(
		receipt,
		"turn and action disclosures both reveal their original receipt row",
	);
	await click(receipt.querySelector("button"));
	assert.match(receipt.textContent, /Received from Example member/);
	assert.match(receipt.textContent, /Direct message/);
	assert.match(receipt.textContent, /Message body unavailable/);
	assert.doesNotMatch(receipt.textContent, /Never admitted text/);
	assert.equal(
		mounted.container.querySelectorAll("img").length,
		0,
		"attachment counts never manufacture an image ref",
	);
	const reload = await mount(t, replay.records, {
		frontend: { session_id: "synthetic-bridge-reload" },
	});
	assert.equal(
		reload.container.querySelectorAll("[data-turn-summary]").length,
		1,
		"reload preserves one receipt episode rather than splitting notices",
	);
	assert.equal(
		reload.container.querySelectorAll("img").length,
		0,
		"reload does not invent admitted media",
	);
});

test("Bridge admitted history media rolls into the receipt episode and surfaces via FoldMedia collage", async (t) => {
	__resetTurnCollapseOpen();
	const fixture = JSON.parse(
		await readFile(
			new URL("./fixtures/bridge-incoming.json", import.meta.url),
			"utf8",
		),
	);
	const receipts = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: fixture.entries,
		has_more: false,
		cursor_missing: false,
	}).records;
	const history = toolRecord("bridge-media-history", {
		toolName: "bridge",
		args: { op: "channel_history", channel_id: "synthetic-conversation" },
		images: [shotImage("bridge-media-history", 0)],
	});
	const mounted = await mount(t, [
		userRecord("bridge-media-user"),
		answerRecord("bridge-media-final", { stopReason: "stop" }),
		receipts[0],
		history,
		receipts[1],
		toolRecord("bridge-media-quiet", { toolName: "no_reply" }),
	]);
	assert.equal(
		rowBox(mounted, "bridge-media-history"),
		null,
		"picture-only bridge history call rolls into the collapsed episode instead of splitting it",
	);
	assert.equal(
		mounted.container.querySelectorAll("[data-turn-summary]").length,
		1,
		"incoming receipts and picture-only tool stay unified in ONE tool group",
	);
	assert.equal(
		mounted.container.querySelectorAll("img").length,
		1,
		"FoldMedia renders the picture collage thumbnail beneath the collapsed bar",
	);
	assert.ok(
		rowBox(mounted, "bridge-media-final"),
		"real final answer remains outside receipt condensation",
	);
});

/*
 * B3b: the head-cut bar's words were template English (the "At least ..." titles,
 * the group label, the settle sentence's frame and its "at least" marker), so a
 * French reader heard and hovered English. All of it now reads `t()` at render.
 */
test("the head-cut bar's titles plural by count in English", () => {
	const actions = (count) =>
		translate("ui.chat.canonical.turn_summary.actions_at_least", { count });
	const messages = (count) =>
		translate("ui.chat.canonical.turn_summary.messages_at_least", { count });
	assert.equal(
		actions(1),
		"At least 1 action — earlier rows of this turn are not loaded",
	);
	assert.equal(
		actions(2),
		"At least 2 actions — earlier rows of this turn are not loaded",
	);
	assert.equal(
		actions(1200),
		"At least 1200 actions — earlier rows of this turn are not loaded",
	);
	assert.equal(messages(1), "At least 1 message — earlier rows are not loaded");
	assert.equal(
		messages(2),
		"At least 2 messages — earlier rows are not loaded",
	);
});

test("a head-cut group bar speaks and titles itself in the active locale", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	registerCatalogue("fr", {
		"ui.chat.canonical.segment.group.peer": "⟦fr⟧ pairs",
		"ui.chat.canonical.turn_summary.messages_at_least":
			"{count, plural, one {⟦fr⟧ au moins # message} other {⟦fr⟧ au moins # messages}}",
		"ui.chat.canonical.condense.at_least": "⟦fr⟧ au moins {stated}",
		"ui.chat.canonical.condense.sentence": "{lead} ⟦fr⟧: {parts} ⟦fr⟧.",
	});
	setLocale("fr");
	t.after(() => {
		setLocale("en");
		clearRegisteredCatalogues();
	});
	const cut = [
		peerRecord("fr-p1", { ts: TS + 1_000 }),
		peerRecord("fr-p2", { ts: TS + 2_000 }),
		toolRecord("fr-tool", { ts: TS + 3_000, durationS: 1, phase: "running" }),
	];
	const mounted = await mount(t, cut, { waiting: true, hasMore: true });
	await mounted.render(
		[...cut, answerRecord("fr-final", { ts: TS + 5_000, stopReason: "stop" })],
		{ hasMore: true, waiting: false },
	);
	assert.match(
		bar(mounted)?.textContent ?? "",
		/⟦fr⟧ pairs/,
		"the bar's label",
	);
	const titles = [...bar(mounted).querySelectorAll("[title]")].map((node) =>
		node.getAttribute("title"),
	);
	assert.ok(titles.includes("⟦fr⟧ au moins 2 messages"), titles.join("|"));
	assert.ok(!titles.some((title) => /At least/.test(title)), titles.join("|"));
	assert.equal(
		mounted.container.querySelector("[data-condense-announcement]")
			?.textContent,
		"⟦fr⟧ pairs ⟦fr⟧: ⟦fr⟧ au moins 2 ⟦fr⟧.",
	);
});

test("text-only turn summary retains exit body inert until grid-template-rows transitionend, then unmounts", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const mounted = await mount(t, [
		userRecord("user:anim-1"),
		toolRecord("tool:anim-1", {
			ts: TS + 1_000,
			endedAt: TS + 2_000,
			durationS: 1,
		}),
		answerRecord("answer:anim-1", { ts: TS + 3_000, settledAt: TS + 3_000 }),
	]);
	assert.equal(
		bar(mounted)?.querySelector("[data-disclosure-body]"),
		null,
		"closed turn bar mounts zero animated disclosure wrapper DOM at rest",
	);
	await click(barTrigger(mounted));
	assert.ok(rowBox(mounted, "tool:anim-1"), "opening reveals the hidden row");
	await click(barTrigger(mounted), false);
	const body = bar(mounted)?.querySelector("[data-disclosure-body]");
	assert.ok(body, "closing retains the animated body while height collapses");
	assert.ok(rowBox(mounted, "tool:anim-1"), "row survives during height exit");
	assert.equal(body.getAttribute("aria-hidden"), "true");
	assert.equal(body.hasAttribute("inert"), true);
	await finishExit(bar(mounted), "opacity");
	assert.ok(
		rowBox(mounted, "tool:anim-1"),
		"opacity transitionend must not cut off grid-template-rows exit",
	);
	await finishExit(bar(mounted), "grid-template-rows");
	assert.equal(
		rowBox(mounted, "tool:anim-1"),
		null,
		"row unmounts once grid-template-rows finishes",
	);
	assert.equal(
		bar(mounted)?.querySelector("[data-disclosure-body]"),
		null,
		"animated wrapper unmounts completely at closed steady state",
	);
});

test("turn summary closes immediately without exit retention under prefers-reduced-motion", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	reduceMotion = true;
	t.after(() => {
		reduceMotion = false;
	});
	const mounted = await mount(t, [
		userRecord("user:rm-1"),
		toolRecord("tool:rm-1", {
			ts: TS + 1_000,
			endedAt: TS + 2_000,
			durationS: 1,
		}),
		answerRecord("answer:rm-1", { ts: TS + 3_000, settledAt: TS + 3_000 }),
	]);
	await click(barTrigger(mounted));
	assert.ok(rowBox(mounted, "tool:rm-1"));
	await click(barTrigger(mounted), false);
	assert.equal(
		rowBox(mounted, "tool:rm-1"),
		null,
		"reduced motion unmounts the closed body immediately",
	);
	assert.equal(bar(mounted)?.querySelector("[data-disclosure-body]"), null);
});

test("media-bearing turn summary swaps atomically without exit retention or duplicate images", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const mounted = await mount(t, [
		userRecord("user:media-1"),
		toolRecord("tool:media-1", {
			ts: TS + 1_000,
			endedAt: TS + 2_000,
			durationS: 1,
			images: [shotImage("tool:media-1", 0)],
		}),
		answerRecord("answer:media-1", { ts: TS + 3_000, settledAt: TS + 3_000 }),
	]);
	assert.equal(
		bar(mounted)?.querySelector("[data-disclosure-body]"),
		null,
		"closed media bar has no animated body",
	);
	await click(barTrigger(mounted), false);
	assert.ok(rowBox(mounted, "tool:media-1"), "opening reveals the media row");
	await click(barTrigger(mounted), false);
	assert.equal(
		rowBox(mounted, "tool:media-1"),
		null,
		"closing a media-bearing bar unmounts immediately without exit retention",
	);
	assert.equal(
		bar(mounted)?.querySelector("[data-disclosure-body]"),
		null,
		"no exit-retained disclosure body beside the condensed media strip",
	);
});

/* -------- Condensing continuity & streaming performance regressions ------ */

const PERF_TS = 1_760_000_000_000;

const perfUserRec = (id, text = "hello", ts = PERF_TS) => ({
	kind: "user",
	id,
	ts,
	text,
	images: [],
});

const perfAssistantRec = (id, text = "answer", extra = {}) => ({
	kind: "assistant",
	id,
	ts: PERF_TS + 1000,
	text,
	streaming: false,
	stopReason: "stop",
	error: false,
	...extra,
});

const perfToolRec = (id, extra = {}) => ({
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
	startedAt: PERF_TS + 200,
	endedAt: PERF_TS + 400,
	ts: PERF_TS + 200,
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

const perfBuildState = (records, extra = {}) => ({
	...EMPTY_TRANSCRIPT,
	records,
	index: new Map(records.map((record, idx) => [record.id, idx])),
	...extra,
});

async function mountPerfTranscript(t, initialRecords, initialProps = {}) {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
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
		const transcript = perfBuildState(nextRecords, nextProps.transcriptExtra);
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

test("A3: ownerInFlight bridges the 1-frame admitted->turnAlive handoff gap without altering deriveWorkingLine", async (t) => {
	const echo = perfUserRec("req-1", "run checks", PERF_TS);
	const running = perfToolRec("c1", { phase: "running", ts: PERF_TS + 100 });
	const settled = perfToolRec("c1", { phase: "done", ts: PERF_TS + 100 });
	const streaming = perfAssistantRec("a1", "working...", {
		streaming: true,
		stopReason: null,
		ts: PERF_TS + 200,
	});
	const finished = perfAssistantRec("a1", "all done", {
		streaming: false,
		stopReason: "stop",
		ts: PERF_TS + 300,
	});

	assert.equal(ownerInFlight([echo], "req-1"), false);
	assert.equal(ownerInFlight([echo, running], "req-1"), true);
	assert.equal(ownerInFlight([echo, streaming], "req-1"), true);
	assert.equal(ownerInFlight([echo, settled], "req-1"), false);
	assert.equal(ownerInFlight([echo, settled, finished], "req-1"), false);
	// Existing deriveWorkingLine unit contract remains unchanged.
	assert.equal(
		deriveWorkingLine({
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
	// with a running tool keeps paneIsLive=true so the active run renders as an active bar
	// (`data-segment-active="true"`) and latches watchedRun.
	const mounted = await mountPerfTranscript(
		t,
		[
			echo,
			perfToolRec("done-1", { ts: PERF_TS + 10 }),
			perfToolRec("done-2", { ts: PERF_TS + 20 }),
			perfToolRec("done-3", { ts: PERF_TS + 30 }),
			running,
		],
		{ waiting: false, starting: true, startingAfterId: "req-1" },
	);
	const activeBar = mounted.container.querySelector("[data-turn-summary]");
	assert.ok(activeBar !== null, "active run condenses immediately into a bar");
	assert.equal(
		activeBar.getAttribute("data-segment-active"),
		"true",
		"active run stays marked active during 1-frame admitted->turnAlive handoff",
	);
	assert.equal(
		watchedRunOf("perf-session"),
		"req-1",
		"live handoff latches watchedRun because paneIsLive is true",
	);

	// R1-7 / U5: once the stream is terminally unavailable, `hasStartingInFlight`
	// must NOT keep `paneIsLive = true` stuck (tested on a fresh mount without a
	// prior live watchedRun latch).
	await mountPerfTranscript(
		t,
		[
			echo,
			perfToolRec("done-1", { ts: PERF_TS + 10 }),
			perfToolRec("done-2", { ts: PERF_TS + 20 }),
			perfToolRec("done-3", { ts: PERF_TS + 30 }),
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
		watchedRunOf("a3-unavailable"),
		null,
		"terminal unavailable stream must gate hasStartingInFlight so paneIsLive does not stick true",
	);
});

test("A4: synchronous watchedRun latching avoids 1-frame collapse flash when newest answerless run grows", async (t) => {
	const base = [
		perfUserRec("u1", "start", PERF_TS),
		perfToolRec("t1", { ts: PERF_TS + 100 }),
		perfToolRec("t2", { ts: PERF_TS + 200 }),
		perfToolRec("t3", { ts: PERF_TS + 300 }),
	];
	// Initial idle open: arrives collapsed and settled (baseline).
	const mounted = await mountPerfTranscript(t, base, {
		sessionId: "a4-session",
		waiting: false,
	});
	const barBefore = mounted.container.querySelector("[data-turn-summary]");
	assert.ok(barBefore !== null, "initial idle mount arrives collapsed");
	assert.equal(
		barBefore.getAttribute("data-segment-active"),
		null,
		"initial idle mount arrives settled",
	);
	// Now a new running tool row appends to the tail of the newest answerless run
	// while `waiting` is still false: synchronous latching marks the bar active
	// on the SAME commit without remounting it.
	await mounted.render(
		[
			...base,
			perfToolRec("t4", {
				ts: PERF_TS + 400,
				phase: "running",
				durationS: null,
				endedAt: null,
			}),
		],
		{
			sessionId: "a4-session",
			waiting: false,
		},
	);
	const barAfter = mounted.container.querySelector("[data-turn-summary]");
	assert.equal(
		barAfter === barBefore,
		true,
		"tail growth preserves exact TurnSummary DOM identity",
	);
	assert.equal(
		barAfter?.getAttribute("data-segment-active"),
		"true",
		"tail growth with a running tool latches watchedRun synchronously and marks bar active",
	);
	assert.equal(
		watchedRunOf("a4-session"),
		"u1",
		"watchedRun persists to the conversation store",
	);
});

test("progress identity regression: A5 retained tail stays open across toggles", async (t) => {
	for (const mode of ["by-turn", "by-response"]) {
		await t.test(mode, async (t) => {
			const { transcriptDisplayMode, showProgressUpdates } =
				useUiPreferencesStore.getState();
			useUiPreferencesStore.setState({
				transcriptDisplayMode: mode,
				showProgressUpdates: true,
			});
			t.after(() =>
				act(async () =>
					useUiPreferencesStore.setState({
						transcriptDisplayMode,
						showProgressUpdates,
					}),
				),
			);
			const records = [
				perfUserRec("u1", "first task", PERF_TS),
				perfAssistantRec("n1", "Checking first", {
					ts: PERF_TS + 10,
					stopReason: "toolUse",
					callsTools: true,
				}),
				perfToolRec("earlier", { ts: PERF_TS + 20 }),
				perfAssistantRec("a1", "primary answer", { ts: PERF_TS + 100 }),
				perfToolRec("t4", { ts: PERF_TS + 200 }),
				perfToolRec("t5", {
					toolName: "no_reply",
					args: {},
					ts: PERF_TS + 300,
				}),
			];
			const mounted = await mountPerfTranscript(t, records, {
				sessionId: `a5-progress-${mode}`,
			});
			const tail = () =>
				mounted.container.querySelector(
					'[data-turn-summary][data-record-id="tool:t4"]',
				);
			const openTail = () =>
				tail()?.querySelector('button[aria-expanded="true"]');
			assert.ok(tail(), "appendable tail bar renders");
			await act(async () => tail().querySelector("button").click());
			assert.ok(openTail(), "tail opened before the next prompt");
			await mounted.render(
				[...records, perfUserRec("u2", "second task", PERF_TS + 5000)],
				{ sessionId: `a5-progress-${mode}`, waiting: true },
			);
			assert.ok(openTail(), "tail settled without closing");
			for (const on of [false, true]) {
				await act(async () =>
					useUiPreferencesStore.getState().setShowProgressUpdates(on),
				);
				assert.ok(openTail(), `settled tail still open with progress ${on}`);
				assert.ok(tail().querySelector('[data-record-id="tool:t4"]'));
				assert.equal(
					mounted.container.querySelector(
						'[data-record-id="tool:earlier"][data-record-kind]',
					),
					null,
				);
			}
		});
	}
});

test("A5: opening a new run preserves prior tail TurnSummary DOM identity and expanded state", async (t) => {
	// A settled run closing quietly (`no_reply`) with a non-internal tail
	// segment (`t4`, `t5`): while it is the newest run, `appendable === true`
	// gives that tail bar `qg:tool:t4`; when `u2` opens a new run below,
	// `appendable` flips `true -> false` (`qg:tool:t4` -> `seg:tool:t5`).
	const tailRun = [
		perfUserRec("u1", "first task", PERF_TS),
		perfAssistantRec("a1", "primary answer", { ts: PERF_TS + 100 }),
		perfToolRec("t4", { ts: PERF_TS + 200 }),
		perfToolRec("t5", { toolName: "no_reply", args: {}, ts: PERF_TS + 300 }),
	];
	// Case 1: reader expands the non-internal tail bar, then sends a new message.
	const mountedOpen = await mountPerfTranscript(t, tailRun, {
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
		[...tailRun, perfUserRec("u2", "second task", PERF_TS + 5000)],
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
	const mountedClosed = await mountPerfTranscript(t, tailRun, {
		sessionId: "a5-closed",
		waiting: false,
	});
	const barBeforeClosed = mountedClosed.container.querySelector(
		"[data-turn-summary]",
	);
	assert.ok(barBeforeClosed !== null);
	await mountedClosed.render(
		[...tailRun, perfUserRec("u2", "second task", PERF_TS + 5000)],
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

test("B1/B2/B4/B5/B6: streaming deltas do zero render-time DOM scans/reflows, zero collapsePlan re-runs, and memoized trace components", async (t) => {
	// Keep all 15 settled turns (47 slots) mounted so the assertion measures
	// memoization across every mounted turn bar rather than default-on virtualization.
	const prevDomWindow = window.localStorage.getItem(
		"canonicalTranscriptDomWindow",
	);
	window.localStorage.setItem("canonicalTranscriptDomWindow", "off");
	t.after(() => {
		if (prevDomWindow === null)
			window.localStorage.removeItem("canonicalTranscriptDomWindow");
		else
			window.localStorage.setItem(
				"canonicalTranscriptDomWindow",
				prevDomWindow,
			);
	});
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
		const baseTs = PERF_TS + turn * 10_000;
		records.push(perfUserRec(`u-${turn}`, `Question ${turn}`, baseTs));
		for (let j = 0; j < 4; j++) {
			records.push(
				perfToolRec(`t-${turn}-${j}`, { ts: baseTs + 100 + j * 50 }),
			);
		}
		records.push(
			perfAssistantRec(`a-${turn}`, `Settled answer ${turn}`, {
				ts: baseTs + 5000,
			}),
		);
	}
	const streamBase = PERF_TS + 200_000;
	records.push(perfUserRec("u-live", "Stream me a response", streamBase));
	records.push(
		perfAssistantRec("a-live", "Initial ", {
			streaming: true,
			stopReason: null,
			ts: streamBase + 100,
		}),
	);

	const mounted = await mountPerfTranscript(t, records, {
		sessionId: "b-perf-session",
		waiting: true,
	});
	// Drain queued rAFs so the initial render window widens to mount all 15
	// settled turns before measuring per-token streaming work.
	stubUnderfilledViewport(mounted);
	await flushFrames();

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

	const planBefore = dbgCollapsePlanCalls.count;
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

	const planDelta = dbgCollapsePlanCalls.count - planBefore;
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

test("R1-5 / U2: selection holds expanded bar open via focusHold and arriving clears on unchanged rows", async (t) => {
	// Part 1: live tools condense immediately into a unified TurnSummary with
	// zero TraceFolds; expanding it and selecting text inside keeps it open,
	// and clearing selection without changing rows releases focusHold cleanly.
	const initial = [
		perfUserRec("u1", "inspect", PERF_TS),
		perfToolRec("t1", { ts: PERF_TS + 100 }),
		perfToolRec("t2", { ts: PERF_TS + 200 }),
	];
	const mounted = await mountPerfTranscript(t, initial, {
		sessionId: "r15-deferred-session",
		waiting: true,
	});
	assert.equal(
		mounted.container.querySelector("[data-fold-ids]"),
		null,
		"TraceFold is retired in unified condensing",
	);
	const barEl = mounted.container.querySelector("[data-turn-summary]");
	assert.ok(barEl !== null, "live 2-tool run mounts unified TurnSummary");
	const trigger = barEl.querySelector("button[aria-expanded]");
	await act(async () => {
		trigger.click();
	});
	const firstRow = barEl.querySelector(
		'[data-record-kind="tool"][data-record-id="tool:t1"]',
	);
	assert.ok(firstRow !== null, "expanding bar mounts child tool row");

	const origGetSelection = window.getSelection.bind(window);
	let selectedText = "file-t1.ts";
	window.getSelection = () => ({
		rangeCount: selectedText ? 1 : 0,
		anchorNode: selectedText ? firstRow : null,
		focusNode: selectedText ? firstRow : null,
		toString: () => selectedText,
		getRangeAt: () => ({
			intersectsNode: (node) =>
				Boolean(selectedText && (node === firstRow || node.contains(firstRow))),
		}),
	});
	t.after(() => {
		window.getSelection = origGetSelection;
	});
	await act(async () => {
		window.document.dispatchEvent(new window.Event("selectionchange"));
	});
	const threeTools = [...initial, perfToolRec("t3", { ts: PERF_TS + 300 })];
	await mounted.render(threeTools, {
		sessionId: "r15-deferred-session",
		waiting: true,
	});
	assert.equal(
		mounted.container.querySelector("[data-turn-summary]") === barEl,
		true,
		"appending a 3rd tool preserves exact TurnSummary DOM node",
	);
	assert.equal(
		trigger.getAttribute("aria-expanded"),
		"true",
		"expanded bar stays open with active selection",
	);
	selectedText = "";
	await act(async () => {
		window.document.dispatchEvent(new window.Event("selectionchange"));
	});
	window.getSelection = origGetSelection;

	// Part 2: `arriving` becomes empty on the next render with unchanged `rows`.
	// Mount a live transcript, append a 3-tool unified bar, then expand it with
	// UNCHANGED `rows`: its newly mounted child rows must NOT receive stale
	// `.lo-transcript-arrival`.
	const arrivalBase = [perfUserRec("u-arr", "go", PERF_TS)];
	const arrivalMounted = await mountPerfTranscript(t, arrivalBase, {
		sessionId: "r15-arriving-session",
		waiting: true,
	});
	const withTools = [
		...arrivalBase,
		perfToolRec("af1", { ts: PERF_TS + 100 }),
		perfToolRec("af2", { ts: PERF_TS + 200 }),
		perfToolRec("af3", { ts: PERF_TS + 300 }),
	];
	await arrivalMounted.render(withTools, {
		sessionId: "r15-arriving-session",
		waiting: true,
	});
	const barTriggerEl = arrivalMounted.container.querySelector(
		"[data-turn-summary] button[aria-expanded]",
	);
	assert.ok(
		barTriggerEl !== null,
		"live 3-tool run arrives as collapsed TurnSummary",
	);
	// Click trigger to expand while `rows` is unchanged: `arriving` must now be
	// empty (ledger.ids already recorded the rows in the prior layout effect).
	await act(async () => {
		barTriggerEl.click();
	});
	const childToolRow = arrivalMounted.container.querySelector(
		'[data-record-kind="tool"][data-record-id="tool:af1"]',
	);
	assert.ok(childToolRow !== null, "expanding TurnSummary mounts child rows");
	assert.equal(
		childToolRow.classList.contains("lo-transcript-arrival"),
		false,
		"re-render with unchanged rows must not serve stale arriving IDs",
	);
});

test("R1-3 / U3: structural swap with !domWindow.enabled reads live grown slot height via slotElementsRef (0 DOM scans)", async (t) => {
	// Initial mount: lone opening peer receipt stays inline (lone opening receipt
	// safety rule), then receives a tool call to trigger a genuine `inline` ->
	// `turn` structural representation swap.
	const initial = [peerRecord("p-g1", { ts: PERF_TS + 100 })];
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

	const mounted = await mountPerfTranscript(t, initial, {
		sessionId: "r13-grown-slot",
		waiting: true,
	});
	// Simulate the inline slot growing from 24px (cached at initial mount in
	// `slotExtents`) to 180px before collapsing into a unified TurnSummary.
	slotHeight = 180;
	rectReadsByKey.clear();
	let entryKeyQueries = 0;
	const origQsa = mounted.container.querySelectorAll.bind(mounted.container);
	mounted.container.querySelectorAll = (selector) => {
		if (String(selector).includes("data-lo-entry-key")) entryKeyQueries += 1;
		return origQsa(selector);
	};

	// Trigger structural representation swap (`inline` -> `turn`) by appending a
	// second receipt so the lone opening receipt joins a condensed receipt group.
	await mounted.render(
		[...initial, peerRecord("p-g2", { ts: PERF_TS + 300 })],
		{
			sessionId: "r13-grown-slot",
			waiting: true,
		},
	);

	assert.equal(
		entryKeyQueries,
		0,
		"structural swap must read outgoing slot via slotElementsRef with 0 querySelectorAll scans",
	);
	assert.ok(
		(rectReadsByKey.get("p-g1") ?? 0) > 0,
		"structural swap with !domWindow.enabled must read live outgoing slot height via getBoundingClientRect",
	);
	const barSlotShell = mounted.container.querySelector(
		'[data-lo-entry-key="p-g1"] [data-lo-transition-phase]',
	);
	assert.ok(
		barSlotShell !== null,
		"TurnSummary slot mounted with transition shell",
	);
});

test("wake invocation lifecycle: settled wake keeps DOM node and open state while new live wake gets its own bar, fresh clock, and clean intents, then collapses back on quiet close", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const NOW = Date.now();
	const FOUR_HOURS_AGO = NOW - 4 * 3600 * 1000;
	const frontendBase = { session_id: "sess-wake-lifecycle" };

	// Step 1: settled prior wake 4 hours ago behind a yesterday answer.
	const settledWake1 = [
		userRecord("u-wl", { ts: FOUR_HOURS_AGO - 60_000 }),
		answerRecord("a-wl", { ts: FOUR_HOURS_AGO - 50_000, stopReason: "stop" }),
		wakeRecord("w1-wl", { ts: FOUR_HOURS_AGO, text: "Scheduled wake 1" }),
		toolRecord("t1-wl", {
			ts: FOUR_HOURS_AGO + 4_000,
			durationS: 4,
			intent: "Old check",
		}),
		quietRecord("q1-wl", { ts: FOUR_HOURS_AGO + 5_000 }),
	];
	const mounted = await mount(t, settledWake1, {
		frontend: { ...frontendBase, activity_started_at: null },
		waiting: false,
	});
	const beforeBar = bar(mounted);
	assert.ok(beforeBar, "settled wake 1 renders as a bar");
	assert.equal(beforeBar.getAttribute("data-segment-ids"), "w1-wl t1-wl q1-wl");

	// Expand the settled wake bar to verify open state + DOM identity survive.
	await click(barTrigger(mounted));
	await flushFrames();
	assert.equal(
		barTrigger(mounted)?.getAttribute("aria-expanded"),
		"true",
		"settled wake bar expanded",
	);
	assert.ok(rowBox(mounted, "w1-wl"), "wake 1 row mounted inside open bar");

	// Step 2: new wake fires 4 hours later and composes 2 tool calls live (~18s ago,
	// past ACTIVE_ELAPSED_REVEAL_S=10s so the rendered active clock is visible).
	const liveWake2 = [
		...settledWake1,
		wakeRecord("w2-wl", { ts: NOW - 20_000, text: "Scheduled wake 2" }),
		toolRecord("t2a-wl", {
			ts: NOW - 18_000,
			phase: "composing",
			startedAt: null,
			endedAt: null,
			durationS: null,
			intent: null,
		}),
		toolRecord("t2b-wl", {
			ts: NOW - 17_000,
			phase: "composing",
			startedAt: null,
			endedAt: null,
			durationS: null,
			intent: null,
		}),
	];
	await mounted.render(liveWake2, {
		frontend: { ...frontendBase, activity_started_at: (NOW - 20_000) / 1000 },
		waiting: true,
	});
	await flushFrames();

	const barsDuringLive = Array.from(
		mounted.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(
		barsDuringLive.length,
		2,
		"settled wake 1 and active wake 2 render as two separate bars",
	);
	const [prefixBar, activeBar] = barsDuringLive;
	assert.ok(
		prefixBar === beforeBar,
		"prefix wake bar keeps exact DOM element (zero remount)",
	);
	assert.equal(
		prefixBar
			.querySelector("button[aria-expanded]")
			?.getAttribute("aria-expanded"),
		"true",
		"prefix wake bar stays open while wake 2 runs",
	);
	assert.equal(prefixBar.getAttribute("data-segment-active"), null);
	assert.equal(prefixBar.getAttribute("data-segment-ids"), "w1-wl t1-wl q1-wl");

	assert.equal(activeBar.getAttribute("data-segment-active"), "true");
	assert.equal(
		activeBar.getAttribute("data-segment-ids"),
		"w2-wl t2a-wl t2b-wl",
	);
	const activeHeaderText =
		activeBar.querySelector("button[aria-expanded]")?.textContent ?? "";
	assert.match(
		activeHeaderText,
		/Composing 2 calls/,
		"active bar reports wake 2's live composing calls",
	);
	assert.equal(
		activeHeaderText.includes("Old check"),
		false,
		"active bar never leaks wake 1's old intent",
	);
	assert.equal(
		/\b4h\b/.test(activeHeaderText),
		false,
		`active bar clock must not show 4h from wake 1 (got: ${activeHeaderText})`,
	);
	assert.match(
		activeHeaderText,
		/\b(?:1[6-9]|2[0-5])s\b/,
		`active bar clock tracks wake 2's ~18s age (got: ${activeHeaderText})`,
	);

	// Step 3: wake 2 finishes and closes quietly -> merges cleanly back into
	// the original bar element (`qg:w1-wl`) while preserving expansion state.
	const bothSettled = [
		...settledWake1,
		wakeRecord("w2-wl", { ts: NOW - 20_000, text: "Scheduled wake 2" }),
		toolRecord("t2a-wl", { ts: NOW - 5_000, durationS: 2, phase: "done" }),
		toolRecord("t2b-wl", { ts: NOW - 3_000, durationS: 1, phase: "done" }),
		quietRecord("q2-wl", { ts: NOW - 2_000 }),
	];
	await mounted.render(bothSettled, {
		frontend: { ...frontendBase, activity_started_at: null },
		waiting: false,
	});
	await flushFrames();

	const barsAfterSettle = Array.from(
		mounted.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(
		barsAfterSettle.length,
		1,
		"two settled quiet wakes merge back into one Wakes quiet group bar",
	);
	assert.ok(
		barsAfterSettle[0] === beforeBar,
		"merged quiet group reuses the original DOM element (key qg:w1-wl)",
	);
	assert.equal(
		barsAfterSettle[0]
			.querySelector("button[aria-expanded]")
			?.getAttribute("aria-expanded"),
		"true",
		"expansion survives merge back into quiet group",
	);
	assert.equal(
		barsAfterSettle[0].getAttribute("data-segment-ids"),
		"w1-wl t1-wl q1-wl w2-wl t2a-wl t2b-wl q2-wl",
	);
});

test("D1: answering wake after settled quiet wake suppresses contradictory combined foot caption", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const NOW = Date.now();
	const FOUR_HOURS_AGO = NOW - 4 * 3600 * 1000;
	const records = [
		userRecord("u-d1-dom", { ts: FOUR_HOURS_AGO - 60_000 }),
		wakeRecord("w1-d1-dom", { ts: FOUR_HOURS_AGO, text: "Earlier quiet wake" }),
		toolRecord("t1-d1-dom", {
			ts: FOUR_HOURS_AGO + 20_000,
			durationS: 20,
			intent: "Old check",
		}),
		quietRecord("q1-d1-dom", { ts: FOUR_HOURS_AGO + 21_000 }),
		wakeRecord("w2-d1-dom", { ts: NOW - 15_000, text: "Answering wake" }),
		toolRecord("t2-d1-dom", {
			ts: NOW - 5_000,
			durationS: 10,
			intent: "New check",
		}),
		answerRecord("a2-d1-dom", {
			ts: NOW - 4_000,
			stopReason: "stop",
			text: "All clear now.",
		}),
	];
	const mounted = await mount(t, records, {
		frontend: { session_id: "sess-d1-foot" },
		waiting: false,
	});
	await flushFrames();
	const bars = Array.from(
		mounted.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(bars.length, 2, "settled quiet wake bar + answering wake bar");
	assert.equal(
		bars[0].getAttribute("data-segment-ids"),
		"w1-d1-dom t1-d1-dom q1-d1-dom",
	);
	assert.equal(bars[1].getAttribute("data-segment-ids"), "w2-d1-dom t2-d1-dom");
	const fullText = mounted.container.textContent ?? "";
	assert.equal(
		/30s/.test(fullText),
		false,
		`contradictory combined 30s foot caption must be withheld (got: ${fullText})`,
	);
	assert.equal(
		/2 actions/.test(fullText),
		false,
		`contradictory combined 2 actions foot caption must be withheld (got: ${fullText})`,
	);
});

const standaloneClocks = (container) =>
	Array.from(container.querySelectorAll('[role="log"] time'))
		.filter((time) => !time.closest("[data-record-kind]"))
		.map((time) => time.getAttribute("aria-label") ?? time.textContent);

const foldGapPadding = (bar) =>
	bar.closest("[data-lo-entry-key]")?.style.paddingTop;

test("sequential wakes keep clocks on their rows through grouping, paging, and revisiting the conversation", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const HALF_HOUR = 30 * 60_000;
	const BASE = Date.now() - 5 * 3600_000;
	const records = [
		wakeRecord("sw-open", {
			ts: BASE,
			text: "(alarm) Scheduled wake w1 (200, every 30m)\n\nMonitor deploy.",
		}),
		{
			kind: "custom",
			id: "sw-mcp",
			ts: BASE + 1_000,
			customType: "session_mcp_unavailable",
			level: "warning",
			text: "MCP server unavailable for this session.",
		},
	];
	for (let k = 1; k <= 6; k += 1) {
		const at = BASE + k * HALF_HOUR;
		records.push(
			wakeRecord(`sw-w${k}`, {
				ts: at,
				text: `(alarm) Scheduled wake w1 (${200 + k}, every 30m)\n\nCheck queue #${k}.`,
				invocationStart: true,
			}),
			toolRecord(`sw-t${k}`, {
				ts: at + 4_000,
				durationS: 4,
				intent: `Polling queue #${k}`,
			}),
			quietRecord(`sw-q${k}`, { ts: at + 5_000 }),
		);
	}
	const ansAt = BASE + 7 * HALF_HOUR;
	records.push(
		wakeRecord("sw-w7", {
			ts: ansAt,
			text: "(alarm) Scheduled wake w1 (207, every 30m)\n\nFinal report.",
			invocationStart: true,
		}),
		toolRecord("sw-t7", {
			ts: ansAt + 5_000,
			durationS: 5,
			intent: "Summarizing queue report",
		}),
		answerRecord("sw-a1", {
			ts: ansAt + 6_000,
			stopReason: "stop",
			text: "All 6 polling checks succeeded.",
		}),
	);

	const mounted = await mount(t, records, {
		frontend: { session_id: "sess-sw-repro" },
		waiting: false,
	});
	await flushFrames();

	const bars = Array.from(
		mounted.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(
		bars.length,
		2,
		"6 quiet wakes fold into 1 bar + 1 answering bar",
	);
	assert.match(
		bars[0].querySelector("button[aria-expanded]")?.textContent?.trim() ?? "",
		/^6 wakes · worked 24s(?:\s+completed)?$/,
	);
	assert.match(
		bars[1].querySelector("button[aria-expanded]")?.textContent?.trim() ?? "",
		/^Wake · worked 5s(?:\s+completed)?$/,
	);

	assert.deepEqual(
		standaloneClocks(mounted.container),
		[],
		"no clock-only rows",
	);
	assert.deepEqual(
		[
			foldGapPadding(bars[0]),
			foldGapPadding(bars[1]),
			foldGapPadding(
				mounted.container.querySelector('[data-record-id="sw-a1"]'),
			),
		],
		["12px", "8px", "12px"],
		"only the consecutive fold pair tightens; notice and answer keep their gaps",
	);
	const answerTime = mounted.container.querySelector(
		'[data-record-id="sw-a1"] time',
	);
	assert.equal(
		answerTime?.getAttribute("datetime"),
		new Date(ansAt + 6_000).toISOString(),
	);

	// Expand the 6-wake group and verify WakeRow polish: no "Called", local <time>, <bdi dir="ltr">, and mt-2 rhythm.
	const toggle = bars[0].querySelector("button[aria-expanded]");
	assert.ok(toggle);
	await act(async () => {
		toggle.click();
	});
	await flushFrames();

	const firstWakeEl = bars[0].querySelector('[data-record-id="sw-w1"]');
	const secondWakeEl = bars[0].querySelector('[data-record-id="sw-w2"]');
	assert.ok(firstWakeEl && secondWakeEl, "expanded group mounts WakeRows");
	const verbEl = firstWakeEl.querySelector(
		'[data-calm-receipt] button[aria-expanded="false"]',
	);
	const shortTime = new Intl.DateTimeFormat("en", {
		hour: "numeric",
		minute: "2-digit",
	}).format(BASE + HALF_HOUR);
	assert.equal(verbEl?.textContent?.trim(), `Wake at ${shortTime}`);
	assert.equal(
		verbEl?.getAttribute("title"),
		`Wake at ${shortTime}`,
		"receipt verb tooltip omits redundant '(wake)' suffix",
	);
	assert.equal(
		(firstWakeEl.textContent ?? "").includes("Called"),
		false,
		"WakeRow never displays 'Called'",
	);
	assert.ok(!firstWakeEl.querySelector("time"));
	await act(async () => verbEl.click());
	await flushFrames();
	const bdi = firstWakeEl.querySelector('bdi[dir="ltr"]');
	assert.ok(
		bdi?.textContent?.includes("w1 (201, every 30m)"),
		"wake headline isolated inside <bdi dir='ltr'>",
	);
	const rowTime = firstWakeEl.querySelector("time");
	assert.ok(
		rowTime?.getAttribute("dateTime"),
		"expanded WakeRow renders right-aligned <time>",
	);
	assert.match(rowTime?.getAttribute("aria-label") ?? "", /^Wake at /);
	assert.equal(
		firstWakeEl.className.split(/\s+/).includes("mt-2"),
		false,
		"first wake row in group keeps trace-tier spacing",
	);
	assert.equal(
		secondWakeEl.className.split(/\s+/).includes("mt-2"),
		true,
		"subsequent wake rows inside expanded group take 8px (mt-2) breathing rhythm",
	);

	// Reopen on the short tail before its predecessor has loaded, then load
	// older history. Neither projection should manufacture a timestamp row.
	await mounted.render([userRecord("sw-other")], {
		frontend: { session_id: "sess-sw-other" },
	});
	await mounted.render(records.slice(-3), {
		frontend: { session_id: "sess-sw-repro" },
		hasMore: true,
	});
	await flushFrames();
	assert.equal(
		mounted.container.querySelectorAll("[data-turn-summary]").length,
		1,
	);
	assert.deepEqual(standaloneClocks(mounted.container), []);
	await mounted.render(records);
	await flushFrames();
	const revisited = mounted.container.querySelectorAll("[data-turn-summary]");
	assert.equal(revisited.length, 2);
	assert.equal(foldGapPadding(revisited[1]), "8px");
	assert.deepEqual(standaloneClocks(mounted.container), []);
	assert.equal(
		mounted.container.querySelectorAll('[data-record-id="sw-a1"]').length,
		1,
	);
});

test("close live wake lumps without accordion bounce; 3h-later live wake separates with whitespace and a fresh clock", async (t) => {
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const NOW = Date.now();

	// Part A: Close live wake (30s gap <= 5m) lumps into ONE bar with honest additive clock (8s prior + 3s live = 11s, NOT 33s).
	const closeW1 = NOW - 38_000;
	const closeW2 = NOW - 3_000;
	const priorClose = [
		userRecord("u-cl", { ts: closeW1 - 60_000 }),
		answerRecord("a-cl", { ts: closeW1 - 50_000, stopReason: "stop" }),
		wakeRecord("w1-cl", { ts: closeW1, text: "Wake 1", invocationStart: true }),
		toolRecord("t1-cl", {
			ts: closeW1 + 8_000,
			durationS: 8,
			intent: "Prior check",
		}),
		quietRecord("q1-cl", { ts: closeW1 + 9_000 }),
	];
	const mountedClose = await mount(t, priorClose, {
		frontend: { session_id: "sess-close-lump" },
		waiting: false,
	});
	await flushFrames();
	const initialBar = mountedClose.container.querySelector(
		"[data-turn-summary]",
	);
	assert.ok(initialBar);

	await mountedClose.render(
		[
			...priorClose,
			wakeRecord("w2-cl", {
				ts: closeW2,
				text: "Wake 2",
				invocationStart: true,
			}),
			toolRecord("t2-cl", {
				ts: closeW2,
				phase: "running",
				startedAt: closeW2,
				endedAt: null,
				durationS: null,
				intent: "Checking live deploy",
			}),
		],
		{
			frontend: {
				session_id: "sess-close-lump",
				activity_started_at: closeW2 / 1000,
			},
			waiting: true,
		},
	);
	await flushFrames();

	const closeBars = Array.from(
		mountedClose.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(closeBars.length, 1, "30s-apart live wake lumps into ONE bar");
	assert.ok(
		closeBars[0] === initialBar,
		"lumped live wake reuses the same DOM node with zero accordion bounce",
	);
	assert.deepEqual(standaloneClocks(mountedClose.container), []);
	const closeBarText = closeBars[0].textContent ?? "";
	assert.ok(
		closeBarText.includes("Checking live deploy"),
		"live bar shows Wake 2's intent",
	);
	// 8s base + ~3s live = 11s (>= 10s reveal threshold, strictly < 20s so 26s idle gap is never counted!)
	assert.match(
		closeBarText,
		/\b1[0-5]s\b/,
		`honest additive elapsed clock counts ~11s worked, never ~38s wall span (got: ${closeBarText})`,
	);

	// Part B: 3h-separated live wake splits into 2 bars with whitespace and a fresh clock (< 10s hidden, never 3h).
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const THREE_HOURS_AGO = NOW - 3 * 3600_000;
	const farRecords = [
		userRecord("u-3h", { ts: THREE_HOURS_AGO - 60_000 }),
		answerRecord("a-3h", { ts: THREE_HOURS_AGO - 50_000, stopReason: "stop" }),
		wakeRecord("w1-3h", {
			ts: THREE_HOURS_AGO,
			text: "Wake 3h ago",
			invocationStart: true,
		}),
		toolRecord("t1-3h", {
			ts: THREE_HOURS_AGO + 5_000,
			durationS: 5,
			intent: "Earlier check",
		}),
		quietRecord("q1-3h", { ts: THREE_HOURS_AGO + 6_000 }),
		wakeRecord("w2-3h", {
			ts: NOW - 2_000,
			text: "Wake now",
			invocationStart: true,
		}),
		toolRecord("t2-3h", {
			ts: NOW - 1_500,
			phase: "running",
			startedAt: NOW - 1_500,
			endedAt: null,
			durationS: null,
			intent: "Fresh check now",
		}),
	];
	const mountedFar = await mount(t, farRecords, {
		frontend: {
			session_id: "sess-3h-gap",
			activity_started_at: (NOW - 2_000) / 1000,
		},
		waiting: true,
	});
	await flushFrames();

	const farBars = Array.from(
		mountedFar.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(farBars.length, 2, "3h-separated live wake splits into 2 bars");
	assert.match(
		farBars[0].querySelector("button[aria-expanded]")?.textContent?.trim() ??
			"",
		/^Wake · worked 5s(?:\s+completed)?$/,
	);
	assert.equal(farBars[1].getAttribute("data-segment-active"), "true");
	assert.equal(
		/\b[1-9]h\b/.test(farBars[1].textContent ?? ""),
		false,
		`fresh live Wake 2 clock must never claim 3h (got: ${farBars[1].textContent})`,
	);
	assert.deepEqual(standaloneClocks(mountedFar.container), []);
	assert.equal(
		foldGapPadding(farBars[1]),
		"8px",
		"consecutive-fold spacing belongs to the slot, even after a long idle gap",
	);

	// D4: Expanded WakeRow uses logical text-end on local clock and <bdi dir="auto"> on prompt.
	await click(farBars[0].querySelector("button[aria-expanded]"));
	await click(
		mountedFar.container.querySelector(
			'[data-record-id="w1-3h"] [data-calm-receipt] button[aria-expanded="false"]',
		),
	);
	const expandedWakeTime = mountedFar.container.querySelector(
		'[data-record-id="w1-3h"] time',
	);
	assert.ok(
		expandedWakeTime?.className.includes("text-end") &&
			!expandedWakeTime?.className.includes("text-right"),
		`WakeRow trailing timestamp uses logical text-end (got: ${expandedWakeTime?.className})`,
	);
});

test("compact consecutive folds also cover head-cut, peer, and job bars", async (t) => {
	// R1: close live wake thinking before its first tool displays "Thinking",
	// never Wake 1's stale intent, while keeping Wake 1's intent in the tooltip.
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const NOW = Date.now();
	const W1 = NOW - 38_000;
	const W2 = NOW - 3_000;
	const thinkingRecs = [
		userRecord("r1-u1", { ts: W1 - 60_000 }),
		answerRecord("r1-a1", { ts: W1 - 50_000, stopReason: "stop" }),
		wakeRecord("r1-w1", {
			ts: W1,
			text: "(alarm) Scheduled wake w1 (1, every 30m)\n\nCheck prior inbox.",
			invocationStart: true,
		}),
		toolRecord("r1-t1", {
			ts: W1 + 8_000,
			durationS: 8,
			intent: "Checking prior inbox",
		}),
		quietRecord("r1-q1", { ts: W1 + 9_000 }),
		wakeRecord("r1-w2", {
			ts: W2,
			text: "(alarm) Scheduled wake w1 (2, every 30m)\n\nCheck fresh queue.",
			invocationStart: true,
		}),
	];
	const mountedR1 = await mount(t, thinkingRecs, {
		frontend: {
			session_id: "sess-r1-thinking",
			activity_started_at: W2 / 1000,
		},
		waiting: true,
	});
	await flushFrames();
	const r1Btn = mountedR1.container.querySelector(
		"[data-turn-summary] button[aria-expanded]",
	);
	const r1Text = r1Btn?.textContent?.trim() ?? "";
	assert.ok(
		r1Text.startsWith("Thinking"),
		`close live wake thinking renders Thinking (got: ${r1Text})`,
	);
	assert.equal(
		r1Text.includes("Checking prior inbox"),
		false,
		`must never flash Wake 1's stale intent (got: ${r1Text})`,
	);
	assert.ok(
		r1Btn?.getAttribute("title")?.includes("Checking prior inbox"),
		`tooltip preserves Wake 1's intent (got: ${r1Btn?.getAttribute("title")})`,
	);

	// R2: head-cut 6-wake periodic group (`hasMore: true`, no opening user row)
	// followed 30m later by an answering wake keeps `6+ wakes` and a compact gap.
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const HALF_HOUR = 30 * 60_000;
	const HC_BASE = NOW - 5 * 3600_000;
	const hcRecs = [];
	for (let k = 1; k <= 6; k += 1) {
		const at = HC_BASE + k * HALF_HOUR;
		hcRecs.push(
			wakeRecord(`r2-w${k}`, {
				ts: at,
				text: `(alarm) Scheduled wake w1 (${200 + k}, every 30m)\n\nPoll ${k}.`,
				invocationStart: true,
			}),
			toolRecord(`r2-t${k}`, { ts: at + 4_000, durationS: 4 }),
			quietRecord(`r2-q${k}`, { ts: at + 5_000 }),
		);
	}
	const hcAnsAt = HC_BASE + 7 * HALF_HOUR;
	hcRecs.push(
		wakeRecord("r2-w7", {
			ts: hcAnsAt,
			text: "(alarm) Scheduled wake w1 (207, every 30m)\n\nSend report.",
			invocationStart: true,
		}),
		toolRecord("r2-t7", { ts: hcAnsAt + 5_000, durationS: 5 }),
		answerRecord("r2-a1", {
			ts: hcAnsAt + 6_000,
			text: "Report ready.",
			stopReason: "stop",
		}),
	);
	const mountedR2 = await mount(t, hcRecs, {
		hasMore: true,
		frontend: { session_id: "sess-r2-headcut" },
		waiting: false,
	});
	await flushFrames();
	const r2Bars = Array.from(
		mountedR2.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(r2Bars.length, 2);
	assert.match(
		r2Bars[0].querySelector("button[aria-expanded]")?.textContent?.trim() ?? "",
		/^6\+ wakes(?:\s+completed)?$/,
	);
	assert.equal(
		foldGapPadding(r2Bars[1]),
		"8px",
		"head-cut history doesn't change consecutive-fold spacing",
	);
	assert.deepEqual(standaloneClocks(mountedR2.container), []);

	// Consecutive groups get the same compact treatment regardless of their trigger.
	const THREE_H = NOW - 3 * 3600_000;
	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const peerRecs = [
		userRecord("r3-pu", { ts: THREE_H - 60_000 }),
		answerRecord("r3-pa", { ts: THREE_H - 50_000, stopReason: "stop" }),
		peerRecord("r3-p1", { ts: THREE_H, invocationStart: true }),
		toolRecord("r3-pt1", { ts: THREE_H + 4_000, durationS: 4 }),
		quietRecord("r3-pq1", { ts: THREE_H + 5_000 }),
		peerRecord("r3-p2", { ts: NOW - 2_000, invocationStart: true }),
		toolRecord("r3-pt2", {
			ts: NOW - 1_500,
			phase: "running",
			startedAt: NOW - 1_500,
			endedAt: null,
			durationS: null,
		}),
	];
	const mountedPeer = await mount(t, peerRecs, {
		frontend: {
			session_id: "sess-r3-peer",
			activity_started_at: (NOW - 2_000) / 1000,
		},
		waiting: true,
	});
	await flushFrames();
	const peerBars = Array.from(
		mountedPeer.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(peerBars.length, 2);
	assert.ok(Number.parseFloat(foldGapPadding(peerBars[1])) <= 8);

	__resetTurnCollapseOpen();
	__resetWatchedRuns();
	const jobRecs = [
		userRecord("r3-ju", { ts: THREE_H - 60_000 }),
		answerRecord("r3-ja", { ts: THREE_H - 50_000, stopReason: "stop" }),
		{
			kind: "custom",
			id: "r3-j1",
			ts: THREE_H,
			customType: "job_result",
			level: "info",
			text: "Job 1 finished",
			invocationStart: true,
		},
		toolRecord("r3-jt1", { ts: THREE_H + 4_000, durationS: 4 }),
		quietRecord("r3-jq1", { ts: THREE_H + 5_000 }),
		{
			kind: "custom",
			id: "r3-j2",
			ts: NOW - 2_000,
			customType: "job_result",
			level: "info",
			text: "Job 2 finished",
			invocationStart: true,
		},
		toolRecord("r3-jt2", {
			ts: NOW - 1_500,
			phase: "running",
			startedAt: NOW - 1_500,
			endedAt: null,
			durationS: null,
		}),
	];
	const mountedJob = await mount(t, jobRecs, {
		frontend: {
			session_id: "sess-r3-job",
			activity_started_at: (NOW - 2_000) / 1000,
		},
		waiting: true,
	});
	await flushFrames();
	const jobBars = Array.from(
		mountedJob.container.querySelectorAll("[data-turn-summary]"),
	);
	assert.equal(jobBars.length, 2);
	assert.ok(Number.parseFloat(foldGapPadding(jobBars[1])) <= 8);
});
