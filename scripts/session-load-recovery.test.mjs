import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The regex literals this module uses, hoisted to the top level: the
 * `useTopLevelRegex` rule charges a literal constructed inside a function,
 * and `scripts/` is outside `pnpm lint`'s path list, so this tree's own gate
 * is the only thing that would have said so.
 */
const RE = /.*/;
const RE_401_403_REFUSED_EVENT_STRE = /401|403|refused|event stream|http/i;
const RE_401_REFUSED_EVENT_STREAM_I = /401|refused|event stream/i;
const RE_HISTORY_I = /history/i;
const RE_REACT = /^react$/;
const RE_RECONNECT_I = /reconnect/i;
const RE_SHARED_API_LOCAL_OPERATOR =
	/^@shared\/api\/local-operator\/desktop-api$/;
const RE_TANSTACK_REACT_QUERY = /^@tanstack\/react-query$/;
const RE_USE_CONNECTIVITY_STATUS = /^\.\/use-connectivity-status$/;

/*
 * The renderer half of the empty-conversation bug: a stream that cannot be
 * established must be retried, and the app must not claim a conversation is
 * empty until it has actually read one.
 *
 * The operator's report - every conversation opens with its title, an empty
 * composer and "What can I help you with today?" over a conversation with
 * hundreds of durable rows - was reachable because of two decisions in this
 * hook, and both are asserted here against the shipped hook:
 *
 *   1. The reconnect was gated on `receiptRef.current` being non-null. A stream
 *      that never OPENED has no receipt, so the single automatic reconnect was
 *      skipped and the view sat at "connecting" forever; restarting the app was
 *      the only cure. The retry is now bounded, backed off, and independent of
 *      the receipt (which is still used as a cursor when there is one).
 *   2. `status === "connecting"` was the whole hydration test, so as soon as
 *      the transport gave up the composer stopped claiming to load and started
 *      claiming the conversation was empty. `hydrated` answers the question the
 *      reader is actually asking - has an authoritative page been applied for
 *      THIS session - and is the only thing the composer now trusts.
 *
 * How this is driven. The hook is the real module, bundled in memory; the
 * transcript reducer, the session-model selectors and every state transition
 * under test are the shipping ones. Three things are substituted:
 *
 *   - `react` is a ~60-line hooks runtime (useState/useRef/useEffect/useCallback/
 *     useMemo - the five this hook uses) plus an explicit render loop. The repo
 *     has no test renderer and installing one would be a new dependency for a
 *     single file; a runtime this small is auditable in the same read as the
 *     test, which a black box is not. It is deliberately NOT a general React:
 *     anything the hook starts using that it does not implement will throw.
 *   - the desktop transport is a fixture, so a stream refusal is a callback call
 *     rather than a real socket. This is the `canonical-chat.test.mjs` pattern:
 *     the network is the only thing faked, because the bug is in what the hook
 *     does with its answers.
 *   - `requestAnimationFrame` and `window.setTimeout` are explicit queues, so
 *     the retry schedule is read exactly instead of waited out (its sum is
 *     23.5s) and no assertion depends on wall-clock timing.
 */

/** A render loop with just enough React to run this hook. */
const HARNESS_SOURCE = `
export let __runtime = null;
export function __setRuntime(runtime) { __runtime = runtime; }
export function useState(initial) { return __runtime.hooks.useState(initial); }
export function useRef(initial) { return __runtime.hooks.useRef(initial); }
export function useEffect(fn, deps) { return __runtime.hooks.useEffect(fn, deps); }
export function useCallback(fn, deps) { return __runtime.hooks.useCallback(fn, deps); }
export function useMemo(fn, deps) { return __runtime.hooks.useMemo(fn, deps); }
/*
 * The DEFAULT export, which this stand-in did without until the hook's graph
 * gained a store: \`zustand\`'s React entry is written \`import React from
 * "react"\`, so a stand-in carrying only named exports fails the BUNDLE with "No
 * matching export in \"fixture:react\" for import \"default\"". The two sibling
 * harnesses that already bundle a zustand store (\`frontend-replace.test.mjs\`,
 * \`reconnect-page-gap.test.mjs\`) carry the same line for the same reason; this
 * one never needed it, because nothing in its graph reached a store until the
 * aside's deltas were routed out of \`use-canonical-session\`.
 *
 * The object deliberately holds the five hooks above and not a
 * \`useSyncExternalStore\`: nothing in this file SUBSCRIBES to a store (the aside
 * path is read with \`getState()\` from the flush), and inventing a hook the test
 * never exercises would be a claim rather than a stand-in.
 */
export default { useState, useRef, useEffect, useCallback, useMemo };
`;

/*
 * ONLY THE NETWORK IS FAKED. The store imports `UserFacingError` and
 * `userFacingMessage` from the desktop transport as well as
 * `DesktopControlError`, and its error-copy rules consult those classes'
 * actual behaviour (`userFacingMessage` is what decides whether a caught value
 * is copy or a stack-trace fragment), so the three come from the REAL module
 * and only `desktopResult`/`subscribeDesktopStream` - the two calls that would
 * reach a server - are stand-ins. The same split, for the same reason, is what
 * `attention-seen.test.mjs`'s transport fixture does. The specifier has to be
 * an ABSOLUTE path: this module IS the substitute that every
 * `@shared/api/local-operator/*` import resolves to in this harness, so a
 * relative or aliased specifier would resolve straight back into it.
 */
const TRANSPORT_SOURCE = `
export { DesktopControlError, UserFacingError, userFacingMessage } from ${JSON.stringify(`${process.cwd()}/src/renderer/src/shared/api/local-operator/desktop-api.ts`)};
export function desktopResult(request) {
	return globalThis.__hookTest.network(request);
}
export function subscribeDesktopStream(args, onEvent) {
	return globalThis.__hookTest.subscribe(args, onEvent);
}
/* The settled-open receipt diagnostic: a no-op in this transport fixture. */
export const sendDesktopDiagnostics = () => {};
`;

const bundle = await build({
	stdin: {
		contents: [
			'export { useCanonicalSessionStream, STREAM_SNAPSHOT_DEADLINE_MS, STREAM_SNAPSHOT_RECHECK_MS } from "./src/renderer/src/shared/hooks/use-canonical-session.ts";',
			// The `resync` door, which reaches the identical hazard as the Retry
			// control above: it must cancel a pending stream retry before connecting,
			// or it opens a second subscription over one dispose closure and orphans
			// the first (round 2, M2).
			'export { resyncCanonicalSession } from "./src/renderer/src/shared/hooks/use-canonical-session.ts";',
			// The notice module is the ONE authority for the sentence the reader sees.
			// Exported through the same bundle so this test compares the shipping mapping
			// rather than a copy of it (design round 1, D1).
			'export { DESKTOP_STREAM_DETAIL } from "./src/shared/desktop-stream-notice.ts"; export { streamFailureNotice } from "./src/renderer/src/features/chat/canonical/session-failure-notice.ts";',
			// Re-exported from the fixture so each fresh copy of the hook can be
			// bound to its own runtime: a shared global would let a previous
			// mount's pending render read THIS mount's hook slots.
			'export { __setRuntime } from "react";',
			// The locale store, from the SAME bundle instance as the hook and its
			// `t()`: each `loadHook` tag is its own module graph, so a `setLocale`
			// imported from the test's copy would write a second store and the
			// held notice would never see the switch this case is about.
			'export { DEFAULT_LOCALE, setLocale } from "./src/i18n/locale.ts";',
			// The refusal class the hook tests with `instanceof`, and the paint cache it
			// writes: both must be this bundle's own instances to say anything.
			'export { DesktopControlError } from "@shared/api/local-operator/desktop-api";',
			'export { readPaint, writePaint } from "./src/renderer/src/shared/store/paint-cache.ts";',
			// The click's side of an open: the store the row lives in, and the page's
			// own report of what the stream answered.
			'export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store.ts";',
			'export { reportStreamAnswer } from "./src/renderer/src/features/chat/session-validation.ts";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@shared/i18n": "./src/i18n",
	},
	write: false,
	// The renderer's `@features` / `@shared` aliases are tsconfig paths rather
	// than node resolutions, and the root tsconfig carries no `paths` of its own
	// (it is the project-references shell), so the app config is named here the
	// way `provider-state.test.mjs` names it.
	tsconfig: "tsconfig.web.json",
	plugins: [
		{
			name: "hook-test-fixtures",
			setup(builder) {
				builder.onResolve({ filter: RE_REACT }, () => ({
					path: "react",
					namespace: "fixture",
				}));
				builder.onResolve({ filter: RE_SHARED_API_LOCAL_OPERATOR }, () => ({
					path: "transport",
					namespace: "fixture",
				}));
				builder.onLoad({ filter: RE, namespace: "fixture" }, (args) => ({
					contents: args.path === "react" ? HARNESS_SOURCE : TRANSPORT_SOURCE,
					loader: "js",
					// The transport fixture re-exports the REAL error classes from an
					// absolute path (see TRANSPORT_SOURCE), and a module in the
					// `fixture` namespace has no directory of its own for esbuild to
					// resolve that path from. The harness directory is the honest
					// one: the path is absolute, so this only gives the resolver a
					// cwd to hand to its own machinery.
					resolveDir: process.cwd(),
				}));
			},
		},
	],
});

// ------------------------------------------------------------------ runtime

/**
 * The render loop.
 *
 * Hook slots are positional, exactly as React's are: they are reused across
 * renders and reset to the top at each render, so the order the hook calls them
 * in IS the identity. Effects run after the render that scheduled them, and
 * only when their dependency array changed, which is the property the hook's
 * stream lifecycle depends on.
 */
function createRenderer(component) {
	const slots = [];
	let index = 0;
	let scheduled = false;
	let queued = [];
	let mounted = false;

	const sameDeps = (a, b) =>
		Array.isArray(a) &&
		Array.isArray(b) &&
		a.length === b.length &&
		a.every((value, position) => Object.is(value, b[position]));

	const slot = (position) => {
		slots[position] ??= {};
		return slots[position];
	};

	const hooks = {
		useState(initial) {
			const s = slot(index++);
			if (!("state" in s)) {
				s.state = typeof initial === "function" ? initial() : initial;
			}
			return [
				s.state,
				(next) => {
					const value = typeof next === "function" ? next(s.state) : next;
					if (Object.is(value, s.state)) return;
					s.state = value;
					schedule();
				},
			];
		},
		useRef(initial) {
			const s = slot(index++);
			s.ref ??= { current: initial };
			return s.ref;
		},
		useMemo(factory, deps) {
			const s = slot(index++);
			if (!s.computed || !sameDeps(s.deps, deps)) {
				s.value = factory();
				s.deps = deps;
				s.computed = true;
			}
			return s.value;
		},
		/**
		 * Memoize the callback ITSELF. Deliberately not `useMemo(fn, deps)`: a
		 * memo invokes its factory, so aliasing the two returns whatever the
		 * callback returns - which is how this harness first reported every
		 * handle method as a Promise or undefined.
		 */
		useCallback(fn, deps) {
			const s = slot(index++);
			if (!s.computed || !sameDeps(s.deps, deps)) {
				s.value = fn;
				s.deps = deps;
				s.computed = true;
			}
			return s.value;
		},
		useEffect(fn, deps) {
			const s = slot(index++);
			if (!s.ran || !sameDeps(s.deps, deps)) {
				s.deps = deps;
				s.ran = true;
				queued.push(s);
				queued[queued.length - 1].fn = fn;
			}
		},
	};

	function schedule() {
		if (scheduled) return;
		scheduled = true;
		queueMicrotask(render);
	}

	function render() {
		scheduled = false;
		index = 0;
		queued = [];
		const value = component();
		const effects = queued;
		// Cleanups run before the new effect, and only for the effects this render
		// re-ran - the same order React uses, which is what lets the hook's
		// session-switch effect tear its stream down before opening another.
		for (const s of effects) {
			if (s.cleanup) s.cleanup();
		}
		for (const s of effects) {
			s.cleanup = s.fn?.() ?? undefined;
		}
		mounted = true;
		return value;
	}

	return { hooks, render, schedule, isMounted: () => mounted };
}

/**
 * A fresh copy of the hook per test.
 *
 * A new copy carries new module-level state (the retry constants are read at
 * call time, but the hook's maps and refs are per-mount anyway) and, more
 * importantly, its own `react` runtime - so one test's slots can never be
 * reused by the next test's render, which would silently shift hook positions.
 */
async function loadHook(tag) {
	const module = await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}#${tag}`
	);
	return module;
}

/**
 * The shipping notice mapping, from the same bundle the hook runs.
 *
 * Imported once at module scope under its own tag so the assertions below can
 * name the exact sentence a transport detail must produce.
 */
const {
	streamFailureNotice,
	DESKTOP_STREAM_DETAIL,
	STREAM_SNAPSHOT_DEADLINE_MS,
	STREAM_SNAPSHOT_RECHECK_MS,
} = await loadHook("notice");

/** The hook's view, and its handle, as last rendered. */
function mountHook(module, sessionId, enabled = true) {
	let latest = null;
	const renderer = createRenderer(() => {
		latest = module.useCanonicalSessionStream(sessionId, enabled);
		return latest;
	});
	module.__setRuntime(renderer);
	// `setTimeout` and `requestAnimationFrame` are read during the render, so the
	// page globals must exist before it happens.
	renderer.render();
	return { view: () => latest };
}

// -------------------------------------------------------------- page globals

const rafQueue = [];
const timerQueue = [];
let nextId = 1;

globalThis.requestAnimationFrame = (callback) => {
	const id = nextId++;
	rafQueue.push({ id, callback });
	return id;
};
globalThis.cancelAnimationFrame = (id) => {
	const at = rafQueue.findIndex((entry) => entry.id === id);
	if (at >= 0) rafQueue.splice(at, 1);
};
globalThis.window = {
	/*
	 * A listener registry, because the connectivity gate subscribes to the
	 * browser's own online/offline events: without these the gate cannot mount at
	 * all, and a harness that cannot mount the hook cannot say anything about it.
	 */
	listeners: {},
	addEventListener(type, handler) {
		this.listeners[type] ??= [];
		this.listeners[type].push(handler);
	},
	removeEventListener(type, handler) {
		const at = (this.listeners[type] ?? []).indexOf(handler);
		if (at >= 0) this.listeners[type].splice(at, 1);
	},
	setTimeout: (callback, delay) => {
		const id = nextId++;
		timerQueue.push({ id, callback, delay });
		return id;
	},
	clearTimeout: (id) => {
		const at = timerQueue.findIndex((entry) => entry.id === id);
		if (at >= 0) timerQueue.splice(at, 1);
	},
};

/** Run everything the hook has queued on requestAnimationFrame. */
async function flushFrames() {
	for (let pass = 0; pass < 6 && rafQueue.length > 0; pass += 1) {
		const pending = rafQueue.splice(0, rafQueue.length);
		for (const entry of pending) entry.callback();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

/**
 * Run the queued timers, oldest first, and report the delays that were asked
 * for. The retry schedule is asserted through this: the delays are the contract
 * (a bounded, backing-off budget), and reading them is cheaper and stricter
 * than waiting 23.5s of wall clock.
 */
async function runTimers({ deadline = false, recheck = false } = {}) {
	const delays = [];
	/*
	 * The per-connection snapshot deadline (`STREAM_SNAPSHOT_DEADLINE_MS`) is left
	 * QUEUED unless a case asks for it. This drain runs timers in arming order, not
	 * due order, and in real time every retry delay (at most 8 s) lands before the
	 * 20 s bound its connection re-arms - so draining the bound here would model a
	 * clock no page has. The cases about the bound pass `{ deadline: true }`.
	 */
	/*
	 * The one silent re-check a fired bound arms (`STREAM_SNAPSHOT_RECHECK_MS`)
	 * is held back the same way, so a case about the bound itself reads the
	 * notice the bound lands on, and the D5 case asks for the re-check by name.
	 */
	const due = (entry) =>
		(deadline || entry.delay !== STREAM_SNAPSHOT_DEADLINE_MS) &&
		(recheck || entry.delay !== STREAM_SNAPSHOT_RECHECK_MS);
	for (let pass = 0; pass < 64 && timerQueue.some(due); pass += 1) {
		// Oldest first, so a retry that re-arms another timer is drained in order.
		timerQueue.sort((a, b) => a.id - b.id);
		const at = timerQueue.findIndex(due);
		const [entry] = timerQueue.splice(at, 1);
		delays.push(entry.delay);
		entry.callback();
		await new Promise((resolve) => setTimeout(resolve, 0));
		await flushFrames();
	}
	await flushFrames();
	return delays;
}

async function settle() {
	for (let pass = 0; pass < 8; pass += 1) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		await flushFrames();
	}
}

// -------------------------------------------------------------------- fixture

const SESSION = "92602660eb9e";
const SUBSCRIPTION = "a".repeat(32);

const test_state = {
	network: async () => ({
		entries: [],
		has_more: false,
		cursor_missing: false,
	}),
	streams: [],
	historyRequests: [],
};

globalThis.__hookTest = {
	network(request) {
		test_state.historyRequests.push(request);
		return test_state.network(request);
	},
	subscribe(args, onEvent) {
		const stream = {
			args,
			onEvent,
			disposed: false,
		};
		test_state.streams.push(stream);
		return () => {
			if (stream.disposed) return;
			stream.disposed = true;
			// The BROWSER transport's teardown shape, from
			// `subscribeDesktopStream`: it emits `end` from inside its own dispose
			// while Electron's relay emits nothing. Modelled here because the hook
			// has to survive both, and the difference is what made a retry spend
			// two attempts per failure.
			onEvent({ kind: "end", streamId: "s" });
		};
	},
};

/** The latest stream the hook opened. */
const stream = (at = -1) => test_state.streams.at(at);

const openFrame = () => ({
	type: "open",
	epoch: "e".repeat(16),
	seq: 0,
	payload: { subscription_id: SUBSCRIPTION, gap: false },
});

/**
 * The same frame with `gap: true` — what EVERY reopen carries from a bridge
 * whose epoch rotated, i.e. the frame this harness's other cases never needed
 * because they are about one connection. See the round-1 MAJOR case below.
 */
const openFrameWithGap = () => {
	const frame = openFrame();
	frame.payload.gap = true;
	return frame;
};

/** A snapshot whose durable page was APPLIED (`cursor_missing: false`). */
const snapshotFrame = (entries = []) => ({
	type: "snapshot",
	epoch: "e".repeat(16),
	seq: 1,
	payload: {
		cold: false,
		history: { entries, has_more: false, cursor_missing: false },
		frontend: {
			epoch: "e".repeat(16),
			snapshot: {
				session_id: SESSION,
				epoch: "e".repeat(16),
				sequence: 1,
				streaming: false,
				attention: undefined,
				pending_gate: null,
				live_events: [],
			},
		},
	},
});

/** A snapshot that carries NO usable page: the `/history` reconcile's case. */
const cursorMissingSnapshotFrame = () => {
	const frame = snapshotFrame([]);
	frame.payload.history = {
		entries: [],
		has_more: false,
		cursor_missing: true,
	};
	return frame;
};

/**
 * A snapshot from a COLD facade (remote-load-hydration): the shape a stored
 * remote session's first frame carries - `cold: true` with its reason - and the
 * empty page the wire answers for a peer whose runtime has not been reached.
 */
const coldSnapshotFrame = () => {
	const frame = snapshotFrame([]);
	frame.payload.cold = true;
	frame.payload.cold_reason = "no-runtime";
	frame.payload.attaching = false;
	return frame;
};

/**
 * The bridge's attach-settled flip, as the daemon publishes it: the frame that
 * says the facade has bound and the session is warm (`cold: false` on a
 * `frontend.replace`, ordered by the bridge's own outer `seq`).
 */
const warmReplaceFrame = (seq) => ({
	type: "frontend.replace",
	session_id: SESSION,
	epoch: "e".repeat(16),
	seq,
	payload: {
		cold: false,
		frontend: {
			epoch: "e".repeat(16),
			sequence: 2,
			snapshot: {
				session_id: SESSION,
				epoch: "e".repeat(16),
				sequence: 2,
				streaming: false,
				attention: undefined,
				pending_gate: null,
				live_events: [],
			},
		},
	},
});

/**
 * The daemon's OTHER flip shape, and the one measured LIVE on the warm route
 * (QA round 1, Q1): the retained-dial late sync publishes the warm transition
 * as a `frontend.update` carrying `cold: false` on the frame's own ENVELOPE -
 * no snapshot and no replace anywhere in the batch. The daemon's own test
 * (`test_a_rollover_reaches_the_stream_after_a_late_sync`) asserts this
 * frame's `payload["cold"] is False`; its `changes` carry the new epoch's
 * field set, modelled minimally here as the epoch/sequence the fold's
 * rollover branch reads.
 */
const warmUpdateFrame = (seq) => ({
	type: "frontend.update",
	session_id: SESSION,
	epoch: "f".repeat(16),
	seq,
	payload: {
		epoch: "f".repeat(16),
		sequence: 2,
		changes: { epoch: "f".repeat(16), sequence: 2 },
		cold: false,
		cold_reason: null,
		attaching: false,
	},
});

/** A durable user row, in the shape `durableRecord` reads off the wire. */
const userEntry = (id, text) => ({
	id,
	ts: 1_760_000_000,
	type: "message",
	payload: { role: "user", content: [{ type: "text", text }] },
});

/** Deliver one canonical frame over the stream, exactly as preload would. */
const send = (frame) =>
	stream().onEvent({
		kind: "data",
		data: JSON.stringify(frame),
		streamId: "s",
	});

/** Deliver a stream failure, the shape both the relay and preload use. */
const fail = (detail) =>
	stream().onEvent({ kind: "error", detail, streamId: "s" });

// ---------------------------------------------------------------------- tests

test("completion pulses ignore wait-latch starts and steering", async (t) => {
	// Completion events schedule history reconciliation; drain those before the
	// neighbouring retry test measures its own timer delays.
	t.after(runTimers);
	test_state.streams.length = 0;
	const mounted = mountHook(await loadHook("completion-pulses"), SESSION);
	await settle();
	send(openFrame());
	send(snapshotFrame());
	await settle();
	let seq = 2;
	// Separate painted frames expose excess invalidations that batching all
	// events together would hide. The wait latch must still see every event.
	for (const [type, completed] of [
		["agent_start", 0],
		["turn_start", 0],
		["provider_start", 0],
		["steering_delivered", 0],
		["turn_end", 1],
		["agent_end", 2],
		["turn_start", 2],
		["turn_end", 3],
		["turn_end", 4],
	]) {
		send({
			type: "event",
			epoch: "e".repeat(16),
			seq: seq++,
			payload: { type },
		});
		await settle();
		assert.equal(
			mounted.view().terminal,
			type,
			"wait-latch semantics stay intact",
		);
		assert.equal(mounted.view().turnsCompleted, completed, type);
	}
	await settle();
	assert.equal(
		mounted.view().turnsCompleted,
		4,
		"no events means no new pulse",
	);
});

test("a stream that never opens is retried without a receipt, within a bounded schedule", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	const mounted = mountHook(await loadHook("a"), SESSION);
	await settle();
	assert.equal(test_state.streams.length, 1, "the hook opens one stream");

	// Six refusals, each answered only after the delay it asked for.
	const delays = [];
	for (let attempt = 0; attempt < 6; attempt += 1) {
		fail("The event stream was refused (401).");
		await settle();
		assert.equal(
			mounted.view().status,
			"reconnecting",
			"a refused stream is retried, not left at connecting",
		);
		delays.push(...(await runTimers()));
	}
	assert.deepEqual(
		delays,
		[500, 1000, 2000, 4000, 8000, 8000],
		"the retry schedule is the documented bounded backoff, not one attempt and not an unbounded loop",
	);
	assert.equal(
		test_state.streams.length,
		7,
		"every delay bought a retry even though no receipt was ever received",
	);

	// The seventh refusal exhausts the budget, and says so.
	fail("The event stream was refused (401).");
	await settle();
	assert.equal(mounted.view().status, "unavailable");
	assert.deepEqual(
		mounted.view().failure,
		streamFailureNotice(DESKTOP_STREAM_DETAIL.refused(401)),
		"the surfaced state is the product sentence for the 401 the relay emitted, not the transport detail itself (D1)",
	);
	assert.doesNotMatch(
		mounted.view().failure.statement,
		RE_401_REFUSED_EVENT_STREAM_I,
		"the reader is never shown transport register",
	);
	assert.equal(
		mounted.view().hydrated,
		false,
		"a stream that never delivered a page must not leave the view claiming to know the conversation",
	);
	assert.equal(
		mounted.view().subscriptionId,
		null,
		"the dead subscription is dropped, so the watch lease stops posting an id the backend no longer holds",
	);

	// And the user's own way back works: a Retry re-arms the stream at once.
	const before = test_state.streams.length;
	mounted.view().retry();
	await settle();
	assert.equal(
		test_state.streams.length,
		before + 1,
		"Retry reopens the stream after the budget is exhausted",
	);
	send(openFrame());
	await settle();
	send(snapshotFrame([userEntry("m1", "hello")]));
	await settle();
	assert.equal(mounted.view().status, "live");
	assert.equal(mounted.view().hydrated, true);
	assert.equal(mounted.view().transcript.records.length, 1);
	assert.equal(mounted.view().subscriptionId, SUBSCRIPTION);
});

/* ------------------------------------------------ remote access that ended */

const DENIED = "remote_view_denied";

/** The refusal frame the relay emits, with whatever the body declared. */
const refuse = (status, code) =>
	stream().onEvent({
		kind: "error",
		streamId: "s",
		detail: DESKTOP_STREAM_DETAIL.refused(status),
		status,
		...(code ? { code } : {}),
	});

/** A mounted conversation with one painted row and a live stream. */
async function mountPainted(tag) {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	timerQueue.length = 0;
	test_state.network = async () => ({
		entries: [],
		has_more: false,
		cursor_missing: false,
	});
	const module = await loadHook(tag);
	const mounted = mountHook(module, SESSION);
	await settle();
	send(openFrame());
	// An older page exists, so the cases about reads have one to ask for.
	const frame = snapshotFrame([userEntry("m1", "hello")]);
	frame.payload.history.has_more = true;
	send(frame);
	await settle();
	// The paint's own timer backstop, so what is queued later is the case's own.
	await runTimers();
	assert.equal(mounted.view().status, "live");
	assert.equal(mounted.view().transcript.records.length, 1);
	return { module, mounted };
}

/** The denied state, whole: said once, nothing painted, nothing pending. */
function assertAccessEnded(mounted) {
	const view = mounted.view();
	assert.equal(view.accessEnded, true);
	assert.equal(
		view.missing,
		true,
		"the composer and claims stand down with it",
	);
	assert.equal(view.status, "unavailable");
	assert.equal(view.failure, null, "it is not a connection failure");
	assert.equal(view.transcript.records.length, 0);
	assert.equal(view.frontend, null);
	assert.equal(view.heldFrontend, null);
	assert.equal(view.cachedFrontend, null);
	assert.equal(view.hydrated, false);
	assert.equal(view.subscriptionId, null);
	assert.deepEqual(
		timerQueue.map((entry) => entry.delay),
		[],
		"no retry, deadline or re-check is left armed",
	);
}

test("a stream refused with the declared code ends access at once, and Try again loads it once access is back", async () => {
	const { module, mounted } = await mountPainted("access-stream");
	module.writePaint(SESSION, { transcript: mounted.view().transcript });
	assert.notEqual(module.readPaint(SESSION), null, "the cache holds the paint");

	// The owner ends the live stream first; the reconnect is what hears why. A
	// frame that was still queued to paint must not land after the answer.
	stream().onEvent({ kind: "end", streamId: "s" });
	await settle();
	assert.equal(
		mounted.view().transcript.records.length,
		1,
		"a drop keeps rows",
	);
	assert.deepEqual(await runTimers(), [500]);
	assert.equal(test_state.streams.length, 2);
	send(openFrame());
	send(snapshotFrame([userEntry("m2", "queued")]));
	refuse(403, DENIED);
	await settle();
	assertAccessEnded(mounted);
	assert.equal(module.readPaint(SESSION), null, "the saved paint goes too");
	assert.deepEqual(await runTimers({ deadline: true, recheck: true }), []);
	assert.equal(test_state.streams.length, 2, "nothing asks again on its own");

	// Still refused: the same state, not an error and not a loop.
	mounted.view().retry();
	await settle();
	assert.equal(test_state.streams.length, 3, "Try again asks once");
	assert.equal(mounted.view().missing, false, "the press is acknowledged");
	assert.equal(mounted.view().status, "connecting");
	refuse(403, DENIED);
	await settle();
	assertAccessEnded(mounted);

	// Access restored: an ordinary load, asked for from the beginning.
	mounted.view().retry();
	await settle();
	assert.equal(test_state.streams.length, 4);
	assert.equal(stream().args.epoch, undefined, "no cursor from before");
	assert.equal(stream().args.afterSeq, undefined);
	send(openFrame());
	send(snapshotFrame([userEntry("m1", "hello"), userEntry("m2", "again")]));
	await settle();
	const view = mounted.view();
	assert.equal(view.status, "live");
	assert.equal(view.missing, false);
	assert.equal(view.accessEnded, undefined);
	assert.equal(view.hydrated, true);
	assert.deepEqual(
		view.transcript.records.map((record) => record.id),
		["m1", "m2"],
		"the rows from before access ended load again",
	);
});

/**
 * A click on a listed remote conversation whose stream has answered nothing yet:
 * `openSession`, then the pane mounts, as the app orders them. `report` is the
 * page's effect, under the page's own condition.
 */
async function clickRemote(tag) {
	test_state.streams.length = 0;
	timerQueue.length = 0;
	const module = await loadHook(tag);
	const store = module.useCanonicalSessionsStore;
	const row = {
		session_id: SESSION,
		title: "Shared from the studio",
		locality: "remote",
		owner_device_name: "studio-mac",
	};
	const draft = {
		key: "draft:reply",
		sessionId: SESSION,
		createRequestId: "create",
		admissionRequestId: "admit",
	};
	store.setState({
		sessions: [row],
		drafts: { [draft.key]: draft },
		forgotten: {},
		activeSessionId: null,
		activeDraftKey: null,
	});
	const ticket = {};
	await store.getState().openSession(SESSION, ticket);
	assert.equal(store.getState().validatingSessionId, SESSION);
	const mounted = mountHook(module, SESSION);
	await settle();
	const report = () => {
		const state = store.getState();
		const pending = state.sessionValidationReceipt?.ticket;
		if (state.validatingSessionId === SESSION || pending)
			module.reportStreamAnswer(SESSION, pending, mounted.view());
	};
	report();
	assert.equal(store.getState().sessionValidationReceipt.status, "pending");
	return { store, mounted, report, draft };
}

test("opening a conversation whose access already ended keeps its row and drafts, and Try again opens it", async () => {
	const { store, mounted, report, draft } = await clickRemote("access-open");
	refuse(403, DENIED);
	await settle();
	report();
	assertAccessEnded(mounted);
	const kept = () => {
		const state = store.getState();
		assert.equal(state.activeSessionId, SESSION, "the view stays on it");
		assert.deepEqual(
			state.sessions.map((entry) => entry.session_id),
			[SESSION],
			"the row stays listed",
		);
		assert.deepEqual(state.forgotten, {}, "nothing records it as gone");
		assert.equal(state.drafts[draft.key]?.sessionId, SESSION);
	};
	kept();
	assert.equal(store.getState().sessionValidationReceipt.status, "refused");

	// Refused again, then allowed: the same open, finished by its own stream.
	mounted.view().retry();
	await settle();
	report();
	refuse(403, DENIED);
	await settle();
	report();
	assertAccessEnded(mounted);
	kept();
	mounted.view().retry();
	await settle();
	send(openFrame());
	send(snapshotFrame([userEntry("m1", "hello")]));
	await settle();
	report();
	assert.equal(mounted.view().status, "live");
	assert.equal(mounted.view().accessEnded, undefined);
	assert.equal(mounted.view().transcript.records.length, 1);
	assert.equal(store.getState().validatingSessionId, null, "sends are allowed");
	kept();
});

test("opening a conversation that does not exist still removes its row", async () => {
	const { store, mounted, report, draft } = await clickRemote("missing-open");
	refuse(404);
	await settle();
	report();
	assert.equal(mounted.view().missing, true);
	assert.equal(mounted.view().accessEnded, undefined);
	const state = store.getState();
	assert.deepEqual(state.sessions, []);
	assert.notEqual(state.forgotten[SESSION], undefined);
	assert.equal(state.drafts[draft.key]?.sessionId, undefined);
	assert.equal(state.sessionValidationReceipt.status, "refused");
	assert.equal(state.validatingSessionId, null);
});

test("a resync after access ended asks the owner again and clears the notice", async () => {
	const { module, mounted } = await mountPainted("access-resync");
	refuse(403, DENIED);
	await settle();
	assertAccessEnded(mounted);
	module.resyncCanonicalSession(SESSION);
	await settle();
	send(openFrame());
	send(snapshotFrame([userEntry("m1", "hello")]));
	await settle();
	assert.equal(mounted.view().missing, false);
	assert.equal(mounted.view().accessEnded, undefined);
	assert.equal(mounted.view().transcript.records.length, 1);
});

test("a history read refused with the declared code ends access, and a late refusal from before Try again does not", async () => {
	const { module, mounted } = await mountPainted("access-history");
	const denied = () =>
		new module.DesktopControlError(403, "refused", undefined, DENIED);
	let refuseLate;
	test_state.network = () =>
		new Promise((_, reject) => {
			refuseLate = () => reject(denied());
		});
	void mounted.view().refreshTail(0, 0);
	await settle();
	assert.equal(typeof refuseLate, "function", "a read is out");
	const late = refuseLate;

	test_state.network = async () => {
		throw denied();
	};
	await mounted.view().loadOlder();
	await settle();
	assertAccessEnded(mounted);

	test_state.network = async () => ({
		entries: [userEntry("m1", "hello")],
		has_more: false,
		cursor_missing: false,
	});
	mounted.view().retry();
	await settle();
	send(openFrame());
	send(snapshotFrame([userEntry("m1", "hello")]));
	await settle();
	late();
	await settle();
	assert.equal(mounted.view().accessEnded, undefined);
	assert.equal(mounted.view().status, "live");
	assert.equal(mounted.view().transcript.records.length, 1);
});

for (const [name, answer] of [
	["a 403 with no code", () => refuse(403)],
	["a 403 with another code", () => refuse(403, "pairing_needs_app")],
	["the code on another status", () => refuse(503, DENIED)],
	["a 503", () => refuse(503)],
	["a network drop", () => fail(DESKTOP_STREAM_DETAIL.connectionFailed)],
	[
		"a stream that ends",
		() => stream().onEvent({ kind: "end", streamId: "s" }),
	],
]) {
	test(`${name} keeps the painted rows and keeps retrying`, async () => {
		const { mounted } = await mountPainted(`access-guard-${name}`);
		const delays = [];
		for (let attempt = 0; attempt < 6; attempt += 1) {
			answer();
			await settle();
			assert.equal(mounted.view().status, "reconnecting");
			assert.equal(mounted.view().missing, false);
			assert.equal(mounted.view().accessEnded, undefined);
			assert.equal(mounted.view().transcript.records.length, 1);
			delays.push(...(await runTimers()));
		}
		assert.deepEqual(delays, [500, 1000, 2000, 4000, 8000, 8000]);
		answer();
		await settle();
		assert.equal(mounted.view().status, "unavailable");
		assert.notEqual(mounted.view().failure, null, "the ordinary notice");
		assert.equal(mounted.view().missing, false);
		assert.equal(mounted.view().transcript.records.length, 1);
	});
}

for (const [name, status, code] of [
	["an uncoded 403", 403, undefined],
	["a 503", 503, undefined],
	["a network failure", null, undefined],
]) {
	test(`a history read that fails with ${name} keeps the conversation as it was`, async () => {
		const { module, mounted } = await mountPainted(`access-read-${status}`);
		test_state.network = async () => {
			throw new module.DesktopControlError(status, "failed", undefined, code);
		};
		const before = test_state.historyRequests.length;
		await mounted.view().loadOlder();
		await settle();
		assert.ok(test_state.historyRequests.length > before, "a read went out");
		assert.equal(mounted.view().olderFailed, true, "and its failure is stated");
		assert.equal(mounted.view().status, "live");
		assert.equal(mounted.view().missing, false);
		assert.equal(mounted.view().accessEnded, undefined);
		assert.equal(mounted.view().transcript.records.length, 1);
		assert.equal(stream().disposed, false, "the stream is left alone");
	});
}

test("an applied snapshot page is what proves history, and a missing one stays unproven until the reconcile lands", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	let resolveHistory;
	test_state.network = () =>
		new Promise((resolve) => {
			resolveHistory = resolve;
		});
	const mounted = mountHook(await loadHook("b"), SESSION);
	await settle();
	send(openFrame());
	await settle();
	send(cursorMissingSnapshotFrame());
	await settle();

	assert.equal(mounted.view().status, "live", "the stream itself is healthy");
	assert.equal(
		mounted.view().hydrated,
		false,
		"a snapshot with no usable page is NOT proof: the conversation may be empty or may not have arrived",
	);
	assert.deepEqual(
		test_state.historyRequests.map((request) => request.op),
		["sessions.history"],
		"the snapshot's missing cursor is what triggers the read-back",
	);

	resolveHistory({ entries: [userEntry("m1", "durable")], has_more: false });
	await settle();
	assert.equal(
		mounted.view().hydrated,
		true,
		"a settled reconcile is the proof the snapshot could not give",
	);
	assert.equal(mounted.view().transcript.records.length, 1);
});

/*
 * A GAPPED OPEN MUST NOT MASK A TERMINAL FAILURE (agent review round 1, MAJOR 1).
 *
 * The held-readings hold repaints the composer across a reconnect, and the
 * `open{gap}` arm says `reconnecting` so the held values are not presented as
 * live. But `unavailable` is TERMINAL, and `canonical-transcript.tsx` gates the
 * failure notice AND its Reconnect control on `status === "unavailable" &&
 * failure` — so a status write that overwrote `unavailable` while `failure`
 * stayed set would hide the diagnosis and the only control that can act behind
 * a line claiming progress.
 *
 * THE DOOR THAT REACHED IT, and it needs no exotic setup: the `/history` arm
 * below gives up with `unavailable` while leaving `frontend` painted, so the
 * hold's mirror refilled from it; a wake write from another surface then calls
 * `resync()`, which cancels the retry, closes the stream and connects without
 * touching `status` or `failure`; the new subscription answers `open{gap}`.
 * Measured base-vs-head by the reviewer: base stayed `unavailable`, the
 * pre-remediation head said `reconnecting` with the failure still set.
 *
 * ASSERTED ON THE OUTCOME THE PANE RENDERS FROM, which is the pair `status` and
 * `failure` — a test on `status` alone would pass a fix that cleared the failure
 * instead of keeping the status.
 */
test("a gapped open does not turn a terminal failure into a reconnect", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	test_state.network = async () => {
		throw new Error("history unavailable");
	};
	const mounted = mountHook(await loadHook("gap-must-not-mask"), SESSION);
	await settle();
	send(openFrame());
	await settle();
	send(cursorMissingSnapshotFrame());
	await settle();
	/*
	 * THE HOLD IS LIVE WHEN THE ARM FIRES, and that is what makes the clear
	 * asserted below falsifiable rather than vacuous: the snapshot painted a
	 * frontend and the mirror refilled the hold from it, so a `/history` arm
	 * that kept the hold would leave those readings standing past the point the
	 * app had given up on the conversation.
	 */
	assert.ok(
		mounted.view().frontend,
		"the snapshot painted the pane's readings",
	);
	assert.equal(
		mounted.view().heldFrontend,
		mounted.view().frontend,
		"and the hold mirrored them, so this case can see the arm drop it",
	);
	await runTimers();
	await settle();

	const failure = mounted.view().failure;
	assert.equal(
		mounted.view().status,
		"unavailable",
		"the history read gave up",
	);
	assert.ok(failure?.statement, "with a sentence the reader can act on");
	assert.equal(
		mounted.view().heldFrontend,
		null,
		"the /history arm is a terminal state, so it takes the held readings with it (round 1, MINOR 3)",
	);
	assert.ok(
		mounted.view().frontend,
		"while the painted frontend stays - this arm leaves it deliberately, which is why the assertion above is about the hold and not about a blanked pane",
	);

	// The reopen a resync makes, carrying the gap every reopen carries.
	send(openFrameWithGap());
	await settle();

	assert.equal(
		mounted.view().status,
		"unavailable",
		"a gapped open must not overwrite a terminal state the app has given up on",
	);
	assert.equal(
		mounted.view().failure,
		failure,
		"and the notice it gates on is still there",
	);
	assert.equal(
		mounted.view().failure?.action,
		"reconnect",
		"so the only control that can act is still offered",
	);
});

test("a failed history read on an empty transcript is retried, then surfaced instead of swallowed", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	test_state.network = async () => {
		throw new Error("history unavailable");
	};
	const mounted = mountHook(await loadHook("c"), SESSION);
	await settle();
	send(openFrame());
	await settle();
	send(cursorMissingSnapshotFrame());
	await settle();
	// The retries are on the same explicit queue as the stream's.
	await runTimers();
	await settle();

	const reads = test_state.historyRequests.length;
	assert.equal(
		reads,
		3,
		"a failed read on an empty transcript is retried a bounded number of times",
	);
	assert.equal(
		mounted.view().hydrated,
		false,
		"an unreadable history is not an empty history - this is the assertion that stops the greeting painting over real rows",
	);
	assert.equal(mounted.view().status, "unavailable");
	assert.match(mounted.view().failure?.statement ?? "", RE_HISTORY_I);
	assert.equal(
		mounted.view().transcript.records.length,
		0,
		"nothing is invented to fill the gap",
	);
});

/*
 * A STREAM THAT NEVER SPEAKS (design round 1, D1). With the click's guard read
 * gone, its 20 s deadline no longer ends an open against a frozen owner: the
 * desktop plane acquires the bridge before it answers the stream's headers, so
 * the subscription neither errors nor delivers a frame, and the pane sat on
 * "Loading conversation..." past +75 s. The pane's own bound has to land on the
 * lost-connection state with Reconnect - once, not through the retry budget - and
 * an `open` frame without a snapshot must not satisfy it.
 */
for (const arm of ["says nothing", "opens but never snapshots"]) {
	test(`a stream that ${arm} lands on the lost-connection notice at the snapshot deadline (D1)`, async () => {
		test_state.streams.length = 0;
		timerQueue.length = 0;
		const mounted = mountHook(await loadHook(`deadline-${arm}`), SESSION);
		await settle();
		assert.equal(test_state.streams.length, 1);
		if (arm === "opens but never snapshots") {
			send(openFrame());
			await settle();
		}
		assert.equal(mounted.view().status, "connecting");
		const bound = timerQueue.filter(
			(entry) => entry.delay === STREAM_SNAPSHOT_DEADLINE_MS,
		);
		assert.equal(bound.length, 1, "one bound per connection");
		assert.equal(STREAM_SNAPSHOT_DEADLINE_MS, 60_000);
		await runTimers({ deadline: true });
		assert.equal(mounted.view().status, "unavailable");
		assert.deepEqual(
			mounted.view().failure,
			streamFailureNotice(DESKTOP_STREAM_DETAIL.ended),
			"the existing lost-connection sentence, with its Reconnect action",
		);
		assert.equal(mounted.view().failure.action, "reconnect");
		assert.equal(
			test_state.streams.length,
			1,
			"terminal: the bound does not spend the retry budget on a frozen owner",
		);
		assert.equal(test_state.streams[0].disposed, true, "and it lets go");
		// Reconnect re-arms both the stream and its bound, and a snapshot clears it.
		mounted.view().retry();
		await settle();
		assert.equal(test_state.streams.length, 2);
		send(openFrame());
		send(snapshotFrame([userEntry("m1", "hello")]));
		await settle();
		assert.equal(mounted.view().status, "live");
		assert.equal(
			timerQueue.filter((entry) => entry.delay === STREAM_SNAPSHOT_DEADLINE_MS)
				.length,
			0,
			"the first snapshot disarms the bound",
		);
	});
}

/*
 * THE BOUND IS A TERMINAL ARM, SO IT DROPS THE HELD READINGS TOO (agent review
 * round 1, MAJOR 2). `heldFrontend` is the last authoritative frontend a pane
 * painted, kept across a transient reconnect for the composer's readings; the
 * field's contract is that every terminal state clears it, and this is the arm
 * that ends a connection which accepted and then said nothing for the whole
 * bound. Without the clear, a hold survived the state the app had given up on -
 * which is exactly the "presented as current" dishonesty the hold is fenced
 * with.
 *
 * ASSERTED ON THE FIELD, not through `frontend ?? heldFrontend`: this arm
 * deliberately LEAVES `frontend` painted (the pane keeps the rows it has and
 * states the failure over them), so the pair `heldFrontend === null && frontend
 * !== null` is what proves the assertion is about the hold rather than about a
 * pane that lost everything. A test on the fallback alone would pass either way.
 */
test("the snapshot deadline drops the held readings while the painted frontend stays", async () => {
	test_state.streams.length = 0;
	timerQueue.length = 0;
	const mounted = mountHook(await loadHook("deadline-drops-hold"), SESSION);
	await settle();
	send(openFrame());
	send(snapshotFrame([userEntry("m1", "hello")]));
	await settle();

	const painted = mounted.view().frontend;
	assert.ok(painted, "the snapshot is what gives the pane its readings");
	assert.equal(
		mounted.view().heldFrontend,
		painted,
		"and the hold is the mirror of it, so this case can see it dropped",
	);

	/*
	 * THE BOUND ONLY EVER APPLIES TO A CONNECTION THAT HAS NOT SNAPSHOTTED, so a
	 * pane cannot reach this arm with its FIRST connection: the snapshot disarms
	 * it. The route here is the one that happens in production - the stream ends,
	 * the retry connects, and the REPLACEMENT connection is the one that goes
	 * quiet. That is also why the painted frontend is still there to be held: the
	 * retry arm deliberately preserves what the pane was told.
	 */
	test_state.streams[0].onEvent({ kind: "end", streamId: "s" });
	await settle();
	assert.equal(
		mounted.view().status,
		"reconnecting",
		"the break is a reconnect",
	);
	assert.equal(
		mounted.view().heldFrontend,
		painted,
		"and the readings are held across it - the case this whole change is for",
	);
	await runTimers();
	assert.equal(
		test_state.streams.length,
		2,
		"the retry opens a new connection",
	);

	await runTimers({ deadline: true });

	assert.equal(mounted.view().status, "unavailable");
	assert.equal(
		mounted.view().heldFrontend,
		null,
		"a terminal arm takes the held readings with it",
	);
	assert.equal(
		mounted.view().frontend,
		painted,
		"while the painted frontend stays, so the clear is the hold's and not the pane's",
	);
	assert.equal(
		mounted.view().frontend ?? mounted.view().heldFrontend,
		painted,
		"and the composer still has readings to draw, from the live snapshot alone",
	);
});

/*
 * A STALL THAT OUTLIVES THE BOUND, THEN ANSWERS (design round 2, D5). The bound
 * is terminal so a frozen owner costs one 20 s wait rather than minutes of
 * retries, but an owner that recovers must not leave the pane on "Lost the
 * connection" until someone presses Reconnect. The pane asks exactly ONCE more
 * by itself, and that one re-check is all it spends: a second silent connection
 * lands on the same notice and nothing asks again until a snapshot proves the
 * stream works, which re-earns the re-check for the next stall.
 */
test("a fired bound re-checks once by itself, heals when the owner answers, and never loops (D5)", async () => {
	test_state.streams.length = 0;
	timerQueue.length = 0;
	const mounted = mountHook(await loadHook("recheck"), SESSION);
	await settle();
	await runTimers({ deadline: true });
	assert.equal(mounted.view().status, "unavailable");
	assert.equal(test_state.streams.length, 1);
	assert.equal(
		timerQueue.filter((entry) => entry.delay === STREAM_SNAPSHOT_RECHECK_MS)
			.length,
		1,
		"one re-check armed by the fired bound",
	);
	assert.equal(STREAM_SNAPSHOT_RECHECK_MS, 10_000);
	// The re-check fires and the owner is still silent: its own bound lands on the
	// notice again, and this time nothing is armed behind it.
	await runTimers({ recheck: true });
	assert.equal(
		test_state.streams.length,
		2,
		"the re-check opened ONE connection",
	);
	await runTimers({ deadline: true, recheck: true });
	assert.equal(mounted.view().status, "unavailable");
	assert.equal(
		test_state.streams.length,
		2,
		"and a second silence asks nothing more",
	);
	assert.equal(timerQueue.length, 0, "no timer left behind a spent re-check");
	// The user's Reconnect still works, and a snapshot re-earns the re-check.
	mounted.view().retry();
	await settle();
	assert.equal(test_state.streams.length, 3);
	send(openFrame());
	send(snapshotFrame([userEntry("m1", "hello")]));
	await settle();
	assert.equal(mounted.view().status, "live");
	// Healing without the user: a fresh mount, one silence, then the owner answers
	// on the re-check's connection.
	test_state.streams.length = 0;
	timerQueue.length = 0;
	const healed = mountHook(await loadHook("recheck-heal"), SESSION);
	await settle();
	await runTimers({ deadline: true });
	assert.equal(healed.view().status, "unavailable");
	await runTimers({ recheck: true });
	assert.equal(test_state.streams.length, 2);
	send(openFrame());
	send(snapshotFrame([userEntry("m1", "hello")]));
	await settle();
	assert.equal(healed.view().status, "live", "the pane healed with no press");
	assert.equal(healed.view().failure, null);
});

test("an empty applied page IS a claim the app may make", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	test_state.network = async () => ({ entries: [], has_more: false });
	const mounted = mountHook(await loadHook("d"), SESSION);
	await settle();
	send(openFrame());
	await settle();
	send(snapshotFrame([]));
	await settle();

	assert.equal(
		mounted.view().hydrated,
		true,
		"a genuinely empty conversation must still be able to say so - the fix is about proof, not about never being sure",
	);
	assert.equal(mounted.view().transcript.records.length, 0);
});

/*
 * THE STORED REMOTE SESSION'S COLD EMPTY PAGE, AND THE WARM THAT LANDS LATER
 * (remote-load-hydration). The operator's shape: a conversation that lives on
 * another device opens cold, the daemon answers its `/history` reconcile from a
 * facade with no owner - an empty page byte-identical to a genuinely empty
 * conversation's - and the pane must (a) refuse to treat that read as proof and
 * (b) re-run the read once the owner engages and a frame says `cold: false`.
 * Both halves fail on the base tree this case was added for: the empty read
 * used to set `hydrated` (the pane then offered the empty-chat greeting over a
 * conversation nobody had read), and only a snapshot's page ever fired the read
 * again, so the warm flip re-hydrated nothing and the pane sat empty until a
 * user action.
 *
 * The rule turns on the READ'S OWN cold state rather than on where the rows
 * live, deliberately: the daemon's local and peer readers answer byte-identical
 * empty pages, so the read that could not see the conversation - the one taken
 * while the facade had no owner - is the one that must not prove. The previous
 * case pins the other side: a warm empty page IS a claim the app may make.
 */
test("a cold empty read proves nothing, and the warm re-arms the read", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	const reads = [];
	test_state.network = async (request) => {
		if (request.op !== "sessions.history")
			return { entries: [], has_more: false, cursor_missing: false };
		reads.push(request);
		/*
		 * The cold facade answers the first read empty; once the owner has
		 * answered, the same read serves the durable tail.
		 */
		return reads.length === 1
			? { entries: [], has_more: false, cursor_missing: false }
			: {
					entries: [userEntry("m1", "durable")],
					has_more: false,
					cursor_missing: false,
				};
	};

	const mounted = mountHook(await loadHook("cold-warm"), SESSION);
	await settle();
	send(openFrame());
	await settle();
	send(coldSnapshotFrame());
	await settle();

	assert.equal(mounted.view().status, "live", "the stream itself is healthy");
	assert.equal(
		mounted.view().hydrated,
		false,
		"an empty page from a cold facade proves nothing about the conversation",
	);
	assert.equal(
		reads.length,
		1,
		"the cold/empty snapshot is what fires the reconcile read",
	);
	assert.equal(mounted.view().transcript.records.length, 0);

	/* The owner engages: the bridge publishes the attach-settled flip. */
	send(warmReplaceFrame(2));
	await settle();

	assert.equal(
		reads.length,
		2,
		"the warm transition re-arms the history read with no user action",
	);
	assert.equal(
		mounted.view().hydrated,
		true,
		"the warm read's rows are the proof the cold read could not give",
	);
	assert.equal(mounted.view().transcript.records.length, 1);
});

/*
 * THE FLIP SHAPE THE LIVE DAEMON ACTUALLY PUBLISHES ON THE WARM ROUTE (QA
 * round 1, Q1 == agent review round 1, F1). The test above fabricates the flip
 * as a `frontend.replace`; the measured warm route sent neither a snapshot nor
 * a replace across the transition - it sent a `frontend.update` carrying
 * `cold: false` on the frame's envelope, and the pane sat on "Loading
 * conversation..." for thirty seconds because nothing read it. Both halves are
 * pinned here: the fold must carry the envelope's cold onto the view, and the
 * re-arm must fire on the update arm exactly as it does on the other two.
 */
test("a warm that lands as a frontend.update re-arms the read and folds its envelope", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	const reads = [];
	test_state.network = async (request) => {
		if (request.op !== "sessions.history")
			return { entries: [], has_more: false, cursor_missing: false };
		reads.push(request);
		return reads.length === 1
			? { entries: [], has_more: false, cursor_missing: false }
			: {
					entries: [userEntry("m1", "durable")],
					has_more: false,
					cursor_missing: false,
				};
	};

	const mounted = mountHook(await loadHook("cold-warm-update"), SESSION);
	await settle();
	send(openFrame());
	await settle();
	send(coldSnapshotFrame());
	await settle();

	assert.equal(
		mounted.view().cold,
		true,
		"the cold facade's snapshot leaves the view cold",
	);
	assert.equal(
		mounted.view().hydrated,
		false,
		"an empty page from a cold facade proves nothing about the conversation",
	);
	assert.equal(reads.length, 1);

	/* The owner engages; the retained-dial late sync publishes the flip as an
	   UPDATE (no snapshot, no replace anywhere in the batch). */
	send(warmUpdateFrame(2));
	await settle();

	assert.equal(
		mounted.view().cold,
		false,
		"the fold must carry the update envelope's cold onto the view",
	);
	assert.equal(
		reads.length,
		2,
		"the update-shaped flip re-arms the history read with no user action",
	);
	assert.equal(
		mounted.view().hydrated,
		true,
		"the warm read's rows are the proof the cold read could not give",
	);
	assert.equal(mounted.view().transcript.records.length, 1);
});

/*
 * AND THE RACE `coldAtDispatch` EXISTS FOR (agent review round 1, F2), which no
 * case exercised: a warm that lands WHILE the cold read is in flight must not
 * let that read's stale answer - judged by the state it was dispatched under -
 * prove hydration. The read's promise is held open, the warm lands, the stale
 * answer arrives, and `hydrated` must still be false for it; the warm's own
 * read, dispatched after the flip, is the one whose empty answer may prove.
 */
test("a warm landing while the cold read is in flight cannot prove the stale page", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	const reads = [];
	const release = [];
	test_state.network = (request) => {
		if (request.op !== "sessions.history")
			return { entries: [], has_more: false, cursor_missing: false };
		reads.push(request);
		return new Promise((resolve) => {
			release.push(() =>
				resolve({ entries: [], has_more: false, cursor_missing: false }),
			);
		});
	};

	const mounted = mountHook(await loadHook("cold-warm-race"), SESSION);
	await settle();
	send(openFrame());
	await settle();
	send(coldSnapshotFrame());
	await settle();

	assert.equal(reads.length, 1, "the cold snapshot fires the first read");
	assert.equal(release.length, 1, "and this test holds that read open");

	send(warmUpdateFrame(2));
	await settle();

	assert.equal(
		reads.length,
		2,
		"the warm must re-arm even with a read still in flight",
	);
	assert.equal(
		release.length,
		2,
		"the warm's read is held too, so the order is ours",
	);
	assert.equal(
		mounted.view().historyReadPending,
		true,
		"the warm's read is out, so the pane is still reading",
	);

	release[0]();
	await settle();

	assert.equal(
		mounted.view().hydrated,
		false,
		"an empty page read WHILE COLD must not prove, even though the view warmed before it answered",
	);
	assert.equal(mounted.view().transcript.records.length, 0);

	release[1]();
	await settle();

	assert.equal(
		mounted.view().hydrated,
		true,
		"the warm-dispatched empty read IS the conversation's own statement",
	);
	assert.equal(
		mounted.view().historyReadPending,
		false,
		"the last walk out clears the paint",
	);
});

/*
 * THE PRESS ON THE UNPROVEN ARM IS ACKNOWLEDGED (UX round 1, U1 == agent review
 * round 1, F4). The slot's pending paint reads `historyReadPending`, so the walk
 * a press fires must raise it while it is out and lower it when it settles - and
 * a second press while the first read is still out must NOT stack a second walk
 * for the same question.
 */
test("the retry's read is painted while it is out, and a second press does not stack", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	const reads = [];
	const release = [];
	test_state.network = (request) => {
		if (request.op !== "sessions.history")
			return { entries: [], has_more: false, cursor_missing: false };
		reads.push(request);
		return new Promise((resolve) => {
			release.push(() =>
				resolve({ entries: [], has_more: false, cursor_missing: false }),
			);
		});
	};

	const mounted = mountHook(await loadHook("cold-warm-press"), SESSION);
	await settle();
	send(openFrame());
	await settle();
	send(coldSnapshotFrame());
	await settle();

	assert.equal(reads.length, 1, "the cold snapshot fired the reconcile read");
	assert.equal(
		mounted.view().historyReadPending,
		true,
		"the walk in flight is painted (the slot's pending arm reads this)",
	);

	/* The reader presses while the cold-open read is still out: the read in
	   flight already answers the question. */
	mounted.view().rehydrate();
	await settle();
	assert.equal(reads.length, 1, "a press while a read is out does not stack");

	release[0]();
	await settle();
	assert.equal(
		mounted.view().historyReadPending,
		false,
		"the settled walk clears the paint",
	);
	assert.equal(
		mounted.view().hydrated,
		false,
		"the cold empty read still proves nothing",
	);

	/* A press once nothing is out fires exactly one read - and that read is
	   painted too. */
	mounted.view().rehydrate();
	await settle();
	assert.equal(
		reads.length,
		2,
		"the press fires one read when the pane is not already reading",
	);
	assert.equal(
		mounted.view().historyReadPending,
		true,
		"and the press's own read raises the paint",
	);
	release[1]();
	await settle();
	assert.equal(mounted.view().historyReadPending, false);
});

test("Retry during a pending stream retry opens ONE subscription and leaves no orphan (R1-1)", async () => {
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	timerQueue.length = 0;
	rafQueue.length = 0;
	// The history read fails for good, so the reconcile retries on the same
	// backoff schedule as the stream. That is what puts the Retry control on
	// screen while a stream retry is STILL pending: the two error surfaces are
	// independent, and only one of them has to give up.
	test_state.network = async () => {
		throw new Error("history unavailable");
	};
	const known = new Set();
	/** Retry timers armed since the last call, oldest first. The frame-flush
	 * backstop (250ms) shares this queue and is filtered out. */
	const freshRetries = () => {
		const out = timerQueue
			.filter((entry) => !known.has(entry.id) && entry.delay >= 500)
			.sort((a, b) => a.id - b.id);
		for (const entry of timerQueue) known.add(entry.id);
		return out;
	};
	const fire = (entry) => {
		const at = timerQueue.indexOf(entry);
		if (at >= 0) timerQueue.splice(at, 1);
		entry.callback();
	};

	const mounted = mountHook(await loadHook("race"), SESSION);
	await settle();
	freshRetries();
	send(openFrame());
	await settle();
	send(cursorMissingSnapshotFrame());
	await settle();
	const reconcileRetry1 = freshRetries();
	assert.equal(
		reconcileRetry1.length,
		1,
		"the reconcile armed its first retry",
	);
	assert.equal(reconcileRetry1[0].delay, 500);

	fire(reconcileRetry1[0]);
	await settle();
	const reconcileRetry2 = freshRetries();
	assert.equal(
		reconcileRetry2.length,
		1,
		"the reconcile armed its second retry",
	);
	assert.equal(reconcileRetry2[0].delay, 1000);

	// The stream dies AFTER that, so its retry is the newest retry timer.
	fail("The event stream was refused (401).");
	await settle();
	const streamRetry = freshRetries();
	assert.equal(streamRetry.length, 1, "the stream armed its own retry");

	// Fire only the reconcile's retry: the history failure surfaces while the
	// stream's retry is still pending - the exact state the Retry control is on
	// screen in, with `dispose === null` and a queued `connect()`.
	fire(reconcileRetry2[0]);
	await settle();
	assert.equal(
		mounted.view().status,
		"unavailable",
		"the history failure surfaced",
	);
	assert.ok(mounted.view().failure, "with a sentence to show");
	assert.ok(
		timerQueue.includes(streamRetry[0]),
		"a stream retry is still pending while Retry is offered",
	);

	const before = test_state.streams.length;
	mounted.view().retry();
	await settle();
	assert.equal(test_state.streams.length, before + 1, "Retry opened a stream");
	assert.equal(
		timerQueue.includes(streamRetry[0]),
		false,
		"Retry must CANCEL the pending retry timer; leaving it queued is what opened a second subscription - and overwrote the single dispose closure, orphaning the first (R1-1)",
	);
	// The regression, stated as the invariant the effect owes: one subscription.
	const live = test_state.streams.filter((s) => !s.disposed).length;
	assert.equal(
		live,
		1,
		"exactly one subscription may be live after Retry settles",
	);
	// And draining every remaining timer cannot resurrect the orphan.
	await runTimers();
	assert.equal(
		test_state.streams.filter((s) => !s.disposed).length,
		1,
		"no queued timer may open a stream the effect can no longer dispose",
	);
});

for (const boundary of ["in-band gap", "stream backoff"]) {
	test(`old history cannot hydrate or page the pane during ${boundary}`, async (t) => {
		test_state.streams.length = 0;
		test_state.historyRequests.length = 0;
		timerQueue.length = 0;
		rafQueue.length = 0;
		const network = test_state.network;
		t.after(() => {
			test_state.network = network;
			timerQueue.length = 0;
			rafQueue.length = 0;
		});
		const retryInBackoff = boundary === "stream backoff";
		let answerHistory;
		test_state.network = () => {
			if (retryInBackoff && test_state.historyRequests.length === 1)
				return Promise.reject(new Error("history unavailable"));
			return new Promise((resolve) => {
				answerHistory = resolve;
			});
		};

		const mounted = mountHook(await loadHook(boundary), SESSION);
		await settle();
		send(openFrame());
		send(cursorMissingSnapshotFrame());
		await settle();
		assert.equal(test_state.historyRequests.length, 1);
		if (retryInBackoff) {
			const retry = timerQueue.find((entry) => entry.delay === 500);
			assert.ok(retry, "the history read has its own retry queued");
			fail("The event stream ended.");
			timerQueue.splice(timerQueue.indexOf(retry), 1);
			retry.callback();
		} else {
			send({ type: "gap", session_id: SESSION });
		}
		await settle();
		const before = mounted.view();
		assert.equal(before.status, "reconnecting");
		assert.equal(
			before.historyReadPending,
			true,
			"the walk still owns its read",
		);
		assert.ok(
			answerHistory,
			"the HTTP lifecycle continues without a new stream",
		);
		answerHistory({
			entries: [userEntry("obsolete", "Previous owner body")],
			has_more: true,
			next_before_id: "obsolete",
			cursor_missing: false,
		});
		await settle();
		assert.equal(
			mounted.view().transcript,
			before.transcript,
			"body and paging unchanged",
		);
		assert.equal(
			mounted.view().hydrated,
			false,
			"the old page is not hydration proof",
		);
		assert.equal(
			mounted.view().historyReadPending,
			false,
			"the walk settles its own indicator",
		);
		assert.equal(test_state.historyRequests.length, retryInBackoff ? 2 : 1);
		assert.equal(test_state.streams.length, 1);
	});
}

test("resync during a pending stream retry opens ONE subscription and leaves no orphan (round 2, M2)", async () => {
	/*
	 * The sibling case above pins the Retry control's cancellation; this pins the
	 * other door into the same effect. `resync` is called after every wake write
	 * (create, edit, cancel) to make the affected conversation's snapshot re-read
	 * the index, and it reaches `closeStream(); connect()` from exactly the state
	 * the retry window is in - `dispose === null` with a queued `connect()`. If it
	 * does not cancel that timer first, the queued retry opens a second
	 * subscription and overwrites the single dispose closure, orphaning the first.
	 *
	 * Setup mirrors the sibling case deliberately, so the two differ in one line:
	 * the history read fails for good, the reconcile's retries are drained, and the
	 * stream then dies so its retry is the newest timer while Retry/resync is the
	 * state on screen.
	 */
	test_state.streams.length = 0;
	test_state.historyRequests.length = 0;
	timerQueue.length = 0;
	rafQueue.length = 0;
	test_state.network = async () => {
		throw new Error("history unavailable");
	};
	const known = new Set();
	const freshRetries = () => {
		const out = timerQueue
			.filter((entry) => !known.has(entry.id) && entry.delay >= 500)
			.sort((a, b) => a.id - b.id);
		for (const entry of timerQueue) known.add(entry.id);
		return out;
	};
	const fire = (entry) => {
		const at = timerQueue.indexOf(entry);
		if (at >= 0) timerQueue.splice(at, 1);
		entry.callback();
	};

	const hook = await loadHook("resync");
	mountHook(hook, SESSION);
	await settle();
	freshRetries();
	send(openFrame());
	await settle();
	send(cursorMissingSnapshotFrame());
	await settle();
	const reconcileRetry1 = freshRetries();
	assert.equal(
		reconcileRetry1.length,
		1,
		"the reconcile armed its first retry",
	);

	fire(reconcileRetry1[0]);
	await settle();
	const reconcileRetry2 = freshRetries();
	assert.equal(
		reconcileRetry2.length,
		1,
		"the reconcile armed its second retry",
	);

	// The stream dies AFTER that, so its retry is the newest timer - the window
	// `resync` has to survive.
	fail("The event stream was refused (401).");
	await settle();
	const streamRetry = freshRetries();
	assert.equal(streamRetry.length, 1, "the stream armed its own retry");

	// Drain the reconcile's retry so the surface offering both doors is on screen.
	fire(reconcileRetry2[0]);
	await settle();
	assert.ok(
		timerQueue.includes(streamRetry[0]),
		"a stream retry is still pending when resync is pressed",
	);

	const before = test_state.streams.length;
	const resynced = hook.resyncCanonicalSession(SESSION);
	await settle();
	assert.equal(resynced, true, "resync found the mounted session");
	assert.equal(test_state.streams.length, before + 1, "resync opened a stream");
	assert.equal(
		timerQueue.includes(streamRetry[0]),
		false,
		"resync must CANCEL the pending retry timer; leaving it queued is what opened a second subscription - and overwrote the single dispose closure, orphaning the first",
	);
	assert.equal(
		test_state.streams.filter((s) => !s.disposed).length,
		1,
		"exactly one subscription may be live after resync settles",
	);
	// And draining every remaining timer cannot resurrect the orphan.
	await runTimers();
	assert.equal(
		test_state.streams.filter((s) => !s.disposed).length,
		1,
		"no queued timer may open a stream the effect can no longer dispose",
	);
});

test("every transport detail maps to ONE product sentence, and none of them leaks transport register (D1)", async () => {
	const refused = streamFailureNotice(DESKTOP_STREAM_DETAIL.refused(401));
	const ended = streamFailureNotice(DESKTOP_STREAM_DETAIL.ended);
	const connectionFailed = streamFailureNotice(
		DESKTOP_STREAM_DETAIL.connectionFailed,
	);
	assert.equal(
		refused.statement,
		ended.statement,
		"the packaged relay's 401 and the browser proxy's `ended` must paint the SAME sentence - two sentences for one failure is what the round-1 frame showed",
	);
	assert.equal(ended.statement, connectionFailed.statement);
	assert.equal(
		ended.statement,
		streamFailureNotice(DESKTOP_STREAM_DETAIL.openFailed).statement,
	);
	for (const detail of [
		DESKTOP_STREAM_DETAIL.refused(401),
		DESKTOP_STREAM_DETAIL.refused(403),
		DESKTOP_STREAM_DETAIL.refusedWithoutStatus,
		DESKTOP_STREAM_DETAIL.ended,
		DESKTOP_STREAM_DETAIL.connectionFailed,
		DESKTOP_STREAM_DETAIL.openFailed,
		"a detail this build has never heard of",
	]) {
		const notice = streamFailureNotice(detail);
		assert.doesNotMatch(
			notice.statement,
			RE_401_403_REFUSED_EVENT_STRE,
			`the reader is never shown transport register (${detail})`,
		);
		assert.match(
			notice.statement,
			RE_RECONNECT_I,
			"the sentence has to say what to do about it",
		);
	}
	assert.equal(
		streamFailureNotice(DESKTOP_STREAM_DETAIL.serverDown).statement.includes(
			"server",
		),
		true,
		"a backend that is not answering is named as the server, not as the stream (Q-2)",
	);
	assert.equal(
		streamFailureNotice(DESKTOP_STREAM_DETAIL.notPaired).action,
		null,
		"no control is offered where reconnecting cannot help",
	);
	assert.deepEqual(streamFailureNotice(null), refused);
});

test("a held failure notice follows a live language switch", async () => {
	/*
	 * `session-failure-notice.ts` resolves copy at call time so that a caller
	 * HOLDING a notice reads one at the moment it renders. The view is that
	 * caller, and a language switch while the notice is on screen is that
	 * moment: the stored sentence must follow it (agent review round 1, M2).
	 */
	test_state.streams.length = 0;
	const hook = await loadHook("locale-follow");
	const mounted = mountHook(hook, SESSION);
	await settle();
	// Seven refusals spend the retry budget - the path that PUBLISHES a notice
	// into view state, rather than retrying behind the pane.
	for (let attempt = 0; attempt < 6; attempt += 1) {
		fail(DESKTOP_STREAM_DETAIL.refused(401));
		await settle();
		await runTimers();
	}
	fail(DESKTOP_STREAM_DETAIL.refused(401));
	await settle();
	assert.equal(mounted.view().status, "unavailable");
	const held = mounted.view().failure;
	assert.match(
		held?.statement ?? "",
		RE_RECONNECT_I,
		"the notice holds a product sentence to re-word",
	);

	hook.setLocale("fr");
	await settle();
	assert.equal(
		mounted.view().failure?.statement,
		hook.streamFailureNotice(DESKTOP_STREAM_DETAIL.refused(401)).statement,
		"the held notice is re-worded in the language now being read",
	);
	assert.notEqual(
		mounted.view().failure?.statement,
		held?.statement,
		"stored English after setLocale('fr') is the defect: the sentence is resolved once and never follows",
	);

	// Back again, so the mechanism is a re-resolution rather than a one-way
	// rebuild that only a fresh failure could produce.
	hook.setLocale(hook.DEFAULT_LOCALE);
	await settle();
	assert.equal(
		mounted.view().failure?.statement,
		held?.statement,
		"switching back restores the original sentence in place",
	);
});

// ------------------------------------------------------- the connectivity gate

/*
 * The gate's half of the operator's second symptom: after a reload, no
 * conversations or messages would load, and only a later reload brought them
 * back.
 *
 * The mechanism was the effect that ran on the way DOWN. React Query's
 * `invalidateQueries({ refetchType: "active" })` re-runs the reads it marks
 * stale, and against a connection main had just called unreachable those reads
 * can only fail - so a state flap replaced rendered rows with an error and threw
 * away in-flight work at the exact moment the daemon was least able to answer.
 * Nothing about a lost connection is a reason to re-ask a question; what the app
 * owes the reader on the way back up is the re-read.
 *
 * The gate is bundled here with two fixtures and nothing else: a query client
 * that records what it is asked to invalidate, and a status source the test
 * drives. Everything between them is the shipping hook.
 */

const QUERY_SOURCE = `
export const useQueryClient = () => globalThis.__gateTest.client;
export const useQuery = () => ({ data: undefined, isLoading: false });
`;

const STATUS_SOURCE = `
export const useConnectivityStatus = () => globalThis.__gateTest.status;
`;

const gateBundle = await build({
	stdin: {
		contents:
			'export { useConnectivityGate } from "./src/renderer/src/shared/hooks/use-connectivity-gate.ts"; export { __setRuntime } from "react";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "neutral",
	mainFields: ["module", "main"],
	conditions: ["import"],
	write: false,
	tsconfig: "tsconfig.web.json",
	plugins: [
		{
			name: "gate-test-fixtures",
			setup(builder) {
				const fixtures = {
					react: HARNESS_SOURCE,
					query: QUERY_SOURCE,
					status: STATUS_SOURCE,
				};
				builder.onResolve({ filter: RE_REACT }, () => ({
					path: "react",
					namespace: "fixture",
				}));
				builder.onResolve({ filter: RE_TANSTACK_REACT_QUERY }, () => ({
					path: "query",
					namespace: "fixture",
				}));
				// Resolved by IMPORTER as well as specifier: `./use-connectivity-status`
				// is a relative import, and only the gate's own copy may be
				// substituted.
				builder.onResolve({ filter: RE_USE_CONNECTIVITY_STATUS }, (args) =>
					args.importer.endsWith("shared/hooks/use-connectivity-gate.ts")
						? { path: "status", namespace: "fixture" }
						: undefined,
				);
				builder.onLoad({ filter: RE, namespace: "fixture" }, (args) => ({
					contents: fixtures[args.path],
					loader: "js",
				}));
			},
		},
	],
});

globalThis.__gateTest = {
	client: {
		calls: [],
		invalidateQueries(options) {
			this.calls.push(options);
		},
	},
	status: {
		isServerOnline: true,
		isOnline: true,
		hostingProvider: "",
		shouldCheckInternet: true,
		hasConnectivityIssue: false,
		connectivityIssue: null,
		isLoading: false,
		refetchInternetStatus: () => {},
		refetchServerStatus: () => {},
	},
};

const { useConnectivityGate, __setRuntime } = await import(
	`data:text/javascript;base64,${Buffer.from(gateBundle.outputFiles[0].text).toString("base64")}#gate`
);

test("a server flap does not re-ask or cancel a read on the way down, and refreshes on the way up", () => {
	let view = null;
	const renderer = createRenderer(() => {
		view = useConnectivityGate();
		return {};
	});
	__setRuntime(renderer);
	renderer.render();

	const client = globalThis.__gateTest.client;
	assert.equal(view.isServerOnline, true);
	assert.deepEqual(
		client.calls,
		[],
		"a healthy connection invalidates nothing",
	);

	// DOWN: main has called the connection unreachable.
	client.calls.length = 0;
	globalThis.__gateTest.status.isServerOnline = false;
	renderer.render();
	assert.deepEqual(
		client.calls,
		[],
		"going offline must not re-run a single backend read: they can only fail, and re-running them is what replaced the rendered conversations with an error",
	);
	assert.equal(view.isServerOnline, false);
	assert.equal(
		view.shouldEnableQuery({ bypassInternetCheck: true }),
		false,
		"and the gate still disables a NEW read while there is no connection to read through",
	);

	// UP: the daemon is back.
	client.calls.length = 0;
	globalThis.__gateTest.status.isServerOnline = true;
	renderer.render();
	assert.equal(
		client.calls.length,
		1,
		"the recovery is what owes the reader a re-read - exactly once",
	);
	const call = client.calls[0];
	assert.equal(call.refetchType, "active");
	const invalidates = (key) => call.predicate({ queryKey: [key] });
	assert.equal(
		invalidates("conversation-messages"),
		true,
		"the transcript is refreshed on recovery",
	);
	assert.equal(invalidates("credentials"), true);
	for (const key of ["server-health", "internet-connectivity", "config"]) {
		assert.equal(
			invalidates(key),
			false,
			`${key} is the signal itself, not a read it should re-trigger`,
		);
	}

	// A second render with nothing changed does not invalidate again.
	client.calls.length = 0;
	renderer.render();
	assert.deepEqual(client.calls, []);
});
