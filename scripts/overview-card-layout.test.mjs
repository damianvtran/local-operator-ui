/**
 * Regression & contract suite for Slice 3:
 * - Top-right minimizable & configurable `<OverviewCard>` (3-tier hysteresis
 *   breakpoints, outer `chatColumnRef` observation, sparse section overrides,
 *   empty-section auto-hide, overlay auto-minimize, floating pill summary,
 *   local-only settled loop dismiss, `goalCapability` guard, quiet-when-healthy
 *   MCP summary, `[data-lo-ask-item-toggle]` preservation).
 * - Always-mounted hoisted `useGoalStallObserver` & `useWireGoalUndoGuard` in
 *   `ChatContent` (NOT inside `OverviewCard`).
 * - Hoisted job/monitor/wake cancel popovers/dialogs above `length > 0` gates.
 * - Preserved non-status-row composer invariants migrated from retired
 *   `composer-tabs.test.mjs`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const dom = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost/#/chat",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;
globalThis.Node = dom.window.Node;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const storageMap = new Map();
globalThis.localStorage = {
	getItem: (key) => storageMap.get(key) ?? null,
	setItem: (key, value) => storageMap.set(key, value),
	removeItem: (key) => storageMap.delete(key),
};
Object.defineProperty(dom.window, "localStorage", {
	configurable: true,
	value: globalThis.localStorage,
});

after(() => dom.window.close());

const bundle = await build({
	stdin: {
		contents: `
			export {
				CHECKPOINT_RAIL_GUTTER_END_PX,
				OVERVIEW_CUSTOMIZE_GROUPS,
				OVERVIEW_GUTTER_ENTER_PX,
				OVERVIEW_GUTTER_EXIT_PX,
				OVERVIEW_OVERLAY_EXIT_PX,
				OVERVIEW_SIBLING_ENTER_PX,
				OVERVIEW_SIBLING_EXIT_PX,
				OverviewCard,
				GOAL_CLEAR_ARGS,
				GOAL_COMMAND,
				GOAL_DISMISS_ARGS,
				GOAL_DONE_ARGS,
				LOOP_COMMAND,
				LOOP_STOP_ARGS,
				deriveOverviewAttention,
				goalStalledNote,
				hasOverviewSectionOverrides,
				isOverviewSectionEnabled,
				isOverviewYieldedToCanvas,
				loopAffordance,
				loopSignature,
				observeWireGoal,
				observedWireGoal,
				registerPendingGoalUndo,
				releaseWireGoal,
				resolveOverviewCardTier,
				resolveOverviewDisplayMode,
				retirePendingGoalUndos,
				shouldCheckpointRailClearOverview,
				useGoalStallObserver,
				useWireGoalUndoGuard,
			} from "./src/renderer/src/features/chat/components/overview";
			export { OverviewLoopSection } from "./src/renderer/src/features/chat/components/overview/overview-goals-loop-sections";
			export { OverviewAsksSection } from "./src/renderer/src/features/chat/components/overview/overview-projects-asks-sections";
			export { shouldRestoreComposerFocus } from "./src/renderer/src/features/chat/components/composer-focus";
			export { deriveRunDetails } from "./src/renderer/src/features/chat/components/run-details/run-detail-model";
			export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";
			export {
				OVERVIEW_SECTION_IDS,
				useUiPreferencesStore,
			} from "./src/renderer/src/shared/store/ui-preferences-store";
			export { goalJudgeStall } from "./src/shared/goal-judge-stall";
			export {
				clearRegisteredCatalogues,
				currentLocale,
				registerCatalogue,
				setLocale,
			} from "./src/renderer/src/shared/i18n";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	tsconfig: "tsconfig.app.json",
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
		".eot": "empty",
	},
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	plugins: [
		{
			name: "overview-card-stubs",
			setup(b) {
				b.onResolve({ filter: /^\.\.\/chat-sidebar$/ }, () => ({
					path: "chat-sidebar-row-current",
					namespace: "overview-stub",
				}));
				b.onLoad(
					{
						filter: /^chat-sidebar-row-current$/,
						namespace: "overview-stub",
					},
					() => ({
						contents:
							'export const rowCurrent = "bg-row-selected font-medium text-ink hover:bg-row-selected";',
						loader: "js",
					}),
				);
				b.onResolve({ filter: /utils\/toast-manager$/ }, () => ({
					path: "toast-manager",
					namespace: "overview-stub",
				}));
				b.onLoad(
					{ filter: /^toast-manager$/, namespace: "overview-stub" },
					() => ({
						contents: `
						export const showInfoToast = (text, opts) => {
							const id = ++globalThis.__overviewToastSeq;
							globalThis.__overviewToasts.push({ id, tone: "info", text, opts });
							return id;
						};
						export const showErrorToast = (text) => {
							const id = ++globalThis.__overviewToastSeq;
							globalThis.__overviewToasts.push({ id, tone: "error", text });
							return id;
						};
						export const showWarningToast = (text) => {
							const id = ++globalThis.__overviewToastSeq;
							globalThis.__overviewToasts.push({ id, tone: "warning", text });
							return id;
						};
						export const showSuccessToast = (text) => {
							const id = ++globalThis.__overviewToastSeq;
							globalThis.__overviewToasts.push({ id, tone: "success", text });
							return id;
						};
						export const dismissToast = (id) => {
							globalThis.__overviewDismissedToasts.push(id);
						};
					`,
						loader: "js",
					}),
				);
				b.onResolve({ filter: /local-operator\/desktop-api$/ }, () => ({
					path: "desktop-api",
					namespace: "overview-stub",
				}));
				b.onLoad(
					{ filter: /^desktop-api$/, namespace: "overview-stub" },
					() => ({
						contents: `
						export const DESKTOP_REFUSAL_PLACEHOLDER = "refused";
						export class DesktopControlError extends Error {}
						export class UserFacingError extends Error {}
						export const userFacingMessage = (e) => String(e?.message ?? e);
						export const desktopRequest = async () => ({ status: 200, body: {} });
						export const desktopControlResponse = async (req) => {
							globalThis.__overviewWireCommands.push(req);
							return { status: 200, body: { ok: true } };
						};
						export const desktopResult = async (req) => {
							globalThis.__overviewWireCommands.push(req);
							return { rows: [], revision: 1, tool_output_only_count: 0 };
						};
						export const subscribeDesktopStream = () => () => {};
						export const desktopMedia = async () => null;
						export const mediaError = () => null;
						export const openAuthorization = async () => ({ ok: true });
						export const isDeadlineExceeded = () => false;
						export const isRemoteReceiptDeferral = () => false;
					`,
						loader: "js",
					}),
				);
			},
		},
	],
});

globalThis.__overviewToastSeq = 0;
globalThis.__overviewToasts = [];
globalThis.__overviewDismissedToasts = [];
globalThis.__overviewWireCommands = [];

const bundlePath = new URL(
	`./_overview-card-layout-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
after(async () => {
	await unlink(bundlePath);
});

const mod = await import(bundlePath.href);

const read = (path) => readFileSync(path, "utf8");

function makeBaseOverviewProps(overrides = {}) {
	const emptyFileIndex = {
		mode: "index",
		state: "ready",
		rows: [],
		total: 0,
		statComplete: true,
		error: null,
		coveredBytes: 0,
		totalBytes: 0,
		loadedRows: 0,
		pendingTotal: 0,
	};
	const emptyAttachments = {
		items: [],
		verdicts: new Map(),
		complete: true,
		state: "ready",
		capable: true,
		retry: () => {},
	};
	return {
		tier: "sibling",
		conversationId: "s-overview-1",
		sessionId: "s-overview-1",
		cwd: "/synthetic/work",
		consoleOwner: "s-overview-1",
		identity: null,
		frontend: { session_id: "s-overview-1" },
		runDetails: null,
		mcpServers: [],
		mcpGrantRunning: false,
		mcpRemedy: {
			press: () => {},
			cancelGrant: () => {},
			saveKey: async () => ({ ok: true }),
			refusalFor: () => null,
		},
		monitorControls: {
			cancel: async () => ({ ok: true }),
			capable: true,
		},
		wakeControls: {
			cancel: async () => ({ ok: true }),
			capable: true,
		},
		jobControls: {
			cancel: async () => ({ ok: true }),
			capable: true,
		},
		wakeAida: { name: "Aida", sessionId: null },
		childrenOpenable: true,
		askView: mod.askQueueView(null),
		askExpanded: false,
		sessionUnreadUpdates: 0,
		fleetAsksOutstanding: 0,
		indexedFiles: emptyFileIndex,
		userAttachments: emptyAttachments,
		canvasFileCount: 0,
		codeRows: [],
		codeTotal: 0,
		codeNeedsAttention: false,
		projectsCapable: false,
		linkedProjectsCount: 0,
		onOpenBrowser: () => {},
		onOpenConsole: () => {},
		onOpenFiles: () => {},
		onOpenIndexedFile: () => {},
		onOpenCodeReview: () => {},
		onOpenProjects: () => {},
		onOpenProject: () => {},
		onOpenGoalsHistory: () => {},
		onOpenSubagent: () => {},
		onToggleAsks: () => {},
		onOpenUpdates: undefined,
		onOpenFleetAsks: () => {},
		...overrides,
	};
}

async function mountOverview(t, element) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	const render = async (next) => {
		await act(async () => {
			root.render(createElement(QueryClientProvider, { client }, next));
		});
	};
	await render(element);
	return { host, render };
}

test("3-tier responsive layout resolves gutter, sibling, and overlay with 12px hysteresis", () => {
	// Initial resolution (current === null)
	assert.equal(mod.resolveOverviewCardTier(1600, null), "gutter");
	assert.equal(mod.resolveOverviewCardTier(1456, null), "gutter");
	assert.equal(mod.resolveOverviewCardTier(1455, null), "sibling");
	assert.equal(mod.resolveOverviewCardTier(820, null), "sibling");
	assert.equal(mod.resolveOverviewCardTier(819, null), "overlay");
	assert.equal(mod.resolveOverviewCardTier(0, null), "overlay");

	// Hysteresis between gutter (enter >= 1456, exit < 1444) and sibling
	assert.equal(mod.resolveOverviewCardTier(1455, "gutter"), "gutter");
	assert.equal(mod.resolveOverviewCardTier(1444, "gutter"), "gutter");
	assert.equal(mod.resolveOverviewCardTier(1443, "gutter"), "sibling");
	assert.equal(mod.resolveOverviewCardTier(1444, "sibling"), "sibling");
	assert.equal(mod.resolveOverviewCardTier(1455, "sibling"), "sibling");
	assert.equal(mod.resolveOverviewCardTier(1456, "sibling"), "gutter");

	// Hysteresis between sibling (exit < 808) and overlay (exit >= 832)
	assert.equal(mod.resolveOverviewCardTier(819, "sibling"), "sibling");
	assert.equal(mod.resolveOverviewCardTier(808, "sibling"), "sibling");
	assert.equal(mod.resolveOverviewCardTier(807, "sibling"), "overlay");
	assert.equal(mod.resolveOverviewCardTier(820, "overlay"), "overlay");
	assert.equal(mod.resolveOverviewCardTier(831, "overlay"), "overlay");
	assert.equal(mod.resolveOverviewCardTier(832, "overlay"), "sibling");

	// Direct jumps across two tiers
	assert.equal(mod.resolveOverviewCardTier(700, "gutter"), "overlay");
	assert.equal(mod.resolveOverviewCardTier(1500, "overlay"), "gutter");
});

test("ChatContent ResizeObserver observes outer chatColumnRef, never inner transcript", () => {
	const content = read(
		"src/renderer/src/features/chat/components/chat-content.tsx",
	);
	assert.match(
		content,
		/const column = chatColumnRef\.current;[\s\S]*?const colWidth = column\.getBoundingClientRect\(\)\.width;[\s\S]*?resolveOverviewCardTier\(/,
		"overview tier must measure chatColumnRef (outer column) to avoid sibling <-> overlay oscillation",
	);
	assert.match(content, /if \(column\) observer\.observe\(column\);/);
	assert.doesNotMatch(
		content,
		/observer\.observe\(chatContainerRef\.current\)/,
		"must never observe inner chatContainerRef for OverviewCard tier",
	);
});

test("sparse overviewCardSections defaults all enabled and persists only explicit false overrides", () => {
	const store = mod.useUiPreferencesStore;
	store.getState().resetOverviewCardSections();
	assert.deepEqual(store.getState().overviewCardSections, {});
	assert.equal(mod.hasOverviewSectionOverrides({}), false);

	for (const id of mod.OVERVIEW_SECTION_IDS) {
		assert.equal(
			mod.isOverviewSectionEnabled(store.getState().overviewCardSections, id),
			true,
		);
	}

	store.getState().setOverviewCardSection("mcp", false);
	assert.deepEqual(store.getState().overviewCardSections, { mcp: false });
	assert.equal(
		mod.isOverviewSectionEnabled(store.getState().overviewCardSections, "mcp"),
		false,
	);
	assert.equal(
		mod.hasOverviewSectionOverrides(store.getState().overviewCardSections),
		true,
	);

	// Re-enabling deletes the sparse override key back to `{}`
	store.getState().setOverviewCardSection("mcp", true);
	assert.deepEqual(store.getState().overviewCardSections, {});

	store.getState().setOverviewCardSection("quickLinks", false);
	store.getState().setOverviewCardSection("files", false);
	store.getState().resetOverviewCardSections();
	assert.deepEqual(store.getState().overviewCardSections, {});
});

test("wide Right Canvas, narrow overlay windows, and empty New Chat drafts ephemerally yield Overview without clobbering persisted preference", async (t) => {
	// Pure predicate & display-mode resolution across the full resize/close lifecycle.
	// Narrow overlay windows auto-yield even with Right Canvas closed (D4).
	assert.equal(
		mod.isOverviewYieldedToCanvas({ rightCanvasOpen: false, tier: "overlay" }),
		true,
	);
	assert.equal(
		mod.isOverviewYieldedToCanvas({ rightCanvasOpen: true, tier: "overlay" }),
		true,
	);
	// Docked canvas on sibling/gutter keeps Overview visible.
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: true,
			tier: "sibling",
			canvasOverlay: false,
		}),
		false,
	);
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: true,
			tier: "gutter",
			canvasOverlay: false,
		}),
		false,
	);
	// Overlay Right Canvas (paneRowWidth in [820, 879]) yields sibling Overview (M4).
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: true,
			tier: "sibling",
			canvasOverlay: true,
		}),
		true,
	);
	// Closed Right Canvas with canvasOverlay=true does NOT yield a sibling Overview.
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: false,
			tier: "sibling",
			canvasOverlay: true,
		}),
		false,
	);
	// Empty New Chat draft splash yields sibling/gutter Overview for dead-center symmetry (D9).
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: false,
			tier: "sibling",
			emptyNewChatDraft: true,
		}),
		true,
	);
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: false,
			tier: "gutter",
			emptyNewChatDraft: true,
		}),
		true,
	);

	// Yielded without peek → hidden (no floating pill obscuring narrowed chat).
	assert.equal(
		mod.resolveOverviewDisplayMode({
			overviewCardOpen: true,
			overviewCardMinimized: false,
			yieldedToCanvas: true,
			overlayPeek: false,
		}),
		"hidden",
	);
	// Deliberate peek via top-right toggle → expanded overlay sheet.
	assert.equal(
		mod.resolveOverviewDisplayMode({
			overviewCardOpen: true,
			overviewCardMinimized: false,
			yieldedToCanvas: true,
			overlayPeek: true,
		}),
		"expanded",
	);
	// Canvas narrowed back to sibling or closed → automatically restored from persisted prefs.
	assert.equal(
		mod.resolveOverviewDisplayMode({
			overviewCardOpen: true,
			overviewCardMinimized: false,
			yieldedToCanvas: false,
			overlayPeek: false,
		}),
		"expanded",
	);

	// Checkpoint rail gutter clearance: only `gutter` + `expanded` overlays the
	// trailing 304px over the transcript column.
	assert.equal(mod.CHECKPOINT_RAIL_GUTTER_END_PX, 308);
	for (const tier of ["gutter", "sibling", "overlay"]) {
		for (const displayMode of ["hidden", "minimized", "expanded"]) {
			assert.equal(
				mod.shouldCheckpointRailClearOverview({ tier, displayMode }),
				tier === "gutter" && displayMode === "expanded",
				`tier=${tier}, displayMode=${displayMode}`,
			);
		}
	}
	// User who explicitly closed Overview stays hidden once yield clears.
	assert.equal(
		mod.resolveOverviewDisplayMode({
			overviewCardOpen: false,
			overviewCardMinimized: false,
			yieldedToCanvas: false,
			overlayPeek: false,
		}),
		"hidden",
	);

	// Mounted <OverviewCard> proof: persisted overviewCardOpen/overviewCardMinimized stay untouched.
	const store = mod.useUiPreferencesStore;
	store.setState({
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
	let peekDismissed = 0;
	const { host, render } = await mountOverview(
		t,
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				tier: "sibling",
				yieldedToCanvas: false,
				overlayPeek: false,
			}),
		),
	);
	assert.ok(
		host.querySelector('[data-overview-card="expanded"]'),
		"initially visible beside chat before wide canvas opens",
	);

	// 1. Wide canvas opens and narrows chat column to overlay -> Overview yields cleanly (no card, no pill).
	await render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				tier: "overlay",
				yieldedToCanvas: true,
				overlayPeek: false,
				onDismissOverlayPeek: () => {
					peekDismissed += 1;
				},
			}),
		),
	);
	assert.equal(host.querySelector("[data-overview-card]"), null);
	assert.equal(store.getState().overviewCardOpen, true);
	assert.equal(store.getState().overviewCardMinimized, false);

	// 2. Deliberate top-right peek shows floating sheet; minimizing/dismissing exits peek without clobbering preference.
	await render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				tier: "overlay",
				yieldedToCanvas: true,
				overlayPeek: true,
				onDismissOverlayPeek: () => {
					peekDismissed += 1;
				},
			}),
		),
	);
	const peekSheet = host.querySelector('[data-overview-card="expanded"]');
	assert.ok(peekSheet);
	assert.ok(peekSheet.hasAttribute("data-lo-floating"));
	const minimizeBtn = host.querySelector("[data-overview-minimize]");
	assert.ok(minimizeBtn);
	await act(async () => {
		minimizeBtn.click();
	});
	assert.equal(peekDismissed, 1);
	assert.equal(
		store.getState().overviewCardMinimized,
		false,
		"dismissing an ephemeral peek must never clobber persisted overviewCardMinimized",
	);

	// 3. Narrowing the canvas so chat returns to sibling (or closing canvas) automatically restores Overview.
	await render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				tier: "sibling",
				yieldedToCanvas: false,
				overlayPeek: false,
			}),
		),
	);
	assert.ok(
		host.querySelector('[data-overview-card="expanded"]'),
		"restores automatically once canvas narrows to sibling or closes",
	);
	assert.equal(store.getState().overviewCardMinimized, false);

	// Source wiring check: ChatContent no longer writes setOverviewCardMinimized(true) on canvas open.
	const contentSrc = read(
		"src/renderer/src/features/chat/components/chat-content.tsx",
	);
	assert.doesNotMatch(contentSrc, /setOverviewCardMinimized\(true\)/);
	assert.match(contentSrc, /isOverviewYieldedToCanvas\(/);
	assert.match(contentSrc, /overviewOverlayPeek/);
});

test("OverviewCard hides all empty sections, preserves [data-lo-ask-item-toggle], guards goalCapability, and dismisses settled loops locally without wire commands", async (t) => {
	const store = mod.useUiPreferencesStore;
	store.setState({
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
	globalThis.__overviewWireCommands = [];

	// 1. Empty session: ONLY quickLinks renders; all 12 empty sections auto-hide.
	const { host, render } = await mountOverview(
		t,
		createElement(mod.OverviewCard, makeBaseOverviewProps()),
	);
	assert.ok(host.querySelector('[data-overview-card="expanded"]'));
	assert.ok(host.querySelector('[data-overview-section="quickLinks"]'));
	for (const id of [
		"projects",
		"asks",
		"goals",
		"loop",
		"todos",
		"subagents",
		"prs",
		"jobs",
		"monitors",
		"wakes",
		"files",
		"mcp",
	]) {
		assert.equal(
			host.querySelector(`[data-overview-section="${id}"]`),
			null,
			`empty section ${id} must render nothing`,
		);
	}

	// 2. Populated session: non-capable goal hides Done/Dismiss, settled loop dismisses locally,
	// open ask preserves [data-lo-ask-item-toggle], healthy MCP collapses to quiet summary.
	let askToggled = 0;
	let openedSubagent = null;
	const details = mod.deriveRunDetails({
		todos: [
			{
				name: "Phase 1",
				items: [
					{ text: "Write overview layout", status: "pending" },
					{ text: "Old completed task", status: "done" },
				],
			},
		],
		jobs: [
			{
				id: "child-1",
				type: "task",
				status: "running",
				label: "coder",
				session_id: "child-session-1",
				started_at: 1000,
			},
		],
		wakes: [],
		monitors: [],
	});
	const askView = mod.askQueueView({
		asks_open: 1,
		asks: [
			{
				ask_id: "ask-1",
				status: "open",
				created_at: 1000,
				questions: [
					{ id: "q1", question: "Proceed with rollout?", options: [] },
				],
			},
		],
	});
	await render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				frontend: {
					session_id: "s-overview-1",
					goal: "Ship minimal chrome",
					// Legacy backend: no goal_status field -> goalCapability === false
					loop: {
						status: "cancelled",
						completed: 2,
						iterations: 5,
						goal: "Check tests",
					},
				},
				runDetails: details,
				askView,
				mcpServers: [
					{ name: "github", status: "connected", tools: 12 },
					{ name: "slack", status: "connected", tools: 8 },
				],
				onToggleAsks: () => {
					askToggled += 1;
				},
				onOpenSubagent: (id) => {
					openedSubagent = id;
				},
			}),
		),
	);

	// Goal without capability renders Clear only (never Done or Dismiss)
	assert.ok(host.querySelector('[data-overview-section="goals"]'));
	assert.ok(host.querySelector("[data-status-goal-dismiss]"));
	assert.equal(host.querySelector("[data-status-goal-done]"), null);

	// Ask section preserves [data-lo-ask-item-toggle] and toggles cleanly
	const askBtn = host.querySelector("[data-lo-ask-item-toggle]");
	assert.ok(
		askBtn,
		"Overview asks row must preserve [data-lo-ask-item-toggle]",
	);
	await act(async () => askBtn.click());
	assert.equal(askToggled, 1);

	// Clicking an openable subagent invokes onOpenSubagent
	const subBtn = host.querySelector(
		'[data-overview-subagent-row="child-1"] button',
	);
	assert.ok(subBtn);
	await act(async () => subBtn.click());
	assert.equal(openedSubagent, "child-1");

	// Healthy MCP collapses to 1-line summary
	const mcpSummary = host.querySelector("[data-overview-mcp-summary]");
	assert.ok(mcpSummary);
	assert.match(mcpSummary.textContent, /MCP · 2 connected/);

	// Settled loop dismiss hides the loop locally and sends ZERO wire commands
	const loopDismiss = host.querySelector("[data-status-loop-dismiss]");
	assert.ok(loopDismiss);
	await act(async () => loopDismiss.click());
	assert.equal(host.querySelector('[data-overview-section="loop"]'), null);
	assert.equal(
		globalThis.__overviewWireCommands.length,
		0,
		"settled loop dismiss must NEVER send loop clear over the wire",
	);

	// 3. Minimized pill shows live summary ("1 running · 1 ask") and expands on click
	await act(async () => store.getState().setOverviewCardMinimized(true));
	const pill = host.querySelector('[data-overview-card="minimized"]');
	assert.ok(pill);
	assert.match(pill.textContent, /1 running · 1 ask/);
	await act(async () => pill.click());
	assert.equal(store.getState().overviewCardMinimized, false);
	assert.ok(host.querySelector('[data-overview-card="expanded"]'));
});

test("hoisted useGoalStallObserver and useWireGoalUndoGuard mount unconditionally in ChatContent (not OverviewCard)", () => {
	const content = read(
		"src/renderer/src/features/chat/components/chat-content.tsx",
	);
	const overview = read(
		"src/renderer/src/features/chat/components/overview/overview-card.tsx",
	);
	assert.match(content, /useGoalStallObserver\(\{/);
	assert.match(content, /useWireGoalUndoGuard\(\{/);
	assert.doesNotMatch(overview, /useGoalStallObserver\(/);
	assert.doesNotMatch(overview, /useWireGoalUndoGuard\(/);
});

test("useGoalStallObserver stays silent on mount and fires once per false->true transition with protocol matching", async (t) => {
	const notes = [];
	function Probe({ sessionId, frontend }) {
		mod.useGoalStallObserver({
			sessionId,
			frontend,
			onNote: (note) => notes.push(note),
		});
		return null;
	}

	// Arriving on an already-stalled session stays silent
	const { render } = await mountOverview(
		t,
		createElement(Probe, {
			sessionId: "s-1",
			frontend: {
				session_id: "s-1",
				goal: "Finish",
				goal_status: "active",
				goal_judge: { state: "stalled", reason: "judge could not decide" },
			},
		}),
	);
	assert.equal(notes.length, 0);

	// Active -> stalled fires once
	await render(
		createElement(Probe, {
			sessionId: "s-1",
			frontend: {
				session_id: "s-1",
				goal: "Finish",
				goal_status: "active",
				goal_judge: { state: "working" },
			},
		}),
	);
	await render(
		createElement(Probe, {
			sessionId: "s-1",
			frontend: {
				session_id: "s-1",
				goal: "Finish",
				goal_status: "active",
				goal_judge: {
					state: "stalled",
					reason: "stopped after 12 continuations",
				},
			},
		}),
	);
	assert.deepEqual(notes, [
		"goal stalled: stopped after 12 continuations — send a message to continue",
	]);

	// Cold arrival: frontend starts null then hydrates already-stalled -> MUST stay silent (M6).
	const coldNotes = [];
	function ColdProbe({ sessionId, frontend }) {
		mod.useGoalStallObserver({
			sessionId,
			frontend,
			onNote: (note) => coldNotes.push(note),
		});
		return null;
	}
	const coldMount = await mountOverview(
		t,
		createElement(ColdProbe, { sessionId: "s-cold", frontend: null }),
	);
	assert.equal(coldNotes.length, 0);
	await coldMount.render(
		createElement(ColdProbe, {
			sessionId: "s-cold",
			frontend: {
				session_id: "s-cold",
				goal: "Finish",
				goal_status: "active",
				goal_judge: { state: "stalled", reason: "judge could not decide" },
			},
		}),
	);
	assert.equal(
		coldNotes.length,
		0,
		"cold hydration into an already-stalled session must not falsely emit goalStalledNote",
	);
	// Switching to a second already-stalled session also stays silent.
	await coldMount.render(
		createElement(ColdProbe, {
			sessionId: "s-cold-2",
			frontend: {
				session_id: "s-cold-2",
				goal: "Other",
				goal_status: "active",
				goal_judge: { state: "stalled", reason: "judge could not decide" },
			},
		}),
	);
	assert.equal(coldNotes.length, 0);

	// Protocol matching stays independent of locale overrides
	const prevLocale = mod.currentLocale();
	mod.setLocale("xx-test");
	mod.registerCatalogue("xx-test", {
		"ui.chat.composer.composer_status_row.judge_could_not_decide": "localized",
	});
	try {
		assert.deepEqual(mod.goalJudgeStall("judge could not decide"), {
			code: "judge_could_not_decide",
		});
		assert.deepEqual(mod.goalJudgeStall("stopped after 12 continuations"), {
			code: "continuation_cap",
			count: "12",
		});
	} finally {
		mod.clearRegisteredCatalogues();
		mod.setLocale(prevLocale);
	}
});

test("useWireGoalUndoGuard observes wire goal, retires pending Undo toasts on new goal, and releases on unmount", async (t) => {
	globalThis.__overviewDismissedToasts = [];
	function Probe({ sessionId, frontend }) {
		mod.useWireGoalUndoGuard({ sessionId, frontend });
		return null;
	}

	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	t.after(async () => {
		await act(async () => root.unmount());
		host.remove();
	});

	await act(async () => {
		root.render(
			createElement(Probe, {
				sessionId: "s-undo",
				frontend: { session_id: "s-undo", goal: "" },
			}),
		);
	});
	assert.equal(mod.observedWireGoal("s-undo"), "");

	mod.registerPendingGoalUndo("s-undo", 42);
	await act(async () => {
		root.render(
			createElement(Probe, {
				sessionId: "s-undo",
				frontend: { session_id: "s-undo", goal: "Newer goal from wire" },
			}),
		);
	});
	assert.equal(mod.observedWireGoal("s-undo"), "Newer goal from wire");
	assert.deepEqual(globalThis.__overviewDismissedToasts, [42]);

	await act(async () => root.unmount());
	assert.equal(
		mod.observedWireGoal("s-undo"),
		null,
		"unmounted session must report null (unwatched), never empty string",
	);
});

test("loopAffordance stops running loops and keeps settled loops strictly local", () => {
	assert.equal(
		mod.loopAffordance({ status: "running", completed: 1 }).args,
		mod.LOOP_STOP_ARGS,
	);
	assert.equal(
		mod.loopAffordance({ status: "judging", completed: 1 }).args,
		mod.LOOP_STOP_ARGS,
	);
	assert.equal(
		mod.loopAffordance({ status: "cancelled", completed: 1 }).args,
		null,
	);
	assert.equal(
		mod.loopAffordance({ status: "achieved", completed: 3 }).args,
		null,
	);
});

test("job, monitor, and wake cancel popovers/dialogs stay hoisted outside length > 0 gates", () => {
	const sections = read(
		"src/renderer/src/features/chat/components/overview/overview-run-sections.tsx",
	);
	assert.match(
		sections,
		/const jobCancel = useJobCancel\(\{ sessionId, controls: jobControls \}\);[\s\S]*?<JobCancelPopover \{\.\.\.jobCancel\.popover\} \/>/,
	);
	assert.match(
		sections,
		/const monitorCancel = useMonitorCancel\(\{[\s\S]*?\}\);[\s\S]*?<MonitorCancelDialog \{\.\.\.monitorCancel\.dialog\} \/>/,
	);
	assert.match(
		sections,
		/const wakeCancel = useWakeCancel\(\{[\s\S]*?\}\);[\s\S]*?<WakeCancelPopover \{\.\.\.wakeCancel\.popover\} \/>/,
	);
});

test("preserved composer focus, scroll-button, empty-chat connect card, and /goal --history invariants", () => {
	assert.equal(mod.shouldRestoreComposerFocus(null, false), false);
	assert.equal(
		mod.shouldRestoreComposerFocus({ isConnected: true }, false),
		false,
	);
	assert.equal(
		mod.shouldRestoreComposerFocus({ isConnected: false }, true),
		false,
	);
	assert.equal(
		mod.shouldRestoreComposerFocus({ isConnected: false }, false),
		true,
	);

	const scrollBtn = read(
		"src/renderer/src/features/chat/components/scroll-to-bottom-button.tsx",
	);
	assert.match(
		scrollBtn,
		/visible \? "pointer-events-auto" : "pointer-events-none"/,
	);

	const messageInput = read(
		"src/renderer/src/shared/components/composer/message-input.tsx",
	);
	assert.doesNotMatch(messageInput, /ComposerStatusRow/);
	assert.doesNotMatch(messageInput, /data-lo-composer-activity-slot/);
	assert.match(
		messageInput,
		/\{noProvider \? \(\s*(?:\/\*[\s\S]*?\*\/\s*)?<div[^>]*>\s*<ConnectProviderCard \/>/,
	);

	const dispatch = read(
		"src/renderer/src/features/chat/components/slash-dispatch.ts",
	);
	assert.match(dispatch, /else if \(result\.kind === "block"\)/);
});

test("Wave 1 remediation guards: focus fallback, glass-overlay attrs, switch roles, loop.status guard, and ask toggle", async (t) => {
	const store = mod.useUiPreferencesStore;
	store.setState({
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});

	// 1. Expanded OverviewCard carries tabIndex=-1 (M2) and conditional data-glass-overlay (B2).
	const mounted = await mountOverview(
		t,
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({ tier: "overlay", yieldedToCanvas: false }),
		),
	);
	const overlayCard = mounted.host.querySelector(
		'[data-overview-card="expanded"]',
	);
	assert.ok(overlayCard);
	assert.equal(overlayCard.getAttribute("tabindex"), "-1");
	assert.equal(overlayCard.getAttribute("data-glass-overlay"), "");

	await mounted.render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({ tier: "sibling", yieldedToCanvas: false }),
		),
	);
	const siblingCard = mounted.host.querySelector(
		'[data-overview-card="expanded"]',
	);
	assert.equal(siblingCard?.getAttribute("data-glass-overlay"), null);

	// 2. Customize popover uses valid role="switch" (never role="menuitemcheckbox", m2).
	const overviewSrc = read(
		"src/renderer/src/features/chat/components/overview/overview-card.tsx",
	);
	assert.doesNotMatch(overviewSrc, /role="menuitemcheckbox"/);
	assert.match(overviewSrc, /role="switch"/);

	// 3. OverviewLoopSection with missing/undefined loop.status renders null (never literal "undefined", D10).
	const loopMount = await mountOverview(
		t,
		createElement(mod.OverviewLoopSection, {
			frontend: { session_id: "s-loop", loop: {} },
		}),
	);
	assert.equal(loopMount.host.textContent, "");

	// 4. OverviewAsksSection toggles/minimizes AskBar when already expanded (m3).
	let toggleCount = 0;
	let focusCount = 0;
	const askRow = {
		ask: {
			ask_id: "a-1",
			questions: [{ id: "q1", question: "Proceed?" }],
			status: "open",
		},
		canAnswer: true,
	};
	const askMount = await mountOverview(
		t,
		createElement(mod.OverviewAsksSection, {
			askView: {
				published: true,
				rows: [askRow],
				open: 1,
				waiting: 1,
				delivering: 0,
				head: askRow,
			},
			askExpanded: true,
			sessionUnreadUpdates: 0,
			fleetAsksOutstanding: 1,
			onToggleAsks: () => {
				toggleCount += 1;
			},
			onFocusAsk: () => {
				focusCount += 1;
			},
			onOpenFleetAsks: () => {},
		}),
	);
	const askBtn = askMount.host.querySelector("[data-lo-ask-item-toggle]");
	assert.ok(askBtn);
	await act(async () => {
		askBtn.click();
	});
	assert.equal(toggleCount, 1, "clicking expanded ask row toggles/minimizes");
	assert.equal(focusCount, 0);
});
