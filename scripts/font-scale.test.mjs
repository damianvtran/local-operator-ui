import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	pretendToBeVisual: true,
	url: "http://localhost/",
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		// Some jsdom accessors cannot be read out of context.
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");

after(() => {
	dom.window.close();
	globalThis.window = undefined;
	globalThis.document = undefined;
	globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const bundle = await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			export { createElement };
			export * from "./src/renderer/src/shared/themes/font-scale";
			export {
				UI_PREFERENCES_VERSION,
				persistedUiPreferences,
				mergePersistedUiPreferences,
			} from "./src/renderer/src/shared/store/ui-preferences-store";
			export {
				adoptPreferencesWrite,
				themeNameFromPreferencesWrite,
			} from "./src/renderer/src/mini-view/mini-state";
			export {
				TERMINAL_FONT_SIZE,
				terminalFontSize,
			} from "./src/renderer/src/shared/themes/terminal-theme";
			export { PELE_FONT_SIZE } from "./src/renderer/src/features/chat/components/pele-theme";
			export {
				THEME_VARIABLE_NAMES,
				readSupplementTheme,
			} from "./src/renderer/src/features/chat/canonical/supplement-model";
			export {
				FontSizeSetting,
				findScrollableAncestor,
			} from "./src/renderer/src/features/settings/components/font-size-setting";
			export {
				rowLabel,
				buildRenderedEntries,
			} from "./src/renderer/src/features/settings/search/settings-search-index";
			export { ThemeOptionTile } from "./src/renderer/src/features/settings/components/theme-selector";
			export { TooltipProvider } from "./src/renderer/src/shared/components/ui/tooltip";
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

const bundlePath = new URL("./_font-scale.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));
const mod = await import(bundlePath.href);

beforeEach(() => {
	document.documentElement.style.removeProperty("--lo-font-scale");
	delete document.documentElement.dataset.fontScale;
});

function setInputValue(input, value) {
	const descriptor = Object.getOwnPropertyDescriptor(
		dom.window.HTMLInputElement.prototype,
		"value",
	);
	descriptor.set.call(input, String(value));
	input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

async function mount(t, element, wrapper) {
	const host = wrapper ?? document.createElement("div");
	if (!host.isConnected) document.body.append(host);
	const root = createRoot(host);
	t.after(async () => {
		await act(async () => {
			root.unmount();
		});
		host.remove();
	});
	await act(async () => {
		root.render(element);
	});
	return host;
}

/* ------------------------------------------------------------------ *
 * 1. sanitizeFontScale & preferences store persistence round-trip
 * ------------------------------------------------------------------ */

test("sanitizeFontScale clamps to [0.85, 1.35], snaps to 0.05, and defaults invalid inputs", () => {
	const {
		DEFAULT_FONT_SCALE,
		MIN_FONT_SCALE,
		MAX_FONT_SCALE,
		FONT_SCALE_STEP,
		sanitizeFontScale,
	} = mod;
	assert.equal(DEFAULT_FONT_SCALE, 1);
	assert.equal(MIN_FONT_SCALE, 0.85);
	assert.equal(MAX_FONT_SCALE, 1.35);
	assert.equal(FONT_SCALE_STEP, 0.05);

	assert.equal(sanitizeFontScale(undefined), 1);
	assert.equal(sanitizeFontScale(null), 1);
	assert.equal(sanitizeFontScale("1.2"), 1);
	assert.equal(sanitizeFontScale(Number.NaN), 1);
	assert.equal(sanitizeFontScale(Number.POSITIVE_INFINITY), 1);
	assert.equal(sanitizeFontScale(Number.NEGATIVE_INFINITY), 1);

	assert.equal(sanitizeFontScale(0.1), 0.85);
	assert.equal(sanitizeFontScale(0.84), 0.85);
	assert.equal(sanitizeFontScale(0.85), 0.85);
	assert.equal(sanitizeFontScale(1), 1);
	assert.equal(sanitizeFontScale(1.024), 1);
	assert.equal(sanitizeFontScale(1.026), 1.05);
	assert.equal(sanitizeFontScale(1.13), 1.15);
	assert.equal(sanitizeFontScale(1.35), 1.35);
	assert.equal(sanitizeFontScale(2.5), 1.35);
});

test("persistedUiPreferences and mergePersistedUiPreferences round-trip fontScale without bumping version", () => {
	const {
		UI_PREFERENCES_VERSION,
		persistedUiPreferences,
		mergePersistedUiPreferences,
	} = mod;
	assert.equal(UI_PREFERENCES_VERSION, 9);

	const fakeCurrent = {
		themeName: "localOperatorDark",
		fontScale: 1,
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
		isRightCanvasOpen: false,
		finderFiles: { view: "list", sort: "name", dir: "asc" },
		rightSlotKey: undefined,
		rightSlotMemory: [],
		rightSlotLegacySeed: null,
		shortcutBindings: {},
		paletteSort: "best",
		contrast: { dark: 0, light: 0 },
		accent: { dark: { kind: "theme" }, light: { kind: "theme" } },
		customAccents: [],
		customAccentNames: {},
		customThemeId: null,
		runPanelReveal: null,
		codeReviewReveal: null,
		consoleOpenIntent: null,
		consoleCommandIntent: null,
		consoleLiveSurface: null,
		consoleUnseen: [],
		askOpenIntent: null,
		isAskDrawerOpen: false,
		askDrawerScope: "fleet",
		askBarModeBySession: {},
		askBarFocusIntent: null,
		rightSlotRoute: { mounted: false, session: false },
	};

	const persisted = persistedUiPreferences({
		...fakeCurrent,
		fontScale: 1.2,
	});
	assert.equal(persisted.fontScale, 1.2);

	const merged = mergePersistedUiPreferences(persisted, fakeCurrent);
	assert.equal(merged.fontScale, 1.2);

	const tampered = mergePersistedUiPreferences(
		{ ...persisted, fontScale: 99 },
		fakeCurrent,
	);
	assert.equal(tampered.fontScale, 1.35);

	const legacyBlob = mergePersistedUiPreferences(
		{ themeName: "obsidian" },
		fakeCurrent,
	);
	assert.equal(legacyBlob.fontScale, 1);
});

/* ------------------------------------------------------------------ *
 * 2. applyFontScaleToDocument & readFontScaleFromDocument
 * ------------------------------------------------------------------ */

test("applyFontScaleToDocument publishes both --lo-font-scale and data-font-scale and reads back cleanly", () => {
	const { applyFontScaleToDocument, readFontScaleFromDocument } = mod;
	const root = document.documentElement;
	assert.equal(readFontScaleFromDocument(root), 1);

	const applied = applyFontScaleToDocument(1.22, root);
	assert.equal(applied, 1.2);
	assert.equal(root.style.getPropertyValue("--lo-font-scale"), "1.2");
	assert.equal(root.dataset.fontScale, "1.2");
	assert.equal(readFontScaleFromDocument(root), 1.2);

	// Empty dataset falls back to the inline CSS custom property.
	delete root.dataset.fontScale;
	assert.equal(readFontScaleFromDocument(root), 1.2);

	// Unset inline property falls back to default 1 (never 0 -> 0.85).
	root.style.removeProperty("--lo-font-scale");
	assert.equal(readFontScaleFromDocument(root), 1);
});

/* ------------------------------------------------------------------ *
 * 3. Mini-view cross-window fontScale sync (read-only adoption)
 * ------------------------------------------------------------------ */

test("mini-view adoptPreferencesWrite syncs fontScale changes without writing back", async () => {
	const { adoptPreferencesWrite } = mod;
	const storeKey = "ui-preferences-storage";
	const calls = [];
	const run = (newValue, currentFontScale = 1, key = storeKey) =>
		adoptPreferencesWrite({
			eventKey: key,
			storeKey,
			newValue,
			currentTheme: "localOperatorDark",
			currentAppearance: JSON.stringify([
				"localOperatorDark",
				0,
				0,
				null,
				null,
				null,
			]),
			currentFontScale,
			rehydrate: () => {
				calls.push("rehydrate");
			},
			publish: () => {
				calls.push("publish");
			},
		});

	// Unchanged theme + unchanged fontScale -> ignored.
	assert.equal(
		run(
			JSON.stringify({
				state: { themeName: "localOperatorDark", fontScale: 1 },
			}),
			1,
		),
		false,
	);
	assert.deepEqual(calls, []);

	// Unchanged theme + changed fontScale -> adopts and publishes.
	assert.equal(
		run(
			JSON.stringify({
				state: { themeName: "localOperatorDark", fontScale: 1.25 },
			}),
			1,
		),
		true,
	);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(calls, ["rehydrate", "publish"]);

	// Foreign storage key -> ignored.
	calls.length = 0;
	assert.equal(
		run(
			JSON.stringify({
				state: { themeName: "localOperatorDark", fontScale: 1.3 },
			}),
			1,
			"unrelated-key",
		),
		false,
	);
	assert.deepEqual(calls, []);
});

/* ------------------------------------------------------------------ *
 * 4. Centralization ratchet across src/renderer/src
 * ------------------------------------------------------------------ */

/**
 * Explicit allowlist of fixed-dimension graphic plates (circular/square avatar
 * initial badges inside fixed boxes, and fixed emoji picker / reaction glyphs)
 * plus the clamped collapsed-strip corner attention badge. No prose or UI text
 * may appear here.
 */
const GRAPHIC_PLATE_ALLOWLIST = new Map([
	[
		"src/renderer/src/features/community/community-join-dialog.tsx",
		[/size-10.*text-\[14px\]/],
	],
	[
		"src/renderer/src/features/community/community-messages.tsx",
		[/size-8.*text-\[12px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/emoji/emoji-autocomplete-popover.tsx",
		[/shrink-0 text-\[18px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/team-bridge-compose-bar.tsx",
		[/text-\[10px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/team-bridge-emoji-picker.tsx",
		[/text-\[22px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/team-bridge-message-list.tsx",
		[/size-9.*text-\[14px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/team-bridge-org-switcher.tsx",
		[/size-7.*text-\[13px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/team-bridge-page.tsx",
		[/text-\[22px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/team-bridge-rail.tsx",
		[/text-\[10px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/team-bridge-reactions.tsx",
		[/text-\[16px\]/],
	],
	[
		"src/renderer/src/features/team-bridge/team-bridge-thread-row.tsx",
		[/text-\[10px\]/],
	],
	[
		"src/renderer/src/shared/components/ui/attention-badge.tsx",
		[/\[font-size:clamp\(0\.625rem,var\(--text-meta-sm\),0\.75rem\)\]/],
	],
]);

function walkRendererFiles(dir, out = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			walkRendererFiles(full, out);
		} else if (
			/\.(tsx?|css)$/.test(entry.name) &&
			!entry.name.endsWith(".stories.tsx") &&
			!entry.name.endsWith(".generated.css") &&
			!entry.name.includes("fixtures")
		) {
			out.push(full);
		}
	}
	return out;
}

test("centralization ratchet: zero uncentralized Tailwind text sizes or literal px/rem overrides in renderer", () => {
	const stockTw = /(?<![\w-])text-(?:xs|sm|base|lg|xl|[2-9]xl)(?![\w-])/;
	const arbPxRem = /(?<![\w-])text-\[[^\]]*(?:px|rem)\]/;
	const arbProp = /\[font-size:[^\]]+\]/;
	const violations = [];

	for (const file of walkRendererFiles("src/renderer/src")) {
		const normalized = file.replace(/\\/g, "/");
		const allowed = GRAPHIC_PLATE_ALLOWLIST.get(normalized) ?? [];
		const lines = readFileSync(file, "utf8").split("\n");
		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i];
			if (/^\s*(\*|\/\/)/.test(line)) continue;
			if (!stockTw.test(line) && !arbPxRem.test(line) && !arbProp.test(line)) {
				continue;
			}
			if (allowed.some((pattern) => pattern.test(line))) continue;
			violations.push(`${normalized}:${i + 1}: ${line.trim()}`);
		}
	}

	assert.deepEqual(
		violations,
		[],
		"all prose and UI text in src/renderer/src must use centralized --text-* tokens",
	);
});

/* ------------------------------------------------------------------ *
 * 5. Transcript windowing, supplements, and xterm terminal scaling
 * ------------------------------------------------------------------ */

test("transcript DOM window, supplement model, and console mirror subscribe to font-scale changes", () => {
	const {
		TERMINAL_FONT_SIZE,
		terminalFontSize,
		applyFontScaleToDocument,
		THEME_VARIABLE_NAMES,
		readSupplementTheme,
	} = mod;

	assert.equal(TERMINAL_FONT_SIZE, 13);
	applyFontScaleToDocument(1, document.documentElement);
	assert.equal(terminalFontSize(document.documentElement), 13);
	applyFontScaleToDocument(1.25, document.documentElement);
	assert.equal(terminalFontSize(document.documentElement), 16);
	applyFontScaleToDocument(1.35, document.documentElement);
	assert.equal(terminalFontSize(document.documentElement), 18);
	applyFontScaleToDocument(0.85, document.documentElement);
	assert.equal(terminalFontSize(document.documentElement), 11);

	assert.ok(THEME_VARIABLE_NAMES.includes("--lo-font-scale"));
	applyFontScaleToDocument(1.15, document.documentElement);
	const supplementTheme = readSupplementTheme(document.documentElement);
	assert.equal(supplementTheme.vars["--lo-font-scale"], "1.15");

	const domWindowSrc = readFileSync(
		"src/renderer/src/features/chat/canonical/use-transcript-dom-window.ts",
		"utf8",
	);
	assert.ok(domWindowSrc.includes('"--lo-font-scale"'));
	assert.ok(domWindowSrc.includes('"data-font-scale"'));

	const supplementSrc = readFileSync(
		"src/renderer/src/features/chat/canonical/supplement-model.ts",
		"utf8",
	);
	assert.ok(supplementSrc.includes('"data-font-scale"'));

	const consoleMirrorSrc = readFileSync(
		"src/renderer/src/features/console/components/console-mirror.tsx",
		"utf8",
	);
	assert.ok(consoleMirrorSrc.includes('"data-font-scale"'));
	assert.ok(consoleMirrorSrc.includes("terminal.options.fontSize"));
	assert.ok(
		consoleMirrorSrc.includes("terminalFontSize(document.documentElement)"),
	);
});

/* ------------------------------------------------------------------ *
 * 6. FontSizeSetting UI behavior, commit lifecycle, focus & scroll anchor
 * ------------------------------------------------------------------ */

test("FontSizeSetting previews live during drag, commits once on pointerup, and wires search attributes", async (t) => {
	const { createElement, FontSizeSetting } = mod;
	const commits = [];
	const host = await mount(
		t,
		createElement(FontSizeSetting, {
			value: 1,
			searchRow: "appearance.font-size",
			onChange: (scale) => commits.push(scale),
		}),
	);

	const row = host.querySelector("[data-search-row='appearance.font-size']");
	const slider = host.querySelector("input[type='range'][data-search-control]");
	const readout = host.querySelector("[data-font-size-readout]");
	assert.ok(row);
	assert.ok(slider);
	assert.equal(slider.min, "85");
	assert.equal(slider.max, "135");
	assert.equal(slider.step, "5");
	assert.equal(slider.value, "100");
	assert.equal(readout.textContent, "100% (default)");
	assert.equal(
		host.querySelector("[data-font-size-reset]"),
		null,
		"Reset stays hidden at 100% default",
	);

	// Begin pointer drag: preview updates live without committing to the store.
	await act(async () => {
		slider.dispatchEvent(
			new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0 }),
		);
	});
	await act(async () => {
		setInputValue(slider, 110);
		setInputValue(slider, 120);
	});
	assert.equal(commits.length, 0, "no persisted commit mid-drag");
	assert.equal(
		document.documentElement.style.getPropertyValue("--lo-font-scale"),
		"1.2",
	);
	assert.equal(readout.textContent, "120%");
	assert.ok(host.querySelector("[data-font-size-reset]"));

	// Release commits once with the final scale.
	await act(async () => {
		window.dispatchEvent(new dom.window.Event("pointerup"));
	});
	assert.deepEqual(commits, [1.2]);
});

test("FontSizeSetting Reset returns focus to the slider before unmounting and commits default scale", async (t) => {
	const { createElement, FontSizeSetting } = mod;
	const commits = [];
	const host = await mount(
		t,
		createElement(FontSizeSetting, {
			value: 1.25,
			searchRow: "appearance.font-size",
			onChange: (scale) => commits.push(scale),
		}),
	);

	const slider = host.querySelector("[data-font-size-slider]");
	const reset = host.querySelector("[data-font-size-reset]");
	assert.ok(reset, "Reset button is visible when scaled away from 100%");

	const focusCalls = [];
	const nativeFocus = slider.focus.bind(slider);
	slider.focus = (options) => {
		focusCalls.push(options);
		return nativeFocus(options);
	};

	await act(async () => {
		reset.focus();
		reset.click();
	});
	assert.deepEqual(commits, [1]);
	assert.equal(
		document.documentElement.style.getPropertyValue("--lo-font-scale"),
		"1",
	);
	assert.equal(
		document.activeElement,
		slider,
		"focus moves to the slider before Reset unmounts",
	);
	assert.deepEqual(
		focusCalls,
		[{ preventScroll: true }],
		"Reset focuses the slider without triggering a scroll jump",
	);
});

test("FontSizeSetting scroll-anchors the nearest scrollable ancestor during live preview", async (t) => {
	const { createElement, FontSizeSetting } = mod;
	const scroller = document.createElement("div");
	scroller.style.overflowY = "auto";
	Object.defineProperty(scroller, "scrollHeight", {
		value: 1200,
		configurable: true,
	});
	Object.defineProperty(scroller, "clientHeight", {
		value: 400,
		configurable: true,
	});
	scroller.scrollTop = 200;
	document.body.append(scroller);

	const inner = document.createElement("div");
	scroller.append(inner);
	t.after(() => scroller.remove());

	let currentTop = 300;
	const host = await mount(
		t,
		createElement(FontSizeSetting, {
			value: 1,
			onChange: () => {},
			onPreview: (scale) => {
				// Simulate reflow shifting content above the slider downward by 24px.
				currentTop = scale > 1 ? 324 : 300;
			},
		}),
		inner,
	);

	const slider = host.querySelector("[data-font-size-slider]");
	slider.getBoundingClientRect = () => ({
		top: currentTop,
		left: 0,
		right: 200,
		bottom: currentTop + 24,
		width: 200,
		height: 24,
		x: 0,
		y: currentTop,
		toJSON: () => {},
	});

	await act(async () => {
		setInputValue(slider, 115);
	});
	assert.equal(
		scroller.scrollTop,
		224,
		"scrollTop compensates for the exact +24px layout shift so the thumb stays pinned",
	);
});

test("FontSizeSetting scroll-anchors across the non-overflowing to overflowing transition", async (t) => {
	const { createElement, FontSizeSetting, findScrollableAncestor } = mod;
	const scroller = document.createElement("div");
	scroller.style.overflowY = "auto";
	let currentScrollHeight = 400;
	Object.defineProperty(scroller, "scrollHeight", {
		get: () => currentScrollHeight,
		configurable: true,
	});
	Object.defineProperty(scroller, "clientHeight", {
		value: 400,
		configurable: true,
	});
	scroller.scrollTop = 0;
	document.body.append(scroller);

	const inner = document.createElement("div");
	scroller.append(inner);
	t.after(() => scroller.remove());

	let currentTop = 300;
	const host = await mount(
		t,
		createElement(FontSizeSetting, {
			value: 0.85,
			onChange: () => {},
			onPreview: (scale) => {
				if (scale >= 1.15) {
					currentScrollHeight = 520;
					currentTop = 324;
				} else {
					currentScrollHeight = 400;
					currentTop = 308;
				}
			},
		}),
		inner,
	);

	const slider = host.querySelector("[data-font-size-slider]");
	assert.equal(
		findScrollableAncestor(slider),
		scroller,
		"overflow-y:auto ancestor is located even before it overflows",
	);
	slider.getBoundingClientRect = () => ({
		top: currentTop,
		left: 0,
		right: 200,
		bottom: currentTop + 24,
		width: 200,
		height: 24,
		x: 0,
		y: currentTop,
		toJSON: () => {},
	});

	// Still non-overflowing after preview -> scrollTop stays untouched.
	await act(async () => {
		setInputValue(slider, 100);
	});
	assert.equal(scroller.scrollTop, 0);

	// Crossing into overflow adjusts scrollTop by the exact shift.
	currentTop = 300;
	await act(async () => {
		setInputValue(slider, 120);
	});
	assert.equal(scroller.scrollTop, 24);
});

test("Settings search resolves FontSizeSetting row label cleanly at default and non-default scales", async (t) => {
	const { createElement, FontSizeSetting, rowLabel, buildRenderedEntries } =
		mod;
	for (const value of [1, 1.25]) {
		const section = document.createElement("section");
		section.setAttribute("data-search-section", "appearance");
		document.body.append(section);
		t.after(() => section.remove());

		await mount(
			t,
			createElement(FontSizeSetting, {
				value,
				searchRow: "appearance.font-size",
				onChange: () => {},
			}),
			section,
		);

		const row = section.querySelector(
			"[data-search-row='appearance.font-size']",
		);
		assert.ok(row);
		assert.equal(
			rowLabel(row),
			"Font size",
			`rowLabel must exclude readout/reset text at scale ${value}`,
		);
		const entries = buildRenderedEntries(section);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].id, "page:appearance.font-size");
		assert.equal(entries[0].label, "Font size");
	}
});

test("FontSizeSetting reverts uncommitted document preview on unmount and commits on window blur", async () => {
	const { createElement, FontSizeSetting, applyFontScaleToDocument } = mod;

	// 1. Unmount mid-pointer-drag reverts documentElement to committed scale.
	applyFontScaleToDocument(1.05, document.documentElement);
	const dragCommits = [];
	const dragHost = document.createElement("div");
	document.body.append(dragHost);
	const dragRoot = createRoot(dragHost);
	await act(async () => {
		dragRoot.render(
			createElement(FontSizeSetting, {
				value: 1.05,
				onChange: (scale) => dragCommits.push(scale),
			}),
		);
	});
	const dragSlider = dragHost.querySelector("[data-font-size-slider]");
	await act(async () => {
		dragSlider.dispatchEvent(
			new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0 }),
		);
	});
	await act(async () => {
		setInputValue(dragSlider, 130);
	});
	assert.equal(
		document.documentElement.style.getPropertyValue("--lo-font-scale"),
		"1.3",
	);
	assert.equal(document.documentElement.dataset.fontScale, "1.3");
	assert.deepEqual(dragCommits, []);
	await act(async () => {
		dragRoot.unmount();
	});
	dragHost.remove();
	assert.equal(
		document.documentElement.style.getPropertyValue("--lo-font-scale"),
		"1.05",
		"unmounting mid-drag restores committed --lo-font-scale",
	);
	assert.equal(
		document.documentElement.dataset.fontScale,
		"1.05",
		"unmounting mid-drag restores committed data-font-scale",
	);
	assert.deepEqual(dragCommits, []);

	// 2. Unmount mid-keyboard-preview reverts documentElement to committed scale.
	applyFontScaleToDocument(1.1, document.documentElement);
	const keyCommits = [];
	const keyHost = document.createElement("div");
	document.body.append(keyHost);
	const keyRoot = createRoot(keyHost);
	await act(async () => {
		keyRoot.render(
			createElement(FontSizeSetting, {
				value: 1.1,
				onChange: (scale) => keyCommits.push(scale),
			}),
		);
	});
	const keySlider = keyHost.querySelector("[data-font-size-slider]");
	await act(async () => {
		keySlider.dispatchEvent(
			new dom.window.KeyboardEvent("keydown", {
				key: "ArrowRight",
				bubbles: true,
			}),
		);
	});
	await act(async () => {
		setInputValue(keySlider, 120);
	});
	assert.equal(document.documentElement.dataset.fontScale, "1.2");
	assert.deepEqual(keyCommits, []);
	await act(async () => {
		keyRoot.unmount();
	});
	keyHost.remove();
	assert.equal(
		document.documentElement.style.getPropertyValue("--lo-font-scale"),
		"1.1",
	);
	assert.equal(document.documentElement.dataset.fontScale, "1.1");
	assert.deepEqual(keyCommits, []);

	// 3. Losing window focus mid-pointer-drag commits cleanly and clears drag state.
	applyFontScaleToDocument(1, document.documentElement);
	const blurCommits = [];
	const blurHost = document.createElement("div");
	document.body.append(blurHost);
	const blurRoot = createRoot(blurHost);
	try {
		await act(async () => {
			blurRoot.render(
				createElement(FontSizeSetting, {
					value: 1,
					onChange: (scale) => blurCommits.push(scale),
				}),
			);
		});
		const blurSlider = blurHost.querySelector("[data-font-size-slider]");
		await act(async () => {
			blurSlider.dispatchEvent(
				new dom.window.MouseEvent("pointerdown", { bubbles: true, button: 0 }),
			);
		});
		await act(async () => {
			setInputValue(blurSlider, 125);
		});
		assert.deepEqual(blurCommits, []);
		await act(async () => {
			window.dispatchEvent(new dom.window.Event("blur"));
		});
		assert.deepEqual(
			blurCommits,
			[1.25],
			"window blur finishes pointer drag and commits once",
		);
		// Listeners are detached, so a stale pointerup does not double-commit.
		await act(async () => {
			window.dispatchEvent(new dom.window.Event("pointerup"));
		});
		assert.deepEqual(blurCommits, [1.25]);
		// Drag flag was cleared, so a subsequent direct AT/programmatic change commits immediately.
		await act(async () => {
			setInputValue(blurSlider, 130);
		});
		assert.deepEqual(blurCommits, [1.25, 1.3]);
	} finally {
		await act(async () => {
			blurRoot.unmount();
		});
		blurHost.remove();
	}
});

test("D6: ThemeOptionTile constrains button and label row to its grid track for truncation at 135% scale", async (t) => {
	const { createElement, ThemeOptionTile, TooltipProvider } = mod;
	const host = await mount(
		t,
		createElement(
			TooltipProvider,
			null,
			createElement(ThemeOptionTile, {
				id: "localOperatorLight",
				name: "Local Operator Light",
				description: "Crisp light appearance.",
				isSelected: false,
				isTabStop: true,
				onSelect: () => {},
				onFocusTile: () => {},
			}),
		),
	);

	const button = host.querySelector("[data-theme-tile='localOperatorLight']");
	assert.ok(button, "ThemeOptionTile button renders");
	assert.equal(
		button.classList.contains("w-full"),
		true,
		"tile button fills its grid cell rather than sizing to max-content",
	);
	assert.equal(
		button.classList.contains("min-w-0"),
		true,
		"tile button allows shrinking inside its grid track",
	);

	const nameText = [...button.querySelectorAll("span")].find(
		(span) =>
			span.textContent === "Local Operator Light" && span.children.length === 0,
	);
	assert.ok(nameText, "tile name span renders");
	assert.equal(nameText.classList.contains("truncate"), true);
	assert.equal(nameText.classList.contains("min-w-0"), true);

	const nameRow = nameText.parentElement;
	assert.ok(nameRow, "tile name row wraps icon and label");
	assert.equal(nameRow.classList.contains("flex"), true);
	assert.equal(
		nameRow.classList.contains("min-w-0"),
		true,
		"name row carries min-w-0 so its truncated child cannot overflow the tile",
	);
});

/* ------------------------------------------------------------------ *
 * 7. Calibrated default 100% typography ramp & surface alignment
 * ------------------------------------------------------------------ */

const RE_BODY_RULE_15 =
	/body\s*\{[^}]*font-size:\s*var\(--text-body\);[^}]*line-height:\s*1\.5;/;
const RE_ACTIVITY_INK_ROOT =
	/--lo-activity-ink:\s*light-dark\(\s*color-mix\(in oklab,\s*var\(--lo-ink-dim\) 95%,\s*var\(--lo-canvas\)\),\s*color-mix\(in oklab,\s*var\(--lo-ink-dim\) 85%,\s*var\(--lo-canvas\)\)\s*\);/;
const RE_ACTIVITY_INK_GLASS =
	/html\[data-glass~="canvas"\]\s*\{\s*--lo-activity-ink:\s*var\(--lo-ink-dim\);\s*\}/;
const RE_ASSISTANT_PROSE_TRANSITION_RULE =
	/\[data-lo-assistant-prose\]\s+\.lo-markdown,\s*\[data-lo-assistant-prose\]\s+\.lo-markdown\s+:is\([\s\S]*?blockquote,\s*del,[\s\S]*?a\.lo-session-pill[\s\S]*?\)\s*\{\s*transition:\s*color var\(--duration-slow\) var\(--ease-out-quart\);\s*\}/;
const RE_MUTED_COMMENTARY_COLOR_RULE =
	/\[data-lo-muted-commentary\]:not\(\[data-lo-refused\]\)\s+\.lo-markdown,\s*\[data-lo-muted-commentary\]:not\(\[data-lo-refused\]\)\s+\.lo-markdown\s+:is\([\s\S]*?blockquote,\s*del,[\s\S]*?a\.lo-session-pill[\s\S]*?\)\s*\{\s*color:\s*var\(--lo-ink-dim\);\s*\}/;
const RE_MUTED_COMMENTARY_PILL_HOVER_RULE =
	/\[data-lo-muted-commentary\]:not\(\[data-lo-refused\]\)\s+\.lo-markdown\s+:is\(a\.lo-code-request-pill,\s*a\.lo-session-pill\):hover\s*\{\s*color:\s*var\(--lo-ink\);\s*\}/;
const RE_ASSISTANT_PROSE_REDUCED_MOTION_RULE =
	/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\[data-lo-assistant-prose\]\s+\.lo-markdown,\s*\[data-lo-assistant-prose\]\s+\.lo-markdown\s+:is\([\s\S]*?blockquote,\s*del,[\s\S]*?a\.lo-session-pill[\s\S]*?\)\s*\{\s*transition:\s*none;\s*\}\s*\}/;
const RE_TB_BODY_LINE_HEIGHT =
	/\.lo-markdown\.team-bridge-message-body\s*\{\s*--md-line-height:\s*1\.6;\s*\}/;
const RE_TB_BODY_PARA_MARGIN =
	/\.lo-markdown\.team-bridge-message-body :is\(p, ul, ol\)\s*\{\s*margin:\s*0\.5rem 0;\s*\}/;
const RE_DESTINATION_ROW_BODY_SM =
	/const DESTINATION_ROW =\s*"[^"]*\btext-body-sm\b[^"]*";/;
const RE_STANDALONE_ROW_BODY_SM =
	/const STANDALONE_ROW = cn\(\s*"[^"]*\btext-body-sm\b[^"]*",/;
const RE_TB_SENDER_BUTTON_BODY =
	/data-sender=\{known === null \? "unknown" : "known"\}\s*className="[^"]*\bfont-semibold\b[^"]*\btext-body-sm\b[^"]*"/;
const RE_TB_SENDER_SPAN_BODY =
	/data-sender=\{known === null \? "unknown" : "known"\}\s*className=\{cn\(\s*"truncate text-body-sm",/;
const RE_MD_FONT_SIZE_14 =
	/\.lo-markdown\s*\{[^}]*font-size:\s*var\(--md-font-size,\s*var\(--text-body-sm\)\);/;
const RE_MD_LINE_HEIGHT_16 =
	/\.lo-markdown\s*\{[^}]*line-height:\s*var\(--md-line-height,\s*1\.6\);/;
const RE_MD_CODE_MONO_SM =
	/\.lo-markdown code\s*\{[^}]*font-size:\s*var\(--text-mono-sm\);/;
const RE_MD_PRE_MONO_SM =
	/\.lo-markdown pre\s*\{[^}]*font-size:\s*var\(--text-mono-sm\);/;
const RE_MD_H4_H6_BODY_SM =
	/\.lo-markdown h4,\s*\.lo-markdown h5,\s*\.lo-markdown h6\s*\{\s*font-size:\s*var\(--text-body-sm\);\s*line-height:\s*var\(--text-body-sm--line-height\);/;
const RE_MD_ROW_GRID_16 =
	/\.lo-markdown--row-grid p\s*\{\s*margin:\s*calc\(1em \* var\(--md-line-height,\s*1\.6\)\) 0;\s*\}/;
const RE_MD_HEADING_COLLAPSE_GUARD =
	/\.lo-markdown\s+:is\(h1, h2, h3, h4, h5, h6\)\s+\+ :is\(p, ul, ol, pre, blockquote, \.lo-md-table-scroll, \.katex-display\)\s*\{\s*margin-top:\s*0;\s*\}/;
const RE_ROW_BODY_STYLE_16 =
	/const ROW_BODY_STYLE: MarkdownStyleProps = \{\s*fontSize: "var\(--text-body-sm\)",\s*lineHeight: 1\.6,\s*\};/;
const RE_ROW_BODY_STYLE_SMALL_16 =
	/const ROW_BODY_STYLE_SMALL: MarkdownStyleProps = \{\s*fontSize: "var\(--text-body-sm\)",\s*lineHeight: 1\.6,\s*\};/;
const RE_MESSAGE_PAPER_LINE_HEIGHT_16 =
	/fontSize: "var\(--text-body-sm\)",\s*lineHeight: 1\.6,/;
const RE_TB_PANE_HEADING =
	/<h2 className="(?:text-heading font-semibold|font-semibold text-heading) text-ink">/;
const RE_UNDEFINED_TEXT_LABEL = /(?<![\w-])text-label(?![\w-])/;
const RE_MESH_PAIRING_TITLE =
	/className="[^"]*\btext-title\b[^"]*"\s*data-testid="mesh-pairing-local-code"/;
const RE_MERMAID_BASE_FONT_15 = /const MERMAID_BASE_FONT_SIZE = 15;/;
const RE_MERMAID_INT_ROUND = /Math\.round\(MERMAID_BASE_FONT_SIZE \* scale\)/;
const RE_PELE_INT_ROUND =
	/fontSize: Math\.round\(PELE_FONT_SIZE \* fontScale\),/;
const RE_HELD_SENDER_BODY =
	/<span\s+className="[^"]*\bfont-semibold\b[^"]*\btext-body-sm\b[^"]*"\s+dir="auto"\s*>\s*\{name\}/;
const RE_MUI_SUBTITLE1_15 =
	/subtitle1:\s*\{\s*fontSize: "var\(--text-body\)",\s*lineHeight: 1\.5,/;
const RE_MUI_SUBTITLE2_142 =
	/subtitle2:\s*\{\s*fontSize: "var\(--text-body-sm\)",\s*lineHeight: 1\.42,/;
const RE_MUI_BODY1_15 =
	/body1:\s*\{\s*fontSize: "var\(--text-body\)",\s*lineHeight: 1\.5\s*\},/;
const RE_MUI_BODY2_142 =
	/body2:\s*\{\s*fontSize: "var\(--text-body-sm\)",\s*lineHeight: 1\.42\s*\},/;
const RE_MUI_CAPTION_138 =
	/caption:\s*\{\s*fontSize: "var\(--text-meta\)",\s*lineHeight: 1\.38\s*\},/;
const RE_MUI_OVERLINE_138 =
	/overline:\s*\{\s*fontSize: "var\(--text-meta\)",\s*lineHeight: 1\.38,/;
const RE_MUI_BUTTON_142 =
	/button:\s*\{\s*fontSize: "var\(--text-body-sm\)",\s*lineHeight: 1\.42,/;
const RE_SCHEDULED_MARKDOWN_CLASS =
	/<TeamBridgeMarkdown className="team-bridge-message-body text-body-sm">/;
const RE_TB_EDITOR_TEXTAREA =
	/className="min-h-16 resize-none text-body-sm leading-\[1\.6\]"/;
const RE_TB_EDITOR_CONFLICT =
	/<blockquote className="m-0 whitespace-pre-wrap break-words text-body-sm leading-\[1\.6\] text-ink-muted">/;
const RE_COMPOSER_TEXT_BOX_16 =
	/"w-full whitespace-pre-wrap break-words text-body-sm leading-\[1\.6\]"/;
const RE_ASK_ANSWER_FIELD_16 =
	/"field-sizing-content max-h-40 min-h-14 rounded-md px-2 py-1\.5 text-body-sm leading-\[1\.6\]"/;
const RE_TB_COMPOSER_16 =
	/className="relative block min-h-9 w-full resize-none bg-transparent px-3 pt-2\.5 pb-1\.5 text-body-sm leading-\[1\.6\] text-ink outline-none placeholder:text-ink-dim disabled:cursor-not-allowed disabled:text-ink-dim"/;
const RE_TB_THREAD_COMPOSER_16 =
	/className="relative block max-h-40 min-h-10 w-full resize-none bg-transparent px-3\.5 pt-3 pb-1 text-body-sm leading-\[1\.6\] text-ink outline-none placeholder:text-ink-dim"/;
const RE_TB_WITHHELD_16 =
	/<p className="text-body-sm leading-\[1\.6\] text-ink-dim italic">/;
const RE_TB_SCHEDULED_EDIT_16 =
	/className=\{`\$\{FIELD\} leading-\[1\.6\] \$\{unavailable \? "resize-none" : ""\}`\}/;
const RE_CARD_CLOSE_FLOOR =
	/\.card-close\s*\{[^}]*font-size:\s*max\(10px,\s*calc\(12px \* var\(--lo-font-scale, 1\)\)\);/;
const RE_CARD_REVIEW_FLOOR =
	/\.card-review\s*\{[^}]*font-size:\s*max\(10px,\s*calc\(12px \* var\(--lo-font-scale, 1\)\)\);/;
const RE_CARD_ERROR_FLOOR =
	/\.card-error\s*\{[^}]*font-size:\s*max\(10px,\s*calc\(12px \* var\(--lo-font-scale, 1\)\)\);/;
const RE_ADDRESS_OVERLAY_13 = /calc\(13px \* var\(--lo-font-scale, 1\)\)/;
const RE_ADDRESS_OVERLAY_14 = /calc\(14px \* var\(--lo-font-scale, 1\)\)/;

test("calibrated 100% integer @theme typography ramp, sidebar alignment, TeamBridge hierarchy, 1.5 UI / 1.6 reading leading, and subtlety tokens", () => {
	const indexCss = readFileSync("src/renderer/src/styles/index.css", "utf8");
	const expectedThemeTokens = [
		"--text-display: calc(1.75rem * var(--lo-font-scale, 1));",
		"--text-display--line-height: 1.2;",
		"--text-title: calc(1.25rem * var(--lo-font-scale, 1));",
		"--text-title--line-height: 1.3;",
		"--text-heading: calc(1rem * var(--lo-font-scale, 1));",
		"--text-heading--line-height: 1.35;",
		"--text-body: calc(0.9375rem * var(--lo-font-scale, 1));",
		"--text-body--line-height: 1.5;",
		"--text-body-sm: calc(0.875rem * var(--lo-font-scale, 1));",
		"--text-body-sm--line-height: 1.42;",
		"--text-meta: calc(0.8125rem * var(--lo-font-scale, 1));",
		"--text-meta--line-height: 1.38;",
		"--text-meta-sm: calc(0.6875rem * var(--lo-font-scale, 1));",
		"--text-meta-sm--line-height: 1.35;",
		"--text-mono: calc(0.875rem * var(--lo-font-scale, 1));",
		"--text-mono--line-height: 1.5;",
		"--text-mono-sm: calc(0.8125rem * var(--lo-font-scale, 1));",
		"--text-mono-sm--line-height: 1.4;",
	];
	for (const token of expectedThemeTokens) {
		assert.ok(
			indexCss.includes(token),
			`index.css @theme must declare calibrated token: ${token}`,
		);
	}
	assert.match(indexCss, RE_BODY_RULE_15);
	assert.match(indexCss, RE_ACTIVITY_INK_ROOT);
	assert.match(indexCss, RE_ACTIVITY_INK_GLASS);
	assert.match(indexCss, RE_ASSISTANT_PROSE_TRANSITION_RULE);
	assert.match(indexCss, RE_MUTED_COMMENTARY_COLOR_RULE);
	assert.match(indexCss, RE_MUTED_COMMENTARY_PILL_HOVER_RULE);
	assert.match(indexCss, RE_ASSISTANT_PROSE_REDUCED_MOTION_RULE);
	assert.match(indexCss, RE_TB_BODY_LINE_HEIGHT);
	assert.match(indexCss, RE_TB_BODY_PARA_MARGIN);

	const sidebarNav = readFileSync(
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
		"utf8",
	);
	assert.match(sidebarNav, RE_DESTINATION_ROW_BODY_SM);
	assert.match(sidebarNav, RE_STANDALONE_ROW_BODY_SM);

	const tbMessageList = readFileSync(
		"src/renderer/src/features/team-bridge/team-bridge-message-list.tsx",
		"utf8",
	);
	assert.match(tbMessageList, RE_TB_SENDER_BUTTON_BODY);
	assert.match(tbMessageList, RE_TB_SENDER_SPAN_BODY);

	const markdownCss = readFileSync(
		"src/renderer/src/features/chat/components/markdown.css",
		"utf8",
	);
	assert.match(markdownCss, RE_MD_FONT_SIZE_14);
	assert.match(markdownCss, RE_MD_LINE_HEIGHT_16);
	assert.match(markdownCss, RE_MD_CODE_MONO_SM);
	assert.match(markdownCss, RE_MD_PRE_MONO_SM);
	assert.match(markdownCss, RE_MD_H4_H6_BODY_SM);
	assert.match(markdownCss, RE_MD_ROW_GRID_16);
	assert.match(markdownCss, RE_MD_HEADING_COLLAPSE_GUARD);
	assert.equal(
		markdownCss.split("var(--md-ink").length - 1,
		1,
		"markdown.css must retain single var(--md-ink) global color hook",
	);

	const transcript = readFileSync(
		"src/renderer/src/features/chat/canonical/canonical-transcript.tsx",
		"utf8",
	);
	assert.match(transcript, RE_ROW_BODY_STYLE_16);
	assert.match(transcript, RE_ROW_BODY_STYLE_SMALL_16);

	const messagePaper = readFileSync(
		"src/renderer/src/features/chat/components/message-item/message-paper.tsx",
		"utf8",
	);
	assert.match(messagePaper, RE_MESSAGE_PAPER_LINE_HEIGHT_16);

	for (const tbPane of [
		"src/renderer/src/features/team-bridge/team-bridge-page.tsx",
		"src/renderer/src/features/team-bridge/team-bridge-archive.tsx",
		"src/renderer/src/features/team-bridge/team-bridge-approvals.tsx",
		"src/renderer/src/features/team-bridge/team-bridge-invitations.tsx",
		"src/renderer/src/features/team-bridge/team-bridge-scheduled.tsx",
	]) {
		assert.match(
			readFileSync(tbPane, "utf8"),
			RE_TB_PANE_HEADING,
			`${tbPane} quick-view header must unify at text-heading font-semibold`,
		);
	}

	for (const file of [
		"src/renderer/src/features/chat/components/chat-header.tsx",
		"src/renderer/src/features/chat/components/overview/overview-card.tsx",
	]) {
		assert.doesNotMatch(
			readFileSync(file, "utf8"),
			RE_UNDEFINED_TEXT_LABEL,
			`${file} must not reference undefined text-label utility`,
		);
	}

	const meshPairing = readFileSync(
		"src/renderer/src/features/mesh/mesh-pairing-card.tsx",
		"utf8",
	);
	assert.match(meshPairing, RE_MESH_PAIRING_TITLE);

	// Wave 1 remediation pins: diagram bases, HeldRow sender hierarchy, MUI leading,
	// scheduled message rhythm, and approvals-overlay 10px floor at 85% zoom.
	assert.equal(mod.PELE_FONT_SIZE, 15);
	const mermaidDiagramSrc = readFileSync(
		"src/renderer/src/features/chat/components/mermaid-diagram.tsx",
		"utf8",
	);
	assert.match(mermaidDiagramSrc, RE_MERMAID_BASE_FONT_15);
	assert.match(mermaidDiagramSrc, RE_MERMAID_INT_ROUND);
	assert.match(
		readFileSync(
			"src/renderer/src/features/chat/components/pele-diagram.tsx",
			"utf8",
		),
		RE_PELE_INT_ROUND,
	);
	assert.match(
		readFileSync(
			"src/renderer/src/features/team-bridge/team-bridge-held-messages.tsx",
			"utf8",
		),
		RE_HELD_SENDER_BODY,
	);
	const baseTheme = readFileSync(
		"src/renderer/src/shared/themes/base-theme.ts",
		"utf8",
	);
	assert.match(baseTheme, RE_MUI_SUBTITLE1_15);
	assert.match(baseTheme, RE_MUI_SUBTITLE2_142);
	assert.match(baseTheme, RE_MUI_BODY1_15);
	assert.match(baseTheme, RE_MUI_BODY2_142);
	assert.match(baseTheme, RE_MUI_CAPTION_138);
	assert.match(baseTheme, RE_MUI_OVERLINE_138);
	assert.match(baseTheme, RE_MUI_BUTTON_142);
	assert.match(
		readFileSync(
			"src/renderer/src/features/team-bridge/team-bridge-scheduled.tsx",
			"utf8",
		),
		RE_SCHEDULED_MARKDOWN_CLASS,
	);
	const tbEditor = readFileSync(
		"src/renderer/src/features/team-bridge/team-bridge-message-editor.tsx",
		"utf8",
	);
	assert.match(tbEditor, RE_TB_EDITOR_TEXTAREA);
	assert.match(tbEditor, RE_TB_EDITOR_CONFLICT);
	assert.match(
		readFileSync(
			"src/renderer/src/features/chat/components/credential-overlay.tsx",
			"utf8",
		),
		RE_COMPOSER_TEXT_BOX_16,
	);
	assert.match(
		readFileSync(
			"src/renderer/src/features/chat/components/asks/ask-answer-field.tsx",
			"utf8",
		),
		RE_ASK_ANSWER_FIELD_16,
	);
	assert.match(
		readFileSync(
			"src/renderer/src/features/team-bridge/team-bridge-composer.tsx",
			"utf8",
		),
		RE_TB_COMPOSER_16,
	);
	assert.match(
		readFileSync(
			"src/renderer/src/features/team-bridge/team-bridge-thread-pane.tsx",
			"utf8",
		),
		RE_TB_THREAD_COMPOSER_16,
	);
	assert.match(tbMessageList, RE_TB_WITHHELD_16);
	assert.match(
		readFileSync(
			"src/renderer/src/features/team-bridge/team-bridge-scheduled.tsx",
			"utf8",
		),
		RE_TB_SCHEDULED_EDIT_16,
	);
	const cardCss = readFileSync(
		"src/renderer/src/approvals-overlay/card.css",
		"utf8",
	);
	assert.match(cardCss, RE_CARD_CLOSE_FLOOR);
	assert.match(cardCss, RE_CARD_REVIEW_FLOOR);
	assert.match(cardCss, RE_CARD_ERROR_FLOOR);
	const addressListCss = readFileSync(
		"src/renderer/src/address-overlay-list/list.css",
		"utf8",
	);
	assert.match(addressListCss, RE_ADDRESS_OVERLAY_13);
	assert.match(addressListCss, RE_ADDRESS_OVERLAY_14);
});
