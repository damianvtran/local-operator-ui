import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/*
 * THE HOOK HALF OF "SAVED FIRST" (core #4847): `useAskOutcomes` hands an eligible
 * first answer to the app's store and keeps NOTHING for it, so the press survives
 * the card. Driven through a mounted hook with an injected store; the transport is
 * the only stub. Covers A (first frame after the press, deferred reply), C (the
 * mount goes away and the same id is still re-sent) and the secret copy flag.
 */
const dom = new JSDOM("<!doctype html><div id='root'></div>", {
	url: "http://localhost/",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: [
			'export { useAskOutcomes } from "./src/renderer/src/features/chat/use-ask-outcomes";',
			'export { createAskSubmissionStore } from "./src/renderer/src/features/chat/ask-submissions";',
			'export { askQueueView } from "./src/renderer/src/features/chat/ask-queue";',
			'export { DesktopControlError } from "./src/renderer/src/shared/api/local-operator/desktop-api";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	mainFields: ["module", "main"],
	conditions: ["import"],
	alias: {
		"@shared": "./src/renderer/src/shared",
		"@features": "./src/renderer/src/features",
	},
	loader: { ".css": "empty" },
	jsx: "automatic",
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react-dom/server",
		"react/jsx-runtime",
		"@tanstack/react-query",
	],
});
const bundleDir = join(process.cwd(), "node_modules", ".cache");
mkdirSync(bundleDir, { recursive: true });
const bundlePath = join(bundleDir, `_ask-answer-hold-hook-${process.pid}.mjs`);
await writeFile(bundlePath, bundle.outputFiles[0].text);
process.on("exit", () => rmSync(bundlePath, { force: true }));
const {
	useAskOutcomes,
	createAskSubmissionStore,
	askQueueView,
	DesktopControlError,
} = await import(pathToFileURL(bundlePath).href);
rmSync(bundlePath, { force: true });

const SESSION = "s-1";
const questions = [{ id: "q1", question: "Which?", options: [{ label: "A" }] }];
const openAsk = {
	ask_id: "a-1",
	session_id: SESSION,
	created_at: 1,
	expires_at: 9e12,
	status: "open",
	delivered: false,
	questions,
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

const mount = (store, holdAdvertised) => {
	const box = { current: null };
	const Harness = () => {
		box.current = useAskOutcomes({ sessionId: SESSION, holdAdvertised, store });
		return null;
	};
	const root = createRoot(document.getElementById("root"));
	act(() => root.render(React.createElement(Harness)));
	return { box, root };
};
const press = (box, send, extra = {}) =>
	act(() => {
		box.current.run({
			askId: "a-1",
			kind: "answered",
			answers: { q1: ["A"] },
			questions,
			target: { origin: "local", sessionId: SESSION, askId: "a-1" },
			send: async () => ({ status: "sent" }),
			hold: { send },
			...extra,
		});
	});

test("A: the first frame after the press has the card out of Pending, before any reply", async () => {
	const store = createAskSubmissionStore({ uuid: () => "press-00000001" });
	const { box, root } = mount(store, true);
	let release;
	const reply = new Promise((resolve) => {
		release = resolve;
	});
	const sent = [];
	press(box, (request) => {
		sent.push(request);
		return reply;
	});
	/* nothing has been awaited: this IS the synchronous frame of the press */
	const view = askQueueView(
		{ asks: [openAsk], asks_open: 1, asks_truncated: false },
		box.current.outcomes,
		SESSION,
	);
	assert.equal(
		view.rows.filter((row) => row.canAnswer).length,
		0,
		"not Pending",
	);
	assert.equal(view.open, 0, "Pending count decremented");
	assert.equal(box.current.outcomes["a-1"].sending, true);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].submissionId, "press-00000001");
	release({
		code: "ask_answer_held",
		submission_id: "press-00000001",
		delivered: false,
	});
	await act(async () => {
		await tick();
	});
	assert.equal(box.current.outcomes["a-1"].settled.submission.phase, "held");
	act(() => root.unmount());
});

test("C: the mount goes away and the SAME id is re-sent, settling against the pressed ask", async () => {
	const store = createAskSubmissionStore({ uuid: () => "press-00000002" });
	const { box, root } = mount(store, true);
	const ids = [];
	let attempts = 0;
	press(box, async (request) => {
		ids.push(request.submissionId);
		attempts += 1;
		if (attempts === 1)
			throw new DesktopControlError(503, "busy", undefined, "ask_store_busy");
		return {
			code: "ask_answer_held",
			submission_id: request.submissionId,
			delivered: false,
		};
	});
	await act(async () => {
		await tick();
	});
	act(() => root.unmount());
	/* no card, no component: the reconnect evidence alone drives the retry */
	store.backendAnswered();
	await tick();
	assert.deepEqual(ids, ["press-00000002", "press-00000002"]);
	assert.equal(
		store.getSnapshot().submissions.values().next().value.phase,
		"held",
	);
});

test("a secret answer that fails says it is not saved (new core), and never touches the store", async () => {
	const store = createAskSubmissionStore({ uuid: () => "press-00000003" });
	const { box, root } = mount(store, true);
	const secretQuestions = [{ id: "q1", question: "Key?", secret: true }];
	await act(async () => {
		box.current.run({
			askId: "a-1",
			kind: "answered",
			answers: { q1: ["hunter2"] },
			questions: secretQuestions,
			target: { origin: "local", sessionId: SESSION, askId: "a-1" },
			send: async () => {
				throw new DesktopControlError(
					null,
					"lost",
					undefined,
					"transport.failed",
				);
			},
		});
		await tick();
	});
	assert.equal(
		store.getSnapshot().submissions.size,
		0,
		"a secret is never held",
	);
	assert.equal(box.current.outcomes["a-1"].secretNotHeld, true);
	assert.doesNotMatch(JSON.stringify(box.current.outcomes), /hunter2/);
	act(() => root.unmount());
});

test("an old core: the same secret failure carries no not-saved line (today's behaviour)", async () => {
	const store = createAskSubmissionStore({ uuid: () => "press-00000004" });
	const { box, root } = mount(store, false);
	await act(async () => {
		box.current.run({
			askId: "a-1",
			kind: "answered",
			answers: { q1: ["x"] },
			questions: [{ id: "q1", question: "Key?", secret: true }],
			target: { origin: "local", sessionId: SESSION, askId: "a-1" },
			send: async () => {
				throw new DesktopControlError(
					null,
					"lost",
					undefined,
					"transport.failed",
				);
			},
		});
		await tick();
	});
	assert.equal(box.current.outcomes["a-1"].secretNotHeld, undefined);
	act(() => root.unmount());
});
