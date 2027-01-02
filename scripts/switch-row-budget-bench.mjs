#!/usr/bin/env node
/**
 * BEFORE/AFTER FOR THE SEEDED-SWITCH FIRST-COMMIT ROW BUDGET
 * (perf/switch-row-budget).
 *
 * WHAT IT MEASURES. The shipped `CanonicalTranscript` mounted in jsdom through
 * React on a 200-row cached transcript under a TRACED SWITCH whose snapshot is
 * already in hand (the prewarmed replay case: `deferred-transcript-mount`
 * mounts the real pane in the click commit). `base` swaps in origin/main's
 * `canonical-transcript.tsx`; `head` is this worktree.
 *
 * READS: `clickCommitMs` (wall time of the synchronous React commit), `taskEnd`
 * from the open-trace line (`openTrace.begin` posts the message that stamps it
 * when the click task ends), the DOM row count right after the click commit, and
 * the row count after each animation frame is flushed (the deferred append).
 *
 * WHAT IT CANNOT MEASURE: jsdom has no style/layout/paint engine, so the
 * browser's own rendering work is not observable here; this rig isolates the JS
 * half of the click task.
 *
 * Usage: node scripts/switch-row-budget-bench.mjs [--rows=N] [--iterations=N] [--variant=base,head]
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
const TRANSCRIPT_SOURCE_RE = /canonical-transcript\.tsx$/;
const TASK_END_RE = /taskEnd=(\d+|-)/;
const ROWS = flag("rows", 200);
const ITERATIONS = flag("iterations", 3);
const VARIANTS = (
	ARGS.find((arg) => arg.startsWith("--variant="))?.slice(10) ?? "base,head"
).split(",");
const SHAPE =
	ARGS.find((arg) => arg.startsWith("--shape="))?.slice(8) ?? "one-run";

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

/*
 * The 28 MB of translated catalogues under `src/i18n/catalogues/` are not what
 * this bench exercises; stub them so bundling stays fast, as
 * `scripts/deferred-pane-mount.test.mjs` does.
 */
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
		plugins: [
			...(variant === "base"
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
				: []),
			catalogueStub,
		],
	});
	const path = new URL(
		`./_switch-row-budget-${variant}-${process.pid}.mjs`,
		import.meta.url,
	);
	await writeFile(path, bundle.outputFiles[0].text);
	const mod = await import(path.href);
	await unlink(path);
	return mod;
}

const SID = "switch-row-bench";
const TS = 1_760_000_000_000;
/*
 * A cached paint is the tail of a REAL conversation: the 200 newest rows share
 * a few turns, and the oldest rows of the cache start mid-turn. `one-run`
 * (the worst case the align snap mounts whole: one settled turn with one user
 * row opening it) is the shape that pulls the 200-row snap into one commit.
 */
const makeRows = (count) => {
	const rows = [];
	if (SHAPE === "alternating") {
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
	}
	rows.push({
		kind: "user",
		id: "user:0",
		ts: TS,
		text: "Question 0: which invoices were late last month, and by how many days?",
		images: [],
	});
	for (let i = 1; i < count; i += 1) {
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
	conversation_title: "Switch row bench",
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
	let rowsAfterClick = 0;
	let rowsFinal = 0;
	try {
		// THE CLICK: the trace begins in the click handler, then the store write
		// re-keys the panel and the seeded replay's snapshot is already in hand
		// (`frontend` published by the prewarm seed at the mount's first render).
		openTrace.begin(sid, "sidebar");
		const clickStart = performance.now();
		act(() => {
			root.render(
				element({ frontend: { ...snapshotFrontend, session_id: sid } }),
			);
		});
		clickCommitMs = performance.now() - clickStart;
		rowsAfterClick = container.querySelectorAll("[data-record-id]").length;
		for (let i = 0; i < 4; i += 1)
			await new Promise((resolve) => setImmediate(resolve));
		openTrace.fail(sid, "left");
		const line = logs.find((entry) => entry.includes(`session=${sid}`));
		if (line) {
			const field = TASK_END_RE.exec(line);
			if (field && field[1] !== "-") taskEndMs = Number(field[1]);
		}
		// The frame's rAF callbacks and the posted append task that follows its
		// paint (the bench runs them to the settled DOM; the test pins the boundary).
		const firstFrame = rafQueue.splice(0);
		if (firstFrame.length > 0)
			await act(async () => {
				for (const entry of firstFrame) entry.callback(performance.now());
			});
		for (let round = 0; round < 6; round += 1) {
			await act(async () => {
				for (let i = 0; i < 3; i += 1)
					await new Promise((resolve) => setTimeout(resolve, 0));
			});
			if (rafQueue.length === 0) continue;
			const batch = rafQueue.splice(0);
			await act(async () => {
				for (const entry of batch) entry.callback(performance.now());
			});
		}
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
		rowsAfterClick,
		rowsFinal,
	};
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};

const results = {};
for (const variant of VARIANTS) {
	const mod = await loadVariant(variant);
	results[variant] = [];
	for (let i = 0; i < ITERATIONS; i += 1)
		results[variant].push(
			await runOnce(variant, mod.CanonicalTranscript, mod.openTrace),
		);
}
await stop();

const summarize = (rows) => ({
	clickCommit: median(rows.map((r) => r.clickCommitMs)),
	taskEnd: median(rows.map((r) => r.taskEndMs ?? Number.NaN)),
	rowsAfterClick: rows[0].rowsAfterClick,
	rowsFinal: rows[0].rowsFinal,
});
const fmt = (value) => (Number.isFinite(value) ? value.toFixed(1) : "-");
console.log(
	`switch-row-budget bench: ${ROWS} rows (${SHAPE}), median of ${ITERATIONS}`,
);
for (const variant of VARIANTS) {
	const r = summarize(results[variant]);
	console.log(
		`  ${variant.padEnd(4)}: click commit ${fmt(r.clickCommit)} ms | taskEnd ${fmt(r.taskEnd)} ms | rows in click DOM ${r.rowsAfterClick} -> ${r.rowsFinal} settled`,
	);
}
bootstrapDOM.window.close();
