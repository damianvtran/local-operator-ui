import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * Team Bridge human message edit: the two pieces that OWN the gate and the
 * not-optimistic rule, through the SHIPPED modules (review round 1, m2).
 *
 *     node --test scripts/team-bridge-message-edit-page.test.mjs
 *
 *  - PAGE: `TeamBridgePageView` builds the one edit context the timeline and
 *    the thread pane share. A server render of the real view proves each of
 *    daemon off, hub off, cannot compose, archived and read-only withholds
 *    every Edit, against a control where both gates are on.
 *  - OPTIONS: the exact options object `useEditTeamBridgeMessage` hands to
 *    `useMutation`: the editor's revision and idempotency key reach the wire
 *    unchanged, history, the hold list and (for a reply) the thread are
 *    re-read after a success AND a refusal, and a stale owner does neither.
 *
 * The bundle recipe is `team-bridge-archive.test.mjs`'s (same reasons: the
 * page pulls the shared composer, MUI and the brand mark).
 */
const CHAT_SIDEBAR = /chat\/components\/chat-sidebar$/;
const ANY = /.*/;
const AUTHORITY_CHANGED = /authority changed/;
const chatSidebarSource = readFileSync(
	`${process.cwd()}/src/renderer/src/features/chat/components/chat-sidebar.tsx`,
	"utf8",
);
const rowCurrentLiteral = chatSidebarSource.match(
	/export const rowCurrent =\s*("[^"]+")/,
)?.[1];
if (!rowCurrentLiteral)
	throw new Error("rowCurrent literal not found in chat-sidebar.tsx");
const chatSidebarStub = {
	name: "chat-sidebar-stub",
	setup(pluginBuild) {
		pluginBuild.onResolve({ filter: CHAT_SIDEBAR }, () => ({
			path: "chat-sidebar-stub",
			namespace: "stub",
		}));
		pluginBuild.onLoad({ filter: ANY, namespace: "stub" }, () => ({
			contents: `export const rowCurrent = ${rowCurrentLiteral};`,
			loader: "js",
		}));
	},
};

const ROOT = process.cwd();
const bundle = await build({
	stdin: {
		contents: `
			export { TeamBridgePageView } from "./src/renderer/src/features/team-bridge/team-bridge-page";
			export { messageEditMutationOptions, teamBridgeKeys } from "./src/renderer/src/features/team-bridge/use-team-bridge";
			export { holdsKey } from "./src/renderer/src/features/team-bridge/team-bridge-holds-keys";
		`,
		resolveDir: ROOT,
		sourcefile: "team-bridge-message-edit-page.mjs",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	external: [
		"@tanstack/react-query",
		"react",
		"react-dom",
		"react-dom/server",
		"react/jsx-runtime",
	],
	jsx: "automatic",
	define: { "import.meta.env": "__viteEnv" },
	banner: {
		js: 'const __viteEnv = {}; import { createRequire as __loCreateRequire } from "node:module"; const require = __loCreateRequire(import.meta.url);',
	},
	loader: {
		".css": "empty",
		".svg": "text",
		".png": "dataurl",
		".webp": "dataurl",
		".ttf": "empty",
		".woff": "empty",
		".woff2": "empty",
		".eot": "empty",
	},
	plugins: [chatSidebarStub],
	alias: {
		"@shared": `${ROOT}/src/renderer/src/shared`,
		"@features": `${ROOT}/src/renderer/src/features`,
		"@assets": `${ROOT}/src/renderer/src/assets`,
	},
	write: false,
});
const modulePath = new URL(
	`./_team-bridge-message-edit-page-${process.pid}.mjs`,
	import.meta.url,
);
await writeFile(modulePath, bundle.outputFiles[0].text);
process.on("exit", () => {
	try {
		unlinkSync(modulePath.pathname);
	} catch {
		// already gone
	}
});

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { QueryClient } = await import("@tanstack/react-query");
const ui = await import(modulePath.href);

// ------------------------------------------------------------------ page

const conversation = (patch = {}) => ({
	id: "bcv_1",
	tenant_id: "tnt_1",
	kind: "channel",
	name: "launch",
	visibility: "tenant",
	agent_capable: false,
	status: "open",
	created_by: "acct_self",
	last_message_at: "2026-12-08T10:00:00Z",
	latest_seq: 1,
	members: [
		{
			account_id: "acct_self",
			kind: "human",
			display_label: "Ada",
			role: "owner",
			state: "active",
		},
	],
	last_read_seq: 1,
	unread_count: 0,
	muted: false,
	can_administer: true,
	...patch,
});
/* Sent a minute ago: well inside the hub's window on the real clock the page
   uses (the page injects no clock). */
const ownMessage = () => ({
	id: "bcmsg_own00001",
	conversation_id: "bcv_1",
	seq: 1,
	sender: { account_id: "acct_self", kind: "human", display_label: "Ada" },
	body: "helo world",
	origin: "human",
	created_at: new Date(Date.now() - 60_000).toISOString(),
});
const viewProps = ({ row = conversation(), ...patch } = {}) => {
	return {
		selfAccountId: "acct_self",
		conversations: [row],
		target: { type: "conversation", id: row.id },
		messages: [ownMessage()],
		organizations: [
			{ tenantId: "tnt_1", name: "Minerva", role: "owner", unread: 0 },
		],
		scope: "tnt_1",
		totalUnread: 0,
		listState: "ready",
		messageState: "ready",
		onTarget: () => {},
		onSend: () => {},
		onNewChannel: () => {},
		onRetry: () => {},
		onScopeChange: () => {},
		onJoin: () => {},
		onNotifyChange: () => {},
		onArchive: () => {},
		onUnarchive: () => {},
		onDelete: async () => {},
		messageEditCapabilityState: "enabled",
		messageEditCapability: { version: 1, enabled: true, window_seconds: 900 },
		onEditMessage: async () => {},
		...patch,
	};
};
const render = (props) =>
	renderToStaticMarkup(createElement(ui.TeamBridgePageView, props));
const editActions = (html) => html.split("data-message-edit-action").length - 1;
const OWN_ROW = /data-message-id="bcmsg_own00001"/;

test("page: both gates on and a writable open room offer Edit on your own row", () => {
	assert.equal(editActions(render(viewProps())), 1);
});

test("page: each closed gate or unwritable room withholds every Edit", () => {
	const cases = {
		"daemon route not advertised": { messageEditCapabilityState: "unknown" },
		"daemon route unpaired": { messageEditCapabilityState: "unpaired" },
		"hub block off": { messageEditCapability: null },
		"no edit handler": { onEditMessage: undefined },
		"read-only view": { readOnly: true },
		"archived room": {
			row: conversation({
				status: "archived",
				archived_at: "2026-12-08T09:00:00Z",
				archived_by: "acct_self",
			}),
		},
	};
	for (const [name, patch] of Object.entries(cases)) {
		const html = render(viewProps(patch));
		// The row is still drawn: Edit is missing because of the gate, not
		// because the conversation failed to render.
		assert.match(html, OWN_ROW, `${name}: own row rendered`);
		assert.equal(editActions(html), 0, name);
	}
	/* Cannot compose in an OPEN room for a reason other than read-only (the
	   read-only case above is one `canCompose` term): a merged view whose
	   row's organization this reader no longer knows. The page draws no
	   timeline there, so the claim is only that nothing offers Edit. */
	const unknownOrg = render(
		viewProps({ scope: "all", row: conversation({ tenant_id: "tnt_gone" }) }),
	);
	assert.equal(editActions(unknownOrg), 0, "cannot compose (unknown org)");
});

// --------------------------------------------------------------- options

const seededClient = () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, gcTime: 0 } },
	});
	client.setQueryData(["radient-user", "user"], {
		account: { id: "acct_self" },
	});
	client.setQueryData(ui.teamBridgeKeys.statusFor("acct_self"), {
		account_id: "acct_self",
		state: "ready",
		local: { enabled: true },
		read_only: false,
	});
	const invalidated = [];
	client.invalidateQueries = async (filters) => {
		invalidated.push(filters);
	};
	return { client, invalidated };
};
const vars = (patch = {}) => ({
	conversationId: "bcv_1",
	tenantId: "tnt_1",
	messageId: "bcmsg_own00001",
	body: "hello world",
	expectedRevision: 3,
	clientRef: "ref-from-the-editor",
	...patch,
});
const keyOf = (filters) => JSON.stringify(filters.queryKey);

test("options: the editor's revision and client_ref reach the wire unchanged", async () => {
	const { client } = seededClient();
	const sent = [];
	const previous = globalThis.window;
	globalThis.window = {
		api: {
			desktop: {
				request: async (request) => {
					sent.push(request);
					return request.op === "capabilities"
						? {
								status: 200,
								body: {
									result: {
										features: { team_bridge_conversation_owner_guard: 1 },
									},
								},
							}
						: { status: 200, body: { result: {} } };
				},
			},
		},
	};
	try {
		await ui.messageEditMutationOptions(client).mutationFn(vars());
		await ui.messageEditMutationOptions(client).mutationFn(vars());
	} finally {
		globalThis.window = previous;
		client.clear();
	}
	const edits = sent.filter((r) => r.op === "team_bridge.messages.edit");
	assert.equal(edits.length, 2);
	for (const edit of edits) {
		assert.equal(edit.expected_revision, 3);
		assert.equal(edit.client_ref, "ref-from-the-editor", "never re-minted");
		assert.equal(edit.expected_account_id, "acct_self");
		assert.equal(edit.tenant_id, "tnt_1");
	}
});

test("options: history and the hold list are re-read after a refusal, the thread too for a reply", async () => {
	const { client, invalidated } = seededClient();
	const options = ui.messageEditMutationOptions(client);
	const refusal = Object.assign(new Error("refused"), {
		status: 409,
		code: "edit_conflict",
	});
	await options.onSettled(undefined, refusal, vars());
	const history = JSON.stringify(ui.teamBridgeKeys.messages("bcv_1", "tnt_1"));
	const holds = JSON.stringify(ui.holdsKey("acct_self"));
	const replies = JSON.stringify(
		ui.teamBridgeKeys.replies("tnt_1", "bcv_1", "bcmsg_root0001"),
	);
	assert.deepEqual(invalidated.map(keyOf).sort(), [history, holds].sort());
	assert.equal(
		invalidated.find((f) => keyOf(f) === holds).exact,
		true,
		"the hold list only, never every per-hold lookup",
	);
	invalidated.length = 0;
	await options.onSettled({}, null, vars({ threadRootId: "bcmsg_root0001" }));
	assert.deepEqual(
		invalidated.map(keyOf).sort(),
		[history, holds, replies].sort(),
	);
	client.clear();
});

test("options: a stale owner neither dispatches nor re-reads", async () => {
	const { client, invalidated } = seededClient();
	const options = ui.messageEditMutationOptions(client, () => false);
	assert.throws(() => options.mutationFn(vars()), AUTHORITY_CHANGED);
	await options.onSettled(undefined, new Error("x"), vars());
	assert.equal(invalidated.length, 0);
	client.clear();
});
