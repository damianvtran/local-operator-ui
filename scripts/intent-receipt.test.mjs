import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The renderer's pick/answer receipt
 * (`src/renderer/src/features/chat/intent-receipt.ts`).
 *
 * Why these cases. This is the only path that stamps click -> confirmed for a
 * model/effort pick or an answer press and leaks it to the durable interaction
 * log, so against the shipped TypeScript:
 *   * the builder emits ONLY the bounded ids/stamps and the closed kind, never
 *     an out-of-shape join id and never free text;
 *   * the shared schema and the route composer agree on the wire shape (a
 *     field the builder emits survives `desktopRequestSchema` and maps to the
 *     snake_case body the server model accepts, with no stream_id);
 *   * confirmation comes ONLY from the observed applied state (the mirrored
 *     settings slot / the answer_intent frame), never from the ACK, and a
 *     failed intent posts nothing;
 *   * the tracker is single-shot, deferred, silent on transport errors and
 *     sends nothing at all against a server without `features.receipt_kind`;
 *   * the two remaining answer doors — the queued-ask reply (`answerQueuedAsk`)
 *     and the batch approval submit (`answerGateBatch`) — stamp the click in
 *     the gesture and post ONE receipt when the applied `answer_intent` frame
 *     arrives (matched by `ask_id` / `target.request_ids`), and nothing when
 *     the intent fails, the send fails, or the press is refused.
 */
const I18N_RESOLVE_FILTER = /^intl-messageformat$|^@formatjs\//;
const I18N_LOAD_FILTER = /.*/;
const i18nStub = {
	name: "i18n-boundary-stub",
	setup(builder) {
		builder.onResolve({ filter: I18N_RESOLVE_FILTER }, () => ({
			path: "i18n-boundary",
			namespace: "i18n-stub",
		}));
		builder.onLoad(
			{ filter: I18N_LOAD_FILTER, namespace: "i18n-stub" },
			() => ({
				contents:
					'export class IntlMessageFormat { constructor() {} format() { return ""; } }\n' +
					"export const TYPE = { literal: 0, argument: 1, number: 2, date: 3, time: 4, select: 5, plural: 6, pound: 7, tag: 8 };\n",
				loader: "js",
			}),
		);
	},
};

const bundle = await build({
	stdin: {
		contents:
			'export * from "./src/renderer/src/features/chat/intent-receipt"; export { answerGateBatch, answerQueuedAsk, createSendLock } from "./src/renderer/src/features/chat/ask-answer"; export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api"; export { desktopRequestSchema, desktopEndpoint, RECEIPT_KINDS, RECEIPT_JOIN_ID_PATTERN } from "./src/shared/desktop-contract"; export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities"; export { streamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";',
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
	answerGateBatch,
	answerQueuedAsk,
	buildIntentReceiptRequest,
	createIntentReceiptTracker,
	createSendLock,
	DesktopControlError,
	desktopEndpoint,
	intentReceipts,
	desktopRequestSchema,
	RECEIPT_KINDS,
	RECEIPT_JOIN_ID_PATTERN,
	recordStreamCapabilityFlags,
	streamCapabilityFlags,
	validJoinId,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const SESSION = "123456abcdef";
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const INTENT = "b".repeat(32);
const KINDS = ["model", "effort", "answer"];

function fields(overrides = {}) {
	return {
		kind: "model",
		sessionId: SESSION,
		joinId: UUID,
		clickMs: 1700000000000.123,
		confirmedMs: 1700000000145.666,
		...overrides,
	};
}

function tracker(overrides = {}) {
	const sent = [];
	const scheduled = [];
	let now = 1700000000000;
	const deps = {
		now: () => now,
		enabled: () => true,
		transport: (request) => sent.push(request),
		schedule: (run) => scheduled.push(run),
		surface: () => "desktop",
		surfaceEnabled: () => true,
		...overrides,
	};
	return {
		sent,
		scheduled,
		setNow: (value) => {
			now = value;
		},
		flush: () => {
			while (scheduled.length) scheduled.shift()();
		},
		instance: createIntentReceiptTracker(deps),
	};
}

test("the builder emits only bounded ids, stamps and the closed kind", () => {
	const request = buildIntentReceiptRequest(fields());
	assert.deepEqual(request, {
		op: "interactions.receipt",
		kind: "model",
		joinId: UUID,
		sessionId: SESSION,
		clickMs: 1700000000000.1,
		confirmedMs: 1700000000145.7,
	});
	const withAck = buildIntentReceiptRequest(
		fields({ kind: "answer", joinId: INTENT, ackMs: 1700000000020.04 }),
	);
	assert.equal(withAck.kind, "answer");
	assert.equal(withAck.joinId, INTENT);
	assert.equal(withAck.ackMs, 1700000000020.0);
	// No key outside the closed contract, and no string beyond the ids/kind.
	const allowed = new Set([
		"op",
		"kind",
		"joinId",
		"sessionId",
		"clickMs",
		"ackMs",
		"confirmedMs",
		"surface",
	]);
	assert.deepEqual(
		Object.keys(withAck).filter((key) => !allowed.has(key)),
		[],
	);
	for (const kind of KINDS) {
		assert.equal(
			buildIntentReceiptRequest(
				fields({ kind, joinId: kind === "answer" ? INTENT : UUID }),
			).kind,
			kind,
		);
	}
});

test("the builder refuses every out-of-shape id and stamp", () => {
	// Each kind accepts its own join id shape alone, mirroring the server.
	assert.equal(validJoinId("answer", INTENT), true);
	assert.equal(validJoinId("model", UUID), true);
	assert.equal(validJoinId("effort", UUID), true);
	assert.equal(validJoinId("answer", UUID), false);
	assert.equal(validJoinId("model", INTENT), false);
	assert.equal(validJoinId("effort", "free text"), false);
	assert.equal(validJoinId("model", UUID.toUpperCase()), false);
	assert.equal(validJoinId("answer", "b".repeat(31)), false);
	assert.deepEqual([...RECEIPT_KINDS], ["open", "model", "effort", "answer"]);
	assert.ok(RECEIPT_JOIN_ID_PATTERN.test(UUID));
	assert.ok(RECEIPT_JOIN_ID_PATTERN.test(INTENT));
	for (const bad of [
		fields({ sessionId: "bad" }),
		fields({ sessionId: "ABCDEF123456" }),
		fields({ joinId: INTENT }),
		fields({ kind: "effort", joinId: INTENT }),
		fields({ kind: "fast" }),
		fields({ kind: "open", joinId: INTENT }),
		fields({ confirmedMs: fields().clickMs - 1 }),
		fields({ clickMs: -1 }),
		fields({ confirmedMs: 1e20 }),
		fields({ confirmedMs: Number.NaN }),
	]) {
		assert.equal(buildIntentReceiptRequest(bad), null, JSON.stringify(bad));
	}
	// An out-of-range OPTIONAL stamp is dropped, never a reason to lose the receipt.
	const noAck = buildIntentReceiptRequest(
		fields({ ackMs: Number.POSITIVE_INFINITY }),
	);
	assert.ok(noAck);
	assert.equal("ackMs" in noAck, false);
});

test("the wire body is the snake_case fields the server model accepts, with no stream_id", () => {
	for (const kind of KINDS) {
		const request = buildIntentReceiptRequest(
			fields({
				kind,
				joinId: kind === "answer" ? INTENT : UUID,
				ackMs: 1700000000020,
			}),
		);
		const parsed = desktopRequestSchema.safeParse(request);
		assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
		const endpoint = desktopEndpoint(parsed.data);
		assert.equal(endpoint.path, "/v1/desktop/interactions/receipt");
		assert.equal(endpoint.method, "POST");
		assert.deepEqual(endpoint.body, {
			kind,
			join_id: kind === "answer" ? INTENT : UUID,
			session_id: SESSION,
			click_ms: 1700000000000.1,
			ack_ms: 1700000000020.0,
			confirmed_ms: 1700000000145.7,
		});
		assert.equal("stream_id" in endpoint.body, false);
	}
	// The shared schema keeps refusing out-of-shape values before any socket.
	const base = buildIntentReceiptRequest(fields());
	for (const bad of [
		{ ...base, kind: "fast" },
		{ ...base, kind: "free text" },
		{ ...base, joinId: "free text" },
		{ ...base, joinId: UUID.toUpperCase() },
		{ ...base, confirmedMs: -1 },
		{ ...base, ackMs: "1700000000020" },
		{ ...base, extra: "conversation content" },
	]) {
		assert.equal(
			desktopRequestSchema.safeParse(bad).success,
			false,
			JSON.stringify(bad),
		);
	}
});

test("a model/effort pick confirms only when the slot actually reads applied", () => {
	const t = tracker();
	const requestId = UUID;
	t.instance.beginSettingsPick(SESSION, "model", requestId);
	// The reply only ACKs (slot pending): nothing posts yet.
	t.setNow(1700000000050);
	t.instance.noteSettingsReply(SESSION, "model", requestId, {
		kind: "model",
		request_id: requestId,
		state: "pending",
	});
	assert.deepEqual(t.scheduled, []);
	// Frames for other requests/kinds or non-terminal states never confirm.
	t.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: `${"1".repeat(8)}-${UUID.slice(9)}`,
		state: "applied",
	});
	t.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: requestId,
		state: "applying",
	});
	assert.deepEqual(t.scheduled, []);
	// The applied echo lands: ONE receipt, scheduled (never sent synchronously).
	t.setNow(1700000000150);
	t.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: requestId,
		state: "applied",
	});
	assert.equal(
		t.sent.length,
		0,
		"transport must be scheduled, not synchronous",
	);
	assert.equal(t.scheduled.length, 1);
	t.flush();
	assert.equal(t.sent.length, 1);
	const [request] = t.sent;
	assert.equal(request.kind, "model");
	assert.equal(request.joinId, requestId);
	assert.equal(request.sessionId, SESSION);
	assert.equal(request.clickMs, 1700000000000);
	assert.equal(request.ackMs, 1700000000050);
	assert.equal(request.confirmedMs, 1700000000150);
	assert.equal(request.surface, "desktop");
	// Single-shot: a repeated frame or a late reply changes nothing.
	t.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: requestId,
		state: "applied",
	});
	t.instance.noteSettingsReply(SESSION, "model", requestId, {
		kind: "model",
		request_id: requestId,
		state: "applied",
	});
	t.flush();
	assert.equal(t.sent.length, 1);
});

test("a pick whose reply already reads applied confirms at the reply", () => {
	const t = tracker();
	t.instance.beginSettingsPick(SESSION, "effort", UUID);
	t.setNow(1700000000080);
	t.instance.noteSettingsReply(SESSION, "effort", UUID, {
		kind: "effort",
		request_id: UUID,
		state: "applied",
	});
	t.flush();
	assert.equal(t.sent.length, 1);
	assert.equal(t.sent[0].kind, "effort");
	assert.equal(t.sent[0].joinId, UUID);
	assert.equal(t.sent[0].confirmedMs, 1700000000080);
});

test("a failed or superseded pick, a failed submit and other kinds post nothing", () => {
	const t = tracker();
	t.instance.beginSettingsPick(SESSION, "model", UUID);
	t.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: UUID,
		state: "failed",
	});
	t.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: UUID,
		state: "applied",
	});
	t.flush();
	assert.equal(t.sent.length, 0, "a failed pick never confirms afterwards");
	// A failed POST drops the tracked click.
	t.instance.beginSettingsPick(SESSION, "model", UUID);
	t.instance.abandonSettingsPick(UUID);
	t.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: UUID,
		state: "applied",
	});
	// fast/cwd are not receipt kinds.
	t.instance.beginSettingsPick(SESSION, "fast", UUID);
	t.instance.beginSettingsPick(SESSION, "cwd", UUID);
	t.instance.noteSettingsFrame(SESSION, "fast", {
		kind: "fast",
		request_id: UUID,
		state: "applied",
	});
	t.flush();
	assert.equal(t.sent.length, 0);
});

test("an answer press confirms on the applied answer_intent frame with the intent id as join id", () => {
	const t = tracker();
	const token = t.instance.beginAnswerPress(SESSION, { request_id: "req-1" });
	assert.ok(token);
	// The 202 reply only ACKs (pending) and teaches the intent id.
	t.setNow(1700000000020);
	t.instance.noteAnswerReply(token, {
		detail: "accepted",
		state: "pending",
		intent_id: INTENT,
		seq: 3,
	});
	assert.deepEqual(t.scheduled, []);
	t.setNow(1700000000200);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: INTENT,
		seq: 3,
		kind: "answer",
		state: "applied",
		target: { request_id: "req-1" },
	});
	assert.equal(t.sent.length, 0);
	assert.equal(t.scheduled.length, 1);
	t.flush();
	assert.equal(t.sent.length, 1);
	assert.deepEqual(t.sent[0], {
		op: "interactions.receipt",
		kind: "answer",
		joinId: INTENT,
		sessionId: SESSION,
		clickMs: 1700000000000,
		ackMs: 1700000000020,
		confirmedMs: 1700000000200,
		surface: "desktop",
	});
	// Single-shot on a repeated frame.
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: INTENT,
		seq: 3,
		kind: "answer",
		state: "applied",
		target: { request_id: "req-1" },
	});
	t.flush();
	assert.equal(t.sent.length, 1);
});

test("an answer whose frame lands before the reply still confirms, joined by target and frame id", () => {
	const t = tracker();
	const token = t.instance.beginAnswerPress(SESSION, { request_id: "req-2" });
	assert.ok(token);
	// Frame first: matched by the gate's request_id, join id is the intent id.
	t.setNow(1700000000035);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: INTENT,
		seq: 1,
		kind: "answer",
		state: "applied",
		target: { request_id: "req-2" },
	});
	t.flush();
	assert.equal(t.sent.length, 1);
	assert.equal(t.sent[0].joinId, INTENT);
	assert.equal(t.sent[0].confirmedMs, 1700000000035);
	// The late synchronous 200 reply (no intent_id) changes nothing.
	t.instance.noteAnswerReply(token, { detail: "answered" });
	t.flush();
	assert.equal(t.sent.length, 1);
});

test("a synchronous 200 answer relies on the applied frame, and failures post nothing", () => {
	const t = tracker();
	const okToken = t.instance.beginAnswerPress(SESSION, { request_id: "req-3" });
	t.instance.noteAnswerReply(okToken, { detail: "answered" });
	assert.deepEqual(t.scheduled, []);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: INTENT,
		seq: 2,
		kind: "answer",
		state: "applied",
		target: { request_id: "req-3" },
	});
	t.flush();
	assert.equal(t.sent.length, 1);

	const failToken = t.instance.beginAnswerPress(SESSION, {
		request_id: "req-4",
	});
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "c".repeat(32),
		seq: 3,
		kind: "answer",
		state: "failed",
		target: { request_id: "req-4" },
	});
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "c".repeat(32),
		seq: 3,
		kind: "answer",
		state: "applied",
		target: { request_id: "req-4" },
	});
	// Frames for another session / gate do not match.
	t.instance.observeAnswerIntentFrame("abcdef123456", {
		id: INTENT,
		seq: 4,
		kind: "answer",
		state: "applied",
		target: { request_id: "req-3" },
	});
	// A refused press is abandoned explicitly.
	const abandoned = t.instance.beginAnswerPress(SESSION, {
		request_id: "req-5",
	});
	t.instance.abandon(abandoned);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "d".repeat(32),
		seq: 5,
		kind: "answer",
		state: "applied",
		target: { request_id: "req-5" },
	});
	t.flush();
	assert.equal(t.sent.length, 1);
	assert.ok(failToken);
});

test("an older server (no receipt_kind) gets nothing, and a broken transport never throws", () => {
	const off = tracker({ enabled: () => false });
	off.instance.beginSettingsPick(SESSION, "model", UUID);
	off.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: UUID,
		state: "applied",
	});
	assert.equal(
		off.instance.beginAnswerPress(SESSION, { request_id: "r" }),
		null,
	);
	off.instance.observeAnswerIntentFrame(SESSION, {
		id: INTENT,
		seq: 1,
		kind: "answer",
		state: "applied",
		target: { request_id: "r" },
	});
	off.flush();
	assert.equal(off.sent.length, 0);
	assert.equal(off.scheduled.length, 0);

	// A capability read that throws fails closed, never blocks the gesture.
	const broken = tracker({
		enabled: () => {
			throw new Error("host unreadable");
		},
	});
	broken.instance.beginSettingsPick(SESSION, "model", UUID);
	assert.equal(
		broken.instance.beginAnswerPress(SESSION, { request_id: "r" }),
		null,
	);

	// A throwing transport is swallowed when the deferred task runs.
	let calls = 0;
	const throwing = tracker({
		transport: () => {
			calls += 1;
			throw new Error("bridge gone");
		},
	});
	throwing.instance.beginSettingsPick(SESSION, "model", UUID);
	throwing.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: UUID,
		state: "applied",
	});
	assert.doesNotThrow(() => throwing.flush());
	assert.equal(calls, 1);
});

test("the surface label rides only through its own capability gate", () => {
	const unsupported = tracker({ surfaceEnabled: () => false });
	unsupported.instance.beginSettingsPick(SESSION, "model", UUID);
	unsupported.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: UUID,
		state: "applied",
	});
	unsupported.flush();
	assert.equal("surface" in unsupported.sent[0], false);
	const unnamed = tracker({ surface: () => undefined });
	unnamed.instance.beginSettingsPick(SESSION, "model", UUID);
	unnamed.instance.noteSettingsFrame(SESSION, "model", {
		kind: "model",
		request_id: UUID,
		state: "applied",
	});
	unnamed.flush();
	assert.equal("surface" in unnamed.sent[0], false);
});

test("the capabilities plumbing carries receipt_kind into the recorded stream flags", () => {
	const capabilities = {
		desktop_contract: 1,
		desktop_available: true,
		desktop_auth: "bearer",
		features: { receipt_kind: 1, receipt_surface: 1 },
	};
	const flags = streamCapabilityFlags(capabilities);
	assert.equal(flags.receiptKind, true);
	assert.equal(flags.receiptSurface, true);
	const without = streamCapabilityFlags({
		...capabilities,
		features: { receipt_surface: 1 },
	});
	assert.equal(without.receiptKind, false);
	try {
		recordStreamCapabilityFlags({ ...flags, receiptKind: true });
		recordStreamCapabilityFlags(null);
	} finally {
		recordStreamCapabilityFlags(null);
	}
});

const DURABLE_CAPABILITIES = {
	desktop_contract: 1,
	desktop_available: true,
	desktop_auth: "bearer",
	features: { receipt_kind: 1, receipt_surface: 1 },
};

/** The real singleton tracker over a fake host + fake timers, for door wiring tests. */
function installReceiptHost(t, startMs = 1700000000000) {
	const posted = [];
	const previousWindow = globalThis.window;
	globalThis.window = {
		api: {
			desktop: {
				request: (request) => {
					posted.push(request);
					return Promise.resolve({
						status: 200,
						body: { result: { recorded: true } },
					});
				},
			},
		},
	};
	recordStreamCapabilityFlags(streamCapabilityFlags(DURABLE_CAPABILITIES));
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startMs });
	return {
		posted,
		tick: (ms) => t.mock.timers.tick(ms),
		setTime: (ms) => t.mock.timers.setTime(ms),
		restore: () => {
			t.mock.timers.reset();
			recordStreamCapabilityFlags(null);
			globalThis.window = previousWindow;
		},
	};
}

test("a batch approval press confirms on the applied batch frame whose target.request_ids names a gate", () => {
	const t = tracker();
	const token = t.instance.beginAnswerPress(SESSION, {
		request_ids: ["req-a", "req-b"],
	});
	assert.ok(token);
	assert.equal(t.instance.beginAnswerPress(SESSION, { request_ids: [] }), null);
	// The 202 acceptance only ACKs (and teaches the batch intent id).
	t.setNow(1700000000030);
	t.instance.noteAnswerReply(token, {
		detail: "accepted",
		state: "pending",
		intent_id: INTENT,
		seq: 4,
	});
	t.flush();
	assert.equal(t.sent.length, 0);
	// A batch frame naming other gates neither confirms nor consumes it.
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "e".repeat(32),
		seq: 1,
		kind: "batch",
		state: "applied",
		target: { request_ids: ["req-other"] },
	});
	t.flush();
	assert.equal(t.sent.length, 0);
	// The applied frame confirms with the frame's own intent id as the join id.
	t.setNow(1700000000260);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: INTENT,
		seq: 4,
		kind: "batch",
		state: "applied",
		target: { request_ids: ["req-a", "req-b"], epoch: "epoch-1" },
	});
	assert.equal(t.sent.length, 0);
	t.flush();
	assert.equal(t.sent.length, 1);
	assert.deepEqual(t.sent[0], {
		op: "interactions.receipt",
		kind: "answer",
		joinId: INTENT,
		sessionId: SESSION,
		clickMs: 1700000000000,
		ackMs: 1700000000030,
		confirmedMs: 1700000000260,
		surface: "desktop",
	});
	// Single-shot on a repeated frame.
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: INTENT,
		seq: 4,
		kind: "batch",
		state: "applied",
		target: { request_ids: ["req-a"] },
	});
	t.flush();
	assert.equal(t.sent.length, 1);
});

test("a failed batch intent posts nothing", () => {
	const t = tracker();
	const token = t.instance.beginAnswerPress(SESSION, {
		request_ids: ["req-f1", "req-f2"],
	});
	assert.ok(token);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "f".repeat(32),
		seq: 2,
		kind: "batch",
		state: "failed",
		target: { request_ids: ["req-f1", "req-f2"] },
	});
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "f".repeat(32),
		seq: 2,
		kind: "batch",
		state: "applied",
		target: { request_ids: ["req-f1", "req-f2"] },
	});
	t.flush();
	assert.equal(t.sent.length, 0);
});

test("a queued-ask press confirms on the applied answer_intent frame joined by ask_id", () => {
	const t = tracker();
	const token = t.instance.beginAnswerPress(SESSION, { ask_id: "ask-7" });
	assert.ok(token);
	t.setNow(1700000000040);
	t.instance.noteAnswerReply(token, {
		detail: "accepted",
		state: "pending",
		intent_id: INTENT,
	});
	t.setNow(1700000000310);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: INTENT,
		seq: 5,
		kind: "answer",
		state: "applied",
		target: { ask_id: "ask-7" },
	});
	t.flush();
	assert.equal(t.sent.length, 1);
	assert.deepEqual(t.sent[0], {
		op: "interactions.receipt",
		kind: "answer",
		joinId: INTENT,
		sessionId: SESSION,
		clickMs: 1700000000000,
		ackMs: 1700000000040,
		confirmedMs: 1700000000310,
		surface: "desktop",
	});

	// A frame for another ask does not match; a failed frame drops the gesture.
	const failed = t.instance.beginAnswerPress(SESSION, { ask_id: "ask-8" });
	assert.ok(failed);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "a".repeat(32),
		seq: 6,
		kind: "answer",
		state: "applied",
		target: { ask_id: "ask-9" },
	});
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "9".repeat(32),
		seq: 7,
		kind: "answer",
		state: "failed",
		target: { ask_id: "ask-8" },
	});
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "9".repeat(32),
		seq: 7,
		kind: "answer",
		state: "applied",
		target: { ask_id: "ask-8" },
	});
	t.flush();
	assert.equal(t.sent.length, 1);
});

test("the queued-ask door posts one receipt on the applied frame, and nothing on failure or refusal", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_Q = "a1b2c3d4e5f6";
		const INTENT_Q = "1".repeat(32);
		const lock = createSendLock();
		const outcome = await answerQueuedAsk(
			{
				taskId: "ask-1",
				answers: { q1: ["yes"] },
				sessionId: SESSION_Q,
				lock,
			},
			async () => ({
				detail: "accepted",
				state: "pending",
				intent_id: INTENT_Q,
			}),
		);
		assert.deepEqual(outcome, { status: "sent" });
		assert.equal(host.posted.length, 0, "the ACK alone never posts");
		host.tick(120);
		intentReceipts.observeAnswerIntentFrame(SESSION_Q, {
			id: INTENT_Q,
			seq: 1,
			kind: "answer",
			state: "applied",
			target: { ask_id: "ask-1" },
		});
		assert.equal(host.posted.length, 0, "the receipt rides a later timer task");
		host.tick(0);
		assert.equal(host.posted.length, 1);
		assert.deepEqual(host.posted[0], {
			op: "interactions.receipt",
			kind: "answer",
			joinId: INTENT_Q,
			sessionId: SESSION_Q,
			clickMs: 1700000000000,
			ackMs: 1700000000000,
			confirmedMs: 1700000000120,
			surface: "desktop",
		});
		// A repeated applied frame posts nothing more.
		intentReceipts.observeAnswerIntentFrame(SESSION_Q, {
			id: INTENT_Q,
			seq: 1,
			kind: "answer",
			state: "applied",
			target: { ask_id: "ask-1" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 1);

		// A send that throws abandons the gesture: an applied frame posts nothing.
		const failed = await answerQueuedAsk(
			{
				taskId: "ask-2",
				answers: { q1: ["yes"] },
				sessionId: SESSION_Q,
				lock,
			},
			async () => {
				throw new Error("bridge gone");
			},
		);
		assert.equal(failed.status, "failed");
		intentReceipts.observeAnswerIntentFrame(SESSION_Q, {
			id: "2".repeat(32),
			seq: 2,
			kind: "answer",
			state: "applied",
			target: { ask_id: "ask-2" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 1, "a failed send posts nothing");

		// A failed intent frame drops the gesture: no receipt for it.
		await answerQueuedAsk(
			{
				taskId: "ask-3",
				answers: { q1: ["yes"] },
				sessionId: SESSION_Q,
				lock,
			},
			async () => ({
				detail: "accepted",
				state: "pending",
				intent_id: "3".repeat(32),
			}),
		);
		intentReceipts.observeAnswerIntentFrame(SESSION_Q, {
			id: "3".repeat(32),
			seq: 3,
			kind: "answer",
			state: "failed",
			target: { ask_id: "ask-3" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_Q, {
			id: "3".repeat(32),
			seq: 3,
			kind: "answer",
			state: "applied",
			target: { ask_id: "ask-3" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 1, "a failed intent posts nothing");

		// A refused press (lock already held) never sends and never posts.
		lock.tryAcquire();
		let called = 0;
		const refused = await answerQueuedAsk(
			{
				taskId: "ask-4",
				answers: { q1: ["yes"] },
				sessionId: SESSION_Q,
				lock,
			},
			async () => {
				called += 1;
			},
		);
		lock.release();
		assert.deepEqual(refused, { status: "refused" });
		assert.equal(called, 0);
		host.tick(0);
		assert.equal(host.posted.length, 1);
	} finally {
		host.restore();
	}
});

test("the batch answer door posts one receipt joined to the batch intent once applied", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_B = "0f0e0d0c0b0a";
		const INTENT_B = "4".repeat(32);
		const gates = [
			{ kind: "approval", request_id: "batch-1" },
			{ kind: "approval", request_id: "batch-2" },
		];
		// Durable acceptance (202 AnswerReceipt): the ACK teaches the intent id;
		// the applied batch frame is the confirmation.
		const outcome = await answerGateBatch(
			{
				gates,
				sessionId: SESSION_B,
				epoch: "epoch-1",
				verdict: true,
				lock: createSendLock(),
				sendBatch: async () => ({
					detail: "accepted",
					state: "pending",
					intent_id: INTENT_B,
					seq: 2,
					replayed: false,
				}),
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		assert.deepEqual(outcome, { status: "sent", done: 0, total: 2 });
		assert.equal(host.posted.length, 0, "the 202 ACK alone never posts");
		host.tick(230);
		intentReceipts.observeAnswerIntentFrame(SESSION_B, {
			id: INTENT_B,
			seq: 2,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["batch-1", "batch-2"], epoch: "epoch-1" },
		});
		assert.equal(host.posted.length, 0);
		host.tick(0);
		assert.equal(host.posted.length, 1);
		assert.deepEqual(host.posted[0], {
			op: "interactions.receipt",
			kind: "answer",
			joinId: INTENT_B,
			sessionId: SESSION_B,
			clickMs: 1700000000000,
			ackMs: 1700000000000,
			confirmedMs: 1700000000230,
			surface: "desktop",
		});
		// A repeated applied frame posts nothing more.
		intentReceipts.observeAnswerIntentFrame(SESSION_B, {
			id: INTENT_B,
			seq: 2,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["batch-1", "batch-2"], epoch: "epoch-1" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 1);

		// A 200 summary of an owner that settled inside the grace: the reply has no
		// intent id, so the applied frame's own id is the join.
		const FAST_INTENT = "5".repeat(32);
		const fast = await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "fast-1" },
					{ kind: "approval", request_id: "fast-2" },
				],
				sessionId: SESSION_B,
				epoch: "epoch-1",
				verdict: false,
				lock: createSendLock(),
				sendBatch: async () => ({
					epoch: "epoch-1",
					answered: 2,
					results: [
						{ request_id: "fast-1", ok: true, status: 200 },
						{ request_id: "fast-2", ok: true, status: 200 },
					],
				}),
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		assert.deepEqual(fast, { status: "sent", done: 2, total: 2 });
		assert.equal(host.posted.length, 1);
		host.tick(40);
		intentReceipts.observeAnswerIntentFrame(SESSION_B, {
			id: FAST_INTENT,
			seq: 3,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["fast-1", "fast-2"], epoch: "epoch-1" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 2);
		assert.equal(host.posted[1].joinId, FAST_INTENT);
		assert.equal(host.posted[1].confirmedMs, 1700000000270);

		// A transport failure abandons the gesture: no receipt.
		const broken = await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "broken-1" },
					{ kind: "approval", request_id: "broken-2" },
				],
				sessionId: SESSION_B,
				epoch: "epoch-1",
				verdict: true,
				lock: createSendLock(),
				sendBatch: async () => {
					throw new Error("bridge gone");
				},
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		assert.equal(broken.status, "partial");
		intentReceipts.observeAnswerIntentFrame(SESSION_B, {
			id: "6".repeat(32),
			seq: 4,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["broken-1", "broken-2"] },
		});
		host.tick(0);
		assert.equal(host.posted.length, 2, "a failed send posts nothing");

		// A failed batch intent posts nothing either.
		await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "deny-1" },
					{ kind: "approval", request_id: "deny-2" },
				],
				sessionId: SESSION_B,
				epoch: "epoch-1",
				verdict: false,
				lock: createSendLock(),
				sendBatch: async () => ({
					detail: "accepted",
					state: "pending",
					intent_id: "7".repeat(32),
				}),
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		intentReceipts.observeAnswerIntentFrame(SESSION_B, {
			id: "7".repeat(32),
			seq: 5,
			kind: "batch",
			state: "failed",
			target: { request_ids: ["deny-1", "deny-2"] },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_B, {
			id: "7".repeat(32),
			seq: 5,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["deny-1", "deny-2"] },
		});
		host.tick(0);
		assert.equal(host.posted.length, 2, "a failed batch intent posts nothing");

		// A refused batch (one gate) sends nothing and posts nothing.
		let batchCalled = 0;
		const refused = await answerGateBatch(
			{
				gates: [{ kind: "approval", request_id: "solo-1" }],
				sessionId: SESSION_B,
				epoch: "epoch-1",
				verdict: true,
				lock: createSendLock(),
				sendBatch: async () => {
					batchCalled += 1;
				},
			},
			async () => {},
		);
		assert.deepEqual(refused, { status: "refused" });
		assert.equal(batchCalled, 0);
		host.tick(0);
		assert.equal(host.posted.length, 2);
	} finally {
		host.restore();
	}
});

test("a refused batch drops its token so a retry posts one receipt on its own intent", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_R = "0a1b2c3d4e5f";
		const gates = [
			{ kind: "approval", request_id: "refused-1" },
			{ kind: "approval", request_id: "refused-2" },
		];
		// 200 summary with every item failed: the gesture was refused -> abandon.
		const refused = await answerGateBatch(
			{
				gates,
				sessionId: SESSION_R,
				epoch: "epoch-1",
				verdict: true,
				lock: createSendLock(),
				sendBatch: async () => ({
					epoch: "epoch-1",
					answered: 0,
					results: [
						{
							request_id: "refused-1",
							ok: false,
							status: 422,
							detail: "still pending",
						},
						{
							request_id: "refused-2",
							ok: false,
							status: 422,
							detail: "still pending",
						},
					],
				}),
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		assert.equal(refused.status, "partial");
		host.tick(10);
		// Retry accepted durably: only the retry's token is live.
		const RETRY_INTENT = "8".repeat(32);
		const retry = await answerGateBatch(
			{
				gates,
				sessionId: SESSION_R,
				epoch: "epoch-1",
				verdict: true,
				lock: createSendLock(),
				sendBatch: async () => ({
					detail: "accepted",
					state: "pending",
					intent_id: RETRY_INTENT,
				}),
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		assert.deepEqual(retry, { status: "sent", done: 0, total: 2 });
		host.tick(80);
		intentReceipts.observeAnswerIntentFrame(SESSION_R, {
			id: RETRY_INTENT,
			seq: 1,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["refused-1", "refused-2"], epoch: "epoch-1" },
		});
		host.tick(0);
		assert.equal(
			host.posted.length,
			1,
			"exactly ONE receipt for the retried batch",
		);
		assert.equal(host.posted[0].joinId, RETRY_INTENT);
		assert.equal(host.posted[0].clickMs, 1700000000010);
		assert.equal(host.posted[0].ackMs, 1700000000010);
		assert.equal(host.posted[0].confirmedMs, 1700000000090);
	} finally {
		host.restore();
	}
});

test("a batch whose summary was all already-settled 409 skips drops its token", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_S = "1a2b3c4d5e6f";
		// 200 summary: every item is a bare same-epoch 409 (already settled
		// elsewhere), so nothing of this gesture answered anything.
		const outcome = await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "skip-1" },
					{ kind: "approval", request_id: "skip-2" },
				],
				sessionId: SESSION_S,
				epoch: "epoch-1",
				verdict: false,
				lock: createSendLock(),
				sendBatch: async () => ({
					epoch: "epoch-1",
					answered: 0,
					results: [
						{ request_id: "skip-1", ok: false, status: 409 },
						{ request_id: "skip-2", ok: false, status: 409 },
					],
				}),
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		assert.deepEqual(outcome, { status: "sent", done: 0, total: 2 });
		host.tick(60);
		intentReceipts.observeAnswerIntentFrame(SESSION_S, {
			id: "9".repeat(32),
			seq: 1,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["skip-1", "skip-2"], epoch: "epoch-1" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_S, {
			id: "a".repeat(32),
			seq: 2,
			kind: "answer",
			state: "applied",
			target: { request_id: "skip-1" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 0, "an all-409 skip posts nothing");

		// The sequential fallback's all-skip case (no batch route, every item a
		// bare same-epoch 409) drops its token too.
		const seqOutcome = await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "seq-1" },
					{ kind: "approval", request_id: "seq-2" },
				],
				sessionId: SESSION_S,
				epoch: "epoch-1",
				verdict: false,
				lock: createSendLock(),
				getLiveEpoch: () => "epoch-1",
				sendBatch: async () => {
					throw new DesktopControlError(404, "Not found");
				},
			},
			async () => {
				throw new DesktopControlError(409, "already settled");
			},
		);
		assert.deepEqual(seqOutcome, { status: "sent", done: 0, total: 2 });
		host.tick(30);
		intentReceipts.observeAnswerIntentFrame(SESSION_S, {
			id: "b".repeat(32),
			seq: 3,
			kind: "answer",
			state: "applied",
			target: { request_id: "seq-1" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_S, {
			id: "c".repeat(32),
			seq: 4,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["seq-1", "seq-2"] },
		});
		host.tick(0);
		assert.equal(host.posted.length, 0);
	} finally {
		host.restore();
	}
});

test("overlapping single and batch gestures confirm only on their own frames", () => {
	const t = tracker();
	const single = t.instance.beginAnswerPress(SESSION, { request_id: "ov-a" });
	const batch = t.instance.beginAnswerPress(SESSION, {
		request_ids: ["ov-a", "ov-b"],
	});
	assert.ok(single);
	assert.ok(batch);
	// The single intent's applied frame answers ONLY the single press.
	t.setNow(1700000000050);
	const SINGLE_INTENT = "b".repeat(32);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: SINGLE_INTENT,
		seq: 1,
		kind: "answer",
		state: "applied",
		target: { request_id: "ov-a" },
	});
	t.flush();
	assert.equal(t.sent.length, 1);
	assert.equal(t.sent[0].joinId, SINGLE_INTENT);
	// The batch intent's applied frame answers ONLY the batch press.
	t.setNow(1700000000210);
	const BATCH_INTENT = "c".repeat(32);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: BATCH_INTENT,
		seq: 2,
		kind: "batch",
		state: "applied",
		target: { request_ids: ["ov-a", "ov-b"], epoch: "epoch-1" },
	});
	t.flush();
	assert.equal(t.sent.length, 2);
	assert.equal(t.sent[1].joinId, BATCH_INTENT);
	assert.equal(t.sent[1].confirmedMs, 1700000000210);

	// And a batch frame arriving first does not consume a pending single token.
	const single2 = t.instance.beginAnswerPress(SESSION, { request_id: "ov-c" });
	const batch2 = t.instance.beginAnswerPress(SESSION, {
		request_ids: ["ov-c", "ov-d"],
	});
	const BATCH_ID_2 = "d".repeat(32);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: BATCH_ID_2,
		seq: 3,
		kind: "batch",
		state: "applied",
		target: { request_ids: ["ov-c", "ov-d"] },
	});
	t.flush();
	assert.equal(t.sent.length, 3);
	assert.equal(t.sent[2].joinId, BATCH_ID_2);
	const SINGLE_ID_2 = "e".repeat(32);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: SINGLE_ID_2,
		seq: 4,
		kind: "answer",
		state: "applied",
		target: { request_id: "ov-c" },
	});
	t.flush();
	assert.equal(t.sent.length, 4);
	assert.equal(t.sent[3].joinId, SINGLE_ID_2);
	assert.ok(single2);
	assert.ok(batch2);
});

test("a failed batch frame kills only its own batch token, never a pending single press", () => {
	const t = tracker();
	const single = t.instance.beginAnswerPress(SESSION, { request_id: "fb-a" });
	const batch = t.instance.beginAnswerPress(SESSION, {
		request_ids: ["fb-a", "fb-b"],
	});
	// The batch intent failed: its token dies, the single token survives.
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "f".repeat(32),
		seq: 1,
		kind: "batch",
		state: "failed",
		target: { request_ids: ["fb-a", "fb-b"] },
	});
	t.setNow(1700000000130);
	const SINGLE_INTENT = "1".repeat(32);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: SINGLE_INTENT,
		seq: 2,
		kind: "answer",
		state: "applied",
		target: { request_id: "fb-a" },
	});
	t.flush();
	assert.equal(t.sent.length, 1, "the pending single press still confirms");
	assert.equal(t.sent[0].joinId, SINGLE_INTENT);

	// And a failed single frame never kills a pending batch token carrying it.
	const batch2 = t.instance.beginAnswerPress(SESSION, {
		request_ids: ["fs-a", "fs-b"],
	});
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "2".repeat(32),
		seq: 3,
		kind: "answer",
		state: "failed",
		target: { request_id: "fs-a" },
	});
	const BATCH_ID = "3".repeat(32);
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: BATCH_ID,
		seq: 4,
		kind: "batch",
		state: "applied",
		target: { request_ids: ["fs-a", "fs-b"] },
	});
	t.flush();
	assert.equal(t.sent.length, 2);
	assert.equal(t.sent[1].joinId, BATCH_ID);
	assert.ok(single);
	assert.ok(batch);
	assert.ok(batch2);
});

test("a batch press confirms only on a frame naming its exact request_ids set", () => {
	const t = tracker();
	const token = t.instance.beginAnswerPress(SESSION, {
		request_ids: ["ex-1", "ex-2"],
	});
	// A subset / superset / disjoint list or a single-id frame is not its intent.
	for (const target of [
		{ request_ids: ["ex-1"] },
		{ request_ids: ["ex-1", "ex-2", "ex-3"] },
		{ request_ids: ["ex-3", "ex-4"] },
		{ request_id: "ex-1" },
	]) {
		t.instance.observeAnswerIntentFrame(SESSION, {
			id: "4".repeat(32),
			seq: 1,
			kind: "batch",
			state: "applied",
			target,
		});
	}
	t.flush();
	assert.equal(t.sent.length, 0);
	// The exact set (order-insensitive) confirms.
	t.instance.observeAnswerIntentFrame(SESSION, {
		id: "5".repeat(32),
		seq: 2,
		kind: "batch",
		state: "applied",
		target: { request_ids: ["ex-2", "ex-1"] },
	});
	t.flush();
	assert.equal(t.sent.length, 1);
	assert.equal(t.sent[0].joinId, "5".repeat(32));
	assert.ok(token);
});

test("a successful sequential fallback batch confirms once every item applied", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_F = "2b3c4d5e6f70";
		const gates = [
			{ kind: "approval", request_id: "fallback-1" },
			{ kind: "approval", request_id: "fallback-2" },
		];
		const sent = [];
		// No sendBatch (batch capability absent): each item posts its own
		// sessions.answer and settles inside the grace with a sync 200 that
		// carries NO intent id.
		const outcome = await answerGateBatch(
			{
				gates,
				sessionId: SESSION_F,
				epoch: "epoch-1",
				verdict: true,
				lock: createSendLock(),
			},
			async (request) => {
				sent.push(request.requestId);
				return { detail: "approved", consent_bearing: null };
			},
		);
		assert.deepEqual(outcome, { status: "sent", done: 2, total: 2 });
		assert.deepEqual(sent, ["fallback-1", "fallback-2"]);
		assert.equal(host.posted.length, 0, "the ACK alone never posts");

		host.tick(70);
		const FIRST_INTENT = "6".repeat(32);
		const SECOND_INTENT = "7".repeat(32);
		// Only one of the two items applied: not the gesture's applied state yet.
		intentReceipts.observeAnswerIntentFrame(SESSION_F, {
			id: FIRST_INTENT,
			seq: 1,
			kind: "answer",
			state: "applied",
			target: { request_id: "fallback-1" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 0, "a partial member set posts nothing");
		// The completing item's applied frame confirms the gesture ONCE, joined to
		// the first applied member's intent and stamped at the completing frame.
		host.tick(140);
		intentReceipts.observeAnswerIntentFrame(SESSION_F, {
			id: SECOND_INTENT,
			seq: 2,
			kind: "answer",
			state: "applied",
			target: { request_id: "fallback-2" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 1);
		assert.deepEqual(host.posted[0], {
			op: "interactions.receipt",
			kind: "answer",
			joinId: FIRST_INTENT,
			sessionId: SESSION_F,
			clickMs: 1700000000000,
			ackMs: 1700000000000,
			confirmedMs: 1700000000210,
			surface: "desktop",
		});
		// Repeated member frames are single-shot.
		intentReceipts.observeAnswerIntentFrame(SESSION_F, {
			id: FIRST_INTENT,
			seq: 1,
			kind: "answer",
			state: "applied",
			target: { request_id: "fallback-1" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_F, {
			id: SECOND_INTENT,
			seq: 2,
			kind: "answer",
			state: "applied",
			target: { request_id: "fallback-2" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 1);
	} finally {
		host.restore();
	}
});

test("a partial sequential fallback batch posts nothing when a member fails", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_P = "3c4d5e6f7081";
		const outcome = await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "partial-1" },
					{ kind: "approval", request_id: "partial-2" },
				],
				sessionId: SESSION_P,
				epoch: "epoch-1",
				verdict: false,
				lock: createSendLock(),
			},
			async (request) => {
				if (request.requestId === "partial-2") {
					throw new DesktopControlError(
						422,
						"still pending",
						undefined,
						undefined,
						undefined,
						{
							still_pending: true,
						},
					);
				}
				return { detail: "denied", consent_bearing: null };
			},
		);
		assert.equal(outcome.status, "partial");
		assert.equal(outcome.done, 1);
		host.tick(50);
		// Member 1 applied; member 2's single-intent failure frame must not kill
		// the batch token, and the incomplete set never posts a receipt.
		intentReceipts.observeAnswerIntentFrame(SESSION_P, {
			id: "8".repeat(32),
			seq: 1,
			kind: "answer",
			state: "applied",
			target: { request_id: "partial-1" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_P, {
			id: "9".repeat(32),
			seq: 2,
			kind: "answer",
			state: "failed",
			target: { request_id: "partial-2" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 0);
	} finally {
		host.restore();
	}
});

test("an overlapping single press and fallback batch never post on one join id", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_O = "4d5e6f708192";
		// A pending single-gate press for the same gate the batch fallback answers.
		const single = intentReceipts.beginAnswerPress(SESSION_O, {
			request_id: "ovf-a",
		});
		assert.ok(single);
		const outcome = await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "ovf-a" },
					{ kind: "approval", request_id: "ovf-b" },
				],
				sessionId: SESSION_O,
				epoch: "epoch-1",
				verdict: true,
				lock: createSendLock(),
			},
			async () => ({ detail: "approved", consent_bearing: null }),
		);
		assert.deepEqual(outcome, { status: "sent", done: 2, total: 2 });
		const SHARED_INTENT = "a".repeat(32);
		const MEMBER_INTENT = "b".repeat(32);
		host.tick(40);
		// The single press's applied frame answers it (its join) and is also one
		// of the fallback batch's members.
		intentReceipts.observeAnswerIntentFrame(SESSION_O, {
			id: SHARED_INTENT,
			seq: 1,
			kind: "answer",
			state: "applied",
			target: { request_id: "ovf-a" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 1);
		assert.equal(host.posted[0].joinId, SHARED_INTENT);
		// The batch's completing member frame confirms the batch ONCE on its own
		// member intent, never on the join the single press already claimed.
		host.tick(60);
		intentReceipts.observeAnswerIntentFrame(SESSION_O, {
			id: MEMBER_INTENT,
			seq: 2,
			kind: "answer",
			state: "applied",
			target: { request_id: "ovf-b" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 2);
		assert.equal(host.posted[1].joinId, MEMBER_INTENT);
		assert.notEqual(host.posted[1].joinId, host.posted[0].joinId);
		assert.equal(host.posted[1].confirmedMs, 1700000000100);
	} finally {
		host.restore();
	}
});

test("a batch-route token is never completed by foreign single-id frames", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_BR = "5e6f708192a3";
		const BATCH_INTENT = "b".repeat(32);
		const outcome = await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "br-1" },
					{ kind: "approval", request_id: "br-2" },
				],
				sessionId: SESSION_BR,
				epoch: "epoch-1",
				verdict: true,
				lock: createSendLock(),
				sendBatch: async () => ({
					detail: "accepted",
					state: "pending",
					intent_id: BATCH_INTENT,
				}),
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		assert.deepEqual(outcome, { status: "sent", done: 0, total: 2 });
		// Foreign single-intent applied frames naming the same gates: the batch
		// route was accepted, so these are NOT this gesture's members.
		host.tick(80);
		intentReceipts.observeAnswerIntentFrame(SESSION_BR, {
			id: "1".repeat(32),
			seq: 1,
			kind: "answer",
			state: "applied",
			target: { request_id: "br-1" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_BR, {
			id: "2".repeat(32),
			seq: 2,
			kind: "answer",
			state: "applied",
			target: { request_id: "br-2" },
		});
		host.tick(0);
		assert.equal(
			host.posted.length,
			0,
			"foreign single-id frames never complete a batch-route token",
		);
		// Its own batch intent failing abandons the token; a later applied frame
		// for that intent posts nothing either.
		intentReceipts.observeAnswerIntentFrame(SESSION_BR, {
			id: BATCH_INTENT,
			seq: 3,
			kind: "batch",
			state: "failed",
			target: { request_ids: ["br-1", "br-2"], epoch: "epoch-1" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_BR, {
			id: BATCH_INTENT,
			seq: 4,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["br-1", "br-2"], epoch: "epoch-1" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 0);
	} finally {
		host.restore();
	}
});

test("a batch-route 202 whose intent fails posts nothing and leaves no token", async (t) => {
	const host = installReceiptHost(t, 1700000000000);
	try {
		const SESSION_BF = "6f708192a3b4";
		const BATCH_INTENT = "c".repeat(32);
		const outcome = await answerGateBatch(
			{
				gates: [
					{ kind: "approval", request_id: "bf-1" },
					{ kind: "approval", request_id: "bf-2" },
				],
				sessionId: SESSION_BF,
				epoch: "epoch-1",
				verdict: false,
				lock: createSendLock(),
				sendBatch: async () => ({
					detail: "accepted",
					state: "pending",
					intent_id: BATCH_INTENT,
				}),
			},
			async () => {
				throw new Error("no per-item send expected");
			},
		);
		assert.deepEqual(outcome, { status: "sent", done: 0, total: 2 });
		host.tick(100);
		intentReceipts.observeAnswerIntentFrame(SESSION_BF, {
			id: BATCH_INTENT,
			seq: 1,
			kind: "batch",
			state: "failed",
			target: { request_ids: ["bf-1", "bf-2"], epoch: "epoch-1" },
		});
		// Foreign single-id applied frames and a stray applied batch frame for the
		// same intent must all post nothing: the failed frame took the token.
		intentReceipts.observeAnswerIntentFrame(SESSION_BF, {
			id: "3".repeat(32),
			seq: 2,
			kind: "answer",
			state: "applied",
			target: { request_id: "bf-1" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_BF, {
			id: "4".repeat(32),
			seq: 3,
			kind: "answer",
			state: "applied",
			target: { request_id: "bf-2" },
		});
		intentReceipts.observeAnswerIntentFrame(SESSION_BF, {
			id: BATCH_INTENT,
			seq: 4,
			kind: "batch",
			state: "applied",
			target: { request_ids: ["bf-1", "bf-2"], epoch: "epoch-1" },
		});
		host.tick(0);
		assert.equal(host.posted.length, 0);
	} finally {
		host.restore();
	}
});
