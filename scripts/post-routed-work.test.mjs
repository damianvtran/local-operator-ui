#!/usr/bin/env node
/**
 * THE SEEDED-REPLAY CLICK TASK'S REMAINING LAYOUT READS (perf/post-routed-work).
 *
 * Pins the deferral this slice adds to `use-scroll-paging.ts`: on a traced
 * switch mount whose snapshot is already in hand (the prewarmed replay), the
 * mount-time reserve measurement (`refresh`: clientHeight, the start slot's
 * scroll extent/rects) and the scroll-listener's `distanceFromTop` baseline no
 * longer force a synchronous style/layout inside the click task after `routed`.
 * Both run on the same mount frame the scroll baseline and tail snap already
 * use, before that frame paints. Every other mount keeps the synchronous read.
 *
 * A BEFORE/AFTER FOR THE SEEDED-REPLAY SWITCH CLICK TASK
 * (perf/post-routed-work) - a BENCH, not a live measurement.
 *
 * WHAT IT MEASURES. A traced conversation switch into a conversation a prewarm
 * already holds the snapshot for, mounted through the REAL session hook
 * (`useCanonicalSessionStream`) and the REAL `CanonicalTranscript` in jsdom, with
 * the REAL transport prewarm/adopt/replay path (`desktop-api.ts`) over a fake
 * native stream that buffers the prewarm's `open` + `snapshot` frames before the
 * click. The click begins the open trace, commits the seeded pane, and the
 * adopted stream replays its buffered snapshot one microtask later - exactly the
 * calm-host seeded switch the live receipts show.
 *
 * READS FROM THE OPEN TRACE LINE (the shipped instrumentation, not a relabel):
 *   `routed`   the commit's `routed` layout effect
 *   `replay`   the covered replay snapshot delivered in the adopt microtask -
 *              the `routed->parsed`-equivalent leg (in the shipped build the
 *              `snapshot` stage stamped here; on the deferred-stamp head it is
 *              stamped at the seed read in render, so `replay=` is the honest
 *              "replay arrived" mark that sits where `snapshot=` used to).
 *   `taskEnd`  the first task after the click task (its MessageChannel message)
 *   `painted`  the first task after the rendering update following `content`
 * Also printed: the wall time of the synchronous `act` click commit and of the
 * adopt microtask drain.
 *
 * WHAT IT CANNOT MEASURE. jsdom has no style/layout/paint engine, so the real
 * browser's rendering work is not observable here; this rig isolates the JS half
 * of the click task and the microtask that follows it.
 *
 * Usage: node scripts/post-routed-bench.mjs [--rows=N] [--iterations=N]
 *        [--variant=base,head]
 */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build, stop } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";

const CATALOGUE_JSON_RE = /catalogues\/.*\.json$/;
const ANY_RE = /.*/;
const catalogueStub = {
	name: "catalogue-stub",
	setup(builder) {
		builder.onResolve({ filter: CATALOGUE_JSON_RE }, () => ({
			path: "catalogue",
			namespace: "catalogue-stub",
		}));
		builder.onLoad({ filter: ANY_RE, namespace: "catalogue-stub" }, () => ({
			contents: "export default {};",
			loader: "js",
		}));
	},
};

const bootstrapDOM = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const { window } = bootstrapDOM;
const rafQueue = [];
let nextRafId = 1;
const shims = {
	CSS: globalThis.CSS?.escape ? globalThis.CSS : { escape: (v) => String(v) },
	window,
	document: window.document,
	HTMLElement: window.HTMLElement,
	Node: window.Node,
	Element: window.Element,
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
		const id = nextRafId++;
		rafQueue.push({ id, callback });
		return id;
	},
	cancelAnimationFrame: (id) => {
		const idx = rafQueue.findIndex((entry) => entry.id === id);
		if (idx >= 0) rafQueue.splice(idx, 1);
	},
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		targets = new Set();
		constructor(callback) {
			this.callback = callback;
		}
		observe(target) {
			this.targets.add(target);
		}
		unobserve(target) {
			this.targets.delete(target);
		}
		disconnect() {
			this.targets.clear();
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
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}
window.matchMedia ??= shims.matchMedia;
window.requestAnimationFrame = shims.requestAnimationFrame;
window.cancelAnimationFrame = shims.cancelAnimationFrame;

/*
 * FORCED-LAYOUT READS IN THE CLICK TASK. jsdom has no style/layout engine, so a
 * `getBoundingClientRect()` / `clientHeight` / `getComputedStyle()` read is
 * ~free here while in Chromium it forces a synchronous style/layout of the rows
 * the click commit just wrote. Counting the reads is the deterministic signal
 * this rig can give; the wall-time columns beside it isolate the JS half.
 */
let geometryPhase = "idle";
let geometryReads = [];
const geometryStack = () =>
	(new Error().stack || "")
		.split("\n")
		.slice(1, 15)
		.map((line) => line.trim().replace(/^at /, ""))
		.filter(
			(line) => line.includes("_post-routed-") || line.includes("react-dom"),
		)
		.map((line) => /\b([A-Za-z_$][\w$]*)\s+\(/.exec(line)?.[1] ?? "")
		.filter(Boolean)
		.join("<");
let routedReached = false;
const recordGeometry = (name) => {
	if (geometryPhase === "idle") return;
	geometryReads.push({
		phase: geometryPhase,
		name,
		stack: geometryStack(),
		afterRouted: routedReached,
	});
};
for (const method of ["getBoundingClientRect"]) {
	const original = window.Element.prototype[method];
	window.Element.prototype[method] = function (...args) {
		recordGeometry(method);
		return original.apply(this, args);
	};
}
for (const prop of [
	"clientHeight",
	"scrollHeight",
	"offsetHeight",
	"clientWidth",
	"offsetWidth",
	"scrollTop",
]) {
	const descriptor = Object.getOwnPropertyDescriptor(
		window.Element.prototype,
		prop,
	);
	if (!descriptor?.get) continue;
	Object.defineProperty(window.Element.prototype, prop, {
		configurable: true,
		get() {
			recordGeometry(prop);
			return descriptor.get.call(this);
		},
		set: descriptor.set,
	});
}
{
	const original = window.getComputedStyle.bind(window);
	window.getComputedStyle = (element, pseudo) => {
		recordGeometry("getComputedStyle");
		return original(element, pseudo);
	};
}

/*
 * The fake native stream: every `subscribe` gets the two frames a real prewarm
 * buffers before the click (its `open`, then the snapshot), delivered
 * synchronously into the prewarm buffer. Adoption replays them in a microtask
 * through desktop-api's own `adoptPrewarmedStream`.
 */
let streamEvents = [];
let streamSubscriptions = 0;
let streamDisposed = 0;
window.api = {
	desktop: {
		request: async () => ({ status: 200, body: { result: null } }),
		stream: {
			subscribe(args, onEvent) {
				streamSubscriptions += 1;
				for (const data of streamEvents) {
					if (args.sessionId !== data.sessionId) continue;
					onEvent({ kind: "data", data: data.json });
				}
				return {
					dispose() {
						streamDisposed += 1;
					},
				};
			},
		},
	},
};

const { createRoot } = await import("react-dom/client");
const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false, gcTime: 0 } },
});

async function loadBundle() {
	const bundle = await build({
		stdin: {
			contents: `
				export { CanonicalTranscript, SWITCH_FIRST_PAINT_ROWS } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
				export { openTrace } from "./src/renderer/src/features/chat/open-trace";
				export { useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";
				export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store";
				export { __resetPaintCache } from "./src/renderer/src/shared/store/paint-cache";
				export { prewarmSessionStream } from "./src/renderer/src/shared/api/local-operator/desktop-api";
				export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities";
			`,
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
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
		plugins: [catalogueStub],
	});
	const path = new URL(
		`./_post-routed-test-${process.pid}.mjs`,
		import.meta.url,
	);
	await writeFile(path, bundle.outputFiles[0].text);
	const mod = await import(path.href);
	await unlink(path);
	return mod;
}

const TS = 1_760_000_000_000;
function makeEntries(count) {
	const entries = [];
	for (let i = 0; i < count; i += 1) {
		const id = `m${i}`;
		if (i % 2 === 0) {
			entries.push({
				id,
				type: "message",
				ts: TS + i,
				payload: {
					id,
					role: "user",
					content: `Question ${i}: which invoices were late last month, and by how many days?`,
				},
			});
		} else {
			entries.push({
				id,
				type: "message",
				ts: TS + i,
				payload: {
					id,
					role: "assistant",
					content: `Answer ${i}: invoices 1042, 1088, 1103 and 1177 were late by 3 to 11 days, with the largest slip on 1103.`,
				},
			});
		}
	}
	return entries;
}
const ENTRIES = makeEntries(200);
const SNAPSHOT_EPOCH = "owner-ep-1";
const SNAPSHOT_SEQ = 12;
function makeFrontend(sid) {
	return {
		state_version: 1,
		session_id: sid,
		epoch: SNAPSHOT_EPOCH,
		sequence: SNAPSHOT_SEQ,
		cwd: "/repo/work",
		conversation_title: "Seeded replay test",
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
	};
}
const openFrameJson = (sid) =>
	JSON.stringify({
		session_id: sid,
		epoch: SNAPSHOT_EPOCH,
		seq: SNAPSHOT_SEQ - 1,
		type: "open",
		payload: { subscription_id: "sub-1", gap: false, watch_ttl_seconds: 45 },
	});
const snapshotFrameJson = (sid) =>
	JSON.stringify({
		session_id: sid,
		epoch: SNAPSHOT_EPOCH,
		seq: SNAPSHOT_SEQ,
		type: "snapshot",
		payload: {
			frontend: {
				state_version: 1,
				epoch: SNAPSHOT_EPOCH,
				sequence: SNAPSHOT_SEQ,
				live_cursor: "e1",
				snapshot: makeFrontend(sid),
			},
			history: { entries: ENTRIES, has_more: false, cursor_missing: false },
			cold: false,
			cold_reason: null,
			attaching: false,
		},
	});

const bundle = await loadBundle();
const {
	CanonicalTranscript,
	SWITCH_FIRST_PAINT_ROWS,
	openTrace,
	useCanonicalSessionStream,
	useCanonicalSessionsStore,
	__resetPaintCache,
	prewarmSessionStream,
} = bundle;
after(async () => {
	await stop();
	bootstrapDOM.window.close();
});

let traceSeq = 0;
async function mountSeed({ traced }) {
	traceSeq += 1;
	const sid = `aabbcc${String(traceSeq).padStart(6, "0")}`;
	__resetPaintCache?.();
	useCanonicalSessionsStore.setState({
		activeSessionId: null,
		drafts: {},
		sessions: [],
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const containerRef = { current: null };
	streamEvents = [
		{ sessionId: sid, json: openFrameJson(sid) },
		{ sessionId: sid, json: snapshotFrameJson(sid) },
	];
	streamSubscriptions = 0;
	prewarmSessionStream(sid, {});
	const Probe = () => {
		const view = useCanonicalSessionStream(sid, true, true, sid, {});
		return h(
			QueryClientProvider,
			{ client: queryClient },
			h(CanonicalTranscript, {
				frontend: view.frontend,
				transcript: view.transcript,
				restoredScroll: null,
				conversationId: sid,
				pagingSessionId: sid,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				onRetryHydration: view.rehydrate,
				containerRef,
				isSmallView: false,
				status: view.status,
				failure: null,
				awaitingHydration: view.awaitingHydration,
				hydrationProven: view.hydrated,
				historyReadPending: view.historyReadPending,
				stale: view.stale,
				onReconnect: () => {},
			}),
		);
	};
	routedReached = false;
	const originalNote = openTrace.note.bind(openTrace);
	openTrace.note = (sessionId, stage, ...rest) => {
		if (traced && sessionId === sid && stage === "routed") routedReached = true;
		return originalNote(sessionId, stage, ...rest);
	};
	const logs = [];
	const warn = console.warn;
	console.warn = (line) => logs.push(String(line));
	try {
		if (traced) openTrace.begin(sid, "sidebar");
		geometryReads = [];
		geometryPhase = "click";
		act(() => {
			root.render(h(Probe));
		});
		const clickReads = geometryReads.slice();
		geometryPhase = "idle";
		if (traced) openTrace.fail(sid, "left");
		// The adopt microtask delivers the covered replay after the click task.
		for (let i = 0; i < 6; i += 1) await Promise.resolve();
		for (let i = 0; i < 4; i += 1)
			await new Promise((resolve) => setImmediate(resolve));
		const rowsAfterClick =
			container.querySelectorAll("[data-record-id]").length;
		// Pump the mount frame (the bench's rAF queue) inside act so a state
		// update the deferred measurement makes lands synchronously. The row
		// count is read inside the act body, right after the frame's own rAF
		// callbacks: that is the DOM the first painted frame lays out, before
		// the posted task after that frame's paint can spend the row budget.
		geometryReads = [];
		geometryPhase = "frame";
		let rowsFirstFrame = 0;
		const frameCallbacks = rafQueue.splice(0);
		if (frameCallbacks.length > 0)
			await act(async () => {
				for (const entry of frameCallbacks) entry.callback(performance.now());
				rowsFirstFrame = container.querySelectorAll("[data-record-id]").length;
			});
		const frameReads = geometryReads.slice();
		geometryPhase = "idle";
		// Drain the task posted after that frame's paint (`afterNextPaint`): the
		// budget release commits the rest of the window before the next frame.
		await act(async () => {
			for (let i = 0; i < 4; i += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const rowsSettled = container.querySelectorAll("[data-record-id]").length;
		const traceLine = logs.find(
			(entry) =>
				entry.includes("[open-trace]") && entry.includes(`session=${sid}`),
		);
		const traceFields = traceLine
			? Object.fromEntries(
					[...traceLine.matchAll(/([A-Za-z0-9_]+)=([^\s]+)/g)].map((match) => [
						match[1],
						match[2],
					]),
				)
			: {};
		return {
			container,
			root,
			sid,
			clickReads,
			frameReads,
			rowsAfterClick,
			rowsFirstFrame,
			rowsSettled,
			traceFields,
			afterRouted: routedReached,
			restoreConsole() {
				openTrace.note = originalNote;
				console.warn = warn;
			},
		};
	} catch (error) {
		openTrace.note = originalNote;
		console.warn = warn;
		throw error;
	}
}

test("a traced seeded replay mount forces no layout read in the click task after routed", async () => {
	const run = await mountSeed({ traced: true });
	try {
		assert.ok(run.afterRouted, "the pane stamped routed in the click task");
		assert.equal(run.rowsAfterClick > 0, true, "the seeded rows painted");
		const afterRoutedReads = run.clickReads.filter((read) => read.afterRouted);
		assert.deepEqual(
			afterRoutedReads.map((read) => `${read.name} @ ${read.stack}`),
			[],
			"no geometry read (reserve refresh / distanceFromTop baseline / selection) runs in the click task after routed",
		);
		const deferred = run.frameReads.filter(
			(read) =>
				/(^|<)(refresh|distanceFromTop)(<|$)/.test(read.stack) ||
				read.name === "clientHeight" ||
				read.name === "scrollHeight" ||
				read.name === "scrollTop",
		);
		assert.equal(
			deferred.length > 0,
			true,
			"the deferred mount frame performs the reserve/baseline geometry reads instead",
		);
		assert.equal(
			run.rowsSettled >= run.rowsAfterClick && run.rowsSettled > 0,
			true,
			"the deferred mount frame keeps the seeded rows and appends the budgeted rest",
		);
	} finally {
		run.restoreConsole();
		act(() => run.root.unmount());
		run.container.remove();
	}
});

test("a non-traced mount keeps the synchronous mount geometry reads", async () => {
	const run = await mountSeed({ traced: false });
	try {
		assert.equal(run.afterRouted, false);
		const syncReads = run.clickReads.filter(
			(read) =>
				/(^|<)(refresh|distanceFromTop)(<|$)/.test(read.stack) ||
				read.name === "clientHeight" ||
				read.name === "scrollHeight" ||
				read.name === "scrollTop",
		);
		assert.equal(
			syncReads.length > 0,
			true,
			"an untraced mount still reads its mount geometry in the click task",
		);
	} finally {
		run.restoreConsole();
		act(() => run.root.unmount());
		run.container.remove();
	}
});

/*
 * THE FIRST PAINTED FRAME'S ROW BUDGET, ON THE REAL SEEDED-REPLAY PATH
 * (perf/first-frame-rows). The click commit mounts only `SWITCH_FIRST_PAINT_ROWS`
 * rows (#2893); this pins it on the real session hook + prewarm/adopt/replay
 * path, at the frame boundary: the mount frame's own rAF callbacks (the
 * deferred mount geometry #2898 moved there, including its synchronous
 * `flushSync(refresh)` commit) leave the budgeted row set intact, and the rest
 * of the cached window is committed only by the task posted AFTER that frame's
 * paint - so the first painted frame lays out the bounded rows and the next
 * frame lays out the full list. The open trace reports both numbers: the seeded
 * cache window in `paintRows` (0 here - the harness seeds no paint cache) and
 * the rows the first commit mounted in `paintMounted`.
 */
test("seeded replay: the first painted frame stays within the row budget and the full list lands on the next frame", async () => {
	const run = await mountSeed({ traced: true });
	try {
		assert.equal(
			run.rowsAfterClick,
			SWITCH_FIRST_PAINT_ROWS,
			"the click commit mounts only the first-paint row budget",
		);
		assert.equal(
			run.rowsFirstFrame,
			SWITCH_FIRST_PAINT_ROWS,
			"the frame's own rAF callbacks (the deferred mount frame) append nothing: the first painted frame lays out the bounded rows",
		);
		assert.equal(
			run.rowsSettled > SWITCH_FIRST_PAINT_ROWS,
			true,
			"the rest of the cached window lands in the task after the first painted frame",
		);
		assert.equal(
			run.traceFields.paintMounted,
			String(SWITCH_FIRST_PAINT_ROWS),
			"the open trace reports the rows the first commit mounted",
		);
	} finally {
		run.restoreConsole();
		act(() => run.root.unmount());
		run.container.remove();
	}
	// The same rows an unbudgeted (untraced) mount commits: nothing lost.
	const plain = await mountSeed({ traced: false });
	try {
		assert.equal(
			run.rowsSettled,
			plain.rowsSettled,
			"the budgeted path settles to the row set an untraced mount commits",
		);
	} finally {
		plain.restoreConsole();
		act(() => plain.root.unmount());
		plain.container.remove();
	}
});
