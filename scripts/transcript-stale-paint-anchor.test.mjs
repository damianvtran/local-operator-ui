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
const rafQueue = [];
const resizeObservers = new Set();
let observeCalls = 0;
let nextRafId = 1;
const shims = {
	// The active tick queries by record id. These fixture ids are selector-safe.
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
			// Like the real API: an observer that disconnected and re-observed is
			// live again (the object itself is not destroyed by `disconnect`).
			this.targets.add(target);
			resizeObservers.add(this);
			observeCalls += 1;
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
const flushFrames = (rounds = 4) => {
	for (let r = 0; r < rounds && rafQueue.length > 0; r += 1) {
		const batch = rafQueue.splice(0);
		act(() => {
			for (const entry of batch) entry.callback(0);
		});
	}
};
const deliverResize = (targets) => {
	let deliveries = 0;
	for (const observer of [...resizeObservers]) {
		const observations = targets
			.filter((target) => target?.isConnected && observer.targets.has(target))
			.map((target) => ({ target }));
		if (!observations.length) continue;
		deliveries += 1;
		act(() => observer.callback(observations));
	}
	return deliveries;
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

const bundle = await build({
	stdin: {
		contents:
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";\n' +
			'export { useScrollToBottom } from "./src/renderer/src/shared/hooks/use-scroll-to-bottom";\n' +
			'export { activityFingerprint } from "./src/renderer/src/features/chat/canonical/new-activity";\n' +
			'export * as reducer from "./src/renderer/src/features/chat/canonical/transcript-reducer";\n' +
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
const {
	CanonicalTranscript,
	useScrollToBottom,
	activityFingerprint,
	reducer,
	readPaint,
	writePaint,
	__resetPaintCache,
} = await import(bundlePath.href);
await unlink(bundlePath);

const TS = 1_760_000_000_000;
const SEND_FLOOR_PREFIX_PX = /\+ ([\d.]+)px\)$/;

const transcriptOf = (records, hasMore = false, viewEpoch = 0) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	viewEpoch,
	oldestId: records[0]?.id ?? null,
	oldestTs: records[0]?.ts ?? 0,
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
			frontend: over.frontend ?? null,
			conversationId: over.conversationId,
			pagingSessionId: over.pagingSessionId,
			inlineAskFeed: over.inlineAskFeed,
			pagingNewSession: over.pagingNewSession,
			restoredScroll: over.restoredScroll,
			transcript:
				over.transcript ??
				transcriptOf(records, over.hasMore, over.viewEpoch ?? 0),
			gate: null,
			waiting: over.waiting ?? false,
			loadingOlder: over.loadingOlder ?? false,
			olderFailed: over.olderFailed ?? false,
			olderTransportDown: over.olderTransportDown,
			hydrationProven: over.hydrationProven ?? true,
			onLoadOlder: over.onLoadOlder ?? (async () => true),
			containerRef: over.containerRef ?? { current: null },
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
	const containerRef = over.containerRef ?? { current: null };
	let currentRecords = records;
	let currentOver = { ...over, containerRef };
	act(() => root.render(element(currentRecords, currentOver)));
	return {
		container,
		containerRef,
		// The snapshot's commit: same pane, the rows now the owner's and the paint's
		// own claim withdrawn.
		confirm: (next = {}, nextRecords = currentRecords) => {
			currentRecords = nextRecords;
			currentOver = { ...currentOver, ...next };
			act(() => root.render(element(currentRecords, currentOver)));
		},
		unmount: () => {
			rafQueue.length = 0;
			act(() => root.unmount());
			container.remove();
		},
	};
};

const column = (container) =>
	container.querySelector("[data-lo-transcript-content]");

/**
 * A reader `aboveTail` px above the tail, by their own wheel: the input first,
 * then the offset and the `scroll` event it fires. jsdom has no layout, so the
 * 800px range (1600 of content in an 800px pane) is stated on the scroller - a
 * top-down scroller has no offset that means "away from the tail" without one.
 */
const readerLeavesTail = (scroller, aboveTail) => {
	Object.defineProperties(scroller, {
		clientHeight: { configurable: true, value: 800 },
		scrollHeight: { configurable: true, value: 1600 },
	});
	const top = 800 - aboveTail;
	act(() => {
		scroller.dispatchEvent(
			new window.WheelEvent("wheel", { deltaY: -aboveTail, bubbles: true }),
		);
		scroller.scrollTop = top;
		scroller.dispatchEvent(new window.Event("scroll"));
	});
	return top;
};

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

test("only the latest local followup gets room, including across promotion and settlement", (t) => {
	const { container, containerRef, confirm, unmount } = mount(SHORT);
	t.after(unmount);
	const scroller = containerRef.current;
	const content = column(container);
	assert.ok(scroller.classList.contains("pt-6"));
	assert.ok(scroller.classList.contains("flex-col"));
	assert.equal(content.style.minHeight, "", "opening history is not a send");

	// jsdom has no layout. Give the prompt's slot a known offset within
	// the column, independent of both its absolute position and the foot.
	const original = window.Element.prototype.getBoundingClientRect;
	t.mock.method(window.Element.prototype, "getBoundingClientRect", function () {
		const rect = original.call(this);
		if (this === content) return { ...rect, top: -300 };
		if (
			this.hasAttribute("data-lo-transition-phase") &&
			this.querySelector('[data-record-id="mine"]')
		) {
			return { ...rect, top: 80 };
		}
		return rect;
	});
	const mine = userRecord("mine");
	confirm({}, [...SHORT, { ...mine, local: true }]);
	assert.ok(content.style.minHeight.includes("75%"));
	assert.ok(content.style.minHeight.includes("380px"));
	assert.ok(
		content.classList.contains("shrink-0"),
		"long answers can grow past the minimum",
	);
	const minimum = content.style.minHeight;
	const away = readerLeavesTail(scroller, 120);
	const answer = answerRecord("answer:mine");
	confirm({ waiting: true }, [...SHORT, mine, { ...answer, streaming: true }]);
	assert.equal(
		content.style.minHeight,
		minimum,
		"promotion keeps the echo's geometry",
	);
	confirm({ waiting: false }, [...SHORT, mine, answer]);
	assert.equal(
		content.style.minHeight,
		minimum,
		"no late snap for a short answer",
	);
	assert.equal(scroller.scrollTop, away, "the reader was not re-pinned");
	confirm({}, [...SHORT, mine, answer, userRecord("elsewhere")]);
	assert.equal(
		content.style.minHeight,
		"",
		"a different client's turn has no local reserve",
	);
});

test("a retracted busy echo gets room again on same-id retry, not on replay from another client", (t) => {
	const initial = { ...reducer.EMPTY_TRANSCRIPT, ...transcriptOf(SHORT) };
	const pane = mount(initial.records, { transcript: initial, waiting: true });
	t.after(pane.unmount);
	const content = column(pane.container);
	const press = (state) =>
		reducer.appendPendingUser(
			state,
			"retry",
			"Check again",
			[],
			TS + 1,
			[],
			true,
		);
	let state = press(initial);
	pane.confirm({ transcript: state });
	assert.ok(content.style.minHeight.includes("75%"));
	// Edit after a known refusal removes the bubble, but an unchanged
	// resubmission reuses the original admission id.
	state = reducer.removeLocalRecord(state, "retry");
	pane.confirm({ transcript: state });
	assert.equal(content.style.minHeight, "");
	state = press(state);
	pane.confirm({ transcript: state });
	assert.ok(content.style.minHeight.includes("75%"), "same-id retry");
	state = reducer.applyEvent(state, {
		type: "subagent_end",
		job_id: "job",
		status: "completed",
	});
	pane.confirm({ transcript: state });
	assert.ok(content.style.minHeight.includes("75%"));
	const removed = reducer.removeLocalRecord(state, "retry");
	pane.confirm({ transcript: removed });
	pane.confirm({
		transcript: reducer.applyEvent(removed, {
			type: "message_start",
			message: {
				id: "retry",
				role: "user",
				content: [{ type: "text", text: "Check again" }],
			},
		}),
	});
	assert.equal(content.style.minHeight, "");
});

for (const coalesced of [false, true]) {
	test(`a busy send before a known process tail gets room without replaying motion (ack: ${coalesced})`, (t) => {
		const initial = reducer.applyEvent(
			{ ...reducer.EMPTY_TRANSCRIPT, ...transcriptOf(SHORT) },
			{ type: "subagent_end", job_id: "job", status: "completed" },
		);
		const pane = mount(initial.records, { transcript: initial, waiting: true });
		t.after(pane.unmount);
		const content = column(pane.container);
		assert.equal(content.style.minHeight, "");
		let state = reducer.appendPendingUser(
			initial,
			"busy",
			"Continue",
			[],
			TS + 1,
			[],
			true,
		);
		if (coalesced)
			state = reducer.applyEvent(state, {
				type: "message_start",
				message: {
					id: "busy",
					role: "user",
					content: [{ type: "text", text: "Continue" }],
				},
			});
		// Journal ordering can put the press before a process row that has
		// already painted. This is not a new suffix for arrival animations.
		const records = [
			...SHORT,
			state.records[state.index.get("busy")],
			initial.records.at(-1),
		];
		const transcript = { ...state, ...transcriptOf(records) };
		pane.confirm({ transcript });
		assert.ok(content.style.minHeight.includes("75%"));
		assert.equal(content.querySelector(".lo-transcript-arrival-rise"), null);
		pane.confirm({ transcript: { ...transcript, viewEpoch: 1 } });
		assert.equal(content.style.minHeight, "");
	});
}

for (const plan of [false, true]) {
	test(`settled local turn to next echo: no intermediate clamp or reverse frame (plan: ${plan})`, (t) => {
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		t.after(() => {
			act(() => root.unmount());
			rafQueue.length = 0;
			container.remove();
		});
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const containerRef = { current: null };
		let send;
		function Pane({ records, waiting }) {
			send = useScrollToBottom(containerRef, {
				contentKey: "followup",
				activity: activityFingerprint(records),
			}).scrollToBottom;
			return element(records, { containerRef, waiting });
		}
		const render = (records, waiting = false, echo = false) =>
			act(() => {
				if (echo) send("echo");
				root.render(h(Pane, { records, waiting }));
			});
		render(SHORT);
		const region = containerRef.current;
		const content = column(container);
		// An 800px scrollport. The two short turns start 180px apart. Like
		// Blink, clamp on a forced layout read, not on each individual style
		// write: a seamless replacement of the old floor needs no correction.
		const writes = [];
		const clamps = [];
		let y = 0;
		let secondTop = 1580;
		const extent = () => {
			const floor = SEND_FLOOR_PREFIX_PX.exec(content.style.minHeight);
			const height = floor ? Number(floor[1]) + 600 : 1680;
			if (y > height - 800) {
				y = height - 800;
				clamps.push(y);
			}
			return height;
		};
		Object.defineProperties(region, {
			clientHeight: { value: 800 },
			scrollHeight: { get: extent },
			scrollTop: {
				get() {
					extent();
					return y;
				},
				set(value) {
					y = Math.min(value, extent() - 800);
					writes.push(y);
				},
			},
		});
		const rect = window.Element.prototype.getBoundingClientRect;
		t.mock.method(
			window.Element.prototype,
			"getBoundingClientRect",
			function () {
				extent();
				const box = rect.call(this);
				if (this === content) return { ...box, top: -y };
				if (!this.hasAttribute("data-lo-transition-phase")) return box;
				if (this.querySelector('[data-record-id="first"]'))
					return { ...box, top: 1400 - y };
				if (this.querySelector('[data-record-id="second"]'))
					return { ...box, top: secondTop - y };
				return box;
			},
		);
		const first = [
			...SHORT,
			{ ...userRecord("first"), local: true, provisional: true },
		];
		render(first, true, true);
		flushFrames(1);
		now = 700;
		flushFrames(1);
		const history = [...SHORT, userRecord("first")];
		if (plan)
			history.push({
				kind: "tool",
				id: "todo",
				ts: TS,
				toolCallId: "todo",
				toolName: "todo",
				args: { op: "init", items: ["Check"] },
				phase: "done",
				images: [],
			});
		render([...history, answerRecord("answer")]);
		if (plan) assert.ok(container.querySelector("[data-todo-progress]"));
		assert.equal(region.scrollTop, 1200);
		writes.length = 0;
		clamps.length = 0;
		const next = [...history, answerRecord("answer"), userRecord("second")];
		render(
			[
				...next.slice(0, -1),
				{ ...next.at(-1), local: true, provisional: true },
			],
			true,
			true,
		);
		const prompt = container
			.querySelector('[data-record-id="second"]')
			.closest("[data-lo-transition-phase]");
		const sample = () => {
			assert.ok(prompt.isConnected, "confirmation retained the echo");
			assert.ok(content.style.minHeight.includes("75%"));
			assert.equal(
				region.scrollHeight -
					(prompt.getBoundingClientRect().top + region.scrollTop),
				600,
				"three quarters of the scrollport after the prompt",
			);
			return prompt.getBoundingClientRect().top;
		};
		const frames = [sample()];
		for (const at of [700, 760, 820, 1000]) {
			now = at;
			if (at === 760) render(next, true);
			flushFrames(1);
			frames.push(sample());
			if (at === 760 && plan) {
				// Journal order places a previous answer above the already moving
				// echo. Check the commit itself, not just the next flight frame.
				secondTop += 320;
				render([...next.slice(0, -1), answerRecord("late"), next.at(-1)], true);
				assert.equal(sample(), frames.at(-1), "no reverse frame at handoff");
			}
		}
		assert.deepEqual(clamps, [], `writes ${writes}, frames ${frames}`);
		assert.equal(frames[0], 380);
		assert.ok(frames[2] < 380 && frames[2] > 200);
		assert.equal(frames.at(-1), 200);
		assert.deepEqual(
			frames,
			[...frames].sort((a, b) => b - a),
		);
		assert.deepEqual(
			writes,
			[...writes].sort((a, b) => a - b),
		);
		assert.ok(content.style.minHeight.includes("75%"));
	});
}

for (const live of [false, true]) {
	test(`long virtual follow-up keeps every send-floor frame and write stable (live todos: ${live})`, (t) => {
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		t.after(() => {
			act(() => root.unmount());
			rafQueue.length = 0;
			container.remove();
		});
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const containerRef = { current: null };
		let send;
		function Pane({ records, waiting }) {
			send = useScrollToBottom(containerRef, {
				contentKey: "long-live-followup",
				activity: activityFingerprint(records),
			}).scrollToBottom;
			return element(records, { containerRef, waiting });
		}
		const render = (records, waiting = false, echo = false) =>
			act(() => {
				if (echo) send("echo");
				root.render(h(Pane, { records, waiting }));
			});
		render(SHORT);
		const region = containerRef.current;
		const content = column(container);
		const entries = content.querySelector("[data-lo-transcript-entries]");
		const foot = content.querySelector("[data-lo-transcript-foot]");
		const panel = () => container.querySelector("[data-inline-todos]");
		let todoSlot = null;
		let todoKey = null;
		let lateGrowth = 0;
		let lateKey = null;
		const currentTodoSlot = () =>
			[...container.querySelectorAll("[data-lo-entry-key]")].find(
				(slot) => slot.dataset.loEntryKey === todoKey,
			) ?? null;
		const slotHeight = (slot) => {
			const base =
				slot.dataset.loEntryKey === todoKey
					? panel()?.closest("[data-lo-entry-key]") === slot
						? 365
						: 68
					: 68;
			return base + (slot.dataset.loEntryKey === lateKey ? lateGrowth : 0);
		};
		const childHeight = (node) => {
			if (node.hasAttribute("data-lo-transcript-spacer"))
				return Number.parseFloat(node.style.height) || 0;
			if (node.hasAttribute("data-lo-entry-key")) return slotHeight(node);
			return 0;
		};
		const entriesHeight = () =>
			[...entries.children].reduce((sum, node) => sum + childHeight(node), 0);
		const footHeight = () =>
			22 + (panel()?.closest("[data-lo-transcript-foot]") ? 297 : 0);
		const contentHeight = () => {
			const match = SEND_FLOOR_PREFIX_PX.exec(content.style.minHeight);
			if (match) return 270.75 + Number.parseFloat(match[1]);
			return entriesHeight() + footHeight();
		};
		const offsetInEntries = (slot) => {
			let top = 0;
			for (const node of entries.children) {
				if (node === slot) break;
				top += childHeight(node);
			}
			return top;
		};
		let y = 0;
		let recordScroll = false;
		const scrollWrites = [];
		const reversals = [];
		const extent = () => {
			const height = contentHeight() + 40;
			const maximum = Math.max(0, height - 401);
			if (y > maximum) {
				if (recordScroll) reversals.push({ before: y, after: maximum });
				y = maximum;
			}
			return height;
		};
		Object.defineProperties(region, {
			clientHeight: { configurable: true, value: 401 },
			scrollHeight: { configurable: true, get: extent },
			scrollTop: {
				configurable: true,
				get() {
					extent();
					return y;
				},
				set(value) {
					const before = y;
					const maximum = Math.max(0, extent() - 401);
					y = Math.max(0, Math.min(value, maximum));
					if (!recordScroll) return;
					scrollWrites.push(y);
					if (y < before) reversals.push({ before, after: y });
				},
			},
		});
		const box = (top, height) => new window.DOMRect(0, top, 640, height);
		const rect = window.Element.prototype.getBoundingClientRect;
		t.mock.method(
			window.Element.prototype,
			"getBoundingClientRect",
			function () {
				extent();
				if (this === region) return box(0, 401);
				const top = 24 - y;
				if (this === content) return box(top, contentHeight());
				if (this === entries) return box(top, entriesHeight());
				if (this === foot || this.closest("[data-lo-transcript-foot]"))
					return box(top + entriesHeight(), footHeight());
				if (this.hasAttribute("data-lo-transcript-spacer"))
					return box(top + offsetInEntries(this), childHeight(this));
				const slot = this.closest("[data-lo-entry-key]");
				if (slot) {
					const slotTop = top + offsetInEntries(slot);
					const padding = Number.parseFloat(slot.style.paddingTop) || 0;
					return this === slot
						? box(slotTop, slotHeight(slot))
						: box(slotTop + padding, Math.max(0, slotHeight(slot) - padding));
				}
				return rect.call(this);
			},
		);
		const writes = [];
		const frames = [];
		const geometry = () => {
			const prompt = container
				.querySelector('[data-record-id="next"]')
				?.closest("[data-lo-transition-phase]");
			if (!prompt) return null;
			const columnBox = content.getBoundingClientRect();
			const promptBox = prompt.getBoundingClientRect();
			return {
				allocated: columnBox.bottom - promptBox.top,
				minimum: 270.75,
				scrollTop: region.scrollTop,
				minHeight: content.style.minHeight,
			};
		};
		const descriptor = Object.getOwnPropertyDescriptor(
			window.CSSStyleDeclaration.prototype,
			"minHeight",
		);
		assert.ok(descriptor, "the test can observe every reserve write");
		Object.defineProperty(content.style, "minHeight", {
			configurable: true,
			get() {
				return descriptor.get.call(this);
			},
			set(value) {
				descriptor.set.call(this, value);
				writes.push({ value, geometry: geometry() });
			},
		});
		const sample = () => {
			const current = geometry();
			assert.ok(current, "the incoming prompt stays mounted");
			frames.push(current);
		};
		const advance = () => {
			now += 16;
			flushFrames(1);
			// Blink emits scroll after the flight's write; the virtual window
			// re-cuts on that event before the next painted frame.
			act(() => region.dispatchEvent(new window.Event("scroll")));
			flushFrames(1);
			sample();
		};

		const entry = (id, ts, payload) => ({ id, ts, type: "message", payload });
		let state = reducer.applyHistoryPage(reducer.EMPTY_TRANSCRIPT, {
			entries: Array.from({ length: 36 }, (_, index) => [
				entry(`old-user:${index}`, TS / 1000 + index * 4, {
					kind: "message",
					role: "user",
					content: [{ text: `Check section ${index} of the migration notes.` }],
				}),
				entry(`old-answer:${index}`, TS / 1000 + index * 4 + 2, {
					kind: "message",
					role: "assistant",
					content: [
						{
							text: `Section ${index} looks consistent with the previous release.`,
						},
					],
					stop_reason: "stop",
				}),
			]).flat(),
			has_more: false,
			cursor_missing: false,
		});
		let clock = TS + 1000;
		const event = (frame) => {
			state = reducer.applyEvent(state, frame, clock);
			clock += 1000;
		};
		const message = (id, role, text) => ({
			role,
			id,
			content: [{ type: "text", text }],
			tool_calls: [],
		});
		state = reducer.appendPendingUser(
			state,
			"request",
			"Track the release",
			[],
			clock,
		);
		const request = message("request", "user", "Track the release");
		event({ type: "message_start", message: request });
		event({ type: "message_end", message: request });
		if (live) {
			const init = { tool_call_id: "todo-init", tool_name: "todo" };
			event({
				type: "tool_execution_start",
				...init,
				args: { op: "init", items: ["Check", "Ship"] },
				intent: "Planning the release",
			});
			event({
				type: "tool_execution_end",
				...init,
				result: { content: [{ type: "text", text: "Initialized two tasks" }] },
				is_error: false,
			});
			event({
				type: "tool_execution_start",
				tool_call_id: "todo-start",
				tool_name: "todo",
				args: { op: "start", items: ["Check"] },
				intent: "Checking the release",
			});
		} else {
			const answer = message("answer", "assistant", "Everything looks good.");
			event({ type: "message_start", message: answer });
			event({ type: "message_end", message: answer });
		}
		render(state.records, live);
		todoSlot = panel()?.closest("[data-lo-entry-key]") ?? null;
		todoKey = todoSlot?.dataset.loEntryKey ?? null;
		if (live) {
			assert.ok(todoSlot, "the live plan starts in a measured work bar");
			assert.equal(panel()?.closest("[data-lo-transcript-foot]"), null);
			// The plan has already painted in the bar and Chromium has delivered
			// its first resize before the reader moves away and sends again.
			assert.ok(deliverResize([todoSlot, entries]) > 0);
			flushFrames(2);
		}
		act(() => {
			region.scrollTop = Math.max(0, region.scrollHeight - region.clientHeight);
			region.dispatchEvent(new window.Event("scroll"));
		});
		flushFrames();
		assert.equal(
			region.dataset.loDomWindow,
			"on",
			region.dataset.loDomWindowReason,
		);

		// D2 moves Away before the live host changes slots. The outgoing bar can
		// then leave the viewport while its last exact height remains in a spacer.
		act(() => {
			region.dispatchEvent(
				new window.WheelEvent("wheel", { deltaY: -4000, bubbles: true }),
			);
			region.scrollTop = 0;
			region.dispatchEvent(new window.Event("scroll"));
		});
		flushFrames(1);
		if (live) {
			const note = message("note", "assistant", "Still checking");
			event({ type: "message_start", message: note });
			render(state.records, true);
			event({ type: "message_update", delta: " now", message: note });
			render(state.records, true);
			event({ type: "message_end", message: note });
			render(state.records, true);
			assert.ok(
				panel()?.closest("[data-lo-transcript-foot]"),
				"settled prose hands the same live plan to the foot",
			);
			render(state.records, false);
			assert.equal(
				panel(),
				null,
				"the settled frontend withdraws the live card",
			);
			flushFrames(1);
		}
		writes.length = 0;
		frames.length = 0;
		scrollWrites.length = 0;
		reversals.length = 0;
		recordScroll = true;
		state = reducer.appendPendingUser(
			state,
			"next",
			"What changed in the first step?",
			[],
			clock,
		);
		render(state.records, true, true);
		sample();
		for (let frame = 0; frame < 8; frame += 1) {
			advance();
		}

		if (live) {
			let attempts = 0;
			while (!currentTodoSlot() && attempts < 40) {
				advance();
				attempts += 1;
			}
			todoSlot = currentTodoSlot();
			assert.ok(
				todoSlot?.isConnected,
				`the outgoing live bar rejoins the window: key=${todoKey}, y=${y}`,
			);
			assert.ok(deliverResize([todoSlot, entries]) > 0);
			advance();
			// The entries observation replaces the outgoing reserve only after
			// the outgoing slot's exact measurement has committed.
			deliverResize([entries]);
			sample();
			// D2 then delivers one more same-signature line measurement (+22px)
			// before the reserve's next observation. It must not spend a frame
			// between the smaller replacement and that committed correction.
			const lateSlot = [
				...container.querySelectorAll("[data-lo-entry-key]"),
			].find(
				(slot) =>
					slot.dataset.loEntryKey !== "next" &&
					slot.dataset.loEntryKey !== todoKey,
			);
			assert.ok(lateSlot, "a prefix slot is mounted for its measurement");
			lateKey = lateSlot.dataset.loEntryKey;
			lateGrowth = 22;
			assert.ok(deliverResize([lateSlot]) > 0);
			advance();
			deliverResize([entries]);
			sample();
		}
		for (let frame = 0; frame < 45; frame += 1) {
			advance();
		}
		for (const [index, frame] of frames.entries())
			assert.ok(
				frame.allocated >= frame.minimum - 0.2,
				`frame ${index}: ${JSON.stringify(frame)}; writes=${JSON.stringify(writes)}`,
			);
		for (const [index, write] of writes.entries())
			if (write.geometry)
				assert.ok(
					write.geometry.allocated >= write.geometry.minimum - 0.2,
					`write ${index}: ${JSON.stringify(write)}`,
				);
		const prefixes = writes.map((write) =>
			Number.parseFloat(SEND_FLOOR_PREFIX_PX.exec(write.value)?.[1] ?? "0"),
		);
		assert.deepEqual(
			prefixes,
			[...prefixes].sort((a, b) => a - b),
			"the outgoing reserve is never replaced by an intermediate smaller prefix",
		);
		assert.deepEqual(
			reversals,
			[],
			`scroll writes ${scrollWrites.length}; reserve writes ${JSON.stringify(writes.map((write) => write.value))}`,
		);
		assert.deepEqual(
			scrollWrites,
			[...scrollWrites].sort((a, b) => a - b),
			"the follow-up flight never moves backward",
		);
	});
}

test("a send from distant history measures its prompt before the virtual window reaches it", (t) => {
	const history = withEarlierTurns(36);
	const { container, containerRef, confirm, unmount } = mount(history);
	t.after(unmount);
	const region = containerRef.current;
	const content = column(container);
	Object.defineProperties(region, {
		clientHeight: { value: 400 },
		scrollHeight: { value: 5200 },
	});
	const rect = window.Element.prototype.getBoundingClientRect;
	t.mock.method(window.Element.prototype, "getBoundingClientRect", function () {
		const box = rect.call(this);
		if (this === content) return { ...box, top: -region.scrollTop };
		if (this.hasAttribute("data-lo-entry-key"))
			return { ...box, width: 640, height: 68 };
		if (this.hasAttribute("data-lo-transcript-entries"))
			return { ...box, top: -region.scrollTop, height: 5000, width: 640 };
		if (
			this.hasAttribute("data-lo-transition-phase") &&
			this.querySelector('[data-record-id="distant"]')
		)
			return { ...box, top: 5000 - region.scrollTop };
		return box;
	});
	act(() => {
		region.dispatchEvent(
			new window.WheelEvent("wheel", { deltaY: -4000, bubbles: true }),
		);
		region.scrollTop = 100;
		region.dispatchEvent(new window.Event("scroll"));
	});
	flushFrames();
	assert.equal(
		region.dataset.loDomWindow,
		"on",
		region.dataset.loDomWindowReason,
	);
	assert.equal(container.querySelector('[data-record-id="answer:1"]'), null);
	const prompt = userRecord("distant");
	confirm({ waiting: true }, [
		...history,
		{ ...prompt, local: true, provisional: true },
	]);
	assert.ok(
		content.style.minHeight.includes("5000px"),
		content.style.minHeight,
	);
	confirm({}, [...history, prompt, answerRecord("confirmed")]);
	assert.ok(content.style.minHeight.includes("5000px"));
	assert.equal(container.querySelector('[data-record-id="answer:1"]'), null);
	assert.equal(
		region.scrollTop,
		100,
		"the measurement itself doesn't move a reader",
	);
});

for (const cached of [false, true]) {
	test(`a pinned ${cached ? "return" : "send"} follows the measured floor without waiting for a column resize`, (t) => {
		// Model an 800px scrollport, 180px of prompt + short answer and a
		// prefix that grows when a previous turn omitted from paint arrives.
		// The pager sees the natural extent first. A floor write may not get a
		// column observation until the NEXT frame, so never deliver one here.
		let prefix = 1200;
		const proto = window.Element.prototype;
		t.mock.getter(proto, "clientHeight", function () {
			return this.hasAttribute("data-lo-transcript-scroll") ? 800 : 0;
		});
		t.mock.getter(proto, "scrollHeight", function () {
			if (!this.hasAttribute("data-lo-transcript-scroll")) return 0;
			const floor = column(this)?.style.minHeight ?? "";
			const match = SEND_FLOOR_PREFIX_PX.exec(floor);
			return Math.max(prefix + 180, match ? Number(match[1]) + 600 : 0);
		});
		const rect = proto.getBoundingClientRect;
		t.mock.method(proto, "getBoundingClientRect", function () {
			const box = rect.call(this);
			return this.hasAttribute("data-lo-transition-phase") &&
				this.querySelector('[data-record-id="mine"]')
				? { ...box, top: prefix }
				: box;
		});
		const mine = userRecord("mine");
		const reply = answerRecord("reply");
		const pane = cached
			? mount([...SHORT, mine, reply], {
					stale: true,
					restoredScroll: { pinned: true, sentPrompt: mine.id },
				})
			: mount(SHORT);
		t.after(pane.unmount);
		if (!cached) pane.confirm({}, [...SHORT, { ...mine, local: true }]);
		const region = pane.containerRef.current;
		const promptY = () => prefix - region.scrollTop;
		assert.equal(promptY(), 200, "first commit");

		prefix += 320;
		pane.confirm({ stale: false, restoredScroll: null }, [
			...SHORT,
			answerRecord("late"),
			mine,
			reply,
		]);
		assert.equal(promptY(), 200, "history handoff");
		const entries = region.querySelector("[data-lo-transcript-entries]");
		prefix += 140;
		deliverResize([entries]);
		assert.equal(promptY(), 200, "same delivery as a prefix reflow");
		act(() => {
			region.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -120 }));
			region.scrollTop -= 120;
			region.dispatchEvent(new window.Event("scroll"));
		});
		const away = region.scrollTop;
		prefix += 90;
		deliverResize([entries]);
		assert.equal(region.scrollTop, away, "a real reader departure wins");
	});
}

test("a switch back restores the local followup's room through paint and live confirmation", (t) => {
	__resetPaintCache();
	t.after(__resetPaintCache);
	const pagingSessionId = "local-followup";
	const pane = { pagingSessionId, conversationId: pagingSessionId };
	const live = { ...pane, frontend: { session_id: pagingSessionId } };
	const mine = userRecord("mine");
	const settled = [...SHORT, mine, answerRecord("short-reply")];
	const first = mount(SHORT, live);
	first.confirm({}, [...SHORT, { ...mine, local: true }]);
	first.confirm({}, settled);
	const minimum = column(first.container).style.minHeight;
	assert.ok(minimum.includes("75%"));
	// As in the session hook, save the paint after the pane's layout cleanup.
	first.unmount();
	writePaint(pagingSessionId, { transcript: transcriptOf(settled) });
	const paint = readPaint(pagingSessionId);
	const revisit = () =>
		mount(paint.transcript.records, {
			...pane,
			stale: true,
			paintComplete: paint.complete,
			restoredScroll: paint.scroll,
		});
	const returned = revisit();
	const content = column(returned.container);
	assert.equal(content.style.minHeight, minimum, "restore on the cached frame");
	assert.ok(content.classList.contains("shrink-0"));
	returned.confirm({ ...live, stale: false, restoredScroll: null }, settled);
	assert.equal(content.style.minHeight, minimum, "keep it on confirmation");
	assert.equal(content.querySelector(".lo-transcript-arrival-rise"), null);
	returned.unmount();

	// The snapshot can name the session and deliver another client's turn
	// together. Those rows are seeded as known, not normal tail arrivals.
	const superseded = revisit();
	t.after(superseded.unmount);
	const again = column(superseded.container);
	assert.equal(again.style.minHeight, minimum);
	superseded.confirm({ ...live, stale: false, restoredScroll: null }, [
		...settled,
		userRecord("elsewhere"),
	]);
	assert.equal(again.style.minHeight, "");
	assert.equal(again.classList.contains("shrink-0"), false);
});

for (const receiptFirst of [false, true]) {
	test(`same-text Other: ${receiptFirst ? "receipt" : "acceptance"} first projects a separate send once`, (t) => {
		const sessionId = "same-text";
		const question = { id: "q", question: "Next?", secret: false, options: [] };
		const request = {
			...heavyToolRecord("tool:ask", 0),
			toolName: "ask",
			queuedAskId: "repeat",
			args: { questions: [question] },
		};
		const actual = { ...userRecord("actual"), ts: TS + 2 };
		const prior = [...SHORT, request, actual];
		const receipt = {
			kind: "ask_response",
			id: "ask-response-repeat",
			ts: TS + 3,
			askId: request.queuedAskId,
			status: "answered",
			questions: [question],
			answers: { q: [actual.text] },
			secretLost: false,
		};
		const sent = {
			sessionId,
			askId: receipt.askId,
			createdAt: TS + 1,
			viewEpoch: 0,
		};
		const feed = (target) => ({
			inlineAskFeed: { sessionId, items: [], sent: target },
		});
		const { container, confirm, unmount } = mount(prior, {
			pagingSessionId: sessionId,
			conversationId: sessionId,
			frontend: { session_id: sessionId },
		});
		t.after(unmount);
		const stream = [
			...prior,
			receipt,
			{ ...answerRecord("next"), streaming: true },
		];
		const replies = () => container.querySelectorAll("[data-ask-reply]");
		const room = () => column(container).style.minHeight;
		if (receiptFirst) {
			confirm({}, stream);
			for (const mismatch of [
				{ sessionId: "other" },
				{ viewEpoch: 2 },
				{ createdAt: TS + 4 },
				{ askId: "earlier" },
			]) {
				confirm(feed({ ...sent, ...mismatch }));
				assert.equal(replies().length, 0);
				assert.equal(room(), "");
			}
			confirm(feed(sent));
		} else {
			confirm(feed(sent));
			assert.equal(replies().length, 0);
			assert.equal(room(), "");
			confirm({}, stream);
		}
		for (const records of [stream, [...stream]]) {
			confirm({}, records);
			assert.equal(replies().length, 1);
			assert.ok(room().includes("75%"));
			assert.ok(container.querySelector('[data-record-id="actual"]'));
		}
		confirm({}, [...stream, userRecord("newer")]);
		assert.equal(replies().length, 1);
		assert.equal(room(), "");
		confirm({}, prior);
		assert.equal(replies().length, 0);
		assert.equal(room(), "");
	});

	test(`typed Ask room: ${receiptFirst ? "receipt" : "acceptance"} first, then stream, revisit and supersede`, (t) => {
		__resetPaintCache();
		t.after(__resetPaintCache);
		const sessionId = "ask-turn";
		const pane = {
			pagingSessionId: sessionId,
			conversationId: sessionId,
			frontend: { session_id: sessionId },
		};
		const question = { id: "q", question: "Next?", secret: false, options: [] };
		const reply = {
			kind: "ask_response",
			id: "ask-response-later",
			ts: 200,
			askId: "later",
			status: "answered",
			questions: [question],
			answers: { q: ["Export the result."] },
			secretLost: false,
		};
		const sent = {
			sessionId,
			askId: reply.askId,
			createdAt: reply.ts - 1,
			viewEpoch: 0,
		};
		const feed = (target) => ({
			inlineAskFeed: { sessionId, items: [], sent: target },
		});
		const first = mount(SHORT, pane);
		const content = column(first.container);
		const delivered = [...SHORT, reply];
		const stream = [...delivered, { ...answerRecord("next"), streaming: true }];
		if (receiptFirst) {
			first.confirm({}, stream);
			const tick = { ...stream.at(-1), text: "Working on it" };
			first.confirm({}, [...delivered, tick]);
			for (const mismatch of [
				{ sessionId: "other" },
				{ viewEpoch: 2 },
				{ createdAt: 300 },
				{ askId: "earlier" },
			]) {
				first.confirm(feed({ ...sent, ...mismatch }));
				assert.equal(content.style.minHeight, "", "foreign or old send");
			}
			first.confirm(feed(sent));
		} else {
			first.confirm(feed(sent));
			assert.equal(content.style.minHeight, "", "not the original request");
			first.confirm({}, delivered);
		}
		assert.ok(content.style.minHeight.includes("75%"));
		const away = readerLeavesTail(first.containerRef.current, 100);
		first.confirm({}, stream);
		const settled = [...delivered, answerRecord("next")];
		first.confirm({}, settled);
		assert.ok(content.style.minHeight.includes("75%"));
		assert.equal(first.containerRef.current.scrollTop, away);
		first.unmount();
		writePaint(sessionId, { transcript: transcriptOf(settled) });
		const paint = readPaint(sessionId);
		assert.equal(paint.scroll.sentPrompt, reply.id);
		const returned = mount(paint.transcript.records, {
			...pane,
			stale: true,
			paintComplete: paint.complete,
			restoredScroll: paint.scroll,
		});
		t.after(returned.unmount);
		assert.ok(column(returned.container).style.minHeight.includes("75%"));
		returned.confirm({ stale: false, restoredScroll: null }, settled);
		assert.ok(column(returned.container).style.minHeight.includes("75%"));
		returned.confirm(feed(sent), [...settled, userRecord("another-client")]);
		assert.equal(column(returned.container).style.minHeight, "");
		const cold = mount(settled, pane);
		t.after(cold.unmount);
		assert.equal(column(cold.container).style.minHeight, "", "cold replay");
	});
}

test("send room is not seeded by cached rows or retained on retraction or clear", (t) => {
	const echo = { ...userRecord("echo"), local: true };
	const cached = [...SHORT, echo];
	const { container, confirm, unmount } = mount(cached, { stale: true });
	t.after(unmount);
	const room = () => column(container)?.style.minHeight;
	assert.equal(room(), "");
	confirm({ stale: false, frontend: { session_id: "history" } }, cached);
	assert.equal(room(), "");
	const sent = [...cached, { ...echo, id: "new" }];
	confirm({}, sent);
	assert.ok(room());
	confirm({}, cached);
	assert.equal(room(), "");
	const next = [...cached, { ...echo, id: "newer" }];
	confirm({}, next);
	assert.ok(room());
	confirm({ viewEpoch: 1 }, next);
	assert.equal(room(), "");
});

test("a stale pane holding an incomplete paint does not top-anchor", () => {
	const { container, unmount } = mount(SHORT, {
		stale: true,
		paintComplete: false,
	});
	const tokens = tokensOf(container);
	assert.equal(
		tokens.has("mt-auto"),
		true,
		`a cached fragment must sit bottom-packed with mt-auto, where the taller page will leave it: got \`${column(container)?.className}\``,
	);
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
	assert.equal(
		tokensOf(container).has("mt-auto"),
		false,
		"a genuinely short conversation is top-aligned and a complete paint has no taller page to land",
	);
	confirm({ stale: false });
	assert.equal(
		tokensOf(container).has("mt-auto"),
		false,
		"metadata did not replace the complete paint",
	);
});

test("a complete short conversation keeps the top anchor even while the paging slot settles", (t) => {
	const { container, confirm, unmount } = mount(SHORT);
	t.after(unmount);
	assert.equal(
		tokensOf(container).has("mt-auto"),
		false,
		"the ordinary short conversation has neither a cache claim nor missing history",
	);
	confirm({ loadingOlder: true });
	assert.equal(
		tokensOf(container).has("mt-auto"),
		false,
		"loading chrome does not change coverage",
	);
});

test("a hydrated transcript stays bottom-packed when it shrinks to a paged tail", (t) => {
	const full = withEarlierTurns(20);
	const { container, confirm, unmount } = mount(full);
	t.after(unmount);
	assert.equal(
		tokensOf(container).has("mt-auto"),
		false,
		"full history has top alignment",
	);
	assert.ok(container.querySelector('[data-record-id="old-user:0"]'));
	confirm({ hasMore: true }, SHORT);
	assert.equal(container.querySelector('[data-record-id="old-user:0"]'), null);
	assert.match(column(container).textContent, LOAD_EARLIER);
	assert.equal(
		tokensOf(container).has("mt-auto"),
		true,
		"a fresh page with older durable history is a tail, not a short conversation",
	);
});

test("a local render window is still a tail even when the durable cursor is exhausted", (t) => {
	const { container, unmount } = mount(withEarlierTurns(40));
	t.after(unmount);
	assert.equal(container.querySelector('[data-record-id="old-user:0"]'), null);
	assert.match(column(container).textContent, LOAD_EARLIER);
	assert.equal(tokensOf(container).has("mt-auto"), true);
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
	assert.equal(tokensOf(container).has("mt-auto"), true);
	assert.deepEqual(tokensOf(container), before);
});

test("a default false cursor cannot top-anchor an unproven live tail", (t) => {
	const { container, confirm, unmount } = mount(SHORT, {
		hydrationProven: false,
	});
	t.after(unmount);
	assert.doesNotMatch(column(container).textContent, HISTORY_START);
	assert.equal(tokensOf(container).has("mt-auto"), true);
	confirm({ hydrationProven: true });
	assert.doesNotMatch(column(container).textContent, HISTORY_START);
	assert.equal(
		tokensOf(container).has("mt-auto"),
		false,
		"the proven complete conversation can top-anchor",
	);
});

test("a stale caller with no cached paint behind it keeps the top anchor", () => {
	const { container, unmount } = mount(SHORT, { stale: true });
	assert.equal(
		tokensOf(container).has("mt-auto"),
		false,
		"a pane with no cache entry has no fragment to bottom-pack",
	);
	unmount();
});

test("hydration only drops mt-auto when it proves there is no older history", (t) => {
	const { container, unmount, confirm } = mount(SHORT, {
		stale: true,
		paintComplete: false,
	});
	t.after(unmount);
	const before = tokensOf(container);
	assert.equal(before.has("mt-auto"), true, "fragment: bottom-packed");
	confirm({ stale: false, paintComplete: null, hasMore: true });
	assert.deepEqual(
		tokensOf(container),
		before,
		"the first usable page is still a tail",
	);
	confirm({ stale: false, paintComplete: null, hasMore: false });
	const after = tokensOf(container);
	assert.equal(
		after.has("mt-auto"),
		false,
		"the page has landed: the column top-anchors again",
	);
	const added = [...after].filter((token) => !before.has(token));
	const removed = [...before].filter((token) => !after.has(token));
	assert.deepEqual(
		{ added, removed },
		{ added: [], removed: ["mt-auto"] },
		"the ONE token that moves between the stale frame and the reconciled one is mt-auto - any other difference would be a second layout change riding along",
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
		tokensOf(container).has("mt-auto"),
		true,
		`the column that paints this suffix must be bottom-packed: got \`${column(container)?.className}\``,
	);
	unmount();
});

test("reconnect frontend:null -> same session_id preserves widened window while switch A->B and /clear reset synchronously", (t) => {
	// Disable DOM virtualization in this jsdom test (which has no layout engine to
	// match mocked scrollHeight against estimated slot heights) so DOM presence
	// reflects CanonicalTranscript's exact `windowSize` slice.
	window.localStorage.setItem("canonicalTranscriptDomWindow", "off");
	t.after(() => window.localStorage.removeItem("canonicalTranscriptDomWindow"));

	// 120 rows = 60 turns, so initial WINDOW (60) hides turn 0 (`old-user:0`).
	const sessionA = withEarlierTurns(59);
	const sessionB = Array.from({ length: 50 }, (_, i) => [
		userRecord(`b-user:${i}`),
		answerRecord(`b-answer:${i}`),
	]).flat();
	const { container, containerRef, confirm, unmount } = mount(sessionA, {
		frontend: { session_id: "session-a" },
		pagingSessionId: "session-a",
	});
	t.after(unmount);
	assert.equal(
		container.querySelector('[data-record-id="old-user:0"]'),
		null,
		"initial window hides rows beyond WINDOW (60)",
	);

	// Widen the window via the real Load earlier messages button.
	const scroller = containerRef.current;
	assert.ok(scroller, "scroller ref attached");
	Object.defineProperties(scroller, {
		clientHeight: { configurable: true, value: 800 },
		scrollHeight: { configurable: true, value: 1600 },
		// The history wall of a top-down scroller: the oldest edge is offset 0.
		scrollTop: { configurable: true, writable: true, value: 0 },
	});
	const loadButton = Array.from(container.querySelectorAll("button")).find(
		(b) => LOAD_EARLIER.test(b.textContent ?? ""),
	);
	assert.ok(loadButton, "Load earlier messages control renders");
	act(() => loadButton.click());
	flushFrames(6);
	assert.ok(
		container.querySelector('[data-record-id="old-user:0"]'),
		"after widening, the oldest turn is visible",
	);

	// Reconnect gap flips frontend to null and then restores the same session_id.
	confirm({ frontend: null, status: "connecting" });
	assert.ok(
		container.querySelector('[data-record-id="old-user:0"]'),
		"reconnect gap (frontend: null) must not unload windowSize back to WINDOW",
	);
	confirm({ frontend: { session_id: "session-a" }, status: "live" });
	assert.ok(
		container.querySelector('[data-record-id="old-user:0"]'),
		"reconnect snapshot for the same session keeps all widened turns mounted",
	);

	// Genuine conversation switch A -> B synchronously resets windowSize to WINDOW.
	// Back on the tail first: 1600 - 800.
	scroller.scrollTop = 800;
	confirm(
		{
			frontend: { session_id: "session-b" },
			pagingSessionId: "session-b",
		},
		sessionB,
	);
	assert.equal(
		container.querySelector('[data-record-id="b-user:0"]'),
		null,
		"genuine switch A -> B re-windows synchronously to WINDOW (60)",
	);
	assert.equal(
		container.querySelector('[data-record-id="b-user:19"]'),
		null,
		"row 38 (just older than WINDOW=60) is excluded",
	);
	assert.ok(
		container.querySelector('[data-record-id="b-user:20"]'),
		"row 40 (first row inside WINDOW=60) is mounted",
	);
	assert.ok(
		container.querySelector('[data-record-id="b-answer:49"]'),
		"newest rows of session B are mounted",
	);

	// Widen session B, then simulate /clear (viewEpoch 0 -> 1).
	scroller.scrollTop = 0;
	const loadB = Array.from(container.querySelectorAll("button")).find((b) =>
		LOAD_EARLIER.test(b.textContent ?? ""),
	);
	assert.ok(loadB);
	act(() => loadB.click());
	flushFrames(6);
	assert.ok(
		container.querySelector('[data-record-id="b-user:0"]'),
		"session B widened",
	);
	confirm({ viewEpoch: 1 }, sessionB);
	assert.equal(
		container.querySelector('[data-record-id="b-user:0"]'),
		null,
		"/clear (viewEpoch bump) resets windowSize cleanly to WINDOW",
	);
});

test("live-tail growth and in-window expansion keep earlier turns mounted without swallowing loadOlder prepends", (t) => {
	// Start with 10 visible turns (20 rows, well within WINDOW 60).
	const initial = Array.from({ length: 10 }, (_, i) => [
		userRecord(`turn-u:${i}`),
		answerRecord(`turn-a:${i}`),
	]).flat();
	const { container, confirm, unmount } = mount(initial, {
		frontend: { session_id: "live-session" },
		pagingSessionId: "live-session",
	});
	t.after(unmount);
	assert.ok(container.querySelector('[data-record-id="turn-u:0"]'));

	// Append a heavy 70-row live turn (user + 68 tools + answer) at the tail,
	// pushing total past WINDOW (60) to 90 rows, then settle it.
	const heavyTurn = [
		userRecord("heavy-user"),
		...Array.from({ length: 68 }, (_, i) =>
			heavyToolRecord(`heavy-t:${i}`, 32),
		),
		answerRecord("heavy-answer"),
	];
	confirm({ waiting: true }, [...initial, ...heavyTurn]);
	assert.ok(
		container.querySelector('[data-record-id="turn-u:0"]'),
		"live-tail appends must not evict earlier visible turns",
	);
	confirm({ waiting: false }, [...initial, ...heavyTurn]);
	assert.ok(
		container.querySelector('[data-record-id="turn-u:0"]'),
		"settling and collapsing the heavy turn keeps earlier visible turns mounted",
	);

	// In-window span expansion inserts 50 rows AFTER the oldest mounted row.
	const expanded = [
		initial[0],
		...Array.from({ length: 50 }, (_, i) => heavyToolRecord(`span-t:${i}`, 16)),
		...initial.slice(1),
		...heavyTurn,
	];
	confirm({}, expanded);
	assert.ok(
		container.querySelector('[data-record-id="turn-u:0"]'),
		"in-window span expansion retains the oldest mounted turn",
	);

	// A durable loadOlder prepend inserts 80 older rows BEFORE `turn-u:0`.
	// Those prepended rows must land in `hidden` (not be swallowed by tail retention).
	const olderPage = Array.from({ length: 40 }, (_, i) => [
		userRecord(`prep-u:${i}`),
		answerRecord(`prep-a:${i}`),
	]).flat();
	confirm({}, [...olderPage, ...expanded]);
	assert.ok(
		container.querySelector('[data-record-id="turn-u:0"]'),
		"previously mounted anchor row stays mounted",
	);
	assert.equal(
		container.querySelector('[data-record-id="prep-u:0"]'),
		null,
		"loadOlder prepends before the mounted anchor land in hidden instead of being swallowed",
	);
	assert.match(column(container).textContent, LOAD_EARLIER);
});

test("pagingNewSession backfills once older history exists while restoredScroll.pinned=false stays skipped", (t) => {
	let newChatLoads = 0;
	const newChat = mount(SHORT, {
		frontend: { session_id: "draft-promoted" },
		pagingSessionId: "draft-promoted",
		pagingNewSession: true,
		hasMore: true,
		onLoadOlder: async () => {
			newChatLoads += 1;
			return true;
		},
	});
	t.after(newChat.unmount);
	const scroller = newChat.containerRef.current;
	Object.defineProperties(scroller, {
		clientHeight: { configurable: true, value: 800 },
		scrollHeight: { configurable: true, value: 400 },
		scrollTop: { configurable: true, writable: true, value: 0 },
	});
	newChat.confirm({ hasMore: true });
	flushFrames(4);
	assert.equal(
		newChatLoads,
		1,
		"a chat created in this window still backfills once older history exists",
	);

	let restoredLoads = 0;
	const restored = mount(SHORT, {
		frontend: { session_id: "restored-session" },
		pagingSessionId: "restored-session",
		restoredScroll: { pinned: false, id: "user:1", offsetPx: 40 },
		hasMore: true,
		onLoadOlder: async () => {
			restoredLoads += 1;
			return true;
		},
	});
	t.after(restored.unmount);
	Object.defineProperties(restored.containerRef.current, {
		clientHeight: { configurable: true, value: 800 },
		scrollHeight: { configurable: true, value: 400 },
		scrollTop: { configurable: true, writable: true, value: 0 },
	});
	restored.confirm({ hasMore: true });
	flushFrames(4);
	assert.equal(
		restoredLoads,
		0,
		"restoredScroll.pinned === false skips automatic backfill",
	);
});

test("M4: tail appends past WINDOW run collapsePlan once per append without a truncated Pass 1", (t) => {
	window.localStorage.setItem("canonicalTranscriptDomWindow", "off");
	t.after(() => window.localStorage.removeItem("canonicalTranscriptDomWindow"));

	// Start at exactly WINDOW (60) rows so every subsequent 2-row turn grows the
	// retained live-tail window synchronously during render.
	let records = Array.from({ length: 30 }, (_, i) => [
		userRecord(`m4-u:${i}`),
		answerRecord(`m4-a:${i}`),
	]).flat();
	const { container, confirm, unmount } = mount(records, {
		frontend: { session_id: "m4-session" },
		pagingSessionId: "m4-session",
	});
	t.after(unmount);
	assert.ok(container.querySelector('[data-record-id="m4-u:0"]'));

	let planStarts = 0;
	const origMark = globalThis.performance.mark.bind(globalThis.performance);
	t.mock.method(globalThis.performance, "mark", (name, ...rest) => {
		if (name === "lop:transcript:plan:start") planStarts += 1;
		return origMark(name, ...rest);
	});

	for (let turn = 30; turn < 34; turn += 1) {
		const before = planStarts;
		records = [
			...records,
			userRecord(`m4-u:${turn}`),
			answerRecord(`m4-a:${turn}`),
		];
		confirm({}, records);
		assert.equal(
			planStarts - before,
			1,
			`appending turn ${turn} past WINDOW must run collapsePlan once (no truncated Pass 1)`,
		);
		assert.ok(
			container.querySelector('[data-record-id="m4-u:0"]'),
			`oldest mounted row stays visible after appending turn ${turn}`,
		);
	}
});

test("m1: A -> explicit New chat -> A resets windowSize while reconnect gaps stay sticky", (t) => {
	window.localStorage.setItem("canonicalTranscriptDomWindow", "off");
	t.after(() => window.localStorage.removeItem("canonicalTranscriptDomWindow"));

	const sessionA = withEarlierTurns(59);
	const { container, containerRef, confirm, unmount } = mount(sessionA, {
		frontend: { session_id: "session-a" },
		pagingSessionId: "session-a",
	});
	t.after(unmount);
	const scroller = containerRef.current;
	Object.defineProperties(scroller, {
		clientHeight: { configurable: true, value: 800 },
		scrollHeight: { configurable: true, value: 1600 },
		// The history wall of a top-down scroller: the oldest edge is offset 0.
		scrollTop: { configurable: true, writable: true, value: 0 },
	});
	const loadButton = Array.from(container.querySelectorAll("button")).find(
		(b) => LOAD_EARLIER.test(b.textContent ?? ""),
	);
	assert.ok(loadButton);
	act(() => loadButton.click());
	flushFrames(6);
	assert.ok(
		container.querySelector('[data-record-id="old-user:0"]'),
		"session A widened",
	);

	// Reconnect gap with non-null pagingSessionId keeps widened window.
	confirm({
		frontend: null,
		pagingSessionId: "session-a",
		status: "connecting",
	});
	assert.ok(container.querySelector('[data-record-id="old-user:0"]'));
	// Reconnect gap when pagingSessionId is omitted (undefined) also stays sticky.
	confirm({ frontend: null, pagingSessionId: undefined, status: "connecting" });
	assert.ok(container.querySelector('[data-record-id="old-user:0"]'));
	confirm({
		frontend: { session_id: "session-a" },
		pagingSessionId: "session-a",
		status: "live",
	});
	assert.ok(container.querySelector('[data-record-id="old-user:0"]'));

	// Explicit navigation to New chat (`pagingSessionId: null`, `frontend: null`)
	// clears sticky identity so returning to session A starts fresh at WINDOW (60).
	confirm({ frontend: null, pagingSessionId: null, status: "idle" }, []);
	confirm(
		{
			frontend: { session_id: "session-a" },
			pagingSessionId: "session-a",
			status: "live",
		},
		sessionA,
	);
	assert.equal(
		container.querySelector('[data-record-id="old-user:0"]'),
		null,
		"A -> New chat -> A resets windowSize back to WINDOW (60)",
	);
});

test("a send that expands the history reserve commits the corrected floor before resize delivery", (t) => {
	const { container, containerRef, confirm, unmount } = mount(SHORT);
	t.after(unmount);
	const content = column(container);
	const entries = content.querySelector("[data-lo-transcript-entries]");
	const slot = content.querySelector("[data-lo-older-history-slot]");
	const sent = () => entries.querySelector('[data-record-id="mine"]');
	const reserve = () => (slot.classList.contains("hidden") ? 0 : 44);
	Object.defineProperty(slot, "offsetHeight", { get: reserve });
	Object.defineProperties(containerRef.current, {
		clientHeight: { value: 800 },
		scrollHeight: { get: () => (sent() ? 850 : 500) + reserve() },
	});
	const original = window.Element.prototype.getBoundingClientRect;
	t.mock.method(window.Element.prototype, "getBoundingClientRect", function () {
		const rect = original.call(this);
		if (this === content) return { ...rect, top: 0 };
		if (this === entries) return { ...rect, bottom: 850 + reserve() };
		if (
			this.hasAttribute("data-lo-transition-phase") &&
			this.contains(sent())
		) {
			return { ...rect, top: 750 + reserve() };
		}
		return rect;
	});
	assert.ok(deliverResize([content]) > 0);
	assert.equal(
		reserve(),
		0,
		"the pre-send transcript fits without the reserve",
	);

	confirm({}, [...SHORT, { ...userRecord("mine"), local: true }]);
	assert.equal(reserve(), 44, "the new row makes the history reserve expand");
	// The column is itself observed by the pager. Correcting its floor in the
	// slot's resize callback would make that shallower observation undeliverable.
	assert.equal(content.style.minHeight, "calc(75% + 794px)");
	assert.ok(deliverResize([slot, entries]) > 0);
	assert.equal(content.style.minHeight, "calc(75% + 794px)");
});

test("a send-floor resize callback syncs the minimum in its delivery and stays connected without a loop (round 1 L6)", async (t) => {
	const { container, confirm, unmount } = mount(SHORT);
	t.after(unmount);
	const content = column(container);
	const entries = content.querySelector("[data-lo-transcript-entries]");
	let promptTop = 80;
	const original = window.Element.prototype.getBoundingClientRect;
	t.mock.method(window.Element.prototype, "getBoundingClientRect", function () {
		const rect = original.call(this);
		if (this === content) return { ...rect, top: -300 };
		if (
			this.hasAttribute("data-lo-transition-phase") &&
			this.querySelector('[data-record-id="mine"]')
		)
			return { ...rect, top: promptTop };
		return rect;
	});
	const mine = userRecord("mine");
	confirm({}, [...SHORT, { ...mine, local: true }]);
	assert.equal(content.style.minHeight, "calc(75% + 380px)");
	// Rows ABOVE the prompt grow (another turn's delta): the box resizes with no
	// prop change, so only the entries ResizeObserver can react. On the base
	// tree #2804 deferred that callback to requestAnimationFrame, leaving the
	// floor at 380px for the frame that paints - the prompt sits one frame lower
	// and returns (form 1).
	promptTop = 120;
	assert.ok(
		deliverResize([entries]) > 0,
		"the entries observation is attached",
	);
	assert.equal(
		content.style.minHeight,
		"calc(75% + 420px)",
		"the floor is re-synced synchronously in the observer delivery - no rAF/flush",
	);
	// The observer stays connected across writes (no disconnect + microtask
	// re-observe churn), so subsequent growth is still observed without looping.
	await Promise.resolve();
	await Promise.resolve();
	const afterWrite = observeCalls;
	assert.ok(
		deliverResize([entries]) > 0,
		"observer remains connected after the write",
	);
	assert.equal(
		observeCalls,
		afterWrite,
		"an unchanged delivery does not re-observe",
	);
	assert.equal(content.style.minHeight, "calc(75% + 420px)");
});

test("a sentPrompt outside the rendered slot window and in-frame floor writes never disconnect or re-observe (Phase 7 RO loop fix)", async (t) => {
	// Real-world reproduction of the 120 Hz ResizeObserver storm: the newest user
	// prompt (`mine`) is still in `shownRecords` (so `retainedSentPrompt` keeps
	// `sentPrompt = "mine"`), while a live turn (`waiting: true`) with >
	// WINDOW + WINDOW_ALIGN_MAX_EXTRA (360) trailing records pushes `mine`
	// outside the rendered window (`previousSlotPlan.current.byRecordId` has
	// `!slot`). On the buggy tree, `!slot` unconditionally returned `true` and
	// called `observer.disconnect(); queueMicrotask(arm)`, looping at 120 Hz forever.
	const tailAfterPrompt = [
		...Array.from({ length: 369 }, (_, index) =>
			heavyToolRecord(`tail-after-mine:${index}`, 4),
		),
		{ ...answerRecord("tail-live"), text: "working", streaming: true },
	];
	const longRecords = [
		...SHORT,
		{ ...userRecord("mine"), local: true },
		...tailAfterPrompt,
	];
	const { container, confirm, unmount } = mount(longRecords, {
		waiting: true,
		restoredScroll: {
			sentPrompt: "mine",
			pinned: true,
		},
	});
	t.after(unmount);
	const content = column(container);
	const entries = content.querySelector("[data-lo-transcript-entries]");
	assert.equal(
		Boolean(container.querySelector('[data-record-id="mine"]')),
		false,
		"sentPrompt is outside the rendered window (!slot)",
	);
	assert.equal(content.style.minHeight, "");

	const beforeAbsentDeliveries = observeCalls;
	for (let i = 0; i < 5; i += 1) {
		assert.ok(
			deliverResize([entries]) > 0,
			"send-floor observer stays attached",
		);
		await Promise.resolve();
		await Promise.resolve();
	}
	assert.equal(
		observeCalls,
		beforeAbsentDeliveries,
		"missing sentPrompt slot must never disconnect or re-call observe() on delivery",
	);
	assert.equal(content.style.minHeight, "");

	// Even when the sent prompt IS in-window and prefix growth updates minHeight,
	// the observer stays attached without disconnect/queueMicrotask re-arming.
	let promptTop = 80;
	const original = window.Element.prototype.getBoundingClientRect;
	t.mock.method(window.Element.prototype, "getBoundingClientRect", function () {
		const rect = original.call(this);
		if (this === content) return { ...rect, top: -300 };
		if (
			this.hasAttribute("data-lo-transition-phase") &&
			this.querySelector('[data-record-id="mine-in-window"]')
		)
			return { ...rect, top: promptTop };
		return rect;
	});
	const mineInWindow = userRecord("mine-in-window");
	confirm({ restoredScroll: undefined }, [
		...SHORT,
		{ ...mineInWindow, local: true },
	]);
	assert.equal(content.style.minHeight, "calc(75% + 380px)");

	const beforeWrite = observeCalls;
	promptTop = 120;
	assert.ok(deliverResize([entries]) > 0);
	assert.equal(
		content.style.minHeight,
		"calc(75% + 420px)",
		"in-frame synchronous update preserved",
	);
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(
		observeCalls,
		beforeWrite,
		"floor write must not disconnect and re-observe via microtask",
	);

	// Subsequent prefix growth still updates synchronously on the same observer.
	promptTop = 160;
	assert.ok(deliverResize([entries]) > 0);
	assert.equal(content.style.minHeight, "calc(75% + 460px)");
	assert.equal(observeCalls, beforeWrite);
});

test("subpixel and negative top offsets short-circuit against CSSOM-serialized minHeight read-back without redundant writes", (t) => {
	const { container, confirm, unmount } = mount(SHORT);
	t.after(unmount);
	const content = column(container);
	const entries = content.querySelector("[data-lo-transcript-entries]");
	let promptTop = 132.328125;
	const original = window.Element.prototype.getBoundingClientRect;
	t.mock.method(window.Element.prototype, "getBoundingClientRect", function () {
		const rect = original.call(this);
		if (this === content) return { ...rect, top: 0 };
		if (
			this.hasAttribute("data-lo-transition-phase") &&
			this.querySelector('[data-record-id="mine-subpixel"]')
		)
			return { ...rect, top: promptTop };
		return rect;
	});

	// Emulate Blink's CSSOM serialization: 1/64 px fractional values round to 3
	// decimal places (`132.328125` -> `132.328px`) and negative offsets normalize
	// `calc(75% + -10px)` -> `calc(75% - 10px)`.
	const writes = [];
	let stored = "";
	Object.defineProperty(content.style, "minHeight", {
		configurable: true,
		get: () => stored,
		set: (value) => {
			writes.push(value);
			if (value === "calc(75% + 132.328125px)") {
				stored = "calc(75% + 132.328px)";
			} else if (value === "calc(75% + -10px)") {
				stored = "calc(75% - 10px)";
			} else {
				stored = value;
			}
		},
	});

	confirm({}, [...SHORT, { ...userRecord("mine-subpixel"), local: true }]);
	assert.equal(content.style.minHeight, "calc(75% + 132.328px)");
	const writesAfterMount = writes.length;

	// Repeated RO deliveries with identical subpixel `top` write nothing.
	for (let i = 0; i < 5; i += 1) {
		assert.ok(deliverResize([entries]) > 0);
	}
	assert.equal(
		writes.length,
		writesAfterMount,
		"Blink subpixel rounding must not trigger redundant minHeight writes",
	);

	// Negative `top` normalizes `+ -10px` -> `- 10px`, writes once, then stays quiet.
	promptTop = -10;
	assert.ok(deliverResize([entries]) > 0);
	assert.equal(content.style.minHeight, "calc(75% - 10px)");
	const writesAfterNegative = writes.length;
	for (let i = 0; i < 5; i += 1) {
		assert.ok(deliverResize([entries]) > 0);
	}
	assert.equal(
		writes.length,
		writesAfterNegative,
		"normalized negative offset must not trigger redundant minHeight writes",
	);

	// If external code clears `minHeight`, the next delivery detects the drift
	// against `appliedMinHeight` and repairs it once.
	stored = "";
	assert.ok(deliverResize([entries]) > 0);
	assert.equal(content.style.minHeight, "calc(75% - 10px)");
	assert.equal(writes.length, writesAfterNegative + 1);
});

test("a held arrival releases within the 800 ms bound even when the view/session flips while it is held (round 2 R2-B1)", (t) => {
	// The designer's `probe-des2-second.json` lost an answer for the whole 4.6 s
	// capture: the per-id hold state was wiped on a `heldKey` change and the
	// release timer wrote into the stale object. The bound must hold across the
	// flip: fixed at first sighting, released inside 800 ms.
	const start = 1_000_000;
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: start });
	const echo = {
		...userRecord("mine"),
		local: true,
		provisional: true,
	};
	const arrival = {
		...answerRecord("arrival:1"),
		streaming: true,
		arrivalBesideEcho: true,
	};
	const records = [...SHORT, echo, arrival];
	const transcriptFor = (viewEpoch) => ({
		...transcriptOf(records, false, viewEpoch),
		journalMode: true,
		journalGeneration: "g1",
		journalPeerSource: false,
		journalCallOwners: undefined,
	});
	const { container, confirm, unmount } = mount(SHORT, {
		transcript: transcriptFor(0),
	});
	t.after(unmount);
	const painted = () =>
		Boolean(container.querySelector('[data-record-id="arrival:1"]'));
	assert.equal(painted(), false, "the unplaced arrival is held out of paint");
	// The view/session flip while the row is held (new-chat identity flip).
	confirm({ viewEpoch: 1, transcript: transcriptFor(1) });
	assert.equal(painted(), false, "still held right after the flip");
	// Just under the bound: still held. At the bound: painted.
	act(() => {
		t.mock.timers.tick(799);
	});
	assert.equal(painted(), false, "not released before the 800 ms bound");
	act(() => {
		t.mock.timers.tick(1);
	});
	assert.equal(
		painted(),
		true,
		"released at the bound after the flip - the deadline was not reset or lost",
	);
});
