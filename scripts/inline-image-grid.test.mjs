/**
 * `image_grid` inline UI: closed decoder, `span` placement semantics, Markdown
 * fallback replacement, and the rendered grid + grouped lightbox contract.
 *
 * Run under the guarded runner (never bare `node --test`):
 *   node scripts/run-desktop-tests.mjs --test-concurrency=1 scripts/inline-image-grid.test.mjs
 *
 * ISOLATION. Everything here runs in jsdom against bundled source with React
 * kept external. Local file reads are served by a synthetic `window.api.readFileBytes`
 * stub (never touching disk or a backend), and `URL.createObjectURL` returns
 * deterministic in-memory URLs without a browser decoder. As
 * `chat-image-expand.test.mjs` documents, jsdom never dispatches `<img>` decode
 * `error` events (they leak after `window.close()`): unreadable images are
 * induced through real `readFileBytes` failures and the `localImages: false`
 * non-local branch instead.
 */

import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, "node_modules", ".cache", "inline-image-grid");
const BUNDLE_PATH = join(CACHE, `inline-image-grid-${process.pid}.mjs`);
const BARE_SPECIFIER_RE = /^[^./]/;
const EXTERNAL_REACT_RE = /^(react|react-dom)(\/.*)?$/;

const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
globalThis.localStorage = bootstrap.window.localStorage;
globalThis.sessionStorage = bootstrap.window.sessionStorage;

const bundle = await build({
	stdin: {
		contents: `
			export { readInlineUi, decodeImageGrid } from "./src/renderer/src/features/chat/canonical/inline-ui-parts";
			export { InlineUiHost } from "./src/renderer/src/features/chat/canonical/inline-ui-host";
			export { InlineImageGrid } from "./src/renderer/src/features/chat/canonical/inline-image-grid";
			export { MarkdownRenderer, placeMarkdownInserts } from "./src/renderer/src/features/chat/components/markdown-renderer";
			export { applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
		`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import", "module", "default"],
	define: { "import.meta.env": "{}" },
	plugins: [
		{
			name: "react-stays-out",
			setup(builder) {
				builder.onResolve({ filter: BARE_SPECIFIER_RE }, (args) =>
					EXTERNAL_REACT_RE.test(args.path)
						? { path: args.path, external: true }
						: null,
				);
			},
		},
	],
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	alias: {
		"@assets": resolve(ROOT, "src/renderer/src/assets"),
		"@features": resolve(ROOT, "src/renderer/src/features"),
		"@renderer": resolve(ROOT, "src/renderer/src"),
		"@shared": resolve(ROOT, "src/renderer/src/shared"),
	},
	write: false,
});
mkdirSync(CACHE, { recursive: true });
writeFileSync(BUNDLE_PATH, bundle.outputFiles[0].text);

const lib = await import(pathToFileURL(BUNDLE_PATH).href);
const {
	readInlineUi,
	decodeImageGrid,
	InlineUiHost,
	InlineImageGrid,
	MarkdownRenderer,
	placeMarkdownInserts,
	applyHistoryPage,
	EMPTY_TRANSCRIPT,
} = lib;

const { renderToStaticMarkup } = await import("react-dom/server");
const { createRoot } = await import("react-dom/client");

after(() => {
	rmSync(BUNDLE_PATH, { force: true });
	bootstrap.window.close();
	for (const key of ["window", "document", "localStorage", "sessionStorage"]) {
		Reflect.deleteProperty(globalThis, key);
	}
});

const gridPayload = (overrides = {}) => ({
	type: "image_grid",
	title: "Before and after",
	images: [{ src: "/tmp/one.png", label: "First" }],
	...overrides,
});

const sidecarWidgets = (basis, widgets) => ({
	version: 1,
	text: basis,
	widgets,
});

const decodeOne = (payload, basis = "line one\n\nline two") =>
	readInlineUi(sidecarWidgets(basis, [{ offset: 0, payload }]), basis)
		?.widgets[0];

/* ------------------------------------------------------------------ decoder */

test("image_grid decodes valid minimal and full payloads and normalizes clean keys", () => {
	const minimal = decodeOne({
		type: "image_grid",
		title: "Comparison",
		images: [{ src: "/tmp/a.png" }],
	});
	assert.deepEqual(minimal.value, {
		type: "image_grid",
		title: "Comparison",
		columns: 2,
		images: [{ src: "/tmp/a.png" }],
	});
	assert.deepEqual(Object.keys(minimal.value), [
		"type",
		"title",
		"columns",
		"images",
	]);
	assert.deepEqual(Object.keys(minimal.value.images[0]), ["src"]);

	const title = "  对比 Before & after 🚀  ";
	const full = decodeImageGrid(
		gridPayload({
			title,
			columns: 4,
			extraTopLevel: "dropped, not carried",
			images: [
				{ src: "  /tmp/my shots/前 after 1.png  ", label: "  前 · Before 🖼️  " },
				{ src: "~/a b/c.png" },
			],
		}),
		title,
	);
	assert.deepEqual(full, {
		type: "image_grid",
		title,
		columns: 4,
		images: [
			{ src: "/tmp/my shots/前 after 1.png", label: "前 · Before 🖼️" },
			{ src: "~/a b/c.png" },
		],
	});
	for (const columns of [1, 2, 3, 4]) {
		assert.equal(decodeOne(gridPayload({ columns }))?.value.columns, columns);
	}
});

test("image_grid rejects malformed titles, columns, image lists and item keys", () => {
	for (const title of [undefined, "", "   ", "x".repeat(257), 42]) {
		assert.equal(
			decodeOne(gridPayload({ title })),
			undefined,
			`title ${JSON.stringify(title)}`,
		);
	}
	for (const columns of [0, 5, 2.5, -1, "2", true, false, null, Number.NaN]) {
		assert.equal(
			decodeOne(gridPayload({ columns })),
			undefined,
			`columns ${String(columns)}`,
		);
	}
	for (const images of [
		undefined,
		null,
		"not-an-array",
		[],
		Array.from({ length: 17 }, (_, i) => ({ src: `/tmp/${i}.png` })),
	]) {
		assert.equal(decodeOne(gridPayload({ images })), undefined);
	}
	assert.ok(decodeOne(gridPayload({ images: [{ src: "/tmp/one.png" }] })));
	assert.ok(
		decodeOne(
			gridPayload({
				images: Array.from({ length: 16 }, (_, i) => ({
					src: `/tmp/${i}.png`,
				})),
			}),
		),
	);
	for (const item of [
		null,
		"img",
		[],
		42,
		{},
		{ label: "No source" },
		{ src: "/tmp/a.png", caption: "wrong key" },
		{ src: "/tmp/a.png", extra: true },
		{ src: "/tmp/a.png", label: undefined },
	]) {
		assert.equal(
			decodeOne(gridPayload({ images: [item] })),
			undefined,
			`item ${JSON.stringify(item)}`,
		);
	}
});

test("image_grid rejects unsafe, non-local or control-bearing src paths", () => {
	const badSrcs = [
		"",
		"   ",
		"relative.png",
		"./a.png",
		"../a.png",
		"https://example.test/a.png",
		"http://example.test/a.png",
		"file:///tmp/a.png",
		"data:image/png;base64,AAAA",
		"//server/share/a.png",
		"/tmp/../secret.png",
		"/..",
		"/tmp/a/../b.png",
		"/tmp/<script>.png",
		"/tmp/a>b.png",
		"/tmp/a\nb.png",
		"/tmp/a\tb.png",
		"/tmp/\u0000null.png",
		"/tmp/\u007f.png",
		"/tmp/\u0085.png",
		"/tmp/\u200bzwsp.png",
		"/tmp/\u200f.png",
		"/tmp/\u202eoverride.png",
		"/tmp/\u2066iso.png",
		"/tmp/\ufeffbom.png",
		"\uFEFF/tmp/leading-bom.png",
		"/tmp/trailing-bom.png\uFEFF",
		"/tmp/\ue000private-use.png",
		"/tmp/\uf8ffprivate-use-end.png",
		`/${"a".repeat(1024)}`,
	];
	for (const src of badSrcs) {
		assert.equal(
			decodeOne(gridPayload({ images: [{ src }] })),
			undefined,
			`src ${JSON.stringify(src)}`,
		);
	}
	const exact = `/${"a".repeat(1023)}`;
	assert.equal(
		decodeOne(gridPayload({ images: [{ src: `  ${exact}  ` }] }))?.value
			.images[0].src,
		exact,
	);
});

test("image_grid rejects blank, long or control-bearing labels", () => {
	for (const label of [
		"",
		"   ",
		"x".repeat(129),
		"line1\nline2",
		"tab\there",
		"return\rhere",
		"bell\u0007",
		"csi\u009b",
		123,
		null,
		true,
	]) {
		assert.equal(
			decodeOne(gridPayload({ images: [{ src: "/tmp/a.png", label }] })),
			undefined,
			`label ${JSON.stringify(label)}`,
		);
	}
	const units128 = "é".repeat(128);
	assert.equal(
		decodeOne(
			gridPayload({
				images: [{ src: "/tmp/a.png", label: ` ${units128} ` }],
			}),
		)?.value.images[0].label,
		units128,
	);
});

/* ------------------------------------------------------- span in readInlineUi */

const mdFallback = (title, alts) =>
	`**${title}**\n\n${alts.map(([alt, src]) => `![${alt}](<${src}>)`).join("\n\n")}`;

const F_MD = mdFallback("Before/after grid", [
	["FALLBACK_ALT_ONE", "/tmp/one.png"],
	["FALLBACK_ALT_TWO", "/tmp/two.png"],
]);
const SPAN_TEXT = `Intro prose stays.\n\n${F_MD}\n\nOutro prose stays.`;
const SPAN_OFFSET = "Intro prose stays.\n\n".length;
const gridSpanValue = gridPayload({
	title: "Before/after grid",
	images: [
		{ src: "/tmp/one.png", label: "One" },
		{ src: "/tmp/two.png", label: "Two" },
	],
});

test("readInlineUi validates span and keeps consumed-end non-overlap and memo stability", () => {
	const end = SPAN_OFFSET + F_MD.length;
	assert.equal(SPAN_TEXT[end], "\n");
	const overlay = readInlineUi(
		sidecarWidgets(SPAN_TEXT, [
			{ offset: SPAN_OFFSET, span: F_MD.length, payload: gridSpanValue },
		]),
		SPAN_TEXT,
	);
	assert.deepEqual(overlay?.widgets, [
		{
			offset: SPAN_OFFSET,
			value: decodeImageGrid(gridSpanValue, gridSpanValue.title),
			span: F_MD.length,
		},
	]);

	// Replay of identical widgets over longer prose keeps memoized widgets.
	const longer = `${SPAN_TEXT} More.`;
	const replayed = readInlineUi(
		sidecarWidgets(longer, [
			{ offset: SPAN_OFFSET, span: F_MD.length, payload: gridSpanValue },
		]),
		longer,
		overlay,
	);
	assert.strictEqual(replayed.widgets, overlay.widgets);

	// Undefined span stays a point placement without a `span` key.
	const point = readInlineUi(
		sidecarWidgets(SPAN_TEXT, [
			{
				offset: 0,
				payload: { type: "bar", title: "B", data: [["x", 1]] },
			},
		]),
		SPAN_TEXT,
	);
	assert.equal(point.widgets.length, 1);
	assert.equal(Object.hasOwn(point.widgets[0], "span"), false);

	// Non-overlap measures against consumed END (`offset + span`), not just
	// previous offset: a placement starting inside the replaced span is skipped
	// even though its own offset sits on a line boundary.
	const innerOffset = SPAN_OFFSET + "**Before/after grid**".length + 2;
	assert.equal(SPAN_TEXT[innerOffset - 1], "\n");
	const nonOverlap = readInlineUi(
		sidecarWidgets(SPAN_TEXT, [
			{ offset: SPAN_OFFSET, span: F_MD.length, payload: gridSpanValue },
			{
				offset: innerOffset,
				payload: { type: "bar", title: "Inside", data: [["x", 1]] },
			},
			{
				offset: end + 2,
				payload: { type: "bar", title: "After", data: [["y", 2]] },
			},
		]),
		SPAN_TEXT,
	);
	assert.deepEqual(
		nonOverlap.widgets.map((w) => w.value.title),
		["Before/after grid", "After"],
	);

	// Invalid spans skip their placement rather than degrading to point inserts
	// (which would paint the widget AND the fallback F underneath it).
	const badSpans = [
		-1,
		1.5,
		"10",
		Number.NaN,
		Number.POSITIVE_INFINITY,
		SPAN_TEXT.length - SPAN_OFFSET + 1,
		F_MD.length - 3,
	];
	for (const span of badSpans) {
		const alone = readInlineUi(
			sidecarWidgets(SPAN_TEXT, [
				{ offset: SPAN_OFFSET, span, payload: gridSpanValue },
			]),
			SPAN_TEXT,
		);
		assert.equal(alone, undefined, `alone span ${String(span)}`);

		const withFollowing = readInlineUi(
			sidecarWidgets(SPAN_TEXT, [
				{ offset: SPAN_OFFSET, span, payload: gridSpanValue },
				{
					offset: end + 2,
					payload: { type: "bar", title: "Following", data: [["x", 1]] },
				},
			]),
			SPAN_TEXT,
		);
		assert.deepEqual(
			withFollowing?.widgets.map((w) => w.value.title),
			["Following"],
			`span ${String(span)} skipped while following sibling survives`,
		);
	}

	// Span ending at EOF is a valid boundary.
	const eofText = `Only intro.\n\n${F_MD}`;
	const eofOffset = "Only intro.\n\n".length;
	const eofSpan = eofText.length - eofOffset;
	const eofOverlay = readInlineUi(
		sidecarWidgets(eofText, [
			{ offset: eofOffset, span: eofSpan, payload: gridSpanValue },
		]),
		eofText,
	);
	assert.equal(eofOverlay?.widgets[0]?.span, eofSpan);

	// Basis text mismatch is still refused outright.
	assert.equal(
		readInlineUi(
			sidecarWidgets(SPAN_TEXT, [
				{ offset: SPAN_OFFSET, span: F_MD.length, payload: gridSpanValue },
			]),
			"different text",
		),
		undefined,
	);
});

test("transcript reducer stores image_grid span placements", () => {
	const rowId = "grid-assistant-row";
	const message = {
		id: rowId,
		role: "assistant",
		content: [{ type: "text", text: SPAN_TEXT }],
	};
	const page = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [{ id: rowId, type: "message", ts: 1, payload: message }],
		has_more: false,
		cursor_missing: false,
		inline_ui: {
			version: 1,
			messages: {
				[rowId]: sidecarWidgets(SPAN_TEXT, [
					{
						offset: SPAN_OFFSET,
						span: F_MD.length,
						payload: gridSpanValue,
					},
				]),
			},
		},
	});
	assert.equal(page.records[0].inlineUi.widgets[0].span, F_MD.length);
	assert.equal(page.records[0].inlineUi.widgets[0].value.type, "image_grid");
});

/* -------------------------------------------------- placeMarkdownInserts unit */

const el = (tagName, start, end, children = []) => ({
	type: "element",
	tagName,
	position: { start: { offset: start }, end: { offset: end } },
	children,
});
const rootOf = (children) => ({ type: "root", children });
const summarizeChildren = (tree) =>
	tree.children.map((node) =>
		node.tagName === "lo-inline-widget"
			? `widget:${node.properties.index}`
			: (node.tagName ?? node.type),
	);

test("placeMarkdownInserts replaces spans exactly once and keeps point inserts identical", () => {
	const tree = rootOf([
		el("p", 0, 10),
		el("p", 14, 40),
		el("p", 42, 70),
		el("p", 72, 100),
		el("p", 104, 120),
	]);
	placeMarkdownInserts(tree, "x".repeat(120), [
		{ offset: 14, endOffset: 100, node: null },
	]);
	assert.deepEqual(summarizeChildren(tree), ["p", "widget:0", "p"]);

	// Two disjoint spans plus point inserts around a list.
	const twoSpans = rootOf([
		el("p", 0, 10),
		el("p", 14, 30),
		el("p", 34, 50),
		el("p", 54, 70),
		el("p", 74, 90),
	]);
	placeMarkdownInserts(twoSpans, "x".repeat(100), [
		{ offset: 0, endOffset: 10, node: null },
		{ offset: 14, endOffset: 50, node: null },
		{ offset: 54, endOffset: 90, node: null },
	]);
	assert.deepEqual(summarizeChildren(twoSpans), [
		"widget:0",
		"widget:1",
		"widget:2",
	]);

	const listTree = rootOf([
		el("ul", 0, 50, [el("li", 0, 20), el("li", 25, 50)]),
		el("p", 60, 100),
		el("p", 104, 110),
		el("p", 114, 130),
	]);
	placeMarkdownInserts(listTree, "x".repeat(200), [
		{ offset: 22, node: null },
		{ offset: 104, endOffset: 130, node: null },
	]);
	assert.deepEqual(summarizeChildren(listTree), [
		"ul",
		"widget:0",
		"ul",
		"p",
		"widget:1",
	]);

	// Point-only inserts (no endOffset, or endOffset <= offset) take the exact
	// legacy branch: identical AST output.
	const runPoint = (inserts) => {
		const t = rootOf([el("p", 0, 10), el("p", 14, 40)]);
		placeMarkdownInserts(t, "x".repeat(40), inserts);
		return t.children;
	};
	assert.deepEqual(
		runPoint([{ offset: 12, node: { a: 1 } }]),
		runPoint([{ offset: 12, endOffset: 12, node: { a: 1 } }]),
	);
	assert.deepEqual(
		runPoint([{ offset: 12, node: { a: 1 } }]),
		runPoint([{ offset: 12, endOffset: 5, node: { a: 1 } }]),
	);
});

/* ------------------------------------------ MarkdownRenderer + InlineUiHost */

test("MarkdownRenderer replaces image_grid fallback F once with surrounding prose intact", () => {
	const gridValue = decodeImageGrid(gridSpanValue, gridSpanValue.title);
	const inserts = [
		{
			offset: SPAN_OFFSET,
			endOffset: SPAN_OFFSET + F_MD.length,
			node: React.createElement(InlineUiHost, {
				value: gridValue,
				localImages: false,
			}),
		},
	];
	for (const streaming of [false, true]) {
		const markup = renderToStaticMarkup(
			React.createElement(MarkdownRenderer, {
				content: SPAN_TEXT,
				inserts,
				streaming,
				linkify: false,
				localImages: false,
			}),
		);
		assert.equal(markup.split('data-lo-inline-ui="image_grid"').length - 1, 1);
		assert.equal(markup.split("Before/after grid").length - 1, 1);
		assert.ok(!markup.includes("<strong>Before/after grid</strong>"));
		assert.ok(!markup.includes("FALLBACK_ALT_ONE"));
		assert.ok(!markup.includes("FALLBACK_ALT_TWO"));
		assert.ok(
			markup.indexOf("Intro prose stays.") <
				markup.indexOf('data-lo-inline-ui="image_grid"') &&
				markup.indexOf('data-lo-inline-ui="image_grid"') <
					markup.indexOf("Outro prose stays."),
			markup,
		);
	}
});

test("MarkdownRenderer handles span at document start/EOF, adjacent spans and sibling point widgets", () => {
	const f1 = mdFallback("Grid one title", [["F_ONE_ALT", "/tmp/g1.png"]]);
	const f2 = mdFallback("Grid two title", [["F_TWO_ALT", "/tmp/g2.png"]]);
	const twoText = `${f1}\n\nMiddle prose.\n\n${f2}\n\nTail prose.`;
	const o1 = 0;
	const o2 = twoText.indexOf(f2);
	assert.equal(twoText[o2 - 1], "\n");
	const g1 = decodeImageGrid(
		gridPayload({
			title: "Grid one title",
			images: [{ src: "/tmp/g1.png", label: "G1" }],
		}),
		"Grid one title",
	);
	const g2 = decodeImageGrid(
		gridPayload({
			title: "Grid two title",
			images: [{ src: "/tmp/g2.png", label: "G2" }],
		}),
		"Grid two title",
	);
	const bar = { type: "bar", title: "Between bar chart", data: [["N", 1]] };
	// Point insert between the two spans (after f1's consumed end, before Middle).
	const markup = renderToStaticMarkup(
		React.createElement(MarkdownRenderer, {
			content: twoText,
			inserts: [
				{
					offset: o1,
					endOffset: o1 + f1.length,
					node: React.createElement(InlineUiHost, {
						value: g1,
						localImages: false,
					}),
				},
				{
					offset: f1.length + 2,
					node: React.createElement(InlineUiHost, { value: bar }),
				},
				{
					offset: o2,
					endOffset: o2 + f2.length,
					node: React.createElement(InlineUiHost, {
						value: g2,
						localImages: false,
					}),
				},
			],
			linkify: false,
			localImages: false,
		}),
	);
	assert.equal(markup.split('data-lo-inline-ui="image_grid"').length - 1, 2);
	assert.equal(markup.split("Grid one title").length - 1, 1);
	assert.equal(markup.split("Grid two title").length - 1, 1);
	assert.ok(!markup.includes("F_ONE_ALT") && !markup.includes("F_TWO_ALT"));
	assert.ok(
		markup.indexOf("Grid one title") < markup.indexOf("Between bar chart") &&
			markup.indexOf("Between bar chart") < markup.indexOf("Middle prose.") &&
			markup.indexOf("Middle prose.") < markup.indexOf("Grid two title") &&
			markup.indexOf("Grid two title") < markup.indexOf("Tail prose."),
		markup,
	);

	// End-of-document span (endOffset === trimmed length).
	const endText = `Lead.\n\n${f1}`;
	const endOffset = "Lead.\n\n".length;
	const endMarkup = renderToStaticMarkup(
		React.createElement(MarkdownRenderer, {
			content: endText,
			inserts: [
				{
					offset: endOffset,
					endOffset: endText.length,
					node: React.createElement(InlineUiHost, {
						value: g1,
						localImages: false,
					}),
				},
			],
			linkify: false,
			localImages: false,
		}),
	);
	assert.equal(endMarkup.split("Grid one title").length - 1, 1);
	assert.ok(!endMarkup.includes("F_ONE_ALT") && endMarkup.includes("Lead."));
});

/* ------------------------------------------------------ jsdom grid mounting */

let readCounter = 0;
let failingPaths = new Set();
let totalReads = 0;

async function mountDom() {
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const originals = new Map();
	const matchMedia = (query) => ({
		matches: false,
		media: query,
		onchange: null,
		addListener() {},
		removeListener() {},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent: () => false,
	});
	const shims = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		NodeFilter: window.NodeFilter,
		HTMLInputElement: window.HTMLInputElement,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		MouseEvent: window.MouseEvent,
		KeyboardEvent: window.KeyboardEvent,
		requestAnimationFrame: window.requestAnimationFrame.bind(window),
		cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
		MutationObserver: window.MutationObserver,
		getComputedStyle: window.getComputedStyle.bind(window),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		localStorage: window.localStorage,
		sessionStorage: window.sessionStorage,
		IS_REACT_ACT_ENVIRONMENT: true,
		matchMedia,
	};
	for (const [key, value] of Object.entries(shims)) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: matchMedia,
	});
	window.HTMLElement.prototype.scrollIntoView ??= () => {};
	if (!window.HTMLElement.prototype.hasPointerCapture) {
		window.HTMLElement.prototype.hasPointerCapture = () => false;
		window.HTMLElement.prototype.setPointerCapture = () => {};
		window.HTMLElement.prototype.releasePointerCapture = () => {};
	}

	const originalCreate = URL.createObjectURL;
	const originalRevoke = URL.revokeObjectURL;
	URL.createObjectURL = () => `blob:inline-grid-test/${++readCounter}`;
	URL.revokeObjectURL = () => {};

	const previousApi = window.api;
	window.api = {
		...(window.api ?? {}),
		readFileBytes: async (filePath) => {
			totalReads += 1;
			if (failingPaths.has(filePath)) {
				return { success: false, code: "not-found", error: "File not found" };
			}
			return {
				success: true,
				data: new TextEncoder().encode(`PNG:${filePath}`),
			};
		},
	};

	const container = window.document.getElementById("root");
	const root = createRoot(container);
	const settle = async (landed = () => true, budget = 40) => {
		for (let tick = 0; tick < budget; tick += 1) {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await new Promise((resolve) =>
				window.requestAnimationFrame(() => resolve()),
			);
			if (landed()) return;
		}
	};
	return {
		window,
		document: window.document,
		settle,
		render: async (node) => {
			act(() => {
				root.render(node);
			});
			await act(async () => {});
		},
		click: async (target) => {
			assert.ok(target, "target to click must exist");
			act(() => {
				target.dispatchEvent(
					new window.MouseEvent("click", { bubbles: true, cancelable: true }),
				);
			});
			await act(async () => {});
		},
		pressKey: async (key) => {
			act(() => {
				window.document.dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key,
						bubbles: true,
						cancelable: true,
					}),
				);
			});
			await act(async () => {});
		},
		close: async () => {
			act(() => root.unmount());
			await act(async () => {});
			await new Promise((resolve) => setTimeout(resolve, 0));
			window.close();
			URL.createObjectURL = originalCreate;
			URL.revokeObjectURL = originalRevoke;
			if (previousApi === undefined) Reflect.deleteProperty(window, "api");
			else window.api = previousApi;
			for (const [key, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		},
	};
}

test("InlineImageGrid via InlineUiHost renders tiles, captions, basename, error tile and grouped lightbox paging", async () => {
	failingPaths = new Set(["/shots/missing-capture.png"]);
	const value = decodeImageGrid(
		{
			type: "image_grid",
			title: "Release visual check",
			columns: 2,
			images: [
				{ src: "/shots/desktop-before.png", label: "Before · Desktop" },
				{ src: "/shots/desktop-after.png", label: "After · Desktop" },
				{ src: "/shots/mobile-before.png", label: "Before · Mobile" },
				{ src: "/shots/mobile-after.png" },
				{ src: "~/Pictures/unnamed capture.png" },
				{ src: "/shots/missing-capture.png", label: "Missing capture" },
			],
		},
		"Release visual check",
	);
	const api = await mountDom();
	try {
		await api.render(
			React.createElement(InlineUiHost, { value, localImages: true }),
		);
		await api.settle(
			() =>
				api.document.querySelectorAll("figure[data-grid-tile] img").length ===
				5,
		);
		assert.ok(api.document.querySelector('[data-lo-inline-ui="image_grid"]'));
		const figures = [
			...api.document.querySelectorAll("figure[data-grid-tile]"),
		];
		assert.equal(figures.length, 6);
		const captions = figures.map(
			(f) => f.querySelector("figcaption").textContent,
		);
		assert.deepEqual(captions, [
			"Before · Desktop",
			"After · Desktop",
			"Before · Mobile",
			"mobile-after.png",
			"unnamed capture.png",
			"Missing capture",
		]);
		for (const f of figures) {
			assert.ok(f.querySelector("figcaption bdi"), "caption wrapped in bdi");
		}
		const grid = api.document.querySelector("[data-grid-columns]");
		assert.ok(grid.className.includes("@[240px]:grid-cols-2"));
		assert.ok(!grid.className.includes("@[560px]:grid-cols-3"));
		const imgs = figures.map((f) => f.querySelector("img"));
		for (let i = 0; i < 5; i++) {
			assert.ok(imgs[i], `image ${i} loaded`);
			assert.ok(imgs[i].getAttribute("src").startsWith("blob:"));
			assert.ok(imgs[i].className.includes("object-contain"));
		}
		const missingTile = figures[5];
		assert.equal(missingTile.querySelector("img"), null);
		assert.ok(missingTile.querySelector("[data-image-unavailable]"));
		assert.equal(
			missingTile.querySelector("figcaption").textContent,
			"Missing capture",
		);

		// Stable re-render must not refetch bytes.
		const readsAfterLoad = totalReads;
		await api.render(
			React.createElement(InlineUiHost, { value, localImages: true }),
		);
		await api.settle();
		assert.equal(totalReads, readsAfterLoad, "no refetch loop on re-render");

		// Click tile 3 (index 2): grouped lightbox opens at index 2 over all 6 items.
		const tile3Button = figures[2].querySelector("button");
		await api.click(tile3Button);
		await api.settle(() =>
			Boolean(api.document.querySelector("[role='dialog']")),
		);
		const dialog = api.document.querySelector("[role='dialog']");
		assert.ok(dialog, "lightbox opened");
		const viewerImg = () =>
			api.document.querySelector("[data-image-viewport] img");
		assert.ok(viewerImg());
		assert.equal(viewerImg().getAttribute("src"), imgs[2].getAttribute("src"));
		const captionBox = dialog.querySelector("[data-lightbox-caption]");
		assert.ok(captionBox.textContent.includes("Before · Mobile"));
		assert.ok(captionBox.textContent.includes("3"));
		assert.equal(dialog.querySelectorAll("[data-image-slot]").length, 6);

		// ArrowRight pages to item 4 (index 3).
		await api.pressKey("ArrowRight");
		assert.equal(viewerImg().getAttribute("src"), imgs[3].getAttribute("src"));
		assert.ok(captionBox.textContent.includes("mobile-after.png"));

		// Walk back through 0 and wrap to index 5 (the missing image), which draws
		// a fallback and still shows its label while remaining pageable.
		for (let step = 0; step < 4; step++) await api.pressKey("ArrowLeft");
		assert.ok(captionBox.textContent.includes("Missing capture"));
		assert.equal(viewerImg(), null);
		assert.equal(dialog.querySelectorAll("[data-image-slot]").length, 6);

		// Escape closes and restores focus to the tile that opened it.
		await api.pressKey("Escape");
		await api.settle(() => !api.document.querySelector("[role='dialog']"));
		assert.equal(api.document.querySelector("[role='dialog']"), null);
		assert.equal(api.document.activeElement, tile3Button);
	} finally {
		await api.close();
	}
});

test("InlineImageGrid honors columns variants and localImages=false avoids local disk reads", async () => {
	failingPaths = new Set();
	const api = await mountDom();
	try {
		const before = totalReads;
		const value = decodeImageGrid(
			gridPayload({
				title: "Peer grid",
				columns: 3,
				images: [
					{ src: "/peer/only/a.png", label: "Peer A" },
					{ src: "/peer/only/b.png" },
				],
			}),
			"Peer grid",
		);
		await api.render(
			React.createElement(InlineImageGrid, { value, localImages: false }),
		);
		await api.settle();
		assert.equal(totalReads, before, "no local IPC read for non-local session");
		const figures = api.document.querySelectorAll("figure[data-grid-tile]");
		assert.equal(figures.length, 2);
		assert.ok(
			api.document
				.querySelector("[data-grid-columns]")
				.className.includes("@[560px]:grid-cols-3"),
		);
		for (const figure of figures) {
			assert.ok(figure.querySelector("[data-image-unavailable]"));
			assert.equal(figure.querySelector("img"), null);
		}
		assert.equal(figures[0].querySelector("figcaption").textContent, "Peer A");
		assert.equal(figures[1].querySelector("figcaption").textContent, "b.png");
	} finally {
		await api.close();
	}
});
