import assert from "node:assert/strict";
import { createRequire } from "node:module";
import Module from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

/*
 * Superseded conversation searches must cancel their in-flight `desktopResult`
 * request rather than piling up HTTP scans on the backend, and cancelling a
 * keystroke must never surface `isError` or apply an aborted answer to the
 * canonical sessions store. Both `useChatSearch` and the palette's real
 * `usePaletteItems` (`chats.awaiting`) are exercised against a `desktopResult`
 * double that honours `options.signal` the way `desktop-api.ts` does.
 */
const inputs = {
	"@shared/i18n/use-locale": "export const useI18nLocale = () => 'en';",
	"@shared/i18n": `export const currentLocale = () => "en"; export { t } from ${JSON.stringify(`${process.cwd()}/src/i18n/messages.ts`)}; export { formatList } from ${JSON.stringify(`${process.cwd()}/src/i18n/format.ts`)};`,
	"@shared/hooks/use-agents": `
export const useAgents = () => ({ data: { total: 0, agents: [] } });`,
	"@shared/api/local-operator/desktop-hooks": `
export const fixture = { search: true };
export const useDesktopCapabilities = () => ({ data: { features: {
 session_search: fixture.search ? 1 : 0,
} } });
export const desktopFeatureEnabled = (data, key, version = 1) => (data?.features?.[key] ?? 0) >= version;`,
	"@shared/api/local-operator/profile-hooks":
		"export const useTeams = () => ({ data: [] });",
	"./desktop-api": `
export const requests = [];
export const isDesktopAbortError = (error) => Boolean(error && typeof error === "object" && error.name === "AbortError");
const abortError = () => { const error = new Error("aborted"); error.name = "AbortError"; return error; };
export const desktopResult = (request, options) => new Promise((resolve, reject) => {
	const signal = options?.signal;
	const entry = {
		request,
		options,
		signal,
		aborted: false,
		resolve: (value) => resolve(value),
		reject: (error) => reject(error),
	};
	requests.push(entry);
	if (signal) {
		const onAbort = () => { entry.aborted = true; reject(abortError()); };
		if (signal.aborted) { onAbort(); return; }
		signal.addEventListener("abort", onAbort, { once: true });
	}
});`,
	"@shared/hooks/use-connectivity-status":
		"export const useServerHealth = () => ({});",
	"@features/mesh/mesh-store":
		"export const useMeshMembership = () => 'unknown';",
	"@features/settings/components/settings-sidebar":
		"export const DEFAULT_SETTINGS_SECTIONS = [];",
	"@features/settings/backend-setting-copy":
		"export const presentSetting = (value) => value;",
	"@shared/store/canonical-sessions-store": `
export const answerLog = [];
export const state = { sessions: [], forgotten: {}, loading: false, drafts: {}, archiveFacts: {}, fetchSessions: () => {} };
let answerSeq = 0;
state.beginAnswer = () => ++answerSeq;
state.applySearchAnswer = (seq, sessions) => { answerLog.push({ seq, sessions }); };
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
export { useChatSearch, CHAT_SEARCH_DEBOUNCE_MS, chatSearchKey } from './src/renderer/src/shared/api/local-operator/session-search';
export { usePaletteItems } from './src/renderer/src/features/command-palette/use-palette-sources';
export { requests } from './desktop-api';
export { answerLog, state } from '@shared/store/canonical-sessions-store';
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
			name: "search-input-boundaries",
			setup(b) {
				b.onResolve({ filter: ANY_MODULE }, ({ path }) =>
					Object.hasOwn(inputs, path)
						? { path, namespace: "search-input" }
						: undefined,
				);
				b.onLoad(
					{ filter: ANY_MODULE, namespace: "search-input" },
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
	`${process.cwd()}/scripts/_session-search-cancel-runtime.cjs`,
);
compiled.filename = `${process.cwd()}/scripts/_session-search-cancel-runtime.cjs`;
compiled.paths = createRequire(import.meta.url).resolve.paths("react");
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const {
	useChatSearch,
	usePaletteItems,
	CHAT_SEARCH_DEBOUNCE_MS,
	chatSearchKey,
	requests,
	answerLog,
	state,
	QueryClient,
	QueryClientProvider,
} = compiled.exports;

// TanStack's notifyManager schedules observer notifications via setTimeout(..., 0),
// so a flush under mocked timers must tick 0 ms (without advancing debounce) too.
const makeFlush = (t) => async () => {
	for (let i = 0; i < 4; i++) {
		t.mock.timers.tick(0);
		await Promise.resolve();
	}
};

const isAbortSignal = (value) =>
	value !== null &&
	typeof value === "object" &&
	typeof value.aborted === "boolean" &&
	typeof value.addEventListener === "function";

function mountHarness(t, useProbe) {
	const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", {
		url: "http://localhost/",
	});
	const previous = {
		window: globalThis.window,
		document: globalThis.document,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const root = createRoot(document.getElementById("root"));
	let mounted = true;
	let current;
	function Probe(props) {
		current = useProbe(props, client);
		return null;
	}
	const flush = makeFlush(t);
	const unmount = async () => {
		if (!mounted) return;
		mounted = false;
		await act(async () => {
			root.unmount();
			await flush();
		});
	};
	t.after(async () => {
		await unmount();
		client.clear();
		requests.length = 0;
		answerLog.length = 0;
		Object.assign(state, { sessions: [], forgotten: {}, archiveFacts: {} });
		dom.window.close();
		Object.assign(globalThis, previous);
	});
	const render = async (props) => {
		await act(async () => {
			root.render(
				React.createElement(
					QueryClientProvider,
					{ client },
					React.createElement(Probe, props),
				),
			);
			await flush();
		});
		return current;
	};
	return { render, unmount, client, flush, getCurrent: () => current };
}

const hit = (id, mtime = 10) => ({
	id,
	name: `Session ${id}`,
	mtime,
	rank: 2,
	body_match: true,
});

test("a delayed search cannot publish old Cloud clocks across a switch or revocation before re-render", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const harness = mountHarness(t, () => useChatSearch("clock", true));
	const auth = (owner, generation) =>
		Object.assign(state, {
			cloudCatalogueOwner: owner,
			cloudCatalogueEnabled: !!owner,
			cloudAccessGeneration: generation,
		});
	t.after(() => {
		for (const key of [
			"cloudCatalogueOwner",
			"cloudCatalogueEnabled",
			"cloudAccessGeneration",
		])
			Reflect.deleteProperty(state, key);
	});
	for (const [i, next] of ["b", null, "a"].entries()) {
		auth("a", 10 + i * 2);
		await harness.render({});
		const pending = requests.at(-1);
		auth(next, 11 + i * 2);
		await act(async () => {
			pending.resolve({
				query: "clock",
				sessions: [
					hit("here"),
					{
						...hit("cloud:same"),
						created_at: 1700000000,
						conversation_activity_at: "2026-12-31T12:00:00Z",
					},
				],
			});
			await harness.flush();
		});
		assert.deepEqual(answerLog.at(-1).sessions, [hit("here")]);
		assert.deepEqual(
			harness.client.getQueryData(
				chatSearchKey("clock", false, JSON.stringify([10 + i * 2, "a"])),
			).sessions,
			[hit("here")],
		);
	}
});

test("mixed search retains local hits but never reuses another account's Cloud matches", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const harness = mountHarness(t, () => useChatSearch("same", true));
	t.after(() => {
		Reflect.deleteProperty(state, "cloudCatalogueEnabled");
		Reflect.deleteProperty(state, "cloudCatalogueOwner");
		Reflect.deleteProperty(state, "cloudAccessGeneration");
	});
	for (const [generation, owner] of ["a", "b", null, "b"].entries()) {
		Object.assign(state, {
			cloudCatalogueOwner: owner,
			cloudAccessGeneration: generation,
			cloudCatalogueEnabled: !!owner,
		});
		const empty = await harness.render({});
		assert.equal(empty.data, undefined);
		await act(async () => {
			requests.at(-1).resolve({
				query: "same",
				sessions: [hit("device"), hit(`cloud:${owner}`)],
			});
			await harness.flush();
		});
		const expected = owner ? ["device", `cloud:${owner}`] : ["device"];
		assert.deepEqual(
			harness.getCurrent().data.sessions.map((row) => row.id),
			expected,
		);
		assert.deepEqual(
			answerLog.at(-1).sessions.map((row) => row.id),
			expected,
		);
	}
});

test("useChatSearch forwards an AbortSignal and aborts the superseded query on query-key change without isError", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const isErrorRenders = [];
	const harness = mountHarness(t, ({ query, enabled }) => {
		const search = useChatSearch(query, enabled);
		isErrorRenders.push(search.isError);
		return search;
	});

	const { flush } = harness;
	const first = await harness.render({ query: "m", enabled: true });
	assert.equal(requests.length, 1);
	assert.equal(requests[0].request.op, "sessions.search");
	assert.equal(requests[0].request.q, "m");
	assert.equal(first.isError, false);
	assert.ok(isAbortSignal(requests[0].signal));
	assert.equal(requests[0].signal.aborted, false);

	// Inside the debounce window the query key has not moved yet and nothing errors.
	const duringDebounce = await harness.render({ query: "mf", enabled: true });
	assert.equal(requests.length, 1);
	assert.equal(duringDebounce.isError, false);
	assert.equal(duringDebounce.data?.query ?? "m", "m");

	await act(async () => {
		t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS);
		await flush();
	});

	assert.equal(requests.length, 2);
	assert.equal(requests[1].request.q, "mf");
	assert.equal(requests[0].signal.aborted, true);
	assert.equal(requests[0].aborted, true);
	assert.equal(requests[1].signal.aborted, false);
	assert.equal(harness.getCurrent().isError, false);
	assert.equal(
		answerLog.length,
		0,
		"an aborted request must never reach applySearchAnswer",
	);

	const answer = { query: "mf", sessions: [hit("mf-1")] };
	await act(async () => {
		requests[1].resolve(answer);
		await flush();
	});
	assert.equal(harness.getCurrent().isError, false);
	assert.equal(harness.getCurrent().data?.query, "mf");
	assert.deepEqual(answerLog, [
		{ seq: answerLog[0].seq, sessions: answer.sessions },
	]);
	assert.equal(isErrorRenders.includes(true), false);
});

test("unmounting useChatSearch aborts its in-flight signal and never applies the aborted answer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const harness = mountHarness(t, ({ query, enabled }) =>
		useChatSearch(query, enabled),
	);
	const initial = await harness.render({ query: "alpha", enabled: true });
	assert.equal(initial.isError, false);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].signal.aborted, false);

	await harness.unmount();
	await act(async () => harness.flush());

	assert.equal(requests[0].signal.aborted, true);
	assert.equal(requests[0].aborted, true);
	assert.equal(answerLog.length, 0);
});

test("rapid m -> mf -> mfa keeps palette awaiting true, cancels superseded requests, and applies only the latest answer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	state.sessions = [
		{ session_id: "s-m", title: "M note", updated_at: 10 },
		{ session_id: "s-mf", title: "MF note", updated_at: 20 },
		{ session_id: "s-mfa", title: "MFA setup", updated_at: 30 },
	];
	const harness = mountHarness(t, ({ query, open }, client) => {
		const sources = usePaletteItems({
			open,
			query,
			isOnChatPage: false,
			hasConversation: false,
			isCanvasOpen: false,
		});
		const cacheHasError = client
			.getQueryCache()
			.getAll()
			.some((entry) => entry.state.status === "error");
		return { sources, cacheHasError };
	});

	const steps = ["m", "mf", "mfa"];
	let snapshot = await harness.render({ query: steps[0], open: true });
	assert.equal(snapshot.sources.chats.awaiting, true);
	assert.equal(snapshot.cacheHasError, false);
	assert.equal(requests.length, 1);

	for (const next of steps.slice(1)) {
		// Inside the 150 ms debounce window terms already changed, so a still-valid
		// previous answer must NOT be treated as current and awaiting stays true.
		snapshot = await harness.render({ query: next, open: true });
		assert.equal(snapshot.sources.chats.awaiting, true);
		assert.equal(snapshot.cacheHasError, false);

		await act(async () => {
			t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS);
			await harness.flush();
		});
		snapshot = harness.getCurrent();
		assert.equal(snapshot.sources.chats.awaiting, true);
		assert.equal(snapshot.cacheHasError, false);
	}

	assert.deepEqual(
		requests.map((entry) => entry.request.q),
		["m", "mf", "mfa"],
	);
	assert.equal(requests[0].signal.aborted, true);
	assert.equal(requests[1].signal.aborted, true);
	assert.equal(requests[2].signal.aborted, false);
	assert.equal(requests[0].aborted, true);
	assert.equal(requests[1].aborted, true);

	// Settling already-aborted promises late cannot overwrite cache or store facts.
	await act(async () => {
		requests[0].resolve({ query: "m", sessions: [hit("s-m")] });
		requests[1].resolve({ query: "mf", sessions: [hit("s-mf")] });
		await harness.flush();
	});
	assert.equal(harness.getCurrent().sources.chats.awaiting, true);
	assert.equal(answerLog.length, 0);

	await act(async () => {
		requests[2].resolve({
			query: "mfa",
			sessions: [hit("s-mfa")],
		});
		await harness.flush();
	});

	snapshot = harness.getCurrent();
	assert.equal(snapshot.cacheHasError, false);
	assert.equal(snapshot.sources.chats.awaiting, false);
	assert.equal(harness.client.getQueryData(chatSearchKey("mfa"))?.query, "mfa");
	assert.equal(answerLog.length, 1);
	assert.deepEqual(
		answerLog[0].sessions.map((s) => s.id),
		["s-mfa"],
	);
	assert.notEqual(
		harness.client.getQueryState(chatSearchKey("m"))?.status,
		"error",
	);
	assert.notEqual(
		harness.client.getQueryState(chatSearchKey("mf"))?.status,
		"error",
	);
});

test("backspacing to a fresh cached answer aborts the in-flight replacement and does not re-ask the network", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const harness = mountHarness(t, ({ query, enabled }) =>
		useChatSearch(query, enabled),
	);

	await harness.render({ query: "mfa", enabled: true });
	assert.equal(requests.length, 1);
	await act(async () => {
		requests[0].resolve({ query: "mfa", sessions: [hit("s-mfa")] });
		await harness.flush();
	});
	assert.equal(harness.getCurrent().data?.query, "mfa");

	await harness.render({ query: "mf", enabled: true });
	await act(async () => {
		t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS);
		await harness.flush();
	});
	assert.equal(requests.length, 2);
	assert.equal(requests[1].request.q, "mf");
	assert.equal(requests[1].signal.aborted, false);

	// The cache shortcut keys "mfa" immediately, moving the observer off "mf".
	await harness.render({ query: "mfa", enabled: true });
	assert.equal(requests[1].signal.aborted, true);
	assert.equal(requests[1].aborted, true);
	assert.equal(harness.getCurrent().isError, false);

	await act(async () => {
		t.mock.timers.tick(CHAT_SEARCH_DEBOUNCE_MS);
		await harness.flush();
	});
	assert.equal(requests.length, 2, "fresh cached answer is not re-fetched");
	assert.equal(harness.getCurrent().isError, false);
	assert.equal(harness.getCurrent().data?.query, "mfa");
	assert.equal(answerLog.length, 1);
});
