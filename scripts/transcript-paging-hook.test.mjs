import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, "node_modules", ".cache", "transcript-paging-hook");
const bundle = await build({
	stdin: {
		contents:
			'export { useScrollPaging, ANCHOR_HOLD_MS } from "./src/renderer/src/features/chat/canonical/use-scroll-paging";\nexport { MAX_ACT_ASKS, MAX_BACKFILL_FETCH, SETTLE_MS } from "./src/renderer/src/features/chat/canonical/scroll-paging";\nexport { scrollToTail } from "./src/renderer/src/shared/hooks/scroll-to-tail";\nexport { useScrollToBottom } from "./src/renderer/src/shared/hooks/use-scroll-to-bottom";',
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	external: ["react"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	write: false,
});
mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, "use-scroll-paging.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	useScrollPaging,
	ANCHOR_HOLD_MS,
	SETTLE_MS,
	MAX_ACT_ASKS,
	MAX_BACKFILL_FETCH,
	scrollToTail,
	useScrollToBottom,
} = await import(new URL(`file://${bundlePath}`).href);
const { createRoot } = await import("react-dom/client");

after(() => {
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

/**
 * Mount the production hook against just enough DOM to exercise its real event
 * listeners and layout effect. Geometry is controlled because jsdom has no
 * layout engine; the revision, hold, input dispatch and scrollTop write are not
 * mocked. This catches a missing hook-to-helper connection without pretending
 * to be a rendered browser capture.
 */
function mountHook(options = {}) {
	const dom = new JSDOM(
		'<!doctype html><div id="root"></div><div id="transcript"><div data-lo-transcript-content><div data-record-id="held-row"></div></div></div>',
		{ url: "http://localhost/", pretendToBeVisual: true },
	);
	const { window } = dom;
	const originals = new Map();
	const pendingFrames = new Map();
	let nextFrame = 1;
	const frame = (callback) => {
		const id = nextFrame++;
		pendingFrames.set(id, callback);
		return id;
	};
	const cancelFrame = (id) => pendingFrames.delete(id);
	const scroller = window.document.querySelector("#transcript");
	const row = scroller.querySelector("[data-record-id]");
	let scrollTop = options.scrollTop ?? -50;
	let scrollTopReads = 0;
	let rectReads = 0;
	const writes = [];
	let clientHeight = options.clientHeight ?? 800;
	let scrollHeight = options.scrollHeight ?? 1000;
	let anchorTop = 120;
	Object.defineProperties(scroller, {
		clientHeight: {
			configurable: true,
			get: () => clientHeight,
		},
		scrollHeight: {
			configurable: true,
			get: () => scrollHeight,
		},
		scrollTop: {
			configurable: true,
			get: () => {
				scrollTopReads += 1;
				return scrollTop;
			},
			set: (value) => {
				writes.push(value);
				scrollTop = options.applyScrollTop?.(value) ?? value;
			},
		},
	});
	scroller.getBoundingClientRect = () => {
		rectReads++;
		return { top: 100, bottom: 900 };
	};
	row.getBoundingClientRect = () => {
		rectReads++;
		return { top: anchorTop, bottom: anchorTop + 30 };
	};
	window.CSS = { escape: (value) => String(value).replaceAll('"', '\\"') };
	window.Element.prototype.scrollIntoView = () => {};
	const resizeCallbacks = new Set();
	window.ResizeObserver = class {
		constructor(callback) {
			this.callback = callback;
		}
		observe() {
			resizeCallbacks.add(this.callback);
		}
		disconnect() {
			resizeCallbacks.delete(this.callback);
		}
	};
	const globals = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		KeyboardEvent: window.KeyboardEvent,
		WheelEvent: window.WheelEvent,
		CSS: window.CSS,
		ResizeObserver: window.ResizeObserver,
		requestAnimationFrame: frame,
		cancelAnimationFrame: cancelFrame,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [name, value] of Object.entries(globals)) {
		originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			writable: true,
			value,
		});
	}
	Object.defineProperty(window, "requestAnimationFrame", {
		configurable: true,
		value: frame,
	});
	Object.defineProperty(window, "cancelAnimationFrame", {
		configurable: true,
		value: cancelFrame,
	});

	const root = createRoot(window.document.querySelector("#root"));
	let rowCount = options.rowCount ?? 1;
	let hasMore = options.hasMore ?? true;
	let hydrationProven = options.hydrationProven ?? true;
	let widenCalls = 0;
	// Parameterised so a case can mount the reader in the state it is about
	// (rows held back, a landing to drive) without a second harness beside
	// this one.
	let hiddenRows = options.hiddenRows ?? 1;
	/*
	 * The reader's PAINT COUNT. A case opts in with `measuresPaint: true` and moves
	 * the value with `setPaintedRows` — the hook takes an accessor, so the harness
	 * IS that accessor, and a case that does not opt in leaves the option out
	 * exactly as a caller with no collapse model would.
	 */
	let painted = 0;
	const countedPainted = options.measuresPaint ? () => painted : undefined;
	const onLoadOlder = options.onLoadOlder ?? (async () => false);
	/*
	 * Asks the PUMP dispatched, whichever loader form the case supplied. Counted
	 * here rather than by the case's own callback so the invisible-reveal cases
	 * can assert on the chain without knowing which form they exercised.
	 */
	let asked = 0;
	const countedLoadOlder = async () => {
		asked += 1;
		return onLoadOlder();
	};
	const countedOutcome = options.onLoadOlderOutcome
		? () => {
				asked += 1;
				return options.onLoadOlderOutcome();
			}
		: undefined;
	let handle = null;
	let olderFailed = options.olderFailed ?? false;
	/*
	 * The read-out fact (remote-load-hydration, UX round 1 U1). Defaults false
	 * for the cases written before it existed — their arms are about paging, not
	 * about the retry's acknowledgement; the case that is about it passes it.
	 */
	let historyReadPending = options.historyReadPending ?? false;
	let sessionKey = options.sessionKey ?? "synthetic-session";
	let viewEpoch = 0;
	let openingPresentation = options.openingPresentation ?? "ready";
	let cachedStartReserve = options.cachedStartReserve ?? false;
	const containerRef = { current: scroller };
	const measuredSlot = { offsetHeight: 44 };
	const startSlotRef = options.trackStart ? { current: null } : undefined;
	function WithJump() {
		const { scrollToBottom } = useScrollToBottom(containerRef, {
			contentKey: sessionKey,
		});
		return React.createElement(Harness, { onJumpToLatest: scrollToBottom });
	}
	function Harness({ onJumpToLatest }) {
		const startMarkerEnabled =
			Boolean(startSlotRef) && !cachedStartReserve && rowCount > 0;
		if (startSlotRef)
			startSlotRef.current = startMarkerEnabled ? measuredSlot : null;
		handle = useScrollPaging({
			containerRef,
			onJumpToLatest,
			startSlotRef,
			startMarkerEnabled,
			cachedStartReserve,
			sessionKey,
			viewEpoch,
			openingPresentation,
			hiddenRows,
			hasMore,
			/*
			 * The end claim's proof. Defaults true here for the cases written
			 * before the fact existed (their arms are about paging, not about
			 * the end statement); the two cases that are about it pass it.
			 */
			hydrationProven,
			historyReadPending,
			onWiden: () => {
				widenCalls++;
			},
			onLoadOlder: countedLoadOlder,
			// Only passed when a case supplies it, so the cases written before the
			// outcome-aware pump exercise the boolean path unchanged.
			...(countedOutcome ? { onLoadOlderOutcome: countedOutcome } : {}),
			...(countedPainted ? { paintedRows: countedPainted } : {}),
			olderFailed,
			loadingOlder: false,
			rowCount,
			contentKey: "fixture",
		});
		return null;
	}
	const render = () =>
		act(() =>
			root.render(React.createElement(options.withJump ? WithJump : Harness)),
		);
	const flushFrame = () => {
		const callbacks = [...pendingFrames.values()];
		pendingFrames.clear();
		act(() => {
			for (const callback of callbacks) callback(0);
		});
	};
	const flushInitial = () => {
		for (let i = 0; i < 4 && pendingFrames.size; i++) flushFrame();
	};
	const keyDown = (key, { target = scroller, ...modifiers } = {}) => {
		const event = new window.KeyboardEvent("keydown", {
			key,
			bubbles: true,
			cancelable: true,
			...modifiers,
		});
		act(() => target.dispatchEvent(event));
		return !event.defaultPrevented;
	};
	const requestReveal = () => {
		keyDown("Home");
		flushFrame();
	};
	const readerInput = (
		deltaY = -80,
		{ target = scroller, ...modifiers } = {},
	) =>
		act(() =>
			target.dispatchEvent(
				new window.WheelEvent("wheel", {
					deltaY,
					bubbles: true,
					cancelable: true,
					...modifiers,
				}),
			),
		);
	const growAboveAnchor = () => {
		scrollHeight += 400;
		anchorTop += 24;
		rowCount++;
		render();
	};
	/*
	 * A NON-INPUT viewport motion (round 1, R1-1): the held row dragged `px` down
	 * the viewport by something that is not a reader gesture - a browser re-clamp,
	 * a re-anchor - carrying the `scroll` event such a motion emits and no input.
	 * It arms the settle re-read, and it is never attributed to the reader (no
	 * `pointerdown` opened the drag window).
	 */
	const viewportMotion = (px) => {
		anchorTop += px;
		act(() => scroller.dispatchEvent(new window.Event("scroll")));
	};
	/** A pointer press ON the scroller: what opens the hook's drag window. */
	const pointer = (type, pointerId = 1) =>
		act(() =>
			(type === "pointerdown" ? scroller : window).dispatchEvent(
				// jsdom has no PointerEvent constructor; pass the fields the DOM
				// listener actually receives without faking the scroll itself.
				Object.assign(new window.Event(type, { bubbles: true }), {
					isPrimary: pointerId === 1,
					button: 0,
					pointerId,
				}),
			),
		);
	/** The `scroll` event such a write emits. */
	const scrollEvent = () =>
		act(() => scroller.dispatchEvent(new window.Event("scroll")));
	/*
	 * The COMPONENT's own write to the offset, done the way
	 * `canonical-transcript.tsx`'s press-anchor effect does it: the scroller is
	 * moved, and the handle is told the offsets around the assignment. With
	 * `acknowledge: false` it is the shape the code had before the fix, which is
	 * how the control arm reproduces the mis-attribution MINOR-3 inferred.
	 */
	const ownWrite = (delta, { acknowledge = true } = {}) => {
		const before = scrollTop;
		scroller.scrollTop = before + delta;
		if (acknowledge) handle.acknowledgeOwnWrite(before, scrollTop);
	};
	const close = () => {
		for (const id of pendingFrames.keys()) cancelFrame(id);
		act(() => root.unmount());
		dom.window.close();
		for (const [name, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	};

	render();
	flushInitial();
	return {
		close,
		render,
		writes,
		get scrollTop() {
			return scrollTop;
		},
		get layout() {
			return handle.layout;
		},
		get widenCalls() {
			return widenCalls;
		},
		/** Asks the pump dispatched, whichever loader form the case supplied. */
		get asked() {
			return asked;
		},
		/** The completion walk's authorisation, as the transcript reads it (1b). */
		mayAutoWalk: () => handle.mayAutoWalk(),
		setScrollTop: (value) => {
			scrollTop = value;
		},
		setScrollHeight: (value) => {
			scrollHeight = value;
		},
		setClientHeight: (value) => {
			clientHeight = value;
		},
		triggerResize: () => {
			act(() => {
				for (const callback of resizeCallbacks) callback([], {});
			});
		},
		setHasMore: (value) => {
			hasMore = value;
			render();
		},
		setOpeningPresentation: (value) => {
			openingPresentation = value;
			render();
		},
		/**
		 * Move the anchored row — CONTENT ARRIVING ABOVE THE READER, which is the
		 * only thing the reveal's growth is measured from now (agent review round
		 * 1, R1-3: the scroller's whole `scrollHeight` also grows when a live turn
		 * streams BELOW a tail-following reader, and that was being credited to the
		 * reveal). `setScrollHeight` alone is therefore "the extent changed, the
		 * reader's own row did not move" — the invisible case.
		 */
		setRowTop: (value) => {
			anchorTop = value;
		},
		get slotState() {
			return handle?.slotState;
		},
		get showConversationStart() {
			return handle.showConversationStart;
		},
		get compactStartSlot() {
			return handle.compactStartSlot;
		},
		emitInput: (type) =>
			act(() => scroller.dispatchEvent(new window.Event(type))),
		requestOlder: () => act(() => handle.requestOlder()),
		setSessionKey: (value) => {
			sessionKey = value;
			render();
		},
		setOlderFailed: (value) => {
			olderFailed = value;
			render();
		},
		setHistoryReadPending: (value) => {
			historyReadPending = value;
			render();
		},
		setHiddenRows: (value) => {
			hiddenRows = value;
			render();
		},
		presentHistory: (page) => {
			({ rowCount, hiddenRows, hasMore, hydrationProven, scrollHeight } = page);
			if (page.openingPresentation)
				openingPresentation = page.openingPresentation;
			if (page.viewEpoch !== undefined) viewEpoch = page.viewEpoch;
			if (page.sessionKey !== undefined) sessionKey = page.sessionKey;
			if (page.cachedStartReserve !== undefined)
				cachedStartReserve = page.cachedStartReserve;
			render();
		},
		bumpRowCount: (delta = 1) => {
			rowCount += delta;
			render();
		},
		get rectReads() {
			return rectReads;
		},
		get scrollTopReads() {
			return scrollTopReads;
		},
		resetScrollTopReads: () => {
			scrollTopReads = 0;
		},
		/**
		 * The rows the reader can see, for the condensed cases: held still across a
		 * reveal whose extent grew, which is what the operator's tape looks like and
		 * the only shape the pre-fix policy could not score invisible.
		 */
		setPaintedRows: (value) => {
			painted = value;
		},
		flushFrames: (count = 1) => {
			for (let i = 0; i < count; i++) flushFrame();
		},
		requestReveal,
		keyDown,
		readerInput,
		growAboveAnchor,
		viewportMotion,
		pointerDown: () => pointer("pointerdown"),
		pointerUp: (type, pointerId) => pointer(type ?? "pointerup", pointerId),
		scrollEvent,
		ownWrite,
		/** The scroller itself, for a writer outside the hook (scroll-to-tail). */
		scroller,
	};
}

const START_OPTIONS = {
	trackStart: true,
	hasMore: false,
	hiddenRows: 0,
	openingPresentation: "skip",
};

test("only real wheel, key, touch or scrollbar travel to the top claims the start", async (t) => {
	for (const [mode, move] of [
		["wheel", (hook) => hook.readerInput()],
		["keyboard", (hook) => hook.requestReveal()],
		["touch", (hook) => hook.emitInput("touchmove")],
		["scrollbar", (hook) => hook.pointerDown()],
	]) {
		await t.test(mode, () => {
			const hook = mountHook(START_OPTIONS);
			try {
				move(hook);
				hook.setScrollTop(-150);
				hook.scrollEvent();
				assert.equal(hook.showConversationStart, false, "not yet at the top");
				hook.setScrollTop(-200);
				hook.scrollEvent();
				assert.equal(hook.showConversationStart, true);
				hook.emitInput("scrollend");
				assert.equal(
					hook.showConversationStart,
					true,
					"still reading the start",
				);
				hook.setScrollTop(-190);
				hook.scrollEvent();
				assert.equal(hook.showConversationStart, false, "left the top");
			} finally {
				hook.close();
			}
		});
	}
});

const reach = (hook, offset) => {
	hook.setScrollTop(offset);
	hook.scrollEvent();
};

const exhaustedPage = {
	rowCount: 2,
	hiddenRows: 0,
	hasMore: false,
	hydrationProven: true,
	scrollHeight: 1200,
};

test("native Shift+Space can show the start without asking for more history", () => {
	const hook = mountHook({ ...START_OPTIONS, hasMore: true });
	try {
		assert.equal(hook.keyDown(" ", { shiftKey: true }), true, "not prevented");
		hook.flushFrames();
		assert.equal(hook.asked, 0, "native space must not rearm paging");
		hook.setHasMore(false);
		reach(hook, -200);
		assert.equal(hook.showConversationStart, true);
	} finally {
		hook.close();
	}
});

test("interactive descendants keep Space and cannot claim a passive scroll", () => {
	const hook = mountHook(START_OPTIONS);
	try {
		const target = hook.scroller.ownerDocument.createElement("button");
		hook.scroller.appendChild(target);
		assert.equal(hook.keyDown(" ", { shiftKey: true, target }), true);
		reach(hook, -200);
		assert.equal(hook.showConversationStart, false);
	} finally {
		hook.close();
	}
});

test("native reading motion survives intermediate window commits and rebases on landing", async (t) => {
	for (const [mode, start] of [
		["wheel", (hook) => hook.readerInput()],
		[
			"touch",
			(hook) => {
				hook.pointerDown();
				const touch = new window.TouchEvent("touchmove", {
					bubbles: true,
					touches: [{ identifier: 1, target: hook.scroller, clientY: 120 }],
				});
				act(() => hook.scroller.dispatchEvent(touch));
				// The browser takes over the pan before the offset changes.
				hook.pointerUp("pointercancel");
			},
		],
		["arrow", (hook) => hook.keyDown("ArrowUp")],
	]) {
		await t.test(mode, (t) => {
			const hook = mountHook({ ...START_OPTIONS, scrollHeight: 10204 });
			t.after(hook.close);
			hook.layout.retainNavigation()();
			assert.equal(hook.layout.heldId(), "held-row");
			start(hook);
			// A refreshed DOM window starts a transaction between native steps.
			// The compositor can move the row again before JS hears about it.
			hook.setRowTop(150);
			reach(hook, -80);
			hook.layout.begin();
			hook.setRowTop(195);
			hook.setScrollTop(-125);
			hook.layout.commit(true);
			assert.equal(hook.scrollTop, -125, "must not reverse the second step");
			hook.scrollEvent();
			hook.layout.begin();
			hook.setScrollHeight(10226);
			hook.setRowTop(210);
			reach(hook, -162);
			hook.layout.commit();
			hook.triggerResize();
			assert.deepEqual(hook.writes, [], "no competing writer during travel");
			hook.emitInput("scrollend");
			hook.growAboveAnchor();
			assert.deepEqual(
				hook.writes,
				[-138],
				"hold the destination, not a waypoint",
			);
		});
	}
});

test("coasting after a wheel keeps every step through streaming growth and intervening scrollend", (t) => {
	// Reversed scroller, 402px viewport. A coasting step can follow scrollend
	// with no new wheel event. On the affected renderer -322.5 was written
	// back to -246.5 before the queued scroll for that frame was delivered.
	let now = 9069.7;
	t.mock.method(performance, "now", () => now);
	const hook = mountHook({
		...START_OPTIONS,
		scrollTop: -138,
		clientHeight: 402,
		scrollHeight: 7852,
	});
	t.after(hook.close);
	hook.pointerDown();
	hook.pointerUp();
	hook.readerInput();
	for (const [ms, offset, height, top] of [
		[88.7, -201.5, 7874, 161],
		[94.6, -241.5, 7874, 201],
		[116.9, -322.5, 7919, 237],
		[121.8, -352.5, 7919, 267],
		[141.8, -399, 7942, 291],
	]) {
		now = 9000 + ms;
		hook.layout.begin();
		hook.setScrollHeight(height);
		hook.setRowTop(top);
		hook.setScrollTop(offset);
		hook.bumpRowCount();
		hook.layout.commit();
		hook.scrollEvent();
		hook.emitInput("scrollend");
		assert.equal(hook.scrollTop, offset, "a coast frame must not reverse");
	}
	assert.deepEqual(hook.writes, []);
	hook.growAboveAnchor();
	assert.deepEqual(
		hook.writes,
		[-375],
		"only the later layout moves the viewport",
	);
});

test("scrollend and a quiet input clock cannot turn a coast step into layout drift", async (t) => {
	for (const [source, step, delay, dispatchFirst] of [
		["wheel", 31, 7400, false],
		["touch", -17, 7400, true],
		["wheel", 22, 16, true],
		["wheel", -1, 16, false],
	]) {
		await t.test(`${source} ${step}px after ${delay}ms`, (t) => {
			let now = 9000;
			t.mock.method(performance, "now", () => now);
			const hook = mountHook({
				...START_OPTIONS,
				scrollHeight: 6000,
				scrollTop: -200,
			});
			t.after(hook.close);
			if (source === "wheel") hook.readerInput(-40);
			else hook.emitInput("touchmove");
			reach(hook, -240);
			hook.emitInput("scrollend");
			hook.layout.begin();
			now += delay;
			hook.setScrollTop(-240 - step);
			hook.setRowTop(120 + step);
			hook.setScrollHeight(6022);
			if (dispatchFirst) hook.scrollEvent();
			hook.bumpRowCount();
			hook.layout.commit();
			hook.triggerResize();
			if (!dispatchFirst) hook.scrollEvent();
			hook.emitInput("scrollend");
			assert.deepEqual(
				hook.writes,
				[],
				"no correction back to the previous frame",
			);
			hook.growAboveAnchor();
			assert.deepEqual(hook.writes, [-240 - step + 24], "hold the new landing");
		});
	}
});

test("a scroll without a wheel pulse supersedes the standing hold without arming paging", async (t) => {
	for (const mode of ["ordinary", "drag", "first scroll", "first drag"]) {
		await t.test(mode, (t) => {
			const hook = mountHook({
				...START_OPTIONS,
				scrollTop: -300,
				scrollHeight: 6000,
			});
			t.after(hook.close);
			const drag = mode.endsWith("drag");
			if (!mode.startsWith("first")) hook.layout.retainNavigation()();
			hook.layout.begin();
			if (drag) hook.pointerDown();
			hook.setScrollTop(-301);
			hook.setRowTop(121);
			if (!drag) hook.scrollEvent();
			hook.layout.commit();
			hook.setScrollHeight(6022);
			hook.triggerResize();
			if (drag) {
				hook.scrollEvent();
				hook.pointerUp();
			}
			hook.emitInput("scrollend");
			assert.deepEqual(hook.writes, []);
			hook.growAboveAnchor();
			assert.deepEqual(hook.writes, [-277]);
			assert.equal(hook.asked + hook.widenCalls, 0);
		});
	}
});

test("one more pixel after an acknowledged correction is still reader travel", (t) => {
	const hook = mountHook({
		...START_OPTIONS,
		scrollTop: -300,
		scrollHeight: 6000,
	});
	t.after(hook.close);
	hook.readerInput();
	reach(hook, -340);
	hook.emitInput("scrollend");
	hook.growAboveAnchor();
	hook.setRowTop(121);
	reach(hook, -317); // the correction and the step shared a scroll event
	hook.emitInput("scrollend");
	hook.growAboveAnchor();
	assert.deepEqual(hook.writes, [-316, -293]);
});

// The row starts 120px into normal-flow content; the viewport starts at Y=100.
// Both native offsets and our own writes must move its measured rect.
function mountReverseReader(t, scrollHeight, scrollTop, hasMore = false) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 9000;
	t.mock.method(performance, "now", () => now);
	const hook = mountHook({
		...START_OPTIONS,
		hasMore,
		scrollHeight,
		scrollTop,
	});
	t.after(hook.close);
	const { scroller } = hook;
	let above = 0;
	const top = () =>
		220 +
		above -
		(scroller.scrollHeight - scroller.clientHeight + hook.scrollTop);
	scroller.querySelector("[data-record-id]").getBoundingClientRect = () => ({
		top: top(),
		bottom: top() + 120,
	});
	return {
		hook,
		top,
		async settle() {
			hook.flushFrames();
			now += SETTLE_MS;
			t.mock.timers.tick(SETTLE_MS);
			await act(async () => hook.flushFrames());
		},
		growAbove(px) {
			above += px;
			hook.setScrollHeight(scroller.scrollHeight + px);
		},
	};
}

test("committed growth above a held reader cannot absorb a later step to the new wall", async (t) => {
	for (const dispatchFirst of [false, true]) {
		await t.test(`scroll first: ${dispatchFirst}`, (t) => {
			const { hook, top, growAbove } = mountReverseReader(t, 6000, -5100);
			hook.readerInput(-100);
			reach(hook, -5200);
			hook.emitInput("scrollend");
			hook.flushFrames();
			hook.layout.begin();
			growAbove(22);
			hook.bumpRowCount(0);
			hook.layout.commit();
			hook.triggerResize();
			assert.equal(top(), 220);
			hook.setScrollTop(-5222);
			if (dispatchFirst) hook.scrollEvent();
			hook.layout.begin();
			hook.bumpRowCount(0);
			hook.layout.commit();
			if (!dispatchFirst) hook.scrollEvent();
			hook.emitInput("scrollend");
			assert.deepEqual(hook.writes, []);
			assert.equal(top(), 242);
		});
	}
});

test("a passive touch translation after range-only growth cannot request history", async (t) => {
	for (const resizeFirst of [false, true]) {
		await t.test(`resize first: ${resizeFirst}`, async (t) => {
			const { hook, top, growAbove, settle } = mountReverseReader(
				t,
				2200,
				-1300,
				true,
			);
			hook.layout.retainNavigation()();
			growAbove(24);
			hook.bumpRowCount(0);
			hook.triggerResize();
			hook.emitInput("touchmove");
			hook.setScrollHeight(2246);
			hook.setScrollTop(-1322);
			if (resizeFirst) hook.triggerResize();
			hook.scrollEvent();
			hook.emitInput("scrollend");
			if (!resizeFirst) hook.triggerResize();
			await settle();
			assert.equal(top(), 120);
			assert.equal(hook.asked, 0);
		});
	}
});

test("a shrinking range can force a stationary reader to the wall but not into the interior", async (t) => {
	for (const [viewport, dispatchFirst, travel] of [
		[false, false, 0],
		[false, true, 0],
		[true, false, 0],
		[true, true, 0],
		[false, false, 1],
		[true, true, 1],
		[false, false, 21],
	]) {
		await t.test(
			`viewport: ${viewport}, scroll first: ${dispatchFirst}, travel: ${travel}`,
			(t) => {
				const { hook, top } = mountReverseReader(t, 6000, -5100);
				hook.layout.retainNavigation()();
				assert.equal(top(), 120);
				hook.layout.begin();
				if (viewport) hook.setClientHeight(1040);
				else hook.setScrollHeight(5760);
				hook.setScrollTop(-4960);
				if (travel === 21) hook.readerInput(travel);
				hook.setScrollTop(-4960 + travel);
				if (dispatchFirst) hook.scrollEvent();
				hook.bumpRowCount(0);
				hook.layout.commit();
				hook.triggerResize();
				assert.deepEqual(hook.writes, travel ? [] : [-4860], "before paint");
				if (!dispatchFirst) hook.scrollEvent();
				hook.emitInput("scrollend");
				assert.equal(top(), travel ? 220 - travel : 120);
			},
		);
	}
});

test("pointer grace credits only residual travel after an acknowledged write", async (t) => {
	for (const writer of ["hold", "navigation", "disclosure"]) {
		for (const [change, step, growth] of [
			["older", 1, 0],
			["newer", -1, 0],
			["translation", 1, 1],
			["resize first", 1, 1],
			["rounded growth", 0.5, 1],
		]) {
			await t.test(`${writer}: ${change}`, async (t) => {
				const { hook, top, settle } = mountReverseReader(t, 2200, -1300, true);
				hook.layout.retainNavigation()();
				hook.pointerDown();
				hook.pointerUp();
				const release =
					writer === "navigation" ? hook.layout.retainNavigation() : null;
				hook.setScrollHeight(2299);
				if (writer === "hold") hook.triggerResize();
				else hook.ownWrite(-99);
				release?.();
				assert.deepEqual(hook.writes, [-1399]);
				assert.equal(top(), 120);
				hook.setScrollHeight(2299 + growth);
				hook.setScrollTop(-1399 - step);
				if (change === "resize first") hook.triggerResize();
				hook.scrollEvent();
				hook.emitInput("scrollend");
				await settle();
				assert.equal(top(), 120 + step - growth);
				assert.equal(hook.asked, change === "older" ? 1 : 0);
			});
		}
	}
});

test("a witnessed browser translation cannot hide a second layout before scroll delivery", async (t) => {
	for (const [source, shift, dispatchFirst] of [
		["wheel", 43, false],
		["touch", -43, false],
		["wheel", 43, true],
	]) {
		await t.test(
			`${source}, shift ${shift}, scroll first: ${dispatchFirst}`,
			(t) => {
				let now = 9000;
				t.mock.method(performance, "now", () => now);
				const hook = mountHook({
					...START_OPTIONS,
					scrollTop: -800,
					scrollHeight: 6000,
				});
				t.after(hook.close);
				if (source === "wheel") hook.readerInput();
				else hook.emitInput("touchmove");
				hook.setRowTop(152);
				reach(hook, -842);
				hook.emitInput("scrollend");
				now += 1400;
				if (source === "touch") hook.layout.begin();
				hook.setScrollHeight(6096);
				hook.setScrollTop(-938); // matching translation, row still at Y=152
				if (dispatchFirst) hook.scrollEvent();
				hook.triggerResize();
				assert.deepEqual(hook.writes, []);
				const row = hook.scroller.querySelector("[data-record-id]");
				row.getBoundingClientRect = () => {
					const top = 152 + shift - 938 - hook.scrollTop;
					return { top, bottom: top + 100 };
				};
				hook.setScrollHeight(6096 - shift);
				hook.bumpRowCount();
				hook.layout.commit();
				hook.triggerResize();
				assert.deepEqual(hook.writes, [-938 + shift]);
				assert.equal(row.getBoundingClientRect().top, 152);
				hook.scrollEvent();
				hook.emitInput("scrollend");
				assert.equal(hook.layout.heldId(), "held-row");
			},
		);
	}
});

test("window commits follow the selected disclosure point, not the enclosing slot", async (t) => {
	for (const expanded of [false, true]) {
		await t.test(expanded ? "first child" : "turn head", (t) => {
			const hook = mountHook({ ...START_OPTIONS, scrollHeight: 6000 });
			t.after(hook.close);
			// A marked TurnSummary follows the avatar inside the entry shell.
			// When open, its first rendered record can carry the very same id.
			const summary = hook.scroller.querySelector("[data-record-id]");
			const slot = document.createElement("div");
			slot.dataset.loLayoutAnchor = summary.dataset.recordId;
			summary.replaceWith(slot);
			slot.append(summary);
			summary.dataset.runIds = summary.dataset.recordId;
			const button = document.createElement("button");
			button.setAttribute("aria-expanded", String(expanded));
			summary.append(button);
			const child = document.createElement("div");
			child.dataset.recordId = summary.dataset.recordId;
			if (expanded) summary.append(child);
			let below = 0;
			let inside = 0;
			const rect = (inset, height) => {
				const top = (expanded ? -50 : 40) + inset - hook.scrollTop - below;
				return { top, bottom: top + height };
			};
			slot.getBoundingClientRect = () => rect(0, expanded ? 400 : 54);
			summary.getBoundingClientRect = () => rect(24, expanded ? 376 : 30);
			button.getBoundingClientRect = () => rect(24, 30);
			child.getBoundingClientRect = () => rect(60 + inside, 340);
			const y = () => (expanded ? child : button).getBoundingClientRect().top;
			for (const step of [12, 8, -5, 4]) {
				const before = y();
				hook.readerInput(-step);
				reach(hook, hook.scrollTop - step);
				hook.emitInput("scrollend");
				hook.layout.begin();
				hook.layout.commit();
				assert.equal(y() - before, step, "recut preserves the exact step");
			}
			assert.deepEqual(hook.writes, []);
			const landed = y();
			// A later layout really does move this point; keep the standing hold.
			below = 22;
			if (expanded) inside = 16;
			hook.setScrollHeight(6022);
			hook.triggerResize();
			assert.equal(y(), landed);
		});
	}
});

test("a recut and reflow in the same commit preserve each wheel step, not the net extent", (t) => {
	const { hook, top, growAbove } = mountReverseReader(t, 6000, -5100);
	// A cold spacer above the reader shrinks by more than a wrap below.
	// At a fixed send minimum, the same redistribution changes no extent.
	for (const [step, above, below, anchored] of [
		[17, -30, 22, false],
		[12, -18, 18, false],
		[-5, 0, -22, false],
		[9, -4, 22, true],
	]) {
		const before = top();
		hook.readerInput(-step);
		hook.setScrollTop(hook.scrollTop - step);
		// Both orderings occur: a recut from scroll, or a stream commit
		// ahead of delivery, including a reversal with a queued own-write.
		if (step > 0) hook.scrollEvent();
		const mutation = hook.layout.captureMutation(false);
		hook.layout.begin();
		growAbove(above);
		hook.setScrollHeight(hook.scroller.scrollHeight + below);
		if (anchored) hook.setScrollTop(hook.scrollTop - below);
		hook.bumpRowCount(0);
		mutation?.commit();
		hook.layout.commit();
		if (step < 0) hook.scrollEvent();
		assert.equal(top() - before, step, `travel with ${above + below}px net`);
	}
	// A new offset between render and commit, even without another wheel
	// event, invalidates the correction. Don't undo a coalesced reversal.
	const before = top();
	hook.readerInput(-6);
	reach(hook, hook.scrollTop - 6);
	const interrupted = hook.layout.captureMutation(false);
	growAbove(-2);
	hook.setScrollTop(hook.scrollTop + 4);
	interrupted.commit();
	assert.equal(top() - before, 2);
	assert.deepEqual(hook.writes, [-5139, -5169, -5142]);
});

test("a rounded-away recut does not double-credit a step before a reversal", (t) => {
	const hook = mountHook({ ...START_OPTIONS, applyScrollTop: roundToPixel });
	t.after(hook.close);
	hook.readerInput(-4);
	hook.setScrollTop(-54);
	hook.setRowTop(124);
	for (const y of [124.25, 124.5]) {
		const recut = hook.layout.captureMutation(false);
		hook.setRowTop(y);
		recut.commit();
		assert.equal(hook.scrollTop, -54);
	}
	// The first scroll event covers both the 4px and its reversal. Neither
	// rounded write actually rebased the offset; there is no residual trip.
	hook.setRowTop(120.5);
	reach(hook, -50);
	hook.layout.begin();
	hook.setRowTop(132.5);
	hook.layout.commit();
	assert.equal(hook.scrollTop, -38, "the stationary row still gets its hold");
	assert.deepEqual(hook.writes, [-53.75, -38], "reuse the witnessed no-op");
});

test("a second wheel cannot hide undelivered travel from a stream wrap", (t) => {
	const hook = mountHook({
		...START_OPTIONS,
		scrollHeight: 6000,
		scrollTop: -200,
	});
	t.after(hook.close);
	hook.readerInput(-40);
	hook.setScrollTop(-240);
	hook.setRowTop(160);
	hook.readerInput(-10);
	const mutation = hook.layout.captureMutation(false);
	hook.setScrollHeight(6022);
	hook.setRowTop(138);
	hook.bumpRowCount(0);
	mutation?.commit();
	assert.deepEqual(
		hook.writes,
		[-262],
		"preserve the step and only subtract the wrap",
	);
	hook.setRowTop(160);
	hook.scrollEvent();
	hook.emitInput("scrollend");
	hook.growAboveAnchor();
	assert.deepEqual(hook.writes, [-262, -238], "credit the coalesced step once");
});

test("stream wraps preserve every real wheel or touch step, even before scroll dispatch", async (t) => {
	for (const source of ["wheel", "touch"]) {
		await t.test(source, (t) => {
			const hook = mountHook({
				...START_OPTIONS,
				clientHeight: 402,
				scrollHeight: 7762,
				scrollTop: 0,
			});
			t.after(hook.close);
			let growth = 0;
			const row = hook.scroller.querySelector("[data-record-id]");
			const y = () => -1200 - growth - hook.scrollTop;
			row.getBoundingClientRect = () => ({
				top: y(),
				bottom: y() + 1747 + growth,
			});
			// Seven input pulses followed by compositor-only momentum. Some
			// wraps are already anchored by the browser; others reverse travel
			// unless the current (not the last delivered) point is preserved.
			const steps = [
				2, 4, 9, 17, 26, 35, 41, 40, 36, 30, 24, 18, 13, 10, 7, 5, 3, 2, 1,
			];
			const start = y();
			for (const [index, step] of steps.entries()) {
				if (index < 7) {
					if (source === "wheel") hook.readerInput(-step);
					else hook.emitInput("touchmove");
				}
				const last = y();
				hook.setScrollTop(hook.scrollTop - step);
				if (index % 2) {
					const before = hook.layout.captureMutation?.(false);
					hook.layout.begin();
					const anchored = index % 4 === 3;
					const wrap = anchored ? 22 : 45;
					growth += wrap;
					hook.setScrollHeight(7762 + growth);
					if (anchored) hook.setScrollTop(hook.scrollTop - wrap);
					hook.bumpRowCount(0);
					before?.commit();
					hook.layout.commit(true);
				}
				hook.scrollEvent();
				hook.emitInput("scrollend");
				assert.equal(y() - last, step, `actual passage movement ${index}`);
				if (index === 1)
					assert.equal(
						hook.layout.heldId(),
						"held-row",
						"the coalesced native step still landed",
					);
			}
			assert.equal(y() - start, 323);
			assert.equal(hook.writes.length, 5, "only the uncompensated wraps");
		});
	}
});

test("a retained disclosure cannot undo a coasting step when a wrap beats scroll dispatch", (t) => {
	t.mock.method(performance, "now", () => 9000);
	const hook = mountHook({
		...START_OPTIONS,
		scrollTop: 0,
		scrollHeight: 6000,
	});
	t.after(hook.close);
	let growth = 0;
	const row = hook.scroller.querySelector("[data-record-id]");
	row.getBoundingClientRect = () => {
		const top = 120 - growth - hook.scrollTop;
		return { top, bottom: top + 100 };
	};
	hook.readerInput(-2);
	reach(hook, -2);
	hook.emitInput("scrollend");
	// A disclosure keeps this transaction alive on the same input revision.
	const release = hook.layout.retainMotion();
	hook.layout.begin();
	hook.layout.commit();
	assert.equal(hook.layout.heldId(), "held-row");

	hook.setScrollTop(-82); // compositor advance, no new wheel or scroll event
	for (const wrap of [45, 22]) {
		const mutation = hook.layout.captureMutation(false);
		hook.layout.begin();
		growth += wrap;
		hook.setScrollHeight(6000 + growth);
		hook.bumpRowCount(0);
		mutation?.commit();
		// Short panes have no second, windowed commit to repair a missed wrap.
		assert.equal(hook.scrollTop, -82 - growth, "only subtract the wrap");
		hook.layout.commit();
		assert.equal(hook.scrollTop, -82 - growth, "keep the coasting step");
	}
	assert.deepEqual(hook.writes, [-127, -149]);
	assert.equal(hook.layout.heldId(), "held-row", "the motion lease survives");
	release();
	hook.scrollEvent();
	hook.emitInput("scrollend");
	assert.equal(hook.layout.heldId(), "held-row", "hold the new landing");
});

test("a delayed prepend restores only a proven origin shift, not the preceding or latest PageUp", async (t) => {
	for (const step of [0, 20]) {
		for (const shift of [0, 4419]) {
			await t.test(`step ${step}, shift ${shift}`, (t) => {
				const hook = mountHook({
					...START_OPTIONS,
					clientHeight: 402,
					scrollHeight: 1454,
					scrollTop: -765,
				});
				t.after(hook.close);
				hook.layout.retainNavigation()();
				hook.keyDown("PageUp");
				reach(hook, -801);
				hook.setScrollTop(-801 - step); // last native step not yet dispatched
				const pending = hook.layout.captureMutation?.(true);
				hook.layout.begin();
				hook.setScrollHeight(5873);
				hook.setRowTop(120 + shift);
				hook.setScrollTop(-801 - step - shift);
				hook.bumpRowCount(100);
				pending?.commit();
				hook.layout.commit();
				assert.equal(
					hook.scrollTop,
					-801 - step,
					"before the viewport refresh",
				);
				hook.setRowTop(120);
				hook.scrollEvent();
				hook.emitInput("scrollend");
				hook.triggerResize();
				assert.deepEqual(hook.writes, shift ? [-801 - step] : []);
				assert.equal(hook.asked, 0);
			});
		}
	}
});

test("a compositor prepend shift can arrive after every synchronous measurement commit", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const hook = mountHook({
		...START_OPTIONS,
		clientHeight: 402,
		scrollHeight: 1454,
		scrollTop: -765,
	});
	t.after(hook.close);
	hook.keyDown("PageUp");
	reach(hook, -769.5);
	const snapshot = hook.layout.captureMutation?.(true);
	hook.setScrollHeight(5699);
	hook.bumpRowCount(46);
	snapshot?.commit();
	hook.setScrollHeight(5873);
	hook.bumpRowCount(0);
	assert.deepEqual(hook.writes, [], "still on the right passage");
	// Chromium reports scrollend before scroll at the new origin. The next
	// 8.5px were real travel, not part of the 4419px coordinate change.
	hook.setScrollTop(-5197);
	hook.setRowTop(120 + 4419 + 8.5);
	hook.emitInput("scrollend");
	hook.scrollEvent();
	assert.equal(hook.scrollTop, -778, "before the first virtual refill frame");
	hook.setRowTop(128.5);
	reach(hook, -825.5);
	hook.emitInput("scrollend");
	// The observed final step followed that scrollend, with no further end.
	reach(hook, -848);
	t.mock.timers.tick(SETTLE_MS);
	hook.flushFrames();
	assert.deepEqual(hook.writes, [-778]);
	assert.equal(
		hook.layout.heldId(),
		"held-row",
		"re-arm at the actual landing",
	);
});

for (const clamped of [false, true]) {
	test(`consecutive prepends keep the last native wheel step, already clamped=${clamped}`, (t) => {
		// The two renderer traces: a final partial notch on each page, or
		// a repeated wheel pulse with zero travel at a fractional limit.
		const pages = clamped
			? [
					[5430, 5429.5, 0, 5753],
					[11183, 11182.5, 0, 5752.5],
					[16936, 16935, 0, 5753],
				]
			: [
					[5432, 5432, 8.5, 5753],
					[11185, 11185, 21, 5753],
				];
		const hook = mountHook({
			...START_OPTIONS,
			clientHeight: 449,
			scrollHeight: pages[0][0] + 449,
			scrollTop: -pages[0][1] + pages[0][2],
			hiddenRows: 100,
		});
		t.after(hook.close);
		const row = hook.scroller.querySelector("[data-record-id]");
		// The second page is shorter than the accumulated history. Each wheel
		// reaches the old wall before React commits, but scroll is still queued.
		for (const [range, wall, travel, displacement] of pages) {
			const top = () => 120 - wall - hook.scrollTop;
			row.getBoundingClientRect = () => ({ top: top(), bottom: top() + 80 });
			reach(hook, -wall + travel);
			hook.emitInput("scrollend");
			hook.readerInput(-41);
			hook.setScrollTop(-wall);
			const page = hook.layout.captureMutation(true);
			hook.layout.begin();
			hook.setScrollHeight(range + 449 + 5753);
			hook.setScrollTop(-wall - displacement);
			page.commit();
			hook.layout.commit();
			assert.equal(top(), 120, `before paint at ${range}`);
			hook.scrollEvent();
			hook.emitInput("scrollend");
			hook.triggerResize();
			assert.equal(hook.scrollTop, -wall);
		}
		assert.deepEqual(
			hook.writes,
			pages.map(([, wall]) => -wall),
		);
	});
}

for (const order of ["scroll", "scrollend", "commit", "resize"]) {
	test(`a split second wall survives the queued landing, ${order} first`, (t) => {
		const hook = mountHook({
			...START_OPTIONS,
			clientHeight: 449,
			scrollHeight: 11185 + 449,
			scrollTop: -11164,
		});
		t.after(hook.close);
		const top = () => 120 - 11185 - hook.scrollTop;
		hook.scroller.querySelector("[data-record-id]").getBoundingClientRect =
			() => ({ top: top(), bottom: top() + 80 });
		hook.readerInput(-41);
		hook.setScrollTop(-11185);
		const page = hook.layout.captureMutation(true);
		hook.layout.begin();
		// A provisional recut can expose only part of the new extent.
		hook.setScrollHeight(11185 + 449 + (order === "commit" ? 153 : 5600));
		page.commit();
		hook.layout.commit();
		// The old wall's queued scroll/end can beat the final measurement.
		if (order === "scroll" || order === "scrollend") {
			hook.scrollEvent();
			hook.emitInput("scrollend");
		}
		hook.setScrollHeight(16938 + 449);
		hook.bumpRowCount(0);
		assert.deepEqual(hook.writes, []);
		hook.setScrollTop(-16938);
		if (order === "scroll") hook.scrollEvent();
		if (order === "scrollend") hook.emitInput("scrollend");
		if (order === "commit") hook.bumpRowCount(0);
		if (order === "resize") hook.triggerResize();
		assert.equal(top(), 120, "before paint");
		hook.setScrollTop(-11186);
		hook.scrollEvent();
		hook.emitInput("scrollend");
		hook.bumpRowCount(0);
		assert.equal(top(), 121, "keep a coalesced 1px step");
		assert.deepEqual(hook.writes, [-11185]);
	});
}

// Chromium can commit the new range at the old offset, then report the
// prepend's origin shift separately, even after the key/wheel has settled.
function splitPrepend(t, source, delayed, ended = true, growth = 5788) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 9000;
	t.mock.method(performance, "now", () => now);
	const hook = mountHook({
		...START_OPTIONS,
		clientHeight: 184,
		scrollHeight: 2470,
		scrollTop: -2143,
		hiddenRows: 20,
	});
	t.after(hook.close);
	const top = () => 120 - 2285 - hook.scrollTop;
	hook.scroller.querySelector("[data-record-id]").getBoundingClientRect =
		() => ({
			top: top(),
			bottom: top() + 500,
		});
	if (source === "wheel") hook.readerInput(-142);
	else hook.keyDown("PageUp");
	reach(hook, -2285);
	if (ended) hook.emitInput("scrollend");
	hook.flushFrames();
	assert.equal(hook.widenCalls, 1);
	const gap = delayed ? 7400 : 16;
	now += gap;
	t.mock.timers.tick(gap);
	if (delayed) {
		hook.flushFrames(12);
		hook.bumpRowCount(0);
	}
	const snapshot = hook.layout.captureMutation(true);
	hook.layout.begin();
	hook.setScrollHeight(2470 + growth);
	hook.setHiddenRows(0);
	snapshot.commit();
	hook.layout.commit();
	assert.equal(top(), 120);
	assert.deepEqual(hook.writes, []);
	return { hook, top };
}

for (const source of ["wheel", "PageUp"]) {
	for (const [order, delayed, ended] of [
		["commit", true, true],
		["scroll", true, true],
		["scrollend", true, true],
		["commit", false, false],
		["scroll", false, false],
		["scrollend", false, false],
		["scroll", false, true],
		["scrollend", false, true],
	]) {
		for (const step of [12, 5788]) {
			test(`split prepend: ${source}, ${order} first, delayed=${delayed}, ended=${ended}, ${step}px`, (t) => {
				const { hook, top } = splitPrepend(t, source, delayed, ended);
				hook.setScrollTop(-2285 - step);
				if (order !== "commit") hook.scrollEvent();
				if (order === "scrollend") hook.emitInput("scrollend");
				hook.layout.begin();
				hook.bumpRowCount(0);
				hook.layout.commit();
				assert.equal(top(), step === 12 ? 132 : 120, "before paint");
				if (order === "commit") hook.scrollEvent();
				hook.emitInput("scrollend");
				assert.deepEqual(hook.writes, step === 12 ? [] : [-2285]);
				assert.equal(hook.layout.heldId(), "held-row");
			});
		}
	}
}

for (const [reason, invalidate] of [
	["wheel", (hook) => hook.readerInput(-100)],
	["pointer", (hook) => hook.pointerDown()],
	["touch", (hook) => hook.emitInput("touchmove")],
	["key", (hook) => hook.keyDown("PageUp")],
	["navigation", (hook) => hook.layout.retainNavigation()()],
	["session", (hook) => hook.setSessionKey("next-synthetic")],
	[
		"resize",
		(hook) => {
			hook.setClientHeight(180);
			hook.triggerResize();
			hook.setClientHeight(184);
		},
	],
	["partial travel", (hook) => reach(hook, -2297)],
]) {
	test(`split prepend: ${reason} retires the old origin`, (t) => {
		const { hook } = splitPrepend(t, "wheel", true);
		invalidate(hook);
		reach(hook, -8073);
		hook.bumpRowCount(0);
		assert.deepEqual(hook.writes, []);
	});
}

// The real pump has requested history, but its key or drag can settle at
// the old offset before the compositor reports the newly available range.
function settledSplit(t, dragging, growth) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 9000;
	t.mock.method(performance, "now", () => now);
	const hook = mountHook({
		...START_OPTIONS,
		hiddenRows: dragging ? 50 : 1,
		clientHeight: 449,
		scrollHeight: 11634,
		scrollTop: -11164,
	});
	t.after(hook.close);
	const row = hook.scroller.querySelector("[data-record-id]");
	const top = () => 120 - 11185 - hook.scrollTop;
	row.getBoundingClientRect = () => ({ top: top(), bottom: top() + 120 });
	hook.scroller.tabIndex = 0;
	hook.scroller.focus();
	if (dragging) {
		hook.pointerDown();
		reach(hook, -11185);
		hook.flushFrames();
	} else {
		hook.readerInput(-10);
		reach(hook, -11174);
		hook.emitInput("scrollend");
		now += SETTLE_MS;
		t.mock.timers.tick(SETTLE_MS);
		hook.flushFrames(2);
		hook.keyDown("PageUp");
		hook.setScrollTop(-11185);
	}
	assert.equal(hook.widenCalls, 1);
	const page = hook.layout.captureMutation(true);
	hook.layout.begin();
	hook.setScrollHeight(11634 + growth);
	hook.setHiddenRows(0);
	page.commit();
	hook.layout.commit();
	if (!dragging) {
		hook.scrollEvent();
		hook.emitInput("scrollend");
	}
	hook.flushFrames(3);
	hook.triggerResize();
	hook.bumpRowCount(0);
	now += 7400;
	t.mock.timers.tick(7400);
	hook.flushFrames(3);
	hook.bumpRowCount(0);
	assert.deepEqual(hook.writes, [], "stable after layout");
	return hook;
}

for (const mode of [
	"held drag",
	"scroll first",
	"fresh press",
	"hover",
	"other pointer",
	"stationary",
	"no movement",
]) {
	test(`settled split prepend during a drag: ${mode}`, (t) => {
		const hook = settledSplit(t, true, 5753);
		if (mode === "fresh press") {
			hook.pointerUp();
			hook.pointerDown();
		}
		// Like the virtual window, queue a refill from a bubble listener.
		let refill;
		hook.scroller.addEventListener("scroll", () => {
			requestAnimationFrame(() => {
				refill = hook.scrollTop;
			});
		});
		if (mode === "scroll first") reach(hook, -16938);
		if (mode !== "stationary") {
			act(() =>
				hook.scroller.dispatchEvent(
					Object.assign(new window.Event("pointermove", { bubbles: true }), {
						pointerId: mode === "other pointer" ? 2 : 1,
						isPrimary: true,
						buttons: mode === "hover" ? 0 : 1,
						clientY: 98,
						movementY: mode === "no movement" ? 0 : -9,
					}),
				),
			);
		}
		if (mode !== "scroll first") reach(hook, -16938);
		const passive = [
			"stationary",
			"hover",
			"other pointer",
			"no movement",
		].includes(mode);
		hook.flushFrames();
		assert.equal(refill, passive ? -11185 : -16938, "before virtual refill");
		hook.pointerUp();
		hook.emitInput("scrollend");
		hook.bumpRowCount(0);
		hook.triggerResize();
		assert.equal(hook.scrollTop, passive ? -11185 : -16938);
		assert.deepEqual(hook.writes, passive ? [-11185] : []);
	});
}

for (const [mode, growth, passive] of [
	["Shift+Space", 22, false],
	["Shift+Space", 5753, false],
	["Space", 5753, false],
	["PageUp", 22, false],
	["wheel", 22, false],
	["no input", 22, false],
	["no input", 5753, true],
	["child", 5753, true],
	["shortcut", 5753, true],
	["unrelated", 5753, true],
]) {
	test(`settled split prepend after PageUp: ${mode}, ${growth}px`, (t) => {
		const hook = settledSplit(t, false, growth);
		if (mode === "Space" || mode === "Shift+Space")
			assert.equal(
				hook.keyDown(" ", { shiftKey: mode === "Shift+Space" }),
				true,
			);
		if (mode === "child") {
			const target = document.createElement("button");
			hook.scroller.appendChild(target);
			target.focus();
			hook.keyDown(" ", { target, shiftKey: true });
		}
		if (mode === "shortcut") hook.keyDown(" ", { ctrlKey: true });
		if (mode === "unrelated") hook.keyDown("x");
		if (mode === "PageUp") hook.keyDown("PageUp");
		if (mode === "wheel") hook.readerInput(-100);
		reach(hook, -11185 - growth);
		hook.emitInput("scrollend");
		hook.bumpRowCount(0);
		hook.triggerResize();
		assert.equal(hook.scrollTop, passive ? -11185 : -11185 - growth);
		assert.deepEqual(hook.writes, passive ? [-11185] : []);
		assert.equal(hook.widenCalls, 1);
	});
}

test("split prepend: a long coast into the new page is not a wall translation", (t) => {
	const { hook, top } = splitPrepend(t, "wheel", true);
	// Longer than the entire old range but short of the new wall. The
	// original step already settled; there is no active key to translate.
	reach(hook, -7285);
	hook.bumpRowCount(0);
	assert.equal(top(), 5120);
	assert.deepEqual(hook.writes, []);
});

test("split prepend: a small insertion cannot own a later step", (t) => {
	const { hook, top } = splitPrepend(t, "wheel", true, true, 22);
	reach(hook, -2307);
	hook.bumpRowCount(0);
	assert.equal(top(), 142);
	assert.deepEqual(hook.writes, []);
});

test("a queued landing over a spacer adopts only the newly mounted passage", (t) => {
	const hook = mountHook({
		...START_OPTIONS,
		scrollHeight: 6000,
		scrollTop: -400,
	});
	t.after(hook.close);
	hook.readerInput(-1250);
	const row = hook.scroller.querySelector("[data-record-id]");
	row.dataset.loEntryKey = "e45";
	const spacer = document.createElement("div");
	spacer.dataset.loTranscriptSpacer = "";
	spacer.getBoundingClientRect = () => ({ top: -2000, bottom: 220 });
	row.before(spacer);
	hook.setRowTop(220); // the old slice only covers the bottom of this viewport
	reach(hook, -1200);
	hook.emitInput("scrollend");
	assert.equal(hook.layout.heldId(), null);
	spacer.remove();
	hook.setRowTop(980); // the entire viewport is uncovered this time
	reach(hook, -1650);
	hook.emitInput("scrollend");
	assert.equal(hook.layout.heldId(), null);
	hook.layout.begin();
	row.dataset.recordId = "r39";
	hook.setRowTop(72);
	hook.bumpRowCount(0); // the window filled without changing the model
	hook.layout.commit();
	assert.equal(hook.layout.heldId(), "r39");
	hook.setRowTop(-8);
	hook.setScrollHeight(6080);
	hook.triggerResize();
	assert.deepEqual(hook.writes, [-1730]);
});

test("a reveal re-clamp at both walls is corrected before paint, but further travel wins", async (t) => {
	for (const [source, step] of [
		["wheel", 24],
		["wheel", 12],
		["key", 24],
		["key", 12],
	]) {
		await t.test(`${source} ${step}px`, (t) => {
			const hook = mountHook({
				...START_OPTIONS,
				hiddenRows: 20,
				clientHeight: 402,
				scrollHeight: 6000,
				scrollTop: -5510,
			});
			t.after(hook.close);
			if (source === "wheel") hook.readerInput(-88);
			else hook.keyDown("PageUp");
			reach(hook, -5598);
			hook.emitInput("scrollend");
			hook.flushFrames();
			assert.equal(hook.widenCalls, 1);
			hook.setScrollHeight(6024);
			hook.setScrollTop(-5598 - step);
			hook.setRowTop(120 + step);
			hook.setHiddenRows(0);
			assert.deepEqual(hook.writes, step === 24 ? [-5598] : []);
			hook.setRowTop(step === 24 ? 120 : 132);
			hook.triggerResize();
			hook.scrollEvent();
			hook.emitInput("scrollend");
			hook.flushFrames();
			hook.bumpRowCount(0); // a subsequent render must not undo the real step
			assert.equal(hook.scrollTop, step === 24 ? -5598 : -5610);
			assert.equal(hook.widenCalls, 1);
		});
	}
});

test("a delayed history wall follows the keyed passage through a concurrent wrap, not partial travel", async (t) => {
	for (const [step, dispatchFirst] of [
		[5788, false],
		[5788, true],
		[12, false],
		[12, true],
	]) {
		await t.test(`${step}px, scroll first: ${dispatchFirst}`, (t) => {
			let now = 9000;
			t.mock.method(performance, "now", () => now);
			const hook = mountHook({
				...START_OPTIONS,
				hiddenRows: 20,
				clientHeight: 184,
				scrollHeight: 2470,
				scrollTop: -2143,
			});
			t.after(hook.close);
			hook.readerInput(-142);
			reach(hook, -2285); // one pixel short of the rounded history wall
			hook.emitInput("scrollend");
			hook.flushFrames();
			assert.equal(hook.widenCalls, 1);
			now += 7400;
			const page = hook.layout.captureMutation(true);
			hook.layout.begin();
			assert.equal(hook.layout.heldId(), "held-row");
			const row = hook.scroller.querySelector("[data-record-id]");
			row.getBoundingClientRect = () => {
				const top = 120 - 22 - 2285 - hook.scrollTop;
				return { top, bottom: top + 100 };
			};
			hook.setScrollHeight(8258);
			hook.setScrollTop(-2285 - step);
			if (dispatchFirst) hook.scrollEvent();
			hook.setHiddenRows(0);
			page.commit();
			hook.layout.commit();
			hook.triggerResize();
			if (!dispatchFirst) hook.scrollEvent();
			hook.emitInput("scrollend");
			assert.deepEqual(hook.writes, step === 5788 ? [-2307] : []);
			assert.equal(hook.layout.heldId(), "held-row");
		});
	}
});

test("a departing wheel cannot be cancelled by even a same-position tail write", (t) => {
	const hook = mountHook({ ...START_OPTIONS, scrollTop: 0 });
	t.after(hook.close);
	hook.readerInput();
	hook.layout.begin();
	hook.layout.commit();
	assert.deepEqual(hook.writes, []);
});

test("a reversing wheel yields to the latest offset and settles without scrollend", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const hook = mountHook(START_OPTIONS);
	t.after(hook.close);
	hook.readerInput();
	reach(hook, -128);
	hook.readerInput(35);
	hook.emitInput("scrollend"); // previous direction
	hook.layout.begin();
	hook.setRowTop(85);
	reach(hook, -93);
	hook.layout.commit();
	assert.deepEqual(hook.writes, []);
	t.mock.timers.tick(SETTLE_MS);
	hook.growAboveAnchor();
	assert.deepEqual(hook.writes, [-69]);
});

test("a stationary reader keeps genuine layout displacement, even at equal extent", (t) => {
	const hook = mountHook(START_OPTIONS);
	t.after(hook.close);
	hook.layout.begin();
	hook.setRowTop(142);
	hook.layout.commit();
	assert.deepEqual(hook.writes, [-28]);
});

// Model a float scroll offset rounded to a device pixel. Keep the fixture's
// exact setter as a control: DPR alone cannot establish rounding behavior.
function roundToPixel(value, scale = window.devicePixelRatio) {
	return Math.round(Math.fround(Math.fround(value) * scale)) / scale;
}

function mountLayout(t, applyScrollTop = roundToPixel) {
	const hook = mountHook({ ...START_OPTIONS, scrollTop: -80, applyScrollTop });
	t.after(hook.close);
	hook.layout.begin();
	return {
		hook,
		commit(drift) {
			hook.setRowTop(120 + drift);
			assert.equal(hook.layout.commit(true), true);
		},
	};
}

test("layout rounding: retained equal-extent motion skips only witnessed no-ops", (t) => {
	const { hook, commit } = mountLayout(t);
	const rects = hook.rectReads;
	hook.resetScrollTopReads();
	// An ordinary write establishes a no-op, then 1/32 px steps build up
	// against the ORIGINAL row position. At a half pixel still ask the engine.
	commit(15 / 32);
	for (let step = 1; step <= 16; step++) commit(step / 32);
	const counts = {
		setters: hook.writes.length,
		getters: hook.scrollTopReads,
		rects: hook.rectReads - rects,
	};
	t.diagnostic(JSON.stringify(counts));
	assert.equal(hook.scrollTop, -79);
	assert.deepEqual(counts, { setters: 2, getters: 36, rects: 34 });
	assert.deepEqual(hook.writes, [-80 + 15 / 32, -79.5]);
	assert.equal(hook.layout.heldId(), "held-row");
	assert.equal(hook.asked + hook.widenCalls, 0);
});

test("layout rounding: bounds track physical and CSS pixels at page zoom", async (t) => {
	for (const scale of [0.75, 1, 1.25, 1.5, 2]) {
		await t.test(`${scale}x`, (t) => {
			const { hook, commit } = mountLayout(t);
			window.devicePixelRatio = scale;
			commit(0.125);
			commit(0.0625);
			commit(0.1875); // beyond the observation, still below the bound
			commit(0.1875);
			assert.deepEqual(hook.writes, [-79.875, -79.8125]);
			commit(0.5 / Math.max(1, scale));
			assert.equal(hook.writes.length, 3, "the tie is not ours to decide");
		});
	}
});

test("layout rounding: page zoom and unknown scale invalidate prior evidence", (t) => {
	const { hook, commit } = mountLayout(t, Math.round);
	for (const scale of [1, 2, 1, undefined, 0, Number.NaN, 1]) {
		window.devicePixelRatio = scale;
		const before = hook.writes.length;
		commit(0.125);
		commit(0.0625);
		assert.equal(hook.writes.length - before, scale ? 1 : 2, String(scale));
	}
});

test("layout rounding: exact subpixels and effective fractional moves stay writable", (t) => {
	const { hook, commit } = mountLayout(t, (value) => value);
	commit(0.125);
	commit(0.0625);
	commit(-0.03125);
	assert.deepEqual(hook.writes, [-79.875, -79.8125, -79.84375]);
	assert.equal(hook.scrollTop, -79.84375);
});

test("layout rounding: a clamped history wall does not teach the opposite direction", (t) => {
	const { hook, commit } = mountLayout(t, (value) => Math.max(-80, value));
	hook.setScrollHeight(880);
	commit(-0.375);
	commit(-0.25);
	commit(0.125);
	assert.deepEqual(hook.writes, [-80.375, -80.25, -79.875]);
	assert.equal(hook.scrollTop, -79.875);
});

test("layout rounding: use the witnessed interval across whole pixels, never off-grid", async (t) => {
	for (const [scale, offGrid] of [
		[1.25, -79],
		[2, -79.5],
	]) {
		await t.test(`${scale}x`, (t) => {
			const { hook, commit } = mountLayout(t);
			window.devicePixelRatio = scale;
			commit(0.1875);
			hook.setScrollTop(-84);
			commit(0.125);
			assert.deepEqual(hook.writes, [-79.8125]);
			hook.setScrollTop(offGrid);
			commit(0.125);
			hook.setScrollTop(-80);
			commit(0.125);
			assert.deepEqual(hook.writes, [-79.8125, offGrid + 0.125, -79.875]);
		});
	}
});

test("layout rounding: an effective subpixel correction invalidates the interval", (t) => {
	const { hook, commit } = mountLayout(t, (value) => roundToPixel(value, 2));
	commit(0.125);
	commit(0.375);
	assert.equal(hook.scrollTop, -79.5);
	hook.setScrollTop(-80);
	commit(0.0625);
	assert.deepEqual(hook.writes, [-79.875, -79.625, -79.9375]);
});

test("layout rounding: even unchanged ties cannot establish an interval", async (t) => {
	for (const scale of [0.5, 1, 2]) {
		await t.test(`${scale}x`, (t) => {
			const { hook, commit } = mountLayout(
				t,
				(value) => -Math.round(-value * scale) / scale,
			);
			window.devicePixelRatio = scale;
			commit(0.5 / Math.max(scale, 1));
			commit(0.125);
			assert.equal(hook.scrollTop, -80);
			assert.equal(hook.writes.length, 2);
		});
	}
});

test("layout rounding: large float32 targets neither borrow nor teach a no-op", (t) => {
	const { hook, commit } = mountLayout(t);
	hook.setScrollHeight(20_000_000);
	commit(0.4375);
	// At this magnitude 3/8 rounds to 1/2, which can move a whole pixel.
	hook.setScrollTop(-4_194_306);
	commit(0.375);
	assert.equal(hook.scrollTop, -4_194_305);
	// Here 1/4 vanishes in conversion. That says nothing about small offsets.
	hook.setScrollTop(-16_777_216);
	commit(0.25);
	hook.setScrollTop(-80);
	commit(0.125);
	assert.deepEqual(
		hook.writes,
		[-79.5625, -4_194_305.625, -16_777_215.75, -79.875],
	);
	// Exact in CSS pixels but a float tie only AFTER the scale conversion.
	window.devicePixelRatio = 1.5;
	commit(0.25);
	hook.setScrollTop(-2_000_000);
	commit(0.25);
	assert.equal(hook.scrollTop, -2_999_999 / 1.5);
});

test("layout rounding: no scale reads for other writes or ordinary commits", (t) => {
	const { hook, commit } = mountLayout(t, Math.round);
	let reads = 0;
	Object.defineProperty(window, "devicePixelRatio", {
		get() {
			reads++;
			return 1;
		},
	});
	commit(0.25);
	commit(0.125);
	assert.equal(reads, 2);
	commit(-0.125);
	commit(0.5);
	hook.layout.drop();
	hook.setScrollTop(0);
	hook.layout.begin();
	hook.layout.commit();
	hook.bumpRowCount();
	assert.equal(reads, 2);
	assert.deepEqual(hook.writes, [-79.75, -80.125, -79.5]);
});

test("layout rounding: click, navigation and native key travel keep ownership without paging", (t) => {
	const hook = mountHook({
		applyScrollTop: roundToPixel,
		scrollTop: -3000,
		scrollHeight: 10204,
		hiddenRows: 120,
	});
	t.after(hook.close);
	hook.scroller.tabIndex = 0;
	hook.scroller.focus();
	hook.layout.begin();
	hook.setRowTop(120.375);
	hook.layout.commit(true);
	hook.setRowTop(120.125);
	hook.layout.commit(true);
	const release = hook.layout.retainNavigation();
	hook.setRowTop(144);
	hook.layout.commit();
	release();
	hook.pointerDown();
	hook.pointerUp();
	assert.equal(hook.keyDown("PageUp"), true);
	reach(hook, -3024);
	hook.layout.begin();
	hook.setRowTop(168);
	hook.layout.commit();
	assert.equal(hook.layout.nativeKeyActive(), true);
	reach(hook, -3600);
	hook.emitInput("scrollend");
	hook.flushFrames(4);
	assert.equal(hook.scrollTop, -3600);
	assert.deepEqual(hook.writes, [-2999.625]);
	assert.equal(hook.asked + hook.widenCalls, 0);
});

test("continued travel releases a hard-wall reveal, not its first real layout correction", (t) => {
	const hook = mountHook({
		...START_OPTIONS,
		hiddenRows: 120,
		scrollHeight: 10204,
		scrollTop: -9300,
	});
	t.after(hook.close);
	hook.readerInput();
	reach(hook, -9404);
	hook.flushFrames();
	assert.equal(hook.widenCalls, 1, "the hard wall is not deferred");
	hook.growAboveAnchor();
	assert.deepEqual(
		hook.writes,
		[-9380],
		"real reveal displacement at the wall",
	);
	hook.scrollEvent();
	hook.layout.begin();
	hook.setRowTop(170);
	hook.setScrollHeight(10626);
	hook.setScrollTop(-9428);
	hook.triggerResize();
	hook.layout.commit();
	hook.scrollEvent();
	hook.emitInput("scrollend");
	assert.equal(hook.scrollTop, -9428, "no restore to the old wall");
	hook.growAboveAnchor();
	assert.deepEqual(hook.writes, [-9380, -9404]);
});

test("a nested tool, zoom and prevented wheel events leave the transcript held", (t) => {
	const hook = mountHook(START_OPTIONS);
	t.after(hook.close);
	const { scroller } = hook;
	const detail = scroller.appendChild(document.createElement("div"));
	detail.style.overflowY = "auto";
	Object.defineProperties(detail, {
		scrollHeight: { value: 400 },
		clientHeight: { value: 80 },
	});
	detail.scrollTop = 40;
	hook.layout.retainNavigation()();
	hook.readerInput(-80, { target: detail });
	hook.readerInput(-80, { ctrlKey: true });
	scroller.addEventListener("wheel", (event) => event.preventDefault(), {
		capture: true,
		once: true,
	});
	hook.readerInput();
	assert.equal(hook.layout.heldId(), "held-row");
	detail.scrollTop = 0;
	hook.readerInput(-80, { target: detail });
	assert.equal(hook.layout.heldId(), null, "wheel can chain at the boundary");
});

test("a streaming layout cannot write against native transcript paging", async (t) => {
	// The End offsets and 10204 -> 10226 extent are from the 1,440-phrase
	// ChatPage trace. Only the geometry and Chromium's native steps are supplied.
	for (const [key, from, first, next] of [
		["ArrowUp", 0, -1.5, -40],
		["ArrowDown", -40, -38.5, 0],
		["PageUp", 0, -4, -320],
		["PageDown", -1500, -1496, -1180],
		["End", -2839, -2814.5, 0],
	]) {
		await t.test(key, (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const hook = mountHook({
				...START_OPTIONS,
				scrollTop: from,
				scrollHeight: 10204,
			});
			try {
				hook.scroller.tabIndex = 0;
				hook.scroller.focus();
				if (from !== 0) {
					hook.scrollEvent();
					t.mock.timers.tick(SETTLE_MS);
					assert.equal(hook.layout.heldId(), "held-row");
				}
				assert.equal(hook.keyDown(key), true, "native key not prevented");
				assert.equal(
					hook.layout.nativeKeyActive(),
					true,
					"waiting for departure",
				);
				t.mock.timers.tick(SETTLE_MS / 2);
				reach(hook, first);
				t.mock.timers.tick(SETTLE_MS / 2); // input quiet, still scrolling
				// A token commits between two frames of Chromium's key animation.
				// Writing even just the growth here cancels the rest of that trip.
				hook.layout.begin();
				hook.setScrollHeight(10226);
				hook.setRowTop(98);
				hook.layout.commit();
				hook.triggerResize();
				assert.equal(hook.scrollTop, first, "no correction between frames");
				assert.equal(hook.layout.nativeKeyActive(), true, "still moving");
				reach(hook, next);
				hook.emitInput("scrollend");
				assert.equal(hook.layout.nativeKeyActive(), false, "landed");
				hook.growAboveAnchor();
				assert.equal(
					hook.scrollTop,
					next === 0 ? 0 : next + 24,
					"new growth preserves the destination, including the tail",
				);
			} finally {
				hook.close();
			}
		});
	}
});

test("only native travel can finish a page through streaming growth", async (t) => {
	for (const key of ["PageUp", "PageDown", "End"]) {
		for (const scenario of [
			"click",
			"growth",
			"mid-growth",
			"busy",
			"delayed",
		]) {
			await t.test(`${key} after ${scenario}`, (t) => {
				t.mock.timers.enable({ apis: ["setTimeout"] });
				let now = 9000;
				t.mock.method(performance, "now", () => now);
				const step = (ms) => {
					now += ms;
					t.mock.timers.tick(ms);
				};
				const hook = mountHook({
					...START_OPTIONS,
					scrollTop: -1757.5,
					scrollHeight: 10361,
				});
				t.after(hook.close);
				hook.scroller.tabIndex = 0;
				hook.scroller.focus();
				hook.scrollEvent();
				step(SETTLE_MS);
				assert.equal(hook.layout.heldId(), "held-row");
				if (scenario === "click") {
					hook.pointerDown();
					hook.pointerUp();
					step(65);
				}
				assert.equal(hook.keyDown(key), true);
				if (scenario === "growth") {
					// A trusted Chromium trace: scrollend before the first scroll,
					// then another at the same position. All 22px are new content.
					hook.setScrollHeight(10383);
					hook.setScrollTop(-1779.5);
					hook.emitInput("scrollend");
					hook.scrollEvent();
					hook.emitInput("scrollend");
					hook.layout.begin();
					assert.equal(hook.layout.heldId(), null, "not a landing");
				}
				step(scenario === "delayed" ? 132 : 16);
				reach(hook, hook.scrollTop + (key === "PageUp" ? -24.5 : 24.5));
				if (scenario === "busy") step(132);
				if (scenario === "mid-growth") {
					hook.setScrollHeight(10383);
					reach(hook, hook.scrollTop - 22);
					hook.emitInput("scrollend");
				}
				const before = hook.scrollTop;
				hook.layout.begin();
				hook.setScrollHeight(10428);
				hook.setRowTop(98);
				hook.layout.commit();
				hook.triggerResize();
				assert.equal(hook.scrollTop, before, "no competing writer");
				const landing = key === "End" ? 0 : key === "PageUp" ? -2100 : -1400;
				reach(hook, landing);
				hook.emitInput("scrollend");
				hook.growAboveAnchor();
				assert.equal(hook.scrollTop, landing === 0 ? 0 : landing + 24);
			});
		}
	}
});

test("focused End uses the page's cancellable jump through the growing reply", async (t) => {
	for (const finish of ["land", "wheel", "drag", "PageUp", "switch"]) {
		await t.test(finish, (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			let now = 9000;
			t.mock.method(performance, "now", () => now);
			const hook = mountHook({
				...START_OPTIONS,
				withJump: true,
				scrollTop: 0,
				scrollHeight: 10361,
			});
			t.after(hook.close);
			const step = (ms) => {
				now += ms;
				act(() => t.mock.timers.tick(ms));
				hook.flushFrames();
			};
			const { scroller } = hook;
			scroller.tabIndex = 0;
			scroller.focus();
			assert.equal(hook.keyDown("PageUp"), true);
			hook.setScrollTop(-2.5);
			hook.emitInput("scrollend"); // arrived before the first scroll event
			hook.scrollEvent();
			hook.layout.begin();
			assert.equal(hook.layout.heldId(), null);
			reach(hook, -1757.5);
			hook.emitInput("scrollend");
			hook.pointerDown();
			hook.pointerUp();
			step(65);
			assert.equal(hook.keyDown("End"), false, "one owner, not two");
			hook.setScrollHeight(10383);
			hook.setScrollTop(-1779.5);
			hook.emitInput("scrollend");
			hook.scrollEvent();
			step(32);
			hook.growAboveAnchor();
			step(132);
			assert.ok(hook.scrollTop > -1757.5 && hook.scrollTop < 0);
			if (finish === "wheel") hook.readerInput(-80);
			if (finish === "drag") hook.pointerDown();
			if (finish === "PageUp") assert.equal(hook.keyDown("PageUp"), true);
			if (finish === "switch") hook.setSessionKey("other");
			if (finish !== "land") reach(hook, -800);
			step(600);
			if (finish === "land") {
				hook.scrollEvent();
				hook.growAboveAnchor();
				hook.layout.begin();
				hook.setScrollHeight(12756);
				hook.layout.commit();
				assert.equal(hook.scrollTop, 0);
			} else assert.equal(hook.scrollTop, -800, "later input owns the offset");
		});
	}
});

test("a near-wall PageUp defers a local reveal until native landing", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 9000;
	t.mock.method(performance, "now", () => now);
	const hook = mountHook({
		...START_OPTIONS,
		hiddenRows: 120,
		scrollTop: -8680,
		scrollHeight: 10204,
	});
	t.after(hook.close);
	hook.scrollEvent();
	t.mock.timers.tick(SETTLE_MS);
	assert.equal(hook.layout.heldId(), "held-row");
	assert.equal(hook.keyDown("PageUp"), true);
	for (let i = 1; i <= 8; i++) {
		now += 16;
		t.mock.timers.tick(16);
		reach(hook, -8680 - 45 * i);
		hook.flushFrames();
	}
	assert.equal(hook.widenCalls, 0);
	hook.layout.begin();
	hook.setRowTop(98);
	hook.layout.commit();
	assert.equal(hook.scrollTop, -9040);
	hook.emitInput("scrollend");
	hook.flushFrames();
	assert.equal(hook.widenCalls, 1, "deferred demand is still spent");
});

test("a repeated native page yields to wheel input, a flight or a new view", async (t) => {
	for (const [name, interrupt] of [
		["wheel", (hook) => hook.readerInput(80)],
		[
			"drag",
			(hook) => {
				hook.pointerDown();
				reach(hook, -90);
				reach(hook, -100);
			},
		],
		["flight", (hook) => startFlight(hook).cancel()],
		["switch", (hook) => hook.setSessionKey("other-view")],
	]) {
		await t.test(name, () => {
			const hook = mountHook(START_OPTIONS);
			try {
				hook.keyDown("PageUp");
				reach(hook, -80);
				hook.keyDown("PageUp", { repeat: true });
				hook.emitInput("scrollend"); // previous key, no new motion yet
				reach(hook, -100);
				hook.layout.begin();
				assert.equal(hook.layout.heldId(), null, "repeat still owns motion");
				interrupt(hook);
				hook.layout.begin();
				hook.setRowTop(110);
				hook.layout.commit();
				assert.equal(hook.scrollTop, -110, "layout can correct again");
			} finally {
				hook.close();
			}
		});
	}
});

test("growth alone cannot keep a motionless key active or starve near-edge demand", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 9000;
	t.mock.method(performance, "now", () => now);
	const hook = mountHook({
		...START_OPTIONS,
		hiddenRows: 120,
		scrollTop: -9040, // 364px from the wall, inside the 400px prefetch zone
		scrollHeight: 10204,
	});
	t.after(hook.close);
	hook.scroller.tabIndex = 0;
	hook.scroller.focus();
	hook.keyDown("ArrowUp");
	for (let i = 1; i <= 4; i++) {
		now += SETTLE_MS / 4;
		t.mock.timers.tick(SETTLE_MS / 4);
		hook.setScrollHeight(10204 + i * 22);
		reach(hook, -9040 - i * 22);
		hook.emitInput("scrollend");
		hook.flushFrames();
	}
	assert.equal(hook.layout.nativeKeyActive(), false);
	assert.equal(hook.widenCalls, 1);
});

test("clamped and motionless PageUp presses cannot strand a suspended hold", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const hook = mountHook({ ...START_OPTIONS, scrollTop: -200 });
	try {
		hook.keyDown("PageUp");
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, -176, "clamped reader held immediately");
		hook.keyDown("PageUp");
		// No native scroll or scrollend. The input's own settle must release it.
		t.mock.timers.tick(SETTLE_MS);
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, -152, "motionless key released at settle");
	} finally {
		hook.close();
	}
});

test("only plain scroller paging keys relinquish a reader's hold", () => {
	const hook = mountHook({ ...START_OPTIONS, withJump: true });
	try {
		const { scroller } = hook;
		scroller.tabIndex = 0;
		scroller.focus();
		const doc = scroller.ownerDocument;
		const target = scroller.appendChild(doc.createElement("textarea"));
		hook.layout.retainNavigation()(); // rebase a standing reader hold
		for (const key of ["End", "PageUp", "PageDown", "ArrowUp", "ArrowDown"]) {
			for (const options of [
				{ target },
				{ shiftKey: true },
				{ ctrlKey: true },
				{ metaKey: true },
				{ altKey: true },
				{ isComposing: true },
			]) {
				assert.equal(hook.keyDown(key, options), true);
				assert.equal(hook.layout.heldId(), "held-row");
			}
		}
		scroller.addEventListener("keydown", (event) => event.preventDefault(), {
			capture: true,
			once: true,
		});
		assert.equal(hook.keyDown("End"), false);
		assert.equal(hook.layout.heldId(), "held-row");
		const row = scroller.querySelector("[data-record-id]");
		row.textContent = "selected";
		doc.getSelection().selectAllChildren(row);
		assert.equal(doc.getSelection().isCollapsed, false);
		assert.equal(hook.keyDown("End"), true);
		assert.equal(hook.layout.heldId(), "held-row");
	} finally {
		hook.close();
	}
});

test("a stale scrollend cannot consume the next PageUp in a burst", () => {
	const hook = mountHook(START_OPTIONS);
	try {
		hook.keyDown("PageUp");
		reach(hook, -130);
		hook.keyDown("PageUp");
		hook.emitInput("scrollend"); // the interrupted previous animation
		reach(hook, -170);
		assert.equal(hook.showConversationStart, false);
		reach(hook, -200);
		assert.equal(hook.showConversationStart, true);
	} finally {
		hook.close();
	}
});

test("PageUp survives a reveal and an own correction at the old clamp", () => {
	const hook = mountHook({ ...START_OPTIONS, hasMore: true });
	try {
		hook.keyDown("PageUp");
		reach(hook, -200);
		assert.equal(hook.showConversationStart, false, "only the window top");
		hook.keyDown("PageUp");
		hook.presentHistory(exhaustedPage);
		hook.ownWrite(-200);
		hook.scrollEvent();
		hook.triggerResize();
		hook.emitInput("scrollend");
		assert.equal(
			hook.showConversationStart,
			false,
			"own write at the new clamp",
		);
		// In the real scroll animation a correction can move back into range
		// before the reader's next native motion reaches the new clamp.
		hook.ownWrite(100);
		hook.scrollEvent();
		reach(hook, -400);
		assert.equal(hook.showConversationStart, true, "the key finished the trip");
	} finally {
		hook.close();
	}
});

test("PageUp credits only extra travel after a final reveal and correction", async (t) => {
	for (const [name, correction, nativeArrival] of [
		["coalesced native arrival", -80, true],
		["correction to the clamp only", -200, false],
		["extent and clamp only", null, false],
	]) {
		await t.test(name, () => {
			const hook = mountHook({ ...START_OPTIONS, hasMore: true });
			try {
				hook.keyDown("PageUp");
				reach(hook, -200);
				hook.keyDown("PageUp");
				hook.presentHistory(exhaustedPage);
				if (correction !== null) hook.ownWrite(correction);
				if (nativeArrival || correction === null) hook.setScrollTop(-400);
				assert.equal(hook.scrollTop, -400);
				assert.equal(hook.showConversationStart, false);
				// The first scroll notification arrives before ResizeObserver.
				hook.scrollEvent();
				assert.equal(hook.showConversationStart, nativeArrival);
				hook.triggerResize();
				assert.equal(hook.showConversationStart, nativeArrival);
			} finally {
				hook.close();
			}
		});
	}
});

test("a completed partial PageUp cannot later claim passive arrival", () => {
	const hook = mountHook(START_OPTIONS);
	try {
		hook.keyDown("PageUp");
		reach(hook, -150);
		hook.emitInput("scrollend");
		reach(hook, -200);
		assert.equal(hook.showConversationStart, false);
	} finally {
		hook.close();
	}
});

test("a held scrollbar drag survives the final page and its layout offset", () => {
	const hook = mountHook({ ...START_OPTIONS, hasMore: true });
	try {
		hook.pointerDown();
		reach(hook, -200);
		hook.presentHistory(exhaustedPage);
		hook.triggerResize();
		hook.ownWrite(-80);
		hook.scrollEvent();
		hook.emitInput("scrollend");
		hook.pointerUp("pointerup", 2); // a different pointer does not end the drag
		assert.equal(
			hook.showConversationStart,
			false,
			"final page is not arrival",
		);
		reach(hook, -400);
		assert.equal(hook.showConversationStart, true, "drag reached the true top");
	} finally {
		hook.close();
	}
});

test("drag release reconciles only native arrival already applied by pointerup", async (t) => {
	for (const mode of [
		"pointerup",
		"pointercancel",
		"blur",
		"navigation active",
		"navigation released",
		"geometry mismatch",
		"own correction",
		"motion after release",
	]) {
		await t.test(mode, () => {
			const hook = mountHook(START_OPTIONS);
			try {
				hook.pointerDown();
				reach(hook, -170);
				const releaseNavigation = mode.startsWith("navigation")
					? hook.layout.retainNavigation()
					: undefined;
				if (mode === "geometry mismatch") hook.setScrollHeight(1010);
				if (mode === "own correction") hook.ownWrite(-30);
				else if (mode !== "motion after release")
					hook.setScrollTop(mode === "geometry mismatch" ? -210 : -200);
				if (mode === "navigation released") releaseNavigation();
				assert.equal(hook.showConversationStart, false);
				hook.pointerUp(
					mode === "pointercancel" || mode === "blur" ? mode : "pointerup",
				);
				assert.equal(hook.showConversationStart, mode === "pointerup");
				if (mode === "navigation active") releaseNavigation();
				if (mode === "motion after release") hook.setScrollTop(-200);
				hook.scrollEvent();
				assert.equal(hook.showConversationStart, mode === "pointerup");
			} finally {
				hook.close();
			}
		});
	}
});

test("a released or cancelled scroll press cannot claim passive arrival", async (t) => {
	for (const release of ["pointerup", "pointercancel"]) {
		await t.test(release, () => {
			const hook = mountHook(START_OPTIONS);
			try {
				hook.pointerDown();
				hook.pointerUp(release);
				reach(hook, -200);
				assert.equal(hook.showConversationStart, false);
			} finally {
				hook.close();
			}
		});
	}
});

test("navigation cannot spend a drag sample, including an event after release", () => {
	const hook = mountHook(START_OPTIONS);
	try {
		hook.pointerDown();
		const release = hook.layout.retainNavigation();
		try {
			reach(hook, -200);
			assert.equal(hook.showConversationStart, false, "leased write at top");
			hook.setScrollTop(-100);
		} finally {
			release();
		}
		hook.scrollEvent();
		const releaseAtTop = hook.layout.retainNavigation();
		hook.setScrollTop(-200);
		releaseAtTop();
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"deferred navigation scroll",
		);
		reach(hook, -170);
		reach(hook, -200);
		assert.equal(
			hook.showConversationStart,
			true,
			"still-held drag can finish",
		);
	} finally {
		hook.close();
	}
});

test("columns that fit without the history box cannot reveal the start", () => {
	const hook = mountHook({ ...START_OPTIONS, scrollHeight: 844, scrollTop: 0 });
	try {
		assert.equal(hook.compactStartSlot, true, "fresh short view needs no box");
		hook.readerInput();
		hook.setScrollTop(-44);
		hook.scrollEvent();
		assert.equal(hook.showConversationStart, false, "only the box overflows");
		hook.setScrollHeight(850);
		hook.triggerResize();
		assert.equal(hook.compactStartSlot, false, "overflow needs the reserve");
		hook.readerInput();
		hook.setScrollTop(-50);
		hook.scrollEvent();
		assert.equal(hook.showConversationStart, true, "actual rows overflow now");
		hook.setClientHeight(850);
		hook.triggerResize();
		assert.equal(hook.showConversationStart, false, "viewport now fits");
		assert.equal(
			hook.compactStartSlot,
			false,
			"do not move an established row",
		);
	} finally {
		hook.close();
	}
});

test("closing paused to-dos returns a short view's borrowed history space before paint", () => {
	const hook = mountHook({ ...START_OPTIONS, scrollHeight: 800, scrollTop: 0 });
	try {
		assert.equal(hook.compactStartSlot, true);
		const plan = document.createElement("section");
		plan.dataset.inlineTodos = "paused";
		hook.scroller.append(plan);
		hook.setScrollHeight(1000);
		hook.triggerResize();
		assert.equal(
			hook.compactStartSlot,
			false,
			"the reader can reach the start",
		);
		assert.equal(hook.showConversationStart, false, "not a paging gesture");

		plan.remove();
		hook.setScrollHeight(800);
		hook.render();
		assert.equal(hook.compactStartSlot, true, "don't wait for another resize");
		assert.equal(hook.asked, 0);

		// Real history growth still establishes a permanent reserve.
		hook.setScrollHeight(1000);
		hook.triggerResize();
		assert.equal(hook.compactStartSlot, false);
		hook.setScrollHeight(800);
		hook.triggerResize();
		assert.equal(hook.compactStartSlot, false);
	} finally {
		hook.close();
	}
});

test("a short last page keeps the reserve that painted the paging action", () => {
	const hook = mountHook({
		...START_OPTIONS,
		hasMore: true,
		scrollHeight: 800,
	});
	try {
		assert.equal(hook.slotState, "idle");
		assert.equal(hook.compactStartSlot, false);
		hook.setHasMore(false);
		assert.equal(hook.slotState, "exhausted");
		assert.equal(hook.compactStartSlot, false, "do not move the oldest row");
		assert.equal(hook.showConversationStart, false);
	} finally {
		hook.close();
	}
});

test("only the same-session cached handoff retains the reserve across an epoch", async (t) => {
	const mountCached = () =>
		mountHook({
			...START_OPTIONS,
			cachedStartReserve: true,
			scrollHeight: 800,
			scrollTop: 0,
		});
	const replacement = {
		...exhaustedPage,
		scrollHeight: 800,
		viewEpoch: 1,
		cachedStartReserve: false,
	};
	for (const [name, next, compact] of [
		["authoritative snapshot", replacement, false],
		["session switch", { ...replacement, sessionKey: "new-session" }, true],
	]) {
		await t.test(name, () => {
			const hook = mountCached();
			try {
				assert.equal(
					hook.compactStartSlot,
					false,
					"the cached paint had a reserve",
				);
				hook.presentHistory(next);
				assert.equal(hook.compactStartSlot, compact);
				assert.equal(hook.showConversationStart, false);
			} finally {
				hook.close();
			}
		});
	}
	await t.test("clear then fresh paint", () => {
		const hook = mountCached();
		try {
			hook.presentHistory({ ...replacement, rowCount: 0 });
			hook.presentHistory(replacement);
			assert.equal(
				hook.compactStartSlot,
				true,
				"fresh view inherits no reserve",
			);
		} finally {
			hook.close();
		}
	});
});

test("restore, a stale gesture, or a passive geometry clamp cannot claim the start", () => {
	const hook = mountHook({ ...START_OPTIONS, scrollTop: -200 });
	try {
		hook.readerInput();
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"restored top did not move",
		);
		hook.setScrollTop(-100);
		hook.scrollEvent();
		hook.readerInput();
		hook.ownWrite(-100);
		hook.scrollEvent();
		assert.equal(hook.showConversationStart, false, "acknowledged restoration");
		hook.setScrollTop(-120);
		hook.scrollEvent();
		hook.readerInput();
		hook.emitInput("scrollend");
		hook.setScrollTop(-200);
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"an ended gesture cannot be spent",
		);
		hook.setScrollTop(-160);
		hook.scrollEvent();
		hook.pointerDown();
		hook.setScrollHeight(1010);
		hook.setScrollTop(-210);
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"the extent supplied the motion",
		);
		hook.setScrollTop(-150);
		hook.scrollEvent();
		hook.readerInput();
		hook.setScrollTop(-210);
		hook.scrollEvent();
		assert.equal(hook.showConversationStart, true);
		hook.setSessionKey("selection-changed");
		assert.equal(
			hook.showConversationStart,
			false,
			"new view at the same offset",
		);
	} finally {
		hook.close();
	}
});

/*
 * A scroll-to-tail flight on the mounted hook's scroller, on its own clock.
 * Bundled with the hook so the driver finds the sink the hook registered (one
 * module instance, one registry) - which is the integration under test.
 */
function startFlight(hook) {
	let clock = 0;
	let queued = null;
	const outcomes = [];
	const env = {
		raf: (cb) => {
			queued = cb;
			return 1;
		},
		caf: () => {
			queued = null;
		},
		now: () => clock,
		reducedMotion: () => false,
	};
	const cancel = scrollToTail(hook.scroller, env, (o) => outcomes.push(o));
	return {
		outcomes,
		cancel,
		/** One flight frame, then the `scroll` event its write fires. */
		step(ms = 16) {
			clock += ms;
			const cb = queued;
			queued = null;
			const before = hook.scrollTop;
			cb?.(clock);
			if (hook.scrollTop !== before) hook.scrollEvent();
		},
		pending: () => queued !== null,
	};
}

const openingSkeleton = {
	rowCount: 0,
	hiddenRows: 0,
	hasMore: false,
	hydrationProven: false,
	scrollTop: 0,
	scrollHeight: 800,
	openingPresentation: "pending",
};
const skinnyPage = {
	rowCount: 60,
	hiddenRows: 30,
	hasMore: true,
	hydrationProven: true,
	scrollHeight: 800,
	openingPresentation: "ready",
};

for (const hiddenRows of [30, 0]) {
	const source = hiddenRows ? "local window before durable" : "durable";
	test(`a skinny authoritative opening after its empty frame fills from ${source} history`, async () => {
		const hook = mountHook(openingSkeleton);
		try {
			// mountHook already drained the empty frame: no rows and no older source yet.
			assert.deepEqual([hook.widenCalls, hook.asked], [0, 0]);
			// The page counts canonical rows; a collapsed run has little visual height.
			hook.presentHistory({ ...skinnyPage, hiddenRows });
			await act(async () => hook.flushFrames());
			assert.deepEqual(
				[hook.widenCalls, hook.asked],
				hiddenRows ? [1, 0] : [0, 1],
				"the first authoritative underfill should widen/ask once without a gesture",
			);
			assert.equal(
				hook.scrollTop,
				0,
				"opening stays anchored to the newest row",
			);
		} finally {
			hook.close();
		}
	});
}

test("a cached paint cannot spend the opening fill; the live page can", async () => {
	const hook = mountHook({
		...skinnyPage,
		scrollTop: 0,
		openingPresentation: "pending",
	});
	try {
		assert.deepEqual([hook.widenCalls, hook.asked], [0, 0]);
		hook.presentHistory(skinnyPage);
		await act(async () => hook.flushFrames());
		assert.deepEqual([hook.widenCalls, hook.asked], [1, 0]);
	} finally {
		hook.close();
	}
});

test("backfill respects restored skip, empty state, off-tail scroll, and defers during active reader input", async () => {
	const controls = [
		["full opening (>= 2 viewports)", { ...skinnyPage, scrollHeight: 1600 }],
		["restored reader (skip)", { ...skinnyPage, openingPresentation: "skip" }],
		[
			"empty new chat (skip)",
			{ ...openingSkeleton, openingPresentation: "skip" },
		],
		["off-tail reader", { ...skinnyPage, scrollTop: -200, scrollHeight: 1200 }],
		["reader input during the open", openingSkeleton],
	];
	for (const [name, first] of controls) {
		const hook = mountHook({ scrollTop: 0, ...first });
		try {
			if (name === "reader input during the open") {
				hook.readerInput();
				await act(async () => hook.flushFrames());
				hook.presentHistory(skinnyPage);
				await act(async () => hook.flushFrames());
			} else if (
				name === "restored reader (skip)" ||
				name === "empty new chat (skip)"
			) {
				hook.presentHistory({ ...skinnyPage, openingPresentation: "skip" });
				await act(async () => hook.flushFrames());
			} else if (name === "full opening (>= 2 viewports)") {
				hook.presentHistory({ ...skinnyPage, scrollHeight: 1600 });
				await act(async () => hook.flushFrames());
			} else {
				hook.presentHistory({ ...skinnyPage, scrollHeight: 1200 });
				await act(async () => hook.flushFrames());
			}
			assert.deepEqual([hook.widenCalls, hook.asked], [0, 0], name);
		} finally {
			hook.close();
		}
	}
});

test("a new view epoch cannot inherit an old opening decision", async () => {
	const hook = mountHook({ ...skinnyPage, scrollTop: 0, scrollHeight: 1600 });
	try {
		assert.deepEqual([hook.widenCalls, hook.asked], [0, 0]);
		hook.presentHistory({ ...openingSkeleton, viewEpoch: 1 });
		await act(async () => hook.flushFrames());
		hook.presentHistory(skinnyPage);
		await act(async () => hook.flushFrames());
		assert.deepEqual([hook.widenCalls, hook.asked], [1, 0]);
	} finally {
		hook.close();
	}
});

test("an explicit history press works across a tiny tail-overlapping scroll range", async () => {
	// When backfill is skipped (e.g. restored/bounded), a tiny scroll range still
	// puts the older edge inside tail tolerance; explicit control presses win.
	const hook = mountHook({
		hiddenRows: 30,
		scrollTop: 0,
		scrollHeight: 802,
		openingPresentation: "skip",
	});
	try {
		assert.deepEqual(
			[hook.widenCalls, hook.asked],
			[0, 0],
			"skipped opens do not auto-fill",
		);
		hook.setScrollTop(-2);
		hook.readerInput();
		hook.requestReveal();
		assert.deepEqual(
			[hook.widenCalls, hook.asked],
			[0, 0],
			"wheel and Home keep the tail guard",
		);
		hook.requestOlder();
		await act(async () => hook.flushFrames());
		assert.deepEqual(
			[hook.widenCalls, hook.asked],
			[1, 0],
			"the press must widen locally even when the hard top is still in tail tolerance",
		);
	} finally {
		hook.close();
	}
});

const heldPageOutcome = {
	kind: "applied",
	newRecords: skinnyPage.hiddenRows,
	exhausted: false,
};

for (const overlapsOlderEdge of [true, false]) {
	const edge = overlapsOlderEdge
		? "at the older edge"
		: "away from the older edge";
	test(`a durable page held behind the window at the tail settles ${edge}`, async (t) => {
		const page = Promise.withResolvers();
		const hook = mountHook({
			hiddenRows: 0,
			scrollTop: -2,
			scrollHeight: 802,
			openingPresentation: "skip",
			measuresPaint: true,
			onLoadOlderOutcome: () => page.promise,
		});
		try {
			const timers = t.mock.method(
				hook.scroller.ownerDocument.defaultView,
				"setTimeout",
			);
			assert.equal(hook.slotState, "idle");
			hook.requestOlder();
			hook.flushFrames();
			assert.deepEqual(
				[hook.asked, hook.widenCalls, hook.slotState],
				[1, 0, "loading"],
			);
			const timersAfterInput = timers.mock.callCount();

			// The request spends the press before this page lands. In the short
			// case the extent is unchanged; in the refusal case its older edge
			// moved away while the reader is still at the newest rows.
			hook.presentHistory({
				...skinnyPage,
				openingPresentation: "skip",
				scrollHeight: overlapsOlderEdge ? 802 : 1000,
			});
			await act(async () => page.resolve(heldPageOutcome));
			hook.flushFrames(3);
			if (overlapsOlderEdge) {
				assert.deepEqual([hook.widenCalls, hook.slotState], [1, "loading"]);
				// The window finishes, but a condensed reveal could still paint no
				// extra line. The debt must not give that chain network authority.
				hook.setHiddenRows(0);
				hook.flushFrames(3);
				assert.equal(hook.slotState, "idle");
			} else {
				assert.deepEqual([hook.widenCalls, hook.slotState], [0, "windowed"]);
			}
			assert.equal(hook.asked, 1, "no further ask without a press");
			assert.equal(
				timers.mock.callCount(),
				timersAfterInput,
				"no debt retry at the tail",
			);
		} finally {
			hook.close();
		}
	});
}

test("newer input during an opening widen ends its invisible chain", async () => {
	const hook = mountHook({
		...openingSkeleton,
		measuresPaint: true,
		onLoadOlderOutcome: async () => ({ kind: "nothing-to-load" }),
	});
	try {
		hook.presentHistory(skinnyPage);
		hook.flushFrames();
		assert.deepEqual(
			[hook.widenCalls, hook.asked, hook.slotState],
			[1, 0, "loading"],
		);
		hook.readerInput(80);
		hook.setHiddenRows(0); // The local rows drain without changing the paint count.
		await act(async () => hook.flushFrames(4));
		assert.deepEqual(
			[hook.widenCalls, hook.asked, hook.slotState],
			[1, 0, "idle"],
		);
		hook.requestOlder();
		await act(async () => hook.flushFrames(4));
		assert.equal(hook.asked, 1, "the next explicit request still works");
	} finally {
		hook.close();
	}
});

for (const requestAgain of [false, true]) {
	const input = requestAgain ? "a fresh older press" : "only newer input";
	test(`a durable opening landing honours ${input} during the ask`, async () => {
		const page = Promise.withResolvers();
		const hook = mountHook({
			...openingSkeleton,
			measuresPaint: true,
			onLoadOlderOutcome: () => page.promise,
		});
		try {
			hook.presentHistory({ ...skinnyPage, hiddenRows: 0 });
			hook.flushFrames();
			assert.deepEqual([hook.asked, hook.widenCalls], [1, 0]);
			hook.readerInput(80);
			if (requestAgain) hook.requestOlder();
			hook.setHiddenRows(skinnyPage.hiddenRows);
			await act(async () => page.resolve(heldPageOutcome));
			hook.flushFrames(3);
			assert.deepEqual(
				[hook.asked, hook.widenCalls, hook.slotState],
				requestAgain ? [1, 1, "loading"] : [1, 0, "windowed"],
				"the landing can widen only if a request still owns the reveal",
			);
		} finally {
			hook.close();
		}
	});
}

test("the mounted paging hook holds layout growth but yields to later reader input", () => {
	const layoutOnly = mountHook();
	try {
		layoutOnly.requestReveal();
		assert.equal(
			layoutOnly.widenCalls,
			1,
			"the real Home listener armed a reveal",
		);
		layoutOnly.growAboveAnchor();
		assert.equal(
			layoutOnly.scrollTop,
			-26,
			"layout-only growth is corrected by the production useLayoutEffect",
		);
	} finally {
		layoutOnly.close();
	}

	const laterInput = mountHook();
	try {
		laterInput.requestReveal();
		assert.equal(
			laterInput.widenCalls,
			1,
			"the real Home listener armed a reveal",
		);
		laterInput.readerInput();
		laterInput.growAboveAnchor();
		assert.equal(
			laterInput.scrollTop,
			-50,
			"real wheel input invalidates the hook's held sample before the row-count commit",
		);
	} finally {
		laterInput.close();
	}
});

/*
 * Round-1 review F1, at the layer it was reproduced against the pump: a
 * rule-6 widen owed because a landing happened inside the input debounce has
 * nobody to re-decide it when the landing itself returned `none` — the pump's
 * only delayed re-run for a `none` state was gated on an armed demand. The
 * pure suite can hold the debt (the policy returns it either way); only the
 * mounted hook shows whether the pump ever asks again on its own.
 *
 * TIMING NOTE, stated because the case is about a window: the landing must
 * happen within `SETTLE_MS` of the input for the debt to be unpaid at the
 * landing's own decide, which is the state the pump has to schedule for. No
 * real work happens between the two here (a wheel event, two frame flushes and
 * one prop commit), so the margin is the whole debounce; on a machine loaded
 * enough to lose 120 ms inside that, the case degenerates to the
 * already-settled path the pure suite covers and stops discriminating.
 */
test("a rule-6 debt landed inside the debounce is re-decided at the settle", async () => {
	let loads = 0;
	const hook = mountHook({
		hiddenRows: 0,
		onLoadOlder: async () => {
			loads += 1;
			return true;
		},
	});
	try {
		// Hard top: distance = scrollHeight - clientHeight - |scrollTop| = 2.
		hook.setScrollTop(-198);
		hook.readerInput();
		hook.flushFrames(4);
		assert.equal(loads, 1, "the hard-top push buys its round trip");
		// Let the fetch's promise resolve, then land the page the way the app
		// does: rows arrive, the extent grows under the reader, and the window
		// is still holding 60 of them back. The reader is now OFF the hard top
		// (distance 100) but inside the zone, which is the whole reason the
		// debt has to wait for a settle: `settled` is only free at the wall.
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollTop(-500);
		hook.setScrollHeight(1400);
		hook.setHiddenRows(60);
		hook.flushFrames(6);
		assert.equal(
			hook.widenCalls,
			0,
			"inside the debounce the debt waits rather than mounting under the reader",
		);
		// The pump must re-decide at the settle the debt is waiting for: no
		// further input, no further content change.
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(6);
		assert.equal(
			hook.widenCalls,
			1,
			"the owed widen is paid at the settle it was waiting for",
		);
	} finally {
		hook.close();
	}
});

/*
 * THE STANDING READER-HOLD (fold rounds, 2026-09-27). The reveal-armed hold
 * above was bounded to the reveal's settling window, so the case the operator's
 * report names - a layout change with NO reveal behind it, like a fold's body
 * collapsing - found no sample and dragged every settled row in one frame
 * (measured on the rig: `rows moved 228` at a turn end, and a 217px viewport
 * jump away from the tail). The invariant now: while the reader is away from
 * the tail, the place their last gesture left the scroll at is held across
 * layout changes, refreshed once the gesture settles, and dropped again when
 * they return to the tail.
 */
test("after the reader's gesture settles, a later layout change is corrected again", async () => {
	// `hasMore: false` and no hidden rows: no page can be dispatched, so no
	// fetch-armed `holdAnchor` exists and any correction here is the STANDING
	// sample's - the thing this test is about.
	const hook = mountHook({ hiddenRows: 0, hasMore: false });
	try {
		hook.setScrollTop(-200);
		hook.readerInput();
		// The gesture settles: the rearm fires on its own timer (the same
		// SETTLE_MS the policy debounces input with), and nothing about the
		// settle itself may move the reader.
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);
		assert.equal(hook.scrollTop, -200, "the settle itself writes nothing");
		// A collapse-shaped change: the extent shrinks and the held row is
		// dragged down 24px. The correction must land it back where the reader
		// left it.
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			-176,
			"the standing sample absorbs the change after a settle",
		);
	} finally {
		hook.close();
	}
});

test("the layout coordinator never erases a deliberate 10px tail-away scroll", () => {
	const hook = mountHook();
	try {
		hook.setScrollTop(0);
		hook.layout.begin();
		hook.setScrollTop(-10);
		hook.scrollEvent();
		hook.layout.commit();
		assert.equal(hook.scrollTop, -10);
		// A new transaction must not reinterpret the policy's 24px ownership
		// epsilon as a tail snap after that input revision has settled.
		hook.layout.begin();
		hook.layout.commit();
		assert.equal(hook.scrollTop, -10);
		hook.setScrollTop(0);
		hook.layout.begin();
		hook.setScrollTop(-0.25);
		hook.scrollEvent();
		hook.layout.commit();
		hook.layout.begin();
		hook.layout.commit();
		assert.equal(
			hook.scrollTop,
			-0.25,
			"subpixel reader input is not a tail pin",
		);
	} finally {
		hook.close();
	}
});

test("a layout change at the tail is not fought - the tail follows", async () => {
	const hook = mountHook({ hiddenRows: 0, hasMore: false });
	try {
		// Establish the standing sample away from the tail...
		hook.setScrollTop(-200);
		hook.readerInput();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);
		// ...then the reader returns to the newest end and content changes. The
		// tail gate must both refuse the correction and drop the sample: at the
		// tail the newest content is pinned, and holding anything there would
		// fight the following the transcript wants.
		hook.setScrollTop(0);
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, 0, "no correction is written at the tail");
	} finally {
		hook.close();
	}
});

/*
 * Round 1, R1-1: the reveal hold's expiry hand-over.
 *
 * The reveal-armed hold is FINITE, and past its window the reader's place has
 * to convert to a STANDING sample - that hand-over is what lets a motion the
 * hold missed (anything non-input: a browser re-clamp, a re-anchor) become the
 * new place rather than being reverted by the next correction. The guard in
 * `refreshReaderHold` read only `Number.isFinite(until)`, so an EXPIRED hold
 * kept returning: the expiry arm's hand-over was a no-op and the settle re-read
 * was blocked, and the next correction added the motion's own size back. This
 * case pins the adopted reading: `-26` (the grow's 24 absorbed against the
 * post-motion place) where the blocked reading ends `-2` (pre-motion sample, so
 * the correction undoes the motion too).
 */
test("an expired reveal hold hands over at the settle, and the later grow adopts the post-motion place", async () => {
	const hook = mountHook();
	try {
		hook.requestReveal();
		assert.equal(
			hook.widenCalls,
			1,
			"the real Home listener armed a reveal, so the finite hold exists",
		);
		// Past the hold's window: `ANCHOR_HOLD_MS` is over and the finite sample
		// is still in `anchor.current` (only input, the tail gate or a switch
		// clears it early).
		await new Promise((resolve) => setTimeout(resolve, ANCHOR_HOLD_MS + 100));
		// A non-input viewport motion with a `scroll` event: the held row is
		// dragged 24px down the viewport and the settle re-read is armed.
		hook.viewportMotion(24);
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		// A later layout change. The correction must absorb ITS 24px against the
		// post-motion place - `-50 + 24` lands at `-26` - rather than against the
		// pre-motion sample the expired hold kept, which would undo the motion
		// too and land at `-2`.
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			-26,
			"the standing hand-over adopts the post-motion place, so the grow corrects only its own 24px",
		);
	} finally {
		hook.close();
	}
});
/*
 * THE FAILED ROW HAS ONE OWNER: THE SESSION HOOK (loader-continuity R2).
 *
 * Before this the pump kept its own `failed` state and set it from `!ok` on ANY
 * non-applied result. `false` was also "someone else is loading" and "the session
 * changed in flight", so a healthy conversation could paint the red "Could not
 * load earlier messages" row; and a failure from the align fetch, the jump walk
 * or the mentioned-files scan never reached the row at all. These cases pin the
 * new contract at the mounted hook: the row follows `olderFailed`, and only a REAL
 * `failed` outcome from the pump counts toward the automatic budget.
 */
test("a stale or nothing-to-load outcome neither fails the row nor spends the budget", async () => {
	for (const kind of ["stale", "nothing-to-load"]) {
		let loads = 0;
		const hook = mountHook({
			hiddenRows: 0,
			onLoadOlderOutcome: async () => {
				loads += 1;
				return { kind };
			},
		});
		try {
			// Three deliberate asks: with the old `false` mapping this is exactly
			// `MAX_AUTO_ATTEMPTS` failures and the red row.
			for (let i = 0; i < 3; i++) {
				hook.requestOlder();
				hook.flushFrames(3);
				await new Promise((resolve) => setTimeout(resolve, 0));
				hook.flushFrames(3);
			}
			assert.ok(loads >= 3, `the pump asked ${loads} times`);
			assert.notEqual(
				hook.slotState,
				"failed",
				`${kind} painted the failed row`,
			);
		} finally {
			hook.close();
		}
	}
});

test("the failed row follows olderFailed, and clears the moment it does", () => {
	const hook = mountHook({ hiddenRows: 0, olderFailed: true });
	try {
		hook.flushFrames(2);
		assert.equal(
			hook.slotState,
			"failed",
			"olderFailed with nothing hidden is the failed row",
		);
		hook.setOlderFailed(false);
		hook.flushFrames(2);
		assert.notEqual(
			hook.slotState,
			"failed",
			"a later applied page clears the row without needing new input",
		);
	} finally {
		hook.close();
	}
});

/*
 * THE END CLAIM IS GATED ON PROOF (remote-load-hydration). `hasMore: false` is
 * the cursor's opinion about the conversation, and it is only true ABOUT the
 * conversation when the read that produced it could see it: a stored remote
 * session's cold open is served an empty page by a facade with no owner, and
 * the session hook refuses to count that read as proof (see
 * `sessionRowsLiveRemotely` and the proof rule in `walkTail`). These two cases
 * pin the consequence at the slot's own state machine: without proof the
 * exhausted copy must NOT render - the retry-able "not loaded" arm takes its
 * place - and with proof the end still states itself.
 */
test("an unproven end is not the end: hasMore false without hydration proof", () => {
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: false,
		hydrationProven: false,
	});
	try {
		hook.flushFrames(2);
		assert.equal(
			hook.slotState,
			"unproven",
			`hasMore false with no proof claimed exhaustion: ${hook.slotState}`,
		);
	} finally {
		hook.close();
	}
});

/*
 * AND THE PRESS ON THAT ARM IS ACKNOWLEDGED (remote-load-hydration, UX round 1
 * U1 == reviewer F4). The retry fires the same read the cold open fires, and
 * with no paint for the read's duration the row repainted byte-identical -
 * same words, same enabled control - so the one moment this change exists to
 * serve looked like a dead button. While the read is out the unproven arm
 * paints the sibling `loading` row; when it settles still unproven the arm
 * states the fact again (a proven read moves it to the end copy instead, which
 * is the case above). The session hook's own half - the walk raising and
 * clearing `historyReadPending`, and refusing to stack a second walk - is
 * pinned in `session-load-recovery.test.mjs`.
 */
test("the unproven end paints the read while it is out, then states itself again", () => {
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: false,
		hydrationProven: false,
		historyReadPending: true,
	});
	try {
		hook.flushFrames(2);
		assert.equal(
			hook.slotState,
			"loading",
			`a read out for an unproven end must paint the pending row, painted: ${hook.slotState}`,
		);
		hook.setHistoryReadPending(false);
		hook.flushFrames(2);
		assert.equal(
			hook.slotState,
			"unproven",
			`a settled-unproven read must state the fact again, painted: ${hook.slotState}`,
		);
	} finally {
		hook.close();
	}
});

test("a proven end still states itself once a page has been read", () => {
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: false,
		hydrationProven: true,
	});
	try {
		hook.flushFrames(2);
		assert.equal(
			hook.slotState,
			"exhausted",
			"a genuinely hydrated end must keep the start-of-conversation arm",
		);
	} finally {
		hook.close();
	}
});

/*
 * Loader-continuity round 1, R1-4. The session-change effect replaces the policy
 * state and arms one `continuation` - the only demand `decide` honours with no
 * gesture behind it, which is what opens a short conversation whose history has
 * more behind it and whose pane cannot scroll to make one. An outcome that then
 * resolves for the PREVIOUS conversation used to be folded into that new state:
 * a late `stale` ran `noteAborted`, which clears `continuation`, and the new
 * conversation's only way to start loading was gone.
 *
 * The order is what makes it observable: the switch is committed but its frames
 * have not run when the old page settles, so the continuation is still unspent.
 */
/*
 * Loader-continuity round 2, R2-1 - the same hazard as R1-4, one step smaller.
 * The ask's own outcome carries an epoch guard (above); the two rAF
 * continuations a landing schedules did NOT, so a landing observed across a
 * session change wrote the NEW conversation's policy state. Two frames wide
 * rather than a round trip, and benign in direction - it cannot clear
 * `continuation`, which is `true` for a freshly reset state - but it can clear
 * the new conversation's failure budget and set `pageWidenOwed` on rows that are
 * not its own, which is a widen nobody asked for.
 *
 * WHERE THE DEBT IS OBSERVABLE. `decide` refuses a bare continuation when the
 * scroller can scroll (`geo.scrollable && !(pageWidenOwed && widen)`) and spends
 * one when `pageWidenOwed` is set. So on a SCROLLABLE pane holding rows back, the
 * new conversation's own state spends nothing and the state a stale landing wrote
 * spends exactly one widen - the difference `widenCalls` reads.
 */
test("a landing observed across a session change cannot hand the new conversation a rule-6 widen", async () => {
	let settleAsk;
	const hook = mountHook({
		hiddenRows: 0,
		onLoadOlderOutcome: () =>
			new Promise((resolve) => {
				settleAsk = resolve;
			}),
	});
	try {
		// Scrollable (1400 > 800) and at the hard top: distance = 1400 - 800 - 600 = 0,
		// so the reader's own push buys the page without waiting out the debounce.
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		hook.readerInput();
		hook.flushFrames(4);
		assert.ok(settleAsk, "the hard-top push bought its page");

		// The page lands `applied`, which schedules the landing continuation; it has
		// not run yet when the reader changes conversation.
		settleAsk({ kind: "applied", newRecords: 12, exhausted: false });
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setSessionKey("session-b");
		// Rows the NEW conversation is holding back. The stale continuation reads this
		// and settles the FRESH state with `hiddenRowsAfter > 0` - rule 6's debt.
		hook.setHiddenRows(6);
		hook.flushFrames(8);
		assert.equal(
			hook.widenCalls,
			0,
			"the previous conversation's landing owes the new one nothing",
		);
	} finally {
		hook.close();
	}
});

test("a stale outcome from the conversation the reader left cannot cancel the new one's continuation", async () => {
	const asks = [];
	let settleFirst;
	const hook = mountHook({
		hiddenRows: 0,
		onLoadOlderOutcome: () =>
			new Promise((resolve) => {
				asks.push(resolve);
				if (asks.length === 1) settleFirst = resolve;
			}),
	});
	try {
		// A pane that cannot scroll (700 < 800), at its hard top, with history behind
		// it: clause L's shape. The reader's push buys the first ask.
		hook.setScrollHeight(700);
		hook.setScrollTop(0);
		hook.readerInput();
		hook.flushFrames(4);
		assert.equal(asks.length, 1, "the first conversation has a page out");

		// The reader changes conversation; its frames have not run yet.
		hook.setSessionKey("session-b");
		settleFirst({ kind: "stale" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.flushFrames(6);
		assert.equal(
			asks.length,
			2,
			"the new conversation still auto-continues: the old page's outcome is not its",
		);
	} finally {
		hook.close();
	}
});

/*
 * The DOM half's half of the visible reveal (loader-continuity 1b): `growthPx`.
 *
 * The policy cannot know whether a landing changed anything on screen - the
 * extent lives in the scroller - so the hook measures `scrollHeight` at the
 * dispatch and again at the settle and hands the policy the difference. These
 * two cases are the wiring: an extent that did NOT move inside a transcript
 * with more behind it leaves the act unanswered (the pump asks again by
 * itself), and an extent that moved ends the chain (one ask per act).
 *
 * The extent is the real DOM property here, read through the hook's own
 * `measure()`, so a hook that passed a constant would fail the second case
 * while the first still passed.
 */
const askable = (extra = {}) =>
	mountHook({
		hiddenRows: 0,
		hasMore: true,
		onLoadOlderOutcome: async () => ({
			kind: "applied",
			newRecords: 12,
			exhausted: false,
		}),
		...extra,
	});

test("an invisible landing is followed by another ask without input", async () => {
	// Hard top of a scrollable pane: 1400 - 800 - 600 = 0.
	const hook = askable();
	try {
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		hook.readerInput();
		hook.flushFrames(4);
		assert.ok(hook.asked >= 1, "the hard-top push buys its page");
		/*
		 * The page lands and the extent does NOT move: the reader saw nothing, so
		 * the pump asks again on its own. Driven to a standstill rather than one
		 * round, because the assertion is about the CHAIN and the chain is what
		 * has to stop: an unbounded one would leave the frames below queued when
		 * the harness tears its globals down.
		 */
		let last = -1;
		for (let round = 0; round < 30 && hook.asked !== last; round += 1) {
			last = hook.asked;
			await new Promise((resolve) => setTimeout(resolve, 0));
			hook.flushFrames(12);
		}
		assert.ok(
			hook.asked > 1,
			`an invisible reveal must chain (asked ${hook.asked})`,
		);
		/*
		 * THE RENDERER PATH AT ITS BOUND (QA round 1, Q-4 asked for exactly this:
		 * the policy's own test cannot see the hook's door accounting). `MAX_ACT_ASKS`
		 * is the sum one act may buy across every door; a hook that spent one ask
		 * past it would fail here.
		 */
		assert.equal(
			hook.asked,
			MAX_ACT_ASKS,
			`the chain spends the act's whole budget and stops (asked ${hook.asked})`,
		);
	} finally {
		hook.close();
	}
});

/*
 * CONTRACT PIN, NOT A REGRESSION (operator rule: a test that cannot fail is not
 * evidence - the round-3 reviewer caught exactly this shape). This case passes on
 * the pristine tree too, because a reveal that DID grow the extent was already
 * answering the act before 1b. It is here so the refund added above cannot become
 * unconditional: the discriminating half is the invisible case, which fails
 * before the change ("an invisible reveal must chain (asked 1)"). Relabelled
 * rather than deleted because a fix that refunds on EVERY settle would pass the
 * invisible case and silently break rule 2 for a visible one.
 */
/*
 * AGENT REVIEW ROUND 1, R1-3 — DISCRIMINATING, not a contract pin: before this
 * round the reveal's growth was the scroller's WHOLE `scrollHeight` delta, so a
 * live turn streaming BELOW a tail-following reader read as a visible reveal,
 * ended the chain and left the act's round trip spent. The measurement is now the
 * held row's own displacement (`sampleAnchor`/`measureHeld`), and this is that
 * exact state: the extent grows, the reader's row does not move.
 */
test("growth BELOW the reader's own row does not answer the act (R1-3)", async () => {
	const hook = askable();
	try {
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		hook.readerInput();
		hook.flushFrames(4);
		assert.equal(hook.asked, 1, "one act, one round trip");
		// A turn streams in BELOW the reader: the extent grows and the held row
		// stays exactly where it was.
		hook.setScrollHeight(2400);
		let last = -1;
		for (let round = 0; round < 30 && hook.asked !== last; round += 1) {
			last = hook.asked;
			await new Promise((resolve) => setTimeout(resolve, 0));
			hook.flushFrames(12);
		}
		assert.ok(
			hook.asked > 1,
			`the reader saw nothing of it, so the act is not answered (asked ${hook.asked})`,
		);
	} finally {
		hook.close();
	}
});

test("a visible landing answers the act: the chain stops there (contract pin)", async () => {
	const hook = askable();
	try {
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		hook.readerInput();
		hook.flushFrames(4);
		assert.equal(hook.asked, 1, "one act, one round trip");
		// The page lands and DOES move the content above the reader: the held row
		// is pushed down by the rows that arrived over it, which is what "the reader
		// saw it" means (and the extent grows with it). The next reveal therefore
		// needs a gesture of their own (rule 2 for a scrollable pane).
		hook.setScrollHeight(2400);
		hook.setRowTop(120 + 400);
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.flushFrames(12);
		assert.equal(
			hook.asked,
			1,
			"a visible reveal answers the act; nothing more is spent",
		);
	} finally {
		hook.close();
	}
});

/*
 * The completion walk's authorisation (loader-continuity 1b, spec section 7
 * clause b), asked of the hook rather than of a copy of its arithmetic: the walk
 * may ask only while the reader FOLLOWS THE TAIL and has given no input for
 * `SETTLE_MS`. Both terms are the module's own - `followingTail` comes from the
 * one geometry `decide` reads, and the quiet window from the policy's own input
 * clock - so this is the accessor the transcript calls rather than a second
 * derivation beside it.
 */
test("the walk is authorised only at the tail, and only after the input has settled", async () => {
	const hook = mountHook({ hiddenRows: 0 });
	try {
		// scroller: scrollHeight 1400, clientHeight 800. -600 from the tail is the
		// hard top (distance 0) and NOT the tail; -20 is inside TAIL_EPS_PX (24).
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		assert.equal(
			hook.mayAutoWalk(),
			false,
			"a reader up in the history is not walked on their behalf",
		);
		hook.setScrollTop(-20);
		assert.equal(
			hook.mayAutoWalk(),
			true,
			"at the tail, and quiet: the walk may ask",
		);
		hook.readerInput();
		assert.equal(
			hook.mayAutoWalk(),
			false,
			"input arms a demand; the walk waits out the settle window",
		);
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 40));
		assert.equal(
			hook.mayAutoWalk(),
			true,
			"once the input has settled the position is the whole question again",
		);
	} finally {
		hook.close();
	}
});

/*
 * A bar press's own correction must not be read as reader input (agent review
 * round 2, MINOR-3; the review could only infer it from the source).
 *
 * THE PRESS OPENS THE DRAG WINDOW. `onPointerDown` on this scroller sets
 * `dragUntil = Infinity`, so the `scroll` event a programmatic write fires takes
 * the READER branch of `onScroll` unless the write is acknowledged: it calls
 * `input(moved > 0 ? "up" : "down", ...)`, which records layout motion as the
 * reader dragging older-ward and drops the standing hold with it.
 *
 * The harness stands in for the browser's own `scroll` event after a programmatic
 * write - jsdom emits none, so a leftover acknowledgement from an earlier
 * correction would otherwise absorb the event under test and the arms below
 * would agree (`drain`).
 */
test("an acknowledged own-write is not attributed to the reader (MINOR-3)", () => {
	const hook = mountHook();
	try {
		hook.requestReveal();
		hook.growAboveAnchor();
		hook.scrollEvent(); // drain the correction's own acknowledgement
		assert.equal(hook.scrollTop, -26, "the reader's hold is standing");
		hook.pointerDown(); // the bar press
		hook.ownWrite(-30); // the press-anchor write, acknowledged
		hook.scrollEvent(); // the event that write fires
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			-8,
			"the write is our own motion: the hold survives it and the growth is corrected",
		);
	} finally {
		hook.close();
	}

	/*
	 * THE CONTROL: the same flow with the write NOT acknowledged. Without the
	 * handle the event falls to the reader path, `input("up", true)` runs, the
	 * hold is dropped, and the same growth is left uncorrected - the defect this
	 * test exists to keep out.
	 */
	const control = mountHook();
	try {
		control.requestReveal();
		control.growAboveAnchor();
		control.scrollEvent();
		control.pointerDown();
		control.ownWrite(-30, { acknowledge: false });
		control.scrollEvent();
		control.growAboveAnchor();
		assert.equal(
			control.scrollTop,
			-56,
			"unacknowledged, the write is read as reader input and the hold is dropped",
		);
	} finally {
		control.close();
	}
});

test("a paging hold finds an Ask card after its record id becomes the durable receipt", () => {
	const hook = mountHook();
	try {
		hook.requestReveal();
		const card = hook.scroller.querySelector('[data-record-id="held-row"]');
		card.dataset.askRequestId = card.dataset.recordId;
		card.dataset.recordId = "durable-ask-receipt";
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			-26,
			"the held request absorbs the 24px shift",
		);
		assert.equal(card.dataset.recordId, "durable-ask-receipt");
		assert.equal(
			hook.scroller.querySelector('[data-record-id="held-row"]'),
			null,
		);
	} finally {
		hook.close();
	}
});

test("a write that changes nothing claims nothing, so the reader's next motion is attributed (MINOR-3)", () => {
	const hook = mountHook();
	try {
		hook.requestReveal();
		hook.growAboveAnchor();
		hook.scrollEvent();
		assert.equal(hook.scrollTop, -26, "the hold is standing");
		hook.pointerDown();
		/*
		 * A clamp at the scroller's range (or a write landing on the number already
		 * there) produces no offset change, and therefore no `scroll` event to
		 * consume an acknowledgement. An unguarded `+= 1` would sit pending and
		 * swallow the reader's NEXT scroll - the same mis-attribution mirrored.
		 */
		hook.ownWrite(0);
		hook.setScrollTop(-56); // the reader's own motion, arriving right after
		hook.scrollEvent();
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			-56,
			"the reader's motion was attributed to them: no acknowledgement was left pending",
		);
	} finally {
		hook.close();
	}
});

test("R3-1: two acknowledged writes coalescing into one frame leave no claim behind", () => {
	const hook = mountHook();
	try {
		hook.requestReveal();
		hook.growAboveAnchor();
		hook.scrollEvent(); // drain the correction's own acknowledgement
		assert.equal(hook.scrollTop, -26, "the reader's hold is standing");
		hook.pointerDown(); // the bar press: the drag window is open
		/*
		 * TWO writes in one frame, which is the real shape: the hook's own
		 * `correctAnchor` and the transcript's press-anchor write share a layout
		 * phase, and the browser emits ONE `scroll` event for the pair. A counter
		 * acknowledgement spends one claim here and keeps the other, so the
		 * reader's next scroll is swallowed; an offset cannot.
		 */
		hook.ownWrite(-30);
		hook.ownWrite(10);
		hook.scrollEvent(); // the single event the pair emits
		hook.setScrollTop(-80); // the reader's own motion, right after
		hook.scrollEvent();
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			-80,
			"the reader's scroll was attributed to them, so no hold corrected it away",
		);
	} finally {
		hook.close();
	}
});

/* ------------------------------------------------------------------------ *
 * THE READER'S PAINT COUNT, AND THE TWO STATES IT CLOSES (design §5)            *
 *                                                                               *
 * The operator's report: "the full set of condensed messages don't load and     *
 * then I have to scroll which loads more but then I can't scroll past that",    *
 * plus a slot that said "Loading earlier messages" for ever, and a failure row  *
 * offered only to a reader who had already scrolled past everything. The hook   *
 * now settles a reveal in the rows it PAINTED — the count `widenTarget`         *
 * searches with, sampled through both doors — so the condensed tape (rows held  *
 * back, a widen that mounts sixty, a collapse that paints none of them) is      *
 * judged by what reached the screen rather than by an extent that grew off it.  *
 * ------------------------------------------------------------------------ */

test("a condensed widen that paints nothing chains on, with no further input", async () => {
	const hook = mountHook({
		hiddenRows: 600,
		hasMore: true,
		// The reader's screen, constant across every reveal: what a condensed
		// transcript looks like from the outside.
		measuresPaint: true,
		onLoadOlder: async () => true,
	});
	try {
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		// Forty rows on screen and forty after every reveal: the condensed tape.
		hook.setPaintedRows(40);
		hook.readerInput();
		hook.flushFrames(4);
		assert.equal(hook.widenCalls, 1, "the hard-top push buys its widen");

		let last = -1;
		for (let round = 0; round < 3 && hook.widenCalls !== last; round += 1) {
			last = hook.widenCalls;
			hook.flushFrames(12);
		}
		assert.ok(
			hook.widenCalls > 1,
			`the chain carries on with no gesture (widenCalls ${hook.widenCalls})`,
		);

		/*
		 * And when the window has nothing left to hold back, the network is reached
		 * on the same terms — still with no gesture. The chain is deliberately cut
		 * short of its own bound here (`MAX_CHAIN_REVEALS`), because an act that has
		 * spent its whole budget legitimately stops and waits for the reader: the
		 * point is that the DOOR changes, not that an act is unbounded.
		 */
		hook.setHiddenRows(0);
		let lastAsked = -1;
		for (let round = 0; round < 24 && hook.asked !== lastAsked; round += 1) {
			lastAsked = hook.asked;
			await new Promise((resolve) => setTimeout(resolve, 0));
			hook.flushFrames(12);
		}
		assert.ok(
			hook.asked >= 1,
			`the window emptied, so the network is asked with no further gesture (asked ${hook.asked})`,
		);
	} finally {
		hook.close();
	}
});

test('a REJECTING loader neither strands the slot at "loading" nor kills the pump', async () => {
	let loads = 0;
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: true,
		onLoadOlderOutcome: async () => {
			loads += 1;
			throw new Error("backend down");
		},
	});
	try {
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		hook.readerInput();
		hook.flushFrames(4);
		assert.equal(loads, 1, "the hard-top push buys its round trip");
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.flushFrames(6);
		assert.notEqual(
			hook.slotState,
			"loading",
			"a rejected loader must not pin the loading paint for ever",
		);
		/*
		 * And the pump is alive: the reader's own retry — the deliberate act the
		 * slot's failure row offers — still buys its load. The failure is counted,
		 * not fatal, and `noteFailed` refunds the act's round trip for it.
		 */
		hook.requestOlder();
		hook.flushFrames(6);
		assert.equal(
			loads,
			2,
			"and the reader's next push still buys a load (the failure is counted, not fatal)",
		);
		/*
		 * Drain the second outcome before the teardown removes the frame globals:
		 * the rejected ask's own `requestAnimationFrame(schedule)` runs in a
		 * microtask, and letting it land after `close()` is an unhandled rejection
		 * from the harness rather than anything the hook got wrong.
		 */
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.flushFrames(4);
	} finally {
		hook.close();
	}
});

test("a failed older-history load paints the failure row even while rows are windowed", () => {
	const hook = mountHook({ hiddenRows: 600, hasMore: true, olderFailed: true });
	try {
		assert.equal(
			hook.slotState,
			"failed",
			"a dead backend must not tell the reader to keep scrolling (D4/D9)",
		);
	} finally {
		hook.close();
	}
});

/*
 * M3 (agent review round 1): the failure row must not be sticky for the session.
 *
 * `olderFailed` is set by any failed ask and cleared only by an applied one, so
 * the D4/D9 precedence above left "Could not load earlier messages - Try again"
 * up for the rest of the session after a single blip - even while later LOCAL
 * widens were revealing rows the reader could already see, where the row stopped
 * telling them that scrolling still works. A reveal the reader COULD SEE now
 * supersedes it, and the next failure - from the pump or from any of the
 * session's other writers - puts it back, so the row states what is true now.
 */
test("a reveal the reader could see supersedes a standing failure row", async () => {
	const hook = mountHook({
		hiddenRows: 600,
		hasMore: true,
		olderFailed: true,
		// The reader's own paint count, which is how the policy decides the
		// reveal was visible.
		measuresPaint: true,
		onLoadOlderOutcome: async () => ({ kind: "failed", reason: "request" }),
	});
	try {
		assert.equal(
			hook.slotState,
			"failed",
			"the failure row stands while its asks are the whole story",
		);
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		hook.setPaintedRows(40);
		hook.readerInput();
		hook.flushFrames(4);
		assert.equal(hook.widenCalls, 1, "the hard-top push buys its widen");
		/*
		 * The widen lands and PAINTS rows (40 -> 80, above `INVISIBLE_PAINT_MIN_ROWS`)
		 * while rows are still held back: rows the reader could not see are on screen,
		 * which is exactly the state the sticky row mis-described.
		 */
		hook.setPaintedRows(80);
		hook.setHiddenRows(540);
		hook.flushFrames(12);
		assert.equal(
			hook.slotState,
			"windowed",
			"a visible local reveal supersedes the past blip (M3)",
		);
		/*
		 * The local rows run out, the reader asks again ("Try again" - a deliberate
		 * act, which is what arms a demand after the swallow a hard-top notch gets),
		 * and that ask fails: the failure is the present fact again, so the row
		 * returns rather than being forgiven.
		 */
		hook.setHiddenRows(0);
		hook.flushFrames(2);
		hook.requestOlder();
		hook.flushFrames(4);
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.flushFrames(6);
		assert.ok(hook.asked >= 1, "the emptied window is asked for a page");
		assert.equal(
			hook.slotState,
			"failed",
			"the failure that is current now is the row again",
		);
	} finally {
		hook.close();
	}
});

test("a fresh failure from any writer re-asserts the row after a superseding reveal", async () => {
	const hook = mountHook({
		hiddenRows: 600,
		hasMore: true,
		olderFailed: true,
		measuresPaint: true,
	});
	try {
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		hook.setPaintedRows(40);
		hook.readerInput();
		hook.flushFrames(4);
		hook.setPaintedRows(80);
		hook.setHiddenRows(540);
		hook.flushFrames(12);
		assert.equal(hook.slotState, "windowed", "the reveal superseded the row");
		/*
		 * The align fetch, the jump walk and the mentioned-files scan all write
		 * `olderFailed` through the session, and this hook never sees those asks: the
		 * RISING edge is what re-asserts the row for them.
		 */
		hook.setOlderFailed(false);
		hook.flushFrames(2);
		hook.setOlderFailed(true);
		hook.flushFrames(2);
		assert.equal(
			hook.slotState,
			"failed",
			"a new failure is the present fact again, whatever a previous reveal did",
		);
	} finally {
		hook.close();
	}
});

test("a deliberate retry holds the reader's place on the landing's own frame", async () => {
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: true,
		onLoadOlder: async () => true,
	});
	try {
		hook.setScrollHeight(1400);
		hook.setScrollTop(-600);
		hook.readerInput();
		hook.flushFrames(4);
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);

		const before = hook.scrollTop;
		hook.requestOlder();
		/*
		 * The retry's page lands on the same frame the ask was dispatched on —
		 * before the pump's first frame, which is the window a deliberate ask is
		 * the only input that can be held across.
		 */
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			before + 24,
			"the deliberate retry's landing is corrected on the frame it lands",
		);
	} finally {
		hook.close();
	}
});

/*
 * PR #2068 (send smooth-scroll), agent review round 1: the flight against the
 * MOUNTED pager. The driver's own tests prove what it sends to a sink; these
 * prove the hook registers that sink on its scroller and that every hold path
 * stands down while the flight owns the offset.
 */
test("a flight finds the pager's sink: the standing hold is released and growth mid-flight is not corrected (R1-3)", async () => {
	const hook = mountHook({ hiddenRows: 0, hasMore: false });
	try {
		hook.setScrollTop(-2000);
		hook.readerInput();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);
		const flight = startFlight(hook);
		flight.step(); // first frame: reads start, no motion
		flight.step();
		const mid = hook.scrollTop;
		assert.ok(mid > -2000 && mid < 0, "mid-flight");
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			mid,
			"the released hold writes nothing against the flight",
		);
		while (flight.pending()) flight.step();
		assert.deepEqual(flight.outcomes, ["landed"]);
		assert.equal(hook.scrollTop, 0);
	} finally {
		hook.close();
	}

	// Control: the same standing hold with no flight still corrects the growth,
	// so the silence above is the sink's doing, not a hold that never existed.
	const control = mountHook({ hiddenRows: 0, hasMore: false });
	try {
		control.setScrollTop(-2000);
		control.readerInput();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		control.flushFrames(2);
		control.growAboveAnchor();
		assert.equal(
			control.scrollTop,
			-1976,
			"the hold corrects without a flight",
		);
	} finally {
		control.close();
	}
});

test("mid-flight, an unclaimed scroll and a pending settle cannot re-arm the hold (R1-2/U1)", async () => {
	const hook = mountHook({ hiddenRows: 0, hasMore: false });
	try {
		hook.setScrollTop(-3000);
		// The reader's last scroll leaves a settle timer pending at takeoff.
		hook.readerInput();
		const flight = startFlight(hook);
		flight.step();
		flight.step();
		// The browser's own anchoring shifts the offset: an event the single
		// own-write slot cannot claim (-661 vs our -606 in the UX trace).
		hook.setScrollTop(hook.scrollTop - 55);
		hook.scrollEvent();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);
		const mid = hook.scrollTop;
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, mid, "no anchor write mid-flight");
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, mid, "still none on the next resize");
		while (flight.pending()) flight.step();
		assert.equal(hook.scrollTop, 0);
	} finally {
		hook.close();
	}
});

test("a layout transaction begun away from the tail is dropped by the flight and writes nothing after landing (R1-1)", () => {
	const hook = mountHook({ hiddenRows: 0, hasMore: false });
	try {
		hook.setScrollTop(-1500);
		const release = hook.layout.retainMotion();
		hook.layout.begin(); // the entry slot's height transition starts
		const flight = startFlight(hook);
		while (flight.pending()) {
			flight.step();
			const at = hook.scrollTop;
			hook.setRowTop(140 + ((hook.scrollTop * 7) % 200)); // the slot animating
			hook.layout.commit(true);
			assert.equal(hook.scrollTop, at, "the transition never fights a frame");
		}
		assert.equal(hook.scrollTop, 0);
		for (let i = 0; i < 15; i++) {
			hook.setRowTop(400 + i * 10);
			hook.layout.commit(true);
		}
		assert.equal(
			hook.scrollTop,
			0,
			"the reader stays on the tail after landing",
		);
		release();
	} finally {
		hook.close();
	}
});

test("awaitLanding settles on the first frame after a rowCount commit even when hiddenRows stays 0", async () => {
	let resolveLoad;
	let calls = 0;
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: true,
		onLoadOlderOutcome: () => {
			calls += 1;
			return new Promise((resolve) => {
				resolveLoad = resolve;
			});
		},
	});
	try {
		// Put reader near top so pump dispatches a page load immediately.
		hook.setScrollTop(-190);
		hook.requestOlder();
		hook.flushFrames(1);
		assert.equal(calls, 1, "first page load dispatched");

		// Simulate snapWindowToRunBoundary absorbing the landed page:
		// hiddenRows remains 0, rowCount advances on commit, and the held row
		// shifts down past the visibility floor so the act is answered cleanly.
		resolveLoad({ kind: "applied", newRecords: 20, exhausted: false });
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(2400);
		hook.setRowTop(120 + 400);
		hook.bumpRowCount(20);

		// awaitLanding settles on rAF #1 via commitSeq > commitBefore and queues
		// schedule() on rAF #2 (2 rAFs total instead of burning all 8 COMMIT_WAIT_FRAMES).
		hook.flushFrames(2);
		assert.equal(calls, 1, "visible landing answers the act without chaining");
		assert.equal(
			hook.slotState,
			"idle",
			"settled within 2 rAFs on committed rowCount growth",
		);
	} finally {
		hook.close();
	}

	// Negative control: when no commit moves rowCount/hiddenRows/hasMore,
	// awaitLanding does NOT settle within 2 rAFs (keeps waiting up to COMMIT_WAIT_FRAMES).
	let resolveStalled;
	const control = mountHook({
		hiddenRows: 0,
		hasMore: true,
		onLoadOlderOutcome: () =>
			new Promise((resolve) => {
				resolveStalled = resolve;
			}),
	});
	try {
		control.setScrollTop(-190);
		control.requestOlder();
		control.flushFrames(1);
		resolveStalled({ kind: "applied", newRecords: 20, exhausted: false });
		await new Promise((resolve) => setTimeout(resolve, 0));
		control.setScrollHeight(2400);
		control.setRowTop(120 + 400);
		control.flushFrames(2);
		assert.equal(
			control.slotState,
			"loading",
			"negative control stays in-flight after 2 rAFs with no commit or hiddenRows",
		);
		// Exhausting COMMIT_WAIT_FRAMES still settles safely.
		control.flushFrames(10);
		assert.equal(control.slotState, "idle");
	} finally {
		control.close();
	}
});

test("tail-pinned commits with no held anchor sample force zero el.scrollTop layout reads", () => {
	const hook = mountHook({ hiddenRows: 0, hasMore: false });
	try {
		hook.setScrollTop(0);
		hook.flushFrames(2);
		hook.resetScrollTopReads();
		for (let i = 0; i < 5; i += 1) {
			hook.bumpRowCount(1);
		}
		assert.equal(
			hook.scrollTopReads,
			0,
			"useLayoutEffect short-circuits before reading el.scrollTop when anchor.sample is null",
		);
	} finally {
		hook.close();
	}
});

test("automatic backfill chains local widens then durable fetches until 2 viewports are filled and stops cleanly", async () => {
	let pageNum = 0;
	const hook = mountHook({
		...openingSkeleton,
		onLoadOlderOutcome: async () => {
			pageNum += 1;
			return { kind: "applied", newRecords: 20, exhausted: false };
		},
	});
	try {
		// Present a short authoritative tail with 30 locally hidden rows and more on backend.
		hook.presentHistory({
			rowCount: 10,
			hiddenRows: 30,
			hasMore: true,
			hydrationProven: true,
			scrollHeight: 500,
			openingPresentation: "ready",
		});
		hook.flushFrames(1);
		assert.deepEqual(
			[hook.widenCalls, hook.asked, hook.slotState, hook.scrollTop],
			[1, 0, "loading", 0],
			"local window widens first without a click",
		);
		// Widen reveals hidden rows, bringing height to 1100 (scrollable, still < 1600).
		hook.setScrollHeight(1100);
		hook.setHiddenRows(0);
		hook.flushFrames(4);
		assert.deepEqual(
			[hook.widenCalls, hook.asked, hook.slotState, hook.scrollTop],
			[1, 1, "loading", 0],
			"still underfilled past 1 viewport: automatically fetches durable page",
		);
		// Page 1 lands and grows height to 1700 (>= 2 * 800).
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(1700);
		hook.bumpRowCount(20);
		hook.flushFrames(4);
		assert.deepEqual(
			[hook.widenCalls, hook.asked, hook.slotState, hook.scrollTop, pageNum],
			[1, 1, "idle", 0, 1],
			"backfill stops once >= 2 viewports are populated and keeps tail anchored",
		);

		// Scrolling ~1 screen up reaches prefetch zone and triggers normal scroll-up paging.
		hook.setScrollTop(-900);
		hook.readerInput(-120);
		hook.flushFrames(4);
		assert.equal(hook.asked, 2, "scrolling up one screen triggers paging");
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.flushFrames(2);
	} finally {
		hook.close();
	}
});

test("automatic backfill re-engages on content shrink, viewport growth, and after quiet reader input", async () => {
	const hook = mountHook({
		rowCount: 20,
		hiddenRows: 0,
		hasMore: true,
		hydrationProven: true,
		scrollTop: 0,
		scrollHeight: 1800,
		onLoadOlderOutcome: async () => ({
			kind: "applied",
			newRecords: 20,
			exhausted: false,
		}),
	});
	try {
		assert.equal(hook.asked, 0, "already >= 2 viewports on open");

		// 1. Content shrinks (e.g. turn collapses from 1800px to 900px) -> ResizeObserver fires.
		hook.setScrollHeight(900);
		hook.triggerResize();
		hook.flushFrames(2);
		assert.equal(
			hook.asked,
			1,
			"shrinking below 2 viewports re-engages backfill",
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(1700);
		hook.bumpRowCount(20);
		hook.flushFrames(4);
		assert.equal(hook.asked, 1, "stops once refilled to 1700px");

		// 2. Window grows taller (clientHeight 800 -> 1100; target becomes 2200px).
		hook.setClientHeight(1100);
		hook.triggerResize();
		hook.flushFrames(2);
		assert.equal(hook.asked, 2, "growing the viewport re-engages backfill");
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(2300);
		hook.bumpRowCount(20);
		hook.flushFrames(4);
		assert.equal(hook.asked, 2, "stops once refilled past 2 * 1100px");

		// 3. Reader briefly touches wheel while at tail, content shrinks -> defers until SETTLE_MS quiet.
		hook.readerInput(40);
		hook.setScrollHeight(1200);
		hook.triggerResize();
		hook.flushFrames(2);
		assert.equal(hook.asked, 2, "defers while reader input is still settling");
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 60));
		hook.flushFrames(4);
		assert.equal(
			hook.asked,
			3,
			"re-engages once reader input has settled at the tail",
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(2300);
		hook.bumpRowCount(20);
		hook.flushFrames(4);
	} finally {
		hook.close();
	}
});

test("automatic backfill stops cleanly on exhaustion, failure recovery, and budget cap with zero spin", async (t) => {
	// A. Exhaustion
	const exhausted = mountHook({
		rowCount: 10,
		hiddenRows: 0,
		hasMore: true,
		scrollTop: 0,
		scrollHeight: 500,
		onLoadOlderOutcome: async () => ({
			kind: "applied",
			newRecords: 5,
			exhausted: true,
		}),
	});
	try {
		assert.equal(exhausted.asked, 1);
		await new Promise((resolve) => setTimeout(resolve, 0));
		exhausted.setHasMore(false);
		exhausted.flushFrames(4);
		assert.equal(exhausted.slotState, "exhausted");
		assert.equal(exhausted.asked, 1);
	} finally {
		exhausted.close();
	}

	// B. Failure stops cleanly, keeps Try again operable, and resumes after failure clears.
	let shouldFail = true;
	const failed = mountHook({
		rowCount: 10,
		hiddenRows: 0,
		hasMore: true,
		scrollTop: 0,
		scrollHeight: 500,
		onLoadOlderOutcome: async () =>
			shouldFail
				? { kind: "failed", reason: "request" }
				: { kind: "applied", newRecords: 20, exhausted: false },
	});
	try {
		assert.equal(failed.asked, 1, "initial backfill attempt ran");
		await new Promise((resolve) => setTimeout(resolve, 0));
		failed.setOlderFailed(true);
		failed.flushFrames(6);
		assert.equal(
			failed.asked,
			1,
			"failed backfill does not spin or retry-storm",
		);
		assert.equal(failed.slotState, "failed");

		// Explicit retry succeeds and clears failure -> backfill finishes filling.
		shouldFail = false;
		failed.setOlderFailed(false);
		failed.requestOlder();
		failed.flushFrames(2);
		assert.equal(failed.asked, 2, "explicit Try again still works");
		await new Promise((resolve) => setTimeout(resolve, 0));
		failed.setScrollHeight(1700);
		failed.bumpRowCount(20);
		failed.flushFrames(4);
		assert.equal(failed.slotState, "idle");
	} finally {
		failed.close();
	}

	// C. Bound stop: zero spin and zero idle timers on unchanged geometry.
	const bounded = mountHook({
		rowCount: 10,
		hiddenRows: 0,
		hasMore: true,
		scrollTop: 0,
		scrollHeight: 500,
		onLoadOlderOutcome: async () => ({
			kind: "applied",
			newRecords: 0,
			exhausted: false,
		}),
	});
	try {
		for (let i = 0; i < MAX_BACKFILL_FETCH + 4; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
			bounded.flushFrames(12);
		}
		assert.equal(bounded.asked, MAX_BACKFILL_FETCH);
		assert.equal(bounded.slotState, "idle");
		const timers = t.mock.method(
			bounded.scroller.ownerDocument.defaultView,
			"setTimeout",
		);
		bounded.triggerResize();
		bounded.flushFrames(6);
		assert.equal(
			bounded.asked,
			MAX_BACKFILL_FETCH,
			"no re-arm on unchanged geometry",
		);
		assert.equal(
			timers.mock.callCount(),
			0,
			"zero idle timers scheduled after bound stop",
		);
	} finally {
		bounded.close();
	}
});

test("M1: leaving the tail without noteInput during backfill does not lock backfillStoppedAt on return", async () => {
	const hook = mountHook({
		rowCount: 10,
		hiddenRows: 30,
		hasMore: true,
		hydrationProven: true,
		scrollTop: 0,
		scrollHeight: 500,
		onLoadOlderOutcome: async () => ({
			kind: "applied",
			newRecords: 20,
			exhausted: false,
		}),
	});
	try {
		// Initial backfill widens the local window first.
		assert.equal(hook.widenCalls, 1);
		assert.equal(hook.asked, 0);

		// Widen brings height to 1000 (still < 1600), and programmatic scroll
		// (e.g. openBar / focus scrollIntoView, no noteInput) moves reader off-tail.
		hook.setScrollHeight(1000);
		hook.setHiddenRows(0);
		hook.setScrollTop(-140);
		hook.flushFrames(6);
		assert.equal(hook.asked, 0, "off-tail reader is not auto-backfilled");

		// Returning to the tail without changing geometry must resume backfill.
		hook.setScrollTop(0);
		hook.scrollEvent();
		hook.flushFrames(4);
		assert.equal(
			hook.asked,
			1,
			"returning to the tail resumes backfill because off-tail exit did not lock backfillStoppedAt",
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(1700);
		hook.bumpRowCount(20);
		hook.flushFrames(4);
	} finally {
		hook.close();
	}
});

test("M2: stale abort during background reconnect clears backfillStoppedAt when openingPresentation returns to ready", async () => {
	const firstAsk = Promise.withResolvers();
	let calls = 0;
	const hook = mountHook({
		rowCount: 10,
		hiddenRows: 0,
		hasMore: true,
		hydrationProven: true,
		scrollTop: 0,
		scrollHeight: 500,
		onLoadOlderOutcome: () => {
			calls += 1;
			if (calls === 1) return firstAsk.promise;
			return Promise.resolve({
				kind: "applied",
				newRecords: 20,
				exhausted: false,
			});
		},
	});
	try {
		assert.equal(hook.asked, 1, "initial backfill fetch started");

		// Background reconnect flips openingPresentation to pending while the ask
		// is in flight, and the in-flight ask aborts as stale.
		hook.setOpeningPresentation("pending");
		await act(async () => firstAsk.resolve({ kind: "stale" }));
		hook.flushFrames(4);
		assert.equal(hook.asked, 1, "no fetch while reconnect is pending");

		// Reconnect settles: rising edge on backfillReady clears the transient stop.
		hook.setOpeningPresentation("ready");
		hook.flushFrames(4);
		assert.equal(
			hook.asked,
			2,
			"backfill recovers automatically when openingPresentation returns to ready",
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(1700);
		hook.bumpRowCount(20);
		hook.flushFrames(4);
	} finally {
		hook.close();
	}
});

test("M3: scrollToTail landing with subpixel rounding to 0 on penultimate frame still triggers backfill on setFlight(false)", async () => {
	const hook = mountHook({
		rowCount: 10,
		hiddenRows: 0,
		hasMore: true,
		hydrationProven: true,
		scrollTop: -200,
		scrollHeight: 1100,
		onLoadOlderOutcome: async () => ({
			kind: "applied",
			newRecords: 20,
			exhausted: false,
		}),
	});
	try {
		assert.equal(hook.asked, 0, "off-tail start does not backfill");
		const flight = startFlight(hook);
		// Advance until just before the final landing frame.
		let guard = 0;
		while (flight.pending() && Math.abs(hook.scrollTop) > 8 && guard < 40) {
			flight.step(16);
			guard += 1;
		}
		assert.equal(
			flight.pending(),
			true,
			"flight still active before final frame",
		);
		// Simulate browser subpixel rounding clamping scrollTop to 0 while flying
		// is still true: the final landing write(0) produces no scroll event.
		hook.setScrollTop(0);
		hook.scrollEvent();
		hook.flushFrames(2);
		assert.equal(hook.asked, 0, "backfill waits until flight completes");

		while (flight.pending()) {
			flight.step(16);
		}
		hook.flushFrames(4);
		assert.equal(
			hook.asked,
			1,
			"setFlight(false) schedules backfill even when the final write emitted no scroll event",
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(1700);
		hook.bumpRowCount(20);
		hook.flushFrames(4);
	} finally {
		hook.close();
	}
});
