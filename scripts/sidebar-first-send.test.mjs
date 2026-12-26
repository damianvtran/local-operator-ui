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
		export {statusLabelText, statusSpokenText, sessionStatusMark} from "./src/renderer/src/features/chat/components/chat-session-status";
		export {t} from "@shared/i18n";
		export {currentSessionRowId, untargetedDraftRows} from "./src/renderer/src/features/chat/draft-rows";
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
	__setFirstSendTitleRefetchTimersForTests,
	admitChatDraft,
	noteAdmissionAccepted,
	useCanonicalSessionsStore: store,
	FIRST_SEND,
	sidebarFirstSends,
	sectionRows,
	pageOrder,
	firstSendTitle,
	sessionStart,
	resolveChatTitle,
	statusLabelText,
	statusSpokenText,
	sessionStatusMark,
	t,
	openerLabel,
	runningOrderMs,
	currentSessionRowId,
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
	__setFirstSendTitleRefetchTimersForTests?.(null);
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
				firstSendTitle(row[FIRST_SEND], row) ??
					conversationTitleForDisplay(row.title),
			]),
		),
		...draftsOnly.map((row) => ["drafts", row.title]),
	];
}

test("only an unbound active draft selects the pending first-send row", () => {
	const key = "draft";
	const drafts = { [key]: { pending: true } };
	assert.equal(currentSessionRowId(key, drafts, B, key), key);
	assert.equal(currentSessionRowId(key, {}, B, key), undefined);
	assert.equal(currentSessionRowId(null, drafts, B, key), B);
	assert.equal(currentSessionRowId(null, drafts, undefined, key), undefined);
	drafts[key].sessionId = A;
	assert.equal(currentSessionRowId(key, drafts, B, key), A);
});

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

async function admitted() {
	const first = press();
	await create(A);
	messages[0].resolve(ok());
	assert.equal(await first.sent, A);
	return first;
}

function holdHead() {
	const gate = Promise.withResolvers();
	list = gate.promise;
	const read = state().fetchSessions();
	return (sessions, extra = {}) => {
		gate.resolve(ok({ sessions, ...extra }));
		return read;
	};
}

test("a post-admission list started before busy cannot prove a return to rest", async () => {
	await admitted();
	const answer = holdHead();
	state().applySessionStatus(
		A,
		{ code: "busy", label: "Working" },
		1,
		"fixture",
	);
	await answer([owner(A, "recent")]);
	assert.deepEqual(rail(), [["running", "New chat"]]);
	// A draft publication after this answer isn't a fresh status either.
	state().stageDraft(undefined, true);
	assert.deepEqual(rail(), [["running", "New chat"]]);
	await publish(owner(A, "busy", text));
	assert.deepEqual(rail(), [["running", "New chat"]]);
	await publish(owner(A, "idle", title));
	assert.deepEqual(rail(), [["today", title]]);
});

test("an unstamped row refresh is not a new status frame", async () => {
	await admitted();
	state().applySessionStatus(
		A,
		{ code: "busy", label: "Working" },
		1,
		"fixture",
	);
	state().upsertSession({
		session_id: A,
		status: { code: "idle", label: "Idle" },
	});
	assert.deepEqual(rail(), [["running", "New chat"]]);
	state().applySessionStatus(A, { code: "idle", label: "Idle" }, 2, "fixture");
	assert.deepEqual(rail(), [["today", "New chat"]]);
	assert.deepEqual(state().firstSends, {});
});

test("a starting row describes the press, not a pre-busy Idle label", async () => {
	await admitted();
	await publish(owner(A, "idle"));
	const row = project().sections.running[0];
	assert.equal(statusLabelText(row), t("ui.chat.header.starting_session"));
	assert.equal(
		statusSpokenText(row, 0, sessionStatusMark(row)),
		statusLabelText(row),
	);
	assert.equal(
		statusLabelText(state().sessionsById[A]),
		"idle",
		"owner status is untouched",
	);
	await publish(owner(A, "approval"));
	assert.equal(statusLabelText(project().sections.running[0]), "approval");
});

test("a truncated head cannot evict a bound start after navigation and HTTP", async () => {
	await admitted();
	state().setActiveSession(B);
	const answer = holdHead();
	await answer(
		Array.from({ length: 50 }, (_, i) =>
			owner(String(i).padStart(12, "0"), "idle", `Chat ${i}`),
		),
		{ truncated: true },
	);
	assert.equal(state().head.complete, false);
	assert.equal(project().sections.running[0]?.session_id, A);
	await publish(owner(A, "busy", text));
	assert.deepEqual(rail(), [["running", "New chat"]]);
	await publish();
	assert.deepEqual(state().firstSends, {});
	assert.deepEqual(rail(), []);
});

test("completion cannot undo a journalled title after a late provisional list", async () => {
	await admitted();
	await publish(owner(A, "busy", text));
	const answer = holdHead();
	state().upsertSession({ session_id: A, title });
	await answer([owner(A, "busy", text)]);
	assert.deepEqual(rail(), [["running", title]]);
	state().applySessionStatus(
		A,
		{ code: "complete", label: "Complete" },
		1,
		"fixture",
	);
	assert.deepEqual(rail(), [["today", title]]);
	assert.deepEqual(state().firstSends, {});
	const row = state().sessionsById[A];
	assert.equal(row.title, text, "raw catalogue name is not overwritten");
	assert.equal(
		resolveChatTitle({
			firstSendTitle: firstSendTitle(undefined, row),
			catalogueTitle: row.title,
		}),
		title,
	);
	assert.equal(
		JSON.stringify(row).includes(title),
		false,
		"the display guard never serializes",
	);
	await publish(owner(A, "complete"));
	assert.deepEqual(rail(), [["today", title]]);
	await publish(owner(A, "complete", title));
	assert.deepEqual(rail(), [["today", title]]);
	state().upsertSession({ session_id: A, title: text });
	assert.deepEqual(
		rail(),
		[["today", text]],
		"explicitly choosing the opener is a rename",
	);
});

test("a steer can move the row without giving the opener title authority", async () => {
	await admitted();
	await publish({ ...owner(A, "busy", text), last_user_at: 100 });
	const steer = admitChatDraft(
		`send:${A}`,
		{
			text: "Add a trellis",
			cwd: "/fixture",
			attachments: [],
			images: [],
			mode: "steer",
		},
		A,
	);
	messages[1].resolve(ok());
	await steer;
	await publish({ ...owner(A, "busy", text), last_user_at: 110 });
	assert.equal(runningOrderMs(project().sections.running[0]), 110000);
	assert.deepEqual(rail(), [["running", "New chat"]]);
	await publish(owner(A, "complete", text));
	assert.deepEqual(rail(), [["today", "New chat"]]);
	await publish(owner(A, "complete", title));
	assert.deepEqual(rail(), [["today", title]]);
});

test("a fast completion can precede naming; an unnamed terminal error can fall back", async () => {
	await admitted();
	await publish(owner(A, "busy", text));
	state().applySessionStatus(
		A,
		{ code: "complete", label: "Complete" },
		1,
		"fixture",
	);
	assert.deepEqual(rail(), [["today", "New chat"]]);
	assert.deepEqual(state().firstSends, {});
	state().upsertSession({ session_id: A, title });
	assert.deepEqual(rail(), [["today", title]]);
	await publish(owner(A, "complete", text));
	assert.deepEqual(rail(), [["today", title]]);
	const next = press();
	await create(B, 1);
	messages[1].resolve(ok());
	await next.sent;
	await publish(owner(B, "error", text));
	assert.deepEqual(rail(), [["today", text]]);
	assert.deepEqual(state().firstSends, {});
});

function expectFirstChat(section, name) {
	assert.deepEqual(rail(), [[section, name]]);
	const row = state().sessionsById[A];
	assert.equal(
		resolveChatTitle({
			firstSendTitle: firstSendTitle(sessionStart(state().firstSends, A), row),
			catalogueTitle: row.title,
		}),
		name,
	);
}

for (const timing of ["before", "after"]) {
	test(`a live title arriving ${timing} the reply refresh is the only rename`, async () => {
		await admitted();
		await publish(owner(A, "busy", text));
		const frame = (code, revision) =>
			state().applySessionStatus(A, { code, label: code }, revision, "fixture");
		frame("busy", 1);
		expectFirstChat("running", "New chat");
		const attention = {
			conversation_id: `session/${A}`,
			completion_token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			anchor_id: "row-1",
			kind: "complete",
			unseen: true,
			revision: [1, 1],
		};
		state().applyAttention(A, attention);
		assert.equal(
			state().sessionsById[A].attention?.completion_token,
			attention.completion_token,
		);
		expectFirstChat("running", "New chat");
		frame("complete", 2);
		expectFirstChat("today", "New chat");
		assert.deepEqual(state().firstSends, {});
		const reply = {
			...owner(A, "complete", text),
			attention,
			preview: "Your seed list is ready.",
			status_epoch: "fixture",
			status_revision: 2,
		};
		const refresh = holdHead();
		const name = () => state().upsertSession({ session_id: A, title });
		if (timing === "before") name();
		const expected = timing === "before" ? title : "New chat";
		expectFirstChat("today", expected);
		await refresh([reply]);
		expectFirstChat("today", expected);
		await publish(reply);
		expectFirstChat("today", expected);
		frame("idle", 3);
		assert.equal(state().sessionsById[A].status.code, "idle");
		expectFirstChat("today", expected);
		await publish({
			...reply,
			...owner(A, "attached", text),
			status_revision: 4,
		});
		assert.equal(state().sessionsById[A].status.code, "attached");
		expectFirstChat("today", expected);
		if (timing === "after") name();
		expectFirstChat("today", title);
		await publish({ ...reply, name: title });
		expectFirstChat("today", title);
		state().setActiveSession(B);
		await publish(reply);
		expectFirstChat("today", title);
	});
}

test("a completed unnamed chat falls back on leaving, not on a reply refresh", async () => {
	await admitted();
	await publish(owner(A, "complete", text));
	assert.equal(state().activeSessionId, A);
	expectFirstChat("today", "New chat");
	await publish({ ...owner(A, "complete", text), preview: "Order confirmed" });
	expectFirstChat("today", "New chat");
	assert.deepEqual(state().firstSends, {});
	const trace = [];
	const unsubscribe = store.subscribe(() => trace.push(rail()));
	state().setActiveSession(B);
	unsubscribe();
	assert.deepEqual(trace, [[["today", text]]]);
	state().setActiveSession(A);
	expectFirstChat("today", text);
});

test("an unnamed interruption after placement retires the guard immediately", async () => {
	await admitted();
	await publish(owner(A, "busy", text));
	await publish({ ...owner(A, "idle", text), preview: "Partial reply" });
	expectFirstChat("today", "New chat");
	state().applySessionStatus(
		A,
		{ code: "interrupted", label: "Interrupted" },
		1,
		"fixture",
	);
	expectFirstChat("today", text);
	await publish(owner(A, "idle", text));
	expectFirstChat("today", text);
});

test("staging another draft only releases an unnamed chat once it rests", async () => {
	await admitted();
	await publish(owner(A, "busy", text));
	state().stageDraft(undefined, true);
	expectFirstChat("running", "New chat");
	await publish(owner(A, "complete", text));
	expectFirstChat("today", text);
});

test("a cold marker waits for its create reply without adopting another session", async () => {
	const previous = owner(B, "recent");
	const others = [
		previous,
		owner("cccccccccccc", "recent", text),
		{ ...owner("dddddddddddd", "recent"), created_at: 100 },
		{ ...owner("eeeeeeeeeeee", "recent"), preview: "Existing answer" },
		{ ...owner("ffffffffffff", "recent"), locality: "remote" },
		{
			...owner("111111111111", "recent"),
			binding: { team: "other", agent: null },
		},
	];
	const today = () =>
		project()
			.sections.today.map((row) => row.session_id)
			.sort();
	const expected = others.map((row) => row.id).sort();
	await publish(previous);
	const send = press();
	await publish(owner(A, "recent"), ...others);
	assert.ok(state().sessionsById[A], "the owner row remains in the catalogue");
	assert.equal(state().firstSends[send.requestId].sessionId, undefined);
	assert.equal(project().sections.running[0].session_id, send.key);
	assert.deepEqual(today(), expected);
	await create(A);
	assert.equal(project().sections.running[0].session_id, A);
	assert.deepEqual(today(), expected);
	messages[0].resolve(ok());
	await send.sent;
});

test("two cold creates bind only on their own replies; refusal releases unclaimed markers", async () => {
	const first = press();
	const second = press();
	await publish(owner(A, "recent"), owner(B, "recent"));
	assert.equal(project().sections.today.length, 0);
	await create(B, 1);
	assert.equal(project().sections.running.length, 2);
	assert.equal(state().firstSends[second.requestId].sessionId, B);
	assert.equal(state().firstSends[first.requestId].sessionId, undefined);
	creates[0].resolve(refused);
	await assert.rejects(first.sent);
	assert.deepEqual(
		project().sections.today.map((row) => row.session_id),
		[A],
	);
	messages[0].resolve(ok());
	await second.sent;
});

for (const kind of ["team", "agent"]) {
	test(`the selected ${kind} header agrees with its row on press, not just after create`, async () => {
		const key = state().stageDraft({ kind, name: "garden" });
		const header = () => {
			const draft = state().drafts[key];
			const start = sessionStart(state().firstSends, draft.sessionId, draft);
			return resolveChatTitle({
				draftKey: key,
				draftTarget: "Garden",
				draftSessionId: draft.sessionId,
				firstSendTitle: start && firstSendTitle(start),
			});
		};
		assert.equal(header(), "New chat with Garden");
		const send = press(key);
		assert.equal(header(), rail()[0][1]);
		await create(A);
		assert.equal(header(), rail()[0][1]);
		messages[0].resolve(ok());
		await send.sent;
	});
}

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

/* ------------------------------------------------------ delayed naming */

function installFakeTitleTimers() {
	let now = 1_000_000;
	let seq = 1;
	const tasks = new Map();
	__setFirstSendTitleRefetchTimersForTests?.({
		now: () => now,
		setTimeout: (cb, ms) => {
			const id = seq++;
			tasks.set(id, { cb, at: now + Math.max(0, ms) });
			return id;
		},
		clearTimeout: (id) => {
			tasks.delete(id);
		},
	});
	return {
		tasks,
		async advance(ms) {
			const target = now + ms;
			for (;;) {
				const due = [...tasks.entries()]
					.filter(([, task]) => task.at <= target)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				const [id, task] = due;
				tasks.delete(id);
				now = task.at;
				task.cb();
				for (let i = 0; i < 12; i += 1)
					await new Promise((resolve) => setImmediate(resolve));
			}
			now = target;
			for (let i = 0; i < 12; i += 1)
				await new Promise((resolve) => setImmediate(resolve));
		},
	};
}

function labelFor(id) {
	const row = sidebarFirstSends(
		state().sessions,
		state().firstSends,
		true,
	).rows.find((r) => r.session_id === id);
	if (!row) return undefined;
	return (
		firstSendTitle(row[FIRST_SEND], row) ??
		conversationTitleForDisplay(row.title)
	);
}

test("catalogue invalidation refetches update an unselected Running session's title without clicking it", async () => {
	const fs = await import("node:fs");
	const feedSrc = fs.readFileSync(
		"src/renderer/src/shared/hooks/use-desktop-feed.ts",
		"utf8",
	);
	const sidebarSrc = fs.readFileSync(
		"src/renderer/src/features/chat/components/chat-sidebar.tsx",
		"utf8",
	);
	// Verify the feed `catalogue` frame -> catalogueRevision -> sidebar refetch chain.
	assert.match(
		feedSrc,
		/frame\.type === "catalogue"\)[\s\S]{0,300}sub\.setCatalogueRevision\(next\)/,
	);
	assert.match(
		sidebarSrc,
		/feed\.catalogueRevision === prev\) return;[\s\S]{0,250}void refreshCatalogue\(\)/,
	);

	const timers = installFakeTitleTimers();
	try {
		list = [owner(B, "busy", "B chat")];
		await publish(list[0]);
		store.setState({ activeSessionId: B, activeDraftKey: null });
		const { sent } = press();
		await create(A);
		for (let i = 0; i < 20 && messages.length === 0; i += 1) await tick();
		state().applySessionStatus(
			A,
			{ code: "busy", label: "busy" },
			1,
			"e-title",
		);
		list = [owner(B, "busy", "B chat"), owner(A, "busy", "")];
		await state().fetchSessions();
		await tick();
		assert.equal(
			labelFor(A),
			t("ui.chat.header.new_chat"),
			"placeholder initially shown",
		);
		assert.equal(state().activeSessionId, B, "A remains unselected");

		// `catalogue` frame on DesktopFeed -> sidebar refreshCatalogue -> fetchSessions.
		list = [owner(B, "busy", "B chat"), owner(A, "busy", title)];
		await state().fetchSessions();
		assert.equal(
			labelFor(A),
			title,
			"catalogue refetch updates A's label without opening A",
		);
		assert.equal(
			state().activeSessionId,
			B,
			"A still not selected after rename lands",
		);
		assert.ok(state().sessionsById[B], "B stays in sidebar");

		messages[0].resolve(ok({ status: "admitted" }));
		await sent;
	} finally {
		__setFirstSendTitleRefetchTimersForTests?.(null);
	}
});

test("bounded follow-up refetches at ~4s/~12s resolve placeholder, mask opener, then stop", async () => {
	const timers = installFakeTitleTimers();
	try {
		list = [owner(B, "busy", "B chat")];
		await publish(list[0]);
		store.setState({ activeSessionId: B, activeDraftKey: null });
		const { sent } = press();
		await create(A);
		for (let i = 0; i < 20 && messages.length === 0; i += 1) await tick();
		state().applySessionStatus(
			A,
			{ code: "busy", label: "busy" },
			1,
			"e-follow",
		);
		list = [owner(B, "busy", "B chat"), owner(A, "busy", "")];
		await state().fetchSessions();
		// Count only sessions.list reads after settling initial create/read burst.
		const realRequest = window.api.desktop.request;
		let timerReads = 0;
		window.api.desktop.request = (req) => {
			if (req.op === "sessions.list") timerReads += 1;
			return realRequest(req);
		};
		assert.equal(labelFor(A), t("ui.chat.header.new_chat"));

		// Before 4s: no timer-driven refetch yet.
		await timers.advance(3_990);
		assert.equal(timerReads, 0, "no fast polling before the 4s slot");

		// At 4s the backend's fallback name is still the OPENER: anti-opener mask holds.
		list = [owner(B, "busy", "B chat"), owner(A, "busy", openerLabel(text))];
		await timers.advance(10);
		assert.equal(timerReads, 1, "one coalesced read at ~4s");
		assert.equal(
			labelFor(A),
			t("ui.chat.header.new_chat"),
			"opener quote is still masked as a title",
		);

		// At ~12s the distinct title lands in the second (and last) follow-up read.
		list = [owner(B, "busy", "B chat"), owner(A, "busy", title)];
		await timers.advance(8_000);
		assert.equal(timerReads, 2, "second and final follow-up read at ~12s");
		assert.equal(labelFor(A), title, "12s follow-up updates A's label");
		assert.equal(state().activeSessionId, B, "B remains selected");

		// Bounded: no further reads ever once resolved (and no timer left for A).
		await timers.advance(60_000);
		assert.equal(timerReads, 2, "no continuous polling after title resolves");
		assert.equal(
			timers.tasks.size,
			0,
			"timer registry empty after title resolves",
		);

		messages[0].resolve(ok({ status: "admitted" }));
		await sent;
		window.api.desktop.request = realRequest;
	} finally {
		__setFirstSendTitleRefetchTimersForTests?.(null);
	}
});

test("placeholder refetch cancels on early title, row failure, and test reset", async () => {
	const timers = installFakeTitleTimers();
	try {
		const realRequest = window.api.desktop.request;
		let timerReads = 0;
		window.api.desktop.request = (req) => {
			if (req.op === "sessions.list") timerReads += 1;
			return realRequest(req);
		};
		const { sent } = press();
		await create(A);
		for (let i = 0; i < 20 && messages.length === 0; i += 1) await tick();
		state().applySessionStatus(
			A,
			{ code: "busy", label: "busy" },
			1,
			"e-cancel",
		);
		list = [owner(A, "busy", "")];
		await state().fetchSessions();
		timerReads = 0;
		await timers.advance(1_000);
		list = [owner(A, "busy", title)];
		await state().fetchSessions(); // title arrives before the 4s slot
		const readsAtTitle = timerReads;
		await timers.advance(30_000);
		assert.equal(
			timerReads,
			readsAtTitle,
			"pending 4s/12s timers cancelled once title landed",
		);
		assert.equal(labelFor(A), title);

		messages[0].resolve(ok({ status: "admitted" }));
		await sent;
		window.api.desktop.request = realRequest;
	} finally {
		__setFirstSendTitleRefetchTimersForTests?.(null);
	}
});

test("exhausted placeholder refetch budget does not restart on unrelated catalogue updates", async () => {
	const timers = installFakeTitleTimers();
	const realRequest = window.api.desktop.request;
	let timerReads = 0;
	let manualReads = 0;
	window.api.desktop.request = (req) => {
		if (req.op === "sessions.list") timerReads += 1;
		return realRequest(req);
	};
	try {
		list = [owner(B, "busy", "B chat")];
		await publish(list[0]);
		store.setState({ activeSessionId: B, activeDraftKey: null });
		const { sent } = press();
		await create(A);
		for (let i = 0; i < 20 && messages.length === 0; i += 1) await tick();
		state().applySessionStatus(
			A,
			{ code: "busy", label: "busy" },
			1,
			"e-budget",
		);
		list = [owner(B, "busy", "B chat"), owner(A, "busy", "")];
		await state().fetchSessions();
		timerReads = 0;
		assert.equal(labelFor(A), t("ui.chat.header.new_chat"));

		await timers.advance(4_000);
		assert.equal(timerReads, 1, "one fallback read at ~4s");
		list = [owner(B, "busy", "B chat"), owner(A, "busy", "")];
		await timers.advance(8_000);
		assert.equal(timerReads, 2, "second and last fallback read at ~12s");
		assert.equal(
			labelFor(A),
			t("ui.chat.header.new_chat"),
			"claim is still unresolved after both budgeted reads",
		);
		assert.equal(
			timers.tasks.size,
			0,
			"no timer is armed once the claim's budget is spent",
		);

		// Three unrelated catalogue/store updates while A stays unresolved must
		// neither re-arm a timer nor trigger another read across later windows.
		for (let round = 1; round <= 3; round += 1) {
			list = [owner(B, "busy", `B chat ${round}`), owner(A, "busy", "")];
			manualReads += 1;
			await state().fetchSessions();
			store.setState({ sessions: [...state().sessions] });
			const baselineReads = timerReads;
			assert.equal(
				timers.tasks.size,
				0,
				`unrelated update ${round} arms no new fallback timer`,
			);
			await timers.advance(30_000);
			assert.equal(
				timerReads,
				baselineReads,
				`unrelated update ${round} triggers no extra fallback reads`,
			);
		}
		assert.equal(
			timerReads - manualReads,
			2,
			"timer-driven fallback reads stay at two",
		);

		// Resolving the title keeps timers clear and releases the claim's entry.
		list = [owner(B, "busy", "B chat 3"), owner(A, "busy", title)];
		manualReads += 1;
		await state().fetchSessions();
		const resolvedReads = timerReads;
		assert.equal(labelFor(A), title, "resolved title is shown");
		await timers.advance(60_000);
		assert.equal(
			timerReads,
			resolvedReads,
			"no further fallback reads after title resolves",
		);
		assert.equal(timers.tasks.size, 0, "no pending refetch timer remains");

		messages[0].resolve(ok({ status: "admitted" }));
		await sent;
	} finally {
		window.api.desktop.request = realRequest;
		__setFirstSendTitleRefetchTimersForTests?.(null);
	}
});
