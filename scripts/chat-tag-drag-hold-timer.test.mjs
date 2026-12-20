import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * THE HOLD TIMER, ON A CLOCK THIS FILE OWNS.
 *
 * `setTimeout(fn, 180)` may run `fn` a fraction of a millisecond before the
 * `performance.now()` that stamped the gesture reaches 180 (Node: ~1 in 200 on
 * a quiet machine). The hook's phase check then reads "pending", and without a
 * retry the hold is lost until the next pointer event. A real timer cannot
 * prove that race, so both clocks are faked here and the timer is fired by hand.
 */
const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chats",
});
for (const key of [
	"Event",
	"MouseEvent",
	"HTMLElement",
	"Element",
	"Node",
	"getComputedStyle",
]) {
	globalThis[key] = DOM.window[key];
}
globalThis.window = DOM.window;
globalThis.document = DOM.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
document.elementFromPoint = () => null;

/*
 * React stays external and is imported natively, as the other jsdom suites do:
 * `act` finds node's own `setImmediate` through the CJS `module`, and inside an
 * ESM data: bundle it falls back to a MessageChannel per call, whose open ports
 * keep this process alive after the last test.
 */
const bundle = await build({
	stdin: {
		contents: `export { useChatTagDrag } from "./src/renderer/src/features/chat/use-chat-tag-drag";
export { TAG_DRAG_HOLD_MS, TAG_DRAG_SLOP_PX } from "./src/renderer/src/features/chat/chat-tag-drag";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	external: ["react", "react-dom"],
	packages: "external",
});
const bundlePath = new URL(
	"._chat-tag-drag-hold-timer.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));
const { useChatTagDrag, TAG_DRAG_HOLD_MS, TAG_DRAG_SLOP_PX } = await import(
	bundlePath.href
);
const { default: React, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realNow = performance.now;
const frames = [];
globalThis.requestAnimationFrame = (callback) => frames.push(callback);
globalThis.cancelAnimationFrame = () => {};

/** One gesture on a row, with a hand-driven clock and timer queue. */
async function rig(run) {
	let clock = 0;
	let next = 1;
	const timers = new Map();
	const armed = [];
	const settled = [];
	function Harness() {
		const drag = useChatTagDrag({
			enabled: true,
			arm: (id) => armed.push(id),
			move: () => undefined,
			settle: (id, target, commit) => settled.push({ id, target, commit }),
		});
		return React.createElement(
			"div",
			{ "data-tag-drag-list": "" },
			React.createElement(
				"section",
				{ "data-chat-section": "today" },
				React.createElement(
					"div",
					{ "data-chat-tag-group": "untagged" },
					React.createElement(
						"button",
						{
							"data-row": "",
							onPointerDown: (event) => drag.start("row-1", event),
						},
						"row",
					),
				),
			),
		);
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => root.render(React.createElement(Harness)));
	const button = container.querySelector("[data-row]");
	Object.assign(button, {
		setPointerCapture: () => undefined,
		releasePointerCapture: () => undefined,
		hasPointerCapture: () => false,
	});
	const pointer = (type, x = 40, y = 40) => {
		const event = new DOM.window.MouseEvent(type, {
			bubbles: true,
			cancelable: true,
			button: 0,
			clientX: x,
			clientY: y,
		});
		Object.defineProperties(event, {
			pointerId: { value: 7 },
			isPrimary: { value: true },
		});
		return event;
	};
	globalThis.setTimeout = (callback, delay) => {
		const id = next++;
		timers.set(id, { callback, delay });
		return id;
	};
	globalThis.clearTimeout = (id) => timers.delete(id);
	performance.now = () => clock;
	const api = {
		armed,
		settled,
		timers,
		at: (value) => {
			clock = value;
		},
		down: () => act(async () => button.dispatchEvent(pointer("pointerdown"))),
		move: (x, y) =>
			act(async () => window.dispatchEvent(pointer("pointermove", x, y))),
		up: () => act(async () => window.dispatchEvent(pointer("pointerup"))),
		/** Run the oldest pending timer, as the event loop would. */
		fire: async () => {
			const [id, timer] = [...timers][0];
			timers.delete(id);
			await act(async () => timer.callback());
			return timer.delay;
		},
	};
	try {
		await run(api);
	} finally {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
		performance.now = realNow;
		await act(async () => root.unmount());
		container.remove();
	}
}

test("a hold that reaches 180 ms arms the drag on the first timer", async () => {
	await rig(async (g) => {
		await g.down();
		assert.equal(g.timers.size, 1);
		assert.equal([...g.timers.values()][0].delay, TAG_DRAG_HOLD_MS);
		g.at(TAG_DRAG_HOLD_MS);
		await g.fire();
		assert.deepEqual(g.armed, ["row-1"]);
		assert.equal(g.timers.size, 0, "no second timer once armed");
	});
});

test("a timer that fires early retries for the remainder instead of losing the hold", async () => {
	await rig(async (g) => {
		await g.down();
		g.at(TAG_DRAG_HOLD_MS - 0.6);
		await g.fire();
		assert.deepEqual(g.armed, [], "not armed before the hold is complete");
		assert.equal(g.timers.size, 1, "the hold is still pending a timer");
		const retry = [...g.timers.values()][0].delay;
		assert.ok(
			retry >= 1 && retry <= 1.0001,
			`retry waits ~the remainder: ${retry}`,
		);
		g.at(TAG_DRAG_HOLD_MS + 0.4);
		await g.fire();
		assert.deepEqual(g.armed, ["row-1"], "arms with no pointer event at all");
	});
});

test("a long early fire waits out the whole remainder, not a fixed tick", async () => {
	await rig(async (g) => {
		await g.down();
		g.at(TAG_DRAG_HOLD_MS - 30);
		await g.fire();
		assert.equal([...g.timers.values()][0].delay, 30);
		g.at(TAG_DRAG_HOLD_MS);
		await g.fire();
		assert.deepEqual(g.armed, ["row-1"]);
	});
});

test("an early timer inside the slop still arms on the retry", async () => {
	await rig(async (g) => {
		await g.down();
		g.at(100);
		await g.move(40 + TAG_DRAG_SLOP_PX, 40);
		g.at(TAG_DRAG_HOLD_MS - 0.5);
		await g.fire();
		assert.deepEqual(g.armed, []);
		g.at(TAG_DRAG_HOLD_MS + 0.5);
		await g.fire();
		assert.deepEqual(g.armed, ["row-1"]);
	});
});

test("negative: past the slop the early timer does not retry and nothing arms", async () => {
	await rig(async (g) => {
		await g.down();
		g.at(100);
		await g.move(40 + TAG_DRAG_SLOP_PX + 1, 40);
		assert.equal(g.timers.size, 0, "cancelling the gesture clears its timer");
		g.at(TAG_DRAG_HOLD_MS + 5);
		await g.up();
		assert.deepEqual(g.armed, []);
		assert.deepEqual(g.settled, []);
	});
});

test("negative: releasing before the hold clears the retry and arms nothing", async () => {
	await rig(async (g) => {
		await g.down();
		g.at(TAG_DRAG_HOLD_MS - 0.6);
		await g.fire();
		assert.equal(g.timers.size, 1);
		g.at(TAG_DRAG_HOLD_MS - 0.3);
		await g.up();
		assert.equal(g.timers.size, 0, "the pending retry is cleared on release");
		assert.deepEqual(g.armed, []);
	});
});

test("negative: a retry that outlives its gesture does not arm a later one", async () => {
	await rig(async (g) => {
		await g.down();
		g.at(TAG_DRAG_HOLD_MS - 0.6);
		await g.fire();
		const [stale] = [...g.timers.values()];
		await g.up();
		g.at(TAG_DRAG_HOLD_MS + 1);
		// A timer the host already queued cannot be recalled by clearTimeout.
		await act(async () => stale.callback());
		assert.deepEqual(g.armed, []);
		assert.equal(g.timers.size, 0, "and it schedules nothing further");
	});
});
