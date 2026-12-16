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
		inputByConversation[id] = {
			...(inputByConversation[id] ?? { replies: [], attachments: [] }),
			currentInput: text,
		};
	},
	insertInlineQuote(id, quote) {
		const row = inputByConversation[id] ?? {
			currentInput: "",
			replies: [],
			attachments: [],
		};
		const index = (row.replies?.length ?? 0) + 1;
		inputByConversation[id] = {
			...row,
			currentInput: `${row.currentInput ? `${row.currentInput} ` : ""}[Quote #${index}] `,
			replies: [...(row.replies ?? []), { ...quote, index }],
		};
	},
	clearAll(id) {
		delete inputByConversation[id];
	},
	returnInFlight(from, to) {
		const source = inputByConversation[from];
		if (!source) return;
		inputByConversation[to] = {
			...(inputByConversation[to] ?? {
				currentInput: "",
				replies: [],
				attachments: [],
			}),
			currentInput: source.inFlight?.text ?? source.currentInput ?? "",
			replies: source.inFlight?.replies ?? source.replies ?? [],
			attachments: (source.inFlight?.attachments ?? []).map((path, i) => ({
				id: `att-${i}`,
				path,
			})),
		};
		if (from !== to) delete inputByConversation[from];
	},
	settleInFlight(ids) {
		for (const id of ids) {
			if (inputByConversation[id]?.inFlight) {
				inputByConversation[id] = {
					...inputByConversation[id],
					inFlight: undefined,
				};
			}
		}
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
const persistedWrites = [];
globalThis.localStorage = {
	getItem: () => null,
	setItem: (k, v) => {
		persistedWrites.push([k, v]);
	},
	removeItem: () => {},
};
const FIXTURE_IMPORT =
	/^@shared\/(?:api\/local-operator\/desktop-api|store\/(?:canonical-sessions|conversation-input)-store|hooks\/use-canonical-session)$/;
const ALL = /.*/;
const bundle = await build({
	stdin: {
		contents: `
        export * from "./src/renderer/src/features/chat/side-conversations";
        export {
            EMPTY_TRANSCRIPT,
            appendPendingUser,
            applyEvent,
            applyHistoryPage,
            applyJournalOrderMetadata,
        } from "./src/renderer/src/features/chat/canonical/transcript-reducer";
        export {
            journalLookupIds,
            journalOrderRead,
        } from "./src/renderer/src/features/chat/canonical/journal-order";
        export {
            composerField,
            focusComposer,
            registerComposerFocus,
            registerFallbackQuoteInserter,
        } from "./src/renderer/src/features/chat/composer-field";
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
	source.fork = { at: 100, reached: true };
	for (const cutEntryId of ["session_state", "result"]) {
		const { transcript, atCut } = mod.sideTranscript(source, {
			...side,
			cutEntryId,
		});
		assert.deepEqual(transcript.records, [child]);
		assert.equal(transcript.index.get("own"), 0);
		assert.equal(
			transcript.fork,
			undefined,
			"no inherited history in a side tab",
		);
		assert.equal(atCut, true);
		assert.equal(transcript.hasMore, false);
	}
	assert.equal(
		mod.sideTranscript(source, undefined).transcript.fork,
		source.fork,
	);
	assert.equal(source.records.length, 4);
	assert.equal(source.index.get("own"), 3);
	assert.deepEqual(
		mod.sideTranscript(history(inherited), side).transcript.records,
		[],
	);
	assert.equal(mod.sideTranscript(history([child], true), side).atCut, true);
	assert.equal(
		mod.sideTranscript(history([child], true), side).transcript.hasMore,
		false,
	);
	const laterChild = { kind: "user", id: "later", journalSeq: 10 };
	assert.equal(
		mod.sideTranscript(history([laterChild], true), side).atCut,
		false,
	);
	assert.equal(
		mod.sideTranscript(history([laterChild], true), side).transcript.hasMore,
		true,
	);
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

const rawMsg = (id, role, text, ts, extra = {}) => ({
	id,
	ts,
	type: "message",
	payload: {
		kind: "message",
		role,
		content: [{ text }],
		...(role === "assistant" ? { stop_reason: "stop" } : {}),
	},
	...extra,
});

const collapsedSeg = (spanStartId, spanEndId, ts, extra = {}) => ({
	id: `seg-span:${spanStartId}`,
	segment_key: `seg:${spanStartId}`,
	first_id: spanStartId,
	span_start_id: spanStartId,
	span_end_id: spanEndId,
	first_ts: ts,
	last_ts: ts + 1,
	row_count: 3,
	paintable_count: 2,
	saw_work: true,
	is_step: true,
	closes_quietly: false,
	quiet_close_id: null,
	after_answer: false,
	completed: true,
	has_narration_rows: false,
	all_cross_session: false,
	label_kind: null,
	action_count: 2,
	failed_count: 0,
	worked_seconds: 1,
	partial: false,
	complete: true,
	cross_session_action_count: 0,
	cross_session_worked_seconds: null,
	action_buckets: [{ name: "bash", count: 2 }],
	group: null,
	internal: null,
	media: [],
	media_count: 0,
	stamp_ts: ts + 1,
	carries_turn_head: false,
	...extra,
});

test("cold building snapshot with entries and collapsed_segments after paintPendingSend keeps only btw message at top with zero leaked history", () => {
	const tab = mod.createSideCanvasTab(
		"child-building",
		"root",
		"hidden-cut",
		"My btw question",
		10,
	);
	const admission = {
		text: "My btw question",
		input: { attachments: [], images: [], mode: "prompt", inputMode: "typed" },
		requestId: "req-btw-1",
		submittedAt: 2_000_000,
		accepted: false,
		error: null,
	};
	// 1. Optimistic pending send painted BEFORE the cold `"building"` snapshot.
	let state = mod.appendPendingUser(
		mod.EMPTY_TRANSCRIPT,
		admission.requestId,
		admission.text,
		[],
		admission.submittedAt,
	);
	// 2. Cold `"building"` snapshot arrives carrying inherited parent entries and
	//    collapsed_segments with no journal_seq / first_seq / journal_generation.
	state = mod.applyHistoryPage(
		state,
		{
			condensed: true,
			condensed_state: "streaming",
			journal_order_state: "building",
			has_more: true,
			cursor_missing: false,
			entries: [
				rawMsg("p-u1", "user", "Parent prompt 1", 1000),
				rawMsg("p-a1", "assistant", "Parent answer 1", 1005),
				rawMsg("p-u2", "user", "Parent prompt 2", 1010),
				rawMsg("p-a2", "assistant", "Parent answer 2", 1015),
			],
			collapsed_segments: [collapsedSeg("p-t1", "p-t2", 1002)],
		},
		{ authoritative: true },
	);
	// Canonical transcript must NOT pin the unplaced provisional echo above loaded history.
	assert.equal(state.records.at(-1)?.id, admission.requestId);
	assert.equal(
		state.records.find((r) => r.id === admission.requestId)
			?.sourceAdmissionAnchor,
		"p-a2",
	);
	// Side conversation projection must show ONLY `[btw_message]`, zero inherited history, no Load earlier.
	const coldView = mod.sideTranscript(state, tab, admission);
	assert.deepEqual(
		coldView.transcript.records.map((r) => r.id),
		[admission.requestId],
	);
	assert.equal(coldView.atCut, true);
	assert.equal(coldView.transcript.hasMore, false);

	// 3. Partial `journal_order_ready` gives ONLY the new btw message its seq >= boundary
	//    while inherited rows and collapsed_segments STILL lack ordinals.
	const partialReady = mod.applyJournalOrderMetadata(
		state,
		{
			entries: [],
			has_more: true,
			cursor_missing: false,
			journal_generation: "g-child",
			journal_order_state: "ready",
			journal_ordinals: { [admission.requestId]: 10 },
		},
		mod.journalOrderRead(state),
	);
	const partialView = mod.sideTranscript(partialReady, tab, admission);
	assert.deepEqual(
		partialView.transcript.records.map((r) => r.id),
		[admission.requestId],
	);
	assert.equal(partialView.atCut, true);
	assert.equal(partialView.transcript.hasMore, false);

	// Even if a synthetic/peer transcript placed `btw` ahead of unindexed inherited rows
	// and collapsed_segments, `sideTranscript` must STILL refuse to leak them below it.
	const invertedSource = {
		...partialReady,
		records: [
			partialReady.records.find((r) => r.id === admission.requestId),
			...partialReady.records.filter((r) => r.id !== admission.requestId),
		],
	};
	invertedSource.index = new Map(
		invertedSource.records.map((r, i) => [r.id, i]),
	);
	const invertedView = mod.sideTranscript(invertedSource, tab, admission);
	assert.deepEqual(
		invertedView.transcript.records.map((r) => r.id),
		[admission.requestId],
	);
	assert.equal(invertedView.atCut, true);
	assert.equal(invertedView.transcript.hasMore, false);
});

test("collapsed_segment journal-order repair resolves via spanStartId, never synthetic seg-span id", () => {
	let state = mod.applyHistoryPage(
		mod.EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "streaming",
			journal_order_state: "building",
			has_more: false,
			cursor_missing: false,
			entries: [
				rawMsg("u-1", "user", "First", 1000),
				rawMsg("a-1", "assistant", "Done", 1005),
			],
			collapsed_segments: [collapsedSeg("span-start-1", "span-end-1", 1002)],
		},
		{ authoritative: true },
	);
	const segBefore = state.records.find((r) => r.kind === "collapsed_segment");
	assert.ok(segBefore);
	assert.equal(segBefore.sourceEntryId, undefined);

	const lookup = mod.journalLookupIds(state);
	assert.ok(
		lookup.includes("span-start-1"),
		`expected spanStartId in lookup: ${JSON.stringify(lookup)}`,
	);
	assert.ok(
		!lookup.includes("seg-span:span-start-1"),
		`synthetic seg-span id must never be requested: ${JSON.stringify(lookup)}`,
	);

	state = mod.applyJournalOrderMetadata(
		state,
		{
			entries: [],
			has_more: false,
			cursor_missing: false,
			journal_generation: "g-repaired",
			journal_order_state: "ready",
			journal_ordinals: {
				"u-1": 0,
				"span-start-1": 1,
				"a-1": 2,
			},
		},
		mod.journalOrderRead(state),
	);
	const segAfter = state.records.find((r) => r.kind === "collapsed_segment");
	assert.equal(segAfter.journalSeq, 1);
	assert.equal(segAfter.firstSeq, 1);
	assert.equal(segAfter.journalGeneration, "g-repaired");
	assert.equal(segAfter.sourceEntryId, undefined);
	assert.deepEqual(
		state.records.map((r) => r.id),
		["u-1", "seg-span:span-start-1", "a-1"],
	);
});

test("multi-turn side conversation before journal_order settles preserves turn 1 and reply with zero inherited history", async () => {
	const sessionId = "child-multiturn";
	const tab = mod.createSideCanvasTab(
		sessionId,
		"root",
		"hidden-cut",
		undefined,
		20,
	);
	request = () => ({});
	await sendSideMessage(sessionId, "First side prompt");
	const firstAdmission = useSideAdmissions.getState()[sessionId];
	const req1 = firstAdmission.requestId;

	let state = mod.appendPendingUser(
		mod.EMPTY_TRANSCRIPT,
		req1,
		"First side prompt",
		[],
		firstAdmission.submittedAt,
	);
	// Cold building snapshot with inherited parent rows.
	state = mod.applyHistoryPage(
		state,
		{
			condensed: true,
			condensed_state: "streaming",
			journal_order_state: "building",
			has_more: true,
			cursor_missing: false,
			entries: [
				rawMsg("parent-1", "user", "Inherited user", 1000),
				rawMsg("parent-2", "assistant", "Inherited answer", 1005),
			],
			collapsed_segments: [collapsedSeg("parent-seg-s", "parent-seg-e", 1002)],
		},
		{ authoritative: true },
	);
	// Live turn 1 echoes and assistant reply arrive before journal_order settles.
	state = mod.applyEvent(
		state,
		{
			type: "message_start",
			message: {
				id: req1,
				role: "user",
				content: [{ text: "First side prompt" }],
			},
		},
		2_000_010,
	);
	state = mod.applyEvent(
		state,
		{
			type: "message_start",
			message: {
				id: "child-a1",
				role: "assistant",
				content: [{ text: "First side reply" }],
			},
		},
		2_000_020,
	);
	state = mod.applyEvent(
		state,
		{
			type: "message_end",
			message: {
				id: "child-a1",
				role: "assistant",
				content: [{ text: "First side reply" }],
				stop_reason: "stop",
			},
		},
		2_000_030,
	);
	// Reconnect building snapshot merges durable copies over live turn 1 rows.
	state = mod.applyHistoryPage(
		state,
		{
			journal_order_state: "building",
			has_more: true,
			cursor_missing: false,
			entries: [
				rawMsg("parent-1", "user", "Inherited user", 1000),
				rawMsg("parent-2", "assistant", "Inherited answer", 1005),
				rawMsg(req1, "user", "First side prompt", 2000),
				rawMsg("child-a1", "assistant", "First side reply", 2001),
			],
		},
		{ authoritative: true },
	);

	// Send turn 2 before journal_order has settled.
	await sendSideMessage(sessionId, "Second side prompt");
	const secondAdmission = useSideAdmissions.getState()[sessionId];
	const req2 = secondAdmission.requestId;
	state = mod.appendPendingUser(
		state,
		req2,
		"Second side prompt",
		[],
		secondAdmission.submittedAt,
	);

	const view = mod.sideTranscript(state, tab, secondAdmission);
	assert.deepEqual(
		view.transcript.records.map((r) => r.id),
		[req1, "child-a1", req2],
	);
	assert.equal(view.atCut, true);
	assert.equal(view.transcript.hasMore, false);
});

test("reopening an existing side conversation while building reveals post-cut turns via visible cutEntryId (including collapsed spanEndId) and promotion reveals full history", () => {
	// 1. Visible cutEntryId on a collapsed_segment.spanEndId while unindexed (`building`).
	const tabWithSpanCut = mod.createSideCanvasTab(
		"reopen-span",
		"root",
		"cut-span-end",
		undefined,
		15,
	);
	const buildingState = mod.applyHistoryPage(
		mod.EMPTY_TRANSCRIPT,
		{
			condensed: true,
			condensed_state: "streaming",
			journal_order_state: "building",
			has_more: true,
			cursor_missing: false,
			entries: [
				rawMsg("p-u", "user", "Parent", 1000),
				rawMsg("c-u", "user", "Child Q", 2000),
				rawMsg("c-a", "assistant", "Child A", 2005),
			],
			collapsed_segments: [
				collapsedSeg("cut-span-start", "cut-span-end", 1005),
			],
		},
		{ authoritative: true },
	);
	const spanReopen = mod.sideTranscript(buildingState, tabWithSpanCut);
	assert.deepEqual(
		spanReopen.transcript.records.map((r) => r.id),
		["c-u", "c-a"],
	);
	assert.equal(spanReopen.atCut, true);
	assert.equal(spanReopen.transcript.hasMore, false);

	// 2. Invisible cutEntryId while building fails closed (zero leaked parent rows)
	//    until journal_order settles, then shows only child turns.
	const tabWithHiddenCut = mod.createSideCanvasTab(
		"reopen-hidden",
		"root",
		"session_state_hidden",
		undefined,
		15,
	);
	assert.deepEqual(
		mod.sideTranscript(buildingState, tabWithHiddenCut).transcript.records,
		[],
	);
	const settledState = mod.applyJournalOrderMetadata(
		buildingState,
		{
			entries: [],
			has_more: true,
			cursor_missing: false,
			journal_generation: "g-reopen",
			journal_order_state: "ready",
			journal_ordinals: {
				"p-u": 0,
				"cut-span-start": 1,
				"c-u": 15,
				"c-a": 16,
			},
		},
		mod.journalOrderRead(buildingState),
	);
	const settledReopen = mod.sideTranscript(settledState, tabWithHiddenCut);
	assert.deepEqual(
		settledReopen.transcript.records.map((r) => r.id),
		["c-u", "c-a"],
	);
	assert.equal(settledReopen.atCut, true);
	assert.equal(settledReopen.transcript.hasMore, false);

	// 3. Promoting to a full conversation (`tab = undefined`) shows complete parent + child history.
	const promoted = mod.sideTranscript(settledState, undefined);
	assert.deepEqual(
		promoted.transcript.records.map((r) => r.id),
		["p-u", "seg-span:cut-span-start", "c-u", "c-a"],
	);
});

test("draft side conversation opens without backend fork, stages quote, cleans up on close, and upgrades atomically on first send", async () => {
	calls.length = 0;
	mod.registerFallbackQuoteInserter((id, quote) =>
		store.insertInlineQuote(id, quote),
	);
	const rootId = "draft-root";
	store.activeSessionId = rootId;
	store.activeDraftKey = null;
	const visibility = [];
	mod.registerRightCanvasOpenHandler((open) => visibility.push(open));
	useCanvasStore.getState().resetConversationCanvas(rootId);
	useCanvasStore.getState().openCanvasTab(rootId, mod.FILES_CANVAS_TAB);

	// 1. Open draft side tab with quote -> zero backend requests!
	const draft1 = mod.openDraftSideConversation(rootId, rootId, {
		id: "q-1",
		text: "Highlighted excerpt",
		sourceRecordId: "rec-1",
	});
	assert.equal(mod.isDraftSideCanvasTab(draft1), true);
	assert.equal(draft1.sessionId, null);
	assert.equal(calls.length, 0, "opening a draft side tab must not fork");
	assert.equal(visibility.at(-1), true);
	assert.equal(
		useCanvasStore.getState().conversations[rootId].activeTabId,
		draft1.id,
	);
	const lastCanvasPersist = persistedWrites
		.filter(([k]) => k === "canvas-store")
		.at(-1)?.[1];
	if (lastCanvasPersist) {
		const parsed = JSON.parse(lastCanvasPersist);
		const persistedTabs = parsed.state?.conversations?.[rootId]?.tabs ?? [];
		assert.equal(
			persistedTabs.some((t) => t.id === draft1.id),
			false,
			"draft side tabs must never be persisted to localStorage",
		);
	}
	assert.equal(
		inputByConversation[draft1.id].replies[0].text,
		"Highlighted excerpt",
	);
	assert.equal(
		inputByConversation[draft1.id].replies[0].sourceRecordId,
		"rec-1",
	);
	assert.equal(mod.takeSideFocus(rootId, draft1), true);
	assert.equal(
		mod.takeSideFocus(rootId, draft1),
		false,
		"focus handoff is one-shot",
	);

	// 2. Non-empty draft is NOT reused; a new empty draft IS reused.
	const draft2 = mod.openDraftSideConversation(rootId, rootId);
	assert.notEqual(draft2.id, draft1.id);
	const reusedDraft2 = mod.openDraftSideConversation(rootId, rootId, {
		id: "q-2",
		text: "Second excerpt",
	});
	assert.equal(reusedDraft2.id, draft2.id);

	// 3. Closing draft2 removes its input draft and triggers zero backend calls.
	useCanvasStore.getState().closeCanvasTab(rootId, draft2.id);
	assert.equal(inputByConversation[draft2.id], undefined);
	assert.equal(calls.length, 0);

	// 4. First send failure on `sessions.side.create` preserves draft and retries with identical requestId.
	const createIds = [];
	let failCreate = true;
	request = ({ op, sessionId, requestId }) => {
		if (op === "sessions.side.create") {
			createIds.push(requestId);
			if (failCreate) throw new Error("temporary create error");
			return {
				data: {
					type: "side_snapshot",
					session_id: "forked-from-draft",
					parent_id: sessionId,
					cut_entry_id: "cut-draft",
					first_child_seq: 12,
				},
			};
		}
		if (op === "sessions.message") return {};
		throw new Error(`unexpected op ${op}`);
	};
	await assert.rejects(
		mod.submitDraftSideMessage(rootId, draft1, "Explain this quote"),
	);
	assert.ok(
		useCanvasStore
			.getState()
			.conversations[rootId].tabs.some((t) => t.id === draft1.id),
		"draft tab stays open when create fails",
	);
	assert.ok(
		inputByConversation[draft1.id],
		"draft composer content stays intact",
	);

	// Retry succeeds: reuses same idempotent create requestId, upgrades tab IN PLACE at index 1, sends message.
	failCreate = false;
	const ok = await mod.submitDraftSideMessage(
		rootId,
		draft1,
		"Explain this quote",
		{
			attachments: [],
			images: [],
			mode: "prompt",
			inputMode: "typed",
			onEchoPainted: () => {
				inputByConversation[draft1.id] = {
					currentInput: "",
					replies: [],
					attachments: [],
					inFlight: {
						text: "Explain this quote",
						attachments: [],
						replies: [],
					},
				};
			},
		},
		"Explain this quote",
	);
	assert.equal(ok, true);
	assert.equal(createIds.length, 2);
	assert.equal(createIds[0], createIds[1], "create retry reuses requestId");
	const convAfter = useCanvasStore.getState().conversations[rootId];
	assert.deepEqual(
		convAfter.tabs.map((t) => t.id),
		["files", "side:forked-from-draft"],
		"draft tab upgrades in place preserving exact tab order",
	);
	assert.equal(convAfter.activeTabId, "side:forked-from-draft");
	assert.equal(
		inputByConversation[draft1.id],
		undefined,
		"retired draft input key is cleaned up after send settles",
	);
	const sentCall = calls.find((c) => c.op === "sessions.message");
	assert.equal(sentCall.sessionId, "forked-from-draft");
	assert.equal(sentCall.text, "Explain this quote");

	store.activeSessionId = "root";
});

test("composerField/focusComposer never fall back from an explicit scope to the main composer, and mid-create draft close/switch/reject stays clean", async () => {
	calls.length = 0;
	const rootId = "race-root";
	store.activeSessionId = rootId;
	store.activeDraftKey = null;
	const visibility = [];
	mod.registerRightCanvasOpenHandler((open) => visibility.push(open));
	useCanvasStore.getState().resetConversationCanvas(rootId);
	useCanvasStore.getState().openCanvasTab(rootId, mod.FILES_CANVAS_TAB);

	// Strict scope isolation in composer-field registry (F2):
	let mainFocusCalls = 0;
	const mainNode = {
		id: "main-textarea",
		addEventListener() {},
		removeEventListener() {},
	};
	const unregisterMain = mod.registerComposerFocus(
		() => {
			mainFocusCalls += 1;
		},
		() => mainNode,
	);
	const unregisterRoot = mod.registerComposerFocus(
		() => {
			mainFocusCalls += 1;
		},
		() => mainNode,
		rootId,
	);
	try {
		assert.equal(mod.composerField(), mainNode);
		assert.equal(mod.composerField(rootId), mainNode);
		assert.equal(
			mod.composerField("side:draft:unmounted"),
			null,
			"explicit unmounted scope must return null, never main composer",
		);
		mod.focusComposer("side:draft:unmounted");
		assert.equal(
			mainFocusCalls,
			0,
			"focusComposer on unmounted explicit scope must not focus main composer",
		);

		// 1. Quote-only title hint strips <reply-to> XML (F3/D2).
		assert.equal(
			mod.draftSideTitleHint("<reply-to>generational keys</reply-to>", ""),
			"generational keys",
		);
		assert.equal(
			mod.draftSideTitleHint(
				"<reply-to>generational keys</reply-to>\n\nHow do they rotate?",
				"How do they rotate?",
			),
			"How do they rotate?",
		);

		// 2. Closing a draft tab mid-sessions.side.create (RESOLVE path):
		const draftClosed = mod.openDraftSideConversation(rootId, rootId, {
			id: "q-close",
			text: "Closed mid-create",
		});
		const draftListeners = new Map();
		const draftNode = {
			id: "draft-textarea",
			addEventListener(type, fn) {
				draftListeners.set(type, fn);
			},
			removeEventListener(type, fn) {
				if (draftListeners.get(type) === fn) draftListeners.delete(type);
			},
		};
		const prevDocument = globalThis.document;
		globalThis.document = { activeElement: draftNode };
		const unregisterDraft = mod.registerComposerFocus(
			() => {},
			() => draftNode,
			draftClosed.id,
		);

		let resolveCreate;
		request = ({ op, sessionId }) => {
			if (op === "sessions.side.create") {
				return new Promise((resolve) => {
					resolveCreate = () =>
						resolve({
							data: {
								type: "side_snapshot",
								session_id: "forked-closed",
								parent_id: sessionId,
								cut_entry_id: "cut-closed",
								first_child_seq: 5,
							},
						});
				});
			}
			if (op === "sessions.message") return {};
			throw new Error(`unexpected op ${op}`);
		};

		try {
			let echoPainted = false;
			const pendingSend = mod.submitDraftSideMessage(
				rootId,
				draftClosed,
				"<reply-to>Closed mid-create</reply-to>",
				{
					attachments: [],
					images: [],
					mode: "prompt",
					inputMode: "typed",
					onEchoPainted: () => {
						echoPainted = true;
					},
				},
			);

			// User closes draft tab and moves focus back to main composer mid-create.
			const visibilityBeforeClose = visibility.length;
			useCanvasStore.getState().closeCanvasTab(rootId, draftClosed.id);
			draftListeners.get("blur")?.();
			unregisterDraft();
			globalThis.document = { activeElement: mainNode };

			assert.equal(
				mod.composerField(draftClosed.id),
				null,
				"closed draft scope returns null while main composer is mounted",
			);
			assert.equal(
				useCanvasStore.getState().conversations[rootId].activeTabId,
				"files",
			);

			resolveCreate();
			const ok = await pendingSend;
			assert.equal(ok, true);
			assert.equal(
				echoPainted,
				false,
				"background send after tab close does not invoke unmounted draft echo callback",
			);
			assert.deepEqual(
				useCanvasStore
					.getState()
					.conversations[rootId].tabs.map((tab) => tab.id),
				["files"],
				"closing draft mid-create must not reinsert a live tab",
			);
			assert.equal(
				useCanvasStore.getState().conversations[rootId].activeTabId,
				"files",
				"active tab remains files",
			);
			assert.equal(
				visibility.length,
				visibilityBeforeClose,
				"canvas must not be re-opened after draft tab closed mid-create",
			);
			assert.equal(mod.hasPendingDraftFork(draftClosed.id), false);
			assert.equal(inputByConversation[draftClosed.id], undefined);
			const bgMsg = calls.find(
				(c) => c.op === "sessions.message" && c.sessionId === "forked-closed",
			);
			assert.ok(bgMsg, "submitted prompt still delivered in background");

			// 3. Closing a draft tab mid-sessions.side.create (REJECT path):
			const draftReject = mod.openDraftSideConversation(rootId, rootId);
			let rejectCreate;
			request = ({ op }) => {
				if (op === "sessions.side.create") {
					return new Promise((_resolve, reject) => {
						rejectCreate = () => reject(new Error("network failed"));
					});
				}
				throw new Error(`unexpected op ${op}`);
			};
			const failingSend = mod.submitDraftSideMessage(
				rootId,
				draftReject,
				"Will fail after close",
			);
			useCanvasStore.getState().closeCanvasTab(rootId, draftReject.id);
			rejectCreate();
			await assert.rejects(failingSend, (err) =>
				err.message.includes("network failed"),
			);
			assert.equal(
				mod.hasPendingDraftFork(draftReject.id),
				false,
				"draftForks must not leak a retry receipt for a closed draft tab",
			);
			assert.equal(inputByConversation[draftReject.id], undefined);
			assert.equal(
				useCanvasStore.getState().conversations[rootId].activeTabId,
				"files",
			);

			// 4. Switching to another tab (files) mid-create upgrades in place WITHOUT
			//    stealing activeTabId, reopening canvas, or stealing focus (F2), AND
			//    quote-only direct submit strips <reply-to> from upgraded tab title (F3).
			const draftSwitched = mod.openDraftSideConversation(rootId, rootId);
			const switchListeners = new Map();
			const switchNode = {
				id: "switch-textarea",
				addEventListener(type, fn) {
					switchListeners.set(type, fn);
				},
				removeEventListener(type, fn) {
					if (switchListeners.get(type) === fn) switchListeners.delete(type);
				},
			};
			globalThis.document = { activeElement: switchNode };
			const unregisterSwitch = mod.registerComposerFocus(
				() => {},
				() => switchNode,
				draftSwitched.id,
			);
			let resolveSwitchCreate;
			request = ({ op, sessionId }) => {
				if (op === "sessions.side.create") {
					return new Promise((resolve) => {
						resolveSwitchCreate = () =>
							resolve({
								data: {
									type: "side_snapshot",
									session_id: "forked-switched",
									parent_id: sessionId,
									cut_entry_id: "cut-switched",
									first_child_seq: 6,
								},
							});
					});
				}
				if (op === "sessions.message") return {};
				throw new Error(`unexpected op ${op}`);
			};
			const switchedSend = mod.submitDraftSideMessage(
				rootId,
				draftSwitched,
				"<reply-to>Plain quote title</reply-to>",
			);
			useCanvasStore.getState().activateCanvasTab(rootId, "files");
			switchListeners.get("blur")?.();
			unregisterSwitch();
			globalThis.document = { activeElement: mainNode };
			const visBeforeSwitchResolve = visibility.length;
			resolveSwitchCreate();
			assert.equal(await switchedSend, true);

			const convAfterSwitch = useCanvasStore.getState().conversations[rootId];
			assert.deepEqual(
				convAfterSwitch.tabs.map((tab) => tab.id),
				["files", "side:forked-switched"],
				"switched-away draft still upgrades in place",
			);
			assert.equal(
				convAfterSwitch.activeTabId,
				"files",
				"upgrading a background draft must not steal activeTabId from files",
			);
			assert.equal(
				visibility.length,
				visBeforeSwitchResolve,
				"upgrading a draft must not force-reopen a collapsed canvas",
			);
			const upgradedTab = convAfterSwitch.tabs[1];
			assert.equal(
				upgradedTab.title,
				"Plain quote title",
				"quote-only draft submit strips <reply-to> XML from tab title",
			);
			assert.equal(
				mod.takeSideFocus(rootId, upgradedTab),
				false,
				"focus handoff is relinquished after blur/tab switch",
			);
		} finally {
			globalThis.document = prevDocument;
		}
	} finally {
		unregisterMain();
		unregisterRoot();
		store.activeSessionId = "root";
	}
});
