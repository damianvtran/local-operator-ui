import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const calls = [];
const echoes = new Set();
const inputByConversation = { root: { currentInput: "main draft" } };
const store = {
	activeSessionId: "root",
	sessionsById: { root: { title: "Parent title" } },
	inputByConversation,
	setComposerText(id, text) {
		inputByConversation[id] = { currentInput: text };
	},
	fetchSessions() {
		calls.push({ op: "refresh" });
	},
};
let request;
globalThis.sideFixtures = {
	desktopResult: async (args) => {
		calls.push(args);
		return request(args);
	},
	userFacingMessage: (_error, fallback) => fallback,
	useCanonicalSessionsStore: { getState: () => store },
	useConversationInputStore: { getState: () => store },
	paintPendingSend: (id, entry) => echoes.add(`${id}:${entry.id}`),
	replacePendingSendText: (id, requestId) =>
		assert.ok(echoes.has(`${id}:${requestId}`)),
	settlePendingSend: (id, requestId) => echoes.delete(`${id}:${requestId}`),
	retractLocalEcho: (id, requestId) => {
		echoes.delete(`${id}:${requestId}`);
		return "retracted";
	},
};
globalThis.localStorage = {
	getItem: () => null,
	setItem: () => {},
	removeItem: () => {},
};
const FIXTURE_IMPORT =
	/^@shared\/(?:api\/local-operator\/desktop-api|store\/(?:canonical-sessions|conversation-input)-store|hooks\/use-canonical-session)$/;
const ALL = /.*/;
const bundle = await build({
	stdin: {
		contents: `
        export * from "./src/renderer/src/features/chat/side-conversations";
        export { EMPTY_TRANSCRIPT, appendPendingUser } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
        export * from "./src/renderer/src/features/chat/components/slash-local-commands";
        export * from "./src/renderer/src/features/chat/components/slash-submit";
        export * from "./src/renderer/src/shared/store/canvas-store";
    `,
		resolveDir: root,
		loader: "ts",
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	alias: {
		"@features": resolve(root, "src/renderer/src/features"),
		"@shared/i18n": resolve(root, "src/i18n"),
		"@shared": resolve(root, "src/renderer/src/shared"),
	},
	plugins: [
		{
			name: "side-boundaries",
			setup(build) {
				build.onResolve({ filter: FIXTURE_IMPORT }, (args) => ({
					path: args.path,
					namespace: "fixtures",
				}));
				build.onLoad({ filter: ALL, namespace: "fixtures" }, () => ({
					contents: `export const {${Object.keys(globalThis.sideFixtures).join(",")}} = globalThis.sideFixtures;`,
				}));
			},
		},
	],
});
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const {
	startSideConversation,
	sendSideMessage,
	promoteSideConversation,
	listSideConversations,
	useSideAdmissions,
	withSideConversation,
	planSlashSubmission,
	argumentShapeVocabulary,
	prefixingVocabulary,
	useCanvasStore,
} = mod;

test("the composer consumes both spellings before prompt/steer delivery, but leaves the old catalogue intact", () => {
	const commands = [
		{
			name: "btw",
			aliases: [],
			description: "off record",
			consumes_prompt: true,
			prefixes_text: true,
			arguments: "none",
			argument_shape: "any",
			argument_words: [],
		},
	];
	const registry = withSideConversation(commands, true, "Side conversation");
	assert.equal(registry[0].description, "Side conversation");
	assert.equal(withSideConversation(commands, false, "unused"), commands);
	assert.deepEqual(commands[0].aliases, []);
	const names = new Set([registry[0].name, ...registry[0].aliases]);
	for (const word of ["btw", "bytheway"])
		for (const args of ["", "what does that mean?"]) {
			const draft = `/${word} ${args}`.trim();
			const plan = planSlashSubmission({
				draft,
				caret: draft.length,
				enabled: true,
				commandNames: names,
				promptCommands: names,
				argumentShapes: argumentShapeVocabulary(registry),
				prefixingCommands: prefixingVocabulary(registry),
			});
			assert.equal(plan.kind, "whole");
			assert.equal(plan.command.name, word);
			assert.equal(plan.command.args, args);
		}
});

test("open, retry in the same child, branch, close, reopen and promote without touching main", async () => {
	let next = 0;
	let fail = true;
	const rows = [];
	const visibility = [];
	mod.registerRightCanvasOpenHandler((open) => visibility.push(open));
	request = ({ op, sessionId }) => {
		if (op === "sessions.side.create") {
			const data = {
				type: "side_snapshot",
				session_id: `child-${++next}`,
				parent_id: sessionId,
				cut_entry_id: `cut-${next}`,
			};
			rows.push({ ...data, title: "Parent title" });
			return { data };
		}
		if (op === "sessions.side.list") {
			const family = new Set([sessionId]);
			const branches = rows.filter((row) => {
				if (!family.has(row.parent_id)) return false;
				family.add(row.session_id);
				return true;
			});
			return { data: { branches } };
		}
		if (op === "sessions.side.promote")
			return { data: { type: "side_promoted", session_id: sessionId } };
		if (op === "sessions.message" && !fail) return {};
		throw new Error(op);
	};
	const first = await startSideConversation("root", "root", "question");
	assert.equal(visibility.at(-1), true);
	assert.equal(first.title, "question");
	assert.equal(calls[1].sessionId, first.sessionId);
	assert.equal(calls[1].text, "question");
	assert.equal(inputByConversation[first.sessionId].currentInput, "question");
	assert.ok(useSideAdmissions.getState()[first.sessionId].error);
	assert.equal(echoes.size, 0);
	fail = false;
	await sendSideMessage(first.sessionId, "question");
	assert.equal(calls[1].requestId, calls[2].requestId);
	assert.equal(inputByConversation[first.sessionId].currentInput, "");
	await sendSideMessage(first.sessionId, "more");
	assert.notEqual(calls[2].requestId, calls[3].requestId);
	const sibling = await startSideConversation("root", "root");
	const nested = await startSideConversation("root", first.sessionId);
	assert.equal(nested.parentId, first.sessionId);
	const canvas = () => useCanvasStore.getState();
	assert.equal(canvas().conversations.root.activeTabId, nested.id);
	const deep = await startSideConversation("root", nested.sessionId);
	canvas().closeCanvasTab("root", nested.id);
	canvas().closeCanvasTab("root", first.id);
	const history = await listSideConversations("root");
	const { title, ...savedFirst } = first;
	assert.equal(title, "question");
	assert.deepEqual(history, [savedFirst, sibling, nested, deep]);
	canvas().openCanvasTab("root", history[0]);
	assert.equal(canvas().conversations.root.tabs.length, 3);
	await promoteSideConversation("root", first);
	assert.equal(calls.at(-2).sessionId, first.sessionId);
	assert.equal(calls.at(-1).op, "refresh");
	assert.deepEqual(canvas().conversations.root.tabs, [sibling]);
	assert.deepEqual(canvas().conversations[first.sessionId].tabs, [deep]);
	assert.equal(store.activeSessionId, "root");
	assert.equal(inputByConversation.root.currentInput, "main draft");
	assert.equal(
		calls.filter(
			(c) => c.op === "sessions.message" && c.sessionId !== first.sessionId,
		).length,
		0,
	);
});

test("an unresolved create coalesces, retries a lost receipt once, then allows another intentional fork", async () => {
	calls.length = 0;
	const lost = Promise.withResolvers();
	const ids = new Map();
	let first = true;
	request = ({ op, sessionId, requestId }) => {
		if (op === "sessions.message") return {};
		assert.equal(op, "sessions.side.create");
		if (!ids.has(requestId)) ids.set(requestId, `retry-${ids.size}`);
		if (first) {
			first = false;
			return lost.promise;
		}
		return {
			data: {
				type: "side_snapshot",
				session_id: ids.get(requestId),
				parent_id: sessionId,
				first_child_seq: 7,
			},
		};
	};
	const start = () => startSideConversation("retry", "retry", "same");
	const pending = start();
	assert.equal(start(), pending);
	assert.equal(calls.length, 1);
	lost.reject(new Error("lost response"));
	await assert.rejects(pending);
	const [a, b] = await Promise.all([start(), start()]);
	assert.equal(a, b);
	assert.equal(a.firstChildSeq, 7);
	assert.equal(ids.size, 1);
	assert.deepEqual(
		calls.map((call) => call.op),
		["sessions.side.create", "sessions.side.create", "sessions.message"],
	);
	assert.notEqual((await start()).sessionId, a.sessionId);
	assert.equal(ids.size, 2);
});

for (const staged of [false, true]) {
	test(`background snapshot and promotion leave global canvas alone (draft: ${staged})`, async () => {
		const visibility = [];
		mod.registerRightCanvasOpenHandler((open) => visibility.push(open));
		const root = `background-${staged}`;
		store.activeSessionId = root;
		const ready = Promise.withResolvers();
		request = ({ op, sessionId }) => {
			if (op === "sessions.side.create") return ready.promise;
			if (op === "sessions.side.list") return { data: { branches: [] } };
			return { data: { type: "side_promoted", session_id: sessionId } };
		};
		const pending = startSideConversation(root, root);
		if (staged) store.activeDraftKey = "new";
		else store.activeSessionId = "elsewhere";
		ready.resolve({
			data: {
				type: "side_snapshot",
				session_id: `child-${root}`,
				parent_id: root,
			},
		});
		const tab = await pending;
		assert.equal(mod.sideRootIsCurrent(root), false);
		await promoteSideConversation(root, tab);
		assert.deepEqual(visibility, []);
		store.activeSessionId = "root";
		store.activeDraftKey = null;
	});
}

const history = (records, hasMore = false) => ({
	...mod.EMPTY_TRANSCRIPT,
	records,
	hasMore,
	index: new Map(records.map((record, i) => [record.id, i])),
});
const inherited = [
	{
		kind: "user",
		id: "parent-question",
		journalSeq: 0,
		text: "parent",
		images: [],
	},
	{ kind: "assistant", id: "answer", journalSeq: 1 },
	{ kind: "tool", id: "tool:call", sourceEntryId: "result", journalSeq: 2 },
];
const side = mod.createSideCanvasTab(
	"child",
	"parent",
	"session_state",
	undefined,
	4,
);
test("invisible cuts and reduced tool IDs do not leak inherited turns; pages wholly after the cut stay pageable", () => {
	const child = { kind: "user", id: "own", journalSeq: 4 };
	const source = history([...inherited, child], true);
	for (const cutEntryId of ["session_state", "result"]) {
		const { transcript, atCut } = mod.sideTranscript(source, {
			...side,
			cutEntryId,
		});
		assert.deepEqual(transcript.records, [child]);
		assert.equal(transcript.index.get("own"), 0);
		assert.equal(atCut, true);
		assert.equal(transcript.hasMore, false);
	}
	assert.equal(source.records.length, 4);
	assert.equal(source.index.get("own"), 3);
	assert.deepEqual(
		mod.sideTranscript(history(inherited), side).transcript.records,
		[],
	);
	assert.equal(mod.sideTranscript(history([child], true), side).atCut, false);
	assert.deepEqual(
		mod.sideTranscript(
			history(inherited.map(({ journalSeq, ...row }) => row)),
			side,
		).transcript.records,
		[],
	);
});

test("one local bubble survives cold replacement and HTTP acceptance until the owner paints its id", async () => {
	const post = Promise.withResolvers();
	request = () => post.promise;
	store.setComposerText("child", "question");
	const sent = sendSideMessage("child", "question");
	assert.equal(inputByConversation.child.currentInput, "");
	const admission = () => useSideAdmissions.getState().child;
	const id = admission().requestId;
	const seeded = mod.appendPendingUser(
		mod.EMPTY_TRANSCRIPT,
		id,
		"question",
		[],
	);
	for (const source of [seeded, history(inherited), mod.EMPTY_TRANSCRIPT]) {
		const view = mod.sideTranscript(source, side, admission());
		assert.equal(view.starting, true);
		assert.deepEqual(
			view.transcript.records.map((r) => r.text),
			["question"],
		);
		assert.equal(view.transcript.index.get(id), 0);
	}
	store.setComposerText("child", "next draft");
	post.resolve({});
	await sent;
	assert.equal(inputByConversation.child.currentInput, "next draft");
	assert.equal(
		mod.sideTranscript(history(inherited), side, admission()).starting,
		true,
	);
	const echo = { id, kind: "user", text: "question", journalSeq: 4 };
	const view = mod.sideTranscript(
		history([...inherited, echo]),
		side,
		admission(),
	);
	assert.deepEqual(view.transcript.records, [echo]);
	assert.equal(view.starting, false);
	assert.equal(view.confirmed, true);
	mod.forgetSideAdmission("child", id);
	assert.equal(admission(), undefined);
});

test("an attachment-only receipt keeps its media through hydration; replacing the file starts a new receipt", async () => {
	const input = {
		attachments: ["/file.pdf", "/photo.png"],
		images: [{ digest: "a".repeat(64), mime_type: "image/png" }],
		files: [{ digest: "b".repeat(64), name: "file.pdf" }],
		mode: "prompt",
		inputMode: "mixed",
	};
	const post = Promise.withResolvers();
	request = () => post.promise;
	const sent = sendSideMessage("rich", "", input);
	const admission = useSideAdmissions.getState().rich;
	const view = mod.sideTranscript(history(inherited), side, admission);
	assert.deepEqual(
		view.transcript.records.map((row) => row.id),
		[admission.requestId],
	);
	const [row] = view.transcript.records;
	assert.equal(row.images[0].attachment, input.images[0].digest);
	assert.equal(row.documents[0].filename, "file.pdf");
	assert.equal(row.documents[0].attachment, input.files[0].digest);
	post.reject(new Error("refused"));
	assert.equal(await sent, false);
	request = () => ({});
	assert.equal(
		await sendSideMessage("rich", "", {
			...input,
			attachments: ["/different.png"],
			files: [],
		}),
		true,
	);
	const last = calls.at(-1);
	assert.notEqual(last.requestId, admission.requestId);
	assert.equal(last.files, undefined);
	assert.equal(last.inputMode, "mixed");
});

test("busy child snapshots remember a queue send before the owner registers the row", async () => {
	request = () => ({});
	await sendSideMessage("busy-child", "Also check the notes", {
		mode: "steer",
		delivery: "queue",
		images: [],
		attachments: [],
	});
	const admission = useSideAdmissions.getState()["busy-child"];
	const { transcript } = mod.sideTranscript(
		history(inherited),
		side,
		admission,
	);
	assert.deepEqual(
		transcript.records.map((row) => row.id),
		[admission.requestId],
	);
	assert.equal(transcript.records[0].busyEcho, true);
	assert.equal(calls.at(-1).delivery, "queue");
	assert.ok(!("busy" in calls.at(-1)));
	mod.forgetSideAdmission("busy-child", admission.requestId);
});

test("a deferred expansion runs in the child and an unchanged retry reuses its exact body", async () => {
	const payload = {
		mode: "prompt",
		images: [],
		attachments: [],
		beforeAdmission: async (id) => {
			assert.equal(id, "skills");
			return "expanded text";
		},
	};
	request = () => {
		throw new Error("lost reply");
	};
	assert.equal(await sendSideMessage("skills", "$task", payload), false);
	const first = calls.at(-1);
	assert.equal(first.text, "expanded text");
	request = () => ({});
	assert.equal(
		await sendSideMessage("skills", "$task", {
			...payload,
			beforeAdmission: async () => assert.fail("expanded twice"),
		}),
		true,
	);
	assert.deepEqual(calls.at(-1), first);
	const { transcript } = mod.sideTranscript(
		history(inherited),
		side,
		useSideAdmissions.getState().skills,
	);
	assert.equal(transcript.records[0].text, first.text);
});

test("a refusal never restores over a newer draft", async () => {
	const post = Promise.withResolvers();
	request = () => post.promise;
	store.setComposerText("failed", "original");
	const sent = sendSideMessage("failed", "original");
	store.setComposerText("failed", "later");
	post.reject(new Error("refused"));
	await sent;
	assert.equal(inputByConversation.failed.currentInput, "later");
	assert.ok(useSideAdmissions.getState().failed.error);
});

test("displaced receipts retain their own media and wire identity across subsequent failures and late echoes", async () => {
	const sessionId = "displaced";
	const input = {
		attachments: ["/image.png", "/report.txt"],
		images: [{ data_b64: "YWJj", mime_type: "image/png" }],
		files: [{ digest: "f".repeat(64), name: "report.txt" }],
		mode: "steer",
		delivery: "queue",
		inputMode: "typed",
		beforeAdmission: async () => "expanded first",
	};
	const failed = () => mod.useFailedSideSends.getState()[sessionId];
	const project = (source) =>
		mod.sideTranscript(
			source,
			side,
			useSideAdmissions.getState()[sessionId],
			failed(),
		);
	const presses = [];
	for (const text of ["$first", "second"]) {
		const post = Promise.withResolvers();
		request = () => post.promise;
		const sent = sendSideMessage(
			sessionId,
			text,
			text === "$first" ? input : undefined,
		);
		store.setComposerText(
			sessionId,
			text === "$first" ? "second" : "third draft",
		);
		await Promise.resolve();
		presses.push(calls.at(-1));
		post.reject(new Error("lost acknowledgement"));
		assert.equal(await sent, false);
	}
	const cold = project(history(inherited));
	assert.equal(cold.starting, false);
	assert.deepEqual(
		cold.transcript.records.map((r) => r.id),
		presses.map((p) => p.requestId),
	);
	const [first] = cold.transcript.records;
	assert.equal(first.images[0].data, "YWJj");
	assert.equal(first.documents[0].attachment, input.files[0].digest);
	const late = project(
		history([...inherited, { ...first, local: false, journalSeq: 4 }]),
	);
	assert.deepEqual(late.delivered, [first.id]);
	assert.equal(
		late.transcript.records.filter((r) => r.id === first.id).length,
		1,
	);
	request = () => ({});
	assert.equal(await mod.retrySideMessage("wrong", first.id), false);
	assert.equal(await mod.retrySideMessage(sessionId, first.id), true);
	assert.deepEqual(calls.at(-1), presses[0]);
	assert.equal(await mod.retrySideMessage(sessionId, first.id), false);
	assert.deepEqual(
		failed().map((f) => f.requestId),
		[presses[1].requestId],
	);
	assert.equal(inputByConversation[sessionId].currentInput, "third draft");
});

test("stale owner receipts never start prompts or normal forks", async () => {
	calls.length = 0;
	request = () => ({
		data: { type: "forked", session_id: "ordinary", parent_id: "root" },
	});
	await assert.rejects(startSideConversation("root", "root", "keep draft"));
	assert.deepEqual(
		calls.map((c) => c.op),
		["sessions.side.create"],
	);
});
