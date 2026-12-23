import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE SIDEBAR APPEARANCE SETTINGS, applied to the real \`ChatSidebar\`.
 *
 * Two promises:
 *   1. DEFAULTS DRAW TODAY'S SIDEBAR. The store is set EXPLICITLY to the defaults
 *      and the markup is compared with \`fixtures/chat-sidebar-today.golden.json\`
 *      (read-only here; recorded on unmodified main by chat-sidebar-today-identity)
 *      under every Group by x Order by. \`chat-sidebar-today-identity\` covers the
 *      same golden with the store's own default; this is the case where a stored
 *      value is the default, so the setting's code path is the one running.
 *   2. EACH SETTING DOES ITS ONE THING when it is not the default.
 *
 * The harness below is \\`chat-sidebar-today-identity.test.mjs\\`'s, copied: that file is
 * the pinned golden's owner and is not edited for a setting.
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
 * THE PLATFORM THIS HARNESS PINS, as `chat-sidebar-today-identity.test.mjs` pins
 * it (copied: that file is the golden's owner and is not edited here). The golden
 * records the Mac spelling of platform-dependent copy (the row menu hint, the
 * shortcut caps) and the sidebar reads the platform from node's own global
 * `navigator`, which is the HOST's (`MacIntel` on macOS, `Linux x64` on a Linux
 * runner). Unpinned, the identity cases pass on a Mac and fail on CI.
 * `defineProperty`, not assignment: node's `navigator` is an accessor with no
 * setter. Set before any sidebar module is built, put back in `after()`.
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
after(() => {
	if (HOST_NAVIGATOR)
		Object.defineProperty(globalThis, "navigator", HOST_NAVIGATOR);
	else Reflect.deleteProperty(globalThis, "navigator");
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
// jsdom ships no `CSS`; the fixture's ids are hex, which need no escaping.
globalThis.CSS = { escape: String };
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
export const desktopMedia = async (...args) => globalThis.__media ? globalThis.__media(...args) : ({ status: 404, kind: "error", detail: "no media in this fixture" });`,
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
				'export { setLocale } from "./src/i18n";',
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
		"._chat-sidebar-appearance-rows.bundle.mjs",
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
async function renderToday(
	rows,
	{ groupBy, orderBy },
	{ appearance, withDom, selected, view, tags = TAGS } = {},
) {
	globalThis.__tags = tags;
	globalThis.__rows = rows;
	lib.useSessionTagsStore.setState({
		categories: tags,
		loading: false,
		error: null,
	});
	lib.useUiPreferencesStore.setState({
		// \`undefined\` leaves the store's own default in place.
		...(appearance === undefined ? {} : { sidebarAppearance: appearance }),
		chatSidebarView: {
			...lib.DEFAULT_SIDEBAR_VIEW,
			groupBy,
			orderBy,
			pins: PINS_ORDER,
			...view,
		},
	});
	lib.useCanonicalSessionsStore.setState({
		// A viewed chat is the current row only when no draft holds the focus.
		...(selected === undefined ? {} : { activeDraftKey: null }),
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
						selectedConversation: selected,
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
		// Awaited: a case may change a setting while the sidebar is mounted.
		if (withDom) await withDom(container);
		return normalise(container.innerHTML);
	} finally {
		await act(async () => root.unmount());
		queryClient.clear();
		container.remove();
	}
}

/* ----------------------------------------------------------------- the cases */

const DEFAULTS = {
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
const MODES = ["section", "tag", "agent", "flat"].flatMap((groupBy) =>
	["active-first", "recent"].map((orderBy) => ({ groupBy, orderBy })),
);
const golden = JSON.parse(
	readFileSync(
		new URL("./fixtures/chat-sidebar-today.golden.json", import.meta.url),
		"utf8",
	),
);
const SECTION = MODES[0];

for (const mode of MODES) {
	test(`defaults set EXPLICITLY draw Today's sidebar under ${mode.groupBy} / ${mode.orderBy}`, async () => {
		const html = await renderToday(fixtureRows(), mode, {
			appearance: { ...DEFAULTS },
		});
		assert.equal(html, golden[`${mode.groupBy}|${mode.orderBy}`]);
	});
}

test("a store holding something unusable draws Today's sidebar too", async () => {
	const html = await renderToday(fixtureRows(), SECTION, {
		appearance: {
			density: "huge",
			timeOnRows: "no",
			agentPictures: 1,
			colourful: "yes",
			rowDots: "all",
			tagHeadings: 3,
			foldHeadings: null,
			navStyle: "grid",
			badgeStyle: 7,
			pinnedChats: "grid",
		},
	});
	assert.equal(html, golden["section|active-first"]);
});

/** What a case reads out of the mounted tree, before it is unmounted. */
const read = (container) => ({
	rows: [...container.querySelectorAll("[data-chat-row]")].map((button) => ({
		button: button.className,
		box: button.parentElement.className,
		marks: [...button.querySelectorAll("[data-session-mark]")].map((mark) =>
			mark.getAttribute("data-session-mark"),
		),
		// The first thing inside the label cluster, before the title.
		lead: button
			.querySelector("[data-session-label-fade] > span")
			?.firstElementChild?.getAttribute("data-session-mark"),
		time: button.querySelector("[data-session-time]")?.textContent ?? null,
		srOnly: [...button.querySelectorAll(".sr-only")].map(
			(node) => node.textContent,
		),
	})),
	times: container.querySelectorAll("[data-session-time]").length,
});
async function mounted(appearance, rows = fixtureRows(), mode = SECTION) {
	let seen;
	const html = await renderToday(rows, mode, {
		appearance,
		withDom: (container) => {
			seen = read(container);
		},
	});
	return { html, ...seen };
}
const hasClass = (className, name) => className.split(" ").includes(name);

test("compact: the row button and its box take min-h-7 INSTEAD of min-h-8", async () => {
	const { rows, html } = await mounted({ ...DEFAULTS, density: "compact" });
	assert.ok(rows.length >= 8, "the fixture's rows are on screen");
	for (const row of rows) {
		assert.ok(hasClass(row.button, "min-h-7"), row.button);
		assert.ok(!hasClass(row.button, "min-h-8"), row.button);
		assert.ok(hasClass(row.box, "min-h-7"), row.box);
		assert.ok(!hasClass(row.box, "min-h-8"), row.box);
	}
	// Only height: the row's other classes are the comfortable row's.
	assert.notEqual(html, golden["section|active-first"]);
});

test("comfortable: no row carries min-h-7 and every row keeps min-h-8", async () => {
	const { rows } = await mounted({ ...DEFAULTS });
	for (const row of rows) {
		assert.ok(!hasClass(row.button, "min-h-7"));
		assert.ok(hasClass(row.button, "min-h-8"));
		assert.ok(hasClass(row.box, "min-h-8"));
	}
});

test("time off: the drawn time goes, the screen-reader sentence stays", async () => {
	const on = await mounted({ ...DEFAULTS });
	const off = await mounted({ ...DEFAULTS, timeOnRows: false });
	assert.ok(on.times >= 4, "the fixture draws several times by default");
	assert.equal(off.times, 0);
	const sentences = (rows) => rows.map((row) => row.srOnly);
	assert.deepEqual(sentences(off.rows), sentences(on.rows));
	assert.ok(
		on.rows.some((row) => row.srOnly.length > 0 && row.time !== null),
		"a timed row carries its sentence",
	);
	// What is left is the default markup minus the time spans, nothing else.
	const withoutTimes = on.html.replace(
		/<span aria-hidden="true" data-session-time="true" class="[^"]*">[^<]*<\/span>/g,
		"",
	);
	assert.notEqual(withoutTimes, on.html, "the strip removed something");
	assert.equal(off.html, withoutTimes);
});

const agentRows = () =>
	fixtureRows().map((row) =>
		row.binding?.agent
			? { ...row, agent_id: `agent-${row.binding.agent}` }
			: row,
	);

test("pictures off: a row draws a picture only when its agent has its own (here: none)", async () => {
	const seen = await mounted({ ...DEFAULTS }, agentRows());
	for (const row of seen.rows) assert.deepEqual(row.marks, []);
	// And the markup is Today's even though the rows carry an agent id.
	const plain = await renderToday(agentRows(), SECTION);
	assert.equal(seen.html, plain);
});

test("pictures on: every row has ONE 16px leading box, so the titles stay aligned", async () => {
	const { rows } = await mounted(
		{ ...DEFAULTS, agentPictures: true },
		agentRows(),
	);
	assert.ok(rows.length >= 8);
	const byLead = {};
	for (const row of rows) {
		assert.equal(row.marks.length, 1, JSON.stringify(row.marks));
		byLead[row.lead] = (byLead[row.lead] ?? 0) + 1;
	}
	assert.ok(byLead.plate >= 4, "agent chats draw the plate");
	assert.ok(byLead.spacer >= 2, "chats with no agent keep an empty box");
	assert.equal(byLead.plate + byLead.spacer, rows.length);
});

test("pictures on adds only the leading boxes to Today's markup", async () => {
	const off = await mounted({ ...DEFAULTS }, agentRows());
	const on = await mounted({ ...DEFAULTS, agentPictures: true }, agentRows());
	const stripped = on.html.replace(
		/<span[^>]*data-session-mark="(?:spacer|plate)"[^>]*>(?:<span[^>]*>(?:<span[^>]*>(?:<svg[^>]*>.*?<\/svg>)?<\/span>)?<\/span>)?<\/span>/g,
		"",
	);
	assert.notEqual(stripped, on.html);
	assert.equal(stripped, off.html);
});

test("negative control: the compact class on the default sidebar defeats the golden", async () => {
	const html = await renderToday(fixtureRows(), SECTION, {
		appearance: { ...DEFAULTS, density: "compact" },
	});
	assert.notEqual(html, golden["section|active-first"]);
});

/* ------------------------------------------- a setting changed while mounted */

/**
 * The rows are memoised, so a setting that reaches them only by a prop must be a
 * prop the memo sees: dropping `sidebarAppearance={...}` from the row's call
 * site leaves every case above green (each mounts with the value already set).
 * These cases change the store while the real sidebar is up and read the SAME
 * row nodes afterwards.
 */
test("a setting changed while the sidebar is mounted updates the SAME rows: density", async () => {
	let checked = false;
	await renderToday(fixtureRows(), SECTION, {
		appearance: { ...DEFAULTS },
		withDom: async (container) => {
			const buttons = [...container.querySelectorAll("[data-chat-row]")];
			assert.ok(buttons.length >= 8, "the fixture's rows are on screen");
			assert.ok(!hasClass(buttons[0].className, "min-h-7"));
			await act(async () => {
				lib.useUiPreferencesStore
					.getState()
					.setSidebarAppearance({ density: "compact" });
			});
			const after = [...container.querySelectorAll("[data-chat-row]")];
			assert.ok(
				after.length === buttons.length &&
					after.every((node, i) => node === buttons[i]),
				"the compact change kept every existing row node",
			);
			for (const button of buttons) {
				assert.ok(
					hasClass(button.className, "min-h-7"),
					`row button not compact: ${button.className}`,
				);
				assert.ok(
					hasClass(button.parentElement.className, "min-h-7"),
					`row box not compact: ${button.parentElement.className}`,
				);
			}
			await act(async () => {
				lib.useUiPreferencesStore
					.getState()
					.setSidebarAppearance({ density: "comfortable" });
			});
			for (const button of buttons) {
				assert.ok(
					!hasClass(button.className, "min-h-7") &&
						!hasClass(button.parentElement.className, "min-h-7"),
					`row still compact after going back: ${button.className}`,
				);
			}
			checked = true;
		},
	});
	assert.ok(checked, "the in-mount checks ran");
});

test("a setting changed while the sidebar is mounted updates the SAME rows: time on rows", async () => {
	let checked = false;
	await renderToday(fixtureRows(), SECTION, {
		appearance: { ...DEFAULTS },
		withDom: async (container) => {
			const buttons = [...container.querySelectorAll("[data-chat-row]")];
			const timed = (button) => button.querySelector("[data-session-time]");
			const sentences = () =>
				buttons.map((button) =>
					[...button.querySelectorAll(".sr-only")].map((n) => n.textContent),
				);
			const before = sentences();
			assert.ok(buttons.some(timed), "the fixture draws times by default");
			assert.ok(
				before.some((list) => list.length > 0),
				"a timed row carries its sentence",
			);
			await act(async () => {
				lib.useUiPreferencesStore
					.getState()
					.setSidebarAppearance({ timeOnRows: false });
			});
			const after = [...container.querySelectorAll("[data-chat-row]")];
			assert.ok(
				after.length === buttons.length &&
					after.every((node, i) => node === buttons[i]),
				"hiding the time kept every existing row node",
			);
			assert.ok(
				buttons.every((button) => !timed(button)),
				"a drawn time survived timeOnRows: false",
			);
			assert.deepEqual(sentences(), before);
			await act(async () => {
				lib.useUiPreferencesStore
					.getState()
					.setSidebarAppearance({ timeOnRows: true });
			});
			assert.ok(
				buttons.some(timed),
				"the drawn times came back with timeOnRows: true",
			);
			checked = true;
		},
	});
	assert.ok(checked, "the in-mount checks ran");
});

/* ------------------------------------- colour, row dots and tag headings */

/*
 * The slots the fixture's tags take (`sidebar-tag-colour.test.mjs` freezes the
 * mapping): a tag's slot is its rank in the registry, so Review (order 0) is 0 and
 * Project (order 1) is 1, and two tags never share one.
 */
const SECTION_INK_VAR =
	/^var\(--lo-section-ink-(pinned|unread|running|time)\)$/;
const DIGITS = /^\d+$/;
const NEEDS_YOU_LABEL = /Needs you, /;
const A_DIGIT = /\d/;
const SLOT = { "tag-review": 0, "tag-project": 1 };
const FLAT = MODES.find((m) => m.groupBy === "flat");
const TAG = MODES.find((m) => m.groupBy === "tag");

/** What these cases read out of one mounted sidebar. */
const WHITESPACE = /\s+/;
// Any radius utility but `rounded-none`: the tag mark must be a sharp square.
const ANY_RADIUS = /(^|\s)rounded(-|\s|$)(?!none)/;
async function look(appearance, mode = SECTION) {
	let seen;
	const html = await renderToday(agentRows(), mode, {
		appearance,
		withDom: (container) => {
			const rows = [...container.querySelectorAll("[data-chat-row]")].filter(
				(node) =>
					node.hasAttribute("data-session-label-fade") ||
					node.querySelector("[data-session-label-fade]"),
			);
			seen = {
				tagDots: [...container.querySelectorAll("[data-sidebar-tag-dot]")].map(
					(dot) => ({
						shape: dot.className,
						colour: dot.style.backgroundColor,
						hidden: dot.getAttribute("aria-hidden"),
						title: dot
							.closest("[data-chat-row]")
							?.querySelector("[data-session-label-fade] span span:last-child")
							?.textContent,
					}),
				),
				unreadDots: container.querySelectorAll("[data-unread-dot]").length,
				glyphs: [...container.querySelectorAll("[data-chat-tag-glyph]")].map(
					(glyph) =>
						glyph
							.closest("[data-chat-tag-group]")
							?.getAttribute("data-chat-tag-group"),
				),
				tagNames: [...container.querySelectorAll("[data-chat-tag-group]")].map(
					(group) => ({
						id: group.getAttribute("data-chat-tag-group"),
						colour:
							group.querySelector("h3[title], span[title]")?.style?.color ?? "",
					}),
				),
				headings: [
					...container.querySelectorAll("[data-sidebar-section-heading] h3"),
				].map((h3) => ({
					text: h3.textContent,
					colour: h3.style.color,
					inSection: h3
						.closest("[data-chat-section]")
						?.getAttribute("data-chat-section"),
				})),
				plates: [
					...container.querySelectorAll(
						"[data-session-mark='plate'] [data-agent-mark] > *",
					),
				].map((plate) => plate.getAttribute("style") ?? ""),
				srOnly: rows.map((row) =>
					[...row.querySelectorAll(".sr-only")].map((n) => n.textContent),
				),
			};
		},
	});
	return { html, ...seen };
}

test("the tag colour, dot and heading settings each draw NOTHING at their defaults", async () => {
	const base = await look({ ...DEFAULTS }, SECTION);
	assert.equal(base.html, golden["section|active-first"]);
	assert.equal(base.tagDots.length, 0);
	assert.equal(base.glyphs.length, 0);
	assert.ok(!base.html.includes("--lo-tag"), "no tag token anywhere");
	assert.ok(!base.html.includes("data-sidebar-tag-dot"));
	assert.ok(!base.html.includes("data-chat-tag-glyph"));
	assert.ok(base.headings.every((h) => h.colour === ""));
});

test("colourful: section headings take their accent, Needs you never does, tag names take the tag's colour", async () => {
	const on = await look({ ...DEFAULTS, colourful: true }, SECTION);
	const by = Object.fromEntries(
		on.headings.map((h) => [h.inSection, h.colour]),
	);
	assert.equal(by.needs_you, "", "the warning section keeps its ink");
	// Section headings take their OWN tokens, never a tag slot's: Pinned must not
	// read as a tag, nor Unread as the warning's amber.
	assert.equal(by.pinned, "var(--lo-section-ink-pinned)");
	assert.equal(by.unread, "var(--lo-section-ink-unread)");
	assert.equal(by.running, "var(--lo-section-ink-running)");
	assert.equal(by.today, "var(--lo-section-ink-time)");
	for (const colour of Object.values(by).filter(Boolean))
		assert.match(colour, SECTION_INK_VAR);
	assert.ok(!on.html.includes("--lo-tag-ink"), "no heading borrows a tag slot");
	// Tag names are drawn by Tag grouping (time sections draw no tag headers here).
	const grouped = await look({ ...DEFAULTS, colourful: true }, TAG);
	const names = Object.fromEntries(
		grouped.tagNames.map((n) => [n.id, n.colour]),
	);
	for (const [id, slot] of Object.entries(SLOT))
		assert.equal(names[id], `var(--lo-tag-ink-${slot})`, id);
	assert.equal(names.untagged, "", "Untagged has no colour");
	// Only colour: the same rows, in the same order, with the same spoken text.
	const off = await look({ ...DEFAULTS }, SECTION);
	assert.deepEqual(on.srOnly, off.srOnly);
	assert.equal(on.unreadDots, off.unreadDots);
});

test("colourful: the default plate takes the agent's colour, and only then", async () => {
	const off = await look({ ...DEFAULTS, agentPictures: true }, FLAT);
	const on = await look(
		{ ...DEFAULTS, agentPictures: true, colourful: true },
		FLAT,
	);
	assert.ok(off.plates.length > 0, "the fixture draws plates");
	assert.ok(off.plates.every((style) => style === ""));
	assert.ok(on.plates.length === off.plates.length);
	assert.ok(
		on.plates.every(
			(style) =>
				style.includes("--lo-tag-plate-") && style.includes("--lo-tag-ink-"),
		),
	);
});

test("row dots 'unread + tag': one aria-hidden dot per tagged row in the primary tag's colour; untagged none; unread dot kept", async () => {
	const off = await look({ ...DEFAULTS }, FLAT);
	const on = await look({ ...DEFAULTS, rowDots: "unread-tag" }, FLAT);
	const tagged = agentRows().filter((r) => r.primary).length;
	assert.equal(on.tagDots.length, tagged);
	assert.ok(on.tagDots.every((d) => d.hidden === "true"));
	for (const d of on.tagDots)
		assert.ok(
			Object.values(SLOT).some((slot) => d.colour === `var(--lo-tag-${slot})`),
			d.colour,
		);
	// A sharp SQUARE, so a read chat with a tag never looks unread: the unread
	// dot is the round one, whatever the two colours are. Any radius at all (the
	// 2px it once had was 32/36 pixels identical to the dot) fails.
	for (const d of on.tagDots) {
		assert.ok(d.shape.split(WHITESPACE).includes("rounded-none"), d.shape);
		assert.ok(!ANY_RADIUS.test(d.shape), d.shape);
		assert.ok(!d.shape.includes("rounded-full"), d.shape);
	}
	assert.equal(
		on.unreadDots,
		off.unreadDots,
		"the accent unread dot is untouched",
	);
	assert.deepEqual(on.srOnly, off.srOnly, "no second announcement");
});

test("row dots: the Row dots setting alone decides, in a tag group too, whether or not the header is coloured", async () => {
	const none = await look({ ...DEFAULTS }, TAG);
	const plain = await look({ ...DEFAULTS, rowDots: "unread-tag" }, TAG);
	const colourful = await look(
		{ ...DEFAULTS, rowDots: "unread-tag", colourful: true },
		TAG,
	);
	assert.equal(none.tagDots.length, 0, "Unread only: no tag dot");
	assert.ok(plain.tagDots.length > 0, "Unread + tag: the dot is drawn");
	assert.equal(
		colourful.tagDots.length,
		plain.tagDots.length,
		"Colourful does not take the dots away",
	);
});

test("tag colours are the registry rank's slot: the first eight tags never collide", async () => {
	const tags = Array.from({ length: 9 }, (_, i) => ({
		id: `tag-${i}`,
		name: `Tag ${i}`,
		// Registry order, not insertion order: the list below is reversed.
		order: i,
		conversations: 1,
	})).reverse();
	const rows = tags.map((tag, i) => ({
		session_id: `bb00000000${String(i).padStart(2, "0")}`,
		title: `Chat ${tag.name}`,
		updated_at: ago(60 * (i + 1)),
		created_at: ago(60 * (i + 1)),
		tags: [{ id: tag.id, name: tag.name }],
		primary: tag.id,
	}));
	const saved = TAGS.splice(0, TAGS.length, ...tags);
	try {
		let seen;
		await renderToday(rows, TAG, {
			appearance: { ...DEFAULTS, colourful: true },
			withDom: (container) => {
				seen = Object.fromEntries(
					[...container.querySelectorAll("[data-chat-tag-group]")].map(
						(group) => [
							group.getAttribute("data-chat-tag-group"),
							group.querySelector("h3[title], span[title]")?.style?.color,
						],
					),
				);
			},
		});
		for (let rank = 0; rank < 9; rank++)
			assert.equal(
				seen[`tag-${rank}`],
				`var(--lo-tag-ink-${rank % 8})`,
				`tag-${rank}`,
			);
		const firstEight = new Set(
			Array.from({ length: 8 }, (_, rank) => seen[`tag-${rank}`]),
		);
		assert.equal(firstEight.size, 8, "eight tags, eight colours");
	} finally {
		TAGS.splice(0, TAGS.length, ...saved);
	}
});

test("tag headings 'clear': a glyph on every tag group, never on Untagged", async () => {
	const clear = await look({ ...DEFAULTS, tagHeadings: "clear" }, TAG);
	assert.ok(clear.glyphs.length > 0);
	assert.ok(clear.glyphs.every((id) => id !== "untagged"));
	assert.ok(
		clear.tagNames.some((n) => n.id === "untagged"),
		"Untagged still draws",
	);
	const standard = await look({ ...DEFAULTS }, TAG);
	assert.equal(standard.glyphs.length, 0);
	assert.equal(standard.html, golden["tag|active-first"]);
});

/* ------------------------------------------------------ foldable headings */

const FOLD_KEY = "chat-sidebar-disclosures";
const FOLD_ON = { ...DEFAULTS, foldHeadings: true };

/** Mount with the fold map preset, read what a case asks, return the saved map. */
async function folded(
	appearance,
	preset,
	read,
	selected,
	view,
	rows = fixtureRows(),
) {
	values.set(FOLD_KEY, JSON.stringify(preset));
	let out;
	await renderToday(rows, SECTION, {
		appearance,
		selected,
		view,
		withDom: async (container) => {
			out = await read(container);
		},
	});
	const saved = JSON.parse(values.get(FOLD_KEY) ?? "{}");
	values.delete(FOLD_KEY);
	return { out, saved };
}
const headingFacts = (container) =>
	[...container.querySelectorAll("[data-chat-heading-fold]")].map((button) => ({
		key: button.getAttribute("data-chat-heading-fold"),
		expanded: button.getAttribute("aria-expanded"),
		count:
			button.querySelector("[data-sidebar-heading-count]")?.textContent ?? null,
		name: button.getAttribute("aria-label"),
		isRow: button.hasAttribute("data-chat-row"),
		rows: [
			...(button
				.closest("[data-chat-section]")
				?.querySelectorAll("[data-chat-row]:not([data-chat-heading-fold])") ??
				[]),
		].length,
	}));

test("fold headings off: no heading is a button, whatever the saved map holds", async () => {
	const { out } = await folded(DEFAULTS, { "section:pinned": false }, (c) => ({
		buttons: c.querySelectorAll("[data-chat-heading-fold]").length,
		pinnedRows: c.querySelectorAll(
			'[data-chat-section="pinned"] [data-chat-row]',
		).length,
	}));
	assert.equal(out.buttons, 0);
	assert.ok(
		out.pinnedRows > 0,
		"a stale fold key does nothing while the setting is off",
	);
});

test("fold headings on: Needs you, Pinned and the time headings are open disclosures with a count", async () => {
	const { out } = await folded(FOLD_ON, {}, headingFacts);
	const keys = out.map((h) => h.key);
	for (const key of ["needs_you", "pinned"]) assert.ok(keys.includes(key), key);
	assert.ok(
		keys.some((k) =>
			["today", "yesterday", "week", "older", "unread", "running"].includes(k),
		),
	);
	for (const h of out) {
		assert.equal(h.expanded, "true");
		assert.equal(h.isRow, true, "in the up/down walk like a tag header");
		assert.ok(DIGITS.test(h.count), `${h.key} count ${h.count}`);
		assert.equal(
			h.rows,
			Number(h.count),
			`${h.key}: open section draws all its rows`,
		);
	}
});

test("a folded section draws no rows, keeps its count, and the choice is the saved map's", async () => {
	const open = await folded(FOLD_ON, {}, headingFacts);
	const pinnedOpen = open.out.find((h) => h.key === "pinned");
	const { out, saved } = await folded(
		FOLD_ON,
		{ "section:pinned": false },
		headingFacts,
	);
	const pinned = out.find((h) => h.key === "pinned");
	assert.equal(pinned.expanded, "false");
	assert.equal(
		pinned.rows,
		0,
		"the folded rows are not drawn, so the walk skips them",
	);
	assert.equal(
		pinned.count,
		pinnedOpen.count,
		"the whole section's count survives the fold",
	);
	for (const h of out.filter((x) => x.key !== "pinned"))
		assert.equal(h.expanded, "true");
	// Reload keeps it: the same map is read and written back unchanged.
	assert.deepEqual(saved, { "section:pinned": false });
});

test("pressing a heading folds it, writes section:<key>, and an unfold removes the key", async () => {
	const { out, saved } = await folded(
		FOLD_ON,
		{ "tag:keep": false, "agent:a": true },
		async (container) => {
			const button = container.querySelector(
				'[data-chat-heading-fold="pinned"]',
			);
			await act(async () => button.click());
			const after = headingFacts(container).find((h) => h.key === "pinned");
			const mid = JSON.parse(values.get(FOLD_KEY) ?? "{}");
			await act(async () =>
				container.querySelector('[data-chat-heading-fold="pinned"]').click(),
			);
			return {
				after,
				mid,
				reopened: headingFacts(container).find((h) => h.key === "pinned"),
			};
		},
	);
	assert.equal(out.after.expanded, "false");
	assert.equal(out.after.rows, 0);
	assert.equal(out.mid["section:pinned"], false);
	assert.equal(out.reopened.expanded, "true");
	assert.ok(out.reopened.rows > 0);
	// Other writers' keys are untouched, and the unfold left no `true` behind.
	assert.deepEqual(saved, { "tag:keep": false, "agent:a": true });
});

test("a folded Needs you keeps its attention count on the heading", async () => {
	const { out } = await folded(FOLD_ON, { "section:needs_you": false }, (c) => {
		const button = c.querySelector('[data-chat-heading-fold="needs_you"]');
		return {
			label: button.getAttribute("aria-label"),
			badge: button.textContent,
			rows: c.querySelectorAll(
				'[data-chat-section="needs_you"] [data-chat-row]:not([data-chat-heading-fold])',
			).length,
		};
	});
	assert.equal(out.rows, 0);
	assert.match(out.label, NEEDS_YOU_LABEL);
	assert.match(out.badge, A_DIGIT);
});

test("the current row stays reachable inside a folded section", async () => {
	const { out } = await folded(
		FOLD_ON,
		{ "section:pinned": false },
		(c) => ({
			rows: [
				...c.querySelectorAll(
					'[data-chat-section="pinned"] [data-chat-row]:not([data-chat-heading-fold])',
				),
			].length,
			count: c.querySelector(
				'[data-chat-heading-fold="pinned"] [data-sidebar-heading-count]',
			)?.textContent,
		}),
		"aa0000000002",
	);
	assert.equal(out.rows, 1, "only the viewed chat is kept");
	assert.ok(Number(out.count) > 1, "the count is still the whole section's");
});

test("folding keeps the mark-all-read control and the heading is still sticky", async () => {
	const off = await folded(
		DEFAULTS,
		{},
		(c) => c.querySelectorAll("[data-mark-all-read]").length,
	);
	const on = await folded(
		FOLD_ON,
		{ "section:needs_you": false, "section:pinned": false },
		(c) => ({
			control: c.querySelectorAll("[data-mark-all-read]").length,
			sticky: c.querySelectorAll("[data-sidebar-sticky-heading]").length,
		}),
	);
	assert.equal(
		on.out.control,
		off.out,
		"the bulk read control is where it was",
	);
	assert.ok(on.out.sticky >= 3);
});

/* ------------------------------------------- review round 1: fold and pins */

/** Type into the list's filter field the way a reader does: a change event. */
async function typeQuery(container, text) {
	const input = [...container.querySelectorAll("input")].find((node) =>
		/search/i.test(node.getAttribute("aria-label") ?? ""),
	);
	assert.ok(input, "the list's filter field is mounted");
	const set = Object.getOwnPropertyDescriptor(
		DOM.window.HTMLInputElement.prototype,
		"value",
	).set;
	await act(async () => {
		set.call(input, text);
		input.dispatchEvent(new DOM.window.Event("input", { bubbles: true }));
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 60));
	});
}
const pinnedFacts = (container) => ({
	buttons: container.querySelectorAll("[data-chat-heading-fold]").length,
	pinnedTitles: [
		...container.querySelectorAll(
			'[data-chat-section="pinned"] [data-session-row]',
		),
	].map((node) => node.getAttribute("data-session-row")),
});

test("a query unfolds every section: the folded heading never hides a match, and clearing restores the fold", async () => {
	const { out, saved } = await folded(
		FOLD_ON,
		{ "section:pinned": false, "section:needs_you": false },
		async (container) => {
			const before = pinnedFacts(container);
			// "Design" is the pinned row aa0000000002 only.
			await typeQuery(container, "Design");
			const during = pinnedFacts(container);
			await typeQuery(container, "");
			return { before, during, after: pinnedFacts(container) };
		},
	);
	assert.ok(out.before.buttons >= 2, "folding is on and the headings fold");
	assert.deepEqual(out.before.pinnedTitles, []);
	assert.equal(out.during.buttons, 0, "no heading is a button under a query");
	assert.ok(
		out.during.pinnedTitles.includes("aa0000000002"),
		"the match in the folded section is drawn",
	);
	assert.deepEqual(out.after, out.before, "the fold is back once it clears");
	assert.deepEqual(saved, {
		"section:pinned": false,
		"section:needs_you": false,
	});
});

test("a query unfolds a folded time section and a folded Needs you, and clearing restores both folds", async () => {
	const sectionRows = (container, key) =>
		[
			...container.querySelectorAll(
				`[data-chat-section="${key}"] [data-session-row]`,
			),
		].map((node) => node.getAttribute("data-session-row"));
	const { out, saved } = await folded(
		FOLD_ON,
		{ "section:today": false, "section:needs_you": false },
		async (container) => {
			const read = () => ({
				today: sectionRows(container, "today"),
				needs: sectionRows(container, "needs_you"),
				buttons: container.querySelectorAll("[data-chat-heading-fold]").length,
			});
			const before = read();
			// Today holds aa0000000006 only; Needs you holds aa0000000001 (and a pin).
			await typeQuery(container, "scratch");
			const today = read();
			await typeQuery(container, "deploy plan");
			const needs = read();
			await typeQuery(container, "");
			return { before, today, needs, after: read() };
		},
	);
	assert.deepEqual(out.before.today, [], "control: Today is folded");
	assert.deepEqual(out.before.needs, [], "control: Needs you is folded");
	assert.ok(out.before.buttons >= 2, "folding is on and the headings fold");
	assert.ok(
		out.today.today.includes("aa0000000006"),
		"the match in the folded Today is drawn",
	);
	assert.ok(
		out.needs.needs.includes("aa0000000001"),
		"the match in the folded Needs you is drawn",
	);
	assert.equal(out.today.buttons, 0, "no heading is a button under a query");
	assert.deepEqual(out.after, out.before, "both folds are back once it clears");
	assert.deepEqual(saved, {
		"section:today": false,
		"section:needs_you": false,
	});
});

const chord = (container, id, key) => {
	const row = container.querySelector(
		`[data-session-row="${id}"] [data-chat-row]`,
	);
	assert.ok(row, `row ${id} is drawn`);
	return act(async () => {
		row.dispatchEvent(
			new DOM.window.KeyboardEvent("keydown", {
				key,
				ctrlKey: true,
				shiftKey: true,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
};
const pinOrder = () => [
	...lib.useUiPreferencesStore.getState().chatSidebarView.pins,
];

test("a folded Pinned section offers no pin reordering and leaves the saved order alone", async () => {
	const open = await folded(
		FOLD_ON,
		{},
		async (container) => {
			const grips = container.querySelectorAll(
				"[data-session-pin-grip]",
			).length;
			await chord(container, "aa0000000002", "ArrowDown");
			return { grips, order: pinOrder() };
		},
		"aa0000000002",
	);
	assert.ok(open.out.grips > 0, "control: an open Pinned section has grips");
	assert.deepEqual(
		open.out.order,
		["aa0000000009", "aa0000000003", "aa0000000002"],
		"control: the chord moves the row when Pinned is open",
	);
	const closed = await folded(
		FOLD_ON,
		{ "section:pinned": false },
		async (container) => {
			const grips = container.querySelectorAll(
				"[data-session-pin-grip]",
			).length;
			await chord(container, "aa0000000002", "ArrowUp");
			await chord(container, "aa0000000002", "ArrowDown");
			return { grips, order: pinOrder() };
		},
		"aa0000000002",
	);
	assert.equal(closed.out.grips, 0, "no grip while Pinned is folded");
	assert.deepEqual(
		closed.out.order,
		PINS_ORDER,
		"the saved order is untouched",
	);
});

/** Hold the pointer on a row's button past the drag's hold time, then release it. */
async function holdAndDrop(container, id) {
	const button = container.querySelector(
		`[data-session-row="${id}"] [data-chat-row]`,
	);
	assert.ok(button, `row ${id} is drawn`);
	// jsdom ships no PointerEvent: a MouseEvent carrying the pointer fields the
	// hook reads.
	const pointer = (type) => {
		const event = new DOM.window.MouseEvent(type, {
			bubbles: true,
			cancelable: true,
			button: 0,
			clientX: 40,
			clientY: 40,
		});
		Object.defineProperties(event, {
			pointerId: { value: 7 },
			isPrimary: { value: true },
		});
		return event;
	};
	// Nor pointer capture or hit testing: the hook asks for both.
	Object.assign(button, {
		setPointerCapture: () => undefined,
		releasePointerCapture: () => undefined,
		hasPointerCapture: () => false,
	});
	document.elementFromPoint = () => null;
	await act(async () => {
		button.dispatchEvent(pointer("pointerdown"));
	});
	// Real timers: the hold is 180 ms, so wait it out.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 260));
	});
	const indicator = container.querySelectorAll(
		"[data-session-pin-indicator]",
	).length;
	await act(async () => {
		window.dispatchEvent(pointer("pointerup"));
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 60));
	});
	return { indicator, order: pinOrder() };
}

test("a folded Pinned section arms no pin drag from a hold, and a drop leaves the saved order alone", async () => {
	// Tags on, so the pinned rows sit in tag groups and a hold CAN arm a drag.
	const open = await folded(
		FOLD_ON,
		{},
		(container) => holdAndDrop(container, "aa0000000002"),
		"aa0000000002",
		{ tagsEnabled: true },
	);
	assert.equal(
		open.out.indicator,
		1,
		"control: a hold on a pinned row arms the pin drag while Pinned is open",
	);
	const closed = await folded(
		FOLD_ON,
		{ "section:pinned": false },
		(container) => holdAndDrop(container, "aa0000000002"),
		"aa0000000002",
		{ tagsEnabled: true },
	);
	assert.equal(closed.out.indicator, 0, "no pin drag while Pinned is folded");
	assert.deepEqual(
		closed.out.order,
		PINS_ORDER,
		"the saved order is untouched",
	);
});

test("a folded heading's name keeps the section's size beside the attention count", async () => {
	const { out } = await folded(FOLD_ON, { "section:needs_you": false }, (c) => {
		const button = c.querySelector('[data-chat-heading-fold="needs_you"]');
		return {
			label: button.getAttribute("aria-label"),
			count: button.querySelector("[data-sidebar-heading-count]"),
			open: headingFacts(c).find((h) => h.key === "pinned").count,
		};
	});
	assert.match(out.label, /^Needs you, \d+, /);
	assert.equal(out.count, null, "the badge replaces the visible count");
});

test("a foldable heading puts its chevron first, washes on hover, and keeps its ring clear of the text", async () => {
	const { out } = await folded(FOLD_ON, {}, (c) => {
		const button = c.querySelector('[data-chat-heading-fold="pinned"]');
		return {
			first: button.firstElementChild.tagName.toLowerCase(),
			label: button.children[1].tagName.toLowerCase(),
			chevronFirst: button.firstElementChild.classList.contains("rotate-90"),
			className: button.className,
		};
	});
	assert.equal(out.first, "svg", "the chevron leads, as a tag header's does");
	assert.ok(out.chevronFirst, "open: pointing down");
	assert.ok(out.className.includes("hover:bg-row-hover"), out.className);
	assert.ok(
		out.className.includes("px-1"),
		"padding keeps the ring off the text",
	);
});

test("a row whose agent HAS a picture draws the same markup at the defaults", async () => {
	const rows = [
		{
			session_id: "aa0000000099",
			title: "Pictured agent chat",
			updated_at: ago(60),
			created_at: ago(60),
			agent_id: "agent-pictured",
			avatar_sha256: "a".repeat(64),
		},
	];
	/*
	 * The picture's bytes never arrive (a read that does not settle), which is the
	 * state where the row draws the picture's PLATE: the markup under test.
	 */
	globalThis.__media = () => new Promise(() => undefined);
	let markup;
	try {
		await renderToday(rows, SECTION, {
			appearance: { ...DEFAULTS },
			withDom: (container) => {
				markup = container
					.querySelector(
						'[data-session-row="aa0000000099"] [data-session-mark="avatar"]',
					)
					?.outerHTML.replace(/\s+/g, " ");
			},
		});
	} finally {
		globalThis.__media = undefined;
	}
	assert.equal(markup, PICTURED_ROW_DEFAULT);
});
const PICTURED_ROW_DEFAULT =
	'<span data-session-mark="avatar" class="relative flex shrink-0 size-4"><span class="relative flex shrink-0 overflow-hidden border border-control bg-sunken size-4 rounded-full" aria-hidden="true" data-agent-mark=""><span class="flex size-full items-center justify-center rounded-full bg-sunken font-medium text-ink-muted text-meta"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-bot size-2.5" aria-hidden="true"><path d="M12 8V4H8"></path><rect width="16" height="12" x="4" y="8" rx="2"></rect><path d="M2 14h2"></path><path d="M20 14h2"></path><path d="M15 13v2"></path><path d="M9 13v2"></path></svg></span></span></span>';

/** Open a row's action menu from the keyboard (Shift+F10 on the row). */
async function openRowMenu(container, id) {
	const button = container.querySelector(
		`[data-session-row="${id}"] [data-chat-row]`,
	);
	await act(async () => button.focus());
	await act(async () => {
		button.dispatchEvent(
			new DOM.window.KeyboardEvent("keydown", {
				key: "F10",
				shiftKey: true,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
}
const menuItem = (label) => {
	const item = [
		...document.querySelectorAll(
			'[data-session-action-menu] [role="menuitem"]',
		),
	].find((node) => node.textContent.includes(label));
	assert.ok(item, `the row menu offers ${label}`);
	return item;
};

/** Pin a row the two ways a keyboard can: the chord on it, or its row menu. */
const PIN_BY = {
	chord: async (container, id) => {
		const button = container.querySelector(
			`[data-session-row="${id}"] [data-chat-row]`,
		);
		await act(async () => button.focus());
		assert.equal(document.activeElement, button, "control: the row has focus");
		await act(async () => {
			button.dispatchEvent(
				new DOM.window.KeyboardEvent("keydown", {
					key: "p",
					ctrlKey: true,
					shiftKey: true,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
	},
	menu: async (container, id) => {
		await openRowMenu(container, id);
		await act(async () => menuItem("Pin conversation").click());
	},
};
/** Pin `id` with Pinned preset as given; where focus is once everything settled. */
async function pinAndRead(how, preset, id, selected) {
	globalThis.__desktop = async (request) =>
		request.op === "sessions.pin"
			? { session_id: request.sessionId, pinned: request.pinned }
			: defaultDesktop(request);
	try {
		return await folded(
			FOLD_ON,
			preset,
			async (container) => {
				await PIN_BY[how](container, id);
				await act(async () => {
					await new Promise((resolve) => setTimeout(resolve, 30));
				});
				const held = document.activeElement;
				const heading = container.querySelector(
					'[data-chat-heading-fold="pinned"]',
				);
				return {
					pinned: lib.useCanonicalSessionsStore
						.getState()
						.sessions.find((row) => row.session_id === id)?.pinned,
					focus:
						held === document.body
							? "body"
							: held === heading
								? "pinned heading"
								: held
										.closest("[data-session-row]")
										?.getAttribute("data-session-row"),
					open: heading?.getAttribute("aria-expanded"),
					count: heading?.querySelector("[data-sidebar-heading-count]")
						?.textContent,
				};
			},
			selected,
			undefined,
			// The wire says `pinned` on every row; a row without it offers no pin.
			fixtureRows().map((row) => ({ pinned: false, ...row })),
		);
	} finally {
		globalThis.__desktop = defaultDesktop;
		lib.useCanonicalSessionsStore.setState({ pinFacts: {} });
	}
}

test("a keyboard pin into a folded Pinned section puts focus on that section's heading, and leaves it folded", async () => {
	for (const how of ["chord", "menu"]) {
		const { out, saved } = await pinAndRead(
			how,
			{ "section:pinned": false },
			"aa0000000006",
		);
		assert.deepEqual(
			out,
			{ pinned: true, focus: "pinned heading", open: "false", count: "3" },
			how,
		);
		assert.deepEqual(
			saved,
			{ "section:pinned": false },
			`${how}: still folded`,
		);
	}
});

test("a keyboard pin keeps focus on the row when the row is still drawn", async () => {
	// Pinned open: the row is drawn there.
	const open = await pinAndRead("chord", {}, "aa0000000006");
	assert.equal(open.out.pinned, true);
	assert.equal(open.out.focus, "aa0000000006", "Pinned open");
	// Pinned folded, but the current chat's row is the one a folded section keeps.
	for (const how of ["chord", "menu"]) {
		const current = await pinAndRead(
			how,
			{ "section:pinned": false },
			"aa0000000006",
			"aa0000000006",
		);
		assert.equal(current.out.pinned, true);
		assert.equal(current.out.open, "false");
		assert.equal(current.out.focus, "aa0000000006", `${how}: the current row`);
	}
});

test("only a pin puts focus back in a folded Pinned: the menu's other acts keep their own hand-off", async () => {
	// Rename opens a panel that takes focus itself; the row must not take it back.
	const { out } = await folded(
		FOLD_ON,
		{ "section:pinned": false },
		async (container) => {
			await openRowMenu(container, "aa0000000002");
			await act(async () => menuItem("Rename").click());
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 30));
			});
			return {
				menu: document.querySelector("[data-session-action-menu]"),
				onRow: document.activeElement.closest("[data-session-row]") !== null,
			};
		},
		"aa0000000002",
	);
	assert.deepEqual(out, { menu: null, onRow: false });
});

/* ---------------------------------------------------------- Pinned chats */

/*
 * THE PINNED SETTING acts on one thing: how the Pinned section of Time sections is
 * split. Pins here, in the user's own order:
 *
 *   aa..11 (untagged), aa..02 (Project), aa..10 (Project), aa..03 (Review),
 *
 * so a split by tag (registry order, Untagged last) reads Review, Project,
 * Untagged and is a DIFFERENT order from the pin order, which is what lets a case
 * tell "one list" from "by tag" from the rows alone. aa..09 is pinned too and
 * waits on the reader, so it is in Needs you and never in Pinned.
 */
const PIN_IDS = [
	"aa0000000011",
	"aa0000000002",
	"aa0000000010",
	"aa0000000003",
];
const PIN_PINS = ["aa0000000009", ...PIN_IDS];
const pinnedFixtureRows = () => [
	...fixtureRows(),
	{
		session_id: "aa0000000010",
		title: "Pinned project two",
		pinned: true,
		updated_at: ago(5 * HOUR),
		created_at: ago(7 * DAY),
		...tagged("tag-project"),
	},
	{
		session_id: "aa0000000011",
		title: "Pinned loose chat",
		pinned: true,
		updated_at: ago(7 * HOUR),
		created_at: ago(7 * HOUR),
	},
];
const PINNED = (pinnedChats, extra = {}) => ({
	...DEFAULTS,
	pinnedChats,
	...extra,
});
const TAGS_ON = { tagsEnabled: true, pins: PIN_PINS };
const TAGS_OFF = { tagsEnabled: false, pins: PIN_PINS };

/** What the Pinned section draws: its rows in drawn order and the groups they sit in. */
const pinnedShape = (container) => {
	const section = container.querySelector('[data-chat-section="pinned"]');
	if (!section) return null;
	const ids = (node) =>
		[...node.querySelectorAll("[data-session-row]")].map((row) =>
			row.getAttribute("data-session-row"),
		);
	const groups = [...section.querySelectorAll("[data-chat-tag-group]")].map(
		(group) => ({
			id: group.getAttribute("data-chat-tag-group"),
			count: group.querySelector(
				"[data-sidebar-heading-count], [data-chat-tag-count]",
			)?.textContent,
			rows: ids(group),
			heading:
				group.querySelector(
					"[data-tag-drop-target]:not([data-tag-drop-body])",
				) !== null,
		}),
	);
	return {
		rows: ids(section),
		groups: groups.map((group) => group.id),
		// The tag headings drawn, which a group's wrapper does not imply.
		// (Untagged has no `data-chat-tag-header` stop: the header is the drop target that is not the body.)
		headers: groups.filter((group) => group.heading).map((group) => group.id),
		grouped: groups.map((group) => group.rows),
		// Every tag group anywhere in the list, by the section it sits in.
		allGroups: [...container.querySelectorAll("[data-chat-tag-group]")].map(
			(group) =>
				group.closest("[data-chat-section]")?.getAttribute("data-chat-section"),
		),
		html: normalise(section.outerHTML),
	};
};
async function pinnedOf(appearance, view, mode = SECTION, opts = {}) {
	let shape;
	let list;
	const html = await renderToday(opts.rows ?? pinnedFixtureRows(), mode, {
		appearance,
		view,
		tags: opts.tags,
		withDom: async (container) => {
			if (opts.query !== undefined) await typeQuery(container, opts.query);
			shape = pinnedShape(container);
			list = normalise(container.innerHTML);
		},
	});
	return { html, shape, list };
}
const PIN_ORDER_FLAT = PIN_IDS;
const BY_TAG = {
	groups: ["tag-review", "tag-project", "untagged"],
	grouped: [
		["aa0000000003"],
		["aa0000000002", "aa0000000010"],
		["aa0000000011"],
	],
};

test("pinned chats 'today' is Today's Pinned section: split by tag exactly when the time sections are", async () => {
	const off = (await pinnedOf(PINNED("today"), TAGS_OFF)).shape;
	assert.deepEqual(off.rows, PIN_ORDER_FLAT, "tags off: the pin order, flat");
	assert.deepEqual(off.groups, []);
	const on = (await pinnedOf(PINNED("today"), TAGS_ON)).shape;
	assert.deepEqual(on.groups, BY_TAG.groups);
	assert.deepEqual(on.grouped, BY_TAG.grouped);
	assert.ok(
		!on.rows.includes("aa0000000009"),
		"a pin that needs the reader is in Needs you, not Pinned",
	);
});

test("pinned chats 'list': one flat list in pin order, never split by tag, tags drawn or not", async () => {
	for (const view of [TAGS_ON, TAGS_OFF]) {
		const { shape } = await pinnedOf(PINNED("list"), view);
		assert.deepEqual(shape.rows, PIN_ORDER_FLAT, JSON.stringify(view));
		assert.deepEqual(shape.groups, [], "no tag group inside Pinned");
	}
	// The time sections keep their own split: the setting reaches Pinned only.
	const on = (await pinnedOf(PINNED("list"), TAGS_ON)).shape;
	assert.ok(
		on.allGroups.some((section) => section !== "pinned"),
		"control: the time sections are still split by tag",
	);
	// And it is today's flat Pinned, byte for byte, when tags are off.
	const today = await pinnedOf(PINNED("today"), TAGS_OFF);
	const list = await pinnedOf(PINNED("list"), TAGS_OFF);
	assert.equal(list.html, today.html);
});

test("pinned chats 'tag': always split by tag, Untagged last, pin order inside a group - even with the time sections unsplit", async () => {
	const off = await pinnedOf(PINNED("tag"), TAGS_OFF);
	assert.deepEqual(off.shape.groups, BY_TAG.groups);
	assert.deepEqual(off.shape.grouped, BY_TAG.grouped);
	assert.deepEqual(
		off.shape.allGroups.filter((section) => section !== "pinned"),
		[],
		"nothing outside Pinned is split: Split time sections by tag is still off",
	);
	// With them split, it is Today's Pinned section byte for byte.
	const on = await pinnedOf(PINNED("tag"), TAGS_ON);
	const today = await pinnedOf(PINNED("today"), TAGS_ON);
	assert.equal(on.shape.html, today.shape.html);
	assert.equal(on.html, today.html, "the whole sidebar is Today's, here");
});

test("pinned chats 'tag' keeps each tag heading's count, disclosure key and fold, in Pinned and in a time section", async () => {
	const { shape } = await pinnedOf(PINNED("tag"), {
		...TAGS_ON,
	});
	// Project draws a header in Pinned and one in a time section; one key serves both.
	const html = shape.html;
	for (const id of ["tag-review", "tag-project"]) {
		assert.ok(html.includes(`data-chat-tag-group="${id}"`), id);
	}
	let folds;
	await renderToday(pinnedFixtureRows(), SECTION, {
		appearance: PINNED("tag"),
		view: TAGS_OFF,
		withDom: (container) => {
			folds = [
				...container.querySelectorAll(
					'[data-chat-section="pinned"] [data-chat-tag-group]',
				),
			].map((group) => ({
				id: group.getAttribute("data-chat-tag-group"),
				toggle: group
					.querySelector("[aria-expanded]")
					?.getAttribute("aria-expanded"),
				body: group.querySelector("[data-tag-drop-body]")?.id,
			}));
		},
	});
	assert.deepEqual(
		folds.map((fold) => [fold.id, fold.toggle]),
		[
			["tag-review", "true"],
			["tag-project", "true"],
			["untagged", "true"],
		],
		"each heading is a real, open disclosure",
	);
	assert.ok(
		folds.every((fold) => fold.body),
		"each body is mounted",
	);
});

test("pinned chats: a tag fold is the saved map's, so folding Project in Pinned folds it in the sections too", async () => {
	values.set(FOLD_KEY, JSON.stringify({ "tag:tag-project": false }));
	let facts;
	try {
		await renderToday(pinnedFixtureRows(), SECTION, {
			appearance: PINNED("tag"),
			view: TAGS_OFF,
			withDom: (container) => {
				facts = [
					...container.querySelectorAll(
						'[data-chat-section="pinned"] [data-chat-tag-group]',
					),
				].map((group) => ({
					id: group.getAttribute("data-chat-tag-group"),
					collapsed: group.hasAttribute("data-chat-tag-collapsed"),
					rows: group.querySelectorAll("[data-session-row]").length,
				}));
			},
		});
	} finally {
		values.delete(FOLD_KEY);
	}
	assert.deepEqual(facts, [
		{ id: "tag-review", collapsed: false, rows: 1 },
		{ id: "tag-project", collapsed: true, rows: 0 },
		{ id: "untagged", collapsed: false, rows: 1 },
	]);
});

test("pinned chats under every value: Tag, Agent and flat arrangements draw the same markup", async () => {
	for (const groupBy of ["tag", "agent", "flat"]) {
		const mode = MODES.find((m) => m.groupBy === groupBy);
		for (const view of [TAGS_ON, TAGS_OFF]) {
			const base = (await pinnedOf(PINNED("today"), view, mode)).list;
			for (const value of ["list", "tag"]) {
				const other = (await pinnedOf(PINNED(value), view, mode)).list;
				assert.ok(
					other === base,
					`${groupBy}/${value}/tagsEnabled=${view.tagsEnabled}: unchanged`,
				);
			}
		}
	}
});

test("pinned chats 'tag' with no tags at all is the flat list Today draws, with no lone Untagged group", async () => {
	const rows = pinnedFixtureRows().map(({ tags, primary, ...row }) => row);
	const today = await pinnedOf(PINNED("today"), TAGS_ON, SECTION, {
		rows,
		tags: [],
	});
	assert.deepEqual(today.shape.groups, [], "control: Today draws it flat too");
	for (const view of [TAGS_ON, TAGS_OFF]) {
		const tag = await pinnedOf(PINNED("tag"), view, SECTION, {
			rows,
			tags: [],
		});
		assert.deepEqual(tag.shape.rows, PIN_ORDER_FLAT);
		assert.deepEqual(tag.shape.groups, []);
		assert.equal(tag.shape.html, today.shape.html);
	}
});

test("pinned chats 'tag' with tags in the registry but every pin untagged draws Pinned flat, with no lone Untagged heading; 'today' keeps today's", async () => {
	const rows = pinnedFixtureRows().map(({ tags, primary, ...row }) => row);
	const today = await pinnedOf(PINNED("today"), TAGS_ON, SECTION, { rows });
	assert.deepEqual(
		today.shape.headers,
		["untagged"],
		"control: As today keeps its lone Untagged heading",
	);
	const list = await pinnedOf(PINNED("list"), TAGS_ON, SECTION, { rows });
	assert.deepEqual(list.shape.headers, [], "control: One list has none");
	for (const view of [TAGS_ON, TAGS_OFF]) {
		const tag = await pinnedOf(PINNED("tag"), view, SECTION, { rows });
		assert.deepEqual(tag.shape.headers, [], JSON.stringify(view));
		assert.deepEqual(tag.shape.rows, PIN_ORDER_FLAT, "the pin order");
		// The wrapper stays: the row drag arms from it, and the footer's unused-tag
		// slots take the FIRST tag assignment through it.
		assert.deepEqual(tag.shape.groups, ["untagged"]);
	}
	// A folded Untagged elsewhere cannot hide a body whose header is not drawn.
	values.set(FOLD_KEY, JSON.stringify({ "tag:untagged": false }));
	try {
		const folded = await pinnedOf(PINNED("tag"), TAGS_ON, SECTION, { rows });
		assert.deepEqual(folded.shape.rows, PIN_ORDER_FLAT);
		assert.deepEqual(folded.shape.headers, []);
	} finally {
		values.delete(FOLD_KEY);
	}
});

test("pinned chats 'tag': a single REAL tag keeps its heading, and one pin in Untagged keeps the Untagged heading", async () => {
	const rows = pinnedFixtureRows().map((row) =>
		row.pinned && row.session_id !== "aa0000000009"
			? { ...row, ...tagged("tag-project") }
			: row,
	);
	const one = await pinnedOf(PINNED("tag"), TAGS_ON, SECTION, { rows });
	assert.deepEqual(one.shape.headers, ["tag-project"]);
	const mixed = await pinnedOf(PINNED("tag"), TAGS_ON);
	assert.deepEqual(mixed.shape.headers, BY_TAG.groups);
});

test("pinned chats: a search is flat and in the pin order under every value", async () => {
	for (const value of ["today", "list", "tag"]) {
		const { shape } = await pinnedOf(PINNED(value), TAGS_ON, SECTION, {
			query: "pinned",
		});
		assert.deepEqual(shape.groups, [], value);
		assert.ok(shape.rows.length >= 2, value);
	}
});

test("pinned chats 'tag' folds with the Pinned heading: a folded section draws one flat row, a query unfolds it", async () => {
	const foldedPinned = { "section:pinned": false };
	const { out } = await folded(
		{ ...FOLD_ON, pinnedChats: "tag" },
		foldedPinned,
		(container) => pinnedShape(container),
		"aa0000000002",
		TAGS_OFF,
	);
	assert.deepEqual(out.groups, [], "folded: no tag group");
	assert.deepEqual(out.rows, ["aa0000000002"], "folded: the current row only");
	const open = await folded(
		{ ...FOLD_ON, pinnedChats: "tag" },
		{},
		(container) => pinnedShape(container),
		"aa0000000002",
		TAGS_OFF,
	);
	// `folded` mounts the base fixture, which has no untagged pin.
	assert.deepEqual(open.out.groups, ["tag-review", "tag-project"]);
});

test("pinned chats 'tag': the heading colour and Clear headings reach the Pinned groups as they do in a time section", async () => {
	const look = { colourful: true, tagHeadings: "clear" };
	const tagOff = await pinnedOf(PINNED("tag", look), TAGS_OFF);
	const today = await pinnedOf(PINNED("today", look), TAGS_ON);
	assert.equal(tagOff.shape.html, today.shape.html);
	assert.ok(
		tagOff.shape.html.includes("data-chat-tag-glyph"),
		"control: the Clear glyph is drawn in Pinned",
	);
});

test("negative control: a class on the default Pinned section defeats the identity, and 'list' is not 'today'", async () => {
	const base = (await pinnedOf(PINNED("today"), TAGS_ON)).shape.html;
	assert.notEqual(
		(await pinnedOf(PINNED("list"), TAGS_ON)).shape.html,
		base,
		"list changes the markup when tags are drawn",
	);
	assert.notEqual(
		(await pinnedOf(PINNED("tag"), TAGS_OFF)).shape.html,
		(await pinnedOf(PINNED("today"), TAGS_OFF)).shape.html,
		"tag changes the markup when time sections are unsplit",
	);
});

/** The pointer fields jsdom's MouseEvent lacks, which React's handlers read. */
const pointerAt = (type, y) => {
	const event = new DOM.window.MouseEvent(type, {
		bubbles: true,
		cancelable: true,
		button: 0,
		clientX: 40,
		clientY: y,
	});
	Object.defineProperties(event, {
		pointerId: { value: 9 },
		isPrimary: { value: true },
	});
	return event;
};

/**
 * Drag a pinned row by its grip onto `overId`'s box, then release there. jsdom has
 * no layout, so each pinned row box gets a 30px slot by drawn position and the
 * pointer's y is the middle of the target's, or `y` when given.
 */
async function gripDrag(container, id, overId, y) {
	const section = container.querySelector('[data-chat-section="pinned"]');
	const boxes = [...section.querySelectorAll("[data-session-row]")];
	boxes.forEach((box, index) => {
		const top = index * 30;
		box.getBoundingClientRect = () => ({
			top,
			bottom: top + 28,
			left: 0,
			right: 200,
			width: 200,
			height: 28,
		});
	});
	const target = section.querySelector(
		`[data-session-row="${overId}"] [data-chat-row]`,
	);
	document.elementFromPoint = () => target;
	const grip = section.querySelector(
		`[data-session-row="${id}"] [data-session-pin-grip]`,
	);
	assert.ok(grip, `row ${id} has a grip`);
	Object.assign(grip, {
		setPointerCapture: () => undefined,
		releasePointerCapture: () => undefined,
		hasPointerCapture: () => false,
	});
	const at =
		y ??
		(() => {
			const index = boxes.findIndex(
				(box) => box.getAttribute("data-session-row") === overId,
			);
			return index * 30 + 14;
		})();
	await act(async () => {
		grip.dispatchEvent(pointerAt("pointerdown", at));
	});
	await act(async () => {
		grip.dispatchEvent(pointerAt("pointermove", at));
	});
	await act(async () => {
		grip.dispatchEvent(pointerAt("pointerup", at));
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30));
	});
	return pinOrder().filter((entry) => PIN_IDS.includes(entry));
}
const dragged = (appearance, view, id, overId, y) => {
	let order;
	return renderToday(pinnedFixtureRows(), SECTION, {
		appearance,
		view,
		withDom: async (container) => {
			order = await gripDrag(container, id, overId, y);
		},
	}).then(() => order);
};

test("dragging a pin by its grip: 'list' reorders across the whole list, as a flat Pinned always did", async () => {
	for (const view of [TAGS_ON, TAGS_OFF]) {
		// Review's pin dropped above the first row, across every other tag.
		const order = await dragged(
			PINNED("list"),
			view,
			"aa0000000003",
			"aa0000000011",
			-5,
		);
		assert.deepEqual(
			order,
			["aa0000000003", "aa0000000011", "aa0000000002", "aa0000000010"],
			`tagsEnabled=${view.tagsEnabled}`,
		);
	}
});

test("dragging a pin by its grip: 'tag' moves a row inside its tag group only, with the time sections unsplit too", async () => {
	for (const view of [TAGS_ON, TAGS_OFF]) {
		// Project's first pin dropped below Project's second: allowed, one group.
		const within = await dragged(
			PINNED("tag"),
			view,
			"aa0000000002",
			"aa0000000010",
			999,
		);
		assert.deepEqual(
			within,
			["aa0000000011", "aa0000000010", "aa0000000002", "aa0000000003"],
			`within: tagsEnabled=${view.tagsEnabled}`,
		);
		// ... dropped onto another group's row: refused, the order is untouched.
		const across = await dragged(
			PINNED("tag"),
			view,
			"aa0000000002",
			"aa0000000003",
		);
		assert.deepEqual(
			across,
			PIN_IDS,
			`across: tagsEnabled=${view.tagsEnabled}`,
		);
	}
});

test("the row menu's Move chord swaps two neighbours that share a tag the same way in all three values", async () => {
	// aa..10's neighbour in its group (Project aa..02) is also its flat neighbour, so
	// the stored result is the same in all three; the group-only cases are below.
	const seen = {};
	for (const value of ["today", "list", "tag"]) {
		await renderToday(pinnedFixtureRows(), SECTION, {
			appearance: PINNED(value),
			view: TAGS_ON,
			selected: "aa0000000002",
			withDom: async (container) => {
				await chord(container, "aa0000000010", "ArrowUp");
				seen[value] = pinOrder().filter((entry) => PIN_IDS.includes(entry));
			},
		});
	}
	assert.deepEqual(seen.today, [
		"aa0000000011",
		"aa0000000010",
		"aa0000000002",
		"aa0000000003",
	]);
	assert.deepEqual(seen.list, seen.today);
	assert.deepEqual(seen.tag, seen.today);
});

const announcement = (container) =>
	container.querySelector("[data-sidebar-pin-order-announcement]")
		?.textContent ?? "";

/**
 * Open a pinned row's action menu and read its two Move items: `null` for a move
 * that is offered, or the inapplicable item's own tooltip (why it is not).
 * Radix portals the one hoisted menu into `document.body`, so it is read there.
 */
async function moveOffered(container, id) {
	const trigger = container.querySelector(`[data-session-menu-button="${id}"]`);
	assert.ok(trigger, `row ${id} has a menu trigger`);
	await act(async () => {
		trigger.click();
	});
	const menu = document.querySelector("[data-session-action-menu]");
	assert.ok(menu, `the action menu for ${id} opened`);
	const item = (label) => {
		const found = [...menu.querySelectorAll('[role="menuitem"]')].find((node) =>
			node.textContent.includes(label),
		);
		assert.ok(found, `row ${id}: ${label} is in the row menu`);
		return found;
	};
	const refusal = (label) => {
		const node = item(label);
		const title = node.getAttribute("title");
		// The tooltip and the state are one fact: never one without the other.
		assert.equal(node.getAttribute("aria-disabled") === "true", title !== null);
		return title;
	};
	const state = {
		up: refusal("Move conversation up"),
		down: refusal("Move conversation down"),
	};
	await act(async () => {
		trigger.click();
	});
	return state;
}

/** Every arrangement that draws Pinned under tag headings: the setting and the view. */
const SPLIT_BY_TAG = [
	["tag", TAGS_ON],
	["tag", TAGS_OFF],
	["today", TAGS_ON],
];
/** Every arrangement that draws Pinned as one flat list. */
const DRAWN_FLAT = [
	["today", TAGS_OFF],
	["list", TAGS_ON],
	["list", TAGS_OFF],
];
const arranged = ([value, view]) =>
	`pinnedChats=${value} tagsEnabled=${view.tagsEnabled}`;

test("the row menu offers a move only inside the row's own tag group, and its tooltip names that group", async () => {
	for (const [value, view] of SPLIT_BY_TAG) {
		const at = arranged([value, view]);
		await renderToday(pinnedFixtureRows(), SECTION, {
			appearance: PINNED(value),
			view,
			withDom: async (container) => {
				// Registry order: Review [aa..03], Project [aa..02, aa..10], Untagged [aa..11].
				assert.deepEqual(pinnedShape(container).grouped, BY_TAG.grouped, at);
				// A row alone in its group has nowhere to move inside it.
				const review =
					"“Pinned migration run” is the only pinned chat in “Review”.";
				assert.deepEqual(
					await moveOffered(container, "aa0000000003"),
					{ up: review, down: review },
					at,
				);
				const untagged =
					"“Pinned loose chat” is the only pinned chat in “Untagged”.";
				assert.deepEqual(
					await moveOffered(container, "aa0000000011"),
					{ up: untagged, down: untagged },
					at,
				);
				// The Project pair offers only the direction that stays in Project.
				assert.deepEqual(
					await moveOffered(container, "aa0000000002"),
					{
						up: "“Design notes” is already the first pinned chat in “Project”.",
						down: null,
					},
					at,
				);
				assert.deepEqual(
					await moveOffered(container, "aa0000000010"),
					{
						up: null,
						down: "“Pinned project two” is already the last pinned chat in “Project”.",
					},
					at,
				);
			},
		});
	}
});

test("a flat Pinned keeps its whole-list moves and its own boundary words, whatever tags the chats carry", async () => {
	for (const [value, view] of DRAWN_FLAT) {
		const at = arranged([value, view]);
		await renderToday(pinnedFixtureRows(), SECTION, {
			appearance: PINNED(value),
			view,
			withDom: async (container) => {
				assert.deepEqual(pinnedShape(container).rows, PIN_IDS, at);
				assert.deepEqual(
					await moveOffered(container, "aa0000000011"),
					{
						up: "“Pinned loose chat” is already the first pinned chat.",
						down: null,
					},
					at,
				);
				assert.deepEqual(
					await moveOffered(container, "aa0000000003"),
					{
						up: null,
						down: "“Pinned migration run” is already the last pinned chat.",
					},
					at,
				);
				// Past a chat of another tag: one list, one order.
				await chord(container, "aa0000000011", "ArrowDown");
				assert.deepEqual(
					pinOrder().filter((id) => PIN_IDS.includes(id)),
					["aa0000000002", "aa0000000011", "aa0000000010", "aa0000000003"],
					at,
				);
				assert.equal(
					announcement(container),
					"Moved “Pinned loose chat” to position 2 of 4.",
					at,
				);
			},
		});
	}
});

test("'tag' over pins that are all Untagged draws no heading, so its boundary names no group; 'today' draws it and names it", async () => {
	const rows = pinnedFixtureRows().map(({ tags, primary, ...row }) =>
		row.pinned ? row : { ...row, tags, primary },
	);
	for (const [value, sentence] of [
		["tag", "“Pinned loose chat” is already the first pinned chat."],
		[
			"today",
			"“Pinned loose chat” is already the first pinned chat in “Untagged”.",
		],
	]) {
		await renderToday(rows, SECTION, {
			appearance: PINNED(value),
			view: TAGS_ON,
			withDom: async (container) => {
				assert.deepEqual(
					pinnedShape(container).headers,
					value === "tag" ? [] : ["untagged"],
				);
				await chord(container, "aa0000000011", "ArrowUp");
				assert.equal(announcement(container), sentence, value);
			},
		});
	}
});

test("the group a boundary names is the heading's own words: Untagged is translated, a tag's name is not", async () => {
	lib.setLocale("fr");
	try {
		await renderToday(pinnedFixtureRows(), SECTION, {
			appearance: PINNED("tag"),
			view: TAGS_ON,
			withDom: async (container) => {
				await chord(container, "aa0000000011", "ArrowUp");
				assert.equal(
					announcement(container),
					"«\u00a0Pinned loose chat\u00a0» est la seule conversation épinglée dans «\u00a0Sans étiquette\u00a0».",
				);
				await chord(container, "aa0000000010", "ArrowDown");
				assert.equal(
					announcement(container),
					"«\u00a0Pinned project two\u00a0» est déjà la dernière conversation épinglée dans «\u00a0Project\u00a0».",
				);
			},
		});
	} finally {
		lib.setLocale("en");
	}
});

test("the Move chord moves past the neighbour in its tag group and refuses to leave the group", async () => {
	// Interleaved pins: Project aa..02, Untagged aa..11, Project aa..10, Review aa..03.
	// The flat neighbour of aa..02 is aa..11 (Untagged), so a flat swap would leave
	// the render untouched; its neighbour in the group is aa..10 (Project).
	const PINS = [
		"aa0000000009",
		"aa0000000002",
		"aa0000000011",
		"aa0000000010",
		"aa0000000003",
	];
	for (const [value, tags] of SPLIT_BY_TAG) {
		const at = arranged([value, tags]);
		const view = { ...tags, pins: PINS };
		await renderToday(pinnedFixtureRows(), SECTION, {
			appearance: PINNED(value),
			view,
			withDom: async (container) => {
				await chord(container, "aa0000000002", "ArrowDown");
				assert.deepEqual(
					pinOrder(),
					[
						// Waiting on the reader, so drawn in Needs you: its slot is kept.
						"aa0000000009",
						"aa0000000010",
						"aa0000000011",
						"aa0000000002",
						"aa0000000003",
					],
					`${at}: the two Project rows swapped, not aa..11 (Untagged)`,
				);
				assert.deepEqual(
					pinnedShape(container).grouped,
					[
						["aa0000000003"],
						["aa0000000010", "aa0000000002"],
						["aa0000000011"],
					],
					`${at}: the drawn Project rows changed order`,
				);
				assert.equal(
					announcement(container),
					"Moved “Design notes” to position 2 of 2.",
					`${at}: the live region counts the group, not the flat list`,
				);
			},
		});
		// aa..10 is Project's last row (its flat neighbour aa..03 is Review) and aa..11
		// is alone in Untagged (its flat neighbours on both sides are Project).
		for (const [id, key, sentence] of [
			[
				"aa0000000010",
				"ArrowDown",
				"“Pinned project two” is already the last pinned chat in “Project”.",
			],
			[
				"aa0000000011",
				"ArrowUp",
				"“Pinned loose chat” is the only pinned chat in “Untagged”.",
			],
			[
				"aa0000000011",
				"ArrowDown",
				"“Pinned loose chat” is the only pinned chat in “Untagged”.",
			],
		])
			await renderToday(pinnedFixtureRows(), SECTION, {
				appearance: PINNED(value),
				view,
				withDom: async (container) => {
					await chord(container, id, key);
					assert.deepEqual(
						pinOrder(),
						PINS,
						`${at}: ${id} ${key} wrote nothing`,
					);
					assert.equal(announcement(container), sentence, at);
				},
			});
	}
});

test("dragging a pin by its grip with the split on, As today as By tag: one group, the group's own count said, and a refusal says so", async () => {
	for (const [value, view] of SPLIT_BY_TAG) {
		const at = arranged([value, view]);
		const drop = async (overId, y) => {
			let read;
			await renderToday(pinnedFixtureRows(), SECTION, {
				appearance: PINNED(value),
				view,
				withDom: async (container) => {
					const order = await gripDrag(container, "aa0000000002", overId, y);
					read = { order, said: announcement(container) };
				},
			});
			return read;
		};
		assert.deepEqual(
			await drop("aa0000000010", 999),
			{
				order: ["aa0000000011", "aa0000000010", "aa0000000002", "aa0000000003"],
				said: "Moved “Design notes” to position 2 of 2.",
			},
			`${at}: within Project`,
		);
		assert.deepEqual(
			await drop("aa0000000003"),
			{ order: PIN_IDS, said: "Move cancelled" },
			`${at}: onto Review's row`,
		);
	}
});

test("a move keeps the slot of every pin it does not draw or that no loaded row carries", async () => {
	// aa..12 is pinned but is in no catalogue row: this window knows it from its pin
	// fact only. aa..09 is loaded but drawn in Needs you.
	const HELD = "aa0000000012";
	const PINS = [
		"aa0000000002",
		HELD,
		"aa0000000009",
		"aa0000000010",
		"aa0000000011",
		"aa0000000003",
	];
	const AFTER = [
		"aa0000000010",
		HELD,
		"aa0000000009",
		"aa0000000002",
		"aa0000000011",
		"aa0000000003",
	];
	const store = lib.useCanonicalSessionsStore;
	const before = store.getState().pinFacts;
	try {
		for (const route of ["chord", "drag"]) {
			// `at` past any request, so the mount's own read does not settle the fact.
			store.setState({
				pinFacts: {
					[HELD]: {
						pinned: true,
						at: Number.MAX_SAFE_INTEGER,
						title: "Pinned but not loaded",
						updated_at: ago(30 * DAY),
					},
				},
			});
			await renderToday(pinnedFixtureRows(), SECTION, {
				appearance: PINNED("tag"),
				view: { ...TAGS_ON, pins: PINS },
				withDom: async (container) => {
					assert.deepEqual(pinnedShape(container).grouped, [
						["aa0000000003"],
						["aa0000000002", "aa0000000010"],
						[HELD, "aa0000000011"],
					]);
					if (route === "chord")
						await chord(container, "aa0000000002", "ArrowDown");
					else await gripDrag(container, "aa0000000002", "aa0000000010", 999);
					assert.deepEqual(pinOrder(), AFTER, route);
					assert.equal(
						announcement(container),
						"Moved “Design notes” to position 2 of 2.",
						route,
					);
				},
			});
		}
	} finally {
		store.setState({ pinFacts: before });
	}
});
