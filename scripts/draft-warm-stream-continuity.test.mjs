/**
 * Regression suite for draft-warm stream continuity and re-arm race fixes:
 *
 *   - U1: Adopting a warmed draft (`streamId` unchanged, `isSession` flipping
 *     `false -> true`) preserves the live `/events` SSE subscription and
 *     `frontend`/`status`/`hydrated`/receipt state without tearing down the
 *     bridge or wiping back to `"connecting"`; subsequent 404s read the live
 *     `isSessionRef`, and actual `streamId` changes still reset + reconnect.
 *   - U2: `setDraftModel` and `setCwd` equality guards preserve `warmId`;
 *     changing them drops `warmId` and re-arms on subsequent non-empty input;
 *     in-flight mint dedup collapses rapid keystrokes to one `sessions.draft`
 *     request while allowing a rotated `draftRequestId` or transient-failure
 *     retry; `restageDraft` carrying text re-arms on typing; `message-input.tsx`
 *     emits `onComposerInput` on non-empty input/suggestions/attachments while
 *     `useWarmSession` remains latched to one warm per session.
 *   - U3: Fast send where a slow `sessions.draft` resolves while `row.pending`
 *     is true never stamps `warmId` (preventing a throwaway ~283 MB runtime).
 *   - U4: Cold / unadopted `admitChatDraft` (`id !== draft.warmId`) calls
 *     `prewarmSessionStream(id)` immediately upon `sessions.create` return
 *     (before `beforeAdmission` / `sessions.message` / passive effects) and
 *     `subscribeDesktopStream` adopts it; adopted warm drafts (`id === warmId`)
 *     do not open a second prewarm stream.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const REACT_FILTER = /^react$/;
const ANY_FILE_FILTER = /.*/;

const storage = new Map();
globalThis.localStorage = {
	getItem: (key) => storage.get(key) ?? null,
	setItem: (key, value) => storage.set(key, value),
	removeItem: (key) => storage.delete(key),
	clear: () => storage.clear(),
};

let rafQueue = [];
let rafSeq = 0;
let timerSeq = 0;
globalThis.requestAnimationFrame = (callback) => {
	rafQueue.push(callback);
	rafSeq += 1;
	return rafSeq;
};
globalThis.cancelAnimationFrame = () => {};

const subscriptions = [];
const rpcRequests = [];
const activeTimers = new Map();
let rpcHandler = async () => ({ status: 200, body: { result: {} } });

globalThis.window = {
	setTimeout: (callback, delay) => {
		timerSeq += 1;
		activeTimers.set(timerSeq, { callback, delay });
		return timerSeq;
	},
	clearTimeout: (id) => {
		activeTimers.delete(id);
	},
	api: {
		desktop: {
			request: async (request) => {
				rpcRequests.push(request);
				return rpcHandler(request);
			},
			stream: {
				subscribe: (args, onEvent) => {
					const entry = {
						args,
						onEvent,
						disposed: false,
						disposeCount: 0,
					};
					subscriptions.push(entry);
					return {
						dispose: () => {
							entry.disposed = true;
							entry.disposeCount += 1;
						},
					};
				},
			},
		},
	},
};

const reactStandIn = `const R = () => globalThis.__reactRuntime;
export const useState = (...a) => R().useState(...a);
export const useEffect = (...a) => R().useEffect(...a);
export const useLayoutEffect = (...a) => R().useLayoutEffect(...a);
export const useInsertionEffect = () => {};
export const useRef = (...a) => R().useRef(...a);
export const useCallback = (...a) => R().useCallback(...a);
export const useMemo = (...a) => R().useMemo(...a);
export const useSyncExternalStore = (...a) => R().useSyncExternalStore(...a);
export const useContext = () => undefined;
export const createContext = (v) => ({ _defaultValue: v, Provider: () => null, Consumer: () => null });
export const useDebugValue = () => {};
export const createElement = () => ({});
export const Fragment = Symbol("fragment");
export default { useState, useEffect, useLayoutEffect, useInsertionEffect, useRef, useCallback, useMemo, useSyncExternalStore, useContext, createContext, useDebugValue, createElement, Fragment };`;

const bundle = await build({
	stdin: {
		contents: `
			export { useCanonicalSessionStream, paintPendingSend } from "./src/renderer/src/shared/hooks/use-canonical-session";
			export { useCanonicalSessionsStore, admitChatDraft } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export { useWarmSession, WARM_SESSION_CATALOGUE_VERSION } from "./src/renderer/src/shared/hooks/use-warm-session";
			export { subscribeDesktopStream, prewarmSessionStream, discardPrewarmedStream, prewarmedSessionStreamId } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities";
			export { registerPrewarmDisplayModeReader } from "./src/renderer/src/shared/api/local-operator/stream-prewarm-seam";
			export { DISPLAY_SEED_STORAGE_KEY, HIDE_CROSS_SESSION_KEY } from "./src/renderer/src/features/chat/canonical/display-settings";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@shared/i18n": "./src/i18n",
		"@features": "./src/renderer/src/features",
	},
	plugins: [
		{
			name: "draft-warm-continuity-react",
			setup(builder) {
				builder.onResolve({ filter: REACT_FILTER }, () => ({
					path: "react",
					namespace: "react-stand-in",
				}));
				builder.onLoad(
					{ filter: ANY_FILE_FILTER, namespace: "react-stand-in" },
					() => ({
						contents: reactStandIn,
						loader: "js",
					}),
				);
			},
		},
	],
});

const bundleDir = await mkdtemp(join(tmpdir(), "draft-warm-continuity-"));
const bundleFile = join(bundleDir, "bundle.mjs");
let loaded;
try {
	await writeFile(bundleFile, bundle.outputFiles[0].text, "utf8");
	loaded = await import(pathToFileURL(bundleFile).href);
} finally {
	await rm(bundleDir, { recursive: true, force: true });
}
const {
	useCanonicalSessionStream,
	paintPendingSend,
	useCanonicalSessionsStore,
	admitChatDraft,
	useConversationInputStore,
	useWarmSession,
	WARM_SESSION_CATALOGUE_VERSION,
	subscribeDesktopStream,
	prewarmSessionStream,
	discardPrewarmedStream,
	prewarmedSessionStreamId,
	recordStreamCapabilityFlags,
	registerPrewarmDisplayModeReader,
	DISPLAY_SEED_STORAGE_KEY,
	HIDE_CROSS_SESSION_KEY,
} = loaded;

const CWD = "/tmp/draft-warm-continuity";
const SUB_ID = "0123456789abcdef0123456789abcdef";
const BRIDGE_EPOCH = "bridge-epoch-1";
const OWNER_EPOCH = "owner-epoch-1";

function makeRuntime() {
	const cells = [];
	let cursor = 0;
	let effects = [];
	const runtime = { render: () => null };
	const rerender = () => {
		cursor = 0;
		effects = [];
		const out = runtime.render();
		const flushed = effects;
		effects = [];
		for (const fn of flushed) fn?.();
		return out;
	};
	runtime.rerender = rerender;
	runtime.unmount = () => {
		for (const cell of cells) {
			if (typeof cell?.cleanup === "function") {
				cell.cleanup();
				cell.cleanup = undefined;
			}
		}
	};
	const slot = () => {
		const index = cursor++;
		if (!cells[index]) cells[index] = {};
		return cells[index];
	};
	const unchanged = (was, next) =>
		was !== undefined &&
		next !== undefined &&
		was.length === next.length &&
		was.every((value, index) => Object.is(value, next[index]));
	globalThis.__reactRuntime = {
		useState: (init) => {
			const cell = slot();
			if (!("state" in cell))
				cell.state = typeof init === "function" ? init() : init;
			return [
				cell.state,
				(value) => {
					const next = typeof value === "function" ? value(cell.state) : value;
					if (Object.is(next, cell.state)) return;
					cell.state = next;
					rerender();
				},
			];
		},
		useRef: (init) => {
			const cell = slot();
			if (!("ref" in cell)) cell.ref = { current: init };
			return cell.ref;
		},
		useCallback: (fn, deps) => {
			const cell = slot();
			if (!cell.fn || !unchanged(cell.deps, deps)) {
				cell.fn = fn;
				cell.deps = deps;
			}
			return cell.fn;
		},
		useMemo: (fn, deps) => {
			const cell = slot();
			if (!("value" in cell) || !unchanged(cell.deps, deps)) {
				cell.value = fn();
				cell.deps = deps;
			}
			return cell.value;
		},
		useEffect: (fn, deps) => {
			const cell = slot();
			if (!cell.mounted || !unchanged(cell.deps, deps)) {
				const prev = cell.cleanup;
				cell.mounted = true;
				cell.deps = deps;
				effects.push(() => {
					if (typeof prev === "function") prev();
					cell.cleanup = fn();
				});
			}
		},
		useLayoutEffect: (fn, deps) => {
			const cell = slot();
			if (!cell.mounted || !unchanged(cell.deps, deps)) {
				const prev = cell.cleanup;
				cell.mounted = true;
				cell.deps = deps;
				effects.push(() => {
					if (typeof prev === "function") prev();
					cell.cleanup = fn();
				});
			}
		},
		useSyncExternalStore: (subscribe, getSnapshot) => {
			const cell = slot();
			if (!cell.unsub) cell.unsub = subscribe(() => rerender());
			return getSnapshot();
		},
	};
	return runtime;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function pump() {
	for (let i = 0; i < 6; i += 1) {
		await Promise.resolve();
		while (rafQueue.length > 0) {
			const batch = rafQueue.splice(0, rafQueue.length);
			for (const cb of batch) cb(performance.now());
		}
		await settle();
	}
}

function resetHarness() {
	const existing = prewarmedSessionStreamId();
	if (existing) discardPrewarmedStream(existing);
	subscriptions.length = 0;
	rpcRequests.length = 0;
	activeTimers.clear();
	rafQueue = [];
	storage.clear();
	registerPrewarmDisplayModeReader(null);
	recordStreamCapabilityFlags(null);
	rpcHandler = async (request) => {
		if (request.op === "sessions.history") {
			return {
				status: 200,
				body: {
					result: { entries: [], has_more: false, cursor_missing: false },
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};
	useCanonicalSessionsStore.setState({
		sessions: [],
		placementFacts: {},
		activeSessionId: null,
		activeDraftKey: null,
		drafts: {},
		cwd: CWD,
		draftWarmable: true,
		draftFastCarries: true,
		error: null,
	});
	useConversationInputStore.setState({ inputByConversation: {} });
}

function openFrame(sessionId, seq = 1) {
	return {
		session_id: sessionId,
		epoch: BRIDGE_EPOCH,
		seq,
		type: "open",
		payload: {
			subscription_id: SUB_ID,
			gap: false,
			watch_ttl_seconds: 45,
		},
	};
}

function snapshotFrame(sessionId, seq = 2, streaming = false) {
	return {
		session_id: sessionId,
		epoch: BRIDGE_EPOCH,
		seq,
		type: "snapshot",
		payload: {
			cold: false,
			frontend: {
				state_version: 1,
				epoch: OWNER_EPOCH,
				sequence: 1,
				live_cursor: null,
				snapshot: {
					state_version: 1,
					session_id: sessionId,
					epoch: OWNER_EPOCH,
					sequence: 1,
					cwd: CWD,
					conversation_title: "",
					conversation_title_user_set: false,
					conversation_title_forked: false,
					goal: "",
					active_agent: "",
					active_team: "",
					selected_model: null,
					effective_model: null,
					streaming,
					generation: 1,
					pending_gate: null,
					history_cursor: null,
					live_events: [],
					queued_steering: [],
					jobs: [],
					todos: [],
					wakes: [],
					mcp_servers: [],
					model_catalogue: [],
					context_tokens: 0,
					context_window: 200000,
					context_is_estimate: false,
					context_breakdown: null,
					last_usage: null,
				},
			},
			history: {
				entries: [],
				has_more: false,
				cursor_missing: false,
			},
		},
	};
}

function frontendUpdateFrame(sessionId, seq, sequence, streaming) {
	return {
		session_id: sessionId,
		epoch: BRIDGE_EPOCH,
		seq,
		type: "frontend.update",
		payload: {
			epoch: OWNER_EPOCH,
			sequence,
			changes: { streaming },
		},
	};
}

/* ========================================================================== *
 * Fix U1: Preserve live warmed SSE stream & frontend state across adoption   *
 * ========================================================================== */

test("U1: adopting a warmed draft (same streamId, isSession false -> true) keeps live SSE and frontend intact", async () => {
	resetHarness();
	const WARM_ID = "a1b2c3d4e5f6";
	const DRAFT_KEY = "draft:test-u1";

	const streamId = WARM_ID;
	let isSession = false;
	let identity = DRAFT_KEY;
	let handle = null;

	const runtime = makeRuntime();
	runtime.render = () => {
		handle = useCanonicalSessionStream(
			streamId,
			Boolean(streamId),
			isSession,
			identity,
		);
		return handle;
	};
	runtime.rerender();

	assert.equal(
		subscriptions.length,
		1,
		"draft bridge opens one SSE subscription",
	);
	assert.equal(subscriptions[0].args.sessionId, WARM_ID);

	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(WARM_ID, 1)),
	});
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(snapshotFrame(WARM_ID, 2, false)),
	});
	await pump();

	assert.equal(handle.status, "live");
	assert.equal(handle.subscriptionId, SUB_ID);
	assert.equal(handle.frontend?.streaming, false);
	assert.equal(handle.hydrated, true);
	assert.deepEqual(handle.receipt, { epoch: BRIDGE_EPOCH, seq: 2 });

	// Materialize the draft into the SAME adopted sessionId (`isSession: false -> true`).
	isSession = true;
	identity = WARM_ID;
	runtime.rerender();

	assert.equal(
		subscriptions.length,
		1,
		"adopting the warmed id must NOT open a second SSE subscription",
	);
	assert.equal(
		subscriptions[0].disposed,
		false,
		"adopting the warmed id must NOT tear down the live SSE (bridge refcount stays > 0)",
	);
	assert.equal(
		handle.status,
		"live",
		"status must stay live rather than resetting to connecting",
	);
	assert.notEqual(
		handle.frontend,
		null,
		"frontend state must not be wiped to null",
	);
	assert.equal(handle.subscriptionId, SUB_ID);
	assert.equal(handle.hydrated, true);
	assert.equal(handle.awaitingHydration, false);
	assert.deepEqual(handle.receipt, { epoch: BRIDGE_EPOCH, seq: 2 });

	// Live thinking frame arrives on the preserved SSE #1 with zero reconnect.
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(frontendUpdateFrame(WARM_ID, 3, 2, true)),
	});
	await pump();
	assert.equal(
		handle.frontend?.streaming,
		true,
		"preserved SSE immediately delivers streaming=true (thinking)",
	);

	// A 404 arriving AFTER materialization must read live `isSessionRef.current === true`
	// and take the real session 404 arm (missing: true), NOT the draft retirement arm.
	subscriptions[0].onEvent({ kind: "error", status: 404, detail: "not found" });
	await pump();
	assert.equal(
		handle.missing,
		true,
		"post-materialization 404 must be treated as a real session 404",
	);
	assert.equal(handle.status, "unavailable");

	runtime.unmount();
});

test("U1: changing streamId after adoption or on fallback still resets and reconnects cleanly", async () => {
	resetHarness();
	const WARM_ID = "111122223333";
	const FALLBACK_ID = "444455556666";
	const NEXT_SESSION_ID = "777788889999";

	let streamId = WARM_ID;
	let isSession = false;
	let identity = "draft:test-u1-fallback";
	let handle = null;

	paintPendingSend(identity, {
		id: "req-u1-echo",
		text: "hello from draft",
		images: [],
	});

	const runtime = makeRuntime();
	runtime.render = () => {
		handle = useCanonicalSessionStream(
			streamId,
			Boolean(streamId),
			isSession,
			identity,
		);
		return handle;
	};
	runtime.rerender();

	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(WARM_ID, 1)),
	});
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(snapshotFrame(WARM_ID, 2, false)),
	});
	await pump();
	assert.equal(handle.status, "live");
	assert.equal(handle.transcript.records.length, 1);

	// Case A: Backend fell back and minted a DIFFERENT sessionId !== draft.warmId.
	streamId = FALLBACK_ID;
	isSession = true;
	identity = FALLBACK_ID;
	runtime.rerender();

	assert.equal(
		subscriptions[0].disposed,
		true,
		"different streamId must close the old draft bridge stream",
	);
	assert.equal(subscriptions.length, 2);
	assert.equal(subscriptions[1].args.sessionId, FALLBACK_ID);
	assert.equal(handle.status, "connecting");
	assert.equal(handle.frontend, null);
	assert.equal(handle.hydrated, false);
	assert.equal(
		handle.transcript.records.length,
		1,
		"fallback from draft bridge -> new session still preserves optimistic echo",
	);

	// Hydrate FALLBACK_ID, then adopt -> switch to NEXT_SESSION_ID.
	subscriptions[1].onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(FALLBACK_ID, 1)),
	});
	subscriptions[1].onEvent({
		kind: "data",
		data: JSON.stringify(snapshotFrame(FALLBACK_ID, 2, false)),
	});
	await pump();

	// Case B: Switching from a materialized session to ANOTHER session resets transcript too.
	streamId = NEXT_SESSION_ID;
	isSession = true;
	identity = NEXT_SESSION_ID;
	runtime.rerender();

	assert.equal(subscriptions[1].disposed, true);
	assert.equal(subscriptions.length, 3);
	assert.equal(subscriptions[2].args.sessionId, NEXT_SESSION_ID);
	assert.equal(
		handle.transcript.records.length,
		0,
		"session -> different session must reset transcript cleanly",
	);

	runtime.unmount();
});

test("U1: switching away after in-place adoption resets transcript because transcriptWasSession updated to true", async () => {
	resetHarness();
	const ADOPTED_ID = "aaaa1111bbbb";
	const OTHER_ID = "cccc2222dddd";

	let streamId = ADOPTED_ID;
	let isSession = false;
	let identity = "draft:test-u1-adopted-switch";
	let handle = null;

	paintPendingSend(identity, {
		id: "req-adopted-echo",
		text: "adopted draft message",
		images: [],
	});

	const runtime = makeRuntime();
	runtime.render = () => {
		handle = useCanonicalSessionStream(
			streamId,
			Boolean(streamId),
			isSession,
			identity,
		);
		return handle;
	};
	runtime.rerender();
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(ADOPTED_ID, 1)),
	});
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(snapshotFrame(ADOPTED_ID, 2, false)),
	});
	await pump();

	// In-place adoption (`isSession: false -> true`, same `streamId`).
	isSession = true;
	identity = ADOPTED_ID;
	runtime.rerender();
	assert.equal(subscriptions.length, 1);
	assert.equal(subscriptions[0].disposed, false);

	// Now switch to another real session without unmounting: must reset transcript!
	streamId = OTHER_ID;
	isSession = true;
	identity = OTHER_ID;
	runtime.rerender();
	assert.equal(subscriptions[0].disposed, true);
	assert.equal(subscriptions.length, 2);
	assert.equal(
		handle.transcript.records.length,
		0,
		"transcriptWasSession must have advanced on adoption so a later session switch resets",
	);

	runtime.unmount();
});

/* ========================================================================== *
 * Fix U2: Equality guards, in-flight dedup, re-arm after drops/errors/restage *
 * ========================================================================== */

test("U2: setDraftModel and setCwd preserve warmId on identical values and re-arm on real changes", async () => {
	resetHarness();
	const MODEL_A = {
		provider: "openai",
		model_id: "gpt-5",
		reasoning_effort: "medium",
		fast_mode: false,
	};
	const MODEL_B = {
		provider: "openai",
		model_id: "gpt-5",
		reasoning_effort: "high",
		fast_mode: false,
	};

	let mintSeq = 0;
	rpcHandler = async (request) => {
		if (request.op === "sessions.draft") {
			mintSeq += 1;
			return {
				status: 200,
				body: { result: { draft_id: `warm0000000${mintSeq}` } },
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();
	store.setDraftModel(key, MODEL_A);
	store.ensureDraftWarm(key);
	await settle();

	const warmed = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(warmed.warmId, "warm00000001");
	const originalDraftReqId = warmed.draftRequestId;
	const originalCreateReqId = warmed.createRequestId;

	// Identical model (fresh object copy) preserves warmId and request ids.
	useCanonicalSessionsStore.getState().setDraftModel(key, { ...MODEL_A });
	const afterSameModel = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(afterSameModel.warmId, "warm00000001");
	assert.equal(afterSameModel.draftRequestId, originalDraftReqId);
	assert.equal(afterSameModel.createRequestId, originalCreateReqId);

	// Identical cwd preserves warmId and draftRequestId.
	useCanonicalSessionsStore.getState().setCwd(CWD);
	const afterSameCwd = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(afterSameCwd.warmId, "warm00000001");
	assert.equal(afterSameCwd.draftRequestId, originalDraftReqId);

	// Changing model drops warmId and rotates draftRequestId; next typing call re-arms.
	useCanonicalSessionsStore.getState().setDraftModel(key, MODEL_B);
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		undefined,
	);
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		"warm00000002",
	);

	// Changing cwd drops warmId; next typing call re-arms against the new cwd.
	useCanonicalSessionsStore.getState().setCwd("/tmp/other-dir");
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		undefined,
	);
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		"warm00000003",
	);
	const draftCalls = rpcRequests.filter((r) => r.op === "sessions.draft");
	assert.equal(draftCalls.at(-1)?.cwd, "/tmp/other-dir");
});

test("U2: ensureDraftWarm deduplicates in-flight mints, allows rotated selection re-mint, and retries after transient error", async () => {
	resetHarness();
	const resolvers = [];

	rpcHandler = async (request) => {
		if (request.op === "sessions.draft") {
			return new Promise((resolve, reject) => {
				resolvers.push({ request, resolve, reject });
			});
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();

	// Rapid keystrokes while first mint is in flight -> strictly 1 RPC call.
	store.ensureDraftWarm(key);
	store.ensureDraftWarm(key);
	store.ensureDraftWarm(key);
	assert.equal(
		rpcRequests.filter((r) => r.op === "sessions.draft").length,
		1,
		"repeat calls while mint is in flight must be an O(1) no-op",
	);

	// First mint fails transiently -> clears in-flight latch so next keystroke retries same requestId.
	const firstReqId = resolvers[0].request.requestId;
	resolvers[0].reject(new Error("transient network error"));
	await settle();

	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	assert.equal(
		rpcRequests.filter((r) => r.op === "sessions.draft").length,
		2,
		"transient mint error must allow retry on next keystroke",
	);
	assert.equal(
		resolvers[1].request.requestId,
		firstReqId,
		"retry reuses the same receipt requestId",
	);

	// While attempt #2 is still in flight, user changes model (rotating draftRequestId)
	// and types again -> must NOT be blocked by attempt #2's in-flight entry.
	useCanonicalSessionsStore.getState().setDraftModel(key, {
		provider: "anthropic",
		model_id: "claude-sonnet-4",
		reasoning_effort: null,
	});
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	assert.equal(
		rpcRequests.filter((r) => r.op === "sessions.draft").length,
		3,
		"selection change rotates requestId and allows immediate re-mint",
	);
	assert.notEqual(resolvers[2].request.requestId, firstReqId);

	// Superseded attempt #2 settles first -> must NOT stamp warmId or clear attempt #3's latch.
	resolvers[1].resolve({
		status: 200,
		body: { result: { draft_id: "stale0000001" } },
	});
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		undefined,
	);
	// Still latched for attempt #3 -> another keystroke must NOT fire attempt #4.
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	assert.equal(rpcRequests.filter((r) => r.op === "sessions.draft").length, 3);

	// Attempt #3 resolves -> stamps the current warmId.
	resolvers[2].resolve({
		status: 200,
		body: { result: { draft_id: "fresh0000002" } },
	});
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		"fresh0000002",
	);
});

test("U2: changing the recipient of a typed draft re-arms warming on subsequent input", async () => {
	resetHarness();
	let mintSeq = 0;
	rpcHandler = async (request) => {
		if (request.op === "sessions.draft") {
			mintSeq += 1;
			return {
				status: 200,
				body: { result: { draft_id: `restage0000${mintSeq}` } },
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const bareKey = store.stageDraft();
	useConversationInputStore
		.getState()
		.setCurrentInput(bareKey, "hello before restage");
	store.ensureDraftWarm(bareKey);
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[bareKey].warmId,
		"restage00001",
	);

	const agent = { kind: "agent", name: "scout" };
	const agentKey = store.restageDraft(agent);
	assert.equal(
		agentKey,
		bareKey,
		"warm intent changes; composer identity does not",
	);
	assert.equal(rpcRequests.filter((r) => r.op === "sessions.draft").length, 1);
	assert.equal(
		useConversationInputStore.getState().getCurrentInput(agentKey),
		"hello before restage",
	);
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[agentKey].warmId,
		undefined,
	);

	// Next non-empty keystroke triggers ensureDraftWarm -> warms the restaged draft.
	useCanonicalSessionsStore.getState().ensureDraftWarm(agentKey);
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[agentKey].warmId,
		"restage00002",
	);
	assert.deepEqual(
		rpcRequests.findLast((r) => r.op === "sessions.draft").target,
		agent,
	);

	// Verify useWarmSession still latches to exactly 1 HTTP call even when
	// onComposerInput fires on every non-empty keystroke.
	rpcRequests.length = 0;
	const runtime = makeRuntime();
	let warmCallback = null;
	runtime.render = () => {
		warmCallback = useWarmSession("existing12345", {
			desktop_available: true,
			features: { session_catalogue: WARM_SESSION_CATALOGUE_VERSION },
		});
		return warmCallback;
	};
	runtime.rerender();
	for (const ch of ["h", "he", "hel", "hell", "hello"]) {
		if (ch) warmCallback();
	}
	assert.equal(
		rpcRequests.filter((r) => r.op === "sessions.warm").length,
		1,
		"useWarmSession remains latched to 1 HTTP warm across repeat non-empty keystrokes",
	);
	runtime.unmount();

	// Structural check: message-input.tsx fires onComposerInput on any non-empty
	// buffer edit (not gated on `!newMessage`), suggestion fill, and attachments.
	const composerSrc = readFileSync(
		"src/renderer/src/shared/components/composer/message-input.tsx",
		"utf8",
	);
	assert.ok(
		composerSrc.includes("if (finalBuffer) onComposerInput?.();"),
		"textarea onChange must fire onComposerInput on any non-empty buffer",
	);
	assert.ok(
		!composerSrc.includes("if (!newMessage && applied.buffer)") &&
			!composerSrc.includes("if (!newMessage && finalBuffer)"),
		"empty-only textarea guard must be removed so re-arm works after drops/restage",
	);
});

test("a late warm receipt for the old recipient cannot stamp the same draft", async () => {
	resetHarness();
	const mints = [];
	rpcHandler = async (request) => {
		if (request.op !== "sessions.draft")
			return { status: 200, body: { result: {} } };
		const mint = Promise.withResolvers();
		mints.push({ request, resolve: mint.resolve });
		return mint.promise;
	};
	const store = useCanonicalSessionsStore.getState();
	const before = { kind: "team", name: "qa-team" };
	const after = { kind: "team", name: "ops" };
	const key = store.stageDraft(before);
	store.ensureDraftWarm(key);
	assert.equal(store.restageDraft(after), key);
	store.ensureDraftWarm(key);
	assert.deepEqual(
		mints.map(({ request }) => request.target),
		[before, after],
	);
	assert.notEqual(mints[0].request.requestId, mints[1].request.requestId);

	mints[0].resolve({
		status: 200,
		body: { result: { draft_id: "stale0000001" } },
	});
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		undefined,
	);
	store.ensureDraftWarm(key);
	assert.equal(
		mints.length,
		2,
		"the prior receipt cannot clear the new mint's latch",
	);
	mints[1].resolve({
		status: 200,
		body: { result: { draft_id: "fresh0000002" } },
	});
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		"fresh0000002",
	);
});

/* ========================================================================== *
 * Fix U3: Fast send prevents throwaway runtime spawn when draft mint is slow *
 * ========================================================================== */

test("U3: slow sessions.draft resolving while row.pending is true never stamps warmId", async () => {
	resetHarness();
	let releaseDraft;
	let releaseCreate;
	const draftGate = new Promise((resolve) => {
		releaseDraft = resolve;
	});
	const createGate = new Promise((resolve) => {
		releaseCreate = resolve;
	});

	rpcHandler = async (request) => {
		if (request.op === "sessions.draft") {
			await draftGate;
			return {
				status: 200,
				body: { result: { draft_id: "throwaway9999" } },
			};
		}
		if (request.op === "sessions.create") {
			await createGate;
			return {
				status: 200,
				body: {
					result: {
						session_id: "created000001",
						binding: { kind: "none" },
					},
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();

	// User types -> slow sessions.draft starts in flight.
	store.ensureDraftWarm(key);
	assert.equal(rpcRequests.filter((r) => r.op === "sessions.draft").length, 1);

	// User immediately presses Enter -> admitChatDraft sets row.pending = true and calls sessions.create.
	const sendPromise = admitChatDraft(key, {
		text: "fast send",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key]?.pending,
		true,
		"draft must be marked pending while sessions.create is in flight",
	);

	// Calling ensureDraftWarm while pending is a strict no-op.
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	assert.equal(rpcRequests.filter((r) => r.op === "sessions.draft").length, 1);

	// Slow sessions.draft resolves WHILE sessions.create is still in flight.
	releaseDraft();
	await settle();
	await settle();

	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key]?.warmId,
		undefined,
		"slow sessions.draft landing on a pending row must NOT stamp warmId or open a throwaway runtime",
	);

	releaseCreate();
	const createdId = await sendPromise;
	assert.equal(createdId, "created000001");
});

test("U3: if sessions.create fails before creating a session, ensureDraftWarm re-arms once pending clears", async () => {
	resetHarness();
	let draftCount = 0;
	let failCreate = true;
	rpcHandler = async (request) => {
		if (request.op === "sessions.create" && failCreate) {
			return { status: 500, body: { detail: "temporary failure" } };
		}
		if (request.op === "sessions.draft") {
			draftCount += 1;
			return {
				status: 200,
				body: { result: { draft_id: `rearmed00000${draftCount}` } },
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();
	await assert.rejects(() =>
		admitChatDraft(key, {
			text: "failed create",
			attachments: [],
			images: [],
			mode: "prompt",
			cwd: CWD,
		}),
	);

	const afterFailure = useCanonicalSessionsStore.getState().drafts[key];
	assert.equal(afterFailure?.pending, false);
	assert.equal(afterFailure?.sessionId, undefined);

	failCreate = false;
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key]?.warmId,
		"rearmed000001",
	);
});

/* ========================================================================== *
 * Fix U4: Immediate prewarmSessionStream on cold / unadopted sessions.create *
 * ========================================================================== */

test("U4: cold admitChatDraft prewarms /events immediately after sessions.create before seam & message, and pane adopts it", async () => {
	resetHarness();
	recordStreamCapabilityFlags({
		openFrame: true,
		inlineUi: true,
		journalOrder: true,
		peerJournalSource: false,
		condensedHistory: true,
	});
	registerPrewarmDisplayModeReader(() => "by-response");
	localStorage.setItem(
		DISPLAY_SEED_STORAGE_KEY,
		JSON.stringify({ [HIDE_CROSS_SESSION_KEY]: true }),
	);

	const CREATED_ID = "coldsession123";
	rpcHandler = async (request) => {
		if (request.op === "sessions.create") {
			return {
				status: 200,
				body: {
					result: {
						session_id: CREATED_ID,
						binding: { kind: "none" },
					},
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();

	let subscriptionsDuringSeam = -1;
	let prewarmedIdDuringSeam = null;
	let prewarmArgsDuringSeam = null;
	const admittedId = await admitChatDraft(
		key,
		{
			text: "cold send",
			attachments: [],
			images: [],
			mode: "prompt",
			cwd: CWD,
		},
		undefined,
		undefined,
		async (sessionId) => {
			subscriptionsDuringSeam = subscriptions.length;
			prewarmedIdDuringSeam = prewarmedSessionStreamId();
			prewarmArgsDuringSeam = subscriptions[0]?.args ?? null;
			assert.equal(sessionId, CREATED_ID);
			return "cold send";
		},
	);

	assert.equal(admittedId, CREATED_ID);
	assert.equal(
		subscriptionsDuringSeam,
		1,
		"prewarmSessionStream must open /events BEFORE beforeAdmission seam awaits",
	);
	assert.equal(prewarmedIdDuringSeam, CREATED_ID);
	assert.equal(prewarmArgsDuringSeam?.sessionId, CREATED_ID);
	assert.equal(prewarmArgsDuringSeam?.condensed, true);
	assert.equal(prewarmArgsDuringSeam?.displayMode, "by-response");
	assert.equal(prewarmArgsDuringSeam?.hideCrossSession, true);

	// Buffer a frame on the prewarmed stream, then verify subscribeDesktopStream
	// adopts it with zero extra transport connections.
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(CREATED_ID, 1)),
	});
	let decision = null;
	const received = [];
	const dispose = subscribeDesktopStream(
		{
			sessionId: CREATED_ID,
			openFrame: true,
			inlineUi: true,
			journalOrder: true,
			condensed: true,
			displayMode: "by-response",
			hideCrossSession: true,
		},
		(event) => received.push(event),
		(d) => {
			decision = d;
		},
	);
	await settle();

	assert.equal(
		decision,
		"adopted",
		"pane subscription must adopt the prewarmed stream with matching negotiation",
	);
	assert.equal(
		subscriptions.length,
		1,
		"adoption must not open a second underlying transport stream",
	);
	assert.equal(received.length, 1, "buffered frames replay upon adoption");
	dispose();
});

test("U4: adopted warm draft (id === draft.warmId) does NOT open a second prewarm stream", async () => {
	resetHarness();
	const WARM_ID = "adoptedwarm999";
	rpcHandler = async (request) => {
		if (request.op === "sessions.draft") {
			return { status: 200, body: { result: { draft_id: WARM_ID } } };
		}
		if (request.op === "sessions.create") {
			return {
				status: 200,
				body: {
					result: {
						session_id: WARM_ID,
						binding: { kind: "none" },
					},
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();
	store.ensureDraftWarm(key);
	await settle();
	assert.equal(
		useCanonicalSessionsStore.getState().drafts[key].warmId,
		WARM_ID,
	);

	const admittedId = await admitChatDraft(key, {
		text: "warm adopted send",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(admittedId, WARM_ID);
	assert.equal(
		subscriptions.length,
		0,
		"adopted warm draft already has a live SSE stream; admitChatDraft must not prewarm a duplicate",
	);
	assert.equal(prewarmedSessionStreamId(), null);
});

test("U4: fallback where backend mints id !== draft.warmId DOES prewarm the newly minted session stream", async () => {
	resetHarness();
	const WARM_ID = "stalewarm0001";
	const FALLBACK_ID = "mintedfresh02";
	rpcHandler = async (request) => {
		if (request.op === "sessions.draft") {
			return { status: 200, body: { result: { draft_id: WARM_ID } } };
		}
		if (request.op === "sessions.create") {
			return {
				status: 200,
				body: {
					result: {
						session_id: FALLBACK_ID,
						binding: { kind: "none" },
					},
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();
	store.ensureDraftWarm(key);
	await settle();

	const admittedId = await admitChatDraft(key, {
		text: "fallback send",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(admittedId, FALLBACK_ID);
	assert.equal(
		subscriptions.length,
		1,
		"fallback to a different session id must prewarm the new session's stream",
	);
	assert.equal(subscriptions[0].args.sessionId, FALLBACK_ID);
	discardPrewarmedStream(FALLBACK_ID);
});

/* ========================================================================== *
 * Round-1 Remediation Regressions (Findings 2, 3, 4, 5)                      *
 * ========================================================================== */

test("U4 (Finding 2): cold admitChatDraft with optimistic echo adopts prewarm through mounted useCanonicalSessionStream under journalOrder", async () => {
	resetHarness();
	recordStreamCapabilityFlags({
		openFrame: true,
		inlineUi: true,
		journalOrder: true,
		peerJournalSource: false,
		condensedHistory: true,
	});
	registerPrewarmDisplayModeReader(() => "by-response");
	localStorage.setItem(
		DISPLAY_SEED_STORAGE_KEY,
		JSON.stringify({ [HIDE_CROSS_SESSION_KEY]: true }),
	);

	const CREATED_ID = "coldreal0001";
	rpcHandler = async (request) => {
		if (request.op === "sessions.create") {
			return {
				status: 200,
				body: {
					result: { session_id: CREATED_ID, binding: { kind: "none" } },
				},
			};
		}
		if (request.op === "sessions.history") {
			return {
				status: 200,
				body: {
					result: { entries: [], has_more: false, cursor_missing: false },
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();

	// Mount panel as an unwarmed draft (`streamId = undefined`, `isSession = false`)
	// so `admitChatDraft`'s `paintPendingSend` paints the optimistic echo synchronously
	// before `sessions.create` resolves, matching the live desktop flow.
	let streamId = undefined;
	let isSession = false;
	let identity = key;
	let handle = null;
	const streamOptions = {
		openFrame: true,
		inlineUi: true,
		journalOrder: true,
		condensedHistory: true,
		displayMode: "by-response",
		hideCrossSession: true,
	};
	const runtime = makeRuntime();
	runtime.render = () => {
		handle = useCanonicalSessionStream(
			streamId,
			Boolean(streamId),
			isSession,
			identity,
			streamOptions,
		);
		return handle;
	};
	runtime.rerender();

	const admittedId = await admitChatDraft(key, {
		text: "cold send under journalOrder",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(admittedId, CREATED_ID);
	assert.equal(
		subscriptions.length,
		1,
		"admitChatDraft prewarmed SSE #1 immediately on create",
	);
	assert.equal(prewarmedSessionStreamId(), CREATED_ID);
	assert.equal(
		handle.transcript.records.length,
		1,
		"optimistic local/provisional user echo is already painted in transcript",
	);

	// Buffer open + snapshot on the prewarmed stream before React commits the new id.
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(CREATED_ID, 1)),
	});
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(snapshotFrame(CREATED_ID, 2, false)),
	});

	// React commits the created session id on the mounted panel -> must ADOPT,
	// NOT refuse with `why=resuming` due to the local/provisional echo in `orderIds`.
	streamId = CREATED_ID;
	isSession = true;
	identity = CREATED_ID;
	runtime.rerender();
	await pump();

	assert.equal(
		subscriptions.length,
		1,
		"useCanonicalSessionStream must adopt the prewarmed stream instead of opening a second SSE",
	);
	assert.equal(
		subscriptions[0].disposed,
		false,
		"adopted prewarmed stream must stay open",
	);
	assert.equal(prewarmedSessionStreamId(), null);
	assert.equal(handle.status, "live");

	// Live thinking update lands on the single adopted stream.
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(frontendUpdateFrame(CREATED_ID, 3, 2, true)),
	});
	await pump();
	assert.equal(handle.frontend?.streaming, true);
	runtime.unmount();

	// Also verify fresh mount seeded with a local/provisional echo adopts prewarm cleanly.
	resetHarness();
	recordStreamCapabilityFlags({
		openFrame: true,
		inlineUi: true,
		journalOrder: true,
		peerJournalSource: false,
		condensedHistory: true,
	});
	const SEEDED_ID = "coldseeded02";
	paintPendingSend(SEEDED_ID, {
		id: "req-seeded-echo",
		text: "seeded cold send",
		images: [],
	});
	prewarmSessionStream(SEEDED_ID, {
		remoteOwned: false,
		displayMode: "by-turn",
		hideCrossSession: false,
	});
	assert.equal(subscriptions.length, 1);

	let seededHandle = null;
	const seededRuntime = makeRuntime();
	seededRuntime.render = () => {
		seededHandle = useCanonicalSessionStream(SEEDED_ID, true, true, SEEDED_ID, {
			openFrame: true,
			inlineUi: true,
			journalOrder: true,
			condensedHistory: true,
			displayMode: "by-turn",
			hideCrossSession: false,
		});
		return seededHandle;
	};
	seededRuntime.rerender();
	assert.equal(
		subscriptions.length,
		1,
		"fresh mount with only a seeded local/provisional echo must still adopt the prewarm",
	);
	assert.equal(subscriptions[0].disposed, false);
	seededRuntime.unmount();
});

test("U4 (Finding 2): warmId -> fallbackId after warm stream recorded reconnect cursor adopts prewarm without leaking stale cursor", async () => {
	resetHarness();
	recordStreamCapabilityFlags({
		openFrame: true,
		inlineUi: true,
		journalOrder: true,
		peerJournalSource: false,
		condensedHistory: true,
	});

	const WARM_ID = "warmcursor01";
	const FALLBACK_ID = "fallback0002";
	rpcHandler = async (request) => {
		if (request.op === "sessions.draft") {
			return { status: 200, body: { result: { draft_id: WARM_ID } } };
		}
		if (request.op === "sessions.create") {
			return {
				status: 200,
				body: {
					result: { session_id: FALLBACK_ID, binding: { kind: "none" } },
				},
			};
		}
		if (request.op === "sessions.history") {
			return {
				status: 200,
				body: {
					result: { entries: [], has_more: false, cursor_missing: false },
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft();
	store.ensureDraftWarm(key);
	await settle();

	let streamId = WARM_ID;
	let isSession = false;
	let identity = key;
	let handle = null;
	const streamOptions = {
		openFrame: true,
		inlineUi: true,
		journalOrder: true,
		condensedHistory: true,
		displayMode: "by-turn",
		hideCrossSession: false,
	};
	const runtime = makeRuntime();
	runtime.render = () => {
		handle = useCanonicalSessionStream(
			streamId,
			Boolean(streamId),
			isSession,
			identity,
			streamOptions,
		);
		return handle;
	};
	runtime.rerender();
	assert.equal(subscriptions.length, 1);

	// Warm stream receives frames, then drops so `reconnectRef.current` holds `{ epoch, afterSeq }`.
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(WARM_ID, 1)),
	});
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(snapshotFrame(WARM_ID, 2, false)),
	});
	await pump();
	subscriptions[0].onEvent({ kind: "error", detail: "warm bridge dropped" });
	await pump();
	assert.equal(handle.status, "reconnecting");

	// Send falls back to FALLBACK_ID !== WARM_ID -> prewarms FALLBACK_ID (sub[1]).
	const admittedId = await admitChatDraft(key, {
		text: "fallback after warm cursor",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	assert.equal(admittedId, FALLBACK_ID);
	assert.equal(subscriptions.length, 2);
	assert.equal(prewarmedSessionStreamId(), FALLBACK_ID);

	// Panel moves from WARM_ID -> FALLBACK_ID: must adopt sub[1] without sending
	// WARM_ID's stale `epoch`/`afterSeq` or opening sub[2].
	streamId = FALLBACK_ID;
	isSession = true;
	identity = FALLBACK_ID;
	runtime.rerender();
	await pump();

	assert.equal(
		subscriptions.length,
		2,
		"fallback panel must adopt prewarmed sub[1] and not open a 3rd stream",
	);
	assert.equal(subscriptions[0].disposed, true);
	assert.equal(
		subscriptions[1].disposed,
		false,
		"prewarmed fallback stream must stay open",
	);
	assert.equal(subscriptions[1].args.epoch, undefined);
	assert.equal(subscriptions[1].args.afterSeq, undefined);
	assert.equal(prewarmedSessionStreamId(), null);

	runtime.unmount();
});

test("U1 (Finding 3): adopting an unavailable draft stream immediately reconnects instead of stranding the session", async () => {
	resetHarness();
	const WARM_ID = "deadwarm0001";
	const DRAFT_KEY = "draft:test-u1-unavailable";

	const streamId = WARM_ID;
	let isSession = false;
	let identity = DRAFT_KEY;
	let handle = null;

	const runtime = makeRuntime();
	runtime.render = () => {
		handle = useCanonicalSessionStream(
			streamId,
			Boolean(streamId),
			isSession,
			identity,
		);
		return handle;
	};
	runtime.rerender();

	// Exhaust the retry budget on the draft bridge stream so it becomes `"unavailable"`.
	let guard = 0;
	while (handle.status !== "unavailable" && guard < 20) {
		guard += 1;
		const latest = subscriptions.at(-1);
		latest.onEvent({ kind: "error", detail: "transport lost" });
		await pump();
		if (handle.status === "unavailable") break;
		// Fire the retry backoff timer (shortest delay; ignore the 20 s snapshot deadline).
		const retryEntry = [...activeTimers.entries()].find(
			([, entry]) => entry.delay < 20_000,
		);
		assert.ok(retryEntry, "retry backoff timer must be armed");
		activeTimers.delete(retryEntry[0]);
		retryEntry[1].callback();
	}
	assert.equal(handle.status, "unavailable");
	const subsBeforeAdopt = subscriptions.length;
	assert.equal(subscriptions.at(-1).disposed, true);

	// Adopt the same id (`isSession: false -> true`): must immediately open a fresh SSE!
	isSession = true;
	identity = WARM_ID;
	runtime.rerender();

	assert.equal(
		subscriptions.length,
		subsBeforeAdopt + 1,
		"adopting an unavailable draft stream must immediately reconnect",
	);
	assert.equal(subscriptions.at(-1).args.sessionId, WARM_ID);
	assert.equal(subscriptions.at(-1).disposed, false);
	assert.equal(handle.status, "connecting");
	assert.equal(handle.failure, null);

	// Fresh stream delivers open + snapshot + thinking cleanly.
	subscriptions.at(-1).onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(WARM_ID, 1)),
	});
	subscriptions.at(-1).onEvent({
		kind: "data",
		data: JSON.stringify(snapshotFrame(WARM_ID, 2, true)),
	});
	await pump();
	assert.equal(handle.status, "live");
	assert.equal(handle.frontend?.streaming, true);

	runtime.unmount();
});

test("U1 (Finding 3): adopting a reconnecting draft stream cancels backoff timer and reconnects immediately", async () => {
	resetHarness();
	const WARM_ID = "reconnwarm01";
	const DRAFT_KEY = "draft:test-u1-reconnecting";

	const streamId = WARM_ID;
	let isSession = false;
	let identity = DRAFT_KEY;
	let handle = null;

	const runtime = makeRuntime();
	runtime.render = () => {
		handle = useCanonicalSessionStream(
			streamId,
			Boolean(streamId),
			isSession,
			identity,
		);
		return handle;
	};
	runtime.rerender();

	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(openFrame(WARM_ID, 1)),
	});
	subscriptions[0].onEvent({
		kind: "data",
		data: JSON.stringify(snapshotFrame(WARM_ID, 2, false)),
	});
	await pump();
	assert.equal(handle.status, "live");

	// Drop the draft stream once -> enters `"reconnecting"` with a retry backoff timer.
	activeTimers.clear();
	subscriptions[0].onEvent({ kind: "error", detail: "temporary drop" });
	await pump();
	assert.equal(handle.status, "reconnecting");
	assert.equal(subscriptions[0].disposed, true);
	const backoffTimer = [...activeTimers.entries()].find(
		([, entry]) => entry.delay < 20_000,
	);
	assert.ok(backoffTimer, "retry backoff timer must be armed");

	// Adopt the same id (`isSession: false -> true`) -> cancels backoff and connects immediately.
	isSession = true;
	identity = WARM_ID;
	runtime.rerender();

	assert.equal(
		activeTimers.has(backoffTimer[0]),
		false,
		"pending backoff timer must be cancelled on immediate reconnect",
	);
	assert.equal(
		subscriptions.length,
		2,
		"adopting a reconnecting draft stream must open a fresh subscription immediately",
	);
	assert.equal(subscriptions[1].args.sessionId, WARM_ID);
	assert.equal(subscriptions[1].disposed, false);

	runtime.unmount();
});

test("U4 (Finding 4): background draft create completing after switching away does NOT evict active navigation prewarm", async () => {
	resetHarness();
	let releaseCreate;
	const createGate = new Promise((resolve) => {
		releaseCreate = resolve;
	});
	rpcHandler = async (request) => {
		if (request.op === "sessions.create") {
			await createGate;
			return {
				status: 200,
				body: {
					result: { session_id: "bgdraft0001", binding: { kind: "none" } },
				},
			};
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const keyA = store.stageDraft();
	const sendPromise = admitChatDraft(keyA, {
		text: "background send",
		attachments: [],
		images: [],
		mode: "prompt",
		cwd: CWD,
	});
	await settle();

	// User switches away to Session B while Draft A's create is still in flight.
	useCanonicalSessionsStore.getState().setActiveSession("active-sess-B");
	prewarmSessionStream("active-sess-B", {
		remoteOwned: false,
		displayMode: "by-turn",
		hideCrossSession: false,
	});
	assert.equal(prewarmedSessionStreamId(), "active-sess-B");
	assert.equal(subscriptions.length, 1);
	assert.equal(subscriptions[0].disposed, false);

	// Background Draft A finishes `sessions.create` -> must NOT evict Session B's prewarm.
	releaseCreate();
	const createdId = await sendPromise;
	assert.equal(createdId, "bgdraft0001");
	assert.equal(
		prewarmedSessionStreamId(),
		"active-sess-B",
		"background draft create must not replace active navigation prewarm",
	);
	assert.equal(
		subscriptions[0].disposed,
		false,
		"active Session B prewarm must remain live",
	);
	assert.equal(
		subscriptions.length,
		1,
		"background draft create must not leak an unclaimed SSE stream",
	);
	discardPrewarmedStream("active-sess-B");
});

test("U2 (Finding 5): bulk discardDrafts clears draftWarmInFlight for discarded keys", async () => {
	resetHarness();
	const resolvers = [];
	rpcHandler = async (request) => {
		if (request.op === "sessions.draft") {
			return new Promise((resolve) => {
				resolvers.push({ request, resolve });
			});
		}
		return { status: 200, body: { result: {} } };
	};

	const store = useCanonicalSessionsStore.getState();
	const key = store.stageDraft({ kind: "agent", name: "scout" });
	store.ensureDraftWarm(key);
	assert.equal(rpcRequests.filter((r) => r.op === "sessions.draft").length, 1);

	// Bulk discard removes the draft and must clear `draftWarmInFlight` for `key`.
	useCanonicalSessionsStore.getState().discardDrafts([key]);
	// Undo restores the exact same deterministic key and `draftRequestId` while
	// the original mint is still unsettled.
	useCanonicalSessionsStore.getState().restoreDraftsUndo();
	useCanonicalSessionsStore.getState().ensureDraftWarm(key);
	assert.equal(
		rpcRequests.filter((r) => r.op === "sessions.draft").length,
		2,
		"restored draft after bulk discardDrafts must not be blocked by stale in-flight tracking",
	);

	// Settle both pending promises cleanly.
	for (const entry of resolvers) {
		entry.resolve({
			status: 200,
			body: { result: { draft_id: "bulkclean001" } },
		});
	}
	await settle();
});
