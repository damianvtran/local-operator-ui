import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom");

const ELECTRON_SPEC_RE = /^electron$/;
const ANY_RE = /.*/;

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

test("transcript-reducer argsByCall is non-quadratic, immutable, and capRetainedRecords bounds tail", async () => {
	const { EMPTY_TRANSCRIPT, applyEvent, capRetainedRecords } =
		await bundleAndImport(
			'export { EMPTY_TRANSCRIPT, applyEvent, capRetainedRecords } from "./src/renderer/src/features/chat/canonical/transcript-reducer.ts";',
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

	// capRetainedRecords trims durable history and marks hasMore = true.
	const durableRecords = Array.from({ length: 650 }, (_, i) => ({
		id: `u_${i}`,
		kind: "user",
		text: `turn ${i}`,
		ts: 1700000000000 + i * 1000,
		local: false,
		provisional: false,
	}));
	const full = {
		...EMPTY_TRANSCRIPT,
		records: durableRecords,
		index: new Map(durableRecords.map((r, i) => [r.id, i])),
		oldestId: "u_0",
		oldestTs: 1700000000000,
		hasMore: false,
		hydratedSpans: new Set(["span-1"]),
	};
	const capped = capRetainedRecords(full, 600, 400);
	assert.equal(capped.records.length, 400);
	assert.equal(capped.oldestId, "u_250");
	assert.equal(capped.hasMore, true);
	assert.equal(capped.hydratedSpans, undefined);
});

test("partialize strips inline data: URLs and data_b64 while preserving digest refs", async () => {
	const dom = new JSDOM("<!doctype html><body></body>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		localStorage: globalThis.localStorage,
	};
	globalThis.window = dom.window;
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
		localStorage: globalThis.localStorage,
	};
	globalThis.window = dom.window;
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
		assert.equal(restored?.errorRetry, true);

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
	assert.equal(fromSummary.cause, "ci_failed");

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
		localStorage: globalThis.localStorage,
	};
	globalThis.window = dom.window;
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
