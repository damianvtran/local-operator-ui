import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";

process.env.TEAM_BRIDGE_PLAIN_MENUS = "1";
globalThis.requestAnimationFrame ??= (callback) =>
	setTimeout(() => callback(Date.now()), 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
const { deferred, mount, ui, until } = await import(
	"./fixtures/team-bridge-auth-owner-page.mjs"
);

const ACCOUNT = "acct_a";
const SHARED = "org_shared";
const OTHER = "org_other";
const NOW = "2026-11-17T10:00:00Z";
const person = (account_id, state = "active") => ({
	account_id,
	kind: "human",
	display_label: account_id,
	state,
	role: "member",
});
const room = (id, tenant_id, name, kind, state) => ({
	id,
	tenant_id,
	name,
	kind,
	visibility: "private",
	agent_capable: false,
	status: "open",
	created_by: "acct_host",
	last_message_at: NOW,
	latest_seq: 0,
	members: [person("acct_host"), person(ACCOUNT, state)],
	last_read_seq: 0,
	unread_count: 0,
	muted: false,
	member: true,
	discoverable: false,
});
const HOME = room("bcv_home", SHARED, "Home room", "group", "active");
const GROUP = room(
	"bcv_invited",
	OTHER,
	"Private design group",
	"group",
	"invited",
);
const CHANNEL = room(
	"bcv_channel",
	SHARED,
	"release-room",
	"channel",
	"invited",
);
const joinReceipt = (row) => ({
	...row,
	members: [person("acct_host"), person(ACCOUNT)],
});
const success = (result) => ({ status: 200, body: { result } });
const refused = () => ({
	status: 403,
	body: { detail: { code: "not_a_member" } },
});
const button = (host, text) =>
	[...host.querySelectorAll("button")].find(
		(node) => node.textContent.trim() === text,
	);
const click = async (element) => {
	assert.ok(element, "the requested control is mounted");
	await act(async () => {
		element.dispatchEvent(
			new window.MouseEvent("click", {
				bubbles: true,
				cancelable: true,
				button: 0,
			}),
		);
	});
};
const nav = (host) => host.querySelector("[data-nav-receipt]");
const history = (fixture, id = GROUP.id) =>
	fixture.calls.filter(
		(call) =>
			call.op === "team_bridge.messages.list" &&
			call.conversation_id === id &&
			call.owner,
	);
const joinCalls = (fixture) =>
	fixture.calls.filter((call) => call.op === "team_bridge.conversations.join");
const shellAlertCount = () =>
	ui.toasts.filter((toast) => toast === "Invitations").length;

function seedRooms(fixture, getInvites) {
	fixture.unreadFor = () => ({
		total: 0,
		organizations: [],
		conversations: [],
	});
	fixture.listFor = (request) => ({
		conversations:
			request.status === "archived"
				? []
				: [HOME, ...getInvites()].filter(
						(row) =>
							request.scope === "account" ||
							row.tenant_id === (request.tenant_id ?? SHARED),
					),
	});
}

test("an account invitation polls in with zero unread, routes across orgs, retries Join, then opens private history", async () => {
	let invites = [];
	let replyToJoin = deferred();
	let attempts = 0;
	const alertsBefore = shellAlertCount();
	const app = await mount({
		path: "/team-bridge?tenant=org_shared",
		waitReady: false,
		receiptNav: true,
		watcher: true,
		seed: ({ fixture }) => {
			seedRooms(fixture, () => invites);
			fixture.notAMember.add(GROUP.id);
			fixture.joinFor = async () => {
				const current = ++attempts;
				await replyToJoin.promise;
				if (current === 1) return refused();
				const joined = joinReceipt(GROUP);
				invites = [joined];
				fixture.notAMember.delete(GROUP.id);
				fixture.historyByConversation.set(GROUP.id, [
					{
						id: "bmsg_private",
						seq: 1,
						kind: "text",
						origin: "human",
						body: "Private transcript after Join",
						created_at: NOW,
						conversation_id: GROUP.id,
						sender: {
							kind: "human",
							account_id: "acct_host",
							display_label: "Host",
						},
					},
				]);
				return success(joined);
			};
		},
	});
	try {
		const { client, fixture, host } = app;
		const key = ui.teamBridgeKeys.conversations("all", ACCOUNT);
		await until(
			() =>
				client
					.getQueryData(key)
					?.conversations.some((row) => row.id === HOME.id) &&
				host.querySelector('[data-conversation-id="bcv_home"]'),
			"home organization and account baseline settled",
		);
		assert.equal(nav(host)?.getAttribute("aria-label"), "Team Bridge");
		assert.equal(shellAlertCount(), alertsBefore);

		invites = [GROUP];
		const poll = () =>
			act(async () => {
				await client.refetchQueries({ queryKey: key, exact: true });
			});
		await poll();
		await until(
			() => nav(host)?.getAttribute("href") === "/team-bridge?view=invitations",
			"app nav lands on invitations",
		);
		assert.match(nav(host).getAttribute("aria-label"), /1 pending invitation/);
		assert.ok(
			host.querySelector('[aria-label="1 invitation waiting for you"]'),
			"the in-route rail also counts the cross-org receipt",
		);
		assert.equal(shellAlertCount(), alertsBefore + 1);
		const alert = ui.toastOptions.at(-1);
		assert.match(alert.description, /Private design group/);
		await poll();
		assert.equal(
			shellAlertCount(),
			alertsBefore + 1,
			"the next account poll is quiet",
		);
		assert.equal(
			history(fixture).length,
			0,
			"neither the shell nor the rail warmed private history",
		);
		await act(async () => alert.action.onClick());
		const receipt = () =>
			[...host.querySelectorAll("button")].find(
				(node) =>
					node.textContent.includes("Private design group") &&
					node.textContent.includes("Invited"),
			);
		await until(receipt, "alert click lands on the invitation list");
		await click(receipt());
		const banner = () =>
			host.textContent.includes(
				"You’ve been invited to join this conversation",
			);
		await until(banner, "selecting a cross-org receipt opens its Join banner");
		assert.equal(history(fixture).length, 0);
		assert.doesNotMatch(
			host.textContent,
			/Private transcript|Could not load messages/,
		);
		assert.equal(host.querySelector('[contenteditable="true"]'), null);
		await click(button(host, "Join"));
		await until(() => joinCalls(fixture).length === 1, "one Join was sent");
		assert.deepEqual(
			joinCalls(fixture).map(
				({ conversation_id, tenant_id, expected_account_id }) => [
					conversation_id,
					tenant_id,
					expected_account_id,
				],
			),
			[[GROUP.id, OTHER, ACCOUNT]],
		);
		await until(
			() =>
				button(host, "Join")?.disabled &&
				button(host, "Join")?.getAttribute("aria-busy") === "true",
			"the pending Join is announced and cannot be pressed again",
		);
		assert.equal(history(fixture).length, 0);
		await act(async () => replyToJoin.resolve());
		await until(
			() => host.textContent.includes("Couldn’t join this conversation"),
			"a refusal shows retryable copy",
		);
		assert.equal(history(fixture).length, 0);
		assert.equal(
			nav(host).getAttribute("href"),
			"/team-bridge?view=invitations",
		);

		replyToJoin = deferred();
		await click(button(host, "Join"));
		await until(
			() => joinCalls(fixture).length === 2,
			"retry sent its own Join",
		);
		await act(async () => replyToJoin.resolve());
		await until(
			() =>
				history(fixture).length > 0 &&
				nav(host)?.getAttribute("href") === "/team-bridge",
			"successful receipt unlocks history and clears the nav invite count",
		);
		await until(
			() => host.textContent.includes("Private transcript after Join"),
			"the authorized transcript renders",
		);
		assert.ok(history(fixture).every((call) => call.tenant_id === OTHER));
		assert.equal(
			host.querySelector('[aria-label="1 invitation waiting for you"]'),
			null,
		);
		assert.equal(banner(), false);
	} finally {
		replyToJoin.resolve();
		await app.close();
	}
});

test("a late Join rejection stays on its own room and cannot unlock another invitation", async () => {
	const held = deferred();
	const app = await mount({
		path: `/team-bridge?tenant=${SHARED}`,
		waitReady: false,
		receiptNav: true,
		seed: ({ fixture }) => {
			seedRooms(fixture, () => [CHANNEL, { ...GROUP, tenant_id: SHARED }]);
			fixture.joinFor = async () => {
				await held.promise;
				// A decoded success for the wrong room is still a refusal for this press.
				return success(joinReceipt({ ...GROUP, tenant_id: SHARED }));
			};
		},
	});
	try {
		const { host, fixture } = app;
		const channel = () =>
			host.querySelector(`[data-conversation-id="${CHANNEL.id}"]`);
		const group = () =>
			host.querySelector(`[data-conversation-id="${GROUP.id}"]`);
		await until(() => channel() && group(), "both pending rooms have rows");
		await click(channel());
		await until(() => button(host, "Join"), "first invite is selected");
		await click(button(host, "Join"));
		await until(() => joinCalls(fixture).length === 1, "Join is held");
		await click(group());
		await until(
			() => button(host, "Join") && !button(host, "Join").disabled,
			"another invite has its own idle CTA",
		);
		await act(async () => held.resolve());
		await until(
			() =>
				app.client
					.getMutationCache()
					.getAll()
					.some((mutation) =>
						mutation.state.error?.message.includes("did not match the target"),
					),
			"mismatched receipt was refused",
		);
		assert.doesNotMatch(host.textContent, /Couldn’t join this conversation/);
		assert.equal(
			history(fixture).length + history(fixture, CHANNEL.id).length,
			0,
		);
		assert.equal(
			nav(host).getAttribute("aria-label"),
			"Team Bridge, 2 pending invitations",
		);
	} finally {
		held.resolve();
		await app.close();
	}
});
