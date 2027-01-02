import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

/*
 * THE CLOUD STREAM'S PROVISIONING → RUNNING RE-ATTACH (P7 launch QA, defect 2).
 *
 * P3's `GET /cloud/sessions/{sid}/stream` attaches the runner projection ONLY
 * when the session row is already `running` with a daemon_session_id at connect
 * time (StreamSession's upstream goroutine re-reads the row once and returns
 * otherwise; its 1 s status poller never attaches a runner later). A stream
 * opened while the session is `provisioning` therefore carries `snapshot` +
 * `session_status` frames and nothing else, forever. The hook must re-open once
 * the status observed on that connection flips to `running` — and must NOT
 * re-open when the connection was opened while already running (that would
 * loop).
 *
 * Driven through the real hook and the real `subscribeCloudDesktopStream`
 * native path: only `window.api.desktop` is synthetic.
 */

const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost/" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = window.localStorage;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const bundle = await build({
	stdin: {
		contents: `
export {paintPendingSend, discardPendingSends, pendingSendsForView, settlePendingSend} from "./src/renderer/src/shared/hooks/use-canonical-session";
export {admitChatDraft, resetCloudAccess, useCanonicalSessionsStore, resynthesisePendingSend} from "./src/renderer/src/shared/store/canonical-sessions-store";
export {stageCloudUploadFiles, clearQueuedCloudUploads} from "./src/renderer/src/features/remote-compute/cloud-upload-queue";
export {retainedSentPrompt} from "./src/renderer/src/shared/store/paint-cache";
export { legacyRequests,projectRequests,cloudRequestHeading } from "./src/renderer/src/features/remote-compute/cloud-requests";
export { desktopRequestSchema, desktopEndpoint } from "./src/shared/desktop-contract";
export { useCloudCanonicalSession } from "./src/renderer/src/shared/hooks/use-cloud-canonical-session";
export { cloudStreamNeedsRunnerReattach } from "./src/renderer/src/features/remote-compute/cloud-transcript-stream";`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	jsx: "automatic",
	write: false,
	alias: {
		"@renderer": "./src/renderer/src",
		"@features": "./src/renderer/src/features",
		"@shared": "./src/renderer/src/shared",
		"@assets": "./src/renderer/src/assets",
	},
	loader: {
		".css": "empty",
		".svg": "empty",
		".webp": "empty",
		".png": "empty",
	},
	define: { "import.meta.env": "{}" },
});
const path = new URL(
	`./_cloud-stream-reattach-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(path, bundle.outputFiles[0].contents);
const {
	legacyRequests,
	projectRequests,
	cloudRequestHeading,
	desktopRequestSchema,
	desktopEndpoint,
	useCloudCanonicalSession,
	cloudStreamNeedsRunnerReattach,
	paintPendingSend,
	settlePendingSend,
	admitChatDraft,
	resetCloudAccess,
	resynthesisePendingSend,
	pendingSendsForView,
	retainedSentPrompt,
	stageCloudUploadFiles,
	clearQueuedCloudUploads,
	discardPendingSends,
	useCanonicalSessionsStore,
} = await import(path.href).finally(() => unlink(path));

const SESSION = "cloud:cs_abc";
const BARE = "cs_abc";

const SUMMARY = (status) => ({
	id: BARE,
	session_id: BARE,
	title: "Cloud task",
	status,
	compute_mode: "cheap",
});

/** One SSE frame body as P3 writes it: type + epoch + monotonic version. */
const frame = (epoch, version, fields) =>
	JSON.stringify({ epoch, version, ...fields });

const snapshot = (epoch, version, status, tail = []) =>
	frame(epoch, version, {
		type: "snapshot",
		session: SUMMARY(status),
		turn_running: false,
		messages_tail: tail,
	});

const statusFrame = (epoch, version, status) =>
	frame(epoch, version, {
		type: "session_status",
		status,
		session: SUMMARY(status),
		turn_running: false,
	});

const projection = (epoch, version, messages) =>
	frame(epoch, version, {
		type: "projection",
		session_id: BARE,
		session: SUMMARY("running"),
		projection: { session_id: BARE, messages },
		messages,
	});

/** Native desktop stream stub: records every subscribe and every dispose. */
let subscribers = [];
let historyRequests = [];
const installWindow = (t) => {
	subscribers = [];
	historyRequests = [];
	discardPendingSends(SESSION);
	useCanonicalSessionsStore.setState({ cloudSummaries: {}, sessions: [] });
	window.api = {
		desktop: {
			stream: {
				subscribe: (args, cb) => {
					const record = { args, cb, disposed: 0 };
					subscribers.push(record);
					return {
						dispose: () => {
							record.disposed += 1;
						},
					};
				},
			},
			request: async (req) => {
				if (req.op === "cloud_sessions.history") {
					historyRequests.push(req);
					return {
						status: 200,
						body: {
							messages: [],
							entries: [],
							next_cursor: null,
							has_more: false,
						},
					};
				}
				return { status: 404, body: {} };
			},
		},
	};
	t.after(() => {
		Reflect.deleteProperty(window, "api");
	});
};

/** Mount the real hook; `latest()` reads its current handle after each act(). */
const mountHook = async (t, sessionId = SESSION) => {
	const root = createRoot(document.getElementById("root"));
	let latest = null;
	const Pane = ({ id }) => {
		latest = useCloudCanonicalSession(id, true, {});
		return null;
	};
	await act(async () => {
		root.render(createElement(Pane, { id: sessionId }));
	});
	t.after(async () => {
		await act(async () => root.unmount());
	});
	return {
		latest: () => latest,
		push: async (record, body) => {
			await act(async () => {
				record.cb({
					kind: "data",
					data: typeof body === "string" ? body : JSON.stringify(body),
				});
			});
		},
		pushRaw: async (record, data) => {
			await act(async () => {
				record.cb({ kind: "data", data });
			});
		},
		settle: async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		},
	};
};

// Frozen requests_v1 owner shape, with the test session and a future deadline.
const liveSet = () => ({
	schema: "requests_v1",
	session_id: "cs_abc",
	generation: 3,
	set_revision: "s30",
	trust_revision: "t8",
	availability: "live",
	capabilities: [
		"read",
		"deny",
		"ask_answer",
		"ask_respond",
		"ask_decline",
		"ask_dismiss",
		"ask_revise",
	],
	complete: true,
	total: 2,
	pending_count: 1,
	asks_open: 1,
	items: [
		{
			id: "r_gate1",
			kind: "approval",
			origin: "self",
			revision: "g4",
			binding: "b_gate1",
			state: "pending",
			detail_complete: false,
			actions: [{ action: "deny", proof: "none" }],
			reason: "authority_unavailable",
			gate: {
				request_id: "1111222233334444",
				kind: "approval",
				title: "bash",
				detail: "Run the workspace checks",
				options: [],
				secret: false,
				question_index: 0,
				question_total: 1,
				recommended: null,
				persist: false,
				approval_mode: "",
				approval_provenance: "",
				approval_global_mode: "",
				taint_raised: false,
				bridge_latched: false,
			},
		},
		{
			id: "r_ask1",
			kind: "ask",
			origin: "self",
			revision: "q2",
			binding: "b_ask1",
			state: "open",
			detail_complete: true,
			actions: [
				{ action: "ask_respond", proof: "none" },
				{ action: "ask_decline", proof: "none" },
				{ action: "ask_dismiss", proof: "none" },
			],
			ask: {
				ask_id: "a-1234",
				created_at: 1800000000000,
				expires_at: 4102444800000,
				timeout_s: 3600,
				urgent: false,
				status: "open",
				delivered: false,
				questions: [
					{
						id: "format",
						question: "Which format?",
						options: [
							{ label: "Table", description: "One row per item" },
							{ label: "List", description: "One bullet per item" },
						],
						multi: false,
						secret: false,
						persist: false,
						recommended: 0,
					},
				],
			},
		},
	],
});
const requestFrame = (version, requests = liveSet()) =>
	frame("owner", version, {
		type: "projection",
		session_id: BARE,
		projection: {
			session_id: BARE,
			streaming: true,
			pending: liveSet().items[0].gate,
			transcript: [
				{
					kind: "tool",
					id: "preflight",
					tool_call_id: "call1",
					tool_state: "running",
					tool_name: "bash",
					text: "",
				},
			],
			pending_count: 1,
		},
		requests_v1: requests,
	});

test("desktop answers have closed, owner-only paths and bodies", () => {
	const body = {
		attempt_id: "30000000-0000-4000-8000-000000000001",
		binding: "b_ask1",
		revision: "q2",
		action: "ask_respond",
		input: { answers: { format: ["Table"] } },
	};
	const req = {
		op: "cloud_sessions.request_answer",
		sessionId: BARE,
		id: "r_ask1",
		body,
	};
	assert.equal(desktopRequestSchema.safeParse(req).success, true);
	assert.deepEqual(desktopEndpoint(req), {
		method: "POST",
		path: `/v1/desktop/cloud-sessions/${BARE}/requests/r_ask1/answer`,
		body,
	});
	for (const invalid of [
		{ ...req, id: "../other" },
		{ ...req, sessionId: SESSION },
		...[
			{ by: "operator" },
			{ proof: {} },
			{ remember: true },
			{ action: "approve_once", input: {} },
			{ action: "deny" },
			{ input: { answers: {}, images: [] } },
		].map((delta) => ({ ...req, body: { ...body, ...delta } })),
	])
		assert.equal(desktopRequestSchema.safeParse(invalid).success, false);
});

test("open cloud pane keeps gates and idle asks across sparse frames, invalidates old owner gestures", async (t) => {
	installWindow(t);
	ownerReads();
	const store = useCanonicalSessionsStore;
	const saved = store.getState();
	store.setState({ cloudCatalogueOwner: "a" });
	const hook = await mountHook(t);
	t.after(() => store.setState(saved));
	const channel = subscribers[0];
	const posted = [];
	const fallback = window.api.desktop.request;
	window.api.desktop.request = async (req) => {
		if (req.op === "cloud_sessions.request_answer") {
			posted.push(req);
			return { status: 409, body: { error: { code: "request_stale" } } };
		}
		return fallback(req);
	};
	await hook.push(channel, requestFrame(1));
	const first = hook.latest().requests;
	assert.equal(first.cards.length, 2);
	assert.equal(first.blocking?.title, "bash");
	assert.equal(
		hook.latest().handle.transcript.records.some((r) => r.kind === "tool"),
		false,
		"preflight is not an executed command",
	);
	assert.deepEqual(first.cards[0].actions, ["deny"]);
	await hook.push(channel, statusFrame("owner", 2, "running"));
	assert.equal(hook.latest().requests.cards.length, 2);
	const next = liveSet();
	next.set_revision = "s31";
	next.pending_count = 0;
	next.total = 1;
	next.items.shift();
	await hook.push(channel, {
		...JSON.parse(requestFrame(3, next)),
		projection: { streaming: false },
	});
	assert.equal(hook.latest().requests.blocking, null);
	assert.equal(
		hook.latest().requests.cards[0].ask.questions[0].options[0].label,
		"Table",
	);
	await act(async () =>
		first.send(first.cards[0], { action: "deny", input: {} }),
	);
	assert.equal(posted.length, 0);
	const prior = hook.latest().requests;
	await act(async () =>
		store.setState({ cloudAccessGeneration: saved.cloudAccessGeneration + 1 }),
	);
	assert.equal(hook.latest().requests.cards.length, 0);
	await act(async () =>
		prior.send(prior.cards[0], { action: "ask_decline", input: {} }),
	);
	assert.equal(posted.length, 0);
});

test("current owner replies once, reconciles an uncertain denial by attempt and never replays a mutation", async (t) => {
	installWindow(t);
	const store = useCanonicalSessionsStore;
	const saved = store.getState();
	store.setState({ cloudCatalogueOwner: "a" });
	const data = liveSet();
	let resolveRead;
	const firstRead = new Promise((resolve) => {
		resolveRead = resolve;
	});
	let initial = true;
	const mutations = [];
	let details = 0;
	const fallback = window.api.desktop.request;
	window.api.desktop.request = async (req) => {
		if (req.op === "cloud_sessions.requests") {
			if (initial) {
				initial = false;
				return firstRead;
			}
			return { status: 200, body: data };
		}
		if (req.op === "cloud_sessions.request_answer") {
			mutations.push(req);
			assert.equal(desktopRequestSchema.safeParse(req).success, true);
			const { attempt_id, action } = req.body;
			if (action === "deny") return { status: 504, body: {} };
			data.set_revision = "s31";
			data.total = 1;
			data.asks_open = 0;
			data.items.pop();
			return {
				status: 200,
				body: {
					id: req.id,
					attempt_id,
					action,
					status: "settled",
					state: "answered",
					revision: "q3",
					delivered: false,
					answer_proof: {
						counted: false,
						surface: "remote",
						reason: "unsigned",
					},
				},
			};
		}
		if (req.op === "cloud_sessions.request_detail") {
			details++;
			assert.equal(req.attemptId, mutations.at(-1).body.attempt_id);
			const item = {
				...data.items[0],
				state: "denied",
				actions: [],
				revision: "g5",
			};
			data.total = 0;
			data.items = [];
			data.pending_count = 0;
			data.set_revision = "s32";
			return {
				status: 200,
				body: {
					...data,
					item,
					receipt: {
						id: req.id,
						attempt_id: req.attemptId,
						action: "deny",
						status: "settled",
						state: "denied",
						revision: "g5",
					},
				},
			};
		}
		return fallback(req);
	};
	const hook = await mountHook(t);
	t.after(() => store.setState(saved));
	await hook.push(subscribers[0], snapshot("owner", 1, "running"));
	await hook.push(subscribers[0], requestFrame(2));
	const current = () => hook.latest().requests;
	assert.equal(
		store.getState().sessions.find((r) => r.session_id === SESSION)?.status
			.code,
		"approval",
	);
	await act(async () =>
		resolveRead({ status: 200, body: { ...data, total: 0, items: [] } }),
	);
	const ask = current().cards[1];
	assert.equal(ask.id, "r_ask1", "late HTTP did not overwrite newer SSE");
	// The right key count is not enough: only the caller's own fields travel
	// over IPC. A valid answer map need not inherit Object.prototype either.
	const inherited = Object.assign(Object.create({ format: ["Table"] }), {
		other: ["List"],
	});
	await act(async () =>
		current().send(ask, {
			action: "ask_respond",
			input: { answers: inherited },
		}),
	);
	assert.equal(mutations.length, 0, "an inherited answer must not be sent");
	const answer = {
		action: "ask_respond",
		input: {
			answers: Object.assign(Object.create(null), { format: ["Table"] }),
		},
	};
	await act(async () => {
		await Promise.all([
			current().send(ask, answer),
			current().send(ask, answer),
		]);
	});
	assert.equal(mutations.length, 1);
	assert.deepEqual(mutations[0].body, {
		...answer,
		revision: "q2",
		binding: "b_ask1",
		attempt_id: mutations[0].body.attempt_id,
	});
	assert.equal(current().result, "pending_delivery");
	assert.equal(current().cards.length, 1);
	await act(async () =>
		current().send(current().cards[0], { action: "deny", input: {} }),
	);
	assert.equal(mutations.length, 2);
	assert.equal(details, 1);
	assert.equal(current().result, "recorded");
	assert.equal(current().cards.length, 0);
});

test("cloud actions close on gaps, secrets, unsupported proofs, missing capabilities and stale sessions", async (t) => {
	installWindow(t);
	let first = true;
	ownerReads(() => {
		if (!first) return { status: 503 };
		first = false;
		return emptyOwnerList();
	});
	const saved = useCanonicalSessionsStore.getState();
	useCanonicalSessionsStore.setState({ cloudCatalogueOwner: "a" });
	const hook = await mountHook(t);
	t.after(() => useCanonicalSessionsStore.setState(saved));
	let version = 0;
	const next = async (data) =>
		hook.push(subscribers[0], requestFrame(++version, data));
	for (const alter of [
		(s) => {
			s.capabilities = ["read"];
		},
		(s) => {
			s.items[1].ask.questions[0].secret = true;
		},
		(s) => {
			s.items[1].ask.questions[0].human_required = true;
		},
		(s) => {
			s.items[1].ask.delivered = true;
		},
		(s) => {
			s.items[1].ask.draft_question_ids = ["format"];
		},
		(s) => {
			s.items[1].actions = [{ action: "ask_respond", proof: "answer" }];
		},
		(s) => {
			s.items[1].origin = "child";
		},
		(s) => {
			s.items[1].detail_complete = false;
		},
	]) {
		const data = liveSet();
		alter(data);
		await next(data);
		assert.deepEqual(hook.latest().requests.cards[1].actions, []);
	}
	await next(liveSet());
	const foreign = liveSet();
	foreign.session_id = "elsewhere";
	await next(foreign);
	assert.ok(hook.latest().requests.stale);
	await next(liveSet());
	version++;
	await next(liveSet());
	assert.deepEqual(hook.latest().requests.cards[0].actions, []);
});

test("a signed, special or personal gate never becomes an unsigned approval", () => {
	for (const patch of [
		{ person_only: true },
		{ request_id: "prv_special" },
		{ request_id: "unknown" },
		{ profile_proposal_ids: ["proposal"] },
	]) {
		const set = liveSet();
		Object.assign(set.items[0].gate, patch);
		assert.deepEqual(projectRequests(set).cards[0].actions, []);
	}
	const set = liveSet();
	set.items[0].actions = [
		{ action: "approve_once", proof: "none" },
		{ action: "deny", proof: "approve" },
	];
	set.capabilities.push("approve_once");
	assert.deepEqual(projectRequests(set).cards[0].actions, []);
});

test("a lapsed ask, partial set and missing requests are not recorded answers", () => {
	const set = liveSet();
	const item = set.items[1];
	item.state = item.ask.status = "timed_out";
	item.actions = [{ action: "ask_dismiss", proof: "none" }];
	set.items = [item];
	set.total = 1;
	set.pending_count = 0;
	set.asks_open = 0;
	const view = projectRequests(set);
	assert.deepEqual(view.cards[0].actions, ["ask_dismiss"]);
	assert.equal(cloudRequestHeading(view.cards[0], false), "Timed out");
	assert.equal(
		cloudRequestHeading(undefined, true),
		"Requests aren’t available right now.",
	);
	assert.equal(cloudRequestHeading(undefined, false), "Unavailable");
	assert.equal(
		cloudRequestHeading(
			{ ...view.cards[0], state: "denied", kind: "approval", ask: undefined },
			false,
		),
		"Denied",
	);
});

// Mirror IDs are the runtime's ask_id.question_index, never "any blocking
// question displayed alongside a queue". A missing family is a sparse update.
test("legacy asks, location and genuine blocking questions coexist and clear independently", () => {
	const [g, a] = liveSet().items;
	const pending = { ...g.gate, kind: "ask", request_id: "1234567890abcdef" };
	const mixed = legacyRequests({
		pending,
		pending_count: 1,
		asks: [a.ask],
		asks_open: 1,
		location_prompt: { request_id: "loc1" },
	});
	assert.deepEqual(
		mixed.cards.map((c) => c.kind),
		["blocking_ask", "ask", "typed"],
	);
	assert.ok(mixed.cards.every((c) => !c.actions.length));
	assert.equal(cloudRequestHeading(mixed.cards[2], false), "Location request");
	const sparse = legacyRequests({ asks_open: 0, location_prompt: null }, mixed);
	assert.deepEqual(
		sparse.cards.map((c) => c.kind),
		["blocking_ask"],
	);
	assert.equal(legacyRequests({ pending_count: 0 }, sparse).cards.length, 0);
	const mirror = legacyRequests({
		pending: { ...pending, request_id: "a-1234.0" },
		asks: [a.ask],
	});
	assert.deepEqual(
		mirror.cards.map((c) => c.kind),
		["ask"],
	);
	assert.equal(
		legacyRequests({ pending, asks: [] }).blocking.request_id,
		pending.request_id,
	);
});

// A forwarded event alone is insufficient: supported fixtures must also
// serve the local owner list. Individual tests override this read for races.
const emptyOwnerList = () => ({
	status: 200,
	body: { ...liveSet(), pending_count: 0, asks_open: 0, items: [], total: 0 },
});
const ownerReads = (read = emptyOwnerList) => {
	const fallback = window.api.desktop.request;
	window.api.desktop.request = async (req) =>
		req.op === "cloud_sessions.requests" ? read(req) : fallback(req);
};
const mountRequests = async (t, read = emptyOwnerList) => {
	installWindow(t);
	ownerReads(read);
	const store = useCanonicalSessionsStore;
	const saved = store.getState();
	store.setState({ cloudCatalogueOwner: "owner" });
	const hook = await mountHook(t);
	t.after(() => store.setState(saved));
	return {
		...hook,
		current: () => hook.latest().requests,
		pushFrame: (body) => hook.push(subscribers.at(-1), body),
	};
};

// The core rejects an owner list overtaken by a newer displayed revision.
// The stream may win in the daemon but arrive second in the renderer.
const staleOwner = { status: 409, body: { error: { code: "request_stale" } } };
for (const early of [true, false])
	for (const idle of [true, false])
		test(`owner 409 ${early ? "before" : "after"} ${idle ? "idle ask" : "approval and sibling"} recovers with one list`, async (t) => {
			const first = Promise.withResolvers();
			const next = Promise.withResolvers();
			let reads = 0;
			const { current, pushFrame } = await mountRequests(t, () =>
				++reads === 1 ? first.promise : next.promise,
			);
			const data = liveSet();
			if (idle) {
				data.items.shift();
				data.pending_count = 0;
				data.total = 1;
			}
			const push = (version) =>
				pushFrame({
					...JSON.parse(requestFrame(version, data)),
					projection: { streaming: !idle },
				});
			if (!early) await push(1);
			assert.equal(reads, 1);
			await act(async () => first.resolve(staleOwner));
			if (early) {
				assert.equal(reads, 1);
				await push(1);
			}
			assert.equal(reads, 2);
			assert.deepEqual([current().pending, current().open], [idle ? 0 : 1, 1]);
			await push(2);
			await act(async () => current().refresh());
			assert.equal(reads, 2);
			assert.ok(current().cards.every((c) => !c.actions.length));
			await act(async () => next.resolve(emptyOwnerList()));
			assert.equal(current().localApi, "supported");
			assert.deepEqual(
				current().cards.map((c) => c.id),
				data.items.map((i) => i.id),
			);
			assert.ok(current().cards.at(-1).actions.includes("ask_respond"));
			if (!idle) assert.deepEqual(current().cards[0].actions, ["deny"]);
			await push(3);
			assert.equal(reads, 2);
		});

test("repeated discovery failure stays checkable without polling or replay", async (t) => {
	let reads = 0;
	const { current, pushFrame } = await mountRequests(t, () =>
		++reads === 1 ? staleOwner : { status: 503 },
	);
	for (let i = 1; i <= 5; i++) await pushFrame(requestFrame(i));
	assert.equal(reads, 2);
	assert.ok(current().stale);
	assert.deepEqual(
		current().cards.map((c) => c.actions),
		[[], []],
	);
	const calls = [];
	window.api.desktop.request = async (req) => {
		calls.push(req.op);
		return calls.length === 1 ? staleOwner : { status: 200, body: liveSet() };
	};
	await act(async () => current().refresh());
	await pushFrame(requestFrame(6));
	assert.ok(current().stale);
	assert.deepEqual(calls, ["cloud_sessions.requests"]);
	await act(async () => current().refresh());
	assert.deepEqual(calls, [
		"cloud_sessions.requests",
		"cloud_sessions.requests",
	]);
	assert.deepEqual(current().cards[0].actions, ["deny"]);
	assert.ok(!current().stale);
});

for (const status of [404, 405, 422, 501])
	test(`local ${status} vetoes a live relay before and after negotiation`, async (t) => {
		const pending = Promise.withResolvers();
		const { current, pushFrame } = await mountRequests(
			t,
			() => pending.promise,
		);
		await pushFrame(requestFrame(1));
		const prior = current();
		assert.equal(prior.localApi, "unknown");
		assert.ok(prior.cards.every((c) => !c.actions.length));
		assert.deepEqual([prior.pending, prior.open], [1, 1]);
		const calls = [];
		window.api.desktop.request = async (req) => {
			calls.push(req.op);
			return req.op === "cloud_sessions.requests"
				? { status: 200, body: liveSet() }
				: { status: 409 };
		};
		const deny = { action: "deny", input: {} };
		await act(async () => prior.send(prior.cards[0], deny));
		await act(async () =>
			pending.resolve({
				status,
				body: { error: { code: "request_unsupported" } },
			}),
		);
		await pushFrame(requestFrame(2));
		assert.equal(current().localApi, "unsupported");
		assert.ok(current().cards.every((c) => !c.actions.length));
		const blocked = current().cards[0];
		await act(async () => current().send(blocked, deny));
		assert.deepEqual(calls, []);
		await act(async () => current().refresh());
		assert.deepEqual(current().cards[0].actions, ["deny"]);
		await act(async () => prior.send(prior.cards[0], deny));
		await act(async () => current().send(blocked, deny));
		assert.deepEqual(calls, ["cloud_sessions.requests"]);
		await act(async () => current().send(current().cards[0], deny));
		assert.deepEqual(calls, [
			"cloud_sessions.requests",
			"cloud_sessions.request_answer",
			"cloud_sessions.requests",
		]);
	});

for (const early of [true, false])
	test(`local capabilities bound a live relay ${early ? "before" : "after"} the owner read`, async (t) => {
		const read = Promise.withResolvers();
		const { current, pushFrame } = await mountRequests(t, () => read.promise);
		const limited = { ...liveSet(), capabilities: ["read", "deny"] };
		if (early) await pushFrame(requestFrame(1));
		await act(async () => read.resolve({ status: 200, body: limited }));
		if (!early) await pushFrame(requestFrame(1));
		assert.deepEqual(
			current().cards.map((c) => c.actions),
			[["deny"], []],
		);
		const previous = current();
		let posts = 0;
		window.api.desktop.request = async (req) => {
			if (req.op !== "cloud_sessions.requests") posts++;
			return {
				status: 200,
				body: { ...limited, availability: "legacy", capabilities: ["read"] },
			};
		};
		await act(async () => current().refresh());
		await pushFrame(requestFrame(2));
		assert.deepEqual(
			current().cards.map((c) => c.actions),
			[[], []],
		);
		for (const view of [previous, current()])
			await act(async () =>
				view.send(view.cards[0], { action: "deny", input: {} }),
			);
		assert.equal(posts, 0);
	});

test("wrong owner page, malformed list and stale login never unlock a relayed offer", async (t) => {
	const { current, pushFrame } = await mountRequests(t, () => ({
		status: 200,
		body: { ...liveSet(), session_id: "other" },
	}));
	await pushFrame(requestFrame(1));
	assert.ok(current().cards.every((c) => !c.actions.length));
	ownerReads(() => ({ status: 200, body: { ...liveSet(), total: 50 } }));
	await act(async () => current().refresh());
	await pushFrame(requestFrame(2));
	assert.ok(current().cards.every((c) => !c.actions.length));
	// Switching logins opens a distinct channel with its own list request.
	// Resolve the departing account first, never the new account's read.
	const read = Promise.withResolvers();
	const replacement = Promise.withResolvers();
	const owners = [];
	ownerReads(() => {
		const owner = useCanonicalSessionsStore.getState().cloudCatalogueOwner;
		owners.push(owner);
		return owner === "new-owner" ? replacement.promise : read.promise;
	});
	let refresh;
	await act(async () => {
		refresh = current().refresh();
	});
	await pushFrame(requestFrame(3));
	await act(async () =>
		useCanonicalSessionsStore.setState({ cloudCatalogueOwner: "new-owner" }),
	);
	assert.equal(owners.length, 2);
	assert.notEqual(owners[0], owners[1]);
	await pushFrame(requestFrame(1));
	await act(async () => {
		read.resolve({ status: 200, body: liveSet() });
		await refresh;
	});
	assert.equal(current().localApi, "unknown");
	assert.equal(current().cards.length, 2);
	assert.ok(current().cards.every((c) => !c.actions.length));
	await act(async () => replacement.resolve(emptyOwnerList()));
	assert.deepEqual(current().cards[0].actions, ["deny"]);
});

test("a nested runner offer is not a public grant, even with a complete shape on a 404 BFF", async (t) => {
	const { current, pushFrame } = await mountRequests(t, () => ({
		status: 404,
	}));
	const { requests_v1, ...body } = JSON.parse(requestFrame(1));
	body.projection.requests_v1 = requests_v1;
	await pushFrame(body);
	assert.equal(current().cards.length, 1);
	assert.deepEqual(current().cards[0].actions, []);
	let posts = 0;
	window.api.desktop.request = async () => {
		posts++;
		return { status: 404 };
	};
	await current().send(current().cards[0], { action: "deny", input: {} });
	assert.equal(posts, 0);
});

test("SSE prefix survives cursor failure; partial counts keep sidebar attention without reviving retired controls", async (t) => {
	const { current, pushFrame, latest } = await mountRequests(t);
	const set = liveSet();
	const first = {
		...set,
		complete: false,
		items: set.items.slice(0, 1),
		next_cursor: "next",
	};
	const reads = [];
	window.api.desktop.request = async (req) => {
		reads.push(req);
		return { status: 503 };
	};
	// Session metadata, not a request, creates the independently polled sidebar row.
	await pushFrame({
		...JSON.parse(requestFrame(1, first)),
		session: SUMMARY("running"),
	});
	assert.equal(reads[0].cursor, "next");
	assert.equal(current().blocking.title, "bash");
	assert.deepEqual(current().cards[0].actions, []);
	assert.equal(
		useCanonicalSessionsStore.getState().sessions[0].status.code,
		"approval",
	);
	const unavailable = {
		...set,
		availability: "unavailable",
		complete: false,
		total: null,
		items: [],
		pending_count: null,
		asks_open: null,
	};
	await pushFrame(requestFrame(2, unavailable));
	assert.equal(current().pending, 1);
	assert.equal(current().blocking.title, "bash");
	assert.ok(!latest().handle.transcript.records.some((r) => r.kind === "tool"));
	await pushFrame(requestFrame(3, { ...unavailable, generation: 4 }));
	assert.equal(current().cards.length, 0);
	assert.equal(
		current().pending,
		1,
		"new-generation projection still reports a wait, even before the first readable owner page",
	);
	await pushFrame(requestFrame(4, set));
	assert.equal(current().generation, 4);
	assert.equal(current().cards.length, 0);
	await pushFrame(requestFrame(5, { ...set, generation: 4 }));
	assert.deepEqual(current().cards[0].actions, ["deny"]);
	await pushFrame(requestFrame(6, set));
	assert.equal(current().stale, true);
	assert.deepEqual(current().cards[0].actions, []);
});

test("a downgraded reconnect after a full read uses fresh legacy facts, including on a gap", async (t) => {
	const { current, pushFrame } = await mountRequests(t);
	await pushFrame(requestFrame(1));
	assert.deepEqual(current().cards[0].actions, ["deny"]);
	ownerReads(() => ({ status: 404 }));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await act(async () => subscribers[0].cb({ kind: "end" }));
	await act(async () => t.mock.timers.tick(2000));
	const pending = {
		...liveSet().items[0].gate,
		kind: "ask",
		title: "Pick a size",
	};
	await pushFrame(
		frame("owner", 4, {
			type: "projection",
			projection: { pending, pending_count: 1, asks_open: 0 },
		}),
	);
	assert.equal(current().cards.length, 1);
	assert.equal(current().blocking.title, "Pick a size");
	assert.deepEqual(current().cards[0].actions, []);
});

for (const terminal of ["running", "hibernated"])
	test(`interrupt fences a reviewed gate before ${terminal} acknowledgement and never fabricates a result`, async (t) => {
		const { current, latest, pushFrame } = await mountRequests(t);
		await pushFrame(requestFrame(1));
		const stop = Promise.withResolvers();
		const writes = [];
		window.api.desktop.request = async (req) => {
			if (req.op === "cloud_sessions.requests")
				return { status: 200, body: liveSet() };
			writes.push(req.op);
			return stop.promise;
		};
		const old = current();
		await act(async () => latest().onStop());
		assert.deepEqual(current().cards[0].actions, []);
		await act(async () =>
			stop.resolve({ status: 200, body: { status: terminal } }),
		);
		await old.send(old.cards[0], { action: "deny", input: {} });
		assert.deepEqual(current().cards[0].actions, []);
		assert.deepEqual(writes, ["cloud_sessions.stop"]);
		if (terminal === "running") {
			const next = liveSet();
			next.items[0].binding = "fresh";
			await pushFrame(requestFrame(2, next));
			assert.deepEqual(current().cards[0].actions, ["deny"]);
		}
		await pushFrame(
			frame("owner", 3, {
				type: "projection",
				session: SUMMARY(terminal),
				projection: { streaming: false },
			}),
		);
		assert.ok(
			!latest().handle.transcript.records.some((r) => r.kind === "tool"),
		);
	});

test("a denial plus a sibling, repeated start, and sparse idle never count as execution; real tool results survive", async (t) => {
	const { current, latest, pushFrame } = await mountRequests(t);
	const data = liveSet();
	const [gate, ask] = data.items;
	await pushFrame(requestFrame(1));
	Object.assign(data, {
		total: 1,
		items: [ask],
		pending_count: 0,
		set_revision: "s31",
	});
	window.api.desktop.request = async (req) => ({
		status: 200,
		body:
			req.op === "cloud_sessions.requests"
				? data
				: {
						id: gate.id,
						action: "deny",
						attempt_id: req.body.attempt_id,
						status: "settled",
						state: "denied",
						revision: "g5",
					},
	});
	await act(async () =>
		current().send(current().cards[0], { action: "deny", input: {} }),
	);
	assert.ok(current().denied);
	const tools = () =>
		latest().handle.transcript.records.filter((r) => r.kind === "tool");
	assert.equal(tools().length, 0);
	const repeat = JSON.parse(requestFrame(2, data));
	repeat.projection.pending = null;
	repeat.projection.pending_count = 0;
	repeat.projection.transcript.push({
		kind: "tool",
		tool_name: "read",
		id: "other",
		tool_call_id: "other",
		tool_state: "done",
		text: "read result",
	});
	await pushFrame(repeat);
	assert.equal(tools().length, 1);
	await pushFrame(
		frame("owner", 3, { type: "projection", projection: { streaming: false } }),
	);
	assert.equal(tools().length, 1);
	await pushFrame(
		frame("owner", 4, {
			type: "projection",
			projection: {
				streaming: false,
				transcript: [
					{
						...repeat.projection.transcript[0],
						tool_state: "done",
						text: "actual output",
					},
				],
			},
		}),
	);
	assert.equal(tools().length, 2);
});

test("a broken POST reconciles only the exact attempt on reconnect and Check again, even on an empty list", async (t) => {
	const { current, pushFrame } = await mountRequests(t);
	await pushFrame(requestFrame(1));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const [gate] = liveSet().items;
	const delayed = Promise.withResolvers();
	const writes = [];
	const queries = [];
	window.api.desktop.request = async (req) => {
		if (req.op === "cloud_sessions.request_answer") {
			writes.push(req);
			return delayed.promise;
		}
		if (req.op === "cloud_sessions.request_detail") {
			queries.push(req);
			const attempt_id =
				queries.length === 1 ? crypto.randomUUID() : req.attemptId;
			const item = { ...gate, state: "denied", revision: "g5", actions: [] };
			return {
				status: 200,
				body: {
					...liveSet(),
					item,
					receipt: {
						id: item.id,
						action: "deny",
						attempt_id,
						revision: item.revision,
						status: "settled",
						state: item.state,
					},
				},
			};
		}
		if (req.op === "cloud_sessions.requests")
			return {
				status: 200,
				body: {
					...liveSet(),
					total: 0,
					pending_count: 0,
					asks_open: 0,
					items: [],
				},
			};
		return { status: 404, body: {} };
	};
	let posted;
	await act(async () => {
		posted = current().send(current().cards[0], { action: "deny", input: {} });
	});
	await act(async () => subscribers[0].cb({ kind: "end" }));
	assert.equal(current().result, "unconfirmed");
	assert.equal(current().connected, false);
	await act(async () => {
		delayed.resolve({ status: 409, body: {} });
		await posted;
	});
	await act(async () => t.mock.timers.tick(2000));
	assert.equal(
		current().result,
		"unconfirmed",
		"different attempt not credited",
	);
	assert.ok(current().connected);
	assert.equal(current().cards.length, 0);
	assert.equal(queries.length, 1);
	await act(async () => current().refresh());
	assert.equal(current().result, "recorded");
	assert.ok(current().denied);
	assert.equal(writes.length, 1);
	assert.equal(queries.length, 2);
	for (const query of queries)
		assert.deepEqual(query, {
			op: "cloud_sessions.request_detail",
			sessionId: BARE,
			id: gate.id,
			attemptId: writes[0].body.attempt_id,
		});
});

// Every writable family consumes the reviewed version. Closing the notice
// must not re-open it, even if the next read echoes that exact old version.
for (const [action, state, input] of [
	["deny", "denied", {}],
	["ask_answer", "answered", { question_index: 0, value: "Table" }],
	["ask_dismiss", "dismissed", { reason: "moot" }],
	["ask_decline", "declined", {}],
	["ask_respond", "answered", { answers: { format: ["List"] } }],
	["ask_revise", "answered", { answers: { format: ["List"] } }],
])
	test(`${action}: settlement retires only its wait across 503, partial, Close and stale echo`, async (t) => {
		const { current, pushFrame, latest } = await mountRequests(t);
		const [gate, ask] = liveSet().items;
		const blocking = action === "deny" || action === "ask_answer";
		const queued = !blocking && action !== "ask_dismiss";
		if (action === "ask_answer") {
			gate.kind = "blocking_ask";
			gate.gate.kind = "ask";
			gate.detail_complete = true;
			gate.actions = [{ action, proof: "none" }];
		}
		if (action === "ask_revise") {
			ask.state = ask.ask.status = "answered";
			ask.ask.answers = { format: ["Table"] };
			ask.actions = [{ action, proof: "none" }];
		}
		const item = blocking ? gate : ask;
		const initial = {
			...liveSet(),
			items: [item],
			total: 1,
			pending_count: Number(blocking),
			asks_open: Number(item.state === "open"),
		};
		await pushFrame(requestFrame(1, initial));
		const old = current().cards[0];
		let writes = 0;
		window.api.desktop.request = async (req) => {
			if (req.op === "cloud_sessions.requests") return { status: 503 };
			writes++;
			return {
				status: 200,
				body: {
					action,
					state,
					status: "settled",
					revision: "resolved",
					id: item.id,
					attempt_id: req.body.attempt_id,
					...(queued
						? {
								delivered: true,
								answer_proof: {
									counted: false,
									surface: "remote",
									reason: "unsigned",
								},
							}
						: {}),
				},
			};
		};
		const decision = { action, input };
		await act(async () => current().send(old, decision));
		const retired = () => {
			const view = current();
			assert.equal(view.blocking, null);
			assert.equal(view.pending + view.open, 0);
			assert.equal(view.cards.length, queued ? 1 : 0);
			if (queued) {
				const [card] = view.cards;
				assert.equal(card.state, state);
				assert.equal(card.ask.delivered, true);
				assert.equal(card.ask.answers, undefined);
				assert.equal(card.binding, undefined);
				assert.deepEqual(card.actions, []);
			}
			if (blocking)
				assert.ok(
					!latest().handle.transcript.records.some((r) => r.kind === "tool"),
				);
		};
		assert.equal(current().result, queued ? "delivered" : "recorded");
		assert.equal(current().denied, action === "deny");
		assert.ok(current().stale);
		retired();
		const partial = {
			...initial,
			complete: false,
			availability: "unavailable",
			items: [],
			total: null,
			pending_count: null,
			asks_open: null,
		};
		const empty = JSON.parse(requestFrame(2, partial));
		empty.projection = blocking
			? { streaming: true, pending: gate.gate, pending_count: 1 }
			: { streaming: true };
		await pushFrame(empty);
		retired();
		await act(async () => current().clearResult());
		assert.equal(current().result, null);
		retired();
		await pushFrame(requestFrame(3, initial));
		retired();
		await act(async () => current().send(old, decision));
		assert.equal(writes, 1);
		await pushFrame(requestFrame(4, { ...initial, generation: 4 }));
		assert.ok(current().cards[0].actions.includes(action));
	});

for (const order of [
	"stream before POST",
	"exact detail",
	"stream during detail",
])
	test(`${order}: current delivered observation outranks historical pending receipt`, async (t) => {
		const { current, pushFrame } = await mountRequests(t);
		const data = liveSet();
		const [gate, ask] = data.items;
		const observed = {
			...ask,
			revision: "current",
			state: "answered",
			ask: { ...ask.ask, status: "answered", delivered: true },
			actions: [],
		};
		const pending = {
			...observed,
			revision: "historical",
			ask: { ...observed.ask, delivered: false },
			actions: [{ action: "ask_revise", proof: "none" }],
		};
		await pushFrame(requestFrame(1, data));
		const old = current().cards[1];
		const reply = Promise.withResolvers();
		let receipt;
		const ops = [];
		window.api.desktop.request = async (req) => {
			ops.push(req.op);
			if (req.op === "cloud_sessions.requests") return { status: 503 };
			if (req.op === "cloud_sessions.request_answer") {
				receipt = {
					id: ask.id,
					attempt_id: req.body.attempt_id,
					action: "ask_respond",
					state: "answered",
					status: "settled",
					revision: pending.revision,
					delivered: false,
					answer_proof: {
						counted: false,
						surface: "remote",
						reason: "unsigned",
					},
				};
				return order === "stream before POST" ? reply.promise : { status: 504 };
			}
			assert.equal(req.attemptId, receipt.attempt_id);
			return reply.promise;
		};
		const decision = {
			action: "ask_respond",
			input: { answers: { format: ["List"] } },
		};
		let sent;
		await act(async () => {
			sent = current().send(old, decision);
		});
		if (order !== "exact detail")
			await pushFrame(
				requestFrame(2, {
					...data,
					items: [gate, observed],
					asks_open: 0,
					set_revision: "next",
				}),
			);
		await act(async () => {
			reply.resolve({
				status: 200,
				body:
					order === "stream before POST"
						? receipt
						: {
								...data,
								receipt,
								item: order === "exact detail" ? observed : pending,
							},
			});
			await sent;
		});
		assert.equal(current().result, null);
		assert.equal(current().open, 0);
		assert.equal(current().pending, 1);
		assert.equal(current().blocking.request_id, gate.gate.request_id);
		assert.ok(current().stale);
		assert.ok(current().cards.every((c) => !c.actions.length));
		const card = current().cards.find((c) => c.id === ask.id);
		assert.equal(card.revision, observed.revision);
		assert.equal(card.ask.delivered, true);
		assert.equal(card.binding, undefined);
		// A lagging echo of the historical receipt is not a fresh grant.
		// The detail-only case has not received a second stream frame yet.
		await pushFrame(
			requestFrame(order === "exact detail" ? 2 : 3, {
				...data,
				items: [gate, pending],
				asks_open: 0,
				set_revision: "lagging",
			}),
		);
		const latest = current().cards.find((c) => c.id === ask.id);
		assert.equal(latest.revision, observed.revision);
		assert.equal(latest.ask.delivered, true);
		assert.deepEqual(latest.actions, []);
		assert.ok(
			current().stale && current().cards.every((c) => !c.actions.length),
		);
		await act(async () => current().send(old, decision));
		assert.deepEqual(ops, [
			"cloud_sessions.request_answer",
			...(order === "stream before POST"
				? []
				: ["cloud_sessions.request_detail"]),
			"cloud_sessions.requests",
		]);
	});

test("a settled revision outranks the retained answer on 503, but not a fresh matching item", async (t) => {
	const { current, pushFrame } = await mountRequests(t);
	const data = liveSet();
	const ask = data.items[1];
	ask.state = ask.ask.status = "answered";
	ask.ask.answers = { format: ["Table"] };
	ask.actions = [{ action: "ask_revise", proof: "none" }];
	data.asks_open = 0;
	await pushFrame(requestFrame(1, data));
	const old = current().cards[1];
	let writes = 0;
	window.api.desktop.request = async (req) => {
		if (req.op === "cloud_sessions.requests") return { status: 503 };
		writes++;
		return {
			status: 200,
			body: {
				id: ask.id,
				attempt_id: req.body.attempt_id,
				action: "ask_revise",
				status: "settled",
				state: "answered",
				revision: "q3",
				delivered: true,
				answer_proof: { counted: false, surface: "remote", reason: "unsigned" },
			},
		};
	};
	const decision = {
		action: "ask_revise",
		input: { answers: { format: ["List"] } },
	};
	await act(async () => current().send(old, decision));
	const retained = current().cards[1];
	assert.ok(current().stale);
	assert.equal(current().result, "delivered");
	assert.equal(retained.ask.delivered, true);
	assert.equal(retained.ask.answers, undefined);
	assert.equal(retained.binding, undefined);
	assert.deepEqual(retained.actions, []);
	await act(async () => current().send(old, decision));
	await act(async () => current().send(retained, decision));
	await pushFrame(
		requestFrame(2, { ...data, complete: false, items: [data.items[0]] }),
	);
	assert.equal(current().result, "delivered");
	assert.equal(current().cards[1].ask.delivered, true);
	ask.revision = "q4";
	await pushFrame(requestFrame(3, { ...data, set_revision: "s32" }));
	assert.equal(current().result, null);
	assert.equal(current().cards[1].ask.delivered, false);
	assert.deepEqual(current().cards[1].actions, ["ask_revise"]);
	assert.equal(writes, 1);
});

test("settled denial survives omitted rows across pages and unavailable reads, not a new generation", async (t) => {
	const { current, pushFrame } = await mountRequests(t);
	const data = liveSet();
	const [gate, ask] = data.items;
	const sibling = {
		...gate,
		id: "r_other",
		revision: "g7",
		binding: "b_other",
	};
	await pushFrame(
		requestFrame(1, {
			...data,
			items: [gate, sibling, ask],
			pending_count: 2,
			total: 3,
		}),
	);
	const cursors = [];
	let writes = 0;
	window.api.desktop.request = async (req) => {
		if (req.op === "cloud_sessions.requests") {
			cursors.push(req.cursor);
			return {
				status: 200,
				body: {
					...data,
					set_revision: "s31",
					...(req.cursor
						? { items: [ask] }
						: { items: [sibling], complete: false, next_cursor: "rest" }),
				},
			};
		}
		writes++;
		return {
			status: 200,
			body: {
				id: gate.id,
				attempt_id: req.body.attempt_id,
				action: "deny",
				status: "settled",
				state: "denied",
				revision: "g5",
			},
		};
	};
	await act(async () =>
		current().send(current().cards[0], { action: "deny", input: {} }),
	);
	assert.deepEqual(cursors, [undefined, "rest"]);
	assert.equal(current().resultId, gate.id);
	assert.ok(current().denied);
	assert.deepEqual(
		current().cards.map((c) => c.id),
		[sibling.id, ask.id],
	);
	assert.deepEqual(current().cards[0].actions, ["deny"]);
	const missing = {
		...data,
		availability: "unavailable",
		complete: false,
		items: [],
		pending_count: null,
		asks_open: null,
		total: null,
	};
	await pushFrame(requestFrame(2, missing));
	assert.ok(current().stale && current().denied);
	assert.ok(current().cards.every((c) => !c.actions.length));
	await pushFrame(requestFrame(3, { ...missing, generation: 4 }));
	assert.equal(current().result, null);
	assert.equal(current().denied, false);
	assert.equal(writes, 1);
});

for (const action of ["ask_respond", "ask_decline"])
	test(`${action}: exact receipt yields to delivered state and never follows a new request`, async (t) => {
		const { current, pushFrame } = await mountRequests(t);
		const data = liveSet();
		const ask = data.items[1];
		await pushFrame(requestFrame(1, data));
		let writes = 0;
		window.api.desktop.request = async (req) => {
			if (req.op === "cloud_sessions.requests")
				return { status: 200, body: data };
			writes++;
			ask.state = ask.ask.status =
				action === "ask_decline" ? "declined" : "answered";
			ask.actions = [];
			ask.revision = "q3";
			data.asks_open = 0;
			data.set_revision = "s31";
			return {
				status: 200,
				body: {
					id: ask.id,
					action,
					attempt_id: req.body.attempt_id,
					status: "settled",
					revision: ask.revision,
					state: ask.state,
					delivered: false,
					answer_proof: {
						counted: false,
						surface: "remote",
						reason: "unsigned",
					},
				},
			};
		};
		const input =
			action === "ask_decline" ? {} : { answers: { format: ["Table"] } };
		await act(async () =>
			current().send(current().cards[1], { action, input }),
		);
		assert.equal(current().result, "pending_delivery");
		assert.equal(current().resultId, ask.id);
		ask.revision = "q5";
		ask.ask.delivered = true;
		data.set_revision = "s32";
		await pushFrame(requestFrame(2, data));
		assert.equal(current().result, null);
		assert.equal(current().cards[1].ask.delivered, true);
		assert.equal(
			cloudRequestHeading(current().cards[1], false),
			action === "ask_decline" ? "Declined" : "Answered",
		);
		await pushFrame(
			requestFrame(3, {
				...data,
				set_revision: "s33",
				items: [{ ...liveSet().items[1], id: "r_fresh" }],
				total: 1,
				pending_count: 0,
				asks_open: 1,
			}),
		);
		assert.equal(current().resultId, null);
		assert.equal(writes, 1);
	});

test("the predicate acts only on a non-running → running transition", () => {
	assert.equal(cloudStreamNeedsRunnerReattach("provisioning", "running"), true);
	assert.equal(cloudStreamNeedsRunnerReattach("hibernated", "running"), true);
	assert.equal(cloudStreamNeedsRunnerReattach("reclaiming", "running"), true);
	// Opened while already running: no transition, so no loop.
	assert.equal(cloudStreamNeedsRunnerReattach(null, "running"), false);
	assert.equal(cloudStreamNeedsRunnerReattach("running", "running"), false);
	assert.equal(
		cloudStreamNeedsRunnerReattach("provisioning", "provisioning"),
		false,
	);
	assert.equal(cloudStreamNeedsRunnerReattach("running", "hibernating"), false);
	assert.equal(cloudStreamNeedsRunnerReattach("running", null), false);
});

test("a Cloud stream status without proof cannot replay a snapshot over a newer list clock", async (t) => {
	installWindow(t);
	const store = useCanonicalSessionsStore;
	const saved = store.getState();
	store.setState({ cloudCatalogueOwner: "owner" });
	const hook = await mountHook(t);
	t.after(() => store.setState(saved));
	const [channel] = subscribers;
	const clock = () => store.getState().sessionsById[SESSION].updated_at;
	const at = (seconds) => new Date(seconds * 1000).toISOString();
	const born = 1_700_000_000;
	const raw = {
		...SUMMARY("running"),
		created_at: born,
		last_activity_at: born + 86400,
	};
	await hook.push(
		channel,
		frame("epoch", 1, {
			type: "snapshot",
			session: { ...raw, conversation_activity_at: at(born + 60) },
			turn_running: false,
			messages_tail: [],
		}),
	);
	assert.equal(clock(), born + 60);
	const live = store.getState().cloudSummaries[SESSION];
	await act(async () =>
		store
			.getState()
			.settleCloudCatalogue([
				{ ...live, updatedAt: born + 180, activityFallback: false },
			]),
	);
	await hook.push(channel, statusFrame("epoch", 2, "running"));
	assert.equal(clock(), born + 180);
	await hook.push(
		channel,
		frame("epoch", 3, {
			type: "session_status",
			session: { ...raw, conversation_activity_at: at(born + 90) },
			turn_running: false,
		}),
	);
	assert.equal(clock(), born + 90);
});

test("only service summaries for this session can correct a confirmed clock, including across busy edges", async (t) => {
	installWindow(t);
	const store = useCanonicalSessionsStore;
	const saved = store.getState();
	resetCloudAccess("owner", true, "account");
	const hook = await mountHook(t);
	t.after(() => {
		discardPendingSends(SESSION);
		store.setState(saved, true);
	});
	const push = (body) => hook.push(subscribers[0], body);
	const clock = () => store.getState().sessionsById[SESSION].updated_at;
	const at = 1_700_000_000;
	const proof = (seconds) => ({
		conversation_activity_at: new Date(seconds * 1000).toISOString(),
	});
	await push(snapshot("e1", 1, "running"));
	const request = window.api.desktop.request;
	window.api.desktop.request = async (req) => {
		if (req.op === "cloud_sessions.steer")
			return { status: 202, body: { accepted: true } };
		if (req.op === "sessions.list")
			return {
				status: 200,
				body: {
					sessions: [
						{
							id: SESSION,
							locality: "cloud",
							name: "Cloud task",
							created_at: at,
							mtime: at + 86400,
							...proof(at + 90),
						},
					],
				},
			};
		return request(req);
	};
	await act(async () => {
		assert.equal(
			await admitChatDraft(
				`send:${SESSION}`,
				{
					text: "confirmed",
					attachments: [],
					images: [],
					mode: "prompt",
					cwd: "/workspace",
				},
				SESSION,
			),
			SESSION,
		);
	});
	const confirmed = clock();
	assert.ok(confirmed > at + 90);
	const savedTime = () => store.getState().cloudPrompts.get(SESSION);
	assert.equal(savedTime(), confirmed);
	await push(
		runner(2, false, [], { session: { session_id: BARE, ...proof(at + 30) } }),
	);
	await push(
		frame("e1", 3, {
			type: "session_status",
			session_id: "other",
			session: { ...SUMMARY("running"), ...proof(at + 40) },
		}),
	);
	await push(
		frame("e1", 4, {
			type: "session_status",
			session_id: BARE,
			session: {
				...SUMMARY("running"),
				session_id: "other",
				...proof(at + 50),
			},
		}),
	);
	assert.equal(clock(), confirmed);
	assert.equal(savedTime(), confirmed);
	await push(
		frame("e1", 5, {
			type: "session_status",
			session_id: BARE,
			session: { ...SUMMARY("running"), ...proof(at + 60) },
		}),
	);
	assert.equal(clock(), at + 60);
	assert.equal(savedTime(), undefined);
	await act(async () => {
		await store.getState().fetchSessions();
	});
	assert.equal(clock(), at + 90);
	assert.equal(store.getState().cloudSummaries[SESSION].updatedAt, at + 90);
	await push(runner(6, true, []));
	await push(runner(7, false, []));
	assert.equal(clock(), at + 90);
});

test("changing Cloud authority retires the old stream and its catalogue writes", async (t) => {
	installWindow(t);
	const original = useCanonicalSessionsStore.getState();
	useCanonicalSessionsStore.setState({ cloudCatalogueOwner: "a" });
	const hook = await mountHook(t);
	t.after(() => useCanonicalSessionsStore.setState(original));
	const [old] = subscribers;
	await hook.push(old, statusFrame("e1", 1, "provisioning"));
	assert.ok(useCanonicalSessionsStore.getState().cloudSummaries[SESSION]);
	await act(async () => {
		useCanonicalSessionsStore.setState({ cloudCatalogueOwner: null });
		useCanonicalSessionsStore
			.getState()
			.settleCloudCatalogue([], { capacityEnabled: false });
	});
	assert.equal(old.disposed, 1);
	await hook.push(old, statusFrame("e1", 2, "running"));
	assert.deepEqual(useCanonicalSessionsStore.getState().cloudSummaries, {});
	assert.equal(subscribers.length, 1);
	assert.equal(hook.latest().turnRunning, false);
});

test("same-owner denial and regrant cannot restore the old transcript or busy prompt", async (t) => {
	installWindow(t);
	const original = useCanonicalSessionsStore.getState();
	useCanonicalSessionsStore.setState({
		cloudCatalogueOwner: "a",
		activeSessionId: SESSION,
	});
	const hook = await mountHook(t);
	t.after(() => useCanonicalSessionsStore.setState(original));
	const [old] = subscribers;
	const message = {
		id: "m",
		role: "user",
		text: "PRIVATE",
		created_at: 1700000000,
	};
	await hook.push(old, snapshot("e", 1, "running", [message]));
	assert.ok(hook.latest().handle.transcript.records.length);
	window.api.desktop.request = async () => ({ status: 403, body: {} });
	await act(async () => {
		resetCloudAccess("a", false);
		useCanonicalSessionsStore
			.getState()
			.settleCloudCatalogue([], { capacityEnabled: true, complete: true });
	});
	await hook.settle();
	await hook.push(old, snapshot("e", 2, "running", [message]));
	assert.equal(hook.latest().handle.transcript.records.length, 0);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(useCanonicalSessionsStore.getState().activeSessionId, null);
	assert.deepEqual(useCanonicalSessionsStore.getState().cloudSummaries, {});
});

test("a stream opened while provisioning re-attaches once the status flips to running", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	await hook.settle();
	assert.equal(subscribers.length, 1, "one stream opened on mount");
	assert.equal(subscribers[0].args.sessionId, SESSION);

	// Provisioning connection: snapshot + status frames only (P3 attaches no runner).
	await hook.push(subscribers[0], snapshot("e1", 1, "provisioning"));
	await hook.push(subscribers[0], statusFrame("e1", 2, "provisioning"));
	assert.equal(subscribers.length, 1, "provisioning frames never re-open");
	assert.equal(hook.latest().handle.status, "live");

	// The 1 s status poller reports the transition.
	await hook.push(subscribers[0], statusFrame("e1", 3, "running"));
	assert.equal(subscribers[0].disposed, 1, "old provisioning stream is closed");
	assert.equal(subscribers.length, 2, "a fresh stream re-attaches the runner");
	assert.equal(subscribers[1].args.sessionId, SESSION);
	assert.ok(
		historyRequests.length >= 2,
		"the re-attach forces a tail history read",
	);

	// New connection: fresh snapshot epoch, then live projections.
	const message = {
		id: "m1",
		role: "assistant",
		text: "STREAMED_LIVE_TOKEN",
		created_at: 1700000000,
	};
	await hook.push(subscribers[1], snapshot("e2", 1, "running", [message]));
	const afterSnapshot = hook.latest().handle.transcript.records.length;

	// Re-delivering the same message in a projection must not duplicate it.
	await hook.push(subscribers[1], projection("e2", 2, [message]));
	assert.equal(
		hook.latest().handle.transcript.records.length,
		afterSnapshot,
		"same message id delivered twice stays one row",
	);
	assert.ok(afterSnapshot >= 1, "the streamed message reached the transcript");

	// A late frame from the old epoch is stale, never another re-attach.
	await hook.push(subscribers[1], statusFrame("e1", 4, "running"));
	assert.equal(subscribers.length, 2, "no re-attach loop after the flip");
	assert.equal(subscribers[1].disposed, 0);
});

test("a stream opened while already running does not re-open on its own snapshot", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	await hook.settle();
	assert.equal(subscribers.length, 1);

	await hook.push(subscribers[0], snapshot("e1", 1, "running"));
	await hook.push(subscribers[0], statusFrame("e1", 2, "running"));
	await hook.push(
		subscribers[0],
		projection("e1", 3, [
			{ id: "m2", role: "assistant", text: "hello", created_at: 1700000000 },
		]),
	);
	assert.equal(subscribers.length, 1, "a running-opened stream stays put");
	assert.equal(subscribers[0].disposed, 0);
	assert.ok(hook.latest().handle.transcript.records.length >= 1);
});

test("the raw P4/P3 relay bytes (missing event:) drive the same re-attach", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	await hook.settle();
	// Native path delivers JSON data only; epoch/type ride inside the body.
	await hook.pushRaw(subscribers[0], snapshot("e1", 1, "provisioning"));
	await hook.pushRaw(subscribers[0], statusFrame("e1", 2, "running"));
	assert.equal(subscribers.length, 2, "re-attached from body-only frames");
	assert.equal(subscribers[0].disposed, 1);
});

// Actual P3 proxy shape. The runner speaks SessionProjection (kind, not
// role), and P3 repeats its transcript under both aliases.
const runner = (version, streaming, transcript, extra = {}) =>
	frame("e1", version, {
		type: "projection",
		session_id: BARE,
		projection: { streaming, transcript, context_tokens: 4321, ...extra },
		messages: transcript,
		messages_tail: transcript,
	});

test("cloud uses the runner streaming edge, live row kinds, grouped tools and usage, ignoring stale heartbeat busy", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	const rows = [
		{ id: "u1", kind: "user", text: "Review this" },
		{ id: "r1", kind: "reasoning", text: "private" },
		{
			id: "t1",
			kind: "tool",
			tool_name: "read",
			tool_call_id: "tool1",
			tool_state: "running",
			text: "",
		},
		{ id: "a1", kind: "assistant", text: "Checking", final: false },
	];
	await hook.push(channel, runner(2, true, rows));
	assert.equal(hook.latest().turnRunning, true);
	assert.equal(hook.latest().projection.context_tokens, 4321);
	const records = () => hook.latest().handle.transcript.records;
	assert.deepEqual(
		records().map((r) => r.kind),
		["user", "tool", "assistant"],
	);
	assert.equal(records()[1].phase, "running");
	assert.equal(records()[2].streaming, true);
	await hook.push(channel, statusFrame("e1", 3, "running"));
	assert.equal(
		hook.latest().turnRunning,
		true,
		"lagging mirror cannot end live work",
	);
	const catalogue = useCanonicalSessionsStore.getState().sessions;
	await hook.push(
		channel,
		runner(4, true, [
			...rows.slice(0, 3),
			{ ...rows[3], text: "Checking progress" },
		]),
	);
	assert.equal(records()[2].text, "Checking progress");
	assert.equal(
		useCanonicalSessionsStore.getState().sessions,
		catalogue,
		"no per-token sidebar publish",
	);
	await hook.push(
		channel,
		runner(5, false, [
			...rows.slice(0, 2),
			{ ...rows[2], tool_state: "done" },
			{ ...rows[3], text: "Complete", final: true },
		]),
	);
	assert.equal(records()[1].phase, "done");
	assert.equal(records()[2].streaming, false);
	assert.equal(hook.latest().turnRunning, false);
	await hook.push(
		channel,
		frame("e1", 6, {
			type: "session_status",
			status: "running",
			turn_running: true,
		}),
	);
	assert.equal(
		hook.latest().turnRunning,
		false,
		"stale mirror cannot resurrect thinking",
	);
});

test("the first echo survives provisioning, late snapshots and runner ID replacement without duplicate prompts", async (t) => {
	installWindow(t);
	paintPendingSend(SESSION, {
		id: "client",
		text: "Read the repo",
		images: [],
		opening: true,
	});
	const hook = await mountHook(t);
	assert.equal(hook.latest().turnRunning, true);
	const records = () => hook.latest().handle.transcript.records;
	assert.equal(records()[0].text, "Read the repo");
	await hook.push(subscribers[0], snapshot("cold", 1, "provisioning"));
	assert.equal(hook.latest().starting, true);
	await hook.push(subscribers[0], statusFrame("cold", 2, "running"));
	assert.equal(hook.latest().starting, false);
	assert.equal(hook.latest().turnRunning, true);
	await hook.push(subscribers[1], snapshot("e1", 1, "running"));
	await hook.push(
		subscribers[1],
		runner(2, true, [{ kind: "user", id: "runner", text: "Read the repo" }]),
	);
	assert.equal(records().length, 1);
	assert.equal(records()[0].id, "runner");
	assert.equal(
		records()[0].mountKey,
		"client",
		"keep the visible prompt's identity",
	);
	assert.equal(retainedSentPrompt(records(), "client"), "runner");
	const mounted = records()[0];
	await hook.push(subscribers[0], snapshot("cold", 1, "provisioning"));
	assert.equal(hook.latest().starting, false);
	assert.equal(records().length, 1);
	await hook.push(
		subscribers[1],
		runner(3, false, [
			{ kind: "user", id: "runner", text: "Read the repo" },
			{ kind: "assistant", id: "a", text: "Done" },
		]),
	);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(records().length, 2);
	assert.equal(
		records()[0],
		mounted,
		"the same prompt survives streaming updates",
	);
	assert.equal(
		records()[0].mountKey,
		"client",
		"later projections keep the same row",
	);
});

test("a refused upload keeps its recovery row without waiting for an agent", async (t) => {
	installWindow(t);
	paintPendingSend(SESSION, { id: "retry", text: "Read the file", images: [] });
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	assert.equal(hook.latest().turnRunning, true);
	settlePendingSend(SESSION, "retry");
	await hook.push(channel, snapshot("e1", 2, "running"));
	assert.equal(hook.latest().turnRunning, false);
	assert.deepEqual(
		hook.latest().handle.transcript.records.map((row) => row.text),
		["Read the file"],
	);
});

for (const outcome of [
	"gateway",
	"disconnect",
	"refused",
	"late exact",
	"late exact remount",
]) {
	test(`a cloud steer with a ${outcome} reply stays idle until a matching runner receipt`, async (t) => {
		installWindow(t);
		const key = `send:${SESSION}`;
		const text = "Read the file";
		const request = window.api.desktop.request;
		window.api.desktop.request = async (req) => {
			if (req.op !== "cloud_sessions.steer") return request(req);
			if (outcome === "disconnect") throw new Error("Network unavailable");
			return outcome === "refused"
				? { status: 503, body: { error: { code: "admission_unavailable" } } }
				: { status: 502, body: { error: { code: "relay_unavailable" } } };
		};
		const store = useCanonicalSessionsStore;
		const saved = store.getState();
		store.setState({
			drafts: {},
			cloudRefusals: {},
			cloudCatalogueOwner: "owner",
		});
		const hook = await mountHook(t);
		t.after(() => store.setState(saved));
		const channel = subscribers[0];
		const earlier = { kind: "user", id: "old", text };
		await hook.push(channel, snapshot("e1", 1, "running", [earlier]));
		await act(async () => {
			assert.equal(
				await admitChatDraft(
					key,
					{
						text,
						attachments: [],
						images: [],
						mode: "prompt",
						cwd: "/workspace",
					},
					SESSION,
				),
				null,
			);
		});
		const draft = store.getState().drafts[key];
		assert.ok(draft.error);
		assert.equal(draft.admissionAttempted, outcome !== "refused");
		if (outcome === "disconnect" || outcome === "late exact remount") {
			discardPendingSends(SESSION);
			assert.equal(resynthesisePendingSend(key, draft), true);
		}
		const rows = () => hook.latest().handle.transcript.records;
		const history = [
			earlier,
			{ kind: "user", id: "older", text, created_at: 1700000000 },
			{ kind: "user", id: "other", text: "Unrelated" },
		];
		await hook.push(channel, runner(2, false, history));
		assert.equal(hook.latest().turnRunning, false);
		assert.ok(store.getState().drafts[key]?.error);
		assert.equal(rows().filter((row) => row.local).length, 1);
		const exact = outcome.startsWith("late exact");
		const id = exact ? draft.admissionRequestId : "new";
		await hook.push(
			channel,
			runner(3, true, [...history, { kind: "user", id, text }]),
		);
		assert.equal(
			store.getState().sessionsById[SESSION].updated_at,
			exact ? draft.submittedAt / 1000 : 0,
		);
		const confirmed = outcome !== "refused";
		assert.equal(rows().filter((row) => row.local).length, confirmed ? 0 : 1);
		assert.equal(
			rows().find((row) => row.id === id).mountKey,
			confirmed && !exact ? draft.admissionRequestId : undefined,
		);
		assert.equal(Boolean(store.getState().drafts[key]?.error), !confirmed);
		assert.equal(
			Object.keys(store.getState().cloudRefusals).length,
			confirmed ? 0 : 1,
		);
	});
}

for (const outcome of [
	"stale",
	"refused",
	"upload",
	"gateway",
	"disconnect",
	"accepted",
	"exact",
]) {
	test(`cloud receipt race (${outcome}) respects dispatch timing and the command result`, async (t) => {
		installWindow(t);
		const key = `send:${SESSION}`;
		const text = "Same request";
		const request = window.api.desktop.request;
		const entered = Promise.withResolvers();
		const response = Promise.withResolvers();
		const store = useCanonicalSessionsStore;
		const saved = store.getState();
		store.setState({
			drafts: {},
			cloudRefusals: {},
			cloudCatalogueOwner: "receipt-fixture",
		});
		t.after(() => clearQueuedCloudUploads(key));
		if (outcome === "upload")
			stageCloudUploadFiles(key, [new File(["fixture"], "file.txt")]);
		window.api.desktop.request = async (req) => {
			if (req.op === "cloud_sessions.get")
				return { status: 200, body: SUMMARY("running") };
			if (
				req.op !== "cloud_sessions.steer" &&
				req.op !== "cloud_sessions.upload"
			)
				return request(req);
			entered.resolve(req.op);
			return response.promise;
		};
		const hook = await mountHook(t);
		// Drop the subscription before restoring the previous account, or
		// teardown itself starts a fresh stream after the bridge is gone.
		t.after(() => store.setState(saved));
		const channel = subscribers[0];
		await hook.push(channel, snapshot("e1", 1, "running"));
		let send;
		await act(async () => {
			send = admitChatDraft(
				key,
				{
					text,
					attachments: [],
					images: [],
					mode: "prompt",
					cwd: "/workspace",
				},
				SESSION,
			);
			assert.equal(
				await entered.promise,
				outcome === "upload" ? "cloud_sessions.upload" : "cloud_sessions.steer",
			);
		});
		const { admissionRequestId: id, submittedAt } =
			store.getState().drafts[key];
		const clock = () => store.getState().sessionsById[SESSION].updated_at;
		assert.equal(clock(), 0);
		const owner = {
			kind: "user",
			id: outcome === "exact" ? id : "runner-id",
			text,
			...(outcome === "stale" || outcome === "exact"
				? { created_at: 1700000000 }
				: {}),
		};
		const rows = () => hook.latest().handle.transcript.records;
		await hook.push(channel, runner(2, false, [owner]));
		const before = rows();
		assert.equal(
			clock(),
			outcome === "exact" ? submittedAt / 1000 : 0,
			"only a matching id can prove the clock before HTTP",
		);
		let result;
		await act(async () => {
			if (outcome === "disconnect")
				response.reject(new Error("Network unavailable"));
			else
				response.resolve(
					outcome === "accepted"
						? { status: 200, body: { accepted: true } }
						: outcome === "gateway"
							? { status: 502, body: {} }
							: {
									status: 503,
									body: { error: { code: "admission_unavailable" } },
								},
				);
			result = await send;
		});
		const accepted = ["accepted", "gateway", "disconnect", "exact"].includes(
			outcome,
		);
		assert.equal(before.length, ["upload", "stale"].includes(outcome) ? 2 : 1);
		if (before.length === 1)
			assert.equal(before[0].mountKey ?? before[0].id, id);
		assert.equal(result, accepted ? SESSION : null);
		assert.equal(
			clock(),
			["exact", "accepted"].includes(outcome) ? submittedAt / 1000 : 0,
		);
		await hook.push(channel, runner(3, false, [owner]));
		assert.equal(Boolean(store.getState().drafts[key]?.error), !accepted);
		assert.equal(rows().length, accepted ? 1 : 2);
		assert.equal(rows().filter((row) => row.local).length, accepted ? 0 : 1);
		assert.equal(
			rows()[0].mountKey,
			accepted && outcome !== "exact" ? id : undefined,
		);
		assert.equal(hook.latest().turnRunning, false);
	});
}

test("an exact receipt outranks repeated text and cannot retire a newer draft", async (t) => {
	installWindow(t);
	const key = `send:${SESSION}`;
	const text = "same prompt";
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	paintPendingSend(SESSION, { id: "first", text, images: [] });
	settlePendingSend(SESSION, "first", key);
	paintPendingSend(SESSION, { id: "second", text, images: [] });
	const next = {
		key,
		admissionRequestId: "third",
		admissionAttempted: true,
		pending: false,
		error: "retry",
	};
	useCanonicalSessionsStore.setState({ drafts: { [key]: next } });
	t.after(() => useCanonicalSessionsStore.setState({ drafts: {} }));
	await hook.push(
		channel,
		runner(2, false, [
			{ kind: "user", id: "runner", text },
			{ kind: "user", id: "first", text },
		]),
	);
	const rows = hook.latest().handle.transcript.records;
	assert.deepEqual(
		rows.map((row) => row.mountKey ?? row.id),
		["second", "first"],
	);
	assert.equal(useCanonicalSessionsStore.getState().drafts[key], next);
});

test("a silent runner connection heals with backoff and preserves content across epochs; idle is left alone", async (t) => {
	installWindow(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const hook = await mountHook(t);
	await hook.push(subscribers[0], snapshot("cold", 1, "running"));
	await act(async () => t.mock.timers.tick(5_000));
	assert.equal(subscribers[0].disposed, 1);
	await act(async () => t.mock.timers.tick(2_000));
	assert.equal(subscribers.length, 2);
	await hook.push(subscribers[1], snapshot("e1", 1, "running"));
	await hook.push(
		subscribers[1],
		runner(2, true, [
			{ id: "a", kind: "assistant", text: "Live answer", final: false },
		]),
	);
	await act(async () => t.mock.timers.tick(20_000));
	assert.equal(subscribers[1].disposed, 1);
	await act(async () => t.mock.timers.tick(2_000));
	assert.equal(subscribers.length, 3);
	await hook.push(subscribers[2], snapshot("e2", 1, "running"));
	assert.equal(hook.latest().handle.transcript.records[0].text, "Live answer");
	assert.equal(hook.latest().projection.context_tokens, 4321);
	await hook.push(
		subscribers[2],
		frame("e2", 2, {
			type: "projection",
			projection: {
				streaming: false,
				transcript: [{ id: "a", kind: "assistant", text: "Done" }],
			},
		}),
	);
	await act(async () => t.mock.timers.tick(120_000));
	assert.equal(subscribers.length, 3);
	assert.equal(hook.latest().handle.transcript.records[0].text, "Done");
});

const enqueue = (id, text = id) =>
	paintPendingSend(SESSION, { id, text, images: [] });
const pendingIds = () => pendingSendsForView(SESSION).map(({ id }) => id);

test("a coalesced projection reconciles each queued owner exactly once, including repeated prompts", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	const rows = [{ kind: "user", id: "old", text: "repeat" }];
	await hook.push(channel, runner(2, true, rows));
	enqueue("one", "repeat");
	enqueue("two", "different");
	enqueue("three", "repeat");
	await hook.push(channel, runner(3, true, rows));
	assert.deepEqual(
		pendingIds(),
		["one", "two", "three"],
		"an old equal prompt is not a receipt",
	);
	rows.push(
		{ kind: "user", id: "a", text: "repeat" },
		{ kind: "user", id: "b", text: "different" },
	);
	await hook.push(channel, runner(4, true, rows));
	assert.deepEqual(pendingIds(), ["three"]);
	await hook.push(channel, runner(5, false, rows, { queued_count: 0 }));
	assert.deepEqual(
		pendingIds(),
		["three"],
		"an idle edge cannot consume a later prompt",
	);
	rows.push({ kind: "user", id: "c", text: "repeat" });
	await hook.push(channel, runner(6, false, rows, { queued_count: 0 }));
	assert.deepEqual(pendingIds(), []);
	assert.equal(hook.latest().turnRunning, false);
	assert.deepEqual(
		hook.latest().handle.transcript.records.map((m) => m.id),
		["old", "a", "b", "c"],
	);
	const records = hook.latest().handle.transcript.records;
	assert.deepEqual(
		records.map((row) => row.mountKey),
		[undefined, "one", "two", "three"],
	);
	assert.equal(retainedSentPrompt(records, "one"), null);
	assert.equal(retainedSentPrompt(records, "three"), "c");
});

test("one full projection can reconcile a cold start and all its steers", async (t) => {
	installWindow(t);
	const ids = ["one", "two", "three"];
	for (const id of ids) enqueue(id);
	const hook = await mountHook(t);
	await hook.push(subscribers[0], snapshot("cold", 1, "provisioning"));
	await hook.push(subscribers[0], statusFrame("cold", 2, "running"));
	await hook.push(subscribers[1], snapshot("e1", 1, "running"));
	const rows = ids.map((text) => ({
		id: `server-${text}`,
		kind: "user",
		text,
	}));
	await hook.push(subscribers[1], runner(2, true, rows));
	assert.deepEqual(pendingIds(), []);
	assert.deepEqual(
		hook.latest().handle.transcript.records.map((m) => m.id),
		rows.map((m) => m.id),
	);
	await hook.push(subscribers[1], runner(3, false, rows, { queued_count: 0 }));
	assert.equal(hook.latest().turnRunning, false);
});

for (const code of ["relay_not_ready", "conflict"]) {
	test(`cold interrupt reports ${code} and only retries on a new press`, async (t) => {
		installWindow(t);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		enqueue("first");
		const hook = await mountHook(t);
		await hook.push(subscribers[0], snapshot("cold", 1, "provisioning"));
		const requests = [];
		window.api.desktop.request = async (req) => {
			requests.push(req);
			if (requests.length === 1)
				return { status: 409, body: { error: { code } } };
			return { status: 200, body: { status: "hibernating" } };
		};
		await act(async () => {
			hook.latest().onStop();
			hook.latest().onStop();
		});
		assert.equal(hook.latest().stopUnconfirmed, true);
		assert.equal(hook.latest().stopPending, false);
		assert.deepEqual(pendingIds(), ["first"]);
		await act(async () => t.mock.timers.tick(60_000));
		assert.deepEqual(requests, [
			{ op: "cloud_sessions.stop", sessionId: BARE, mode: "interrupt" },
		]);
		await act(async () => hook.latest().onStop());
		assert.deepEqual(
			requests.map((r) => r.mode),
			["interrupt", "interrupt"],
		);
		assert.equal(hook.latest().stopUnconfirmed, false);
		assert.equal(hook.latest().turnRunning, false);
		assert.deepEqual(pendingIds(), []);
		await hook.push(subscribers[0], statusFrame("cold", 2, "hibernated"));
		assert.equal(hook.latest().turnRunning, false);
	});
}

test("early Stop followed by the first idle runner projection stays settled across stale busy snapshots", async (t) => {
	installWindow(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	enqueue("first");
	const hook = await mountHook(t);
	const channel = subscribers[0];
	const busySnapshot = (epoch, status) =>
		frame(epoch, 1, {
			type: "snapshot",
			session: SUMMARY(status),
			turn_running: true,
		});
	await hook.push(channel, busySnapshot("e1", "provisioning"));
	const requests = [];
	window.api.desktop.request = async (req) => {
		requests.push(req);
		return { status: 200, body: { status: "running" } };
	};
	await act(async () => hook.latest().onStop());
	assert.equal(hook.latest().stopPending, true);
	await hook.push(
		channel,
		frame("e1", 2, {
			type: "projection",
			session: SUMMARY("running"),
			projection: {
				streaming: false,
				messages: [{ id: "runner", kind: "user", text: "first" }],
			},
		}),
	);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(hook.latest().starting, false);
	assert.equal(hook.latest().stopPending, false);
	assert.deepEqual(pendingIds(), []);
	await act(async () => t.mock.timers.tick(3_000));
	assert.equal(
		subscribers.length,
		1,
		"an already attached runner must not be replaced",
	);
	assert.deepEqual(
		requests.map((r) => r.mode),
		["interrupt"],
	);
	await hook.push(channel, busySnapshot("e2", "running"));
	assert.equal(hook.latest().turnRunning, false);
	await hook.push(channel, statusFrame("e2", 2, "running"));
	assert.equal(hook.latest().turnRunning, false);
});

for (const status of ["running", "hibernating", "provisioning"]) {
	test(`acknowledged ${status} Stop retires every send at the press and preserves later sends`, async (t) => {
		installWindow(t);
		enqueue("one", "repeat");
		enqueue("two", "repeat");
		enqueue("three");
		const hook = await mountHook(t);
		await hook.push(subscribers[0], snapshot("e1", 1, "provisioning"));
		const response = Promise.withResolvers();
		const requests = [];
		window.api.desktop.request = (req) => {
			requests.push(req);
			return response.promise;
		};
		await act(async () => hook.latest().onStop());
		assert.equal(hook.latest().stopPending, true);
		if (status === "running")
			await hook.push(subscribers[0], runner(2, false, []));
		enqueue("four");
		await act(async () => response.resolve({ status: 200, body: { status } }));
		assert.deepEqual(
			requests.map((r) => r.mode),
			["interrupt"],
		);
		assert.deepEqual(pendingIds(), ["four"]);
		assert.equal(hook.latest().turnRunning, true);
		assert.equal(hook.latest().stopPending, false);
		assert.deepEqual(
			hook.latest().handle.transcript.records.map((m) => m.id),
			["four"],
		);
		if (status === "hibernating")
			await hook.push(subscribers[0], statusFrame("e1", 2, "hibernated"));
		assert.deepEqual(pendingIds(), ["four"]);
	});
}

test("a queue-only interrupt leaves the VM booting without retaining a wait or hibernating it", async (t) => {
	installWindow(t);
	enqueue("one");
	const hook = await mountHook(t);
	await hook.push(subscribers[0], snapshot("e1", 1, "provisioning"));
	const requests = [];
	window.api.desktop.request = async (req) => {
		requests.push(req);
		return { status: 200, body: { status: "provisioning" } };
	};
	await act(async () => hook.latest().onStop());
	await hook.push(subscribers[0], statusFrame("e1", 2, "provisioning"));
	assert.deepEqual(
		requests.map((r) => r.mode),
		["interrupt"],
	);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(hook.latest().starting, false);
	assert.equal(hook.latest().stopPending, false);
});

test("active stop refuses false success on HTTP errors; a late failure cannot override an idle frame", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	await hook.push(subscribers[0], snapshot("e1", 1, "running"));
	const rows = [{ kind: "user", id: "u", text: "hello" }];
	await hook.push(subscribers[0], runner(2, true, rows));
	window.api.desktop.request = async () => ({
		status: 422,
		body: { error: { message: "unsafe" } },
	});
	await act(async () => hook.latest().onStop());
	assert.equal(hook.latest().turnRunning, true);
	assert.equal(hook.latest().stopUnconfirmed, true);
	assert.equal(hook.latest().handle.transcript.records.length, 1);
	const response = Promise.withResolvers();
	window.api.desktop.request = () => response.promise;
	await act(async () => hook.latest().onStop());
	assert.equal(hook.latest().stopPending, true);
	await hook.push(
		subscribers[0],
		runner(3, false, rows, { stop_reason: "aborted" }),
	);
	await act(async () => response.resolve({ status: 500, body: {} }));
	assert.equal(hook.latest().stopPending, false);
	assert.equal(hook.latest().stopUnconfirmed, false);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(subscribers.length, 1);
});

test("turn completion does not require a messages alias or a final transcript payload", async (t) => {
	installWindow(t);
	const hook = await mountHook(t);
	const channel = subscribers[0];
	await hook.push(channel, snapshot("e1", 1, "running"));
	await hook.push(
		channel,
		frame("e1", 2, {
			type: "projection",
			projection: {
				streaming: true,
				transcript: [
					{ kind: "assistant", text: "Message", id: "o1", final: false },
				],
			},
		}),
	);
	assert.equal(hook.latest().turnRunning, true);
	await hook.push(
		channel,
		frame("e1", 3, {
			type: "projection",
			projection: { streaming: false, stop_reason: "aborted" },
		}),
	);
	assert.equal(hook.latest().turnRunning, false);
	assert.equal(hook.latest().handle.transcript.records[0].text, "Message");
	assert.equal(hook.latest().handle.transcript.records[0].streaming, false);
});
