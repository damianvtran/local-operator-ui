import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * TODAY'S SIDEBAR, pinned. Two mounts of the shipped components, each compared
 * with `scripts/fixtures/chat-sidebar-today.golden.json`:
 *
 *   1. `ChatSidebar` over one fixed fixture under every Group by x Order by the
 *      View options menu offers (`section|*`, `tag|*`, `agent|*`, `flat|*`): the
 *      toolbar band, the sections, their order, the rows and their
 *      relative-time labels;
 *   2. `SidebarNavigation` (inside `ChatLayout`): the nav items, the Aida
 *      attention badge, the More fold collapsed and expanded, the collapsed rail,
 *      and the New chat row with its shortcut caps (`nav|*`). Those are drawn by
 *      `SidebarNavigation`, not `ChatSidebar`, so the first mount alone cannot
 *      see them.
 *
 * WHY. A change to the sidebar's code must not move what a user sees unless
 * that is the point of the change. The golden is a full, normalised snapshot of
 * the markup, so an unintended difference anywhere in it fails here, and an
 * intended one has to be re-recorded on purpose and explained in the diff.
 *
 * NEGATIVE CONTROLS, in the same file: one row's pin is flipped, one row's
 * recency is changed, the New chat row is removed from the navigation render and
 * a More label is changed, and each comparison is shown to fail. A mutation that
 * does not change the output would make the golden blind to the thing it guards.
 *
 * RE-RECORD ONLY ON PURPOSE: `UPDATE_SIDEBAR_GOLDEN=1 node scripts/run-desktop-tests.mjs
 * scripts/chat-sidebar-today-identity.test.mjs`. A re-record in a change that
 * claims "the sidebar is unchanged" is the thing a reviewer must refuse.
 *
 * WHAT IT COVERS: the rendered markup of the two mounts above, in the default
 * view (`DEFAULT_SIDEBAR_VIEW`) with the fixed fixture below, and with no
 * backend (every desktop op the sidebar does not need fails loudly).
 *
 * WHAT IT DOES NOT PROVE: pixels, CSS or layout (jsdom has none); behaviour
 * after an interaction (it renders once and never clicks); other fixtures, or
 * the live notification and Team Bridge counts of the navigation (no backend:
 * only the counts a cache-seeded Aida row yields). Time is frozen at NOW so the
 * time sections and relative-time labels are deterministic, the process zone is
 * pinned to UTC, and the platform is pinned to a Mac (the golden records the Mac
 * spelling of platform-dependent copy, so it passes on any host); only React `useId` values are normalised away so a
 * hook-order change elsewhere does not read as a layout change.
 */

// React DOM feature-detects at import time, so the document exists first.
const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chats",
});
/*
 * jsdom's own constructors are FORCED onto the global - Node 26 defines `Event`
 * and `CustomEvent` itself, and a React tree whose events are built from Node's
 * classes fails inside the commit phase with an error that reads like a
 * component bug. The recipe is `typed-row-call-sites.test.mjs`'s, adopted by
 * `mark-all-read-control.test.mjs` and reused here.
 */
const FORCE_FROM_JSDOM = [
	"Event",
	"CustomEvent",
	"UIEvent",
	"MouseEvent",
	"PointerEvent",
	"KeyboardEvent",
	"FocusEvent",
	"InputEvent",
	"CompositionEvent",
	"HTMLElement",
	"Element",
	"Node",
	"DocumentFragment",
	"Range",
	"Selection",
	"DOMRect",
	"DOMRectReadOnly",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
];
for (const key of Object.getOwnPropertyNames(DOM.window)) {
	if (key === "window" || key === "self" || key === "globalThis") continue;
	if (key in globalThis && !FORCE_FROM_JSDOM.includes(key)) continue;
	try {
		globalThis[key] = DOM.window[key];
	} catch {
		// jsdom's own accessors refuse to be read out of scope.
	}
}
globalThis.window = DOM.window;
globalThis.document = DOM.window.document;
/*
 * THE PLATFORM THIS HARNESS PINS. The golden records the Mac spelling of every
 * platform-dependent string (the row menu hint says "Shift+F10 (with Fn on most
 * Mac keyboards)", the shortcut caps use the Mac glyphs), and the components
 * read the platform from node's own global `navigator`, whose `platform` is the
 * HOST's (`MacIntel` on macOS, `Linux x64` on a Linux runner). Without this pin
 * the same bytes pass on a Mac and fail on CI at the first platform-dependent
 * string. `defineProperty`, not assignment: node's `navigator` is an accessor
 * with no setter. Set before any sidebar module is built or imported, and put
 * back in `after()` below so a file sharing this process sees the host again.
 */
const HOST_NAVIGATOR = Object.getOwnPropertyDescriptor(globalThis, "navigator");
Object.defineProperty(globalThis, "navigator", {
	value: {
		platform: "MacIntel",
		userAgent:
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
		language: "en-US",
		languages: ["en-US"],
	},
	configurable: true,
	writable: true,
});
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/*
 * THE FRAME LOOP THIS HARNESS OWNS, AND WHY IT QUEUES RATHER THAN RUNS.
 *
 * `toast.dismiss` does not remove a toast by itself: sonner's observer notifies
 * its subscribers from a `requestAnimationFrame`, and jsdom without
 * `pretendToBeVisual` has no frame at all - the globals promotion above assigns
 * `undefined`, so an effect that retires a toast threw `ReferenceError:
 * requestAnimationFrame is not defined` from inside a commit phase. The queue
 * answers the dependency without pretending to be a browser, and it is never
 * drained here: nothing in this file dismisses a toast, so no case races a real
 * frame clock.
 */
const queuedFrames = [];
globalThis.requestAnimationFrame = (callback) => {
	queuedFrames.push(callback);
	return queuedFrames.length;
};
globalThis.cancelAnimationFrame = () => {};
// jsdom implements no layout, so no scrolling: the panel's own effects would
// throw on the first render otherwise.
DOM.window.Element.prototype.scrollIntoView = () => {};
/*
 * jsdom ships no `ResizeObserver`, and the sidebar needs one on every mount: it
 * measures its own column to derive the split's capacity. A no-op is the honest
 * stub here rather than a recording one - jsdom computes no layout, so a case
 * that wanted the capacity would be asserting against zeroes it invented.
 */
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
/*
 * `useMediaQuery` is a `useSyncExternalStore` over `window.matchMedia`, and
 * jsdom implements none. Set on the jsdom window rather than on `globalThis`
 * for the reason the hooks read it there.
 */
DOM.window.matchMedia = (query) => ({
	media: query,
	matches: false,
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});

/**
 * The store's persistence needs this, and the cases read it back: the point of
 * the dismissal is that it PERSISTS, so one case asserts the envelope the
 * shipped store writes rather than only the store's in-memory state.
 */
const values = new Map();
globalThis.localStorage = {
	getItem: (key) => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
	removeItem: (key) => values.delete(key),
};

/* --------------------------------------------------------------- the bridge */

/**
 * The transport below `desktopResult`, and the catalogue the hooks serve.
 *
 * `sessions.list` is answered with the case's own rows: the sidebar refreshes the
 * catalogue on mount, and an empty answer would wipe the fixture it just read.
 * Any other op a case did not expect fails loudly here rather than surfacing as
 * a missing element somewhere else.
 */
const defaultDesktop = async (request) => {
	if (request.op === "sessions.list")
		// The wire names the id, title and clock `id`, `name` and `mtime`
		// (`projectRows` renames them); the fixture is written in the row's own words.
		return {
			sessions: (globalThis.__rows ?? []).map(
				({ session_id, title, updated_at, ...rest }) => ({
					...rest,
					id: session_id,
					name: title,
					mtime: updated_at,
				}),
			),
			truncated: false,
		};
	if (request.op === "tags.list") return { tags: globalThis.__tags ?? [] };
	throw new Error(`unexpected desktop op in this test: ${request.op}`);
};
globalThis.__desktop = defaultDesktop;

/* ------------------------------------------------------------------ stubs */

/**
 * The modules replaced wholesale, and the patterns the plugin matches them by.
 * The set is `mark-all-read-control.test.mjs`'s - the same sidebar graph - with
 * one difference that matters to this file: `useProfiles` reads its catalogue
 * off `globalThis.__profiles` at call time, because the re-arm case is ABOUT a
 * catalogue that changes and a frozen fixture could not express one.
 */
const STUB_PATHS = [
	"@shared/api/local-operator/desktop-hooks",
	"@shared/api/local-operator/profile-hooks",
	"@shared/api/local-operator/session-search",
	"@features/notifications/notifications-api",
	"@shared/hooks/use-desktop-feed",
	"@shared/api/local-operator/backend-error",
	"react-router-dom",
	"@shared/hooks/use-canonical-session",
	"@shared/api/local-operator/desktop-api",
	"@shared/hooks/use-connectivity-status",
	"@shared/themes",
];
const STUB_FILTERS = STUB_PATHS.map((path) => new RegExp(`^${path}$`));
/**
 * The namespace's load hook matches every path inside it, and it is a module
 * constant rather than an inline literal because `lint/performance/useTopLevelRegex`
 * (and `check-scripts-lint.mjs`, which treats that warning as not-lint-clean)
 * fails a literal created inside a callback.
 */
const ANY_PATH = /.*/;

const STUB_CONTENTS = {
	"@shared/api/local-operator/desktop-api": `export {DESKTOP_REFUSAL_PLACEHOLDER, DesktopControlError, UserFacingError, userFacingMessage, isRemoteReceiptDeferral, mediaError, discardHoverPrewarmedStream, discardPrewarmedStream, prewarmSessionStream, prewarmedSessionStreamId} from ${JSON.stringify(
		`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
	)}
export {DESKTOP_FOREGROUND_REQUIRED_CODE, DESKTOP_FOREGROUND_REQUIRED_MESSAGE} from ${JSON.stringify(
		`${process.cwd()}/src/shared/desktop-contract.ts`,
	)}
export const desktopResult = request => globalThis.__desktop(request);
/*
 * Agent pictures: the shipped sidebar/status graph now imports the avatar
 * hooks, which read the roster through desktopControlResponse and picture
 * bytes through desktopMedia. This fixture is not about pictures, so both
 * answer without IO (an empty roster means no picture, so no byte read is
 * attempted) and stay off the case's own request seam, which keeps the request
 * log about the control under test. mediaError is the shipped, pure one.
 */
export const desktopControlResponse = async () => new Response(JSON.stringify({ result: { agents: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
export const desktopMedia = async () => ({ status: 404, kind: "error", detail: "no media in this fixture" });`,
	/*
	 * Capabilities: the gate the section's own reads ride, so
	 * `session_catalogue: 2` is present as it is in `mark-all-read`'s harness,
	 * and `profile_catalogue` as the agents section needs.
	 */
	// The view menu imports the renderer i18n barrel, whose language-write seam
	// uses real query keys. Re-export those keys too: keep this partial hook
	// fixture compatible without inventing fake keys or suppressing link errors.
	"@shared/api/local-operator/desktop-hooks": `export {desktopFeatureEnabled, desktopFeatureState, desktopKeys} from ${JSON.stringify(
		`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-hooks.ts`,
	)}
export const useDesktopCapabilities = () => ({
	data: { desktop_available: true, features: { session_catalogue: 2, profile_catalogue: 1, team_catalogue: 1, session_pins: 1, session_tags: 1 } },
	error: null,
	isLoading: false,
	refetch: async () => undefined,
});`,
	"@shared/api/local-operator/profile-hooks": `export const useProfiles = () => ({ data: globalThis.__profiles ?? [], error: null, isLoading: false, refetch: async () => undefined });
export const useTeams = () => ({ data: [], error: null, isLoading: false, refetch: async () => undefined });`,
	"@shared/api/local-operator/session-search":
		"export const useChatSearch = () => ({ data: undefined, refused: false, isError: false, refetch: async () => undefined });",
	// No notifications capability here: return the disabled hook's result without IO.
	"@features/notifications/notifications-api":
		"export const useUnreadAgentNotices = () => undefined;",
	"@shared/hooks/use-desktop-feed":
		"export const useDesktopFeed = () => ({ available: false, connected: true, catalogueRevision: 0 });",
	"@shared/hooks/use-connectivity-status":
		"const __health = { online: true, snapshot: null }; export const useServerHealth = () => ({ data: __health }); export const useServerHealthSelector = (select) => select(__health); export const useServerOffline = () => false; export const useServerUpdating = () => false; export const useServerPairingCause = () => null;",
	/*
	 * `backendLoadErrorMessage` joined this list with the sidebar's remote rows:
	 * their hover sentence resolves the network name through
	 * `features/mesh/mesh-store`, whose error path composes with the real
	 * helper - and a stub missing an export fails the BUNDLE, not an assertion
	 * (the same shape the R2-1 note above records).
	 */
	"@shared/api/local-operator/backend-error":
		"export const compatibilityBannerShown = () => false;\nexport const retryDesktopQuery = () => false;\nexport const backendLoadErrorMessage = (lead) => lead;",
	// `Link` as well as `useNavigate`: the hub mark draws the sign-in sentence as a
	// link, and a stub that exports only the hook fails the BUNDLE rather than an
	// assertion (agent review round 2, R2-1). `useLocation` for the same reason:
	// the row menu's Fork item reads the route to decide whether to navigate to
	// `/chat` (#739), and a missing export fails the bundle, not an assertion.
	"react-router-dom":
		'export const useNavigate = () => () => undefined;\nexport const useLocation = () => ({ pathname: "/chat" });\nexport const Link = ({ children }) => children;',
	"@shared/themes": `export const DEFAULT_THEME = "localOperatorDark";
export const isThemeName = (id) => id === "localOperatorDark";`,
	"@shared/hooks/use-canonical-session": `export const echoPendingUser = () => undefined;
export const retractPendingUser = () => undefined;
export const retractLocalEcho = () => "retracted";
export const peekLocalEcho = () => "unseen";
export const paintPendingSend = () => undefined;
export const settlePendingSend = () => undefined;
export const hasPendingSend = () => false;
export const movePendingSendIdentity = () => undefined;
export const replacePendingSendText = () => undefined;
export const discardPendingSends = () => undefined;
export const pendingSendForView = () => null;
export const discardPendingEchoes = () => undefined;`,
};

/* ---------------------------------------------------------------- the clock */

/*
 * The Today / This week boundaries are LOCAL midnights, so the same instant files
 * a row differently in Tokyo and in UTC. The golden is recorded in UTC and the
 * process is pinned to it, which makes it independent of the machine's zone.
 */
process.env.TZ = "UTC";

/*
 * Frozen so the Today / This week / Older boundaries cannot drift with the day
 * the suite runs. Only `Date.now` is pinned: timers keep the real clock, so the
 * sidebar's own 60 s interval never fires inside a case and nothing waits.
 */
const NOW_MS = Date.UTC(2026, 11, 18, 17, 0, 0);
Date.now = () => NOW_MS;
const ago = (seconds) => NOW_MS / 1000 - seconds;
const HOUR = 3600;
const DAY = 24 * HOUR;

/* --------------------------------------------------------------- the fixture */

const TAGS = [
	{ id: "tag-review", name: "Review", order: 0, conversations: 3 },
	{ id: "tag-project", name: "Project", order: 1, conversations: 3 },
];
const tagged = (id) => ({
	tags: [{ id, name: TAGS.find((tag) => tag.id === id).name }],
	primary: id,
});
const BUSY = { code: "busy", label: "Working" };
const APPROVAL = { code: "approval", label: "Approval needed" };
const COMPLETE = { code: "complete", label: "Unseen completion" };
const UNREAD = {
	conversation_id: "session/aa0000000005",
	completion_token: "[redacted]",
	anchor_id: "result-1",
	kind: "complete",
	unseen: true,
	revision: [4, 3],
	human_unread: {
		sequence: 4,
		completion_token: "[redacted]",
		anchor_id: "result-1",
		kind: "complete",
		at_ms: NOW_MS - 2 * HOUR * 1000,
	},
};

/**
 * One row per case the queue model and today's sections have to tell apart:
 * a gate on the reader (needs you), a pinned row, a pinned row that is also
 * running, a running row, an unread answer, tagged / agent-bound / untagged
 * rows, and two old rows for the week and older boundaries. Ids are hex because
 * the harness's `CSS.escape` stub is `String`.
 */
const fixtureRows = () => [
	{
		session_id: "aa0000000001",
		title: "Approve the deploy plan",
		active: true,
		status: APPROVAL,
		updated_at: ago(5 * 60),
		created_at: ago(2 * DAY),
		binding: { agent: "alpha" },
		...tagged("tag-review"),
	},
	{
		session_id: "aa0000000002",
		title: "Design notes",
		pinned: true,
		updated_at: ago(3 * HOUR),
		created_at: ago(9 * DAY),
		binding: { agent: "alpha" },
		...tagged("tag-project"),
	},
	{
		session_id: "aa0000000003",
		title: "Pinned migration run",
		pinned: true,
		active: true,
		status: BUSY,
		updated_at: ago(10 * 60),
		created_at: ago(1 * HOUR),
		binding: { agent: "beta" },
		...tagged("tag-review"),
	},
	{
		session_id: "aa0000000004",
		title: "Running data import",
		active: true,
		status: BUSY,
		updated_at: ago(20 * 60),
		// Born long before its neighbours' last activity, so "Most recent" files it
		// below them while "Active first" lifts it: Order by then separates the
		// `tag` and `flat` goldens. `section` and `agent` read the same under both
		// Order by modes - on main Order by does not touch them - so those pairs are
		// byte-identical by design, not by accident.
		created_at: ago(8 * HOUR),
		binding: { agent: "beta" },
	},
	{
		session_id: "aa0000000005",
		title: "Unread summary",
		status: COMPLETE,
		attention: UNREAD,
		updated_at: ago(2 * HOUR),
		created_at: ago(1 * DAY),
		binding: { agent: "alpha" },
		...tagged("tag-review"),
	},
	{
		session_id: "aa0000000006",
		title: "Untagged scratch chat",
		updated_at: ago(6 * HOUR),
		created_at: ago(6 * HOUR),
	},
	{
		session_id: "aa0000000007",
		title: "Last week's planning",
		updated_at: ago(3 * DAY),
		created_at: ago(5 * DAY),
		binding: { agent: "gamma" },
		...tagged("tag-project"),
	},
	{
		session_id: "aa0000000008",
		title: "Old research thread",
		updated_at: ago(40 * DAY),
		created_at: ago(41 * DAY),
		binding: { team: "ops" },
		...tagged("tag-project"),
	},
	{
		session_id: "aa0000000009",
		title: "Pinned and waiting on you",
		pinned: true,
		active: true,
		status: APPROVAL,
		updated_at: ago(30 * 60),
		created_at: ago(4 * HOUR),
		binding: { team: "ops" },
	},
];
const PINS_ORDER = ["aa0000000009", "aa0000000002", "aa0000000003"];

/* ----------------------------------------------------------------- the build */

async function load() {
	const result = await build({
		stdin: {
			contents: [
				'export { ChatSidebar } from "./src/renderer/src/features/chat/components/chat-sidebar";',
				'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
				'export { useSessionTagsStore } from "./src/renderer/src/shared/store/session-tags-store";',
				'export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";',
				'export { DEFAULT_SIDEBAR_VIEW } from "./src/renderer/src/features/chat/chat-sidebar-view";',
				'export { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
			].join("\n"),
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		mainFields: ["module", "main"],
		conditions: ["import"],
		alias: {
			"@shared": `${process.cwd()}/src/renderer/src/shared`,
			"@features": `${process.cwd()}/src/renderer/src/features`,
		},
		external: ["react", "react-dom", "react/jsx-runtime"],
		packages: "external",
		jsx: "automatic",
		plugins: [
			{
				name: "sidebar-fixture",
				setup(builder) {
					for (const [index, path] of STUB_PATHS.entries()) {
						builder.onResolve({ filter: STUB_FILTERS[index] }, () => ({
							path,
							namespace: "sidebar-fixture",
						}));
					}
					builder.onLoad(
						{ filter: ANY_PATH, namespace: "sidebar-fixture" },
						(args) => {
							const contents = STUB_CONTENTS[args.path];
							return contents === undefined
								? undefined
								: { contents, loader: "js", resolveDir: process.cwd() };
						},
					);
				},
			},
		],
	});
	const path = new URL(
		"._chat-sidebar-today-identity.bundle.mjs",
		import.meta.url,
	);
	await writeFile(path, result.outputFiles[0].text);
	after(() => unlink(path).catch(() => {}));
	return import(path.href);
}

globalThis.__profiles = [];
const { createRoot } = await import("react-dom/client");
const lib = await load();

/* --------------------------------------------------------------- the render */

const NORMALISE = [
	// React `useId` (`:r1:`, `«r1»`) and the Radix ids derived from it.
	[/(?:radix-)?(?::r[0-9a-z]+:|«r[0-9a-z]+»)/g, "ID"],
];
const normalise = (html) =>
	NORMALISE.reduce((out, [pattern, to]) => out.replace(pattern, to), html);

/** Mount the shipped sidebar over `rows` under one Group by x Order by. */
async function renderToday(rows, { groupBy, orderBy }) {
	globalThis.__tags = TAGS;
	globalThis.__rows = rows;
	lib.useSessionTagsStore.setState({
		categories: TAGS,
		loading: false,
		error: null,
	});
	lib.useUiPreferencesStore.setState({
		chatSidebarView: {
			...lib.DEFAULT_SIDEBAR_VIEW,
			groupBy,
			orderBy,
			pins: PINS_ORDER,
		},
	});
	lib.useCanonicalSessionsStore.setState({
		sessions: rows,
		loading: false,
		error: null,
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const queryClient = new lib.QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	try {
		await act(async () => {
			root.render(
				React.createElement(
					lib.QueryClientProvider,
					{ client: queryClient },
					React.createElement(lib.ChatSidebar, {
						selectedConversation: undefined,
						onSelectConversation: () => undefined,
						onStageDraft: () => undefined,
					}),
				),
			);
		});
		// Let the mount's effects (tag registry fetch, capability reads) settle.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		return normalise(container.innerHTML);
	} finally {
		await act(async () => root.unmount());
		queryClient.clear();
		container.remove();
	}
}

/* ------------------------------------------------ the navigation (nav + New chat) */

/*
 * The nav items, their attention badges, the More fold and the New chat row (with
 * its shortcut caps) are drawn by `SidebarNavigation`, not by `ChatSidebar`, so
 * they are mounted here from their own bundle: the shipped module graph, React
 * the only external (a second React would be a second hook dispatcher), the
 * recipe `aida-rail-marks.test.mjs` uses. Nothing is stubbed: the rail's reads
 * are answered through the query cache the way a connected backend would.
 */
async function loadNavigation() {
	const result = await build({
		stdin: {
			contents: `
				import { SidebarNavigation } from "./src/renderer/src/shared/components/navigation/sidebar-navigation";
				import { ChatLayout } from "./src/renderer/src/shared/components/common/chat-layout";
				import { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
				import { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";
				import { aidaStatusKey } from "./src/renderer/src/features/aida/use-aida-target";
				import { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
				import { sidebarLayoutKeys } from "./src/renderer/src/shared/api/local-operator/sidebar-layout";
				import { DEFAULT_SIDEBAR_LAYOUT } from "./src/renderer/src/shared/components/navigation/sidebar-destinations";
				import { MemoryRouter } from "react-router-dom";
				import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
				export { SidebarNavigation, ChatLayout, useCanonicalSessionsStore, useUiPreferencesStore, aidaStatusKey, desktopKeys, sidebarLayoutKeys, DEFAULT_SIDEBAR_LAYOUT, MemoryRouter, QueryClient, QueryClientProvider };
			`,
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		alias: {
			"@shared": `${process.cwd()}/src/renderer/src/shared`,
			"@features": `${process.cwd()}/src/renderer/src/features`,
			"@assets": `${process.cwd()}/src/renderer/src/assets`,
		},
		mainFields: ["module", "main"],
		conditions: ["import"],
		external: ["react", "react/jsx-runtime", "react-dom"],
		define: { "import.meta.env": "__viteEnv" },
		banner: {
			js: 'const __viteEnv = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:45998" };',
		},
		loader: { ".css": "empty", ".png": "empty" },
		jsx: "automatic",
	});
	const path = new URL(
		"._chat-sidebar-today-identity-nav.bundle.mjs",
		import.meta.url,
	);
	await writeFile(path, result.outputFiles[0].text);
	after(() => unlink(path).catch(() => {}));
	return import(path.href);
}
const nav = await loadNavigation();

const AIDA_ID = "f37a9d713040";
/** Aida's unread answer: the one attention count this rail can be given through a real read. */
const AIDA_ROW = {
	session_id: AIDA_ID,
	title: "Aida",
	name: "Aida",
	preview: "",
	updated_at: ago(60),
	mtime: ago(60),
	pinned: true,
	archived: false,
	active: false,
	live_state: "",
	pending: null,
	binding: { agent: "aida", team: null },
	opened_by: null,
	status: { code: "complete", label: "Unseen completion" },
	attention: {
		conversation_id: `session/${AIDA_ID}`,
		completion_token: "[redacted]",
		anchor_id: "629f859db46345348aadbe1cd2edb21a",
		kind: "complete",
		unseen: true,
		revision: [1, 0],
	},
};
/** Aida moved into the More fold, so the collapsed fold must carry her count. */
const aidaInMore = () => ({
	visible: nav.DEFAULT_SIDEBAR_LAYOUT.visible.filter((id) => id !== "aida"),
	more: ["aida", ...nav.DEFAULT_SIDEBAR_LAYOUT.more],
});

/** Mount the shipped `SidebarNavigation` and return its normalised markup. */
async function renderNavigation({ collapsed, moreOpen, layout }) {
	nav.useCanonicalSessionsStore.setState({ sessions: [AIDA_ROW] });
	nav.useUiPreferencesStore.setState({
		isSidebarCollapsed: collapsed,
		sidebarOverflowExpanded: moreOpen,
	});
	const client = new nav.QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	client.setQueryData(nav.desktopKeys.capabilities, {
		desktop_available: true,
		features: { aida: 1, ...(layout ? { sidebar_layout: 1 } : {}) },
	});
	if (layout) client.setQueryData(nav.sidebarLayoutKeys.layout, layout);
	client.setQueryData(nav.aidaStatusKey, {
		enabled: true,
		session_id: AIDA_ID,
		paused: false,
		greeted: false,
		name: "Aida",
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				React.createElement(
					nav.QueryClientProvider,
					{ client },
					React.createElement(
						nav.MemoryRouter,
						null,
						React.createElement(nav.ChatLayout, {
							sidebar: React.createElement(nav.SidebarNavigation),
							content: null,
						}),
					),
				),
			);
		});
		await act(async () => {});
		return normalise(container.innerHTML);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
}

/** The New chat row's opening tag, for the negative control that removes it. */
const NEW_CHAT_ROW_TAG = /<[^<>]*data-new-chat-row[^<>]*>/;

const NAV_MODES = [
	{
		key: "nav|default|expanded|more-closed",
		collapsed: false,
		moreOpen: false,
	},
	{ key: "nav|default|expanded|more-open", collapsed: false, moreOpen: true },
	{
		key: "nav|default|collapsed|more-closed",
		collapsed: true,
		moreOpen: false,
	},
	{
		key: "nav|aida-in-more|expanded|more-closed",
		collapsed: false,
		moreOpen: false,
		layout: aidaInMore,
	},
	{
		key: "nav|aida-in-more|expanded|more-open",
		collapsed: false,
		moreOpen: true,
		layout: aidaInMore,
	},
];
const navArgs = ({ layout, ...rest }) => ({
	...rest,
	layout: layout?.(),
});

const MODES = ["section", "tag", "agent", "flat"].flatMap((groupBy) =>
	["active-first", "recent"].map((orderBy) => ({ groupBy, orderBy })),
);
const keyOf = ({ groupBy, orderBy }) => `${groupBy}|${orderBy}`;

const GOLDEN_PATH = new URL(
	"./fixtures/chat-sidebar-today.golden.json",
	import.meta.url,
);
const record = process.env.UPDATE_SIDEBAR_GOLDEN === "1";
const golden = record
	? {}
	: existsSync(GOLDEN_PATH)
		? JSON.parse(readFileSync(GOLDEN_PATH, "utf8"))
		: {};

for (const mode of MODES) {
	test(`Today's sidebar is unchanged under Group by ${mode.groupBy} / ${mode.orderBy}`, async () => {
		const html = await renderToday(fixtureRows(), mode);
		if (record) {
			golden[keyOf(mode)] = html;
			return;
		}
		assert.ok(
			golden[keyOf(mode)],
			`no golden recorded for ${keyOf(mode)}; record with UPDATE_SIDEBAR_GOLDEN=1`,
		);
		assert.equal(html, golden[keyOf(mode)]);
	});
}

for (const mode of NAV_MODES) {
	test(`Today's navigation and New chat row are unchanged: ${mode.key}`, async () => {
		const html = await renderNavigation(navArgs(mode));
		if (record) {
			golden[mode.key] = html;
			return;
		}
		assert.ok(
			golden[mode.key],
			`no golden recorded for ${mode.key}; record with UPDATE_SIDEBAR_GOLDEN=1`,
		);
		assert.equal(html, golden[mode.key]);
	});
}

test("the navigation golden is not blind: New chat with its shortcut, the nav items and More are in it", async () => {
	const html = await renderNavigation(navArgs(NAV_MODES[0]));
	assert.ok(html.includes("data-new-chat-row"), "no New chat row");
	assert.ok(html.includes("New chat"), "no New chat label");
	assert.ok(html.includes('data-tour-tag="nav-item-aida"'), "no Aida item");
	assert.ok(html.includes("data-sidebar-more"), "no More fold");
	assert.ok(html.includes("<kbd"), "no shortcut caps on New chat");
});

test("the golden is not blind: the rendering carries the fixture's rows and nav", async () => {
	const html = await renderToday(fixtureRows(), MODES[0]);
	for (const title of fixtureRows().map((row) => row.title)) {
		assert.ok(html.includes(title), `${title} is not in the render`);
	}
	assert.ok(html.length > 2000, "the render is suspiciously small");
});

test("negative control: flipping one row's pin changes the output and defeats the golden", async () => {
	const rows = fixtureRows().map((row) =>
		row.session_id === "aa0000000006" ? { ...row, pinned: true } : row,
	);
	const html = await renderToday(rows, MODES[0]);
	assert.notEqual(html, golden[keyOf(MODES[0])]);
});

test("negative control: reordering two rows' recency changes the output", async () => {
	const rows = fixtureRows().map((row) =>
		row.session_id === "aa0000000006"
			? { ...row, updated_at: ago(1 * 60), created_at: ago(1 * 60) }
			: row,
	);
	const html = await renderToday(rows, { groupBy: "flat", orderBy: "recent" });
	assert.notEqual(html, golden[keyOf({ groupBy: "flat", orderBy: "recent" })]);
});

test("negative control: removing the New chat row defeats the navigation golden", async () => {
	const html = await renderNavigation(navArgs(NAV_MODES[0]));
	const without = html.replace(NEW_CHAT_ROW_TAG, "");
	assert.notEqual(without, html, "the mutation did not touch the render");
	assert.notEqual(without, golden[NAV_MODES[0].key]);
	// And the real comparison is sensitive to it: the unmutated render matches.
	assert.equal(html, golden[NAV_MODES[0].key]);
});

test("negative control: changing a More label defeats the navigation golden", async () => {
	const html = await renderNavigation(navArgs(NAV_MODES[1]));
	// Schedules is a More item by default (`data-sidebar-region="more"`).
	const label = ">Schedules<";
	assert.ok(
		html.includes(label),
		"the expanded More fold has no Schedules item",
	);
	const changed = html.replace(label, ">Calendar<");
	assert.notEqual(changed, html, "the mutation did not touch the render");
	assert.notEqual(changed, golden[NAV_MODES[1].key]);
});

after(() => {
	if (HOST_NAVIGATOR)
		Object.defineProperty(globalThis, "navigator", HOST_NAVIGATOR);
	else Reflect.deleteProperty(globalThis, "navigator");
	if (!record) return;
	writeFileSync(GOLDEN_PATH, `${JSON.stringify(golden, null, "\t")}\n`);
});
