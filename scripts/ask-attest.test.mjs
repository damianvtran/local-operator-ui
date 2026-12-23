import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/*
 * AN ORDINARY SEND COUNTS AS THE OPERATOR'S ANSWER - main's half
 * (`src/main/ask-attest.ts`, with the shared gate and dialler in
 * `src/main/app-attest.ts`; core `asks/app_attest.py`).
 *
 * Why it matters (incident a-73d3): the operator picked "Yes, delete ...", pressed
 * the ordinary Send, and the answer landed `unverified`, so the dangerous-delete
 * guard refused it as consent. Two promises are guarded here, and the second one
 * matters more:
 *
 *  1. A plain `sessions.answer` a person just sent is attested, silently, with
 *     exactly the content that is then forwarded. Nothing else is: not without a
 *     real recent press main saw, not from another window or document, not under
 *     DevTools/CDP/a dev build, never a secret.
 *  2. Attestation NEVER GATES. Whatever goes wrong, the renderer's own body is
 *     forwarded exactly once, within the bound.
 *
 * Every send goes through the REAL `desktop-request` handler and the real attester.
 * The frame is checked over a REAL AF_UNIX socket against core's `ask_attest`
 * contract (core pins the same wire in `tests/unit/asks/test_ask_attest_contract.py`).
 * What this cannot show: core accepting the app's signature, which needs a signed build.
 */

const bundle = await build({
	stdin: {
		contents: `
			export * from "./src/main/ask-attest";
			export * from "./src/main/app-attest";
			export { pairingProvenanceRefusal } from "./src/main/mesh-pairing-attest";
			export { registerDesktopIPC } from "./src/main/desktop-ipc";
			export { engageSessionThroughStream } from "./src/main/backend/session-engage";
			export { ASK_ATTEST_BOUND_MS, desktopRequestSchema, desktopRequestTimeoutMs } from "./src/shared/desktop-contract";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	plugins: [
		{
			name: "electron-fixture",
			setup(builder) {
				builder.onResolve({ filter: /^electron$/ }, () => ({
					path: "electron",
					namespace: "fixture",
				}));
				builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
					contents: `
						export const ipcMain = { handle: (name, handler) => globalThis.__handlers.set(name, handler) };
						export const shell = { openExternal: async () => {} };
					`,
					loader: "js",
				}));
			},
		},
	],
});
const bundleDir = mkdtempSync(join(tmpdir(), "ask-attest-bundle-"));
const bundlePath = join(bundleDir, "bundle.mjs");
process.once("exit", () => {
	try {
		rmSync(bundleDir, { recursive: true, force: true });
	} catch {
		/* An exit path must not mask the failure it is running past. */
	}
});
await writeFile(bundlePath, bundle.outputFiles[0].text);
globalThis.__handlers = new Map();
let shipped;
try {
	shipped = await import(pathToFileURL(bundlePath).href);
} finally {
	rmSync(bundleDir, { recursive: true, force: true });
}
const {
	ASK_ATTEST_BOUND_MS,
	ASK_ENGAGE_BEAT_MS,
	ASK_INPUT_WINDOW_MS,
	AskListenerWarmer,
	RecentUserInput,
	askAttestFrame,
	askAttestSocketPath,
	askForwardRequest,
	askImageDigests,
	askSessionLabel,
	attestProvenanceRefusal,
	desktopRequestSchema,
	desktopRequestTimeoutMs,
	dialAttest,
	engageSessionThroughStream,
	freezeAskAnswer,
	pairingProvenanceRefusal,
	registerDesktopIPC,
	sendAnswerWithProof,
	sheetText,
} = shipped;

/*
 * AF_UNIX paths cap at 104 bytes on macOS. The scratch dir is the operator's
 * convention for rigs; CI has none, and a long one falls back to /tmp.
 */
const scratchBase = process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir();
let scratch = mkdtempSync(join(scratchBase, "a"));
if (`${scratch}/run/attest/0123456789ab.sock`.length >= 100) {
	rmSync(scratch, { recursive: true, force: true });
	scratch = mkdtempSync("/tmp/a");
}
after(() => rmSync(scratch, { recursive: true, force: true }));

const SID = "0123456789ab";
const ASK = "a-3f9c";
const NOW_MS = 1_763_500_000_000;

/** The facts of a launch a person is driving: the gate's one passing case. */
const person = () => ({
	platform: "darwin",
	packaged: true,
	argv: ["/Applications/Local Operator.app/Contents/MacOS/Local Operator"],
	env: { HOME: "/Users/someone" },
	windowMode: "normal",
	window: {
		visible: true,
		minimized: false,
		focused: true,
		devToolsOpened: false,
		debuggerAttached: false,
	},
});

const win = (over) => ({ window: { ...person().window, ...over } });

/** Every gate refusal: [name, fact patch, expected reason]. */
const refusals = [
	["dev build", { packaged: false }, "not_packaged"],
	["not macOS", { platform: "linux" }, "not_macos"],
	[
		"CDP port",
		{ argv: ["app", "--remote-debugging-port=9222"] },
		"remote_debugging",
	],
	[
		"CDP pipe",
		{ argv: ["app", "--remote-debugging-pipe"] },
		"remote_debugging",
	],
	["inspect", { argv: ["app", "--inspect=0"] }, "remote_debugging"],
	["inspect-brk", { argv: ["app", "--inspect-brk"] }, "remote_debugging"],
	["--lo-* rig switch", { argv: ["app", "--lo-driver"] }, "dev_flag"],
	["agent launch flag", { argv: ["app", "--user-data-dir=/x"] }, "dev_flag"],
	[
		"dev driver env",
		{ env: { LOCAL_OPERATOR_UI_DEV_DRIVER: "1" } },
		"dev_flag",
	],
	[
		"smoke test env",
		{ env: { LOCAL_OPERATOR_UI_SMOKE_TEST: "1" } },
		"dev_flag",
	],
	["headless mode", { windowMode: "headless" }, "window_mode"],
	["inactive mode", { windowMode: "inactive" }, "window_mode"],
	["no admitted window", { window: null }, "no_window"],
	["debugger attached", win({ debuggerAttached: true }), "debugger_attached"],
	["devtools open", win({ devToolsOpened: true }), "devtools_open"],
	["hidden", win({ visible: false }), "window_not_visible"],
	["minimised", win({ minimized: true }), "window_not_visible"],
	["unfocused", win({ focused: false }), "window_not_focused"],
];

const DELETE_IT = "Yes, delete ~/.local-operator/old-root.key";

/** One open ask as `GET /v1/desktop/asks` lists it: a-73d3's shape. */
const askRow = (over = {}) => ({
	ask_id: ASK,
	session_id: SID,
	status: "open",
	delivered: false,
	expires_at: NOW_MS + 600_000,
	questions: [
		{
			id: "q1",
			question: "The old root key is unused. Delete it?",
			options: [{ label: DELETE_IT }, { label: "No, keep it" }],
		},
		{ id: "q2", question: "Anything else?" },
		{ id: "pw", question: "Paste the token", secret: true },
	],
	...over,
});

const listed = (...asks) => ({ status: 200, body: { result: { asks } } });

/** The body the card's plain Send posts (`answerQueuedAsk`), byte for byte. */
const plainSend = (extra = {}) => ({
	op: "sessions.answer",
	sessionId: SID,
	askId: ASK,
	answers: { q1: [DELETE_IT] },
	...extra,
});

const mainDocument = (over = {}) => ({
	webContentsId: 7,
	processId: 41,
	frameToken: "frame-token-a",
	generation: 0,
	...over,
});

/** The main window's webContents, as far as `RecentUserInput` listens to it. */
function inputs() {
	const clock = { ms: 0 };
	const contents = new EventEmitter();
	const recent = new RecentUserInput(() => clock.ms);
	recent.watch(contents);
	return {
		clock,
		contents,
		recent,
		click: () => {
			contents.emit("before-mouse-event", {}, { type: "mouseDown" });
			contents.emit("before-mouse-event", {}, { type: "mouseUp" });
		},
		key: (key, over = {}) =>
			contents.emit(
				"before-input-event",
				{},
				{ type: "keyDown", key, isAutoRepeat: false, ...over },
			),
	};
}

/**
 * The app as `index.ts` wires it: the real IPC handler, whose answers go through the
 * real attester. `press: false` leaves out the click that precedes every real Send.
 * `order` records dials and forwards as they happen.
 */
function app({ press = true, receipt = true, ...overrides } = {}) {
	const input = inputs();
	if (press) input.click();
	const order = [];
	const dials = [];
	const forwarded = [];
	const logs = [];
	const reads = { asks: 0, activation: 0 };
	const engaged = [];
	const host = {
		ensureListener: async (sessionId) => {
			engaged.push(sessionId);
			return false;
		},
		facts: person,
		document: () => mainDocument(),
		recentInput: () => input.recent.has(input.contents),
		userActivation: async () => {
			reads.activation += 1;
			return true;
		},
		readAsks: async () => {
			reads.asks += 1;
			return listed(askRow());
		},
		configDir: () => scratch,
		nowMs: () => NOW_MS,
		log: (line) => logs.push(line),
		attest: async (path, frame) => {
			order.push("attest");
			dials.push({ path, frame });
			return null;
		},
		...overrides,
	};
	globalThis.__handlers = new Map();
	const owner = {
		isDestroyed: () => false,
		webContents: { mainFrame: { url: "file:///app/index.html" } },
	};
	owner.webContents.mainFrame.top = owner.webContents.mainFrame;
	registerDesktopIPC(
		() => owner,
		"file:///app/index.html",
		async (body, signal) => {
			order.push("forward");
			forwarded.push(structuredClone(body));
			if (overrides.forward) return overrides.forward(body, signal);
			return {
				status: 200,
				body: { result: { detail: "answered", consent_bearing: receipt } },
			};
		},
		...Array(12).fill(undefined),
		(_event, answer, forward) => sendAnswerWithProof(answer, host, forward),
	);
	const event = {
		sender: owner.webContents,
		senderFrame: owner.webContents.mainFrame,
	};
	const handler = globalThis.__handlers.get("desktop-request");
	return {
		send: (body, abortId) => handler(event, body, abortId),
		input,
		order,
		dials,
		forwarded,
		logs,
		reads,
		engaged,
	};
}

/** Promise 2: nothing attested, and the renderer's own body went out exactly once. */
async function assertSentPlain(rig, label, body = plainSend()) {
	const response = await rig.send(body);
	assert.equal(response.status, 200, label);
	assert.deepEqual(rig.dials, [], `${label}: nothing attested`);
	assert.deepEqual(
		rig.forwarded,
		[body],
		`${label}: forwarded once, unchanged`,
	);
	assert.deepEqual(rig.engaged, [], `${label}: no runtime started to find out`);
}

/* --------------------------------------------------------------- the frame */

const FRAME_KEYS = [
	"act",
	"answers",
	"ask_id",
	"images",
	"op",
	"reason",
	"session_id",
];

test("revise: true attests act revise", () => {
	const frozen = freezeAskAnswer(plainSend({ revise: true }));
	assert.equal(askAttestFrame(frozen).act, "revise");
	assert.deepEqual(askForwardRequest(frozen), plainSend({ revise: true }));
	assert.equal(
		JSON.stringify(askForwardRequest(freezeAskAnswer(plainSend()))),
		JSON.stringify(plainSend()),
		"a first answer carries no `revise` key at all",
	);
});

test("image digests are sha256 of the DECODED bytes, bound to question and type, sorted", () => {
	const png = Buffer.from("\x89PNG\r\n\x1a\n contract-test pixels", "latin1");
	const gif = Buffer.from("GIF89a pixels", "latin1");
	const images = askImageDigests([
		{
			question_id: "q2",
			mime_type: "image/png",
			data_b64: png.toString("base64"),
		},
		{
			question_id: "q1",
			mime_type: "image/gif",
			data_b64: gif.toString("base64"),
		},
	]);
	const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
	assert.deepEqual(images, [
		{ question_id: "q1", mime_type: "image/gif", sha256: sha(gif) },
		{ question_id: "q2", mime_type: "image/png", sha256: sha(png) },
	]);
	// The easy mistake, a digest over the base64 TEXT, is not what is sent.
	assert.notEqual(images[1].sha256, sha(Buffer.from(png.toString("base64"))));
	const frame = askAttestFrame(freezeAskAnswer(plainSend()), [
		{
			question_id: "q2",
			mime_type: "image/png",
			data_b64: png.toString("base64"),
		},
	]);
	assert.deepEqual(frame.images, [images[1]]);
});

test("the socket is <config>/run/attest/<session_id>.sock", () => {
	assert.equal(
		askAttestSocketPath("/x/.local-operator", SID),
		`/x/.local-operator/run/attest/${SID}.sock`,
	);
});

test("M1: image data in the URL-safe alphabet is refused, not digested differently from core", () => {
	for (const data_b64 of ["ab-_", "abcd-efg", "abc_"])
		assert.throws(
			() =>
				askImageDigests([
					{ question_id: "q1", mime_type: "image/png", data_b64 },
				]),
			RangeError,
		);
	assert.equal(
		askImageDigests([
			{ question_id: "q1", mime_type: "image/png", data_b64: "ab+/" },
		]).length,
		1,
	);
});

/* ------------------------------------------------------- the real socket */

/**
 * A listener speaking core's protocol (`AttestService._on_connection`): greet,
 * then one reply per frame line. `greeting`/`reply` shape the verdicts.
 */
async function listener({
	greeting = { ok: true },
	reply = { ok: true },
} = {}) {
	const dir = join(scratch, "run", "attest");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${SID}.sock`);
	rmSync(path, { force: true });
	const frames = [];
	const server = createServer((socket) => {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.write(`${JSON.stringify(greeting)}\n`);
		if (!greeting.ok) return socket.end();
		socket.on("data", (chunk) => {
			buffer += chunk;
			let at = buffer.indexOf("\n");
			while (at >= 0) {
				frames.push(buffer.slice(0, at));
				buffer = buffer.slice(at + 1);
				socket.write(`${JSON.stringify(reply)}\n`);
				at = buffer.indexOf("\n");
			}
		});
	});
	await new Promise((resolve) => server.listen(path, resolve));
	return {
		path,
		frames,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				rmSync(path, { force: true });
			}),
	};
}

test("a-73d3: a plain Send after a real click is attested over the socket, then forwarded once, same content", async () => {
	const live = await listener();
	try {
		const rig = app({ attest: undefined });
		const response = await rig.send(plainSend());
		assert.equal(response.status, 200);
		assert.equal(response.body.result.consent_bearing, true);
		assert.equal(live.frames.length, 1, "attested once");
		const frame = JSON.parse(live.frames[0]);
		assert.deepEqual(Object.keys(frame).sort(), FRAME_KEYS);
		assert.deepEqual(frame, {
			op: "ask_attest",
			session_id: SID,
			ask_id: ASK,
			act: "respond",
			answers: { q1: [DELETE_IT] },
			images: [],
			reason: null,
		});
		assert.deepEqual(rig.forwarded, [plainSend()], "forwarded once, unchanged");
		assert.deepEqual(rig.forwarded[0].answers, frame.answers);
		assert.deepEqual(rig.logs, [], "a counted answer logs nothing");
	} finally {
		await live.close();
	}
});

test("the attestation lands before the forward, and Enter or Space counts like a click", async () => {
	for (const key of ["Enter", " "]) {
		const rig = app({ press: false });
		rig.input.key(key);
		await rig.send(plainSend());
		assert.deepEqual(rig.order, ["attest", "forward"], JSON.stringify(key));
	}
});

test("Submit all: one click attests every answer in the batch, each forwarded once", async () => {
	const ids = ["a-0001", "a-0002", "a-0003"];
	const rig = app({
		readAsks: async () => listed(...ids.map((id) => askRow({ ask_id: id }))),
	});
	for (const askId of ids) {
		rig.input.clock.ms += 1_000;
		await rig.send(plainSend({ askId }));
	}
	assert.deepEqual(
		rig.dials.map((dial) => dial.frame.ask_id),
		ids,
	);
	assert.deepEqual(
		rig.forwarded.map((body) => body.askId),
		ids,
	);
});

test("Update answer: a change to a proven answer is attested as a revise; to an unproven one it just goes", async () => {
	const revise = plainSend({ revise: true });
	const row = (surface) => async () =>
		listed(askRow({ status: "answered", answered_by: { surface } }));
	const proven = app({ readAsks: row("desktop") });
	await proven.send(revise);
	assert.equal(proven.dials[0].frame.act, "revise");
	assert.deepEqual(proven.forwarded, [revise]);
	await assertSentPlain(
		app({ readAsks: row("unverified") }),
		"core keeps the weakest surface",
		revise,
	);
});

/* ------------------------------------------- a parked runtime (a-f372) */

test("a parked session: the real engage brings the listener up 1.07 s later and the answer is attested", async () => {
	rmSync(join(scratch, "run", "attest", `${SID}.sock`), { force: true });
	const started = performance.now();
	let live = null;
	const up = new Promise((resolve) =>
		setTimeout(async () => {
			live = await listener();
			resolve();
		}, 1_070),
	);
	let unsubscribed = 0;
	const rig = app({
		attest: undefined,
		// `index.ts`'s own engage, at its own beat, against doubles for serve.
		ensureListener: async (sessionId, signal) =>
			(
				await engageSessionThroughStream({
					sessionId,
					beatMs: ASK_ENGAGE_BEAT_MS,
					subscribe: (_id, emit) => {
						emit({
							kind: "data",
							data: JSON.stringify({
								type: "open",
								payload: { subscription_id: "sub-1" },
							}),
						});
						return { streamId: "stream-1" };
					},
					unsubscribe: () => {
						unsubscribed += 1;
					},
					watch: async () => ({ status: 200, body: {} }),
					warm: async () => ({ status: 200, body: {} }),
					hasRuntime: async () => signal.aborted || live !== null,
					sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
					now: () => Date.now(),
				})
			).engaged,
	});
	try {
		await rig.send(plainSend());
		const took = performance.now() - started;
		assert.equal(live?.frames.length, 1, "attested by the late listener");
		assert.deepEqual(rig.forwarded, [plainSend()]);
		assert.ok(took < ASK_ATTEST_BOUND_MS, `inside the bound, took ${took} ms`);
		assert.equal(unsubscribed, 1, "the engage's stream is closed");
	} finally {
		await up;
		await live.close();
	}
});

test("no listener: a session that cannot be started, or no way to start one, sends at once", async () => {
	rmSync(join(scratch, "run", "attest", `${SID}.sock`), { force: true });
	for (const ensureListener of [
		undefined,
		async () => false,
		async () => {
			throw new Error("engage failed");
		},
	]) {
		const rig = app({ attest: undefined, ensureListener, receipt: false });
		await assertSentPlain(rig, String(ensureListener));
		assert.equal(rig.logs.length, 1);
	}
});

/* ------------------------------------------------------------- never gates */

test("whatever hangs, the answer goes out once within the bound and nothing is attested afterwards", async () => {
	const never = () => new Promise(() => {});
	const quietPath = join(scratch, "quiet.sock");
	const quiet = createServer(() => {});
	await new Promise((resolve) => quiet.listen(quietPath, resolve));
	let wake = null;
	const hangs = {
		"asks.list": { readAsks: never },
		"page activation": { userActivation: never },
		"runtime start": {
			attest: async () => "listener_unavailable",
			ensureListener: never,
		},
		"runtime that comes up too late": {
			ensureListener: () =>
				new Promise((resolve) => {
					wake = () => resolve(true);
				}),
			attest: undefined,
		},
		"a listener that never answers": {
			attest: (_path, frame, options) => dialAttest(quietPath, frame, options),
		},
	};
	try {
		for (const [name, overrides] of Object.entries(hangs)) {
			const rig = app({ boundMs: 120, ...overrides });
			const started = performance.now();
			const response = await rig.send(plainSend());
			const took = performance.now() - started;
			assert.equal(response.status, 200, name);
			assert.deepEqual(rig.forwarded, [plainSend()], name);
			assert.ok(took < 1_000, `${name}: took ${took} ms`);
		}
		// The late runtime: its listener appears after the answer has gone.
		const live = await listener();
		try {
			wake();
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(live.frames.length, 0, "no attestation after the forward");
		} finally {
			await live.close();
		}
	} finally {
		quiet.close();
	}
});

test("a refused, failed or throwing attempt still forwards once, and the log says why without the words", async () => {
	const boom = async () => {
		throw new Error("boom");
	};
	const cases = [
		[{ attest: async () => "listener_refused" }, "listener_refused"],
		[{ attest: async () => "frame_refused" }, "frame_refused"],
		[{ attest: async () => "timeout" }, "timeout"],
		[{ attest: boom }, "error"],
		[{ readAsks: boom }, "error"],
		[{ readAsks: async () => ({ status: 503, body: {} }) }, "ask_read_failed"],
		[{ readAsks: async () => listed() }, "ask_closed"],
		[
			{
				facts: () => {
					throw new Error("boom");
				},
			},
			"error",
		],
	];
	for (const [overrides, reason] of cases) {
		const rig = app({ receipt: false, ...overrides });
		await rig.send(plainSend());
		assert.deepEqual(rig.forwarded, [plainSend()], reason);
		assert.equal(rig.logs.length, 1, reason);
		assert.ok(rig.logs[0].includes(`(${reason})`), rig.logs[0]);
		assert.ok(rig.logs[0].includes(ASK) && rig.logs[0].includes(SID));
		assert.doesNotMatch(rig.logs[0], /delete|root\.key/i, "never the words");
	}
	// Attested, but the runtime did not honour it: that is worth a line too.
	const rig = app({ receipt: false });
	await rig.send(plainSend());
	assert.match(rig.logs[0], /attested, but the runtime stamped it unverified/);
});

test("the forward's own refusal or failure reaches the card as it always did, and is not retried", async () => {
	const busy = { status: 409, body: { detail: { code: "runtime_busy" } } };
	const refused = app({ forward: async () => busy });
	assert.deepEqual(await refused.send(plainSend()), busy);
	assert.equal(refused.forwarded.length, 1);
	const failed = app({
		forward: async () => {
			throw new Error("offline");
		},
	});
	await assert.rejects(failed.send(plainSend()), /offline/);
	assert.equal(failed.forwarded.length, 1);
});

test("a send the renderer gave up on is forwarded with its abort already raised", async () => {
	const signals = [];
	let release;
	const rig = app({
		readAsks: () =>
			new Promise((resolve) => {
				release = () => resolve(listed(askRow()));
			}),
		forward: async (_body, signal) => {
			signals.push(signal.aborted);
			return { status: 200, body: {} };
		},
	});
	// The same abort id twice is how the handler cancels the first request.
	const first = rig.send(plainSend(), "abort-1");
	const releaseFirst = release;
	const second = rig.send(plainSend(), "abort-1");
	releaseFirst();
	await first;
	release();
	await second;
	assert.deepEqual(signals, [true, false]);
});

test("the renderer waits out main's bound as well as the transport's", () => {
	assert.equal(
		desktopRequestTimeoutMs(plainSend()) -
			desktopRequestTimeoutMs({ op: "asks.list" }),
		ASK_ATTEST_BOUND_MS,
	);
});

/* ------------------------------------------------ what is never attested */

test("no press, a stale press, or something that is not a press: sent plain", async () => {
	await assertSentPlain(app({ press: false }), "no press at all");
	const edge = app();
	edge.input.clock.ms = ASK_INPUT_WINDOW_MS;
	await edge.send(plainSend());
	assert.equal(edge.dials.length, 1, "still theirs at the edge of the window");
	const stale = app();
	stale.input.clock.ms = ASK_INPUT_WINDOW_MS + 1;
	await assertSentPlain(stale, "stale press");
	assert.equal(stale.reads.asks, 0, "and nothing was read for it");
	const others = app({ press: false });
	others.input.contents.emit("before-mouse-event", {}, { type: "mouseMove" });
	others.input.contents.emit("before-mouse-event", {}, { type: "mouseWheel" });
	others.input.key("a");
	others.input.key("Enter", { isAutoRepeat: true });
	others.input.key("Enter", { type: "keyUp" });
	await assertSentPlain(others, "moves, typing, a held Enter");
	const navigated = app();
	navigated.input.contents.emit("did-navigate");
	await assertSentPlain(navigated, "the press belonged to the previous page");
});

test("every gate refusal (DevTools, unfocused, dev build, CDP, another window...) sends plain and reads nothing", async () => {
	for (const [name, patch] of refusals) {
		const rig = app({ facts: () => ({ ...person(), ...patch }) });
		await assertSentPlain(rig, name);
		assert.deepEqual(rig.reads, { asks: 0, activation: 0 }, name);
	}
});

test("a wrong sender, a page without activation, or a document that changed: sent plain", async () => {
	await assertSentPlain(app({ document: () => null }), "not the main window");
	await assertSentPlain(
		app({ userActivation: async () => false }),
		"the page reports no activation",
	);
	for (const change of [{ generation: 1 }, { frameToken: "b" }, null]) {
		let reads = 0;
		await assertSentPlain(
			app({
				document: () =>
					reads++ === 0
						? mainDocument()
						: change === null
							? null
							: mainDocument(change),
			}),
			`document changed: ${JSON.stringify(change)}`,
		);
	}
	let asked = 0;
	await assertSentPlain(
		app({
			facts: () =>
				asked++ === 0 ? person() : { ...person(), ...win({ focused: false }) },
		}),
		"the window lost focus before the dial",
	);
});

test("an answer holding a secret is never attested, and its value is never logged", async () => {
	const body = plainSend({
		answers: { q1: [DELETE_IT], pw: ["hunter2-value"] },
	});
	const rig = app({ receipt: false });
	await assertSentPlain(rig, "secret", body);
	assert.match(rig.logs[0], /\(secret_answer\)/);
	assert.doesNotMatch(rig.logs[0], /hunter2/);
});

test("decline, dismiss, gate answers and other ops are not touched at all", async () => {
	const base = { op: "sessions.answer", sessionId: SID };
	for (const body of [
		{ ...base, askId: ASK, decline: true },
		{ ...base, askId: ASK, dismiss: true, reason: "moot" },
		{ ...base, epoch: "epoch-1", requestId: "request-1", value: "yes" },
		{ op: "asks.list" },
	]) {
		assert.equal(desktopRequestSchema.safeParse(body).success, true);
		const rig = app();
		await assertSentPlain(rig, JSON.stringify(body), body);
		assert.deepEqual(rig.reads, { asks: 0, activation: 0 });
	}
	// A body the contract refuses still reaches the transport, which refuses it.
	await assertSentPlain(app(), "malformed", plainSend({ decline: true }));
});

/* ------------------------------------------------ warming the listener */

test("a listener with an open ask is warmed once per runtime, one at a time, with no frame sent", async () => {
	const live = await listener();
	try {
		assert.equal(await dialAttest(live.path, null), null);
		assert.deepEqual(live.frames, [], "the warm-up attests nothing");
	} finally {
		await live.close();
	}
	const sockets = { s1: "inode-1", s2: "inode-2" };
	const warmed = [];
	let running = 0;
	const warmer = new AskListenerWarmer(
		(id) => sockets[id] ?? null,
		async (id) => {
			running += 1;
			assert.equal(running, 1, "one at a time");
			await new Promise((resolve) => setTimeout(resolve, 5));
			running -= 1;
			warmed.push(id);
			if (id === "s1") throw new Error("a failed warm-up is nobody's problem");
		},
	);
	const row = (session_id, status = "open") => ({ session_id, status });
	const asks = [
		row("s1"),
		row("s1"),
		row("parked"),
		row("s2"),
		row("s2", "answered"),
		null,
	];
	await Promise.all([warmer.observe(asks), warmer.observe(asks)]);
	assert.deepEqual(warmed, ["s1", "s2"]);
	await warmer.observe(asks);
	await warmer.observe(undefined);
	assert.deepEqual(warmed, ["s1", "s2"], "not again for the same runtimes");
	sockets.s2 = "inode-3";
	await warmer.observe(asks);
	assert.deepEqual(warmed, ["s1", "s2", "s2"], "a restarted runtime is new");
});

/* ------------------------------------------------- shared with other callers */

test("the ask gate is the pairing gate: one shared rule set, no drift", () => {
	for (const [name, patch] of refusals)
		assert.equal(
			attestProvenanceRefusal({ ...person(), ...patch }),
			pairingProvenanceRefusal({ ...person(), ...patch }),
			name,
		);
	assert.equal(attestProvenanceRefusal(person()), null);
});

test("the dialler fails closed on garbage and on a silent listener", async () => {
	const path = join(scratch, "g.sock");
	const server = createServer((socket) => socket.write("not json\n"));
	await new Promise((resolve) => server.listen(path, resolve));
	try {
		assert.equal(await dialAttest(path, {}), "listener_refused");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
	const quiet = join(scratch, "q.sock");
	const silent = createServer(() => {});
	await new Promise((resolve) => silent.listen(quiet, resolve));
	try {
		assert.equal(await dialAttest(quiet, {}, { timeoutMs: 50 }), "timeout");
	} finally {
		silent.close();
	}
});

test("agent- and person-written text is one flat line: no fake answer line, no bidi", () => {
	assert.equal(
		sheetText("Delete ~/Photos?\n→ No\n\nThen: tidy?"),
		"Delete ~/Photos? → No Then: tidy?",
	);
	assert.equal(
		sheetText("abc\u202Eevil\u200B\u2066x\u2069 \u2028 y"),
		"abcevilx y",
	);
});

test("a conversation's label comes from its own row", () => {
	const body = {
		result: { sessions: [{ id: SID, name: "Tidy", binding: { agent: "c" } }] },
	};
	assert.deepEqual(askSessionLabel(body, SID), { title: "Tidy", agent: "c" });
	assert.equal(askSessionLabel(body, "ffffffffffff"), null);
});
