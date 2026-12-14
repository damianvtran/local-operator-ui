import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, afterEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { compile } from "tailwindcss";
import { over, ratio } from "../src/shared/theme-engine/color.mjs";
import { loadPalettes } from "./palette-source.mjs";

// Exercise the shipped views, including the shared Radix tooltip. jsdom drives
// focus and event flow; the budget check below is not browser pixel evidence.
const dom = new JSDOM("<!doctype html><body><main></main></body>", {
	pretendToBeVisual: true,
	url: "http://localhost/",
});
for (const key of [
	"window",
	"document",
	"Node",
	"Element",
	"HTMLElement",
	"MutationObserver",
	"CustomEvent",
	"Event",
	"KeyboardEvent",
	"MouseEvent",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
])
	globalThis[key] = dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const observed = new WeakMap();
globalThis.ResizeObserver = class {
	constructor(notify) {
		this.notify = notify;
	}
	observe(node) {
		observed.set(node, this.notify);
	}
	unobserve(node) {
		observed.delete(node);
	}
	disconnect() {}
};
const width = 680;
Object.defineProperty(HTMLElement.prototype, "clientWidth", {
	get: () => width,
});
// Inject deliberately long labels to exercise collision handling independently
// of the machine's fonts; unsized jsdom elements otherwise all measure zero.
Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
	get() {
		return this.hasAttribute("data-timeline-label") && this.textContent
			? 64
			: 0;
	},
});
const { createRoot } = await import("react-dom/client");
const bundle = await build({
	stdin: {
		resolveDir: process.cwd(),
		contents: `
			export { ProjectList } from "@features/projects/components/project-list";
			export { ProjectTimeline } from "@features/projects/components/project-timeline";
			export { NO_FILTERS } from "@features/projects/project-filters";
			export { timelineLayout } from "@features/projects/timeline-model";
			export { formatDate, setLocale, t } from "@shared/i18n";
		`,
	},
	bundle: true,
	packages: "external",
	format: "cjs",
	platform: "node",
	jsx: "automatic",
	write: false,
	define: { "import.meta.env": "{}" },
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: { ".css": "empty", ".png": "dataurl", ".svg": "text" },
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
	createRequire(import.meta.url),
	module,
	module.exports,
);
const {
	ProjectList,
	ProjectTimeline,
	NO_FILTERS,
	timelineLayout,
	formatDate,
	setLocale,
	t,
} = module.exports;
const page = document.querySelector("main");
const root = createRoot(page);
const render = (view, props) =>
	act(async () => root.render(createElement(view, props)));
const click = (button) => act(async () => button.click());
const rows = () => [...page.querySelectorAll("[data-project-name]")];
const order = () => rows().map((row) => row.dataset.projectName);
const control = (name) =>
	[...page.querySelectorAll("button")].find(
		(button) =>
			(button.getAttribute("aria-label") ?? button.textContent) === name,
	);
const nowMs = Date.parse("2026-09-20T00:15:00Z");
const todayMs = Date.parse("2026-09-20T00:00:00Z");
const project = (id, target, extra = {}) => ({
	id,
	name: id,
	title: `Shipping ${id}`,
	status: "active",
	target_date: target,
	progress_updated_at: null,
	milestones_completed: 1,
	milestones_total: 4,
	live_sessions: 2,
	estimate: 3,
	estimate_unit: "points",
	...extra,
});
const projects = [
	project("later", "2026-10-15", { team: "alpha" }),
	project("first", "2026-09-18", { owner: "zeta", progress_stale: true }),
	project("today", "2026-09-20", { team: "alpha" }),
];
const list = {
	projects,
	nowMs,
	todayMs,
	sort: { key: "target", direction: "asc" },
	searchPopulation: projects,
	filters: NO_FILTERS,
	query: "",
	teamLabelFor: (name) => name.toUpperCase(),
};
const item = {
	project: project("release", "2026-10-30", {
		start_date: "2026-07-01",
		team: "zeta",
	}),
	milestones: [
		{ name: "Accessibility", target_date: "2026-09-19", status: "overdue" },
		{ name: "Sign off", target_date: "2026-09-19", status: "completed" },
	],
};
const undated = { project: project("backlog", null), milestones: [] };
const timeline = {
	items: [item, undated],
	nowMs,
	pendingDetails: 0,
	failedDetails: 0,
};

afterEach(async () => {
	await act(async () => root.render(null));
	page.removeAttribute("dir");
	setLocale("en");
});
after(async () => {
	await act(async () => root.unmount());
	dom.window.close();
});

test("List compares across teams until grouped; sorting and the project identity survive both", async () => {
	let opened;
	await render(ProjectList, {
		...list,
		onOpen: (p) => {
			opened = p;
		},
	});
	assert.deepEqual(order(), ["first", "today", "later"]);
	assert.equal(page.querySelector("[data-project-team]"), null);
	assert.equal(
		page.querySelector('[aria-sort="ascending"] button').dataset.projectColumn,
		"target",
	);
	assert.ok(rows()[0].textContent.includes("Overdue"));
	assert.ok(rows()[0].textContent.includes("Stale"));
	assert.ok(!rows()[1].textContent.includes("Overdue"));
	await click(rows()[0]);
	assert.equal(opened, projects[1]);
	await render(ProjectList, { ...list, grouped: true });
	assert.deepEqual(order(), ["today", "later", "first"]);
	assert.deepEqual(
		[...page.querySelectorAll("[data-project-team] h3")].map(
			(node) => node.textContent,
		),
		["ALPHA", "ZETA"],
	);
	for (const section of page.querySelectorAll("ul[aria-labelledby]"))
		assert.ok(document.getElementById(section.getAttribute("aria-labelledby")));
});

const spacing = /calc\(var\(--spacing\) \* (\d+)\)/g;
const containerRule = /@container \(width >= (\d+)rem\) \{([\s\S]+?)\n\}/g;
const budgetClasses = /(?:^|:)(?:w-\d+|gap-\d+|px-\d+|hidden|block|flex-1)$/;

test("List headers stay keyboard-reachable after the active column is shed, including RTL", async () => {
	await render(ProjectList, list);
	const columns = [...page.querySelectorAll("[data-project-column]")];
	const [name, status] = columns;
	const progress = columns.at(-1);
	const visible = new Set(columns);
	for (const node of columns)
		Object.defineProperty(node, "offsetParent", {
			get: () => (visible.has(node) ? page : null),
		});
	const press = (key) =>
		act(async () =>
			document.activeElement.dispatchEvent(
				new KeyboardEvent("keydown", { key, bubbles: true }),
			),
		);
	await act(async () => name.focus());
	await press("ArrowLeft");
	assert.equal(document.activeElement, progress);
	visible.delete(progress);
	await act(async () => {
		rows()[0].focus();
		observed.get(progress)();
	});
	assert.equal(document.activeElement, rows()[0]);
	assert.deepEqual(
		columns.filter((el) => el.tabIndex === 0),
		[name],
	);
	name.style.direction = "rtl";
	await act(async () => name.focus());
	await press("ArrowLeft");
	assert.equal(document.activeElement, status);
});

test("List header and rows reserve a real name track through the 680px regression and every column admission", async (context) => {
	await render(ProjectList, { ...list, grouped: true });
	const header = page.querySelector("tr");
	const row = rows()[0];
	// Compile the rendered utilities, not a second list of column breakpoints.
	// jsdom lacks container queries and calc; supply just the queried width and
	// the desktop's default 16px rem, then let CSS resolve responsive overrides.
	const tw = await compile(
		"@theme { --spacing: 0.25rem; } @tailwind utilities;",
	);
	const classes = [...page.querySelectorAll("[class]")]
		.flatMap((el) => [...el.classList])
		.filter((cls) => budgetClasses.test(cls));
	const css = tw
		.build(classes)
		.replace(spacing, (_, n) => `${Number(n) * 4}px`);
	const style = document.createElement("style");
	document.head.append(style);
	const padding = (el) =>
		2 * Number.parseFloat(getComputedStyle(el).paddingInline);
	const tracks = (el) =>
		[...el.children]
			.map((cell) => getComputedStyle(cell))
			.filter((cell) => cell.display !== "none");
	try {
		for (const px of [
			width,
			320,
			360,
			384,
			544,
			640,
			704,
			832,
			944,
			1024,
			1280,
		]) {
			style.textContent = css.replace(containerRule, (_, rem, body) =>
				px >= rem * 16 ? body : "",
			);
			const cells = tracks(row);
			assert.deepEqual(
				cells.map((cell) => cell.width),
				tracks(header).map((cell) => cell.width),
			);
			assert.equal(cells[0].flexGrow, "1");
			const gutters =
				padding(row) + padding(row.closest("[data-lo-pane-edge-cues]"));
			assert.equal(gutters, padding(header));
			const columns = cells
				.slice(1)
				.reduce((sum, cell) => sum + Number.parseFloat(cell.width), 0);
			const title =
				px -
				gutters -
				columns -
				(cells.length - 1) * Number.parseFloat(getComputedStyle(row).gap);
			if (px === width)
				context.diagnostic(
					`At ${width}px: ${gutters}px gutters, ${columns}px fixed cells, ${title}px for project titles before scrollbar`,
				);
			assert.ok(
				title >= (px < 544 ? 128 : 192),
				`at ${px}px the title has ${title}px`,
			);
			if (px === width)
				assert.ok(cells.length >= 3, "status and target still fit");
		}
	} finally {
		style.remove();
	}
});

test("Narrow Fit contains multi-year schedules, and extreme dates can centre in manual zoom", () => {
	const span = {
		startMs: Date.parse("2020-01-01"),
		endMs: Date.parse("2030-01-01"),
	};
	const fit = timelineLayout(span, 320, null);
	assert.equal(fit.namePx + fit.trackPx, 320);
	assert.ok(fit.dayCenter(span.startMs) >= 8);
	assert.ok(fit.dayCenter(span.endMs) <= fit.trackPx - 8);
	for (const tier of ["day", "week", "month", "quarter"]) {
		const manual = timelineLayout(span, 320, tier);
		for (const day of [span.startMs, todayMs, span.endMs]) {
			const offset = manual.scrollFor(day);
			assert.ok(offset >= 0 && offset <= manual.trackPx + manual.namePx - 320);
			assert.equal(manual.centerMs(offset), day);
		}
	}
});

for (const [locale, dir] of [
	["en", "ltr"],
	["ur", "rtl"],
]) {
	test(`Timeline under ${dir}: pins left, centres Today, retains a panned date through zoom and restores Fit`, async (context) => {
		page.dir = dir;
		setLocale(locale);
		await render(ProjectTimeline, { ...timeline, grouped: true });
		const today = control(t("ui.projects.project_model.today"));
		const fit = control(t("ui.projects.project_timeline.fit"));
		const scroller = page.querySelector("[data-lo-pane-edge-cues]");
		assert.equal(today.closest("[dir]"), page);
		assert.equal(scroller.dir, "ltr");
		const axis = page.querySelector("[data-timeline-axis]");
		const corner = axis.firstElementChild;
		const team = page.querySelector("[data-project-team] h3");
		const name = rows()[0].firstElementChild;
		// jsdom has no layout engine. Resolve the actual sticky utilities and
		// inspect the physical coordinates the component gives the browser.
		const tw = await compile(
			"@theme { --spacing: 0.25rem; } @tailwind utilities;",
		);
		const style = document.createElement("style");
		style.textContent = tw.build(["sticky", "left-0"]).replace(spacing, "0px");
		document.head.append(style);
		context.after(() => style.remove());
		for (const pin of [corner, team, name]) {
			assert.equal(getComputedStyle(pin).position, "sticky");
			assert.equal(getComputedStyle(pin).left, "0px");
			assert.equal(pin.style.width, corner.style.width);
		}
		assert.equal(name.lastElementChild.dir, "auto");
		assert.equal(team.firstElementChild.dir, "auto");
		assert.equal(corner.firstElementChild.dir, dir);
		const namePx = Number.parseFloat(corner.style.width);
		const midpoint = (width - namePx) / 2;
		const left = (selector) =>
			Number.parseFloat(page.querySelector(selector).style.left);
		const marker = () => left("[data-timeline-today]");
		assert.equal(fit.disabled, true);
		assert.equal(Number.parseFloat(axis.parentElement.style.width), width);
		await click(today);
		assert.ok(scroller.scrollLeft > 0);
		assert.equal(scroller.scrollLeft + midpoint, marker());
		assert.equal(today.disabled, true);
		const manual = timelineLayout(
			{ startMs: Date.parse("2026-07-01"), endMs: Date.parse("2026-10-30") },
			width,
			"week",
		);
		const panned = todayMs - 6 * 86400000;
		await act(async () => {
			scroller.scrollLeft = manual.scrollFor(panned);
			scroller.dispatchEvent(new Event("scroll"));
		});
		assert.equal(today.disabled, false);
		await click(control(t("ui.projects.project_timeline.zoom_in")));
		assert.equal(marker() - scroller.scrollLeft - midpoint, 6 * 24);
		assert.equal(left("[data-timeline-today-line]"), marker());
		assert.equal(left("[data-milestone]"), marker() - 24);
		assert.ok(left("[data-timeline-bar]") < left("[data-milestone]"));
		const month = (ms) =>
			formatDate(new Date(ms), {
				month: "short",
				year: "numeric",
				timeZone: "UTC",
			});
		assert.equal(corner.lastElementChild.dir, dir);
		assert.equal(corner.lastElementChild.textContent, month(panned));
		// At day resolution the first major tick can be far outside the
		// viewport: panning across a month updates the pinned calendar cue.
		await act(async () => {
			scroller.scrollLeft -= 28 * 24;
			scroller.dispatchEvent(new Event("scroll"));
		});
		assert.equal(
			corner.lastElementChild.textContent,
			month(panned - 28 * 86400000),
		);
		const labels = [...axis.querySelectorAll("[data-timeline-label]")].filter(
			(label) => label.style.visibility === "visible",
		);
		assert.ok(labels.length > 1);
		let right = 0;
		for (const label of labels) {
			assert.equal(label.dir, dir);
			const x = Number.parseFloat(label.parentElement.style.left) + 4;
			assert.ok(x > right);
			right = x + label.offsetWidth;
		}
		assert.ok(
			right <= Number.parseFloat(axis.parentElement.style.width) - namePx,
		);
		await click(today);
		assert.equal(scroller.scrollLeft + midpoint, marker());
		await click(fit);
		assert.equal(scroller.scrollLeft, 0);
		assert.equal(Number.parseFloat(axis.parentElement.style.width), width);
		assert.equal(fit.disabled, true);
	});
}

test("Timeline bars and both Today marks independently clear the graphics contrast floor", async () => {
	await render(ProjectTimeline, timeline);
	// The gradient adds accent over this base; glass removes the gradient.
	// Neither treatment can rely on the highlight to clear the floor.
	const bar = page.querySelector("[data-timeline-bar]");
	assert.ok(bar.classList.contains("bg-accent/75"));
	for (const selector of [
		"[data-timeline-today]",
		"[data-timeline-today-line]",
	]) {
		assert.ok(
			page.querySelector(selector).classList.contains("bg-ink"),
			selector,
		);
	}
	for (const { id, palette } of loadPalettes()) {
		for (const ground of [palette.canvas, palette.rowHover]) {
			assert.ok(
				ratio(over(palette.accent, ground, 0.75), ground) >= 3,
				`${id}: bar`,
			);
			assert.ok(ratio(palette.ink, ground) >= 3, `${id}: Today`);
		}
	}
});

test("Timeline focus discloses every coincident milestone and exact dates; retry and undated projects remain reachable", async () => {
	let opened;
	let retries = 0;
	const props = {
		...timeline,
		failedDetails: 1,
		onRetryDetails: () => {
			retries++;
		},
		onOpen: (entry) => {
			opened = entry;
		},
	};
	await render(ProjectTimeline, props);
	await click(control("Try again"));
	assert.equal(retries, 1);
	assert.equal(page.querySelector("[data-project-team]"), null);
	await render(ProjectTimeline, { ...props, grouped: true });
	assert.equal(
		page.querySelector("[data-project-team]").dataset.projectTeam,
		"zeta",
	);
	const row = rows()[0];
	await act(async () => row.focus());
	const description = document.getElementById(
		row.getAttribute("aria-describedby"),
	);
	assert.ok(description.textContent.includes("Jul 1, 2026 – Oct 30, 2026"));
	assert.ok(
		description.textContent.includes("Accessibility · Overdue · Sep 19, 2026"),
	);
	assert.ok(
		description.textContent.includes("Sign off · Completed · Sep 19, 2026"),
	);
	await click(row);
	assert.equal(opened, item);
	await render(ProjectTimeline, { ...props, items: [undated] });
	assert.equal(page.querySelector("[data-timeline-axis]"), null);
	await click(control("Shipping backlog"));
	assert.equal(opened, undated);
});
