import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * Regression suite for PR C (single-phase live open):
 * 1. Preserve `paintBusy`, `attaching`, and non-empty `approval_mode` / header
 *    metadata across `cold: true, attaching: true` snapshots, seed busy from
 *    in-memory sidebar catalogue rows on first open, and clear cleanly on settle.
 * 2. Fire one `reconcileTail` on `cold: true -> false` even when the cold
 *    snapshot already set `hydrated: true`, without adding `/history` reads to
 *    direct live (`cold: false`) opens.
 * 3. Opt-in `delta_resume=1` zero-snapshot SSE resume with strict prewarm
 *    parity, snapshot-timer retirement, and full backward compatibility with
 *    older backends omitting `delta_resumed`.
 */

const ELECTRON_SPEC_RE = /^electron$/;
const DESKTOP_API_RE = /local-operator\/desktop-api$/;
const REACT_SPEC_RE = /^react$/;
const ANY_RE = /.*/;

const storageMap = new Map();
globalThis.localStorage = {
	getItem: (key) => storageMap.get(key) ?? null,
	setItem: (key, value) => storageMap.set(key, value),
	removeItem: (key) => storageMap.delete(key),
};

let rafQueue = [];
let rafSeq = 0;
let timerSeq = 0;
const activeTimers = new Map();

globalThis.requestAnimationFrame = (callback) => {
	rafQueue.push(callback);
	rafSeq += 1;
	return rafSeq;
};
globalThis.cancelAnimationFrame = () => {};
globalThis.window = {
	setTimeout: (fn, delay) => {
		timerSeq += 1;
		const id = timerSeq;
		activeTimers.set(id, { fn, delay });
		return id;
	},
	clearTimeout: (id) => {
		activeTimers.delete(id);
	},
	localStorage: globalThis.localStorage,
};

const subscriptions = [];
const historyRequests = [];
let historyResponder = async () => ({
	entries: [],
	has_more: false,
	cursor_missing: false,
});

globalThis.__spSubscribe = (args, onEvent) => {
	const entry = { args, onEvent, disposed: false };
	subscriptions.push(entry);
	return () => {
		entry.disposed = true;
	};
};
globalThis.__spRequest = async (request) => {
	historyRequests.push(request);
	if (request.op === "sessions.history") {
		return historyResponder(request);
	}
	return {};
};

const reactStandIn = `const R = () => globalThis.__spReactRuntime;
export const useState = (...a) => R().useState(...a);
export const useEffect = (...a) => R().useEffect(...a);
export const useLayoutEffect = (...a) => R().useLayoutEffect(...a);
export const useInsertionEffect = () => {};
export const useRef = (...a) => R().useRef(...a);
export const useCallback = (...a) => R().useCallback(...a);
export const useMemo = (...a) => R().useMemo(...a);
export const useSyncExternalStore = (...a) => R().useSyncExternalStore(...a);
export const useDebugValue = () => {};
export const createElement = () => ({});
export const Fragment = Symbol("fragment");
export default { useState, useEffect, useLayoutEffect, useInsertionEffect, useRef, useCallback, useMemo, useSyncExternalStore, useDebugValue, createElement, Fragment };`;

const hookBundle = await build({
	stdin: {
		contents: `
			export {
				catalogueRowIndicatesBusy,
				discardPendingSends,
				paintPendingSend,
				subordinateColdMetadata,
				useCanonicalSessionStream,
			} from "./src/renderer/src/shared/hooks/use-canonical-session";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export {
				__resetPaintCache,
				canDeltaResumePaint,
				readPaint,
				writePaint,
			} from "./src/renderer/src/shared/store/paint-cache";
			export { askQueuePublished } from "./src/renderer/src/features/chat/ask-queue";
			export { queuedAskEngineLive } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
			export {
				deriveWorkingLine,
				workingLineInputFor,
			} from "./src/renderer/src/features/chat/canonical/working-line-model";
			export { mergeCompletionAttention } from "./src/shared/desktop-session-contract";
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
	define: {
		"import.meta.env": "{}",
		"import.meta.env.DEV": "false",
	},
	plugins: [
		{
			name: "single-phase-fixture",
			setup(builder) {
				builder.onResolve({ filter: DESKTOP_API_RE }, () => ({
					path: "transport",
					namespace: "sp-fixture",
				}));
				builder.onLoad({ filter: ANY_RE, namespace: "sp-fixture" }, () => ({
					contents: `
						export class DesktopControlError extends Error {}
						export class UserFacingError extends Error {}
						export const DESKTOP_REFUSAL_PLACEHOLDER = "";
						export const userFacingMessage = (error) => String(error?.message ?? error);
						export const desktopResult = (request) => globalThis.__spRequest(request);
						export const subscribeDesktopStream = (args, onEvent) => globalThis.__spSubscribe(args, onEvent);
						export const sendDesktopDiagnostics = () => {};
					`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
				builder.onResolve({ filter: REACT_SPEC_RE }, () => ({
					path: "react",
					namespace: "sp-react",
				}));
				builder.onLoad({ filter: ANY_RE, namespace: "sp-react" }, () => ({
					contents: reactStandIn,
					loader: "js",
				}));
			},
		},
	],
});

const {
	catalogueRowIndicatesBusy,
	discardPendingSends,
	paintPendingSend,
	subordinateColdMetadata,
	useCanonicalSessionStream,
	useCanonicalSessionsStore,
	__resetPaintCache,
	canDeltaResumePaint,
	readPaint,
	writePaint,
	askQueuePublished,
	queuedAskEngineLive,
	deriveWorkingLine,
	workingLineInputFor,
	mergeCompletionAttention,
} = await import(
	`data:text/javascript;base64,${Buffer.from(hookBundle.outputFiles[0].text).toString("base64")}`
);

const relayBundle = await build({
	stdin: {
		contents: `
			export { DesktopStreamRelay } from "./src/main/desktop-stream";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});

const { DesktopStreamRelay } = await import(
	`data:text/javascript;base64,${Buffer.from(relayBundle.outputFiles[0].text).toString("base64")}`
);

const SESSION = "aabbccddeeff";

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
			cell.cleanup?.();
			cell.cleanup = undefined;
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
	globalThis.__spReactRuntime = {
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
			if (unchanged(cell.deps, deps)) return;
			cell.cleanup?.();
			cell.deps = deps;
			effects.push(() => {
				cell.cleanup = fn();
			});
		},
		useLayoutEffect: (fn, deps) => {
			const cell = slot();
			if (unchanged(cell.deps, deps)) return;
			cell.cleanup?.();
			cell.deps = deps;
			effects.push(() => {
				cell.cleanup = fn();
			});
		},
		useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
	};
	return runtime;
}

function resetHarness() {
	__resetPaintCache();
	subscriptions.length = 0;
	historyRequests.length = 0;
	rafQueue = [];
	activeTimers.clear();
	historyResponder = async () => ({
		entries: [],
		has_more: false,
		cursor_missing: false,
	});
	useCanonicalSessionsStore.setState({
		activeSessionId: null,
		drafts: {},
		sessions: [],
	});
}

async function pump() {
	const batch = rafQueue.splice(0);
	for (const fn of batch) fn();
	await Promise.resolve();
	await Promise.resolve();
}

function deliver(frame, sub = subscriptions.at(-1)) {
	sub.onEvent({ kind: "data", data: JSON.stringify(frame) });
}

function makeFrontend(overrides = {}) {
	return {
		state_version: 1,
		session_id: SESSION,
		epoch: "owner-ep-1",
		sequence: 10,
		cwd: "/repo/work",
		conversation_title: "Cached title",
		conversation_title_user_set: false,
		conversation_title_forked: false,
		goal: "Ship single-phase open",
		active_agent: "coder",
		active_team: "lopdev",
		selected_model: null,
		effective_model: null,
		streaming: false,
		generation: 1,
		pending_gate: null,
		history_cursor: "e1",
		live_events: [],
		queued_steering: [],
		jobs: [],
		todos: [],
		wakes: [],
		monitors: [],
		mcp_servers: [],
		model_catalogue: [],
		context_tokens: 4000,
		context_is_estimate: false,
		context_window: 200000,
		context_breakdown: null,
		cumulative_parent_cost: 0.1,
		subagent_cost: null,
		cost_knowledge: "exact",
		approval_mode: "auto",
		approval_provenance: "session",
		approval_global_mode: "ask",
		...overrides,
	};
}

function makeDurableEntry(id, text, ts = 1_700_000_000_000) {
	return {
		id,
		type: "message",
		ts,
		payload: {
			id,
			role: "user",
			content: text,
		},
	};
}

function makePaintedTranscript(ids = ["e1"]) {
	const records = ids.map((id, i) => ({
		id,
		kind: "user",
		text: `msg-${id}`,
		ts: 1_700_000_000_000 + i * 1000,
		live: false,
	}));
	return {
		records,
		index: new Map(records.map((r, i) => [r.id, i])),
		oldestId: records[0]?.id ?? null,
		oldestTs: records[0]?.ts ?? 0,
		hasMore: false,
		argsByCall: new Map(),
		compacting: false,
		compactingSince: null,
	};
}

function openFrame(
	seq,
	{ gap = false, deltaResumed, attaching, epoch = "bridge-1" } = {},
) {
	return {
		session_id: SESSION,
		epoch,
		seq,
		type: "open",
		payload: {
			subscription_id: `sub-${seq}`,
			gap,
			watch_ttl_seconds: 45,
			...(deltaResumed !== undefined ? { delta_resumed: deltaResumed } : {}),
			...(attaching !== undefined ? { attaching } : {}),
		},
	};
}

function snapshotFrame(
	seq,
	{
		cold = false,
		attaching = false,
		coldReason = null,
		entries = [],
		hasMore = false,
		frontendOverrides = {},
		epoch = "bridge-1",
	} = {},
) {
	const frontend = makeFrontend(frontendOverrides);
	return {
		session_id: SESSION,
		epoch,
		seq,
		type: "snapshot",
		payload: {
			frontend: {
				state_version: 1,
				epoch: frontend.epoch,
				sequence: frontend.sequence,
				live_cursor: "",
				snapshot: frontend,
			},
			history: {
				entries,
				has_more: hasMore,
				cursor_missing: false,
			},
			cold,
			cold_reason: coldReason,
			attaching,
		},
	};
}

function mountStream(sessionId = SESSION, options = {}) {
	const runtime = makeRuntime();
	const views = [];
	runtime.render = () => {
		const view = useCanonicalSessionStream(
			sessionId,
			true,
			true,
			sessionId,
			options,
		);
		views.push(view);
		return view;
	};
	runtime.rerender();
	return { runtime, views, latest: () => views.at(-1) };
}

test("cold/attaching snapshot preserves paintBusy and non-empty approval_mode/metadata until live frame settles", async () => {
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		busy: true,
		cachedFrontend: makeFrontend({
			approval_mode: "auto",
			approval_provenance: "session",
			approval_global_mode: "ask",
			cwd: "/repo/cached",
			conversation_title: "Working chat",
			active_agent: "coder",
			active_team: "lopdev",
			goal: "Keep working line alive",
		}),
	});

	const { runtime, latest } = mountStream();
	assert.equal(latest().paintBusy, true);
	assert.equal(latest().attaching, false);
	assert.equal(latest().cachedFrontend?.approval_mode, "auto");

	deliver(openFrame(1, { gap: false }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: true,
			entries: [makeDurableEntry("e1", "hello")],
			frontendOverrides: {
				epoch: "cold-ep",
				sequence: 1,
				streaming: false,
				approval_mode: "",
				approval_provenance: "",
				approval_global_mode: "",
				cwd: "",
				conversation_title: "",
				active_agent: "",
				active_team: "",
				goal: "",
			},
		}),
	);
	await pump();

	// Cold+attaching frame MUST NOT blank the thinking indicator or header metadata.
	assert.equal(latest().cold, true);
	assert.equal(latest().attaching, true);
	assert.equal(latest().paintBusy, true);
	assert.ok(latest().cachedFrontend !== null);
	assert.equal(latest().frontend?.approval_mode, "auto");
	assert.equal(latest().frontend?.approval_provenance, "session");
	assert.equal(latest().frontend?.approval_global_mode, "ask");
	assert.equal(latest().frontend?.cwd, "/repo/cached");
	assert.equal(latest().frontend?.conversation_title, "Working chat");
	assert.equal(latest().frontend?.active_agent, "coder");
	assert.equal(latest().frontend?.active_team, "lopdev");
	assert.equal(latest().frontend?.goal, "Keep working line alive");

	// Live rollover settles idle: paintBusy clears, attaching clears, live metadata wins.
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "live-ep",
			sequence: 2,
			cold: false,
			attaching: false,
			changes: {
				epoch: "live-ep",
				streaming: false,
				approval_mode: "ask",
				approval_provenance: "global",
				approval_global_mode: "",
				cwd: "/repo/live",
			},
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();

	assert.equal(latest().cold, false);
	assert.equal(latest().attaching, false);
	assert.equal(latest().paintBusy, false);
	assert.equal(latest().cachedFrontend, null);
	assert.equal(latest().frontend?.approval_mode, "ask");
	assert.equal(latest().frontend?.approval_provenance, "global");
	assert.equal(latest().frontend?.cwd, "/repo/live");

	runtime.unmount();
});

test("same-sequence attaching: false update and non-attaching cold snapshot clear paintBusy cleanly", async () => {
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		busy: true,
		cachedFrontend: makeFrontend({ approval_mode: "auto" }),
	});
	const { runtime, latest } = mountStream();
	deliver(openFrame(1, { gap: false }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: true,
			frontendOverrides: {
				epoch: "cold-ep",
				sequence: 5,
				streaming: false,
				approval_mode: "",
			},
		}),
	);
	await pump();
	assert.equal(latest().paintBusy, true);
	assert.equal(latest().attaching, true);

	// Attach gives up cold at identical epoch & sequence (no field delta).
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "cold-ep",
			sequence: 5,
			cold: true,
			attaching: false,
			changes: {},
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(latest().attaching, false);
	assert.equal(latest().paintBusy, false);
	assert.equal(latest().cachedFrontend, null);
	assert.equal(latest().cold, true);
	runtime.unmount();

	// Non-attaching cold snapshot clears paintBusy immediately (no stuck spinner).
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		busy: true,
		cachedFrontend: makeFrontend({ approval_mode: "auto" }),
	});
	const second = mountStream();
	deliver(openFrame(1, { gap: false }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: false,
			frontendOverrides: {
				streaming: false,
				approval_mode: "",
			},
		}),
	);
	await pump();
	assert.equal(second.latest().attaching, false);
	assert.equal(second.latest().paintBusy, false);
	assert.equal(second.latest().cachedFrontend, null);
	assert.equal(second.latest().frontend?.approval_mode, "");
	second.runtime.unmount();

	// Live attach streaming handoff: paintBusy yields to frontend.streaming=true.
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		busy: true,
		cachedFrontend: makeFrontend(),
	});
	const third = mountStream();
	deliver(openFrame(1, { gap: false }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: true,
			frontendOverrides: { epoch: "cold-ep", sequence: 1, streaming: false },
		}),
	);
	await pump();
	assert.equal(third.latest().paintBusy, true);
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "live-ep",
			sequence: 2,
			cold: false,
			attaching: false,
			changes: { epoch: "live-ep", streaming: true },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(third.latest().paintBusy, false);
	assert.equal(third.latest().attaching, false);
	assert.equal(third.latest().frontend?.streaming, true);
	third.runtime.unmount();
});

test("first open without paint-cache of a sidebar-busy session stays busy during cold/attaching and clears when settled idle", async () => {
	resetHarness();
	assert.equal(catalogueRowIndicatesBusy(undefined), false);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "busy", label: "Working" },
		}),
		true,
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "delegating", label: "Delegating" },
		}),
		false,
		"delegating indicates an idle parent turn with background subagents",
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "approval", label: "Needs approval" },
			live_state: "busy",
			pending: "approval",
		}),
		false,
		"gate-parked row with live_state busy must fail closed",
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "complete", label: "Done" },
			live_state: "busy",
		}),
		false,
		"session_status complete overrides stale live_state busy",
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "idle", label: "Idle" },
			live_state: "busy",
		}),
		false,
		"session_status idle overrides stale live_state busy",
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			live_state: "busy",
			pending: "answer",
		}),
		false,
		"pending gate without status.code must fail closed",
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			live_state: "busy",
		}),
		true,
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "busy", label: "Working" },
			link_down: true,
		}),
		false,
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "busy", label: "Working" },
			reachable: false,
		}),
		false,
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "approval", label: "Needs approval" },
			active: true,
		}),
		false,
	);
	assert.equal(
		catalogueRowIndicatesBusy({
			session_id: SESSION,
			status: { code: "recent", label: "Idle" },
			live_state: "idle",
			active: true,
		}),
		false,
	);

	useCanonicalSessionsStore.setState({
		activeSessionId: SESSION,
		drafts: {},
		sessions: [
			{
				session_id: SESSION,
				status: { code: "busy", label: "Working" },
				live_state: "busy",
			},
		],
	});

	const { runtime, latest } = mountStream();
	assert.equal(readPaint(SESSION), null);
	assert.equal(latest().paintBusy, true);

	deliver(openFrame(1, { gap: false }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: true,
			entries: [makeDurableEntry("e1", "first")],
			frontendOverrides: { epoch: "cold-ep", sequence: 1, streaming: false },
		}),
	);
	await pump();
	assert.equal(latest().attaching, true);
	assert.equal(latest().paintBusy, true);

	// Settle via frontend.replace{cold: false, streaming: false}.
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.replace",
		payload: {
			cold: false,
			attaching: false,
			frontend: {
				state_version: 1,
				epoch: "live-ep",
				sequence: 2,
				live_cursor: "",
				snapshot: makeFrontend({
					epoch: "live-ep",
					sequence: 2,
					streaming: false,
				}),
			},
		},
	});
	await pump();
	assert.equal(latest().attaching, false);
	assert.equal(latest().paintBusy, false);
	runtime.unmount();

	// Behavioral check of the working-line clock rule mirrored in
	// canonical-transcript.tsx (`clockWithheld: paintRunning && (stale || !waiting)`):
	// withhold an invented 0s clock while only `paintRunning` is active (both on
	// stale cache and across a non-stale cold/attaching snapshot), and show the
	// live clock once `waiting` (`frontend.streaming`) is true and not stale.
	const derivePaneClock = ({ paintRunning, stale, waiting }) =>
		deriveWorkingLine(
			workingLineInputFor({
				waiting: waiting || paintRunning,
				compacting: false,
				compactingSince: null,
				starting: false,
				startingAfterId: null,
				startingSession: false,
				startingSince: null,
				stopping: false,
				idleDisputed: false,
				clockWithheld: paintRunning && (stale || !waiting),
				gate: null,
				unavailable: false,
				records: [],
			}),
		);
	assert.equal(
		derivePaneClock({ paintRunning: true, stale: true, waiting: false })?.clock,
		false,
	);
	assert.equal(
		derivePaneClock({ paintRunning: true, stale: false, waiting: false })
			?.clock,
		false,
	);
	assert.notEqual(
		derivePaneClock({ paintRunning: false, stale: false, waiting: true })
			?.clock,
		false,
	);
	assert.notEqual(
		derivePaneClock({ paintRunning: true, stale: false, waiting: true })?.clock,
		false,
	);
});

test("subordinateColdMetadata ignores incoming non-empty values and returns empty when not subordinate", () => {
	const prior = makeFrontend({
		approval_mode: "auto",
		approval_provenance: "session",
		cwd: "/old",
	});
	const incoming = makeFrontend({
		approval_mode: "ask",
		approval_provenance: "",
		cwd: "",
	});
	assert.deepEqual(subordinateColdMetadata(prior, incoming, false), {});
	assert.deepEqual(subordinateColdMetadata(prior, incoming, true), {
		cwd: "/old",
	});
});

test("cold: true -> false triggers reconcileTail once to recover mid-gap durable rows; direct live snapshot does not", async () => {
	resetHarness();
	const e1 = makeDurableEntry("e1", "before-cold", 1_700_000_000_000);
	const e2 = makeDurableEntry("e2", "mid-gap-durable", 1_700_000_001_000);
	historyResponder = async () => ({
		entries: [e1, e2],
		has_more: false,
		cursor_missing: false,
	});

	const { runtime, latest } = mountStream();
	deliver(openFrame(1, { gap: false }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: true,
			coldReason: "attaching",
			entries: [e1],
			frontendOverrides: {
				epoch: "cold-ep",
				sequence: 1,
				history_cursor: null,
			},
		}),
	);
	await pump();

	// Cold snapshot with entries already proved `hydrated: true`.
	assert.equal(latest().hydrated, true);
	assert.equal(latest().cold, true);
	assert.equal(latest().syncingLatest, true);
	const readsAfterCold = historyRequests.length;

	// First transition cold: true -> false triggers exactly ONE reconcileTail.
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "live-ep",
			sequence: 2,
			cold: false,
			attaching: false,
			changes: { epoch: "live-ep", streaming: false },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(historyRequests.length, readsAfterCold + 1);
	const ids = latest().transcript.records.map((r) => r.id);
	assert.deepEqual(ids, ["e1", "e2"]);

	// Subsequent cold: false updates do NOT trigger another reconcileTail.
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 4,
		type: "frontend.update",
		payload: {
			epoch: "live-ep",
			sequence: 3,
			cold: false,
			changes: { goal: "Updated goal" },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(historyRequests.length, readsAfterCold + 1);
	assert.equal(latest().syncingLatest, false);
	runtime.unmount();

	// Direct live snapshot (cold: false, journal tail) must NOT trigger /history.
	resetHarness();
	const live = mountStream();
	deliver(openFrame(1, { gap: false }));
	deliver(
		snapshotFrame(2, {
			cold: false,
			attaching: false,
			coldReason: "live",
			entries: [e1],
			frontendOverrides: {
				epoch: "live-ep",
				sequence: 1,
				history_cursor: null,
			},
		}),
	);
	await pump();
	assert.equal(historyRequests.length, 0);
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "live-ep",
			sequence: 2,
			cold: false,
			changes: { goal: "Still live" },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(historyRequests.length, 0);
	live.runtime.unmount();

	// Coalesced single batch [snapshot{cold: true}, frontend.update{cold: false}] also reconciles once.
	resetHarness();
	historyResponder = async () => ({
		entries: [e1, e2],
		has_more: false,
		cursor_missing: false,
	});
	const coalesced = mountStream();
	deliver(openFrame(1, { gap: false }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: true,
			coldReason: "attaching",
			entries: [e1],
			frontendOverrides: {
				epoch: "cold-ep",
				sequence: 1,
				history_cursor: null,
			},
		}),
	);
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "live-ep",
			sequence: 2,
			cold: false,
			attaching: false,
			changes: { epoch: "live-ep", streaming: false },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(historyRequests.length, 1);
	assert.deepEqual(
		coalesced.latest().transcript.records.map((r) => r.id),
		["e1", "e2"],
	);
	coalesced.runtime.unmount();
});

test("DesktopStreamRelay appends delta_resume=1 only when deltaResume, epoch, and afterSeq are all present", async () => {
	const originalFetch = globalThis.fetch;
	const seenUrls = [];
	globalThis.fetch = async (url) => {
		seenUrls.push(String(url));
		return new Response(new ReadableStream({ start: (c) => c.close() }), {
			status: 200,
		});
	};
	try {
		const relay = new DesktopStreamRelay("http://127.0.0.1:9999/", "tok");
		relay.subscribe(
			{
				sessionId: SESSION,
				epoch: "ep-1",
				afterSeq: 42,
				deltaResume: true,
			},
			() => {},
		);
		relay.subscribe(
			{
				sessionId: SESSION,
				epoch: "ep-1",
				afterSeq: 0,
				deltaResume: true,
			},
			() => {},
		);
		relay.subscribe(
			{
				sessionId: SESSION,
				epoch: "ep-1",
				deltaResume: true,
			},
			() => {},
		);
		relay.subscribe(
			{
				sessionId: SESSION,
				afterSeq: 42,
				deltaResume: true,
			},
			() => {},
		);
		relay.subscribe(
			{
				sessionId: SESSION,
				epoch: "ep-1",
				afterSeq: 42,
			},
			() => {},
		);
		await new Promise((r) => setTimeout(r, 20));
		relay.dispose();

		const params = seenUrls.map((u) => new URL(u).searchParams);
		assert.equal(params[0].get("delta_resume"), "1");
		assert.equal(params[0].get("epoch"), "ep-1");
		assert.equal(params[0].get("after_seq"), "42");
		assert.equal(params[1].get("delta_resume"), "1");
		assert.equal(params[1].get("after_seq"), "0");
		assert.equal(params[2].get("delta_resume"), null);
		assert.equal(params[3].get("delta_resume"), null);
		assert.equal(params[4].get("delta_resume"), null);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("desktop-ipc validates and forwards stream negotiation booleans", async () => {
	const handlers = new Map();
	globalThis.__spIpcHandlers = handlers;
	const ipcBundle = await build({
		stdin: {
			contents: `export { registerDesktopIPC } from "./src/main/desktop-ipc";`,
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		tsconfig: "tsconfig.node.json",
		write: false,
		plugins: [
			{
				name: "sp-electron-stub",
				setup(b) {
					b.onResolve({ filter: ELECTRON_SPEC_RE }, () => ({
						path: "electron",
						namespace: "stub",
					}));
					b.onLoad({ filter: ANY_RE, namespace: "stub" }, () => ({
						contents: `
							export const ipcMain = {
								handle: (ch, fn) => globalThis.__spIpcHandlers.set(ch, fn),
								on: () => {},
							};
							export const shell = { openExternal: async () => {} };
						`,
						loader: "js",
					}));
				},
			},
		],
	});
	const { registerDesktopIPC } = await import(
		`data:text/javascript;base64,${Buffer.from(ipcBundle.outputFiles[0].text).toString("base64")}`
	);
	const forwarded = [];
	const mainFrame = { url: "http://127.0.0.1:5173/index.html" };
	const sender = {
		id: 7,
		mainFrame,
		isDestroyed: () => false,
		send: () => {},
		on: () => {},
		once: () => {},
	};
	const fakeWindow = { webContents: sender, isDestroyed: () => false };
	registerDesktopIPC(
		() => fakeWindow,
		"http://127.0.0.1:5173/index.html",
		async () => ({ ok: true, result: {} }),
		() => ({
			subscribe: (args) => {
				forwarded.push(args);
				return { streamId: "0123456789abcdef0123456789abcdef" };
			},
			unsubscribe: () => {},
		}),
	);
	const subHandler = handlers.get("desktop-stream-subscribe");
	assert.ok(subHandler);
	subHandler(
		{ sender, senderFrame: mainFrame },
		{
			sessionId: SESSION,
			epoch: "ep-1",
			afterSeq: 7,
			deltaResume: true,
			inlineUi: true,
			inlineUiProviderLogin: true,
		},
	);
	assert.equal(forwarded[0].deltaResume, true);
	assert.equal(forwarded[0].inlineUiProviderLogin, true);
	assert.throws(() =>
		subHandler(
			{ sender, senderFrame: mainFrame },
			{ sessionId: SESSION, epoch: "ep-1", afterSeq: 7, deltaResume: "yes" },
		),
	);
	assert.throws(() =>
		subHandler(
			{ sender, senderFrame: mainFrame },
			{ sessionId: SESSION, inlineUiProviderLogin: "yes" },
		),
	);
	globalThis.__spIpcHandlers = undefined;
});

test("paint-cache deltaResumeEligible disqualifies entries with stripped live/actionable frontend state", () => {
	resetHarness();
	const transcript = makePaintedTranscript(["e1"]);

	writePaint(SESSION, {
		transcript,
		cachedFrontend: makeFrontend(),
		streamEpoch: "ep-1",
		lastSeq: 10,
	});
	assert.equal(canDeltaResumePaint(readPaint(SESSION)), true);

	for (const [label, overrides] of [
		["streaming", { streaming: true }],
		["pending_gate", { pending_gate: { id: "g1", kind: "approval" } }],
		["jobs", { jobs: [{ job_id: "j1", status: "running" }] }],
		["queued_steering", { queued_steering: [{ id: "q1" }] }],
		["asks_open", { asks_open: 1 }],
		["unseen_attention", { attention: { unseen: true, revision: [1, 1] } }],
	]) {
		writePaint(SESSION, {
			transcript,
			cachedFrontend: makeFrontend(overrides),
			streamEpoch: "ep-1",
			lastSeq: 10,
		});
		assert.equal(
			canDeltaResumePaint(readPaint(SESSION)),
			false,
			`${label} must disqualify zero-snapshot delta_resume`,
		);
	}

	writePaint(SESSION, {
		transcript,
		cachedFrontend: makeFrontend(),
		busy: true,
		streamEpoch: "ep-1",
		lastSeq: 10,
	});
	assert.equal(canDeltaResumePaint(readPaint(SESSION)), false);
});

async function retryLiveStream(t, snapshot, beforeRetry) {
	resetHarness();
	const { runtime, latest } = mountStream();
	t.after(() => runtime.unmount());
	deliver(openFrame(20));
	deliver(snapshot);
	await pump();
	beforeRetry?.();
	await pump();
	subscriptions[0].onEvent({ kind: "error", detail: "stream ended" });
	for (const { fn } of [...activeTimers.values()]) fn();
	await pump();
	assert.equal(subscriptions.length, 2);
	return { latest, args: subscriptions[1].args };
}

const livePage = () => ({ entries: [makeDurableEntry("e1", "Current")] });

test("a verified live retry resumes from the applied receipt, not the open watermark", async (t) => {
	const { latest, args } = await retryLiveStream(
		t,
		snapshotFrame(20, livePage()),
	);
	assert.equal(args.epoch, "bridge-1");
	assert.equal(args.afterSeq, 20);
	assert.equal(args.deltaResume, true);
	assert.equal(latest().status, "reconnecting");
	deliver(openFrame(23, { deltaResumed: true }));
	await pump();
	assert.equal(latest().syncingLatest, true);
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 21,
		type: "frontend.update",
		payload: {
			epoch: "owner-ep-1",
			sequence: 11,
			changes: {
				goal: "Replayed",
				approval_mode: "ask",
				queued_steering: [{ id: "queued" }],
				streaming: true,
			},
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 22,
		type: "event",
		payload: {
			type: "message_start",
			message: { id: "a1", role: "assistant", content: "Resumed" },
		},
	});
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 23,
		type: "event",
		payload: {
			type: "tool_execution_start",
			tool_call_id: "t1",
			tool_name: "wait",
		},
	});
	await pump();
	assert.equal(latest().frontend.goal, "Replayed");
	assert.equal(latest().frontend.approval_mode, "ask");
	assert.equal(latest().frontend.queued_steering[0].id, "queued");
	assert.ok(latest().transcript.index.has("a1"));
	assert.ok(latest().transcript.index.has("tool:t1"));
	assert.equal(latest().verifiedSessionId, SESSION);
	assert.equal(latest().transcript.records[0].id, "e1");
	assert.equal(latest().getReceipt().seq, 23);
	assert.equal(latest().syncingLatest, false);
	for (const { fn } of [...activeTimers.values()]) fn();
	await pump();
	assert.equal(latest().status, "live");
});

for (const [label, options, before] of [
	["cold", { cold: true, attaching: true }],
	["no history", { entries: [] }],
	[
		"paused updates",
		{},
		() =>
			deliver({
				session_id: SESSION,
				epoch: "bridge-1",
				seq: 21,
				type: "frontend.update",
				payload: {
					epoch: "owner-ep-1",
					sequence: 11,
					paused: true,
					changes: {},
				},
			}),
	],
	["unverified identity", { frontendOverrides: { session_id: undefined } }],
	["gap", {}, () => deliver({ type: "gap", session_id: SESSION, payload: {} })],
]) {
	test(`a live retry requires a proven baseline: ${label}`, async (t) => {
		const { args } = await retryLiveStream(
			t,
			snapshotFrame(20, { ...livePage(), ...options }),
			before,
		);
		assert.equal(args.deltaResume, undefined);
	});
}

test("a retry with an unfurled pending frame or a different history projection needs a snapshot", async () => {
	for (const pending of [false, true]) {
		resetHarness();
		// With openFrame enabled, a raw page does NOT prove the requested projection.
		const { runtime } = mountStream(SESSION, { openFrame: !pending });
		try {
			deliver(openFrame(20));
			deliver(snapshotFrame(20, livePage()));
			await pump();
			if (pending) deliver({ type: "gap", session_id: SESSION, payload: {} });
			subscriptions[0].onEvent({ kind: "end" });
			for (const { fn } of [...activeTimers.values()]) fn();
			await pump();
			assert.equal(subscriptions[1].args.deltaResume, undefined);
		} finally {
			runtime.unmount();
		}
	}
});

for (const [label, patch] of [
	["older server", openFrame(21)],
	["gap", openFrame(21, { deltaResumed: true, gap: true })],
	["still attaching", openFrame(21, { deltaResumed: true, attaching: true })],
	["new bridge", openFrame(21, { deltaResumed: true, epoch: "bridge-2" })],
	[
		"wrong session",
		{ ...openFrame(21, { deltaResumed: true }), session_id: "other" },
	],
	["stale watermark", openFrame(19, { deltaResumed: true })],
]) {
	test(`a live retry still needs a snapshot on ${label}`, async (t) => {
		const { latest, args } = await retryLiveStream(
			t,
			snapshotFrame(20, livePage()),
		);
		assert.equal(args.deltaResume, true);
		deliver(patch);
		await pump();
		assert.notEqual(latest().status, "live");
		assert.equal(latest().verifiedSessionId, null);
		deliver(snapshotFrame(24, { ...livePage(), epoch: patch.epoch }));
		await pump();
		assert.equal(latest().status, "live");
	});
}

test("delta_resume=1 settles immediately over cachedFrontend + replayed deltas and stays compatible with older servers", async () => {
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({
			epoch: "owner-1",
			sequence: 10,
			goal: "Before resume",
			approval_mode: "auto",
		}),
		streamEpoch: "bridge-1",
		lastSeq: 20,
	});

	const { runtime, latest } = mountStream();
	assert.equal(subscriptions.length, 1);
	assert.equal(subscriptions[0].args.epoch, "bridge-1");
	assert.equal(subscriptions[0].args.afterSeq, 20);
	assert.equal(subscriptions[0].args.deltaResume, true);

	// Snapshot deadline timer was armed at connect().
	assert.ok(activeTimers.size >= 1);

	// Server accepts delta resume with open{gap: false, delta_resumed: true} + replay deltas (NO snapshot!).
	deliver(openFrame(23, { gap: false, deltaResumed: true, epoch: "bridge-1" }));
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 21,
		type: "frontend.update",
		payload: {
			epoch: "owner-1",
			sequence: 11,
			changes: { goal: "After delta resume", streaming: true },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 22,
		type: "event",
		payload: {
			type: "message_start",
			message: { id: "a-live", role: "assistant", content: "Streaming delta" },
		},
	});
	await pump();

	assert.equal(latest().status, "live");
	assert.equal(latest().stale, false);
	assert.equal(latest().hydrated, true);
	assert.equal(latest().cachedFrontend, null);
	assert.equal(latest().frontend?.goal, "After delta resume");
	assert.equal(latest().frontend?.approval_mode, "auto");
	assert.equal(latest().frontend?.streaming, true);
	assert.ok(
		latest().transcript.records.some((r) => r.id === "a-live"),
		"replayed event folds immediately on top of cached transcript",
	);

	assert.equal(latest().syncingLatest, true);
	// The cutoff row was filtered. The bridge yields this heartbeat only
	// once the replay has drained; it must not fabricate a receipt.
	deliver({ type: "heartbeat", session_id: SESSION });
	await pump();
	assert.equal(latest().syncingLatest, false);
	assert.equal(latest().getReceipt().seq, 22);
	// Firing any remaining timers must NOT trip the snapshot deadline into unavailable.
	for (const { fn } of [...activeTimers.values()]) fn();
	await pump();
	assert.equal(latest().status, "live");
	runtime.unmount();

	// Backward compatibility: older server omits delta_resumed -> MUST wait for snapshot.
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({ epoch: "owner-1", sequence: 10 }),
		streamEpoch: "bridge-1",
		lastSeq: 20,
	});
	const legacy = mountStream();
	assert.equal(subscriptions[0].args.deltaResume, true);
	deliver(openFrame(21, { gap: false, epoch: "bridge-1" }));
	await pump();
	assert.equal(legacy.latest().frontend, null);
	assert.equal(legacy.latest().status, "connecting");
	assert.ok(legacy.latest().cachedFrontend !== null);
	assert.ok(activeTimers.size >= 1, "snapshot deadline stays armed");

	// Gap response even with delta_resumed: true MUST still wait for snapshot.
	deliver(openFrame(22, { gap: true, deltaResumed: true, epoch: "bridge-2" }));
	await pump();
	assert.equal(legacy.latest().frontend, null);

	// Snapshot finally settles legacy stream.
	deliver(snapshotFrame(23, { cold: false, epoch: "bridge-2" }));
	await pump();
	assert.equal(legacy.latest().status, "live");
	assert.ok(legacy.latest().frontend !== null);
	legacy.runtime.unmount();

	// Reconnect retry after a pre-snapshot frame advances receiptRef drops deltaResume
	// so any skipped pre-snapshot frontend.update cannot be lost.
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({ epoch: "owner-1", sequence: 10 }),
		streamEpoch: "bridge-1",
		lastSeq: 20,
	});
	const retryStream = mountStream();
	assert.equal(subscriptions[0].args.deltaResume, true);
	deliver(openFrame(21, { gap: false, epoch: "bridge-1" }));
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 21,
		type: "event",
		payload: {
			type: "message_start",
			message: { id: "partial-1", role: "assistant", content: "hi" },
		},
	});
	await pump();
	subscriptions[0].onEvent({ kind: "error", detail: "stream ended" });
	for (const { fn } of [...activeTimers.values()]) fn();
	await pump();
	assert.equal(subscriptions.length, 2);
	assert.equal(subscriptions[1].args.epoch, "bridge-1");
	assert.equal(subscriptions[1].args.afterSeq, 21);
	assert.equal(subscriptions[1].args.deltaResume, undefined);
	retryStream.runtime.unmount();

	// Absent cachedFrontend: delta_resumed: true MUST still wait for snapshot.
	resetHarness();
	const noCache = mountStream();
	assert.equal(subscriptions[0].args.deltaResume, undefined);
	deliver(openFrame(1, { gap: false, deltaResumed: true }));
	await pump();
	assert.equal(noCache.latest().frontend, null);
	assert.equal(noCache.latest().status, "connecting");
	noCache.runtime.unmount();
});

for (const clear of ["owner reset", "view clear", "confirmed empty tail"]) {
	test(`${clear} cannot resurrect a previous paint when reopening`, async (t) => {
		resetHarness();
		writePaint(SESSION, {
			transcript: makePaintedTranscript(),
			cachedFrontend: makeFrontend(),
			streamEpoch: "bridge-1",
			lastSeq: 20,
		});
		const first = mountStream();
		t.after(() => first.runtime.unmount());
		assert.equal(first.latest().transcript.records[0]?.id, "e1");

		if (clear === "confirmed empty tail") {
			deliver(openFrame(22));
			deliver(
				snapshotFrame(22, { frontendOverrides: { history_cursor: null } }),
			);
		} else {
			deliver(openFrame(20, { deltaResumed: true }));
			await pump();
			if (clear === "view clear") {
				first.latest().clearView();
			} else {
				deliver({
					session_id: SESSION,
					epoch: "bridge-1",
					seq: 21,
					type: "event",
					payload: { type: "history_delta", reset: true, messages: [] },
				});
			}
		}
		await pump();
		assert.deepEqual(first.latest().transcript.records, []);
		assert.equal(first.latest().stale, false);
		first.runtime.unmount();

		const reopened = mountStream();
		t.after(() => reopened.runtime.unmount());
		assert.deepEqual(reopened.latest().transcript.records, []);
		assert.equal(subscriptions.at(-1).args.afterSeq, undefined);
		assert.equal(subscriptions.at(-1).args.deltaResume, undefined);
		if (clear === "view clear") {
			// /clear only invalidated the pane. A later owner tail can name the row again.
			deliver(openFrame(22));
			deliver(
				snapshotFrame(22, { entries: [makeDurableEntry("e1", "Owner row")] }),
			);
			await pump();
			assert.deepEqual(
				reopened.latest().transcript.records.map((r) => r.id),
				["e1"],
			);
		}
		assert.equal(
			historyRequests.filter((r) => r.op === "sessions.history").length,
			clear === "confirmed empty tail" ? 1 : 0,
		);
	});
}

test("a confirmed empty tail retires old paint but keeps a held send and later live rows", async (t) => {
	resetHarness();
	writePaint(SESSION, { transcript: makePaintedTranscript() });
	const { runtime, latest } = mountStream();
	t.after(() => {
		discardPendingSends(SESSION);
		runtime.unmount();
	});
	paintPendingSend(SESSION, { id: "held-send", text: "Pending", images: [] });
	let finishRead;
	historyResponder = () =>
		new Promise((resolve) => {
			finishRead = resolve;
		});
	deliver(openFrame(2));
	deliver(
		snapshotFrame(2, {
			frontendOverrides: { history_cursor: null, streaming: true },
		}),
	);
	await pump();
	assert.ok(finishRead);
	assert.equal(latest().syncingLatest, true);
	assert.ok(
		latest().transcript.index.has("e1"),
		"the snapshot alone cannot clear the paint",
	);
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "event",
		payload: {
			type: "message_start",
			message: { id: "new-user", role: "user", content: "New owner row" },
		},
	});
	await pump();
	finishRead({ entries: [], has_more: false, cursor_missing: false });
	await pump();
	const { transcript } = latest();
	assert.equal(latest().syncingLatest, false);
	assert.deepEqual(
		transcript.records.map((r) => r.id),
		["held-send", "new-user"],
	);
	assert.equal(transcript.records[0].local, true);
	assert.ok(transcript.echoCandidates?.includes("held-send"));
	assert.equal(readPaint(SESSION), null);
	assert.equal(
		historyRequests.filter((r) => r.op === "sessions.history").length,
		1,
	);
});

for (const kind of [
	"message_start",
	"tool_execution_end",
	"snapshot live seed",
]) {
	test(`an empty tail keeps ${kind} folded at or after the snapshot cut`, async (t) => {
		const fromSeed = kind === "snapshot live seed";
		const event =
			kind === "tool_execution_end"
				? {
						type: kind,
						tool_call_id: "settled",
						tool_name: "bash",
						result: { content: [{ type: "text", text: "Result" }] },
					}
				: {
						type: "message_start",
						message: { id: "new-user", role: "user", content: "New owner row" },
					};
		resetHarness();
		writePaint(SESSION, { transcript: makePaintedTranscript() });
		const { runtime, latest } = mountStream();
		t.after(() => runtime.unmount());
		let finishRead;
		historyResponder = () =>
			new Promise((resolve) => {
				finishRead = resolve;
			});
		deliver(openFrame(2));
		deliver(
			snapshotFrame(2, {
				frontendOverrides: {
					history_cursor: null,
					streaming: true,
					live_events: fromSeed ? [event] : [],
				},
			}),
		);
		if (!fromSeed)
			deliver({
				session_id: SESSION,
				epoch: "bridge-1",
				seq: 3,
				type: "event",
				payload: event,
			});
		await pump();
		const expectedId = event.message?.id ?? "tool:settled";
		assert.ok(latest().transcript.index.has(expectedId));
		assert.ok(finishRead);
		finishRead({ entries: [], has_more: false, cursor_missing: false });
		await pump();
		assert.deepEqual(
			latest().transcript.records.map((r) => r.id),
			[expectedId],
		);
		assert.equal(
			historyRequests.filter((r) => r.op === "sessions.history").length,
			1,
		);
	});
}

test("an unresolved empty response cannot erase paint under a valid snapshot cut", async (t) => {
	resetHarness();
	writePaint(SESSION, { transcript: makePaintedTranscript() });
	historyResponder = async () => ({
		entries: [],
		has_more: false,
		cursor_missing: false,
		journal_order_state: "building",
	});
	const { runtime, latest } = mountStream();
	t.after(() => runtime.unmount());
	deliver(openFrame(2));
	deliver(snapshotFrame(2, { frontendOverrides: { history_cursor: null } }));
	await pump();
	assert.deepEqual(
		latest().transcript.records.map((r) => r.id),
		["e1"],
	);
	assert.equal(
		historyRequests.filter((r) => r.op === "sessions.history").length,
		1,
	);
});

for (const cold of [true, false]) {
	test(`${cold ? "a cold empty" : "a failed warm"} history read preserves verified paint`, async (t) => {
		resetHarness();
		writePaint(SESSION, { transcript: makePaintedTranscript() });
		if (!cold)
			historyResponder = async () => {
				throw new Error("unavailable");
			};
		const first = mountStream();
		t.after(() => first.runtime.unmount());
		deliver(openFrame(2));
		deliver(
			snapshotFrame(2, { cold, frontendOverrides: { history_cursor: null } }),
		);
		await pump();
		assert.ok(first.latest().transcript.index.has("e1"));
		first.runtime.unmount();
		const reopened = mountStream();
		t.after(() => reopened.runtime.unmount());
		assert.ok(reopened.latest().transcript.index.has("e1"));
		assert.equal(
			historyRequests.filter((r) => r.op === "sessions.history").length,
			cold ? 1 : 2,
		);
	});
}

for (const replacement of ["owner reset", "new subscription"]) {
	test(`a parked tail cannot repaint history after ${replacement}`, async (t) => {
		resetHarness();
		let finishRead;
		historyResponder = () =>
			new Promise((resolve) => {
				finishRead = resolve;
			});
		const { runtime, latest } = mountStream();
		t.after(() => runtime.unmount());
		deliver(openFrame(2));
		deliver(snapshotFrame(2)); // Empty snapshot leaves exactly one tail read owed.
		await pump();
		assert.equal(latest().historyReadPending, true);
		assert.ok(finishRead);

		if (replacement === "owner reset") {
			deliver({
				session_id: SESSION,
				epoch: "bridge-1",
				seq: 3,
				type: "event",
				payload: { type: "history_delta", reset: true, messages: [] },
			});
		} else {
			subscriptions[0].onEvent({ kind: "error", detail: "stream ended" });
			for (const { fn } of [...activeTimers.values()]) fn();
			await pump();
			assert.equal(subscriptions.length, 2);
			deliver(openFrame(1, { gap: true, epoch: "bridge-2" }));
			deliver(
				snapshotFrame(1, {
					epoch: "bridge-2",
					entries: [makeDurableEntry("current", "New owner")],
					frontendOverrides: { epoch: "owner-2", history_cursor: "current" },
				}),
			);
		}
		await pump();
		const ids = () => latest().transcript.records.map((r) => r.id);
		const wanted = replacement === "owner reset" ? [] : ["current"];
		assert.deepEqual(ids(), wanted);
		assert.equal(
			latest().historyReadPending,
			false,
			"obsolete work no longer owns the indicator",
		);
		finishRead({
			entries: [makeDurableEntry("obsolete", "Old journal")],
			has_more: false,
			cursor_missing: false,
		});
		await pump();
		assert.deepEqual(ids(), wanted);
		assert.equal(latest().historyReadPending, false);
		assert.equal(
			historyRequests.filter((r) => r.op === "sessions.history").length,
			1,
		);
	});
}

for (const method of ["loadOlder", "refreshTail"]) {
	for (const boundary of ["reconnect", "same-socket gap"]) {
		test(`${method} isolates parked and current requests across a ${boundary}`, async (t) => {
			resetHarness();
			const pending = [];
			historyResponder = () => new Promise((resolve) => pending.push(resolve));
			const { runtime, latest } = mountStream();
			t.after(() => runtime.unmount());
			const sendSnapshot = (epoch, owner) =>
				deliver(
					snapshotFrame(2, {
						epoch,
						entries: [makeDurableEntry("e1", "Current")],
						hasMore: true,
						frontendOverrides: { epoch: owner },
					}),
				);
			deliver(openFrame(2));
			sendSnapshot("bridge-1", "owner-1");
			await pump();
			const before = latest().transcript;
			const ask = () =>
				method === "loadOlder"
					? latest().loadOlder()
					: latest().refreshTail(0, before.viewEpoch);
			const old = ask();
			await pump();
			assert.equal(pending.length, 1);
			let epoch = "bridge-1";
			if (boundary === "reconnect") {
				subscriptions[0].onEvent({ kind: "error", detail: "stream ended" });
				for (const { fn } of [...activeTimers.values()]) fn();
				await pump();
				epoch = "bridge-2";
			} else {
				deliver({ type: "gap", session_id: SESSION, payload: {} });
			}
			deliver(openFrame(2, { epoch, gap: true }));
			sendSnapshot(epoch, "owner-2");
			await pump();
			assert.equal(subscriptions.length, boundary === "reconnect" ? 2 : 1);
			assert.equal(latest().transcript.viewEpoch, before.viewEpoch);
			assert.equal(latest().transcript.orderRevision, before.orderRevision);
			assert.equal(latest().loadingOlder, false);
			const current = ask();
			assert.equal(
				pending.length,
				2,
				"new owner did not inherit the old flight",
			);
			const page = (id) => ({
				entries: [makeDurableEntry(id, id, 1_699_999_999_000)],
				has_more: false,
				cursor_missing: false,
			});
			pending[0](page("obsolete"));
			assert.equal(await old, false);
			await pump();
			assert.equal(latest().transcript.index.has("obsolete"), false);
			assert.equal(latest().loadingOlder, method === "loadOlder");
			const same = ask();
			assert.equal(
				pending.length,
				2,
				"same-source overlap must not issue another read",
			);
			pending[1](page("accepted"));
			await Promise.all([current, same]);
			await pump();
			assert.deepEqual(
				latest().transcript.records.map((r) => r.id),
				["accepted", "e1"],
			);
			assert.equal(latest().loadingOlder, false);
		});
	}
}

for (const read of ["loadOlder", "refreshTail"]) {
	test(`a parked ${read} cannot repaint history after owner reset`, async (t) => {
		resetHarness();
		let finishRead;
		historyResponder = () =>
			new Promise((resolve) => {
				finishRead = resolve;
			});
		const { runtime, latest } = mountStream();
		t.after(() => runtime.unmount());
		deliver(openFrame(2));
		deliver(
			snapshotFrame(2, {
				entries: [makeDurableEntry("e1", "Current")],
				hasMore: true,
			}),
		);
		await pump();
		const previousEpoch = latest().transcript.viewEpoch;
		const pending =
			read === "loadOlder"
				? latest().loadOlder()
				: latest().refreshTail(0, previousEpoch);
		await pump();
		assert.ok(finishRead);
		deliver({
			session_id: SESSION,
			epoch: "bridge-1",
			seq: 3,
			type: "event",
			payload: { type: "history_delta", reset: true, messages: [] },
		});
		await pump();
		assert.equal(latest().transcript.viewEpoch, previousEpoch + 1);
		finishRead({
			entries: [makeDurableEntry("old", "Obsolete")],
			has_more: false,
			cursor_missing: false,
		});
		await pending;
		await pump();
		assert.deepEqual(
			latest().transcript.records.map((r) => r.id),
			[],
		);
		assert.equal(latest().loadingOlder, false);
		assert.equal(
			historyRequests.filter((r) => r.op === "sessions.history").length,
			1,
		);
	});
}

for (const gap of [false, true]) {
	test(`a ${gap ? "gapped" : "legacy"} open cannot advance the cursor before replay or snapshot`, async (t) => {
		resetHarness();
		writePaint(SESSION, {
			transcript: makePaintedTranscript(),
			cachedFrontend: makeFrontend(),
			streamEpoch: "bridge-1",
			lastSeq: 20,
		});
		const { runtime, latest } = mountStream();
		t.after(() => runtime.unmount());
		deliver(openFrame(80, { gap, epoch: gap ? "bridge-2" : "bridge-1" }));
		await pump();
		assert.equal(latest().status, "connecting");
		assert.equal(latest().transcript.records[0]?.id, "e1");

		// IPC terminates after open, before the first replay/snapshot frame.
		subscriptions[0].onEvent({ kind: "error", detail: "stream ended" });
		for (const { fn } of [...activeTimers.values()]) fn();
		await pump();
		assert.equal(subscriptions.length, 2);
		assert.notEqual(subscriptions[1].args.afterSeq, 80);
		assert.notEqual(subscriptions[1].args.epoch, "bridge-2");
		runtime.unmount();
		assert.equal(readPaint(SESSION)?.lastSeq, 20);
		assert.equal(readPaint(SESSION)?.streamEpoch, "bridge-1");
	});
}

const rawView = { openFrame: true, journalOrder: true };
const condensedView = {
	...rawView,
	condensedHistory: true,
	displayMode: "by-turn",
	hideCrossSession: true,
};

for (const refused of [false, true])
	test(`20-turn cache gap: ${refused ? "a refused bridge stays pageable" : "paint immediately and only ask for the bridge"}`, async (t) => {
		resetHarness();
		const rows = Array.from({ length: 104 }, (_, journal_seq) => ({
			...makeDurableEntry(`m-${journal_seq}`, "same", 200 - journal_seq),
			journal_seq,
		}));
		for (const row of rows)
			if (row.journal_seq % 2) row.payload.role = "assistant";
		let generation = "index";
		const chunk = (start, end) => ({
			entries: rows.slice(start, end),
			has_more: start > 0,
			cursor_missing: false,
			condensed: true,
			condensed_state: "indexed",
			journal_order_state: "ready",
			journal_generation: generation,
			next_before_id: rows[start].id,
		});
		const open = (seq, start) => {
			deliver(openFrame(seq, { gap: true }));
			const snapshot = snapshotFrame(seq);
			snapshot.payload.history = chunk(start, start + 24);
			deliver(snapshot);
		};
		const first = mountStream(SESSION, condensedView);
		open(1, 0);
		await pump();
		first.runtime.unmount();
		assert.equal(historyRequests.length, 0);
		const bridge = Promise.withResolvers();
		historyResponder = async (request) =>
			request.beforeId ? bridge.promise : chunk(40, 64);
		const { runtime, latest } = mountStream(SESSION, condensedView);
		t.after(() => runtime.unmount());
		const ids = () => latest().transcript.records.map((r) => r.id);
		assert.equal(ids().at(-1), "m-23");
		assert.equal(latest().syncingLatest, true);
		open(2, 40);
		await pump();
		await pump();
		assert.equal(ids().at(-1), "m-63");
		assert.equal(latest().syncingLatest, true);
		assert.deepEqual(
			historyRequests.map((r) => r.beforeId),
			["m-40"],
		);
		if (refused) {
			bridge.reject(new Error("unavailable"));
			await new Promise(setImmediate);
			assert.deepEqual(
				historyRequests.map((r) => r.beforeId),
				["m-40", "m-40"],
			);
			assert.deepEqual(
				ids(),
				rows.slice(40, 64).map((row) => row.id),
			);
			assert.equal(latest().syncingLatest, false);
			assert.equal(latest().transcript.hasMore, true);
			assert.equal(latest().transcript.oldestId, "m-40");
			historyResponder = async () => chunk(16, 40);
			await latest().loadOlder();
			assert.deepEqual(
				ids(),
				rows.slice(16, 64).map((row) => row.id),
			);
			assert.equal(latest().syncingLatest, false);
			return;
		}
		bridge.resolve(chunk(16, 40));
		await pump();
		await pump();
		await pump();
		assert.deepEqual(
			ids(),
			rows.slice(0, 64).map((row) => row.id),
		);
		assert.equal(latest().syncingLatest, false);
		assert.equal(latest().transcript.oldestId, "m-0");
		assert.equal(latest().transcript.hasMore, false);
		runtime.unmount();

		// A replacement snapshot can interrupt the bridge on the next return.
		// The first, disjoint snapshot must not become its own overlap witness.
		generation = "rewritten";
		const original = globalThis.__spRequest;
		t.after(() => {
			globalThis.__spRequest = original;
		});
		globalThis.__spRequest = async (request) => {
			if (request.op !== "sessions.get") return original(request);
			return {
				payload: {
					history: {
						...chunk(80, 104),
						journal_ordinals: Object.fromEntries(
							request.orderIds.map((id) => [id, Number(id.slice(2))]),
						),
					},
				},
			};
		};
		const second = mountStream(SESSION, condensedView);
		t.after(() => second.runtime.unmount());
		const delayed = Promise.withResolvers();
		historyResponder = () => delayed.promise;
		open(3, 80);
		await pump();
		open(4, 80);
		await pump();
		assert.equal(second.latest().syncingLatest, true);
		delayed.resolve(chunk(56, 80));
		await new Promise(setImmediate);
		assert.deepEqual(
			second.latest().transcript.records.map((r) => r.id),
			rows.map((row) => row.id),
		);
		assert.equal(second.latest().syncingLatest, false);
	});

// The snapshot, metadata repair and predecessor requests are independent. Let
// each test choose their completion order, including across a cached remount.
async function openDisjointCache(
	t,
	start,
	{ building = false, pending = false, attention = false } = {},
) {
	resetHarness();
	const rows = Array.from({ length: start + 24 }, (_, journal_seq) => {
		const entry = makeDurableEntry(
			`m${journal_seq}`,
			"same",
			1700020000 - journal_seq,
		);
		if (journal_seq % 2) entry.payload.role = "assistant";
		return { ...entry, journal_seq };
	});
	const page = (at, generation = "B") => ({
		entries: rows
			.slice(at, at + 24)
			.map(({ journal_seq, ...row }) =>
				generation ? { ...row, journal_seq } : row,
			),
		has_more: at > 0,
		cursor_missing: false,
		condensed: true,
		condensed_state: generation ? "indexed" : "streaming",
		journal_order_state: generation ? "ready" : "building",
		journal_generation: generation || undefined,
		next_before_id: rows[at].id,
	});
	const original = globalThis.__spRequest;
	const metadata = Promise.withResolvers();
	const requests = [];
	globalThis.__spRequest = async (request) => {
		if (request.op === "sessions.get") {
			await metadata.promise;
			return {
				payload: {
					history: {
						...page(start),
						journal_ordinals: Object.fromEntries(
							request.orderIds
								.filter((id) => id.startsWith("m"))
								.map((id) => [id, Number(id.slice(1))]),
						),
					},
				},
			};
		}
		if (request.op !== "sessions.history") return original(request);
		const answer = Promise.withResolvers();
		requests.push({ ...answer, before: request.beforeId });
		return answer.promise;
	};
	let mounted;
	let seq = 0;
	const drain = async () => {
		await pump();
		await new Promise(setImmediate);
	};
	const open = async (at, generation, remount = true) => {
		if (remount) {
			mounted?.runtime.unmount();
			mounted = mountStream(SESSION, condensedView);
		}
		deliver(openFrame(++seq, { gap: true }));
		const frame = snapshotFrame(seq, {
			cold: true,
			frontendOverrides: { history_cursor: null },
		});
		frame.payload.history = page(at, generation);
		deliver(frame);
		if (at && attention)
			deliver({
				session_id: SESSION,
				epoch: frame.epoch,
				seq: ++seq,
				type: "attention",
				payload: {
					conversation_id: `session/${SESSION}`,
					completion_token: "token-1",
					anchor_id: "unseen",
					kind: "complete",
					unseen: true,
					revision: [1, 1],
				},
			});
		await drain();
	};
	t.after(() => {
		mounted?.runtime.unmount();
		if (pending) discardPendingSends(SESSION);
		globalThis.__spRequest = original;
	});
	await open(0, "A");
	mounted.runtime.unmount();
	mounted = null;
	if (pending)
		paintPendingSend(SESSION, { id: "held-send", text: "Pending", images: [] });
	await open(start, building ? null : "B");
	const latest = () => mounted.latest();
	const ids = () => latest().transcript.records.map((r) => r.id);
	assert.equal(latest().syncingLatest, true);
	assert.ok(ids().includes(rows.at(-1).id));
	return {
		latest,
		ids,
		requests,
		views: mounted.views,
		correct: async (parity) => {
			deliver({
				session_id: SESSION,
				epoch: "bridge-1",
				seq: ++seq,
				type: "event",
				payload: {
					type: "journal_order_ready",
					journal_generation: "A",
					rows: rows
						.filter((row) => row.journal_seq % 2 === parity)
						.map(({ id, journal_seq }) => ({ id, journal_seq })),
				},
			});
			await drain();
		},
		install: async () => {
			metadata.resolve();
			await drain();
		},
		replace: (remount) => open(start, "B", remount),
		reply: async (before, generation = "B") => {
			const request = requests.shift();
			assert.ok(request, `expected read before ${before}`);
			assert.equal(request.before, before == null ? undefined : `m${before}`);
			if (generation === "refused") request.reject(new Error("unavailable"));
			else
				request.resolve(page(before == null ? start : before - 24, generation));
			await drain();
		},
		complete: () => {
			assert.deepEqual(ids(), [
				...rows.map((r) => r.id),
				...(pending ? ["held-send"] : []),
			]);
			assert.equal(latest().syncingLatest, false);
			assert.equal(latest().transcript.hasMore, false);
			assert.equal(requests.length, 0);
		},
	};
}

// A provisional before-page can overlap cached rows while the journal is
// still building. No committed frame may append it behind the newest row,
// even between the users-first correction and the rest of that generation.
for (const start of [40, 80])
	test(`building bridge keeps every slot through ${start === 40 ? "one predecessor" : "stacked predecessors"}`, async (t) => {
		const gap = await openDisjointCache(t, start, { building: true });
		for (let before = start; before > 24; before -= 24) {
			assert.equal(gap.latest().syncingLatest, true);
			await gap.reply(before, null);
			assert.equal(gap.ids().at(-1), `m${start + 23}`);
		}
		gap.complete();
		assert.equal(gap.latest().transcript.records[24].journalSeq, undefined);
		for (const parity of [0, 1]) {
			await gap.correct(parity);
			assert.equal(
				gap.latest().transcript.records[24 + parity].journalSeq,
				24 + parity,
			);
			gap.complete();
		}
		await gap.install();
		gap.complete();
		for (const { transcript } of gap.views) {
			const order = transcript.records.map((r) => Number(r.id.slice(1)));
			assert.deepEqual(
				order,
				order.toSorted((a, b) => a - b),
			);
		}
	});

for (const predecessor of [false, true])
	test(`building gap: metadata wins against the ${predecessor ? "predecessor" : "head"} read`, async (t) => {
		const gap = await openDisjointCache(t, 40, {
			building: true,
			attention: !predecessor,
		});
		await gap.install();
		await gap.reply(predecessor ? 40 : null); // fenced, not confirmation
		assert.equal(gap.latest().syncingLatest, true);
		if (!predecessor) await gap.reply(null);
		assert.equal(gap.latest().syncingLatest, true);
		await gap.reply(40);
		gap.complete();
	});

for (const route of ["replacement", "remount", "building remount"])
	test(`unjoined pages cannot prove their own overlap on ${route}`, async (t) => {
		const building = route === "building remount";
		const gap = await openDisjointCache(t, 80, { building });
		if (!building) {
			await gap.install();
			await gap.reply(80);
		}
		await gap.replace(route !== "replacement");
		await gap.reply(building ? 80 : 56); // obsolete request
		if (building) await gap.install();
		for (const before of [80, 56, 32]) {
			assert.equal(gap.latest().syncingLatest, true);
			await gap.reply(before);
		}
		gap.complete();
	});

for (const refused of [true, false])
	test(`late order facts: ${refused ? "two refusals" : "six pages"} leave a usable recovery cursor`, async (t) => {
		const gap = await openDisjointCache(t, refused ? 48 : 240, {
			pending: true,
		});
		if (refused) {
			await gap.reply(48, "refused");
			await gap.reply(48, "refused");
		} else
			for (const before of [240, 216, 192, 168, 144, 120])
				await gap.reply(before);
		assert.equal(gap.requests.length, 0);
		assert.equal(gap.latest().syncingLatest, false);
		assert.equal(gap.latest().transcript.hasMore, true);
		assert.ok(gap.ids().includes("m0"), "unplaced rows are not safe to prune");
		assert.equal(gap.ids().at(-1), "held-send");
		await gap.install();
		for (let before = refused ? 48 : 96; before > 0; before -= 24) {
			assert.equal(gap.latest().transcript.oldestId, `m${before}`);
			const paging = gap.latest().loadOlder();
			await gap.reply(before);
			await paging;
		}
		gap.complete();
	});

test("an A to B to A switch rejects the old visit's order repair and does not stall the new one", async (t) => {
	resetHarness();
	const original = globalThis.__spRequest;
	const requests = [];
	const runtime = makeRuntime();
	t.after(() => {
		runtime.unmount();
		globalThis.__spRequest = original;
	});
	globalThis.__spRequest = (request) => {
		if (request.op !== "sessions.get") return original(request);
		const answer = Promise.withResolvers();
		requests.push({ request, answer });
		return answer.promise;
	};
	let id = SESSION;
	let latest;
	runtime.render = () => {
		latest = useCanonicalSessionStream(id, true, true, id, rawView);
	};
	runtime.rerender();
	const snapshot = snapshotFrame(5, livePage());
	Object.assign(snapshot.payload.history, {
		journal_order_state: "ready",
		journal_generation: "g",
		runs_state: "ready",
		runs: [],
	});
	deliver(openFrame(5));
	deliver(snapshot);
	await pump();
	assert.equal(requests.length, 1);
	const prior = subscriptions.at(-1);
	id = "bbccddee1122";
	runtime.rerender();
	id = SESSION;
	runtime.rerender();
	assert.ok(
		requests.length > 1,
		"the old promise must not own the returning visit",
	);
	assert.ok(requests.every(({ request }) => request.sessionId === SESSION));
	deliver(
		{
			type: "event",
			session_id: SESSION,
			epoch: "bridge-1",
			seq: 9,
			payload: { type: "history_delta", reset: true, messages: [] },
		},
		prior,
	);
	const answer = (seq) => ({
		payload: {
			history: { ...snapshot.payload.history, journal_ordinals: { e1: seq } },
		},
	});
	requests[0].answer.resolve(answer(90));
	await new Promise(setImmediate);
	assert.ok(latest.transcript.index.has("e1"));
	assert.equal(latest.transcript.records[0].journalSeq, undefined);
	for (const { answer: result } of requests.slice(1)) result.resolve(answer(1));
	await new Promise(setImmediate);
	assert.equal(latest.transcript.records[0].journalSeq, 1);
});

test("delta confirmation follows the applied cut, not open or an active turn", async (t) => {
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({ epoch: "owner-1", sequence: 10 }),
		streamEpoch: "bridge-1",
		lastSeq: 20,
	});
	const { runtime, latest } = mountStream();
	t.after(() => runtime.unmount());
	assert.equal(latest().syncingLatest, true);
	deliver(openFrame(22, { deltaResumed: true }));
	await pump();
	assert.equal(latest().syncingLatest, true);
	deliver({ type: "heartbeat", session_id: "bbccddee1122" });
	deliver({
		type: "event",
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 21,
		payload: {
			type: "message_start",
			message: { id: "new", role: "user", content: "same" },
		},
	});
	await pump();
	assert.equal(latest().syncingLatest, true);
	deliver({
		type: "event",
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 22,
		payload: {
			type: "message_start",
			message: { id: "reply", role: "assistant", content: "same" },
		},
	});
	await pump();
	assert.deepEqual(
		latest().transcript.records.map((r) => r.id),
		["e1", "new", "reply"],
	);
	assert.equal(latest().syncingLatest, false);
	assert.equal(historyRequests.length, 0);
});

for (const condensedFirst of [true, false]) {
	test(`a ${condensedFirst ? "condensed Chat" : "raw Library"} paint never resumes over the other projection`, async () => {
		resetHarness();
		const visit = (condensed) =>
			mountStream(SESSION, condensed ? condensedView : rawView);
		const ids = (stream) => stream.latest().transcript.records.map((r) => r.id);
		const snapshot = (condensed) => {
			const entries = condensed ? ["e1"] : ["e0", "e1"];
			const frame = snapshotFrame(20, {
				entries: entries.map((id, i) =>
					makeDurableEntry(id, id, 1_700_000_000_000 + i),
				),
			});
			Object.assign(
				frame.payload.history,
				condensed
					? { condensed: true, condensed_state: "indexed" }
					: { runs_state: "ready", runs: [] },
			);
			deliver(frame);
			return entries;
		};
		const initial = visit(condensedFirst);
		deliver(openFrame(20));
		const firstIds = snapshot(condensedFirst);
		await pump();
		assert.deepEqual(ids(initial), firstIds);
		initial.runtime.unmount();
		const firstPaint = readPaint(SESSION);
		assert.equal(canDeltaResumePaint(firstPaint), true);
		const abandoned = visit(!condensedFirst);
		assert.deepEqual(ids(abandoned), []);
		abandoned.runtime.unmount();
		assert.equal(
			readPaint(SESSION),
			firstPaint,
			"requesting a projection does not retag the old paint",
		);

		const other = visit(!condensedFirst);
		assert.deepEqual(ids(other), []);
		const { args } = subscriptions.at(-1);
		assert.equal(args.condensed === true, !condensedFirst);
		assert.equal(args.deltaResume, undefined);
		assert.equal(args.afterSeq, undefined);
		deliver(openFrame(20));
		const otherIds = snapshot(!condensedFirst);
		await pump();
		assert.equal(other.latest().status, "live");
		assert.deepEqual(ids(other), otherIds);
		other.runtime.unmount();

		const before = subscriptions.length;
		const same = visit(!condensedFirst);
		assert.deepEqual(ids(same), otherIds);
		assert.equal(subscriptions.at(-1).args.afterSeq, 20);
		assert.equal(subscriptions.at(-1).args.deltaResume, true);
		deliver(openFrame(20, { deltaResumed: true }));
		await pump();
		assert.equal(same.latest().status, "live");
		assert.equal(subscriptions.length, before + 1);
		assert.equal(
			historyRequests.filter((r) => r.op === "sessions.history").length,
			0,
		);
		same.runtime.unmount();
	});
}

test("a server's uncondensed fallback cannot bless paint for a condensed resume", async () => {
	resetHarness();
	const initial = mountStream(SESSION, condensedView);
	deliver(openFrame(20));
	const fallback = snapshotFrame(20, {
		entries: [makeDurableEntry("e1", "Raw fallback")],
	});
	Object.assign(fallback.payload.history, {
		condensed: true,
		condensed_state: "unsupported",
		runs_state: "ready",
	});
	deliver(fallback);
	await pump();
	assert.equal(initial.latest().transcript.index.has("e1"), true);
	initial.runtime.unmount();
	assert.equal(readPaint(SESSION)?.projection, "open-frame");
	const next = mountStream(SESSION, condensedView);
	assert.equal(next.latest().transcript.index.has("e1"), false);
	assert.equal(subscriptions.at(-1).args.deltaResume, undefined);
	next.runtime.unmount();
});

test("prewarmSessionStream and takePrewarmedStream enforce deltaResume parity", async () => {
	const nativeCalls = [];
	const prevApi = globalThis.window.api;
	globalThis.window.api = {
		desktop: {
			stream: {
				subscribe: (args) => {
					const call = { args, disposed: false };
					nativeCalls.push(call);
					return {
						streamId: Promise.resolve("0123456789abcdef0123456789abcdef"),
						dispose: () => {
							call.disposed = true;
						},
					};
				},
			},
		},
	};
	try {
		const apiBundle = await build({
			stdin: {
				contents: `
					export {
						discardPrewarmedStream,
						prewarmSessionStream,
						subscribeDesktopStream,
					} from "./src/renderer/src/shared/api/local-operator/desktop-api";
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
			define: {
				"import.meta.env": "{}",
				"import.meta.env.DEV": "false",
			},
		});
		const {
			discardPrewarmedStream,
			prewarmSessionStream,
			subscribeDesktopStream,
		} = await import(
			`data:text/javascript;base64,${Buffer.from(apiBundle.outputFiles[0].text).toString("base64")}`
		);

		// Matching deltaResume adopts prewarm without opening a second stream.
		prewarmSessionStream(SESSION, {
			epoch: "ep-1",
			afterSeq: 12,
			deltaResume: true,
			slot: "click",
		});
		assert.equal(nativeCalls.length, 1);
		assert.equal(nativeCalls[0].args.deltaResume, true);
		let decision = null;
		const disposeAdopted = subscribeDesktopStream(
			{ sessionId: SESSION, epoch: "ep-1", afterSeq: 12, deltaResume: true },
			() => {},
			(d) => {
				decision = d;
			},
		);
		assert.equal(decision, "adopted");
		assert.equal(nativeCalls.length, 1);
		disposeAdopted();

		// Mismatched deltaResume (prewarm asked deltaResume, subscriber did not) refuses & disposes prewarm.
		prewarmSessionStream(SESSION, {
			epoch: "ep-1",
			afterSeq: 12,
			deltaResume: true,
			slot: "hover",
		});
		assert.equal(nativeCalls.length, 2);
		decision = null;
		const disposeFresh = subscribeDesktopStream(
			{ sessionId: SESSION, epoch: "ep-1", afterSeq: 12 },
			() => {},
			(d) => {
				decision = d;
			},
		);
		assert.equal(decision, "requested");
		assert.equal(nativeCalls[1].disposed, true);
		assert.equal(nativeCalls.length, 3);
		assert.equal(nativeCalls[2].args.deltaResume, undefined);
		disposeFresh();
		discardPrewarmedStream(SESSION);
	} finally {
		globalThis.window.api = prevApi;
	}
});

test("openConversation prewarms with deltaResume=true when paint-cache entry is eligible and omits it otherwise", async () => {
	const prewarmCalls = [];
	globalThis.__spPrewarm = (sessionId, options) => {
		prewarmCalls.push({ sessionId, options });
	};
	const ocBundle = await build({
		stdin: {
			contents: `
				export { openConversation } from "./src/renderer/src/features/chat/open-conversation";
				export { __resetPaintCache, writePaint } from "./src/renderer/src/shared/store/paint-cache";
				export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities";
				export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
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
		define: {
			"import.meta.env": "{}",
			"import.meta.env.DEV": "false",
		},
		plugins: [
			{
				name: "sp-oc-fixture",
				setup(b) {
					b.onResolve({ filter: DESKTOP_API_RE }, () => ({
						path: "desktop-api",
						namespace: "sp-oc",
					}));
					b.onLoad({ filter: ANY_RE, namespace: "sp-oc" }, () => ({
						contents: `
							export class DesktopControlError extends Error {}
							export class UserFacingError extends Error {}
							export const userFacingMessage = (e) => String(e?.message ?? e);
							export const desktopResult = async () => ({});
							export const subscribeDesktopStream = () => () => {};
							export const sendDesktopDiagnostics = () => {};
							export const prewarmSessionStream = (id, opts) => globalThis.__spPrewarm(id, opts);
							export const discardPrewarmedStream = () => {};
							export const discardHoverPrewarmedStream = () => {};
							export const prewarmedSessionStreamId = () => null;
						`,
						loader: "js",
					}));
					b.onResolve({ filter: REACT_SPEC_RE }, () => ({
						path: "react",
						namespace: "sp-react",
					}));
					b.onLoad({ filter: ANY_RE, namespace: "sp-react" }, () => ({
						contents: reactStandIn,
						loader: "js",
					}));
				},
			},
		],
	});
	const oc = await import(
		`data:text/javascript;base64,${Buffer.from(ocBundle.outputFiles[0].text).toString("base64")}`
	);
	const origSetTimeout = globalThis.setTimeout;
	const spawnedTimers = [];
	globalThis.setTimeout = (...args) => {
		const handle = origSetTimeout(...args);
		spawnedTimers.push(handle);
		handle?.unref?.();
		return handle;
	};
	try {
		oc.__resetPaintCache();
		oc.useCanonicalSessionsStore.setState({
			activeSessionId: "000000000000",
			activeDraftKey: null,
			sessions: [],
			placementFacts: {},
			openSession: async () => true,
		});
		oc.writePaint(SESSION, {
			transcript: makePaintedTranscript(["e1"]),
			cachedFrontend: makeFrontend(),
			streamEpoch: "ep-7",
			lastSeq: 33,
		});
		await oc.openConversation(() => {}, SESSION, "sidebar");
		assert.equal(prewarmCalls.length, 1);
		assert.equal(prewarmCalls[0].options.epoch, "ep-7");
		assert.equal(prewarmCalls[0].options.afterSeq, 33);
		assert.equal(prewarmCalls[0].options.deltaResume, true);

		// With pending_gate stripped by sanitizeCachedFrontend, cursor is kept but deltaResume is omitted.
		oc.useCanonicalSessionsStore.setState({ activeSessionId: "000000000000" });
		oc.writePaint(SESSION, {
			transcript: makePaintedTranscript(["e1"]),
			cachedFrontend: makeFrontend({ pending_gate: { id: "g1" } }),
			streamEpoch: "ep-7",
			lastSeq: 34,
		});
		await oc.openConversation(() => {}, SESSION, "sidebar");
		assert.equal(prewarmCalls.length, 2);
		assert.equal(prewarmCalls[1].options.epoch, "ep-7");
		assert.equal(prewarmCalls[1].options.afterSeq, 34);
		assert.equal(prewarmCalls[1].options.deltaResume, undefined);

		// The click uses the same projection as a Chat mount, not the last
		// pane to have cached this ID. Neither mismatch buys a second prewarm.
		oc.recordStreamCapabilityFlags({ openFrame: true, condensedHistory: true });
		for (const projection of [
			"open-frame",
			"condensed:by-response:hide",
			"condensed:by-turn:show",
		]) {
			const before = prewarmCalls.length;
			oc.writePaint(SESSION, {
				transcript: makePaintedTranscript(["e1"]),
				projection,
				cachedFrontend: makeFrontend(),
				streamEpoch: "ep-7",
				lastSeq: 35,
			});
			await oc.openConversation(() => {}, SESSION, "sidebar");
			assert.equal(prewarmCalls.length, before + 1);
			const matches = projection === "condensed:by-turn:show";
			assert.equal(
				prewarmCalls.at(-1).options.afterSeq,
				matches ? 35 : undefined,
			);
			assert.equal(
				prewarmCalls.at(-1).options.deltaResume,
				matches ? true : undefined,
			);
		}
	} finally {
		globalThis.setTimeout = origSetTimeout;
		for (const handle of spawnedTimers) clearTimeout(handle);
		globalThis.__spPrewarm = undefined;
	}
});

test("BLOCKER-1: unmounting after gap or open{gap: true} never marks heldFrontend deltaResumeEligible", async () => {
	resetHarness();
	const e1 = makeDurableEntry("e1", "before-gap", 1_700_000_000_000);
	const { runtime, latest } = mountStream();
	deliver(openFrame(1, { gap: false, epoch: "bridge-1" }));
	deliver(
		snapshotFrame(50, {
			cold: false,
			coldReason: "live",
			epoch: "bridge-1",
			entries: [e1],
			frontendOverrides: {
				epoch: "owner-1",
				sequence: 50,
				goal: "PRE_GAP_GOAL",
				history_cursor: null,
			},
		}),
	);
	await pump();
	assert.equal(latest().status, "live");
	assert.equal(latest().hydrated, true);

	// open{gap: true} moves receiptRef to bridge-2@100 while leaving heldFrontend on pre-gap state.
	deliver(openFrame(100, { gap: true, epoch: "bridge-2" }));
	await pump();
	assert.equal(latest().frontend, null);
	assert.equal(latest().heldFrontend?.goal, "PRE_GAP_GOAL");
	runtime.unmount();

	const afterOpenGap = readPaint(SESSION);
	assert.ok(afterOpenGap !== null);
	assert.equal(canDeltaResumePaint(afterOpenGap), false);
	assert.equal(afterOpenGap.deltaResumeEligible, undefined);

	// Bare `gap` frame (without follow-up open) also disqualifies deltaResume.
	resetHarness();
	const second = mountStream();
	deliver(openFrame(1, { gap: false, epoch: "bridge-1" }));
	deliver(
		snapshotFrame(50, {
			cold: false,
			coldReason: "live",
			epoch: "bridge-1",
			entries: [e1],
			frontendOverrides: {
				epoch: "owner-1",
				sequence: 50,
				history_cursor: null,
			},
		}),
	);
	await pump();
	deliver({ session_id: SESSION, type: "gap" });
	await pump();
	second.runtime.unmount();
	assert.equal(canDeltaResumePaint(readPaint(SESSION)), false);
});

test("BLOCKER-2: delta_resumed open seeds receipt at afterSeq (not cutoff), accepts replayed frontend.replace, preserves cursor on early unmount, and rejects epoch mismatch", async () => {
	// (a) Replayed frontend.replace at seq === cutoff (21 > afterSeq 20) is accepted and reconciles cold->warm.
	resetHarness();
	const e1 = makeDurableEntry("e1", "cached-row", 1_700_000_000_000);
	const e2 = makeDurableEntry("e2", "mid-gap-row", 1_700_000_001_000);
	historyResponder = async () => ({
		entries: [e1, e2],
		has_more: false,
		cursor_missing: false,
	});
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({
			epoch: "cold-ep",
			sequence: 10,
			cwd: "/old",
		}),
		streamEpoch: "bridge-1",
		lastSeq: 20,
		cachedCold: true,
	});
	const a = mountStream();
	deliver(openFrame(21, { gap: false, deltaResumed: true, epoch: "bridge-1" }));
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 21,
		type: "frontend.replace",
		payload: {
			cold: false,
			attaching: false,
			frontend: {
				state_version: 1,
				epoch: "live-ep",
				sequence: 11,
				live_cursor: "",
				snapshot: makeFrontend({
					epoch: "live-ep",
					sequence: 11,
					cwd: "/new-moved",
				}),
			},
		},
	});
	await pump();
	assert.equal(a.latest().frontend?.cwd, "/new-moved");
	assert.equal(a.latest().cold, false);
	assert.equal(a.latest().receipt?.seq, 21);
	assert.equal(historyRequests.length, 1);
	assert.deepEqual(
		a.latest().transcript.records.map((r) => r.id),
		["e1", "e2"],
	);
	a.runtime.unmount();

	// (b) Unmounting after open{seq: 23, delta_resumed: true} flushes before replay 21..23 arrives keeps lastSeq=20.
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({
			epoch: "owner-1",
			sequence: 10,
			goal: "at-seq-20",
		}),
		streamEpoch: "bridge-1",
		lastSeq: 20,
	});
	const b = mountStream();
	deliver(openFrame(23, { gap: false, deltaResumed: true, epoch: "bridge-1" }));
	await pump();
	assert.equal(b.latest().status, "live");
	assert.equal(b.latest().receipt?.seq, 20);
	// Duplicate frame at seq === afterSeq (20) is rejected.
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 20,
		type: "frontend.update",
		payload: {
			epoch: "owner-1",
			sequence: 11,
			changes: { goal: "stale-duplicate" },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(b.latest().frontend?.goal, "at-seq-20");
	b.runtime.unmount();
	const savedB = readPaint(SESSION);
	assert.equal(savedB?.lastSeq, 20);
	assert.equal(savedB?.cachedFrontend?.goal, "at-seq-20");
	assert.equal(canDeltaResumePaint(savedB), true);

	// (c) Epoch mismatch on open{gap: false, delta_resumed: true} does NOT promote or clear snapshot timer.
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({ epoch: "owner-1", sequence: 10 }),
		streamEpoch: "bridge-1",
		lastSeq: 20,
	});
	const c = mountStream();
	deliver(openFrame(21, { gap: false, deltaResumed: true, epoch: "bridge-2" }));
	await pump();
	assert.equal(c.latest().frontend, null);
	assert.equal(c.latest().status, "connecting");
	assert.ok(activeTimers.size >= 1, "snapshot deadline stays armed");
	c.runtime.unmount();
});

test("MAJOR-1: delta_resume restores idle ask capability and attention baseline without unsanitizing cachedFrontend, and disqualifies activity_* fields", async () => {
	resetHarness();
	const idleAttention = {
		conversation_id: `session/${SESSION}`,
		completion_token: "tok-1",
		anchor_id: "e1",
		kind: "complete",
		unseen: false,
		supported: true,
		revision: [2, 10],
	};
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({
			epoch: "owner-1",
			sequence: 10,
			asks: [],
			asks_open: 0,
			asks_truncated: false,
			attention: idleAttention,
		}),
		streamEpoch: "bridge-1",
		lastSeq: 20,
	});
	const entry = readPaint(SESSION);
	assert.equal(canDeltaResumePaint(entry), true);
	// Display-only cachedFrontend stays strictly sanitized.
	assert.equal("asks" in entry.cachedFrontend, false);
	assert.equal("asks_open" in entry.cachedFrontend, false);
	assert.equal("asks_truncated" in entry.cachedFrontend, false);
	assert.equal("attention" in entry.cachedFrontend, false);

	// Rapid leave before any frame lands carries the baseline forward intact.
	const quick = mountStream();
	quick.runtime.unmount();
	assert.equal(canDeltaResumePaint(readPaint(SESSION)), true);

	const resumed = mountStream();
	deliver(openFrame(20, { gap: false, deltaResumed: true, epoch: "bridge-1" }));
	await pump();
	const live = resumed.latest().frontend;
	assert.ok(live !== null);
	assert.equal(askQueuePublished(live), true);
	assert.equal(queuedAskEngineLive(live), true);
	assert.equal(live.asks_open, 0);
	assert.equal(live.asks_truncated, false);
	assert.deepEqual(live.asks, []);
	const merged = mergeCompletionAttention(
		live.attention,
		{
			conversation_id: `session/${SESSION}`,
			completion_token: "tok-2",
			anchor_id: "e2",
			kind: "complete",
			unseen: true,
			revision: [2, 11],
		},
		SESSION,
	);
	assert.equal(merged?.supported, true);
	assert.deepEqual(merged?.revision, [2, 11]);
	// Stale lower revision is rejected because restored baseline preserved [2, 10].
	const stale = mergeCompletionAttention(
		live.attention,
		{
			conversation_id: `session/${SESSION}`,
			completion_token: "tok-0",
			anchor_id: "e0",
			kind: "complete",
			unseen: true,
			revision: [2, 9],
		},
		SESSION,
	);
	assert.deepEqual(stale?.revision, [2, 10]);
	resumed.runtime.unmount();

	// Older backend omitting asks/asks_open must NOT gain synthetic undefined keys on resume.
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({ epoch: "owner-1", sequence: 10 }),
		streamEpoch: "bridge-1",
		lastSeq: 20,
	});
	const legacyCaps = mountStream();
	deliver(openFrame(20, { gap: false, deltaResumed: true, epoch: "bridge-1" }));
	await pump();
	assert.equal("asks" in legacyCaps.latest().frontend, false);
	assert.equal("asks_open" in legacyCaps.latest().frontend, false);
	assert.equal(askQueuePublished(legacyCaps.latest().frontend), false);
	legacyCaps.runtime.unmount();

	// Non-empty activity clock/phase fields disqualify zero-snapshot delta_resume.
	for (const [label, overrides] of [
		["activity_started_at", { activity_started_at: 1_700_000_000 }],
		["activity_phase", { activity_phase: "thinking" }],
		["activity_phase_started_at", { activity_phase_started_at: 1_700_000_001 }],
	]) {
		writePaint(SESSION, {
			transcript: makePaintedTranscript(["e1"]),
			cachedFrontend: makeFrontend(overrides),
			streamEpoch: "bridge-1",
			lastSeq: 20,
		});
		assert.equal(
			canDeltaResumePaint(readPaint(SESSION)),
			false,
			`${label} must disqualify delta_resume`,
		);
	}
});

test("MAJOR-2: unmounting while reconcileTail is in flight disqualifies deltaResumeEligible", async () => {
	resetHarness();
	const e1 = makeDurableEntry("e1", "before-cold", 1_700_000_000_000);
	let resolveHistory;
	historyResponder = () =>
		new Promise((resolve) => {
			resolveHistory = resolve;
		});

	const { runtime, latest } = mountStream();
	deliver(openFrame(1, { gap: false, epoch: "bridge-1" }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: true,
			coldReason: "attaching",
			epoch: "bridge-1",
			entries: [e1],
			frontendOverrides: {
				epoch: "cold-ep",
				sequence: 1,
				history_cursor: null,
			},
		}),
	);
	await pump();
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "live-ep",
			sequence: 2,
			cold: false,
			attaching: false,
			changes: { epoch: "live-ep", streaming: false },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(latest().historyReadPending, true);
	runtime.unmount();
	resolveHistory?.({ entries: [e1], has_more: false, cursor_missing: false });

	const saved = readPaint(SESSION);
	assert.ok(saved !== null);
	assert.equal(canDeltaResumePaint(saved), false);
});

test("MINOR-2 & MINOR-4: same-sequence cold->warm update reconciles when !attaching, and delta_resumed open honors attaching on cold resume", async () => {
	// MINOR-2: non-attaching cold snapshot followed by same-epoch/same-seq cold:false update.
	resetHarness();
	const e1 = makeDurableEntry("e1", "cold-row", 1_700_000_000_000);
	const e2 = makeDurableEntry("e2", "warm-gap-row", 1_700_000_001_000);
	historyResponder = async () => ({
		entries: [e1, e2],
		has_more: false,
		cursor_missing: false,
	});
	const coldView = mountStream();
	deliver(openFrame(1, { gap: false, epoch: "bridge-1" }));
	deliver(
		snapshotFrame(2, {
			cold: true,
			attaching: false,
			coldReason: "no-runtime",
			epoch: "bridge-1",
			entries: [e1],
			frontendOverrides: {
				epoch: "cold-ep",
				sequence: 5,
				goal: "original-goal",
				history_cursor: null,
			},
		}),
	);
	await pump();
	assert.equal(coldView.latest().cold, true);
	assert.equal(coldView.latest().attaching, false);
	const readsBefore = historyRequests.length;

	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "cold-ep",
			sequence: 5,
			cold: false,
			changes: { goal: "stale-must-not-fold" },
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.equal(coldView.latest().cold, false);
	assert.equal(coldView.latest().frontend?.goal, "original-goal");
	assert.equal(historyRequests.length, readsBefore + 1);
	coldView.runtime.unmount();

	// MINOR-4: delta_resumed open carrying attaching:true over cachedCold:true sets attaching:true.
	resetHarness();
	writePaint(SESSION, {
		transcript: makePaintedTranscript(["e1"]),
		cachedFrontend: makeFrontend({ epoch: "cold-ep", sequence: 10 }),
		streamEpoch: "bridge-1",
		lastSeq: 20,
		cachedCold: true,
	});
	const coldResumed = mountStream();
	deliver(
		openFrame(20, {
			gap: false,
			deltaResumed: true,
			attaching: true,
			epoch: "bridge-1",
		}),
	);
	await pump();
	assert.equal(coldResumed.latest().cold, true);
	assert.equal(coldResumed.latest().attaching, true);
	coldResumed.runtime.unmount();
	// Leaving while still attaching disqualifies deltaResume.
	assert.equal(canDeltaResumePaint(readPaint(SESSION)), false);
});

test("m2: useCanonicalSessionStream defaults inlineUiProviderLogin false (read-only opt-out), forwards it on reads, and reopens on capability flip", async (t) => {
	resetHarness();
	let streamOptions = { inlineUi: true };
	const runtime = makeRuntime();
	let view;
	runtime.render = () => {
		view = useCanonicalSessionStream(
			SESSION,
			true,
			true,
			SESSION,
			streamOptions,
		);
		return view;
	};
	runtime.rerender();
	t.after(() => runtime.unmount());

	// Omitted option fails closed to false so read-only panes never request provider login overlays.
	assert.equal(subscriptions.length, 1);
	assert.equal(subscriptions[0].args.inlineUi, true);
	assert.equal(subscriptions[0].args.inlineUiProviderLogin, false);

	deliver(openFrame(2));
	deliver(
		snapshotFrame(2, {
			entries: [makeDurableEntry("e1", "First")],
			hasMore: true,
		}),
	);
	await pump();
	await view.loadOlder();
	assert.equal(historyRequests.at(-1).inlineUi, true);
	assert.equal(historyRequests.at(-1).inlineUiProviderLogin, false);

	// Capability flip false -> true reopens the subscription with inlineUiProviderLogin: true.
	streamOptions = { inlineUi: true, inlineUiProviderLogin: true };
	runtime.rerender();
	assert.equal(
		subscriptions.length,
		2,
		"flipping inlineUiProviderLogin must reopen the stream with the fresh declaration",
	);
	assert.equal(subscriptions[1].args.inlineUi, true);
	assert.equal(subscriptions[1].args.inlineUiProviderLogin, true);

	deliver(openFrame(2));
	deliver(
		snapshotFrame(2, {
			entries: [makeDurableEntry("e2", "Second")],
			hasMore: true,
		}),
	);
	await pump();
	await view.loadOlder();
	assert.equal(historyRequests.at(-1).inlineUiProviderLogin, true);

	// Revocation true -> false reopens back to false.
	streamOptions = { inlineUi: true, inlineUiProviderLogin: false };
	runtime.rerender();
	assert.equal(subscriptions.length, 3);
	assert.equal(subscriptions[2].args.inlineUiProviderLogin, false);
});

test("a hydrated conversation's later tool-call sync never re-opens the cached-paint caption window", async (t) => {
	// Operator report, 2026-12-27: the "Checking for new messages…" caption
	// returned in a conversation already loaded and in view after a later
	// tool-call update, stood ~8 s, went away, then showed again. The caption
	// reads the transcript's `stale` (this window's cached paint, cleared in the
	// snapshot's own commit); the handle's `syncingLatest` is the wider fact
	// that also covers a reconnect, a cold attach and a tail-repair walk - the
	// door the caption used to read through.
	const mountHydrated = async () => {
		resetHarness();
		writePaint(SESSION, {
			transcript: makePaintedTranscript(["e1"]),
			cachedFrontend: makeFrontend(),
		});
		const mounted = mountStream();
		// First entry: cached rows, snapshot owed - the caption's window is open.
		assert.equal(mounted.latest().stale, true);
		assert.equal(mounted.latest().syncingLatest, true);
		deliver(openFrame(1, { gap: false }));
		deliver(snapshotFrame(2, { entries: [makeDurableEntry("e1", "hello")] }));
		await pump();
		assert.equal(mounted.latest().status, "live");
		assert.equal(mounted.latest().hydrated, true);
		assert.equal(
			mounted.latest().stale,
			false,
			"the authoritative snapshot closes the cached-paint window",
		);
		assert.equal(mounted.latest().syncingLatest, false);
		return mounted;
	};

	// Later, in the loaded conversation: a tool execution ends without a label,
	// so the label-settle walk runs. It is not newest-edge work, so the handle's
	// `syncingLatest` stays false and the cached-paint window stays shut.
	const labelWalk = await mountHydrated();
	t.after(() => labelWalk.runtime.unmount());
	let finishLabel;
	historyResponder = () =>
		new Promise((resolve) => {
			finishLabel = resolve;
		});
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "event",
		payload: {
			type: "tool_execution_end",
			tool_call_id: "call-unlabelled",
			tool_name: "bash",
			result: { content: [{ type: "text", text: "Result" }] },
		},
	});
	await pump();
	assert.ok(finishLabel, "the unlabelled call owes a label-settle walk");
	assert.equal(labelWalk.latest().historyReadPending, true);
	assert.equal(
		labelWalk.latest().syncingLatest,
		false,
		"a label-settle walk is not newest-edge work and must not raise syncingLatest",
	);
	assert.equal(labelWalk.latest().stale, false);
	finishLabel({ entries: [], has_more: false, cursor_missing: false });
	await pump();
	labelWalk.runtime.unmount();

	// A detached job settles and announces a cursor this pane has not painted,
	// so the tool-call update fires a tail-repair walk behind it. That walk IS
	// newest-edge work, and the handle reports it - but the cached-paint window
	// the caption reads stays shut.
	const jobUpdate = await mountHydrated();
	t.after(() => jobUpdate.runtime.unmount());
	let finishRead;
	historyResponder = () =>
		new Promise((resolve) => {
			finishRead = resolve;
		});
	deliver({
		session_id: SESSION,
		epoch: "bridge-1",
		seq: 3,
		type: "frontend.update",
		payload: {
			epoch: "owner-ep-1",
			sequence: 11,
			changes: {
				history_cursor: "e-job-result",
				jobs: [{ id: "job-1", status: "completed" }],
			},
			job_trajectory_appends: {},
			job_trajectory_replacements: [],
		},
	});
	await pump();
	assert.ok(finishRead, "the settled job owes a tail read");
	assert.equal(jobUpdate.latest().historyReadPending, true);
	assert.equal(
		jobUpdate.latest().syncingLatest,
		true,
		"the handle still reports the walk - the fact the caption used to read",
	);
	assert.equal(
		jobUpdate.latest().stale,
		false,
		"but the cached-paint window the caption reads stays shut",
	);
	finishRead({ entries: [], has_more: false, cursor_missing: false });
	await pump();
	assert.equal(jobUpdate.latest().stale, false);
	jobUpdate.runtime.unmount();

	// A transient stream drop in the same view is the other way the caption used
	// to come back: the handle says syncing (reconnecting) while `stale` stays
	// shut, so the cached-paint caption cannot state it again.
	const dropped = await mountHydrated();
	t.after(() => dropped.runtime.unmount());
	subscriptions.at(-1).onEvent({ kind: "error", detail: "stream ended" });
	await pump();
	assert.equal(dropped.latest().status, "reconnecting");
	assert.equal(dropped.latest().syncingLatest, true);
	assert.equal(dropped.latest().stale, false);
	dropped.runtime.unmount();
});
