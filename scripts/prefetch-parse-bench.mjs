#!/usr/bin/env node
/**
 * BEFORE/AFTER FOR THE OFF-MAIN PREWARMED-SNAPSHOT PARSE
 * (perf/prefetch-parse) - a BENCH, not a live measurement.
 *
 * WHAT IT MEASURES. The click task's seed read for a prewarmed conversation:
 * `probePrewarmedSnapshot` + `parsePrewarmedSnapshotFrame` +
 * `tryBuildPrewarmedSnapshotSeed` on a realistic ~250 KB / ~500 KB snapshot,
 * bundled straight from this tree's sources. `base` swaps in origin/main's
 * `desktop-api.ts` and `prewarmed-snapshot-seed.ts`; `head` is this worktree.
 * In the head variant a fake Worker stands in for the Web Worker host: it
 * parses the posted frame off-turn and replies by structured clone, and the
 * bench waits for that reply BEFORE the click - exactly the calm-host timing
 * the live receipts show (`renderer_entry_ms` ~240 ms before `click_ms`).
 *
 * WHAT IT CANNOT MEASURE. jsdom/node has no style/layout/paint and no real
 * worker thread; this rig isolates the JS seed-read half of the click task.
 *
 * Usage: node scripts/prefetch-parse-bench.mjs [--iterations=N]
 *        [--variant=base,head] [--kb=250,500]
 */
import { execFileSync } from "node:child_process";
import { unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { build, stop } from "esbuild";

const ARGS = process.argv.slice(2);
const flag = (name, fallback) => {
	const hit = ARGS.find((arg) => arg.startsWith(`--${name}=`));
	return hit ? Number(hit.slice(name.length + 3)) : fallback;
};
const ITERATIONS = flag("iterations", 15);
const VARIANTS = (
	ARGS.find((arg) => arg.startsWith("--variant="))?.slice(10) ?? "base,head"
).split(",");
const KB_SIZES = (
	ARGS.find((arg) => arg.startsWith("--kb="))?.slice(5) ?? "250,500"
)
	.split(",")
	.map(Number);

const SESSION = "aabbccddeeff";
const DESKTOP_API_RE = /local-operator\/desktop-api\.ts$/;
const SEED_RE = /prewarmed-snapshot-seed\.ts$/;
const QUERY_HOOKS =
	/^@shared\/hooks\/use-optional-query-client$|^@tanstack\/react-query$/;
const ANY_HOOK = /.*/;
const CATALOGUE_JSON_RE = /catalogues\/.*\.json$/;
const ANY_RE = /.*/;

const ALIASES = {
	"@shared": "./src/renderer/src/shared",
	"@shared/i18n": "./src/i18n",
	"@features": "./src/renderer/src/features",
};
const DEFINE = { "import.meta.env": "{}", "import.meta.env.DEV": "false" };

function baseSource(path) {
	return execFileSync("git", ["show", `origin/main:${path}`], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
}

async function loadVariant(variant) {
	const baseDesktopApi =
		variant === "base"
			? baseSource("src/renderer/src/shared/api/local-operator/desktop-api.ts")
			: null;
	const baseSeed =
		variant === "base"
			? baseSource("src/renderer/src/shared/hooks/prewarmed-snapshot-seed.ts")
			: null;
	const resetExport =
		variant === "head"
			? 'export { __resetSnapshotPreparseForTests } from "./src/renderer/src/shared/api/local-operator/snapshot-preparse";\n'
			: "";
	const bundle = await build({
		stdin: {
			contents: `
			export { prewarmSessionStream, discardPrewarmedStream } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities";
			export { peekPrewarmedSnapshot, probePrewarmedSnapshot } from "./src/renderer/src/shared/api/local-operator/stream-prewarm-seam";
			export { parsePrewarmedSnapshotFrame, tryBuildPrewarmedSnapshotSeed } from "./src/renderer/src/shared/hooks/prewarmed-snapshot-seed";
			export { EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
			${resetExport}
		`,
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		alias: ALIASES,
		define: DEFINE,
		loader: { ".png": "dataurl", ".svg": "dataurl" },
		plugins: [
			{
				name: "base-sources",
				setup(builder) {
					if (baseDesktopApi !== null)
						builder.onLoad({ filter: DESKTOP_API_RE }, (args) => ({
							contents: baseDesktopApi,
							loader: "ts",
							resolveDir: dirname(args.path),
						}));
					if (baseSeed !== null)
						builder.onLoad({ filter: SEED_RE }, (args) => ({
							contents: baseSeed,
							loader: "ts",
							resolveDir: dirname(args.path),
						}));
				},
			},
			{
				name: "capture-capabilities-query",
				setup(builder) {
					builder.onResolve({ filter: QUERY_HOOKS }, ({ path }) => ({
						path,
						namespace: "hook",
					}));
					builder.onLoad({ filter: ANY_HOOK, namespace: "hook" }, () => ({
						contents: `
							export const useOptionalQueryClient = () => ({ client: window.queryClient, provided: true });
							export const useQuery = options => options;
						`,
					}));
				},
			},
			{
				name: "catalogue-stub",
				setup(builder) {
					builder.onResolve({ filter: CATALOGUE_JSON_RE }, () => ({
						path: "catalogue",
						namespace: "catalogue-stub",
					}));
					builder.onLoad(
						{ filter: ANY_RE, namespace: "catalogue-stub" },
						() => ({
							contents: "export default {};",
							loader: "js",
						}),
					);
				},
			},
		],
	});
	const path = new URL(
		`./.prefetch-parse-${variant}-${process.pid}.mjs`,
		import.meta.url,
	);
	await writeFile(path, bundle.outputFiles[0].text);
	const mod = await import(path.href);
	await unlink(path);
	return mod;
}

class FakeWorker {
	constructor(url, options) {
		this.url = String(url);
		this.options = options;
		this.onmessage = null;
		this.onerror = null;
		this.onmessageerror = null;
		FakeWorker.instances.push(this);
	}
	postMessage(message) {
		// A real worker parses off the main thread and replies on a later task;
		// the reply's structured clone is deserialized when it lands.
		setImmediate(() => {
			let reply;
			try {
				reply = {
					id: message.id,
					ok: true,
					frame: structuredClone(JSON.parse(message.raw)),
				};
			} catch {
				reply = { id: message.id, ok: false };
			}
			this.onmessage?.({ data: reply });
		});
	}
	terminate() {}
}
FakeWorker.instances = [];

function installWorker() {
	FakeWorker.instances = [];
	globalThis.Worker = FakeWorker;
}

function uninstallWorker() {
	globalThis.Worker = undefined;
}

function snapshotFrame(seq, minBytes) {
	const entries = [];
	let bytes = 0;
	let i = 0;
	while (bytes < minBytes) {
		const text = `Entry ${seq}-${i}: ${"the report's paragraphs describe invoices 1042, 1088, 1103 and 1177, with the largest slip on 1103 and a 3-11 day range. ".repeat(3)}`;
		const entry = {
			id: `e-${seq}-${i}`,
			type: "message",
			ts: 1_700_000_000_000 + i,
			payload: { id: `m-${seq}-${i}`, role: "assistant", content: text },
		};
		entries.push(entry);
		bytes += JSON.stringify(entry).length;
		i += 1;
	}
	const frontend = {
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
	};
	return {
		session_id: SESSION,
		epoch: "bridge-1",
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
			history: { entries, has_more: false, cursor_missing: false },
			cold: false,
			cold_reason: null,
			attaching: false,
		},
	};
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};
const fmt = (v) => `${v.toFixed(2)} ms`;

async function measure(variant, mod, kb) {
	mod.recordStreamCapabilityFlags?.(null);
	const samples = [];
	for (let i = 0; i < ITERATIONS; i += 1) {
		// Fresh content per iteration: the seed-parse cache is keyed by the exact
		// string, so a repeated string would measure the cache, not the parse.
		const raw = JSON.stringify(
			snapshotFrame(12 + kb * 100 + i, Math.round(kb * 1024)),
		);
		uninstallWorker();
		if (variant === "head") {
			mod.__resetSnapshotPreparseForTests?.();
			installWorker();
		}
		const captured = [];
		globalThis.window = {
			api: {
				desktop: {
					stream: {
						subscribe(_args, onEvent) {
							captured.push(onEvent);
							return { dispose() {} };
						},
					},
				},
			},
		};
		// A prewarm opened ahead of the click buffers `open` + `snapshot`.
		mod.prewarmSessionStream(SESSION, { slot: "click" });
		const handler = captured[0];
		handler({ kind: "data", data: JSON.stringify(openFrame(12)) });
		handler({ kind: "data", data: raw });
		if (variant === "head") {
			// Let the worker's structured-clone reply land - the prewarm waits
			// between the snapshot's arrival and the click.
			for (let round = 0; round < 3; round += 1)
				await new Promise((resolve) => setImmediate(resolve));
		}
		const t0 = performance.now();
		const probe = mod.probePrewarmedSnapshot(SESSION);
		const t1 = performance.now();
		if (!probe.ok) throw new Error(`probe refused: ${probe.reason}`);
		const frame = mod.parsePrewarmedSnapshotFrame(SESSION, probe.peek.data);
		const t2 = performance.now();
		if (frame === null) throw new Error("seed parse returned null");
		const built = mod.tryBuildPrewarmedSnapshotSeed({
			sessionId: SESSION,
			frame,
			projection: "raw",
			baseTranscript: mod.EMPTY_TRANSCRIPT,
			peerSource: false,
		});
		const t3 = performance.now();
		if ("refusal" in built) throw new Error(`seed refused: ${built.refusal}`);
		samples.push({
			probe: t1 - t0,
			parse: t2 - t1,
			build: t3 - t2,
			total: t3 - t0,
		});
		mod.discardPrewarmedStream(SESSION);
	}
	uninstallWorker();
	return {
		kbytes: Math.round(
			JSON.stringify(snapshotFrame(12 + kb * 100, Math.round(kb * 1024)))
				.length / 1024,
		),
		probe: median(samples.map((s) => s.probe)),
		parse: median(samples.map((s) => s.parse)),
		build: median(samples.map((s) => s.build)),
		total: median(samples.map((s) => s.total)),
	};
}

function openFrame(seq) {
	return {
		session_id: SESSION,
		epoch: "bridge-1",
		seq,
		type: "open",
		payload: {
			subscription_id: `sub-${seq}`,
			gap: false,
			watch_ttl_seconds: 45,
		},
	};
}

const results = {};
for (const variant of VARIANTS) {
	const mod = await loadVariant(variant);
	results[variant] = {};
	for (const kb of KB_SIZES)
		results[variant][kb] = await measure(variant, mod, kb);
}
await stop();

console.log(
	`prefetch-parse bench (jsdom/node; NOT live) - click-task seed read, median of ${ITERATIONS}`,
);
for (const kb of KB_SIZES) {
	const base = results.base?.[kb];
	const head = results.head?.[kb];
	const kbytes = (head ?? base)?.kbytes;
	console.log(`  ~${kbytes} KB snapshot`);
	for (const variant of VARIANTS) {
		const r = results[variant][kb];
		console.log(
			`    ${variant.padEnd(4)}: probe ${fmt(r.probe)} | parse ${fmt(r.parse)} | build ${fmt(r.build)} | seed read total ${fmt(r.total)}`,
		);
	}
	if (base && head) {
		console.log(
			`    delta: seed read total ${fmt(base.total)} -> ${fmt(head.total)} (-${(((base.total - head.total) / base.total) * 100).toFixed(0)}%)`,
		);
	}
}
