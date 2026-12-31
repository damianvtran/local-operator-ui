import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE DETACHED TEAM MARK, EXECUTED (operator, 2026-12-07).
 *
 * Editing a team's definition on the head device can leave a REMOTE session
 * running without its team. Core damianvtran/local-operator#5040 reports that on
 * the remote row's binding as `team_attached`: `false` = recorded but not in force
 * on the owner device, `true` = in force, ABSENT = not reported (older core or
 * owner, or no team). Never `null`; local rows never carry it.
 *
 * The property these cases exist for is the merge-order one: the core PR and this
 * one may land in either order, so a row whose key is ABSENT or `true` must render
 * EXACTLY what it rendered before the field existed. The bubble's markup is
 * therefore compared to a golden captured from origin/main (ad14a2ea5b) rather
 * than to itself, and the row's three channels (mark, flyout line, `sr-only`
 * clause) all hang off one clause that is `""` for every row `false` does not
 * describe.
 *
 * A HELD OR STORED ROW IS QUALIFIED (agent review round 1, MINOR-1): when the
 * owner is not answering (`link_down`, `reachable: false`) or the session is
 * not running (`live_state: ""`), the same line says "at last report", so a
 * cached flag never reads as a present-tense fact. The last cases mount the
 * SHIPPED `ChatSidebar` in jsdom (MINOR-3) - the harness is
 * `mark-all-read-control.test.mjs`'s - and read the three channels off the DOM
 * for each of those rows, with an attached and an unreported row as controls.
 */

// React DOM feature-detects at import time, so the document exists first.
const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chats",
});
/*
 * jsdom's own constructors are FORCED onto the global - Node 26 defines `Event`
 * and `CustomEvent` itself, and a React tree whose events are built from Node's
 * classes fails inside the commit phase. The recipe is
 * `typed-row-call-sites.test.mjs`'s, adopted by `mark-all-read-control.test.mjs`.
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
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/*
 * NO frame loop: floating-ui's `autoUpdate` keeps a frame pending while a
 * tooltip trigger is mounted, and a real loop would keep `node:test` from
 * exiting. Nothing here needs a frame to run (no toast is retired), so the
 * callbacks are dropped (`mark-all-read-control.test.mjs` states the rest).
 */
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
// jsdom implements no layout, so no scrolling and no resize observation.
DOM.window.Element.prototype.scrollIntoView = () => {};
globalThis.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};
DOM.window.matchMedia = (query) => ({
	media: query,
	matches: false,
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});
const values = new Map();
globalThis.localStorage = {
	getItem: (key) => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
	removeItem: (key) => values.delete(key),
};
/*
 * The transport below the store NEVER ANSWERS: the cases seed the store with the
 * federated rows themselves, and the list the sidebar requests on mount would
 * otherwise replace them with an empty local page. A pending promise holds no
 * handle, so it does not keep the process alive.
 */
globalThis.__desktop = () => new Promise(() => {});

const bundle = await build({
	stdin: {
		contents: [
			'export { TeamAvatarBubble } from "./src/renderer/src/features/chat/components/team-avatar-bubble";',
			'export { remoteTeamDetachedClause } from "./src/renderer/src/features/chat/chat-remote";',
			'export { sessionRows, toCatalogueRow } from "./src/renderer/src/features/mesh/mesh-types";',
			'export { renderToStaticMarkup } from "react-dom/server";',
			'export { createElement } from "react";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	alias: {
		"@renderer": "./src/renderer/src",
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty", ".svg": "text" },
	// One React for the component and the renderer, for the reason
	// `agent-picture-edit.test.mjs` states.
	external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
	tsconfig: "tsconfig.app.json",
});
const bundlePath = new URL(
	`./_team-attached-badge-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	TeamAvatarBubble,
	remoteTeamDetachedClause,
	sessionRows,
	toCatalogueRow,
	renderToStaticMarkup,
	createElement,
} = await import(bundlePath.href);
await unlink(bundlePath);

const render = (props) =>
	renderToStaticMarkup(createElement(TeamAvatarBubble, props));

/*
 * TODAY'S MARK, byte for byte, as origin/main (ad14a2ea5b) rendered it for this
 * team before `detached` existed. Captured by rendering main's own
 * `team-avatar-bubble.tsx` through this same build. If a deliberate change to the
 * bubble moves this string, re-capture it from that change's base: the point is
 * that THIS change moved nothing on an attached or unreported row.
 */
const TODAY =
	'<span data-team-bubble="true" data-team-slug="lopdev" tabindex="0" role="img" aria-label="Local Operator Development" class="inline-flex w-fit shrink-0 items-center gap-1 whitespace-nowrap [&amp;_svg]:pointer-events-none [&amp;_svg]:size-3 [&amp;_svg]:shrink-0 border-0 bg-elevated font-normal text-ink-dim text-meta-sm rounded-full min-h-4 min-w-4 justify-center px-1 py-0.5 leading-none tabular-nums" data-state="closed"><span class="relative flex size-8 shrink-0 overflow-hidden rounded-full h-4 w-fit"><span class="flex size-full items-center justify-center rounded-full h-full w-auto bg-transparent font-normal text-inherit text-meta-sm">LD</span></span></span>';
const TEAM = { name: "Local Operator Development", slug: "lopdev" };
/** The detached mark's description reference (a `useId` value, so matched). */
const DESCRIBED_BY = / aria-describedby="([^"]+)"/;

const remote = (binding, over = {}) => ({
	session_id: "aaaaaaaaaaaa",
	title: "Chat",
	updated_at: 1,
	locality: "remote",
	owner_device: "d_2a1c9f0e77f1",
	owner_device_name: "cloud-node-1",
	reachable: true,
	unreachable_reason: "",
	// A RUNNING session on an answering owner: the only row whose flag is current.
	live_state: "idle",
	...(binding === undefined ? {} : { binding }),
	...over,
});

test("absent and attached: the clause is empty, so the row draws today's mark", () => {
	assert.equal(
		remoteTeamDetachedClause(remote({ agent: null, team: "lopdev" })),
		"",
	);
	assert.equal(
		remoteTeamDetachedClause(
			remote({ agent: null, team: "lopdev", team_attached: true }),
		),
		"",
	);
	// What the sidebar hands the bubble on those rows.
	assert.equal(render({ ...TEAM, detached: "" }), TODAY);
	assert.equal(render(TEAM), TODAY, "no prop at all: origin/main's markup");
	assert.equal(render({ ...TEAM, detached: "   " }), TODAY);
});

test("detached: the clause names the owner device and the mark wears the glyph", () => {
	const line = remoteTeamDetachedClause(
		remote({ agent: null, team: "lopdev", team_attached: false }),
	);
	assert.equal(line, "team not attached on cloud-node-1");
	assert.equal(
		remoteTeamDetachedClause(
			remote(
				{ agent: null, team: "lopdev", team_attached: false },
				{ owner_device_name: "" },
			),
		),
		"team not attached on 9f0e77f1",
		"an unnamed owner falls back to the id's tail, the location clause's rule",
	);

	const html = render({ ...TEAM, detached: line });
	assert.notEqual(html, TODAY);
	assert.match(html, /data-team-detached=""/);
	assert.match(html, /<svg[^>]*lucide-unlink-2[^>]*aria-hidden="true"/);
	assert.match(html, /data-team-detached-glyph=""/);
	// The NAME stays the team's (the row's name-from-content takes this label, and
	// the row's `sr-only` clause already says the line once); the mark's own stop
	// is DESCRIBED by the line (MINOR-2), through a hidden node it names.
	assert.match(html, /aria-label="Local Operator Development"/);
	const describedBy = html.match(DESCRIBED_BY)?.[1];
	assert.ok(describedBy, "focusing the mark announces the detached state");
	assert.ok(
		html.includes(
			`<span id="${describedBy}" hidden="">team not attached on cloud-node-1</span>`,
		),
		"the description is the line, in a hidden node inside the mark",
	);
	assert.equal(html.split("not attached").length - 1, 1);
	// No colour of its own: the glyph inherits the plate's `ink-dim` on
	// `elevated`, the pair the "sidebar team monogram" contrast row measures.
	const glyph = html.slice(html.indexOf("<svg"));
	assert.doesNotMatch(glyph, /class="[^"]*\b(text|bg|border)-/);
	// Same face as today: everything before the glyph is the attached mark plus
	// the one data attribute.
	assert.equal(
		html
			.slice(0, html.indexOf("<svg"))
			.replace(' data-team-detached=""', "")
			.replace(DESCRIBED_BY, ""),
		TODAY.slice(0, TODAY.lastIndexOf("</span>")),
	);
});

test("the clause only speaks for a remote row with a team that reported false", () => {
	assert.equal(
		remoteTeamDetachedClause({
			...remote({ agent: null, team: "lopdev", team_attached: false }),
			locality: "local",
		}),
		"",
		"local rows never carry the key; a stray one cannot claim a device",
	);
	assert.equal(
		remoteTeamDetachedClause(
			remote({ agent: "coder", team: null, team_attached: false }),
		),
		"",
		"no team, nothing to be detached from",
	);
	assert.equal(remoteTeamDetachedClause(remote(undefined)), "");
});

test("the mesh normaliser carries team_attached only when the wire sent a boolean", () => {
	const wire = (binding) =>
		sessionRows({
			sessions: [
				{
					id: "s1",
					name: "Chat",
					mtime: 1,
					locality: "remote",
					owner_device: "d_2a1c9f0e77f1",
					owner_device_name: "cloud-node-1",
					binding,
				},
			],
		})[0].binding;
	assert.deepEqual(
		wire({ agent: null, team: "lopdev", team_attached: false }),
		{
			agent: null,
			team: "lopdev",
			team_attached: false,
		},
	);
	assert.deepEqual(wire({ agent: null, team: "lopdev", team_attached: true }), {
		agent: null,
		team: "lopdev",
		team_attached: true,
	});
	for (const absent of [undefined, null, "false", 0]) {
		const binding = wire({
			agent: null,
			team: "lopdev",
			...(absent === undefined ? {} : { team_attached: absent }),
		});
		assert.equal(
			Object.hasOwn(binding, "team_attached"),
			false,
			`${JSON.stringify(absent)} is not a report; the key stays absent`,
		);
	}
	const [row] = sessionRows({
		sessions: [
			{
				id: "s1",
				name: "Chat",
				locality: "remote",
				owner_device_name: "cloud-node-1",
				live_state: "idle",
				binding: { agent: null, team: "lopdev", team_attached: false },
			},
		],
	});
	const catalogue = toCatalogueRow(row);
	assert.equal(catalogue.binding.team_attached, false);
	assert.equal(
		remoteTeamDetachedClause(catalogue),
		"team not attached on cloud-node-1",
		"the federated row reaches the sidebar's clause intact",
	);
});

test("a held or stored row says the flag is from the last report", () => {
	const detached = { agent: null, team: "lopdev", team_attached: false };
	const LAST = "team not attached on cloud-node-1 at last report";
	assert.equal(
		remoteTeamDetachedClause(remote(detached)),
		"team not attached on cloud-node-1",
		"running on an answering owner: the present-tense line",
	);
	for (const live of ["busy", "attached", "wedged"]) {
		assert.equal(
			remoteTeamDetachedClause(remote(detached, { live_state: live })),
			"team not attached on cloud-node-1",
			`live_state ${live} is a running session`,
		);
	}
	for (const [why, over] of [
		["not running (live_state empty)", { live_state: "" }],
		["not running (live_state absent)", { live_state: undefined }],
		["owner unreachable", { reachable: false }],
		["link down (held across the outage)", { link_down: true }],
		["reach not attempted", { peer_reach: "not-attempted" }],
		["reach unknown", { peer_reach: "unknown" }],
	]) {
		assert.equal(remoteTeamDetachedClause(remote(detached, over)), LAST, why);
	}
	// Staleness never INVENTS a line: an attached or unreported row stays silent.
	for (const binding of [
		{ agent: null, team: "lopdev", team_attached: true },
		{ agent: null, team: "lopdev" },
	]) {
		assert.equal(
			remoteTeamDetachedClause(
				remote(binding, { live_state: "", reachable: false, link_down: true }),
			),
			"",
		);
	}
});

/* ------------------------------------------------- the mounted sidebar */

/*
 * The modules replaced wholesale: `mark-all-read-control.test.mjs`'s set, for the
 * same sidebar graph. The SIDEBAR, the canonical STORE, `TeamAvatarBubble`, the
 * Tooltip primitive, `t()` and the mesh normaliser are the shipped ones; what is
 * faked is the data of other surfaces and the transport below the store.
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
/** A module constant for `lint/performance/useTopLevelRegex`. */
const ANY_PATH = /.*/;
const DESKTOP_API = JSON.stringify(
	`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
);
const STUB_CONTENTS = {
	"@shared/api/local-operator/desktop-api": `export {DESKTOP_REFUSAL_PLACEHOLDER, DesktopControlError, UserFacingError, userFacingMessage, isRemoteReceiptDeferral, mediaError, discardHoverPrewarmedStream, discardPrewarmedStream, prewarmSessionStream, prewarmedSessionStreamId, subscribeDesktopStream} from ${DESKTOP_API}
export {DESKTOP_FOREGROUND_REQUIRED_CODE, DESKTOP_FOREGROUND_REQUIRED_MESSAGE} from ${JSON.stringify(
		`${process.cwd()}/src/shared/desktop-contract.ts`,
	)}
export const desktopResult = request => globalThis.__desktop(request);
export const desktopControlResponse = async () => new Response(JSON.stringify({ result: { agents: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
export const desktopMedia = async () => ({ status: 404, kind: "error", detail: "no media in this fixture" });
export const desktopRequest = async () => ({ status: 503, body: { error: { code: "fixture_offline", message: "cloud BFF not in this fixture" } } });`,
	"@shared/api/local-operator/desktop-hooks": `export {desktopFeatureEnabled, desktopFeatureState, desktopKeys} from ${JSON.stringify(
		`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-hooks.ts`,
	)}
export const useDesktopCapabilities = () => ({
	data: { desktop_available: true, features: { session_catalogue: 2 } },
	error: null,
	isLoading: false,
	refetch: async () => undefined,
});`,
	"@shared/api/local-operator/profile-hooks": `export const useProfiles = () => ({ data: [], error: null, isLoading: false, refetch: async () => undefined });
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
	"@shared/api/local-operator/backend-error":
		"export const compatibilityBannerShown = () => false;\nexport const retryDesktopQuery = () => false;\nexport const retryDesktopMutation = () => false;\nexport const backendLoadErrorMessage = (lead) => lead;",
	"react-router-dom":
		'import { createContext } from "react";\nexport const UNSAFE_NavigationContext = createContext(null);\nexport const useNavigate = () => () => undefined;\nexport const useLocation = () => ({ pathname: "/chat" });\nexport const Link = ({ children }) => children;',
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
export const discardPendingEchoes = () => undefined;
export const streamRetryDelayMs = () => 1000;`,
};

const sidebarBundle = await build({
	stdin: {
		contents: [
			'export { ChatSidebar } from "./src/renderer/src/features/chat/components/chat-sidebar";',
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { sessionRows, toCatalogueRow } from "./src/renderer/src/features/mesh/mesh-types";',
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
const sidebarPath = new URL(
	`./_team-attached-badge-sidebar-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(sidebarPath, sidebarBundle.outputFiles[0].text);
after(() => unlink(sidebarPath).catch(() => {}));
const sidebar = await import(sidebarPath.href);
const { createRoot } = await import("react-dom/client");

/**
 * One wire row per case, through the REAL `sessionRows` -> `toCatalogueRow`, so
 * what the store holds is what the federated read would put there. `link_down`
 * is not a wire field: `settlePeerCatalogue` projects it onto a held row, so it
 * is laid on the catalogue row the same way.
 */
const CASES = [
	{
		id: "a1a1a1a1a1a1",
		title: "Live detached",
		wire: { live_state: "idle", team_attached: false },
		line: "team not attached on cloud-node-1",
		mark: true,
	},
	{
		id: "b2b2b2b2b2b2",
		title: "Stored detached",
		wire: { live_state: "", team_attached: false },
		line: "team not attached on cloud-node-1 at last report",
		mark: true,
	},
	{
		id: "c3c3c3c3c3c3",
		title: "Unreachable detached",
		wire: { live_state: "idle", team_attached: false, reachable: false },
		line: "team not attached on cloud-node-1 at last report",
		mark: true,
	},
	{
		id: "d4d4d4d4d4d4",
		title: "Link down detached",
		wire: { live_state: "idle", team_attached: false },
		held: { link_down: true },
		line: "team not attached on cloud-node-1 at last report",
		// A link-down row draws no team mark (`hasPeerStatusText`); the flyout and
		// the accessible name still carry the line.
		mark: false,
	},
	{
		id: "e5e5e5e5e5e5",
		title: "Attached team",
		wire: { live_state: "idle", team_attached: true },
		line: "",
		mark: true,
	},
	{
		id: "f6f6f6f6f6f6",
		title: "Unreported team",
		wire: { live_state: "" },
		line: "",
		mark: true,
	},
];

const storeRows = () =>
	sidebar
		.sessionRows({
			sessions: CASES.map(({ id, title, wire }) => {
				const { team_attached, reachable, ...rest } = wire;
				return {
					id,
					name: title,
					mtime: 1_765_000_000,
					locality: "remote",
					owner_device: "d_2a1c9f0e77f1",
					owner_device_name: "cloud-node-1",
					reachable: reachable ?? true,
					unreachable_reason: "",
					...rest,
					binding: {
						agent: null,
						team: "lopdev",
						...(team_attached === undefined ? {} : { team_attached }),
					},
				};
			}),
		})
		.map((row) => {
			const held = CASES.find((entry) => entry.id === row.id)?.held ?? {};
			return { ...sidebar.toCatalogueRow(row), ...held };
		});

async function mountSidebar() {
	sidebar.useCanonicalSessionsStore.setState({
		sessions: storeRows(),
		loading: false,
		error: null,
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const queryClient = new sidebar.QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0 },
			mutations: { gcTime: 0 },
		},
	});
	await act(async () => {
		root.render(
			React.createElement(
				sidebar.QueryClientProvider,
				{ client: queryClient },
				React.createElement(sidebar.ChatSidebar, {
					selectedConversation: undefined,
					onSelectConversation: () => undefined,
					onStageDraft: () => undefined,
				}),
			),
		);
	});
	return async () => {
		await act(async () => root.unmount());
		queryClient.clear();
		container.remove();
	};
}

/**
 * Open the focus-driven tooltip on `trigger` and return the one whose text
 * includes `needle`, waiting for the EVENT rather than a fixed sleep (the
 * `flyoutLines` shape in `mark-all-read-control.test.mjs`, which records why).
 */
async function openTooltip(trigger, needle) {
	trigger.dispatchEvent(
		new DOM.window.FocusEvent("focusout", { bubbles: true }),
	);
	await new Promise((resolve) => setTimeout(resolve, 60));
	for (let attempt = 0; attempt < 40; attempt += 1) {
		await act(async () => {
			trigger.focus();
			trigger.dispatchEvent(
				new DOM.window.FocusEvent("focusin", { bubbles: true }),
			);
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		const tip = [...document.querySelectorAll('[role="tooltip"]')].find(
			(element) => element.textContent?.includes(needle),
		);
		if (tip) return tip;
	}
	return null;
}

test("the mounted sidebar draws the line on all three channels, qualified when stale", async () => {
	const unmount = await mountSidebar();
	try {
		for (const entry of CASES) {
			/*
			 * Found by its title rather than `[data-session-row]`: that wrapper is
			 * the row-menu box, and a remote row in this fixture renders the
			 * menu-less shape. Everything asserted lives inside the row's
			 * `<button>` (the trailing slot and the `sr-only` clauses do).
			 */
			const row = [...document.querySelectorAll("[data-chat-row]")].find(
				(candidate) => candidate.textContent?.startsWith(entry.title),
			);
			assert.ok(row, `${entry.title}: the row's button rendered`);
			const bubble = row.querySelector("[data-team-bubble]");
			const srOnly = [...row.querySelectorAll(".sr-only")].map(
				(span) => span.textContent,
			);
			const flyout = await openTooltip(row, entry.title);
			assert.ok(flyout, `${entry.title}: the row's flyout opened`);
			const lines = [...flyout.children].map((line) =>
				(line.textContent ?? "").trim(),
			);

			if (!entry.line) {
				// The controls: nothing new anywhere on the row.
				assert.equal(row.querySelector("[data-team-detached]"), null);
				assert.equal(row.querySelector("[data-team-detached-glyph]"), null);
				assert.ok(bubble, `${entry.title}: today's team mark is drawn`);
				assert.equal(bubble.hasAttribute("aria-describedby"), false);
				assert.doesNotMatch(row.textContent ?? "", /not attached/);
				assert.doesNotMatch(lines.join("\n"), /not attached/);
				continue;
			}

			// The `sr-only` clause, exactly once, after the list separator.
			assert.deepEqual(
				srOnly.filter((text) => text.includes("not attached")),
				[`, ${entry.line}`],
				`${entry.title}: the accessible name joins the line once`,
			);
			// The flyout's own line.
			assert.equal(
				lines.filter((line) => line.includes("not attached")).join("|"),
				entry.line,
				`${entry.title}: the flyout draws the line on its own row`,
			);
			// No element in the row LABELS itself with the line, so the row's
			// name-from-content cannot say it a second time.
			for (const labelled of row.querySelectorAll("[aria-label]")) {
				assert.doesNotMatch(
					labelled.getAttribute("aria-label"),
					/not attached/,
				);
			}

			if (!entry.mark) {
				assert.equal(bubble, null, `${entry.title}: no team mark is drawn`);
				continue;
			}
			assert.ok(bubble, `${entry.title}: the team mark is drawn`);
			assert.equal(bubble.hasAttribute("data-team-detached"), true);
			assert.ok(bubble.querySelector("[data-team-detached-glyph]"));
			assert.equal(bubble.getAttribute("aria-label"), "lopdev");
			const description = () =>
				document.getElementById(bubble.getAttribute("aria-describedby") ?? "")
					?.textContent;
			assert.equal(
				description(),
				entry.line,
				`${entry.title}: the mark's own stop is described by the state`,
			);
			// Focus opens the mark's tooltip, and Radix's trigger would then point
			// `aria-describedby` at its `aria-hidden` panel - a description of
			// nothing exactly on focus. The mark's own reference must survive.
			const tip = await openTooltip(bubble, entry.line);
			assert.ok(tip, `${entry.title}: the mark's tooltip opened`);
			assert.equal(
				description(),
				entry.line,
				`${entry.title}: still described by the line while the tip is open`,
			);
		}
	} finally {
		await unmount();
	}
});
