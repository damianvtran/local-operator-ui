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

// A frame snapshot matters here: a callback scheduled within a frame runs in
// the NEXT one, not later in the same pre-paint batch.
function frameTick() {
	for (const [id, flush] of [...raf]) if (raf.delete(id)) flush();
}
const paint = () => act(async () => frameTick());
async function afterPaint() {
	await paint();
	await paint();
}

const SHARED_REACT = /^react(?:\/jsx-runtime)?$/;
const bundle = await build({
	stdin: {
		contents: `
			export { admitChatDraft, paneDraftKey, panelIdentityFor, panelMountKeyFor, panelSessionIdOfView, useCanonicalSessionsStore, __setSendRetryTimingsForTests } from "./src/renderer/src/shared/store/canonical-sessions-store";
			export { __resetPendingSends, hasPendingSend, useCanonicalSessionStream } from "./src/renderer/src/shared/hooks/use-canonical-session";
			export { useConversationInputStore } from "./src/renderer/src/shared/store/conversation-input-store";
			export { windowAttention } from "./src/renderer/src/shared/lib/window-attention";
			export { useDraftWarmIntent } from "./src/renderer/src/shared/hooks/use-draft-warm-intent";
			export { useDraftWarmSession, useWarmSession } from "./src/renderer/src/shared/hooks/use-warm-session";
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
	useConversationInputStore: input,
	windowAttention,
	useDraftWarmIntent,
	useDraftWarmSession,
	useWarmSession,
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

let composer;
let renders;
function Pane({ identity, sessionId, draft, cwd }) {
	renders++;
	const streamId = sessionId ?? draft?.warmId;
	const { transcript, subscriptionId } = useCanonicalSessionStream(
		streamId,
		Boolean(streamId),
		Boolean(sessionId),
		identity,
	);
	const warm = useWarmSession(sessionId, {
		desktop_available: true,
		features: { session_catalogue: 3 },
	});
	composer = useDraftWarmIntent(draft, cwd, sessionId, warm);
	const { warmDraftId } = composer;
	useDraftWarmSession(
		warmDraftId,
		subscriptionId,
		{
			desktop_available: true,
			features: { session_draft_warm: 1 },
		},
		composer.deferredWarm,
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
	const { activeDraftKey, activeSessionId, drafts, cwd } = store();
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
				draft,
				cwd,
			})
		: null;
}

function mount(t, warmReply = ok, mintReply = null) {
	renders = 0;
	raf.clear();
	__resetPaintCache();
	__resetPendingSends();
	const creates = [];
	const mints = [];
	const warms = [];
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
						mints.push(request);
						if (mintReply) return mintReply(request);
						return ok({
							draft_id:
								mints.length === 1
									? WARM_ID
									: String(mints.length).padStart(12, "0"),
						});
					case "sessions.warm":
						warms.push(request.sessionId);
						return warmReply();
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
	input.setState({ inputByConversation: {} });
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
		mints,
		warms,
		streams,
		open: (id) =>
			act(async () => {
				streams.get(id)({
					kind: "data",
					data: JSON.stringify({
						session_id: id,
						epoch: `epoch-${id}`,
						seq: 1,
						type: "open",
						payload: {
							subscription_id: "0123456789abcdef0123456789abcdef",
							gap: false,
							watch_ttl_seconds: 45,
						},
					}),
				});
				frameTick();
			}),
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
				frameTick();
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

// Same ordering as the textarea: intent precedes the settled box write.
const edit = (key, text) =>
	act(async () => {
		if (text) composer.onComposerInput();
		input.getState().setCurrentInput(key, text);
	});

test("continuous edits paint before any speculative panel render, canonical write or IPC", async (t) => {
	const app = mount(t);
	await stage();
	await app.render();
	const { activeDraftKey: key, drafts } = store.getState();
	const before = renders;
	const writes = t.mock.method(window.Storage.prototype, "setItem");
	await edit(key, "a");
	await edit(key, "ab");
	await paint();
	await edit(key, "abc");
	assert.equal(renders, before);
	assert.equal(store.getState().drafts, drafts);
	assert.equal(writes.mock.callCount(), 0);
	assert.deepEqual(app.mints, []);
	await paint();
	assert.equal(app.mints.length, 1);
	assert.ok(
		writes.mock.calls.some(
			({ arguments: [name] }) => name === "canonical-sessions-storage",
		),
	);
	assert.equal(input.getState().getCurrentInput(key), "abc");
});

test("a late capability re-arms entered text only, after paint", async (t) => {
	const app = mount(t);
	await stage();
	await app.render();
	const state = store.getState();
	await act(async () => state.setDraftWarmable(false));
	await edit(state.activeDraftKey, "half a sentence");
	await afterPaint();
	assert.equal(app.mints.length, 0);
	await act(async () => state.setDraftWarmable(true));
	await paint();
	assert.equal(app.mints.length, 0);
	await paint();
	assert.equal(app.mints.length, 1);
	assert.equal(store.getState().drafts[state.activeDraftKey].warmId, WARM_ID);
	await stage(OTHER_TEAM);
	await act(async () => state.setDraftWarmable(false));
	await act(async () => state.setDraftWarmable(true));
	await afterPaint();
	assert.equal(app.mints.length, 1);
});

test("a clear, hidden pane, navigation or immediate Send wins the frame race", async (t) => {
	const app = mount(t);
	await stage();
	await app.render();
	const key = store.getState().activeDraftKey;
	await edit(key, "cleared");
	await paint();
	await edit(key, "");
	await afterPaint();
	await edit(key, "hidden");
	const hidden = t.mock.getter(document, "hidden", () => true);
	await afterPaint();
	hidden.mock.restore();
	await edit(key, "minimized");
	await paint();
	windowAttention.setWindowAttended(false);
	windowAttention.setWindowAttended(true);
	await afterPaint();
	await edit(key, "switched");
	await paint();
	await select(OTHER_SESSION);
	await afterPaint();
	await stage(OTHER_TEAM);
	const next = store.getState().activeDraftKey;
	await edit(next, "sent");
	await paint();
	const { admission } = await press(next, "sent");
	assert.equal(app.creates.length, 1);
	assert.equal(app.creates[0].request.draftId, undefined);
	await afterPaint();
	assert.deepEqual(app.mints, []);
	await create(app, 0, WARM_ID);
	await finish(app, 0, WARM_ID, admission);
});

test("retry needs an edit; retarget supersedes an outstanding mint and Send never waits", async (t) => {
	const held = Promise.withResolvers();
	let fail = true;
	const app = mount(t, ok, () => (fail ? { status: 503 } : held.promise));
	await stage();
	await app.render();
	const key = store.getState().activeDraftKey;
	await edit(key, "a");
	await afterPaint();
	await afterPaint();
	assert.equal(app.mints.length, 1);
	fail = false;
	await edit(key, "ab");
	await afterPaint();
	assert.equal(app.mints[1].requestId, app.mints[0].requestId);
	await act(async () => store.getState().restageDraft(OTHER_TEAM));
	await paint();
	assert.equal(app.mints.length, 2);
	await paint();
	assert.notEqual(app.mints[2].requestId, app.mints[1].requestId);
	assert.deepEqual(app.mints[2].target, OTHER_TEAM);
	await edit(key, "abc");
	await afterPaint();
	assert.equal(app.mints.length, 3);
	const { admission } = await press(key, "abc");
	assert.equal(app.creates[0].request.draftId, undefined);
	await act(async () => held.resolve(ok({ draft_id: OTHER_SESSION })));
	assert.equal(store.getState().drafts[key].warmId, undefined);
	await create(app, 0, WARM_ID);
	await finish(app, 0, WARM_ID, admission);
});

test("a stream opened while minimized warms once on a new edit, not on restore", async (t) => {
	const app = mount(t);
	await stage();
	await app.render();
	const key = store.getState().activeDraftKey;
	await edit(key, "a");
	await afterPaint();
	const bridge = app.streams.get(WARM_ID);
	// Unattended stream frames flush on the timer backstop, not rAF.
	// Keep timers created before the open on their real clock so teardown
	// can still clear them (including the stream's initial snapshot timer).
	const schedule = window.setTimeout.bind(window);
	let flush;
	const timer = t.mock.method(window, "setTimeout", (fn, ms, ...args) => {
		if (ms !== 250) return schedule(fn, ms, ...args);
		flush = fn;
		return -1;
	});
	windowAttention.setWindowAttended(false);
	try {
		await app.open(WARM_ID);
		await act(async () => flush());
	} finally {
		timer.mock.restore();
		windowAttention.setWindowAttended(true);
	}
	await afterPaint();
	assert.deepEqual(app.warms, []);
	await edit(key, "ab");
	await paint();
	assert.deepEqual(app.warms, []);
	await edit(key, "abc");
	await paint();
	assert.deepEqual(app.warms, [WARM_ID]);
	await edit(key, "abcd");
	await afterPaint();
	assert.deepEqual(app.warms, [WARM_ID]);
	assert.equal(app.mints.length, 1);
	assert.equal(app.streams.get(WARM_ID), bridge);
});

test("existing chat also yields before warm IPC and can cancel before admission", async (t) => {
	const app = mount(t);
	await app.render();
	await edit(OTHER_SESSION, "first");
	await paint();
	composer.cancelWarm();
	await afterPaint();
	assert.deepEqual(app.warms, []);
	await edit(OTHER_SESSION, "second");
	await paint();
	assert.deepEqual(app.warms, []);
	await paint();
	assert.deepEqual(app.warms, [OTHER_SESSION]);
});

test("a pasted image and dictation survive a team switch and send on the new warm stream without typing", async (t) => {
	// Hold the speculative request past admission: Send cannot depend on it.
	const warm = Promise.withResolvers();
	t.after(() => warm.resolve(ok()));
	const app = mount(t, () => warm.promise);
	await stage(OTHER_TEAM);
	await app.render();
	const key = store.getState().activeDraftKey;
	const chip = {
		id: "paste",
		path: "/fixture/paste.png",
		digest: "a".repeat(64),
		mimeType: "image/png",
	};
	await act(async () => {
		input.getState().addAttachment(key, chip);
		composer.onComposerInput();
	});
	assert.equal(app.mints.length, 0);
	await afterPaint();
	await app.open(WARM_ID);
	assert.deepEqual(app.warms, [WARM_ID]);
	await act(async () => store.getState().restageDraft(TEAM));
	assert.equal(app.streams.has(WARM_ID), false);
	const words = "Describe the diagram";
	await act(async () => {
		input.getState().setCurrentInput(key, words);
		input.getState().setHasDictatedDraft(key, true);
	});
	await afterPaint();
	assert.deepEqual(
		app.mints.map((m) => m.target),
		[OTHER_TEAM, TEAM],
	);
	assert.notEqual(app.mints[0].requestId, app.mints[1].requestId);
	assert.deepEqual(app.warms, [WARM_ID]);
	const id = store.getState().drafts[key].warmId;
	assert.notEqual(id, WARM_ID);
	await app.open(id);
	assert.deepEqual(app.warms, [WARM_ID, id]);
	const { currentInput, attachments, hasDictatedDraft } =
		input.getState().inputByConversation[key];
	const images = attachments.map(({ digest, mimeType }) => ({
		digest,
		mime_type: mimeType,
	}));
	let admission;
	await act(async () => {
		admission = admitChatDraft(
			key,
			{
				text: currentInput,
				cwd: CWD,
				attachments: attachments.map((item) => item.path),
				images,
				mode: "prompt",
				inputMode: hasDictatedDraft ? "dictated" : "typed",
			},
			undefined,
			() =>
				input
					.getState()
					.beginInFlight(key, { text: currentInput, attachments, replies: [] }),
		);
	});
	assert.deepEqual(app.creates[0].request.target, TEAM);
	assert.equal(app.creates[0].request.draftId, id);
	await create(app, 0, id);
	const sent = app.messages[0].request;
	assert.equal(sent.inputMode, "dictated");
	assert.deepEqual(
		[sent.sessionId, sent.text, sent.images],
		[id, words, [{ digest: chip.digest, mime_type: chip.mimeType }]],
	);
	await finish(app, 0, id, admission);
	assert.equal(app.mints.length, 2);
	assert.deepEqual(app.warms, [WARM_ID, id]);
});

test("dictation alone re-arms on model, folder and return from a peer, not 404s or blank selections", async (t) => {
	const app = mount(t);
	await stage();
	await app.render();
	const state = store.getState();
	const key = state.activeDraftKey;
	const model = {
		provider: "openrouter",
		model_id: "openai/gpt-5-mini",
		reasoning_effort: null,
	};
	await act(async () => state.setDraftModel(key, model));
	await act(async () => state.setCwd("/first"));
	await afterPaint();
	assert.equal(app.mints.length, 0);
	await act(async () => input.getState().setCurrentInput(key, "From speech"));
	await afterPaint();
	assert.equal(app.mints.length, 1);
	assert.deepEqual(app.mints[0].model, model);
	await act(async () => state.setDraftModel(key, null));
	await afterPaint();
	assert.equal(app.mints.length, 2);
	assert.equal(app.mints[1].model, undefined);
	await act(async () => state.setCwd("/second"));
	await afterPaint();
	assert.equal(app.mints.length, 3);
	assert.equal(app.mints[2].cwd, "/second");
	const last = store.getState().drafts[key].warmId;
	await act(async () => state.retireDraftWarm(last));
	await afterPaint();
	await act(async () => state.setCwd("/second"));
	await act(async () => state.setDraftPeer(key, "d_build"));
	await act(async () => state.setCwd("/peer-folder"));
	await afterPaint();
	assert.equal(app.mints.length, 3);
	await act(async () => state.setDraftPeer(key, null));
	await afterPaint();
	assert.equal(app.mints.length, 4);
	assert.equal(new Set(app.mints.map((m) => m.requestId)).size, 4);
	assert.equal(app.mints[3].cwd, "/peer-folder");
	assert.deepEqual(Object.keys(app.mints[3]).sort(), [
		"cwd",
		"op",
		"requestId",
		"target",
	]);
	await select(OTHER_SESSION);
	await act(async () => state.setCwd("/inactive"));
	await afterPaint();
	assert.equal(app.mints.length, 4);
});

test("a late capability can warm a pasted chip, but a late stream open after Send cannot start a warm", async (t) => {
	const app = mount(t);
	await stage();
	await app.render();
	const state = store.getState();
	const key = state.activeDraftKey;
	await act(async () => {
		state.setDraftWarmable(false);
		input
			.getState()
			.addAttachment(key, { id: "chip", path: "/fixture/note.txt" });
	});
	assert.equal(app.mints.length, 0);
	await act(async () => state.setDraftWarmable(true));
	await afterPaint();
	assert.equal(app.mints.length, 1);
	const { admission } = await press(key, "Check the file");
	await app.open(WARM_ID);
	await create(app, 0, WARM_ID);
	await finish(app, 0, WARM_ID, admission);
	assert.deepEqual(app.warms, []);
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
