import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { userEvent } from "@storybook/test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE CHILD COMPOSER'S HOST, DRIVEN (`docs/SUBAGENT_COMPOSER.md` § 5): the real
 * `useChildComposer` over a faked transport, and the real `RunChildReader` over
 * the capability flag.
 *
 * WHAT IS REAL: the hook, its pure model, the shared `MessageInput` (mounted by
 * the reader's composer), the reader, the fixture rows. WHAT IS FAKED, and only
 * that: `desktopResult`, routed to `globalThis.__childRequest` so each case can
 * answer the wire with § 7's fixtures (`injected`, `resumed` with a new id,
 * `409 child_not_live (resumable)`), and the capability hook, which this file
 * does not exercise.
 *
 * WHAT IT PINS.
 *  1. A send on a LIVE child is `subagents.message` with no `resume` and the
 *     chord's delivery; the ack is accepted and nothing re-keys.
 *  2. A send on a SETTLED child carries `resume: true`, and a `resumed` ack
 *     re-keys the host (`jobId`, `conversationId`, `speechRegistrationId`) and
 *     calls `onResumed` with the NEW id (§ 3.5's rule for every client).
 *  3. A `child_not_live (resumable)` refusal is surfaced through `sendError`
 *     with the resumable key, and the NEXT press carries `resume: true` — the
 *     race § 3.1 names, closed without a relaunch the user did not see coming.
 *  4. Stop while live is `subagents.pause`; `/model` and `/effort` with an
 *     argument are `subagents.set_model` and re-read `subagents.status`.
 *  5. The reader mounts the composer with the capability and the read-only
 *     foot (plus the `unsupported` sentence) without it.
 *
 * jsdom has no layout engine; nothing here is visual evidence.
 */

const DOM = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/chat",
});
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
const storage = new Map();
Object.defineProperty(DOM.window, "localStorage", {
	configurable: true,
	value: {
		getItem: (key) => storage.get(key) ?? null,
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: (key) => storage.delete(key),
		clear: () => storage.clear(),
		key: (index) => [...storage.keys()][index] ?? null,
		get length() {
			return storage.size;
		},
	},
});
globalThis.localStorage = DOM.window.localStorage;
DOM.window.matchMedia = (query) => ({
	media: query,
	matches: false,
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});
DOM.window.requestAnimationFrame = globalThis.requestAnimationFrame = (
	callback,
) => setTimeout(() => callback(performance.now()), 0);
DOM.window.cancelAnimationFrame = globalThis.cancelAnimationFrame = (handle) =>
	clearTimeout(handle);
globalThis.ResizeObserver = class {
	observe() {}
	disconnect() {}
	unobserve() {}
};
DOM.window.HTMLCanvasElement.prototype.getContext = () => ({
	measureText: (text) => ({ width: String(text).length * 8 }),
	font: "",
	fillText: () => {},
	clearRect: () => {},
	save: () => {},
	restore: () => {},
});
DOM.window.electron = {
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
DOM.window.api = {
	ipcRenderer: {
		invoke: async () => ({}),
		send: () => {},
		on: () => {},
		once: () => {},
		removeListener: () => {},
		removeAllListeners: () => {},
	},
	readFile: undefined,
	platform: "darwin",
};
globalThis.api = DOM.window.api;
if (!globalThis.crypto?.randomUUID) {
	const { webcrypto } = await import("node:crypto");
	globalThis.crypto = webcrypto;
}

/** The faked wire: every `desktopResult` lands here, in order. */
const requests = [];
let answer = async () => ({});
globalThis.__childRequest = async (request) => {
	requests.push(request);
	return answer(request);
};

const DESKTOP_API_MODULE_RE = /@shared\/api\/local-operator\/desktop-api$/;
const ANY_MODULE_RE = /.*/;
const SOURCE = "src/renderer/src/features/chat/components/run-details";
const bundle = await build({
	stdin: {
		contents: `
			export { useChildComposer } from "./${SOURCE}/use-child-composer";
			export { RunChildReader } from "./${SOURCE}/run-child-reader";
			export { childrenOf, deriveRunDetails } from "./${SOURCE}/run-detail-model";
			export * as fixtures from "./${SOURCE}/run-details.fixtures";
		`,
		loader: "tsx",
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import", "module", "default"],
	jsx: "automatic",
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	alias: {
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@renderer": `${process.cwd()}/src/renderer/src`,
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
		".eot": "empty",
	},
	define: { "import.meta.env": "__viteEnv" },
	banner: {
		js: [
			'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
			'const __viteEnv = { VITE_LOCAL_OPERATOR_API_URL: "http://127.0.0.1:45999" };',
		].join("\n"),
	},
	plugins: [
		{
			name: "child-composer-transport-fixture",
			setup(builder) {
				builder.onResolve({ filter: DESKTOP_API_MODULE_RE }, () => ({
					path: "transport",
					namespace: "child-fixture",
				}));
				builder.onLoad(
					{ filter: ANY_MODULE_RE, namespace: "child-fixture" },
					() => ({
						contents: `export * from ${JSON.stringify(
							`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`,
						)};
export const desktopResult = (request) => globalThis.__childRequest(request);`,
						loader: "js",
						resolveDir: process.cwd(),
					}),
				);
			},
		},
	],
	logLevel: "silent",
});
const CACHE = join(
	process.cwd(),
	"node_modules",
	".cache",
	"child-composer-host",
);
mkdirSync(CACHE, { recursive: true });
const bundlePath = join(CACHE, "host.mjs");
await writeFile(bundlePath, bundle.outputFiles[0].text);
const {
	useChildComposer,
	RunChildReader,
	childrenOf,
	deriveRunDetails,
	fixtures,
} = await import(pathToFileURL(bundlePath).href);
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import(
	"@tanstack/react-query"
);

const h = React.createElement;
const SESSION = "a1b2c3d4e5f6";
const UUID_RE = /^[0-9a-f-]{36}$/;

/** A roster row for the hook, from the fixture's reader child. */
const details = deriveRunDetails({
	nowMs: fixtures.FIXTURE_NOW_MS,
	jobs: [fixtures.readerChild()],
	todos: [],
});
const baseRow = details.lineage.find((row) => row.id === "job-reader");
assert.ok(baseRow, "the fixture must carry the reader child");
/** The same row, re-ided to a wire-shaped child id and re-stated. */
const rowWith = (overrides) => ({
	...baseRow,
	id: "0123456789ab",
	childSessionId: "fedcba987654",
	...overrides,
});

const mounts = [];
after(async () => {
	for (const { root, client } of mounts) {
		await act(async () => root.unmount());
		client.clear();
	}
});

/**
 * A probe that renders nothing and hands the hook's answer out through
 * `onHost`, so every case reads the real host object rather than a copy.
 */
const Probe = ({ input, onHost }) => {
	const host = useChildComposer(input);
	onHost(host);
	return null;
};
const mountHook = async (input) => {
	let latest = null;
	const hostEl = document.createElement("div");
	document.body.append(hostEl);
	const root = createRoot(hostEl);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const render = async (next) => {
		await act(async () => {
			root.render(
				h(
					QueryClientProvider,
					{ client },
					h(Probe, {
						input: next,
						onHost: (host) => {
							latest = host;
						},
					}),
				),
			);
		});
	};
	await render(input);
	mounts.push({ root, client });
	return { host: () => latest, render };
};

const settle = () =>
	act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

test("a live child: send is subagents.message with the chord's delivery and no resume", async () => {
	requests.length = 0;
	answer = async (request) =>
		request.op === "subagents.status"
			? {
					job_id: "0123456789ab",
					model: { provider: "anthropic", model_id: "claude", label: "Claude" },
					effort: "high",
					effort_choices: ["low", "high"],
				}
			: {
					detail: "steer injected",
					job_id: "0123456789ab",
					outcome: "injected",
				};
	const resumed = [];
	const { host } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "running", streaming: true }),
		messagingEnabled: true,
		busyDefault: "steer",
		onResumed: (id) => resumed.push(id),
	});
	await settle();
	assert.equal(host().mode, "live");
	// The status read happened once on open and shaped the strip.
	assert.equal(requests.filter((r) => r.op === "subagents.status").length, 1);
	assert.equal(
		host().input.sessionStatus.frontend.effective_model.model_id,
		"claude",
	);
	assert.equal(
		host().input.sessionStatus.frontend.effective_model.reasoning_effort,
		"high",
	);
	assert.deepEqual(
		host().input.sessionStatus.effortEntities.map((e) => e.name),
		["low", "high"],
	);
	assert.equal(host().input.isLoading, true, "isLoading is JobState.streaming");
	assert.equal(host().input.canonicalStop.active, true);
	assert.equal(host().input.conversationId, `subagent:${SESSION}:0123456789ab`);
	assert.equal(host().input.speechRegistrationId, "subagent:0123456789ab");

	let outcome;
	await act(async () => {
		outcome = await host().input.onSendMessage(
			"look at the tests",
			[],
			undefined,
			undefined,
			undefined,
			"typed",
			undefined,
			"queue",
		);
	});
	assert.equal(outcome, true);
	const send = requests.find((r) => r.op === "subagents.message");
	assert.ok(send, "a subagents.message was issued");
	assert.equal(send.sessionId, SESSION);
	assert.equal(send.childId, "0123456789ab");
	assert.match(send.requestId, UUID_RE);
	assert.equal(send.text, "look at the tests");
	assert.equal(send.delivery, "queue");
	assert.equal(send.inputMode, "typed");
	assert.equal("resume" in send, false, "a live child never carries resume");
	assert.equal("mode" in send, false, "the child op has no mode");
	assert.deepEqual(resumed, []);
	// A queued steer is recallable: Esc issues subagents.recall with its id.
	let prevented = false;
	await act(async () => {
		host().onKeyDown({
			key: "Escape",
			defaultPrevented: false,
			preventDefault: () => {
				prevented = true;
			},
			stopPropagation: () => {},
		});
	});
	await settle();
	assert.equal(prevented, true);
	const recall = requests.find((r) => r.op === "subagents.recall");
	assert.ok(recall, "Esc recalls the queued steer");
	assert.equal(recall.commandId, send.requestId);

	// Stop while live is a pause.
	await act(async () => {
		host().input.canonicalStop.onStop();
	});
	await settle();
	const pause = requests.find((r) => r.op === "subagents.pause");
	assert.ok(pause, "Stop pauses the child");
	assert.equal(pause.childId, "0123456789ab");

	// /effort and /model with an argument land as set_model and re-read status.
	const statusBefore = requests.filter(
		(r) => r.op === "subagents.status",
	).length;
	await act(async () => {
		host().input.sessionStatus.onCommand({ name: "effort", args: "low" });
	});
	await settle();
	const effort = requests.find(
		(r) => r.op === "subagents.set_model" && r.effort,
	);
	assert.ok(effort, "/effort <rung> is subagents.set_model");
	assert.equal(effort.effort, "low");
	assert.equal("provider" in effort, false);
	await act(async () => {
		host().input.sessionStatus.onCommand({
			name: "model",
			args: "openai/gpt-5",
		});
	});
	await settle();
	const model = requests.find(
		(r) => r.op === "subagents.set_model" && r.provider,
	);
	assert.ok(model, "/model provider/id is subagents.set_model");
	assert.equal(model.provider, "openai");
	assert.equal(model.modelId, "gpt-5");
	assert.equal(
		requests.filter((r) => r.op === "subagents.status").length,
		statusBefore + 2,
		"each pick re-reads the child's status",
	);
	// A bare /model opens the child's own picker rather than dispatching anything.
	await act(async () => {
		host().input.sessionStatus.onCommand(
			{ name: "model", args: "" },
			document.body,
		);
	});
	assert.equal(host().picker?.kind, "model");
	// /context has no child route and is ignored, never forwarded.
	const before = requests.length;
	await act(async () => {
		host().input.sessionStatus.onCommand({ name: "context", args: "" });
	});
	assert.equal(requests.length, before);
});

test("a settled child: send carries resume and a resumed ack re-keys the host", async () => {
	requests.length = 0;
	answer = async (request) =>
		request.op === "subagents.status"
			? {}
			: {
					detail: "resumed",
					job_id: "9c21aabbccdd",
					outcome: "resumed",
					resumed_from: "0123456789ab",
				};
	const resumed = [];
	const { host } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "done" }),
		messagingEnabled: true,
		busyDefault: "queue",
		onResumed: (id) => resumed.push(id),
	});
	await settle();
	assert.equal(host().mode, "resume");
	assert.equal(
		host().input.canonicalStop.active,
		false,
		"nothing to stop on a settled child",
	);
	await act(async () => {
		await host().input.onSendMessage(
			"continue",
			[],
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"queue",
		);
	});
	await settle();
	const send = requests.find((r) => r.op === "subagents.message");
	assert.equal(send.resume, true);
	assert.equal("delivery" in send, false, "a resume has nothing to steer");
	assert.deepEqual(resumed, ["9c21aabbccdd"]);
	assert.equal(host().jobId, "9c21aabbccdd");
	assert.equal(host().input.conversationId, `subagent:${SESSION}:9c21aabbccdd`);
	assert.equal(host().input.speechRegistrationId, "subagent:9c21aabbccdd");
});

test("Esc with nothing queued is claimed (never the parent's interrupt) but left to the pane's ladder", async () => {
	requests.length = 0;
	answer = async () => ({});
	const { host } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "running", streaming: true, contextTokens: null }),
		messagingEnabled: true,
		busyDefault: "steer",
		onResumed: () => {},
	});
	await settle();
	let prevented = false;
	let stopped = false;
	await act(async () => {
		host().onKeyDown({
			key: "Escape",
			defaultPrevented: false,
			preventDefault: () => {
				prevented = true;
			},
			stopPropagation: () => {
				stopped = true;
			},
		});
	});
	await settle();
	// `preventDefault` is what `interruptEscapeApplies` reads: a prevented press
	// never reaches the parent's turn interrupt (round 1, M2).
	assert.equal(prevented, true, "the press is claimed against the interrupt");
	// Not stopped: the pane's document-level ladder still answers a prevented
	// press from inside the pane and leaves the reader, as the TUI's esc does.
	assert.equal(stopped, false, "the pane ladder still sees the press");
	assert.equal(
		requests.filter((r) => r.op === "subagents.recall").length,
		0,
		"nothing to recall, nothing sent",
	);
	// A press something else already claimed is left alone.
	let touched = false;
	await act(async () => {
		host().onKeyDown({
			key: "Escape",
			defaultPrevented: true,
			preventDefault: () => {
				touched = true;
			},
			stopPropagation: () => {
				touched = true;
			},
		});
	});
	assert.equal(touched, false);
	// The slot-B hints are the child's own, and Stop carries no key (D1).
	assert.equal(
		host().input.controlHints.stop,
		"Pause this subagent (resumable)",
	);
	assert.match(host().input.controlHints.steer, /Enter steers/);
	assert.doesNotMatch(host().input.controlHints.steer, /Esc/);
	assert.equal(host().input.controlHints.stopKeyshortcuts, null);
	// Without a roster reading, the child strip withholds the context ring.
	assert.equal(host().input.sessionStatus.withholdContext, true);
});

test("a settled child: a model/effort pick is stashed, painted pending, and rides the resume (M3)", async () => {
	requests.length = 0;
	answer = async (request) =>
		request.op === "subagents.status"
			? {
					job_id: request.childId,
					model: { provider: "anthropic", model_id: "claude", label: "Claude" },
					effort: "",
					effort_choices: ["low", "high"],
				}
			: request.op === "subagents.set_model"
				? // Resolve a tick late and record how many requests the wire had seen
					// by then: the re-key's own status read is issued BEFORE this
					// resolves, so only a read issued after it proves the m5 re-read.
					new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
						effortResolvedAt = requests.length;
						return { detail: "effort set" };
					})
				: {
						detail: "resumed",
						job_id: "9c21aabbccdd",
						outcome: "resumed",
						resumed_from: "0123456789ab",
					};
	let effortResolvedAt = -1;
	const resumed = [];
	const { host } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "done" }),
		messagingEnabled: true,
		busyDefault: "steer",
		onResumed: (id) => resumed.push(id),
	});
	await settle();
	assert.equal(host().mode, "resume");
	assert.deepEqual(host().pendingPick, { model: null, effort: null });
	// The pick does NOT go to set_model (the runtime would answer
	// child_not_live); it is held for the resume and shown as pending.
	let refusal;
	await act(async () => {
		refusal = await host().applyPick({
			kind: "model",
			provider: "openai",
			modelId: "gpt-5",
		});
	});
	assert.equal(refusal, null);
	await act(async () => {
		refusal = await host().applyPick({ kind: "effort", effort: "high" });
	});
	assert.equal(refusal, null);
	assert.equal(
		requests.filter((r) => r.op === "subagents.set_model").length,
		0,
		"no set_model on a settled child",
	);
	assert.equal(host().pendingPick.model.modelId, "gpt-5");
	assert.equal(host().pendingPick.effort, "high");
	assert.deepEqual(host().input.sessionStatus.pendingModel, {
		provider: "openai",
		model_id: "gpt-5",
		display_name: null,
		reasoning_effort: "high",
		reasoning_efforts: null,
	});
	assert.equal(host().input.sessionStatus.pendingEffort, "high");
	// The resume carries the stash as `model` ("provider/model_id", § 3.1 row 3).
	await act(async () => {
		await host().input.onSendMessage("continue with the new model", []);
	});
	await settle();
	const send = requests.find((r) => r.op === "subagents.message");
	assert.equal(send.resume, true);
	assert.equal(send.model, "openai/gpt-5");
	assert.deepEqual(resumed, ["9c21aabbccdd"]);
	assert.equal(host().jobId, "9c21aabbccdd");
	// The effort half lands as one set_model on the NEW job, after the ack.
	const effort = requests.find((r) => r.op === "subagents.set_model");
	assert.ok(effort, "effort is applied after the resume");
	assert.equal(effort.childId, "9c21aabbccdd");
	assert.equal(effort.effort, "high");
	assert.equal("provider" in effort, false);
	// Cleared after `outcome: resumed`: the next send is a plain one.
	assert.deepEqual(host().pendingPick, { model: null, effort: null });
	assert.equal(host().input.sessionStatus.pendingModel, null);
	assert.equal(host().input.sessionStatus.pendingEffort, null);
	// m5: the effort apply is not fire-and-forget. Once it lands, the NEW
	// job's status is read again AFTER the set_model (not only by the re-key's
	// own racing read), so the strip's effort chip settles on the applied rung.
	await settle();
	assert.ok(effortResolvedAt >= 0, "the effort apply resolved");
	const laterReads = requests
		.slice(effortResolvedAt)
		.filter((r) => r.op === "subagents.status");
	assert.ok(
		laterReads.length >= 1,
		"status is re-read after the effort apply RESOLVED",
	);
	assert.ok(
		laterReads.every((r) => r.childId === "9c21aabbccdd"),
		"the re-read targets the resumed job, never the old one",
	);
	assert.equal(host().input.sendError, undefined, "a landed apply is quiet");
});

test("a refused post-resume effort apply is surfaced as a polite notice, not dropped (m5)", async () => {
	requests.length = 0;
	answer = async (request) => {
		if (request.op === "subagents.status") return {};
		if (request.op === "subagents.set_model") {
			// The resumed child settled before the effort reached it.
			const error = new Error("child is not live");
			Object.assign(error, {
				status: 409,
				code: "child_not_live",
				detail: { code: "child_not_live", resumable: true },
			});
			throw error;
		}
		return {
			detail: "resumed",
			job_id: "9c21aabbccdd",
			outcome: "resumed",
			resumed_from: "0123456789ab",
		};
	};
	const { host } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "done" }),
		messagingEnabled: true,
		busyDefault: "steer",
		onResumed: () => {},
	});
	await settle();
	await act(async () => {
		await host().applyPick({ kind: "effort", effort: "high" });
	});
	let outcome;
	await act(async () => {
		outcome = await host().input.onSendMessage("go", []);
	});
	await settle();
	// The send itself landed: the press succeeds and the box clears.
	assert.equal(outcome, true);
	assert.equal(host().jobId, "9c21aabbccdd");
	const effort = requests.find((r) => r.op === "subagents.set_model");
	assert.equal(effort?.childId, "9c21aabbccdd");
	// The refusal is told, in the backend's words, as a non-retryable polite
	// note — the pick is no longer silently lost.
	assert.equal(host().input.sendError?.message, "child is not live");
	assert.equal(host().input.sendError?.code, "child_not_live");
	assert.equal(host().input.sendError?.retry, false);
	assert.equal(host().input.sendError?.polite, true);
	// The stash is still cleared: the resumed child runs on its launch effort,
	// and a later pick on the NEW job is a live `set_model`.
	assert.deepEqual(host().pendingPick, { model: null, effort: null });
});

test("a live send never carries the stash, and a re-keyed composer drops it", async () => {
	requests.length = 0;
	answer = async (request) =>
		request.op === "subagents.status"
			? {}
			: {
					detail: "steer injected",
					job_id: request.childId,
					outcome: "injected",
				};
	const { host, render } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "done" }),
		messagingEnabled: true,
		busyDefault: "steer",
		onResumed: () => {},
	});
	await settle();
	await act(async () => {
		await host().applyPick({ kind: "model", provider: "openai", modelId: "o" });
	});
	assert.equal(host().pendingPick.model.modelId, "o");
	// The pane re-keys the reader to another job: the stash was job A's.
	await render({
		sessionId: SESSION,
		row: rowWith({ id: "aaaaaaaaaaaa", status: "running" }),
		messagingEnabled: true,
		busyDefault: "steer",
		onResumed: () => {},
	});
	await settle();
	assert.equal(host().jobId, "aaaaaaaaaaaa");
	assert.deepEqual(host().pendingPick, { model: null, effort: null });
	await act(async () => {
		await host().input.onSendMessage("hello", []);
	});
	await settle();
	const send = requests.find((r) => r.op === "subagents.message");
	assert.equal("model" in send, false, "a live send has no model field");
	assert.equal("resume" in send, false);
});

test("child_not_live (resumable) is surfaced and arms the next press to resume", async () => {
	requests.length = 0;
	const { DesktopControlError } = await import(
		pathToFileURL(bundlePath).href
	).then(() =>
		import(
			`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`
		).catch(() => ({})),
	);
	let refuse = true;
	answer = async (request) => {
		if (request.op === "subagents.status") return {};
		if (refuse) {
			refuse = false;
			const error = new Error("child is not live");
			Object.assign(error, {
				status: 409,
				code: "child_not_live",
				detail: {
					code: "child_not_live",
					resumable: true,
					message: "child is not live",
				},
			});
			throw error;
		}
		return {
			job_id: "9c21aabbccdd",
			outcome: "resumed",
			resumed_from: "0123456789ab",
		};
	};
	void DesktopControlError;
	const resumed = [];
	const { host } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "running" }),
		messagingEnabled: true,
		busyDefault: "steer",
		onResumed: (id) => resumed.push(id),
	});
	await settle();
	assert.equal(host().mode, "live");
	let outcome;
	await act(async () => {
		outcome = await host().input.onSendMessage("hello", []);
	});
	await settle();
	assert.equal(outcome, false, "the text stays in the box");
	assert.equal(host().input.sendError?.code, "child_not_live");
	assert.equal(
		host().input.sendError?.messageKey,
		"ui.chat.run_details.composer.error_not_live_resumable",
	);
	assert.equal(host().input.sendError?.retry, true);
	assert.equal(
		host().mode,
		"resume",
		"the runtime's word outranks the stale row",
	);
	await act(async () => {
		outcome = await host().input.onSendMessage("hello", []);
	});
	await settle();
	assert.equal(outcome, true);
	const sends = requests.filter((r) => r.op === "subagents.message");
	assert.equal(sends.length, 2);
	assert.equal("resume" in sends[0], false, "the first press did not guess");
	assert.equal(sends[1].resume, true, "the second press resumes explicitly");
	assert.deepEqual(resumed, ["9c21aabbccdd"]);
	assert.equal(
		host().input.sendError,
		undefined,
		"a landed send clears the notice",
	);
});

test("unknown_job and a bare 404 map to their sentences; nothing is sent without the capability", async () => {
	requests.length = 0;
	answer = async (request) => {
		if (request.op === "subagents.status") return {};
		const error = new Error("no such job");
		Object.assign(error, { status: 404, code: "unknown_job" });
		throw error;
	};
	const { host } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "running" }),
		messagingEnabled: true,
		busyDefault: "steer",
		onResumed: () => {},
	});
	await settle();
	await act(async () => {
		await host().input.onSendMessage("x", []);
	});
	await settle();
	assert.equal(
		host().input.sendError?.messageKey,
		"ui.chat.run_details.composer.error_unknown_job",
	);
	assert.equal(host().input.sendError?.retry, false);

	requests.length = 0;
	const { host: closed } = await mountHook({
		sessionId: SESSION,
		row: rowWith({ status: "running" }),
		messagingEnabled: false,
		busyDefault: "steer",
		onResumed: () => {},
	});
	await settle();
	assert.equal(closed().mode, "unsupported");
	assert.equal(closed().input.unavailable, true);
	let outcome;
	await act(async () => {
		outcome = await closed().input.onSendMessage("x", []);
	});
	assert.equal(outcome, false);
	assert.deepEqual(
		requests,
		[],
		"no status read and no send without the capability",
	);
});

async function mountReader(messagingEnabled, page) {
	const row = details.lineage.find(
		(candidate) => candidate.id === "job-reader",
	);
	const hostEl = document.createElement("div");
	document.body.append(hostEl);
	const root = createRoot(hostEl);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	const reader = h(RunChildReader, {
		row,
		childRows: childrenOf(details.lineage, row),
		childrenOpenable: true,
		onOpenChild: () => undefined,
		sessionId: SESSION,
		pulse: 4,
		live: true,
		previewPage: page,
		attachmentScope: null,
		onUnopenable: () => undefined,
		measuredAtMs: fixtures.FIXTURE_NOW_MS,
		measuredAtRealMs: Date.now(),
		paneWidth: 560,
		messagingEnabled,
	});
	mounts.push({ root, client });
	await act(async () => {
		root.render(h(QueryClientProvider, { client }, reader));
	});
	await settle();
	return hostEl;
}

test("the reader mounts the composer with the capability and the read-only foot without it", async () => {
	requests.length = 0;
	answer = async () => ({});
	const page = fixtures.childPage({ includeTool: true });
	for (const enabled of [true, false]) {
		const hostEl = await mountReader(enabled, page);
		const foot = hostEl.querySelector("[data-child-composer]");
		assert.ok(foot, "the reader's foot carries its state");
		/*
		 * Both composer-enabled and read-only subagent views must inherit the
		 * parent's `canvas` ground continuously from header through footer, with
		 * no `bg-elevated` or `pane-leaf` island around the transcript body.
		 */
		assert.equal(
			hostEl.querySelector('[data-glass-region="pane-leaf"]'),
			null,
			`messagingEnabled=${enabled}: reader must not stamp data-glass-region="pane-leaf"`,
		);
		const body = hostEl.querySelector(
			"[data-lo-child-transcript-clip]",
		)?.parentElement;
		assert.ok(
			body,
			`messagingEnabled=${enabled}: transcript body wrapper mounted`,
		);
		assert.equal(
			body.classList.contains("bg-elevated"),
			false,
			`messagingEnabled=${enabled}: transcript body must not paint bg-elevated`,
		);
		assert.equal(
			body.getAttribute("data-glass-region"),
			null,
			`messagingEnabled=${enabled}: transcript body must not override data-glass-region`,
		);
		if (enabled) {
			assert.equal(foot.dataset.childComposer, "live");
			const box = hostEl.querySelector("textarea");
			assert.ok(box, "the composer's textarea is mounted");
			assert.equal(box.getAttribute("placeholder"), "Message subagent…");
			const band = foot.querySelector("[data-lo-composer-band]");
			assert.ok(band, "the shared composer band is mounted");
			assert.ok(band.classList.contains("px-6"), "keeps the parent gutter");
			assert.equal(foot.querySelector("[data-child-composer-note]"), null);
			assert.equal(foot.classList.contains("border-t"), false);
			assert.equal(hostEl.querySelector("[data-lo-child-chip-band]"), null);
			assert.ok(
				body.querySelector(
					"[data-lo-child-transcript-fade] [data-lo-canonical-transcript]",
				),
				"the reverse scroller opts into the shared fades outside the workspace",
			);
			assert.equal(
				foot.querySelector("[data-lo-scroll-to-bottom]"),
				null,
				"the jump adds no permanent shelf occupant at the tail",
			);
			assert.equal(
				document.activeElement,
				body.querySelector("[data-lo-canonical-transcript]"),
			);
			const shelf = foot.querySelector("[data-lo-composer-shelf]");
			assert.ok(shelf, "the child uses the shared metric shelf");
			assert.equal(shelf.querySelector("[data-lo-cwd-chip]"), null);
			const context = shelf.querySelector(".composer-dock-context");
			assert.ok(context, "the roster's occupancy appears in the shelf");
			assert.equal(context.tagName, "SPAN", "context is not a command");
			assert.equal(context.textContent, "11.6%/200k");
			assert.equal(
				context.getAttribute("aria-label").trim(),
				"Context: 11.6%/200k.",
			);
			assert.equal(
				shelf.querySelector(".composer-dock-cost").textContent,
				"$0.080",
			);
			assert.ok(
				shelf.querySelector("[data-lo-duration]"),
				"the child clock has a home",
			);
			// The composer is a `shrink-0` sibling of the `flex-1` body, not inside it.
			assert.ok(foot.className.includes("shrink-0"));
			assert.equal(
				foot.closest("[data-lo-child-reader-body], [data-lo-child-chip-band]"),
				null,
				"the composer is outside the scroll body",
			);
			// Previewed: no CHILD request left this mount (the shared composer's
			// own reads — the settings query behind its chords — are its business).
			assert.deepEqual(
				requests.filter((r) => String(r.op).startsWith("subagents.")),
				[],
			);
		} else {
			assert.equal(foot.dataset.childComposer, "unsupported");
			assert.equal(hostEl.querySelector("textarea"), null);
			assert.ok(foot.textContent.includes("Read-only"));
			assert.ok(foot.textContent.includes("predates subagent messaging"));
			assert.equal(
				foot.classList.contains("px-6"),
				true,
				"ReadOnlyFooter carries CHAT_COLUMN_INSET (px-6)",
			);
			assert.equal(
				foot.classList.contains("@container/chatcol"),
				true,
				"ReadOnlyFooter carries CHAT_COLUMN_CONTAINER",
			);
			assert.equal(
				foot
					.querySelector("p")
					?.classList.contains(
						"@min-[750px]/chatcol:max-w-[var(--lo-chat-measure)]",
					),
				true,
				"ReadOnlyFooter copy carries CHAT_MEASURE",
			);
		}
	}
});

test("a child jumps from history via the dock shelf and returns focus to the transcript", async (t) => {
	const matchMedia = window.matchMedia;
	t.mock.method(window, "matchMedia", (query) => ({
		...matchMedia(query),
		// Assert the actual landing without relying on jsdom animation frames.
		matches: query === "(prefers-reduced-motion: reduce)",
	}));
	const hostEl = await mountReader(true, fixtures.childPage());
	const scroller = hostEl.querySelector("[data-lo-canonical-transcript]");
	const shelf = hostEl.querySelector("[data-lo-composer-shelf]");
	const jump = () => hostEl.querySelector("[data-lo-scroll-to-bottom]");
	const keyboard = userEvent.setup({ document });
	scroller.focus();
	assert.ok(document.activeElement === scroller, "start in the transcript");
	assert.equal(jump(), null);

	// jsdom supplies no layout or native PageUp scrolling. Feed the normal
	// top-down scroller the resulting geometry and let its scroll listener react.
	Object.defineProperties(scroller, {
		clientHeight: { value: 300 },
		scrollHeight: { value: 1200 },
	});
	await act(async () => {
		await keyboard.keyboard("{PageUp}");
		scroller.scrollTop = 600;
		scroller.dispatchEvent(new Event("scroll"));
	});
	await settle();
	const button = jump();
	assert.ok(button);
	assert.equal(
		button.parentElement,
		shelf,
		"the jump must not float over history",
	);
	assert.equal(
		shelf.firstElementChild,
		button,
		"the jump precedes the readings",
	);
	assert.equal(button.getAttribute("aria-label"), "Scroll to bottom");

	// Reverse-tab through the existing metric stops; don't skip them or any
	// transcript row actions with a special focus path.
	hostEl.querySelector("textarea").focus();
	for (const target of [
		shelf.querySelector("[data-lo-duration] [tabindex='0']"),
		shelf.querySelector(".composer-dock-cost"),
		shelf.querySelector(".composer-dock-context"),
		button,
	]) {
		await act(async () => keyboard.tab({ shift: true }));
		assert.ok(
			document.activeElement === target,
			`reverse Tab reaches ${target?.getAttribute("aria-label")}`,
		);
	}
	await act(async () => keyboard.keyboard("{Enter}"));
	// The tail of a top-down scroller is its range: 1200 - 300.
	assert.equal(
		scroller.scrollTop,
		900,
		"the real scroll hook reaches the tail",
	);
	assert.equal(jump(), null);
	assert.ok(
		document.activeElement === scroller,
		"the disappearing jump returns focus",
	);
});
