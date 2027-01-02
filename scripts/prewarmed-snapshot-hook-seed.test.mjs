import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE PREWARMED-SNAPSHOT SEED - THE HOOK (C cases).
 *
 * Split from `prewarmed-snapshot-seed.test.mjs` so each file holds ONE esbuild
 * bundle: the hook bundle alone is ~27 MB of module text and two bundles in one
 * node process exceeded the per-command memory budget on the shared host.
 *
 * What these cases pin: the hook mounts with the prewarmed snapshot's state in
 * its FIRST commit (frontend, rows, hydrated, receipt cursor, status live); the
 * covered replay snapshot does NOT setState again (no second commit / fold); a
 * snapshot the seed does NOT cover (ahead in the same epoch, or another stream
 * epoch) is still applied; and a peek whose negotiation or cursor does not match
 * the pane is refused (today's path).
 */

const SESSION = "aabbccddeeff";

const ALIASES = {
	"@shared": "./src/renderer/src/shared",
	"@shared/i18n": "./src/i18n",
	"@features": "./src/renderer/src/features",
};
const DEFINE = { "import.meta.env": "{}", "import.meta.env.DEV": "false" };

const IDLE_NEGOTIATION = {
	inlineUi: false,
	inlineUiProviderLogin: false,
	openFrame: false,
	journalOrder: false,
	peerJournalSource: false,
	condensed: false,
	displayMode: "by-turn",
	hideCrossSession: false,
};

function makeFrontend(overrides = {}) {
	return {
		state_version: 1,
		session_id: SESSION,
		epoch: "owner-ep-1",
		sequence: 10,
		cwd: "/repo/work",
		conversation_title: "Prewarmed",
		conversation_title_user_set: false,
		conversation_title_forked: false,
		goal: "",
		active_agent: "coder",
		active_team: "",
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
		payload: { id, role: "user", content: text },
	};
}

function openFrame(seq, { gap = false, epoch = "bridge-1" } = {}) {
	return {
		session_id: SESSION,
		epoch,
		seq,
		type: "open",
		payload: {
			subscription_id: `sub-${seq}`,
			gap,
			watch_ttl_seconds: 45,
		},
	};
}

function eventFrame(seq, epoch = "bridge-1") {
	return {
		session_id: SESSION,
		epoch,
		seq,
		type: "event",
		payload: { type: "message_update", message: { id: "m1" }, delta: "x" },
	};
}

function snapshotFrame(
	seq,
	{
		cold = false,
		attaching = false,
		cursorMissing = false,
		entries = [makeDurableEntry("e1", "hello")],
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
				cursor_missing: cursorMissing,
			},
			cold,
			cold_reason: null,
			attaching,
		},
	};
}

/* ------------------------------------------------------------------ */
/* C: the hook mounts from the seed and the covered replay is a no-op */
/* ------------------------------------------------------------------ */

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
globalThis.__psSubscribe = (args, onEvent) => {
	const entry = { args, onEvent, disposed: false };
	subscriptions.push(entry);
	return () => {
		entry.disposed = true;
	};
};
globalThis.__psDecision = null;
globalThis.__psRequest = async () => ({});

const reactStandIn = `const R = () => globalThis.__psReactRuntime;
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

const DESKTOP_API_RE = /local-operator\/desktop-api$/;
const REACT_SPEC_RE = /^react$/;

const hookBundle = await build({
	stdin: {
		contents: `
			export { useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { __resetPaintCache, writePaint, readPaint } from "./src/renderer/src/shared/store/paint-cache";
			export { registerPrewarmedSnapshotReader } from "./src/renderer/src/shared/api/local-operator/stream-prewarm-seam";
			export { openTrace } from "./src/renderer/src/features/chat/open-trace";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: ALIASES,
	define: DEFINE,
	plugins: [
		{
			name: "prewarmed-seed-fixture",
			setup(builder) {
				builder.onResolve({ filter: DESKTOP_API_RE }, () => ({
					path: "transport",
					namespace: "ps-fixture",
				}));
				builder.onLoad({ filter: /.*/, namespace: "ps-fixture" }, () => ({
					contents: `
						export class DesktopControlError extends Error {}
						export class UserFacingError extends Error {}
						export const DESKTOP_REFUSAL_PLACEHOLDER = "";
						export const userFacingMessage = (error) => String(error?.message ?? error);
						export const desktopResult = (request) => globalThis.__psRequest(request);
						export const subscribeDesktopStream = (args, onEvent, onDecision) => {
							if (globalThis.__psDecision) globalThis.__psDecision(args, onDecision);
							else onDecision?.("adopted");
							return globalThis.__psSubscribe(args, onEvent);
						};
						export const sendDesktopDiagnostics = () => {};
					`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
				builder.onResolve({ filter: REACT_SPEC_RE }, () => ({
					path: "react",
					namespace: "ps-react",
				}));
				builder.onLoad({ filter: /.*/, namespace: "ps-react" }, () => ({
					contents: reactStandIn,
					loader: "js",
				}));
			},
		},
	],
});

const {
	useCanonicalSessionStream,
	useCanonicalSessionsStore,
	__resetPaintCache,
	registerPrewarmedSnapshotReader,
	openTrace,
} = await import(
	`data:text/javascript;base64,${Buffer.from(hookBundle.outputFiles[0].text).toString("base64")}`
);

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
	globalThis.__psReactRuntime = {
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
	registerPrewarmedSnapshotReader(null);
	subscriptions.length = 0;
	rafQueue = [];
	activeTimers.clear();
	globalThis.__psDecision = null;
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

function peekOf(frame) {
	return {
		data: JSON.stringify(frame),
		negotiation: { ...IDLE_NEGOTIATION },
	};
}

test("C1 the hook mounts from the prewarmed snapshot in its first commit", () => {
	resetHarness();
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello"), makeDurableEntry("e2", "world")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(frame));
	const { runtime, views, latest } = mountStream();
	const initial = latest();
	assert.equal(initial.status, "live");
	assert.equal(initial.frontend?.session_id, SESSION);
	assert.equal(initial.stale, false);
	assert.equal(initial.hydrated, true);
	assert.equal(initial.verifiedSessionId, SESSION);
	assert.deepEqual(initial.receipt, { epoch: "bridge-1", seq: 12 });
	assert.deepEqual(initial.history, frame.payload.history);
	assert.ok(initial.transcript.records.some((r) => r.id === "e1"));
	assert.ok(initial.transcript.records.some((r) => r.id === "e2"));
	assert.equal(initial.cachedFrontend, null);
	// The FIRST commit itself is the seeded state (no reset effect wiped it back to
	// connecting/null and no second snapshot fold was needed to get here).
	assert.equal(views[0].status, "live");
	assert.equal(views[0].frontend?.session_id, SESSION);
	assert.equal(views[0].hydrated, true);
	runtime.unmount();
});

test("C2 the covered replay snapshot does not setState again (no second commit / fold)", async () => {
	resetHarness();
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello"), makeDurableEntry("e2", "world")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(frame));
	const { runtime, views, latest } = mountStream();
	const seededFrontend = latest().frontend;
	const seededTranscript = latest().transcript;

	deliver(openFrame(12));
	await pump();
	// The open frame still lands its cheap subscription-id write.
	assert.ok(latest().subscriptionId);
	assert.equal(latest().frontend, seededFrontend);
	assert.equal(latest().transcript, seededTranscript);
	const rendersAfterOpen = views.length;

	deliver(frame);
	await pump();
	assert.equal(
		views.length,
		rendersAfterOpen,
		"the covered snapshot must not trigger a second setState",
	);
	const settled = latest();
	assert.equal(settled.frontend, seededFrontend);
	assert.equal(settled.transcript, seededTranscript);
	assert.equal(settled.status, "live");
	assert.equal(settled.hydrated, true);
	runtime.unmount();
});

test("C3 a snapshot the seed does not cover (ahead in the same epoch) is still applied", async () => {
	resetHarness();
	const seedFrame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(seedFrame));
	const { runtime, latest } = mountStream();
	const seededFrontend = latest().frontend;
	deliver(openFrame(12));
	await pump();

	deliver(
		snapshotFrame(14, {
			entries: [
				makeDurableEntry("e1", "hello"),
				makeDurableEntry("e3", "arrived later"),
			],
			frontendOverrides: { sequence: 11, epoch: "owner-ep-2" },
		}),
	);
	await pump();
	const settled = latest();
	assert.notEqual(settled.frontend, seededFrontend);
	assert.equal(settled.frontend?.epoch, "owner-ep-2");
	assert.ok(settled.transcript.records.some((r) => r.id === "e3"));
	runtime.unmount();
});

test("C4 a snapshot from another stream epoch is still applied over the seed", async () => {
	resetHarness();
	const seedFrame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(seedFrame));
	const { runtime, latest } = mountStream();
	const seededFrontend = latest().frontend;
	deliver(openFrame(12));
	await pump();

	deliver(
		snapshotFrame(3, {
			epoch: "bridge-2",
			entries: [
				makeDurableEntry("e1", "hello"),
				makeDurableEntry("e4", "rebuilt owner"),
			],
			frontendOverrides: { sequence: 12, conversation_title: "Rebuilt" },
		}),
	);
	await pump();
	const settled = latest();
	assert.notEqual(settled.frontend, seededFrontend);
	assert.equal(settled.frontend?.conversation_title, "Rebuilt");
	assert.ok(settled.transcript.records.some((r) => r.id === "e4"));
	runtime.unmount();
});

test("C5 a peek whose negotiation or cursor does not match the pane is refused", () => {
	resetHarness();
	const frame = snapshotFrame(12);
	// A prewarm that asked with openFrame (not this pane's negotiation).
	registerPrewarmedSnapshotReader(() => ({
		data: JSON.stringify(frame),
		negotiation: { ...IDLE_NEGOTIATION, openFrame: true },
	}));
	const first = mountStream();
	assert.equal(first.latest().frontend, null);
	assert.equal(first.latest().status, "connecting");
	first.runtime.unmount();

	resetHarness();
	// A prewarm opened with a cursor the paint cache does not hold.
	registerPrewarmedSnapshotReader(() => ({
		...peekOf(frame),
		epoch: "cached-ep",
		afterSeq: 3,
	}));
	const second = mountStream();
	assert.equal(second.latest().frontend, null);
	assert.equal(second.latest().status, "connecting");
	second.runtime.unmount();
});

test("C6 an adopted prewarm's open{gap:true} keeps the seeded state and its covered snapshot is a no-op", async () => {
	resetHarness();
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello"), makeDurableEntry("e2", "world")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(frame));
	const { runtime, views, latest } = mountStream();
	const seededFrontend = latest().frontend;
	const seededTranscript = latest().transcript;
	const seededHistory = latest().history;

	// A cursor-less prewarm answers open{gap:true}: the bridge has no earlier
	// epoch to match. The seeded view already holds the snapshot the replay ends
	// at, so the gap reset must not blank it (agent review round 1, BLOCKER 1).
	deliver(openFrame(12, { gap: true }));
	await pump();
	const afterOpen = latest();
	assert.equal(
		afterOpen.frontend,
		seededFrontend,
		"gap-open keeps the seeded frontend",
	);
	assert.equal(
		afterOpen.transcript,
		seededTranscript,
		"gap-open keeps the seeded rows",
	);
	assert.equal(afterOpen.history, seededHistory);
	assert.equal(afterOpen.status, "live");
	assert.equal(afterOpen.verifiedSessionId, SESSION);
	const rendersAfterOpen = views.length;

	deliver(frame);
	await pump();
	const settled = latest();
	assert.equal(
		views.length,
		rendersAfterOpen,
		"the covered snapshot after a gap-open must not setState again",
	);
	assert.equal(settled.frontend, seededFrontend);
	assert.equal(settled.transcript, seededTranscript);
	assert.equal(settled.status, "live");
	assert.equal(settled.verifiedSessionId, SESSION);
	runtime.unmount();
});

test("C7 a refused prewarm (decision requested) withdraws the seed so a gap:false snapshot still applies", async () => {
	resetHarness();
	const seedFrame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(seedFrame));
	globalThis.__psDecision = (_args, onDecision) => onDecision?.("requested");
	const { runtime, latest } = mountStream();
	// The seeded view mounted live, then the fresh connection was REFUSED: the
	// claim is withdrawn to held paint (frontend null, stale) while rows stay.
	const withdrawn = latest();
	assert.equal(withdrawn.frontend, null);
	assert.equal(withdrawn.heldFrontend?.session_id, SESSION);
	assert.equal(withdrawn.stale, true);
	assert.equal(withdrawn.status, "connecting");
	assert.equal(withdrawn.verifiedSessionId, null);
	assert.ok(withdrawn.transcript.records.some((r) => r.id === "e1"));
	assert.equal(globalThis.__psDecision !== null, true);
	globalThis.__psDecision = null;

	deliver(openFrame(13));
	await pump();
	deliver(
		snapshotFrame(13, {
			entries: [
				makeDurableEntry("e1", "hello"),
				makeDurableEntry("e9", "fresh from the owner"),
			],
		}),
	);
	await pump();
	const settled = latest();
	assert.equal(
		settled.frontend?.session_id,
		SESSION,
		"the fresh snapshot is applied",
	);
	assert.equal(settled.status, "live");
	assert.equal(settled.stale, false);
	assert.equal(settled.verifiedSessionId, SESSION);
	assert.ok(settled.transcript.records.some((r) => r.id === "e9"));
	runtime.unmount();
});

test("C8 a covered replay snapshot flushes in its delivery task, not on the next rAF", () => {
	resetHarness();
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello"), makeDurableEntry("e2", "world")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(frame));
	const { runtime, views, latest } = mountStream();
	const seededFrontend = latest().frontend;
	const seededTranscript = latest().transcript;
	const rendersBefore = views.length;

	// The prewarmed replay delivers `open` then the covered snapshot in one task.
	// No rAF is pumped: the covered batch must flush in that same task.
	deliver(openFrame(12));
	deliver(frame);

	assert.ok(
		latest().subscriptionId,
		"the open frame's batch flushed in the delivery task, without an rAF turn",
	);
	assert.equal(
		views.length,
		rendersBefore + 1,
		"only the open frame's subscription write commits; the covered snapshot folds nothing",
	);
	assert.equal(latest().frontend, seededFrontend);
	assert.equal(latest().transcript, seededTranscript);
	// The rAF the open frame armed (if any) has nothing left to flush.
	const afterDelivery = latest();
	return pump().then(() => {
		assert.equal(latest(), afterDelivery);
		assert.equal(views.length, rendersBefore + 1);
		runtime.unmount();
	});
});

test("C9 a pending delta keeps the rAF flush for the covered replay batch", async () => {
	resetHarness();
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(frame));
	const { runtime, latest } = mountStream();

	deliver(openFrame(12));
	// A state-bearing frame arrives before the covered snapshot: the batch must
	// not flush synchronously; it stays on the rAF path in arrival order.
	deliver(eventFrame(13));
	deliver(frame);
	assert.ok(
		!latest().subscriptionId,
		"a batch holding a delta still waits for the rAF flush",
	);
	await pump();
	assert.ok(latest().subscriptionId);
	runtime.unmount();
});

test("C10 the open trace marks the prewarm seed and the covered replay's delivery and flush", async () => {
	resetHarness();
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(frame));
	const lines = [];
	const warned = console.warn;
	console.warn = (line) => lines.push(String(line));
	let runtime;
	try {
		openTrace.begin(SESSION, "sidebar");
		({ runtime } = mountStream());
		deliver(openFrame(12));
		deliver(frame);
		// The trace ends through the public fail path, which logs its line.
		openTrace.fail(SESSION, "left");
	} finally {
		console.warn = warned;
	}
	const line = lines.find((l) => l.startsWith("[open-trace]"));
	assert.ok(line, "the trace line was logged");
	const f = Object.fromEntries(
		line
			.split(" ")
			.slice(1)
			.map((part) => part.split("=")),
	);
	assert.equal(f.seed, "1", "the connect marked the prewarm seed");
	assert.match(f.replay, /^\d+$/, "the covered replay's delivery is stamped");
	assert.match(f.flush, /^\d+$/, "its flush is stamped");
	assert.ok(
		Number(f.flush) - Number(f.replay) <= 1,
		"the covered replay flushed in its delivery task, not on a later rAF",
	);
	runtime.unmount();
});

test("C11 the snapshot stage stamps at the seed read, not at the later replay delivery", async () => {
	resetHarness();
	const frame = snapshotFrame(12, {
		entries: [makeDurableEntry("e1", "hello")],
	});
	registerPrewarmedSnapshotReader(() => peekOf(frame));
	const lines = [];
	const warned = console.warn;
	console.warn = (line) => lines.push(String(line));
	let runtime;
	try {
		openTrace.begin(SESSION, "sidebar");
		({ runtime } = mountStream());
		// A deliberate gap between the mount's seed read and the replay delivery:
		// the stage is stamped where the snapshot is parsed and in hand (the mount),
		// not where the covered replay happens to be delivered later.
		const until = performance.now() + 12;
		while (performance.now() < until) {
			// busy wait: the harness has no real timer turn here
		}
		deliver(openFrame(12));
		deliver(frame);
		openTrace.fail(SESSION, "left");
	} finally {
		console.warn = warned;
	}
	const line = lines.find((l) => l.startsWith("[open-trace]"));
	assert.ok(line, "the trace line was logged");
	const f = Object.fromEntries(
		line
			.split(" ")
			.slice(1)
			.map((part) => part.split("=")),
	);
	assert.match(f.snapshot, /^\d+$/, "the snapshot stage is stamped");
	assert.match(f.replay, /^\d+$/, "the replay delivery is stamped");
	assert.ok(
		Number(f.replay) - Number(f.snapshot) >= 10,
		`the snapshot stage stamped at the seed read (${f.snapshot}), not at the replay delivery (${f.replay})`,
	);
	runtime.unmount();
});
