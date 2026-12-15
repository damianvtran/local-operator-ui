import assert from "node:assert/strict";
import { createRequire } from "node:module";
import Module from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

/*
 * Q1, round 2 of #1673: source -> search, not a search supplied a hand-built
 * palette row. The real usePaletteItems builds agent rows from useAgents' raw
 * catalogue, then the real searchPalette applies its scope/literal-name rule.
 * Previously the source threw the roster away under `tb`, so the pure search
 * test passed while the actual palette returned nothing.
 *
 * Only input boundaries (catalogue hooks, capabilities, stores and unrelated
 * surfaces) are fixtures. Neither the source assembly nor any search or row
 * builder is replaced. Two raw agents also prove this does not widen `tb` to
 * arbitrary roster matches: `helper` must stay out of `tb helper`.
 */
const inputs = {
	"@shared/i18n/use-locale": "export const useI18nLocale = () => 'en';",
	/* `chat-session-subagents` (on this graph through `chat-list-sections`)
	   joins its "1 subagent, 1 job" summary with the locale-aware `formatList`,
	   so the stub re-exports the REAL formatter rather than a hand-rolled join:
	   the fixture replaces only the barrel's renderer-side edges, never i18n
	   behaviour the palette row would actually paint. */
	"@shared/i18n": `export const currentLocale = () => "en"; export { t } from ${JSON.stringify(`${process.cwd()}/src/i18n/messages.ts`)}; export { formatList } from ${JSON.stringify(`${process.cwd()}/src/i18n/format.ts`)};`,
	"@shared/hooks/use-agents": `
const data = { total: 2, agents: [
 { id: "tb-helper", name: "tb-helper", tags: [] },
 { id: "helper", name: "helper", tags: [] },
] };
export const useAgents = () => ({ data });`,
	"@shared/api/local-operator/desktop-hooks": `
export const fixture = { bridge: true, search: false };
export const useDesktopCapabilities = () => ({ data: { features: {
 team_bridge_conversations: fixture.bridge ? 1 : 0, session_catalogue: 2,
 session_search: fixture.search ? 1 : 0, session_archive: 1,
} } });
export const desktopFeatureEnabled = (data, key, version = 1) => (data?.features?.[key] ?? 0) >= version;`,
	"@shared/api/local-operator/profile-hooks":
		"export const useTeams = () => ({ data: [] });",
	"./desktop-api": `
export const requests = [];
export const desktopResult = (request) => new Promise(resolve => requests.push({ request, resolve }));`,
	"@shared/hooks/use-connectivity-status":
		"export const useServerHealth = () => ({});",
	"@features/mesh/mesh-store":
		"export const useMeshMembership = () => 'unknown';",
	"@features/settings/components/settings-sidebar":
		"export const DEFAULT_SETTINGS_SECTIONS = [];",
	"@features/settings/backend-setting-copy":
		"export const presentSetting = (value) => value;",
	"@shared/store/canonical-sessions-store": `
export const state = { sessions: [], forgotten: {}, loading: false, drafts: {}, archiveFacts: {}, fetchSessions: () => {}, beginAnswer: () => 1, applySearchAnswer: () => {} };
export const useCanonicalSessionsStore = (select) => select(state);
useCanonicalSessionsStore.getState = () => state;
export const LEGACY_CATALOGUE_PAGE = 50;
export const panelSessionIdOfView = () => undefined;
export const unreadMarkKind = () => null;`,
	"@shared/store/ui-preferences-store": `
export const parseConversationRecents = () => [];
export const useUiPreferencesStore = (select) => select({ conversationRecents: [] });`,
	"./use-palette-team-bridge":
		"export const usePaletteTeamBridge = () => ({ destination: null, rows: [] });",
};
const ANY_MODULE = /.*/;
const bundle = await build({
	stdin: {
		contents: `
export { usePaletteItems } from './src/renderer/src/features/command-palette/use-palette-sources';
export { searchPalette } from './src/renderer/src/features/command-palette/palette-search';
export { fixture } from '@shared/api/local-operator/desktop-hooks';
export { state } from '@shared/store/canonical-sessions-store';
export { requests } from './desktop-api';
export { CHAT_SEARCH_DEBOUNCE_MS, chatSearchKey } from '@shared/api/local-operator/session-search';
export { QueryClient, QueryClientProvider } from '@tanstack/react-query';`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	packages: "external",
	write: false,
	tsconfig: "tsconfig.app.json",
	plugins: [
		{
			name: "source-input-boundaries",
			setup(b) {
				b.onResolve({ filter: ANY_MODULE }, ({ path }) =>
					Object.hasOwn(inputs, path)
						? { path, namespace: "source-input" }
						: undefined,
				);
				b.onLoad(
					{ filter: ANY_MODULE, namespace: "source-input" },
					({ path }) => ({
						contents: inputs[path],
						loader: "js",
						resolveDir: process.cwd(),
					}),
				);
			},
		},
	],
});
const compiled = new Module(
	`${process.cwd()}/scripts/_palette-source-runtime.cjs`,
);
compiled.filename = `${process.cwd()}/scripts/_palette-source-runtime.cjs`;
compiled.paths = createRequire(import.meta.url).resolve.paths("react");
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const {
	usePaletteItems,
	searchPalette,
	fixture,
	state,
	requests,
	CHAT_SEARCH_DEBOUNCE_MS,
	chatSearchKey,
	QueryClient,
	QueryClientProvider,
} = compiled.exports;

function mountPalette(t) {
	const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", {
		url: "http://localhost/",
	});
	const previous = { window: globalThis.window, document: globalThis.document };
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(document.getElementById("root"));
	let result;
	function Probe({ query, sort, open }) {
		const sources = usePaletteItems({
			open,
			query,
			isOnChatPage: false,
			hasConversation: false,
			isCanvasOpen: false,
		});
		result = {
			sources,
			search: searchPalette({
				items: sources.items,
				raw: query,
				sort,
				bridgeScope: sources.bridgeScope,
				chatsAwaiting: sources.chats.awaiting,
			}),
		};
		return null;
	}
	t.after(async () => {
		await act(async () => root.unmount());
		client.clear();
		requests.length = 0;
		Object.assign(fixture, { search: false, bridge: true });
		Object.assign(state, { sessions: [], forgotten: {}, archiveFacts: {} });
		dom.window.close();
		Object.assign(globalThis, previous);
	});
	const render = async (query, sort = "best", open = true) => {
		await act(async () =>
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(Probe, { query, sort, open }),
				),
			),
		);
		return result;
	};
	return { render, client };
}

test("Q1: real source hook plus search finds tb-helper with bridge capability on and off", async (t) => {
	const { render } = mountPalette(t);
	for (const enabled of [true, false]) {
		fixture.bridge = enabled;
		const result = await render("tb helper");
		assert.equal(result.sources.bridgeScope, enabled);
		assert.equal(result.search.scope, enabled ? "bridge" : null);
		assert.ok(
			result.sources.items.some((item) => item.id === "agent-chat-tb-helper"),
			`capability ${enabled}: source retained the raw roster's tb-helper`,
		);
		const ids = result.search.sections.flatMap((section) =>
			section.items.map(({ item }) => item.id),
		);
		assert.ok(
			ids.includes("agent-chat-tb-helper"),
			`capability ${enabled}: chat row found`,
		);
		assert.ok(
			ids.includes("agent-settings-tb-helper"),
			`capability ${enabled}: settings row found`,
		);
		assert.ok(
			!ids.includes("agent-chat-helper"),
			"an agent sharing only the scoped term stays out",
		);
	}
});

const ids = (result) =>
	result.search.sections.flatMap((section) =>
		section.items.map(({ item }) => item.target.sessionId),
	);

test("# uses local titles and exact cached answers immediately, then the store's order, not request timing", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	fixture.search = true;
	state.sessions = [
		{ session_id: "new", title: "Incident control notes", updated_at: 900 },
		{ session_id: "name", title: "Icon", updated_at: 50 },
		{ session_id: "word", title: "App icon variants", updated_at: 40 },
		{ session_id: "arch", title: "Icon archive", archived: true },
		{ session_id: "deleted", title: "Icon removed" },
	];
	state.forgotten = { deleted: 1 };
	state.archiveFacts = { stale: { archived: true, answered: true } };
	const { render, client } = mountPalette(t);
	const hit = (id, rank, mtime) => ({
		id,
		name: "Notes",
		mtime,
		rank,
		body_match: true,
	});
	const answer = {
		query: "icon",
		sessions: [
			hit("deep", 3, 10),
			hit("topic", 2, 90),
			hit("new", 2, 900),
			hit("deleted", 2, 40),
			hit("stale", 2, 50),
			{ ...hit("remote-archive", 2, 30), archived: true },
		],
	};
	client.setQueryData(chatSearchKey("icon", true), {
		query: "icon",
		sessions: [hit("wrong-scope", 2, 1)],
	});
	await render("#");
	await render("#i");
	await render("#ic");
	const waiting = await render("#icon");
	assert.equal(waiting.sources.chats.awaiting, true);
	assert.deepEqual(ids(waiting), ["name", "word"]);
	assert.equal(requests.length, 0);
	await act(async () => t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS));
	assert.deepEqual(
		requests.map(({ request }) => request.q),
		["icon"],
	);
	await render("#icons");
	await act(async () => requests[0].resolve(answer));
	const plural = await render("#icons");
	assert.equal(plural.sources.chats.awaiting, true);
	assert.deepEqual(
		ids(plural),
		["name", "word"],
		"the late singular answer cannot fill the plural list",
	);
	await act(async () => t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS));
	assert.deepEqual(
		requests.map(({ request }) => request.q),
		["icon", "icons"],
	);
	const cached = await render("#icon");
	assert.equal(cached.sources.chats.awaiting, false);
	assert.deepEqual(ids(cached), ["name", "word", "deep", "topic", "new"]);
	assert.deepEqual(ids(await render("#icon", "recent")), [
		"new",
		"topic",
		"name",
		"word",
		"deep",
	]);
	await act(async () =>
		requests[1].resolve({ query: "icons", sessions: [hit("late", 2, 5)] }),
	);
	await act(async () => t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS));
	assert.deepEqual(ids(await render("#icon")), ids(cached));
	assert.equal(requests.length, 2);
});

// Exercise the join AND the palette's Best order: seven guesses for “New”
// used to push the only body hit out of the six unscoped Chats slots entirely.
for (const [raw, local] of [
	["news", []],
	["#news", []],
	["#ios", []],
	["#icons", ["icon"]],
	["#grid icons", ["icon"]],
]) {
	test(`${raw}: only clear title matches lead the conversation result`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		fixture.search = true;
		state.sessions = [
			...Array.from({ length: 7 }, (_, index) => ({
				session_id: `new-${index}`,
				title: `New feature ${index}`,
				updated_at: index + 1,
			})),
			{ session_id: "io", title: "Async IO", updated_at: 8 },
			{ session_id: "icon", title: "App icon grid", updated_at: 9 },
			{ session_id: "body", title: "Weekly briefing", updated_at: 10 },
		];
		const { render } = mountPalette(t);
		const chatIds = (result) =>
			result.search.sections
				.filter(({ group }) => group === "chats")
				.flatMap(({ items }) => items.map(({ item }) => item.target.sessionId));
		await render("#");
		const waiting = await render(raw);
		assert.equal(requests.length, 0);
		await act(async () => t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS));
		const query = raw.startsWith("#") ? raw.slice(1) : raw;
		assert.deepEqual(
			requests.map(({ request }) => request.q),
			[query],
		);
		await act(async () =>
			requests[0].resolve({
				query,
				sessions: [
					{
						id: "body",
						name: "Weekly briefing",
						mtime: 10,
						rank: 2,
						body_match: true,
					},
				],
			}),
		);
		assert.deepEqual(chatIds(await render(raw)), [...local, "body"]);
		assert.deepEqual(chatIds(waiting), local);
	});
}

test("a miss is checked once on reopen, not polled, and can't unblock the # fallback during refresh", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	fixture.search = true;
	const { render } = mountPalette(t);
	await render("#lag");
	assert.equal(requests.length, 1);
	await act(async () => requests[0].resolve({ query: "lag", sessions: [] }));
	await act(async () => t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS));
	assert.equal((await render("#lag")).sources.chats.awaiting, false);
	assert.equal(requests.length, 1);
	await render("#lag", "best", false);
	assert.equal((await render("#lag")).sources.chats.awaiting, true);
	assert.equal(requests.length, 2);
	await act(async () =>
		requests[1].resolve({
			query: "lag",
			sessions: [
				{
					id: "indexed",
					name: "Deployment",
					rank: 2,
					body_match: true,
					mtime: 22,
				},
			],
		}),
	);
	assert.deepEqual(ids(await render("#lag")), ["indexed"]);
	assert.equal(requests.length, 2);
});
