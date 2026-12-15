import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { Profiler, createElement as h } from "react";

/*
 * THE READER'S PLACE SURVIVES A REMOUNT.
 *
 * THE DEFECT (operator report, 2026-11-12: "when i switch between team bridge and
 * session, it has some sort of loading mechanism to load conversation? looks like
 * it always does this"; QA measured the other half - 0 of 12 scrolled returns
 * kept their place). `/chat` and `/team-bridge` are sibling routes, so the panel
 * unmounts on the way out and this scroller's only resting place is the tail.
 *
 * WHAT IS REAL: the shipped `CanonicalTranscript` in jsdom, mounted and
 * unmounted through React, reading and writing the SHIPPED paint cache.
 * WHAT IS AUTHORED: geometry. jsdom has no layout engine, so the scroller's
 * rect, its `scrollTop` and the rows' rects are stubs - the assertion is the
 * ARITHMETIC the restore performs on them (`scrollRegionToTop`'s own contract,
 * pinned separately in `scroll-region-to-top.test.mjs`), not a pixel claim.
 *
 * The geometry each case authors:
 *
 *   region   top 0, clientHeight 600, scrollTop as each case states
 *   row      `top` from the case's table, 60px tall
 *
 * so "row r at top t, wanted at 100" is `scrollTop += t - 0 - 100`.
 */

const dom = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;
const originals = new Map();
const shims = {
	// The pending echo's active tick queries by id. Fixture ids are selector-safe.
	CSS: globalThis.CSS?.escape ? globalThis.CSS : { escape: String },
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
window.matchMedia ??= shims.matchMedia;

/*
 * THE AUTHORED GEOMETRY. Rows are keyed by `data-record-id`; the scroller is the
 * element the transcript's own `containerRef` lands on.
 */
const ROWS = new Map();
const writes = [];
let initialScroll = 0;
/** The scroller's measured height; `0` is the detached/zero-height pane case. */
let scrollerHeight = 600;
const isScroller = (el) => el?.hasAttribute?.("data-lo-canonical-transcript");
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
for (const proto of [window.Element.prototype, window.HTMLElement.prototype]) {
	Object.defineProperty(proto, "getBoundingClientRect", {
		configurable: true,
		writable: true,
		value() {
			if (isScroller(this)) return rect(0, 600);
			const authored = this.dataset?.recordId
				? ROWS.get(this.dataset.recordId)
				: undefined;
			return authored ? rect(authored.top, authored.height) : rect(0, 0);
		},
	});
	Object.defineProperty(proto, "clientHeight", {
		configurable: true,
		get() {
			return isScroller(this) ? scrollerHeight : 0;
		},
	});
	Object.defineProperty(proto, "scrollTop", {
		configurable: true,
		get() {
			if (!isScroller(this)) return 0;
			return this.__authoredScroll ?? initialScroll;
		},
		set(value) {
			if (!isScroller(this)) return;
			this.__authoredScroll = value;
			writes.push(value);
		},
	});
}

const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
after(() => {
	dom.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false } },
});
const ROOT = resolve(import.meta.dirname, "..");
const bundle = await build({
	stdin: {
		contents:
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";\nexport { writePaint, writePaintScroll, readPaint, __resetPaintCache } from "./src/renderer/src/shared/store/paint-cache";\nexport { applyEvent, applyHistoryPage, collapsedSegmentId, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
		resolveDir: ROOT,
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
const cache = join(ROOT, "node_modules", ".cache", "transcript-scroll-restore");
mkdirSync(cache, { recursive: true });
const bundlePath = join(cache, `bundle-${process.pid}.mjs`);
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	CanonicalTranscript,
	applyEvent,
	applyHistoryPage,
	collapsedSegmentId,
	EMPTY_TRANSCRIPT,
	writePaint,
	writePaintScroll,
	readPaint,
	__resetPaintCache,
} = await import(pathToFileURL(bundlePath).href);

const TS = 1_760_000_000_000;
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
const RECORDS = [userRecord("user:1"), answerRecord("answer:1")];
const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	oldestTs: 0,
	hasMore: false,
	argsByCall: new Map(),
});

const mount = (over = {}) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const containerRef = { current: null };
	const render = (records, restoredScroll, stale, transcript) =>
		act(() => {
			const pane = h(
				QueryClientProvider,
				{ client: queryClient },
				h(CanonicalTranscript, {
					transcript: transcript ?? { ...transcriptOf(records), viewEpoch: 0 },
					pagingSessionId: over.pagingSessionId,
					gate: null,
					waiting: false,
					loadingOlder: false,
					onLoadOlder: over.onLoadOlder ?? (async () => true),
					containerRef,
					isSmallView: false,
					status: "live",
					failure: null,
					awaitingHydration: false,
					onReconnect: () => {},
					conversationId: over.conversationId ?? "s1",
					restoredScroll,
					stale,
				}),
			);
			root.render(
				over.onCommit
					? h(
							Profiler,
							{ id: "reader", onRender: () => over.onCommit(container) },
							pane,
						)
					: pane,
			);
		});
	render(
		over.records ?? RECORDS,
		over.restoredScroll ?? null,
		over.stale,
		over.transcript,
	);
	return {
		container,
		confirm: (records, transcript) => render(records, null, false, transcript),
		scroller: container.querySelector("[data-lo-canonical-transcript]"),
		unmount: () => {
			act(() => root.unmount());
			container.remove();
		},
	};
};

const setup = ({ scroll = 0, rows = [], height = 600 } = {}) => {
	__resetPaintCache();
	ROWS.clear();
	writes.length = 0;
	initialScroll = scroll;
	scrollerHeight = height;
	for (const [id, top] of rows) ROWS.set(id, { top, height: 60 });
};

test("a scrolled-up return lands on the row it left, at its old offset", () => {
	setup({
		scroll: -500,
		rows: [
			["user:1", 260],
			["answer:1", 320],
		],
	});
	const mounted = mount({
		restoredScroll: { pinned: false, id: "user:1", offsetPx: 100 },
	});
	assert.deepEqual(
		writes,
		[-340],
		"scrollTop = -500 + (row at 260) - (region at 0) - (wanted 100) = -340, one acknowledged write in the layout phase",
	);
	assert.equal(mounted.scroller?.scrollTop, -340);
	mounted.unmount();
});

test("a pinned return writes nothing and stays at the tail", () => {
	setup({
		scroll: 0,
		rows: [
			["user:1", 260],
			["answer:1", 320],
		],
	});
	const mounted = mount({ restoredScroll: { pinned: true } });
	assert.deepEqual(writes, [], "the tail is the scroller's own default");
	assert.equal(mounted.scroller?.scrollTop, 0);
	mounted.unmount();
});

test("a scrolled reader returns after the pending followup's floor is restored", (t) => {
	setup({ scroll: -300, rows: [["user:1", -40]] });
	const echo = { ...userRecord("followup"), local: true, provisional: true };
	const sent = [...RECORDS, echo];
	const first = mount();
	first.confirm(sent);
	first.unmount();
	writePaint("s1", { transcript: transcriptOf(sent), busy: true });
	const paint = readPaint("s1");
	assert.equal(paint.scroll.pinned, false);
	// In the reversed scroller the room below the saved row changes its top.
	// Measuring before the floor comes back would restore just -100, not -300.
	const proto = window.HTMLElement.prototype;
	const original = proto.getBoundingClientRect;
	t.mock.method(proto, "getBoundingClientRect", function () {
		if (this.dataset.recordId === "user:1") {
			const content = this.closest("[data-lo-transcript-content]");
			return rect(content.style.minHeight ? -340 : -140, 60);
		}
		return original.call(this);
	});
	initialScroll = 0;
	writes.length = 0;
	const back = mount({
		records: paint.transcript.records,
		restoredScroll: paint.scroll,
		stale: true,
	});
	t.after(back.unmount);
	assert.deepEqual(writes, [-300]);
	back.confirm([...RECORDS, userRecord(echo.id), answerRecord("short")]);
	assert.deepEqual(writes, [-300], "acknowledgement does not repin");
});

test("a row the transcript no longer holds falls back to the tail", () => {
	// The reconcile may have replaced the cached rows by the time a slow mount
	// restores; a missing anchor is not a guess at the nearest neighbour.
	setup({
		scroll: 0,
		rows: [
			["user:1", 260],
			["answer:1", 320],
		],
	});
	const mounted = mount({
		restoredScroll: { pinned: false, id: "gone:1", offsetPx: 100 },
	});
	assert.deepEqual(writes, []);
	assert.equal(mounted.scroller?.scrollTop, 0);
	mounted.unmount();
});

test("a first leave keeps its place without a paint written before it", () => {
	// THE DEFECT C1/Q1 PINS (agent review and QA round 1, 4 of 4 deterministic):
	// the layout cleanup measures and records the place, then the session hook
	// writes the paint - and on a session this window has never painted there was
	// no entry to record onto, so the write stored the tail. NO `writePaint` seed
	// below; the mount is the first thing that touches the cache.
	setup({
		scroll: -500,
		rows: [
			["user:1", -40],
			["answer:1", 20],
		],
	});
	const mounted = mount({ conversationId: "s1" });
	assert.ok(mounted.scroller, "the scroller is mounted");
	mounted.unmount();
	// The hook's passive cleanup, one commit later, exactly as the app orders it.
	writePaint("s1", { transcript: transcriptOf(RECORDS), busy: false });
	const paint = readPaint("s1");
	assert.deepEqual(
		paint?.scroll,
		{ pinned: false, id: "user:1", offsetPx: -40 },
		"the measured place survived the paint write that follows it",
	);
	// And the return lands there in its own layout pass: a fresh scroller starts
	// at the tail (0), so the write below is the restore moving it.
	setup({
		scroll: 0,
		rows: [
			// The same content at the tail: 500 px further up than it sat at the
			// leaving scroll, because the reader is back at the newest edge before
			// the restore moves them.
			["user:1", -540],
			["answer:1", -480],
		],
	});
	const back = mount({
		conversationId: "s1",
		restoredScroll: paint?.scroll ?? null,
	});
	assert.deepEqual(
		writes,
		[-500],
		"scrollTop = 0 + (row at -40) - (region at 0) - (wanted -40)",
	);
	assert.equal(back.scroller?.scrollTop, -500);
	back.unmount();
});

test("an anchor the render window has not mounted widens it, then restores", () => {
	// The ordinary window is the newest WINDOW (60) rows, snapped up to
	// the turn the edge lands in. Restore widens to the row's own DISTANCE.
	//
	// Alternating rows keep the runs two rows long, so the snap lands on the
	// window's own edge and the window stays at 60: the widening below is the
	// reader's distance, not the collapse model's allowance.
	const many = Array.from({ length: 250 }, (_, index) => [
		userRecord(`user:${index}`),
		answerRecord(`answer:${index}`),
	]).flat();
	setup({ scroll: -500, rows: [["user:100", 260]] });
	const mounted = mount({
		records: many,
		conversationId: "s1",
		// 200 rows behind this one: distance = 500 - 200 = 300.
		restoredScroll: { pinned: false, id: "user:100", offsetPx: 100 },
	});
	assert.equal(
		mounted.container.querySelectorAll("[data-record-id]").length,
		300,
		"the window widened to the anchor's distance",
	);
	assert.deepEqual(
		writes,
		[-340],
		"the restore runs on the widened pass, not before it",
	);
	mounted.unmount();
});

// In reverse flow a spacer below the anchor contributes to the offset.
function reverseFlow(
	t,
	height = (el) => (el.querySelector("[data-turn-summary]") ? 38 : 116),
) {
	setup();
	const slotHeight = (el) =>
		el.hasAttribute("data-lo-transcript-spacer")
			? Number.parseFloat(el.style.height)
			: height(el);
	const proto = window.HTMLElement.prototype;
	const original = proto.getBoundingClientRect;
	t.mock.method(proto, "getBoundingClientRect", function () {
		if (this.hasAttribute("data-lo-transcript-entries")) {
			const nodes = Array.from(this.children);
			const total = nodes.reduce((sum, el) => sum + slotHeight(el), 0);
			return rect(
				600 - total - this.closest("[data-lo-canonical-transcript]").scrollTop,
				total,
			);
		}
		if (this.hasAttribute("data-lo-entry-key")) {
			let y = this.parentElement.getBoundingClientRect().top;
			for (
				let el = this.previousElementSibling;
				el;
				el = el.previousElementSibling
			)
				y += slotHeight(el);
			return rect(y, height(this));
		}
		if (
			this.matches(
				"[data-record-id], [data-lo-layout-anchor], [data-turn-summary] button[aria-expanded]",
			)
		)
			return this.closest("[data-lo-entry-key]").getBoundingClientRect();
		return original.call(this);
	});
}

test("a deep cached row survives virtualization, measurement and a fresh same-id page before paint", (t) => {
	// Make real slot heights differ from the cold estimates and change them
	// again when refreshed records replace the cached page. No rAF runs here.
	let height = 116;
	let maxMounted = 0;
	reverseFlow(t, () => height);
	const records = Array.from({ length: 90 }, (_, i) => [
		userRecord(`e${2 * i}`),
		answerRecord(`e${2 * i + 1}`),
	]).flat();
	let loads = 0;
	const offsets = [];
	const view = mount({
		records,
		stale: true,
		pagingSessionId: "s1",
		restoredScroll: { pinned: false, id: "e51", offsetPx: -74 },
		onLoadOlder: async () => {
			loads++;
			return false;
		},
		onCommit(container) {
			maxMounted = Math.max(
				maxMounted,
				container.querySelectorAll("[data-lo-entry-key]").length,
			);
			const row = container.querySelector('[data-record-id="e51"]');
			offsets.push(row?.getBoundingClientRect().top);
		},
	});
	t.after(view.unmount);
	const check = () => {
		assert.equal(
			view.container.querySelector("[data-lo-dom-window]").dataset.loDomWindow,
			"on",
		);
		const anchor = view.container.querySelector('[data-record-id="e51"]');
		assert.ok(anchor, "the virtual slot for the saved row is mounted");
		// Compare at the same precision as the paint cache. The spacer heights
		// are fractional and can differ by one floating-point addition.
		assert.equal(Math.round(anchor.getBoundingClientRect().top), -74);
		assert.ok(
			offsets.length && offsets.every((y) => Math.round(y) === -74),
			JSON.stringify(offsets),
		);
		assert.ok(view.scroller.scrollTop < 0);
		assert.equal(loads, 0);
	};
	check();
	height = 149;
	view.confirm(
		records.map((record) => ({ ...record, text: `${record.text} refreshed` })),
	);
	check();
	assert.ok(
		maxMounted < records.length - 51,
		"never mount the widened history in full",
	);
	// The cache is a one-shot restore, not a permanent navigation lease.
	act(() => {
		view.scroller.dispatchEvent(
			new window.WheelEvent("wheel", { deltaY: 100 }),
		);
		view.scroller.scrollTop = 0;
		view.scroller.dispatchEvent(new window.Event("scroll"));
	});
	view.confirm(records);
	assert.equal(view.scroller.scrollTop, 0);
	assert.equal(view.container.querySelector('[data-record-id="e51"]'), null);
	assert.ok(view.container.querySelector('[data-record-id="e179"]'));
});

// A normal history and its condensed equivalent expose the same first tool
// on a closed summary. The latter retains only the span's placeholder record.
function longHistory({ toolsAt, condensed = false, replace = false } = {}) {
	const entries = [];
	const collapsed_segments = [];
	let seq = 0;
	const message = (id, role, text, extra = {}) => {
		entries.push({
			id,
			ts: 5000 + seq,
			journal_seq: seq++,
			type: "message",
			payload: {
				role,
				content: text ? [{ type: "text", text }] : [],
				...extra,
			},
		});
	};
	const calls = {
		stop_reason: "toolUse",
		tool_calls: ["c1", "c2"].map((id) => ({
			id,
			name: "read",
			arguments: { path: `${id}.md` },
		})),
	};
	for (let i = 0; i < 90; i++) {
		message(`u${i}`, "user", `Question ${i}`);
		if (i === toolsAt && condensed) {
			collapsed_segments.push({
				id: collapsedSegmentId("m1"),
				run_key: `a${i}`,
				segment_key: `seg:a${i}`,
				first_id: "tool:c1",
				span_start_id: "m1",
				span_end_id: "m3",
				first_seq: seq,
				last_seq: seq + 2,
				first_ts: 5000 + seq,
				last_ts: 5002 + seq,
				row_count: 3,
				paintable_count: 2,
				saw_work: true,
				is_step: true,
				action_count: 2,
				failed_count: 0,
				worked_seconds: 3,
				action_buckets: [{ name: "read", count: 2 }],
			});
			seq += 3;
		} else if (i === toolsAt) {
			message("m1", "assistant", "", calls);
			for (const [index, call] of calls.tool_calls.entries())
				message(`m${index + 2}`, "tool", "ok", {
					tool_call_id: call.id,
					tool_name: call.name,
					duration_s: 1,
				});
		}
		if (replace && i === 66) message("a66", "assistant", "", calls);
		else message(`a${i}`, "assistant", `Answer ${i}`, { stop_reason: "stop" });
	}
	return {
		entries,
		collapsed_segments,
		condensed,
		condensed_state: "indexed",
		journal_order_state: "ready",
		journal_generation: "gen",
		cursor_missing: false,
		has_more: false,
	};
}

for (const condensed of [false, true]) {
	test(`a closed summary restores its exposed header only (condensed=${condensed})`, (t) => {
		reverseFlow(t);
		const page = longHistory({ toolsAt: condensed ? 16 : 66, condensed });
		const transcript = applyHistoryPage(EMPTY_TRANSCRIPT, page, {
			authoritative: true,
		});
		const scroll = { pinned: false, id: "tool:c1", offsetPx: -9 };
		if (condensed) assert.equal(transcript.index.has(scroll.id), false);
		writePaint("s1", { transcript, scroll });
		const cached = readPaint("s1");
		assert.deepEqual(cached.scroll, scroll);
		const offsets = [];
		const view = mount({
			transcript: cached.transcript,
			stale: true,
			restoredScroll: cached.scroll,
			onCommit(el) {
				const header = el.querySelector(
					'[data-turn-summary][data-record-id="tool:c1"]',
				);
				offsets.push(Math.round(header?.getBoundingClientRect().top));
			},
		});
		try {
			view.confirm(transcript.records, transcript);
			assert.ok(
				offsets.length && offsets.every((y) => y === -9),
				offsets.join(","),
			);
			assert.equal(view.scroller.dataset.loDomWindow, "on");
			assert.equal(
				view.container.querySelector('[data-record-id="tool:c2"]'),
				null,
			);
		} finally {
			view.unmount();
		}
		assert.deepEqual(
			readPaint("s1").scroll,
			scroll,
			"the header is also the departure anchor",
		);
		const hidden = mount({
			transcript,
			stale: true,
			restoredScroll: {
				...scroll,
				id: condensed ? collapsedSegmentId("m1") : "tool:c2",
			},
		});
		t.after(hidden.unmount);
		assert.equal(hidden.scroller.scrollTop, 0);
		assert.ok(hidden.container.querySelector('[data-record-id="a89"]'));
	});
}

test("confirmation retiring an answer's visible owner releases its lease without input", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	reverseFlow(t);
	const transcript = applyHistoryPage(EMPTY_TRANSCRIPT, longHistory(), {
		authoritative: true,
	});
	const restoredScroll = { pinned: false, id: "a66", offsetPx: -13 };
	writePaint("s1", { transcript, scroll: restoredScroll });
	const cached = readPaint("s1");
	const view = mount({
		transcript: cached.transcript,
		stale: true,
		restoredScroll: cached.scroll,
	});
	t.after(view.unmount);
	act(() => view.scroller.dispatchEvent(new window.Event("scroll")));
	act(() => t.mock.timers.tick(240));
	assert.equal(
		Math.round(
			view.container
				.querySelector('[data-record-id="a66"]')
				.getBoundingClientRect().top,
		),
		-13,
	);
	let fresh = applyHistoryPage(
		cached.transcript,
		longHistory({ replace: true }),
		{ authoritative: true },
	);
	assert.equal(fresh.viewEpoch, cached.transcript.viewEpoch);
	assert.equal(fresh.records[fresh.index.get("a66")].text, "");
	const check = () => {
		view.confirm(fresh.records, fresh);
		assert.equal(view.container.querySelector('[data-record-id="a66"]'), null);
		assert.equal(
			view.scroller.dataset.loDomWindow,
			"on",
			view.scroller.dataset.loDomWindowReason,
		);
		assert.ok(
			view.container.querySelectorAll("[data-lo-entry-key]").length < 60,
		);
	};
	check();
	act(() => t.mock.timers.tick(500));
	for (let i = 0; i < 5; i++) {
		fresh = applyEvent(
			fresh,
			{
				type: "message_update",
				message: { role: "assistant", id: "more", content: [] },
				delta: "more ",
			},
			TS + i,
			{ frame: { epoch: "qa", seq: 500 + i } },
		);
		check();
	}
	assert.equal(fresh.records.at(-1).text, "more ".repeat(5));
});

test("leaving a scrolled transcript records the row the reader was on", () => {
	// The write side of R5, through the shipped unmount path: the transcript's
	// layout cleanup records onto the paint the session hook is about to replace.
	setup({
		scroll: -500,
		rows: [
			["user:1", -40],
			["answer:1", 20],
		],
	});
	writePaint("s1", {
		transcript: transcriptOf(RECORDS),
		busy: false,
	});
	const mounted = mount({ conversationId: "s1" });
	assert.ok(mounted.scroller, "the scroller is mounted");
	mounted.unmount();
	assert.deepEqual(
		readPaint("s1")?.scroll,
		{ pinned: false, id: "user:1", offsetPx: -40 },
		"the first row whose bottom is still below the scrollport's top is the reader's row, with its own offset",
	);
});

test("a cleanup that cannot measure records the tail, not the previous visit's place", () => {
	// C4: the pane was detached or zero-height at unmount, so there is no measured
	// place. Returning there left whatever the PREVIOUS visit wrote standing, and
	// the paint restored a position from two visits ago.
	setup({
		scroll: -500,
		rows: [
			["user:1", -40],
			["answer:1", 20],
		],
	});
	writePaint("s1", { transcript: transcriptOf(RECORDS), busy: false });
	writePaintScroll("s1", { pinned: false, id: "user:1", offsetPx: -40 });
	scrollerHeight = 0;
	const mounted = mount({ conversationId: "s1" });
	assert.equal(
		mounted.scroller?.clientHeight,
		0,
		"the pane cannot be measured",
	);
	mounted.unmount();
	writePaint("s1", { transcript: transcriptOf(RECORDS), busy: false });
	assert.deepEqual(
		readPaint("s1")?.scroll,
		{ pinned: true },
		"the tail is the honest answer when this visit measured nothing",
	);
});

test("leaving a tail-pinned transcript records the tail", () => {
	setup({
		scroll: 0,
		rows: [
			["user:1", -40],
			["answer:1", 20],
		],
	});
	writePaint("s1", {
		transcript: transcriptOf(RECORDS),
		busy: false,
	});
	const mounted = mount({ conversationId: "s1" });
	mounted.unmount();
	assert.deepEqual(readPaint("s1")?.scroll, { pinned: true });
});
