import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom");

const ELECTRON_SPEC_RE = /^electron$/;
const ANY_RE = /.*/;
const REFUSED_EARLY_RE = /Refused early/;

async function bundleAndImport(
	contents,
	{ platform = "node", tsconfig = "tsconfig.app.json", plugins = [] } = {},
) {
	const result = await build({
		stdin: {
			contents,
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform,
		tsconfig,
		write: false,
		plugins,
		define: {
			"import.meta.env": "{}",
			"import.meta.env.DEV": "false",
			"import.meta.env.VITE_CANONICAL_TRANSCRIPT_DOM_WINDOW": '""',
		},
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
	);
}

test("O(N) SSE scanner handles split CRLF, LF, CR, and mixed blank-line terminators", async () => {
	const { SseRecordScanner } = await bundleAndImport(
		'export { SseRecordScanner } from "./src/main/desktop-stream.ts";',
		{ tsconfig: "tsconfig.node.json" },
	);

	const scanner = new SseRecordScanner(8 * 1024 * 1024);
	const out = [];
	const push = (chunk) => {
		const status = scanner.push(chunk, (lines) => {
			if (lines.length > 0) out.push(lines.join("\n"));
		});
		assert.equal(status, "ok");
	};

	// Standard LF, split across chunks.
	push('data: {"n":1}\n');
	push('\ndata: {"n":2}\r');
	push("\n\r\n");
	// Folded multi-line CRLF record must NOT split on single \r\n.
	push("data: line-a\r\ndata: line-b\r\n\r\n");
	// Mixed terminators: \n\r, \n\r\n, \r\n\r, bare \r\r.
	push('data: {"n":3}\n\r');
	push('data: {"n":4}\n');
	push('\r\ndata: {"n":5}\r\n\r');
	push('data: {"n":6}\r');
	push("\r");
	// Multi-chunk 1 MiB snapshot (128 x 8 KiB) completes quickly in O(N).
	const big = "z".repeat(1024 * 1024);
	const full = `data: {"blob":"${big}"}\n\n`;
	const t0 = performance.now();
	for (let i = 0; i < full.length; i += 8192) {
		push(full.slice(i, i + 8192));
	}
	const elapsedMs = performance.now() - t0;
	assert.ok(
		elapsedMs < 250,
		`expected O(N) 1 MiB scan < 250ms, got ${elapsedMs.toFixed(1)}ms`,
	);

	assert.equal(out.length, 8);
	assert.equal(out[0], '{"n":1}');
	assert.equal(out[1], '{"n":2}');
	assert.equal(out[2], "line-a\nline-b");
	assert.equal(out[3], '{"n":3}');
	assert.equal(out[4], '{"n":4}');
	assert.equal(out[5], '{"n":5}');
	assert.equal(out[6], '{"n":6}');
	assert.equal(out[7].length, big.length + 11);

	// Overflow check.
	const tiny = new SseRecordScanner(32);
	assert.equal(
		tiny.push("data: 1234567890", () => {}),
		"ok",
	);
	assert.equal(
		tiny.push("1234567890123456789012345", () => {}),
		"overflow",
	);
});

test("abortable desktop-request IPC aborts on desktop-request-abort and webContents lifecycle", async () => {
	const handlers = new Map();
	const listeners = new Map();
	const electronStub = {
		name: "electron-stub",
		setup(b) {
			b.onResolve({ filter: ELECTRON_SPEC_RE }, () => ({
				path: "electron",
				namespace: "stub",
			}));
			b.onLoad({ filter: ANY_RE, namespace: "stub" }, () => ({
				contents: `
					export const ipcMain = {
						handle: (channel, fn) => globalThis.__testHandlers.set(channel, fn),
						on: (channel, fn) => globalThis.__testListeners.set(channel, fn),
					};
					export const shell = { openExternal: async () => {} };
				`,
				loader: "js",
			}));
		},
	};
	globalThis.__testHandlers = handlers;
	globalThis.__testListeners = listeners;
	try {
		const { registerDesktopIPC } = await bundleAndImport(
			'export { registerDesktopIPC } from "./src/main/desktop-ipc.ts";',
			{ tsconfig: "tsconfig.node.json", plugins: [electronStub] },
		);
		const { requestDesktopOutcome } = await bundleAndImport(
			'export { requestDesktopOutcome } from "./src/main/desktop-transport.ts";',
			{ tsconfig: "tsconfig.node.json" },
		);

		const wcEvents = new Map();
		const emitWc = (name, ...args) => {
			for (const fn of [...(wcEvents.get(name) ?? [])]) fn(...args);
		};
		const mainFrame = { url: "http://127.0.0.1:5173/index.html" };
		const webContents = {
			id: 7,
			mainFrame,
			on: (name, fn) => {
				if (!wcEvents.has(name)) wcEvents.set(name, new Set());
				wcEvents.get(name).add(fn);
			},
			once: (name, fn) => {
				const wrap = (...args) => {
					wcEvents.get(name)?.delete(wrap);
					fn(...args);
				};
				if (!wcEvents.has(name)) wcEvents.set(name, new Set());
				wcEvents.get(name).add(wrap);
			},
		};
		const win = {
			isDestroyed: () => false,
			isVisible: () => true,
			isMinimized: () => false,
			isFocused: () => true,
			webContents,
		};
		const seenSignals = [];
		const resolvers = [];
		registerDesktopIPC(
			() => win,
			"http://127.0.0.1:5173/index.html",
			(_input, signal) => {
				seenSignals.push(signal);
				return new Promise((resolve) => {
					resolvers.push(resolve);
				});
			},
		);

		const invoke = handlers.get("desktop-request");
		const abortOn = listeners.get("desktop-request-abort");
		assert.equal(typeof invoke, "function");
		assert.equal(typeof abortOn, "function");

		const event = { sender: webContents, senderFrame: mainFrame };
		// 1. Explicit desktop-request-abort cancels signal.
		const p1 = invoke(event, { op: "capabilities" }, "abort-1");
		assert.equal(seenSignals[0]?.aborted, false);
		abortOn(event, "abort-1");
		assert.equal(seenSignals[0]?.aborted, true);
		resolvers[0]({
			status: 499,
			body: { detail: { code: "request_aborted" } },
		});
		await p1;

		// 2. Inline abortId is stripped from input and aborted on main-frame navigation,
		//    while SPA in-place navigation and subframe navigation do NOT abort.
		const p2 = invoke(event, { op: "capabilities", abortId: "abort-2" });
		emitWc(
			"did-start-navigation",
			{},
			"http://127.0.0.1:5173/chat/a",
			true,
			true,
		);
		emitWc(
			"did-start-navigation",
			{},
			"http://127.0.0.1:5173/sub",
			false,
			false,
		);
		assert.equal(seenSignals[1]?.aborted, false);
		emitWc(
			"did-start-navigation",
			{},
			"http://127.0.0.1:5173/other",
			false,
			true,
		);
		assert.equal(seenSignals[1]?.aborted, true);
		resolvers[1]({
			status: 499,
			body: { detail: { code: "request_aborted" } },
		});
		await p2;

		// 3. render-process-gone and destroyed clean up in-flight controllers.
		const p3 = invoke(event, { op: "capabilities" }, "abort-3");
		emitWc("render-process-gone");
		assert.equal(seenSignals[2]?.aborted, true);
		resolvers[2]({
			status: 499,
			body: { detail: { code: "request_aborted" } },
		});
		await p3;

		const p4 = invoke(event, { op: "capabilities" }, "abort-4");
		emitWc("destroyed");
		assert.equal(seenSignals[3]?.aborted, true);
		resolvers[3]({
			status: 499,
			body: { detail: { code: "request_aborted" } },
		});
		await p4;

		// 4. Transport returns 499 request_aborted (not 504 timeout) when caller aborts.
		const controller = new AbortController();
		controller.abort();
		const preAborted = await requestDesktopOutcome(
			{ op: "capabilities" },
			"http://127.0.0.1:9",
			"tok",
			controller.signal,
		);
		assert.equal(preAborted.response.status, 499);
		assert.equal(preAborted.answered, false);
	} finally {
		globalThis.__testHandlers = undefined;
		globalThis.__testListeners = undefined;
	}
});

test("paint-cache retains streamEpoch/lastSeq and oldestId when untrimmed, clears on trim or live drop", async () => {
	const mod = await bundleAndImport(`
		export {
			writePaint,
			readPaint,
			__resetPaintCache,
			PAINT_CACHE_TOTAL_BYTES,
			PAINT_CACHE_SESSION_BYTES,
			PAINT_CACHE_MAX_ROWS,
		} from "./src/renderer/src/shared/store/paint-cache.ts";
		export { EMPTY_TRANSCRIPT } from "./src/renderer/src/features/chat/canonical/transcript-reducer.ts";
	`);
	assert.equal(mod.PAINT_CACHE_TOTAL_BYTES, 16 * 1024 * 1024);
	assert.equal(mod.PAINT_CACHE_SESSION_BYTES, 2 * 1024 * 1024);
	mod.__resetPaintCache();

	const makeRow = (i, extra = {}) => ({
		id: `r_${i}`,
		kind: i % 2 === 0 ? "user" : "assistant",
		text: `hello ${i}`,
		ts: 1700000000000 + i * 1000,
		...extra,
	});

	// Untrimmed durable write preserves streamEpoch, lastSeq, oldestId, oldestTs, hasMore.
	const durable = [makeRow(0), makeRow(1)];
	mod.writePaint("111111111111", {
		transcript: {
			...mod.EMPTY_TRANSCRIPT,
			records: durable,
			index: new Map(durable.map((r, i) => [r.id, i])),
			oldestId: "r_0",
			oldestTs: 1700000000000,
			hasMore: true,
		},
		streamEpoch: "ep-1",
		lastSeq: 99,
	});
	const hit = mod.readPaint("111111111111");
	assert.equal(hit?.streamEpoch, "ep-1");
	assert.equal(hit?.lastSeq, 99);
	assert.equal(hit?.transcript.oldestId, "r_0");
	assert.equal(hit?.transcript.oldestTs, 1700000000000);
	assert.equal(hit?.transcript.hasMore, true);

	// Trimmed by row cap clears oldestId/oldestTs/hasMore AND omits resume cursor.
	const many = Array.from({ length: mod.PAINT_CACHE_MAX_ROWS + 5 }, (_, i) =>
		makeRow(i),
	);
	mod.writePaint("222222222222", {
		transcript: {
			...mod.EMPTY_TRANSCRIPT,
			records: many,
			index: new Map(many.map((r, i) => [r.id, i])),
			oldestId: "r_0",
			oldestTs: 1700000000000,
			hasMore: false,
		},
		streamEpoch: "ep-2",
		lastSeq: 500,
	});
	const trimmed = mod.readPaint("222222222222");
	assert.equal(trimmed?.transcript.oldestId, null);
	assert.equal(trimmed?.transcript.oldestTs, 0);
	assert.equal(trimmed?.transcript.hasMore, false);
	assert.equal(trimmed?.hasMore, true);
	assert.equal(trimmed?.streamEpoch, undefined);
	assert.equal(trimmed?.lastSeq, undefined);

	// Dropped live streaming row omits streamEpoch/lastSeq so revisit cannot miss in-flight prefix.
	const withLive = [makeRow(0), makeRow(1, { streaming: true })];
	mod.writePaint("333333333333", {
		transcript: {
			...mod.EMPTY_TRANSCRIPT,
			records: withLive,
			index: new Map(withLive.map((r, i) => [r.id, i])),
			oldestId: "r_0",
			oldestTs: 1700000000000,
			hasMore: false,
		},
		streamEpoch: "ep-3",
		lastSeq: 12,
	});
	const liveHit = mod.readPaint("333333333333");
	assert.equal(liveHit?.streamEpoch, undefined);
	assert.equal(liveHit?.lastSeq, undefined);
	assert.equal(liveHit?.transcript.oldestId, "r_0");
});

test("transcript-reducer argsByCall is non-quadratic and strictly immutable (throws on Map mutators)", async () => {
	const { EMPTY_TRANSCRIPT, applyEvent } = await bundleAndImport(
		'export { EMPTY_TRANSCRIPT, applyEvent } from "./src/renderer/src/features/chat/canonical/transcript-reducer.ts";',
	);

	let state = EMPTY_TRANSCRIPT;
	let snapshotAt1 = null;
	const t0 = performance.now();
	for (let i = 0; i < 1000; i += 1) {
		state = applyEvent(
			state,
			{
				type: "tool_execution_start",
				tool_call_id: `call_${i}`,
				tool_name: "bash",
				args: { command: `echo ${i}` },
				ts: 1700000000 + i * 0.01,
			},
			1700000000000 + i * 10,
		);
		if (i === 0) snapshotAt1 = state;
	}
	const elapsed = performance.now() - t0;
	assert.equal(state.argsByCall.size, 1000);
	assert.equal(snapshotAt1.argsByCall.size, 1);
	assert.equal(snapshotAt1.argsByCall.has("call_1"), false);
	assert.equal(EMPTY_TRANSCRIPT.argsByCall.size, 0);
	assert.ok(
		elapsed < 200,
		`expected 1000 tool calls < 200ms, got ${elapsed.toFixed(1)}ms`,
	);

	// PersistentStringMap refuses in-place Map mutators (m1).
	assert.throws(() => state.argsByCall.set("ghost", {}), TypeError);
	assert.throws(() => state.argsByCall.delete("call_0"), TypeError);
	assert.throws(() => state.argsByCall.clear(), TypeError);
	assert.equal(state.argsByCall.has("ghost"), false);
	assert.equal(state.argsByCall.has("call_0"), true);
});

test("partialize strips inline data: URLs and data_b64 while preserving digest refs", async () => {
	const dom = new JSDOM("<!doctype html><body></body>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		localStorage: globalThis.localStorage,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.localStorage = dom.window.localStorage;
	try {
		const mod = await bundleAndImport(`
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store.ts";
			export { useCanonicalSessionsStore } from "./src/renderer/src/shared/store/canonical-sessions-store.ts";
		`);

		const hugeDataUrl = `data:image/png;base64,${"A".repeat(100_000)}`;
		const inputPartialize =
			mod.useConversationInputStore.persist.getOptions().partialize;
		const inputOut = inputPartialize({
			...mod.useConversationInputStore.getState(),
			inputByConversation: {
				abcdef123456: {
					currentInput: "keep data:text typed by user",
					submittedMessages: [],
					currentHistoryIndex: null,
					replies: [],
					attachments: [
						{ id: "1", path: hugeDataUrl },
						{ id: "2", path: "blob:http://localhost/temp-preview" },
						{ id: "3", path: "/tmp/keep.pdf" },
						{
							id: "4",
							path: "ref:abc",
							digest: "0123456789abcdef0123456789abcdef",
							data_b64: "SHOULD_STRIP",
						},
					],
					inFlight: {
						text: "hello",
						attachments: [hugeDataUrl, "/tmp/keep.pdf"],
						replies: [],
					},
				},
			},
		});
		const row = inputOut.inputByConversation.abcdef123456;
		assert.equal(row.currentInput, "keep data:text typed by user");
		assert.equal(row.attachments.length, 2);
		assert.equal(row.attachments[0].path, "/tmp/keep.pdf");
		assert.equal(row.attachments[1].digest, "0123456789abcdef0123456789abcdef");
		assert.equal("data_b64" in row.attachments[1], false);
		assert.deepEqual(row.inFlight.attachments, ["/tmp/keep.pdf"]);

		const sessPartialize =
			mod.useCanonicalSessionsStore.persist.getOptions().partialize;
		const digestRef = {
			digest: "0123456789abcdef0123456789abcdef",
			mime_type: "image/png",
			bytes: 4096,
		};
		const sessOut = sessPartialize({
			...mod.useCanonicalSessionsStore.getState(),
			drafts: {
				abcdef123456: {
					key: "abcdef123456",
					pending: true,
					submittedText: "caption",
					submittedAttachments: [hugeDataUrl, "/tmp/doc.txt"],
					submittedImages: [
						{ data_b64: "B".repeat(50_000), mime_type: "image/png" },
						digestRef,
					],
					undelivered: {
						recordId: "req-1",
						text: "caption",
						attachments: [hugeDataUrl, "blob:http://localhost/x", "/tmp/a.png"],
					},
				},
			},
		});
		const persistedDraft = sessOut.drafts.abcdef123456;
		assert.equal(persistedDraft.pending, false);
		assert.deepEqual(persistedDraft.submittedImages, [digestRef]);
		assert.deepEqual(persistedDraft.submittedAttachments, ["/tmp/doc.txt"]);
		assert.deepEqual(persistedDraft.undelivered.attachments, ["/tmp/a.png"]);
	} finally {
		globalThis.window = prev.window;
		globalThis.document = prev.document;
		globalThis.localStorage = prev.localStorage;
		dom.window.close();
	}
});

test("early composer unlock clears draft.pending on admission.accepted and restores on late admission.failed", async () => {
	const dom = new JSDOM("<!doctype html><body></body>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		localStorage: globalThis.localStorage,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.localStorage = dom.window.localStorage;
	try {
		const mod = await bundleAndImport(`
			export {
				useCanonicalSessionsStore,
				noteAdmissionAccepted,
				noteAdmissionFailed,
				confirmDurableAdmission,
				__resetAdmissionSignals,
			} from "./src/renderer/src/shared/store/canonical-sessions-store.ts";
			export { sendUnsettledForSession } from "./src/renderer/src/features/chat/canonical/working-line-model.ts";
			export { slotBRole } from "./src/renderer/src/features/chat/composer-slots.ts";
		`);

		mod.__resetAdmissionSignals();
		const sid = "aabbccddeeff";
		const reqId = "req-early-1";
		mod.useCanonicalSessionsStore.setState({
			drafts: {
				[sid]: {
					key: sid,
					sessionId: sid,
					pending: true,
					admissionRequestId: reqId,
					submittedText: "fast message",
					submittedAttachments: [],
				},
			},
		});
		assert.equal(
			mod.sendUnsettledForSession(
				mod.useCanonicalSessionsStore.getState().drafts,
				sid,
			),
			true,
		);

		// SSE admission.accepted unlocks composer immediately.
		mod.noteAdmissionAccepted(sid, reqId);
		assert.equal(
			mod.sendUnsettledForSession(
				mod.useCanonicalSessionsStore.getState().drafts,
				sid,
			),
			false,
		);

		// Even if finishDraft retired the row after early accept, late admission.failed restores it.
		mod.useCanonicalSessionsStore.getState().finishDraft(sid, sid);
		assert.equal(
			mod.useCanonicalSessionsStore.getState().drafts[sid],
			undefined,
		);
		mod.noteAdmissionFailed(sid, reqId, "runtime refused", "runtime_refused");
		const restored = mod.useCanonicalSessionsStore.getState().drafts[sid];
		assert.equal(restored?.submittedText, "fast message");
		assert.equal(restored?.error, "runtime refused");
		assert.equal(restored?.errorCode, "runtime_refused");
		// Classified via sendFailureCopy: explicit 422 refusal is non-retryable.
		assert.equal(restored?.errorRetry, false);

		// Once confirmDurableAdmission runs, a stale admission.failed is ignored.
		const reqId2 = "req-early-2";
		mod.useCanonicalSessionsStore.setState({
			drafts: {
				[sid]: {
					key: sid,
					sessionId: sid,
					pending: true,
					admissionRequestId: reqId2,
					submittedText: "durable message",
					submittedAttachments: [],
				},
			},
		});
		mod.noteAdmissionAccepted(sid, reqId2);
		mod.useCanonicalSessionsStore.getState().finishDraft(sid, sid);
		mod.confirmDurableAdmission(reqId2);
		mod.noteAdmissionFailed(sid, reqId2, "late stale error", "stale");
		assert.equal(
			mod.useCanonicalSessionsStore.getState().drafts[sid],
			undefined,
		);

		// Slot B shows Stop once admitted even while sendBusy flag drains.
		assert.deepEqual(
			mod.slotBRole({
				dictation: "idle",
				alive: true,
				stopping: false,
				hasPayload: false,
				refused: false,
				sendBusy: true,
				admitted: true,
				sendRecording: "idle",
			}),
			{ role: "stop", enabled: true },
		);
	} finally {
		globalThis.window = prev.window;
		globalThis.document = prev.document;
		globalThis.localStorage = prev.localStorage;
		dom.window.close();
	}
});

test("code-requests summary_only=1 endpoint shape and backward compatibility with full row arrays", async () => {
	const mod = await bundleAndImport(`
		export { desktopEndpoint, desktopRequestSchema } from "./src/shared/desktop-contract.ts";
		export { chipState, summarizeCodeRequests } from "./src/renderer/src/features/code-review/hooks/use-code-requests.ts";
	`);

	const parsedSummary = mod.desktopRequestSchema.parse({
		op: "code_requests.list",
		sessionId: "123456abcdef",
		summaryOnly: true,
	});
	assert.equal(
		mod.desktopEndpoint(parsedSummary).path,
		"/v1/desktop/sessions/123456abcdef/code-requests?summary_only=1",
	);

	const parsedFull = mod.desktopRequestSchema.parse({
		op: "code_requests.list",
		sessionId: "123456abcdef",
	});
	assert.equal(
		mod.desktopEndpoint(parsedFull).path,
		"/v1/desktop/sessions/123456abcdef/code-requests",
	);

	// New backend summary response (top 1 row returned, totals for 1,089 refs).
	const sampleRow = {
		host: "github.com",
		repo: "org/repo",
		number: 1,
		kind: "pr",
		url: "https://github.com/org/repo/pull/1",
		title: "PR 1",
		state: "open",
		relation: "opened",
		acted: [],
		mention: { first_at: 1, last_at: 2, count: 1 },
		lanes: [],
	};
	const summaryPayload = {
		revision: 5,
		rows: [sampleRow],
		tool_output_only_count: 0,
		summary_only: true,
		total_count: 1089,
		opened_count: 42,
		mentioned_count: 1047,
		attention_cause: "ci_failed",
	};
	const fromSummary = mod.chipState(
		true,
		summaryPayload.rows,
		false,
		summaryPayload,
	);
	assert.equal(fromSummary.show, true);
	assert.equal(fromSummary.count, 1089);
	assert.equal(fromSummary.opened, 42);
	assert.equal(fromSummary.mentioned, 1047);
	assert.equal(fromSummary.attention, true);
	assert.equal(fromSummary.cause, "checks failing");
	assert.equal(fromSummary.label.includes("ci_failed"), false);

	// Old backend ignores summary_only=1 and returns full rows with no summary fields.
	const legacyRows = [
		sampleRow,
		{ ...sampleRow, number: 2, relation: "mentioned" },
	];
	const fromLegacy = mod.chipState(true, legacyRows, false, {
		revision: 5,
		rows: legacyRows,
		tool_output_only_count: 0,
	});
	assert.equal(fromLegacy.count, 2);
	assert.equal(fromLegacy.opened, 1);
	assert.equal(fromLegacy.mentioned, 1);
});

test("transcript DOM window enables by default above 40 slots and honours explicit off opt-out", async () => {
	const dom = new JSDOM("<!doctype html><body></body>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		localStorage: globalThis.localStorage,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.localStorage = dom.window.localStorage;
	try {
		const {
			transcriptDomWindowEnabled,
			TRANSCRIPT_DOM_WINDOW_MIN_SLOTS,
			TRANSCRIPT_DOM_WINDOW_OVERSCAN_PX,
		} = await bundleAndImport(
			'export { transcriptDomWindowEnabled, TRANSCRIPT_DOM_WINDOW_MIN_SLOTS, TRANSCRIPT_DOM_WINDOW_OVERSCAN_PX } from "./src/renderer/src/features/chat/canonical/use-transcript-dom-window.ts";',
		);

		assert.equal(TRANSCRIPT_DOM_WINDOW_MIN_SLOTS, 40);
		assert.equal(TRANSCRIPT_DOM_WINDOW_OVERSCAN_PX, 600);
		dom.window.localStorage.removeItem("canonicalTranscriptDomWindow");
		assert.equal(transcriptDomWindowEnabled(), true);
		assert.equal(transcriptDomWindowEnabled(40), false);
		assert.equal(transcriptDomWindowEnabled(41), true);
		assert.equal(transcriptDomWindowEnabled(250), true);

		dom.window.localStorage.setItem("canonicalTranscriptDomWindow", "off");
		assert.equal(transcriptDomWindowEnabled(), false);
		assert.equal(transcriptDomWindowEnabled(250), false);

		dom.window.localStorage.setItem("canonicalTranscriptDomWindow", "on");
		assert.equal(transcriptDomWindowEnabled(10), true);
	} finally {
		globalThis.window = prev.window;
		globalThis.document = prev.document;
		globalThis.localStorage = prev.localStorage;
		dom.window.close();
	}
});

test("multipart image upload appends kind=image and encodeAttachments falls back to inline base64 when unsupported", async () => {
	const { uploadAttachment } = await bundleAndImport(
		'export { uploadAttachment } from "./src/main/attachment-upload.ts";',
		{ tsconfig: "tsconfig.node.json" },
	);
	let receivedKind = null;
	const digest = "0123456789abcdef0123456789abcdef";
	const res = await uploadAttachment({
		source: {
			kind: "bytes",
			bytes: new Uint8Array([137, 80, 78, 71]),
			mimeType: "image/png",
			name: "shot.png",
			uploadKind: "image",
		},
		backendUrl: "http://127.0.0.1:9999",
		token: "tok",
		fetchImpl: async (_url, init) => {
			const form = init.body;
			receivedKind = form.get("kind");
			return new Response(
				JSON.stringify({
					result: {
						digest,
						name: "shot.png",
						mime_type: "image/png",
						bytes: 4,
						width: 100,
						height: 80,
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		},
	});
	assert.equal(res.success, true);
	assert.equal(receivedKind, "image");
	assert.equal(res.attachment.digest, digest);
	assert.equal(res.attachment.width, 100);
	assert.equal(res.attachment.height, 80);

	// encodeAttachments: digest ref when imageRefs: true, inline data_b64 when false or upload refused.
	const prevWin = globalThis.window;
	let uploadCalls = 0;
	let shouldFail = false;
	globalThis.window = {
		api: {
			uploadAttachment: async (source) => {
				uploadCalls += 1;
				assert.equal(source.uploadKind, "image");
				if (shouldFail) {
					return { success: false, code: "refused", error: "old server" };
				}
				return {
					success: true,
					attachment: {
						digest,
						name: "shot.png",
						mime_type: "image/png",
						bytes: 4,
						path: null,
						stored_path: null,
					},
				};
			},
		},
	};
	try {
		const { encodeAttachments } = await bundleAndImport(
			'export { encodeAttachments } from "./src/renderer/src/features/chat/utils/attachment-encode.ts";',
		);
		const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
		const refRes = await encodeAttachments([dataUrl], "hi", {
			imageRefs: true,
		});
		assert.equal(uploadCalls, 1);
		assert.deepEqual(refRes.images, [
			{ digest, mime_type: "image/png", bytes: 4 },
		]);

		// Older backend (imageRefs: false) sends inline data_b64 with zero uploads.
		const inlineRes = await encodeAttachments([dataUrl], "hi", {
			imageRefs: false,
		});
		assert.equal(uploadCalls, 1);
		assert.equal(inlineRes.images[0].data_b64, "iVBORw0KGgo=");

		// Upload refusal falls back transparently to inline data_b64.
		shouldFail = true;
		const fallbackRes = await encodeAttachments([dataUrl], "hi", {
			imageRefs: true,
		});
		assert.equal(uploadCalls, 2);
		assert.equal(fallbackRes.images[0].data_b64, "iVBORw0KGgo=");
	} finally {
		globalThis.window = prevWin;
	}
});

test("B1/D3: admission.accepted preserves background retries, reports HTTP failure without SSE, and isolates concurrent drafts", async () => {
	const dom = new JSDOM("<!doctype html><body></body>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		localStorage: globalThis.localStorage,
	};
	let attempts = 0;
	let rejectMode = "busy-then-500";
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.localStorage = dom.window.localStorage;
	const mod = await bundleAndImport(`
		export {
			useCanonicalSessionsStore,
			admitChatDraft,
			noteAdmissionAccepted,
			noteAdmissionFailed,
			confirmDurableAdmission,
			paneDraftKey,
			SEND_FAILURE_COPY,
			__resetAdmissionSignals,
		} from "./src/renderer/src/shared/store/canonical-sessions-store.ts";
		export { sendAdmittedForSession, sendUnsettledForSession } from "./src/renderer/src/features/chat/canonical/working-line-model.ts";
	`);
	dom.window.api = {
		desktop: {
			request: async (req) => {
				if (req.op === "sessions.message") {
					attempts += 1;
					if (attempts === 1) {
						// Backend publishes admission.accepted before engaging the runtime.
						mod.noteAdmissionAccepted(req.sessionId, req.requestId);
						if (rejectMode === "busy-then-500") {
							return {
								status: 503,
								body: {
									detail: {
										code: "runtime_busy",
										message: "busy",
										retry_after_ms: 1,
									},
								},
							};
						}
					}
					if (rejectMode === "busy-then-500") {
						return {
							status: 500,
							body: { detail: "daemon crashed" },
						};
					}
					return { status: 200, body: { result: { ok: true } } };
				}
				return { status: 200, body: { result: {} } };
			},
		},
	};
	try {
		mod.__resetAdmissionSignals();
		const sid = "112233445566";
		mod.useCanonicalSessionsStore.setState({
			drafts: {},
			sessions: [{ id: sid, cwd: "/tmp", title: "test" }],
			validatingSessionId: null,
		});
		const key = `send:${sid}`;
		const returnedId = await mod.admitChatDraft(
			key,
			{
				text: "first msg",
				attachments: [],
				images: [],
				mode: "prompt",
				cwd: "/tmp",
			},
			sid,
		);
		assert.equal(returnedId, sid);
		// Duplicate submission of the exact same unconfirmed early-admitted message is blocked.
		const dup = await mod.admitChatDraft(
			key,
			{
				text: "first msg",
				attachments: [],
				images: [],
				mode: "prompt",
				cwd: "/tmp",
			},
			sid,
		);
		assert.equal(dup, null);
		// Composer unlocked and Stop reachable via sendAdmittedForSession.
		assert.equal(
			mod.sendUnsettledForSession(
				mod.useCanonicalSessionsStore.getState().drafts,
				sid,
			),
			false,
		);
		// Wait for background withBusyResends retry (attempt 2 -> 500 with NO SSE admission.failed).
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.ok(attempts >= 2, `expected retry after 503, got ${attempts}`);
		const draftsAfterHttpFail = mod.useCanonicalSessionsStore.getState().drafts;
		const failedDraft = draftsAfterHttpFail[key];
		assert.ok(
			failedDraft?.error,
			"terminal HTTP failure must surface without SSE",
		);
		assert.equal(failedDraft?.errorRetry, true);

		// Concurrent req-2 on send:<sid> must NEVER be clobbered by late req-1 failure,
		// and req-2 finishDraft must preserve req-1's per-request error row.
		mod.__resetAdmissionSignals();
		mod.useCanonicalSessionsStore.setState({
			drafts: {
				[key]: {
					key,
					sessionId: sid,
					pending: true,
					admissionRequestId: "req-1",
					submittedText: "First message",
					submittedAttachments: [],
				},
			},
		});
		mod.noteAdmissionAccepted(sid, "req-1");
		assert.equal(
			mod.sendAdmittedForSession(
				mod.useCanonicalSessionsStore.getState().drafts,
				sid,
			),
			true,
		);
		mod.useCanonicalSessionsStore.setState({
			drafts: {
				[key]: {
					key,
					sessionId: sid,
					pending: true,
					admissionRequestId: "req-2",
					submittedText: "Second follow-up",
					submittedAttachments: [],
				},
			},
		});
		mod.noteAdmissionFailed(sid, "req-1", "Worker refused req-1", "refused");
		const duringReq2 = mod.useCanonicalSessionsStore.getState().drafts;
		assert.equal(duringReq2[key]?.admissionRequestId, "req-2");
		assert.equal(duringReq2[key]?.pending, true);
		const perReqKey = `send:${sid}:req-1`;
		assert.equal(duringReq2[perReqKey]?.submittedText, "First message");
		assert.equal(duringReq2[perReqKey]?.errorRetry, false);

		// Busy code classifies as retryable via sendFailureCopy.
		mod.useCanonicalSessionsStore.getState().finishDraft(key, sid);
		const afterReq2 = mod.useCanonicalSessionsStore.getState().drafts;
		assert.equal(afterReq2[key], undefined);
		assert.equal(afterReq2[perReqKey]?.submittedText, "First message");
		assert.equal(mod.paneDraftKey(null, sid, afterReq2), perReqKey);

		// R2-M1: Late admission.failed settled on a draft must NOT leave a stale
		// verdict that blocks Retry #1 (replay === true) from sending HTTP.
		mod.__resetAdmissionSignals();
		rejectMode = "ok";
		attempts = 0;
		const failReqId = "req-late-retry";
		mod.useCanonicalSessionsStore.setState({
			drafts: {
				[key]: {
					key,
					sessionId: sid,
					pending: false,
					earlyAdmitted: true,
					createRequestId: "c-1",
					admissionRequestId: failReqId,
					submittedText: "retry me",
					submittedAttachments: [],
				},
			},
		});
		mod.noteAdmissionFailed(
			sid,
			failReqId,
			"Temporary failure",
			"runtime_busy",
		);
		assert.equal(
			mod.useCanonicalSessionsStore.getState().drafts[key]?.error,
			mod.SEND_FAILURE_COPY.busy,
		);
		assert.equal(
			mod.useCanonicalSessionsStore.getState().drafts[key]?.errorRetry,
			true,
		);
		const retryResult = await mod.admitChatDraft(
			key,
			{
				text: "retry me",
				attachments: [],
				images: [],
				mode: "prompt",
				cwd: "/tmp",
			},
			sid,
		);
		assert.equal(retryResult, sid);
		assert.equal(
			attempts,
			1,
			"Retry #1 after late admission.failed must dispatch HTTP immediately",
		);

		// Out-of-order early admission.failed (no draft settled yet, replay === false)
		// still fails immediately via prior verdict with zero HTTP attempts.
		mod.__resetAdmissionSignals();
		attempts = 0;
		const earlyFailId = "req-prior-fail";
		mod.useCanonicalSessionsStore.setState({ drafts: {} });
		mod.noteAdmissionFailed(sid, earlyFailId, "Refused early", "runtime_busy");
		mod.useCanonicalSessionsStore.setState({
			drafts: {
				[key]: {
					key,
					sessionId: sid,
					pending: false,
					createRequestId: "c-2",
					admissionRequestId: earlyFailId,
				},
			},
		});
		await assert.rejects(
			() =>
				mod.admitChatDraft(
					key,
					{
						text: "fresh msg",
						attachments: [],
						images: [],
						mode: "prompt",
						cwd: "/tmp",
					},
					sid,
				),
			REFUSED_EARLY_RE,
		);
		assert.equal(attempts, 0, "prior failed verdict must not dispatch HTTP");
	} finally {
		globalThis.window = prev.window;
		globalThis.document = prev.document;
		globalThis.localStorage = prev.localStorage;
		dom.window.close();
	}
});

test("D1/M3/M1: blob previews preserve filenames without UUID/probeFiles, never evict active chips, revoke on remove, and persist digest refs", async () => {
	const dom = new JSDOM("<!doctype html><body></body>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		localStorage: globalThis.localStorage,
		createObjectURL: URL.createObjectURL,
		revokeObjectURL: URL.revokeObjectURL,
	};
	let seq = 0;
	const revoked = [];
	URL.createObjectURL = () => `blob:file:///uuid-${++seq}`;
	URL.revokeObjectURL = (url) => {
		revoked.push(url);
	};
	let probed = 0;
	const digest = "abcdef0123456789abcdef0123456789";
	dom.window.api = {
		probeFiles: async () => {
			probed += 1;
			return [];
		},
		uploadAttachment: async () => ({
			success: true,
			attachment: {
				digest,
				name: "release-screenshot.png",
				mime_type: "image/png",
				bytes: 4,
				path: null,
				stored_path: null,
			},
		}),
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.localStorage = dom.window.localStorage;
	try {
		const mod = await bundleAndImport(`
			export {
				stageImagePreviewUpload,
				stagedImagePreviewPromise,
				stagedImagePreviewName,
				stagedImagePreviewSize,
				encodeAttachments,
				__resetStagedImagePreviews,
			} from "./src/renderer/src/features/chat/utils/attachment-encode.ts";
			export { getFileName } from "./src/renderer/src/features/chat/utils/get-file-name.ts";
			export { mimeTypeForPath } from "./src/renderer/src/features/chat/utils/file-kind.ts";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store.ts";
		`);
		mod.__resetStagedImagePreviews();
		const namedFile = new File(
			[new Uint8Array([137, 80, 78, 71])],
			"release-screenshot.png",
			{ type: "image/png" },
		);
		const firstUrl = mod.stageImagePreviewUpload(namedFile);
		assert.equal(
			mod.stagedImagePreviewName(firstUrl),
			"release-screenshot.png",
		);
		assert.equal(mod.getFileName(firstUrl), "release-screenshot.png");
		assert.equal(mod.mimeTypeForPath(firstUrl), "image/png");
		assert.equal(mod.stagedImagePreviewSize(firstUrl), 4);

		// Unnamed clipboard paste returns null explicit name (so preview hides UUID).
		const unnamedFile = new File([new Uint8Array([1, 2, 3])], "", {
			type: "image/webp",
		});
		const unnamedUrl = mod.stageImagePreviewUpload(unnamedFile);
		assert.equal(mod.stagedImagePreviewName(unnamedUrl), null);
		assert.equal(mod.mimeTypeForPath(unnamedUrl), "image/webp");

		// 33rd paste must NOT evict still-pinned active first chip (M3).
		for (let i = 0; i < 35; i += 1) {
			mod.stageImagePreviewUpload(
				new File([new Uint8Array([i])], `img-${i}.png`, {
					type: "image/png",
				}),
			);
		}
		assert.equal(revoked.includes(firstUrl), false);

		// Real AttachmentsPreview SSR render verifies <img> thumbnail, no raw UUID, no probeFiles (D1).
		const uiBuild = await build({
			stdin: {
				contents: `
					import React from "react";
					import { renderToStaticMarkup } from "react-dom/server";
					import { AttachmentsPreview } from "./src/renderer/src/features/chat/components/attachments-preview.tsx";
					import { stageImagePreviewUpload, __resetStagedImagePreviews } from "./src/renderer/src/features/chat/utils/attachment-encode.ts";
					export function renderBlobChip(file) {
						__resetStagedImagePreviews();
						const url = stageImagePreviewUpload(file);
						const html = renderToStaticMarkup(
							React.createElement(AttachmentsPreview, {
								attachments: [{ id: "c1", path: url, mimeType: file.type, bytes: file.size, name: file.name || undefined }],
								onRemove: () => {},
							}),
						);
						__resetStagedImagePreviews();
						return { url, html };
					}
				`,
				resolveDir: process.cwd(),
			},
			bundle: true,
			format: "cjs",
			platform: "node",
			tsconfig: "tsconfig.app.json",
			external: ["react", "react-dom", "react-dom/server"],
			write: false,
			define: {
				"import.meta.env": "{}",
				"import.meta.env.DEV": "false",
			},
		});
		const uiExports = {};
		const uiModule = { exports: uiExports };
		new Function("require", "module", "exports", uiBuild.outputFiles[0].text)(
			require,
			uiModule,
			uiExports,
		);
		const uiMod = uiModule.exports;
		const rendered = uiMod.renderBlobChip(namedFile);
		assert.ok(
			rendered.html.includes("<img") && rendered.html.includes(rendered.url),
			`expected <img> thumbnail with blob src, got: ${rendered.html.slice(0, 300)}`,
		);
		assert.equal(rendered.html.includes("OCTE"), false);
		assert.equal(rendered.html.includes("Preview failed"), false);
		const renderedUnnamed = uiMod.renderBlobChip(unnamedFile);
		assert.equal(
			renderedUnnamed.html.includes("<img") &&
				renderedUnnamed.html.includes(renderedUnnamed.url),
			true,
			"unnamed clipboard paste must also render image tile",
		);
		const unnamedTree = JSDOM.fragment(renderedUnnamed.html);
		assert.equal((unnamedTree.textContent ?? "").includes("uuid-"), false);
		for (const el of unnamedTree.querySelectorAll("*")) {
			for (const attr of ["title", "alt", "aria-label"]) {
				assert.equal(
					(el.getAttribute(attr) ?? "").includes("uuid-"),
					false,
					`attribute ${attr} must not leak raw blob UUID`,
				);
			}
		}

		// Unknown/revoked blob URL fails as kind: "read", never kind: "path".
		const unknownRes = await mod.encodeAttachments(
			["blob:file:///missing-id"],
			"hi",
			{ imageRefs: true },
		);
		assert.equal(unknownRes.files.length, 0);
		assert.equal(unknownRes.failures[0]?.kind, "read");

		// Persist resolved digest back onto staged chip -> partialize rewrites to artifact:<digest> (~120 B).
		const ref = await mod.stagedImagePreviewPromise(firstUrl);
		assert.equal(ref?.digest, digest);
		const inputStore = mod.useConversationInputStore.getState();
		inputStore.addAttachment("sess-1", {
			id: "chip-1",
			path: firstUrl,
			mimeType: "image/png",
			bytes: 4,
			name: "release-screenshot.png",
		});
		inputStore.updateAttachment("sess-1", "chip-1", { digest: ref.digest });
		const partialize =
			mod.useConversationInputStore.persist.getOptions().partialize;
		const persisted = partialize(mod.useConversationInputStore.getState());
		assert.equal(
			persisted.inputByConversation["sess-1"].attachments[0].path,
			`artifact:${digest}`,
		);
		assert.equal(
			persisted.inputByConversation["sess-1"].attachments[0].digest,
			digest,
		);

		// Removing chip revokes its blob URL immediately.
		inputStore.removeAttachment("sess-1", "chip-1");
		assert.equal(revoked.includes(firstUrl), true);
		assert.equal(probed, 0);
		mod.__resetStagedImagePreviews();
	} finally {
		URL.createObjectURL = prev.createObjectURL;
		URL.revokeObjectURL = prev.revokeObjectURL;
		globalThis.window = prev.window;
		globalThis.document = prev.document;
		globalThis.localStorage = prev.localStorage;
		dom.window.close();
	}
});

test("B2: seedEntryEstimates clamps 0-height hidden measurements so buildHeightIndex never throws", async () => {
	const { seedEntryEstimates, buildHeightIndex } = await bundleAndImport(`
		export { seedEntryEstimates, buildHeightIndex } from "./src/renderer/src/features/chat/canonical/transcript-dom-window.ts";
	`);
	const entries = [
		{
			key: "e1",
			recordIds: ["r1"],
			signature: "s1",
			estimate: 40,
			estimateKind: "user",
			gapPx: 32,
		},
		{
			key: "e2",
			recordIds: ["r2"],
			signature: "s2",
			estimate: 40,
			estimateKind: "user",
			gapPx: 0,
		},
	];
	const measured = new Map([
		["e1", { signature: "s1", width: 800, height: 0, kind: "user", gap: 32 }],
	]);
	const seeded = seedEntryEstimates(entries, measured, new Map(), 800);
	assert.ok(seeded.every((entry) => entry.estimate >= 0));
	const prefix = buildHeightIndex(seeded, measured, 800);
	assert.equal(prefix.length, 3);
	assert.ok(prefix[2] >= prefix[1] && prefix[1] >= prefix[0]);
});

test("B4/D4: localizeAttentionCause maps wire tokens, ignores open/unknown, and rail shows total_count when split absent", async () => {
	const mod = await bundleAndImport(`
		export { localizeAttentionCause } from "./src/renderer/src/features/code-review/code-review-model.ts";
		export { chipState, summarizeCodeRequests } from "./src/renderer/src/features/code-review/hooks/use-code-requests.ts";
		export { codeRailLabels } from "./src/renderer/src/shared/components/navigation/panel-rail-model.ts";
	`);
	assert.equal(mod.localizeAttentionCause("findings_open"), "findings open");
	assert.equal(mod.localizeAttentionCause("ci_failed"), "checks failing");
	assert.equal(
		mod.localizeAttentionCause("changes_requested"),
		"findings open",
	);
	assert.equal(
		mod.localizeAttentionCause("unresolved_threads"),
		"findings open",
	);
	assert.equal(
		mod.localizeAttentionCause("findings_open · ci_failed"),
		"findings open · checks failing",
	);
	assert.equal(mod.localizeAttentionCause("open"), null);
	assert.equal(mod.localizeAttentionCause("unknown_future_token"), null);
	assert.equal(mod.localizeAttentionCause(null), null);

	// Green open PRs (`attention_cause: "open"`) must NOT raise attention dot.
	const healthy = mod.chipState(true, [], false, {
		revision: 1,
		rows: [],
		tool_output_only_count: 0,
		summary_only: true,
		total_count: 42,
		opened_count: 3,
		mentioned_count: 39,
		attention_cause: "open",
	});
	assert.equal(healthy.attention, false);
	assert.equal(healthy.cause, null);
	assert.equal(healthy.opened, 3);
	assert.equal(healthy.mentioned, 39);

	// Summary payload lacking opened_count/mentioned_count surfaces total_count honestly.
	const legacySummary = mod.summarizeCodeRequests({
		revision: 1,
		rows: [
			{
				host: "github.com",
				repo: "o/r",
				number: 1,
				kind: "pr",
				url: "https://github.com/o/r/pull/1",
				title: "PR 1",
				state: "open",
				relation: "opened",
				acted: [],
				mention: { first_at: 1, last_at: 2, count: 1 },
				lanes: [],
			},
		],
		tool_output_only_count: 0,
		summary_only: true,
		total_count: 1089,
		attention_cause: "findings_open",
	});
	assert.equal(legacySummary.opened, 0);
	assert.equal(legacySummary.mentioned, 0);
	assert.equal(legacySummary.total, 1089);
	assert.equal(legacySummary.cause, "findings open");
	const rail = mod.codeRailLabels(
		false,
		legacySummary.opened,
		legacySummary.mentioned,
		legacySummary.cause,
		null,
		legacySummary.total,
	);
	assert.ok(rail.tooltip.includes("1089"));
	assert.ok(rail.tooltip.includes("findings open"));
	assert.equal(rail.tooltip.includes("1 opened"), false);
});

test("m2: SseRecordScanner enforces maxFrameBytes on single-chunk terminated records", async () => {
	const { SseRecordScanner } = await bundleAndImport(
		'export { SseRecordScanner } from "./src/main/desktop-stream.ts";',
		{ tsconfig: "tsconfig.node.json" },
	);
	const scanner = new SseRecordScanner(32);
	const records = [];
	const status = scanner.push(`data: ${"x".repeat(64)}\n\n`, (lines) => {
		records.push(lines);
	});
	assert.equal(status, "overflow");
	assert.equal(records.length, 0);
});

test("m5: desktop-ipc isolates abort requests across id-less senders by object identity", async () => {
	const handlers = new Map();
	const listeners = new Map();
	const electronStub = {
		name: "electron-stub-m5",
		setup(b) {
			b.onResolve({ filter: ELECTRON_SPEC_RE }, () => ({
				path: "electron",
				namespace: "stub-m5",
			}));
			b.onLoad({ filter: ANY_RE, namespace: "stub-m5" }, () => ({
				contents: `
					export const ipcMain = {
						handle: (channel, fn) => globalThis.__testHandlers.set(channel, fn),
						on: (channel, fn) => globalThis.__testListeners.set(channel, fn),
					};
					export const shell = { openExternal: async () => {} };
				`,
				loader: "js",
			}));
		},
	};
	globalThis.__testHandlers = handlers;
	globalThis.__testListeners = listeners;
	try {
		const { registerDesktopIPC } = await bundleAndImport(
			'export { registerDesktopIPC } from "./src/main/desktop-ipc.ts";',
			{ tsconfig: "tsconfig.node.json", plugins: [electronStub] },
		);
		const originUrl = "http://127.0.0.1:5173/index.html";
		const mainFrame = { url: originUrl };
		const senderA = {
			mainFrame,
			once: () => {},
			on: () => {},
			isDestroyed: () => false,
		};
		const senderB = {
			mainFrame,
			once: () => {},
			on: () => {},
			isDestroyed: () => false,
		};
		let capturedSignal = null;
		let resolveReq;
		registerDesktopIPC(
			() => ({
				webContents: senderA,
				isDestroyed: () => false,
				isVisible: () => true,
				isMinimized: () => false,
				isFocused: () => true,
			}),
			originUrl,
			(_input, signal) => {
				capturedSignal = signal;
				return new Promise((resolve) => {
					resolveReq = resolve;
				});
			},
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			() => [
				{
					window: { webContents: senderB, isDestroyed: () => false },
					url: originUrl,
				},
			],
		);
		const handle = handlers.get("desktop-request");
		const onAbort = listeners.get("desktop-request-abort");
		const pending = handle(
			{ sender: senderA, senderFrame: mainFrame },
			{ op: "sessions.list" },
			"req_iso_1",
		);
		onAbort({ sender: senderB, senderFrame: mainFrame }, "req_iso_1");
		assert.equal(capturedSignal?.aborted, false);
		onAbort({ sender: senderA, senderFrame: mainFrame }, "req_iso_1");
		assert.equal(capturedSignal?.aborted, true);
		resolveReq({ status: 200, body: {} });
		await pending;
	} finally {
		globalThis.__testHandlers = undefined;
		globalThis.__testListeners = undefined;
	}
});

test("R2-B1: encodeAttachments reports image overflow accurately when short-circuiting staged blob/artifact images", async () => {
	const prev = {
		window: globalThis.window,
		createObjectURL: URL.createObjectURL,
		revokeObjectURL: URL.revokeObjectURL,
	};
	let seq = 0;
	URL.createObjectURL = () => `blob:file:///overflow-${++seq}`;
	URL.revokeObjectURL = () => {};
	globalThis.window = {
		api: {
			uploadAttachment: async () => ({
				success: true,
				attachment: {
					digest: "0123456789abcdef0123456789abcdef",
					name: "img.png",
					mime_type: "image/png",
					bytes: 3,
					path: null,
					stored_path: null,
				},
			}),
		},
	};
	try {
		const mod = await bundleAndImport(`
			export {
				stageImagePreviewUpload,
				encodeAttachments,
				__resetStagedImagePreviews,
			} from "./src/renderer/src/features/chat/utils/attachment-encode.ts";
			export { DESKTOP_MESSAGE_MAX_IMAGES } from "./src/shared/desktop-contract.ts";
		`);
		mod.__resetStagedImagePreviews();
		const total = mod.DESKTOP_MESSAGE_MAX_IMAGES + 2;
		const blobUrls = [];
		for (let i = 0; i < total; i += 1) {
			blobUrls.push(
				mod.stageImagePreviewUpload(
					new File([new Uint8Array([1, 2, i])], `shot-${i}.png`, {
						type: "image/png",
					}),
				),
			);
		}
		const blobResult = await mod.encodeAttachments(blobUrls, "too many", {
			imageRefs: true,
		});
		assert.equal(blobResult.overflow, 2);

		const artifactPaths = Array.from(
			{ length: total },
			(_, i) => `artifact:${String(i).padStart(32, "0")}`,
		);
		const artifactResult = await mod.encodeAttachments(
			artifactPaths,
			"too many refs",
			{ imageRefs: true },
		);
		assert.equal(artifactResult.overflow, 2);
		mod.__resetStagedImagePreviews();
	} finally {
		URL.createObjectURL = prev.createObjectURL;
		URL.revokeObjectURL = prev.revokeObjectURL;
		globalThis.window = prev.window;
	}
});

test("D11: earlyAdmitted draft is excluded from unsent/held/unresolved status until a real failure clears earlyAdmitted", async () => {
	const dom = new JSDOM("<!doctype html><body></body>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		localStorage: globalThis.localStorage,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.localStorage = dom.window.localStorage;
	try {
		const mod = await bundleAndImport(`
			export {
				useCanonicalSessionsStore,
				noteAdmissionFailed,
				__resetAdmissionSignals,
			} from "./src/renderer/src/shared/store/canonical-sessions-store.ts";
			export { unsentSessionIds } from "./src/renderer/src/features/chat/draft-rows.ts";
			export { heldSendClaims } from "./src/renderer/src/features/chat/draft-resolution.ts";
		`);
		mod.__resetAdmissionSignals();
		const sid = "aabbcc112233";
		const reqId = "req-early-ok";
		const earlyKey = `send:${sid}:${reqId}`;
		mod.useCanonicalSessionsStore.setState({
			drafts: {
				[earlyKey]: {
					key: earlyKey,
					sessionId: sid,
					createRequestId: "c-d11",
					admissionRequestId: reqId,
					pending: false,
					earlyAdmitted: true,
					admissionAttempted: true,
					submittedText: "Test fast admission unlock message",
					submittedAttachments: [],
				},
			},
		});
		const whileInFlight = mod.useCanonicalSessionsStore.getState().drafts;
		assert.equal(mod.unsentSessionIds(whileInFlight).has(sid), false);
		assert.equal(mod.heldSendClaims(whileInFlight).length, 0);

		// A snapshot poll while background HTTP is still in flight must NOT mark
		// the early-admitted draft undelivered.
		mod.useCanonicalSessionsStore
			.getState()
			.resolveHeldFromServer(sid, [], true);
		const afterPoll = mod.useCanonicalSessionsStore.getState().drafts[earlyKey];
		assert.equal(afterPoll?.earlyAdmitted, true);
		assert.equal(afterPoll?.undelivered, undefined);
		assert.equal(afterPoll?.error, undefined);

		// Verify chat-page.tsx guards both unresolvedRequestId and heldClaimLive.
		const chatPageSrc = require("node:fs").readFileSync(
			"src/renderer/src/features/chat/components/chat-page.tsx",
			"utf8",
		);
		assert.ok(
			chatPageSrc.includes(
				"draft?.admissionAttempted && !draft.pending && !draft.earlyAdmitted",
			),
			"unresolvedRequestId must exclude earlyAdmitted drafts",
		);
		assert.ok(
			chatPageSrc.includes(
				"draft?.admissionAttempted === true &&\n\t\tdraft.pending !== true &&\n\t\tdraft.earlyAdmitted !== true",
			),
			"heldClaimLive must exclude earlyAdmitted drafts",
		);

		// Once a real unknown-outcome failure clears earlyAdmitted, the draft surfaces normally.
		mod.noteAdmissionFailed(sid, reqId, "Lost connection", "timeout");
		const afterFail = mod.useCanonicalSessionsStore.getState().drafts;
		assert.equal(mod.unsentSessionIds(afterFail).has(sid), true);
		assert.equal(mod.heldSendClaims(afterFail).length, 1);
		assert.equal(afterFail[earlyKey]?.earlyAdmitted, false);
		assert.ok(afterFail[earlyKey]?.error);
	} finally {
		globalThis.window = prev.window;
		globalThis.document = prev.document;
		globalThis.localStorage = prev.localStorage;
		dom.window.close();
	}
});
