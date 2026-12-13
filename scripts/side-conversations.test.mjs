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
	settlePendingSend: (id, requestId) => echoes.delete(`${id}:${requestId}`),
	retractLocalEcho: (id, requestId) => {
		echoes.delete(`${id}:${requestId}`);
		return "retracted";
	},
	t: (id) => id,
};
globalThis.localStorage = {
	getItem: () => null,
	setItem: () => {},
	removeItem: () => {},
};
const bundle = await build({
	stdin: {
		contents: `
        export * from "./src/renderer/src/features/chat/side-conversations";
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
		"@shared": resolve(root, "src/renderer/src/shared"),
	},
	plugins: [
		{
			name: "side-boundaries",
			setup(build) {
				build.onResolve(
					{
						filter:
							/^@shared\/(?:api\/local-operator\/desktop-api|store\/(?:canonical-sessions|conversation-input)-store|hooks\/use-canonical-session|i18n)$/,
					},
					(args) => ({ path: args.path, namespace: "fixtures" }),
				);
				build.onLoad({ filter: /.*/, namespace: "fixtures" }, () => ({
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
			rows.push(data);
			return { data };
		}
		if (op === "sessions.side.list") return { data: { branches: rows } };
		if (op === "sessions.side.promote")
			return { data: { type: "side_promoted", session_id: sessionId } };
		if (op === "sessions.message" && !fail) return {};
		throw new Error(op);
	};
	const first = await startSideConversation("root", "root", "question");
	assert.equal(visibility.at(-1), true);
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
	canvas().closeCanvasTab("root", first.id);
	const history = await listSideConversations("root");
	assert.deepEqual(history, [first, sibling, nested]);
	canvas().openCanvasTab("root", history[0]);
	assert.equal(canvas().conversations.root.tabs.length, 3);
	await promoteSideConversation("root", first);
	assert.equal(calls.at(-2).sessionId, first.sessionId);
	assert.equal(calls.at(-1).op, "refresh");
	assert.deepEqual(canvas().conversations.root.tabs, [sibling]);
	assert.deepEqual(canvas().conversations[first.sessionId].tabs, [nested]);
	assert.equal(store.activeSessionId, "root");
	assert.equal(inputByConversation.root.currentInput, "main draft");
	assert.equal(
		calls.filter(
			(c) => c.op === "sessions.message" && c.sessionId !== first.sessionId,
		).length,
		0,
	);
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
