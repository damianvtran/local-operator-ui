import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * THE SETTLE ITSELF, through the REAL hook (PR #2200 agent review round 1, R1).
 *
 * `queued-send-order.test.mjs` pins the reducer half of the fix: an
 * id-anchored page carries a spooled send to the owner's slot and instant.
 * This file drives the half that decides WHEN that page is read, which no
 * reducer test can reach: `useCanonicalSessionStream`'s `settleHeldEchoes`,
 * its run-ending trigger (`agent_end`, not every `turn_end`), its single-flight
 * and owed rerun across a session switch, the snapshot-time ask for a pane
 * that comes back to an idle owner, the per-id pass bound, and the "a page must
 * name the id" guard. Assertions are on transcript CONTENT and on the exact
 * number of `aroundId` reads the transport saw.
 *
 * Same harness as `reconnect-page-gap.test.mjs`: the shipped hook, reducer and
 * store; ONLY the transport (`desktop-api`), React's scheduler and the frame
 * clock are stand-ins. The instants are the reported session's own
 * (`727c04e9a051`): press 14:48, owner record 14:51:28.473, later message
 * 15:00:52; the rows are synthetic.
 */

// `zustand/middleware` reaches for localStorage at import time.
const storage = new Map();
globalThis.localStorage = {
	getItem: (key) => storage.get(key) ?? null,
	setItem: (key, value) => storage.set(key, value),
	removeItem: (key) => storage.delete(key),
};

/* ----------------------------------------------------------------- the clock */

let rafQueue = [];
let rafSeq = 0;
globalThis.requestAnimationFrame = (callback) => {
	rafQueue.push(callback);
	rafSeq += 1;
	return rafSeq;
};
globalThis.cancelAnimationFrame = () => {};
globalThis.window = {
	// The hook only ever CLEARS its hidden-window fallback; a real timer would
	// let a wall-clock flush race the assertions.
	setTimeout: () => 0,
	clearTimeout: () => {},
};

/* ------------------------------------------------------------- the transport */

const subscriptions = [];
const requests = [];

globalThis.__settleSubscribe = (args, onEvent) => {
	const entry = { args, onEvent, disposed: false };
	subscriptions.push(entry);
	return () => {
		entry.disposed = true;
	};
};
globalThis.__settleRequest = async (request) => {
	requests.push(request);
	if (request.op === "sessions.history")
		return globalThis.__settleHistory(request);
	return {};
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
export const useDebugValue = () => {};
export const createElement = () => ({});
export const Fragment = Symbol("fragment");
export default { useState, useEffect, useLayoutEffect, useInsertionEffect, useRef, useCallback, useMemo, useSyncExternalStore, useDebugValue, createElement, Fragment };`;

const TRANSPORT_RE = /local-operator\/desktop-api$/;
const REACT_RE = /^react$/;
const ANY_RE = /.*/;

const bundle = await build({
	stdin: {
		contents: `
			export { useCanonicalSessionStream, paintPendingSend, __resetPendingSends, __resetLabelGapBookkeeping, SETTLE_ECHO_MAX_PASSES } from "./src/renderer/src/shared/hooks/use-canonical-session";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { __resetPaintCache } from "./src/renderer/src/shared/store/paint-cache";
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
			name: "queued-send-settle-fixture",
			setup(builder) {
				builder.onResolve({ filter: TRANSPORT_RE }, () => ({
					path: "transport",
					namespace: "settle-fixture",
				}));
				builder.onLoad({ filter: ANY_RE, namespace: "settle-fixture" }, () => ({
					contents: `
						export class DesktopControlError extends Error {}
						export class UserFacingError extends Error {}
						export const userFacingMessage = (error) => String(error?.message ?? error);
						export const desktopResult = (request) => globalThis.__settleRequest(request);
						export const subscribeDesktopStream = (args, onEvent) => globalThis.__settleSubscribe(args, onEvent);
export const sendDesktopDiagnostics = () => {};`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
				builder.onResolve({ filter: REACT_RE }, () => ({
					path: "react",
					namespace: "settle-react",
				}));
				builder.onLoad({ filter: ANY_RE, namespace: "settle-react" }, () => ({
					contents: reactStandIn,
					loader: "js",
				}));
			},
		},
	],
});
/*
 * Imported from a file, never a `data:` URI, for the reason
 * `reconnect-page-gap.test.mjs` gives (a multi-MB module URL in every stack
 * frame). The name matches `.gitignore`'s `scripts/_*.bundle.mjs`.
 */
const bundlePath = new URL(
	`./_queued-send-settle-${process.pid}.bundle.mjs`,
	import.meta.url,
);
let hook;
try {
	await writeFile(bundlePath, bundle.outputFiles[0].text);
	hook = await import(bundlePath.href);
} finally {
	await unlink(bundlePath).catch(() => {});
}
const {
	useCanonicalSessionStream,
	paintPendingSend,
	__resetPendingSends,
	__resetLabelGapBookkeeping,
	__resetPaintCache,
	useCanonicalSessionsStore,
	SETTLE_ECHO_MAX_PASSES,
} = hook;

/* ------------------------------------------- the React stand-in (one cell per call) */

/** The cell-based stand-in `reconnect-page-gap.test.mjs` documents. */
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
		for (const cell of cells) cell.cleanup?.();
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

/* ------------------------------------------------------------------- the wire */

const SESSION_A = "aaaaaaaaaaaa";
const SESSION_B = "bbbbbbbbbbbb";

/** 2026-11-30 at the given UTC wall time, in milliseconds. */
const at = (h, m, s, ms = 0) => Date.UTC(2026, 10, 30, h, m, s, ms);
const SEND_ID = "e8ec1a08-af12-4b8a-b0fd-91fbce9478ea";
const LATER_ID = "a1b2c3d4-0000-4000-8000-000000001500";
const PRESS = at(14, 48, 0);
const DELIVERED = at(14, 51, 28, 473);

const row = (id, ms, role, text) => ({
	id,
	ts: ms / 1000,
	type: "message",
	payload: {
		kind: "message",
		role,
		content: [{ text }],
		...(role === "assistant" ? { stop_reason: "stop" } : {}),
	},
});
const PRE_SEND = [
	row("u-1440", at(14, 40, 0), "user", "an earlier question"),
	row("a-1441", at(14, 41, 12), "assistant", "the earlier answer"),
];
const SEND_ROW = row(SEND_ID, DELIVERED, "user", "status report, please");
const REPLY = row("a-1452", at(14, 52, 24), "assistant", "the status report");
const NEXT_TURN = [
	row("u-1459", at(14, 59, 17), "user", "a reply-to"),
	row("a-1500", at(15, 0, 9), "assistant", "its answer"),
	row(LATER_ID, at(15, 0, 52), "user", "why was this not in Prague?"),
];
/** The window the owner answers for `aroundId=SEND_ID` once it has the row. */
const ANCHORED = [PRE_SEND[1], SEND_ROW, REPLY, ...NEXT_TURN];
/**
 * What every other read answers: a window that holds the later rows but NOT
 * the send's own (the defect's precondition — the tail read that stopped short
 * of it).
 */
const SHORT = [...PRE_SEND, REPLY, ...NEXT_TURN];

let seq = 0;
const frameOf = (sessionId, type, payload) => ({
	session_id: sessionId,
	epoch: "bridge-epoch",
	seq: ++seq,
	type,
	payload,
});
const openFrame = (sessionId) =>
	frameOf(sessionId, "open", {
		subscription_id: `sub-${seq + 1}`,
		gap: true,
		watch_ttl_seconds: 45,
	});
const snapshotFrame = (
	sessionId,
	entries,
	{ streaming, hasMore = false, legacy = false },
) =>
	frameOf(sessionId, "snapshot", {
		frontend: {
			state_version: 1,
			epoch: "owner-epoch",
			sequence: seq + 1,
			live_cursor: entries.at(-1)?.id ?? null,
			snapshot: {
				epoch: "owner-epoch",
				sequence: seq + 1,
				cwd: "/tmp/probe",
				conversation_title: "Conversation",
				conversation_title_user_set: true,
				conversation_title_forked: false,
				goal: "",
				active_agent: "",
				active_team: "",
				selected_model: null,
				effective_model: null,
				streaming,
				generation: 4,
				pending_gate: null,
				history_cursor: entries.at(-1)?.id ?? null,
				live_events: [],
				queued_steering: [],
				jobs: [],
				todos: [],
				wakes: [],
				mcp_servers: [],
				model_catalogue: [],
				context_tokens: null,
				context_is_estimate: null,
				context_window: null,
				context_breakdown: null,
				cumulative_parent_cost: null,
				subagent_cost: null,
				cost_knowledge: "unknown",
				last_usage: null,
				attention: null,
			},
		},
		history: { entries, has_more: hasMore, cursor_missing: false },
		cold: false,
		...(legacy ? {} : { cold_reason: null }),
	});
const ending = (sessionId, type) => frameOf(sessionId, "event", { type });
const userStart = (sessionId, { id, payload }) =>
	frameOf(sessionId, "event", {
		type: "message_start",
		message: { id, ...payload },
	});

function deliver(frame) {
	const active = subscriptions.filter((entry) => !entry.disposed).at(-1);
	assert.ok(active, "no live subscription to deliver to");
	active.onEvent({ kind: "data", data: JSON.stringify(frame) });
}

const settle = async () => {
	for (let i = 0; i < 6; i++)
		await new Promise((resolve) => setImmediate(resolve));
};
/** Drain every scheduled flush, then let the async reads settle. */
async function pump() {
	for (let pass = 0; pass < 20 && rafQueue.length > 0; pass++) {
		const callbacks = rafQueue;
		rafQueue = [];
		for (const callback of callbacks) callback();
		await settle();
	}
	await settle();
}

/** The `sessions.history` reads anchored on an id, in order. */
const anchoredReads = (id) =>
	requests.filter(
		(request) =>
			request.op === "sessions.history" &&
			request.aroundId !== undefined &&
			(id === undefined || request.aroundId === id),
	);

/**
 * The scripted owner. `recorded` holds the ids whose durable row exists; an
 * anchored read for any other id gets the real backend's "cursor_missing"
 * answer (no entries). `park` makes anchored reads wait for the case to
 * release them.
 */
let owner;
function reset() {
	__resetPaintCache();
	__resetPendingSends();
	__resetLabelGapBookkeeping();
	subscriptions.length = 0;
	requests.length = 0;
	rafQueue = [];
	owner = {
		recorded: new Map(),
		park: false,
		parked: [],
		answer: undefined,
		tail: SHORT,
		tailHasMore: false,
	};
	globalThis.__settleHistory = (request) => {
		if (request.aroundId === undefined)
			return {
				entries: owner.tail,
				has_more: owner.tailHasMore,
				cursor_missing: false,
			};
		const respond = () => {
			if (owner.answer) return owner.answer(request);
			const entries = owner.recorded.get(request.aroundId);
			return entries
				? { entries, has_more: true, has_newer: false, cursor_missing: false }
				: { entries: [], has_more: false, cursor_missing: true };
		};
		if (!owner.park) return respond();
		return new Promise((resolve) =>
			owner.parked.push(() => resolve(respond())),
		);
	};
	useCanonicalSessionsStore.setState({
		activeSessionId: null,
		drafts: {},
		sessions: [],
	});
}

async function mount(sessionIdOf = () => SESSION_A) {
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(sessionIdOf(), true);
		return handle;
	};
	runtime.rerender();
	return {
		transcript: () => handle.transcript,
		status: () => handle.status,
		getReceipt: () => handle.getReceipt(),
		unmount: () => runtime.unmount(),
		row: (id) => handle.transcript.records.find((record) => record.id === id),
		users: () =>
			handle.transcript.records
				.filter((record) => record.kind === "user")
				.map((record) => record.id),
		rerender: () => runtime.rerender(),
	};
}

/** Open a session's stream with the pre-send exchange, owner as stated. */
async function open(sessionId, entries, streaming, hasMore = false) {
	deliver(openFrame(sessionId));
	deliver(snapshotFrame(sessionId, entries, { streaming, hasMore }));
	await pump();
}

function press(sessionId, id, submittedAt) {
	paintPendingSend(sessionId, { id, text: "typed", images: [], submittedAt });
}

/* --------------------------------------------------------------------- cases */

test("the reported sequence: one read per RUN ending, settled to the owner's slot and instant", async () => {
	reset();
	const pane = await mount();
	await open(SESSION_A, PRE_SEND, true);
	assert.equal(anchoredReads().length, 0, "a mount asks the owner nothing");

	// Pressed while the owner is busy: held, stamped with the press.
	press(SESSION_A, SEND_ID, PRESS);
	await pump();
	// The later rows land under the held echo (the reported state).
	await open(SESSION_A, SHORT, true);
	assert.deepEqual(pane.users(), ["u-1440", "u-1459", LATER_ID, SEND_ID]);
	// The echo is stamped by this machine's clock at the paint, never by the
	// owner: that stamp is the label the report saw.
	const paintStamp = pane.row(SEND_ID).ts;
	assert.notEqual(paintStamp, DELIVERED);
	assert.equal(
		anchoredReads().length,
		0,
		"a busy owner's snapshot asks nothing: its run ending will",
	);

	// The busy run's rounds end: a `turn_end` is not a run ending.
	deliver(ending(SESSION_A, "turn_end"));
	await pump();
	assert.equal(anchoredReads().length, 0, "a round ending reads nothing");

	// The busy run ends BEFORE the owner has recorded the send.
	deliver(ending(SESSION_A, "agent_end"));
	await pump();
	assert.equal(anchoredReads(SEND_ID).length, 1, "the run ending asks once");
	assert.equal(pane.row(SEND_ID).provisional, true, "no anchor: still held");
	assert.equal(pane.row(SEND_ID).ts, paintStamp);

	// The drain records it; its run's last round and the run end in one flush.
	owner.recorded.set(SEND_ID, ANCHORED);
	deliver(ending(SESSION_A, "turn_end"));
	deliver(ending(SESSION_A, "agent_end"));
	await pump();
	assert.equal(
		anchoredReads(SEND_ID).length,
		2,
		"one read for the run, not one per ending event",
	);
	assert.deepEqual(
		pane.users(),
		["u-1440", SEND_ID, "u-1459", LATER_ID],
		"delivery order: the 14:51 send above the 15:00 message",
	);
	const settled = pane.row(SEND_ID);
	assert.equal(settled.ts, DELIVERED, "labelled with the owner's 14:51:28");
	assert.equal(settled.provisional, undefined, "the hold ended by carriage");
	assert.equal(settled.local, undefined, "and the row is the owner's");
	for (const request of anchoredReads())
		assert.equal(request.sessionId, SESSION_A);

	// Nothing unsettled: a later run ending reads nothing.
	deliver(ending(SESSION_A, "agent_end"));
	await pump();
	assert.equal(anchoredReads().length, 2, "a settled pane asks nothing");
});

test("a session switch mid-read drops the late answer, and the new pane's ending is not lost", async () => {
	reset();
	let sessionId = SESSION_A;
	const pane = await mount(() => sessionId);
	await open(SESSION_A, PRE_SEND, true);
	press(SESSION_A, SEND_ID, PRESS);
	await pump();

	// A's run ends; its read goes out and is still in flight...
	owner.park = true;
	deliver(ending(SESSION_A, "agent_end"));
	await pump();
	assert.equal(anchoredReads(SEND_ID).length, 1, "A's read is out");
	// ...and a second ending owes A a rerun while it is.
	deliver(ending(SESSION_A, "agent_end"));
	await pump();
	assert.equal(anchoredReads().length, 1, "single-flight: no second read yet");

	// The user leaves for B, where a send of their own is held.
	sessionId = SESSION_B;
	pane.rerender();
	await pump();
	const B_FIRST = [
		row("b-u1", at(16, 0, 0), "user", "another conversation"),
		row("b-a1", at(16, 0, 30), "assistant", "its answer"),
	];
	const B_SEND = "b5b5b5b5-0000-4000-8000-000000000001";
	await open(SESSION_B, B_FIRST, true);
	press(SESSION_B, B_SEND, at(16, 1, 0));
	await pump();
	owner.park = false;
	owner.recorded.set(B_SEND, [
		...B_FIRST,
		row(B_SEND, at(16, 1, 2), "user", "typed"),
	]);
	// B's run ends while A's read is STILL parked: B's ending must read now.
	deliver(ending(SESSION_B, "agent_end"));
	await pump();
	assert.equal(
		anchoredReads(B_SEND).length,
		1,
		"the new conversation's ending is not swallowed by the old one's read",
	);
	assert.equal(anchoredReads(B_SEND)[0].sessionId, SESSION_B);
	assert.equal(pane.row(B_SEND).ts, at(16, 1, 2), "B's send settled");

	// Now A's parked read answers WITH the row: it is the old conversation's.
	owner.recorded.set(SEND_ID, ANCHORED);
	for (const release of owner.parked.splice(0)) release();
	await pump();
	assert.equal(
		pane.row(SEND_ID),
		undefined,
		"the late answer is not merged into the new pane",
	);
	assert.deepEqual(pane.users(), ["b-u1", B_SEND], "B's rows only, in order");
	assert.equal(
		anchoredReads().length,
		2,
		"and A's owed rerun is neither run for B nor run for A: one read each",
	);
	assert.ok(
		anchoredReads(SEND_ID).every((request) => request.sessionId === SESSION_A),
		"an id is only ever asked of its own session",
	);

	// A later ending on B reads nothing (no latched rerun, nothing unsettled).
	deliver(ending(SESSION_B, "agent_end"));
	await pump();
	assert.equal(anchoredReads().length, 2);
});

test("returning to a BUSY owner repairs a pinned opener beyond the loaded window", async (t) => {
	for (const pageInSnapshot of [true, false]) {
		await t.test(
			pageInSnapshot ? "snapshot tail" : "reconciled tail",
			async (t) => {
				reset();
				const opener = row(
					SEND_ID,
					at(15, 46, 0),
					"user",
					"the opening question",
				);
				const later = row(
					LATER_ID,
					at(20, 59, 0),
					"user",
					"a much later question",
				);
				const latest = row(
					"a-latest",
					at(21, 0, 0),
					"assistant",
					"the latest answer",
				);
				let now = opener.ts * 1000;
				t.mock.method(Date, "now", () => now);
				const pane = await mount();
				owner.tail = [];
				await open(SESSION_A, [], false);
				press(SESSION_A, SEND_ID, now);
				await pump();
				assert.deepEqual(
					pane.users(),
					[SEND_ID],
					"no older row can bound the opener",
				);
				assert.equal(pane.row(SEND_ID).ts, now);
				pane.unmount();

				// The opener became durable while away; the bounded history has moved past it.
				owner.recorded.set(SEND_ID, [opener]);
				owner.tail = [later, latest];
				owner.tailHasMore = true;
				now = at(21, 0, 2);
				const revisit = await mount();
				t.after(revisit.unmount);
				assert.equal(
					revisit.row(SEND_ID).ts,
					opener.ts * 1000,
					"retained paint",
				);
				const requestsBeforeReopen = requests.length;
				await open(
					SESSION_A,
					pageInSnapshot ? owner.tail : [],
					true,
					pageInSnapshot,
				);

				assert.deepEqual(
					revisit.transcript().records.map(({ id }) => id),
					[SEND_ID, LATER_ID, latest.id],
					"the latest answer, not the 3:46 opener, belongs at the tail while busy",
				);
				assert.equal(revisit.row(SEND_ID).ts, opener.ts * 1000);
				assert.equal(revisit.row(SEND_ID).provisional, undefined);
				const reads = requests.slice(requestsBeforeReopen);
				assert.equal(
					reads.filter(({ aroundId }) => !aroundId).length,
					pageInSnapshot ? 0 : 1,
				);
				assert.deepEqual(
					reads
						.filter(({ aroundId }) => aroundId)
						.map(({ aroundId, limit }) => [aroundId, limit]),
					[[SEND_ID, 12]],
					"only the stale opener needs one bounded owner read",
				);
				assert.equal(revisit.transcript().oldestId, LATER_ID);
				assert.equal(
					revisit.transcript().hasMore,
					true,
					"earlier history stays pageable",
				);
				const queued = "still-queued";
				press(SESSION_A, queued, now);
				await open(SESSION_A, owner.tail, true, true);
				assert.equal(revisit.transcript().records.at(-1).id, queued);
				assert.equal(revisit.row(queued).local, true);
				assert.equal(
					anchoredReads(queued).length,
					0,
					"a fresh queued send costs no probe",
				);
			},
		);
	}
});

test("a busy reopen lets its tail walk carry the echo or seal before probing", async (t) => {
	for (const scenario of ["modern", "legacy", "outside the walk", "no echo"]) {
		await t.test(scenario, async (t) => {
			reset();
			let now = PRESS;
			t.mock.method(Date, "now", () => now);
			const pane = await mount();
			await open(SESSION_A, PRE_SEND, true);
			const hasEcho = scenario !== "no echo";
			if (hasEcho) press(SESSION_A, SEND_ID, PRESS);
			await pump();
			pane.unmount();

			const beyondWalk = scenario === "outside the walk";
			const newer =
				beyondWalk || !hasEcho
					? Array.from({ length: beyondWalk ? 900 : 200 }, (_, i) =>
							row(`newer-${i}`, at(16, 0, i), "assistant", "durable tail"),
						)
					: NEXT_TURN;
			const journal = [...PRE_SEND, ...(hasEcho ? [SEND_ROW] : []), ...newer];
			owner.recorded.set(SEND_ID, [SEND_ROW]);
			const respond = globalThis.__settleHistory;
			let release;
			globalThis.__settleHistory = (request) => {
				if (request.aroundId) return respond(request);
				const { beforeId, limit } = request;
				const end = beforeId
					? journal.findIndex(({ id }) => id === beforeId)
					: journal.length;
				assert.ok(end > 0);
				const start = Math.max(0, end - limit);
				const result = {
					entries: journal.slice(start, end),
					has_more: start > 0,
					cursor_missing: false,
				};
				if (beforeId) return result;
				return new Promise((resolve) => {
					release = () => resolve(result);
				});
			};
			now = at(21, 0, 2);
			const revisit = await mount();
			t.after(revisit.unmount);
			const start = requests.length;
			deliver(openFrame(SESSION_A));
			const snapshot = snapshotFrame(
				SESSION_A,
				beyondWalk ? newer.slice(-100) : newer,
				{
					streaming: true,
					hasMore: true,
					legacy: scenario === "legacy",
				},
			);
			deliver(snapshot);
			await pump();
			assert.equal(typeof release, "function", "the already-owed walk started");
			const whileParked = requests.slice(start).map(({ aroundId }) => aroundId);
			release();
			await pump();

			assert.deepEqual(
				whileParked,
				[undefined],
				"no competing probe while the tail is parked",
			);
			const reads = requests.slice(start);
			assert.deepEqual(
				reads.map(({ aroundId }) => aroundId),
				beyondWalk
					? [undefined, undefined, undefined, undefined, undefined, SEND_ID]
					: !hasEcho
						? [undefined, undefined, undefined] // Three ordinary pages cover the 202 disjoint rows.
						: [undefined],
				"only an echo beyond the walk needs an anchor",
			);
			assert.equal(revisit.transcript().records.at(-1).id, newer.at(-1).id);
			if (hasEcho) {
				assert.equal(revisit.row(SEND_ID).ts, DELIVERED);
				assert.equal(revisit.row(SEND_ID).provisional, undefined);
			}
			if (beyondWalk) {
				assert.equal(
					revisit.transcript().records[0].id,
					SEND_ID,
					"the seal did not remove the opener",
				);
				assert.equal(revisit.transcript().oldestId, "newer-400");
				assert.equal(
					revisit.transcript().hasMore,
					true,
					"paging still enters the gap",
				);
				assert.equal(reads.at(-1).limit, 12);
			}
		});
	}
});

test("verified resume paints at open and gives replay first right to the echo", async (t) => {
	for (const mode of [
		"split",
		"batched",
		"needs anchor",
		"empty",
		"filtered cutoff",
	]) {
		await t.test(mode, async (t) => {
			reset();
			const pane = await mount();
			owner.tail = [];
			await open(SESSION_A, [], false);
			press(SESSION_A, SEND_ID, PRESS);
			deliver(userStart(SESSION_A, SEND_ROW));
			await pump();
			assert.equal(pane.row(SEND_ID).provisional, true);
			assert.equal(
				pane.row(SEND_ID).local,
				undefined,
				"owner acknowledged delivery",
			);
			const cursor = seq;
			pane.unmount();

			owner.recorded.set(SEND_ID, [SEND_ROW]);
			const revisit = await mount();
			t.after(revisit.unmount);
			const subscription = subscriptions.at(-1);
			assert.equal(subscription.args.deltaResume, true);
			assert.equal(subscription.args.afterSeq, cursor);
			assert.equal(
				revisit.row(SEND_ID).provisional,
				true,
				"instant cached paint",
			);
			const start = requests.length;
			const carriesEcho = mode === "batched" || mode === "split";
			const resume = openFrame(SESSION_A);
			const replay = frameOf(SESSION_A, "event", {
				type: "history_delta",
				reset: carriesEcho,
				messages: [...(carriesEcho ? [SEND_ROW] : []), REPLY, ...NEXT_TURN].map(
					({ id, payload }) => ({ id, ...payload }),
				),
			});
			const cutoff =
				mode === "empty"
					? cursor
					: replay.seq + (mode === "filtered cutoff" ? 1 : 0);
			deliver({
				...resume,
				seq: cutoff,
				payload: { ...resume.payload, gap: false, delta_resumed: true },
			});
			if (mode !== "batched") {
				await pump();
				assert.equal(
					revisit.status(),
					"live",
					"open promotes cached paint before replay",
				);
				assert.equal(revisit.getReceipt().seq, cursor);
				assert.equal(
					anchoredReads().length,
					mode === "empty" ? 1 : 0,
					"only a zero-length replay can probe from open alone",
				);
			}
			if (mode !== "empty") {
				deliver(replay);
				await pump();
				if (mode === "filtered cutoff") {
					assert.equal(
						anchoredReads().length,
						0,
						"the cutoff has not been received",
					);
					// A filtered last receipt is not sent. The ordered heartbeat
					// is cursorless and must not advance the applied mark.
					deliver({ type: "heartbeat", session_id: SESSION_A });
					await pump();
				}
				assert.equal(revisit.getReceipt().seq, replay.seq);
				assert.equal(revisit.transcript().records.at(-1).id, LATER_ID);
				assert.deepEqual(revisit.users(), [SEND_ID, "u-1459", LATER_ID]);
			}
			if (!carriesEcho) assert.equal(revisit.row(SEND_ID).ts, DELIVERED);
			assert.equal(revisit.row(SEND_ID).provisional, undefined);
			assert.deepEqual(
				requests.slice(start).map(({ aroundId, limit }) => [aroundId, limit]),
				carriesEcho ? [] : [[SEND_ID, 12]],
				"no ordinary history read on resume",
			);
		});
	}
});

test("a replayed user start cannot move a durable opener to the tail", async (t) => {
	reset();
	const pane = await mount();
	t.after(pane.unmount);
	await open(SESSION_A, [SEND_ROW, ...NEXT_TURN], true);
	const before = pane.transcript().records.map(({ id, ts }) => [id, ts]);
	assert.equal(before[0][1], DELIVERED);
	const requestCount = requests.length;

	deliver(openFrame(SESSION_A));
	deliver(userStart(SESSION_A, SEND_ROW));
	await pump();
	// The next bounded merge re-sorts without carrying the opener again.
	deliver(
		snapshotFrame(SESSION_A, [...NEXT_TURN, REPLY], {
			streaming: true,
			hasMore: true,
		}),
	);
	await pump();
	assert.deepEqual(
		pane.transcript().records.map(({ id, ts }) => [id, ts]),
		[before[0], [REPLY.id, REPLY.ts * 1000], ...before.slice(1)],
		"a receipt is not a new journal timestamp, including when a later page re-sorts",
	);
	assert.equal(
		requests.length,
		requestCount,
		"no history read for durable replay",
	);
});

test("coming back to an IDLE owner asks once after the page, only when an echo is unsettled", async () => {
	reset();
	let sessionId = SESSION_A;
	const pane = await mount(() => sessionId);
	await open(SESSION_A, PRE_SEND, true);
	press(SESSION_A, SEND_ID, PRESS);
	await pump();

	// Away while the queued send is drained and answered; no ending reaches A.
	sessionId = SESSION_B;
	pane.rerender();
	await pump();
	await open(SESSION_B, [row("b-u1", at(16, 0, 0), "user", "b")], false);
	assert.equal(
		anchoredReads().length,
		0,
		"an idle snapshot with nothing unsettled reads nothing",
	);
	owner.recorded.set(SEND_ID, ANCHORED);

	// Back on A: the owner is idle and the page stops short of the send.
	sessionId = SESSION_A;
	pane.rerender();
	await pump();
	await open(SESSION_A, SHORT, false);
	assert.equal(anchoredReads(SEND_ID).length, 1, "exactly one read");
	assert.deepEqual(pane.users(), ["u-1440", SEND_ID, "u-1459", LATER_ID]);
	assert.equal(pane.row(SEND_ID).ts, DELIVERED);
	assert.equal(pane.row(SEND_ID).local, undefined);

	// And a reconnect snapshot with nothing left unsettled costs nothing.
	await open(SESSION_A, SHORT, false);
	assert.equal(anchoredReads().length, 1);
});

test("a never-recorded echo is asked about a bounded number of times; a proven-undelivered one never", async () => {
	reset();
	const pane = await mount();
	await open(SESSION_A, PRE_SEND, true);
	const NEVER = "c9c9c9c9-2222-4222-8222-222222222222";
	const UNDELIVERED = "d1d1d1d1-3333-4333-8333-333333333333";
	press(SESSION_A, NEVER, at(15, 6, 0));
	press(SESSION_A, UNDELIVERED, at(15, 7, 0));
	await pump();
	// The store's record of a send a server answer proved did not land.
	useCanonicalSessionsStore.setState({
		drafts: {
			[`send:${SESSION_A}`]: {
				sessionId: SESSION_A,
				undelivered: { recordId: UNDELIVERED, text: "typed", attachments: [] },
			},
		},
	});
	for (let i = 0; i < SETTLE_ECHO_MAX_PASSES + 5; i++) {
		deliver(ending(SESSION_A, "agent_end"));
		await pump();
	}
	assert.equal(
		anchoredReads(NEVER).length,
		SETTLE_ECHO_MAX_PASSES,
		"one read per run ending, then the pane stops asking",
	);
	assert.equal(anchoredReads(UNDELIVERED).length, 0, "proven undelivered");
	assert.equal(pane.row(NEVER).local, true, "the row itself is untouched");
});

test("an in-flight anchor cannot replace an echo already carried by a newer page", async (t) => {
	reset();
	const pane = await mount();
	t.after(pane.unmount);
	await open(SESSION_A, PRE_SEND, true);
	press(SESSION_A, SEND_ID, PRESS);
	owner.park = true;
	deliver(ending(SESSION_A, "agent_end"));
	await pump();
	assert.equal(anchoredReads(SEND_ID).length, 1);

	await open(SESSION_A, [...PRE_SEND, SEND_ROW, REPLY], true);
	assert.equal(pane.row(SEND_ID).ts, DELIVERED);
	owner.recorded.set(SEND_ID, [row(SEND_ID, PRESS, "user", "older result")]);
	for (const release of owner.parked.splice(0)) release();
	await pump();
	assert.equal(pane.row(SEND_ID).ts, DELIVERED);
	assert.equal(pane.row(SEND_ID).text, "status report, please");
	assert.equal(pane.transcript().records.at(-1).id, REPLY.id);
});

test("refused anchor windows never paint and the early read does not spend run-end retries", async (t) => {
	for (const [label, answer] of [
		["no result", undefined],
		["cursor missing", { entries: [SEND_ROW, REPLY], cursor_missing: true }],
		[
			"not an owner user message",
			{
				entries: [row(SEND_ID, DELIVERED, "assistant", "wrong role"), REPLY],
				cursor_missing: false,
			},
		],
	]) {
		await t.test(label, async (t) => {
			reset();
			t.mock.method(Date, "now", () => PRESS);
			const pane = await mount();
			t.after(pane.unmount);
			owner.tail = [];
			await open(SESSION_A, [], false);
			press(SESSION_A, SEND_ID, PRESS);
			owner.answer = () => answer;
			await open(SESSION_A, NEXT_TURN, true, true);
			await open(SESSION_A, NEXT_TURN, true, true);
			assert.equal(anchoredReads(SEND_ID).length, 1, "one early attempt");
			const unchanged = () => {
				assert.equal(pane.row(SEND_ID).kind, "user");
				assert.equal(pane.row(SEND_ID).local, true);
				assert.equal(pane.row(SEND_ID).ts, PRESS);
				assert.equal(
					pane.row(REPLY.id),
					undefined,
					"refused page cannot paint its neighbors",
				);
			};
			unchanged();
			for (let pass = 1; pass < SETTLE_ECHO_MAX_PASSES; pass++) {
				deliver(ending(SESSION_A, "agent_end"));
				await pump();
			}
			unchanged();
			owner.answer = undefined;
			owner.recorded.set(SEND_ID, ANCHORED);
			deliver(ending(SESSION_A, "agent_end"));
			await pump();
			assert.equal(anchoredReads(SEND_ID).length, 1 + SETTLE_ECHO_MAX_PASSES);
			assert.equal(pane.row(SEND_ID).ts, DELIVERED);
		});
	}
});

test("an id a previous window already carried is not read again in the same pass", async () => {
	reset();
	const pane = await mount();
	await open(SESSION_A, PRE_SEND, true);
	const SECOND = "f2f2f2f2-4444-4444-8444-444444444444";
	press(SESSION_A, SEND_ID, PRESS);
	press(SESSION_A, SECOND, at(14, 49, 0));
	await pump();
	// Both queued sends are durable, and the window around the first holds both.
	const both = [
		...PRE_SEND,
		SEND_ROW,
		row(SECOND, at(14, 51, 30), "user", "typed"),
	];
	owner.recorded.set(SEND_ID, both);
	owner.recorded.set(SECOND, both);
	deliver(ending(SESSION_A, "agent_end"));
	await pump();
	assert.equal(anchoredReads().length, 1, "one window settled both");
	assert.equal(pane.row(SECOND).local, undefined);
	assert.deepEqual(pane.users(), ["u-1440", SEND_ID, SECOND]);
});
