import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

/**
 * The sidebar LAYOUT preference (`sidebarLayout`): a persisted enum whose default
 * is `"today"`, so a profile that never opens the setting draws exactly the
 * sidebar it drew before the preference existed.
 *
 * Pinned here, each for the reason the operator's "do not interfere with what
 * users have today" makes it a promise rather than a detail:
 *
 * - the DEFAULT is Today, for a fresh profile and for one upgrading from a v8 blob;
 * - the v9 migration step writes `sidebarLayout` and NOTHING ELSE: every other key
 *   of the stored blob - `chatSidebarView`, `sidebarOverflowExpanded` and the rest -
 *   comes out deep-equal to what went in;
 * - the value is an enum string, not a boolean, and a value the store does not know
 *   (a hand edit, a downgrade, a layout a later build adds) is Today, never a third
 *   layout this build cannot draw.
 *
 * The store is bundled with the renderer's own aliases, as `palette-recents.test.mjs`
 * does, and seeded with a real v8 blob BEFORE the module is first evaluated, which is
 * what an upgrade presents to zustand's hydration.
 */

const memory = new Map();
globalThis.localStorage = {
	getItem: (key) => (memory.has(key) ? memory.get(key) : null),
	setItem: (key, value) => void memory.set(key, String(value)),
	removeItem: (key) => void memory.delete(key),
	clear: () => memory.clear(),
	key: (index) => [...memory.keys()][index] ?? null,
	get length() {
		return memory.size;
	},
};

/**
 * What a v8 profile that HAS customised its sidebar stores: a non-default view
 * (grouped by agent, a section hidden, pins ranked, a recency order), the overflow
 * disclosure left open, and unrelated preferences. None of it may move.
 */
const V8_STATE = {
	chatSidebarView: {
		hidden: ["agents"],
		order: ["agents", "teams", "unread", "running", "pinned", "chats"],
		pins: ["s2", "s1"],
		groupBy: "agent",
		tagsEnabled: true,
		autoTagForks: false,
		basis: "created",
		orderBy: "recent",
		loads: 2,
		pinnedAgents: ["coder"],
	},
	sidebarOverflowExpanded: true,
	chatSidebarOrder: "chats-first",
	chatSidebarWidth: 312,
	paletteSort: "recent",
	conversationRecents: ["s1", "s2"],
	themeName: "dracula",
};
const seed = () =>
	memory.set(
		"ui-preferences-storage",
		JSON.stringify({ state: structuredClone(V8_STATE), version: 8 }),
	);
seed();

const bundle = await build({
	stdin: {
		contents:
			'export { UI_PREFERENCES_VERSION, useUiPreferencesStore as store, migrateUiPreferences, persistedUiPreferences, sanitizeSidebarLayout } from "./src/renderer/src/shared/store/ui-preferences-store";',
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": join(process.cwd(), "src/renderer/src/shared"),
		"@features": join(process.cwd(), "src/renderer/src/features"),
	},
	logLevel: "silent",
});
const {
	UI_PREFERENCES_VERSION,
	store,
	migrateUiPreferences,
	persistedUiPreferences,
	sanitizeSidebarLayout,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("the preference is version 9 and an upgrading v8 profile boots on Today", () => {
	assert.equal(UI_PREFERENCES_VERSION, 9);
	// Read first, before any case writes: the state a real upgrade boots in.
	assert.equal(store.getState().sidebarLayout, "today");
	// ...with the profile's own sidebar settings carried through untouched.
	assert.deepEqual(store.getState().chatSidebarView, V8_STATE.chatSidebarView);
	assert.equal(store.getState().sidebarOverflowExpanded, true);
	assert.equal(store.getState().chatSidebarOrder, "chats-first");
});

test("a current-version blob that never stored the key resolves to Today, and the value is an enum string", async () => {
	// An empty storage slot never settles zustand's rehydrate under this harness,
	// so the "fresh profile" is a blob with no sidebar keys at the current version.
	memory.set(
		"ui-preferences-storage",
		JSON.stringify({ state: {}, version: UI_PREFERENCES_VERSION }),
	);
	await store.persist.rehydrate();
	assert.equal(store.getState().sidebarLayout, "today");
	assert.equal(typeof store.getState().sidebarLayout, "string");
});

test("the setter persists each layout the build knows, and the written envelope carries it", () => {
	for (const layout of ["sections", "compact", "today"]) {
		store.getState().setSidebarLayout(layout);
		assert.equal(store.getState().sidebarLayout, layout);
		const written = JSON.parse(memory.get("ui-preferences-storage"));
		assert.equal(written.state.sidebarLayout, layout);
	}
});

test("a value the build does not know is Today, never a layout it cannot draw", () => {
	store.getState().setSidebarLayout("sections");
	store.getState().setSidebarLayout("holographic");
	assert.equal(store.getState().sidebarLayout, "today");
	for (const bad of [
		undefined,
		null,
		true,
		false,
		0,
		1,
		"",
		"Today",
		{ layout: "compact" },
		["compact"],
	]) {
		assert.equal(sanitizeSidebarLayout(bad), "today", JSON.stringify(bad));
	}
	for (const good of ["today", "sections", "compact"]) {
		assert.equal(sanitizeSidebarLayout(good), good);
	}
});

test("the v8 -> v9 step writes sidebarLayout and touches no other key", () => {
	const before = structuredClone(V8_STATE);
	const migrated = migrateUiPreferences(structuredClone(before), 8);
	assert.equal(migrated.sidebarLayout, "today");
	const { sidebarLayout, ...rest } = migrated;
	assert.deepEqual(rest, before);
	// Byte-equal, not just deep-equal: the serialised view is what the user keeps.
	assert.equal(
		JSON.stringify(rest.chatSidebarView),
		JSON.stringify(before.chatSidebarView),
	);
	assert.equal(rest.sidebarOverflowExpanded, true);
	// A blob that already says something is sanitised, not clobbered with Today.
	assert.equal(
		migrateUiPreferences({ sidebarLayout: "compact" }, 8).sidebarLayout,
		"compact",
	);
	assert.equal(
		migrateUiPreferences({ sidebarLayout: "x" }, 8).sidebarLayout,
		"today",
	);
	// A blob already at v9 skips the step entirely.
	assert.equal("sidebarLayout" in migrateUiPreferences({ other: 1 }, 9), false);
});

test("rehydrating a stored v8 blob through the real store migrates once, keeps every other key, and stamps v9", async () => {
	seed();
	await store.persist.rehydrate();
	const state = store.getState();
	assert.equal(state.sidebarLayout, "today");
	assert.deepEqual(state.chatSidebarView, V8_STATE.chatSidebarView);
	assert.equal(state.sidebarOverflowExpanded, true);
	assert.equal(state.chatSidebarOrder, "chats-first");
	assert.equal(state.chatSidebarWidth, 312);
	assert.equal(state.paletteSort, "recent");
	assert.deepEqual(state.conversationRecents, ["s1", "s2"]);
	const written = JSON.parse(memory.get("ui-preferences-storage"));
	assert.equal(written.version, UI_PREFERENCES_VERSION);
	assert.equal(written.state.sidebarLayout, "today");
	assert.deepEqual(written.state.chatSidebarView, V8_STATE.chatSidebarView);
});

test("a chosen layout survives a reload, and a hand-edited blob is reset to Today", async () => {
	store.getState().setSidebarLayout("compact");
	await store.persist.rehydrate();
	assert.equal(store.getState().sidebarLayout, "compact");
	assert.equal(
		persistedUiPreferences(store.getState()).sidebarLayout,
		"compact",
	);

	memory.set(
		"ui-preferences-storage",
		JSON.stringify({
			state: { sidebarLayout: "by-vibes", paletteSort: "best" },
			version: UI_PREFERENCES_VERSION,
		}),
	);
	await store.persist.rehydrate();
	assert.equal(store.getState().sidebarLayout, "today");

	memory.set(
		"ui-preferences-storage",
		JSON.stringify({
			state: { sidebarLayout: { nested: true } },
			version: UI_PREFERENCES_VERSION,
		}),
	);
	await store.persist.rehydrate();
	assert.equal(store.getState().sidebarLayout, "today");
});
