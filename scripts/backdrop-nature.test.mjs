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

const scenes = {
	autumn: "leaves",
	ocean: "ocean",
	forest: "forest",
	localOperatorDark: "contours",
	localOperatorLight: "contours",
	radient: "hexagons",
	outrun: "outrun",
	tron: "tron",
};

// Each Radient lane can show at most six cropped edges, two reflections
// and one moving flare. Ten lanes plus the cached mesh cap total blits at 91.
const light = { textures: 3, cache: 500_000, pixels: 900_000, blits: 22 };
const bounds = {
	outrun: { textures: 1, cache: 1_020_000, pixels: 1_600_000, blits: 1 },
	tron: { textures: 1, cache: 920_000, pixels: 1_600_000, blits: 2 },
	leaves: { textures: 1, cache: 500_000, pixels: 2_100_000, blits: 72 },
	ocean: light,
	forest: light,
	contours: { textures: 3, cache: 1_200_000, pixels: 1_800_000, blits: 3 },
	hexagons: { textures: 4, cache: 1_700_000, pixels: 1_600_000, blits: 91 },
};

test("theme scenes fade on send and remain optional theme defaults, never saved recipes", () => {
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

// Compare every projected matrix and the traveling highlight position. A
// loop with the same endpoints but opposite velocities still visibly jerks.
function checkSeam(start, after, before, end) {
	let speed = 0;
	let kink = 0;
	for (let i = 0; i < start.length; i++) {
		assert.ok(Math.abs(start[i] - end[i]) < 1e-7);
		const incoming = end[i] - before[i];
		const outgoing = after[i] - start[i];
		speed += outgoing ** 2;
		kink += (incoming - outgoing) ** 2;
	}
	assert.ok(
		speed > 0 && kink < 0.01 * speed,
		"smooth velocity across the 24-second seam",
	);
}

// Key a directed grid edge by its origin and direction. The grid is drawn
// in CSS units, but each traveling strip uses a device-space transform.
function edgeKey(x, y, dx, dy) {
	return [x, y, Math.cos(Math.atan2(dy, dx)), Math.sin(Math.atan2(dy, dx))]
		.map((n) => Math.round(n * 1000))
		.join(",");
}

test("theme animation moves cached sprites under bounded pixel, frame and draw budgets", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const frames = new Set();
	const textures = [];
	let reads = 0;
	let refresh;
	let resize;
	let colorScheme;
	const edges = new Set();
	const lightCenters = [];
	const document = Object.assign(new EventTarget(), {
		createElement(tag) {
			assert.equal(tag, "canvas");
			let translateY = 0;
			const canvas = {
				getContext: () => ({
					canvas,
					save() {},
					restore() {},
					translate(_, y) {
						translateY = y;
					},
					scale() {},
					rotate() {},
					arc() {},
					clip() {},
					fill() {},
					stroke() {},
					beginPath() {},
					moveTo() {},
					lineTo() {},
					quadraticCurveTo() {},
					bezierCurveTo() {},
					fillRect() {},
					createRadialGradient(_, y) {
						lightCenters.push(translateY + y);
						return { addColorStop() {} };
					},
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
				colorScheme,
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
		Path2D: class {
			moveTo(x, y) {
				this.x = x;
				this.y = y;
			}
			lineTo(x, y) {
				edges.add(edgeKey(this.x, this.y, x - this.x, y - this.y));
				edges.add(edgeKey(x, y, this.x - x, this.y - y));
				this.moveTo(x, y);
			}
			closePath() {}
		},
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
		edges.clear();
		lightCenters.length = 0;
		colorScheme = theme === "localOperatorLight" ? "light" : "dark";
		const budget = bounds[type];
		const contours = type === "contours";
		const grid = type === "hexagons";
		const arcade = type === "outrun" || type === "tron";
		const headings = new Set();
		const recipe = resolveBackdrop({}, "newChat", theme).source.effect;
		// Arcade scenes project vector geometry on top of a cached sky.
		// Keep that API out of the sprite-only tests.
		let roll = 0;
		let strokes = 0;
		let transforms;
		let blits;
		let positions;
		let motes;
		const context = {
			clearRect() {
				transforms = [];
				blits = 0;
				motes = 0;
				positions = [];
				strokes = 0;
			},
			setTransform(...matrix) {
				transforms?.push(matrix);
			},
			drawImage(_, ...bounds) {
				blits++;
				positions.push(...bounds);
				// Only the moving tail crops the source bitmap. Verify the
				// transform for every segment against a real grid edge.
				if (grid && bounds.length === 8) {
					const [dx, dy, , , x, y] = transforms.at(-1);
					const scale = Math.hypot(dx, dy);
					assert.ok(edges.has(edgeKey(x / scale, y / scale, dx, dy)));
					headings.add(Math.round((3 * Math.atan2(dy, dx)) / Math.PI + 6) % 6);
				}
			},
			arc() {
				motes++;
			},
			save() {},
			restore() {},
			beginPath() {},
			moveTo() {},
			fill() {},
			...(arcade && {
				translate() {},
				rotate(angle) {
					roll = angle;
				},
				lineTo(x, y) {
					positions.push(x, y);
				},
				stroke() {
					strokes++;
				},
				closePath() {},
				createLinearGradient: () => ({ addColorStop() {} }),
			}),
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
		if (type === "ocean") {
			assert.ok(lightCenters.length > 0);
			assert.ok(
				lightCenters.every((y) => y <= 0),
				"no detached spotlight below the waterline",
			);
		}
		assert.equal(cached - before, budget.textures);
		assert.ok(
			textures
				.slice(before)
				.reduce((sum, tex) => sum + tex.width * tex.height, 0) < budget.cache,
		);
		assert.ok(canvas.width * canvas.height <= budget.pixels);
		advance(100);
		assert.ok(blits > 0 && blits <= budget.blits);
		assert.ok(motes <= 66);
		const sample = () => [...transforms.flat(), ...positions];
		const start = sample();
		const initialTransform = transforms[0];
		t.mock.timers.tick(25);
		assert.equal(frames.size, 0, "no display-rate polling");
		t.mock.timers.tick(75);
		advance(200);
		const after = sample();
		assert.notDeepEqual(start, after, "the frame must move");
		if (arcade) {
			const banks = new Set();
			// Exercise a whole course including both turns, near-plane
			// clipping and the wrap, or several grid rows passing the rider.
			for (let i = 2; i <= 80; i++) {
				t.mock.timers.tick(100);
				advance(100 + i * 100);
				assert.ok(positions.every(Number.isFinite));
				// Floor plus at most eight walls (joints, glow and core).
				assert.ok(strokes > 0 && strokes <= 42);
				assert.ok(blits <= budget.blits);
				banks.add(Math.sign(roll));
			}
			if (type === "tron") assert.ok(banks.has(-1) && banks.has(1));
		} else if (!contours && !grid) {
			assert.notDeepEqual(
				transforms[0].slice(4),
				initialTransform.slice(4),
				"position moves",
			);
			assert.notDeepEqual(
				transforms[0].slice(0, 4),
				initialTransform.slice(0, 4),
				"angle changes",
			);
		} else {
			// Drive the real clock across seam and route changes, including
			// the renderer's 100 ms sleep clamp. No wall-clock sleeps.
			for (let i = 2; i < 240; i++) {
				t.mock.timers.tick(100);
				advance(100 + i * 100);
				assert.ok(blits <= budget.blits);
			}
			const beforeEnd = sample();
			t.mock.timers.tick(100);
			advance(24100);
			if (contours) checkSeam(start, after, beforeEnd, sample());
			if (grid)
				assert.equal(headings.size, 6, "routes travel in all six directions");
		}
		assert.equal(textures.length, cached, "no texture allocation on a frame");
		canvas.clientWidth = 400;
		canvas.clientHeight = 560;
		resize();
		assert.equal(reads, paletteReads);
		assert.equal(
			textures.length,
			cached + (grid ? 1 : 0),
			"only the grid texture depends on canvas size",
		);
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
