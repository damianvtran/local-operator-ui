/**
 * The page rect is never a window drag region - the host-free pins.
 *
 * THE REPORT (operator, desktop 0.67.0): physical clicks inside a browser tab
 * did nothing, a double-click zoomed the window, the agent's CDP clicks still
 * landed. A point inside a frameless window's draggable region behaves exactly
 * so, and Electron takes that region from every attached view with no z-order
 * (`src/main/browser/page-drag-regions.ts`). Two things keep the page rect out
 * of it, and each is one line somebody could remove without a test failing:
 *
 *   - every tab view is armed with the rule that resets a page's own
 *     `app-region` (F1, main process);
 *   - the content element carries the shell's no-drag marker (F2, renderer).
 *
 * WHY SOURCE SCANS for those two: the first is a call inside `startBrowserHost`'s
 * `buildView` closure, which nothing in the desktop suite can boot, and the
 * second is one attribute on one JSX element. The behaviour is measured where it
 * can be: the rule on real pages in the pinned Electron
 * (`browser-page-drag-regions-electron.test.mjs`) and both layers on the built
 * app (`browser-drag-region-proof.mjs`). `browser-host.test.mjs`'s "a driven
 * view is sized before it is ever hidden" is the precedent for gating this
 * closure by its text.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";
import { blankComments } from "./chrome-keychain.mjs";
import {
	DRAG_REGION_PROBE_SOURCE,
	lastWinsDragArea,
} from "./drag-region-probe.mjs";

// Hoisted: the repo's lint keeps regex literals at the top level.
const CLAIMS = /: drag|: move/;
const DOM_WRITE =
	/setAttribute|appendChild|\.append\(|insertBefore|innerHTML|\.style\./;
const NO_DRAG_MARKER = /\bdata-titlebar-no-drag=""/;
const STANDALONE_NO_DRAG_RULE =
	/(^|[},] ?)\[data-chrome-mode="integrated"\] \[data-titlebar-no-drag\] \{ -webkit-app-region: no-drag; \}/;

const WHITESPACE = /\s+/g;
const read = (path) =>
	readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const {
	keepPageOutOfWindowDragRegions,
	PAGE_DRAG_REGION_RESET_CSS,
	PAGE_RESTYLE_SOURCE,
} = await import(
	`data:text/javascript;base64,${Buffer.from(
		(
			await build({
				stdin: {
					contents: 'export * from "./src/main/browser/page-drag-regions";',
					resolveDir: process.cwd(),
				},
				bundle: true,
				format: "esm",
				platform: "node",
				write: false,
			})
		).outputFiles[0].text,
	).toString("base64")}`
);

/** A webContents that records what it is asked for and can be made to fail. */
function fakeContents() {
	const calls = [];
	const listeners = new Map();
	return {
		calls,
		destroyed: false,
		insertFails: false,
		url: "",
		getURL() {
			return this.url;
		},
		on(event, listener) {
			listeners.set(event, [...(listeners.get(event) ?? []), listener]);
		},
		emit(event) {
			for (const listener of listeners.get(event) ?? []) listener();
		},
		events: () => [...listeners.keys()],
		isDestroyed() {
			return this.destroyed;
		},
		insertCSS(css, options) {
			calls.push(["insertCSS", css, options]);
			return this.insertFails
				? Promise.reject(new Error("the frame went away"))
				: Promise.resolve("1");
		},
		executeJavaScriptInIsolatedWorld(worldId, scripts) {
			calls.push(["isolated", worldId, scripts]);
			return Promise.resolve(true);
		},
	};
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the rule has both halves: every element reset, the root made to report", () => {
	const [reset, root, ...rest] = PAGE_DRAG_REGION_RESET_CSS.split("}")
		.map((rule) => rule.trim())
		.filter(Boolean);
	assert.deepEqual(rest, [], "two rules and no third");
	const [resetSelectors, resetBody] = reset.split("{");
	const [rootSelector, rootBody] = root.split("{");
	const declarations = (body) =>
		body
			.split(";")
			.map((declaration) => declaration.trim())
			.filter(Boolean)
			.sort();

	// PREVENTION. The property inherits, so the root alone is not enough;
	// pseudo-elements make boxes of their own. `initial`, so those elements
	// report nothing - `no-drag` here would be one rect per box per layout.
	for (const selector of ["*", "*::before", "*::after"])
		assert.ok(
			resetSelectors.split(",").some((part) => part.trim() === selector),
			`selector ${selector}`,
		);
	assert.deepEqual(declarations(resetBody), [
		"-webkit-app-region: initial !important",
		"app-region: initial !important",
		"window-drag: initial !important",
	]);

	// CLEARING. One element computes `no-drag`, so every document reports and
	// Electron's stored region is overwritten with an empty one. `:root`, which
	// outranks `*`; `window-drag`'s spelling of no-drag is `none`.
	assert.equal(rootSelector.trim(), ":root");
	assert.deepEqual(declarations(rootBody), [
		"-webkit-app-region: no-drag !important",
		"app-region: no-drag !important",
		"window-drag: none !important",
	]);

	// And nothing in it can claim.
	assert.doesNotMatch(PAGE_DRAG_REGION_RESET_CSS, CLAIMS);
});

test("every document gets the user-origin sheet, then the one re-style: at its commit and when it is ready", async () => {
	const contents = fakeContents();
	keepPageOutOfWindowDragRegions(contents, 999);
	// Nothing before the first navigation: a fresh WebContents has no renderer
	// to answer, and its empty document has no author CSS.
	assert.deepEqual(contents.calls, []);
	// `dom-ready` as well as the commit: a `javascript:` URL that returns markup
	// replaces the Document with no `did-navigate` at all.
	assert.deepEqual(contents.events(), ["did-navigate", "dom-ready"]);
	const once = [
		["insertCSS", PAGE_DRAG_REGION_RESET_CSS, { cssOrigin: "user" }],
		["isolated", 999, [{ code: PAGE_RESTYLE_SOURCE }]],
	];
	contents.emit("did-navigate");
	await settle();
	assert.deepEqual(contents.calls, once);
	contents.emit("dom-ready");
	await settle();
	assert.deepEqual(contents.calls, [...once, ...once]);
	// The document with no commit: `dom-ready` alone is enough.
	contents.emit("dom-ready");
	await settle();
	assert.deepEqual(contents.calls, [...once, ...once, ...once]);
});

test("a view armed with a document already in it is treated at once", async () => {
	// The tab may already hold a region - from this document or one before it -
	// and Electron never clears it; waiting for the next navigation would leave
	// the page a person is looking at unclickable until they leave it.
	const showing = fakeContents();
	showing.url = "https://example.test/";
	keepPageOutOfWindowDragRegions(showing, 999);
	await settle();
	assert.deepEqual(showing.calls, [
		["insertCSS", PAGE_DRAG_REGION_RESET_CSS, { cssOrigin: "user" }],
		["isolated", 999, [{ code: PAGE_RESTYLE_SOURCE }]],
	]);
});

test("a destroyed view is left alone, and a failed insert is neither thrown nor followed by a re-style", async () => {
	const gone = fakeContents();
	keepPageOutOfWindowDragRegions(gone, 999);
	gone.destroyed = true;
	gone.emit("did-navigate");
	await settle();
	assert.deepEqual(gone.calls, []);

	const failing = fakeContents();
	failing.insertFails = true;
	keepPageOutOfWindowDragRegions(failing, 999);
	const rejections = [];
	const onRejection = (reason) => rejections.push(reason);
	process.on("unhandledRejection", onRejection);
	failing.emit("did-navigate");
	await settle();
	await settle();
	process.off("unhandledRejection", onRejection);
	assert.deepEqual(rejections, []);
	// A re-style against a cascade that does not have the rule heals nothing.
	assert.deepEqual(
		failing.calls.map(([name]) => name),
		["insertCSS"],
	);

	// Destroyed between the insert and the re-style: the second half is skipped.
	const midway = fakeContents();
	keepPageOutOfWindowDragRegions(midway, 999);
	midway.emit("did-navigate");
	midway.destroyed = true;
	await settle();
	assert.deepEqual(
		midway.calls.map(([name]) => name),
		["insertCSS"],
	);
});

test("the re-style leaves nothing behind and writes nothing to the DOM", () => {
	// It runs in a page, so it is checked as text and then run against a stand-in
	// document: one sheet adopted, one computed read, the list restored.
	assert.doesNotMatch(
		PAGE_RESTYLE_SOURCE,
		DOM_WRITE,
		"no DOM write: a MutationObserver must record nothing",
	);
	const existing = { name: "the page's own adopted sheet" };
	const adoptedDuringRead = [];
	const assignments = [];
	const adopted = [existing];
	const document = {
		documentElement: {},
		get adoptedStyleSheets() {
			// LIVE, like the real one: the same array object every time, which is
			// what made holding it (rather than a copy) restore the wrong list.
			return adopted;
		},
		set adoptedStyleSheets(next) {
			assignments.push(next.length);
			adopted.splice(0, adopted.length, ...next);
		},
	};
	class CSSStyleSheet {
		replaceSync(text) {
			this.text = text;
		}
	}
	const getComputedStyle = () => {
		adoptedDuringRead.push(adopted.map((sheet) => sheet.text ?? sheet.name));
		return { lineBreak: "anywhere" };
	};
	const result = new Function(
		"document",
		"CSSStyleSheet",
		"getComputedStyle",
		`return ${PAGE_RESTYLE_SOURCE};`,
	)(document, CSSStyleSheet, getComputedStyle);
	assert.equal(result, true);
	assert.deepEqual(adoptedDuringRead, [
		["the page's own adopted sheet", "* { line-break: anywhere !important; }"],
	]);
	assert.deepEqual(assignments, [2, 1]);
	assert.deepEqual(adopted, [existing]);

	// A document with no root element yet has nothing styled to heal.
	assert.equal(
		new Function("document", `return ${PAGE_RESTYLE_SOURCE};`)({
			documentElement: null,
		}),
		false,
	);
});

test("every tab view is armed where it is built, before it can be attached", () => {
	const source = blankComments(read("src/main/browser/index.ts"));
	const start = source.indexOf("function buildView(");
	assert.notEqual(start, -1, "no `buildView` in browser/index.ts");
	const body = source.slice(start, source.indexOf("function wireView(", start));
	const armed = body.indexOf(
		"keepPageOutOfWindowDragRegions(view.webContents, ISOLATED_WORLD_ID)",
	);
	const attached = body.indexOf("addChildView(view)");
	assert.notEqual(armed, -1, "buildView does not arm the view");
	assert.notEqual(attached, -1, "buildView no longer attaches the view");
	assert.ok(armed < attached, "armed before the view is attached");
	// `buildView` is the only constructor of a TAB view: one call site, in the
	// registry's factory. (The cookie-jar view is never attached to a window,
	// so it is never a region provider.)
	assert.equal(source.split("buildView(options.window)").length - 1, 1);
});

test("the content element carries the no-drag marker the shell's CSS honours", () => {
	const surface = read(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	const tag = surface.indexOf('data-tour-tag="browser-content"');
	assert.notEqual(tag, -1, "no content element in browser-surface.tsx");
	// The element's own opening tag: from the `<div` before the tour tag to the
	// first `>` that ends an attribute list after it (comments blanked, so a `>`
	// inside one cannot end the tag early).
	const blanked = blankComments(surface);
	const open = blanked.lastIndexOf("<div", tag);
	const close = blanked.indexOf("\n\t\t\t\t>", tag);
	assert.ok(open !== -1 && close > tag, "could not bound the opening tag");
	assert.match(
		blanked.slice(open, close),
		NO_DRAG_MARKER,
		"the content element lost its no-drag marker",
	);
	// One element, so the paused note, the live picture and the empty states -
	// all its descendants - inherit the value rather than each needing a marker.
	assert.equal(surface.split('data-tour-tag="browser-content"').length - 1, 1);

	// And the rule that gives the marker its meaning stands on its own: not only
	// under a `[data-titlebar-drag]` ancestor, which the content element lacks.
	const css = blankComments(read("src/renderer/src/styles/index.css")).replace(
		WHITESPACE,
		" ",
	);
	assert.match(css, STANDALONE_NO_DRAG_RULE);
});

test("the region fold: the later rect wins", () => {
	const clip = { x: 0, y: 0, w: 100, h: 100 };
	const drag = (x, y, w, h) => ({ x, y, w, h, drag: true });
	const noDrag = (x, y, w, h) => ({ x, y, w, h, drag: false });
	assert.equal(lastWinsDragArea([], clip).area, 0);
	assert.equal(lastWinsDragArea([drag(0, 0, 100, 40)], clip).area, 4000);
	// A later no-drag rect subtracts; an EARLIER one does not.
	assert.equal(
		lastWinsDragArea([drag(0, 0, 100, 40), noDrag(0, 0, 100, 100)], clip).area,
		0,
	);
	assert.equal(
		lastWinsDragArea([noDrag(0, 0, 100, 100), drag(0, 0, 100, 40)], clip).area,
		4000,
	);
	// Clipped to the rect asked about, and attributed to the rect that holds it.
	const outside = lastWinsDragArea(
		[drag(-50, -50, 100, 100), drag(200, 200, 10, 10), noDrag(0, 0, 10, 10)],
		clip,
	);
	assert.equal(outside.area, 50 * 50 - 10 * 10);
	assert.deepEqual([...outside.byOp.entries()], [[0, 2400]]);
	// The page-side source is an expression that evaluates to the probe.
	assert.equal(
		typeof new Function(`return ${DRAG_REGION_PROBE_SOURCE};`)(),
		"function",
	);
});
