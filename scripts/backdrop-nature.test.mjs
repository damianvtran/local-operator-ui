import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({
	stdin: {
		resolveDir: process.cwd(),
		contents: `export * from "./src/shared/backdrops";
			export * from "./src/renderer/src/shared/components/backdrop-effect";
			export { windowAttention } from "./src/renderer/src/shared/lib/window-attention";`,
	},
	format: "esm",
	bundle: true,
	write: false,
});
const {
	parseBackdrops,
	resolveBackdrop,
	mountBackdropEffect,
	windowAttention,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const scenes = { autumn: "leaves", ocean: "ocean", forest: "forest" };

test("nature scenes fade on send and remain optional theme defaults, never saved recipes", () => {
	for (const [theme, type] of Object.entries(scenes)) {
		const draft = resolveBackdrop({}, "newChat", theme);
		const chat = resolveBackdrop({}, "chat", theme);
		assert.equal(draft.source.effect.type, type);
		assert.equal(draft.source, chat.source);
		assert.ok(draft.opacity > chat.opacity && chat.opacity > 0);
		assert.equal(resolveBackdrop({}, "sidebar", theme).source.kind, "none");
		assert.equal(parseBackdrops({ chat }), null);
		for (const source of [
			{ kind: "theme" },
			{ kind: "none" },
			{ kind: "media", id: "custom", type: "image", fit: "tile" },
			{ kind: "effect", effect: { type: "stars" } },
		]) {
			const override = { source, opacity: source.kind === "theme" ? 0 : 42 };
			const saved = parseBackdrops({ chat: override });
			const actual = resolveBackdrop(saved, "chat", theme);
			assert.equal(actual.opacity, override.opacity);
			assert.deepEqual(
				actual.source,
				source.kind === "theme" ? chat.source : saved.chat.source,
			);
			assert.deepEqual(resolveBackdrop(saved, "newChat", theme), draft);
		}
	}
});

test("nature animation moves cached sprites under bounded pixel, frame and draw budgets", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const frames = new Set();
	const textures = [];
	let reads = 0;
	let refresh;
	let resize;
	const document = Object.assign(new EventTarget(), {
		createElement(tag) {
			assert.equal(tag, "canvas");
			const canvas = {
				getContext: () => ({
					canvas,
					save() {},
					restore() {},
					translate() {},
					scale() {},
					rotate() {},
					fill() {},
					stroke() {},
					beginPath() {},
					moveTo() {},
					lineTo() {},
					quadraticCurveTo() {},
					fillRect() {},
					createRadialGradient: () => ({ addColorStop() {} }),
					createLinearGradient: () => ({ addColorStop() {} }),
				}),
			};
			textures.push(canvas);
			return canvas;
		},
	});
	Object.assign(globalThis, {
		document,
		window: {
			devicePixelRatio: 3,
			getComputedStyle: () => ({
				getPropertyValue() {
					reads++;
					return "#ecdbab";
				},
			}),
			MutationObserver: class {
				constructor(cb) {
					refresh = cb;
				}
				observe() {}
				disconnect() {}
			},
		},
		Path2D: class {},
		ResizeObserver: class {
			constructor(cb) {
				resize = cb;
			}
			observe() {}
			disconnect() {}
		},
		IntersectionObserver: class {
			constructor(cb) {
				this.show = cb;
			}
			observe() {
				this.show([{ isIntersecting: true }]);
			}
			disconnect() {}
		},
		requestAnimationFrame: (cb) => {
			frames.add(cb);
			return cb;
		},
		cancelAnimationFrame: (cb) => frames.delete(cb),
	});
	const advance = (time) => {
		assert.equal(frames.size, 1);
		const [callback] = frames;
		frames.clear();
		callback(time);
	};
	for (const [theme, type] of Object.entries(scenes)) {
		const leaves = type === "leaves";
		const recipe = resolveBackdrop({}, "newChat", theme).source.effect;
		// The visible canvas can blit and draw dust. Texture setup operations
		// like gradients and vector strokes are absent from its frame API.
		let transforms;
		let blits;
		let motes;
		const context = {
			clearRect() {
				transforms = [];
				blits = 0;
				motes = 0;
			},
			setTransform(...matrix) {
				transforms?.push(matrix);
			},
			drawImage() {
				blits++;
			},
			arc() {
				motes++;
			},
			save() {},
			restore() {},
			beginPath() {},
			moveTo() {},
			fill() {},
		};
		const canvas = {
			clientWidth: 6016,
			clientHeight: 3384,
			getContext: () => context,
			closest: () => null,
		};
		const before = textures.length;
		const stop = mountBackdropEffect(canvas, recipe, false);
		const cached = textures.length;
		const paletteReads = reads;
		assert.equal(cached - before, leaves ? 1 : 3);
		assert.ok(
			textures
				.slice(before)
				.reduce((sum, tex) => sum + tex.width * tex.height, 0) < 500_000,
		);
		assert.ok(canvas.width * canvas.height <= (leaves ? 2_100_000 : 900_000));
		advance(100);
		assert.ok(blits > 0 && blits <= (leaves ? 72 : 22));
		assert.ok(motes <= 66);
		const start = transforms;
		t.mock.timers.tick(25);
		assert.equal(frames.size, 0, "no display-rate polling");
		t.mock.timers.tick(45);
		advance(170);
		assert.notDeepEqual(
			transforms[0].slice(4),
			start[0].slice(4),
			"position moves",
		);
		assert.notDeepEqual(
			transforms[0].slice(0, 4),
			start[0].slice(0, 4),
			"angle changes",
		);
		canvas.clientWidth = 400;
		canvas.clientHeight = 560;
		resize();
		assert.equal(reads, paletteReads);
		assert.equal(textures.length, cached);
		windowAttention.setWindowAttended(false);
		t.mock.timers.tick(100);
		assert.equal(frames.size, 0);
		windowAttention.setWindowAttended(true);
		assert.equal(frames.size, 1);
		document.hidden = true;
		document.dispatchEvent(new Event("visibilitychange"));
		assert.equal(frames.size, 0);
		document.hidden = false;
		document.dispatchEvent(new Event("visibilitychange"));
		stop();
		assert.equal(frames.size, 0);

		const still = mountBackdropEffect(canvas, recipe, true);
		const frozen = transforms;
		const count = textures.length;
		refresh();
		assert.ok(
			textures.length > count,
			"a theme change updates even a still frame",
		);
		assert.deepEqual(
			transforms,
			frozen,
			"palette changes must preserve composition",
		);
		assert.equal(frames.size, 0);
		still();
	}
});
