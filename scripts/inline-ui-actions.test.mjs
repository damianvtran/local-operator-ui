/**
 * Inline generative-UI tables and visual export: table interactivity
 * (sort/filter/copy), table/CSV/JSON serialisers, chart highlight decoding and
 * rendering, the SVG export serializer, and the hover export toolbar.
 *
 * Harness: `inline-chart.test.mjs`'s esbuild bundle with React external and
 * jsdom installed before the bundle is evaluated (jsdom has no canvas and no
 * clipboard, so those paths are pinned through pure helpers and error cases).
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
			'export { InlineUiHost } from "./src/renderer/src/features/chat/canonical/inline-ui-host";',
			'export { readInlineUi } from "./src/renderer/src/features/chat/canonical/inline-ui-parts";',
			'export { tableToMarkdown, tableToCsv, tableToJson, uniqueColumnKeys, sortTableRows, filterTableRows, serializeSvgForExport, svgDimensions, svgToPngBlob, copySvgAsPng, copyTextToClipboard } from "./src/renderer/src/features/chat/canonical/inline-ui-export";',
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
	`./_inline-ui-actions-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);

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
const { InlineUiHost, setLocale, createElement: h, createRoot, act } = lib;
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

const click = async (node) => {
	await act(async () => {
		node.dispatchEvent(
			new window.MouseEvent("click", { bubbles: true, cancelable: true }),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
};
const setSearch = async (input, value) => {
	const setter = Object.getOwnPropertyDescriptor(
		window.HTMLInputElement.prototype,
		"value",
	).set;
	await act(async () => {
		setter.call(input, value);
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
};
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

// ---- decode -----------------------------------------------------------------

const BAR = {
	type: "bar",
	title: "Revenue by region",
	unit: "USD",
	data: [
		["North", 7],
		["Europe", 5],
	],
};

test("highlight fields decode on every supported widget and leave other fields untouched", () => {
	const bar = read({ ...BAR, highlight: [" Europe "] });
	assert.deepEqual(bar, { ...BAR, highlight: ["Europe"] });
	assert.deepEqual(read(BAR), BAR);
	for (const type of ["bar", "line", "pie", "histogram"]) {
		const value = read({
			type,
			title: "Chart",
			data: [["A", 2]],
			highlight: ["A"],
		});
		assert.deepEqual(value?.highlight, ["A"], type);
		assert.equal(value?.unit, undefined, type);
	}
	const heatmap = read({
		type: "heatmap",
		title: "Grid",
		columns: ["X"],
		rowLabels: ["Y"],
		rows: [[1]],
		highlight: ["Y"],
	});
	assert.deepEqual(heatmap?.highlight, ["Y"]);
	const scatter = read({
		type: "scatter",
		title: "Cloud",
		xLabel: "X",
		yLabel: "Y",
		data: [[1, 2]],
		highlight: [[1, 2]],
	});
	assert.deepEqual(scatter?.highlight, [[1, 2]]);
	const series = read({
		type: "series",
		title: "Sales",
		mode: "grouped",
		labels: ["Jan", "Feb"],
		series: [{ label: "Direct", values: [1, 2] }],
		highlight: ["Feb"],
		highlightSeries: ["Direct"],
	});
	assert.deepEqual(series?.highlight, ["Feb"]);
	assert.deepEqual(series?.highlightSeries, ["Direct"]);
});

test("invalid highlight payloads reject the widget (closed schema)", () => {
	const long = "a".repeat(65);
	for (const highlight of [
		"North",
		[1],
		[""],
		["   "],
		[long],
		Array.from({ length: 9 }, (_, i) => `item ${i}`),
	]) {
		assert.equal(
			read({ ...BAR, highlight }),
			undefined,
			JSON.stringify(highlight),
		);
	}
	for (const highlight of [
		[[1, "x"]],
		[[1, 2, 3]],
		[[1]],
		[[Number.POSITIVE_INFINITY, 1]],
		Array.from({ length: 9 }, (_, i) => [i, i]),
		[1, 2],
	]) {
		assert.equal(
			read({
				type: "scatter",
				title: "Cloud",
				xLabel: "X",
				yLabel: "Y",
				data: [[1, 2]],
				highlight,
			}),
			undefined,
			JSON.stringify(highlight),
		);
	}
	assert.equal(
		read({
			type: "heatmap",
			title: "Grid",
			columns: ["X"],
			rowLabels: ["Y"],
			rows: [[1]],
			highlight: [""],
		}),
		undefined,
	);
	const series = {
		type: "series",
		title: "Sales",
		mode: "grouped",
		labels: ["Jan"],
		series: [{ label: "Direct", values: [1] }],
	};
	assert.equal(
		read({ ...series, highlightSeries: ["a", "b", "c", "d", "e"] }),
		undefined,
	);
	assert.equal(
		read({
			...series,
			highlight: Array.from({ length: 9 }, (_, i) => `item ${i}`),
		}),
		undefined,
	);
	assert.equal(read({ ...series, highlight: [long] }), undefined);
});

// ---- serialisers -------------------------------------------------------------

test("Markdown tables carry alignment, escaped pipes and line breaks", () => {
	const markdown = lib.tableToMarkdown(
		["Region", "Revenue", "Note"],
		[
			["North | East", 1200, "line\nbreak"],
			["Europe", null, "ok"],
		],
	);
	assert.equal(
		markdown,
		[
			"| Region | Revenue | Note |",
			"| --- | ---: | --- |",
			"| North \\| East | 1200 | line<br>break |",
			"| Europe |  | ok |",
		].join("\n"),
	);
	assert.equal(
		lib.tableToMarkdown(["Label", "Value"], [["A", 1]], [false, true]),
		"| Label | Value |\n| --- | ---: |\n| A | 1 |",
	);
});

test("CSV follows RFC 4180 quoting and CRLF records", () => {
	const csv = lib.tableToCsv(
		["Name", "Quote", "Line"],
		[
			["plain", 'say "hi"', 42],
			["comma, here", null, "a\nb"],
		],
	);
	assert.equal(
		csv,
		["Name,Quote,Line", 'plain,"say ""hi""",42', '"comma, here",,"a\nb"'].join(
			"\r\n",
		),
	);
});

test("JSON keys duplicate columns deterministically without dropping cells", () => {
	const columns = ["Region", "Region", "Region_2", ""];
	assert.deepEqual(lib.uniqueColumnKeys(columns), [
		"Region",
		"Region_2",
		"Region_2_2",
		"column_4",
	]);
	const json = JSON.parse(lib.tableToJson(columns, [["A", 1, 2, null]]));
	assert.deepEqual(json, [
		{ Region: "A", Region_2: 1, Region_2_2: 2, column_4: null },
	]);
});

test("row sort is numeric-aware, nulls last in both directions, and stable", () => {
	const rows = [
		["B", 10],
		["A", null],
		["C", 2],
		["D", 10],
	];
	assert.deepEqual(
		lib.sortTableRows(rows, 1, "asc", "en").map((row) => row[0]),
		["C", "B", "D", "A"],
	);
	assert.deepEqual(
		lib.sortTableRows(rows, 1, "desc", "en").map((row) => row[0]),
		["B", "D", "C", "A"],
	);
	assert.deepEqual(
		lib.sortTableRows(rows, 0, "asc", "en").map((row) => row[0]),
		["A", "B", "C", "D"],
	);
	assert.deepEqual(
		lib.filterTableRows(rows, "  b ").map((row) => row[0]),
		["B"],
	);
	assert.equal(lib.filterTableRows(rows, "   ").length, rows.length);
});

// ---- SVG export --------------------------------------------------------------

test("SVG export inlines computed styles, drops classes and sets namespace + size", () => {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("width", "320");
	svg.setAttribute("height", "180");
	svg.setAttribute("viewBox", "0 0 320 180");
	const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
	text.setAttribute("class", "fill-ink text-meta");
	text.setAttribute("x", "10");
	text.textContent = "North";
	svg.append(text);
	document.body.append(svg);
	const styles = new Map([
		["svg", { color: "rgb(1, 2, 3)", "font-family": "Inter" }],
		[
			"text",
			{ fill: "rgb(4, 5, 6)", "font-weight": "600", "font-size": "14px" },
		],
	]);
	const markup = lib.serializeSvgForExport(svg, {
		getComputedStyle: (element) => ({
			getPropertyValue: (property) =>
				styles.get(element.tagName)?.[property] ?? "",
		}),
	});
	svg.remove();
	assert.match(markup, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
	assert.match(markup, /width="320"/);
	assert.match(markup, /height="180"/);
	assert.match(markup, /viewBox="0 0 320 180"/);
	assert.match(markup, /fill: rgb\(4, 5, 6\)/);
	assert.match(markup, /font-weight: 600/);
	assert.match(markup, /font-size: 14px/);
	assert.match(markup, />North</);
	assert.doesNotMatch(markup, /class=/);
	assert.deepEqual(lib.svgDimensions(svg), { width: 320, height: 180 });
});

test("PNG export fails cleanly without a canvas, and clipboard helpers reject without one", async () => {
	await assert.rejects(
		lib.svgToPngBlob(
			'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
		),
		/canvas-unavailable|svg-size-unavailable|svg-decode-failed/,
	);
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("width", "10");
	svg.setAttribute("height", "10");
	document.body.append(svg);
	await assert.rejects(
		lib.copySvgAsPng(svg, {
			serialize: {
				getComputedStyle: () => ({ getPropertyValue: () => "" }),
			},
		}),
		/canvas-unavailable|svg-decode-failed|clipboard-unavailable/,
	);
	svg.remove();
	const previous = window.navigator.clipboard;
	Object.defineProperty(window.navigator, "clipboard", {
		configurable: true,
		value: undefined,
	});
	try {
		await assert.rejects(lib.copyTextToClipboard("x"), /clipboard-unavailable/);
	} finally {
		Object.defineProperty(window.navigator, "clipboard", {
			configurable: true,
			value: previous,
		});
	}
});

// ---- highlight rendering -----------------------------------------------------

const cls = (node) => {
	const value = node.getAttribute("class") ?? "";
	return value;
};
const describedText = (container) => {
	const root = container.querySelector('[role="group"]');
	const ids = root.getAttribute("aria-describedby").split(" ");
	return ids
		.map((id) => document.getElementById(id))
		.filter((node) => node && node.tagName === "P");
};

test("highlighted bar: accent-contrast ink, bold accent label, band, description and bold table row", async () => {
	const container = await mount(
		read({
			...BAR,
			data: [
				["North", 7],
				["Europe", 5],
				["Asia", 3],
			],
			highlight: ["Europe"],
		}),
	);
	const svg = container.querySelector("[role=group] svg[viewBox]");
	const bars = [...svg.querySelectorAll("path[fill=currentColor]")];
	const highlighted = bars.filter(
		(node) => node.getAttribute("data-lo-chart-highlight") === "true",
	);
	assert.equal(highlighted.length, 1);
	assert.match(cls(highlighted[0]), /text-chart-bar-hover/);
	assert.equal(highlighted[0].getAttribute("opacity"), "1");
	for (const bar of bars.filter((b) => b !== highlighted[0]))
		assert.equal(bar.getAttribute("opacity"), "1");
	const label = svg.querySelector('[data-lo-chart-highlight="true"]');
	assert.equal(label.textContent, "Europe");
	assert.match(cls(label), /fill-accent/);
	assert.match(cls(label), /font-semibold/);
	assert.ok(svg.querySelector("[data-lo-chart-highlight-band]"));
	const description = describedText(container).find((node) =>
		/Highlighted:/.test(node.textContent),
	);
	assert.ok(description, "hidden highlight description");
	assert.equal(description.textContent, "Highlighted: Europe");
	const tableRow = container.querySelector(
		'[data-lo-chart-highlight-row="true"]',
	);
	assert.ok(tableRow);
	assert.match(tableRow.innerHTML, /font-semibold/);
});

test("highlighted line, pie, series, scatter and heatmap render emphasis", async () => {
	const line = await mount(
		read({
			type: "line",
			title: "Trend",
			data: [
				["Jan", 2],
				["Feb", 5],
				["Mar", 3],
			],
			highlight: ["Feb"],
		}),
	);
	const lineSvg = line.querySelector("[role=group] svg[viewBox]");
	const dot = lineSvg.querySelector('circle[data-lo-chart-highlight="true"]');
	assert.ok(dot);
	assert.match(cls(dot), /text-chart-bar-hover/);
	assert.equal(dot.getAttribute("r"), "4");
	assert.match(
		cls(lineSvg.querySelector('[data-lo-chart-highlight="true"]')),
		/font-semibold/,
	);
	assert.match(
		describedText(line)
			.map((node) => node.textContent)
			.join(" "),
		/Highlighted: Feb/,
	);

	const pie = await mount(
		read({
			type: "pie",
			title: "Plan",
			data: [
				["Team", 40],
				["Pro", 30],
				["Free", 30],
			],
			highlight: ["Team"],
		}),
	);
	const slice = pie.querySelector(
		'svg [data-lo-chart-highlight="true"][fill="currentColor"]',
	);
	assert.ok(slice);
	assert.match(cls(slice), /text-chart-bar-hover/);
	const pieLabel = pie.querySelector('[data-lo-chart-highlight="true"] tspan');
	assert.match(cls(pieLabel), /fill-accent/);
	assert.match(cls(pieLabel), /font-semibold/);
	assert.match(
		describedText(pie)
			.map((node) => node.textContent)
			.join(" "),
		/Highlighted: Team/,
	);

	const series = await mount(
		read({
			type: "series",
			title: "Sales",
			mode: "grouped",
			labels: ["Jan", "Feb", "Mar"],
			series: [
				{ label: "Direct", values: [1, 2, 3] },
				{ label: "Partners", values: [3, 2, 1] },
			],
			highlight: ["Mar"],
			highlightSeries: ["Partners"],
		}),
	);
	const legendBold = [...series.querySelectorAll("bdi")].find(
		(node) =>
			node.textContent === "Partners" &&
			/font-semibold/.test(cls(node)) &&
			/text-accent/.test(cls(node)),
	);
	assert.ok(legendBold, "highlightSeries bolds its legend entry");
	assert.ok(series.querySelector("[data-lo-chart-highlight-band]"));
	const seriesBars = [...series.querySelectorAll("path[fill=currentColor]")];
	assert.equal(seriesBars.length, 6);
	const highlightedBars = seriesBars.filter(
		(bar) => bar.getAttribute("data-lo-chart-highlight") === "true",
	);
	// March (all series) plus the three Partners bars.
	assert.equal(highlightedBars.length, 4);
	// Only the highlighted series takes highlight ink; the category highlight
	// on March must leave the other series readable in their slot inks.
	assert.equal(
		seriesBars.filter((bar) => /text-chart-bar-hover/.test(cls(bar))).length,
		3,
	);
	assert.equal(
		highlightedBars.filter((bar) => /text-chart-bar-hover/.test(cls(bar)))
			.length,
		3,
	);
	const seriesDesc = describedText(series)
		.map((node) => node.textContent)
		.join(" ");
	assert.match(seriesDesc, /Mar/);
	assert.match(seriesDesc, /Partners/);

	const scatter = await mount(
		read({
			type: "scatter",
			title: "Cloud",
			xLabel: "X",
			yLabel: "Y",
			data: [
				[1, 2],
				[3, 4],
			],
			highlight: [[3, 4]],
		}),
	);
	const point = scatter.querySelector(
		'svg circle[data-lo-chart-highlight="true"]',
	);
	assert.ok(point);
	assert.match(cls(point), /text-chart-bar-hover/);
	assert.match(
		describedText(scatter)
			.map((node) => node.textContent)
			.join(" "),
		/Highlighted: X: 3, Y: 4/,
	);
	assert.ok(scatter.querySelector('[data-lo-chart-highlight-row="true"]'));

	const heatmap = await mount(
		read({
			type: "heatmap",
			title: "Grid",
			columns: ["Mon", "Tue"],
			rowLabels: ["Alpha", "Beta"],
			rows: [
				[1, 2],
				[3, 4],
			],
			highlight: ["Beta"],
		}),
	);
	const rowLabel = heatmap.querySelector(
		'svg text[data-lo-chart-highlight="true"]',
	);
	assert.equal(rowLabel.textContent, "Beta");
	assert.match(cls(rowLabel), /fill-accent/);
	assert.match(cls(rowLabel), /font-semibold/);
	const rowOutline = heatmap.querySelector("[data-lo-chart-highlight-row]");
	assert.ok(rowOutline);
	assert.match(cls(rowOutline), /stroke-accent/);
	assert.ok(heatmap.querySelector('[data-lo-chart-highlight-row="true"]'));
});

test("scatter point names label highlighted callouts and name highlights resolve to points", async () => {
	const payload = {
		type: "scatter",
		title: "Models",
		xLabel: "Speed",
		yLabel: "Quality",
		// The rightmost point sits close enough to the plot's right edge that its
		// callout has to flip to end-anchored (gap 57.6px at 760, name ~86px).
		labels: [
			"Alpha",
			"Bravo",
			"Charlie",
			"Delta",
			"Echo",
			"Foxtrot",
			"Batch scoring",
		],
		data: [
			[0, 2],
			[6, 6],
			[12, 4],
			[18, 7],
			[24, 5],
			[30, 9],
			[36, 4],
		],
		highlight: ["Alpha", " Batch scoring "],
	};
	const value = read(payload);
	assert.deepEqual(value?.labels, payload.labels);
	assert.deepEqual(value?.highlight, [
		[0, 2],
		[36, 4],
	]);
	const container = await mount(value);
	const callouts = [...container.querySelectorAll("[data-lo-scatter-callout]")];
	assert.deepEqual(
		callouts.map((node) => node.getAttribute("data-lo-scatter-callout")),
		["Alpha", "Batch scoring"],
	);
	assert.deepEqual(
		callouts.map((node) => node.textContent),
		["Alpha", "Batch scoring"],
	);
	// The right-edge point's callout flips to end-anchored so its name stays
	// inside the plot; the left-edge one reads outward.
	assert.equal(callouts[0].getAttribute("text-anchor"), "start");
	assert.equal(callouts[1].getAttribute("text-anchor"), "end");
	assert.match(
		describedText(container)
			.map((node) => node.textContent)
			.join(" "),
		/Highlighted: Alpha, Batch scoring/,
	);
	// The point-name column is headed generically, never with the chart title.
	const headers = [
		...container.querySelectorAll("[data-lo-chart-data] th"),
	].map((node) => node.textContent);
	assert.ok(headers.includes("Name"), `headers: ${headers.join(" | ")}`);
	assert.ok(!headers.includes("Models"));
});

test("scatter highlight names that resolve to no point are skipped, not fatal", () => {
	const base = {
		type: "scatter",
		title: "Cloud",
		xLabel: "X",
		yLabel: "Y",
		data: [[1, 2]],
	};
	// No labels to resolve against: the chart survives without any highlight.
	assert.deepEqual(read({ ...base, highlight: ["Alpha"] }), base);
	// A name that matches no point (or is blank / over-long) is skipped too.
	for (const name of ["nope", "", "   ", "a".repeat(65)]) {
		assert.deepEqual(
			read({ ...base, labels: ["Alpha"], highlight: [name] }),
			{ ...base, labels: ["Alpha"] },
			JSON.stringify(name),
		);
	}
	// Resolvable names still highlight; a malformed non-name entry still rejects.
	assert.deepEqual(
		read({ ...base, labels: ["Alpha"], highlight: ["alpha", "Alpha", [1, 2]] }),
		{ ...base, labels: ["Alpha"], highlight: [[1, 2]] },
	);
	assert.equal(
		read({ ...base, labels: ["Alpha"], highlight: ["Alpha", 7] }),
		undefined,
	);
});

test("heatmap highlightColumns outlines the named columns and announces only matched labels", async () => {
	const grid = {
		type: "heatmap",
		title: "Grid",
		columns: ["Mon", "Tue", "Wed"],
		rowLabels: ["Alpha", "Beta"],
		rows: [
			[1, 2, 3],
			[4, 5, 6],
		],
	};
	const value = read({ ...grid, highlightColumns: ["Tue"] });
	assert.deepEqual(value?.highlightColumns, ["Tue"]);
	const container = await mount(value);
	const outlines = [
		...container.querySelectorAll("[data-lo-chart-highlight-col]"),
	];
	assert.equal(outlines.length, 1);
	assert.match(cls(outlines[0]), /stroke-accent/);
	const label = [...container.querySelectorAll("[data-lo-chart-xlabel]")].find(
		(node) => node.textContent === "Tue",
	);
	assert.ok(label);
	assert.equal(label.getAttribute("data-lo-chart-highlight"), "true");
	assert.match(cls(label), /font-semibold/);
	assert.match(
		describedText(container)
			.map((node) => node.textContent)
			.join(" "),
		/Highlighted: Tue/,
	);
	// A requested column the grid does not have draws nothing AND leaves no
	// dangling aria-describedby id behind (review r3).
	const unmatched = await mount(read({ ...grid, highlightColumns: ["Nope"] }));
	assert.equal(unmatched.querySelector("[data-lo-chart-highlight-col]"), null);
	const root = unmatched.querySelector('[role="group"]');
	for (const id of root.getAttribute("aria-describedby").split(" ")) {
		assert.ok(document.getElementById(id), `dangling describedby id: ${id}`);
	}
});

test("table and spreadsheet row highlights mark the matching first-column row", async () => {
	const container = await mount(read({ ...TABLE, highlight: ["Europe"] }));
	const highlighted = [
		...container.querySelectorAll('tr[data-lo-table-highlight="true"]'),
	];
	assert.equal(highlighted.length, 1);
	assert.match(highlighted[0].textContent, /^Europe/);
	assert.match(cls(highlighted[0]), /bg-accent\/10/);
	assert.match(cls(highlighted[0]), /font-semibold/);
	assert.equal(
		container.querySelectorAll("tbody tr").length,
		3,
		"the highlight never filters rows",
	);
	const sheet = await mount(
		read({
			type: "spreadsheet",
			title: "Sheet",
			columns: ["Name", "Score"],
			rows: [
				["B", 2],
				["A", null],
			],
			highlight: ["A"],
		}),
	);
	const sheetRow = sheet.querySelector('tr[data-lo-table-highlight="true"]');
	assert.ok(sheetRow);
	// Row 2 (a spreadsheet numbers its rows from 1), whose first cell is "A".
	assert.match(sheetRow.textContent, /^2A—/);
});

test("series line mode draws one polyline per series and its highlighted series takes highlight ink everywhere", async () => {
	const container = await mount(
		read({
			type: "series",
			title: "Sales",
			mode: "line",
			labels: ["Jan", "Feb", "Mar"],
			series: [
				{ label: "Direct", values: [1, 2, 3] },
				{ label: "Partners", values: [3, 2, 1] },
			],
			highlightSeries: ["Partners"],
		}),
	);
	const figure = container.querySelector("figure");
	assert.equal(figure.getAttribute("data-series-mode"), "line");
	const lines = [
		...container.querySelectorAll("svg g[data-lo-chart-highlight]"),
	].filter((node) => node.querySelector("polyline"));
	assert.equal(lines.length, 1, "only the highlighted series' line is flagged");
	assert.equal(lines[0].getAttribute("data-lo-chart-highlight"), "true");
	assert.match(cls(lines[0]), /text-chart-bar-hover/);
	assert.equal(
		lines[0].querySelector("polyline").getAttribute("stroke-width"),
		"3",
	);
	const all = [...container.querySelectorAll("svg polyline")].map(
		(node) => node.parentElement,
	);
	assert.equal(all.length, 2);
	const other = all.find((node) => node !== lines[0]);
	assert.doesNotMatch(cls(other), /text-chart-bar-hover/);
	assert.equal(
		other.getAttribute("opacity"),
		"0.35",
		"the other series recedes",
	);
	// The legend swatch of the highlighted series draws in the same ink as its
	// line, and its label is bold (design review D2).
	const swatches = [
		...container.querySelectorAll('svg[width="16"][height="8"]'),
	];
	assert.equal(swatches.length, 2);
	const inkSwatches = swatches.filter((node) =>
		/text-chart-bar-hover/.test(cls(node)),
	);
	assert.equal(inkSwatches.length, 1);
	assert.equal(
		inkSwatches[0].parentElement.querySelector("bdi").textContent,
		"Partners",
	);
});

test("Escape in the revealed search row closes it, returns focus to the toggle and leaves a composing Escape to the IME", async () => {
	const container = await mount(TABLE);
	const toggle = container.querySelector('[data-lo-visual-toggle="search"]');
	await click(toggle);
	const search = container.querySelector('input[type="search"]');
	assert.equal(document.activeElement, search, "opening focuses the field");
	// A composing Escape belongs to the IME candidate window, not the table.
	await act(async () => {
		search.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
				isComposing: true,
			}),
		);
	});
	assert.ok(
		container.querySelector('input[type="search"]'),
		"an IME Escape leaves the search row open",
	);
	await act(async () => {
		search.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	assert.equal(container.querySelector('input[type="search"]'), null);
	assert.equal(toggle.getAttribute("aria-pressed"), "false");
	// Focus lands back on the toggle that owns the row, never on <body> (r1).
	assert.equal(document.activeElement, toggle);
});

test("figure captions reserve the hover toolbar's real width (D6)", async () => {
	const table = await mount(TABLE);
	const caption = table.querySelector("figcaption");
	// Toggle + Markdown/CSV/JSON: 4 controls = 4 x 28 + 3 x 2 + 4 = 122px.
	assert.match(
		caption.getAttribute("style"),
		/padding-inline-end: 122px/,
		caption.getAttribute("style"),
	);
	await click(table.querySelector('[data-lo-visual-toggle="search"]'));
	await setSearch(table.querySelector('input[type="search"]'), "e");
	// Clear filters joins the strip: 5 controls = 152px.
	assert.match(
		table.querySelector("figcaption").getAttribute("style"),
		/padding-inline-end: 152px/,
	);
	// A chart carries its two export actions: 2 x 28 + 2 + 4 = 62px.
	const bar = await mount(BAR);
	assert.match(
		bar.querySelector("figcaption").getAttribute("style"),
		/padding-inline-end: 62px/,
	);
});

test("a caption too narrow to keep a readable title beside the toolbar drops below it (D6 re-check)", async () => {
	// The 172px Compact figure is ~122px wide: reserving the 122px strip inline
	// left zero px for the title (one glyph per line, still under the strip).
	const narrow = await mount(TABLE, 172);
	const narrowCaption = narrow.querySelector("figcaption");
	assert.match(
		narrowCaption.getAttribute("style"),
		/padding-block-start: 32px/,
		narrowCaption.getAttribute("style"),
	);
	assert.doesNotMatch(
		narrowCaption.getAttribute("style") ?? "",
		/padding-inline-end/,
	);
	// Widths that fit title and strip together keep the inline reserve.
	const wide = await mount(TABLE, 320);
	assert.match(
		wide.querySelector("figcaption").getAttribute("style"),
		/padding-inline-end: 122px/,
	);
	// 320 - 152 (Clear filters joins) = 168px still holds the 128px minimum.
	await click(wide.querySelector('[data-lo-visual-toggle="search"]'));
	await setSearch(wide.querySelector('input[type="search"]'), "e");
	assert.match(
		wide.querySelector("figcaption").getAttribute("style"),
		/padding-inline-end: 152px/,
	);
	// 260 - 152 = 108px does not: the caption steps below the strip instead.
	const tight = await mount(TABLE, 260);
	await click(tight.querySelector('[data-lo-visual-toggle="search"]'));
	await setSearch(tight.querySelector('input[type="search"]'), "e");
	const tightCaption = tight.querySelector("figcaption");
	assert.match(
		tightCaption.getAttribute("style"),
		/padding-block-start: 32px/,
		tightCaption.getAttribute("style"),
	);
	assert.doesNotMatch(
		tightCaption.getAttribute("style") ?? "",
		/padding-inline-end/,
	);
	// Chart captions (62px strip) keep the inline reserve at 360 and step
	// below it at the narrow Compact width: 172 - 62 = 110px < 128px.
	const chart360 = await mount(BAR, 360);
	assert.match(
		chart360.querySelector("figcaption").getAttribute("style"),
		/padding-inline-end: 62px/,
	);
	const chartNarrow = await mount(BAR, 172);
	assert.match(
		chartNarrow.querySelector("figcaption").getAttribute("style"),
		/padding-block-start: 32px/,
		chartNarrow.querySelector("figcaption").getAttribute("style"),
	);
});

// ---- interactive table -------------------------------------------------------

const TABLE = {
	type: "table",
	title: "Regional breakdown",
	columns: ["Region", "Revenue", "Note"],
	rows: [
		["North America", 240, "steady"],
		["Europe", 180, "a|b"],
		["Asia Pacific", 120, "Growing"],
	],
};

test("tables render at the answer body size with sortable headers and a search toggle that reveals a borderless field", async () => {
	const container = await mount(TABLE);
	const table = container.querySelector("table");
	assert.match(cls(table), /text-body-sm/);
	assert.doesNotMatch(cls(table), /text-meta/);
	const headers = [...container.querySelectorAll("th[scope=col]")];
	assert.equal(headers.length, 3);
	for (const header of headers) {
		assert.equal(header.getAttribute("aria-sort"), "none");
		assert.ok(header.querySelector("button"));
	}
	// Numeric columns keep their trailing alignment and the header buttons keep
	// their full-height hit target (restored: these three assertions were
	// dropped when the search row moved behind the toolbar toggle).
	const revenueHeader = [...container.querySelectorAll("th[scope=col]")].find(
		(header) => /Revenue/.test(header.textContent),
	);
	assert.ok(revenueHeader, "the Revenue column header renders");
	assert.match(cls(revenueHeader), /text-end/);
	assert.match(cls(revenueHeader.querySelector("button")), /justify-end/);
	assert.match(cls(revenueHeader.querySelector("button")), /min-h-6/);
	// The search box is not always present: the toolbar's search toggle opens it.
	assert.equal(container.querySelector('input[type="search"]'), null);
	const toggle = container.querySelector('[data-lo-visual-toggle="search"]');
	assert.ok(toggle);
	assert.equal(toggle.getAttribute("aria-label"), "Search rows");
	assert.equal(toggle.getAttribute("aria-pressed"), "false");
	// Pressed takes the measured pressed fill, not a plain accent-wash that
	// measured ~1.0:1 against the canvas and matched the ghost hover (D4).
	assert.match(
		cls(toggle),
		/aria-pressed:bg-\[color-mix\(in_oklab,var\(--color-accent-wash\)_80%,var\(--color-accent\)\)\]/,
	);
	await click(toggle);
	assert.equal(toggle.getAttribute("aria-pressed"), "true");
	const search = container.querySelector('input[type="search"]');
	assert.ok(search);
	assert.equal(search.getAttribute("placeholder"), "Search rows");
	assert.equal(search.getAttribute("aria-label"), "Search rows");
	assert.equal(
		search.closest("div")?.className.includes("border-0") ||
			search.className.includes("border-0"),
		true,
	);
	// Chromium's native search cancel × is hidden inside the borderless field (D5).
	assert.match(cls(search), /webkit-search-cancel-button\]:hidden/);
	assert.equal(container.querySelector('[aria-live="polite"]'), null);
	await click(toggle);
	assert.equal(container.querySelector('input[type="search"]'), null);
});

test("header clicks sort ascending, then descending, then clear back to the authored order", async () => {
	const container = await mount(TABLE);
	const revenue = [...container.querySelectorAll("th[scope=col] button")].find(
		(button) => /Revenue/.test(button.textContent),
	);
	const firstColumn = () =>
		[...container.querySelectorAll("tbody tr")].map(
			(row) => row.querySelector("td, th")?.textContent,
		);
	await click(revenue);
	assert.equal(revenue.closest("th").getAttribute("aria-sort"), "ascending");
	assert.deepEqual(firstColumn(), ["Asia Pacific", "Europe", "North America"]);
	await click(revenue);
	assert.equal(revenue.closest("th").getAttribute("aria-sort"), "descending");
	assert.deepEqual(firstColumn(), ["North America", "Europe", "Asia Pacific"]);
	await click(revenue);
	assert.equal(revenue.closest("th").getAttribute("aria-sort"), "none");
	assert.deepEqual(
		firstColumn(),
		["North America", "Europe", "Asia Pacific"],
		"the cleared state restores the agent's authored row order",
	);

	const sheet = await mount({
		type: "spreadsheet",
		title: "Sheet",
		columns: ["Name", "Score"],
		rows: [
			["B", 2],
			["A", null],
			["C", 1],
		],
	});
	const score = [...sheet.querySelectorAll("th[scope=col] button")].find(
		(button) => /Score/.test(button.textContent),
	);
	const names = () =>
		[...sheet.querySelectorAll("tbody tr")].map(
			(row) => row.querySelectorAll("th, td")[1]?.textContent,
		);
	await click(score);
	assert.deepEqual(names(), ["C", "B", "A"]);
	await click(score);
	assert.deepEqual(names(), ["B", "C", "A"]);
	await click(score);
	assert.equal(score.closest("th").getAttribute("aria-sort"), "none");
	assert.deepEqual(names(), ["B", "A", "C"]);
});

test("the revealed search row filters case-insensitively, announces counts and shows an empty state", async () => {
	const container = await mount(TABLE);
	await click(container.querySelector('[data-lo-visual-toggle="search"]'));
	const search = container.querySelector('input[type="search"]');
	assert.ok(search);
	const live = () =>
		container.querySelector('[aria-live="polite"]').textContent;
	const rows = () => [...container.querySelectorAll("tbody tr")];
	await setSearch(search, "growing");
	assert.equal(rows().length, 1);
	assert.match(rows()[0].textContent, /Asia Pacific/);
	assert.equal(live(), "1 of 3 rows");
	await setSearch(search, "europe");
	assert.equal(rows().length, 1);
	assert.match(rows()[0].textContent, /Europe/);
	await setSearch(search, "zzz");
	assert.equal(rows().length, 1);
	assert.match(rows()[0].textContent, /No matching rows/);
	assert.equal(live(), "0 of 3 rows");
	await setSearch(search, "");
	assert.equal(rows().length, 3);
	assert.equal(container.querySelector('[aria-live="polite"]'), null);
	// Closing the search (Escape or the toggle) clears the query too.
	await setSearch(search, "europe");
	assert.equal(rows().length, 1);
	await act(async () => {
		search.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	assert.equal(container.querySelector('input[type="search"]'), null);
	assert.equal(rows().length, 3);
});

test("table copy actions copy the visible rows in sorted/filtered order", async () => {
	const container = await mount(TABLE);
	await click(container.querySelector('[data-lo-visual-toggle="search"]'));
	const search = container.querySelector('input[type="search"]');
	const revenue = [...container.querySelectorAll("th[scope=col] button")].find(
		(button) => /Revenue/.test(button.textContent),
	);
	const action = (id) =>
		container.querySelector(`[data-lo-visual-action="${id}"]`);
	assert.equal(
		action("copy-markdown").getAttribute("aria-label"),
		"Copy as Markdown",
	);
	assert.equal(action("copy-csv").getAttribute("aria-label"), "Copy as CSV");
	assert.equal(action("copy-json").getAttribute("aria-label"), "Copy as JSON");
	assert.ok(container.querySelector("[data-lo-visual-toolbar]"));
	await setSearch(search, "e");
	await click(revenue);
	const visible = [
		["Europe", 180, "a|b"],
		["North America", 240, "steady"],
	];
	clipboardText = "";
	await click(action("copy-markdown"));
	assert.equal(clipboardText, lib.tableToMarkdown(TABLE.columns, visible));
	clipboardText = "";
	await click(action("copy-csv"));
	assert.equal(clipboardText, lib.tableToCsv(TABLE.columns, visible));
	clipboardText = "";
	await click(action("copy-json"));
	assert.equal(clipboardText, lib.tableToJson(TABLE.columns, visible));
	assert.deepEqual(
		JSON.parse(clipboardText).map((row) => row.Region),
		["Europe", "North America"],
	);
});

test("clear filters resets search and sort and only shows while a view is active", async () => {
	const container = await mount(TABLE);
	const action = (id) =>
		container.querySelector(`[data-lo-visual-action="${id}"]`);
	const original = ["North America", "Europe", "Asia Pacific"];
	const firstColumn = () =>
		[...container.querySelectorAll("tbody tr")].map(
			(row) => row.querySelector("td, th")?.textContent,
		);
	assert.equal(action("clear-filters"), null);
	await click(container.querySelector('[data-lo-visual-toggle="search"]'));
	const search = container.querySelector('input[type="search"]');
	await setSearch(search, "e");
	const revenue = [...container.querySelectorAll("th[scope=col] button")].find(
		(button) => /Revenue/.test(button.textContent),
	);
	await click(revenue);
	assert.ok(action("clear-filters"));
	assert.equal(
		action("clear-filters").getAttribute("aria-label"),
		"Clear filters",
	);
	await click(action("clear-filters"));
	assert.equal(search.value, "");
	assert.equal(revenue.closest("th").getAttribute("aria-sort"), "none");
	assert.deepEqual(firstColumn(), original);
	assert.equal(action("clear-filters"), null);
});

test("chart hover toolbar copies chart data as a Markdown table and offers PNG copy", async () => {
	const container = await mount(BAR);
	const copyData = container.querySelector(
		'[data-lo-visual-action="copy-data"]',
	);
	const copyImage = container.querySelector(
		'[data-lo-visual-action="copy-image"]',
	);
	assert.equal(copyData.getAttribute("aria-label"), "Copy data");
	assert.equal(copyImage.getAttribute("aria-label"), "Copy image");
	assert.ok(container.querySelector("[data-lo-visual-toolbar]"));
	clipboardText = "";
	await click(copyData);
	assert.equal(
		clipboardText,
		"|  | USD |\n| --- | ---: |\n| North | 7 |\n| Europe | 5 |",
	);
});

test("SSR static markup includes the interactive table and chart export toolbar", () => {
	const tableMarkup = renderToStaticMarkup(
		React.createElement(InlineUiHost, { value: TABLE }),
	);
	assert.match(tableMarkup, /data-lo-visual-toolbar/);
	assert.match(tableMarkup, /data-lo-visual-action="copy-markdown"/);
	assert.match(tableMarkup, /data-lo-visual-toggle="search"/);
	assert.doesNotMatch(tableMarkup, /<input[^>]*type="search"/);
	assert.match(tableMarkup, /text-body-sm/);
	assert.match(tableMarkup, /aria-sort="none"/);
	const barMarkup = renderToStaticMarkup(
		React.createElement(InlineUiHost, {
			value: { ...BAR, highlight: ["Europe"] },
		}),
	);
	assert.match(barMarkup, /data-lo-visual-action="copy-image"/);
	assert.match(barMarkup, /data-lo-visual-action="copy-data"/);
});
