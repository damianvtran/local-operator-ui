/**
 * Canvas markdown links: the click and the hover strip, driven through the
 * SHIPPED editor in jsdom.
 *
 *     node --test scripts/canvas-markdown-links.test.mjs
 *
 * The canvas half of the link affordances (`docs/design/canvas-markdown-links.md`).
 * A transcript anchor is standalone, so `classifyHref` calls a relative
 * destination `other`; a canvas document is a file on disk, so `brief.md`
 * resolves against the document's own directory. That resolver is pure and
 * asserted directly, then the click, the hover strip and its presses are driven
 * through the real `WysiwygMarkdownEditor` bundled from source by esbuild.
 *
 * WHAT THIS CAN AND CANNOT SEE. jsdom has no layout engine, so every box here is
 * stubbed (`box`/`lines` below) and the placement assertions are arithmetic; the
 * pixels are the real app's business. What it CAN see is the wiring - which
 * anchor a press resolves to, which effect a press reaches, which labels the
 * strip offers, and that nothing is written into the editor's undo scope.
 *
 * ISOLATION. No app, Electron or fork is booted: jsdom in this process,
 * `window.api` a stub this file owns, the conversation id synthetic
 * (`canvas-links-test`), and no path here is read from disk.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const ROOT = resolve(import.meta.dirname, "..");

/*
 * React DOM feature-detects input events at import time, so a document has to
 * exist before it is loaded - the same bootstrap the other jsdom suites use.
 */
const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
globalThis.localStorage = bootstrap.window.localStorage;
globalThis.sessionStorage = bootstrap.window.sessionStorage;
const { createRoot } = await import("react-dom/client");
after(() => {
	bootstrap.window.close();
	for (const name of ["window", "document", "localStorage", "sessionStorage"]) {
		Reflect.deleteProperty(globalThis, name);
	}
});

/* React stays out of the bundle so the mounted tree shares THIS React instance. */
const EXTERNAL = /^(react|react-dom|@tanstack\/react-query)(\/.*)?$/;
const BARE_SPECIFIER = /^[^./]/;
const CATALOGUE_SPECIFIER = /^\.\/catalogues\/.+\.json$/;
const ANY_MODULE = /.*/;
const CACHE_ROOT = join(ROOT, "node_modules", ".cache");
mkdirSync(CACHE_ROOT, { recursive: true });
const CACHE = mkdtempSync(
	join(CACHE_ROOT, `canvas-markdown-links-${process.pid}-`),
);
after(() => rmSync(CACHE, { recursive: true, force: true }));
const bundle = await build({
	stdin: {
		contents: `
			export { WysiwygMarkdownEditor } from "./src/renderer/src/features/chat/components/canvas/wysiwyg-markdown-editor";
			export { resolveCanvasHref } from "./src/renderer/src/features/chat/utils/canvas-link-target";
			export { linkToolbarModel, probeStateFor, resetProbeCache } from "./src/renderer/src/features/chat/utils/link-actions";
			export { useCanvasStore } from "./src/renderer/src/shared/store/canvas-store";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
		`,
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import", "module", "default"],
	define: { "import.meta.env": "__viteEnv" },
	banner: {
		js: 'const __viteEnv = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:45998" };',
	},
	plugins: [
		{
			name: "react-stays-out",
			setup(builder) {
				builder.onResolve({ filter: BARE_SPECIFIER }, (args) =>
					EXTERNAL.test(args.path) ? { path: args.path, external: true } : null,
				);
			},
		},
		{
			/*
			 * Bundle only the English catalogue. `keys.gen.ts` imports every supported
			 * locale (1698 JSON files, ~10 MB of messages) and `t()` falls back to the
			 * shipped English map anyway - the other locales are dead weight in a
			 * node process whose heap this suite shares with a 3,400-line editor.
			 */
			name: "english-catalogues-only",
			setup(builder) {
				builder.onResolve({ filter: CATALOGUE_SPECIFIER }, (args) =>
					args.importer.endsWith("/i18n/keys.gen.ts") &&
					!args.path.startsWith("./catalogues/en/")
						? { path: args.path, namespace: "empty-catalogue" }
						: null,
				);
				builder.onLoad(
					{ filter: ANY_MODULE, namespace: "empty-catalogue" },
					() => ({
						contents: "export default {};",
						loader: "js",
					}),
				);
			},
		},
	],
	minify: true,
	legalComments: "none",
	loader: { ".css": "empty" },
	alias: {
		"@assets": resolve(ROOT, "src/renderer/src/assets"),
		"@features": resolve(ROOT, "src/renderer/src/features"),
		"@renderer": resolve(ROOT, "src/renderer/src"),
		"@shared": resolve(ROOT, "src/renderer/src/shared"),
	},
	write: false,
});
mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, "canvas-markdown-links.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	WysiwygMarkdownEditor,
	resolveCanvasHref,
	linkToolbarModel,
	resetProbeCache,
	useCanvasStore,
	useUiPreferencesStore,
} = await import(pathToFileURL(bundlePath).href);

/* ------------------------------------------------------------------ the mount */

/**
 * A fresh document per test, with the globals the components reach for bare.
 *
 * The editor renders real `@shared` UI (Radix Select/Tooltip), so the shim is
 * the one the transcript suite uses plus the form/selection constructors those
 * primitives touch, `execCommand`/`queryCommandState` (the editor's formatting
 * commands call them), and a clipboard the Copy press can be read back from.
 */
function mountDom() {
	const dom = new JSDOM('<!doctype html><div id="root"></div>', {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const pendingTimers = new Set();
	const originals = new Map();
	const copied = [];
	const shims = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		HTMLAnchorElement: window.HTMLAnchorElement,
		HTMLButtonElement: window.HTMLButtonElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLFormElement: window.HTMLFormElement,
		HTMLSelectElement: window.HTMLSelectElement,
		HTMLSpanElement: window.HTMLSpanElement,
		HTMLDivElement: window.HTMLDivElement,
		HTMLParagraphElement: window.HTMLParagraphElement,
		SVGElement: window.SVGElement,
		DOMRect: window.DOMRect,
		Range: window.Range,
		DocumentFragment: window.DocumentFragment,
		Element: window.Element,
		Node: window.Node,
		NodeFilter: window.NodeFilter,
		Text: window.Text,
		Event: window.Event,
		InputEvent: window.InputEvent,
		MouseEvent: window.MouseEvent,
		CustomEvent: window.CustomEvent,
		KeyboardEvent: window.KeyboardEvent,
		MutationObserver: window.MutationObserver,
		requestAnimationFrame: (callback) => {
			const handle = window.setTimeout(() => {
				pendingTimers.delete(handle);
				callback(0);
			}, 0);
			pendingTimers.add(handle);
			return handle;
		},
		cancelAnimationFrame: (handle) => {
			pendingTimers.delete(handle);
			window.clearTimeout(handle);
		},
		getComputedStyle: window.getComputedStyle.bind(window),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		localStorage: window.localStorage,
		sessionStorage: window.sessionStorage,
		navigator: {
			clipboard: {
				writeText: async (text) => {
					copied.push(text);
				},
			},
		},
		IS_REACT_ACT_ENVIRONMENT: true,
		matchMedia: (query) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener() {},
			removeListener() {},
			addEventListener() {},
			removeEventListener() {},
			dispatchEvent: () => false,
		}),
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
		value: shims.matchMedia,
	});
	window.document.queryCommandState = () => false;
	window.document.queryCommandValue = () => "";
	window.document.execCommand = () => true;
	const root = createRoot(window.document.getElementById("root"));
	return {
		window,
		document: window.document,
		copied,
		restore() {
			for (const handle of pendingTimers) window.clearTimeout(handle);
			pendingTimers.clear();
			root.unmount();
			dom.window.close();
			for (const [key, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		},
		render: async (element) => {
			act(() => {
				root.render(element);
			});
			await act(async () => {});
		},
		dispatch: async (target, type, init = {}) => {
			const EventCtor =
				type === "keydown"
					? window.KeyboardEvent
					: type === "click" ||
							type.startsWith("mouse") ||
							type.startsWith("pointer")
						? window.MouseEvent
						: window.Event;
			const event = new EventCtor(type, {
				bubbles: true,
				cancelable: true,
				...init,
			});
			act(() => {
				target.dispatchEvent(event);
			});
			return event;
		},
	};
}

/* ------------------------------------------------------------------ fixtures */

const CONVERSATION = "canvas-links-test";
const DOC_PATH = "/tmp/lo-canvas-notes/notes.md";
const BRIEF = "/tmp/lo-canvas-notes/brief.md";
const PLAN = "/tmp/shared/plan.md";
const GONE = "/tmp/lo-canvas-notes/gone.md";
const ARCHIVE = "/tmp/lo-canvas-notes/archive.zip";
const SITE = "https://example.com/docs";

const CONTENT = [
	"See [brief](brief.md) and [plan](../shared/plan.md) and [site](https://example.com/docs).",
	"",
	"Also [jump](#heading), [mail](mailto:someone@example.com), [gone](gone.md), [archive](archive.zip).",
].join("\n");

const documentFor = (content = CONTENT, path = DOC_PATH) => ({
	id: path,
	title: path.split("/").pop(),
	path,
	type: "markdown",
	content,
});

/**
 * `probeFiles`, `readFile`, `openFile`, `openExternal` and `showItemInFolder`
 * recorded on one object so each assertion reads what a press actually reached.
 * `gone.md` is the only missing path; everything else is a small existing file.
 */
function stubApi(window) {
	const calls = {
		probe: [],
		read: [],
		opened: [],
		external: [],
		revealed: [],
	};
	window.api = {
		probeFiles: async (paths) => {
			calls.probe.push([...paths]);
			return paths.map((input) => ({
				input,
				resolved: input,
				exists: input !== GONE,
				isFile: true,
				sizeBytes: 1024,
				mtimeMs: 1_760_000_000_000,
			}));
		},
		readFile: async (target, encoding) => {
			calls.read.push({ target, encoding });
			return { success: true, data: `${target}|${encoding}` };
		},
		openFile: async (target) => {
			calls.opened.push(target);
			return { ok: true, resolved: target };
		},
		openExternal: async (url) => {
			calls.external.push(url);
			return { ok: true };
		},
		showItemInFolder: async (target) => {
			calls.revealed.push(target);
			return { ok: true };
		},
	};
	return calls;
}

/* --------------------------------------------------------- stubbed geometry */

const rect = (left, top, width, height) => ({
	left,
	top,
	width,
	height,
	right: left + width,
	bottom: top + height,
	x: left,
	y: top,
	toJSON() {
		return { left, top, width, height };
	},
});

const box = (element, value) => {
	element.getBoundingClientRect = () => value;
	return element;
};

const lines = (element, ...values) => {
	element.getClientRects = () => values;
	return element;
};

const DEFAULT_BOX = rect(100, 100, 120, 20);
const DEFAULT_SIZE = { width: 28, height: 28 };
const CONTROL_BOX = rect(0, 0, 120, 32);
/** The editor's reading column, its relative container and the window. */
const CONTAINER_BOX = rect(40, 100, 944, 600);
const SCROLLER_BOX = rect(40, 100, 944, 600);

/**
 * A default box and size for every element, stubbed at the prototype.
 *
 * jsdom reports 0x0 for everything; Radix's tooltip positioning retries while a
 * reference has no box, so a plausible default keeps the mount cheap. Each test
 * that asserts geometry overrides the elements it measures through the
 * own-property writes above.
 */
function stubLayout(window, controlSize = CONTROL_BOX) {
	const proto = window.HTMLElement.prototype;
	proto.getBoundingClientRect = () => DEFAULT_BOX;
	for (const [name, fallback] of [
		["offsetWidth", DEFAULT_SIZE.width],
		["offsetHeight", DEFAULT_SIZE.height],
	]) {
		Object.defineProperty(proto, name, {
			configurable: true,
			get() {
				return this.hasAttribute("data-lo-link-toolbar")
					? controlSize[name === "offsetWidth" ? "width" : "height"]
					: fallback;
			},
		});
	}
}

const placementOf = (document) => {
	const strip = document.querySelector("[data-lo-link-toolbar]");
	if (!strip) return null;
	return {
		top: Number.parseFloat(strip.style.top),
		left: Number.parseFloat(strip.style.left),
		classes: strip.className,
	};
};

const stripOf = (document) => document.querySelector("[data-lo-link-toolbar]");

const buttonLabels = (document) =>
	stripOf(document)
		? [...stripOf(document).querySelectorAll("button")].map((button) =>
				button.getAttribute("aria-label"),
			)
		: null;

const button = (document, label) => {
	const found = document.querySelector(
		`[data-lo-link-toolbar] button[aria-label="${label}"]`,
	);
	assert.ok(found, `the strip must offer ${label}`);
	return found;
};

const INVISIBLE_CLASS = /\binvisible\b/;
const MISSING_NOTE_START = /^No file at /;

/** `HOVER_DWELL_MS` plus slack; the dwell is 120ms and the probe lands after. */
const HOVER_DWELL_WAIT_MS = 160;
const settle = (ms = 0) =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});

/* ----------------------------------------------------- the rendered pipeline */

let frame;
beforeEach(() => {
	frame = mountDom();
	// The probe cache is module-level on purpose; a previous test's answer must
	// not decide this one's matrix.
	resetProbeCache();
	useCanvasStore.setState({ conversations: {} });
	useUiPreferencesStore.setState({ isRightCanvasOpen: false });
});
afterEach(() => {
	frame?.restore();
});

/**
 * Render the real editor inside a query provider (its selection strip's speech
 * hooks read one) and stub the layout before the mount so Radix has boxes.
 */
async function renderEditor({ content = CONTENT, props = {} } = {}) {
	stubLayout(frame.window);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await frame.render(
		React.createElement(
			QueryClientProvider,
			{ client },
			React.createElement(WysiwygMarkdownEditor, {
				document: documentFor(content),
				...props,
			}),
		),
	);
	const editor = frame.document.querySelector("[data-wysiwyg-editor-root]");
	assert.ok(editor, "the editor must mount");
	return editor;
}

const anchorFor = (editor, text) => {
	const anchor = [...editor.querySelectorAll("a")].find(
		(candidate) => candidate.textContent === text,
	);
	assert.ok(anchor, `no anchor labelled ${text}`);
	return anchor;
};

/**
 * Rest the pointer on an anchor for longer than the dwell.
 *
 * The anchor's line box and the editor's container/scroller boxes are stubbed
 * because jsdom has no layout; `line` is the anchor's own `getClientRects`
 * answer, which is what the placement reads.
 */
async function hoverAnchor(
	editor,
	anchor,
	{ line = rect(120, 200, 80, 18), x = 130, y = 205 } = {},
) {
	const container = editor.parentElement;
	const scroller = container?.parentElement;
	assert.ok(container && scroller, "the editor sits in its container/scroller");
	box(container, CONTAINER_BOX);
	box(scroller, SCROLLER_BOX);
	lines(anchor, line);
	await frame.dispatch(anchor, "pointerover", { clientX: x, clientY: y });
	return { container, scroller };
}

const canvasState = () => useCanvasStore.getState().conversations[CONVERSATION];

test("pure resolver: URLs, file:// URLs and rooted paths are the classifier's answers", () => {
	assert.equal(resolveCanvasHref(null, DOC_PATH), null);
	assert.equal(resolveCanvasHref("", DOC_PATH), null);
	assert.deepEqual(resolveCanvasHref(SITE, DOC_PATH), {
		kind: "url",
		target: SITE,
	});
	assert.deepEqual(resolveCanvasHref("http://example.com/x?y=1", DOC_PATH), {
		kind: "url",
		target: "http://example.com/x?y=1",
	});
	assert.deepEqual(resolveCanvasHref("file:///tmp/a%20b.pdf", DOC_PATH), {
		kind: "file",
		target: "/tmp/a b.pdf",
	});
	assert.deepEqual(
		resolveCanvasHref("file://other-host/share/x.pdf", DOC_PATH),
		{ kind: "other", target: "file://other-host/share/x.pdf" },
	);
	assert.deepEqual(resolveCanvasHref("~/x/report.xlsx", DOC_PATH), {
		kind: "file",
		target: "~/x/report.xlsx",
	});
	assert.deepEqual(resolveCanvasHref("/abs/path.md", DOC_PATH), {
		kind: "file",
		target: "/abs/path.md",
	});
	assert.deepEqual(resolveCanvasHref("/abs/a%20b.md", DOC_PATH), {
		kind: "file",
		target: "/abs/a b.md",
	});
	assert.deepEqual(resolveCanvasHref("#heading", DOC_PATH), {
		kind: "other",
		target: "#heading",
	});
	assert.deepEqual(resolveCanvasHref("mailto:a@b.c", DOC_PATH), {
		kind: "other",
		target: "mailto:a@b.c",
	});
	assert.deepEqual(resolveCanvasHref("javascript:alert(1)", DOC_PATH), {
		kind: "other",
		target: "javascript:alert(1)",
	});
	assert.deepEqual(resolveCanvasHref("ftp://host/a.pdf", DOC_PATH), {
		kind: "other",
		target: "ftp://host/a.pdf",
	});
});

test("pure resolver: a relative href resolves against the document's directory", () => {
	assert.deepEqual(resolveCanvasHref("brief.md", DOC_PATH), {
		kind: "file",
		target: BRIEF,
	});
	assert.deepEqual(resolveCanvasHref("./brief.md", DOC_PATH), {
		kind: "file",
		target: BRIEF,
	});
	assert.deepEqual(resolveCanvasHref("../shared/plan.md", DOC_PATH), {
		kind: "file",
		target: PLAN,
	});
	assert.deepEqual(
		resolveCanvasHref("../../../../outside.md", DOC_PATH),
		{ kind: "file", target: "/outside.md" },
		"`..` stops at the root instead of climbing above it",
	);
	assert.deepEqual(resolveCanvasHref("sub/../brief.md", DOC_PATH), {
		kind: "file",
		target: BRIEF,
	});
	assert.deepEqual(resolveCanvasHref("my%20brief.md", DOC_PATH), {
		kind: "file",
		target: "/tmp/lo-canvas-notes/my brief.md",
	});
	assert.deepEqual(resolveCanvasHref("100%25.md", DOC_PATH), {
		kind: "file",
		target: "/tmp/lo-canvas-notes/100%.md",
	});
	assert.deepEqual(resolveCanvasHref("caf%C3%A9.md", DOC_PATH), {
		kind: "file",
		target: "/tmp/lo-canvas-notes/café.md",
	});
	assert.deepEqual(resolveCanvasHref("50%2.md", DOC_PATH), {
		kind: "file",
		target: "/tmp/lo-canvas-notes/50%2.md",
	});
	assert.deepEqual(resolveCanvasHref("x.md", "~/notes/doc.md"), {
		kind: "file",
		target: "~/notes/x.md",
	});
	assert.deepEqual(resolveCanvasHref("x.md", "/doc.md"), {
		kind: "file",
		target: "/x.md",
	});
	/* No resolvable document path: a relative token stays inert. */
	assert.deepEqual(resolveCanvasHref("brief.md", undefined), {
		kind: "other",
		target: "brief.md",
	});
	assert.deepEqual(resolveCanvasHref("brief.md", "artifact:abc123"), {
		kind: "other",
		target: "brief.md",
	});
});

test("pure model: omitQuote drops Quote and the default keeps the transcript's matrix", () => {
	const file = {
		kind: "file",
		target: BRIEF,
		probe: {
			exists: true,
			isFile: true,
			resolved: BRIEF,
			sizeBytes: 10,
			mtimeMs: 1,
		},
		canOpenInCanvas: true,
	};
	const transcript = linkToolbarModel({ ...file, quotable: false });
	assert.deepEqual(
		transcript?.actions.map((entry) => entry.id),
		["copy", "open", "open-default", "open-folder", "quote"],
		"the default is still the transcript's matrix",
	);
	const canvas = linkToolbarModel({
		...file,
		quotable: false,
		omitQuote: true,
	});
	assert.deepEqual(
		canvas?.actions.map((entry) => entry.label),
		["Copy path", "Open in canvas", "Open in default app", "Open folder"],
	);
	const url = linkToolbarModel({
		kind: "url",
		target: SITE,
		probe: null,
		quotable: false,
		canOpenInCanvas: false,
		omitQuote: true,
	});
	assert.deepEqual(
		url?.actions.map((entry) => entry.label),
		["Copy link", "Open in browser"],
	);
	const missing = linkToolbarModel({
		...file,
		probe: {
			exists: false,
			isFile: true,
			resolved: BRIEF,
			sizeBytes: null,
			mtimeMs: null,
		},
		quotable: false,
		omitQuote: true,
	});
	assert.deepEqual(
		missing?.actions.map((entry) => entry.id),
		["copy"],
	);
	assert.match(missing?.note ?? "", MISSING_NOTE_START);
});

test("a press on a local-file link opens it as a canvas tab", async () => {
	const calls = stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const brief = anchorFor(editor, "brief");
	const press = await frame.dispatch(brief, "click", { detail: 1 });
	assert.equal(
		press.defaultPrevented,
		true,
		"the anchor's default must be cancelled",
	);
	await settle();
	await settle();
	const state = canvasState();
	assert.ok(state, "the pane must have canvas state");
	assert.equal(state.selectedTabId, BRIEF);
	assert.deepEqual(
		state.openTabs.map((tab) => tab.id),
		[BRIEF],
	);
	assert.equal(state.files.at(-1).content, `${BRIEF}|utf-8`);
	assert.deepEqual(
		calls.opened,
		[],
		"the OS must not be asked for a file the canvas took",
	);
	assert.equal(
		useUiPreferencesStore.getState().isRightCanvasOpen,
		true,
		"the right-hand slot must be claimed",
	);

	/* A relative href one level up resolves against the document's directory. */
	const plan = anchorFor(editor, "plan");
	await frame.dispatch(plan, "click", { detail: 1 });
	await settle();
	await settle();
	assert.deepEqual(
		canvasState().openTabs.map((tab) => tab.id),
		[BRIEF, PLAN],
		"`../shared/plan.md` resolved against /tmp/lo-canvas-notes",
	);
});

test("a press on a URL opens it in the system browser and never window.open", async () => {
	const calls = stubApi(frame.window);
	const windowOpened = [];
	frame.window.open = (...args) => {
		windowOpened.push(args);
		return null;
	};
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const site = anchorFor(editor, "site");
	const press = await frame.dispatch(site, "click", { detail: 1 });
	assert.equal(press.defaultPrevented, true);
	await settle();
	await settle();
	assert.deepEqual(calls.external, [SITE]);
	assert.deepEqual(
		windowOpened,
		[],
		"the old dblclick window.open path must be gone",
	);
	assert.deepEqual(calls.opened, []);
	assert.equal(canvasState(), undefined);
});

test("Option/Alt+click is not intercepted, so the link stays editable", async () => {
	const calls = stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const brief = anchorFor(editor, "brief");
	const press = await frame.dispatch(brief, "click", {
		detail: 1,
		altKey: true,
	});
	assert.equal(press.defaultPrevented, false);
	await settle();
	assert.deepEqual(calls.opened, []);
	assert.equal(canvasState(), undefined);
});

test("a drag that ends on the link, or a second press of a double-click, does not open it", async () => {
	const calls = stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const brief = anchorFor(editor, "brief");

	/* A live highlight touching the anchor is a selection gesture. */
	const range = frame.document.createRange();
	range.selectNodeContents(brief);
	const selection = frame.window.getSelection();
	selection.removeAllRanges();
	selection.addRange(range);
	const dragging = await frame.dispatch(brief, "click", { detail: 1 });
	assert.equal(dragging.defaultPrevented, true);
	await settle();
	assert.deepEqual(calls.opened, []);
	assert.equal(canvasState(), undefined);

	/* The drag guard holds for a URL too: no browser hand-off mid-selection. */
	const site = anchorFor(editor, "site");
	const urlRange = frame.document.createRange();
	urlRange.selectNodeContents(site);
	selection.removeAllRanges();
	selection.addRange(urlRange);
	const draggingUrl = await frame.dispatch(site, "click", { detail: 1 });
	assert.equal(draggingUrl.defaultPrevented, true);
	await settle();
	assert.deepEqual(calls.external, []);
	selection.removeAllRanges();

	/* The second press of a double-click is not a second press of the link. */
	const second = await frame.dispatch(brief, "click", { detail: 2 });
	assert.equal(second.defaultPrevented, true);
	await settle();
	assert.deepEqual(calls.opened, []);
	assert.equal(canvasState(), undefined);
});

test("an `other` href is left alone, and a link the canvas cannot show falls back to the OS", async () => {
	const calls = stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const jump = anchorFor(editor, "jump");
	const inertPress = await frame.dispatch(jump, "click", { detail: 1 });
	assert.equal(
		inertPress.defaultPrevented,
		false,
		"a fragment link is `other`, so the app does not handle the press",
	);
	await settle();
	assert.deepEqual(calls.external, []);
	assert.equal(canvasState(), undefined);

	/* A `.zip` has no viewer: the canvas refuses and the OS takes the path. */
	const archive = anchorFor(editor, "archive");
	const press = await frame.dispatch(archive, "click", { detail: 1 });
	assert.equal(press.defaultPrevented, true);
	await settle();
	await settle();
	assert.deepEqual(calls.opened, [ARCHIVE]);
	assert.equal(
		canvasState(),
		undefined,
		"no dead tab for a type with no viewer",
	);
});

test("without a conversationId the editor is unchanged: no click handling and no strip", async () => {
	const calls = stubApi(frame.window);
	const editor = await renderEditor();
	const jump = anchorFor(editor, "jump");
	const press = await frame.dispatch(jump, "click", { detail: 1 });
	assert.equal(press.defaultPrevented, false);
	const brief = anchorFor(editor, "brief");
	await hoverAnchor(editor, brief);
	await settle(HOVER_DWELL_WAIT_MS + 40);
	assert.equal(
		stripOf(frame.document),
		null,
		"no strip where there is no pane",
	);
	await frame.dispatch(brief, "click", { detail: 1 });
	await settle();
	assert.deepEqual(calls.opened, []);
	assert.deepEqual(calls.external, []);
	assert.equal(canvasState(), undefined);
});

test("hover dwell raises the strip with the transcript's matrix minus Quote, and writes nothing into the editor", async () => {
	const calls = stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const brief = anchorFor(editor, "brief");
	const before = editor.innerHTML;

	await hoverAnchor(editor, brief);
	/* Before the dwell elapses, a sweep raises nothing. */
	assert.equal(stripOf(frame.document), null, "no strip before the dwell");
	await settle(HOVER_DWELL_WAIT_MS);
	await settle();

	const strip = stripOf(frame.document);
	assert.ok(strip, "the strip must be raised after the dwell");
	assert.equal(strip.getAttribute("aria-label"), "Actions for brief.md");
	assert.equal(strip.getAttribute("role"), "toolbar");
	assert.deepEqual(buttonLabels(frame.document), [
		"Copy path",
		"Open in canvas",
		"Open in default app",
		"Open folder",
	]);
	/*
	 * The probe is asked for the RESOLVED path, not the spelling the markdown
	 * wrote: the strip's liveness is the file's.
	 */
	assert.ok(
		calls.probe.some((batch) => batch.includes(BRIEF)),
		"the probe must be asked about the resolved path",
	);
	assert.ok(
		!calls.probe.some((batch) => batch.includes("brief.md")),
		"and never about the relative spelling",
	);
	assert.equal(
		editor.innerHTML,
		before,
		"hovering must not write a single attribute into the undo scope",
	);
	assert.equal(brief.hasAttribute("data-lo-kind"), false);
});

test("the strip's presses reach the link's own effects: copy, canvas, default app, folder", async () => {
	const calls = stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const brief = anchorFor(editor, "brief");
	await hoverAnchor(editor, brief);
	await settle(HOVER_DWELL_WAIT_MS);
	await settle();

	/* Copy copies the target the press acts on: the resolved path. */
	await frame.dispatch(button(frame.document, "Copy path"), "click");
	await settle();
	assert.deepEqual(frame.copied, [BRIEF]);
	assert.ok(
		frame.document.querySelector(
			'[data-lo-link-toolbar] button[aria-label="Copied"]',
		),
		"the pressed Copy reports itself",
	);

	await frame.dispatch(button(frame.document, "Open in canvas"), "click");
	await settle();
	await settle();
	assert.deepEqual(calls.opened, [], "Open in canvas never asks the OS");
	assert.equal(canvasState()?.selectedTabId, BRIEF);

	await frame.dispatch(button(frame.document, "Open in default app"), "click");
	await settle();
	assert.deepEqual(calls.opened, [BRIEF]);

	await frame.dispatch(button(frame.document, "Open folder"), "click");
	await settle();
	assert.deepEqual(calls.revealed, [BRIEF]);
});

test("a URL's strip offers Copy link and Open in browser, and copies the href", async () => {
	const calls = stubApi(frame.window);
	const windowOpened = [];
	frame.window.open = (...args) => {
		windowOpened.push(args);
		return null;
	};
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const site = anchorFor(editor, "site");
	await hoverAnchor(editor, site);
	await settle(HOVER_DWELL_WAIT_MS);
	await settle();

	assert.equal(
		stripOf(frame.document)?.getAttribute("aria-label"),
		"Actions for docs",
	);
	assert.deepEqual(buttonLabels(frame.document), [
		"Copy link",
		"Open in browser",
	]);

	await frame.dispatch(button(frame.document, "Copy link"), "click");
	await settle();
	assert.deepEqual(frame.copied, [SITE]);

	await frame.dispatch(button(frame.document, "Open in browser"), "click");
	await settle();
	await settle();
	assert.deepEqual(calls.external, [SITE]);
	assert.deepEqual(windowOpened, []);
});

test("a missing path says why instead of offering a press that would do nothing", async () => {
	stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const gone = anchorFor(editor, "gone");
	await hoverAnchor(editor, gone);
	await settle(HOVER_DWELL_WAIT_MS);
	await settle();

	assert.deepEqual(buttonLabels(frame.document), ["Copy path"]);
	const note = stripOf(frame.document)?.querySelector("span");
	assert.ok(note, "the strip must carry the reason");
	assert.equal(note.textContent, "No file at …/lo-canvas-notes/gone.md");
	assert.equal(note.getAttribute("title"), `No file at ${GONE}`);
});

test("a type with no viewer keeps the single Open, and a fragment link raises nothing", async () => {
	stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const archive = anchorFor(editor, "archive");
	await hoverAnchor(editor, archive);
	await settle(HOVER_DWELL_WAIT_MS);
	await settle();
	assert.deepEqual(buttonLabels(frame.document), [
		"Copy path",
		"Open",
		"Open folder",
	]);

	/* `other` raises nothing: the strip goes when the pointer moves to one. */
	const jump = anchorFor(editor, "jump");
	lines(jump, rect(120, 260, 60, 18));
	await frame.dispatch(jump, "pointerover", { clientX: 130, clientY: 265 });
	assert.equal(
		stripOf(frame.document),
		null,
		"a fragment link is not a subject",
	);
	await settle(HOVER_DWELL_WAIT_MS + 40);
	assert.equal(stripOf(frame.document), null);
});

test("the strip sits above the link, flips below, clamps to the viewport and hides when scrolled out", async () => {
	stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const brief = anchorFor(editor, "brief");

	/* Room above: 8px clear of the anchor's first line, clamped inside the column. */
	const { scroller } = await hoverAnchor(editor, brief, {
		line: rect(80, 200, 120, 20),
	});
	await settle(HOVER_DWELL_WAIT_MS);
	await settle();
	let placed = placementOf(frame.document);
	assert.ok(placed, "the strip must be placed");
	/*
	 * placeQuoteControl: above -> top = line.top - gap - height = 200 - 8 - 32 = 160;
	 * left = clamp(line.left, limits) = 80. The strip's origin is the relative
	 * container (40, 100), so the container-relative offsets are 60 and 40.
	 */
	assert.equal(placed.top, 60);
	assert.equal(placed.left, 40);
	assert.doesNotMatch(placed.classes, INVISIBLE_CLASS);

	/* No room above: it flips below the anchor's last line. */
	lines(brief, rect(80, 108, 120, 20));
	await frame.dispatch(scroller, "scroll");
	await settle(20);
	placed = placementOf(frame.document);
	/*
	 * first.top = 108: roomAbove (108 - 8 - 32 = 68 < 100) fails, so below:
	 * last.bottom + gap = 128 + 8 = 136; container top 100 -> 36.
	 */
	assert.equal(placed?.top, 36);
	assert.equal(placed?.left, 40);

	/* Clamped horizontally to the scroller's right edge (1024 is the window). */
	lines(brief, rect(960, 200, 100, 20));
	await frame.dispatch(scroller, "scroll");
	await settle(20);
	placed = placementOf(frame.document);
	/* limits.right = 40 + 944 = 984; left = 984 - 120 = 864; minus container 40 = 824. */
	assert.equal(placed?.left, 824);

	/* The anchor's line scrolls out of the viewport: the strip is hidden. */
	lines(brief, rect(80, 40, 120, 20));
	await frame.dispatch(scroller, "scroll");
	await settle(20);
	assert.match(placementOf(frame.document)?.classes ?? "", INVISIBLE_CLASS);
});

test("the pointer may cross the gap to the strip; Escape dismisses it; a selection yields to the editor's strip", async () => {
	stubApi(frame.window);
	const editor = await renderEditor({
		props: { conversationId: CONVERSATION },
	});
	const brief = anchorFor(editor, "brief");
	const { container } = await hoverAnchor(editor, brief, {
		line: rect(200, 300, 120, 20),
		x: 250,
		y: 305,
	});
	await settle(HOVER_DWELL_WAIT_MS);
	await settle();
	const strip = stripOf(frame.document);
	assert.ok(strip);
	/* The anchor's and strip's own boxes, which the corridor reads. */
	box(brief, rect(200, 300, 120, 20));
	box(strip, rect(200, 258, 120, 32));

	/* A sample in the 8px gap between the link and its strip keeps the subject. */
	await frame.dispatch(container, "pointerover", {
		clientX: 250,
		clientY: 290,
	});
	assert.ok(stripOf(frame.document), "the gap must keep the strip");

	/* The prose below the link is outside the corridor. */
	await frame.dispatch(container, "pointerover", {
		clientX: 250,
		clientY: 380,
	});
	assert.equal(stripOf(frame.document), null, "the prose must dismiss it");

	/* Escape dismisses a pointer-raised strip from wherever focus is. */
	await frame.dispatch(brief, "pointerover", { clientX: 250, clientY: 305 });
	await settle(HOVER_DWELL_WAIT_MS);
	await settle();
	assert.ok(stripOf(frame.document));
	await frame.dispatch(frame.document, "keydown", { key: "Escape" });
	assert.equal(stripOf(frame.document), null);

	/* A live highlight yields to the editor's own selection strip. */
	const range = frame.document.createRange();
	range.selectNodeContents(brief);
	const selection = frame.window.getSelection();
	selection.removeAllRanges();
	selection.addRange(range);
	await frame.dispatch(frame.document, "selectionchange");
	await frame.dispatch(brief, "pointerover", { clientX: 250, clientY: 305 });
	await settle(HOVER_DWELL_WAIT_MS + 40);
	assert.equal(
		stripOf(frame.document),
		null,
		"a non-collapsed selection hides the link strip",
	);
});
