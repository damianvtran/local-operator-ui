import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * `useScrollToBottom`'s flight LIFECYCLE, mounted (PR #2068 agent review round
 * 1, R1-3). `scroll-to-tail.test.mjs` proves the driver in isolation; this
 * proves the page hook that owns it: the jump-to-latest chip retires at
 * takeoff rather than at the landing, a conversation switch and an unmount
 * each cancel the flight (no frame writes a scroller it no longer belongs to),
 * and a reader's gesture that cancels the flight puts the chip back on the
 * real offset.
 *
 * The browser env (`browserTailScrollEnv`) reads `window.requestAnimationFrame`
 * and `performance.now()`, so both are replaced with a clock this file steps.
 */
const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, "node_modules", ".cache", "scroll-to-bottom-flight");
const bundle = await build({
	stdin: {
		contents:
			'export { useScrollToBottom } from "./src/renderer/src/shared/hooks/use-scroll-to-bottom";',
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	write: false,
});
mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, "use-scroll-to-bottom.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const { useScrollToBottom } = await import(
	new URL(`file://${bundlePath}`).href
);
const { createRoot } = await import("react-dom/client");

after(() => {
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

function mount({ start = 2200, reducedMotion = false, count = 1 } = {}) {
	const dom = new JSDOM(
		'<!doctype html><div id="root"></div><div id="scroller"></div>',
		{ url: "http://localhost/", pretendToBeVisual: true },
	);
	const { window } = dom;
	window.matchMedia = () => ({ matches: reducedMotion });
	const scroller = window.document.querySelector("#scroller");
	let top = start;
	const writes = [];
	Object.defineProperties(scroller, {
		clientHeight: { configurable: true, value: 800 },
		scrollHeight: { configurable: true, value: 6000 },
		scrollTop: {
			configurable: true,
			get: () => top,
			set: (value) => {
				const maxTop = Math.max(
					0,
					scroller.scrollHeight - scroller.clientHeight,
				);
				top = Math.max(0, Math.min(maxTop, value));
				writes.push(top);
			},
		},
	});
	let clock = 0;
	const frames = new Map();
	let nextFrame = 1;
	const raf = (cb) => {
		const id = nextFrame++;
		frames.set(id, cb);
		return id;
	};
	const caf = (id) => frames.delete(id);
	const observed = new Map();
	const content = () => scroller.querySelector("[data-lo-transcript-content]");
	const mountContent = () => {
		const column = window.document.createElement("div");
		column.setAttribute("data-lo-transcript-content", "");
		scroller.replaceChildren(window.document.createElement("output"), column);
	};
	if (count) mountContent();
	window.ResizeObserver = class {
		constructor(callback) {
			this.callback = callback;
		}
		observe(node) {
			observed.set(node, this.callback);
		}
		disconnect() {
			for (const [node, callback] of observed)
				if (callback === this.callback) observed.delete(node);
		}
	};
	const originals = new Map();
	const globals = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		ResizeObserver: window.ResizeObserver,
		requestAnimationFrame: raf,
		cancelAnimationFrame: caf,
		performance: { now: () => clock },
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
	for (const [name, value] of [
		["requestAnimationFrame", raf],
		["cancelAnimationFrame", caf],
	])
		Object.defineProperty(window, name, { configurable: true, value });

	const ref = { current: scroller };
	let handle = null;
	let contentKey = "conversation-a";
	let activity = { count, newestId: count ? "a" : null, newestExtent: 0 };
	function Harness() {
		handle = useScrollToBottom(ref, { contentKey, activity });
		return null;
	}
	const root = createRoot(window.document.querySelector("#root"));
	const render = () => act(() => root.render(React.createElement(Harness)));
	render();
	/** One animation frame for every queued callback, 16 ms later. */
	const step = () =>
		act(() => {
			clock += 16;
			const queued = [...frames.entries()];
			frames.clear();
			for (const [, cb] of queued) cb(clock);
		});
	return {
		scroller,
		writes,
		content,
		mountContent,
		observed: (node) => observed.has(node),
		resizeContent: (growth) => {
			Object.defineProperty(scroller, "scrollHeight", {
				configurable: true,
				value: scroller.scrollHeight + growth,
			});
			act(() => observed.get(content())?.());
		},
		get top() {
			return top;
		},
		get chip() {
			return handle.isFarFromBottom;
		},
		scrollToBottom: () => act(() => handle.scrollToBottom()),
		// The composer asks inside the same batch as the echo. jsdom has no
		// layout: supply the new range and any partial native anchor adjustment
		// before React runs the page's layout effects.
		append: ({ echo = false, growth = 400, resize = 0, anchored = 0 } = {}) => {
			act(() => {
				if (echo) handle.scrollToBottom("echo");
				if (!content()) mountContent();
				Object.defineProperties(scroller, {
					scrollHeight: {
						configurable: true,
						value: scroller.scrollHeight + growth,
					},
					clientHeight: {
						configurable: true,
						value: scroller.clientHeight + resize,
					},
				});
				top += anchored;
				activity = {
					count: activity.count + 1,
					newestId: `message-${activity.count}`,
					newestExtent: 0,
				};
				root.render(React.createElement(Harness));
			});
		},
		step,
		switchConversation: (key) => {
			contentKey = key;
			mountContent();
			render();
		},
		gesture: (type) =>
			act(() => scroller.dispatchEvent(new window.Event(type))),
		setTop: (value) => {
			top = value;
		},
		unmount: () => act(() => root.unmount()),
		close: () => {
			dom.window.close();
			for (const [name, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor);
				else Reflect.deleteProperty(globalThis, name);
			}
		},
	};
}

test("the chip tracks both disclosure edges without scroll or activity changes", async (t) => {
	const h = mount({ start: 5200, count: 0 });
	t.after(() => {
		h.unmount();
		h.close();
	});
	h.step();
	// The transcript supplies its wrapper without a parent rerender.
	await act(async () => h.mountContent());
	assert.equal(h.observed(h.content()), true);
	assert.equal(h.chip, false);
	h.resizeContent(318);
	h.step();
	assert.equal(h.chip, true, "the expanded gap is reachable");
	h.setTop(5191);
	h.gesture("scroll");
	h.step();
	assert.equal(h.chip, true);
	h.resizeContent(-318);
	h.step();
	assert.equal(h.chip, false, "9px off tail is inside the visibility band");
	assert.equal(h.top, 5191);
	assert.deepEqual(h.writes, [], "neither measurement moved the reader");
});

test("extent reads wait for the paging resize pass, respect a flight and retire on switch", (t) => {
	const h = mount({ start: 5200 });
	t.after(() => {
		h.unmount();
		h.close();
	});
	h.step();
	h.resizeContent(79);
	assert.equal(
		h.chip,
		false,
		"no transient chip before the pager's resize callback",
	);
	h.setTop(5279);
	h.step();
	assert.equal(h.chip, false);
	h.setTop(3000);
	h.gesture("scroll");
	h.step();
	assert.equal(h.chip, true);
	h.scrollToBottom();
	h.resizeContent(50);
	h.step();
	assert.equal(h.chip, false, "a passing offset is not a departure");
	const previous = h.content();
	h.switchConversation("conversation-b");
	assert.equal(h.observed(previous), false);
	assert.equal(h.observed(h.content()), true);
	h.setTop(5329);
	h.step();
	assert.equal(h.chip, false);
	h.resizeContent(318);
	h.step();
	assert.equal(h.chip, true, "the new conversation owns the observation");
});

test("a pinned send holds the previous view before paint, then eases into the reserved room", (t) => {
	const h = mount({ start: 5200 });
	t.after(() => {
		h.unmount();
		h.close();
	});
	h.append({ echo: true });
	assert.equal(
		h.top,
		5200,
		"the echo commit did not jump to the new tail (5600)",
	);
	assert.equal(h.chip, false);
	// A transient native shift before the first frame is overwritten by the echo origin.
	h.setTop(5244);
	h.step();
	assert.equal(h.top, 5200, "the first frame starts where the reader was");
	h.step();
	assert.ok(h.top > 5200 && h.top < 5600);
	const mid = h.top;
	h.append({ echo: true, growth: 120 });
	assert.equal(
		h.top,
		mid,
		"a second send departs from the current frame toward the grown tail (5720)",
	);
	for (let i = 0; i < 60 && h.top !== 5720; i++) {
		const previous = h.top;
		h.step();
		assert.ok(h.top >= previous, "one uninterrupted descent");
		assert.equal(h.chip, false);
	}
	assert.equal(h.top, 5720);
});

test("a scrolled-back send keeps its pre-send origin across anchoring and composer resize", (t) => {
	const h = mount({ start: 4680 });
	t.after(() => {
		h.unmount();
		h.close();
	});
	h.append({ echo: true, growth: 400, resize: 80, anchored: 175 });
	assert.equal(h.top, 4680);
	assert.equal(h.chip, false);
	// The textarea may finish shrinking in a nested commit before takeoff.
	Object.defineProperty(h.scroller, "clientHeight", {
		configurable: true,
		value: 900,
	});
	h.step();
	assert.equal(h.top, 4680);
	h.step();
	assert.ok(h.top > 4680 && h.top < 5500);
	h.gesture("wheel");
	h.setTop(4600);
	h.append();
	h.step();
	assert.equal(h.top, 4600, "a later arrival cannot restart a cancelled send");
	assert.equal(h.chip, true);
});

test("no animated send flight with reducedMotion (snaps directly to new tail)", (t) => {
	const h = mount({ start: 5200, reducedMotion: true });
	t.after(() => {
		h.unmount();
		h.close();
	});
	h.append({ echo: true });
	assert.equal(h.top, 5600);
	assert.deepEqual(h.writes, [5600]);
	h.append();
	h.step();
	h.step();
	assert.equal(h.top, 5600);
	assert.deepEqual(h.writes, [5600]);
});

test("no send flight when count === 0 (opening message)", (t) => {
	const h = mount({ start: 5200, count: 0 });
	t.after(() => {
		h.unmount();
		h.close();
	});
	h.append({ echo: true });
	h.append();
	h.step();
	h.step();
	assert.equal(h.top, 5200);
	assert.deepEqual(h.writes, []);
});

test("the chip retires at takeoff, stays down mid-flight, and the flight lands", () => {
	const h = mount();
	try {
		assert.equal(h.chip, true, "a scrolled-up reader sees the chip");
		h.scrollToBottom();
		assert.equal(h.chip, false, "retired in the same tick as the request");
		h.step();
		h.step();
		assert.ok(h.top > 2200 && h.top < 5200, "mid-flight");
		assert.equal(h.chip, false, "not re-read from a passing offset");
		for (let i = 0; i < 60 && h.top !== 5200; i++) h.step();
		assert.equal(h.top, 5200);
		assert.equal(h.chip, false);
	} finally {
		h.unmount();
		h.close();
	}
});

test("a gesture cancels the flight and the chip is re-read from the real offset", () => {
	const h = mount();
	try {
		h.scrollToBottom();
		h.step();
		h.step();
		h.gesture("wheel");
		h.setTop(2700); // where the reader's own wheel took them
		h.step();
		assert.equal(h.top, 2700, "the flight never writes again");
		assert.equal(h.chip, true, "the chip is back for a reader left away");
	} finally {
		h.unmount();
		h.close();
	}
});

test("a conversation switch cancels the flight", () => {
	const h = mount();
	try {
		h.scrollToBottom();
		h.step();
		h.step();
		h.switchConversation("conversation-b");
		const writes = h.writes.length;
		const at = h.top;
		for (let i = 0; i < 10; i++) h.step();
		assert.equal(h.writes.length, writes, "no frame writes after the switch");
		assert.equal(h.top, at);
	} finally {
		h.unmount();
		h.close();
	}
});

test("an unmount cancels the flight", () => {
	const h = mount();
	try {
		h.scrollToBottom();
		h.step();
		h.step();
		h.unmount();
		const writes = h.writes.length;
		for (let i = 0; i < 10; i++) h.step();
		assert.equal(
			h.writes.length,
			writes,
			"no frame writes a torn-down scroller",
		);
	} finally {
		h.close();
	}
});
