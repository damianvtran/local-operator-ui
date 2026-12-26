import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The queued send: a press made while the conversation's read window is still
 * open is HELD and delivered when the page lands - and it is never silent while
 * it waits (task-17, U1/U2).
 *
 * WHAT IS MEASURED WHERE. The behavior itself - a real press in the
 * `Reconnecting`-with-no-page state queues, shows the pending line, and the
 * message is delivered EXACTLY ONCE when a page lands - is measured on the
 * running app, because only a real renderer has a Send control, a draft and a
 * live stream; those runs are recorded on the PR and were re-derived against
 * the shipped build first. What is pinned HERE is the contract that behavior
 * rests on, at the two seams a regression can silently unhook:
 *
 *  1. the copy: the queued press has its OWN sentence, in the muted register,
 *     and it is not a failure sentence - `SEND_FAILURE_COPY.queuedSend`;
 *  2. the WIRING, asserted on the source because the pane cannot be rendered in
 *     isolation (the same argument `composer-readings.test.mjs` makes for the
 *     strip's slot): `chat-page.tsx`'s `send` states the queue BEFORE it awaits
 *     the read window and unlatches the ref in a `finally`, `answerLockedSend`
 *     keeps the queue's sentence while one is held, and `message-input.tsx`
 *     marks the row so a reader (a rig included) can find the queued line
 *     without reading its copy.
 *
 * The muted claim's own lifecycle - held while `admitting`, retired when the
 * flight ends - is `lockAnswerOutlived`'s, and it is already pinned term by
 * term in `composer-send-failure.test.mjs`; this file does not restate it.
 * What it adds is that the queued line is one of those claims, which is what
 * the source assertions below establish.
 */

const bundle = await build({
	stdin: {
		contents:
			'export { SEND_FAILURE_COPY } from "./src/renderer/src/shared/store/canonical-sessions-store";',
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	// The renderer's aliases are tsconfig paths, not node resolutions.
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
});
const module = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const { SEND_FAILURE_COPY } = module;

const chatPage = readFileSync(
	"src/renderer/src/features/chat/components/chat-page.tsx",
	"utf8",
);
const messageInput = readFileSync(
	"src/renderer/src/shared/components/composer/message-input.tsx",
	"utf8",
);

test("the queued press has its own sentence, and it is not a failure's", () => {
	const queued = SEND_FAILURE_COPY.queuedSend;
	assert.equal(typeof queued, "string");
	// The fact and the remedy, in that order: the message is with the app, and
	// the wait ends by itself. "Ready" is the app's own word for this window
	// (`This chat isn't ready yet`), so the two sentences cannot disagree.
	assert.match(queued, /will send as soon as the conversation is ready/);
	// Not the send lock's claim (a DIFFERENT state: the flight is out), and not
	// any failure arm's (nothing failed and nothing needs re-sending).
	assert.notEqual(queued, SEND_FAILURE_COPY.sendLock);
	assert.doesNotMatch(queued, /couldn't|wasn't|was not|failed/i);
});

test("the send states the queue before it awaits the read window, and unlatches it in a finally", () => {
	const sendAt = chatPage.indexOf("const send = async");
	assert.ok(sendAt > 0, "`send` is not where this test expects it");
	const sendBody = chatPage.slice(sendAt, sendAt + 60_000);

	const windowAt = sendBody.indexOf("await awaitWindow()");
	assert.ok(windowAt > 0, "the read-window wait is gone");
	/* The LAST guard before the await is the one that governs it. */
	const guardAt = sendBody.lastIndexOf("isSessionUnvalidated(", windowAt);
	assert.ok(
		guardAt > 0 && guardAt < windowAt,
		"the queue must be stated inside the read-window branch, before the await",
	);

	const branch = sendBody.slice(guardAt, windowAt);
	for (const needed of [
		"queuedSend.current = true;",
		"setSendError(SEND_FAILURE_COPY.queuedSend);",
		"setSendErrorRetry(false);",
		"setSendErrorMuted(true);",
	]) {
		assert.ok(
			branch.includes(needed),
			`the press must state the queue before it waits: \`${needed}\` is missing`,
		);
	}

	// The ref unlatches in a `finally`, so a wait that settles any way - ready,
	// failed, gone, abandoned - cannot leave a second press reading a stale
	// queue. A plain assignment after the await would skip on a throw.
	assert.match(
		sendBody,
		/try\s*\{\s*outcome = await awaitWindow\(\);\s*\}\s*finally\s*\{\s*queuedSend\.current = false;\s*\}/,
	);
});

test("a second press while the queue is held keeps the queue's sentence", () => {
	// The two muted claims answer DIFFERENT states - a flight that is out
	// (`sendLock`) and a press that is waiting for the window (`queuedSend`) -
	// and a second press must be answered by the one that is true, or it would
	// overwrite the visible pending mark with a claim about another state.
	assert.match(
		chatPage,
		/queuedSend\.current\s*\?\s*SEND_FAILURE_COPY\.queuedSend\s*:\s*pressLockCopy\(/,
		"answerLockedSend must prefer the queue's sentence while one is held",
	);
});

test("the notice row carries a marker a reader can find without reading the copy", () => {
	assert.ok(
		messageInput.includes("data-composer-queued={"),
		"the queued line must be addressable by a structural marker, like `data-composer-notice`",
	);
	assert.ok(
		messageInput.includes(
			"sendError?.message === SEND_FAILURE_COPY.queuedSend",
		),
		"the marker is the identity of the sentence, so a reword does not move the handle",
	);
});

/* -------------------------------------------------------------------------
 * Durable `status: "queued"` receipts and background (switched-away) settlement
 * through the REAL store admission path. Transport and echo target are seams;
 * retry clocks are injected so no test sleeps in real time.
 * ---------------------------------------------------------------------- */

import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

globalThis.__qRegistry = new Map();
globalThis.__qOwnerRows = new Set();
globalThis.__qRequest = async () => ({ status: "admitted" });

const qBundlePath = join(
	process.cwd(),
	`scripts/_composer-queued-store-${process.pid}.mjs`,
);
const qBundle = await build({
	stdin: {
		contents: `
			export * from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { hasPendingSend, pendingSendForView } from "@shared/hooks/use-canonical-session";
			export { heldSendWindowOutcome } from "./src/renderer/src/features/chat/composer-notice";
		`,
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
	plugins: [
		{
			name: "queued-receipt-store-fixture",
			setup(builder) {
				builder.onResolve({ filter: /local-operator\/desktop-api$/ }, () => ({
					path: "transport",
					namespace: "q-transport",
				}));
				builder.onLoad({ filter: /.*/, namespace: "q-transport" }, () => ({
					contents: `
						export { DesktopControlError, UserFacingError, userFacingMessage } from ${JSON.stringify(
							join(
								process.cwd(),
								"src/renderer/src/shared/api/local-operator/desktop-api.ts",
							),
						)};
						export const desktopResult = (request) => globalThis.__qRequest(request);
					`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
				builder.onResolve(
					{ filter: /@shared\/hooks\/use-canonical-session$/ },
					() => ({
						path: "echo",
						namespace: "q-echo",
					}),
				);
				builder.onLoad({ filter: /.*/, namespace: "q-echo" }, () => ({
					contents: `
						const registry = globalThis.__qRegistry;
						export const paintPendingSend = (identity, entry) => {
							const m = registry.get(identity) ?? new Map();
							m.set(entry.id, { ...entry, settled: false });
							registry.set(identity, m);
						};
						export const movePendingSendIdentity = (from, to) => {
							const m = registry.get(from);
							if (!m) return;
							registry.delete(from);
							registry.set(to, m);
						};
						export const replacePendingSendText = (identity, id, text) => {
							const e = registry.get(identity)?.get(id);
							if (e) e.text = text;
						};
						export const hasPendingSend = (identity, id) => Boolean(registry.get(identity)?.has(id));
						export const pendingSendForView = (identity) => {
							for (const e of (registry.get(identity)?.values() ?? [])) if (!e.settled) return e;
							return null;
						};
						export const settlePendingSend = (identity, id) => {
							const e = registry.get(identity)?.get(id);
							if (e) e.settled = true;
						};
						export const resolvePendingSend = (identity, id) => {
							registry.get(identity)?.delete(id);
						};
						export const retractLocalEcho = (identity, id) => {
							registry.get(identity)?.delete(id);
							return "queued";
						};
						export const discardPendingSends = (identity) => registry.delete(identity);
						export const peekLocalEcho = (identity, id) => {
							if (globalThis.__qOwnerRows.has(id)) return "owner";
							return registry.get(identity)?.has(id) ? "local" : "unseen";
						};
					`,
					loader: "js",
					resolveDir: process.cwd(),
				}));
			},
		},
	],
});
writeFileSync(qBundlePath, qBundle.outputFiles[0].text);
let qStore;
try {
	qStore = await import(pathToFileURL(qBundlePath).href);
} finally {
	unlinkSync(qBundlePath);
}

function resetQueuedStore(activeId = null) {
	qStore.__resetAdmissionSignals();
	qStore.__setSendRetryTimingsForTests({ horizonMs: 0 });
	globalThis.__qRegistry.clear();
	globalThis.__qOwnerRows.clear();
	qStore.useCanonicalSessionsStore.setState({
		sessions: [],
		drafts: {},
		firstSends: {},
		activeSessionId: activeId,
		activeDraftKey: null,
		validatingSessionId: null,
		error: null,
		forgotten: {},
	});
}

test("status: queued first-send receipt resolves id immediately, never resubmits, stays non-failed until owner echo", async () => {
	const A = "aaaaaaaaaa01";
	resetQueuedStore(A);
	const clockNow = { t: 100_000 };
	qStore.__setSendRetryTimingsForTests({
		now: () => clockNow.t,
		sleep: async (ms) => {
			clockNow.t += ms;
		},
	});
	const messageCalls = [];
	const listCalls = [];
	try {
		globalThis.__qRequest = async (request) => {
			if (request.op === "sessions.list") {
				listCalls.push(request);
				// Catalogue read at acceptance returns bare untitled running row:
				// must neither duplicate the row nor revert a landed title.
				return {
					sessions: [
						{ id: A, name: "", status: { code: "busy", label: "busy" } },
					],
				};
			}
			if (request.op === "sessions.create") return { session_id: A };
			if (request.op === "sessions.message") {
				messageCalls.push(request);
				return {
					status: "queued",
					command_id: request.requestId,
					duplicate: false,
					detail: "Queued to inbox",
					replayed: false,
				};
			}
			throw new Error(`unexpected op ${request.op}`);
		};
		const draftKey = qStore.useCanonicalSessionsStore
			.getState()
			.stageDraft(undefined, true);
		const reqId =
			qStore.useCanonicalSessionsStore.getState().drafts[draftKey]
				.admissionRequestId;
		const resolved = await qStore.admitChatDraft(draftKey, {
			text: "Cold first send",
			attachments: ["/tmp/a.pdf"],
			images: [],
			files: [
				{
					digest: "e".repeat(64),
					mime_type: "application/pdf",
					bytes: 10,
					name: "a.pdf",
				},
			],
			mode: "prompt",
			cwd: "/tmp",
		});
		assert.equal(
			resolved,
			A,
			"admitChatDraft resolves id immediately on queued receipt",
		);
		assert.equal(
			messageCalls.length,
			1,
			"exactly one HTTP admission, never auto-resubmitted",
		);
		assert.equal(messageCalls[0].requestId, reqId);
		assert.equal(
			messageCalls[0].files?.length,
			1,
			"queued send keeps file refs on the wire",
		);

		// Advance well past every retry horizon: a queued receipt is never resent.
		clockNow.t += 5 * 60_000;
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(
			messageCalls.length,
			1,
			"time passing never resends a durably queued message",
		);

		// Composer unlocked and draft retired without error.
		const drafts = qStore.useCanonicalSessionsStore.getState().drafts;
		assert.equal(drafts[draftKey], undefined);
		assert.ok(
			!Object.values(drafts).some(
				(d) => d.admissionRequestId === reqId && d.error,
			),
		);

		// Optimistic row is still retained and NOT settled/failed while queued.
		assert.equal(
			qStore.hasPendingSend(A, reqId),
			true,
			"optimistic row survives draft retirement",
		);
		assert.ok(
			qStore.pendingSendForView(A),
			"pending-sending presentation still live while queued",
		);

		// Catalogue refresh with bare untitled row keeps one session row.
		await qStore.useCanonicalSessionsStore.getState().fetchSessions();
		const rows = qStore.useCanonicalSessionsStore
			.getState()
			.sessions.filter((r) => r.session_id === A);
		assert.equal(
			rows.length,
			1,
			"catalogue refresh does not duplicate session row",
		);

		// Owner drains inbox and publishes durable user row under command_id == requestId.
		globalThis.__qOwnerRows.add(reqId);
		qStore.confirmDurableAdmission(reqId);
		qStore.noteAdmissionAccepted(A, reqId);
		assert.equal(drafts[draftKey], undefined);
		assert.equal(
			qStore.useCanonicalSessionsStore.getState().activeSessionId,
			A,
		);
	} finally {
		qStore.__setSendRetryTimingsForTests(null);
	}
});

test("deferred first send A -> switch to B -> finish A keeps B selected and settles A", async () => {
	const A = "aaaaaaaaaa02";
	const B = "bbbbbbbbbb02";
	resetQueuedStore(A);
	let finishMessage = null;
	const seen = [];
	globalThis.__qRequest = async (request) => {
		if (request.op === "sessions.create") return { session_id: A };
		if (request.op === "sessions.list") return { sessions: [] };
		if (request.op === "sessions.message") {
			seen.push(request);
			return new Promise((resolve) => {
				finishMessage = () =>
					resolve({ status: "admitted", command_id: request.requestId });
			});
		}
		return {};
	};
	try {
		const draftA = qStore.useCanonicalSessionsStore
			.getState()
			.stageDraft(undefined, true);
		qStore.useCanonicalSessionsStore.setState({
			activeDraftKey: draftA,
			activeSessionId: null,
		});
		const sent = qStore.admitChatDraft(draftA, {
			text: "First to A",
			attachments: [],
			images: [],
			mode: "prompt",
			cwd: "/tmp",
		});
		// Wait until HTTP admission is actually in flight (create + seam resolved).
		for (let i = 0; i < 20 && !finishMessage; i += 1)
			await new Promise((r) => setImmediate(r));
		assert.ok(finishMessage, "A reached sessions.message before switch");

		// Switch to B (select B and stage B's own draft identity).
		qStore.useCanonicalSessionsStore.setState({
			activeSessionId: B,
			activeDraftKey: `draft:${B}`,
		});
		finishMessage();
		const result = await sent;
		assert.equal(result, A);
		const state = qStore.useCanonicalSessionsStore.getState();
		assert.equal(
			state.activeSessionId,
			B,
			"switching away keeps B selected after A completes",
		);
		assert.equal(
			state.activeDraftKey,
			`draft:${B}`,
			"B's active draft pointer is not clobbered by A",
		);
		assert.equal(seen.length, 1);
		assert.equal(seen[0].sessionId, A);
		// chat-page.tsx's post-send navigate is guarded by live activeSessionId === id.
		assert.match(
			chatPage,
			/useCanonicalSessionsStore\.getState\(\)\.activeSessionId === id\s*\)\s*navigate\(`\/chat\/\$\{id\}`, \{ replace: true \}\)/,
		);
	} finally {
		qStore.__setSendRetryTimingsForTests(null);
	}
});

test("follow-up send to existing session while switched away succeeds with attachments and queued receipt", async () => {
	const A = "aaaaaaaaaa03";
	const B = "bbbbbbbbbb03";
	resetQueuedStore(A);
	const sent = [];
	let hold = null;
	globalThis.__qRequest = async (request) => {
		if (request.op === "sessions.message") {
			sent.push(request);
			return new Promise((resolve) => {
				hold = () =>
					resolve({ status: "queued", command_id: request.requestId });
			});
		}
		return {};
	};
	try {
		const key = `send:${A}`;
		qStore.useCanonicalSessionsStore.setState({
			activeDraftKey: key,
			activeSessionId: A,
		});
		const followUp = qStore.admitChatDraft(
			key,
			{
				text: "Follow-up with files while away",
				attachments: ["/tmp/shot.png"],
				images: [
					{
						data_b64: "AAAA",
						mime_type: "image/png",
						origin_path: "/tmp/shot.png",
					},
				],
				files: [
					{
						digest: "f".repeat(64),
						mime_type: "image/png",
						bytes: 4,
						name: "shot.png",
					},
				],
				mode: "steer",
				cwd: "/tmp",
			},
			A,
		);
		for (let i = 0; i < 20 && !hold; i += 1)
			await new Promise((r) => setImmediate(r));
		assert.ok(hold, "follow-up reached sessions.message");
		qStore.useCanonicalSessionsStore.setState({
			activeSessionId: B,
			activeDraftKey: null,
		});
		hold();
		assert.equal(await followUp, A);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].sessionId, A);
		assert.deepEqual(sent[0].images, [
			{
				data_b64: "AAAA",
				mime_type: "image/png",
				origin_path: "/tmp/shot.png",
			},
		]);
		assert.equal(sent[0].files?.[0].digest, "f".repeat(64));
		const state = qStore.useCanonicalSessionsStore.getState();
		assert.equal(
			state.activeSessionId,
			B,
			"B remains selected after background follow-up resolves",
		);
		assert.equal(
			Object.values(state.drafts).filter((d) => d.error).length,
			0,
			"no failure banner for queued follow-up",
		);
	} finally {
		qStore.__setSendRetryTimingsForTests(null);
	}
});

test("read-window outcome never abandons on switch-away/unmount; stops only on missing or failed stream while viewing", () => {
	const decide = qStore.heldSendWindowOutcome;
	// While on session A and validating: keep holding (null), then ready on live.
	assert.equal(
		decide({
			missing: false,
			onThisSession: true,
			streamStatus: "connecting",
			unvalidated: true,
		}),
		null,
	);
	assert.equal(
		decide({
			missing: false,
			onThisSession: true,
			streamStatus: "live",
			unvalidated: false,
		}),
		"ready",
	);
	// User switched to B during decode/window hold: hand off to store ("ready"), never abandon.
	assert.equal(
		decide({
			missing: false,
			onThisSession: false,
			streamStatus: "connecting",
			unvalidated: false,
		}),
		"ready",
	);
	assert.equal(
		decide({
			missing: false,
			onThisSession: false,
			streamStatus: "unavailable",
			unvalidated: false,
		}),
		"ready",
	);
	// Still viewing A and stream failed -> failed; confirmed gone -> gone.
	assert.equal(
		decide({
			missing: false,
			onThisSession: true,
			streamStatus: "unavailable",
			unvalidated: true,
		}),
		"failed",
	);
	assert.equal(
		decide({
			missing: true,
			onThisSession: true,
			streamStatus: "live",
			unvalidated: false,
		}),
		"gone",
	);
	// Source pins: chat-page uses heldSendWindowOutcome, unmount settles "ready", claim precedes encode.
	assert.match(chatPage, /heldSendWindowOutcome\(\{/);
	assert.match(
		chatPage,
		/for \(const settle of waiters\.splice\(0\)\) settle\("ready"\);/,
	);
	assert.ok(
		chatPage.indexOf("acquirePreStoreSendClaim(key)") <
			chatPage.indexOf("await encodeAttachments("),
		"module-owned claim registered BEFORE awaiting image decode",
	);
	assert.match(
		chatPage,
		/releasePreStoreSendClaim\(key\);\s*sendLock\.release\(\);/,
	);
});

test("start send with delayed image decode -> switch to B / unmount A -> decode resolves -> submits once with media to A, B stays selected", async () => {
	const A = "aaaaaaaaaa10";
	const B = "bbbbbbbbbb10";
	resetQueuedStore(A);
	const key = `send:${A}`;
	const decode = Promise.withResolvers();
	const messageRequests = [];
	globalThis.__qRequest = async (request) => {
		if (request.op === "sessions.message") {
			messageRequests.push(request);
			return { status: "queued", command_id: request.requestId };
		}
		return {};
	};
	let navigatedTo = null;
	try {
		// Press in A: module claim acquired BEFORE awaiting image decode.
		assert.equal(qStore.acquirePreStoreSendClaim(key), true);
		assert.equal(qStore.hasPreStoreSendClaim(key), true);
		assert.equal(
			qStore.acquirePreStoreSendClaim(key),
			false,
			"duplicate press during decode is blocked by module claim",
		);
		qStore.useCanonicalSessionsStore.setState({
			activeSessionId: A,
			activeDraftKey: null,
		});

		const run = (async () => {
			try {
				const encoded = await decode.promise;
				// After decode resolves, hand off to store admission for captured origin A
				// even though view is now B (the exact chat-page handoff order).
				if (
					qStore.heldSendWindowOutcome({
						missing: false,
						onThisSession: false,
						streamStatus: "live",
						unvalidated: false,
					}) !== "ready"
				)
					return false;
				const admitted = await qStore.admitChatDraft(
					key,
					{
						text: "Look at this screenshot",
						attachments: ["/tmp/shot.png"],
						images: encoded.images,
						files: encoded.files,
						inputMode: "typed",
						delivery: "queue",
						mode: "prompt",
						cwd: "/tmp",
					},
					A,
				);
				// chat-page's guarded navigate (activeSessionId === id) must NOT fire while on B.
				if (
					qStore.useCanonicalSessionsStore.getState().activeSessionId ===
						admitted &&
					qStore.useCanonicalSessionsStore.getState().activeDraftKey === key
				) {
					navigatedTo = admitted;
				}
				return admitted;
			} finally {
				qStore.releasePreStoreSendClaim(key);
			}
		})();

		// Switch to B and unmount A's pane BEFORE decode finishes.
		qStore.useCanonicalSessionsStore.getState().setActiveSession(B);
		assert.equal(
			qStore.hasPreStoreSendClaim(key),
			true,
			"claim survives pane switch/unmount",
		);
		// Simulate unmount settling window waiters: must be "ready", not "abandoned".
		const unmountOutcome = qStore.heldSendWindowOutcome({
			missing: false,
			onThisSession: false,
			streamStatus: "connecting",
			unvalidated: false,
		});
		assert.equal(unmountOutcome, "ready");

		// Decode finishes late with pasted image and file.
		decode.resolve({
			images: [
				{
					data_b64: "cG5n",
					mime_type: "image/png",
					origin_path: "/tmp/shot.png",
				},
			],
			files: [
				{
					digest: "a".repeat(64),
					mime_type: "image/png",
					bytes: 3,
					name: "shot.png",
				},
			],
		});
		const result = await run;
		assert.equal(result, A, "send admitted to origin session A");
		assert.equal(
			messageRequests.length,
			1,
			"message submits EXACTLY once after decode",
		);
		assert.equal(messageRequests[0].sessionId, A);
		assert.equal(messageRequests[0].text, "Look at this screenshot");
		assert.deepEqual(messageRequests[0].images, [
			{
				data_b64: "cG5n",
				mime_type: "image/png",
				origin_path: "/tmp/shot.png",
			},
		]);
		assert.equal(messageRequests[0].files?.[0].digest, "a".repeat(64));
		assert.equal(messageRequests[0].delivery, "queue");
		assert.equal(
			navigatedTo,
			null,
			"never navigates back to A when user is on B",
		);
		assert.equal(
			qStore.useCanonicalSessionsStore.getState().activeSessionId,
			B,
			"B stays selected",
		);
		assert.equal(
			qStore.hasPreStoreSendClaim(key),
			false,
			"claim released after handoff settles",
		);
	} finally {
		qStore.releasePreStoreSendClaim(key);
		qStore.__setSendRetryTimingsForTests(null);
	}
});
