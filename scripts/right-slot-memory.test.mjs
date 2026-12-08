import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE RIGHT SLOT'S PER-CONVERSATION MEMORY (issue #894).
 *
 * The reporter's observation: the four durable right-slot panes were global, so a
 * canvas opened for one conversation sat beside the next one. These cells drive the
 * SHIPPED stores and the SHIPPED follower - not a re-implementation - through the
 * transitions the decision record names, and pin the halves of the inversion that
 * no frame can show: which conversation an entry belongs to, what a close deletes,
 * what a bind projects, what survives a relaunch and what prunes.
 *
 * Two cells are marked FAIL-ON-MAIN, and the difference is their subject rather
 * than their strictness: (A) is the switch itself and (C) is the fleet drawer's
 * restore, both of which the global-flag store cannot answer at all. On `main`
 * every cell here fails at the bundle, because the follower and the memory do not
 * exist yet; the discriminating reading for A and C is the COMMITTED probe in the
 * evidence - `docs/evidence/right-slot-memory/harness/probe-main-failures.mjs`,
 * with its captured output in that directory's `probe-main-failures.json` - which
 * bundles `main`'s OWN stores from a worktree it is handed and drives the same
 * API these two cells need (agent review round 1, F3: the name used to live only
 * in this header, so a reader could not re-run it).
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
			'export { useUiPreferencesStore, persistedUiPreferences, mergePersistedUiPreferences, migrateUiPreferences, UI_PREFERENCES_VERSION, resolveRightSlotWidth, resolveDrawnRightSlotPane, EMPTY_RIGHT_SLOT_ROUTE, EMPTY_RIGHT_SLOT_MEMORY, DEFAULT_RIGHT_SLOT_WIDTH } from "./src/renderer/src/shared/store/ui-preferences-store";',
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { installRightSlotMemoryFollower, rightSlotKeyForView, admittedFromFor } from "./src/renderer/src/shared/store/right-slot-follower";',
			'export { useCanvasStore, FILES_CANVAS_TAB } from "./src/renderer/src/shared/store/canvas-store";',
			'export { RIGHT_SLOT_MEMORY_CAP, memoryPut, memoryCarry, memoryProject, memoryRemove, memoryDismiss, memorySanitize, memoryPruneKeys, normalizeMemoryPane } from "./src/renderer/src/shared/store/right-slot-memory";',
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
		"@assets": join(process.cwd(), "src/renderer/src/assets"),
	},
	logLevel: "silent",
});
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	useUiPreferencesStore,
	persistedUiPreferences,
	mergePersistedUiPreferences,
	migrateUiPreferences,
	UI_PREFERENCES_VERSION,
	resolveRightSlotWidth,
	resolveDrawnRightSlotPane,
	EMPTY_RIGHT_SLOT_ROUTE,
	EMPTY_RIGHT_SLOT_MEMORY,
	DEFAULT_RIGHT_SLOT_WIDTH,
	useCanonicalSessionsStore,
	useCanvasStore,
	FILES_CANVAS_TAB,
	installRightSlotMemoryFollower,
	rightSlotKeyForView,
	admittedFromFor,
	RIGHT_SLOT_MEMORY_CAP,
	memoryPut,
	memoryCarry,
	memoryProject,
	memoryRemove,
	memoryDismiss,
	memorySanitize,
	memoryPruneKeys,
	normalizeMemoryPane,
} = mod;

/*
 * THE INSTALL IS THE APP'S (`main.tsx`), done once for the file: the subscriber
 * must outlive every cell, and a per-cell install would leave the earlier
 * subscriptions live.
 */
installRightSlotMemoryFollower();

const sessions = () => useCanonicalSessionsStore.getState();
const prefs = () => useUiPreferencesStore.getState();

/**
 * A reset to the store's own initial slot state, with the bind left UNBOUND.
 *
 * The slot's flags are set from `EMPTY_RIGHT_SLOT_MEMORY`'s projection by hand,
 * because the point of a reset is a known starting point rather than a bind: a
 * cell that wants the bound path says so with `setActiveSession`, which is also
 * what moves the follower.
 */
const reset = (overrides = {}) =>
	useUiPreferencesStore.setState({
		rightSlotKey: undefined,
		rightSlotMemory: EMPTY_RIGHT_SLOT_MEMORY,
		rightSlotLegacySeed: null,
		isRightCanvasOpen: false,
		isAskDrawerOpen: false,
		askDrawerEvictedPane: null,
		rightSlotRoute: EMPTY_RIGHT_SLOT_ROUTE,
		...overrides,
	});

/*
 * (A) FAIL-ON-MAIN. The switch itself: a panel opened on A is gone on B and
 * back on A. On `main` the flag is global, so the middle assertion reads true.
 */
test("(A) a panel opened on one conversation is not there on the next, and returns with the first", () => {
	reset();
	sessions().setActiveSession("A-1");
	prefs().setRightCanvasOpen(true);
	assert.equal(prefs().isRightCanvasOpen, true, "A has its canvas");
	assert.deepEqual(prefs().rightSlotMemory, [["A-1", "canvas"]]);

	sessions().setActiveSession("A-2");
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"a conversation with no memory opens with no panel (FAIL-ON-MAIN)",
	);

	sessions().setActiveSession("A-1");
	assert.equal(
		prefs().isRightCanvasOpen,
		true,
		"returning to A restores its canvas",
	);
});

/*
 * (B) ADMISSION. A panel opened while drafting belongs to the conversation the
 * draft becomes - moved in the same step as the identity flip, and the draft's
 * entry gone, so the remount has nothing to close and reopen. Unified Right
 * Canvas tabs stored under the draft key carry over in the same step.
 */
test("(B) a draft's entry and canvas tabs are carried to the session it becomes, and the draft entry goes", () => {
	reset();
	useCanvasStore.setState({ conversations: {} });
	sessions().setActiveSession("B-origin");
	const draftKey = sessions().stageDraft();
	assert.equal(
		prefs().rightSlotKey,
		draftKey,
		"a fresh draft's key is the draft's own, not the conversation it was staged from",
	);
	useCanvasStore.getState().openCanvasTab(draftKey, FILES_CANVAS_TAB);
	assert.deepEqual(prefs().rightSlotMemory, [[draftKey, "canvas"]]);

	sessions().updateDraft(draftKey, { sessionId: "B-session" });
	assert.equal(prefs().rightSlotKey, "B-session", "the identity flip rebinds");
	assert.equal(prefs().isRightCanvasOpen, true, "and the panel is still open");
	assert.deepEqual(
		prefs().rightSlotMemory,
		[["B-session", "canvas"]],
		"carried, not duplicated",
	);
	assert.equal(
		useCanvasStore.getState().conversations["B-session"]?.tabs.length,
		1,
		"draft canvas tabs carry over to the admitted session",
	);
	assert.equal(
		useCanvasStore.getState().conversations[draftKey],
		undefined,
		"old draft tab entry is removed after admission",
	);
});

/*
 * (R) THE ABANDON (agent review round 1, F1; UX round 1, U1). Clicking an
 * existing conversation while a New-chat draft is open moves the key exactly as
 * an admission does — `draft:<uuid>` -> `<sessionId>` — but it is NOT one: the
 * draft's pane must not travel, and the destination keeps its own answer.
 */
test("(R) leaving a draft for an existing conversation does not carry its pane", () => {
	reset();
	sessions().setActiveSession("R-OTHER");
	prefs().setRightCanvasOpen(true);
	assert.deepEqual(prefs().rightSlotMemory, [["R-OTHER", "canvas"]]);

	const draftKey = sessions().stageDraft();
	prefs().setRightCanvasOpen(true);
	assert.deepEqual(
		prefs().rightSlotMemory,
		[
			["R-OTHER", "canvas"],
			[draftKey, "canvas"],
		],
		"the draft's own entry lives under the draft key",
	);

	sessions().setActiveSession("R-OTHER");
	assert.equal(prefs().rightSlotKey, "R-OTHER");
	assert.equal(
		prefs().isRightCanvasOpen,
		true,
		"the destination keeps ITS OWN pane — no overwrite, no erasure",
	);
	assert.deepEqual(
		prefs().rightSlotMemory,
		[
			["R-OTHER", "canvas"],
			[draftKey, "canvas"],
		],
		"both entries stand exactly as they were",
	);
});

/*
 * (S) THE SAME ABANDON onto a destination that never opened a pane (U1's second
 * shape): it stays empty rather than inheriting the draft's canvas.
 */
test("(S) the same abandon leaves a conversation with no memory empty", () => {
	reset();
	sessions().setActiveSession("S-PLAIN");
	const draftKey = sessions().stageDraft();
	prefs().setRightCanvasOpen(true);
	assert.deepEqual(prefs().rightSlotMemory, [[draftKey, "canvas"]]);

	sessions().setActiveSession("S-PLAIN");
	assert.equal(prefs().rightSlotKey, "S-PLAIN");
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"nothing paints on the destination",
	);
	assert.deepEqual(
		prefs().rightSlotMemory,
		[[draftKey, "canvas"]],
		"the draft's entry still lives under its draft key",
	);
});

/*
 * (C) FAIL-ON-MAIN. The drawer is the one occupant that travels: opened over A's
 * canvas and closed over B it must give B its own answer (empty if B had none,
 * open if B had canvas), never leaking A's state.
 */
test("(C) a fleet drawer opened on one conversation and closed on another restores the LATTER's state", () => {
	reset();
	sessions().setActiveSession("C-A");
	prefs().setRightCanvasOpen(true);
	sessions().setActiveSession("C-B");
	assert.equal(prefs().isRightCanvasOpen, false, "B has no canvas open");
	sessions().setActiveSession("C-A");
	assert.equal(prefs().isRightCanvasOpen, true, "A's canvas is back");

	prefs().setAskDrawerOpen(true, "fleet");
	assert.equal(prefs().isAskDrawerOpen, true);
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"the drawer holds the one slot",
	);
	assert.equal(
		prefs().askDrawerEvictedPane,
		null,
		"bound mode records no borrow: the memory is the record",
	);

	sessions().setActiveSession("C-B");
	assert.equal(prefs().isAskDrawerOpen, true, "the drawer follows the user");
	assert.equal(prefs().isRightCanvasOpen, false, "B has no canvas under it");

	prefs().setAskDrawerOpen(false, "fleet");
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"closing over B restores B's empty state, never A's canvas",
	);

	// And when B DOES have a remembered canvas, closing over B restores B's canvas.
	prefs().setRightCanvasOpen(true);
	sessions().setActiveSession("C-A");
	prefs().setAskDrawerOpen(true, "fleet");
	sessions().setActiveSession("C-B");
	prefs().setAskDrawerOpen(false, "fleet");
	assert.equal(
		prefs().isRightCanvasOpen,
		true,
		"closing gives B the canvas B remembered",
	);
});

/*
 * (D) ASKS PRECEDENCE. The drawer borrows over the remembered panel, writes no
 * memory of its own, and gives the memory back on close.
 */
test("(D) the asks drawer borrows the slot over a remembered panel and never writes the memory", () => {
	reset();
	sessions().setActiveSession("D-A");
	prefs().setRightCanvasOpen(true);
	prefs().setAskDrawerOpen(true, "session");
	assert.equal(prefs().isRightCanvasOpen, false);
	assert.deepEqual(
		prefs().rightSlotMemory,
		[["D-A", "canvas"]],
		"the drawer is not memory",
	);
	prefs().setAskDrawerOpen(false, "session");
	assert.equal(
		prefs().isRightCanvasOpen,
		true,
		"the close restores the canvas",
	);
	assert.deepEqual(prefs().rightSlotMemory, [["D-A", "canvas"]]);
});

/*
 * (D2) THE PRESSED CLOSE (#1079). Same drawer, same slot, different request: the
 * lit item (and its chord) asks for an EMPTY slot, so the pane the drawer
 * borrowed is not handed back and the conversation is left remembering nothing.
 */
test("(D2) the pressed close empties the slot: the entry goes and the pane does not return", () => {
	reset();
	sessions().setActiveSession("D2-A");
	prefs().setRightCanvasOpen(true);
	assert.deepEqual(prefs().rightSlotMemory, [["D2-A", "canvas"]]);
	prefs().setAskDrawerOpen(true, "session");
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"the drawer holds the one slot",
	);
	prefs().setAskDrawerOpen(false, "session", { dismissSlot: true });
	assert.equal(prefs().isAskDrawerOpen, false);
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"the displaced canvas does NOT come back - the press asked for an empty slot",
	);
	assert.deepEqual(
		prefs().rightSlotMemory,
		[],
		"closed is the ABSENCE of an entry, so nothing is remembered for this conversation",
	);
	assert.equal(
		resolveDrawnRightSlotPane(prefs()),
		null,
		"and the slot is drawn as empty",
	);
	/* The conversation's own memory decides on the way back: switch away and return. */
	sessions().setActiveSession("D2-B");
	sessions().setActiveSession("D2-A");
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"switching away and back shows no panel",
	);
	/* The ENTRY, not the pane, is what went: a later open still writes normally. */
	prefs().setRightCanvasOpen(true);
	assert.deepEqual(prefs().rightSlotMemory, [["D2-A", "canvas"]]);
});

/*
 * (D3) UNBOUND, the same press drops the per-run borrow record rather than
 * restoring it - the sibling of (K), where the withdrawing close gives the pane
 * back.
 */
test("(D3) unbound, the pressed close drops askDrawerEvictedPane instead of restoring it", () => {
	reset();
	prefs().setRightCanvasOpen(true);
	prefs().setAskDrawerOpen(true, "session");
	assert.equal(
		prefs().askDrawerEvictedPane,
		"isRightCanvasOpen",
		"unbound keeps the per-run borrow record",
	);
	prefs().setAskDrawerOpen(false, "session", { dismissSlot: true });
	assert.equal(prefs().isAskDrawerOpen, false);
	assert.equal(
		prefs().askDrawerEvictedPane,
		null,
		"the record is dropped, not given back",
	);
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"and the canvas it displaced does not return",
	);
	assert.deepEqual(prefs().rightSlotMemory, [], "unbound writes no memory");
});

/*
 * (D4) THE PRESSED CLOSE SPENDS A PENDING LEGACY SEED (#1079, agent review round 1 R2).
 */
test("(D4) the pressed close spends a pending legacy seed instead of planting it one hop later", () => {
	/* The finding's own repro: a bind that named no conversation. */
	reset({ rightSlotKey: null, rightSlotLegacySeed: "canvas" });
	prefs().setAskDrawerOpen(true, "fleet");
	prefs().setAskDrawerOpen(false, "fleet", { dismissSlot: true });
	assert.equal(
		prefs().rightSlotLegacySeed,
		null,
		"the press spent the held seed: it was waiting for exactly this slot",
	);
	prefs().bindRightSlotKey("RV-A");
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"so the first conversation inherits no pane",
	);
	assert.deepEqual(prefs().rightSlotMemory, [], "and remembers nothing");

	/* The other shape: never bound at all, so the key is still `undefined`. */
	reset({ rightSlotLegacySeed: "canvas" });
	prefs().setAskDrawerOpen(true, "session");
	prefs().setAskDrawerOpen(false, "session", { dismissSlot: true });
	prefs().bindRightSlotKey("RV-B");
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"an unbound press spends it too, or the same pane arrives a hop later",
	);
	assert.deepEqual(prefs().rightSlotMemory, []);

	/* A withdrawal still leaves the seed to do its work. */
	reset({ rightSlotLegacySeed: "canvas" });
	prefs().setAskDrawerOpen(true, "session");
	prefs().setAskDrawerOpen(false, "session");
	prefs().bindRightSlotKey("RV-C");
	assert.equal(
		prefs().isRightCanvasOpen,
		true,
		"a withdrawal leaves the seed to do its work",
	);
	assert.deepEqual(prefs().rightSlotMemory, [["RV-C", "canvas"]]);
});

/*
 * (E) PERSISTENCE. The round trip in parts: the write filter, the migration chain,
 * the cap, and the sanitiser a hydrated blob must pass.
 */
test("(E) the memory persists without drafts, migrates from the global flags, and hydrates sanitised", () => {
	// The cap: newest last, oldest dropped, one entry per key.
	let grown = EMPTY_RIGHT_SLOT_MEMORY;
	for (let i = 0; i <= RIGHT_SLOT_MEMORY_CAP; i += 1)
		grown = memoryPut(grown, `s-${i}`, "canvas");
	assert.equal(grown.length, RIGHT_SLOT_MEMORY_CAP);
	assert.equal(grown[0][0], "s-1", "the oldest entry is the one evicted");
	assert.equal(grown[grown.length - 1][0], `s-${RIGHT_SLOT_MEMORY_CAP}`);

	// The write filter: flags and bind key out, drafts out, the memory and the seed in.
	const persisted = persistedUiPreferences({
		...prefs(),
		rightSlotKey: "s-1",
		rightSlotMemory: [
			["draft:abc", "canvas"],
			["s-1", "canvas"],
		],
	});
	assert.deepEqual(
		persisted.rightSlotMemory,
		[["s-1", "canvas"]],
		"a draft is a launch's own row and does not go to disk",
	);
	for (const key of [
		"isRightCanvasOpen",
		"isCanvasOpen",
		"isRunPanelOpen",
		"isBrowserPaneOpen",
		"isConsolePaneOpen",
		"rightSlotKey",
		"askDrawerEvictedPane",
		"askDrawerScope",
		"isAskDrawerOpen",
		"rightSlotRoute",
		"runPanelReveal",
		"consoleOpenIntent",
	])
		assert.equal(key in persisted, false, `${key} must not be persisted`);
	assert.equal("rightSlotMemory" in persisted, true);
	assert.equal("rightSlotLegacySeed" in persisted, true);

	// The migration chain: a v1 blob's flags become the one-shot seed and go.
	const migrated = migrateUiPreferences(
		{
			isCanvasOpen: true,
			isRunPanelOpen: false,
			isBrowserPaneOpen: false,
			isConsolePaneOpen: false,
			chatMeasureWidth: 720,
			rightSlotWidth: 700,
			themeName: "dracula",
		},
		1,
	);
	assert.equal(migrated.rightSlotLegacySeed, "canvas");
	assert.equal(migrated.rightSlotWidth, 700);
	for (const key of [
		"isCanvasOpen",
		"isRunPanelOpen",
		"isBrowserPaneOpen",
		"isConsolePaneOpen",
		"chatMeasureWidth",
	])
		assert.equal(key in migrated, false, `${key} must not survive the chain`);

	// Retired RunPanel flag drops cleanly on v2 -> current migration (Overview Card owns run details).
	const fromV2Run = migrateUiPreferences(
		{ isRunPanelOpen: true, themeName: "dark" },
		2,
	);
	assert.equal(fromV2Run.rightSlotLegacySeed, undefined);
	assert.equal("isRunPanelOpen" in fromV2Run, false);

	// Legacy browser/console/code flags normalize to the unified `"canvas"` seed.
	const fromV2Browser = migrateUiPreferences(
		{ isBrowserPaneOpen: true, themeName: "dark" },
		2,
	);
	assert.equal(fromV2Browser.rightSlotLegacySeed, "canvas");
	assert.equal("isBrowserPaneOpen" in fromV2Browser, false);

	// Idempotent at current version.
	assert.deepEqual(
		migrateUiPreferences(migrated, UI_PREFERENCES_VERSION),
		migrated,
	);

	// The v0 fold still runs (the chain did not lose its first step).
	const folded = migrateUiPreferences(
		{ canvasWidth: 900, runPanelWidth: 320, themeName: "dark" },
		0,
	);
	assert.equal(folded.rightSlotWidth, 900);
	assert.equal("canvasWidth" in folded, false);

	// Hydration sanitizes legacy entries (`browser|console|code` -> `canvas`), drops `run` & `draft:`.
	reset();
	const hydrated = mergePersistedUiPreferences(
		{
			...migrated,
			rightSlotMemory: [
				["a", "run"],
				["draft:x", "canvas"],
				["a", "console"],
				["d", "run"],
				42,
				[],
				["c"],
				["b", "not-a-pane"],
			],
		},
		prefs(),
	);
	assert.deepEqual(hydrated.rightSlotMemory, [["a", "canvas"]]);
	assert.equal(hydrated.rightSlotLegacySeed, "canvas");
	assert.equal(hydrated.rightSlotKey, undefined, "the bind is not restored");
	assert.equal(
		hydrated.isRightCanvasOpen,
		false,
		"a flag in the blob is refused",
	);

	// Hostile / retired seeds drop; legacy canvas-family seeds normalize to `"canvas"`.
	const hostileSeed = mergePersistedUiPreferences(
		{ rightSlotLegacySeed: "bogus" },
		prefs(),
	);
	assert.equal(hostileSeed.rightSlotLegacySeed, null);
	const retiredRunSeed = mergePersistedUiPreferences(
		{ rightSlotLegacySeed: "run" },
		prefs(),
	);
	assert.equal(retiredRunSeed.rightSlotLegacySeed, null);
	const legacyConsoleSeed = mergePersistedUiPreferences(
		{ rightSlotLegacySeed: "console" },
		prefs(),
	);
	assert.equal(
		legacyConsoleSeed.rightSlotLegacySeed,
		"canvas",
		"legacy console seed normalizes to unified canvas",
	);
	assert.equal(normalizeMemoryPane("browser"), "canvas");
	assert.equal(normalizeMemoryPane("code"), "canvas");
	assert.equal(normalizeMemoryPane("run"), null);
});

test("(E2) a partial state without a memory persists an empty one rather than throwing (#906 CI)", () => {
	const persisted = persistedUiPreferences({
		profileRecents: { agent: ["coder"], team: [] },
		runPanelReveal: { section: "todos" },
		consoleOpenIntent: "abc",
	});
	assert.equal("runPanelReveal" in persisted, false);
	assert.equal("consoleOpenIntent" in persisted, false);
	assert.deepEqual(persisted.rightSlotMemory, []);
});

/*
 * (F) THE SEED. Applied once, on a session with no entry, never on a draft, and
 * held across a bind with no conversation.
 */
test("(F) the legacy seed lands once, on a session, and never on a draft", () => {
	reset({ rightSlotLegacySeed: "canvas" });
	prefs().bindRightSlotKey("draft:f-1");
	assert.equal(
		prefs().rightSlotLegacySeed,
		null,
		"a draft drops the seed rather than planting it",
	);
	assert.equal(prefs().isRightCanvasOpen, false);
	assert.deepEqual(prefs().rightSlotMemory, []);

	reset({ rightSlotLegacySeed: "canvas" });
	prefs().bindRightSlotKey(null);
	assert.equal(
		prefs().rightSlotLegacySeed,
		"canvas",
		"no conversation holds the seed",
	);
	assert.equal(prefs().isRightCanvasOpen, false);

	prefs().bindRightSlotKey("f-2");
	assert.equal(
		prefs().isRightCanvasOpen,
		true,
		"the session it lands on opens it",
	);
	assert.equal(prefs().rightSlotLegacySeed, null, "and the seed is spent");
	assert.deepEqual(prefs().rightSlotMemory, [["f-2", "canvas"]]);

	prefs().bindRightSlotKey("f-3");
	assert.equal(
		prefs().isRightCanvasOpen,
		false,
		"the next conversation inherits nothing",
	);

	// A session that already has an entry keeps its own answer.
	reset({
		rightSlotLegacySeed: "canvas",
		rightSlotMemory: [["f-4", "canvas"]],
	});
	prefs().bindRightSlotKey("f-4");
	assert.equal(prefs().isRightCanvasOpen, true);
	assert.equal(prefs().rightSlotLegacySeed, "canvas");

	// A hostile seed plants nothing.
	reset();
	const hostile = mergePersistedUiPreferences(
		{ rightSlotLegacySeed: "bogus" },
		prefs(),
	);
	useUiPreferencesStore.setState({
		rightSlotLegacySeed: hostile.rightSlotLegacySeed,
	});
	prefs().bindRightSlotKey("f-5");
	assert.equal(prefs().isRightCanvasOpen, false);
	assert.deepEqual(prefs().rightSlotMemory, [], "nothing was planted");

	// A legacy console seed normalizes to canvas and plants cleanly.
	reset();
	const real = mergePersistedUiPreferences(
		{ rightSlotLegacySeed: "console" },
		prefs(),
	);
	useUiPreferencesStore.setState({
		rightSlotLegacySeed: real.rightSlotLegacySeed,
	});
	prefs().bindRightSlotKey("f-6");
	assert.equal(
		prefs().isRightCanvasOpen,
		true,
		"a normalized legacy seed applies",
	);
	assert.deepEqual(prefs().rightSlotMemory, [["f-6", "canvas"]]);
});

/*
 * (G) PRUNING. A deleted conversation and a settled archive lose their entry; an
 * optimistic (unanswered) archive does not, and a refused one leaves the memory
 * alone.
 */
test("(G) a forgotten key loses its memory, an unanswered archive does not, a settled one does", () => {
	reset();
	sessions().setActiveSession("G-A");
	prefs().setRightCanvasOpen(true);
	sessions().setActiveSession("G-B");
	prefs().setRightCanvasOpen(true);
	sessions().setActiveSession("G-C");
	prefs().setRightCanvasOpen(true);
	assert.equal(prefs().rightSlotMemory.length, 3);

	useCanonicalSessionsStore.setState({
		archiveFacts: { "G-C": { archived: true, answered: false, at: 1 } },
	});
	assert.equal(
		prefs().rightSlotMemory.some(([key]) => key === "G-C"),
		true,
		"an unanswered archive is a press, not a fact",
	);

	useCanonicalSessionsStore.setState({ forgotten: { "G-B": { at: 2 } } });
	assert.equal(
		prefs().rightSlotMemory.some(([key]) => key === "G-B"),
		false,
		"a deletion drops the entry",
	);

	useCanonicalSessionsStore.setState({
		archiveFacts: { "G-C": { archived: true, answered: true, at: 3 } },
	});
	assert.equal(
		prefs().rightSlotMemory.some(([key]) => key === "G-C"),
		false,
	);
	assert.equal(
		prefs().rightSlotMemory.some(([key]) => key === "G-A"),
		true,
		"an untouched conversation keeps its entry",
	);

	// A refused archive DELETES the fact, and the memory it was never asked about stays.
	useCanonicalSessionsStore.setState({
		archiveFacts: { "G-A": { archived: true, answered: false, at: 4 } },
	});
	useCanonicalSessionsStore.setState({ archiveFacts: {} });
	assert.equal(
		prefs().rightSlotMemory.some(([key]) => key === "G-A"),
		true,
		"a refusal leaves the conversation's memory standing",
	);

	// And the forgotten key does not restore: returning to it opens nothing.
	sessions().setActiveSession("G-B");
	assert.equal(prefs().isRightCanvasOpen, false);

	useCanonicalSessionsStore.setState({ forgotten: {}, archiveFacts: {} });
});

/*
 * (H) A PROGRAMMATIC WRITER. `setActiveSession` then an open writes the NAMED
 * conversation and nothing else.
 */
test("(H) setActiveSession then an open writes only the conversation named", () => {
	reset();
	sessions().setActiveSession("H-A");
	prefs().setRightCanvasOpen(true);
	sessions().setActiveSession("H-B");
	prefs().setRightCanvasOpen(true);
	assert.deepEqual(prefs().rightSlotMemory, [
		["H-A", "canvas"],
		["H-B", "canvas"],
	]);
	assert.equal(prefs().isRightCanvasOpen, true);
});

/*
 * (I) A REMEMBERED CANVAS DRAWS ON A CHAT ROUTE AND NOT ON A NON-CHAT ROUTE.
 */
test("(I) a remembered right canvas draws on a chat route at the 50% split default", () => {
	reset();
	sessions().setActiveSession("I-A");
	prefs().setRightCanvasOpen(true);
	sessions().setActiveSession("I-B");
	assert.equal(prefs().isRightCanvasOpen, false, "B never opened it");
	sessions().setActiveSession("I-A");
	assert.equal(prefs().isRightCanvasOpen, true, "and A's is remembered");

	useUiPreferencesStore.setState({
		rightSlotRoute: { mounted: false, session: false },
	});
	assert.equal(resolveDrawnRightSlotPane(prefs()), null);
	assert.equal(resolveRightSlotWidth(1400, prefs()), 0);

	useUiPreferencesStore.setState({
		rightSlotRoute: { mounted: true, session: true },
	});
	assert.equal(resolveDrawnRightSlotPane(prefs()), "canvas");
	assert.equal(resolveRightSlotWidth(1400, prefs()), 700);
});

/*
 * (J) ONE WIDTH (#677). The memory is per conversation and the width is not: a
 * switch does not resize the column.
 */
test("(J) the shared width is identical across a switch between two remembered conversations", () => {
	reset();
	useUiPreferencesStore.setState({
		rightSlotRoute: { mounted: true, session: true },
	});
	prefs().setRightSlotWidth(700);
	sessions().setActiveSession("J-A");
	prefs().setRightCanvasOpen(true);
	sessions().setActiveSession("J-B");
	prefs().setRightCanvasOpen(true);
	assert.equal(resolveRightSlotWidth(1400, prefs()), 700);
	sessions().setActiveSession("J-A");
	assert.equal(resolveRightSlotWidth(1400, prefs()), 700);
	assert.equal(resolveDrawnRightSlotPane(prefs()), "canvas");
	sessions().setActiveSession("J-B");
	assert.equal(resolveDrawnRightSlotPane(prefs()), "canvas");
	assert.equal(
		resolveRightSlotWidth(1400, prefs()),
		700,
		"one shared width across the switch",
	);
});

/*
 * (K) UNBOUND. Stories, the desktop rigs and the mini window bind nothing, so the
 * setter behaves as a direct boolean, including the drawer's borrow record.
 */
test("(K) unbound, the setters behave as global flags with per-run borrow", () => {
	reset();
	assert.equal(
		prefs().rightSlotKey,
		undefined,
		"this cell is the unbound store",
	);
	prefs().setRightCanvasOpen(true);
	assert.equal(prefs().isRightCanvasOpen, true);
	assert.deepEqual(prefs().rightSlotMemory, [], "unbound writes no memory");
	prefs().setAskDrawerOpen(true, "session");
	assert.equal(
		prefs().askDrawerEvictedPane,
		"isRightCanvasOpen",
		"unbound keeps the per-run borrow record",
	);
	prefs().setAskDrawerOpen(false, "session");
	assert.equal(prefs().isRightCanvasOpen, true, "and gives the pane back");
	assert.deepEqual(prefs().rightSlotMemory, []);
});

/*
 * The pure halves, driven directly so a failure names the rule rather than a
 * transition: these are what the store's writers and the follower's prune read.
 */
test("(P) the memory algebra: carry moves, remove retracts, project reflects ask overlay", () => {
	const base = [
		["x", "canvas"],
		["draft:y", "canvas"],
	];
	assert.deepEqual(memoryCarry(base, "draft:y", "y"), [
		["x", "canvas"],
		["y", "canvas"],
	]);
	assert.deepEqual(
		memoryCarry(base, "missing", "y"),
		base,
		"nothing to carry is not a change",
	);
	assert.deepEqual(memoryRemove(base, "x", "canvas"), [["draft:y", "canvas"]]);
	assert.deepEqual(
		memoryDismiss(base, "x"),
		[["draft:y", "canvas"]],
		"a dismissal drops the entry",
	);
	assert.equal(
		memoryDismiss(base, "missing"),
		base,
		"nothing to drop is not a change: the same array back, so the store skips the write",
	);
	assert.deepEqual(memoryProject(base, "x", false), {
		isRightCanvasOpen: true,
	});
	assert.deepEqual(memoryProject(base, "x", true), {
		isRightCanvasOpen: false,
	});
	assert.deepEqual(
		memoryProject(base, null, false),
		memoryProject(base, "nobody", false),
	);
	assert.deepEqual(memorySanitize("nonsense"), []);
	assert.deepEqual(
		memoryPruneKeys({ forgotten: { a: {} }, archiveFacts: {} }),
		new Set(["a"]),
	);
	assert.deepEqual(
		memoryPruneKeys({
			forgotten: {},
			archiveFacts: {
				b: { archived: true, answered: false },
				c: { archived: true, answered: true },
				d: { archived: false, answered: true },
			},
		}),
		new Set(["c"]),
	);
});

/*
 * The follower's two pure inputs, so a regression in the identity rule or the
 * admission carry is named here rather than diagnosed through a transition.
 */
test("(Q) the follower's key is the pane's identity, and only an admission carries", () => {
	assert.equal(
		rightSlotKeyForView({
			activeDraftKey: "draft:z",
			draftSessionId: undefined,
			activeSessionId: "old",
		}),
		"draft:z",
		"a fresh draft keys on itself, not on the conversation it was staged from",
	);
	assert.equal(
		rightSlotKeyForView({
			activeDraftKey: "draft:z",
			draftSessionId: "s-9",
			activeSessionId: "old",
		}),
		"s-9",
	);
	assert.equal(
		rightSlotKeyForView({
			activeDraftKey: null,
			draftSessionId: undefined,
			activeSessionId: "s-1",
		}),
		"s-1",
	);
	assert.equal(
		rightSlotKeyForView({
			activeDraftKey: null,
			draftSessionId: undefined,
			activeSessionId: null,
		}),
		null,
	);
	assert.equal(
		admittedFromFor("draft:z", "s-9", "s-9"),
		"draft:z",
		"the row's own session id is what makes the flip an admission",
	);
	assert.equal(
		admittedFromFor("draft:z", "s-9", undefined),
		undefined,
		"leaving a draft for a conversation is an ABANDON, not an admission",
	);
	assert.equal(
		admittedFromFor("draft:z", "s-9", "s-other"),
		undefined,
		"and the draft's id must be exactly the key being entered",
	);
	assert.equal(
		admittedFromFor("s-1", "s-2", undefined),
		undefined,
		"a switch is not an admission",
	);
	assert.equal(admittedFromFor("draft:z", "draft:w", undefined), undefined);
	assert.equal(admittedFromFor(null, "s-9", undefined), undefined);
});

/*
 * (L) REVEAL CODE REVIEW CLAIMS THE UNIFIED RIGHT CANVAS ON A CHAT ROUTE.
 */
test("(L) revealCodeReviewPane opens the unified right canvas on a chat route", () => {
	reset();
	useUiPreferencesStore.setState({
		rightSlotRoute: { mounted: false, session: false },
	});
	prefs().revealCodeReviewPane();
	assert.equal(
		resolveDrawnRightSlotPane(prefs()),
		null,
		"no chat surface, nothing drawn",
	);
	prefs().setRightSlotRoute({ mounted: true, session: true });
	assert.equal(resolveDrawnRightSlotPane(prefs()), "canvas");
	prefs().setRightSlotWidth(DEFAULT_RIGHT_SLOT_WIDTH);
	assert.equal(
		resolveRightSlotWidth(1400, prefs()),
		DEFAULT_RIGHT_SLOT_WIDTH,
		"and the drawn pane reserves the slot's dragged width",
	);
});
