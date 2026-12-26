import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement as h, useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";

// Real React reconciliation, stream hook, echo registry and admission store;
// the owner at the other end of the Electron preload is scripted. The pane
// renders the hook's user rows without involving layout or animation.
const { window } = new JSDOM("<!doctype html><div id='chat'></div>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
const raf = new Map();
let frame = 0;
Object.assign(globalThis, {
	window,
	document: window.document,
	localStorage: window.localStorage,
	requestAnimationFrame: (callback) => {
		raf.set(++frame, callback);
		return frame;
	},
	cancelAnimationFrame: (id) => raf.delete(id),
	IS_REACT_ACT_ENVIRONMENT: true,
});
after(() => window.close());

const SHARED_REACT = /^react(?:\/jsx-runtime)?$/;
const bundle = await build({
	stdin: {
		contents: `
			export { admitChatDraft, paneDraftKey, panelIdentityFor, panelMountKeyFor, panelSessionIdOfView, useCanonicalSessionsStore, __setSendRetryTimingsForTests } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { __resetPendingSends, hasPendingSend, useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";
			export { __resetPaintCache } from "./src/renderer/src/shared/store/paint-cache";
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
			name: "share-mounted-react",
			setup(builder) {
				builder.onResolve({ filter: SHARED_REACT }, ({ path }) => ({
					path: import.meta.resolve(path),
					external: true,
				}));
			},
		},
	],
});
const {
	__resetPaintCache,
	__resetPendingSends,
	admitChatDraft,
	hasPendingSend,
	paneDraftKey,
	panelIdentityFor,
	panelMountKeyFor,
	panelSessionIdOfView,
	useCanonicalSessionStream,
	useCanonicalSessionsStore: store,
	__setSendRetryTimingsForTests,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
// This suite asserts one-shot failure classification and manual replay; opt out
// of the automatic 60s transient retry horizon so 504 refusals reject once.
__setSendRetryTimingsForTests({ horizonMs: 0 });

const TEAM = { kind: "team", name: "fixture-team" };
const OTHER_TEAM = { kind: "team", name: "fixture-other" };
const OTHER_SESSION = "eeeeeeeeeeee";
const WARM_ID = "bbbbbbbbbbbb";
const CWD = "/fixture";
const ok = (result = {}) => ({ status: 200, body: { result } });

function Pane({ identity, sessionId, streamId }) {
	const { transcript } = useCanonicalSessionStream(
		streamId,
		Boolean(streamId),
		Boolean(sessionId),
		identity,
	);
	return h(
		"ul",
		{ "data-identity": identity },
		transcript.records
			.filter((record) => record.kind === "user")
			.map((record) =>
				h(
					"li",
					{ key: record.id, "data-local": record.local === true },
					record.text,
				),
			),
	);
}

function Chat() {
	const { activeDraftKey, activeSessionId, drafts } = store();
	const draft = activeDraftKey ? drafts[activeDraftKey] : undefined;
	const sessionId = panelSessionIdOfView(
		activeDraftKey,
		draft?.sessionId,
		activeSessionId,
	);
	const identity = panelIdentityFor(activeDraftKey, sessionId);
	const previous = useRef(null);
	// Same committed mount-key lifecycle as ChatPage, including its key/identity
	// distinction. Using identity as the React key here would hide the bug.
	const key = panelMountKeyFor(previous.current, activeDraftKey, sessionId);
	useLayoutEffect(() => {
		previous.current = key
			? { key, draftKey: activeDraftKey, sessionId }
			: null;
	}, [key, activeDraftKey, sessionId]);
	return identity
		? h(Pane, {
				key,
				identity,
				sessionId,
				streamId: sessionId ?? draft?.warmId,
			})
		: null;
}

function mount(t) {
	__resetPaintCache();
	__resetPendingSends();
	const creates = [];
	const messages = [];
	const streams = new Map();
	window.api = {
		desktop: {
			request: (request) => {
				switch (request.op) {
					case "sessions.create":
					case "sessions.message": {
						const lane = request.op === "sessions.create" ? creates : messages;
						const gate = Promise.withResolvers();
						lane.push({ request, answer: gate.resolve });
						return gate.promise;
					}
					case "sessions.draft":
						return ok({ draft_id: WARM_ID });
					case "sessions.list":
						return ok({ sessions: [] });
					default:
						assert.fail(`unexpected request: ${request.op}`);
				}
			},
			stream: {
				subscribe: ({ sessionId }, onEvent) => {
					streams.set(sessionId, onEvent);
					return {
						dispose: () => {
							if (streams.get(sessionId) === onEvent) streams.delete(sessionId);
						},
					};
				},
			},
		},
	};
	store.setState({
		drafts: {},
		sessions: [],
		activeDraftKey: null,
		activeSessionId: OTHER_SESSION,
		cwd: CWD,
		draftWarmable: true,
	});
	const host = document.querySelector("#chat");
	const root = createRoot(host);
	t.after(() => act(async () => root.unmount()));
	return {
		creates,
		messages,
		rows: () => [...host.querySelectorAll("li")].map((row) => row.textContent),
		firstRow: () => host.querySelector("li"),
		identity: () => host.querySelector("ul")?.dataset.identity,
		render: () => act(async () => root.render(h(Chat))),
		ownerPage: (id, recordId, text) =>
			act(async () => {
				const onEvent = streams.get(id);
				assert.ok(onEvent, `no active subscription for ${id}`);
				onEvent({
					kind: "data",
					data: JSON.stringify(ownerSnapshot(id, recordId, text)),
				});
				for (const flush of [...raf.values()]) flush();
			}),
	};
}

function ownerSnapshot(sessionId, id, text) {
	const epoch = `epoch-${sessionId}`;
	const version = { state_version: 1, epoch, sequence: 1 };
	const payload = {
		kind: "message",
		role: "user",
		content: [{ type: "text", text }],
	};
	const entries = [{ id, ts: 1, type: "message", payload }];
	return {
		session_id: sessionId,
		epoch,
		seq: 1,
		type: "snapshot",
		payload: {
			cold: false,
			frontend: {
				...version,
				live_cursor: null,
				snapshot: {
					...version,
					session_id: sessionId,
					cwd: CWD,
					streaming: false,
					live_events: [],
					queued_steering: [],
					history_cursor: id,
				},
			},
			history: { entries, has_more: false, cursor_missing: false },
		},
	};
}

const stage = (target = TEAM) =>
	act(async () => store.getState().stageDraft(target));
const select = (id) => act(async () => store.getState().setActiveSession(id));
async function press(key, text, id) {
	// Flush the paint at the press without waiting for the held owner reply.
	let admission;
	await act(async () => {
		admission = admitChatDraft(
			key,
			{ text, cwd: CWD, attachments: [], images: [], mode: "prompt" },
			id,
		);
	});
	return { admission };
}
const create = (app, index, id) =>
	act(async () =>
		app.creates[index].answer(
			ok({ session_id: id, binding: { kind: "none" } }),
		),
	);
const finish = (app, index, id, admission) =>
	act(async () => {
		app.messages[index].answer(ok());
		assert.equal(await admission, id);
	});

test("three first sends and switches never leave rows in the next new chat for the same team", async (t) => {
	const app = mount(t);
	await stage();
	await app.render();
	const key = store.getState().activeDraftKey;
	const ids = ["aaaaaaaaaaaa", WARM_ID, "cccccccccccc"];
	assert.equal(app.identity(), key);
	assert.deepEqual(app.rows(), []);
	for (const [index, id] of ids.entries()) {
		// The second iteration leaves a provisional row under a real warm stream
		// before create adopts it; the other two take the cold stream path.
		if (id === WARM_ID) {
			await act(async () => store.getState().ensureDraftWarm(key));
			assert.equal(store.getState().drafts[key].warmId, id);
		}
		const text = `first message ${index + 1}`;
		const { admission } = await press(key, text);
		assert.deepEqual(app.rows(), [text], "the press paints one row");
		const { target, draftId } = app.creates[index].request;
		assert.deepEqual(target, TEAM);
		assert.equal(draftId, id === WARM_ID ? id : undefined);
		await select(OTHER_SESSION);
		assert.deepEqual(app.rows(), [], "no echo in the other session");
		await stage(OTHER_TEAM);
		assert.deepEqual(app.rows(), [], "no echo in the other team's draft");
		await stage();
		assert.deepEqual(app.rows(), [text], "same in-flight send replays once");
		assert.equal(app.messages.length, index, "no POST before create");
		const row = app.firstRow();
		await create(app, index, id);
		assert.equal(app.identity(), id);
		assert.deepEqual(app.rows(), [text]);
		assert.equal(app.firstRow(), row, "admission does not remount the row");
		assert.equal(app.messages.length, index + 1);
		const request = app.messages[index].request;
		assert.deepEqual([request.sessionId, request.text], [id, text]);
		await finish(app, index, id, admission);
		assert.equal(store.getState().drafts[key], undefined);
		assert.equal(app.firstRow(), row, "retirement does not remount the row");
		assert.equal(hasPendingSend(key, request.requestId), false);
		assert.equal(hasPendingSend(id, request.requestId), true);
		await stage();
		assert.equal(app.identity(), key);
		assert.deepEqual(
			app.rows(),
			[],
			`reopening after admission ${index + 1} is blank`,
		);
	}
	for (const lane of [app.creates, app.messages]) {
		assert.equal(lane.length, 3);
		assert.equal(new Set(lane.map(({ request }) => request.requestId)).size, 3);
	}
	for (const { request } of app.messages) {
		const { sessionId, requestId, text } = request;
		await select(sessionId);
		assert.deepEqual(app.rows(), [text], "only its own echo was retained");
		await app.ownerPage(sessionId, requestId, text);
		assert.deepEqual(app.rows(), [text], "the owner row replaces the echo");
		assert.equal(app.firstRow().dataset.local, "false");
		assert.equal(hasPendingSend(sessionId, requestId), false);
	}
	assert.equal(app.messages.length, 3, "the switches did not submit again");
});

test("finishing entirely in the background leaves the current conversation and a fresh team draft alone", async (t) => {
	const app = mount(t);
	await app.render();
	await app.ownerPage(
		OTHER_SESSION,
		"unrelated-record",
		"Unrelated conversation",
	);
	assert.deepEqual(app.rows(), ["Unrelated conversation"]);
	await stage();
	const key = store.getState().activeDraftKey;
	const text = "first send finished away";
	const id = "dddddddddddd";
	const { admission } = await press(key, text);
	await select(OTHER_SESSION);
	const unrelated = app.firstRow();
	await create(app, 0, id);
	await finish(app, 0, id, admission);
	assert.equal(
		app.identity(),
		OTHER_SESSION,
		"the background receipt does not take selection",
	);
	assert.equal(
		app.firstRow(),
		unrelated,
		"the unrelated canonical pane did not remount",
	);
	assert.deepEqual(app.rows(), ["Unrelated conversation"]);
	await stage();
	assert.equal(app.identity(), key);
	assert.deepEqual(
		app.rows(),
		[],
		"the first return after settlement is a blank New chat",
	);
	await select(id);
	assert.deepEqual(
		app.rows(),
		[text],
		"the echo is available in the correct conversation",
	);
	assert.deepEqual(
		app.messages.map(({ request }) => [request.sessionId, request.text]),
		[[id, text]],
	);
});

test("a failed first send is still retryable in its own conversation after reopening New chat", async (t) => {
	const app = mount(t);
	await stage();
	await app.render();
	const key = store.getState().activeDraftKey;
	const id = "ffffffffffff";
	const text = "first send failed away";
	const { admission } = await press(key, text);
	await select(OTHER_SESSION);
	await create(app, 0, id);
	await act(async () => {
		const timedOut = assert.rejects(admission, { status: 504 });
		app.messages[0].answer({
			status: 504,
			body: { detail: { code: "deadline_exceeded" } },
		});
		await timedOut;
	});
	assert.equal(app.identity(), OTHER_SESSION);
	await stage();
	assert.deepEqual(
		app.rows(),
		[],
		"the failed bound draft moves aside for New chat",
	);
	await select(id);
	assert.deepEqual(app.rows(), [text], "the failed row is not lost");
	const retryKey = paneDraftKey(null, id, store.getState().drafts);
	const failed = store.getState().drafts[retryKey];
	assert.equal(failed.submittedText, text);
	assert.equal(failed.pending, false);
	assert.equal(failed.errorRetry, true);
	const retry = await press(retryKey, failed.submittedText, id);
	assert.equal(app.creates.length, 1, "retry stays in the same session");
	assert.deepEqual(app.messages[1].request, app.messages[0].request);
	await finish(app, 1, id, retry.admission);
	assert.deepEqual(app.rows(), [text], "retry still shows one message row");
	assert.equal(store.getState().drafts[retryKey], undefined);
});
