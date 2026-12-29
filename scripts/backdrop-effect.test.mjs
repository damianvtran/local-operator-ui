import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const preferenceHook = /use-resolved-appearance$/;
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
	for (const [theme, type, draftOpacity, chatOpacity] of [
		["matrix", "rain", 60, 30],
		["palenight", "stars", 35, 8],
	]) {
		const draft = resolveBackdrop({}, "newChat", theme);
		const chat = resolveBackdrop({}, "chat", theme);
		assert.equal(draft.source.effect.type, type);
		assert.equal(draft.source, chat.source);
		assert.equal(draft.opacity, draftOpacity);
		assert.equal(chat.opacity, chatOpacity);
		const saved = {
			newChat: { source: { kind: "theme" }, opacity: 17 },
			chat: { source: { kind: "theme" }, opacity: 0 },
		};
		assert.equal(resolveBackdrop(saved, "newChat", theme).opacity, 17);
		assert.equal(resolveBackdrop(saved, "chat", theme).opacity, 0);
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
	let accent;
	let refresh;
	const observed = new Set();
	const preview = {};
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
		window: {
			devicePixelRatio: 3,
			getComputedStyle: () => ({
				color: "black",
				getPropertyValue: (name) => (name === "--lo-accent" ? accent : ""),
			}),
			MutationObserver: class {
				constructor(cb) {
					refresh = cb;
				}
				observe(target) {
					observed.add(target);
				}
				disconnect() {
					observed.clear();
				}
			},
		},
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
		closest: () => preview,
	};
	for (const type of ["rain", "stars"]) {
		for (const still of [true, false]) {
			accent = type === "rain" ? "#22E06A" : "#C792EA";
			const stop = mountBackdropEffect(
				canvas,
				{ type, density: 100, size: 8 },
				still,
			);
			assert.equal(
				context.fillStyle,
				accent,
				"the canvas must resolve the palette token, not currentColor",
			);
			assert.ok(observed.has(preview));
			accent = "#876abc";
			refresh();
			assert.equal(
				context.fillStyle,
				accent,
				"switching a preview recolors even a still frame",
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
			assert.equal(observed.size, 0);
			assert.equal(frames.size, 0);
		}
	}
});

test("the mounted layer is inert and only the live workspace animates opacity", async () => {
	const { window } = new JSDOM("<main></main>", { pretendToBeVisual: true });
	window.matchMedia = () =>
		Object.assign(new window.EventTarget(), { matches: false });
	Object.assign(globalThis, {
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	const result = await build({
		stdin: {
			resolveDir: process.cwd(),
			contents: `
				export {act,createElement} from "react";
				export {createRoot} from "react-dom/client";
				export {BackdropLayer} from "./src/renderer/src/shared/components/backdrop";
			`,
		},
		jsx: "automatic",
		bundle: true,
		write: false,
		format: "esm",
		alias: { "@shared": "./src/renderer/src/shared" },
		plugins: [
			{
				name: "no-app-preferences",
				setup(builder) {
					builder.onResolve({ filter: preferenceHook }, (args) => ({
						path: args.path,
						namespace: "fixture",
					}));
					builder.onLoad(
						{ filter: preferenceHook, namespace: "fixture" },
						() => ({
							contents: "export function useSavedAppearance() {}",
						}),
					);
				},
			},
		],
	});
	const { act, createElement, createRoot, BackdropLayer } = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
	);
	const host = window.document.querySelector("main");
	const root = createRoot(host);
	// All of these commits are synchronous. Awaiting a browser-bundled
	// React 18 act() creates MessageChannels that keep Node's runner alive.
	const render = (opacity, transition) =>
		act(() =>
			root.render(
				createElement(BackdropLayer, {
					backdrop: {
						source: { kind: "media", type: "image", id: "file" },
						opacity,
					},
					mediaUrl: "blob:preview",
					transition,
				}),
			),
		);
	try {
		render(40);
		const layer = host.firstElementChild;
		assert.ok(layer.hasAttribute("inert"));
		assert.equal(layer.getAttribute("aria-hidden"), "true");
		render(100);
		assert.equal(layer.style.opacity, "1");
		assert.ok(!layer.classList.contains("motion-safe:transition-opacity"));
		render(8, true);
		assert.equal(layer.style.opacity, "0.08");
		assert.ok(layer.classList.contains("motion-safe:transition-opacity"));
	} finally {
		act(() => root.unmount());
		window.close();
	}
});
