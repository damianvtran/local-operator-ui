import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
			export * from "./src/renderer/src/shared/themes/font-family";
			export {
				UI_PREFERENCES_VERSION,
				persistedUiPreferences,
				mergePersistedUiPreferences,
			} from "./src/renderer/src/shared/store/ui-preferences-store";
			export { adoptPreferencesWrite } from "./src/renderer/src/mini-view/mini-state";
			export {
				THEME_VALUE_MAX_CHARS,
				THEME_VARIABLE_NAMES,
				readSupplementTheme,
			} from "./src/renderer/src/features/chat/canonical/supplement-model";
			export { FontFamilySetting } from "./src/renderer/src/features/settings/components/font-family-setting";
			export {
				rowLabel,
				buildRenderedEntries,
			} from "./src/renderer/src/features/settings/search/settings-search-index";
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

const bundlePath = new URL("./_font-family.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));
const mod = await import(bundlePath.href);

beforeEach(() => {
	document.documentElement.style.removeProperty("--font-sans");
	delete document.documentElement.dataset.fontFamily;
});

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
 * 1. Allowlist validation & sanitization
 * ------------------------------------------------------------------ */

test("isFontFamilyId and sanitizeFontFamily enforce the closed allowlist and reject prototype keys or injection", () => {
	const {
		FONT_FAMILY_IDS,
		DEFAULT_FONT_FAMILY,
		isFontFamilyId,
		sanitizeFontFamily,
	} = mod;

	assert.equal(DEFAULT_FONT_FAMILY, "system");
	assert.deepEqual(
		[...FONT_FAMILY_IDS],
		[
			"system",
			"inter",
			"geist",
			"ibm-plex-sans",
			"atkinson-hyperlegible-next",
			"literata",
		],
	);

	for (const id of FONT_FAMILY_IDS) {
		assert.equal(isFontFamilyId(id), true, `accepts ${id}`);
		assert.equal(sanitizeFontFamily(id), id);
	}

	const invalidInputs = [
		undefined,
		null,
		"",
		123,
		true,
		{},
		["inter"],
		"__proto__",
		"constructor",
		"toString",
		"prototype",
		"Inter",
		"comic-sans",
		'inter"; background: url(https://evil.example)',
		"system\n",
	];
	for (const input of invalidInputs) {
		assert.equal(isFontFamilyId(input), false, `rejects ${String(input)}`);
		assert.equal(sanitizeFontFamily(input), "system");
	}
});

/* ------------------------------------------------------------------ *
 * 2. Preferences store persistence round-trip
 * ------------------------------------------------------------------ */

test("persistedUiPreferences and mergePersistedUiPreferences round-trip fontFamily without bumping version", () => {
	const {
		UI_PREFERENCES_VERSION,
		persistedUiPreferences,
		mergePersistedUiPreferences,
	} = mod;

	assert.equal(UI_PREFERENCES_VERSION, 8);

	const fakeCurrent = {
		themeName: "localOperatorDark",
		fontScale: 1,
		fontFamily: "system",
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
		fontFamily: "literata",
	});
	assert.equal(persisted.fontFamily, "literata");

	const merged = mergePersistedUiPreferences(persisted, fakeCurrent);
	assert.equal(merged.fontFamily, "literata");

	const tampered = mergePersistedUiPreferences(
		{ ...persisted, fontFamily: '"; color: red' },
		fakeCurrent,
	);
	assert.equal(tampered.fontFamily, "system");

	const protoTampered = mergePersistedUiPreferences(
		{ ...persisted, fontFamily: "constructor" },
		fakeCurrent,
	);
	assert.equal(protoTampered.fontFamily, "system");

	const legacyBlob = mergePersistedUiPreferences(
		{ themeName: "obsidian" },
		fakeCurrent,
	);
	assert.equal(legacyBlob.fontFamily, "system");
});

/* ------------------------------------------------------------------ *
 * 3. Document binding, stack bounds, and async font loading
 * ------------------------------------------------------------------ */

test("applyFontFamilyToDocument publishes --font-sans and data-font-family within THEME_VALUE_MAX_CHARS", async () => {
	const {
		FONT_FAMILIES,
		THEME_VALUE_MAX_CHARS,
		THEME_VARIABLE_NAMES,
		applyFontFamilyToDocument,
		readFontFamilyFromDocument,
		ensureFontFamilyLoaded,
		fontFamilyStack,
		readSupplementTheme,
	} = mod;

	assert.ok(THEME_VARIABLE_NAMES.includes("--font-sans"));

	for (const option of FONT_FAMILIES) {
		assert.ok(
			option.stack.length <= THEME_VALUE_MAX_CHARS,
			`${option.id} stack (${option.stack.length}) must fit within THEME_VALUE_MAX_CHARS (${THEME_VALUE_MAX_CHARS})`,
		);
		assert.ok(
			option.stack.includes("system-ui"),
			`${option.id} stack must keep trailing OS fallback`,
		);
		const expectedGeneric =
			option.category === "serif" ? "serif" : "sans-serif";
		assert.ok(
			option.stack.endsWith(expectedGeneric),
			`${option.id} stack must terminate in ${expectedGeneric}`,
		);
	}

	const root = document.documentElement;
	assert.equal(readFontFamilyFromDocument(root), "system");

	const applied = applyFontFamilyToDocument("ibm-plex-sans", root);
	assert.equal(applied, "ibm-plex-sans");
	assert.equal(
		root.style.getPropertyValue("--font-sans"),
		fontFamilyStack("ibm-plex-sans"),
	);
	assert.equal(root.dataset.fontFamily, "ibm-plex-sans");
	assert.equal(readFontFamilyFromDocument(root), "ibm-plex-sans");

	const supplementTheme = readSupplementTheme(root);
	assert.equal(
		supplementTheme.vars["--font-sans"],
		fontFamilyStack("ibm-plex-sans"),
	);

	// Invalid input sanitizes back to system.
	assert.equal(applyFontFamilyToDocument("bogus", root), "system");
	assert.equal(root.dataset.fontFamily, "system");

	// ensureFontFamilyLoaded: no-op for system, calls document.fonts.load for bundled faces.
	const loadedQueries = [];
	const originalFonts = document.fonts;
	Object.defineProperty(document, "fonts", {
		configurable: true,
		value: {
			load: async (query) => {
				loadedQueries.push(query);
				return [];
			},
			ready: Promise.resolve(),
		},
	});
	try {
		await ensureFontFamilyLoaded("system");
		assert.deepEqual(loadedQueries, []);
		await ensureFontFamilyLoaded("inter");
		assert.deepEqual(loadedQueries, ['400 1em "Inter Variable"']);
	} finally {
		Object.defineProperty(document, "fonts", {
			configurable: true,
			value: originalFonts,
		});
	}
});

/* ------------------------------------------------------------------ *
 * 4. Mini-view cross-window fontFamily sync (read-only adoption)
 * ------------------------------------------------------------------ */

test("mini-view adoptPreferencesWrite syncs fontFamily changes without writing back", async () => {
	const { adoptPreferencesWrite } = mod;
	const storeKey = "ui-preferences-storage";
	const calls = [];
	const run = (newValue, currentFontFamily = "system", key = storeKey) =>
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
			currentFontScale: 1,
			currentFontFamily,
			rehydrate: () => {
				calls.push("rehydrate");
			},
			publish: () => {
				calls.push("publish");
			},
		});

	// Unchanged theme + scale + fontFamily -> ignored.
	assert.equal(
		run(
			JSON.stringify({
				state: {
					themeName: "localOperatorDark",
					fontScale: 1,
					fontFamily: "system",
				},
			}),
			"system",
		),
		false,
	);
	assert.deepEqual(calls, []);

	// Changed fontFamily -> adopts read-only and republishes.
	assert.equal(
		run(
			JSON.stringify({
				state: {
					themeName: "localOperatorDark",
					fontScale: 1,
					fontFamily: "geist",
				},
			}),
			"system",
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
				state: {
					themeName: "localOperatorDark",
					fontScale: 1,
					fontFamily: "literata",
				},
			}),
			"system",
			"unrelated-key",
		),
		false,
	);
	assert.deepEqual(calls, []);
});

/* ------------------------------------------------------------------ *
 * 5. Asset, CSS, and provenance ratchets
 * ------------------------------------------------------------------ */

test("asset and provenance ratchets: fonts.css, woff2 files, THIRD_PARTY_NOTICES, base-theme, styles/index.css", () => {
	const { FONT_FAMILIES, SYSTEM_FONT_STACK } = mod;
	const fontsDir = "src/renderer/src/assets/fonts";
	const fontsCss = readFileSync(join(fontsDir, "fonts.css"), "utf8");
	const notices = readFileSync("THIRD_PARTY_NOTICES.md", "utf8");
	const pkg = JSON.parse(readFileSync("package.json", "utf8"));

	// Every url("./...") referenced in fonts.css must exist on disk.
	const urls = [...fontsCss.matchAll(/url\("\.\/([^"]+)"\)/g)].map((m) => m[1]);
	assert.ok(urls.length >= 40, `expected >= 40 font urls, got ${urls.length}`);
	for (const rel of urls) {
		assert.equal(
			existsSync(join(fontsDir, rel)),
			true,
			`missing font asset referenced by fonts.css: ${rel}`,
		);
	}

	// Every non-system font has @font-face rules with font-display: swap, normal + italic, and a notice entry.
	const faceBlocks = [...fontsCss.matchAll(/@font-face\s*\{[^}]+\}/g)].map(
		(m) => m[0],
	);
	for (const option of FONT_FAMILIES) {
		if (!option.familyName) continue;
		const matching = faceBlocks.filter((block) =>
			block.includes(`font-family: "${option.familyName}";`),
		);
		assert.ok(
			matching.length >= 4,
			`${option.familyName} must declare normal + italic subset @font-face rules`,
		);
		assert.ok(
			matching.some((b) => b.includes("font-style: normal;")),
			`${option.familyName} must declare normal style`,
		);
		assert.ok(
			matching.some((b) => b.includes("font-style: italic;")),
			`${option.familyName} must declare italic style`,
		);
		for (const block of matching) {
			assert.ok(
				block.includes("font-display: swap;"),
				`${option.familyName} @font-face must declare font-display: swap`,
			);
		}
		assert.ok(
			notices.includes(`"${option.familyName}"`),
			`THIRD_PARTY_NOTICES.md must document "${option.familyName}"`,
		);
	}

	// npm tarball files list must include THIRD_PARTY_NOTICES.md.
	assert.ok(
		pkg.files.includes("THIRD_PARTY_NOTICES.md"),
		'package.json top-level "files" must ship THIRD_PARTY_NOTICES.md',
	);

	// base-theme.ts must route MUI typography through var(--font-sans) with zero hardcoded "Inter".
	const baseThemeSrc = readFileSync(
		"src/renderer/src/shared/themes/base-theme.ts",
		"utf8",
	);
	assert.ok(baseThemeSrc.includes('fontFamily: "var(--font-sans)"'));
	assert.equal(baseThemeSrc.includes('"Inter"'), false);

	// styles/index.css @theme must keep literal --font-sans fallback, optical sizing, and forced-colors border.
	const indexCss = readFileSync("src/renderer/src/styles/index.css", "utf8");
	assert.ok(
		indexCss.includes(`--font-sans: ${SYSTEM_FONT_STACK};`),
		"@theme must keep literal --font-sans fallback",
	);
	assert.ok(indexCss.includes("font-optical-sizing: auto;"));
	assert.ok(indexCss.includes('[data-font-option][aria-checked="true"]'));
});

/* ------------------------------------------------------------------ *
 * 6. Reactive consumer source contracts
 * ------------------------------------------------------------------ */

test("reactive consumers subscribe to font-family changes and async font loads", () => {
	const checks = [
		[
			"src/renderer/src/features/chat/canonical/use-transcript-dom-window.ts",
			['"data-font-family"'],
		],
		[
			"src/renderer/src/features/chat/canonical/supplement-model.ts",
			['"data-font-family"'],
		],
		[
			"src/renderer/src/features/chat/canonical/inline-chart-frame.tsx",
			['"data-font-family"', '"loadingdone"', "fontEpoch"],
		],
		[
			"src/renderer/src/features/chat/canonical/inline-cartesian-chart.tsx",
			["fontEpoch"],
		],
		[
			"src/renderer/src/features/chat/canonical/inline-donut-chart.tsx",
			["fontEpoch"],
		],
		[
			"src/renderer/src/features/chat/canonical/inline-heatmap-chart.tsx",
			["fontEpoch"],
		],
		[
			"src/renderer/src/features/chat/canonical/inline-scatter-chart.tsx",
			["fontEpoch"],
		],
		[
			"src/renderer/src/features/chat/components/mermaid-diagram.tsx",
			["state.fontFamily", "ensureFontFamilyLoaded", "@${fontFamily}"],
		],
		[
			"src/renderer/src/features/chat/components/pele-diagram.tsx",
			["state.fontFamily", "ensureFontFamilyLoaded"],
		],
		[
			"src/renderer/src/features/chat/components/at-mention-overlay.tsx",
			['"data-font-family"', '"loadingdone"'],
		],
		[
			"src/renderer/src/features/chat/components/credential-chip-layer.tsx",
			['"data-font-family"', '"loadingdone"'],
		],
		[
			"src/renderer/src/features/chat/components/quote-chip-layer.tsx",
			['"data-font-family"', '"loadingdone"'],
		],
		[
			"src/renderer/src/shared/components/composer/message-input.tsx",
			["state.fontFamily", "prev.fontFamily === next.fontFamily"],
		],
		[
			"src/renderer/src/features/team-bridge/mentions/mention-highlight-overlay.tsx",
			['"data-font-family"', '"loadingdone"'],
		],
		[
			"src/renderer/src/features/chat/components/measured-suggestion-stack.tsx",
			['"data-font-family"', '"loadingdone"'],
		],
	];

	for (const [file, tokens] of checks) {
		const src = readFileSync(file, "utf8");
		for (const token of tokens) {
			assert.ok(src.includes(token), `${file} must reference ${token}`);
		}
	}
});

/* ------------------------------------------------------------------ *
 * 7. FontFamilySetting DOM behavior, keyboard/RTL, Reset & search
 * ------------------------------------------------------------------ */

test("FontFamilySetting renders 6 specimen cards, handles click selection, announces politely, and scroll-anchors", async (t) => {
	const { createElement, FontFamilySetting, FONT_FAMILIES } = mod;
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
	scroller.scrollTop = 180;
	document.body.append(scroller);
	const inner = document.createElement("div");
	scroller.append(inner);
	t.after(() => scroller.remove());

	let currentTop = 260;
	const commits = [];
	const host = await mount(
		t,
		createElement(FontFamilySetting, {
			value: "system",
			searchRow: "appearance.font-family",
			onChange: (next) => {
				commits.push(next);
				// Simulate metric shift pushing cards down by 16px after font change.
				currentTop = next === "system" ? 260 : 276;
			},
		}),
		inner,
	);

	const radios = Array.from(host.querySelectorAll("button[role='radio']"));
	assert.equal(radios.length, 6);

	for (let i = 0; i < FONT_FAMILIES.length; i += 1) {
		const option = FONT_FAMILIES[i];
		const btn = radios[i];
		assert.equal(btn.getAttribute("data-font-option"), option.id);
		assert.equal(
			btn.getAttribute("aria-checked"),
			option.id === "system" ? "true" : "false",
		);
		assert.equal(btn.tabIndex, option.id === "system" ? 0 : -1);
		const styledNodes = btn.querySelectorAll("[style]");
		assert.equal(
			styledNodes.length,
			2,
			`${option.id} renders Aa specimen and label with explicit fontFamily`,
		);
		for (const node of styledNodes) {
			assert.ok(
				node.style.fontFamily.length > 0,
				`${option.id} specimen node has fontFamily style`,
			);
		}
	}

	assert.equal(
		host.querySelector("[data-font-family-reset]"),
		null,
		"Reset is hidden at default system font",
	);

	const liveRegion = host.querySelector("output[aria-live='polite']");
	assert.ok(liveRegion);
	assert.equal(
		liveRegion.textContent,
		"",
		"live region stays quiet on initial mount",
	);

	const literataBtn = host.querySelector("[data-font-option='literata']");
	literataBtn.getBoundingClientRect = () => ({
		top: currentTop,
		left: 0,
		right: 200,
		bottom: currentTop + 56,
		width: 200,
		height: 56,
		x: 0,
		y: currentTop,
		toJSON: () => {},
	});

	await act(async () => {
		literataBtn.click();
	});
	assert.deepEqual(commits, ["literata"]);
	assert.equal(
		scroller.scrollTop,
		196,
		"scrollTop compensates for the +16px reflow shift on selection",
	);
	assert.equal(liveRegion.textContent, "Literata font selected");
});

test("FontFamilySetting Reset returns focus to System radio with preventScroll and announces", async (t) => {
	const { createElement, FontFamilySetting } = mod;
	const commits = [];
	const host = await mount(
		t,
		createElement(FontFamilySetting, {
			value: "inter",
			searchRow: "appearance.font-family",
			onChange: (next) => commits.push(next),
		}),
	);

	const reset = host.querySelector("[data-font-family-reset]");
	const systemBtn = host.querySelector("[data-font-option='system']");
	const liveRegion = host.querySelector("output[aria-live='polite']");
	assert.ok(reset, "Reset is visible when non-default font is selected");
	assert.ok(systemBtn);

	const focusCalls = [];
	const nativeFocus = systemBtn.focus.bind(systemBtn);
	systemBtn.focus = (options) => {
		focusCalls.push(options);
		return nativeFocus(options);
	};

	await act(async () => {
		reset.focus();
		reset.click();
	});

	assert.deepEqual(commits, ["system"]);
	assert.equal(document.activeElement, systemBtn);
	assert.deepEqual(focusCalls, [{ preventScroll: true }]);
	assert.equal(liveRegion.textContent, "System font selected");
});

test("FontFamilySetting supports WAI-ARIA radiogroup arrow keys (LTR and RTL), Home, and End", async (t) => {
	const { createElement, FontFamilySetting } = mod;

	function Harness({ initial = "system", dir = "ltr", onSelect }) {
		const [value, setValue] = React.useState(initial);
		return createElement(
			"div",
			{ dir },
			createElement(FontFamilySetting, {
				value,
				searchRow: "appearance.font-family",
				onChange: (next) => {
					setValue(next);
					onSelect(next);
				},
			}),
		);
	}

	// LTR navigation + wrap-around + Home/End.
	const ltrSelections = [];
	const ltrHost = await mount(
		t,
		createElement(Harness, {
			initial: "system",
			dir: "ltr",
			onSelect: (next) => ltrSelections.push(next),
		}),
	);
	const ltrGroup = ltrHost.querySelector("[role='radiogroup']");
	const fireKey = async (target, key) => {
		await act(async () => {
			target.dispatchEvent(
				new dom.window.KeyboardEvent("keydown", {
					key,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
	};

	await fireKey(ltrGroup, "ArrowRight");
	assert.equal(ltrSelections.at(-1), "inter");
	assert.equal(
		document.activeElement?.getAttribute("data-font-option"),
		"inter",
	);

	await fireKey(ltrGroup, "ArrowDown");
	assert.equal(ltrSelections.at(-1), "geist");

	await fireKey(ltrGroup, "End");
	assert.equal(ltrSelections.at(-1), "literata");
	assert.equal(
		document.activeElement?.getAttribute("data-font-option"),
		"literata",
	);

	// Wrap forward from last -> first.
	await fireKey(ltrGroup, "ArrowRight");
	assert.equal(ltrSelections.at(-1), "system");

	// Wrap backward from first -> last.
	await fireKey(ltrGroup, "ArrowLeft");
	assert.equal(ltrSelections.at(-1), "literata");

	await fireKey(ltrGroup, "Home");
	assert.equal(ltrSelections.at(-1), "system");

	// RTL navigation mirrors ArrowLeft / ArrowRight.
	const rtlSelections = [];
	const rtlHost = await mount(
		t,
		createElement(Harness, {
			initial: "system",
			dir: "rtl",
			onSelect: (next) => rtlSelections.push(next),
		}),
	);
	const rtlGroup = rtlHost.querySelector("[role='radiogroup']");
	rtlGroup.style.direction = "rtl";

	await fireKey(rtlGroup, "ArrowLeft");
	assert.equal(rtlSelections.at(-1), "inter", "ArrowLeft moves forward in RTL");
	await fireKey(rtlGroup, "ArrowRight");
	assert.equal(
		rtlSelections.at(-1),
		"system",
		"ArrowRight moves backward in RTL",
	);
});

test("Settings search resolves FontFamilySetting row label and active radio control cleanly", async (t) => {
	const { createElement, FontFamilySetting, rowLabel, buildRenderedEntries } =
		mod;
	for (const value of ["system", "literata"]) {
		const section = document.createElement("section");
		section.setAttribute("data-search-section", "appearance");
		document.body.append(section);
		t.after(() => section.remove());

		await mount(
			t,
			createElement(FontFamilySetting, {
				value,
				searchRow: "appearance.font-family",
				onChange: () => {},
			}),
			section,
		);

		const row = section.querySelector(
			"[data-search-row='appearance.font-family']",
		);
		assert.ok(row);
		assert.equal(
			rowLabel(row),
			"Font",
			`rowLabel must resolve "Font" without option/reset copy for ${value}`,
		);
		const controls = row.querySelectorAll("[data-search-control]");
		assert.equal(
			controls.length,
			1,
			"exactly the active radio button carries data-search-control",
		);
		assert.equal(controls[0].getAttribute("data-font-option"), value);
		const entries = buildRenderedEntries(section);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].id, "page:appearance.font-family");
		assert.equal(entries[0].label, "Font");
	}
});
