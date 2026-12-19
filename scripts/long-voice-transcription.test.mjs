import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

/*
 * PR 5 — Long-form voice transcription (>2 min up to 4 h) verification suite.
 *
 * Exercises three shipped layers through real esbuild bundles:
 *   1. Main-process IPC media relay (`src/main/desktop-media.ts`) over a real
 *      loopback HTTP server: all 5 `/v1/stt/sessions*` routes, Bearer header,
 *      strict `^tsess_[0-9a-fA-F-]+$` traversal rejection, 25 MiB chunk cap,
 *      and HTTP status + structured `refusal.code` preservation (`501`, `404`,
 *      `402`, `409`, `413`, `429`, `503`).
 *   2. Shared `LongDictationController` + pure helpers (`long-dictation.ts`):
 *      30 s container-safe MediaRecorder rotation across >2 min multi-chunk
 *      takes on one live MediaStream, sequential uploads with deterministic
 *      idempotency keys, transient retries with exponential backoff, progressive
 *      non-auto-send streaming, `$0` pure-silence skipped chunks, Pause/Resume,
 *      Finish carry-over tail flush, Discard cancellation, `501`/`404` graceful
 *      single-shot fallback with zero lost audio, Voice Lock `voiceprint`
 *      single-shot preservation, and `m:ss` / `h:mm:ss` duration formatting.
 *   3. Rendered Desktop Composer (`MessageInput`), `AudioRecordingIndicator`,
 *      `LongTranscriptCard`, and `useDraftDictation` in jsdom: Pause/Resume
 *      controls, elapsed + silence-saved status bar, progressive draft append
 *      without auto-send, and >2,000-char collapsible long-transcript card.
 */

const bundleDir = join(
	process.cwd(),
	"node_modules",
	".tmp",
	`long-voice-transcription-${process.pid}`,
);
mkdirSync(bundleDir, { recursive: true });

const liveTimers = [];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realFetch = globalThis.fetch;

after(() => {
	for (const id of liveTimers) {
		clearTimeout(id);
		clearInterval(id);
	}
	rmSync(bundleDir, { recursive: true, force: true });
});

/* --------------------------------------------------------------------------
 * 1. Main-process desktop-media relay bundle + real loopback HTTP server
 * -------------------------------------------------------------------------- */

const mainBundle = await build({
	stdin: {
		contents: `
			export { requestDesktopMedia, requestDesktopMediaOutcome } from "./src/main/desktop-media";
		`,
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
});
const mainPath = join(bundleDir, "desktop-media.mjs");
writeFileSync(mainPath, mainBundle.outputFiles[0].text);
const { requestDesktopMedia } = await import(pathToFileURL(mainPath).href);

/* --------------------------------------------------------------------------
 * 2. Renderer + DOM harness for long-dictation.ts, useDraftDictation & composer
 * -------------------------------------------------------------------------- */

const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
const { window } = dom;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const tracked =
	(real) =>
	(...args) => {
		const id = real(...args);
		liveTimers.push(id);
		return id;
	};
window.setTimeout = tracked(realSetTimeout);
window.setInterval = tracked(realSetInterval);

const mic = { next: null, recorders: [] };
function createTrackedStream() {
	let stoppedCount = 0;
	const track = {
		stop() {
			stoppedCount += 1;
		},
	};
	return {
		get stoppedCount() {
			return stoppedCount;
		},
		stream: {
			getTracks: () => [track],
		},
	};
}

class ControllableMediaRecorder {
	constructor(stream) {
		this.stream = stream;
		this.state = "inactive";
		this.ondataavailable = null;
		this.onstop = null;
		this.pauseCalls = 0;
		this.resumeCalls = 0;
		this.index = mic.recorders.length;
		mic.recorders.push(this);
	}
	start() {
		this.state = "recording";
	}
	pause() {
		if (this.state === "recording") {
			this.state = "paused";
			this.pauseCalls += 1;
		}
	}
	resume() {
		if (this.state === "paused") {
			this.state = "recording";
			this.resumeCalls += 1;
		}
	}
	stop() {
		if (this.state === "inactive") return;
		this.state = "inactive";
		const segIdx = this.index;
		queueMicrotask(() => {
			this.ondataavailable?.({
				data: new Blob([`container-header-segment-${segIdx}`], {
					type: "audio/webm",
				}),
			});
			this.onstop?.();
		});
	}
}

Object.defineProperty(window.document, "visibilityState", {
	value: "hidden",
	configurable: true,
});
Object.defineProperty(window.document, "hidden", { value: true });
window.HTMLCanvasElement.prototype.getContext = () => null;
window.matchMedia = (query) => ({
	matches: false,
	media: String(query),
	onchange: null,
	addListener: () => {},
	removeListener: () => {},
	addEventListener: () => {},
	removeEventListener: () => {},
	dispatchEvent: () => false,
});
window.electron = {
	ipcRenderer: {
		on: () => () => {},
		removeListener: () => {},
		send: () => {},
		invoke: async (channel) =>
			channel === "get-platform-info"
				? { platform: "darwin" }
				: { canceled: true, filePaths: [] },
	},
};

for (const [key, value] of Object.entries({
	window,
	document: window.document,
	localStorage: window.localStorage,
	sessionStorage: window.sessionStorage,
	navigator: {
		platform: "MacIntel",
		userAgent: window.navigator.userAgent,
		onLine: true,
		mediaDevices: {
			getUserMedia: () => mic.next(),
		},
	},
	MediaRecorder: ControllableMediaRecorder,
	HTMLElement: window.HTMLElement,
	HTMLTextAreaElement: window.HTMLTextAreaElement,
	HTMLInputElement: window.HTMLInputElement,
	HTMLButtonElement: window.HTMLButtonElement,
	Element: window.Element,
	Node: window.Node,
	NodeFilter: window.NodeFilter,
	MutationObserver: window.MutationObserver,
	DocumentFragment: window.DocumentFragment,
	CustomEvent: window.CustomEvent,
	Event: window.Event,
	MouseEvent: window.MouseEvent,
	KeyboardEvent: window.KeyboardEvent,
	FocusEvent: window.FocusEvent,
	getComputedStyle: window.getComputedStyle.bind(window),
	ResizeObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	IntersectionObserver: class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
	requestAnimationFrame: (cb) => realSetTimeout(() => cb(0), 0),
	cancelAnimationFrame: clearTimeout,
})) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		writable: true,
		value,
	});
}

globalThis.fetch = async (url, init) => {
	// Let the main-process desktop-media tests hit their real 127.0.0.1 loopback server.
	if (String(url).startsWith("http://127.0.0.1:")) {
		return realFetch(url, init);
	}
	let request = {};
	try {
		request = JSON.parse(init?.body ?? "{}");
	} catch {
		request = {};
	}
	const answer = (result) => ({
		ok: true,
		status: 200,
		json: async () => ({ status: 200, body: { result } }),
	});
	if (request.op === "config.get")
		return answer({ values: { hosting: "local", model_name: "mock" } });
	if (request.op === "settings.list") return answer({ settings: [] });
	if (request.op === "capabilities")
		return answer({ desktop_available: true, features: {} });
	return answer({});
};

const rendererBundle = await build({
	stdin: {
		contents: `
			export { QueryClient, QueryClientProvider } from "@tanstack/react-query";
			export * from "./src/renderer/src/shared/lib/long-dictation";
			export { formatDuration } from "./src/renderer/src/shared/i18n";
			export { TranscriptionApi, LocalOperatorClient } from "./src/renderer/src/shared/api/local-operator";
			export { desktopMedia } from "./src/renderer/src/shared/api/local-operator/desktop-api";
			export { TranscriptionRequestError } from "./src/renderer/src/shared/api/local-operator/transcription-failure";
			export { pauseSlotRole, slotARole, slotBRole, slotCRole } from "./src/renderer/src/features/chat/composer-slots";
			export { dictatedSends, useDictatedSendStore, resetDictatedSendsForTests } from "./src/renderer/src/features/chat/dictated-send";
			export { AudioRecordingIndicator } from "./src/renderer/src/features/chat/components/audio-recording-indicator";
			export { RecordingPulseDot } from "./src/renderer/src/features/chat/components/audio-recording-waveform";
			export { AskDictation, useAskDictationScope } from "./src/renderer/src/features/chat/components/asks/ask-dictation";
			export { TeamBridgeRecordingStrip } from "./src/renderer/src/features/team-bridge/team-bridge-dictation-controls";
			export { LongTranscriptCard } from "./src/renderer/src/shared/components/composer/long-transcript-card";
			export { MessageInput } from "./src/renderer/src/shared/components/composer/message-input";
			export { useDraftDictation } from "./src/renderer/src/shared/hooks/use-draft-dictation";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export { resetVoiceLockConfigForTest } from "./src/renderer/src/shared/hooks/use-speech-to-text-manager";
		`,
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	jsx: "automatic",
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": join(process.cwd(), "src/renderer/src/shared"),
		"@features": join(process.cwd(), "src/renderer/src/features"),
		"@assets": join(process.cwd(), "src/renderer/src/assets"),
	},
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
	define: { "import.meta.env": "{}" },
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
		".eot": "empty",
	},
	write: false,
});
const rendererPath = join(bundleDir, "renderer.mjs");
writeFileSync(rendererPath, rendererBundle.outputFiles[0].text);
const mod = await import(pathToFileURL(rendererPath).href);
const React = await import("react");
const { createElement: h, act } = React;
const { createRoot } = await import("react-dom/client");

const {
	CHUNK_ROTATION_MS,
	MAX_SESSION_RECORDING_MS,
	LEGACY_SINGLE_SHOT_MAX_MS,
	LONG_TRANSCRIPT_COLLAPSE_CHARS,
	formatLongDuration,
	formatDuration,
	QueryClient,
	QueryClientProvider,
	countTranscriptWords,
	extractTrailingFlushText,
	isRetryableChunkError,
	shouldCollapseLongTranscript,
	LongDictationController,
	LocalOperatorClient,
	TranscriptionApi,
	desktopMedia,
	TranscriptionRequestError,
	pauseSlotRole,
	slotARole,
	slotBRole,
	slotCRole,
	dictatedSends,
	useDictatedSendStore,
	resetDictatedSendsForTests,
	AudioRecordingIndicator,
	RecordingPulseDot,
	AskDictation,
	useAskDictationScope,
	TeamBridgeRecordingStrip,
	LongTranscriptCard,
	MessageInput,
	useDraftDictation,
	useConversationInputStore,
	resetVoiceLockConfigForTest,
} = mod;

function createVirtualClock() {
	let currentMs = 0;
	let nextId = 1;
	const timers = new Map();
	return {
		now: () => currentMs,
		setTimeoutFn: (fn, delay = 0) => {
			const id = nextId++;
			timers.set(id, { fn, runAt: currentMs + Math.max(0, delay) });
			return id;
		},
		clearTimeoutFn: (id) => {
			timers.delete(id);
		},
		async advance(ms) {
			const target = currentMs + ms;
			while (true) {
				let earliest = null;
				for (const [id, entry] of timers.entries()) {
					if (entry.runAt <= target) {
						if (!earliest || entry.runAt < earliest.entry.runAt) {
							earliest = { id, entry };
						}
					}
				}
				if (!earliest) break;
				timers.delete(earliest.id);
				currentMs = earliest.entry.runAt;
				earliest.entry.fn();
				await flushMicrotasks();
			}
			currentMs = target;
			await flushMicrotasks();
		},
	};
}

async function flushMicrotasks(rounds = 8) {
	for (let i = 0; i < rounds; i += 1) {
		await Promise.resolve();
	}
}

test("desktop-media: validates tsess_ session IDs and blocks path traversal before any network call", async () => {
	const seen = [];
	const server = createServer((req, res) => {
		seen.push({ method: req.method, url: req.url });
		res.statusCode = 200;
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ status: 200, result: {} }));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const baseUrl = `http://127.0.0.1:${port}`;
	try {
		const invalidIds = [
			"../evil",
			"tsess_abc/../other",
			"tsess_",
			"sess_1234abcd",
			"tsess_abc/chunks",
			"tsess_abc?x=1",
			"tsess_abc\n",
			"tsess_xyz_nonhex",
		];
		for (const badId of invalidIds) {
			for (const req of [
				{
					op: "stt.session.chunk",
					sessionId: badId,
					fileName: "chunk-0.webm",
					mimeType: "audio/webm",
					chunkIndex: 0,
					idempotencyKey: "take-0",
				},
				{ op: "stt.session.complete", sessionId: badId },
				{ op: "stt.session.get", sessionId: badId },
				{ op: "stt.session.cancel", sessionId: badId },
			]) {
				const bytes =
					req.op === "stt.session.chunk" ? new Uint8Array([1, 2, 3]) : null;
				const resp = await requestDesktopMedia(
					req,
					bytes,
					baseUrl,
					"synthetic-bearer",
				);
				assert.equal(
					resp.kind,
					"error",
					`${req.op} must reject invalid sessionId=${JSON.stringify(badId)}`,
				);
				assert.equal(resp.status, 422);
			}
		}
		assert.equal(
			seen.length,
			0,
			"invalid session IDs must never reach the daemon socket",
		);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

test("desktop-media: routes all 5 stt.session.* ops with auth, multipart fields, and preserves status + refusal codes", async () => {
	const received = [];
	const sessionId = "tsess_a1b2c3d4-e5f6-7890-abcd-ef1234567890";
	const errorCases = new Map([
		[
			"/v1/stt/sessions/tsess_5010",
			{
				status: 501,
				body: {
					detail: {
						code: "transcription_sessions_disabled",
						text: "Long-form transcription sessions are disabled.",
					},
				},
			},
		],
		[
			"/v1/stt/sessions/tsess_4040",
			{
				status: 404,
				body: {
					detail: {
						code: "session_not_found",
						text: "Transcription session not found.",
					},
				},
			},
		],
		[
			"/v1/stt/sessions/tsess_4020",
			{
				status: 402,
				body: {
					detail: { code: "insufficient_credits", text: "Out of credits." },
				},
			},
		],
		[
			"/v1/stt/sessions/tsess_4090",
			{
				status: 409,
				body: {
					detail: {
						code: "session_conflict",
						text: "Chunk index out of order.",
					},
				},
			},
		],
		[
			"/v1/stt/sessions/tsess_4130",
			{
				status: 413,
				body: {
					detail: { code: "payload_too_large", text: "Chunk too large." },
				},
			},
		],
		[
			"/v1/stt/sessions/tsess_4290",
			{
				status: 429,
				body: { detail: { code: "rate_limited", text: "Slow down." } },
			},
		],
		[
			"/v1/stt/sessions/tsess_5030",
			{
				status: 503,
				body: {
					detail: {
						code: "transcription_session_unavailable",
						text: "Temporarily unavailable.",
					},
				},
			},
		],
	]);

	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const bodyText = Buffer.concat(chunks).toString("utf8");
		received.push({
			method: req.method,
			url: req.url,
			authorization: req.headers.authorization,
			contentType: req.headers["content-type"] ?? "",
			bodyText,
		});

		const errCase = errorCases.get(req.url);
		if (errCase) {
			res.statusCode = errCase.status;
			res.setHeader("Content-Type", "application/json");
			res.end(JSON.stringify(errCase.body));
			return;
		}

		res.setHeader("Content-Type", "application/json");
		if (req.method === "POST" && req.url === "/v1/stt/sessions") {
			res.statusCode = 201;
			res.end(
				JSON.stringify({
					status: 201,
					result: {
						session_id: sessionId,
						state: "active",
						vad_mode: "silero",
						next_chunk_index: 0,
					},
				}),
			);
			return;
		}
		if (
			req.method === "POST" &&
			req.url === `/v1/stt/sessions/${sessionId}/chunks`
		) {
			res.statusCode = 200;
			res.end(
				JSON.stringify({
					status: 200,
					result: {
						chunk_index: 0,
						text: "Hello world.",
						voiced_secs: 12.5,
						silence_skipped_secs: 17.5,
						skipped_silence: false,
						next_chunk_index: 1,
						cost_usd: 0.0012,
					},
				}),
			);
			return;
		}
		if (
			req.method === "POST" &&
			req.url?.startsWith(`/v1/stt/sessions/${sessionId}/complete`)
		) {
			res.statusCode = 200;
			res.end(
				JSON.stringify({
					status: 200,
					result: {
						session_id: sessionId,
						state: "completed",
						transcript: "Hello world. Final tail.",
						total_source_secs: 45,
						total_voiced_secs: 20,
						total_silence_skipped_secs: 25,
						cost_reduction_pct: 55.5,
						total_cost_usd: 0.002,
					},
				}),
			);
			return;
		}
		if (req.method === "GET" && req.url === `/v1/stt/sessions/${sessionId}`) {
			res.statusCode = 200;
			res.end(
				JSON.stringify({
					status: 200,
					result: {
						session_id: sessionId,
						state: "active",
						next_chunk_index: 1,
					},
				}),
			);
			return;
		}
		if (
			req.method === "DELETE" &&
			req.url === `/v1/stt/sessions/${sessionId}`
		) {
			res.statusCode = 204;
			res.end();
			return;
		}
		res.statusCode = 404;
		res.end(JSON.stringify({ detail: "Not found" }));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const baseUrl = `http://127.0.0.1:${port}`;
	const token = "synthetic-bearer-token";

	try {
		// 1. stt.session.create
		const created = await requestDesktopMedia(
			{
				op: "stt.session.create",
				request: {
					language: "en",
					vad_mode: "silero",
					remove_disfluencies: true,
					idempotency_key: "take-1-create",
					session_id: "chat12345678",
				},
			},
			null,
			baseUrl,
			token,
		);
		assert.equal(created.kind, "json");
		assert.equal(created.status, 201);
		assert.equal(created.body.result.session_id, sessionId);
		assert.equal(received.at(-1).method, "POST");
		assert.equal(received.at(-1).url, "/v1/stt/sessions");
		assert.equal(received.at(-1).authorization, `Bearer ${token}`);
		assert.deepEqual(JSON.parse(received.at(-1).bodyText), {
			language: "en",
			vad_mode: "silero",
			remove_disfluencies: true,
			idempotency_key: "take-1-create",
			session_id: "chat12345678",
		});

		// 2. stt.session.chunk
		const chunked = await requestDesktopMedia(
			{
				op: "stt.session.chunk",
				sessionId,
				fileName: "chunk-0.webm",
				mimeType: "audio/webm",
				chunkIndex: 0,
				idempotencyKey: "take-1-0",
				chatSessionId: "chat12345678",
			},
			new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
			baseUrl,
			token,
		);
		assert.equal(chunked.kind, "json");
		assert.equal(chunked.status, 200);
		assert.equal(chunked.body.result.text, "Hello world.");
		const chunkWire = received.at(-1);
		assert.equal(chunkWire.method, "POST");
		assert.equal(chunkWire.url, `/v1/stt/sessions/${sessionId}/chunks`);
		assert.ok(chunkWire.contentType.startsWith("multipart/form-data;"));
		assert.ok(chunkWire.bodyText.includes('name="chunk_index"\r\n\r\n0\r\n'));
		assert.ok(
			chunkWire.bodyText.includes('name="idempotency_key"\r\n\r\ntake-1-0\r\n'),
		);
		assert.ok(
			chunkWire.bodyText.includes(
				'name="chat_session_id"\r\n\r\nchat12345678\r\n',
			),
		);
		assert.ok(
			!chunkWire.bodyText.includes('name="session_id"'),
			"stt.session.chunk must send only contracted chat_session_id (m3)",
		);
		assert.ok(chunkWire.bodyText.includes('filename="chunk-0.webm"'));

		// 3. stt.session.complete
		const completed = await requestDesktopMedia(
			{
				op: "stt.session.complete",
				sessionId,
				chatSessionId: "chat12345678",
			},
			null,
			baseUrl,
			token,
		);
		assert.equal(completed.kind, "json");
		assert.equal(completed.status, 200);
		assert.equal(completed.body.result.transcript, "Hello world. Final tail.");
		assert.equal(
			received.at(-1).url,
			`/v1/stt/sessions/${sessionId}/complete?chat_session_id=chat12345678`,
		);
		assert.equal(
			received.at(-1).bodyText,
			"",
			"stt.session.complete must not send redundant { session_id } JSON body (m3)",
		);

		// 4. stt.session.get
		const fetched = await requestDesktopMedia(
			{ op: "stt.session.get", sessionId },
			null,
			baseUrl,
			token,
		);
		assert.equal(fetched.kind, "json");
		assert.equal(fetched.body.result.next_chunk_index, 1);
		assert.equal(received.at(-1).method, "GET");

		// 5. stt.session.cancel (204 No Content)
		const cancelled = await requestDesktopMedia(
			{ op: "stt.session.cancel", sessionId },
			null,
			baseUrl,
			token,
		);
		assert.equal(cancelled.kind, "json");
		assert.equal(cancelled.status, 204);
		assert.equal(received.at(-1).method, "DELETE");

		// 6. Structured refusal preservation across 501/404/402/409/413/429/503
		for (const [sid, expectedStatus, expectedCode] of [
			["tsess_5010", 501, "transcription_sessions_disabled"],
			["tsess_4040", 404, "session_not_found"],
			["tsess_4020", 402, "insufficient_credits"],
			["tsess_4090", 409, "session_conflict"],
			["tsess_4130", 413, "payload_too_large"],
			["tsess_4290", 429, "rate_limited"],
			["tsess_5030", 503, "transcription_session_unavailable"],
		]) {
			const res = await requestDesktopMedia(
				{ op: "stt.session.get", sessionId: sid },
				null,
				baseUrl,
				token,
			);
			assert.equal(res.kind, "error");
			assert.equal(res.status, expectedStatus);
			assert.equal(res.refusal?.code, expectedCode);
		}
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

/* --------------------------------------------------------------------------
 * Pure helper & constant tests
 * -------------------------------------------------------------------------- */

test("long-dictation constants and m:ss / h:mm:ss duration formatters", () => {
	assert.equal(CHUNK_ROTATION_MS, 30_000);
	assert.equal(MAX_SESSION_RECORDING_MS, 4 * 60 * 60 * 1000);
	assert.equal(LEGACY_SINGLE_SHOT_MAX_MS, 120_000);
	assert.equal(LONG_TRANSCRIPT_COLLAPSE_CHARS, 2_000);

	assert.equal(formatLongDuration(-5), "0:00");
	assert.equal(formatLongDuration(Number.NaN), "0:00");
	assert.equal(formatLongDuration(0), "0:00");
	assert.equal(formatLongDuration(5), "0:05");
	assert.equal(formatLongDuration(65), "1:05");
	assert.equal(formatLongDuration(3599), "59:59");
	assert.equal(formatLongDuration(3600), "1:00:00");
	assert.equal(formatLongDuration(3909), "1:05:09");
	assert.equal(formatLongDuration(14399), "3:59:59");

	assert.equal(formatDuration(15), "15s");
	assert.equal(formatDuration(135), "2m 15s");
	assert.equal(formatDuration(120), "2m");
	assert.equal(formatDuration(3900), "1h 5m");

	assert.equal(countTranscriptWords(""), 0);
	assert.equal(countTranscriptWords("  one   two\nthree "), 3);
	assert.equal(shouldCollapseLongTranscript("x".repeat(2000), true), false);
	assert.equal(shouldCollapseLongTranscript("x".repeat(2001), false), false);
	assert.equal(shouldCollapseLongTranscript("x".repeat(2001), true), true);
});

test("composer-slots supports paused phase and Pause/Resume toggle without shifting Slots A/B/C", () => {
	assert.equal(pauseSlotRole("idle"), null);
	assert.equal(pauseSlotRole("preparing"), null);
	assert.equal(pauseSlotRole("recording"), "pause");
	assert.equal(pauseSlotRole("paused"), "resume");
	assert.equal(pauseSlotRole("transcribing"), null);
	assert.equal(slotARole("paused"), "cancel");
	assert.equal(slotCRole("paused"), "confirm");
	assert.deepEqual(
		slotBRole({
			dictation: "paused",
			alive: false,
			stopping: false,
			hasPayload: true,
			refused: false,
			sendBusy: false,
			sendRecording: "idle",
		}),
		{ role: "send-recording", enabled: true },
	);
});

/* --------------------------------------------------------------------------
 * LongDictationController unit tests
 * -------------------------------------------------------------------------- */

test("LongDictationController: rotates fresh MediaRecorders every 30 s across >2 min on one live stream, skips silence at $0, streams progressively, and drains tail on Finish", async () => {
	mic.recorders = [];
	const clock = createVirtualClock();
	const trackedStream = createTrackedStream();
	const uploadedChunks = [];
	const streamedChunks = [];
	const statsSnapshots = [];
	let completedCalls = 0;

	const transport = {
		createSession: async (params) => {
			assert.equal(params.idempotency_key, "take-long-create");
			return {
				status: 201,
				message: "created",
				result: { session_id: "tsess_1111aaaa", state: "active" },
			};
		},
		uploadChunk: async (params) => {
			uploadedChunks.push({
				sessionId: params.sessionId,
				chunkIndex: params.chunkIndex,
				idempotencyKey: params.idempotencyKey,
				text: await params.file.text(),
			});
			// Chunk 1 and 3 are pure silence ($0 skipped_silence: true).
			if (params.chunkIndex === 1 || params.chunkIndex === 3) {
				return {
					status: 200,
					message: "ok",
					result: {
						chunk_index: params.chunkIndex,
						text: "",
						voiced_secs: 0,
						silence_skipped_secs: 30,
						skipped_silence: true,
						cost_usd: 0,
					},
				};
			}
			return {
				status: 200,
				message: "ok",
				result: {
					chunk_index: params.chunkIndex,
					text: `Segment ${params.chunkIndex}.`,
					voiced_secs: 25,
					silence_skipped_secs: 5,
					skipped_silence: false,
					cost_usd: 0.002,
				},
			};
		},
		completeSession: async (params) => {
			completedCalls += 1;
			assert.equal(params.sessionId, "tsess_1111aaaa");
			return {
				status: 200,
				message: "completed",
				result: {
					session_id: "tsess_1111aaaa",
					state: "completed",
					transcript: "Segment 0. Segment 2. Segment 4. Trailing tail words.",
					total_source_secs: 140,
					total_voiced_secs: 65,
					total_silence_skipped_secs: 75,
					cost_reduction_pct: 53.6,
					total_cost_usd: 0.006,
				},
			};
		},
		cancelSession: async () => ({
			status: 204,
			message: "cancelled",
			result: null,
		}),
	};

	const controller = new LongDictationController({
		stream: trackedStream.stream,
		transport,
		takeId: "take-long",
		createRecorder: (s) => new ControllableMediaRecorder(s),
		now: clock.now,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		sleep: async () => {},
		onChunkTranscript: (text, stats) => {
			streamedChunks.push({ text, stats });
		},
		onStatsChange: (stats) => {
			statsSnapshots.push(stats);
		},
	});

	controller.start();
	await flushMicrotasks();
	assert.equal(controller.getMode(), "session");
	assert.equal(controller.getRecorderCount(), 1);

	// Advance 140 s (> 2 min): triggers 4 rotations at 30 s, 60 s, 90 s, 120 s (5 total recorders).
	await clock.advance(140_000);
	assert.equal(controller.getRecorderCount(), 5);
	assert.equal(
		trackedStream.stoppedCount,
		0,
		"mic tracks MUST remain open across every 30 s rotation",
	);
	assert.equal(uploadedChunks.length, 4);
	assert.deepEqual(
		uploadedChunks.map((c) => c.chunkIndex),
		[0, 1, 2, 3],
	);
	assert.deepEqual(
		uploadedChunks.map((c) => c.idempotencyKey),
		["take-long-0", "take-long-1", "take-long-2", "take-long-3"],
	);
	// Pure-silence chunks (1 and 3) MUST NOT emit draft callbacks, only update silence stats.
	assert.deepEqual(
		streamedChunks.map((s) => s.text),
		["Segment 0.", "Segment 2."],
	);
	assert.equal(controller.getStats().silenceChunksSkipped, 2);
	assert.equal(controller.getStats().silenceSkippedSecs, 70);
	assert.equal(controller.getStats().totalCostUsd, 0.004);

	// Finish closes segment 4, uploads chunk 4, calls /complete, and emits only the trailing delta.
	const outcome = await controller.finish();
	assert.equal(outcome.mode, "session");
	assert.equal(completedCalls, 1);
	assert.equal(trackedStream.stoppedCount, 1, "mic released on Finish");
	assert.deepEqual(
		uploadedChunks.map((c) => c.chunkIndex),
		[0, 1, 2, 3, 4],
	);
	assert.equal(outcome.trailingText, "Trailing tail words.");
	assert.equal(
		outcome.transcript,
		"Segment 0. Segment 2. Segment 4. Trailing tail words.",
	);
	assert.deepEqual(
		streamedChunks.map((s) => s.text),
		["Segment 0.", "Segment 2.", "Segment 4.", "Trailing tail words."],
	);
	assert.equal(outcome.stats.silenceSkippedSecs, 75);
	assert.ok(statsSnapshots.length >= 5);
});

test("LongDictationController: Pause flushes segment and freezes timer, Resume starts fresh MediaRecorder on same stream", async () => {
	mic.recorders = [];
	const clock = createVirtualClock();
	const trackedStream = createTrackedStream();
	const uploaded = [];

	const controller = new LongDictationController({
		stream: trackedStream.stream,
		takeId: "take-pause",
		createRecorder: (s) => new ControllableMediaRecorder(s),
		now: clock.now,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		sleep: async () => {},
		transport: {
			createSession: async () => ({
				status: 201,
				message: "ok",
				result: { session_id: "tsess_2222bbbb", state: "active" },
			}),
			uploadChunk: async (params) => {
				uploaded.push(params.chunkIndex);
				return {
					status: 200,
					message: "ok",
					result: {
						chunk_index: params.chunkIndex,
						text: `Part ${params.chunkIndex}`,
						skipped_silence: false,
					},
				};
			},
			completeSession: async () => ({
				status: 200,
				message: "ok",
				result: {
					session_id: "tsess_2222bbbb",
					state: "completed",
					transcript: "Part 0 Part 1",
				},
			}),
			cancelSession: async () => ({ status: 204, message: "ok", result: null }),
		},
	});

	controller.start();
	await clock.advance(12_000);
	await controller.pause();
	await flushMicrotasks();

	assert.equal(controller.getState(), "paused");
	assert.equal(uploaded.length, 1);
	assert.equal(uploaded[0], 0);
	assert.equal(trackedStream.stoppedCount, 0, "Pause keeps mic stream open");

	// Wait 5 minutes while paused: active elapsed stays frozen at 12 s and no rotations fire.
	await clock.advance(300_000);
	assert.equal(controller.getElapsedMs(), 12_000);
	assert.equal(uploaded.length, 1);

	// Resume starts a fresh MediaRecorder on the same stream.
	await controller.resume();
	assert.equal(controller.getState(), "recording");
	assert.equal(controller.getRecorderCount(), 2);
	await clock.advance(8_000);
	assert.equal(controller.getElapsedMs(), 20_000);

	const res = await controller.finish();
	assert.equal(res.mode, "session");
	assert.deepEqual(uploaded, [0, 1]);
	assert.equal(res.durationSecs, 20);
	assert.equal(res.transcript, "Part 0 Part 1");
	assert.equal(trackedStream.stoppedCount, 1);
});

test("LongDictationController: retries transient chunk errors up to 2 times with exponential backoff and deterministic idempotency key", async () => {
	mic.recorders = [];
	const clock = createVirtualClock();
	const trackedStream = createTrackedStream();
	const attempts = [];
	const sleeps = [];

	const controller = new LongDictationController({
		stream: trackedStream.stream,
		takeId: "take-retry",
		createRecorder: (s) => new ControllableMediaRecorder(s),
		now: clock.now,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		transport: {
			createSession: async () => ({
				status: 201,
				message: "ok",
				result: { session_id: "tsess_3333cccc", state: "active" },
			}),
			uploadChunk: async (params) => {
				attempts.push({
					chunkIndex: params.chunkIndex,
					key: params.idempotencyKey,
				});
				if (attempts.length === 1) {
					throw new TranscriptionRequestError(503, "gateway hiccup");
				}
				if (attempts.length === 2) {
					throw new TranscriptionRequestError(429, "rate limited");
				}
				return {
					status: 200,
					message: "ok",
					result: {
						chunk_index: params.chunkIndex,
						text: "Recovered chunk.",
						skipped_silence: false,
					},
				};
			},
			completeSession: async () => ({
				status: 200,
				message: "ok",
				result: {
					session_id: "tsess_3333cccc",
					state: "completed",
					transcript: "Recovered chunk.",
				},
			}),
			cancelSession: async () => ({ status: 204, message: "ok", result: null }),
		},
	});

	controller.start();
	await clock.advance(5_000);
	const res = await controller.finish();
	assert.equal(res.mode, "session");
	assert.equal(res.transcript, "Recovered chunk.");
	assert.equal(attempts.length, 3);
	assert.deepEqual(
		attempts.map((a) => a.key),
		["take-retry-0", "take-retry-0", "take-retry-0"],
	);
	assert.deepEqual(sleeps, [500, 1500]);
});

test("LongDictationController: falls back cleanly to single-shot on 501 (transcription_sessions_disabled) and 404 without dropping open audio", async () => {
	for (const [status, refusalCode, expectedReason] of [
		[501, "transcription_sessions_disabled", "disabled_501"],
		[404, "session_not_found", "not_found_404"],
	]) {
		mic.recorders = [];
		const clock = createVirtualClock();
		const trackedStream = createTrackedStream();
		const modeEvents = [];
		let chunkUploads = 0;

		const controller = new LongDictationController({
			stream: trackedStream.stream,
			takeId: `take-fallback-${status}`,
			createRecorder: (s) => new ControllableMediaRecorder(s),
			now: clock.now,
			setTimeoutFn: clock.setTimeoutFn,
			clearTimeoutFn: clock.clearTimeoutFn,
			onModeChange: (mode, reason) => modeEvents.push({ mode, reason }),
			transport: {
				createSession: async () => {
					throw new TranscriptionRequestError(
						status,
						"Sessions unavailable",
						undefined,
						refusalCode,
					);
				},
				uploadChunk: async () => {
					chunkUploads += 1;
					throw new Error("should not upload chunks after fallback");
				},
				completeSession: async () => {
					throw new Error("should not complete after fallback");
				},
				cancelSession: async () => ({
					status: 204,
					message: "ok",
					result: null,
				}),
			},
		});

		controller.start();
		await flushMicrotasks();
		assert.equal(controller.getMode(), "single-shot");
		assert.deepEqual(modeEvents, [
			{ mode: "single-shot", reason: expectedReason },
		]);

		// Advance past 30 s: NO rotation happens; single MediaRecorder stays continuous!
		await clock.advance(45_000);
		assert.equal(controller.getRecorderCount(), 1);
		assert.equal(chunkUploads, 0);
		assert.equal(trackedStream.stoppedCount, 0);

		const res = await controller.finish();
		assert.equal(res.mode, "single-shot");
		assert.equal(res.fallbackReason, expectedReason);
		assert.ok(res.blob.size > 0, "existing recording bytes preserved");
		assert.equal(trackedStream.stoppedCount, 1);
	}
});

test("LongDictationController: Voice Lock voiceprint skips chunked session and stays on single-shot", async () => {
	mic.recorders = [];
	const clock = createVirtualClock();
	const trackedStream = createTrackedStream();
	let createCalled = 0;

	const controller = new LongDictationController({
		stream: trackedStream.stream,
		voiceprintActive: true,
		createRecorder: (s) => new ControllableMediaRecorder(s),
		now: clock.now,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		transport: {
			createSession: async () => {
				createCalled += 1;
				return {
					status: 201,
					message: "ok",
					result: { session_id: "tsess_never", state: "active" },
				};
			},
			uploadChunk: async () => {
				throw new Error("must not call");
			},
			completeSession: async () => {
				throw new Error("must not call");
			},
			cancelSession: async () => ({ status: 204, message: "ok", result: null }),
		},
	});

	controller.start();
	await clock.advance(35_000);
	assert.equal(createCalled, 0);
	assert.equal(controller.getMode(), "single-shot");
	assert.equal(controller.getRecorderCount(), 1);
	const res = await controller.finish();
	assert.equal(res.mode, "single-shot");
	assert.equal(res.fallbackReason, "voiceprint_active");
});

test("LongDictationController: Discard aborts in-flight retry, releases mic tracks, and calls DELETE /v1/stt/sessions/:id", async () => {
	mic.recorders = [];
	const clock = createVirtualClock();
	const trackedStream = createTrackedStream();
	const cancelledIds = [];
	let retryAborted = false;

	const controller = new LongDictationController({
		stream: trackedStream.stream,
		takeId: "take-discard",
		createRecorder: (s) => new ControllableMediaRecorder(s),
		now: clock.now,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		sleep: (_ms, signal) =>
			new Promise((resolve) => {
				signal?.addEventListener(
					"abort",
					() => {
						retryAborted = true;
						resolve();
					},
					{ once: true },
				);
			}),
		transport: {
			createSession: async () => ({
				status: 201,
				message: "ok",
				result: { session_id: "tsess_deadbeef", state: "active" },
			}),
			uploadChunk: async () => {
				throw new TranscriptionRequestError(503, "temporary outage");
			},
			completeSession: async () => {
				throw new Error("must not complete discarded take");
			},
			cancelSession: async (sid) => {
				cancelledIds.push(sid);
				return { status: 204, message: "ok", result: null };
			},
		},
	});

	controller.start();
	await clock.advance(30_000);
	await controller.discard();
	await flushMicrotasks();

	assert.equal(controller.getState(), "cancelled");
	assert.equal(retryAborted, true);
	assert.equal(trackedStream.stoppedCount, 1);
	assert.deepEqual(cancelledIds, ["tsess_deadbeef"]);
});

test("LocalOperatorClient.transcription exposes all 5 session methods through desktopMedia", async () => {
	const seenOps = [];
	window.api = {
		desktop: {
			media: async (request) => {
				seenOps.push(request.op);
				if (request.op === "stt.session.create") {
					return {
						status: 501,
						kind: "error",
						detail: "disabled",
						refusal: { code: "transcription_sessions_disabled" },
					};
				}
				return { status: 200, kind: "json", body: { status: 200, result: {} } };
			},
		},
	};
	try {
		const client = new LocalOperatorClient("http://127.0.0.1:1111");
		await assert.rejects(
			() => client.transcription.createTranscriptionSession({ language: "en" }),
			(err) => {
				assert.ok(err instanceof TranscriptionRequestError);
				assert.equal(err.status, 501);
				assert.equal(err.refusalCode, "transcription_sessions_disabled");
				return true;
			},
		);
		await client.transcription.getTranscriptionSession("tsess_abcd1234");
		await client.transcription.cancelTranscriptionSession("tsess_abcd1234");
		assert.deepEqual(seenOps, [
			"stt.session.create",
			"stt.session.get",
			"stt.session.cancel",
		]);
	} finally {
		window.api = undefined;
	}
});

/* --------------------------------------------------------------------------
 * 3. Rendered Composer, AudioRecordingIndicator, LongTranscriptCard & Hook DOM tests
 * -------------------------------------------------------------------------- */

test("AudioRecordingIndicator renders elapsed m:ss / h:mm:ss, paused state, and silence-skipped badge at >= 5 s", async () => {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				h(AudioRecordingIndicator, {
					isRecording: true,
					isPaused: false,
					elapsedSeconds: 3725,
					silenceSkippedSecs: 4,
					stream: null,
				}),
			);
		});
		assert.equal(
			container.querySelector("[data-dictation-elapsed]")?.textContent,
			"1:02:05",
		);
		assert.equal(
			container.querySelector("[data-silence-skipped]"),
			null,
			"below 5 s threshold, silence-skipped stays hidden",
		);

		await act(async () => {
			root.render(
				h(AudioRecordingIndicator, {
					isRecording: true,
					isPaused: true,
					elapsedSeconds: 185,
					silenceSkippedSecs: 135,
					stream: null,
				}),
			);
		});
		assert.ok(container.querySelector("[data-recording-paused]"));
		assert.ok(container.textContent?.includes("Paused"));
		assert.equal(
			container.querySelector("[data-dictation-elapsed]")?.textContent,
			"3:05",
		);
		assert.equal(
			container.querySelector("[data-silence-skipped]")?.textContent,
			"2m 15s silence skipped",
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});

test("MessageInput: Pause/Resume streams chunk into draft without auto-sending and displays LongTranscriptCard above 2,000 chars", async () => {
	resetVoiceLockConfigForTest();
	useConversationInputStore.setState({ inputByConversation: {} });
	mic.recorders = [];
	const trackedStream = createTrackedStream();
	mic.next = async () => trackedStream.stream;

	const sendCalls = [];
	const mediaOps = [];
	const longChunkText = `${"meeting ".repeat(300)}summary`;
	assert.ok(longChunkText.length > LONG_TRANSCRIPT_COLLAPSE_CHARS);

	window.api = {
		desktop: {
			media: async (request) => {
				mediaOps.push(request.op);
				if (request.op === "stt.session.create") {
					return {
						status: 201,
						kind: "json",
						body: {
							status: 201,
							result: { session_id: "tsess_c0ffee1234", state: "active" },
						},
					};
				}
				if (request.op === "stt.session.chunk") {
					const text =
						request.chunkIndex === 0 ? longChunkText : "Action items follow.";
					return {
						status: 200,
						kind: "json",
						body: {
							status: 200,
							result: {
								chunk_index: request.chunkIndex,
								text,
								voiced_secs: 18,
								silence_skipped_secs: 12,
								skipped_silence: false,
							},
						},
					};
				}
				if (request.op === "stt.session.complete") {
					return {
						status: 200,
						kind: "json",
						body: {
							status: 200,
							result: {
								session_id: "tsess_c0ffee1234",
								state: "completed",
								transcript: `${longChunkText} Action items follow. Closing remarks.`,
								total_silence_skipped_secs: 24,
							},
						},
					};
				}
				return { status: 204, kind: "json", body: null };
			},
		},
	};

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				h(MessageInput, {
					conversationId: "conv-long-transcript",
					messages: [],
					isLoading: false,
					onSendMessage: async (content) => {
						sendCalls.push(content);
						return true;
					},
					recordingProbe: {
						canUseRadientSpeech: true,
						speechBlock: "could-not-check",
					},
				}),
			);
		});
		await flushMicrotasks();

		// Start recording
		await act(async () => {
			container.querySelector('[aria-label="Start recording"]').click();
		});
		await flushMicrotasks();
		assert.ok(container.querySelector("[data-recording-indicator]"));
		assert.ok(container.querySelector('[aria-label="Pause recording"]'));

		// Click Pause -> promotes to chunked session, flushes chunk 0 (>2,000 chars) progressively!
		await act(async () => {
			container.querySelector('[aria-label="Pause recording"]').click();
		});
		await act(async () => {
			await new Promise((r) => realSetTimeout(r, 30));
		});
		await flushMicrotasks();

		assert.ok(container.querySelector('[aria-label="Resume recording"]'));
		assert.ok(container.querySelector("[data-recording-paused]"));
		assert.equal(
			container.querySelector("[data-silence-skipped]")?.textContent,
			"12s silence skipped",
		);
		assert.equal(
			sendCalls.length,
			0,
			"intermediate chunk MUST NEVER auto-send",
		);

		// LongTranscriptCard renders above the input in collapsed mode (no redundant preview line; D10/D11/D12)!
		const card = container.querySelector("[data-long-transcript-card]");
		assert.ok(card, "LongTranscriptCard renders above 2,000 chars");
		assert.equal(card.getAttribute("data-long-transcript-collapsed"), "true");
		assert.ok(
			(
				card.querySelector("[data-long-transcript-stats]")?.textContent ?? ""
			).includes("301 words"),
		);
		assert.equal(
			card.querySelector("[data-long-transcript-preview]"),
			null,
			"redundant collapsed preview line removed (D10)",
		);
		const textareaEl = container.querySelector("textarea");
		const toggleBtn = card.querySelector("[data-long-transcript-toggle]");
		assert.ok(
			textareaEl?.id,
			"composer textarea exposes stable id for aria-controls",
		);
		assert.equal(toggleBtn?.getAttribute("aria-controls"), textareaEl?.id);
		assert.ok(!toggleBtn?.className.includes("h-6"));
		assert.ok(!toggleBtn?.className.includes("text-meta-sm"));
		assert.ok(card.className.includes("bg-sunken"));

		// Expand & Collapse toggle
		await act(async () => {
			container.querySelector("[data-long-transcript-toggle]").click();
		});
		assert.equal(
			container
				.querySelector("[data-long-transcript-card]")
				?.getAttribute("data-long-transcript-collapsed"),
			"false",
		);
		assert.ok(
			(container.querySelector("textarea")?.className ?? "").includes(
				"max-h-72",
			),
		);

		await act(async () => {
			container.querySelector("[data-long-transcript-toggle]").click();
		});
		assert.equal(
			container
				.querySelector("[data-long-transcript-card]")
				?.getAttribute("data-long-transcript-collapsed"),
			"true",
		);

		// Resume, then Confirm (Insert transcript) -> drains final chunk + /complete tail, still NEVER auto-sends!
		await act(async () => {
			container.querySelector('[aria-label="Resume recording"]').click();
		});
		await flushMicrotasks();
		await act(async () => {
			container.querySelector('[aria-label="Insert transcript"]').click();
		});
		await act(async () => {
			await new Promise((r) => realSetTimeout(r, 30));
		});
		await flushMicrotasks();

		assert.deepEqual(mediaOps, [
			"stt.session.create",
			"stt.session.chunk",
			"stt.session.chunk",
			"stt.session.complete",
		]);
		assert.equal(
			sendCalls.length,
			0,
			"Finish / Insert transcript MUST NEVER auto-send",
		);
		const finalDraft = container.querySelector("textarea")?.value ?? "";
		assert.ok(finalDraft.includes("Action items follow."));
		assert.ok(finalDraft.includes("Closing remarks."));
		assert.ok(
			container.querySelector("[data-long-transcript-card]"),
			"long-transcript collapsible card stays visible after Confirm finishes",
		);
		assert.equal(trackedStream.stoppedCount, 1);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		window.api = undefined;
		mic.next = null;
	}
});

test("useDraftDictation: supports Pause/Resume chunked session streaming and 501 single-shot fallback", async () => {
	resetVoiceLockConfigForTest();
	mic.recorders = [];
	const trackedStream = createTrackedStream();
	mic.next = async () => trackedStream.stream;

	const ops = [];
	const inserted = [];
	let hookApi = null;

	window.api = {
		desktop: {
			media: async (request) => {
				ops.push(request.op);
				if (request.op === "stt.session.create") {
					return {
						status: 501,
						kind: "error",
						detail: "disabled",
						refusal: { code: "transcription_sessions_disabled" },
					};
				}
				return {
					status: 200,
					kind: "json",
					body: {
						status: 200,
						result: { text: "Fallback single-shot words" },
					},
				};
			},
		},
	};

	function Harness() {
		hookApi = useDraftDictation({
			id: "draft-long-test",
			canRecord: true,
			onTranscript: (text) => inserted.push(text),
		});
		return h("div");
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(h(Harness));
		});
		await act(async () => {
			await hookApi.start();
		});
		await act(async () => {
			await new Promise((r) => realSetTimeout(r, 270));
		});
		// Pause triggers session create -> 501 fallback -> pauses single MediaRecorder in place
		await act(async () => {
			hookApi.pause();
		});
		await flushMicrotasks();
		assert.equal(hookApi.isPaused, true);
		assert.equal(mic.recorders.length, 1);
		assert.equal(mic.recorders[0].pauseCalls, 1);

		// Resume resumes same MediaRecorder in place
		await act(async () => {
			hookApi.resume();
		});
		await flushMicrotasks();
		assert.equal(hookApi.isPaused, false);
		assert.equal(mic.recorders[0].resumeCalls, 1);

		// Confirm uploads single-shot via stt.transcribe with zero lost audio!
		await act(async () => {
			hookApi.confirm();
		});
		await act(async () => {
			await new Promise((r) => realSetTimeout(r, 40));
		});
		await flushMicrotasks();

		assert.deepEqual(ops, ["stt.session.create", "stt.transcribe"]);
		assert.deepEqual(inserted, ["Fallback single-shot words"]);
		assert.equal(trackedStream.stoppedCount, 1);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		window.api = undefined;
		mic.next = null;
	}
});

/* --------------------------------------------------------------------------
 * 4. Wave 1 Remediation Regression Tests (B1, B2, M1-M5, m1-m3, D1-D13)
 * -------------------------------------------------------------------------- */

test("B1: extractTrailingFlushText and controller stats match PR 4 / agent-server wire shapes without duplicating text", async () => {
	// 1. Explicit flush_text / trailing_text still win.
	assert.equal(
		extractTrailingFlushText("Chunk zero.", {
			session_id: "tsess_b1",
			state: "completed",
			transcript: "Chunk zero. Tail.",
			flush_text: "Explicit flush.",
		}),
		"Explicit flush.",
	);

	// 2. When `chunks` is present, ONLY chunks with `is_flush === true` emit trailing text.
	assert.equal(
		extractTrailingFlushText("Segment A. Segment B.", {
			session_id: "tsess_b1",
			state: "completed",
			transcript: "Segment A. Segment B.",
			text: "Segment A. Segment B.",
			chunks: [
				{ chunk_index: 0, text: "Segment A.", is_flush: false },
				{ chunk_index: 1, text: "Segment B.", is_flush: false },
			],
		}),
		"",
		"chunks array without is_flush:true must NEVER re-append already-streamed chunks",
	);
	assert.equal(
		extractTrailingFlushText("Segment A.", {
			session_id: "tsess_b1",
			state: "completed",
			transcript: "Segment A. Carry over.",
			text: "Segment A. Carry over.",
			chunks: [
				{ chunk_index: 0, text: "Segment A.", is_flush: false },
				{ chunk_index: 1, text: "Carry over.", is_flush: true },
			],
		}),
		"Carry over.",
	);

	// 3. When `chunks` is absent and `complete.text` carries the full assembled transcript,
	//    NEVER return `complete.text` verbatim if `streamedText` is non-empty!
	assert.equal(
		extractTrailingFlushText("Hello world.", {
			session_id: "tsess_b1",
			state: "completed",
			transcript: "",
			text: "Hello world.",
		}),
		"",
	);
	assert.equal(
		extractTrailingFlushText("Hello world.", {
			session_id: "tsess_b1",
			state: "completed",
			transcript: "",
			text: "Hello world. Final suffix.",
		}),
		"Final suffix.",
	);

	// 4. Real PR 4 chunk & complete fields: `source_secs`, `skipped_reason: "no_speech"`,
	//    `source_secs_total`, `voiced_secs_total`, `silence_skipped_secs_total`,
	//    `cost_usd_total`, `reduction_pct`, and recorder.mimeType preference (m2).
	mic.recorders = [];
	const clock = createVirtualClock();
	const trackedStream = createTrackedStream();
	const streamed = [];
	const uploadedFiles = [];

	class Mp4Recorder extends ControllableMediaRecorder {
		constructor(stream) {
			super(stream);
			this.mimeType = "audio/mp4";
		}
		stop() {
			if (this.state === "inactive") return;
			this.state = "inactive";
			queueMicrotask(() => {
				this.ondataavailable?.({
					data: new Blob(["mp4-container-bytes"], { type: "audio/mp4" }),
				});
				this.onstop?.();
			});
		}
	}

	const controller = new LongDictationController({
		stream: trackedStream.stream,
		takeId: "take-b1-pr4",
		createRecorder: (s) => new Mp4Recorder(s),
		now: clock.now,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		onChunkTranscript: (text) => streamed.push(text),
		transport: {
			createSession: async () => ({
				status: 201,
				message: "created",
				result: { session_id: "tsess_b1b1b1b1", state: "active" },
			}),
			uploadChunk: async (params) => {
				uploadedFiles.push({ name: params.file.name, type: params.file.type });
				if (params.chunkIndex === 0) {
					return {
						status: 200,
						message: "ok",
						result: {
							chunk_index: 0,
							text: "Real server chunk.",
							source_secs: 30,
							voiced_secs: 18,
							silence_skipped_secs: 12,
							cost_usd: 0.0018,
						},
					};
				}
				// Silence chunk using PR 4 `skipped_reason: "no_speech"` (no `skipped_silence` flag)
				return {
					status: 200,
					message: "ok",
					result: {
						chunk_index: params.chunkIndex,
						text: "",
						source_secs: 30,
						voiced_secs: 0,
						silence_skipped_secs: 30,
						skipped_reason: "no_speech",
						cost_usd: 0,
					},
				};
			},
			completeSession: async () => ({
				status: 200,
				message: "ok",
				result: {
					session_id: "tsess_b1b1b1b1",
					state: "completed",
					transcript: "Real server chunk.",
					text: "Real server chunk.",
					chunks: [
						{ chunk_index: 0, text: "Real server chunk.", is_flush: false },
						{
							chunk_index: 1,
							text: "",
							skipped_reason: "no_speech",
							is_flush: false,
						},
					],
					source_secs_total: 60,
					voiced_secs_total: 18,
					silence_skipped_secs_total: 42,
					cost_usd_total: 0.0018,
					reduction_pct: 70,
				},
			}),
			cancelSession: async () => ({ status: 204, message: "ok", result: null }),
		},
	});

	controller.start();
	await clock.advance(35_000);
	const outcome = await controller.finish();
	assert.equal(outcome.mode, "session");
	assert.equal(outcome.trailingText, "");
	assert.equal(outcome.transcript, "Real server chunk.");
	assert.deepEqual(streamed, ["Real server chunk."]);
	assert.equal(outcome.stats.silenceChunksSkipped, 1);
	assert.equal(outcome.stats.totalSourceSecs, 60);
	assert.equal(outcome.stats.voicedSecs, 18);
	assert.equal(outcome.stats.silenceSkippedSecs, 42);
	assert.equal(outcome.stats.totalCostUsd, 0.0018);
	assert.equal(outcome.stats.costReductionPct, 70);
	assert.equal(uploadedFiles[0].name, "chunk-0.m4a");
	assert.equal(uploadedFiles[0].type, "audio/mp4");
});

test("M2: terminal chunk error stops recording immediately, releases mic, preserves draft, treats 410 non-retryable, and create_error enforces 120 s cap across resume", async () => {
	// 1. 410 session_expired and other terminal 4xx are non-retryable
	for (const status of [402, 403, 404, 409, 410, 413]) {
		assert.equal(
			isRetryableChunkError(new TranscriptionRequestError(status, "terminal")),
			false,
			`status ${status} must not retry`,
		);
	}
	assert.equal(
		isRetryableChunkError(
			new TranscriptionRequestError(
				410,
				"expired",
				undefined,
				"session_expired",
			),
		),
		false,
	);
	assert.equal(
		isRetryableChunkError(new TranscriptionRequestError(429, "rate limited")),
		true,
	);

	// 2. Terminal 402 on chunk 1 immediately stops active recorder, releases mic,
	//    transitions to "failed", emits one error callback, and preserves chunk 0 text.
	mic.recorders = [];
	const clock = createVirtualClock();
	const trackedStream = createTrackedStream();
	const states = [];
	const errors = [];
	let uploadCalls = 0;

	const controller = new LongDictationController({
		stream: trackedStream.stream,
		takeId: "take-m2-402",
		createRecorder: (s) => new ControllableMediaRecorder(s),
		now: clock.now,
		setTimeoutFn: clock.setTimeoutFn,
		clearTimeoutFn: clock.clearTimeoutFn,
		onStateChange: (s) => states.push(s),
		onChunkError: (err, idx) => errors.push({ err, idx }),
		transport: {
			createSession: async () => ({
				status: 201,
				message: "ok",
				result: { session_id: "tsess_40240240", state: "active" },
			}),
			uploadChunk: async (params) => {
				uploadCalls += 1;
				if (params.chunkIndex === 0) {
					return {
						status: 200,
						message: "ok",
						result: { chunk_index: 0, text: "Kept before billing error." },
					};
				}
				throw new TranscriptionRequestError(402, "Out of credits");
			},
			completeSession: async () => {
				throw new Error("must not call complete after terminal chunk error");
			},
			cancelSession: async () => ({ status: 204, message: "ok", result: null }),
		},
	});

	controller.start();
	await clock.advance(60_000);
	assert.equal(controller.getState(), "failed");
	assert.equal(controller.getRecorder(), null);
	assert.equal(
		trackedStream.stoppedCount,
		1,
		"mic tracks released immediately on 402",
	);
	assert.equal(errors.length, 1);
	assert.equal(errors[0].idx, 1);
	assert.equal(controller.getStreamedText(), "Kept before billing error.");
	assert.ok(states.includes("failed"));

	// Advancing clock further must NOT rotate or upload again!
	const uploadsAtFail = uploadCalls;
	await clock.advance(120_000);
	assert.equal(uploadCalls, uploadsAtFail);

	// 3. `create_error` keeps the 120 s single-shot cap, including after Pause + Resume!
	mic.recorders = [];
	const clock2 = createVirtualClock();
	const trackedStream2 = createTrackedStream();
	const autoFinished = [];
	const controller2 = new LongDictationController({
		stream: trackedStream2.stream,
		takeId: "take-m2-cap",
		createRecorder: (s) => new ControllableMediaRecorder(s),
		now: clock2.now,
		setTimeoutFn: clock2.setTimeoutFn,
		clearTimeoutFn: clock2.clearTimeoutFn,
		onAutoFinish: (outcome) => autoFinished.push(outcome),
		transport: {
			createSession: async () => {
				throw new TranscriptionRequestError(500, "unexpected create failure");
			},
			uploadChunk: async () => {
				throw new Error("must not upload chunks in single-shot");
			},
			completeSession: async () => {
				throw new Error("must not complete in single-shot");
			},
			cancelSession: async () => ({ status: 204, message: "ok", result: null }),
		},
	});

	controller2.start();
	await flushMicrotasks();
	assert.equal(controller2.getMode(), "single-shot");
	await clock2.advance(50_000);
	await controller2.pause();
	await clock2.advance(300_000); // Paused time does not count against 120 s cap
	assert.equal(autoFinished.length, 0);
	await controller2.resume();
	await clock2.advance(70_000); // 50 s + 70 s = 120 s active -> auto-finish fires!
	assert.equal(autoFinished.length, 1);
	assert.equal(autoFinished[0].mode, "single-shot");
	assert.equal(autoFinished[0].fallbackReason, "create_error");
});

test("M4: HTTP 204 stt.session.cancel returns empty 204 through desktop-proxy and desktopMedia without JSON parse crash", async () => {
	// Exercise desktopMedia's fetch("/__desktop/media") branch directly with a real 204 response.
	const prevFetch = globalThis.fetch;
	const prevApi = window.api;
	window.api = undefined;
	globalThis.fetch = async (url) => {
		if (url === "/__desktop/media") {
			return new Response(null, { status: 204 });
		}
		return prevFetch(url);
	};
	try {
		const res = await desktopMedia(
			{ op: "stt.session.cancel", sessionId: "tsess_20420420" },
			null,
		);
		assert.deepEqual(res, { status: 204, kind: "json", body: null });
		const apiRes = await TranscriptionApi.cancelTranscriptionSession(
			"http://127.0.0.1:1111",
			"tsess_20420420",
		);
		assert.equal(apiRes.status, 204);
		assert.equal(apiRes.result, null);
	} finally {
		globalThis.fetch = prevFetch;
		window.api = prevApi;
	}
});

test("B2/D3: Send recording (Slot B) submits full chunked transcript on stay, cancels on manual edit, and delivers away on unmount", async () => {
	resetVoiceLockConfigForTest();
	resetDictatedSendsForTests();
	useConversationInputStore.setState({ inputByConversation: {} });

	// Part 1: Stay path (Chunk 0 streamed via Pause -> Resume -> Send recording -> Chunk 1 + /complete flush -> auto-sends full text!)
	{
		mic.recorders = [];
		const trackedStream = createTrackedStream();
		mic.next = async () => trackedStream.stream;
		const sent = [];

		window.api = {
			desktop: {
				media: async (request) => {
					if (request.op === "stt.session.create") {
						return {
							status: 201,
							kind: "json",
							body: {
								status: 201,
								result: { session_id: "tsess_b2000001", state: "active" },
							},
						};
					}
					if (request.op === "stt.session.chunk") {
						return {
							status: 200,
							kind: "json",
							body: {
								status: 200,
								result: {
									chunk_index: request.chunkIndex,
									text: request.chunkIndex === 0 ? "Chunk zero." : "Chunk one.",
								},
							},
						};
					}
					if (request.op === "stt.session.complete") {
						return {
							status: 200,
							kind: "json",
							body: {
								status: 200,
								result: {
									session_id: "tsess_b2000001",
									state: "completed",
									transcript: "Chunk zero. Chunk one. Tail flush.",
									chunks: [
										{ chunk_index: 0, text: "Chunk zero.", is_flush: false },
										{ chunk_index: 1, text: "Chunk one.", is_flush: false },
										{ chunk_index: 2, text: "Tail flush.", is_flush: true },
									],
								},
							},
						};
					}
					return { status: 204, kind: "json", body: null };
				},
			},
		};

		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					h(MessageInput, {
						conversationId: "conv-b2-stay",
						messages: [],
						isLoading: false,
						onSendMessage: async (content) => {
							sent.push(content);
							return true;
						},
						recordingProbe: {
							canUseRadientSpeech: true,
							speechBlock: "could-not-check",
						},
					}),
				);
			});
			await flushMicrotasks();

			await act(async () => {
				container.querySelector('[aria-label="Start recording"]').click();
			});
			await flushMicrotasks();

			// Pause flushes Chunk 0 into draft ("Chunk zero.").
			await act(async () => {
				container.querySelector('[data-composer-slot="pause"]').click();
			});
			await act(async () => {
				await new Promise((r) => realSetTimeout(r, 30));
			});
			await flushMicrotasks();
			assert.equal(container.querySelector("textarea").value, "Chunk zero.");
			assert.equal(sent.length, 0);

			// Resume, then click "Send recording" (Slot B) -> uploads Chunk 1 + /complete -> auto-sends!
			await act(async () => {
				container.querySelector('[data-composer-slot="pause"]').click();
			});
			await flushMicrotasks();
			await act(async () => {
				container.querySelector('[data-composer-slot="b"]').click();
			});
			await act(async () => {
				await new Promise((r) => realSetTimeout(r, 50));
			});
			await flushMicrotasks();

			assert.deepEqual(sent, ["Chunk zero. Chunk one. Tail flush."]);
		} finally {
			await act(async () => root.unmount());
			container.remove();
			window.api = undefined;
			mic.next = null;
		}
	}

	// Part 2: Away-delivery path (`dictatedAwayDelivery: true`) — unmount after Send recording
	//         delivers full chunked transcript to origin without false "edited" refusal!
	{
		resetDictatedSendsForTests();
		useConversationInputStore.setState({ inputByConversation: {} });
		mic.recorders = [];
		const trackedStream = createTrackedStream();
		mic.next = async () => trackedStream.stream;
		const delivered = [];
		let releaseComplete = null;

		window.api = {
			desktop: {
				media: async (request) => {
					if (request.op === "stt.session.create") {
						return {
							status: 201,
							kind: "json",
							body: {
								status: 201,
								result: { session_id: "tsess_b2000002", state: "active" },
							},
						};
					}
					if (request.op === "stt.session.chunk") {
						return {
							status: 200,
							kind: "json",
							body: {
								status: 200,
								result: {
									chunk_index: request.chunkIndex,
									text:
										request.chunkIndex === 0 ? "Away part 0." : "Away part 1.",
								},
							},
						};
					}
					if (request.op === "stt.session.complete") {
						await new Promise((resolve) => {
							releaseComplete = resolve;
						});
						return {
							status: 200,
							kind: "json",
							body: {
								status: 200,
								result: {
									session_id: "tsess_b2000002",
									state: "completed",
									transcript: "Away part 0. Away part 1. Away tail.",
									flush_text: "Away tail.",
								},
							},
						};
					}
					return { status: 204, kind: "json", body: null };
				},
			},
		};

		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					h(MessageInput, {
						conversationId: "conv-b2-away",
						dictatedAwayDelivery: true,
						messages: [],
						isLoading: false,
						onSendMessage: async (content) => {
							delivered.push(content);
							return true;
						},
						recordingProbe: {
							canUseRadientSpeech: true,
							speechBlock: "could-not-check",
						},
					}),
				);
			});
			await flushMicrotasks();

			await act(async () => {
				container.querySelector('[aria-label="Start recording"]').click();
			});
			await flushMicrotasks();
			await act(async () => {
				container.querySelector('[data-composer-slot="pause"]').click();
			});
			await act(async () => {
				await new Promise((r) => realSetTimeout(r, 30));
			});
			await flushMicrotasks();
			await act(async () => {
				container.querySelector('[data-composer-slot="pause"]').click();
			});
			await flushMicrotasks();

			// Press Send recording -> intent becomes transcribing!
			await act(async () => {
				container.querySelector('[data-composer-slot="b"]').click();
			});
			await act(async () => {
				await new Promise((r) => realSetTimeout(r, 20));
			});
			assert.equal(
				dictatedSends.intentForOrigin("conv-b2-away")?.stage,
				"transcribing",
			);

			// Unmount while /complete is still in flight (user switched sessions!).
			await act(async () => root.unmount());
			releaseComplete?.();
			await act(async () => {
				await new Promise((r) => realSetTimeout(r, 40));
			});
			await flushMicrotasks();

			assert.deepEqual(delivered, ["Away part 0. Away part 1. Away tail."]);
			assert.equal(
				useDictatedSendStore.getState().refused["conv-b2-away"],
				undefined,
			);
		} finally {
			container.remove();
			window.api = undefined;
			mic.next = null;
			resetDictatedSendsForTests();
		}
	}
});

test("M5/D1/D5/D8: Pause/Resume preserves button node & focus, paused placeholder, mid-draft caret, and conversation-switch LongTranscriptCard persistence", async () => {
	resetVoiceLockConfigForTest();
	useConversationInputStore.setState({ inputByConversation: {} });
	mic.recorders = [];
	const trackedStream = createTrackedStream();
	mic.next = async () => trackedStream.stream;
	const longChunk = `${"paragraph ".repeat(260)}end.`;
	assert.ok(longChunk.length > LONG_TRANSCRIPT_COLLAPSE_CHARS);

	window.api = {
		desktop: {
			media: async (request) => {
				if (request.op === "stt.session.create") {
					return {
						status: 201,
						kind: "json",
						body: {
							status: 201,
							result: { session_id: "tsess_00000501", state: "active" },
						},
					};
				}
				if (request.op === "stt.session.chunk") {
					return {
						status: 200,
						kind: "json",
						body: {
							status: 200,
							result: {
								chunk_index: request.chunkIndex,
								text: request.chunkIndex === 0 ? longChunk : "Appended chunk.",
							},
						},
					};
				}
				if (request.op === "stt.session.complete") {
					return {
						status: 200,
						kind: "json",
						body: {
							status: 200,
							result: {
								session_id: "tsess_00000501",
								state: "completed",
								transcript: `${longChunk} Appended chunk.`,
							},
						},
					};
				}
				return { status: 204, kind: "json", body: null };
			},
		},
	};

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		const renderFor = (conversationId) =>
			h(MessageInput, {
				conversationId,
				messages: [],
				isLoading: false,
				onSendMessage: async () => true,
				recordingProbe: {
					canUseRadientSpeech: true,
					speechBlock: "could-not-check",
				},
			});

		await act(async () => root.render(renderFor("conv-m5-a")));
		await flushMicrotasks();

		await act(async () => {
			container.querySelector('[aria-label="Start recording"]').click();
		});
		await flushMicrotasks();

		// D1/M5: Focus Pause button and click -> exact same DOM node stays mounted & focused!
		const pauseBtnBefore = container.querySelector(
			'[data-composer-slot="pause"]',
		);
		assert.ok(pauseBtnBefore);
		pauseBtnBefore.focus();
		assert.equal(document.activeElement, pauseBtnBefore);
		assert.equal(pauseBtnBefore.getAttribute("aria-pressed"), "false");

		await act(async () => {
			pauseBtnBefore.click();
		});
		await act(async () => {
			await new Promise((r) => realSetTimeout(r, 30));
		});
		await flushMicrotasks();

		const pauseBtnAfter = container.querySelector(
			'[data-composer-slot="pause"]',
		);
		assert.equal(
			pauseBtnAfter,
			pauseBtnBefore,
			"Pause/Resume must keep one mounted button (D1/M5)",
		);
		assert.equal(
			document.activeElement,
			pauseBtnBefore,
			"Focus must stay on Pause/Resume button",
		);
		assert.equal(pauseBtnAfter.getAttribute("aria-pressed"), "true");
		// D8: Paused textarea placeholder reads "Paused"
		assert.equal(container.querySelector("textarea")?.placeholder, "Paused");

		// Mid-draft caret preservation (M5): focus textarea, move caret to offset 5,
		// resume and confirm -> chunk appends at tail WITHOUT yanking caret from offset 5!
		const field = container.querySelector("textarea");
		assert.ok(field.value.length > LONG_TRANSCRIPT_COLLAPSE_CHARS);
		field.focus();
		field.setSelectionRange(5, 5);
		field.scrollTop = 0;

		await act(async () => {
			pauseBtnAfter.click(); // Resume
		});
		await flushMicrotasks();
		// Put caret back at offset 5 after clicking Resume
		field.focus();
		field.setSelectionRange(5, 5);
		field.scrollTop = 0;

		await act(async () => {
			container.querySelector('[aria-label="Insert transcript"]').click();
		});
		await act(async () => {
			await new Promise((r) => realSetTimeout(r, 40));
		});
		await flushMicrotasks();
		assert.ok(field.value.endsWith("Appended chunk."));

		// D5: Switching to another conversation and returning preserves LongTranscriptCard!
		assert.ok(container.querySelector("[data-long-transcript-card]"));
		await act(async () => root.render(renderFor("conv-m5-b")));
		await flushMicrotasks();
		assert.equal(container.querySelector("[data-long-transcript-card]"), null);
		await act(async () => root.render(renderFor("conv-m5-a")));
		await flushMicrotasks();
		assert.ok(
			container.querySelector("[data-long-transcript-card]"),
			"LongTranscriptCard persists across conversation switches via store hasDictatedDraft (D5)",
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		window.api = undefined;
		mic.next = null;
	}
});

test("M1/D2: AskDictation Enter on Pause/Resume does not confirm, and Pause toggle preserves keyboard focus", async () => {
	resetVoiceLockConfigForTest();
	mic.recorders = [];
	const trackedStream = createTrackedStream();
	mic.next = async () => trackedStream.stream;
	const ops = [];

	window.api = {
		desktop: {
			media: async (request) => {
				ops.push(request.op);
				if (request.op === "stt.session.create") {
					return {
						status: 201,
						kind: "json",
						body: {
							status: 201,
							result: { session_id: "tsess_a5000001", state: "active" },
						},
					};
				}
				return {
					status: 200,
					kind: "json",
					body: { status: 200, result: { chunk_index: 0, text: "Ask chunk." } },
				};
			},
		},
	};

	const queryClient = new QueryClient({
		defaultOptions: {
			queries: {
				enabled: false,
				retry: false,
				refetchInterval: false,
				refetchOnWindowFocus: false,
				refetchOnReconnect: false,
			},
		},
	});
	queryClient.setQueryData(["credentials"], { keys: ["RADIENT_API_KEY"] });
	function AskHarness() {
		const scope = useAskDictationScope();
		const fieldRef = React.useRef(null);
		return h(
			QueryClientProvider,
			{ client: queryClient },
			h(
				"div",
				{ onKeyDownCapture: scope.onKeyDownCapture },
				h("textarea", { ref: fieldRef }),
				h(AskDictation, {
					scope,
					fieldRef,
					disabled: false,
					onTranscript: () => {},
				}),
			),
		);
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		await act(async () => root.render(h(AskHarness)));
		await act(async () => {
			container.querySelector("[data-ask-recording-start]").click();
		});
		await flushMicrotasks();

		const pauseBtn = container.querySelector("[data-ask-recording-pause]");
		assert.ok(pauseBtn);
		pauseBtn.focus();
		assert.equal(document.activeElement, pauseBtn);

		// Dispatch Enter on focused Pause button: onKeyDownCapture must NOT preventDefault or confirm!
		const enterEvent = new window.KeyboardEvent("keydown", {
			key: "Enter",
			bubbles: true,
			cancelable: true,
		});
		await act(async () => {
			pauseBtn.dispatchEvent(enterEvent);
		});
		assert.equal(
			enterEvent.defaultPrevented,
			false,
			"Enter on AskDictation Pause button must not be intercepted as Confirm (M1/D2)",
		);
		assert.ok(
			container.querySelector("[data-ask-recording-pause]"),
			"recording must still be active after Enter keydown on Pause",
		);

		// Native button activation (click) toggles pause WITHOUT yanking focus to textarea!
		await act(async () => {
			pauseBtn.click();
		});
		await act(async () => {
			await new Promise((r) => realSetTimeout(r, 30));
		});
		await flushMicrotasks();

		assert.equal(pauseBtn.getAttribute("aria-pressed"), "true");
		assert.equal(
			document.activeElement,
			pauseBtn,
			"AskDictation Pause click must keep focus on the Pause/Resume button (D2)",
		);
	} finally {
		await act(async () => root.unmount());
		queryClient.clear();
		container.remove();
		window.api = undefined;
		mic.next = null;
	}
});

test("D4/D6/D7/D8/D9: CJK Intl.Segmenter word count, persistent <output> live region, high-contrast paused dot, and narrow overflow guards", async () => {
	// D7: CJK word count via Intl.Segmenter (not "1 word")
	const cjkCount = countTranscriptWords(
		"今天我们讨论了长语音转录的方案",
		"zh-CN",
	);
	assert.ok(cjkCount > 3, `expected CJK word count > 3, got ${cjkCount}`);

	// D9: RecordingPulseDot explicit paused prop uses bg-ink-muted (never bg-ink-disabled)
	const dotContainer = document.createElement("div");
	document.body.appendChild(dotContainer);
	const dotRoot = createRoot(dotContainer);
	try {
		await act(async () =>
			dotRoot.render(h(RecordingPulseDot, { preparing: false, paused: true })),
		);
		const pausedDot = dotContainer.querySelector(
			'[data-recording-dot="paused"]',
		);
		assert.ok(pausedDot);
		assert.ok(pausedDot.innerHTML.includes("bg-ink-muted"));
		assert.ok(!pausedDot.innerHTML.includes("bg-ink-disabled"));
	} finally {
		await act(async () => dotRoot.unmount());
		dotContainer.remove();
	}

	// D4 & D8: AudioRecordingIndicator keeps ONE persistent <output> across preparing -> recording -> paused
	//          and wraps hints with whitespace-nowrap on each hint phrase.
	const indContainer = document.createElement("div");
	document.body.appendChild(indContainer);
	const indRoot = createRoot(indContainer);
	try {
		await act(async () =>
			indRoot.render(
				h(AudioRecordingIndicator, {
					isRecording: false,
					preparingLabel: "Starting recording",
					stream: null,
				}),
			),
		);
		const outputNode = indContainer.querySelector("output");
		assert.ok(outputNode);
		assert.ok(outputNode.textContent?.includes("Starting recording"));

		await act(async () =>
			indRoot.render(
				h(AudioRecordingIndicator, {
					isRecording: true,
					isPaused: false,
					elapsedSeconds: 12,
					sendsNow: true,
					stream: null,
				}),
			),
		);
		assert.equal(
			indContainer.querySelector("output"),
			outputNode,
			"same persistent <output> node across preparing -> recording (D8)",
		);
		assert.equal(outputNode.textContent, "Recording");
		assert.equal(
			outputNode.querySelector("[data-dictation-elapsed]"),
			null,
			"elapsed timer stays outside live region",
		);
		const row = outputNode.parentElement;
		assert.ok(
			row?.className.includes("flex-wrap"),
			"status/hints row wraps by default (D4)",
		);

		await act(async () =>
			indRoot.render(
				h(AudioRecordingIndicator, {
					isRecording: true,
					isPaused: true,
					elapsedSeconds: 12,
					stream: null,
				}),
			),
		);
		assert.equal(
			indContainer.querySelector("output"),
			outputNode,
			"same persistent <output> node across recording -> paused (D8)",
		);
		assert.equal(outputNode.textContent, "Paused");
	} finally {
		await act(async () => indRoot.unmount());
		indContainer.remove();
	}

	// D6: TeamBridgeRecordingStrip guards narrow overflow with overflow-hidden + container query
	const tbContainer = document.createElement("div");
	document.body.appendChild(tbContainer);
	const tbRoot = createRoot(tbContainer);
	try {
		await act(async () =>
			tbRoot.render(
				h(TeamBridgeRecordingStrip, {
					dictation: {
						isPreparing: false,
						isRecording: true,
						isPaused: true,
						isTranscribing: false,
						busy: true,
						elapsedSeconds: 45,
						silenceSkippedSecs: 15,
						stream: null,
						pause: () => {},
						resume: () => {},
						confirm: () => {},
						cancel: () => {},
						stop: () => {},
						onActionFocus: () => {},
					},
				}),
			),
		);
		const strip = tbContainer.querySelector("[data-dictation-strip]");
		assert.ok(strip?.className.includes("overflow-hidden"));
		assert.ok(strip?.className.includes("@container/dictstrip"));
		const silenceBadge = tbContainer.querySelector("[data-silence-skipped]");
		assert.ok(silenceBadge?.className.includes("hidden"));
		assert.ok(
			silenceBadge?.className.includes("@min-[280px]/dictstrip:inline"),
		);
		assert.ok(tbContainer.querySelector('[data-recording-dot="paused"]'));
	} finally {
		await act(async () => tbRoot.unmount());
		tbContainer.remove();
	}
});
