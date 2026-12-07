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
const OTHER_ACCOUNT = "acct_b";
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
function press(element) {
	assert.ok(element, "the requested control is mounted");
	element.dispatchEvent(
		new window.MouseEvent("click", {
			bubbles: true,
			cancelable: true,
			button: 0,
		}),
	);
}
const click = (element) => act(async () => press(element));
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
const accountKey = ui.teamBridgeKeys.conversations("all", ACCOUNT);
const pollAccount = ({ client }) =>
	act(async () => client.refetchQueries({ queryKey: accountKey, exact: true }));
const listScopes = ({ fixture }) =>
	fixture.calls
		.filter(
			(call) =>
				call.op === "team_bridge.conversations.list" &&
				call.status !== "archived",
		)
		.map((call) => (call.scope === "account" ? "account" : call.tenant_id));
const invitationsPane = (host) =>
	host.querySelector('section[aria-label="Invitations"]');
const receiptButton = (host) =>
	[...(invitationsPane(host)?.querySelectorAll("button") ?? [])].find(
		(node) =>
			node.textContent.includes(GROUP.name) &&
			node.textContent.includes("Invited"),
	);
const inviteBanner = (host) =>
	host.textContent.includes("You’ve been invited to join this conversation");
const joinError = (host) =>
	host.textContent.includes("Couldn’t join this conversation");
const badgeCount = (host) => Number(nav(host)?.textContent);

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

const untilAccountBaseline = ({ client, host }) =>
	until(
		() =>
			client
				.getQueryData(accountKey)
				?.conversations.some((row) => row.id === HOME.id) &&
			host.querySelector('[data-conversation-id="bcv_home"]'),
		"home organization and account baseline settled",
	);

test("a direct Invitations landing without a watcher loads both the exact tenant and account receipts", async () => {
	const statusGate = deferred();
	const accountGate = deferred();
	const app = await mount({
		path: `/team-bridge?tenant=${SHARED}&view=invitations`,
		waitReady: false,
		receiptNav: true,
		statusGate,
		seed: ({ fixture }) => {
			seedRooms(fixture, () => [GROUP]);
			const request = window.api.desktop.request;
			window.api.desktop.request = async (input) => {
				const response = await request(input);
				if (
					input.op === "team_bridge.conversations.list" &&
					input.scope === "account"
				)
					await accountGate.promise;
				return response;
			};
		},
	});
	try {
		const { client, host } = app;
		const accountList = () =>
			client.getQueryCache().find({ queryKey: accountKey, exact: true });
		await until(accountList, "owned observer while status is held");
		assert.deepEqual(listScopes(app), []);
		assert.equal(accountList().isActive(), false);
		assert.equal(
			accountList().gcTime,
			client.getDefaultOptions().queries.gcTime,
			"a disabled observer must not create a long GC timer",
		);

		await act(async () => statusGate.resolve());
		await until(
			() =>
				invitationsPane(host)?.querySelector('[role="status"]') &&
				host.querySelector(`[data-conversation-id="${HOME.id}"]`) &&
				accountList().state.fetchStatus === "fetching",
			"the chosen tenant has painted while account receipts are loading",
		);
		assert.deepEqual(listScopes(app).sort(), ["account", SHARED]);
		assert.equal(accountList().isActive(), true);
		assert.equal(accountList().gcTime, 30 * 60_000);
		assert.equal(receiptButton(host), undefined);

		await act(async () => accountGate.resolve());
		await until(() => receiptButton(host), "cross-tenant receipt is offered");
		assert.equal(invitationsPane(host).querySelector('[role="status"]'), null);
		assert.equal(badgeCount(host), 1, "the passive nav reads the same result");
		await click(host.querySelector(`[data-conversation-id="${HOME.id}"]`));
		await until(() => !invitationsPane(host), "leaving the Invitations view");
		assert.equal(accountList().isActive(), false);
		assert.deepEqual(listScopes(app).sort(), ["account", SHARED]);
	} finally {
		accountGate.resolve();
		await app.close();
	}
});

test("a normal no-watcher open shows local invitations without a passive account read", async () => {
	const app = await mount({
		path: `/team-bridge?tenant=${SHARED}`,
		waitReady: false,
		receiptNav: true,
		seed: ({ fixture }) => seedRooms(fixture, () => [CHANNEL]),
	});
	try {
		const { client, host } = app;
		const accountList = () =>
			client.getQueryCache().find({ queryKey: accountKey, exact: true });
		const railEntry = () =>
			host
				.querySelector('[aria-label="1 invitation waiting for you"]')
				?.closest("button");
		await until(railEntry, "the tenant receipt is counted in the Bridge rail");
		assert.deepEqual(listScopes(app), [SHARED]);
		assert.equal(accountList().isActive(), false);
		assert.equal(
			accountList().gcTime,
			client.getDefaultOptions().queries.gcTime,
		);
		assert.equal(badgeCount(host), 0, "the mounted nav probe is passive");

		await click(railEntry());
		await until(() => badgeCount(host) === 1, "the account list has painted");
		assert.deepEqual(listScopes(app), [SHARED, "account"]);
		assert.ok(invitationsPane(host)?.textContent.includes(CHANNEL.name));
		assert.equal(badgeCount(host), 1);

		// A return to the remembered view is also demand, without the URL or a
		// second rail click. Stale the account entry while the route is away.
		await app.leave();
		await act(async () =>
			client.invalidateQueries({ queryKey: accountKey, exact: true }),
		);
		assert.equal(accountList().isActive(), false);
		await app.back();
		await until(
			() =>
				invitationsPane(host) &&
				listScopes(app).filter((scope) => scope === "account").length === 2,
			"restoring Invitations refreshes the stale account list",
		);
	} finally {
		await app.close();
	}
});

test("an account receipt crosses a stale tenant list, opens exact Join, and unlocks history only after Join", async () => {
	let invites = [];
	const reconcileTenant = deferred();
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
		await untilAccountBaseline(app);
		assert.equal(nav(host)?.getAttribute("aria-label"), "Team Bridge");
		assert.equal(shellAlertCount(), alertsBefore);

		// The tenant's real list was fresh when the account poll found the invite.
		const tenantKey = ui.teamBridgeKeys.conversations(OTHER, ACCOUNT);
		await act(async () =>
			client.fetchQuery({
				queryKey: tenantKey,
				queryFn: () => ui.TeamBridgeApi.listConversations({ tenantId: OTHER }),
				staleTime: 15_000,
			}),
		);
		assert.deepEqual(client.getQueryData(tenantKey).conversations, []);
		const tenantLists = () =>
			fixture.calls.filter(
				(call) =>
					call.op === "team_bridge.conversations.list" &&
					call.tenant_id === OTHER,
			);
		const priorTenantReads = tenantLists().length;
		assert.equal(priorTenantReads, 1);
		invites = [GROUP];
		await pollAccount(app);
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
		await pollAccount(app);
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
		await click(nav(host));
		await until(() => receiptButton(host), "nav lands on the invitation list");
		fixture.listGate = reconcileTenant;
		await click(receiptButton(host));
		await until(
			() => inviteBanner(host),
			"exact Join renders before tenant reconciliation completes",
		);
		await until(
			() => tenantLists().length > priorTenantReads,
			"the selected tenant is reconciled",
		);
		assert.equal(tenantLists().length, priorTenantReads + 1);
		assert.ok(tenantLists().every((call) => call.status !== "archived"));
		assert.deepEqual(client.getQueryData(tenantKey).conversations, []);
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
		assert.equal(
			fixture.calls.filter(
				(call) =>
					call.op === "team_bridge.read" && call.conversation_id === GROUP.id,
			).length,
			0,
		);
		await act(async () => reconcileTenant.resolve());
		fixture.listGate = null;
		await until(
			() =>
				client
					.getQueryData(tenantKey)
					.conversations.some((row) => row.id === GROUP.id),
			"tenant result confirms the receipt",
		);
		await act(async () => replyToJoin.resolve());
		await until(() => joinError(host), "a refusal shows retryable copy");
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
		assert.equal(inviteBanner(host), false);
	} finally {
		reconcileTenant.resolve();
		replyToJoin.resolve();
		await app.close();
	}
});

test("an omitted account receipt cannot unlock stale tenant membership while the exact list is held", async () => {
	const reconcileTenant = deferred();
	const reconcileHistory = deferred();
	const active = { ...joinReceipt(GROUP), latest_seq: 1, unread_count: 1 };
	const staleTranscript = "Private transcript from old membership";
	let tenantRow = active;
	let invites = [];
	const app = await mount({
		path: `/team-bridge?tenant=${SHARED}`,
		waitReady: false,
		receiptNav: true,
		watcher: true,
		seed: ({ fixture }) => {
			seedRooms(fixture, () => invites);
			const listFor = fixture.listFor;
			fixture.listFor = (request) =>
				request.tenant_id === OTHER && request.status !== "archived"
					? { conversations: tenantRow ? [tenantRow] : [] }
					: listFor(request);
			fixture.notAMember.add(GROUP.id);
		},
	});
	try {
		const { client, fixture, host } = app;
		await untilAccountBaseline(app);
		const tenantKey = ui.teamBridgeKeys.conversations(OTHER, ACCOUNT);
		const historyKey = ui.teamBridgeKeys.messages(GROUP.id, OTHER, ACCOUNT);
		await act(async () => {
			await client.fetchQuery({
				queryKey: tenantKey,
				queryFn: () => ui.TeamBridgeApi.listConversations({ tenantId: OTHER }),
			});
			client.setQueryData(
				historyKey,
				{
					messages: [
						{
							id: "bmsg_stale_membership",
							seq: 1,
							kind: "text",
							origin: "human",
							body: staleTranscript,
							created_at: NOW,
							conversation_id: GROUP.id,
							sender: {
								kind: "human",
								account_id: "acct_host",
								display_label: "Host",
							},
						},
					],
					hasOlder: false,
					// The retention sweep needs a byte count to keep the stale window.
					approxBytes: Buffer.byteLength(staleTranscript),
				},
				{ updatedAt: 1 },
			);
		});
		assert.equal(
			client
				.getQueryData(tenantKey)
				.conversations[0].members.find((row) => row.account_id === ACCOUNT)
				.state,
			"active",
		);
		invites = [GROUP];
		await pollAccount(app);
		await until(() => badgeCount(host) === 1, "the receipt is counted");
		await click(nav(host));
		await until(
			() => receiptButton(host),
			"current account receipt is offered",
		);

		// Keep the endpoint and old cache separate: the destination refetch has
		// started, but it has not said whether the reader can open this room.
		tenantRow = null;
		fixture.listGate = reconcileTenant;
		fixture.historyGate = reconcileHistory;
		const firstLandingFrame = app.frames.length;
		await click(receiptButton(host));
		await until(
			() =>
				button(host, "Join") &&
				inviteBanner(host) &&
				client.getQueryState(tenantKey).fetchStatus === "fetching",
			"the receipt opens Join while exact tenant reconciliation is held",
		);
		assert.equal(history(fixture).length, 0);
		// The already-running tenant request retains its gate; only the account
		// poll can complete now, and its partial page no longer includes the room.
		fixture.listGate = null;
		invites = [];
		await pollAccount(app);
		await until(
			() => badgeCount(host) === 0 && !inviteBanner(host),
			"the account receipt has disappeared",
		);
		assert.equal(client.getQueryState(tenantKey).fetchStatus, "fetching");
		const composer = () =>
			host.querySelector("[data-lo-composer-band] textarea");
		const privateSurface = () => ({
			history: history(fixture).length,
			markRead: fixture.calls.filter(
				(call) =>
					call.op === "team_bridge.read" && call.conversation_id === GROUP.id,
			).length,
			composer: Boolean(composer()),
			cachedTranscript: host.textContent.includes(staleTranscript),
			archived: fixture.calls.filter(
				(call) =>
					call.op === "team_bridge.conversations.list" &&
					call.tenant_id === OTHER &&
					call.status === "archived",
			).length,
		});
		const held = {
			history: 0,
			markRead: 0,
			composer: false,
			cachedTranscript: false,
			archived: 0,
		};
		assert.deepEqual(
			privateSurface(),
			held,
			"account absence is not membership",
		);
		const railRoom = () =>
			host.querySelector(`[data-conversation-id="${GROUP.id}"]`);
		await act(async () => reconcileTenant.resolve());
		await until(
			() =>
				client.getQueryData(tenantKey).conversations.length === 0 &&
				!railRoom(),
			"the authoritative tenant list settles without the room",
		);
		assert.deepEqual(privateSurface(), held, "no archive fallback on omission");
		await act(async () =>
			client.setQueryData(tenantKey, { conversations: [active] }),
		);
		await until(railRoom, "a local patch has repainted the old rail row");
		await click(railRoom());
		assert.deepEqual(
			privateSurface(),
			held,
			"a local cache patch is not proof",
		);
		assert.ok(
			app.frames
				.slice(firstLandingFrame)
				.every(({ text }) => !text.includes(staleTranscript)),
			"no committed pane painted the old transcript",
		);
		assert.equal(
			client.getQueryData(historyKey).messages[0].body,
			staleTranscript,
		);

		// The same row now comes from the exact server read, not a cache patch.
		tenantRow = active;
		fixture.notAMember.delete(GROUP.id);
		await act(async () => reconcileHistory.resolve());
		await act(async () =>
			client.refetchQueries({ queryKey: tenantKey, exact: true }),
		);
		await until(
			() => history(fixture).length > 0 && composer(),
			"a settled active tenant result admits history and composer",
		);
	} finally {
		reconcileTenant.resolve();
		reconcileHistory.resolve();
		await app.close();
	}
});

test("an in-flight pre-press tenant reply cannot admit history for a pressed receipt", async () => {
	const prePressReply = deferred();
	const postPressReply = deferred();
	const invited = { ...GROUP, tenant_id: SHARED };
	const tenantKey = ui.teamBridgeKeys.conversations(SHARED, ACCOUNT);
	let tenantRow = joinReceipt(invited);
	let invites = [];
	let tenantReads = 0;
	const app = await mount({
		path: `/team-bridge?tenant=${SHARED}`,
		waitReady: false,
		receiptNav: true,
		watcher: true,
		seed: ({ fixture }) => {
			seedRooms(fixture, () => invites);
			const listFor = fixture.listFor;
			const exactList = (request) =>
				request.op === "team_bridge.conversations.list" &&
				request.scope !== "account" &&
				request.tenant_id === SHARED &&
				request.status !== "archived";
			fixture.listFor = (request) =>
				exactList(request)
					? { conversations: [HOME, tenantRow] }
					: listFor(request);
			fixture.notAMember.add(invited.id);
			const request = window.api.desktop.request;
			window.api.desktop.request = async (input) => {
				if (!exactList(input)) return request(input);
				const gate = ++tenantReads === 1 ? prePressReply : postPressReply;
				// Capture server membership at dispatch, before delaying delivery.
				const response = await request(input);
				await gate.promise;
				return response;
			};
		},
	});
	try {
		const { client, fixture, host } = app;
		await until(
			() => tenantReads === 1,
			"the initial tenant read is in flight",
		);
		assert.equal(client.getQueryData(tenantKey), undefined);
		tenantRow = invited;
		invites = [invited];
		await pollAccount(app);
		await until(() => badgeCount(host) === 1, "the account reports an invite");
		await click(nav(host));
		await until(() => receiptButton(host), "the receipt is clickable");
		await click(receiptButton(host));
		await until(() => inviteBanner(host), "the pending receipt opens Join");
		invites = [];
		await pollAccount(app);
		await until(
			() => badgeCount(host) === 0 && !inviteBanner(host),
			"the account page no longer carries the receipt",
		);

		const privateSurface = () => ({
			history: history(fixture).length,
			composer: Boolean(
				host.querySelector("[data-lo-composer-band] textarea:enabled"),
			),
			joins: joinCalls(fixture).length,
		});
		const held = { history: 0, composer: false, joins: 0 };
		assert.deepEqual(privateSurface(), held);
		await act(async () => prePressReply.resolve());
		assert.deepEqual(
			{ ...privateSurface(), tenantReads },
			{ ...held, tenantReads: 2 },
			"the old active reply is not proof; one new exact tenant read is held",
		);
		assert.equal(client.getQueryState(tenantKey).fetchStatus, "fetching");

		await act(async () => postPressReply.resolve());
		await until(
			() => inviteBanner(host),
			"the fresh exact read confirms invited",
		);
		assert.deepEqual(privateSurface(), held, "invited still requires Join");
	} finally {
		prePressReply.resolve();
		postPressReply.resolve();
		await app.close();
	}
});

test("concurrent Joins keep each room pending and a late rejection on its own room", async () => {
	const first = deferred();
	const second = deferred();
	const app = await mount({
		path: `/team-bridge?tenant=${SHARED}`,
		waitReady: false,
		receiptNav: true,
		watcher: true,
		seed: ({ fixture }) => {
			seedRooms(fixture, () => [CHANNEL, { ...GROUP, tenant_id: SHARED }]);
			fixture.joinFor = async (request) => {
				if (request.conversation_id === CHANNEL.id) {
					await first.promise;
					// A decoded success for the wrong tenant must not unlock history.
					return success(joinReceipt({ ...CHANNEL, tenant_id: OTHER }));
				}
				await second.promise;
				return refused();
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
		const rapidJoin = button(host, "Join");
		await act(async () => {
			press(rapidJoin);
			press(rapidJoin);
		});
		await until(
			() => joinCalls(fixture).length > 0 && button(host, "Join")?.disabled,
			"first Join is held",
		);
		assert.equal(
			joinCalls(fixture).length,
			1,
			"back-to-back presses dispatch only once",
		);
		await click(group());
		await until(
			() => button(host, "Join") && !button(host, "Join").disabled,
			"another invite has its own idle CTA",
		);
		await click(button(host, "Join"));
		await until(
			() => joinCalls(fixture).length === 2 && button(host, "Join")?.disabled,
			"the other Join is also held",
		);
		await click(channel());
		await until(() => button(host, "Join"), "return to the first Join");
		assert.equal(button(host, "Join").disabled, true);
		await click(button(host, "Join"));
		assert.deepEqual(
			joinCalls(fixture).map((call) => [call.tenant_id, call.conversation_id]),
			[
				[SHARED, CHANNEL.id],
				[SHARED, GROUP.id],
			],
		);
		await click(group());
		await act(async () => first.resolve());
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
		assert.equal(joinError(host), false);
		assert.equal(button(host, "Join").disabled, true);
		await click(channel());
		await until(
			() => joinError(host),
			"the first room still shows its retry error",
		);
		assert.equal(button(host, "Join").disabled, false);
		await click(group());
		await act(async () => second.resolve());
		await until(
			() => joinError(host),
			"the second refusal belongs to the second room",
		);
		assert.equal(
			history(fixture).length + history(fixture, CHANNEL.id).length,
			0,
		);
		assert.equal(
			nav(host).getAttribute("aria-label"),
			"Team Bridge, 2 pending invitations",
		);
	} finally {
		first.resolve();
		second.resolve();
		await app.close();
	}
});

test("advertised notifications must resolve before a fresh receipt can toast, and off is not replayed", async () => {
	let invites = [];
	let settingsReads = 0;
	let reply = deferred();
	const before = shellAlertCount();
	const app = await mount({
		watcher: true,
		receiptNav: true,
		waitReady: false,
		path: `/team-bridge?tenant=${SHARED}`,
		seed: ({ fixture }) => {
			seedRooms(fixture, () => invites);
			const desktop = window.api.desktop;
			const request = desktop.request;
			desktop.request = async (op) => {
				if (op.op === "settings.list") {
					settingsReads++;
					return reply.promise;
				}
				const result = await request(op);
				if (op.op === "capabilities") result.body.result.features.settings = 1;
				return result;
			};
		},
	});
	const preference = (value) =>
		success({ settings: [{ key: "display.notifications", value }] });
	try {
		const { host, client } = app;
		await untilAccountBaseline(app);
		await until(() => settingsReads > 0, "advertised settings read is held");
		invites = [GROUP];
		await pollAccount(app);
		await until(
			() => badgeCount(host) === 1,
			"receipt counts while preference is unknown",
		);
		assert.equal(shellAlertCount(), before);
		await act(async () => reply.resolve(preference(false)));
		await until(
			() =>
				client
					.getQueryCache()
					.getAll()
					.some((query) =>
						query.state.data?.settings?.some(
							(setting) => setting.value === false,
						),
					),
			"notifications resolve off",
		);
		const settingsQuery = client
			.getQueryCache()
			.getAll()
			.find((query) =>
				query.state.data?.settings?.some((setting) => setting.value === false),
			);
		invites = [GROUP, CHANNEL];
		await pollAccount(app);
		await until(
			() => badgeCount(host) === 2,
			"badge still increases while notifications are off",
		);
		assert.equal(shellAlertCount(), before);
		reply = deferred();
		reply.resolve(preference(true));
		await act(async () =>
			client.refetchQueries({ queryKey: settingsQuery.queryKey, exact: true }),
		);
		await pollAccount(app);
		assert.equal(
			shellAlertCount(),
			before,
			"turning notifications back on does not replay either invite",
		);
	} finally {
		reply.resolve(preference(false));
		await app.close();
	}
});

test("a receipt toast survives an unchanged-account refresh but its action and held Join are fenced by auth", async () => {
	let invites = [GROUP];
	const held = deferred();
	const before = shellAlertCount();
	const app = await mount({
		watcher: true,
		receiptNav: true,
		waitReady: false,
		path: `/team-bridge?tenant=${SHARED}`,
		seed: ({ fixture }) => {
			seedRooms(fixture, () => invites);
			const list = fixture.listFor;
			fixture.listFor = (request) =>
				fixture.account === OTHER_ACCOUNT
					? { conversations: [] }
					: list(request);
			fixture.joinFor = async () => {
				await held.promise;
				return success(joinReceipt(GROUP));
			};
		},
	});
	try {
		const { host, fixture, client } = app;
		await untilAccountBaseline(app);
		await until(
			() => badgeCount(host) === 1,
			"existing invitation is counted on cold mount",
		);
		assert.equal(shellAlertCount(), before, "cold snapshot is not replayed");
		invites = [GROUP, CHANNEL];
		await pollAccount(app);
		await until(
			() => shellAlertCount() === before + 1,
			"one new invitation toast",
		);
		const toastIndex = ui.toasts.lastIndexOf("Invitations");
		const {
			id: toastId,
			action: { onClick: action },
		} = ui.toastOptions[toastIndex];
		const dismissalsBefore = ui.toastDismissals.length;
		const dismissed = () =>
			ui.toastDismissals.slice(dismissalsBefore).includes(toastId);
		const authReads = () =>
			fixture.calls.filter(
				(call) =>
					call.op === "radient.request" && call.control.operation === "account",
			).length;
		const previousAuthReads = authReads();
		await act(async () =>
			client.refetchQueries({
				queryKey: ui.radientUserKeys.user(),
				exact: true,
			}),
		);
		assert.equal(authReads(), previousAuthReads + 1);
		assert.equal(
			dismissed(),
			false,
			"a same-owner refresh leaves the toast on screen",
		);
		await act(async () => action());
		await until(
			() => receiptButton(host),
			"the toast action is still clickable",
		);
		await click(receiptButton(host));
		await until(() => button(host, "Join"), "receipt opens its Join control");
		await click(button(host, "Join"));
		await until(
			() => joinCalls(fixture).length === 1,
			"old owner Join is held on the wire",
		);
		const attempt = client
			.getMutationCache()
			.getAll()
			.find((entry) => entry.state.status === "pending");
		assert.ok(attempt);
		await app.changeAuth(OTHER_ACCOUNT);
		await until(
			() =>
				host.querySelector("[data-auth-principal]")?.textContent ===
					OTHER_ACCOUNT && badgeCount(host) === 0,
			"new owner has no old invitation badge",
		);
		assert.equal(
			dismissed(),
			true,
			"an authority change withdraws the old toast",
		);
		await act(async () => {
			action();
			held.resolve();
		});
		await until(
			() => attempt.state.status !== "pending",
			"the old Join result settled",
		);
		assert.equal(joinCalls(fixture)[0].expected_account_id, ACCOUNT);
		assert.equal(history(fixture).length, 0);
		assert.equal(
			fixture.calls.filter(
				(call) =>
					call.op === "team_bridge.read" && call.conversation_id === GROUP.id,
			).length,
			0,
		);
		assert.equal(receiptButton(host), undefined);
		assert.equal(shellAlertCount(), before + 1);
	} finally {
		held.resolve();
		await app.close();
	}
});

test("only a positive same-room own-human membership observation re-arms an invitation toast", async () => {
	let invites = [];
	const before = shellAlertCount();
	const app = await mount({
		watcher: true,
		receiptNav: true,
		waitReady: false,
		path: `/team-bridge?tenant=${SHARED}`,
		seed: ({ fixture }) => seedRooms(fixture, () => invites),
	});
	try {
		const { host } = app;
		await untilAccountBaseline(app);
		invites = [GROUP];
		await pollAccount(app);
		await until(() => shellAlertCount() === before + 1, "first invite toasts");
		for (const notJoined of [
			[],
			[{ ...joinReceipt(GROUP), tenant_id: SHARED }],
			[
				{
					...GROUP,
					members: [
						person("acct_inviter"),
						{ ...person(ACCOUNT), kind: "agent" },
					],
				},
			],
		]) {
			invites = notJoined;
			await pollAccount(app);
			await until(
				() => badgeCount(host) === 0,
				"no pending receipt in this poll",
			);
			invites = [GROUP];
			await pollAccount(app);
			await until(
				() => badgeCount(host) === 1,
				"same receipt is visible again",
			);
			assert.equal(
				shellAlertCount(),
				before + 1,
				"absence, another tenant, or an agent seat cannot re-arm the notice",
			);
		}
		invites = [joinReceipt(GROUP)];
		await pollAccount(app);
		await until(
			() => badgeCount(host) === 0,
			"own active human membership confirmed",
		);
		invites = [];
		await pollAccount(app);
		invites = [GROUP];
		await pollAccount(app);
		await until(
			() => badgeCount(host) === 1 && shellAlertCount() === before + 2,
			"a true same-room re-invitation counts and toasts again",
		);
	} finally {
		await app.close();
	}
});
