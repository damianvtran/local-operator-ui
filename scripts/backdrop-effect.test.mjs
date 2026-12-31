import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build, transformSync } from "esbuild";
import { JSDOM } from "jsdom";

const preferenceHook = /use-resolved-appearance$/;
const bundle = await build({
	stdin: {
		resolveDir: process.cwd(),
		contents: `export * from "./src/shared/backdrops"; export * from "./src/renderer/src/shared/components/backdrop-effect"; export { windowAttention } from "./src/renderer/src/shared/lib/window-attention";`,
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
	windowAttention,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("the same recipe fades on admission, with a clear sidebar and per-surface overrides", () => {
	for (const [theme, type, draftOpacity, chatOpacity] of [
		["matrix", "rain", 60, 30],
		["palenight", "stars", 35, 8],
		["arctic", "snow", 74, 54],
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
		{ type: "snow" }, // Only resolved from the Arctic default.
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

test("effects are bounded, pause when hidden, paint stills and stop on disposal", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const layer = new JSDOM("<main></main>").window.document.querySelector(
		"main",
	);
	t.after(() => layer.ownerDocument.defaultView.close());
	let pointsInSnow = [];
	let fills = 0;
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
				getPropertyValue: (name) =>
					name === "--lo-accent"
						? accent
						: name === "--lo-ink"
							? "#E3ECF4"
							: "",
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
			pointsInSnow = [];
			fills = 0;
		},
		setTransform() {},
		fillText() {
			points++;
		},
		beginPath() {},
		moveTo() {},
		arc(x, y) {
			points++;
			pointsInSnow.push([x, y]);
		},
		fill() {
			fills++;
		},
	};
	const canvas = {
		parentElement: layer,
		clientWidth: 6016,
		clientHeight: 3384,
		getContext: () => context,
		closest: () => preview,
	};
	for (const type of ["rain", "stars", "snow"]) {
		for (const still of [true, false]) {
			accent = type === "rain" ? "#22E06A" : "#C792EA";
			const stop = mountBackdropEffect(
				canvas,
				{ type, density: 100, size: 8 },
				still,
			);
			assert.equal(
				context.fillStyle,
				type === "snow" ? "#E3ECF4" : accent,
				"the canvas must resolve the palette token, not currentColor",
			);
			assert.ok(observed.has(preview));
			accent = "#876abc";
			refresh();
			assert.equal(
				context.fillStyle,
				type === "snow" ? "#E3ECF4" : accent,
				"switching a preview recolors even a still frame",
			);
			assert.ok(canvas.width * canvas.height <= 2_100_000);
			assert.ok(points > 0 && points <= (type === "rain" ? 180 * 24 : 480));
			assert.equal(frames.size, still ? 0 : 1);
			assert.equal(
				layer.hasAttribute("data-lo-snowing"),
				type === "snow" && !still,
			);
			if (!still) {
				const before = paints;
				const [[id, next]] = frames;
				frames.delete(id);
				next(100);
				assert.ok(paints > before);
				if (type === "snow") {
					// Even at 6K there are six depth planes, one fill apiece.
					assert.equal(points, 240);
					assert.equal(fills, 6);
					const start = pointsInSnow;
					assert.equal(frames.size, 0, "no rAF spin between paints");
					t.mock.timers.tick(50);
					const [[key, advance]] = frames;
					frames.delete(key);
					advance(150);
					const falling = pointsInSnow.filter(
						([x, y], i) => y > start[i][1] && x !== start[i][0],
					);
					assert.ok(
						falling.length >= 235,
						"drift and fall except for edge wraps",
					);
					windowAttention.setWindowAttended(false);
					assert.equal(layer.hasAttribute("data-lo-snowing"), false);
					t.mock.timers.tick(100);
					assert.equal(frames.size, 0);
					windowAttention.setWindowAttended(true);
					assert.equal(layer.hasAttribute("data-lo-snowing"), true);
				}
				doc.hidden = true;
				doc.dispatchEvent(new Event("visibilitychange"));
				assert.equal(frames.size, 0);
				assert.equal(layer.hasAttribute("data-lo-snowing"), false);
				doc.hidden = false;
				doc.dispatchEvent(new Event("visibilitychange"));
				assert.equal(frames.size, 1);
			}
			stop();
			assert.equal(layer.hasAttribute("data-lo-snowing"), false);
			assert.equal(observed.size, 0);
			assert.equal(frames.size, 0);
		}
	}
});

test("Arctic grows a vector crest above a stationary base, without scaling a texture", (t) => {
	// Exercise the real cascade on both dock sizes. A scaled bitmap looks
	// identical in the settled frame, so also check every intermediate rule.
	const { window } = new JSDOM(`
		<style></style>
		<div data-lo-backdrop="snow"></div>
		<div data-lo-status-strip></div>
		<div data-lo-chat-body>
			<div data-lo-composer-band><div class="composer-dock">
				<div class="composer-dock-editor"></div>
			</div></div>
		</div>
	`);
	t.after(() => window.close());
	const sheet = window.document.querySelector("style");
	sheet.textContent = transformSync(
		readFileSync("src/renderer/src/styles/arctic.css", "utf8"),
		{ loader: "css", supported: { nesting: false } },
	).code;
	const rules = [...sheet.sheet.cssRules];
	const dock = window.document.querySelector(".composer-dock");
	const editor = dock.firstElementChild;
	const crest = "--lo-snow-crest";
	const registration = rules.find(
		(r) => r.selectorText === `@property ${crest}`,
	).style;
	assert.equal(registration.getPropertyValue("inherits"), "false");
	const animation = rules.find((r) => r.name === "lo-snow-settle");
	const levels = [...animation.cssRules].map(({ style }) => {
		// Do not reintroduce a transform, animated layout or raster resizing.
		assert.deepEqual(Array.from(style), [crest]);
		return Number.parseFloat(style.getPropertyValue(crest));
	});
	assert.ok(levels[0] > levels.at(-1));
	assert.equal(
		levels.at(-1),
		Number.parseFloat(registration.getPropertyValue("initial-value")),
	);
	for (const compact of [false, true]) {
		dock.classList.toggle("composer-dock-compact", compact);
		const style = window.document.createElement("div").style;
		for (const rule of rules) {
			if (
				!rule.selectorText?.includes("::before") ||
				!editor.matches(rule.selectorText.replaceAll("::before", ""))
			)
				continue;
			for (const name of Array.from(rule.style))
				style.setProperty(name, rule.style.getPropertyValue(name));
		}
		const path = style.getPropertyValue("clip-path");
		assert.ok(path.startsWith("shape(") && path.includes(`var(${crest})`));
		assert.equal(style.getPropertyValue("transform"), "");
		assert.equal(style.getPropertyValue("mask"), "");
		const height = Number.parseFloat(style.height);
		assert.ok(height > 0 && height <= 8);
		// The path returns along a horizontal line at 75% of the strip.
		// Its final quarter should sit completely inside the dock.
		assert.equal(style.bottom, `calc(100% - ${height / 4}px)`);
	}
});

test("rain uses glyph atlas drawImage when supported, rebuilds on theme change, and skips redundant resizes", () => {
	const frames = new Map();
	let serial = 0;
	let accent = "#22E06A";
	let refresh;
	let resizeCallback;
	const atlasCanvases = [];
	const doc = Object.assign(new EventTarget(), {
		hidden: false,
		documentElement: {},
		createElement(tag) {
			if (tag !== "canvas") return {};
			const glyphsDrawn = [];
			const atlasCtx = {
				fillStyle: "",
				font: "",
				textAlign: "",
				setTransform() {},
				fillText(text) {
					glyphsDrawn.push(text);
				},
			};
			const offscreen = {
				width: 0,
				height: 0,
				glyphsDrawn,
				atlasCtx,
				getContext: () => atlasCtx,
			};
			atlasCanvases.push(offscreen);
			return offscreen;
		},
	});
	Object.assign(globalThis, {
		window: {
			devicePixelRatio: 2,
			getComputedStyle: () => ({
				color: "black",
				getPropertyValue: (name) => (name === "--lo-accent" ? accent : ""),
			}),
			MutationObserver: class {
				constructor(cb) {
					refresh = cb;
				}
				observe() {}
				disconnect() {}
			},
		},
		document: doc,
		ResizeObserver: class {
			constructor(cb) {
				resizeCallback = cb;
			}
			observe() {
				resizeCallback();
			}
			disconnect() {}
		},
		IntersectionObserver: class {
			constructor(cb) {
				this.cb = cb;
			}
			observe() {
				this.cb([{ isIntersecting: true }]);
			}
			disconnect() {}
		},
		requestAnimationFrame: (cb) => {
			frames.set(++serial, cb);
			return serial;
		},
		cancelAnimationFrame: (id) => frames.delete(id),
	});
	let drawImageCalls = 0;
	let fillTextCalls = 0;
	let widthSets = 0;
	let heightSets = 0;
	let storedWidth = 0;
	let storedHeight = 0;
	const context = {
		globalAlpha: 1,
		fillStyle: "",
		clearRect() {
			drawImageCalls = 0;
			fillTextCalls = 0;
		},
		setTransform() {},
		drawImage() {
			drawImageCalls++;
		},
		fillText() {
			fillTextCalls++;
		},
	};
	const canvas = {
		clientWidth: 1200,
		clientHeight: 800,
		get width() {
			return storedWidth;
		},
		set width(v) {
			widthSets++;
			storedWidth = v;
		},
		get height() {
			return storedHeight;
		},
		set height(v) {
			heightSets++;
			storedHeight = v;
		},
		getContext: () => context,
		closest: () => null,
	};
	const stop = mountBackdropEffect(
		canvas,
		{ type: "rain", density: 80, size: 16, characters: "0123" },
		false,
	);
	try {
		assert.equal(atlasCanvases.length, 1, "builds one glyph atlas on mount");
		assert.deepEqual(atlasCanvases[0].glyphsDrawn, ["0", "1", "2", "3"]);
		assert.equal(atlasCanvases[0].atlasCtx.fillStyle, "#22E06A");
		assert.equal(
			fillTextCalls,
			0,
			"main canvas blits atlas instead of fillText",
		);
		assert.ok(drawImageCalls > 0 && drawImageCalls <= 180 * 24);
		assert.equal(context.globalAlpha, 1, "restores globalAlpha after paint");
		assert.equal(widthSets, 1, "allocates canvas width once on mount");
		assert.equal(heightSets, 1, "allocates canvas height once on mount");

		// Redundant ResizeObserver deliveries with identical dimensions must not
		// reallocate canvas backing store or rebuild the glyph atlas.
		resizeCallback();
		resizeCallback();
		assert.equal(widthSets, 1);
		assert.equal(heightSets, 1);
		assert.equal(atlasCanvases.length, 1);

		// Theme change rebuilds the glyph atlas with the new ink.
		accent = "#FF44AA";
		refresh();
		assert.equal(atlasCanvases.length, 2);
		assert.equal(atlasCanvases[1].atlasCtx.fillStyle, "#FF44AA");

		// Window attention pauses and resumes animation cleanly.
		assert.equal(frames.size, 1);
		windowAttention.setWindowAttended(false);
		assert.equal(frames.size, 0, "unattended window pauses animation");
		windowAttention.setWindowAttended(true);
		assert.equal(frames.size, 1, "returning attention resumes animation");
	} finally {
		windowAttention.setWindowAttended(true);
		stop();
	}
	assert.equal(frames.size, 0);
});

test("stars batches draws into at most 8 fill calls per frame", () => {
	const frames = new Map();
	let serial = 0;
	const doc = Object.assign(new EventTarget(), {
		hidden: false,
		documentElement: {},
	});
	Object.assign(globalThis, {
		window: {
			devicePixelRatio: 1,
			getComputedStyle: () => ({
				color: "#C792EA",
				getPropertyValue: () => "#C792EA",
			}),
			MutationObserver: class {
				observe() {}
				disconnect() {}
			},
		},
		document: doc,
		ResizeObserver: class {
			constructor(cb) {
				this.cb = cb;
			}
			observe() {
				this.cb();
			}
			disconnect() {}
		},
		IntersectionObserver: class {
			constructor(cb) {
				this.cb = cb;
			}
			observe() {
				this.cb([{ isIntersecting: true }]);
			}
			disconnect() {}
		},
		requestAnimationFrame: (cb) => {
			frames.set(++serial, cb);
			return serial;
		},
		cancelAnimationFrame: (id) => frames.delete(id),
	});
	let fillCalls = 0;
	let arcCalls = 0;
	let moveToCalls = 0;
	const context = {
		globalAlpha: 1,
		fillStyle: "",
		clearRect() {
			fillCalls = 0;
			arcCalls = 0;
			moveToCalls = 0;
		},
		setTransform() {},
		beginPath() {},
		moveTo() {
			moveToCalls++;
		},
		arc() {
			arcCalls++;
		},
		fill() {
			fillCalls++;
		},
	};
	const canvas = {
		clientWidth: 1920,
		clientHeight: 1080,
		getContext: () => context,
		closest: () => null,
	};
	const stop = mountBackdropEffect(
		canvas,
		{ type: "stars", density: 100, size: 16 },
		true,
	);
	try {
		assert.equal(arcCalls, 480, "draws all 480 stars");
		assert.equal(moveToCalls, 480, "moves path before each star arc");
		assert.ok(
			fillCalls > 0 && fillCalls <= 8,
			`expected <= 8 batched fill calls, got ${fillCalls}`,
		);
		assert.equal(context.globalAlpha, 1, "restores globalAlpha after paint");
	} finally {
		stop();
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
		let reads = 0;
		const previous = globalThis.indexedDB;
		globalThis.indexedDB = {
			open() {
				reads++;
				throw new Error("zero visibility must not read media");
			},
		};
		try {
			for (const source of [
				{ kind: "media", type: "video", id: "video" },
				{ kind: "media", type: "image", id: "image" },
				{ kind: "effect", effect: { type: "rain" } },
			]) {
				act(() =>
					root.render(
						createElement(BackdropLayer, { backdrop: { source, opacity: 0 } }),
					),
				);
				assert.equal(host.firstElementChild, null);
			}
			assert.equal(reads, 0);
		} finally {
			globalThis.indexedDB = previous;
		}
	} finally {
		act(() => root.unmount());
		window.close();
	}
});
