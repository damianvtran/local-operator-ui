#!/usr/bin/env node
/**
 * BEFORE/AFTER FOR THE DEFERRED TRANSCRIPT MOUNT (perf/deferred-pane-mount).
 *
 * WHAT IT MEASURES. The shipped `CanonicalTranscript` mounted in jsdom through
 * React, on a 200-row seeded transcript (a cached-paint switch), under the two
 * implementations: `base` (origin/main, where the click commit mounts the pane
 * and its rows) and `head` (the deferred mount, where the click commit paints
 * the lightweight placeholder and the real transcript mounts when the snapshot
 * folds).
 *
 * THE CLICK TASK IS READ FROM #2870's OWN `taskEnd` MARK, not from a stopwatch
 * around the render: `openTrace.begin` posts the `nextTask` message that stamps
 * `taskEnd` when the click's task ends, so the line's `taskEnd=` is exactly the
 * click handler + store write + React render/commit + layout effects the trace
 * reports - the window the snapshot IPC had to wait behind (architect job
 * 2c7355d0a83d). The wall time of the synchronous commit is printed beside it.
 *
 * WHAT IT CANNOT MEASURE: jsdom has no style/layout/paint engine, so
 * `taskEnd..freeTask` - the frame's browser rendering work - is not observable
 * here and is reported `-`. The live receipt that motivated the change measured
 * the renderer main thread busy 87-141 ms after the click on 0.85.6. This rig
 * isolates the JS half the click task owned.
 *
 * Usage: node scripts/deferred-pane-mount-bench.mjs [--rows=N] [--iterations=N]
 */
import { execFileSync } from "node:child_process";
import { unlink, writeFile } from "node:fs/promises";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";

const ARGS = process.argv.slice(2);
const flag = (name, fallback) => {
	const hit = ARGS.find((arg) => arg.startsWith(`--${name}=`));
	return hit ? Number(hit.slice(name.length + 3)) : fallback;
};
const TRANSCRIPT_SOURCE_RE = /canonical-transcript\.tsx$/;
const TASK_END_RE = /taskEnd=(\d+|-)/;
const ROWS = flag("rows", 200);
const ITERATIONS = flag("iterations", 3);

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
const { createRoot } = await import("react-dom/client");
const queryClient = new QueryClient({
	defaultOptions: { queries: { retry: false, gcTime: 0 } },
});

const baseSource = execFileSync(
	"git",
	[
		"show",
		"origin/main:src/renderer/src/features/chat/canonical/canonical-transcript.tsx",
	],
	{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);

async function loadVariant(variant) {
	const bundle = await build({
		stdin: {
			contents:
				'export { CanonicalTranscript } from "./src/renderer/src/features/chat/canonical/canonical-transcript";\n' +
				'export { openTrace } from "./src/renderer/src/features/chat/open-trace";',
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
		plugins:
			variant === "base"
				? [
						{
							name: "base-transcript",
							setup(builder) {
								builder.onLoad({ filter: TRANSCRIPT_SOURCE_RE }, () => ({
									contents: baseSource,
									loader: "tsx",
								}));
							},
						},
					]
				: [],
	});
	const path = new URL(
		`./_deferred-bench-${variant}-${process.pid}.mjs`,
		import.meta.url,
	);
	await writeFile(path, bundle.outputFiles[0].text);
	const mod = await import(path.href);
	await unlink(path);
	return mod;
}

const SID = "deferred-bench";
const TS = 1_760_000_000_000;
const makeRows = (count) => {
	const rows = [];
	for (let i = 0; i < count; i += 1) {
		if (i % 2 === 0)
			rows.push({
				kind: "user",
				id: `user:${i}`,
				ts: TS + i,
				text: `Question ${i}: which invoices were late last month, and by how many days?`,
				images: [],
			});
		else
			rows.push({
				kind: "assistant",
				id: `answer:${i}`,
				ts: TS + i,
				text: `Answer ${i}: invoices 1042, 1088, 1103 and 1177 were late by 3 to 11 days, with the largest slip on 1103.`,
				streaming: false,
				stopReason: null,
				error: false,
			});
	}
	return rows;
};
const transcriptOf = (records) => ({
	records,
	index: new Map(records.map((record, position) => [record.id, position])),
	generation: 1,
	viewEpoch: 0,
	oldestId: records[0]?.id ?? null,
	oldestTs: records[0]?.ts ?? 0,
	hasMore: false,
	argsByCall: new Map(),
});
const snapshotFrontend = {
	session_id: SID,
	epoch: "owner-epoch",
	sequence: 4,
	state_version: 1,
	live_cursor: "",
	conversation_title: "Deferred bench",
	conversation_title_user_set: false,
	conversation_title_forked: false,
	goal: "",
	active_agent: "",
	active_team: "",
	selected_model: null,
	effective_model: null,
	streaming: false,
	generation: 1,
	pending_gate: null,
	history_cursor: "",
	live_events: [],
	live_tool_started_at: {},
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
};

const baseTranscript = transcriptOf(makeRows(ROWS));
let traceToken = 0;

async function runOnce(variant, CanonicalTranscript, openTrace) {
	traceToken += 1;
	const sid = `${SID}-${variant}-${traceToken}`;
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const containerRef = { current: null };
	const element = (props) =>
		h(
			QueryClientProvider,
			{ client: queryClient },
			h(CanonicalTranscript, {
				frontend: props.frontend ?? null,
				transcript: props.transcript ?? baseTranscript,
				restoredScroll: props.restoredScroll ?? null,
				conversationId: sid,
				pagingSessionId: sid,
				gate: null,
				waiting: false,
				loadingOlder: false,
				onLoadOlder: async () => false,
				containerRef,
				isSmallView: false,
				status: props.status ?? "live",
				failure: null,
				awaitingHydration: props.awaitingHydration ?? false,
				hydrationProven: true,
				onReconnect: () => {},
			}),
		);
	const logs = [];
	const warn = console.warn;
	console.warn = (line) => logs.push(String(line));
	let clickCommitMs = 0;
	let taskEndMs = null;
	let snapshotCommitMs = 0;
	let rowsAfterClick = 0;
	let rowsFinal = 0;
	try {
		// THE CLICK: the trace begins in the click handler, then the store write
		// re-keys the panel and React commits the switch in the same task.
		openTrace.begin(sid, "sidebar");
		const clickStart = performance.now();
		act(() => {
			root.render(element({ frontend: null }));
		});
		clickCommitMs = performance.now() - clickStart;
		rowsAfterClick = container.querySelectorAll("[data-record-id]").length;
		// Let the posted message run: that is when #2870's `taskEnd` stamps.
		for (let i = 0; i < 4; i += 1)
			await new Promise((resolve) => setImmediate(resolve));
		openTrace.fail(sid, "left");
		const line = logs.find((entry) => entry.includes(`session=${sid}`));
		if (line) {
			const field = TASK_END_RE.exec(line);
			if (field && field[1] !== "-") taskEndMs = Number(field[1]);
		}
		// THE SNAPSHOT FOLD: the hook publishes `frontend` and retires the paint
		// claims in this same render. The live receipt puts this 33-79 ms after
		// the click; the bench folds it in a fresh task after the click frame.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const snapStart = performance.now();
		act(() => {
			root.render(
				element({
					frontend: { ...snapshotFrontend, session_id: sid },
					restoredScroll: null,
				}),
			);
		});
		snapshotCommitMs = performance.now() - snapStart;
		rowsFinal = container.querySelectorAll("[data-record-id]").length;
	} finally {
		console.warn = warn;
		act(() => root.unmount());
		container.remove();
	}
	return {
		variant,
		clickCommitMs,
		taskEndMs,
		snapshotCommitMs,
		rowsAfterClick,
		rowsFinal,
	};
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};

const results = { base: [], head: [] };
for (const variant of ["base", "head"]) {
	const mod = await loadVariant(variant);
	for (let i = 0; i < ITERATIONS; i += 1)
		results[variant].push(
			await runOnce(variant, mod.CanonicalTranscript, mod.openTrace),
		);
}

const summarize = (rows) => ({
	clickCommit: median(rows.map((r) => r.clickCommitMs)),
	taskEnd: median(rows.map((r) => r.taskEndMs ?? Number.NaN)),
	snapshotCommit: median(rows.map((r) => r.snapshotCommitMs)),
	rowsAfterClick: rows[0].rowsAfterClick,
	rowsFinal: rows[0].rowsFinal,
});
const base = summarize(results.base);
const head = summarize(results.head);
const fmt = (value) => (Number.isFinite(value) ? value.toFixed(1) : "-");
console.log(`deferred-pane-mount bench: ${ROWS} rows, median of ${ITERATIONS}`);
console.log(
	`  base (origin/main): click commit ${fmt(base.clickCommit)} ms | taskEnd ${fmt(base.taskEnd)} ms | snapshot commit ${fmt(base.snapshotCommit)} ms | rows in click DOM ${base.rowsAfterClick} -> ${base.rowsFinal}`,
);
console.log(
	`  head (deferred):    click commit ${fmt(head.clickCommit)} ms | taskEnd ${fmt(head.taskEnd)} ms | snapshot commit ${fmt(head.snapshotCommit)} ms | rows in click DOM ${head.rowsAfterClick} -> ${head.rowsFinal}`,
);
bootstrapDOM.window.close();
