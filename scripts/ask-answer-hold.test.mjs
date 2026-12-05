import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

/*
 * QUEUED-ASK ANSWERS ARE SAVED FIRST AND REACT INSTANTLY (core #4847, desktop half).
 *
 * The operator's report: answering from the Notifications asks inbox failed with
 * "Session owner is unavailable. Reconnect and reconcile before retrying." and the
 * press had to be babysat. These cases drive the REAL modules (bundled with esbuild,
 * nothing stubbed but the transport) through the five acceptance rows:
 *
 *  A. a press leaves Pending on the SYNCHRONOUS frame, before any reply (a deferred
 *     response, not a sleep);
 *  B. 202 -> held; the index row's `delivered: true` -> delivered; a relaunch with a
 *     held row in the index paints held with no local memory;
 *  C. the press survives the card (no component is mounted anywhere in this file): a
 *     late 409 lands on the ORIGINAL ask only, and `ask_store_busy` / a lost
 *     connection are re-sent with the SAME submission id;
 *  D. capability absent, secret, Confirm and revision bodies carry no id;
 *  E. the "owner unavailable" sentence cannot reach an eligible held submission.
 */
const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/chat/ask-submissions";',
			'export { answerQueuedAsk, askAnswerReceipt, answerOutcomeIsUnknown } from "./src/renderer/src/features/chat/ask-answer";',
			'export { askQueueView, askStatusText, askAnswerHeld, askSubmissionPending, askRowStatusWord } from "./src/renderer/src/features/chat/ask-queue";',
			'export { fleetAskRows, fleetAsksOutstanding } from "./src/renderer/src/features/chat/fleet-asks";',
			'export { resolveSessionAskFrame } from "./src/renderer/src/features/chat/session-asks";',
			'export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";',
			'export { desktopRequestSchema, desktopEndpoint } from "./src/shared/desktop-contract";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/server",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});
const bundleDir = join(process.cwd(), "node_modules", ".cache");
mkdirSync(bundleDir, { recursive: true });
const bundlePath = join(bundleDir, `_ask-answer-hold-${process.pid}.mjs`);
await writeFile(bundlePath, bundle.outputFiles[0].text);
process.on("exit", () => rmSync(bundlePath, { force: true }));
const mod = await import(pathToFileURL(bundlePath).href);
rmSync(bundlePath, { force: true });
const {
	createAskSubmissionStore,
	askSubmissionEligible,
	askSubmissionOutcomes,
	askSubmissionFailureIsTransient,
	askRowWithSubmission,
	askSubmissionKey,
	askAnswerReceipt,
	answerQueuedAsk,
	answerOutcomeIsUnknown,
	askQueueView,
	askStatusText,
	askAnswerHeld,
	askRowStatusWord,
	fleetAskRows,
	fleetAsksOutstanding,
	resolveSessionAskFrame,
	DesktopControlError,
	desktopRequestSchema,
	desktopEndpoint,
} = mod;

const NOW = 1_700_000_000_000;
const SESSION = "s-1";
const ORIGIN = "local";

const ask = (id, overrides = {}) => ({
	ask_id: id,
	session_id: SESSION,
	created_at: NOW - 60_000,
	expires_at: NOW + 600_000,
	status: "open",
	delivered: false,
	questions: [
		{ id: "q1", question: "Which?", options: [{ label: "A" }, { label: "B" }] },
	],
	...overrides,
});
const target = (askId = "a-1", sessionId = SESSION) => ({
	origin: ORIGIN,
	sessionId,
	askId,
});
const tick = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};
const held = (id) => ({
	detail: "answered",
	code: "ask_answer_held",
	submission_id: id,
	delivered: false,
	consent_bearing: false,
});
const refusal = (status, code, message) =>
	new DesktopControlError(status, message, undefined, code);

const makeStore = () => {
	let n = 0;
	return createAskSubmissionStore({
		uuid: () => `press-${String(++n).padStart(8, "0")}`,
		now: () => NOW,
	});
};
const press = (store, send, overrides = {}) =>
	store.submit({
		...target(overrides.askId),
		answers: { q1: ["A"] },
		questions: ask("a-1").questions,
		send,
		...overrides,
	});

/* ---------------------------------------------------------------- A */

test("A: the press leaves Pending on the synchronous frame, before any reply", async () => {
	const store = makeStore();
	const reply = deferred();
	const sent = [];
	const frame = [ask("a-1"), ask("a-2")];
	const before = askQueueView({ asks: frame, asks_open: 2 });
	assert.equal(before.rows.filter((row) => row.canAnswer).length, 2);

	const ok = press(store, (request) => {
		sent.push(request);
		return reply.promise;
	});
	assert.equal(ok, true);
	/* No await between the press and this read: this IS the first frame. */
	const outcomes = askSubmissionOutcomes(store.getSnapshot());
	const view = askQueueView({ asks: frame, asks_open: 2 }, outcomes, SESSION);
	assert.equal(
		view.rows.filter((row) => row.canAnswer).length,
		1,
		"the pressed card is no longer answerable (out of Pending)",
	);
	assert.equal(view.open, 1, "and the open count is decremented");
	assert.equal(outcomes["a-1"].sending, true);
	const pressed = view.rows.find((row) => row.ask.ask_id === "a-1");
	assert.equal(askStatusText(pressed.ask, NOW), "Sending your answer…");
	assert.equal(
		askAnswerHeld(pressed.ask),
		false,
		"nothing is claimed saved before the 202",
	);
	assert.equal(sent.length, 1, "the request was issued in the same tick");
	reply.resolve(held("press-00000001"));
	await tick();
});

/* ---------------------------------------------------------------- B */

test("B: 202 -> held; the index turning delivered -> delivered", async () => {
	const store = makeStore();
	const accepted = [];
	press(store, async () => held("press-00000001"), {
		onSettle: (settle) => accepted.push(settle),
	});
	await tick();
	const snap = store.getSnapshot();
	assert.equal(snap.submissions.get(askSubmissionKey(target())).phase, "held");
	assert.deepEqual(accepted, [{ status: "accepted", phase: "held" }]);

	const view = askQueueView(
		{ asks: [ask("a-1")], asks_open: 1 },
		askSubmissionOutcomes(snap),
		SESSION,
	);
	assert.equal(
		askStatusText(view.rows[0].ask, NOW),
		"Answer saved — waiting for delivery",
	);
	assert.equal(view.rows[0].canAnswer, false);

	store.reconcile([
		ask("a-1", {
			status: "answered",
			delivered: true,
			submission_id: "press-00000001",
		}),
	]);
	assert.equal(
		store.getSnapshot().submissions.get(askSubmissionKey(target())).phase,
		"delivered",
	);
	const after = askRowWithSubmission(ask("a-1"), store.getSnapshot(), SESSION);
	assert.equal(after.delivered, true);
	assert.equal(askStatusText(after, NOW), "Answered");
});

test("B: a delivered row of ANOTHER press does not move this one", async () => {
	const store = makeStore();
	press(store, async () => held("press-00000001"));
	await tick();
	store.reconcile([
		ask("a-1", { status: "answered", delivered: true, submission_id: "other" }),
	]);
	assert.equal(
		store.getSnapshot().submissions.get(askSubmissionKey(target())).phase,
		"held",
	);
});

test("B: relaunch with a held row in the index paints held with no local memory", () => {
	const row = ask("a-1", {
		status: "answered",
		delivered: false,
		submission_id: "press-from-before-quit",
		answers: { q1: ["A"] },
	});
	assert.equal(askAnswerHeld(row), true);
	assert.equal(askStatusText(row, NOW), "Answer saved — waiting for delivery");
	assert.equal(askRowStatusWord(row), "Answer saved");
	/* A fresh store (a relaunch) knows nothing, and the row still reads held. */
	const fresh = makeStore();
	assert.equal(fresh.getSnapshot().submissions.size, 0);
	const view = askQueueView({ asks: [row], asks_open: 0 }, {}, SESSION);
	assert.equal(view.rows[0].canAnswer, false);
	assert.equal(view.rows[0].open, false);
});

test("B: a live acceptance (no receipt) keeps today's delivering copy", async () => {
	const store = makeStore();
	press(store, async () => ({ detail: "answered" }));
	await tick();
	const view = askQueueView(
		{ asks: [ask("a-1")], asks_open: 1 },
		askSubmissionOutcomes(store.getSnapshot()),
		SESSION,
	);
	assert.equal(askStatusText(view.rows[0].ask, NOW), "Answered — delivering");
});

test("receipt parsing is strict: a live-shaped result is never read as saved", () => {
	assert.equal(askAnswerReceipt({ detail: "answered" }), null);
	assert.equal(
		askAnswerReceipt({ code: "ask_answer_held", delivered: false }),
		null,
		"no echoed id",
	);
	assert.deepEqual(
		askAnswerReceipt({
			code: "ask_answer_delivered",
			submission_id: "x".repeat(8),
			delivered: true,
		}),
		{ state: "delivered", submissionId: "x".repeat(8) },
	);
});

/* ---------------------------------------------------------------- C */

test("C: a late 409 removes only that overlay and is addressed to the ORIGINAL ask", async () => {
	const store = makeStore();
	const reply = deferred();
	const settled = [];
	press(store, () => reply.promise, { onSettle: (s) => settled.push(s) });
	/* A second, unrelated press on another ask is selected "now". */
	const other = deferred();
	press(store, () => other.promise, { askId: "a-2" });
	reply.reject(refusal(409, undefined, "already answered by the phone"));
	await tick();
	const snap = store.getSnapshot();
	assert.equal(snap.submissions.has(askSubmissionKey(target("a-1"))), false);
	assert.equal(
		snap.submissions.has(askSubmissionKey(target("a-2"))),
		true,
		"the newly selected card's overlay is untouched",
	);
	const refused = snap.refusals.get(askSubmissionKey(target("a-1")));
	assert.equal(refused.askId, "a-1");
	assert.equal(refused.sessionId, SESSION);
	assert.match(refused.sentence, /already answered by the phone/);
	assert.equal(settled.length, 1);
	assert.equal(settled[0].status, "refused");
	const outcomes = askSubmissionOutcomes(snap, SESSION);
	assert.equal(outcomes["a-1"].refused, refused.sentence);
	assert.equal(outcomes["a-2"].sending, true);
	assert.equal(outcomes["a-2"].refused, null);
	other.resolve(held("press-00000002"));
	await tick();
});

test("C: ask_store_busy is re-sent with the SAME id when the backend answers again", async () => {
	const store = makeStore();
	const bodies = [];
	let calls = 0;
	press(store, async (request) => {
		bodies.push(request);
		calls += 1;
		if (calls === 1)
			throw refusal(
				503,
				"ask_store_busy",
				"This answer could not be saved yet.",
			);
		return held(request.submissionId);
	});
	await tick();
	let entry = store.getSnapshot().submissions.get(askSubmissionKey(target()));
	assert.equal(entry.phase, "sending", "nothing is claimed saved");
	assert.equal(entry.unconfirmed, true);
	assert.equal(calls, 1, "no timer re-sent it: the retry is event-driven");
	store.backendAnswered();
	await tick();
	assert.equal(calls, 2);
	assert.equal(bodies[0].submissionId, bodies[1].submissionId);
	assert.equal(bodies[1].submissionId, "press-00000001");
	entry = store.getSnapshot().submissions.get(askSubmissionKey(target()));
	assert.equal(entry.phase, "held");
	assert.equal(entry.unconfirmed, false);
});

test("C: a transport loss and a 5xx are retried with the same id; a second reconnect while in flight sends once", async () => {
	for (const error of [
		new Error("net down"),
		refusal(null, "transport.failed", "lost"),
		refusal(502, undefined, "bad gateway"),
	]) {
		const store = makeStore();
		const gate = deferred();
		let calls = 0;
		const ids = [];
		press(store, (request) => {
			calls += 1;
			ids.push(request.submissionId);
			if (calls === 1) return Promise.reject(error);
			return gate.promise;
		});
		await tick();
		const transient =
			error instanceof DesktopControlError &&
			askSubmissionFailureIsTransient(error);
		if (!transient) {
			/* A plain Error is a renderer defect: reported, never looped on. */
			assert.equal(
				store.getSnapshot().submissions.size,
				0,
				"a plain Error is definitive",
			);
			continue;
		}
		store.backendAnswered();
		store.backendAnswered();
		await tick();
		assert.equal(calls, 2, "one attempt in flight at a time");
		assert.deepEqual(ids, ["press-00000001", "press-00000001"]);
		gate.resolve(held("press-00000001"));
		await tick();
	}
});

test("C: a retry needs no mounted card - the record outlives every subscriber", async () => {
	const store = makeStore();
	let notified = 0;
	const unsubscribe = store.subscribe(() => notified++);
	let calls = 0;
	press(store, async (request) => {
		calls += 1;
		if (calls === 1) throw refusal(503, "ask_store_busy", "busy");
		return held(request.submissionId);
	});
	await tick();
	unsubscribe(); /* the card (and its pane) are gone */
	store.backendAnswered();
	await tick();
	assert.equal(
		store.getSnapshot().submissions.get(askSubmissionKey(target())).phase,
		"held",
	);
	assert.ok(notified > 0);
});

test("C: a second press on the same ask is refused while one is held", async () => {
	const store = makeStore();
	press(store, async () => held("press-00000001"));
	await tick();
	assert.equal(
		press(store, async () => held("x")),
		false,
	);
});

test("C: a pairing refusal is definitive, not retried", async () => {
	assert.equal(
		askSubmissionFailureIsTransient(
			refusal(503, "pairing.plane-closed", "closed"),
		),
		false,
	);
	assert.equal(
		askSubmissionFailureIsTransient(
			refusal(409, "ask_submission_conflict", "used"),
		),
		false,
	);
});

test("C: stale frames - a saved id beats a stale open frame, never a later settle", async () => {
	const store = makeStore();
	press(store, async () => held("press-00000001"));
	await tick();
	const snap = store.getSnapshot();
	/* fleet aggregate read that predates the press */
	const stale = fleetAskRows({ asks: [ask("a-1")] }, snap);
	assert.equal(stale[0].status, "answered");
	assert.equal(fleetAsksOutstanding(stale), 0);
	/* a later revision/delivery on the wire is never overwritten */
	const later = ask("a-1", {
		status: "answered",
		delivered: true,
		answers: { q1: ["B"] },
	});
	assert.deepEqual(fleetAskRows({ asks: [later] }, snap)[0].answers, {
		q1: ["B"],
	});
	/* the session frame: canonical open row + saved id -> not outstanding */
	const frame = resolveSessionAskFrame(
		SESSION,
		{ asks: [ask("a-1")], asks_open: 1, asks_truncated: false },
		{ rows: null, capability: "unknown" },
		snap,
	);
	assert.equal(frame.asks[0].status, "answered");
	assert.equal(frame.asks_open, 0);
	/* after relaunch the index row alone does the same, with no local memory */
	const relaunched = resolveSessionAskFrame(
		SESSION,
		{ asks: [ask("a-1")], asks_open: 1, asks_truncated: false },
		{
			rows: [
				ask("a-1", {
					status: "answered",
					submission_id: "press-from-before-quit",
				}),
			],
			capability: "live",
		},
		makeStore().getSnapshot(),
	);
	assert.equal(relaunched.asks[0].status, "answered");
	assert.equal(relaunched.asks_open, 0);
	/* another session's saved id never touches this one's row */
	const elsewhere = resolveSessionAskFrame(
		"s-2",
		{ asks: [ask("a-1", { session_id: "s-2" })], asks_open: 1 },
		{ rows: null, capability: "unknown" },
		snap,
	);
	assert.equal(elsewhere.asks[0].status, "open");
});

/* ---------------------------------------------------------------- D / E */

const bodyOf = (request) => desktopEndpoint(request).body;

test("D: the body carries submission_id only when the press supplied one", async () => {
	const seen = [];
	const send = async (request) => {
		seen.push(request);
		return {};
	};
	const lock = { held: false, tryAcquire: () => true, release() {} };
	await answerQueuedAsk(
		{ taskId: "a-1", answers: { q1: ["A"] }, sessionId: SESSION, lock },
		send,
	);
	await answerQueuedAsk(
		{
			taskId: "a-1",
			answers: { q1: ["A"] },
			sessionId: SESSION,
			lock,
			submissionId: "press-00000001",
		},
		send,
	);
	assert.equal("submission_id" in bodyOf(seen[0]), false, "old core: no id");
	assert.equal(bodyOf(seen[1]).submission_id, "press-00000001");
	/* the wire bound is core's: 8-64 of [A-Za-z0-9_-] */
	assert.equal(
		desktopRequestSchema.safeParse({ ...seen[1], submissionId: "short" })
			.success,
		false,
	);
	assert.equal(
		desktopRequestSchema.safeParse({ ...seen[1], revise: true }).success,
		false,
		"an id beside a revision is refused at the boundary",
	);
	assert.equal(
		desktopRequestSchema.safeParse({
			op: "sessions.answer",
			sessionId: SESSION,
			askId: "a-1",
			decline: true,
			submissionId: "press-00000001",
		}).success,
		false,
	);
});

test("D: eligibility - capability, secret, team-bridge card, non-open", () => {
	const ordinary = ask("a-1");
	assert.equal(
		askSubmissionEligible({ holdAdvertised: true, ask: ordinary }),
		true,
	);
	assert.equal(
		askSubmissionEligible({ holdAdvertised: false, ask: ordinary }),
		false,
		"capability absent (old core)",
	);
	assert.equal(
		askSubmissionEligible({
			holdAdvertised: true,
			ask: ask("a-1", {
				questions: [{ id: "q1", question: "Key?", secret: true }],
			}),
		}),
		false,
	);
	assert.equal(
		askSubmissionEligible({
			holdAdvertised: true,
			ask: ask("a-1", {
				questions: [{ id: "q1", question: "Hi", question_id: "bridge-1" }],
			}),
		}),
		false,
	);
	assert.equal(
		askSubmissionEligible({
			holdAdvertised: true,
			ask: ask("a-1", { status: "answered" }),
		}),
		false,
		"a revision of an answered ask is not a first answer",
	);
});

test("E: with a new core the owner-unavailable sentence cannot reach a held submission", async () => {
	/*
	 * The backend answers the hold path 202 without dialling the owner, so the
	 * 'Session owner is unavailable' 503 is not what an eligible press sees. Pin the
	 * client half: even if a stalled-owner 503 did arrive, a held submission is
	 * retried (never painted as a failure) and the card carries no refusal.
	 */
	const store = makeStore();
	let calls = 0;
	press(store, async (request) => {
		calls += 1;
		if (calls === 1)
			throw refusal(
				503,
				"runtime_unreachable",
				"Session owner is unavailable. Reconnect and reconcile before retrying.",
			);
		return held(request.submissionId);
	});
	await tick();
	const outcomes = askSubmissionOutcomes(store.getSnapshot(), SESSION);
	assert.equal(outcomes["a-1"].refused, null, "no red sentence on the card");
	assert.equal(outcomes["a-1"].sending, true);
	store.backendAnswered();
	await tick();
	assert.equal(
		askSubmissionOutcomes(store.getSnapshot(), SESSION)["a-1"].refused,
		null,
	);
	/* and the old classification is unchanged for the live path */
	assert.equal(
		answerOutcomeIsUnknown(refusal(503, "runtime_unreachable", "x")),
		true,
	);
});

test("a held 202 is never classified as an unknown outcome", async () => {
	const lock = { held: false, tryAcquire: () => true, release() {} };
	const outcome = await answerQueuedAsk(
		{
			taskId: "a-1",
			answers: { q1: ["A"] },
			sessionId: SESSION,
			lock,
			submissionId: "press-00000001",
		},
		async () => held("press-00000001"),
	);
	assert.equal(outcome.status, "sent");
	assert.deepEqual(outcome.receipt, {
		state: "held",
		submissionId: "press-00000001",
	});
});
