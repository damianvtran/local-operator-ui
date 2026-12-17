import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * Drive the real hook and jump under React with a controlled frame clock.
 * jsdom has no layout: each case supplies the scroll box and record rects.
 * Read every frame, not just the settled result: a transient blank or rewind
 * between two correct endpoints is precisely the regression.
 */

const bundle = await build({
	stdin: {
		contents: `
			import { createElement, useRef } from "react";
			import { useActiveCheckpoint } from "./src/renderer/src/features/chat/canonical/use-active-checkpoint";
			export { jumpToEntry } from "./src/renderer/src/features/chat/canonical/reveal-record";
			export { ACTIVE_CUE_SETTLE_MS } from "./src/renderer/src/features/chat/canonical/use-active-checkpoint";
			/*
			 * The probe: the region div carries the row elements the hook
			 * queries, and every render hands its answer to the tracker so a
			 * test reads the LAST one after any sequence of events.
			 */
			export function Harness({ rows, checkpoints, track, virtualModel }) {
				const ref = useRef(null);
				const cue = useActiveCheckpoint(ref, rows, checkpoints, virtualModel);
				track(cue);
				return createElement(
					"div",
					{ ref, "data-region": "" },
					rows.map((row) =>
						createElement("div", {
							key: row.record.id,
							"data-record-id": row.record.id,
						}),
					),
				);
			}
		`,
		resolveDir: process.cwd(),
	},
	plugins:
		process.env.LO_ACTIVE_CUE_BASELINE === "1"
			? [
					{
						name: "pinned-negative-control",
						setup(builder) {
							builder.onLoad({ filter: /use-active-checkpoint\.ts$/ }, () => ({
								loader: "ts",
								contents: execFileSync(
									"git",
									[
										"show",
										"5a8f8f4528b9:src/renderer/src/features/chat/canonical/use-active-checkpoint.ts",
									],
									{ encoding: "utf8" },
								),
							}));
						},
					},
				]
			: [],
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	mainFields: ["module", "main"],
	conditions: ["import"],
	external: ["react", "react-dom", "react/jsx-runtime"],
	write: false,
});
// Written beside this file rather than imported as a data: URL, for the reason
// `warm-session.test.mjs` gives: react stays external, and a data: URL has no
// base path from which to resolve it.
const bundlePath = new URL(
	"./_use-active-checkpoint.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const { Harness, ACTIVE_CUE_SETTLE_MS, jumpToEntry } = await import(
	bundlePath.href
);
await unlink(bundlePath);
const { createRoot } = await import("react-dom/client");

/** The one field the cue reads off a row. */
const row = (id) => ({ record: { id } });

/** A checkpoint for the manifest filter (only `id` is read by the cue). */
const user = (id) => ({
	id,
	kind: "user",
	turn: 1,
	ts: 1780000000,
	seq: 1,
	text: "a message",
});

/** A zero rect with a chosen top, so `getBoundingClientRect` has a shape. */
const rect = (top) => ({
	top,
	left: 0,
	right: 0,
	bottom: top,
	width: 0,
	height: 0,
	x: 0,
	y: top,
	toJSON: () => ({}),
});

/**
 * A DOM and a root for one case. The scroll stream is the subject, so the
 * region's and the rows' rects are set per case and the scroll events are
 * dispatched by hand; `window`'s two schedulers resolve against `globalThis`
 * so `t.mock.timers` drives both.
 */
async function mountCue({ rows, checkpoints, virtualModel = null }) {
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		url: "http://localhost/",
	});
	const { window } = dom;
	window.requestAnimationFrame = (callback) =>
		globalThis.setTimeout(() => callback(Date.now()), 16);
	window.cancelAnimationFrame = (id) => globalThis.clearTimeout(id);
	window.setTimeout = (...args) => globalThis.setTimeout(...args);
	window.clearTimeout = (...args) => globalThis.clearTimeout(...args);
	const originals = new Map();
	let resize;
	const shims = {
		ResizeObserver: class {
			constructor(callback) {
				this.callback = callback;
			}
			observe(element) {
				if (element.hasAttribute("data-region")) resize = this.callback;
			}
			disconnect() {
				resize = undefined;
			}
		},
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const [name, value] of Object.entries(shims)) {
		originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			writable: true,
			value,
		});
	}
	if (typeof globalThis.CSS?.escape !== "function") {
		/*
		 * Not every jsdom this repo runs ships `CSS.escape`; the ids these
		 * cases use are attribute-safe, so an identity escape is enough.
		 */
		originals.set("CSS", Object.getOwnPropertyDescriptor(globalThis, "CSS"));
		globalThis.CSS = { escape: (value) => String(value) };
	}
	const root = createRoot(window.document.getElementById("root"));
	let latest = null;
	const track = (result) => {
		latest = result;
	};
	const render = async (nextRows, nextCheckpoints = checkpoints) => {
		await act(async () => {
			root.render(
				React.createElement(Harness, {
					rows: nextRows,
					checkpoints: nextCheckpoints,
					virtualModel,
					track,
				}),
			);
		});
	};
	await render(rows);
	const region = window.document.querySelector("[data-region]");
	region.getBoundingClientRect = () => rect(0);
	/**
	 * The region's own scroll numbers, which jsdom zeroes. A case that
	 * exercises an END sets its own; the harness's default is a MID-scroll
	 * state so the line-rule cases are not resolved through the ends arms.
	 */
	const setScroll = ({
		scrollTop = 0,
		scrollHeight = 0,
		clientHeight = 0,
	} = {}) => {
		Object.defineProperty(region, "scrollTop", {
			configurable: true,
			writable: true,
			value: scrollTop,
		});
		Object.defineProperty(region, "scrollHeight", {
			configurable: true,
			value: scrollHeight,
		});
		Object.defineProperty(region, "clientHeight", {
			configurable: true,
			value: clientHeight,
		});
	};
	setScroll({ scrollTop: 300, scrollHeight: 1000, clientHeight: 300 });
	return {
		latest: () => latest,
		resize: () =>
			act(async () => {
				resize();
			}),
		region,
		setScroll,
		/** Stub every named row's top (the region's own top is 0). */
		setTops: (tops) => {
			for (const [id, top] of Object.entries(tops)) {
				const element = window.document.querySelector(
					`[data-record-id="${id}"]`,
				);
				element.getBoundingClientRect = () => rect(top);
			}
		},
		frame: (t) =>
			act(async () => {
				region.dispatchEvent(new window.Event("scroll"));
				t.mock.timers.tick(16);
			}),
		layout: () =>
			act(async () => {
				region.dispatchEvent(new window.Event("lo:transcript-layout"));
			}),
		reRender: async (nextRows, nextCheckpoints) => {
			await render(nextRows, nextCheckpoints);
		},
		flush: async () => {
			await act(async () => {});
		},
		close: async () => {
			await act(async () => {
				root.unmount();
			});
			for (const [name, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor);
				else Reflect.deleteProperty(globalThis, name);
			}
			dom.window.close();
		},
	};
}

test("offscreen checkpoint predecessor remains active in an answer-only virtual viewport", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	// Descriptors include the whole presented window, not just mounted slots.
	const virtualModel = {
		current: {
			enabled: false,
			entryIds: new Map(["u1", "a1", "u2", "a2"].map((id) => [id, [id]])),
		},
	};
	const cue = await mountCue({
		rows: [row("u1"), row("a1"), row("u2"), row("a2")],
		checkpoints: [user("u1"), user("u2")],
		virtualModel,
	});
	try {
		cue.setTops({ u1: 0, a1: 60, u2: 200, a2: 300 });
		await cue.frame(t);
		assert.equal(
			cue.latest().activeId,
			"u1",
			"negative control must start on a different checkpoint",
		);
		virtualModel.current.enabled = true;
		const region = document.querySelector("[data-region]");
		for (const id of ["u1", "a1", "u2"])
			region.querySelector(`[data-record-id=${id}]`).remove();
		const answer = region.querySelector("[data-record-id=a2]");
		answer.dataset.loEntryKey = "a2";
		answer.getBoundingClientRect = () => ({
			...rect(-30),
			bottom: 300,
			height: 330,
		});
		await act(async () =>
			region.dispatchEvent(new window.Event("lo:transcript-layout")),
		);
		assert.equal(cue.latest().activeId, "u2");
		assert.deepEqual([...cue.latest().loadedIds], ["u1", "a1", "u2", "a2"]);
		// A fast scroll can outrun the mounted window for a frame. Neither
		// an empty window nor a lone distant pin is the new reading position.
		delete answer.dataset.loEntryKey;
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u2");
		const pin = document.createElement("div");
		pin.dataset.loEntryKey = "a1";
		region.append(pin);
		pin.getBoundingClientRect = () => ({ ...rect(1200), bottom: 1400 });
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u2");
		// The pin can even be visible without representing the spacer at the line.
		const spacer = document.createElement("div");
		spacer.dataset.loTranscriptSpacer = "";
		pin.before(spacer);
		pin.getBoundingClientRect = () => ({ ...rect(260), bottom: 300 });
		await cue.layout();
		assert.equal(cue.latest().activeId, "u2");
		spacer.remove();
		pin.getBoundingClientRect = () => ({ ...rect(0), bottom: 300 });
		await cue.layout();
		assert.equal(
			cue.latest().activeId,
			"u1",
			"a real layout immediately takes over",
		);
	} finally {
		await cue.close();
	}
});

for (const enabled of [false, true]) {
	test(`Load earlier header belongs to the presented turn (virtual: ${enabled})`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const ids = ["u1", "a1", "u2", "a2", "u3", "a3", "u4"];
		const rows = ids.map(row);
		const model = {
			enabled,
			entryIds: new Map(ids.slice(4).map((id) => [id, [id]])),
			order: new Map(ids.map((id, i) => [id, i])),
		};
		const cue = await mountCue({
			rows,
			checkpoints: [user("u1"), user("u2"), user("u3"), user("u4")],
			virtualModel: { current: model },
		});
		try {
			const { region } = cue;
			for (const id of ids.slice(0, 4))
				region.querySelector(`[data-record-id=${id}]`).remove();
			const prompt = region.querySelector("[data-record-id=u3]");
			const slot = document.createElement("div");
			slot.dataset.loEntryKey = "u3";
			prompt.before(slot);
			slot.append(prompt);
			slot.getBoundingClientRect = () => ({
				...rect(45 - region.scrollTop),
				bottom: 160 - region.scrollTop,
			});
			const marks = [];
			for (const y of [0, 1, 2, 3, 4, 3, 2, 1, 0]) {
				region.scrollTop = y;
				cue.setTops({ u3: 80 - y, u4: 700 - y });
				await cue.frame(t);
				marks.push(cue.latest().activeId);
			}
			assert.deepEqual(marks, Array(9).fill("u3"));
			assert.deepEqual([...cue.latest().loadedIds], ids);
			// Widen to an answer without a page load, scroll or new manifest.
			// Its owning prompt is still outside the presented suffix.
			model.entryIds = new Map(ids.slice(3).map((id) => [id, [id]]));
			const answer = document.createElement("div");
			answer.dataset.loEntryKey = "a2";
			answer.getBoundingClientRect = () => ({ ...rect(45), bottom: 400 });
			slot.before(answer);
			slot.getBoundingClientRect = () => ({ ...rect(400), bottom: 560 });
			cue.setTops({ u3: 435 });
			await cue.reRender(rows);
			assert.equal(cue.latest().activeId, "u2");
			region.scrollTop = 4;
			await cue.frame(t);
			assert.equal(cue.latest().activeId, "u2");
		} finally {
			await cue.close();
		}
	});
}

test("a pull that ends on a transient re-reads once the scroll goes idle (N1)", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2"), row("u3")],
		checkpoints: [user("u1"), user("u2"), user("u3")],
	});
	try {
		/*
		 * The pull's own transient: nothing loaded has crossed the reading line
		 * (top + the fade depth, design round 1's D1 moved it there) at the
		 * moment the leading read runs - the live repro's null at +103 ms.
		 */
		cue.setTops({ u1: 26, u2: 240, u3: 300 });
		await cue.frame(t);
		assert.equal(
			cue.latest().activeId,
			"u1",
			"the leading read keeps the visible prompt lit",
		);
		/*
		 * The walk's page lands and the reader-position compensation settles
		 * the DOM - with NO further scroll event. The trailing read is the
		 * only one left, and it is what the pre-N1 wiring lacked.
		 */
		cue.setTops({ u1: -240, u2: -25, u3: 300 });
		await act(async () => {
			t.mock.timers.tick(ACTIVE_CUE_SETTLE_MS);
		});
		await cue.flush();
		assert.equal(
			cue.latest().activeId,
			"u2",
			"the settle re-read lands on the settled state",
		);
	} finally {
		await cue.close();
	}
});

test("padding and fractional movement around a jump inset never blank or rewind the cue", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2")],
		checkpoints: [user("u1"), user("u2")],
	});
	try {
		for (const scrollTop of [0, 2, 3, 12, 24, 35]) {
			cue.setScroll({ scrollTop, scrollHeight: 900, clientHeight: 300 });
			cue.setTops({ u1: 59 - scrollTop, u2: 600 - scrollTop });
			await cue.frame(t);
			assert.equal(cue.latest().activeId, "u1", `padding at ${scrollTop}`);
		}
		cue.region.scrollTop = 300;
		for (const top of [24, 25.25, 24.5, 26, 24]) {
			cue.setTops({ u1: -300, u2: top });
			await cue.frame(t);
			assert.equal(cue.latest().activeId, "u2", `prompt at ${top}`);
		}
	} finally {
		await cue.close();
	}
});

test("both renderers hand off at the prompt, not its slot padding, with stable fractional ties", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const ids = ["u1", "a1", "u2", "a2", "u3"];
	const model = {
		enabled: true,
		entryIds: new Map(ids.map((id) => [id, [id]])),
		order: new Map(ids.map((id, index) => [id, index])),
	};
	const cue = await mountCue({
		rows: ids.map(row),
		checkpoints: [user("u1"), user("u2"), user("u3")],
		virtualModel: { current: model },
	});
	try {
		const prompt = cue.region.querySelector("[data-record-id=u2]");
		const slot = document.createElement("div");
		slot.dataset.loEntryKey = "u2";
		prompt.before(slot);
		slot.append(prompt);
		// The 300px scrollport reads at 150. A turn slot starts 32px
		// before its user message, and can straddle that line by itself.
		for (const [top, expected] of [
			[170, "u1"],
			[151, "u1"],
			[149.75, "u1"],
			[147, "u2"],
			[150.25, "u2"],
			[149.75, "u2"],
			[153, "u1"],
		]) {
			slot.getBoundingClientRect = () => ({
				...rect(top - 32),
				bottom: top + 60,
			});
			cue.setTops({ u1: -300, u2: top, u3: 400 });
			for (const enabled of [true, false, true]) {
				model.enabled = enabled;
				await cue.layout();
				assert.equal(
					cue.latest().activeId,
					expected,
					`top ${top}, window ${enabled}`,
				);
			}
		}
	} finally {
		await cue.close();
	}
});

test("an unmeasured scrollport knows a sole turn but holds a valid choice among several", async () => {
	const cue = await mountCue({ rows: [], checkpoints: [] });
	try {
		cue.setScroll();
		await cue.reRender([row("u1")], [user("u1")]);
		assert.equal(cue.latest().activeId, "u1", "first send before layout");
		await cue.reRender([row("u1"), row("u2")], [user("u1"), user("u2")]);
		assert.equal(cue.latest().activeId, "u1", "do not assume the tail");
		cue.setScroll({ scrollTop: 300, scrollHeight: 900, clientHeight: 300 });
		cue.setTops({ u1: -200, u2: 100 });
		await cue.resize();
		assert.equal(cue.latest().activeId, "u2");
		cue.setScroll();
		await cue.resize();
		assert.equal(cue.latest().activeId, "u2", "do not assume the head");
		await cue.reRender([row("u3"), row("u4")], [user("u3"), user("u4")]);
		assert.equal(cue.latest().activeId, null, "do not carry a removed turn");
	} finally {
		await cue.close();
	}
});

test("resizing the scrollport changes the reading point without a scroll or a new page", async () => {
	const cue = await mountCue({
		rows: [row("u1"), row("u2")],
		checkpoints: [user("u1"), user("u2")],
	});
	try {
		cue.setTops({ u1: -100, u2: 200 });
		await cue.layout();
		assert.equal(cue.latest().activeId, "u1");
		cue.setScroll({ scrollTop: 300, scrollHeight: 1400, clientHeight: 500 });
		await cue.resize();
		assert.equal(cue.latest().activeId, "u2");
		await cue.reRender([], []);
		assert.equal(cue.latest().activeId, null, "no stale mark after a clear");
	} finally {
		await cue.close();
	}
});

test("short turns advance in order through the last screen, not all at the bottom pin", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const ids = ["u1", "u2", "u3", "u4", "u5"];
	const cue = await mountCue({
		rows: ids.map(row),
		checkpoints: ids.map(user),
	});
	try {
		const frames = [];
		for (const gap of [350, 220, 100, 4, 3, 2, 0, 3, 100, 220, 350]) {
			cue.setScroll({
				scrollTop: 900 - gap,
				scrollHeight: 1600,
				clientHeight: 700,
			});
			cue.setTops({
				u1: -900 + gap,
				u2: -100 + gap,
				u3: 120 + gap,
				u4: 350 + gap,
				u5: 580 + gap,
			});
			await cue.frame(t);
			frames.push(cue.latest().activeId);
		}
		assert.deepEqual(frames, [
			"u2",
			"u3",
			"u4",
			"u5",
			"u5",
			"u5",
			"u5",
			"u5",
			"u4",
			"u3",
			"u2",
		]);
	} finally {
		await cue.close();
	}
});

test("a real jump wins over the midpoint; scrolling up from it cannot skip forward", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const ids = ["u1", "u2", "u3", "u4", "u5"];
	const cue = await mountCue({
		rows: ids.map(row),
		checkpoints: ids.map(user),
	});
	try {
		const { region } = cue;
		cue.setScroll({ scrollTop: 100, scrollHeight: 2400, clientHeight: 700 });
		for (const [index, y] of [24, 824, 950, 1100, 1400].entries()) {
			const el = region.querySelector(`[data-record-id=${ids[index]}]`);
			el.getBoundingClientRect = () => ({
				...rect(y - region.scrollTop),
				height: 40,
				bottom: y + 40 - region.scrollTop,
			});
		}
		await act(async () => {
			const pending = jumpToEntry(region, region, "u2");
			// Two stable frames land the jump. Yield the landing guard to the reader.
			t.mock.timers.tick(16);
			await Promise.resolve();
			t.mock.timers.tick(16);
			assert.equal(await pending, "landed");
			region.dispatchEvent(new window.Event("wheel"));
			t.mock.timers.tick(ACTIVE_CUE_SETTLE_MS);
		});
		assert.equal(region.scrollTop, 800);
		assert.equal(cue.latest().activeId, "u2");
		const marks = [];
		for (const delta of [-3, -70, 0, 3, 70, 150, 250, 350, -480]) {
			region.scrollTop = 800 + delta;
			await cue.frame(t);
			marks.push(cue.latest().activeId);
		}
		assert.deepEqual(marks, [
			"u2",
			"u2",
			"u2",
			"u2",
			"u2",
			"u3",
			"u4",
			"u5",
			"u1",
		]);
	} finally {
		await cue.close();
	}
});

test("a clamped jump in a non-scrolling conversation yields to a new user at the tail", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2")],
		checkpoints: [user("u1"), user("u2")],
	});
	try {
		cue.setScroll({ scrollHeight: 700, clientHeight: 700 });
		cue.setTops({ u1: 50, u2: 300 });
		// jsdom does not clamp writes to the scroll range like a browser.
		Object.defineProperty(cue.region, "scrollTop", {
			configurable: true,
			get: () => 0,
			set: () => {},
		});
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u2");
		await act(async () => {
			const pending = jumpToEntry(cue.region, cue.region, "u1");
			cue.region.dispatchEvent(new window.Event("wheel"));
			t.mock.timers.tick(16);
			assert.equal(await pending, "landed");
		});
		await cue.layout();
		assert.equal(cue.latest().activeId, "u1");
		await cue.reRender(
			[row("u1"), row("u2"), row("u3")],
			[user("u1"), user("u2"), user("u3")],
		);
		assert.equal(cue.latest().activeId, "u3");
	} finally {
		await cue.close();
	}
});

test("during a gesture the leading read still tracks every frame", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2")],
		checkpoints: [user("u1"), user("u2")],
	});
	try {
		cue.setTops({ u1: -10, u2: 200 });
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u1", "one frame behind the event");
		/* A second event mid-stream re-reads again, not only at the settle. */
		cue.setTops({ u1: -210, u2: -5 });
		await cue.frame(t);
		assert.equal(
			cue.latest().activeId,
			"u2",
			"the next frame follows the moved edge",
		);
	} finally {
		await cue.close();
	}
});

test("a page that lands without a scroll re-reads through the effect", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2")],
		checkpoints: [user("u1"), user("u2"), user("u3")],
	});
	try {
		cue.setTops({ u1: -50, u2: 200 });
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u1");
		/*
		 * A page arrives: the store grows, the loaded set is the effect's
		 * dependency, and the fresh row reads at the top of the DOM (jsdom's
		 * zero rect), so the cue moves with it and no event was sent.
		 */
		await cue.reRender([row("u1"), row("u2"), row("u3")]);
		await cue.flush();
		assert.equal(
			cue.latest().activeId,
			"u3",
			"the load alone re-read (the effect depends on the loaded set)",
		);
		assert.equal(cue.latest().loadedIds.has("u3"), true, "and the store grew");
	} finally {
		await cue.close();
	}
});

test("at the scroller's bottom the last loaded checkpoint is active (the operator's report)", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2"), row("u3")],
		checkpoints: [user("u1"), user("u2"), user("u3")],
	});
	try {
		/*
		 * The live repro's shape, from `rail-cue-probe` on the short-tail
		 * fixture: the scroller rests at its bottom (scrollTop equals the span),
		 * and the last checkpoint's row sits INSIDE the final viewport - the
		 * read's `qn0002` at -32px while `qn0006` waited at +656 - so the line
		 * rule alone resolves to the SECOND mark and the last four ticks are
		 * unreachable for the cue. The bottom arm is what lights them.
		 */
		cue.setScroll({ scrollTop: 600, scrollHeight: 900, clientHeight: 300 });
		cue.setTops({ u1: -580, u2: -32, u3: 656 });
		await cue.frame(t);
		assert.equal(
			cue.latest().activeId,
			"u3",
			"the bottom-most tick wins at the bottom",
		);
	} finally {
		await cue.close();
	}
});

test("at the top the first loaded checkpoint is active", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2"), row("u3")],
		checkpoints: [user("u1"), user("u2"), user("u3")],
	});
	try {
		/*
		 * The live repro at the top: nothing has crossed the line yet (the
		 * first row sat 59px BELOW it), so the old wiring read null - no mark
		 * at all - while the reader was looking at the conversation's start.
		 */
		cue.setScroll({ scrollTop: 0, scrollHeight: 900, clientHeight: 300 });
		cue.setTops({ u1: 59, u2: 300, u3: 900 });
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u1", "the first tick wins at the top");
	} finally {
		await cue.close();
	}
});

test("mid-scroll the line rule holds, and a fraction short of an end still counts as at it", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2"), row("u3")],
		checkpoints: [user("u1"), user("u2"), user("u3")],
	});
	try {
		cue.setScroll({ scrollTop: 300, scrollHeight: 900, clientHeight: 300 });
		cue.setTops({ u1: -350, u2: -171, u3: 600 });
		await cue.frame(t);
		assert.equal(
			cue.latest().activeId,
			"u2",
			"between the ends the last row above the line wins, unchanged",
		);
		/* One pixel short of the bottom is the bottom (the epsilon's job). */
		cue.setScroll({ scrollTop: 599, scrollHeight: 900, clientHeight: 300 });
		cue.setTops({ u1: -580, u2: -32, u3: 656 });
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u3", "1px short of max is at bottom");
		/* And one pixel short of the top is the top. */
		cue.setScroll({ scrollTop: 1, scrollHeight: 900, clientHeight: 300 });
		cue.setTops({ u1: 59, u2: 300, u3: 900 });
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u1", "1px short of 0 is at top");
	} finally {
		await cue.close();
	}
});

test("a view pinned at the bottom keeps the arm across an append", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const cue = await mountCue({
		rows: [row("u1"), row("u2"), row("u3")],
		checkpoints: [user("u1"), user("u2"), user("u3")],
	});
	try {
		cue.setScroll({ scrollTop: 600, scrollHeight: 900, clientHeight: 300 });
		cue.setTops({ u1: -580, u2: -32, u3: 656 });
		await cue.frame(t);
		assert.equal(cue.latest().activeId, "u3");
		/*
		 * A live turn lands below while the view is pinned at the bottom: the
		 * content grows, the scroller follows to the new bottom, and the arm
		 * re-picks on the read - the new last checkpoint is the active one, not
		 * a stale earlier id and not a crash. The manifest carries material
		 * checkpoints only, so a live PARTIAL turn contributes none.
		 */
		cue.setScroll({ scrollTop: 900, scrollHeight: 1200, clientHeight: 300 });
		await cue.reRender(
			[row("u1"), row("u2"), row("u3"), row("u4")],
			[user("u1"), user("u2"), user("u3"), user("u4")],
		);
		await cue.flush();
		assert.equal(
			cue.latest().activeId,
			"u4",
			"the appended turn's checkpoint takes the arm",
		);
	} finally {
		await cue.close();
	}
});
