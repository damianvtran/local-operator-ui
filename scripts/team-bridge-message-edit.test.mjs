/**
 * Team Bridge human message edit, client half (ships dark behind the hub's
 * `message_edit` block and the daemon's `team_bridge_message_edit`).
 *
 *     node --test scripts/team-bridge-message-edit.test.mjs
 *
 * Pins, against the SHIPPED modules bundled from source:
 * - the hub capability is read strictly (exact int 1, literal true, positive
 *   integer window); anything else is off;
 * - the row gate: Edit only on your own human, confirmed row inside the window,
 *   and never without an edit context (both gates);
 * - the editor's keys (Enter saves, Shift+Enter does not, Esc cancels), Save
 *   disarmed while unchanged, and a 409 `edit_conflict` keeping the draft;
 * - the wire: the contract op's PATCH route and strict body, the optional
 *   history fields, the holds list's `edit_of`/`revision`, and the
 *   `hold_superseded` refusal copy.
 *
 * Component state, not geometry: jsdom runs real React effects and handlers;
 * i18n and prose are inert seams (`t` returns the key). Pixels are the
 * Storybook frames' job.
 */
import assert from "node:assert/strict";
import { unlink, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createElement as h } from "react";

const I18N_SEAM = /^@shared\/i18n(?:\/use-locale)?$|\/i18n\/messages$/;
const API_SEAM = /^@shared\/api\/local-operator\/team-bridge-api$/;
const PROSE_SEAM = /^\.\/team-bridge-markdown$/;
/* The emoji probe draws on a canvas jsdom does not implement. */
const FONT_SEAM = /^\.\/team-bridge-emoji-support$/;
const ANY_SEAM = /.*/;
const NO_NOTIFY_HINT = /ui\.teamBridge\.messageEdit\.no_notify_hint/;
const ORIGINAL_BODY = /helo world/;
const KEY_HINT = /ui\.teamBridge\.messageEdit\.key_hint/;
const LATEST_LABEL = /ui\.teamBridge\.messageEdit\.latest_label/;
const OTHER_WINDOW_TEXT = /OTHER WINDOW TEXT/;
const REV2_TEXT = /REV2/;
const REV3_TEXT = /REV3/;
const LATER_REV2_TEXT = /LATER REV2/;
const dom = new JSDOM("<!doctype html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
for (const key of [
	"window",
	"document",
	"HTMLElement",
	"Element",
	"Node",
	"SVGElement",
	"Event",
	"MouseEvent",
	"KeyboardEvent",
	"CustomEvent",
	"MutationObserver",
	"NodeFilter",
	"HTMLInputElement",
	"HTMLTextAreaElement",
	"localStorage",
	"navigator",
]) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: dom.window[key],
	});
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame = clearTimeout;
// A mounted thread registers its microphone shortcuts with the preload.
dom.window.electron = { ipcRenderer: { on() {}, removeListener() {} } };
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");

const bundle = await build({
	stdin: {
		contents: [
			'export {TeamBridgeMessageList} from "./src/renderer/src/features/team-bridge/team-bridge-message-list";',
			'export {TeamBridgeThreadPaneView} from "./src/renderer/src/features/team-bridge/team-bridge-thread-pane";',
			'export * from "./src/renderer/src/features/team-bridge/team-bridge-message-edit-model";',
			'export {holdRefusalLabel} from "./src/renderer/src/features/team-bridge/team-bridge-holds-model";',
			'export {parseHoldsPage} from "./src/renderer/src/shared/api/local-operator/team-bridge-holds-api";',
			'export {desktopRequestSchema, desktopEndpoint} from "./src/shared/desktop-contract";',
			'export {teamBridgeMessageSchema} from "./src/shared/team-bridge-contract";',
		].join("\n"),
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	mainFields: ["module", "main"],
	conditions: ["import"],
	banner: {
		js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
	},
	write: false,
	jsx: "automatic",
	alias: { "@shared": "./src/renderer/src/shared" },
	define: { "import.meta.env": "{}" },
	external: ["react", "react-dom", "react-dom/client", "react/jsx-runtime"],
	plugins: [
		{
			name: "external-boundaries",
			setup(b) {
				for (const filter of [I18N_SEAM, API_SEAM, PROSE_SEAM, FONT_SEAM])
					b.onResolve({ filter }, (args) => ({
						path: args.path,
						namespace: "seam",
					}));
				b.onLoad({ filter: ANY_SEAM, namespace: "seam" }, (args) => ({
					contents: args.path.includes("emoji-support")
						? "export const canRenderEmoji=()=>true; export const warmEmojiProbeCache=()=>()=>{};"
						: args.path.includes("api/")
							? "export const TeamBridgeApi={}; export const requireBridgeWriteAccount=(a)=>a; export class TeamBridgeAttachmentError extends Error {};"
							: args.path.includes("markdown")
								? "export const TeamBridgeMarkdown=({children})=>children;"
								: 'export const t=(key,params)=>params?key+" "+JSON.stringify(params):key; export const useI18nLocale=()=>"en";export const currentLocale=()=>"en";export const textDirectionFor=(locale)=>locale==="ur"?"rtl":"ltr";export const formatDate=()=>"Monday";export const formatTime=()=>"12:00";export const formatDuration=(value)=>String(value);export const formatNumber=(value)=>String(value);export const formatByteQuantity=(value)=>String(value);export const isolateLtr=(value)=>value;export const userTextDir=(value)=>value?"auto":undefined;export const translateRaw=(key)=>key;',
					loader: "js",
				}));
			},
		},
	],
});
const file = new URL(`./_message-edit-${process.pid}.mjs`, import.meta.url);
await writeFile(file, bundle.outputFiles[0].text);
const shipped = await import(file.href);
await unlink(file);
/* Every root mounted, so a test that fails before its own `close()` is still
   unmounted before the window goes: an editable row arms its window timer
   (hours away in these fixtures), and a live timer would keep `node --test`
   from exiting. */
const liveRoots = new Set();
after(async () => {
	for (const root of liveRoots) await act(() => root.unmount());
	dom.window.close();
});
const {
	TeamBridgeMessageList,
	TeamBridgeThreadPaneView,
	messageEditCapability,
	canEditTeamBridgeMessage,
	teamBridgeEditExpectedRevision,
	teamBridgeMessageEdited,
	messageEditFailure,
	holdRefusalLabel,
	parseHoldsPage,
	desktopRequestSchema,
	desktopEndpoint,
	teamBridgeMessageSchema,
} = shipped;

const NOW = Date.parse("2026-12-08T12:00:00Z");
const WINDOW = 86400;
const own = {
	id: "bcmsg_own00001",
	conversation_id: "bcv_example1",
	seq: 1,
	sender: { account_id: "a", kind: "human", display_label: "Ada" },
	body: "helo world",
	origin: "human",
	created_at: "2026-12-08T11:00:00Z",
};
const agentRow = {
	...own,
	id: "bcmsg_agent0001",
	seq: 2,
	sender: { account_id: "a", kind: "agent", display_label: "Chief" },
	origin: "agent",
};
const othersRow = {
	...own,
	id: "bcmsg_other0001",
	seq: 3,
	sender: { account_id: "b", kind: "human", display_label: "Bea" },
};
const oldRow = {
	...own,
	id: "bcmsg_old00001",
	seq: 4,
	created_at: "2026-12-06T11:00:00Z",
};

// -- capability ----------------------------------------------------------------

test("message_edit capability: only the exact block reads as on", () => {
	const on = { version: 1, enabled: true, window_seconds: WINDOW };
	assert.deepEqual(messageEditCapability({ status: { message_edit: on } }), on);
	assert.deepEqual(
		messageEditCapability({
			status: {
				message_edit: { ...on, revisions_read: true, extra: "kept off" },
			},
		}),
		on,
		"unknown keys are dropped, not a reason to turn off",
	);
	const off = [
		undefined,
		null,
		{},
		{ status: null },
		{ status: {} },
		{ status: { message_edit: null } },
		{ status: { message_edit: [] } },
		{ status: { message_edit: { ...on, version: true } } },
		{ status: { message_edit: { ...on, version: 2 } } },
		{ status: { message_edit: { ...on, version: "1" } } },
		{ status: { message_edit: { ...on, enabled: "true" } } },
		{ status: { message_edit: { ...on, enabled: 1 } } },
		{ status: { message_edit: { ...on, enabled: false } } },
		{ status: { message_edit: { ...on, window_seconds: 0 } } },
		{ status: { message_edit: { ...on, window_seconds: -1 } } },
		{ status: { message_edit: { ...on, window_seconds: 1.5 } } },
		{ status: { message_edit: { ...on, window_seconds: true } } },
		{ status: { message_edit: { ...on, window_seconds: "86400" } } },
		{ status: { message_edit: { version: 1, enabled: true } } },
	];
	for (const status of off)
		assert.equal(messageEditCapability(status), null, JSON.stringify(status));
});

// -- row gate ------------------------------------------------------------------

test("row gate: own human confirmed row inside the window, nothing else", () => {
	const gate = {
		accountId: "a",
		windowSeconds: WINDOW,
		nowMs: NOW,
		local: false,
	};
	assert.equal(canEditTeamBridgeMessage(own, gate), true);
	assert.equal(canEditTeamBridgeMessage(agentRow, gate), false, "agent");
	assert.equal(canEditTeamBridgeMessage(othersRow, gate), false, "others'");
	assert.equal(canEditTeamBridgeMessage(oldRow, gate), false, "window");
	assert.equal(
		canEditTeamBridgeMessage(own, { ...gate, local: true }),
		false,
		"optimistic",
	);
	assert.equal(
		canEditTeamBridgeMessage(own, { ...gate, accountId: undefined }),
		false,
		"no account",
	);
	assert.equal(
		canEditTeamBridgeMessage({ ...own, origin: "agent" }, gate),
		false,
		"agent post under a human account",
	);
	assert.equal(
		canEditTeamBridgeMessage({ ...own, body: null }, gate),
		false,
		"withheld body",
	);
	assert.equal(
		canEditTeamBridgeMessage(
			{ ...own, sender: { ...own.sender, kind: "integration" } },
			gate,
		),
		false,
		"app",
	);
	// The window edge belongs to the hub: one millisecond past it is closed.
	const edge = {
		...own,
		created_at: new Date(NOW - WINDOW * 1000).toISOString(),
	};
	assert.equal(canEditTeamBridgeMessage(edge, gate), false, "edge");
	assert.equal(
		canEditTeamBridgeMessage(edge, { ...gate, nowMs: NOW - 1 }),
		true,
		"just inside",
	);
});

test("expected revision, edited marker and refusal mapping", () => {
	assert.equal(teamBridgeEditExpectedRevision(own), 1);
	assert.equal(teamBridgeEditExpectedRevision({ ...own, revision: 3 }), 3);
	assert.equal(
		teamBridgeEditExpectedRevision({ ...own, latest_revision: 2 }),
		2,
	);
	assert.equal(teamBridgeMessageEdited(own), false);
	assert.equal(teamBridgeMessageEdited({ ...own, edited: true }), true);
	assert.equal(teamBridgeMessageEdited({ ...own, revision: 2 }), true);
	assert.equal(
		messageEditFailure({ code: "edit_window_closed" }),
		"window_closed",
	);
	assert.equal(messageEditFailure({ code: "edit_conflict" }), "conflict");
	assert.equal(
		messageEditFailure({ code: "edit_not_permitted" }),
		"not_permitted",
	);
	assert.equal(messageEditFailure({ code: "rate_limited" }), "failed");
	assert.equal(messageEditFailure(new Error("x")), "failed");
	assert.equal(messageEditFailure(null), "failed");
});

// -- wire ----------------------------------------------------------------------

test("contract: team_bridge.messages.edit is a strict PATCH with the receipt in the body", () => {
	const request = {
		op: "team_bridge.messages.edit",
		expected_account_id: "acc_a",
		tenant_id: "tnt_2",
		conversation_id: "bcv_abc12345",
		message_id: "bcmsg_abc12345",
		body: "fixed",
		expected_revision: 1,
		client_ref: "0d6f4b8e-2f7a-4c1d-9a51-0a3c2b1d4e5f",
	};
	const route = desktopEndpoint(desktopRequestSchema.parse(request));
	assert.equal(route.method, "PATCH");
	assert.equal(
		route.path,
		"/v1/desktop/team-bridge/conversations/bcv_abc12345/messages/bcmsg_abc12345",
	);
	assert.deepEqual(route.body, {
		tenant_id: "tnt_2",
		expected_account_id: "acc_a",
		body: "fixed",
		expected_revision: 1,
		client_ref: request.client_ref,
	});
	const refused = (patch) =>
		desktopRequestSchema.safeParse({ ...request, ...patch }).success === false;
	assert.ok(refused({ extra: "x" }), "strict");
	assert.ok(refused({ expected_revision: 0 }), "revision >= 1");
	assert.ok(refused({ expected_revision: 1.5 }), "integer revision");
	assert.ok(refused({ expected_account_id: undefined }), "owner required");
	assert.ok(refused({ tenant_id: undefined }), "tenant required");
	assert.ok(refused({ client_ref: undefined }), "client_ref required");
});

test("history rows: edit fields are optional and fail soft", () => {
	const plain = teamBridgeMessageSchema.parse(own);
	assert.equal(plain.edited, undefined);
	const edited = teamBridgeMessageSchema.parse({
		...own,
		edited: true,
		edited_at: "2026-12-08T11:30:00Z",
		revision: 2,
		latest_revision: 2,
	});
	assert.equal(edited.edited, true);
	assert.equal(edited.revision, 2);
	const malformed = teamBridgeMessageSchema.parse({
		...own,
		edited: "yes",
		edited_at: 5,
		revision: 0,
		latest_revision: "2",
	});
	assert.equal(malformed.body, own.body, "the message survives");
	assert.equal(malformed.edited, undefined);
	assert.equal(malformed.edited_at, undefined);
	assert.equal(malformed.revision, undefined);
	assert.equal(malformed.latest_revision, undefined);
});

test("holds: edit_of/revision parse fail-soft and hold_superseded has its own copy", () => {
	const base = {
		message_id: "bcmsg_rev00002",
		conversation_id: "bcv_example1",
		seq: 9,
		held_at: null,
		kind: "review",
		hold_code: "review_required",
		releasable: true,
		can_deliver: true,
		can_discard: true,
		deliver_until: null,
		decision: null,
	};
	const page = parseHoldsPage({
		enabled: true,
		items: [
			{ ...base, edit_of: "bcmsg_orig0001", revision: 2 },
			{ ...base, message_id: "bcmsg_plain001" },
			{ ...base, message_id: "bcmsg_bad00001", edit_of: 7, revision: -1 },
		],
	});
	assert.equal(page.items[0].edit_of, "bcmsg_orig0001");
	assert.equal(page.items[0].revision, 2);
	assert.equal(page.items[1].edit_of, null);
	assert.equal(page.items[2].edit_of, null);
	assert.equal(page.items[2].revision, null);
	assert.equal(
		holdRefusalLabel("hold_superseded"),
		"ui.teamBridge.messageEdit.holds.superseded",
	);
});

// -- the row and the editor ------------------------------------------------------

const mount = () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	liveRoots.add(root);
	return {
		host,
		root,
		close: async () => {
			liveRoots.delete(root);
			await act(() => root.unmount());
			host.remove();
		},
	};
};
const editButtons = (host) => [
	...host.querySelectorAll("[data-message-edit-action]"),
];
const rowOf = (host, id) => host.querySelector(`[data-message-id="${id}"]`);
/* Async act with one macrotask: a save settles over microtasks and the
   editor's focus return runs on the next animation frame (a 0 ms timer here),
   so both land inside act rather than after it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const press = async (node, key, init = {}) => {
	await act(async () => {
		node.dispatchEvent(
			new KeyboardEvent("keydown", { key, bubbles: true, ...init }),
		);
		await settle();
	});
};
const click = async (node) => {
	await act(async () => {
		node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await settle();
	});
};
const type = async (field, value) => {
	const set = Object.getOwnPropertyDescriptor(
		window.HTMLTextAreaElement.prototype,
		"value",
	).set;
	await act(() => {
		set.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
};
const render = (m, props) =>
	act(() =>
		m.root.render(
			h(TeamBridgeMessageList, {
				messages: [own, agentRow, othersRow, oldRow],
				labelFor: (sender) => sender.display_label,
				accountId: "a",
				forceToolbar: true,
				...props,
			}),
		),
	);

test("Edit shows only on your own human row inside the window, and only with both gates", async () => {
	const m = mount();
	const saves = [];
	const editContext = {
		windowSeconds: WINDOW,
		now: () => NOW,
		save: async (...args) => saves.push(args),
	};
	await render(m, { editContext });
	const shown = editButtons(m.host).map(
		(button) => button.closest("[data-message-id]").dataset.messageId,
	);
	assert.deepEqual(shown, [own.id], "own row only");
	// The accessible name says whose message and when (UX U9); the editor's
	// field carries the same pair.
	assert.equal(
		editButtons(m.host)[0].getAttribute("aria-label"),
		'ui.teamBridge.messageEdit.action_named {"author":"Ada","time":"Monday"}',
	);
	await click(editButtons(m.host)[0]);
	assert.equal(
		rowOf(m.host, own.id).querySelector("textarea").getAttribute("aria-label"),
		'ui.teamBridge.messageEdit.field_label {"author":"Ada","time":"Monday"}',
	);
	await press(rowOf(m.host, own.id).querySelector("textarea"), "Escape");
	// Capability absent: no edit context, no button anywhere.
	await render(m, {});
	assert.equal(editButtons(m.host).length, 0, "no context, no Edit");
	// An optimistic row (pending delivery) is never editable.
	await render(m, {
		editContext,
		presentationOf: (message) => ({
			key: message.id,
			local: message.id === own.id,
			delivery: message.id === own.id ? { status: "pending" } : undefined,
		}),
	});
	assert.equal(editButtons(m.host).length, 0, "optimistic row");
	assert.equal(saves.length, 0);
	await m.close();
});

test("editor: Enter saves the draft, Shift+Enter does not, Save disarmed while unchanged", async () => {
	const m = mount();
	const saves = [];
	await render(m, {
		editContext: {
			windowSeconds: WINDOW,
			now: () => NOW,
			save: async (message, body) => {
				saves.push([message.id, body]);
			},
		},
	});
	await click(editButtons(m.host)[0]);
	const row = rowOf(m.host, own.id);
	const field = row.querySelector("[data-message-editor] textarea");
	assert.ok(field, "the editor replaced the body");
	assert.equal(field.value, own.body);
	assert.equal(document.activeElement, field, "focus moves into the field");
	const save = row.querySelector("[data-message-edit-save]");
	assert.equal(save.disabled, true, "unchanged text cannot be saved");
	assert.match(row.textContent, NO_NOTIFY_HINT);
	await press(field, "Enter");
	assert.equal(saves.length, 0, "Enter on unchanged text is not a save");
	await type(field, "hello world");
	assert.equal(save.disabled, false);
	await press(field, "Enter", { shiftKey: true });
	assert.equal(saves.length, 0, "Shift+Enter is a newline, not a save");
	await press(field, "Enter");
	assert.deepEqual(saves, [[own.id, "hello world"]]);
	assert.equal(
		rowOf(m.host, own.id).querySelector("[data-message-editor]"),
		null,
		"a landed save closes the editor",
	);
	await m.close();
});

test("editor: Esc cancels without saving and Cancel does the same", async () => {
	const m = mount();
	const saves = [];
	await render(m, {
		editContext: {
			windowSeconds: WINDOW,
			now: () => NOW,
			save: async (...args) => saves.push(args),
		},
	});
	await click(editButtons(m.host)[0]);
	let field = rowOf(m.host, own.id).querySelector("textarea");
	await type(field, "draft that goes away");
	await press(field, "Escape");
	assert.equal(rowOf(m.host, own.id).querySelector("textarea"), null);
	assert.match(rowOf(m.host, own.id).textContent, ORIGINAL_BODY);
	await click(editButtons(m.host)[0]);
	field = rowOf(m.host, own.id).querySelector("textarea");
	assert.equal(field.value, own.body, "a reopened editor starts from the body");
	await click(
		rowOf(m.host, own.id).querySelector("[data-message-edit-cancel]"),
	);
	assert.equal(rowOf(m.host, own.id).querySelector("textarea"), null);
	// Esc with focus on Save or Cancel cancels too (UX U13): the hint says so.
	for (const control of [
		"[data-message-edit-save]",
		"[data-message-edit-cancel]",
	]) {
		await click(editButtons(m.host)[0]);
		await type(rowOf(m.host, own.id).querySelector("textarea"), "draft");
		await press(rowOf(m.host, own.id).querySelector(control), "Escape");
		assert.equal(
			rowOf(m.host, own.id).querySelector("[data-message-editor]"),
			null,
			`Esc on ${control} cancels`,
		);
	}
	assert.equal(saves.length, 0);
	await m.close();
});

test("editor: Esc is ignored while a save is pending", async () => {
	const m = mount();
	let finish;
	await render(m, {
		editContext: {
			windowSeconds: WINDOW,
			now: () => NOW,
			save: () =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		},
	});
	await click(editButtons(m.host)[0]);
	const editor = () =>
		rowOf(m.host, own.id).querySelector("[data-message-editor]");
	await type(editor().querySelector("textarea"), "hello world");
	await press(editor().querySelector("textarea"), "Enter");
	await press(editor().querySelector("[data-message-edit-save]"), "Escape");
	await press(editor().querySelector("textarea"), "Escape");
	assert.ok(editor(), "a pending save is not cancelled by Esc");
	await act(async () => {
		finish();
		await settle();
	});
	assert.equal(editor(), null);
	await m.close();
});

test("editor: a refresh while editing never moves expected_revision; the conflict shows the newer body, then adopts it", async () => {
	const m = mount();
	/* A hub stand-in: revision 2 exists as soon as the other window saves it;
	   any save naming another revision is refused as `edit_conflict`. */
	let hubRevision = 1;
	const saves = [];
	const props = {
		editContext: {
			windowSeconds: WINDOW,
			now: () => NOW,
			save: async (_message, body, receipt) => {
				saves.push([receipt.expectedRevision, body]);
				if (receipt.expectedRevision !== hubRevision)
					throw Object.assign(new Error("refused"), {
						status: 409,
						code: "edit_conflict",
					});
			},
		},
	};
	await render(m, props);
	await click(editButtons(m.host)[0]);
	const row = () => rowOf(m.host, own.id);
	const field = () => row().querySelector("textarea");
	await type(field(), "my careful fix");
	// Another window saves revision 2; a background refresh lands it under
	// the open editor. Nothing on screen shows it yet.
	hubRevision = 2;
	const newer = {
		...own,
		body: "OTHER WINDOW TEXT",
		revision: 2,
		edited: true,
	};
	await render(m, { ...props, messages: [newer] });
	assert.equal(field().value, "my careful fix", "draft survives the refresh");
	assert.equal(row().querySelector("[data-message-edit-latest]"), null);
	await press(field(), "Enter");
	assert.deepEqual(saves[0], [1, "my careful fix"], "the OPENED revision");
	assert.equal(
		row().querySelector('[role="alert"]').textContent,
		"ui.teamBridge.messageEdit.error.conflict",
	);
	assert.equal(field().value, "my careful fix", "the draft is kept");
	const latest = row().querySelector("[data-message-edit-latest]");
	assert.ok(latest, "the conflict draws the newer body");
	assert.match(latest.textContent, OTHER_WINDOW_TEXT);
	assert.match(latest.textContent, LATEST_LABEL);
	assert.ok(
		field().getAttribute("aria-describedby").split(" ").includes(latest.id),
		"the field is described by the quote",
	);
	// Only now, with revision 2 on screen, does the next save name it.
	await press(field(), "Enter");
	assert.deepEqual(saves.at(-1), [2, "my careful fix"]);
	assert.equal(field(), null, "closes once the hub takes it");
	await m.close();
});

test("editor: a conflict adopts once; a revision arriving while merging is not swapped in, and the next save meets its own conflict", async () => {
	const m = mount();
	let hubRevision = 1;
	const saves = [];
	const props = {
		editContext: {
			windowSeconds: WINDOW,
			now: () => NOW,
			save: async (_message, body, receipt) => {
				saves.push([receipt.expectedRevision, body]);
				if (receipt.expectedRevision !== hubRevision)
					throw Object.assign(new Error("refused"), {
						status: 409,
						code: "edit_conflict",
					});
			},
		},
	};
	const at = (revision, body) => [{ ...own, body, revision, edited: true }];
	await render(m, props);
	await click(editButtons(m.host)[0]);
	const row = () => rowOf(m.host, own.id);
	const field = () => row().querySelector("textarea");
	const quote = () => row().querySelector("[data-message-edit-latest]");
	await type(field(), "my fix");
	hubRevision = 2;
	await render(m, { ...props, messages: at(2, "REV2") });
	await press(field(), "Enter");
	assert.match(quote().textContent, REV2_TEXT);
	// The person merges with what they see; meanwhile revision 3 lands.
	await type(field(), "my fix, merged with REV2");
	hubRevision = 3;
	await render(m, { ...props, messages: at(3, "REV3") });
	assert.match(quote().textContent, REV2_TEXT, "the quote is not swapped");
	assert.doesNotMatch(quote().textContent, REV3_TEXT);
	await press(field(), "Enter");
	assert.deepEqual(
		saves.at(-1),
		[2, "my fix, merged with REV2"],
		"the save names the revision on screen",
	);
	assert.equal(
		row().querySelector('[role="alert"]').textContent,
		"ui.teamBridge.messageEdit.error.conflict",
	);
	assert.match(quote().textContent, REV3_TEXT, "its own conflict draws rev 3");
	assert.equal(field().value, "my fix, merged with REV2", "draft kept");
	await press(field(), "Enter");
	assert.deepEqual(saves.at(-1), [3, "my fix, merged with REV2"]);
	assert.equal(field(), null, "lands once rev 3 was on screen");
	assert.deepEqual(
		saves.map(([revision]) => revision),
		[1, 2, 3],
	);
	await m.close();
});

test("editor: a conflict whose re-read shows nothing newer does not claim a version is shown", async () => {
	const m = mount();
	const saves = [];
	const props = {
		editContext: {
			windowSeconds: WINDOW,
			now: () => NOW,
			save: async (_message, body, receipt) => {
				saves.push([receipt.expectedRevision, body]);
				if (receipt.expectedRevision < 2)
					throw Object.assign(new Error("refused"), {
						status: 409,
						code: "edit_conflict",
					});
			},
		},
	};
	await render(m, props);
	await click(editButtons(m.host)[0]);
	const row = () => rowOf(m.host, own.id);
	const field = () => row().querySelector("textarea");
	const alert = () => row().querySelector('[role="alert"]')?.textContent;
	await type(field(), "x fix");
	// History lags: the re-read still says revision 1.
	await press(field(), "Enter");
	assert.equal(alert(), "ui.teamBridge.messageEdit.error.failed");
	assert.equal(row().querySelector("[data-message-edit-latest]"), null);
	assert.equal(saves.length, 1, "no automatic retry");
	assert.equal(field().value, "x fix", "draft kept");
	// When the newer revision does arrive, that conflict adopts it and the
	// copy that says it is shown becomes true.
	await render(m, {
		...props,
		messages: [{ ...own, body: "LATER REV2", revision: 2, edited: true }],
	});
	assert.equal(alert(), "ui.teamBridge.messageEdit.error.conflict");
	assert.match(
		row().querySelector("[data-message-edit-latest]").textContent,
		LATER_REV2_TEXT,
	);
	await press(field(), "Enter");
	assert.deepEqual(saves.at(-1), [2, "x fix"]);
	assert.equal(field(), null);
	await m.close();
});

test("editor: window_closed and not_permitted disarm Save until the text changes; other refusals keep it armed", async () => {
	const m = mount();
	let refusal = null;
	const saves = [];
	await render(m, {
		editContext: {
			windowSeconds: WINDOW,
			now: () => NOW,
			save: async (_message, body, receipt) => {
				saves.push([body, receipt.clientRef]);
				if (refusal) throw Object.assign(new Error("refused"), refusal);
			},
		},
	});
	await click(editButtons(m.host)[0]);
	const row = () => rowOf(m.host, own.id);
	const field = () => row().querySelector("textarea");
	const save = () => row().querySelector("[data-message-edit-save]");
	const alert = () => row().querySelector('[role="alert"]')?.textContent;
	for (const [code, copy] of [
		["edit_window_closed", "window_closed"],
		["edit_not_permitted", "not_permitted"],
	]) {
		refusal = { status: 409, code };
		await type(field(), `fix for ${code}`);
		await press(field(), "Enter");
		assert.equal(alert(), `ui.teamBridge.messageEdit.error.${copy}`);
		assert.equal(field().value, `fix for ${code}`, "draft kept");
		assert.equal(save().disabled, true, `${code}: Save disarmed`);
		const before = saves.length;
		await press(field(), "Enter");
		assert.equal(saves.length, before, `${code}: Enter is not a retry`);
		await type(field(), `fix for ${code}!`);
		assert.equal(save().disabled, false, `${code}: a changed text re-arms`);
	}
	// A generic failure may be transient: Save stays armed, and the retry of
	// the SAME text reuses its client_ref so the hub can deduplicate it.
	refusal = { status: 500 };
	await type(field(), "retry me");
	await press(field(), "Enter");
	assert.equal(alert(), "ui.teamBridge.messageEdit.error.failed");
	assert.equal(save().disabled, false);
	await press(field(), "Enter");
	const [first, retry] = saves.slice(-2);
	assert.equal(first[0], "retry me");
	assert.equal(retry[1], first[1], "same text, same client_ref");
	await type(field(), "retry me, changed");
	await press(field(), "Enter");
	assert.notEqual(saves.at(-1)[1], first[1], "changed text, new client_ref");
	assert.equal(
		new Set(saves.map(([, ref]) => ref)).size,
		saves.length - 1,
		"only the one retry shared a key",
	);
	await m.close();
});

test("editor: while a save is pending the editor is busy and Save says Saving", async () => {
	const m = mount();
	let finish;
	await render(m, {
		editContext: {
			windowSeconds: WINDOW,
			now: () => NOW,
			save: () =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		},
	});
	await click(editButtons(m.host)[0]);
	const row = () => rowOf(m.host, own.id);
	const editor = () => row().querySelector("[data-message-editor]");
	const save = () => row().querySelector("[data-message-edit-save]");
	// Both labels sit in one grid cell (sized to the longer); the inactive
	// one is invisible and aria-hidden, so the accessible name is the other.
	const saveName = () =>
		[...save().querySelectorAll("span span")]
			.filter((s) => s.getAttribute("aria-hidden") !== "true")
			.map((s) => s.textContent)
			.join("");
	const saveHidden = () =>
		[...save().querySelectorAll("span span[aria-hidden='true']")].map((s) => [
			s.textContent,
			s.classList.contains("invisible"),
		]);
	assert.equal(editor().getAttribute("aria-busy"), null);
	assert.equal(saveName(), "ui.teamBridge.messageEdit.save");
	assert.deepEqual(saveHidden(), [["ui.teamBridge.messageEdit.saving", true]]);
	assert.equal(
		save().parentElement,
		row().querySelector("[data-message-edit-cancel]").parentElement,
		"Cancel and Save share one wrapping group",
	);
	assert.match(row().textContent, KEY_HINT);
	await type(row().querySelector("textarea"), "hello world");
	await press(row().querySelector("textarea"), "Enter");
	assert.equal(editor().getAttribute("aria-busy"), "true");
	assert.equal(saveName(), "ui.teamBridge.messageEdit.saving");
	assert.deepEqual(saveHidden(), [["ui.teamBridge.messageEdit.save", true]]);
	assert.equal(save().disabled, true);
	await act(async () => {
		finish();
		await settle();
	});
	assert.equal(editor(), null, "closes once it lands");
	await m.close();
});

test("Edit disappears when the window closes, on one timer and no tick", async () => {
	const m = mount();
	let clock = NOW;
	// Inside the window by 30 ms of the story clock.
	const closing = {
		...own,
		created_at: new Date(NOW - WINDOW * 1000 + 30).toISOString(),
	};
	const timers = [];
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (fn, ms, ...rest) => {
		timers.push(ms);
		return realSetTimeout(fn, ms, ...rest);
	};
	try {
		await render(m, {
			messages: [closing],
			editContext: {
				windowSeconds: WINDOW,
				now: () => clock,
				save: async () => {},
			},
		});
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
	assert.equal(editButtons(m.host).length, 1);
	assert.ok(timers.includes(30), `one timer at the deadline: ${timers}`);
	// The clock passing the deadline alone re-renders nothing ...
	clock = NOW + 31;
	assert.equal(editButtons(m.host).length, 1, "no per-second re-render");
	// ... the deadline timer does.
	await act(() => new Promise((resolve) => realSetTimeout(resolve, 60)));
	assert.equal(editButtons(m.host).length, 0, "gone at the deadline");
	await m.close();
});

test("thread pane: Esc in an editor cancels the edit and leaves the pane open", async () => {
	const m = mount();
	let closes = 0;
	const root = { ...own, created_at: new Date(NOW - 60_000).toISOString() };
	const reply = {
		...root,
		id: "bcmsg_reply0001",
		seq: 2,
		body: "my reply",
		thread_root_id: root.id,
	};
	await act(() =>
		m.root.render(
			h(TeamBridgeThreadPaneView, {
				root: { ...root, reply_count: 1 },
				replies: [reply],
				state: "ready",
				labelFor: (sender) => sender.display_label,
				accountId: "a",
				onClose: () => {
					closes += 1;
				},
				onRetry() {},
				onSend: async () => {},
				editContext: {
					windowSeconds: WINDOW,
					now: () => NOW,
					save: async () => {},
					initialEditingId: reply.id,
				},
			}),
		),
	);
	await act(settle);
	const pane = m.host.querySelector("aside");
	assert.ok(pane, "the real pane mounted");
	const field = rowOf(pane, reply.id).querySelector(
		"[data-message-editor] textarea",
	);
	assert.ok(field, "the reply's editor is open inside the pane");
	await press(field, "Escape");
	assert.equal(closes, 0, "the pane stays open");
	assert.equal(
		rowOf(pane, reply.id).querySelector("[data-message-editor]"),
		null,
		"the editor closed",
	);
	// Esc on the editor's Cancel button: the editor closes, the pane stays.
	await click(
		rowOf(pane, reply.id).querySelector("[data-message-edit-action]"),
	);
	await press(
		rowOf(pane, reply.id).querySelector("[data-message-edit-cancel]"),
		"Escape",
	);
	assert.equal(closes, 0, "Esc on Cancel leaves the pane open");
	assert.equal(
		rowOf(pane, reply.id).querySelector("[data-message-editor]"),
		null,
		"Esc on Cancel closed the editor",
	);
	// Control: the pane's own Esc still closes it from anywhere else inside.
	await press(pane.querySelector("[data-thread-close]") ?? pane, "Escape");
	assert.equal(closes, 1, "a second Esc closes the pane");
	await m.close();
});

test("the edited label follows the clock with an edited_at tooltip", async () => {
	const m = mount();
	await render(m, {
		messages: [
			{ ...own, edited: true, edited_at: "2026-12-08T11:30:00Z", revision: 2 },
		],
	});
	const label = m.host.querySelector("[data-message-edited]");
	assert.ok(label);
	assert.equal(label.textContent, "ui.teamBridge.messageEdit.edited");
	// A machine-readable time with an accessible name, not a hover-only title.
	assert.equal(label.tagName, "TIME");
	assert.equal(label.getAttribute("datetime"), "2026-12-08T11:30:00Z");
	assert.equal(
		label.getAttribute("aria-label"),
		'ui.teamBridge.messageEdit.edited_tooltip {"time":"Monday"}',
	);
	assert.equal(label.getAttribute("title"), null);
	assert.equal(
		label.previousElementSibling?.tagName,
		"TIME",
		"after the timestamp",
	);
	await render(m, { messages: [own] });
	assert.equal(m.host.querySelector("[data-message-edited]"), null);
	await m.close();
});
