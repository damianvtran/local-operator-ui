/**
 * The incremental streaming render, held to the full parse.
 *
 *     node --test scripts/streaming-markdown-parity.test.mjs
 *
 * WHY THIS FILE EXISTS. The transcript's streaming row now renders with
 * `StreamingMarkdown` and hands the settled message to `MarkdownRenderer`
 * (`canonical-transcript.tsx`), because the whole-message re-parse costs
 * O(message) per flush and that is what the operator reported as choppy
 * streaming. The change has one hazard, and it is not performance: an
 * incremental renderer that is almost right paints text that is correct while
 * streaming and DIFFERENT once the stream settles, which a reader sees as the
 * message changing under their eyes. So three properties are pinned here, on a
 * corpus of the constructs real agent output is made of — code fences (one of
 * which opens in one flush and closes several later), tables, nested and loose
 * lists, blockquotes, inline emphasis, inline code, links, inline math, and a
 * paragraph that is still open when the stream ends:
 *
 *   1. THE SPLIT LOSES NOTHING AND REORDERS NOTHING. At every flush, the
 *      scanner's closed blocks each appear in the source in order, with only
 *      blank runs between them, and the tail is exactly the remaining suffix.
 *      That is the partition invariant: every non-blank character of the source
 *      is in exactly one block or in the tail.
 *   2. ALREADY-PAINTED GROUPS NEVER CHANGE. Each closed block's source is
 *      byte-identical at every later flush — the premise the memoisation rests
 *      on. A block whose text could still change is a block the reader would
 *      watch change.
 *   3. THE SETTLED PAINT IS THE FULL PARSE. When the row stops streaming, its
 *      markup equals `MarkdownRenderer`'s render of the same string as a fresh
 *      element, byte for byte. This is the anti-jump rule: whatever the
 *      incremental path showed mid-flight, what a reader is left with is the
 *      same output the whole-message renderer has always produced.
 *
 * Plus two per-construct checks the corpus is chosen for: the in-flight TAIL
 * preserves literal payload text (trailing whitespace is clipped; a pending
 * ordinary-prose blank separator becomes paragraph layout rather than an
 * extra pre-wrap line box), and every construct's payload text is present in
 * order in the painted DOM at every flush.
 *
 * WHAT THIS FILE CANNOT SEE. jsdom has no layout engine and no compositor, so
 * a green run here is not a frame and says nothing about frame pacing; it is
 * not visual evidence and does not claim to be. The perceived-smoothness
 * measurement is the jsdom Profiler harness reported on the pull request.
 *
 * ISOLATION. Nothing boots the app, a fork or Electron: jsdom in this process,
 * a synthetic document, no session and no path read from disk.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const ROOT = resolve(import.meta.dirname, "..");

/* React DOM feature-detects the document at import time, so the document has to
 * exist before react-dom is loaded. */
const bootstrap = new JSDOM("<!doctype html>", { url: "http://localhost/" });
globalThis.window = bootstrap.window;
globalThis.document = bootstrap.window.document;
globalThis.localStorage = bootstrap.window.localStorage;
globalThis.sessionStorage = bootstrap.window.sessionStorage;
const { createRoot } = await import("react-dom/client");

/* React stays out of the bundle so the mounted tree shares THIS React instance. */
const EXTERNAL = /^(react|react-dom|@tanstack\/react-query)(\/.*)?$/;
const BARE_SPECIFIER = /^[^./]/;
const CACHE = resolve(
	ROOT,
	"node_modules",
	".cache",
	"streaming-markdown-parity",
);
mkdirSync(CACHE, { recursive: true });
const bundle = await build({
	stdin: {
		contents: `
			export { ChecklistContext, createChecklist, checklistMarkers } from "./src/renderer/src/features/chat/components/checklist";
			export { MarkdownRenderer, StreamingMarkdown, streamingRenderStats } from "./src/renderer/src/features/chat/components/markdown-renderer";
			export { desktopResult } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { ProjectMarkdown } from "./src/renderer/src/features/projects/project-markdown";
			export { TeamBridgeMarkdown } from "./src/renderer/src/features/team-bridge/team-bridge-markdown";
			export { createBlockScanner, scanMarkdownBlocks, trimmedEndLength } from "./src/renderer/src/features/chat/utils/markdown-blocks";
			export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
			export { applyEvent, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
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
	],
	loader: { ".css": "empty" },
	alias: {
		"@assets": resolve(ROOT, "src/renderer/src/assets"),
		"@features": resolve(ROOT, "src/renderer/src/features"),
		"@renderer": resolve(ROOT, "src/renderer/src"),
		"@shared": resolve(ROOT, "src/renderer/src/shared"),
	},
	write: false,
});
const bundlePath = resolve(CACHE, "streaming-markdown-parity.mjs");
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	ChecklistContext,
	createChecklist,
	checklistMarkers,
	MarkdownRenderer,
	StreamingMarkdown,
	streamingRenderStats,
	desktopResult,
	ProjectMarkdown,
	TeamBridgeMarkdown,
	createBlockScanner,
	scanMarkdownBlocks,
	CanonicalTranscript,
	applyEvent,
	EMPTY_TRANSCRIPT,
} = await import(pathToFileURL(bundlePath).href);

const createElement = React.createElement;

/* ------------------------------------------------------------- the document */

function mountDom() {
	const dom = new JSDOM('<!doctype html><div id="root"></div>', {
		url: "http://localhost/",
		pretendToBeVisual: true,
	});
	const { window } = dom;
	const originals = new Map();
	const shims = {
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		NodeFilter: window.NodeFilter,
		MutationObserver: window.MutationObserver,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		getComputedStyle: window.getComputedStyle.bind(window),
		IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		localStorage: window.localStorage,
		sessionStorage: window.sessionStorage,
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
		requestAnimationFrame: (cb) => window.setTimeout(() => cb(0), 0),
		cancelAnimationFrame: (h) => window.clearTimeout(h),
	};
	for (const [key, value] of Object.entries(shims)) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}
	window.matchMedia = shims.matchMedia;
	return {
		window,
		restore() {
			window.close();
			for (const [key, descriptor] of originals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		},
	};
}

/* ----------------------------------------------------------------- the corpus */

/**
 * Every construct the guard exists for, and why each is here:
 *
 * - `fences` opens a fenced block in one flush and closes it several later,
 *   with a second fence after it — the split hazard the scanner's lookahead
 *   exists for.
 * - `lists` carries a loose list (blank line between items) and a nested list.
 * - `table`, `quote` and `math` are the block constructs whose parse depends on
 *   context.
 * - `links` carries inline links, an autolink and a path-shaped token.
 * - `refs` carries a link-reference definition AFTER the paragraph that uses
 *   it — the scanner's own documented limitation, whose settle is what this
 *   test holds it to.
 * - `open-tail` ends mid-paragraph, so the last block is still open when the
 *   stream stops: the tail-clipping rule and the handover both get exercised on
 *   it.
 */
const CORPUS = [
	{
		name: "fences",
		payload: ["const trimmed", "return hasValue", "second fence"],
		text: [
			"Here is the helper.",
			"",
			"```ts",
			"export function example(input: string): number {",
			"\tconst trimmed = input.trim();",
			"\tconst hasValue = trimmed.length > 0;",
			"\treturn hasValue ? trimmed.length : 0;",
			"}",
			"```",
			"",
			"And the second fence:",
			"",
			"~~~",
			"plain text",
			"still the second fence",
			"~~~",
			"",
			"Done.",
		].join("\n"),
	},
	{
		name: "lists",
		payload: ["First item", "Second item", "Nested child", "Fourth item"],
		text: [
			"- First item, with **emphasis** and `code`",
			"",
			"- Second item, wrapping onto",
			"  a continuation line",
			"  - Nested child one",
			"  - Nested child two",
			"",
			"- Fourth item",
			"",
			"1. ordered one",
			"2. ordered two",
		].join("\n"),
	},
	{
		name: "table",
		payload: ["column A", "column B", "one", "three", "four"],
		text: [
			"| column A | column B |",
			"| --- | --- |",
			"| one | two |",
			"| three | four |",
		].join("\n"),
	},
	{
		name: "quote",
		payload: ["quoted sentence", "inner item"],
		text: [
			"> A quoted sentence that wraps onto a second line,",
			">",
			"> - inner item",
		].join("\n"),
	},
	{
		name: "math",
		payload: ["x + y", "a^2 + b^2"],
		text: [
			"Inline math like $x + y$ in a sentence.",
			"",
			"$$",
			"a^2 + b^2",
			"$$",
		].join("\n"),
	},
	{
		name: "links",
		payload: ["the docs"],
		text: [
			"A link to [the docs](https://example.com/docs) and an autolink",
			"https://example.com/plain plus a path-shaped token /tmp/report.txt.",
		].join("\n"),
	},
	{
		name: "refs",
		payload: ["the guide"],
		text: [
			"Read [the guide][g] before starting.",
			"",
			"[g]: https://example.com/guide",
		].join("\n"),
	},
	{
		// R1-m1/R1-m4: numbered steps with an indented fence, the shape agent output
		// is full of. The fence's <pre> belongs INSIDE its <li>; a direct paint put
		// it beside the list while open and moved it on close.
		name: "fence-in-list-item",
		payload: ["npm install", "node server"],
		text: [
			"Steps:",
			"",
			"1. Install it",
			"   ```sh",
			"   npm install",
			"   ```",
			"2. Run it",
			"   ```sh",
			"   node server",
			"   ```",
			"",
			"Done.",
		].join("\n"),
	},
	{
		name: "blank-separated-html-table",
		payload: ["one", "two", "After the table"],
		text: "<table>\n\n<tr><td>one</td></tr>\n\n<tr><td>two</td></tr>\n\n</table>\n\nAfter the table.\n",
	},
	{
		name: "open-tail",
		payload: ["trails off", "still being written"],
		text: [
			"A settled paragraph with **bold**.",
			"",
			"The final paragraph trails off while still being written",
		].join("\n"),
	},
];

/**
 * Prefixes to feed, for a flush size. The last prefix is the whole text, so the
 * settle case is always exercised.
 */
function prefixes(text, size) {
	const out = [];
	for (let i = 1; i <= text.length; i += size) {
		out.push(text.slice(0, Math.min(i, text.length)));
	}
	if (out[out.length - 1] !== text) out.push(text);
	return out;
}

/* ------------------------------------------------- 1-2. the split invariants */

test("the split loses nothing, reorders nothing, and settles blocks for good", () => {
	for (const item of CORPUS) {
		for (const size of [1, 2, 3, 5, 8, 13]) {
			const scanner = createBlockScanner();
			let previousBlocks = [];
			for (const prefix of prefixes(item.text, size)) {
				scanMarkdownBlocks(scanner, prefix);
				const where = `${item.name} @${prefix.length}`;
				// Append-only: every block seen at an earlier flush is still there,
				// byte for byte, at this one. A block whose text can still change is
				// a block the reader would watch change.
				assert.ok(
					scanner.blocks.length >= previousBlocks.length,
					`${where}: blocks shrank`,
				);
				for (let i = 0; i < previousBlocks.length; i++) {
					assert.equal(
						scanner.blocks[i],
						previousBlocks[i],
						`${where}: closed block ${i} changed after closing`,
					);
				}
				// Partition: each block appears in the source, in order, with only
				// blank runs between them; the tail is the remaining suffix, and the
				// gap the scanner leaves between the last block and the tail is a
				// blank run it dropped (a blank run only ARMS a break — the block
				// closes when the next non-blank line proves it does not continue —
				// and the run itself is structural whitespace the full parse renders
				// as nothing). Every non-blank character of the source is therefore
				// in exactly one block or in the tail: lost and reordered both fail
				// here, and duplicated text fails the walk.
				let cursor = 0;
				for (const block of scanner.blocks) {
					const at = prefix.indexOf(block, cursor);
					assert.ok(at >= 0, `${where}: a closed block is not in the source`);
					const gap = prefix.slice(cursor, at);
					assert.ok(
						gap.trim() === "",
						`${where}: non-blank text vanished between blocks: ${JSON.stringify(gap)}`,
					);
					cursor = at + block.length;
				}
				const tail = prefix.slice(scanner.blockStart);
				assert.ok(
					cursor <= scanner.blockStart,
					`${where}: the tail overlaps a closed block`,
				);
				assert.ok(
					prefix.slice(cursor, scanner.blockStart).trim() === "",
					`${where}: non-blank text vanished between the last block and the tail: ${JSON.stringify(prefix.slice(cursor, scanner.blockStart))}`,
				);
				assert.ok(
					prefix.endsWith(tail),
					`${where}: the tail is not the remaining suffix`,
				);
				previousBlocks = [...scanner.blocks];
			}
		}
	}
});

/* -------------------------- 3. the tail preserves payload at its boundaries */

test("the open block is formatted while it is open: no raw markup flash, no anchor, no extra wrapper", async () => {
	/*
	 * The operator's report: `InfoList` in backticks read as literal backticks for
	 * the second or two before its paragraph closed, then jumped to a code span.
	 * The open block is parsed (optimistically closed) now, so the formatting is
	 * on screen the moment the writer has typed it. Asserted at EVERY prefix of
	 * every inline construct, so a regression is one frame, not a flaky guess.
	 */
	const dom = mountDom();
	try {
		const container = dom.window.document.getElementById("root");
		const root = createRoot(container);
		const render = (content) =>
			act(async () => {
				root.render(createElement(StreamingMarkdown, { content }));
			});
		const text =
			"That's `InfoList` in the folder, **bold stuff** and *it* next";
		for (let n = 1; n <= text.length; n++) {
			await render(text.slice(0, n));
			const painted = container.textContent ?? "";
			assert.ok(
				!painted.includes("`") && !painted.includes("*"),
				`@${n}: raw markup is on screen: ${JSON.stringify(painted)}`,
			);
		}
		await render("That's `InfoList");
		assert.equal(
			container.querySelector("code")?.textContent,
			"InfoList",
			"an unterminated code span is already a code span",
		);
		await render("Next **bol");
		assert.equal(container.querySelector("strong")?.textContent, "bol");
		// A fence still being written is a code block, not a paragraph of backticks.
		await render("Here:\n\n```ts\nconst a = 1;");
		assert.equal(
			container.querySelector("pre code.language-ts")?.textContent,
			"const a = 1;\n",
		);
		assert.ok(!(container.textContent ?? "").includes("```"));
		// Lists, headings and the paragraph break are real blocks while open.
		await render("# Title\n\n- one\n- tw");
		assert.equal(container.querySelector("h1")?.textContent, "Title");
		assert.deepEqual(
			Array.from(container.querySelectorAll("li")).map((li) => li.textContent),
			["one", "tw"],
		);
		await act(async () => root.unmount());
	} finally {
		dom.restore();
	}
});

test("a fence nested in a list item is inside its <li> while open, and a half-typed closer paints nothing (R1-m1, D2)", async () => {
	const dom = mountDom();
	try {
		const container = dom.window.document.getElementById("root");
		const root = createRoot(container);
		const render = (content) =>
			act(async () => {
				root.render(createElement(StreamingMarkdown, { content }));
			});
		await render("1. step\n   ```sh\n   run");
		const pre = container.querySelector("pre");
		assert.equal(pre?.parentElement?.tagName, "LI", "the <pre> is in its item");
		const opened = pre;
		await render("1. step\n   ```sh\n   run\n   ```");
		assert.equal(container.querySelector("pre")?.parentElement?.tagName, "LI");
		assert.ok(opened.isConnected, "closing the fence kept the <pre> element");
		// A top-level fence: the half-typed closer is not a code line.
		await render("```ts\nconst a = 1;\n`");
		assert.equal(container.querySelector("pre")?.textContent, "const a = 1;\n");
		await render("```ts\nconst a = 1;\n``");
		assert.equal(container.querySelector("pre")?.textContent, "const a = 1;\n");
		await render("```ts\nconst a = 1;\n```");
		// The closer arriving changes no text: the code the reader was looking at is
		// the code that stays. ELEMENT identity is deliberately NOT asserted - a
		// closed fence goes through the full parse (highlighting, mermaid), so its
		// <pre> is a new element with identical markup and geometry (QA Q6).
		// Compared as strings: a failing assertion on DOM nodes makes the runner
		// inspect the whole jsdom graph (it took the machine to 5 GB once).
		assert.equal(
			container.querySelector("pre")?.textContent?.trimEnd(),
			"const a = 1;",
		);
		assert.ok(!(container.textContent ?? "").includes("`"));
		await act(async () => root.unmount());
	} finally {
		dom.restore();
	}
});

test("a block keeps its DOM node from open to closed: closing it re-uses the element the reader is looking at", async () => {
	const dom = mountDom();
	try {
		const container = dom.window.document.getElementById("root");
		const root = createRoot(container);
		const render = (content) =>
			act(async () => {
				root.render(createElement(StreamingMarkdown, { content }));
			});
		for (const [open, close] of [
			[
				"First paragraph.\n\nSecond li",
				"First paragraph.\n\nSecond line\n\nThird",
			],
			["- first\n\nplain te", "- first\n\nplain text\n\nnext"],
			["    code\n\nplain te", "    code\n\nplain text\n\nnext"],
		]) {
			await render(open);
			const tail = container.querySelector(".lo-markdown").lastElementChild;
			await render(close);
			const blocks = Array.from(
				container.querySelector(".lo-markdown").children,
			);
			assert.ok(
				blocks.includes(tail),
				`${JSON.stringify(open)}: the element painted while open was replaced when its block closed`,
			);
		}
		await act(async () => root.unmount());
	} finally {
		dom.restore();
	}
});

/* ------------------------------- 4. every construct's payload survives, in order */

test("every construct's payload text is painted, in order, at every flush", async () => {
	const dom = mountDom();
	try {
		const container = dom.window.document.getElementById("root");
		const root = createRoot(container);
		for (const item of CORPUS) {
			for (const size of [2, 9]) {
				for (const prefix of prefixes(item.text, size)) {
					await act(async () => {
						root.render(createElement(StreamingMarkdown, { content: prefix }));
					});
					const painted = container.textContent ?? "";
					let cursor = 0;
					for (const payload of item.payload) {
						// Present only once the prefix has carried the whole payload.
						if (!prefix.includes(payload)) continue;
						const at = painted.indexOf(payload, cursor);
						assert.ok(
							at >= 0,
							`${item.name} @${prefix.length}: ${JSON.stringify(payload)} is missing from the paint (or out of order)`,
						);
						cursor = at;
					}
				}
			}
		}
		await act(async () => root.unmount());
	} finally {
		dom.restore();
	}
});

/* ----------------------------- 5. the settlement is the full parse, byte for byte */

test("the settled paint is byte-identical to a fresh whole-message render", async () => {
	const dom = mountDom();
	try {
		const container = dom.window.document.getElementById("root");
		const reference = dom.window.document.createElement("div");
		dom.window.document.body.appendChild(reference);
		const root = createRoot(container);
		const refRoot = createRoot(reference);
		for (const item of CORPUS) {
			// Stream it in the smallest flush the corpus uses, so the incremental
			// path has painted every intermediate state before settling.
			const scanner = createBlockScanner();
			for (const prefix of prefixes(item.text, 3)) {
				scanMarkdownBlocks(scanner, prefix);
				await act(async () => {
					root.render(createElement(StreamingMarkdown, { content: prefix }));
				});
			}
			// The handover the row performs when `record.streaming` goes false.
			await act(async () => {
				root.render(createElement(MarkdownRenderer, { content: item.text }));
			});
			await act(async () => {
				refRoot.render(createElement(MarkdownRenderer, { content: item.text }));
			});
			assert.equal(
				container.innerHTML,
				reference.innerHTML,
				`${item.name}: the settled paint differs from the whole-message render`,
			);
		}
		await act(async () => root.unmount());
		await act(async () => refRoot.unmount());
	} finally {
		dom.restore();
	}
});

/* Table HTML passes through BOTH production renderers, including every prefix.
 * Code and math remain opaque to the HTML parser; active markup never mounts.
 */
test("safe table HTML renders through streaming and settled production pipelines", async () => {
	const dom = mountDom();
	const root = createRoot(dom.window.document.getElementById("root"));
	const container = dom.window.document.getElementById("root");
	try {
		const sources = [
			"| Notes |\n| --- |\n| first<br/>second <strong>bold</strong> `<br>` [docs](https://example.com) |",
			"<table><tr><th>Notes</th></tr><tr><td>first<br/>second <strong>bold</strong></td></tr></table>",
			"> <table>\n>\n> <tr><td>first<br/>second <strong>bold</strong></td></tr>\n>\n> </table>",
			"- <table>\n\n  <tr><td>first<br/>second <strong>bold</strong></td></tr>\n\n  </table>",
		];
		for (const content of sources) {
			for (const prefix of prefixes(content, 3)) {
				await act(async () =>
					root.render(createElement(StreamingMarkdown, { content: prefix })),
				);
				assert.equal(
					container.querySelectorAll("script,img,iframe,svg").length,
					0,
				);
			}
			for (const component of [StreamingMarkdown, MarkdownRenderer]) {
				await act(async () =>
					root.render(createElement(component, { content })),
				);
				assert.equal(container.querySelectorAll("table").length, 1);
				assert.equal(container.querySelectorAll("td br").length, 1);
				assert.equal(container.querySelector("td strong").textContent, "bold");
				assert.equal(
					container.querySelectorAll(".lo-md-table-scroll").length,
					1,
				);
			}
		}
		// All eight hoisted plugin combinations carry the same transform.
		for (const math of [false, true]) {
			for (const linkify of [false, true]) {
				for (const credentialCitations of [false, true]) {
					const content = `| Notes |\n| --- |\n| first<br/>second ${math ? "$x^2$" : "plain"} \`<br>\` <a href="file:///tmp/table-html.pdf">report</a> |`;
					await act(async () =>
						root.render(
							createElement(MarkdownRenderer, {
								content,
								linkify,
								credentialCitations,
							}),
						),
					);
					assert.equal(container.querySelectorAll("td br").length, 1);
					assert.equal(container.querySelector("td code").textContent, "<br>");
					assert.equal(
						container.querySelector("td a").getAttribute("data-lo-target"),
						"/tmp/table-html.pdf",
					);
					assert.equal(
						container.querySelectorAll(".katex").length,
						math ? 1 : 0,
					);
				}
			}
		}
		const malicious =
			'| Notes |\n| --- |\n| <img src=x onerror="alert(1)"><script>alert(2)</script><strong onclick="alert(3)">safe</strong> |';
		for (const component of [StreamingMarkdown, MarkdownRenderer]) {
			await act(async () =>
				root.render(createElement(component, { content: malicious })),
			);
			assert.equal(
				container.querySelectorAll("script,img,[onclick],[onerror]").length,
				0,
			);
			assert.equal(container.querySelector("strong").textContent, "safe");
		}
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("blank-separated HTML tables stay coherent through streaming prefixes and safe boundaries", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const content =
		"<table>\n\n<tr><td>one</td></tr>\n\n<tr><td>two</td></tr>\n\n</table>";
	try {
		for (const prefix of prefixes(content, 3)) {
			await act(async () =>
				root.render(createElement(StreamingMarkdown, { content: prefix })),
			);
			if (prefix.includes("</td>"))
				assert.equal(container.querySelector("td")?.textContent, "one");
		}
		for (const source of [
			content,
			`${content}\n\nAfter the table.\n`,
			`${content}\n\n\`\`\`html\n<table><td>literal</td></table>\n\`\`\`\n`,
		]) {
			for (const component of [StreamingMarkdown, MarkdownRenderer]) {
				await act(async () =>
					root.render(createElement(component, { content: source })),
				);
				assert.deepEqual(
					[...container.querySelectorAll("td")].map((cell) => cell.textContent),
					["one", "two"],
				);
				if (source.includes("After"))
					assert.ok(container.textContent.includes("After the table."));
				if (source.includes("literal"))
					assert.equal(
						container.querySelector("pre code").textContent.trim(),
						"<table><td>literal</td></table>",
					);
			}
		}
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("table-start ownership respects fence, code, list and quote boundaries", () => {
	for (const [source, kind] of [
		["Intro\n<table>\n", "html-table"],
		["# Heading\n<table>\n", "html-table"],
		["Intro\n\n<table>\n", "html-table"],
		["```html\n<table>\n", "other"],
		["    literal\n    <table>\n", "indented-code"],
		["- item\n  <table>\n", "list"],
		["> quote\n> <table>\n", "other"],
		["Intro\n    <table>\n", "other"],
		["Intro\n<tabletop>\n", "other"],
	]) {
		const scanner = createBlockScanner();
		for (const prefix of prefixes(source, 1))
			scanMarkdownBlocks(scanner, prefix);
		assert.equal(scanner.kind, kind, source);
	}
});

test("HTML tables interrupting prose and headings retain streaming ownership", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const table =
		"<table>\n\n<tr><td>one</td></tr>\n\n<tr><td>two</td></tr>\n\n</table>";
	try {
		for (const before of ["Intro", "# Heading"]) {
			const content = `${before}\n${table}\n\nAfter the table.\n`;
			const incremental = createBlockScanner();
			for (const prefix of prefixes(content, 1)) {
				scanMarkdownBlocks(incremental, prefix);
				const whole = createBlockScanner();
				scanMarkdownBlocks(whole, prefix);
				assert.deepEqual(incremental.blocks, whole.blocks);
				assert.equal(incremental.blockStart, whole.blockStart);
				await act(async () =>
					root.render(createElement(StreamingMarkdown, { content: prefix })),
				);
				const completedCells = [...prefix.matchAll(/<td>(.*?)<\/td>/g)].map(
					(match) => match[1],
				);
				if (prefix.endsWith("</tr>") || prefix === content)
					assert.deepEqual(
						[...container.querySelectorAll("td")].map(
							(cell) => cell.textContent,
						),
						completedCells,
						`${before} @${prefix.length}`,
					);
			}
			for (const component of [StreamingMarkdown, MarkdownRenderer]) {
				await act(async () =>
					root.render(createElement(component, { content })),
				);
				assert.deepEqual(
					[...container.querySelectorAll("td")].map((cell) => cell.textContent),
					["one", "two"],
				);
				assert.ok(
					container.textContent.includes(
						before.startsWith("# ") ? before.slice(2) : before,
					),
				);
				assert.ok(container.textContent.includes("After the table."));
				if (before.startsWith("#"))
					assert.equal(container.querySelector("h1")?.textContent, "Heading");
			}
		}
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("project and Team Bridge tables share the safe markup transform", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	try {
		for (const component of [ProjectMarkdown, TeamBridgeMarkdown]) {
			await act(async () =>
				root.render(
					createElement(
						component,
						null,
						'| Notes |\n| --- |\n| first<br>second <strong>bold</strong><img src=x onerror="alert(1)"><a href="javascript:alert(2)">inert</a> |',
					),
				),
			);
			assert.equal(container.querySelectorAll("td br").length, 1);
			assert.equal(container.querySelector("td strong").textContent, "bold");
			assert.equal(
				container.querySelectorAll(
					'img,script,[onerror],a[href^="javascript:"]',
				).length,
				0,
			);
		}
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

/* ------------- 6. a link appears when its BLOCK closes, never mid-token */

test("a closed block is linkified and the open tail stays prose", async () => {
	const dom = mountDom();
	try {
		const container = dom.window.document.getElementById("root");
		const root = createRoot(container);
		/*
		 * The row used to pass `linkify={!record.streaming}`, so NO link existed
		 * until the whole message settled. The incremental renderer keeps that
		 * guarantee where it is still true — the OPEN block is painted as text and
		 * never scanned, so a half-written `/Users/x/opoint-renewal-2026-09-1`
		 * cannot become a link to a path that does not exist — but a CLOSED
		 * block's source can never change again, which is what `ParsedBlock`
		 * documents as the reason a finished path inside it is safe to link.
		 * This pins both halves so neither is dropped by a later edit.
		 */
		const open =
			"First paragraph.\n\nSee [the docs](https://example.com/docs) and /tmp/report.txt";
		await act(async () => {
			root.render(createElement(StreamingMarkdown, { content: open }));
		});
		assert.equal(
			container.querySelectorAll("a").length,
			0,
			"the open block has no anchor: a half-written target is not a target",
		);
		assert.ok(
			(container.textContent ?? "").includes("the docs"),
			"but its label is painted, formatted, in place",
		);
		/*
		 * A third paragraph's line closes the second block — but only once that
		 * line is TERMINATED: a line without its newline may still grow, so the
		 * scanner keeps it in the tail and the block it would close stays open one
		 * line longer (`markdown-blocks.ts`: "A line without its terminator may
		 * still grow"). In a real stream the newline arrives with the next chunk;
		 * this fixture supplies it, and that trailing newline is the whole reason
		 * the block below closes.
		 */
		const closed = `${open}\n\nThird paragraph.\n`;
		await act(async () => {
			root.render(createElement(StreamingMarkdown, { content: closed }));
		});
		const anchors = [...container.querySelectorAll("a")];
		assert.ok(
			anchors.some(
				(a) => a.getAttribute("href") === "https://example.com/docs",
			),
			"once its block has closed, the link is a link",
		);
		await act(async () => root.unmount());
	} finally {
		dom.restore();
	}
});

/* ------------------- 7. the ROW wires the split, and settles to the full parse */
test("the transcript row renders incrementally while streaming and whole once settled, corpus-wide", async () => {
	/*
	 * The components above are only half of the change: `canonical-transcript.tsx`
	 * is what chooses between them on `record.streaming`. This mounts the REAL
	 * transcript for EVERY corpus item plus the inline-markdown case, streams
	 * each, settles it by folding `message_end` — the same event production sends —
	 * and asserts both halves of the wiring per item: while streaming the row
	 * paints the incremental path (and for the raw-source cases that paint DIFFERS
	 * from the whole-message render, which is what fails if the condition is ever
	 * flipped), and once settled the row's markdown is byte-identical to a fresh
	 * whole-message render.
	 *
	 * Review round 1 (R1): the settle-equality check lives HERE, on the row, so it
	 * is the PRODUCTION handover the corpus sentence is held to — the
	 * component-level settled test above pins "no residue across the switch" (it
	 * renders both of its sides itself), not the handover.
	 */
	const dom = mountDom();
	try {
		const container = dom.window.document.getElementById("root");
		const root = createRoot(container);
		const props = (transcript, conversationId) => ({
			transcript,
			frontend: null,
			gate: null,
			waiting: false,
			starting: false,
			loadingOlder: false,
			onLoadOlder: async () => true,
			containerRef: React.createRef(),
			isSmallView: false,
			status: "live",
			failure: null,
			awaitingHydration: false,
			conversationId,
			onReconnect: () => {},
		});
		const items = [
			...CORPUS,
			{
				name: "inline-open",
				text: "The retry budget is now per-route, and **bold** is open",
			},
		];
		/*
		 * The transcript reads its cross-session visibility through react-query
		 * (`useCrossSessionHidden`); unseeded is the fail-closed path, so these
		 * frames hide nothing.
		 */
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const mountRow = (transcript, conversationId) =>
			createElement(
				QueryClientProvider,
				{ client },
				createElement(CanonicalTranscript, props(transcript, conversationId)),
			);
		let differsFromFull = 0;
		for (const [index, item] of items.entries()) {
			const id = `a${index}`;
			let transcript = applyEvent(
				EMPTY_TRANSCRIPT,
				{
					type: "message_start",
					message: { id, role: "assistant", content: [], tool_calls: [] },
				},
				1,
			);
			transcript = applyEvent(
				transcript,
				{
					type: "message_update",
					delta: item.text,
					message: { id, role: "assistant", content: [], tool_calls: [] },
				},
				2,
			);
			await act(async () => {
				root.render(mountRow(transcript, `streaming-parity-${index}`));
			});
			const row = container.querySelector(`[data-record-id="${id}"]`);
			assert.ok(row, `${item.name}: the streaming row is on screen`);
			assert.ok(
				row.matches("[data-lo-streaming]") ||
					row.querySelector("[data-lo-streaming]"),
				`${item.name}: the row is streaming`,
			);
			// The same inputs the row hands its settled renderer: settled content,
			// linkify on, and the row's own style props (isSmallView is false here).
			const reference = dom.window.document.createElement("div");
			dom.window.document.body.appendChild(reference);
			const refRoot = createRoot(reference);
			await act(async () => {
				refRoot.render(
					createElement(MarkdownRenderer, {
						content: item.text,
						linkify: true,
						styleProps: { fontSize: "var(--text-body-sm)", lineHeight: 1.6 },
					}),
				);
			});
			const streamedMarkdown = row.querySelector(".lo-markdown");
			if (streamedMarkdown.innerHTML !== reference.firstChild.innerHTML) {
				differsFromFull += 1;
			}
			const settled = applyEvent(
				transcript,
				{
					type: "message_end",
					message: {
						id,
						role: "assistant",
						content: [{ type: "text", text: item.text }],
						tool_calls: [],
					},
				},
				3,
			);
			await act(async () => {
				root.render(mountRow(settled, `streaming-parity-${index}`));
			});
			const settledRow = container.querySelector(`[data-record-id="${id}"]`);
			assert.ok(
				!settledRow.matches("[data-lo-streaming]") &&
					!settledRow.querySelector("[data-lo-streaming]"),
				`${item.name}: a settled row leaves the incremental path`,
			);
			const settledMarkdown = settledRow.querySelector(".lo-markdown");
			assert.equal(
				settledMarkdown.outerHTML,
				reference.firstChild.outerHTML,
				`${item.name}: the settled row's markdown is not the whole-message render, byte for byte`,
			);
			await act(async () => refRoot.unmount());
		}
		assert.ok(
			differsFromFull >= 1,
			"not one corpus item's in-flight paint differed from the whole-message render — the incremental path did not engage",
		);
	} finally {
		dom.restore();
	}
});

/* ---------------- 7. the ask contract of the incremental path, by spelling */

test("a closed block asks once per spelling; the open tail and every delta ask nothing", async () => {
	/*
	 * Review round 1 (R2), at the component the streaming row actually renders:
	 * a CLOSED block is scanned - its source can never change again, so its
	 * ambiguous path is a finished path and the disk is asked about it once,
	 * through the shared probe cache - while the OPEN tail is painted and never
	 * scanned, and a growing tail issues no further asks. The first attempt at
	 * this pin mounted the whole ROW; the row does not paint a streaming record
	 * in that suite's harness on current main (it paints empty, which is not
	 * this diff's behaviour and is recorded on the PR), so the pin lives here,
	 * where the behaviour under test is the behaviour that runs.
	 */
	const dom = mountDom();
	const asked = [];
	dom.window.api = {
		probeFiles: async (paths) => {
			asked.push(...paths);
			return paths.map((input) => ({
				input,
				resolved: input,
				exists: true,
				isFile: true,
				sizeBytes: 1,
				mtimeMs: 1,
			}));
		},
	};
	try {
		const container = dom.window.document.getElementById("root");
		const root = createRoot(container);
		const CLOSED = "/Users/reviewer/delta";
		const TAIL = "/Users/reviewer/half-written";
		/*
		 * The tail carries a SECOND, unterminated line: the scanner closes the
		 * first paragraph only when a later line is complete, so without it the
		 * whole document would be one open block and there would be nothing
		 * closed to ask about.
		 */
		const streamed = `Saved it to ${CLOSED} first.\n\nWhile the rest settles, the tail names ${TAIL} and keeps going\nso this second tail line is unterminated`;
		const render = async (content) => {
			await act(async () => {
				root.render(createElement(StreamingMarkdown, { content }));
			});
		};
		await render(streamed);
		assert.deepEqual(
			asked,
			[CLOSED],
			"the closed block asks once for its spelling; the open tail asks for nothing",
		);
		const anchored = [...container.querySelectorAll("a")].map((a) =>
			a.getAttribute("href"),
		);
		assert.ok(
			anchored.includes(CLOSED),
			"the answer that landed makes the closed block's path a link",
		);
		assert.ok(
			!anchored.includes(TAIL),
			"and the open tail's path is still prose",
		);
		await render(`${streamed} and grew by two words`);
		assert.deepEqual(
			asked,
			[CLOSED],
			"a growing tail issues no further asks for the closed block",
		);
		// A blank line ARMS the break; the terminated line after it closes the
		// tail's block, which is the only thing that scans it.
		await render(`${streamed} and grew.\n\nmore text\n`);
		assert.deepEqual(
			asked,
			[CLOSED, TAIL],
			"when the tail's own block closes it is scanned once, like any closed block",
		);
	} finally {
		dom.restore();
	}
});

test("assistant checklist: repeated rows stay independent across the Markdown cache", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const content =
		"# Packing list\n- [ ] Tea\n- [x] Coffee\n- [X] Coffee\n  - [ ] **Cup** [link](https://example.test)\n- bullet\n\n```md\n- [ ] Code\n```\n- [ ] 🍵";
	const changes = [];
	let state = { revision: 0, items: {} };
	const store = createChecklist(async (change) => {
		if (change) {
			changes.push(change);
			state = {
				revision: 1,
				items: { second: { 3: { ...change, revision: 1 } } },
			};
		}
		return state;
	});
	try {
		await act(async () =>
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					...["first", "second"].map((checklistMessageId) =>
						createElement(MarkdownRenderer, {
							content,
							checklistMessageId,
							key: checklistMessageId,
						}),
					),
				),
			),
		);
		const controls = [...container.querySelectorAll('[role="checkbox"]')];
		assert.equal(controls.length, 10);
		const states = () =>
			controls.map((node) => node.getAttribute("aria-checked") === "true");
		assert.deepEqual(states(), [
			false,
			true,
			true,
			false,
			false,
			false,
			true,
			true,
			false,
			false,
		]);
		const labels = container.querySelectorAll("label.lo-checklist-row");
		assert.equal(labels.length, controls.length);
		assert.equal(
			labels[2].textContent.trim(),
			"Coffee",
			"a child label is not part of its parent",
		);
		assert.ok(
			controls.every((node) => node.classList.contains("rounded-full")),
		);
		assert.equal(container.querySelectorAll("label a").length, 2);
		const selection = dom.window.getSelection();
		selection.selectAllChildren(labels[0]);
		await act(async () => labels[0].click());
		selection.removeAllRanges();
		assert.equal(changes.length, 0, "a text selection must not toggle a task");
		await act(async () =>
			container.querySelectorAll("label strong")[1].click(),
		);
		assert.equal(labels[8].dataset.checked, "true");
		assert.equal(labels[3].dataset.checked, "false");
		assert.deepEqual(changes, [
			{
				message_id: "second",
				index: 3,
				source: "1a9c9c70",
				checked: true,
				expected_revision: 0,
			},
		]);
		assert.deepEqual(states(), [
			false,
			true,
			true,
			false,
			false,
			false,
			true,
			true,
			true,
			false,
		]);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("assistant checklist: GFM eligibility and indices stay tied to the whole projected answer", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const changes = [];
	dom.window.api = {
		desktop: {
			request: async ({ op, change }) => {
				if (op === "sessions.checklist.set") changes.push(change);
				else if (op !== "sessions.checklist")
					return { status: 404, body: null };
				return { status: 200, body: { result: { revision: 0, items: {} } } };
			},
		},
	};
	const cases = [
		{
			text: "- ```md\n  - [x] ExampleInItem\n  ```\n- [ ] RealItem",
			labels: ["RealItem"],
			source: "a35b6a98",
		},
		{
			text: "- normal\n\n      - [x] indented_example\n\n- [ ] Actual",
			labels: ["Actual"],
			source: "6bd8bde1",
		},
		{
			text: "- [ ] Parent\n  continuation\n    - [ ] Nested",
			labels: ["Parent", "Nested"],
			source: "367eb71c",
		},
		{
			text: "    - [ ] Example\n\n- [ ] Work",
			labels: ["Work"],
			source: "6ab4e564",
		},
		{
			text: "<reply-to>Old plan\n- [ ] Tea\n</reply-to>\n\n- [ ] Tea\n- [x] Coffee",
			labels: ["Tea", "Coffee"],
			source: "401d3990",
		},
	];
	try {
		for (const [i, { text, labels, source }] of cases.entries()) {
			const id = `answer-${i}`;
			const sessionId = "aa0000000001";
			const message = { id, role: "assistant", tool_calls: [], content: [] };
			const streaming = applyEvent(
				EMPTY_TRANSCRIPT,
				{ type: "message_start", message },
				1,
			);
			const transcript = applyEvent(
				streaming,
				{
					type: "message_end",
					message: { ...message, content: [{ type: "text", text }] },
				},
				2,
			);
			await act(async () =>
				root.render(
					createElement(
						QueryClientProvider,
						{ client },
						createElement(CanonicalTranscript, {
							transcript,
							frontend: { session_id: sessionId },
							conversationId: sessionId,
							gate: null,
							waiting: false,
							starting: false,
							loadingOlder: false,
							onLoadOlder: async () => true,
							containerRef: React.createRef(),
							isSmallView: false,
							status: "live",
							failure: null,
							awaitingHydration: false,
							onReconnect: () => {},
						}),
					),
				),
			);
			const rows = [...container.querySelectorAll("label.lo-checklist-row")];
			assert.equal(rows.length, labels.length, text);
			for (const [n, row] of rows.entries())
				assert.ok(
					row.textContent.trim().startsWith(labels[n]),
					row.textContent,
				);
			assert.equal(
				container.querySelectorAll('input[type="checkbox"][disabled]').length,
				0,
			);
			await act(async () =>
				rows
					.filter((row) => row.dataset.checked === "false")
					.at(-1)
					.click(),
			);
			assert.deepEqual(changes.at(-1), {
				message_id: id,
				index: 1,
				source,
				checked: true,
				expected_revision: 0,
			});
		}
	} finally {
		await act(async () => root.unmount());
		client.clear();
		dom.restore();
	}
});

test("assistant checklist: retry the first read once per conversation and retain usable state on poll failures", async (t) => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	t.mock.timers.enable({ apis: ["setInterval"] });
	let reads = 0;
	const changes = [];
	const store = createChecklist(async (change) => {
		if (change) {
			changes.push(change);
			if (changes.length === 1) throw new Error("rejected");
		} else if (++reads !== 2) throw new Error("offline");
		return { revision: 0, items: {} };
	});
	try {
		await act(async () =>
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					...["a", "b"].map((checklistMessageId) =>
						createElement(MarkdownRenderer, {
							key: checklistMessageId,
							checklistMessageId,
							content: "- [ ] Tea",
						}),
					),
				),
			),
		);
		const checkbox = container.querySelector('[role="checkbox"]');
		assert.equal(checkbox.disabled, true);
		assert.equal(
			container.querySelectorAll("output.lo-checklist-note").length,
			1,
		);
		for (let i = 0; i < 3; i++) await act(async () => t.mock.timers.tick(1500));
		assert.equal(reads, 4);
		assert.equal(checkbox.disabled, false);
		assert.equal(container.querySelectorAll(".lo-checklist-note").length, 0);
		await act(async () => checkbox.click());
		assert.equal(checkbox.getAttribute("aria-checked"), "false");
		assert.equal(container.querySelectorAll('[role="alert"]').length, 1);
		await act(async () => checkbox.click());
		assert.equal(changes.length, 2);
		assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

const flushTicks = async (count = 6) => {
	for (let i = 0; i < count; i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
};

test("live checklist: StreamingMarkdown paints interactive tasks on first render and keeps closed task blocks memoized", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const changes = [];
	const serverState = { revision: 1, items: {} };
	const store = createChecklist(async (change) => {
		if (change) changes.push(change);
		return serverState;
	});
	const fence = "```md\n- [ ] FencedExample\n```\n\n";
	const list = "- [ ] Bread\n- [x] Eggs (2 packs)\n- bullet\n\n";
	const textAt = (tail) => `${fence}${list}${tail}`;
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(StreamingMarkdown, {
						content: textAt("Growing"),
						checklistMessageId: "msg-live-render",
						checklistSource: textAt("Growing"),
					}),
				),
			);
			await flushTicks();
		});
		// Very first streaming render: closed task list is already interactive.
		let labels = [...container.querySelectorAll("label.lo-checklist-row")];
		assert.equal(labels.length, 2, "two task rows, fenced example excluded");
		assert.deepEqual(
			labels.map((node) => node.textContent.trim()),
			["Bread", "Eggs (2 packs)"],
		);
		assert.deepEqual(
			labels.map((node) => node.dataset.checked),
			["false", "true"],
			"[x] initial state is honored live",
		);
		assert.equal(container.querySelectorAll('[role="checkbox"]').length, 2);
		assert.ok(
			labels.every((node) => !node.textContent.includes("[")),
			"checkbox marker syntax is not painted as literal text",
		);
		const plainBullet = [...container.querySelectorAll("li")].find((li) =>
			li.textContent.includes("bullet"),
		);
		assert.ok(plainBullet && !plainBullet.querySelector(".lo-checklist-row"));

		// Grow only the open tail paragraph: closed blocks must not re-render at all.
		const settledBefore = streamingRenderStats.settled;
		for (const tail of ["Growing more words", "Growing even more words"]) {
			await act(async () => {
				root.render(
					createElement(
						ChecklistContext.Provider,
						{ value: store },
						createElement(StreamingMarkdown, {
							content: textAt(tail),
							checklistMessageId: "msg-live-render",
							checklistSource: textAt(tail),
						}),
					),
				);
			});
		}
		assert.equal(
			streamingRenderStats.settled,
			settledBefore,
			"closed task blocks did not re-render while tail paragraph grew",
		);
		// Now open a live task list in the tail and stream tokens into it: the
		// one intervening paragraph closes exactly once and never re-renders.
		for (const tail of [
			"Growing even more words\n\n- [ ] Tail live",
			"Growing even more words\n\n- [ ] Tail live task\n- [ ] Next ta",
			"Growing even more words\n\n- [ ] Tail live task\n- [ ] Next task",
		]) {
			await act(async () => {
				root.render(
					createElement(
						ChecklistContext.Provider,
						{ value: store },
						createElement(StreamingMarkdown, {
							content: textAt(tail),
							checklistMessageId: "msg-live-render",
							checklistSource: textAt(tail),
						}),
					),
				);
			});
		}
		assert.equal(
			streamingRenderStats.settled - settledBefore,
			1,
			"only the newly closed paragraph rendered once; closed task blocks stayed memoized",
		);
		labels = [...container.querySelectorAll("label.lo-checklist-row")];
		assert.deepEqual(
			labels.map((node) => node.textContent.trim()),
			["Bread", "Eggs (2 packs)", "Tail live task", "Next task"],
			"open tail list also renders live circular checkboxes",
		);
		assert.equal(changes.length, 0);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist: streaming tap survives source churn, flushes once on settle with final stamp, and survives remount", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const changes = [];
	let serverState = { revision: 0, items: {} };
	let releasePut;
	let putPending = false;
	const request = async (change) => {
		if (!change) return serverState;
		changes.push(change);
		if (!putPending) {
			putPending = true;
			await new Promise((resolve) => {
				releasePut = resolve;
			});
			putPending = false;
			const item = {
				source: change.source,
				checked: change.checked,
				revision: changes.length,
			};
			serverState = {
				revision: changes.length,
				items: {
					...serverState.items,
					[change.message_id]: {
						...serverState.items[change.message_id],
						[change.index]: item,
					},
				},
			};
		}
		return serverState;
	};
	const store = createChecklist(request);
	const prefix = "```md\n- [ ] FencedExample\n```\n\n";
	const t0 = `${prefix}- [ ] Bread\n- [x] Eggs (2 packs)\n`;
	const t1 = `${prefix}- [ ] Bread and milk\n- [x] Eggs (2 packs)\n- [ ] Coffee\n`;
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(StreamingMarkdown, {
						content: t0,
						checklistMessageId: "m-live",
						checklistSource: t0,
					}),
				),
			);
			await flushTicks();
		});
		let labels = container.querySelectorAll("label.lo-checklist-row");
		// FencedExample is candidate index 0, so Bread is candidate index 1.
		await act(async () => labels[0].click());
		assert.equal(labels[0].dataset.checked, "true");
		assert.equal(changes.length, 0, "no PUT is sent while row is streaming");

		// Source churn: label grows and another task is appended.
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(StreamingMarkdown, {
						content: t1,
						checklistMessageId: "m-live",
						checklistSource: t1,
					}),
				),
			);
			await flushTicks();
		});
		labels = container.querySelectorAll("label.lo-checklist-row");
		assert.equal(labels.length, 3);
		assert.equal(labels[0].dataset.checked, "true", "tap survives label edits");
		assert.equal(labels[2].dataset.checked, "false");

		// Settle swap inside the SAME store provider: PUT flushes with final stamp.
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(MarkdownRenderer, {
						content: t1,
						checklistMessageId: "m-live",
						checklistSource: t1,
					}),
				),
			);
			await flushTicks(2);
		});
		labels = container.querySelectorAll("label.lo-checklist-row");
		assert.equal(labels[0].dataset.checked, "true");
		assert.equal(changes.length, 1, "one coalesced PUT at settle");
		const settledMarkers = checklistMarkers("m-live", t1, 0, t1.trimEnd());
		const settledBread = [...settledMarkers.values()].find(
			(m) => m.index === 1,
		);
		assert.ok(settledBread);
		assert.deepEqual(changes[0], {
			message_id: "m-live",
			index: 1,
			source: settledBread.source,
			checked: true,
			expected_revision: 0,
		});
		// Flicker-free while PUT is still in flight.
		await act(async () => {
			await flushTicks(4);
		});
		assert.equal(
			container.querySelector("label.lo-checklist-row").dataset.checked,
			"true",
			"checkbox never bounces back to initial while PUT is pending",
		);

		await act(async () => {
			releasePut();
			await flushTicks();
		});
		assert.equal(changes.length, 1);
		assert.equal(
			container.querySelector("label.lo-checklist-row").dataset.checked,
			"true",
		);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}

	// Reopen/remount with a fresh store hydrated from the persisted server state.
	const dom2 = mountDom();
	const container2 = dom2.window.document.getElementById("root");
	const root2 = createRoot(container2);
	const hydratedStore = createChecklist(async (change) => {
		assert.equal(change, undefined, "remount only reads state");
		return serverState;
	});
	try {
		await act(async () => {
			root2.render(
				createElement(
					ChecklistContext.Provider,
					{ value: hydratedStore },
					createElement(MarkdownRenderer, {
						content: t1,
						checklistMessageId: "m-live",
						checklistSource: t1,
					}),
				),
			);
			await flushTicks();
		});
		const rows = container2.querySelectorAll("label.lo-checklist-row");
		assert.deepEqual(
			[...rows].map((node) => node.dataset.checked),
			["true", "true", "false"],
			"checked override persists across remount from server state",
		);
	} finally {
		await act(async () => root2.unmount());
		dom2.restore();
	}
});

test("live checklist: 404 journal lag after settle retries silently with real desktopResult errors and persists", async (t) => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const puts = [];
	let serverState = { revision: 1, items: {} };
	dom.window.api = {
		desktop: {
			request: async ({ op, change }) => {
				if (op === "sessions.checklist") {
					return { status: 200, body: { result: serverState } };
				}
				if (op === "sessions.checklist.set") {
					puts.push(change);
					if (puts.length === 1) {
						// Journal row not persisted yet right after message_end.
						return {
							status: 404,
							body: {
								detail: { code: "unknown_message", message: "unknown message" },
							},
						};
					}
					serverState = {
						revision: 2,
						items: {
							[change.message_id]: {
								[change.index]: {
									source: change.source,
									checked: change.checked,
									revision: 2,
								},
							},
						},
					};
					return { status: 200, body: { result: serverState } };
				}
				return { status: 404, body: null };
			},
		},
	};
	const store = createChecklist((change) =>
		desktopResult(
			change
				? { op: "sessions.checklist.set", sessionId: "s-live", change }
				: { op: "sessions.checklist", sessionId: "s-live" },
		),
	);
	const text = "- [ ] Bread\n- [ ] Eggs\n";
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-journal-lag",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		const label = container.querySelector("label.lo-checklist-row");
		await act(async () => label.click());
		assert.equal(label.dataset.checked, "true");
		assert.equal(puts.length, 0);

		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-journal-lag",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		assert.equal(puts.length, 1, "first PUT hit journal lag 404");
		const expectedSource = checklistMarkers("m-journal-lag", text, 0, text).get(
			0,
		).source;
		assert.deepEqual(puts[0], {
			message_id: "m-journal-lag",
			index: 0,
			source: expectedSource,
			checked: true,
			expected_revision: 0,
		});
		// Still pending retry: local desired stays true and NO error alert/note.
		const settledLabel = () =>
			container.querySelector("label.lo-checklist-row");
		assert.equal(settledLabel().dataset.checked, "true");
		assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
		assert.equal(
			container.querySelectorAll("output.lo-checklist-note").length,
			0,
		);

		await act(async () => {
			t.mock.timers.tick(250);
			await flushTicks();
		});
		assert.equal(puts.length, 2, "retried after 250ms backoff");
		assert.deepEqual(
			puts[1],
			puts[0],
			"retry carries the matching final stamp",
		);
		assert.equal(settledLabel().dataset.checked, "true");
		assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
		assert.equal(
			serverState.items["m-journal-lag"]["0"].checked,
			true,
			"override persisted server-side",
		);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist: rapid live taps coalesce and serialize without contradictory state after settle", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const puts = [];
	let serverState = { revision: 0, items: {} };
	const store = createChecklist(async (change) => {
		if (!change) return serverState;
		puts.push(change);
		await new Promise((resolve) => setImmediate(resolve));
		serverState = {
			revision: puts.length,
			items: {
				[change.message_id]: {
					[change.index]: {
						source: change.source,
						checked: change.checked,
						revision: puts.length,
					},
				},
			},
		};
		return serverState;
	});
	const text = "- [ ] Eggs\n";
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-rapid",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		const label = container.querySelector("label.lo-checklist-row");
		// Two rapid taps while streaming: true then back to false (initial).
		await act(async () => {
			label.click();
			label.click();
		});
		assert.equal(label.dataset.checked, "false");
		// One more live tap -> true, then settle and tap again mid-flight -> false.
		await act(async () => label.click());
		assert.equal(label.dataset.checked, "true");
		assert.equal(puts.length, 0);

		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-rapid",
						checklistSource: text,
					}),
				),
			);
			await flushTicks(1);
		});
		// Flush PUT (checked:true) is in flight; tap again immediately.
		const settledLabel = container.querySelector("label.lo-checklist-row");
		await act(async () => settledLabel.click());
		assert.equal(settledLabel.dataset.checked, "false");
		await act(async () => flushTicks(10));
		assert.equal(
			puts.length,
			2,
			"in-flight write then one coalesced follow-up",
		);
		assert.deepEqual(
			puts.map((p) => p.checked),
			[true, false],
		);
		assert.equal(puts[1].expected_revision, 1);
		assert.equal(settledLabel.dataset.checked, "false");
		assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist: CanonicalTranscript gates live tasks on streaming non-truncated rows and maps widget-split inserts", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const changes = [];
	dom.window.api = {
		desktop: {
			request: async ({ op, change }) => {
				if (op === "sessions.checklist.set") changes.push(change);
				else if (op !== "sessions.checklist")
					return { status: 404, body: null };
				return {
					status: 200,
					body: {
						result: { revision: 0, items: {} },
					},
				};
			},
		},
	};
	const renderTranscript = (transcript) =>
		root.render(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(CanonicalTranscript, {
					transcript,
					frontend: { session_id: "aa0000000002" },
					conversationId: "aa0000000002",
					gate: null,
					waiting: false,
					starting: false,
					loadingOlder: false,
					onLoadOlder: async () => true,
					containerRef: React.createRef(),
					isSmallView: false,
					status: "live",
					failure: null,
					awaitingHydration: false,
					onReconnect: () => {},
				}),
			),
		);
	try {
		// A. Normal non-truncated streaming row renders interactive checkboxes.
		const id = "live-canonical-1";
		const message = { id, role: "assistant", tool_calls: [], content: [] };
		const partial = "- [ ] Bread\n- [ ] Eggs (2 packs)\n";
		let transcript = applyEvent(
			EMPTY_TRANSCRIPT,
			{ type: "message_start", message },
			1,
		);
		transcript = applyEvent(
			transcript,
			{
				type: "message_update",
				message,
				delta: partial,
			},
			2,
		);
		await act(async () => {
			renderTranscript(transcript);
			await flushTicks();
		});
		let rows = [...container.querySelectorAll("label.lo-checklist-row")];
		assert.equal(rows.length, 2, "streaming row shows task checkboxes live");
		await act(async () => rows[0].click());
		assert.equal(rows[0].dataset.checked, "true");
		assert.equal(changes.length, 0, "live tap during streaming defers PUT");

		const fullText = "- [ ] Bread\n- [ ] Eggs (2 packs)\n- [ ] Milk\n";
		transcript = applyEvent(
			transcript,
			{
				type: "message_update",
				message,
				delta: "- [ ] Milk\n",
			},
			3,
		);
		await act(async () => {
			renderTranscript(transcript);
			await flushTicks();
		});
		rows = [...container.querySelectorAll("label.lo-checklist-row")];
		assert.equal(rows.length, 3);
		assert.equal(rows[0].dataset.checked, "true", "state kept across deltas");

		transcript = applyEvent(
			transcript,
			{
				type: "message_end",
				message: { ...message, content: [{ type: "text", text: fullText }] },
			},
			4,
		);
		await act(async () => {
			renderTranscript(transcript);
			await flushTicks();
		});
		assert.equal(changes.length, 1, "settle flushed one PUT");
		assert.deepEqual(changes[0], {
			message_id: id,
			index: 0,
			source: checklistMarkers(id, fullText, 0, fullText).get(0).source,
			checked: true,
			expected_revision: 0,
		});

		// B. Truncated mid-stream join withholds live checklist persistence.
		const joinId = "live-canonical-truncated";
		const joined = applyEvent(
			EMPTY_TRANSCRIPT,
			{
				type: "message_update",
				message: { id: joinId, role: "assistant", content: [] },
				delta: "- [ ] Partial bread\n- [ ] Partial eggs\n",
			},
			5,
		);
		assert.equal(joined.records.at(-1).truncated, "prefix");
		await act(async () => {
			renderTranscript(joined);
			await flushTicks();
		});
		assert.equal(
			container.querySelectorAll("label.lo-checklist-row").length,
			0,
			"truncated row does not get live checklist persistence",
		);
		assert.equal(changes.length, 1);

		// C. Widget-split streaming MarkdownRenderer: candidate indices and flush
		// match the whole-answer checklistMarkers basis across split <ul> lists.
		const widgetText = "- [ ] Alpha\n- [ ] Beta\n- [ ] Gamma\n";
		const widgetOffset = widgetText.indexOf("- [ ] Gamma");
		const widgetStore = createChecklist(async (change) => {
			if (change) changes.push(change);
			return { revision: 1, items: {} };
		});
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: widgetStore },
					createElement(MarkdownRenderer, {
						content: widgetText,
						checklistSource: widgetText,
						checklistStart: 0,
						checklistMessageId: "m-widget-live",
						streaming: true,
						inserts: [
							{
								offset: widgetOffset,
								node: createElement("div", { "data-widget": "slot" }, "Widget"),
							},
						],
					}),
				),
			);
			await flushTicks();
		});
		const splitRows = [...container.querySelectorAll("label.lo-checklist-row")];
		assert.equal(splitRows.length, 3, "tasks on both sides of widget are live");
		assert.ok(container.querySelector("[data-widget]"), "widget rendered");
		await act(async () => splitRows[2].click());
		assert.equal(splitRows[2].dataset.checked, "true");
		assert.equal(changes.length, 1, "no PUT while widget row is streaming");

		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: widgetStore },
					createElement(MarkdownRenderer, {
						content: widgetText,
						checklistSource: widgetText,
						checklistStart: 0,
						checklistMessageId: "m-widget-live",
						streaming: false,
						inserts: [
							{
								offset: widgetOffset,
								node: createElement("div", { "data-widget": "slot" }, "Widget"),
							},
						],
					}),
				),
			);
			await flushTicks();
		});
		assert.equal(changes.length, 2, "settle flushes widget row live tap");
		assert.deepEqual(changes.at(-1), {
			message_id: "m-widget-live",
			index: 2,
			source: checklistMarkers("m-widget-live", widgetText, 0, widgetText).get(
				2,
			).source,
			checked: true,
			expected_revision: 0,
		});
		assert.equal(
			container.querySelectorAll("label.lo-checklist-row")[2].dataset.checked,
			"true",
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		dom.restore();
	}
});

test("live checklist: unmounted before settle with no hints flushes via probe + 409 source handshake once subscribed", async (t) => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	const puts = [];
	const observedDuringWrites = [];
	let journalReady = false;
	let serverState = { revision: 1, items: {} };
	const text = "- [ ] Bread\n- [ ] Eggs\n";
	const finalSource = checklistMarkers("m-probe", text, 0, text).get(0).source;
	const liveMarker = {
		message_id: "m-probe",
		index: 0,
		source: finalSource,
		initial: false,
	};
	dom.window.api = {
		desktop: {
			request: async ({ op, change }) => {
				if (op === "sessions.checklist") {
					return { status: 200, body: { result: serverState } };
				}
				if (op === "sessions.checklist.set") {
					puts.push(change);
					if (!journalReady) {
						return {
							status: 404,
							body: {
								detail: { code: "unknown_message", message: "unknown message" },
							},
						};
					}
					if (change.source !== finalSource) {
						return {
							status: 409,
							body: {
								detail: {
									code: "checklist_conflict",
									reason: "source",
									source: finalSource,
									revision: 0,
								},
							},
						};
					}
					serverState = {
						revision: serverState.revision + 1,
						items: {
							...serverState.items,
							[change.message_id]: {
								...serverState.items[change.message_id],
								[change.index]: {
									source: change.source,
									checked: change.checked === true ? true : null,
									revision: serverState.revision + 1,
								},
							},
						},
					};
					return { status: 200, body: { result: serverState } };
				}
				return { status: 200, body: { result: {} } };
			},
		},
	};
	const store = createChecklist((change) =>
		desktopResult(
			change
				? { op: "sessions.checklist.set", sessionId: "s-probe", change }
				: { op: "sessions.checklist", sessionId: "s-probe" },
		),
	);
	// Wrap store.checked sampling via subscribe listener during flush.
	const origChecked = store.checked;
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-probe",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		const label = container.querySelector("label.lo-checklist-row");
		await act(async () => label.click());
		assert.equal(label.dataset.checked, "true");
		assert.equal(puts.length, 0, "no PUT while streaming");

		// Row unmounts BEFORE settle: never registered any settled hints, and all
		// React subscribers unsubscribe (listeners.size -> 0).
		await act(async () => {
			root.render(createElement(ChecklistContext.Provider, { value: store }));
			await flushTicks();
		});
		observedDuringWrites.push(origChecked(liveMarker));
		journalReady = true;

		// Direct subscribe (no settled MarkdownRenderer mounted yet -> no source
		// hint in store) + advance timers past the streaming-tap hold: probe PUT.
		let stopWatch = false;
		const unsub = store.subscribe(() => {
			if (!stopWatch) observedDuringWrites.push(origChecked(liveMarker));
		});
		try {
			for (let i = 0; i < 6; i++) {
				await act(async () => {
					t.mock.timers.tick(500);
					await flushTicks();
				});
				observedDuringWrites.push(origChecked(liveMarker));
			}
		} finally {
			stopWatch = true;
			unsub();
		}
		assert.ok(
			puts.length >= 2,
			`probe PUT then handshake retry ran (${puts.length})`,
		);
		assert.equal(puts[0].source, "00000000", "first write used probe source");
		assert.equal(
			puts[1].source,
			finalSource,
			"409 reason:source returned final stamp",
		);
		assert.equal(
			puts[1].expected_revision,
			0,
			"unchanged expected_revision on retry",
		);
		assert.equal(puts[1].index, 0);
		assert.equal(puts[1].checked, true);
		assert.ok(
			observedDuringWrites.every((v) => v === true),
			"override desired=true never dropped or flickered through unmount/handshake",
		);

		// Mount settled row: override already persisted, still checked, no re-PUT loop.
		const putCount = puts.length;
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-probe",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		assert.equal(
			container.querySelector("label.lo-checklist-row").dataset.checked,
			"true",
		);
		assert.equal(puts.length, putCount);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}

	// Fresh store hydrated from persisted server state shows the checked task.
	const dom2 = mountDom();
	const container2 = dom2.window.document.getElementById("root");
	const root2 = createRoot(container2);
	const hydrated = createChecklist(async () => serverState);
	try {
		await act(async () => {
			root2.render(
				createElement(
					ChecklistContext.Provider,
					{ value: hydrated },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-probe",
						checklistSource: text,
					}),
				),
			);
			await new Promise((resolve) => setImmediate(resolve));
		});
		assert.deepEqual(
			[...container2.querySelectorAll("label.lo-checklist-row")].map(
				(n) => n.dataset.checked,
			),
			["true", "false"],
			"persisted override survives fresh store hydration",
		);
	} finally {
		await act(async () => root2.unmount());
		dom2.restore();
	}
});

test("live checklist: sustained 404 over 30s with concurrent 1.5s polls never drops override or shows error", async (t) => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	const puts = [];
	let journalReady = false;
	let serverState = { revision: 1, items: {} };
	dom.window.api = {
		desktop: {
			request: async ({ op, change }) => {
				if (op === "sessions.checklist") {
					return { status: 200, body: { result: serverState } };
				}
				if (op === "sessions.checklist.set") {
					puts.push(change);
					if (!journalReady) {
						return {
							status: 404,
							body: {
								detail: { code: "unknown_message", message: "unknown message" },
							},
						};
					}
					serverState = {
						revision: serverState.revision + 1,
						items: {
							[change.message_id]: {
								[change.index]: {
									source: change.source,
									checked: change.checked === true ? true : null,
									revision: serverState.revision + 1,
								},
							},
						},
					};
					return { status: 200, body: { result: serverState } };
				}
				return { status: 200, body: { result: {} } };
			},
		},
	};
	const store = createChecklist((change) =>
		desktopResult(
			change
				? { op: "sessions.checklist.set", sessionId: "s-long-lag", change }
				: { op: "sessions.checklist", sessionId: "s-long-lag" },
		),
	);
	const text = "- [ ] Bread\n- [ ] Eggs\n";
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-long-lag",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		await act(async () =>
			container.querySelector("label.lo-checklist-row").click(),
		);
		assert.equal(puts.length, 0);

		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-long-lag",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		assert.ok(puts.length >= 1, "initial PUT attempted");
		const row = container.querySelector("label.lo-checklist-row");
		// 30 seconds of fake time, with 1.5s interval polls also firing throughout.
		for (let step = 0; step < 60; step++) {
			await act(async () => {
				t.mock.timers.tick(500);
				await flushTicks();
			});
			if (step === 20 || step === 59) {
				assert.equal(
					row.dataset.checked,
					"true",
					`override kept at ${(step + 1) * 0.5}s`,
				);
				assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
				assert.equal(
					container.querySelectorAll("output.lo-checklist-note").length,
					0,
				);
			}
		}
		assert.ok(
			puts.length >= 10,
			`kept retrying across 30s of 404s (${puts.length} attempts)`,
		);
		// Cap stays gentle (never tighter than ~200ms cadence burn).
		assert.ok(
			puts.length <= 40,
			`backoff stayed gentle (${puts.length} attempts)`,
		);

		journalReady = true;
		await act(async () => {
			t.mock.timers.tick(5000);
			await flushTicks();
		});
		assert.equal(row.dataset.checked, "true");
		assert.equal(serverState.items["m-long-lag"]["0"].checked, true);
		const finalSource = checklistMarkers("m-long-lag", text, 0, text).get(
			0,
		).source;
		assert.equal(puts.at(-1).source, finalSource);

		// Released: further timer ticks do not write again.
		const settledPutCount = puts.length;
		await act(async () => {
			t.mock.timers.tick(10000);
			await flushTicks();
		});
		assert.equal(
			puts.length,
			settledPutCount,
			"override released after confirmed 200",
		);
		assert.equal(row.dataset.checked, "true");
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist: 409 reason revision/index and legacy 409 follow arbitration rules in live flush", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	for (const [mode, expectAlert] of [
		["revision", true],
		["legacy", true],
		["index", false],
		["422", true],
	]) {
		const dom = mountDom();
		const container = dom.window.document.getElementById("root");
		const root = createRoot(container);
		const puts = [];
		let gets = 0;
		let serverState = { revision: 1, items: {} };
		dom.window.api = {
			desktop: {
				request: async ({ op, change }) => {
					if (op === "sessions.checklist") {
						gets += 1;
						return { status: 200, body: { result: serverState } };
					}
					if (op === "sessions.checklist.set") {
						puts.push(change);
						if (mode === "revision") {
							serverState = {
								revision: serverState.revision + 1,
								items: {
									"m-409": {
										0: {
											source: change.source,
											checked: null,
											revision: serverState.revision + 1,
										},
									},
								},
							};
							return {
								status: 409,
								body: {
									detail: {
										code: "checklist_conflict",
										reason: "revision",
										source: change.source,
										revision: serverState.revision,
									},
								},
							};
						}
						if (mode === "legacy") {
							return {
								status: 409,
								body: {
									detail: { code: "checklist_conflict", message: "stale" },
								},
							};
						}
						if (mode === "index") {
							return {
								status: 409,
								body: {
									detail: {
										code: "checklist_conflict",
										reason: "index",
										source: null,
										revision: serverState.revision,
									},
								},
							};
						}
						return { status: 422, body: { detail: "bad" } };
					}
					return { status: 200, body: { result: {} } };
				},
			},
		};
		const store = createChecklist((change) =>
			desktopResult(
				change
					? { op: "sessions.checklist.set", sessionId: "s-409", change }
					: { op: "sessions.checklist", sessionId: "s-409" },
			),
		);
		const text = "- [ ] Bread\n";
		try {
			await act(async () => {
				root.render(
					createElement(
						ChecklistContext.Provider,
						{ value: store },
						createElement(StreamingMarkdown, {
							content: text,
							checklistMessageId: "m-409",
							checklistSource: text,
						}),
					),
				);
				await flushTicks();
			});
			await act(async () =>
				container.querySelector("label.lo-checklist-row").click(),
			);
			assert.equal(
				puts.length,
				0,
				`${mode}: live tap deferred while streaming`,
			);

			await act(async () => {
				root.render(
					createElement(
						ChecklistContext.Provider,
						{ value: store },
						createElement(MarkdownRenderer, {
							content: text,
							checklistMessageId: "m-409",
							checklistSource: text,
						}),
					),
				);
				await flushTicks();
			});
			await act(async () => {
				t.mock.timers.tick(10000);
				await flushTicks();
			});
			assert.equal(
				puts.length,
				1,
				`${mode}: exactly one PUT (no rebase/retry)`,
			);
			assert.equal(
				container.querySelector("label.lo-checklist-row").dataset.checked,
				"false",
				`${mode}: reverted to confirmed state`,
			);
			assert.equal(
				container.querySelectorAll('[role="alert"]').length,
				expectAlert ? 1 : 0,
				`${mode}: failure alert expectation`,
			);
			if (mode === "revision")
				assert.ok(gets >= 2, "revision conflict refreshed state from GET");
		} finally {
			await act(async () => root.unmount());
			dom.restore();
		}
	}
});

test("live checklist: persistKey round-trips unflushed desired booleans without labels and flushes on next store", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	const persistKey = "lop:checklist-live:test-session-persist";
	window.localStorage.removeItem(persistKey);
	globalThis.localStorage = window.localStorage;
	const text = "- [ ] SecretBreadLabel\n- [ ] OtherLabel\n";
	const finalSource = checklistMarkers("m-persist", text, 0, text).get(
		0,
	).source;
	try {
		const storeA = createChecklist(
			async () => ({ revision: 1, items: {} }),
			undefined,
			persistKey,
		);
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: storeA },
					createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-persist",
						checklistSource: text,
					}),
				),
			);
			await new Promise((resolve) => setImmediate(resolve));
		});
		await act(async () =>
			container.querySelector("label.lo-checklist-row").click(),
		);
		const stored = window.localStorage.getItem(persistKey);
		assert.ok(stored, "persistKey entry written on streaming tap");
		const parsed = JSON.parse(stored);
		assert.equal(parsed["m-persist:0"].checked, true);
		assert.equal(typeof parsed["m-persist:0"].at, "number");
		assert.ok(
			!stored.includes("SecretBreadLabel") && !stored.includes("OtherLabel"),
			"no labels persisted",
		);

		// Discard store A (unmount all subscribers).
		await act(async () => {
			root.render(null);
			await new Promise((resolve) => setImmediate(resolve));
		});

		// Store B with same persistKey and a now-healthy backend flushes without a tap.
		// Mock backend enforces the real source invariant (409 reason:source on mismatch).
		const putsB = [];
		let serverState = { revision: 1, items: {} };
		const storeB = createChecklist(
			async (change) => {
				if (!change) return serverState;
				putsB.push(change);
				if (change.source !== finalSource) {
					throw Object.assign(new Error("conflict"), {
						status: 409,
						detail: {
							code: "checklist_conflict",
							reason: "source",
							source: finalSource,
							revision: 0,
						},
					});
				}
				serverState = {
					revision: serverState.revision + 1,
					items: {
						[change.message_id]: {
							[change.index]: {
								source: finalSource,
								checked: change.checked === true ? true : null,
								revision: serverState.revision + 1,
							},
						},
					},
				};
				return serverState;
			},
			undefined,
			persistKey,
		);
		try {
			await act(async () => {
				root.render(
					createElement(
						ChecklistContext.Provider,
						{ value: storeB },
						createElement(MarkdownRenderer, {
							content: text,
							checklistMessageId: "m-persist",
							checklistSource: text,
						}),
					),
				);
				await new Promise((resolve) => setImmediate(resolve));
				await new Promise((resolve) => setImmediate(resolve));
			});
			assert.ok(
				putsB.length >= 1 && putsB.length <= 3,
				"rehydrated override flushed without re-tap",
			);
			assert.equal(putsB.at(-1).checked, true);
			assert.equal(putsB.at(-1).source, finalSource);
			assert.equal(putsB.at(-1).index, 0);
			assert.equal(putsB.at(-1).message_id, "m-persist");
			assert.equal(
				container.querySelector("label.lo-checklist-row").dataset.checked,
				"true",
			);
			assert.equal(
				window.localStorage.getItem(persistKey),
				null,
				"cleared from storage once flushed",
			);
		} finally {
			await act(async () => root.unmount());
		}
	} finally {
		window.localStorage.removeItem(persistKey);
		dom.restore();
	}
});

test("live checklist: legacy settled toggle retries 404 briefly keeping desired, while non-404 errors fail fast", async (t) => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	let failWith404 = 2;
	const writes = [];
	let serverState = { revision: 1, items: {} };
	const store = createChecklist(async (change) => {
		if (!change) return serverState;
		writes.push(change);
		if (failWith404 > 0) {
			failWith404 -= 1;
			throw { status: 404, detail: { code: "unknown_message" } };
		}
		serverState = {
			revision: serverState.revision + 1,
			items: {
				"m-legacy-lag": {
					0: {
						source: change.source,
						checked: true,
						revision: serverState.revision + 1,
					},
				},
			},
		};
		return serverState;
	});
	const text = "- [ ] Bread\n";
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-legacy-lag",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		const label = container.querySelector("label.lo-checklist-row");
		await act(async () => label.click());
		// First 404 already hit; override (pending) stays desired during backoff.
		assert.equal(label.dataset.checked, "true");
		assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
		await act(async () => {
			t.mock.timers.tick(250);
			await flushTicks();
		});
		// Second 404 hit (attempt 2).
		assert.equal(label.dataset.checked, "true");
		assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
		await act(async () => {
			t.mock.timers.tick(500);
			await flushTicks();
		});
		assert.equal(
			writes.length,
			3,
			"third write after [250, 500]ms 404 retries",
		);
		assert.equal(label.dataset.checked, "true");
		assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist D1: keyboard focus on a task checkbox survives StreamingMarkdown -> MarkdownRenderer settle and Space toggles that item", async () => {
	const dom = mountDom();
	const doc = dom.window.document;
	const container = doc.getElementById("root");
	const root = createRoot(container);
	let serverState = { revision: 1, items: {} };
	const puts = [];
	const store = createChecklist(async (change) => {
		if (!change) return serverState;
		puts.push(change);
		serverState = {
			revision: serverState.revision + 1,
			items: {
				[change.message_id]: {
					[change.index]: {
						source: change.source,
						checked: change.checked,
						revision: serverState.revision + 1,
					},
				},
			},
		};
		return serverState;
	});
	const text = "- [ ] Bread\n- [ ] Coffee\n- [ ] Eggs\n";
	function Harness({ startStreaming = true }) {
		const [streaming, setStreaming] = React.useState(startStreaming);
		return createElement(
			ChecklistContext.Provider,
			{ value: store },
			createElement(
				"button",
				{
					type: "button",
					"data-testid": "external",
					onMouseDown: (e) => e.preventDefault(),
				},
				"External",
			),
			createElement(
				"button",
				{
					type: "button",
					"data-testid": "settle",
					onMouseDown: (e) => e.preventDefault(),
					onClick: () => setStreaming(false),
				},
				"Settle",
			),
			streaming
				? createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-focus",
						checklistSource: text,
					})
				: createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-focus",
						checklistSource: text,
					}),
		);
	}
	try {
		await act(async () => {
			root.render(createElement(Harness, {}));
			await flushTicks();
		});
		const originalSecond = container.querySelectorAll(
			'button[role="checkbox"]',
		)[1];
		assert.ok(originalSecond, "second task rendered as button[role=checkbox]");
		await act(async () => originalSecond.focus());
		assert.equal(doc.activeElement, originalSecond, "Coffee checkbox focused");

		// Settle via mousedown(preventDefault)+click so focus can ONLY move through
		// DOM removal of the streaming tree.
		const settleBtn = container.querySelector("[data-testid=settle]");
		await act(async () => {
			settleBtn.dispatchEvent(
				new dom.window.MouseEvent("mousedown", {
					bubbles: true,
					cancelable: true,
				}),
			);
			settleBtn.click();
			await flushTicks();
		});
		const settledBoxes = container.querySelectorAll('button[role="checkbox"]');
		assert.equal(settledBoxes.length, 3);
		assert.notEqual(
			settledBoxes[1],
			originalSecond,
			"settle replaced the checkbox DOM node",
		);
		assert.notEqual(doc.activeElement, doc.body, "focus did not drop to body");
		assert.equal(
			doc.activeElement,
			settledBoxes[1],
			"focus restored to the settled SECOND (Coffee) checkbox",
		);

		// Native button Space activation targets document.activeElement.
		doc.activeElement.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: " ",
				code: "Space",
				bubbles: true,
				cancelable: true,
			}),
		);
		await act(async () => doc.activeElement.click());
		const labels = container.querySelectorAll("label.lo-checklist-row");
		assert.deepEqual(
			[...labels].map((node) => node.dataset.checked),
			["false", "true", "false"],
			"Space activation toggles Coffee (index 1), not Bread or Eggs",
		);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist D1: focus bridge never steals focus from another control", async () => {
	const dom = mountDom();
	const doc = dom.window.document;
	const container = doc.getElementById("root");
	const root = createRoot(container);
	const store = createChecklist(async () => ({ revision: 1, items: {} }));
	const text = "- [ ] Bread\n- [ ] Coffee\n";
	function Harness({ streaming }) {
		return createElement(
			ChecklistContext.Provider,
			{ value: store },
			createElement(
				"button",
				{ type: "button", "data-testid": "outside" },
				"Outside",
			),
			streaming
				? createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-focus-steal",
						checklistSource: text,
					})
				: createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-focus-steal",
						checklistSource: text,
					}),
		);
	}
	try {
		await act(async () => {
			root.render(createElement(Harness, { streaming: true }));
			await flushTicks();
		});
		await act(async () =>
			container.querySelectorAll('button[role="checkbox"]')[0].focus(),
		);
		const outside = container.querySelector("[data-testid=outside]");
		await act(async () => outside.focus());
		assert.equal(doc.activeElement, outside);
		await act(async () => {
			root.render(createElement(Harness, { streaming: false }));
			await flushTicks();
		});
		assert.equal(
			doc.activeElement,
			outside,
			"focused outside control keeps focus across checklist settle",
		);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist D2: null ChecklistContext renders identical raw GFM fallback live and settled (no ghost circles)", async () => {
	const dom = mountDom();
	const doc = dom.window.document;
	const container = doc.getElementById("root");
	const root = createRoot(container);
	const text = "- [ ] Bread\n- [x] Coffee\n- bullet\n- [ ] Eggs\n";
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: null },
					createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-remote-null",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		assert.equal(
			container.querySelectorAll("label.lo-checklist-row").length,
			0,
		);
		assert.equal(container.querySelectorAll(".lo-checklist-note").length, 0);
		assert.equal(container.querySelectorAll('[role="alert"]').length, 0);
		const liveHtml = container.querySelector(".lo-markdown").innerHTML;

		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: null },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-remote-null",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		assert.equal(
			container.querySelectorAll("label.lo-checklist-row").length,
			0,
		);
		const settledHtml = container.querySelector(".lo-markdown").innerHTML;
		assert.equal(
			liveHtml,
			settledHtml,
			"null-owner live and settled render byte-identical fallback DOM",
		);
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist D3: loading checkboxes keep ready task paint; genuinely unsupported keep generic disabled paint", async () => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	let releaseGet;
	let gate = "loading";
	const makeStore = () =>
		createChecklist(
			() =>
				new Promise((resolve, reject) => {
					if (gate === "unsupported") reject({ status: 404 });
					else releaseGet = resolve;
				}),
		);
	const text = "- [ ] Bread\n- [x] Coffee\n";
	let store = makeStore();
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-paint",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		const boxes = container.querySelectorAll('button[role="checkbox"]');
		assert.equal(boxes.length, 2);
		for (const box of boxes) {
			assert.equal(
				box.hasAttribute("data-disabled"),
				true,
				"disabled during loading",
			);
			assert.ok(box.className.includes("data-[disabled]:bg-surface"));
			assert.ok(box.className.includes("data-[disabled]:border-control"));
			assert.ok(
				box.className.includes(
					"data-[state=checked]:data-[disabled]:bg-accent",
				),
			);
			assert.ok(
				!box.className.includes("data-[disabled]:bg-sunken"),
				"sunken deduped out",
			);
			assert.ok(
				!box.className.includes("data-[disabled]:border-hairline"),
				"hairline deduped out",
			);
			assert.ok(
				box.className.includes("size-5") &&
					box.className.includes("rounded-full"),
			);
		}
		// Ready transition keeps the exact same override classes (no paint pop).
		gate = "ready";
		await act(async () => {
			releaseGet({ revision: 1, items: {} });
			await flushTicks();
		});
		const readyBoxes = container.querySelectorAll('button[role="checkbox"]');
		for (const box of readyBoxes) {
			assert.equal(box.hasAttribute("data-disabled"), false);
			assert.ok(box.className.includes("data-[disabled]:bg-surface"));
			assert.ok(
				box.className.includes(
					"data-[state=checked]:data-[disabled]:bg-accent",
				),
			);
		}
		await act(async () => root.render(null));

		// Unsupported host: keep generic disabled paint (bg-sunken not overridden).
		gate = "unsupported";
		store = makeStore();
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(MarkdownRenderer, {
						content: text,
						checklistMessageId: "m-paint-unsupported",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		const unsupportedBox = container.querySelector('button[role="checkbox"]');
		assert.equal(unsupportedBox.hasAttribute("data-disabled"), true);
		assert.ok(unsupportedBox.className.includes("data-[disabled]:bg-sunken"));
		assert.ok(!unsupportedBox.className.includes("data-[disabled]:bg-surface"));
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist D5: streaming tap arms ~1s debounce timer and flushes without waiting for 1.5s poll", async (t) => {
	const dom = mountDom();
	const container = dom.window.document.getElementById("root");
	const root = createRoot(container);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
	let gets = 0;
	const puts = [];
	let serverState = { revision: 1, items: {} };
	const text = "- [ ] Bread\n";
	const finalSource = checklistMarkers("m-debounce", text, 0, text).get(
		0,
	).source;
	const store = createChecklist(async (change) => {
		if (!change) {
			gets += 1;
			return serverState;
		}
		puts.push(change);
		if (change.source !== finalSource) {
			throw Object.assign(new Error("source"), {
				status: 409,
				detail: {
					code: "checklist_conflict",
					reason: "source",
					source: finalSource,
					revision: 0,
				},
			});
		}
		serverState = {
			revision: serverState.revision + 1,
			items: {
				[change.message_id]: {
					[change.index]: {
						source: finalSource,
						checked: true,
						revision: serverState.revision + 1,
					},
				},
			},
		};
		return serverState;
	});
	try {
		await act(async () => {
			root.render(
				createElement(
					ChecklistContext.Provider,
					{ value: store },
					createElement(StreamingMarkdown, {
						content: text,
						checklistMessageId: "m-debounce",
						checklistSource: text,
					}),
				),
			);
			await flushTicks();
		});
		assert.equal(gets, 1, "one initial GET, poll interval not yet ticked");
		const label = container.querySelector("label.lo-checklist-row");
		await act(async () => label.click());
		assert.equal(label.dataset.checked, "true");
		assert.equal(puts.length, 0);

		// Still inside debounce (and before 1.5s poll): nothing sent.
		await act(async () => {
			t.mock.timers.tick(999);
			await flushTicks();
		});
		assert.equal(puts.length, 0, "no PUT before ~1s debounce elapses");

		// Cross 1s boundary WITHOUT reaching the 1.5s poll interval.
		await act(async () => {
			t.mock.timers.tick(1);
			await flushTicks();
		});
		assert.ok(puts.length >= 1, "debounce timer fired flush at ~1s");
		assert.equal(gets, 1, "flushed via timer, not 1.5s poll tick");
		assert.equal(puts.at(-1).source, finalSource);
		assert.equal(puts.at(-1).checked, true);
		assert.equal(label.dataset.checked, "true");
	} finally {
		await act(async () => root.unmount());
		dom.restore();
	}
});

test("live checklist R1-m1: override drops (409 index/revision/legacy 409 and 400) clear localStorage and never resurrect", async () => {
	const dom = mountDom();
	const doc = dom.window.document;
	const container = doc.getElementById("root");
	const root = createRoot(container);
	for (const [mode, expectAlert] of [
		["index", false],
		["revision", true],
		["legacy409", true],
		["400", true],
	]) {
		const msgId = `m-noresurrect-${mode}`;
		const persistKey = `lop:checklist-live:test-${mode}-nonres`;
		const text = "- [ ] Bread\n";
		const finalSource = checklistMarkers(msgId, text, 0, text).get(0).source;
		// Server's confirmed state for this item is UNCHECKED (checked: null -> default).
		const serverState = {
			revision: 1,
			items: {
				[msgId]: { 0: { source: finalSource, checked: null, revision: 1 } },
			},
		};
		const puts = [];
		dom.window.api = {
			desktop: {
				request: async ({ op, change }) => {
					if (op === "sessions.checklist") {
						return { status: 200, body: { result: serverState } };
					}
					if (op === "sessions.checklist.set") {
						puts.push(change);
						if (mode === "index") {
							return {
								status: 409,
								body: {
									detail: {
										code: "checklist_conflict",
										reason: "index",
										source: null,
										revision: 1,
									},
								},
							};
						}
						if (mode === "revision") {
							return {
								status: 409,
								body: {
									detail: {
										code: "checklist_conflict",
										reason: "revision",
										source: change.source,
										revision: 2,
									},
								},
							};
						}
						if (mode === "legacy409") {
							return { status: 409, body: { detail: "stale" } };
						}
						return { status: 400, body: { detail: "bad request" } };
					}
					return { status: 200, body: { result: {} } };
				},
			},
		};
		const store = createChecklist(
			(change) =>
				desktopResult(
					change
						? { op: "sessions.checklist.set", sessionId: "s-nores", change }
						: { op: "sessions.checklist", sessionId: "s-nores" },
				),
			undefined,
			persistKey,
		);
		try {
			await act(async () => {
				root.render(
					createElement(
						ChecklistContext.Provider,
						{ value: store },
						createElement(StreamingMarkdown, {
							content: text,
							checklistMessageId: msgId,
							checklistSource: text,
						}),
					),
				);
				await new Promise((resolve) => setImmediate(resolve));
			});
			await act(async () =>
				container.querySelector("label.lo-checklist-row").click(),
			);
			assert.ok(
				window.localStorage.getItem(persistKey),
				`${mode}: override persisted to localStorage before drop`,
			);

			// Settle so live flush runs against the rejecting backend.
			await act(async () => {
				root.render(
					createElement(
						ChecklistContext.Provider,
						{ value: store },
						createElement(MarkdownRenderer, {
							content: text,
							checklistMessageId: msgId,
							checklistSource: text,
						}),
					),
				);
				for (let i = 0; i < 10; i++)
					await new Promise((resolve) => setImmediate(resolve));
			});
			assert.ok(puts.length >= 1, `${mode}: PUT attempted`);
			assert.equal(
				window.localStorage.getItem(persistKey),
				null,
				`${mode}: localStorage cleared on drop`,
			);
			assert.equal(
				container.querySelector("label.lo-checklist-row").dataset.checked,
				"false",
				`${mode}: local desired not resurrected`,
			);
			assert.equal(
				container.querySelectorAll('[role="alert"]').length,
				expectAlert ? 1 : 0,
				`${mode}: expected alert visibility`,
			);

			// Leave & re-enter: brand-new store with same persistKey reads server state.
			await act(async () => {
				root.render(null);
				await new Promise((resolve) => setImmediate(resolve));
			});
			const freshStore = createChecklist(
				async () => serverState,
				undefined,
				persistKey,
			);
			try {
				await act(async () => {
					root.render(
						createElement(
							ChecklistContext.Provider,
							{ value: freshStore },
							createElement(MarkdownRenderer, {
								content: text,
								checklistMessageId: msgId,
								checklistSource: text,
							}),
						),
					);
					await new Promise((resolve) => setImmediate(resolve));
				});
				assert.equal(
					container.querySelector("label.lo-checklist-row").dataset.checked,
					"false",
					`${mode}: fresh store after re-entry does not resurrect dropped override`,
				);
			} finally {
				await act(async () => root.render(null));
			}
		} finally {
			window.localStorage.removeItem(persistKey);
		}
	}
	await act(async () => root.unmount());
	dom.restore();
});
