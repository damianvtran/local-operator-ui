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
import { setTimeout as sleep } from "node:timers/promises";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const dom = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost/#/chat",
});
const savedGlobals = {
	Event: globalThis.Event,
	CustomEvent: globalThis.CustomEvent,
};
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Element = dom.window.Element;
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
// The wake focus handoff watches the DOM; our synthetic ids are selector-safe.
globalThis.MutationObserver = dom.window.MutationObserver;
globalThis.CSS = { escape: (value) => String(value) };
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.getComputedStyle = dom.window.getComputedStyle;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
if (typeof globalThis.DOMRect === "undefined") {
	globalThis.DOMRect = class DOMRect {
		constructor(x = 0, y = 0, width = 0, height = 0) {
			this.x = x;
			this.y = y;
			this.width = width;
			this.height = height;
			this.top = y;
			this.left = x;
			this.right = x + width;
			this.bottom = y + height;
		}
		static fromRect(rect = {}) {
			return new DOMRect(rect.x, rect.y, rect.width, rect.height);
		}
	};
}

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

after(() => {
	dom.window.close();
	globalThis.Event = savedGlobals.Event;
	globalThis.CustomEvent = savedGlobals.CustomEvent;
});

const bundle = await build({
	stdin: {
		contents: `
			export {
				OVERVIEW_BALANCED_ENTER_PX,
				OVERVIEW_BALANCED_EXIT_PX,
				OVERVIEW_BALANCED_MIN_MEASURE_PX,
				OVERVIEW_CARD_CONTENT_GAP_PX,
				OVERVIEW_CARD_END_INSET_PX,
				OVERVIEW_CARD_WIDTH_PX,
				OVERVIEW_CUSTOMIZE_GROUPS,
				OVERVIEW_DEFAULT_MEASURE_PX,
				OVERVIEW_GUTTER_ENTER_PX,
				OVERVIEW_GUTTER_EXIT_PX,
				OVERVIEW_GUTTER_RESERVE_PX,
				OVERVIEW_OVERLAY_EXIT_PX,
				OverviewCard,
				GOAL_CLEAR_ARGS,
				GOAL_COMMAND,
				GOAL_DISMISS_ARGS,
				GOAL_DONE_ARGS,
				LOOP_COMMAND,
				LOOP_STOP_ARGS,
				defaultOverviewSectionEnabled,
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
				resolveOverviewBalancedMeasure,
				resolveOverviewCardTier,
				resolveOverviewDisplayMode,
				retirePendingGoalUndos,
				useGoalStallObserver,
				useWireGoalUndoGuard,
			} from "./src/renderer/src/features/chat/components/overview";
			export {
				OVERVIEW_CHEVRON_CLOSE_LINGER_MS,
				OverviewSectionHeader,
			} from "./src/renderer/src/features/chat/components/overview/overview-section-shell";
			export { OverviewLoopSection } from "./src/renderer/src/features/chat/components/overview/overview-goals-loop-sections";
			export {
				OverviewAsksSection,
				OverviewProjectsSection,
			} from "./src/renderer/src/features/chat/components/overview/overview-projects-asks-sections";
			export {
				OverviewFilesSection,
				OverviewPrsSection,
			} from "./src/renderer/src/features/chat/components/overview/overview-prs-files-sections";
			export {
				OverviewMcpSection,
				OverviewSubagentsSection,
				OverviewTodosSection,
			} from "./src/renderer/src/features/chat/components/overview/overview-run-sections";
			export { RunDetailSubagents } from "./src/renderer/src/features/chat/components/run-details/run-detail-subagents";
			export {
				SUBAGENT_FAILURE_ATTENTION_S,
				onScreenFailures,
				overviewSubagentSlices,
				panelSlice,
				visibleFailures,
			} from "./src/renderer/src/features/chat/components/run-details/run-detail-model";
			export { shouldRestoreComposerFocus } from "./src/renderer/src/features/chat/components/composer-focus";
			export { deriveRunDetails } from "./src/renderer/src/features/chat/components/run-details/run-detail-model";
			export { clearWakeLanding } from "./src/renderer/src/features/chat/components/run-details/use-wake-cancel";
			export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";
			export {
				OVERVIEW_SECTION_IDS,
				useUiPreferencesStore,
			} from "./src/renderer/src/shared/store/ui-preferences-store";
			export { goalJudgeStall } from "./src/shared/goal-judge-stall";
			export { openWorkspaceCanvasView } from "./src/renderer/src/shared/keymap/workspace-panel-actions";
			export { useCanvasStore } from "./src/renderer/src/shared/store/canvas-store";
			export {
				clearRegisteredCatalogues,
				currentLocale,
				registerCatalogue,
				setLocale,
				t as translate,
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
						export const sendDesktopDiagnostics = () => {};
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
	return {
		tier: "balanced",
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
			sessionId: "s-overview-1",
			press: () => {},
			pressKey: async () => false,
			cancel: () => {},
			reload: async () => false,
			pendingName: null,
			refusalFor: () => null,
			failureFor: () => null,
			clearFailure: () => {},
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
		canvasFileCount: 0,
		codeRows: [],
		codeTotal: 0,
		codeNeedsAttention: false,
		projectsCapable: false,
		onOpenBrowser: () => {},
		onOpenConsole: () => {},
		onOpenFiles: () => {},
		onOpenIndexedFile: () => {},
		onOpenCodeReview: () => {},
		onOpenProject: () => {},
		onOpenGoalsHistory: () => {},
		onOpenSubagent: () => {},
		onToggleAsks: () => {},
		onOpenUpdates: undefined,
		onOpenFleetAsks: () => {},
		...overrides,
	};
}

async function mountOverview(t, element, seedQuery) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	if (seedQuery) {
		seedQuery(client);
	}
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
	return { host, render, client };
}

test("3-tier responsive layout resolves gutter, balanced, and overlay with 12px hysteresis and symmetric measure", () => {
	// Constants pin exact floating gutter geometry
	assert.equal(mod.OVERVIEW_CARD_WIDTH_PX, 264);
	assert.equal(mod.OVERVIEW_CARD_END_INSET_PX, 14);
	assert.equal(mod.OVERVIEW_CARD_CONTENT_GAP_PX, 12);
	assert.equal(mod.OVERVIEW_GUTTER_RESERVE_PX, 290);
	assert.equal(mod.OVERVIEW_DEFAULT_MEASURE_PX, 810);
	assert.equal(mod.OVERVIEW_BALANCED_MIN_MEASURE_PX, 600);
	assert.equal(mod.OVERVIEW_GUTTER_ENTER_PX, 1390);
	assert.equal(mod.OVERVIEW_GUTTER_EXIT_PX, 1378);
	assert.equal(mod.OVERVIEW_BALANCED_ENTER_PX, 1180);
	assert.equal(mod.OVERVIEW_BALANCED_EXIT_PX, 1168);
	assert.equal(mod.OVERVIEW_OVERLAY_EXIT_PX, 1192);

	// Initial resolution (current === null)
	assert.equal(mod.resolveOverviewCardTier(1600, null), "gutter");
	assert.equal(mod.resolveOverviewCardTier(1390, null), "gutter");
	assert.equal(mod.resolveOverviewCardTier(1389, null), "balanced");
	assert.equal(mod.resolveOverviewCardTier(1180, null), "balanced");
	assert.equal(mod.resolveOverviewCardTier(1179, null), "overlay");
	assert.equal(mod.resolveOverviewCardTier(0, null), "overlay");

	// Hysteresis between gutter (enter >= 1390, exit < 1378) and balanced
	assert.equal(mod.resolveOverviewCardTier(1389, "gutter"), "gutter");
	assert.equal(mod.resolveOverviewCardTier(1378, "gutter"), "gutter");
	assert.equal(mod.resolveOverviewCardTier(1377, "gutter"), "balanced");
	assert.equal(mod.resolveOverviewCardTier(1378, "balanced"), "balanced");
	assert.equal(mod.resolveOverviewCardTier(1389, "balanced"), "balanced");
	assert.equal(mod.resolveOverviewCardTier(1390, "balanced"), "gutter");

	// Hysteresis between balanced (exit < 1168) and overlay (exit >= 1192)
	assert.equal(mod.resolveOverviewCardTier(1179, "balanced"), "balanced");
	assert.equal(mod.resolveOverviewCardTier(1168, "balanced"), "balanced");
	assert.equal(mod.resolveOverviewCardTier(1167, "balanced"), "overlay");
	assert.equal(mod.resolveOverviewCardTier(1180, "overlay"), "overlay");
	assert.equal(mod.resolveOverviewCardTier(1191, "overlay"), "overlay");
	assert.equal(mod.resolveOverviewCardTier(1192, "overlay"), "balanced");

	// Direct jumps across two tiers
	assert.equal(mod.resolveOverviewCardTier(900, "gutter"), "overlay");
	assert.equal(mod.resolveOverviewCardTier(1500, "overlay"), "gutter");

	// Symmetric balanced measure stays dead-center with 12px card clearance
	assert.equal(mod.resolveOverviewBalancedMeasure(1180), 600);
	assert.equal(mod.resolveOverviewBalancedMeasure(1252), 672);
	assert.equal(mod.resolveOverviewBalancedMeasure(1324), 744);
	assert.equal(mod.resolveOverviewBalancedMeasure(1389), 809);
	assert.equal(mod.resolveOverviewBalancedMeasure(1390), 810);
	assert.equal(mod.resolveOverviewBalancedMeasure(1500), 810);
	assert.equal(mod.resolveOverviewBalancedMeasure(1100), 600);
	assert.equal(mod.resolveOverviewBalancedMeasure(0), 810);
	assert.equal(mod.resolveOverviewBalancedMeasure(-50), 810);
	assert.equal(mod.resolveOverviewBalancedMeasure(Number.NaN), 810);
});

test("ChatContent ResizeObserver observes outer chatColumnRef, wires balanced measure, and stylesheet scopes composer band", () => {
	const content = read(
		"src/renderer/src/features/chat/components/chat-content.tsx",
	);
	assert.match(
		content,
		/const column = chatColumnRef\.current;[\s\S]*?const colWidth = column\.getBoundingClientRect\(\)\.width;[\s\S]*?resolveOverviewCardTier\(/,
		"overview tier must measure chatColumnRef (outer column) to avoid layout oscillation",
	);
	assert.match(content, /if \(column\) observer\.observe\(column\);/);
	assert.doesNotMatch(
		content,
		/observer\.observe\(chatContainerRef\.current\)/,
		"must never observe inner chatContainerRef for OverviewCard tier",
	);
	assert.match(content, /data-overview-balanced=/);
	assert.match(content, /resolveOverviewBalancedMeasure\(/);

	const css = read("src/renderer/src/styles/index.css");
	assert.match(
		css,
		/\[data-overview-balanced="true"\]\s+\[data-lo-composer-band\]\s*\{[\s\S]*?max-width:\s*calc\(var\(--lo-chat-measure\)\s*\+\s*48px\);[\s\S]*?margin-inline:\s*auto;/,
		"styles/index.css must constrain and center [data-lo-composer-band] in balanced tier",
	);
});

test("sparse overviewCardSections hides todos by default and persists only non-default overrides", () => {
	const store = mod.useUiPreferencesStore;
	store.getState().resetOverviewCardSections();
	assert.deepEqual(store.getState().overviewCardSections, {});
	assert.equal(mod.hasOverviewSectionOverrides({}), false);

	for (const id of mod.OVERVIEW_SECTION_IDS) {
		const expected = id !== "todos";
		assert.equal(mod.defaultOverviewSectionEnabled(id), expected);
		assert.equal(
			mod.isOverviewSectionEnabled(store.getState().overviewCardSections, id),
			expected,
		);
	}

	// Opting into default-hidden `todos` stores `{ todos: true }`
	store.getState().setOverviewCardSection("todos", true);
	assert.deepEqual(store.getState().overviewCardSections, { todos: true });
	assert.equal(
		mod.isOverviewSectionEnabled(
			store.getState().overviewCardSections,
			"todos",
		),
		true,
	);
	assert.equal(
		mod.hasOverviewSectionOverrides(store.getState().overviewCardSections),
		true,
	);

	// Returning `todos` to default-hidden deletes the sparse key back to `{}`
	store.getState().setOverviewCardSection("todos", false);
	assert.deepEqual(store.getState().overviewCardSections, {});
	assert.equal(mod.hasOverviewSectionOverrides({}), false);

	// Explicit default-matching entries do not count as overrides
	assert.equal(
		mod.hasOverviewSectionOverrides({ mcp: true, todos: false }),
		false,
	);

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
	store.getState().setOverviewCardSection("todos", true);
	store.getState().resetOverviewCardSections();
	assert.deepEqual(store.getState().overviewCardSections, {});
	assert.equal(mod.isOverviewSectionEnabled({}, "todos"), false);
	assert.equal(mod.isOverviewSectionEnabled({}, "quickLinks"), true);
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
	// Docked canvas on balanced/gutter keeps Overview visible.
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: true,
			tier: "balanced",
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
	// Overlay Right Canvas yields balanced Overview (M4).
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: true,
			tier: "balanced",
			canvasOverlay: true,
		}),
		true,
	);
	// Closed Right Canvas with canvasOverlay=true does NOT yield a balanced Overview.
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: false,
			tier: "balanced",
			canvasOverlay: true,
		}),
		false,
	);
	// Empty New Chat draft splash yields balanced/gutter Overview for dead-center symmetry (D9).
	assert.equal(
		mod.isOverviewYieldedToCanvas({
			rightCanvasOpen: false,
			tier: "balanced",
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
	// Canvas narrowed back to balanced or closed → automatically restored from persisted prefs.
	assert.equal(
		mod.resolveOverviewDisplayMode({
			overviewCardOpen: true,
			overviewCardMinimized: false,
			yieldedToCanvas: false,
			overlayPeek: false,
		}),
		"expanded",
	);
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

	// Mounted <OverviewCard> proof: never renders in-flow [data-overview-sibling-slot],
	// always floats at end-3.5 (clearing the far-right 8px scrollbar) at w-[264px],
	// and keeps persisted overviewCardOpen/overviewCardMinimized untouched.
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
				tier: "balanced",
				yieldedToCanvas: false,
				overlayPeek: false,
			}),
		),
	);
	const balancedCard = host.querySelector('[data-overview-card="expanded"]');
	assert.ok(
		balancedCard,
		"initially visible in balanced tier before wide canvas opens",
	);
	assert.equal(
		host.querySelector("[data-overview-sibling-slot]"),
		null,
		"balanced tier must NEVER wrap OverviewCard in an in-flow sibling slot",
	);
	assert.ok(balancedCard.className.includes("absolute"));
	assert.ok(balancedCard.className.includes("end-3.5"));
	assert.ok(balancedCard.className.includes("w-[264px]"));

	// Gutter tier also renders floating at end-3.5 w-[264px] with no sibling slot.
	await render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				tier: "gutter",
				yieldedToCanvas: false,
				overlayPeek: false,
			}),
		),
	);
	const gutterCard = host.querySelector('[data-overview-card="expanded"]');
	assert.ok(gutterCard);
	assert.equal(host.querySelector("[data-overview-sibling-slot]"), null);
	assert.ok(gutterCard.className.includes("absolute"));
	assert.ok(gutterCard.className.includes("end-3.5"));
	assert.ok(gutterCard.className.includes("w-[264px]"));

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
	assert.equal(host.querySelector("[data-overview-sibling-slot]"), null);
	assert.ok(peekSheet.hasAttribute("data-lo-floating"));
	assert.ok(peekSheet.className.includes("end-3.5"));
	assert.ok(peekSheet.className.includes("w-[min(264px,calc(100%-28px))]"));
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

	// 3. Closing canvas returns chat to balanced -> automatically restores Overview.
	await render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				tier: "balanced",
				yieldedToCanvas: false,
				overlayPeek: false,
			}),
		),
	);
	assert.ok(
		host.querySelector('[data-overview-card="expanded"]'),
		"restores automatically once canvas narrows to balanced or closes",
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

test("Overview Goals heading and objective both open the conversation's Goals canvas", async (t) => {
	const conversationId = "synthetic-goals";
	mod.useUiPreferencesStore.setState({
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
	const { host } = await mountOverview(
		t,
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				conversationId,
				frontend: {
					session_id: conversationId,
					goal: "Check the ledger",
					goal_status: "active",
				},
				onOpenGoalsHistory: () =>
					mod.openWorkspaceCanvasView("goals", conversationId),
			}),
		),
	);
	const heading = Array.from(
		host.querySelectorAll('[data-overview-section="goals"] button'),
	).find((b) => b.textContent === "Goal");
	const objective = host.querySelector("[data-overview-goal-text]");
	for (const trigger of [heading, objective]) {
		await act(async () => mod.openWorkspaceCanvasView("files", conversationId));
		assert.equal(
			mod.useCanvasStore.getState().conversations[conversationId].activeTabId,
			"files",
		);
		await act(async () => trigger.click());
		assert.equal(
			mod.useCanvasStore.getState().conversations[conversationId].activeTabId,
			"goals",
		);
	}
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

	// To-dos stays hidden by default even when items exist
	assert.equal(host.querySelector('[data-overview-section="todos"]'), null);

	// Healthy MCP collapses to unified 1-line header (`MCP servers` + count `2`)
	const mcpSummary = host.querySelector("[data-overview-mcp-summary]");
	assert.ok(mcpSummary);
	assert.equal(mcpSummary.getAttribute("aria-expanded"), "false");
	assert.match(mcpSummary.textContent, /MCP servers/);
	assert.match(mcpSummary.textContent, /2/);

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

test("job and wake cancel popovers stay hoisted outside length > 0 gates", () => {
	const sections = read(
		"src/renderer/src/features/chat/components/overview/overview-run-sections.tsx",
	);
	assert.match(
		sections,
		/const jobCancel = useJobCancel\(\{ sessionId, controls: jobControls \}\);[\s\S]*?<JobCancelPopover \{\.\.\.jobCancel\.popover\} \/>/,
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
	assert.equal(overlayCard.getAttribute("data-glass-panel"), null);

	await mounted.render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({ tier: "balanced", yieldedToCanvas: false }),
		),
	);
	const balancedCard = mounted.host.querySelector(
		'[data-overview-card="expanded"]',
	);
	assert.equal(balancedCard?.getAttribute("data-glass-overlay"), null);
	assert.equal(balancedCard?.getAttribute("data-glass-panel"), "subtle");
	assert.equal(balancedCard?.getAttribute("data-glass-block"), null);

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

test("hover-only right chevron removes leading chevrons and runs idle -> open -> closing (450ms) -> idle state machine", async (t) => {
	assert.equal(mod.OVERVIEW_CHEVRON_CLOSE_LINGER_MS, 450);
	let expanded = false;
	const makeEl = (isExpanded) =>
		createElement(mod.OverviewSectionHeader, {
			title: "Subagents",
			count: 21,
			collapsible: true,
			expanded: isExpanded,
			onToggle: () => {
				expanded = !expanded;
			},
		});

	const { host, render } = await mountOverview(t, makeEl(false));
	const btn = host.querySelector("button");
	assert.ok(btn);
	assert.equal(btn.getAttribute("aria-expanded"), "false");
	// Zero leading chevrons: title span is the first child, count badge next, chevron on right.
	assert.equal(btn.firstElementChild?.tagName, "SPAN");
	assert.equal(btn.firstElementChild?.textContent, "Subagents");
	const svgs = btn.querySelectorAll("svg");
	assert.equal(svgs.length, 1, "must render exactly one right chevron");
	const chevron = btn.querySelector("[data-overview-section-chevron]");
	assert.ok(chevron);
	assert.equal(chevron.getAttribute("data-overview-section-chevron"), "idle");
	const idleClass = chevron.getAttribute("class") ?? "";
	assert.ok(idleClass.includes("opacity-0"));
	assert.ok(idleClass.includes("group-hover/sechdr:opacity-100"));
	assert.ok(idleClass.includes("group-focus-visible/sechdr:opacity-100"));
	assert.ok(idleClass.includes("[@media(hover:none)]:opacity-70"));

	// Open -> visible + rotated
	await render(makeEl(true));
	const openChevron = host.querySelector("[data-overview-section-chevron]");
	assert.equal(
		openChevron?.getAttribute("data-overview-section-chevron"),
		"open",
	);
	const openClass = openChevron?.getAttribute("class") ?? "";
	assert.ok(openClass.includes("rotate-90"));
	assert.ok(openClass.includes("opacity-100"));

	// Close (true -> false) -> closing linger state with opacity-100 for 450ms
	await render(makeEl(false));
	const closingChevron = host.querySelector("[data-overview-section-chevron]");
	assert.equal(
		closingChevron?.getAttribute("data-overview-section-chevron"),
		"closing",
	);
	assert.ok(
		(closingChevron?.getAttribute("class") ?? "").includes("opacity-100"),
	);

	// Wait past 450ms -> fades back to idle
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 520));
	});
	assert.equal(
		host
			.querySelector("[data-overview-section-chevron]")
			?.getAttribute("data-overview-section-chevron"),
		"idle",
	);

	// Re-opening mid-linger cancels pending timer cleanly and stays open
	await render(makeEl(true));
	await render(makeEl(false));
	assert.equal(
		host
			.querySelector("[data-overview-section-chevron]")
			?.getAttribute("data-overview-section-chevron"),
		"closing",
	);
	await render(makeEl(true));
	assert.equal(
		host
			.querySelector("[data-overview-section-chevron]")
			?.getAttribute("data-overview-section-chevron"),
		"open",
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 520));
	});
	assert.equal(
		host
			.querySelector("[data-overview-section-chevron]")
			?.getAttribute("data-overview-section-chevron"),
		"open",
	);
});

test("Quick Links omits Projects, todos auto-collapses when all done, and Overview body enables top+bottom scroll fades", async (t) => {
	const store = mod.useUiPreferencesStore;
	store.setState({
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});

	const allDoneTodos = mod.deriveRunDetails({
		todos: [
			{
				name: "Phase 1",
				items: [
					{ text: "Finished task A", status: "done" },
					{ text: "Finished task B", status: "done" },
				],
			},
		],
		jobs: [],
		wakes: [],
		monitors: [],
	});

	const { host, render } = await mountOverview(
		t,
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				projectsCapable: true,
				runDetails: allDoneTodos,
			}),
		),
	);

	// Only 4 Quick Links (Browser, Console, Files, Review) — Projects removed
	const quickLinks = Array.from(
		host.querySelectorAll("[data-overview-quick-link]"),
		(el) => el.getAttribute("data-overview-quick-link"),
	);
	assert.deepEqual(quickLinks, ["browser", "console", "files", "review"]);

	// Top & bottom scroll fade enabled on [data-overview-body] (NOT bottom-only)
	const body = host.querySelector("[data-overview-body]");
	assert.ok(body);
	assert.equal(body.getAttribute("data-lo-pane-edge-cues"), "");

	// To-dos hidden by default
	assert.equal(host.querySelector('[data-overview-section="todos"]'), null);

	// Opt into To-dos: when openTodos === 0, starts collapsed and reveals settled rows directly on 1st click
	await act(async () => {
		store.getState().setOverviewCardSection("todos", true);
	});
	await render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				projectsCapable: true,
				runDetails: allDoneTodos,
			}),
		),
	);
	const todosSection = host.querySelector('[data-overview-section="todos"]');
	assert.ok(todosSection);
	const todosHeader = todosSection.querySelector("button[aria-expanded]");
	assert.ok(todosHeader);
	assert.equal(todosHeader.getAttribute("aria-expanded"), "false");
	assert.equal(todosSection.querySelectorAll("li").length, 0);

	await act(async () => {
		todosHeader.click();
	});
	assert.equal(todosHeader.getAttribute("aria-expanded"), "true");
	assert.equal(
		todosSection.querySelectorAll("li").length,
		2,
		"expanding all-done todos must reveal settled items directly without a second click",
	);
	assert.doesNotMatch(todosSection.textContent ?? "", /Show \d+ completed/);
	await act(async () => {
		store.getState().resetOverviewCardSections();
	});
});

test("Subagents and Pull requests auto-collapse when settled and reveal settled rows immediately on 1st expand", async (t) => {
	// 1. All-completed subagents (6 finished): starts collapsed; 1st click reveals 5 + See all
	const completedDetails = mod.deriveRunDetails({
		todos: [],
		jobs: Array.from({ length: 6 }, (_, idx) => ({
			id: `sub-${idx + 1}`,
			type: "task",
			status: "completed",
			label: `worker-${idx + 1}`,
			session_id: `child-s-${idx + 1}`,
			started_at: 1000 + idx,
			ended_at: 2000 + idx,
		})),
		wakes: [],
		monitors: [],
	});
	const subMount = await mountOverview(
		t,
		createElement(mod.OverviewSubagentsSection, {
			details: completedDetails,
			sessionId: "s-sub-1",
			childrenOpenable: true,
			onOpenSubagent: () => {},
		}),
	);
	const subHeader = subMount.host.querySelector("button[aria-expanded]");
	assert.ok(subHeader);
	assert.equal(subHeader.getAttribute("aria-expanded"), "false");
	assert.equal(
		subMount.host.querySelectorAll("[data-overview-subagent-row]").length,
		0,
	);

	await act(async () => {
		subHeader.click();
	});
	assert.equal(subHeader.getAttribute("aria-expanded"), "true");
	assert.equal(
		subMount.host.querySelectorAll("[data-overview-subagent-row]").length,
		5,
		"1st expand must immediately display capped settled subagents instead of a Show N finished button",
	);
	assert.doesNotMatch(subMount.host.textContent ?? "", /Show \d+ finished/);
	const seeAllBtn = Array.from(subMount.host.querySelectorAll("button")).find(
		(b) => b.textContent?.trim() === "See all",
	);
	assert.ok(seeAllBtn);
	await act(async () => {
		seeAllBtn.click();
	});
	assert.equal(
		subMount.host.querySelectorAll("[data-overview-subagent-row]").length,
		6,
	);

	// 2. Settled-failed subagent (0 running): starts collapsed with danger badge, expands to show failure
	const failedDetails = mod.deriveRunDetails({
		todos: [],
		jobs: [
			{
				id: "sub-fail",
				type: "task",
				status: "failed",
				label: "failing-worker",
				session_id: "child-fail",
				started_at: 1000,
				ended_at: 2000,
			},
		],
		wakes: [],
		monitors: [],
	});
	const failMount = await mountOverview(
		t,
		createElement(mod.OverviewSubagentsSection, {
			details: failedDetails,
			sessionId: "s-sub-fail",
			childrenOpenable: true,
			onOpenSubagent: () => {},
		}),
	);
	const failHeader = failMount.host.querySelector("button[aria-expanded]");
	assert.ok(failHeader);
	assert.equal(failHeader.getAttribute("aria-expanded"), "false");
	assert.ok(
		failHeader.innerHTML.includes("bg-danger-wash"),
		"settled failure must keep danger badge tone while collapsed",
	);

	// 3. Pull requests: all merged (6 rows) starts collapsed; 1st expand shows 5 + See all
	const makePrRow = (num, state = "merged") => ({
		key: `github.com/acme/repo#${num}`,
		url: `https://github.com/acme/repo/pull/${num}`,
		forge: "github",
		host: "github.com",
		project: "acme/repo",
		number: num,
		relation: "opened",
		via: null,
		acted: [],
		mention: { sources: ["assistant"], count: 1, last_at: 1700000000 },
		link_only: false,
		lanes: [],
		fetched_at: 1700000000,
		stale: false,
		refresh_error: null,
		fetch_state: "ready",
		summary: {
			state,
			draft: false,
			title: `PR title ${num}`,
			head_sha: "abc1234",
			head_ref: `feat/pr-${num}`,
			base_ref: "main",
			author: "alice",
			body_excerpt: `Details for PR ${num}`,
			ci: { status: "success", total: 4, passed: 4, failed: 0, pending: 0 },
			updated_at: 1700000000,
			comments: 1,
		},
	});
	const mergedRows = Array.from({ length: 6 }, (_, i) =>
		makePrRow(100 + i, "merged"),
	);
	const prMount = await mountOverview(
		t,
		createElement(mod.OverviewPrsSection, {
			sessionId: "s-pr-1",
			enabled: true,
			codeRows: mergedRows,
			codeTotal: 6,
			codeNeedsAttention: false,
			onOpenCodeReview: () => {},
		}),
	);
	const prHeader = prMount.host.querySelector("button[aria-expanded]");
	assert.ok(prHeader);
	assert.equal(prHeader.getAttribute("aria-expanded"), "false");
	assert.equal(
		prMount.host.querySelectorAll("[data-overview-pr-row]").length,
		0,
	);

	await act(async () => {
		prHeader.click();
	});
	assert.equal(prHeader.getAttribute("aria-expanded"), "true");
	assert.equal(
		prMount.host.querySelectorAll("[data-overview-pr-row]").length,
		5,
	);

	// 4. Open + merged PRs auto-expand showing ONLY open PRs + See all
	const mixedRows = [makePrRow(201, "open"), makePrRow(202, "merged")];
	const mixedPrMount = await mountOverview(
		t,
		createElement(mod.OverviewPrsSection, {
			sessionId: "s-pr-2",
			enabled: true,
			codeRows: mixedRows,
			codeTotal: 2,
			codeNeedsAttention: false,
			onOpenCodeReview: () => {},
		}),
	);
	const mixedHeader = mixedPrMount.host.querySelector("button[aria-expanded]");
	assert.equal(mixedHeader?.getAttribute("aria-expanded"), "true");
	const renderedPrKeys = Array.from(
		mixedPrMount.host.querySelectorAll("[data-overview-pr-row]"),
		(el) => el.getAttribute("data-overview-pr-row"),
	);
	assert.deepEqual(renderedPrKeys, ["github.com/acme/repo#201"]);
	assert.ok(mixedPrMount.host.textContent?.includes("See all"));
});

test("Asks hides completely when settled and renders compact 1-line rows without redundant summary row when waiting", async (t) => {
	const settledRow = {
		ask: {
			ask_id: "ask-done",
			questions: [{ id: "q1", question: "Already answered?" }],
			status: "answered",
		},
		canAnswer: false,
	};
	const settledMount = await mountOverview(
		t,
		createElement(mod.OverviewAsksSection, {
			sessionId: "s-asks-1",
			askView: {
				published: true,
				rows: [settledRow],
				open: 0,
				waiting: 0,
				delivering: 0,
				head: null,
			},
			askExpanded: false,
			sessionUnreadUpdates: 0,
			fleetAsksOutstanding: 0,
			onToggleAsks: () => {},
			onOpenFleetAsks: () => {},
		}),
	);
	assert.equal(
		settledMount.host.querySelector('[data-overview-section="asks"]'),
		null,
		"settled asks must hide completely (never render All asks settled)",
	);

	// 2 waiting asks -> collapsible header + 2 direct 1-line rows, first carries [data-lo-ask-item-toggle]
	const focused = [];
	const waiting1 = {
		ask: {
			ask_id: "ask-1",
			questions: [{ id: "q1", question: "Approve deploy?" }],
			status: "open",
		},
		canAnswer: true,
	};
	const waiting2 = {
		ask: {
			ask_id: "ask-2",
			questions: [{ id: "q2", question: "Pick target region?" }],
			status: "open",
		},
		canAnswer: true,
	};
	const activeMount = await mountOverview(
		t,
		createElement(mod.OverviewAsksSection, {
			sessionId: "s-asks-2",
			askView: {
				published: true,
				rows: [waiting1, waiting2],
				open: 2,
				waiting: 2,
				delivering: 0,
				head: waiting1,
			},
			askExpanded: false,
			sessionUnreadUpdates: 0,
			fleetAsksOutstanding: 2,
			onToggleAsks: () => {},
			onFocusAsk: (id) => focused.push(id),
			onOpenFleetAsks: () => {},
		}),
	);
	const rows = activeMount.host.querySelectorAll("[data-overview-ask-row]");
	assert.equal(rows.length, 2);
	assert.equal(rows[0].hasAttribute("data-lo-ask-item-toggle"), true);
	assert.equal(rows[0].getAttribute("aria-expanded"), "false");
	assert.equal(rows[1].hasAttribute("data-lo-ask-item-toggle"), false);
	assert.doesNotMatch(
		activeMount.host.textContent ?? "",
		/questions waiting/i,
		"redundant N questions waiting row must be eliminated",
	);
	await act(async () => {
		rows[1].click();
	});
	assert.deepEqual(focused, ["ask-2"]);
});

test("Files section renders highlights only, hides at 0 highlights, and caps at 5 with See all", async (t) => {
	const makeFile = (id, highlighted, ts) => ({
		id,
		name: `${id}.ts`,
		ref: { type: "path", path: `/work/src/${id}.ts` },
		highlighted,
		last_ts: ts,
	});
	const baseIndex = {
		mode: "index",
		state: "ready",
		total: 308,
		statComplete: true,
		error: null,
		coveredBytes: 0,
		totalBytes: 0,
		loadedRows: 308,
		pendingTotal: 0,
	};

	// Unhighlighted files only -> returns null
	const unhighlightedMount = await mountOverview(
		t,
		createElement(mod.OverviewFilesSection, {
			sessionId: "s-files-1",
			indexedFiles: {
				...baseIndex,
				rows: [
					makeFile("plain-1", false, 100),
					makeFile("plain-2", false, 200),
				],
			},
			onOpenIndexedFile: () => {},
			onOpenFilesView: () => {},
		}),
	);
	assert.equal(
		unhighlightedMount.host.querySelector('[data-overview-section="files"]'),
		null,
		"Files section must hide when zero highlighted files exist",
	);

	// 6 highlighted + 2 unhighlighted -> header count is 6, renders top 5 sorted by last_ts desc + See all
	let openedFilesView = 0;
	const highlightedMount = await mountOverview(
		t,
		createElement(mod.OverviewFilesSection, {
			sessionId: "s-files-2",
			indexedFiles: {
				...baseIndex,
				rows: [
					makeFile("plain-new", false, 999),
					makeFile("hi-1", true, 10),
					makeFile("hi-2", true, 20),
					makeFile("hi-3", true, 30),
					makeFile("hi-4", true, 40),
					makeFile("hi-5", true, 50),
					makeFile("hi-6", true, 60),
				],
			},
			onOpenIndexedFile: () => {},
			onOpenFilesView: () => {
				openedFilesView += 1;
			},
		}),
	);
	const filesHeader = highlightedMount.host.querySelector(
		"button[aria-expanded]",
	);
	assert.equal(filesHeader?.getAttribute("aria-expanded"), "true");
	assert.match(filesHeader?.textContent ?? "", /6/);
	const fileRows = Array.from(
		highlightedMount.host.querySelectorAll("[data-overview-file-row]"),
		(el) => el.getAttribute("data-overview-file-row"),
	);
	assert.deepEqual(fileRows, [
		"file:hi-6",
		"file:hi-5",
		"file:hi-4",
		"file:hi-3",
		"file:hi-2",
	]);
	const seeAll = Array.from(
		highlightedMount.host.querySelectorAll("button"),
	).find((b) => b.textContent?.trim() === "See all");
	assert.ok(seeAll);
	await act(async () => {
		seeAll.click();
	});
	assert.equal(openedFilesView, 1);

	// <= 5 highlighted files -> no See all button
	const fewMount = await mountOverview(
		t,
		createElement(mod.OverviewFilesSection, {
			sessionId: "s-files-3",
			indexedFiles: {
				...baseIndex,
				rows: [makeFile("hi-a", true, 10), makeFile("hi-b", true, 20)],
			},
			onOpenIndexedFile: () => {},
			onOpenFilesView: () => {},
		}),
	);
	assert.equal(
		fewMount.host.querySelectorAll("[data-overview-file-row]").length,
		2,
	);
	assert.equal(
		Array.from(fewMount.host.querySelectorAll("button")).some(
			(b) => b.textContent?.trim() === "See all",
		),
		false,
	);
});

for (const kind of ["monitors", "wakes"]) {
	test(`${kind}: minimizing cannot unlock a batch or lose its receipts`, async (t) => {
		mod.useUiPreferencesStore.setState({
			overviewCardOpen: true,
			overviewCardMinimized: false,
			overviewCardSections: {},
		});
		t.after(mod.clearWakeLanding);
		const singular = kind.slice(0, -1);
		const [first, second] = [1, 2].map((i) => `${kind[0]}${i}`);
		const nowMs = Date.now();
		const rows = [first, second].map((id, i) => ({
			id,
			name: id,
			message: id,
			created_at: nowMs - 1000,
			next_due_at: nowMs + i,
		}));
		const calls = [];
		let release;
		const held = new Promise((resolve) => {
			release = resolve;
		});
		const otherCalls = [];
		const card = (items, sessionId = "session-a") =>
			createElement(
				mod.OverviewCard,
				makeBaseOverviewProps({
					sessionId,
					conversationId: sessionId,
					runDetails: mod.deriveRunDetails({ nowMs, [kind]: items }),
					[`${singular}Controls`]: {
						cancel: async (id) => {
							if (sessionId !== "session-a") {
								otherCalls.push(id);
								return { ok: true };
							}
							calls.push(id);
							if (calls.length === 1) return held;
							return { ok: true };
						},
					},
				}),
			);
		const { host, render } = await mountOverview(t, card(rows));
		const find = (selector) => host.querySelector(selector);
		const press = (button) =>
			act(async () => {
				button.focus();
				button.click();
			});
		const expand = () =>
			press(find(`[data-overview-section="${kind}"] button[aria-expanded]`));
		const bulk = () => find(`button[aria-label="Clear all ${kind}"]`);
		const row = (id) => find(`[data-${singular}-cancel="${id}"]`);
		await expand();
		await press(bulk());
		assert.deepEqual(calls, [first]);
		await press(find("[data-overview-minimize]"));
		assert.equal(bulk(), null);
		await press(find('[data-overview-card="minimized"]'));
		await expand();
		assert.ok(bulk().disabled && row(first).disabled && row(second).disabled);
		await press(bulk());
		await press(row(second));
		await render(card(rows, "session-b"));
		await expand();
		await press(bulk());
		assert.deepEqual(otherCalls, [first, second]);
		await render(card(rows));
		await expand();
		assert.ok(bulk().disabled && row(second).disabled);
		await act(async () => release({ ok: false, detail: "Retry this item" }));
		assert.deepEqual(calls, [first, second]);
		assert.ok(row(first).closest("li").textContent.includes("Retry this item"));
		assert.equal(row(first).disabled, false);
		assert.equal(row(second).textContent, "Cancelled");
		assert.equal(bulk(), null);
		await press(row(first));
		assert.deepEqual(calls, [first, second, first]);
		await render(card([]));
		assert.equal(
			document.activeElement,
			find('[data-overview-card="expanded"]'),
		);
	});
}

test("Clear all is scoped to a section and its accessible name includes the visible label in each locale", async (t) => {
	mod.useUiPreferencesStore.setState({
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
	const nowMs = Date.now();
	const runDetails = mod.deriveRunDetails({
		nowMs,
		monitors: [1, 2].map((i) => ({
			id: `m${i}`,
			name: `watch ${i}`,
			next_due_at: nowMs + i,
		})),
		wakes: [1, 2].map((i) => ({
			id: `w${i}`,
			message: `wake ${i}`,
			next_due_at: nowMs + i,
		})),
	});
	const previous = mod.currentLocale();
	const { host } = await mountOverview(
		t,
		createElement(mod.OverviewCard, makeBaseOverviewProps({ runDetails })),
	);
	const kinds = ["monitors", "wakes"];
	const section = (kind) =>
		host.querySelector(`[data-overview-section="${kind}"]`);
	for (const kind of kinds) {
		assert.equal(section(kind).querySelectorAll("button").length, 1);
		await act(async () =>
			section(kind).querySelector("button[aria-expanded]").click(),
		);
	}
	try {
		for (const { code, status } of JSON.parse(read("i18n/languages.json"))
			.languages) {
			if (status !== "source" && status !== "supported") continue;
			await act(async () => mod.setLocale(code));
			for (const kind of kinds) {
				const visible = mod.translate("ui.chat.overview.clear_all");
				const specific = mod.translate(`ui.chat.overview.clear_all_${kind}`);
				const button = [...section(kind).querySelectorAll("button")].find(
					(btn) => btn.textContent === visible,
				);
				assert.ok(button, `${code}: ${kind}`);
				const ids = button.getAttribute("aria-labelledby");
				if (specific.includes(visible)) {
					assert.equal(button.getAttribute("aria-label"), specific);
					assert.equal(ids, null);
				} else {
					assert.equal(button.title, specific);
					assert.deepEqual(
						ids.split(" ").map((id) => document.getElementById(id).textContent),
						[visible, mod.translate(`ui.chat.overview.section.${kind}`)],
					);
				}
			}
		}
	} finally {
		await act(async () => mod.setLocale(previous));
	}
});

test("Monitors, Wakes, and MCP (including with issues) start collapsed by default and expand on click", async (t) => {
	const store = mod.useUiPreferencesStore;
	store.setState({
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
	const nowMs = Date.now();
	const details = mod.deriveRunDetails({
		nowMs,
		todos: [],
		jobs: [],
		monitors: [
			{
				id: "m1",
				name: "ci-build-watch",
				tool: "bash",
				arguments: { command: "gh pr checks" },
				every_ms: 60_000,
				until_at: null,
				description: "Watch CI build",
				notify: false,
				sort_lines: false,
				ignore: [],
				cwd: "/synthetic/work",
				created_at: nowMs - 120_000,
				next_due_at: nowMs + 60_000,
				last_checked_at: nowMs - 30_000,
				check_count: 3,
				consecutive_failures: 0,
				disabled: false,
				disabled_reason: null,
			},
		],
		wakes: [
			{
				id: "w1",
				message: "Check deployment status",
				next_due_at: nowMs + 180_000,
				created_at: nowMs - 60_000,
				every_ms: null,
				remaining: null,
				limit: null,
				fired_count: 0,
			},
		],
	});
	const mcpServers = [
		{
			name: "google",
			status: "auth_required",
			problem: true,
			toolCount: null,
			scope: "user",
			transport: "http",
			error: "Authorization required",
			authUrl: null,
			reauthCommand: null,
		},
		{
			name: "github",
			status: "connected",
			problem: false,
			toolCount: 12,
			scope: "user",
			transport: "stdio",
			error: null,
			authUrl: null,
			reauthCommand: null,
		},
	];

	const { host, render } = await mountOverview(
		t,
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				sessionId: "s-collapse-1",
				runDetails: details,
				mcpServers,
			}),
		),
	);

	// All three start collapsed by default
	const monSection = host.querySelector('[data-overview-section="monitors"]');
	const wakeSection = host.querySelector('[data-overview-section="wakes"]');
	const mcpSection = host.querySelector('[data-overview-section="mcp"]');
	assert.ok(monSection && wakeSection && mcpSection);
	const monBtn = monSection.querySelector("button[aria-expanded]");
	const wakeBtn = wakeSection.querySelector("button[aria-expanded]");
	const mcpBtn = mcpSection.querySelector("button[aria-expanded]");
	assert.equal(monBtn?.getAttribute("aria-expanded"), "false");
	assert.equal(wakeBtn?.getAttribute("aria-expanded"), "false");
	assert.equal(mcpBtn?.getAttribute("aria-expanded"), "false");
	assert.ok(
		mcpBtn?.innerHTML.includes("bg-danger-wash"),
		"collapsed MCP header must show danger issue badge",
	);
	assert.ok(
		mcpBtn?.querySelector('span[aria-hidden="true"][title="MCP · 1 issue"]'),
		"collapsed MCP danger count must carry visual aria-hidden pill with title",
	);
	assert.equal(
		mcpBtn?.querySelector("span.sr-only")?.textContent,
		"MCP · 1 issue",
		"collapsed MCP danger count must announce issue summary via sr-only span",
	);
	assert.doesNotMatch(
		mcpSection.textContent ?? "",
		/google/,
		"collapsed MCP must not render server rows until expanded",
	);

	// Clicking each header expands it
	await act(async () => {
		monBtn?.click();
		wakeBtn?.click();
		mcpBtn?.click();
	});
	assert.equal(monBtn?.getAttribute("aria-expanded"), "true");
	assert.equal(wakeBtn?.getAttribute("aria-expanded"), "true");
	assert.equal(mcpBtn?.getAttribute("aria-expanded"), "true");
	assert.equal(
		host.querySelector('button[aria-label="Clear all monitors"]'),
		null,
		"one monitor has no bulk action",
	);
	assert.equal(
		host.querySelector('button[aria-label="Clear all wakes"]'),
		null,
		"one wake has no bulk action",
	);
	assert.match(mcpSection.textContent ?? "", /google/);
	assert.match(mcpSection.textContent ?? "", /MCP · 1 connected/);

	// Switching sessionId resets all three back to collapsed
	await render(
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				sessionId: "s-collapse-2",
				runDetails: details,
				mcpServers,
			}),
		),
	);
	assert.equal(
		host
			.querySelector('[data-overview-section="monitors"] button[aria-expanded]')
			?.getAttribute("aria-expanded"),
		"false",
	);
	assert.equal(
		host
			.querySelector('[data-overview-section="wakes"] button[aria-expanded]')
			?.getAttribute("aria-expanded"),
		"false",
	);
	assert.equal(
		host
			.querySelector('[data-overview-section="mcp"] button[aria-expanded]')
			?.getAttribute("aria-expanded"),
		"false",
	);
});

test("Overview PR row opens Antigravity-style hover card on inline-start side, preserves click, and dismisses on scroll", async (t) => {
	const richPr = {
		key: "github.com/damianvtran/local-operator-ui#2200",
		url: "https://github.com/damianvtran/local-operator-ui/pull/2200",
		forge: "github",
		host: "github.com",
		project: "damianvtran/local-operator-ui",
		number: 2200,
		relation: "opened",
		via: null,
		acted: [],
		mention: { sources: ["assistant"], count: 1, last_at: 1700000000 },
		link_only: false,
		lanes: [],
		fetched_at: 1700000000,
		stale: false,
		refresh_error: null,
		fetch_state: "ready",
		summary: {
			state: "open",
			draft: false,
			title: "feat(ui): compact overview card defaults",
			head_sha: "deadbeef",
			head_ref: "feat/overview-card-compact-ux",
			base_ref: "main",
			author: "@damianvtran",
			body_excerpt: "Shrinks Overview default height and adds PR hover cards.",
			ci: { status: "success", total: 8, passed: 8, failed: 0, pending: 0 },
			updated_at: 1700000000,
			comments: 3,
		},
	};
	let openedCodeReview = 0;
	const store = mod.useUiPreferencesStore;
	store.setState({
		overviewCardOpen: true,
		overviewCardMinimized: false,
		overviewCardSections: {},
	});
	const { host } = await mountOverview(
		t,
		createElement(
			mod.OverviewCard,
			makeBaseOverviewProps({
				sessionId: "s-pr-hover",
				codeRows: [richPr],
				codeTotal: 1,
				onOpenCodeReview: () => {
					openedCodeReview += 1;
				},
			}),
		),
	);

	const prBtn = host.querySelector("[data-overview-pr-row]");
	assert.ok(prBtn);
	assert.equal(
		prBtn.getAttribute("title"),
		null,
		"PR row trigger must omit native title tooltip so it never collides with the hover card",
	);

	// Give jsdom realistic viewport and anchor geometry so Floating UI's flip()
	// sees the real available space on the inline-start side in both LTR & RTL.
	const origClientWidth = Object.getOwnPropertyDescriptor(
		document.documentElement,
		"clientWidth",
	);
	const origClientHeight = Object.getOwnPropertyDescriptor(
		document.documentElement,
		"clientHeight",
	);
	Object.defineProperty(document.documentElement, "clientWidth", {
		configurable: true,
		value: 1280,
	});
	Object.defineProperty(document.documentElement, "clientHeight", {
		configurable: true,
		value: 800,
	});
	let anchorLeft = 960;
	prBtn.getBoundingClientRect = () =>
		new globalThis.DOMRect(anchorLeft, 200, 280, 28);

	const prevLocale = mod.currentLocale();
	try {
		// Focus PR row and wait past Radix 250ms openDelay
		await act(async () => {
			prBtn.focus();
			await new Promise((resolve) => setTimeout(resolve, 320));
		});
		const card = document.querySelector("[data-lo-floating]");
		assert.ok(card, "focusing Overview PR row must open floating hover card");
		assert.equal(card.getAttribute("data-side"), "left");
		const text = card.textContent ?? "";
		assert.ok(text.includes("damianvtran/local-operator-ui#2200"));
		assert.ok(text.includes("feat(ui): compact overview card defaults"));
		assert.ok(text.includes("feat/overview-card-compact-ux \u2192 main"));
		assert.ok(text.includes("@damianvtran"));
		assert.ok(text.includes("8/8 passed"));
		assert.ok(
			text.includes("Shrinks Overview default height and adds PR hover cards."),
		);

		// Scrolling [data-overview-body] dismisses the hover card via capture listener
		const body = host.querySelector("[data-overview-body]");
		assert.ok(body);
		await act(async () => {
			body.dispatchEvent(new window.Event("scroll"));
		});
		assert.equal(
			document.querySelector("[data-lo-floating]"),
			null,
			"scrolling [data-overview-body] must dismiss the PR hover card",
		);

		// Clicking the PR row button still opens Code Review
		await act(async () => {
			prBtn.click();
		});
		assert.equal(openedCodeReview, 1);

		// RTL locale anchors the PR hover card on the inline-start side ("right")
		anchorLeft = 16;
		await act(async () => {
			mod.setLocale("ur");
		});
		await act(async () => {
			prBtn.blur();
			prBtn.focus();
			await new Promise((resolve) => setTimeout(resolve, 320));
		});
		const rtlCard = document.querySelector("[data-lo-floating]");
		assert.ok(rtlCard);
		assert.equal(rtlCard.getAttribute("data-side"), "right");
	} finally {
		await act(async () => {
			mod.setLocale(prevLocale);
		});
		if (origClientWidth) {
			Object.defineProperty(
				document.documentElement,
				"clientWidth",
				origClientWidth,
			);
		} else {
			Reflect.deleteProperty(document.documentElement, "clientWidth");
		}
		if (origClientHeight) {
			Object.defineProperty(
				document.documentElement,
				"clientHeight",
				origClientHeight,
			);
		} else {
			Reflect.deleteProperty(document.documentElement, "clientHeight");
		}
	}
});

test("Projects section is collapsible and renders a sleek 2-line single-project row without permanent right chevron", async (t) => {
	const project = {
		id: "proj-1",
		name: "Minimal Chrome",
		status: "active",
		milestone_summary: { total: 4, done: 2 },
		progress_updated_at: Date.now() - 120_000,
		progress_stale: true,
	};
	let openedProjectId = null;
	const { host } = await mountOverview(
		t,
		createElement(mod.OverviewProjectsSection, {
			sessionId: "s-proj-1",
			projectsCapable: true,
			enabled: true,
			onOpenProject: (id) => {
				openedProjectId = id;
			},
		}),
		(client) => {
			client.setQueryData(
				["desktop", "projects", "session", "s-proj-1"],
				[project],
			);
		},
	);

	const headerBtn = host.querySelector("button[aria-expanded]");
	assert.ok(headerBtn);
	assert.equal(headerBtn.getAttribute("aria-expanded"), "true");
	const rowBtn = host.querySelector('[data-overview-project-row="proj-1"]');
	assert.ok(rowBtn);
	// Only the leading FolderKanban icon — NO permanent right chevron inside the row
	assert.equal(rowBtn.querySelectorAll("svg").length, 1);
	// 2 lines max inside the text column: line 1 (title + status), line 2 (dot-joined meta + age + stale dot)
	const textCol = rowBtn.querySelector("span.flex-col");
	assert.ok(textCol);
	assert.equal(textCol.children.length, 2);

	await act(async () => {
		rowBtn.click();
	});
	assert.equal(openedProjectId, "proj-1");

	// Collapsing header hides project row
	await act(async () => {
		headerBtn.click();
	});
	assert.equal(headerBtn.getAttribute("aria-expanded"), "false");
	assert.equal(
		host.querySelector('[data-overview-project-row="proj-1"]'),
		null,
	);
});

test("New Chat splash applies vertical optical-center counterbalance and balanced draft-target spacing", () => {
	const messageInput = read(
		"src/renderer/src/shared/components/composer/message-input.tsx",
	);
	assert.match(
		messageInput,
		/data-lo-composer-splash=""[\s\S]*?bandCentred[\s\S]*?pt-\[clamp\(0px,calc\(\(100vh-560px\)\*0\.45\),116px\)\]/,
	);
	assert.match(
		messageInput,
		/data-lo-composer-draft-target=""\s+className="-mt-1\.5 mb-2 flex w-full flex-col items-center gap-1"/,
	);

	const draftTarget = read(
		"src/renderer/src/features/chat/components/chat-header-draft-target.tsx",
	);
	assert.match(
		draftTarget,
		/data-lo-splash-target-group=""\s+className="flex w-full flex-col items-center gap-2"/,
	);
});

test("Overview subagent rows render single-line calm rows with zero unhovered clock ticks and rich hover card (LTR, RTL, click dismissal, failed badge)", async (t) => {
	const origSetInterval = window.setInterval;
	const origClearInterval = window.clearInterval;
	const activeIntervals = new Set();
	let nextTimerId = 9000;
	let intervalStarts = 0;
	window.setInterval = (...args) => {
		intervalStarts += 1;
		const id = nextTimerId++;
		activeIntervals.add(id);
		void args;
		return id;
	};
	window.clearInterval = (id) => {
		activeIntervals.delete(id);
	};

	const origClientWidth = Object.getOwnPropertyDescriptor(
		document.documentElement,
		"clientWidth",
	);
	const origClientHeight = Object.getOwnPropertyDescriptor(
		document.documentElement,
		"clientHeight",
	);
	Object.defineProperty(document.documentElement, "clientWidth", {
		configurable: true,
		value: 1280,
	});
	Object.defineProperty(document.documentElement, "clientHeight", {
		configurable: true,
		value: 800,
	});

	const prevLocale = mod.currentLocale();
	try {
		const nowMs = 1_700_000_060_000;
		const details = mod.deriveRunDetails({
			todos: [],
			jobs: [
				{
					id: "sub-live",
					type: "task",
					status: "running",
					label: "Investigate flaky build pipeline",
					agent_role: "reviewer",
					model_label: "claude-sonnet-4-5",
					session_id: "child-session-live",
					start_time: 1_700_000_000,
					usage: { context_tokens: 42_000 },
					context_window: 100_000,
					direct_cost: 0.12,
					latest_details: { progress: "running bash" },
				},
				{
					id: "sub-fail",
					type: "task",
					status: "failed",
					label: "Broken migration check",
					agent_role: "coder",
					model_label: "gpt-5.4",
					session_id: "child-session-fail",
					start_time: 1_700_000_000,
					settled_at: 1_700_000_018,
					error_text: "AssertionError: migration checksum mismatch",
				},
			],
			wakes: [],
			monitors: [],
			nowMs,
		});

		let openedId = null;
		const { host } = await mountOverview(
			t,
			createElement(mod.OverviewSubagentsSection, {
				details,
				sessionId: "s-sub-hover",
				childrenOpenable: true,
				onOpenSubagent: (id) => {
					openedId = id;
				},
			}),
		);

		// Zero 1Hz intervals while unhovered
		assert.equal(
			intervalStarts,
			0,
			"unhovered Overview subagent list must start ZERO 1Hz interval ticks",
		);
		assert.equal(activeIntervals.size, 0);

		const liveBtn = host.querySelector(
			'[data-overview-subagent-row="sub-live"] button',
		);
		assert.ok(liveBtn);
		assert.equal(
			liveBtn.getAttribute("title"),
			null,
			"subagent trigger must omit native title tooltip so it never collides with hover card",
		);
		const labelSpan = liveBtn.querySelector('span[dir="auto"]');
		assert.ok(labelSpan, "subagent label must carry dir='auto'");
		assert.equal(labelSpan.textContent, "Investigate flaky build pipeline");
		// Row stays strictly single-line: no inline NumberRun or DetailLine text
		assert.ok(
			!(liveBtn.textContent ?? "").includes("reviewer"),
			"role must not clutter inline Overview subagent row",
		);
		assert.ok(
			!(liveBtn.textContent ?? "").includes("42%"),
			"context % must not clutter inline Overview subagent row",
		);
		assert.ok(
			!(liveBtn.textContent ?? "").includes("bash"),
			"second-line activity must not clutter inline Overview subagent row",
		);

		let anchorLeft = 960;
		liveBtn.getBoundingClientRect = () =>
			new globalThis.DOMRect(anchorLeft, 220, 280, 28);

		// Focusing opens the floating hover card after openDelay (220ms) and mounts useChildRowClock
		await act(async () => {
			liveBtn.focus();
			await new Promise((resolve) => setTimeout(resolve, 280));
		});
		const card = document.querySelector(
			'[data-overview-subagent-hover-card="sub-live"]',
		);
		assert.ok(card, "focusing Overview subagent row must open hover card");
		assert.equal(card.getAttribute("data-lo-floating"), "");
		assert.equal(card.getAttribute("data-side"), "left");
		const cardText = card.textContent ?? "";
		assert.ok(cardText.includes("Investigate flaky build pipeline"));
		assert.ok(cardText.includes(mod.translate("ui.roles.reviewer")));
		assert.ok(cardText.includes("42%"));
		assert.ok(cardText.includes("$0.12"));
		assert.ok(cardText.includes("claude-sonnet-4-5"));
		assert.ok(cardText.includes("running bash"));
		assert.equal(
			activeIntervals.size,
			1,
			"mounted hover card for a running subagent must start exactly one 1Hz interval",
		);

		// Clicking the row dismisses the hover card immediately, clears its interval, and opens the subagent
		await act(async () => {
			liveBtn.click();
		});
		assert.equal(openedId, "sub-live");
		assert.equal(
			document.querySelector('[data-overview-subagent-hover-card="sub-live"]'),
			null,
			"clicking Overview subagent row must dismiss its hover card immediately",
		);
		assert.equal(
			activeIntervals.size,
			0,
			"dismissing hover card must clear its 1Hz interval immediately",
		);

		// Failed subagent hover card displays danger status chip + verbatim monospace errorLine + zero interval
		const failBtn = host.querySelector(
			'[data-overview-subagent-row="sub-fail"] button',
		);
		assert.ok(failBtn);
		failBtn.getBoundingClientRect = () =>
			new globalThis.DOMRect(960, 252, 280, 28);
		const startsBeforeFail = intervalStarts;
		await act(async () => {
			failBtn.focus();
			await new Promise((resolve) => setTimeout(resolve, 280));
		});
		const failCard = document.querySelector(
			'[data-overview-subagent-hover-card="sub-fail"]',
		);
		assert.ok(failCard);
		const failBadge = failCard.querySelector(
			'[data-overview-subagent-status="failed"]',
		);
		assert.ok(failBadge);
		assert.ok(failBadge.className.includes("text-danger"));
		assert.ok(
			(failCard.textContent ?? "").includes(
				"AssertionError: migration checksum mismatch",
			),
		);
		assert.equal(
			intervalStarts,
			startsBeforeFail,
			"settled failed subagent hover card must not start a clock interval",
		);

		// RTL locale anchors subagent hover card on the inline-start side ("right")
		anchorLeft = 16;
		await act(async () => {
			mod.setLocale("ur");
		});
		await act(async () => {
			failBtn.blur();
			liveBtn.focus();
			await new Promise((resolve) => setTimeout(resolve, 280));
		});
		const rtlCard = document.querySelector(
			'[data-overview-subagent-hover-card="sub-live"]',
		);
		assert.ok(rtlCard);
		assert.equal(rtlCard.getAttribute("data-side"), "right");
		await act(async () => {
			liveBtn.click();
		});
	} finally {
		window.setInterval = origSetInterval;
		window.clearInterval = origClearInterval;
		await act(async () => {
			mod.setLocale(prevLocale);
		});
		if (origClientWidth) {
			Object.defineProperty(
				document.documentElement,
				"clientWidth",
				origClientWidth,
			);
		} else {
			Reflect.deleteProperty(document.documentElement, "clientWidth");
		}
		if (origClientHeight) {
			Object.defineProperty(
				document.documentElement,
				"clientHeight",
				origClientHeight,
			);
		} else {
			Reflect.deleteProperty(document.documentElement, "clientHeight");
		}
	}
});

test("OverviewSectionHeader resetKey suppresses close-linger chevron on session switches while keeping manual collapse linger", async (t) => {
	const { host, render } = await mountOverview(
		t,
		createElement(mod.OverviewSectionHeader, {
			title: "Subagents",
			collapsible: true,
			expanded: true,
			resetKey: "session-a",
			onToggle: () => {},
		}),
	);
	const chevron = () =>
		host
			.querySelector("[data-overview-section-chevron]")
			?.getAttribute("data-overview-section-chevron");
	assert.equal(chevron(), "open");

	// Session switch (resetKey changes while expanded flips true -> false) skips "closing" linger
	await render(
		createElement(mod.OverviewSectionHeader, {
			title: "Subagents",
			collapsible: true,
			expanded: false,
			resetKey: "session-b",
			onToggle: () => {},
		}),
	);
	assert.equal(
		chevron(),
		"idle",
		"session switch resetKey change must jump directly to idle without firing close-linger",
	);

	// Manual expand -> collapse within the same session still fires "closing" linger
	await render(
		createElement(mod.OverviewSectionHeader, {
			title: "Subagents",
			collapsible: true,
			expanded: true,
			resetKey: "session-b",
			onToggle: () => {},
		}),
	);
	assert.equal(chevron(), "open");
	await render(
		createElement(mod.OverviewSectionHeader, {
			title: "Subagents",
			collapsible: true,
			expanded: false,
			resetKey: "session-b",
			onToggle: () => {},
		}),
	);
	assert.equal(chevron(), "closing");
});

test("Overview MCP issues badge uses aria-hidden visual pill + sr-only summary and PR/File labels carry dir='auto'", async (t) => {
	const mcpMount = await mountOverview(
		t,
		createElement(mod.OverviewMcpSection, {
			sessionId: "s-mcp-a11y",
			servers: [
				{
					name: "github",
					status: "auth_required",
					problem: true,
					toolCount: null,
					scope: "user",
					transport: "http",
					error: "token expired",
					authUrl: null,
					reauthCommand: null,
				},
				{
					name: "slack",
					status: "connected",
					problem: false,
					toolCount: 4,
					scope: "user",
					transport: "stdio",
					error: null,
					authUrl: null,
					reauthCommand: null,
				},
			],
			grantRunning: false,
			remedy: {
				sessionId: "s-mcp-a11y",
				press: () => {},
				pressKey: async () => false,
				cancel: () => {},
				reload: async () => false,
				pendingName: null,
				refusalFor: () => null,
				failureFor: () => null,
				clearFailure: () => {},
			},
		}),
	);
	const mcpBtn = mcpMount.host.querySelector("[data-overview-mcp-summary]");
	assert.ok(mcpBtn);
	assert.equal(
		mcpBtn.querySelector("span[aria-label]"),
		null,
		"role-less span inside MCP button must not carry aria-label",
	);
	const visualPill = mcpBtn.querySelector('span[aria-hidden="true"]');
	const srSummary = mcpBtn.querySelector("span.sr-only");
	assert.ok(visualPill);
	assert.ok(srSummary);
	assert.match(srSummary.textContent ?? "", /1/);

	const prsFilesSrc = read(
		"src/renderer/src/features/chat/components/overview/overview-prs-files-sections.tsx",
	);
	assert.match(
		prsFilesSrc,
		/<PrStateIcon row=\{row\} \/>\s*<span dir="auto" className="min-w-0 flex-1 truncate">/,
		"D3: Overview PR title span must carry dir='auto'",
	);
	assert.match(
		prsFilesSrc,
		/<FileText[\s\S]*?\/>\s*<span dir="auto" className="min-w-0 flex-1 truncate">/,
		"D3: Overview file name span must carry dir='auto'",
	);
});

/* ------------------------------------------------------------------ */
/* Failure attention age-out (15-minute window)                         */
/* ------------------------------------------------------------------ */

const subagentRowIds = (host) =>
	Array.from(host.querySelectorAll("[data-overview-subagent-row]")).map((el) =>
		el.getAttribute("data-overview-subagent-row"),
	);

const panelRowIds = (host) =>
	Array.from(host.querySelectorAll("[data-run-panel-row]")).map((el) =>
		el.getAttribute("data-run-panel-row"),
	);

const buttonByText = (host, predicate) =>
	Array.from(host.querySelectorAll("button")).find((btn) =>
		predicate((btn.textContent ?? "").trim()),
	);

async function mountIsolated(element) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	await act(async () => {
		root.render(createElement(QueryClientProvider, { client }, element));
	});
	return {
		host,
		render: async (next) => {
			await act(async () => {
				root.render(createElement(QueryClientProvider, { client }, next));
			});
		},
		unmount: async () => {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
		},
	};
}

test("Overview subagents put running first, fold aged failures under Show N finished, and keep count badge tone", async (t) => {
	const nowMs = 1_800_000_000_000;
	const nowS = nowMs / 1000;
	// Wire order deliberately puts failed and paused AHEAD of running, matching
	// the shape that used to pin red-X rows above live spinners.
	const jobs = [
		...Array.from({ length: 7 }, (_, i) => ({
			id: `aged-fail-${i}`,
			type: "task",
			status: "failed",
			label: `Old failure ${i + 1}`,
			session_id: `sess-old-fail-${i}`,
			start_time: nowS - 3_000 - i * 10,
			settled_at: nowS - 45 * 60 - i,
			error_text: "RuntimeError: old failure",
		})),
		...Array.from({ length: 3 }, (_, i) => ({
			id: `paused-${i}`,
			type: "task",
			status: "paused",
			label: `Paused child ${i + 1}`,
			session_id: `sess-paused-${i}`,
			start_time: nowS - 600 + i * 10,
			settled_at: null,
		})),
		...Array.from({ length: 3 }, (_, i) => ({
			id: `run-${i}`,
			type: "task",
			status: "running",
			label: `Running child ${i + 1}`,
			session_id: `sess-run-${i}`,
			start_time: nowS - 120 + i * 10,
		})),
		...Array.from({ length: 206 }, (_, i) => ({
			id: `done-${i}`,
			type: "task",
			status: i % 7 === 0 ? "cancelled" : "completed",
			label: `Finished child ${i + 1}`,
			session_id: `sess-done-${i}`,
			start_time: nowS - 10_000 + i * 20,
			settled_at: nowS - 9_000 + i * 20,
		})),
	];
	assert.equal(jobs.length, 219);
	const details = mod.deriveRunDetails({ jobs, todos: [], nowMs });
	const slices = mod.overviewSubagentSlices(details.subagents, nowS);
	assert.equal(slices.activeRows.length, 6); // 3 running + 3 paused
	assert.equal(slices.settledRows.length, 213); // 206 finished + 7 aged failed

	const mount = await mountIsolated(
		createElement(mod.OverviewSubagentsSection, {
			details,
			sessionId: "s-age-out",
			childrenOpenable: true,
			onOpenSubagent: () => {},
		}),
	);
	try {
		const { host } = mount;
		const header = host.querySelector("button[aria-expanded]");
		assert.ok(header);
		assert.equal(header.getAttribute("aria-expanded"), "true");
		assert.ok(
			header.innerHTML.includes("bg-danger-wash"),
			"count badge keeps danger tone",
		);
		assert.ok(
			(header.textContent ?? "").includes("219"),
			"header badge counts all 219",
		);

		const initialIds = subagentRowIds(host);
		assert.equal(initialIds.length, 5, "active cap shows 5 rows");
		assert.deepEqual(initialIds.slice(0, 3), ["run-2", "run-1", "run-0"]);
		assert.ok(initialIds.every((id) => !id.startsWith("aged-fail-")));
		const finishedBtn = buttonByText(
			host,
			(text) => text === "Show 213 finished",
		);
		assert.ok(finishedBtn, "aged failures fold under Show 213 finished");
		assert.ok(
			buttonByText(host, (text) => text === "See all"),
			"active See all shown for 6 active rows",
		);

		// Disclose finished: aged failures reachable there; Show less folds them again.
		await act(async () => finishedBtn.click());
		assert.equal(
			subagentRowIds(host).filter((id) => id.startsWith("aged-fail-")).length,
			7,
		);
		const showLessFinished = buttonByText(
			host,
			(text) => text === "Show less" && true,
		);
		// There are now potentially two Show less buttons if active also expanded (not expanded yet).
		assert.ok(showLessFinished);
		await act(async () => showLessFinished.click());
		assert.equal(
			subagentRowIds(host).filter((id) => id.startsWith("aged-fail-")).length,
			0,
		);

		// Active See all reveals all 6 active rows (3 running then 3 paused), still zero failures.
		await act(async () =>
			buttonByText(host, (text) => text === "See all").click(),
		);
		const allActive = subagentRowIds(host);
		assert.equal(allActive.length, 6);
		assert.deepEqual(allActive, [
			"run-2",
			"run-1",
			"run-0",
			"paused-2",
			"paused-1",
			"paused-0",
		]);
	} finally {
		await mount.unmount();
	}
});

test("failure ages out of Overview active slice and RunDetailSubagents slice when clock advances with no new props", async (t) => {
	const realStartMs = 1_800_000_000_000;
	const nowS = realStartMs / 1000;
	let intervalStarts = 0;
	const origSetInterval = globalThis.setInterval;
	const origWindowSetInterval = window.setInterval;
	const fakeInterval = () => {
		intervalStarts += 1;
		return 999_001;
	};
	globalThis.setInterval = fakeInterval;
	window.setInterval = fakeInterval;
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: realStartMs });

	const jobs = [
		{
			id: "expiring-fail",
			type: "task",
			status: "failed",
			label: "Expiring failure",
			session_id: "sess-exp",
			start_time: nowS - 900,
			settled_at: nowS - 880, // 20s left in the 900s attention window
			error_text: "RuntimeError: expiring",
		},
		...Array.from({ length: 2 }, (_, i) => ({
			id: `aged-fail-${i}`,
			type: "task",
			status: "failed",
			label: `Old failure ${i}`,
			session_id: `sess-old-${i}`,
			start_time: nowS - 3_000,
			settled_at: nowS - 2_700 - i,
		})),
		...Array.from({ length: 3 }, (_, i) => ({
			id: `run-${i}`,
			type: "task",
			status: "running",
			label: `Running ${i}`,
			session_id: `sess-run-${i}`,
			start_time: nowS - 90 + i * 10,
		})),
		...Array.from({ length: 4 }, (_, i) => ({
			id: `done-${i}`,
			type: "task",
			status: "done",
			label: `Done ${i}`,
			session_id: `sess-done-${i}`,
			start_time: nowS - 300,
			settled_at: nowS - 100 - i * 10,
		})),
	];
	// Derived while Date.now() is pinned, so measuredAtRealMs === measuredAtMs.
	const details = mod.deriveRunDetails({ jobs, todos: [], nowMs: realStartMs });

	let overviewMount = null;
	let panelMount = null;
	try {
		overviewMount = await mountIsolated(
			createElement(mod.OverviewSubagentsSection, {
				details,
				sessionId: "s-time-advance",
				childrenOpenable: true,
				onOpenSubagent: () => {},
			}),
		);
		panelMount = await mountIsolated(
			createElement(mod.RunDetailSubagents, {
				details,
				expanded: false,
				onToggleExpanded: () => {},
				onOpenChild: () => {},
				interactive: true,
				paneWidth: 420,
			}),
		);

		assert.deepEqual(subagentRowIds(overviewMount.host), [
			"run-2",
			"run-1",
			"run-0",
			"expiring-fail",
		]);
		assert.ok(
			buttonByText(overviewMount.host, (text) => text === "Show 6 finished"),
		);
		const initialPanelIds = panelRowIds(panelMount.host);
		assert.equal(
			initialPanelIds.length,
			6,
			"collapsed roster renders its full six-row slice",
		);
		assert.ok(initialPanelIds.includes("expiring-fail"));
		assert.ok(!initialPanelIds.some((id) => id.startsWith("aged-fail-")));
		assert.deepEqual(mod.onScreenFailures(details, realStartMs), [
			"expiring-fail",
		]);
		assert.equal(
			intervalStarts,
			0,
			"boundary-only clock starts ZERO setInterval timers",
		);

		// Advance 21s past the +20s expiry with NO prop updates and no parent render.
		await act(async () => {
			t.mock.timers.tick(21_000);
		});

		const activeList = overviewMount.host.querySelector("ul");
		const afterActiveIds = Array.from(
			activeList.querySelectorAll("[data-overview-subagent-row]"),
		).map((el) => el.getAttribute("data-overview-subagent-row"));
		assert.deepEqual(
			afterActiveIds,
			["run-2", "run-1", "run-0"],
			"expired failure floated out of Overview active slice with no new props",
		);
		assert.ok(
			buttonByText(overviewMount.host, (text) => text === "Show 7 finished"),
		);

		const afterPanelIds = panelRowIds(panelMount.host);
		assert.equal(afterPanelIds.length, 6);
		assert.ok(
			!afterPanelIds.includes("expiring-fail"),
			"expired failure dropped out of collapsed run-details panelSlice too",
		);
		assert.ok(afterPanelIds.slice(0, 3).every((id) => id.startsWith("run-")));
		assert.deepEqual(mod.onScreenFailures(details, Date.now()), []);
		assert.equal(
			intervalStarts,
			0,
			"still zero setInterval timers after boundary fire",
		);

		// Aged-out failure is still reachable behind Show N finished.
		await act(async () => {
			buttonByText(
				overviewMount.host,
				(text) => text === "Show 7 finished",
			).click();
		});
		assert.ok(subagentRowIds(overviewMount.host).includes("expiring-fail"));
	} finally {
		if (overviewMount) await overviewMount.unmount();
		if (panelMount) await panelMount.unmount();
		t.mock.timers.reset();
		globalThis.setInterval = origSetInterval;
		window.setInterval = origWindowSetInterval;
	}
});

test("Overview shows a recent failure beside running work and below the spinners", async (t) => {
	const nowMs = 1_800_000_000_000;
	const nowS = nowMs / 1000;
	const details = mod.deriveRunDetails({
		todos: [],
		nowMs,
		jobs: [
			{
				id: "recent-fail",
				type: "task",
				status: "failed",
				label: "Recent failure",
				session_id: "sess-rf",
				start_time: nowS - 120,
				settled_at: nowS - 60,
				error_text: "ValueError: recent boom",
			},
			...Array.from({ length: 5 }, (_, i) => ({
				id: `aged-fail-${i}`,
				type: "task",
				status: "failed",
				label: `Old failure ${i}`,
				session_id: `sess-af-${i}`,
				start_time: nowS - 3_000,
				settled_at: nowS - 2_000 - i,
			})),
			...Array.from({ length: 2 }, (_, i) => ({
				id: `run-${i}`,
				type: "task",
				status: "running",
				label: `Running ${i}`,
				session_id: `sess-r-${i}`,
				start_time: nowS - 50 + i * 10,
			})),
			...Array.from({ length: 4 }, (_, i) => ({
				id: `done-${i}`,
				type: "task",
				status: "done",
				label: `Done ${i}`,
				session_id: `sess-d-${i}`,
				start_time: nowS - 500,
				settled_at: nowS - 400 - i,
			})),
		],
	});
	const mount = await mountIsolated(
		createElement(mod.OverviewSubagentsSection, {
			details,
			sessionId: "s-recent-fail",
			childrenOpenable: true,
			onOpenSubagent: () => {},
		}),
	);
	try {
		assert.deepEqual(subagentRowIds(mount.host), [
			"run-1",
			"run-0",
			"recent-fail",
		]);
		assert.ok(buttonByText(mount.host, (text) => text === "Show 9 finished"));
	} finally {
		await mount.unmount();
	}
});

test("failure with no settle clock stays in Overview active fallback and schedules no expiry loop", async (t) => {
	const startMs = 1_800_000_000_000;
	const nowS = startMs / 1000;
	let boundaryTimers = 0;
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
	const details = mod.deriveRunDetails({
		todos: [],
		nowMs: startMs,
		jobs: [
			{
				id: "no-clock-fail",
				type: "task",
				status: "failed",
				label: "Clockless failure",
				session_id: "sess-nc",
				start_time: 0,
				settled_at: null,
				error_text: "clockless",
			},
			{
				id: "live-1",
				type: "task",
				status: "running",
				label: "Live child",
				session_id: "sess-l1",
				start_time: nowS - 10,
			},
		],
	});
	// Track timeouts of multi-second scale (the 15-minute boundary timer); Radix
	// hover cards use sub-second delays and are not mounted while unhovered.
	const origWindowSetTimeout = window.setTimeout;
	window.setTimeout = (fn, ms, ...rest) => {
		if (typeof ms === "number" && ms >= 100_000) boundaryTimers += 1;
		return origWindowSetTimeout(fn, ms, ...rest);
	};
	let mount = null;
	try {
		mount = await mountIsolated(
			createElement(mod.OverviewSubagentsSection, {
				details,
				sessionId: "s-noclock",
				childrenOpenable: true,
				onOpenSubagent: () => {},
			}),
		);
		assert.deepEqual(subagentRowIds(mount.host), ["live-1", "no-clock-fail"]);
		await act(async () => {
			t.mock.timers.tick(60 * 60 * 1000); // one full hour with no settle clock
		});
		assert.deepEqual(subagentRowIds(mount.host), ["live-1", "no-clock-fail"]);
		assert.equal(
			boundaryTimers,
			0,
			"fallback failure with no settle clock schedules no expiry timer",
		);
	} finally {
		if (mount) await mount.unmount();
		t.mock.timers.reset();
		window.setTimeout = origWindowSetTimeout;
	}
});

/*
 * M1 regression: `setTimeout` delays are 32-bit in both Node and Chromium, so a
 * corrupt far-future `settled_at` (epoch milliseconds written into the seconds
 * field, a stamp 90 days out, or `Number.MAX_VALUE` whose `* 1000` overflows to
 * `Infinity`) used to arm ~1.8e15 ms timers that engines clamp/wrap to 0-1 ms.
 * Each immediate fire bumped `tick`, recomputed the same still-future expiry and
 * re-armed forever. These pin the `useFailureAttentionClock` guard through BOTH
 * real consumers (`OverviewSubagentsSection` and `RunDetailSubagents`).
 */
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

function trackTimers() {
	const delays = [];
	let intervalStarts = 0;
	const origSetTimeout = globalThis.setTimeout;
	const origSetInterval = globalThis.setInterval;
	const origWindowSetInterval = window.setInterval;
	globalThis.setTimeout = (fn, ms, ...rest) => {
		delays.push(ms);
		return origSetTimeout(fn, ms, ...rest);
	};
	const countingInterval = (...args) => {
		intervalStarts += 1;
		return origSetInterval(...args);
	};
	globalThis.setInterval = countingInterval;
	window.setInterval = countingInterval;
	return {
		delays,
		get intervalStarts() {
			return intervalStarts;
		},
		restore: () => {
			globalThis.setTimeout = origSetTimeout;
			globalThis.setInterval = origSetInterval;
			window.setInterval = origWindowSetInterval;
		},
	};
}

const mountFailureClockConsumers = async (details, sessionId) => {
	const overview = await mountIsolated(
		createElement(mod.OverviewSubagentsSection, {
			details,
			sessionId,
			childrenOpenable: true,
			onOpenSubagent: () => {},
		}),
	);
	let panel = null;
	try {
		panel = await mountIsolated(
			createElement(mod.RunDetailSubagents, {
				details,
				expanded: false,
				onToggleExpanded: () => {},
				onOpenChild: () => {},
				interactive: true,
				paneWidth: 420,
			}),
		);
	} catch (err) {
		await overview.unmount();
		throw err;
	}
	return {
		overviewHost: overview.host,
		unmount: async () => {
			await overview.unmount();
			await panel.unmount();
		},
	};
};

test("failure attention clock skips far-future and non-finite expiry timers under simulated time passage", async (t) => {
	const startMs = 1_800_000_000_000;
	const nowS = startMs / 1000;
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
	const tracker = trackTimers();
	let mounted = null;
	try {
		const details = mod.deriveRunDetails({
			nowMs: startMs,
			todos: [],
			jobs: [
				{
					id: "ms-in-s",
					type: "task",
					status: "failed",
					label: "Epoch ms in seconds field",
					session_id: "sess-ms-in-s",
					start_time: nowS - 1_000,
					settled_at: 1_800_000_000_000,
					error_text: "corrupt stamp",
				},
				{
					id: "ninety-days",
					type: "task",
					status: "failed",
					label: "Ninety days out",
					session_id: "sess-90d",
					start_time: nowS - 1_000,
					settled_at: nowS + 60 * 60 * 24 * 90,
					error_text: "far future",
				},
				{
					id: "twenty-five-days",
					label: "Just past the 32-bit timer horizon (25 days)",
					status: "failed",
					type: "task",
					session_id: "sess-25d",
					start_time: nowS - 1_000,
					settled_at: nowS + 25 * 24 * 60 * 60,
					error_text: "~2.16e9 ms out, just above 2^31 - 1",
				},
				{
					id: "inf-expiry",
					type: "task",
					status: "failed",
					label: "Non-finite expiry",
					session_id: "sess-inf",
					start_time: nowS - 1_000,
					settled_at: Number.MAX_VALUE,
					error_text: "overflows *1000 to Infinity",
				},
				{
					id: "run-live",
					type: "task",
					status: "running",
					label: "Live child",
					session_id: "sess-live",
					start_time: nowS - 30,
				},
			],
		});
		assert.ok(
			mod.overviewSubagentSlices(details.subagents, nowS).activeRows.length >=
				3,
			"corrupt future stamps fall inside the fallback attention window",
		);

		mounted = await mountFailureClockConsumers(details, "s-overflow-timers");
		assert.deepEqual(
			tracker.delays,
			[],
			"zero setTimeout calls for overflow-only and non-finite expiry boundaries",
		);

		for (let step = 0; step < 6; step++) {
			await act(async () => {
				t.mock.timers.tick(30 * 60 * 1000);
			});
		}
		assert.deepEqual(
			tracker.delays,
			[],
			"three simulated hours create no timer and no re-arm chain",
		);
		assert.equal(tracker.intervalStarts, 0, "never falls back to setInterval");
		assert.ok(
			subagentRowIds(mounted.overviewHost).includes("run-live"),
			"running child stays rendered while corrupt timers are skipped",
		);
	} finally {
		if (mounted) await mounted.unmount();
		tracker.restore();
		t.mock.timers.reset();
	}
});

test("failure attention clock holds zero re-arms for corrupt stamps over a real-timer wait", async () => {
	const nowMs = Date.now();
	const nowS = nowMs / 1000;
	const details = mod.deriveRunDetails({
		nowMs,
		todos: [],
		jobs: [
			{
				id: "ms-in-s-real",
				type: "task",
				status: "failed",
				label: "Reviewer repro stamp",
				session_id: "sess-ms-real",
				start_time: nowS - 1_000,
				settled_at: 1_800_000_000_000,
				error_text: "epoch ms in seconds",
			},
			{
				id: "ninety-days-real",
				type: "task",
				status: "failed",
				label: "Ninety days out",
				session_id: "sess-90d-real",
				start_time: nowS - 1_000,
				settled_at: nowS + 60 * 60 * 24 * 90,
				error_text: "90 days out",
			},
			{
				id: "run-live-real",
				type: "task",
				status: "running",
				label: "Live child",
				session_id: "sess-live-real",
				start_time: nowS - 30,
			},
		],
	});
	const tracker = trackTimers();
	let mounted = null;
	try {
		mounted = await mountFailureClockConsumers(details, "s-real-overflow");
		await act(async () => {
			await sleep(80);
		});
		assert.deepEqual(
			tracker.delays,
			[],
			"80ms of real timers schedules zero overflowing timeouts and zero re-arms",
		);
		assert.equal(tracker.intervalStarts, 0);
	} finally {
		if (mounted) await mounted.unmount();
		tracker.restore();
	}
});

test("failure attention clock still times a normal expiry beside corrupt far-future stamps", async (t) => {
	const startMs = 1_800_000_000_000;
	const nowS = startMs / 1000;
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
	const origSetTimeout = globalThis.setTimeout;
	const delays = [];
	globalThis.setTimeout = (fn, ms, ...rest) => {
		delays.push(ms);
		return origSetTimeout(fn, ms, ...rest);
	};
	let mount = null;
	try {
		const details = mod.deriveRunDetails({
			nowMs: startMs,
			todos: [],
			jobs: [
				{
					id: "ms-in-s-beside",
					type: "task",
					status: "failed",
					label: "Corrupt far-future",
					session_id: "sess-beside-c",
					start_time: nowS - 1_000,
					settled_at: 1_800_000_000_000,
					error_text: "corrupt",
				},
				{
					id: "normal-expiring",
					type: "task",
					status: "failed",
					label: "Normal in-window failure",
					session_id: "sess-beside-n",
					start_time: nowS - 900,
					settled_at: nowS - 880,
					error_text: "boom",
				},
				{
					id: "run-beside",
					type: "task",
					status: "running",
					label: "Live child",
					session_id: "sess-beside-r",
					start_time: nowS - 30,
				},
			],
		});
		mount = await mountIsolated(
			createElement(mod.OverviewSubagentsSection, {
				details,
				sessionId: "s-normal-beside-overflow",
				childrenOpenable: true,
				onOpenSubagent: () => {},
			}),
		);
		assert.deepEqual(
			delays,
			[20_025],
			"exactly one one-shot timer at the normal expiry plus the existing 25ms cushion",
		);
		assert.ok(
			delays.every(
				(d) =>
					typeof d === "number" &&
					Number.isFinite(d) &&
					d > 0 &&
					d <= MAX_TIMEOUT_DELAY_MS,
			),
			"every scheduled delay is finite and inside (0, 2^31-1]",
		);
		assert.ok(subagentRowIds(mount.host).includes("normal-expiring"));

		// At 20s the inclusive 900s edge has not crossed yet (cushion is 25ms).
		await act(async () => {
			t.mock.timers.tick(20_000);
		});
		assert.ok(subagentRowIds(mount.host).includes("normal-expiring"));

		// Crossing the 25ms cushion fires the timer once; the corrupt boundary
		// left behind overflows the 32-bit horizon and must NOT re-arm.
		await act(async () => {
			t.mock.timers.tick(26);
		});
		assert.ok(!subagentRowIds(mount.host).includes("normal-expiring"));
		assert.ok(
			subagentRowIds(mount.host).includes("run-beside"),
			"live row is untouched by failure ageing",
		);
		assert.deepEqual(
			delays,
			[20_025],
			"no re-arm chain after the normal failure ages out beside a corrupt stamp",
		);
	} finally {
		if (mount) await mount.unmount();
		globalThis.setTimeout = origSetTimeout;
		t.mock.timers.reset();
	}
});
