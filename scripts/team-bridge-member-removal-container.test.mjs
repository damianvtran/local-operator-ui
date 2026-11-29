/* Exercise the real page, query cache, mutation hooks and renderer API. Only
 * preload is synthetic; no tests use a live login or membership. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { mount, ui, until } from "./fixtures/team-bridge-auth-owner-page.mjs";

const REMOVE = "team_bridge.conversations.members.remove";
const CHANGE_NOT_SAVED = /The member change was not saved/;
const self = {
	account_id: "acct_a",
	kind: "human",
	display_label: "Alex",
	role: "member",
	state: "active",
};
const person = {
	...self,
	account_id: "acct_b",
	display_label: "River",
	can_remove: true,
};
const agent = {
	...person,
	kind: "agent",
	display_label: "Nova",
	endpoint_id: "bep_nova",
};
const sibling = {
	...agent,
	display_label: "Scout",
	endpoint_id: "bep_scout",
	can_remove: false,
};
const ownAgent = {
	...agent,
	account_id: "acct_a",
	display_label: "Dash",
	endpoint_id: "bep_dash",
};
const room = (patch = {}) => ({
	id: "bcv_h4",
	tenant_id: "org_other",
	kind: "channel",
	name: "removal-fixture",
	status: "open",
	visibility: "tenant",
	agent_capable: true,
	member: true,
	created_by: "acct_b",
	members: [self, person, agent, sibling, ownAgent],
	can_administer: true,
	can_manage_members: true,
	last_message_at: "2026-11-02T12:00:00.000Z",
	latest_seq: 0,
	last_read_seq: 0,
	unread_count: 0,
	muted: false,
	...patch,
});

const button = (root, name) =>
	[...root.querySelectorAll("button")].find(
		(node) => node.getAttribute("aria-label") === name,
	);
const action = (root, name) => button(root, `Remove ${name} from conversation`);
const send = async (node) => {
	assert.ok(node, "action button present");
	await act(async () => node.click());
};
const dialog = () => document.querySelector('[role="dialog"]');
const confirm = () =>
	[...dialog().querySelectorAll("button")].find(
		(node) => node.textContent === "Remove",
	);
const writes = (app, op = REMOVE) =>
	app.fixture.calls
		.filter((call) => call.op === op)
		.map(({ owner, tenant, ...request }) => request);

async function open(t, row, version) {
	const app = await mount({
		lifecycle: [row],
		memberRemovalVersion: version,
		waitReady: false,
	});
	t.after(() => app.close());
	const count = () => button(app.host, `View ${row.members.length} members`);
	await until(count, "header member count");
	await send(count());
	const panel = app.host.querySelector('aside[aria-label="Members"]');
	assert.ok(panel);
	return { app, panel };
}

const baseWrite = {
	op: REMOVE,
	conversation_id: "bcv_h4",
	account_id: "acct_b",
	tenant_id: "org_other",
	expected_account_id: "acct_a",
};

function applyRemoval(app, row) {
	app.fixture.removeMember = (request) => {
		const updated = {
			...row,
			members: row.members.filter(
				(member) => member.endpoint_id !== request.endpoint_id,
			),
		};
		app.fixture.lifecycle = [updated];
		return updated;
	};
}

function assertRefusedWithoutRosterChange(app, panel, row) {
	assert.match(
		panel.querySelector('[role="alert"]')?.textContent ?? "",
		CHANGE_NOT_SAVED,
	);
	assert.deepEqual(app.fixture.lifecycle, [row]);
	assert.ok(button(app.host, "View 5 members"));
	for (const name of ["Alex", "River", "Nova", "Scout", "Dash"])
		assert.ok(
			panel.textContent.includes(name),
			`${name} remains in the drawer`,
		);
}

test("H4 admin removes the confirmed endpoint only; the reply and refetch preserve siblings and counts", async (t) => {
	// The caller is not the legacy owner. Only the new view/row authority permits it.
	const row = room({ can_administer: false });
	const { app, panel } = await open(t, row, 1);
	applyRemoval(app, row);
	assert.equal(action(panel, "Scout"), undefined);
	assert.match(panel.textContent, /Scout/);
	await send(action(panel, "Nova"));
	assert.match(dialog().textContent, /Remove Nova from removal-fixture\?/);
	assert.deepEqual(writes(app), [], "opening is not a write");
	const reads = writes(app, "team_bridge.conversations.list").length;
	await send(confirm());
	await until(
		() => button(app.host, "View 4 members"),
		"server-derived count replaced",
	);
	await until(
		() => writes(app, "team_bridge.conversations.list").length > reads,
		"conversation list invalidated",
	);
	assert.deepEqual(writes(app), [{ ...baseWrite, endpoint_id: "bep_nova" }]);
	assert.deepEqual(
		ui.desktopEndpoint(ui.desktopRequestSchema.parse(writes(app)[0])),
		{
			method: "DELETE",
			path: "/v1/desktop/team-bridge/conversations/bcv_h4/members/acct_b?tenant_id=org_other&expected_account_id=acct_a&endpoint_id=bep_nova",
		},
	);
	assert.doesNotMatch(panel.textContent, /Nova/);
	for (const survivor of ["Scout", "Dash", "River"])
		assert.ok(panel.textContent.includes(survivor));
});

test("H4 human action remains account-only; own agent still executes consent", async (t) => {
	const row = room();
	const { app, panel } = await open(t, row, 1);
	app.fixture.removeMember = () => row;
	await send(action(panel, "River"));
	await send(confirm());
	await until(
		() => writes(app).length === 1 && !dialog(),
		"human removal settled",
	);
	assert.deepEqual(writes(app), [baseWrite]);
	assert.equal(
		new URL(
			ui.desktopEndpoint(ui.desktopRequestSchema.parse(writes(app)[0])).path,
			"http://synthetic.test",
		).searchParams.has("endpoint_id"),
		false,
	);
	await send(action(panel, "Dash"));
	await send(confirm());
	await until(
		() => writes(app, "team_bridge.conversations.consent").length === 1,
		"own-agent consent sent",
	);
	assert.deepEqual(writes(app), [baseWrite]);
	assert.deepEqual(writes(app, "team_bridge.conversations.consent"), [
		{
			op: "team_bridge.conversations.consent",
			conversation_id: "bcv_h4",
			account_id: "acct_a",
			tenant_id: "org_other",
			expected_account_id: "acct_a",
			decision: "withdraw",
			endpoint_id: "bep_dash",
		},
	]);
});

test("the container offers no H4 action or DELETE for negative capability and authority rows", async (t) => {
	const owner = { ...self, role: "owner" };
	const members = [owner, person, agent, sibling];
	for (const [label, version, patch] of [
		["no view authority", 1, { can_manage_members: false }],
		["missing view authority", 1, { can_manage_members: undefined }],
		[
			"no row permission",
			1,
			{
				members: [
					owner,
					{ ...person, can_remove: false },
					{ ...agent, can_remove: false },
					sibling,
				],
			},
		],
		[
			"missing row permission",
			1,
			{
				members: [
					owner,
					{ ...person, can_remove: undefined },
					{ ...agent, can_remove: undefined },
					sibling,
				],
			},
		],
		["unrecognised version", 2, {}],
		["false version", false, {}],
		["built-in", 1, { builtin: "general" }],
	]) {
		await t.test(label, async (subtest) => {
			const { app, panel } = await open(
				subtest,
				room({ members, ...patch }),
				version,
			);
			assert.equal(action(panel, "Nova"), undefined);
			assert.equal(action(panel, "River"), undefined);
			assert.equal(dialog(), null);
			assert.deepEqual(writes(app), []);
		});
	}
});

test("missing capability retains only legacy owner-to-human removal", async (t) => {
	const row = room({
		members: [
			{ ...self, role: "owner" },
			{ ...person, can_remove: false },
			agent,
		],
	});
	const { app, panel } = await open(t, row, undefined);
	assert.equal(action(panel, "Nova"), undefined);
	assert.ok(action(panel, "River"));
	app.fixture.removeMember = () => row;
	await send(action(panel, "River"));
	await send(confirm());
	await until(() => writes(app).length === 1, "legacy human request sent");
	assert.deepEqual(writes(app), [baseWrite]);
});

test("one confirmation cannot revive a failed capability check even if H4 returns on the next read", async (t) => {
	const row = room();
	const { app, panel } = await open(t, row, 1);
	applyRemoval(app, row);
	await send(action(panel, "Nova"));

	// mount() uses the shipped singleton. Only synthetic preload answers change:
	// the first execution read omits H4, but any later read would advertise 1.
	const request = window.api.desktop.request;
	const versions = [];
	window.api.desktop.request = async (input) => {
		const response = await request(input);
		if (input.op === "capabilities") {
			const { team_bridge_endpoint_member_removal: version, ...withoutH4 } =
				response.body.result.features;
			if (!versions.length) {
				response.body.result.features = withoutH4;
				versions.push("omitted");
			} else versions.push(version);
		}
		return response;
	};
	await send(confirm());
	// Watch both terminal states so the broken path reports its DELETE, not a timeout.
	await until(
		() =>
			!dialog() &&
			(panel.querySelector('[role="alert"]') || !action(panel, "Nova")),
		"removal confirmation settled",
	);
	t.diagnostic(
		`execution capabilities: ${versions.join(" → ")}; DELETEs: ${writes(app).length}`,
	);
	assert.deepEqual(
		writes(app),
		[],
		"the refused confirmation must not send a DELETE",
	);
	assert.deepEqual(versions, ["omitted"], "only one execution capability read");
	assertRefusedWithoutRosterChange(app, panel, row);
});

test("one confirmation sends a refused endpoint DELETE only once", async (t) => {
	const row = room();
	const { app, panel } = await open(t, row, 1);
	await send(action(panel, "Nova"));
	const request = window.api.desktop.request;
	const statuses = [];
	window.api.desktop.request = async (input) => {
		const response = await request(input);
		if (input.op !== REMOVE) return response;
		statuses.push(403);
		return { status: 403, body: { detail: "fixture denied removal" } };
	};
	await send(confirm());
	await until(
		() => !dialog() && panel.querySelector('[role="alert"]'),
		"HTTP refusal surfaced",
	);
	t.diagnostic(`DELETE response statuses: ${statuses.join(", ")}`);
	assert.deepEqual(writes(app), [{ ...baseWrite, endpoint_id: "bep_nova" }]);
	assert.deepEqual(statuses, [403]);
	assertRefusedWithoutRosterChange(app, panel, row);
});
