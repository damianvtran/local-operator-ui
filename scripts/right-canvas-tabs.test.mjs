/**
 * Unified Right Open Canvas & Interchangeable Tabs (`redesign-spec.md` §4).
 *
 *     node --test scripts/right-canvas-tabs.test.mjs
 *
 * Verifies:
 * 1. `RightCanvasTab` discriminated union helpers & `useCanvasStore` actions:
 *    - idempotent open & dedupe (singleton + keyed tabs)
 *    - insert-after-active ordering
 *    - closing non-last tab selects adjacent tab (next, then prev)
 *    - closing background tab leaves active tab unchanged
 *    - closing the LAST tab automatically closes `isRightCanvasOpen = false`
 *    - `closeOtherCanvasTabs` and `closeCanvasTabsToRight`
 *    - `syncBrowserTabs` zero background-tab focus steal, `"browser:pending"`
 *      in-place promotion, and external tab closure
 * 2. 50% default split width math (`resolveRightCanvasWidth`) + tab floor
 *    clamping (`400px` vs `480px`) + `< 880px` narrow overlay trigger.
 * 3. Pointer-close width lock (`captureTabWidthLock`) + browser id extraction.
 * 4. Structural invariants on `RightCanvas`, `RightCanvasTabStrip`,
 *    `BrowserSurface`, `BrowserWorkspaceBody`, `ChatContent`, and `styles/index.css`:
 *    - At most ONE `<BrowserSurface chromeMode="canvas-integrated" />`, mounted
 *      strictly when `activeTab?.kind === "browser"`.
 *    - `ChatContent` does not subscribe to `useBrowserChrome` directly.
 *    - `RunPanel` / `RunDetailsPanel` retired and removed.
 *    - Embedded `BrowserSurface` uses `trackBrowserRouteRect` + `measureBrowserRouteRect`
 *      with native `--workspace-frame-radius` clipping (`WebContentsView.setBorderRadius`)
 *      and zero DOM padding moat in `BrowserWorkspaceBody`.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = resolve(import.meta.dirname, "..");
const read = (relPath) => readFileSync(resolve(ROOT, relPath), "utf8");

// In-memory storage for persisted Zustand stores (`canvas-store`, `ui-preferences-store`).
const persisted = new Map();
globalThis.localStorage = {
	getItem: (key) => persisted.get(key) ?? null,
	setItem: (key, value) => persisted.set(key, String(value)),
	removeItem: (key) => persisted.delete(key),
};

const bundle = await build({
	stdin: {
		contents: `
			export {
				CODE_REVIEW_CANVAS_TAB,
				CONSOLE_CANVAS_TAB,
				FILES_CANVAS_TAB,
				GOALS_CANVAS_TAB,
				VARIABLES_CANVAS_TAB,
				canvasSelectionRevision,
				createBrowserCanvasTab,
				createDocumentCanvasTab,
				createDraftSideCanvasTab,
				createProjectCanvasTab,
				createSideCanvasTab,
				createSubagentCanvasTab,
				insertOrActivateCanvasTab,
				reconcileBrowserTabs,
				registerCanvasTabRemovedHandler,
				removeCanvasTab,
				resolveActiveRightCanvasTab,
				rightCanvasTabFloor,
				subscribeCanvasSelection,
				useCanvasStore,
			} from "./src/renderer/src/shared/store/canvas-store";
			export {
				resolveRightCanvasWidth,
				useUiPreferencesStore,
			} from "./src/renderer/src/shared/store/ui-preferences-store";
			export {
				askPanePresentation,
				canvasDockWidth,
				canvasPaneMode,
			} from "./src/renderer/src/features/chat/chat-sidebar-layout";
			export {
				browserTabIdsFromCanvasTabs,
				browserTabsForCanvasSync,
				captureTabWidthLock,
			} from "./src/renderer/src/features/chat/components/canvas/right-canvas-strip-model";
		`,
		resolveDir: ROOT,
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	alias: {
		"@features": resolve(ROOT, "src/renderer/src/features"),
		"@shared": resolve(ROOT, "src/renderer/src/shared"),
	},
	logLevel: "silent",
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const {
	CODE_REVIEW_CANVAS_TAB,
	CONSOLE_CANVAS_TAB,
	FILES_CANVAS_TAB,
	GOALS_CANVAS_TAB,
	VARIABLES_CANVAS_TAB,
	canvasSelectionRevision,
	createBrowserCanvasTab,
	createDocumentCanvasTab,
	createDraftSideCanvasTab,
	createProjectCanvasTab,
	createSideCanvasTab,
	createSubagentCanvasTab,
	registerCanvasTabRemovedHandler,
	rightCanvasTabFloor,
	resolveActiveRightCanvasTab,
	subscribeCanvasSelection,
	useCanvasStore,
	resolveRightCanvasWidth,
	useUiPreferencesStore,
	askPanePresentation,
	canvasPaneMode,
	browserTabIdsFromCanvasTabs,
	browserTabsForCanvasSync,
	captureTabWidthLock,
} = mod;

function resetStores() {
	persisted.clear();
	useCanvasStore.setState({ conversations: {} });
	useUiPreferencesStore.setState({
		isRightCanvasOpen: false,
		rightSlotWidth: 0,
		rightSlotKey: "conv-1",
		rightSlotMemory: [],
		rightSlotRoute: { mounted: true, session: true },
	});
}

test("openCanvasTab dedupes, inserts after active tab, and opens isRightCanvasOpen", () => {
	resetStores();
	const conv = "conv-1";
	const store = useCanvasStore.getState();

	store.openCanvasTab(conv, FILES_CANVAS_TAB);
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, true);
	assert.deepEqual(
		useCanvasStore.getState().conversations[conv].tabs.map((t) => t.id),
		["files"],
	);
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"files",
	);

	// Insert Console after Files, then Document after Console.
	store.openCanvasTab(conv, CONSOLE_CANVAS_TAB);
	store.openCanvasTab(conv, createDocumentCanvasTab("/tmp/a.md", "a.md"));
	assert.deepEqual(
		useCanvasStore.getState().conversations[conv].tabs.map((t) => t.id),
		["files", "console", "doc:/tmp/a.md"],
	);

	// Activate Files, then open Code Review -> inserts right after active ("files").
	store.activateCanvasTab(conv, "files");
	store.openCanvasTab(conv, CODE_REVIEW_CANVAS_TAB);
	assert.deepEqual(
		useCanvasStore.getState().conversations[conv].tabs.map((t) => t.id),
		["files", "code-review", "console", "doc:/tmp/a.md"],
	);
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"code-review",
	);

	// Re-opening an already open tab is idempotent and focuses it without duplicating.
	store.openCanvasTab(conv, createDocumentCanvasTab("/tmp/a.md", "a.md"));
	assert.deepEqual(
		useCanvasStore.getState().conversations[conv].tabs.map((t) => t.id),
		["files", "code-review", "console", "doc:/tmp/a.md"],
	);
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"doc:/tmp/a.md",
	);
});

test("closeCanvasTab selects adjacent neighbor and closes isRightCanvasOpen on last tab", () => {
	resetStores();
	const conv = "conv-1";
	const store = useCanvasStore.getState();

	store.openCanvasTab(conv, FILES_CANVAS_TAB);
	store.openCanvasTab(conv, CONSOLE_CANVAS_TAB);
	store.openCanvasTab(conv, VARIABLES_CANVAS_TAB);
	store.openCanvasTab(conv, GOALS_CANVAS_TAB);
	// Order: files, console, variables, goals (active = goals)

	// Closing a background tab preserves active tab.
	store.closeCanvasTab(conv, "files");
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"goals",
	);
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, true);

	// Closing rightmost active tab ("goals") selects preceding neighbor ("variables").
	store.closeCanvasTab(conv, "goals");
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"variables",
	);

	// Activate leftmost ("console") and close it -> selects following neighbor ("variables").
	store.activateCanvasTab(conv, "console");
	store.closeCanvasTab(conv, "console");
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"variables",
	);
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, true);

	// Closing the LAST remaining tab automatically hides the Right Canvas.
	store.closeCanvasTab(conv, "variables");
	assert.deepEqual(useCanvasStore.getState().conversations[conv].tabs, []);
	assert.equal(useCanvasStore.getState().conversations[conv].activeTabId, null);
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, false);
});

test("closeOtherCanvasTabs and closeCanvasTabsToRight remove only targeted tabs", () => {
	resetStores();
	const conv = "conv-1";
	const store = useCanvasStore.getState();

	store.openCanvasTab(conv, FILES_CANVAS_TAB);
	store.openCanvasTab(conv, CONSOLE_CANVAS_TAB);
	store.openCanvasTab(conv, createProjectCanvasTab("proj-1", "Alpha"));
	store.openCanvasTab(conv, createSubagentCanvasTab("child-1", "Researcher"));
	// Order: files, console, project:proj-1, subagent:child-1

	store.closeCanvasTabsToRight(conv, "console");
	assert.deepEqual(
		useCanvasStore.getState().conversations[conv].tabs.map((t) => t.id),
		["files", "console"],
	);
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"console",
	);

	store.openCanvasTab(conv, CODE_REVIEW_CANVAS_TAB);
	store.closeOtherCanvasTabs(conv, "files");
	assert.deepEqual(
		useCanvasStore.getState().conversations[conv].tabs.map((t) => t.id),
		["files"],
	);
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"files",
	);
});

test("syncBrowserTabs never steals focus on background agent tabs and promotes browser:pending in-place", () => {
	resetStores();
	const conv = "conv-1";
	const store = useCanvasStore.getState();

	// User is viewing Files tab; agent opens a background browser tab 42.
	store.openCanvasTab(conv, FILES_CANVAS_TAB);
	store.syncBrowserTabs(
		conv,
		[{ tabId: 42, title: "Docs", url: "https://example.com" }],
		42,
	);
	const afterBgOpen = useCanvasStore.getState().conversations[conv];
	assert.deepEqual(
		afterBgOpen.tabs.map((t) => t.id),
		["files", "browser:42"],
	);
	assert.equal(
		afterBgOpen.activeTabId,
		"files",
		"background browser tab open must NEVER steal focus from active non-browser tab",
	);

	// User opens browser:pending placeholder, then browser creates tab 99 -> promotes in-place.
	store.openCanvasTab(conv, createBrowserCanvasTab(null));
	assert.equal(
		useCanvasStore.getState().conversations[conv].activeTabId,
		"browser:pending",
	);
	store.syncBrowserTabs(
		conv,
		[
			{ tabId: 42, title: "Docs", url: "https://example.com" },
			{ tabId: 99, title: "New Tab", url: "about:blank" },
		],
		99,
	);
	const afterPromote = useCanvasStore.getState().conversations[conv];
	assert.equal(
		afterPromote.tabs.some((t) => t.id === "browser:pending"),
		false,
		"browser:pending should upgrade in-place to browser:99",
	);
	assert.equal(afterPromote.activeTabId, "browser:99");
});

test("a pending Ask browser receipt never falls back to another tab or persists by id", () => {
	resetStores();
	const conv = "conv-1";
	const store = useCanvasStore.getState();
	const state = () => useCanvasStore.getState().conversations[conv];
	const handoff = {
		proof: {
			surface: "ui:7",
			origin: "https://fixture.test",
			key: "a".repeat(64),
		},
		isEligible: () => true,
		controller: new AbortController(),
	};
	const target = createBrowserCanvasTab(7);
	store.openCanvasTab(conv, createBrowserCanvasTab(8));
	store.openCanvasTab(conv, target);
	store.openCanvasTab(conv, { ...target, browserHandoff: handoff });
	assert.equal(
		resolveActiveRightCanvasTab(state()).browserHandoff,
		handoff,
		"a pre-existing synced row acquires the guard",
	);
	assert.equal(
		JSON.stringify([...persisted.values()]).includes(handoff.proof.key),
		false,
	);
	store.syncBrowserTabs(conv, [{ tabId: 8 }], 8);
	assert.equal(
		state().activeTabId,
		target.id,
		"native disappearance does not select the decoy",
	);
	assert.deepEqual(
		browserTabIdsFromCanvasTabs(state().tabs),
		[8],
		"a guarded entry cannot close an id-only replacement",
	);
	store.settleBrowserHandoff(conv, target.id, { ...handoff }, true);
	assert.equal(
		resolveActiveRightCanvasTab(state()).browserHandoff,
		handoff,
		"an older receipt cannot clear this one",
	);
	store.settleBrowserHandoff(conv, target.id, handoff, false, true);
	assert.equal(handoff.controller.signal.aborted, true);
	assert.equal(state().activeTabId, null);
	assert.ok(!state().tabs.some((tab) => tab.id === target.id));
	assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, false);
	assert.ok(!JSON.stringify([...persisted.values()]).includes(target.id));

	for (const close of [
		store.closeOtherCanvasTabs,
		store.closeCanvasTabsToRight,
	]) {
		store.openCanvasTab(conv, createBrowserCanvasTab(8));
		const pending = { ...handoff, controller: new AbortController() };
		store.openCanvasTab(conv, { ...target, browserHandoff: pending });
		store.openCanvasTab(conv, createBrowserCanvasTab(9), { openCanvas: false });
		store.activateCanvasTab(conv, target.id);
		close(conv, "browser:8");
		assert.equal(pending.controller.signal.aborted, true);
		assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, false);
		assert.equal(state().activeTabId, null);
		assert.deepEqual(
			state().tabs.map((tab) => tab.id),
			["browser:8"],
		);
	}

	const retry = { ...handoff, controller: new AbortController() };
	store.openCanvasTab(conv, { ...target, browserHandoff: retry });
	store.settleBrowserHandoff(conv, target.id, handoff, true);
	assert.equal(resolveActiveRightCanvasTab(state()).browserHandoff, retry);
	store.settleBrowserHandoff(conv, target.id, retry, true);
	assert.equal(resolveActiveRightCanvasTab(state()).browserHandoff, undefined);
	store.syncBrowserTabs(conv, [{ tabId: 8 }], 8);
	assert.equal(
		state().activeTabId,
		"browser:8",
		"normal Canvas close behavior resumes after a completed reveal",
	);
});

test("guarded Browser and side drafts coexist without implicit selection or duplicate cleanup", async (t) => {
	const cleanupCalls = [];
	const ids = (tabs) => tabs.map((tab) => tab.id);
	registerCanvasTabRemovedHandler((tabs) => cleanupCalls.push(ids(tabs)));
	t.after(() => registerCanvasTabRemovedHandler(() => {}));

	for (const close of ["closeOtherCanvasTabs", "closeCanvasTabsToRight"]) {
		resetStores();
		cleanupCalls.length = 0;
		const conv = "conv-1";
		const store = useCanvasStore.getState();
		const state = () => useCanvasStore.getState().conversations[conv];
		const savedState = (blob = persisted.get("canvas-store")) =>
			JSON.parse(blob).state.conversations[conv];
		const neighbor = createBrowserCanvasTab(8);
		const promote = createDraftSideCanvasTab(conv, "promote");
		const keep = createDraftSideCanvasTab(conv, "keep");
		const prune = createDraftSideCanvasTab(conv, "prune");
		const controller = new AbortController();
		const handoff = { controller };
		const guarded = { ...createBrowserCanvasTab(7), browserHandoff: handoff };
		const background = { openCanvas: false, preserveActive: true };
		for (const tab of [neighbor, promote, keep, guarded])
			store.openCanvasTab(conv, tab);
		store.openCanvasTab(conv, prune, background);
		const pendingDiskState = persisted.get("canvas-store");
		const saved = savedState(pendingDiskState);
		assert.deepEqual(ids(saved.tabs), [neighbor.id]);
		assert.equal(saved.activeTabId, null);

		const revision = canvasSelectionRevision();
		const live = createSideCanvasTab("live", conv, null);
		store.replaceCanvasTab(conv, promote.id, live, background);
		assert.deepEqual(ids(state().tabs), [
			neighbor.id,
			live.id,
			keep.id,
			guarded.id,
			prune.id,
		]);
		assert.equal(state().activeTabId, guarded.id);
		assert.equal(canvasSelectionRevision(), revision);
		assert.equal(controller.signal.aborted, false);

		// The mounted Ask settles synchronously on abort. In this same
		// conversation, only a selection abort leaves the open Canvas alone.
		let selectedAtAbort;
		const settleOnAbort = () => {
			selectedAtAbort = state().activeTabId;
			store.settleBrowserHandoff(
				conv,
				guarded.id,
				handoff,
				false,
				useUiPreferencesStore.getState().isRightCanvasOpen &&
					controller.signal.reason !== "selection",
			);
		};
		const unsubscribe = subscribeCanvasSelection((id) => {
			if (id === conv) controller.abort("selection");
		});
		controller.signal.addEventListener("abort", settleOnAbort, { once: true });
		try {
			store[close](conv, keep.id);
		} finally {
			unsubscribe();
			controller.signal.removeEventListener("abort", settleOnAbort);
		}
		assert.equal(selectedAtAbort, guarded.id);
		assert.equal(canvasSelectionRevision(), revision + 1);
		assert.equal(savedState().activeTabId, null);
		const closeOthers = close === "closeOtherCanvasTabs";
		assert.deepEqual(cleanupCalls, [
			closeOthers ? [neighbor.id, live.id, prune.id] : [prune.id],
		]);

		const keptLive = createSideCanvasTab("kept", conv, null);
		store.replaceCanvasTab(conv, keep.id, keptLive, background);
		store.replaceCanvasTab(
			conv,
			prune.id,
			createSideCanvasTab("late", conv, null),
			background,
		);
		assert.deepEqual(
			ids(state().tabs),
			closeOthers ? [keptLive.id] : [neighbor.id, live.id, keptLive.id],
		);
		assert.equal(state().activeTabId, null);
		assert.equal(resolveActiveRightCanvasTab(state()), null);
		assert.equal(useUiPreferencesStore.getState().isRightCanvasOpen, false);

		persisted.set("canvas-store", pendingDiskState);
		await useCanvasStore.persist.rehydrate();
		store.syncBrowserTabs(conv, [{ tabId: 8 }], 8);
		assert.equal(state().activeTabId, null);
		assert.equal(resolveActiveRightCanvasTab(state()), null);
	}
});

test("resolveRightCanvasWidth implements 50% default split and tab-kind floors", () => {
	assert.equal(rightCanvasTabFloor(createBrowserCanvasTab(1)), 480);
	assert.equal(rightCanvasTabFloor(CONSOLE_CANVAS_TAB), 480);
	assert.equal(rightCanvasTabFloor(FILES_CANVAS_TAB), 400);
	assert.equal(
		rightCanvasTabFloor(createSubagentCanvasTab("c1", "Worker")),
		400,
	);
	assert.equal(rightCanvasTabFloor(createProjectCanvasTab("p1", "Proj")), 400);

	// Default split (rightSlotWidth === 0) = Math.floor(rowWidth / 2) clamped to [tabFloor, canvasDockWidth].
	assert.equal(
		resolveRightCanvasWidth({
			rowWidth: 1400,
			rightSlotWidth: 0,
			tabFloor: 400,
		}),
		700,
	);
	assert.equal(
		resolveRightCanvasWidth({
			rowWidth: 1400,
			rightSlotWidth: 0,
			tabFloor: 480,
		}),
		700,
	);
	// Narrower docked row (900px): 50% is 450px, dock cap is 900 - 480 = 420px.
	assert.equal(
		resolveRightCanvasWidth({
			rowWidth: 900,
			rightSlotWidth: 0,
			tabFloor: 400,
		}),
		420,
	);
	// Ultra-wide row (2800px): 50% is 1400px, capped at RIGHT_SLOT_MAX_PX (1200).
	assert.equal(
		resolveRightCanvasWidth({
			rowWidth: 2800,
			rightSlotWidth: 0,
			tabFloor: 400,
		}),
		1200,
	);
	// Explicit dragged width overrides 50% default while respecting floor & dock ceiling.
	assert.equal(
		resolveRightCanvasWidth({
			rowWidth: 1400,
			rightSlotWidth: 420,
			tabFloor: 480,
		}),
		480,
	);
	// Narrow overlay breakpoint (< 880px).
	assert.equal(canvasPaneMode(879), "overlay");
	assert.equal(canvasPaneMode(880), "docked");
});

test("pointer-close width lock captures positive tab widths and extracts browser ids", () => {
	const elements = new Map([
		["files", { getBoundingClientRect: () => ({ width: 112.4 }) }],
		["browser:7", { getBoundingClientRect: () => ({ width: 164.6 }) }],
		["zero", { getBoundingClientRect: () => ({ width: 0 }) }],
	]);
	assert.deepEqual(captureTabWidthLock(elements), {
		files: 112,
		"browser:7": 165,
	});

	assert.deepEqual(
		browserTabIdsFromCanvasTabs([
			FILES_CANVAS_TAB,
			createBrowserCanvasTab(7, "Tab 7"),
			createBrowserCanvasTab(null),
			createBrowserCanvasTab(12, "Tab 12"),
		]),
		[7, 12],
	);

	assert.equal(
		resolveActiveRightCanvasTab({
			tabs: [FILES_CANVAS_TAB, CONSOLE_CANVAS_TAB],
			activeTabId: "missing",
		})?.id,
		"files",
	);
});

test("structural invariants: single integrated BrowserSurface mount, memo isolation, retired RunPanel, and corner inset", () => {
	const rightCanvasSrc = read(
		"src/renderer/src/features/chat/components/canvas/right-canvas.tsx",
	);
	const stripSrc = read(
		"src/renderer/src/features/chat/components/canvas/right-canvas-tab-strip.tsx",
	);
	const chatContentSrc = read(
		"src/renderer/src/features/chat/components/chat-content.tsx",
	);
	const browserSurfaceSrc = read(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	const browserWorkspaceSrc = read(
		"src/renderer/src/features/browser/components/browser-workspace.tsx",
	);
	const cssSrc = read("src/renderer/src/styles/index.css");

	// Single integrated BrowserSurface mounted strictly when activeTab?.kind === "browser".
	const codeWithoutComments = rightCanvasSrc
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/\/\/.*$/gm, "");
	const surfaceMounts = codeWithoutComments.match(/<BrowserSurface\b/g) ?? [];
	assert.equal(surfaceMounts.length, 1);
	assert.match(rightCanvasSrc, /chromeMode="canvas-integrated"/);
	assert.match(rightCanvasSrc, /activeTab\?\.kind === "browser"/);

	// Re-render isolation: ChatContent must not subscribe directly to useBrowserChrome.
	assert.doesNotMatch(chatContentSrc, /useBrowserChrome/);
	assert.match(rightCanvasSrc, /export const RightCanvas[\s\S]*?memo\(/);
	assert.match(stripSrc, /export const RightCanvasTabStrip[\s\S]*?memo\(/);

	// Pointer-close width lock wired in RightCanvasTabStrip.
	assert.match(stripSrc, /captureTabWidthLock/);
	assert.match(stripSrc, /onPointerLeave=\{handleStripPointerLeave\}/);
	assert.match(stripSrc, /onPointerDown=\{handleClosePointerDown\}/);

	// Hover-close mask-image CSS rules present for both LTR and RTL.
	assert.match(cssSrc, /\[data-right-canvas-tab-label\]/);
	assert.match(cssSrc, /:dir\(rtl\)[\s\S]*?\[data-right-canvas-tab-label\]/);

	// Step 0 WebContentsView native borderRadius & position-tracking invariant.
	assert.match(browserSurfaceSrc, /trackBrowserRouteRect/);
	assert.match(browserSurfaceSrc, /measureBrowserRouteRect/);
	assert.match(browserSurfaceSrc, /--workspace-frame-radius/);
	assert.doesNotMatch(
		browserWorkspaceSrc,
		/padding-block-end|padding-inline-end/,
		"BrowserWorkspaceBody relies on native WebContentsView.setBorderRadius instead of a DOM padding moat",
	);

	// Narrow overlay floating hygiene in ChatContent (scrim, inert, solid ground, zero border).
	assert.match(chatContentSrc, /data-right-canvas-scrim/);
	assert.match(chatContentSrc, /column\.inert\s*=/);
	assert.match(chatContentSrc, /ground=\{canvasDocked \? "glass" : "solid"\}/);

	// Top-right WorkspaceCanvasTrigger: 1-click direct reopen when saved tabs exist,
	// launcher DropdownMenu when 0 tabs exist.
	const headerSrc = read(
		"src/renderer/src/features/chat/components/chat-header.tsx",
	);
	assert.match(
		headerSrc,
		/if \(openCanvasTabsCount > 0\)[\s\S]*?data-workspace-canvas-action="reopen"[\s\S]*?resumeWorkspaceCanvas\(/,
	);
	assert.match(headerSrc, /data-workspace-canvas-action="launcher"/);

	// Tab strip masks user-content tab titles for PostHog privacy.
	assert.match(stripSrc, /USER_CONTENT_CLASS/);

	// Retired RunPanel & RunDetailsPanel files deleted.
	assert.equal(
		existsSync(
			resolve(
				ROOT,
				"src/renderer/src/features/chat/components/run-details/run-panel.tsx",
			),
		),
		false,
	);
	assert.equal(
		existsSync(
			resolve(
				ROOT,
				"src/renderer/src/features/chat/components/run-details/run-details-panel.tsx",
			),
		),
		false,
	);

	// M3: Single outer role="tabpanel" owned by RightCanvas; embedded BrowserSurface & Canvas omit nested tabpanels;
	// overlay mode omits data-glass-region on BrowserSurface & RightCanvasSubagentBody.
	assert.match(
		browserSurfaceSrc,
		/role=\{isCanvasIntegrated \? undefined : "tabpanel"\}/,
	);
	assert.match(
		browserSurfaceSrc,
		/data-glass-region=\{glassSurface \? "pane" : undefined\}/,
	);
	const canvasIndexSrc = read(
		"src/renderer/src/features/chat/components/canvas/index.tsx",
	);
	assert.match(
		canvasIndexSrc,
		/if \(embedded\) \{\s*return <div className="contents">\{documentBody\}<\/div>;/,
	);
	const subagentBodySrc = read(
		"src/renderer/src/features/chat/components/canvas/right-canvas-subagent-body.tsx",
	);
	assert.match(
		subagentBodySrc,
		/data-glass-region=\{glassSurface \? "canvas" : undefined\}/,
	);

	// D1/D2/D8: Outline focus rings (never stripped box-shadow rings), unlayered inset focus offset, 24px close button, active tab clearance.
	assert.doesNotMatch(stripSrc, /focus-visible:ring-/);
	assert.match(
		stripSrc,
		/focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2/,
	);
	assert.match(
		cssSrc,
		/html \[data-right-canvas-tab\] button:focus-visible,\s*html \[data-right-canvas-tab\]\[role="tab"\]:focus-visible \{\s*outline-offset: -2px;\s*\}/,
	);
	assert.match(stripSrc, /isActive \? "ps-2\.5 pe-7" : "px-2\.5"/);
	assert.match(
		stripSrc,
		/data-right-canvas-tab-close=\{tab\.id\}[\s\S]*?size-6/,
	);
});

test("M5: New Chat draft (sessionId === null) projects unbound browser tabs and promotes browser:pending cleanly", () => {
	resetStores();
	const allLiveTabs = [
		{
			tabId: 10,
			sessionId: "sess-other",
			title: "Other chat",
			url: "https://other.test",
		},
		{
			tabId: 21,
			sessionId: null,
			title: "Draft tab 1",
			url: "https://one.test",
		},
		{
			tabId: 22,
			sessionId: undefined,
			title: "Draft tab 2",
			url: "https://two.test",
		},
	];

	// Draft projection keeps only unbound tabs and excludes other sessions' tabs.
	const draftScoped = browserTabsForCanvasSync(allLiveTabs, null);
	assert.deepEqual(
		draftScoped.map((tab) => tab.tabId),
		[21, 22],
	);
	// Session projection keeps only tabs attributed to that session.
	assert.deepEqual(
		browserTabsForCanvasSync(allLiveTabs, "sess-other").map((tab) => tab.tabId),
		[10],
	);

	// Promoting browser:pending on a draft conversation surfaces all draft tabs in the strip.
	const store = useCanvasStore.getState();
	store.openCanvasTab("draft:1", createBrowserCanvasTab(null));
	assert.equal(
		useCanvasStore.getState().conversations["draft:1"].activeTabId,
		"browser:pending",
	);
	store.syncBrowserTabs(
		"draft:1",
		draftScoped.map((tab) => ({
			tabId: tab.tabId,
			title: tab.title,
			url: tab.url,
		})),
		21,
	);
	const draftConv = useCanvasStore.getState().conversations["draft:1"];
	assert.deepEqual(
		draftConv.tabs.map((tab) => tab.id),
		["browser:21", "browser:22"],
	);
	assert.equal(draftConv.activeTabId, "browser:21");
});

const DOCKED_HEADER_STRIP =
	/dockedCanvasHeaderSlot[\s\S]*?<RightCanvasTabStrip[\s\S]*?surface="header"/;
const OVERLAY_TAB_STRIP_GATE = /showTabStrip=\{!canvasDocked\}/;
const HEADER_SPLIT_CONTAINER =
	/data-workspace-header-split[\s\S]*?data-workspace-header-chat[\s\S]*?data-workspace-header-canvas-tabs/;
const OVERLAY_ONLY_STRIP =
	/\{showTabStrip\s*&&\s*\(\s*<RightCanvasTabStrip[\s\S]*?surface="overlay"/;
const STRIP_TRANSPARENT = /bg-transparent/;
const STRIP_GLASS_BAND = /data-glass-plane="band"/;
const ACTIVE_TAB_FILL =
	/isActive\s*\? "bg-\(--browser-tab-fill\) font-medium text-ink"\s*: "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink"/;
const HEADER_SELECTED_CSS =
	/\[data-browser-pill-tab\],\s*\[data-right-canvas-strip-surface="header"\] \[data-right-canvas-tab\] \{\s*--browser-tab-fill:[^;]*var\(--lo-surface\)\);/;
const OVERLAY_SELECTED_CSS =
	/\[data-right-canvas-strip-surface="overlay"\] \[data-right-canvas-tab\] \{\s*--browser-tab-fill:[^;]*var\(--lo-elevated\)\);/;
const HEADER_GLASS_SELECTED_CSS =
	/html\[data-glass~="sidebar"\] \[data-workspace-header\],[^{]*\{[^{}]*&\[data-browser-route-chrome\] \[data-browser-pill-tab\],\s*&\[data-workspace-header\] \[data-right-canvas-tab\] \{\s*--browser-tab-fill:[^;]*transparent\);/;
const ACTIVE_CANVAS_INKS =
	/\[data-right-canvas-tab\]\[data-active="true"\] \{[^{}]*&\[data-right-canvas-tab\] \{\s*--color-accent: var\(--browser-tab-accent\);\s*--color-ink-dim: var\(--browser-tab-ink-dim\);/;
const HEADER_SPLIT_CSS =
	/\[data-workspace-header\]\[data-workspace-header-split\][\s\S]*?\[data-workspace-header-canvas-tabs\]/;

test("docked right canvas tabs render in outer [data-workspace-header] without strip backdrop while overlay tabs stay in the sheet", () => {
	const chatContentSrc = read(
		"src/renderer/src/features/chat/components/chat-content.tsx",
	);
	const chatHeaderSrc = read(
		"src/renderer/src/features/chat/components/chat-header.tsx",
	);
	const rightCanvasSrc = read(
		"src/renderer/src/features/chat/components/canvas/right-canvas.tsx",
	);
	const stripSrc = read(
		"src/renderer/src/features/chat/components/canvas/right-canvas-tab-strip.tsx",
	);
	const cssSrc = read("src/renderer/src/styles/index.css");

	assert.match(chatContentSrc, DOCKED_HEADER_STRIP);
	assert.match(chatContentSrc, OVERLAY_TAB_STRIP_GATE);
	assert.match(chatHeaderSrc, HEADER_SPLIT_CONTAINER);
	assert.match(rightCanvasSrc, OVERLAY_ONLY_STRIP);
	assert.match(stripSrc, STRIP_TRANSPARENT);
	assert.doesNotMatch(stripSrc, STRIP_GLASS_BAND);
	assert.ok(
		stripSrc.includes('data-titlebar-drag=""'),
		"header tab strip keeps a flexible window-drag spacer between + and close",
	);
	// contrast-contract.mjs measures the CSS mixes. Pin their actual hosts here:
	// a passing weight on the wrong ground does not describe the painted pill.
	assert.match(stripSrc, ACTIVE_TAB_FILL);
	assert.ok(
		!stripSrc.includes("data-glass-selected"),
		"no selected-row glass override",
	);
	assert.match(cssSrc, HEADER_SELECTED_CSS);
	assert.match(cssSrc, OVERLAY_SELECTED_CSS);
	assert.match(cssSrc, HEADER_GLASS_SELECTED_CSS);
	assert.match(cssSrc, ACTIVE_CANVAS_INKS);
	assert.ok(
		stripSrc.includes('"text-on-accent"'),
		"waiting count uses the measured foreground",
	);
	assert.match(cssSrc, HEADER_SPLIT_CSS);
});

test("overview card and sidebar headers use calm low-cognitive-load muted tones", () => {
	const overviewCardSrc = read(
		"src/renderer/src/features/chat/components/overview/overview-card.tsx",
	);
	const projectsAsksSrc = read(
		"src/renderer/src/features/chat/components/overview/overview-projects-asks-sections.tsx",
	);
	const quickLinksSrc = read(
		"src/renderer/src/features/chat/components/overview/overview-quick-links.tsx",
	);
	const sidebarHeadingSrc = read(
		"src/renderer/src/features/chat/components/sidebar-section-heading.tsx",
	);
	const sidebarSrc = read(
		"src/renderer/src/features/chat/components/chat-sidebar.tsx",
	);

	assert.ok(
		overviewCardSrc.includes("font-medium text-ink-dim text-body-sm"),
		"Overview header title steps down to calm text-ink-dim at text-body-sm",
	);
	assert.ok(
		!projectsAsksSrc.includes("ProjectStatusBadge"),
		"Overview projects section uses calm borderless status tag instead of bright bordered ProjectStatusBadge",
	);
	assert.ok(
		!quickLinksSrc.includes('tone="accent"'),
		"Overview quick-open counts stay neutral without routine green accent pills",
	);
	assert.ok(
		!sidebarHeadingSrc.includes("uppercase"),
		"Sidebar section headers use calm sentence-case instead of loud uppercase",
	);
	assert.ok(
		sidebarHeadingSrc.includes("font-normal text-ink-dim"),
		"Sidebar section headers use quiet normal weight and text-ink-dim",
	);
	/*
	 * The row class is declared once in `sidebar-appearance.ts` (shared with the Settings
	 * preview) and bound by `chat-sidebar.tsx`, so the calm resting tone is read from the
	 * declaration and the binding is asserted beside it.
	 */
	const sidebarAppearanceSrc = read(
		"src/renderer/src/features/chat/sidebar-appearance.ts",
	);
	assert.ok(
		sidebarAppearanceSrc.includes(
			"text-body-sm text-ink-muted hover:bg-row-hover",
		),
		"Resting unselected sidebar rows sit calmly in text-ink-muted until hovered or selected",
	);
	assert.ok(
		sidebarSrc.includes("const rowStyle = SIDEBAR_ROW_STYLE;"),
		"The sidebar's rows take that shared calm style rather than a copy of it",
	);
});

const OVERLAY_PREFERRED_WIDTH_WIRING =
	/const overlayPreferredWidth = resolveRightCanvasWidth\(\{\s*rowWidth: 0,\s*rightSlotWidth,\s*tabFloor: activeTabFloor,\s*\}\);\s*const rightCanvasOverlay = askPanePresentation\(\s*paneRowWidth \|\| Number\.MAX_SAFE_INTEGER,\s*overlayPreferredWidth,\s*\);/;
const STALE_DOCUMENTS_USE_MEMO =
	/useMemo\(\(\) => documentsForCanvas\(files\),\s*\[files\]\)/;

test("D16 & M1-R4: narrow overlay uses unconstrained preferred width (>= 400px at 564px) and documentsForCanvas preserves projectionRevision cache", () => {
	// At 840x760 (paneRowWidth = 564px), dock-clamped canvasWidth collapses to 84px,
	// whereas the unconstrained overlay preferred width (`rowWidth: 0` -> 640px)
	// yields a 516px overlay sheet + 48px dismiss scrim (`ASK_SHEET_SCRIM_GUTTER_PX`).
	const dockClamped = resolveRightCanvasWidth({
		rowWidth: 564,
		rightSlotWidth: 0,
		tabFloor: 400,
	});
	assert.equal(dockClamped, 84);
	const overlayPreferred = resolveRightCanvasWidth({
		rowWidth: 0,
		rightSlotWidth: 0,
		tabFloor: 400,
	});
	const presentation = askPanePresentation(564, overlayPreferred);
	assert.equal(presentation.mode, "overlay");
	assert.equal(presentation.width, 516);
	assert.ok(presentation.width >= 400);
	assert.equal(presentation.scrimmed, true);

	const chatContentSrc = read(
		"src/renderer/src/features/chat/components/chat-content.tsx",
	);
	assert.match(chatContentSrc, OVERLAY_PREFERRED_WIDTH_WIRING);
	assert.doesNotMatch(chatContentSrc, STALE_DOCUMENTS_USE_MEMO);
	assert.ok(
		chatContentSrc.includes(
			"const canvasDocuments = documentsForCanvas(files);",
		),
		"ChatContent calls documentsForCanvas(files) directly so dirty-buffer revisions propagate",
	);
});
const BROWSER_EMBEDDED_TRANSPARENT_RE =
	/embedded\s*\?\s*"bg-transparent"\s*:\s*surfaceGround === "elevated"/;
const BROWSER_WORKSPACE_EMBEDDED_TRANSPARENT_RE =
	/isRoutePage\s*\?\s*insetGround === "elevated"\s*\?\s*"bg-elevated"\s*:\s*"bg-canvas"\s*:\s*"bg-transparent/;
const RIGHT_CANVAS_GROUND_CSS_RE =
	/\[data-right-canvas\]\s*\{\s*--lo-right-canvas-ground:\s*var\(--lo-canvas\);\s*\}[\s\S]*?\[data-right-canvas\]\[data-canvas-mode="overlay"\]\s*\{\s*--lo-right-canvas-ground:\s*var\(--lo-elevated\);\s*\}/;

test("M1/D1/D2/D4: narrow overlay Right Canvas keeps unified bg-elevated ground across all tabs, blends embedded Console strip, and meets 24px Files clear hit target", () => {
	const rightCanvasSrc = read(
		"src/renderer/src/features/chat/components/canvas/right-canvas.tsx",
	);
	const cssSrc = read("src/renderer/src/styles/index.css");
	const codeReviewSrc = read(
		"src/renderer/src/features/code-review/components/code-review-pane.tsx",
	);
	const consoleSrc = read(
		"src/renderer/src/features/console/components/console-pane.tsx",
	);
	const browserSurfaceSrc = read(
		"src/renderer/src/features/browser/components/browser-surface.tsx",
	);
	const browserUrlBarSrc = read(
		"src/renderer/src/features/browser/components/browser-url-bar.tsx",
	);
	const browserFindRowSrc = read(
		"src/renderer/src/features/browser/components/browser-find-row.tsx",
	);
	const browserWorkspaceSrc = read(
		"src/renderer/src/features/browser/components/browser-workspace.tsx",
	);
	const finderSrc = read(
		"src/renderer/src/features/chat/components/canvas/finder-files-view.tsx",
	);
	const canvasIndexSrc = read(
		"src/renderer/src/features/chat/components/canvas/index.tsx",
	);
	const fileViewerStateSrc = read(
		"src/renderer/src/features/chat/components/canvas/file-viewer-state.tsx",
	);
	const markdownEditorSrc = read(
		"src/renderer/src/features/chat/components/canvas/wysiwyg-markdown-editor.tsx",
	);
	const previewFiles = [
		"src/renderer/src/features/chat/components/canvas/audio-preview.tsx",
		"src/renderer/src/features/chat/components/canvas/image-preview.tsx",
		"src/renderer/src/features/chat/components/canvas/video-preview.tsx",
		"src/renderer/src/features/chat/components/canvas/pdf-preview.tsx",
		"src/renderer/src/features/chat/components/canvas/html-preview.tsx",
		"src/renderer/src/features/chat/components/canvas/spreadsheet-preview.tsx",
	];

	// Host declares data-canvas-mode, gates glassSurface on !isOverlay, and publishes --lo-right-canvas-ground
	assert.ok(
		rightCanvasSrc.includes(
			'const glassSurface = ground === "glass" && !isOverlay;',
		),
		"RightCanvas must disable glassSurface in narrow overlay mode",
	);
	assert.ok(
		rightCanvasSrc.includes(
			'data-canvas-mode={isOverlay ? "overlay" : "docked"}',
		),
		"RightCanvas must emit data-canvas-mode for docked vs overlay CSS ground rules",
	);
	assert.ok(
		rightCanvasSrc.includes(
			'data-glass-plane={glassSurface ? "clear" : undefined}',
		),
		"RightCanvas must emit data-glass-plane='clear' only when docked glass is active",
	);
	assert.ok(
		rightCanvasSrc.includes('"--lo-right-canvas-ground": "var(--lo-canvas)"') &&
			rightCanvasSrc.includes(
				'"--lo-right-canvas-ground": "var(--lo-elevated)"',
			),
		"RightCanvas must set --lo-right-canvas-ground for docked canvas and overlay elevated modes",
	);
	assert.match(
		cssSrc,
		RIGHT_CANVAS_GROUND_CSS_RE,
		"styles/index.css must mirror --lo-right-canvas-ground for docked and overlay modes",
	);

	// Embedded tab bodies inherit host ground (`bg-transparent`) and gate `data-glass-plane="clear"` on glassSurface
	for (const [label, src] of [
		["code-review-pane", codeReviewSrc],
		["console-pane", consoleSrc],
		["canvas/index", canvasIndexSrc],
	]) {
		assert.ok(
			!src.includes("bg-canvas"),
			`${label} must not hardcode bg-canvas over narrow overlay sheets`,
		);
		assert.ok(
			!src.includes('data-glass-plane="clear"'),
			`${label} must gate data-glass-plane='clear' on glassSurface`,
		);
	}
	// Browser surfaces also host the standalone `/browser` route (`bg-canvas` inset),
	// so embedded Right Canvas mode inherits host ground (`bg-transparent`) and
	// gates every `data-glass-plane="clear"` on `glassSurface`.
	for (const [label, src] of [
		["browser-surface", browserSurfaceSrc],
		["browser-url-bar", browserUrlBarSrc],
		["browser-find-row", browserFindRowSrc],
	]) {
		assert.ok(
			!src.includes('data-glass-plane="clear"'),
			`${label} must gate data-glass-plane='clear' on glassSurface`,
		);
	}
	assert.ok(
		browserSurfaceSrc.includes(
			'isCanvasIntegrated ? "bg-transparent" : insetBgClass',
		),
		"BrowserSurface must inherit RightCanvas ground (`bg-transparent`) when embedded while preserving `/browser` insetGround",
	);
	assert.match(
		browserUrlBarSrc,
		BROWSER_EMBEDDED_TRANSPARENT_RE,
		"BrowserUrlBar must inherit RightCanvas ground (`bg-transparent`) when embedded while preserving `/browser` surfaceGround",
	);
	assert.ok(
		browserUrlBarSrc.includes(
			'data-glass-plane={embedded && glassSurface ? "clear" : undefined}',
		),
		"BrowserUrlBar must omit data-glass-plane='clear' in narrow overlay sheets",
	);
	assert.match(
		browserFindRowSrc,
		BROWSER_EMBEDDED_TRANSPARENT_RE,
		"BrowserFindRow must inherit RightCanvas ground (`bg-transparent`) when embedded while preserving `/browser` surfaceGround",
	);
	assert.ok(
		browserWorkspaceSrc.includes(
			'data-glass-plane={!isRoutePage && glassSurface ? "clear" : undefined}',
		),
		"BrowserWorkspaceBody must omit data-glass-plane='clear' in narrow overlay sheets",
	);
	assert.match(
		browserWorkspaceSrc,
		BROWSER_WORKSPACE_EMBEDDED_TRANSPARENT_RE,
		"BrowserWorkspaceBody must inherit RightCanvas ground (`bg-transparent`) when embedded while preserving `/browser` insetGround",
	);

	// Files view: scroller inherits host ground, sticky header tracks --lo-right-canvas-ground, clear button >= 24px (D4)
	assert.ok(
		finderSrc.includes("min-h-0 flex-1 overflow-auto bg-transparent px-3 pb-3"),
		"FinderFilesView scroller must inherit host sheet ground",
	);
	assert.ok(
		finderSrc.includes(
			"sticky top-0 z-10 h-8 bg-[var(--lo-right-canvas-ground,var(--lo-canvas))]",
		),
		"FinderFilesView sticky section header must track --lo-right-canvas-ground",
	);
	assert.ok(
		!finderSrc.includes('data-glass-plane="clear"'),
		"FinderFilesView must gate data-glass-plane='clear' on glassSurface",
	);
	assert.ok(
		finderSrc.includes(
			"absolute end-1 inline-flex size-6 items-center justify-center",
		),
		"D4: Files search clear button must meet 24x24px (size-6) target size",
	);

	// Previews & viewer chrome never drop overlay sheets to bg-canvas or leak unconditional data-glass-plane='clear'
	assert.ok(!fileViewerStateSrc.includes("bg-canvas"));
	assert.ok(
		markdownEditorSrc.includes(
			'inRightCanvas ? "bg-transparent" : "bg-canvas"',
		),
		"WysiwygMarkdownEditor must inherit RightCanvas sheet ground while preserving standalone bg-canvas",
	);
	assert.ok(!markdownEditorSrc.includes('data-glass-plane="clear"'));
	for (const path of previewFiles) {
		const src = read(path);
		assert.ok(
			!src.includes('data-glass-plane="clear"'),
			`${path} must gate data-glass-plane='clear' on glassSurface`,
		);
		assert.ok(
			!src.includes("bg-canvas"),
			`${path} must not hardcode bg-canvas over narrow overlay sheets`,
		);
	}

	// D2 + Reviewer Minor #4: embedded Console surface tab strip and starting banner blend onto host ground
	assert.ok(
		consoleSrc.includes("border-hairline/40 bg-transparent"),
		"D2: embedded Console tab strip and starting banner must blend transparently onto host ground",
	);
	assert.ok(
		consoleSrc.includes('resolvedGround === "elevated"') &&
			consoleSrc.includes('"bg-row-selected text-ink"') &&
			consoleSrc.includes('"bg-surface text-ink"'),
		"D2: embedded Console active tab pill must step cleanly on both docked canvas and overlay elevated grounds",
	);
});

const WHEEL_LISTENER_GLOBAL =
	/addEventListener\("wheel",\s*onWheel,\s*\{\s*passive:\s*false\s*\}/g;
const RTL_WHEEL_SIGN =
	/getComputedStyle\(el\)\.direction === "rtl"\s*\?\s*-1\s*:\s*1/;

test("RightCanvasTabStrip registers a single wheel listener with RTL direction inversion", () => {
	const stripSrc = read(
		"src/renderer/src/features/chat/components/canvas/right-canvas-tab-strip.tsx",
	);
	assert.equal(
		(stripSrc.match(WHEEL_LISTENER_GLOBAL) ?? []).length,
		1,
		"exactly one wheel listener is attached to tablistRef (no double scroll)",
	);
	assert.match(
		stripSrc,
		RTL_WHEEL_SIGN,
		"vertical wheel deltaY inverts under RTL so downward wheel advances forward",
	);
});
