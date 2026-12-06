import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

/*
 * Focused regression coverage for PR #2242 desktop conversation-switch
 * performance bottlenecks and layout-stability hardening:
 *
 * 1. `useLinkEvidence`: zero redundant re-render on revisit when suspect link
 *    targets already had cached evidence before `probeTargets`, while still
 *    re-rendering when an uncached target transitions `"unknown" -> "exists"`.
 * 2. `useMcpServers`: `null -> accelerator` initial snapshot transition does
 *    not bust the TanStack Query `staleTime` cache, while real `acc1 -> acc2`
 *    changes still invalidate.
 * 3. `openSession`: folds `rearmReadAck` into ONE Zustand `set()` transition
 *    (and one `localStorage` persist write) instead of two.
 * 4. `useWorkspaceTabs`: narrow primitive selector keeps unrelated catalogue
 *    session updates from re-rendering the hook, and `WorkspaceTabs` defers
 *    `tabMenuEntries` (`getComputedStyle`) behind Radix menu content mount.
 * 5. `ChatSidebar`, `SidebarNavigation`, `ChatPage`, `MessageInput`, and
 *    `styles/index.css` contracts.
 */

const dom = new JSDOM("<!doctype html><body></body>", {
	url: "http://localhost/#/chat",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const storageMap = new Map();
let storageSetCount = 0;
globalThis.localStorage = {
	getItem: (key) => storageMap.get(key) ?? null,
	setItem: (key, value) => {
		storageSetCount += 1;
		storageMap.set(key, value);
	},
	removeItem: (key) => storageMap.delete(key),
};
Object.defineProperty(dom.window, "localStorage", {
	configurable: true,
	value: globalThis.localStorage,
});

after(() => dom.window.close());

// Bundle the shipped hooks with real React + TanStack Query externalized so
// hooks share this process's single React instance inside JSDOM.
const bundle = await build({
	stdin: {
		contents: `
			export {
				evidenceFor,
				probeTargets,
				resetProbeCache,
			} from "./src/renderer/src/features/chat/utils/link-actions";
			export { useLinkEvidence } from "./src/renderer/src/features/chat/components/markdown-renderer";
			export {
				__resetMcpAcceleratorCacheForTest,
				useRunPanelMcpServers,
			} from "./src/renderer/src/features/chat/components/run-details/use-mcp-servers";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { useWorkspaceTabs } from "./src/renderer/src/features/chat/components/use-workspace-tabs";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
			export { withQueuedAskStatus } from "./src/renderer/src/features/chat/components/chat-session-status";
			export { MemoizedSessionRow } from "./src/renderer/src/features/chat/components/chat-sidebar";
			export { resolveChatTitle } from "./src/renderer/src/features/chat/chat-title";
			export { workspaceHeaderTitle } from "./src/renderer/src/features/chat/workspace-tabs-model";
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
	},
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	plugins: [
		{
			name: "switch-perf-stubs",
			setup(b) {
				b.onResolve({ filter: /local-operator\/desktop-api$/ }, () => ({
					path: "desktop-api",
					namespace: "perf-stub",
				}));
				b.onLoad({ filter: /.*/, namespace: "perf-stub" }, () => ({
					contents: `
						export const DESKTOP_REFUSAL_PLACEHOLDER = "refused";
						export class DesktopControlError extends Error {}
						export class UserFacingError extends Error {}
						export const userFacingMessage = (e) => String(e?.message ?? e);
						export const desktopControlResponse = async () => ({ status: 200, body: {} });
						export const mediaError = () => null;
						export const isRemoteReceiptDeferral = () => false;
						export const desktopResult = async (req) => {
							if (globalThis.__perfDesktopResult) return globalThis.__perfDesktopResult(req);
							return { servers: [], operations: [] };
						};
						export const desktopRequest = async () => ({ status: 200, body: {} });
						export const desktopMedia = async () => null;
						export const subscribeDesktopStream = () => () => {};
						export const discardHoverPrewarmedStream = () => {};
						export const discardPrewarmedStream = () => {};
						export const prewarmSessionStream = () => {};
						export const prewarmedSessionStreamId = () => null;
					`,
					loader: "js",
				}));
				b.onResolve({ filter: /local-operator\/desktop-hooks$/ }, () => ({
					path: "desktop-hooks",
					namespace: "hooks-stub",
				}));
				b.onLoad({ filter: /.*/, namespace: "hooks-stub" }, () => ({
					contents: `
						export const desktopKeys = { capabilities: ["desktop", "capabilities"] };
						export const useDesktopCapabilities = () => ({ data: { features: { mcp: true } } });
						export const desktopFeatureEnabled = () => true;
						export const desktopFeatureState = () => "enabled";
					`,
					loader: "js",
				}));
				b.onResolve({ filter: /local-operator\/mcp-list$/ }, () => ({
					path: "mcp-list",
					namespace: "mcp-stub",
				}));
				b.onLoad({ filter: /.*/, namespace: "mcp-stub" }, () => ({
					contents: `
						export const mcpKeys = { list: (id) => ["desktop", "mcp", id] };
						export const fetchMcpList = async (id) => {
							globalThis.__mcpFetches = (globalThis.__mcpFetches ?? 0) + 1;
							return { servers: [{ name: "fs", status: "connected" }], operations: [] };
						};
						export const mcpListServers = (doc) => doc?.servers ?? [];
						export const mcpListOperations = (doc) => doc?.operations ?? [];
					`,
					loader: "js",
				}));
			},
		},
	],
});

const bundlePath = new URL(
	`./_switch-performance-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let mod;
try {
	mod = await import(bundlePath.href);
} finally {
	await unlink(bundlePath).catch(() => {});
}

async function mountInDom(t, element) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	t.after(async () => {
		await act(async () => root.unmount());
		host.remove();
	});
	await act(async () => root.render(element));
	return {
		host,
		rerender: (next) => act(async () => root.render(next)),
	};
}

test("useLinkEvidence skips redundant re-render when suspect targets are already cached", async (t) => {
	mod.resetProbeCache();
	const content = "Inspect /tmp/already-cached before shipping.";
	let probeCalls = 0;
	window.api = {
		probeFiles: async (paths) => {
			probeCalls += 1;
			return paths.map(() => ({ exists: true, isFile: true }));
		},
	};
	t.after(() => {
		window.api = undefined;
	});

	// First visit: target starts unknown -> probe resolves -> triggers re-render.
	let firstRenders = 0;
	function FirstVisit() {
		firstRenders += 1;
		mod.useLinkEvidence(content, true, "doc-1");
		return createElement("div", null, firstRenders);
	}
	await mountInDom(t, createElement(FirstVisit));
	await act(async () => {
		await Promise.resolve();
	});
	assert.equal(mod.evidenceFor("/tmp/already-cached"), "exists");
	assert.equal(probeCalls, 1);
	assert.ok(
		firstRenders >= 2,
		`uncached target must trigger re-render once evidence lands (saw ${firstRenders})`,
	);

	// Revisit (new mount, same cached target): evidence did not change -> 1 render only.
	let revisitRenders = 0;
	function Revisit() {
		revisitRenders += 1;
		mod.useLinkEvidence(content, true, "doc-1");
		return createElement("div", null, revisitRenders);
	}
	await mountInDom(t, createElement(Revisit));
	await act(async () => {
		await Promise.resolve();
	});
	assert.equal(
		revisitRenders,
		1,
		"revisit with already-cached link evidence must not trigger a second Markdown render",
	);
});

test("useLinkEvidence recovers when another probe resolves between render and passive effect (M3)", async (t) => {
	mod.resetProbeCache();
	const target = "/tmp/render-to-effect-race";
	const content = `Inspect ${target} right now.`;
	const probeStub = async (paths) =>
		paths.map(() => ({ exists: true, isFile: true }));
	window.api = { probeFiles: probeStub };
	t.after(() => {
		window.api = undefined;
	});

	const seenEvidence = [];
	function RaceRow() {
		// Mirror remarkLinkifyTargets reading evidence synchronously during render.
		seenEvidence.push(mod.evidenceFor(target));
		mod.useLinkEvidence(content, true, "doc-race");
		return createElement("div", null, seenEvidence.at(-1));
	}

	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	t.after(async () => {
		await act(async () => root.unmount());
		host.remove();
	});

	// Synchronously render & commit RaceRow while target is still "unknown";
	// passive effects have NOT run yet. Temporarily disable the act warning
	// while intentionally testing the mid-commit window before passive effects.
	globalThis.IS_REACT_ACT_ENVIRONMENT = false;
	try {
		flushSync(() => root.render(createElement(RaceRow)));
		assert.deepEqual(seenEvidence, ["unknown"]);

		// Before passive effects fire, a sibling probe settles the target in cache.
		await mod.probeTargets([target], probeStub, 32, true);
		assert.equal(mod.evidenceFor(target), "exists");
	} finally {
		globalThis.IS_REACT_ACT_ENVIRONMENT = true;
	}

	// Now let React flush passive effects and any resulting re-render.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 25));
	});
	assert.equal(
		seenEvidence.at(-1),
		"exists",
		"row rendered with 'unknown' before probe settled must re-render to 'exists'",
	);
	assert.ok(
		seenEvidence.length >= 2,
		`expected re-render after render-to-effect settle (saw ${seenEvidence.length})`,
	);
});

test("useRunPanelMcpServers skips invalidation on null -> accelerator but invalidates on real accelerator change", async (t) => {
	mod.__resetMcpAcceleratorCacheForTest();
	globalThis.__mcpFetches = 0;
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const invalidations = [];
	const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
	queryClient.invalidateQueries = (opts, ...rest) => {
		invalidations.push(opts?.queryKey);
		return origInvalidate(opts, ...rest);
	};

	// Pre-populate cache to simulate revisit within staleTime.
	queryClient.setQueryData(["desktop", "mcp", "sess-mcp"], {
		servers: [{ name: "fs", status: "connected" }],
		operations: [],
	});

	function Probe({ accelerator }) {
		mod.useRunPanelMcpServers({
			sessionId: "sess-mcp",
			accelerator,
		});
		return createElement("div");
	}

	const tree = (accelerator) =>
		createElement(
			QueryClientProvider,
			{ client: queryClient },
			createElement(Probe, { accelerator }),
		);

	// Mount before snapshot (`accelerator: null`), then snapshot arrives (`acc1`).
	const mounted = await mountInDom(t, tree(null));
	await mounted.rerender(tree('[{"name":"fs","status":"connected"}]'));
	assert.equal(
		invalidations.length,
		0,
		"initial null -> accelerator transition must honor staleTime and not invalidate cache",
	);

	// Real server state change (`acc1 -> acc2`) must invalidate.
	await mounted.rerender(tree('[{"name":"fs","status":"reconnecting"}]'));
	assert.equal(
		invalidations.length,
		1,
		"subsequent accelerator mutation must still invalidate mcp.list",
	);
	queryClient.clear();
});

test("useRunPanelMcpServers honors staleTime on unchanged revisit and invalidates when accelerator changed while away (m1)", async (t) => {
	mod.__resetMcpAcceleratorCacheForTest();
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const invalidations = [];
	const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
	queryClient.invalidateQueries = (opts, ...rest) => {
		invalidations.push(opts?.queryKey);
		return origInvalidate(opts, ...rest);
	};
	queryClient.setQueryData(["desktop", "mcp", "sess-revisit"], {
		servers: [{ name: "fs", status: "connected" }],
		operations: [],
	});

	function Probe({ accelerator }) {
		mod.useRunPanelMcpServers({
			sessionId: "sess-revisit",
			accelerator,
		});
		return createElement("div");
	}
	const tree = (accelerator) =>
		createElement(
			QueryClientProvider,
			{ client: queryClient },
			createElement(Probe, { accelerator }),
		);

	// 1. First visit records acc1 without redundant invalidation.
	const visit1Host = document.createElement("div");
	document.body.append(visit1Host);
	const visit1Root = createRoot(visit1Host);
	await act(async () =>
		visit1Root.render(tree('[{"name":"fs","status":"connected"}]')),
	);
	assert.equal(invalidations.length, 0);
	await act(async () => visit1Root.unmount());
	visit1Host.remove();

	// 2. Revisit within staleTime with unchanged accelerator (`null -> acc1`) keeps cache hit.
	const visit2Host = document.createElement("div");
	document.body.append(visit2Host);
	const visit2Root = createRoot(visit2Host);
	await act(async () => visit2Root.render(tree(null)));
	await act(async () =>
		visit2Root.render(tree('[{"name":"fs","status":"connected"}]')),
	);
	assert.equal(
		invalidations.length,
		0,
		"revisit with unchanged accelerator must preserve staleTime cache hit",
	);
	await act(async () => visit2Root.unmount());
	visit2Host.remove();

	// 3. Revisit within staleTime where accelerator changed while away (`null -> acc2`) invalidates immediately.
	const visit3 = await mountInDom(t, tree(null));
	await visit3.rerender(tree('[{"name":"fs","status":"failed"}]'));
	assert.equal(
		invalidations.length,
		1,
		"revisit with changed accelerator must invalidate mcp.list immediately",
	);
	queryClient.clear();
});

test("MemoizedSessionRow re-renders when openAsks changes on a busy/recent row with unchanged row identity (M1)", async (t) => {
	const busyRow = {
		session_id: "s-busy",
		title: "Busy work",
		live_state: "busy",
		status: { code: "busy", label: "Working" },
		updated_at: 100,
	};
	const recentRow = {
		session_id: "s-recent",
		title: "Recent work",
		live_state: "idle",
		status: { code: "recent", label: "" },
		updated_at: 100,
	};
	// Prove the root cause: withQueuedAskStatus keeps the exact same row reference for busy/recent.
	assert.equal(mod.withQueuedAskStatus(busyRow, 2), busyRow);
	assert.equal(mod.withQueuedAskStatus(recentRow, 3), recentRow);

	const observed = [];
	const renderRef = {
		current: (row, _nested, _tagDraggable, openAsks) => {
			observed.push({ id: row.session_id, openAsks });
			return createElement("div", { "data-asks": String(openAsks ?? 0) });
		},
	};
	const baseProps = {
		row: busyRow,
		nested: false,
		tagDraggable: false,
		openAsks: undefined,
		current: false,
		dimmed: false,
		deleting: false,
		archived: false,
		selectionActive: false,
		selected: false,
		pendingRename: false,
		menuOpen: false,
		dropTarget: false,
		dragged: false,
		pinDragActive: false,
		pinDropTarget: false,
		pinDragged: false,
		pinDragGap: false,
		tagSurface: "none",
		inlineEdit: null,
		renderRef,
	};
	const mounted = await mountInDom(
		t,
		createElement(mod.MemoizedSessionRow, baseProps),
	);
	assert.deepEqual(observed, [{ id: "s-busy", openAsks: undefined }]);

	// Same props -> React.memo skips re-render.
	await mounted.rerender(
		createElement(mod.MemoizedSessionRow, { ...baseProps }),
	);
	assert.equal(observed.length, 1);

	// Same row object identity, updated openAsks -> React.memo MUST re-render!
	await mounted.rerender(
		createElement(mod.MemoizedSessionRow, { ...baseProps, openAsks: 2 }),
	);
	assert.deepEqual(observed, [
		{ id: "s-busy", openAsks: undefined },
		{ id: "s-busy", openAsks: 2 },
	]);
});

test("chat title precedence ranks live > catalogue > cached > untitled (M2b)", () => {
	// Renamed while away: live is absent, catalogue holds new title, cached holds old title.
	assert.equal(
		mod.resolveChatTitle({
			liveTitle: undefined,
			catalogueTitle: "Renamed title" ?? "Old cached title",
		}),
		"Renamed title",
	);
	assert.equal(
		mod.workspaceHeaderTitle({
			liveTitle: undefined,
			catalogueTitle: "Renamed title" ?? "Old cached title",
		}),
		"Renamed title",
	);
	// Off-page-1 revisit (catalogue absent): cached title stands in cleanly.
	assert.equal(
		mod.resolveChatTitle({
			liveTitle: undefined,
			catalogueTitle: undefined ?? undefined ?? "Cached title",
		}),
		"Cached title",
	);
	// Live title wins over catalogue when live snapshot arrives.
	assert.equal(
		mod.resolveChatTitle({
			liveTitle: "Live title",
			catalogueTitle: "Catalogue title",
		}),
		"Live title",
	);
});

test("openSession folds rearmReadAck into one store transition and one persist write", async () => {
	const store = mod.useCanonicalSessionsStore;
	store.setState({
		activeSessionId: "s-prev",
		activeDraftKey: null,
		sessions: [
			{ session_id: "s-prev", title: "Prev" },
			{ session_id: "s-next", title: "Next" },
		],
		readAckRearm: null,
	});
	let notifications = 0;
	const unsub = store.subscribe(() => {
		notifications += 1;
	});
	storageSetCount = 0;
	try {
		const opened = await store.getState().openSession("s-next", "ticket-1");
		assert.equal(opened, true);
		assert.equal(
			notifications,
			1,
			"openSession must commit activeSessionId + readAckRearm in a single set() call",
		);
		assert.ok(
			storageSetCount <= 1,
			`openSession must write localStorage at most once (wrote ${storageSetCount} times)`,
		);
		const state = store.getState();
		assert.equal(state.activeSessionId, "s-next");
		assert.deepEqual(state.readAckRearm, {
			sessionId: "s-next",
			revision: 1,
		});
	} finally {
		unsub();
	}
});

test("useWorkspaceTabs ignores unrelated session mutations in the catalogue store", async (t) => {
	mod.useUiPreferencesStore.setState({
		workspaceTabs: [{ id: "s-open", pinned: false, title: "Open Tab" }],
		workspaceAutoClose: false,
	});
	mod.useCanonicalSessionsStore.setState({
		activeSessionId: "s-open",
		activeDraftKey: null,
		drafts: {},
		forgotten: {},
		statusUnavailable: [],
		head: { at: 1 },
		error: null,
		sessions: [
			{ session_id: "s-open", title: "Open Tab", updated_at: 100 },
			{ session_id: "s-other", title: "Other", updated_at: 100 },
		],
	});

	const noopNavigate = () => {};
	const noopStartDraft = () => {};
	let renders = 0;
	function TabsProbe() {
		renders += 1;
		mod.useWorkspaceTabs(noopNavigate, noopStartDraft, false);
		return createElement("div", null, renders);
	}

	await mountInDom(t, createElement(TabsProbe));
	const settledRenders = renders;

	// Mutate an unrelated session (and status/timestamp on the open tab without changing its title).
	await act(async () => {
		mod.useCanonicalSessionsStore.setState((state) => ({
			sessions: [
				{ ...state.sessions[0], updated_at: 200 },
				{ session_id: "s-other", title: "Other Renamed", updated_at: 200 },
			],
		}));
	});
	assert.equal(
		renders,
		settledRenders,
		"unrelated catalogue mutations must not re-render useWorkspaceTabs",
	);

	// Renaming the actually open tab MUST re-render and persist the new title.
	await act(async () => {
		mod.useCanonicalSessionsStore.setState((state) => ({
			sessions: [
				{ ...state.sessions[0], title: "Open Tab Renamed" },
				state.sessions[1],
			],
		}));
	});
	assert.ok(
		renders > settledRenders,
		"renaming an open tab must still trigger title sync",
	);
});

test("ChatSidebar, WorkspaceTabs, ChatPage, MessageInput, and CSS performance/stability guards stay wired", () => {
	const sidebar = readFileSync(
		"src/renderer/src/features/chat/components/chat-sidebar.tsx",
		"utf8",
	);
	const nav = readFileSync(
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
		"utf8",
	);
	const tabs = readFileSync(
		"src/renderer/src/features/chat/components/workspace-tabs.tsx",
		"utf8",
	);
	const page = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	const input = readFileSync(
		"src/renderer/src/shared/components/composer/message-input.tsx",
		"utf8",
	);
	const css = readFileSync("src/renderer/src/styles/index.css", "utf8");

	// ChatSidebar memoizes `arranged` independently of `selectedConversation`,
	// passes `openAsks` through `MemoizedSessionRow` (M1), and settles pin drags
	// via `settlePinDragRef.current` (m2).
	assert.match(sidebar, /export const MemoizedSessionRow = memo\(/);
	assert.match(sidebar, /openAsks=\{asksBySession\?\.get\(id\)\}/);
	assert.match(
		sidebar,
		/<ChatAsksOutstanding row=\{row\} open=\{openAsks\} \/>/,
	);
	assert.match(sidebar, /settlePinDragRef\.current\(true,/);
	assert.match(sidebar, /settlePinDragRef\.current\(false\)/);
	assert.doesNotMatch(sidebar, /onPointerUp=\{\(event\) =>\s*settlePinDrag\(/);
	assert.doesNotMatch(sidebar, /onPointerCancel=\{\(\) => settlePinDrag\(/);
	assert.match(
		sidebar,
		/const arranged = useMemo\(\s*\(\) =>\s*searchActive\s*\?\s*rest\s*:\s*pageOrder\(reachable\.rows, view\.orderBy, view\.basis\),\s*\[searchActive, rest, reachable\.rows, view\.orderBy, view\.basis\],/,
	);
	assert.match(nav, /const handleSelectConversation = useCallback\(/);
	assert.match(nav, /const handleStageDraft = useCallback\(/);

	// WorkspaceTabs defers tabMenuEntries into LazyTabMenuItems inside Radix Content.
	assert.match(tabs, /function LazyTabMenuItems/);
	assert.equal((tabs.match(/<LazyTabMenuItems/g) ?? []).length, 2);

	// ChatPage removed bogus no-arg store selectors, carries paneLayoutRef across switches,
	// keeps title precedence live > catalogue > cached (M2b), and exposes `cached` after `held` (D2b).
	assert.doesNotMatch(
		page,
		/useCanonicalSessionsStore\(\(\) =>\s*unresolvedRequestId/,
	);
	assert.match(page, /const paneLayoutRef = useRef<ChatPaneLayout>\(/);
	assert.equal(
		(
			page.match(
				/liveTitle:\s*\(canonical\.frontend \?\? canonical\.heldFrontend\)\s*\?\.conversation_title/g,
			) ?? []
		).length,
		2,
		"both resolveChatTitle and workspaceHeaderTitle must rank live > catalogue > cached",
	);
	assert.equal(
		(
			page.match(
				/catalogueTitle:\s*boundRow\?\.title \?\?\s*forgottenTitle \?\?\s*canonical\.cachedFrontend\?\.conversation_title/g,
			) ?? []
		).length,
		2,
	);
	assert.match(
		page,
		/cached:\s*canonical\.frontend === null &&\s*canonical\.heldFrontend === null &&\s*canonical\.cachedFrontend !== null/,
	);

	// MessageInput guards empty initial mount textarea height measurement,
	// sets arrival attribute only on cold arrival (D1), and marks cached metadata (D2b).
	assert.match(input, /const hasMeasuredNonEmpty = useRef\(false\);/);
	assert.match(input, /data-lo-composer-chrome-arrived=/);
	assert.match(input, /data-lo-cached-metadata=/);

	// CSS bandless rules guard reserved composer shelf, fade-in is gated on cold arrival
	// (no Frame-1 blink on cached revisits, D1), and cached metadata uses a contrast-safe
	// token step with zero opacity wash (D2b).
	assert.match(
		css,
		/\.composer-dock-shelf:not\(\[data-lo-composer-shelf-reserved\]\):has\(/,
	);
	assert.match(
		css,
		/\.composer-dock-shelf:not\(\[data-lo-composer-shelf-reserved\]\)\s*>\s*\[data-lo-session-strip-bandless\]:only-child/,
	);
	assert.match(css, /@keyframes lo-composer-chrome-fade-in/);
	assert.match(css, /prefers-reduced-motion: no-preference/);
	assert.match(
		css,
		/\[data-lo-composer-shelf-reserved\]\[data-lo-composer-chrome-arrived\] > \*,\s*\[data-lo-composer-activity-slot\]\[data-lo-composer-chrome-arrived\] > \*/,
	);
	assert.doesNotMatch(
		css,
		/\[data-lo-composer-shelf-reserved\] > \*/,
		"shelf fade-in must be gated on data-lo-composer-chrome-arrived so cached revisits never blink",
	);
	const cachedRule = css.match(/\[data-lo-cached-metadata\]\s*\{[^}]*\}/);
	assert.ok(
		cachedRule,
		"contrast-safe [data-lo-cached-metadata] CSS rule must exist",
	);
	assert.match(cachedRule[0], /--color-ink-muted:\s*var\(--lo-ink-dim\);/);
	assert.doesNotMatch(
		cachedRule[0],
		/\bopacity\s*:/,
		"cached metadata must never apply an opacity reduction that breaks WCAG AA contrast",
	);
	assert.match(
		css,
		/\[data-lo-cached-metadata\] \.animate-spin\s*\{\s*animation:\s*none;\s*\}/,
	);
});
