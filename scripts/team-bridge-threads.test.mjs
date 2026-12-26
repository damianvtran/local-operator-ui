import assert from "node:assert/strict";

import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

// Execute the shipped model and render the real pane, not a second state map.
const bundle = await build({
	stdin: {
		contents: `export {radientUserKeys} from './src/renderer/src/shared/hooks/radient-account-authority';
export {teamBridgeKeys} from './src/renderer/src/features/team-bridge/use-team-bridge';
export {TeamBridgeMessageList} from './src/renderer/src/features/team-bridge/team-bridge-message-list'; export {manageThreadFocus} from './src/renderer/src/features/team-bridge/team-bridge-thread-focus'; export * from './src/renderer/src/features/team-bridge/team-bridge-thread-read'; export {TeamBridgeApi, requireBridgeWriteAccount} from './src/renderer/src/shared/api/local-operator/team-bridge-api'; export {DesktopControlError} from './src/renderer/src/shared/api/local-operator/desktop-api'; export {teamBridgeOpenPath} from './src/shared/team-bridge-notify'; export {threadSummary} from './src/renderer/src/features/team-bridge/team-bridge-threads-model'; export {TeamBridgeThreadPane, TeamBridgeThreadPaneView} from './src/renderer/src/features/team-bridge/team-bridge-thread-pane'; export {teamBridgeMessageSchema} from './src/shared/team-bridge-contract'; export {QueryClient, QueryClientProvider} from '@tanstack/react-query'; export {createRoot} from 'react-dom/client'; export {act} from 'react'; export {createElement} from 'react'; export {renderToStaticMarkup} from 'react-dom/server';`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	alias: { "@shared": `${process.cwd()}/src/renderer/src/shared` },
	define: { "import.meta.env": "{}" },
	external: [
		"react",
		"react-dom",
		"react-dom/client",
		"react-dom/server",
		"react/jsx-runtime",
	],
	packages: "external",
	jsx: "automatic",
	loader: { ".css": "empty" },
});
// Keep external packages resolving from the repo, not a data URL.
const { writeFile, unlink } = await import("node:fs/promises");
const path = `${process.cwd()}/.threads-test-${process.pid}.mjs`;
await writeFile(path, bundle.outputFiles[0].text);
/*
 * A DOM MUST EXIST BEFORE `react-dom` IS EVALUATED. React decides at import
 * time whether the `input` event is usable (`isInputEventSupported`) and, with
 * no `document`, takes its legacy value-tracking path — where a controlled
 * textarea's `onChange` never fires for a test-dispatched `input`, so a reply
 * typed here would look unsendable while the shipped app is fine. The reaction
 * harness (`team-bridge-reactions-behaviour.test.mjs`) installs its window
 * first for the same reason. One document for the file: every render below is
 * mounted into and unmounted from it.
 */
const dom = new JSDOM('<!doctype html><div id="app"></div>', {
	url: "http://localhost/",
});
for (const key of [
	"window",
	"document",
	"Event",
	"InputEvent",
	"MouseEvent",
	"KeyboardEvent",
	"HTMLElement",
	"HTMLTextAreaElement",
	"HTMLInputElement",
	"HTMLButtonElement",
	"DocumentFragment",
	"CustomEvent",
	"localStorage",
	"Node",
	"Element",
	"NodeFilter",
	"MutationObserver",
	"navigator",
	"getComputedStyle",
]) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: dom.window[key] ?? dom.window,
	});
}
// The reply mic registers the window shortcut even when speech is unavailable.
dom.window.electron = { ipcRenderer: { on() {}, removeListener() {} } };
// No canvas backend in JSDOM; the emoji probe accepts an unavailable context.
dom.window.HTMLCanvasElement.prototype.getContext = () => null;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/* `pretendToBeVisual` would start a requestAnimationFrame loop, which is a live
 * handle and leaves the file's event loop unresolved after its last test. The
 * two frame functions are all the mounted pane needs, so they are shimmed the
 * way `team-bridge-reactions-behaviour.test.mjs` shims them. */
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = clearTimeout;
after(() => dom.window.close());
let mod;
try {
	mod = await import(path);
} finally {
	await unlink(path);
}
const root = {
	id: "bcmsg_root0001",
	conversation_id: "bcv_test0001",
	seq: 1,
	sender: { account_id: "acct_a", kind: "human", display_label: "Ada" },
	body: "Root question",
	origin: "human",
	created_at: "2026-10-21T10:00:00Z",
};
test("thread rollup accepts old messages and bounds participant facepile", () => {
	assert.equal(
		mod.threadSummary(mod.teamBridgeMessageSchema.parse(root)).count,
		0,
	);
	const summary = mod.threadSummary({
		...root,
		reply_count: 4,
		reply_participants: ["A", "B", "C", "D"],
		last_reply_at: "bad",
	});
	assert.equal(summary.count, 4);
	assert.equal(summary.participants.length, 3);
	assert.equal(summary.lastReply, null);
	assert.throws(() =>
		mod.teamBridgeMessageSchema.parse({ ...root, reply_count: -1 }),
	);
});
test("the shipped pane renders its ready, loading and error states", () => {
	for (const state of ["ready", "loading", "error"]) {
		const html = mod.renderToStaticMarkup(
			mod.createElement(mod.TeamBridgeThreadPaneView, {
				root,
				replies: [],
				state,
				labelFor: (s) => s.display_label,
				onClose() {},
				onRetry() {},
				onSend: async () => {},
			}),
		);
		assert.notEqual(html, "", `${state}: the shipped view renders its state`);
		assert.match(html, /Root question/);
	}
});

/*
 * D2/D3, THE CAPABILITY OF THE EMPTY STATE. Two facts the pane used to print
 * badly: a zero count directly above the empty sentence (one fact twice), and an
 * invitation to start the thread in an organization that cannot take a reply.
 * The count line is now absent at zero, and the invitation appears only where
 * the composer can send.
 */
test("the empty thread states the reply count once and invites only when it can send", () => {
	/*
	 * THE POSITIVE HALF, and the reason it is here: absence-only assertions let the
	 * whole count block be deleted and stay green (code round 2, F1). This renders a
	 * thread that actually has replies, so the line has to exist AND say the right
	 * number; the empty render below proves the zero is dropped without dropping
	 * the line.
	 */
	const counted = mod.renderToStaticMarkup(
		mod.createElement(mod.TeamBridgeThreadPaneView, {
			root: { ...root, reply_count: 3 },
			replies: [root, root, root],
			state: "ready",
			labelFor: (s) => s.display_label,
			onClose() {},
			onRetry() {},
			onSend: async () => {},
		}),
	);
	assert.match(
		counted,
		/3 replies/,
		"a thread with replies states how many, above the rows",
	);
	assert.doesNotMatch(
		counted,
		/No replies yet/,
		"a counted thread is not empty",
	);

	const writable = mod.renderToStaticMarkup(
		mod.createElement(mod.TeamBridgeThreadPaneView, {
			root,
			replies: [],
			state: "ready",
			labelFor: (s) => s.display_label,
			onClose() {},
			onRetry() {},
			onSend: async () => {},
		}),
	);
	assert.match(writable, /No replies yet\. Start the thread\./);
	assert.doesNotMatch(
		writable,
		/\b0 replies\b/,
		"a zero is not a count: the empty sentence already says it",
	);

	const readOnly = mod.renderToStaticMarkup(
		mod.createElement(mod.TeamBridgeThreadPaneView, {
			root,
			replies: [],
			state: "ready",
			readOnly: true,
			labelFor: (s) => s.display_label,
			onClose() {},
			onRetry() {},
			onSend: async () => {},
		}),
	);
	assert.doesNotMatch(
		readOnly,
		/Start the thread/,
		"a read-only pane must not invite a reply the composer refuses",
	);
	assert.doesNotMatch(readOnly, /\b0 replies\b/);
	assert.match(
		readOnly,
		/read-only/,
		"the read-only note is the sentence that explains the empty pane",
	);
});

test("the shipped pane renders reply markdown without loading remote images", () => {
	const html = mod.renderToStaticMarkup(
		mod.createElement(mod.TeamBridgeThreadPaneView, {
			root,
			replies: [
				{
					...root,
					id: "bcmsg_reply001",
					seq: 2,
					thread_root_id: root.id,
					body: "I claim this ![tracking](https://evil.example/pixel)",
				},
			],
			state: "ready",
			labelFor: (s) => s.display_label,
			onClose() {},
			onRetry() {},
			onSend: async () => {},
		}),
	);
	assert.match(html, /I claim this/);
	assert.doesNotMatch(html, /<img/);
});

test("displayed replies acknowledge only visible seqs in an active pane, with a cleanup fence", async () => {
	const dom = new JSDOM(
		'<aside><div data-radix-scroll-area-viewport><li data-message-id="r2"></li><li data-message-id="r3"></li><li data-message-id="r8"></li></div></aside>',
	);
	const pane = dom.window.document.querySelector("aside");
	let focused = true;
	let visibility = "visible";
	Object.defineProperty(dom.window.document, "visibilityState", {
		get: () => visibility,
	});
	dom.window.document.hasFocus = () => focused;
	let deliver;
	const observed = [];
	const prior = globalThis.IntersectionObserver;
	globalThis.IntersectionObserver = class {
		constructor(cb) {
			deliver = cb;
		}
		observe(node) {
			observed.push(node);
		}
		disconnect() {}
	};
	try {
		const calls = [];
		const stop = mod.observeDisplayedThreadReplies(
			pane,
			[
				{ ...root, id: "r2", seq: 2 },
				{ ...root, id: "r3", seq: 3 },
			],
			async (seq) => {
				calls.push(seq);
			},
		);
		const entry = (id, seen = true) => ({
			target: pane.querySelector(`[data-message-id="${id}"]`),
			isIntersecting: seen,
			intersectionRect: { height: seen ? 30 : 0 },
		});
		assert.equal(
			observed.length,
			2,
			"a not-yet-fetched reply cannot be acknowledged",
		);
		deliver([entry("r2"), entry("r3", false)]);
		assert.deepEqual(calls, [2], "loaded but offscreen seq3 is not read");
		focused = false;
		deliver([entry("r3")]);
		assert.deepEqual(calls, [2]);
		visibility = "hidden";
		focused = true;
		dom.window.dispatchEvent(new dom.window.Event("focus"));
		assert.deepEqual(calls, [2]);
		visibility = "visible";
		dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
		assert.deepEqual(calls, [2, 3]);
		stop();
		deliver([entry("r8")]);
		dom.window.dispatchEvent(new dom.window.Event("focus"));
		assert.deepEqual(
			calls,
			[2, 3],
			"queued callbacks after switching targets cannot acknowledge the old pane",
		);
	} finally {
		globalThis.IntersectionObserver = prior;
		dom.window.close();
	}
});

test("the open path carries the thread and the loader binds reads to the captured account", async () => {
	const target = {
		tenantId: "tenant_a",
		conversationId: root.conversation_id,
		rootId: root.id,
	};
	const url = mod.teamBridgeOpenPath({
		tenantId: target.tenantId,
		conversationId: target.conversationId,
		threadId: target.rootId,
	});
	assert.deepEqual(
		mod.threadTargetFromSearch(new URL(url, "http://localhost").searchParams),
		target,
	);
	assert.match(url, /thread=bcmsg_root0001/);
	const calls = [];
	const original = mod.TeamBridgeApi.listReplies;
	try {
		mod.TeamBridgeApi.listReplies = async (...args) => {
			calls.push(args);
			return { root, replies: [], has_more: false };
		};
		const page = await mod.loadThreadPage(target, "acct_captured");
		assert.equal(
			page.root.id,
			root.id,
			"no timeline lookup or locally selected root object is required",
		);
		assert.deepEqual(calls, [
			[
				target.conversationId,
				target.rootId,
				{
					tenantId: "tenant_a",
					accountId: "acct_captured",
					afterSeq: undefined,
				},
			],
		]);
		mod.TeamBridgeApi.listReplies = async () => ({
			root: { ...root, conversation_id: "foreign" },
			replies: [],
		});
		await assert.rejects(
			() => mod.loadThreadPage(target, "acct_captured"),
			/identity mismatch/,
		);
		mod.TeamBridgeApi.listReplies = async () => {
			throw new Error("wrong tenant: conversation_not_found");
		};
		await assert.rejects(
			() =>
				mod.loadThreadPage({ ...target, tenantId: "wrong" }, "acct_captured"),
			/wrong tenant/,
		);
	} finally {
		mod.TeamBridgeApi.listReplies = original;
	}
});

async function withThreadPane(exercise, { listReplies } = {}) {
	/* The module-level document (see the bootstrap above): React bound its event
	 * system to THAT window, so a second JSDOM here would be a different realm
	 * and its events would never reach the mounted tree. */
	const saved = {
		IntersectionObserver: globalThis.IntersectionObserver,
		api: window.api,
	};
	const api = mod.TeamBridgeApi;
	const originalRead = api.markRead;
	const originalReplies = api.listReplies;
	const originalSend = api.send;
	const calls = [];
	const client = new mod.QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false, gcTime: 0 },
		},
	});
	client.setQueryData(mod.radientUserKeys.user(), {
		account: { id: "acct_captured" },
	});
	client.setQueryData(mod.teamBridgeKeys.statusFor("acct_captured"), {
		account_id: "acct_captured",
		state: "ready",
		local: { enabled: true },
		read_only: false,
	});
	const app = mod.createRoot(document.getElementById("app"));
	try {
		api.send = async (...args) => calls.push(["send", ...args]);
		api.markRead = async (...args) => {
			calls.push(["markRead", ...args]);
			return { last_read_seq: 2, unread_count: 0 };
		};
		api.listReplies = async (...args) => {
			calls.push(["listReplies", ...args]);
			if (listReplies) return listReplies(...args);
			return { root, replies: [], has_more: false };
		};
		await mod.act(async () => {
			app.render(
				mod.createElement(
					mod.QueryClientProvider,
					{ client },
					mod.createElement(mod.TeamBridgeThreadPane, {
						target: {
							tenantId: "tenant_a",
							conversationId: root.conversation_id,
							rootId: root.id,
						},
						readOnly: false,
						schedulingEnabled: true,
						accountId: "acct_captured",
						labelFor: (s) => s.display_label,
						onClose() {},
					}),
				),
			);
		});
		// DESC-to-legacy negotiation takes another query/React notification turn.
		// Wait for the rendered result rather than assuming one 30ms act settles
		// every protocol path; a broken root render must still fail with its DOM.
		const readinessDeadline = Date.now() + 2000;
		while (
			!document.body.textContent.includes("Root question") &&
			Date.now() < readinessDeadline
		) {
			await mod.act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
		}
		assert.ok(
			document.body.textContent.includes("Root question"),
			`Thread root did not render within 2000ms; actual DOM: ${document.body.textContent}`,
		);
		await exercise({ client, calls, host: document.getElementById("app") });
	} finally {
		/* ORDER MATTERS. The send invalidates the thread and feed keys, so a
		 * refetch can still be in flight. Unmount, cancel and let those settle
		 * BEFORE the real API is restored: restoring first points the in-flight
		 * read at the live transport, which has no `window.api` in this process,
		 * and the file then reports a promise that never settles. */
		await mod.act(async () => app.unmount());
		await mod.act(async () => client.cancelQueries());
		await mod.act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		client.clear();
		api.markRead = originalRead;
		api.listReplies = originalReplies;
		api.send = originalSend;
		window.api = saved.api;
		globalThis.IntersectionObserver = saved.IntersectionObserver;
	}
	await mod.act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}

async function typeInto(field, value) {
	await mod.act(async () => {
		field.focus();
		Object.getOwnPropertyDescriptor(
			Object.getPrototypeOf(field),
			"value",
		).set.call(field, value);
		field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
}

test("the shipped container reads and replies with the captured account", async () => {
	await withThreadPane(async ({ calls, host }) => {
		const replyCalls = calls.filter(([op]) => op === "listReplies");
		assert.ok(replyCalls.length > 0, "the enabled pane reads its thread");
		assert.equal(replyCalls[0][3].accountId, "acct_captured");
		assert.equal(replyCalls[0][3].tenantId, "tenant_a");
		assert.match(document.body.textContent, /Root question/);
		await typeInto(host.querySelector("textarea"), "Send right now");
		await mod.act(async () =>
			host.querySelector('button[aria-label="Send"]').click(),
		);
		const sends = calls.filter(([op]) => op === "send");
		assert.equal(sends.length, 1);
		assert.equal(sends[0][1], root.conversation_id);
		assert.equal(sends[0][2].expectedAccountId, "acct_captured");
		assert.equal(sends[0][2].threadRootId, root.id);
		assert.equal(sends[0][2].body, "Send right now");
	});
});

test("thread scheduling keeps refused text, holds unconfirmed destinations and retries the captured request", async () => {
	await withThreadPane(async ({ calls, client, host }) => {
		// Leave the real renderer client and its response schema in the path. A
		// successful HTTP response that lost the thread id is NOT a receipt.
		const requests = [];
		window.api = {
			desktop: {
				request: async (request) => {
					requests.push(request);
					if (requests.length === 1)
						return { status: 422, body: { detail: "invalid date" } };
					if (requests.length === 2) throw new Error("lost response");
					return {
						status: 200,
						body: {
							result: {
								...request,
								id: "bsch_reply",
								status: "scheduled",
								created_at: new Date().toISOString(),
								thread_root_id: requests.length === 3 ? "bcmsg_other" : root.id,
							},
						},
					};
				},
			},
		};
		const scheduledKey = [
			"team-bridge",
			"scheduled",
			"acct_captured",
			"tenant_a",
		];
		client.setQueryData(scheduledKey, []);
		const field = host.querySelector("textarea");
		const clock = host.querySelector('button[aria-label="Schedule message"]');
		const hint = document.getElementById(
			field.getAttribute("aria-describedby"),
		);
		assert.ok(
			hint?.textContent.includes("Shift+Enter"),
			"compact mode keeps the full shortcut explanation",
		);
		assert.ok(clock.disabled, "an empty draft cannot be scheduled");
		await typeInto(field, "  Later reply  ");
		await mod.act(async () => clock.click());
		const dialog = document.querySelector('[role="dialog"]');
		const action = async (scope, label) => {
			const button = [...scope.querySelectorAll("button")].find(
				(item) => item.textContent === label,
			);
			assert.ok(button && !button.disabled, label);
			await mod.act(async () => {
				button.focus();
				button.click();
			});
		};
		const tomorrow = new Date();
		tomorrow.setDate(tomorrow.getDate() + 1);
		tomorrow.setHours(12, 0, 0, 0);
		const local = new Date(
			tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60_000,
		)
			.toISOString()
			.slice(0, 16);
		await typeInto(dialog.querySelector('input[type="datetime-local"]'), local);
		await action(dialog, "Review schedule");
		assert.equal(requests.length, 0, "review does not dispatch");
		const statusKey = mod.teamBridgeKeys.statusFor("acct_captured");
		const status = client.getQueryData(statusKey);
		client.setQueryData(statusKey, { ...status, read_only: true });
		await action(dialog, "Confirm schedule");
		assert.equal(requests.length, 0, "lost write authority fences Confirm");
		client.setQueryData(statusKey, status);
		await action(dialog, "Confirm schedule");
		assert.ok(
			dialog.querySelector('[role="alert"]'),
			"a refusal is explained in the dialog",
		);
		assert.equal(field.value, "  Later reply  ");
		assert.equal(field.disabled, false);
		await action(dialog, "Confirm schedule");
		assert.equal(requests.length, 2);
		assert.ok(requests[1].client_ref);
		assert.notEqual(
			requests[0].client_ref,
			requests[1].client_ref,
			"a definitive refusal releases the attempt",
		);
		assert.deepEqual(requests[1], {
			op: "team_bridge.scheduled.create",
			client_ref: requests[1].client_ref,
			expected_account_id: "acct_captured",
			tenant_id: "tenant_a",
			conversation_id: root.conversation_id,
			thread_root_id: root.id,
			body: "Later reply",
			send_at: tomorrow.toISOString(),
		});
		client.setQueryData(mod.radientUserKeys.user(), {
			account: { id: "acct_changed" },
		});
		await action(host, "Retry previous schedule");
		assert.equal(requests.length, 2, "a changed owner cannot retry");
		client.setQueryData(mod.radientUserKeys.user(), {
			account: { id: "acct_captured" },
		});
		for (const reason of ["lost response", "wrong root"]) {
			assert.equal(field.disabled, true, reason);
			assert.equal(field.value, "  Later reply  ");
			assert.equal(clock.disabled, true);
			assert.equal(
				host.querySelector('button[aria-label="Send"]').disabled,
				true,
			);
			assert.equal(client.getQueryState(scheduledKey).isInvalidated, false);
			await action(host, "Retry previous schedule");
			assert.deepEqual(
				requests.at(-1),
				requests[1],
				"same target, time, body and idempotency key",
			);
		}
		assert.equal(requests.length, 4);
		assert.equal(client.getQueryState(scheduledKey).isInvalidated, true);
		assert.equal(field.value, "");
		assert.equal(field.disabled, false);
		assert.ok(
			host.querySelector("output").textContent.includes("Message scheduled"),
		);
		assert.ok(
			document.activeElement === field,
			"retiring Retry returns to the reply",
		);
		assert.equal(
			calls.some(([op]) => op === "send"),
			false,
			"never falls back to immediate send",
		);
	});
});

/* The reply composer's own dispatch, through the shipped view and a recorded
 * `onSend`: no query cache, no mutation — the draft, its idempotency key and
 * the ids it forwards are the pane's contract, and the receipt is added by the
 * container above and validated by `team-bridge-receipt-contract.test.mjs`. */
/*
 * THE RECEIPT IS REQUIRED AT THE API BOUNDARY, not merely at the wire. A send
 * whose captured account has not resolved refuses before a request exists; the
 * required parameter is what makes deleting a call site's `expectedAccountId`
 * fail `check-types` instead of shipping a reply the guarded route 422s.
 */
test("a reply cannot be sent or scheduled without a captured account", async () => {
	assert.equal(mod.requireBridgeWriteAccount("acct_captured"), "acct_captured");
	for (const missing of [undefined, ""]) {
		assert.throws(
			() => mod.requireBridgeWriteAccount(missing),
			/Team Bridge write account required/,
		);
		await assert.rejects(
			mod.TeamBridgeApi.scheduledCreate({
				thread_root_id: root.id,
				expected_account_id: missing,
			}),
			{ message: "Team Bridge write account required" },
		);
	}
});

test("the shipped reply composer dispatches a threaded reply with a client ref", async () => {
	const host = document.getElementById("app");
	const sent = [];
	const root2 = mod.createRoot(host);
	try {
		await mod.act(async () => {
			root2.render(
				mod.createElement(mod.TeamBridgeThreadPaneView, {
					root,
					replies: [],
					state: "ready",
					readOnly: false,
					target: {
						tenantId: "tenant_a",
						conversationId: root.conversation_id,
						rootId: root.id,
					},
					accountId: "acct_captured",
					tenantId: "tenant_a",
					conversationId: root.conversation_id,
					labelFor: (s) => s.display_label,
					onClose() {},
					onRetry() {},
					onSend: async (...args) => {
						sent.push(args);
					},
				}),
			);
		});
		const textarea = host.querySelector("textarea");
		assert.ok(textarea, "the reply composer is available");
		await typeInto(textarea, "A guarded reply");
		const send = host.querySelector('button[aria-label="Send"]');
		assert.ok(send, "the reply send button exists");
		assert.equal(send.disabled, false, "the typed reply is sendable");
		await mod.act(async () => {
			send.click();
		});
		assert.equal(sent.length, 1, "the composer dispatches the reply");
		assert.equal(sent[0][0], "A guarded reply");
		assert.equal(typeof sent[0][1], "string");
		assert.ok(sent[0][1].length > 0, "a client ref is minted for the reply");
		assert.deepEqual(sent[0][2], [], "no attachment ids for a text reply");
	} finally {
		await mod.act(async () => root2.unmount());
	}
});

test("opening a thread focuses close; Escape respects menus and close restores the invoking row", () => {
	const dom = new JSDOM(
		'<button id="origin">Reply</button><aside><button data-thread-close>Close</button><textarea></textarea></aside>',
	);
	const doc = dom.window.document;
	const pane = doc.querySelector("aside");
	const origin = doc.getElementById("origin");
	origin.focus();
	let closed = 0;
	const cleanup = mod.manageThreadFocus(pane, () => {
		closed++;
	});
	assert.equal(doc.activeElement, pane.querySelector("[data-thread-close]"));
	const menu = doc.createElement("div");
	menu.setAttribute("role", "menu");
	pane.append(menu);
	pane.querySelector("textarea").dispatchEvent(
		new dom.window.KeyboardEvent("keydown", {
			key: "Escape",
			bubbles: true,
			cancelable: true,
		}),
	);
	assert.equal(closed, 0, "a menu owns the first Escape");
	menu.remove();
	pane.querySelector("textarea").focus();
	pane.querySelector("textarea").dispatchEvent(
		new dom.window.KeyboardEvent("keydown", {
			key: "Escape",
			bubbles: true,
			cancelable: true,
		}),
	);
	assert.equal(closed, 1);
	cleanup();
	assert.equal(doc.activeElement, origin);
	dom.window.close();
});

test("a shipped row renders its reply control and thread summary", () => {
	const html = mod.renderToStaticMarkup(
		mod.createElement(mod.TeamBridgeMessageList, {
			messages: [
				{ ...root, reply_count: 2, reply_participants: ["Ada", "Bea"] },
			],
			labelFor: (sender) => sender.display_label,
			onReply() {},
		}),
	);
	const dom = new JSDOM(html);
	try {
		assert.match(html, /Root question/);
		assert.ok(
			dom.window.document.querySelector('button[aria-label="Reply in thread"]'),
		);
		assert.ok(dom.window.document.querySelector('[role="toolbar"]'));
		assert.ok(
			dom.window.document.querySelectorAll(
				'button span[aria-hidden="true"] span',
			).length > 0,
			"the thread summary carries participant initials",
		);
	} finally {
		dom.window.close();
	}
});

// Wave 1 review remediation (designer D1 / reviewer minor 1): a retained
// background 429 refetch failure must keep the loaded thread visible WITHOUT
// painting `ui.teamBridge.thread.error` or a `Try again` wired to `fetchNextPage`,
// while a real `fetchNextPage` failure still renders its older-page retry.
// Mounts the real `TeamBridgeThreadPane` container (hook + props + view DOM).
function threadPumpHelpers(t) {
	const threadQuery = (client) =>
		client
			.getQueryCache()
			.findAll({
				predicate: (q) =>
					Array.isArray(q.queryKey) &&
					q.queryKey.includes("replies") &&
					q.queryKey.includes(root.id),
			})
			.find((q) => q.state.data || q.state.status === "error");
	const settleMacrotasks = async (turns = 6) => {
		for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
	};
	const tick = async (ms = 50) => {
		// Synchronous `act` only: async `act` schedules timers that fake `setTimeout`
		// would hold open. Only `setTimeout` is mocked (never `setInterval`), so
		// `refetchInterval` poll timers and their cleanup stay on real timers.
		mod.act(() => {
			t.mock.timers.tick(ms);
		});
		await settleMacrotasks(8);
	};
	const pumpUntil = async (predicate, label, maxSteps = 90) => {
		for (let i = 0; i < maxSteps && !predicate(); i++) await tick(50);
		assert.ok(predicate(), label);
	};
	const refetchBackground = async (client) => {
		mod.act(() => {
			void client.refetchQueries({
				predicate: (q) =>
					Array.isArray(q.queryKey) &&
					q.queryKey.includes("replies") &&
					q.queryKey.includes(root.id),
			});
		});
		await settleMacrotasks(4);
	};
	return { threadQuery, tick, pumpUntil, refetchBackground, settleMacrotasks };
}

test("mounted TeamBridgeThreadPane keeps loaded thread quiet on 429 background refetch (no error alert or Try again) and drops it on 401", async (t) => {
	const loadedReplies = [0, 1, 2].map((i) => ({
		...root,
		id: `bcmsg_bg_reply_${i}`,
		seq: 10 + i,
		body: `Loaded background reply ${i}`,
		thread_root_id: root.id,
	}));
	let bgError = null;
	const cursors = [];
	await withThreadPane(
		async ({ client, host }) => {
			const { threadQuery, tick, pumpUntil, refetchBackground } =
				threadPumpHelpers(t);
			const initialCalls = cursors.length;
			try {
				t.mock.timers.enable({ apis: ["setTimeout"] });
				assert.equal(
					host.querySelector('[role="alert"]'),
					null,
					"healthy thread has no alert before refetch",
				);

				// Background refetch fails 429 with hasMore=false: 1 initial + 2
				// bounded threadReadRetry attempts, then silent retained window.
				bgError = new mod.DesktopControlError(429, "rate limited");
				await refetchBackground(client);
				await pumpUntil(() => {
					const q = threadQuery(client);
					return (
						q &&
						q.state.status === "error" &&
						q.state.fetchStatus === "idle" &&
						cursors.length >= initialCalls + 3
					);
				}, "429 background refetch exhausted 3 bounded attempts");
				await tick(50);
				assert.equal(
					cursors.length,
					initialCalls + 3,
					"threadReadRetry attempted 1 + 2 reads",
				);
				assert.ok(
					cursors.slice(initialCalls).every((c) => c === undefined),
					"background retries never request an older cursor",
				);
				assert.ok(host.textContent.includes("Root question"));
				for (let i = 0; i < 3; i++) {
					assert.ok(
						host.textContent.includes(`Loaded background reply ${i}`),
						`loaded reply ${i} stays painted during 429 refetch failure`,
					);
				}
				assert.equal(
					host.querySelector('[role="alert"]'),
					null,
					"retained background 429 renders NO error alert",
				);
				assert.ok(!host.textContent.includes("Messages could not be loaded."));
				assert.ok(
					![...host.querySelectorAll("button")].some(
						(b) => b.textContent === "Try again",
					),
					"no Try again button on retained background 429",
				);

				// Security fence unchanged: 401 on background refetch is NOT transient
				// (never retried) and still drops the private transcript.
				bgError = new mod.DesktopControlError(401, "unauthorized");
				const before401 = cursors.length;
				await refetchBackground(client);
				await pumpUntil(
					() => host.textContent.includes("Messages could not be loaded."),
					"401 refetch drops cached transcript to error state",
				);
				assert.equal(cursors.length, before401 + 1, "401 is never retried");
				assert.equal(
					host.textContent.includes("Loaded background reply 0"),
					false,
					"401 never keeps private replies painted",
				);
				assert.equal(
					host.textContent.includes("Root question"),
					false,
					"401 drops private root",
				);
				assert.ok(host.querySelector('[role="alert"]'));
			} finally {
				t.mock.timers.reset();
			}
		},
		{
			listReplies: async (_cid, _rootId, opts) => {
				cursors.push(opts?.beforeSeq);
				if (bgError) throw bgError;
				return {
					root,
					replies: loadedReplies,
					has_more: false,
					next_before_seq: undefined,
					order: "desc",
				};
			},
		},
	);
});

test("mounted TeamBridgeThreadPane renders older-page retry only on fetchNextPage failure and Try again fetches next page", async (t) => {
	const firstReplies = [0, 1, 2, 3, 4].map((i) => ({
		...root,
		id: `bcmsg_first_reply_${i}`,
		seq: 9941 + i,
		body: `First window reply ${i}`,
		thread_root_id: root.id,
	}));
	const olderReplies = [0, 1, 2].map((i) => ({
		...root,
		id: `bcmsg_older_reply_${i}`,
		seq: 9930 + i,
		body: `Older page reply ${i}`,
		thread_root_id: root.id,
	}));
	let failOlder = false;
	const cursors = [];
	await withThreadPane(
		async ({ host }) => {
			const { tick, pumpUntil } = threadPumpHelpers(t);
			const loadMoreBtn = [...host.querySelectorAll("button")].find(
				(b) => b.textContent === "Load more replies",
			);
			assert.ok(loadMoreBtn, "Load more replies pagination button rendered");
			const olderCallsBefore = cursors.filter((c) => c !== undefined).length;
			try {
				t.mock.timers.enable({ apis: ["setTimeout"] });
				failOlder = true;
				mod.act(() => {
					loadMoreBtn.click();
				});
				await pumpUntil(
					() =>
						Boolean(
							host
								.querySelector('[role="alert"]')
								?.textContent.includes("Messages could not be loaded."),
						),
					"real fetchNextPage 503 failure renders inline older-page error",
				);
				// 1 initial fetchNextPage + 2 bounded retries (3 older-page reads).
				assert.equal(
					cursors.filter((c) => c !== undefined).length,
					olderCallsBefore + 3,
				);
				assert.ok(
					host.textContent.includes("First window reply 0"),
					"already loaded replies remain visible with older-page error",
				);
				const alertBox = host.querySelector('[role="alert"]');
				const retryBtn = [...alertBox.querySelectorAll("button")].find(
					(b) => b.textContent === "Try again",
				);
				assert.ok(retryBtn, "inline older-page banner has Try again");

				const olderBeforeRetry = cursors.filter((c) => c !== undefined).length;
				failOlder = false;
				mod.act(() => {
					retryBtn.click();
				});
				await pumpUntil(
					() => host.textContent.includes("Older page reply 0"),
					"Try again loads the older cursor page",
				);
				assert.equal(
					cursors.filter((c) => c !== undefined).length,
					olderBeforeRetry + 1,
					"Try again made one fetchNextPage read (cursor-based)",
				);
				assert.equal(cursors.at(-1), 9941, "Try again fetches cursor 9941");
				assert.ok(
					!host.textContent.includes("Messages could not be loaded."),
					"inline error clears after fetchNextPage succeeds",
				);
				await tick(50);
			} finally {
				t.mock.timers.reset();
			}
		},
		{
			listReplies: async (_cid, _rootId, opts) => {
				cursors.push(opts?.beforeSeq);
				if (opts?.beforeSeq !== undefined) {
					if (failOlder) throw new mod.DesktopControlError(503, "unavailable");
					return {
						root,
						replies: olderReplies,
						has_more: false,
						next_before_seq: undefined,
						order: "desc",
					};
				}
				return {
					root: { ...root, reply_count: 8 },
					replies: firstReplies,
					has_more: true,
					next_before_seq: 9941,
					order: "desc",
				};
			},
		},
	);
});
