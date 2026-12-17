/**
 * Regression and wiring tests for GFM strikethrough (`singleTilde: false`).
 *
 * Operator report: prose containing two approximation tildes such as
 * `(~$205–$235/mo) ... (~$342–$372/mo)` was rendered as strikethrough because
 * upstream `remark-gfm` defaults to `{ singleTilde: true }` and micromark
 * treats `(` and `$` as punctuation flanking delimiters.
 *
 * This suite exercises the shipped `remark-gfm.ts` wrapper and real downstream
 * callers bundled from `src/`, plus a negative control against upstream
 * `remark-gfm` and a tree-wide scan ensuring no other `src/` file imports
 * `"remark-gfm"` directly.
 */
import assert from "node:assert/strict";
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import upstreamRemarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const ROOT = resolve(import.meta.dirname, "..");
const CACHE = resolve(ROOT, "node_modules", ".cache", "markdown-strikethrough");
mkdirSync(CACHE, { recursive: true });

const EXTERNAL =
	/^(react|react-dom|react-markdown|remark-gfm|remark-parse|remark-rehype|remark-stringify|rehype-parse|rehype-remark|rehype-source-map|rehype-stringify|rehype-katex|unified|unist-util-visit|@tanstack\/react-query)(\/.*)?$/;
const BARE_SPECIFIER = /^[^./]/;
const SCRIPT_EXTENSION = /\.(ts|tsx|js|jsx|mts|cts)$/;
const REMARK_GFM_SPECIFIER = /["']remark-gfm["']/;
const DEL_TAG = /<del(?:\s|>)/;
const DEPRECATED_DEL = /<del>deprecated<\/del>/;
const PRICE_DEL = /<del>\$205<\/del>/;
const FENCED_CODE = /<pre><code[^>]*>const approx = &quot;~\$205&quot;;/;
const TABLE_TAG = /<table>/;
const TABLE_HEADER = /<th>Plan<\/th>/;
const TABLE_CELL = /<td>~\$205<\/td>/;
const CHECKBOX_INPUT = /<input[^>]*type="checkbox"/;
const AUTOLINK_HREF = /<a[^>]*href="https:\/\/example\.com"/;
const FOOTNOTE_REF = /href="#user-content-fn-1"/;
const DOUBLE_TILDE = /~~/;
const OLD_DEL = /<del[^>]*>old<\/del>/;

const REPORTED_SCREENSHOT_LINE =
	"3. Posting Wave 1 approval on `backend-services!2191` (~$205–$235/mo), merging it cleanly (without touching worktree removal), and checking/triggering Argo CD sync on `core` and `data-agent-svc` (~$342–$372/mo total live).";

const bundle = await build({
	stdin: {
		contents: `
			export {
				remarkGfm,
				REMARK_GFM_OPTIONS,
			} from "./src/renderer/src/features/chat/utils/remark-gfm";
			export { default as remarkGuardedMath } from "./src/renderer/src/features/chat/components/markdown-math-guarded";
			export { markdownToText } from "./src/renderer/src/features/chat/utils/markdown-to-text";
			export { askQuestionNeedsBody } from "./src/renderer/src/features/chat/components/asks/ask-question-markdown";
			export {
				markdownToHtml,
				htmlToMarkdown,
			} from "./src/renderer/src/features/chat/components/canvas/wysiwyg-utils";
			export { SourcePreservingMarkdown } from "./src/renderer/src/features/chat/components/canvas/source-preserving-markdown";
			export { canRichEditPrompt } from "./src/renderer/src/features/settings/components/system-prompt-markdown";
			export { MarkdownRenderer } from "./src/renderer/src/features/chat/components/markdown-renderer";
			export {
				TeamBridgeMarkdown,
				needsLiteralHoldBody,
			} from "./src/renderer/src/features/team-bridge/team-bridge-markdown";
			export { ProjectMarkdown } from "./src/renderer/src/features/projects/project-markdown";
			export { teamBridgeMessageLinks } from "./src/renderer/src/features/team-bridge/link-preview/message-links";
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
			name: "externals",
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

const bundlePath = resolve(CACHE, `bundle-${process.pid}.mjs`);
writeFileSync(bundlePath, bundle.outputFiles[0].text);
const {
	remarkGfm,
	REMARK_GFM_OPTIONS,
	remarkGuardedMath,
	markdownToText,
	askQuestionNeedsBody,
	markdownToHtml,
	htmlToMarkdown,
	SourcePreservingMarkdown,
	canRichEditPrompt,
	MarkdownRenderer,
	TeamBridgeMarkdown,
	needsLiteralHoldBody,
	ProjectMarkdown,
	teamBridgeMessageLinks,
} = await import(pathToFileURL(bundlePath).href);
unlinkSync(bundlePath);

const renderWith = (plugin, source) =>
	renderToStaticMarkup(
		React.createElement(ReactMarkdown, { remarkPlugins: [plugin] }, source),
	);

const parseWith = (plugin, source, options) =>
	options === undefined
		? unified().use(remarkParse).use(plugin).parse(source)
		: unified().use(remarkParse).use(plugin, options).parse(source);

const nodesOf = (tree, type) => {
	const found = [];
	const walk = (node) => {
		if (node.type === type) found.push(node);
		for (const child of node.children ?? []) walk(child);
	};
	walk(tree);
	return found;
};

const textOf = (node) =>
	typeof node.value === "string"
		? node.value
		: (node.children ?? []).map(textOf).join("");

test("negative control: upstream remark-gfm reproduces false-positive <del> on reported line", () => {
	const tree = parseWith(upstreamRemarkGfm, REPORTED_SCREENSHOT_LINE);
	assert.equal(nodesOf(tree, "delete").length, 1);

	const html = renderWith(upstreamRemarkGfm, REPORTED_SCREENSHOT_LINE);
	assert.match(html, DEL_TAG);
	assert.ok(!html.includes("~$205"));
	assert.ok(!html.includes("~$342"));
});

test("shipped remarkGfm exports frozen singleTilde: false options and preserves defaults when merging", () => {
	assert.equal(Object.isFrozen(REMARK_GFM_OPTIONS), true);
	assert.deepEqual(REMARK_GFM_OPTIONS, { singleTilde: false });

	const mergedUndefined = parseWith(remarkGfm, "(~$205) and (~$342)", {
		singleTilde: undefined,
	});
	assert.equal(nodesOf(mergedUndefined, "delete").length, 0);

	const mergedOther = parseWith(remarkGfm, "(~$205) and (~$342)", {
		tablePipeAlign: false,
	});
	assert.equal(nodesOf(mergedOther, "delete").length, 0);

	const explicitSingle = parseWith(remarkGfm, "(~$205) and (~$342)", {
		singleTilde: true,
	});
	assert.equal(nodesOf(explicitSingle, "delete").length, 1);
});

test("shipped remarkGfm keeps single-tilde prose literal across reported and adjacent shapes", () => {
	const cases = [
		{
			label: "exact reported screenshot line",
			source: REPORTED_SCREENSHOT_LINE,
			mustContain: ["~$205–$235/mo", "~$342–$372/mo"],
		},
		{
			label: "home paths",
			source: "Check ~/a and (~/b) right now.",
			mustContain: ["~/a", "(~/b)"],
		},
		{
			label: "numeric ranges",
			source: "Latency is 5~10ms normally and 15~20ms under load.",
			mustContain: ["5~10ms", "15~20ms"],
		},
		{
			label: "other currencies",
			source: "Estimates are (~€50) and (~€100).",
			mustContain: ["(~€50)", "(~€100)"],
		},
		{
			label: "signed percentages",
			source: "Variance is (~+5%) to (~-3%).",
			mustContain: ["(~+5%)", "(~-3%)"],
		},
		{
			label: "plain single-tilde words",
			source: "~not struck~",
			mustContain: ["~not struck~"],
		},
	];

	for (const { label, source, mustContain } of cases) {
		const tree = parseWith(remarkGfm, source);
		assert.equal(
			nodesOf(tree, "delete").length,
			0,
			`${label}: must produce no delete node`,
		);

		const html = renderWith(remarkGfm, source);
		assert.doesNotMatch(html, DEL_TAG, `${label}: must render no <del>`);
		for (const fragment of mustContain) {
			assert.ok(
				html.includes(fragment),
				`${label}: rendered HTML must preserve ${fragment}`,
			);
			assert.ok(
				textOf(tree).includes(fragment),
				`${label}: mdast text must preserve ${fragment}`,
			);
		}
	}
});

test("intentional double-tilde strikethrough renders <del> and triple-tilde fences stay code blocks", () => {
	const wordHtml = renderWith(remarkGfm, "~~deprecated~~ -> replacement");
	assert.match(wordHtml, DEPRECATED_DEL);

	const priceHtml = renderWith(remarkGfm, "~~$205~~ -> $180");
	assert.match(priceHtml, PRICE_DEL);

	const fenceSource = '~~~ts\nconst approx = "~$205";\n~~~';
	const fenceTree = parseWith(remarkGfm, fenceSource);
	assert.equal(nodesOf(fenceTree, "delete").length, 0);
	assert.equal(nodesOf(fenceTree, "code").length, 1);
	assert.equal(nodesOf(fenceTree, "code")[0].value, 'const approx = "~$205";');

	const fenceHtml = renderWith(remarkGfm, fenceSource);
	assert.doesNotMatch(fenceHtml, DEL_TAG);
	assert.match(fenceHtml, FENCED_CODE);
});

test("other GFM features remain intact through shipped remarkGfm", () => {
	const tableHtml = renderWith(
		remarkGfm,
		"| Plan | Cost |\n| --- | --- |\n| Core | ~$205 |\n| Full | ~$342 |",
	);
	assert.match(tableHtml, TABLE_TAG);
	assert.match(tableHtml, TABLE_HEADER);
	assert.match(tableHtml, TABLE_CELL);
	assert.doesNotMatch(tableHtml, DEL_TAG);

	const taskHtml = renderWith(remarkGfm, "- [x] done\n- [ ] todo");
	assert.match(taskHtml, CHECKBOX_INPUT);

	const autolinkHtml = renderWith(remarkGfm, "Visit https://example.com today");
	assert.match(autolinkHtml, AUTOLINK_HREF);

	const footnoteHtml = renderWith(
		remarkGfm,
		"Estimate (~$205)[^1] and (~$342).\n\n[^1]: Monthly run-rate.",
	);
	assert.match(footnoteHtml, FOOTNOTE_REF);
	assert.doesNotMatch(footnoteHtml, DEL_TAG);
	assert.ok(footnoteHtml.includes("~$205"));
	assert.ok(footnoteHtml.includes("~$342"));
});

test("markdownToText preserves approximation tildes and unwraps intentional double-tilde strikethrough", () => {
	const plain = markdownToText(REPORTED_SCREENSHOT_LINE);
	assert.ok(plain.includes("(~$205–$235/mo)"), plain);
	assert.ok(plain.includes("(~$342–$372/mo total live)"), plain);

	assert.equal(markdownToText("Use ~~old~~ new"), "Use old new");
});

test("askQuestionNeedsBody does not treat approximation tildes as formatting, but detects double-tilde strikethrough", () => {
	assert.equal(
		askQuestionNeedsBody("Approve rollout (~$205) and (~$342)?"),
		false,
	);
	assert.equal(askQuestionNeedsBody("Replace ~~old~~ setting?"), true);
});

test("wysiwyg markdownToHtml and htmlToMarkdown keep approximation tildes intact without corrupting them", () => {
	const approx = "Cost is (~$205) and (~$342).";
	const html = markdownToHtml(approx);
	assert.doesNotMatch(html, DEL_TAG);
	assert.ok(html.includes("~$205"), html);
	assert.ok(html.includes("~$342"), html);

	const roundTrip = htmlToMarkdown(html);
	assert.doesNotMatch(roundTrip, DOUBLE_TILDE);
	assert.equal(
		nodesOf(parseWith(remarkGfm, roundTrip), "delete").length,
		0,
		roundTrip,
	);
	assert.equal(textOf(parseWith(remarkGfm, roundTrip)), approx);

	const struckHtml = markdownToHtml("Replace ~~old~~ value.");
	assert.match(struckHtml, OLD_DEL);
	assert.equal(htmlToMarkdown(struckHtml), "Replace ~~old~~ value.");
});

test("canRichEditPrompt accepts approximation tildes and SourcePreservingMarkdown renders no <del>", () => {
	const approx = "Cost is (~$205) and (~$342).";
	assert.equal(canRichEditPrompt(approx), true);

	const dom = new JSDOM('<div id="editor"></div>', {
		url: "http://fixture.invalid",
	});
	const prevWindow = globalThis.window;
	globalThis.window = dom.window;
	try {
		const codec = new SourcePreservingMarkdown("Edit source");
		const root = dom.window.document.createElement("div");
		root.innerHTML = codec.render(approx);
		assert.equal(root.querySelector("del"), null);
		assert.equal(codec.read(root), approx);
	} finally {
		globalThis.window = prevWindow;
		dom.window.close();
	}
});

test("MarkdownRenderer and math+tilde pipeline render reported line and double-tilde strikethrough accurately", () => {
	for (const props of [
		{ content: REPORTED_SCREENSHOT_LINE },
		{ content: REPORTED_SCREENSHOT_LINE, linkify: false },
		{ content: REPORTED_SCREENSHOT_LINE, credentialCitations: true },
	]) {
		const reportedHtml = renderToStaticMarkup(
			React.createElement(MarkdownRenderer, props),
		);
		assert.doesNotMatch(reportedHtml, DEL_TAG);
		assert.ok(reportedHtml.includes("~$205–$235/mo"), reportedHtml);
		assert.ok(reportedHtml.includes("~$342–$372/mo"), reportedHtml);
	}

	const mathAndTildeHtml = renderToStaticMarkup(
		React.createElement(
			ReactMarkdown,
			{
				remarkPlugins: [remarkGfm, remarkGuardedMath],
				rehypePlugins: [[rehypeKatex, { throwOnError: false }]],
			},
			"Scale $x^2$ costs (~$205) to (~$342).",
		),
	);
	assert.doesNotMatch(mathAndTildeHtml, DEL_TAG);
	assert.ok(mathAndTildeHtml.includes('class="katex"'), mathAndTildeHtml);
	assert.ok(!mathAndTildeHtml.includes("katex-error"), mathAndTildeHtml);
	assert.ok(mathAndTildeHtml.includes("~$205"), mathAndTildeHtml);
	assert.ok(mathAndTildeHtml.includes("~$342"), mathAndTildeHtml);

	const intentionalDelHtml = renderToStaticMarkup(
		React.createElement(MarkdownRenderer, {
			content: "~~deprecated~~ -> replacement and ~~$205~~ -> $180",
		}),
	);
	assert.match(intentionalDelHtml, DEPRECATED_DEL);
	assert.match(intentionalDelHtml, PRICE_DEL);
});

test("TeamBridgeMarkdown, ProjectMarkdown, needsLiteralHoldBody, and teamBridgeMessageLinks use singleTilde: false", () => {
	const approx = "Cost (~$205) and (~$342) — see https://example.com";
	assert.equal(needsLiteralHoldBody("Cost (~$205) and (~$342)."), false);
	assert.deepEqual(teamBridgeMessageLinks(approx), ["https://example.com"]);

	const bridgeHtml = renderToStaticMarkup(
		React.createElement(TeamBridgeMarkdown, null, REPORTED_SCREENSHOT_LINE),
	);
	assert.doesNotMatch(bridgeHtml, DEL_TAG);
	assert.ok(bridgeHtml.includes("~$205–$235/mo"), bridgeHtml);
	assert.ok(bridgeHtml.includes("~$342–$372/mo"), bridgeHtml);

	const bridgePassiveHtml = renderToStaticMarkup(
		React.createElement(
			TeamBridgeMarkdown,
			{ passive: true },
			REPORTED_SCREENSHOT_LINE,
		),
	);
	assert.doesNotMatch(bridgePassiveHtml, DEL_TAG);

	const projectHtml = renderToStaticMarkup(
		React.createElement(ProjectMarkdown, null, REPORTED_SCREENSHOT_LINE),
	);
	assert.doesNotMatch(projectHtml, DEL_TAG);
	assert.ok(projectHtml.includes("~$205–$235/mo"), projectHtml);
	assert.ok(projectHtml.includes("~$342–$372/mo"), projectHtml);
});

test("tree-wide wiring guard: only chat/utils/remark-gfm.ts under src/ imports remark-gfm directly", () => {
	const allowed = "src/renderer/src/features/chat/utils/remark-gfm.ts";
	const directImporters = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(fullPath);
				continue;
			}
			if (!SCRIPT_EXTENSION.test(entry.name)) continue;
			const source = readFileSync(fullPath, "utf8");
			if (REMARK_GFM_SPECIFIER.test(source)) {
				directImporters.push(relative(ROOT, fullPath).replaceAll("\\", "/"));
			}
		}
	};
	walk(resolve(ROOT, "src"));
	assert.deepEqual(directImporters, [allowed]);
});
