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
			'export { useScrollPaging, ANCHOR_HOLD_MS } from "./src/renderer/src/features/chat/canonical/use-scroll-paging";\nexport { MAX_ACT_ASKS, MAX_BACKFILL_FETCH, SETTLE_MS } from "./src/renderer/src/features/chat/canonical/scroll-paging";\nexport { scrollToTail, pinScrollerToTail, releaseTailPin } from "./src/renderer/src/shared/hooks/scroll-to-tail";\nexport { useScrollToBottom } from "./src/renderer/src/shared/hooks/use-scroll-to-bottom";',
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	// react-dom too: `use-scroll-paging` imports `flushSync` from it.
	external: ["react", "react-dom"],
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
	pinScrollerToTail,
	releaseTailPin,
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
	let scrollTopReads = 0;
	let rectReads = 0;
	const writes = [];
	let clientHeight = options.clientHeight ?? 800;
	let scrollHeight = options.scrollHeight ?? 1000;
	/*
	 * THE NORMAL TOP-DOWN AXIS. The transcript is a `flex-col` scroller, so
	 * `scrollTop` runs `[0, range]`: 0 is the oldest row (the history wall) and
	 * `range` the live tail. A case names its start either as a raw `scrollTop`
	 * or as `fromTail` px above the newest row; the default reader sits 50px
	 * above the tail, outside `TAIL_EPS_PX`, so the hold paths are live.
	 */
	const range = () => Math.max(0, scrollHeight - clientHeight);
	let scrollTop =
		options.scrollTop ?? Math.max(0, range() - (options.fromTail ?? 50));
	/*
	 * `startPinned` is the caller's fact, not geometry the hook infers: the
	 * transcript passes `restoredScroll?.pinned !== false`. A case that mounts
	 * away from the tail is that restored scrolled-up reader, so it defaults to
	 * an unpinned open - a pinned one snaps to `range` before first paint.
	 */
	const startPinned = options.startPinned ?? scrollTop >= range() - 0.5;
	// A range that shrinks under the offset clamps it, as layout does.
	const clampToRange = () => {
		scrollTop = Math.min(scrollTop, range());
	};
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
			startPinned,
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
		/** The live tail offset: `scrollTop` when the newest row is in view. */
		get range() {
			return range();
		},
		/** The hook's authoritative tail pin, as every layout client reads it. */
		get following() {
			return handle.layout.following();
		},
		/** The two sink calls a writer outside the hook uses on this scroller. */
		pinToTail: () => pinScrollerToTail(scroller),
		releaseTailPin: () => releaseTailPin(scroller),
		get disclosurePin() {
			return handle.disclosurePin;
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
		/*
		 * The BROWSER's own offset change (native travel, scroll anchoring): never
		 * recorded in `writes`. Refuses an offset outside `[0, range]`, so a case
		 * still written for the old tail-origin axis fails loudly instead of
		 * handing the hook a position no scroller can report.
		 */
		setScrollTop: (value) => {
			assert.ok(
				value >= 0 && value <= range(),
				`scrollTop ${value} is outside [0, ${range()}]`,
			);
			scrollTop = value;
		},
		setScrollHeight: (value) => {
			scrollHeight = value;
			clampToRange();
		},
		setClientHeight: (value) => {
			clientHeight = value;
			clampToRange();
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
			clampToRange();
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
				hook.setScrollTop(hook.range - 150);
				hook.scrollEvent();
				assert.equal(hook.showConversationStart, false, "not yet at the top");
				hook.setScrollTop(hook.range - 200);
				hook.scrollEvent();
				assert.equal(hook.showConversationStart, true);
				hook.emitInput("scrollend");
				assert.equal(
					hook.showConversationStart,
					true,
					"still reading the start",
				);
				hook.setScrollTop(hook.range - 190);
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
		reach(hook, hook.range - 200);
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
		reach(hook, hook.range - 200);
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
			reach(hook, hook.range - 80);
			hook.layout.begin();
			hook.setRowTop(195);
			const second = hook.range - 125;
			hook.setScrollTop(second);
			hook.layout.commit(true);
			assert.equal(hook.scrollTop, second, "must not reverse the second step");
			hook.scrollEvent();
			hook.layout.begin();
			// A reply wrapping BELOW the reader lengthens the range and moves
			// nothing they can see; only their own 15px shows in the row.
			hook.setScrollHeight(10226);
			hook.setRowTop(210);
			const landing = second - 15;
			reach(hook, landing);
			hook.layout.commit();
			hook.triggerResize();
			assert.deepEqual(hook.writes, [], "no competing writer during travel");
			hook.emitInput("scrollend");
			hook.growAboveAnchor();
			assert.deepEqual(
				hook.writes,
				[landing + 24],
				"hold the destination, not a waypoint",
			);
		});
	}
});

test("coasting after a wheel keeps every step through streaming growth and intervening scrollend", (t) => {
	// 402px viewport, a reply streaming below an off-tail reader. A coasting
	// step can follow scrollend with no new wheel event; on the affected
	// renderer a frame was written back before its queued scroll was
	// delivered. Each row is [clock, the reader's own step, extent, row Y].
	let now = 9069.7;
	t.mock.method(performance, "now", () => now);
	const hook = mountHook({
		...START_OPTIONS,
		fromTail: 138,
		clientHeight: 402,
		scrollHeight: 7852,
	});
	t.after(hook.close);
	hook.pointerDown();
	hook.pointerUp();
	hook.readerInput();
	let offset = hook.scrollTop;
	for (const [ms, step, height, top] of [
		[88.7, 41, 7874, 161],
		[94.6, 40, 7874, 201],
		[116.9, 36, 7919, 237],
		[121.8, 30, 7919, 267],
		[141.8, 24, 7942, 291],
	]) {
		now = 9000 + ms;
		offset -= step;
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
		[offset + 24],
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
				fromTail: 200,
			});
			t.after(hook.close);
			if (source === "wheel") hook.readerInput(-40);
			else hook.emitInput("touchmove");
			const first = hook.range - 240;
			reach(hook, first);
			hook.emitInput("scrollend");
			hook.layout.begin();
			now += delay;
			// The reader's own step (positive is older-ward) lands together
			// with a 22px wrap below them.
			const landing = first - step;
			hook.setScrollTop(landing);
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
			assert.deepEqual(hook.writes, [landing + 24], "hold the new landing");
		});
	}
});

test("a scroll without a wheel pulse supersedes the standing hold without arming paging", async (t) => {
	for (const mode of ["ordinary", "drag", "first scroll", "first drag"]) {
		await t.test(mode, (t) => {
			const hook = mountHook({
				...START_OPTIONS,
				fromTail: 300,
				scrollHeight: 6000,
			});
			t.after(hook.close);
			const drag = mode.endsWith("drag");
			if (!mode.startsWith("first")) hook.layout.retainNavigation()();
			hook.layout.begin();
			if (drag) hook.pointerDown();
			const landing = hook.scrollTop - 1;
			hook.setScrollTop(landing);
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
			assert.deepEqual(hook.writes, [landing + 24]);
			assert.equal(hook.asked + hook.widenCalls, 0);
		});
	}
});

test("one more pixel after an acknowledged correction is still reader travel", (t) => {
	const hook = mountHook({
		...START_OPTIONS,
		fromTail: 300,
		scrollHeight: 6000,
	});
	t.after(hook.close);
	hook.readerInput();
	const landing = hook.range - 340;
	reach(hook, landing);
	hook.emitInput("scrollend");
	hook.growAboveAnchor();
	hook.setRowTop(121);
	reach(hook, landing + 23); // the correction and the step shared a scroll event
	hook.emitInput("scrollend");
	hook.growAboveAnchor();
	assert.deepEqual(hook.writes, [landing + 24, landing + 47]);
});

// The row sits a fixed distance into normal-flow content, 120px down the
// viewport at mount (the viewport's own top edge is at Y=100). Both native
// offsets and our own writes move its measured rect, as they do in the
// renderer. `growAbove` is content arriving (or collapsing, when negative)
// AHEAD of the row: it pushes the row unless the browser's scroll anchoring
// moved `scrollTop` with it, which is what `anchored` models.
function mountFlowReader(t, scrollHeight, fromTail, hasMore = false) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 9000;
	t.mock.method(performance, "now", () => now);
	const hook = mountHook({
		...START_OPTIONS,
		hasMore,
		scrollHeight,
		fromTail,
	});
	t.after(hook.close);
	const { scroller } = hook;
	const rowY = hook.scrollTop + 120;
	let above = 0;
	const top = () => rowY + above - hook.scrollTop;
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
		growAbove(px, anchored = false) {
			above += px;
			hook.setScrollHeight(scroller.scrollHeight + px);
			if (anchored) hook.setScrollTop(hook.scrollTop + px);
		},
		growBelow(px) {
			hook.setScrollHeight(scroller.scrollHeight + px);
		},
	};
}

test("growth above a reader held at the history wall is absorbed once; a later step to the new wall is theirs", async (t) => {
	for (const dispatchFirst of [false, true]) {
		await t.test(`scroll first: ${dispatchFirst}`, (t) => {
			const { hook, top, growAbove } = mountFlowReader(t, 6000, 5100);
			hook.readerInput(-100);
			reach(hook, 0);
			hook.emitInput("scrollend");
			hook.flushFrames();
			hook.layout.begin();
			// Blink suppresses scroll anchoring at `scrollTop === 0`, so the
			// 22px that landed above pushes the row down until the hold
			// answers it - once, before paint.
			growAbove(22);
			hook.bumpRowCount(0);
			hook.layout.commit();
			hook.triggerResize();
			assert.equal(top(), 220);
			assert.deepEqual(hook.writes, [22]);
			hook.setScrollTop(0);
			if (dispatchFirst) hook.scrollEvent();
			hook.layout.begin();
			hook.bumpRowCount(0);
			hook.layout.commit();
			if (!dispatchFirst) hook.scrollEvent();
			hook.emitInput("scrollend");
			assert.deepEqual(hook.writes, [22], "the step is not undone");
			assert.equal(top(), 242);
		});
	}
});

test("a passive touch translation after range-only growth cannot request history", async (t) => {
	for (const resizeFirst of [false, true]) {
		await t.test(`resize first: ${resizeFirst}`, async (t) => {
			const { hook, top, growAbove, growBelow, settle } = mountFlowReader(
				t,
				2200,
				1300,
				true,
			);
			hook.layout.retainNavigation()();
			// A wrap below the reader: the range grows and nothing moves.
			growBelow(24);
			hook.bumpRowCount(0);
			hook.triggerResize();
			hook.emitInput("touchmove");
			// A fold collapsing above them: scroll anchoring takes 22px off
			// `scrollTop` as the range loses it. That is older-ward by the
			// numbers and not travel at all; the row has not moved.
			growAbove(-22, true);
			if (resizeFirst) hook.triggerResize();
			hook.scrollEvent();
			hook.emitInput("scrollend");
			if (!resizeFirst) hook.triggerResize();
			await settle();
			assert.equal(top(), 120);
			assert.deepEqual(hook.writes, []);
			assert.equal(hook.asked, 0);
		});
	}
});

test("a shrinking range can clamp a held reader onto the tail but never writes them into the interior", async (t) => {
	for (const [viewport, dispatchFirst, travel] of [
		[false, false, 0],
		[false, true, 0],
		[true, false, 0],
		[true, true, 0],
		[false, false, 1],
		[true, true, 1],
	]) {
		await t.test(
			`viewport: ${viewport}, scroll first: ${dispatchFirst}, travel: ${travel}`,
			(t) => {
				const { hook, top, growBelow } = mountFlowReader(t, 6000, 100);
				hook.layout.retainNavigation()();
				assert.equal(top(), 120);
				hook.layout.begin();
				// The tail is the only wall a shrink can move: the browser
				// re-clamps `scrollTop` to the new range and the row drops.
				if (viewport) hook.setClientHeight(1040);
				else growBelow(-240);
				hook.setScrollTop(hook.range - travel);
				if (dispatchFirst) hook.scrollEvent();
				hook.bumpRowCount(0);
				hook.layout.commit();
				hook.triggerResize();
				if (!dispatchFirst) hook.scrollEvent();
				hook.emitInput("scrollend");
				// There is no room past the range to restore the row into, so
				// nothing may move the offset; one pixel back is the reader's.
				assert.equal(hook.scrollTop, hook.range - travel);
				assert.ok(
					hook.writes.every((value) => value === hook.range),
					`no write into the interior: ${hook.writes}`,
				);
				if (travel) assert.deepEqual(hook.writes, []);
				assert.equal(top(), 260 + travel);
				assert.equal(hook.asked, 0);
			},
		);
	}
});

test("pointer grace credits only residual travel after an acknowledged write", async (t) => {
	for (const writer of ["hold", "navigation", "disclosure"]) {
		for (const [change, step, collapse] of [
			["older", 1, 0],
			["newer", -1, 0],
			["translation", 1, 1],
			["resize first", 1, 1],
			["rounded collapse", 0.5, 1],
		]) {
			await t.test(`${writer}: ${change}`, async (t) => {
				const { hook, top, growAbove, settle } = mountFlowReader(
					t,
					2200,
					1300,
					true,
				);
				hook.layout.retainNavigation()();
				hook.pointerDown();
				hook.pointerUp();
				const release =
					writer === "navigation" ? hook.layout.retainNavigation() : null;
				// 99px lands above and the row drops with it; the hold (or a
				// writer that acknowledges) puts the reader back.
				growAbove(99);
				if (writer === "hold") hook.triggerResize();
				else hook.ownWrite(99);
				release?.();
				assert.deepEqual(hook.writes, [199]);
				assert.equal(top(), 120);
				// `step` is the offset's older-ward change; `collapse` is how
				// much of it scroll anchoring owes to content folding above.
				growAbove(-collapse);
				hook.setScrollTop(199 - step);
				if (change === "resize first") hook.triggerResize();
				hook.scrollEvent();
				hook.emitInput("scrollend");
				await settle();
				assert.equal(top(), 120 + step - collapse);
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
					fromTail: 800,
					scrollHeight: 6000,
				});
				t.after(hook.close);
				if (source === "wheel") hook.readerInput();
				else hook.emitInput("touchmove");
				hook.setRowTop(152);
				reach(hook, hook.range - 842);
				hook.emitInput("scrollend");
				now += 1400;
				if (source === "touch") hook.layout.begin();
				// 96px mounts above: scroll anchoring adds it to `scrollTop`
				// as the range gains it, and the row stays at Y=152.
				const translated = hook.scrollTop + 96;
				hook.setScrollHeight(6096);
				hook.setScrollTop(translated);
				if (dispatchFirst) hook.scrollEvent();
				hook.triggerResize();
				assert.deepEqual(hook.writes, []);
				const row = hook.scroller.querySelector("[data-record-id]");
				row.getBoundingClientRect = () => {
					const top = 152 + shift + translated - hook.scrollTop;
					return { top, bottom: top + 100 };
				};
				hook.setScrollHeight(6096 - shift);
				hook.bumpRowCount();
				hook.layout.commit();
				hook.triggerResize();
				assert.deepEqual(hook.writes, [translated + shift]);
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
			// Rects follow the offset from where the reader mounted.
			const origin = hook.scrollTop + 50;
			let lifted = 0;
			let inside = 0;
			const rect = (inset, height) => {
				const top =
					(expanded ? -50 : 40) + inset + origin - hook.scrollTop - lifted;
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
			lifted = 22;
			if (expanded) inside = 16;
			hook.setScrollHeight(6022);
			hook.triggerResize();
			assert.equal(y(), landed);
		});
	}
});

/*
 * THE REPORTED DEFECT (operator, 2026-12: "if you're continually scrolling up
 * it keeps bumping a few pixels down on each new message load in").
 *
 * On the normal `flex-col` axis nothing this hook owns may answer a height
 * change while the reader is travelling away from the history wall: Blink's
 * `overflow-anchor: auto` holds the passage through content landing above (it
 * moves `scrollTop` itself, atomically with layout), and a reply wrapping below
 * an off-tail reader moves nothing. Every JS `scrollTop` write in that window
 * is the bump. So the mutation snapshot is not even leased
 * (`captureMutation` returns null), a layout transaction cannot open, and the
 * standing hold stands down until the gesture settles.
 */
test("content that changes height during an upward scroll is never answered with a scrollTop write", async (t) => {
	for (const source of ["wheel", "touch"]) {
		await t.test(source, (t) => {
			const { hook, top, growAbove, growBelow } = mountFlowReader(
				t,
				6000,
				2000,
			);
			// [the reader's step, px landing above (anchored), px wrapping below]
			for (const [index, [step, above, below]] of [
				[17, -30, 22],
				[12, 18, 18],
				[9, 240, 0],
				[26, -4, 22],
				[5, 0, 45],
			].entries()) {
				const before = top();
				if (source === "wheel") hook.readerInput(-step);
				else hook.emitInput("touchmove");
				hook.setScrollTop(hook.scrollTop - step);
				// Both orderings occur: the scroll is delivered first, or the
				// commit beats it.
				if (index % 2) hook.scrollEvent();
				assert.equal(
					hook.layout.captureMutation(above !== 0),
					null,
					"no snapshot is leased away from the history wall",
				);
				hook.layout.begin();
				growAbove(above, true);
				growBelow(below);
				hook.bumpRowCount(above > 0 ? 3 : 0);
				hook.layout.commit();
				hook.triggerResize();
				if (!(index % 2)) hook.scrollEvent();
				assert.equal(top() - before, step, `travel ${index} is intact`);
				assert.deepEqual(hook.writes, [], `no write on step ${index}`);
			}
			// Momentum after the last pulse: the gesture has settled once, the
			// hold is standing, and the compositor moves again with no input
			// event and no scroll delivered before the next page commits.
			hook.emitInput("scrollend");
			assert.equal(hook.layout.heldId(), "held-row");
			for (const coast of [9, 1]) {
				const before = top();
				hook.setScrollTop(hook.scrollTop - coast);
				assert.equal(hook.layout.captureMutation(true), null);
				hook.layout.begin();
				growAbove(120, true);
				hook.bumpRowCount(2);
				hook.layout.commit();
				hook.triggerResize();
				assert.equal(top() - before, coast, `coast ${coast}px is intact`);
				hook.scrollEvent();
				hook.emitInput("scrollend");
			}
			assert.deepEqual(hook.writes, []);
			assert.equal(hook.asked + hook.widenCalls, 0);
		});
	}
});

/*
 * LEAVING A STREAMING TAIL (acceptance: "instant zero-fight upward departure").
 * A reply is wrapping below while the reader pulls away from it. In normal flow
 * none of those wraps can move the passage they are reading, so the only thing
 * that could is this hook writing the tail back - which is the pull-back.
 */
test("stream wraps cannot pull a departing reader back to the tail, even before scroll dispatch", async (t) => {
	for (const source of ["wheel", "touch"]) {
		await t.test(source, (t) => {
			const hook = mountHook({
				...START_OPTIONS,
				clientHeight: 402,
				scrollHeight: 7762,
				fromTail: 0,
			});
			t.after(hook.close);
			assert.equal(hook.following, true);
			let growth = 0;
			const tail = hook.range;
			const row = hook.scroller.querySelector("[data-record-id]");
			// The streaming row: its top is fixed in the flow, its bottom grows.
			const y = () => -1200 + tail - hook.scrollTop;
			row.getBoundingClientRect = () => ({
				top: y(),
				bottom: y() + 1747 + growth,
			});
			// Seven input pulses followed by compositor-only momentum, with a
			// wrap landing on every other frame ahead of that frame's scroll.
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
					assert.equal(hook.layout.captureMutation?.(false) ?? null, null);
					hook.layout.begin();
					growth += index % 4 === 3 ? 22 : 45;
					hook.setScrollHeight(7762 + growth);
					hook.bumpRowCount(0);
					hook.layout.commit(true);
					hook.triggerResize();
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
			assert.deepEqual(hook.writes, [], "nothing writes against the reader");
			assert.equal(hook.following, false);
		});
	}
});

test("a retained disclosure cannot undo a coasting step when a wrap beats scroll dispatch", (t) => {
	t.mock.method(performance, "now", () => 9000);
	const hook = mountHook({
		...START_OPTIONS,
		fromTail: 0,
		scrollHeight: 6000,
	});
	t.after(hook.close);
	const tail = hook.range;
	const row = hook.scroller.querySelector("[data-record-id]");
	row.getBoundingClientRect = () => {
		const top = 120 + tail - hook.scrollTop;
		return { top, bottom: top + 100 };
	};
	hook.readerInput(-2);
	reach(hook, tail - 2);
	hook.emitInput("scrollend");
	// A disclosure keeps this transaction alive on the same input revision.
	const release = hook.layout.retainMotion();
	hook.layout.begin();
	hook.layout.commit();
	assert.equal(hook.layout.heldId(), "held-row");

	const coast = tail - 82;
	hook.setScrollTop(coast); // compositor advance, no new wheel or scroll event
	let growth = 0;
	for (const wrap of [45, 22]) {
		assert.equal(hook.layout.captureMutation(false), null);
		hook.layout.begin();
		growth += wrap;
		hook.setScrollHeight(6000 + growth);
		hook.bumpRowCount(0);
		hook.layout.commit();
		// The wrap is below the reader: it lengthens the range and nothing
		// else, so the retained transaction has nothing to restore.
		assert.equal(hook.scrollTop, coast, "keep the coasting step");
	}
	assert.deepEqual(hook.writes, []);
	assert.equal(hook.layout.heldId(), "held-row", "the hold survives");
	release();
	hook.scrollEvent();
	hook.emitInput("scrollend");
	assert.equal(hook.layout.heldId(), "held-row", "hold the new landing");
});

test("a queued landing over a spacer adopts only the newly mounted passage", (t) => {
	const hook = mountHook({
		...START_OPTIONS,
		scrollHeight: 6000,
		fromTail: 400,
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
	reach(hook, hook.range - 1200);
	hook.emitInput("scrollend");
	assert.equal(hook.layout.heldId(), null);
	spacer.remove();
	hook.setRowTop(980); // the entire viewport is uncovered this time
	const landing = hook.range - 1650;
	reach(hook, landing);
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
	assert.deepEqual(hook.writes, [landing - 80]);
});

test("a departing wheel cannot be cancelled by even a same-position tail write", (t) => {
	const hook = mountHook({ ...START_OPTIONS, fromTail: 0 });
	t.after(hook.close);
	assert.equal(hook.following, true);
	hook.readerInput();
	hook.layout.begin();
	hook.layout.commit();
	hook.triggerResize();
	assert.deepEqual(hook.writes, []);
	assert.equal(hook.following, false, "the wheel itself releases the pin");
});

test("a reversing wheel yields to the latest offset and settles without scrollend", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const hook = mountHook(START_OPTIONS);
	t.after(hook.close);
	hook.readerInput();
	reach(hook, hook.range - 128);
	hook.readerInput(35);
	hook.emitInput("scrollend"); // previous direction
	hook.layout.begin();
	hook.setRowTop(85);
	const landing = hook.range - 93;
	reach(hook, landing);
	hook.layout.commit();
	assert.deepEqual(hook.writes, []);
	t.mock.timers.tick(SETTLE_MS);
	hook.growAboveAnchor();
	assert.deepEqual(hook.writes, [landing + 24]);
});

test("a stationary reader keeps genuine layout displacement, even at equal extent", (t) => {
	const hook = mountHook(START_OPTIONS);
	t.after(hook.close);
	const start = hook.scrollTop;
	hook.layout.begin();
	hook.setRowTop(142);
	hook.layout.commit();
	assert.deepEqual(hook.writes, [start + 22]);
});

/*
 * THE HISTORY WALL IS THE ONE PLACE THIS HOOK STILL WRITES FOR A PREPEND.
 *
 * Blink suppresses scroll anchoring while `scrollTop` is 0, so a page landing
 * above a reader who has scrolled all the way up pushes everything they can
 * see down by its full height. The mutation snapshot leases the top visible
 * row before the commit and answers the displacement with ONE acknowledged
 * write before paint - which also opens the new page above them.
 */
test("a history page landing at the hard top wall restores the top visible row before paint", async (t) => {
	for (const growth of [22, 449, 5753]) {
		await t.test(`${growth}px page`, (t) => {
			// `fromTail` equal to the whole range: mounted on `scrollTop` 0.
			const { hook, top, growAbove } = mountFlowReader(t, 6000, 5200);
			assert.equal(hook.scrollTop, 0);
			hook.readerInput(-41); // still pushing at the wall when it lands
			const page = hook.layout.captureMutation(true);
			assert.ok(page, "the wall leases the visible passage");
			hook.layout.begin();
			growAbove(growth);
			hook.bumpRowCount(20);
			assert.equal(top(), 120 + growth, "the browser anchored nothing");
			page.commit();
			hook.layout.commit();
			assert.equal(top(), 120, "back in place before paint");
			assert.deepEqual(hook.writes, [growth], "one write, the page's height");
			// The event that write fires, then everything else that can follow.
			hook.scrollEvent();
			hook.emitInput("scrollend");
			hook.triggerResize();
			hook.bumpRowCount(0);
			assert.equal(top(), 120);
			assert.deepEqual(hook.writes, [growth], "and never a second one");
			assert.equal(hook.following, false);
		});
	}
});

test("a wall prepend that replaces the first fold holds the next visible row", async (t) => {
	const { hook, top, growAbove, growBelow } = mountFlowReader(t, 6000, 5200);
	const row = hook.scroller.querySelector("[data-record-id]");
	const fold = row.ownerDocument.createElement("div");
	fold.dataset.loLayoutAnchor = "old-tool";
	fold.getBoundingClientRect = () => ({ top: top() - 16, bottom: top() - 4 });
	row.before(fold);
	hook.readerInput(-41);
	assert.equal(hook.layout.captureMutation(true).sample.id, "old-tool");
	const page = hook.layout.captureMutation(true, (id) => id === "held-row");
	assert.equal(page?.sample.id, "held-row");
	hook.layout.begin();
	fold.dataset.loLayoutAnchor = "earlier-tool";
	growAbove(333);
	growBelow(91); // total extent is not the passage's displacement
	hook.bumpRowCount(20);
	page.commit();
	hook.layout.commit();
	assert.equal(top(), 120);
	assert.deepEqual(hook.writes, [333]);
});

test("the wall snapshot stands down for a follower, a flight, newer input and a moved reader", async (t) => {
	await t.test("following the tail", (t) => {
		// A 2px range: the newest row and the history wall are the same place.
		const hook = mountHook({
			...START_OPTIONS,
			scrollHeight: 802,
			fromTail: 0,
		});
		t.after(hook.close);
		assert.equal(hook.following, true);
		assert.equal(
			hook.layout.captureMutation(true),
			null,
			"a follower is put on the new tail instead",
		);
	});
	await t.test("mid-flight", (t) => {
		const { hook } = mountFlowReader(t, 6000, 5200);
		const flight = startFlight(hook);
		flight.step();
		assert.equal(hook.layout.captureMutation(true), null);
		flight.cancel();
	});
	await t.test("input after the lease", (t) => {
		const { hook, top, growAbove } = mountFlowReader(t, 6000, 5200);
		hook.readerInput(-41);
		const page = hook.layout.captureMutation(true);
		growAbove(449);
		hook.readerInput(-41); // a newer gesture owns whatever happens next
		page.commit();
		assert.deepEqual(hook.writes, []);
		assert.equal(top(), 120 + 449);
	});
	await t.test("anchored by the browser after all", (t) => {
		const { hook, top, growAbove } = mountFlowReader(t, 6000, 5200);
		hook.readerInput(-41);
		hook.setScrollTop(1.5); // inside the hard-top band, where anchoring CAN run
		const page = hook.layout.captureMutation(true);
		assert.ok(page);
		growAbove(449, true);
		page.commit();
		assert.deepEqual(hook.writes, [], "the offset already left the wall");
		assert.equal(top(), 120 - 1.5);
	});
});

/*
 * LEAVING A STREAMING TAIL, IN THE 1..24PX BAND.
 *
 * The tail pin is a fact the reader sets, not geometry: 24px is the policy's
 * "still following" tolerance for the chip and the pager, and reading the pin
 * from it meant every token pulled a reader who had moved a few pixels up back
 * down again. What JS hears first about a compositor scroll is not fixed -
 * the wheel event, the scroll event, a ResizeObserver callback for the token
 * that streamed in the same frame, or a React commit - so each must release
 * the pin by itself and none may write the tail.
 */
test("leaving a streaming tail by 1..24px releases the pin at once and is never pulled back", async (t) => {
	for (const departure of [1, 2, 12, 24]) {
		for (const first of ["wheel", "scroll", "resize", "row commit"]) {
			await t.test(`${departure}px, ${first} first`, (t) => {
				const hook = mountHook({
					...START_OPTIONS,
					scrollHeight: 6000,
					fromTail: 0,
				});
				t.after(hook.close);
				const left = hook.range - departure;
				assert.equal(hook.following, true);
				if (first === "wheel") hook.readerInput(-departure);
				// The compositor has already moved; a token wraps the reply
				// below in the same frame, so the tail is now 22px further.
				hook.setScrollTop(left);
				// A reader's travel moves the row on screen by the same delta:
				// this is what tells it apart from scroll anchoring, where the
				// offset drops because layout moved content above the viewport
				// while the row itself stays put (the hook samples the row at
				// its last tail write for exactly that comparison).
				hook.setRowTop(120 + departure);
				hook.setScrollHeight(6022);
				if (first === "scroll") hook.scrollEvent();
				if (first === "resize") hook.triggerResize();
				if (first === "row commit") hook.bumpRowCount();
				assert.equal(hook.following, false, `${first} releases the pin`);
				// Whichever came first, the rest follow - and the stream goes on.
				hook.triggerResize();
				hook.bumpRowCount();
				hook.scrollEvent();
				hook.layout.begin();
				hook.layout.commit();
				for (const height of [6044, 6089, 6111]) {
					hook.layout.begin();
					hook.setScrollHeight(height);
					hook.render();
					hook.layout.commit();
					hook.triggerResize();
				}
				assert.equal(hook.scrollTop, left, "exactly where they stopped");
				assert.deepEqual(hook.writes, [], "no tail write, no correction");
				assert.equal(hook.following, false);
			});
		}
	}
});

/*
 * THE OTHER SHAPE A LAYOUT DROP TAKES: the range GROWS while the offset falls.
 *
 * Scroll anchoring absorbs a reflow above the viewport by lowering scrollTop,
 * and in the same frame a streamed chunk can grow the tail by more than the
 * reflow removed. `departedTail`'s shorter-range guard therefore misses it: the
 * offset is lower and not on the range, exactly what a departing reader
 * presents. What separates them is the held top row: anchoring keeps its
 * viewport offset, a reader's travel moves it by the same delta. Measured on
 * the streaming-replay-bench before this test existed: a 6px drop inside a
 * +124px chunk lost the pin after the first streamed chunk, and every commit
 * afterwards paid a zero-drift anchor read.
 */
test("a scroll-anchored drop with a longer range keeps the pin; a moved row still releases it", (t) => {
	const hook = mountHook({ ...START_OPTIONS, scrollHeight: 6000, fromTail: 0 });
	t.after(hook.close);
	assert.equal(hook.following, true);
	// A first tail write records the top visible row as the comparison sample.
	hook.setScrollHeight(6020);
	hook.triggerResize();
	assert.equal(hook.scrollTop, hook.range, "the streamed token is followed");
	const tail = hook.scrollTop;
	// A reflow above the viewport is absorbed by scroll anchoring: offset down 6
	// with the row where it was, while 124px of reply streams in below.
	hook.setScrollHeight(6020 + 124);
	hook.setScrollTop(tail - 6);
	hook.triggerResize();
	assert.equal(
		hook.following,
		true,
		"the held row did not move: layout, not reader",
	);
	assert.equal(
		hook.scrollTop,
		hook.range,
		"the follower is carried to the new tail",
	);
	// The same offset drop with the row moved by the travel is the reader.
	const written = hook.scrollTop;
	hook.setScrollHeight(6020 + 124 + 124);
	hook.setScrollTop(written - 6);
	hook.setRowTop(120 + 6);
	hook.triggerResize();
	assert.equal(
		hook.following,
		false,
		"the row moved: the reader left the tail",
	);
	assert.equal(
		hook.scrollTop,
		written - 6,
		"no tail write against a departed reader",
	);
});

/*
 * A PIN RE-TAKEN IS A NEW VIEWPORT. The row sample must come from the pin's
 * own viewport, not from the one before the reader left or before a
 * scroll-to-tail flight landed. Each pin-take path seeds `tailAnchor` for that
 * reason; without it the first anchoring drop after any re-pin reads the old
 * row at a different offset as reader travel and releases the pin again.
 */
test("a pin re-taken by a scroll-to-tail landing seeds the anchor sample", (t) => {
	const hook = mountHook({ ...START_OPTIONS, scrollHeight: 6000, fromTail: 0 });
	t.after(hook.close);
	hook.setScrollHeight(6020);
	hook.triggerResize(); // a normal tail write seeds the sample in THIS viewport
	const tail = hook.scrollTop;
	// The flight lands lower in the conversation: the top row is now elsewhere
	// on screen (the old sample measured it at offset 20, this viewport at 60).
	hook.setRowTop(160);
	hook.pinToTail();
	// Then the same anchoring shape: offset down 6, row unmoved, 124px streamed.
	hook.setScrollHeight(6020 + 124);
	hook.setScrollTop(tail - 6);
	hook.triggerResize();
	assert.equal(hook.following, true, "the re-taken pin compared its own row");
	assert.equal(hook.scrollTop, hook.range, "carried to the new tail");
});

test("scrolling back down to the tail seeds the anchor sample", (t) => {
	const hook = mountHook({
		...START_OPTIONS,
		scrollHeight: 6000,
		fromTail: 50,
	});
	t.after(hook.close);
	assert.equal(hook.following, false);
	const tail = hook.range;
	reach(hook, tail); // the reader arrives at the tail: the pin is taken
	assert.equal(hook.following, true, "arrived and re-pinned");
	hook.setScrollHeight(6000 + 124);
	hook.setScrollTop(tail - 6);
	hook.triggerResize();
	assert.equal(hook.following, true, "the re-pin compared its own row");
	assert.equal(hook.scrollTop, hook.range, "carried to the new tail");
});

test("a close at the tail cannot grant a pin it does not own", async (t) => {
	for (const reason of [
		"already released",
		"different control",
		"different view",
		"reader travel",
		"wheel before scroll",
		"still 1px short",
	]) {
		await t.test(reason, (t) => {
			const hook = mountHook({
				...START_OPTIONS,
				scrollHeight: 6000,
				fromTail: 0,
			});
			t.after(hook.close);
			if (reason === "already released") hook.releaseTailPin();
			hook.disclosurePin("summary", true);
			assert.equal(hook.following, false);
			hook.setScrollHeight(6318);
			if (reason === "different view") {
				hook.setSessionKey("next-session");
				hook.releaseTailPin();
			}
			if (reason === "reader travel") {
				hook.setScrollTop(hook.scrollTop - 9);
				hook.scrollEvent();
			}
			if (reason === "wheel before scroll") hook.readerInput(-9);
			// The new limit coincides with the reader's position even after a
			// deliberate departure. Geometry alone must not confer ownership.
			hook.setScrollHeight(
				hook.scrollTop + 800 + (reason === "still 1px short" ? 1 : 0),
			);
			const held = hook.scrollTop;
			hook.disclosurePin(
				reason === "different control" ? "another" : "summary",
				false,
			);
			assert.equal(hook.following, false);
			hook.setScrollHeight(6400);
			hook.bumpRowCount();
			assert.equal(hook.scrollTop, held);
		});
	}
});

/*
 * THE OTHER READING OF A LOWER OFFSET: LAYOUT, NOT THE READER.
 *
 * A turn settling folds its tool rows (the content above a follower gets
 * shorter) in the same frame its foot appears (the tail gets longer). The
 * browser re-anchors the rows on screen, which lowers `scrollTop` by the fold
 * and leaves the follower short of the new tail by the growth: the same two
 * facts a departing reader presents (a lower offset, not on the range). What
 * tells them apart is the range itself - a reader's step never shortens it -
 * and reading this one as a departure strands the follower above the end of
 * every turn.
 */
test("a fold closing above a follower in the frame the tail grows keeps the pin", async (t) => {
	for (const first of ["resize", "row commit"]) {
		await t.test(`${first} first`, (t) => {
			const hook = mountHook({
				...START_OPTIONS,
				scrollHeight: 6000,
				fromTail: 0,
			});
			t.after(hook.close);
			assert.equal(hook.following, true);
			const tail = hook.range;
			// 300px folds away above and scroll anchoring takes it out of the
			// offset; 40px of foot arrives below in the same frame.
			hook.setScrollHeight(6000 - 300 + 40);
			hook.setScrollTop(tail - 300);
			if (first === "resize") hook.triggerResize();
			else hook.bumpRowCount();
			assert.equal(
				hook.following,
				true,
				"layout lowered the offset, not the reader",
			);
			assert.equal(hook.scrollTop, hook.range, "carried to the new tail");
			assert.deepEqual(hook.writes, [hook.range]);
		});
	}
});

test("an upward step never re-pins inside the tail epsilon; only travelling down to the tail does", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 9000;
	t.mock.method(performance, "now", () => now);
	const settle = () => {
		now += SETTLE_MS;
		act(() => t.mock.timers.tick(SETTLE_MS));
	};
	const hook = mountHook({ ...START_OPTIONS, scrollHeight: 6000, fromTail: 0 });
	t.after(hook.close);
	const tail = hook.range;
	hook.readerInput(-20);
	reach(hook, tail - 20);
	hook.emitInput("scrollend");
	settle();
	assert.equal(hook.following, false, "20px up and settled is not a return");
	// Further up, still inside the 24px band, with no wheel event at all.
	reach(hook, tail - 23);
	settle();
	assert.equal(hook.following, false);
	assert.deepEqual(hook.writes, []);
	// Back DOWN, stopping 10px short: travelling, not yet arrived...
	hook.readerInput(13);
	reach(hook, tail - 10);
	assert.equal(hook.following, false, "short of the tail mid-gesture");
	// ...and resting there is the return the band exists to forgive.
	hook.emitInput("scrollend");
	settle();
	assert.equal(hook.following, true, "came down and stopped inside the band");
	hook.setScrollHeight(6022);
	hook.triggerResize();
	assert.equal(hook.scrollTop, hook.range, "the next token is followed");
	assert.deepEqual(hook.writes, [hook.range]);
	hook.scrollEvent(); // that write's own event

	// An upward step from there starts over: released, and held released.
	reach(hook, hook.range - 1);
	assert.equal(hook.following, false);
	settle();
	assert.equal(hook.following, false, "1px up is still not a return");
	// Reaching the newest row itself re-pins without waiting for any settle.
	reach(hook, hook.range);
	assert.equal(hook.following, true, "arrived");
});

test("a range that shrinks under a pinned reader is a clamp, not a departure", (t) => {
	const hook = mountHook({ ...START_OPTIONS, scrollHeight: 6000, fromTail: 0 });
	t.after(hook.close);
	for (const [first, limit] of [
		["scroll", 5000],
		// `scrollHeight` is rounded; the real limit can sit just short of it.
		["scroll", 4799.6],
		["resize", 4500],
		["row commit", 4300],
	]) {
		// A fold closes below: layout clamps the offset onto the shorter range.
		hook.setScrollHeight(Math.ceil(limit) + 800);
		hook.setScrollTop(limit);
		if (first === "scroll") hook.scrollEvent();
		if (first === "resize") hook.triggerResize();
		if (first === "row commit") hook.bumpRowCount();
		hook.scrollEvent();
		hook.triggerResize();
		assert.equal(hook.following, true, `${first} first at ${limit}`);
	}
	// Still following: the next token is answered with the tail.
	hook.setScrollHeight(5200);
	hook.triggerResize();
	assert.equal(hook.scrollTop, hook.range);
});

// Model a float scroll offset rounded to a device pixel. Keep the fixture's
// exact setter as a control: DPR alone cannot establish rounding behavior.
function roundToPixel(value, scale = window.devicePixelRatio) {
	return Math.round(Math.fround(Math.fround(value) * scale)) / scale;
}

function mountLayout(t, applyScrollTop = roundToPixel, mount = {}) {
	// 80px above the tail of the default 200px range: `scrollTop` 120.
	const hook = mountHook({
		...START_OPTIONS,
		fromTail: 80,
		applyScrollTop,
		...mount,
	});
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
	assert.equal(hook.scrollTop, 121);
	// One `scrollTop` read per commit (the writer's own `before`) plus the
	// read-back of each real write. Following the tail is the pin now, not a
	// geometry read, which is where the other seventeen went.
	assert.deepEqual(counts, { setters: 2, getters: 19, rects: 34 });
	assert.deepEqual(hook.writes, [120 + 15 / 32, 120.5]);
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
			assert.deepEqual(hook.writes, [120.125, 120.1875]);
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
	assert.deepEqual(hook.writes, [120.125, 120.1875, 120.15625]);
	assert.equal(hook.scrollTop, 120.15625);
});

test("layout rounding: a clamped history wall does not teach the opposite direction", (t) => {
	// At the history wall (`scrollTop` 0) a correction further up has nowhere
	// to go. Those clamped writes are not sub-pixel evidence, so the first
	// step back into the range must still reach the engine.
	const { hook, commit } = mountLayout(t, (value) => Math.max(0, value), {
		fromTail: undefined,
		scrollTop: 0,
	});
	commit(-0.375);
	commit(-0.25);
	commit(0.125);
	assert.deepEqual(hook.writes, [0, 0, 0.125]);
	assert.equal(hook.scrollTop, 0.125);
});

test("layout rounding: use the witnessed interval across whole pixels, never off-grid", async (t) => {
	for (const [scale, offGrid] of [
		[1.25, 121],
		[2, 120.5],
	]) {
		await t.test(`${scale}x`, (t) => {
			const { hook, commit } = mountLayout(t);
			window.devicePixelRatio = scale;
			commit(0.1875);
			hook.setScrollTop(116);
			commit(0.125);
			assert.deepEqual(hook.writes, [120.1875]);
			hook.setScrollTop(offGrid);
			commit(0.125);
			hook.setScrollTop(120);
			commit(0.125);
			assert.deepEqual(hook.writes, [120.1875, offGrid + 0.125, 120.125]);
		});
	}
});

test("layout rounding: an effective subpixel correction invalidates the interval", (t) => {
	const { hook, commit } = mountLayout(t, (value) => roundToPixel(value, 2));
	commit(0.125);
	commit(0.375);
	assert.equal(hook.scrollTop, 120.5);
	hook.setScrollTop(120);
	commit(0.0625);
	assert.deepEqual(hook.writes, [120.125, 120.375, 120.0625]);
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
			assert.equal(hook.scrollTop, 120);
			assert.equal(hook.writes.length, 2);
		});
	}
});

test("layout rounding: large float32 targets neither borrow nor teach a no-op", (t) => {
	const { hook, commit } = mountLayout(t);
	hook.setScrollHeight(20_000_000);
	commit(0.4375);
	// At this magnitude 3/8 rounds to 1/2, which can move a whole pixel.
	hook.setScrollTop(4_194_306);
	commit(0.375);
	assert.equal(hook.scrollTop, 4_194_307);
	// Here 1/4 vanishes in conversion. That says nothing about small offsets.
	hook.setScrollTop(16_777_216);
	commit(0.25);
	hook.setScrollTop(120);
	commit(0.125);
	assert.deepEqual(
		hook.writes,
		[120.4375, 4_194_306.375, 16_777_216.25, 120.125],
	);
	// Exact in CSS pixels but a float tie only AFTER the scale conversion.
	window.devicePixelRatio = 1.5;
	commit(0.25);
	hook.setScrollTop(2_000_000);
	commit(0.25);
	assert.equal(hook.scrollTop, 3_000_001 / 1.5);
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
	// Back at the tail and following it: the tail write is not a sub-pixel
	// correction and never asks for the scale.
	hook.setScrollTop(hook.range);
	hook.pinToTail();
	hook.layout.begin();
	hook.setScrollHeight(1040);
	hook.layout.commit();
	hook.bumpRowCount();
	assert.equal(reads, 2);
	assert.deepEqual(hook.writes, [120.25, 119.875, 120.5, 240]);
});

test("layout rounding: click, navigation and native key travel keep ownership without paging", (t) => {
	const hook = mountHook({
		applyScrollTop: roundToPixel,
		fromTail: 3000,
		scrollHeight: 10204,
		hiddenRows: 120,
	});
	t.after(hook.close);
	const start = hook.scrollTop;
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
	reach(hook, start - 24);
	hook.layout.begin();
	hook.setRowTop(168);
	hook.layout.commit();
	assert.equal(hook.layout.nativeKeyActive(), true);
	reach(hook, start - 600);
	hook.emitInput("scrollend");
	hook.flushFrames(4);
	assert.equal(hook.scrollTop, start - 600);
	assert.deepEqual(hook.writes, [start + 0.375]);
	assert.equal(hook.asked + hook.widenCalls, 0);
});

test("continued travel releases a hard-wall reveal, not its first real layout correction", (t) => {
	const hook = mountHook({
		...START_OPTIONS,
		hiddenRows: 120,
		scrollHeight: 10204,
		scrollTop: 104,
	});
	t.after(hook.close);
	hook.readerInput();
	reach(hook, 0);
	hook.flushFrames();
	assert.equal(hook.widenCalls, 1, "the hard wall is not deferred");
	// At `scrollTop` 0 the browser suppresses scroll anchoring, so the page
	// lands as pure displacement: the whole 400px pushes the reader's row.
	hook.setScrollHeight(10604);
	hook.setRowTop(520);
	hook.bumpRowCount();
	assert.deepEqual(hook.writes, [400], "real reveal displacement at the wall");
	hook.setRowTop(120);
	hook.scrollEvent();
	hook.layout.begin();
	// The reader keeps travelling into the new page while a reply wraps
	// below them: 26px of their own, and a range that grew by 22.
	hook.setRowTop(146);
	hook.setScrollHeight(10626);
	hook.setScrollTop(374);
	hook.triggerResize();
	hook.layout.commit();
	hook.scrollEvent();
	hook.emitInput("scrollend");
	assert.equal(hook.scrollTop, 374, "no restore to the landing");
	hook.growAboveAnchor();
	assert.deepEqual(hook.writes, [400, 398]);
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
	// The offsets and the 10204 -> 10226 extent are from the 1,440-phrase
	// ChatPage trace, restated on the top-down axis as [key, px above the tail
	// at the press, first native frame, rest of the trip]. Only the geometry
	// and Chromium's native steps are supplied; the reply grows BELOW the
	// reader, so the tail moves 22px away mid-trip and nothing they see does.
	for (const [key, fromTail, first, rest] of [
		["ArrowUp", 0, -1.5, -38.5],
		["ArrowDown", 40, 1.5, 38.5],
		["PageUp", 0, -4, -316],
		["PageDown", 1500, 4, 316],
		["End", 2839, 24.5, "tail"],
	]) {
		await t.test(key, (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const hook = mountHook({
				...START_OPTIONS,
				fromTail,
				scrollHeight: 10204,
			});
			try {
				hook.scroller.tabIndex = 0;
				hook.scroller.focus();
				const start = hook.scrollTop;
				if (fromTail !== 0) {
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
				reach(hook, start + first);
				t.mock.timers.tick(SETTLE_MS / 2); // input quiet, still scrolling
				// A token commits between two frames of Chromium's key animation.
				// Any write here - the tail included - cancels the rest of the trip.
				hook.layout.begin();
				hook.setScrollHeight(10226);
				hook.layout.commit();
				hook.triggerResize();
				assert.equal(
					hook.scrollTop,
					start + first,
					"no correction between frames",
				);
				assert.deepEqual(hook.writes, []);
				assert.equal(hook.layout.nativeKeyActive(), true, "still moving");
				const landing = rest === "tail" ? hook.range : start + first + rest;
				reach(hook, landing);
				hook.emitInput("scrollend");
				assert.equal(hook.layout.nativeKeyActive(), false, "landed");
				// A downward trip that ends inside the tail epsilon is the reader
				// returning to the live edge; an upward one never re-pins.
				const returned = hook.range - landing <= 24 && first > 0;
				assert.equal(hook.following, returned);
				hook.growAboveAnchor();
				assert.equal(
					hook.scrollTop,
					returned ? hook.range : landing + 24,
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
					fromTail: 1757.5,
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
					// 22px land ABOVE the reader before the key's first frame.
					// Scroll anchoring moves the offset by exactly that much:
					// a scrollend, the scroll, and another scrollend at the
					// same place. All of it is content; none is the key.
					hook.setScrollHeight(10383);
					hook.setScrollTop(hook.scrollTop + 22);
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
					// The same anchoring shift, mid-trip, with its own scrollend.
					hook.setScrollHeight(10383);
					reach(hook, hook.scrollTop + 22);
					hook.emitInput("scrollend");
				}
				const before = hook.scrollTop;
				hook.layout.begin();
				hook.setScrollHeight(10428);
				hook.setRowTop(98);
				hook.layout.commit();
				hook.triggerResize();
				assert.equal(hook.scrollTop, before, "no competing writer");
				const landing =
					key === "End"
						? hook.range
						: hook.range - (key === "PageUp" ? 2100 : 1400);
				reach(hook, landing);
				hook.emitInput("scrollend");
				hook.growAboveAnchor();
				// End arrives at the live edge and follows it; a page lands on
				// a passage and holds that.
				assert.equal(hook.scrollTop, key === "End" ? hook.range : landing + 24);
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
				fromTail: 0,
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
			hook.setScrollTop(hook.range - 2.5);
			hook.emitInput("scrollend"); // arrived before the first scroll event
			hook.scrollEvent();
			hook.layout.begin();
			assert.equal(hook.layout.heldId(), null);
			const away = hook.range - 1757.5;
			reach(hook, away);
			hook.emitInput("scrollend");
			hook.pointerDown();
			hook.pointerUp();
			step(65);
			assert.equal(hook.keyDown("End"), false, "one owner, not two");
			// The reply keeps growing below: the tail the flight is aimed at
			// moves away while it is in the air.
			hook.setScrollHeight(10383);
			hook.triggerResize();
			step(32);
			hook.growAboveAnchor();
			step(132);
			assert.ok(hook.scrollTop > away && hook.scrollTop < hook.range);
			if (finish === "wheel") hook.readerInput(-80);
			if (finish === "drag") hook.pointerDown();
			if (finish === "PageUp") assert.equal(hook.keyDown("PageUp"), true);
			if (finish === "switch") hook.setSessionKey("other");
			const taken = hook.range - 800;
			if (finish !== "land") reach(hook, taken);
			step(600);
			if (finish === "land") {
				assert.equal(hook.scrollTop, hook.range, "landed on the LIVE tail");
				assert.equal(hook.following, true, "a clean landing re-pins");
				hook.scrollEvent();
				hook.growAboveAnchor();
				hook.layout.begin();
				hook.setScrollHeight(12756);
				hook.layout.commit();
				assert.equal(hook.scrollTop, hook.range);
			} else {
				assert.equal(hook.scrollTop, taken, "later input owns the offset");
				assert.equal(hook.following, false, "a cancelled flight never pins");
			}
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
		fromTail: 8680, // 724px below the history wall
		scrollHeight: 10204,
	});
	t.after(hook.close);
	hook.scrollEvent();
	t.mock.timers.tick(SETTLE_MS);
	assert.equal(hook.layout.heldId(), "held-row");
	assert.equal(hook.keyDown("PageUp"), true);
	const start = hook.scrollTop;
	for (let i = 1; i <= 8; i++) {
		now += 16;
		t.mock.timers.tick(16);
		reach(hook, start - 45 * i);
		hook.flushFrames();
	}
	assert.equal(hook.widenCalls, 0);
	hook.layout.begin();
	hook.setRowTop(98);
	hook.layout.commit();
	assert.equal(hook.scrollTop, start - 360);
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
				reach(hook, hook.range - 90);
				reach(hook, hook.range - 100);
			},
		],
		["flight", (hook) => startFlight(hook).cancel()],
		["switch", (hook) => hook.setSessionKey("other-view")],
	]) {
		await t.test(name, (t) => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const hook = mountHook(START_OPTIONS);
			t.after(hook.close);
			hook.scroller.tabIndex = 0;
			hook.scroller.focus();
			hook.keyDown("PageUp");
			reach(hook, hook.range - 80);
			hook.keyDown("PageUp", { repeat: true });
			hook.emitInput("scrollend"); // previous key, no new motion yet
			const landed = hook.range - 100;
			reach(hook, landed);
			hook.layout.begin();
			assert.equal(hook.layout.heldId(), null, "repeat still owns motion");
			assert.equal(hook.layout.nativeKeyActive(), true);
			interrupt(hook);
			assert.equal(hook.layout.nativeKeyActive(), false, "the key yielded");
			// Whatever took over is itself a gesture; once it is quiet the
			// layout owns displacement again.
			act(() => t.mock.timers.tick(SETTLE_MS));
			hook.layout.begin();
			hook.setRowTop(110);
			hook.layout.commit();
			assert.equal(hook.scrollTop, landed - 10, "layout can correct again");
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
		fromTail: 9040, // 364px from the wall, inside the 400px prefetch zone
		scrollHeight: 10204,
	});
	t.after(hook.close);
	hook.scroller.tabIndex = 0;
	hook.scroller.focus();
	const start = hook.scrollTop;
	hook.keyDown("ArrowUp");
	for (let i = 1; i <= 4; i++) {
		now += SETTLE_MS / 4;
		t.mock.timers.tick(SETTLE_MS / 4);
		// The reply wraps below: the range grows and the reader does not move.
		hook.setScrollHeight(10204 + i * 22);
		hook.triggerResize();
		hook.scrollEvent();
		hook.emitInput("scrollend");
		hook.flushFrames();
	}
	assert.equal(hook.scrollTop, start);
	assert.equal(hook.layout.nativeKeyActive(), false);
	assert.equal(hook.widenCalls, 1);
});

test("clamped and motionless PageUp presses cannot strand a suspended hold", (t) => {
	// The shared timer checks the latest key's deadline against performance.now().
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 9000 });
	t.mock.method(performance, "now", () => Date.now());
	// 200px above the tail of a 200px range: on the history wall.
	const hook = mountHook({ ...START_OPTIONS, fromTail: 200 });
	try {
		assert.equal(hook.scrollTop, 0);
		hook.keyDown("PageUp");
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, 24, "clamped reader held immediately");
		t.mock.timers.tick(1);
		hook.keyDown("PageUp");
		// No native scroll or scrollend. Only the second key's deadline may release it.
		t.mock.timers.tick(SETTLE_MS - 1);
		assert.equal(hook.layout.heldId(), null, "first deadline is too early");
		t.mock.timers.tick(1);
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, 48, "motionless key released at settle");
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
		reach(hook, hook.range - 130);
		hook.keyDown("PageUp");
		hook.emitInput("scrollend"); // the interrupted previous animation
		reach(hook, hook.range - 170);
		assert.equal(hook.showConversationStart, false);
		reach(hook, hook.range - 200);
		assert.equal(hook.showConversationStart, true);
	} finally {
		hook.close();
	}
});

test("PageUp survives a reveal and its own-write compensation at the wall", () => {
	const hook = mountHook({ ...START_OPTIONS, hasMore: true });
	try {
		hook.keyDown("PageUp");
		reach(hook, 0);
		assert.equal(hook.showConversationStart, false, "only the window top");
		hook.keyDown("PageUp");
		// The last page lands above a reader on the wall. Scroll anchoring is
		// off at `scrollTop` 0, so the pager writes the 200px itself.
		hook.presentHistory(exhaustedPage);
		hook.ownWrite(200);
		hook.scrollEvent();
		hook.triggerResize();
		hook.emitInput("scrollend");
		assert.equal(hook.showConversationStart, false, "compensated, not there");
		// A correction can even put them back ON the wall. That is still ours.
		hook.ownWrite(-200);
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"own write onto the true top",
		);
		hook.ownWrite(100);
		hook.scrollEvent();
		reach(hook, 0);
		assert.equal(hook.showConversationStart, true, "the key finished the trip");
	} finally {
		hook.close();
	}
});

test("PageUp credits only extra travel after a final reveal and correction", async (t) => {
	for (const [name, correction, nativeArrival] of [
		["coalesced native arrival", 200, true],
		["correction only", 200, false],
		// Uncompensated, the reader is left sitting on the new top without
		// having moved at all: geometry put them there.
		["extent only", null, false],
	]) {
		await t.test(name, () => {
			const hook = mountHook({ ...START_OPTIONS, hasMore: true });
			try {
				hook.keyDown("PageUp");
				reach(hook, 0);
				hook.keyDown("PageUp");
				hook.presentHistory(exhaustedPage);
				if (correction !== null) hook.ownWrite(correction);
				if (nativeArrival) hook.setScrollTop(0);
				assert.equal(
					hook.scrollTop,
					correction !== null && !nativeArrival ? 200 : 0,
				);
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
		reach(hook, hook.range - 150);
		hook.emitInput("scrollend");
		reach(hook, hook.range - 200);
		assert.equal(hook.showConversationStart, false);
	} finally {
		hook.close();
	}
});

test("a held scrollbar drag survives the final page and its layout offset", () => {
	const hook = mountHook({ ...START_OPTIONS, hasMore: true });
	try {
		hook.pointerDown();
		reach(hook, 0);
		hook.presentHistory(exhaustedPage);
		hook.triggerResize();
		// The wall prepend's compensation: the row they were on, back in place.
		hook.ownWrite(200);
		hook.scrollEvent();
		hook.emitInput("scrollend");
		hook.pointerUp("pointerup", 2); // a different pointer does not end the drag
		assert.equal(
			hook.showConversationStart,
			false,
			"final page is not arrival",
		);
		reach(hook, 0);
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
				reach(hook, hook.range - 170);
				const releaseNavigation = mode.startsWith("navigation")
					? hook.layout.retainNavigation()
					: undefined;
				if (mode === "geometry mismatch") hook.setScrollHeight(1010);
				if (mode === "own correction") hook.ownWrite(-30);
				else if (mode !== "motion after release") hook.setScrollTop(0);
				if (mode === "navigation released") releaseNavigation();
				assert.equal(hook.showConversationStart, false);
				hook.pointerUp(
					mode === "pointercancel" || mode === "blur" ? mode : "pointerup",
				);
				assert.equal(hook.showConversationStart, mode === "pointerup");
				if (mode === "navigation active") releaseNavigation();
				if (mode === "motion after release")
					hook.setScrollTop(hook.range - 200);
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
				reach(hook, hook.range - 200);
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
			reach(hook, hook.range - 200);
			assert.equal(hook.showConversationStart, false, "leased write at top");
			hook.setScrollTop(hook.range - 100);
		} finally {
			release();
		}
		hook.scrollEvent();
		const releaseAtTop = hook.layout.retainNavigation();
		hook.setScrollTop(hook.range - 200);
		releaseAtTop();
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"deferred navigation scroll",
		);
		reach(hook, hook.range - 170);
		reach(hook, hook.range - 200);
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
	const hook = mountHook({ ...START_OPTIONS, scrollHeight: 844, fromTail: 0 });
	try {
		assert.equal(hook.compactStartSlot, true, "fresh short view needs no box");
		hook.readerInput();
		hook.setScrollTop(hook.range - 44);
		hook.scrollEvent();
		assert.equal(hook.showConversationStart, false, "only the box overflows");
		hook.setScrollHeight(850);
		hook.triggerResize();
		assert.equal(hook.compactStartSlot, false, "overflow needs the reserve");
		// Arrival is travel, never geometry: the six new pixels do not by
		// themselves put a reader who was already at `scrollTop` 0 "at the start".
		reach(hook, 6);
		hook.readerInput();
		reach(hook, 0);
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
	const hook = mountHook({ ...START_OPTIONS, scrollHeight: 800, fromTail: 0 });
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
			fromTail: 0,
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
	const hook = mountHook({ ...START_OPTIONS, fromTail: 200 });
	try {
		hook.readerInput();
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"restored top did not move",
		);
		hook.setScrollTop(hook.range - 100);
		hook.scrollEvent();
		hook.readerInput();
		hook.ownWrite(-100);
		hook.scrollEvent();
		assert.equal(hook.showConversationStart, false, "acknowledged restoration");
		hook.setScrollTop(hook.range - 120);
		hook.scrollEvent();
		hook.readerInput();
		hook.emitInput("scrollend");
		hook.setScrollTop(hook.range - 200);
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"an ended gesture cannot be spent",
		);
		hook.setScrollTop(hook.range - 160);
		hook.scrollEvent();
		hook.pointerDown();
		hook.setScrollHeight(1010);
		hook.setScrollTop(hook.range - 210);
		hook.scrollEvent();
		assert.equal(
			hook.showConversationStart,
			false,
			"the extent supplied the motion",
		);
		hook.setScrollTop(hook.range - 150);
		hook.scrollEvent();
		hook.readerInput();
		hook.setScrollTop(hook.range - 210);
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
	fromTail: 0,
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
				hook.range,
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
		fromTail: 0,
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
		["off-tail reader", { ...skinnyPage, fromTail: 200, scrollHeight: 1200 }],
		["reader input during the open", openingSkeleton],
	];
	for (const [name, first] of controls) {
		const hook = mountHook({ fromTail: 0, ...first });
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
	const hook = mountHook({ ...skinnyPage, fromTail: 0, scrollHeight: 1600 });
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
		fromTail: 0,
		scrollHeight: 802,
		openingPresentation: "skip",
	});
	try {
		assert.deepEqual(
			[hook.widenCalls, hook.asked],
			[0, 0],
			"skipped opens do not auto-fill",
		);
		hook.setScrollTop(hook.range - 2);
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
		// Pinned to the newest row of a 2px range, so the hard top is inside
		// the tail tolerance and a page landing above is followed, not read.
		const hook = mountHook({
			hiddenRows: 0,
			fromTail: 0,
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
		const held = layoutOnly.scrollTop;
		layoutOnly.growAboveAnchor();
		assert.equal(
			layoutOnly.scrollTop,
			held + 24,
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
		const left = laterInput.scrollTop;
		laterInput.readerInput();
		laterInput.growAboveAnchor();
		assert.equal(
			laterInput.scrollTop,
			left,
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
		// Hard top: 2px below the oldest row of this 200px range.
		hook.setScrollTop(2);
		hook.readerInput();
		hook.flushFrames(4);
		assert.equal(loads, 1, "the hard-top push buys its round trip");
		// Let the fetch's promise resolve, then land the page the way the app
		// does: rows arrive, the extent grows under the reader, and the window
		// is still holding 60 of them back. The reader is now OFF the hard top
		// (distance 100) but inside the zone, which is the whole reason the
		// debt has to wait for a settle: `settled` is only free at the wall.
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(1400);
		hook.setScrollTop(100);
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
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: false,
		scrollHeight: 2000,
		fromTail: 200,
	});
	try {
		const place = hook.scrollTop;
		hook.readerInput();
		// The gesture settles: the rearm fires on its own timer (the same
		// SETTLE_MS the policy debounces input with), and nothing about the
		// settle itself may move the reader.
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);
		assert.equal(hook.scrollTop, place, "the settle itself writes nothing");
		// A collapse-shaped change: the extent shrinks and the held row is
		// dragged down 24px. The correction must land it back where the reader
		// left it.
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			place + 24,
			"the standing sample absorbs the change after a settle",
		);
	} finally {
		hook.close();
	}
});

test("the layout coordinator never erases a deliberate 10px tail-away scroll", () => {
	const hook = mountHook({ fromTail: 0 });
	try {
		const tail = hook.range;
		assert.equal(hook.following, true);
		hook.layout.begin();
		// No wheel event: the compositor moved first and `scroll` is all we get.
		reach(hook, tail - 10);
		hook.layout.commit();
		assert.equal(hook.scrollTop, tail - 10);
		assert.equal(hook.following, false, "any upward step releases the pin");
		// A new transaction must not reinterpret the policy's 24px ownership
		// epsilon as a tail snap after that input revision has settled.
		hook.layout.begin();
		hook.layout.commit();
		hook.triggerResize();
		assert.equal(hook.scrollTop, tail - 10);
		// Travelling back DOWN onto the newest row is what re-pins.
		reach(hook, tail);
		assert.equal(hook.following, true, "downward reach to the tail re-pins");
		hook.layout.begin();
		reach(hook, tail - 0.25);
		hook.layout.commit();
		hook.layout.begin();
		hook.layout.commit();
		hook.triggerResize();
		assert.equal(
			hook.scrollTop,
			tail - 0.25,
			"subpixel reader input is not a tail pin",
		);
		assert.equal(hook.following, false);
		assert.deepEqual(hook.writes, []);
	} finally {
		hook.close();
	}
});

test("a layout change at the tail is not fought - the tail follows", async () => {
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: false,
		scrollHeight: 2000,
		fromTail: 200,
	});
	try {
		// Establish the standing sample away from the tail...
		hook.readerInput();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);
		assert.equal(hook.layout.heldId(), "held-row");
		// ...then the reader scrolls back down to the newest end and content
		// changes. The pin must both refuse the correction and drop the sample:
		// at the tail the newest content is followed, and holding anything
		// there would fight the following the transcript wants.
		hook.readerInput(80);
		reach(hook, hook.range);
		assert.equal(hook.following, true);
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, hook.range, "the tail follows the growth");
		assert.deepEqual(hook.writes, [hook.range], "one write, to the tail");
		assert.equal(hook.layout.heldId(), null);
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
 * case pins the adopted reading: 24px (the grow's 24 absorbed against the
 * post-motion place) where the blocked reading writes 48 (pre-motion sample, so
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
		// post-motion place rather than against the pre-motion sample the
		// expired hold kept, which would undo the motion too and write 48.
		const place = hook.scrollTop;
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			place + 24,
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
		hook.setScrollTop(hook.range - 600);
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
		hook.setScrollTop(hook.range);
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
		hook.setScrollTop(hook.range - 600);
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
		hook.setScrollTop(hook.range - 600);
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
		hook.setScrollTop(hook.range - 600);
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
		hook.setScrollTop(hook.range - 600);
		assert.equal(
			hook.mayAutoWalk(),
			false,
			"a reader up in the history is not walked on their behalf",
		);
		hook.setScrollTop(hook.range - 20);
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
		const standing = hook.scrollTop;
		assert.equal(standing, 174, "the reader's hold is standing");
		hook.pointerDown(); // the bar press
		hook.ownWrite(-30); // the press-anchor write, acknowledged
		hook.scrollEvent(); // the event that write fires
		hook.growAboveAnchor();
		// The held row is now 48px below its sampled place (both growths; the
		// fixture's rect does not follow `scrollTop`), and all of it is absorbed.
		assert.equal(
			hook.scrollTop,
			standing - 30 + 48,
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
			174 - 30,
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
		const before = hook.scrollTop;
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			before + 24,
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
		const standing = hook.scrollTop;
		assert.equal(standing, 174, "the hold is standing");
		hook.pointerDown();
		/*
		 * A clamp at the scroller's range (or a write landing on the number already
		 * there) produces no offset change, and therefore no `scroll` event to
		 * consume an acknowledgement. An unguarded `+= 1` would sit pending and
		 * swallow the reader's NEXT scroll - the same mis-attribution mirrored.
		 */
		hook.ownWrite(0);
		hook.setScrollTop(standing - 30); // the reader's own motion, arriving right after
		hook.scrollEvent();
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			standing - 30,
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
		const standing = hook.scrollTop;
		assert.equal(standing, 174, "the reader's hold is standing");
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
		const moved = standing - 30 + 10 - 34;
		hook.setScrollTop(moved); // the reader's own motion, right after
		hook.scrollEvent();
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			moved,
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
		hook.setScrollTop(hook.range - 600);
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
		hook.setScrollTop(hook.range - 600);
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
		hook.setScrollTop(hook.range - 600);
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
		hook.setScrollTop(hook.range - 600);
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
		hook.setScrollTop(hook.range - 600);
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
	// 2000px above the tail of a 3200px range.
	const away = {
		hiddenRows: 0,
		hasMore: false,
		scrollHeight: 4000,
		fromTail: 2000,
	};
	const hook = mountHook(away);
	try {
		const start = hook.scrollTop;
		hook.readerInput();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);
		assert.equal(hook.layout.heldId(), "held-row", "a standing hold exists");
		const flight = startFlight(hook);
		flight.step(); // first frame: reads start, no motion
		flight.step();
		const mid = hook.scrollTop;
		assert.ok(mid > start && mid < hook.range, "mid-flight");
		// 400px arrive while the flight is in the air: the tail itself moves.
		hook.growAboveAnchor();
		assert.equal(
			hook.scrollTop,
			mid,
			"the released hold writes nothing against the flight",
		);
		while (flight.pending()) flight.step();
		assert.deepEqual(flight.outcomes, ["landed"]);
		assert.equal(hook.range, 3600);
		assert.equal(hook.scrollTop, hook.range, "lands on the LIVE tail");
		assert.equal(hook.following, true, "a clean landing pins the tail");
	} finally {
		hook.close();
	}

	// Control: the same standing hold with no flight still corrects the growth,
	// so the silence above is the sink's doing, not a hold that never existed.
	const control = mountHook(away);
	try {
		const start = control.scrollTop;
		control.readerInput();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		control.flushFrames(2);
		control.growAboveAnchor();
		assert.equal(
			control.scrollTop,
			start + 24,
			"the hold corrects without a flight",
		);
	} finally {
		control.close();
	}
});

test("mid-flight, an unclaimed scroll and a pending settle cannot re-arm the hold (R1-2/U1)", async () => {
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: false,
		scrollHeight: 5000,
		fromTail: 3000,
	});
	try {
		// The reader's last scroll leaves a settle timer pending at takeoff.
		hook.readerInput();
		const flight = startFlight(hook);
		flight.step();
		flight.step();
		// The browser's own anchoring shifts the offset by the 55px that landed
		// above the viewport: an event the single own-write slot cannot claim.
		hook.setScrollTop(hook.scrollTop + 55);
		hook.scrollEvent();
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS + 80));
		hook.flushFrames(2);
		const mid = hook.scrollTop;
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, mid, "no anchor write mid-flight");
		hook.growAboveAnchor();
		assert.equal(hook.scrollTop, mid, "still none on the next resize");
		while (flight.pending()) flight.step();
		assert.equal(hook.scrollTop, hook.range);
	} finally {
		hook.close();
	}
});

test("a layout transaction begun away from the tail is dropped by the flight and writes nothing after landing (R1-1)", () => {
	const hook = mountHook({
		hiddenRows: 0,
		hasMore: false,
		scrollHeight: 3000,
		fromTail: 1500,
	});
	try {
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
		assert.equal(hook.scrollTop, hook.range);
		for (let i = 0; i < 15; i++) {
			hook.setRowTop(400 + i * 10);
			hook.layout.commit(true);
		}
		assert.equal(
			hook.scrollTop,
			hook.range,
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
		hook.setScrollTop(hook.range - 190);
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
		control.setScrollTop(control.range - 190);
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
	const hook = mountHook({ hiddenRows: 0, hasMore: false, fromTail: 0 });
	try {
		assert.equal(hook.following, true);
		hook.flushFrames(2);
		hook.resetScrollTopReads();
		// A streamed token re-renders the transcript without adding a row. That
		// is the hot path, and it must not touch layout at all.
		for (let i = 0; i < 5; i += 1) hook.render();
		assert.equal(
			hook.scrollTopReads,
			0,
			"every-commit effects short-circuit before reading el.scrollTop when anchor.sample is null",
		);
		// A ROW ARRIVING is the one commit that pays: the pinned reader is put
		// on the new tail before paint (the browser no longer keeps them there
		// by itself), which costs the snap's own single read and nothing more.
		hook.bumpRowCount(1);
		assert.equal(hook.scrollTopReads, 1, "one bounded pre-paint tail snap");
		assert.deepEqual(hook.writes, [], "already on the tail: nothing written");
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
			[1, 0, "loading", hook.range],
			"local window widens first without a click",
		);
		// Widen reveals hidden rows, bringing height to 1100 (scrollable, still < 1600).
		hook.setScrollHeight(1100);
		hook.setHiddenRows(0);
		hook.flushFrames(4);
		assert.deepEqual(
			[hook.widenCalls, hook.asked, hook.slotState, hook.scrollTop],
			[1, 1, "loading", hook.range],
			"still underfilled past 1 viewport: automatically fetches durable page",
		);
		// Page 1 lands and grows height to 1700 (>= 2 * 800).
		await new Promise((resolve) => setTimeout(resolve, 0));
		hook.setScrollHeight(1700);
		hook.bumpRowCount(20);
		hook.flushFrames(4);
		assert.deepEqual(
			[hook.widenCalls, hook.asked, hook.slotState, hook.scrollTop, pageNum],
			[1, 1, "idle", hook.range, 1],
			"backfill stops once >= 2 viewports are populated and keeps tail anchored",
		);

		assert.equal(hook.range, 900);
		// Scrolling the whole range up reaches the history wall and triggers normal scroll-up paging.
		hook.setScrollTop(0);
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
		fromTail: 0,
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
		fromTail: 0,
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
		fromTail: 0,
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
		fromTail: 0,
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
		fromTail: 0,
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
		// The pinned reader was put on the new tail before paint; this is the
		// `scroll` event that write fires.
		assert.equal(hook.scrollTop, hook.range);
		hook.scrollEvent();
		hook.setScrollTop(hook.range - 140);
		hook.flushFrames(6);
		assert.equal(hook.asked, 0, "off-tail reader is not auto-backfilled");

		// Returning to the tail without changing geometry must resume backfill.
		hook.setScrollTop(hook.range);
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
		fromTail: 0,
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
		fromTail: 200,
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
		while (flight.pending() && hook.range - hook.scrollTop > 8 && guard < 40) {
			flight.step(16);
			guard += 1;
		}
		assert.equal(
			flight.pending(),
			true,
			"flight still active before final frame",
		);
		// Simulate browser subpixel rounding clamping scrollTop onto the tail while
		// flying is still true: the final landing write produces no scroll event.
		hook.setScrollTop(hook.range);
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
