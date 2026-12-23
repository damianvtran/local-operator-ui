import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE EXPANDED SIDEBAR NAVIGATION'S TWO APPEARANCE SETTINGS, mounted on the REAL
 * `SidebarNavigation` (nothing stubbed; the rail's reads are answered through the
 * query cache the way a connected backend would, the recipe
 * `chat-sidebar-today-identity.test.mjs` uses):
 *
 *   - Badge style (`count` / `dot` / `off`): what a destination's count draws, and
 *     the rule that something waiting on the user never disappears;
 *   - Navigation style (`list` / `icons`): the destinations as one row of icon
 *     buttons.
 *
 * DEFAULTS DRAW TODAY'S MARKUP: every case that holds the defaults compares the
 * whole mount with `chat-sidebar-today.golden.json`, which this file never
 * records. The collapsed strip is compared with its own golden under every
 * non-default value: the strip ignores both settings.
 *
 * The harness (jsdom, the Mac platform pin, the frozen clock) is the identity
 * test's, so the bytes compared are the bytes it records.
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

process.env.TZ = "UTC";
const NOW_MS = Date.UTC(2026, 11, 18, 17, 0, 0);
Date.now = () => NOW_MS;
const ago = (seconds) => NOW_MS / 1000 - seconds;

const { createRoot } = await import("react-dom/client");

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
				import { profileProposalKeys } from "./src/renderer/src/shared/api/local-operator/profile-proposal-hooks";
				import { notificationKeys } from "./src/renderer/src/features/notifications/notifications-api";
				import { DEFAULT_SIDEBAR_LAYOUT } from "./src/renderer/src/shared/components/navigation/sidebar-destinations";
				import { DEFAULT_SIDEBAR_APPEARANCE } from "./src/renderer/src/features/chat/sidebar-appearance";
				import { MemoryRouter, useLocation } from "react-router-dom";
				import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
				export { SidebarNavigation, ChatLayout, useCanonicalSessionsStore, useUiPreferencesStore, aidaStatusKey, desktopKeys, sidebarLayoutKeys, profileProposalKeys, notificationKeys, DEFAULT_SIDEBAR_LAYOUT, DEFAULT_SIDEBAR_APPEARANCE, MemoryRouter, useLocation, QueryClient, QueryClientProvider };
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
		"._sidebar-navigation-style.bundle.mjs",
		import.meta.url,
	);
	await writeFile(path, result.outputFiles[0].text);
	after(() => unlink(path).catch(() => {}));
	return import(path.href);
}
const nav = await loadNavigation();

const NORMALISE = [[/(?:radix-)?(?::r[0-9a-z]+:|«r[0-9a-z]+»)/g, "ID"]];
const normalise = (html) =>
	NORMALISE.reduce((out, [pattern, to]) => out.replace(pattern, to), html);

const golden = JSON.parse(
	readFileSync(
		new URL("./fixtures/chat-sidebar-today.golden.json", import.meta.url),
		"utf8",
	),
);
/* The five `nav|*` entries, in the order the identity test records them: default
   More closed / open, the collapsed rail, Aida in More closed / open. */
const NAV_GOLDEN = Object.keys(golden).filter((key) => key.startsWith("nav"));
assert.equal(NAV_GOLDEN.length, 5);
const NAV_MODES = [
	{ collapsed: false, moreOpen: false },
	{ collapsed: false, moreOpen: true },
	{ collapsed: true, moreOpen: false },
	{ collapsed: false, moreOpen: false, aidaInMore: true },
	{ collapsed: false, moreOpen: true, aidaInMore: true },
];

const AIDA_ID = "f37a9d713040";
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
const aidaInMoreLayout = () => ({
	visible: nav.DEFAULT_SIDEBAR_LAYOUT.visible.filter((id) => id !== "aida"),
	more: ["aida", ...nav.DEFAULT_SIDEBAR_LAYOUT.more],
});

/*
 * THE BACKEND THIS FILE ANSWERS WITH: the layout read and write, and a plain 404
 * (no retry) for anything else. A reorder writes the layout and re-reads it; with
 * no answer at all that pair retries on timers that outlive the file.
 */
let storedLayout = null;
globalThis.fetch = async (_url, init) => {
	const request = JSON.parse(init?.body ?? "{}");
	/* The dev transport's wire: HTTP 200 carrying the desktop response itself. */
	const reply = (status, body) =>
		new Response(JSON.stringify({ status, body }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	if (request.op === "sidebar_layout.set") {
		storedLayout = request.layout;
		return reply(200, { result: { layout: request.layout } });
	}
	if (request.op === "sidebar_layout.get")
		return reply(200, { result: { layout: storedLayout } });
	return reply(404, { detail: "not answered in this test" });
};

/** The router's own location, for the cases that must see a click navigate. */
let routerPath = null;
function RouterPath() {
	routerPath = nav.useLocation().pathname;
	return null;
}

/**
 * Mount the shipped `SidebarNavigation`, hand the live container to `inspect`, and
 * unmount. `extra` seeds the reads a backend would answer: the notifications
 * count, pending agent proposals, a stored layout, the capabilities.
 */
async function withNavigation(
	{
		collapsed = false,
		moreOpen = false,
		appearance,
		layout,
		aida = true,
		notifications,
		proposals = 0,
		route,
		features = {},
		probe = false,
	},
	inspect,
) {
	nav.useCanonicalSessionsStore.setState({ sessions: aida ? [AIDA_ROW] : [] });
	nav.useUiPreferencesStore.setState({
		isSidebarCollapsed: collapsed,
		sidebarOverflowExpanded: moreOpen,
		...(appearance === undefined ? {} : { sidebarAppearance: appearance }),
	});
	const client = new nav.QueryClient({
		/* Mutations keep a 5-minute collection timer by default, which holds this
		   process open after the last case (the layout write is one). */
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	client.setQueryData(nav.desktopKeys.capabilities, {
		desktop_available: true,
		features: {
			aida: 1,
			...(layout ? { sidebar_layout: 1 } : {}),
			...(notifications ? { notifications: 1 } : {}),
			...(proposals ? { profile_proposals: 1 } : {}),
			...features,
		},
	});
	storedLayout = layout ?? null;
	if (layout) client.setQueryData(nav.sidebarLayoutKeys.layout, layout);
	if (notifications) {
		client.setQueryData(nav.notificationKeys.count, {
			unread_count: 0,
			waiting_unread_count: 0,
			low_unread_count: 0,
			...notifications,
		});
	}
	if (proposals) {
		client.setQueryData(nav.profileProposalKeys.list, {
			proposals: Array.from({ length: proposals }, (_, index) => ({
				id: `p${index}`,
				kind: "agent",
				name: `Agent ${index}`,
				state: "pending",
			})),
			counts: {},
		});
	}
	if (aida) {
		client.setQueryData(nav.aidaStatusKey, {
			enabled: true,
			session_id: AIDA_ID,
			paused: false,
			greeted: false,
			name: "Aida",
		});
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	/* The view is read from the window's own location, not from the router. */
	const startPath = window.location.pathname;
	if (route) window.history.pushState({}, "", route);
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
							/* Opt-in: a probe changes the layout's content slot, which the
							   golden-compared cases must keep empty. */
							content: probe ? React.createElement(RouterPath) : null,
						}),
					),
				),
			);
		});
		await act(async () => {});
		return await inspect(container, { root, act });
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
		window.history.pushState({}, "", startPath);
	}
}
const htmlOf = (options) =>
	withNavigation(options, (container) => normalise(container.innerHTML));

const withDefaults = (patch = {}) => ({
	...nav.DEFAULT_SIDEBAR_APPEARANCE,
	...patch,
});
const modeOptions = (mode, appearance) => ({
	collapsed: mode.collapsed,
	moreOpen: mode.moreOpen,
	layout: mode.aidaInMore ? aidaInMoreLayout() : undefined,
	appearance,
});

/* ----------------------------------------------------------- the reading */

/** The mark a destination row draws, as a comparable fact. */
const markOf = (scope) => {
	const badge = scope.querySelector("[data-attention-badge]");
	if (badge) return `count:${badge.textContent}`;
	if (scope.querySelector("[data-attention-dot]")) return "dot";
	return null;
};
/** Every destination row as drawn, by id. */
const rowsOf = (container) =>
	Object.fromEntries(
		[...container.querySelectorAll("[data-sidebar-row]")].map((row) => [
			row.dataset.sidebarRow,
			{
				region: row.dataset.sidebarRegion,
				mark: markOf(row),
				name:
					row
						.querySelector("[data-tour-tag^='nav-item-']")
						?.getAttribute("aria-label") ?? null,
			},
		]),
	);
const moreMark = (container) => {
	const more = container.querySelector("[data-sidebar-more]");
	return more ? markOf(more) : null;
};

/* ------------------------------------------------- today's markup, held */

const GOLDEN = golden;
const NAV_KEYS = NAV_GOLDEN;
test("the navigation golden has the five entries this file reads", () => {
	assert.equal(NAV_KEYS.length, NAV_MODES.length);
});

for (const [index, mode] of NAV_MODES.entries()) {
	test(`defaults set EXPLICITLY draw today's navigation (golden ${index})`, async () => {
		const html = await htmlOf(modeOptions(mode, withDefaults()));
		assert.ok(
			html === GOLDEN[NAV_KEYS[index]],
			"markup differs from the golden",
		);
	});
	test(`a store holding something unusable draws today's navigation (golden ${index})`, async () => {
		const html = await htmlOf(
			modeOptions(mode, {
				...withDefaults(),
				navStyle: "grid",
				badgeStyle: 7,
			}),
		);
		assert.ok(
			html === GOLDEN[NAV_KEYS[index]],
			"markup differs from the golden",
		);
	});
}

/*
 * THE COLLAPSED STRIP IGNORES BOTH SETTINGS. Its golden entry (index 2) must pass
 * under every non-default value, with a count waiting (Aida's), so a dot or an
 * absent badge there would show.
 */
for (const patch of [
	{ badgeStyle: "dot" },
	{ badgeStyle: "off" },
	{ navStyle: "icons" },
	{ navStyle: "icons", badgeStyle: "off" },
]) {
	test(`the collapsed strip is unchanged under ${JSON.stringify(patch)}`, async () => {
		const html = await htmlOf(modeOptions(NAV_MODES[2], withDefaults(patch)));
		assert.ok(html === GOLDEN[NAV_KEYS[2]], "the strip moved with a setting");
	});
}

/* ----------------------------------------------------------- badge style */

const BADGES = ["count", "dot", "off"];

test("count draws the numbered pill; dot a bare dot; off keeps a dot for Aida (needs you)", async () => {
	const seen = {};
	for (const badgeStyle of BADGES) {
		seen[badgeStyle] = await withNavigation(
			{ appearance: withDefaults({ badgeStyle }) },
			(container) => ({
				aida: rowsOf(container).aida,
				badge: container.querySelector('[data-tour-tag="nav-aida-badge"]'),
				badgeAttrs: container
					.querySelector('[data-tour-tag="nav-aida-badge"]')
					?.getAttributeNames(),
				badgeText: container.querySelector('[data-tour-tag="nav-aida-badge"]')
					?.textContent,
			}),
		);
	}
	assert.equal(seen.count.aida.mark, "count:1");
	assert.equal(seen.count.badgeText, "1");
	assert.equal(seen.dot.aida.mark, "dot");
	assert.equal(seen.dot.badgeText, "");
	assert.ok(
		seen.dot.badgeAttrs.includes("aria-hidden"),
		"the dot is decorative; the name carries the count",
	);
	// A missed message from the chief of staff needs the user: `off` keeps its dot.
	assert.equal(seen.off.aida.mark, "dot");
});

test("the row's accessible name states the count whatever the style draws", async () => {
	const names = [];
	for (const badgeStyle of BADGES) {
		names.push(
			await withNavigation(
				{ appearance: withDefaults({ badgeStyle }) },
				(container) => rowsOf(container).aida.name,
			),
		);
	}
	assert.match(names[0], /1/, "the count form of the name");
	assert.deepEqual(names, [names[0], names[0], names[0]]);
});

/*
 * THE CLASSIFICATION, per attention kind (see `NavItem.needsYou`): with `off`,
 * what informs hides and what waits on the user keeps a dot.
 */
test("off hides an informational notification count and keeps a dot for a waiting ask", async () => {
	const off = withDefaults({ badgeStyle: "off" });
	const informs = await withNavigation(
		{ appearance: off, aida: false, notifications: { unread_count: 3 } },
		(container) => rowsOf(container).notifications,
	);
	assert.equal(informs.mark, null, "unread updates only inform");
	const asks = await withNavigation(
		{
			appearance: off,
			aida: false,
			notifications: { unread_count: 3, waiting_unread_count: 2 },
		},
		(container) => rowsOf(container).notifications,
	);
	assert.equal(asks.mark, "dot", "a waiting ask needs the user");
	// The same two states under the other styles.
	const count = await withNavigation(
		{
			appearance: withDefaults(),
			aida: false,
			notifications: { unread_count: 3 },
		},
		(container) => rowsOf(container).notifications,
	);
	assert.equal(count.mark, "count:3");
	const dot = await withNavigation(
		{
			appearance: withDefaults({ badgeStyle: "dot" }),
			aida: false,
			notifications: { unread_count: 3 },
		},
		(container) => rowsOf(container).notifications,
	);
	assert.equal(dot.mark, "dot");
});

test("off keeps a dot for a pending agent proposal; zero draws nothing in every style", async () => {
	for (const badgeStyle of BADGES) {
		const waiting = await withNavigation(
			{ appearance: withDefaults({ badgeStyle }), aida: false, proposals: 2 },
			(container) => rowsOf(container).agents.mark,
		);
		assert.equal(waiting, badgeStyle === "count" ? "count:2" : "dot");
		const none = await withNavigation(
			{ appearance: withDefaults({ badgeStyle }), aida: false },
			(container) => rowsOf(container).agents.mark,
		);
		assert.equal(none, null);
	}
});

test("the More fold's aggregate follows the same rule", async () => {
	const inMore = (id, extra = {}) => ({
		visible: nav.DEFAULT_SIDEBAR_LAYOUT.visible.filter((x) => x !== id),
		more: [id, ...nav.DEFAULT_SIDEBAR_LAYOUT.more.filter((x) => x !== id)],
		...extra,
	});
	// Needs the user (Aida) inside the fold: a dot under `off`, the sum under count.
	for (const [badgeStyle, expected] of [
		["count", "count:1"],
		["dot", "dot"],
		["off", "dot"],
	]) {
		const mark = await withNavigation(
			{ appearance: withDefaults({ badgeStyle }), layout: inMore("aida") },
			(container) => moreMark(container),
		);
		assert.equal(mark, expected, `Aida in More under ${badgeStyle}`);
	}
	// Only informs (unread notifications) inside the fold: `off` shows nothing.
	for (const [badgeStyle, expected] of [
		["count", "count:4"],
		["dot", "dot"],
		["off", null],
	]) {
		const mark = await withNavigation(
			{
				appearance: withDefaults({ badgeStyle }),
				aida: false,
				notifications: { unread_count: 4 },
				layout: inMore("notifications"),
			},
			(container) => moreMark(container),
		);
		assert.equal(
			mark,
			expected,
			`unread notifications in More under ${badgeStyle}`,
		);
	}
	// One that informs next to one that needs the user: the user's need wins.
	const mixed = await withNavigation(
		{
			appearance: withDefaults({ badgeStyle: "off" }),
			notifications: { unread_count: 4 },
			layout: {
				visible: nav.DEFAULT_SIDEBAR_LAYOUT.visible.filter(
					(x) => x !== "aida" && x !== "notifications",
				),
				more: [
					"aida",
					"notifications",
					...nav.DEFAULT_SIDEBAR_LAYOUT.more.filter(
						(x) => x !== "aida" && x !== "notifications",
					),
				],
			},
		},
		(container) => moreMark(container),
	);
	assert.equal(mixed, "dot");
});

test("an open More shows each hidden row's own mark, and the fold draws none (as today)", async () => {
	const layout = aidaInMoreLayout();
	for (const badgeStyle of BADGES) {
		const read = await withNavigation(
			{ appearance: withDefaults({ badgeStyle }), layout, moreOpen: true },
			(container) => ({
				more: moreMark(container),
				aida: rowsOf(container).aida.mark,
			}),
		);
		assert.equal(read.more, null);
		assert.equal(read.aida, badgeStyle === "count" ? "count:1" : "dot");
	}
});

/*
 * THE REST OF THE ATTENTION KINDS (browser approvals, mesh approvals and pairings,
 * a Team Bridge request or invitation) need a live projection or backend a unit
 * mount cannot give, so their classification is pinned where it is written: every
 * row that draws a waiting count sets `needsYou` beside it, and the one row that
 * mixes kinds (notifications) derives it from the waiting asks.
 */
test("every attention row states its classification beside its count", () => {
	const code = readFileSync(
		"src/renderer/src/shared/components/navigation/sidebar-navigation.tsx",
		"utf8",
	)
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/^\s*\/\/.*$/gm, "");
	// `moreMark` is the strip's fold button, which takes no style.
	const sites = [
		...code.matchAll(/^\s*attention: ([A-Za-z]+),\n\s*(needsYou[^\n]*)?/gm),
	].filter((match) => match[1] !== "moreMark");
	assert.deepEqual(
		sites.map((match) => match[1]),
		[
			"aidaMissed",
			"notificationsBadge",
			"proposalCount",
			"browserApprovals",
			"meshWaiting",
		],
	);
	for (const match of sites) {
		if (match[1] === "notificationsBadge") continue;
		assert.match(
			match[2] ?? "",
			/^needsYou: true,$/,
			`${match[1]} needs the user`,
		);
	}
	assert.match(
		code,
		/needsYou:\s*notificationsEnabled &&\s*Math\.max\(0, notificationsCount\.data\?\.waiting_unread_count \?\? 0\) > 0,/,
	);
	const bridge = readFileSync(
		"src/renderer/src/features/team-bridge/team-bridge-nav.ts",
		"utf8",
	);
	assert.match(bridge, /needsYou: waiting > 0 \|\| invitations > 0,/);
});

/* ------------------------------------------------------ navigation style */

const ICONS = withDefaults({ navStyle: "icons" });
/** The destinations a connected backend would add to the default five. */
const FEATURES = { notifications: 1, library: 1, projects: 1 };
/** A stored order that is NOT the default: Library first, Browser folded. */
const CUSTOM_LAYOUT = () => ({
	visible: ["library", "aida", "notifications", "agents", "projects"],
	more: ["browser", "schedules", "team-bridge", "agent-hub", "mesh", "plugins"],
});
const ids = (scope) =>
	[...scope.querySelectorAll("[data-sidebar-row]")].map(
		(row) => row.dataset.sidebarRow,
	);
const click = (act, node) => act(async () => node.click());
const contextMenu = (act, node) =>
	act(async () => {
		node.dispatchEvent(
			new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
		);
	});

test("Alt+Right moves an icon one place later, Alt+Left earlier, and the line follows", async () => {
	const read = await withNavigation(
		{ appearance: ICONS, layout: CUSTOM_LAYOUT(), features: FEATURES },
		async (container, { act }) => {
			const line = container.querySelector("[data-sidebar-destinations]");
			const before = ids(line);
			const button = line.querySelector('[data-tour-tag="nav-item-library"]');
			await act(async () =>
				button.dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key: "ArrowRight",
						altKey: true,
						bubbles: true,
						cancelable: true,
					}),
				),
			);
			await act(async () => {});
			return { before, after: ids(line) };
		},
	);
	assert.deepEqual(read.before.slice(0, 3), [
		"library",
		"aida",
		"notifications",
	]);
	assert.deepEqual(read.after.slice(0, 3), [
		"aida",
		"library",
		"notifications",
	]);
});

test("icons draw ONE line of icon buttons in the list's order, with the same visible/More split", async () => {
	for (const layout of [undefined, CUSTOM_LAYOUT()]) {
		const list = await withNavigation(
			{
				appearance: withDefaults(),
				layout,
				moreOpen: true,
				notifications: { unread_count: 1 },
				features: FEATURES,
			},
			(container) => ({
				visible: [...container.querySelectorAll("[data-sidebar-row]")]
					.filter((row) => row.dataset.sidebarRegion === "visible")
					.map((row) => row.dataset.sidebarRow),
				more: [...container.querySelectorAll("[data-sidebar-row]")]
					.filter((row) => row.dataset.sidebarRegion === "more")
					.map((row) => row.dataset.sidebarRow),
			}),
		);
		const icons = await withNavigation(
			{
				appearance: ICONS,
				layout,
				notifications: { unread_count: 1 },
				features: FEATURES,
			},
			async (container, { act }) => {
				const line = container.querySelector("[data-sidebar-destinations]");
				const visible = ids(line);
				const moreButton = line.querySelector("[data-sidebar-more]");
				await click(act, moreButton);
				const more = ids(document.querySelector("#sidebar-more-destinations"));
				const expanded = moreButton.getAttribute("aria-expanded");
				return {
					visible,
					wraps: line.className.includes("flex-wrap"),
					oneLine: line.className.includes("flex-row"),
					labelsInLine: line.querySelectorAll(".truncate").length,
					more,
					expanded,
				};
			},
		);
		assert.deepEqual(icons.visible, list.visible);
		assert.deepEqual(icons.more, list.more);
		assert.ok(
			icons.oneLine && icons.wraps,
			"one flex line that only then wraps",
		);
		assert.equal(icons.labelsInLine, 0, "no text labels in the icon line");
		assert.equal(icons.expanded, "true");
	}
});

test("each icon is a button with the destination's own name, the tour handle and aria-current", async () => {
	const read = await withNavigation(
		{
			appearance: ICONS,
			route: "/agents",
			notifications: { unread_count: 2 },
			features: FEATURES,
		},
		(container) => {
			const line = container.querySelector("[data-sidebar-destinations]");
			return [...line.querySelectorAll("[data-sidebar-row]")].map((row) => {
				const button = row.querySelector("button[data-tour-tag]");
				return {
					id: row.dataset.sidebarRow,
					tag: button.getAttribute("data-tour-tag"),
					name: button.getAttribute("aria-label"),
					current: button.getAttribute("aria-current"),
					type: button.tagName,
				};
			});
		},
	);
	assert.ok(read.length >= 5);
	for (const icon of read) {
		assert.equal(icon.type, "BUTTON");
		assert.match(icon.tag, /^nav-item-/, icon.id);
		assert.ok(icon.name, `${icon.id} has an aria-label`);
	}
	assert.deepEqual(
		read.filter((icon) => icon.current === "page").map((icon) => icon.id),
		["agents"],
	);
	// The names are the list's own labels (the list shows them as text).
	const listLabels = await withNavigation(
		{ appearance: withDefaults(), features: FEATURES },
		(container) =>
			Object.fromEntries(
				[...container.querySelectorAll("[data-sidebar-row]")].map((row) => [
					row.dataset.sidebarRow,
					row.querySelector("button[data-tour-tag] .truncate")?.textContent,
				]),
			),
	);
	for (const icon of read) {
		// A row with a count names it after the label ("Aida, 1 missed message").
		assert.ok(
			icon.name.startsWith(listLabels[icon.id]),
			`${icon.id}: ${icon.name} vs ${listLabels[icon.id]}`,
		);
	}
});

test("the tooltip carries the destination's name (hover/focus)", async () => {
	const tip = await withNavigation(
		{ appearance: ICONS },
		async (container, { act }) => {
			const button = container.querySelector(
				'[data-sidebar-destinations] [data-tour-tag="nav-item-aida"]',
			);
			await act(async () => button.focus());
			await act(async () => {});
			return document.querySelector('[role="tooltip"]')?.textContent ?? null;
		},
	);
	assert.ok(tip?.includes("Aida"), `tooltip said ${JSON.stringify(tip)}`);
});

test("the attention badge sits on the icon in every style, with its tour handle", async () => {
	for (const [badgeStyle, mark] of [
		["count", "count:1"],
		["dot", "dot"],
		["off", "dot"],
	]) {
		const read = await withNavigation(
			{ appearance: withDefaults({ navStyle: "icons", badgeStyle }) },
			(container) => {
				const button = container.querySelector(
					'[data-sidebar-destinations] [data-tour-tag="nav-item-aida"]',
				);
				return {
					mark: markOf(button),
					tagged:
						button.querySelector('[data-tour-tag="nav-aida-badge"]') !== null,
					name: button.getAttribute("aria-label"),
				};
			},
		);
		assert.equal(read.mark, mark, badgeStyle);
		assert.ok(read.tagged, "nav-aida-badge survives on the icon");
		assert.match(read.name, /1/, "the name states the count");
	}
	// And `off` still hides what only informs.
	const informs = await withNavigation(
		{
			appearance: withDefaults({ navStyle: "icons", badgeStyle: "off" }),
			aida: false,
			notifications: { unread_count: 3 },
		},
		(container) => rowsOf(container).notifications.mark,
	);
	assert.equal(informs, null);
});

test("the More icon counts what is folded away, and its popover shows the hidden rows", async () => {
	const read = await withNavigation(
		{ appearance: ICONS, layout: aidaInMoreLayout() },
		async (container, { act }) => {
			const more = container.querySelector("[data-sidebar-more]");
			const closed = {
				mark: markOf(more),
				name: more.getAttribute("aria-label"),
				expanded: more.getAttribute("aria-expanded"),
			};
			await click(act, more);
			const open = {
				expanded: more.getAttribute("aria-expanded"),
				mark: markOf(more),
				aida: document.body.querySelector(
					'[data-sidebar-row="aida"] [data-tour-tag="nav-aida-badge"]',
				)
					? "has its own badge"
					: null,
			};
			await click(act, more);
			return { closed, open, reclosed: more.getAttribute("aria-expanded") };
		},
	);
	assert.equal(read.closed.mark, "count:1");
	assert.match(read.closed.name, /1/);
	assert.equal(read.closed.expanded, "false");
	assert.equal(read.open.expanded, "true");
	assert.equal(read.open.mark, null, "the aggregate is for a closed fold");
	assert.equal(read.open.aida, "has its own badge");
	assert.equal(read.reclosed, "false");
});

test("the row menu is reachable from each icon (right-click and the menu keys), Reset included", async () => {
	const read = await withNavigation(
		{ appearance: ICONS, layout: CUSTOM_LAYOUT(), features: FEATURES },
		async (container, { act }) => {
			const out = {};
			const line = container.querySelector("[data-sidebar-destinations]");
			const row = line.querySelector('[data-sidebar-row="aida"]');
			await contextMenu(act, row);
			out.items = [...document.querySelectorAll('[role="menuitem"]')].map(
				(item) => item.textContent,
			);
			await act(async () =>
				document.dispatchEvent(
					new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
				),
			);
			const button = line.querySelector('[data-tour-tag="nav-item-library"]');
			await act(async () =>
				button.dispatchEvent(
					new window.KeyboardEvent("keydown", {
						key: "F10",
						shiftKey: true,
						bubbles: true,
						cancelable: true,
					}),
				),
			);
			out.byKey = document.querySelectorAll('[role="menuitem"]').length;
			return out;
		},
	);
	for (const label of ["Move up", "Move down", "Move to More", "Reset"]) {
		assert.ok(
			read.items.some((item) => item.includes(label)),
			`${label} in ${JSON.stringify(read.items)}`,
		);
	}
	assert.ok(read.byKey > 0, "Shift+F10 opens the same menu");
});

/*
 * THE FOCUS A MOVE INTO MORE HANDS BACK (#2593). The row leaves the line and is
 * mounted only where its fold shows it: in the icon row that is the transient
 * popover, which a move from the menu has to open itself, or the row the reader
 * just moved unmounts and focus falls to <body>. Frames are queued by this
 * harness and never run on their own, so a case drains them where a browser would.
 */
/** The shipped order, STORED: a menu is offered only when a layout was read. */
const defaultLayout = () => ({
	visible: [...nav.DEFAULT_SIDEBAR_LAYOUT.visible],
	more: [...nav.DEFAULT_SIDEBAR_LAYOUT.more],
});
const drainFrames = (act) =>
	act(async () => {
		while (queuedFrames.length > 0) queuedFrames.shift()();
	});
const openRowMenu = (act, row) =>
	act(async () =>
		row.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "F10",
				shiftKey: true,
				bubbles: true,
				cancelable: true,
			}),
		),
	);
const chooseItem = async (act, label) => {
	const item = [...document.querySelectorAll('[role="menuitem"]')].find((n) =>
		n.textContent.includes(label),
	);
	assert.ok(item, `${label} is in the menu`);
	await click(act, item);
	await act(async () => {});
	await drainFrames(act);
};
const focusedRow = () =>
	document.activeElement?.closest?.("[data-sidebar-row]")?.dataset.sidebarRow ??
	document.activeElement?.tagName;

test("icons: Move to More from the menu opens the More popover and focuses the row where it landed", async () => {
	const read = await withNavigation(
		{ appearance: ICONS, layout: defaultLayout(), features: FEATURES },
		async (container, { act }) => {
			const line = container.querySelector("[data-sidebar-destinations]");
			const more = container.querySelector("[data-sidebar-more]");
			const button = line.querySelector('[data-tour-tag="nav-item-aida"]');
			button.focus();
			await openRowMenu(act, button);
			await chooseItem(act, "Move to More");
			return {
				popover: more.getAttribute("aria-expanded"),
				inLine: ids(line).includes("aida"),
				mounted: !!document.body.querySelector(
					'#sidebar-more-destinations [data-sidebar-row="aida"]',
				),
				focus: focusedRow(),
				saved: nav.useUiPreferencesStore.getState().sidebarOverflowExpanded,
			};
		},
	);
	assert.equal(read.inLine, false, "Aida left the line");
	assert.equal(read.popover, "true", "the popover opened");
	assert.equal(read.mounted, true, "the row is mounted in the popover");
	assert.equal(read.focus, "aida", "focus is on the moved row, not <body>");
	assert.equal(read.saved, false, "the saved list disclosure is not rewritten");
});

test("icons: Reset that sends a moved row back into More opens the popover and focuses it", async () => {
	const layout = () => ({
		visible: [...nav.DEFAULT_SIDEBAR_LAYOUT.visible, "schedules"],
		more: nav.DEFAULT_SIDEBAR_LAYOUT.more.filter((id) => id !== "schedules"),
	});
	assert.ok(
		nav.DEFAULT_SIDEBAR_LAYOUT.more.includes("schedules"),
		"Schedules defaults to More",
	);
	const read = await withNavigation(
		{ appearance: ICONS, layout: layout(), features: FEATURES },
		async (container, { act }) => {
			const line = container.querySelector("[data-sidebar-destinations]");
			const more = container.querySelector("[data-sidebar-more]");
			const button = line.querySelector('[data-tour-tag="nav-item-schedules"]');
			assert.ok(button, "Schedules starts on the line");
			button.focus();
			await openRowMenu(act, button);
			await chooseItem(act, "Reset");
			return {
				popover: more.getAttribute("aria-expanded"),
				inLine: ids(line).includes("schedules"),
				focus: focusedRow(),
			};
		},
	);
	assert.equal(read.inLine, false, "Schedules went back to More");
	assert.equal(read.popover, "true");
	assert.equal(read.focus, "schedules");
});

test("icons: a move that stays on the line keeps focus on the row and leaves the popover closed", async () => {
	const read = await withNavigation(
		{ appearance: ICONS, layout: CUSTOM_LAYOUT(), features: FEATURES },
		async (container, { act }) => {
			const line = container.querySelector("[data-sidebar-destinations]");
			const more = container.querySelector("[data-sidebar-more]");
			const button = line.querySelector('[data-tour-tag="nav-item-library"]');
			button.focus();
			await openRowMenu(act, button);
			await chooseItem(act, "Move down");
			return {
				popover: more.getAttribute("aria-expanded"),
				order: ids(line).slice(0, 3),
				focus: focusedRow(),
			};
		},
	);
	assert.deepEqual(read.order, ["aida", "library", "notifications"]);
	assert.equal(read.popover, "false");
	assert.equal(read.focus, "library");
});

/** Reset Schedules out of the line in the default (list) style, with More saved as given. */
const listReset = (moreOpen) =>
	withNavigation(
		{
			appearance: withDefaults(),
			moreOpen,
			layout: {
				visible: [...nav.DEFAULT_SIDEBAR_LAYOUT.visible, "schedules"],
				more: nav.DEFAULT_SIDEBAR_LAYOUT.more.filter(
					(id) => id !== "schedules",
				),
			},
			features: FEATURES,
		},
		async (container, { act }) => {
			const more = () => container.querySelector("[data-sidebar-more]");
			const read = () => ({
				expanded: more().getAttribute("aria-expanded"),
				inMore: !!container.querySelector(
					'[data-sidebar-row="schedules"][data-sidebar-region="more"]',
				),
				focus: focusedRow(),
				saved: nav.useUiPreferencesStore.getState().sidebarOverflowExpanded,
			});
			const button = container.querySelector(
				'[data-tour-tag="nav-item-schedules"]',
			);
			button.focus();
			await openRowMenu(act, button);
			await chooseItem(act, "Reset");
			const landed = read();
			await click(act, more());
			const pressed = read();
			return {
				landed,
				pressed: {
					expanded: pressed.expanded,
					inMore: pressed.inMore,
					saved: pressed.saved,
				},
			};
		},
	);

test("list: Reset is main's: a closed More stays closed over the row it took, and the next More press opens it", async () => {
	assert.deepEqual(await listReset(false), {
		landed: { expanded: "false", inMore: false, focus: "BODY", saved: false },
		pressed: { expanded: "true", inMore: true, saved: true },
	});
});

test("list: Reset is main's: an open More stays open, draws the row and focuses it", async () => {
	assert.deepEqual(await listReset(true), {
		landed: {
			expanded: "true",
			inMore: true,
			focus: "schedules",
			saved: true,
		},
		pressed: { expanded: "false", inMore: false, saved: false },
	});
});

test("list: Move to More still opens the saved fold and focuses the row where it landed", async () => {
	const read = await withNavigation(
		{ appearance: withDefaults(), layout: defaultLayout(), features: FEATURES },
		async (container, { act }) => {
			const button = container.querySelector('[data-tour-tag="nav-item-aida"]');
			button.focus();
			await openRowMenu(act, button);
			await chooseItem(act, "Move to More");
			return {
				mounted: !!container.querySelector(
					'[data-sidebar-row="aida"][data-sidebar-region="more"]',
				),
				focus: focusedRow(),
				saved: nav.useUiPreferencesStore.getState().sidebarOverflowExpanded,
			};
		},
	);
	assert.equal(read.saved, true, "the list's disclosure is written, as before");
	assert.equal(read.mounted, true);
	assert.equal(read.focus, "aida");
});

test("there is no drag in the icon row: a pointer drag arms nothing", async () => {
	const read = await withNavigation(
		{ appearance: ICONS, layout: CUSTOM_LAYOUT(), features: FEATURES },
		async (container, { act }) => {
			const button = container.querySelector(
				'[data-sidebar-destinations] [data-tour-tag="nav-item-aida"]',
			);
			const fire = (type, x, y) =>
				act(async () =>
					button.dispatchEvent(
						new window.MouseEvent(type, {
							bubbles: true,
							clientX: x,
							clientY: y,
						}),
					),
				);
			await fire("pointerdown", 0, 0);
			await fire("pointermove", 40, 0);
			await fire("pointermove", 80, 0);
			return {
				dragging: container
					.querySelector("[data-sidebar-destinations-area]")
					.hasAttribute("data-sidebar-dragging"),
				band: container.querySelector("[data-sidebar-drop-band]"),
				indicator: container.querySelector("[data-sidebar-drop-indicator]"),
			};
		},
	);
	assert.equal(read.dragging, false);
	assert.equal(read.band, null);
	assert.equal(read.indicator, null);
});

test("the list keeps its drag band, indicator hook and area attribute when icons are off", async () => {
	const read = await withNavigation(
		{ appearance: withDefaults(), layout: CUSTOM_LAYOUT(), features: FEATURES },
		(container) => ({
			area:
				container.querySelector("[data-sidebar-destinations-area]") !== null,
			rows: container.querySelectorAll("li[data-sidebar-row]").length,
			iconButtons: container.querySelectorAll(
				"[data-sidebar-destinations] .size-8",
			).length,
		}),
	);
	assert.equal(read.area, true);
	assert.ok(read.rows > 3);
	assert.equal(read.iconButtons, 0);
});

test("no row in the icon row's More popover can be dragged, and a click there still navigates", async () => {
	const layout = aidaInMoreLayout();
	/* jsdom has no hit test; the drop reads one while a drag is armed. */
	document.elementFromPoint = () => null;
	const read = await withNavigation(
		{ appearance: ICONS, layout, probe: true },
		async (container, { act }) => {
			await click(act, container.querySelector("[data-sidebar-more]"));
			const area = container.querySelector("[data-sidebar-destinations-area]");
			const row = (id) =>
				document.body.querySelector(`[data-sidebar-row="${id}"] button`);
			/* jsdom has no PointerEvent: a mouse event that carries the id a real
			   pointer always has (the window-level gesture doors read it). */
			const fire = (node, type, x, y) =>
				act(async () => {
					const event = new window.MouseEvent(type, {
						bubbles: true,
						cancelable: true,
						button: 0,
						clientX: x,
						clientY: y,
					});
					Object.defineProperty(event, "pointerId", { value: 1 });
					node.dispatchEvent(event);
				});
			const aida = row("aida");
			const out = { inPopover: aida !== null };
			await fire(aida, "pointerdown", 0, 0);
			await fire(aida, "pointermove", 20, 0);
			out.draggingMid = area.hasAttribute("data-sidebar-dragging");
			await fire(aida, "pointerup", 20, 0);
			await act(async () => {});
			out.draggingAfter = area.hasAttribute("data-sidebar-dragging");
			out.written = storedLayout;
			// A plain press and release on another popover row is still a navigation.
			const schedules = row("schedules");
			await fire(schedules, "pointerdown", 0, 0);
			await fire(schedules, "pointerup", 0, 0);
			await click(act, schedules);
			out.path = routerPath;
			return out;
		},
	);
	Reflect.deleteProperty(document, "elementFromPoint");
	assert.equal(read.inPopover, true, "Aida's row is drawn in the popover");
	assert.equal(read.draggingMid, false, "a 20px move arms no drag");
	assert.equal(read.draggingAfter, false);
	assert.deepEqual(read.written, layout, "no drop wrote a new layout");
	assert.equal(read.path, "/schedules", "the click navigates");
});

test("the More icon is the current page when the page lives inside More (icons only)", async () => {
	const more = (appearance) =>
		withNavigation(
			{ appearance, route: "/schedules", layout: aidaInMoreLayout() },
			(container) => {
				const button = container.querySelector("[data-sidebar-more]");
				return {
					current: button.getAttribute("aria-current"),
					folded: container.querySelector(
						'[data-sidebar-destinations] [data-tour-tag="nav-item-schedules"]',
					),
				};
			},
		);
	const inMore = await more(ICONS);
	assert.equal(inMore.current, "page");
	const elsewhere = await withNavigation(
		{ appearance: ICONS, route: "/agents", layout: aidaInMoreLayout() },
		(container) =>
			container
				.querySelector("[data-sidebar-more]")
				.getAttribute("aria-current"),
	);
	assert.equal(elsewhere, null, "no aria-current when the page is visible");
});

/*
 * THE ICON ROW'S DRAWING (design pass, PR 4). jsdom has no layout, so the
 * geometry the pass measured in the real Storybook is pinned by the classes that
 * make it: a scroll box with room for the badges, a ring inside the button, a
 * badge that stays inside the gap, and a shape (not only a fill) on the current
 * icon. Every class below is read off the real mount.
 */
const WHITESPACE = /\s+/;
const tokens = (node) => (node?.getAttribute("class") ?? "").split(WHITESPACE);
const CURRENT_BAR = [
	"after:absolute",
	"after:inset-x-3",
	"after:bottom-0",
	"after:h-0.5",
	"after:bg-accent",
];

test("the icon row's scroll box has room for the corner badges; the list's box is unchanged", async () => {
	const area = (appearance) =>
		withNavigation({ appearance, features: FEATURES }, (container) =>
			tokens(container.querySelector("[data-sidebar-destinations-area]")),
		);
	const icons = await area(ICONS);
	for (const token of ["-mx-1", "px-1", "py-1"]) {
		assert.ok(icons.includes(token), `icons box has ${token}`);
	}
	// It stays a scroller with its cap: only room was added.
	assert.ok(icons.includes("overflow-y-auto"));
	assert.ok(icons.includes("max-h-[50dvh]"));
	const list = await withNavigation(
		{ appearance: withDefaults(), features: FEATURES },
		(container) =>
			container
				.querySelector("[data-sidebar-destinations-area]")
				.getAttribute("class"),
	);
	assert.equal(
		list,
		"relative min-h-0 max-h-[50dvh] overflow-y-auto select-none",
		"the list's scroll box is today's, byte for byte",
	);
});

test("the icon row's focus ring is inside the button and its badge stays inside the 2px gap", async () => {
	const read = await withNavigation(
		{ appearance: ICONS, features: FEATURES },
		(container) => {
			const line = container.querySelector("[data-sidebar-destinations]");
			const buttons = [...line.querySelectorAll("button[data-tour-tag]")];
			return {
				gap: tokens(line),
				buttons: buttons.map((button) => tokens(button)),
				more: tokens(line.querySelector("[data-sidebar-more]")),
				badge: tokens(
					line
						.querySelector('[data-tour-tag="nav-item-aida"]')
						?.querySelector(".absolute.-top-1"),
				),
			};
		},
	);
	assert.ok(
		read.gap.includes("gap-0.5"),
		"the gap is the 2px the row fits 7 in",
	);
	for (const classes of [...read.buttons, read.more]) {
		assert.ok(
			classes.includes("focus-visible:-outline-offset-2"),
			"ring drawn inside",
		);
		assert.ok(
			!classes.includes("focus-visible:outline-offset-2"),
			"no outside ring left in the gap",
		);
	}
	assert.ok(read.badge.includes("-end-1"), "badge reaches 2px, not 4px");
	assert.ok(!read.badge.includes("-end-1.5"));
	// The strip's 4px reach is pinned by its golden (chat-sidebar-today-identity).
});

test("the current icon carries an accent bar as well as its fill; the list's current row does not", async () => {
	const read = await withNavigation(
		{ appearance: ICONS, route: "/agents", features: FEATURES },
		(container) => {
			const line = container.querySelector("[data-sidebar-destinations]");
			return [...line.querySelectorAll("button[data-tour-tag]")].map(
				(button) => ({
					current: button.getAttribute("aria-current") === "page",
					classes: tokens(button),
				}),
			);
		},
	);
	assert.equal(read.filter((icon) => icon.current).length, 1);
	for (const icon of read) {
		for (const token of CURRENT_BAR) {
			assert.equal(
				icon.classes.includes(token),
				icon.current,
				`${token} only on the current icon`,
			);
		}
	}
	// The More icon wears it too when the page is folded inside it.
	const more = await withNavigation(
		{ appearance: ICONS, route: "/schedules", layout: aidaInMoreLayout() },
		(container) => tokens(container.querySelector("[data-sidebar-more]")),
	);
	for (const token of CURRENT_BAR) assert.ok(more.includes(token), token);
	// List mode: no bar anywhere in the destinations.
	const list = await withNavigation(
		{ appearance: withDefaults(), route: "/agents", features: FEATURES },
		(container) =>
			container.querySelector("[data-sidebar-destinations]").outerHTML,
	);
	assert.ok(!list.includes("after:"), "no pseudo-element bar in the list");
});

after(() => {
	if (HOST_NAVIGATOR)
		Object.defineProperty(globalThis, "navigator", HOST_NAVIGATOR);
	else Reflect.deleteProperty(globalThis, "navigator");
});
