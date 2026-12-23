import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * Settings > Appearance > Sidebar, mounted for real: the four rows write the
 * stores they claim to, group by goes through the SAME `chatSidebarView` the View
 * options menu reads, and the preview is one DOM node that is updated in place.
 */

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// jsdom's own accessors refuse to be read out of scope.
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.matchMedia = (query) => ({
	media: query,
	matches: false,
	addEventListener: () => {},
	removeEventListener: () => {},
});
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
globalThis.localStorage = dom.window.localStorage;
const { createRoot } = await import("react-dom/client");
const TRAILING_COUNT = /\d+$/;
const WHITESPACE = /\s+/;
// Any radius utility but `rounded-none`: the tag mark must be a sharp square.
const ANY_RADIUS = /(^|\s)rounded(-|\s|$)(?!none)/;
after(() => dom.window.close());

const bundle = await build({
	stdin: {
		contents: `
			export { SidebarAppearanceSettingsFor } from "./src/renderer/src/features/settings/components/sidebar-appearance-setting";
			export { SidebarAppearancePreview } from "./src/renderer/src/features/settings/components/sidebar-appearance-preview";
			export { ChatSidebarViewMenu } from "./src/renderer/src/features/chat/components/chat-sidebar-view-menu";
			export { DEFAULT_SIDEBAR_VIEW, parseSidebarView } from "./src/renderer/src/features/chat/chat-sidebar-view";
			export { DEFAULT_SIDEBAR_APPEARANCE, SIDEBAR_ROW_BOX_STYLE, SIDEBAR_ROW_STYLE, sidebarRowDensityClass } from "./src/renderer/src/features/chat/sidebar-appearance";
			export { SIDEBAR_DEFAULT_WIDTH } from "./src/renderer/src/features/chat/chat-sidebar-layout";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
		"@renderer": "./src/renderer/src",
	},
	external: ["react", "react-dom", "react/jsx-runtime"],
	loader: {
		".css": "empty",
		".png": "empty",
		".svg": "empty",
		".webp": "empty",
	},
	jsx: "automatic",
	write: false,
});
const bundlePath = new URL(
	"./_sidebar-appearance-settings.bundle.mjs",
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));
const lib = await import(bundlePath.href);
const store = lib.useUiPreferencesStore;

async function mount(t, element) {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () => root.render(element));
	return { container, root };
}
const reset = () => {
	store.setState({
		chatSidebarView: lib.DEFAULT_SIDEBAR_VIEW,
		sidebarAppearance: lib.DEFAULT_SIDEBAR_APPEARANCE,
	});
};
/** The stored view with the tag sub-headings switched on, as View options writes it. */
const tagsOn = () =>
	store.setState({
		chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, tagsEnabled: true },
	});
/** Radix tabs activate on a primary-button mousedown. */
async function press(trigger) {
	await act(async () => {
		trigger.dispatchEvent(
			new dom.window.MouseEvent("mousedown", { bubbles: true, button: 0 }),
		);
	});
}
const row = (container, id) =>
	container.querySelector(`[data-search-row="${id}"]`);
const tab = (container, id, label) =>
	[...row(container, id).querySelectorAll('[role="tab"]')].find(
		(node) => node.textContent === label,
	);
const selected = (container, id) =>
	[...row(container, id).querySelectorAll('[role="tab"]')]
		.filter((node) => node.getAttribute("aria-selected") === "true")
		.map((node) => node.textContent);

/**
 * The user's own "Split time sections by tag" on: the preview's Pinned splits by
 * tag under "As today" only then. Tests about the tag headings start from it.
 */
const splitSectionsOn = () =>
	act(async () => {
		store.setState({
			chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, tagsEnabled: true },
		});
	});
const settings = (tagsAvailable) =>
	React.createElement(lib.SidebarAppearanceSettingsFor, { tagsAvailable });

test("every control starts on the value that draws today's sidebar", async (t) => {
	reset();
	const { container } = await mount(t, settings(true));
	assert.deepEqual(selected(container, "appearance.sidebar-group-by"), [
		"Time section",
	]);
	assert.deepEqual(selected(container, "appearance.sidebar-density"), [
		"Comfortable",
	]);
	assert.deepEqual(selected(container, "appearance.sidebar-time"), ["On"]);
	assert.deepEqual(selected(container, "appearance.sidebar-pictures"), ["Off"]);
	assert.deepEqual(selected(container, "appearance.sidebar-colour"), ["Off"]);
	assert.deepEqual(selected(container, "appearance.sidebar-row-dots"), [
		"Unread only",
	]);
	assert.deepEqual(selected(container, "appearance.sidebar-tag-headings"), [
		"Standard",
	]);
	assert.deepEqual(selected(container, "appearance.sidebar-fold-headings"), [
		"Off",
	]);
});

test("density, time and pictures write sidebarAppearance, one field each", async (t) => {
	reset();
	const { container } = await mount(t, settings(true));
	await press(tab(container, "appearance.sidebar-density", "Compact"));
	assert.deepEqual(store.getState().sidebarAppearance, {
		...lib.DEFAULT_SIDEBAR_APPEARANCE,
		density: "compact",
	});
	await press(tab(container, "appearance.sidebar-time", "Off"));
	await press(tab(container, "appearance.sidebar-pictures", "On"));
	assert.deepEqual(store.getState().sidebarAppearance, {
		...lib.DEFAULT_SIDEBAR_APPEARANCE,
		density: "compact",
		timeOnRows: false,
		agentPictures: true,
	});
	// The four newer rows write their own field and nothing else.
	await press(tab(container, "appearance.sidebar-colour", "On"));
	await press(tab(container, "appearance.sidebar-row-dots", "Unread + tag"));
	await press(tab(container, "appearance.sidebar-tag-headings", "Clear"));
	await press(tab(container, "appearance.sidebar-fold-headings", "On"));
	assert.deepEqual(store.getState().sidebarAppearance, {
		density: "compact",
		timeOnRows: false,
		agentPictures: true,
		colourful: true,
		rowDots: "unread-tag",
		tagHeadings: "clear",
		foldHeadings: true,
		navStyle: "list",
		badgeStyle: "count",
		pinnedChats: "today",
	});
	await press(tab(container, "appearance.sidebar-density", "Comfortable"));
	assert.equal(store.getState().sidebarAppearance.density, "comfortable");
});

test("group by writes the whole next chatSidebarView, and the View options menu shows it", async (t) => {
	reset();
	const pins = ["a", "b"];
	store.setState({
		chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, orderBy: "recent", pins },
	});
	const before = store.getState().chatSidebarView;
	const { container } = await mount(t, settings(true));
	await press(tab(container, "appearance.sidebar-group-by", "Tag"));
	const view = store.getState().chatSidebarView;
	assert.equal(view.groupBy, "tag");
	assert.deepEqual(
		{ ...view, groupBy: before.groupBy },
		before,
		"only groupBy moved",
	);
	// The menu, read from the same store, ticks Tag.
	const menu = await mount(
		t,
		React.createElement(lib.ChatSidebarViewMenu, {
			view: lib.parseSidebarView(view),
			onView: () => {},
			tagsAvailable: true,
		}),
	);
	const checked = [
		...menu.container.querySelectorAll(
			'[data-sidebar-view-choice][aria-checked="true"]',
		),
	].map((node) => node.getAttribute("data-sidebar-view-choice"));
	assert.ok(checked.includes("tag"), checked.join());
	// And back: the Settings row reflects a write the menu would make.
	store.setState({ chatSidebarView: { ...view, groupBy: "section" } });
	await act(async () => {});
	assert.deepEqual(selected(container, "appearance.sidebar-group-by"), [
		"Time section",
	]);
});

test("Tag is absent, not disabled, without the tag capability, and Time stays selected", async (t) => {
	reset();
	store.setState({
		chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, groupBy: "tag" },
	});
	const { container } = await mount(t, settings(false));
	assert.ok(
		tab(container, "appearance.sidebar-group-by", "Tag") === undefined,
		"the Tag option is drawn without the tag capability",
	);
	assert.deepEqual(selected(container, "appearance.sidebar-group-by"), [
		"Time section",
	]);
	// The stored value is NOT rewritten by looking at the page.
	assert.equal(store.getState().chatSidebarView.groupBy, "tag");
});

test("a list grouped another way is shown truthfully, unselectable here, and never rewritten", async (t) => {
	for (const [groupBy, label] of [
		["agent", "Agent and team"],
		["flat", "In one list"],
	]) {
		reset();
		store.setState({
			chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, groupBy },
		});
		const { container } = await mount(t, settings(true));
		assert.deepEqual(selected(container, "appearance.sidebar-group-by"), [
			label,
		]);
		assert.equal(
			tab(container, "appearance.sidebar-group-by", label).disabled,
			true,
		);
		assert.ok(
			row(container, "appearance.sidebar-group-by").textContent.includes(
				"View options",
			),
		);
		await press(tab(container, "appearance.sidebar-group-by", label));
		assert.equal(store.getState().chatSidebarView.groupBy, groupBy);
	}
});

test("the preview is ONE DOM node, updated in place, whichever setting changes", async (t) => {
	reset();
	tagsOn();
	const { container } = await mount(t, settings(true));
	await splitSectionsOn();
	const root = container.querySelector("[data-sidebar-appearance-preview]");
	const samples = root.querySelector("[inert]");
	const rowNodes = [...root.querySelectorAll("[data-preview-row]")];
	assert.equal(rowNodes.length, 4);
	assert.equal(samples.getAttribute("aria-hidden"), "true");
	const same = () => {
		// `ok(a === b)`, never `equal(a, b)`: a failed `equal` makes Node print
		// both DOM nodes, which once ran a forced remount out of memory.
		assert.ok(
			container.querySelector("[data-sidebar-appearance-preview]") === root,
			"the preview root was replaced by a different DOM node",
		);
		assert.ok(
			root.querySelector("[inert]") === samples,
			"the inert sample list was replaced by a different DOM node",
		);
		// Rows survive too, regrouping included: they are moved, not rebuilt.
		assert.deepEqual(
			[...root.querySelectorAll("[data-preview-row]")]
				.map((n) => n.getAttribute("data-preview-row"))
				.sort(),
			rowNodes.map((n) => n.getAttribute("data-preview-row")).sort(),
		);
		for (const node of rowNodes)
			assert.ok(root.contains(node), "a row node was replaced");
	};
	assert.ok(root.textContent.includes("Preview with sample chats"));
	// The name only: a tag heading's count is part of its text.
	const heads = () =>
		[...root.querySelectorAll("[data-sidebar-section-heading]")].map((n) =>
			n.textContent.replace(TRAILING_COUNT, ""),
		);
	assert.deepEqual(heads(), [
		"Pinned",
		"Work",
		"Home",
		"Today",
		"Work",
		"This week",
	]);
	const timed = () => root.querySelectorAll("[data-preview-time]").length;
	const marks = () =>
		root.querySelectorAll(
			'[data-session-mark="plate"], [data-session-mark="spacer"]',
		).length;
	const compact = () => rowNodes.map((n) => n.className.includes("min-h-7"));
	assert.equal(timed(), 3);
	assert.equal(marks(), 0);
	assert.deepEqual(compact(), [false, false, false, false]);

	await press(tab(container, "appearance.sidebar-group-by", "Tag"));
	same();
	assert.deepEqual(heads(), ["Work", "Home"]);
	await press(tab(container, "appearance.sidebar-density", "Compact"));
	same();
	assert.deepEqual(compact(), [true, true, true, true]);
	await press(tab(container, "appearance.sidebar-time", "Off"));
	same();
	assert.equal(timed(), 0);
	await press(tab(container, "appearance.sidebar-pictures", "On"));
	same();
	assert.equal(
		marks(),
		3,
		"the plain agents get a plate, the no-agent chat a spacer",
	);
	// And back to today's.
	await press(tab(container, "appearance.sidebar-group-by", "Time section"));
	await press(tab(container, "appearance.sidebar-density", "Comfortable"));
	await press(tab(container, "appearance.sidebar-time", "On"));
	await press(tab(container, "appearance.sidebar-pictures", "Off"));
	same();
	assert.deepEqual(heads(), [
		"Pinned",
		"Work",
		"Home",
		"Today",
		"Work",
		"This week",
	]);
	assert.equal(timed(), 3);
	assert.equal(marks(), 0);
});

test("the preview under Agent and team grouping shows agent headings, never the time sections", async (t) => {
	reset();
	store.setState({
		chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, groupBy: "agent" },
	});
	const { container } = await mount(t, settings(true));
	const root = container.querySelector("[data-sidebar-appearance-preview]");
	assert.equal(root.getAttribute("data-preview-group-by"), "agent");
	const heads = [
		...root.querySelectorAll("[data-sidebar-section-heading]"),
	].map((n) => n.textContent);
	assert.deepEqual(heads, ["Default agent", "Ungrouped"]);
	// The same four sample rows, all drawn, none lost to the new arm.
	assert.deepEqual(
		[...root.querySelectorAll("[data-preview-row]")]
			.map((n) => n.getAttribute("data-preview-row"))
			.sort(),
		["budget", "launch", "question", "report"],
	);
	// Leaving Agent and team for the stored default restores the time sections.
	await act(async () => {
		store.setState({
			chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, groupBy: "section" },
		});
	});
	assert.deepEqual(
		[...root.querySelectorAll("[data-sidebar-section-heading]")].map(
			(n) => n.textContent,
		),
		["Pinned", "Today", "This week"],
	);
});

test("pinned chats writes its own field, and the preview's Pinned sample splits in place", async (t) => {
	reset();
	const { container } = await mount(t, settings(true));
	const root = container.querySelector("[data-sidebar-appearance-preview]");
	const rowNodes = [...root.querySelectorAll("[data-preview-row]")];
	const headNodes = () => [...root.querySelectorAll("[data-preview-heading]")];
	const timeHeadings = () =>
		headNodes().filter((node) =>
			["Pinned", "Today", "This week"].includes(
				node.textContent.replace(TRAILING_COUNT, ""),
			),
		);
	let sections = timeHeadings();
	assert.equal(sections.length, 3);
	const same = () => {
		// `ok(a === b)`, never `equal(a, b)`: see the first preview test.
		assert.ok(
			container.querySelector("[data-sidebar-appearance-preview]") === root,
			"the preview root was replaced",
		);
		for (const node of rowNodes)
			assert.ok(root.contains(node), "a row node was replaced");
		for (const node of sections)
			assert.ok(root.contains(node), "a time heading node was replaced");
	};
	const names = () =>
		headNodes().map((node) => node.textContent.replace(TRAILING_COUNT, ""));
	// The sample chats in the order the card draws them, with the heading above each.
	const order = () =>
		[
			...root.querySelectorAll("[data-preview-heading], [data-preview-row]"),
		].map(
			(node) =>
				node.getAttribute("data-preview-row") ??
				node.textContent.replace(TRAILING_COUNT, ""),
		);
	const today = () => ({ ...lib.DEFAULT_SIDEBAR_APPEARANCE });
	assert.deepEqual(store.getState().sidebarAppearance, today());
	// "As today" with the time sections unsplit (the default): Pinned is flat.
	assert.deepEqual(order().slice(0, 4), [
		"Pinned",
		"report",
		"launch",
		"Today",
	]);
	await press(tab(container, "appearance.sidebar-pinned", "One list"));
	same();
	assert.deepEqual(store.getState().sidebarAppearance, {
		...today(),
		pinnedChats: "list",
	});
	// One list: the pin order, no tag heading inside Pinned; Today stays unsplit.
	assert.deepEqual(order().slice(0, 4), [
		"Pinned",
		"report",
		"launch",
		"Today",
	]);
	assert.deepEqual(names(), ["Pinned", "Today", "This week"]);
	await press(tab(container, "appearance.sidebar-pinned", "By tag"));
	same();
	assert.equal(store.getState().sidebarAppearance.pinnedChats, "tag");
	assert.deepEqual(order().slice(0, 5), [
		"Pinned",
		"Work",
		"launch",
		"Home",
		"report",
	]);
	// It acts on Time section only: Tag and One list have no Pinned section.
	await press(tab(container, "appearance.sidebar-group-by", "Tag"));
	assert.deepEqual(names(), ["Work", "Home"]);
	await press(tab(container, "appearance.sidebar-group-by", "Time section"));
	// A regrouping replaces the headings (rows are moved), so read them again.
	sections = timeHeadings();
	await press(tab(container, "appearance.sidebar-pinned", "As today"));
	same();
	assert.deepEqual(store.getState().sidebarAppearance, today());
});

test("the preview's Pinned follows the user's own Split time sections by tag: As today is One list when unsplit and By tag when split", async (t) => {
	reset();
	const { container } = await mount(t, settings(true));
	const root = container.querySelector("[data-sidebar-appearance-preview]");
	const rowNodes = [...root.querySelectorAll("[data-preview-row]")];
	const order = () =>
		[...root.querySelectorAll("[data-preview-heading], [data-preview-row]")]
			.map(
				(node) =>
					node.getAttribute("data-preview-row") ??
					node.textContent.replace(TRAILING_COUNT, ""),
			)
			.slice(0, 5)
			.join(",");
	const same = () => {
		// `ok(a === b)`, never `equal(a, b)`: see the first preview test.
		assert.ok(
			container.querySelector("[data-sidebar-appearance-preview]") === root,
			"the preview root was replaced",
		);
		for (const node of rowNodes)
			assert.ok(root.contains(node), "a row node was replaced");
	};
	const pick = (label) =>
		press(tab(container, "appearance.sidebar-pinned", label));
	const FLAT_OFF = "Pinned,report,launch,Today,question";
	const FLAT_ON = "Pinned,report,launch,Today,Work";
	const SPLIT = "Pinned,Work,launch,Home,report";
	const split = (tagsEnabled) =>
		act(async () => {
			store.setState({
				chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, tagsEnabled },
			});
		});
	await split(false);
	assert.equal(order(), FLAT_OFF, "unsplit: As today is flat");
	await pick("By tag");
	same();
	assert.equal(order(), SPLIT, "unsplit: By tag still splits");
	await pick("One list");
	assert.equal(order(), FLAT_OFF);
	await pick("As today");
	await split(true);
	same();
	assert.equal(order(), SPLIT, "split: As today is By tag");
	await pick("By tag");
	assert.equal(order(), SPLIT);
	await pick("One list");
	same();
	assert.equal(order(), FLAT_ON, "split: One list is always flat");
	await pick("As today");
	await split(false);
	same();
	assert.equal(
		order(),
		FLAT_OFF,
		"turning the split off flattens As today in place",
	);
});

test("the appearance rows stack the control under the label at 480px or narrower, in the row's own container", async (t) => {
	reset();
	const { container } = await mount(t, settings(true));
	const rows = [...container.querySelectorAll("[data-search-row]")];
	assert.ok(rows.length >= 10, "the sidebar rows are present");
	for (const el of rows) {
		const id = el.getAttribute("data-search-row");
		// The row is the container; the flex line is inside it, so a container query
		// on the line resolves against the row and not the settings page.
		assert.match(el.className, /(^|\s)@container\/choicerow(\s|$)/, id);
		const line = el.firstElementChild;
		assert.match(line.className, /(^|\s)flex(\s|$)/, id);
		assert.match(line.className, /@max-\[480px\]\/choicerow:flex-col/, id);
		// The tablist still sits after the label column, so stacking puts it below.
		assert.ok(
			line.querySelector('[role="tablist"]') !== null &&
				line.children.length === 2 &&
				line.children[1].querySelector('[role="tablist"]') !== null,
			`${id}: the control is the second flex child`,
		);
	}
});

test("the preview has no tab stop, and nothing but the running mark's own spinner moves", async (t) => {
	reset();
	const { container } = await mount(t, settings(true));
	const root = container.querySelector("[data-sidebar-appearance-preview]");
	assert.equal(root.querySelectorAll("button, a, input, [tabindex]").length, 0);
	const moving = [...root.querySelectorAll("[class]")]
		.filter((node) =>
			node
				.getAttribute("class")
				.split(" ")
				.some(
					(name) =>
						name.startsWith("transition") || name.startsWith("animate-"),
				),
		)
		.map((node) => node.getAttribute("class"));
	// Whatever moves is the shared status mark (a running chat's spinner), which
	// moves the same with every setting; no row, box, heading or time does.
	assert.ok(
		moving.every((name) => name.includes("animate-spin")),
		JSON.stringify(moving),
	);
});

test("the preview is drawn like the sidebar: its rows' classes and height pitch, its width and edge", async (t) => {
	reset();
	const { container } = await mount(t, settings(true));
	const root = container.querySelector("[data-sidebar-appearance-preview]");
	const sidebar = root.querySelector("[data-preview-sidebar]");
	const classes = (node) => node.className.split(" ").filter(Boolean);
	// Rows are drawn from the sidebar's own shared styles and density class, so
	// their height is the real row's (32px, 28px compact) in both densities.
	const floors = ["min-h-8", "min-h-7"];
	for (const density of ["comfortable", "compact"]) {
		await press(
			tab(
				container,
				"appearance.sidebar-density",
				density === "compact" ? "Compact" : "Comfortable",
			),
		);
		const extra = lib.sidebarRowDensityClass(density);
		const wanted = extra === "" ? "min-h-8" : extra;
		const rows = [...root.querySelectorAll("[data-preview-row]")];
		assert.equal(rows.length, 4);
		for (const box of rows) {
			const button = box.firstElementChild;
			// The shared styles minus the height floor and the classes `cn` merges.
			for (const [node, style] of [
				[box, lib.SIDEBAR_ROW_BOX_STYLE],
				[button, lib.SIDEBAR_ROW_STYLE],
			])
				for (const name of style.split(" ")) {
					if (floors.includes(name) || name.startsWith("focus-visible:"))
						continue;
					assert.ok(
						classes(node).includes(name),
						`a preview row lost the sidebar's ${name}: ${node.className}`,
					);
				}
			for (const node of [box, button]) {
				assert.ok(
					classes(node).includes(wanted) &&
						floors
							.filter((f) => f !== wanted)
							.every((f) => !classes(node).includes(f)),
					`${density} preview row needs only ${wanted}: ${node.className}`,
				);
			}
		}
	}
	// Row pitch is the row's own height: nothing between rows adds to it.
	assert.ok(
		!classes(sidebar).some(
			(name) => name.startsWith("gap-") || name.startsWith("space-y"),
		),
		`the sample list adds spacing between rows: ${sidebar.className}`,
	);
	// A real sidebar's width, with its own right edge for the time and status.
	assert.ok(
		sidebar.style.width === `${lib.SIDEBAR_DEFAULT_WIDTH}px`,
		`the sample sidebar is ${sidebar.style.width} wide, not the default sidebar width`,
	);
	assert.ok(classes(sidebar).includes("border-e"), "no right edge");
	// The Agent picture size sample's card: surface, border and padding.
	for (const name of [
		"bg-surface",
		"border",
		"border-hairline",
		"rounded-md",
		"p-3",
	])
		assert.ok(classes(root).includes(name), `the card lacks ${name}`);
	assert.ok(
		classes(root).includes("w-fit"),
		"the card stretches under the controls",
	);
});

test("colour, row dots, tag headings and fold update the SAME preview nodes, and defaults draw none of them", async (t) => {
	reset();
	tagsOn();
	const { container } = await mount(t, settings(true));
	await splitSectionsOn();
	const root = container.querySelector("[data-sidebar-appearance-preview]");
	const rowNodes = [...root.querySelectorAll("[data-preview-row]")];
	// Headings are keyed by group, so a REGROUPING replaces them (rows are moved);
	// the four settings under test never regroup, and the nodes are re-read after
	// each Group by change.
	let headNodes = [...root.querySelectorAll("[data-preview-heading]")];
	// Time: Pinned and its two tag sub-headings, Today and its one (the real list
	// draws them inside a time section), This week.
	assert.equal(headNodes.length, 6);
	const same = () => {
		assert.ok(
			container.querySelector("[data-sidebar-appearance-preview]") === root,
			"the preview root was replaced",
		);
		for (const node of rowNodes)
			assert.ok(root.contains(node), "a row node was replaced");
		for (const node of headNodes)
			assert.ok(root.contains(node), "a heading node was replaced");
	};
	const q = (selector) => root.querySelectorAll(selector).length;
	// DEFAULTS: nothing the four settings add is in the card.
	assert.equal(q("[data-sidebar-tag-dot]"), 0);
	assert.equal(q("[data-chat-tag-glyph]"), 0);
	// The real tag heading always draws its chevron and count (`ChatTagHeader`
	// gets `disclosure` unconditionally): the two tag sub-headings do, the two
	// section headings, which Foldable owns, do not.
	assert.equal(q("[data-sidebar-heading-count]"), 3, "tag headings only");
	assert.equal(
		q("[data-preview-heading] svg.rotate-90"),
		3,
		"tag headings only",
	);
	assert.equal(q("[data-preview-heading]"), 6, "three section and three tag");
	assert.equal(root.innerHTML.includes("--lo-tag"), false);

	await press(tab(container, "appearance.sidebar-colour", "On"));
	same();
	assert.ok(
		root.innerHTML.includes("var(--lo-section-ink-time)"),
		"the time heading takes its accent",
	);
	await press(tab(container, "appearance.sidebar-row-dots", "Unread + tag"));
	same();
	assert.equal(q("[data-sidebar-tag-dot]"), 4, "one dot per sample chat");
	assert.ok(
		[...root.querySelectorAll("[data-sidebar-tag-dot]")].every((d) =>
			d.className.split(WHITESPACE).includes("rounded-none"),
		),
		"a tag dot is a sharp square, never the round unread dot",
	);
	assert.ok(
		[...root.querySelectorAll("[data-sidebar-tag-dot]")].every(
			(d) => !ANY_RADIUS.test(d.className),
		),
		"and carries no radius at all: 2px was 32/36 pixels the unread dot",
	);
	// Time mode: Tag headings has the sub-headings to restyle, so Clear shows.
	await press(tab(container, "appearance.sidebar-tag-headings", "Clear"));
	same();
	assert.equal(
		q("[data-chat-tag-glyph]"),
		3,
		"a glyph on each tag sub-heading",
	);
	await press(tab(container, "appearance.sidebar-tag-headings", "Standard"));
	assert.equal(q("[data-chat-tag-glyph]"), 0);
	await press(tab(container, "appearance.sidebar-fold-headings", "On"));
	same();
	assert.equal(
		q("[data-sidebar-heading-count]"),
		6,
		"Foldable adds the section headings' counts to the tag headings'",
	);
	assert.equal(q("[data-preview-heading] svg.rotate-90"), 6, "and a chevron");
	assert.ok(
		[...root.querySelectorAll("[data-preview-heading]")].every((h) =>
			h.querySelector("svg.rotate-90")?.classList.contains("order-first"),
		),
		"the chevron is laid out before the name",
	);
	await press(tab(container, "appearance.sidebar-group-by", "Tag"));
	headNodes = [...root.querySelectorAll("[data-preview-heading]")];
	await press(tab(container, "appearance.sidebar-tag-headings", "Clear"));
	same();
	assert.equal(q("[data-chat-tag-glyph]"), 2, "a glyph on each tag heading");
	assert.equal(
		q("[data-sidebar-tag-dot]"),
		4,
		"the Row dots setting alone decides: colourful tag headings do not hide it",
	);
	assert.equal(q("[data-sidebar-heading-count]"), 2, "Tag mode: count on each");
	assert.equal(q("[data-preview-heading] svg.rotate-90"), 2, "and a chevron");
	assert.ok(
		![...root.querySelectorAll("[data-chat-tag-glyph]")].some((g) =>
			g.getAttribute("class").includes("-me-"),
		),
		"the tag glyph has a real gap to the name",
	);
	assert.equal(q("button, a, input, [tabindex]"), 0, "still nothing to focus");
	// And back to today's.
	await press(tab(container, "appearance.sidebar-colour", "Off"));
	await press(tab(container, "appearance.sidebar-row-dots", "Unread only"));
	await press(tab(container, "appearance.sidebar-tag-headings", "Standard"));
	await press(tab(container, "appearance.sidebar-fold-headings", "Off"));
	await press(tab(container, "appearance.sidebar-group-by", "Time section"));
	headNodes = [...root.querySelectorAll("[data-preview-heading]")];
	same();
	assert.equal(q("[data-sidebar-tag-dot]"), 0);
	assert.equal(q("[data-chat-tag-glyph]"), 0);
	assert.equal(q("[data-sidebar-heading-count]"), 3, "tag headings only");
	assert.equal(
		q("[data-preview-heading] svg.rotate-90"),
		3,
		"tag headings only",
	);
	assert.equal(root.innerHTML.includes("--lo-tag"), false);
});

test("the preview's Time section splits Today by tag only where the real list does: tagsAvailable AND tagsEnabled", async (t) => {
	const drawn = async (tagsAvailable, tagsEnabled) => {
		reset();
		store.setState({
			chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, tagsEnabled },
		});
		const { container } = await mount(t, settings(tagsAvailable));
		const root = container.querySelector("[data-sidebar-appearance-preview]");
		return {
			heads: [...root.querySelectorAll("[data-sidebar-section-heading]")].map(
				(n) => n.textContent.replace(TRAILING_COUNT, ""),
			),
			// Heading and row nodes in drawn order: where each row sits.
			order: [
				...root.querySelectorAll(
					"[data-sidebar-section-heading], [data-preview-row]",
				),
			].map((n) =>
				n.hasAttribute("data-preview-row")
					? n.getAttribute("data-preview-row")
					: n.textContent.replace(TRAILING_COUNT, ""),
			),
			rows: root.querySelectorAll("[data-preview-row]").length,
		};
	};
	// The default view has tags off: the real list draws Pinned and Today's rows flat.
	const off = await drawn(true, false);
	assert.deepEqual(off.heads, ["Pinned", "Today", "This week"]);
	assert.deepEqual(off.order, [
		"Pinned",
		"report",
		"launch",
		"Today",
		"question",
		"This week",
		"budget",
	]);
	// Switch on, with the capability: the tag sub-headings split Pinned (As today)
	// and Today alike.
	const on = await drawn(true, true);
	assert.deepEqual(on.heads, [
		"Pinned",
		"Work",
		"Home",
		"Today",
		"Work",
		"This week",
	]);
	assert.deepEqual(on.order, [
		"Pinned",
		"Work",
		"launch",
		"Home",
		"report",
		"Today",
		"Work",
		"question",
		"This week",
		"budget",
	]);
	// Capability absent (an older backend): a stored tagsEnabled draws nothing.
	const absent = await drawn(false, true);
	assert.deepEqual(absent, off);
	assert.equal(on.rows, 4);
	assert.equal(off.rows, 4);
});

test("the preview's Pinned splits by tag under 'By tag' only where the real list does: the tag capability", async (t) => {
	const drawn = async (tagsAvailable, pinnedChats, tagsEnabled = false) => {
		reset();
		store.setState({
			chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, tagsEnabled },
			sidebarAppearance: { ...lib.DEFAULT_SIDEBAR_APPEARANCE, pinnedChats },
		});
		const { container } = await mount(t, settings(tagsAvailable));
		const root = container.querySelector("[data-sidebar-appearance-preview]");
		return {
			heads: [...root.querySelectorAll("[data-sidebar-section-heading]")].map(
				(n) => n.textContent.replace(TRAILING_COUNT, ""),
			),
			order: [
				...root.querySelectorAll(
					"[data-sidebar-section-heading], [data-preview-row]",
				),
			].map((n) =>
				n.hasAttribute("data-preview-row")
					? n.getAttribute("data-preview-row")
					: n.textContent.replace(TRAILING_COUNT, ""),
			),
		};
	};
	const flat = {
		heads: ["Pinned", "Today", "This week"],
		order: [
			"Pinned",
			"report",
			"launch",
			"Today",
			"question",
			"This week",
			"budget",
		],
	};
	// No tag registry: "By tag" has nothing to split by, so Pinned draws flat as on
	// the real list, whether or not the stored switch asks for tag sub-headings.
	assert.deepEqual(await drawn(false, "tag"), flat);
	assert.deepEqual(await drawn(false, "tag", true), flat);
	// With the capability: "By tag" splits Pinned whatever Split time sections says.
	const unsplit = {
		heads: ["Pinned", "Work", "Home", "Today", "This week"],
		order: [
			"Pinned",
			"Work",
			"launch",
			"Home",
			"report",
			"Today",
			"question",
			"This week",
			"budget",
		],
	};
	assert.deepEqual(await drawn(true, "tag"), unsplit);
	assert.deepEqual(await drawn(true, "tag", true), {
		heads: ["Pinned", "Work", "Home", "Today", "Work", "This week"],
		order: [
			"Pinned",
			"Work",
			"launch",
			"Home",
			"report",
			"Today",
			"Work",
			"question",
			"This week",
			"budget",
		],
	});
	// Regression guard: "One list" draws flat on both sides of the capability.
	assert.deepEqual(await drawn(false, "list"), flat);
	assert.deepEqual(await drawn(true, "list"), flat);
	// Nor does "As today": no setting draws a tag group without the registry.
	assert.deepEqual(await drawn(false, "today", true), flat);
});

test("the preview draws tag dots only with the tag capability, whatever the tag switch says", async (t) => {
	const dots = async (tagsAvailable, rowDots, tagsEnabled) => {
		reset();
		store.setState({
			chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, tagsEnabled },
			sidebarAppearance: { ...lib.DEFAULT_SIDEBAR_APPEARANCE, rowDots },
		});
		const { root } = await mount(t, settings(tagsAvailable));
		const preview = document.querySelector("[data-sidebar-appearance-preview]");
		const count = preview.querySelectorAll("[data-sidebar-tag-dot]").length;
		const rows = preview.querySelectorAll("[data-preview-row]").length;
		await act(async () => root.unmount());
		return { count, rows };
	};
	for (const tagsEnabled of [false, true]) {
		assert.deepEqual(
			await dots(false, "unread-tag", tagsEnabled),
			{ count: 0, rows: 4 },
			`no tag support, tagsEnabled=${tagsEnabled}`,
		);
		// A row's dot is its tag's, not its group's: the split switch does not gate it.
		assert.deepEqual(
			await dots(true, "unread-tag", tagsEnabled),
			{ count: 4, rows: 4 },
			`tag support, tagsEnabled=${tagsEnabled}`,
		);
		assert.deepEqual(await dots(true, "unread", tagsEnabled), {
			count: 0,
			rows: 4,
		});
	}
});

test("Tag mode's preview does not depend on the Time section's tag switch", async (t) => {
	for (const tagsEnabled of [false, true]) {
		reset();
		store.setState({
			chatSidebarView: {
				...lib.DEFAULT_SIDEBAR_VIEW,
				groupBy: "tag",
				tagsEnabled,
			},
		});
		const { container } = await mount(t, settings(true));
		const root = container.querySelector("[data-sidebar-appearance-preview]");
		assert.deepEqual(
			[...root.querySelectorAll("[data-sidebar-section-heading]")].map((n) =>
				n.textContent.replace(TRAILING_COUNT, ""),
			),
			["Work", "Home"],
			`tagsEnabled=${tagsEnabled}`,
		);
	}
});

test("navigation style and badges update the SAME preview nodes: list by default, one row of icons on request, a dot for what needs you under Off", async (t) => {
	reset();
	const { container } = await mount(t, settings(true));
	const root = container.querySelector("[data-sidebar-appearance-preview]");
	const rowNodes = [...root.querySelectorAll("[data-preview-row]")];
	const nav = root.querySelector("[data-preview-navigation]");
	const items = [...root.querySelectorAll("[data-preview-nav-item]")];
	const same = () => {
		assert.ok(
			container.querySelector("[data-sidebar-appearance-preview]") === root,
			"the preview root was replaced",
		);
		assert.ok(
			root.querySelector("[data-preview-navigation]") === nav,
			"the navigation list was replaced",
		);
		for (const node of rowNodes)
			assert.ok(root.contains(node), "a chat row node was replaced");
		for (const node of items)
			assert.ok(root.contains(node), "a destination node was replaced");
	};
	const q = (selector) => root.querySelectorAll(selector).length;
	const labels = () => items.map((item) => item.textContent);

	// DEFAULTS: a list with its labels, and today's numbered pills.
	assert.equal(nav.getAttribute("data-preview-navigation"), "list");
	assert.equal(items.length, 4);
	assert.ok(
		labels().every((text) => text.length > 0),
		"list rows carry text",
	);
	assert.equal(q("[data-attention-badge]"), 3, "three samples carry a count");
	assert.equal(q("[data-attention-dot]"), 0);
	assert.equal(q("[data-preview-nav-item].size-8"), 0);

	await press(tab(container, "appearance.sidebar-nav-style", "Icons"));
	same();
	assert.equal(nav.getAttribute("data-preview-navigation"), "icons");
	assert.ok(nav.className.includes("flex-row"), "one line");
	assert.equal(q("[data-preview-nav-item].size-8"), 4, "icon boxes");
	assert.equal(q("[data-attention-badge]"), 3, "the pills move to the corners");

	await press(tab(container, "appearance.sidebar-badges", "Dot"));
	same();
	assert.equal(q("[data-attention-badge]"), 0);
	assert.equal(q("[data-attention-dot]"), 3, "a dot per count, none for zero");

	await press(tab(container, "appearance.sidebar-badges", "Off"));
	same();
	assert.equal(
		q("[data-attention-dot]"),
		2,
		"Off keeps the two that wait on the reader and hides the one that informs",
	);
	assert.equal(q("[data-attention-badge]"), 0);

	// Back to today's.
	await press(tab(container, "appearance.sidebar-nav-style", "List"));
	await press(tab(container, "appearance.sidebar-badges", "Count"));
	same();
	assert.equal(nav.getAttribute("data-preview-navigation"), "list");
	assert.equal(q("[data-attention-badge]"), 3);
	assert.equal(q("[data-attention-dot]"), 0);
	assert.equal(q("button, a, input, [tabindex]"), 0, "still nothing to focus");
});

test("Agent and team draws only agent headings, pinned first inside a group, whatever Pinned chats or the tag switch say", async (t) => {
	const drawn = async (groupBy, pinnedChats, tagsEnabled) => {
		reset();
		store.setState({
			chatSidebarView: { ...lib.DEFAULT_SIDEBAR_VIEW, groupBy, tagsEnabled },
			sidebarAppearance: { ...lib.DEFAULT_SIDEBAR_APPEARANCE, pinnedChats },
		});
		const { container } = await mount(t, settings(true));
		const root = container.querySelector("[data-sidebar-appearance-preview]");
		return [
			...root.querySelectorAll("[data-preview-heading], [data-preview-row]"),
		].map(
			(node) =>
				node.getAttribute("data-preview-row") ??
				node.textContent.replace(TRAILING_COUNT, ""),
		);
	};
	const agent = [
		"Default agent",
		// Pin order (report, then launch) leads; then the unpinned bound chat.
		"report",
		"launch",
		"budget",
		"Ungrouped",
		"question",
	];
	const flat = ["launch", "report", "question", "budget"];
	const tag = ["Work", "launch", "question", "Home", "report", "budget"];
	for (const pinnedChats of ["today", "list", "tag"]) {
		for (const tagsEnabled of [false, true]) {
			const label = `pinnedChats=${pinnedChats} tagsEnabled=${tagsEnabled}`;
			assert.deepEqual(
				await drawn("agent", pinnedChats, tagsEnabled),
				agent,
				label,
			);
			assert.deepEqual(
				await drawn("flat", pinnedChats, tagsEnabled),
				flat,
				label,
			);
			assert.deepEqual(
				await drawn("tag", pinnedChats, tagsEnabled),
				tag,
				label,
			);
		}
	}
});
