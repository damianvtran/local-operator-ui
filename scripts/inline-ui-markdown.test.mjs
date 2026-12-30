/**
 * Inline Markdown in generative-UI (inline UI) widget text.
 *
 * WHAT THIS PINS. Widget strings are markdown source like transcript prose, but
 * every widget painted them as plain text - a table header reading
 * "`places` mounted" with its backticks visible. Each test below pins one half
 * of the contract:
 *
 *  - inline spans (`code`, **strong**, *em*, ~~del~~, http(s) links) render as
 *    the same DOM/styling the transcript emits, with no literal markers left;
 *  - block constructs, prose `*`, snake_case, an unmatched backtick, inline
 *    `<script>` and a `javascript:` link stay literal, inert text;
 *  - inline chart labels render styled SVG runs and their measurement reflects
 *    the painted text (markers stripped, strong/code faces counted);
 *  - exports (Markdown/CSV/JSON), sort/filter comparisons and highlight
 *    matching keep reading the RAW authored strings, and plain-text contexts
 *    (aria labels, `title`, `alt`, hidden descriptions, live regions) read the
 *    same text with markers stripped.
 */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
	stdin: {
		contents: [
			'export { InlineMarkdown, inlinePlainText, inlineLabel } from "./src/renderer/src/features/chat/canonical/inline-markdown";',
			'export { InlineUiHost } from "./src/renderer/src/features/chat/canonical/inline-ui-host";',
			'export { readInlineUi } from "./src/renderer/src/features/chat/canonical/inline-ui-parts";',
			'export { tableToMarkdown, tableToCsv, tableToJson, filterTableRows, sortTableRows } from "./src/renderer/src/features/chat/canonical/inline-ui-export";',
			'export { inlineTextWidth, resetTextMeasurer, textWidth } from "./src/renderer/src/features/chat/canonical/inline-chart-frame";',
			'export { setLocale } from "./src/renderer/src/shared/i18n";',
			'export { createElement } from "react";',
			'export { createRoot } from "react-dom/client";',
			'export { act } from "react";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
	},
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	tsconfig: "tsconfig.app.json",
});
const bundlePath = new URL(
	`./_inline-ui-markdown-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);

/* jsdom arrives before the bundle so react-dom sees a window when it evaluates
   (see inline-ui-actions.test.mjs). */
const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html>", { url: "http://localhost/" });
const { window } = dom;
Object.defineProperty(window.HTMLElement.prototype, "clientWidth", {
	configurable: true,
	get() {
		const sized = this.closest?.("[data-width]");
		return sized ? Number(sized.getAttribute("data-width")) : 760;
	},
});
/* No real canvas in jsdom; measurement tests install their own fake. */
window.HTMLCanvasElement.prototype.getContext = () => null;
const shims = {
	window,
	document: window.document,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback) => setTimeout(callback, 0),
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
	"HTMLInputElement",
	"SVGElement",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"PointerEvent",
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
window.matchMedia ??= () => ({
	matches: false,
	addEventListener() {},
	removeEventListener() {},
});

const lib = await import(bundlePath.href);
await unlink(bundlePath);
const {
	InlineUiHost,
	InlineMarkdown,
	setLocale,
	createElement: h,
	createRoot,
	act,
} = lib;
setLocale("en");

const mounted = [];
const mount = async (value, width = 760) => {
	const container = document.createElement("div");
	container.setAttribute("data-width", String(width));
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => root.render(h(InlineUiHost, { value })));
	mounted.push(root);
	return container;
};
after(async () => {
	for (const root of mounted) await act(async () => root.unmount());
	window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const read = (payload) =>
	lib.readInlineUi(
		{ version: 1, text: "x", widgets: [{ offset: 0, payload }] },
		"x",
	)?.widgets[0]?.value;

/* `image_grid` and `timeline` own a span (they replace their fallback line). */
const readSpan = (payload) =>
	lib.readInlineUi(
		{ version: 1, text: "x", widgets: [{ offset: 0, span: 1, payload }] },
		"x",
	)?.widgets[0]?.value;

let clipboardText = "";
Object.defineProperty(window.navigator, "clipboard", {
	configurable: true,
	value: {
		writeText: async (text) => {
			clipboardText = text;
		},
		write: async () => {},
	},
});
const click = async (node) => {
	await act(async () => {
		node.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
};

const markup = (text) => renderToStaticMarkup(h(InlineMarkdown, { text }));

/* Hoisted: biome's useTopLevelRegex keeps regex literals out of hot bodies. */
const CODE_PLACES_HTML = /<code dir="ltr">places<\/code>/;
const STRONG_BOLD_HTML = /<strong>bold<\/strong>/;
const EM_EM_HTML = /<em>em<\/em>/;
const DEL_OLD_HTML = /<del>old<\/del>/;
const SAFE_LINK_HTML =
	/<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">docs<\/a>/;
const TAG_RE = /<[^>]+>/g;
const INLINE_STYLE_TAG = /<(?:em|strong|code)\b/;
const BLOCK_TAG = /<(?:h1|h2|ul|ol|li|blockquote|pre)\b/;
const SCRIPT_TAG = /<script/;
const HIGHLIGHTED_ALPHA = /Highlighted: Alpha/;
const HIGHLIGHTED_FIRST_ACT = /Highlighted: First Act/;
const FONT_PX = / (\d+(?:\.\d+)?)px /;
const MONO_FONT = /mono/i;
const WEIGHT_600 = /\b600\b/;
const BUG_FONT_600_13PX = /600 13px/;

/* ------------------------------------------------------------ the primitive */

test("inline spans render the transcript's inline DOM with no literal markers", () => {
	const html = markup(
		"`places` mounted — **bold** and *em* and ~~old~~ and [docs](https://example.com)",
	);
	assert.match(html, CODE_PLACES_HTML);
	assert.match(html, STRONG_BOLD_HTML);
	assert.match(html, EM_EM_HTML);
	assert.match(html, DEL_OLD_HTML);
	assert.match(html, SAFE_LINK_HTML);
	const visible = html.replace(TAG_RE, "");
	for (const marker of ["`", "**", "~~", "[", "](", "*em*"])
		assert.ok(!visible.includes(marker), `${marker} leaked: ${visible}`);
	assert.equal(
		lib.inlinePlainText("`places` mounted **now**"),
		"places mounted now",
	);
});

test("prose asterisks, snake_case and an unmatched backtick stay text", () => {
	for (const literal of [
		"2 * 3 * 4",
		"snake_case_name",
		"unmatched `backtick",
	]) {
		assert.equal(lib.inlinePlainText(literal), literal);
		const html = markup(literal);
		assert.ok(!INLINE_STYLE_TAG.test(html), `${literal} styled: ${html}`);
		assert.equal(html.replace(TAG_RE, ""), literal);
	}
});

test("inline HTML and a javascript: link stay inert text", () => {
	const html = markup("<script>alert(1)</script>");
	assert.ok(!SCRIPT_TAG.test(html), html);
	assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), html);
	assert.equal(
		lib.inlinePlainText("<script>alert(1)</script>"),
		"<script>alert(1)</script>",
	);

	for (const unsafe of [
		"[click](javascript:alert(1))",
		"[local](/tmp/secret.txt)",
	]) {
		const rendered = markup(unsafe);
		assert.ok(!rendered.includes("<a"), `${unsafe} became a link: ${rendered}`);
		assert.ok(
			!rendered.includes("javascript:") && !rendered.includes("/tmp/secret"),
			rendered,
		);
	}
});

test("block constructs in compact slots stay literal text", () => {
	for (const block of [
		"# Roadmap",
		"- one\n- two",
		"> quoted",
		"```\nconst x = 1;\n```",
	]) {
		assert.equal(lib.inlinePlainText(block), block);
		const html = markup(block);
		assert.ok(
			!BLOCK_TAG.test(html),
			`${JSON.stringify(block)} laid out as blocks: ${html}`,
		);
	}
});

/* -------------------------------------------------------------------- table */

const TABLE = {
	type: "table",
	title: "Coverage for `places`",
	columns: ["`places` mounted", "**Score**", "Notes"],
	rows: [
		["Yes — `places` (nearby routes)", 12, "~~old~~ *new*"],
		["No", 3, "[docs](https://example.com)"],
	],
};

test("table headers and string cells render code/strong/em/del, no markers", async () => {
	const container = await mount(read(TABLE));
	assert.equal(
		container.querySelector("figcaption").textContent,
		"Coverage for places",
	);
	assert.ok(container.querySelector("figcaption code"));

	const headers = [...container.querySelectorAll("th[scope=col] button")];
	assert.equal(headers[0].textContent, "places mounted");
	assert.equal(headers[0].querySelector("code")?.textContent, "places");
	assert.equal(headers[1].textContent, "Score");
	assert.equal(headers[1].querySelector("strong")?.textContent, "Score");

	const cells = [...container.querySelectorAll("tbody tr")].map((row) =>
		[...row.querySelectorAll("td")].map((cell) => cell.textContent),
	);
	assert.equal(cells[0][0], "Yes — places (nearby routes)");
	assert.equal(cells[0][2], "old new");
	assert.equal(cells[1][2], "docs");

	const body = container.querySelector("tbody");
	assert.deepEqual(
		[...body.querySelectorAll("code")].map((node) => node.textContent),
		["places"],
	);
	assert.ok(body.querySelector("del")?.textContent === "old");
	assert.ok(body.querySelector("em")?.textContent === "new");
	assert.equal(
		body.querySelector("a")?.getAttribute("href"),
		"https://example.com",
	);
	for (const marker of ["`", "**", "~~"])
		assert.ok(!container.textContent.includes(marker), container.textContent);
});

test("table exports, sort/filter and highlight matching read the raw authored strings", () => {
	const value = read(TABLE);
	assert.equal(
		lib.tableToMarkdown(value.columns, value.rows),
		lib.tableToMarkdown(TABLE.columns, TABLE.rows),
	);
	assert.ok(
		lib.tableToMarkdown(value.columns, value.rows).includes("`places` mounted"),
	);
	assert.ok(
		lib.tableToMarkdown(value.columns, value.rows).includes("**Score**"),
	);
	assert.ok(
		lib
			.tableToCsv(value.columns, value.rows)
			.startsWith("`places` mounted,**Score**,Notes"),
	);
	assert.ok(
		Object.prototype.hasOwnProperty.call(
			JSON.parse(lib.tableToJson(value.columns, value.rows))[0],
			"`places` mounted",
		),
	);
	/* Filter compares the authored text: a query with a marker matches the raw
	   cell and never the rendered one. */
	assert.equal(
		lib.filterTableRows([["`places` mounted"]], "`places`").length,
		1,
	);
	assert.equal(lib.filterTableRows([["places mounted"]], "`places`").length, 0);
	/* Sort compares the authored text too: "*" sorts before letters, so the raw
	   "**b**" row sorts ahead of "a" - as rendered ("b" vs "a") it would not. */
	const sorted = lib.sortTableRows(
		[
			["a", 2],
			["**b**", 1],
		],
		0,
		"asc",
		"en",
	);
	assert.equal(sorted[0][0], "**b**");
});

test("row highlights match the raw first-column value, not the rendered text", async () => {
	const value = read({
		type: "table",
		title: "Raw highlight",
		columns: ["Name", "Count"],
		rows: [
			["`places`", 1],
			["places", 2],
		],
		highlight: ["`places`"],
	});
	const container = await mount(value);
	const highlighted = [
		...container.querySelectorAll("tr[data-lo-table-highlight]"),
	];
	assert.equal(highlighted.length, 1);
	assert.equal(highlighted[0].querySelector("code")?.textContent, "places");
	assert.equal(
		[...container.querySelectorAll("tbody tr")].indexOf(highlighted[0]),
		0,
	);

	const stripped = await mount(
		read({
			type: "table",
			title: "Stripped highlight does not match",
			columns: ["Name", "Count"],
			rows: [["`places`", 1]],
			highlight: ["places"],
		}),
	);
	assert.equal(stripped.querySelector("[data-lo-table-highlight]"), null);
});

/* ------------------------------------------------------------------- charts */

const BAR = {
	type: "bar",
	title: "Revenue for `places` and **partners**",
	unit: "**USD**",
	data: [
		["**North**", 7],
		["`Europe`", 5],
	],
};

test("chart title, unit, axis labels and data table render inline markdown", async () => {
	const container = await mount(read(BAR));
	const figcaption = container.querySelector("figcaption");
	assert.equal(figcaption.textContent, "Revenue for places and partners");
	assert.equal(figcaption.querySelector("code")?.textContent, "places");
	assert.equal(figcaption.querySelector("strong")?.textContent, "partners");

	/* Unit chip (header start) is markdown too. */
	const unit = [...container.querySelectorAll("strong")].find(
		(node) => node.textContent === "USD",
	);
	assert.ok(unit, "unit rendered as strong");

	/* The figure's own plot: the toolbar's lucide icons are `<svg>` too. */
	const svg = container.querySelector('figure svg[direction="ltr"]');
	const xLabels = [...svg.querySelectorAll("text[data-lo-chart-xlabel]")];
	assert.deepEqual(
		xLabels.map((node) => node.textContent),
		["North", "Europe"],
	);
	assert.ok(
		xLabels[0].querySelector('tspan[class~="font-semibold"]'),
		"bold category draws a semibold tspan",
	);
	assert.ok(
		xLabels[1].querySelector('tspan[class~="font-mono"]'),
		"code category draws a mono tspan",
	);
	for (const marker of ["`", "**"])
		assert.ok(!svg.textContent.includes(marker), svg.textContent);

	/* The chart's data table shows the same styled categories. */
	const dataRow =
		container.querySelector("tr[data-lo-chart-highlight-row]") ??
		container.querySelector("tbody tr");
	assert.ok(dataRow);
	const firstCell = dataRow.querySelector("th, td");
	assert.equal(firstCell.textContent, "North");
	assert.ok(firstCell.querySelector("strong"));

	/* Copy data exports the RAW authored labels. */
	clipboardText = "";
	await click(container.querySelector('[data-lo-visual-action="copy-data"]'));
	assert.ok(clipboardText.includes("**North**"), clipboardText);
	assert.ok(clipboardText.includes("`Europe`"), clipboardText);
});

test("series legend and highlights render/announce plain where the surface is prose", async () => {
	const container = await mount(
		read({
			type: "series",
			mode: "grouped",
			title: "Rates",
			labels: ["Jan", "Feb"],
			series: [
				{ label: "**Alpha**", values: [1, 2] },
				{ label: "`Beta`", values: [2, 1] },
			],
			highlightSeries: ["**Alpha**"],
		}),
	);
	const strong = [...container.querySelectorAll("strong")].find(
		(node) => node.textContent === "Alpha",
	);
	const code = [...container.querySelectorAll("code")].find(
		(node) => node.textContent === "Beta",
	);
	assert.ok(strong, "legend/series label renders strong");
	assert.ok(code, "legend/series label renders code");
	/* The hidden description names the highlighted series as visible text. */
	const described = [...container.querySelectorAll("p[hidden]")]
		.map((node) => node.textContent)
		.join(" ");
	assert.match(described, HIGHLIGHTED_ALPHA);
	assert.ok(!described.includes("**"), described);
});

test("SVG measurement reflects the painted label: markers stripped, bold/code faces counted", async () => {
	const calls = [];
	const fake = {
		font: "",
		measureText(text) {
			calls.push([this.font, text]);
			const size = Number(FONT_PX.exec(this.font)?.[1] ?? 13);
			const perChar = MONO_FONT.test(this.font)
				? 11
				: WEIGHT_600.test(this.font)
					? 12
					: 10;
			return { width: Array.from(text).length * perChar * (size / 13) };
		},
	};
	const original = window.HTMLCanvasElement.prototype.getContext;
	window.HTMLCanvasElement.prototype.getContext = () => fake;
	lib.resetTextMeasurer();
	try {
		/* Code: markers are gone and the mono face measures the visible text. */
		assert.equal(lib.inlineTextWidth("`places`", "Sans"), 6 * 11);
		assert.equal(lib.textWidth("`places`", "Sans"), 8 * 10);
		/* Strong: weight 600 measured, not the regular face. */
		assert.equal(lib.inlineTextWidth("**Bold**", "Sans"), 4 * 12);
		assert.equal(lib.inlineTextWidth("Bold", "Sans"), 4 * 10);
		/* Mixed runs add up: "**a** `b`" = bold "a" + space + mono "b". */
		assert.equal(lib.inlineTextWidth("**a** `b`", "Sans"), 12 + 10 + 11);
		assert.ok(
			calls.some(([font]) => BUG_FONT_600_13PX.test(font)),
			"bold run measured at weight 600",
		);
		assert.ok(
			calls.some(([font]) => MONO_FONT.test(font)),
			"code run measured in the mono face",
		);

		/* The heatmap gutter reserves the painted (bold 600) width of a marked-up
		   row label, so it never clips: 9 visible chars x 12 = 108 (+ 8 gutter). */
		const heatmap = await mount(
			read({
				type: "heatmap",
				title: "Load",
				columns: ["Mon", "Tue"],
				rowLabels: ["**Wednesday**", "Mon"],
				rows: [
					[1, 2],
					[3, 4],
				],
			}),
			760,
		);
		const rowLabel = heatmap.querySelector("svg text");
		assert.equal(rowLabel.textContent, "Wednesday");
		assert.equal(Number(rowLabel.getAttribute("x")), 9 * 12);
		assert.ok(rowLabel.querySelector('tspan[class~="font-semibold"]'));
	} finally {
		window.HTMLCanvasElement.prototype.getContext = original;
		lib.resetTextMeasurer();
	}
});

/* --------------------------------------------------- cards, timeline, grid */

test("timeline dates, labels and descriptions render markdown; its table shows it too", async () => {
	const container = await mount(
		readSpan({
			type: "timeline",
			title: "**Reform** & `acts`",
			events: [
				{
					date: "`1802`",
					label: "**First Act**",
					description: "Ran *briefly*",
				},
				{ date: "1833", label: "Factory Act" },
			],
			highlight: ["**First Act**"],
		}),
	);
	const figure = container.querySelector("figure");
	assert.equal(figure.querySelector("figcaption").textContent, "Reform & acts");
	assert.ok(figure.querySelector("figcaption strong"));
	assert.ok(figure.querySelector("figcaption code"));

	const item = container.querySelector('[data-lo-timeline-item="0"]');
	const text = item.textContent;
	assert.ok(text.includes("1802") && !text.includes("`"), text);
	assert.ok(text.includes("First Act") && !text.includes("**"), text);
	assert.ok(text.includes("Ran briefly") && !text.includes("*"), text);
	assert.ok(item.querySelector("strong"));
	assert.ok(item.querySelector("em"));
	assert.ok(item.querySelector("code"));

	const hidden = [...container.querySelectorAll("p[hidden]")]
		.map((node) => node.textContent)
		.join(" ");
	assert.match(hidden, HIGHLIGHTED_FIRST_ACT);
	assert.ok(!hidden.includes("**"), hidden);
});

test("image_grid title and captions render markdown; alt, title and aria names are plain", async () => {
	const container = await mount(
		readSpan({
			type: "image_grid",
			title: "**Before** and `after`",
			images: [{ src: "/tmp/one.png", label: "`After` *shot*" }],
		}),
	);
	const heading = container.querySelector("section > div");
	assert.equal(heading.textContent, "Before and after");
	assert.ok(heading.querySelector("strong"));
	assert.ok(heading.querySelector("code"));

	const figure = container.querySelector("figure[data-grid-tile]");
	const caption = figure.querySelector("figcaption");
	assert.equal(caption.textContent, "After shot");
	assert.ok(caption.querySelector("code"));
	assert.ok(caption.querySelector("em"));
	/* Plain-text contexts: the hover title and (when the tile loads) alt/aria.
	   jsdom never decodes the image, so alt and the expand button's aria-label
	   are pinned through the projection itself. */
	assert.equal(caption.getAttribute("title"), "After shot");
	assert.equal(lib.inlinePlainText("`After` *shot*"), "After shot");
});

test("actions card title, description, item label and description render markdown", async () => {
	const container = await mount(
		read({
			type: "actions",
			title: "*Choose* a `plan`",
			description: "Use **one** option",
			items: [
				{ prompt: "Go", label: "**Next** step", description: "See `details`" },
				{ target: "agents", label: "Browse" },
			],
		}),
	);
	const heading = container.querySelector("h3");
	assert.equal(heading.textContent, "Choose a plan");
	assert.ok(heading.querySelector("em"));
	assert.ok(heading.querySelector("code"));
	const description = heading.nextElementSibling;
	assert.equal(description.textContent, "Use one option");
	assert.ok(description.querySelector("strong"));
	const first = container.querySelector("button[data-inline-action-kind]");
	assert.ok(first.textContent.includes("Next step"));
	assert.ok(!first.textContent.includes("**"), first.textContent);
	assert.ok(first.querySelector("strong"));
	const itemDescription = [...first.querySelectorAll("code")].find(
		(node) => node.textContent === "details",
	);
	assert.ok(itemDescription);
});

test("preferences title, description, field labels and options render; aria names are plain", async () => {
	const container = await mount(
		read({
			type: "preferences",
			title: "`Pick` **one**",
			description: "Choose a *theme*",
			fields: [
				{
					id: "theme",
					kind: "single",
					label: "**Theme**",
					options: ["`dark`", "light"],
				},
				{ id: "tags", kind: "multi", label: "Tags", options: ["**A**", "B"] },
				{ id: "note", kind: "text", label: "`Note`" },
			],
		}),
	);
	const section = container.querySelector("section");
	const heading = section.querySelector("h3");
	assert.equal(heading.textContent, "Pick one");
	assert.ok(heading.querySelector("code"));
	assert.ok(heading.querySelector("strong"));
	const description = heading.nextElementSibling;
	assert.equal(description.textContent, "Choose a theme");
	assert.ok(description.querySelector("em"));

	const legends = [...section.querySelectorAll("legend")];
	assert.equal(legends[0].textContent, "Theme");
	assert.ok(legends[0].querySelector("strong"));
	const radiogroup = section.querySelector('[role="radiogroup"]');
	assert.equal(radiogroup.getAttribute("aria-label"), "Theme");
	const radioLabel = radiogroup.querySelector("label");
	assert.ok(radioLabel.textContent.includes("dark"));
	assert.ok(radioLabel.querySelector("code"));
	const multiButton = [...section.querySelectorAll("button[aria-pressed]")][0];
	assert.equal(multiButton.textContent, "A");
	assert.ok(multiButton.querySelector("strong"));
	const textLabel = [...section.querySelectorAll("span[id]")].find(
		(span) => span.textContent === "Note",
	);
	assert.ok(textLabel?.querySelector("code"));

	for (const marker of ["`", "**", "*theme*"])
		assert.ok(!section.textContent.includes(marker), section.textContent);
});
