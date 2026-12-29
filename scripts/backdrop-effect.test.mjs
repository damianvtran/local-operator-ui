import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		resolveDir: process.cwd(),
		contents: `export * from "./src/shared/backdrops"; export * from "./src/renderer/src/shared/components/backdrop-effect";`,
	},
	format: "esm",
	bundle: true,
	write: false,
});
const {
	parseBackdrops,
	parseBackdropEffect,
	resolveBackdrop,
	mountBackdropEffect,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("the same recipe fades on admission, with a clear sidebar and per-surface overrides", () => {
	for (const [theme, type] of [
		["matrix", "rain"],
		["palenight", "stars"],
	]) {
		const draft = resolveBackdrop({}, "newChat", theme);
		const chat = resolveBackdrop({}, "chat", theme);
		assert.equal(draft.source.effect.type, type);
		assert.equal(draft.source, chat.source);
		assert.ok(draft.opacity > chat.opacity && chat.opacity > 0);
		assert.equal(resolveBackdrop({}, "sidebar", theme).source.kind, "none");
		const off = { source: { kind: "none" }, opacity: 0 };
		assert.deepEqual(resolveBackdrop({ chat: off }, "chat", theme), off);
		assert.deepEqual(resolveBackdrop({ chat: off }, "newChat", theme), draft);
	}
	assert.equal(resolveBackdrop({}, "newChat", "obsidian").source.kind, "none");
});

test("the decoder rejects executable, unbounded and unknown options", () => {
	const valid = {
		type: "rain",
		characters: "01",
		speed: 0,
		density: 100,
		size: 16,
		color: "#012ABC",
	};
	assert.deepEqual(parseBackdropEffect(valid), valid);
	for (const bad of [
		{ type: "script" },
		{ js: "example" },
		{ color: "url(test)" },
		{ speed: Number.NaN },
		{ density: 101 },
		{ speed: 3.1 },
		{ size: 7 },
		{ size: Number.POSITIVE_INFINITY },
		{ characters: "X".repeat(65) },
		{ characters: "a\nb" },
		{ characters: "\u202e" },
		{ type: "stars", characters: "01" },
	])
		assert.equal(parseBackdropEffect({ ...valid, ...bad }), null);
	const source = { kind: "media", id: "local-id", type: "image", fit: "tile" };
	const sidebar = { source, opacity: 100 };
	assert.deepEqual(parseBackdrops({ sidebar }), { sidebar });
	for (const id of ["file:///test", "https://example.test", "../test", ""]) {
		assert.equal(
			parseBackdrops({ sidebar: { source: { ...source, id }, opacity: 50 } }),
			null,
		);
	}
	assert.equal(parseBackdrops({ sidebar: { source, opacity: 101 } }), null);
	assert.equal(parseBackdrops({ unknown: sidebar }), null);
});

test("rain and stars are bounded, pause when hidden, paint stills and stop on disposal", () => {
	const frames = new Map();
	const doc = new EventTarget();
	let serial = 0;
	let paints = 0;
	let points = 0;
	class Observer {
		constructor(cb) {
			this.callback = cb;
		}
		observe() {
			this.callback([{ isIntersecting: true }]);
		}
		disconnect() {}
	}
	Object.assign(globalThis, {
		window: { devicePixelRatio: 3 },
		document: doc,
		ResizeObserver: Observer,
		IntersectionObserver: Observer,
		requestAnimationFrame: (cb) => {
			frames.set(++serial, cb);
			return serial;
		},
		cancelAnimationFrame: (id) => frames.delete(id),
	});
	const context = {
		clearRect() {
			paints++;
			points = 0;
		},
		setTransform() {},
		fillText() {
			points++;
		},
		beginPath() {},
		arc() {
			points++;
		},
		fill() {},
	};
	const canvas = {
		clientWidth: 6016,
		clientHeight: 3384,
		getContext: () => context,
	};
	for (const type of ["rain", "stars"]) {
		for (const still of [true, false]) {
			const stop = mountBackdropEffect(
				canvas,
				{ type, density: 100, size: 8 },
				still,
			);
			assert.ok(canvas.width * canvas.height <= 2_100_000);
			assert.ok(points > 0 && points <= (type === "rain" ? 180 * 24 : 480));
			assert.equal(frames.size, still ? 0 : 1);
			if (!still) {
				const before = paints;
				const [[id, next]] = frames;
				frames.delete(id);
				next(100);
				assert.ok(paints > before);
				doc.hidden = true;
				doc.dispatchEvent(new Event("visibilitychange"));
				assert.equal(frames.size, 0);
				doc.hidden = false;
				doc.dispatchEvent(new Event("visibilitychange"));
				assert.equal(frames.size, 1);
			}
			stop();
			assert.equal(frames.size, 0);
		}
	}
});
