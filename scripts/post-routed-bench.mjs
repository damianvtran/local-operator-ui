#!/usr/bin/env node
/**
 * BEFORE/AFTER FOR THE SEEDED-REPLAY SWITCH CLICK TASK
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
 * adopt microtask drain, and the count of geometry reads (getBoundingClientRect,
 * clientHeight/scrollHeight/scrollTop, getComputedStyle) the click task makes -
 * jsdom has no style/layout engine, so a read is ~free here where Chromium
 * forces a synchronous style/layout, and the count is the deterministic signal
 * for the post-`routed` forced-layout reads this slice defers.
 *
 * WHAT IT CANNOT MEASURE. jsdom has no style/layout/paint engine, so the real
 * browser's rendering work is not observable here; this rig isolates the JS half
 * of the click task and the microtask that follows it.
 *
 * Usage: node scripts/post-routed-bench.mjs [--rows=N] [--iterations=N]
 *        [--variant=base,head]
 */
import { execFileSync } from "node:child_process";
import { unlink, writeFile } from "node:fs/promises";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build, stop } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";

const ARGS = process.argv.slice(2);
const flag = (name, fallback) => {
	const hit = ARGS.find((arg) => arg.startsWith(`--${name}=`));
	return hit ? Number(hit.slice(name.length + 3)) : fallback;
};
const ROWS = flag("rows", 200);
const ITERATIONS = flag("iterations", 5);
const VARIANTS = (
	ARGS.find((arg) => arg.startsWith("--variant="))?.slice(10) ?? "base,head"
).split(",");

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

/*
 * The sources this slice may change: `base` swaps them in from `origin/main`,
 * `head` bundles the worktree. Kept as one list so the bench compares exactly
 * the product delta, with everything else shared.
 */
const SWAPPED_SOURCES = [
	"src/renderer/src/features/chat/canonical/canonical-transcript.tsx",
	"src/renderer/src/features/chat/canonical/use-scroll-paging.ts",
];
const swappedBase = new Map(
	SWAPPED_SOURCES.map((path) => [
		path,
		execFileSync("git", ["show", `origin/main:${path}`], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		}),
	]),
);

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
const recordGeometry = (name) => {
	if (geometryPhase === "idle") return;
	geometryReads.push({ phase: geometryPhase, name, stack: geometryStack() });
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

async function loadVariant(variant) {
	const bundle = await build({
		stdin: {
			contents: `
				export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";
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
		plugins: [
			...(variant === "base"
				? [
						{
							name: "base-swapped-sources",
							setup(builder) {
								for (const [path, contents] of swappedBase) {
									const filter = new RegExp(
										`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
									);
									builder.onLoad({ filter }, () => ({
										contents,
										loader: path.endsWith(".tsx") ? "tsx" : "ts",
									}));
								}
							},
						},
					]
				: []),
			catalogueStub,
		],
	});
	const path = new URL(
		`./_post-routed-${variant}-${process.pid}.mjs`,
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
const ENTRIES = makeEntries(ROWS);
const SNAPSHOT_EPOCH = "owner-ep-1";
const SNAPSHOT_SEQ = 12;

function makeFrontend(sid) {
	return {
		state_version: 1,
		session_id: sid,
		epoch: SNAPSHOT_EPOCH,
		sequence: SNAPSHOT_SEQ,
		cwd: "/repo/work",
		conversation_title: "Seeded replay bench",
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
function openFrame(sid) {
	return {
		session_id: sid,
		epoch: SNAPSHOT_EPOCH,
		seq: SNAPSHOT_SEQ - 1,
		type: "open",
		payload: {
			subscription_id: "sub-1",
			gap: false,
			watch_ttl_seconds: 45,
		},
	};
}
function snapshotFrame(sid) {
	return {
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
			history: {
				entries: ENTRIES,
				has_more: false,
				cursor_missing: false,
			},
			cold: false,
			cold_reason: null,
			attaching: false,
		},
	};
}

const STAGE_FIELDS = [
	"store",
	"taskEnd",
	"freeTask",
	"routed",
	"request",
	"snapshot",
	"content",
	"painted",
	"sendable",
	"replay",
	"flush",
];
function parseTraceLine(line) {
	const fields = {};
	for (const match of line.matchAll(/([A-Za-z0-9_]+)=([^\s]+)/g)) {
		fields[match[1]] = match[2];
	}
	return fields;
}
const num = (value) =>
	value === undefined || value === "-" || value === "?"
		? Number.NaN
		: Number(value);

let traceSeq = 0;
async function runOnce(variant, mod) {
	traceSeq += 1;
	const sid = `aabbcc${String(traceSeq).padStart(6, "0")}`;
	const { CanonicalTranscript, openTrace, useCanonicalSessionStream } = mod;
	const store = mod.useCanonicalSessionsStore;
	mod.__resetPaintCache?.();
	store.setState({ activeSessionId: null, drafts: {}, sessions: [] });

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const containerRef = { current: null };

	// Prewarm before the click: the buffered open + snapshot the seed reads.
	streamEvents = [
		{ sessionId: sid, json: JSON.stringify(openFrame(sid)) },
		{ sessionId: sid, json: JSON.stringify(snapshotFrame(sid)) },
	];
	streamSubscriptions = 0;
	streamDisposed = 0;
	mod.prewarmSessionStream(sid, {});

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

	const logs = [];
	const warn = console.warn;
	console.warn = (line) => logs.push(String(line));
	let clickCommitMs = 0;
	let microtaskMs = 0;
	let fields = {};
	let actEndMs = 0;
	let microEndMs = 0;
	let clickGeometry = [];
	let rowsFirstFrame = 0;
	let rowsSettled = 0;
	const countRows = () => container.querySelectorAll("[data-record-id]").length;
	try {
		const traceOrigin = performance.now();
		openTrace.begin(sid, "sidebar");
		const clickStart = performance.now();
		geometryReads = [];
		geometryPhase = "click";
		act(() => {
			root.render(h(Probe));
		});
		geometryPhase = "micro";
		clickCommitMs = performance.now() - clickStart;
		actEndMs = performance.now() - traceOrigin;
		// The adopt microtask replays the prewarm's buffered frames.
		const microStart = performance.now();
		for (let i = 0; i < 6; i += 1) await Promise.resolve();
		microtaskMs = performance.now() - microStart;
		microEndMs = performance.now() - traceOrigin;
		geometryPhase = "idle";
		clickGeometry = geometryReads.filter((read) => read.phase === "click");
		// Drain the posted task/next-frame work so the trace settles.
		for (let i = 0; i < 4; i += 1)
			await new Promise((resolve) => setImmediate(resolve));
		const firstFrame = rafQueue.splice(0);
		if (firstFrame.length > 0)
			await act(async () => {
				for (const entry of firstFrame) entry.callback(performance.now());
				// The DOM the first painted frame lays out: the frame's own rAF
				// callbacks have run and the posted task after its paint has not.
				rowsFirstFrame = countRows();
			});
		for (let round = 0; round < 3; round += 1) {
			await act(async () => {
				for (let i = 0; i < 2; i += 1)
					await new Promise((resolve) => setTimeout(resolve, 0));
			});
			if (rafQueue.length === 0) continue;
			const batch = rafQueue.splice(0);
			await act(async () => {
				for (const entry of batch) entry.callback(performance.now());
			});
		}
		for (let i = 0; i < 4; i += 1)
			await new Promise((resolve) => setImmediate(resolve));
		rowsSettled = countRows();
	} finally {
		openTrace.fail(sid, "left");
		const line = logs.find(
			(entry) =>
				entry.includes("[open-trace]") && entry.includes(`session=${sid}`),
		);
		if (line) fields = parseTraceLine(line);
		console.warn = warn;
		act(() => root.unmount());
		container.remove();
	}
	const postRoutedGeometry = clickGeometry.filter((read) =>
		/(^|<)(refresh|distanceFromTop)(<|$)/.test(read.stack),
	).length;
	const out = {
		variant,
		clickCommitMs,
		actEndMs,
		microEndMs,
		microtaskMs,
		clickGeometry: clickGeometry.length,
		postRoutedGeometry,
		rowsFirstFrame,
		rowsSettled,
	};
	for (const key of STAGE_FIELDS) out[key] = num(fields[key]);
	out.seed = fields.seed;
	out.subscriptions = streamSubscriptions;
	out.paint = fields.paint;
	out.paintRows = num(fields.paintRows);
	out.paintMounted = num(fields.paintMounted);
	out.paintFills = fields.paintFills;
	return out;
}

const median = (values) => {
	const clean = values.filter((value) => Number.isFinite(value));
	if (clean.length === 0) return Number.NaN;
	const sorted = [...clean].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};
const fmt = (value) => (Number.isFinite(value) ? value.toFixed(1) : "-");

const results = {};
for (const variant of VARIANTS) {
	const mod = await loadVariant(variant);
	results[variant] = [];
	for (let i = 0; i < ITERATIONS; i += 1)
		results[variant].push(await runOnce(variant, mod));
}
await stop();

console.log(
	`post-routed bench: ${ROWS} rows, seeded replay (prewarmed snapshot seed + covered replay), median of ${ITERATIONS}`,
);
for (const variant of VARIANTS) {
	const rows = results[variant];
	const m = (key) => median(rows.map((row) => row[key]));
	const clickCommit = m("clickCommitMs");
	const routed = m("routed");
	const replay = m("replay");
	const taskEnd = m("taskEnd");
	const painted = m("painted");
	const leg = (a, b) => median(rows.map((row) => row[b] - row[a]));
	console.log(
		`  ${variant.padEnd(4)}: click commit ${fmt(clickCommit)} ms | routed ${fmt(routed)} | post-routed click task ${fmt(leg("routed", "actEndMs"))} | routed->replay ${fmt(leg("routed", "replay"))} | replay->taskEnd ${fmt(leg("replay", "taskEnd"))} | taskEnd->painted ${fmt(leg("taskEnd", "painted"))} | click->painted ${fmt(painted)} | microtask ${fmt(m("microtaskMs"))} ms | click geometry reads ${rows[0].clickGeometry} (post-routed ${rows[0].postRoutedGeometry}) | first-frame rows ${rows[0].rowsFirstFrame} -> ${rows[0].rowsSettled} settled | paint=${rows[0].paint} paintRows=${rows[0].paint === "-" ? "-" : Math.round(m("paintRows"))} paintMounted=${rows[0].paint === "-" ? "-" : Math.round(m("paintMounted"))} paintFills=${rows[0].paintFills} | seed=${rows[0].seed} subs=${rows[0].subscriptions}`,
	);
}
bootstrapDOM.window.close();
