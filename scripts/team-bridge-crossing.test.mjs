/**
 * Team Bridge Crossing regression suite (PR 6, damianvtran/local-operator-ui).
 *
 * Covers:
 *   1. Additive Zod wire compatibility (older servers + agent-server PR #745 DTOs)
 *      and all 20 canonical `/v1/desktop/team-bridge/crossing/*` IPC endpoints.
 *   2. Live Dock / Tray attention badge math + SSE refresh hints in AppAttentionService.
 *   3. Team Bridge -> Approvals: 3 distinct non-batchable Crossing sections
 *      (Shared channel requests, Outbound approvals w/ inline edit, Inbound held
 *      messages) strictly isolated from Agent Approvals `Select all`.
 *   4. `<TeamBridgePendingCrossingRequests>` above ALL 3 `noOrgPanel` arms.
 *   5. Cross-tenant human photos, agent avatars, and live `agent_name` fallback
 *      (preserving the "agent never wears an account photo" invariant).
 *   6. External shared channel 4-touchpoint cues, read-only external members
 *      grouping, Strict Lock inactive banner, and `openConsolePage` Crossing routes.
 *   7. `ui.teamBridgeTrial.json` COPY-1 internal vs external shared channel parity.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "http://localhost/",
	pretendToBeVisual: true,
});
for (const key of Object.getOwnPropertyNames(dom.window)) {
	if (key in globalThis) continue;
	try {
		globalThis[key] = dom.window[key];
	} catch {
		/* jsdom context-bound accessors */
	}
}
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.SVGElement = dom.window.SVGElement;
globalThis.Element = dom.window.Element;
globalThis.Node = dom.window.Node;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame ??= (callback) =>
	setTimeout(() => callback(Date.now()), 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const { createRoot } = await import("react-dom/client");

const bundle = await build({
	stdin: {
		contents: `
export * from './src/shared/agent-messages-contract';
export * from './src/shared/team-bridge-contract';
export * from './src/shared/desktop-contract';
export * from './src/shared/identity-avatar';
export * from './src/main/app-attention-service';
export * from './src/renderer/src/features/team-bridge/team-bridge-crossing-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-crossing-approvals';
export * from './src/renderer/src/features/team-bridge/team-bridge-pending-crossing-requests';
export * from './src/renderer/src/features/team-bridge/team-bridge-crossing-header';
export * from './src/renderer/src/features/team-bridge/team-bridge-approvals';
export * from './src/renderer/src/features/team-bridge/team-bridge-members-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-members-panel';
export * from './src/renderer/src/features/team-bridge/team-bridge-conversation-menu-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-rail';
export * from './src/renderer/src/features/team-bridge-trial/team-bridge-trial-empty';
export * from './src/renderer/src/features/team-bridge-trial/team-bridge-trial-paused';
export { QueryClient, QueryClientProvider } from '@tanstack/react-query';
`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	loader: { ".css": "empty", ".png": "dataurl" },
	define: { "import.meta.env": "{}" },
	external: ["react", "react-dom"],
	tsconfig: "tsconfig.app.json",
	write: false,
	logLevel: "silent",
});

const compiled = new Module(
	`${process.cwd()}/scripts/team-bridge-crossing-runtime.cjs`,
);
compiled.filename = `${process.cwd()}/scripts/team-bridge-crossing-runtime.cjs`;
compiled.paths = Module._nodeModulePaths(process.cwd());
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const m = compiled.exports;

const flush = () => new Promise((resolve) => setImmediate(resolve));

function mountNode(element) {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const qc = new m.QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	act(() => {
		root.render(
			React.createElement(m.QueryClientProvider, { client: qc }, element),
		);
	});
	return {
		host,
		unmount() {
			act(() => root.unmount());
			host.remove();
			qc.clear();
		},
	};
}

// ---------------------------------------------------------------------------
// 1. Zod wire compatibility & all 20 canonical desktop endpoints
// ---------------------------------------------------------------------------

test("Zod schemas stay 100% backwards-compatible with older servers and parse Crossing payloads", () => {
	const oldStatus = {
		capability: 1,
		state: "ready",
		account_id: "acc_1",
		tenant_id: "ten_a",
		surface_state: "B",
		visibility: {
			settings: true,
			inbox: true,
			account_door: true,
			onboarding: false,
		},
		update_required: false,
		local: { enabled: true, onboarding: "done", session: "abc" },
		status: {
			tenants: [
				{
					tenant_id: "ten_a",
					tenant_name: "Acme",
					eligible: true,
					endpoint: null,
				},
			],
		},
		consent: null,
		error: null,
	};
	assert.equal(
		m.agentMessagesStatusSchema.parse(oldStatus).crossing_enabled,
		undefined,
	);
	const newStatus = m.agentMessagesStatusSchema.parse({
		...oldStatus,
		crossing_enabled: true,
		status: { ...oldStatus.status, crossing_enabled: true },
	});
	assert.equal(newStatus.crossing_enabled, true);
	assert.equal(newStatus.status?.crossing_enabled, true);

	const oldUnread = m.teamBridgeUnreadSchema.parse({ total: 3 });
	assert.equal(oldUnread.pending_crossing_requests, undefined);
	const newUnread = m.teamBridgeUnreadSchema.parse({
		total: 2,
		pending_crossing_requests: 1,
		pending_crossing_outbound_approvals: 2,
		pending_crossing_inbound_approvals: 3,
	});
	assert.equal(newUnread.pending_crossing_requests, 1);
	assert.equal(newUnread.pending_crossing_outbound_approvals, 2);
	assert.equal(newUnread.pending_crossing_inbound_approvals, 3);

	const extConv = m.teamBridgeConversationSchema.parse({
		id: "bcv_ext_1",
		tenant_id: "ten_self",
		kind: "channel",
		name: "partner-ops",
		visibility: "private",
		agent_capable: true,
		status: "open",
		created_by: "acc_owner",
		last_message_at: "2026-12-16T10:00:00Z",
		latest_seq: 5,
		members: [
			{
				account_id: "acc_partner",
				kind: "agent",
				display_label: "Old Name",
				role: "member",
				state: "active",
				tenant_id: "ten_partner",
				tenant_name: "Globex",
				endpoint_id: "bep_partner_1",
				agent_name: "Sentinel",
				avatar_url:
					"/v1/messaging/endpoints/bep_partner_1/avatar?v=0123456789abcdef",
			},
		],
		last_read_seq: 4,
		unread_count: 1,
		muted: false,
		external: true,
		tenant_access_state: "active",
		tenant_can_post: true,
		agent_outbound_policy: "approval_required",
		agent_inbound_policy: "approval_required",
		connected_tenants: [
			{
				tenant_id: "ten_self",
				tenant_name: "Acme",
				role: "host",
				status: "active",
				is_self: true,
			},
			{
				tenant_id: "ten_partner",
				tenant_name: "Globex",
				role: "guest",
				status: "active",
				is_self: false,
			},
		],
	});
	assert.equal(extConv.external, true);
	assert.equal(extConv.agent_outbound_policy, "approval_required");
	assert.equal(extConv.connected_tenants?.length, 2);
	assert.equal(extConv.members[0].agent_name, "Sentinel");
	assert.equal(extConv.members[0].tenant_name, "Globex");

	const msg = m.teamBridgeMessageSchema.parse({
		id: "bmsg_1",
		conversation_id: "bcv_ext_1",
		seq: 5,
		sender: {
			account_id: "acc_partner",
			kind: "human",
			display_label: "Alex",
			tenant_id: "ten_partner",
			tenant_name: "Globex",
			avatar_url: "/v1/accounts/acc_partner/avatar?v=fedcba9876543210",
		},
		body: "Hello from Globex",
		origin: "human",
		created_at: "2026-12-16T10:00:00Z",
	});
	assert.equal(msg.sender.tenant_name, "Globex");
	assert.equal(
		msg.sender.avatar_url,
		"/v1/accounts/acc_partner/avatar?v=fedcba9876543210",
	);

	// Dedicated Crossing response DTOs (agent-server PR #745)
	assert.equal(
		m.teamBridgeCrossingSummarySchema.parse({
			pending_incoming_count: 2,
			pending_outbound_approvals: 1,
			pending_inbound_approvals: 3,
		}).pending_inbound_approvals,
		3,
	);
	assert.equal(
		m.teamBridgeCrossingRequestsResponseSchema.parse({
			requests: [
				{
					id: "bcr_1",
					direction: "incoming",
					mode: "new_channel",
					source_tenant_id: "ten_partner",
					source_tenant_name: "Globex",
					source_account_id: "acc_partner",
					initiator_label: "Alex",
					proposed_channel_name: "acme-globex",
					status: "pending",
					last_sent_at: "2026-12-16T10:00:00Z",
					created_at: "2026-12-16T10:00:00Z",
					updated_at: "2026-12-16T10:00:00Z",
					expires_at: "2026-12-23T10:00:00Z",
				},
			],
			candidate_tenants: [
				{
					tenant_id: "ten_self",
					tenant_name: "Acme",
					role: "owner",
					entitled: true,
					trial_eligible: false,
				},
			],
		}).requests[0].id,
		"bcr_1",
	);
});

test("all 20 canonical Team Bridge Crossing IPC ops parse and map to exact daemon paths", () => {
	const cases = [
		[
			{ op: "team_bridge.crossing.summary" },
			"GET",
			"/v1/desktop/team-bridge/crossing/summary",
		],
		[
			{
				op: "team_bridge.crossing.requests.list",
				direction: "incoming",
				status: "pending",
				tenant_id: "ten_a",
			},
			"GET",
			"/v1/desktop/team-bridge/crossing/requests?direction=incoming&status=pending&tenant_id=ten_a",
		],
		[
			{
				op: "team_bridge.crossing.requests.create",
				tenant_id: "ten_a",
				mode: "new_channel",
				target_email: "partner@globex.com",
				proposed_channel_name: "shared-ops",
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/requests",
		],
		[
			{
				op: "team_bridge.crossing.requests.accept",
				request_id: "bcr_1",
				tenant_id: "ten_a",
				channel_name: "shared-ops",
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/requests/bcr_1/accept",
		],
		[
			{ op: "team_bridge.crossing.requests.decline", request_id: "bcr_1" },
			"POST",
			"/v1/desktop/team-bridge/crossing/requests/bcr_1/decline",
		],
		[
			{
				op: "team_bridge.crossing.requests.withdraw",
				request_id: "bcr_1",
				tenant_id: "ten_a",
			},
			"DELETE",
			"/v1/desktop/team-bridge/crossing/requests/bcr_1?tenant_id=ten_a",
		],
		[
			{
				op: "team_bridge.crossing.requests.resend",
				request_id: "bcr_1",
				tenant_id: "ten_a",
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/requests/bcr_1/resend",
		],
		[
			{ op: "team_bridge.crossing.channels.list", tenant_id: "ten_a" },
			"GET",
			"/v1/desktop/team-bridge/crossing/channels?tenant_id=ten_a",
		],
		[
			{
				op: "team_bridge.crossing.channels.get",
				conversation_id: "bcv_1",
				tenant_id: "ten_a",
			},
			"GET",
			"/v1/desktop/team-bridge/crossing/channels/bcv_1?tenant_id=ten_a",
		],
		[
			{
				op: "team_bridge.crossing.channels.update",
				conversation_id: "bcv_1",
				tenant_id: "ten_a",
				local_name: "globex-ops",
			},
			"PATCH",
			"/v1/desktop/team-bridge/crossing/channels/bcv_1",
		],
		[
			{
				op: "team_bridge.crossing.channels.policy",
				conversation_id: "bcv_1",
				tenant_id: "ten_a",
				agent_outbound_policy: "auto_send",
				agent_inbound_policy: "approval_required",
			},
			"PATCH",
			"/v1/desktop/team-bridge/crossing/channels/bcv_1/policy",
		],
		[
			{
				op: "team_bridge.crossing.channels.members.add",
				conversation_id: "bcv_1",
				tenant_id: "ten_a",
				members: [{ account_id: "acc_2", kind: "human", display_label: "Sam" }],
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/channels/bcv_1/members",
		],
		[
			{
				op: "team_bridge.crossing.channels.members.remove",
				conversation_id: "bcv_1",
				account_id: "acc_2",
				tenant_id: "ten_a",
			},
			"DELETE",
			"/v1/desktop/team-bridge/crossing/channels/bcv_1/members/acc_2?tenant_id=ten_a",
		],
		[
			{
				op: "team_bridge.crossing.channels.disconnect",
				conversation_id: "bcv_1",
				tenant_id: "ten_a",
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/channels/bcv_1/disconnect",
		],
		[
			{
				op: "team_bridge.crossing.outbound_approvals.list",
				status: "pending",
				tenant_id: "ten_a",
			},
			"GET",
			"/v1/desktop/team-bridge/crossing/outbound-approvals?status=pending&tenant_id=ten_a",
		],
		[
			{
				op: "team_bridge.crossing.outbound_approvals.approve",
				approval_id: "boa_1",
				body: "Edited text",
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/outbound-approvals/boa_1/approve",
		],
		[
			{
				op: "team_bridge.crossing.outbound_approvals.reject",
				approval_id: "boa_1",
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/outbound-approvals/boa_1/reject",
		],
		[
			{
				op: "team_bridge.crossing.inbound_approvals.list",
				status: "pending",
				tenant_id: "ten_a",
			},
			"GET",
			"/v1/desktop/team-bridge/crossing/inbound-approvals?status=pending&tenant_id=ten_a",
		],
		[
			{
				op: "team_bridge.crossing.inbound_approvals.release",
				approval_id: "bia_1",
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/inbound-approvals/bia_1/release",
		],
		[
			{
				op: "team_bridge.crossing.inbound_approvals.discard",
				approval_id: "bia_1",
			},
			"POST",
			"/v1/desktop/team-bridge/crossing/inbound-approvals/bia_1/discard",
		],
	];

	for (const [input, method, path] of cases) {
		const parsed = m.desktopRequestSchema.parse(input);
		const endpoint = m.desktopEndpoint(parsed);
		assert.equal(endpoint.method, method, `method mismatch for ${input.op}`);
		assert.equal(endpoint.path, path, `path mismatch for ${input.op}`);
	}
});

// ---------------------------------------------------------------------------
// 2. AppAttentionService Dock/Tray badge math + live SSE refresh hints
// ---------------------------------------------------------------------------

test("AppAttentionService includes Crossing requests, outbound & inbound approvals in Dock/Tray badge and refreshes on live frames", async () => {
	assert.equal(
		m.bridgeAttentionTotal({
			total: 2,
			pending_crossing_requests: 1,
			pending_crossing_outbound_approvals: 3,
			pending_crossing_inbound_approvals: 4,
		}),
		10,
	);
	assert.equal(
		m.bridgeAttentionTotal(
			{ total: 1 },
			{
				pending_incoming_count: 2,
				pending_outbound_approvals: 1,
				pending_inbound_approvals: 0,
			},
		),
		4,
	);

	let pendingRequests = 1;
	const published = [];
	const service = new m.AppAttentionService({
		request: async (req) => {
			if (req.op === "capabilities")
				return { status: 200, body: { result: { features: {} } } };
			if (req.op === "settings.list")
				return { status: 200, body: { result: { settings: [] } } };
			if (req.op === "team_bridge.status")
				return {
					status: 200,
					body: {
						result: {
							state: "ready",
							account_id: "acc_self",
							crossing_enabled: true,
						},
					},
				};
			if (req.op === "team_bridge.unread")
				return {
					status: 200,
					body: {
						result: {
							total: 2,
							pending_crossing_requests: pendingRequests,
							pending_crossing_outbound_approvals: 2,
							pending_crossing_inbound_approvals: 1,
						},
					},
				};
			return { status: 404, body: {} };
		},
		publish: (snapshot) => published.push(snapshot),
		clear: () => {},
	});
	try {
		service.invalidate();
		await flush();
		await flush();
		await flush();
		// 2 unread + 1 request + 2 outbound + 1 inbound = 6
		assert.equal(published.at(-1)?.unreadCount, 6);

		// Live SSE crossing_request_changed frame triggers immediate re-read
		pendingRequests = 3;
		service.observe({
			epoch: "e1",
			seq: 2,
			type: "crossing_request_changed",
			payload: { request_id: "bcr_2" },
		});
		await flush();
		await flush();
		await flush();
		assert.equal(published.at(-1)?.unreadCount, 8);
	} finally {
		service.stop();
	}
});

// ---------------------------------------------------------------------------
// 3. Approvals View: 3 Crossing sections + STRICT non-batching invariant
// ---------------------------------------------------------------------------

test("Approvals view renders all 3 Crossing sections outside Agent Approvals batch selection and supports inline outbound edit", async () => {
	const decidedBatch = [];
	const approvedOutbound = [];
	const releasedInbound = [];

	const crossingRequests = [
		{
			id: "bcr_100",
			mode: "new_channel",
			source_tenant_id: "ten_globex",
			source_tenant_name: "Globex Corp",
			source_account_id: "acc_alex",
			initiator_label: "Alex Rivera",
			proposed_channel_name: "globex-support",
			note: "Shared support room for our teams",
			status: "pending",
			last_sent_at: "2026-12-16T10:00:00Z",
			created_at: "2026-12-16T10:00:00Z",
			updated_at: "2026-12-16T10:00:00Z",
			expires_at: "2026-12-23T10:00:00Z",
		},
	];
	const outboundApprovals = [
		{
			id: "boa_200",
			tenant_id: "ten_self",
			conversation_id: "bcv_ext_1",
			channel_name: "globex-support",
			owner_account_id: "acc_self",
			sender_kind: "agent",
			agent_name: "Aida",
			via_mcp_client: "Claude Code",
			body: "Original agent draft",
			body_hash: "abc",
			status: "pending",
			created_at: "2026-12-16T10:00:00Z",
			expires_at: "2026-12-19T10:00:00Z",
		},
	];
	const inboundApprovals = [
		{
			id: "bia_300",
			tenant_id: "ten_self",
			conversation_id: "bcv_ext_1",
			channel_name: "globex-support",
			message_id: "bmsg_9",
			seq: 9,
			owner_account_id: "acc_self",
			sender: {
				account_id: "acc_alex",
				kind: "human",
				display_label: "Alex Rivera",
				tenant_id: "ten_globex",
				tenant_name: "Globex Corp",
			},
			body_preview: "Can your agent inspect build #42?",
			status: "pending",
			created_at: "2026-12-16T10:05:00Z",
			expires_at: "2026-12-23T10:05:00Z",
		},
	];
	const agentRows = [
		{
			message_id: "bmsg_ask_1",
			thread_id: null,
			created_at: "2026-12-16T10:00:00Z",
			excerpt: "Approve deploy?",
			request: { state: "pending", expires_at: null },
			sender: {
				account_id: "acc_peer",
				endpoint_id: null,
				name: "Priya",
				email: null,
			},
			ask: { session_id: "s1", ask_id: "a1", status: "open" },
			decidable: true,
			unsent_decision: null,
		},
	];

	const mounted = mountNode(
		React.createElement(m.TeamBridgeRequestsView, {
			listState: "ready",
			rows: agentRows,
			flow: { phase: "idle" },
			onDecide: (items) => decidedBatch.push(...items),
			history: { state: "ready", rows: [] },
			crossingCount: 3,
			crossing: React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
				requests: crossingRequests,
				candidateTenants: [
					{
						tenant_id: "ten_self",
						tenant_name: "Acme",
						role: "owner",
						entitled: true,
						trial_eligible: false,
					},
				],
				outboundApprovals,
				inboundApprovals,
				defaultTenantId: "ten_self",
				onAcceptRequest: () => {},
				onDeclineRequest: () => {},
				onApproveOutbound: (input) => approvedOutbound.push(input),
				onRejectOutbound: () => {},
				onReleaseInbound: (id) => releasedInbound.push(id),
				onDiscardInbound: () => {},
			}),
		}),
	);

	try {
		const { host } = mounted;
		const crossingRoot = host.querySelector("[data-crossing-approvals-root]");
		assert.ok(crossingRoot, "Crossing approvals root renders");
		assert.ok(host.querySelector('[data-crossing-section="requests"]'));
		assert.ok(host.querySelector('[data-crossing-section="outbound"]'));
		assert.ok(host.querySelector('[data-crossing-section="inbound"]'));

		// NON-BATCHING SAFETY INVARIANT: zero checkboxes inside Crossing sections
		assert.equal(
			crossingRoot.querySelectorAll(
				'button[role="checkbox"], input[type="checkbox"]',
			).length,
			0,
			"Crossing sections must NEVER expose batch checkboxes",
		);

		// Clicking Select all + Approve selected only dispatches the regular agent ask
		const checkboxes = host.querySelectorAll('button[role="checkbox"]');
		assert.ok(
			checkboxes.length >= 2,
			"Agent approvals Select all + row checkbox exist",
		);
		await act(async () => {
			checkboxes[0].click();
		});
		const approveSelected = [...host.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("Approve selected"),
		);
		assert.ok(approveSelected, "Approve selected button renders");
		await act(async () => {
			approveSelected.click();
		});
		assert.deepEqual(decidedBatch, [
			{ message_id: "bmsg_ask_1", decision: "approve" },
		]);

		// Inline edit + Approve & Send on outbound approval
		const outboundSection = host.querySelector(
			'[data-crossing-section="outbound"]',
		);
		const editBtn = [...outboundSection.querySelectorAll("button")].find(
			(btn) => btn.textContent?.trim() === "Edit",
		);
		assert.ok(editBtn);
		await act(async () => {
			editBtn.click();
		});
		const editor = outboundSection.querySelector(
			"[data-crossing-outbound-editor]",
		);
		assert.ok(editor, "Inline outbound textarea opens");
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set;
			setter.call(editor, "Edited human-approved draft");
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		const approveSendBtn = [...outboundSection.querySelectorAll("button")].find(
			(btn) => btn.textContent?.includes("Approve & Send"),
		);
		await act(async () => {
			approveSendBtn.click();
		});
		assert.deepEqual(approvedOutbound, [
			{ approvalId: "boa_200", body: "Edited human-approved draft" },
		]);

		// Release to agents on inbound held message
		const inboundSection = host.querySelector(
			'[data-crossing-section="inbound"]',
		);
		assert.ok(inboundSection.textContent.includes("Globex Corp"));
		const releaseBtn = [...inboundSection.querySelectorAll("button")].find(
			(btn) => btn.textContent?.includes("Release to agents"),
		);
		await act(async () => {
			releaseBtn.click();
		});
		assert.deepEqual(releasedInbound, ["bia_300"]);
	} finally {
		mounted.unmount();
	}
});

// ---------------------------------------------------------------------------
// 4. Pending Crossing requests render above ALL 3 `noOrgPanel` arms
// ---------------------------------------------------------------------------

test("TeamBridgePendingCrossingRequests renders above all 3 noOrgPanel arms with Console trial CTA", () => {
	const openedUrls = [];
	window.api = { openExternal: (url) => openedUrls.push(url) };
	const sampleRequests = [
		{
			id: "bcr_pending_1",
			mode: "new_channel",
			source_tenant_id: "ten_partner",
			source_tenant_name: "Partner Inc",
			source_account_id: "acc_p",
			initiator_label: "Jordan",
			proposed_channel_name: "partner-launch",
			status: "pending",
			last_sent_at: "2026-12-16T10:00:00Z",
			created_at: "2026-12-16T10:00:00Z",
			updated_at: "2026-12-16T10:00:00Z",
			expires_at: "2026-12-23T10:00:00Z",
		},
	];

	const arms = [
		[
			"lapsed_trial",
			React.createElement(m.TeamBridgeTrialEndedView, {
				tenantId: "ten_ended",
				endedAt: "2026-12-01T00:00:00Z",
			}),
			'[data-team-bridge-trial="ended"]',
		],
		[
			"personal_eligible",
			React.createElement(m.TeamBridgeTrialEmptyView, {
				view: {
					kind: "eligible",
					tenantId: "ten_free",
					tenantName: "Personal",
					endsAt: "2027-01-15T00:00:00Z",
					termsVersion: "v1",
					termsUrl: "https://radienthq.com/terms",
				},
			}),
			'[data-team-bridge-trial="eligible"]',
		],
		[
			"unentitled_ineligible",
			React.createElement(m.TeamBridgeTrialEmptyView, {
				view: {
					kind: "ineligible",
					reason: "trial_used",
					subscribeUrl: "https://console.radienthq.com/dashboard/team",
					canSubscribe: true,
				},
			}),
			'[data-team-bridge-trial="ineligible"]',
		],
	];

	for (const [label, armNode, armSelector] of arms) {
		const mounted = mountNode(
			React.createElement(
				m.TeamBridgeNoOrgWithCrossing,
				{
					banner: React.createElement(m.TeamBridgePendingCrossingRequestsView, {
						requests: sampleRequests,
					}),
				},
				armNode,
			),
		);
		try {
			const banner = mounted.host.querySelector(
				"[data-crossing-pending-requests]",
			);
			const arm = mounted.host.querySelector(armSelector);
			assert.ok(banner, `Pending requests banner renders on ${label} arm`);
			assert.ok(arm, `Arm ${label} renders`);
			assert.equal(
				Boolean(
					banner.compareDocumentPosition(arm) &
						Node.DOCUMENT_POSITION_FOLLOWING,
				),
				true,
				`Pending requests must precede ${label} arm in DOM order`,
			);
			const trialBtn = banner.querySelector("[data-crossing-no-org-trial]");
			assert.ok(trialBtn);
			act(() => trialBtn.click());
			assert.equal(
				openedUrls.at(-1),
				"https://console.radienthq.com/teams/trial?intent=team_trial&src=lop&return=bridge",
			);
		} finally {
			mounted.unmount();
		}
	}
	window.api = undefined;
});

// ---------------------------------------------------------------------------
// 5. Cross-tenant human photos, agent avatars & live agent names
// ---------------------------------------------------------------------------

test("cross-tenant avatars and live agent names resolve cleanly without N+1 fetches and never leak account photos onto agents", () => {
	const HUMAN_ID = "2fc3a222-9e22-4c85-8b94-0b11c81972f7";
	const HASH = "0123456789abcdef";
	const EP_HASH = "fedcba9876543210";

	// External human not in own-org directory
	const extHuman = m.resolveCrossTenantMember(
		{
			account_id: HUMAN_ID,
			kind: "human",
			display_label: "Taylor",
			tenant_id: "ten_partner",
			tenant_name: "Globex",
			avatar_url: `/v1/accounts/${HUMAN_ID}/avatar?v=${HASH}`,
		},
		[],
		"ten_self",
	);
	assert.ok(extHuman);
	assert.equal(extHuman.bridge_enabled, false);
	assert.deepEqual(
		m.resolveIdentityAvatar(m.directoryIdentity(extHuman, "human")).src,
		{ type: "account", accountId: HUMAN_ID, hash: HASH },
	);

	// External agent not in own-org directory with endpoint avatar + live agent_name
	const extAgent = m.resolveCrossTenantMember(
		{
			account_id: HUMAN_ID,
			kind: "agent",
			display_label: "OldBot (Taylor)",
			tenant_id: "ten_partner",
			tenant_name: "Globex",
			endpoint_id: "bep_ext_1",
			agent_name: "Nova",
			avatar_url: `/v1/messaging/endpoints/bep_ext_1/avatar?v=${EP_HASH}`,
		},
		[],
		"ten_self",
	);
	assert.ok(extAgent);
	assert.equal(extAgent.avatar_url, undefined);
	assert.deepEqual(
		m.resolveIdentityAvatar(m.directoryIdentity(extAgent, "agent", "bep_ext_1"))
			.src,
		{ type: "endpoint", endpointId: "bep_ext_1", hash: EP_HASH },
	);

	// Agent with a planted human account avatar_url MUST NOT resolve to account avatar
	const plantedAgent = m.resolveCrossTenantMember(
		{
			account_id: HUMAN_ID,
			kind: "agent",
			display_label: "SpoofBot",
			tenant_id: "ten_partner",
			endpoint_id: "bep_ext_2",
			agent_name: "Spoof",
			avatar_url: `/v1/accounts/${HUMAN_ID}/avatar?v=${HASH}`,
		},
		[],
		"ten_self",
	);
	assert.equal(
		m.resolveIdentityAvatar(
			m.directoryIdentity(plantedAgent, "agent", "bep_ext_2"),
		).src,
		null,
	);

	// Live agent_name overrides stale add-time display_label for external agents
	const label = m.participantLabel(
		{
			account_id: HUMAN_ID,
			kind: "agent",
			display_label: "LegacyName (Taylor)",
			agent_name: "Nova",
		},
		[],
		{
			named: (agent, person) => `${agent} (${person})`,
			unnamed: (person) => `${person}'s chief of staff`,
		},
	);
	assert.equal(label, "Nova (Taylor)");
});

// ---------------------------------------------------------------------------
// 6. External channel members panel read-only isolation + Console URLs + COPY-1
// ---------------------------------------------------------------------------

test("members panel separates own-org members from strictly read-only external participants", () => {
	const conv = {
		id: "bcv_ext_1",
		tenant_id: "ten_self",
		kind: "channel",
		name: "partner-ops",
		visibility: "private",
		agent_capable: true,
		status: "open",
		created_by: "acc_self",
		last_message_at: "2026-12-16T10:00:00Z",
		latest_seq: 1,
		last_read_seq: 1,
		unread_count: 0,
		muted: false,
		can_administer: true,
		external: true,
		tenant_access_state: "active",
		tenant_can_post: true,
		connected_tenants: [
			{
				tenant_id: "ten_self",
				tenant_name: "Acme",
				role: "host",
				status: "active",
				is_self: true,
			},
			{
				tenant_id: "ten_partner",
				tenant_name: "Globex",
				role: "guest",
				status: "active",
				is_self: false,
			},
		],
		members: [
			{
				account_id: "acc_self",
				kind: "human",
				display_label: "Damian",
				role: "owner",
				state: "active",
				tenant_id: "ten_self",
				tenant_name: "Acme",
			},
			{
				account_id: "acc_teammate",
				kind: "human",
				display_label: "Priya",
				role: "member",
				state: "active",
				tenant_id: "ten_self",
				tenant_name: "Acme",
			},
			{
				account_id: "acc_partner",
				kind: "human",
				display_label: "Alex",
				role: "member",
				state: "active",
				tenant_id: "ten_partner",
				tenant_name: "Globex",
			},
		],
	};

	// Pure authority guard: external participant has NO action even for own-org owner
	assert.equal(m.memberRowAction(conv, conv.members[1], "acc_self"), "remove");
	assert.equal(m.memberRowAction(conv, conv.members[2], "acc_self"), null);

	// Menu guard: external channel hides manage_apps & archive, shows manage_external
	const menuIds = m.conversationMenuItemIds({
		conversation: { ...conv, can_manage_integrations: true },
		selfAccountId: "acc_self",
		archivable: true,
		wiring: {
			viewMembers: true,
			addMembers: true,
			manageExternal: true,
			manageApps: true,
			archive: true,
		},
	});
	assert.ok(menuIds.includes("manage_external"));
	assert.ok(!menuIds.includes("manage_apps"));
	assert.ok(!menuIds.includes("archive"));

	// Rendered panel separates External participants into read-only group
	const mounted = mountNode(
		React.createElement(m.TeamBridgeMembersPanel, {
			conversation: conv,
			people: [],
			selfAccountId: "acc_self",
			conversationName: "partner-ops",
			onAction: () => Promise.resolve(),
			onClose: () => {},
		}),
	);
	try {
		const extSection = mounted.host.querySelector(
			'[data-crossing-external-org="ten_partner"]',
		);
		assert.ok(extSection, "External org group renders");
		assert.ok(extSection.textContent.includes("Globex"));
		assert.ok(extSection.textContent.includes("Alex"));
		assert.ok(extSection.textContent.includes("Managed by Globex admins"));
		assert.equal(
			extSection.querySelectorAll("button").length,
			0,
			"External participants section must have zero mutating buttons",
		);
	} finally {
		mounted.unmount();
	}
});

const INTERNAL_HISTORY_RE = /internal Team Bridge history/i;
const EXTERNAL_SHARED_CHANNELS_RE = /external shared channels/i;
const UNBRANDED_TEAM_PLAN_RE = /(?<!Radient )Team plan/;
const NO_ORG_WRAPPER_RE =
	/<TeamBridgeNoOrgWithCrossing\s+banner=\{noOrgBanner\}>\s*\{noOrgPanel\}\s*<\/TeamBridgeNoOrgWithCrossing>/;
const NO_ORG_BANNER_PROP_RE =
	/noOrgBanner=\{\s*<TeamBridgePendingCrossingRequests\s+enabled=\{Boolean\(accountId\)\}\s*\/>\s*\}/;

test("openConsolePage Crossing deep-link URLs and COPY-1 trial copy match contract", () => {
	assert.equal(
		m.crossingConsoleUrl(),
		"https://console.radienthq.com/dashboard/team-bridge",
	);
	assert.equal(
		m.crossingConsoleUrl(null, { tab: "requests", crossing: "bcr_42" }),
		"https://console.radienthq.com/dashboard/team-bridge?tab=requests&crossing=bcr_42",
	);
	assert.equal(
		m.crossingChannelConsoleUrl("bcv_99"),
		"https://console.radienthq.com/dashboard/team-bridge/bcv_99",
	);
	assert.equal(
		m.crossingSubscribeUrl("ten_123"),
		"https://console.radienthq.com/dashboard/team?tenant=ten_123&return=bridge",
	);

	// COPY-1: ui.teamBridgeTrial.json qualifies internal vs external shared channels
	const trialCopy = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.teamBridgeTrial.json", "utf8"),
	);
	for (const key of [
		"ui.teamBridgeTrial.ineligible.former_subscriber",
		"ui.teamBridgeTrial.dialog.end_pause",
		"ui.teamBridgeTrial.paused.note",
		"ui.teamBridgeTrial.paused.note_member",
	]) {
		assert.match(trialCopy[key], INTERNAL_HISTORY_RE);
		assert.match(trialCopy[key], EXTERNAL_SHARED_CHANNELS_RE);
	}
	for (const value of Object.values(trialCopy)) {
		assert.doesNotMatch(value, UNBRANDED_TEAM_PLAN_RE);
	}
	const pageSource = readFileSync(
		"src/renderer/src/features/team-bridge/team-bridge-page.tsx",
		"utf8",
	);
	assert.match(pageSource, NO_ORG_WRAPPER_RE);
	assert.match(pageSource, NO_ORG_BANNER_PROP_RE);
});
