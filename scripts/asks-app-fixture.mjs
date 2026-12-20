import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
/* Loopback HTTP fixture for the PRODUCTION desktop transport. Nothing replaces
 * window.api, React, ChatLayout, store writers or native browser IPC. The wire
 * envelope follows shared/desktop-{contract,session-contract}; requests and
 * forbidden writes are retained so fixture traffic cannot masquerade as a turn.
 */
import { createServer } from "node:http";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const ASK_SESSION_IDS = ["fa1107000001", "fa1107000002"];
const SESSION_ROUTE =
	/^\/v1\/desktop\/sessions\/(fa110700000[12])(?:\/(events|history|children))?$/;
/*
 * THE FIXTURE'S MODES.
 *
 * `claimless` and `slow` model the RESUMED-conversation startup the operator's
 * "Asks unavailable" screenshot came from: the durable checkpoint carries no ask
 * claim (the backend strips `asks`/`asks_open` from the saved copy and the resumed
 * session republishes them from the ask log on its first refresh), while the
 * index-backed aggregate can answer immediately. `slow` adds a 1.5 s delay to the
 * aggregate so an app rig can hold the loading state and photograph it.
 *
 * `unsupported` is the OTHER resolved reading: the aggregate route answers 404 (a
 * backend that predates it), so the drawer must say the runtime does not support
 * queued asks. `error` stays the transient 503 the connection-error case uses;
 * the two must not be conflated (`fleet-asks.ts`'s capability split).
 */
const MODES = [
	"populated",
	"empty",
	"loading",
	"error",
	"claimless",
	"slow",
	"unsupported",
	"long",
];
const CLAIMLESS_MODES = new Set(["claimless", "slow", "unsupported"]);
export function askFixture(now = Date.now()) {
	return {
		ask_id: "ci-ask",
		session_id: ASK_SESSION_IDS[0],
		status: "open",
		created_at: now,
		expires_at: now + 3600000,
		timeout_s: 3600,
		delivered: false,
		urgent: false,
		questions: [
			{
				id: "environment",
				question: "Synthetic CI: which environment?",
				multi_select: false,
				allow_other: true,
				recommended: 0,
				options: [
					{ label: "Staging", description: "Synthetic, never submitted" },
				],
			},
		],
	};
}
/*
 * A LONG, FOUR-DECISION ASK (`long`): the fixture the drawer's scroll case measures.
 *
 * EVERY SCROLLER IN THE CARD IS REAL HERE. Each question body runs past the ask
 * body's own cap (`ASK_BODY_CAP`, 40vh) and each option list past its cap
 * (`ASK_OPTIONS_MAX_H`, 30vh) at all three window sizes the case drives (440x700,
 * 440x1024, 440x1400), so a wheel, a page key or a Tab has to cross a boundary that
 * the pre-fix containment swallowed - rather than a card whose parts already fit and
 * would pass for the wrong reason. The text is sample content: no account, host,
 * person or product name appears in it.
 */
export function longAskFixture(now = Date.now()) {
	const paragraph =
		"The sample project is the app's own demo fixture: a small to-do list with three screens, a settings sheet and an empty state. " +
		"Nothing here names a real deployment, account or host - the runs this question describes happen on this machine, against fixture data, and finish in a few seconds. " +
		"Answer with one of the labelled options, or type your own if none of them fit; the choice only ever reaches the fixture backend.";
	const body = (decision) =>
		`Decision ${decision} of four. ${[paragraph, paragraph, paragraph, paragraph, paragraph].join(" ")}`;
	const options = (decision) =>
		Array.from({ length: 12 }, (_, index) => ({
			label: `Decision ${decision}, option ${index + 1}`,
			description:
				index % 3 === 0
					? "Keeps the demo readable on a projector and in a screenshot."
					: index % 3 === 1
						? "Changes nothing outside the sample project's own fixtures."
						: "The sample run records which one you picked, and why not the others.",
		}));
	const questions = [
		"which colour scheme should the sample app use",
		"which sample project should the demo open first",
		"how should the sample app handle an offline start",
		"which sample dataset should the demo load",
	].map((subject, index) => ({
		id: `decision-${index + 1}`,
		question: `Decision ${index + 1}: ${subject}? ${body(index + 1)}`,
		multi_select: false,
		allow_other: true,
		recommended: 0,
		options: options(index + 1),
	}));
	return {
		ask_id: "ci-ask-long",
		session_id: ASK_SESSION_IDS[0],
		status: "open",
		created_at: now,
		expires_at: now + 3600000,
		timeout_s: 3600,
		delivered: false,
		urgent: false,
		questions,
	};
}
// Legacy cases pass one row. A handoff stack must survive hydration, aggregate
// reads, replacement and live deltas in the same order, including withdrawal.
const askRows = (ask) => (Array.isArray(ask) ? ask : ask ? [ask] : []);
export function sessionSnapshot(id, ask, sequence = 1, claimless = false) {
	const index = ASK_SESSION_IDS.indexOf(id);
	const rows = askRows(ask);
	const askless = index !== 0 || rows.length === 0;
	/*
	 * THE WIRE SHAPE, NOT THE STORED ONE (review R1-5). The checkpoint stores
	 * None, but the serializer POPS the null ask fields
	 * (`frontend_state.py:3548-3558`), so a claimless snapshot OMITS all three
	 * keys; a present-null frame is not a frame the app ever receives.
	 *
	 * THE ASKLESS CASE IS THE FIXTURE'S OWN SPELLING, not the wire's: it carries
	 * `asks: []` + `asks_open: 0` because that is the value this fixture has
	 * always modelled, and every reader treats it like the live-but-empty frame.
	 * The WIRE's live-but-empty shape is `asks` ABSENT with `asks_open: 0`
	 * (`ask-queue.ts`'s WIRE FIX note); changing this value is not necessary for
	 * the cases here and is deliberately left alone (review R2-1).
	 */
	const askClaim = askless
		? { asks: [], asks_open: 0, asks_truncated: false }
		: claimless
			? {}
			: { asks: rows, asks_open: rows.length, asks_truncated: false };
	const frontend = {
		state_version: 1,
		session_id: id,
		epoch: "ci-asks",
		sequence,
		cwd: "/synthetic/ci",
		conversation_title: `Synthetic CI session ${index + 1}`,
		conversation_title_user_set: true,
		conversation_title_forked: false,
		goal: "",
		active_agent: "",
		active_team: "",
		selected_model: null,
		effective_model: null,
		streaming: false,
		generation: 0,
		pending_gate: null,
		...askClaim,
		history_cursor: null,
		live_events: [],
		queued_steering: [],
		jobs: [],
		todos: [],
		wakes: [],
		monitors: [],
		mcp_servers: [],
		tools: [],
		context: {},
		usage: {},
		accounting: {},
		subagents: [],
		awaiting_input: false,
	};
	return {
		session_id: id,
		epoch: "ci-asks",
		seq: sequence,
		type: "snapshot",
		payload: {
			frontend: {
				state_version: 1,
				snapshot: frontend,
				epoch: "ci-asks",
				sequence,
				live_cursor: null,
			},
			/*
			 * Ordinary live modes (`populated`, `empty`, `long`) model a warm
			 * runtime (`cold: false`, `cold_reason: null`) so canonical `/history`
			 * reconciliation proves an empty journal hydrated and clears
			 * `[data-lo-loading-mark]`. Claimless modes (`claimless`, `slow`,
			 * `unsupported`) stay cold (`cold: true`, `cold_reason: "no-runtime"`)
			 * to model a resumed checkpoint with no attached runtime.
			 */
			cold: claimless,
			cold_reason: claimless ? "no-runtime" : null,
			attaching: false,
			history: {
				entries: [],
				has_more: false,
				cursor_missing: false,
				next_cursor: null,
			},
		},
	};
}
/*
 * Full projection replacement for an already-snapshotted SSE stream.
 *
 * `useCanonicalSessionStream` ignores any second `type: "snapshot"` on the
 * same connection once the bootstrap snapshot has landed. Mode transitions
 * after initial publication must therefore emit `type: "frontend.replace"`
 * with the stream's epoch and strictly advancing outer `seq`.
 */
export function sessionFrontendReplace(
	id,
	ask,
	sequence = 1,
	claimless = false,
) {
	const snap = sessionSnapshot(id, ask, sequence, claimless);
	return {
		session_id: snap.session_id,
		epoch: snap.epoch,
		seq: snap.seq,
		type: "frontend.replace",
		payload: {
			frontend: snap.payload.frontend,
			cold: snap.payload.cold,
			attaching: snap.payload.attaching,
		},
	};
}
// Unlike frontend.replace, a verified live delta is allowed to cause a handoff.
function sessionLiveAskUpdate(id, rows, sequence) {
	return {
		session_id: id,
		epoch: "ci-asks",
		seq: sequence,
		type: "frontend.update",
		payload: {
			epoch: "ci-asks",
			sequence,
			changes: { asks: rows, asks_open: rows.length },
		},
	};
}

async function readJsonBody(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	try {
		return JSON.parse(Buffer.concat(chunks).toString());
	} catch {
		return null;
	}
}

/**
 * The product's shutdown release of the resident computer-session pin
 * (`releaseResidentSession()`, #2569): `DELETE <relay>/v1/desktop/computer/session/resident?binding=default`.
 * The fixture classifies it; `asks-app-regression.mjs` decides whether to admit it.
 */
export const RESIDENT_RELEASE_DOOR = Object.freeze({
	method: "DELETE",
	path: "/v1/desktop/computer/session/resident",
	search: "?binding=default",
});

export async function startAsksAppFixture({
	root,
	port = 8080,
	token,
	handoff = false,
}) {
	if (!token || !root)
		throw new Error("Explicit isolated root and synthetic token required");
	const requests = [];
	const streams = new Set();
	const pendingAsks = new Set();
	const slowTimers = new Set();
	const sockets = new Set();
	const instance = randomUUID();
	const now = Date.now();
	const ask = askFixture(now);
	const longAsk = longAskFixture(now);
	// Only the explicit hosted handoff case can publish fresh owner deltas or
	// render a notification. Legacy cases retain their existing wire behavior.
	let handoffAsks = [];
	let handoffLive = null;
	let expectedAnswer = null;
	let expectedRead = null;
	let readAsk = null;
	const notificationsBase = "/v1/desktop/notifications";
	const handoffFrames = [];
	let mode = "populated";
	let sequence = 1;
	// Notification writes are not session publications. Sharing this cursor
	// with SSE would look like a dropped event on the next owner delta.
	let notificationSequence = 1;
	const identity = {
		pid: process.pid,
		instance_id: instance,
		version: "0.73.1",
		prefix: root,
		install_kind: "uv-tool",
	};
	const sessions = ASK_SESSION_IDS.map((id, i) => ({
		id,
		name: `Synthetic CI session ${i + 1}`,
		mtime: now / 1000,
		created_at: now / 1000,
		preview: "Synthetic CI fixture",
		live_state: "idle",
		pending: null,
		active: false,
		pinned: false,
		asks_open: i === 0 && !handoff ? 1 : 0,
		cwd: "/synthetic/ci",
		status: { code: "idle", label: "Idle" },
	}));
	// The shell mounts LowCreditsDialog even when closed. Its public price
	// catalogue is the only Radient read needed without a signed-in account.
	const READ_RADIENT_OPERATIONS = new Set(["prices"]);

	const envelope = (result) => ({
		status: 200,
		message: "Synthetic desktop result.",
		result,
	});
	/*
	 * `long` serves the four-decision ask consistently across SSE, aggregate GET
	 * (`/v1/desktop/asks`) and session GET (`/v1/desktop/sessions/:id`) so a
	 * modern Ask Bar reading from either source never sees the short `ci-ask`
	 * while running the long-ask scroll scenario.
	 */
	const currentAsks = () =>
		mode === "empty"
			? []
			: handoff
				? handoffAsks
				: [mode === "long" ? longAsk : ask];
	// A handoff happens in an existing conversation. An empty journal instead
	// mounts the New Chat greeting below the Ask, pushing the composer off the
	// compact viewport. Serve the same prior message on snapshot and reconcile.
	const entriesFor = (id) =>
		handoff && id === ASK_SESSION_IDS[0]
			? [
					{
						id: "ci-handoff-request",
						ts: now / 1000,
						type: "message",
						payload: {
							role: "user",
							content: [{ type: "text", text: "Check the demo sign-in page." }],
						},
					},
				]
			: [];
	const snapshotFor = (id) => {
		const frame = sessionSnapshot(
			id,
			currentAsks(),
			sequence,
			CLAIMLESS_MODES.has(mode),
		);
		frame.payload.history.entries = entriesFor(id);
		return frame;
	};
	const notificationFor = (row) => ({
		id: `ask:${row.session_id}:${row.ask_id}`,
		source: "ask",
		priority: "normal",
		title: row.questions[0].question,
		excerpt: row.questions[0].question,
		created_at: row.created_at,
		updated_at: row.created_at,
		seq: notificationSequence,
		revision: 1,
		read: row === readAsk,
		read_via: row === readAsk ? "explicit" : null,
		dismissed: false,
		repeat_count: 1,
		session: { id: row.session_id, title: sessions[0].name, live: true },
		ask: { status: "open", question_count: row.questions.length },
		actions: { read: row !== readAsk, dismiss: false, answer: true },
	});
	const countsFor = (waiting) => ({
		// Updates and pending Asks contribute to separate counters. A read
		// changes only the latter's unread contribution, never its open status.
		unread_count: 0,
		waiting_count: waiting.length,
		waiting_unread_count: waiting.filter((row) => !row.read).length,
		high_water: notificationSequence,
	});
	const sendJson = (res, body, status = 200) => {
		if (res.writableEnded || res.destroyed) return;
		res.writeHead(status, { "Content-Type": "application/json" });
		res.end(JSON.stringify(body));
	};
	/*
	 * Each SSE connection gets at most one initial `snapshot` frame; subsequent
	 * mode transitions publish a full `frontend.replace` with the stream's epoch
	 * and strictly advancing `seq` so `useCanonicalSessionStream` accepts them.
	 */
	function publishStreamFrame(stream) {
		if (stream.res.writableEnded || stream.res.destroyed) return;
		const claimless = CLAIMLESS_MODES.has(mode);
		const rows = currentAsks();
		const frame = stream.snapshotted
			? sessionFrontendReplace(stream.id, rows, sequence, claimless)
			: snapshotFor(stream.id);
		stream.res.write(`data: ${JSON.stringify(frame)}\n\n`);
		if (handoff && !stream.snapshotted && stream.id === ASK_SESSION_IDS[0]) {
			handoffFrames.push({
				delivery: "snapshot",
				sequence,
				askIds: rows.map((row) => row.ask_id),
			});
		}
		stream.snapshotted = true;
	}
	/*
	 * Hold authenticated `GET /v1/desktop/asks` responses while `mode === "loading"`.
	 *
	 * `useFleetAsks()` mounts with `/chat` (`staleTime = 10_000`) and feeds
	 * `resolveSessionAskFrame()` even before the SSE snapshot lands. Answering
	 * `[ci-ask]` during `loading` mounts `<AskBar>` prematurely during
	 * `session-loading`; answering `[]` poisons the 10 s React Query cache; and
	 * answering `503` triggers `retryDesktopQuery` backoff.
	 *
	 * Lifecycle is tracked on `res` `"close"` (not `req` `"close"`): Node can
	 * emit IncomingMessage `"close"` once empty GET body processing finishes,
	 * before the response ends or the client drops the connection.
	 */
	function holdPendingAsk(res) {
		if (res.writableEnded || res.destroyed) return;
		pendingAsks.add(res);
		res.once("close", () => pendingAsks.delete(res));
	}
	function answerAsksAggregate(res) {
		if (res.writableEnded || res.destroyed) return;
		if (mode === "loading") {
			holdPendingAsk(res);
			return;
		}
		if (mode === "error") {
			sendJson(res, { detail: "Synthetic queue read failure" }, 503);
			return;
		}
		/*
		 * 404, not 503: the RESOLVED unsupported reading. The route does not exist on
		 * this runtime, which is the only failure that may draw the drawer's
		 * permanent "doesn't support queued asks" sentence.
		 */
		if (mode === "unsupported") {
			sendJson(res, { detail: "Synthetic: no asks aggregate route" }, 404);
			return;
		}
		/*
		 * `slow` holds this answer for ~1.5 s so an app rig can photograph the
		 * session drawer BEFORE the aggregate lands: the frame is claimless, so the
		 * merged reading is `null` ("Reading the asks…") for exactly that window.
		 */
		if (mode === "slow") {
			const delay = setTimeout(() => {
				slowTimers.delete(delay);
				if (res.writableEnded || res.destroyed) return;
				if (mode === "loading") {
					holdPendingAsk(res);
					return;
				}
				if (mode === "error") {
					sendJson(res, { detail: "Synthetic queue read failure" }, 503);
					return;
				}
				if (mode === "unsupported") {
					sendJson(res, { detail: "Synthetic: no asks aggregate route" }, 404);
					return;
				}
				sendJson(res, envelope({ asks: currentAsks() }));
			}, 1500);
			slowTimers.add(delay);
			res.once("close", () => {
				clearTimeout(delay);
				slowTimers.delete(delay);
			});
			return;
		}
		sendJson(res, envelope({ asks: currentAsks() }));
	}
	/*
	 * Single mode transition handler shared by `POST /__fixture/state` and
	 * `setMode()` so both paths consistently withhold SSE snapshots during
	 * `loading`, close streams on `error`, and flush held aggregate asks GETs
	 * with the newly active mode.
	 */
	function applyMode(next) {
		mode = next;
		sequence++;
		for (const stream of [...streams]) {
			if (mode === "error") {
				streams.delete(stream);
				stream.res.end();
			} else if (mode !== "loading") {
				publishStreamFrame(stream);
			}
		}
		if (mode !== "loading" && pendingAsks.size > 0) {
			const held = [...pendingAsks];
			pendingAsks.clear();
			for (const res of held) answerAsksAggregate(res);
		}
	}
	const server = createServer(async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const path = url.pathname;
		const request = {
			method: req.method,
			path,
			authenticated: req.headers.authorization === `Bearer ${token}`,
		};
		// Match the original target, not a normalized path or the first of several
		// binding values. Only the classification belongs in the uploaded manifest.
		if (
			req.method === RESIDENT_RELEASE_DOOR.method &&
			path === RESIDENT_RELEASE_DOOR.path
		)
			request.residentRelease =
				req.url ===
				`${RESIDENT_RELEASE_DOOR.path}${RESIDENT_RELEASE_DOOR.search}`;
		requests.push(request);
		const json = (body, status = 200) => sendJson(res, body, status);
		if (path === "/health") return json(envelope(identity));
		if (path === "/qa-native-page") {
			res.writeHead(200, { "Content-Type": "text/html" });
			res.end(
				"<!doctype html><title>Owned CI page</title><body style='background:#df2dc3'>Owned fixture, no remote navigation</body>",
			);
			return;
		}
		if (path === "/v1/capabilities")
			return json(
				envelope({
					desktop_contract: 1,
					desktop_available: true,
					desktop_auth: "bearer",
					language: "en",
					features: {
						session_catalogue: 2,
						queued_asks: 1,
						...(handoff ? { notifications: 1 } : {}),
					},
				}),
			);
		if (req.headers.authorization !== `Bearer ${token}`)
			return json({ detail: "Unauthorized synthetic fixture" }, 401);
		if (!handoff && req.method === "POST" && path === "/__fixture/state") {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const next = JSON.parse(Buffer.concat(chunks).toString()).mode;
			if (!MODES.includes(next))
				return json({ detail: "Bad fixture mode" }, 422);
			applyMode(next);
			return json(envelope({ mode }));
		}
		if (
			req.method === "POST" &&
			path.endsWith("/watch") &&
			(!handoff ||
				ASK_SESSION_IDS.some(
					(id) => path === `/v1/desktop/sessions/${id}/watch`,
				))
		) {
			if (handoff) request.acceptedHandoffRead = "watch";
			return json(
				envelope({
					ok: true,
					subscription_id: "ci-watch",
					watch_ttl_seconds: 60,
				}),
			);
		}
		// desktopEndpoint serializes request.control itself, NOT {control}.
		// quota.notice is a separate GET. No query, payload, tenant, credential,
		// confirmation or mutation id belongs on the anonymous prices request.
		if (
			req.method === "POST" &&
			path === "/v1/desktop/radient" &&
			!url.search
		) {
			const body = await readJsonBody(req);
			const operation = body?.operation;
			if (
				READ_RADIENT_OPERATIONS.has(operation) &&
				isDeepStrictEqual(body, { operation })
			) {
				if (handoff) request.acceptedHandoffRead = operation;
				return json(
					envelope({
						data: {
							msg: "Synthetic public prices.",
							result: {
								default_new_credits: 0,
								default_registration_credits: 0,
							},
						},
					}),
				);
			}
			if (handoff)
				request.refusedRadientRead =
					operation === "account" ? "signed-out" : "not-public-prices";
			if (isDeepStrictEqual(body, { operation: "account" }))
				return json(
					{ detail: { code: "radient_no_credential", message: "Signed out" } },
					409,
				);
			return json(
				{ detail: "Fixture models no radient operation with this body" },
				405,
			);
		}
		// A GET (including hover prefetch or the row shortcut's freshness
		// read) cannot arm a write. Spend the expectation before any await so
		// duplicate, malformed and racing PATCHes cannot use the same press.
		if (
			handoff &&
			req.method === "PATCH" &&
			path === notificationsBase &&
			expectedRead
		) {
			const { row, token: seen, issued } = expectedRead;
			expectedRead = null;
			const body = await readJsonBody(req);
			if (
				url.search ||
				issued !== notificationSequence ||
				currentAsks().length !== 1 ||
				currentAsks()[0] !== row ||
				row.status !== "open" ||
				readAsk ||
				!isDeepStrictEqual(body, { op: "read", ids: [seen] })
			)
				return json({ detail: "Unexpected synthetic detail read" }, 422);
			readAsk = row;
			notificationSequence++;
			request.acceptedHandoffDetailRead = seen;
			return json(
				envelope({
					...countsFor(currentAsks().map(notificationFor)),
					changed: [seen.id],
					skipped: [],
				}),
			);
		}
		// No HTTP operation can arm this door. Only the hosted driver's explicit
		// Submit may settle its one synthetic, non-secret row; any extra field,
		// different answer, second POST or earlier attempt still fails the leg.
		if (
			handoff &&
			expectedAnswer &&
			req.method === "POST" &&
			path === `/v1/desktop/sessions/${ASK_SESSION_IDS[0]}/answers`
		) {
			const expected = expectedAnswer;
			expectedAnswer = null;
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			let body;
			try {
				body = JSON.parse(Buffer.concat(chunks).toString());
			} catch {
				return json({ detail: "Invalid synthetic answer" }, 422);
			}
			if (
				currentAsks().length !== 1 ||
				currentAsks()[0] !== expected.row ||
				!isDeepStrictEqual(body, expected.body)
			)
				return json({ detail: "Unexpected synthetic answer" }, 422);
			request.acceptedHandoffAnswer = true;
			handoffAsks = [];
			notificationSequence++;
			sessions[0].asks_open = 0;
			applyMode(mode);
			handoffFrames.push({
				delivery: "answered",
				sequence,
				askId: expected.row.ask_id,
			});
			return json(envelope({ detail: "answered" }));
		}
		if (req.method !== "GET")
			return json(
				{ detail: "Fixture forbids turns, answers and provider writes" },
				405,
			);
		if (path === "/v1/desktop/asks") {
			if (handoff)
				request.handoffAskIds = currentAsks().map((row) => row.ask_id);
			answerAsksAggregate(res);
			return;
		}
		if (
			handoff &&
			(path === notificationsBase || path.startsWith(`${notificationsBase}/`))
		) {
			const waiting = currentAsks().map(notificationFor);
			const counts = countsFor(waiting);
			if (path === `${notificationsBase}/count`) return json(envelope(counts));
			if (path === notificationsBase) {
				// A shared sidebar may already have populated the All query. Keep
				// only the facts needed to attest the reel's own Unread refresh.
				const state = url.searchParams.get("state");
				request.notificationState =
					state === "unread" || state === "all" ? state : null;
				request.notificationWaiting = waiting.map(({ id, revision, read }) => ({
					id,
					revision,
					read,
				}));
				return json(
					envelope({
						...counts,
						items: [],
						observed: waiting.map(({ id, revision }) => ({ id, revision })),
						waiting,
						next_cursor: null,
					}),
				);
			}
			const item = waiting.find(
				(row) => path === `${notificationsBase}/${encodeURIComponent(row.id)}`,
			);
			if (item)
				return json(
					envelope({
						item,
						session: item.session,
						history: [],
						anchor: null,
						projects: [],
						asks: currentAsks(),
					}),
				);
		}
		if (path === "/v1/desktop/sessions")
			return json(
				envelope({
					sessions,
					truncated: false,
					limit: 200,
					degraded: [],
					total: 2,
				}),
			);
		const match = SESSION_ROUTE.exec(path);
		if (match) {
			if (match[2] === "events") {
				if (mode === "error")
					return json({ detail: "Synthetic session stream failure" }, 503);
				res.writeHead(200, {
					"Content-Type": "text/event-stream",
					"Cache-Control": "no-cache",
					Connection: "keep-alive",
				});
				const isReconnect =
					url.searchParams.has("after_seq") || url.searchParams.has("epoch");
				res.write(
					`data: ${JSON.stringify({ session_id: match[1], epoch: "ci-asks", seq: handoff ? sequence : 0, type: "open", payload: { subscription_id: "ci-watch", gap: isReconnect, watch_ttl_seconds: 60 } })}\n\n`,
				);
				const stream = { res, id: match[1], snapshotted: false };
				streams.add(stream);
				res.once("close", () => streams.delete(stream));
				if (mode !== "loading") publishStreamFrame(stream);
				return;
			}
			if (match[2] === "history")
				return json(
					envelope({
						entries: entriesFor(match[1]),
						has_more: false,
						cursor_missing: false,
					}),
				);
			if (match[2] === "children") return json(envelope({ children: [] }));
			return json(envelope(snapshotFor(match[1])));
		}
		if (path.endsWith("/profiles")) return json(envelope({ profiles: [] }));
		if (path.endsWith("/teams")) return json(envelope({ teams: [] }));
		if (path.endsWith("/agents")) return json(envelope({ agents: [] }));
		if (path.endsWith("/models")) return json(envelope({ models: [] }));
		return json({ detail: `No fixture for ${path}` }, 404);
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	const actualPort = server.address().port;
	const records = join(root, "run", "serve");
	mkdirSync(records, { recursive: true });
	const record = join(records, `${process.pid}.json`);
	const heartbeat = () =>
		writeFileSync(
			record,
			JSON.stringify({
				...identity,
				host: "127.0.0.1",
				port: actualPort,
				source_ref: "ci-fixture",
				desktop: true,
				claim_key: "",
				started_at: now / 1000,
				heartbeat_at: Date.now() / 1000,
			}),
			{ mode: 0o600 },
		);
	heartbeat();
	const timer = setInterval(heartbeat, 1000);
	const primaryStreams = () =>
		[...streams].filter(
			({ id, res }) =>
				id === ASK_SESSION_IDS[0] && !res.writableEnded && !res.destroyed,
		);
	return {
		url: `http://127.0.0.1:${actualPort}`,
		records,
		requests,
		ask,
		...(handoff
			? {
					handoffFrames,
					expectHandoffRead(row, revision) {
						if (
							currentAsks().length !== 1 ||
							currentAsks()[0] !== row ||
							row.status !== "open" ||
							revision !== notificationFor(row).revision ||
							readAsk ||
							expectedRead ||
							requests.some((r) => r.method === "PATCH")
						)
							throw new Error(
								"Expected one unread synthetic detail title press",
							);
						expectedRead = {
							row,
							issued: notificationSequence,
							token: { id: notificationFor(row).id, revision },
						};
					},
					expectHandoffAnswer(row, text) {
						if (
							currentAsks().length !== 1 ||
							currentAsks()[0] !== row ||
							row.status !== "open" ||
							row.questions.length !== 1 ||
							row.questions[0].secret ||
							!row.questions[0].allow_other ||
							!text.trim() ||
							expectedAnswer ||
							requests.some((r) => r.path.endsWith("/answers"))
						)
							throw new Error(
								"Expected one unanswered synthetic Other question",
							);
						expectedAnswer = {
							row,
							body: {
								ask_id: row.ask_id,
								answers: { [row.questions[0].id]: [text] },
							},
						};
					},
					handoffStreams: () =>
						primaryStreams().filter((s) => s.snapshotted).length,
					replayHandoff() {
						if (!handoffLive)
							throw new Error("No live fixture delivery to replay");
						const targets = primaryStreams().filter((s) => s.snapshotted);
						for (const { res } of targets) {
							res.write(`data: ${JSON.stringify(handoffLive)}\n\n`);
						}
						const receipt = {
							delivery: "replay",
							sequence: handoffLive.seq,
							delivered: targets.length,
						};
						handoffFrames.push(receipt);
						return receipt;
					},
					publishHandoff(ask, delivery) {
						const rows = askRows(ask);
						if (rows.some((row) => row.session_id !== ASK_SESSION_IDS[0]))
							throw new Error(
								"Handoff fixture only issues Asks for its primary session",
							);
						if (delivery !== "replace" && delivery !== "live")
							throw new Error(
								"Handoff fixture requires explicit replace or live delivery",
							);
						handoffAsks = rows;
						notificationSequence++;
						sessions[0].asks_open = rows.length;
						sequence++;
						if (delivery === "live") {
							handoffLive = sessionLiveAskUpdate(
								ASK_SESSION_IDS[0],
								rows,
								sequence,
							);
						}
						const targets = primaryStreams();
						for (const stream of targets) {
							if (delivery === "live" && stream.snapshotted) {
								stream.res.write(`data: ${JSON.stringify(handoffLive)}\n\n`);
							} else publishStreamFrame(stream);
						}
						const receipt = {
							delivery,
							sequence,
							delivered: targets.length,
							askId: rows[0]?.ask_id ?? null,
							askIds: rows.map((row) => row.ask_id),
						};
						handoffFrames.push(receipt);
						return receipt;
					},
				}
			: {}),
		setMode(next) {
			if (!MODES.includes(next)) throw new Error("Unknown fixture state");
			applyMode(next);
		},
		async close() {
			clearInterval(timer);
			for (const delay of slowTimers) clearTimeout(delay);
			slowTimers.clear();
			for (const res of pendingAsks) {
				if (!res.destroyed) res.destroy();
			}
			pendingAsks.clear();
			for (const stream of streams) {
				if (!stream.res.destroyed) stream.res.destroy();
			}
			streams.clear();
			for (const s of sockets) s.destroy();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}
