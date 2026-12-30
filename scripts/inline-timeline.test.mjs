/**
 * `timeline` inline UI: closed decoder parity, `span` placement semantics,
 * Markdown fallback `F` replacement, wide/narrow rendering, keyboard/pager/
 * highlight behaviour and pure scroll geometry.
 *
 * Run under the guarded runner (never bare `node --test`):
 *   node scripts/run-desktop-tests.mjs --test-concurrency=1 scripts/inline-timeline.test.mjs
 *
 * ISOLATION. Everything runs in jsdom against bundled source with React kept
 * external. `scripts/fixtures/inline-timeline.projection.json` is the real
 * `project_inline_ui` output from core (`local_operator/session/inline_ui_text.py`,
 * `source_version=1`, `capabilities={INLINE_UI_V1}` and additionally
 * `INLINE_UI_IMAGE_GRID_V1` for `mixed_all_caps`; `text` asserted byte-identical
 * with `capabilities=frozenset()`). Never hand-edit spans in it.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = join(ROOT, "node_modules", ".cache", "inline-timeline");
const BUNDLE_PATH = join(CACHE, `inline-timeline-${process.pid}.mjs`);
const BARE_SPECIFIER_RE = /^[^./]/;
const EXTERNAL_REACT_RE = /^(react|react-dom)(\/.*)?$/;
const WS_RE = /\s+/;
const PHYSICAL_EDGE_CLASS_RE =
	/^(pl|pr|ml|mr|left-|right-|space-x|flex-row-reverse)/;

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = dom;

let reducedMotion = false;
const scrollIntoViewCalls = [];
let copiedText = null;

// jsdom lays nothing out: the measured width comes from the enclosing fixture.
// Pin the local zone before the first render; the app caches date formatters.
process.env.TZ = "America/Toronto";
Object.defineProperty(window.HTMLElement.prototype, "clientWidth", {
	configurable: true,
	get() {
		const sized = this.closest?.("[data-width]");
		return sized ? Number(sized.getAttribute("data-width")) : 0;
	},
});
Object.defineProperty(window.HTMLElement.prototype, "scrollTo", {
	configurable: true,
	writable: true,
	value(optionsOrX, y) {
		const opts =
			typeof optionsOrX === "object" && optionsOrX !== null
				? optionsOrX
				: { left: optionsOrX, top: y };
		if (typeof opts.left === "number") this.scrollLeft = opts.left;
		this.__scrollCalls ??= [];
		this.__scrollCalls.push({
			left: opts.left ?? 0,
			behavior: opts.behavior ?? "auto",
		});
		this.dispatchEvent(new window.Event("scroll"));
	},
});
window.Element.prototype.scrollIntoView = function scrollIntoViewSpy(options) {
	scrollIntoViewCalls.push(options ?? true);
};
window.matchMedia = (query) => ({
	get matches() {
		return query.includes("prefers-reduced-motion") ? reducedMotion : false;
	},
	media: query,
	onchange: null,
	addEventListener() {},
	removeEventListener() {},
	addListener() {},
	removeListener() {},
	dispatchEvent() {
		return false;
	},
});
window.HTMLCanvasElement.prototype.getContext = () => null;
Object.defineProperty(window.navigator, "clipboard", {
	configurable: true,
	value: {
		writeText: async (text) => {
			copiedText = text;
		},
	},
});

const shims = {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (cb) => setTimeout(cb, 0),
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
};
for (const key of [
	"Element",
	"Node",
	"HTMLElement",
	"HTMLButtonElement",
	"HTMLDivElement",
	"SVGElement",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"PointerEvent",
	"WheelEvent",
	"Event",
	"CustomEvent",
	"MutationObserver",
]) {
	if (key in window) shims[key] = window[key];
}
const originals = new Map();
for (const [key, value] of Object.entries(shims)) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}

const bundle = await build({
	stdin: {
		contents: [
			'export { readInlineUi, decodeTimeline } from "./src/renderer/src/features/chat/canonical/inline-ui-parts";',
			'export { InlineUiHost } from "./src/renderer/src/features/chat/canonical/inline-ui-host";',
			'export { parseReplies } from "./src/renderer/src/features/chat/utils/reply-utils";',
			'export { InlineTimeline, timelineLayout, firstHighlightedEventIndex, timelineHighlightLabels, TIMELINE_WIDE_MIN_WIDTH } from "./src/renderer/src/features/chat/canonical/inline-timeline";',
			'export { timelinePresentation } from "./src/renderer/src/features/chat/canonical/inline-timeline-date";',
			'export { MarkdownRenderer } from "./src/renderer/src/features/chat/components/markdown-renderer";',
			'export { setLocale } from "./src/renderer/src/shared/i18n";',
			'export { tableToMarkdown } from "./src/renderer/src/features/chat/canonical/inline-ui-export";',
			'export { createElement, act } from "react";',
			'export { createRoot } from "react-dom/client";',
		].join("\n"),
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import", "module", "default"],
	jsx: "automatic",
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
	parseReplies,
	decodeTimeline,
	InlineUiHost,
	InlineTimeline,
	timelineLayout,
	timelinePresentation,
	firstHighlightedEventIndex,
	timelineHighlightLabels,
	TIMELINE_WIDE_MIN_WIDTH,
	MarkdownRenderer,
	setLocale,
	createElement: h,
	createRoot,
} = lib;
const { renderToStaticMarkup } = await import("react-dom/server");
setLocale("en");

const mountedRoots = [];
after(async () => {
	for (const root of mountedRoots) await act(async () => root.unmount());
	rmSync(BUNDLE_PATH, { force: true });
	window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

const FIXTURES = JSON.parse(
	readFileSync(
		join(ROOT, "scripts/fixtures/inline-timeline.projection.json"),
		"utf8",
	),
);

const sidecar = (basis, widgets) => ({ version: 1, text: basis, widgets });

/** Decode through the real production `readInlineUi` -> `decode` path. */
const decodeViaRead = (payload) => {
	const basis = "\n\nx\n\n";
	const res = readInlineUi(
		sidecar(basis, [{ offset: 0, span: basis.length, payload }]),
		basis,
	);
	return res?.widgets[0]?.value ?? null;
};

const basePayload = (overrides = {}) => ({
	type: "timeline",
	title: "Factory reform",
	events: [
		{ date: "1802", label: "First Act", description: "Unenforced on paper" },
		{
			date: "1833",
			label: "Factory Act + inspectors",
			description: "Inspectors",
		},
		{ date: "1847", label: "Ten Hours Act" },
	],
	...overrides,
});

/* --------------------------------------------------------------- decoder */

test("decode normalizes trims, omits blank description/highlight, and fixes key order", () => {
	const out = decodeViaRead({
		type: "timeline",
		title: "  Workers' rights  ",
		events: [
			{ date: " 1802 ", label: " First Act ", description: "  Capped hours  " },
			{ date: "1833", label: "Inspectors", description: "   \n\t " },
			{ date: "1847", label: "Ten Hours" },
		],
		highlight: [" Inspectors ", "Ten Hours", " Inspectors "],
	});
	assert.ok(out);
	assert.equal(
		JSON.stringify(Object.keys(out)),
		JSON.stringify(["type", "title", "events", "highlight"]),
	);
	assert.equal(
		JSON.stringify(out),
		JSON.stringify({
			type: "timeline",
			title: "Workers' rights",
			events: [
				{ date: "1802", label: "First Act", description: "Capped hours" },
				{ date: "1833", label: "Inspectors" },
				{ date: "1847", label: "Ten Hours" },
			],
			highlight: ["Inspectors", "Ten Hours", "Inspectors"],
		}),
	);
	assert.deepEqual(Object.keys(out.events[1]), ["date", "label"]);

	const noHighlight = decodeViaRead(basePayload());
	assert.ok(noHighlight);
	assert.equal("highlight" in noHighlight, false);
	assert.deepEqual(Object.keys(noHighlight), ["type", "title", "events"]);
	assert.deepEqual(Object.keys(noHighlight.events[2]), ["date", "label"]);
});

test("decode enforces closed keys on top level and events", () => {
	for (const extra of [
		"unit",
		"caption",
		"columns",
		"rowLabels",
		"data",
		"mode",
	]) {
		assert.equal(decodeViaRead(basePayload({ [extra]: "x" })), null, extra);
	}
	for (const extra of ["id", "time", "year", "caption", "highlighted"]) {
		assert.equal(
			decodeViaRead(
				basePayload({
					events: [{ date: "1802", label: "Act", [extra]: "x" }],
				}),
			),
			null,
			extra,
		);
	}
	assert.equal(
		decodeTimeline({ ...basePayload(), caption: 1 }, basePayload().title),
		null,
	);
});

test("decode enforces highlight 1..8 entries with TRIMMED length 1..64", () => {
	assert.equal(decodeViaRead(basePayload({ highlight: [] })), null);
	assert.equal(
		decodeViaRead(
			basePayload({ highlight: Array.from({ length: 9 }, (_, i) => `e${i}`) }),
		),
		null,
	);
	assert.ok(
		decodeViaRead(
			basePayload({ highlight: Array.from({ length: 8 }, (_, i) => `e${i}`) }),
		),
	);
	const padded64 = ` ${"x".repeat(64)} `;
	const ok = decodeViaRead(basePayload({ highlight: [padded64] }));
	assert.deepEqual(ok?.highlight, ["x".repeat(64)]);
	for (const bad of [
		["x".repeat(65)],
		[` ${"x".repeat(65)} `],
		["   "],
		[""],
		["ok", 42],
		[null],
		"not-an-array",
		null,
	]) {
		assert.equal(
			decodeViaRead(basePayload({ highlight: bad })),
			null,
			JSON.stringify(bad),
		);
	}
});

test("decode enforces UTF-16 RAW caps on date/label and emoji surrogate boundaries", () => {
	const emoji32 = "😀".repeat(32); // 64 UTF-16 units
	const emoji33 = "😀".repeat(33); // 66 UTF-16 units
	assert.equal(emoji32.length, 64);
	assert.equal(emoji33.length, 66);
	for (const field of ["date", "label"]) {
		const ok = decodeViaRead(
			basePayload({ events: [{ date: "d", label: "l", [field]: emoji32 }] }),
		);
		assert.ok(ok, `${field} 32 emoji (64 UTF-16 units) passes`);
		assert.equal(ok.events[0][field], emoji32);
		assert.equal(
			decodeViaRead(
				basePayload({ events: [{ date: "d", label: "l", [field]: emoji33 }] }),
			),
			null,
			`${field} 33 emoji rejected`,
		);
		// RAW cap: 63 letters + 1 leading space = 64 raw passes; 64 letters + space = 65 fails.
		assert.ok(
			decodeViaRead(
				basePayload({
					events: [{ date: "d", label: "l", [field]: ` ${"a".repeat(63)}` }],
				}),
			),
		);
		assert.equal(
			decodeViaRead(
				basePayload({
					events: [{ date: "d", label: "l", [field]: ` ${"a".repeat(64)}` }],
				}),
			),
			null,
		);
		for (const blank of ["", "   ", "\t\n"]) {
			assert.equal(
				decodeViaRead(
					basePayload({ events: [{ date: "d", label: "l", [field]: blank }] }),
				),
				null,
			);
		}
	}
	// Lone surrogates count as 1 UTF-16 unit each (not 2 like paired surrogates)
	// and never throw: 64 pass, 65 exceed the raw 64-unit cap.
	assert.ok(
		decodeViaRead(
			basePayload({ events: [{ date: "\ud800".repeat(64), label: "l" }] }),
		),
	);
	assert.equal(
		decodeViaRead(
			basePayload({ events: [{ date: "\ud800".repeat(65), label: "l" }] }),
		),
		null,
	);
	// title and description cap RAW UTF-16 length at 256.
	assert.ok(decodeViaRead(basePayload({ title: "😀".repeat(128) })));
	assert.equal(decodeViaRead(basePayload({ title: "😀".repeat(129) })), null);
	assert.ok(
		decodeViaRead(
			basePayload({
				events: [{ date: "1", label: "a", description: "😀".repeat(128) }],
			}),
		),
	);
	assert.equal(
		decodeViaRead(
			basePayload({
				events: [{ date: "1", label: "a", description: "😀".repeat(129) }],
			}),
		),
		null,
	);
	for (const badDesc of [null, 42, "x".repeat(257)]) {
		assert.equal(
			decodeViaRead(
				basePayload({
					events: [{ date: "1", label: "a", description: badDesc }],
				}),
			),
			null,
			String(badDesc),
		);
	}
});

test("decode enforces 1..32 events and rejects non-object / non-array shapes and bad types", () => {
	const ev = (n) =>
		Array.from({ length: n }, (_, i) => ({ date: String(i), label: `L${i}` }));
	assert.ok(decodeViaRead(basePayload({ events: ev(1) })));
	assert.ok(decodeViaRead(basePayload({ events: ev(32) })));
	for (const badEvents of [[], ev(33), null, "x", {}]) {
		assert.equal(decodeViaRead(basePayload({ events: badEvents })), null);
	}
	for (const badEvent of [
		null,
		[],
		"ev",
		42,
		{},
		{ date: "1" },
		{ label: "a" },
		{ date: 1802, label: "a" },
		{ date: true, label: "a" },
	]) {
		assert.equal(
			decodeViaRead(basePayload({ events: [badEvent] })),
			null,
			JSON.stringify(badEvent),
		);
	}
	for (const badTitle of ["", "  ", "x".repeat(257), 42, null]) {
		assert.equal(decodeViaRead(basePayload({ title: badTitle })), null);
	}
	for (const badRoot of [null, [], "timeline", 42, true]) {
		assert.equal(decodeViaRead(badRoot), null);
	}
	// Wrong `type` rejected by production dispatch (decode -> readInlineUi).
	assert.equal(decodeViaRead(basePayload({ type: "Timeline" })), null);
	assert.equal(decodeViaRead(basePayload({ type: "bar" })), null);
});

test("live differential parity with Python _validate_timeline when core worktree exists", (t) => {
	const coreDir = "/Users/damian/local-operator/.worktrees/inline-timeline";
	const pyBin = join(coreDir, ".venv/bin/python");
	if (!existsSync(pyBin)) {
		t.skip(
			"sibling core worktree .venv not present (CI runs golden tests above)",
		);
		return;
	}
	const corpus = [];
	const push = (obj) => corpus.push(obj);
	const base = {
		type: "timeline",
		title: " T ",
		events: [{ date: " 1802 ", label: " Act " }],
	};
	push(base);
	for (const hl of [
		undefined,
		[],
		[" Act "],
		[` ${"x".repeat(64)} `],
		[`${"x".repeat(65)}`],
		[" "],
		[strRepeat("A", 1), " A "],
		null,
		7,
	]) {
		const o = { ...base };
		if (hl !== undefined) o.highlight = hl;
		push(o);
	}
	for (const d of [
		"😀".repeat(32),
		"😀".repeat(33),
		` ${"a".repeat(63)}`,
		` ${"a".repeat(64)}`,
		"\ud800".repeat(32),
		"\ud800".repeat(33),
		"x".repeat(64),
		"x".repeat(65),
		" ",
		"",
	]) {
		push({ ...base, events: [{ date: d, label: "ok" }] });
		push({ ...base, events: [{ date: "ok", label: d }] });
	}
	for (const desc of [
		undefined,
		null,
		5,
		"",
		" \n ",
		"  details  ",
		"x".repeat(256),
		"x".repeat(257),
	]) {
		const ev = { date: "1", label: "a" };
		if (desc !== undefined) ev.description = desc;
		push({ ...base, events: [ev] });
	}
	for (const n of [0, 1, 32, 33])
		push({
			...base,
			events: Array.from({ length: n }, (_, i) => ({
				date: String(i),
				label: "l",
			})),
		});
	for (const title of ["", " ", "x".repeat(256), "x".repeat(257)])
		push({ ...base, title });
	push({ ...base, unit: "x" });
	push({ ...base, events: [{ date: "1", label: "l", extra: true }] });

	const pyScript = [
		"import json, sys",
		"from local_operator.session.inline_ui_text import _validate_timeline",
		"cases = json.load(sys.stdin)",
		"out = []",
		"for c in cases:",
		"    w = _validate_timeline(c) if isinstance(c, dict) else None",
		"    out.append(w['payload'] if w is not None else None)",
		"print(json.dumps(out, ensure_ascii=True))",
	].join("\n");
	const proc = spawnSync(pyBin, ["-c", pyScript], {
		cwd: coreDir,
		input: JSON.stringify(corpus),
		encoding: "utf8",
		maxBuffer: 8 * 1024 * 1024,
	});
	assert.equal(proc.status, 0, proc.stderr);
	const pyExpected = JSON.parse(proc.stdout);
	for (let i = 0; i < corpus.length; i++) {
		const tsVal = decodeViaRead(corpus[i]);
		const exp = pyExpected[i];
		assert.equal(tsVal !== null, exp !== null, `case ${i} accept parity`);
		if (exp !== null) {
			assert.equal(
				JSON.stringify(tsVal),
				JSON.stringify(exp),
				`case ${i} normalized JSON parity`,
			);
		}
	}
});

function strRepeat(s, n) {
	return s.repeat(n);
}

/* --------------------------------------------------------- readInlineUi */

test("readInlineUi accepts real Python timeline projections identically to their placements", () => {
	for (const [name, row] of Object.entries(FIXTURES)) {
		const overlay = readInlineUi(
			sidecar(row.text, row.inlineUi.widgets),
			row.text,
		);
		const expected = row.inlineUi.widgets;
		const actual = overlay?.widgets ?? [];
		assert.equal(actual.length, expected.length, `${name} widget count`);
		for (let i = 0; i < expected.length; i++) {
			assert.equal(actual[i].offset, expected[i].offset, `${name} offset ${i}`);
			assert.equal(actual[i].span, expected[i].span, `${name} span ${i}`);
			assert.equal(actual[i].value.type, expected[i].payload.type);
		}
	}
});

test("readInlineUi span rules: timeline must own non-zero span, line boundaries hold, point widgets refuse span", () => {
	const row = FIXTURES.mixed_all_caps;
	const basis = row.text;
	const placements = row.inlineUi.widgets;
	const tl = placements.find((w) => w.payload.type === "timeline");
	const bar = placements.find((w) => w.payload.type === "bar");
	const grid = placements.find((w) => w.payload.type === "image_grid");
	assert.ok(tl && bar && grid, "fixture has timeline, bar and image_grid");

	// Valid span on timeline + valid span on image_grid coexist; point bar has no span.
	const good = readInlineUi(sidecar(basis, placements), basis);
	assert.equal(good?.widgets.length, 3);

	// Omitted or zero span on timeline drops ONLY the timeline widget (bar + grid survive).
	for (const badSpan of [undefined, 0]) {
		const w = { offset: tl.offset, payload: tl.payload };
		if (badSpan !== undefined) w.span = badSpan;
		const res = readInlineUi(sidecar(basis, [w, bar, grid]), basis);
		assert.deepEqual(
			res?.widgets.map((x) => x.value.type),
			["bar", "image_grid"],
		);
	}

	// Forged span on point `bar` still refused; omitted span on image_grid still refused.
	assert.equal(
		readInlineUi(
			sidecar(basis, [{ offset: bar.offset, span: 10, payload: bar.payload }]),
			basis,
		),
		undefined,
	);
	assert.equal(
		readInlineUi(
			sidecar(basis, [{ offset: grid.offset, payload: grid.payload }]),
			basis,
		),
		undefined,
	);

	// span landing mid-token (`text[end]` not newline/CR) is rejected.
	const midWordOffset = basis.indexOf("First Act", tl.offset);
	const midWordEnd = midWordOffset + 3;
	assert.equal(basis[midWordEnd] !== "\n" && basis[midWordEnd] !== "\r", true);
	const midWordSpan = midWordEnd - tl.offset;
	const resMid = readInlineUi(
		sidecar(basis, [
			{ offset: tl.offset, span: midWordSpan, payload: tl.payload },
		]),
		basis,
	);
	assert.equal(resMid, undefined);

	// Offset inside a prose token rejected by start line-boundary rule.
	const badOffset = tl.offset + 6; // inside `**Factory...` F title
	assert.equal(
		basis[badOffset - 1] === "\n" || basis[badOffset - 1] === "\r",
		false,
	);
	assert.equal(
		readInlineUi(
			sidecar(basis, [
				{ offset: badOffset, span: tl.span - 6, payload: tl.payload },
			]),
			basis,
		),
		undefined,
	);

	// Invalid numeric spans refused.
	for (const span of [-1, 1.5, Number.NaN, basis.length + 1]) {
		assert.equal(
			readInlineUi(
				sidecar(basis, [{ offset: tl.offset, span, payload: tl.payload }]),
				basis,
			),
			undefined,
		);
	}

	// Overlapping second placement rejected (`offset < lastEnd`).
	const overlap = readInlineUi(
		sidecar(basis, [
			{ offset: tl.offset, span: tl.span, payload: tl.payload },
			{ offset: tl.offset + 10, span: tl.span, payload: tl.payload },
		]),
		basis,
	);
	assert.equal(overlap?.widgets.length, 1);

	// Invalid payload (`highlight: []`) with a valid span is dropped so `F` stays.
	const invalidPayload = { ...tl.payload, highlight: [] };
	assert.equal(
		readInlineUi(
			sidecar(basis, [
				{ offset: tl.offset, span: tl.span, payload: invalidPayload },
			]),
			basis,
		),
		undefined,
	);

	// Basis mismatch refused.
	assert.equal(
		readInlineUi(
			sidecar(basis, [
				{ offset: tl.offset, span: tl.span, payload: tl.payload },
			]),
			`${basis} more`,
		),
		undefined,
	);
});

/* ------------------------------------------- MarkdownRenderer span path */

const renderMarkdownWithOverlay = (text, overlay) => {
	const inserts = (overlay?.widgets ?? []).map((w) => ({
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

test("MarkdownRenderer span replacement swaps F for InlineTimeline once and keeps prose and sibling widgets", () => {
	const row = FIXTURES.mixed_all_caps;
	const overlay = readInlineUi(
		sidecar(row.text, row.inlineUi.widgets),
		row.text,
	);
	const html = renderMarkdownWithOverlay(row.text, overlay);

	assert.equal(
		html.split('data-lo-inline-ui="timeline"').length - 1,
		1,
		"one timeline figure",
	);
	assert.equal(
		html.split('data-lo-inline-ui="image_grid"').length - 1,
		1,
		"sibling image_grid still renders",
	);
	assert.equal(
		html.split('data-lo-inline-ui="bar"').length - 1,
		1,
		"sibling bar still renders",
	);
	assert.ok(html.includes("Opening prose with café"));
	assert.ok(html.includes("Between the figures."));
	assert.ok(html.includes("Closing paragraph stays."));
	// Parse rendered HTML into real DOM: the timeline figure holds exactly 4
	// narrow `<ol> > li` items and zero `<ul>`; no fallback F `<ul>` bullet list
	// survives OUTSIDE any inline widget figure (image_grid's own filmstrip list,
	// if rendered, lives inside its own figure and is therefore not counted).
	const doc = new JSDOM(html).window.document;
	const timelineFigure = doc.querySelector(
		'figure[data-lo-inline-ui="timeline"]',
	);
	assert.ok(timelineFigure);
	assert.equal(timelineFigure.querySelectorAll("ol > li").length, 4);
	assert.equal(timelineFigure.querySelector("ul"), null);
	assert.equal(
		timelineFigure.querySelector("figcaption")?.textContent,
		"Factory reform",
	);
	const outsideUls = [...doc.querySelectorAll("ul")].filter(
		(ul) => !ul.closest("[data-lo-inline-ui]"),
	);
	assert.equal(
		outsideUls.length,
		0,
		"no fallback F <ul> survives outside widgets",
	);

	// Non-capable viewer (no overlay): F renders as ordinary Markdown and no widget.
	const plainHtml = renderMarkdownWithOverlay(row.text, undefined);
	const plainDoc = new JSDOM(plainHtml).window.document;
	assert.equal(plainDoc.querySelector('[data-lo-inline-ui="timeline"]'), null);
	assert.ok(plainHtml.includes("<strong>Factory reform</strong>"));
	const plainTimelineUls = [...plainDoc.querySelectorAll("ul")].filter((ul) =>
		ul.textContent?.includes("First Act"),
	);
	assert.equal(
		plainTimelineUls.length,
		1,
		"non-capable viewer sees F fallback list",
	);
	assert.equal(plainTimelineUls[0].querySelectorAll(":scope > li").length, 4);

	// Invalid `highlight: []` fence produced zero placements in Python and `text` has no widget:
	const badRow = FIXTURES.invalid_timeline;
	const badOverlay = readInlineUi(
		sidecar(badRow.text, badRow.inlineUi.widgets),
		badRow.text,
	);
	assert.equal(badOverlay, undefined);
	const badHtml = renderMarkdownWithOverlay(badRow.text, badOverlay);
	assert.ok(badHtml.includes("Before invalid."));
	assert.ok(badHtml.includes("After invalid."));
	assert.equal(badHtml.includes('data-lo-inline-ui="timeline"'), false);
});

test("canonical-transcript parseReplies/bodyStart insert formula replaces F cleanly", () => {
	// Run the exact canonical-transcript.tsx lines 2334-2370 derivation on a
	// stored wire text (offset/span relative to untrimmed record.text).
	const row = FIXTURES.mixed;
	const recordText = `${row.text}\n\n`;
	// Project against recordText via readInlineUi by shifting widget offsets by 0
	// (row.text is a prefix of recordText; append a trailing newline for span end).
	const overlay = readInlineUi(
		sidecar(recordText, row.inlineUi.widgets),
		recordText,
	);
	assert.ok(overlay, "spans valid against padded record.text");

	const { remainingContent } = parseReplies(recordText, { markdown: true });
	const bodyContent = remainingContent;
	const bodyStart = recordText.trimEnd().length - remainingContent.length;
	const inserts = overlay.widgets.map(({ offset, span, value }) => ({
		offset: Math.max(0, Math.min(offset - bodyStart, bodyContent.length)),
		...(span !== undefined
			? {
					endOffset: Math.max(
						0,
						Math.min(offset + span - bodyStart, bodyContent.length),
					),
				}
			: {}),
		node: React.createElement(InlineUiHost, { value, localImages: false }),
	}));
	const html = renderToStaticMarkup(
		React.createElement(MarkdownRenderer, {
			content: bodyContent,
			inserts,
			linkify: false,
			localImages: false,
		}),
	);
	const doc = new JSDOM(html).window.document;
	assert.equal(
		doc.querySelectorAll('figure[data-lo-inline-ui="timeline"]').length,
		1,
	);
	assert.equal(
		doc.querySelector('figure[data-lo-inline-ui="timeline"] ol')?.children
			.length,
		4,
	);
	assert.ok(html.includes("Opening prose with café"));
	assert.ok(html.includes("Between the figures."));
	assert.ok(html.includes("Closing paragraph stays."));
	const outsideUls = [...doc.querySelectorAll("ul")].filter(
		(ul) => !ul.closest("[data-lo-inline-ui]"),
	);
	assert.equal(
		outsideUls.length,
		0,
		"F bullets swallowed by production insert formula",
	);
});

/* ----------------------------------------------------- pure scroll model */

test("whole slots share one pitch for paging, fractional zoom widths and nearest edge reveal", () => {
	assert.equal(TIMELINE_WIDE_MIN_WIDTH, 640);
	for (const width of [640, 719, 720, 760, 810, 959, 960, 976, 1199, 1451]) {
		const { pitch, columns, last, page, slot, offset, reveal } = timelineLayout(
			width,
			24,
		);
		assert.equal(columns, Math.floor(width / 240));
		assert.ok(Math.abs(pitch * columns - width) < 0.001);
		assert.equal(page(0, -1), 0);
		assert.equal(page(0, 1), width);
		assert.equal(page(1e5, 1), offset(last));
		assert.equal(slot(offset(last)), last);
		for (const i of [0, 1, columns - 1]) assert.equal(reveal(i, 0), null);
		const far = reveal(12, 0);
		assert.equal(far, offset(13 - columns));
		assert.equal(reveal(12, far), null);
		assert.equal(reveal(0, far), 0);
		assert.equal(reveal(23, 0), offset(last));
		// At x=8, or even x=0 after a free scroll, no visible card should jump.
		assert.equal(reveal(last, offset(last)), null);
		assert.equal(reveal(2, offset(2) + 8), null);
		assert.equal(reveal(2, offset(2) + 9), offset(2));
	}
});

const incident = (dates, title = "Incident (2026-12-30 UTC)") =>
	basePayload({
		title,
		events: dates.map((date, i) => ({ date, label: `Event ${i + 1}` })),
	});
const compact = (text) => text.replaceAll(/\s+/g, " ");

test("time-only stamps require context; approximate markers and range endpoints survive localization", () => {
	const value = incident([
		"14:20Z",
		"~14:54Z",
		"17:01–17:10Z",
		"23:30–00:10Z",
		"04:55–05:10Z",
		"00:05 UTC",
	]);
	const { title, dates, sourceContext } = timelinePresentation(value, "en");
	assert.equal(title, "Incident");
	assert.equal(sourceContext, "2026-12-30 UTC");
	const mixed = timelinePresentation(
		incident(["14:20Z", "2026-12-30T14:20+02:00", "2026-12-29"]),
		"en",
	);
	assert.deepEqual(mixed.sources, [
		"2026-12-30 UTC 14:20Z",
		"2026-12-30T14:20+02:00",
		"2026-12-29",
	]);
	const formatted = dates.map(compact);
	assert.equal(formatted[0], "Wednesday, Dec 30, 2026 9:20 AM ET");
	assert.ok(formatted[1].endsWith("~9:54 AM ET"));
	assert.ok(formatted[2].endsWith("12:01 – 12:10 PM ET"));
	assert.ok(formatted[3].endsWith("6:30 – 7:10 PM ET"));
	assert.ok(
		formatted[4].includes("Dec 29") &&
			formatted[4].includes("11:55 PM") &&
			formatted[4].includes("Dec 30") &&
			formatted[4].includes("12:10 AM"),
	);
	assert.equal(formatted[5], "Tuesday, Dec 29, 2026 7:05 PM ET");
	assert.ok(timelinePresentation(value, "fr").dates[0].includes("mercredi"));
});

test("explicit offsets, local year rollover, calendar days and DST use the event instant, not today's offset", () => {
	const input = [
		"2026-01-01T01:30+02:00",
		"2026-07-01T14:20:00Z",
		"2026-03-08T06:59Z",
		"2026-03-08T07:01Z",
		"2026-11-01T05:30Z/2026-11-01T06:30Z",
		"2026-01-01",
		"2024-02-29",
	];
	const d = timelinePresentation(incident(input, "Dates"), "en").dates.map(
		compact,
	);
	assert.equal(d[0], "Wednesday, Dec 31, 2025 6:30 PM ET");
	assert.ok(d[1].endsWith("10:20:00 AM ET"));
	assert.ok(d[2].endsWith("1:59 AM ET"));
	assert.ok(d[3].endsWith("3:01 AM ET"));
	assert.ok(d[4].endsWith("1:30 AM GMT-4 – 1:30 AM GMT-5"));
	assert.equal(d[5], "Thursday, Jan 1, 2026");
	assert.equal(d[6], "Thursday, Feb 29, 2024");
});

test("ambiguous dates, arbitrary labels, invalid instants, Markdown and non-contextual clocks stay verbatim", () => {
	const labels = [
		"1802",
		"c. 1760",
		"1883–1911",
		"01/02/2026",
		"March 2024",
		"14:20Z",
		"17:01–17:10Z",
		"09:00",
		"~9 AM ET",
		"2026-01-01T15:10",
		"**2026-12-30**",
		"2026-02-30",
		"2026-02-30T12:00Z",
		"2026-01-01T24:00Z",
		"2026-12-30T10:30+14:30",
		"2026-12-30T10:30-00:00",
		"2026-12-30T10:30Z start",
	];
	for (const title of [
		"History",
		"Dates (2026-02-31 UTC)",
		"Dates (2026-12-30)",
	]) {
		const view = timelinePresentation(incident(labels, title), "en");
		assert.deepEqual(view.dates, labels);
		assert.equal(view.title, title);
	}
});

test("wide and narrow previews preserve raw clocks and UTC context in detail, data and export", async () => {
	const value = incident(["14:20Z", "~14:54Z", "17:01–17:10Z"]);
	for (const width of [390, 810]) {
		const c = await mountTimeline(value, width);
		assert.equal(c.querySelector("figcaption").textContent, "Incident");
		const item = c.querySelector("[data-lo-timeline-item]");
		assert.ok(compact(item.textContent).includes("9:20 AM ET"));
		const card = item.querySelector("button");
		if (width === 810) {
			assert.ok(card);
			await act(async () => card.click());
		} else assert.equal(card, null);
		const detail = c.querySelector("[data-lo-timeline-detail]") ?? item;
		assert.ok(compact(detail.textContent).includes("2026-12-30 UTC 14:20Z"));
		const toggle = c.querySelector(
			"button[aria-expanded]:not([data-lo-timeline-card])",
		);
		assert.ok(toggle.textContent.includes("2026-12-30 UTC"));
		await act(async () => toggle.click());
		const table = [...c.querySelectorAll("table")].find(
			(el) => !el.closest("[hidden]"),
		);
		assert.deepEqual(
			[...table.querySelectorAll("tbody th")].map((th) => th.textContent),
			value.events.map((e) => e.date),
		);
		await act(async () =>
			c.querySelector('[data-lo-visual-action="copy-data"]').click(),
		);
		assert.ok(copiedText.includes("17:01–17:10Z"));
		assert.ok(!copiedText.includes("12:10 PM"));
	}
});

test("highlight matching helpers trim and match duplicates, filter unmatched labels", () => {
	const value = basePayload({
		events: [
			{ date: "1", label: "Committee" },
			{ date: "2", label: "Vote" },
			{ date: "3", label: "Committee" },
		],
		highlight: [" Committee ", "Nobody"],
	});
	assert.equal(firstHighlightedEventIndex(value), 0);
	assert.deepEqual(timelineHighlightLabels(value), ["Committee", "Committee"]);
	const none = { ...value, highlight: ["Nobody"] };
	assert.equal(firstHighlightedEventIndex(none), -1);
	assert.deepEqual(timelineHighlightLabels(none), []);
});

/* --------------------------------------------------- rendered behaviour */

const SAMPLE = basePayload({
	title: "Industrial Revolution to Workers' Rights",
	events: [
		{
			date: "1802",
			label: "First Factory Act",
			description: "Limited child labour hours on paper; unenforced",
		},
		{
			date: "1833",
			label: "Factory Act + inspectors",
			description:
				"First effective factory inspectors appointed with powers to enter mills",
		},
		{ date: "1842", label: "Mines Act" },
		{
			date: "1847",
			label: "Ten Hours Act",
			description:
				"Ten-hour limit for women and young workers in textile mills",
		},
		{
			date: "1871",
			label: "Trade Union Act",
			description: "Legal recognition of trade unions and protection of funds",
		},
	],
	highlight: [" Factory Act + inspectors ", "Mines Act"],
});

const manyEvents = (count) =>
	basePayload({
		title: "Twenty milestones",
		events: Array.from({ length: count }, (_, i) => ({
			date: `Date ${i + 1}`,
			label: `Event ${i + 1}`,
			description: `Description for milestone number ${i + 1}`,
		})),
		highlight: [`Event ${12 + 1}`],
	});

const mountedContainers = [];
const mountTimeline = async (value, width) => {
	const container = document.createElement("div");
	container.setAttribute("data-width", String(width));
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(h(InlineUiHost, { value }));
	});
	mountedRoots.push(root);
	mountedContainers.push(container);
	return container;
};
after(async () => {
	for (const el of mountedContainers) el.remove();
});

const activeIndex = (figure) => {
	const card = figure.querySelector('[data-lo-timeline-active="true"]');
	if (!card) return -1;
	const cards = [...figure.querySelectorAll("[data-lo-timeline-card]")];
	return cards.indexOf(card);
};

test("wide timeline (width >= 640): figure, header note, LTR scroller, collinear structure, highlight tokens, zero dimming", () => {
	reducedMotion = false;
	scrollIntoViewCalls.length = 0;
	return (async () => {
		const container = await mountTimeline(SAMPLE, 960);
		const figure = container.querySelector(
			'figure[data-lo-inline-ui="timeline"]',
		);
		assert.ok(figure);
		assert.equal(
			figure.querySelector(":scope > figcaption")?.textContent,
			SAMPLE.title,
		);

		// Spacing honesty note present and referenced in scroller aria-describedby.
		const note = [...figure.querySelectorAll("span")].find(
			(s) => s.textContent === "Evenly spaced in chronological order",
		);
		assert.ok(note?.id);
		const scroller = figure.querySelector("[data-lo-timeline-scroller]");
		assert.ok(scroller);
		assert.equal(scroller.getAttribute("dir"), "ltr");
		assert.equal(scroller.style.direction, "ltr");
		assert.equal(scroller.getAttribute("role"), "group");
		// Only the roving event button is a tab stop, not the scroller too.
		assert.equal(scroller.getAttribute("tabindex"), null);
		assert.equal(scroller.querySelectorAll('button[tabindex="0"]').length, 1);
		const describedBy = (scroller.getAttribute("aria-describedby") || "")
			.split(WS_RE)
			.filter(Boolean);
		assert.ok(describedBy.includes(note.id));

		// Axis present for n > 1; 5 shared-track slots, fixed `h-7` node zone.
		assert.ok(figure.querySelector("[data-lo-timeline-axis]"));
		const items = [...figure.querySelectorAll("[data-lo-timeline-item]")];
		assert.equal(items.length, 5);
		for (const li of items) {
			assert.ok(li.className.includes("grid-rows-subgrid"));
			assert.ok(li.querySelector("[data-lo-timeline-stem]"));
			assert.ok(li.querySelector("[data-lo-timeline-dot]"));
		}

		// Highlights: indices 1 and 2 highlighted, all others rest, nobody dimmed.
		const hlCards = [
			...figure.querySelectorAll('[data-lo-timeline-highlight="true"]'),
		];
		assert.equal(hlCards.length, 2);
		assert.ok(
			hlCards[0].className.includes("border-accent") &&
				hlCards[0].className.includes("bg-accent/10"),
		);
		assert.ok(hlCards[0].textContent.includes("Factory Act + inspectors"));
		for (let i = 0; i < items.length; i++) {
			const card = items[i].querySelector("[data-lo-timeline-card]");
			const dot = items[i].querySelector("[data-lo-timeline-dot]");
			assert.equal(card.style.opacity, "");
			assert.equal(items[i].style.opacity, "");
			if (i === 1 || i === 2) {
				assert.ok(
					dot.className.includes("size-3") &&
						dot.className.includes("bg-accent"),
				);
				assert.ok(
					items[i]
						.querySelector("[data-lo-timeline-stem]")
						.className.includes("bg-accent"),
				);
			} else {
				assert.ok(
					card.className.includes("border-transparent") &&
						card.className.includes("bg-surface"),
				);
				assert.ok(
					dot.className.includes("size-2") &&
						dot.className.includes("bg-ink-muted"),
				);
			}
		}

		// Pager exists, LTR order, prev disabled at start, next enabled, keyboard never touches ArrowUp/Down.
		const prev = figure.querySelector('button[aria-label="Previous events"]');
		const next = figure.querySelector('button[aria-label="Next events"]');
		assert.ok(prev && next);
		assert.equal(prev.disabled, true);
		assert.equal(next.disabled, false);
		assert.equal(prev.closest("[dir='ltr']") !== null, true);

		// Initial highlight at index 1 (already visible in 960px) -> NO mount scroll.
		assert.equal(scroller.__scrollCalls?.length ?? 0, 0);
		assert.equal(scroller.scrollLeft, 0);
		assert.equal(scrollIntoViewCalls.length, 0);

		// Single event -> axis omitted.
		const single = await mountTimeline(
			basePayload({ events: [{ date: "1", label: "Only" }] }),
			960,
		);
		assert.equal(single.querySelector("[data-lo-timeline-axis]"), null);

		// Non-overflowing wide timeline -> no pager, scroller not tabbable.
		const short = await mountTimeline(SAMPLE, 900);
		// 5 events -> 1500 > 900 still overflows; use 2 events to test no-overflow wide.
		const tiny = await mountTimeline(
			basePayload({ events: SAMPLE.events.slice(0, 2) }),
			900,
		);
		assert.equal(
			tiny.querySelector('button[aria-label="Previous events"]'),
			null,
		);
		assert.equal(tiny.querySelector('button[aria-label="Next events"]'), null);
		const tinyScroller = tiny.querySelector("[data-lo-timeline-scroller]");
		assert.equal(tinyScroller.getAttribute("tabindex"), null);
		assert.ok(short.querySelector("[data-lo-timeline-scroller]"));
	})();
});

test("initial highlight at index 12 scrolls instantly on mount without focus theft; index 0 does not scroll", async () => {
	reducedMotion = false;
	scrollIntoViewCalls.length = 0;
	const twenty = manyEvents(20); // highlight Event 13 -> index 12
	const c1 = await mountTimeline(twenty, 800);
	const scroller1 = c1.querySelector("[data-lo-timeline-scroller]");
	assert.ok((scroller1.__scrollCalls?.length ?? 0) >= 1);
	const lastCall = scroller1.__scrollCalls[scroller1.__scrollCalls.length - 1];
	assert.equal(lastCall.behavior, "auto"); // instant on mount
	const pitch = 800 / 3;
	const b12 = { left: 12 * pitch + 8, right: 13 * pitch - 8 };
	assert.ok(
		b12.left >= lastCall.left && b12.right <= lastCall.left + 800,
		"first highlighted card inside viewport",
	);
	assert.notEqual(
		document.activeElement,
		scroller1,
		"mount never steals focus",
	);
	assert.equal(scrollIntoViewCalls.length, 0);

	// Highlight at index 0 -> no mount scroll, scrollLeft stays 0.
	const c0 = await mountTimeline({ ...twenty, highlight: ["Event 1"] }, 800);
	const scroller0 = c0.querySelector("[data-lo-timeline-scroller]");
	assert.equal(scroller0.__scrollCalls?.length ?? 0, 0);
	assert.equal(scroller0.scrollLeft, 0);

	// No highlight -> no mount scroll.
	const cNone = await mountTimeline({ ...twenty, highlight: undefined }, 800);
	assert.equal(
		cNone.querySelector("[data-lo-timeline-scroller]").__scrollCalls?.length ??
			0,
		0,
	);
});

const dispatchKey = (target, key) => {
	const event = new window.KeyboardEvent("keydown", {
		key,
		bubbles: true,
		cancelable: true,
	});
	act(() => {
		target.dispatchEvent(event);
	});
	return event.defaultPrevented;
};

test("one roving tab stop even all-fit; keyboard reveals only offscreen events and Escape closes", async () => {
	scrollIntoViewCalls.length = 0;
	for (const count of [3, 20]) {
		const container = await mountTimeline(
			{ ...manyEvents(count), highlight: ["Event 2"] },
			810,
		);
		const rail = container.querySelector("[data-lo-timeline-scroller]");
		const cards = [...rail.querySelectorAll("button")];
		const focused = (i) => {
			assert.equal(document.activeElement, cards[i]);
			assert.deepEqual(
				cards.filter((c) => c.tabIndex === 0),
				[cards[i]],
			);
		};
		assert.equal(cards.length, count);
		assert.equal(cards[1].tabIndex, 0);
		assert.ok(cards[1].getAttribute("aria-label").includes("highlighted"));
		assert.ok(cards[1].getAttribute("aria-label").includes(`2 of ${count}`));
		act(() => cards[1].focus());
		const key = (k) => dispatchKey(document.activeElement, k);
		assert.equal(key("ArrowUp"), false);
		assert.equal(key("ArrowDown"), false);
		assert.equal(key("ArrowRight"), true);
		focused(2);
		assert.equal(key("ArrowLeft"), true);
		focused(1);
		key("Home");
		focused(0);
		assert.equal(rail.__scrollCalls, undefined);
		key("End");
		focused(count - 1);
		assert.equal(rail.scrollLeft, (count - 3) * 270);
		assert.equal(activeIndex(container), -1);
		// Enter/Space dispatch click natively (the jsdom key shim does not synthesize one).
		assert.equal(key("Enter"), false);
		assert.equal(key(" "), false);
		await act(async () => document.activeElement.click());
		assert.equal(activeIndex(container), count - 1);
		assert.equal(key("Escape"), true);
		focused(count - 1);
		assert.equal(activeIndex(container), -1);
		key("Home");
		focused(0);
		assert.equal(rail.scrollLeft, 0);
		assert.equal(scrollIntoViewCalls.length, 0);
	}
});

test("visible leading card never scrolls on activation, at either end or within the old edge margin", async () => {
	const c = await mountTimeline(
		{ ...manyEvents(12), highlight: undefined },
		960,
	);
	const rail = c.querySelector("[data-lo-timeline-scroller]");
	const cards = rail.querySelectorAll("button");
	for (const [i, left] of [
		[0, 0],
		[3, 720],
		[3, 728],
		[8, 1920],
		[11, 1920],
	]) {
		rail.scrollLeft = left;
		await act(async () => cards[i].click());
		assert.equal(rail.scrollLeft, left);
		assert.equal(rail.__scrollCalls, undefined);
	}
});

test("assisted wheel gestures make progress, leave native horizontal input alone and settle once", async () => {
	for (const width of [760, 960]) {
		const c = await mountTimeline(manyEvents(9), width);
		const rail = c.querySelector("[data-lo-timeline-scroller]");
		const { pitch, last } = timelineLayout(width, 9);
		const wheel = (deltaY, deltaX = 0) => {
			const event = new window.WheelEvent("wheel", {
				deltaY,
				deltaX,
				cancelable: true,
			});
			act(() => {
				rail.dispatchEvent(event);
			});
			return event.defaultPrevented;
		};
		const settle = () =>
			act(() => {
				rail.dispatchEvent(new window.Event("scroll"));
				rail.dispatchEvent(new window.Event("scrollend"));
			});
		for (const direction of [1, -1]) {
			for (let step = 1; step <= last; step++) {
				assert.equal(wheel(100 * direction), true);
				settle();
				assert.equal(
					rail.scrollLeft,
					(direction > 0 ? step : last - step) * pitch,
				);
				const calls = rail.__scrollCalls.length;
				settle();
				assert.equal(rail.__scrollCalls.length, calls, "no recursive snap");
			}
			assert.equal(wheel(100 * direction), false, "release at the edge");
		}
		// Many small deltas are one gesture. A near-slot finish should not
		// advance by an extra slot, and the native trackpad still rounds nearest.
		for (const dy of [20, 100, 100, 50]) assert.equal(wheel(dy), true);
		settle();
		assert.equal(rail.scrollLeft, pitch);
		assert.equal(wheel(10, 80), false);
		rail.scrollLeft += 80;
		settle();
		assert.equal(rail.scrollLeft, pitch);
	}
});

test("resize keeps actual focus and the tab stop together without chasing a stale cursor", async () => {
	const c = await mountTimeline(manyEvents(4), 960);
	const rail = c.querySelector("[data-lo-timeline-scroller]");
	const cards = [...rail.querySelectorAll("button")];
	const resize = async (width, scale) => {
		await act(async () => {
			c.dataset.width = String(width);
			// The real font-scale observer uses the same width reader as ResizeObserver.
			document.documentElement.dataset.fontScale = scale;
		});
	};
	act(() => cards[0].focus());
	dispatchKey(cards[0], "End");
	try {
		for (const [width, scale, left] of [
			[640, "1.35", 640],
			[760, "1.1", 760 / 3],
			[960, "1", 0],
		]) {
			await resize(width, scale);
			assert.equal(rail.scrollLeft, left);
			assert.equal(document.activeElement, cards[3]);
			assert.deepEqual(
				cards.filter((card) => card.tabIndex === 0),
				[cards[3]],
			);
		}
		// An inactive carousel should neither follow its former focus nor steal it.
		const other = c.querySelector("[data-lo-visual-action]");
		act(() => other.focus());
		await resize(640, "1.35");
		assert.equal(document.activeElement, other);
		assert.equal(rail.scrollLeft, 0);
		assert.equal(cards[0].tabIndex, 0);
	} finally {
		await act(async () => {
			delete document.documentElement.dataset.fontScale;
		});
	}
});

test("pager pages by whole slots, disables at both ends via disabled state, non-trapping wheel releases at ends", async () => {
	reducedMotion = false;
	const container = await mountTimeline(SAMPLE, 960); // Five slots, four in view
	const figure = container.querySelector("figure");
	const scroller = figure.querySelector("[data-lo-timeline-scroller]");
	const prev = figure.querySelector('button[aria-label="Previous events"]');
	const next = figure.querySelector('button[aria-label="Next events"]');
	assert.ok(prev.disabled && !next.disabled);

	// Next reveals the final whole page.
	scroller.__scrollCalls = [];
	await act(async () => next.click());
	assert.deepEqual(scroller.__scrollCalls.at(-1), {
		left: 240,
		behavior: "smooth",
	});
	// Simulate scroll position update at end.
	act(() => {
		scroller.scrollLeft = 240;
		scroller.dispatchEvent(new window.Event("scroll"));
	});
	assert.equal(prev.disabled, false);
	assert.equal(next.disabled, true);

	// Wheel at end with deltaY > 0 is NOT prevented (bubbles to transcript).
	act(() => {
		const w = new window.WheelEvent("wheel", {
			deltaY: 120,
			bubbles: true,
			cancelable: true,
		});
		scroller.dispatchEvent(w);
		assert.equal(w.defaultPrevented, false);
	});

	// Wheel at start with deltaY < 0 is NOT prevented; mid-range wheel IS handled.
	act(() => {
		scroller.scrollLeft = 0;
		scroller.dispatchEvent(new window.Event("scroll"));
		const up = new window.WheelEvent("wheel", {
			deltaY: -120,
			bubbles: true,
			cancelable: true,
		});
		scroller.dispatchEvent(up);
		assert.equal(up.defaultPrevented, false);
		scroller.scrollLeft = 100;
		scroller.dispatchEvent(new window.Event("scroll"));
		const mid = new window.WheelEvent("wheel", {
			deltaY: 80,
			bubbles: true,
			cancelable: true,
		});
		scroller.dispatchEvent(mid);
		assert.equal(mid.defaultPrevented, true);
	});
});

test("hover never mutates previews; click/tap opens one selectable detail with accessible links", async () => {
	const description = `${"A very long description. ".repeat(9)}[Source](https://example.com/)`;
	const container = await mountTimeline(
		{
			...SAMPLE,
			events: [{ ...SAMPLE.events[0], description }, ...SAMPLE.events.slice(1)],
		},
		810,
	);
	const [a, b] = container.querySelectorAll("[data-lo-timeline-card]");
	const preview = a.innerHTML;
	assert.equal(a.tagName, "BUTTON");
	assert.equal(a.querySelector("a"), null);
	assert.equal(a.querySelectorAll(".line-clamp-3").length, 3);
	for (const type of ["pointerover", "pointerout"]) {
		const e = new window.Event(type, { bubbles: true });
		Object.defineProperty(e, "pointerType", { value: "mouse" });
		act(() => {
			a.dispatchEvent(e);
		});
		assert.equal(a.innerHTML, preview);
		assert.equal(activeIndex(container), -1);
	}
	await act(async () => a.click());
	assert.equal(activeIndex(container), 0);
	assert.equal(a.innerHTML, preview);
	assert.equal(a.getAttribute("aria-expanded"), "true");
	const detail = document.getElementById(a.getAttribute("aria-controls"));
	assert.ok(detail.className.includes("select-text"));
	assert.equal(detail.querySelector("a").href, "https://example.com/");
	assert.ok(detail.textContent.includes("description. Source"));
	assert.equal(detail.querySelector(".line-clamp-3"), null);
	const link = detail.querySelector("a");
	act(() => link.focus());
	assert.ok(dispatchKey(link, "Escape"));
	assert.equal(document.activeElement, a);
	assert.equal(activeIndex(container), -1);
	await act(async () => a.click());
	await act(async () => b.click());
	assert.equal(activeIndex(container), 1);
	assert.equal(
		container.querySelectorAll("[data-lo-timeline-detail]").length,
		1,
	);
	assert.equal(a.getAttribute("aria-expanded"), "false");
	await act(async () => b.click());
	assert.equal(activeIndex(container), -1);
});

test("ChartHighlights/aria-describedby omit unmatched highlights and duplicate labels all highlight", async () => {
	// Duplicate labels: both matching events highlighted.
	const dup = await mountTimeline(
		basePayload({
			events: [
				{ date: "Day 1", label: "Hearing" },
				{ date: "Day 2", label: "Vote" },
				{ date: "Day 3", label: "Hearing" },
			],
			highlight: [" Hearing "],
		}),
		960,
	);
	assert.equal(
		dup.querySelectorAll('[data-lo-timeline-highlight="true"]').length,
		2,
	);
	const dupScroller = dup.querySelector("[data-lo-timeline-scroller]");
	const dupDescribed = (dupScroller.getAttribute("aria-describedby") || "")
		.split(WS_RE)
		.filter(Boolean);
	assert.ok(dupDescribed.some((id) => id.endsWith("-highlight")));

	// Unmatched highlight: nothing highlighted and no highlightId in aria-describedby.
	const unmatched = await mountTimeline(
		basePayload({ highlight: ["Nonexistent milestone"] }),
		960,
	);
	assert.equal(
		unmatched.querySelectorAll('[data-lo-timeline-highlight="true"]').length,
		0,
	);
	const uScroller = unmatched.querySelector("[data-lo-timeline-scroller]");
	const uDescribed = (uScroller.getAttribute("aria-describedby") || "")
		.split(WS_RE)
		.filter(Boolean);
	assert.equal(
		uDescribed.some((id) => id.endsWith("-highlight")),
		false,
	);
});

test("Timeline data disclosure, wrap table columns/rows, emphasisRows and copy-data export", async () => {
	const withPipe = {
		...SAMPLE,
		events: [
			{ date: "1833", label: "Act | with pipe", description: "Details; more" },
			{ date: "1847", label: "No description" },
		],
		highlight: ["Act | with pipe"],
	};
	const container = await mountTimeline(withPipe, 900);
	const figure = container.querySelector("figure");

	const triggers = [
		...figure.querySelectorAll(
			"button[aria-expanded]:not([data-lo-timeline-card])",
		),
	];
	assert.equal(triggers.length, 1);
	const toggle = triggers[0];
	assert.equal(toggle.textContent.trim(), "Timeline data");
	assert.equal(toggle.textContent.includes("Chart data"), false);
	assert.equal(toggle.getAttribute("aria-expanded"), "false");

	await act(async () => toggle.click());
	assert.equal(toggle.getAttribute("aria-expanded"), "true");

	const visibleTables = [...figure.querySelectorAll("table")].filter(
		(t) => !t.closest("[hidden]"),
	);
	assert.equal(
		visibleTables.length,
		1,
		"one visible expanded table (plus hidden a11y copy)",
	);
	const table = visibleTables[0];
	assert.equal(table.className.includes("min-w-0"), true);
	assert.equal(table.className.includes("min-w-max"), false);
	const colHeaders = [...table.querySelectorAll('th[scope="col"]')].map(
		(th) => th.textContent,
	);
	assert.deepEqual(colHeaders, ["Date", "Event", "Details"]);
	const bodyRows = [...table.querySelectorAll("tbody tr")];
	assert.equal(bodyRows.length, 2);
	assert.equal(bodyRows[0].getAttribute("data-lo-chart-highlight-row"), "true");
	assert.equal(bodyRows[1].getAttribute("data-lo-chart-highlight-row"), null);
	const cells0 = [...bodyRows[0].children];
	assert.equal(cells0[0].tagName, "TH");
	assert.ok(cells0[0].getAttribute("scope") === "row");
	assert.ok(
		cells0[0].className.includes("font-semibold") &&
			cells0[0].className.includes("max-w-48") &&
			cells0[0].className.includes("wrap-anywhere"),
	);
	assert.ok(
		cells0[1].className.includes("max-w-80") &&
			cells0[1].className.includes("wrap-anywhere") &&
			cells0[1].className.includes("align-top"),
	);
	// Missing description is an empty string cell, never a dash.
	assert.equal(bodyRows[1].children[2].textContent, "");

	// Hidden table copy also exists and carries id referenced by describedById.
	const hiddenTable = [...figure.querySelectorAll("table")].find((t) =>
		t.closest("[hidden]"),
	);
	assert.ok(hiddenTable && hiddenTable.id !== undefined);

	// Copy-data toolbar action copies 3-col left-aligned GFM with escaped pipes and "" for blank.
	copiedText = null;
	const copyBtn = figure.querySelector(
		'button[data-lo-visual-action="copy-data"]',
	);
	assert.ok(copyBtn, "copy-data toolbar button rendered");
	await act(async () => copyBtn.click());
	assert.ok(copiedText);
	const expectedMd = lib.tableToMarkdown(
		["Date", "Event", "Details"],
		[
			["1833", "Act | with pipe", "Details; more"],
			["1847", "No description", ""],
		],
		[false, false, false],
	);
	assert.equal(copiedText, expectedMd);
	assert.ok(
		copiedText.startsWith("| Date | Event | Details |\n| --- | --- | --- |\n"),
	);
	assert.ok(copiedText.includes("Act \\| with pipe"));
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 2100));
	});

	// Default ChartData summary on ordinary charts is unchanged ("Chart data").
	const chartContainer = await mountTimeline(basePayload(), 900);
	void chartContainer;
	const chartFigure = document.createElement("div");
	chartFigure.setAttribute("data-width", "900");
	document.body.append(chartFigure);
	mountedContainers.push(chartFigure);
	const chartRoot = createRoot(chartFigure);
	mountedRoots.push(chartRoot);
	await act(async () => {
		chartRoot.render(
			h(InlineUiHost, {
				value: { type: "bar", title: "Bars", data: [["a", 1]] },
			}),
		);
	});
	const chartToggle = [
		...chartFigure.querySelectorAll("button[aria-expanded]"),
	][0];
	assert.ok(chartToggle.textContent.includes("Chart data"));
});

test("narrow vertical rail (width < 640 and width === 0): full descriptions, <bdi> in text-start <p>s, no li padding, unbroken rail to last dot only", async () => {
	for (const width of [420, 0]) {
		const container = await mountTimeline(SAMPLE, width);
		const figure = container.querySelector(
			'figure[data-lo-inline-ui="timeline"]',
		);
		assert.ok(figure.querySelector(":scope > figcaption"));
		assert.equal(
			figure.querySelector("[data-lo-timeline-scroller]"),
			null,
			`width ${width}: no scroller`,
		);
		assert.equal(
			figure.querySelector('button[aria-label="Previous events"]'),
			null,
			"no pager",
		);
		assert.equal(
			figure.querySelector("[data-lo-timeline-axis]"),
			null,
			"no wide axis",
		);

		const ol = figure.querySelector("ol");
		assert.ok(ol);
		assert.ok(ol.className.includes("list-none"));
		const lis = [...ol.children];
		assert.equal(lis.length, SAMPLE.events.length);
		lis.forEach((li, index) => {
			assert.equal(
				li.className,
				"flex min-w-0 items-stretch gap-3",
				"li carries zero margin/padding classes",
			);
			const last = index === lis.length - 1;
			const ps = [...li.querySelectorAll("p")];
			const hasDesc = SAMPLE.events[index].description !== undefined;
			assert.equal(ps.length, hasDesc ? 3 : 2);
			for (const p of ps) {
				assert.ok(p.className.includes("text-start"));
				assert.ok(p.querySelector("bdi"), "<bdi> inside paragraph");
			}
			// Description unclamped in vertical rail.
			if (hasDesc) assert.equal(ps[2].className.includes("line-clamp"), false);
			// Connector line only on non-last items; pb-4 only on non-last content div.
			const railCol = li.firstElementChild;
			const hairlines = [...railCol.children].filter(
				(el) =>
					el.className.includes("bg-hairline") && el.className.includes("w-px"),
			);
			assert.equal(
				hairlines.length,
				last ? 0 : 1,
				`connector on li ${index} = ${!last}`,
			);
			const content = li.lastElementChild;
			assert.equal(content.className.includes("pb-4"), !last);
		});

		// Narrow "Timeline data" disclosure present with same localized columns.
		const toggle = [...figure.querySelectorAll("button[aria-expanded]")].find(
			(b) => b.textContent.trim() === "Timeline data",
		);
		assert.ok(toggle);
	}
});

test("narrow rail respects RTL direction (inherits page direction, logical classes only)", async () => {
	const container = document.createElement("div");
	container.setAttribute("data-width", "420");
	container.setAttribute("dir", "rtl");
	container.setAttribute("lang", "ar");
	document.body.append(container);
	mountedContainers.push(container);
	const root = createRoot(container);
	mountedRoots.push(root);
	const arabicValue = {
		type: "timeline",
		title: "تاريخ حقوق العمال",
		events: [
			{
				date: "1802",
				label: "أول قانون للمصانع",
				description: "وصف عربي طويل للحدث الأول في التسلسل الزمني",
			},
			{
				date: "1833",
				label: "تعيين المفتشين",
				description: "تعيين أول مفتشي المصانع",
			},
		],
		highlight: ["تعيين المفتشين"],
	};
	await act(async () => root.render(h(InlineTimeline, { value: arabicValue })));
	const figure = container.querySelector(
		'figure[data-lo-inline-ui="timeline"]',
	);
	assert.ok(figure);
	const ol = figure.querySelector("ol");
	assert.equal(
		ol.getAttribute("dir"),
		null,
		"ol inherits page dir rather than pinning ltr",
	);
	const firstLi = ol.firstElementChild;
	const liClasses = firstLi.className.split(WS_RE);
	for (const cls of liClasses) {
		assert.equal(
			PHYSICAL_EDGE_CLASS_RE.test(cls),
			false,
			`physical class ${cls} forbidden on RTL rail`,
		);
	}
	const firstLabelP = firstLi.querySelectorAll("p")[1];
	assert.ok(
		!firstLabelP.className.includes("text-accent"),
		"non-highlighted label uses ink, not accent",
	);
	const secondLabelP = ol.children[1].querySelectorAll("p")[1];
	assert.ok(
		secondLabelP.className.includes("text-accent") &&
			secondLabelP.className.includes("font-semibold"),
		"second item is highlighted in narrow RTL rail",
	);
});

test("locale switch refreshes localized timeline headers and disclosure summary", async () => {
	const c = await mountTimeline(incident(["14:20Z"]), 900);
	const card = c.querySelector("[data-lo-timeline-card]");
	assert.ok(card.textContent.includes("Wednesday"));
	try {
		await act(async () => {
			setLocale("fr");
		});
		assert.ok(card.textContent.includes("mercredi"));
		assert.ok(!card.textContent.includes("Wednesday"));
	} finally {
		await act(async () => {
			setLocale("en");
		});
	}
});

test("a visible highlight never displaces the first page, including the last full slot", async () => {
	for (const highlight of [["Event 1"], ["Event 2"], ["Event 4"], undefined]) {
		const c = await mountTimeline({ ...manyEvents(24), highlight }, 960);
		const rail = c.querySelector("[data-lo-timeline-scroller]");
		assert.equal(rail.scrollLeft, 0);
		assert.equal(rail.__scrollCalls, undefined);
	}
});

test("pager caption min-h-8, all-fit n=4 at 976 has no pager, real overflow pages to effective maxScroll", async () => {
	reducedMotion = false;
	// n=4 at 976: all cards fit inside viewport -> no pager, not tabbable, no horizontal scrollbar class.
	const c4fit = await mountTimeline(
		basePayload({
			title: "Workers' rights",
			events: SAMPLE.events.slice(0, 4),
			highlight: undefined,
		}),
		976,
	);
	const scFit = c4fit.querySelector("[data-lo-timeline-scroller]");
	assert.ok(scFit);
	assert.equal(
		c4fit.querySelector('button[aria-label="Previous events"]'),
		null,
	);
	assert.equal(c4fit.querySelector('button[aria-label="Next events"]'), null);
	assert.equal(scFit.getAttribute("tabindex"), null);
	assert.ok(scFit.className.includes("overflow-x-hidden"));
	assert.equal(scFit.querySelectorAll('button[tabindex="0"]').length, 1);
	assert.ok(!c4fit.querySelector("figcaption").className.includes("min-h-8"));

	// Narrow header also never carries min-h-8 (no pager on narrow rail).
	const cNarrow = await mountTimeline(
		basePayload({ title: "Workers' rights" }),
		420,
	);
	assert.ok(!cNarrow.querySelector("figcaption").className.includes("min-h-8"));

	// n=5 at 960 genuinely overflows -> min-h-8 on caption, Next pages one more slot.
	const c5 = await mountTimeline(
		basePayload({
			title: "Workers' rights",
			events: SAMPLE.events,
			highlight: undefined,
		}),
		960,
	);
	assert.ok(c5.querySelector("figcaption").className.includes("min-h-8"));
	const sc5 = c5.querySelector("[data-lo-timeline-scroller]");
	const prev5 = c5.querySelector('button[aria-label="Previous events"]');
	const next5 = c5.querySelector('button[aria-label="Next events"]');
	assert.ok(next5 && prev5);
	await act(async () => next5.click());
	assert.deepEqual(sc5.__scrollCalls.at(-1), { left: 240, behavior: "smooth" });
	// Within 1px of effective maxScroll Next disables (no dead click), Prev enables.
	act(() => {
		sc5.scrollLeft = 239.5;
		sc5.dispatchEvent(new window.Event("scroll"));
	});
	assert.equal(next5.disabled, true);
	assert.equal(prev5.disabled, false);
	// Prev from end clamps back to 0.
	await act(async () => prev5.click());
	assert.deepEqual(sc5.__scrollCalls.at(-1), { left: 0, behavior: "smooth" });

	// n=4 at 760 overflows by a fractional slot; reduced motion skips animation.
	const c4overflow = await mountTimeline(
		basePayload({
			title: "Workers' rights",
			events: SAMPLE.events.slice(0, 4),
			highlight: undefined,
		}),
		760,
	);
	const sc4o = c4overflow.querySelector("[data-lo-timeline-scroller]");
	const next4o = c4overflow.querySelector('button[aria-label="Next events"]');
	assert.ok(next4o && !next4o.disabled);
	assert.ok(
		c4overflow.querySelector("figcaption").className.includes("min-h-8"),
	);
	reducedMotion = true;
	try {
		await act(async () => next4o.click());
	} finally {
		reducedMotion = false;
	}
	assert.deepEqual(sc4o.__scrollCalls.at(-1), {
		left: 760 / 3,
		behavior: "auto",
	});
});
