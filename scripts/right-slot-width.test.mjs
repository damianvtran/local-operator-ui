import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The right slot's one width (issue #677). The reporter's observation: each
 * surface persisted its own width, so switching surfaces snapped the panel to
 * that surface's own stored number — every switch a resize event for the whole
 * workspace. These cells pin the two halves of the fix at the pure level: the
 * RESOLVER now reads one shared width (falling back to per-pane seeds only
 * while it is unset), and the MIGRATION folds v0's four slots into it without
 * either losing a width the user dragged or freezing a default onto panes that
 * were never touched.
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

const bundle = await build({
	stdin: {
		contents: [
			'export { useUiPreferencesStore, persistedUiPreferences, migrateUiPreferences, UI_PREFERENCES_VERSION, resolveRightSlotWidth, resolveRightCanvasWidth, resolveRightSlotOccupied, resolveRightSlotYieldsSidebar, resolveDrawnRightSlotPane, EMPTY_RIGHT_SLOT_ROUTE, DEFAULT_RIGHT_SLOT_WIDTH, RUN_PANEL_MIN_PX, BROWSER_PANEL_MIN_PX, CONSOLE_PANEL_MIN_PX } from "./src/renderer/src/shared/store/ui-preferences-store";',
			'export { CHAT_PANE_MIN_PX, CANVAS_PANE_MIN_PX, RIGHT_SLOT_MAX_PX, canvasDockWidth, resolveSidebarLayout, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_COLLAPSED_WIDTH } from "./src/renderer/src/features/chat/chat-sidebar-layout";',
		].join("\n"),
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		// The renderer's own path aliases, restated because esbuild reads the ROOT
		// tsconfig by default and the renderer's mapping lives in `tsconfig.app.json`.
		"@shared": join(process.cwd(), "src/renderer/src/shared"),
		"@features": join(process.cwd(), "src/renderer/src/features"),
	},
	logLevel: "silent",
});
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	useUiPreferencesStore,
	persistedUiPreferences,
	migrateUiPreferences,
	UI_PREFERENCES_VERSION,
	resolveRightSlotWidth,
	resolveRightCanvasWidth,
	resolveRightSlotOccupied,
	resolveRightSlotYieldsSidebar,
	resolveDrawnRightSlotPane,
	EMPTY_RIGHT_SLOT_ROUTE,
	DEFAULT_RIGHT_SLOT_WIDTH,
	RUN_PANEL_MIN_PX,
	BROWSER_PANEL_MIN_PX,
	CONSOLE_PANEL_MIN_PX,
	CHAT_PANE_MIN_PX,
	CANVAS_PANE_MIN_PX,
	RIGHT_SLOT_MAX_PX,
	canvasDockWidth,
	resolveSidebarLayout,
	SIDEBAR_DEFAULT_WIDTH,
	SIDEBAR_COLLAPSED_WIDTH,
} = mod;

/** The store's state with the shared width set to `width` and one pane open. */
const withPane = (pane, width) => ({
	...useUiPreferencesStore.getState(),
	rightSlotWidth: width,
	isRightCanvasOpen: pane === "canvas",
	isAskDrawerOpen: pane === "ask",
	rightSlotRoute: { mounted: true, session: true },
});

/** Every occupant of the right slot, in the resolver's own precedence order. */
const ALL_PANES = ["canvas", "ask"];

const ROW = 1400;

test("a dragged width is what every pane renders: switching surfaces stops resizing (#677)", () => {
	const width = 700;
	const values = ALL_PANES.map((pane) =>
		resolveRightSlotWidth(ROW, withPane(pane, width)),
	);
	assert.deepEqual(
		values,
		ALL_PANES.map(() => width),
	);
});

test("unset opens unified Right Canvas at a true 50% split and AskDrawer at DEFAULT_RIGHT_SLOT_WIDTH", () => {
	assert.equal(resolveRightSlotWidth(ROW, withPane("canvas", 0)), 700);
	assert.equal(
		resolveRightCanvasWidth({
			rowWidth: ROW,
			rightSlotWidth: 0,
			tabFloor: BROWSER_PANEL_MIN_PX,
		}),
		700,
	);
	assert.equal(
		resolveRightSlotWidth(ROW, withPane("ask", 0)),
		DEFAULT_RIGHT_SLOT_WIDTH,
	);
	assert.equal(DEFAULT_RIGHT_SLOT_WIDTH, 640);
});

test("every pane shares one ceiling at a wide row, and the leftover keeps the 480 chat floor at a narrow one", () => {
	const wide = 2800;
	// At 2800px, 50% split (1400) caps at RIGHT_SLOT_MAX_PX (1200).
	assert.equal(
		resolveRightSlotWidth(wide, withPane("canvas", 0)),
		RIGHT_SLOT_MAX_PX,
	);
	assert.equal(
		resolveRightSlotWidth(wide, withPane("ask", 0)),
		DEFAULT_RIGHT_SLOT_WIDTH,
	);
	assert.equal(RIGHT_SLOT_MAX_PX, 1200);
	for (const pane of ALL_PANES) {
		assert.equal(
			resolveRightSlotWidth(wide, withPane(pane, RIGHT_SLOT_MAX_PX)),
			RIGHT_SLOT_MAX_PX,
			`${pane} cannot be dragged to the slot's one ceiling`,
		);
		assert.equal(
			resolveRightSlotWidth(wide, withPane(pane, RIGHT_SLOT_MAX_PX + 800)),
			RIGHT_SLOT_MAX_PX,
			`${pane} draws above the slot's one ceiling`,
		);
	}
	// A row of 700 leaves 220 beside the conversation's 480, and every pane draws
	// that leftover - the column keeps its floor whichever pane is up.
	const narrow = CHAT_PANE_MIN_PX + 220;
	for (const pane of ALL_PANES) {
		assert.equal(
			resolveRightSlotWidth(narrow, withPane(pane, 0)),
			220,
			`${pane} does not take the row's leftover`,
		);
		assert.equal(
			resolveRightSlotWidth(narrow, withPane(pane, RIGHT_SLOT_MAX_PX)),
			220,
			`${pane} pushes the conversation below its floor`,
		);
	}
});

test("the default is still bounded by the row: the conversation's floor wins", () => {
	// At row = 1040 (480 + 560), 50% is 520 <= 560, while ask's 640 caps to 560.
	const row = CHAT_PANE_MIN_PX + 560;
	assert.equal(resolveRightSlotWidth(row, withPane("canvas", 0)), 520);
	assert.equal(resolveRightSlotWidth(row, withPane("ask", 0)), 560);
	// Before the row is measured (0) the preference is the honest answer.
	assert.equal(
		resolveRightSlotWidth(0, withPane("canvas", 0)),
		DEFAULT_RIGHT_SLOT_WIDTH,
	);
});

test("no tab floor resolves below its own minimum when dragged smaller (#677 round 1, D2)", () => {
	const shared = RUN_PANEL_MIN_PX;
	assert.equal(
		resolveRightSlotWidth(
			ROW,
			withPane("canvas", shared),
			BROWSER_PANEL_MIN_PX,
		),
		BROWSER_PANEL_MIN_PX,
	);
	assert.equal(
		resolveRightSlotWidth(
			ROW,
			withPane("canvas", shared),
			CONSOLE_PANEL_MIN_PX,
		),
		CONSOLE_PANEL_MIN_PX,
	);
	assert.equal(
		resolveRightSlotWidth(ROW, withPane("canvas", shared), CANVAS_PANE_MIN_PX),
		Math.min(CANVAS_PANE_MIN_PX, canvasDockWidth(ROW)),
	);
});

test("from every floor upwards the one width still holds exactly (#677 round 1, D2)", () => {
	for (const width of [480, 700, 900]) {
		const values = ALL_PANES.map((pane) =>
			resolveRightSlotWidth(ROW, withPane(pane, width)),
		);
		assert.deepEqual(
			values,
			ALL_PANES.map(() => width),
		);
	}
});

test("the conversation's floor still wins over the shared width", () => {
	const width = 900;
	const row = CHAT_PANE_MIN_PX + 300;
	assert.equal(
		resolveRightSlotWidth(row, withPane("canvas", width), BROWSER_PANEL_MIN_PX),
		300,
	);
	assert.equal(resolveRightSlotWidth(row, withPane("canvas", width)), 300);
});

/*
 * #868: THE ROUTE'S HALF OF THE SLOT'S TRUTH.
 */
const route = (mounted, session) => ({ mounted, session });
/** The store's state with `pane` claimed and the route's facts set. */
const claimed = (pane, facts, scope = "session") => ({
	...useUiPreferencesStore.getState(),
	rightSlotWidth: 0,
	isRightCanvasOpen: pane === "canvas",
	isAskDrawerOpen: pane === "ask",
	askDrawerScope: scope,
	rightSlotRoute: facts,
});

test("a claimed pane the route cannot draw answers no width (#868)", () => {
	// The session-scoped drawer's flag on a draft: no conversation, no home.
	assert.equal(
		resolveRightSlotWidth(ROW, claimed("ask", route(true, false))),
		0,
	);
	// A route with no chat surface at all (settings, agents): neither mounts, so no flag holds the slot.
	for (const pane of ["canvas", "ask"]) {
		assert.equal(
			resolveRightSlotWidth(ROW, claimed(pane, route(false, false))),
			0,
			`${pane} held the slot on a route with no chat surface`,
		);
	}
	assert.equal(
		resolveRightSlotOccupied(claimed("ask", route(true, false))),
		false,
	);
	assert.equal(
		resolveRightSlotOccupied(claimed("canvas", route(false, false))),
		false,
	);
});

test("the drawable half is untouched: a pane the route mounts still holds the slot (#868)", () => {
	assert.equal(
		resolveRightSlotWidth(ROW, claimed("canvas", route(true, true))),
		700,
	);
	assert.equal(
		resolveRightSlotWidth(ROW, claimed("canvas", route(true, false))),
		700,
	);
	assert.equal(
		resolveRightSlotOccupied(claimed("canvas", route(true, false))),
		true,
	);
	assert.equal(
		resolveRightSlotWidth(ROW, claimed("ask", route(true, true))),
		Math.min(DEFAULT_RIGHT_SLOT_WIDTH, canvasDockWidth(ROW)),
	);
	// The fleet drawer's home is the shell, which every route has - it needs no
	// conversation, and it is drawable even where the chat surface is not.
	assert.equal(
		resolveRightSlotWidth(ROW, claimed("ask", route(false, false), "fleet")),
		Math.min(DEFAULT_RIGHT_SLOT_WIDTH, canvasDockWidth(ROW)),
	);
	assert.equal(
		resolveRightSlotOccupied(claimed("canvas", route(true, true))),
		true,
	);
	assert.equal(
		resolveRightSlotOccupied(claimed("ask", route(false, false), "fleet")),
		true,
	);
	// Nothing claimed is nothing occupied, whatever the route could draw.
	assert.equal(
		resolveRightSlotOccupied(claimed("none", route(true, true))),
		false,
	);
	assert.equal(
		"rightSlotRoute" in
			persistedUiPreferences(useUiPreferencesStore.getState()),
		false,
	);
});

test("publishing facts that did not move wakes nobody and writes nothing (#868, review R1)", () => {
	/*
	 * The publisher re-runs for its own reasons (a render, a frame of a live
	 * run), so the setter's contract is that an unchanged fact set is invisible:
	 * zustand only skips a set whose updater returns the SAME state object, and
	 * the first spelling of this returned `{}` - five identical publishes were
	 * five notifications and five localStorage writes.
	 */
	const store = useUiPreferencesStore;
	const facts = { mounted: true, session: true };
	// Start from a known, different answer so the first publish is a real move.
	store.getState().setRightSlotRoute(EMPTY_RIGHT_SLOT_ROUTE);
	let notifications = 0;
	const unsubscribe = store.subscribe(() => {
		notifications += 1;
	});
	// `persist` writes through the storage object's `setItem`, which lands in
	// `memory.set`; counting there sees exactly the blob rewrites.
	let writes = 0;
	const realSet = memory.set.bind(memory);
	memory.set = (key, value) => {
		writes += 1;
		return realSet(key, value);
	};
	try {
		store.getState().setRightSlotRoute(facts);
		assert.equal(notifications, 1, "the first publish is a real move");
		const afterFirst = { notifications, writes };
		const published = store.getState().rightSlotRoute;
		for (let i = 0; i < 5; i += 1) {
			store.getState().setRightSlotRoute({ ...facts });
		}
		assert.equal(
			notifications - afterFirst.notifications,
			0,
			"an identical publish woke a subscriber",
		);
		assert.equal(
			writes - afterFirst.writes,
			0,
			"an identical publish rewrote the persisted blob",
		);
		assert.equal(
			store.getState().rightSlotRoute,
			published,
			"the facts object was replaced by an identical one",
		);
		// And a real move still gets through, so the guard is not a stuck setter.
		store.getState().setRightSlotRoute({ ...facts, session: false });
		assert.equal(notifications - afterFirst.notifications, 1);
		assert.equal(store.getState().rightSlotRoute.session, false);
	} finally {
		memory.set = realSet;
		unsubscribe();
		store.getState().setRightSlotRoute(EMPTY_RIGHT_SLOT_ROUTE);
	}
});

test("a flag that outlived its route does not collapse the docked sidebar (#868, review R2)", () => {
	/*
	 * The reporter's window is 1024 wide, inside the band (936-1139 at the
	 * default 260px sidebar with the 44px rail retired) where a docked sidebar
	 * and a DOCKING canvas cannot
	 * both keep their floors, so a claimed canvas/asks pane steps the sidebar down
	 * to the strip. That step is right for a pane that is drawn and wrong for a
	 * flag with no pane behind it - the 1280px frames cannot show the difference.
	 */
	const layoutFor = (width, state) =>
		resolveSidebarLayout(
			width,
			false,
			SIDEBAR_DEFAULT_WIDTH,
			resolveRightSlotYieldsSidebar(state),
		);
	// The control: what the bare flag did. If this stops collapsing, the band
	// moved and the cells below no longer discriminate.
	assert.equal(
		resolveSidebarLayout(1024, false, SIDEBAR_DEFAULT_WIDTH, true).mode,
		"strip",
	);
	for (const width of [936, 1024, 1100, 1139]) {
		// Stale: the session drawer's flag on a draft, and a canvas flag on a
		// route with no chat surface. Both must leave the sidebar docked.
		for (const stale of [
			claimed("ask", route(true, false)),
			claimed("canvas", route(false, false)),
		]) {
			const layout = layoutFor(width, stale);
			assert.equal(
				layout.mode,
				"docked",
				`${width}px collapsed on a stale flag`,
			);
			assert.equal(layout.width, SIDEBAR_DEFAULT_WIDTH);
		}
		// Drawn: the same claims on a route that can draw them yield exactly as
		// the bare flag did before.
		for (const drawn of [
			claimed("canvas", route(true, false)),
			claimed("ask", route(true, true)),
			// the fleet scope's home is the shell: drawn on every route
			claimed("ask", route(false, false), "fleet"),
		]) {
			const layout = layoutFor(width, drawn);
			assert.equal(
				layout.mode,
				"strip",
				`${width}px did not yield to a drawn pane`,
			);
			assert.equal(layout.width, SIDEBAR_COLLAPSED_WIDTH);
		}
	}
	assert.equal(
		layoutFor(1184, claimed("canvas", route(true, false))).mode,
		"docked",
	);
});

test("the store's setter and reset move the one shared value", () => {
	useUiPreferencesStore.getState().setRightSlotWidth(712);
	assert.equal(useUiPreferencesStore.getState().rightSlotWidth, 712);
	useUiPreferencesStore.getState().restoreDefaultRightSlotWidth();
	assert.equal(
		useUiPreferencesStore.getState().rightSlotWidth,
		0,
		"a reset is unset, not some pane's number handed to the others",
	);
	// And the shared value is what the persisted blob carries, because the four
	// per-surface slots no longer exist to carry anything themselves.
	const persisted = persistedUiPreferences(useUiPreferencesStore.getState());
	assert.equal("rightSlotWidth" in persisted, true);
	assert.equal("browserPanelWidth" in persisted, false);
	assert.equal("consolePanelWidth" in persisted, false);
});

/*
 * THE FOUR v0 DEFAULTS, AS LITERALS. They are the numbers a v0 build stored for a
 * slot nobody dragged - a fact about the blob's writer - so they are restated here
 * rather than read from the live store, whose one default (640) is a different
 * number. A migration that compared against the live default would read every
 * legacy untouched 420 / 800 / 796 as a drag (#872 follow-up, D5).
 */
const V0_DEFAULTS = {
	canvasWidth: 800,
	runPanelWidth: 420,
	browserPanelWidth: 640,
	consolePanelWidth: 796,
};

test("a v0 blob seeds the shared width from the first dragged slot", () => {
	const migrated = migrateUiPreferences(
		{
			themeName: "dracula",
			...V0_DEFAULTS,
			browserPanelWidth: 700,
		},
		0,
	);
	assert.equal(migrated.rightSlotWidth, 700);
	assert.equal(migrated.themeName, "dracula", "other fields ride through");
	for (const key of [
		"canvasWidth",
		"runPanelWidth",
		"browserPanelWidth",
		"consolePanelWidth",
	]) {
		assert.equal(key in migrated, false, `${key} is folded, not kept`);
	}
});

test("the seeding order is the slot's own reading order", () => {
	// Two dragged slots: the resolver's precedence (canvas, run, browser,
	// console) decides, so the outcome is deterministic rather than incidental.
	const migrated = migrateUiPreferences(
		{ canvasWidth: 900, runPanelWidth: 500, browserPanelWidth: 700 },
		0,
	);
	assert.equal(migrated.rightSlotWidth, 900);
});

test("a blob with nothing dragged seeds unset, not some default", () => {
	// The fresh-profile experience must survive migration: if no slot differed
	// from its own default, the shared width stays unset so every pane keeps
	// opening at its own seed.
	const migrated = migrateUiPreferences(
		{
			...V0_DEFAULTS,
		},
		0,
	);
	assert.equal(migrated.rightSlotWidth, 0);
	// A blob that never carried any of the four keys seeds the same way — every
	// blob in the field today is version 0, so this is the ordinary upgrade.
	assert.equal(
		migrateUiPreferences({ themeName: "dracula" }, 0).rightSlotWidth,
		0,
	);
});

test("a legacy blob's untouched OLD defaults never read as a drag, whatever the live default is (#872 follow-up, D5)", () => {
	// The run panel's 420 and the console's 796 are no longer anything the live
	// store opens at. Were the migration to compare against the live default, a
	// profile that never dragged anything would have 420 frozen onto all four panes.
	for (const [key, value] of Object.entries(V0_DEFAULTS)) {
		// The browser's v0 default IS 640, so for it the cell cannot discriminate
		// old from new; the other three are the ones that can, and are asserted.
		if (key !== "browserPanelWidth") {
			assert.notEqual(
				value,
				DEFAULT_RIGHT_SLOT_WIDTH,
				`${key}: the cell is vacuous if the old default equals the new one`,
			);
		}
		const migrated = migrateUiPreferences({ [key]: value }, 0);
		assert.equal(migrated.rightSlotWidth, 0, `${key}=${value} is not a drag`);
	}
	// And a width the live default happens to equal IS a drag for a slot whose v0
	// default was something else: a canvas stored at 640 was dragged there.
	assert.equal(
		migrateUiPreferences({ canvasWidth: DEFAULT_RIGHT_SLOT_WIDTH }, 0)
			.rightSlotWidth,
		DEFAULT_RIGHT_SLOT_WIDTH,
	);
});

test("a blob already at the current version is passed through untouched", () => {
	const blob = { rightSlotWidth: 712, themeName: "dracula" };
	assert.deepEqual(migrateUiPreferences(blob, UI_PREFERENCES_VERSION), blob);
});

/*
 * v2 (#895): the conversation column's two drag handles and the width they
 * persisted are gone, so `chatMeasureWidth` is dropped from a stored blob. The
 * cells below pin the three things the step has to get right: it drops ONLY the
 * retired key, it runs for a blob that never saw v1 as well (zustand calls the
 * migration once with the STORED version, so an early return after the #677 fold
 * would leave a v0 blob's key behind), and it reaches the live store through a
 * real rehydrate rather than only through the pure function.
 */
test("the persist version is 8, retiring workspace tabs and seeding minimal-chrome overview state", () => {
	/* Each step moves this number; the cells below pin what each one does. */
	assert.equal(UI_PREFERENCES_VERSION, 8);
});

test("a v1 blob loses only the retired chatMeasureWidth (#895) and gains v5/v7/v8 defaults", () => {
	const migrated = migrateUiPreferences(
		{ chatMeasureWidth: 900, rightSlotWidth: 712, themeName: "dracula" },
		1,
	);
	assert.equal("chatMeasureWidth" in migrated, false);
	assert.deepEqual(migrated, {
		rightSlotWidth: 712,
		themeName: "dracula",
		finderFiles: {
			sort: "recent",
			order: "asc",
			group: true,
			workingOpen: false,
			closedSections: [],
			kinds: [],
		},
		/* v5 seeds the appearance layers at their identity values. */
		contrast: { dark: 0, light: 0 },
		accent: { dark: { kind: "theme" }, light: { kind: "theme" } },
		customAccents: [],
		customThemeId: null,
		/* v7 seeds the palette's row order: relevance, the default. */
		paletteSort: "best",
		/* v8 seeds Overview card defaults (isRightCanvasOpen is projected, never persisted). */
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
});

test("a v1 blob is passed through untouched, apart from the v3 handover and later defaults", () => {
	const blob = { rightSlotWidth: 712, themeName: "dracula" };
	assert.deepEqual(migrateUiPreferences(blob, 1), {
		...blob,
		finderFiles: {
			sort: "recent",
			order: "asc",
			group: true,
			workingOpen: false,
			closedSections: [],
			kinds: [],
		},
		contrast: { dark: 0, light: 0 },
		accent: { dark: { kind: "theme" }, light: { kind: "theme" } },
		customAccents: [],
		customThemeId: null,
		/* v7 seeds the palette's row order: relevance, the default. */
		paletteSort: "best",
		/* v8 seeds Overview card defaults. */
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
	/*
	 * AND A v1 BLOB THAT CARRIED A SLOT FLAG IS THE ORDINARY #894 UPGRADE: the step
	 * above cannot tell, because this blob has no flag to hand over. Every blob in the
	 * field is v1 or v0, so the flag is what most profiles bring to this migration.
	 */
	const withFlag = { ...blob, isCanvasOpen: true };
	const migrated = migrateUiPreferences(withFlag, 1);
	assert.equal(migrated.rightSlotWidth, 712);
	assert.equal(migrated.rightSlotLegacySeed, "canvas");
	assert.equal("isCanvasOpen" in migrated, false);
});
test("a v0 blob gets both the #677 fold and the chatMeasureWidth drop (#895)", () => {
	const migrated = migrateUiPreferences(
		{
			themeName: "dracula",
			chatMeasureWidth: 520,
			...V0_DEFAULTS,
			browserPanelWidth: 700,
		},
		0,
	);
	assert.equal(migrated.rightSlotWidth, 700, "the fold still ran");
	assert.equal("browserPanelWidth" in migrated, false);
	assert.equal("chatMeasureWidth" in migrated, false, "and so did the drop");
	assert.equal(migrated.themeName, "dracula");
});

test("a stored v1 blob with a customised measure rehydrates to a store without it, rewritten at v3 (#895)", async () => {
	/*
	 * `persist.getOptions()` is deliberately not used: the store's own note at its
	 * `partialize` records it failing on CI's node. A seeded blob and a real
	 * `rehydrate()` is the path a relaunch takes.
	 */
	memory.set(
		"ui-preferences-storage",
		JSON.stringify({
			state: {
				chatMeasureWidth: 900,
				themeName: "dracula",
				rightSlotWidth: 640,
			},
			version: 1,
		}),
	);
	await useUiPreferencesStore.persist.rehydrate();
	const state = useUiPreferencesStore.getState();
	assert.equal(
		"chatMeasureWidth" in state,
		false,
		"the stale key must not survive zustand's default merge",
	);
	assert.equal(state.themeName, "dracula", "the rest of the blob is kept");
	assert.equal(state.rightSlotWidth, 640);
	const written = JSON.parse(memory.get("ui-preferences-storage"));
	assert.equal(written.version, UI_PREFERENCES_VERSION);
	assert.equal(
		"chatMeasureWidth" in written.state,
		false,
		"the rewritten blob must not carry it forward",
	);
	assert.equal(written.state.rightSlotWidth, 640);
	memory.delete("ui-preferences-storage");
});

/*
 * v6: General Settings' "show agent reasoning" switch was removed (it changed
 * nothing in the shipped app: the canonical transcript has no reasoning record
 * kind), and with it the `showAgentReasoning` field. These pin that the store no
 * longer exposes the field or its setter, that a stored v5 blob loses the stale
 * key through a real rehydrate, and that the persisted projection cannot write it
 * back.
 */
test("the store no longer exposes showAgentReasoning or its setter (v6)", () => {
	const state = useUiPreferencesStore.getState();
	assert.equal("showAgentReasoning" in state, false);
	assert.equal("setShowAgentReasoning" in state, false);
	assert.equal("showAgentReasoning" in persistedUiPreferences(state), false);
});

test("a v5 blob loses the retired showAgentReasoning (v6) and gains v7/v8 defaults", () => {
	const blob = {
		showAgentReasoning: true,
		themeName: "dracula",
		contrast: { dark: 0, light: 0 },
	};
	const migrated = migrateUiPreferences({ ...blob }, 5);
	assert.equal("showAgentReasoning" in migrated, false);
	assert.deepEqual(migrated, {
		themeName: "dracula",
		contrast: { dark: 0, light: 0 },
		/* v7 seeds the palette's row order: relevance, the default. */
		paletteSort: "best",
		/* v8 seeds Overview card defaults. */
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
});

test("v8 migration drops retired workspace-tab and pane boolean keys, folds open right-pane booleans into legacy seed, and seeds Overview card defaults", async () => {
	const migrated = migrateUiPreferences(
		{
			themeName: "dracula",
			workspaceTabs: [{ id: "abc", kind: "session" }],
			workspaceAutoClose: true,
			workspaceTabOrder: ["abc"],
			isRunPanelOpen: true,
			isBrowserPaneOpen: true,
			isConsolePaneOpen: false,
			isCodeReviewPaneOpen: false,
			rightSlotSplit: true,
			overviewCardSections: {
				todos: true,
				subagents: false,
				bogus: true,
				files: "yes",
			},
		},
		7,
	);
	assert.equal("workspaceTabs" in migrated, false);
	assert.equal("workspaceAutoClose" in migrated, false);
	assert.equal("workspaceTabOrder" in migrated, false);
	assert.equal("isCanvasOpen" in migrated, false);
	assert.equal("isRunPanelOpen" in migrated, false);
	assert.equal("isBrowserPaneOpen" in migrated, false);
	assert.equal("isConsolePaneOpen" in migrated, false);
	assert.equal("isCodeReviewPaneOpen" in migrated, false);
	assert.equal("rightSlotSplit" in migrated, false);
	assert.equal("isRightCanvasOpen" in migrated, false);
	assert.equal(migrated.rightSlotLegacySeed, "canvas");
	assert.equal(migrated.overviewCardOpen, true);
	assert.equal(migrated.overviewCardMinimized, false);
	assert.deepEqual(migrated.overviewCardSections, {
		todos: true,
		subagents: false,
	});
	// Idempotent when run again on an already-v8 blob.
	assert.deepEqual(migrateUiPreferences(migrated, 8), migrated);

	// Rehydrate path also strips retired keys and persists clean v8 state.
	memory.set(
		"ui-preferences-storage",
		JSON.stringify({
			state: {
				themeName: "dracula",
				workspaceTabs: [{ id: "stale" }],
				workspaceAutoClose: false,
				overviewCardOpen: false,
				overviewCardMinimized: true,
				overviewCardSections: { quickLinks: false, unknown: true },
			},
			version: 7,
		}),
	);
	await useUiPreferencesStore.persist.rehydrate();
	const state = useUiPreferencesStore.getState();
	assert.equal("workspaceTabs" in state, false);
	assert.equal("workspaceAutoClose" in state, false);
	assert.equal(state.overviewCardOpen, false);
	assert.equal(state.overviewCardMinimized, true);
	assert.deepEqual(state.overviewCardSections, { quickLinks: false });
	// toggleOverviewCard restores visibility and clears minimized when reopening.
	state.toggleOverviewCard();
	assert.equal(useUiPreferencesStore.getState().overviewCardOpen, true);
	assert.equal(useUiPreferencesStore.getState().overviewCardMinimized, false);
	const written = JSON.parse(memory.get("ui-preferences-storage"));
	assert.equal(written.version, 8);
	assert.equal("workspaceTabs" in written.state, false);
	assert.equal("workspaceAutoClose" in written.state, false);
	memory.delete("ui-preferences-storage");
});

test("a stored v5 blob with showAgentReasoning rehydrates without it, rewritten at the current version (v6)", async () => {
	memory.set(
		"ui-preferences-storage",
		JSON.stringify({
			state: { showAgentReasoning: true, themeName: "dracula" },
			version: 5,
		}),
	);
	await useUiPreferencesStore.persist.rehydrate();
	const state = useUiPreferencesStore.getState();
	assert.equal(
		"showAgentReasoning" in state,
		false,
		"the stale key must not survive zustand's default merge",
	);
	assert.equal(state.themeName, "dracula", "the rest of the blob is kept");
	const written = JSON.parse(memory.get("ui-preferences-storage"));
	assert.equal(written.version, UI_PREFERENCES_VERSION);
	assert.equal("showAgentReasoning" in written.state, false);
	memory.delete("ui-preferences-storage");
});

test("the persisted projection of the live store has no chatMeasureWidth (#895)", () => {
	const persisted = persistedUiPreferences(useUiPreferencesStore.getState());
	assert.equal("chatMeasureWidth" in persisted, false);
});

/**
 * THE FIFTH OCCUPANT (design note §2). The asks drawer joined the right slot in
 * the side-canvas change, and both halves of the slot's contract have to cover it
 * or it would be the one pane that escapes the invariant the other four share:
 * one width for the slot, and one pane in it at a time.
 */
test("the asks drawer wears the canvas family's width, and takes the slot alone", () => {
	// GEOMETRY: the drawer's width is the family's arithmetic - the shared value
	// (or the canvas's seed), held to the 400 floor and capped by the dock - which
	// is what the design note means by the width being the CONTAINER's consequence
	// rather than a rule of its own.
	assert.equal(
		resolveRightSlotWidth(ROW, withPane("ask", 700)),
		Math.min(700, canvasDockWidth(ROW)),
	);
	assert.equal(
		resolveRightSlotWidth(ROW, withPane("ask", 0)),
		Math.min(DEFAULT_RIGHT_SLOT_WIDTH, canvasDockWidth(ROW)),
	);
	// Below the dock's own floor the answer is zero and the MODE overlays the
	// conversation instead (`canvasPaneMode`) - never a negative box with a divider
	// still drawn.
	assert.equal(resolveRightSlotWidth(CHAT_PANE_MIN_PX, withPane("ask", 0)), 0);

	// EXCLUSION, through the store's own actions rather than restated here: opening
	// the drawer closes the right canvas, and opening the right canvas closes the drawer.
	const slotState = () => ({
		ask: useUiPreferencesStore.getState().isAskDrawerOpen,
		canvas: useUiPreferencesStore.getState().isRightCanvasOpen,
	});
	useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	assert.deepEqual(
		slotState(),
		{ ask: true, canvas: false },
		"opening the drawer takes the slot",
	);
	useUiPreferencesStore.getState().setRightCanvasOpen(true);
	assert.deepEqual(
		slotState(),
		{ ask: false, canvas: true },
		"setRightCanvasOpen takes the slot from the drawer",
	);
	useUiPreferencesStore.getState().setAskDrawerOpen(false, "session");

	// Borrow & restore in unbound mode.
	useUiPreferencesStore.getState().setRightCanvasOpen(true);
	useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	assert.equal(useUiPreferencesStore.getState().isAskDrawerOpen, true);
	assert.equal(
		useUiPreferencesStore.getState().askDrawerEvictedPane,
		"isRightCanvasOpen",
		"the pane the drawer took the slot from is recorded",
	);
	const whilePeeking = persistedUiPreferences(useUiPreferencesStore.getState());
	assert.equal(
		"isRightCanvasOpen" in whilePeeking,
		false,
		"the displaced pane is not persisted as a flag (issue #894)",
	);
	assert.deepEqual(
		whilePeeking.rightSlotMemory,
		[],
		"and this store is unbound, so there is no memory the relaunch could restore from",
	);
	assert.equal("isAskDrawerOpen" in whilePeeking, false);
	assert.equal("askDrawerEvictedPane" in whilePeeking, false);

	// Closing gives the slot back rather than leaving the user with nothing.
	useUiPreferencesStore.getState().setAskDrawerOpen(false, "session");
	assert.deepEqual(
		slotState(),
		{ ask: false, canvas: true },
		"closing the drawer returns the slot to the pane it borrowed",
	);
	assert.equal(useUiPreferencesStore.getState().askDrawerEvictedPane, null);

	// A DELIBERATE CHOICE DURING THE PEEK WINS: opening the right canvas while
	// the drawer is up forfeits the borrow record.
	useUiPreferencesStore.getState().setRightCanvasOpen(true);
	useUiPreferencesStore.getState().setAskDrawerOpen(true, "session");
	useUiPreferencesStore.getState().setRightCanvasOpen(true);
	assert.equal(
		useUiPreferencesStore.getState().askDrawerEvictedPane,
		null,
		"an explicit claim forfeits the borrow",
	);
	assert.deepEqual(slotState(), { ask: false, canvas: true });
	useUiPreferencesStore.getState().setRightCanvasOpen(false);

	const persisted = persistedUiPreferences(useUiPreferencesStore.getState());
	assert.equal(
		"isAskDrawerOpen" in persisted,
		false,
		"the drawer must not be persisted",
	);
	assert.equal(
		"isRightCanvasOpen" in persisted,
		false,
		"the durable flag is the memory's projection and is not persisted",
	);
	assert.equal("rightSlotMemory" in persisted, true);
});

test("the drawn right slot pane answers canvas, ask, or null built from one derivation (#872)", () => {
	assert.equal(
		resolveDrawnRightSlotPane(claimed("canvas", route(true, true))),
		"canvas",
	);
	assert.equal(
		resolveRightSlotOccupied(claimed("canvas", route(true, true))),
		true,
	);
	assert.equal(
		resolveDrawnRightSlotPane(claimed("canvas", route(false, false))),
		null,
		"canvas claimed on a route with no chat surface is not drawn",
	);
	assert.equal(
		resolveDrawnRightSlotPane(claimed("canvas", route(true, false))),
		"canvas",
	);
	assert.equal(
		resolveDrawnRightSlotPane(claimed("ask", route(true, true))),
		"ask",
	);
	assert.equal(
		resolveDrawnRightSlotPane(claimed("ask", route(true, false))),
		null,
		"the session drawer on a draft is not drawn",
	);
	assert.equal(
		resolveDrawnRightSlotPane(claimed("ask", route(false, false), "fleet")),
		"ask",
		"the fleet drawer's home is the shell: drawn on every route",
	);
	assert.equal(
		resolveDrawnRightSlotPane(claimed("none", route(true, true))),
		null,
	);
	/* Whatever it answers, WHETHER is the occupied reader's answer. */
	for (const pane of ["canvas", "ask", "none"]) {
		for (const r of [
			route(true, true),
			route(true, false),
			route(false, false),
		]) {
			const state = claimed(pane, r);
			assert.equal(
				resolveDrawnRightSlotPane(state) !== null,
				resolveRightSlotOccupied(state),
				`${pane}: the two readers disagree about whether the slot is occupied`,
			);
		}
	}
});

// User-wide view choices survive a real persist/rehydrate; query is intentionally
// not a preference, and hand-edited enum values are sanitised before any API call.
test("v4 Files sort/disclosure/group/type filter are persisted with no search query", async () => {
	useUiPreferencesStore.getState().setFinderFiles({
		sort: "size",
		order: "desc",
		workingOpen: true,
		closedSections: ["Highlights", "Images"],
		kinds: ["images"],
	});
	const written = JSON.parse(memory.get("ui-preferences-storage"));
	assert.equal(written.version, UI_PREFERENCES_VERSION);
	assert.deepEqual(written.state.finderFiles, {
		sort: "size",
		order: "desc",
		group: true,
		workingOpen: true,
		closedSections: ["Highlights", "Images"],
		kinds: ["images"],
	});
	assert.equal("query" in written.state.finderFiles, false);
	await useUiPreferencesStore.persist.rehydrate();
	assert.equal(useUiPreferencesStore.getState().finderFiles.sort, "size");
	assert.deepEqual(
		useUiPreferencesStore.getState().finderFiles.closedSections,
		["Highlights", "Images"],
	);
	assert.deepEqual(useUiPreferencesStore.getState().finderFiles.kinds, [
		"images",
	]);
});
