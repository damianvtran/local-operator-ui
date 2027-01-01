import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build, transform } from "esbuild";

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
	ASK_ATTEST_DIAL_CAP_MS,
	ASK_ATTEST_MAX_DIALS,
	ASK_ENGAGE_BEAT_MS,
	ASK_INPUT_WINDOW_MS,
	AskListenerWarmer,
	RecentUserInput,
	askAttestFrame,
	askAttestSocketPath,
	ASK_BATCH_GAP_MS,
	ASK_PRESS_CAP_MS,
	AskAnswerProver,
	askImageDigests,
	askSessionLabel,
	attestProvenanceRefusal,
	desktopRequestSchema,
	desktopRequestTimeoutMs,
	dialAttest,
	engageSessionThroughStream,
	freezeAskAnswer,
	GUARD_TRUSTED_SURFACES,
	pairingProvenanceRefusal,
	registerDesktopIPC,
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
	// Chromium's side of the same press: transient activation, gone after 5 s.
	let activatedAt = null;
	const activate = () => {
		activatedAt = clock.ms;
	};
	contents.on("before-mouse-event", activate);
	contents.on("before-input-event", activate);
	return {
		clock,
		contents,
		recent,
		pageActive: () => activatedAt !== null && clock.ms - activatedAt < 5_000,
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
	const prover = new AskAnswerProver(() => input.clock.ms);
	const host = {
		ensureListener: async (sessionId) => {
			engaged.push(sessionId);
			return false;
		},
		facts: person,
		document: () => mainDocument(),
		recentPress: () => input.recent.last(input.contents),
		userActivation: async () => {
			reads.activation += 1;
			return input.pageActive();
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
		(_event, answer, forward) => prover.send(answer, host, forward),
	);
	const event = {
		sender: owner.webContents,
		senderFrame: owner.webContents.mainFrame,
	};
	const handler = globalThis.__handlers.get("desktop-request");
	return {
		send: (body, abortId) => handler(event, body, abortId),
		prover,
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

/* --------------------------------------------------------- Submit all */

/**
 * A `Submit all`: the asks sent one after another, as the bar does, each only once
 * the last has returned. Time is the rig's clock: `proof(n)` is what the nth proof
 * takes, and each forward and each renderer turn cost what they do on a real Mac.
 */
async function submitAll(
	count,
	{ proof, forwardMs = 600, turnMs = 20, readMs = 0, ...over },
) {
	const ids = Array.from({ length: count }, (_, n) => `a-000${n}`);
	const outcomes = [];
	const sentAt = [];
	const charged = Array.from({ length: count }, () => 0);
	const rig = app({
		readAsks: async () => {
			rig.input.clock.ms += readMs;
			return listed(...ids.map((id) => askRow({ ask_id: id })));
		},
		attest: async (_path, frame) => {
			const n = ids.indexOf(frame.ask_id);
			const { ms, failure = null } = proof(n);
			// One ask's proof budget is shared by its retries: the whole bound caps
			// the proof of an ask, so retries after a timeout do not multiply the
			// elapsed bound on the rig's clock.
			const delta = Math.max(0, ms - charged[n]);
			charged[n] = Math.max(charged[n], ms);
			rig.input.clock.ms += delta;
			if (failure === null) outcomes.push(frame.ask_id);
			return failure;
		},
		forward: async () => {
			rig.input.clock.ms += forwardMs;
			return { status: 200, body: { result: { consent_bearing: true } } };
		},
		...over,
	});
	for (const askId of ids) {
		rig.input.clock.ms += turnMs;
		sentAt.push(rig.input.clock.ms);
		await rig.send(plainSend({ askId }));
	}
	assert.deepEqual(
		rig.forwarded.map((body) => body.askId),
		ids,
		"every answer is forwarded once, in order",
	);
	return { rig, ids, proven: outcomes, sentAt };
}

test("Submit all: a slow first proof outlives the press, and every later ask is still proven on it", async () => {
	for (const firstMs of [4_400, 4_600]) {
		const { rig, ids, proven, sentAt } = await submitAll(5, {
			proof: (n) => ({ ms: n === 0 ? firstMs : 500 }),
		});
		assert.ok(
			sentAt[2] > 5_000,
			"the press itself had expired by the third ask",
		);
		assert.deepEqual(proven, ids, `first proof ${firstMs} ms`);
		assert.equal(rig.reads.activation, 1, "the one press was read once");
	}
});

test("Submit all: the largest real batch fits the cap with headroom even when the first proof uses the whole bound and each read costs a round trip", async () => {
	for (const readMs of [0, 50, 90, 200]) {
		const { ids, proven, sentAt } = await submitAll(5, {
			// Ask 0 times out on EVERY dial (never proven); its whole-bound proof
			// latency is charged once on the rig clock via `charged` above.
			proof: (n) =>
				n === 0 ? { ms: ASK_ATTEST_BOUND_MS, failure: "timeout" } : { ms: 500 },
			readMs,
		});
		assert.deepEqual(proven, ids.slice(1), `read ${readMs} ms`);
		assert.ok(
			ASK_PRESS_CAP_MS - sentAt[4] >= 1_000,
			`headroom at read ${readMs} ms: ${ASK_PRESS_CAP_MS - sentAt[4]} ms (sentAt ${sentAt[4]})`,
		);
	}
});

test("Submit all: the cap is the press's, so an endless batch cannot renew it", async () => {
	// 3 s later proofs (3.62 s steps after a 7.6 s first forward) cross the 32 s
	// ASK_PRESS_CAP_MS at the 9th Send (`sentAt[7]` 29.36 s, `sentAt[8]` 32.98 s)
	// while every Send still lands 20 ms after the last forward (inside the 1 s
	// batch gap) and `sentAt[2]` is past the 5 s input window: only the press's
	// original time refuses the tail, never a renewed carry or the batch gap.
	const long = await submitAll(9, {
		proof: (n) => ({ ms: n === 0 ? 7_000 : 3_000 }),
	});
	const covered = long.ids.filter((_, n) => long.sentAt[n] <= ASK_PRESS_CAP_MS);
	assert.deepEqual(long.proven, covered);
	assert.ok(covered.length < 9, "the rest went out unproven");
});

test("Submit all: a secret in the middle is not attested and does not end the batch", async () => {
	const secret = { id: "q1", question: "Paste the token", secret: true };
	const { ids, proven } = await submitAll(3, {
		proof: () => ({ ms: 4_600 }),
		readAsks: async () =>
			listed(
				askRow({ ask_id: "a-0000" }),
				askRow({ ask_id: "a-0001", questions: [secret] }),
				askRow({ ask_id: "a-0002" }),
			),
	});
	assert.deepEqual(proven, [ids[0], ids[2]]);
});

test("Submit all: every other check still runs for each ask; a Send the gate refuses leaves the batch press to the next one", async () => {
	for (const leaves of [false, true]) {
		let facts = person();
		const rig = app({
			facts: () => facts,
			forward: async () => {
				// The first forward outlasts the press; the rest are instant.
				if (rig.forwarded.length === 1) rig.input.clock.ms += 5_500;
				return { status: 200, body: { result: { consent_bearing: true } } };
			},
		});
		await rig.send(plainSend());
		if (leaves)
			facts = { ...person(), window: { ...person().window, focused: false } };
		await rig.send(plainSend());
		facts = person();
		await rig.send(plainSend());
		assert.equal(
			rig.dials.length,
			leaves ? 2 : 3,
			leaves
				? "switching away refuses that Send; the press still covers the next, inside the gap and cap"
				: "control",
		);
		assert.equal(rig.forwarded.length, 3);
	}
});

test("the press behind one Send does not cover a later one that is late, past the cap, elsewhere, or never had it", async () => {
	const HELD = 4_900;
	/** A proven Send, then a second one `gap` ms after main answered the first. */
	const second = async (gap, over = {}, between = () => {}) => {
		const rig = app({
			forward: async () => {
				rig.input.clock.ms += HELD;
				return { status: 200, body: { result: { consent_bearing: true } } };
			},
			...over,
		});
		await rig.send(plainSend());
		rig.input.clock.ms += gap;
		between(rig);
		await rig.send(plainSend());
		assert.equal(rig.forwarded.length, 2, "both are forwarded");
		return rig.dials.length;
	};
	assert.equal(await second(ASK_BATCH_GAP_MS), 2, "the control: at the gap");
	assert.equal(await second(ASK_BATCH_GAP_MS + 1), 1, "past the gap");

	const slow = (ms) => async () => {
		rigClock.ms += ms;
		return { status: 200, body: { result: { consent_bearing: true } } };
	};
	let rigClock;
	for (const [ms, dials] of [
		[ASK_PRESS_CAP_MS, 2],
		[ASK_PRESS_CAP_MS + 1, 1],
	]) {
		const rig = app({ forward: slow(ms) });
		rigClock = rig.input.clock;
		await rig.send(plainSend());
		await rig.send(plainSend());
		assert.equal(rig.dials.length, dials, `${ms} ms after the press`);
	}

	for (const change of [
		{ frameToken: "frame-token-b" },
		{ generation: 1 },
		{ processId: 42 },
		{ webContentsId: 8 },
	]) {
		let document = mainDocument();
		assert.equal(
			await second(500, { document: () => document }, () => {
				document = mainDocument(change);
			}),
			1,
			`another document: ${JSON.stringify(change)}`,
		);
	}

	const none = app({ press: false });
	await none.send(plainSend());
	await none.send(plainSend());
	assert.equal(none.dials.length, 0, "no press was ever seen");
	const inert = app({ userActivation: async () => false });
	await inert.send(plainSend());
	await inert.send(plainSend());
	assert.equal(inert.dials.length, 0, "a press the page did not get");
});

test("two Sends at once cannot both ride on the press behind an earlier one", async () => {
	const rig = app({
		forward: async () => {
			if (rig.forwarded.length === 1) rig.input.clock.ms += 6_000;
			return { status: 200, body: { result: { consent_bearing: true } } };
		},
	});
	await rig.send(plainSend());
	await Promise.all([rig.send(plainSend()), rig.send(plainSend())]);
	assert.equal(rig.dials.length, 2, "the first Send, and one of the two");
	assert.equal(rig.forwarded.length, 3);
});

/* --------------------------------------------------------------- quitting */

/** `index.ts`'s own `before-quit` handler, with everything but `askAnswers` inert. */
async function beforeQuitHandler(askAnswers) {
	const source = readFileSync("src/main/index.ts", "utf8");
	const start = source.indexOf('app.on("before-quit", async (event) => {');
	const end = source.indexOf("\n});\n", start) + 5;
	assert.ok(start > 0 && end > start);
	const { code } = await transform(source.slice(start, end), { loader: "ts" });
	// Every other name is a callable that never settles an `await`, so exactly the
	// synchronous part runs - the only part Electron waits for.
	const inert = new Proxy(() => {}, {
		get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : inert),
		apply: () => inert,
	});
	let handler;
	const scope = new Proxy(
		{
			askAnswers,
			app: {
				on: (_event, listener) => {
					handler = listener;
				},
			},
		},
		{
			has: () => true,
			// `with` asks the scope for @@unscopables first: a truthy answer would hide
			// every name from it, so that one key must stay undefined.
			get: (own, key) =>
				key === Symbol.unscopables ? undefined : key in own ? own[key] : inert,
		},
	);
	new Function("scope", `with (scope) { ${code} }`)(scope);
	return handler;
}

test("quitting while an answer waits for its proof forwards it at once, exactly once, and a cancelled quit changes nothing", async () => {
	const never = () => new Promise(() => {});
	for (const [name, held] of Object.entries({
		"asks.list": { readAsks: never },
		dial: { attest: never },
		"runtime start": {
			attest: async () => "listener_unavailable",
			ensureListener: never,
		},
	})) {
		const rig = app({ ...held, receipt: false });
		assert.equal(rig.prover.leaving(), null, "nothing holds an idle quit");
		const sent = rig.send(plainSend());
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(rig.forwarded, [], `${name}: held for its proof`);
		const quit = await beforeQuitHandler(rig.prover);
		quit({ preventDefault() {} });
		// Microtasks only: no timer and no event-loop turn that a dying process may
		// not get.
		for (let n = 0; n < 20; n++) await null;
		assert.deepEqual(rig.forwarded, [plainSend()], `${name}: forwarded`);
		assert.equal((await sent).status, 200);
		assert.match(rig.logs[0], /app_quitting/);
		quit({ preventDefault() {} });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(
			rig.forwarded.length,
			1,
			`${name}: a second quit repeats nothing`,
		);
	}
	let hold = true;
	const rig = app({
		readAsks: () => (hold ? never() : Promise.resolve(listed(askRow()))),
	});
	// The press is four and a half seconds old when the quit aborts the Send, so
	// the released Send's `answeredAt` is 4500; then 900 ms elapses: inside the
	// batch gap, past the 5 s input window. Only a carried press could prove there.
	rig.input.clock.ms = 4_500;
	const sent = rig.send(plainSend());
	(await beforeQuitHandler(rig.prover))({ preventDefault() {} });
	await sent;
	hold = false;
	rig.input.clock.ms += 900;
	await rig.send(plainSend());
	assert.equal(
		rig.dials.length,
		0,
		"a cancelled quit leaves no carried press behind",
	);
	assert.equal(rig.forwarded.length, 2, "both Sends went out once");
	rig.input.click();
	await rig.send(plainSend());
	assert.equal(
		rig.dials.length,
		1,
		"the quit was cancelled: a fresh press is proven as usual",
	);
});

test("an answer that never had a document (the mini view) does not spend the batch press", async () => {
	let document = mainDocument();
	const rig = app({ document: () => document });
	rig.input.clock.ms = 4_500;
	await rig.send(plainSend());
	assert.equal(rig.dials.length, 1);
	// Inside the batch gap, past the 5 s input window: only the carry can prove.
	rig.input.clock.ms += 900;
	document = null;
	await rig.send(plainSend());
	assert.equal(rig.dials.length, 1, "no document is never attested");
	document = mainDocument();
	await rig.send(plainSend());
	assert.equal(rig.dials.length, 2, "the main window's batch kept its press");
});

test("the quit waits for a released answer to leave, but not for a daemon that never replies", async () => {
	let reply;
	const rig = app({
		attest: () => new Promise(() => {}),
		forward: () =>
			new Promise((resolve) => {
				reply = () => resolve({ status: 200, body: { result: {} } });
			}),
	});
	const sent = rig.send(plainSend());
	await new Promise((resolve) => setImmediate(resolve));
	rig.prover.forwardWaiting();
	let left = false;
	const leaving = rig.prover.leaving().then(() => {
		left = true;
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(left, false, "still on its way out");
	reply();
	await Promise.all([sent, leaving]);
	assert.equal(rig.prover.leaving(), null);

	const stuck = app({ forward: () => new Promise(() => {}) });
	void stuck.send(plainSend());
	await new Promise((resolve) => setImmediate(resolve));
	const started = performance.now();
	await stuck.prover.leaving();
	assert.ok(performance.now() - started < 3_000, "bounded");
});

test("Update answer: a change to a proven answer is attested as a revise; to an unproven one it just goes", async () => {
	const revise = plainSend({ revise: true });
	const row = (surface) => async () =>
		listed(askRow({ status: "answered", answered_by: { surface } }));
	const proven = app({ readAsks: row("desktop") });
	await proven.send(revise);
	assert.equal(proven.dials[0].frame.act, "revise");
	assert.deepEqual(proven.forwarded, [revise]);
	const phone = app({ readAsks: row("phone") });
	await phone.send(revise);
	assert.equal(
		phone.dials[0].frame.act,
		"revise",
		"a phone-signed answer is guard-trusted in core",
	);
	assert.deepEqual(phone.forwarded, [revise]);
	await assertSentPlain(
		app({ readAsks: row("unverified") }),
		"core keeps the weakest surface",
		revise,
	);
});

test("GUARD_TRUSTED_SURFACES mirrors core's asks.surfaces.GUARD_TRUSTED_SURFACES", () => {
	assert.deepEqual(
		[...GUARD_TRUSTED_SURFACES].sort(),
		["desktop", "mirror", "phone", "terminal", "tui"],
		"core's guard-trusted stamps: terminal, tui, desktop, mirror, phone",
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

/* ------------------------------------- cold attach retry (a-ff11) */

test("cold-attach budgets: 20 s bound, 14 s per-dial cap, 3 dials, 32 s press cap, 45 s renderer timeout", () => {
	assert.equal(ASK_ATTEST_BOUND_MS, 20_000);
	assert.equal(ASK_ATTEST_DIAL_CAP_MS, 14_000);
	assert.equal(ASK_ATTEST_MAX_DIALS, 3);
	// A max-length first dial leaves >= 6 s of the bound for a warm retry (~0.5-2 s).
	assert.ok(ASK_ATTEST_BOUND_MS - ASK_ATTEST_DIAL_CAP_MS >= 5_000);
	assert.equal(ASK_PRESS_CAP_MS, ASK_ATTEST_BOUND_MS + 12_000);
	assert.equal(ASK_PRESS_CAP_MS, 32_000);
	// Renderer: DESKTOP_CONTROL_DEADLINE_MS 20 s + margin 5 s + ASK_ATTEST_BOUND_MS 20 s.
	assert.equal(desktopRequestTimeoutMs(plainSend()), 45_000);
});

test("a-ff11 over a real socket: inherited ask at cold attach retries a silent first socket and attests before forward", async () => {
	const dir = join(scratch, "run", "attest");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${SID}.sock`);
	rmSync(path, { force: true });
	const events = [];
	const sockets = new Set();
	let connections = 0;
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		const index = connections++;
		socket.setEncoding("utf8");
		let buffer = "";
		// Connection 0 never gets a greeting inside its per-dial budget: the cold
		// signature check runs on accept before core writes `{"ok":true}`.
		if (index > 0) socket.write(`${JSON.stringify({ ok: true })}\n`);
		socket.on("data", (chunk) => {
			buffer += chunk;
			let at = buffer.indexOf("\n");
			while (at >= 0) {
				const line = buffer.slice(0, at);
				buffer = buffer.slice(at + 1);
				const frame = JSON.parse(line);
				assert.equal(frame.op, "ask_attest");
				events.push("attest-frame");
				socket.write(`${JSON.stringify({ ok: true })}\n`);
				at = buffer.indexOf("\n");
			}
		});
	});
	await new Promise((resolve) => server.listen(path, resolve));
	try {
		const body = plainSend({ askId: "a-ff11" });
		const rig = app({
			attest: undefined, // the real dialAttest against the real AF_UNIX socket
			dialCapMs: 150, // cut dial 1's cold greeting wait in 150 ms, not 14 s
			boundMs: 600,
			readAsks: async () => listed(askRow({ ask_id: "a-ff11" })),
			// Core's rule: consent only when the frame landed BEFORE ask_respond.
			forward: async () => {
				assert.deepEqual(
					events,
					["attest-frame"],
					"forward was not called before attestation finished",
				);
				events.push("forward");
				return {
					status: 200,
					body: {
						result: { consent_bearing: events.includes("attest-frame") },
					},
				};
			},
		});
		const response = await rig.send(body);
		assert.equal(response.status, 200);
		assert.equal(response.body.result.consent_bearing, true);
		assert.equal(
			connections,
			2,
			"dial 1 timed out on the cold listener; dial 2 connected",
		);
		assert.deepEqual(
			events,
			["attest-frame", "forward"],
			"the ask_attest frame arrived over the socket before forward ran",
		);
		assert.deepEqual(rig.forwarded, [body], "forwarded once, exact body");
		assert.deepEqual(rig.logs, [], "no 'does not count as consent' warning");
	} finally {
		for (const socket of sockets) socket.destroy();
		await new Promise((resolve) => server.close(resolve));
		rmSync(path, { force: true });
	}
});

test("a-ff11 with default boundMs: ~12.6 s cold verify timeout or per-dial cut is retried and a fast warm retry proves it", async () => {
	for (const [label, firstMs, retryMs] of [
		["dial 1 times out after ~12.6 s of cold verify latency", 12_600, 400],
		["cold verify outlives dial 1's per-dial cut", null, 600],
	]) {
		const timeouts = [];
		const frames = [];
		let proven = false;
		const rig = app({
			// Default boundMs and default per-dial cap (no overrides).
			attest: async (_path, frame, options) => {
				const n = timeouts.length;
				timeouts.push(options.timeoutMs);
				frames.push(frame);
				rig.order.push("attest");
				if (n === 0) {
					// Cold verify ~12.6 s hits a socket timeout, or runs longer than
					// dial 1's `timeoutMs` cut and finishes on core's single-flight.
					rig.input.clock.ms += firstMs ?? options.timeoutMs;
					return "timeout";
				}
				// The runtime's _static_cache / in-flight check is now warm.
				rig.input.clock.ms += retryMs;
				proven = true;
				return null;
			},
			forward: async () => ({
				status: 200,
				body: { result: { consent_bearing: proven } },
			}),
		});
		const response = await rig.send(plainSend());
		assert.equal(
			response.body.result.consent_bearing,
			true,
			`${label}: consent-bearing`,
		);
		assert.equal(timeouts.length, 2, `${label}: exactly two dials`);
		assert.ok(
			timeouts[0] > 0 &&
				timeouts[0] <= ASK_ATTEST_DIAL_CAP_MS &&
				timeouts[0] < ASK_ATTEST_BOUND_MS,
			`${label}: first dial timeoutMs ${timeouts[0]} within per-dial cap`,
		);
		assert.ok(
			timeouts[1] > 0 && timeouts[1] <= ASK_ATTEST_DIAL_CAP_MS,
			`${label}: retry still had budget (${timeouts[1]} ms)`,
		);
		assert.deepEqual(rig.order, ["attest", "attest", "forward"], label);
		assert.deepEqual(rig.forwarded, [plainSend()], label);
		assert.deepEqual(rig.logs, [], `${label}: nothing logged`);
		assert.deepEqual(frames[1], frames[0], "same frame on the retry");
	}
});

test("per-dial timeoutMs is min(remaining bound, per-dial cap), never the whole bound", async () => {
	const seen = [];
	const rig = app({
		receipt: false,
		attest: async (_path, _frame, options) => {
			seen.push(options.timeoutMs);
			return "timeout";
		},
	});
	await rig.send(plainSend());
	assert.equal(seen.length, ASK_ATTEST_MAX_DIALS);
	assert.ok(
		seen[0] <= ASK_ATTEST_DIAL_CAP_MS && seen[0] < ASK_ATTEST_BOUND_MS,
		`first timeoutMs ${seen[0]} strictly below bound`,
	);
	assert.ok(seen[1] > 0, `retry still has budget: ${seen[1]}`);

	const small = [];
	const smallBound = app({
		boundMs: 500,
		receipt: false,
		attest: async (_path, _frame, options) => {
			small.push(options.timeoutMs);
			return "timeout";
		},
	});
	await smallBound.send(plainSend());
	assert.ok(small.length >= 1);
	for (const ms of small)
		assert.ok(ms > 0 && ms <= 500, `bounded by small bound: ${ms}`);
});

test("persistent timeout dials exactly 3 times inside ASK_ATTEST_BOUND_MS and forwards exact body once", async () => {
	const timeouts = [];
	const rig = app({
		// Default boundMs (20 s); per-dial cap scaled down so real timers advance
		// realistically without a 20 s real-time test.
		dialCapMs: 40,
		receipt: false,
		attest: (_path, _frame, options) => {
			timeouts.push(options.timeoutMs);
			return new Promise((resolve) =>
				setTimeout(() => resolve("timeout"), options.timeoutMs),
			);
		},
	});
	const started = performance.now();
	const response = await rig.send(plainSend());
	const took = performance.now() - started;
	assert.equal(response.status, 200);
	assert.equal(timeouts.length, 3, "exactly 3 dials, never an unbounded loop");
	assert.ok(
		timeouts.every((ms) => ms > 0 && ms <= 40),
		`each dial capped at 40 ms: ${timeouts}`,
	);
	assert.equal(ASK_ATTEST_MAX_DIALS, 3);
	assert.ok(took < ASK_ATTEST_BOUND_MS, `finished inside bound: ${took} ms`);
	assert.ok(took < 2_000, `all 3 timeouts fit well inside 2 s: ${took} ms`);
	assert.deepEqual(rig.forwarded, [plainSend()]);
	assert.equal(rig.logs.length, 1);
	assert.match(rig.logs[0], /does not count as consent \(timeout\)/);
});

test("persistent listener_unavailable dials at most 3 times, honours ensureListener, and forwards once", async () => {
	let dials = 0;
	let engages = 0;
	const rig = app({
		receipt: false,
		attest: async () => {
			dials += 1;
			return "listener_unavailable";
		},
		ensureListener: async () => {
			engages += 1;
			return true;
		},
	});
	const started = performance.now();
	await rig.send(plainSend());
	const took = performance.now() - started;
	assert.equal(dials, 3, "exactly 3 dials total");
	assert.equal(engages, 2, "ensureListener before dials 2 and 3 only");
	assert.ok(took < ASK_ATTEST_BOUND_MS && took < 1_000, `took ${took} ms`);
	assert.deepEqual(rig.forwarded, [plainSend()]);
	assert.match(rig.logs[0], /\(listener_unavailable\)/);

	// When engage says no runtime came up, honour that at once as before.
	let refusedDials = 0;
	const failsEngage = app({
		receipt: false,
		attest: async () => {
			refusedDials += 1;
			return "listener_unavailable";
		},
		ensureListener: async () => false,
	});
	await failsEngage.send(plainSend());
	assert.equal(
		refusedDials,
		1,
		"no re-dial after ensureListener returned false",
	);
	assert.deepEqual(failsEngage.forwarded, [plainSend()]);
	assert.match(failsEngage.logs[0], /\(runtime_not_started\)/);
});

test("only timeout and listener_unavailable retry; refusal verdicts do not", async () => {
	for (const failure of ["listener_refused", "frame_refused"]) {
		let dials = 0;
		const rig = app({
			receipt: false,
			attest: async () => {
				dials += 1;
				return failure;
			},
		});
		await rig.send(plainSend());
		assert.equal(dials, 1, failure);
		assert.deepEqual(rig.forwarded, [plainSend()]);
		assert.ok(rig.logs[0].includes(`(${failure})`), rig.logs[0]);
	}
});

test("gate refusal between a failed dial and its retry stops attestation before any further dial", async () => {
	for (const [patch, expected] of [
		[win({ focused: false }), "window_not_focused"],
		[win({ devToolsOpened: true }), "devtools_open"],
	]) {
		for (const viaEngage of [false, true]) {
			let facts = person();
			let dials = 0;
			let engages = 0;
			const failFirst = () => {
				facts = { ...person(), ...patch };
			};
			const rig = app({
				facts: () => facts,
				receipt: false,
				attest: async () => {
					dials += 1;
					if (!viaEngage && dials === 1) failFirst();
					return viaEngage ? "listener_unavailable" : "timeout";
				},
				ensureListener: async () => {
					engages += 1;
					if (viaEngage) failFirst();
					return true;
				},
			});
			await rig.send(plainSend());
			assert.equal(dials, 1, `${expected}, viaEngage=${viaEngage}`);
			assert.equal(engages, viaEngage ? 1 : 0);
			assert.deepEqual(rig.forwarded, [plainSend()]);
			assert.ok(rig.logs[0].includes(`(${expected})`), rig.logs[0]);
		}
	}
});

test("document change between a failed dial and its retry stops attestation with document_changed", async () => {
	for (const change of [{ generation: 1 }, { frameToken: "frame-token-b" }]) {
		let document = mainDocument();
		let dials = 0;
		const rig = app({
			document: () => document,
			receipt: false,
			attest: async () => {
				dials += 1;
				document = mainDocument(change);
				return "timeout";
			},
		});
		await rig.send(plainSend());
		assert.equal(dials, 1, JSON.stringify(change));
		assert.deepEqual(rig.forwarded, [plainSend()]);
		assert.match(rig.logs[0], /\(document_changed\)/);
	}
});

test("press, secret and closed-ask refusals attest zero times and return immediately (no 20 s burn)", async () => {
	const noPress = app({ press: false });
	let started = performance.now();
	await assertSentPlain(noPress, "no press");
	assert.ok(performance.now() - started < 1_000);
	assert.equal(noPress.reads.asks, 0);

	const noActivation = app({ userActivation: async () => false });
	started = performance.now();
	await assertSentPlain(noActivation, "no user activation");
	assert.ok(performance.now() - started < 1_000);

	const secretBody = plainSend({
		answers: { q1: [DELETE_IT], pw: ["hunter2-value"] },
	});
	const secret = app({ receipt: false });
	started = performance.now();
	await assertSentPlain(secret, "secret ask", secretBody);
	assert.ok(performance.now() - started < 1_000);
	assert.match(secret.logs[0], /\(secret_answer\)/);

	const closed = app({
		receipt: false,
		readAsks: async () => listed(),
	});
	started = performance.now();
	await assertSentPlain(closed, "closed ask");
	assert.ok(performance.now() - started < 1_000);
	assert.match(closed.logs[0], /\(ask_closed\)/);
});

test("forwardWaiting during a cold first dial starts no retry and forwards once", async () => {
	let finishFirst;
	let dials = 0;
	const rig = app({
		receipt: false,
		attest: () => {
			dials += 1;
			return new Promise((resolve) => {
				finishFirst = resolve;
			});
		},
	});
	const sent = rig.send(plainSend());
	while (dials === 0) await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(rig.forwarded, [], "held while the first dial is in flight");
	rig.prover.forwardWaiting();
	for (let n = 0; n < 20; n++) await null;
	assert.deepEqual(rig.forwarded, [plainSend()], "forwarded once on quit");
	assert.match(rig.logs[0], /\(app_quitting\)/);
	finishFirst("timeout"); // the abandoned dial settles late, after the forward
	for (let n = 0; n < 20; n++) await null;
	assert.equal(dials, 1, "no retry dial started after abort");
	assert.deepEqual(
		rig.forwarded,
		[plainSend()],
		"still forwarded exactly once",
	);
	assert.equal((await sent).status, 200);
});

test("forwardWaiting during ensureListener starts no further dial and forwards once", async () => {
	let finishEngage;
	let dials = 0;
	let engages = 0;
	const rig = app({
		receipt: false,
		attest: async () => {
			dials += 1;
			return "listener_unavailable";
		},
		ensureListener: () => {
			engages += 1;
			return new Promise((resolve) => {
				finishEngage = () => resolve(true);
			});
		},
	});
	const sent = rig.send(plainSend());
	while (engages === 0) await new Promise((resolve) => setImmediate(resolve));
	rig.prover.forwardWaiting();
	for (let n = 0; n < 20; n++) await null;
	assert.deepEqual(rig.forwarded, [plainSend()]);
	finishEngage();
	for (let n = 0; n < 20; n++) await null;
	assert.equal(dials, 1, "ensureListener finishing after abort never re-dials");
	assert.deepEqual(rig.forwarded, [plainSend()]);
	assert.equal((await sent).status, 200);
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
	// The read starts after the activation check's turn.
	while (release === undefined) await new Promise((r) => setImmediate(r));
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
	// The last instant both signals still hold: main's window is inclusive, while
	// Chromium's activation is spent at exactly 5 s.
	edge.input.clock.ms = ASK_INPUT_WINDOW_MS - 1;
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

	// Live SSE `warmSession` queues into the same serial runner and deduplicates by identity.
	sockets.s3 = "inode-4";
	sockets.s4 = "inode-5";
	await Promise.all([
		warmer.warmSession("s3"),
		warmer.warmSession("s4"),
		warmer.warmSession("s3"),
	]);
	assert.deepEqual(
		warmed,
		["s1", "s2", "s2", "s3", "s4"],
		"warmSession runs serially and deduplicates already-warmed sessions",
	);
	await warmer.warmSession("s4");
	assert.deepEqual(
		warmed,
		["s1", "s2", "s2", "s3", "s4"],
		"unchanged identity is not warmed again",
	);
	sockets.s4 = "inode-6";
	await warmer.warmSession("s4");
	assert.deepEqual(
		warmed,
		["s1", "s2", "s2", "s3", "s4", "s4"],
		"restarted runtime re-warms via warmSession",
	);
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
