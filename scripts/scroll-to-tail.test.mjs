import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The send's scroll-to-tail motion, in memory (operator report, 2026-11-23:
 * "if you're scrolled up somewhere and you send a message, it properly smoothly
 * scrolls the user down to the sent message (faster if farther up) and anchors
 * them to the live streaming").
 *
 * `scroll-to-tail.ts` is written against a minimal element shape and injected
 * clocks precisely so these claims are decidable without a DOM: the duration
 * model, the snap/none/animate decision, that every frame lands on the
 * column-reverse tail (0) even while content grows, that a reader's gesture
 * cancels the flight, and that mid-flight writes are claimed by the paging
 * hook's sink while the landing is left for it to observe. That the composer
 * ASKS for the tail on an echoed send is pinned in `echo-delivery.test.mjs`.
 *
 * The paging policy is bundled beside it because the snap threshold must BE
 * the follow epsilon, not a number that happens to match today.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/shared/hooks/scroll-to-tail";',
			'export { TAIL_EPS_PX } from "./src/renderer/src/features/chat/canonical/scroll-paging";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const m = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** A scroller on a normal top-down flex-col axis: offsets are in [0, range]. */
function fakeScroller(
	start,
	{ scrollHeight = 10800, clientHeight = 800 } = {},
) {
	const listeners = new Map();
	let height = scrollHeight;
	let viewport = clientHeight;
	let top = Math.max(0, Math.min(Math.max(0, height - viewport), start));
	const el = {
		writes: [],
		get scrollHeight() {
			return height;
		},
		set scrollHeight(value) {
			height = value;
		},
		get clientHeight() {
			return viewport;
		},
		set clientHeight(value) {
			viewport = value;
		},
		get scrollTop() {
			return top;
		},
		set scrollTop(value) {
			const maxTop = Math.max(0, height - viewport);
			top = Math.max(0, Math.min(maxTop, value));
			el.writes.push(top);
		},
		addEventListener(type, fn) {
			listeners.set(type, fn);
		},
		removeEventListener(type, fn) {
			if (listeners.get(type) === fn) listeners.delete(type);
		},
		fire(type) {
			listeners.get(type)?.();
		},
		listening: () => [...listeners.keys()].sort(),
	};
	return el;
}

/** Frames advance only when the test says so; `step` runs one frame at +ms. */
function fakeEnv({ reducedMotion = false } = {}) {
	let clock = 1000;
	let queued = null;
	let next = 1;
	return {
		raf: (cb) => {
			queued = cb;
			return next++;
		},
		caf: () => {
			queued = null;
		},
		now: () => clock,
		reducedMotion: () => reducedMotion,
		step(ms = 16) {
			clock += ms;
			const cb = queued;
			queued = null;
			cb?.(clock);
			return cb !== null;
		},
		pending: () => queued !== null,
	};
}

function run(el, env) {
	const outcomes = [];
	const cancel = m.scrollToTail(el, env, (o) => outcomes.push(o));
	return { outcomes, cancel };
}

/* ------------------------------------------------------------ the model */

test("duration grows sublinearly with distance and is clamped", () => {
	const d = m.tailScrollDurationMs;
	assert.equal(d(0), 0);
	assert.equal(d(100), 180, "120 + 6*10 = 180");
	assert.equal(d(400), 240, "120 + 6*20");
	assert.equal(d(2500), 420, "120 + 6*50");
	assert.equal(d(10000), 600, "720 clamps to MAX");
	assert.equal(
		d(30),
		m.TAIL_SCROLL_MIN_MS,
		"a short hop never drops below MIN",
	);
	// "Faster if farther up": effective speed rises with distance.
	const speed = (px) => px / d(px);
	assert.ok(speed(400) < speed(2500));
	assert.ok(speed(2500) < speed(10000));
});

test("ease-out cubic starts at 0, ends at 1, and front-loads the motion", () => {
	assert.equal(m.easeOutCubic(0), 0);
	assert.equal(m.easeOutCubic(1), 1);
	assert.equal(m.easeOutCubic(2), 1, "a late frame past the duration lands");
	assert.ok(m.easeOutCubic(0.5) > 0.5);
});

test("the snap threshold is the transcript's follow epsilon", () => {
	assert.equal(m.TAIL_SNAP_PX, m.TAIL_EPS_PX);
});

test("plan: at the tail nothing, near it or under reduced motion a snap, else animate", () => {
	assert.equal(m.planTailScroll(10000, 10800, 800, false), "none");
	assert.equal(m.planTailScroll(9999.8, 10800, 800, false), "none");
	assert.equal(m.planTailScroll(9990, 10800, 800, false), "snap");
	assert.equal(m.planTailScroll(5000, 10800, 800, true), "snap");
	assert.equal(m.planTailScroll(5000, 10800, 800, false), "animate");
});

/* ------------------------------------------------------------ the driver */

test("a scrolled-up reader is animated to the tail over the modelled duration", () => {
	const el = fakeScroller(7500);
	const env = fakeEnv();
	const { outcomes } = run(el, env);
	assert.equal(el.writes.length, 0, "nothing moves before the first frame");
	let frames = 0;
	while (env.pending() && frames < 200) {
		env.step(16);
		frames++;
	}
	assert.deepEqual(outcomes, ["landed"]);
	assert.equal(el.scrollTop, 10000);
	// 420 ms at 16 ms frames; the first frame starts the clock.
	assert.equal(frames, Math.ceil(420 / 16) + 1);
	for (let i = 1; i < el.writes.length; i++)
		assert.ok(el.writes[i] >= el.writes[i - 1], "monotonic toward the tail");
	assert.deepEqual(el.listening(), [], "cancel listeners are removed");
});

test("already at the tail: no write, no listeners, settles 'none' and re-pins", () => {
	const el = fakeScroller(10000);
	const env = fakeEnv();
	let pinned = 0;
	const unregister = m.registerScrollerWriteSink(el, {
		acknowledge() {},
		releaseHold() {},
		pinToTail: () => {
			pinned++;
		},
	});
	const { outcomes } = run(el, env);
	assert.deepEqual(outcomes, ["none"]);
	assert.deepEqual(el.writes, []);
	assert.equal(pinned, 1);
	assert.equal(env.pending(), false);
	unregister();
});

test("reduced motion snaps to the tail in one synchronous write and re-pins", () => {
	const el = fakeScroller(2000);
	const env = fakeEnv({ reducedMotion: true });
	let pinned = 0;
	const unregister = m.registerScrollerWriteSink(el, {
		acknowledge() {},
		releaseHold() {},
		pinToTail: () => {
			pinned++;
		},
	});
	const { outcomes } = run(el, env);
	assert.deepEqual(outcomes, ["snapped"]);
	assert.deepEqual(el.writes, [10000]);
	assert.equal(pinned, 1);
	assert.equal(env.pending(), false);
	unregister();
});

for (const gesture of ["wheel", "touchstart", "pointerdown", "keydown"]) {
	test(`a ${gesture} during the flight cancels it and leaves the reader in control`, () => {
		const el = fakeScroller(7000);
		const env = fakeEnv();
		let pinned = 0;
		const unregister = m.registerScrollerWriteSink(el, {
			acknowledge() {},
			releaseHold() {},
			pinToTail: () => {
				pinned++;
			},
		});
		const { outcomes } = run(el, env);
		env.step(16);
		env.step(16);
		const where = el.scrollTop;
		assert.ok(where > 7000 && where < 10000, "mid-flight");
		el.fire(gesture);
		assert.deepEqual(outcomes, ["cancelled"]);
		assert.equal(pinned, 0, "a cancelled flight never re-pins");
		assert.equal(env.pending(), false, "no further frame is queued");
		el.scrollTop = 7100; // the reader's own scroll
		env.step(16);
		assert.equal(el.scrollTop, 7100, "the flight never writes again");
		assert.deepEqual(el.listening(), []);
		unregister();
	});
}

test("content growing during the flight cannot strand it short of the live tail", () => {
	/*
	 * Streaming tokens grow `scrollHeight` on every frame during a scroll-to-tail
	 * flight. Re-reading live `tailTop(el)` on each frame means the flight tracks
	 * the moving target smoothly and lands at the FINAL `tailTop(el)`, not the
	 * stale takeoff height.
	 */
	const el = fakeScroller(8800, { scrollHeight: 10800, clientHeight: 800 });
	const env = fakeEnv();
	const { outcomes } = run(el, env);
	const duration = m.tailScrollDurationMs(1200);
	env.step(16); // the first frame reads start and starts the clock
	let elapsed = 0;
	let frames = 0;
	while (env.pending() && frames < 200) {
		el.scrollHeight += 40; // streaming token grows the tail every frame
		env.step(16);
		elapsed += 16;
		frames++;
		assert.equal(
			el.scrollTop,
			m.tailOffsetAt(8800, m.tailTop(el), elapsed, duration),
			`frame ${frames} interpolates toward live tailTop(el)`,
		);
	}
	assert.deepEqual(outcomes, ["landed"]);
	assert.equal(el.scrollTop, m.tailTop(el));
	assert.ok(
		el.scrollTop > 10000,
		"landed at the grown live tail, not the takeoff tail",
	);
	const writes = el.writes.length;
	env.step(16);
	assert.equal(
		el.scrollTop,
		m.tailTop(el),
		"the landing holds: no frame is left queued",
	);
	assert.equal(el.writes.length, writes, "and nothing writes after it");
});

test("the start is read on the first frame, so a shift before it is not a jump (Q-1)", () => {
	const el = fakeScroller(6980);
	const env = fakeEnv();
	run(el, env);
	el.scrollTop = 6870; // a layout shift after the call
	el.writes.length = 0;
	env.step(16);
	assert.deepEqual(
		el.writes,
		[6870],
		"the first frame writes where the reader is",
	);
	let frames = 1;
	while (env.pending() && frames < 200) {
		env.step(16);
		frames++;
	}
	assert.equal(el.scrollTop, 10000);
	assert.equal(
		frames,
		Math.ceil(m.tailScrollDurationMs(3130) / 16) + 1,
		"timed from the post-shift distance",
	);
});

test("mid-flight writes are claimed by the paging sink; the landing is observed and re-pins", () => {
	const el = fakeScroller(8000);
	const env = fakeEnv();
	const acks = [];
	let released = 0;
	let pinned = 0;
	const flight = [];
	const unregister = m.registerScrollerWriteSink(el, {
		acknowledge: (before, after) => acks.push([before, after]),
		releaseHold: () => {
			released++;
		},
		setFlight: (active) => flight.push(active),
		pinToTail: () => {
			pinned++;
		},
	});
	run(el, env);
	assert.equal(released, 1, "the reader-hold is dropped as the flight starts");
	assert.deepEqual(
		flight,
		[true],
		"the pager is told a flight owns the offset",
	);
	while (env.pending()) env.step(16);
	assert.equal(el.scrollTop, 10000);
	assert.equal(pinned, 1, "clean landing re-pins the pager");
	assert.deepEqual(flight, [true, false], "and told when it ends");
	assert.equal(
		acks.length,
		el.writes.length - 1,
		"every write but the landing is acknowledged",
	);
	for (const [i, [before, after]] of acks.entries()) {
		assert.equal(
			after,
			el.writes[i],
			"the acknowledged offset is the one written",
		);
		assert.ok(before <= after);
	}
	unregister();
});

test("unregister only removes its own sink, not a newer one on the same scroller", () => {
	const el = fakeScroller(8000);
	const older = [];
	const newer = [];
	const unregisterOlder = m.registerScrollerWriteSink(el, {
		acknowledge: (b, a) => older.push([b, a]),
		releaseHold() {},
	});
	const unregisterNewer = m.registerScrollerWriteSink(el, {
		acknowledge: (b, a) => newer.push([b, a]),
		releaseHold() {},
	});
	unregisterOlder();
	const env = fakeEnv();
	run(el, env);
	env.step(16);
	env.step(16);
	assert.ok(newer.length > 0, "the newer sink still receives acknowledgements");
	assert.equal(older.length, 0);
	unregisterNewer();
	const after = newer.length;
	env.step(16);
	assert.equal(newer.length, after, "its own unregister does remove it");
});

test("a cancelled flight also tells the pager it is over", () => {
	const el = fakeScroller(8000);
	const flight = [];
	const unregister = m.registerScrollerWriteSink(el, {
		acknowledge() {},
		releaseHold() {},
		setFlight: (active) => flight.push(active),
	});
	const env = fakeEnv();
	run(el, env);
	env.step(16);
	el.fire("wheel");
	assert.deepEqual(flight, [true, false]);
	unregister();
});

test("a scroller with no paging sink (another host) still animates", () => {
	const el = fakeScroller(9100);
	const env = fakeEnv();
	const { outcomes } = run(el, env);
	while (env.pending()) env.step(16);
	assert.deepEqual(outcomes, ["landed"]);
	assert.equal(el.scrollTop, 10000);
});

test("cancel() is idempotent and settles once", () => {
	const el = fakeScroller(9100);
	const env = fakeEnv();
	const { outcomes, cancel } = run(el, env);
	env.step(16);
	cancel();
	cancel();
	assert.deepEqual(outcomes, ["cancelled"]);
	assert.equal(env.pending(), false);
});
