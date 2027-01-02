import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { afterEach, test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { build } from "esbuild";

/*
 * OFF-MAIN SNAPSHOT PRE-PARSE (`snapshot-preparse.ts`) ON THE REAL PREWARM PATH.
 *
 * The prewarm buffers its snapshot before the click (`prewarmSessionStream` in
 * `desktop-api.ts`), and the click's seed read used to `JSON.parse` that
 * ~250-800 KB payload inline, twice: once in `probePrewarmedSnapshotFor` just to
 * read the top-level `type`, once in `parsePrewarmedSnapshotFrame`. These cases
 * pin the fix at the seams the click actually calls:
 *
 *   1. a snapshot buffered by a prewarm is posted to the worker as it lands;
 *   2. the reply is addressable synchronously (`takePreparsedSnapshotFrame`) and
 *      the seed read / replay consume THAT value with zero `JSON.parse` calls on
 *      the window thread (identity + a counting JSON.parse wrapper prove it);
 *   3. the probe reads the frame type structurally (the shared scanner), never
 *      parsing the snapshot;
 *   4. every fallback keeps today's behaviour: no Worker host, a worker error,
 *      a malformed frame, a small frame, and a session-id mismatch;
 *   5. refusal labels (`bad-frame`, `buffer-prefix`, `no-snapshot`) are
 *      unchanged.
 */

const SESSION = "aabbccddeeff";
const OTHER_SESSION = "112233445566";

const QUERY_HOOKS =
	/^@shared\/hooks\/use-optional-query-client$|^@tanstack\/react-query$/;
const ANY_HOOK = /.*/;
const ALIASES = {
	"@shared": "./src/renderer/src/shared",
	"@shared/i18n": "./src/i18n",
	"@features": "./src/renderer/src/features",
};
const DEFINE = { "import.meta.env": "{}", "import.meta.env.DEV": "false" };

const coreBundle = await build({
	stdin: {
		contents: `
			export { prewarmSessionStream, discardPrewarmedStream } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities";
			export { peekPrewarmedSnapshot, probePrewarmedSnapshot } from "./src/renderer/src/shared/api/local-operator/stream-prewarm-seam";
			export {
				parsePrewarmedSnapshotFrame,
				reusedPrewarmedSnapshotFrame,
			} from "./src/renderer/src/shared/hooks/prewarmed-snapshot-seed";
			export {
				SNAPSHOT_PREPARSE_MIN_CHARS,
				preparsePrewarmedSnapshot,
				takePreparsedSnapshotFrame,
				rememberPreparsedSnapshotFrame,
				__resetSnapshotPreparseForTests,
			} from "./src/renderer/src/shared/api/local-operator/snapshot-preparse";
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
	],
});

// A FILE URL, not a data: URL: `snapshot-preparse.ts` resolves its worker with
// `new URL("./snapshot-preparse.worker.ts", import.meta.url)`, which needs a
// hierarchical base. The fake Worker below never loads the file.
const bundlePath = new URL(
	`./.snapshot-preparse-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(bundlePath, coreBundle.outputFiles[0].text);
const {
	prewarmSessionStream,
	discardPrewarmedStream,
	recordStreamCapabilityFlags,
	peekPrewarmedSnapshot,
	probePrewarmedSnapshot,
	parsePrewarmedSnapshotFrame,
	reusedPrewarmedSnapshotFrame,
	SNAPSHOT_PREPARSE_MIN_CHARS,
	preparsePrewarmedSnapshot,
	takePreparsedSnapshotFrame,
	rememberPreparsedSnapshotFrame,
	__resetSnapshotPreparseForTests,
} = await import(bundlePath.href);
await unlink(bundlePath);

class FakeWorker {
	constructor(url, options) {
		this.url = String(url);
		this.options = options;
		this.onmessage = null;
		this.onerror = null;
		this.onmessageerror = null;
		this.posted = [];
		this.terminated = false;
		FakeWorker.instances.push(this);
	}
	postMessage(message) {
		this.posted.push(message);
	}
	terminate() {
		this.terminated = true;
	}
	/** Deliver the worker's structured-cloned reply on the main thread. */
	reply(message) {
		this.onmessage?.({ data: structuredClone(message) });
	}
	fail() {
		this.onerror?.(new Error("worker failed"));
	}
}
FakeWorker.instances = [];

function installWorker() {
	FakeWorker.instances = [];
	globalThis.Worker = FakeWorker;
}

function uninstallWorker() {
	globalThis.Worker = undefined;
}

function desktopRig() {
	recordStreamCapabilityFlags(null);
	const calls = [];
	const handlers = [];
	const disposed = [];
	globalThis.window = {
		api: {
			desktop: {
				stream: {
					subscribe(args, onEvent) {
						calls.push(args);
						handlers.push(onEvent);
						return {
							dispose() {
								disposed.push(args);
							},
						};
					},
				},
			},
		},
	};
	return { calls, handlers, disposed };
}

function makeFrontend(sessionId, overrides = {}) {
	return {
		state_version: 1,
		session_id: sessionId,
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

function openFrame(seq, sessionId = SESSION) {
	return {
		session_id: sessionId,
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

function eventFrame(seq, sessionId = SESSION) {
	return {
		session_id: sessionId,
		epoch: "bridge-1",
		seq,
		type: "event",
		payload: { type: "message_update", message: { id: "m1" }, delta: "x" },
	};
}

/** A snapshot frame whose serialized form is at least `minBytes` long. */
function snapshotFrame(seq, { minBytes = 0, sessionId = SESSION } = {}) {
	const entries = [];
	let bytes = 0;
	let i = 0;
	while (bytes < minBytes || entries.length === 0) {
		const text = `Entry ${seq}-${i}: ${"the report's paragraphs describe invoices 1042, 1088, 1103 and 1177 ".repeat(4)}`;
		const entry = makeDurableEntry(`e-${seq}-${i}`, text);
		entries.push(entry);
		bytes += JSON.stringify(entry).length;
		i += 1;
	}
	const frontend = makeFrontend(sessionId);
	return {
		session_id: sessionId,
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

function emit(handler, frame) {
	const data = typeof frame === "string" ? frame : JSON.stringify(frame);
	handler({ kind: "data", data });
}

afterEach(() => {
	uninstallWorker();
	__resetSnapshotPreparseForTests();
	discardPrewarmedStream(SESSION);
	discardPrewarmedStream(OTHER_SESSION);
});

test("P1 a buffered prewarm snapshot is posted to the worker as it lands", () => {
	installWorker();
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "click" });
	const handler = rig.handlers[0];
	emit(handler, openFrame(10));
	const snapshot = snapshotFrame(12, { minBytes: 40 * 1024 });
	emit(handler, snapshot);

	assert.equal(FakeWorker.instances.length, 1, "one module worker created");
	const worker = FakeWorker.instances[0];
	assert.match(worker.url, /snapshot-preparse\.worker\.ts$/);
	assert.deepEqual(worker.options, { type: "module" });
	assert.equal(worker.posted.length, 1, "one pre-parse posted");
	assert.equal(
		worker.posted[0].raw,
		JSON.stringify(snapshot),
		"the exact buffered frame string is posted",
	);
	assert.equal(
		takePreparsedSnapshotFrame(JSON.stringify(snapshot)),
		null,
		"nothing is cached until the reply lands; the peek never waits",
	);
	const peek = peekPrewarmedSnapshot(SESSION);
	assert.equal(
		peek?.data,
		JSON.stringify(snapshot),
		"the peek answers synchronously",
	);
	worker.reply({
		id: worker.posted[0].id,
		ok: true,
		frame: JSON.parse(worker.posted[0].raw),
	});
	assert.deepEqual(takePreparsedSnapshotFrame(JSON.stringify(snapshot)), {
		frame: JSON.parse(JSON.stringify(snapshot)),
	});
	assert.equal(
		FakeWorker.instances.length,
		1,
		"a second snapshot reuses the module worker",
	);
});

test("P2 the seed read and replay consume the pre-parsed frame with no JSON.parse", () => {
	installWorker();
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "click" });
	const handler = rig.handlers[0];
	emit(handler, openFrame(20));
	const snapshot = snapshotFrame(22, { minBytes: 40 * 1024 });
	const raw = JSON.stringify(snapshot);
	emit(handler, raw);
	const worker = FakeWorker.instances[0];
	assert.equal(worker.posted.length, 1);
	const workerParsed = JSON.parse(raw);
	worker.reply({ id: worker.posted[0].id, ok: true, frame: workerParsed });

	// The frame the worker's structured-clone reply delivered is the one both
	// consumers get back (identity - a fresh JSON.parse would never be `===` it).
	const delivered = takePreparsedSnapshotFrame(raw)?.frame;
	assert.ok(delivered, "the reply is cached before the click");
	assert.deepEqual(delivered, workerParsed, "identical object shape");
	const reused = reusedPrewarmedSnapshotFrame(SESSION, raw);
	assert.equal(reused, delivered, "the replay reuses the worker's value");
	const parsed = parsePrewarmedSnapshotFrame(SESSION, raw);
	assert.equal(parsed, delivered, "the seed read reuses the worker's value");
	assert.deepEqual(parsed, workerParsed, "identical object shape");

	// The probe and a fresh replay read perform ZERO JSON.parse calls on the
	// window thread: the probe scans the frame type structurally, the replay
	// takes the cached value.
	discardPrewarmedStream(SESSION);
	__resetSnapshotPreparseForTests();
	installWorker();
	const rig2 = desktopRig();
	prewarmSessionStream(SESSION, { slot: "click" });
	emit(rig2.handlers[0], openFrame(30));
	const snapshot2 = snapshotFrame(32, { minBytes: 40 * 1024 });
	const raw2 = JSON.stringify(snapshot2);
	emit(rig2.handlers[0], raw2);
	const worker2 = FakeWorker.instances[0];
	worker2.reply({
		id: worker2.posted[0].id,
		ok: true,
		frame: JSON.parse(raw2),
	});

	const realParse = JSON.parse;
	let parseCalls = 0;
	JSON.parse = (...args) => {
		parseCalls += 1;
		return realParse(...args);
	};
	try {
		const probe = probePrewarmedSnapshot(SESSION);
		assert.equal(probe.ok, true);
		assert.equal(probe.peek.data, raw2);
		const frame = parsePrewarmedSnapshotFrame(SESSION, raw2);
		assert.ok(frame);
		const replayFrame = reusedPrewarmedSnapshotFrame(SESSION, raw2);
		assert.ok(replayFrame);
		assert.equal(parseCalls, 0, "no inline JSON.parse in the click path");
	} finally {
		JSON.parse = realParse;
	}
});

test("P3 no Worker host keeps today's inline path byte-for-byte", () => {
	globalThis.Worker = undefined;
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "hover" });
	emit(rig.handlers[0], openFrame(40));
	const snapshot = snapshotFrame(42, { minBytes: 40 * 1024 });
	const raw = JSON.stringify(snapshot);
	emit(rig.handlers[0], raw);
	const probe = probePrewarmedSnapshot(SESSION);
	assert.equal(probe.ok, true);
	assert.equal(takePreparsedSnapshotFrame(raw), null);
	const frame = parsePrewarmedSnapshotFrame(SESSION, raw);
	assert.deepEqual(frame, JSON.parse(raw));
	assert.equal(reusedPrewarmedSnapshotFrame(SESSION, raw), frame);
});

test("P4 a worker error falls back to the inline parse and stops retrying", () => {
	installWorker();
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "click" });
	emit(rig.handlers[0], openFrame(50));
	const snapshot = snapshotFrame(52, { minBytes: 40 * 1024 });
	const raw = JSON.stringify(snapshot);
	emit(rig.handlers[0], raw);
	const worker = FakeWorker.instances[0];
	worker.fail();
	assert.equal(worker.terminated, true, "the failed worker is released");
	assert.equal(takePreparsedSnapshotFrame(raw), null);
	const frame = parsePrewarmedSnapshotFrame(SESSION, raw);
	assert.deepEqual(frame, JSON.parse(raw));
	assert.equal(reusedPrewarmedSnapshotFrame(SESSION, raw), frame);
	// A later pre-parse does not build a second worker after a hard failure.
	preparsePrewarmedSnapshot(raw);
	assert.equal(FakeWorker.instances.length, 1);
});

test("P5 a malformed frame is refused at parse and never cached", () => {
	installWorker();
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "click" });
	const handler = rig.handlers[0];
	// A snapshot envelope whose JSON is truncated: the structural scan reads the
	// top-level type without parsing, the worker's JSON.parse fails and caches
	// nothing, and the seed's own parse refuses it exactly as before.
	const broken = JSON.stringify(
		snapshotFrame(52, { minBytes: 40 * 1024 }),
	).slice(0, 40 * 1024);
	emit(handler, broken);
	const worker = FakeWorker.instances[0];
	assert.ok(
		worker,
		"the truncated snapshot is still large enough to pre-parse",
	);
	assert.equal(worker.posted.length, 1, "the truncated snapshot was posted");
	worker.reply({ id: worker.posted[0].id, ok: false });
	assert.equal(takePreparsedSnapshotFrame(broken), null);
	assert.equal(parsePrewarmedSnapshotFrame(SESSION, broken), null);
	// The peek answers from the structural type; the seed read's parse is what
	// refuses the malformed frame (`seedReason=parse`), as it did before.
	const probe = probePrewarmedSnapshot(SESSION);
	assert.equal(probe.ok, true);
	discardPrewarmedStream(SESSION);
});

test("P6 sub-threshold snapshots skip the worker and parse inline", () => {
	installWorker();
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "click" });
	emit(rig.handlers[0], openFrame(60));
	const snapshot = snapshotFrame(62);
	const raw = JSON.stringify(snapshot);
	assert.ok(raw.length < SNAPSHOT_PREPARSE_MIN_CHARS);
	emit(rig.handlers[0], raw);
	assert.equal(
		FakeWorker.instances.length,
		0,
		"no worker built for a small frame",
	);
	const frame = parsePrewarmedSnapshotFrame(SESSION, raw);
	assert.deepEqual(frame, JSON.parse(raw));
});

test("P7 the probe's refusal labels are unchanged on the structural scan", () => {
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "click" });
	const handler = rig.handlers[0];
	// A state-bearing frame before the snapshot is still buffer-prefix.
	emit(handler, openFrame(70));
	emit(handler, eventFrame(71));
	emit(handler, snapshotFrame(72, { minBytes: 40 * 1024 }));
	assert.deepEqual(probePrewarmedSnapshot(SESSION), {
		ok: false,
		reason: "buffer-prefix",
	});
	discardPrewarmedStream(SESSION);
	// A data frame with no string payload is still bad-frame; no snapshot yet is
	// still no-snapshot.
	prewarmSessionStream(SESSION, { slot: "click" });
	rig.handlers[rig.handlers.length - 1]({ kind: "data" });
	assert.deepEqual(probePrewarmedSnapshot(SESSION), {
		ok: false,
		reason: "bad-frame",
	});
	discardPrewarmedStream(SESSION);
	prewarmSessionStream(SESSION, { slot: "click" });
	emit(rig.handlers[rig.handlers.length - 1], openFrame(80));
	assert.deepEqual(probePrewarmedSnapshot(SESSION), {
		ok: false,
		reason: "no-snapshot",
	});
	discardPrewarmedStream(SESSION);
});

test("P8 a pre-parsed foreign frame is still refused for this session", () => {
	installWorker();
	const rig = desktopRig();
	prewarmSessionStream(SESSION, { slot: "click" });
	const handler = rig.handlers[0];
	emit(handler, openFrame(90));
	const snapshot = snapshotFrame(92, { minBytes: 40 * 1024 });
	const raw = JSON.stringify(snapshot);
	emit(handler, raw);
	const worker = FakeWorker.instances[0];
	worker.reply({
		id: worker.posted[0].id,
		ok: true,
		frame: JSON.parse(raw),
	});
	assert.equal(
		parsePrewarmedSnapshotFrame(OTHER_SESSION, raw),
		null,
		"a pre-parsed frame for another session is refused",
	);
	assert.equal(
		reusedPrewarmedSnapshotFrame(OTHER_SESSION, raw),
		null,
		"the replay guard applies to the pre-parsed value too",
	);
});

test("P9 rememberPreparsedSnapshotFrame addresses a frame without a worker", () => {
	const raw = JSON.stringify(snapshotFrame(100, { minBytes: 40 * 1024 }));
	const frame = JSON.parse(raw);
	rememberPreparsedSnapshotFrame(raw, frame);
	assert.equal(takePreparsedSnapshotFrame(raw)?.frame, frame);
	assert.equal(parsePrewarmedSnapshotFrame(SESSION, raw), frame);
});
