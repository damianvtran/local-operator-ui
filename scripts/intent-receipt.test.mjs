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
 *     sends nothing at all against a server without `features.receipt_kind`.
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
			'export * from "./src/renderer/src/features/chat/intent-receipt"; export { desktopRequestSchema, desktopEndpoint, RECEIPT_KINDS, RECEIPT_JOIN_ID_PATTERN } from "./src/shared/desktop-contract"; export { recordStreamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-stream-capabilities"; export { streamCapabilityFlags } from "./src/renderer/src/shared/api/local-operator/desktop-hooks";',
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
	buildIntentReceiptRequest,
	createIntentReceiptTracker,
	desktopEndpoint,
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
