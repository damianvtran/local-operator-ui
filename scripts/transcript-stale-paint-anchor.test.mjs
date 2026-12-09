import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";

/*
 * THE TRANSCRIPT COLUMN DOES NOT TOP-ANCHOR A PARTIAL HISTORY TAIL.
 *
 * THE DEFECT (P2 of the session-switch plan; probe `short-cache-probe.md`,
 * reproduced on a built renderer). A cached return paints the newest suffix the
 * paint cache could keep - at most 200 rows and 1 MiB - and a heavy session's
 * suffix is often shorter than the pane. The column carried `mb-auto` in every
 * state, so the suffix was top-aligned and then bottom-packed when the taller
 * page landed: first visible row +200.6 px, last row +212.6 px, ONE frame,
 * 26/26 and 16/16 runs at 500/700 KB tool results (0 px at 120-350 KB, normal
 * 70-turn, 86 MB-class and 1-2-turn short sessions - the last group must KEEP
 * its top alignment, which is what makes this a conditional rather than a
 * removal).
 *
 * WHAT IS REAL: the shipped `CanonicalTranscript`, mounted through React in
 * jsdom with the shims `transcript-foot-slot.test.mjs` uses and for the same
 * reasons, reading the production props the chat pane passes it.
 * WHAT IS AUTHORED: nothing but the props. jsdom has no layout engine, so the
 * assertion is the CLASS LIST that decides the layout - the anchor token is
 * present or absent - and the pixels are the probe's, cited above.
 *
 * Coverage can be partial even after a live read: the cursor may owe older
 * pages or the local render window may hold rows back. Assert the same column
 * across those transitions as well as across cache replacement.
 */

const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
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
	requestAnimationFrame: () => 0,
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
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
/* `useMediaQuery` inside the working line reads the jsdom window's, not the global. */
window.matchMedia ??= shims.matchMedia;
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

const bundle = await build({
	stdin: {
		contents:
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";\n' +
			'export { readPaint, writePaint, __resetPaintCache } from "./src/renderer/src/shared/store/paint-cache";',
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
	`./_stale-anchor-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const { CanonicalTranscript, readPaint, writePaint, __resetPaintCache } =
	await import(bundlePath.href);
await unlink(bundlePath);

const TS = 1_760_000_000_000;

const transcriptOf = (records, hasMore = false) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	hasMore,
	argsByCall: new Map(),
});

const userRecord = (id) => ({
	kind: "user",
	id,
	ts: TS,
	text: "Which invoices were late last month?",
	images: [],
});

const answerRecord = (id) => ({
	kind: "assistant",
	id,
	ts: TS,
	text: "Four invoices were late: 1042, 1088, 1103 and 1177.",
	streaming: false,
	stopReason: null,
	error: false,
});

/* Two rows: shorter than any pane, which is the shape the anchor is about. */
const SHORT = [userRecord("user:1"), answerRecord("answer:1")];
const withEarlierTurns = (turns) => [
	...Array.from({ length: turns }, (_, i) => [
		userRecord(`old-user:${i}`),
		answerRecord(`old-answer:${i}`),
	]).flat(),
	...SHORT,
];

const element = (records, over = {}) =>
	h(
		QueryClientProvider,
		{ client: queryClient },
		h(CanonicalTranscript, {
			transcript: transcriptOf(records, over.hasMore),
			gate: null,
			waiting: false,
			loadingOlder: over.loadingOlder ?? false,
			olderFailed: over.olderFailed ?? false,
			olderTransportDown: over.olderTransportDown,
			hydrationProven: over.hydrationProven ?? true,
			onLoadOlder: async () => true,
			containerRef: { current: null },
			isSmallView: false,
			status: over.status ?? "live",
			failure: null,
			awaitingHydration: false,
			onReconnect: () => {},
			stale: over.stale ?? false,
			// The indicator's hold, so a stale mount reaches its rendered state
			// without a clock (the same lever `transcript-foot-slot.test.mjs` uses).
			staleIndicatorDelayMs: 0,
			paintRunning: false,
			...(over.paintComplete === undefined
				? {}
				: { paintComplete: over.paintComplete }),
		}),
	);

const mount = (records, over = {}) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => root.render(element(records, over)));
	return {
		container,
		// The snapshot's commit: same pane, the rows now the owner's and the paint's
		// own claim withdrawn.
		confirm: (next = {}, nextRecords = records) => {
			act(() => root.render(element(nextRecords, { ...over, ...next })));
		},
		unmount: () => {
			act(() => root.unmount());
			container.remove();
		},
	};
};

const column = (container) =>
	container.querySelector("[data-lo-transcript-content]");

/*
 * Hoisted for the same reason `transcript-foot-slot.test.mjs` hoists its own: the
 * scanner's `useTopLevelRegex` charges a literal constructed inside a function,
 * and this one runs per assertion.
 */
const WHITESPACE = /\s+/;
const LOAD_EARLIER = /Load earlier messages/;
const TRY_AGAIN = /Try again/;
const HISTORY_START = /Start of conversation/;

const tokensOf = (container) => {
	const node = column(container);
	assert.ok(node, "the transcript paints its content column");
	return new Set(node.className.split(WHITESPACE));
};

test("a stale pane holding an incomplete paint does not top-anchor", () => {
	const { container, unmount } = mount(SHORT, {
		stale: true,
		paintComplete: false,
	});
	const tokens = tokensOf(container);
	assert.equal(
		tokens.has("mb-auto"),
		false,
		`a cached fragment must sit bottom-packed, where the taller page will leave it: got \`${column(container)?.className}\``,
	);
	// And it is still the same column: bottom-packing is the ABSENCE of the top
	// anchor, not a second one.
	for (const token of ["relative", "flex", "flex-col"])
		assert.ok(
			tokens.has(token),
			`the column's own layout is unchanged: expected \`${token}\`, got \`${column(container)?.className}\``,
		);
	unmount();
});

test("a complete paint keeps the top anchor while durable proof is pending", (t) => {
	const { container, confirm, unmount } = mount(SHORT, {
		stale: true,
		paintComplete: true,
		hydrationProven: false,
	});
	t.after(unmount);
	assert.ok(
		tokensOf(container).has("mb-auto"),
		"a genuinely short conversation is top-aligned today and a complete paint has no taller page to land",
	);
	confirm({ stale: false });
	assert.ok(
		tokensOf(container).has("mb-auto"),
		"metadata did not replace the complete paint",
	);
});

test("a complete short conversation keeps the top anchor even while the paging slot settles", (t) => {
	const { container, confirm, unmount } = mount(SHORT);
	t.after(unmount);
	assert.ok(
		tokensOf(container).has("mb-auto"),
		"the ordinary short conversation has neither a cache claim nor missing history",
	);
	confirm({ loadingOlder: true });
	assert.ok(
		tokensOf(container).has("mb-auto"),
		"loading chrome does not change coverage",
	);
});

test("a hydrated transcript stays bottom-packed when it shrinks to a paged tail", (t) => {
	const full = withEarlierTurns(20);
	const { container, confirm, unmount } = mount(full);
	t.after(unmount);
	assert.ok(
		tokensOf(container).has("mb-auto"),
		"full history has the ordinary anchor",
	);
	assert.ok(container.querySelector('[data-record-id="old-user:0"]'));
	confirm({ hasMore: true }, SHORT);
	assert.equal(container.querySelector('[data-record-id="old-user:0"]'), null);
	assert.match(column(container).textContent, LOAD_EARLIER);
	assert.equal(
		tokensOf(container).has("mb-auto"),
		false,
		"a fresh page with older durable history is a tail, not a short conversation",
	);
});

test("a local render window is still a tail even when the durable cursor is exhausted", (t) => {
	const { container, unmount } = mount(withEarlierTurns(40));
	t.after(unmount);
	assert.equal(container.querySelector('[data-record-id="old-user:0"]'), null);
	assert.match(column(container).textContent, LOAD_EARLIER);
	assert.equal(tokensOf(container).has("mb-auto"), false);
});

test("a failed earlier-page read stays bottom-packed even if transport hides its action", (t) => {
	const { container, confirm, unmount } = mount(SHORT, {
		hasMore: true,
		olderFailed: true,
	});
	t.after(unmount);
	assert.match(column(container).textContent, TRY_AGAIN);
	const before = tokensOf(container);
	confirm({ olderTransportDown: true });
	assert.doesNotMatch(column(container).textContent, TRY_AGAIN);
	assert.equal(tokensOf(container).has("mb-auto"), false);
	assert.deepEqual(tokensOf(container), before);
});

test("a default false cursor cannot top-anchor an unproven live tail", (t) => {
	const { container, confirm, unmount } = mount(SHORT, {
		hydrationProven: false,
	});
	t.after(unmount);
	assert.doesNotMatch(column(container).textContent, HISTORY_START);
	assert.equal(tokensOf(container).has("mb-auto"), false);
	confirm({ hydrationProven: true });
	assert.match(column(container).textContent, HISTORY_START);
	assert.ok(
		tokensOf(container).has("mb-auto"),
		"the proven complete conversation can top-anchor",
	);
});

test("a stale caller with no cached paint behind it keeps the top anchor", () => {
	const { container, unmount } = mount(SHORT, { stale: true });
	assert.ok(
		tokensOf(container).has("mb-auto"),
		"a pane with no cache entry has no fragment to bottom-pack",
	);
	unmount();
});

test("hydration only adds the anchor when it proves there is no older history", (t) => {
	const { container, unmount, confirm } = mount(SHORT, {
		stale: true,
		paintComplete: false,
	});
	t.after(unmount);
	const before = tokensOf(container);
	assert.equal(before.has("mb-auto"), false, "fragment: bottom-packed");
	confirm({ stale: false, paintComplete: null, hasMore: true });
	assert.deepEqual(
		tokensOf(container),
		before,
		"the first usable page is still a tail",
	);
	confirm({ stale: false, paintComplete: null, hasMore: false });
	const after = tokensOf(container);
	assert.ok(
		after.has("mb-auto"),
		"the page has landed: the column's own 'only while it fits' rule decides again",
	);
	const added = [...after].filter((token) => !before.has(token));
	const removed = [...before].filter((token) => !after.has(token));
	assert.deepEqual(
		{ added, removed },
		{ added: ["mb-auto"], removed: [] },
		"the ONE token that moves between the stale frame and the reconciled one is the anchor - any other difference would be a second layout change riding along",
	);
});

/*
 * THE MEASURED SHAPE, END TO END THROUGH THE SHIPPED STORE: the probe's heavy
 * tool results, written by the real `writePaint`, decide the real column's
 * anchor - no hand-set booleans in between.
 */
const heavyToolRecord = (id, bytes) => ({
	kind: "tool",
	id,
	ts: TS,
	toolCallId: id,
	toolName: "bash",
	intent: null,
	args: { command: "pnpm test:desktop" },
	phase: "done",
	argumentBytes: 0,
	output: "x".repeat(bytes),
	isError: false,
	durationS: 12.5,
	startedAt: null,
	images: [],
	added: 0,
	removed: 0,
	diff: null,
	stopped: false,
});

test("a heavy transcript the cache cannot keep whole lands bottom-packed", () => {
	__resetPaintCache();
	// Nine ~250 KB results (2.25 MiB) against the 2 MiB per-conversation ceiling:
	// the same trim the probe's heavy fixtures hit, on a conversation whose page
	// said there was nothing older.
	const rows = Array.from({ length: 9 }, (_, index) =>
		heavyToolRecord(`tool:${index}`, 250 * 1024),
	);
	writePaint("heavy", {
		transcript: {
			...transcriptOf(rows),
			oldestId: "tool:0",
		},
	});
	const paint = readPaint("heavy");
	assert.ok(paint, "the paint exists");
	assert.ok(
		paint.transcript.records.length < rows.length,
		"the byte ceiling dropped rows, which is what makes this paint a suffix",
	);
	assert.equal(
		paint.complete,
		false,
		"the store's own derivation says the rows are not the whole conversation",
	);
	// The store's verdict, straight into the shipped column's prop.
	const { container, unmount } = mount(paint.transcript.records, {
		stale: true,
		paintComplete: paint.complete,
	});
	assert.equal(
		tokensOf(container).has("mb-auto"),
		false,
		`the column that paints this suffix must be bottom-packed: got \`${column(container)?.className}\``,
	);
	unmount();
});
