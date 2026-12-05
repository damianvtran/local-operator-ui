import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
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
			export { useRunPanelMcpServers } from "./src/renderer/src/features/chat/components/run-details/use-mcp-servers";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { useWorkspaceTabs } from "./src/renderer/src/features/chat/components/use-workspace-tabs";
			export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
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
						export class DesktopControlError extends Error {}
						export class UserFacingError extends Error {}
						export const userFacingMessage = (e) => String(e?.message ?? e);
						export const desktopResult = async (req) => {
							if (globalThis.__perfDesktopResult) return globalThis.__perfDesktopResult(req);
							return { servers: [], operations: [] };
						};
						export const desktopRequest = async () => ({ status: 200, body: {} });
						export const desktopMedia = async () => null;
						export const subscribeDesktopStream = () => () => {};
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

test("useRunPanelMcpServers skips invalidation on null -> accelerator but invalidates on real accelerator change", async (t) => {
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

	// ChatSidebar memoizes `arranged` independently of `selectedConversation` and memoizes rows.
	assert.match(sidebar, /const MemoizedSessionRow = memo\(/);
	assert.match(
		sidebar,
		/const arranged = useMemo\(\s*\(\) =>\s*searchActive\s*\?\s*rest\s*:\s*pageOrder\(reachable\.rows, view\.orderBy, view\.basis\),\s*\[searchActive, rest, reachable\.rows, view\.orderBy, view\.basis\],/,
	);
	assert.match(nav, /const handleSelectConversation = useCallback\(/);
	assert.match(nav, /const handleStageDraft = useCallback\(/);

	// WorkspaceTabs defers tabMenuEntries into LazyTabMenuItems inside Radix Content.
	assert.match(tabs, /function LazyTabMenuItems/);
	assert.equal((tabs.match(/<LazyTabMenuItems/g) ?? []).length, 2);

	// ChatPage removed bogus no-arg store selectors and carries paneLayoutRef across switches.
	assert.doesNotMatch(
		page,
		/useCanonicalSessionsStore\(\(\) =>\s*unresolvedRequestId/,
	);
	assert.match(page, /const paneLayoutRef = useRef<ChatPaneLayout>\(/);

	// MessageInput guards empty initial mount textarea height measurement.
	assert.match(input, /const hasMeasuredNonEmpty = useRef\(false\);/);

	// CSS bandless rules guard reserved composer shelf and fade is opacity-only under reduced-motion.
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
});
