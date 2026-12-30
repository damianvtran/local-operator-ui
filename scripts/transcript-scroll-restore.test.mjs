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
/*
 * jsdom lays nothing out, so nothing here ever resizes by itself. On a top-down
 * scroller the tail is an offset that moves with the extent, and the transcript
 * keeps a follower on it from the `ResizeObserver` on its content column.
 * `deliverResize` is the browser telling that observer the extent moved - the
 * notification a real renderer makes after layout and before paint.
 */
const resizeObservers = new Set();
class RecordingResizeObserver {
	constructor(callback) {
		this.callback = callback;
		this.targets = new Set();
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
}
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
	ResizeObserver: RecordingResizeObserver,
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
/** The scroller's total content height; overridden dynamically by `normalFlow`. */
let scrollerScrollHeight = 2000;
let scrollerScrollHeightFn = null;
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
	Object.defineProperty(proto, "scrollHeight", {
		configurable: true,
		get() {
			if (!isScroller(this)) return 0;
			return scrollerScrollHeightFn
				? scrollerScrollHeightFn(this)
				: scrollerScrollHeight;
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
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";\nexport { writePaint, writePaintScroll, readPaint, readCompatiblePaint, CONVERSATION_SCROLL_TTL_MS, __resetPaintCache } from "./src/renderer/src/shared/store/paint-cache";\nexport { applyEvent, applyHistoryPage, applyJournalOrderMetadata, appendPendingUser, collapsedSegmentId, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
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
	applyJournalOrderMetadata,
	appendPendingUser,
	collapsedSegmentId,
	EMPTY_TRANSCRIPT,
	writePaint,
	writePaintScroll,
	readPaint,
	readCompatiblePaint,
	CONVERSATION_SCROLL_TTL_MS,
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

/** The content column of `scroller` changed size: notify whoever watches it. */
const deliverResize = (scroller) => {
	const content = scroller.querySelector("[data-lo-transcript-content]");
	assert.ok(content, "the transcript's content column is mounted");
	act(() => {
		for (const observer of [...resizeObservers])
			if (observer.targets.has(content))
				observer.callback([{ target: content }], observer);
	});
};

const setup = ({
	scroll = 0,
	rows = [],
	height = 600,
	scrollHeight = 2000,
} = {}) => {
	__resetPaintCache();
	ROWS.clear();
	writes.length = 0;
	initialScroll = scroll;
	scrollerHeight = height;
	scrollerScrollHeight = scrollHeight;
	scrollerScrollHeightFn = null;
	for (const [id, top] of rows) ROWS.set(id, { top, height: 60 });
};

test("a scrolled-up return lands on the row it left, at its old offset", () => {
	setup({
		scroll: 500,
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
		[660],
		"scrollTop = 500 + (row at 260) - (region at 0) - (wanted 100) = 660, one acknowledged write in the layout phase",
	);
	assert.equal(mounted.scroller?.scrollTop, 660);
	mounted.unmount();
});

test("a pinned return stays at the tail without spurious writes when already there", () => {
	setup({
		scroll: 1400,
		rows: [
			["user:1", 260],
			["answer:1", 320],
		],
	});
	const mounted = mount({ restoredScroll: { pinned: true } });
	assert.deepEqual(writes, [], "already at tail range (2000 - 600 = 1400)");
	assert.equal(mounted.scroller?.scrollTop, 1400);
	mounted.unmount();
});

test("a scrolled reader returns after the pending followup's floor is restored", (t) => {
	setup({ scroll: 300, rows: [["user:1", -40]] });
	const echo = { ...userRecord("followup"), local: true, provisional: true };
	const sent = [...RECORDS, echo];
	const first = mount();
	// Simulate reader scrolling up to 300 before leaving.
	first.scroller.scrollTop = 300;
	first.confirm(sent);
	first.scroller.scrollTop = 300;
	first.unmount();
	writePaint("s1", { transcript: transcriptOf(sent), busy: true });
	const paint = readPaint("s1");
	assert.equal(paint.scroll.pinned, false);
	// Measuring before the floor comes back would restore a different offset.
	const proto = window.HTMLElement.prototype;
	const original = proto.getBoundingClientRect;
	t.mock.method(proto, "getBoundingClientRect", function () {
		if (this.dataset.recordId === "user:1") {
			const content = this.closest("[data-lo-transcript-content]");
			return rect(content.style.minHeight ? 260 : 60, 60);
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
	assert.deepEqual(writes, [300]);
	back.confirm([...RECORDS, userRecord(echo.id), answerRecord("short")]);
	assert.deepEqual(writes, [300], "acknowledgement does not repin");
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
	assert.deepEqual(writes, [1400]);
	assert.equal(mounted.scroller?.scrollTop, 1400);
	mounted.unmount();
});

test("a first leave keeps its place without a paint written before it", () => {
	setup({
		scroll: 500,
		rows: [
			["user:1", -40],
			["answer:1", 20],
		],
	});
	const mounted = mount({ conversationId: "s1" });
	assert.ok(mounted.scroller, "the scroller is mounted");
	mounted.scroller.scrollTop = 500;
	mounted.unmount();
	// The hook's passive cleanup, one commit later, exactly as the app orders it.
	writePaint("s1", { transcript: transcriptOf(RECORDS), busy: false });
	const paint = readPaint("s1");
	assert.deepEqual(
		paint?.scroll,
		{ pinned: false, id: "user:1", offsetPx: -40 },
		"the measured place survived the paint write that follows it",
	);
	setup({
		scroll: 0,
		rows: [
			["user:1", 460],
			["answer:1", 520],
		],
	});
	const back = mount({
		conversationId: "s1",
		restoredScroll: paint?.scroll ?? null,
	});
	assert.deepEqual(
		writes,
		[500],
		"scrollTop = 0 + (row at 460) - (region at 0) - (wanted -40)",
	);
	assert.equal(back.scroller?.scrollTop, 500);
	back.unmount();
});

test("an anchor the render window has not mounted widens it, then restores", () => {
	const many = Array.from({ length: 250 }, (_, index) => [
		userRecord(`user:${index}`),
		answerRecord(`answer:${index}`),
	]).flat();
	setup({ scroll: 500, rows: [["user:100", 260]] });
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
		[660],
		"the restore runs on the widened pass, not before it",
	);
	mounted.unmount();
});

// Normal top-down flex-col geometry: entries start at `-scrollTop`.
function normalFlow(
	t,
	height = (el) => (el.querySelector("[data-turn-summary]") ? 38 : 116),
) {
	setup();
	const slotHeight = (el) =>
		el.hasAttribute("data-lo-transcript-spacer")
			? Number.parseFloat(el.style.height)
			: height(el);
	const totalOf = (entriesEl) =>
		Array.from(entriesEl?.children ?? []).reduce(
			(sum, el) => sum + slotHeight(el),
			0,
		);
	scrollerScrollHeightFn = (scroller) =>
		totalOf(scroller.querySelector("[data-lo-transcript-entries]"));
	const proto = window.HTMLElement.prototype;
	const original = proto.getBoundingClientRect;
	t.mock.method(proto, "getBoundingClientRect", function () {
		if (this.hasAttribute("data-lo-transcript-entries")) {
			const total = totalOf(this);
			return rect(
				-this.closest("[data-lo-canonical-transcript]").scrollTop,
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

test("a return inside Show more keeps the saved turn visible from the restore commit", (t) => {
	// Model the release fixture: only the last 23px of a 269px user row
	// remain. Without its toggle the row ends 11px ABOVE the viewport, so
	// browser anchoring picks the answer before the nested layout commit.
	const user = '[data-record-id="e4"]';
	const answer = '[data-record-id="e5"]';
	// Read the actual control next to the clipped body, independently of
	// the paint cache's marker. normalFlow omits the inter-row CSS gap.
	const hasToggle = (row) =>
		row
			.querySelector("[data-lo-user-turn-intrinsic]")
			?.parentElement?.nextElementSibling?.matches(
				'button[aria-expanded="false"]',
			) ?? false;
	normalFlow(t, (slot) => {
		const row = slot.querySelector(user);
		return row ? (hasToggle(row) ? 269 : 235) : 116;
	});
	const proto = window.HTMLElement.prototype;
	const original = Object.getOwnPropertyDescriptor(proto, "scrollHeight").get;
	let intrinsicHeight = 600;
	t.mock.getter(proto, "scrollHeight", function () {
		if (
			this.firstElementChild?.hasAttribute("data-lo-user-turn-intrinsic") &&
			this.closest(user)
		)
			return intrinsicHeight;
		return original.call(this);
	});
	const records = Array.from({ length: 8 }, (_, i) => [
		userRecord(`e${2 * i}`),
		answerRecord(`e${2 * i + 1}`),
	]).flat();
	const first = mount({ records });
	const row = first.container.querySelector(user);
	first.scroller.scrollTop += row.getBoundingClientRect().top + 246;
	assert.equal(row.getBoundingClientRect().bottom, 23);
	first.unmount();
	writePaint("s1", { transcript: transcriptOf(records), busy: false });
	const paint = readPaint("s1");
	assert.equal(paint.scroll.id, "e4");
	assert.equal(paint.scroll.offsetPx, -246);
	const options = {
		records: paint.transcript.records,
		restoredScroll: paint.scroll,
		stale: true,
	};
	const commits = [];
	const back = mount({
		...options,
		onCommit(container) {
			commits.push([
				container.querySelector(user).getBoundingClientRect().bottom,
				container.querySelector(answer).getBoundingClientRect().top,
			]);
		},
	});
	back.unmount();
	assert.deepEqual(
		commits[0],
		[23, 23],
		"before a nested commit can move the answer",
	);
	assert.deepEqual(commits.at(-1), [23, 23]);
	// A wider return may no longer overflow. The hint is not a forced clamp.
	intrinsicHeight = 100;
	const wider = mount(options);
	t.after(wider.unmount);
	assert.equal(hasToggle(wider.container.querySelector(user)), false);
});

for (const pinned of [true, false]) {
	test(`partial journal rotation leaves the ${pinned ? "latest reply" : "reader's row"} in place`, (t) => {
		normalFlow(t);
		const held = [2, 248, 249, 1194, 5328, 6093, 6717];
		const message = (id, role = "user") => ({
			id: String(id),
			role,
			content: [{ type: "text", text: String(id) }],
			tool_calls: [],
		});
		const row = (id, seq) => ({
			id: String(id),
			type: "message",
			ts: TS - seq,
			payload: message(id),
			journal_seq: seq,
		});
		const page = {
			entries: held.map(row),
			has_more: true,
			cursor_missing: false,
			journal_generation: "a",
			journal_order_state: "ready",
		};
		let state = applyHistoryPage(EMPTY_TRANSCRIPT, page, {
			authoritative: true,
		});
		state = appendPendingUser(state, "6725", "6725", [], TS);
		for (const next of [message(6725), message(6728, "assistant")]) {
			state = applyEvent(state, { type: "message_start", message: next });
			state = applyEvent(state, { type: "message_end", message: next });
		}
		const view = mount({
			transcript: state,
			restoredScroll: pinned
				? { pinned }
				: { pinned, id: "248", offsetPx: -16 },
		});
		t.after(view.unmount);
		const offset = (id) =>
			view.container
				.querySelector(`[data-record-id="${id}"]`)
				.getBoundingClientRect().top;
		const reply = () => view.container.querySelector('[data-record-id="6728"]');
		const check = () => {
			deliverResize(view.scroller);
			if (!pinned) {
				assert.equal(offset(248), -16);
				return;
			}
			// The reply is HELD out of paint until its own order proof lands
			// (journal-order.ts::heldArrivalIds, the ambiguous arrival hold): a live
			// arrival beside a provisional echo is not painted on a guessed side.
			// Once painted it sits exactly where the pin put it.
			if (reply() === null) return;
			assert.equal(offset(6728), 600 - 116);
		};
		// Before its own coordinate arrives the unproven reply is not painted.
		assert.equal(reply(), null, "the unproven reply waits for its coordinate");
		check();
		// Completion of one order read must not put old, still-unproven rows below the reply.
		const ids = [...held, 6725, 6728];
		for (const chunk of [
			[1194, 6717, 6725],
			[5328, 6093],
			[2],
			[248, 249],
			[6728],
		]) {
			state = applyJournalOrderMetadata(state, {
				...page,
				entries: [row(6725, 7)],
				journal_generation: "b",
				journal_ordinals: Object.fromEntries(
					chunk.map((id) => [id, ids.indexOf(id)]),
				),
			});
			view.confirm(null, state);
			check();
		}
		assert.notEqual(
			reply(),
			null,
			"the reply paints once its own coordinate lands",
		);
		check();
	});
}

test("a deep cached row survives virtualization, measurement and a fresh same-id page before paint", (t) => {
	let height = 116;
	let maxMounted = 0;
	normalFlow(t, () => height);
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
		assert.equal(Math.round(anchor.getBoundingClientRect().top), -74);
		assert.ok(
			offsets.length && offsets.every((y) => Math.round(y) === -74),
			JSON.stringify(offsets),
		);
		assert.ok(view.scroller.scrollTop > 0);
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
	// No frame ran during the restore above. Once the reader moves, the DOM
	// window re-cuts on the scroll rAF, not on another page confirmation.
	let frameId = 0;
	const frames = new Map();
	t.mock.method(globalThis, "requestAnimationFrame", (callback) => {
		frames.set(++frameId, callback);
		return frameId;
	});
	t.mock.method(globalThis, "cancelAnimationFrame", (id) => frames.delete(id));
	const flushFrame = () => {
		const now = performance.now();
		act(() => {
			for (const [id, callback] of [...frames]) {
				if (frames.delete(id)) callback(now);
			}
		});
	};
	// The cache is a one-shot restore, not a permanent navigation lease.
	const tail = Math.max(0, view.scroller.scrollHeight - 600);
	act(() => {
		view.scroller.dispatchEvent(
			new window.WheelEvent("wheel", { deltaY: 100 }),
		);
		view.scroller.scrollTop = tail;
		view.scroller.dispatchEvent(new window.Event("scroll"));
		view.scroller.dispatchEvent(new window.Event("scrollend"));
	});
	flushFrame();
	view.confirm(records);
	// Measuring the newly mounted rows can move the tail. Deliver the content
	// resize and the resulting write's scroll event, which jsdom doesn't emit.
	deliverResize(view.scroller);
	if (view.scroller.scrollTop !== tail) {
		act(() => view.scroller.dispatchEvent(new window.Event("scroll")));
		flushFrame();
	}
	assert.equal(
		view.scroller.scrollTop,
		Math.max(0, view.scroller.scrollHeight - 600),
	);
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
		normalFlow(t);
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
		// A row the reader can no longer see cannot be restored: they open on
		// the tail, pinned, and stay on it as measurement settles the extent.
		deliverResize(hidden.scroller);
		assert.equal(
			hidden.scroller.scrollTop,
			Math.max(0, hidden.scroller.scrollHeight - 600),
		);
		assert.ok(hidden.container.querySelector('[data-record-id="a89"]'));
	});
}

test("confirmation retiring an answer's visible owner releases its lease without input", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	normalFlow(t);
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
	setup({
		scroll: 500,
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
	mounted.scroller.scrollTop = 500;
	mounted.unmount();
	assert.deepEqual(
		readPaint("s1")?.scroll,
		{ pinned: false, id: "user:1", offsetPx: -40 },
		"the first row whose bottom is still below the scrollport's top is the reader's row, with its own offset",
	);
});

test("a cleanup that cannot measure records the tail, not the previous visit's place", () => {
	setup({
		scroll: 500,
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
		scroll: 1400,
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

/*
 * Leave a scrolled transcript through the real layout cleanup, then the hook's
 * passive `writePaint` 250 ms later on the caller's mocked clock. Returns the
 * scroll measurement's own clock instant.
 */
const leaveScrolledTranscript = (advanceClock) => {
	setup({
		scroll: 1400,
		rows: [
			["user:1", -40],
			["answer:1", 20],
		],
	});
	writePaint("s1", { transcript: transcriptOf(RECORDS), busy: false });
	const mounted = mount({
		conversationId: "s1",
		restoredScroll: { pinned: true },
	});
	// Reader moves up to the position where `user:1` sits at top -40 (authored).
	mounted.scroller.scrollTop = 500;
	const measuredAt = Date.now();
	mounted.unmount();
	// Passive effect cleanup follows layout cleanup by a beat: it must not
	// restamp the anchor's clock with its own write time.
	advanceClock(250);
	writePaint("s1", { transcript: transcriptOf(RECORDS), busy: false });
	assert.deepEqual(readPaint("s1")?.scroll, {
		pinned: false,
		id: "user:1",
		offsetPx: -40,
	});
	assert.equal(
		readPaint("s1")?.scrollSavedAt,
		measuredAt,
		"writePaint carried the layout cleanup's measurement time, not its own",
	);
	return measuredAt;
};

test("a scrolled return within 5 minutes restores its saved row through readCompatiblePaint", (t) => {
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const measuredAt = leaveScrolledTranscript((ms) => {
		clock += ms;
	});

	// Return at TTL - 1 s: the cached rows AND the reader's place both come back.
	clock = measuredAt + CONVERSATION_SCROLL_TTL_MS - 1000;
	writes.length = 0;
	initialScroll = 300;
	ROWS.clear();
	ROWS.set("user:1", { top: 260, height: 60 });
	ROWS.set("answer:1", { top: 320, height: 60 });
	const compatible = readCompatiblePaint("s1", "raw");
	assert.deepEqual(compatible?.scroll, {
		pinned: false,
		id: "user:1",
		offsetPx: -40,
	});
	const restored = mount({
		conversationId: "s1",
		restoredScroll: compatible?.scroll ?? null,
	});
	// 300 + (row at 260) - (region at 0) - (wanted -40) = 600.
	assert.ok(writes.includes(600), `expected restore write 600, got ${writes}`);
	assert.equal(restored.scroller.scrollTop, 600);
	assert.ok(
		restored.container.querySelector('[data-record-id="user:1"]'),
		"the anchor row itself is mounted",
	);
	restored.unmount();
});

test("a scrolled return past 5 minutes lands and stays at the tail through readCompatiblePaint", (t) => {
	let clock = Date.now();
	t.mock.method(Date, "now", () => clock);
	const measuredAt = leaveScrolledTranscript((ms) => {
		clock += ms;
	});

	// Return at TTL + 1 s: rows still come from the cache, but the place is the tail.
	clock = measuredAt + CONVERSATION_SCROLL_TTL_MS + 1000;
	writes.length = 0;
	initialScroll = 1400;
	scrollerHeight = 600;
	scrollerScrollHeight = 2000;
	ROWS.clear();
	ROWS.set("user:1", { top: -1100, height: 60 });
	ROWS.set("answer:1", { top: -1040, height: 60 });
	const compatible = readCompatiblePaint("s1", "raw");
	assert.deepEqual(compatible?.scroll, { pinned: true });
	assert.equal(
		compatible?.transcript.records.length,
		2,
		"the cached rows still seed the return",
	);
	const restored = mount({
		conversationId: "s1",
		restoredScroll: compatible?.scroll ?? null,
		stale: true,
	});
	const tail = Math.max(0, restored.scroller.scrollHeight - scrollerHeight);
	assert.equal(tail, 1400);
	assert.equal(restored.scroller.scrollTop, tail);
	assert.deepEqual(
		writes,
		[],
		"already at the tail: no jump to the old row is written",
	);
	// Content settling must keep a tail-pinned reader at the tail, not jump back.
	deliverResize(restored.scroller);
	assert.equal(restored.scroller.scrollTop, tail);
	assert.ok(
		restored.container.querySelector("[data-record-id]"),
		"cached transcript rows are rendered",
	);
	restored.unmount();
});
