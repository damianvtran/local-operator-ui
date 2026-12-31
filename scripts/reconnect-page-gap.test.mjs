import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * Rows written while the user is on another conversation do not load when they
 * switch back, whenever the re-subscribe snapshot's history page stops short of
 * the durable tail.
 *
 * WHY THIS FILE EXISTS. The reported repro is: a turn is in flight in
 * conversation A, the user steers it, switches to B, and switches back; every
 * row written after the steering message is absent, and only rows that arrive
 * after the return paint. The steering is not the cause - it is what REFRESHES
 * the backend's cached `history_cursor`, so the snapshot's page (which is read
 * `through_id=<that cursor>`) ends at the steer row while the rows after it are
 * already durable. A page like that is non-empty and reports
 * `cursor_missing: false`, which is exactly the shape the client treats as
 * complete (`use-canonical-session.ts`, the flush loop's `needsReconcile`).
 *
 * So this file drives the REAL hook through the real frame sequence:
 * `open` -> `snapshot` (short page + live seed) -> the store's steer admission
 * -> switch away -> switch back -> `open` -> `snapshot` (short page again).
 * Assertions are on transcript CONTENT (ids, order, no duplicates), never on a
 * helper's return value. React's scheduler, the transport and the clock are the
 * only substitutions; the reducer, the hook's flush loop and the store are the
 * shipped modules.
 *
 * The second case drops the steer entirely: a plain background turn produces
 * the same gap, which is what proves the steer incidental.
 *
 * A THIRD SHAPE SITS AT THE FOOT OF THIS FILE (#876): the reopen whose cached
 * block sits hours BEHIND a journal-tail page. The seam there is behind the
 * page rather than in front of it, the page itself is correct, and the cases
 * assert the reads the closure costs beside the rows it must produce — see
 * their own block comment.
 */

// `zustand/middleware` reaches for localStorage at import time.
const store = new Map();
globalThis.localStorage = {
	getItem: (key) => store.get(key) ?? null,
	setItem: (key, value) => store.set(key, value),
	removeItem: (key) => store.delete(key),
};

/* ----------------------------------------------------------------- the clock */

/*
 * Animation frames and the hidden-window fallback timer are the hook's two
 * flush triggers. Both are taken over so a flush happens when the test says so
 * and never on a wall clock: `pump()` drains what `deliver()` scheduled.
 */
globalThis.__gapTimers = [];
globalThis.__gapTimerCallbacks = [];
let rafQueue = [];
let rafSeq = 0;
let fallbackSeq = 0;
globalThis.requestAnimationFrame = (callback) => {
	rafQueue.push(callback);
	rafSeq += 1;
	return rafSeq;
};
globalThis.cancelAnimationFrame = () => {};
globalThis.window = {
	// The hook only ever CLEARS this fallback; scheduling it for real would let
	// a wall-clock flush race the assertions.
	setTimeout: (_callback, delay) => {
		fallbackSeq += 1;
		// Kept so a case can ask whether a retry was SCHEDULED (never fired).
		globalThis.__gapTimers.push(delay);
		globalThis.__gapTimerCallbacks.push(_callback);
		return fallbackSeq;
	},
	clearTimeout: () => {},
};

/* ------------------------------------------------------------- the transport */

const subscriptions = [];
const requests = [];

globalThis.__gapSubscribe = (args, onEvent) => {
	const entry = { args, onEvent, disposed: false };
	subscriptions.push(entry);
	return () => {
		entry.disposed = true;
	};
};
globalThis.__gapRequest = async (request) => {
	requests.push(request);
	if (request.op === "sessions.history") {
		// Addressable faults, by read INDEX: a case that is about a refused read
		// has to say WHICH one, because the pre-switch-back snapshot reconciles
		// too and a count-based fault would land on the wrong read.
		const index = globalThis.__gapHistoryReads++;
		if (globalThis.__gapHistoryFaults.includes(index))
			throw new Error("history unavailable");
		return globalThis.__gapTail(request);
	}
	if (request.op === "sessions.historySpan" && globalThis.__gapSpan)
		return globalThis.__gapSpan(request);
	if (request.op === "sessions.message")
		return {
			status: "admitted",
			command_id: request.requestId,
			duplicate: false,
		};
	// The journal-order repair's authoritative read. Answered only by a case that
	// scripts an owner (`globalThis.__gapGet`): a real owner answers it with a
	// snapshot frame, and a case about order needs that answer to commit, or the
	// repair loop never runs (PR #1436 QA round 1, Q5). Every other case keeps the
	// historical empty answer.
	if (request.op === "sessions.get" && globalThis.__gapGet)
		return globalThis.__gapGet(request);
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

const bundle = await build({
	stdin: {
		contents: `
			export { useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";
			export { admitChatDraft, useCanonicalSessionsStore, draftIdentityFor } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { EMPTY_TRANSCRIPT, appendPendingUser, applyEvent, applyHistoryPage, applyHistorySpan, sealDisjointBlock } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
			export { openFrameFacts } from "./src/renderer/src/features/chat/canonical/open-frame";
			export { paintPendingSend, resyncCanonicalSession } from "./src/renderer/src/shared/hooks/use-canonical-session";
			export { __resetPaintCache, readPaint, writePaint, __paintCacheStats } from "./src/renderer/src/shared/store/paint-cache";
			export { __resetPendingSends, __resetLabelGapBookkeeping } from "./src/renderer/src/shared/hooks/use-canonical-session";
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
			name: "reconnect-page-gap-fixture",
			setup(builder) {
				builder.onResolve({ filter: /local-operator\/desktop-api$/ }, () => ({
					path: "transport",
					namespace: "gap-fixture",
				}));
				builder.onLoad({ filter: /.*/, namespace: "gap-fixture" }, () => ({
					contents: `
						export class DesktopControlError extends Error {}
						export class UserFacingError extends Error {}
						export const userFacingMessage = (error) => String(error?.message ?? error);
						export const desktopResult = (request) => globalThis.__gapRequest(request);
						export const subscribeDesktopStream = (args, onEvent) => globalThis.__gapSubscribe(args, onEvent);
						export const sendDesktopDiagnostics = () => {};`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
				builder.onResolve({ filter: /^react$/ }, () => ({
					path: "react",
					namespace: "gap-react",
				}));
				builder.onLoad({ filter: /.*/, namespace: "gap-react" }, () => ({
					contents: reactStandIn,
					loader: "js",
				}));
			},
		},
	],
});
/*
 * Imported from a file, never a `data:` URI. A module's URL is what V8 prints
 * as the location of every stack frame inside it, so a ~7.6 MB bundle imported
 * as base64 turns each logged stack (the hook's `console.warn` of a refused
 * repair read, for one) into a 10 MB line: one case wrote about 80 MB and
 * failed
 * CI's `ci-log-guard` payload-line step (PR #1428 QA round 2, Q-1). This is a
 * fixture property, not product behaviour; a file URL keeps frames short. The
 * warning itself is left alone: this transport answers `sessions.get` only for
 * a case that scripts an owner (`__gapGet`), because an answer has to state
 * journal placement for every row, and only the order cases assert on that.
 *
 * The name matches `.gitignore`'s `scripts/_*.bundle.mjs`, so a killed run
 * cannot leave a committable bundle behind; the pid keeps two concurrent runs
 * from one checkout off each other's file. Unlinked as soon as the import
 * resolves: V8 holds the compiled module, so the file is not needed after.
 */
const bundlePath = new URL(
	`./_reconnect-page-gap-${process.pid}.bundle.mjs`,
	import.meta.url,
);
let hook;
try {
	await writeFile(bundlePath, bundle.outputFiles[0].text);
	hook = await import(bundlePath.href);
} finally {
	// Also cover a partial write: no failed import or failed write may leave a
	// generated bundle behind for a later run to mistake for its own.
	await unlink(bundlePath).catch(() => {});
}
const {
	useCanonicalSessionStream,
	admitChatDraft,
	useCanonicalSessionsStore,
	__resetPaintCache,
	readPaint,
	writePaint,
	__paintCacheStats,
	__resetPendingSends,
	__resetLabelGapBookkeeping,
	EMPTY_TRANSCRIPT,
	appendPendingUser,
	applyEvent,
	applyHistoryPage,
	sealDisjointBlock,
	paintPendingSend,
	resyncCanonicalSession,
	openFrameFacts,
} = hook;

const SESSION_A = "aaaaaaaaaaaa";
const SESSION_B = "bbbbbbbbbbbb";

/* ------------------------------------------- the React stand-in (one cell per call) */

/*
 * The same cell-based stand-in the composer cases in `echo-delivery.test.mjs`
 * use: one cell per hook call, a setter that re-renders, dep-gated effects, and
 * the value each closure sees. It models what the claims rest on. It does NOT
 * model React's scheduler, batching or commit timing - which is why nothing
 * here asserts on a FRAME, only on transcript state after a stated sequence.
 */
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

const row = (id, ts, payload) => ({ id, ts, type: "message", payload });

/** A durable user row, as the backend's `exclude_defaults` encoder writes one. */
const userRow = (id, ts, text) =>
	row(id, ts, {
		kind: "message",
		role: "user",
		content: [{ text }],
	});

/** A durable assistant row: prose, so it paints. */
const assistantRow = (id, ts, text) =>
	row(id, ts, {
		kind: "message",
		role: "assistant",
		content: [{ text }],
		stop_reason: "stop",
	});

/** A durable tool row: keyed by call id, not by entry id. */
const toolRow = (id, ts, callId, toolName, output) =>
	row(id, ts, {
		kind: "message",
		role: "tool",
		tool_call_id: callId,
		tool_name: toolName,
		content: [{ text: output }],
		provider_payload: { duration_s: 0.1 },
	});

const openFrame = (seq, gap) => ({
	session_id: SESSION_A,
	epoch: "bridge-epoch",
	seq,
	type: "open",
	payload: { subscription_id: `sub-${seq}`, gap, watch_ttl_seconds: 45 },
});

/**
 * A re-subscribe snapshot.
 *
 * `cursor` is the backend's CACHED `history_cursor` and the page is read
 * `through_id=<cursor>`, so `entries` always ends at the cursor row - the
 * semantics of `local_operator.session.transcript.read_transcript_page`, whose
 * `through_id` branch stops AT that entry. A cursor refreshed at the steer
 * drain therefore bounds the page at the steer row while later rows are already
 * durable.
 */
const snapshotFrame = (
	seq,
	{
		cursor,
		entries,
		liveEvents = [],
		streaming = true,
		coldReason,
		hasMore = true,
		cursorMissing = false,
		/**
		 * The open-frame fields an `open_frame=1` page carries
		 * (`docs/DESKTOP_API.md`, "The open frame"), spread onto the page verbatim.
		 * Named as the wire names them, so a case reads like the answer it stands
		 * in for rather than like a test fixture.
		 */
		openFrame,
	},
) => ({
	session_id: SESSION_A,
	epoch: "bridge-epoch",
	seq,
	type: "snapshot",
	payload: {
		frontend: {
			state_version: 1,
			epoch: "owner-epoch",
			sequence: seq,
			live_cursor: cursor,
			snapshot: {
				epoch: "owner-epoch",
				sequence: seq,
				cwd: "/tmp/probe",
				conversation_title: "Conversation A",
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
				history_cursor: cursor,
				live_events: liveEvents,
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
		history: {
			entries,
			has_more: hasMore,
			cursor_missing: cursorMissing,
			...openFrame,
		},
		cold: false,
		/*
		 * Absent unless a case names it: an older backend sends no token, and the
		 * cases above are about exactly that owner (a page cut at the cursor).
		 */
		...(coldReason === undefined ? {} : { cold_reason: coldReason }),
	},
});

/**
 * A transcript that answers the way the backend's reader does.
 *
 * The page semantics are the real reader's
 * (`local_operator.session.transcript.read_transcript_page`: a `through_id`
 * page ends AT that entry and its newest entry IS that id, `before_id` is
 * exclusive, and an unbounded read is the tail). Modelling them here rather
 * than hand-writing two pages is what makes the read COUNT an honest
 * measurement of the cost. The reader is named rather than the check that used
 * it: an earlier version of these two comments cited "this file's companion
 * probe", which is this file - a self-reference that read like a second
 * artifact and was not one.
 */
function makeTranscript(rows) {
	const indexOf = (id) => rows.findIndex((entry) => entry.id === id);
	return {
		rows,
		/** `through_id` page: ends at that entry, `has_more` when older rows exist. */
		page(throughId, limit) {
			const end = indexOf(throughId);
			if (end < 0)
				return { entries: [], has_more: false, cursor_missing: true };
			const start = Math.max(0, end - limit + 1);
			return {
				entries: rows.slice(start, end + 1),
				has_more: start > 0,
				cursor_missing: false,
			};
		},
		/** `before_id` page: the rows immediately older than that entry. */
		pageBefore(beforeId, limit) {
			const end = indexOf(beforeId);
			if (end < 0) return this.tail(limit);
			const start = Math.max(0, end - limit);
			return {
				entries: rows.slice(start, end),
				has_more: start > 0,
				cursor_missing: false,
			};
		},
		/** The unbounded tail: what `GET .../history` without a cursor returns. */
		tail(limit) {
			const start = Math.max(0, rows.length - limit);
			return {
				entries: rows.slice(start),
				has_more: start > 0,
				cursor_missing: false,
			};
		},
	};
}

/** One live assistant row, as the seed and the relay carry it. */
const liveAssistant = (id, text) => ({
	type: "message_update",
	message: { id, role: "assistant", content: [{ type: "text", text }] },
	delta: " (live delta)",
});

function deliver(frame) {
	const active = subscriptions.filter((entry) => !entry.disposed).at(-1);
	assert.ok(active, "no live subscription to deliver to");
	active.onEvent({ kind: "data", data: JSON.stringify(frame) });
}

/** Drain every scheduled flush, then let the async reconcile settle. */
async function pump() {
	for (let pass = 0; pass < 20 && rafQueue.length > 0; pass++) {
		const callbacks = rafQueue;
		rafQueue = [];
		for (const callback of callbacks) callback();
		await settle();
	}
	await settle();
}

const settle = async () => {
	for (let i = 0; i < 4; i++)
		await new Promise((resolve) => setImmediate(resolve));
};

const ids = (transcript) => transcript.records.map((record) => record.id);

function reset({ transcript, historyFaults = [] }) {
	/*
	 * The paint cache is process-global by design — it is this WINDOW's memory of
	 * what it has shown, keyed by session — and every case in this file reuses
	 * `SESSION_A`. Left alone, one case's paint seeds the next one's first frame
	 * and the rows a claim is made about are another case's fixture. The cache
	 * ships its own reset for exactly this reason; the harness just has to own
	 * the state its own cases share.
	 */
	__resetPaintCache();
	/*
	 * The SEND registry is module state for the same reason, and one case in
	 * this file stages a steer through `admitChatDraft`. Left alone, that row is
	 * retained (the owner never paints its id in these fixtures) and the next
	 * case's mount drains it into a transcript whose assertions are about THIS
	 * file's rows. The registry ships its own reset for the same reason the
	 * cache does.
	 */
	__resetPendingSends();
	/*
	 * The label read's attempt budget is the session-keyed `labelGaps` map (a
	 * module-level Map holding `attempts: Map<callId, n>`), so a case that settles
	 * a call id another case already asked for would spend no read at all. It
	 * ships its own reset, for the same reason the two above do.
	 */
	__resetLabelGapBookkeeping();
	subscriptions.length = 0;
	requests.length = 0;
	rafQueue = [];
	globalThis.__gapTimers = [];
	globalThis.__gapTimerCallbacks = [];
	globalThis.__gapHistoryReads = 0;
	globalThis.__gapHistoryFaults = historyFaults;
	globalThis.__gapGet = undefined;
	globalThis.__gapSpan = undefined;
	globalThis.__gapTail = (request) =>
		request.beforeId === undefined
			? transcript.tail(request.limit)
			: transcript.pageBefore(request.beforeId, request.limit);
	useCanonicalSessionsStore.setState({
		activeSessionId: null,
		drafts: {},
		sessions: [],
	});
}

/* -------------------------------------------------------------- the timeline */

/*
 * The durable rows, oldest first. `page` is what the re-subscribe snapshot
 * carries (the last `SNAPSHOT_PAGE` rows up to the cursor); `missing` is what
 * was written while the reader was away and is therefore absent from it.
 */
const SNAPSHOT_PAGE = 100;

/**
 * A durable TOOL row keys by call id, not by entry id: the reducer mints
 * `tool:<call_id>` so the live start/end for the same call coalesce onto it.
 * Asserting on entry ids alone would look for a row that never exists.
 */
const recordIdOf = (entry) =>
	entry.payload.role === "tool"
		? `tool:${entry.payload.tool_call_id}`
		: entry.id;

/** The reported shape: a short conversation whose steer row is the page's end. */
function conversation({ withSteer, awayRows = 2 }) {
	const rows = [
		userRow("r1", 100, "Start the turn."),
		assistantRow("r2", 101, "Working on it."),
		toolRow("r3", 102, "call-1", "read", "file contents"),
	];
	if (withSteer) {
		// The steer's own durable row, and the cursor the drain refreshed.
		rows.push(userRow("r4", 103, "stop and check X first"));
	}
	let ts = 104;
	for (let i = 0; i < awayRows; i++) {
		const id = `away-${i}`;
		rows.push(
			i % 2 === 0
				? assistantRow(id, ts, `Row ${i} written while away.`)
				: toolRow(id, ts, `call-away-${i}`, "read", `output ${i}`),
		);
		ts += 1;
	}
	const pageEnd = rows.length - awayRows;
	return {
		rows,
		cursor: rows[pageEnd - 1].id,
		missing: rows.slice(pageEnd).map(recordIdOf),
	};
}

/**
 * An absence wider than one history page: the snapshot's page and the first
 * unbounded read do not overlap, so the guard must walk back before it can
 * prove the two pages connect.
 */
function longConversation({ awayRows, total: declared }) {
	const rows = [];
	const total = declared ?? 150 + awayRows;
	for (let i = 1; i <= total; i++) {
		rows.push(
			i % 3 === 1
				? userRow(`r${i}`, 100 + i, `User row ${i}`)
				: i % 3 === 2
					? assistantRow(`r${i}`, 100 + i, `Assistant row ${i}`)
					: toolRow(`r${i}`, 100 + i, `call-${i}`, "read", `output ${i}`),
		);
	}
	const pageEnd = rows.length - awayRows;
	return {
		rows,
		cursor: rows[pageEnd - 1].id,
		missing: rows.slice(pageEnd).map(recordIdOf),
	};
}

async function driveSwitchBack({
	plan,
	withSteer,
	tailReadsExpected,
	historyFaults = [],
}) {
	const { rows, cursor, missing } = plan;
	const transcript = makeTranscript(rows);
	// The snapshot's page is the backend's `through_id=<cursor>` read, bounded by
	// the cached cursor the steer drain refreshed.
	const page = transcript.page(cursor, SNAPSHOT_PAGE).entries;
	const pageRecords = page.map(recordIdOf);
	reset({ transcript, historyFaults });

	const runtime = makeRuntime();
	let sessionId = SESSION_A;
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(sessionId, Boolean(sessionId));
		return handle;
	};
	runtime.rerender();
	assert.equal(subscriptions.length, 1, "the panel subscribes on mount");

	// The turn in flight in conversation A: the page, then the live tail.
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor,
			entries: page,
			liveEvents: [liveAssistant("live-1", "first live row")],
		}),
	);
	await pump();
	assert.deepEqual(
		ids(handle.transcript).filter((id) => pageRecords.includes(id)),
		[...pageRecords],
		"the in-flight snapshot paints its page",
	);

	if (withSteer) {
		// The steer submission, through the shipped store path: it paints the
		// optimistic echo and lands the receipt.
		const key = hook.draftIdentityFor(null, SESSION_A);
		await admitChatDraft(
			key,
			{
				text: "stop and check X first",
				attachments: [],
				images: [],
				mode: "steer",
				cwd: "/tmp/probe",
			},
			SESSION_A,
		);
		runtime.rerender();
		await pump();
		assert.ok(
			requests.some((request) => request.op === "sessions.message"),
			"the steer is submitted as a message admission",
		);
	}

	// Switch away: the panel's identity changes, so the stream is torn down.
	sessionId = SESSION_B;
	runtime.rerender();
	await pump();
	assert.equal(
		subscriptions[0].disposed,
		true,
		"switching away closes the stream for the conversation left behind",
	);
	assert.equal(
		subscriptions.filter((entry) => !entry.disposed).length,
		1,
		"and the panel opens the one for the conversation now on screen",
	);

	// The rows the turn wrote while the viewer was away (`missing`) are durable
	// on the backend now; nothing is delivered to this client, which has no
	// stream for the conversation.

	// Switch back: a fresh subscription and a fresh snapshot, whose page is
	// bounded by the cached cursor and therefore stops at `page`'s last row.
	const readsBeforeReturn = requests.filter(
		(request) => request.op === "sessions.history",
	).length;
	sessionId = SESSION_A;
	runtime.rerender();
	deliver(openFrame(9, true));
	deliver(
		snapshotFrame(10, {
			cursor,
			entries: page,
			liveEvents: [liveAssistant("live-2", "back on another conversation")],
		}),
	);
	await pump();

	const painted = ids(handle.transcript);
	// One durability-insensitive assertion per case, so a fix cannot pass by
	// dropping rows elsewhere.
	for (const recordId of pageRecords)
		assert.ok(painted.includes(recordId), `${recordId} is painted`);
	assert.ok(painted.includes("live-2"), "the post-return live row is painted");
	assert.deepEqual(
		missing.filter((id) => painted.includes(id)),
		missing,
		`rows written while the user was away must load on the way back (missing: ${missing.join(", ")}; painted: ${painted.join(", ")})`,
	);
	assert.equal(
		new Set(painted).size,
		painted.length,
		"the merge must not duplicate a row",
	);
	assert.equal(
		requests.filter((request) => request.op === "sessions.history").length -
			readsBeforeReturn,
		tailReadsExpected,
		"the tail reads this switch back costs are the accepted cost",
	);
	return painted;
}

test("a steer whose rows land while the user is on another conversation are missing on the way back", async () => {
	await driveSwitchBack({
		plan: conversation({ withSteer: true, awayRows: 2 }),
		withSteer: true,
		tailReadsExpected: 1,
	});
});

test("a plain background turn loses its rows the same way, with no steer involved", async () => {
	await driveSwitchBack({
		plan: conversation({ withSteer: false, awayRows: 2 }),
		withSteer: false,
		tailReadsExpected: 1,
	});
});

test("an absence wider than one history page is closed by walking back, once per page", async () => {
	const painted = await driveSwitchBack({
		plan: longConversation({ awayRows: SNAPSHOT_PAGE }),
		withSteer: false,
		// The first unbounded read returns the absent window only and cannot
		// reach the snapshot's page, so the guard reads the page behind it too.
		tailReadsExpected: 2,
	});
	assert.equal(
		new Set(painted).size,
		painted.length,
		"a walked-back reconcile must not duplicate a row",
	);
});

/*
 * A read that can never connect must not be walked. When the batch painted
 * nothing (no entry ids from a snapshot page, no live seed), NO fetched page
 * can satisfy the connection test, so the walk's remaining turns are dead work
 * — and on the owner side each one is a full sequential pass of the transcript
 * file. Two paths reach that state, and both are asserted here on a transcript
 * long enough for a walk to run to its bound (600 rows > 5 x 100).
 */
const LONG = 600;

async function driveEmptyPainted({ frame }) {
	const plan = longConversation({ awayRows: 0, total: LONG });
	reset({ transcript: makeTranscript(plan.rows) });
	const runtime = makeRuntime();
	const sessionId = SESSION_A;
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(sessionId, Boolean(sessionId));
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(frame);
	await pump();
	return {
		reads: requests.filter((request) => request.op === "sessions.history")
			.length,
		painted: ids(handle.transcript),
		plan,
	};
}

const attentionFrame = (seq) => ({
	session_id: SESSION_A,
	epoch: "bridge-epoch",
	seq,
	type: "attention",
	payload: {
		conversation_id: `session/${SESSION_A}`,
		completion_token: "token-1",
		anchor_id: "anchor-not-painted",
		kind: "complete",
		unseen: true,
		revision: [1, 1],
	},
});

test("an unpainted attention anchor reads one page, not a walk to the bound", async () => {
	const { reads, painted, plan } = await driveEmptyPainted({
		frame: attentionFrame(2),
	});
	assert.equal(
		reads,
		1,
		"with nothing painted the walk cannot connect, so one page is the whole read",
	);
	assert.deepEqual(
		painted,
		plan.rows.slice(-SNAPSHOT_PAGE).map(recordIdOf),
		"and that page is the durable tail, painted oldest-first",
	);
});

test("a cold snapshot's empty page reads one page, not a walk to the bound", async () => {
	const { reads, painted, plan } = await driveEmptyPainted({
		frame: snapshotFrame(2, { cursor: null, entries: [], liveEvents: [] }),
	});
	assert.equal(reads, 1, "an empty snapshot page paints nothing to connect to");
	assert.deepEqual(
		painted,
		plan.rows.slice(-SNAPSHOT_PAGE).map(recordIdOf),
		"the single page is still read: it is the rows a cold open has to show",
	);
});

/*
 * The tail read is the only thing on this side that closes the reported gap,
 * so a single refusal at the re-subscribe moment must not stand down.
 */
test("a refused tail read is retried once, and the absent rows still land", async () => {
	const plan = conversation({ withSteer: false, awayRows: 2 });
	const painted = await driveSwitchBack({
		plan,
		withSteer: false,
		// Read 0 is the first snapshot's (it reconciles too); read 1 is the
		// switch back's, which is the one this case is about.
		historyFaults: [1],
		tailReadsExpected: 2,
	});
	for (const recordId of plan.missing)
		assert.ok(
			painted.includes(recordId),
			`${recordId} lands even though its first read was refused`,
		);
});

/*
 * UX round 1, U2 — the walked defect, at the level the composer's claim is
 * decided. The walk: the backend goes down while a conversation is selected, the
 * pane shows "Could not load this conversation's history — reconnect to try
 * again." with a **Reconnect**, and pressing it makes the failure AND its action
 * vanish into "What can I help you with today?" — an unknown history painted as
 * an empty conversation.
 *
 * The composer is allowed to say a conversation is empty only when it KNOWS, and
 * `hydrated` is that knowledge. It was being granted by a snapshot whose history
 * page carried no entries: the page was applied (or rather, merged as nothing)
 * and `cursor_missing: false` was read as "the durable tail is complete". That is
 * the shape the walked session had — a minimal directory whose journal is empty
 * — and it is exactly the case the one authoritative read exists to settle.
 */
test("a snapshot's EMPTY page does not stand in for a history nobody read", async () => {
	const empty = makeTranscript([]);
	reset({ transcript: empty, historyFaults: [...Array(50).keys()] });

	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();

	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "r0",
			entries: [],
			liveEvents: [],
			streaming: false,
		}),
	);
	await pump();

	assert.equal(
		handle.transcript.records.length,
		0,
		"nothing is painted to claim",
	);
	assert.equal(
		handle.hydrated,
		false,
		"an empty snapshot page is not proof the conversation is empty",
	);
	assert.equal(
		handle.status,
		"live",
		"the stream itself is up; it is the read that is owed",
	);
	// The retry is scheduled rather than run: this harness owns the clock, and
	// what it asserts is the state the reader is left in while the read is owed.

	// THE CONTROL, so a fix cannot pass by never hydrating at all: a read that
	// SUCCEEDS and answers with an empty tail is authoritative, and it is what
	// lets the greeting stand.
	reset({ transcript: empty });
	const second = makeRuntime();
	let recovered;
	second.render = () => {
		recovered = useCanonicalSessionStream(SESSION_A, true);
		return recovered;
	};
	second.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "r0",
			entries: [],
			liveEvents: [],
			streaming: false,
		}),
	);
	await pump();
	assert.equal(
		recovered.hydrated,
		true,
		"a read that resolved is proof, applied-or-empty alike",
	);
});

/* ------------------------------------------------- the gap, and the live rows */

/*
 * The three behaviours of a receipt gap that the audit measured, each asserted
 * on the frames the producer actually sends.
 *
 * A "gap" is the backend saying its replay window no longer covers this viewer:
 * it follows an overflowing subscriber queue, ends the response, and the client
 * reconnects into `open{gap: true}` -> replay -> snapshot. What the client does
 * with the rows it had painted is the whole of the first two cases below.
 */

/** One canonical event, on the receipt cursor. */
const eventFrame = (seq, payload) => ({
	session_id: SESSION_A,
	epoch: "bridge-epoch",
	seq,
	type: "event",
	payload,
});

/** The producer's own wire shape: `content: []` and a bare delta. */
const liveFrame = (type, id, extra = {}) => ({
	type,
	message: { id, role: "assistant", content: [] },
	...extra,
});

const historyReads = () =>
	requests.filter((request) => request.op === "sessions.history").length;

/**
 * A mount whose subscription DECLARED the journal-order family.
 *
 * `journal_order_ready` is only applied by a pane that negotiated it (the
 * capability is the pane's question, so the hook takes it as an option), which is
 * exactly the population the correction-under-the-watermark defect affects.
 */
async function mountWithJournalOrder(
	sessionIdOf = () => SESSION_A,
	condensedHistory = false,
) {
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(
			sessionIdOf(),
			true,
			true,
			sessionIdOf(),
			{
				journalOrder: true,
				condensedHistory,
			},
		);
		return handle;
	};
	runtime.rerender();
	return {
		handle: () => handle,
		row: (id) => handle.transcript.records.find((record) => record.id === id),
		ids: () => ids(handle.transcript),
		status: () => handle.status,
		readings: () => handle.frontend ?? handle.heldFrontend,
		// The keyed panel's own re-render, for a case that switches sessions.
		rerender: () => runtime.rerender(),
		unmount: runtime.unmount,
	};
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
		/*
		 * The handle ITSELF, for a case about a published field rather than about
		 * rows. The three accessors beside it exist because most of this file
		 * asserts on transcript CONTENT; a case about the state the composer reads
		 * is about the object the panel hands it, so it takes the object.
		 */
		handle: () => handle,
		row: (id) => handle.transcript.records.find((record) => record.id === id),
		ids: () => ids(handle.transcript),
		status: () => handle.status,
		/*
		 * What the composer's readings row is handed, by the SAME expression
		 * `chat-page.tsx` uses: the live snapshot when there is one, and the held
		 * copy otherwise. Asserting on this rather than on `heldFrontend` alone is
		 * the point of the cases at the foot of this file - the claim is about what
		 * reaches the reader, and a hold that nothing reads would satisfy the field
		 * while the strip still rendered nothing.
		 */
		readings: () => handle.frontend ?? handle.heldFrontend,
		/*
		 * The panel's own render, for the session-change case: the id is an
		 * ARGUMENT to the hook, so the only way to change it is to render again the
		 * way the keyed panel does. `mount` takes it as a getter for exactly this
		 * case; every other case keeps the default and never re-renders.
		 */
		rerender: () => runtime.rerender(),
	};
}

/*
 * RECEIPT-ORDER REGRESSIONS (operator report, 2026-10-26).
 *
 * The bridge emits replay frames before the snapshot, all on one monotonic
 * `(epoch, seq)` cursor. A renderer may therefore see an older frame after a
 * newer one only when delivery/reconnect work has made the older answer late;
 * accepting it as a new commit is never a legitimate way to reconcile paint.
 * These cases drive the REAL hook, not a reducer-only approximation, and record
 * the row ids after every committed flush so a backwards transition is visible.
 */
test("a late reset replay cannot remove a newer live transcript tail", async () => {
	const oldRows = Array.from({ length: 24 }, (_, index) =>
		userRow(`old-${index}`, 1_700_000_000 + index, `old-${index}`),
	);
	const transcript = makeTranscript(oldRows);
	reset({ transcript });
	const panel = await mount();
	const commits = [];
	const capture = (source) => commits.push({ source, ids: panel.ids() });

	deliver(openFrame(1, false));
	deliver(
		snapshotFrame(2, {
			cursor: oldRows.at(-1).id,
			entries: oldRows,
			liveEvents: [],
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	capture("snapshot-old");

	deliver(
		eventFrame(3, {
			type: "message_start",
			message: { id: "live-new", role: "user", content: [{ text: "live" }] },
		}),
	);
	await pump();
	capture("live-new");

	// This is the stale replay's shape: a full-history reset, not a small delta.
	deliver(
		eventFrame(2, {
			type: "history_delta",
			reset: true,
			messages: oldRows.map((entry) => ({
				id: entry.id,
				role: "user",
				content: [{ text: entry.payload.content[0].text }],
			})),
		}),
	);
	await pump();
	capture("late-reset");
	console.log("stale reset commits", JSON.stringify(commits));
	assert.equal(panel.ids().at(-1), "live-new");
	assert.equal(panel.ids().length, oldRows.length + 1);
});

test("a stale reset in the same flush cannot remove a live row", async () => {
	const oldRows = Array.from({ length: 24 }, (_, index) =>
		userRow(`old-${index}`, 1_700_000_000 + index, `old-${index}`),
	);
	reset({ transcript: makeTranscript(oldRows) });
	const panel = await mount();
	deliver(openFrame(1, false));
	deliver(
		snapshotFrame(2, {
			cursor: oldRows.at(-1).id,
			entries: oldRows,
			liveEvents: [],
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	deliver(
		eventFrame(3, {
			type: "message_start",
			message: { id: "live-new", role: "user", content: [{ text: "live" }] },
		}),
	);
	// No pump between these deliveries: the guard must order frames within the
	// flush too, not merely compare the last React-rendered state.
	deliver(
		eventFrame(2, {
			type: "history_delta",
			reset: true,
			messages: oldRows.map((entry) => ({
				id: entry.id,
				role: "user",
				content: [{ text: entry.payload.content[0].text }],
			})),
		}),
	);
	await pump();
	assert.equal(panel.ids().at(-1), "live-new");
});

test("a superseded subscription's queued frames commit nothing", async () => {
	/*
	 * The connection-identity half of the same invariant. A resync, a reopen or a
	 * peer rebind opens a new subscription INSIDE one session visit, so the
	 * visit's `generation` still matches for a callback the old subscription had
	 * already handed to the transport. Without a connection witness such a frame
	 * is ordinary state - and after a `gap` frame it is exactly the shape that
	 * repaints an older projection, because replay is open again and a snapshot
	 * applies its page AND its readings wholesale.
	 *
	 * The stale payload deliberately disagrees with the row rather than stating a
	 * prefix of it: a prefix is refused by the merge's own older-projection rule,
	 * so it would not isolate THIS guard.
	 */
	const rows = Array.from({ length: 12 }, (_, index) =>
		userRow(`r-${index}`, 1_700_000_000 + index, `r-${index}`),
	);
	reset({ transcript: makeTranscript(rows) });
	const panel = await mount();
	deliver(openFrame(1, false));
	deliver(
		snapshotFrame(2, {
			cursor: rows.at(-1).id,
			entries: rows,
			liveEvents: [],
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	const NEW_TEXT = "The assembled answer, as the live stream ended it.";
	deliver(
		eventFrame(3, {
			type: "message_end",
			message: {
				id: "a-live",
				role: "assistant",
				content: [{ type: "text", text: NEW_TEXT }],
				stop_reason: "stop",
			},
		}),
	);
	await pump();
	const liveRow = () => panel.row("a-live");
	assert.equal(liveRow()?.text, NEW_TEXT, "the live end is the control");
	const readingsBefore = panel.readings()?.sequence;

	const superseded = subscriptions.filter((entry) => !entry.disposed).at(-1);
	assert.ok(superseded, "the first subscription is still the live one");
	resyncCanonicalSession(SESSION_A);
	await pump();
	assert.ok(superseded.disposed, "the resync disposed it");

	// The queued frames of the dead connection, in their original order: a gap
	// (which opens replay again) and then an older snapshot that carries a
	// different, older answer for the same row and a different reading.
	superseded.onEvent({
		kind: "data",
		data: JSON.stringify({ session_id: SESSION_A, type: "gap" }),
	});
	const stale = snapshotFrame(9, {
		cursor: rows.at(-1).id,
		entries: [...rows, userRow("a-live", 1_700_000_900, "x")],
		liveEvents: [],
		streaming: false,
		hasMore: false,
	});
	stale.payload.frontend.snapshot.sequence = 99;
	superseded.onEvent({
		kind: "data",
		data: JSON.stringify(stale),
	});
	await pump();
	assert.equal(
		liveRow()?.text,
		NEW_TEXT,
		"a superseded connection cannot rewrite a newer answer",
	);
	assert.equal(
		panel.ids().filter((id) => id.startsWith("r-")).length,
		rows.length,
		"and its page cannot append the dead connection's rows",
	);
	assert.equal(
		panel.readings()?.sequence,
		readingsBefore,
		"nor replace the readings the live connection published",
	);
	/*
	 * THE SUCCESSOR IS SETTLED BEFORE THE CASE ENDS. This is the one case in the
	 * file that leaves a SECOND subscription open (the resync's), and a pane whose
	 * new connection never receives its snapshot is a pane holding work the rig
	 * cannot see. Handing it the open+snapshot it is waiting for ends the case in
	 * the state a real one reaches, instead of leaving a live connection and its
	 * pending work behind for the rest of the shard's process.
	 */
	deliver(openFrame(10, false));
	deliver(
		snapshotFrame(11, {
			cursor: rows.at(-1).id,
			entries: rows,
			liveEvents: [],
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	assert.equal(panel.status(), "live", "the successor connection settles");
});

test("the bridge's own open/replay/snapshot shapes apply: open carries the cutoff, not a floor", async () => {
	/*
	 * THE SHAPE A REAL BRIDGE SENDS (`docs/DESKTOP_API.md`, "the read envelope";
	 * `server/utils/desktop_sessions.py::events`): the `open` frame's `seq` is the
	 * CUTOFF the replay was built from, the retained frames are replayed at
	 * `after_seq < seq <= cutoff`, and the snapshot carries the sequence read
	 * while it was built - so a replay can end ON the watermark and the snapshot
	 * then carries the same number.
	 *
	 * A high-water mark seeded from the open's own seq refuses that whole
	 * handshake; one that accepts only strictly-newer frames still refuses the
	 * snapshot at the watermark. Both failures leave a real conversation stuck at
	 * "connecting", which no fixture built as `open(1)` + `snapshot(2)` can see.
	 */
	const rows = Array.from({ length: 8 }, (_, index) =>
		userRow(`r-${index}`, 1_700_000_000 + index, `r-${index}`),
	);

	// 1. An idle reconnect: nothing retained, so `open` and `snapshot` share a seq.
	reset({ transcript: makeTranscript(rows) });
	let panel = await mount();
	deliver(openFrame(7, false));
	deliver(
		snapshotFrame(7, {
			cursor: rows.at(-1).id,
			entries: rows,
			liveEvents: [],
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	assert.equal(
		panel.status(),
		"live",
		"an open and its snapshot sharing the cutoff still applies",
	);
	assert.equal(panel.ids().length, rows.length, "and the page is painted");

	// 2. A gap-free reopen: replay ends ON the cutoff, then the snapshot does too.
	reset({ transcript: makeTranscript(rows) });
	panel = await mount();
	deliver(openFrame(7, false));
	deliver(
		eventFrame(6, {
			type: "message_start",
			message: {
				id: "replayed",
				role: "user",
				content: [{ text: "replayed" }],
			},
		}),
	);
	deliver(
		eventFrame(7, {
			type: "message_start",
			message: {
				id: "replayed-2",
				role: "user",
				content: [{ text: "second" }],
			},
		}),
	);
	deliver(
		snapshotFrame(7, {
			cursor: rows.at(-1).id,
			entries: rows,
			liveEvents: [],
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	assert.equal(panel.status(), "live", "the snapshot at the watermark applies");
	assert.ok(
		panel.ids().includes("replayed") && panel.ids().includes("replayed-2"),
		"and the replay below the cutoff is not discarded",
	);
});

test("a page dispatched before a live write cannot rewrite that row", async () => {
	/*
	 * THE WIRING HALF of `pageRowIsOlderThanLiveRow` (agent review round 2, m2):
	 * the reducer's rule is worth nothing if the hook does not hand the page the
	 * receipt it was dispatched at. A walk read that goes out and is answered
	 * while a live frame settles the SAME row must keep the live text - the
	 * owner's prepared window can carry the shorter projection it had when the
	 * read started.
	 */
	const base = Array.from({ length: 10 }, (_, index) =>
		userRow(`r-${index}`, 1_700_000_000 + index, `r-${index}`),
	);
	const PARTIAL = "Four invoices were late: 1042";
	const FULL =
		"Four invoices were late: 1042, 1088, 1103 and 1177. I have started chasing them.";
	const transcript = makeTranscript(base);
	reset({ transcript });

	// The walk's answer, held until the live write has landed.
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const realTail = globalThis.__gapTail;
	globalThis.__gapTail = () => held;
	try {
		const panel = await mount();
		deliver(openFrame(1, false));
		// A page that stops SHORT of the journal tail is what owes the walk.
		deliver(
			snapshotFrame(2, {
				cursor: base[4].id,
				entries: base.slice(0, 5),
				liveEvents: [],
				streaming: true,
				hasMore: true,
			}),
		);
		await pump();
		assert.ok(
			globalThis.__gapHistoryReads > 0,
			"the short page owes a reconcile read, which is the read under test",
		);

		// The live answer settles while that read is in flight.
		deliver(
			eventFrame(4, {
				type: "message_end",
				message: {
					id: "a-live",
					role: "assistant",
					content: [{ type: "text", text: FULL }],
					stop_reason: "stop",
				},
			}),
		);
		await pump();
		assert.equal(
			panel.row("a-live")?.text,
			FULL,
			"the live end is the control",
		);

		// The page the read was answered with: the same row, shorter, plus the
		// rows behind it. Its dispatch was at receipt 2, so it loses.
		release({
			entries: [
				...base,
				row("a-live", 1_700_000_900, {
					kind: "message",
					role: "assistant",
					content: [{ type: "text", text: PARTIAL }],
					stop_reason: "stop",
				}),
			],
			has_more: false,
			cursor_missing: false,
		});
		await pump();
		assert.equal(
			panel.row("a-live")?.text,
			FULL,
			"a page read before the live write does not rewrite the row",
		);
	} finally {
		/*
		 * THE GATE IS RELEASED EVEN WHEN AN ASSERTION THREW - defensive cleanup,
		 * on the repository's own rule that a file hanging on an unsettled promise
		 * must release it in its own cleanup. The exact mechanism by which this
		 * file wedged CI's shard 0 is NOT proven (the bisect proved only that the
		 * file, and not the production change, was responsible: 55 minutes
		 * against a 45-minute ceiling with `# fail 0`, and green once the file was
		 * reverted). Releasing is idempotent; a second resolve is a no-op.
		 */
		release({ entries: [], has_more: false, cursor_missing: false });
		globalThis.__gapTail = realTail;
	}
});

test("a journal-order correction below the snapshot watermark is still applied", async () => {
	/*
	 * ROUND 3's M1, and the reason the receipt gate cannot be the whole story.
	 *
	 * The bridge keeps `journal_order_ready` frames through the open handshake
	 * even when their receipt is at or BELOW the snapshot's watermark, and sends
	 * them AFTER the snapshot: metadata source facts are not folded into
	 * `frontend`, a bounded page need not carry the IDs they name, and a snapshot
	 * "cannot supersede an off-page correction" (`docs/DESKTOP_API.md`;
	 * `desktop_sessions.py::events`' `order_fact and not already_replayed`).
	 * Refusing them by seq is #994's mis-ordering returning: rows keep the wrong
	 * placement until an unrelated later correction happens to arrive.
	 *
	 * The two deliveries below differ ONLY in the correction's seq: 6 is behind
	 * the snapshot's 7 and must apply anyway; 8 is ahead and is the control that
	 * proves the gate is what would have dropped the first.
	 */
	const rows = Array.from({ length: 6 }, (_, index) =>
		userRow(`r-${index}`, 1_700_000_000 + index, `r-${index}`),
	);
	const correction = (seq) =>
		eventFrame(seq, {
			type: "journal_order_ready",
			journal_generation: "domain-after",
			rows: [{ id: rows[1].id, journal_seq: 0 }],
		});

	reset({ transcript: makeTranscript(rows) });
	let panel = await mountWithJournalOrder();
	deliver(openFrame(5, false));
	deliver(
		snapshotFrame(7, {
			cursor: rows.at(-1).id,
			entries: rows,
			liveEvents: [],
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	deliver(correction(6));
	await pump();
	assert.equal(
		panel.handle().transcript.orderWantedGeneration,
		"domain-after",
		"a correction behind the watermark is applied, not dropped",
	);
	/*
	 * AND IT DOES NOT BECOME THE MARK (agent review round 4). If a correction at 6
	 * were allowed to lower the watermark, the frames it "proves" are behind us
	 * would be admitted: the reset replay at 7 below must still be refused, and
	 * the published reconnect receipt must still say 7, or a reconnect asks for a
	 * tail it has already read.
	 */
	assert.equal(
		panel.handle().receipt?.seq,
		7,
		"the correction does not lower the reconnect receipt",
	);
	deliver(
		eventFrame(7, {
			type: "history_delta",
			history_generation: "g",
			reset: true,
			messages: [
				{
					id: rows[0].id,
					role: "user",
					content: [{ type: "text", text: "stale replacement" }],
				},
			],
		}),
	);
	await pump();
	assert.equal(
		panel.row(rows[0].id)?.text,
		"r-0",
		"a stale reset at the watermark is still refused after the correction",
	);

	reset({ transcript: makeTranscript(rows) });
	panel = await mountWithJournalOrder();
	deliver(openFrame(5, false));
	deliver(
		snapshotFrame(7, {
			cursor: rows.at(-1).id,
			entries: rows,
			liveEvents: [],
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	deliver(correction(8));
	await pump();
	assert.equal(
		panel.handle().transcript.orderWantedGeneration,
		"domain-after",
		"the ahead-of-watermark control applies too",
	);
});

test("a receipt gap keeps the answer being written, and a mid-turn join agrees with the end", async () => {
	const plan = conversation({ withSteer: false, awayRows: 0 });
	const transcript = makeTranscript(plan.rows);
	reset({ transcript });
	const panel = await mount();

	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: plan.cursor,
			entries: transcript.page(plan.cursor, SNAPSHOT_PAGE).entries,
			liveEvents: [],
		}),
	);
	await pump();

	// The answer, streaming: one delta per arrival, the producer's own shape.
	const id = "a-inflight";
	deliver(eventFrame(3, liveFrame("message_start", id)));
	deliver(
		eventFrame(4, liveFrame("message_update", id, { delta: "The answer " })),
	);
	deliver(eventFrame(5, liveFrame("message_update", id, { delta: "so far" })));
	await pump();
	assert.equal(panel.row(id).text, "The answer so far");
	assert.ok(
		!panel.row(id).truncated,
		"a row painted from its own start holds everything that exists so far",
	);

	// The receipt breaks. The row is KEPT — dropping it is what made the answer
	// vanish and come back as its last chunk — and marked, because the frames the
	// gap swallowed may have carried deltas for it.
	deliver({ session_id: SESSION_A, type: "gap" });
	await pump();
	assert.ok(panel.row(id), "a gap must not erase the answer being written");
	assert.equal(panel.row(id).text, "The answer so far", "nor shorten it");
	assert.equal(
		panel.row(id).truncated,
		"interrupted",
		"it says its continuity broke",
	);
	assert.equal(
		panel.status(),
		"reconnecting",
		"and the view is told to reconnect",
	);

	// The reconnect: `open{gap}` then the snapshot, whose seed is the owner's
	// projection of the turn in flight — the message's start plus its LATEST
	// delta. That delta cannot be placed after the text this row already holds, so
	// appending it would write a chunk the model never wrote twice.
	deliver(openFrame(9, true));
	deliver(
		snapshotFrame(10, {
			cursor: plan.cursor,
			entries: transcript.page(plan.cursor, SNAPSHOT_PAGE).entries,
			liveEvents: [
				liveFrame("message_start", id),
				liveFrame("message_update", id, { delta: "so far" }),
			],
		}),
	);
	await pump();
	assert.equal(
		panel.row(id).text,
		"The answer so far",
		"the seed's delta is not applied a second time",
	);
	assert.equal(panel.row(id).truncated, "interrupted");

	// The authoritative end: the row must agree with the producer's own assembled
	// text once it lands, and stop claiming anything is missing.
	deliver(
		eventFrame(
			11,
			liveFrame("message_end", id, {
				message: {
					id,
					role: "assistant",
					content: [{ type: "text", text: "The answer so far and the rest" }],
				},
			}),
		),
	);
	await pump();
	assert.equal(panel.row(id).text, "The answer so far and the rest");
	assert.equal(panel.row(id).streaming, false);
	assert.ok(
		!panel.row(id).truncated,
		"the authoritative text clears the claim",
	);
});

const turnPatch = (seq, sequence, changes, fields = {}) => ({
	...eventFrame(seq, { sequence, epoch: "owner-epoch", changes, ...fields }),
	type: "frontend.update",
});
const turnSnapshot = (seq, row, state = {}, envelope = {}) => {
	const frame = snapshotFrame(seq, { cursor: row.id, entries: [row] });
	Object.assign(frame.payload, envelope);
	Object.assign(frame.payload.frontend.snapshot, {
		session_id: SESSION_A,
		activity_started_at: 101,
		...state,
	});
	if (state.epoch) frame.payload.frontend.epoch = state.epoch;
	if (state.sequence !== undefined)
		frame.payload.frontend.sequence = state.sequence;
	return frame;
};
test("browser handoff notification is admitted only from a live verified Ask delta", async () => {
	const row = userRow("handoff-witness", 100, "Finish the local browser step.");
	reset({ transcript: makeTranscript([row]) });
	const runtime = makeRuntime();
	const admitted = [];
	let foreground = true;
	let visit = 0;
	const ask = (id) => ({
		ask_id: id,
		session_id: SESSION_A,
		status: "open",
		created_at: 100,
		questions: [{ id: "q", question: "Finish the synthetic step" }],
		browser_handoff: {
			surface: "ui:7",
			origin: "https://fixture.example.test",
			key: "a".repeat(64),
		},
	});
	runtime.render = () =>
		useCanonicalSessionStream(SESSION_A, true, true, SESSION_A, {
			captureLiveAsks: () => {
				const ingress = visit;
				if (!foreground) return;
				return (rows, read) => {
					if (ingress === visit && foreground)
						admitted.push({ ids: rows.map((row) => row.ask_id), read });
				};
			},
		});
	runtime.rerender();
	deliver(openFrame(5, true));
	deliver(turnPatch(4, 4, { asks: [ask("replay")] }));
	deliver(turnSnapshot(5, row, { sequence: 5, asks: [ask("snapshot")] }));
	await pump();
	assert.deepEqual(
		admitted,
		[],
		"neither replay nor the first snapshot is a new Ask action",
	);
	foreground = false;
	deliver(turnPatch(6, 6, { asks: [ask("background")] }));
	foreground = true;
	await pump();
	assert.deepEqual(
		admitted,
		[],
		"paint after refocus does not change the receipt's provenance",
	);
	deliver(turnPatch(7, 7, { asks: [ask("later-selection")] }));
	visit++;
	await pump();
	assert.deepEqual(
		admitted,
		[],
		"a choice made between ingress and paint supersedes the Ask",
	);
	deliver({
		...turnPatch(8, 8, { asks: [ask("foreign-frame")] }),
		session_id: SESSION_B,
	});
	deliver(
		turnPatch(9, 9, { epoch: "owner-epoch", asks: [ask("full-refresh")] }),
	);
	await pump();
	assert.deepEqual(
		admitted,
		[],
		"foreign frames and replace/refresh payloads cannot open a tab",
	);
	deliver(turnPatch(10, 10, { asks: [ask("live-A"), ask("live-B")] }));
	await pump();
	assert.deepEqual(
		admitted.map(({ ids }) => ids),
		[["live-A", "live-B"]],
	);
	deliver(turnPatch(11, 11, { asks: [] }));
	await pump();
	assert.deepEqual(
		admitted[0].read(),
		[],
		"settlement withdraws delayed presentation eligibility",
	);
});

const idleTurnProjection = { streaming: false, activity_started_at: null };
const waitStart = (tool_call_id) => ({
	type: "tool_execution_start",
	tool_call_id,
	tool_name: "wait",
	started_at_epoch: 101,
});

test("an advancing active total, not the idle clock pair, settles orphaned work", async () => {
	const rows = [userRow("wait-request", 100, "Check the reviews.")];
	reset({ transcript: makeTranscript(rows) });
	const panel = await mount();
	deliver(openFrame(1, true));
	deliver(
		turnSnapshot(2, rows[0], {
			active_duration_s: 500,
			last_turn_outcome: "completed",
		}),
	);
	const patch = (seq, sequence, changes, epoch = "owner-epoch") => ({
		...eventFrame(seq, { sequence, epoch, changes }),
		type: "frontend.update",
	});
	const start = {
		type: "tool_execution_start",
		tool_call_id: "wait-in-flight",
		tool_name: "wait",
		intent: "Collecting pending review and repair results",
		started_at_epoch: 101,
	};
	const tool = () => panel.row(`tool:${start.tool_call_id}`);
	const idle = { streaming: false, activity_started_at: null };
	const answer = "partial-answer";
	deliver(eventFrame(3, start));
	deliver(
		eventFrame(4, liveFrame("message_update", answer, { delta: "Partial" })),
	);
	deliver(patch(5, 3, { streaming: false }));
	await pump();
	assert.equal(panel.readings().streaming, false);
	assert.equal(tool().phase, "running", "a bare false is not an end receipt");

	deliver(patch(6, 2, idle));
	deliver(patch(7, 4, idle, "superseded-owner"));
	await pump();
	assert.equal(
		tool().phase,
		"running",
		"rejected owner epochs and sequences cannot settle a row",
	);

	deliver(patch(8, 4, idle));
	await pump();
	assert.equal(panel.readings().activity_started_at, null);
	assert.equal(
		tool().phase,
		"running",
		"refresh can clear the clock between physical passes",
	);
	assert.equal(
		panel.handle().transcript.turnAuthority.closedGeneration,
		undefined,
	);
	// The clock was already null, so only the banked time has to change at the end.
	deliver(patch(9, 5, { streaming: false, active_duration_s: 782.797 }));
	await pump();
	assert.equal(
		tool().phase,
		"done",
		"the same owner's end-only accumulator settles the open tool without raw agent_end",
	);
	assert.equal(tool().durationS, null);
	assert.equal(tool().isError, false);
	assert.equal(panel.row(answer).streaming, false);
	assert.equal(panel.row(answer).text, "Partial");
	assert.ok(
		panel.row(answer).truncated,
		"idle does not attest that the answer is complete",
	);
	assert.equal(panel.row(answer).settledAt, undefined);
	deliver(
		eventFrame(
			10,
			liveFrame("message_end", answer, {
				message: {
					id: answer,
					role: "assistant",
					content: [{ type: "text", text: "Partial, then complete." }],
				},
			}),
		),
	);
	await pump();
	assert.equal(panel.row(answer).text, "Partial, then complete.");
	assert.equal(panel.row(answer).truncated, undefined);
	deliver(patch(11, 6, { streaming: true, activity_started_at: 101 }));
	deliver(eventFrame(12, waitStart("stale-wait-after-end")));
	await pump();
	assert.equal(
		panel.readings().streaming,
		false,
		"the same closed generation cannot paint a second active clock",
	);
	assert.equal(panel.row("tool:stale-wait-after-end"), undefined);
});

for (const split of [false, true]) {
	test(`matching raw abort and compose verdict beat idle inference (${split ? "split" : "one"} flush)`, async () => {
		const row = userRow("abort-request", 100, "Stop this turn.");
		reset({ transcript: makeTranscript([row]) });
		const panel = await mount();
		deliver(openFrame(1, true));
		deliver(
			turnSnapshot(2, row, { generation: 3, last_turn_outcome: "completed" }),
		);
		deliver(turnPatch(3, 3, { generation: 4 }));
		deliver(eventFrame(4, { type: "agent_start", generation: 4 }));
		// Older supported cores reported the physical generation on a refresh.
		deliver(turnPatch(5, 4, { generation: 5 }));
		const announce = {
			type: "tool_call_compose",
			tool_call_id: "announced",
			tool_name: "shell",
			dictation_complete: true,
		};
		deliver(eventFrame(6, waitStart("abort-wait")));
		deliver(eventFrame(7, announce));
		deliver(eventFrame(8, { ...announce, tool_call_id: "verdict" }));
		deliver(
			eventFrame(
				9,
				liveFrame("message_update", "abort-answer", { delta: "Partial" }),
			),
		);
		await pump();
		deliver(
			turnPatch(10, 5, { ...idleTurnProjection, last_turn_outcome: "aborted" }),
		);
		if (split) {
			await pump();
			assert.equal(panel.row("tool:abort-wait").unconfirmedStart, 101_000);
			assert.equal(panel.row("tool:announced").unconfirmedStart, null);
			assert.ok(panel.row("abort-answer").inferredTurnEnd);
		}
		deliver(
			eventFrame(11, { type: "agent_end", generation: 4, aborted: true }),
		);
		deliver(
			eventFrame(12, {
				...announce,
				tool_call_id: "verdict",
				not_run_reason: "Interrupted before dispatch",
				not_run_kind: "aborted",
				argument_bytes: 87,
			}),
		);
		await pump();
		assert.equal(panel.row("tool:abort-wait").stopped, true);
		assert.equal(panel.row("tool:abort-wait").unconfirmedStart, undefined);
		assert.equal(panel.row("tool:announced").neverSent, true);
		assert.equal(panel.row("tool:announced").unconfirmedStart, undefined);
		assert.equal(
			panel.row("tool:verdict").notRunReason,
			"Interrupted before dispatch",
		);
		assert.equal(panel.row("tool:verdict").argumentBytes, 87);
		assert.equal(panel.row("abort-answer").stopReason, "aborted");
		assert.equal(panel.row("abort-answer").inferredTurnEnd, undefined);
		assert.ok(panel.row("abort-answer").settledAt > 0);
	});
}

test("a physical dip preserves the invocation; an idle resync without a verdict can resume", async () => {
	const row = userRow("physical-pass", 100, "Keep working between passes.");
	reset({ transcript: makeTranscript([row]) });
	const panel = await mount();
	const attention = {
		conversation_id: `session/${SESSION_A}`,
		completion_token: "prior-token",
		anchor_id: "older-answer",
		kind: "complete",
		unseen: true,
		revision: [7, 6],
	};
	const replace = (seq, state) => ({
		...eventFrame(seq, {
			cold: false,
			attaching: false,
			frontend: turnSnapshot(seq, row, state).payload.frontend,
		}),
		type: "frontend.replace",
	});
	deliver(openFrame(1, true));
	deliver(
		turnSnapshot(2, row, {
			generation: 3,
			active_duration_s: 500,
			last_turn_outcome: "completed",
			attention,
		}),
	);
	await pump();
	deliver(turnPatch(3, 3, { generation: 4, streaming: true }));
	deliver(eventFrame(4, { type: "agent_start", generation: 4 }));
	await pump();
	assert.equal(panel.handle().transcript.pendingInvocationStart, true);
	deliver(
		turnPatch(5, 4, {
			...idleTurnProjection,
			attention: { ...attention, unseen: false, revision: [7, 7] },
		}),
	);
	await pump();
	assert.equal(panel.handle().transcript.pendingInvocationStart, true);
	assert.equal(
		panel.handle().transcript.turnAuthority.closedGeneration,
		undefined,
	);
	deliver(turnPatch(6, 5, { generation: 5, streaming: true }));
	deliver(eventFrame(7, liveFrame("message_start", "continuation")));
	deliver(
		eventFrame(
			8,
			liveFrame("message_update", "continuation", { delta: "Still working" }),
		),
	);
	deliver(eventFrame(9, waitStart("continuation-wait")));
	await pump();
	assert.equal(panel.row("continuation").invocationStart, true);
	const openTool = panel.row("tool:continuation-wait");
	assert.equal(openTool.phase, "running");
	const idle = {
		...idleTurnProjection,
		generation: 5,
		sequence: 6,
		active_duration_s: 500,
		last_turn_outcome: "completed",
		attention,
	};
	deliver(replace(10, idle));
	await pump();
	assert.equal(
		panel.row("tool:continuation-wait").phase,
		"done",
		"the detached paint no longer claims work is running",
	);
	assert.equal(
		panel.handle().transcript.turnAuthority.closedGeneration,
		undefined,
	);
	// New bridge receipt, old owner's sequence. Repacking the same retained
	// seed cannot restore a clock, even when its stale body says streaming.
	deliver(
		replace(11, {
			...idle,
			sequence: 5,
			streaming: true,
			live_events: [waitStart("stale-seed")],
		}),
	);
	await pump();
	assert.equal(panel.row("tool:continuation-wait").phase, "done");
	assert.equal(panel.row("tool:stale-seed"), undefined);
	deliver(turnPatch(12, 7, { streaming: true }));
	deliver(
		eventFrame(
			13,
			liveFrame("message_update", "continuation", { delta: " after resync." }),
		),
	);
	await pump();
	assert.equal(
		panel.row("tool:continuation-wait"),
		openTool,
		"the actual fold retained the original clock",
	);
	assert.equal(panel.row("continuation").text, "Still working after resync.");
	deliver(eventFrame(14, { type: "agent_end", generation: 4, aborted: true }));
	await pump();
	assert.equal(panel.row("continuation").stopReason, "aborted");
	assert.equal(panel.row("tool:continuation-wait").stopped, true);
});

test("update-only warm binding retires a high-generation owner once, not backwards", async () => {
	const row = userRow("owner-reset", 100, "Wait across runtime replacement.");
	reset({ transcript: makeTranscript([row]) });
	const panel = await mount();
	const owner = (epoch, state) =>
		turnSnapshot(1, row, { epoch, ...state }).payload.frontend.snapshot;
	const update = (seq, epoch, state) =>
		turnPatch(seq, 1, owner(epoch, state), {
			epoch,
			cold: false,
			attaching: false,
		});
	deliver(openFrame(1, true));
	deliver(
		turnSnapshot(
			2,
			row,
			{ ...idleTurnProjection, epoch: "cold-facade", generation: 0 },
			{ cold: true, attaching: true },
		),
	);
	deliver(update(3, "owner-a", { generation: 41 }));
	deliver(eventFrame(4, { type: "agent_start", generation: 41 }));
	deliver(eventFrame(5, waitStart("old-owner-wait")));
	await pump();
	assert.equal(panel.row("tool:old-owner-wait").phase, "running");
	deliver(update(6, "owner-b", { ...idleTurnProjection, generation: 0 }));
	await pump();
	assert.equal(panel.readings().epoch, "owner-b");
	assert.equal(panel.handle().transcript.generation, 0);
	const oldReceipt = panel.row("tool:old-owner-wait");
	assert.equal(oldReceipt.phase, "done");
	assert.equal(oldReceipt.stopped, false);
	deliver(
		turnPatch(7, 2, { streaming: true, generation: 1 }, { epoch: "owner-b" }),
	);
	deliver(eventFrame(8, { type: "agent_start", generation: 1 }));
	deliver(eventFrame(9, waitStart("new-owner-wait")));
	deliver(update(10, "owner-a", { ...idleTurnProjection, generation: 42 }));
	const stale = turnSnapshot(11, row, {
		...idleTurnProjection,
		epoch: "owner-a",
		generation: 42,
	}).payload.frontend;
	deliver({
		...eventFrame(11, { cold: false, attaching: false, frontend: stale }),
		type: "frontend.replace",
	});
	deliver(eventFrame(12, { type: "agent_end", generation: 41, aborted: true }));
	await pump();
	assert.equal(panel.readings().epoch, "owner-b");
	assert.equal(panel.row("tool:new-owner-wait").phase, "running");
	assert.equal(panel.row("tool:old-owner-wait"), oldReceipt);
	deliver(eventFrame(13, { type: "agent_end", generation: 1, aborted: true }));
	await pump();
	assert.equal(panel.row("tool:new-owner-wait").stopped, true);
	assert.equal(
		panel.row("tool:old-owner-wait"),
		oldReceipt,
		"a new owner's abort does not reclassify old receipts",
	);
});

test("a snapshot whose page already reaches the painted tail costs no history read", async () => {
	/*
	 * The page's newest entry is an ASSISTANT row on purpose: a durable tool row
	 * is keyed by its call id (`tool:<call_id>`), so its entry id is not a record
	 * id and this guard cannot prove it is on screen — such a page reads, which is
	 * conservative and is the shape the next case covers.
	 */
	const rows = [
		userRow("r1", 100, "Start the turn."),
		toolRow("r2", 101, "call-1", "read", "file contents"),
		assistantRow("r3", 102, "Working on it."),
	];
	const transcript = makeTranscript(rows);
	reset({ transcript });
	const panel = await mount();

	// The journal's tail read from the journal, with the owner's published
	// watermark still behind it: `r3` is durable, and it is a row this viewer has
	// painted. The first snapshot reconciles because nothing was painted before it.
	deliver(openFrame(1, true));
	deliver(snapshotFrame(2, { cursor: "r2", entries: rows, liveEvents: [] }));
	await pump();
	assert.deepEqual(panel.ids(), rows.map(recordIdOf));
	assert.equal(historyReads(), 1, "the cold snapshot reads");

	// A reconnect in which nothing durable was missed. The page is the tail again,
	// its newest row is already on screen, and it EXTENDS PAST the published
	// cursor — which is the one thing a page read `through_id=<cursor>` can never
	// do. There is nothing between the two to fetch.
	deliver(openFrame(9, true));
	deliver(snapshotFrame(10, { cursor: "r2", entries: rows, liveEvents: [] }));
	await pump();
	assert.equal(
		historyReads(),
		1,
		"a page that reaches the painted tail is not re-read on the owner",
	);
	assert.deepEqual(panel.ids(), rows.map(recordIdOf));
});

test("a page that stops at the cursor still reads, and the read still closes the gap", async () => {
	const rows = [
		userRow("r1", 100, "Start the turn."),
		assistantRow("r2", 101, "Working on it."),
		assistantRow("r3", 102, "One more paragraph."),
	];
	const transcript = makeTranscript(rows);
	reset({ transcript });
	const panel = await mount();

	// The cursor-bounded shape: the page ends AT the owner's watermark, which is
	// the shape this read was written for and the one the skip must refuse (the
	// reader cannot tell a stale cursor from a current one when the two agree).
	deliver(openFrame(1, true));
	deliver(snapshotFrame(2, { cursor: "r3", entries: rows, liveEvents: [] }));
	await pump();
	assert.deepEqual(panel.ids(), rows.map(recordIdOf));

	// Rows written while this reader was on another conversation: they are durable
	// now, and nothing delivered to this viewer carried them.
	transcript.rows.push(
		assistantRow("r4", 103, "Row written while away."),
		toolRow("r5", 104, "call-2", "read", "more output"),
	);

	deliver(openFrame(9, true));
	deliver(snapshotFrame(10, { cursor: "r3", entries: rows, liveEvents: [] }));
	await pump();
	assert.equal(historyReads(), 2, "a page ending at the cursor is read");
	assert.deepEqual(
		panel.ids(),
		transcript.rows.map(recordIdOf),
		"and the read is what puts the rows written while away on screen",
	);
});

/*
 * B-F9: THE DUPLICATE PAGE. A backend that stamps `cold_reason` on its snapshot
 * (local-operator 93542f91 and later, which descends from the b25ee8b4 fix that
 * reads the page from the journal's tail) serves a page that IS the tail by
 * contract, so the `/history` read every open used to follow it with was the
 * same 100 rows a second time, serially, before first paint. The first case is
 * the saving; the second is its edge - an EMPTY page still reads, whatever the
 * token says, because empty is the contract's "reconcile through /history".
 */
test("a journal-tail snapshot is painted from its own page, with no /history read", async () => {
	const rows = [
		userRow("r1", 100, "Start the turn."),
		assistantRow("r2", 101, "Working on it."),
		assistantRow("r3", 102, "One more paragraph."),
	];
	reset({ transcript: makeTranscript(rows) });
	const panel = await mount();

	// A cold open with NOTHING painted yet, the case that always read before:
	// the cursor even agrees with the newest row, the shape the cut-at-cursor
	// guard refuses on an older backend.
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "r3",
			entries: rows,
			liveEvents: [],
			coldReason: "no-runtime",
		}),
	);
	await pump();
	assert.deepEqual(panel.ids(), rows.map(recordIdOf));
	assert.equal(historyReads(), 0, "the snapshot's own page is the tail");
});

/*
 * THE LIVE OWNER, which is the case the duplicate is actually paid in (agent
 * review round 1, F2). A live owner's snapshot carries `cold_reason: null`: the
 * backend merges `_cold_fields()` into every snapshot and that field is only a
 * string when the facade is cold. A cold facade's page is EMPTY today, so the
 * live owner is the one frame shape with a non-empty tail page - and a predicate
 * that tested `typeof cold_reason === "string"` refused exactly it. The key's
 * PRESENCE is the version probe; `null` must skip the read the same as a token.
 */
test("a live owner's snapshot (cold_reason: null) is painted from its own page, with no /history read", async () => {
	const rows = [
		userRow("r1", 100, "Start the turn."),
		assistantRow("r2", 101, "Working on it."),
		assistantRow("r3", 102, "One more paragraph."),
	];
	reset({ transcript: makeTranscript(rows) });
	const panel = await mount();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "r3",
			entries: rows,
			liveEvents: [],
			coldReason: null,
		}),
	);
	await pump();
	assert.deepEqual(panel.ids(), rows.map(recordIdOf));
	assert.equal(
		historyReads(),
		0,
		"a null cold_reason still proves a journal-tail backend",
	);
});

// One long turn, two raw rows per call. The trailing no_reply closes quietly
// and is deliberately absent from the read count. Streaming pages do not carry
// ordinals, and the indexed projection can use an entirely different start id.
function sparsePage(start, end, { indexed = false, quiet = true } = {}) {
	const closes = quiet && end === 1122;
	const rows = end - start + 1;
	const count = rows / 2 - Number(closes);
	return {
		entries: [],
		has_more: true,
		cursor_missing: false,
		next_before_id: `row-${start}`,
		condensed: true,
		condensed_state: indexed ? "indexed" : "streaming",
		journal_order_state: indexed ? "ready" : "building",
		...(indexed ? { journal_generation: "journal" } : {}),
		collapsed_segments: [
			{
				id: `seg-span:row-${start}`,
				span_start_id: `row-${start}`,
				span_end_id: `row-${end}`,
				first_id: `tool:call-${start + 1}`,
				first_seq: indexed ? start : null,
				last_seq: indexed ? end : null,
				first_ts: 100,
				last_ts: 100,
				run_key: "answer",
				segment_key: "seg:answer",
				row_count: rows,
				paintable_count: rows / 2,
				saw_work: true,
				is_step: true,
				closes_quietly: closes,
				action_count: count,
				failed_count: 0,
				action_buckets: [{ name: "read", count }],
				partial: start > 243,
				complete: true,
			},
		],
	};
}

const readsIn = (state) =>
	state.records.reduce((sum, row) => sum + (row.actionCount ?? 0), 0);

test("a current segment-only snapshot goes straight to contiguous earlier pages", async () => {
	reset({ transcript: makeTranscript([]) });
	const pages = new Map([
		[undefined, sparsePage(621, 1122)],
		["row-1041", sparsePage(707, 1040)],
		["row-707", sparsePage(243, 706)],
	]);
	globalThis.__gapTail = ({ beforeId }) => pages.get(beforeId);
	const panel = await mountWithJournalOrder(undefined, true);
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "row-1122",
			coldReason: null,
			streaming: false,
			openFrame: sparsePage(1041, 1122),
		}),
	);
	await pump();
	assert.equal(historyReads(), 0);
	assert.equal(readsIn(panel.handle().transcript), 40);
	for (const expected of [207, 439]) {
		assert.equal(await panel.handle().loadOlder(), true);
		await pump();
		assert.equal(readsIn(panel.handle().transcript), expected);
	}
	assert.deepEqual(
		olderReads().map((r) => r.beforeId),
		["row-1041", "row-707"],
	);
	deliver(openFrame(3, true));
	deliver(
		snapshotFrame(4, {
			cursor: "row-1122",
			coldReason: null,
			streaming: false,
			openFrame: sparsePage(243, 1122, { indexed: true }),
		}),
	);
	await pump();
	assert.equal(readsIn(panel.handle().transcript), 439);
	assert.deepEqual(panel.ids(), ["seg-span:row-243"]);
	assert.equal(historyReads(), 2, "no duplicate tail on open or reopen");
	assert.equal(panel.handle().transcript.oldestId, "row-243");
});

async function deliverSpanPage(seq, page, cursor = "row-1122") {
	deliver(openFrame(seq, true));
	deliver(
		snapshotFrame(seq + 1, {
			cursor,
			coldReason: null,
			streaming: false,
			openFrame: page,
		}),
	);
	await pump();
}

for (const depth of [0, 1, 2]) {
	test(`indexed quiet return after ${depth} earlier pages counts the turn once`, async () => {
		reset({ transcript: makeTranscript([]) });
		const earlier = new Map([
			["row-1041", sparsePage(707, 1040)],
			["row-707", sparsePage(243, 706)],
		]);
		globalThis.__gapTail = ({ beforeId }) => earlier.get(beforeId);
		let session = SESSION_A;
		const panel = await mountWithJournalOrder(() => session, true);
		await deliverSpanPage(1, sparsePage(1041, 1122));
		for (let i = 0; i < depth; i++) {
			assert.equal(await panel.handle().loadOlder(), true);
			await pump();
		}
		const held = panel.ids();
		for (session of [SESSION_B, SESSION_A]) {
			panel.rerender();
			await pump();
		}
		assert.deepEqual(panel.ids(), held, "the switch restored the cached cuts");
		// A warm subscription omits orderIds for prewarm adoption. Supply only
		// actual lookup answers, never a manufactured end for the middle piece.
		const full = sparsePage(243, 1122, { indexed: true });
		full.entries.push({
			...userRow("question", 99, "Read everything."),
			journal_seq: 242,
		});
		full.next_before_id = "question";
		full.has_more = false;
		const ordinals = { "row-243": 243, "row-707": 707, "row-1041": 1041 };
		const owner = ({ orderIds }) => ({
			...full,
			journal_ordinals: Object.fromEntries(
				orderIds.map((id) => [id, ordinals[id]]),
			),
		});
		globalThis.__gapTail = owner;
		globalThis.__gapGet = (req) =>
			snapshotFrame(15, { cursor: "row-1122", openFrame: owner(req) });
		await deliverSpanPage(3, full);
		assert.equal(readsIn(panel.handle().transcript), 439);
		assert.deepEqual(panel.ids(), ["question", "seg-span:row-243"]);
		await deliverSpanPage(5, { ...full, journal_ordinals: ordinals });
		assert.equal(readsIn(panel.handle().transcript), 439);
		assert.equal(panel.handle().transcript.oldestId, "question");
		assert.equal(
			historyReads(),
			depth + Number(depth < 2),
			"only disjoint starts need one tail repair",
		);
	});
}

test("a streaming cut needs two current coordinates and its upper bound cannot prove reverse coverage", () => {
	const middle = applyHistoryPage(EMPTY_TRANSCRIPT, sparsePage(707, 1040), {
		pagedBefore: "row-1041",
	});
	const start = { "row-707": 706 };
	const before = { "row-1041": 1040 };
	const authority = { authoritative: true };
	const project = (
		state,
		ordinals,
		page = sparsePage(243, 1122, { indexed: true }),
	) =>
		applyHistoryPage(state, { ...page, journal_ordinals: ordinals }, authority);
	const cut = "seg-span:row-707";
	const merged = project(middle, { ...start, ...before });
	assert.deepEqual(ids(merged), ["seg-span:row-243"]);
	assert.equal(merged.records[0].sourceEntryId, undefined);
	assert.equal(merged.journalPositions.has("row-1040"), false);
	for (const unresolved of [start, before, { ...start, "row-1041": 1300 }]) {
		assert.ok(project(middle, unresolved).index.has(cut));
	}
	const inner = sparsePage(801, 900, { indexed: true });
	assert.ok(
		project(middle, { ...start, ...before }, inner).index.has(
			"seg-span:row-801",
		),
	);
	// A domain rotation drops the old boundary, even when the same raw ids
	// are still on screen. The new start alone is not sufficient.
	const facts = { entries: [], has_more: true, journal_order_state: "ready" };
	const old = project(middle, before, { ...facts, journal_generation: "old" });
	const fresh = project(old, start, {
		...facts,
		journal_generation: "journal",
	});
	assert.ok(project(fresh, start).index.has(cut));
});

// Core chunks a disclosure by 400 raw rows, not 400 paintable tools. Keep
// the assistant shells so a lost suffix or an orphaned command is observable.
function spanChunk({ fromId, toId, afterId }) {
	const start = afterId
		? Number(afterId.slice(4)) + 1
		: Number(fromId.slice(4));
	const last = Number(toId.slice(4));
	const end = Math.min(start + 399, last);
	const entries = [];
	for (let n = start; n <= end; n += 2) {
		const call = `call-${n + 1}`;
		entries.push(
			{
				...row(`row-${n}`, 100, {
					role: "assistant",
					kind: "message",
					content: [],
					stop_reason: "toolUse",
					tool_calls: [
						{ id: call, name: "read", arguments: { path: `f-${n}` } },
					],
				}),
				journal_seq: n,
			},
			{
				...toolRow(`row-${n + 1}`, 100, call, "read", `file ${n}`),
				journal_seq: n + 1,
			},
		);
	}
	return {
		journal_order_state: "ready",
		journal_generation: "journal",
		entries,
		has_more_in_span: end < last,
		next_after_id: end < last ? `row-${end}` : null,
		remaining_rows: last - end,
	};
}

function disclosurePages() {
	const tail = sparsePage(453, 1122, { quiet: false });
	const head = sparsePage(243, 452, { quiet: false });
	const full = sparsePage(243, 1122, { indexed: true, quiet: false });
	const opener = userRow("question", 99, "Read the files.");
	const answer = assistantRow("answer", 101, "Done.");
	tail.entries.push(answer);
	head.entries.push(opener);
	full.entries.push(
		{ ...opener, journal_seq: 242 },
		{ ...answer, journal_seq: 1123 },
	);
	head.next_before_id = full.next_before_id = "question";
	head.has_more = full.has_more = false;
	return { head, tail, full };
}

for (const mode of ["complete", "partial", "byte only", "intact"]) {
	test(`indexed disclosure on paint return: ${mode}`, async () => {
		reset({ transcript: makeTranscript([]) });
		let session = SESSION_A;
		const { full } = disclosurePages();
		globalThis.__gapTail = () => full;
		const panel = await mountWithJournalOrder(() => session, true);
		await deliverSpanPage(1, full, "answer");
		const span = () => panel.row("seg-span:row-243");
		const expand = async (after) => {
			assert.ok(span(), "the owner must be reachable");
			assert.equal(span().continuationAfterId, after);
			await panel.handle().expandSpan("row-243", "row-1122", after);
			await pump();
		};
		const small = mode === "byte only" || mode === "intact";
		// Same two small chunks, each below the wire cap. Only the output
		// weight differs, isolating the byte ceiling from the row ceiling.
		globalThis.__gapSpan = (request) => {
			const chunk = spanChunk(request);
			if (!small) return chunk;
			chunk.entries = chunk.entries.slice(0, 80);
			chunk.next_after_id = chunk.entries.at(-1).id;
			chunk.remaining_rows = 1122 - Number(chunk.next_after_id.slice(4));
			if (mode === "byte only") {
				for (const { payload } of chunk.entries) {
					if (payload.role === "tool")
						payload.content[0].text += "x".repeat(28 * 1024);
				}
			}
			return chunk;
		};
		await expand();
		if (small) await expand("row-322");
		if (mode === "complete") {
			await expand("row-642");
			await expand("row-1042");
		}
		const leaveCount = panel.ids().length;
		if (small) assert.ok(leaveCount < 200);
		session = SESSION_B;
		panel.rerender();
		await pump();
		assert.deepEqual(panel.ids(), []);
		const paint = readPaint(SESSION_A);
		const retained = paint.transcript.records;
		const tools = retained.filter((r) => r.kind === "tool");
		assert.ok(tools.length > 0 && retained.length <= 200);
		const bytes = Buffer.byteLength(JSON.stringify(retained));
		assert.equal(__paintCacheStats().bytes, bytes);
		assert.ok(bytes <= 2 * 1024 * 1024);
		const intact = mode === "intact";
		assert.equal(retained.length === leaveCount, intact);
		if (!intact) {
			assert.equal(paint.transcript.oldestId, null);
			assert.equal(paint.streamEpoch, undefined);
			assert.equal(paint.lastSeq, undefined);
			assert.equal(paint.deltaResumeEligible, undefined);
			assert.equal(paint.complete, false);
		}
		session = SESSION_A;
		panel.rerender();
		await pump();
		// Switch away a second time before the first owner frame. This write
		// did not itself trim anything; it must not certify a damaged seed.
		for (session of [SESSION_B, SESSION_A]) {
			panel.rerender();
			await pump();
		}
		assert.deepEqual(
			panel.ids(),
			retained.map((r) => r.id),
		);
		assert.equal(__paintCacheStats().bytes, bytes);
		if (!intact) assert.equal(readPaint(SESSION_A).lastSeq, undefined);
		await deliverSpanPage(3, full, "answer");
		assert.equal(readsIn(panel.handle().transcript), 440);
		assert.ok(tools.every((r) => span().hydratedIds.includes(r.id)));
		globalThis.__gapSpan = spanChunk;
		for (const after of intact
			? ["row-402", "row-802"]
			: [undefined, "row-642", "row-1042"]) {
			await expand(after);
			assert.equal(new Set(panel.ids()).size, panel.ids().length);
		}
		await deliverSpanPage(5, full, "answer");
		assert.equal(span(), undefined);
		assert.deepEqual(
			panel.ids().filter((id) => id.startsWith("tool:")),
			Array.from({ length: 440 }, (_, i) => `tool:call-${244 + i * 2}`),
		);
		assert.equal(await panel.handle().loadOlder(), false);
	});
}

test("a paint cut belongs only to its exact indexed owner, not a neighbor or another generation", () => {
	reset({ transcript: makeTranscript([]) });
	const { full } = disclosurePages();
	const segment = (first, last) =>
		sparsePage(first, last, { indexed: true, quiet: false })
			.collapsed_segments[0];
	const split = {
		...full,
		collapsed_segments: [segment(243, 1042), segment(1043, 1122)],
	};
	const authority = { authoritative: true };
	let state = applyHistoryPage(EMPTY_TRANSCRIPT, split, authority);
	for (const [fromId, toId, afterId] of [
		["row-243", "row-1042"],
		["row-243", "row-1042", "row-642"],
		["row-1043", "row-1122"],
	]) {
		state = hook.applyHistorySpan(
			state,
			fromId,
			spanChunk({ fromId, toId, afterId }),
		);
	}
	const scroll = { pinned: false, id: "tool:call-1000", offsetPx: -7 };
	writePaint(SESSION_A, { transcript: state, scroll });
	const paint = readPaint(SESSION_A);
	assert.deepEqual(paint.scroll, scroll);
	const seed = paint.transcript;
	const merged = applyHistoryPage(seed, split, authority);
	assert.equal(readsIn(merged), 400);
	assert.ok(merged.index.has(scroll.id));
	assert.ok(merged.index.has("tool:call-1122"));
	assert.ok(!merged.index.has("seg-span:row-1043"));
	// Stop inside the marked suffix, before the intact neighbor can veto
	// this replacement itself. Matching just the start would admit it.
	const shorter = { ...full, collapsed_segments: [segment(243, 1040)] };
	assert.equal(readsIn(applyHistoryPage(seed, shorter, authority)), 0);
	assert.equal(
		readsIn(applyHistoryPage(seed, split, { statedByOwner: false })),
		0,
	);
	const stale = { ...split, journal_generation: "other" };
	assert.equal(readsIn(applyHistoryPage(seed, stale)), 0);
	const rotated = applyHistoryPage(seed, stale, authority);
	assert.equal(readsIn(rotated), 440);
	assert.ok(rotated.records.every((r) => !r.hydratedIds && !r.spanOrigin));
	// A real raw admission in this range still outranks the disclosure.
	const entry = spanChunk({ fromId: "row-243", toId: "row-244" }).entries.at(
		-1,
	);
	const raw = applyHistoryPage(
		seed,
		{ ...split, entries: [entry], collapsed_segments: [] },
		authority,
	);
	assert.ok(raw.index.has("tool:call-244"));
	assert.equal(readsIn(applyHistoryPage(raw, split, authority)), 0);
});

for (const order of ["head first", "tail first", "already committed"]) {
	test(`disclosure survives indexed replacement: ${order}`, async () => {
		reset({ transcript: makeTranscript([]) });
		const { head, tail, full } = disclosurePages();
		full.journal_ordinals = { "row-243": 243, "row-453": 453 };
		globalThis.__gapTail = ({ beforeId }) =>
			beforeId === "row-453" ? head : full;
		globalThis.__gapGet = () =>
			snapshotFrame(15, {
				cursor: "answer",
				openFrame: full,
				coldReason: null,
				streaming: false,
			});
		const pending = [];
		globalThis.__gapSpan = (request) =>
			new Promise((resolve) => pending.push({ request, resolve }));
		const panel = await mountWithJournalOrder(undefined, true);
		await deliverSpanPage(1, tail, "answer");
		assert.equal(await panel.handle().loadOlder(), true);
		await pump();
		const expand = (span) =>
			panel
				.handle()
				.expandSpan(span.spanStartId, span.spanEndId, span.continuationAfterId);
		const flights = panel
			.handle()
			.transcript.records.filter((r) => r.kind === "collapsed_segment")
			.map(expand);
		assert.deepEqual(
			pending.map(({ request }) => [request.fromId, request.toId]),
			[
				["row-243", "row-452"],
				["row-453", "row-1122"],
			],
		);
		if (order !== "already committed") await deliverSpanPage(3, full, "answer");
		if (order === "tail first") pending.reverse();
		for (const { request, resolve } of pending) {
			resolve(spanChunk(request));
			await pump();
		}
		await Promise.all(flights);
		if (order === "already committed") await deliverSpanPage(3, full, "answer");
		const tools = () =>
			panel.handle().transcript.records.filter((r) => r.kind === "tool");
		assert.equal(tools().length, 305);
		const more = panel.row("seg-span:row-453");
		if (more) {
			assert.equal(more.continuationAfterId, "row-852");
			assert.equal(more.remainingRows, 270);
			globalThis.__gapSpan = spanChunk;
			await expand(more);
		}
		await deliverSpanPage(5, full, "answer");
		assert.equal(tools().length, 440);
		assert.ok(more, "the continued suffix was reachable");
		assert.deepEqual(
			tools().map((r) => r.id),
			Array.from({ length: 440 }, (_, i) => `tool:call-${244 + i * 2}`),
		);
		assert.equal(panel.row("tool:call-1122").args.path, "f-1121");
		assert.equal(readsIn(panel.handle().transcript), 0);
	});
}

test("indexed disclosure recovers the prefix while earlier and suffix reads are pending", async () => {
	reset({ transcript: makeTranscript([]) });
	const { head, tail, full } = disclosurePages();
	full.journal_ordinals = { "row-453": 453, answer: 1123 };
	const earlier = Promise.withResolvers();
	const suffix = Promise.withResolvers();
	const owner = Promise.withResolvers();
	globalThis.__gapTail = ({ beforeId }) => (beforeId ? earlier.promise : full);
	globalThis.__gapSpan = async (request) => {
		await (request.fromId === "row-453" ? suffix : owner).promise;
		return spanChunk(request);
	};
	const panel = await mountWithJournalOrder(undefined, true);
	await deliverSpanPage(1, tail, "answer");
	const loading = panel.handle().loadOlder();
	const expand = panel.handle().expandSpan;
	const old = expand("row-453", "row-1122");
	await pump();
	assert.equal(olderReads().at(-1).beforeId, "row-453");
	assert.equal(resyncCanonicalSession(SESSION_A), true);
	await pump();
	await deliverSpanPage(3, full, "answer");
	assert.deepEqual(panel.ids(), ["question", "seg-span:row-243", "answer"]);
	const pending = expand("row-243", "row-1122");
	assert.deepEqual(
		requests
			.filter((r) => r.op === "sessions.historySpan")
			.map((r) => r.fromId),
		["row-453", "row-243"],
	);
	suffix.resolve();
	earlier.resolve(head);
	assert.equal(await old, null);
	assert.equal(await loading, false);
	assert.equal(expand("row-243", "row-1122"), pending);
	owner.resolve();
	await pending;
	globalThis.__gapSpan = spanChunk;
	for (const after of ["row-642", "row-1042"]) {
		await pump();
		assert.equal(panel.row("seg-span:row-243").continuationAfterId, after);
		await expand("row-243", "row-1122", after);
	}
	await deliverSpanPage(5, full, "answer");
	assert.deepEqual(
		panel.ids().filter((id) => id.startsWith("tool:")),
		Array.from({ length: 440 }, (_, i) => `tool:call-${244 + i * 2}`),
	);
	assert.equal(readsIn(panel.handle().transcript), 0);
	assert.equal(panel.row("tool:call-244").output, "file 243");
	assert.equal(panel.row("tool:call-1122").output, "file 1121");
	assert.equal(await panel.handle().loadOlder(), false);
});

test("a pending suffix needs proof of a strictly earlier indexed start", () => {
	const { tail, full } = disclosurePages();
	const held = applyHistoryPage(EMPTY_TRANSCRIPT, tail, {
		authoritative: true,
	});
	const options = {
		authoritative: true,
		expandingSpans: new Map([["row-453", { spanEndId: "row-1122" }]]),
	};
	for (const seq of [undefined, 242, 243, 1123]) {
		const page = { ...full, journal_ordinals: { "row-453": seq } };
		const merged = applyHistoryPage(held, page, options);
		assert.ok(merged.index.has("seg-span:row-453"));
		assert.ok(!merged.index.has("seg-span:row-243"));
	}
});

test("a refused disclosure releases only its own bounds for the next projection", async () => {
	reset({ transcript: makeTranscript([]) });
	const suffix = sparsePage(453, 1122, { indexed: true });
	const full = sparsePage(243, 1122, { indexed: true });
	full.has_more = false;
	globalThis.__gapTail = () => full;
	const response = Promise.withResolvers();
	globalThis.__gapSpan = () => response.promise;
	const panel = await mountWithJournalOrder(undefined, true);
	await deliverSpanPage(1, suffix);
	const expand = panel.handle().expandSpan;
	const flight = expand("row-453", "row-1122");
	assert.equal(expand("row-453", "row-1122"), flight);
	assert.equal(await expand("row-453", "row-900"), null);
	await deliverSpanPage(3, full);
	assert.deepEqual(panel.ids(), ["seg-span:row-453"]);
	response.reject(new Error("read refused"));
	await assert.rejects(flight, { message: "read refused" });
	await deliverSpanPage(5, full);
	assert.deepEqual(panel.ids(), ["seg-span:row-243"]);
});

for (const reason of ["switch", "unmount", "rotation", "clear"]) {
	test(`a stale disclosure cannot consume or unblock a new span after ${reason}`, async () => {
		reset({ transcript: makeTranscript([]) });
		let session = SESSION_A;
		let panel = await mountWithJournalOrder(() => session, true);
		const initial = sparsePage(243, 452, { indexed: true });
		await deliverSpanPage(1, initial, "row-452");
		assert.equal(panel.handle().transcript.journalGeneration, "journal");
		const first = Promise.withResolvers();
		globalThis.__gapSpan = () => first.promise;
		const expand = () => panel.handle().expandSpan("row-243", "row-452");
		const abandoned = expand();
		if (reason === "switch") {
			for (session of [SESSION_B, SESSION_A]) {
				panel.rerender();
				await pump();
			}
		} else if (reason === "unmount") {
			panel.unmount();
			panel = await mountWithJournalOrder(() => session, true);
			assert.deepEqual(panel.ids(), ["seg-span:row-243"]);
		} else if (reason === "clear") {
			panel.handle().clearView();
		} else {
			resyncCanonicalSession(SESSION_A);
			await pump();
			await deliverSpanPage(
				3,
				{ ...initial, journal_generation: "new" },
				"row-452",
			);
			assert.equal(panel.handle().transcript.journalGeneration, "new");
		}
		const next = Promise.withResolvers();
		globalThis.__gapSpan = () => next.promise;
		const retry = reason === "clear" ? null : expand();
		assert.notEqual(retry, abandoned);
		const page = spanChunk({ fromId: "row-243", toId: "row-452" });
		first.resolve(page);
		assert.equal(await abandoned, null);
		assert.ok(!panel.row("tool:call-244"));
		if (!retry) {
			assert.deepEqual(panel.ids(), []);
			return;
		}
		assert.equal(expand(), retry, "old cleanup did not erase the new flight");
		next.resolve({
			...page,
			journal_generation: panel.handle().transcript.journalGeneration,
		});
		await retry;
		assert.ok(panel.row("tool:call-452"));
	});
}

test("one indexed turn supersedes both streaming pieces without losing held rows", () => {
	const tail = sparsePage(453, 1122, { quiet: false });
	tail.entries.push(assistantRow("answer", 101, "Done."));
	let state = applyHistoryPage(EMPTY_TRANSCRIPT, tail, {
		authoritative: true,
	});
	assert.equal(readsIn(state), 335);
	const older = sparsePage(243, 452, { quiet: false });
	older.entries.push(userRow("question", 99, "Read the files."));
	older.next_before_id = "question";
	state = applyHistoryPage(state, older, { pagedBefore: "row-453" });
	assert.equal(readsIn(state), 440);
	const indexed = sparsePage(243, 1122, { indexed: true, quiet: false });
	state = applyHistoryPage(state, indexed, { authoritative: true });
	assert.equal(readsIn(state), 440);
	assert.deepEqual(ids(state), ["question", "seg-span:row-243", "answer"]);
});

test("a competing head cut cannot consume the next before_id; a complete span owns its covered cursor", () => {
	const authority = { authoritative: true };
	const tail = sparsePage(1041, 1122);
	const open = applyHistoryPage(EMPTY_TRANSCRIPT, tail, authority);
	const repair = applyHistoryPage(open, sparsePage(621, 1122), authority);
	assert.deepEqual(ids(repair), ids(open));
	assert.equal(repair.oldestId, "row-1041");
	const complete = applyHistoryPage(repair, sparsePage(243, 1122), authority);
	assert.equal(complete.oldestId, "row-243");
	assert.equal(readsIn(complete), 439);
	// Reopen, then an older read dispatched before the replacement arrived.
	const reopen = applyHistoryPage(complete, tail, authority);
	const late = applyHistoryPage(reopen, sparsePage(243, 1040));
	assert.equal(readsIn(late), 439);
	assert.equal(late.oldestId, "row-243");
	assert.deepEqual(ids(late), ["seg-span:row-243"]);
});

test("indexed containment uses actual ordinals and keeps unrelated and partially expanded rows", () => {
	const authority = { authoritative: true };
	const page = (a, b) => sparsePage(a, b, { indexed: true });
	const old = page(101, 200);
	old.collapsed_segments.push(...page(501, 600).collapsed_segments);
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, old, authority);
	const full = page(243, 1122);
	const merged = applyHistoryPage(state, full, authority);
	assert.deepEqual(ids(merged), ["seg-span:row-101", "seg-span:row-243"]);
	assert.equal(merged.oldestId, "row-101");
	assert.deepEqual(
		ids(applyHistoryPage(merged, page(501, 600), authority)),
		ids(merged),
	);
	// Cold/ready projections of identical boundaries need not count silent
	// bookkeeping the same way. The new owner's exact facts must still land.
	const refresh = page(243, 1122);
	refresh.collapsed_segments[0].row_count--;
	assert.equal(
		applyHistoryPage(merged, refresh, authority).records.at(-1).rowCount,
		879,
	);
	const expanded = hook.applyHistorySpan(state, "row-501", {
		entries: [toolRow("row-502", 100, "call-502", "read", "result")],
		has_more_in_span: true,
		next_after_id: "row-502",
		remaining_rows: 98,
	});
	const after = applyHistoryPage(expanded, full, authority);
	assert.deepEqual(ids(after), ids(expanded));
	assert.ok(after.index.has("tool:call-502"));
	assert.equal(
		after.records[after.index.get("seg-span:row-501")].continuationAfterId,
		"row-502",
	);
});

test("a segment-only legacy, unsupported, or cursor-missing snapshot still reads back", async () => {
	for (const variant of ["legacy", "unsupported", "cursor_missing"]) {
		reset({ transcript: makeTranscript([]) });
		const page = sparsePage(1041, 1122);
		if (variant === "unsupported") page.condensed_state = "unsupported";
		if (variant === "cursor_missing") page.cursor_missing = true;
		globalThis.__gapTail = () => sparsePage(243, 1122);
		const panel = await mountWithJournalOrder(undefined, true);
		deliver(openFrame(1, true));
		deliver(
			snapshotFrame(2, {
				cursor: "row-1122",
				coldReason: variant === "legacy" ? undefined : null,
				streaming: false,
				openFrame: page,
			}),
		);
		await pump();
		assert.equal(historyReads(), 1, variant);
		assert.equal(readsIn(panel.handle().transcript), 439, variant);
	}
});

test("an empty journal-tail snapshot still reads its one page", async () => {
	const rows = [
		userRow("r1", 100, "Start the turn."),
		assistantRow("r2", 101, "Working on it."),
	];
	reset({ transcript: makeTranscript(rows) });
	const panel = await mount();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: null,
			entries: [],
			liveEvents: [],
			coldReason: "no-runtime",
		}),
	);
	await pump();
	assert.equal(historyReads(), 1, "empty means reconcile through /history");
	assert.deepEqual(panel.ids(), rows.map(recordIdOf));
});

/*
 * #876: THE REOPEN WHOSE CACHED BLOCK SITS BEHIND THE JOURNAL-TAIL PAGE.
 *
 * The reported session: this window had shown the conversation (its paint
 * cache held the rows up to record N), the reader spent hours elsewhere while
 * the conversation advanced (N+1.. became durable), and the return arrived as
 * a journal-tail snapshot — `cold_reason` present, the page read from the
 * journal's tail, its newest row past the published cursor. The page is
 * correct and the cache is correct, and the hours between them were neither:
 * the gate deferred the reconcile ("the page IS the journal tail") without
 * asking whether the page CONNECTS to what the pane holds, and the read that
 * would have closed the seam never happened.
 *
 * The driver below runs that sequence through the shipped hook: open, paint,
 * leave (the unmount is what writes the paint), advance, return. The cases
 * assert on the transcript — every held row and every row written while away,
 * in journal order, no duplicates — and on the reads the closure costs, so
 * the companion case refuses a fix that reads for a page that already
 * connects.
 */
const REOPEN_TOTAL = 400;
const REOPEN_PAGE = SNAPSHOT_PAGE;

/** Rows N+1..M in the same journal shape `longConversation` builds. */
function grow(transcript, from, to) {
	for (let i = from; i <= to; i++) {
		transcript.rows.push(
			i % 3 === 1
				? userRow(`r${i}`, 100 + i, `User row ${i}`)
				: i % 3 === 2
					? assistantRow(`r${i}`, 100 + i, `Assistant row ${i}`)
					: toolRow(`r${i}`, 100 + i, `call-${i}`, "read", `output ${i}`),
		);
	}
}

/*
 * The driver's knobs, each one a way the RETURN can differ from the plain
 * journal-tail reopen:
 *
 *  - `total`: the journal's length when the window first looked at it;
 *  - `historyFaults`: `/history` read indexes that reject (the visit-1 snapshot
 *    reads nothing, so an index is a read of the RETURN's walk);
 *  - `echoId`: a send admitted after the remount, before the snapshot, whose
 *    owner row is the newest journal row (the send landed while away);
 *  - `returnPage` / `visitPage`: the snapshot the return (or the first visit)
 *    delivers, when it is not the plain journal-tail page (an older backend's
 *    cut-at-cursor page, a seed with an unlabelled call), given the journal as
 *    it stands at that moment. It returns `{ cursor, entries, coldReason?,
 *    liveEvents? }`.
 *  - `replay`: `{ kind, split, id? }` - the reconnect replay of the journal's
 *    NEWEST row (`kind` assistant | user | tool), delivered as live events
 *    between the open frame and the snapshot; `split` puts it in a flush of its
 *    own BEFORE the snapshot (the shape #876's R4-2 measured), otherwise both
 *    ride one flush. `id` names a row the pane ALREADY holds instead (a replayed
 *    event on a held row), which leaves the journal as it was. `switchAway`
 *    leaves the conversation for another one and comes back AFTER the replay's
 *    flush and BEFORE the snapshot (the paint cache round trip of review round
 *    1's R1-1).
 */
async function driveCachedReopen({
	away,
	total = REOPEN_TOTAL,
	historyFaults = [],
	echoId = null,
	returnPage = null,
	visitPage = null,
	replay = null,
	switchAway = false,
}) {
	const base = longConversation({ awayRows: 0, total });
	const transcript = makeTranscript(base.rows);
	reset({ transcript, historyFaults });

	const runtime = makeRuntime();
	let sessionId = SESSION_A;
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(sessionId, Boolean(sessionId));
		return handle;
	};
	runtime.rerender();
	assert.equal(subscriptions.length, 1, "the panel subscribes on mount");

	// Visit 1: a journal-tail page (the modern owner's shape), the published
	// cursor behind it — the open that paints the tail without a second read.
	const firstPage = visitPage
		? visitPage(transcript)
		: {
				cursor: transcript.rows[transcript.rows.length - REOPEN_PAGE - 1].id,
				entries: transcript.tail(REOPEN_PAGE).entries,
				coldReason: null,
			};
	deliver(openFrame(1, true));
	deliver(snapshotFrame(2, { liveEvents: [], ...firstPage }));
	await pump();
	assert.deepEqual(
		ids(handle.transcript),
		firstPage.entries.map(recordIdOf),
		"the first visit paints its page",
	);
	const readsAfterVisit1 = historyReads();

	// Leave: the panel's identity changes, the stream closes, and the unmount's
	// cleanup is what writes this conversation's paint. The journal advances
	// while no stream of this client is open.
	sessionId = SESSION_B;
	runtime.rerender();
	await pump();
	assert.equal(subscriptions[0].disposed, true, "leaving closes the stream");
	grow(transcript, total + 1, total + away);
	let replayFrames = [];
	if (replay) {
		const at = total + away;
		const stamp = 100 + at;
		if (replay.id) {
			// A replayed event on a row the pane already holds: nothing new on the pane.
			replayFrames = assistantFrames(replay.id);
		} else if (replay.kind === "assistant") {
			transcript.rows[transcript.rows.length - 1] = assistantRow(
				"a-live",
				stamp,
				"a-live done",
			);
			replayFrames = assistantFrames("a-live");
		} else if (replay.kind === "user") {
			transcript.rows[transcript.rows.length - 1] = userRow(
				"u-live",
				stamp,
				"u-live text",
			);
			replayFrames = [
				{
					type: "message_start",
					message: {
						id: "u-live",
						role: "user",
						content: [{ type: "text", text: "u-live text" }],
					},
				},
			];
		} else {
			transcript.rows[transcript.rows.length - 1] = toolRow(
				"r-tool-live",
				stamp,
				"c-live",
				"bash",
				"ok",
			);
			replayFrames = [startFrameFor("c-live"), endFrameFor("c-live")];
		}
	}
	if (echoId !== null) {
		// The message the user sends after returning is journaled under the id the
		// app minted for it (the admission request id), as the NEWEST row.
		transcript.rows[transcript.rows.length - 1] = userRow(
			echoId,
			100 + total + away,
			"sent after returning",
		);
	}

	// Return: a fresh subscription, a fresh journal-tail page, and — when the
	// away window is wider than that page — a seam between the page and the
	// cached block that only a read reaching back to the block can close.
	sessionId = SESSION_A;
	runtime.rerender();
	if (echoId !== null) {
		// Painted through the app's own registry, as the composer's press does,
		// and flushed by the stream's open frame so the pane's painted index
		// holds the echo BEFORE the snapshot arrives - a stale cached paint with
		// an unconfirmed send on top of it.
		paintPendingSend(SESSION_A, {
			id: echoId,
			text: "sent after returning",
			images: [],
		});
		deliver(openFrame(8, true));
		await pump();
		assert.ok(
			handle.transcript.records.some(
				(record) => record.id === echoId && record.local,
			),
			"the echo is painted and unconfirmed when the snapshot arrives",
		);
	}
	deliver(openFrame(9, true));
	let seq = 10;
	for (const event of replayFrames) deliver(eventFrame(seq++, event));
	if (replay?.split) await pump();
	if (switchAway) {
		// Leave BEFORE the snapshot flush: the unmount writes the paint cache with
		// the replayed row in it, and the return seeds the pane from that cache.
		await pump();
		sessionId = SESSION_B;
		runtime.rerender();
		await pump();
		sessionId = SESSION_A;
		runtime.rerender();
		await pump();
		deliver(openFrame(seq++, true));
	}
	const page = returnPage
		? returnPage(transcript)
		: {
				cursor: transcript.rows[transcript.rows.length - REOPEN_PAGE - 1].id,
				entries: transcript.tail(REOPEN_PAGE).entries,
				coldReason: null,
			};
	deliver(snapshotFrame(seq, { liveEvents: [], ...page }));
	await pump();
	return {
		transcript,
		painted: ids(handle.transcript),
		reads: historyReads() - readsAfterVisit1,
		hasMore: handle.transcript.hasMore,
		handle: () => handle,
	};
}

test("a reopen whose cached block sits behind a journal-tail page still loads the rows between", async () => {
	const { transcript, painted, reads } = await driveCachedReopen({ away: 300 });
	assert.deepEqual(
		painted,
		transcript.rows.map(recordIdOf).slice(REOPEN_TOTAL - REOPEN_PAGE),
		"every held row and every row written while away, in journal order",
	);
	assert.equal(
		new Set(painted).size,
		painted.length,
		"and the merge duplicates nothing",
	);
	assert.equal(
		reads,
		4,
		"the walk reads back page by page until it reaches the cached block (three pages + the block's own)",
	);
});

test("a reopen whose journal-tail page already connects to the cached block still costs no read", async () => {
	const { transcript, painted, reads } = await driveCachedReopen({ away: 50 });
	assert.deepEqual(
		painted,
		transcript.rows.map(recordIdOf).slice(REOPEN_TOTAL - REOPEN_PAGE),
		"the page's overlap with the cached block is the whole story",
	);
	assert.equal(reads, 0, "a connecting page is not re-read on the owner");
});

/*
 * #876 R4-2: A ROW ONLY A RECONNECT REPLAY DELIVERED IS NOT A HELD JOURNAL ROW.
 *
 * The pane holds r301..r400 from a cached visit; while away the journal grows
 * and its NEWEST row is delivered by the reconnect REPLAY as live events. When
 * the replay and the snapshot fall in different flushes, the journal-tail page
 * ended on that replayed row, which the pane "held", so the gate deferred with
 * no read and the pane painted r301..r400 then the tail with the rows between
 * missing and no `hasMore`. Identical on the base before this change.
 */
const replayJournal = (r) => r.transcript.rows.map(recordIdOf);

for (const kind of ["assistant", "user", "tool"]) {
	test(`a reopen whose newest row a SPLIT replay delivered still reads back to the cached block (${kind})`, async () => {
		const r = await driveCachedReopen({
			away: 300,
			replay: { kind, split: true },
		});
		const journal = replayJournal(r);
		assertContiguousSuffix(r.painted, journal, `split replay ${kind}`);
		assert.ok(r.reads > 0, "the page did not connect to a held JOURNAL row");
		assert.equal(
			r.painted.length,
			journal.length - (REOPEN_TOTAL - REOPEN_PAGE),
		);
	});
}

test("the named repro: replay in its own flush, then the journal-tail snapshot, 600 away", async () => {
	const r = await driveCachedReopen({
		away: 600,
		replay: { kind: "assistant", split: true },
	});
	assertContiguousSuffix(r.painted, replayJournal(r), "600 away, split replay");
	assert.ok(r.reads > 0);
	assert.equal(
		r.hasMore,
		true,
		"the walk's bound ended short, so more is above",
	);
});

/*
 * The table: away x (replay in the snapshot's flush | in an earlier flush) x
 * newest row. The pane must paint ONE contiguous journal suffix whichever way
 * the replay fell; `away` <= 480 reaches the cached block, beyond it the seal
 * leaves `hasMore`.
 */
let replayCells = 0;
for (const away of [50, 300, 480, 600, 900])
	for (const split of [false, true])
		for (const kind of ["assistant", "user", "tool"]) {
			replayCells += 1;
			test(`replay table: away ${away} x ${split ? "split" : "same-flush"} replay x newest ${kind}`, async () => {
				const r = await driveCachedReopen({ away, replay: { kind, split } });
				const journal = replayJournal(r);
				assertContiguousSuffix(
					r.painted,
					journal,
					`away ${away} ${split ? "split" : "same"} ${kind}`,
				);
				if (away <= 480) {
					assert.equal(
						r.painted.length,
						journal.length - (REOPEN_TOTAL - REOPEN_PAGE),
						"nothing missing back to the cached block",
					);
				} else assert.equal(r.hasMore, true, "sealed: more history above");
				if (away > 100)
					assert.ok(r.reads > 0, "a disjoint page is read through");
			});
		}
/*
 * THE SWITCH-AWAY VARIANT (R1-1): the replay's flush, then a trip to another
 * conversation (the unmount writes the paint cache), then the snapshot. The
 * paint cache must not launder the replay-born row into a held one.
 */
let switchCells = 0;
for (const away of [300, 600])
	for (const kind of ["assistant", "user"]) {
		switchCells += 1;
		test(`replay table: away ${away} x split replay x newest ${kind} x switch away and back before the snapshot`, async () => {
			const r = await driveCachedReopen({
				away,
				replay: { kind, split: true },
				switchAway: true,
			});
			assertContiguousSuffix(
				r.painted,
				replayJournal(r),
				`away ${away} ${kind} switch`,
			);
			assert.ok(r.reads > 0, "the cached replay-born row proves no held range");
			if (away > 500) assert.equal(r.hasMore, true);
		});
	}
test("the replay tables run the cells they say they run", () => {
	assert.equal(replayCells, 30);
	assert.equal(switchCells, 4);
});

/*
 * COST PINS: the exclusion must not turn an ordinary reconnect into reads.
 */
/*
 * THE HELD-ID COST PINS, MADE TO DISCRIMINATE (review round 1, R1-3). A page
 * that connects by the usual route defers anyway on an EMPTY held set, so a
 * replay of an already-held id passes whether or not the id is tracked. These
 * pages touch the cached block through EXACTLY ONE row, the replayed one, and
 * leave an unconnected seam everywhere else: only that row being HELD can make
 * the gate defer, so tracking it (an unconditional add) costs a read.
 * Held block r301..r400; r398 is an assistant row.
 */
async function driveHeldReplay({ split }) {
	// The pane's cached block ENDS at r398 (an assistant row), so a page that
	// starts at r398 overlaps it through that one row and no other.
	const transcript = makeTranscript(
		longConversation({ awayRows: 0, total: 398 }).rows,
	);
	const { handle } = await openOn(transcript, { id: SESSION_A });
	let seq = 3;
	deliver(openFrame(seq++, true));
	for (const event of assistantFrames("r398"))
		deliver(eventFrame(seq++, event));
	if (split) await pump();
	grow(transcript, 399, 398 + 400);
	const reads0 = historyReads();
	deliver(
		snapshotFrame(seq++, {
			cursor: "r497",
			entries: transcript.page("r497", REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	return { reads: historyReads() - reads0, handle };
}

test("a replay of a row the pane ALREADY holds stays held: a page touching the block only through it costs no read (split)", async () => {
	const r = await driveHeldReplay({ split: true });
	assert.equal(
		r.reads,
		0,
		"the replayed id was already held, so it still connects",
	);
});

test("a replay of a held row in the snapshot's own flush stays held too", async () => {
	const r = await driveHeldReplay({ split: false });
	assert.equal(r.reads, 0);
});

/*
 * THE OTHER TWO "A PAGE NAMES IT" DELETIONS (review round 1, R1-2). The snapshot
 * arm's is pinned by "a page that NAMES a replayed row makes it held again". These
 * name a replay-born id ONLY through a walk page and ONLY through a tail refresh,
 * then hand the gate a page that connects through that one row and nothing else
 * the pane holds: a missed deletion is an extra read, and that is what they count.
 * `a-mid` is a settled assistant row the replay delivered that sits mid-journal,
 * so the snapshot's own page does not name it.
 */
async function driveReplayBornMid({ viaRefresh }) {
	const transcript = makeTranscript(
		longConversation({ awayRows: 0, total: REOPEN_TOTAL }).rows,
	);
	const { handle } = await openOn(transcript, { id: SESSION_A });
	const grown = viaRefresh ? 50 : 400;
	grow(transcript, REOPEN_TOTAL + 1, REOPEN_TOTAL + grown);
	const at = viaRefresh ? REOPEN_TOTAL + grown : REOPEN_TOTAL + 250;
	transcript.rows[at - 1] = assistantRow("a-mid", 100 + at, "a-mid done");
	let seq = 3;
	deliver(openFrame(seq++, true));
	for (const event of assistantFrames("a-mid"))
		deliver(eventFrame(seq++, event));
	await pump(); // replay-born, in a flush of its own
	if (viaRefresh) {
		// No snapshot yet: the tail refresh is what names it.
		const ok = await handle().refreshTail(0, handle().transcript.viewEpoch);
		void ok;
	} else {
		// The snapshot's page is the journal tail, which does not reach a-mid; the
		// reconcile walk reads back through it and names it there.
		deliver(tailFrame(seq++, transcript, REOPEN_PAGE));
		await pump();
	}
	const reads0 = historyReads();
	deliver(openFrame(seq++, true));
	deliver(
		snapshotFrame(seq++, {
			cursor: "a-mid",
			entries: transcript.page("a-mid", 1).entries,
			coldReason: null,
		}),
	);
	await pump();
	return historyReads() - reads0;
}

test("a replay-born id named only by a reconcile WALK page is held on the next reconnect", async () => {
	assert.equal(await driveReplayBornMid({ viaRefresh: false }), 0);
});

test("a replay-born id named only by a TAIL REFRESH is held on the next reconnect", async () => {
	assert.equal(await driveReplayBornMid({ viaRefresh: true }), 0);
});

/*
 * THE DISCRIMINATING SHAPE (R1-3): a replay of an id the pane ALREADY holds must
 * leave the held set intact, and the only way to see an emptied set is a page that
 * does NOT connect - an emptied set defers ("a pane holding nothing has no seam")
 * over the hole, an intact one reads back to the block. The connecting cost pins
 * above stay as the other half: they prove a held id still connects.
 */
for (const split of [true, false])
	test(`a replay of a row the pane already holds leaves the held set intact: a DISJOINT page still reads back to the block (${split ? "split" : "same flush"})`, async () => {
		const r = await driveCachedReopen({
			away: 300,
			replay: { id: "r398", split },
		});
		assertContiguousSuffix(
			r.painted,
			replayJournal(r),
			"held replay, disjoint page",
		);
		assert.ok(r.reads > 0, "the held block is a seam the page does not touch");
	});

test("a cold pane (nothing held) with a split replay still defers with no read", async () => {
	// Nothing was painted by a first visit: the page is the whole coverage.
	const base = longConversation({ awayRows: 0, total: 150 });
	const transcript = makeTranscript(base.rows);
	reset({ transcript });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	let coldSeq = 2;
	for (const event of assistantFrames("a-live"))
		deliver(eventFrame(coldSeq++, event));
	await pump();
	const reads0 = historyReads();
	deliver(
		snapshotFrame(coldSeq++, {
			cursor: "r50",
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	assert.equal(historyReads() - reads0, 0, "held.size === 0 defers");
	assert.ok(handle.transcript.records.length >= REOPEN_PAGE);
});

/*
 * THE TOOL CELLS ARE CONTIGUITY PINS, NOT BITES ON THE CONNECTION TEST: a
 * replayed settled tool also starts a label-gap read of its own, which reaches
 * back and closes the seam whatever `heldIds` says (measured on main: 1-2 reads
 * for the tool cells, contiguous). The assistant and user cells are the ones the
 * exclusion is for.
 */

/*
 * A replayed `history_delta` row: the replay can carry the journal's newest row
 * as a delta rather than as message events. It is added through
 * `applyHistoryPage` inside the reducer, which is why the exclusion is computed
 * from the INDEX DIFF of the replay fold and not from the event types.
 */
test("a replayed history_delta row is not a held journal row either", async () => {
	const base = longConversation({ awayRows: 0, total: REOPEN_TOTAL });
	const transcript = makeTranscript(base.rows);
	reset({ transcript });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: transcript.rows.at(-REOPEN_PAGE - 1).id,
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	grow(transcript, REOPEN_TOTAL + 1, REOPEN_TOTAL + 299);
	transcript.rows.push(assistantRow("hd-1", 100 + REOPEN_TOTAL + 300, "delta"));
	const reads0 = historyReads();
	deliver(openFrame(3, true));
	deliver(
		eventFrame(4, {
			type: "history_delta",
			messages: [
				{
					id: "hd-1",
					role: "assistant",
					content: [{ type: "text", text: "delta" }],
				},
			],
		}),
	);
	await pump();
	deliver(
		snapshotFrame(5, {
			cursor: "r399",
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	const journal = transcript.rows.map(recordIdOf);
	assertContiguousSuffix(
		ids(handle.transcript),
		journal,
		"history_delta replay",
	);
	assert.ok(
		historyReads() - reads0 > 0,
		"the page did not connect through the delta row",
	);
});

/*
 * THE OTHER DIRECTION: what must STILL count as held. Each scene below hands the
 * reconnect a page that overlaps the pane ONLY through the row under test, and
 * expects the gate to defer with no read. They bound the exclusion from the
 * other side: tracking too much (a continuous stream's rows), or never
 * forgetting (a clear, a session switch), turns an ordinary reconnect into a
 * walk. Every one of them reads 0 on main as well.
 */
async function openOn(transcript, sessionRef) {
	reset({ transcript });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(sessionRef.id, Boolean(sessionRef.id));
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: transcript.rows.at(-REOPEN_PAGE - 1).id,
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	return { runtime, handle: () => handle };
}
const tailFrame = (seq, transcript, n) =>
	snapshotFrame(seq, {
		cursor: transcript.rows.at(-n - 1).id,
		entries: transcript.tail(n).entries,
		coldReason: null,
	});

test("a page that connects only through rows born on a CONTINUOUS stream costs no read", async () => {
	const transcript = makeTranscript(
		longConversation({ awayRows: 0, total: REOPEN_TOTAL }).rows,
	);
	const { handle } = await openOn(transcript, { id: SESSION_A });
	// 20 rows arrive live after the snapshot: the stream had no gap.
	let seq = 3;
	for (let i = 1; i <= 20; i++) {
		transcript.rows.push(
			assistantRow(`l${i}`, 100 + REOPEN_TOTAL + i, `l${i}`),
		);
		for (const event of assistantFrames(`l${i}`))
			deliver(eventFrame(seq++, event));
	}
	await pump();
	const reads0 = historyReads();
	deliver(openFrame(seq++, true));
	deliver(tailFrame(seq++, transcript, 20)); // l1..l20: held through the stream alone
	await pump();
	assert.equal(historyReads() - reads0, 0, "continuous-born rows are held");
	assert.equal(ids(handle().transcript).length, REOPEN_PAGE + 20);
});

test("a /clear forgets what a replay delivered, so the same id arriving on a continuous stream is held", async () => {
	const transcript = makeTranscript(
		longConversation({ awayRows: 0, total: REOPEN_TOTAL }).rows,
	);
	const { handle } = await openOn(transcript, { id: SESSION_A });
	let seq = 3;
	deliver(openFrame(seq++, true));
	for (const event of assistantFrames("a-live"))
		deliver(eventFrame(seq++, event));
	await pump(); // replay in its own flush: a-live is replay-born
	handle().clearView();
	await pump();
	deliver(tailFrame(seq++, transcript, REOPEN_PAGE)); // does not name a-live
	await pump();
	// a-live now truly arrives on the continuous stream and becomes the journal's tail.
	transcript.rows.push(
		assistantRow("a-live", 100 + REOPEN_TOTAL + 1, "a-live done"),
	);
	for (const event of assistantFrames("a-live"))
		deliver(eventFrame(seq++, event));
	await pump();
	const reads0 = historyReads();
	deliver(openFrame(seq++, true));
	deliver(tailFrame(seq++, transcript, 1)); // [a-live]: overlaps only through it
	await pump();
	assert.equal(
		historyReads() - reads0,
		0,
		"the stale id did not outlive the clear",
	);
});

test("a session switch carries what a replay delivered through the paint cache: the row still displays, and still is not evidence of a held journal row", async () => {
	// CONTRACT CHANGED IN REVIEW ROUND 1 (R1-1). This case used to assert the
	// opposite - that the set empties on a switch and the cached row then "counts
	// as held" - which is exactly the route by which a replay-born row became a
	// held one and reopened the hole. The row is displayed from the cache either
	// way; what travels is the refusal to call it a held JOURNAL row.
	const transcript = makeTranscript(
		longConversation({ awayRows: 0, total: REOPEN_TOTAL }).rows,
	);
	const ref = { id: SESSION_A };
	const { runtime, handle } = await openOn(transcript, ref);
	grow(transcript, REOPEN_TOTAL + 1, REOPEN_TOTAL + 299);
	transcript.rows.push(
		assistantRow("a-live", 100 + REOPEN_TOTAL + 300, "a-live done"),
	);
	let seq = 3;
	deliver(openFrame(seq++, true));
	for (const event of assistantFrames("a-live"))
		deliver(eventFrame(seq++, event));
	await pump(); // replay-born, never named by a page
	ref.id = SESSION_B;
	runtime.rerender();
	await pump();
	ref.id = SESSION_A;
	runtime.rerender();
	await pump();
	assert.ok(
		ids(handle().transcript).includes("a-live"),
		"the paint cache brought the row back with the rest of the block",
	);
	const reads0 = historyReads();
	deliver(openFrame(seq++, true));
	deliver(tailFrame(seq++, transcript, REOPEN_PAGE));
	await pump();
	assert.ok(
		historyReads() - reads0 > 0,
		"a-live is not evidence the block is held",
	);
	assertContiguousSuffix(
		ids(handle().transcript),
		transcript.rows.map(recordIdOf),
		"switch away with a replay-born row",
	);
});

test("a replay-born id a page already named is a journal row on the next mount: the cache does not carry it", async () => {
	const transcript = makeTranscript(
		longConversation({ awayRows: 0, total: REOPEN_TOTAL }).rows,
	);
	const ref = { id: SESSION_A };
	const { runtime, handle } = await openOn(transcript, ref);
	transcript.rows.push(
		assistantRow("a-live", 100 + REOPEN_TOTAL + 1, "a-live done"),
	);
	let seq = 3;
	deliver(openFrame(seq++, true));
	for (const event of assistantFrames("a-live"))
		deliver(eventFrame(seq++, event));
	await pump();
	deliver(tailFrame(seq++, transcript, REOPEN_PAGE)); // names a-live
	await pump();
	ref.id = SESSION_B;
	runtime.rerender();
	await pump();
	ref.id = SESSION_A;
	runtime.rerender();
	await pump();
	grow(transcript, REOPEN_TOTAL + 2, REOPEN_TOTAL + 60);
	const reads0 = historyReads();
	deliver(openFrame(seq++, true));
	deliver(tailFrame(seq++, transcript, REOPEN_PAGE)); // overlaps the cache, incl. a-live
	await pump();
	assert.equal(
		historyReads() - reads0,
		0,
		"a named row is held again after a remount",
	);
	assert.ok(ids(handle().transcript).includes("a-live"));
});

test("a page that NAMES a replayed row makes it held again: the next reconnect defers", async () => {
	const r = await driveCachedReopen({
		away: 50,
		replay: { kind: "assistant", split: true },
	});
	// a-live is the journal's newest row (r450) and the first page named it. The
	// journal moves 99 rows on; the new tail page is a-live + 99 rows, overlapping
	// the pane through a-live alone.
	grow(r.transcript, REOPEN_TOTAL + 51, REOPEN_TOTAL + 149);
	const reads0 = historyReads();
	deliver(openFrame(40, true));
	deliver(
		snapshotFrame(41, {
			cursor: r.transcript.rows.at(-REOPEN_PAGE - 1).id,
			entries: r.transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	assert.equal(
		historyReads() - reads0,
		0,
		"a page named it, so it is a journal row",
	);
});

/*
 * #876, THE BOUNDED WALK. The walk that closes the seam is bounded
 * (`RECONCILE_WALK_MAX_ROWS` rows, `RECONCILE_WALK_MAX_REQUESTS` requests), so an
 * absence wider than the bound ends it short of the cached block. What the pane
 * paints then is the invariant under test: the durable rows on screen are ONE
 * contiguous journal range ending at the tail. A hole is never painted - the
 * block behind it is sealed off and the cursor points at the fetched chain's
 * edge, so "load earlier" pages back through the hole instead of resuming from
 * before a block it can no longer reach.
 *
 * Measured on the previous head (journal 400, snapshot page 100): away <= 480
 * lost nothing; away=600 lost 100 rows and away=900 lost 400, silently. 1400 is
 * the largest five-hour window measured in real sessions (1386 entries; p90 896).
 */
const AWAY_TABLE = [0, 99, 100, 101, 300, 480, 600, 900, 1400];
/** Rows the walk can fetch before its bound ends it (`RECONCILE_WALK_MAX_ROWS`). */
const WALK_ROWS = 500;

/** One contiguous journal suffix, in order, no duplicates, ending at the tail. */
function assertContiguousSuffix(painted, journal, label) {
	assert.ok(painted.length > 0, `${label}: something is painted`);
	assert.equal(
		new Set(painted).size,
		painted.length,
		`${label}: no duplicates`,
	);
	const first = journal.indexOf(painted[0]);
	assert.ok(first >= 0, `${label}: the first painted row is a journal row`);
	assert.deepEqual(
		painted,
		journal.slice(first),
		`${label}: the painted rows are one journal range ending at the tail (no hole)`,
	);
}

for (const away of AWAY_TABLE) {
	test(`a cached reopen after ${away} rows away paints one contiguous range, never a hole`, async () => {
		const { transcript, painted, hasMore } = await driveCachedReopen({ away });
		const journal = transcript.rows.map(recordIdOf);
		assertContiguousSuffix(painted, journal, `away=${away}`);
		if (away <= 480) {
			// The cached block is the first visit's page (`REOPEN_PAGE` rows).
			assert.deepEqual(
				painted,
				journal.slice(REOPEN_TOTAL - REOPEN_PAGE),
				"the walk reached the cached block: every held row and every row away",
			);
		}
		if (away > WALK_ROWS) {
			assert.equal(
				hasMore,
				true,
				"a walk that ended short of the block leaves 'more history above'",
			);
			assert.ok(
				painted.length < journal.length,
				"and the block behind the hole is not painted",
			);
		}
	});
}

for (const away of [600, 900, 1400]) {
	test(`what a bounded walk sealed is reachable: load earlier after ${away} rows away pages the whole journal back`, async () => {
		const { transcript, handle } = await driveCachedReopen({ away });
		const journal = transcript.rows.map(recordIdOf);
		let pages = 0;
		while (await handle().loadOlder()) {
			await pump();
			assert.ok(++pages < 40, "paging terminates");
			assertContiguousSuffix(
				ids(handle().transcript),
				journal,
				`away=${away} after page ${pages}`,
			);
		}
		await pump();
		assert.ok(pages > 0, "the sealed hole is pageable");
		assert.deepEqual(
			ids(handle().transcript),
			journal,
			"the full journal is present, in order, with nothing lost",
		);
		assert.equal(
			handle().transcript.hasMore,
			false,
			"and history is exhausted",
		);
	});
}

/*
 * `sealDisjointBlock`, pure. The row kinds that must SURVIVE a seal are the ones
 * with no journal copy for paging to re-read.
 */
test("sealDisjointBlock drops a disjoint durable block and keeps every live row", () => {
	const entries = (from, to) => {
		const out = [];
		for (let i = from; i <= to; i++)
			out.push(
				i % 3 === 0
					? toolRow(`r${i}`, 100 + i, `call-${i}`, "read", `output ${i}`)
					: assistantRow(`r${i}`, 100 + i, `Assistant row ${i}`),
			);
		return out;
	};
	// A held block (r10..r19), then a fetched tail (r50..r59) with a hole between.
	let state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: entries(10, 19),
		has_more: true,
		cursor_missing: false,
	});
	state = applyHistoryPage(state, {
		entries: entries(50, 59),
		has_more: true,
		cursor_missing: false,
	});
	// Live rows that sit among the held block: an echo, a streaming answer and
	// a running call. None has a journal copy.
	state = appendPendingUser(
		state,
		"echo-1",
		"typed while away",
		[],
		100_000 + 12_000,
	);
	state = applyEvent(
		state,
		{
			type: "message_start",
			message: { id: "live-assistant", role: "assistant", content: [] },
		},
		100_000 + 13_000,
	);
	state = applyEvent(
		state,
		{
			type: "tool_execution_start",
			tool_call_id: "call-live",
			tool_name: "read",
			args: {},
		},
		100_000 + 14_000,
	);
	const before = ids(state);
	for (const id of ["echo-1", "live-assistant", "tool:call-live"])
		assert.ok(before.includes(id), `${id} is painted before the seal`);

	const edge = { id: "r50", ts: (100 + 50) * 1000 };
	const sealed = sealDisjointBlock(state, edge);
	const after = ids(sealed);

	for (let i = 10; i <= 19; i++)
		assert.ok(
			!after.includes(i % 3 === 0 ? `tool:call-${i}` : `r${i}`),
			`durable r${i} is dropped`,
		);
	for (const id of ["echo-1", "live-assistant", "tool:call-live"])
		assert.ok(after.includes(id), `${id} survives the seal`);
	for (let i = 50; i <= 59; i++)
		assert.ok(
			after.includes(i % 3 === 0 ? `tool:call-${i}` : `r${i}`),
			`fetched r${i} stays`,
		);
	assert.equal(sealed.oldestId, "r50", "the cursor is the fetched edge");
	assert.equal(sealed.oldestTs, edge.ts);
	assert.equal(sealed.hasMore, true, "and history above it is offered");
	assert.equal(
		sealed.index.size,
		sealed.records.length,
		"the index is rebuilt over the surviving rows",
	);
	for (const [id, position] of sealed.index)
		assert.equal(sealed.records[position].id, id, "and points at its row");
});

test("sealDisjointBlock never drops a row the walk itself fetched, whatever its instant", () => {
	// A skewed journal clock stamps a fetched row BEFORE the chain's oldest entry.
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			assistantRow("r10", 110, "held, older"),
			assistantRow("r11", 111, "fetched, stamped early"),
			assistantRow("r50", 150, "the edge"),
		],
		has_more: true,
		cursor_missing: false,
	});
	const sealed = sealDisjointBlock(
		state,
		{ id: "r50", ts: 150_000 },
		new Set(["r11", "r50"]),
	);
	assert.deepEqual(
		ids(sealed),
		["r11", "r50"],
		"r10 goes, the fetched r11 stays",
	);
	assert.deepEqual(
		ids(sealDisjointBlock(state, { id: "r50", ts: 150_000 })),
		["r50"],
		"and without the guard r11 would go with it",
	);
});

test("sealDisjointBlock is a no-op, by reference, when nothing is disjoint", () => {
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			assistantRow("r1", 101, "one"),
			assistantRow("r2", 102, "two"),
			assistantRow("r3", 103, "three"),
		],
		has_more: false,
		cursor_missing: false,
	});
	assert.equal(
		sealDisjointBlock(state, { id: "r1", ts: 101_000 }),
		state,
		"the edge is the oldest row: nothing is older",
	);
	assert.equal(
		sealDisjointBlock(EMPTY_TRANSCRIPT, { id: "r1", ts: 101_000 }),
		EMPTY_TRANSCRIPT,
		"an empty transcript has nothing to seal",
	);
	assert.equal(
		sealDisjointBlock(state, { id: "r9", ts: 0 }),
		state,
		"an edge with no instant orders nothing and seals nothing",
	);
});

/*
 * #876, REVIEW ROUND 1.
 *
 * THE ECHO IS NOT A HELD ROW. A send the user made after returning, while the
 * stale cached paint was on screen, is an unconfirmed echo keyed by the
 * admission request id - which is also the id the owner journals the message
 * under. When that message is already the journal's newest row, the tail page
 * contains the echo's id, and a held set built from every painted key reads
 * that as "the page reaches what the pane held": the gate and the walk stand
 * down over the whole hole, with no read. The rows below are asserted against
 * the same journal-suffix invariant as the table.
 */
for (const away of [300, 600]) {
	test(`a pending send whose owner row is the newest journal row does not make a disjoint page look connected (away ${away})`, async () => {
		const echoId = "req-6f1c2d9e-0000-4000-8000-00000000e876";
		const { transcript, painted, reads, hasMore, handle } =
			await driveCachedReopen({ away, echoId });
		const journal = transcript.rows.map(recordIdOf);
		assert.equal(journal.at(-1), echoId, "the owner journaled the send last");
		assertContiguousSuffix(painted, journal, `echo, away=${away}`);
		assert.ok(
			reads >= 4,
			`the seam is read for (${reads} reads), not deferred`,
		);
		if (away <= 480) {
			assert.deepEqual(
				painted,
				journal.slice(REOPEN_TOTAL - REOPEN_PAGE),
				"the cached block, the rows written while away and the send, all painted",
			);
		} else {
			assert.equal(hasMore, true, "a walk the bound ended leaves more above");
		}
		const mine = handle().transcript.records.filter(
			(record) => record.id === echoId,
		);
		assert.equal(mine.length, 1, "the echo resolves onto the owner row once");
		assert.ok(!mine[0].local, "and the owner's row has replaced the echo");
	});
}

/*
 * THE OLDER-BACKEND ARM KEYS A TOOL RESULT BY ITS ROW KEY. A page whose newest
 * entry is a tool result and which the pane already holds (the row is
 * `tool:<call_id>`, the entry's id is its own) is a page that connects: it must
 * cost no read. The arm used to look the ENTRY id up among the held row keys,
 * which a tool result never matches, so it paid a read every time.
 */
test("an older backend's page ending on a held tool result costs no read", async () => {
	const cutAt = (transcript, id) => {
		const page = transcript.page(id, REOPEN_PAGE);
		// An older backend publishes a cursor AHEAD of the page it cut: the page's
		// newest row is not the cursor, so the cut-at-cursor test does not refuse.
		return { cursor: "r400", entries: page.entries };
	};
	const { transcript, painted, reads } = await driveCachedReopen({
		away: 0,
		visitPage: (transcript) => ({
			cursor: "r400",
			entries: transcript.page("r400", REOPEN_PAGE).entries,
		}),
		returnPage: (transcript) => cutAt(transcript, "r399"),
	});
	const journal = transcript.rows.map(recordIdOf);
	assert.equal(
		journal.at(-2),
		"tool:call-399",
		"the newest page entry is a tool result",
	);
	assert.equal(reads, 0, "the held tool row is recognised, so the page defers");
	// The cached block r301..r400 plus the cut page's older rows (r300..r399).
	assert.deepEqual(
		painted,
		journal.slice(REOPEN_TOTAL - REOPEN_PAGE - 1),
		"and the pane still holds the whole cached block",
	);
});

/*
 * THE WALK'S FAILURE STAND-DOWN. A read that rejects ends the walk (one retry,
 * then a quiet stand-down) with the held block still painted beside the tail:
 * the same hole as a bound, reached by a different exit. Either shape of
 * failure must leave one contiguous range and an affordance to page back, and
 * paging must then recover everything.
 */
for (const [name, historyFaults] of [
	["the walk's first read", [0, 1]],
	["every read after the first page", [1, 2]],
]) {
	test(`a walk that stands down on a failed read (${name}) paints no hole and stays pageable`, async () => {
		const { transcript, painted, hasMore, handle } = await driveCachedReopen({
			away: 300,
			historyFaults,
		});
		const journal = transcript.rows.map(recordIdOf);
		assertContiguousSuffix(painted, journal, name);
		assert.equal(hasMore, true, "more history is offered above the tail");
		assert.ok(
			painted.length < journal.length,
			"the cached block behind the unread hole is not painted",
		);
		let pages = 0;
		while (await handle().loadOlder()) {
			await pump();
			assert.ok(++pages < 40, "paging terminates");
		}
		await pump();
		assert.deepEqual(
			ids(handle().transcript),
			journal,
			"paging recovers the whole journal, contiguous and in order",
		);
	});
}

/*
 * A BATCH THAT ALREADY TOUCHES THE HELD BLOCK IS ONE BLOCK WITH IT. The older
 * backend's page (r351..r450, cut at its cursor) overlaps the cached block
 * (r301..r400), and the journal has since moved to 520 rows. The walk's first
 * read (r421..r520) joins that page without reaching the block, and its next
 * read fails. Nothing is disjoint - cached block, page and tail are one range -
 * so ending the walk there must not drop the block.
 */
test("a walk that ends joined to a page which touches the held block keeps the block", async () => {
	const { transcript, painted } = await driveCachedReopen({
		away: 120,
		historyFaults: [1, 2],
		returnPage: (transcript) => ({
			cursor: "r450",
			entries: transcript.page("r450", REOPEN_PAGE).entries,
		}),
	});
	const journal = transcript.rows.map(recordIdOf);
	assert.deepEqual(
		painted,
		journal.slice(REOPEN_TOTAL - REOPEN_PAGE),
		"cached block + overlapping page + the tail it joined, none dropped",
	);
});

test("a walk that read nothing keeps the held block when the batch's page touches it", async () => {
	const { transcript, painted } = await driveCachedReopen({
		away: 50,
		historyFaults: [0, 1],
		returnPage: (transcript) => ({
			cursor: "r450",
			entries: transcript.page("r450", REOPEN_PAGE).entries,
		}),
	});
	const journal = transcript.rows.map(recordIdOf);
	assert.deepEqual(
		painted,
		journal.slice(REOPEN_TOTAL - REOPEN_PAGE, 450),
		"the batch's page overlaps the block, so the block is part of the range",
	);
});

/*
 * A LABEL FLOOR STOPS LABELLING, NOT THE WALK. The seed names a settled call no
 * page can label, and every page of this journal carries a user row (the turn's
 * opening, a label floor), so the first page reaches a floor. The walk still
 * owes the held block, and must read back to it rather than stand down over the
 * hole.
 */
test("a label walk that reaches its floor keeps reading until it reaches the held block", async () => {
	const { transcript, painted, reads } = await driveCachedReopen({
		away: 300,
		returnPage: (transcript) => ({
			cursor: transcript.rows[transcript.rows.length - REOPEN_PAGE - 1].id,
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
			liveEvents: [
				{
					type: "tool_execution_end",
					tool_call_id: "toolu_SEEDED_NOT_IN_JOURNAL",
					tool_name: "bash",
					result: { content: [{ text: "seeded output" }], details: null },
					duration_s: 0.2,
					is_error: false,
					started_at_epoch: 1_000_000,
				},
			],
		}),
	});
	const journal = transcript.rows.map(recordIdOf);
	assert.deepEqual(
		// The seeded call's own live row rides at the tail; it is not the journal.
		painted.filter((id) => id !== "tool:toolu_SEEDED_NOT_IN_JOURNAL"),
		journal.slice(REOPEN_TOTAL - REOPEN_PAGE),
		"the floor zeroed the label debt, not the connection to the cached block",
	);
	assert.ok(reads >= 2, `the walk read past its first page (${reads} reads)`);
});

/*
 * #876, CI REGRESSION OF REVIEW ROUND 1: A ROW THAT CHANGES STATE IN A FLUSH IS
 * NOT A ROW THE WALK FAILED TO REACH. The pane holds durable rows and a tool
 * that is still RUNNING (a live row, so not in the connection set). The next
 * flush settles it and asks for its label; the walk's page is empty (or the read
 * fails), so there is no fetched chain to seal AT. The seal then falls back to
 * "the oldest durable row not on the pane before this flush" - and the
 * just-settled tool, durable NOW, was on the pane before as a running row. Cut
 * there, it dropped every durable row older than itself: the whole held block.
 * `session-load-sequence.test.mjs` is the same shape from the DOM (93 rows -> 2).
 */
for (const [name, historyFaults, emptyPage] of [
	["the label walk's page is empty", [], true],
	["the label walk's read fails", [0, 1, 2], false],
]) {
	test(`a running tool that settles mid-flush does not become the edge of a seal (${name})`, async () => {
		const callId = "c-live";
		const base = longConversation({ awayRows: 0, total: 130 });
		const transcript = makeTranscript(base.rows);
		reset({ transcript, historyFaults });
		if (emptyPage)
			globalThis.__gapTail = () => ({
				entries: [],
				has_more: false,
				cursor_missing: false,
			});
		const panel = await mount();
		const running = {
			type: "tool_execution_start",
			tool_call_id: callId,
			tool_name: "bash",
			started_at_epoch: 100 + 130 + 1,
		};
		deliver(openFrame(1, true));
		deliver(
			snapshotFrame(2, {
				cursor: "r130",
				entries: transcript.tail(REOPEN_PAGE).entries,
				liveEvents: [running],
				coldReason: null,
			}),
		);
		await pump();
		const held = panel.ids().filter((id) => id !== `tool:${callId}`);
		assert.equal(held.length, REOPEN_PAGE, "the page is painted");
		assert.equal(panel.row(`tool:${callId}`)?.phase, "running");

		deliver(
			eventFrame(3, {
				type: "tool_execution_end",
				tool_call_id: callId,
				tool_name: "bash",
				duration_s: 1,
				result: { content: [{ text: "ok" }], details: null },
				is_error: false,
				started_at_epoch: 100 + 130 + 1,
			}),
		);
		await pump();
		assert.equal(
			panel.row(`tool:${callId}`)?.phase,
			"done",
			"the tool settled",
		);
		assert.ok(
			historyReads() >= 1,
			"the settle asked for its label, so a walk ran",
		);
		const after = panel.ids();
		for (const id of held)
			assert.ok(after.includes(id), `${id} is still painted after the walk`);
		assert.equal(after.length, held.length + 1, "nothing else was dropped");
	});
}

/*
 * #876, REVIEW ROUND 3: THE SEAL'S INVARIANT, OVER THE WHOLE SPACE.
 *
 * Rounds 1 and 2 each fixed one path by which the seal fired WITHOUT PROOF of a
 * disjoint block, and each fix was a point patch: a settled tool became the
 * edge (CI), then a row born live in a flush that carried no page (R3-1), then
 * a pre-flush index a walk's own commits never refreshed (Q3-1). The contract is
 * now that a seal's edge is a row the journal DELIVERED - the walk's oldest
 * fetched entry or the batch's own snapshot page - and that the held block is
 * provably not connected to it. This table states that as an invariant and
 * crosses what the pane holds, what the flush carries and how the label read
 * answers, so a path nobody has thought of is a failing row rather than a
 * fourth review round.
 *
 * Every cell: a pane that painted the journal's last 100 rows of 130 (the held
 * block, r31..r130; r30..r129 for the TOOL-top cell) plus one of four live
 * states; then ONE more flush. The cell count is asserted below.
 *
 *  (i)   a flush with NO snapshot page never makes a durable row disappear;
 *  (ii)  a flush WITH a page disjoint from the held block drops only durable
 *        rows older than that page's oldest row, and then the cursor IS that
 *        row with more history above; when the read reached the block it drops
 *        nothing, and when it did not it drops exactly the held block;
 *  (iii) a page connected to the held block drops nothing and costs no read;
 *  (iv)  every live row, old or born in the flush, is present exactly once;
 *  (v)   `/clear` mid-walk leaves the pane empty.
 */
const HELD_FIRST = 31;
const HELD_LAST = 130;
const PANE_STATES = [
	"bare",
	"running tool",
	"streaming answer",
	"unconfirmed echo",
];
const READ_OUTCOMES = ["ok", "empty page", "failed x3"];
const PAGE_OLDEST = "r331"; // the tail page of a 430-row journal

const heldIdsOf = (transcript, heldLast = HELD_LAST) =>
	transcript.rows.slice(heldLast - REOPEN_PAGE, heldLast).map(recordIdOf);

const liveSeedFor = (state) =>
	state === "running tool"
		? [
				{
					type: "tool_execution_start",
					tool_call_id: "c-run",
					tool_name: "bash",
					started_at_epoch: 100 + HELD_LAST + 1,
				},
			]
		: state === "streaming answer"
			? [liveAssistant("s-live", "streaming so far")]
			: [];
const liveIdFor = (state) =>
	state === "running tool"
		? "tool:c-run"
		: state === "streaming answer"
			? "s-live"
			: state === "unconfirmed echo"
				? "echo-x"
				: null;

const endFrameFor = (callId) => ({
	type: "tool_execution_end",
	tool_call_id: callId,
	tool_name: "bash",
	duration_s: 1,
	result: { content: [{ text: "ok" }], details: null },
	is_error: false,
	started_at_epoch: 100 + HELD_LAST + 1,
});
const startFrameFor = (callId) => ({
	type: "tool_execution_start",
	tool_call_id: callId,
	tool_name: "bash",
	started_at_epoch: 100 + HELD_LAST + 1,
});
const assistantFrames = (id) => [
	{ type: "message_start", message: { id, role: "assistant", content: [] } },
	{
		type: "message_end",
		message: {
			id,
			role: "assistant",
			content: [{ type: "text", text: `${id} done` }],
			stop_reason: "stop",
		},
	},
];

/* What the flush carries. `needs` names the pane state it can only apply to. */
const FLUSHES = {
	"a new fast tool": {
		events: () => [startFrameFor("c-new"), endFrameFor("c-new")],
		born: ["tool:c-new"],
	},
	"a new assistant": {
		events: () => assistantFrames("a-new"),
		born: ["a-new"],
	},
	"the running tool settles": {
		needs: "running tool",
		events: () => [endFrameFor("c-run")],
		born: [],
	},
	"the streaming answer settles": {
		needs: "streaming answer",
		events: () => [
			{
				type: "message_end",
				message: {
					id: "s-live",
					role: "assistant",
					content: [{ type: "text", text: "final" }],
					stop_reason: "stop",
				},
			},
		],
		born: [],
	},
	"settle + a new assistant": {
		needs: "running tool",
		events: () => [endFrameFor("c-run"), ...assistantFrames("a-new")],
		born: ["a-new"],
	},
	"an unpainted attention frame": {
		attention: true,
		events: () => [],
		born: [],
	},
	"an unpainted attention frame + a new assistant": {
		attention: true,
		events: () => assistantFrames("a-new"),
		born: ["a-new"],
	},
	"a snapshot page disjoint from the held block": {
		page: "disjoint",
		events: () => [],
		born: [],
	},
	"a disjoint page + a new fast tool": {
		page: "disjoint",
		events: () => [startFrameFor("c-new"), endFrameFor("c-new")],
		born: ["tool:c-new"],
	},
	"a snapshot page connected to the held block": {
		page: "connected",
		events: () => [],
		born: [],
	},
	/*
	 * The gate does NOT defer on these (an older backend's page whose newest row
	 * the pane never held), so the walk RUNS, and the batch's page touches the held
	 * block through exactly one row - its top. That is the cell where
	 * `batchTouchesHeld`, not the gate, is what must stop the seal. With the top
	 * row a TOOL result (r129), the page's entry id and the held record key
	 * (`tool:call-129`) differ, which is the shape every busy turn ends in
	 * (review round 4, R4-1).
	 */
	"an older backend's page touching the held block only through its top row": {
		page: "older-overlap",
		events: () => [],
		born: [],
	},
	"an older backend's page touching the held block only through its top TOOL row":
		{
			page: "older-overlap",
			heldLast: 129,
			events: () => [],
			born: [],
		},
	"/clear while the walk is out": {
		page: "disjoint",
		clear: true,
		events: () => [],
		born: [],
	},
};

async function driveInvariant({ state, flush, outcome }) {
	const heldLast = flush.heldLast ?? HELD_LAST;
	const base = longConversation({ awayRows: 0, total: heldLast });
	const transcript = makeTranscript(base.rows);
	reset({ transcript, historyFaults: [] });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	const seed = liveSeedFor(state);
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: `r${heldLast - REOPEN_PAGE}`,
			entries: transcript.tail(REOPEN_PAGE).entries,
			liveEvents: seed,
			coldReason: null,
		}),
	);
	await pump();
	if (state === "unconfirmed echo") {
		paintPendingSend(SESSION_A, { id: "echo-x", text: "typed", images: [] });
		await pump();
	}
	const heldDurable = heldIdsOf(transcript, heldLast);
	const painted0 = ids(handle.transcript);
	for (const id of heldDurable)
		assert.ok(painted0.includes(id), `${id} painted before the flush`);
	const live = liveIdFor(state);
	if (live) assert.ok(painted0.includes(live), `${live} on the pane before`);

	// How the label walk's reads answer from here on.
	const real = globalThis.__gapTail;
	const reads0 = historyReads();
	const parked = [];
	const answer = (request) =>
		outcome === "ok"
			? real(request)
			: outcome === "empty page"
				? { entries: [], has_more: false, cursor_missing: false }
				: (() => {
						throw new Error("history unavailable");
					})();
	globalThis.__gapTail = flush.clear
		? (request) =>
				new Promise((resolve, reject) =>
					parked.push(() => {
						try {
							resolve(answer(request));
						} catch (error) {
							reject(error);
						}
					}),
				)
		: answer;
	if (outcome === "failed x3") globalThis.__gapHistoryFaults = [];

	let journalTop = heldLast;
	if (flush.page) {
		// Disjoint: the journal moved 300 rows on, so the page is r331..r430.
		// Connected: it moved 20 rows on, so the page (r51..r150) overlaps the block.
		// Older-overlap: it moved 100 rows on and the page is cut two rows short of
		// the tail, ending on a row the pane never held.
		const grown =
			flush.page === "disjoint" ? 300 : flush.page === "connected" ? 20 : 100;
		grow(transcript, heldLast + 1, heldLast + grown);
		journalTop = heldLast + grown;
	}
	let seq = 3;
	if (flush.page === "older-overlap") {
		deliver(openFrame(seq++, true));
		deliver(
			snapshotFrame(seq++, {
				// A cursor that is not the page's newest row, and no `cold_reason`: the
				// older backend's shape, which the gate answers by asking whether the
				// newest row is already on screen.
				cursor: `r${journalTop}`,
				entries: transcript.page(`r${heldLast + REOPEN_PAGE - 1}`, REOPEN_PAGE)
					.entries,
				liveEvents: seed,
			}),
		);
	} else if (flush.page) {
		deliver(openFrame(seq++, true));
		deliver(
			snapshotFrame(seq++, {
				cursor: `r${journalTop - REOPEN_PAGE}`,
				entries: transcript.tail(REOPEN_PAGE).entries,
				liveEvents: seed,
				coldReason: null,
			}),
		);
	}
	if (flush.attention) deliver(attentionFrame(seq++));
	for (const event of flush.events()) deliver(eventFrame(seq++, event));
	await pump();
	if (flush.clear) {
		handle.clearView();
		await pump();
		for (let i = 0; i < 12 && parked.length; i++) {
			parked.shift()();
			await pump();
		}
	}
	return {
		heldDurable,
		after: ids(handle.transcript),
		transcript: handle.transcript,
		reads: historyReads() - reads0,
		journal: transcript.rows.map(recordIdOf),
	};
}

/*
 * THE CELL COUNT IS ASSERTED, so the number in the comments and in the commit
 * text cannot drift from what runs (review round 4 found 105 where the reply
 * said 109). Flushes with a `needs` apply to one pane state only.
 */
const TABLE_PAIRS = PANE_STATES.flatMap((state) =>
	Object.entries(FLUSHES).filter(
		([, flush]) => !flush.needs || flush.needs === state,
	),
).length;
const TABLE_CELLS = TABLE_PAIRS * READ_OUTCOMES.length;
let tableCellsRun = 0;
for (const state of PANE_STATES) {
	for (const [name, flush] of Object.entries(FLUSHES)) {
		if (flush.needs && flush.needs !== state) continue;
		for (const outcome of READ_OUTCOMES) {
			tableCellsRun += 1;
			test(`seal invariant: pane [${state}] x flush [${name}] x label read [${outcome}]`, async () => {
				const r = await driveInvariant({ state, flush, outcome });
				const cell = `[${state}] [${name}] [${outcome}]`;
				const live = liveIdFor(state);
				if (flush.clear) {
					assert.equal(
						r.after.filter((id) => r.heldDurable.includes(id)).length,
						0,
						`${cell}: (v) a cleared pane stays cleared`,
					);
					assert.equal(r.transcript.records.length, 0, `${cell}: and empty`);
					return;
				}
				const kept = r.heldDurable.filter((id) => r.after.includes(id));
				const dropped = r.heldDurable.filter((id) => !r.after.includes(id));
				// (iv) every live row, old or born here, exactly once.
				for (const id of [...(live ? [live] : []), ...flush.born])
					assert.equal(
						r.after.filter((x) => x === id).length,
						1,
						`${cell}: (iv) ${id} present exactly once`,
					);
				assert.equal(
					new Set(r.after).size,
					r.after.length,
					`${cell}: no duplicates`,
				);
				if (flush.page === "disjoint") {
					if (outcome === "ok") {
						assert.deepEqual(
							dropped,
							[],
							`${cell}: (ii) the read reached the block`,
						);
					} else {
						assert.deepEqual(
							dropped,
							r.heldDurable,
							`${cell}: (ii) the read did not reach it, so exactly the held block is sealed`,
						);
						assert.equal(
							r.transcript.oldestId,
							PAGE_OLDEST,
							`${cell}: (ii) the cursor is the page's oldest row`,
						);
						assert.equal(
							r.transcript.hasMore,
							true,
							`${cell}: (ii) and more is above`,
						);
					}
					// Whatever remains of the journal is one suffix ending at its tail.
					const journalRows = r.after.filter((id) => r.journal.includes(id));
					assertContiguousSuffix(journalRows, r.journal, cell);
				} else if (flush.page === "connected") {
					assert.deepEqual(
						dropped,
						[],
						`${cell}: (iii) a connected page drops nothing`,
					);
					assert.equal(r.reads, 0, `${cell}: (iii) and costs no read`);
				} else if (flush.page === "older-overlap") {
					assert.ok(
						r.reads >= 1,
						`${cell}: the gate did not defer, so the walk ran (${r.reads} reads)`,
					);
					assert.deepEqual(
						dropped,
						[],
						`${cell}: (iii) a page that touches the held block drops nothing, whether or not the walk reached further`,
					);
				} else {
					assert.deepEqual(
						dropped,
						[],
						`${cell}: (i) a flush with no page never drops a durable row`,
					);
					assert.equal(kept.length, r.heldDurable.length);
				}
			});
		}
	}
}

test("the invariant table runs the cells it says it runs", () => {
	// 13 flushes: 10 apply to every one of the 4 pane states (40 pairs) and 3
	// apply to one state each (3 pairs) = 43 pairs x 3 read outcomes = 129. What
	// is pinned is that the cells that RUN are the cells the product says, and
	// what the product is: a new flush or state changes this number on purpose.
	assert.equal(tableCellsRun, TABLE_CELLS);
	assert.equal(TABLE_CELLS, 129, "update the comments and commit text with it");
});

/*
 * The specific shapes the reviews found, named so a failure says which one
 * regressed. Each is also a cell of the table above; these state the claim.
 */
test("R3-1: a tool that starts and ends in ONE flush does not seal the pane when the label read fails", async () => {
	const r = await driveInvariant({
		state: "bare",
		flush: FLUSHES["a new fast tool"],
		outcome: "failed x3",
	});
	for (const id of r.heldDurable)
		assert.ok(r.after.includes(id), `${id} survives`);
	assert.equal(r.transcript.records.length, r.heldDurable.length + 1);
});

test("Q3-1: a tool that settles AFTER the reopen walk finished leaves the rows the walk reconnected", async () => {
	const tool = {
		type: "tool_execution_start",
		tool_call_id: "c-late",
		tool_name: "bash",
		started_at_epoch: 9999,
	};
	const { handle, painted } = await driveCachedReopen({
		away: 300,
		returnPage: (t) => ({
			cursor: t.rows[t.rows.length - REOPEN_PAGE - 1].id,
			entries: t.tail(REOPEN_PAGE).entries,
			coldReason: null,
			liveEvents: [tool],
		}),
	});
	const before = ids(handle().transcript);
	assert.ok(
		before.length >= 400,
		`the walk reconnected the block (${painted.length})`,
	);
	globalThis.__gapTail = () => ({
		entries: [],
		has_more: false,
		cursor_missing: false,
	});
	deliver(eventFrame(11, endFrameFor("c-late")));
	await pump();
	const after = ids(handle().transcript);
	assert.deepEqual(
		before.filter((id) => !after.includes(id)),
		[],
		"every previously painted row is still painted",
	);
});

test("Q3-1b: what a walk's own commits painted counts as held when the next snapshot arrives", async () => {
	// After the reopen walk the pane holds r301..r700, but the index the last FLUSH
	// left behind holds only the snapshot page and the cached block. An older
	// backend's page cut at r500 ends on a row only the walk painted: against the
	// live view it connects (no read); against the stale index it looked disjoint,
	// read, and - with the read failing - sealed the cached block away.
	const { transcript, handle } = await driveCachedReopen({ away: 300 });
	const before = ids(handle().transcript);
	const reads0 = historyReads();
	globalThis.__gapHistoryFaults = Array.from(
		{ length: 20 },
		(_, i) => globalThis.__gapHistoryReads + i,
	);
	const cut = transcript.page("r500", REOPEN_PAGE);
	deliver(openFrame(20, true));
	deliver(
		snapshotFrame(21, {
			cursor: "r600",
			entries: cut.entries,
			liveEvents: [],
		}),
	);
	await pump();
	assert.equal(
		historyReads() - reads0,
		0,
		"the page ends on a held row, so no read",
	);
	assert.deepEqual(
		before.filter((id) => !ids(handle().transcript).includes(id)),
		[],
		"nothing was dropped",
	);
});

test("Q3-2b: a walk whose read fails after /clear does not schedule a retry of the history it cleared", async () => {
	// An emptied pane reads, to the walk's failure arm, as a pane that never
	// loaded: it would retry on the stream's backoff and repaint the history.
	const base = longConversation({ awayRows: 0, total: 400 });
	const transcript = makeTranscript(base.rows);
	reset({ transcript });
	const runtime = makeRuntime();
	let sessionId = SESSION_A;
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(sessionId, Boolean(sessionId));
		return handle;
	};
	runtime.rerender();
	const page = () => ({
		liveEvents: [],
		cursor: transcript.rows.at(-101).id,
		entries: transcript.tail(100).entries,
		coldReason: null,
	});
	deliver(openFrame(1, true));
	deliver(snapshotFrame(2, page()));
	await pump();
	sessionId = SESSION_B;
	runtime.rerender();
	await pump();
	grow(transcript, 401, 700);
	sessionId = SESSION_A;
	runtime.rerender();
	const release = [];
	globalThis.__gapTail = () =>
		new Promise((_resolve, reject) =>
			release.push(() => reject(new Error("history unavailable"))),
		);
	deliver(openFrame(9, true));
	deliver(snapshotFrame(10, page()));
	await pump();
	assert.ok(release.length > 0, "the walk has a read out");
	handle.clearView();
	await pump();
	const timersBefore = globalThis.__gapTimers.length;
	for (let i = 0; i < 10 && release.length; i++) {
		release.shift()();
		await pump();
	}
	assert.equal(handle.transcript.records.length, 0, "the pane stays cleared");
	assert.equal(
		globalThis.__gapTimers.length,
		timersBefore,
		"and no retry of the cleared history is scheduled",
	);
});

test("a disjoint snapshot page that is the WHOLE journal seals nothing", async () => {
	// The journal was replaced by a shorter one: the page has no `has_more`, so
	// there is nothing behind it for the held block to be a hole in front of. A
	// seal here would set `hasMore` over a journal that has nothing above.
	const base = longConversation({ awayRows: 0, total: HELD_LAST });
	const transcript = makeTranscript(base.rows);
	reset({ transcript });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "r30",
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	const held = ids(handle.transcript);
	assert.equal(held.length, REOPEN_PAGE);
	globalThis.__gapTail = () => ({
		entries: [],
		has_more: false,
		cursor_missing: false,
	});
	const fresh = [];
	for (let i = 1; i <= 5; i++)
		fresh.push(assistantRow(`new${i}`, 100 + HELD_LAST + 50 + i, `new ${i}`));
	deliver(openFrame(3, true));
	deliver(
		snapshotFrame(4, {
			cursor: "new5",
			entries: fresh,
			coldReason: null,
			hasMore: false,
		}),
	);
	await pump();
	const after = ids(handle.transcript);
	assert.deepEqual(
		held.filter((id) => !after.includes(id)),
		[],
		"the held block is not sealed away",
	);
});

test("Q3-2c: the backoff retry of a nothing-painted walk is not fired into a view that was cleared meanwhile", async () => {
	// The retry timer is armed on an EMPTY pane; rows can arrive during its
	// backoff gap and a /clear can follow. Firing the retry then would answer the
	// clear with the history it removed.
	const base = longConversation({ awayRows: 0, total: 130 });
	const transcript = makeTranscript(base.rows);
	reset({ transcript, historyFaults: [0] });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: null,
			entries: [],
			liveEvents: [],
			coldReason: "no-runtime",
		}),
	);
	await pump();
	assert.ok(globalThis.__gapTimerCallbacks.length > 0, "a retry is armed");
	for (const frame of assistantFrames("a-gap")) deliver(eventFrame(3, frame));
	await pump();
	assert.ok(handle.transcript.records.length > 0, "a row arrived in the gap");
	handle.clearView();
	await pump();
	const reads = historyReads();
	for (const fire of globalThis.__gapTimerCallbacks.splice(0)) fire();
	await pump();
	assert.equal(historyReads(), reads, "the cleared view is not read for again");
	assert.equal(handle.transcript.records.length, 0, "and stays cleared");
});

/*
 * TWO SNAPSHOT FRAMES IN ONE FLUSH (a reconnect's replay). The seal's edge is the
 * OLDEST page's oldest row, which can only drop fewer rows than the newer page's
 * would; and it cuts at all only when NEITHER page touches the held block.
 * The held block is r31..r130; the journal grows to 430 and the two pages are
 * r231..r330 (older) and r331..r430 (newer), both disjoint from it.
 */
async function driveTwoSnapshots({ olderTouchesHeld, newerTouchesHeld }) {
	const base = longConversation({ awayRows: 0, total: HELD_LAST });
	const transcript = makeTranscript(base.rows);
	reset({ transcript });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "r30",
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	const held = heldIdsOf(transcript);
	grow(transcript, HELD_LAST + 1, 430);
	globalThis.__gapTail = () => ({
		entries: [],
		has_more: false,
		cursor_missing: false,
	});
	const olderPage = olderTouchesHeld
		? transcript.page("r229", REOPEN_PAGE) // r130..r229: touches the block at r130
		: transcript.page("r330", REOPEN_PAGE); // r231..r330
	const newerPage = newerTouchesHeld
		? transcript.page("r229", REOPEN_PAGE)
		: transcript.page("r430", REOPEN_PAGE); // r331..r430
	deliver(openFrame(3, true));
	deliver(
		snapshotFrame(4, {
			cursor: "r230",
			entries: olderPage.entries,
			coldReason: null,
		}),
	);
	deliver(
		snapshotFrame(5, {
			cursor: "r330",
			entries: newerPage.entries,
			coldReason: null,
		}),
	);
	await pump();
	return { held, transcript: handle.transcript, after: ids(handle.transcript) };
}

test("two snapshots in one flush over a disjoint block: the seal cuts at the OLDER page's oldest row", async () => {
	const r = await driveTwoSnapshots({
		olderTouchesHeld: false,
		newerTouchesHeld: false,
	});
	assert.equal(
		r.transcript.oldestId,
		"r231",
		"the edge is the older page's first row, not the newer page's (r331)",
	);
	assert.equal(r.transcript.hasMore, true);
	assert.deepEqual(
		r.held.filter((id) => r.after.includes(id)),
		[],
		"the held block is sealed",
	);
	assert.ok(
		r.after.includes("tool:call-231") && r.after.includes("tool:call-330"),
		"and the older page, the one that was painted, is kept whole",
	);
});

for (const [name, opts] of [
	[
		"the older page connects",
		{ olderTouchesHeld: true, newerTouchesHeld: false },
	],
	[
		"the newer page connects",
		{ olderTouchesHeld: false, newerTouchesHeld: true },
	],
]) {
	test(`two snapshots in one flush: no seal when ${name}`, async () => {
		const r = await driveTwoSnapshots(opts);
		assert.deepEqual(
			r.held.filter((id) => !r.after.includes(id)),
			[],
			"a page that touches the held block means there is no disjoint block to seal",
		);
	});
}

test("R4-1: a walk's fetched page that overlaps the batch only through a TOOL row has connected, so the walk stops at one read", async () => {
	// The walk's `joined` test compares a fetched entry with the batch's record
	// keys; a tool entry is `r<n>` on the wire and `tool:call-<n>` as a record,
	// so a raw-id comparison reads this overlap as no overlap and pages on.
	const base = longConversation({ awayRows: 0, total: HELD_LAST });
	const transcript = makeTranscript(base.rows);
	reset({ transcript });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: `r${HELD_LAST - REOPEN_PAGE}`,
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	grow(transcript, HELD_LAST + 1, HELD_LAST + 30);
	// r150 is a tool row; the batch's page is that one row, so the only thing
	// the walk's first (tail) page shares with the batch is a tool entry.
	const only = transcript.page("r150", 1).entries;
	assert.equal(only.length, 1);
	const reads0 = historyReads();
	deliver(openFrame(3, true));
	deliver(
		snapshotFrame(4, { cursor: "r149", entries: only, coldReason: null }),
	);
	await pump();
	assert.equal(historyReads() - reads0, 1, "one tail read joined and reached");
});

test("R4-3: /clear while a loadOlder read is in flight is not undone by the page it returns", async () => {
	// `loadOlder`'s staleness test is the SESSION epoch, which `/clear` does not
	// move, so the 100 rows the read returns used to repaint the cleared pane.
	const base = longConversation({ awayRows: 0, total: 400 });
	const transcript = makeTranscript(base.rows);
	reset({ transcript });
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: transcript.rows.at(-101).id,
			entries: transcript.tail(REOPEN_PAGE).entries,
			coldReason: null,
		}),
	);
	await pump();
	assert.equal(handle.transcript.hasMore, true);
	const release = [];
	const real = globalThis.__gapTail;
	globalThis.__gapTail = (request) =>
		new Promise((resolve) => release.push(() => resolve(real(request))));
	const pending = handle.loadOlder();
	await pump();
	assert.equal(release.length, 1, "the read is parked");
	handle.clearView();
	await pump();
	release.shift()();
	await pending;
	await pump();
	assert.equal(
		handle.transcript.records.length,
		0,
		"the page does not repaint what /clear removed",
	);
});

test("Q3-2: /clear while the reopen walk is in flight is not undone by the walk", async () => {
	const base = longConversation({ awayRows: 0, total: 400 });
	const transcript = makeTranscript(base.rows);
	reset({ transcript });
	const runtime = makeRuntime();
	let sessionId = SESSION_A;
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(sessionId, Boolean(sessionId));
		return handle;
	};
	runtime.rerender();
	const page = () => ({
		liveEvents: [],
		cursor: transcript.rows.at(-101).id,
		entries: transcript.tail(100).entries,
		coldReason: null,
	});
	deliver(openFrame(1, true));
	deliver(snapshotFrame(2, page()));
	await pump();
	sessionId = SESSION_B;
	runtime.rerender();
	await pump();
	grow(transcript, 401, 700);
	sessionId = SESSION_A;
	runtime.rerender();
	const release = [];
	const real = globalThis.__gapTail;
	globalThis.__gapTail = (request) =>
		request.beforeId === undefined
			? real(request)
			: new Promise((resolve) => release.push(() => resolve(real(request))));
	deliver(openFrame(9, true));
	deliver(snapshotFrame(10, page()));
	await pump();
	assert.ok(release.length > 0, "the walk has a read out");
	handle.clearView();
	await pump();
	for (let i = 0; i < 10 && release.length; i++) {
		release.shift()();
		await pump();
	}
	assert.equal(
		ids(handle.transcript).length,
		0,
		"nothing from the cleared history is painted back",
	);
});

test("replayed events paint even when the snapshot lands in a later batch", async () => {
	const plan = conversation({ withSteer: false, awayRows: 0 });
	const transcript = makeTranscript(plan.rows);
	reset({ transcript });
	const panel = await mount();

	// The replay of one reconnect, in a batch of its own: the frames of a
	// reconnect are not obliged to arrive inside a single animation frame, and the
	// scratch state they fold into is applied at the end of the batch that carried
	// them rather than thrown away because the snapshot is in the next one.
	const id = "a-replay";
	deliver(eventFrame(1, liveFrame("message_start", id)));
	deliver(
		eventFrame(2, liveFrame("message_update", id, { delta: "replayed " })),
	);
	deliver(eventFrame(3, liveFrame("message_update", id, { delta: "text" })));
	await pump();
	assert.ok(panel.row(id), "the replayed turn is painted in its own batch");
	assert.equal(
		panel.row(id).text,
		"replayed text",
		"in arrival order, with nothing dropped at the batch boundary",
	);

	// The snapshot follows in the next batch and is still the authority: the
	// durable page wins by id, and the seed's delta is not applied twice.
	deliver(openFrame(4, false));
	deliver(
		snapshotFrame(5, {
			cursor: plan.cursor,
			entries: transcript.page(plan.cursor, SNAPSHOT_PAGE).entries,
			liveEvents: [liveFrame("message_update", id, { delta: "text" })],
		}),
	);
	await pump();
	assert.ok(panel.row(id), "the row survives the snapshot that follows it");
	assert.equal(
		panel.row(id).text,
		"replayed text",
		"and is not doubled by the seed",
	);
});

/* ------------------------------------- the readings a reconnect must not blank */

/*
 * The reported defect: while viewing a busy session the pane alternated between
 * a conversation-LOADING state - the send control unusable and NO composer
 * readouts at all - and the loaded state, at the stream's own cadence of ~1.5-4 s.
 *
 * The backend ends the stream that often for a busy session and answers every
 * reconnect with `open {gap: true}` (the bridge rotates its epoch on a cold
 * re-acquire), and this hook handled BOTH a `gap` frame and a gapped `open` by
 * clearing `frontend` - which is exactly what the readings strip renders
 * NOTHING for. So the four readings blanked and returned, once per reconnect.
 *
 * The cases below drive the REAL hook through those frame sequences and assert
 * on the readings expression the pane itself uses, in both directions: held
 * across a transient reconnect (R1), and still dropped by every terminal state
 * (R3) rather than held forever.
 */

/** The transport's own `end`, as main's relay and the dev proxy both emit it. */
function endStream() {
	const active = subscriptions.at(-1);
	assert.ok(active, "no subscription to end");
	active.onEvent({ kind: "end" });
}

/** The plan and the first snapshot every case here starts from. */
async function paneAtFirstSnapshot() {
	const plan = conversation({ withSteer: false, awayRows: 0 });
	const transcript = makeTranscript(plan.rows);
	reset({ transcript });
	const panel = await mount();
	const page = () => transcript.page(plan.cursor, SNAPSHOT_PAGE).entries;
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, { cursor: plan.cursor, entries: page(), liveEvents: [] }),
	);
	await pump();
	assert.ok(
		panel.readings(),
		"the first snapshot is what gives the pane its readings",
	);
	return { plan, page, panel };
}

test("a gap between two snapshots holds the readings instead of blanking the composer", async () => {
	const { plan, page, panel } = await paneAtFirstSnapshot();
	const painted = panel.readings();

	// The reconnect's own open, which is what a busy session answers with: the
	// bridge's epoch rotated, so the receipt cannot be replayed and the frame
	// says so. This is the frame that blanked the strip.
	deliver(openFrame(9, true));
	await pump();
	assert.equal(
		panel.readings(),
		painted,
		"the readings a reconnect must not blank are still the ones it painted",
	);
	assert.equal(
		panel.handle().frontend,
		null,
		"while the AUTHORITATIVE frontend is still dropped, so the replacement stream's frames are replay",
	);
	assert.equal(
		panel.status(),
		"reconnecting",
		"and the pane says the connection is not live, which is what keeps the hold honest",
	);
	assert.equal(
		panel.handle().heldFrontend,
		painted,
		"the hold is the snapshot's own object, not a copy that could drift from it",
	);
	/*
	 * AND THE PAIR THE CLAIM SURFACES READ KEEPS ITS STREAMING READING (operator
	 * incident, 2026-10-07): `(frontend ?? heldFrontend)?.streaming` is what
	 * `chat-page.tsx`'s `turnAlive` feeds the working line and the composer's
	 * hint, so the in-flight claim survives this whole gap - which is what the
	 * operator's flapping link showed it did NOT do. Asserted here, on the hook's
	 * own handle and in the same test as the hold, because `frontend` alone is
	 * deliberately null through a gap and the two facts stand or fall together:
	 * a hold that lost its `streaming` reading would blank the claim just as
	 * surely as one that was never taken.
	 */
	assert.equal(
		(panel.handle().frontend ?? panel.handle().heldFrontend)?.streaming,
		true,
		"the hold keeps a streaming reading for the claim surfaces while the frontend is null",
	);
	/*
	 * AND THE SESSION IS NOT REPORTED MISSING, which is the whole of the
	 * composer's refusal on this path: the pane's `unavailable` is
	 * `sessionGone || view.missing`, and `view.missing` is written by the 404 arm
	 * alone. A gap reaching it would refuse the composer's input for a
	 * conversation that is still there, so this is the assertion that keeps R1's
	 * fix from being about looks only.
	 */
	assert.equal(
		panel.handle().missing,
		false,
		"a reconnect is not a conversation this machine does not have",
	);

	// Live again, then the server's own `gap` FRAME - the other door into the same
	// state, and the one a stream that dies mid-flight leaves behind. Deliberately
	// with no replacement snapshot after it: the hold has to survive the window
	// where nothing has answered yet, which is the whole of the operator's wait.
	deliver(openFrame(10, false));
	deliver(
		snapshotFrame(11, { cursor: plan.cursor, entries: page(), liveEvents: [] }),
	);
	await pump();
	assert.equal(panel.status(), "live", "the reconnect's snapshot lands");
	const relaid = panel.readings();

	deliver({ session_id: SESSION_A, type: "gap" });
	await pump();
	assert.equal(
		panel.readings(),
		relaid,
		"a bare gap frame does not blank the readings either",
	);
	assert.equal(panel.status(), "reconnecting", "and it is what says so");
});

test("a fresh snapshot replaces the held readings wholesale", async () => {
	const { plan, page, panel } = await paneAtFirstSnapshot();
	const painted = panel.readings();
	deliver(openFrame(9, true));
	await pump();
	assert.equal(panel.readings(), painted, "the hold is in place");

	const second = snapshotFrame(10, {
		cursor: plan.cursor,
		entries: page(),
		liveEvents: [],
	});
	/*
	 * The owner's own new values, so "replaced wholesale" is falsifiable: a merge
	 * that kept the held context reading would satisfy a test that only asserted
	 * the hold was still there.
	 */
	second.payload.frontend.snapshot.context_tokens = 4321;
	second.payload.frontend.snapshot.conversation_title =
		"Conversation A, resumed";
	deliver(second);
	await pump();

	const readings = panel.readings();
	assert.equal(
		readings,
		panel.handle().frontend,
		"the held copy IS the painted frontend once a snapshot lands",
	);
	assert.equal(readings.context_tokens, 4321, "with the new snapshot's value");
	assert.equal(
		readings.conversation_title,
		"Conversation A, resumed",
		"and its title",
	);
	assert.deepEqual(
		Object.keys(readings).sort(),
		Object.keys(second.payload.frontend.snapshot).sort(),
		"and the snapshot's own field set, with nothing of the held copy merged in",
	);
});

test("a 404 for the session still clears the held readings", async () => {
	const { panel } = await paneAtFirstSnapshot();
	deliver(openFrame(9, true));
	await pump();
	assert.ok(panel.readings(), "the readings are held across the reconnect");

	const active = subscriptions.at(-1);
	assert.ok(active, "the subscription the failure is reported on");
	active.onEvent({ kind: "error", status: 404, detail: "no such session" });
	await pump();

	assert.equal(panel.handle().missing, true, "the failure is the terminal one");
	assert.equal(panel.status(), "unavailable", "and the pane says so");
	assert.equal(
		panel.readings(),
		null,
		"a conversation this host does not have has no readings to hold, and holding them would describe a session that does not exist",
	);
});

test("a spent retry budget still clears the held readings", async () => {
	const { panel } = await paneAtFirstSnapshot();
	deliver(openFrame(9, true));
	await pump();
	assert.ok(panel.readings(), "the readings are held across the reconnect");

	// The budget is the hook's own (`STREAM_RETRY_DELAYS_MS`), so this walks it
	// rather than restating the count: the claim is about the state the pane ends
	// in, not about how many attempts it takes to get there.
	for (let i = 0; i < 12 && panel.status() !== "unavailable"; i++) {
		endStream();
		await pump();
	}

	assert.equal(
		panel.status(),
		"unavailable",
		"the stream failed its way through the whole retry budget",
	);
	assert.ok(panel.handle().failure, "and the pane has the sentence for it");
	assert.equal(
		panel.readings(),
		null,
		"the readings go with the budget: a reading held past it would be the only thing still claiming a stream",
	);
});

test("a session change drops the held readings", async () => {
	const plan = conversation({ withSteer: false, awayRows: 0 });
	const transcript = makeTranscript(plan.rows);
	reset({ transcript });
	let sessionId = SESSION_A;
	const panel = await mount(() => sessionId);
	const page = () => transcript.page(plan.cursor, SNAPSHOT_PAGE).entries;
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, { cursor: plan.cursor, entries: page(), liveEvents: [] }),
	);
	await pump();
	const painted = panel.readings();
	assert.ok(painted, "the conversation's readings are painted");
	assert.equal(
		panel.handle().heldFrontend,
		painted,
		"and mirrored into the hold",
	);

	// The switch itself: the panel is keyed by identity, so this is a fresh mount
	// with a new argument rather than a mutation of the old view.
	sessionId = SESSION_B;
	panel.rerender();
	await pump();

	assert.equal(
		panel.handle().heldFrontend,
		null,
		"another conversation's model, effort, context and spend must not be held on this one",
	);
	assert.equal(
		panel.handle().frontend,
		null,
		"and the authoritative frontend goes with it, as it always did",
	);
	assert.equal(
		panel.readings(),
		null,
		"so the composer draws nothing until this conversation reports",
	);
});

test("/clear drops the held readings and leaves the live ones alone", async () => {
	const { panel } = await paneAtFirstSnapshot();
	const painted = panel.readings();
	assert.equal(panel.handle().heldFrontend, painted, "the hold is in place");

	panel.handle().clearView();
	await pump();

	assert.equal(
		panel.handle().heldFrontend,
		null,
		"a cleared view deliberately has nothing behind it, so the hold goes with it",
	);
	assert.equal(
		panel.handle().frontend,
		painted,
		"while the live snapshot is untouched - /clear is view-only",
	);
	assert.equal(
		panel.readings(),
		painted,
		"and the composer's readings are unaffected: they come from the live frontend",
	);
});

/* ------------------------------------------- the older-page ask, through the hook */

/*
 * Loader-continuity round 1 (R1-3, R1-6a). The reducer and loader suites
 * (`transcript-cursor-continuity`, `loader-state-machine`) drive the loader over
 * a fake reader; these cases drive the SHIPPED hook, because two of the things
 * they promise live in the hook and nowhere else: the failed row's single writer
 * (`olderFailed`, written from the outcome of ANY caller) and the meaning of
 * "the conversation on screen" for a page still in flight (a per-visit epoch,
 * not the session id).
 */

/** A pane on a 600-row conversation whose snapshot holds only the newest page. */
async function pagedPane({ olderRead }) {
	const plan = longConversation({ awayRows: 0, total: 600 });
	const transcript = makeTranscript(plan.rows);
	reset({ transcript });
	// The older-page reads are the case's to script (fail, hold, answer); the
	// tail reads keep answering as the journal does.
	globalThis.__gapTail = (request) =>
		request.beforeId === undefined
			? transcript.tail(request.limit)
			: olderRead(request, transcript);
	let sessionId = SESSION_A;
	const panel = await mount(() => sessionId);
	const snapshot = (seq) => {
		deliver(openFrame(seq, true));
		deliver(
			snapshotFrame(seq + 1, {
				cursor: plan.cursor,
				entries: transcript.page(plan.cursor, SNAPSHOT_PAGE).entries,
				liveEvents: [],
			}),
		);
	};
	snapshot(1);
	await pump();
	return {
		plan,
		transcript,
		panel,
		snapshot,
		switchTo: async (next) => {
			sessionId = next;
			panel.rerender();
			await pump();
		},
	};
}

const olderReads = () =>
	requests.filter(
		(request) =>
			request.op === "sessions.history" && request.beforeId !== undefined,
	);

test("olderFailed is written from a failed page whoever asked, and only an applied page clears it", async () => {
	let fail = true;
	const { panel } = await pagedPane({
		olderRead: (request, journal) => {
			if (fail) throw new Error("history unavailable");
			return journal.pageBefore(request.beforeId, request.limit);
		},
	});
	assert.equal(
		panel.handle().olderFailed,
		false,
		"a fresh pane has not failed",
	);

	// Not the scroll pump: the align fetch, the jump walk and the mentioned-files
	// scan all call this same function, and the row must still reach the reader.
	const failed = await panel.handle().loadOlderDetailed();
	await pump();
	assert.deepEqual(failed, { kind: "failed", reason: "request" });
	assert.equal(panel.handle().olderFailed, true, "a real failure is painted");

	fail = false;
	const held = panel.handle().transcript.oldestId;
	const applied = await panel.handle().loadOlderDetailed();
	await pump();
	assert.equal(applied.kind, "applied");
	assert.notEqual(panel.handle().transcript.oldestId, held, "the cursor moved");
	assert.equal(
		panel.handle().olderFailed,
		false,
		"an applied page clears the failed row",
	);
});

test("olderFailed is cleared by /clear and by a session switch", async () => {
	const { panel, snapshot, switchTo } = await pagedPane({
		olderRead: () => {
			throw new Error("history unavailable");
		},
	});
	await panel.handle().loadOlderDetailed();
	await pump();
	assert.equal(panel.handle().olderFailed, true);

	panel.handle().clearView();
	await pump();
	assert.equal(
		panel.handle().olderFailed,
		false,
		"/clear discards the rows the failure described",
	);

	// A failure again (a fresh snapshot gives the pane a cursor to ask from),
	// then the reader leaves: the failure belongs to the journal it happened on.
	snapshot(20);
	await pump();
	await panel.handle().loadOlderDetailed();
	await pump();
	assert.equal(panel.handle().olderFailed, true, "the failure is back");
	await switchTo(SESSION_B);
	assert.equal(
		panel.handle().olderFailed,
		false,
		"a failure belongs to the journal it happened on",
	);
});

test("a lost race never sets olderFailed, even when the abandoned request then rejects", async () => {
	let reject;
	const gate = new Promise((_, fail) => {
		reject = fail;
	});
	const { panel, switchTo } = await pagedPane({
		olderRead: async () => {
			await gate;
		},
	});
	const pending = panel.handle().loadOlderDetailed();
	await settle();
	await switchTo(SESSION_B);
	reject(new Error("history unavailable"));
	await pending;
	await pump();
	assert.equal(
		panel.handle().olderFailed,
		false,
		"a request for the conversation the reader left says nothing about this one",
	);
});

test("a page still out for A when the reader goes A -> B -> A is dropped, and cannot seed the returning view's cursor", async () => {
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const { panel, plan, snapshot, switchTo } = await pagedPane({
		olderRead: async (request, journal) => {
			await gate;
			return journal.pageBefore(request.beforeId, request.limit);
		},
	});
	const before = panel.handle().transcript.oldestId;
	const pending = panel.handle().loadOlderDetailed();
	await settle();
	assert.equal(olderReads().length, 1, "the page is out");

	await switchTo(SESSION_B);
	await switchTo(SESSION_A);
	// The returning view's transcript starts empty (or from the paint cache);
	// the old page then lands on it.
	release();
	const outcome = await pending;
	await pump();
	assert.equal(
		outcome.kind,
		"stale",
		"the page belongs to the previous visit, whatever the session id says",
	);

	// The returning view's own snapshot is what defines its cursor: it must be
	// the newest page's first entry, not the deep page the stale ask carried.
	snapshot(30);
	await pump();
	const oldest = panel.handle().transcript.oldestId;
	assert.equal(
		oldest,
		plan.rows[plan.rows.length - SNAPSHOT_PAGE].id,
		`the cursor comes from the snapshot, not the stale page (was ${before}, now ${oldest})`,
	);
});

/*
 * THE OPEN-FRAME ARM'S OWN GUARANTEE (C1, lane U1). `pageIsPaintedTail` grew a
 * third proof: a page whose facts ATTEST where it begins - the oldest run's
 * opening user row, on a page the turn-aligned cut was allowed to extend -
 * covers a held row strictly inside its own span, so a pane whose rows lie
 * inside the page owes no read even when the id-overlap test cannot say so.
 *
 * The widening is only safe if it does NOT reach the case it was built beside:
 * a cached block sitting BEHIND such a page is #876's seam, and #883's whole
 * point is that a reopen must still walk back to it. This case is that pair:
 * the same reopen, the same 300 rows written while away, an open-frame page
 * whose start IS attested - and the read count is unchanged from the base
 * walk, because every held row is at or below the attested start.
 */
test("an open-frame page that attests its start still walks to the cached block behind it (#883)", async () => {
	const { transcript, painted, reads } = await driveCachedReopen({
		away: 300,
		returnPage: (t) => {
			const entries = t.tail(REOPEN_PAGE).entries;
			const newest = entries[entries.length - 1];
			return {
				cursor: t.rows[t.rows.length - REOPEN_PAGE - 1].id,
				entries,
				coldReason: null,
				openFrame: {
					runs_state: "ready",
					head_cut: false,
					runs: [
						{
							run_key: recordIdOf(newest),
							opening_user_id: entries[0].id,
							closing_answer_id: recordIdOf(newest),
							settled: true,
							action_count: 3,
							worked_seconds: 12,
							complete: true,
						},
					],
				},
			};
		},
	});
	assert.deepEqual(
		painted,
		transcript.rows.map(recordIdOf).slice(REOPEN_TOTAL - REOPEN_PAGE),
		"no range is dropped: every held row and every row written while away",
	);
	assert.equal(
		reads,
		4,
		"the facts attest the page's start, not the pane's block - the walk runs as it does without them",
	);
});

/*
 * THE COLD-INDEX PAIR (`docs/DESKTOP_API.md`, "Why `building` rather than a scan
 * on the hot path"): a journal with no resident index answers `runs_state:
 * "building"` on the snapshot - today's page, no facts - and `ready` with facts
 * on the `/history` that follows within the same open. That transition is the
 * one a client could turn into an extra painted state, and the reason it cannot
 * here is the wiring this case pins: the pane's facts come from the page
 * EMBEDDED IN THE FRAME it applied and from nothing else. `view.history` is
 * written on the snapshot arm alone, while every `/history` read merges its rows
 * into the transcript through `applyHistoryPage` - so a bar drawn from the
 * fallback stays drawn from the fallback and the later answer's facts cannot
 * move it after the paint.
 */
test("a `/history` answer that carries facts cannot re-condense the page the frame painted (`building` -> `ready`)", async () => {
	const plan = conversation({ withSteer: false, awayRows: 0 });
	const transcript = makeTranscript(plan.rows);
	reset({ transcript });
	const pane = await mount();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: plan.cursor,
			entries: transcript.tail(SNAPSHOT_PAGE).entries,
			coldReason: null,
			openFrame: { runs_state: "building", head_cut: false },
		}),
	);
	await pump();
	assert.ok(pane.ids().length > 0, "the frame painted its page");
	assert.equal(
		pane.handle().history?.runs_state,
		"building",
		"the pane's page is the frame's, and it says the facts are not ready",
	);
	assert.equal(
		pane.handle().history?.runs,
		undefined,
		"and it carries no facts to read",
	);
	/*
	 * The follow-up read, from the same reader one moment later: facts, and for a
	 * run the page the pane painted does not describe.
	 */
	globalThis.__gapTail = (request) => ({
		...transcript.tail(request.limit),
		runs_state: "ready",
		head_cut: false,
		runs: [
			{
				run_key: "a-runs-own-answer",
				opening_user_id: "a-runs-own-opening-row",
				closing_answer_id: "a-runs-own-answer",
				settled: true,
				action_count: 300,
				failed_count: 4,
				worked_seconds: 5793.695,
				complete: true,
			},
		],
	});
	const readsBefore = historyReads();
	await pane.handle().loadOlder();
	await pump();
	assert.equal(
		historyReads(),
		readsBefore + 1,
		"the follow-up read really happened, facts and all",
	);
	assert.equal(
		pane.handle().history?.runs_state,
		"building",
		"and the page the pane reads its facts from is STILL the frame's",
	);
	assert.equal(
		pane.handle().history?.runs,
		undefined,
		"so no fact reached the view",
	);
	/*
	 * And the SHIPPED adapter, asked the way the transcript asks it
	 * (`open-frame.ts`), reads nothing from that page - which is the plan-level
	 * form of the claim: the bar the frame painted cannot be re-drawn from facts
	 * that arrived later.
	 */
	assert.equal(
		openFrameFacts(pane.handle().history),
		null,
		"nothing can re-condense after the paint",
	);
});

/*
 * THE OPEN-FRAME NEGOTIATION ON THE WIRE (agent review round 1, F6). Both halves
 * of the contract's "an old core keeps today's page" claim are asserted here
 * rather than left to inspection: the pane asks for the open frame on its
 * subscription AND on every `/history` read when the capability says the backend
 * serves one, and asks for nothing when it does not.
 *
 * WHY THE HOOK'S OPTION IS THE CAPABILITY'S ANSWER. `chat-page.tsx` passes
 * `desktopFeatureEnabled(panelCapabilities.data, "open_frame")`, which is
 * `=== "enabled"` - so an old backend, which advertises no such capability,
 * answers false and every request below carries the flag off. That projection is
 * pinned in `warm-session.test.mjs` (the panel's own text); this case pins what
 * the hook then does with it.
 */
test("the pane asks for the open frame exactly when the capability says so (F6)", async () => {
	const plan = conversation({ withSteer: false, awayRows: 6 });
	for (const negotiated of [true, false]) {
		const transcript = makeTranscript(plan.rows);
		reset({ transcript });
		const runtime = makeRuntime();
		let handle;
		runtime.render = () => {
			handle = useCanonicalSessionStream(
				SESSION_A,
				true,
				true,
				"pane-identity",
				{ openFrame: negotiated },
			);
			return handle;
		};
		runtime.rerender();
		const subscribed = subscriptions.at(-1).args;
		assert.equal(
			subscribed.openFrame,
			negotiated,
			`the subscribe carries the negotiation (${negotiated})`,
		);
		deliver(openFrame(1, true));
		deliver(
			snapshotFrame(2, {
				cursor: plan.cursor,
				entries: transcript.tail(SNAPSHOT_PAGE).entries,
				openFrame: { runs_state: "unsupported" },
			}),
		);
		await pump();
		/*
		 * One read, which is the only way this case can speak for the reads the
		 * walk and the pager issue later: the flag is read from a ref at the moment
		 * each request is built, so what it carries is the capability's answer for
		 * THIS request, never a snapshot taken at mount.
		 */
		await handle.loadOlder();
		await pump();
		const reads = requests.filter(
			(request) => request.op === "sessions.history",
		);
		assert.ok(reads.length > 0, "a read really was issued");
		assert.deepEqual(
			reads.map((request) => request.openFrame),
			reads.map(() => negotiated),
			`every read carries the negotiation (${negotiated})`,
		);
	}
});

/*
 * AN OLDER PAGE READ WHILE THE OWNER'S INDEX IS BUILDING (operator report,
 * 2026-10-26, session `7c8130c573dd`, on 0.44.0): yesterday's rows painted
 * BELOW this afternoon's at the trailing end of a long, compacted manager
 * session, and the order corrected itself on reload.
 *
 * The journal was in order. The shape that produces it: the open's page is
 * READY (every row carries `journal_seq` under the current domain), then the
 * reader scrolls up while the journal keeps growing - a 113 MB journal that is
 * appended to every few seconds is the common case - so the owner's resident
 * index is stale and the `before_id` page answers `building`: the right rows,
 * no coordinates (`desktop_sessions.py::_journal_page`). Those rows reached the
 * ranker with no placement of their own and were stamped as having ARRIVED
 * behind the newest placed row, so they ranked after it; a live row then
 * anchored behind them, and the late `journal_order_ready` correction moved
 * both again. A continuation is older than every row the reader holds by
 * construction (`before_id` is exclusive and is the reader's own cursor), so
 * its rows belong above them until coordinates say exactly where.
 *
 * Recorded after EVERY commit: no commit may move a row already shown into a
 * different position relative to another row already shown.
 */
test("an older page read while the owner's index is building lands above the tail and stays there", async (t) => {
	const DAY = 86_400;
	const yesterday = 1_792_960_000;
	const today = yesterday + DAY;
	const older = [
		userRow("y-user", yesterday, "Yesterday's question."),
		assistantRow("y-answer", yesterday + 1, "Yesterday's answer."),
		toolRow("y-tool", yesterday + 2, "call-y", "bash", "ok"),
		assistantRow("y-close", yesterday + 3, "Yesterday's close-out."),
	];
	const tail = [
		{
			id: "compaction-today",
			ts: today,
			type: "compaction",
			payload: { summary: "s", tokens_before: 900000 },
		},
		row("peer-today", today + 1, {
			kind: "custom",
			custom_type: "peer_message",
			details: { text: "A peer reported in an hour ago." },
		}),
		assistantRow("t-answer", today + 2, "This afternoon's answer."),
		toolRow("t-tool", today + 3, "call-t", "bash", "ok"),
		assistantRow("t-close", today + 4, "This afternoon's close-out."),
	];
	const journal = [...older, ...tail];
	const seqOf = new Map(journal.map((entry, index) => [entry.id, index]));
	const ready = (entries) =>
		entries.map((entry) => ({ ...entry, journal_seq: seqOf.get(entry.id) }));
	const transcript = makeTranscript(journal);
	reset({ transcript });
	/*
	 * Until the reader scrolls, the owner's index is current: a tail-type read
	 * (the open's reconcile walk) answers the same READY tail the snapshot
	 * carried, so the only uncoordinated page in this case is the one under test.
	 */
	globalThis.__gapTail = () => ({
		entries: ready(tail),
		has_more: true,
		cursor_missing: false,
		journal_generation: "domain-today",
		journal_order_state: "ready",
	});
	/*
	 * The owner answers the repair read (`sessions.get`) with a snapshot frame,
	 * as a real owner does (QA round 1, Q5): `ready` with `journal_ordinals` for
	 * every requested id while its index is current, `building` (no domain, no
	 * coordinates) once the reader has scrolled and the journal has outgrown it.
	 * With no answer the repair loop threw and never ran in this case.
	 */
	let ownerReady = true;
	globalThis.__gapGet = (request) => {
		const asked = request.orderIds ?? [];
		return snapshotFrame(20, {
			cursor: tail.at(-1).id,
			entries: ownerReady ? ready(tail) : tail,
			liveEvents: [],
			streaming: false,
			hasMore: true,
			openFrame: ownerReady
				? {
						journal_generation: "domain-today",
						journal_order_state: "ready",
						journal_ordinals: Object.fromEntries(
							asked
								.filter((id) => seqOf.has(id))
								.map((id) => [id, seqOf.get(id)]),
						),
						journal_missing_ids: asked.filter((id) => !seqOf.has(id)),
					}
				: { journal_order_state: "building" },
		});
	};
	const panel = await mountWithJournalOrder();
	const commits = [];
	const capture = (source) => commits.push({ source, ids: panel.ids() });

	deliver(openFrame(1, false));
	deliver(
		snapshotFrame(2, {
			cursor: tail.at(-1).id,
			entries: ready(tail),
			liveEvents: [],
			streaming: false,
			hasMore: true,
			openFrame: {
				journal_generation: "domain-today",
				journal_order_state: "ready",
			},
		}),
	);
	await pump();
	capture("open (ready page)");
	assert.ok(panel.ids().includes("t-close"), "the open painted its page");

	// The reader scrolls up; the index is stale, so the page carries no seqs.
	ownerReady = false;
	globalThis.__gapTail = (request) => ({
		...transcript.pageBefore(request.beforeId, request.limit),
		journal_order_state: "building",
	});
	await panel.handle().loadOlder();
	await pump();
	capture("load older (building)");

	// Live rows while the coordinates are still owed: a peer message and a tool.
	deliver(
		eventFrame(3, {
			type: "history_delta",
			messages: [
				{
					id: "peer-live",
					kind: "custom",
					custom_type: "peer_message",
					details: { text: "A peer reports in now." },
				},
			],
		}),
	);
	await pump();
	capture("live peer row");
	deliver(
		eventFrame(4, {
			type: "message_end",
			message: {
				id: "live-answer",
				role: "assistant",
				content: [{ type: "text", text: "Live answer." }],
				tool_calls: [],
			},
		}),
	);
	await pump();
	capture("live assistant row");

	// The owner's late correction for the older rows, then for the live ones.
	deliver(
		eventFrame(5, {
			type: "journal_order_ready",
			journal_generation: "domain-today",
			rows: older.map((entry) => ({
				id: entry.id,
				journal_seq: seqOf.get(entry.id),
			})),
		}),
	);
	await pump();
	capture("correction: older rows");
	deliver(
		eventFrame(6, {
			type: "journal_order_ready",
			journal_generation: "domain-today",
			rows: [
				{ id: "peer-live", journal_seq: journal.length },
				{ id: "live-answer", journal_seq: journal.length + 1 },
			],
		}),
	);
	await pump();
	capture("correction: live rows");

	const series = commits
		.map(({ source, ids: order }) => `  ${source}: ${order.join(" ")}`)
		.join("\n");
	// The commit series is the evidence, so a passing run prints it too.
	t.diagnostic(`committed orders:\n${series}`);
	const olderIds = older.map(recordIdOf);
	const tailIds = tail.map(recordIdOf).filter((id) => panel.ids().includes(id));
	const afterLoad = commits[1].ids;
	assert.ok(
		olderIds.every((id) => afterLoad.includes(id)),
		`the older page painted\n${series}`,
	);
	assert.ok(
		Math.max(...olderIds.map((id) => afterLoad.indexOf(id))) <
			Math.min(...tailIds.map((id) => afterLoad.indexOf(id))),
		`every row of the older page sits above every row of the tail\n${series}`,
	);
	// No commit reorders rows an earlier commit already showed.
	for (let at = 1; at < commits.length; at++) {
		const before = commits[at - 1].ids;
		const after = commits[at].ids;
		const shared = before.filter((id) => after.includes(id));
		assert.deepEqual(
			after.filter((id) => shared.includes(id)),
			shared,
			`"${commits[at].source}" reordered rows already shown\n${series}`,
		);
	}
	assert.deepEqual(
		panel.ids(),
		[...olderIds, ...tailIds, "peer-live", "live-answer"],
		`the settled order is the journal's\n${series}`,
	);
});

/*
 * A DOMAIN ROTATION AFTER A BUILDING CONTINUATION (PR #1436 review round 1,
 * R1-M1 / QA Q2, QA scenarios S12 and S13).
 *
 * `Transcript.compact_file` rewrites the journal with `os.replace`. The new
 * inode makes `refresh_index` do a full rescan under a fresh `uuid4`
 * `journal_generation`, so every long, compacted session reaches this shape.
 * The steps: the reader opens on a ready page, loads an older page while the
 * index is `building`, and the journal grows and rotates. The pane then sees
 * the new domain through a tail that covers only the newest rows. That happens
 * through a same-pane reconnect (S12) or a session switch and cold reopen (S13).
 * Then the owner places every older row in the new domain.
 *
 * Before the fix, the continuation rows carried a false "arrived behind the
 * tail" anchor. After the rotation the old tail rows were anchored behind them,
 * which closed a loop that kept the whole loop coordinate-less for good: the
 * settled order stayed `n… y… t…` with nothing left to ask. The owner here
 * answers the repair read (`sessions.get`) with a real snapshot frame, as a
 * real owner does (QA round 1, Q5), so the repair path runs with real answers.
 */
async function rotationAfterBuildingContinuation(route) {
	const older = [
		userRow("y-user", 1_000, "Yesterday's question."),
		assistantRow("y-answer", 1_001, "Yesterday's answer."),
		assistantRow("y-close", 1_002, "Yesterday's close-out."),
	];
	const tail = [
		userRow("t-user", 2_000, "This afternoon's question."),
		assistantRow("t-answer", 2_001, "This afternoon's answer."),
		assistantRow("t-close", 2_002, "This afternoon's close-out."),
	];
	const newer = [
		userRow("n1", 3_000, "A new question."),
		assistantRow("n2", 3_001, "A new answer."),
		assistantRow("n3", 3_002, "A new close-out."),
	];
	const journal = [...older, ...tail, ...newer];
	// The rescan numbers the rewritten journal afresh; any other seqs would do.
	const seqIn = (generation, id) =>
		journal.findIndex((entry) => entry.id === id) +
		(generation === "domain-g1" ? 0 : 500);
	const ready = (entries, generation) => ({
		entries: entries.map((entry) => ({
			...entry,
			journal_seq: seqIn(generation, entry.id),
		})),
		has_more: true,
		cursor_missing: false,
		journal_generation: generation,
		journal_order_state: "ready",
	});
	/*
	 * The owner's answer to the repair read (`sessions.get`): a snapshot frame
	 * carrying the domain's tail page, plus `journal_ordinals` for every
	 * requested id the journal holds and `journal_missing_ids` for the rest.
	 * That is the shape `transcript_index.apply_journal_order` writes.
	 */
	const owner =
		(generation, page, state = "ready") =>
		(request) => {
			if (state === "building")
				return snapshot(20, { entries: page, journal_order_state: "building" });
			const answer = ready(page, generation);
			const asked = request.orderIds ?? [];
			const held = (id) => journal.some((entry) => entry.id === id);
			answer.journal_ordinals = Object.fromEntries(
				asked.filter(held).map((id) => [id, seqIn(generation, id)]),
			);
			answer.journal_missing_ids = asked.filter((id) => !held(id));
			return snapshot(20, answer);
		};
	const transcript = makeTranscript([...older, ...tail]);
	reset({ transcript });
	globalThis.__gapTail = (request) =>
		request.beforeId === undefined
			? ready(tail, "domain-g1")
			: {
					...transcript.pageBefore(request.beforeId, request.limit),
					journal_order_state: "building",
				};
	let sessionId = SESSION_A;
	const panel = await mountWithJournalOrder(() => sessionId);
	globalThis.__gapGet = (request) => owner("domain-g1", tail)(request);
	const commits = [];
	const capture = (source) => commits.push({ source, ids: panel.ids() });
	const snapshot = (seq, page) =>
		snapshotFrame(seq, {
			cursor: page.entries.at(-1).id,
			entries: page.entries,
			liveEvents: [],
			streaming: false,
			hasMore: true,
			// A `building` answer names no domain, so it carries no generation key.
			openFrame: {
				...(page.journal_generation
					? { journal_generation: page.journal_generation }
					: {}),
				journal_order_state: page.journal_order_state,
				...(page.journal_ordinals
					? {
							journal_ordinals: page.journal_ordinals,
							journal_missing_ids: page.journal_missing_ids,
						}
					: {}),
			},
		});

	deliver(openFrame(1, false));
	deliver(snapshot(2, ready(tail, "domain-g1")));
	await pump();
	capture("open (ready, g1)");
	// From the scroll on, the owner's g1 index is stale: every read it answers,
	// the repair read included, is `building` and carries no coordinate.
	globalThis.__gapGet = owner("domain-g1", tail, "building");
	await panel.handle().loadOlder();
	await pump();
	capture("load older (building)");

	// The journal grows and is rewritten: the owner now answers in g2, and a
	// long journal's reads are bounded: the tail covers only the newest rows,
	// and the reconcile walk's `before_id` read reaches only the newest rows it
	// already holds (QA's S12 capped every tail-type read at 3 rows). The
	// journal keeps growing, so that read finds the index stale again and
	// answers `building`. The older page's rows are therefore NOT re-read: g2
	// placement reaches them only through the repair read and the owner's
	// correction, which is the shape that closed the anchor loop.
	transcript.rows.push(...newer);
	globalThis.__gapTail = (request) =>
		request.beforeId === undefined
			? ready(newer, "domain-g2")
			: {
					...transcript.pageBefore(
						request.beforeId,
						Math.min(request.limit, newer.length),
					),
					journal_order_state: "building",
				};
	// The repair read is a read of a still-growing journal too: `building`,
	// until the owner's correction has placed every row.
	globalThis.__gapGet = owner("domain-g2", newer, "building");
	if (route === "reconnect") {
		endStream();
		await pump();
		for (const fire of globalThis.__gapTimerCallbacks.splice(0)) fire();
		await pump();
	} else {
		sessionId = SESSION_B;
		panel.rerender();
		await pump();
		sessionId = SESSION_A;
		panel.rerender();
		await pump();
	}
	deliver(openFrame(10, true));
	deliver(snapshot(11, ready(newer, "domain-g2")));
	await pump();
	capture(`${route} snapshot (g2 tail only)`);

	// The owner's correction places every row in g2, delivered twice as a
	// coalesced correction can be.
	for (const seq of [12, 13]) {
		deliver(
			eventFrame(seq, {
				type: "journal_order_ready",
				journal_generation: "domain-g2",
				rows: journal.map((entry) => ({
					id: entry.id,
					journal_seq: seqIn("domain-g2", entry.id),
				})),
			}),
		);
		await pump();
		capture(`correction ${seq - 11}: every row in g2`);
		// The correction is the owner's index catching up: its reads are ready.
		globalThis.__gapGet = owner("domain-g2", newer);
	}
	return { commits, journal, panel };
}

for (const route of ["reconnect", "switch"]) {
	test(`a rotation after a building continuation settles in journal order (${route})`, async (t) => {
		const { commits, journal, panel } =
			await rotationAfterBuildingContinuation(route);
		const series = commits
			.map(({ source, ids: order }) => `  ${source}: ${order.join(" ")}`)
			.join("\n");
		t.diagnostic(`committed orders:\n${series}`);
		const journalIds = journal.map(recordIdOf);
		const settled = journalIds.filter((id) => panel.ids().includes(id));
		assert.deepEqual(settled, journalIds, `every row is painted\n${series}`);
		// Once the new domain's coordinates land, the order is the journal's,
		// and a replayed correction does not move it.
		for (const commit of commits.slice(-2))
			assert.deepEqual(
				commit.ids.filter((id) => journalIds.includes(id)),
				journalIds,
				`"${commit.source}" is in journal order\n${series}`,
			);
		/*
		 * No commit reorders the rows the reader held before the rotation (the
		 * older page and the tail). The rotation's own transient is a different
		 * shape and predates this PR: rows of the NEW tail may paint between them
		 * until the correction (QA round 1, 5a). Its measure here: the newer rows
		 * sit between the older page and the tail for one commit, where base
		 * paints them above both.
		 */
		const held = journalIds.filter((id) => commits[1].ids.includes(id));
		for (const commit of commits.slice(2))
			assert.deepEqual(
				commit.ids.filter((id) => held.includes(id)),
				held,
				`"${commit.source}" reordered the rows already shown\n${series}`,
			);
		// The older page painted above the tail when it loaded.
		assert.deepEqual(
			commits[1].ids,
			["y-user", "y-answer", "y-close", "t-user", "t-answer", "t-close"],
			`the older page sits above the tail\n${series}`,
		);
		// Nothing is left owed: the order is settled, not waiting on a sweep.
		assert.equal(
			panel.handle().transcript.journalGeneration,
			"domain-g2",
			`the pane is on the new domain\n${series}`,
		);
	});
}

/*
 * MUSIC THAT FINISHES AFTER A CANCEL, LIVE (agent review round 23). Core
 * settles the cancelled job, then a successor observer job delivers the billed
 * track as a `job_result` CUSTOM row - which no live event carries; Core
 * publishes only a `frontend.update` moving `history_cursor` onto it. Native
 * run 42862983641 watched 30 s with the pane open and the row never painted,
 * while the same row loaded from history rendered. `LATE_MUSIC_RESULT` is that
 * run's entry 96, verbatim from Core's own (scrubbed) session history.
 */
const LATE_MUSIC_RESULT = JSON.parse(
	readFileSync(
		new URL(
			"./fixtures/music-late-result-entry-42862983641.json",
			import.meta.url,
		),
		"utf8",
	),
);

const lateMusicPlan = () => {
	const base = [
		userRow("u-music", 1000, "make music"),
		assistantRow("a-music", 1001, "Queued."),
	];
	const settled = [
		...base,
		LATE_MUSIC_RESULT,
		assistantRow(
			"a-done",
			1794331990.338,
			"Owned synthetic music QA turn complete.",
		),
	];
	return { base, settled };
};

const rosterUpdate = (seq, ownerSequence, { cursor, status }) => ({
	session_id: SESSION_A,
	epoch: "bridge-epoch",
	seq,
	type: "frontend.update",
	payload: {
		epoch: "owner-epoch",
		sequence: ownerSequence,
		changes: cursor === undefined ? {} : { history_cursor: cursor },
		job_deltas: {
			upserted: [
				{
					id: LATE_MUSIC_RESULT.payload.details.job_id,
					status,
					label: "Music",
					music: { job: LATE_MUSIC_RESULT.payload.details.job },
				},
			],
		},
	},
});

async function driveLateMusic({ status, cursor }) {
	const { base, settled } = lateMusicPlan();
	const durable = { rows: base };
	const view = makeTranscript(base);
	reset({ transcript: view });
	globalThis.__gapTail = (request) => {
		const t = makeTranscript(durable.rows);
		return request.beforeId === undefined
			? t.tail(request.limit)
			: t.pageBefore(request.beforeId, request.limit);
	};
	const runtime = makeRuntime();
	let handle;
	runtime.render = () => {
		handle = useCanonicalSessionStream(SESSION_A, true);
		return handle;
	};
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "a-music",
			entries: base,
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	const before = historyReads();
	// The row becomes durable; the only thing the pane is told is the cursor.
	durable.rows = settled;
	deliver(rosterUpdate(3, 3, { cursor, status }));
	await pump();
	return { handle, reads: historyReads() - before };
}

test("a successor music job's late job_result paints live, from the cursor move alone", async () => {
	// `completed` is Core's own word for a clean finish (`JobStatus`,
	// harness/jobs.py); round 23 fed `done`, which Core never emits (round 24).
	const { handle, reads } = await driveLateMusic({
		status: "completed",
		cursor: LATE_MUSIC_RESULT.id,
	});
	assert.equal(reads, 1, "the settled job with no painted row owes one read");
	const row = handle.transcript.records.find(
		(record) => record.id === LATE_MUSIC_RESULT.id,
	);
	assert.ok(row, "the late job_result row is in the live transcript");
	assert.equal(row.kind, "custom");
	assert.equal(row.customType, "job_result");
	assert.equal(row.jobId, "96de655246c3", "keyed by the observer job");
	assert.equal(row.music?.job, "a911f847e12e", "naming the original music job");
	assert.deepEqual(
		row.music?.tracks.map((track) => track.id),
		["aud_serving_8"],
		"carrying the billed track the MusicResult row renders",
	);
});

test("a cursor move with no settled job, or a still-running one, reads nothing", async () => {
	for (const status of ["running", "queued"]) {
		const { reads } = await driveLateMusic({
			status,
			cursor: LATE_MUSIC_RESULT.id,
		});
		assert.equal(reads, 0, `a ${status} job owes no read`);
	}
	const { reads } = await driveLateMusic({
		status: "completed",
		cursor: undefined,
	});
	assert.equal(
		reads,
		0,
		"a settle with no cursor move waits for the row's own move",
	);
});

/*
 * Every word Core's `JobStatus` literal can put on a roster row
 * (`running | completed | failed | cancelled | interrupted`, harness/jobs.py,
 * Core 859729bd), plus the folded `done` kept for compatibility. Pinned per
 * value so a settled word dropped from SETTLED_STATUSES fails by name.
 */
for (const [status, expected] of [
	["completed", 1],
	["failed", 1],
	["cancelled", 1],
	["interrupted", 1],
	["done", 1],
	["running", 0],
]) {
	test(`Core roster status ${status}: a cursor move to its unpainted result owes ${expected} read(s)`, async () => {
		const { reads } = await driveLateMusic({
			status,
			cursor: LATE_MUSIC_RESULT.id,
		});
		assert.equal(reads, expected);
	});
}

test("a settled job whose result never paints is read at most 3 times (R23-2)", async () => {
	const { base } = lateMusicPlan();
	const view = makeTranscript(base);
	reset({ transcript: view });
	// The durable page never gains the result row (filtered, or swept), so the
	// job stays owed on every cursor move; only the per-job cap stops the reads.
	globalThis.__gapTail = (request) => {
		const t = makeTranscript(base);
		return request.beforeId === undefined
			? t.tail(request.limit)
			: t.pageBefore(request.beforeId, request.limit);
	};
	const runtime = makeRuntime();
	runtime.render = () => useCanonicalSessionStream(SESSION_A, true);
	runtime.rerender();
	deliver(openFrame(1, true));
	deliver(
		snapshotFrame(2, {
			cursor: "a-music",
			entries: base,
			streaming: false,
			hasMore: false,
		}),
	);
	await pump();
	const before = historyReads();
	for (let i = 0; i < 6; i++) {
		deliver(
			rosterUpdate(3 + i, 3 + i, {
				cursor: LATE_MUSIC_RESULT.id,
				status: "completed",
			}),
		);
		await pump();
	}
	assert.equal(
		historyReads() - before,
		3,
		"JOB_RESULT_READ_ATTEMPTS bounds the reads one job can cost",
	);
});

for (const source of ["update", "split update", "replacement", "snapshot"]) {
	test(`an accepted successor seed keeps its own live Wait (${source})`, async () => {
		const row = userRow("rollover-request", 100, "Stay with the new runtime.");
		reset({ transcript: makeTranscript([row]) });
		const panel = await mount();
		const a = { epoch: "owner-a", streaming: true, generation: 41 };
		const bWait = { ...waitStart("b-wait"), started_at_epoch: 201 };
		const bAnswer = liveFrame("message_start", "b-answer");
		const b = {
			epoch: "owner-b",
			streaming: true,
			generation: 1,
			activity_started_at: 201,
			live_events: [
				bWait,
				bAnswer,
				waitStart("b-seed-only"),
				waitStart("finished"),
				liveFrame("message_start", "finished-answer"),
			],
		};
		const frontend = (seq, state) =>
			turnSnapshot(seq, row, state).payload.frontend;
		const full = (seq, state) => {
			const value = frontend(seq, state);
			return turnPatch(seq, value.sequence, value.snapshot, {
				epoch: value.epoch,
				cold: false,
				attaching: false,
			});
		};
		const replace = (seq, state) => ({
			...eventFrame(seq, {
				cold: false,
				attaching: false,
				frontend: frontend(seq, state),
			}),
			type: "frontend.replace",
		});

		deliver(openFrame(1, true));
		deliver(turnSnapshot(2, row, a));
		deliver(eventFrame(3, { type: "agent_start", generation: 41 }));
		deliver(eventFrame(4, waitStart("a-wait")));
		deliver(eventFrame(5, liveFrame("message_start", "a-answer")));
		deliver(eventFrame(6, waitStart("finished")));
		deliver(
			eventFrame(7, {
				type: "tool_execution_end",
				tool_call_id: "finished",
				tool_name: "wait",
				result: "already finished",
			}),
		);
		deliver(eventFrame(8, liveFrame("message_start", "finished-answer")));
		deliver(
			eventFrame(
				9,
				liveFrame("message_end", "finished-answer", {
					message: {
						id: "finished-answer",
						role: "assistant",
						content: [{ type: "text", text: "Already delivered." }],
					},
				}),
			),
		);
		await pump();
		assert.equal(panel.row("tool:a-wait").phase, "running");
		const finished = panel.row("tool:finished");
		assert.equal(finished.phase, "done");
		const finishedAnswer = panel.row("finished-answer");
		assert.equal(finishedAnswer.streaming, false);

		let seq = 10;
		if (source === "snapshot") deliver(openFrame(seq++, true));
		// Core's retained attach drains these raw starts before the warm full
		// projection vouches for them. They are still on the same bridge epoch.
		deliver(eventFrame(seq++, { type: "agent_start", generation: 1 }));
		if (source === "split update") await pump();
		deliver(eventFrame(seq++, bWait));
		deliver(eventFrame(seq++, bAnswer));
		if (source === "split update") {
			await pump();
			assert.equal(panel.row("tool:b-wait").liveGeneration, 41);
		}
		deliver(
			source === "snapshot"
				? turnSnapshot(seq++, row, b)
				: source === "replacement"
					? replace(seq++, b)
					: full(seq++, b),
		);
		await pump();
		assert.equal(panel.readings().epoch, "owner-b");
		assert.equal(panel.readings().activity_started_at, 201);
		const current = panel.row("tool:b-wait");
		assert.equal(current.phase, "running");
		assert.equal(panel.handle().transcript.generation, 1);
		assert.equal(
			current.startedAt,
			201_000,
			"elapsed still counts from B's actual start",
		);
		assert.equal(current.liveGeneration, 1);
		assert.equal(panel.row("b-answer").streaming, true);
		assert.equal(panel.row("tool:b-seed-only").phase, "running");
		assert.equal(
			panel.row("tool:finished"),
			finished,
			"a real outcome cannot reopen",
		);
		assert.equal(panel.row("finished-answer"), finishedAnswer);
		const retired = panel.row("tool:a-wait");
		assert.equal(retired.phase, "done");
		assert.equal(retired.startedAt, null);
		assert.equal(panel.row("a-answer").streaming, false);

		deliver(replace(seq++, b));
		deliver(
			full(seq++, {
				...a,
				live_events: [waitStart("a-wait"), waitStart("a-stale")],
			}),
		);
		await pump();
		assert.equal(panel.readings().epoch, "owner-b");
		assert.equal(panel.row("tool:b-wait"), current);
		assert.equal(panel.row("tool:a-wait"), retired);
		assert.equal(panel.row("tool:a-stale"), undefined);
		deliver(
			eventFrame(seq, { type: "agent_end", generation: 1, aborted: true }),
		);
		await pump();
		assert.equal(panel.row("tool:b-wait").stopped, true);
		assert.equal(panel.row("tool:a-wait"), retired);
	});
}

test("a same-owner full idle update withdraws the Wait clock reversibly, unlike a bare dip", async () => {
	const row = userRow(
		"full-update-request",
		100,
		"Keep the active clock intact.",
	);
	reset({ transcript: makeTranscript([row]) });
	const panel = await mount();
	const wait = waitStart("resync-wait");
	const busy = { streaming: true, generation: 4, active_duration_s: 500 };
	deliver(openFrame(1, true));
	deliver(turnSnapshot(2, row, busy));
	deliver(eventFrame(3, { type: "agent_start", generation: 4 }));
	deliver(eventFrame(4, wait));
	await pump();
	const current = panel.row("tool:resync-wait");
	assert.equal(current.phase, "running");
	deliver(turnPatch(5, 3, idleTurnProjection));
	await pump();
	assert.equal(panel.row("tool:resync-wait"), current);

	const full = turnSnapshot(6, row, {
		...busy,
		...idleTurnProjection,
		sequence: 3,
		live_events: [wait],
	}).payload.frontend;
	deliver(turnPatch(6, full.sequence, full.snapshot));
	await pump();
	assert.equal(panel.row("tool:resync-wait").phase, "done");
	assert.equal(panel.row("tool:resync-wait").startedAt, null);
	assert.equal(
		panel.handle().transcript.turnAuthority.closedGeneration,
		undefined,
	);

	deliver(turnPatch(7, 4, { streaming: true, activity_started_at: 101 }));
	await pump();
	assert.equal(
		panel.row("tool:resync-wait"),
		current,
		"the fold kept the original clock",
	);
});
