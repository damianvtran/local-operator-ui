/**
 * The paced reveal (`canonical/paced-text.ts`), pinned by behaviour.
 *
 *     node --test scripts/streaming-paced-reveal.test.mjs
 *
 * Time and animation frames are driven by hand (a fake `performance.now` and a
 * manual rAF queue), so every assertion is deterministic: nothing here waits on
 * a real clock. What the real browser does with the result - frame cadence,
 * layout cost, the fade ramp - is the replay bench's job
 * (`streaming-replay-bench.stories.tsx`); this file pins the CONTRACT the bench
 * cannot: the text is never rewritten, the first words are never held, motion
 * off means no pacing, and nothing outlives the component.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const ROOT = resolve(import.meta.dirname, "..");
const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
const { createRoot } = await import("react-dom/client");

const CACHE = resolve(ROOT, "node_modules", ".cache", "streaming-paced-reveal");
mkdirSync(CACHE, { recursive: true });
const bundle = await build({
	entryPoints: [
		resolve(ROOT, "src/renderer/src/features/chat/canonical/paced-text.ts"),
	],
	bundle: true,
	format: "esm",
	platform: "node",
	plugins: [
		{
			name: "react-stays-out",
			setup(builder) {
				builder.onResolve({ filter: /^react(-dom)?$/ }, (args) => ({
					path: args.path,
					external: true,
				}));
			},
		},
	],
	write: false,
});
const bundlePath = resolve(CACHE, "paced-text.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const paced = await import(pathToFileURL(bundlePath).href);
const {
	usePacedText,
	nextReveal,
	admit,
	snapToWord,
	LEAD_CHARS,
	WORD_LOOKAHEAD,
} = paced;

const WORDS = "alpha beta gamma delta epsilon zeta eta theta iota kappa".split(
	" ",
);
const prose = (n) =>
	Array.from({ length: n }, (_, i) => WORDS[i % WORDS.length]).join(" ");

test("snapToWord ends on a word boundary, bounded, never inside a surrogate pair", () => {
	const text = "hello wonderful world";
	assert.equal(snapToWord(text, 8), 15, "mid-word cut moves to the word's end");
	assert.equal(snapToWord(text, 6), 6, "a cut after a space is already clean");
	assert.equal(snapToWord(text, 999), text.length);
	const long = "x".repeat(200);
	assert.equal(
		snapToWord(long, 10),
		10,
		"an unbroken token is never searched past the lookahead",
	);
	assert.ok(snapToWord(`${"x".repeat(5)}${" ".repeat(0)}y`, 3) >= 3);
	const emoji = "ab😀cd ef";
	// index 3 is between the two UTF-16 units of the emoji
	assert.equal(
		emoji.charCodeAt(3) >= 0xdc00 && emoji.charCodeAt(3) <= 0xdfff,
		true,
	);
	const cut = snapToWord(emoji, 3);
	assert.ok(
		!(
			emoji.charCodeAt(cut - 1) >= 0xd800 && emoji.charCodeAt(cut - 1) <= 0xdbff
		),
	);
});

test("admit: a small delta is shown whole, a burst only its word-aligned head, a backlog is left alone", () => {
	const small = prose(6);
	assert.equal(admit(small, 0, true), small.length);
	const burst = prose(80);
	const head = admit(burst, 0, true);
	assert.ok(head >= LEAD_CHARS && head < burst.length);
	assert.ok(head <= LEAD_CHARS + WORD_LOOKAHEAD);
	assert.equal(burst[head], " ", "the head ends on a word boundary");
	assert.equal(admit(burst, 10, false), 10, "a pending backlog owns the pace");
});

test("nextReveal drains a burst to exactly the whole text, monotonically, in bounded ticks", () => {
	const text = prose(400);
	let shown = admit(text, 0, true);
	let ticks = 0;
	while (shown < text.length) {
		const next = nextReveal(text, shown, 33);
		assert.ok(next > shown, "every tick makes progress");
		assert.ok(next <= text.length);
		shown = next;
		ticks += 1;
		assert.ok(
			ticks < 60,
			"a ~2.7 KB burst drains in well under 2 s of 33 ms ticks",
		);
	}
	assert.equal(text.slice(0, shown), text);
});

/* ---- the hook, driven by hand ------------------------------------------- */

function harness({ reduced = false, hidden = false } = {}) {
	let clock = 1000;
	const frames = new Map();
	let nextId = 1;
	let requested = 0;
	const win = bootstrap.window;
	const set = (key, value) =>
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	set("performance", { now: () => clock });
	set("requestAnimationFrame", (cb) => {
		requested += 1;
		frames.set(nextId, cb);
		return nextId++;
	});
	set("cancelAnimationFrame", (id) => frames.delete(id));
	win.matchMedia = () => ({ matches: reduced });
	Object.defineProperty(win.document, "hidden", {
		configurable: true,
		value: hidden,
	});
	return {
		win,
		get pendingFrames() {
			return frames.size;
		},
		get requested() {
			return requested;
		},
		setHidden: (value) =>
			Object.defineProperty(win.document, "hidden", {
				configurable: true,
				value,
			}),
		/** Advance `ms` of fake time, running the queued frames at 8 ms cadence. */
		async advance(ms) {
			for (let spent = 0; spent < ms; spent += 8) {
				clock += 8;
				const due = [...frames.entries()];
				frames.clear();
				await act(async () => {
					for (const [, cb] of due) cb(clock);
				});
			}
		},
	};
}

async function mount(target, active) {
	const seen = [];
	function Probe({ target, active }) {
		const visible = usePacedText(target, active);
		seen.push(visible);
		return React.createElement("p", null, visible);
	}
	const el = document.createElement("div");
	const root = createRoot(el);
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
	const render = (t, a = active) =>
		act(async () =>
			root.render(React.createElement(Probe, { target: t, active: a })),
		);
	await render(target);
	return {
		el,
		seen,
		render,
		unmount: () => act(async () => root.unmount()),
		text: () => el.textContent,
	};
}

test("first text is shown at once, a burst is paced through prefixes, the end is byte-identical", async () => {
	const h = harness();
	const first = "Hello";
	const m = await mount(first, true);
	assert.equal(m.text(), first, "the first words are never held");
	const burst = `${first} ${prose(90)}`;
	await m.render(burst);
	assert.ok(
		m.text().length < burst.length,
		"a burst is not painted in one frame",
	);
	assert.ok(burst.startsWith(m.text()));
	const lengths = [];
	for (let i = 0; i < 60 && m.text() !== burst; i++) {
		await h.advance(8);
		lengths.push(m.text().length);
		assert.ok(
			burst.startsWith(m.text()),
			"every frame is a prefix of the received text",
		);
	}
	assert.equal(m.text(), burst, "final text is byte-identical");
	assert.ok(
		new Set(lengths).size >= 4,
		"the burst arrived in several steps, not one",
	);
	assert.deepEqual(
		lengths,
		[...lengths].sort((a, b) => a - b),
		"never goes backwards",
	);
	await h.advance(64);
	assert.equal(h.pendingFrames, 0, "no frame loop once caught up");
	await m.unmount();
});

test("a small delta while caught up is shown in the same commit (no added latency)", async () => {
	harness();
	const m = await mount("Hello", true);
	for (const next of ["Hello wor", "Hello world", "Hello world, how"]) {
		await m.render(next);
		assert.equal(m.text(), next);
	}
	await m.unmount();
});

test("inactive (settled / truncated / not animating) paints the whole text immediately", async () => {
	harness();
	const m = await mount("Hi", false);
	const burst = prose(200);
	await m.render(burst, false);
	assert.equal(m.text(), burst);
	// A live row that settles mid-backlog flushes in that commit.
	const h2 = harness();
	const live = await mount("Hi", true);
	await live.render(`Hi ${burst}`, true);
	assert.ok(live.text().length < burst.length);
	await live.render(`Hi ${burst}`, false);
	assert.equal(live.text(), `Hi ${burst}`);
	await h2.advance(40);
	assert.equal(h2.pendingFrames, 0, "settling cancels the frame loop");
	await live.unmount();
	await m.unmount();
});

test("a rewrite (not an extension) snaps instead of replaying", async () => {
	const h = harness();
	const m = await mount("Hello", true);
	await m.render(`Hello ${prose(120)}`);
	const corrected = `Goodbye ${prose(120)}`;
	await m.render(corrected);
	assert.equal(m.text(), corrected);
	await h.advance(40);
	assert.equal(h.pendingFrames, 0);
	await m.unmount();
});

test("reduced motion and a hidden document get the stream as it arrives", async () => {
	for (const flags of [{ reduced: true }, { hidden: true }]) {
		harness(flags);
		const m = await mount("Hello", true);
		const burst = `Hello ${prose(150)}`;
		await m.render(burst);
		assert.equal(m.text(), burst, JSON.stringify(flags));
		await m.unmount();
	}
});

test("the tab hiding mid-backlog releases everything; unmount leaves nothing running", async () => {
	const h = harness();
	const m = await mount("Hello", true);
	const burst = `Hello ${prose(150)}`;
	await m.render(burst);
	assert.ok(m.text().length < burst.length);
	assert.ok(h.pendingFrames > 0);
	h.setHidden(true);
	await act(async () =>
		h.win.document.dispatchEvent(new h.win.Event("visibilitychange")),
	);
	assert.equal(
		m.text(),
		burst,
		"a hidden tab gets no frames, so it must not hold text back",
	);

	h.setHidden(false);
	const m2 = await mount("Hello", true);
	await m2.render(burst);
	assert.ok(h.pendingFrames > 0, "backlog owns a frame loop");
	await m2.unmount();
	assert.equal(h.pendingFrames, 0, "unmount cancels the frame loop");
	await m.unmount();
});

test("it adds no live region or ARIA of its own", async () => {
	harness();
	const m = await mount("Hello", true);
	await m.render(`Hello ${prose(60)}`);
	assert.equal(
		m.el.querySelector("[aria-live],[role=status],[role=alert]"),
		null,
	);
	await m.unmount();
});
