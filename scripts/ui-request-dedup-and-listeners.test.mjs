import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * Regression suite for Phase 4 UI request-amplification and IPC listener fixes:
 *
 * 1. `useModelsStore.fetchModels` in-flight promise deduplication, forced
 *    refresh superseding stale non-forced flights, `reset()` generation fence,
 *    and shared ref-counted `useModels()` auto-refresh scheduling.
 * 2. `useRecordingShortcutState` / `useRecordingShortcutLabel` ref-counted
 *    singleton IPC subscription (1 listener + 1 `get()` across 12+ consumers,
 *    live update fan-out, stale `get()` protection, clean teardown, and
 *    isolation across swapped bridge instances).
 * 3. Canonical `backendSettingsQueryOptions()` sharing across chat/composer/
 *    settings readers (`useDisplayFlag`, `useApprovalDefault`,
 *    `useSpeechToTextManager`, `GeneralLanguageSetting`) so simultaneous mounts
 *    and conversation switches coalesce onto ONE `settings.list` request while
 *    explicit invalidations and providerless mini-view mounts still fetch.
 */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const { window } = dom;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

const trackedIntervals = new Set();
const intervalStats = { created: 0, cleared: 0 };
window.setInterval = (...args) => {
	intervalStats.created += 1;
	const id = realSetInterval(...args);
	trackedIntervals.add(id);
	return id;
};
window.clearInterval = (id) => {
	if (trackedIntervals.delete(id)) {
		intervalStats.cleared += 1;
	}
	return realClearInterval(id);
};
window.setTimeout = (...args) => realSetTimeout(...args);
window.clearTimeout = (id) => realClearTimeout(id);
window.electron = {
	ipcRenderer: {
		on: () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async () => undefined,
	},
};

for (const [key, value] of Object.entries({
	window,
	document: window.document,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	HTMLElement: window.HTMLElement,
	HTMLButtonElement: window.HTMLButtonElement,
	Element: window.Element,
	Node: window.Node,
	Event: window.Event,
	MouseEvent: window.MouseEvent,
	CustomEvent: window.CustomEvent,
	KeyboardEvent: window.KeyboardEvent,
	FocusEvent: window.FocusEvent,
	MutationObserver: window.MutationObserver,
	DOMRect: window.DOMRect,
	getComputedStyle: window.getComputedStyle.bind(window),
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	requestAnimationFrame: (callback) => realSetTimeout(() => callback(0), 0),
	cancelAnimationFrame: (id) => realClearTimeout(id),
})) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
Object.defineProperty(globalThis, "navigator", {
	value: {
		platform: "MacIntel",
		userAgent: window.navigator.userAgent,
		mediaDevices: undefined,
	},
	configurable: true,
});

const deferred = () => {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

globalThis.__modelsMock = {
	listProvidersCalls: 0,
	listModelsCalls: 0,
	createClientImpl: null,
	listProvidersImpl: async () => ({ result: { providers: [] } }),
	listModelsImpl: async () => ({ result: { models: [] } }),
};

globalThis.__connectivityOnline = true;
globalThis.__desktopTransport = async () => ({ sections: [], settings: [] });
globalThis.fetch = async (_url, init) => {
	let request = {};
	try {
		request = JSON.parse(init?.body ?? "{}");
	} catch {
		request = {};
	}
	const result = await globalThis.__desktopTransport(request);
	return {
		ok: true,
		status: 200,
		json: async () => ({ status: 200, body: { result } }),
	};
};

const bundle = await build({
	stdin: {
		contents: `
			export { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
			export { useModelsStore, MODELS_REFRESH_INTERVAL_MS } from "./src/renderer/src/shared/store/models-store";
			export { useModels } from "./src/renderer/src/shared/hooks/use-models";
			export {
				useRecordingShortcutState,
				useRecordingShortcutLabel,
				useRecordingShortcutStore,
			} from "./src/renderer/src/shared/hooks/use-recording-shortcut";
			export {
				backendSettingsQueryOptions,
				BACKEND_SETTINGS_STALE_TIME,
				desktopKeys,
			} from "./src/renderer/src/shared/api/local-operator/desktop-hooks";
			export { useDisplayFlag } from "./src/renderer/src/features/chat/canonical/use-display-flag";
			export {
				approvalDefaultKey,
				useApprovalDefault,
			} from "./src/renderer/src/features/chat/session-status/approval-mode";
			export {
				useSpeechToTextManager,
				SpeechToTextPriority,
				resolvePushToTalkBinding,
				setPushToTalkBinding,
				refreshPushToTalkBinding,
				getVoiceLockConfig,
				setVoiceLockConfig,
				resetVoiceLockConfigForTest,
			} from "./src/renderer/src/shared/hooks/use-speech-to-text-manager";
			export { BUSY_DEFAULT_STALE_TIME } from "./src/renderer/src/features/chat/composer-send-key";
			export { SpeechShortcutsGroup } from "./src/renderer/src/features/settings/components/speech-shortcuts-group";
			export { GeneralLanguageSetting } from "./src/renderer/src/features/settings/components/language-dialog";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	jsx: "automatic",
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	loader: { ".css": "empty", ".svg": "text" },
	define: { "import.meta.env": "{}" },
	plugins: [
		{
			name: "dedup-test-stubs",
			setup(pluginBuild) {
				pluginBuild.onResolve(
					{ filter: /^@shared\/api\/local-operator$/ },
					() => ({ path: "models-client", namespace: "stub" }),
				);
				pluginBuild.onResolve(
					{ filter: /^\.\/use-connectivity-gate$/ },
					(args) => {
						if (args.importer.endsWith("use-models.ts")) {
							return { path: "connectivity-gate", namespace: "stub" };
						}
						return null;
					},
				);
				pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
					if (args.path === "models-client") {
						return {
							contents: `
								export function createLocalOperatorClient(baseUrl) {
									if (globalThis.__modelsMock.createClientImpl) {
										return globalThis.__modelsMock.createClientImpl(baseUrl);
									}
									return {
										models: {
											listProviders: () => {
												globalThis.__modelsMock.listProvidersCalls += 1;
												return globalThis.__modelsMock.listProvidersImpl(baseUrl);
											},
											listModels: (...params) => {
												globalThis.__modelsMock.listModelsCalls += 1;
												return globalThis.__modelsMock.listModelsImpl(baseUrl, ...params);
											},
										},
									};
								}
							`,
							loader: "js",
						};
					}
					return {
						contents: `
							export function useConnectivityGate() {
								const online = globalThis.__connectivityOnline;
								return {
									shouldEnableQuery: () => online,
									getConnectivityError: () => (online ? null : new Error("offline")),
									hasConnectivityIssue: !online,
								};
							}
						`,
						loader: "js",
					};
				});
			},
		},
	],
	write: false,
});

const bundlePath = new URL(
	`./_ui-request-dedup-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, bundle.outputFiles[0].text);
let mod;
try {
	mod = await import(bundlePath.href);
} finally {
	await unlink(bundlePath).catch(() => undefined);
}
const {
	QueryClient,
	QueryClientProvider,
	useQuery,
	useModelsStore,
	useModels,
	useRecordingShortcutState,
	useRecordingShortcutLabel,
	useRecordingShortcutStore,
	backendSettingsQueryOptions,
	BACKEND_SETTINGS_STALE_TIME,
	desktopKeys,
	useDisplayFlag,
	approvalDefaultKey,
	useApprovalDefault,
	useSpeechToTextManager,
	SpeechToTextPriority,
	resolvePushToTalkBinding,
	setPushToTalkBinding,
	refreshPushToTalkBinding,
	getVoiceLockConfig,
	setVoiceLockConfig,
	resetVoiceLockConfigForTest,
	BUSY_DEFAULT_STALE_TIME,
	SpeechShortcutsGroup,
	GeneralLanguageSetting,
} = mod;
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { act } = React;

const h = React.createElement;

const flushMicrotasks = async (passes = 6) => {
	for (let i = 0; i < passes; i += 1) {
		await act(async () => {
			await new Promise((resolve) => realSetTimeout(resolve, 0));
		});
	}
};

const resetModelsMock = () => {
	useModelsStore.getState().reset();
	globalThis.__modelsMock.listProvidersCalls = 0;
	globalThis.__modelsMock.listModelsCalls = 0;
	globalThis.__modelsMock.createClientImpl = null;
	globalThis.__modelsMock.listProvidersImpl = async () => ({
		result: { providers: [{ id: "openai", name: "OpenAI" }] },
	});
	globalThis.__modelsMock.listModelsImpl = async () => ({
		result: {
			models: [
				{
					id: "gpt-4o",
					name: "GPT-4o",
					provider: "openai",
				},
			],
		},
	});
};

after(() => {
	for (const id of trackedIntervals) {
		realClearInterval(id);
	}
	trackedIntervals.clear();
	dom.window.close();
});

test("concurrent fetchModels calls coalesce onto one providers + models flight", async () => {
	resetModelsMock();
	const providersGate = deferred();
	const modelsGate = deferred();
	globalThis.__modelsMock.listProvidersImpl = () => providersGate.promise;
	globalThis.__modelsMock.listModelsImpl = () => modelsGate.promise;

	const calls = Array.from({ length: 5 }, () =>
		useModelsStore.getState().fetchModels("http://localhost:1111"),
	);

	// All 5 non-forced calls share the exact same in-flight promise.
	for (const call of calls) {
		assert.equal(call, calls[0]);
	}
	assert.equal(globalThis.__modelsMock.listProvidersCalls, 1);
	assert.equal(globalThis.__modelsMock.listModelsCalls, 0);

	providersGate.resolve({ result: { providers: [{ id: "openai" }] } });
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	assert.equal(globalThis.__modelsMock.listModelsCalls, 1);

	modelsGate.resolve({
		result: { models: [{ id: "gpt-4o", provider: "openai" }] },
	});
	await Promise.all(calls);

	assert.equal(globalThis.__modelsMock.listProvidersCalls, 1);
	assert.equal(globalThis.__modelsMock.listModelsCalls, 1);
	assert.equal(useModelsStore.getState().isInitialized, true);
	assert.equal(useModelsStore.getState().isLoading, false);
	assert.deepEqual(
		useModelsStore.getState().models.map((model) => model.id),
		["gpt-4o"],
	);

	// A subsequent non-forced call within the refresh window stays a cache hit.
	await useModelsStore.getState().fetchModels("http://localhost:1111");
	assert.equal(globalThis.__modelsMock.listProvidersCalls, 1);
	assert.equal(globalThis.__modelsMock.listModelsCalls, 1);
});

test("force=true supersedes a stale non-forced flight and runs a bounded trailing refresh for mid-flight forced calls", async () => {
	resetModelsMock();
	const staleProviders = deferred();
	const forcedProviders1 = deferred();
	const forcedProviders2 = deferred();
	let callNumber = 0;

	globalThis.__modelsMock.listProvidersImpl = () => {
		callNumber += 1;
		if (callNumber === 1) return staleProviders.promise;
		if (callNumber === 2) return forcedProviders1.promise;
		return forcedProviders2.promise;
	};
	globalThis.__modelsMock.listModelsImpl = async () => {
		const modelId =
			callNumber === 1
				? "stale-model"
				: callNumber === 2
					? "pre-login-model"
					: "post-login-model";
		return {
			result: {
				models: [{ id: modelId, provider: "openai" }],
			},
		};
	};

	const staleFlight = useModelsStore
		.getState()
		.fetchModels("http://localhost:1111", false);
	const forcedA = useModelsStore
		.getState()
		.fetchModels("http://localhost:1111", true);
	const trailingNonForced = useModelsStore
		.getState()
		.fetchModels("http://localhost:1111", false);
	// Two forced refreshes arrive while forcedA is on the wire (e.g. provider
	// login or `ollama pull` completing mid-flight): they coalesce into ONE
	// trailing forced refresh so post-mutation freshness is never dropped.
	const forcedB = useModelsStore
		.getState()
		.fetchModels("http://localhost:1111", true);
	const forcedC = useModelsStore
		.getState()
		.fetchModels("http://localhost:1111", true);

	assert.notEqual(forcedA, staleFlight);
	assert.equal(trailingNonForced, forcedA);
	assert.notEqual(forcedB, forcedA);
	assert.equal(forcedC, forcedB);
	assert.equal(globalThis.__modelsMock.listProvidersCalls, 2);

	// Resolve first forced flight -> triggers the single trailing follow-up.
	forcedProviders1.resolve({ result: { providers: [{ id: "openai" }] } });
	await forcedA;
	await new Promise((resolve) => realSetTimeout(resolve, 0));
	assert.equal(
		globalThis.__modelsMock.listProvidersCalls,
		3,
		"mid-flight forced refreshes must schedule exactly one trailing follow-up",
	);

	// Resolve trailing forced refresh -> both forcedB and forcedC observe
	// post-mutation models.
	forcedProviders2.resolve({ result: { providers: [{ id: "openai" }] } });
	await Promise.all([forcedB, forcedC]);
	assert.deepEqual(
		useModelsStore.getState().models.map((model) => model.id),
		["post-login-model"],
	);

	// Late completion of the superseded non-forced flight must not clobber.
	staleProviders.resolve({ result: { providers: [{ id: "stale" }] } });
	await staleFlight;
	assert.deepEqual(
		useModelsStore.getState().models.map((model) => model.id),
		["post-login-model"],
		"a superseded non-forced flight must not overwrite a newer forced refresh",
	);
});

test("a synchronous throw before the first await in fetchModels does not wedge inFlightFetches", async () => {
	resetModelsMock();
	globalThis.__modelsMock.createClientImpl = () => {
		throw new Error("sync client construction failure");
	};

	await useModelsStore.getState().fetchModels("http://localhost:1111");
	assert.equal(useModelsStore.getState().isLoading, false);
	assert.equal(
		useModelsStore.getState().error,
		"sync client construction failure",
	);

	// The next fetch for the same baseUrl must NOT be wedged on the failed entry.
	globalThis.__modelsMock.createClientImpl = null;
	await useModelsStore.getState().fetchModels("http://localhost:1111");
	assert.equal(globalThis.__modelsMock.listProvidersCalls, 1);
	assert.equal(useModelsStore.getState().isInitialized, true);
	assert.equal(useModelsStore.getState().error, null);
	assert.deepEqual(
		useModelsStore.getState().models.map((model) => model.id),
		["gpt-4o"],
	);
});

test("reset() invalidates in-flight fetches so stale completions cannot repopulate the store", async () => {
	resetModelsMock();
	const providersGate = deferred();
	globalThis.__modelsMock.listProvidersImpl = () => providersGate.promise;

	const inFlight = useModelsStore
		.getState()
		.fetchModels("http://localhost:1111");
	assert.equal(useModelsStore.getState().isLoading, true);

	useModelsStore.getState().reset();
	assert.equal(useModelsStore.getState().isLoading, false);
	assert.equal(useModelsStore.getState().isInitialized, false);

	providersGate.resolve({ result: { providers: [{ id: "stale" }] } });
	await inFlight;

	assert.deepEqual(useModelsStore.getState().providers, []);
	assert.deepEqual(useModelsStore.getState().models, []);
	assert.equal(useModelsStore.getState().isInitialized, false);
	assert.equal(useModelsStore.getState().lastFetched, null);

	// A clean fetch after reset() starts normally and populates the store.
	globalThis.__modelsMock.listProvidersImpl = async () => ({
		result: { providers: [{ id: "fresh" }] },
	});
	await useModelsStore.getState().fetchModels("http://localhost:1111");
	assert.deepEqual(
		useModelsStore.getState().providers.map((provider) => provider.id),
		["fresh"],
	);
});

test("multiple mounted useModels consumers share one initial fetch and one refresh timer", async (t) => {
	resetModelsMock();
	globalThis.__connectivityOnline = true;
	const beforeCreated = intervalStats.created;
	const beforeCleared = intervalStats.cleared;

	const Consumer = ({ label }) => {
		const { models } = useModels();
		return h("span", { "data-model-consumer": label }, models.length);
	};

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	});

	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				Array.from({ length: 6 }, (_, index) =>
					h(Consumer, { key: index, label: `c-${index}` }),
				),
			),
		);
	});
	await flushMicrotasks();

	assert.equal(globalThis.__modelsMock.listProvidersCalls, 1);
	assert.equal(globalThis.__modelsMock.listModelsCalls, 1);
	assert.equal(
		intervalStats.created - beforeCreated,
		1,
		"six mounted useModels consumers must share a single refresh interval",
	);

	// Unmount 5 of 6 consumers; the shared interval stays alive for the last one.
	await act(async () => {
		root.render(
			h(QueryClientProvider, { client }, h(Consumer, { key: 0, label: "c-0" })),
		);
	});
	assert.equal(intervalStats.cleared - beforeCleared, 0);

	// Unmount the last consumer; the shared interval is cleared cleanly.
	await act(async () => {
		root.render(h(QueryClientProvider, { client }, null));
	});
	assert.equal(intervalStats.cleared - beforeCleared, 1);
});

test("12+ recording-shortcut consumers share 1 onChange listener + 1 get() and unsubscribe on last unmount", async (t) => {
	const initialGate = deferred();
	const listeners = new Set();
	const stats = { getCalls: 0, onChangeCalls: 0, unsubscribeCalls: 0 };

	window.api = {
		recordingShortcut: {
			get: () => {
				stats.getCalls += 1;
				return initialGate.promise;
			},
			onChange: (callback) => {
				stats.onChangeCalls += 1;
				listeners.add(callback);
				return () => {
					stats.unsubscribeCalls += 1;
					listeners.delete(callback);
				};
			},
		},
	};
	useRecordingShortcutStore.getState().setState(null);

	const StateConsumer = ({ idx }) => {
		const shortcut = useRecordingShortcutState();
		return h("span", { "data-shortcut-state": idx }, shortcut.value);
	};
	const LabelConsumer = ({ idx }) => {
		const label = useRecordingShortcutLabel("mac");
		return h("span", { "data-shortcut-label": idx }, label ?? "none");
	};

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		Reflect.deleteProperty(window, "api");
		useRecordingShortcutStore.getState().setState(null);
	});

	await act(async () => {
		root.render(
			h("div", null, [
				...Array.from({ length: 8 }, (_, idx) =>
					h(StateConsumer, { key: `s-${idx}`, idx }),
				),
				...Array.from({ length: 6 }, (_, idx) =>
					h(LabelConsumer, { key: `l-${idx}`, idx }),
				),
			]),
		);
	});

	assert.equal(
		stats.onChangeCalls,
		1,
		"14 mounted consumers must register exactly 1 IPC listener",
	);
	assert.equal(
		stats.getCalls,
		1,
		"14 mounted consumers must issue exactly 1 initial get() IPC call",
	);
	assert.equal(listeners.size, 1);

	initialGate.resolve({
		value: "primary+alt+r",
		canonical: "primary+alt+r",
	});
	await flushMicrotasks();

	const stateNodes = [...container.querySelectorAll("[data-shortcut-state]")];
	assert.equal(stateNodes.length, 8);
	for (const node of stateNodes) {
		assert.equal(node.textContent, "primary+alt+r");
	}
	const labelNodes = [...container.querySelectorAll("[data-shortcut-label]")];
	assert.equal(labelNodes.length, 6);
	for (const node of labelNodes) {
		assert.equal(node.textContent, "⌘⌥R");
	}

	// Push a live change via the single listener; all 14 consumers receive it.
	await act(async () => {
		for (const listener of listeners) {
			listener({ value: "primary+shift+k", canonical: "primary+shift+k" });
		}
	});
	for (const node of container.querySelectorAll("[data-shortcut-state]")) {
		assert.equal(node.textContent, "primary+shift+k");
	}
	for (const node of container.querySelectorAll("[data-shortcut-label]")) {
		assert.equal(node.textContent, "⌘⇧K");
	}

	// Unmount 13 of 14 consumers; the singleton listener stays attached.
	await act(async () => {
		root.render(h("div", null, [h(StateConsumer, { key: "s-0", idx: 0 })]));
	});
	assert.equal(stats.unsubscribeCalls, 0);
	assert.equal(listeners.size, 1);

	// Unmount the final consumer; the singleton listener unsubscribes cleanly.
	await act(async () => {
		root.render(h("div", null, []));
	});
	assert.equal(stats.unsubscribeCalls, 1);
	assert.equal(listeners.size, 0);
});

test("recording-shortcut protects newer onChange pushes from stale get() and isolates swapped bridges", async (t) => {
	const staleGet = deferred();
	let bridgeAListener = null;
	const bridgeA = {
		get: () => staleGet.promise,
		onChange: (cb) => {
			bridgeAListener = cb;
			return () => {
				bridgeAListener = null;
			};
		},
	};
	window.api = { recordingShortcut: bridgeA };
	useRecordingShortcutStore.getState().setState(null);

	const Reader = () => {
		const shortcut = useRecordingShortcutState();
		return h("span", { "data-reader": "true" }, shortcut.value);
	};

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		Reflect.deleteProperty(window, "api");
		useRecordingShortcutStore.getState().setState(null);
	});

	await act(async () => root.render(h(Reader)));
	await act(async () => {
		bridgeAListener({
			value: "primary+shift+m",
			canonical: "primary+shift+m",
		});
	});
	// Resolving the earlier get() must NOT clobber the fresher live update.
	staleGet.resolve({
		value: "primary+shift+s",
		canonical: "primary+shift+s",
	});
	await flushMicrotasks();
	assert.equal(
		container.querySelector("[data-reader]").textContent,
		"primary+shift+m",
	);

	// Unmount and swap to a fresh bridge object (like isolated test cases do).
	await act(async () => root.render(null));
	let bridgeBGets = 0;
	let bridgeBListeners = 0;
	window.api = {
		recordingShortcut: {
			get: async () => {
				bridgeBGets += 1;
				return { value: "primary+alt+j", canonical: "primary+alt+j" };
			},
			onChange: () => {
				bridgeBListeners += 1;
				return () => {};
			},
		},
	};

	await act(async () => root.render(h(Reader)));
	await flushMicrotasks();
	assert.equal(bridgeBGets, 1);
	assert.equal(bridgeBListeners, 1);
	assert.equal(
		container.querySelector("[data-reader]").textContent,
		"primary+alt+j",
	);
});

test("unified settings.list consumers share one request across simultaneous mounts and conversation switches", async (t) => {
	assert.deepEqual(approvalDefaultKey, desktopKeys.settings);
	assert.equal(BACKEND_SETTINGS_STALE_TIME, 10_000);

	let settingsListCalls = 0;
	let approvalMode = "auto";
	globalThis.__desktopTransport = async (request) => {
		if (request.op === "settings.list") {
			settingsListCalls += 1;
			return {
				sections: [{ id: "general", title: "General" }],
				settings: [
					{ key: "tool_approval_mode", value: approvalMode },
					{ key: "keymap.push_to_talk", value: "ctrl-left-hold" },
					{ key: "hide_cross_session", value: true },
					{
						key: "language",
						section: "general",
						label: "Interface language",
						description: "UI language",
						type: "enum",
						scope: "live",
						default: "en",
						value: "en",
						is_default: true,
						choices: [{ value: "en", label: "English" }],
					},
				],
			};
		}
		if (request.op === "capabilities") {
			return {
				desktop_available: true,
				features: { settings: 1 },
			};
		}
		return { sections: [], settings: [] };
	};

	setPushToTalkBinding("alt-right-hold");

	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
		},
	});
	client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { settings: 1 },
	});

	const ConversationSurface = ({ sessionId }) => {
		const flag = useDisplayFlag("hide_cross_session");
		const approval = useApprovalDefault();
		const canonical = useQuery(backendSettingsQueryOptions());
		useSpeechToTextManager(
			`side:${sessionId}`,
			SpeechToTextPriority.MESSAGE_INPUT,
			{ start: () => {}, stop: () => {} },
			() => true,
		);
		return h(
			"div",
			null,
			h("span", { "data-flag": "true" }, flag.reading),
			h(
				"span",
				{ "data-approval": "true" },
				String(approval.data?.value ?? "pending"),
			),
			h(
				"span",
				{ "data-count": "true" },
				String(canonical.data?.settings.length ?? 0),
			),
			h(GeneralLanguageSetting),
		);
	};

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		setPushToTalkBinding("alt-right-hold");
	});

	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(ConversationSurface, { sessionId: "session-1" }),
			),
		);
	});
	await flushMicrotasks();

	assert.equal(
		settingsListCalls,
		1,
		"display flag, approval default, speech registration, language row, and canonical settings query must share ONE settings.list request",
	);
	assert.equal(container.querySelector("[data-flag]").textContent, "on");
	assert.equal(container.querySelector("[data-approval]").textContent, "auto");
	assert.equal(container.querySelector("[data-count]").textContent, "4");
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "ControlLeft",
		label: "Left-Control",
	});

	// Switch conversations twice (changing speechRegistrationId and remounting)
	// within the 10s staleTime window -> zero additional settings.list calls.
	for (const sessionId of ["session-2", "session-3"]) {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(ConversationSurface, { key: sessionId, sessionId }),
				),
			);
		});
		await flushMicrotasks();
	}
	assert.equal(
		settingsListCalls,
		1,
		"switching conversations within staleTime must reuse the cached settings.list payload",
	);

	// Explicit invalidation on approvalDefaultKey refreshes the unified entry.
	approvalMode = "ask";
	await act(async () => {
		await client.invalidateQueries({ queryKey: approvalDefaultKey });
	});
	await flushMicrotasks();
	assert.equal(settingsListCalls, 2);
	assert.equal(container.querySelector("[data-approval]").textContent, "ask");
});

test("providerless useSpeechToTextManager (mini view) still hydrates push-to-talk directly", async (t) => {
	let settingsListCalls = 0;
	globalThis.__desktopTransport = async (request) => {
		if (request.op === "settings.list") {
			settingsListCalls += 1;
			return {
				sections: [],
				settings: [{ key: "keymap.push_to_talk", value: "ctrl-right-hold" }],
			};
		}
		return { sections: [], settings: [] };
	};
	setPushToTalkBinding("alt-right-hold");

	const MiniComposerStub = () => {
		useSpeechToTextManager(
			"mini-composer",
			SpeechToTextPriority.MESSAGE_INPUT,
			{ start: () => {}, stop: () => {} },
			() => true,
		);
		return h("div", { "data-mini": "true" });
	};

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		setPushToTalkBinding("alt-right-hold");
	});

	await act(async () => {
		root.render(h(MiniComposerStub));
	});
	await flushMicrotasks();

	assert.equal(settingsListCalls, 1);
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "ControlRight",
		label: "Right-Control",
	});
});

test("useSpeechToTextManager never lets stale cached or pre-write in-flight settings.list overwrite newer writes or refreshes", async (t) => {
	let servedPtt = "alt-right-hold";
	const servedVoiceLockMode = "off";
	let holdNextSettings = null;
	let settingsCalls = 0;

	globalThis.__desktopTransport = async (request) => {
		if (request.op === "settings.list") {
			settingsCalls += 1;
			const snapshot = {
				sections: [],
				settings: [
					{ key: "keymap.push_to_talk", value: servedPtt },
					{ key: "stt.voice_lock.mode", value: servedVoiceLockMode },
					{ key: "stt.voice_lock.sensitivity", value: "standard" },
				],
			};
			if (holdNextSettings) {
				const gate = holdNextSettings;
				holdNextSettings = null;
				await gate.promise;
			}
			return snapshot;
		}
		return { sections: [], settings: [] };
	};

	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
		},
	});
	client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { settings: 1 },
	});

	const ComposerStub = ({ sessionId }) => {
		useSpeechToTextManager(
			`conv:${sessionId}`,
			SpeechToTextPriority.MESSAGE_INPUT,
			{ start: () => {}, stop: () => {} },
			() => true,
		);
		return h("div", { "data-session": sessionId });
	};

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		setPushToTalkBinding("alt-right-hold");
		resetVoiceLockConfigForTest();
	});

	// Initial load caches `alt-right-hold` + `stt.voice_lock.mode: "off"`.
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(ComposerStub, { key: "s1", sessionId: "s1" }),
			),
		);
	});
	await flushMicrotasks();
	assert.equal(settingsCalls, 1);
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "AltRight",
		label: "Right-Option",
	});
	assert.equal(getVoiceLockConfig().mode, "off");
	assert.equal(getVoiceLockConfig().sensitivity, "standard");

	// Scenario 1: direct local writes followed by conversation switch within
	// staleTime must NOT revert to the cached desktopKeys.settings payload.
	setPushToTalkBinding("ctrl-left-hold");
	setVoiceLockConfig({ mode: "voiceprint", sensitivity: "strict" });
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(ComposerStub, { key: "s2", sessionId: "s2" }),
			),
		);
	});
	await flushMicrotasks();
	assert.equal(settingsCalls, 1);
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "ControlLeft",
		label: "Left-Control",
	});
	assert.equal(getVoiceLockConfig().mode, "voiceprint");
	assert.equal(getVoiceLockConfig().sensitivity, "strict");

	// Scenario 2: an in-flight settings.list started by another reader
	// (e.g. useOpenPrefetch) BEFORE a direct write must NOT clobber the write
	// even if a composer mounts mid-flight.
	await act(async () => {
		root.render(h(QueryClientProvider, { client }, null));
	});
	client.removeQueries({ queryKey: desktopKeys.settings });
	const preWriteGate = deferred();
	holdNextSettings = preWriteGate;
	const prefetch = client.prefetchQuery(backendSettingsQueryOptions());
	assert.equal(settingsCalls, 2);

	setPushToTalkBinding("none");
	setVoiceLockConfig({ mode: "first_speaker", sensitivity: "strict" });
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(ComposerStub, { key: "s3", sessionId: "s3" }),
			),
		);
	});
	preWriteGate.resolve();
	await prefetch;
	await flushMicrotasks();
	assert.equal(
		resolvePushToTalkBinding(),
		null,
		"pre-write in-flight settings.list must not clobber a cleared binding",
	);
	assert.equal(getVoiceLockConfig().mode, "first_speaker");
	assert.equal(getVoiceLockConfig().sensitivity, "strict");

	// Scenario 3: a direct refreshPushToTalkBinding() updates the binding, and
	// switching conversations within staleTime must NOT revert it to the older
	// cached desktopKeys.settings snapshot.
	servedPtt = "ctrl-right-hold";
	await refreshPushToTalkBinding();
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "ControlRight",
		label: "Right-Control",
	});
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(ComposerStub, { key: "s4", sessionId: "s4" }),
			),
		);
	});
	await flushMicrotasks();
	assert.deepEqual(
		resolvePushToTalkBinding(),
		{ code: "ControlRight", label: "Right-Control" },
		"remounting within staleTime after refreshPushToTalkBinding must keep the refreshed binding",
	);

	// Scenario 4 (structuralSharing): a subsequent fresh refetch returning
	// deeply identical values to the cached payload still carries the newer
	// request-start epoch and updates cleanly.
	servedPtt = "alt-right-hold";
	await act(async () => {
		await client.invalidateQueries({ queryKey: desktopKeys.settings });
	});
	await flushMicrotasks();
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "AltRight",
		label: "Right-Option",
	});
	assert.equal(getVoiceLockConfig().mode, "off");
});

test("Probe 1D: ChatPage parent busyDefaultQuery refetch propagates stamped epoch to mounted useSpeechToTextManager", async (t) => {
	let servedPtt = "alt-right-hold";
	let servedVoiceLockMode = "off";
	let settingsCalls = 0;

	globalThis.__desktopTransport = async (request) => {
		if (request.op === "settings.list") {
			settingsCalls += 1;
			return {
				sections: [],
				settings: [
					{ key: "delivery.busy_default", value: "steer" },
					{ key: "keymap.push_to_talk", value: servedPtt },
					{ key: "stt.voice_lock.mode", value: servedVoiceLockMode },
					{ key: "stt.voice_lock.sensitivity", value: "standard" },
				],
			};
		}
		return { sections: [], settings: [] };
	};

	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
		},
	});
	client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { settings: 1 },
	});

	let triggerParentRefetch = null;
	const ChildComposer = () => {
		useSpeechToTextManager(
			"chat-composer",
			SpeechToTextPriority.MESSAGE_INPUT,
			{ start: () => {}, stop: () => {} },
			() => true,
		);
		return h("div", { "data-child-composer": "true" });
	};
	const ChatPageParent = ({ mountChild }) => {
		// Exact ChatPage `busyDefaultQuery` observer shape mounted before child.
		const busyDefaultQuery = useQuery({
			...backendSettingsQueryOptions(),
			queryKey: desktopKeys.settings,
			enabled: true,
			staleTime: BUSY_DEFAULT_STALE_TIME,
		});
		triggerParentRefetch = () => busyDefaultQuery.refetch();
		return h("div", null, mountChild ? h(ChildComposer) : null);
	};

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		setPushToTalkBinding("alt-right-hold");
		resetVoiceLockConfigForTest();
	});

	// Parent mounts first so its observer owns the initial settings.list fetch.
	await act(async () => {
		root.render(
			h(
				QueryClientProvider,
				{ client },
				h(ChatPageParent, { mountChild: true }),
			),
		);
	});
	await flushMicrotasks();
	assert.equal(settingsCalls, 1);
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "AltRight",
		label: "Right-Option",
	});
	assert.equal(getVoiceLockConfig().mode, "off");

	// External config change followed by parent busyDefaultQuery refetch must
	// stamp the refreshed payload so mounted useSpeechToTextManager updates.
	servedPtt = "ctrl-left-hold";
	servedVoiceLockMode = "voiceprint";
	await act(async () => {
		await triggerParentRefetch();
	});
	await flushMicrotasks();
	assert.equal(settingsCalls, 2);
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "ControlLeft",
		label: "Left-Control",
	});
	assert.equal(getVoiceLockConfig().mode, "voiceprint");
});

test("Probe 1E: Settings -> Chat navigation carries stamped settings.list to useSpeechToTextManager without an extra fetch", async (t) => {
	let servedPtt = "alt-right-hold";
	let servedVoiceLockMode = "off";
	let servedSensitivity = "standard";
	let settingsCalls = 0;

	globalThis.__desktopTransport = async (request) => {
		if (request.op === "settings.list") {
			settingsCalls += 1;
			return {
				sections: [],
				settings: [
					{
						key: "keymap.start_recording",
						section: "shortcuts",
						label: "Start recording",
						description: "Start recording",
						type: "string",
						scope: "live",
						default: "primary+shift+s",
						value: "primary+shift+s",
						is_default: true,
					},
					{
						key: "keymap.push_to_talk",
						section: "shortcuts",
						label: "Push to talk",
						description: "Push to talk",
						type: "string",
						scope: "live",
						default: "alt-right-hold",
						value: servedPtt,
						is_default: servedPtt === "alt-right-hold",
					},
					{ key: "stt.voice_lock.mode", value: servedVoiceLockMode },
					{ key: "stt.voice_lock.sensitivity", value: servedSensitivity },
				],
			};
		}
		return { sections: [], settings: [] };
	};

	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
		},
	});
	client.setQueryData(desktopKeys.capabilities, {
		desktop_available: true,
		features: { settings: 1 },
	});

	const ChatComposer = () => {
		useSpeechToTextManager(
			"chat-nav-composer",
			SpeechToTextPriority.MESSAGE_INPUT,
			{ start: () => {}, stop: () => {} },
			() => true,
		);
		return h("div", { "data-route": "chat" });
	};

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	t.after(async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		setPushToTalkBinding("alt-right-hold");
		resetVoiceLockConfigForTest();
	});

	// 1. Start in Chat so bindingEpoch > 0 and voiceLockEpoch > 0 are hydrated.
	await act(async () => {
		root.render(h(QueryClientProvider, { client }, h(ChatComposer)));
	});
	await flushMicrotasks();
	assert.equal(settingsCalls, 1);
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "AltRight",
		label: "Right-Option",
	});
	assert.equal(getVoiceLockConfig().mode, "off");

	// 2. Navigate to Settings (unmounting Chat), invalidate cache, and let
	// SpeechShortcutsGroup own the settings.list refetch with updated values.
	servedPtt = "meta-left-hold";
	servedVoiceLockMode = "first_speaker";
	servedSensitivity = "strict";
	client.removeQueries({ queryKey: desktopKeys.settings });
	await act(async () => {
		root.render(h(QueryClientProvider, { client }, h(SpeechShortcutsGroup)));
	});
	await flushMicrotasks();
	assert.equal(settingsCalls, 2);

	// 3. Navigate back to Chat within the 10s staleTime: 0 extra settings.list
	// calls, and useSpeechToTextManager hydrates the stamped Settings payload.
	await act(async () => {
		root.render(h(QueryClientProvider, { client }, h(ChatComposer)));
	});
	await flushMicrotasks();
	assert.equal(
		settingsCalls,
		2,
		"navigating from Settings back to Chat within staleTime must reuse the cached settings.list payload",
	);
	assert.deepEqual(resolvePushToTalkBinding(), {
		code: "MetaLeft",
		label: "Left-Command",
	});
	assert.equal(getVoiceLockConfig().mode, "first_speaker");
	assert.equal(getVoiceLockConfig().sensitivity, "strict");
});
