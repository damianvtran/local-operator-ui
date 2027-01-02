import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build, stop } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";

/*
 * THE DEFERRED TRANSCRIPT MOUNT (perf/deferred-pane-mount).
 *
 * WHY. After a conversation click the renderer's main thread was busy 87-141 ms
 * (open-trace live receipts on 0.85.6): mounting the new conversation's cached
 * rows (up to 200 in one commit) plus the departng pane's teardown sat inside
 * the click's own task, so the snapshot IPC arriving 33-79 ms after the click
 * waited ~104 ms to be dispatched. The deferred mount paints a lightweight
 * placeholder frame in the click commit and mounts the real transcript in ONE
 * commit when the first snapshot folds, or at a bounded ~80 ms deadline for a
 * cold switch.
 *
 * WHAT IS REAL: the shipped `CanonicalTranscript`, mounted through React in
 * jsdom with the shims `transcript-stale-paint-anchor.test.mjs` uses, and the
 * shipped `openTrace` singleton the click handler starts. WHAT IS AUTHORED:
 * the props and the trace start (a click on a sidebar row begins the trace
 * before the store write re-keys the panel; here the test calls the same
 * `openTrace.begin`).
 *
 * Cases:
 *   (a) the placeholder paints in the click commit, before the transcript mounts;
 *   (b) the transcript mounts in the snapshot's own commit, once, with no
 *       duplicate mount when the deadline later fires or the view re-renders;
 *   (c) a cold switch (no snapshot ever folds) falls back at the deadline;
 *   (d) the saved reading place (`restoredScroll`) survives the deferral even
 *       though the snapshot's commit retires the live prop;
 *   plus the two negative arms: snapshot already in hand at mount mounts the
 *   transcript immediately (no placeholder), and an untraced mount is unchanged.
 */

const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
const rafQueue = [];
const resizeObservers = new Set();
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
			resizeObservers.add(this);
		}
		observe(target) {
			this.targets.add(target);
			resizeObservers.add(this);
		}
		unobserve(target) {
			this.targets.delete(target);
		}
		disconnect() {
			this.targets.clear();
			resizeObservers.delete(this);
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
 * The 28 MB of translated catalogues under `src/i18n/catalogues/` are not what
 * this suite exercises (no assertion reads rendered copy); bundling them made
 * the in-memory bundle ~40 MB and its import alone cost more than the test.
 * Stub the catalogue JSON so `t()` falls back to its key, as it does for a
 * missing message - the same boundary stub `scripts/open-trace.test.mjs` uses
 * for `intl-messageformat`.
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
			'export { openTrace } from "./src/renderer/src/features/chat/open-trace";\n' +
			'export { TRANSCRIPT_DEFER_DEADLINE_MS } from "./src/renderer/src/features/chat/canonical/deferred-transcript-mount";\n' +
			'export { useScrollToBottomController } from "./src/renderer/src/shared/hooks/use-scroll-to-bottom";',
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
	`./_deferred-pane-mount-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
// Free the esbuild service's memory before jsdom + React mount in this process.
await stop();
const {
	CanonicalTranscript,
	openTrace,
	TRANSCRIPT_DEFER_DEADLINE_MS,
	useScrollToBottomController,
} = await import(bundlePath.href);
await unlink(bundlePath);

const SID = "deferred0137";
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

/** The `frontend` the session hook publishes when the first snapshot folds. */
const snapshotFrontend = {
	session_id: SID,
	epoch: "owner-epoch",
	sequence: 4,
	state_version: 1,
	live_cursor: "",
	conversation_title: "Deferred mount",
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

const SEEDED = transcriptOf([userRecord("user:1"), answerRecord("answer:1")]);

/**
 * Mounts the shipped transcript in a fresh root, with the props the chat page
 * passes it, and returns handles for asserting on the committed DOM.
 */
function mount(t, over = {}) {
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
						transcript: SEEDED,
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
						...over,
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
		containerRef,
		render,
		placeholder: () =>
			container.querySelector("[data-lo-transcript-placeholder]"),
		content: () => container.querySelector("[data-lo-transcript-content]"),
		rows: () => container.querySelectorAll("[data-record-id]").length,
	};
}

/** A promise that resolves after `ms` on the real clock. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Counts the DOM nodes matching `selector` that were ADDED anywhere under
 * `container` from this point on (a MutationObserver), so a duplicate mount is
 * an observed second addition and not an inference from node identity alone.
 */
function additions(container, selector) {
	let count = 0;
	const check = (node) => {
		if (node?.nodeType !== 1) return;
		if (node.matches(selector)) count += 1;
		else if (node.querySelector(selector)) count += 1;
	};
	const observer = new window.MutationObserver((records) => {
		for (const record of records) {
			for (const added of record.addedNodes) check(added);
		}
	});
	observer.observe(container, { childList: true, subtree: true });
	return {
		get count() {
			return count;
		},
		stop: () => observer.disconnect(),
	};
}

test("(a)(b) a traced switch paints the placeholder first, then the transcript once on the snapshot fold", async (t) => {
	// The click handler's own order: the trace starts before the store write.
	assert.equal(openTrace.begin(SID, "sidebar") > 0, true);
	const pane = mount(t);
	const contentAdds = additions(pane.container, "[data-lo-transcript-content]");
	const placeholderAdds = additions(
		pane.container,
		"[data-lo-transcript-placeholder]",
	);
	t.after(() => {
		contentAdds.stop();
		placeholderAdds.stop();
	});

	pane.render();
	// The click commit: the placeholder frame is on the DOM, the transcript is not.
	assert.ok(
		pane.placeholder(),
		"the click commit paints the placeholder frame",
	);
	assert.equal(
		pane.content(),
		null,
		"no transcript content in the click commit",
	);
	assert.equal(pane.rows(), 0, "no transcript rows in the click commit");
	await act(async () => {
		await sleep(0);
	});
	assert.equal(placeholderAdds.count, 1);
	assert.equal(contentAdds.count, 0);

	// The snapshot folds (the hook's snapshot arm also retires `paintScroll` here).
	pane.render({ frontend: snapshotFrontend, restoredScroll: null });
	assert.equal(pane.placeholder(), null, "the placeholder is replaced");
	const content = pane.content();
	assert.ok(content, "the transcript mounts in the snapshot's own commit");
	assert.ok(pane.rows() > 0, "with its rows");
	await act(async () => {
		await sleep(0);
	});
	assert.equal(
		contentAdds.count,
		1,
		"exactly one transcript content mount on the snapshot fold",
	);
	assert.equal(
		placeholderAdds.count,
		1,
		"the placeholder mounted exactly once",
	);

	// Re-renders after the mount update in place; the deadline firing later does
	// not mount anything a second time.
	pane.render({
		frontend: snapshotFrontend,
		restoredScroll: null,
		transcript: transcriptOf([
			userRecord("user:1"),
			answerRecord("answer:1"),
			userRecord("user:2"),
		]),
	});
	assert.equal(pane.content(), content, "a later commit updates in place");
	await act(async () => {
		await sleep(TRANSCRIPT_DEFER_DEADLINE_MS + 60);
	});
	assert.equal(
		pane.content(),
		content,
		"the elapsed deadline remounts nothing",
	);
	assert.equal(pane.placeholder(), null, "the placeholder never returns");
	assert.equal(contentAdds.count, 1, "no duplicate transcript mount");
});

test("a reconnect gap after the mount keeps the transcript mounted (the gate never closes)", (t) => {
	openTrace.begin(SID, "sidebar");
	const pane = mount(t);
	pane.render();
	assert.ok(pane.placeholder(), "the click commit is the placeholder");
	pane.render({ frontend: snapshotFrontend, restoredScroll: null });
	const content = pane.content();
	assert.ok(content, "the snapshot commit mounted the transcript");
	// The hook clears `frontend` for the whole of a reconnect gap; the gate is
	// latched open, so the mounted transcript is never sent back to the placeholder.
	pane.render({ frontend: null, restoredScroll: null });
	assert.equal(pane.placeholder(), null, "the placeholder never returns");
	assert.equal(pane.content(), content, "the same transcript stays mounted");
});

test("(b) a snapshot already in hand at mount mounts the transcript immediately, with no placeholder", async (t) => {
	openTrace.begin(SID, "sidebar");
	const pane = mount(t);
	const placeholderAdds = additions(
		pane.container,
		"[data-lo-transcript-placeholder]",
	);
	t.after(() => placeholderAdds.stop());
	pane.render({ frontend: snapshotFrontend });
	assert.ok(pane.content(), "the transcript is in the first commit");
	assert.equal(pane.placeholder(), null, "no placeholder frame");
	await act(async () => {
		await sleep(0);
	});
	assert.equal(placeholderAdds.count, 0);
});

test("an untraced mount (no open trace) paints the transcript immediately, unchanged", (t) => {
	const pane = mount(t);
	pane.render();
	assert.ok(pane.content(), "rows mount in the first commit");
	assert.equal(pane.placeholder(), null, "no placeholder frame");
	assert.ok(pane.rows() > 0);
});

test("(c) a cold switch falls back to the real transcript at the deadline", async (t) => {
	openTrace.begin(SID, "sidebar");
	const pane = mount(t, {
		transcript: transcriptOf([]),
		awaitingHydration: true,
		hydrationProven: false,
		status: "connecting",
	});
	const started = performance.now();
	pane.render();
	assert.ok(pane.placeholder(), "the placeholder paints in the click commit");
	assert.equal(pane.content(), null);
	await act(async () => {
		await sleep(30);
	});
	assert.equal(
		pane.content(),
		null,
		"the transcript is still deferred inside the deadline",
	);
	let content = null;
	while (content === null && performance.now() - started < 600) {
		// Inside act(): the deadline timer's state update lands while we poll.
		await act(async () => {
			await sleep(5);
		});
		content = pane.content();
	}
	const elapsed = performance.now() - started;
	assert.ok(
		content,
		"the deadline mounts the real transcript with no snapshot",
	);
	assert.ok(
		elapsed >= TRANSCRIPT_DEFER_DEADLINE_MS - 5,
		`not before the deadline (mounted at ${elapsed.toFixed(1)} ms)`,
	);
	assert.ok(
		elapsed <= TRANSCRIPT_DEFER_DEADLINE_MS + 150,
		`promptly at the deadline (mounted at ${elapsed.toFixed(1)} ms)`,
	);
	assert.equal(pane.placeholder(), null, "the placeholder is replaced");
	await act(async () => {
		await sleep(TRANSCRIPT_DEFER_DEADLINE_MS + 40);
	});
	assert.equal(pane.content(), content, "the deadline mounts the pane once");
});

test("(d) the click-time reading place is restored across the deferral even when the snapshot retires the live prop", (t) => {
	openTrace.begin(SID, "sidebar");
	const pane = mount(t, {
		restoredScroll: { pinned: false, id: "user:1", offsetPx: 42 },
	});
	// jsdom has no layout: give the anchor row a top of 300px so the restore has
	// an observable result (`scrollRegionToTop` lands it at 300 - 42 = 258).
	t.mock.method(window.Element.prototype, "getBoundingClientRect", function () {
		const recordId = this.dataset?.recordId;
		return new window.DOMRect(
			0,
			recordId === "user:1" ? 300 : 0,
			640,
			recordId === "user:1" ? 40 : 0,
		);
	});
	pane.render();
	assert.ok(pane.placeholder(), "the click commit is the placeholder");
	// The snapshot's commit: the hook publishes `frontend` AND retires
	// `restoredScroll` in this same render (the `paintScroll: null` snapshot arm).
	pane.render({ frontend: snapshotFrontend, restoredScroll: null });
	const scroller = pane.containerRef.current;
	assert.ok(scroller, "the pane scroller is mounted");
	// A traced switch mount defers the first forced-geometry work (`restoreReader`
	// and the paging mount's geometry baseline) out of the mount commit's task
	// into the next animation frame - a callback that still runs BEFORE that
	// frame paints - so the commit that mounted the rows has not written yet.
	assert.notEqual(
		scroller.scrollTop,
		258,
		"the restore is deferred out of the switch commit",
	);
	// Drain the frame's animation callbacks (the rAF the deferral rides on).
	for (let round = 0; round < 4 && rafQueue.length > 0; round += 1) {
		const batch = rafQueue.splice(0);
		for (const entry of batch) entry.callback(performance.now());
	}
	assert.equal(
		scroller.scrollTop,
		258,
		"the saved reading place was restored from the click-time prop at the next frame",
	);
});

test("the deadline constant is the bounded ~80 ms the trace header promises", () => {
	assert.equal(TRANSCRIPT_DEFER_DEADLINE_MS, 80);
});

test("(M1) the scroll-to-bottom controller re-arms on the scroller the gate mounts", (t) => {
	openTrace.begin(SID, "sidebar");
	const containerRef = { current: null };
	let controller = null;
	function Harness({ frontend }) {
		controller = useScrollToBottomController(containerRef, {
			contentKey: SID,
		});
		return h(
			QueryClientProvider,
			{ client: queryClient },
			h(CanonicalTranscript, {
				frontend,
				transcript: SEEDED,
				conversationId: SID,
				pagingSessionId: SID,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				containerRef: controller.containerRef,
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				hydrationProven: true,
				onReconnect: () => {},
				restoredScroll: null,
			}),
		);
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(() => {
		rafQueue.length = 0;
		act(() => root.unmount());
		container.remove();
		openTrace.fail(SID, "left");
	});
	const flushFrames = () => {
		for (let round = 0; round < 4 && rafQueue.length > 0; round += 1) {
			const batch = rafQueue.splice(0);
			act(() => {
				for (const entry of batch) entry.callback(0);
			});
		}
	};
	act(() => root.render(h(Harness, { frontend: null })));
	const placeholderScroller = container.querySelector(
		"[data-lo-transcript-placeholder-scroller]",
	);
	assert.ok(placeholderScroller, "the placeholder scroller is mounted");
	assert.equal(containerRef.current, placeholderScroller);
	// The snapshot folds: the gate opens and the real pane's scroller replaces
	// the placeholder's in that commit (the hook's owner need not re-render).
	act(() => root.render(h(Harness, { frontend: snapshotFrontend })));
	const scroller = container
		.querySelector("[data-lo-transcript-content]")
		.closest("[data-lo-canonical-transcript]");
	assert.ok(scroller, "the real pane scroller is mounted");
	assert.notEqual(
		scroller,
		placeholderScroller,
		"the scroller element was replaced, which is what re-arms the controller",
	);
	assert.equal(containerRef.current, scroller);
	Object.defineProperties(scroller, {
		clientHeight: { configurable: true, value: 500 },
		scrollHeight: { configurable: true, value: 2000 },
	});
	// At the tail: not far from bottom.
	act(() => {
		scroller.scrollTop = 1500;
		scroller.dispatchEvent(new window.Event("scroll"));
	});
	flushFrames();
	assert.equal(controller.store.getSnapshot().isFarFromBottom, false);
	// Scrolled to the top: the scroll listener must be bound to THIS element.
	act(() => {
		scroller.scrollTop = 0;
		scroller.dispatchEvent(new window.Event("scroll"));
	});
	flushFrames();
	assert.equal(
		controller.store.getSnapshot().isFarFromBottom,
		true,
		"scroll-to-top on the mounted scroller flips isFarFromBottom",
	);
	// And the content ResizeObserver follows the new scroll box.
	assert.ok(
		[...resizeObservers].some((observer) => observer.targets.has(scroller)),
		"the ResizeObserver is bound to the scroller the gate mounted",
	);
});

test("(M1b) a caller-supplied sealed ref (non-configurable current) works unchanged", (t) => {
	openTrace.begin(SID, "sidebar");
	// `React.createRef()` returns a sealed object: `current` is writable but
	// non-configurable, so redefining it throws (review round 1 CI failure).
	const containerRef = Object.seal({ current: null });
	assert.equal(
		Object.getOwnPropertyDescriptor(containerRef, "current").configurable,
		false,
		"the fixture's `current` is non-configurable, as a sealed ref's is",
	);
	let controller = null;
	function Harness({ frontend }) {
		controller = useScrollToBottomController(containerRef, {
			contentKey: SID,
		});
		return h(
			QueryClientProvider,
			{ client: queryClient },
			h(CanonicalTranscript, {
				frontend,
				transcript: SEEDED,
				conversationId: SID,
				pagingSessionId: SID,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				containerRef: controller.containerRef,
				isSmallView: false,
				status: "live",
				failure: null,
				awaitingHydration: false,
				hydrationProven: true,
				onReconnect: () => {},
				restoredScroll: null,
			}),
		);
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(() => {
		rafQueue.length = 0;
		act(() => root.unmount());
		container.remove();
		openTrace.fail(SID, "left");
	});
	const flushFrames = () => {
		for (let round = 0; round < 4 && rafQueue.length > 0; round += 1) {
			const batch = rafQueue.splice(0);
			act(() => {
				for (const entry of batch) entry.callback(0);
			});
		}
	};
	act(() => root.render(h(Harness, { frontend: null })));
	assert.ok(
		container.querySelector("[data-lo-transcript-placeholder-scroller]"),
		"the placeholder scroller is mounted",
	);
	act(() => root.render(h(Harness, { frontend: snapshotFrontend })));
	const scroller = container
		.querySelector("[data-lo-transcript-content]")
		.closest("[data-lo-canonical-transcript]");
	assert.ok(scroller, "the real pane scroller is mounted");
	assert.equal(containerRef.current, scroller);
	assert.equal(
		Object.getOwnPropertyDescriptor(containerRef, "current").configurable,
		false,
		"the hook left the caller's ref untouched",
	);
	Object.defineProperties(scroller, {
		clientHeight: { configurable: true, value: 500 },
		scrollHeight: { configurable: true, value: 2000 },
	});
	act(() => {
		scroller.scrollTop = 1500;
		scroller.dispatchEvent(new window.Event("scroll"));
	});
	flushFrames();
	assert.equal(controller.store.getSnapshot().isFarFromBottom, false);
	act(() => {
		scroller.scrollTop = 0;
		scroller.dispatchEvent(new window.Event("scroll"));
	});
	flushFrames();
	assert.equal(
		controller.store.getSnapshot().isFarFromBottom,
		true,
		"scroll-to-top on the mounted scroller flips isFarFromBottom through a sealed ref",
	);
});

test("(M2) the deadline opens the gate from the transcript's own commit and the controller still rebinds", async (t) => {
	openTrace.begin(SID, "sidebar");
	// The hook's owner renders ONCE with `frontend` null and never re-renders
	// with new props: the 80 ms deadline gate opens inside CanonicalTranscript's
	// own state (a child-only commit), so the hook sees no owner commit between
	// the placeholder and the real pane.
	const containerRef = { current: null };
	let controller = null;
	let ownerRenders = 0;
	function Harness() {
		ownerRenders += 1;
		controller = useScrollToBottomController(containerRef, {
			contentKey: SID,
		});
		return h(
			QueryClientProvider,
			{ client: queryClient },
			h(CanonicalTranscript, {
				frontend: null,
				transcript: transcriptOf([]),
				conversationId: SID,
				pagingSessionId: SID,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				containerRef: controller.containerRef,
				isSmallView: false,
				status: "connecting",
				failure: null,
				awaitingHydration: true,
				hydrationProven: false,
				onReconnect: () => {},
				restoredScroll: null,
			}),
		);
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(() => {
		rafQueue.length = 0;
		act(() => root.unmount());
		container.remove();
		openTrace.fail(SID, "left");
	});
	const flushFrames = () => {
		for (let round = 0; round < 4 && rafQueue.length > 0; round += 1) {
			const batch = rafQueue.splice(0);
			act(() => {
				for (const entry of batch) entry.callback(0);
			});
		}
	};
	act(() => root.render(h(Harness)));
	assert.ok(
		container.querySelector("[data-lo-transcript-placeholder-scroller]"),
		"the placeholder scroller is mounted",
	);
	assert.equal(ownerRenders, 1, "the owner has rendered once");
	// Wait past the deadline with no prop change: the gate's timer opens the
	// gate in the transcript's own subtree.
	await act(async () => {
		await sleep(TRANSCRIPT_DEFER_DEADLINE_MS + 80);
	});
	const scroller = container
		.querySelector("[data-lo-transcript-content]")
		?.closest("[data-lo-canonical-transcript]");
	assert.ok(scroller, "the deadline mounted the real transcript");
	assert.notEqual(
		scroller,
		container.querySelector("[data-lo-transcript-placeholder-scroller]"),
		"the real scroller replaced the placeholder",
	);
	assert.equal(containerRef.current, scroller);
	Object.defineProperties(scroller, {
		clientHeight: { configurable: true, value: 500 },
		scrollHeight: { configurable: true, value: 2000 },
	});
	act(() => {
		scroller.scrollTop = 1500;
		scroller.dispatchEvent(new window.Event("scroll"));
	});
	flushFrames();
	assert.equal(controller.store.getSnapshot().isFarFromBottom, false);
	act(() => {
		scroller.scrollTop = 0;
		scroller.dispatchEvent(new window.Event("scroll"));
	});
	flushFrames();
	assert.equal(
		controller.store.getSnapshot().isFarFromBottom,
		true,
		"scroll-to-top on the deadline-mounted scroller flips isFarFromBottom",
	);
	assert.ok(
		[...resizeObservers].some((observer) => observer.targets.has(scroller)),
		"the ResizeObserver follows the deadline-mounted scroller",
	);
});
