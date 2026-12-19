import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * `sidebarAppearance`: the row-appearance preferences of the chat sidebar.
 *
 * The contract these pin is "a user who never opens the setting sees today's
 * sidebar": an absent key is the defaults, a tampered one falls back FIELD BY
 * FIELD (one bad field must not reset the others), the key survives a write and
 * a read, and the blob version does not move (an absent key needs no migration).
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
		// Some jsdom accessors cannot be read out of context.
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
after(() => dom.window.close());

const bundle = await build({
	stdin: {
		contents: `
			export * from "./src/renderer/src/features/chat/sidebar-appearance";
			export {
				UI_PREFERENCES_VERSION,
				migrateUiPreferences,
				persistedUiPreferences,
				mergePersistedUiPreferences,
				useUiPreferencesStore,
			} from "./src/renderer/src/shared/store/ui-preferences-store";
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
const bundlePath = new URL("./_sidebar-appearance.bundle.mjs", import.meta.url);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(() => unlink(bundlePath).catch(() => {}));
const mod = await import(bundlePath.href);

const TODAY = {
	density: "comfortable",
	timeOnRows: true,
	agentPictures: false,
	colourful: false,
	rowDots: "unread",
	tagHeadings: "standard",
	foldHeadings: false,
	navStyle: "list",
	badgeStyle: "count",
	pinnedChats: "today",
};

// What the store needs to be merged over; the same shape font-family.test.mjs uses.
const current = () => ({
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
	sidebarAppearance: mod.DEFAULT_SIDEBAR_APPEARANCE,
});

test("the defaults are today's sidebar", () => {
	assert.deepEqual(mod.DEFAULT_SIDEBAR_APPEARANCE, TODAY);
});

test("a stored v8 blob with no sidebarAppearance loads the defaults", () => {
	const v8Blob = { themeName: "localOperatorDark", fontScale: 1 };
	const merged = mod.mergePersistedUiPreferences(v8Blob, current());
	assert.deepEqual(merged.sidebarAppearance, TODAY);
});

test("an empty or non-object blob loads the defaults", () => {
	for (const blob of [undefined, null, {}]) {
		const merged = mod.mergePersistedUiPreferences(blob, current());
		assert.deepEqual(merged.sidebarAppearance, TODAY);
	}
});

test("hand-edited values fall back FIELD BY FIELD, not all at once", () => {
	const cases = [
		[{ density: "huge" }, TODAY],
		[
			{ density: "compact", timeOnRows: "yes", agentPictures: 1 },
			{ ...TODAY, density: "compact" },
		],
		[
			{ density: 3, timeOnRows: false, agentPictures: true },
			{ ...TODAY, timeOnRows: false, agentPictures: true },
		],
		[
			{ density: "compact", timeOnRows: false, agentPictures: null },
			{ ...TODAY, density: "compact", timeOnRows: false },
		],
		// The four colour / dot / heading fields are judged on their own too.
		[{ rowDots: "all" }, TODAY],
		[{ tagHeadings: "bold" }, TODAY],
		[{ colourful: "on", foldHeadings: 1 }, TODAY],
		[
			{ colourful: true, rowDots: "unread-tag", tagHeadings: 7 },
			{ ...TODAY, colourful: true, rowDots: "unread-tag" },
		],
		[
			{ rowDots: "huge", tagHeadings: "clear", foldHeadings: true },
			{ ...TODAY, tagHeadings: "clear", foldHeadings: true },
		],
		// The two navigation fields are judged on their own too.
		[{ navStyle: "grid" }, TODAY],
		[{ badgeStyle: "loud" }, TODAY],
		[{ navStyle: 1, badgeStyle: null }, TODAY],
		[
			{ navStyle: "icons", badgeStyle: "loud" },
			{ ...TODAY, navStyle: "icons" },
		],
		[
			{ navStyle: "icons", density: "huge", badgeStyle: "off" },
			{ ...TODAY, navStyle: "icons", badgeStyle: "off" },
		],
		// The Pinned field is judged on its own too.
		[{ pinnedChats: "grid" }, TODAY],
		[{ pinnedChats: 2 }, TODAY],
		[
			{ pinnedChats: "list", density: "huge" },
			{ ...TODAY, pinnedChats: "list" },
		],
		[
			{ pinnedChats: "tag", navStyle: "grid", badgeStyle: "dot" },
			{ ...TODAY, pinnedChats: "tag", badgeStyle: "dot" },
		],
		["compact", TODAY],
		[null, TODAY],
		[[], TODAY],
		[42, TODAY],
	];
	for (const [stored, expected] of cases) {
		const merged = mod.mergePersistedUiPreferences(
			{ sidebarAppearance: stored },
			current(),
		);
		assert.deepEqual(
			merged.sidebarAppearance,
			expected,
			`stored ${JSON.stringify(stored)}`,
		);
	}
});

test("unknown keys are dropped, so a later build's key cannot reach this one", () => {
	const merged = mod.mergePersistedUiPreferences(
		{ sidebarAppearance: { density: "compact", photo: true } },
		current(),
	);
	assert.deepEqual(merged.sidebarAppearance, {
		...TODAY,
		density: "compact",
	});
});

test("a non-default value survives write -> JSON -> read", () => {
	const chosen = {
		density: "compact",
		timeOnRows: false,
		agentPictures: true,
		colourful: true,
		rowDots: "unread-tag",
		tagHeadings: "clear",
		foldHeadings: true,
		navStyle: "icons",
		badgeStyle: "dot",
		pinnedChats: "tag",
	};
	const persisted = mod.persistedUiPreferences({
		...current(),
		sidebarAppearance: chosen,
	});
	assert.deepEqual(persisted.sidebarAppearance, chosen);
	const merged = mod.mergePersistedUiPreferences(
		JSON.parse(JSON.stringify(persisted)),
		current(),
	);
	assert.deepEqual(merged.sidebarAppearance, chosen);
});

test("no version bump: the blob stays v8 and the migration adds nothing", () => {
	assert.equal(mod.UI_PREFERENCES_VERSION, 8);
	const migrated = mod.migrateUiPreferences(
		{ themeName: "localOperatorDark" },
		8,
	);
	assert.equal("sidebarAppearance" in migrated, false);
});

test("the live store starts at the defaults, and the setter merges one field", () => {
	const { useUiPreferencesStore } = mod;
	assert.deepEqual(useUiPreferencesStore.getState().sidebarAppearance, TODAY);
	useUiPreferencesStore.getState().setSidebarAppearance({ density: "compact" });
	assert.deepEqual(useUiPreferencesStore.getState().sidebarAppearance, {
		...TODAY,
		density: "compact",
	});
	useUiPreferencesStore.getState().setSidebarAppearance({ timeOnRows: false });
	assert.deepEqual(useUiPreferencesStore.getState().sidebarAppearance, {
		...TODAY,
		density: "compact",
		timeOnRows: false,
	});
	// Each new field is written alone and leaves the others where they were.
	useUiPreferencesStore.getState().setSidebarAppearance({ colourful: true });
	useUiPreferencesStore
		.getState()
		.setSidebarAppearance({ rowDots: "unread-tag" });
	useUiPreferencesStore
		.getState()
		.setSidebarAppearance({ tagHeadings: "clear" });
	useUiPreferencesStore.getState().setSidebarAppearance({ foldHeadings: true });
	assert.deepEqual(useUiPreferencesStore.getState().sidebarAppearance, {
		density: "compact",
		timeOnRows: false,
		agentPictures: false,
		colourful: true,
		rowDots: "unread-tag",
		tagHeadings: "clear",
		foldHeadings: true,
		navStyle: "list",
		badgeStyle: "count",
		pinnedChats: "today",
	});
	useUiPreferencesStore.getState().setSidebarAppearance({ navStyle: "icons" });
	useUiPreferencesStore.getState().setSidebarAppearance({ badgeStyle: "off" });
	assert.equal(
		useUiPreferencesStore.getState().sidebarAppearance.navStyle,
		"icons",
	);
	assert.equal(
		useUiPreferencesStore.getState().sidebarAppearance.badgeStyle,
		"off",
	);
	// A bad write to a navigation field cannot undo the good one either.
	useUiPreferencesStore.getState().setSidebarAppearance({ navStyle: "grid" });
	useUiPreferencesStore.getState().setSidebarAppearance({ badgeStyle: 3 });
	assert.equal(
		useUiPreferencesStore.getState().sidebarAppearance.navStyle,
		"icons",
	);
	assert.equal(
		useUiPreferencesStore.getState().sidebarAppearance.badgeStyle,
		"off",
	);
	useUiPreferencesStore.getState().setSidebarAppearance({
		navStyle: "list",
		badgeStyle: "count",
	});
	// The Pinned setting takes each of its three values, and a bad write cannot undo one.
	for (const value of ["list", "tag", "today"]) {
		useUiPreferencesStore
			.getState()
			.setSidebarAppearance({ pinnedChats: value });
		assert.equal(
			useUiPreferencesStore.getState().sidebarAppearance.pinnedChats,
			value,
		);
	}
	useUiPreferencesStore.getState().setSidebarAppearance({ pinnedChats: "tag" });
	useUiPreferencesStore
		.getState()
		.setSidebarAppearance({ pinnedChats: "grid" });
	assert.equal(
		useUiPreferencesStore.getState().sidebarAppearance.pinnedChats,
		"tag",
	);
	useUiPreferencesStore
		.getState()
		.setSidebarAppearance({ pinnedChats: "today" });
	// A bad write to one of them cannot undo the good ones.
	useUiPreferencesStore.getState().setSidebarAppearance({ rowDots: "x" });
	useUiPreferencesStore.getState().setSidebarAppearance({ colourful: "yes" });
	assert.equal(
		useUiPreferencesStore.getState().sidebarAppearance.rowDots,
		"unread-tag",
	);
	assert.equal(
		useUiPreferencesStore.getState().sidebarAppearance.colourful,
		true,
	);
	// An unknown step cannot be written through the setter either.
	useUiPreferencesStore.getState().setSidebarAppearance({ density: "huge" });
	assert.equal(
		useUiPreferencesStore.getState().sidebarAppearance.density,
		"compact",
	);
	useUiPreferencesStore.getState().setSidebarAppearance(TODAY);
	assert.deepEqual(useUiPreferencesStore.getState().sidebarAppearance, TODAY);
});

test("the density class exists ONLY for compact (default emits nothing)", () => {
	assert.equal(mod.sidebarRowDensityClass("comfortable"), "");
	assert.equal(mod.sidebarRowDensityClass("compact"), "min-h-7");
	assert.equal(mod.sidebarRowDensityClass(undefined), "");
});
