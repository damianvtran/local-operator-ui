import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The renderer's settled-open receipt (`src/renderer/src/features/chat/open-receipt.ts`).
 *
 * Why these cases. The receipt is the one place the renderer LEAKS timing to the
 * durable interaction log, so three things must hold against the shipped
 * TypeScript (bundled in memory, the `open-trace.test.mjs` pattern):
 *   * the payload builder emits ONLY the bounded ids/numbers/labels, refuses
 *     anything out of shape and never carries free text;
 *   * the schema and the route composer agree on the wire shape (a field the
 *     builder emits must survive `desktopRequestSchema` and map to a body the
 *     server model accepts);
 *   * the reporter is single-shot, asynchronous and silent on every error path,
 *     and a host without the desktop bridge (unit tests, Storybook) is a no-op.
 */
const i18nStub = {
	name: "i18n-boundary-stub",
	setup(builder) {
		builder.onResolve({ filter: /^intl-messageformat$|^@formatjs\// }, () => ({
			path: "i18n-boundary",
			namespace: "i18n-stub",
		}));
		builder.onLoad({ filter: /.*/, namespace: "i18n-stub" }, () => ({
			contents:
				'export class IntlMessageFormat { constructor() {} format() { return ""; } }\n' +
				"export const TYPE = { literal: 0, argument: 1, number: 2, date: 3, time: 4, select: 5, plural: 6, pound: 7, tag: 8 };\n",
			loader: "js",
		}));
	},
};

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/open-receipt"; export * from "./src/renderer/src/features/chat/open-trace"; export { desktopRequestSchema, desktopEndpoint } from "./src/shared/desktop-contract"; export { sendDesktopDiagnostics } from "./src/renderer/src/shared/api/local-operator/desktop-api"; export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities"; export { streamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	plugins: [i18nStub],
});
const {
	buildOpenReceiptRequest,
	createOpenReceiptReporter,
	createOpenTracer,
	detectReceiptSurface,
	desktopRequestSchema,
	desktopEndpoint,
	recordStreamCapabilityFlags,
	sendDesktopDiagnostics,
	streamCapabilityFlags,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const STREAM = "a".repeat(32);
const SESSION = "123456abcdef";

function receipt(overrides = {}) {
	return {
		streamId: STREAM,
		sessionId: SESSION,
		chars: 4096,
		mainFetchStartEpochMs: 1000,
		mainHeadersEpochMs: 1001,
		mainFirstDataEpochMs: 1060,
		mainRecordEpochMs: 1020,
		mainFoldMs: 12.3456,
		mainObserverMs: 3,
		mainEmitMs: 0.5,
		mainSendEpochMs: 1070,
		preloadReceiptEpochMs: 1071,
		preloadReadyMs: 2,
		rendererEntryEpochMs: 1075,
		bufferedAt: 5,
		deliveryAt: 6,
		delivery: "live",
		...overrides,
	};
}

function settledEnd(overrides = {}) {
	return {
		token: 7,
		outcome: "settled",
		clickMs: 1000,
		routedMs: 1010,
		snapshotMs: 1050,
		paintedMs: 1078,
		sendableMs: 1076,
		settledMs: 1080.55,
		...overrides,
	};
}

test("the builder emits only bounded ids, numbers and the closed delivery label", () => {
	const request = buildOpenReceiptRequest(receipt(), settledEnd());
	assert.ok(request);
	assert.equal(request.op, "interactions.receipt");
	assert.equal(request.streamId, STREAM);
	assert.equal(request.sessionId, SESSION);
	assert.equal(request.clickMs, 1000);
	assert.equal(request.settledMs, 1080.6);
	assert.equal(request.routedMs, 1010);
	assert.equal(request.parsedMs, 1050);
	assert.equal(request.paintedMs, 1078);
	assert.equal(request.sendableMs, 1076);
	assert.equal(request.rendererEntryMs, 1075);
	assert.equal(request.mainFetchStartMs, 1000);
	assert.equal(request.mainHeadersMs, 1001);
	assert.equal(request.mainFirstDataMs, 1060);
	assert.equal(request.mainRecordMs, 1020);
	assert.equal(request.mainSendMs, 1070);
	assert.equal(request.preloadReceiptMs, 1071);
	assert.equal(request.mainFoldMs, 12.3);
	assert.equal(request.mainObserverMs, 3);
	assert.equal(request.mainEmitMs, 0.5);
	assert.equal(request.preloadReadyMs, 2);
	assert.equal(request.chars, 4096);
	assert.equal(request.delivery, "live");
	// No key outside the closed contract, and no string beyond the ids/label.
	const allowed = new Set([
		"op",
		"streamId",
		"sessionId",
		"clickMs",
		"settledMs",
		"routedMs",
		"parsedMs",
		"paintedMs",
		"sendableMs",
		"rendererEntryMs",
		"mainFetchStartMs",
		"mainHeadersMs",
		"mainFirstDataMs",
		"mainRecordMs",
		"mainSendMs",
		"preloadReceiptMs",
		"mainFoldMs",
		"mainObserverMs",
		"mainEmitMs",
		"preloadReadyMs",
		"chars",
		"delivery",
	]);
	assert.deepEqual(
		Object.keys(request).filter((key) => !allowed.has(key)),
		[],
	);
	for (const [key, value] of Object.entries(request)) {
		if (key === "op" || key === "streamId" || key === "sessionId") continue;
		if (key === "delivery") {
			assert.ok(["direct", "live", "replay"].includes(value));
			continue;
		}
		assert.equal(typeof value, "number", key);
	}
});

test("surface rides only through the capability gate, one closed label per surface", () => {
	const base = buildOpenReceiptRequest(receipt(), settledEnd());
	assert.ok(base);
	for (const surface of ["desktop", "relay-web", "native"]) {
		const request = buildOpenReceiptRequest(receipt(), settledEnd(), {
			surface,
			serverSupportsSurface: true,
		});
		assert.ok(request);
		assert.equal(request.surface, surface);
		// The label is the ONLY difference: every stamp and id stays identical.
		const { surface: _label, ...rest } = request;
		assert.deepEqual(rest, base);
		const parsed = desktopRequestSchema.safeParse(request);
		assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
		const endpoint = desktopEndpoint(parsed.data);
		assert.equal(endpoint.body.surface, surface);
		assert.equal(endpoint.body.stream_id, STREAM);
	}
	// An older server (no `receipt_surface` advertisement) gets today's body
	// exactly: the field must be ABSENT, never null and never a guess.
	for (const context of [
		undefined,
		{},
		{ surface: "desktop" },
		{ surface: "desktop", serverSupportsSurface: false },
		{ serverSupportsSurface: true },
	]) {
		const request = buildOpenReceiptRequest(receipt(), settledEnd(), context);
		assert.ok(request);
		assert.equal("surface" in request, false, JSON.stringify(context));
		assert.deepEqual(request, base);
	}
	// Out-of-vocabulary labels are dropped before they reach the wire.
	for (const surface of [
		"Desktop",
		"web",
		"relay_web",
		"relay web",
		"",
		" desktop",
		"desktop ",
		1,
		["desktop"],
	]) {
		const request = buildOpenReceiptRequest(receipt(), settledEnd(), {
			surface,
			serverSupportsSurface: true,
		});
		assert.ok(request);
		assert.equal("surface" in request, false, String(surface));
	}
	// The shared schema keeps the same closed vocabulary the server refuses on.
	for (const surface of [
		"web",
		"Desktop",
		"relay_web",
		"free text",
		["desktop"],
		1,
	]) {
		assert.equal(
			desktopRequestSchema.safeParse({ ...base, surface }).success,
			false,
			String(surface),
		);
	}
	assert.equal(
		desktopRequestSchema.safeParse({ ...base, surface: "native" }).success,
		true,
	);
});

test("detectReceiptSurface names only the Electron main-process pipeline", () => {
	const originalWindow = globalThis.window;
	try {
		assert.equal(detectReceiptSurface(), undefined, "node has no window");
		globalThis.window = {};
		assert.equal(detectReceiptSurface(), undefined, "host without the bridge");
		globalThis.window = { api: {} };
		assert.equal(detectReceiptSurface(), undefined, "api without desktop");
		globalThis.window = {
			api: { desktop: { request: () => Promise.resolve(null) } },
		};
		assert.equal(detectReceiptSurface(), "desktop");
	} finally {
		globalThis.window = originalWindow;
	}
});

test("the reporter labels the surface from its source, gated and throw-safe", () => {
	const sent = [];
	const make = (surfaceSource) =>
		createOpenReceiptReporter(
			(request) => sent.push(request),
			(run) => run(),
			surfaceSource,
		);
	for (const surface of ["desktop", "relay-web", "native"]) {
		const reporter = make({
			surface: () => surface,
			serverSupportsSurface: () => true,
		});
		assert.equal(reporter.report(10, receipt(), settledEnd()), true);
		assert.equal(sent.at(-1).surface, surface);
	}
	// Older server: gate closed → the receipt still rides WITHOUT the label.
	assert.equal(
		make({
			surface: () => "desktop",
			serverSupportsSurface: () => false,
		}).report(11, receipt(), settledEnd()),
		true,
	);
	assert.equal("surface" in sent.at(-1), false);
	// Undeterminable surface: omitted even on a capable server.
	assert.equal(
		make({
			surface: () => undefined,
			serverSupportsSurface: () => true,
		}).report(12, receipt(), settledEnd()),
		true,
	);
	assert.equal("surface" in sent.at(-1), false);
	// A throwing source never loses the receipt itself.
	const throwing = make({
		surface: () => {
			throw new Error("host unreadable");
		},
		serverSupportsSurface: () => true,
	});
	assert.equal(throwing.report(13, receipt(), settledEnd()), true);
	assert.equal("surface" in sent.at(-1), false);
	assert.equal(sent.at(-1).op, "interactions.receipt");
});

test("the default surface source reads the recorded capabilities answer", () => {
	const originalWindow = globalThis.window;
	try {
		const sent = [];
		recordStreamCapabilityFlags(null);
		globalThis.window = {
			api: { desktop: { request: () => Promise.resolve(null) } },
		};
		const reporter = createOpenReceiptReporter(
			(request) => sent.push(request),
			(run) => run(),
		);
		// No capabilities answer recorded yet → fail closed, no label.
		assert.equal(reporter.report(20, receipt(), settledEnd()), true);
		assert.equal("surface" in sent.at(-1), false);
		// A capabilities answer advertising the key enables the label.
		recordStreamCapabilityFlags({
			openFrame: true,
			journalOrder: true,
			peerJournalSource: true,
			receiptSurface: true,
		});
		assert.equal(reporter.report(21, receipt(), settledEnd()), true);
		assert.equal(sent.at(-1).surface, "desktop");
		// An older server's answer (no key) drops the label again.
		recordStreamCapabilityFlags({
			openFrame: true,
			journalOrder: true,
			peerJournalSource: true,
		});
		assert.equal(reporter.report(22, receipt(), settledEnd()), true);
		assert.equal("surface" in sent.at(-1), false);
	} finally {
		globalThis.window = originalWindow;
		recordStreamCapabilityFlags(null);
	}
});

test("streamCapabilityFlags projects features.receipt_surface onto the recorded gate", () => {
	const capabilities = (features) => ({
		desktop_contract: 1,
		desktop_available: true,
		desktop_auth: "bearer",
		features,
	});
	assert.equal(
		streamCapabilityFlags(capabilities({ receipt_surface: 1 })).receiptSurface,
		true,
	);
	assert.equal(
		streamCapabilityFlags(capabilities({ open_frame: 1 })).receiptSurface,
		false,
	);
	assert.equal(streamCapabilityFlags(undefined).receiptSurface, false);
});

test("the builder refuses non-settled, malformed or unbounded receipts", () => {
	assert.equal(buildOpenReceiptRequest(receipt(), null), null);
	for (const outcome of [
		"timeout",
		"superseded",
		"missing",
		"left",
		"refused",
	]) {
		assert.equal(
			buildOpenReceiptRequest(receipt(), settledEnd({ outcome })),
			null,
			outcome,
		);
	}
	assert.equal(
		buildOpenReceiptRequest(
			receipt({ streamId: "A".repeat(32) }),
			settledEnd(),
		),
		null,
	);
	assert.equal(
		buildOpenReceiptRequest(
			receipt({ streamId: "a".repeat(31) }),
			settledEnd(),
		),
		null,
	);
	assert.equal(
		buildOpenReceiptRequest(
			receipt({ sessionId: "not-a-session" }),
			settledEnd(),
		),
		null,
	);
	assert.equal(
		buildOpenReceiptRequest(receipt(), settledEnd({ clickMs: undefined })),
		null,
	);
	assert.equal(
		buildOpenReceiptRequest(receipt(), settledEnd({ settledMs: Number.NaN })),
		null,
	);
	assert.equal(
		buildOpenReceiptRequest(receipt(), settledEnd({ settledMs: 999 })),
		null,
		"settled before click is not a receipt",
	);
	// Optional stamps out of bounds are DROPPED, never sent or clamped.
	const partial = buildOpenReceiptRequest(
		receipt({
			mainFoldMs: -1,
			mainEmitMs: 10 ** 9,
			mainObserverMs: Number.POSITIVE_INFINITY,
			rendererEntryEpochMs: 1e15,
			delivery: "other",
			chars: 2.5e20,
		}),
		settledEnd({ routedMs: Number.NaN, paintedMs: -5 }),
	);
	assert.ok(partial);
	for (const key of [
		"mainFoldMs",
		"mainEmitMs",
		"mainObserverMs",
		"rendererEntryMs",
		"delivery",
		"routedMs",
		"paintedMs",
	])
		assert.equal(key in partial, false, key);
	assert.equal(partial.chars, 100_000_000);
});

test("the builder keeps a stamp AT the shared server cap and drops one past it", () => {
	// The server route model, the server logger and this builder share one cap
	// per class (`MAX_RECEIPT_SPAN_MS` = 3_600_000 ms, `MAX_RECEIPT_EPOCH_MS` =
	// 1e14): a value the server accepts is recorded, never dropped on write.
	const atCap = buildOpenReceiptRequest(
		receipt({ mainFoldMs: 3_600_000, rendererEntryEpochMs: 1e14 }),
		settledEnd(),
	);
	assert.ok(atCap);
	assert.equal(atCap.mainFoldMs, 3_600_000);
	assert.equal(atCap.rendererEntryMs, 1e14);
	const pastCap = buildOpenReceiptRequest(
		receipt({ mainFoldMs: 3_600_001, rendererEntryEpochMs: 1e14 + 1 }),
		settledEnd(),
	);
	assert.ok(pastCap);
	assert.equal("mainFoldMs" in pastCap, false);
	assert.equal("rendererEntryMs" in pastCap, false);
	const pastAnchor = buildOpenReceiptRequest(
		receipt(),
		settledEnd({ clickMs: 1e14 + 1 }),
	);
	assert.equal(pastAnchor, null, "an out-of-bound anchor refuses the receipt");
	// Schema bounds agree with the builder's (and the server's) cap.
	const request = buildOpenReceiptRequest(receipt(), settledEnd());
	assert.equal(
		desktopRequestSchema.safeParse({ ...request, mainFoldMs: 3_600_000 })
			.success,
		true,
	);
	assert.equal(
		desktopRequestSchema.safeParse({ ...request, mainFoldMs: 3_600_001 })
			.success,
		false,
	);
});

test("the request schema accepts the built payload and the endpoint maps it to the server body", () => {
	const request = buildOpenReceiptRequest(receipt(), settledEnd());
	const parsed = desktopRequestSchema.safeParse(request);
	assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
	const endpoint = desktopEndpoint(parsed.data);
	assert.equal(endpoint.method, "POST");
	assert.equal(endpoint.path, "/v1/desktop/interactions/receipt");
	assert.deepEqual(endpoint.body, {
		stream_id: STREAM,
		session_id: SESSION,
		click_ms: 1000,
		settled_ms: 1080.6,
		routed_ms: 1010,
		parsed_ms: 1050,
		painted_ms: 1078,
		sendable_ms: 1076,
		renderer_entry_ms: 1075,
		main_fetch_start_ms: 1000,
		main_headers_ms: 1001,
		main_first_data_ms: 1060,
		main_record_ms: 1020,
		main_send_ms: 1070,
		preload_receipt_ms: 1071,
		main_fold_ms: 12.3,
		main_observer_ms: 3,
		main_emit_ms: 0.5,
		preload_ready_ms: 2,
		chars: 4096,
		delivery: "live",
	});
	// Schema refusals the server would refuse too: bad ids, unknown keys, text.
	for (const bad of [
		{ ...request, streamId: "A".repeat(32) },
		{ ...request, sessionId: "nope" },
		{ ...request, clickMs: -1 },
		{ ...request, settledMs: 1e15 },
		{ ...request, chars: 1.5 },
		{ ...request, delivery: "free text" },
		{ ...request, text: "conversation content" },
		{ ...request, clickMs: undefined },
	]) {
		assert.equal(desktopRequestSchema.safeParse(bad).success, false);
	}
});

test("the reporter is single-shot, deferred and silent on a throwing transport", () => {
	const sent = [];
	const scheduled = [];
	const reporter = createOpenReceiptReporter(
		(request) => {
			sent.push(request);
			throw new Error("bridge refused");
		},
		(run) => scheduled.push(run),
	);
	const r = receipt();
	const end = settledEnd();
	assert.equal(reporter.report(3, r, end), true);
	assert.equal(sent.length, 0, "the transport must not run synchronously");
	assert.equal(scheduled.length, 1);
	assert.equal(reporter.report(3, r, end), false, "one shot per trace token");
	// Nothing throws when the deferred transport throws.
	assert.doesNotThrow(() => {
		for (const run of scheduled.splice(0)) run();
	});
	assert.equal(sent.length, 1);
	assert.equal(sent[0].op, "interactions.receipt");
	// No-op paths: no token, no settled end, bad receipt.
	let calls = 0;
	const silent = createOpenReceiptReporter(
		() => calls++,
		(run) => run(),
	);
	assert.equal(silent.report(null, r, end), false);
	assert.equal(silent.report(4, r, null), false);
	assert.equal(silent.report(5, receipt({ streamId: "bad" }), end), false);
	assert.equal(silent.report(6, r, settledEnd({ outcome: "timeout" })), false);
	assert.equal(calls, 0);
	// A second reporter reports its own token once, and the bounded dedupe
	// window never turns a fresh token away.
	assert.equal(silent.report(7, r, end), true);
	assert.equal(silent.report(8, r, end), true);
	assert.equal(calls, 2);
});

test("a trace end carries epoch stamps derived from the click bridge", () => {
	const clock = { now: 500 };
	const frames = [];
	const tasks = [];
	const lines = [];
	const tracer = createOpenTracer({
		now: () => clock.now,
		nextFrame: (callback) => frames.push(callback),
		nextTask: (callback) => tasks.push(callback),
		log: (line) => lines.push(line),
		setTimer: () => 1,
		clearTimer: () => {},
	});
	let ended = null;
	const token = tracer.begin(SESSION, "sidebar");
	tracer.onEnd(token, (end) => {
		ended = end;
	});
	clock.now = 520;
	tracer.note(SESSION, "routed", token);
	clock.now = 560;
	tracer.note(SESSION, "snapshot", token);
	clock.now = 600;
	tracer.note(SESSION, "content", token);
	for (const frame of frames.splice(0)) frame();
	clock.now = 610;
	tracer.note(SESSION, "sendable", token);
	assert.ok(ended);
	assert.equal(ended.outcome, "settled");
	assert.equal(ended.token, token);
	// One monotonic clock mapped to epoch once at begin.
	const bridge = ended.clickMs - 500;
	assert.equal(ended.clickMs - bridge, 500);
	assert.equal(ended.routedMs - bridge, 520);
	assert.equal(ended.snapshotMs - bridge, 560);
	assert.equal(ended.paintedMs - bridge, 600);
	assert.equal(ended.sendableMs - bridge, 610);
	assert.equal(ended.settledMs - bridge, 610);
	// An already-ended token gets null immediately (nothing to report).
	let late = "unset";
	tracer.onEnd(token, (end) => {
		late = end;
	});
	assert.equal(late, null);
	// The line format is unchanged: no new fields leak into the log line.
	assert.match(lines[0], /^\[open-trace\] t=1 clickEpochMs=/);
});

test("the default sender is a no-op without a desktop bridge and swallows a throwing one", () => {
	// Node: no window at all.
	assert.equal(typeof globalThis.window, "undefined");
	assert.doesNotThrow(() => sendDesktopDiagnostics({ op: "capabilities" }));
	// A window with no desktop bridge and a throwing fetch is still silent.
	const originalWindow = globalThis.window;
	const originalFetch = globalThis.fetch;
	try {
		globalThis.window = {};
		globalThis.fetch = () => {
			throw new Error("offline");
		};
		assert.doesNotThrow(() => sendDesktopDiagnostics({ op: "capabilities" }));
		// A bridge that rejects asynchronously must not surface.
		let rejected;
		globalThis.window = {
			api: {
				desktop: {
					request: () => {
						const pending = Promise.reject(new Error("old server"));
						rejected = pending;
						return pending;
					},
				},
			},
		};
		assert.doesNotThrow(() => sendDesktopDiagnostics({ op: "capabilities" }));
		assert.ok(rejected);
		rejected.catch(() => {});
		// A bridge that throws synchronously must not surface either.
		globalThis.window = {
			api: {
				desktop: {
					request: () => {
						throw new Error("bridge refused");
					},
				},
			},
		};
		assert.doesNotThrow(() => sendDesktopDiagnostics({ op: "capabilities" }));
	} finally {
		globalThis.window = originalWindow;
		globalThis.fetch = originalFetch;
	}
});
