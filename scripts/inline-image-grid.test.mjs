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
 * deterministic in-memory URLs without a browser decoder. A tile's decode
 * failure is dispatched explicitly; read failures come from the stub and
 * remote and pending placements must never invoke that stub.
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
	readInlineUi(
		sidecarWidgets(basis, [{ offset: 0, span: basis.length, payload }]),
		basis,
	)?.widgets[0];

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
		"/tmp/\u00adsoft-hyphen.png",
		"/tmp/\u061c-arabic-mark.png",
		"/tmp/\u180e-mongolian.png",
		"/tmp/\ufff9-interlinear.png",
		"/tmp/\u{F0000}-supplementary-pua.png",
		"/tmp/lone-high-\uD800.png",
		"/tmp/lone-low-\uDC00.png",
		"/tmp/noncharacter-\u{10FFFF}.png",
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

test("image_grid accepts emoji and astral filenames by code-point category and UTF-16 length", () => {
	// Regression M1: charCodeAt() loops rejected emoji halves (0xD800-0xDFFF),
	// dropping grids core's Python validator emits for category So/Lo filenames.
	const goodSrcs = [
		"/tmp/chart-📊.png",
		"~/shots/before 🚀.png",
		"/tmp/𠀀-cjk-ext-b.png",
		`/tmp/${"📊".repeat(200)}.png`,
	];
	for (const src of goodSrcs) {
		assert.equal(
			decodeOne(gridPayload({ images: [{ src }] }))?.value.images[0].src,
			src,
			`expected accepted src ${JSON.stringify(src.slice(0, 60))}`,
		);
	}
	// Length cap counts UTF-16 code units (matching Python _utf16_length): one
	// rocket is 2 units, so 1 slash + 511 rockets + 1 'a' = 1024 units passes,
	// while 1 slash + 512 rockets = 1025 units fails.
	const units1024 = `/${"🚀".repeat(511)}a`;
	assert.equal(units1024.length, 1024);
	assert.equal(
		decodeOne(gridPayload({ images: [{ src: units1024 }] }))?.value.images[0]
			.src,
		units1024,
	);
	const units1025 = `/${"🚀".repeat(512)}`;
	assert.equal(units1025.length, 1025);
	assert.equal(
		decodeOne(gridPayload({ images: [{ src: units1025 }] })),
		undefined,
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

const renderWithOverlay = (text, overlay) => {
	const widgets = overlay?.widgets ?? [];
	const inserts = widgets.map((w) => ({
		offset: w.offset,
		...(w.span !== undefined ? { endOffset: w.offset + w.span } : {}),
		node: React.createElement(InlineUiHost, {
			value: w.value,
			localImages: false,
		}),
	}));
	return renderToStaticMarkup(
		React.createElement(MarkdownRenderer, {
			content: text,
			inserts,
			linkify: false,
			localImages: false,
		}),
	);
};

test("readInlineUi rejects image_grid with omitted or zero span so fallback F and prose survive", () => {
	const barAfter = {
		offset: SPAN_OFFSET + F_MD.length + 2,
		payload: { type: "bar", title: "Sibling bar", data: [["x", 1]] },
	};
	const blankLineOffset = SPAN_OFFSET - 1; // text[offset - 1] and text[end] are '\n'
	assert.equal(SPAN_TEXT[blankLineOffset - 1], "\n");
	assert.equal(SPAN_TEXT[blankLineOffset], "\n");

	for (const badGrid of [
		{ offset: SPAN_OFFSET, payload: gridSpanValue },
		{ offset: SPAN_OFFSET, span: 0, payload: gridSpanValue },
		{ offset: blankLineOffset, span: 0, payload: gridSpanValue },
	]) {
		const alone = readInlineUi(sidecarWidgets(SPAN_TEXT, [badGrid]), SPAN_TEXT);
		assert.equal(alone, undefined, `alone ${JSON.stringify(badGrid)}`);
		const aloneHtml = renderWithOverlay(SPAN_TEXT, alone);
		assert.equal(
			aloneHtml.split('data-lo-inline-ui="image_grid"').length - 1,
			0,
		);
		assert.ok(aloneHtml.includes("FALLBACK_ALT_ONE"));
		assert.ok(aloneHtml.includes("<strong>Before/after grid</strong>"));
		assert.ok(aloneHtml.includes("Intro prose stays."));
		assert.ok(aloneHtml.includes("Outro prose stays."));

		const withSibling = readInlineUi(
			sidecarWidgets(SPAN_TEXT, [badGrid, barAfter]),
			SPAN_TEXT,
		);
		assert.deepEqual(
			withSibling?.widgets.map((w) => w.value.title),
			["Sibling bar"],
		);
		const siblingHtml = renderWithOverlay(SPAN_TEXT, withSibling);
		assert.equal(
			siblingHtml.split('data-lo-inline-ui="image_grid"').length - 1,
			0,
		);
		assert.equal(siblingHtml.split('data-lo-inline-ui="bar"').length - 1, 1);
		assert.ok(siblingHtml.includes("FALLBACK_ALT_ONE"));
		assert.ok(siblingHtml.includes("FALLBACK_ALT_TWO"));
		assert.ok(siblingHtml.includes("Intro prose stays."));
		assert.ok(siblingHtml.includes("Outro prose stays."));
	}
});

test("readInlineUi rejects forged span on non-grid widgets so prose is never deleted", () => {
	const end = SPAN_OFFSET + F_MD.length;
	const forgedBar = {
		offset: 0,
		span: end,
		payload: { type: "bar", title: "Forged span bar", data: [["x", 1]] },
	};
	const alone = readInlineUi(sidecarWidgets(SPAN_TEXT, [forgedBar]), SPAN_TEXT);
	assert.equal(alone, undefined);
	const aloneHtml = renderWithOverlay(SPAN_TEXT, alone);
	assert.equal(aloneHtml.split('data-lo-inline-ui="bar"').length - 1, 0);
	assert.ok(aloneHtml.includes("Intro prose stays."));
	assert.ok(aloneHtml.includes("FALLBACK_ALT_ONE"));
	assert.ok(aloneHtml.includes("Outro prose stays."));

	const withValidPoint = readInlineUi(
		sidecarWidgets(SPAN_TEXT, [
			forgedBar,
			{
				offset: end + 2,
				payload: { type: "bar", title: "Legit point bar", data: [["y", 2]] },
			},
		]),
		SPAN_TEXT,
	);
	assert.deepEqual(
		withValidPoint?.widgets.map((w) => w.value.title),
		["Legit point bar"],
	);
	const html = renderWithOverlay(SPAN_TEXT, withValidPoint);
	assert.ok(!html.includes("Forged span bar"));
	assert.ok(html.includes("Legit point bar"));
	assert.ok(html.includes("Intro prose stays."));
	assert.ok(html.includes("FALLBACK_ALT_ONE"));
	assert.ok(html.includes("Outro prose stays."));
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

test("a rendered image_grid overlay survives repaints that omit the row envelope", () => {
	const rowId = "grid-assistant-row";
	const message = {
		id: rowId,
		role: "assistant",
		content: [{ type: "text", text: SPAN_TEXT }],
	};
	const seed = {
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
	};
	const seeded = applyHistoryPage(EMPTY_TRANSCRIPT, seed);
	const overlay = seeded.records[0].inlineUi;
	assert.equal(overlay.widgets[0].value.type, "image_grid");
	assert.strictEqual(readInlineUi(undefined, SPAN_TEXT, overlay), overlay);
	assert.equal(readInlineUi(null, SPAN_TEXT, overlay), undefined);

	// A repaint page with the same row text but no envelope keeps the grid.
	const { inline_ui: _omitted, ...withoutEnvelope } = seed;
	const repainted = applyHistoryPage(seeded, withoutEnvelope);
	assert.strictEqual(repainted.records[0].inlineUi, overlay);
	assert.equal(repainted.records[0].inlineUi.widgets[0].span, F_MD.length);

	// The explicit null tombstone is the removal, and changed text cannot keep
	// offsets validated against the old basis.
	assert.equal(
		applyHistoryPage(seeded, {
			...withoutEnvelope,
			inline_ui: { version: 1, messages: { [rowId]: null } },
		}).records[0].inlineUi,
		undefined,
	);
	assert.equal(
		readInlineUi(undefined, `${SPAN_TEXT} changed`, overlay),
		undefined,
	);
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

	// Reviewer Minor 2: a span inside a blockquote matches no top-level block.
	// It must be OMITTED (never appended at document end above intact basis
	// blocks), while an unemitted POINT insert after the last block start still
	// emits at document end.
	const blockquoteTree = rootOf([
		el("blockquote", 0, 28, [el("p", 2, 14), el("p", 16, 28)]),
		el("p", 30, 47),
	]);
	placeMarkdownInserts(blockquoteTree, "x".repeat(47), [
		{ offset: 2, endOffset: 28, node: null },
		{ offset: 47, node: null },
	]);
	assert.deepEqual(summarizeChildren(blockquoteTree), [
		"blockquote",
		"p",
		"widget:1",
	]);
	assert.equal(blockquoteTree.children[0].children.length, 2);
});

test("MarkdownRenderer leaves basis Markdown intact when a span matches no top-level block", () => {
	const quoteText = "> Quoted alpha\n> Quoted beta\n\nTail prose stays.";
	const gridValue = decodeImageGrid(gridSpanValue, gridSpanValue.title);
	// Span covers lines inside the blockquote but starts after its opening '>':
	// the top-level blockquote [0, 28) is not contained in [2, 28).
	const spanEnd = "> Quoted alpha\n> Quoted beta".length;
	assert.equal(spanEnd, 28);
	const markup = renderToStaticMarkup(
		React.createElement(MarkdownRenderer, {
			content: quoteText,
			inserts: [
				{
					offset: 2,
					endOffset: spanEnd,
					node: React.createElement(InlineUiHost, {
						value: gridValue,
						localImages: false,
					}),
				},
				{
					offset: quoteText.length,
					node: React.createElement(
						"div",
						{ "data-point-tail-marker": "yes" },
						"Point tail widget",
					),
				},
			],
			linkify: false,
			localImages: false,
		}),
	);
	assert.ok(markup.includes("Quoted alpha"), markup);
	assert.ok(markup.includes("Quoted beta"), markup);
	assert.ok(markup.includes("Tail prose stays."), markup);
	assert.ok(markup.includes("<blockquote"), markup);
	assert.equal(markup.split('data-lo-inline-ui="image_grid"').length - 1, 0);
	assert.ok(markup.includes('data-point-tail-marker="yes"'));
	assert.ok(
		markup.indexOf("Tail prose stays.") <
			markup.indexOf('data-point-tail-marker="yes"'),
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
let failingCodes = new Map();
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
			if (failingPaths.has(filePath) || failingCodes.has(filePath)) {
				const code = failingCodes.get(filePath) ?? "not-found";
				return { success: false, code, error: `read failed: ${code}` };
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

test("InlineImageGrid via InlineUiHost renders tiles, non-button unavailable wells and honest grouped lightbox", async () => {
	failingPaths = new Set(["/shots/missing-capture.png"]);
	failingCodes = new Map([["/shots/huge-too-large.png", "too-large"]]);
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
				{ src: "/shots/huge-too-large.png", label: "Huge capture" },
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
		const section = api.document.querySelector(
			'[data-lo-inline-ui="image_grid"]',
		);
		assert.ok(section);
		// Reviewer Minor 3: grid title is bidi-isolated.
		assert.equal(
			section.firstElementChild.querySelector("bdi")?.textContent,
			"Release visual check",
		);
		const figures = [...section.querySelectorAll("figure[data-grid-tile]")];
		assert.equal(figures.length, 7);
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
			"Huge capture",
		]);
		for (const f of figures) {
			assert.ok(f.querySelector("figcaption bdi"), "caption wrapped in bdi");
		}
		const grid = section.querySelector("[data-grid-columns]");
		assert.ok(grid.className.includes("@[240px]:grid-cols-2"));
		assert.ok(!grid.className.includes("@[560px]"));
		const imgs = figures.map((f) => f.querySelector("img"));
		for (let i = 0; i < 5; i++) {
			assert.ok(imgs[i], `image ${i} loaded`);
			assert.ok(imgs[i].getAttribute("src").startsWith("blob:"));
			assert.ok(imgs[i].className.includes("object-contain"));
			const tileButton = figures[i].querySelector("button");
			assert.ok(tileButton, `tile ${i} is a button`);
			assert.ok(tileButton.classList.contains("rounded-sm"));
			assert.ok(!tileButton.classList.contains("rounded-md"));
			const well = imgs[i].parentElement;
			assert.ok(well.classList.contains("rounded-sm"));
			assert.ok(!well.classList.contains("rounded-md"));
			assert.ok(well.classList.contains("overflow-hidden"));
		}

		// D2/D4: unavailable tiles are non-button wells (no tab stop, no click
		// action, default cursor) with caption and reason below/intact.
		for (const [idx, expectedReason] of [
			[5, "File no longer exists"],
			[6, "Too large to preview"],
		]) {
			const tile = figures[idx];
			assert.equal(tile.getAttribute("data-state"), "unavailable");
			assert.equal(tile.querySelector("img"), null);
			assert.equal(tile.querySelector("button"), null, `tile ${idx} no button`);
			const well = tile.querySelector(
				"[data-image-unavailable]",
			)?.parentElement;
			assert.ok(well, `tile ${idx} unavailable well`);
			assert.equal(well.tagName, "DIV");
			assert.ok(well.className.includes("cursor-default"));
			assert.ok(well.classList.contains("rounded-sm"));
			assert.ok(!well.classList.contains("rounded-md"));
			assert.ok(tile.textContent.includes(expectedReason), tile.textContent);
			assert.ok(tile.querySelector("[data-image-unavailable] .line-clamp-2"));
			await api.click(well);
			assert.equal(
				api.document.querySelector("[role='dialog']"),
				null,
				`clicking unavailable tile ${idx} never opens lightbox`,
			);
		}

		// Stable re-render must not refetch bytes.
		const readsAfterLoad = totalReads;
		await api.render(
			React.createElement(InlineUiHost, { value, localImages: true }),
		);
		await api.settle();
		assert.equal(totalReads, readsAfterLoad, "no refetch loop on re-render");

		// Click tile 3 (index 2): grouped lightbox opens at index 2 over all 7 items.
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
		assert.ok(captionBox);
		assert.ok(captionBox.textContent.includes("Before · Mobile"));
		assert.ok(captionBox.textContent.includes("3"));
		// D1: single compact row with single-line truncated caption.
		assert.ok(captionBox.className.includes("flex"));
		assert.ok(captionBox.className.includes("items-center"));
		assert.ok(captionBox.className.includes("py-1"));
		const capBdi = captionBox.querySelector("bdi");
		assert.ok(capBdi?.className.includes("truncate"));
		assert.equal(capBdi.textContent, "Before · Mobile");
		// D6: filmstrip ul carries list role and accessible count label.
		const strip = dialog.querySelector("ul[role='list']");
		assert.ok(strip);
		assert.ok(strip.getAttribute("aria-label")?.includes("7"));
		assert.equal(dialog.querySelectorAll("[data-image-slot]").length, 7);

		// ArrowRight pages to item 4 (index 3).
		await api.pressKey("ArrowRight");
		assert.equal(viewerImg().getAttribute("src"), imgs[3].getAttribute("src"));
		assert.ok(captionBox.textContent.includes("mobile-after.png"));

		// Walk back through 0 to index 5 (missing image): fallback is honest
		// (never claims "moved, renamed, or deleted") and surfaces the real reason.
		for (let step = 0; step < 5; step++) await api.pressKey("ArrowLeft");
		assert.ok(captionBox.textContent.includes("Missing capture"));
		assert.equal(viewerImg(), null);
		assert.ok(!dialog.textContent.includes("moved, renamed, or deleted"));
		assert.ok(dialog.textContent.includes("File no longer exists"));

		// Page forward to index 6 (too-large image): reason names size cap, not deletion.
		await api.pressKey("ArrowRight");
		assert.ok(captionBox.textContent.includes("Huge capture"));
		assert.equal(viewerImg(), null);
		assert.ok(!dialog.textContent.includes("moved, renamed, or deleted"));
		assert.ok(dialog.textContent.includes("Too large to preview"));
		assert.equal(dialog.querySelectorAll("[data-image-slot]").length, 7);

		// Escape closes and restores focus to the tile that opened it.
		await api.pressKey("Escape");
		await api.settle(() => !api.document.querySelector("[role='dialog']"));
		assert.equal(api.document.querySelector("[role='dialog']"), null);
		assert.equal(api.document.activeElement, tile3Button);
	} finally {
		await api.close();
		failingPaths = new Set();
		failingCodes = new Map();
	}
});

test("InlineImageGrid 1-image lightbox omits position caption card and columns step monotonically", async () => {
	failingPaths = new Set();
	failingCodes = new Map();
	const api = await mountDom();
	try {
		const value = decodeImageGrid(
			gridPayload({
				title: "Single chart 📊",
				columns: 4,
				images: [{ src: "/tmp/chart-📊.png", label: "Only capture" }],
			}),
			"Single chart 📊",
		);
		assert.ok(value, "astral emoji src decodes");
		await api.render(React.createElement(InlineImageGrid, { value }));
		await api.settle(
			() =>
				api.document.querySelectorAll("figure[data-grid-tile] img").length ===
				1,
		);
		const colsClass = api.document.querySelector(
			"[data-grid-columns]",
		).className;
		for (const cls of [
			"grid-cols-1",
			"@[240px]:grid-cols-2",
			"@[480px]:grid-cols-3",
			"@[760px]:grid-cols-4",
		]) {
			assert.ok(colsClass.includes(cls), `missing ${cls} in ${colsClass}`);
		}
		assert.ok(!colsClass.includes("@[560px]"));

		const button = api.document.querySelector("figure[data-grid-tile] button");
		await api.click(button);
		await api.settle(() =>
			Boolean(api.document.querySelector("[role='dialog']")),
		);
		const dialog = api.document.querySelector("[role='dialog']");
		assert.ok(dialog);
		assert.ok(api.document.querySelector("[data-image-viewport] img"));
		// D1: no "Image 1 of 1" caption card for a single image; DialogTitle carries name.
		assert.equal(dialog.querySelector("[data-lightbox-caption]"), null);
		assert.ok(!dialog.textContent.includes("Image 1 of 1"));
		assert.equal(dialog.querySelectorAll("[data-image-slot]").length, 0);
		assert.ok(dialog.textContent.includes("Only capture"));
	} finally {
		await api.close();
	}
});

test("an unresolved placement stops pulsing without a read and still accepts late local proof", async (t) => {
	const api = await mountDom();
	const value = gridPayload({ columns: 1 });
	const before = totalReads;
	const render = (localImages) =>
		api.render(React.createElement(InlineUiHost, { value, localImages }));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		await render(null);
		assert.ok(
			api.document.querySelector('[data-state="loading"] button:disabled'),
		);
		await act(async () => t.mock.timers.tick(60_000));
		assert.ok(api.document.querySelector("[data-image-unavailable]"));
		assert.equal(totalReads, before);
		await render(true);
		assert.ok(api.document.querySelector("[data-grid-tile] img"));
		assert.equal(totalReads, before + 1);
	} finally {
		t.mock.timers.reset();
		await api.close();
	}
});

test("a grid retries interrupted IPC once, but not refusals or a departed local placement", async () => {
	const api = await mountDom();
	const reads = new Map();
	const frames = new Map();
	const request = globalThis.requestAnimationFrame;
	const cancel = globalThis.cancelAnimationFrame;
	let seq = 0;
	globalThis.requestAnimationFrame = (callback) => {
		frames.set(++seq, callback);
		return seq;
	};
	globalThis.cancelAnimationFrame = (id) => frames.delete(id);
	try {
		const paths = ["/good.png", "/offline.png", "/denied.png", "/missing.png"];
		api.window.api.readFileBytes = async (path) => {
			reads.set(path, (reads.get(path) ?? 0) + 1);
			if (path === paths[2] || path === paths[3]) {
				return {
					success: false,
					code: path === paths[2] ? "unreadable" : "not-found",
					error: "refused",
				};
			}
			if (path !== paths[0] || reads.get(path) === 1)
				throw new Error("interrupted");
			return { success: true, data: new Uint8Array([1]) };
		};
		const value = gridPayload({
			columns: 2,
			images: paths.map((src) => ({ src })),
		});
		const render = (localImages) =>
			api.render(React.createElement(InlineUiHost, { value, localImages }));
		const states = () =>
			Array.from(
				api.document.querySelectorAll("[data-grid-tile]"),
				(node) => node.dataset.state,
			);
		await render(true);
		assert.deepEqual(states(), [
			"loading",
			"loading",
			"unavailable",
			"unavailable",
		]);
		await act(async () => {
			for (const callback of frames.values()) callback();
			frames.clear();
		});
		assert.deepEqual(states(), [
			"image",
			"unavailable",
			"unavailable",
			"unavailable",
		]);
		assert.deepEqual(
			paths.map((p) => reads.get(p)),
			[2, 2, 1, 1],
		);
		await render(null);
		await render(true);
		assert.ok(frames.size > 0);
		await render(false);
		assert.equal(frames.size, 0, "losing placement cancels the retry");
	} finally {
		globalThis.requestAnimationFrame = request;
		globalThis.cancelAnimationFrame = cancel;
		await api.close();
	}
});

test("a lost decode gets a fresh URL without rereading its sibling, then stops", async () => {
	const api = await mountDom();
	const before = totalReads;
	const value = gridPayload({
		columns: 2,
		images: [{ src: "/a.png" }, { src: "/b.png" }],
	});
	try {
		await api.render(React.createElement(InlineImageGrid, { value }));
		const first = () => api.document.querySelector('[data-grid-tile="0"] img');
		const second = () => api.document.querySelector('[data-grid-tile="1"] img');
		const original = first().src;
		const sibling = second();
		const lose = () =>
			act(async () => {
				first().dispatchEvent(new api.window.Event("error"));
			});
		await lose();
		assert.equal(api.document.querySelector("[data-image-unavailable]"), null);
		await act(async () => {
			await new Promise((resolve) => api.window.requestAnimationFrame(resolve));
		});
		assert.notEqual(first().src, original);
		await lose();
		assert.ok(api.document.querySelector("[data-image-unavailable]"));
		assert.equal(second(), sibling);
		assert.equal(totalReads - before, 3);
	} finally {
		await api.close();
	}
});

test("InlineImageGrid honors columns variants and localImages=false avoids local disk reads", async () => {
	failingPaths = new Set();
	failingCodes = new Map();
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
		const colsClass = api.document.querySelector(
			"[data-grid-columns]",
		).className;
		assert.ok(colsClass.includes("@[480px]:grid-cols-3"));
		assert.ok(!colsClass.includes("@[560px]"));
		for (const figure of figures) {
			// D2: remote unavailable tiles are also non-button wells.
			assert.equal(figure.getAttribute("data-state"), "unavailable");
			assert.equal(figure.querySelector("button"), null);
			assert.ok(figure.querySelector("[data-image-unavailable]"));
			const remoteWell = figure.querySelector(
				"[data-image-unavailable]",
			).parentElement;
			assert.ok(remoteWell.classList.contains("rounded-sm"));
			assert.ok(!remoteWell.classList.contains("rounded-md"));
			assert.equal(figure.querySelector("img"), null);
			assert.ok(figure.textContent.includes("Could not be read"));
		}
		assert.equal(figures[0].querySelector("figcaption").textContent, "Peer A");
		assert.equal(figures[1].querySelector("figcaption").textContent, "b.png");
		await api.click(figures[0].querySelector("[data-image-unavailable]"));
		assert.equal(api.document.querySelector("[role='dialog']"), null);
	} finally {
		await api.close();
	}
});
