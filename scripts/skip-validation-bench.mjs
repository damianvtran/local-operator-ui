#!/usr/bin/env node
/**
 * BEFORE/AFTER FOR THE SEEDED SWITCH'S VALIDATION WINDOW (perf/skip-validation)
 * - a BENCH, not a live measurement.
 *
 * WHAT IT MEASURES. A traced conversation switch through the REAL click rule
 * (`openConversation`), the REAL store (`openSession`), the REAL session hook
 * and `CanonicalTranscript` mounted in jsdom, over a fake native stream that
 * buffers the prewarm's `open` + `snapshot` frames before the click (the
 * seeded-replay case #2871/#2888/#2893/#2897/#2898 measure). The mouse-down
 * fake runs the same fake stream for both variants; only the product sources
 * this slice may touch are swapped (`base` = origin/main, `head` = worktree).
 *
 * WHAT IT READS, FROM THE SHIPPED OPEN TRACE LINE (`open-trace.ts`):
 *   `sendable`  click -> the store accepts a send for the target (active, no
 *               draft, validation window closed)
 *   `painted`   click -> the first task after the rendering update that put the
 *               snapshot's rows on the DOM
 *   `routed`, `content`, `seed`, `seedReason` as labelled in open-trace.ts.
 *
 * THE CASES:
 *   seeded     the prewarm already holds this session's snapshot when the click
 *              commits. base: the window stays open until the pane's passive
 *              effect reports the (already seeded) live stream. head: the click's
 *              delivered-snapshot proof skips the window, so `sendable` lands in
 *              the commit. `painted` must be unchanged.
 *   unseeded   (negative control) the click's prewarm has NOT delivered its
 *              snapshot yet; the snapshot arrives 25 ms later. Neither variant may
 *              skip the window: `sendable` lands after the snapshot, and the trace
 *              prints `seed=0 seedReason=no-snapshot`.
 *
 * WHAT IT CANNOT MEASURE. jsdom has no style/layout/paint engine, so the real
 * browser's rendering work is outside the painted stamp's precision the same way
 * it is for the other seeded-replay benches; this rig isolates the JS half of
 * the click task and the work that follows it.
 *
 * Usage: node scripts/skip-validation-bench.mjs [--rows=N] [--iterations=N]
 *        [--variant=base,head]
 */
import { execFileSync } from "node:child_process";
import { unlink, writeFile } from "node:fs/promises";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build, stop } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h, useEffect } from "react";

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
/** The negative control's snapshot delay (ms): the window must stay open for it. */
const LATE_SNAPSHOT_MS = 25;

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
	"src/renderer/src/features/chat/open-conversation.ts",
	"src/renderer/src/shared/store/canonical-sessions-store.ts",
	"src/renderer/src/shared/hooks/prewarmed-snapshot-seed.ts",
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
 * The fake native stream: every `subscribe` replays the frames queued for its
 * session. Frames without `delayMs` are delivered SYNCHRONOUSLY inside
 * `subscribe` - the seeded-replay shape, where the prewarm already holds its
 * snapshot before the click. A delayed frame lands later on a timer (the
 * unseeded negative control, where the snapshot has not arrived at the commit).
 */
let streamEvents = [];
let streamSubscriptions = 0;
let streamTimers = [];
window.api = {
	desktop: {
		request: async () => ({ status: 200, body: { result: null } }),
		stream: {
			subscribe(args, onEvent) {
				streamSubscriptions += 1;
				for (const data of streamEvents) {
					if (args.sessionId !== data.sessionId) continue;
					const event = { kind: "data", data: data.json };
					if (!data.delayMs) {
						onEvent(event);
						continue;
					}
					const timer = setTimeout(() => onEvent(event), data.delayMs);
					streamTimers.push(timer);
				}
				return {
					dispose() {
						for (const timer of streamTimers) clearTimeout(timer);
						streamTimers = [];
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
				export { openConversation } from "./src/renderer/src/features/chat/open-conversation";
				export { reportStreamAnswer } from "./src/renderer/src/features/chat/session-validation";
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
		`./_skip-validation-${variant}-${process.pid}.mjs`,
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
async function runOnce(variant, mod, scenario) {
	traceSeq += 1;
	const sid = `aabbcc${String(traceSeq).padStart(6, "0")}`;
	const {
		CanonicalTranscript,
		openTrace,
		openConversation,
		reportStreamAnswer,
		useCanonicalSessionStream,
	} = mod;
	const store = mod.useCanonicalSessionsStore;
	mod.__resetPaintCache?.();
	store.setState({
		activeSessionId: null,
		activeDraftKey: null,
		drafts: {},
		sessions: [],
		validatingSessionId: null,
		sessionValidationReceipt: null,
		sessionsLoaded: false,
	});

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const containerRef = { current: null };

	streamEvents = [
		{ sessionId: sid, json: JSON.stringify(openFrame(sid)) },
		{
			sessionId: sid,
			json: JSON.stringify(snapshotFrame(sid)),
			...(scenario === "unseeded" ? { delayMs: LATE_SNAPSHOT_MS } : {}),
		},
	];
	streamSubscriptions = 0;
	streamTimers = [];
	if (scenario === "seeded") {
		// Hover prewarm that has already delivered its snapshot before the click.
		mod.prewarmSessionStream(sid, { slot: "hover" });
	}

	const Pane = () => {
		const view = useCanonicalSessionStream(sid, true, true, sid, {});
		/*
		 * chat-page's own validation report: the pane tells the store what its
		 * stream answered while the window is open (`chat-page.tsx`,
		 * `reportStreamAnswer`). Reproduced here verbatim because this rig mounts
		 * the hook + transcript, not the whole page.
		 */
		const windowOpen = store((state) => state.validatingSessionId === sid);
		useEffect(() => {
			if (!windowOpen) return;
			reportStreamAnswer(sid, undefined, {
				accessEnded: view.accessEnded,
				missing: view.missing,
				status: view.status,
				verifiedSessionId: view.verifiedSessionId,
			});
		}, [
			windowOpen,
			view.status,
			view.missing,
			view.accessEnded,
			view.verifiedSessionId,
		]);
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
	const App = () => {
		const active = store((state) => state.activeSessionId);
		const draft = store((state) => state.activeDraftKey);
		if (active !== sid || draft) return null;
		return h(Pane);
	};

	const logs = [];
	const warn = console.warn;
	console.warn = (line) => logs.push(String(line));
	let clickCommitMs = 0;
	let fields = {};
	try {
		act(() => {
			root.render(h(App));
		});
		const clickStart = performance.now();
		act(() => {
			void openConversation(() => {}, sid, "sidebar");
		});
		clickCommitMs = performance.now() - clickStart;
		// Drain the adopt microtask, posted tasks and animation frames so the
		// trace settles (`sendable`, `painted`) - including the delayed negative
		// control, whose snapshot lands on a timer after the click.
		if (scenario === "unseeded") {
			await act(async () => {
				await new Promise((resolve) =>
					setTimeout(resolve, LATE_SNAPSHOT_MS + 10),
				);
			});
		}
		for (let i = 0; i < 4; i += 1)
			await new Promise((resolve) => setImmediate(resolve));
		const firstFrame = rafQueue.splice(0);
		if (firstFrame.length > 0)
			await act(async () => {
				for (const entry of firstFrame) entry.callback(performance.now());
			});
		for (let round = 0; round < 4; round += 1) {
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
	const out = { variant, scenario, clickCommitMs };
	for (const key of STAGE_FIELDS) out[key] = num(fields[key]);
	out.seed = fields.seed;
	out.seedReason = fields.seedReason;
	out.outcome = fields.outcome;
	out.subscriptions = streamSubscriptions;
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
	results[variant] = {};
	for (const scenario of ["seeded", "unseeded"]) {
		results[variant][scenario] = [];
		for (let i = 0; i < ITERATIONS; i += 1)
			results[variant][scenario].push(await runOnce(variant, mod, scenario));
	}
}
await stop();

console.log(
	`skip-validation bench: ${ROWS} rows, seeded replay (prewarmed snapshot seed + covered replay), median of ${ITERATIONS}; unseeded control = snapshot ${LATE_SNAPSHOT_MS} ms after click`,
);
for (const variant of VARIANTS) {
	for (const scenario of ["seeded", "unseeded"]) {
		const rows = results[variant][scenario];
		const m = (key) => median(rows.map((row) => row[key]));
		const first = rows[0];
		console.log(
			`  ${variant.padEnd(4)} ${scenario.padEnd(8)}: click commit ${fmt(m("clickCommitMs"))} ms | sendable ${fmt(m("sendable"))} | painted ${fmt(m("painted"))} | routed ${fmt(m("routed"))} | content ${fmt(m("content"))} | seed=${first.seed ?? "-"} seedReason=${first.seedReason ?? "-"} outcome=${first.outcome ?? "-"} subs=${first.subscriptions}`,
		);
	}
}
bootstrapDOM.window.close();
