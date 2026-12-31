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
import { fastTestBundlePlugins } from "./test-bundle-plugins.mjs";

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
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.MouseEvent = dom.window.MouseEvent;
globalThis.KeyboardEvent = dom.window.KeyboardEvent;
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
export { DesktopControlError } from './src/renderer/src/shared/api/local-operator/desktop-api';
export * from './src/renderer/src/shared/api/local-operator/team-bridge-crossing-api';
export * from './src/renderer/src/features/team-bridge/team-bridge-crossing-model';
export * from './src/renderer/src/features/team-bridge/use-team-bridge-crossing';
export * from './src/renderer/src/features/team-bridge/team-bridge-crossing-approvals';
export * from './src/renderer/src/features/team-bridge/team-bridge-pending-crossing-requests';
export * from './src/renderer/src/features/team-bridge/team-bridge-crossing-header';
export * from './src/renderer/src/features/team-bridge/team-bridge-approvals';
export * from './src/renderer/src/features/team-bridge/team-bridge-members-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-members-panel';
export * from './src/renderer/src/features/team-bridge/team-bridge-conversation-menu-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-rail';
export * from './src/renderer/src/features/command-palette/palette-team-bridge';
export * from './src/renderer/src/features/team-bridge-trial/team-bridge-trial-empty';
export * from './src/renderer/src/features/team-bridge-trial/team-bridge-trial-paused';
export { QueryClient, QueryClientProvider } from '@tanstack/react-query';
`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "cjs",
	packages: "external",
	plugins: fastTestBundlePlugins(),
	loader: { ".css": "empty", ".png": "dataurl" },
	define: { "import.meta.env": "{}" },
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
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
			mutations: { gcTime: Number.POSITIVE_INFINITY },
		},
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
			(btn) => btn.textContent?.includes("Approve & send"),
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
const EXTERNAL_CHANNELS_RE = /external channels/i;
const BANNED_SHARED_CHANNEL_OR_CROSSING_RE = /shared channel|crossing/i;
const UNBRANDED_TEAM_PLAN_RE = /(?<!Radient )Team plan/;
const NO_ORG_WRAPPER_RE =
	/<TeamBridgeNoOrgWithCrossing\s+banner=\{noOrgBanner\}>\s*\{noOrgPanel\}\s*<\/TeamBridgeNoOrgWithCrossing>/;
const NO_ORG_BANNER_PROP_RE =
	/noOrgBanner=\{\s*<TeamBridgePendingCrossingRequests\s+enabled=\{Boolean\(accountId\) && crossingEnabled\}/;
const RAIL_SECTION_ORDER_RE =
	/id="team-bridge-channels-heading"[\s\S]*?<ExternalChannelsRailSection[\s\S]*?count=\{sections\.externalChannels\.length\}[\s\S]*?conversationRows\(sections\.externalChannels\)[\s\S]*?<\/ExternalChannelsRailSection>[\s\S]*?id="team-bridge-groups-heading"/;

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

	// COPY-1: ui.teamBridgeTrial.json qualifies internal vs external channels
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
		assert.match(trialCopy[key], EXTERNAL_CHANNELS_RE);
	}
	for (const value of Object.values(trialCopy)) {
		assert.doesNotMatch(value, UNBRANDED_TEAM_PLAN_RE);
		assert.doesNotMatch(value, BANNED_SHARED_CHANNEL_OR_CROSSING_RE);
	}
	// External channels naming parity: zero user-facing "shared channel" or "Crossing" copy
	const crossingCopy = JSON.parse(
		readFileSync("src/i18n/catalogues/en/ui.teamBridgeCrossing.json", "utf8"),
	);
	assert.equal(
		crossingCopy["ui.teamBridgeCrossing.rail.section_external"],
		"External channels",
	);
	for (const [key, value] of Object.entries(crossingCopy)) {
		assert.doesNotMatch(
			value,
			BANNED_SHARED_CHANNEL_OR_CROSSING_RE,
			`English copy for ${key} must not contain "shared channel" or "Crossing": ${value}`,
		);
	}
	const pageSource = readFileSync(
		"src/renderer/src/features/team-bridge/team-bridge-page.tsx",
		"utf8",
	);
	assert.match(pageSource, NO_ORG_WRAPPER_RE);
	assert.match(pageSource, NO_ORG_BANNER_PROP_RE);
	assert.match(pageSource, RAIL_SECTION_ORDER_RE);
});

// ---------------------------------------------------------------------------
// 7. Wave 1 remediation regressions (B1-B3, M1-M3, m1-m3, D1-D14)
// ---------------------------------------------------------------------------

test("B1 & D2: Strict Lock distinguishes inactive_plan_required, disconnected, and archived paid channels", () => {
	assert.equal(
		m.isExternalChannelPlanInactive({
			external: true,
			status: "open",
			tenant_access_state: "inactive_plan_required",
		}),
		true,
	);
	assert.equal(
		m.isExternalChannelInactive({
			external: true,
			status: "open",
			tenant_access_state: "inactive_plan_required",
		}),
		true,
	);
	assert.equal(
		m.isExternalChannelDisconnected({
			external: true,
			tenant_access_state: "disconnected",
		}),
		true,
	);
	assert.equal(
		m.isExternalChannelPlanInactive({
			external: true,
			status: "open",
			tenant_access_state: "disconnected",
		}),
		false,
	);
	assert.equal(
		m.isExternalChannelInactive({
			external: true,
			status: "open",
			tenant_access_state: "disconnected",
		}),
		true,
	);

	// Archived paid external channel has tenant_access_state="active", tenant_can_post=false:
	// NEVER misclassify as Strict Lock or show Subscribe to Team!
	const archivedPaid = {
		external: true,
		status: "archived",
		tenant_access_state: "active",
		tenant_can_post: false,
	};
	assert.equal(m.isExternalChannelPlanInactive(archivedPaid), false);
	assert.equal(m.isExternalChannelDisconnected(archivedPaid), false);
	assert.equal(m.isExternalChannelInactive(archivedPaid), false);

	// D2: plain non-admin member sees guidance and ZERO Subscribe button
	const memberPane = mountNode(
		React.createElement(m.TeamBridgeExternalInactivePane, {
			tenantId: "ten_self",
			mode: "inactive_plan_required",
			canSubscribe: false,
		}),
	);
	try {
		assert.ok(
			memberPane.host.textContent.includes("Ask an owner or admin"),
			"Plain member receives non-dead-end guidance",
		);
		assert.equal(
			memberPane.host.querySelector("[data-crossing-inactive-subscribe]"),
			null,
			"Plain member must not see Subscribe to Team CTA",
		);
	} finally {
		memberPane.unmount();
	}

	// B1: disconnected mode NEVER shows Subscribe to Team
	const disconnectedPane = mountNode(
		React.createElement(m.TeamBridgeExternalInactivePane, {
			tenantId: "ten_self",
			mode: "disconnected",
			canSubscribe: true,
		}),
	);
	try {
		assert.ok(
			disconnectedPane.host.textContent.includes("disconnected"),
			"Disconnected pane uses disconnected copy",
		);
		assert.equal(
			disconnectedPane.host.querySelector("[data-crossing-inactive-subscribe]"),
			null,
			"Disconnected pane must not pitch Subscribe to Team",
		);
	} finally {
		disconnectedPane.unmount();
	}
});

test("B2 & M1: canonical team_bridge_crossing SSE frame refreshes Dock badge and Go omitempty zeros clear without summary fanout", async () => {
	let unreadResponse = {
		total: 0,
		pending_crossing_requests: 2,
	};
	let summaryCalls = 0;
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
				return { status: 200, body: { result: unreadResponse } };
			if (req.op === "team_bridge.crossing.summary") {
				summaryCalls += 1;
				return {
					status: 200,
					body: {
						result: {
							pending_incoming_count: 0,
							pending_outbound_approvals: 0,
							pending_inbound_approvals: 0,
						},
					},
				};
			}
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
		assert.equal(published.at(-1)?.unreadCount, 2);

		// Go omitempty clears pending_crossing_* keys when counts drop to 0,
		// triggered by daemon's canonical `team_bridge_crossing` SSE frame.
		unreadResponse = { total: 0 };
		service.observe({
			epoch: "ep1",
			seq: 1,
			type: "team_bridge_crossing",
			payload: { events: ["crossing_request_changed"], revision: 1 },
		});
		await flush();
		await flush();
		await flush();
		assert.equal(published.at(-1)?.unreadCount, 0);
		assert.equal(
			summaryCalls,
			0,
			"Authoritative numeric unread must not trigger extra /crossing/summary calls on 0 counts",
		);
	} finally {
		service.stop();
	}

	// Renderer breakdown does not stick on stale summary when unread refreshes to 0
	assert.deepEqual(
		m.crossingAttentionBreakdown(
			{
				pending_incoming_count: 1,
				pending_outbound_approvals: 0,
				pending_inbound_approvals: 0,
			},
			{ total: 0 },
			{ summaryUpdatedAt: 1000, unreadUpdatedAt: 2000 },
		),
		{ requests: 0, outbound: 0, inbound: 0, total: 0 },
	);
	assert.deepEqual(
		m.crossingAttentionBreakdown(
			{
				pending_incoming_count: 1,
				pending_outbound_approvals: 0,
				pending_inbound_approvals: 0,
			},
			{ total: 0 },
		),
		{ requests: 0, outbound: 0, inbound: 0, total: 0 },
	);
	// Strictly newer summary wins when unread is older
	assert.deepEqual(
		m.crossingAttentionBreakdown(
			{
				pending_incoming_count: 2,
				pending_outbound_approvals: 1,
				pending_inbound_approvals: 0,
			},
			{ total: 0 },
			{ summaryUpdatedAt: 3000, unreadUpdatedAt: 1000 },
		),
		{ requests: 2, outbound: 1, inbound: 0, total: 3 },
	);
});

test("B3, M3 & m3: kill-switch 503 is unsupported, account-scoped channels ops parse, endpoint_id forwards, and bounds match daemon", () => {
	assert.equal(
		m.crossingUnsupported(
			new m.DesktopControlError(
				503,
				"Crossing disabled",
				undefined,
				"bridge_crossing_unavailable",
			),
		),
		true,
	);
	assert.equal(
		m.crossingUnsupported(
			new m.DesktopControlError(
				503,
				"Transient outage",
				undefined,
				"upstream_503",
			),
		),
		false,
	);
	assert.equal(m.isCrossingEnabled({ crossing_enabled: false }), false);
	assert.equal(m.isCrossingEnabled({ crossing_enabled: true }), true);

	// M3: account-scoped read-only channels.list & channels.get accept expected_account_id without tenant_id
	const listParsed = m.desktopRequestSchema.safeParse({
		op: "team_bridge.crossing.channels.list",
		expected_account_id: "acc_1",
	});
	assert.equal(listParsed.success, true);
	const getParsed = m.desktopRequestSchema.safeParse({
		op: "team_bridge.crossing.channels.get",
		conversation_id: "bcv_1",
		expected_account_id: "acc_1",
	});
	assert.equal(getParsed.success, true);

	// M3: members.remove accepts optional endpoint_id and forwards ?endpoint_id=
	const removeParsed = m.desktopRequestSchema.parse({
		op: "team_bridge.crossing.channels.members.remove",
		conversation_id: "bcv_1",
		account_id: "acc_2",
		endpoint_id: "bep_agent1",
		tenant_id: "ten_a",
		expected_account_id: "acc_1",
	});
	const removeEndpoint = m.desktopEndpoint(removeParsed);
	assert.equal(
		removeEndpoint.path,
		"/v1/desktop/team-bridge/crossing/channels/bcv_1/members/acc_2?expected_account_id=acc_1&tenant_id=ten_a&endpoint_id=bep_agent1",
	);

	// m3: bounds match daemon (members <= 200, approve body <= 32768)
	const overBody = m.desktopRequestSchema.safeParse({
		op: "team_bridge.crossing.outbound_approvals.approve",
		approval_id: "boa_1",
		body: "a".repeat(32_769),
	});
	assert.equal(overBody.success, false);
	const overMembers = m.desktopRequestSchema.safeParse({
		op: "team_bridge.crossing.channels.members.add",
		conversation_id: "bcv_1",
		tenant_id: "ten_a",
		members: Array.from({ length: 201 }, (_, idx) => ({
			account_id: `acc_${idx}`,
			kind: "human",
			display_label: "User",
		})),
	});
	assert.equal(overMembers.success, false);
});

test("M2 & D5: Approvals maps 409 conversation_name_taken, emits 0 unhandled rejections, validates empty outbound edits, and renders loading/error states", async () => {
	assert.equal(
		m.crossingRequestErrorMessage(
			new m.DesktopControlError(
				409,
				"taken",
				undefined,
				"conversation_name_taken",
			),
		),
		"That channel name is already taken in this organization. Choose a different name.",
	);

	// Loading and error states when totalRows === 0 (never blank!)
	const loadingMount = mountNode(
		React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
			requests: [],
			outboundApprovals: [],
			inboundApprovals: [],
			loading: true,
			onAcceptRequest: () => true,
			onDeclineRequest: () => true,
			onApproveOutbound: () => true,
			onRejectOutbound: () => true,
			onReleaseInbound: () => true,
			onDiscardInbound: () => true,
		}),
	);
	try {
		assert.ok(
			loadingMount.host.querySelector("[data-crossing-approvals-loading]"),
		);
	} finally {
		loadingMount.unmount();
	}

	let retried = false;
	const errorMount = mountNode(
		React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
			requests: [],
			outboundApprovals: [],
			inboundApprovals: [],
			loadError: true,
			onRetry: () => {
				retried = true;
			},
			onAcceptRequest: () => true,
			onDeclineRequest: () => true,
			onApproveOutbound: () => true,
			onRejectOutbound: () => true,
			onReleaseInbound: () => true,
			onDiscardInbound: () => true,
		}),
	);
	try {
		const errBox = errorMount.host.querySelector(
			"[data-crossing-approvals-error]",
		);
		assert.ok(errBox);
		act(() => errBox.querySelector("button").click());
		assert.equal(retried, true);
	} finally {
		errorMount.unmount();
	}

	// Zero unhandled rejections on failed Decline + empty outbound inline edit validation
	let unhandledCount = 0;
	const onUnhandled = () => {
		unhandledCount += 1;
	};
	process.on("unhandledRejection", onUnhandled);
	const approvedCalls = [];
	const mounted = mountNode(
		React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
			requests: [
				{
					id: "bcr_fail",
					mode: "new_channel",
					source_tenant_id: "ten_ext",
					source_tenant_name: "Globex",
					source_account_id: "acc_ext",
					proposed_channel_name: "shared-ops",
					status: "pending",
					last_sent_at: "2026-12-16T10:00:00Z",
					created_at: "2026-12-16T10:00:00Z",
					updated_at: "2026-12-16T10:00:00Z",
					expires_at: "2026-12-23T10:00:00Z",
				},
			],
			outboundApprovals: [
				{
					id: "boa_empty_check",
					tenant_id: "ten_self",
					conversation_id: "bcv_1",
					channel_name: "shared-ops",
					owner_account_id: "acc_self",
					actor_endpoint_id: "bep_aida",
					sender_kind: "agent",
					agent_name: "Aida",
					body: "Draft message",
					body_hash: "h1",
					status: "pending",
					created_at: "2026-12-16T10:00:00Z",
					expires_at: "2026-12-19T10:00:00Z",
				},
			],
			inboundApprovals: [],
			defaultTenantId: "ten_self",
			declineError:
				"Could not update this external channel request. Try again.",
			onAcceptRequest: async () => false,
			onDeclineRequest: async () => Promise.reject(new Error("boom")),
			onApproveOutbound: async (input) => {
				approvedCalls.push(input);
				return true;
			},
			onRejectOutbound: async () => true,
			onReleaseInbound: async () => true,
			onDiscardInbound: async () => true,
		}),
	);
	try {
		// Open Decline dialog & confirm against a rejecting handler -> 0 unhandled rejections
		const declineBtn = [
			...mounted.host.querySelectorAll(
				'[data-crossing-section="requests"] button',
			),
		].find((btn) => btn.textContent?.trim() === "Decline");
		assert.ok(declineBtn);
		await act(async () => {
			declineBtn.click();
		});
		const dialogError = document.querySelector("[data-crossing-decline-error]");
		assert.ok(dialogError, "Decline error renders inside the Decline dialog");
		const confirmDecline = document.querySelector(
			"[data-crossing-decline-confirm]",
		);
		assert.ok(confirmDecline);
		await act(async () => {
			confirmDecline.click();
		});
		await flush();
		assert.equal(
			unhandledCount,
			0,
			"Failed decline must not emit unhandled rejection",
		);

		// Empty outbound inline edit shows inline validation error & blocks send
		const outboundSec = mounted.host.querySelector(
			'[data-crossing-section="outbound"]',
		);
		const editBtn = [...outboundSec.querySelectorAll("button")].find(
			(btn) => btn.textContent?.trim() === "Edit",
		);
		await act(async () => {
			editBtn.click();
		});
		const editor = outboundSec.querySelector("[data-crossing-outbound-editor]");
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				window.HTMLTextAreaElement.prototype,
				"value",
			).set;
			setter.call(editor, "   ");
			editor.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		const sendBtn = [...outboundSec.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("Approve & send"),
		);
		await act(async () => {
			sendBtn.click();
		});
		assert.equal(editor.getAttribute("aria-invalid"), "true");
		assert.ok(
			outboundSec.textContent.includes("Enter a message before sending."),
		);
		assert.equal(approvedCalls.length, 0);
	} finally {
		mounted.unmount();
		process.off("unhandledRejection", onUnhandled);
	}
});

test("D1, D3, D4, D6, D7, D9, D10 & m1-m2: governance radio semantics, no-org non-trial CTA, member/menu guards, counterparty cue, and agent owner extraction", () => {
	// D10: extract owner suffix from "Ada (Alice Park)"
	const extAgent = m.resolveCrossTenantMember(
		{
			account_id: "acc_ext_owner",
			kind: "agent",
			display_label: "Ada (Alice Park)",
			tenant_id: "ten_partner",
			endpoint_id: "bep_ext_ada",
			agent_name: "Ada",
		},
		[],
		"ten_self",
	);
	assert.equal(extAgent.display_label, "Alice Park");

	// D4 & m1 & m2: non-admin invite blocked, external human not removable, inactive row action null, responder/rename hidden
	const extConv = {
		id: "bcv_ext_2",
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
		can_administer: false,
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
				status: "inactive",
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
			},
			{
				account_id: "acc_self",
				kind: "agent",
				display_label: "Aida",
				role: "member",
				state: "active",
				tenant_id: "ten_self",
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
	assert.equal(
		m.canInviteMembers(extConv, "acc_self"),
		false,
		"D4: non-admin cannot invite on external channel",
	);
	assert.equal(
		m.canInviteMembers({ ...extConv, can_administer: true }, "acc_self"),
		true,
	);
	const rows = m.currentMembers(
		{ ...extConv, can_administer: true },
		[],
		"acc_self",
		(a, p) => (a ? `${a} (${p})` : p),
		true,
	);
	const extHumanRow = rows.find((r) => r.member.account_id === "acc_partner");
	assert.equal(
		extHumanRow.removable,
		false,
		"D4: external human row must never be removable in Add members",
	);

	// m2: inactive external channel returns null from memberRowAction even for self
	const inactiveExt = {
		...extConv,
		tenant_access_state: "inactive_plan_required",
		tenant_can_post: false,
	};
	assert.equal(
		m.memberRowAction(inactiveExt, inactiveExt.members[0], "acc_self"),
		null,
	);
	assert.equal(
		m.memberRowAction(inactiveExt, inactiveExt.members[1], "acc_self"),
		null,
	);

	// m1 & D4: menu hides responder on external channel and hides rename on inactive external channel
	const activeMenuIds = m.conversationMenuItemIds({
		conversation: { ...extConv, can_administer: true },
		selfAccountId: "acc_self",
		renamable: true,
		wiring: { rename: true, responder: true, manageExternal: true },
	});
	assert.ok(!activeMenuIds.includes("responder"));
	assert.ok(activeMenuIds.includes("rename"));
	const inactiveMenuIds = m.conversationMenuItemIds({
		conversation: { ...inactiveExt, can_administer: true },
		selfAccountId: "acc_self",
		renamable: true,
		wiring: { rename: true, responder: true, manageExternal: true },
	});
	assert.ok(!inactiveMenuIds.includes("rename"));
	assert.ok(!inactiveMenuIds.includes("responder"));

	// D6 & D1: counterparty-inactive cue, decluttered header, borderless tonal radio semantics & no-op on active click
	assert.equal(m.areAllExternalPartnersInactive(extConv), true);
	const policyUpdates = [];
	const headerMount = mountNode(
		React.createElement(m.TeamBridgeCrossingHeaderControls, {
			conversation: { ...extConv, can_administer: true },
			canAdminister: true,
			onUpdatePolicy: (patch) => policyUpdates.push(patch),
		}),
	);
	try {
		const chip = headerMount.host.querySelector(
			"[data-crossing-external-chip]",
		);
		assert.ok(chip.textContent.includes("(Inactive)"));
		assert.equal(
			headerMount.host.querySelector("[data-crossing-governance-pill]"),
			null,
			"D6: permanent Outbound pill removed from h-12 header",
		);
		// Open popover and verify D1 toggle semantics + tonal variant + no-op on active click
		act(() => chip.click());
		const policyGroups = document.querySelectorAll("fieldset");
		assert.equal(
			policyGroups.length,
			2,
			"D1: Outbound & Inbound policy groups",
		);
		const activeOutbound = document.querySelector(
			'[data-crossing-policy-outbound="approval_required"]',
		);
		assert.ok(activeOutbound);
		assert.equal(activeOutbound.getAttribute("aria-pressed"), "true");
		const inactiveOutbound = document.querySelector(
			'[data-crossing-policy-outbound="auto_send"]',
		);
		assert.equal(inactiveOutbound.getAttribute("aria-pressed"), "false");
		assert.ok(
			!activeOutbound.className.includes("border-control"),
			"D1: active floating-surface policy button must use borderless tonal, never secondary",
		);
		// Clicking already-active value must be a no-op
		act(() => activeOutbound.click());
		assert.equal(policyUpdates.length, 0);
		// Clicking inactive value dispatches update
		act(() => inactiveOutbound.click());
		assert.deepEqual(policyUpdates, [{ agentOutboundPolicy: "auto_send" }]);
	} finally {
		headerMount.unmount();
	}

	// D7: Connected organizations lives inside ScrollArea with compact "Manage in Console" label
	const membersMount = mountNode(
		React.createElement(m.TeamBridgeMembersPanel, {
			conversation: { ...extConv, can_administer: true },
			people: [],
			selfAccountId: "acc_self",
			conversationName: "partner-ops",
			onAction: () => Promise.resolve(),
			onClose: () => {},
		}),
	);
	try {
		const orgsBlock = membersMount.host.querySelector(
			"[data-crossing-members-orgs]",
		);
		assert.ok(orgsBlock);
		assert.ok(
			orgsBlock.closest("[data-radix-scroll-area-viewport]"),
			"D7: Connected organizations must live inside ScrollArea viewport",
		);
		assert.ok(orgsBlock.textContent.includes("Manage in Console"));
	} finally {
		membersMount.unmount();
	}

	// D3: non-trial-eligible pending requests view shows Manage Team (never 30-day trial) + existing_external_orgs + Decline dialog
	let declinedId = null;
	const pendingMount = mountNode(
		React.createElement(m.TeamBridgePendingCrossingRequestsView, {
			trialEligible: false,
			fallbackTenantId: "ten_ended",
			requests: [
				{
					id: "bcr_ended",
					mode: "existing_channel",
					source_tenant_id: "ten_globex",
					source_tenant_name: "Globex",
					source_account_id: "acc_alex",
					proposed_channel_name: "joint-ops",
					existing_external_orgs: ["Initech"],
					status: "pending",
					last_sent_at: "2026-12-16T10:00:00Z",
					created_at: "2026-12-16T10:00:00Z",
					updated_at: "2026-12-16T10:00:00Z",
					expires_at: "2026-12-23T10:00:00Z",
				},
			],
			onDecline: (id) => {
				declinedId = id;
				return true;
			},
		}),
	);
	try {
		assert.equal(
			pendingMount.host.querySelector("[data-crossing-no-org-trial]"),
			null,
			"D3: ended-trial/ineligible viewer must not see Start 30-day Team trial pitch",
		);
		assert.ok(
			pendingMount.host.querySelector("[data-crossing-no-org-subscribe]"),
			"D3: ended-trial/ineligible viewer sees Manage Team CTA",
		);
		assert.ok(pendingMount.host.textContent.includes("Initech"));
		assert.ok(pendingMount.host.textContent.includes("Expires"));
		// Clicking Decline opens confirm dialog rather than declining immediately
		act(() =>
			pendingMount.host
				.querySelector('[data-crossing-no-org-decline="bcr_ended"]')
				.click(),
		);
		assert.equal(declinedId, null, "D3: Decline must confirm before mutating");
	} finally {
		pendingMount.unmount();
	}

	// D9: External rail row exposes "external channel" in accessible name and renders unboxed Inactive text
	const railMount = mountNode(
		React.createElement(
			"ul",
			null,
			React.createElement(m.ConversationRailRow, {
				conversation: inactiveExt,
				selfAccountId: "acc_self",
				selected: false,
				onSelect: () => {},
			}),
		),
	);
	try {
		assert.ok(
			railMount.host.textContent.includes("external channel"),
			"D9: screen readers hear external channel cue",
		);
		assert.ok(
			!railMount.host.textContent.includes("shared channel"),
			"D9: screen readers never hear deprecated shared channel copy",
		);
		const inactiveSpan = railMount.host.querySelector(
			"[data-conversation-inactive]",
		);
		assert.ok(inactiveSpan);
		assert.ok(
			!inactiveSpan.className.includes("bg-elevated"),
			"D9: Inactive rail status is quiet unboxed text",
		);
	} finally {
		railMount.unmount();
	}
});

// ---------------------------------------------------------------------------
// 6. Non-Admin Recipient Admin Escalation (wire, model, API & Approvals UI)
// ---------------------------------------------------------------------------

test("Admin escalation wire fields, decline tenant_id forwarding, and pure review-state invariants", async () => {
	// 1. Additive Zod parsing for org_admin and recipient escalated requests + graceful fallback
	const orgAdminParsed = m.teamBridgeCrossingRequestSchema.parse({
		id: "bcr_esc_wire",
		direction: "incoming",
		mode: "new_channel",
		source_tenant_id: "ten_globex",
		source_tenant_name: "Globex Corp",
		source_account_id: "acc_alex",
		initiator_label: "Alex",
		proposed_channel_name: "partner-sync",
		status: "pending",
		review_role: "org_admin",
		escalated_tenant_id: "ten_acme",
		escalated_tenant_name: "Acme Corp",
		escalated_for_recipient_label: "Sam Lee",
		escalated_for_recipient_email: "sam@acme.com",
		escalated_orgs: [
			{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "pending" },
		],
		last_sent_at: "2026-12-16T10:00:00Z",
		created_at: "2026-12-16T10:00:00Z",
		updated_at: "2026-12-16T10:00:00Z",
		expires_at: "2026-12-23T10:00:00Z",
	});
	assert.equal(orgAdminParsed.review_role, "org_admin");
	assert.equal(orgAdminParsed.escalated_tenant_id, "ten_acme");
	assert.equal(orgAdminParsed.escalated_tenant_name, "Acme Corp");
	assert.equal(orgAdminParsed.escalated_for_recipient_label, "Sam Lee");
	assert.equal(orgAdminParsed.escalated_for_recipient_email, "sam@acme.com");
	assert.equal(orgAdminParsed.escalated_orgs?.length, 1);

	const futureRoleParsed = m.teamBridgeCrossingRequestSchema.parse({
		...orgAdminParsed,
		review_role: "future_unknown_role",
	});
	assert.equal(
		futureRoleParsed.review_role,
		undefined,
		"Unknown future review_role degrades cleanly instead of failing parse",
	);

	// 2. Desktop IPC contract: decline accepts empty body AND optional tenant_id
	const plainDecline = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "team_bridge.crossing.requests.decline",
			request_id: "bcr_plain",
		}),
	);
	assert.equal(plainDecline.method, "POST");
	assert.equal(
		plainDecline.path,
		"/v1/desktop/team-bridge/crossing/requests/bcr_plain/decline",
	);
	assert.deepEqual(plainDecline.body, {});

	const adminDecline = m.desktopEndpoint(
		m.desktopRequestSchema.parse({
			op: "team_bridge.crossing.requests.decline",
			request_id: "bcr_esc",
			tenant_id: "ten_acme",
		}),
	);
	assert.equal(adminDecline.method, "POST");
	assert.equal(
		adminDecline.path,
		"/v1/desktop/team-bridge/crossing/requests/bcr_esc/decline",
	);
	assert.deepEqual(adminDecline.body, { tenant_id: "ten_acme" });

	// 3. API client declineCrossingRequest forwards tenant_id only when provided
	const sentOps = [];
	const prevApi = window.api;
	window.api = {
		desktop: {
			request: async (req) => {
				sentOps.push(req);
				return {
					status: 200,
					body: {
						result: {
							...orgAdminParsed,
							status: "declined",
						},
					},
				};
			},
		},
	};
	try {
		await m.declineCrossingRequest("bcr_esc", { tenantId: "ten_acme" });
		await m.declineCrossingRequest("bcr_plain");
		assert.deepEqual(sentOps, [
			{
				op: "team_bridge.crossing.requests.decline",
				request_id: "bcr_esc",
				tenant_id: "ten_acme",
			},
			{
				op: "team_bridge.crossing.requests.decline",
				request_id: "bcr_plain",
			},
		]);
	} finally {
		window.api = prevApi;
	}

	// 4. Pure model invariants: org_admin strictly locks to escalated org(s); recipient never falls back to defaultTenantId
	const unrelatedEntitled = {
		tenant_id: "ten_unrelated",
		tenant_name: "Unrelated Co",
		role: "owner",
		entitled: true,
		trial_eligible: false,
	};
	const acmeEntitled = {
		tenant_id: "ten_acme",
		tenant_name: "Acme Corp",
		role: "admin",
		entitled: true,
		trial_eligible: false,
	};
	const betaEntitled = {
		tenant_id: "ten_beta",
		tenant_name: "Beta Labs",
		role: "owner",
		entitled: true,
		trial_eligible: false,
	};
	const acmeTrial = {
		tenant_id: "ten_acme",
		tenant_name: "Acme Corp",
		role: "owner",
		entitled: false,
		trial_eligible: true,
	};
	const acmeSubscribe = {
		tenant_id: "ten_acme",
		tenant_name: "Acme Corp",
		role: "owner",
		entitled: false,
		trial_eligible: false,
	};

	const singleLocked = m.resolveCrossingRequestReviewState(orgAdminParsed, {
		candidateTenants: [unrelatedEntitled, acmeEntitled],
		defaultTenantId: "ten_unrelated",
	});
	assert.equal(singleLocked.reviewRole, "org_admin");
	assert.equal(singleLocked.canAccept, true);
	assert.deepEqual(
		singleLocked.acceptTenants.map((t) => t.tenant_id),
		["ten_acme"],
		"Single escalated org_admin must exclude unrelated entitled orgs",
	);
	assert.equal(singleLocked.acceptFallbackTenantId, null);
	assert.equal(singleLocked.declineTenantId, "ten_acme");

	// Multi-pending escalated_orgs restricts selector strictly to pending escalated orgs
	const multiEscalated = m.resolveCrossingRequestReviewState(
		{
			...orgAdminParsed,
			escalated_tenant_id: undefined,
			escalated_orgs: [
				{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "pending" },
				{ tenant_id: "ten_beta", tenant_name: "Beta Labs", status: "pending" },
				{
					tenant_id: "ten_old",
					tenant_name: "Declined Org",
					status: "declined",
				},
			],
		},
		{
			candidateTenants: [unrelatedEntitled, acmeEntitled, betaEntitled],
		},
	);
	assert.deepEqual(
		multiEscalated.acceptTenants.map((t) => t.tenant_id),
		["ten_acme", "ten_beta"],
		"Multi escalated org_admin excludes unrelated and non-pending orgs",
	);

	// Unentitled locked org routes to trial/subscribe even when admin owns another entitled org
	const lockedTrial = m.resolveCrossingRequestReviewState(orgAdminParsed, {
		candidateTenants: [unrelatedEntitled, acmeTrial],
	});
	assert.equal(lockedTrial.canAccept, false);
	assert.equal(lockedTrial.billingCta, "trial");
	assert.equal(lockedTrial.declineTenantId, "ten_acme");

	const lockedSubscribe = m.resolveCrossingRequestReviewState(orgAdminParsed, {
		candidateTenants: [unrelatedEntitled, acmeSubscribe],
	});
	assert.equal(lockedSubscribe.canAccept, false);
	assert.equal(lockedSubscribe.billingCta, "subscribe");
	assert.equal(lockedSubscribe.unentitledTenantId, "ten_acme");

	// Non-admin recipient waiting for admin approval NEVER falls back to defaultTenantId or member role
	const waitingRecipient = m.resolveCrossingRequestReviewState(
		{
			...orgAdminParsed,
			review_role: "recipient",
			escalated_tenant_id: undefined,
			escalated_tenant_name: undefined,
			escalated_orgs: [
				{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "pending" },
			],
		},
		{
			candidateTenants: [],
			defaultTenantId: "ten_acme",
		},
	);
	assert.equal(waitingRecipient.waitingForAdminApproval, true);
	assert.equal(waitingRecipient.canAccept, false);
	assert.equal(waitingRecipient.billingCta, null);
	assert.equal(waitingRecipient.declineTenantId, undefined);

	const waitingMemberRole = m.resolveCrossingRequestReviewState(
		{
			...orgAdminParsed,
			review_role: "recipient",
			escalated_orgs: [
				{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "pending" },
			],
		},
		{
			candidateTenants: [
				{
					tenant_id: "ten_acme",
					tenant_name: "Acme Corp",
					role: "member",
					entitled: true,
					trial_eligible: false,
				},
			],
		},
	);
	assert.equal(waitingMemberRole.canAccept, false);
});

test("Approvals Crossing Request card handles org_admin approval/decline locking and unentitled Console routing", async () => {
	const acceptedCalls = [];
	const declinedCalls = [];
	const openedUrls = [];
	const prevApi = window.api;
	window.api = { openExternal: (url) => openedUrls.push(url) };

	const escalatedEntitledReq = {
		id: "bcr_admin_1",
		mode: "new_channel",
		source_tenant_id: "ten_globex",
		source_tenant_name: "Globex Corp",
		source_account_id: "acc_alex",
		initiator_label: "Alex Rivera",
		proposed_channel_name: "partner-ops",
		status: "pending",
		review_role: "org_admin",
		escalated_tenant_id: "ten_acme",
		escalated_tenant_name: "Acme Corp",
		escalated_for_recipient_label: "Sam Lee",
		escalated_for_recipient_email: "sam@acme.com",
		escalated_orgs: [
			{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "pending" },
		],
		last_sent_at: "2026-12-16T10:00:00Z",
		created_at: "2026-12-16T10:00:00Z",
		updated_at: "2026-12-16T10:00:00Z",
		expires_at: "2026-12-23T10:00:00Z",
	};

	const escalatedUnentitledTrialReq = {
		...escalatedEntitledReq,
		id: "bcr_admin_trial",
		proposed_channel_name: "trial-room",
		escalated_tenant_id: "ten_starter",
		escalated_tenant_name: "Starter Labs",
		escalated_orgs: [
			{
				tenant_id: "ten_starter",
				tenant_name: "Starter Labs",
				status: "pending",
			},
		],
	};

	const escalatedUnentitledSubReq = {
		...escalatedEntitledReq,
		id: "bcr_admin_sub",
		proposed_channel_name: "lapsed-room",
		escalated_tenant_id: "ten_lapsed",
		escalated_tenant_name: "Lapsed Org",
		escalated_orgs: [
			{
				tenant_id: "ten_lapsed",
				tenant_name: "Lapsed Org",
				status: "pending",
			},
		],
	};

	const mounted = mountNode(
		React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
			requests: [
				escalatedEntitledReq,
				escalatedUnentitledTrialReq,
				escalatedUnentitledSubReq,
			],
			candidateTenants: [
				{
					tenant_id: "ten_unrelated",
					tenant_name: "Unrelated Co",
					role: "owner",
					entitled: true,
					trial_eligible: false,
				},
				{
					tenant_id: "ten_acme",
					tenant_name: "Acme Corp",
					role: "admin",
					entitled: true,
					trial_eligible: false,
				},
				{
					tenant_id: "ten_starter",
					tenant_name: "Starter Labs",
					role: "owner",
					entitled: false,
					trial_eligible: true,
				},
				{
					tenant_id: "ten_lapsed",
					tenant_name: "Lapsed Org",
					role: "owner",
					entitled: false,
					trial_eligible: false,
				},
			],
			outboundApprovals: [],
			inboundApprovals: [],
			defaultTenantId: "ten_unrelated",
			onAcceptRequest: async (input) => {
				acceptedCalls.push(input);
				return true;
			},
			onDeclineRequest: async (requestId, options) => {
				declinedCalls.push({ requestId, options });
				return true;
			},
			onApproveOutbound: () => true,
			onRejectOutbound: () => true,
			onReleaseInbound: () => true,
			onDiscardInbound: () => true,
		}),
	);

	try {
		const { host } = mounted;

		// 1. Entitled org_admin row: badge, subtitle, locked Accept target, tenant_id on Decline
		const row1 = host.querySelector('[data-crossing-request-id="bcr_admin_1"]');
		assert.ok(row1);
		const badge = row1.querySelector("[data-crossing-admin-review-badge]");
		assert.equal(badge?.textContent?.trim(), "Admin review");
		const subtitle = row1.querySelector("[data-crossing-escalated-subtitle]");
		assert.equal(
			subtitle?.textContent?.trim(),
			"Requested for Sam Lee (sam@acme.com) in Acme Corp",
		);
		const approveBtn = row1.querySelector("[data-crossing-request-accept]");
		assert.equal(approveBtn?.textContent?.trim(), "Approve");

		// Open Approve dialog -> locked strictly to Acme Corp (NO org selector, Unrelated Co absent!)
		await act(async () => {
			approveBtn.click();
		});
		assert.equal(
			document.querySelector("[data-crossing-accept-org]"),
			null,
			"Single locked escalated org must not render a free org selector",
		);
		const lockedOrgEl = document.querySelector(
			"[data-crossing-accept-single-org]",
		);
		assert.equal(lockedOrgEl?.textContent?.trim(), "Acme Corp");
		const confirmApprove = document.querySelector(
			"[data-crossing-accept-confirm]",
		);
		assert.ok(confirmApprove);
		await act(async () => {
			confirmApprove.click();
		});
		assert.deepEqual(acceptedCalls, [
			{
				requestId: "bcr_admin_1",
				tenantId: "ten_acme",
				channelName: "partner-ops",
			},
		]);

		// Decline row1 -> forwards { tenantId: "ten_acme" }
		const declineBtn1 = row1.querySelector("[data-crossing-request-decline]");
		await act(async () => {
			declineBtn1.click();
		});
		assert.equal(
			document
				.querySelector("[data-crossing-decline-single-org]")
				?.textContent?.trim(),
			"Acme Corp",
		);
		await act(async () => {
			document.querySelector("[data-crossing-decline-confirm]").click();
		});
		assert.deepEqual(declinedCalls, [
			{ requestId: "bcr_admin_1", options: { tenantId: "ten_acme" } },
		]);

		// 2. Unentitled trial-eligible locked org -> routes to 30-day Team trial despite owning Unrelated Co
		const rowTrial = host.querySelector(
			'[data-crossing-request-id="bcr_admin_trial"]',
		);
		assert.equal(
			rowTrial.querySelector("[data-crossing-request-accept]"),
			null,
		);
		const trialCta = rowTrial.querySelector("[data-crossing-request-trial]");
		assert.ok(trialCta);
		act(() => trialCta.click());
		assert.equal(
			openedUrls.at(-1),
			"https://console.radienthq.com/teams/trial?intent=team_trial&src=lop&return=bridge",
		);

		// 3. Unentitled non-trial-eligible locked org -> Subscribe CTA targets ten_lapsed (never ten_unrelated!)
		const rowSub = host.querySelector(
			'[data-crossing-request-id="bcr_admin_sub"]',
		);
		assert.equal(rowSub.querySelector("[data-crossing-request-accept]"), null);
		const subCta = rowSub.querySelector("[data-crossing-request-subscribe]");
		assert.ok(subCta);
		act(() => subCta.click());
		assert.equal(
			openedUrls.at(-1),
			"https://console.radienthq.com/dashboard/team?tenant=ten_lapsed&return=bridge",
		);

		// Decline unentitled locked org still forwards its escalated_tenant_id
		await act(async () => {
			rowSub.querySelector("[data-crossing-request-decline]").click();
		});
		await act(async () => {
			document.querySelector("[data-crossing-decline-confirm]").click();
		});
		assert.deepEqual(declinedCalls.at(-1), {
			requestId: "bcr_admin_sub",
			options: { tenantId: "ten_lapsed" },
		});
	} finally {
		mounted.unmount();
		window.api = prevApi;
	}

	// 4. Multi pending escalated_orgs restricts Accept dialog selector strictly to pending escalated orgs
	const multiAccepted = [];
	const multiDeclined = [];
	const multiMounted = mountNode(
		React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
			requests: [
				{
					...escalatedEntitledReq,
					id: "bcr_admin_multi",
					escalated_tenant_id: undefined,
					escalated_tenant_name: undefined,
					escalated_orgs: [
						{
							tenant_id: "ten_acme",
							tenant_name: "Acme Corp",
							status: "pending",
						},
						{
							tenant_id: "ten_beta",
							tenant_name: "Beta Labs",
							status: "pending",
						},
						{
							tenant_id: "ten_declined",
							tenant_name: "Declined Org",
							status: "declined",
						},
					],
				},
			],
			candidateTenants: [
				{
					tenant_id: "ten_unrelated",
					tenant_name: "Unrelated Co",
					role: "owner",
					entitled: true,
					trial_eligible: false,
				},
				{
					tenant_id: "ten_acme",
					tenant_name: "Acme Corp",
					role: "admin",
					entitled: true,
					trial_eligible: false,
				},
				{
					tenant_id: "ten_beta",
					tenant_name: "Beta Labs",
					role: "owner",
					entitled: true,
					trial_eligible: false,
				},
				{
					tenant_id: "ten_declined",
					tenant_name: "Declined Org",
					role: "owner",
					entitled: true,
					trial_eligible: false,
				},
			],
			outboundApprovals: [],
			inboundApprovals: [],
			defaultTenantId: "ten_unrelated",
			onAcceptRequest: async (input) => {
				multiAccepted.push(input);
				return true;
			},
			onDeclineRequest: async (requestId, options) => {
				multiDeclined.push({ requestId, options });
				return true;
			},
			onApproveOutbound: () => true,
			onRejectOutbound: () => true,
			onReleaseInbound: () => true,
			onDiscardInbound: () => true,
		}),
	);
	try {
		const multiRow = multiMounted.host.querySelector(
			'[data-crossing-request-id="bcr_admin_multi"]',
		);
		assert.ok(multiRow);
		await act(async () => {
			multiRow.querySelector("[data-crossing-request-accept]").click();
		});
		// Selector renders (since 2 pending escalated orgs are entitled) and starts on Acme Corp (never Unrelated Co!)
		const selectTrigger = document.querySelector("[data-crossing-accept-org]");
		assert.ok(selectTrigger);
		assert.equal(selectTrigger.textContent?.trim(), "Acme Corp");
		await act(async () => {
			document.querySelector("[data-crossing-accept-confirm]").click();
		});
		assert.deepEqual(multiAccepted, [
			{
				requestId: "bcr_admin_multi",
				tenantId: "ten_acme",
				channelName: "partner-ops",
			},
		]);

		// Decline dialog for multi-org escalated row renders org selector and forwards tenantId
		await act(async () => {
			multiRow.querySelector("[data-crossing-request-decline]").click();
		});
		const declineOrgTrigger = document.querySelector(
			"[data-crossing-decline-org]",
		);
		assert.ok(declineOrgTrigger);
		assert.equal(declineOrgTrigger.textContent?.trim(), "Acme Corp");
		await act(async () => {
			document.querySelector("[data-crossing-decline-confirm]").click();
		});
		assert.deepEqual(multiDeclined, [
			{ requestId: "bcr_admin_multi", options: { tenantId: "ten_acme" } },
		]);
	} finally {
		multiMounted.unmount();
	}
});

test("Approvals Crossing Request card handles non-admin recipient waiting-for-admin-approval cleanly without dead-end Accept", async () => {
	const declinedArgs = [];
	const waitingReq = {
		id: "bcr_wait_1",
		mode: "new_channel",
		source_tenant_id: "ten_globex",
		source_tenant_name: "Globex Corp",
		source_account_id: "acc_alex",
		initiator_label: "Alex Rivera",
		proposed_channel_name: "joint-ops",
		status: "pending",
		review_role: "recipient",
		escalated_orgs: [
			{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "pending" },
			{ tenant_id: "ten_beta", tenant_name: "Beta Labs", status: "pending" },
		],
		last_sent_at: "2026-12-16T10:00:00Z",
		created_at: "2026-12-16T10:00:00Z",
		updated_at: "2026-12-16T10:00:00Z",
		expires_at: "2026-12-23T10:00:00Z",
	};

	// Non-admin member has NO entitled admin org of their own, even though defaultTenantId is their member org
	const mounted = mountNode(
		React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
			requests: [waitingReq],
			candidateTenants: [],
			outboundApprovals: [],
			inboundApprovals: [],
			defaultTenantId: "ten_acme",
			onAcceptRequest: () => true,
			onDeclineRequest: async (...args) => {
				declinedArgs.push(args);
				return true;
			},
			onApproveOutbound: () => true,
			onRejectOutbound: () => true,
			onReleaseInbound: () => true,
			onDiscardInbound: () => true,
		}),
	);

	try {
		const row = mounted.host.querySelector(
			'[data-crossing-request-id="bcr_wait_1"]',
		);
		assert.ok(row);
		assert.equal(
			row.querySelector("[data-crossing-admin-review-badge]"),
			null,
			"Recipient row must not show Admin review badge",
		);
		const waitingStatus = row.querySelector("[data-crossing-waiting-admin]");
		assert.ok(waitingStatus);
		assert.ok(
			waitingStatus.textContent?.includes(
				"Waiting for Acme Corp, Beta Labs admin approval.",
			),
		);
		assert.equal(
			row.querySelector("[data-crossing-request-accept]"),
			null,
			"Non-admin recipient without own entitled admin org must not see a dead-end Accept button",
		);
		assert.equal(
			row.querySelector("[data-crossing-request-trial]"),
			null,
			"Waiting recipient row must not show misleading trial button",
		);
		assert.equal(row.querySelector("[data-crossing-request-subscribe]"), null);

		// Decline still works and sends NO tenantId
		const declineBtn = row.querySelector("[data-crossing-request-decline]");
		assert.ok(declineBtn);
		await act(async () => {
			declineBtn.click();
		});
		await act(async () => {
			document.querySelector("[data-crossing-decline-confirm]").click();
		});
		assert.deepEqual(declinedArgs, [["bcr_wait_1"]]);
	} finally {
		mounted.unmount();
	}

	// Recipient who ALSO owns a separate entitled admin org sees waiting status AND can Accept into their own org
	const acceptedCalls = [];
	const mountedWithOwnOrg = mountNode(
		React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
			requests: [waitingReq],
			candidateTenants: [
				{
					tenant_id: "ten_sideco",
					tenant_name: "SideCo",
					role: "owner",
					entitled: true,
					trial_eligible: false,
				},
			],
			outboundApprovals: [],
			inboundApprovals: [],
			defaultTenantId: "ten_acme",
			onAcceptRequest: async (input) => {
				acceptedCalls.push(input);
				return true;
			},
			onDeclineRequest: () => true,
			onApproveOutbound: () => true,
			onRejectOutbound: () => true,
			onReleaseInbound: () => true,
			onDiscardInbound: () => true,
		}),
	);

	try {
		const row = mountedWithOwnOrg.host.querySelector(
			'[data-crossing-request-id="bcr_wait_1"]',
		);
		assert.ok(row.querySelector("[data-crossing-waiting-admin]"));
		const acceptBtn = row.querySelector("[data-crossing-request-accept]");
		assert.equal(acceptBtn?.textContent?.trim(), "Accept");
		await act(async () => {
			acceptBtn.click();
		});
		assert.equal(
			document
				.querySelector("[data-crossing-accept-single-org]")
				?.textContent?.trim(),
			"SideCo",
		);
		await act(async () => {
			document.querySelector("[data-crossing-accept-confirm]").click();
		});
		assert.deepEqual(acceptedCalls, [
			{
				requestId: "bcr_wait_1",
				tenantId: "ten_sideco",
				channelName: "joint-ops",
			},
		]);
	} finally {
		mountedWithOwnOrg.unmount();
	}

	// Pending no-org banner also forwards tenantId for org_admin decline and shows waiting status for recipient
	const bannerDeclines = [];
	const pendingMount = mountNode(
		React.createElement(m.TeamBridgePendingCrossingRequestsView, {
			requests: [
				{
					...waitingReq,
					id: "bcr_banner_admin",
					review_role: "org_admin",
					escalated_tenant_id: "ten_acme",
					escalated_tenant_name: "Acme Corp",
					escalated_for_recipient_label: "Sam Lee",
					escalated_for_recipient_email: "sam@acme.com",
					escalated_orgs: [
						{
							tenant_id: "ten_acme",
							tenant_name: "Acme Corp",
							status: "pending",
						},
					],
				},
				waitingReq,
			],
			onDecline: async (requestId, options) => {
				bannerDeclines.push({ requestId, options });
				return true;
			},
		}),
	);
	try {
		const adminRow = pendingMount.host.querySelector(
			'[data-pending-crossing-id="bcr_banner_admin"]',
		);
		assert.ok(adminRow.querySelector("[data-crossing-admin-review-badge]"));
		assert.ok(
			adminRow
				.querySelector("[data-crossing-escalated-subtitle]")
				?.textContent?.includes("Sam Lee (sam@acme.com)"),
		);
		await act(async () => {
			adminRow
				.querySelector('[data-crossing-no-org-decline="bcr_banner_admin"]')
				.click();
		});
		await act(async () => {
			document.querySelector("[data-crossing-no-org-decline-confirm]").click();
		});
		assert.deepEqual(bannerDeclines, [
			{ requestId: "bcr_banner_admin", options: { tenantId: "ten_acme" } },
		]);

		const waitRow = pendingMount.host.querySelector(
			'[data-pending-crossing-id="bcr_wait_1"]',
		);
		assert.ok(waitRow.querySelector("[data-crossing-waiting-admin]"));
		assert.equal(waitRow.querySelector("[data-crossing-no-org-trial]"), null);
		assert.equal(
			waitRow.querySelector("[data-crossing-no-org-subscribe]"),
			null,
		);
	} finally {
		pendingMount.unmount();
	}
});

test("Wave 1 remediation: empty candidateTenants vs undefined, declineTenantId parity, resilient escalated_orgs, stale Accept resync, and D1-D5 UI fixes", async () => {
	const baseReq = {
		id: "bcr_rem_1",
		mode: "new_channel",
		source_tenant_id: "ten_globex",
		source_tenant_name: "Globex Corp",
		source_account_id: "acc_alex",
		initiator_label: "Alex Rivera",
		proposed_channel_name: "very-long-cross-org-channel-name",
		status: "pending",
		last_sent_at: "2026-12-16T10:00:00Z",
		created_at: "2026-12-16T10:00:00Z",
		updated_at: "2026-12-16T10:00:00Z",
		expires_at: "2026-12-23T10:00:00Z",
	};

	// MAJOR 3: omitted/null tenant_name or malformed sibling in escalated_orgs must NEVER wipe the array
	const omittedNameParsed = m.teamBridgeCrossingRequestSchema.parse({
		...baseReq,
		review_role: "recipient",
		escalated_orgs: [
			{ tenant_id: "ten_acme", status: "pending" },
			{ tenant_id: "ten_beta", tenant_name: null, status: "pending" },
			{ bad_shape: true },
		],
	});
	assert.equal(omittedNameParsed.escalated_orgs?.length, 2);
	assert.equal(omittedNameParsed.escalated_orgs?.[0].tenant_name, "");
	assert.equal(omittedNameParsed.escalated_orgs?.[1].tenant_name, "");
	const omittedNameReview = m.resolveCrossingRequestReviewState(
		omittedNameParsed,
		{
			candidateTenants: [],
			defaultTenantId: "ten_acme",
		},
	);
	assert.equal(omittedNameReview.waitingForAdminApproval, true);
	assert.equal(
		omittedNameReview.pendingEscalatedOrgNames,
		"ten_acme, ten_beta",
	);
	assert.equal(omittedNameReview.canAccept, false);

	// MAJOR 1: org_admin with candidateTenants: [] & matching defaultTenantId must NOT synthesize entitled: true
	const orgAdminEmptyCandidates = m.resolveCrossingRequestReviewState(
		{
			...baseReq,
			review_role: "org_admin",
			escalated_tenant_id: "ten_acme",
			escalated_tenant_name: "Acme Corp",
		},
		{
			candidateTenants: [],
			defaultTenantId: "ten_acme",
		},
	);
	assert.equal(orgAdminEmptyCandidates.canAccept, false);
	assert.deepEqual(orgAdminEmptyCandidates.acceptTenants, []);
	assert.equal(orgAdminEmptyCandidates.billingCta, "subscribe");
	assert.equal(orgAdminEmptyCandidates.unentitledTenantId, "ten_acme");

	// MAJOR 1: explicit candidateTenants: [] on recipient with declined escalation must NOT fall back to defaultTenantId
	const recipientDeclinedEsc = m.resolveCrossingRequestReviewState(
		{
			...baseReq,
			review_role: "recipient",
			escalated_orgs: [
				{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "declined" },
			],
		},
		{
			candidateTenants: [],
			defaultTenantId: "ten_acme",
		},
	);
	assert.equal(recipientDeclinedEsc.canAccept, false);
	assert.equal(recipientDeclinedEsc.acceptFallbackTenantId, null);

	// Legacy server omitting BOTH candidateTenants and review_role keeps defaultTenantId fallback
	const legacyRecipient = m.resolveCrossingRequestReviewState(baseReq, {
		defaultTenantId: "ten_self",
	});
	assert.equal(legacyRecipient.canAccept, true);
	assert.equal(legacyRecipient.acceptFallbackTenantId, "ten_self");

	// MAJOR 2: declineTenantId matches declineOrgs[0] when explicit escalated_tenant_id is filtered out
	const filteredAdminReq = {
		...baseReq,
		id: "bcr_rem_decline_parity",
		review_role: "org_admin",
		escalated_tenant_id: "ten_acme",
		escalated_tenant_name: "Acme Corp",
		escalated_orgs: [
			{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "pending" },
			{ tenant_id: "ten_beta", tenant_name: "Beta Labs", status: "pending" },
		],
	};
	const parityCandidates = [
		{
			tenant_id: "ten_acme",
			tenant_name: "Acme Corp",
			role: "member",
			entitled: true,
			trial_eligible: false,
		},
		{
			tenant_id: "ten_beta",
			tenant_name: "Beta Labs",
			role: "owner",
			entitled: true,
			trial_eligible: false,
		},
	];
	const parityReview = m.resolveCrossingRequestReviewState(filteredAdminReq, {
		candidateTenants: parityCandidates,
	});
	assert.deepEqual(
		parityReview.declineOrgs.map((org) => org.tenant_id),
		["ten_beta"],
	);
	assert.equal(parityReview.declineTenantId, "ten_beta");

	// Verify in Approvals DOM: Decline dialog displays Beta Labs AND submits ten_beta,
	// D3 (Expires has no ms-auto), D4 (sole waiting Decline uses secondary), D5 (title on #channel)
	const parityDeclines = [];
	const waitingOnlyReq = {
		...baseReq,
		id: "bcr_rem_wait",
		review_role: "recipient",
		escalated_orgs: [
			{ tenant_id: "ten_acme", tenant_name: "Acme Corp", status: "pending" },
		],
	};
	const approvalsMount = mountNode(
		React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
			requests: [filteredAdminReq, waitingOnlyReq],
			candidateTenants: parityCandidates,
			outboundApprovals: [],
			inboundApprovals: [],
			defaultTenantId: "ten_acme",
			onAcceptRequest: () => true,
			onDeclineRequest: async (requestId, options) => {
				parityDeclines.push({ requestId, options });
				return true;
			},
			onApproveOutbound: () => true,
			onRejectOutbound: () => true,
			onReleaseInbound: () => true,
			onDiscardInbound: () => true,
		}),
	);
	try {
		const parityRow = approvalsMount.host.querySelector(
			'[data-crossing-request-id="bcr_rem_decline_parity"]',
		);
		assert.ok(parityRow);
		// D5: channel span carries plain title tooltip
		const channelSpan = parityRow.querySelector(
			'span[title="#very-long-cross-org-channel-name"]',
		);
		assert.ok(channelSpan, "D5: truncated #channel span exposes title tooltip");
		// D3: Expires span does not use ms-auto
		const expiresSpan = [...parityRow.querySelectorAll("span")].find((el) =>
			el.textContent?.includes("Expires"),
		);
		assert.ok(expiresSpan);
		assert.ok(
			!expiresSpan.className.includes("ms-auto"),
			"D3: Expires span must not strand right-aligned with ms-auto",
		);

		await act(async () => {
			parityRow.querySelector("[data-crossing-request-decline]").click();
		});
		assert.equal(
			document
				.querySelector("[data-crossing-decline-single-org]")
				?.textContent?.trim(),
			"Beta Labs",
		);
		await act(async () => {
			document.querySelector("[data-crossing-decline-confirm]").click();
		});
		assert.deepEqual(parityDeclines, [
			{
				requestId: "bcr_rem_decline_parity",
				options: { tenantId: "ten_beta" },
			},
		]);

		// D4: Waiting row where Decline is the sole action uses secondary (bordered) variant
		const waitApprovalsRow = approvalsMount.host.querySelector(
			'[data-crossing-request-id="bcr_rem_wait"]',
		);
		assert.ok(waitApprovalsRow);
		const waitOnlyMount = mountNode(
			React.createElement(m.TeamBridgeCrossingApprovalsSectionsView, {
				requests: [waitingOnlyReq],
				candidateTenants: [],
				outboundApprovals: [],
				inboundApprovals: [],
				defaultTenantId: "ten_acme",
				onAcceptRequest: () => true,
				onDeclineRequest: () => true,
				onApproveOutbound: () => true,
				onRejectOutbound: () => true,
				onReleaseInbound: () => true,
				onDiscardInbound: () => true,
			}),
		);
		try {
			const soleDecline = waitOnlyMount.host.querySelector(
				"[data-crossing-request-decline]",
			);
			assert.ok(soleDecline);
			assert.ok(
				soleDecline.className.includes("border-control"),
				"D4: sole Decline button on waiting row uses secondary bordered variant",
			);
		} finally {
			waitOnlyMount.unmount();
		}
	} finally {
		approvalsMount.unmount();
	}

	// MINOR (Accept dialog stale tenantId resync): shrinking entitledTenants while open never no-ops submit
	const resyncConfirmed = [];
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const qc = new m.QueryClient({
		defaultOptions: {
			queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
			mutations: { gcTime: Number.POSITIVE_INFINITY },
		},
	});
	const tenantA = {
		tenant_id: "ten_a",
		tenant_name: "Org A",
		role: "owner",
		entitled: true,
		trial_eligible: false,
	};
	const tenantB = {
		tenant_id: "ten_b",
		tenant_name: "Org B",
		role: "owner",
		entitled: true,
		trial_eligible: false,
	};
	try {
		// Initially seeded with [tenantB, tenantA] -> initialOrg = ten_b
		act(() => {
			root.render(
				React.createElement(
					m.QueryClientProvider,
					{ client: qc },
					React.createElement(m.TeamBridgeCrossingAcceptDialog, {
						open: true,
						request: { ...baseReq, review_role: "org_admin" },
						entitledTenants: [tenantB, tenantA],
						onClose: () => {},
						onConfirm: (input) => resyncConfirmed.push(input),
					}),
				),
			);
		});
		// Live refetch shrinks entitledTenants to [tenantA] while open
		act(() => {
			root.render(
				React.createElement(
					m.QueryClientProvider,
					{ client: qc },
					React.createElement(m.TeamBridgeCrossingAcceptDialog, {
						open: true,
						request: { ...baseReq, review_role: "org_admin" },
						entitledTenants: [tenantA],
						onClose: () => {},
						onConfirm: (input) => resyncConfirmed.push(input),
					}),
				),
			);
		});
		assert.equal(
			document
				.querySelector("[data-crossing-accept-single-org]")
				?.textContent?.trim(),
			"Org A",
		);
		await act(async () => {
			document.querySelector("[data-crossing-accept-confirm]").click();
		});
		assert.deepEqual(resyncConfirmed, [
			{
				requestId: "bcr_rem_1",
				tenantId: "ten_a",
				channelName: "very-long-cross-org-channel-name",
			},
		]);
	} finally {
		act(() => root.unmount());
		host.remove();
		qc.clear();
	}

	// D1: Pending banner omits billing subtitle when all rows are waitingForAdminApproval
	const waitingBannerMount = mountNode(
		React.createElement(m.TeamBridgePendingCrossingRequestsView, {
			requests: [waitingOnlyReq],
			candidateTenants: [],
			trialEligible: true,
			onDecline: () => true,
		}),
	);
	try {
		assert.equal(
			waitingBannerMount.host.querySelector(
				"[data-crossing-pending-banner-subtitle]",
			),
			null,
			"D1: waiting-only pending banner must omit billing subtitle",
		);
	} finally {
		waitingBannerMount.unmount();
	}

	// D1 & D2: Pending banner locked to non-trial org derives subscribe header copy (never pitching trial)
	// and renders single-org readout + multi-org selector in the Decline dialog
	const lapsedAdminReq = {
		...baseReq,
		id: "bcr_banner_lapsed",
		review_role: "org_admin",
		escalated_tenant_id: "ten_lapsed",
		escalated_tenant_name: "Lapsed Org",
		escalated_orgs: [
			{ tenant_id: "ten_lapsed", tenant_name: "Lapsed Org", status: "pending" },
		],
	};
	const multiBannerReq = {
		...baseReq,
		id: "bcr_banner_multi",
		review_role: "org_admin",
		escalated_orgs: [
			{ tenant_id: "ten_lapsed", tenant_name: "Lapsed Org", status: "pending" },
			{ tenant_id: "ten_second", tenant_name: "Second Org", status: "pending" },
		],
	};
	const bannerDialogDeclines = [];
	const lapsedBannerMount = mountNode(
		React.createElement(m.TeamBridgePendingCrossingRequestsView, {
			requests: [lapsedAdminReq, multiBannerReq],
			candidateTenants: [
				{
					tenant_id: "ten_unrelated_trial",
					tenant_name: "Unrelated Trial Org",
					role: "owner",
					entitled: false,
					trial_eligible: true,
				},
				{
					tenant_id: "ten_lapsed",
					tenant_name: "Lapsed Org",
					role: "owner",
					entitled: false,
					trial_eligible: false,
				},
				{
					tenant_id: "ten_second",
					tenant_name: "Second Org",
					role: "owner",
					entitled: false,
					trial_eligible: false,
				},
			],
			trialEligible: true,
			onDecline: async (requestId, options) => {
				bannerDialogDeclines.push({ requestId, options });
				return true;
			},
		}),
	);
	try {
		const bannerSubtitle = lapsedBannerMount.host.querySelector(
			"[data-crossing-pending-banner-subtitle]",
		);
		assert.ok(bannerSubtitle);
		assert.ok(
			bannerSubtitle.textContent?.includes(
				"Subscribe to the Radient Team plan",
			),
			"D1: banner subtitle must match locked non-trial orgs instead of pitching trial from an unrelated candidate",
		);
		// D3: banner Expires span omits ms-auto
		const bannerExpires = [
			...lapsedBannerMount.host.querySelectorAll("span"),
		].find((el) => el.textContent?.includes("Expires"));
		assert.ok(bannerExpires);
		assert.ok(!bannerExpires.className.includes("ms-auto"));

		// D2: single-org Decline dialog in banner shows locked org readout
		await act(async () => {
			lapsedBannerMount.host
				.querySelector('[data-crossing-no-org-decline="bcr_banner_lapsed"]')
				.click();
		});
		assert.equal(
			document
				.querySelector("[data-crossing-no-org-decline-single-org]")
				?.textContent?.trim(),
			"Lapsed Org",
		);
		await act(async () => {
			document.querySelector("[data-crossing-no-org-decline-confirm]").click();
		});

		// D2: multi-org Decline dialog in banner shows org selector
		await act(async () => {
			lapsedBannerMount.host
				.querySelector('[data-crossing-no-org-decline="bcr_banner_multi"]')
				.click();
		});
		const bannerOrgSelect = document.querySelector(
			"[data-crossing-no-org-decline-org]",
		);
		assert.ok(
			bannerOrgSelect,
			"D2: multi-org banner Decline dialog must render org selector",
		);
		assert.equal(bannerOrgSelect.textContent?.trim(), "Lapsed Org");
		await act(async () => {
			document.querySelector("[data-crossing-no-org-decline-confirm]").click();
		});
		assert.deepEqual(bannerDialogDeclines, [
			{ requestId: "bcr_banner_lapsed", options: { tenantId: "ten_lapsed" } },
			{ requestId: "bcr_banner_multi", options: { tenantId: "ten_lapsed" } },
		]);
	} finally {
		lapsedBannerMount.unmount();
	}
});

// ---------------------------------------------------------------------------
// 8. Dedicated External channels sidebar rail section & palette parity
// ---------------------------------------------------------------------------

test("External channels rail section separates external from internal channels, hides when empty, and keeps selection/unread/palette parity", () => {
	const makeChannel = (id, name, patch = {}) => ({
		id,
		tenant_id: "ten_self",
		kind: "channel",
		name,
		visibility: "tenant",
		agent_capable: true,
		status: "open",
		created_by: "acc_self",
		last_message_at: "2026-12-16T10:00:00Z",
		latest_seq: 1,
		last_read_seq: 1,
		unread_count: 0,
		muted: false,
		members: [],
		...patch,
	});

	const general = makeChannel("bcv_general", "general", { builtin: "general" });
	const internalEng = makeChannel("bcv_eng", "engineering");
	const extGlobex = makeChannel("bcv_ext_globex", "globex-ops", {
		visibility: "private",
		external: true,
		unread_count: 3,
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
				tenant_id: "ten_globex",
				tenant_name: "Globex",
				role: "guest",
				status: "active",
				is_self: false,
			},
		],
	});
	const extInitech = makeChannel("bcv_ext_initech", "initech-support", {
		visibility: "private",
		external: true,
		tenant_access_state: "inactive_plan_required",
		tenant_can_post: false,
		connected_tenants: [
			{
				tenant_id: "ten_self",
				tenant_name: "Acme",
				role: "host",
				status: "inactive",
				is_self: true,
			},
			{
				tenant_id: "ten_initech",
				tenant_name: "Initech",
				role: "guest",
				status: "active",
				is_self: false,
			},
		],
	});
	const groupRow = makeChannel("bcv_grp", "launch-crew", { kind: "group" });

	// 1. Pure partitioning: zero external channels yields empty externalChannels
	const internalOnly = m.railSections([internalEng, general, groupRow]);
	assert.deepEqual(
		internalOnly.channels.map((row) => row.id),
		["bcv_general", "bcv_eng"],
	);
	assert.deepEqual(internalOnly.externalChannels, []);
	assert.deepEqual(
		internalOnly.groups.map((row) => row.id),
		["bcv_grp"],
	);

	// 2. Pure partitioning: external channels split cleanly from internal channels
	const mixedRows = [extGlobex, internalEng, general, extInitech, groupRow];
	const mixed = m.railSections(mixedRows);
	assert.deepEqual(
		mixed.channels.map((row) => row.id),
		["bcv_general", "bcv_eng"],
		"Internal Channels section excludes external channels",
	);
	assert.deepEqual(
		mixed.externalChannels.map((row) => row.id),
		["bcv_ext_globex", "bcv_ext_initech"],
		"External channels section holds external channels in caller order",
	);

	// 3. Removal landing stays inside each section and falls back to #general when last external leaves
	assert.deepEqual(m.landingAfterRemoval(mixedRows, "bcv_eng"), {
		type: "conversation",
		id: "bcv_general",
	});
	assert.deepEqual(m.landingAfterRemoval(mixedRows, "bcv_ext_globex"), {
		type: "conversation",
		id: "bcv_ext_initech",
	});
	assert.deepEqual(
		m.landingAfterRemoval([general, internalEng, extGlobex], "bcv_ext_globex"),
		{ type: "conversation", id: "bcv_general" },
	);

	// 4. Command palette preserves external channels right after internal channels
	const paletteItems = m.paletteTeamBridgeItems({
		organizations: [
			{ tenantId: "ten_self", name: "Acme", role: "owner", unread: 3 },
		],
		conversations: mixedRows,
		directories: {},
		selfAccountId: "acc_self",
		chiefLabels: {
			named: (agent, owner) => `${agent} (${owner})`,
			unnamed: (owner) => `${owner}'s chief of staff`,
		},
	});
	assert.deepEqual(
		paletteItems.map((item) => item.name),
		["general", "engineering", "globex-ops", "initech-support", "launch-crew"],
	);

	// 5. Component render with ZERO external channels: External channels section is omitted
	const emptyMount = mountNode(
		React.createElement(
			"div",
			null,
			React.createElement(
				m.RailSection,
				{ id: "team-bridge-channels-heading", title: "Channels" },
				React.createElement(
					"ul",
					null,
					internalOnly.channels.map((conv) =>
						React.createElement(m.ConversationRailRow, {
							key: conv.id,
							conversation: conv,
							selfAccountId: "acc_self",
							selected: conv.id === "bcv_general",
							onSelect: () => {},
						}),
					),
				),
			),
			React.createElement(
				m.ExternalChannelsRailSection,
				{
					count: internalOnly.externalChannels.length,
					onStartExternalChannel: () => {},
				},
				null,
			),
		),
	);
	try {
		assert.ok(emptyMount.host.querySelector("#team-bridge-channels-heading"));
		assert.equal(
			emptyMount.host.querySelector("#team-bridge-external-channels-heading"),
			null,
			"External channels section must not render when zero external channels exist",
		);
	} finally {
		emptyMount.unmount();
	}

	// 6. Component render with external channels: dedicated section right below Channels,
	//    preserving selection, unread badge, inactive state, and "+" Start action
	let startClicks = 0;
	const selectedIds = [];
	const mixedMount = mountNode(
		React.createElement(
			"div",
			null,
			React.createElement(
				m.RailSection,
				{ id: "team-bridge-channels-heading", title: "Channels" },
				React.createElement(
					"ul",
					null,
					mixed.channels.map((conv) =>
						React.createElement(m.ConversationRailRow, {
							key: conv.id,
							conversation: conv,
							selfAccountId: "acc_self",
							selected: false,
							onSelect: () => selectedIds.push(conv.id),
						}),
					),
				),
			),
			React.createElement(
				m.ExternalChannelsRailSection,
				{
					count: mixed.externalChannels.length,
					onStartExternalChannel: () => {
						startClicks += 1;
					},
				},
				React.createElement(
					"ul",
					null,
					mixed.externalChannels.map((conv) =>
						React.createElement(m.ConversationRailRow, {
							key: conv.id,
							conversation: conv,
							selfAccountId: "acc_self",
							selected: conv.id === "bcv_ext_globex",
							onSelect: () => selectedIds.push(conv.id),
						}),
					),
				),
			),
		),
	);
	try {
		const channelsSection = mixedMount.host
			.querySelector("#team-bridge-channels-heading")
			?.closest("section");
		const externalHeading = mixedMount.host.querySelector(
			"#team-bridge-external-channels-heading",
		);
		const externalSection = externalHeading?.closest("section");
		assert.ok(channelsSection && externalHeading && externalSection);
		assert.equal(externalHeading.textContent?.trim(), "External channels");
		assert.equal(
			Boolean(
				channelsSection.compareDocumentPosition(externalSection) &
					Node.DOCUMENT_POSITION_FOLLOWING,
			),
			true,
			"External channels section must follow Channels in DOM order",
		);

		// Internal rows live strictly in Channels; external rows strictly in External channels
		assert.deepEqual(
			[...channelsSection.querySelectorAll("[data-conversation-id]")].map(
				(el) => el.getAttribute("data-conversation-id"),
			),
			["bcv_general", "bcv_eng"],
		);
		assert.deepEqual(
			[...externalSection.querySelectorAll("[data-conversation-id]")].map(
				(el) => el.getAttribute("data-conversation-id"),
			),
			["bcv_ext_globex", "bcv_ext_initech"],
		);

		// Selection, unread badge, partner caption, inactive label, and accessible name stay intact
		const selectedExternal = externalSection.querySelector(
			'[data-conversation-id="bcv_ext_globex"]',
		);
		assert.equal(selectedExternal?.getAttribute("aria-current"), "page");
		assert.ok(selectedExternal?.className.includes("bg-row-selected"));
		assert.ok(
			selectedExternal?.textContent?.includes("globex-ops, external channel"),
		);
		assert.ok(selectedExternal?.textContent?.includes("Globex"));
		assert.ok(selectedExternal?.textContent?.includes("3"));

		const inactiveExternal = externalSection.querySelector(
			'[data-conversation-id="bcv_ext_initech"]',
		);
		assert.ok(
			inactiveExternal?.querySelector('[data-conversation-inactive="true"]'),
		);
		act(() => inactiveExternal.click());
		assert.deepEqual(selectedIds, ["bcv_ext_initech"]);

		// "+" action on External channels header triggers onStartExternalChannel
		const addBtn = externalSection.querySelector(
			'button[aria-label="Start an external channel"]',
		);
		assert.ok(
			addBtn,
			"External channels header exposes Start an external channel action",
		);
		act(() => addBtn.click());
		assert.equal(startClicks, 1);
	} finally {
		mixedMount.unmount();
	}
});
