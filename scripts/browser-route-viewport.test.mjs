import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { transformSync } from "esbuild";

const read = (path) => readFileSync(`src/renderer/src/${path}`, "utf8");
const require = createRequire(import.meta.url);

function compile(path, globals = {}) {
	const { code } = transformSync(read(path), { loader: "ts", format: "cjs" });
	return new Function(
		"module",
		"require",
		...Object.keys(globals),
		`${code}\nreturn module.exports;`,
	)({ exports: {} }, require, ...Object.values(globals));
}

const viewportPath = "features/browser/browser-route-viewport.ts";
const FRAME_RADIUS = /--workspace-frame-radius: ([\d.]+)px;/;
const NATIVE_ZERO_INSET =
	/\[data-browser-viewport-inset="route"\]\s*\{\s*padding:\s*0;\s*\}/;

function frameClock() {
	let id = 0;
	const callbacks = new Map();
	return {
		requestAnimationFrame: (callback) => {
			callbacks.set(++id, callback);
			return id;
		},
		cancelAnimationFrame: (key) => callbacks.delete(key),
		advance() {
			const ready = [...callbacks.values()];
			callbacks.clear();
			for (const callback of ready) callback();
			return ready.length;
		},
	};
}

test("the route viewport removes the 3px moat, keeps inward DIPs, and forwards native borderRadius", () => {
	const css = read("styles/index.css");
	const radius = Number(css.match(FRAME_RADIUS)[1]);
	assert.equal(radius, 10);
	assert.match(
		css,
		NATIVE_ZERO_INSET,
		"route viewport inset uses padding: 0 now that WebContentsView.setBorderRadius clips corners natively",
	);
	const { measureBrowserRouteRect } = compile(viewportPath);
	const rect = {
		left: 8.25,
		top: 80.5,
		right: 692.75,
		bottom: 892.1,
	};
	const host = { getBoundingClientRect: () => rect };
	assert.deepEqual(measureBrowserRouteRect(host), {
		x: 9,
		y: 81,
		width: 683,
		height: 811,
	});
	assert.deepEqual(measureBrowserRouteRect(host, radius), {
		x: 9,
		y: 81,
		width: 683,
		height: 811,
		borderRadius: 10,
	});
	assert.deepEqual(measureBrowserRouteRect(host, 9.6), {
		x: 9,
		y: 81,
		width: 683,
		height: 811,
		borderRadius: 10,
	});
	assert.deepEqual(measureBrowserRouteRect(host, 1e20), {
		x: 9,
		y: 81,
		width: 683,
		height: 811,
		borderRadius: 2 ** 31 - 1,
	});
	for (const ignored of [0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.deepEqual(measureBrowserRouteRect(host, ignored), {
			x: 9,
			y: 81,
			width: 683,
			height: 811,
		});
	}
	for (const axis of ["right", "bottom"]) {
		const start = axis === "right" ? rect.left : rect.top;
		assert.equal(
			measureBrowserRouteRect(
				{
					getBoundingClientRect: () => ({ ...rect, [axis]: start }),
				},
				radius,
			),
			null,
		);
	}
});

test("resolveFrameBorderRadius gates on actual [data-workspace-frame] containment (covering narrow overlay Side Canvas)", () => {
	const makeWindow = (radiusVar, cornerPx = "") => ({
		getComputedStyle: () => ({
			getPropertyValue: (name) =>
				name === "--workspace-frame-radius" ? radiusVar : "",
			borderTopLeftRadius: cornerPx,
		}),
	});
	const frameNode = { id: "workspace-frame" };
	const insideFrame = {
		closest: (sel) => (sel === "[data-workspace-frame]" ? frameNode : null),
	};
	const outsideFrame = {
		closest: () => null,
	};

	const withCssVar = compile(viewportPath, { window: makeWindow("10px") });
	assert.equal(
		withCssVar.resolveFrameBorderRadius(insideFrame),
		10,
		"embedded surface inside [data-workspace-frame] (including narrow overlay Side Canvas) receives 10px radius",
	);
	assert.equal(
		withCssVar.resolveFrameBorderRadius(outsideFrame),
		0,
		"surface mounted outside [data-workspace-frame] receives 0",
	);
	assert.equal(withCssVar.resolveFrameBorderRadius(null), 0);

	const withCornerFallback = compile(viewportPath, {
		window: makeWindow("", "12px"),
	});
	assert.equal(withCornerFallback.resolveFrameBorderRadius(insideFrame), 12);

	const withJsdomFallback = compile(viewportPath, {
		window: makeWindow("", ""),
	});
	assert.equal(withJsdomFallback.resolveFrameBorderRadius(insideFrame), 10);

	const withExplicitZero = compile(viewportPath, { window: makeWindow("0px") });
	assert.equal(withExplicitZero.resolveFrameBorderRadius(insideFrame), 0);
});

test("the route reports motion and borderRadius changes without resize, shares overlay bounds, and clears on detach", () => {
	const clock = frameClock();
	const { measureBrowserRouteRect, trackBrowserRouteRect } = compile(
		viewportPath,
		{
			requestAnimationFrame: clock.requestAnimationFrame,
			cancelAnimationFrame: clock.cancelAnimationFrame,
		},
	);
	const { overlapsBrowserView, registerBrowserViewRect } = compile(
		"shared/browser-view-policy.ts",
	);
	const painted = [];
	let rect = { left: 10, top: 20, right: 110, bottom: 120 };
	let radius = 10;
	const readRect = () =>
		measureBrowserRouteRect({ getBoundingClientRect: () => rect }, radius);
	const release = registerBrowserViewRect(readRect);
	const stop = trackBrowserRouteRect(readRect, (value) => painted.push(value));
	const overlay = { x: 7, y: 20, width: 3, height: 4 };
	try {
		assert.deepEqual(painted.at(-1), {
			x: 10,
			y: 20,
			width: 100,
			height: 100,
			borderRadius: 10,
		});
		assert.equal(
			overlapsBrowserView(overlay),
			false,
			"touching the native edge is not overlap",
		);
		assert.equal(clock.advance(), 1);
		assert.equal(
			painted.length,
			1,
			"an unchanged rectangle and radius do not send an update",
		);
		radius = 0;
		assert.equal(clock.advance(), 1);
		assert.equal(
			painted.length,
			2,
			"a borderRadius change emits an update even when bounds stay identical",
		);
		assert.deepEqual(painted.at(-1), { x: 10, y: 20, width: 100, height: 100 });
		radius = 10;
		assert.equal(clock.advance(), 1);
		assert.deepEqual(painted.at(-1), {
			x: 10,
			y: 20,
			width: 100,
			height: 100,
			borderRadius: 10,
		});
		rect = { ...rect, left: 9, right: 109 };
		assert.equal(clock.advance(), 1);
		assert.deepEqual(painted.at(-1), {
			x: 9,
			y: 20,
			width: 100,
			height: 100,
			borderRadius: 10,
		});
		assert.equal(
			overlapsBrowserView(overlay),
			true,
			"an overlay reads the same moved bounds",
		);
		rect = { ...rect, right: 9 };
		clock.advance();
		assert.equal(
			painted.at(-1),
			null,
			"a zero-area dock withdraws the native view",
		);
		assert.equal(overlapsBrowserView(overlay), false);
		rect = { ...rect, right: 109 };
		clock.advance();
		assert.deepEqual(painted.at(-1), {
			x: 9,
			y: 20,
			width: 100,
			height: 100,
			borderRadius: 10,
		});
	} finally {
		release();
		stop();
	}
	assert.equal(painted.at(-1), null, "unmount sends the hide synchronously");
	assert.equal(overlapsBrowserView(overlay), false);
	assert.equal(
		clock.advance(),
		0,
		"no stale tick can republish bounds after departure",
	);
});
