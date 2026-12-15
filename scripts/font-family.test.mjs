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
				captureScrollAnchor,
				scheduleScrollAnchorRestore,
			} from "./src/renderer/src/features/settings/components/scroll-anchor";
			export {
				attachTextareaFontLoadRefit,
				fitGatedBox,
				gatedPlaceholderFitKey,
				measureTextareaAutosize,
				syncGatedPlaceholderFit,
			} from "./src/renderer/src/shared/components/composer/textarea-autosize";
			export {
				rowLabel,
				buildRenderedEntries,
			} from "./src/renderer/src/features/settings/search/settings-search-index";
			export { searchSettings } from "./src/renderer/src/features/settings/search/settings-search-match";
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

	// ensureFontFamilyLoaded: no-op for system, forwards deduplicated sampleText
	// for non-Latin subsets, and omits empty/whitespace samples so Chromium uses
	// its spec default (" ").
	const loadCalls = [];
	const originalFonts = document.fonts;
	Object.defineProperty(document, "fonts", {
		configurable: true,
		value: {
			load: async (...args) => {
				loadCalls.push(args);
				return [];
			},
			ready: Promise.resolve(),
		},
	});
	try {
		await ensureFontFamilyLoaded("system", "Привет");
		assert.deepEqual(loadCalls, []);
		await ensureFontFamilyLoaded("inter");
		assert.deepEqual(loadCalls, [['400 1em "Inter Variable"']]);
		await ensureFontFamilyLoaded("inter", "   \n\t ");
		assert.deepEqual(loadCalls.at(-1), ['400 1em "Inter Variable"']);
		await ensureFontFamilyLoaded(
			"inter",
			"A[Привет] --> B[Xin chào] A[Привет]",
		);
		const sampleCall = loadCalls.at(-1);
		assert.equal(sampleCall.length, 2);
		assert.equal(sampleCall[0], '400 1em "Inter Variable"');
		assert.ok(sampleCall[1].includes("П"), "preserves Cyrillic code points");
		assert.ok(sampleCall[1].includes("à"), "preserves Vietnamese code points");
		assert.equal(
			sampleCall[1].length,
			new Set(sampleCall[1]).size,
			"deduplicates repeated diagram code points",
		);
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
			[
				"state.fontFamily",
				"ensureFontFamilyLoaded(fontFamily, chart)",
				"@${fontFamily}",
			],
		],
		[
			"src/renderer/src/features/chat/components/pele-diagram.tsx",
			["state.fontFamily", "ensureFontFamilyLoaded(fontFamily, chart)"],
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
			[
				"state.fontFamily",
				"prev.fontFamily === next.fontFamily",
				"attachTextareaFontLoadRefit",
				"syncGatedPlaceholderFit",
			],
		],
		[
			"src/renderer/src/shared/components/composer/textarea-autosize.ts",
			['"loadingdone"'],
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

test("Settings search resolves FontFamilySetting row label, whole-word synonyms, card contrast/grid classes, and active radio control", async (t) => {
	const {
		createElement,
		FontFamilySetting,
		rowLabel,
		buildRenderedEntries,
		searchSettings,
	} = mod;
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

		// D3: radiogroup enforces equal row heights across cards.
		const radioGroup = row.querySelector("[role='radiogroup']");
		assert.ok(
			radioGroup?.className.includes("auto-rows-fr"),
			"radiogroup must apply auto-rows-fr for equal row heights",
		);

		// D1: selected card descriptor steps up to text-ink-muted; unselected keeps text-ink-dim.
		const selectedBtn = row.querySelector(`[data-font-option='${value}']`);
		const otherValue = value === "system" ? "literata" : "system";
		const unselectedBtn = row.querySelector(
			`[data-font-option='${otherValue}']`,
		);
		assert.ok(
			selectedBtn?.querySelector(".text-ink-muted"),
			`selected ${value} card descriptor must use text-ink-muted`,
		);
		assert.equal(
			selectedBtn?.querySelector(".text-ink-dim"),
			null,
			`selected ${value} card must not use text-ink-dim`,
		);
		assert.ok(
			unselectedBtn?.querySelector(".text-ink-dim"),
			`unselected ${otherValue} card descriptor keeps text-ink-dim`,
		);

		const entries = buildRenderedEntries(section);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].id, "page:appearance.font-family");
		assert.equal(entries[0].label, "Font");

		// Bundled font names and serif/sans-serif must match as whole-word `synonym` hits.
		for (const query of [
			"Inter",
			"Geist",
			"IBM Plex Sans",
			"Atkinson",
			"Literata",
			"serif",
			"sans-serif",
		]) {
			const { results } = searchSettings(entries, query);
			assert.equal(results.length, 1, `query "${query}" finds Font row`);
			assert.equal(results[0].entry.id, "page:appearance.font-family");
			assert.equal(
				results[0].reason,
				"synonym",
				`query "${query}" must match via synonym (data-search-terms), not description substring`,
			);
		}
	}
});

/* ------------------------------------------------------------------ *
 * 8. Composer autosize & gated placeholder refit on async font decode
 * ------------------------------------------------------------------ */

test("composer autosize re-measures on document.fonts loadingdone, skips fresh empty idle, and detaches cleanly", () => {
	const { attachTextareaFontLoadRefit, measureTextareaAutosize } = mod;
	const textarea = document.createElement("textarea");
	document.body.append(textarea);
	let simulatedScrollHeight = 28;
	Object.defineProperty(textarea, "scrollHeight", {
		configurable: true,
		get: () => simulatedScrollHeight,
	});

	const listeners = new Map();
	const fakeFonts = {
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type).add(fn);
		},
		removeEventListener(type, fn) {
			listeners.get(type)?.delete(fn);
		},
		dispatch(type) {
			for (const fn of [...(listeners.get(type) ?? [])]) fn();
		},
	};

	const state = { emptyIdle: true, gatedEmpty: false, hasMeasured: false };
	const detach = attachTextareaFontLoadRefit({
		getTextarea: () => textarea,
		shouldMeasure: () =>
			!state.gatedEmpty && (!state.emptyIdle || state.hasMeasured),
		measure: measureTextareaAutosize,
		fonts: fakeFonts,
	});

	try {
		assert.equal(listeners.get("loadingdone")?.size, 1);

		// Fresh empty idle composer: loadingdone must not force a reflow/write.
		fakeFonts.dispatch("loadingdone");
		assert.equal(textarea.style.height, "");

		// Non-empty draft initially measured at fallback 28px; cold WOFF2 decode
		// increases wrapped height to 49px and fires loadingdone.
		state.emptyIdle = false;
		state.hasMeasured = true;
		measureTextareaAutosize(textarea);
		assert.equal(textarea.style.height, "28px");

		simulatedScrollHeight = 49;
		fakeFonts.dispatch("loadingdone");
		assert.equal(
			textarea.style.height,
			"49px",
			"loadingdone re-measures wrapped draft from 28px to 49px",
		);

		// Host-gated empty box is owned by fitGatedBox, not plain autosize.
		state.gatedEmpty = true;
		simulatedScrollHeight = 72;
		fakeFonts.dispatch("loadingdone");
		assert.equal(textarea.style.height, "49px");

		// Cleanup removes listener and prevents post-unmount writes.
		state.gatedEmpty = false;
		detach();
		assert.equal(listeners.get("loadingdone")?.size, 0);
		simulatedScrollHeight = 96;
		fakeFonts.dispatch("loadingdone");
		assert.equal(textarea.style.height, "49px");
	} finally {
		detach();
		textarea.remove();
	}
});

test("gated empty composer placeholder refits on fontFamily, fontScale, and loadingdone changes", () => {
	const { attachTextareaFontLoadRefit, fitGatedBox, syncGatedPlaceholderFit } =
		mod;
	const textarea = document.createElement("textarea");
	textarea.placeholder = "Update Local Operator to change skills";
	document.body.append(textarea);
	let simulatedScrollHeight = 28;
	let simulatedClientHeight = 28;
	Object.defineProperty(textarea, "scrollHeight", {
		configurable: true,
		get: () => simulatedScrollHeight,
	});
	Object.defineProperty(textarea, "clientHeight", {
		configurable: true,
		get: () => simulatedClientHeight,
	});

	const listeners = new Set();
	const fakeFonts = {
		addEventListener(type, fn) {
			if (type === "loadingdone") listeners.add(fn);
		},
		removeEventListener(type, fn) {
			if (type === "loadingdone") listeners.delete(fn);
		},
	};

	const fittedKeyRef = { current: null };
	const detach = attachTextareaFontLoadRefit({
		getTextarea: () => textarea,
		shouldMeasure: () => true,
		measure: fitGatedBox,
		fonts: fakeFonts,
	});

	try {
		assert.equal(
			syncGatedPlaceholderFit(textarea, true, "system", 1, fittedKeyRef),
			true,
		);
		assert.equal(textarea.style.height, "28px");
		assert.equal(textarea.style.overflowY, "hidden");

		// Unchanged placeholder + fontFamily + fontScale skips redundant refit.
		assert.equal(
			syncGatedPlaceholderFit(textarea, true, "system", 1, fittedKeyRef),
			false,
		);

		// Switching fontFamily with identical placeholder string refits.
		simulatedScrollHeight = 44;
		simulatedClientHeight = 44;
		assert.equal(
			syncGatedPlaceholderFit(textarea, true, "literata", 1, fittedKeyRef),
			true,
		);
		assert.equal(textarea.style.height, "44px");

		// Changing fontScale with identical placeholder string refits.
		simulatedScrollHeight = 56;
		simulatedClientHeight = 56;
		assert.equal(
			syncGatedPlaceholderFit(textarea, true, "literata", 1.35, fittedKeyRef),
			true,
		);
		assert.equal(textarea.style.height, "56px");

		// Async webfont decode (loadingdone) refits gated placeholder box.
		simulatedScrollHeight = 64;
		simulatedClientHeight = 64;
		for (const fn of [...listeners]) fn();
		assert.equal(textarea.style.height, "64px");

		// Leaving gatedEmpty clears overflowY override and cache key.
		assert.equal(
			syncGatedPlaceholderFit(textarea, false, "literata", 1.35, fittedKeyRef),
			false,
		);
		assert.equal(textarea.style.overflowY, "");
		assert.equal(fittedKeyRef.current, null);
	} finally {
		detach();
		assert.equal(listeners.size, 0);
		textarea.remove();
	}
});

/* ------------------------------------------------------------------ *
 * 9. Guarded post-document.fonts.ready scroll-anchor restore
 * ------------------------------------------------------------------ */

function createDeferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

test("scheduleScrollAnchorRestore compensates cold decode drift after document.fonts.ready and cancels on user scroll, staleness, or unmount", async (t) => {
	const {
		createElement,
		FontFamilySetting,
		captureScrollAnchor,
		scheduleScrollAnchorRestore,
	} = mod;

	function makeScrollerFixture() {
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
		const target = document.createElement("button");
		scroller.append(target);
		document.body.append(scroller);
		t.after(() => scroller.remove());

		let contentTop = 440; // rect.top = 440 - 180 = 260
		target.getBoundingClientRect = () => ({
			top: contentTop - scroller.scrollTop,
			left: 0,
			right: 200,
			bottom: contentTop - scroller.scrollTop + 56,
			width: 200,
			height: 56,
			x: 0,
			y: contentTop - scroller.scrollTop,
			toJSON: () => {},
		});

		let activeScrollListeners = 0;
		const nativeAdd = scroller.addEventListener.bind(scroller);
		const nativeRemove = scroller.removeEventListener.bind(scroller);
		scroller.addEventListener = (type, fn, opts) => {
			if (type === "scroll") activeScrollListeners += 1;
			return nativeAdd(type, fn, opts);
		};
		scroller.removeEventListener = (type, fn, opts) => {
			if (type === "scroll") activeScrollListeners -= 1;
			return nativeRemove(type, fn, opts);
		};

		return {
			scroller,
			target,
			setContentTop: (next) => {
				contentTop = next;
			},
			activeScrollListeners: () => activeScrollListeners,
		};
	}

	// Case A: microtask pass (+16px), our own resulting scroll event does NOT
	// cancel, then cold WOFF2 decode (+2.7px) is compensated when fonts.ready resolves.
	{
		const fx = makeScrollerFixture();
		const deferred = createDeferred();
		const snapshot = captureScrollAnchor(fx.target);
		scheduleScrollAnchorRestore(snapshot, {
			fonts: { ready: deferred.promise },
		});

		// Simulate React flushing ThemeProvider before microtask.
		fx.setContentTop(456);
		await Promise.resolve();
		assert.equal(fx.scroller.scrollTop, 196);
		assert.equal(fx.activeScrollListeners(), 1);

		// Browser dispatches async scroll event for our own Pass 1 write.
		fx.scroller.dispatchEvent(new dom.window.Event("scroll"));
		assert.equal(fx.activeScrollListeners(), 1);

		// Cold WOFF2 finishes decoding and shifts content by +2.7px.
		fx.setContentTop(458.7);
		deferred.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.ok(
			Math.abs(fx.scroller.scrollTop - 198.7) < 0.001,
			`expected scrollTop ~198.7 after font decode, got ${fx.scroller.scrollTop}`,
		);
		assert.ok(
			Math.abs(fx.target.getBoundingClientRect().top - 260) < 0.001,
			"anchored element returns to exact pre-switch viewport top",
		);
		assert.equal(fx.activeScrollListeners(), 0, "scroll listener cleaned up");
	}

	// Case B: manual user scroll cancels the post-fonts.ready restore even if
	// the user scrolls back to the original scrollTop before decode finishes.
	{
		const fx = makeScrollerFixture();
		const deferred = createDeferred();
		const snapshot = captureScrollAnchor(fx.target);
		scheduleScrollAnchorRestore(snapshot, {
			fonts: { ready: deferred.promise },
		});
		fx.setContentTop(456);
		await Promise.resolve();
		assert.equal(fx.scroller.scrollTop, 196);

		fx.scroller.scrollTop = 260;
		fx.scroller.dispatchEvent(new dom.window.Event("scroll"));
		assert.equal(fx.activeScrollListeners(), 0);
		fx.scroller.scrollTop = 196;

		fx.setContentTop(458.7);
		deferred.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(
			fx.scroller.scrollTop,
			196,
			"manual scroll cancels late font-ready adjustment",
		);
	}

	// Case C: newer selection (isStale) cancels the first restore pass cleanly.
	{
		const fx = makeScrollerFixture();
		const deferred = createDeferred();
		let generation = 1;
		const snapshot = captureScrollAnchor(fx.target);
		scheduleScrollAnchorRestore(snapshot, {
			fonts: { ready: deferred.promise },
			isStale: () => generation !== 1,
		});
		fx.setContentTop(456);
		await Promise.resolve();
		assert.equal(fx.scroller.scrollTop, 196);

		generation = 2;
		fx.setContentTop(462);
		deferred.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(fx.scroller.scrollTop, 196);
		assert.equal(fx.activeScrollListeners(), 0);
	}

	// Case D: unmounting FontFamilySetting before document.fonts.ready resolves
	// cancels the pending restore and leaves no scroll listener behind.
	{
		const fx = makeScrollerFixture();
		const deferred = createDeferred();
		const originalFonts = document.fonts;
		Object.defineProperty(document, "fonts", {
			configurable: true,
			value: { ready: deferred.promise },
		});
		try {
			const container = document.createElement("div");
			fx.scroller.append(container);
			const root = createRoot(container);
			let contentTop = 440;
			await act(async () => {
				root.render(
					createElement(FontFamilySetting, {
						value: "system",
						searchRow: "appearance.font-family",
						onChange: () => {
							contentTop = 456;
						},
					}),
				);
			});
			const literataBtn = container.querySelector(
				"[data-font-option='literata']",
			);
			literataBtn.getBoundingClientRect = () => ({
				top: contentTop - fx.scroller.scrollTop,
				left: 0,
				right: 200,
				bottom: contentTop - fx.scroller.scrollTop + 56,
				width: 200,
				height: 56,
				x: 0,
				y: contentTop - fx.scroller.scrollTop,
				toJSON: () => {},
			});

			await act(async () => {
				literataBtn.click();
			});
			assert.equal(fx.scroller.scrollTop, 196);
			assert.equal(fx.activeScrollListeners(), 1);

			await act(async () => {
				root.unmount();
			});
			assert.equal(
				fx.activeScrollListeners(),
				0,
				"unmounting FontFamilySetting removes scroll listener immediately",
			);

			contentTop = 460;
			deferred.resolve();
			await new Promise((resolve) => setTimeout(resolve, 0));
			assert.equal(
				fx.scroller.scrollTop,
				196,
				"unmounted FontFamilySetting never adjusts scrollTop after fonts.ready",
			);
		} finally {
			Object.defineProperty(document, "fonts", {
				configurable: true,
				value: originalFonts,
			});
		}
	}
});
