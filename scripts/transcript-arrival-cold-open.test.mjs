/**
 * Arrival is a live-tail event, never a history landing (PR #1872 agent review
 * round 2, R2-1).
 *
 * Every pane starts with no session id, and the transcript keeps the null
 * pane's key when it learns its first stated id (Q1, `foldIdentityFor`) so a
 * new chat's echo keeps its node. The arrival ledger is keyed the same way, so
 * without a re-seed at that learn, a cold open of a conversation that is
 * mid-turn - whose first snapshot lands the id and the whole history in one
 * commit - classed every history row as arriving and every user row rose.
 *
 * WHAT IS REAL: the whole `CanonicalTranscript` over reducer-built records; the
 * harness is `agent-turn-head-dom.test.mjs`'s.
 */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { Profiler, createElement as h } from "react";
import {
	ASK_SESSION_IDS,
	askFixture,
	sessionFrontendReplace,
	sessionSnapshot,
} from "./asks-app-fixture.mjs";

const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const originals = new Map();
const rafQueue = [];
const shims = {
	window,
	document: window.document,
	HTMLElement: window.HTMLElement,
	Node: window.Node,
	Element: window.Element,
	// The child scope enables checkpoint lookup. All fixture IDs are selector-safe.
	CSS: globalThis.CSS ?? { escape: String },
	SVGElement: window.SVGElement,
	MouseEvent: window.MouseEvent,
	KeyboardEvent: window.KeyboardEvent,
	FocusEvent: window.FocusEvent,
	Event: window.Event,
	CustomEvent: window.CustomEvent,
	localStorage: window.localStorage,
	navigator: window.navigator,
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback) => {
		rafQueue.push(callback);
		return rafQueue.length;
	},
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	MutationObserver: window.MutationObserver,
	NodeFilter: window.NodeFilter,
	HTMLInputElement: window.HTMLInputElement,
	HTMLTextAreaElement: window.HTMLTextAreaElement,
	HTMLButtonElement: window.HTMLButtonElement,
	InputEvent: window.InputEvent,
	sessionStorage: window.sessionStorage,
	IntersectionObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
	},
	matchMedia: (query) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		dispatchEvent: () => false,
	}),
};
for (const [key, value] of Object.entries(shims)) {
	originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async (channel) =>
			channel === "get-platform-info"
				? { platform: "darwin" }
				: { canceled: true, filePaths: [] },
	},
};
// ChatPage probes canvas support at import; JSDOM has no drawing surface.
window.HTMLCanvasElement.prototype.getContext = () => null;
window.matchMedia ??= shims.matchMedia;
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;
window.Element.prototype.scrollIntoView = function scrollIntoView() {};
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
after(() => {
	bootstrapDOM.window.close();
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else delete globalThis[key];
	}
});

const bundle = await build({
	stdin: {
		contents: [
			'export { applyEvent, applyHistoryPage, EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";',
			'export { paintPendingSend, useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";',
			'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";',
			'export { LinkToolkit } from "./src/renderer/src/features/chat/canonical/link-toolkit";',
			'export { SideConversationPane } from "./src/renderer/src/features/chat/components/canvas/side-conversation-pane";',
			'export { rightCanvasTabLabel } from "./src/renderer/src/features/chat/components/canvas/right-canvas-tab-strip";',
			'export { ChatPage } from "./src/renderer/src/features/chat/components/chat-page";',
			'export { draftPreviewKey } from "./src/renderer/src/features/chat/draft-selection";',
			'export { sendSideMessage, useFailedSideSends } from "./src/renderer/src/features/chat/side-conversations";',
			'export { dispatchInterruptOnEscape } from "./src/renderer/src/features/chat/hooks/use-interrupt-on-escape";',
			'export { FILES_CANVAS_TAB, registerRightCanvasOpenHandler } from "./src/renderer/src/shared/store/canvas-store";',
			'export { useSlashDispatch } from "./src/renderer/src/features/chat/components/slash-dispatch";',
			'export { isDictationActive } from "./src/renderer/src/shared/hooks/use-speech-to-text-manager";',
			'export { desktopKeys } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";',
			'export { MessageInput } from "./src/renderer/src/shared/components/composer";',
			'export { composerField, focusComposer } from "./src/renderer/src/features/chat/composer-field";',
			'export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";',
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";',
			'export { useUiPreferencesStore } from "./src/renderer/src/shared/store/ui-preferences-store";',
			'export { useCanvasStore } from "./src/renderer/src/shared/store/canvas-store";',
			'export { MemoryRouter, Route, Routes, useLocation, useNavigate, useRoutes } from "react-router-dom";',
			'export { useBrowserProjection } from "@features/browser/hooks/use-browser-chrome";',
			'export { setDiscoveredBackendUrl } from "@shared/config/api-config";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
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
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});
const bundlePath = new URL(
	`./_transcript-arrival-cold-open-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	applyEvent,
	applyHistoryPage,
	EMPTY_TRANSCRIPT,
	CanonicalTranscript,
	LinkToolkit,
	SideConversationPane,
	rightCanvasTabLabel,
	ChatPage,
	draftPreviewKey,
	useFailedSideSends,
	Route,
	Routes,
	MessageInput,
	composerField,
	focusComposer,
	useConversationInputStore,
	useCanonicalSessionsStore,
	useUiPreferencesStore,
	useCanvasStore,
	useSlashDispatch,
	isDictationActive,
	sendSideMessage,
	dispatchInterruptOnEscape,
	FILES_CANVAS_TAB,
	registerRightCanvasOpenHandler,
	desktopKeys,
	MemoryRouter,
	useLocation,
	useNavigate,
	useRoutes,
	useBrowserProjection,
	setDiscoveredBackendUrl,
	paintPendingSend,
	useCanonicalSessionStream,
} = await import(bundlePath.href).finally(() => unlink(bundlePath));

/* ------------------------------- fixtures ------------------------------- */

const TS = 1_792_000_000;
let sequence = 0;
const entry = (payload) => {
	sequence += 1;
	return {
		id: `entry-${sequence}`,
		ts: TS + sequence,
		type: "message",
		payload,
	};
};
const user = (text) =>
	entry({ kind: "message", role: "user", content: [{ text }] });
const answer = (text) =>
	entry({
		kind: "message",
		role: "assistant",
		content: [{ text }],
		stop_reason: "stop",
	});
const recordsOf = (entries) =>
	applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries,
		has_more: false,
		cursor_missing: false,
	}).records;
const transcriptOf = (list) => ({
	records: list,
	index: new Map(list.map((record, position) => [record.id, position])),
	generation: 1,
	oldestId: null,
	hasMore: false,
	argsByCall: new Map(),
	viewEpoch: 0,
});
const FRONTEND = { session_id: "abc123def456", cwd: "/tmp", epoch: 1 };
// `waiting: true` is `canonical.turnAlive`: the turn is live, so the pane is.
const props = (frontend, list) => ({
	frontend,
	attachmentScope: undefined,
	transcript: transcriptOf(list),
	openFrame: undefined,
	gate: null,
	waiting: true,
	loadingOlder: false,
	onLoadOlder: async () => true,
	containerRef: { current: null },
	isSmallView: false,
	status: "live",
	failure: null,
	awaitingHydration: false,
	onReconnect: () => {},
	agentMark: null,
	agentName: "coder",
});

const flush = async () => {
	for (let depth = 0; depth < 4 && rafQueue.length; depth++) {
		const queued = rafQueue.splice(0);
		await act(async () => {
			for (const callback of queued) callback(0);
		});
	}
};

const mount = async (t, Pane = CanonicalTranscript) => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	});
	return {
		container,
		client,
		render: async (next) => {
			await act(async () =>
				root.render(h(QueryClientProvider, { client }, h(Pane, next))),
			);
			await flush();
		},
	};
};

const ARRIVAL = ".lo-transcript-arrival-rise, .lo-transcript-arrival";
/** The row element carrying `text`, found by its arrival-classable wrapper. */
const rowWith = (container, text) =>
	[...container.querySelectorAll("[data-record-id], .group")].find((node) =>
		node.textContent.includes(text),
	) ?? null;
const arrivingTexts = (container) =>
	[...container.querySelectorAll(ARRIVAL)].map((node) => node.textContent);

/* --------------------------------- tests -------------------------------- */

test("live Ask survives a scoped browser projection rerender but not a same-path visit", async (t) => {
	const [sessionId] = ASK_SESSION_IDS;
	const path = `/chat/${sessionId}`;
	const proof = { origin: "https://fixture.test", key: "b".repeat(64) };
	const ask = (ask_id) => ({
		...askFixture(),
		ask_id,
		browser_handoff: { surface: "ui:2", ...proof },
	});
	const snapshot = sessionSnapshot(sessionId, ask("mount"), 2);
	snapshot.payload.history.entries = [user("Check the demo sign-in page.")];
	const { epoch } = snapshot;
	const caps = {
		desktop_available: true,
		features: { session_catalogue: 2, session_stream: 1, frontend_replace: 1 },
	};
	const ok = (result) => ({ status: 200, body: { result } });
	const projection = () => ({
		activeTabId: 1,
		handoffSelection: 1,
		handoffLayoutFence: 1,
		pendingConsent: [],
		approvals: [],
		tabs: [
			{ sessionId, tabId: 1, title: "Review" },
			{ sessionId, tabId: 2, title: "Review", browserHandoff: proof },
		],
	});
	const begins = [];
	let receive;
	let changed;
	let heldRead;
	let navigate;
	let visit;
	let painted;
	const routes = [{ path: "/chat/:agentId", element: h(ChatPage) }];
	function Shell() {
		// App subscribes through useConsentAttentionLifetime and always passes
		// the background location. Plain <Routes> would miss the fresh wrapper.
		painted = useBrowserProjection().state;
		const location = useLocation();
		visit = location.key;
		navigate = useNavigate();
		return useRoutes(routes, location);
	}
	const { container, client, render } = await mount(t, () =>
		h(
			MemoryRouter,
			{
				initialEntries: [path],
				future: { v7_startTransition: true, v7_relativeSplatPath: true },
			},
			h(Shell),
		),
	);
	const stores = [
		useCanonicalSessionsStore,
		useConversationInputStore,
		useCanvasStore,
		useUiPreferencesStore,
	];
	const initial = stores.map((store) => store.getState());
	const url = window.location.href;
	const api = window.api;
	t.after(() => {
		window.api = api;
		window.history.replaceState(null, "", url);
		setDiscoveredBackendUrl(null);
		stores.forEach((store, i) => store.setState(initial[i], true));
	});
	window.history.replaceState(null, "", `#${path}`);
	setDiscoveredBackendUrl("http://127.0.0.1:1");
	useCanonicalSessionsStore.setState({
		activeDraftKey: null,
		activeSessionId: sessionId,
		sessions: [{ session_id: sessionId, locality: "local" }],
		fetchSessions: async () => {},
	});
	window.api = {
		desktop: {
			request: async ({ op }) => {
				if (op === "capabilities") return ok(caps);
				if (op === "config.get") return ok({ values: {} });
				if (op === "sessions.get") return ok(snapshot);
				if (op === "sessions.history") return ok(snapshot.payload.history);
				if (op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				return ok({});
			},
			stream: {
				subscribe: (_args, fn) => {
					receive = fn;
					return { dispose() {} };
				},
			},
		},
		browser: {
			state: async () => {
				const pending = heldRead;
				heldRead = undefined;
				return pending ?? projection();
			},
			onStateChanged: (fn) => {
				changed = fn;
				return () => {};
			},
			onConsentChanged: () => () => {},
			// Stop at the native boundary: JSDOM has no layout to acknowledge.
			beginHandoff: async (request) => {
				begins.push(request);
				return null;
			},
			presentHandoff: async () => false,
			confirmHandoff: async () => false,
			cancelHandoff: async () => {},
		},
	};
	client.setQueryData(desktopKeys.capabilities, caps);
	client.setQueryData(["server-health"], { online: true, snapshot: null });
	client.setQueryData(["credentials"], { keys: [] });
	await render({});
	const deliver = async (frame) => {
		await act(async () => {
			receive({ kind: "data", data: JSON.stringify(frame) });
		});
		await flush();
	};
	await deliver({
		session_id: sessionId,
		epoch,
		seq: 2,
		type: "open",
		payload: { subscription_id: "a".repeat(32), gap: false },
	});
	await deliver(snapshot);
	await deliver(sessionFrontendReplace(sessionId, ask("replace"), 3));
	await deliver(sessionFrontendReplace(sessionId, null, 4));
	assert.equal(begins.length, 0);
	const composer = container.querySelector('textarea[role="combobox"]');
	await act(async () => composer.focus());
	assert.ok(document.hasFocus());
	for (const seq of [5, 6]) {
		const read = Promise.withResolvers();
		heldRead = read.promise;
		await deliver({
			session_id: sessionId,
			epoch,
			seq,
			type: "frontend.update",
			payload: {
				epoch,
				sequence: seq,
				changes: { asks: [ask(`live-${seq}`)], asks_open: 1 },
			},
		});
		assert.equal(heldRead, undefined, "live Ask started a projection read");
		assert.equal(begins.length, seq - 5, "no begin before the read resolves");
		const key = visit;
		if (seq === 5) {
			const before = painted;
			await act(async () => changed());
			assert.notEqual(painted, before, "the subscribed shell rerendered");
			assert.equal(visit, key);
		} else {
			await act(async () => navigate(path, { replace: true }));
			assert.notEqual(visit, key, "same URL, genuinely new history entry");
		}
		await act(async () => read.resolve(projection()));
		await flush();
		assert.equal(begins.length, 1, `native attempts after delta ${seq}`);
		assert.ok(document.activeElement === composer, "composer still focused");
	}
	assert.equal(begins[0].automatic, true);
	assert.equal(begins[0].sessionId, sessionId);
	assert.equal(begins[0].slot, "canvas");
	assert.deepEqual(begins[0].proof, { surface: "ui:2", ...proof });
});

const tick = () =>
	act(async () => {
		await new Promise((resolve) => setImmediate(resolve));
	});

async function mountPendingCanvasHandoff(t, sessionId = ASK_SESSION_IDS[1]) {
	const path = `/chat/${sessionId}`;
	const proof = { origin: "https://fixture.test", key: "b".repeat(64) };
	const ask = (ask_id) => ({
		...askFixture(),
		session_id: sessionId,
		ask_id,
		browser_handoff: { surface: "ui:2", ...proof },
	});
	const snapshot = sessionSnapshot(sessionId, ask("mount"), 2);
	snapshot.payload.history.entries = [user("Check the demo sign-in page.")];
	const { epoch } = snapshot;
	const caps = {
		desktop_available: true,
		features: { session_catalogue: 2, session_stream: 1, frontend_replace: 1 },
	};
	const ok = (result) => ({ status: 200, body: { result } });
	const projection = () => ({
		activeTabId: 1,
		handoffSelection: 1,
		handoffLayoutFence: 1,
		pendingConsent: [],
		approvals: [],
		tabs: [
			{ sessionId, tabId: 1, title: "Review" },
			{ sessionId, tabId: 2, title: "Review", browserHandoff: proof },
		],
	});
	let projectionState = projection();
	const begins = [];
	const cancels = [];
	const presents = [];
	const confirms = [];
	let receive;
	const stateListeners = new Set();
	let beginReply;
	let navigate;
	let visit;
	let painted;
	const routes = [{ path: "/chat/:agentId", element: h(ChatPage) }];
	function Shell() {
		painted = useBrowserProjection().state;
		const location = useLocation();
		visit = location.key;
		navigate = useNavigate();
		return useRoutes(routes, location);
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const root = createRoot(container);
	const render = async () => {
		await act(async () =>
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(
						MemoryRouter,
						{
							initialEntries: [path],
							future: {
								v7_startTransition: true,
								v7_relativeSplatPath: true,
							},
						},
						h(Shell),
					),
				),
			),
		);
		await flush();
	};
	const stores = [
		useCanonicalSessionsStore,
		useConversationInputStore,
		useCanvasStore,
		useUiPreferencesStore,
	];
	const initial = stores.map((store) => store.getState());
	const url = window.location.href;
	const api = window.api;
	t.after(async () => {
		if (beginReply) {
			const pending = beginReply;
			beginReply = undefined;
			await act(async () => pending.resolve(null));
			await tick();
		}
		for (const tab of useCanvasStore.getState().conversations[sessionId]
			?.tabs ?? []) {
			if (tab.kind === "browser" && tab.browserHandoff) {
				await act(async () =>
					useCanvasStore
						.getState()
						.settleBrowserHandoff(
							sessionId,
							tab.id,
							tab.browserHandoff,
							false,
							true,
						),
				);
			}
		}
		await tick();
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		stateListeners.clear();
		window.api = api;
		window.history.replaceState(null, "", url);
		setDiscoveredBackendUrl(null);
		stores.forEach((store, i) => store.setState(initial[i], true));
	});
	window.history.replaceState(null, "", `#${path}`);
	setDiscoveredBackendUrl("http://127.0.0.1:1");
	useCanonicalSessionsStore.setState({
		activeDraftKey: null,
		activeSessionId: sessionId,
		sessions: [{ session_id: sessionId, locality: "local" }],
		fetchSessions: async () => {},
	});
	useCanvasStore.setState({ conversations: {} });
	window.api = {
		desktop: {
			request: async ({ op }) => {
				if (op === "capabilities") return ok(caps);
				if (op === "config.get") return ok({ values: {} });
				if (op === "sessions.get") return ok(snapshot);
				if (op === "sessions.history") return ok(snapshot.payload.history);
				if (op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				return ok({});
			},
			stream: {
				subscribe: (_args, fn) => {
					receive = fn;
					return { dispose() {} };
				},
			},
		},
		browser: {
			state: async () => projectionState,
			onStateChanged: (fn) => {
				stateListeners.add(fn);
				return () => stateListeners.delete(fn);
			},
			onConsentChanged: () => () => {},
			onConsentAttention: () => () => {},
			onChord: () => () => {},
			setChordFocus: async () => {},
			setContentRect: async () => {},
			setViewVisible: async () => {},
			activateTab: async () => {},
			closeTab: async () => {},
			focusPage: async () => {},
			beginHandoff: (request) => {
				begins.push(request);
				assert.equal(beginReply, undefined, "overlapping begin attempt");
				const deferred = Promise.withResolvers();
				beginReply = deferred;
				return deferred.promise;
			},
			presentHandoff: async (...args) => {
				presents.push(args);
				return true;
			},
			confirmHandoff: async (...args) => {
				confirms.push(args);
				return true;
			},
			cancelHandoff: async (...args) => {
				cancels.push(args);
			},
		},
	};
	client.setQueryData(desktopKeys.capabilities, caps);
	client.setQueryData(["server-health"], { online: true, snapshot: null });
	client.setQueryData(["credentials"], { keys: [] });
	await render({});
	const deliver = async (frame) => {
		await act(async () => {
			receive({ kind: "data", data: JSON.stringify(frame) });
		});
		await flush();
	};
	await deliver({
		session_id: sessionId,
		epoch,
		seq: 2,
		type: "open",
		payload: { subscription_id: "a".repeat(32), gap: false },
	});
	await deliver(snapshot);
	await deliver(sessionFrontendReplace(sessionId, ask("replace"), 3));
	await deliver(sessionFrontendReplace(sessionId, null, 4));
	assert.equal(begins.length, 0);
	const composer = container.querySelector('textarea[role="combobox"]');
	await act(async () => composer.focus());
	assert.ok(document.hasFocus());
	await deliver({
		session_id: sessionId,
		epoch,
		seq: 5,
		type: "frontend.update",
		payload: {
			epoch,
			sequence: 5,
			changes: { asks: [ask("post-begin-5")], asks_open: 1 },
		},
	});
	const until = async (read, message) => {
		for (let attempt = 0; attempt < 40; attempt++) {
			await flush();
			await tick();
			const value = await read();
			if (value) return value;
		}
		assert.fail(message);
	};
	await until(
		() => begins.length > 0 && beginReply,
		`live Ask did not reach the held beginHandoff (begins=${begins.length}, reply=${Boolean(beginReply)})`,
	);
	return {
		sessionId,
		path,
		proof,
		container,
		begins,
		cancels,
		presents,
		confirms,
		request: begins[0],
		get visit() {
			return visit;
		},
		get painted() {
			return painted;
		},
		get changed() {
			return [...stateListeners];
		},
		async refreshProjection() {
			projectionState = { ...projectionState };
			await act(async () => {
				for (const listener of [...stateListeners]) listener();
			});
		},
		async openCanvas() {
			await act(async () =>
				useUiPreferencesStore.setState({ isRightCanvasOpen: true }),
			);
			await tick();
		},
		navigate: (...args) => navigate(...args),
		async resolveBegin(value) {
			const pending = beginReply;
			assert.ok(pending, "no held begin reply to resolve");
			beginReply = undefined;
			await act(async () => pending.resolve(value));
			await flush();
			await tick();
		},
	};
}

test("POST-BEGIN Canvas handoff survives a projection rerender but not a same-path visit", async (t) => {
	await t.test(
		"projection-only rerender preserves the attempt through acknowledgement once",
		async (t) => {
			const rig = await mountPendingCanvasHandoff(t);
			const { sessionId, request } = rig;
			await rig.openCanvas();
			const key = rig.visit;
			const before = rig.painted;
			assert.ok(rig.changed.length > 0, "projection subscription installed");
			await rig.refreshProjection();
			await flush();
			await act(async () => {
				await new Promise((resolve) => setImmediate(resolve));
			});
			assert.notEqual(rig.painted, before, "the enrolled shell rerendered");
			assert.equal(rig.visit, key, "projection rerender kept the visit key");
			assert.deepEqual(rig.cancels, [], "projection rerender must not cancel");
			assert.equal(rig.begins.length, 1);

			let revealed = 0;
			let acknowledged = 0;
			const stop = useCanvasStore.subscribe((state, previous) => {
				const nextTab = state.conversations[sessionId]?.tabs.find(
					(tab) => tab.id === "browser:2",
				);
				const priorTab = previous.conversations[sessionId]?.tabs.find(
					(tab) => tab.id === "browser:2",
				);
				if (!priorTab?.browserHandoff && nextTab?.browserHandoff) revealed += 1;
				if (priorTab?.browserHandoff && !nextTab?.browserHandoff)
					acknowledged += 1;
			});
			try {
				await rig.resolveBegin({
					sequence: request.sequence,
					slot: request.slot,
					nonce: "test-main-reservation",
				});
				const canvas = useCanvasStore.getState().conversations[sessionId];
				assert.equal(canvas?.activeTabId, "browser:2");
				const staged = canvas.tabs.find((tab) => tab.id === "browser:2");
				const guard = staged?.browserHandoff;
				assert.ok(guard, "Canvas received the handoff guard");
				assert.deepEqual(guard.proof, { surface: "ui:2", ...rig.proof });
				assert.equal(guard.reservation.sequence, request.sequence);
				assert.equal(guard.reservation.slot, request.slot);
				assert.equal(guard.reservation.nonce, "test-main-reservation");
				assert.equal(guard.isEligible(), true);
				await act(async () => {
					useCanvasStore
						.getState()
						.settleBrowserHandoff(sessionId, staged.id, guard, true);
				});
				await flush();
				await tick();
				const settled = useCanvasStore.getState().conversations[sessionId];
				assert.equal(settled.activeTabId, staged.id);
				assert.equal(
					settled.tabs.find((tab) => tab.id === staged.id)?.browserHandoff,
					undefined,
				);
				assert.equal(revealed, 1, "one Canvas revelation");
				assert.equal(acknowledged, 1, "one Canvas acknowledgement");
				assert.deepEqual(rig.cancels, []);
				// JSDOM has no native layout: the store acknowledgement stops at that
				// boundary and no native present/confirm is attempted.
				assert.deepEqual(rig.presents, []);
				assert.deepEqual(rig.confirms, []);
			} finally {
				stop();
			}
		},
	);

	await t.test(
		"same-path visit cancels exactly and refuses a late reservation",
		async (t) => {
			const rig = await mountPendingCanvasHandoff(t, "fa1107000003");
			const { sessionId, request } = rig;
			await rig.openCanvas();
			const key = rig.visit;
			await act(async () => rig.navigate(rig.path, { replace: true }));
			await flush();
			await act(async () => {
				await new Promise((resolve) => setImmediate(resolve));
			});
			assert.notEqual(rig.visit, key, "same-path navigation made a new visit");
			assert.deepEqual(rig.cancels, [[request.sequence, "canvas", 1]]);
			assert.equal(request.expectedFence, 1);
			const beforeLateReply = useCanvasStore.getState().conversations;
			await rig.resolveBegin({
				sequence: request.sequence,
				slot: request.slot,
				nonce: "test-main-reservation",
			});
			await flush();
			await tick();
			assert.equal(
				useCanvasStore.getState().conversations,
				beforeLateReply,
				"late valid reservation did not alter Canvas",
			);
			assert.equal(
				useCanvasStore
					.getState()
					.conversations[sessionId]?.tabs?.some((tab) => tab.browserHandoff),
				false,
				"no staged Canvas handoff survived the new visit",
			);
			assert.deepEqual(rig.cancels, [[request.sequence, "canvas", 1]]);
			assert.deepEqual(rig.presents, []);
			assert.deepEqual(rig.confirms, []);
		},
	);
});

test("a cold side pane keeps one pending bubble and the parent's sole watch lease", async (t) => {
	const sessionId = "abc123def789";
	const tab = {
		kind: "side",
		id: `side:${sessionId}`,
		sessionId,
		parentId: FRONTEND.session_id,
		cutEntryId: "hidden",
		firstChildSeq: 3,
	};
	function Side({ open }) {
		return h(
			MemoryRouter,
			{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
			open && h(SideConversationPane, { rootId: tab.parentId, tab }),
		);
	}
	const { container, client, render } = await mount(t, Side);
	const capabilities = {
		desktop_available: true,
		features: { side_conversations: 1, journal_order: 1 },
	};
	client.setQueryData(desktopKeys.capabilities, capabilities);
	const post = Promise.withResolvers();
	const leases = [];
	const inherited = { ...answer("Inherited answer"), journal_seq: 1 };
	const snapshot = (sequence, childRows = []) => ({
		frontend: {
			epoch: "owner",
			sequence,
			snapshot: {
				...FRONTEND,
				session_id: sessionId,
				epoch: "owner",
				sequence,
				live_events: [],
				streaming: false,
			},
		},
		history: {
			entries: [inherited, ...childRows],
			journal_generation: "side",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
		},
	});
	const ok = (result) => ({ status: 200, body: { result } });
	let id;
	let receive;
	window.api = {
		desktop: {
			request: async (request) => {
				if (request.op === "capabilities") return ok(capabilities);
				if (request.op === "sessions.message") {
					id = request.requestId;
					return post.promise;
				}
				if (request.op === "config.get") return ok({ values: {} });
				if (request.op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				if (request.op === "sessions.get")
					return ok({ type: "snapshot", payload: snapshot(2) });
				if (request.op === "sessions.history") return ok(snapshot(2).history);
				return ok({});
			},
			watchHeartbeat: (beat) => leases.push(beat),
			releaseWatchHeartbeat: (beat) => leases.push(beat),
			stream: {
				subscribe: (_args, onEvent) => {
					receive = onEvent;
					return { dispose() {} };
				},
			},
		},
	};
	t.after(() => {
		post.resolve(ok({}));
		Reflect.deleteProperty(window, "api");
	});
	const text = "Cold side question";
	const sent = sendSideMessage(sessionId, text);
	await render({ open: true });
	const frame = (seq, type, payload) =>
		receive({
			kind: "data",
			data: JSON.stringify({
				session_id: sessionId,
				epoch: "bridge",
				seq,
				type,
				payload,
			}),
		});
	const assertPending = () => {
		assert.equal(
			container.querySelector('textarea[role="combobox"]').value,
			"",
		);
		assert.equal(
			container.querySelectorAll(`[data-record-id="${id}"]`).length,
			1,
		);
		assert.ok(container.textContent.includes(text));
		assert.ok(container.querySelector("[data-lo-working-line]"));
		assert.ok(!container.textContent.includes("Inherited answer"));
	};
	assertPending();
	await act(async () => {
		frame(1, "open", { subscription_id: "a".repeat(32), gap: false });
		frame(2, "snapshot", snapshot(2));
		post.resolve(ok({}));
		await sent;
	});
	await flush();
	assertPending();
	await act(async () =>
		frame(3, "event", {
			type: "message_start",
			message: { id, role: "user", content: [{ text }] },
		}),
	);
	await flush();
	assert.equal(
		container.querySelectorAll(`[data-record-id="${id}"]`).length,
		1,
	);
	await act(async () => {
		frame(4, "open", { subscription_id: "b".repeat(32), gap: true });
		frame(
			5,
			"snapshot",
			snapshot(5, [
				{ ...user(text), id, journal_seq: 3 },
				{ ...answer("Side-only result"), journal_seq: 4 },
			]),
		);
	});
	await flush();
	assert.ok(
		container.textContent.includes("Side-only result"),
		container.textContent,
	);
	assert.ok(!container.textContent.includes("Inherited answer"));
	assert.equal(
		container.querySelectorAll(`[data-record-id="${id}"]`).length,
		1,
	);
	await render({ open: false });
	assert.deepEqual(leases, []);
});

test("only an unchanged submitting editor hands its caret to a new side; failures and dictation remain scoped", async (t) => {
	const rootId = "12345678ba01";
	const first = "12345678ba02";
	const second = "12345678ba03";
	const prior = useCanonicalSessionsStore.getState();
	const inputs = useConversationInputStore.getState();
	const canvas = useCanvasStore.getState();
	useCanonicalSessionsStore.setState({
		activeSessionId: rootId,
		activeDraftKey: null,
	});
	const model = {
		provider: "openai",
		model_id: "test-model",
		display_name: "Test model",
	};
	const frontend = (id) => ({
		...FRONTEND,
		session_id: id,
		epoch: "owner",
		sequence: 1,
		streaming: false,
		live_events: [],
		selected_model: model,
		effective_model: model,
	});
	const capabilities = {
		desktop_available: true,
		features: { side_conversations: 1, commands: 1, journal_order: 1 },
	};
	const commands = [
		{
			name: "btw",
			aliases: [],
			description: "Side",
			arguments: "none",
			argument_shape: "any",
			echo: false,
			consumes_prompt: true,
			prefixes_text: true,
			destination: "session.aside",
			execution: "native",
		},
	];
	const ok = (result) => ({ status: 200, body: { result } });
	const creates = [];
	const posts = [];
	let receive;
	let shortcut;
	t.mock.method(window.electron.ipcRenderer, "on", (channel, listener) => {
		if (channel === "start-speech-to-text") shortcut = listener;
		return () => {};
	});
	t.mock.method(window.electron.ipcRenderer, "invoke", async (channel) =>
		channel === "show-open-dialog"
			? { canceled: false, filePaths: ["/work/notes.txt", "/work/photo.png"] }
			: { platform: "darwin" },
	);
	// Hold permission acquisition open. The busy mic identifies the editor
	// that would receive private speech; Escape must release that exact take.
	const mic = Promise.withResolvers();
	Object.defineProperty(window.navigator, "mediaDevices", {
		configurable: true,
		value: { getUserMedia: () => mic.promise },
	});
	window.api = {
		uploadAttachment: async (source) => ({
			success: true,
			attachment: {
				name: source.name,
				digest: "f".repeat(64),
				bytes: 5,
				mime_type: "text/plain",
			},
		}),
		readFile: async () => ({ success: true, data: "YWJj" }),
		desktop: {
			stream: {
				subscribe(args, fn) {
					assert.equal(args.sideConversation, true);
					receive = fn;
					return { dispose() {} };
				},
			},
			request: async (req) => {
				if (req.op === "capabilities") return ok(capabilities);
				if (req.op === "commands.list") return ok({ commands });
				if (req.op === "config.get") return ok({ values: {} });
				if (req.op === "sessions.history")
					return ok(snapshot(req.sessionId, 1, []).history);
				if (req.op === "sessions.get")
					return ok({
						type: "snapshot",
						payload: snapshot(req.sessionId, 1, []),
					});
				if (req.op === "sessions.checkpoints")
					return ok({ index: { state: "ready", checkpoints: [] } });
				if (
					req.op === "sessions.message" ||
					req.op === "sessions.side.create"
				) {
					const flight = Promise.withResolvers();
					(req.op === "sessions.message" ? posts : creates).push({
						req,
						...flight,
					});
					return flight.promise;
				}
				return ok({});
			},
		},
	};
	function Pair({ defer }) {
		const row = useCanvasStore((s) => s.conversations[rootId]);
		const tab = row?.tabs.find((item) => item.id === row.activeTabId);
		const slash = useSlashDispatch({
			paneIdentity: rootId,
			sessionId: rootId,
			canonical: { status: "live", frontend: frontend(rootId) },
			addMessage: () => {},
			rebind: () => {},
		});
		return h(
			"div",
			{},
			h(
				"section",
				{ id: "main-editor" },
				h(MessageInput, {
					conversationId: rootId,
					paneHasSession: true,
					messages: [],
					isLoading: false,
					recordingProbe: {
						canUseRadientSpeech: true,
						speechBlock: "could-not-check",
					},
					onSlashCommand: slash.dispatchFromControl,
					onSendMessage: () => assert.fail("parent send"),
				}),
			),
			h("input", { id: "other-editor" }),
			tab && !defer && h(SideConversationPane, { rootId, tab }),
		);
	}
	const Root = (props) =>
		h(
			MemoryRouter,
			{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
			h(Pair, props),
		);
	const { client, container, render } = await mount(t, Root);
	t.after(() => {
		mic.resolve({ getTracks: () => [] });
		Reflect.deleteProperty(window.navigator, "mediaDevices");
		Reflect.deleteProperty(window, "api");
		useCanonicalSessionsStore.setState(prior, true);
		useConversationInputStore.setState(inputs, true);
		useCanvasStore.setState(canvas, true);
	});
	// Keep both probes on the seeded capability instead of refetching through
	// the fixture's unrelated command transport.
	client.setDefaultOptions({
		queries: {
			retry: false,
			gcTime: Number.POSITIVE_INFINITY,
			staleTime: Number.POSITIVE_INFINITY,
		},
	});
	client.setQueryData(desktopKeys.capabilities, capabilities);
	client.setQueryData(["credentials"], { keys: ["RADIENT_API_KEY"] });
	client.setQueryData(["server-health"], { online: true, snapshot: null });
	const update = async (run) => {
		await act(async () => {
			run();
			await new Promise((resolve) => setImmediate(resolve));
		});
		await flush();
	};
	const write = (field, text) =>
		update(() => {
			field.focus();
			Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set.call(field, text);
			field.setSelectionRange(text.length, text.length);
			field.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
	const key = (field, key = "Enter") =>
		update(() =>
			field.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key,
					cancelable: true,
					bubbles: true,
				}),
			),
		);
	const open = (id) =>
		update(() =>
			creates.at(-1).resolve(
				ok({
					data: {
						type: "side_snapshot",
						session_id: id,
						parent_id: creates.at(-1).req.sessionId,
						first_child_seq: 0,
						cut_entry_id: null,
					},
				}),
			),
		);
	const snapshot = (id, n, entries) => ({
		frontend: {
			epoch: "owner",
			sequence: n,
			snapshot: { ...frontend(id), sequence: n },
		},
		history: {
			entries,
			journal_generation: "test",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
		},
	});
	const hydrate = (id, n = 2, entries = []) =>
		update(() => {
			const frame = (seq, type, payload) =>
				receive({
					kind: "data",
					data: JSON.stringify({
						session_id: id,
						epoch: "bridge",
						seq,
						type,
						payload,
					}),
				});
			frame(n - 1, "open", { subscription_id: "a".repeat(32), gap: n > 2 });
			frame(n, "snapshot", snapshot(id, n, entries));
		});
	await render({});
	const parentEditor = container.querySelector(
		"#main-editor textarea[role=combobox]",
	);
	const side = () => container.querySelector("[data-side-session]");
	const child = () => side().querySelector("textarea[role=combobox]");
	await write(parentEditor, "/bytheway");
	await key(parentEditor);
	assert.equal(creates.length, 1);
	await open(first);
	await hydrate(first);
	assert.equal(parentEditor.value, "");
	assert.ok(
		document.activeElement === child(),
		"the new branch takes the caret",
	);
	const controls = [container.querySelector("#main-editor"), side()].map(
		(host) => host.querySelector('button[aria-label="Start recording"]'),
	);
	assert.deepEqual(
		controls.map((button) => button?.disabled),
		[false, false],
	);
	for (const [index, field] of [
		[1, child()],
		[0, parentEditor],
	]) {
		await update(() => field.focus());
		await update(() => shortcut());
		assert.equal(controls[index].getAttribute("aria-busy"), "true");
		assert.equal(controls[1 - index].getAttribute("aria-busy"), null);
		await key(field, "Escape");
		assert.equal(controls[index].getAttribute("aria-busy"), null);
	}
	await update(() =>
		side()
			.querySelector('[data-tour-tag="chat-input-attach-file-button"]')
			.click(),
	);
	await write(child(), "First payload");
	await key(child());
	const original = posts[0].req;
	await write(child(), "Second payload");
	await update(() =>
		posts[0].resolve({
			status: 409,
			body: { detail: { code: "gate_lock", text: "Answer first" } },
		}),
	);
	const failed = () =>
		side().querySelector(`[data-record-id="${original.requestId}"]`);
	assert.ok(failed().textContent.includes("First payload"));
	assert.ok(failed().textContent.includes("notes.txt"));
	assert.equal(child().value, "Second payload");
	await key(child());
	await update(() => posts[1].resolve(ok({})));
	const later = {
		...user(posts[1].req.text),
		id: posts[1].req.requestId,
		journal_seq: 1,
	};
	await hydrate(first, 4, [later]);
	await write(child(), "Untouched newer draft");
	await write(parentEditor, "/btw");
	await key(parentEditor);
	await write(parentEditor, "continue the");
	await open(second);
	await hydrate(second);
	assert.ok(document.activeElement === parentEditor);
	await write(document.activeElement, "continue the parent task");
	assert.equal(child().value, "");
	await update(() =>
		useCanvasStore.getState().closeCanvasTab(rootId, `side:${second}`),
	);
	await hydrate(first, 6, [later]);
	assert.ok(
		document.activeElement === parentEditor,
		"passive tab remount cannot claim the caret",
	);
	assert.equal(child().value, "Untouched newer draft");
	assert.ok(failed().textContent.includes("First payload"));
	const retry = () =>
		update(() => side().querySelector("[data-undelivered] button").click());
	await retry();
	assert.deepEqual(posts[2].req, original);
	assert.equal(original.images[0].data_b64, "YWJj");
	assert.equal(original.files[0].digest, "f".repeat(64));
	await update(() => posts[2].reject(new Error("transport failed")));
	assert.ok(failed());
	await retry();
	assert.deepEqual(posts[3].req, original);
	await hydrate(first, 8, [
		later,
		{ ...user(original.text), id: original.requestId, journal_seq: 2 },
	]);
	await update(() => posts[3].reject(new Error("lost accepted reply")));
	assert.equal(side().querySelector("[data-undelivered]"), null);
	assert.equal(child().value, "Untouched newer draft");
	assert.equal(parentEditor.value, "continue the parent task");
	await write(parentEditor, "/btw");
	await key(parentEditor);
	const previous = child();
	await write(previous, "keep this editor mounted");
	await open("12345678ba05");
	assert.ok(document.activeElement === previous && previous.isConnected);
	assert.equal(child().value, "keep this editor mounted");
	assert.ok(
		useCanvasStore
			.getState()
			.conversations[rootId].tabs.some(
				(tab) => tab.sessionId === "12345678ba05",
			),
	);
	await write(parentEditor, "/btw");
	await key(parentEditor);
	const submitted = parentEditor.value;
	await write(parentEditor, "edit in between");
	await write(parentEditor, submitted);
	await open("12345678ba06");
	assert.ok(document.activeElement === parentEditor);
	assert.equal(
		parentEditor.value,
		submitted,
		"identical text can be a different revision",
	);
	await write(parentEditor, "/btw");
	await key(parentEditor);
	const other = container.querySelector("#other-editor");
	await update(() => other.focus());
	await open("12345678ba04");
	assert.ok(document.activeElement === other);
	await hydrate("12345678ba04");
	await write(child(), "/btw");
	await key(child());
	assert.equal(creates.at(-1).req.sessionId, "12345678ba04");
	await open("12345678ba07");
	assert.ok(
		document.activeElement === child(),
		"a nested branch inherits the replaced editor's caret",
	);
	assert.equal(posts.length, 4);
	// A side unmount must not clear the parent registration's Escape claim.
	await update(() => parentEditor.focus());
	await update(() => shortcut());
	assert.equal(isDictationActive(), true);
	await update(() =>
		useCanvasStore.getState().closeCanvasTab(rootId, "side:12345678ba07"),
	);
	assert.equal(isDictationActive(), true);
	await key(parentEditor, "Escape");
	assert.equal(isDictationActive(), false);
	// Snapshot acknowledgement can precede mounting the canvas body.
	await render({ defer: true });
	await write(parentEditor, "/btw");
	await key(parentEditor);
	await open("12345678ba08");
	await write(parentEditor, "after the snapshot");
	await render({});
	assert.equal(parentEditor.value, "after the snapshot");
	assert.ok(
		document.activeElement === parentEditor,
		"mount does not own later typing",
	);
});

test("side pane uses the live composer and scopes controls, files, busy sends and nested commands to its child", async (t) => {
	const sessionId = "abc123def890";
	const rootId = FRONTEND.session_id;
	const nested = "abc123def891";
	const tab = {
		kind: "side",
		id: `side:${sessionId}`,
		sessionId,
		parentId: rootId,
		cutEntryId: null,
		firstChildSeq: 0,
	};
	const calls = [];
	const caps = {
		desktop_available: true,
		features: {
			side_conversations: 1,
			journal_order: 1,
			commands: 1,
			settings: 1,
			input_mode: 1,
			busy_delivery: 1,
			session_interrupt: 1,
			session_move: 2,
			frontend_replace: 1,
			references: 1,
		},
	};
	const model = {
		provider: "openai",
		model_id: "test-model",
		display_name: "Test model",
		reasoning_effort: "low",
		reasoning_efforts: ["low", "high"],
	};
	const commands = [
		{
			name: "btw",
			destination: "session.aside",
			execution: "native",
			description: "Side",
			aliases: [],
			arguments: "none",
			argument_shape: "any",
			echo: false,
			consumes_prompt: true,
			prefixes_text: true,
		},
		...["model", "effort", "approvals"].map((name) => ({
			name,
			destination: `session.${name}`,
			description: name,
			aliases: [],
			arguments: "optional",
			argument_shape: "any",
			execution: "owner",
			echo: false,
			consumes_prompt: false,
		})),
	];
	const snapshot = (sequence, streaming, entries = []) => ({
		frontend: {
			epoch: "owner",
			sequence,
			snapshot: {
				...FRONTEND,
				session_id: sessionId,
				cwd: "/project/child",
				selected_model: model,
				effective_model: model,
				epoch: "owner",
				sequence,
				live_events: [],
				streaming,
			},
		},
		history: {
			entries,
			journal_generation: "scoped",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
		},
	});
	const ok = (result) => ({ status: 200, body: { result } });
	const digest = "a".repeat(64);
	let receive;
	const refused = Promise.withResolvers();
	const send = Promise.withResolvers();
	const parentStore = useCanonicalSessionsStore.getState();
	const input = useConversationInputStore.getState();
	const prefs = useUiPreferencesStore.getState();
	const canvas = useCanvasStore.getState();
	useCanonicalSessionsStore.setState({
		activeSessionId: rootId,
		activeDraftKey: null,
	});
	input.setComposerText(rootId, "Parent draft");
	const parentRow =
		useConversationInputStore.getState().inputByConversation[rootId];
	useUiPreferencesStore.setState({
		shortcutBindings: { "composer.send_queue": "primary+enter" },
	});
	t.mock.method(window.electron.ipcRenderer, "invoke", async (channel) =>
		channel === "show-open-dialog"
			? {
					canceled: false,
					filePaths: ["/project/child/notes.txt", "/project/child/photo.png"],
				}
			: { platform: "darwin" },
	);
	window.api = {
		uploadAttachment: async (source) => ({
			success: true,
			attachment: {
				name: source.name,
				digest,
				bytes: 12,
				mime_type: "text/plain",
			},
		}),
		readFile: async () => ({ success: true, data: "YWJj" }),
		desktop: {
			request: async (request) => {
				calls.push(request);
				switch (request.op) {
					case "capabilities":
						return ok(caps);
					case "settings.list":
						return ok({
							settings: [{ key: "delivery.busy_default", value: "steer" }],
						});
					case "commands.list":
						return ok({ commands });
					case "commands.entities":
						return ok({
							entities: [{ value: "low" }, { value: "high" }],
							current: "low",
						});
					case "config.get":
						return ok({ values: {} });
					case "sessions.checkpoints":
						return ok({ index: { state: "ready" }, checkpoints: [] });
					case "sessions.get":
						return ok({ type: "snapshot", payload: snapshot(1, true) });
					case "sessions.history":
						return ok(snapshot(1, true).history);
					case "sessions.interrupt":
						return ok({ status: "interrupted" });
					case "sessions.command":
						return ok({
							command: request.command,
							result: {
								kind: "notice",
								text: "Changed",
								style: "info",
								data: {},
							},
						});
					case "sessions.message":
						return request.sessionId === sessionId
							? calls.filter((r) => r.op === request.op).length === 1
								? refused.promise
								: send.promise
							: ok({});
					case "sessions.side.create":
						return ok({
							data: {
								type: "side_snapshot",
								session_id: nested,
								parent_id: sessionId,
								cut_entry_id: null,
							},
						});
					default:
						return ok({});
				}
			},
			stream: {
				subscribe: (_args, fn) => {
					receive = fn;
					return { dispose() {} };
				},
			},
		},
	};
	// Keep another live editor mounted, just like the real canvas. A global
	// selector, shared draft key or accidental parent remount is observable here.
	function Side() {
		const active = useCanvasStore((s) => s.conversations[rootId]?.activeTabId);
		return h(
			MemoryRouter,
			{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
			h(
				"div",
				{ id: "primary" },
				h(MessageInput, {
					conversationId: rootId,
					messages: [],
					transcriptless: true,
					isLoading: false,
					paneHasSession: true,
					cwd: FRONTEND.cwd,
					sessionStatus: {
						frontend: {
							...FRONTEND,
							selected_model: model,
							effective_model: model,
						},
						onCommand: () => assert.fail("parent command"),
					},
					onSendMessage: () => assert.fail("parent send"),
				}),
			),
			(!active || active === tab.id) &&
				h(SideConversationPane, { rootId, tab }),
		);
	}
	const { container, client, render } = await mount(t, Side);
	t.after(() => {
		refused.resolve(ok({}));
		send.resolve(ok({}));
		Reflect.deleteProperty(window, "api");
		useCanonicalSessionsStore.setState(parentStore, true);
		useConversationInputStore.setState(input, true);
		useUiPreferencesStore.setState(prefs, true);
		useCanvasStore.setState(canvas, true);
	});
	client.setQueryData(desktopKeys.capabilities, caps);
	client.setQueryData(desktopKeys.settings, {
		settings: [{ key: "delivery.busy_default", value: "steer" }],
	});
	await render({});
	const frame = (seq, type, payload) =>
		receive({
			kind: "data",
			data: JSON.stringify({
				session_id: sessionId,
				epoch: "bridge",
				seq,
				type,
				payload,
			}),
		});
	await act(async () => {
		frame(1, "open", { subscription_id: "c".repeat(32), gap: false });
		frame(2, "snapshot", snapshot(2, true));
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();
	const primary = container.querySelector("#primary");
	const parentField = primary.querySelector('textarea[role="combobox"]');
	assert.equal(parentField.value, "Parent draft");
	const child = container.querySelector("[data-side-session]");
	const select = (selector) => {
		const node = child.querySelector(selector);
		assert.ok(node, `${selector}: ${child.textContent}`);
		return node;
	};
	const field = select('textarea[role="combobox"]');
	assert.ok(
		composerField() === parentField,
		"the global focus target must remain the parent",
	);
	// This fixture mounts an existing tab, not a new-branch gesture.
	assert.ok(
		document.activeElement === parentField,
		"a passive tab leaves the parent caret alone",
	);
	await act(async () => focusComposer());
	assert.ok(document.activeElement === parentField);
	await act(async () => focusComposer(sessionId));
	assert.ok(document.activeElement === field);
	for (const selector of [
		"[data-lo-composer-shelf]",
		"[data-lo-composer-rail]",
		'[data-tour-tag="chat-input-attach-file-button"]',
		'[data-composer-picker="model"]',
		'[data-composer-picker="effort"]',
		"[data-approval-mode-trigger]",
		'[data-composer-slot="a"]',
		'[data-composer-slot="b"]',
	]) {
		assert.ok(primary.querySelector(selector), selector);
		select(selector);
	}
	select('[data-lo-cwd-chip="editable"][data-lo-cwd-path="/project/child"]');
	const press = async (key, options = {}) => {
		const event = new window.KeyboardEvent("keydown", {
			key,
			bubbles: true,
			cancelable: true,
			...options,
		});
		await act(async () => {
			field.dispatchEvent(event);
		});
		await flush();
		assert.equal(event.defaultPrevented, true, key);
	};
	const write = async (text) => {
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set.call(field, text);
			field.setSelectionRange(text.length, text.length);
			field.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		await flush();
	};
	const ops = (op) => calls.filter((req) => req.op === op);
	await press("Escape");
	assert.deepEqual(
		ops("sessions.interrupt").map((r) => r.sessionId),
		[sessionId],
	);
	await act(async () => select('[data-composer-picker="model"]').click());
	await flush();
	await write("/effort high");
	await press("Enter");
	assert.deepEqual(
		ops("sessions.command").map((r) => [r.sessionId, r.command, r.args]),
		[
			[sessionId, "model", ""],
			[sessionId, "effort", "high"],
		],
	);
	await act(async () =>
		select('[data-tour-tag="chat-input-attach-file-button"]').click(),
	);
	await flush();
	await write("Child files");
	await press("Enter", { metaKey: true });
	const [posted] = ops("sessions.message");
	assert.ok(posted, container.textContent);
	assert.deepEqual(
		[
			posted.sessionId,
			posted.text,
			posted.mode,
			posted.delivery,
			posted.inputMode,
		],
		[sessionId, "Child files", "steer", "queue", "typed"],
	);
	assert.equal(posted.images[0].data_b64, "YWJj");
	assert.equal(posted.files[0].digest, digest);
	assert.equal(field.value, "");
	assert.equal(
		container.querySelectorAll(`[data-record-id="${posted.requestId}"]`).length,
		1,
	);
	await act(async () => {
		refused.reject(new Error("Connection lost"));
	});
	await flush();
	assert.equal(field.value, "Child files");
	assert.equal(
		useConversationInputStore.getState().inputByConversation[sessionId]
			.attachments.length,
		2,
	);
	await press("Enter");
	// The second press was plain Enter, but replay must keep queue and the same receipt.
	assert.deepEqual(ops("sessions.message")[1], posted);
	await write("Next child draft");
	await act(async () => {
		send.resolve(ok({}));
		frame(3, "open", { subscription_id: "d".repeat(32), gap: true });
		frame(
			4,
			"snapshot",
			snapshot(4, false, [
				{ ...user(posted.text), id: posted.requestId, journal_seq: 1 },
			]),
		);
	});
	await flush();
	assert.equal(field.value, "Next child draft");
	const gateFrame = snapshot(6, true);
	gateFrame.frontend.snapshot.pending_gate = {
		kind: "approval",
		request_id: "side-approval",
		title: "Change a file?",
		detail: "",
		question_index: 0,
		options: [],
	};
	await act(async () => {
		frame(5, "open", { subscription_id: "e".repeat(32), gap: true });
		frame(6, "snapshot", gateFrame);
	});
	await flush();
	await write("yes");
	await press("Enter");
	assert.deepEqual(
		ops("sessions.answer").map((r) => [r.sessionId, r.requestId, r.approved]),
		[[sessionId, "side-approval", true]],
	);
	await act(async () => {
		frame(7, "open", { subscription_id: "f".repeat(32), gap: true });
		frame(8, "snapshot", snapshot(8, false));
	});
	await flush();
	await write("/bytheway nested question");
	await press("Enter");
	assert.deepEqual(
		ops("sessions.side.create").map((r) => r.sessionId),
		[sessionId],
	);
	assert.deepEqual(
		ops("sessions.message").map((r) => [r.sessionId, r.text]),
		[
			[sessionId, "Child files"],
			[sessionId, "Child files"],
			[nested, "nested question"],
		],
	);
	assert.equal(
		useCanvasStore.getState().conversations[rootId].tabs.at(-1).sessionId,
		nested,
	);
	assert.equal(useCanonicalSessionsStore.getState().activeSessionId, rootId);
	assert.equal(
		useConversationInputStore.getState().inputByConversation[rootId],
		parentRow,
	);
	assert.equal(parentField.isConnected, true);
	assert.equal(parentField.value, "Parent draft");
	assert.equal(child.isConnected, false);
	assert.ok(
		composerField() === parentField,
		"closing the tab leaves parent focus registered",
	);
	assert.equal(
		useConversationInputStore.getState().inputByConversation[sessionId]
			.currentInput,
		"",
	);
	assert.ok(
		!calls.some(
			(r) =>
				(r.sessionId === rootId && r.op.startsWith("sessions.")) ||
				r.op.startsWith("subagents."),
		),
	);
});

test("same-id promotion keeps each displaced media receipt and leaves the newer ChatPage draft alone", async (t) => {
	const rootId = FRONTEND.session_id;
	const sessionId = "abc123def892";
	const tab = {
		kind: "side",
		id: `side:${sessionId}`,
		sessionId,
		parentId: rootId,
		cutEntryId: null,
		firstChildSeq: 2,
	};
	const caps = {
		desktop_available: true,
		features: {
			side_conversations: 1,
			session_catalogue: 2,
			session_stream: 1,
			journal_order: 1,
			frontend_replace: 1,
		},
	};
	const messages = [];
	const posts = [];
	const refused = {
		status: 409,
		body: { detail: { code: "gate_lock", text: "A gate needs an answer" } },
	};
	const ok = (result) => ({ status: 200, body: { result } });
	const inherited = { ...user("Inherited context"), journal_seq: 1 };
	const snapshot = (sequence, entries = []) => ({
		frontend: {
			epoch: "owner",
			sequence,
			snapshot: {
				...FRONTEND,
				session_id: sessionId,
				epoch: "owner",
				sequence,
				live_events: [],
				streaming: false,
			},
		},
		history: {
			entries: [inherited, ...entries],
			journal_generation: "promotion",
			journal_order_state: "ready",
			has_more: false,
			cursor_missing: false,
		},
	});
	let receive;
	const stores = [
		useCanonicalSessionsStore,
		useConversationInputStore,
		useCanvasStore,
		useFailedSideSends,
	];
	const initial = stores.map((store) => store.getState());
	useCanonicalSessionsStore.setState({
		activeSessionId: rootId,
		activeDraftKey: null,
		fetchSessions: async () => {},
	});
	useCanvasStore.getState().openCanvasTab(rootId, tab);
	t.mock.method(window.electron.ipcRenderer, "invoke", async (channel) =>
		channel === "show-open-dialog"
			? {
					canceled: false,
					filePaths: [`/work/notes-${messages.length}.txt`, "/work/image.png"],
				}
			: { platform: "darwin" },
	);
	window.api = {
		uploadAttachment: async ({ name }) => ({
			success: true,
			attachment: {
				name,
				digest: (messages.length ? "b" : "a").repeat(32),
				bytes: 12,
				mime_type: "text/plain",
			},
		}),
		readFile: async () => ({ success: true, data: "YWJj" }),
		desktop: {
			request: async (req) => {
				switch (req.op) {
					case "capabilities":
						return ok(caps);
					case "config.get":
						return ok({ values: {} });
					case "sessions.checkpoints":
						return ok({ index: { state: "ready" }, checkpoints: [] });
					case "sessions.get":
						return ok({ type: "snapshot", payload: snapshot(2) });
					case "sessions.history":
						return ok(snapshot(2).history);
					case "sessions.message": {
						const post = Promise.withResolvers();
						messages.push(req);
						posts.push(post);
						return post.promise;
					}
					case "sessions.side.promote":
						return ok({
							data: { type: "side_promoted", session_id: req.sessionId },
						});
					case "sessions.side.list":
						return ok({ data: { branches: [] } });
					default:
						return ok({});
				}
			},
			stream: {
				subscribe: (_args, fn) => {
					receive = fn;
					return { dispose() {} };
				},
			},
		},
	};
	function Surface() {
		const open = useCanvasStore((s) =>
			s.conversations[rootId]?.tabs.some((item) => item.id === tab.id),
		);
		return h(
			MemoryRouter,
			{
				initialEntries: [`/chat/${rootId}`],
				future: { v7_startTransition: true, v7_relativeSplatPath: true },
			},
			h(
				Routes,
				null,
				h(Route, {
					path: `/chat/${rootId}`,
					element: open && h(SideConversationPane, { rootId, tab }),
				}),
				h(Route, { path: "/chat/:agentId", element: h(ChatPage) }),
			),
		);
	}
	const { container, client, render } = await mount(t, Surface);
	t.after(() => {
		for (const post of posts) post.resolve(ok({}));
		Reflect.deleteProperty(window, "api");
		stores.forEach((store, i) => store.setState(initial[i], true));
	});
	client.setQueryData(desktopKeys.capabilities, caps);
	client.setQueryData(["server-health"], { online: true, snapshot: null });
	client.setQueryData(["credentials"], { keys: [] });
	await render({});
	const run = async (action) => {
		await act(async () => {
			action();
			await new Promise((resolve) => setImmediate(resolve));
		});
		await flush();
	};
	const hydrate = (n, entries) =>
		run(() => {
			const frame = (seq, type, payload) =>
				receive({
					kind: "data",
					data: JSON.stringify({
						session_id: sessionId,
						epoch: "bridge",
						seq,
						type,
						payload,
					}),
				});
			frame(n - 1, "open", { subscription_id: "a".repeat(32), gap: n > 2 });
			frame(n, "snapshot", snapshot(n, entries));
		});
	const field = () => container.querySelector('textarea[role="combobox"]');
	const write = (text) =>
		run(() => {
			const box = field();
			box.focus();
			Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set.call(box, text);
			box.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
	const failures = () => container.querySelectorAll("[data-undelivered]");
	const row = (index) =>
		container.querySelector(`[data-record-id="${messages[index].requestId}"]`);
	const attach = () =>
		run(() =>
			container
				.querySelector('[data-tour-tag="chat-input-attach-file-button"]')
				.click(),
		);
	await hydrate(2);
	assert.ok(!container.textContent.includes("Inherited context"));
	await write("Lost request");
	for (const i of [0, 1]) {
		await attach();
		await run(() =>
			field().dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Enter",
					cancelable: true,
					bubbles: true,
				}),
			),
		);
		assert.equal(messages[i].sessionId, sessionId);
		assert.equal(messages[i].images[0].data_b64, "YWJj");
		assert.equal(messages[i].files[0].name, `notes-${i}.txt`);
		await write(i ? "Keep my newer draft" : "Rejected request");
		await run(() =>
			i
				? posts[i].resolve(refused)
				: posts[i].reject(new Error("Connection lost")),
		);
		assert.equal(failures().length, i + 1);
	}
	await attach();
	const checkDraft = () => {
		assert.equal(field().value, "Keep my newer draft");
		assert.deepEqual(
			useConversationInputStore
				.getState()
				.inputByConversation[sessionId].attachments.map((chip) => chip.path),
			["/work/notes-2.txt", "/work/image.png"],
		);
	};
	checkDraft();
	const promote = [...container.querySelectorAll("button")].find((button) =>
		button.textContent.includes("Open as full conversation"),
	);
	assert.equal(promote.disabled, false);
	await run(() => promote.click());
	assert.equal(useCanonicalSessionsStore.getState().activeSessionId, sessionId);
	assert.equal(container.querySelector("[data-side-session]"), null);
	await hydrate(2);
	checkDraft();
	assert.ok(container.textContent.includes("Inherited context"));
	assert.equal(
		failures().length,
		2,
		"the full conversation must still expose both retries",
	);
	const replay = async (i) => {
		assert.ok(row(i).textContent.includes(messages[i].text));
		assert.ok(row(i).textContent.includes(messages[i].files[0].name));
		assert.ok(
			row(i)
				.querySelector("[data-user-media] img")
				.src.endsWith(messages[i].images[0].data_b64),
		);
		const retry = [...row(i).querySelectorAll("button")].find((button) =>
			button.textContent.includes("Send again"),
		);
		assert.equal(retry.getAttribute("aria-disabled"), null, `retry ${i}`);
		const count = messages.length;
		await run(() => retry.click());
		assert.equal(messages.length, count + 1);
		assert.deepEqual(messages.at(-1), messages[i]);
		return posts.at(-1);
	};
	// A second refusal must re-arm this row, not latch the full page in its
	// waiting state or push the old media into the user's new draft.
	const rejected = await replay(0);
	await run(() => rejected.resolve(refused));
	assert.equal(failures().length, 2);
	assert.equal(container.querySelector("[data-lo-working-line]"), null);
	checkDraft();
	const delivered = [];
	for (const i of [1, 0]) {
		const post = await replay(i);
		delivered.push({
			...user(messages[i].text),
			id: messages[i].requestId,
			journal_seq: delivered.length + 2,
		});
		// A lost acknowledgement may precede or follow the owner's row. In
		// either order its id must retire just that receipt, with no duplicate.
		const loseAck = () => run(() => post.reject(new Error("Lost ACK")));
		if (i === 1) {
			await loseAck();
			assert.equal(failures().length, 2);
		}
		await hydrate(2 + 2 * delivered.length, delivered);
		if (i === 0) await loseAck();
		assert.equal(failures().length, i);
		assert.equal(
			container.querySelectorAll(`[data-record-id="${messages[i].requestId}"]`)
				.length,
			1,
		);
		checkDraft();
	}
	assert.equal(messages.length, 5);
	assert.equal(useFailedSideSends.getState()[sessionId], undefined);
});

function reverseGeometry(
	t,
	{
		height = 400,
		width = () => 800,
		slotHeight = () => 72,
		minimum = () => 0,
	} = {},
) {
	// jsdom has no layout; model the real reverse-flex tail with a viewport and
	// slot heights. Spacers participate so the production DOM window stays on.
	const rect = (y, h) => new window.DOMRect(0, y, width(), h);
	const nodeHeight = (node) =>
		node.hasAttribute("data-lo-transcript-spacer")
			? Number.parseFloat(node.style.height)
			: slotHeight(node);
	const prototype = window.HTMLElement.prototype;
	const realRect = prototype.getBoundingClientRect;
	const realHeight = Object.getOwnPropertyDescriptor(
		window.Element.prototype,
		"clientHeight",
	).get;
	const geometry = t.mock.method(
		prototype,
		"getBoundingClientRect",
		function () {
			if (this.hasAttribute("data-lo-canonical-transcript"))
				return rect(0, height);
			if (this.hasAttribute("data-lo-transcript-entries")) {
				const h = Array.from(this.children).reduce(
					(sum, child) => sum + nodeHeight(child),
					0,
				);
				return rect(height - Math.max(h + 36, minimum()), h);
			}
			if (this.hasAttribute("data-lo-entry-key")) {
				let y = this.parentElement.getBoundingClientRect().top;
				for (
					let node = this.previousElementSibling;
					node;
					node = node.previousElementSibling
				)
					y += nodeHeight(node);
				return rect(y, nodeHeight(this));
			}
			return realRect.call(this);
		},
	);
	Object.defineProperty(prototype, "clientHeight", {
		configurable: true,
		get() {
			return this.hasAttribute("data-lo-canonical-transcript")
				? height
				: realHeight.call(this);
		},
	});
	t.after(() => {
		geometry.mock.restore();
		Reflect.deleteProperty(prototype, "clientHeight");
	});
}

// Capture the actual row on EVERY commit. A spacer can displace it for one
// layout pass, then remount the text without its latched rise or native Range.
async function windowHandoff(t, pairs) {
	const answerText = `Report: ${"The measured invoice total was correct. ".repeat(6).slice(0, 206)}`;
	const rows = recordsOf(
		Array.from({ length: pairs }, (_, i) => [
			user(`Prompt ${i}`),
			answer(answerText),
		]).flat(),
	);
	const answers = new Set(
		rows.filter((row) => row.kind === "assistant").map((row) => row.id),
	);
	const outer = window.innerHeight;
	window.innerHeight = 720;
	t.after(() => {
		window.innerHeight = outer;
	});
	const pane = { width: 572, answerHeight: 165.4, minimum: 0 };
	reverseGeometry(t, {
		height: 383,
		width: () => pane.width,
		minimum: () => pane.minimum,
		slotHeight: (node) =>
			answers.has(node.dataset.loEntryKey) ? pane.answerHeight : 110.4,
	});
	const frames = [];
	const { container, render } = await mount(t, (next) =>
		h(
			Profiler,
			{
				id: "window",
				onRender() {
					const node = container.querySelector(
						`[data-record-id="${next.transcript.records.at(-1).id}"]`,
					);
					frames.push({
						node,
						rising: node?.classList.contains("lo-transcript-arrival-rise"),
						selected: window.getSelection().toString(),
					});
				},
			},
			h(CanonicalTranscript, next),
		),
	);
	const containerRef = { current: null };
	const show = async (records, options = {}) => {
		frames.length = 0;
		await render({
			...props(null, records),
			conversationId: "synthetic-tail",
			containerRef,
			waiting: false,
			...options,
		});
		assert.ok(frames.length);
	};
	return { rows, show, frames, answerText, containerRef, pane };
}

test("crossing 40 to 41 slots keeps the rising echo through measured prefix correction", async (t) => {
	const { rows, show, frames, containerRef } = await windowHandoff(t, 20);
	await show(rows);
	assert.equal(containerRef.current.dataset.loDomWindow, "off");
	const [sent] = recordsOf([user("Check the count.")]);
	await show([...rows, { ...sent, local: true }], {
		waiting: true,
		starting: true,
		startingAfterId: rows.at(-1).id,
	});
	assert.equal(containerRef.current.dataset.loDomWindow, "on");
	const echo = frames[0].node;
	assert.ok(echo?.textContent.includes(sent.text));
	assert.ok(
		frames.every((f) => f.node === echo && f.rising),
		"one continuous rise on the original echo",
	);
});

test("a selection made before a two-row page fills to sixty survives every commit", async (t) => {
	const { rows, show, frames, answerText, containerRef } = await windowHandoff(
		t,
		30,
	);
	await show(rows.slice(-2));
	const tail = frames.at(-1).node;
	const walker = document.createTreeWalker(tail, NodeFilter.SHOW_TEXT);
	let text = walker.nextNode();
	while (text && text.textContent !== answerText) text = walker.nextNode();
	assert.ok(text);
	const range = document.createRange();
	range.selectNodeContents(text);
	range.getClientRects = () => [];
	range.getBoundingClientRect = () => new window.DOMRect(50, 50, 42, 20);
	const selection = window.getSelection();
	t.after(() => selection.removeAllRanges());
	await act(async () => {
		selection.removeAllRanges();
		selection.addRange(range);
		document.dispatchEvent(new Event("selectionchange"));
	});
	assert.equal(selection.toString().length, 214);
	await show(rows);
	assert.equal(containerRef.current.dataset.loDomWindow, "on");
	assert.ok(
		frames.every((f) => f.node === tail && f.selected === answerText),
		"the existing DOM Range stays on the same answer",
	);
	assert.equal(selection.toString(), answerText);
});

test("a wider pane keeps the prompt mounted while the send minimum still uses its old offset", async (t) => {
	const { rows, show, frames, containerRef, pane } = await windowHandoff(t, 29);
	await show(rows, { isSmallView: true });
	const [sent] = recordsOf([user("Check the count.")]);
	const live = [...rows, { ...sent, local: true }];
	await show(live, { isSmallView: true, waiting: true });
	const tail = frames.at(-1).node;
	assert.ok(tail);
	const area = containerRef.current.querySelector(
		"[data-lo-transcript-entries]",
	);
	// The send minimum uses the prompt's old prefix until its observer
	// remeasures the shell. Unmounting that shell strands the pane below it.
	const prompt = tail.closest("[data-lo-entry-key]");
	const measureMinimum = () =>
		prompt.getBoundingClientRect().top -
		area.getBoundingClientRect().top +
		0.75 * containerRef.current.clientHeight;
	pane.minimum = measureMinimum();
	pane.width = 810;
	pane.answerHeight = 98.2;
	await show(live, { waiting: true });
	assert.ok(
		area.getBoundingClientRect().bottom < 0,
		"the stale minimum is taller than the new column plus the viewport",
	);
	assert.ok(
		frames.every((f) => f.node === tail),
		"no empty commit during width recalibration",
	);
	assert.equal(containerRef.current.dataset.loDomWindow, "on");
	pane.minimum = measureMinimum();
	const slot = prompt.getBoundingClientRect();
	assert.ok(slot.bottom > 0 && slot.top < containerRef.current.clientHeight);
});

test("an existing conversation paints a sent row before and through the owner's acknowledgment", async (t) => {
	let view;
	function Session() {
		view = useCanonicalSessionStream(
			FRONTEND.session_id,
			true,
			true,
			FRONTEND.session_id,
			{ journalOrder: true },
		);
		return h(CanonicalTranscript, {
			...props(view.frontend ?? view.heldFrontend, []),
			transcript: view.transcript,
			status: view.status,
			waiting:
				view.frontend?.streaming ?? view.heldFrontend?.streaming ?? false,
		});
	}
	const { container, render } = await mount(t, Session);
	reverseGeometry(t);
	const id = "00000000-0000-4000-8000-000000000001";
	const text = "Synthetic just-sent message.";
	const generation = "synthetic-generation";
	const entries = Array.from({ length: 50 }, (_, i) => [
		user(`Synthetic message ${i}`),
		answer(`Synthetic final answer ${i}`),
	]).flat();
	const durableText = `${text} Confirmed fixture body.`;
	const durable = { ...user(durableText), id, journal_seq: entries.length + 1 };
	const frame = (seq, type, payload) => ({
		session_id: FRONTEND.session_id,
		epoch: "bridge",
		seq,
		type,
		payload,
	});
	const snapshot = (seq, entries, streaming, state = "ready") =>
		frame(seq, "snapshot", {
			frontend: {
				epoch: "owner",
				sequence: seq,
				snapshot: {
					...FRONTEND,
					epoch: "owner",
					sequence: seq,
					live_events: [],
					streaming,
				},
			},
			history: {
				entries,
				has_more: false,
				cursor_missing: false,
				journal_generation: generation,
				journal_order_state: state,
			},
		});
	const ok = (result) => ({ status: 200, body: { result } });
	const repair = Promise.withResolvers();
	let sought = 0;
	let receive;
	window.api = {
		desktop: {
			request: async (request) => {
				if (request.op === "config.get") return ok({ values: {} });
				if (request.op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				if (request.op === "sessions.history")
					return ok(snapshot(2, [], false, "building").payload.history);
				if (request.op !== "sessions.get") return ok({});
				if (!request.orderIds?.includes(id))
					return ok(snapshot(2, [], false, "building"));
				sought += 1;
				return ok(await repair.promise);
			},
			stream: {
				subscribe: (_args, onEvent) => {
					receive = onEvent;
					return { dispose() {} };
				},
			},
		},
	};
	t.after(() => {
		repair.resolve(snapshot(2, [], false, "building"));
		Reflect.deleteProperty(window, "api");
	});
	const deliver = async (...frames) => {
		await act(async () => {
			for (const f of frames)
				receive({ kind: "data", data: JSON.stringify(f) });
		});
		await flush();
	};
	const sentRows = () => container.querySelectorAll(`[data-record-id="${id}"]`);
	const thinking = () => container.querySelector("[data-lo-working-line]");
	await render({});
	await deliver(
		frame(1, "open", { subscription_id: "initial", gap: false }),
		snapshot(2, entries, false, "building"),
	);
	assert.equal(
		container.querySelector("[data-lo-dom-window]").dataset.loDomWindow,
		"on",
	);
	assert.equal(sentRows().length, 0);
	assert.equal(thinking(), null);

	await act(async () =>
		paintPendingSend(FRONTEND.session_id, { id, text, images: [] }),
	);
	await flush();
	assert.equal(sentRows().length, 1, "the echo paints before owner status");
	const row = sentRows()[0];
	assert.ok(row.textContent.includes(text));
	assert.equal(view.transcript.records.at(-1).id, id);
	assert.equal(
		sought,
		1,
		"the actual renderer GET requests the echo's ordinal",
	);

	await deliver(
		frame(3, "event", {
			type: "message_start",
			message: { id, role: "user", content: [{ text }] },
		}),
		frame(4, "frontend.update", {
			epoch: "owner",
			sequence: 4,
			changes: { streaming: true },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		}),
	);
	assert.ok(thinking()?.textContent.includes("Thinking"));
	assert.equal(sentRows().length, 1);
	assert.equal(
		sentRows()[0],
		row,
		"owner start uses the same node as the echo",
	);

	await act(async () => repair.resolve(snapshot(4, [durable], true)));
	await flush();
	assert.equal(
		view.transcript.records[view.transcript.index.get(id)].journalSeq,
		durable.journal_seq,
	);
	assert.ok(thinking()?.textContent.includes("Thinking"));
	assert.equal(
		sentRows().length,
		1,
		"an order-only acknowledgment must not displace the sent row from the window",
	);
	assert.equal(view.transcript.records.at(-1).id, id);
	assert.ok(
		!row.textContent.includes(durableText),
		"the repair was facts only",
	);

	await deliver(
		frame(5, "open", { subscription_id: "reconnect", gap: true }),
		snapshot(6, [durable], true),
	);
	assert.equal(sentRows().length, 1);
	assert.equal(
		sentRows()[0],
		row,
		"the reconnect's durable body keeps the already visible row",
	);
	assert.ok(row.textContent.includes(durableText));

	await deliver(
		frame(7, "event", {
			type: "journal_order_ready",
			journal_generation: generation,
			rows: entries.map(({ id }, index) => ({ id, journal_seq: index + 1 })),
		}),
	);
	assert.deepEqual(
		view.transcript.records.map(({ id }) => id),
		[...entries, durable].map(({ id }) => id),
	);
	assert.equal(sentRows().length, 1);

	await t.test(
		"a local note cannot hold a later send ahead of queued catch-up",
		async () => {
			const sent = {
				...user("Sent after the local note."),
				id: "00000000-0000-4000-8000-000000000002",
				journal_seq: durable.journal_seq + 2,
			};
			const queued = {
				...user("Earlier queued delivery."),
				id: "00000000-0000-4000-8000-000000000003",
				journal_seq: durable.journal_seq + 1,
			};
			await act(async () => view.addNote("Synthetic move receipt."));
			await flush();
			assert.ok(rowWith(container, "Synthetic move receipt."));
			await act(async () =>
				paintPendingSend(FRONTEND.session_id, {
					id: sent.id,
					text: "Sent after the local note.",
					images: [],
				}),
			);
			await flush();
			await deliver(
				frame(8, "open", { subscription_id: "sent-only", gap: true }),
				snapshot(9, [sent], true),
			);
			await deliver(
				frame(10, "open", { subscription_id: "incl-queued", gap: true }),
				snapshot(11, [queued, sent], true),
				frame(12, "event", {
					type: "journal_order_ready",
					journal_generation: generation,
					rows: [queued, sent].map(({ id, journal_seq }) => ({
						id,
						journal_seq,
					})),
				}),
			);
			const painted = container.querySelectorAll(
				`[data-record-id="${sent.id}"], [data-record-id="${queued.id}"]`,
			);
			assert.deepEqual(
				Array.from(painted, (node) => node.dataset.recordId),
				[queued.id, sent.id],
			);
		},
	);
});

test("a history grid waits for local placement without a false error or a transcript remount", async (t) => {
	const saved = useCanonicalSessionsStore.getState();
	const api = window.api;
	const reads = [];
	const sessionId = FRONTEND.session_id;
	const src = "/shots/retained.png";
	const placement = (locality) =>
		useCanonicalSessionsStore.setState({
			sessions: locality ? [{ session_id: sessionId, locality }] : [],
			placementFacts: {},
		});
	placement(null);
	window.api = {
		...api,
		readFileBytes: async (path) => {
			reads.push(path);
			return { success: true, data: new Uint8Array([1]) };
		},
	};
	t.after(() => {
		window.api = api;
		useCanonicalSessionsStore.setState(saved, true);
	});
	const { container, render } = await mount(t);
	const fallback = `![Still](${src})`;
	const text = `${fallback}\n\nFollowing paragraph.`;
	const message = answer(text);
	const page = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [message],
		has_more: false,
		cursor_missing: false,
		inline_ui: {
			version: 1,
			messages: {
				[message.id]: {
					version: 1,
					text,
					widgets: [
						{
							offset: 0,
							span: fallback.length,
							payload: {
								type: "image_grid",
								title: "Retained",
								images: [{ src }],
							},
						},
					],
				},
			},
		},
	});
	await render({ ...props(FRONTEND, page.records), conversationId: sessionId });
	const grid = container.querySelector("[data-lo-inline-ui='image_grid']");
	assert.ok(grid);
	assert.ok(container.textContent.includes("Following paragraph."));
	assert.ok(grid.querySelector('[data-state="loading"]'));
	assert.equal(grid.querySelector("[data-image-unavailable]"), null);
	assert.deepEqual(reads, []);
	await act(async () => placement("local"));
	assert.deepEqual(reads, [src]);
	assert.ok(grid.isConnected && grid.querySelector("img"));
	await act(async () => placement("remote"));
	assert.ok(grid.querySelector("[data-image-unavailable]"));
	assert.equal(grid.querySelector("img"), null);
	assert.deepEqual(reads, [src]);
});

test("a cold-opened mid-turn conversation's history does not arrive when its id lands with it", async (t) => {
	const { container, render } = await mount(t);
	// The stream before its first snapshot: no id, no rows.
	await render(props(null, []));
	// The first snapshot names the session and lands the history in one commit.
	const history = recordsOf([
		user("Question 0"),
		answer("Answer 0"),
		user("Question 1"),
		answer("Answer 1"),
		user("Question 2"),
	]);
	await render(props(FRONTEND, history));
	assert.match(container.textContent, /Question 2/);
	assert.deepEqual(arrivingTexts(container), []);
});

test("a new chat's echo keeps its node and its arrival through the id being learned", async (t) => {
	const { container, render } = await mount(t);
	await render(props(null, []));
	// The press paints the echo before the owner has named the session.
	const echo = recordsOf([user("Hello there")]);
	await render(props(null, echo));
	const before = rowWith(container, "Hello there");
	assert.ok(before, "the echo is painted");
	assert.equal(
		container.querySelectorAll(".lo-transcript-arrival-rise").length,
		1,
	);
	// The first snapshot names the session and carries the same row.
	await render(props(FRONTEND, echo));
	const risen = container.querySelectorAll(".lo-transcript-arrival-rise");
	assert.equal(risen.length, 1, "the echo is still arrival-classed");
	assert.ok(risen[0].textContent.includes("Hello there"));
	assert.ok(risen[0].isConnected);
	assert.equal(
		rowWith(container, "Hello there"),
		before,
		"the echo keeps its DOM node",
	);
});

async function mountOpeningTranscript(t) {
	const pane = await mount(t);
	window.api = {
		desktop: {
			request: async (req) => ({
				status: 200,
				body: {
					result:
						req.op === "config.get"
							? { values: {} }
							: { index: { state: "ready" }, checkpoints: [] },
				},
			}),
		},
	};
	t.after(() => Reflect.deleteProperty(window, "api"));
	return pane;
}

test("the first send stays mounted when create replaces a warm draft bridge", async (t) => {
	const { container, render } = await mountOpeningTranscript(t);
	const warm = { ...FRONTEND, session_id: "aa1234567890" };
	const draft = { pagingNewSession: true, pagingSessionId: null };
	const bound = { ...draft, pagingSessionId: FRONTEND.session_id };
	const [echo] = recordsOf([user("New conversation")]);
	const pending = [{ ...echo, local: true, provisional: true }];
	await render({ ...props(warm, []), ...draft });
	await render({ ...props(warm, pending), ...draft });
	const row = container.querySelector(".lo-transcript-arrival-rise");
	assert.ok(row);
	for (const frontend of [warm, null, FRONTEND]) {
		await render({ ...props(frontend, pending), ...bound });
		assert.ok(
			container.querySelector("[data-record-id]") === row,
			"the original row stays mounted",
		);
	}
	await render({ ...props(FRONTEND, [echo]), ...bound });
	assert.ok(
		container.querySelector("[data-record-id]") === row,
		"the original row stays mounted",
	);
	// A different, selected conversation still owns a new tree, even with a shared id.
	await render({ ...props(warm, [echo]), pagingSessionId: warm.session_id });
	assert.equal(row.isConnected, false);
});

test("only the known local opener can anchor a partial page", async (t) => {
	const { container, render } = await mountOpeningTranscript(t);
	const [earlier, first, reply] = recordsOf([
		user("Earlier"),
		user("Local"),
		answer("Reply"),
	]);
	const page = async (list, expected, options = {}) => {
		await render({
			...props(FRONTEND, list),
			pagingNewSession: true,
			pagingSessionId: FRONTEND.session_id,
			transcript: { ...transcriptOf(list), hasMore: true },
			...options,
		});
		assert.equal(
			!container
				.querySelector("[data-lo-transcript-content]")
				.classList.contains("mt-auto"),
			expected,
		);
		assert.ok(container.querySelector("[data-lo-older-history-slot] button"));
	};
	await page([first], false);
	const pending = [{ ...first, local: true, provisional: true }];
	await page(pending, true, {
		transcript: {
			...transcriptOf(pending),
			openingSendId: first.id,
			hasMore: true,
		},
	});
	await page([first], true);
	await page([first, reply], true);
	await page([first, reply], false, { paintComplete: false });
	await page([first, reply], false, {
		restoredScroll: { pinned: false, id: first.id, offset: 0 },
	});
	await page([earlier, first, reply], false);
	await page([first, reply], false);
});

async function mountOpeningSend(t, sessionId, { model, target } = {}) {
	const cwd = "/work/first-send";
	const caps = {
		desktop_available: true,
		features: {
			session_catalogue: 2,
			session_stream: 1,
			session_interrupt: 1,
			...(model ? { draft_preview: 1, draft_selection: 1 } : {}),
		},
	};
	const ok = (result) => ({ status: 200, body: { result } });
	let create = Promise.withResolvers();
	const posts = [];
	let receive;
	window.api = {
		desktop: {
			request: async (req) => {
				if (req.op === "capabilities") return ok(caps);
				if (req.op === "config.get") return ok({ values: {} });
				if (req.op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				if (req.op === "sessions.create") return create.promise;
				if (req.op === "sessions.message") {
					const receipt = Promise.withResolvers();
					posts.push({ ...req, receipt });
					return receipt.promise;
				}
				if (req.op === "sessions.history")
					return ok({ entries: [], has_more: false, cursor_missing: false });
				return ok({});
			},
			stream: {
				subscribe: (_args, onEvent) => {
					receive = onEvent;
					return { dispose() {} };
				},
			},
		},
	};
	const stores = [
		useCanonicalSessionsStore,
		useConversationInputStore,
		useCanvasStore,
	];
	const initial = stores.map((s) => s.getState());
	useCanonicalSessionsStore.setState({ cwd, fetchSessions: async () => {} });
	useCanonicalSessionsStore.getState().stageDraft(target, !target);
	const Surface = () =>
		h(
			MemoryRouter,
			{
				initialEntries: ["/chat"],
				future: { v7_startTransition: true, v7_relativeSplatPath: true },
			},
			h(
				Routes,
				null,
				h(Route, { path: "/chat", element: h(ChatPage) }),
				h(Route, { path: "/chat/:agentId", element: h(ChatPage) }),
			),
		);
	const { container, client, render } = await mount(t, Surface);
	t.after(() => {
		create.resolve(ok({ session_id: sessionId }));
		for (const post of posts) post.receipt.resolve(ok({}));
		Reflect.deleteProperty(window, "api");
		stores.forEach((store, i) => store.setState(initial[i], true));
	});
	// Start from a resolved draft, independent of network or timer ordering.
	if (model)
		client.setQueryData(draftPreviewKey({ cwd, target }), {
			epoch: "preview",
			sequence: 0,
			snapshot: { session_id: "", effective_model: model },
		});
	client.setQueryData(desktopKeys.capabilities, caps);
	client.setQueryData(["server-health"], { online: true, snapshot: null });
	client.setQueryData(["credentials"], { keys: [] });
	await render({});
	const run = async (action) => {
		await act(async () => {
			action();
			await new Promise((resolve) => setImmediate(resolve));
		});
		await flush();
	};
	const press = async (text) => {
		const field = container.querySelector('textarea[role="combobox"]');
		await run(() => {
			Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set.call(field, text);
			field.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		await run(() =>
			field.dispatchEvent(
				new window.KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}),
			),
		);
	};
	const bind = (id = sessionId) =>
		run(() => {
			create.resolve(
				ok({ session_id: id, binding: target ?? { kind: "none" } }),
			);
			create = Promise.withResolvers();
		});
	const receipt = (response = ok({})) =>
		run(() => posts.at(-1).receipt.resolve(response));
	const deliver = (seq, type, payload) =>
		run(() =>
			receive({
				kind: "data",
				data: JSON.stringify({
					session_id: sessionId,
					epoch: "bridge",
					seq,
					type,
					payload,
				}),
			}),
		);
	const open = async (
		history = { entries: [], has_more: false, cursor_missing: false },
	) => {
		await deliver(1, "open", { subscription_id: "a".repeat(32), gap: false });
		await deliver(2, "snapshot", {
			frontend: {
				epoch: "owner",
				sequence: 2,
				snapshot: {
					session_id: sessionId,
					epoch: "owner",
					sequence: 2,
					cwd: "/work/resolved",
					...(model ? { effective_model: model } : {}),
					...(target ? { active_team: target.name } : {}),
					conversation_title: "Milestones",
					live_events: [],
				},
			},
			history,
		});
	};
	return { container, run, press, bind, receipt, posts, deliver, open };
}

test("owner confirmation during first-send admission never unbinds the active panel", async (t) => {
	const sessionId = "fee123abc459";
	const { container, run, press, bind, posts, deliver, receipt, open } =
		await mountOpeningSend(t, sessionId, {
			target: { kind: "team", name: "reviewers" },
		});
	const adoption = Promise.withResolvers();
	window.api.console = { adoptPending: () => adoption.promise };
	t.after(() => adoption.resolve());
	const text = "Review a new project";
	await press(text);
	const row = container.querySelector('[data-record-kind="user"]');
	const log = container.querySelector("[data-lo-canonical-transcript]");
	const field = container.querySelector('textarea[role="combobox"]');
	const stable = () => {
		assert.ok(
			container.querySelector("[data-lo-canonical-transcript]") === log,
		);
		assert.ok(container.querySelector('[data-record-kind="user"]') === row);
		assert.ok(container.querySelector('textarea[role="combobox"]') === field);
	};
	await bind();
	await open();
	const { activeDraftKey } = useCanonicalSessionsStore.getState();
	const message = { id: posts[0].requestId, role: "user", content: [{ text }] };
	// The stream can accept the send before HTTP returns. Hold the desktop
	// console handoff across the receipt so the intermediate frame is observable.
	await deliver(3, "event", { type: "message_start", message });
	stable();
	await receipt();
	stable();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[activeDraftKey]?.sessionId,
		sessionId,
	);
	await run(() => adoption.resolve());
	const promoted = useCanonicalSessionsStore.getState();
	assert.equal(promoted.activeSessionId, sessionId);
	assert.equal(promoted.activeDraftKey, null);
	assert.equal(promoted.drafts[activeDraftKey], undefined);
	stable();
});

for (const confirmed of [true, false]) {
	test(`a delayed console handoff preserves a fresh team draft when HTTP finishes ${confirmed ? "first" : "last"}`, async (t) => {
		const sessionId = confirmed ? "fee123abc461" : "fee123abc462";
		const nextId = confirmed ? "fee123abc463" : "fee123abc464";
		const target = { kind: "team", name: "reviewers" };
		const { run, press, bind, posts, deliver, receipt, open } =
			await mountOpeningSend(t, sessionId, { target });
		const adoption = Promise.withResolvers();
		window.api.console = { adoptPending: () => adoption.promise };
		t.after(() => adoption.resolve());
		const state = useCanonicalSessionsStore.getState;
		const text = "Review a new project";
		await press(text);
		await bind();
		await open();
		const message = {
			id: posts[0].requestId,
			role: "user",
			content: [{ text }],
		};
		await deliver(3, "event", { type: "message_start", message });
		if (confirmed) await receipt();

		// Returning to this team moves the admitted request aside. Its former
		// key now names a fresh draft, even if the next prompt is identical.
		await run(() => state().stageDraft({ kind: "team", name: "away" }));
		await run(() => state().stageDraft(target));
		const active = state().activeDraftKey;
		const fresh = state().drafts[active];
		assert.equal(fresh.sessionId, undefined);
		const inputs = useConversationInputStore.getState;
		await run(() => inputs().setComposerText(active, "Fresh edits"));
		await run(() => adoption.resolve());
		if (!confirmed) await receipt();
		assert.equal(state().activeDraftKey, active);
		assert.equal(
			inputs().inputByConversation[active]?.currentInput,
			"Fresh edits",
		);
		assert.equal(
			state().drafts[active]?.createRequestId,
			fresh.createRequestId,
		);
		assert.ok(
			!Object.values(state().drafts).some(
				(draft) => draft.sessionId === sessionId,
			),
		);

		await press(text);
		await bind(nextId);
		assert.equal(posts.length, 2);
		assert.equal(posts[1].sessionId, nextId);
		assert.notEqual(posts[1].requestId, posts[0].requestId);
		await receipt();
	});
}

test("a team's long opening prompt stays readable across binding and a one-frame stream handoff", async (t) => {
	const model = {
		provider: "openai",
		model_id: "gpt-5",
		display_name: "GPT-5",
		reasoning: true,
		reasoning_effort: "high",
		reasoning_efforts: ["low", "medium", "high"],
	};
	const { container, run, press, bind, receipt, deliver, open } =
		await mountOpeningSend(t, "fee123abc457", {
			model,
			target: { kind: "team", name: "reviewers" },
		});
	const pickers = () => container.querySelector(".composer-dock-pickers");
	const strip = () => container.querySelector("[data-lo-session-strip-held]");
	const log = () => container.querySelector("[data-lo-canonical-transcript]");
	const user = () => container.querySelector('[data-record-kind="user"]');
	const checkModel = () => {
		assert.ok(pickers()?.textContent.includes("GPT-5"));
		assert.ok(pickers()?.textContent.includes("High"));
	};
	checkModel();
	const text = "Review all the following changes.\n".repeat(40).trim();
	await press(text);
	const row = user();
	assert.ok(row?.matches("[data-lo-opening-echo].lo-transcript-arrival-rise"));
	const stable = () => {
		assert.ok(row === user(), "the opening prompt stays in place");
		assert.ok(
			!container
				.querySelector("[data-lo-transcript-content]")
				.classList.contains("mt-auto"),
		);
		assert.ok(!log().textContent.includes("Reconnecting"));
		assert.ok(!strip()?.textContent.includes("Last reading"));
		checkModel();
	};
	stable();
	await bind();
	stable();
	await receipt();
	stable();
	assert.ok(container.querySelector("[data-lo-session-strip-draft]"));
	await open();
	stable();
	assert.ok(!container.querySelector("[data-lo-session-strip-draft]"));

	// Exercise real gap handling, keeping the transport's stale qualification
	// even while the two visible labels yield to the opening wait line.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		await deliver(3, "gap", {});
		assert.ok(strip());
		stable();
		// A reconnect can page just the team context, invisible above the local
		// prompt. History is still owed while the owner adopts the user's row.
		const partial = {
			entries: [
				entry({
					id: "test-context",
					kind: "custom",
					custom_type: "team_rederivation_notice",
					role: "user",
					content: [{ type: "text", text: "Internal context" }],
				}),
			],
			has_more: true,
			cursor_missing: false,
		};
		await open(partial);
		assert.ok(!strip());
		stable();
		assert.ok(log().querySelector("[data-lo-older-history-slot] button"));
		await run(() => t.mock.timers.tick(200));
		stable();
		await deliver(4, "gap", {});
		stable();
		await run(() => t.mock.timers.tick(200));
		assert.ok(log().textContent.includes("Reconnecting"));
		assert.ok(strip().textContent.includes("Last reading"));
		await open(partial);
		stable();
	} finally {
		t.mock.timers.reset();
	}
	const foot = () => container.querySelector("[data-lo-transcript-foot]");
	assert.ok(foot().textContent.includes("waiting for the agent"));
	const message = {
		id: row.dataset.recordId,
		role: "user",
		content: [{ text }],
	};
	await deliver(5, "event", { type: "message_start", message });
	stable();
	await deliver(6, "frontend.update", {
		epoch: "owner",
		sequence: 6,
		changes: { streaming: true },
		job_trajectory_appends: {},
		job_trajectory_replacements: [],
	});
	assert.ok(foot().textContent.includes("Thinking"));
	stable();
	assert.ok(log().querySelector("[data-lo-older-history-slot] button"));
	await deliver(7, "event", {
		type: "history_delta",
		reset: true,
		messages: [
			{
				id: "context",
				role: "user",
				custom_type: "team_rederivation_notice",
				content: [{ text: "Internal context" }],
			},
			message,
		],
	});
	stable();
	assert.equal(log().querySelectorAll("[data-record-kind]").length, 1);
	assert.ok(!log().textContent.includes("Internal context"));
	await deliver(8, "event", {
		type: "message_end",
		message: {
			id: "live-answer",
			role: "assistant",
			content: [{ text: "Review complete" }],
			stop_reason: "stop",
		},
	});
	stable();
	await deliver(9, "gap", {});
	assert.ok(
		log().textContent.includes("Reconnecting"),
		"ordinary gaps still speak immediately",
	);
	assert.ok(strip().textContent.includes("Last reading"));
});

test("a new chat keeps its prompt and directory from receipt through owner recovery", async (t) => {
	const { container, run, press, bind, receipt, posts, deliver, open } =
		await mountOpeningSend(t, "fee123abc456");
	const text = "Plan the next milestone";
	const shelf = () =>
		container.querySelector("[data-lo-composer-shelf]").textContent;
	const splash = () => container.querySelector("[data-lo-empty-mark]");
	assert.ok(splash());
	await press(text);
	const row = container.querySelector('[data-record-kind="user"]');
	assert.ok(row?.textContent.includes(text));
	const check = () => {
		assert.ok(!splash());
		assert.ok(!container.querySelector("[data-lo-conversation-loading]"));
		const users = container.querySelectorAll('[data-record-kind="user"]');
		assert.equal(users.length, 1);
		assert.ok(users[0] === row, "the first message keeps its DOM node");
		assert.equal(
			container.querySelector("[data-lo-transcript-content]").style.minHeight,
			"",
		);
	};
	check();
	await bind();
	const [posted] = posts;
	assert.equal(posted.requestId, row.dataset.recordId);
	check();
	await run(() =>
		useCanonicalSessionsStore.setState({ cwd: "/work/unrelated" }),
	);
	await receipt();
	check();
	assert.ok(shelf().includes("first-send"));
	await open();
	check();
	assert.ok(shelf().includes("resolved"));
	await deliver(3, "event", {
		type: "history_delta",
		reset: true,
		messages: [],
	});
	check();
	await deliver(4, "event", {
		type: "message_start",
		message: { id: posted.requestId, role: "user", content: [{ text }] },
	});
	check();
	// Once an answer has retired the wait line, losing the user row would
	// actually collapse the pane and bring back the new-chat greeting.
	await deliver(5, "event", {
		type: "message_end",
		message: {
			id: "live-answer",
			role: "assistant",
			content: [{ text: "An early answer" }],
			stop_reason: "stop",
		},
	});
	assert.ok(container.textContent.includes("An early answer"));
	await deliver(6, "event", {
		type: "history_delta",
		reset: true,
		messages: [],
	});
	assert.ok(!container.textContent.includes("An early answer"));
	check();
	await deliver(7, "event", {
		type: "history_delta",
		reset: true,
		messages: [{ id: posted.requestId, role: "user", content: [{ text }] }],
	});
	check();
	await run(() =>
		useCanonicalSessionsStore.getState().setActiveSession("abc993abc456"),
	);
	assert.equal(row.isConnected, false);
	assert.ok(!shelf().includes("first-send") && !shelf().includes("resolved"));
});

for (const scenario of ["bound retry", "pending follow-up"]) {
	test(`the opening row survives recovery after a ${scenario}`, async (t) => {
		const retry = scenario === "bound retry";
		const { container, run, press, bind, receipt, posts, deliver, open } =
			await mountOpeningSend(t, retry ? "fee123abc459" : "fee123abc460");
		const text = "First accepted prompt";
		const users = () => container.querySelectorAll('[data-record-kind="user"]');
		await press(text);
		const row = users()[0];
		await bind();
		await open();
		const id = posts[0].requestId;
		assert.equal(row.dataset.recordId, id);
		if (retry) {
			await receipt({
				status: 503,
				body: { detail: { code: "unavailable", text: "Synthetic refusal" } },
			});
			const again = [...row.querySelectorAll("button")].find(
				(button) => button.textContent.trim() === "Send again",
			);
			assert.ok(again && !again.disabled);
			await run(() => again.click());
			assert.equal(posts.length, 2);
			assert.equal(posts[1].requestId, id, "retry reuses the opening request");
		}
		await receipt();
		const opening = { id, role: "user", content: [{ text }] };
		await deliver(3, "event", { type: "message_start", message: opening });
		await deliver(4, "event", {
			type: "message_end",
			message: {
				id: "answer",
				role: "assistant",
				content: [{ text: "Early answer" }],
				stop_reason: "stop",
			},
		});
		assert.ok(container.textContent.includes("Early answer"));
		assert.ok(users()[0] === row);
		const followUp = "Follow-up before history";
		if (!retry) {
			await press(followUp);
			assert.equal(posts.length, 2);
			assert.notEqual(posts[1].requestId, id);
			assert.equal(users().length, 2);
		}
		await deliver(5, "event", {
			type: "history_delta",
			reset: true,
			messages: [],
		});
		try {
			assert.equal(users().length, 1, "only the opening request is protected");
			assert.ok(users()[0] === row, "the original DOM node remains mounted");
			assert.ok(!container.querySelector("[data-lo-empty-mark]"));
			assert.equal(
				container.querySelector("[data-lo-transcript-content]").style.minHeight,
				"",
			);
		} finally {
			if (!retry) await receipt();
		}
		const messages = [{ ...opening, content: [{ text: "Owner version" }] }];
		if (!retry)
			messages.push({
				id: posts[1].requestId,
				role: "user",
				content: [{ text: followUp }],
			});
		await deliver(6, "event", { type: "history_delta", reset: true, messages });
		assert.equal(users().length, messages.length);
		assert.ok(users()[0] === row && row.textContent.includes("Owner version"));
	});
}

test("a late admission refusal releases the opening hold before a reset", async (t) => {
	const { container, press, bind, posts, deliver, open } =
		await mountOpeningSend(t, "fee123abc458");
	await press("Not admitted");
	await bind();
	await open();
	const request = { request_id: posts[0].requestId };
	await deliver(3, "admission.accepted", request);
	await deliver(4, "admission.failed", {
		...request,
		code: "runtime_refused",
		detail: "Late refusal",
	});
	assert.ok(container.textContent.includes("Late refusal"));
	await deliver(5, "event", {
		type: "history_delta",
		reset: true,
		messages: [],
	});
	assert.equal(container.querySelector('[data-record-kind="user"]'), null);
});

test("an owner reset drops a refused first prompt after a different send", async (t) => {
	const { container, press, bind, receipt, posts, deliver, open } =
		await mountOpeningSend(t, "fee123abc457");
	await press("Old refused prompt");
	await bind();
	await open();
	await receipt({
		status: 422,
		body: { detail: { code: "invalid_input", text: "Synthetic refusal" } },
	});
	assert.ok(container.textContent.includes("Synthetic refusal"));
	// Type a new payload directly: Edit would remove the old echo itself.
	const text = "Different prompt";
	await press(text);
	assert.equal(posts.length, 2);
	assert.notEqual(posts[0].requestId, posts[1].requestId);
	await receipt();
	const message = { id: posts[1].requestId, role: "user", content: [{ text }] };
	await deliver(3, "event", { type: "message_start", message });
	await deliver(4, "event", {
		type: "history_delta",
		reset: true,
		messages: [message],
	});
	const users = container.querySelectorAll('[data-record-kind="user"]');
	assert.equal(users.length, 1);
	assert.equal(users[0].dataset.recordId, message.id);
	assert.ok(users[0].textContent.includes(text));
	assert.ok(!container.textContent.includes("Old refused prompt"));
});

test("a genuinely new row after the id is learned still arrives", async (t) => {
	const { container, render } = await mount(t);
	await render(props(null, []));
	const entries = [user("Question 0"), answer("Answer 0")];
	await render(props(FRONTEND, recordsOf(entries)));
	assert.deepEqual(arrivingTexts(container), []);
	const live = recordsOf([...entries, user("A brand new message")]);
	await render(props(FRONTEND, live));
	const texts = arrivingTexts(container);
	assert.equal(texts.length, 1);
	assert.match(texts[0], /A brand new message/);
});

test("a live tool row fades in without inheriting the user's rise", async (t) => {
	const { container, render } = await mount(t);
	const prior = recordsOf([user("Make some music")]);
	await render(props(FRONTEND, prior));
	// A pending music call stays inline rather than folding into the action
	// summary, so this checks the actual tool row's class, not the fold's.
	const live = applyEvent(EMPTY_TRANSCRIPT, {
		type: "tool_execution_start",
		tool_call_id: "call-1",
		tool_name: "generate_music",
		args: { prompt: "A short piano loop" },
	});
	await render(props(FRONTEND, [...prior, ...live.records]));
	const tool = container.querySelector('[data-record-kind="tool"]');
	assert.ok(tool, "the live tool is painted");
	assert.ok(tool.matches(".lo-transcript-arrival"), "the tool fades in");
	assert.ok(
		!tool.matches(".lo-transcript-arrival-rise"),
		"the tool never rises",
	);
});

test("reconnect catch-up does not animate, but a subsequent live append does", async (t) => {
	const { container, render } = await mount(t);
	const first = recordsOf([user("Original question")]);
	const recovered = recordsOf([
		user("Catch-up question"),
		answer("Catch-up answer"),
	]);
	await render(props(FRONTEND, first));
	await render({ ...props(FRONTEND, first), status: "reconnecting" });
	await render(props(FRONTEND, [...first, ...recovered]));
	assert.ok(container.textContent.includes("Catch-up question"));
	assert.deepEqual(arrivingTexts(container), []);

	const record = recordsOf([answer("First live text")])[0];
	const live = { ...record, complete: false, streaming: true };
	await render(props(FRONTEND, [...first, ...recovered, live]));
	const painted = container.querySelector(".lo-stream-ink");
	assert.equal(painted?.textContent, "First live text");
	assert.deepEqual(
		arrivingTexts(container),
		[],
		"the answer itself never gets a parent entrance",
	);

	// A later flush must not restart the first ink's animation or fade its
	// parent. Only newly appended text gets a new ink span.
	const row = painted.closest('[data-record-kind="assistant"]');
	assert.ok(row, "the first ink belongs to an assistant row");
	await render(
		props(FRONTEND, [
			...first,
			...recovered,
			{ ...live, text: `${live.text} plus fresh ink` },
		]),
	);
	const [previous, ...fresh] = container.querySelectorAll(".lo-stream-ink");
	assert.equal(previous, painted, "already painted ink keeps its node");
	assert.equal(previous.textContent, "First live text");
	assert.deepEqual(
		fresh.map((span) => span.textContent),
		[" plus fresh ink"],
	);
	assert.ok(row.isConnected);
	assert.ok(!row.matches(ARRIVAL), "the painted assistant parent stays static");

	await render(
		props(FRONTEND, [
			...first,
			...recovered,
			{ ...record, text: "End uses final text" },
		]),
	);
	assert.ok(container.textContent.includes("End uses final text"));
	assert.equal(container.querySelector(".lo-stream-ink"), null);
});

test("a 300-character delta is on screen in the commit it arrives in and starts fading immediately", async (t) => {
	// Regression for the paced reveal (removed): it painted ~48 chars of a burst
	// and drained the rest over ~0.25 s, then kept ~140 ms of backlog for the
	// rest of the stream. Every received character must be in the DOM at once.
	const { container, render } = await mount(t);
	const first = recordsOf([user("Write it")]);
	await render(props(FRONTEND, first));
	const record = recordsOf([answer("Opening")])[0];
	const live = { ...record, complete: false, streaming: true };
	await render(props(FRONTEND, [...first, live]));
	const burst = Array.from({ length: 50 }, (_, i) => `burst${i}`).join(" ");
	assert.ok(burst.length >= 300);
	await render(
		props(FRONTEND, [...first, { ...live, text: `Opening ${burst}` }]),
	);
	const row = container.querySelector('[data-record-kind="assistant"]');
	assert.equal(
		row.textContent.replace(/\s+/g, " ").includes(`Opening ${burst}`),
		true,
		"the whole burst is in the DOM in its own commit",
	);
	const starts = [...row.querySelectorAll(".lo-stream-ink")].map((span) => [
		span.textContent,
		Number.parseFloat(span.style.animationDelay || "0"),
	]);
	assert.deepEqual(starts, [
		["Opening", 0],
		[` ${burst}`, 0],
	]);
	// The settle is the authoritative static render: no ink left.
	await render(
		props(FRONTEND, [...first, { ...record, text: `Opening ${burst}` }]),
	);
	assert.equal(container.querySelector(".lo-stream-ink"), null);
	assert.ok(container.textContent.includes(burst));
});

test("selection toolbar Start side conversation opens an unstarted draft with staged quote, focuses child composer, and upgrades cleanly on first send", async (t) => {
	const rootId = "12345678sel1";
	const forkedId = "12345678sel2";
	const priorSessions = useCanonicalSessionsStore.getState();
	const priorInputs = useConversationInputStore.getState();
	const priorCanvas = useCanvasStore.getState();
	useCanonicalSessionsStore.setState({
		activeSessionId: rootId,
		activeDraftKey: null,
		sessionsById: { [rootId]: { title: "Main chat" } },
	});
	useConversationInputStore.getState().setComposerText(rootId, "Parent draft");
	useCanvasStore.getState().resetConversationCanvas(rootId);

	const capabilities = {
		desktop_available: true,
		features: { side_conversations: 1, journal_order: 1, input_mode: 1 },
	};
	const ok = (result) => ({ status: 200, body: { result } });
	const rpcCalls = [];
	let receiveSide;
	window.api = {
		desktop: {
			stream: {
				subscribe: (_args, fn) => {
					receiveSide = fn;
					return { dispose() {} };
				},
			},
			request: async (req) => {
				rpcCalls.push(req);
				if (req.op === "capabilities") return ok(capabilities);
				if (req.op === "config.get") return ok({ values: {} });
				if (req.op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				if (req.op === "sessions.history")
					return ok({ entries: [], has_more: false, cursor_missing: false });
				if (req.op === "sessions.get")
					return ok({
						type: "snapshot",
						payload: {
							frontend: {
								epoch: "owner",
								sequence: 1,
								snapshot: {
									...FRONTEND,
									session_id: req.sessionId,
									epoch: "owner",
									sequence: 1,
									live_events: [],
									streaming: false,
								},
							},
							history: { entries: [], has_more: false, cursor_missing: false },
						},
					});
				if (req.op === "sessions.side.create") {
					return ok({
						data: {
							type: "side_snapshot",
							session_id: forkedId,
							parent_id: req.sessionId,
							cut_entry_id: "hidden-parent-cut",
							first_child_seq: 10,
						},
					});
				}
				if (req.op === "sessions.message") return ok({});
				return ok({});
			},
		},
	};
	t.after(() => {
		window.getSelection()?.removeAllRanges();
		Reflect.deleteProperty(window, "api");
		useCanonicalSessionsStore.setState(priorSessions, true);
		useConversationInputStore.setState(priorInputs, true);
		useCanvasStore.setState(priorCanvas, true);
	});

	const mainRecords = recordsOf([
		user("Ask about caching strategy"),
		answer("The cache invalidation pipeline uses generational keys."),
	]);
	const selectSubstring = (node, substr) => {
		const idx = node.textContent.indexOf(substr);
		assert.ok(idx >= 0, `substring ${substr} not found in ${node.textContent}`);
		const range = document.createRange();
		range.setStart(node, idx);
		range.setEnd(node, idx + substr.length);
		range.getClientRects = () => [
			{ top: 100, left: 40, right: 200, bottom: 120, width: 160, height: 20 },
		];
		range.getBoundingClientRect = () => ({
			top: 100,
			left: 40,
			right: 200,
			bottom: 120,
			width: 160,
			height: 20,
		});
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		document.dispatchEvent(new window.Event("selectionchange"));
	};

	function Workspace({ sideEnabled }) {
		const conv = useCanvasStore((s) => s.conversations[rootId]);
		const activeTab = conv?.tabs.find((item) => item.id === conv.activeTabId);
		return h(
			MemoryRouter,
			{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
			h(
				"div",
				{ id: "main-pane" },
				h(CanonicalTranscript, {
					...props({ ...FRONTEND, session_id: rootId }, mainRecords),
					conversationId: rootId,
					waiting: false,
					sideConversation: sideEnabled
						? { rootId, parentId: rootId }
						: undefined,
				}),
				h(MessageInput, {
					conversationId: rootId,
					paneHasSession: true,
					messages: [],
					isLoading: false,
					onSendMessage: () => assert.fail("main composer must not submit"),
				}),
			),
			activeTab?.kind === "side" &&
				h(SideConversationPane, {
					key: activeTab.id,
					rootId,
					tab: activeTab,
					isSmallView: false,
				}),
		);
	}

	const { container, client, render } = await mount(t, Workspace);
	client.setQueryData(desktopKeys.capabilities, capabilities);

	// 1. Gating: hidden when sideConversation target is absent (draft/remote/temp/unsupported).
	await render({ sideEnabled: false });
	const assistantTextNode = [
		...container.querySelectorAll("#main-pane p"),
	].find((p) => p.textContent.includes("generational keys"))?.firstChild;
	assert.ok(assistantTextNode);
	await act(async () => {
		selectSubstring(assistantTextNode, "generational keys");
	});
	await flush();
	const gatedToolbar = container.querySelector("[data-lo-quote-toolkit]");
	assert.ok(
		gatedToolbar,
		"selection toolbar renders when prose is highlighted",
	);
	assert.equal(
		gatedToolbar.querySelector('button[aria-label="Start side conversation"]'),
		null,
		"Start side conversation button is hidden when side conversations are unavailable",
	);

	// 2. Visible when sideConversation is enabled (both assistant AND user turns).
	await render({ sideEnabled: true });
	const sideBtn = container.querySelector(
		'[data-lo-quote-toolkit] button[aria-label="Start side conversation"]',
	);
	assert.ok(
		sideBtn,
		"Start side conversation button appears on assistant selection",
	);

	// Also verify user turn offers Start side conversation (even though Quote is hidden).
	const userTextNode = [...container.querySelectorAll("#main-pane p")].find(
		(p) => p.textContent.includes("caching strategy"),
	)?.firstChild;
	assert.ok(userTextNode);
	await act(async () => {
		selectSubstring(userTextNode, "caching strategy");
	});
	await flush();
	assert.ok(
		container.querySelector(
			'[data-lo-quote-toolkit] button[aria-label="Start side conversation"]',
		),
		"Start side conversation button also appears on user selection",
	);

	// Highlight assistant excerpt again and click Start side conversation.
	await act(async () => {
		selectSubstring(assistantTextNode, "generational keys");
	});
	await flush();
	const assistantSideBtn = container.querySelector(
		'[data-lo-quote-toolkit] button[aria-label="Start side conversation"]',
	);
	assert.ok(assistantSideBtn);
	await act(async () => {
		assistantSideBtn.click();
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	// Zero backend fork calls happened on click!
	assert.equal(
		rpcCalls.filter((c) => c.op === "sessions.side.create").length,
		0,
		"clicking Start side conversation must open a draft tab without creating a backend session",
	);
	const draftTab = useCanvasStore
		.getState()
		.conversations[rootId]?.tabs.find((item) => item.kind === "side");
	assert.ok(
		draftTab && draftTab.sessionId === null,
		"draft side tab is active",
	);
	assert.equal(rightCanvasTabLabel(draftTab), "New side conversation");

	// Draft pane is mounted, quote is staged in draft composer (not main), and focus is in draft composer.
	const draftPane = container.querySelector("[data-side-draft]");
	assert.ok(draftPane, "draft side pane mounted");
	const mainField = container.querySelector(
		'#main-pane textarea[role="combobox"]',
	);
	const draftField = draftPane.querySelector('textarea[role="combobox"]');
	assert.equal(
		mainField.value,
		"Parent draft",
		"main composer stays untouched",
	);
	assert.equal(
		useConversationInputStore.getState().inputByConversation[draftTab.id]
			?.replies?.[0]?.text,
		"generational keys",
		"highlighted excerpt is staged as inline quote in draft side composer",
	);
	assert.ok(
		document.activeElement === draftField,
		"focus lands in draft side composer, not main composer",
	);
	assert.equal(
		draftField.selectionStart,
		draftField.value.length,
		"caret is positioned after staged inline quote",
	);

	// 3. Typing additional context and submitting forks ONCE, upgrades tab in place,
	//    and shows ONLY the side turn even when a cold building snapshot lands.
	const withContext = `${draftField.value}How do generations rotate?`;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			window.HTMLTextAreaElement.prototype,
			"value",
		).set.call(draftField, withContext);
		draftField.setSelectionRange(withContext.length, withContext.length);
		draftField.dispatchEvent(new window.Event("input", { bubbles: true }));
		await new Promise((resolve) => setImmediate(resolve));
	});
	await act(async () => {
		draftField.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	assert.equal(
		rpcCalls.filter((c) => c.op === "sessions.side.create").length,
		1,
		"first send forks parent exactly once",
	);
	const sentMsg = rpcCalls.find((c) => c.op === "sessions.message");
	assert.ok(sentMsg, "first message sent to newly forked child session");
	assert.equal(sentMsg.sessionId, forkedId);
	assert.ok(sentMsg.text.includes("generational keys"));
	assert.ok(sentMsg.text.includes("How do generations rotate?"));
	assert.equal(
		useCanvasStore.getState().conversations[rootId].activeTabId,
		`side:${forkedId}`,
		"draft tab upgraded in place to live side session",
	);
	const upgradedLiveTab = useCanvasStore
		.getState()
		.conversations[rootId].tabs.find((item) => item.id === `side:${forkedId}`);
	assert.equal(
		upgradedLiveTab?.title,
		"How do generations rotate?",
		"quote + typed context uses typed context as tab title",
	);
	assert.equal(
		useConversationInputStore.getState().inputByConversation[draftTab.id],
		undefined,
		"F4: submitting a draft side conversation leaves no resurrected side:draft:* row",
	);
	assert.equal(container.querySelector("[data-side-draft]"), null);

	// Cold building snapshot with inherited parent rows & collapsed_segment lands on the new side stream.
	await act(async () => {
		const frame = (seq, type, payload) =>
			receiveSide({
				kind: "data",
				data: JSON.stringify({
					session_id: forkedId,
					epoch: "bridge",
					seq,
					type,
					payload,
				}),
			});
		frame(1, "open", { subscription_id: "d".repeat(32), gap: false });
		frame(2, "snapshot", {
			frontend: {
				epoch: "owner",
				sequence: 2,
				snapshot: {
					...FRONTEND,
					session_id: forkedId,
					epoch: "owner",
					sequence: 2,
					live_events: [],
					streaming: true,
				},
			},
			history: {
				condensed: true,
				condensed_state: "streaming",
				journal_order_state: "building",
				has_more: true,
				cursor_missing: false,
				entries: [
					user("Inherited parent question"),
					answer("Inherited parent answer"),
				],
				collapsed_segments: [
					{
						id: "seg-span:inh-1",
						segment_key: "seg:inh-1",
						first_id: "inh-1",
						span_start_id: "inh-1",
						span_end_id: "inh-2",
						first_ts: TS + 1,
						last_ts: TS + 2,
						row_count: 2,
						paintable_count: 2,
						saw_work: true,
						is_step: true,
						closes_quietly: false,
						quiet_close_id: null,
						after_answer: false,
						completed: true,
						has_narration_rows: false,
						all_cross_session: false,
						label_kind: null,
						action_count: 1,
						failed_count: 0,
						worked_seconds: 1,
						partial: false,
						complete: true,
						cross_session_action_count: 0,
						cross_session_worked_seconds: null,
						action_buckets: [{ name: "bash", count: 1 }],
						group: null,
						internal: null,
						media: [],
						media_count: 0,
						stamp_ts: TS + 2,
						carries_turn_head: false,
					},
				],
			},
		});
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	const liveSide = container.querySelector(`[data-side-session="${forkedId}"]`);
	assert.ok(liveSide);
	assert.ok(
		liveSide.textContent.includes("How do generations rotate?"),
		"child side question renders at top",
	);
	assert.ok(
		!liveSide.textContent.includes("Inherited parent question"),
		"inherited parent user row must never leak",
	);
	assert.ok(
		!liveSide.textContent.includes("Inherited parent answer"),
		"inherited parent answer must never leak",
	);
});

test("LinkToolkit offers Start side conversation only when quoteAvailable is true and sideConversation is enabled", async (t) => {
	const rootId = "12345678lnk1";
	function LinkHost({ quoteAvailable, sideEnabled }) {
		const turnRef = { current: null };
		return h(
			"div",
			{
				ref: (el) => {
					turnRef.current = el;
				},
			},
			h(
				"a",
				{
					id: "test-link",
					href: "https://example.com",
					"data-lo-kind": "url",
					"data-lo-target": "https://example.com",
				},
				"example.com",
			),
			h(LinkToolkitMount, { quoteAvailable, sideEnabled }),
		);
	}
	function LinkToolkitMount({ quoteAvailable, sideEnabled }) {
		const el = document.getElementById("test-link");
		if (!el) return null;
		return h(LinkToolkit, {
			conversationId: rootId,
			turnRef: { current: el.parentElement },
			subject: el,
			quoteAvailable,
			onDismiss: () => {},
			sideConversation: sideEnabled ? { rootId, parentId: rootId } : undefined,
		});
	}
	const { container, render } = await mount(t, LinkHost);
	await render({ quoteAvailable: false, sideEnabled: true });
	await render({ quoteAvailable: false, sideEnabled: true });
	assert.equal(
		container.querySelector(
			'[data-lo-link-toolbar] button[aria-label="Start side conversation"]',
		),
		null,
		"hover-only link toolbar stays uncluttered without Start side conversation",
	);
	await render({ quoteAvailable: true, sideEnabled: true });
	const linkToolbarButtons = [
		...container.querySelectorAll("[data-lo-link-toolbar] button"),
	].map((button) => button.getAttribute("aria-label"));
	assert.ok(
		linkToolbarButtons.includes("Start side conversation"),
		"selection inside link offers Start side conversation when enabled",
	);
	assert.equal(
		linkToolbarButtons.indexOf("Start side conversation"),
		linkToolbarButtons.indexOf("Quote") + 1,
		`D4: Start side conversation rides immediately after Quote in LinkToolkit (got: ${JSON.stringify(linkToolbarButtons)})`,
	);
	await render({ quoteAvailable: true, sideEnabled: false });
	assert.equal(
		container.querySelector(
			'[data-lo-link-toolbar] button[aria-label="Start side conversation"]',
		),
		null,
		"selection inside link hides Start side conversation when gated off",
	);
});

test("SideConversationPane matches parent conversation typography via isSmallView (defaulting to body size, not hardcoded small)", async (t) => {
	const rootId = "12345678typ1";
	const sideId = "12345678typ2";
	const tab = {
		kind: "side",
		id: `side:${sideId}`,
		sessionId: sideId,
		parentId: rootId,
		cutEntryId: null,
		firstChildSeq: 0,
	};
	const capabilities = {
		desktop_available: true,
		features: { side_conversations: 1, journal_order: 1 },
	};
	const ok = (result) => ({ status: 200, body: { result } });
	let receive;
	window.api = {
		desktop: {
			stream: {
				subscribe: (_args, fn) => {
					receive = fn;
					return { dispose() {} };
				},
			},
			request: async (req) => {
				if (req.op === "capabilities") return ok(capabilities);
				if (req.op === "config.get") return ok({ values: {} });
				if (req.op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				if (req.op === "sessions.history")
					return ok({ entries: [], has_more: false, cursor_missing: false });
				if (req.op === "sessions.get")
					return ok({
						type: "snapshot",
						payload: {
							frontend: {
								epoch: "owner",
								sequence: 1,
								snapshot: {
									...FRONTEND,
									session_id: sideId,
									epoch: "owner",
									sequence: 1,
									live_events: [],
									streaming: false,
								},
							},
							history: { entries: [], has_more: false, cursor_missing: false },
						},
					});
				return ok({});
			},
		},
	};
	t.after(() => {
		Reflect.deleteProperty(window, "api");
	});
	function Host({ isSmallView }) {
		return h(
			MemoryRouter,
			{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
			h(SideConversationPane, { rootId, tab, isSmallView }),
		);
	}
	const { container, client, render } = await mount(t, Host);
	client.setQueryData(desktopKeys.capabilities, capabilities);
	await render({ isSmallView: false });
	await act(async () => {
		const frame = (seq, type, payload) =>
			receive({
				kind: "data",
				data: JSON.stringify({
					session_id: sideId,
					epoch: "bridge",
					seq,
					type,
					payload,
				}),
			});
		frame(1, "open", { subscription_id: "e".repeat(32), gap: false });
		frame(2, "snapshot", {
			frontend: {
				epoch: "owner",
				sequence: 2,
				snapshot: {
					...FRONTEND,
					session_id: sideId,
					epoch: "owner",
					sequence: 2,
					live_events: [],
					streaming: false,
				},
			},
			history: {
				entries: [
					{ ...user("Side user bubble"), journal_seq: 0 },
					{ ...answer("Side assistant prose"), journal_seq: 1 },
				],
				journal_generation: "typ",
				journal_order_state: "ready",
				has_more: false,
				cursor_missing: false,
			},
		});
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	const assistantMarkdown = container.querySelector(
		'[data-record-kind="assistant"] .lo-markdown',
	);
	const userBubble = container.querySelector("[data-user-bubble]");
	assert.ok(assistantMarkdown, "assistant markdown rendered");
	assert.ok(userBubble, "user bubble rendered");
	assert.equal(
		assistantMarkdown.style.getPropertyValue("--md-font-size"),
		"var(--text-body-sm)",
		"side conversation assistant prose uses --text-body-sm (14px) matching parent",
	);
	assert.ok(
		userBubble.className.includes("max-w-[85%]"),
		`user bubble matches parent max-w-[85%] (got: ${userBubble.className})`,
	);
	assert.equal(
		container.querySelector(".composer-dock-compact"),
		null,
		"side composer matches parent wide dock when isSmallView is false",
	);

	// Narrow parent column (`isSmallView: true`) steps side transcript + composer down together.
	await render({ isSmallView: true });
	assert.equal(
		assistantMarkdown.style.getPropertyValue("--md-font-size"),
		"var(--text-body-sm)",
		"side conversation follows parent isSmallView=true down to --text-body-sm",
	);
	assert.ok(
		userBubble.className.includes("max-w-[92%]"),
		"user bubble follows parent isSmallView=true to max-w-[92%]",
	);
	assert.ok(
		container.querySelector(".composer-dock-compact"),
		"side composer follows parent isSmallView=true to compact dock",
	);
});

test("F1/D1, F2, F3/D2, D3, F4: SideDraftSession contains Escape, strips XML from quote-only title, matches live empty state, and never steals main focus on mid-create close", async (t) => {
	const rootId = "12345678rem1";
	const forkedQuoteOnlyId = "12345678rem2";
	const forkedClosedId = "12345678rem3";
	const liveEmptyId = "12345678rem4";
	const priorSessions = useCanonicalSessionsStore.getState();
	const priorInputs = useConversationInputStore.getState();
	const priorCanvas = useCanvasStore.getState();
	useCanonicalSessionsStore.setState({
		activeSessionId: rootId,
		activeDraftKey: null,
		sessionsById: { [rootId]: { title: "Parent root" } },
	});
	useConversationInputStore.getState().setComposerText(rootId, "Parent draft");
	useCanvasStore.getState().resetConversationCanvas(rootId);
	useCanvasStore.getState().openCanvasTab(rootId, FILES_CANVAS_TAB);

	const capabilities = {
		desktop_available: true,
		features: { side_conversations: 1, journal_order: 1, input_mode: 1 },
	};
	const ok = (result) => ({ status: 200, body: { result } });
	let receiveEmpty;
	let deferCreate = null;
	let nextForkId = forkedQuoteOnlyId;
	const visibility = [];
	registerRightCanvasOpenHandler((open) => visibility.push(open));

	window.api = {
		desktop: {
			stream: {
				subscribe: (_args, fn) => {
					receiveEmpty = fn;
					return { dispose() {} };
				},
			},
			request: async (req) => {
				if (req.op === "capabilities") return ok(capabilities);
				if (req.op === "config.get") return ok({ values: {} });
				if (req.op === "sessions.checkpoints")
					return ok({ index: { state: "ready" }, checkpoints: [] });
				if (req.op === "sessions.history")
					return ok({ entries: [], has_more: false, cursor_missing: false });
				if (req.op === "sessions.get")
					return ok({
						type: "snapshot",
						payload: {
							frontend: {
								epoch: "owner",
								sequence: 1,
								snapshot: {
									...FRONTEND,
									session_id: req.sessionId,
									epoch: "owner",
									sequence: 1,
									live_events: [],
									streaming: false,
								},
							},
							history: { entries: [], has_more: false, cursor_missing: false },
						},
					});
				if (req.op === "sessions.side.create") {
					const payload = ok({
						data: {
							type: "side_snapshot",
							session_id: nextForkId,
							parent_id: req.sessionId,
							cut_entry_id: "cut-rem",
							first_child_seq: 1,
						},
					});
					if (deferCreate) {
						const wait = deferCreate;
						deferCreate = null;
						return wait.then(() => payload);
					}
					return payload;
				}
				if (req.op === "sessions.message") return ok({});
				return ok({});
			},
		},
	};
	t.after(() => {
		registerRightCanvasOpenHandler(() => {});
		window.getSelection()?.removeAllRanges();
		Reflect.deleteProperty(window, "api");
		useCanonicalSessionsStore.setState(priorSessions, true);
		useConversationInputStore.setState(priorInputs, true);
		useCanvasStore.setState(priorCanvas, true);
	});

	const mainRecords = recordsOf([
		user("Check deployment pipeline"),
		answer("Canary rollouts verify p99 latency before promotion."),
	]);
	const selectSubstring = (node, substr) => {
		const idx = node.textContent.indexOf(substr);
		assert.ok(idx >= 0);
		const range = document.createRange();
		range.setStart(node, idx);
		range.setEnd(node, idx + substr.length);
		range.getClientRects = () => [
			{ top: 100, left: 40, right: 200, bottom: 120, width: 160, height: 20 },
		];
		range.getBoundingClientRect = () => ({
			top: 100,
			left: 40,
			right: 200,
			bottom: 120,
			width: 160,
			height: 20,
		});
		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);
		document.dispatchEvent(new window.Event("selectionchange"));
	};

	function Workspace({ isSmallView = false, forceLiveEmpty = false }) {
		const conv = useCanvasStore((s) => s.conversations[rootId]);
		const activeTab = conv?.tabs.find((item) => item.id === conv.activeTabId);
		const liveEmptyTab = {
			kind: "side",
			id: `side:${liveEmptyId}`,
			sessionId: liveEmptyId,
			parentId: rootId,
			cutEntryId: null,
			firstChildSeq: 0,
		};
		return h(
			MemoryRouter,
			{ future: { v7_startTransition: true, v7_relativeSplatPath: true } },
			h(
				"div",
				{ id: "main-pane" },
				h(CanonicalTranscript, {
					...props({ ...FRONTEND, session_id: rootId }, mainRecords),
					conversationId: rootId,
					waiting: false,
					sideConversation: { rootId, parentId: rootId },
				}),
				h(MessageInput, {
					conversationId: rootId,
					paneHasSession: true,
					messages: [],
					isLoading: false,
					onSendMessage: () => assert.fail("main composer must not submit"),
				}),
			),
			forceLiveEmpty
				? h(SideConversationPane, {
						key: liveEmptyTab.id,
						rootId,
						tab: liveEmptyTab,
						isSmallView,
					})
				: activeTab?.kind === "side" &&
						h(SideConversationPane, {
							key: activeTab.id,
							rootId,
							tab: activeTab,
							isSmallView,
						}),
		);
	}

	const { container, client, render } = await mount(t, Workspace);
	client.setQueryData(desktopKeys.capabilities, capabilities);
	await render({ isSmallView: false });

	// Open a draft side conversation via selection toolbar.
	const assistantTextNode = [
		...container.querySelectorAll("#main-pane p"),
	].find((p) => p.textContent.includes("Canary rollouts"))?.firstChild;
	assert.ok(assistantTextNode);
	await act(async () => {
		selectSubstring(assistantTextNode, "Canary rollouts");
	});
	await flush();
	await act(async () => {
		container
			.querySelector(
				'[data-lo-quote-toolkit] button[aria-label="Start side conversation"]',
			)
			.click();
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	const draftTab1 = useCanvasStore
		.getState()
		.conversations[rootId].tabs.find((item) => item.kind === "side");
	assert.ok(draftTab1 && draftTab1.sessionId === null);
	const draftField = container.querySelector(
		'[data-side-draft] textarea[role="combobox"]',
	);
	assert.ok(draftField);
	assert.equal(document.activeElement, draftField);

	// 1. F1/D1: Escape inside SideDraftSession prevents default, does NOT collapse
	//    RightCanvas (document listener), and does NOT interrupt parent turn (window listener).
	let canvasCollapsed = false;
	let parentInterrupted = false;
	const onDocKeyDown = (event) => {
		if (event.key === "Escape" && !event.defaultPrevented) {
			canvasCollapsed = true;
		}
	};
	const onWinKeyDown = (event) => {
		void dispatchInterruptOnEscape(event, {
			streaming: true,
			hasSession: true,
			interruptEnabled: true,
			dictationActive: () => false,
			onInterrupt: () => {
				parentInterrupted = true;
			},
		});
	};
	document.addEventListener("keydown", onDocKeyDown);
	window.addEventListener("keydown", onWinKeyDown);
	try {
		const escEvent = new window.KeyboardEvent("keydown", {
			key: "Escape",
			bubbles: true,
			cancelable: true,
		});
		await act(async () => {
			draftField.dispatchEvent(escEvent);
			await Promise.resolve();
		});
		assert.equal(
			escEvent.defaultPrevented,
			true,
			"F1/D1: SideDraftSession must claim Escape via preventDefault",
		);
		assert.equal(
			canvasCollapsed,
			false,
			"F1/D1: Escape in SideDraftSession must not collapse RightCanvas",
		);
		assert.equal(
			parentInterrupted,
			false,
			"F1/D1: Escape in SideDraftSession must not interrupt parent conversation",
		);
	} finally {
		document.removeEventListener("keydown", onDocKeyDown);
		window.removeEventListener("keydown", onWinKeyDown);
	}

	// Capture Draft empty-state structure (D3) before submitting.
	const draftEmpty = container.querySelector("[data-side-empty-state]");
	assert.ok(draftEmpty, "D3: draft renders shared SideEmptyState");
	const draftEmptyClasses = draftEmpty.className;
	const draftHasSvg = Boolean(draftEmpty.querySelector("svg"));
	const draftHeadingClass = draftEmpty.querySelector("h3")?.className;
	const draftBodyClass = draftEmpty.querySelector("p")?.className;
	assert.ok(
		draftHasSvg,
		"D3: draft empty state includes MessageSquarePlus icon",
	);
	assert.ok(draftEmptyClasses.includes("items-center"));
	assert.ok(draftEmptyClasses.includes("text-center"));
	assert.ok(draftBodyClass?.includes("max-w-xs"));

	// 2. F3/D2 + F4: Quote-only submit (Enter with NO additional typed context)
	//    produces plain quoted text as tab title (no <reply-to> XML!) and leaves
	//    no resurrected side:draft:* row in useConversationInputStore.
	await act(async () => {
		draftField.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	const upgradedQuoteOnly = useCanvasStore
		.getState()
		.conversations[rootId].tabs.find(
			(item) => item.id === `side:${forkedQuoteOnlyId}`,
		);
	assert.ok(upgradedQuoteOnly, "quote-only draft upgraded to live tab");
	assert.equal(
		upgradedQuoteOnly.title,
		"Canary rollouts",
		"F3/D2: quote-only tab title uses plain quoted text, not <reply-to> XML",
	);
	assert.equal(rightCanvasTabLabel(upgradedQuoteOnly), "Canary rollouts");
	assert.ok(
		!upgradedQuoteOnly.title.includes("<reply-to>"),
		"F3/D2: tab title never contains raw reply-to XML",
	);
	assert.equal(
		useConversationInputStore.getState().inputByConversation[draftTab1.id],
		undefined,
		"F4: quote-only draft submit leaves no resurrected side:draft:* input row",
	);

	// 3. F2 real-DOM: closing a draft tab mid-sessions.side.create while user focuses
	//    main composer leaves activeTabId on files, does not re-open canvas, does not
	//    steal focus from main composer, and leaves composerField(closedDraft) === null.
	nextForkId = forkedClosedId;
	let releaseDeferredCreate;
	deferCreate = new Promise((resolve) => {
		releaseDeferredCreate = resolve;
	});
	await act(async () => {
		selectSubstring(assistantTextNode, "p99 latency");
	});
	await flush();
	await act(async () => {
		container
			.querySelector(
				'[data-lo-quote-toolkit] button[aria-label="Start side conversation"]',
			)
			.click();
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	const draftTab2 = useCanvasStore
		.getState()
		.conversations[rootId].tabs.find(
			(item) => item.kind === "side" && item.sessionId === null,
		);
	assert.ok(draftTab2);
	const draftField2 = container.querySelector(
		'[data-side-draft] textarea[role="combobox"]',
	);
	const mainField = container.querySelector(
		'#main-pane textarea[role="combobox"]',
	);
	assert.ok(draftField2 && mainField);
	assert.equal(document.activeElement, draftField2);

	// Submit draftTab2 (pauses on deferred sessions.side.create).
	await act(async () => {
		draftField2.dispatchEvent(
			new window.KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
		await new Promise((resolve) => setImmediate(resolve));
	});

	// Close draftTab2 and return focus to main composer while create is in flight.
	await act(async () => {
		useCanvasStore.getState().closeCanvasTab(rootId, draftTab2.id);
		useCanvasStore.getState().activateCanvasTab(rootId, "files");
		mainField.focus();
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	assert.equal(
		composerField(draftTab2.id),
		null,
		"F2: unmounted draft scope returns null rather than main composer",
	);
	assert.equal(document.activeElement, mainField);
	const visBeforeResolve = visibility.length;

	await act(async () => {
		releaseDeferredCreate();
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	assert.equal(
		document.activeElement,
		mainField,
		"F2: resolving create after draft close must not steal focus from main composer",
	);
	assert.equal(
		useCanvasStore.getState().conversations[rootId].activeTabId,
		"files",
		"F2: activeTabId remains files after closed draft create resolves",
	);
	assert.equal(
		visibility.length,
		visBeforeResolve,
		"F2: canvas is not re-opened when closed draft create resolves",
	);
	assert.equal(
		useConversationInputStore.getState().inputByConversation[draftTab2.id],
		undefined,
		"F4: closed draft leaves no resurrected input row after create resolves",
	);

	// 4. D3: Live empty SideSession renders the exact same shared SideEmptyState
	//    as SideDraftSession (centered, icon, max-w-xs, responsive sizing).
	await render({ isSmallView: false, forceLiveEmpty: true });
	await act(async () => {
		const frame = (seq, type, payload) =>
			receiveEmpty({
				kind: "data",
				data: JSON.stringify({
					session_id: liveEmptyId,
					epoch: "bridge",
					seq,
					type,
					payload,
				}),
			});
		frame(1, "open", { subscription_id: "f".repeat(32), gap: false });
		frame(2, "snapshot", {
			frontend: {
				epoch: "owner",
				sequence: 2,
				snapshot: {
					...FRONTEND,
					session_id: liveEmptyId,
					epoch: "owner",
					sequence: 2,
					live_events: [],
					streaming: false,
				},
			},
			history: {
				entries: [],
				journal_generation: "empty",
				journal_order_state: "ready",
				has_more: false,
				cursor_missing: false,
			},
		});
		await new Promise((resolve) => setImmediate(resolve));
	});
	await flush();

	const liveEmpty = container.querySelector("[data-side-empty-state]");
	assert.ok(
		liveEmpty,
		"D3: live empty SideSession renders shared SideEmptyState",
	);
	assert.equal(liveEmpty.className, draftEmptyClasses);
	assert.equal(Boolean(liveEmpty.querySelector("svg")), true);
	assert.equal(liveEmpty.querySelector("h3")?.className, draftHeadingClass);
	assert.equal(liveEmpty.querySelector("p")?.className, draftBodyClass);

	await render({ isSmallView: true, forceLiveEmpty: true });
	assert.ok(
		container
			.querySelector("[data-side-empty-state] h3")
			?.className.includes("text-body-sm"),
		"D3: live empty state scales heading responsively on isSmallView=true",
	);
	assert.ok(
		container
			.querySelector("[data-side-empty-state] p")
			?.className.includes("text-meta"),
		"D3: live empty state scales hint responsively on isSmallView=true",
	);
});
