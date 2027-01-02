import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/*
 * A CHAT MESSAGE THE OPERATOR TYPED COUNTS AS THEIRS - main's half
 * (`src/main/message-attest.ts`, with the shared gate and dialler in
 * `src/main/app-attest.ts`).
 *
 * When an ask card is open and the operator answers in the chat composer, the
 * runtime settles the ask as `ask_withdraw answered_in_chat` with surface
 * `chat` (unverified). Core's per-runtime attestation listener also accepts a
 * silent signed-app attestation of the operator's exact chat message text,
 * bound to the renderer's message request id:
 *   {"op":"operator_message_attest","session_id":"...","request_id":"...","text_sha256":"..."}
 * on `<config>/run/attest/<session_id>.sock`. Three promises are guarded here:
 *
 *  1. `forward` is called EXACTLY ONCE and IMMEDIATELY: the proof runs beside
 *     the sent message, never before it, so a chat send never waits on it.
 *  2. A plain `sessions.message` a person just sent from the main window is
 *     attested with the request id and the sha256 of its EXACT text, and
 *     nothing else is: not without a real recent press main saw, not without
 *     page activation, not from another window or document, not under
 *     DevTools/CDP/a dev build.
 *  3. Attestation NEVER GATES. Whatever goes wrong, including a missing socket
 *     or a listener that refuses, times out or errors, the renderer's own body
 *     is forwarded and any miss is logged asynchronously with the session id
 *     and reason only - never the message text or its digest.
 *
 * Every send goes through the REAL `desktop-request` handler and the real
 * prover. The frame is checked over a REAL AF_UNIX socket. What this cannot
 * show: core accepting the app's signature, which needs a signed build.
 */

const bundle = await build({
	stdin: {
		contents: `
			export * from "./src/main/message-attest";
			export * from "./src/main/app-attest";
			export {
				ASK_INPUT_WINDOW_MS,
				AskListenerWarmer,
				OPEN_ASK_SNAPSHOT_MAX_AGE_MS,
				OpenAskTracker,
				RecentUserInput,
				askAttestSocketPath,
			} from "./src/main/ask-attest";
			export { FAST_SNAPSHOT_PARSE_BYTES } from "./src/shared/stream-frame-scan";
			export { DesktopStreamRelay } from "./src/main/desktop-stream";
			export { registerDesktopIPC } from "./src/main/desktop-ipc";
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
const bundleDir = mkdtempSync(
	join(tmpdir(), "operator-message-attest-bundle-"),
);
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
	ASK_INPUT_WINDOW_MS,
	AskListenerWarmer,
	DesktopStreamRelay,
	FAST_SNAPSHOT_PARSE_BYTES,
	MESSAGE_ATTEST_BOUND_MS,
	MESSAGE_ATTEST_FRAME_OP,
	OPEN_ASK_SNAPSHOT_MAX_AGE_MS,
	OpenAskTracker,
	RecentUserInput,
	askAttestSocketPath,
	dialAttest,
	messageAttestFrame,
	proveOperatorMessage,
	queuedChatMessage,
	registerDesktopIPC,
} = shipped;

/*
 * AF_UNIX paths cap at 104 bytes on macOS. The scratch dir is the operator's
 * convention for rigs; CI has none, and a long one falls back to /tmp.
 */
const scratchBase = process.env.LOCAL_OPERATOR_SCRATCHPAD || tmpdir();
let scratch = mkdtempSync(join(scratchBase, "m"));
if (`${scratch}/run/attest/0123456789ab.sock`.length >= 100) {
	rmSync(scratch, { recursive: true, force: true });
	scratch = mkdtempSync("/tmp/m");
}
after(() => rmSync(scratch, { recursive: true, force: true }));

const SID = "0123456789ab";
const REQUEST_ID = "01234567-89ab-4cde-8f01-23456789abcd";
/** Multibyte, a newline and trailing space: the hash must cover the exact bytes. */
const TEXT =
	"Yes, go ahead and do that — ünïcode ✓\nsecond line with a trailing space ";
const TEXT_SHA256 = createHash("sha256").update(TEXT, "utf8").digest("hex");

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

/** A plain chat send, as the composer posts it. */
const chatSend = (extra = {}) => ({
	op: "sessions.message",
	sessionId: SID,
	requestId: REQUEST_ID,
	text: TEXT,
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
 * The app as `index.ts` wires it: the real IPC handler, whose chat messages go
 * through the real prover. `press: false` leaves out the click that precedes
 * every real send. `prove: false` leaves the `proveMessage` option out, as an
 * older wiring/harness does.
 */
function app({ press = true, prove = true, onForward, ...overrides } = {}) {
	const input = inputs();
	if (press) input.click();
	const order = [];
	const dials = [];
	const forwarded = [];
	const logs = [];
	const proved = [];
	const host = {
		facts: person,
		document: () => mainDocument(),
		recentPress: () => input.recent.last(input.contents),
		userActivation: async () => input.pageActive(),
		configDir: () => scratch,
		log: (line) => logs.push(line),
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
		async (body) => {
			order.push("forward");
			forwarded.push(structuredClone(body));
			onForward?.(body);
			return { status: 202, body: { result: { ok: true } } };
		},
		...Array(14).fill(undefined),
		...(prove
			? [
					(_event, message, forward) => {
						proved.push(message);
						order.push("prove");
						return proveOperatorMessage(message, host, forward);
					},
				]
			: []),
	);
	const event = {
		sender: owner.webContents,
		senderFrame: owner.webContents.mainFrame,
	};
	const handler = globalThis.__handlers.get("desktop-request");
	return {
		send: (body, abortId) => handler(event, body, abortId),
		input,
		host,
		order,
		dials,
		forwarded,
		logs,
		proved,
	};
}

/** Make the session's socket path exist for dial doubles that never connect. */
function presentSocket() {
	const dir = join(scratch, "run", "attest");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${SID}.sock`);
	rmSync(path, { force: true });
	writeFileSync(path, "");
	return path;
}

/**
 * A listener speaking core's protocol (`AttestService._on_connection`): greet,
 * then one reply per frame line. `greeting`/`reply` shape the verdicts; `silent`
 * accepts and never answers (a hung listener); `replyDelayMs` holds the frame
 * reply back so a test can prove the send did not wait on it.
 */
async function listener({
	greeting = { ok: true },
	reply = { ok: true },
	silent = false,
	replyDelayMs = 0,
} = {}) {
	const dir = join(scratch, "run", "attest");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, `${SID}.sock`);
	rmSync(path, { force: true });
	const frames = [];
	const sockets = new Set();
	let connections = 0;
	const server = createServer((socket) => {
		connections += 1;
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		socket.setEncoding("utf8");
		let buffer = "";
		if (silent) return;
		socket.write(`${JSON.stringify(greeting)}\n`);
		if (!greeting.ok) return socket.end();
		socket.on("data", (chunk) => {
			buffer += chunk;
			let at = buffer.indexOf("\n");
			while (at >= 0) {
				frames.push(buffer.slice(0, at));
				buffer = buffer.slice(at + 1);
				const line = `${JSON.stringify(reply)}\n`;
				if (replyDelayMs > 0) {
					setTimeout(() => {
						if (!socket.destroyed) socket.write(line);
					}, replyDelayMs);
				} else {
					socket.write(line);
				}
				at = buffer.indexOf("\n");
			}
		});
	});
	await new Promise((resolve) => server.listen(path, resolve));
	return {
		path,
		frames,
		connections: () => connections,
		close: () =>
			new Promise((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
				rmSync(path, { force: true });
			}),
	};
}

/** Poll until `check()` is truthy, or fail with `label`. */
async function waitFor(check, label = "condition", timeoutMs = 2_000) {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.fail(`timed out waiting for ${label}`);
}

/** Await a promise that must settle without waiting on the proof. */
async function promptly(promise, ms = 500, label = "send") {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${label} waited ${ms} ms (on the proof)`)),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------- the frame */

test("the frame is operator_message_attest with request_id and the sha256 of the exact UTF-8 text", () => {
	const frame = messageAttestFrame({
		sessionId: SID,
		requestId: REQUEST_ID,
		text: TEXT,
	});
	assert.equal(MESSAGE_ATTEST_FRAME_OP, "operator_message_attest");
	assert.deepEqual(Object.keys(frame), [
		"op",
		"session_id",
		"request_id",
		"text_sha256",
	]);
	assert.deepEqual(frame, {
		op: "operator_message_attest",
		session_id: SID,
		request_id: REQUEST_ID,
		text_sha256: TEXT_SHA256,
	});
	assert.match(frame.text_sha256, /^[0-9a-f]{64}$/);
	// The digest covers the text EXACTLY: trimming would be a different message.
	assert.notEqual(
		frame.text_sha256,
		createHash("sha256").update(TEXT.trim(), "utf8").digest("hex"),
	);
	assert.ok(!JSON.stringify(frame).includes("go ahead"));
	assert.equal(frame.text_sha256, frame.text_sha256.toLowerCase());
});

test("only sessions.message with text and a requestId is a queued chat message", () => {
	assert.deepEqual(queuedChatMessage(chatSend()), {
		sessionId: SID,
		requestId: REQUEST_ID,
		text: TEXT,
	});
	assert.equal(queuedChatMessage({ op: "asks.list" }), null);
	assert.equal(queuedChatMessage(chatSend({ text: "" })), null);
	// The runtime keys the attestation by request_id: missing/empty/invalid is
	// not a message main can prove.
	assert.equal(
		queuedChatMessage({ op: "sessions.message", sessionId: SID, text: TEXT }),
		null,
	);
	assert.equal(queuedChatMessage(chatSend({ requestId: "" })), null);
	assert.equal(queuedChatMessage(chatSend({ requestId: "not-a-uuid" })), null);
	assert.equal(queuedChatMessage(null), null);
	assert.equal(queuedChatMessage("sessions.message"), null);
});

test("the proof wait is short and bounded", () => {
	assert.ok(
		MESSAGE_ATTEST_BOUND_MS > 0 && MESSAGE_ATTEST_BOUND_MS <= 2_000,
		`MESSAGE_ATTEST_BOUND_MS is ${MESSAGE_ATTEST_BOUND_MS}`,
	);
});

/* ------------------------------------------------------------- the socket */

test("a chat send is forwarded at once; the attestation runs beside it and lands over the socket", async () => {
	const live = await listener({ replyDelayMs: 400 });
	try {
		let proofSettled;
		const proofDone = new Promise((resolve) => {
			proofSettled = resolve;
		});
		let framesAtForward = -1;
		const rig = app({
			attest: (path, frame, options) =>
				dialAttest(path, frame, options).then((outcome) => {
					proofSettled(outcome);
					return outcome;
				}),
			onForward: () => {
				framesAtForward = live.frames.length;
			},
		});
		const started = performance.now();
		const response = await promptly(rig.send(chatSend()));
		const elapsed = performance.now() - started;
		assert.equal(response.status, 202);
		assert.ok(
			elapsed < 200,
			`send resolved in ${elapsed} ms, not after the ${400} ms reply`,
		);
		assert.equal(framesAtForward, 0, "forwarded before any attestation frame");
		assert.deepEqual(rig.forwarded, [chatSend()], "forwarded once, unchanged");
		// The proof is still running: the frame arrives while the reply is held.
		await waitFor(() => live.frames.length === 1, "attestation frame");
		const frame = JSON.parse(live.frames[0]);
		assert.deepEqual(Object.keys(frame), [
			"op",
			"session_id",
			"request_id",
			"text_sha256",
		]);
		assert.deepEqual(frame, {
			op: "operator_message_attest",
			session_id: SID,
			request_id: REQUEST_ID,
			text_sha256: TEXT_SHA256,
		});
		assert.equal(await proofDone, null, "attestation accepted");
		assert.equal(live.connections(), 1, "dialled once");
		await tick();
		assert.deepEqual(rig.logs, [], "a proven message logs nothing");
	} finally {
		await live.close();
	}
});

test("the send never waits on the proof, and Enter or Space counts like a click", async () => {
	for (const how of ["click", "Enter", " "]) {
		presentSocket();
		const rig = app({ press: false });
		if (how === "click") rig.input.click();
		else rig.input.key(how);
		let release;
		const held = new Promise((resolve) => {
			release = resolve;
		});
		rig.host.attest = async (path, frame) => {
			rig.order.push("attest");
			rig.dials.push({ path, frame });
			await held;
			rig.order.push("attest-done");
			return null;
		};
		const response = await promptly(rig.send(chatSend()), 500, how);
		assert.equal(response.status, 202, how);
		assert.deepEqual(rig.order, ["prove", "forward"], `${how}: not waiting`);
		assert.deepEqual(rig.forwarded, [chatSend()], how);
		await waitFor(() => rig.dials.length === 1, `${how}: dial`);
		assert.deepEqual(rig.order, ["prove", "forward", "attest"], how);
		assert.equal(rig.dials[0].path, askAttestSocketPath(scratch, SID), how);
		assert.deepEqual(
			rig.dials[0].frame,
			messageAttestFrame({ sessionId: SID, requestId: REQUEST_ID, text: TEXT }),
			how,
		);
		release();
		await waitFor(() => rig.order.includes("attest-done"), `${how}: proof`);
		await tick();
		assert.deepEqual(rig.logs, [], how);
	}
});

/* ------------------------------------------------------- gate refusals */

test("every gate refusal forwards exactly once with NO socket dial, logging asynchronously", async () => {
	const live = await listener();
	try {
		for (const [label, patch, expected] of refusals) {
			const facts = { ...person(), ...patch };
			const rig = app({ facts: () => facts });
			const response = await promptly(rig.send(chatSend()), 500, label);
			assert.equal(response.status, 202, label);
			assert.deepEqual(rig.forwarded, [chatSend()], `${label}: forwarded once`);
			await waitFor(() => rig.logs.length === 1, `${label}: miss log`);
			assert.match(rig.logs[0], new RegExp(`\\(${expected}\\)$`), label);
			assert.equal(live.connections(), 0, `${label}: no connection`);
			assert.equal(live.frames.length, 0, `${label}: no frame`);
		}
	} finally {
		await live.close();
	}
});

test("no recent press (or a stale one) forwards once, logs the reason, never dials", async () => {
	const live = await listener();
	try {
		for (const [label, stale] of [
			["no press", false],
			["stale press", true],
		]) {
			const rig = app({ press: false });
			if (stale) {
				rig.input.click();
				rig.input.clock.ms += ASK_INPUT_WINDOW_MS + 1;
			}
			const response = await promptly(rig.send(chatSend()), 500, label);
			assert.equal(response.status, 202, label);
			assert.deepEqual(rig.forwarded, [chatSend()], `${label}: forwarded once`);
			await waitFor(() => rig.logs.length === 1, `${label}: miss log`);
			assert.match(rig.logs[0], /\(no_recent_input\)$/, label);
			assert.equal(live.connections(), 0, `${label}: no connection`);
		}
	} finally {
		await live.close();
	}
});

test("no user activation (or a hung probe) forwards once, logs the reason, never dials", async () => {
	const live = await listener();
	try {
		for (const [label, probe, boundMs, reason, promptMs] of [
			["inactive page", async () => false, undefined, "no_user_action", 500],
			[
				"throwing probe",
				async () => {
					throw new Error("page gone");
				},
				undefined,
				"no_user_action",
				500,
			],
			// A suspended renderer never answers: the whole background proof wait
			// bounds it, and the send still returned long before the bound.
			["hung probe", () => new Promise(() => {}), 400, "timeout", 200],
		]) {
			const rig = app({ userActivation: probe, boundMs });
			const response = await promptly(rig.send(chatSend()), promptMs, label);
			assert.equal(response.status, 202, label);
			assert.deepEqual(rig.forwarded, [chatSend()], `${label}: forwarded once`);
			await waitFor(() => rig.logs.length === 1, `${label}: miss log`);
			assert.match(rig.logs[0], new RegExp(`\\(${reason}\\)$`), label);
			assert.equal(live.connections(), 0, `${label}: no connection`);
		}
	} finally {
		await live.close();
	}
});

test("a window or document that is not the main page forwards once, logs no_window, never dials", async () => {
	const live = await listener();
	try {
		const noDocument = app({ document: () => null });
		const response = await promptly(noDocument.send(chatSend()));
		assert.equal(response.status, 202);
		assert.deepEqual(noDocument.forwarded, [chatSend()]);
		await waitFor(() => noDocument.logs.length === 1, "miss log");
		assert.match(noDocument.logs[0], /\(no_window\)$/);
		assert.equal(live.connections(), 0);
	} finally {
		await live.close();
	}
});

test("a document change or late gate refusal after activation forwards once, never dials", async () => {
	const live = await listener();
	try {
		let docs = 0;
		const changed = app({
			document: () => {
				docs += 1;
				return docs === 1
					? mainDocument()
					: mainDocument({ frameToken: "frame-token-b" });
			},
		});
		await promptly(changed.send(chatSend()));
		assert.deepEqual(changed.forwarded, [chatSend()]);
		await waitFor(() => changed.logs.length === 1, "document_changed log");
		assert.match(changed.logs[0], /\(document_changed\)$/);
		assert.equal(live.connections(), 0);

		let reads = 0;
		const late = app({
			facts: () => {
				reads += 1;
				return reads === 1
					? person()
					: { ...person(), ...win({ focused: false }) };
			},
		});
		await promptly(late.send(chatSend()));
		assert.deepEqual(late.forwarded, [chatSend()]);
		await waitFor(() => late.logs.length === 1, "late refusal log");
		assert.match(late.logs[0], /\(window_not_focused\)$/);
		assert.equal(live.connections(), 0);
	} finally {
		await live.close();
	}
});

/* --------------------------------------------------------- missing socket */

test("a missing socket file skips at once with no dial, logs the miss asynchronously, forwards once", async () => {
	const noSocketDir = mkdtempSync(join(scratch, "n"));
	const rig = app({ configDir: () => noSocketDir, boundMs: 60_000 });
	let dialed = 0;
	rig.host.attest = async () => {
		dialed += 1;
		return null;
	};
	const started = performance.now();
	const response = await promptly(rig.send(chatSend()));
	const elapsed = performance.now() - started;
	assert.equal(response.status, 202);
	assert.deepEqual(rig.forwarded, [chatSend()], "forwarded once");
	assert.ok(elapsed < 500, `send resolved in ${elapsed} ms`);
	assert.equal(
		rig.proved.length,
		1,
		"the request still went through proveMessage",
	);
	await waitFor(() => rig.logs.length === 1, "miss log", 5_000);
	assert.match(rig.logs[0], /\(listener_unavailable\)$/);
	assert.equal(dialed, 0, "no dial attempted");
	assert.ok(
		performance.now() - started < 5_000,
		`miss logged without waiting for the ${60_000} ms bound`,
	);
});

/* ---------------------------------------------- listener trouble, no gate */

test("listener refusal (greeting or frame) forwards once, never throws, drops no body", async () => {
	for (const [label, options, reason, expectedFrames] of [
		["greeting refused", { greeting: { ok: false } }, "listener_refused", 0],
		["frame refused", { reply: { ok: false } }, "frame_refused", 1],
	]) {
		const live = await listener(options);
		try {
			const rig = app();
			const response = await promptly(rig.send(chatSend()), 500, label);
			assert.equal(response.status, 202, label);
			assert.deepEqual(rig.forwarded, [chatSend()], `${label}: forwarded once`);
			await waitFor(() => rig.logs.length === 1, `${label}: miss log`);
			assert.match(rig.logs[0], new RegExp(`\\(${reason}\\)$`), label);
			await waitFor(
				() => live.frames.length === expectedFrames,
				`${label}: frames`,
			);
		} finally {
			await live.close();
		}
	}
});

test("a hung listener times out within the bound; the send already returned", async () => {
	const live = await listener({ silent: true });
	try {
		const rig = app({ boundMs: 600 });
		const started = performance.now();
		const response = await promptly(rig.send(chatSend()), 250);
		const elapsed = performance.now() - started;
		assert.equal(response.status, 202);
		assert.ok(
			elapsed < 250,
			`send resolved in ${elapsed} ms, not at the bound`,
		);
		assert.deepEqual(rig.forwarded, [chatSend()], "forwarded once");
		await waitFor(() => rig.logs.length === 1, "timeout miss log", 3_000);
		assert.match(rig.logs[0], /\(timeout\)$/);
		assert.equal(live.frames.length, 0, "no frame before the greeting");
	} finally {
		await live.close();
	}
});

test("a dial or facts error forwards once, never throws, logs error asynchronously", async () => {
	presentSocket();
	for (const [label, overrides] of [
		[
			"dial error",
			{
				attest: async () => {
					throw new Error("socket exploded");
				},
			},
		],
		[
			"facts error",
			{
				facts: () => {
					throw new Error("no facts");
				},
			},
		],
	]) {
		const rig = app(overrides);
		const response = await promptly(rig.send(chatSend()), 500, label);
		assert.equal(response.status, 202, label);
		assert.deepEqual(rig.forwarded, [chatSend()], `${label}: forwarded once`);
		await waitFor(() => rig.logs.length === 1, `${label}: miss log`);
		assert.match(rig.logs[0], /\(error\)$/, label);
	}
});

/* ------------------------------------------------------ other ops / text */

test("non-sessions.message or empty text never goes through proveMessage", async () => {
	const live = await listener();
	try {
		const rig = app();
		await promptly(rig.send({ op: "asks.list" }));
		await promptly(rig.send(chatSend({ text: "" })));
		await promptly(
			rig.send({ op: "sessions.message", sessionId: SID, text: TEXT }),
		);
		await tick();
		assert.equal(rig.proved.length, 0, "proveMessage not called");
		assert.equal(rig.forwarded.length, 3, "every body forwarded once");
		assert.equal(live.connections(), 0);
		assert.equal(live.frames.length, 0);
		assert.deepEqual(rig.logs, []);
	} finally {
		await live.close();
	}
});

test("without proveMessage a chat message is forwarded exactly as before", async () => {
	const rig = app({ prove: false });
	const response = await promptly(rig.send(chatSend()));
	assert.equal(response.status, 202);
	assert.deepEqual(rig.forwarded, [chatSend()]);
	assert.equal(rig.proved.length, 0);
});

/* ---------------------------------------------------------------- logging */

test("miss logs carry the session id and reason only, never the text or its digest", async () => {
	const live = await listener({ greeting: { ok: false } });
	try {
		const rig = app();
		await promptly(rig.send(chatSend()));
		await waitFor(() => rig.logs.length === 1, "miss log");
		const line = rig.logs.join("\n");
		assert.ok(line.includes(SID), `session id missing from: ${line}`);
		assert.ok(
			line.includes("listener_refused"),
			`reason missing from: ${line}`,
		);
		assert.ok(!line.includes(TEXT));
		assert.ok(!line.includes(TEXT.trim()));
		assert.ok(!line.includes(TEXT_SHA256));
		for (const word of ["Yes", "go ahead", "second line", "ünïcode"])
			assert.ok(!line.includes(word), `message word leaked: ${word}`);
	} finally {
		await live.close();
	}
});

/* ------------------------------------------- open-ask attestation gate */

test("proveOperatorMessage skips socket dial and activation read when shouldAttest returns false, still forwarding immediately", async () => {
	const live = await listener();
	try {
		let factsCalls = 0;
		let activationCalls = 0;
		const seenSessions = [];
		const rig = app({
			facts: () => {
				factsCalls += 1;
				return person();
			},
			userActivation: async () => {
				activationCalls += 1;
				return true;
			},
			shouldAttest: (sessionId) => {
				seenSessions.push(sessionId);
				return false;
			},
		});
		const response = await promptly(rig.send(chatSend()));
		assert.equal(response.status, 202);
		assert.deepEqual(rig.forwarded, [chatSend()], "forwarded once, unchanged");
		assert.deepEqual(seenSessions, [SID]);
		await tick(30);
		assert.equal(live.connections(), 0, "no socket dial when gated off");
		assert.equal(live.frames.length, 0, "no frame sent");
		assert.equal(factsCalls, 0, "provenance probe skipped");
		assert.equal(activationCalls, 0, "isolated-world activation skipped");
		assert.deepEqual(rig.logs, [], "no miss log emitted");
	} finally {
		await live.close();
	}
});

test("proveOperatorMessage fails safe and still dials when shouldAttest returns true or throws", async () => {
	const live = await listener();
	try {
		for (const [label, shouldAttest] of [
			["returns true", () => true],
			[
				"throws",
				() => {
					throw new Error("tracker exploded");
				},
			],
		]) {
			const before = live.frames.length;
			const rig = app({ shouldAttest });
			const response = await promptly(rig.send(chatSend()), 500, label);
			assert.equal(response.status, 202, label);
			assert.deepEqual(rig.forwarded, [chatSend()], label);
			await waitFor(() => live.frames.length === before + 1, `${label}: frame`);
			const frame = JSON.parse(live.frames.at(-1));
			assert.equal(frame.session_id, SID, label);
			assert.equal(frame.text_sha256, TEXT_SHA256, label);
			await tick();
			assert.deepEqual(rig.logs, [], label);
		}
	} finally {
		await live.close();
	}
});

test("OpenAskTracker fails safe until live feed + fresh asks.list baseline, then gates non-ask sessions cleanly", async () => {
	const OTHER = "fedcba987654";
	let clockMs = 1_000;
	const warmed = [];
	const tracker = new OpenAskTracker({
		now: () => clockMs,
		onSessionOpenAsk: (sessionId) => warmed.push(sessionId),
	});

	// 1. Before any asks.list snapshot and while feed is disconnected: fail safe.
	assert.equal(tracker.shouldAttest(SID), true, "uninitialized fails safe");
	assert.equal(tracker.shouldAttest(""), true, "empty sessionId fails safe");

	// 2. asks.list arrives while feed is STILL disconnected: still fails safe.
	tracker.observeAsksListResponse({
		status: 200,
		body: { result: { asks: [] } },
	});
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"disconnected feed fails safe even with asks.list",
	);

	// 3. Feed connects and `open` confirms waiting_count === 0 -> startup snapshot promoted.
	tracker.setFeedConnected(true);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"pre-connect snapshot stays fail-safe until open confirms or fresh asks.list lands",
	);
	tracker.observeFeedFrame({
		epoch: "e1",
		seq: 1,
		type: "open",
		payload: {
			subscription_id: "sub-1",
			heartbeat_seconds: 15,
			lease_seconds: 45,
			watch_ttl_seconds: 45,
			catalogue_revision: 1,
			authoring_revision: 1,
			notifications: {
				revision: 1,
				unread_count: 0,
				waiting_count: 0,
				waiting_unread_count: 0,
			},
		},
	});
	assert.equal(
		tracker.shouldAttest(SID),
		false,
		"live feed + fresh empty baseline skips attestation",
	);

	// 4. Authoritative asks.list with an open ask on SID only: SID attests, OTHER skips.
	tracker.observeAsksListResponse({
		status: 200,
		body: {
			result: {
				asks: [
					{ ask_id: "a-1", session_id: SID, status: "open" },
					{ ask_id: "a-2", session_id: OTHER, status: "answered" },
				],
			},
		},
	});
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"open ask in asks.list attests",
	);
	assert.equal(
		tracker.shouldAttest(OTHER),
		false,
		"answered ask only skips attestation",
	);

	// 5. Real AF_UNIX socket integration: SID dials, OTHER skips.
	const live = await listener();
	try {
		const openRig = app({
			shouldAttest: (sessionId) => tracker.shouldAttest(sessionId),
		});
		await promptly(openRig.send(chatSend({ sessionId: SID })));
		await waitFor(() => live.frames.length === 1, "open ask frame");
		assert.equal(live.connections(), 1);

		// Once asks.list settles SID -> 0 open asks, SID skips dialing completely.
		tracker.observeAsksListResponse({
			status: 200,
			body: { result: { asks: [] } },
		});
		const cleanRig = app({
			shouldAttest: (sessionId) => tracker.shouldAttest(sessionId),
		});
		await promptly(cleanRig.send(chatSend({ sessionId: SID })));
		await tick(30);
		assert.equal(live.connections(), 1, "no second dial after ask settled");
	} finally {
		await live.close();
	}

	// 6. Snapshot age expiry degrades cleanly to fail-safe.
	clockMs += OPEN_ASK_SNAPSHOT_MAX_AGE_MS + 1;
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"stale snapshot past freshness window fails safe",
	);
	tracker.observeAsksListResponse({
		status: 200,
		body: { result: { asks: [] } },
	});
	assert.equal(
		tracker.shouldAttest(SID),
		false,
		"fresh asks.list restores gate",
	);

	// 7. Feed disconnect immediately fails safe and clears prior snapshot.
	tracker.setFeedConnected(false);
	assert.equal(tracker.shouldAttest(SID), true, "disconnect fails safe");
	tracker.setFeedConnected(true);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"reconnect stays fail-safe until fresh asks.list arrives",
	);
	assert.deepEqual(warmed, [], "no SSE ask warm fired yet");
});

test("OpenAskTracker reacts immediately to live desktop feed and per-session SSE ask events and guards in-flight races", () => {
	const OTHER = "fedcba987654";
	const THIRD = "112233445566";
	let clockMs = 5_000;
	const warmed = [];
	const tracker = new OpenAskTracker({
		now: () => clockMs,
		onSessionOpenAsk: (sessionId) => warmed.push(sessionId),
	});

	const establishCleanBaseline = () => {
		tracker.setFeedConnected(true);
		tracker.observeAsksListResponse({
			status: 200,
			body: { result: { asks: [] } },
		});
		assert.equal(tracker.shouldAttest(SID), false);
		assert.equal(tracker.shouldAttest(OTHER), false);
	};

	// A. Desktop feed `session_status` with code === "answer" immediately marks + warms.
	establishCleanBaseline();
	tracker.observeFeedFrame({
		epoch: "e1",
		seq: 2,
		type: "session_status",
		session_id: SID,
		payload: { code: "answer", label: "Needs answer", revision: 1 },
	});
	assert.equal(tracker.shouldAttest(SID), true);
	assert.equal(tracker.shouldAttest(OTHER), false);
	assert.deepEqual(warmed, [SID]);

	// B. Desktop feed `notification` with kind === "ask" immediately marks + warms.
	establishCleanBaseline();
	tracker.observeFeedFrame({
		epoch: "e1",
		seq: 3,
		type: "notification",
		session_id: OTHER,
		payload: {
			contract: 1,
			kind: "ask",
			title: "Chat",
			status: "Needs answer",
			body: "Confirm?",
			body_is_snippet: false,
		},
	});
	assert.equal(tracker.shouldAttest(OTHER), true);
	assert.equal(tracker.shouldAttest(SID), false);
	assert.equal(warmed.at(-1), OTHER);

	// C. Desktop feed `notifications`: waiting_count === 0 preserves gating; > 0 fails safe until asks.list.
	establishCleanBaseline();
	tracker.observeFeedFrame({
		epoch: "e1",
		seq: 4,
		type: "notifications",
		payload: {
			revision: 10,
			unread_count: 3,
			waiting_count: 0,
			waiting_unread_count: 0,
		},
	});
	assert.equal(
		tracker.shouldAttest(SID),
		false,
		"non-ask notification (waiting_count === 0) keeps gating active",
	);
	tracker.observeFeedFrame({
		epoch: "e1",
		seq: 5,
		type: "notifications",
		payload: {
			revision: 11,
			unread_count: 3,
			waiting_count: 1,
			waiting_unread_count: 1,
		},
	});
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"waiting_count > 0 fails safe until asks.list resolves",
	);
	assert.equal(tracker.shouldAttest(OTHER), true);
	tracker.observeAsksListResponse({
		status: 200,
		body: {
			result: { asks: [{ ask_id: "a-9", session_id: THIRD, status: "open" }] },
		},
	});
	assert.equal(tracker.shouldAttest(THIRD), true);
	assert.equal(tracker.shouldAttest(SID), false);

	// D. Desktop feed `gap` invalidates baseline until fresh asks.list.
	tracker.observeFeedFrame({
		epoch: "e1",
		seq: 6,
		type: "gap",
		payload: { reason: "overflow", subscription_id: "sub-1" },
	});
	assert.equal(tracker.shouldAttest(SID), true, "gap fails safe");

	// E. Failed asks.list (503 or thrown error) invalidates baseline -> fail safe.
	establishCleanBaseline();
	tracker.observeAsksListResponse({ status: 503, body: null });
	assert.equal(tracker.shouldAttest(SID), true, "non-200 asks.list fails safe");
	establishCleanBaseline();
	tracker.observeAsksListFailure();
	assert.equal(tracker.shouldAttest(SID), true, "thrown asks.list fails safe");

	// F. Per-session SSE `frontend.update` (asks_open, asks[], pending_gate) + `notification` + large `snapshot`.
	establishCleanBaseline();
	// Irrelevant frames (heartbeat, event, frontend.update without asks) stay gated off.
	tracker.observeStreamRaw(SID, JSON.stringify({ type: "heartbeat" }));
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "frontend.update",
			payload: { epoch: "e1", sequence: 2, changes: { streaming: true } },
		}),
	);
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "frontend.update",
			payload: {
				epoch: "e1",
				sequence: 3,
				changes: { asks_open: 0, pending_gate: null },
			},
		}),
	);
	assert.equal(tracker.shouldAttest(SID), false);

	// `asks_open: 1` immediately marks + warms SID.
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "frontend.update",
			payload: { epoch: "e1", sequence: 4, changes: { asks_open: 1 } },
		}),
	);
	assert.equal(tracker.shouldAttest(SID), true);
	assert.equal(warmed.at(-1), SID);

	// Legacy/mirror `pending_gate.kind === "ask"` marks OTHER, while `kind === "approval"` does not.
	establishCleanBaseline();
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "frontend.update",
			payload: {
				epoch: "e1",
				sequence: 5,
				changes: { pending_gate: { kind: "approval", request_id: "r1" } },
			},
		}),
	);
	assert.equal(tracker.shouldAttest(SID), false, "approval gate is not an ask");
	tracker.observeStreamRaw(
		OTHER,
		JSON.stringify({
			type: "frontend.update",
			payload: {
				epoch: "e1",
				sequence: 6,
				changes: { pending_gate: { kind: "ask", request_id: "r2" } },
			},
		}),
	);
	assert.equal(
		tracker.shouldAttest(OTHER),
		true,
		"ask pending_gate marks open",
	);

	// Large `snapshot` (> 32 KiB with big history) extracts `payload.frontend` fast without full parse.
	establishCleanBaseline();
	const hugeHistory = "x".repeat(FAST_SNAPSHOT_PARSE_BYTES + 4_096);
	const cleanLargeSnapshot = JSON.stringify({
		type: "snapshot",
		payload: {
			frontend: {
				epoch: "e1",
				snapshot: { asks_open: 0, pending_gate: null },
			},
			history: { entries: [{ text: hugeHistory }] },
		},
	});
	tracker.observeStreamRaw(SID, cleanLargeSnapshot);
	assert.equal(
		tracker.shouldAttest(SID),
		false,
		"clean large snapshot stays gated off",
	);
	const askLargeSnapshot = JSON.stringify({
		type: "snapshot",
		payload: {
			frontend: {
				epoch: "e1",
				snapshot: {
					asks_open: 1,
					asks: [{ ask_id: "a-big", status: "open" }],
					pending_gate: null,
				},
			},
			history: { entries: [{ text: hugeHistory }] },
		},
	});
	tracker.observeStreamRaw(SID, askLargeSnapshot);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"large snapshot with open ask marks session immediately",
	);

	// G. Stale in-flight `asks.list` race: started BEFORE SSE ask-open must NOT erase the ask!
	establishCleanBaseline();
	const startedVersion = tracker.snapshotVersion;
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "frontend.update",
			payload: {
				epoch: "e1",
				sequence: 7,
				changes: { asks: [{ ask_id: "a-race", status: "open" }] },
			},
		}),
	);
	// Stale HTTP response from before the SSE frame lands with asks: [].
	tracker.observeAsksListResponse(
		{ status: 200, body: { result: { asks: [] } } },
		startedVersion,
	);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"stale asks.list started before SSE ask-open never clears the open ask",
	);

	// H. Fresh `asks.list` started AFTER the ask settles restores clean gating.
	const freshVersion = tracker.snapshotVersion;
	tracker.observeAsksListResponse(
		{ status: 200, body: { result: { asks: [] } } },
		freshVersion,
	);
	assert.equal(tracker.shouldAttest(SID), false);

	// I. `open` frame with `attention_status` "answer" marks session; `notifications: null` fails safe.
	establishCleanBaseline();
	tracker.observeFeedFrame({
		epoch: "e1",
		seq: 1,
		type: "open",
		payload: {
			subscription_id: "sub-2",
			heartbeat_seconds: 15,
			lease_seconds: 45,
			watch_ttl_seconds: 45,
			catalogue_revision: 1,
			authoring_revision: 1,
			attention_status: { [`session/${SID}`]: { code: "answer", revision: 2 } },
			notifications: null,
		},
	});
	assert.equal(tracker.shouldAttest(SID), true);
	assert.equal(
		tracker.shouldAttest(OTHER),
		true,
		"notifications: null (unreadable store) fails safe",
	);

	// J. Backend restart `reset()` drops baseline -> fail safe.
	establishCleanBaseline();
	tracker.reset();
	assert.equal(tracker.shouldAttest(SID), true);
	clockMs += 100;
	assert.equal(tracker.shouldAttest(OTHER), true);
});

test("OpenAskTracker handles pending_gates-only SSE frames, timed_out asks, and sideConversation streams", async (t) => {
	const OTHER = "fedcba987654";
	let clockMs = 10_000;
	const tracker = new OpenAskTracker({ now: () => clockMs });

	const establishCleanBaseline = () => {
		tracker.setFeedConnected(true);
		tracker.observeAsksListResponse({
			status: 200,
			body: { result: { asks: [] } },
		});
		assert.equal(tracker.shouldAttest(SID), false);
		assert.equal(tracker.shouldAttest(OTHER), false);
	};

	// MAJOR-1: `pending_gates`-only frames (no `"pending_gate"` key) must not be
	// short-circuited by `rawMentionsAskFields`.
	establishCleanBaseline();
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "frontend.update",
			payload: {
				epoch: "e1",
				sequence: 10,
				changes: {
					pending_gates: [{ kind: "approval", request_id: "pg-app" }],
				},
			},
		}),
	);
	assert.equal(
		tracker.shouldAttest(SID),
		false,
		"pending_gates approval-only update keeps gating off",
	);
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "frontend.update",
			payload: {
				epoch: "e1",
				sequence: 11,
				changes: {
					pending_gates: [{ kind: "ask", request_id: "pg-ask" }],
				},
			},
		}),
	);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"pending_gates-only frontend.update with ask marks session attestable",
	);

	// Large >32 KiB snapshot with `pending_gates`-only (no `"pending_gate"` key).
	establishCleanBaseline();
	const hugeHistory = "y".repeat(FAST_SNAPSHOT_PARSE_BYTES + 4_096);
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "snapshot",
			payload: {
				frontend: {
					epoch: "e1",
					snapshot: {
						pending_gates: [{ kind: "ask", request_id: "pg-big" }],
					},
				},
				history: { entries: [{ text: hugeHistory }] },
			},
		}),
	);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"large snapshot carrying only pending_gates ask marks session attestable",
	);

	// Large >32 KiB frame with escaped top-level type falling through to raw guard.
	establishCleanBaseline();
	const escapedLarge = `{"\\u0074ype":"snapshot","payload":{"frontend":{"snapshot":{"pending_gates":[{"kind":"ask"}]}},"history":"${hugeHistory}"}}`;
	tracker.observeStreamRaw(SID, escapedLarge);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"escaped >32 KiB frame with pending_gates fails safe to attestable",
	);

	// MAJOR-2: `timed_out` asks stay attestable (core Decision D10 admits them
	// for `ask_withdraw(answered_in_chat)`), while settled statuses clear gating.
	establishCleanBaseline();
	tracker.observeAsksListResponse({
		status: 200,
		body: {
			result: {
				asks: [
					{ ask_id: "a-to", session_id: SID, status: "timed_out" },
					{ ask_id: "a-ans", session_id: OTHER, status: "answered" },
				],
			},
		},
	});
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"timed_out ask in asks.list keeps session attestable",
	);
	assert.equal(
		tracker.shouldAttest(OTHER),
		false,
		"answered ask clears gating",
	);
	for (const settled of [
		"answered",
		"declined",
		"dismissed",
		"withdrawn",
		"expired",
	]) {
		tracker.observeAsksListResponse({
			status: 200,
			body: {
				result: { asks: [{ ask_id: "a-s", session_id: SID, status: settled }] },
			},
		});
		assert.equal(
			tracker.shouldAttest(SID),
			false,
			`settled status ${settled} clears gating`,
		);
	}
	tracker.observeStreamRaw(
		SID,
		JSON.stringify({
			type: "frontend.update",
			payload: {
				epoch: "e1",
				sequence: 12,
				changes: { asks: [{ ask_id: "a-to-sse", status: "timed_out" }] },
			},
		}),
	);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"timed_out ask on SSE frontend.update marks session attestable",
	);

	// MINOR-2: sideConversation local streams feed `observeLocalFrames` -> OpenAskTracker
	// without invoking `observe` (DesktopNotifier), and cloud streams are skipped.
	establishCleanBaseline();
	const askFrame = {
		type: "frontend.update",
		session_id: SID,
		payload: { epoch: "e1", sequence: 13, changes: { asks_open: 1 } },
	};
	const encoder = new TextEncoder();
	t.mock.method(globalThis, "fetch", async () => {
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(
					encoder.encode(`data: ${JSON.stringify(askFrame)}\n\n`),
				);
				controller.close();
			},
		});
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	});
	const relay = new DesktopStreamRelay("http://127.0.0.1:9/", "token");
	t.after(() => relay.dispose());
	const notifierCalls = [];
	const localObserverCalls = [];
	relay.observe((sessionId, data) => {
		notifierCalls.push([sessionId, data]);
	});
	relay.observeLocalFrames((sessionId, data) => {
		localObserverCalls.push(sessionId);
		tracker.observeStreamRaw(sessionId, data);
	});

	const sideDone = Promise.withResolvers();
	relay.subscribe({ sessionId: SID, sideConversation: true }, (event) => {
		if (event.kind === "end") sideDone.resolve();
		else if (event.kind === "error") sideDone.reject(new Error(event.detail));
	});
	await sideDone.promise;
	assert.deepEqual(
		notifierCalls,
		[],
		"sideConversation stream still suppresses DesktopNotifier observer",
	);
	assert.deepEqual(localObserverCalls, [SID]);
	assert.equal(
		tracker.shouldAttest(SID),
		true,
		"sideConversation ask frame marks session attestable via observeLocalFrames",
	);

	// Cloud stream must never invoke observeLocalFrames.
	const cloudDone = Promise.withResolvers();
	relay.subscribe(
		{ sessionId: "cloud:cs_abc", sideConversation: true },
		(event) => {
			if (event.kind === "end") cloudDone.resolve();
			else if (event.kind === "error")
				cloudDone.reject(new Error(event.detail));
		},
	);
	await cloudDone.promise;
	assert.deepEqual(
		localObserverCalls,
		[SID],
		"cloud stream does not enter observeLocalFrames",
	);
	clockMs += 10;
});
