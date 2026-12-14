import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { build } from "esbuild";

const memory = new Map();
globalThis.localStorage = {
	getItem: (key) => memory.get(key) ?? null,
	setItem: (key, value) => memory.set(key, value),
	removeItem: (key) => memory.delete(key),
};
globalThis.window = Object.assign(new EventTarget(), {
	localStorage,
	api: { desktop: {} },
});
const bundle = await build({
	stdin: {
		contents: `
		export * from "./src/renderer/src/shared/store/canonical-sessions-store";
		export * from "./src/renderer/src/features/chat/first-send-sidebar";
		export * from "./src/renderer/src/features/chat/chat-list-sections";
		export {pageOrder} from "./src/renderer/src/features/chat/chat-sidebar-view";
		export {resolveChatTitle} from "./src/renderer/src/features/chat/chat-title";
		export {untargetedDraftRows} from "./src/renderer/src/features/chat/draft-rows";
		export {__resetPendingSends} from "@shared/hooks/use-canonical-session";
	`,
		resolveDir: process.cwd(),
	},
	alias: {
		"@features": "./src/renderer/src/features",
		"@shared": "./src/renderer/src/shared",
	},
	bundle: true,
	write: false,
	platform: "node",
	format: "esm",
	tsconfig: "tsconfig.app.json",
});
const {
	__resetAdmissionSignals,
	__resetPendingSends,
	admitChatDraft,
	noteAdmissionAccepted,
	useCanonicalSessionsStore: store,
	FIRST_SEND,
	sidebarFirstSends,
	sectionRows,
	pageOrder,
	firstSendTitle,
	resolveChatTitle,
	openerLabel,
	runningOrderMs,
	untargetedDraftRows,
	conversationTitleForDisplay,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const state = () => store.getState();
const ok = (result) => ({ status: 200, body: { result } });
const refused = { status: 422, body: { detail: "Invalid input" } };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const text = "Review the winter garden plan before we order seeds";
const title = "Winter garden seed order";
let creates;
let messages;
let list;
beforeEach(() => {
	__resetAdmissionSignals();
	__resetPendingSends();
	creates = [];
	messages = [];
	list = [];
	window.api.desktop.request = (request) => {
		if (request.op === "sessions.list")
			return list instanceof Promise ? list : ok({ sessions: list });
		assert.ok(
			["sessions.create", "sessions.message"].includes(request.op),
			request.op,
		);
		const gate = Promise.withResolvers();
		(request.op === "sessions.create" ? creates : messages).push({
			...gate,
			request,
		});
		return gate.promise;
	};
	store.setState({
		sessions: [],
		drafts: {},
		firstSends: {},
		activeSessionId: null,
		activeDraftKey: null,
		forgotten: {},
		temporaryChats: true,
		draftWarmable: false,
	});
});
function press(key = state().stageDraft(undefined, true), prompt = text) {
	const sent = admitChatDraft(key, {
		text: prompt,
		cwd: "/fixture",
		attachments: [],
		images: [],
		mode: "prompt",
	});
	return { key, sent, requestId: state().drafts[key].admissionRequestId };
}
async function create(id, index = 0) {
	creates[index].resolve(ok({ session_id: id }));
	await tick();
}
async function publish(...rows) {
	list = rows;
	await state().fetchSessions();
}
const owner = (id, code, name = "") => ({
	id,
	name,
	mtime: Date.now() / 1000,
	status: { code, label: code },
});
function project() {
	const { sessions, drafts, firstSends } = state();
	const { rows, admissions } = sidebarFirstSends(sessions, firstSends, true);
	const sections = sectionRows(
		pageOrder(rows, "active-first", "active", true),
		Date.now(),
		"active",
	);
	const draftsOnly = untargetedDraftRows(
		drafts,
		{},
		new Set(sessions.map((row) => row.session_id)),
	).filter((r) => !admissions.has(drafts[r.key].admissionRequestId));
	return { sections, draftsOnly };
}
function rail() {
	const { sections, draftsOnly } = project();
	return [
		...Object.entries(sections).flatMap(([name, rows]) =>
			rows.map((row) => [
				name,
				row[FIRST_SEND]
					? firstSendTitle(row[FIRST_SEND])
					: conversationTitleForDisplay(row.title),
			]),
		),
		...draftsOnly.map((row) => ["drafts", row.title]),
	];
}

test("one slot from press through every create/admit publication; a prior list cannot disprove a first send", async () => {
	const key = state().stageDraft(undefined, true);
	const trace = [];
	const unsubscribe = store.subscribe(() => trace.push(rail()));
	const { sent, requestId } = press(key);
	assert.deepEqual(state().sessions, []);
	assert.equal(project().sections.running[0][FIRST_SEND].requestId, requestId);
	const lag = Promise.withResolvers();
	list = lag.promise;
	await create(A);
	assert.equal(state().sessionsById[A].status, undefined);
	assert.equal(state().sessionsById[A].title, undefined);
	messages[0].resolve(ok());
	assert.equal(await sent, A);
	state().applySessionStatus(
		A,
		{ code: "busy", label: "Working" },
		1,
		"fixture",
	);
	lag.resolve(ok({ sessions: [owner(A, "recent")] }));
	await tick();
	state().applySessionStatus(
		A,
		{ code: "busy", label: "Working" },
		3,
		"fixture",
	);
	await publish({
		...owner(A, "idle", text),
		status_epoch: "fixture",
		status_revision: 2,
	});
	unsubscribe();
	assert.equal(state().sessionsById[A].status.code, "busy");
	assert.equal(
		state().sessionsById[A].title,
		text,
		"the owner's name is not mutated",
	);
	for (const snapshot of trace)
		assert.deepEqual(snapshot, [["running", "New chat"]]);
	const header = {
		firstSendTitle: firstSendTitle(state().firstSends[requestId]),
		catalogueTitle: text,
	};
	assert.equal(resolveChatTitle(header), "New chat");
	assert.equal(resolveChatTitle({ ...header, liveTitle: title }), title);
	await publish(owner(A, "busy", title));
	assert.deepEqual(rail(), [["running", title]]);
	await publish(owner(A, "busy", text));
	assert.deepEqual(rail(), [["running", title]]);
	state().upsertSession({ session_id: A, title: text });
	assert.deepEqual(
		rail(),
		[["running", text]],
		"a manual rename can match the opener",
	);
	await publish(owner(A, "complete", text));
	assert.deepEqual(rail(), [["today", text]]);
	assert.deepEqual(state().firstSends, {});
});

test("a fresh head after HTTP can still trail busy, opener and name", async () => {
	const { sent } = press();
	await create(A);
	messages[0].resolve(ok());
	await sent;
	// The real ChatPage re-reads on adoption. This request is NEWER than
	// HTTP; its status still describes the just-created, empty session.
	for (const row of [
		owner(A, "recent"),
		owner(A, "idle", text),
		owner(A, "busy"),
		owner(A, "busy", text),
	]) {
		await publish(row);
		assert.deepEqual(rail(), [["running", "New chat"]]);
	}
	await publish(owner(A, "busy", title));
	assert.deepEqual(rail(), [["running", title]]);
	await publish(owner(A, "idle", title));
	assert.deepEqual(rail(), [["today", title]]);
	assert.deepEqual(state().firstSends, {});
});

test("early acceptance is not durable; a legacy resting row with an assistant reply can settle a missed busy edge", async () => {
	const { sent, requestId } = press();
	await create(A);
	noteAdmissionAccepted(A, requestId);
	assert.equal(await sent, A);
	await publish(owner(A, "idle", text));
	assert.deepEqual(rail(), [["running", "New chat"]]);
	messages[0].resolve(ok());
	await tick();
	await publish(owner(A, "idle", text));
	assert.deepEqual(rail(), [["running", "New chat"]]);
	await publish({
		...owner(A, "idle", text),
		preview: "The garden order is ready.",
	});
	assert.deepEqual(rail(), [["today", text]]);
	assert.deepEqual(state().firstSends, {});
});

test("two concurrent starts adopt out of order across navigation, a warm id and an omitted list", async (t) => {
	t.mock.method(Date, "now", () => 100000);
	const key = state().stageDraft({ kind: "team", name: "garden" });
	state().updateDraft(key, { warmId: A });
	const first = press(key);
	Date.now.mock.mockImplementation(() => 101000);
	const second = press();
	state().setActiveSession("cccccccccccc");
	const order = () =>
		project().sections.running.map((row) => [
			row[FIRST_SEND].requestId,
			runningOrderMs(row),
		]);
	const expected = [
		[second.requestId, 101000],
		[first.requestId, 100000],
	];
	assert.deepEqual(order(), expected);
	await publish(owner(A, "recent"));
	assert.deepEqual(order(), expected);
	const pinnedWarm = sidebarFirstSends([], state().firstSends, true, [
		{ session_id: A, pinned: true },
	]);
	assert.deepEqual(
		pinnedWarm.rows.map((row) => row[FIRST_SEND].requestId),
		[second.requestId],
		"a listed warm pin doesn't reserve a second unpinned row",
	);
	list = [];
	await create(B, 1);
	await create(A, 0);
	assert.deepEqual(order(), expected);
	messages[1].resolve(ok());
	messages[0].resolve(ok());
	await Promise.all([first.sent, second.sent]);
	await publish(
		{ ...owner(A, "busy"), last_user_at: 105 },
		{ ...owner(B, "busy"), last_user_at: 104 },
	);
	assert.deepEqual(order(), expected);
	assert.equal(state().activeSessionId, "cccccccccccc");
	await publish(owner(A, "answer"), owner(B, "busy"));
	assert.equal(
		project().sections.running[0].session_id,
		A,
		"gates still take precedence",
	);
	await publish(
		{ ...owner(A, "busy"), asks_open: 1 },
		owner(B, "complete", title),
	);
	assert.equal(project().sections.unread[0].session_id, A);
	assert.equal(project().sections.today[0].title, title);
	// The catalogue must explicitly clear the ask (absence is not a claim).
	await publish({
		...owner(A, "busy", title),
		asks_open: 0,
		last_user_at: 110,
	});
	assert.equal(
		runningOrderMs(project().sections.running[0]),
		110000,
		"a later user turn can move the row",
	);
	assert.deepEqual(state().firstSends, {});
});

test("create failure restores the draft, message failure releases the slot, a bound retry can start again", async () => {
	const attempt = press();
	creates[0].resolve(refused);
	await assert.rejects(attempt.sent);
	assert.equal(rail()[0][0], "drafts");
	assert.deepEqual(state().firstSends, {});
	const retry = press(attempt.key);
	await create(A, 1);
	messages[0].resolve(refused);
	await assert.rejects(retry.sent);
	assert.equal(project().sections.running.length, 0);
	assert.deepEqual(state().firstSends, {});
	const final = press(attempt.key);
	assert.deepEqual(rail(), [["running", "New chat"]]);
	messages[1].resolve(ok());
	await final.sent;
	await publish(owner(A, "error"));
	assert.equal(project().sections.running.length, 0);
});

test("temporary drafts and filtered lists do not manufacture normal results", async () => {
	const key = state().stageDraft(undefined, true);
	state().updateDraft(key, { temporary: true });
	const temp = press(key);
	assert.deepEqual(state().firstSends, {});
	creates[0].resolve(refused);
	await assert.rejects(temp.sent);
	const send = press();
	assert.deepEqual(sidebarFirstSends([], state().firstSends, false).rows, []);
	await create(A, 1);
	messages[0].resolve(ok());
	await send.sent;
	assert.deepEqual(
		sidebarFirstSends([], state().firstSends, true).rows,
		[],
		"a pin or a filter owns membership once the id is known",
	);
	await publish({ ...owner(A, "busy"), locality: "remote", reachable: false });
	assert.deepEqual(state().firstSends, {});
});

test("only the catalogue's exact Unicode opener is provisional; the model's prefix and a real preview are not opener guesses", async () => {
	const prompt = `Review\n   ${"𐐀".repeat(48)} an unusually long prompt`;
	const opener = `Review ${"𐐀".repeat(48)} an…`;
	assert.equal(openerLabel(prompt), opener);
	const send = press(undefined, prompt);
	await create(A);
	messages[0].resolve(ok());
	await send.sent;
	await publish({
		...owner(A, "busy", opener),
		preview: "Some assistant words",
	});
	assert.deepEqual(rail(), [["running", "New chat"]]);
	await publish(owner(A, "busy", "Review"));
	assert.deepEqual(rail(), [["running", "Review"]]);
});

test("a late refusal cannot retire a new press on the same team draft key", async () => {
	const target = { kind: "team", name: "garden" };
	const first = press(state().stageDraft(target));
	await create(A);
	noteAdmissionAccepted(A, first.requestId);
	await first.sent;
	const second = press(state().stageDraft(target), "A second message");
	assert.equal(second.key, first.key);
	messages[0].resolve(refused);
	await tick();
	assert.deepEqual(Object.keys(state().firstSends), [second.requestId]);
	assert.equal(project().sections.running.length, 1);
	await create(B, 1);
	messages[1].resolve(ok());
	await second.sent;
	assert.equal(state().activeSessionId, B);
});

test("an absent row in a complete fresh local list releases even when the active session is retained", async () => {
	const { sent } = press();
	await create(A);
	messages[0].resolve(ok());
	await sent;
	await publish();
	assert.equal(state().activeSessionId, A);
	assert.deepEqual(state().firstSends, {});
	assert.equal(project().sections.running.length, 0);
});

test("a terminal receipt can beat the first busy code and the admission response", async () => {
	const { sent } = press();
	await create(A);
	state().applySessionStatus(
		A,
		{ code: "complete", label: "Complete" },
		1,
		"fixture",
	);
	assert.deepEqual(state().firstSends, {});
	messages[0].resolve(ok());
	await sent;
	assert.equal(project().sections.running.length, 0);
});
