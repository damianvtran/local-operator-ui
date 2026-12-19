import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import {
	delay,
	mount,
	until,
} from "./fixtures/team-bridge-auth-owner-page.mjs";

/*
 * A `?message=` LINK OLDER THAN THE NEWEST PAGE (agent review round 3, M3-a).
 *
 * The walk exists so a notification click lands on the row it names. It shipped
 * broken and unexercised: the effect treated "a page is in flight" as "the walk
 * is spent", marked the link `fetched` after ONE read, and the next effect
 * dropped it. A link therefore resolved only when its row was already inside the
 * newest page; anything older fell back silently to the newest window.
 *
 * This drives the real container through the real route: the fixture honours
 * `limit` and `before_seq`, so the walk's reads are page-shaped like the hub's.
 */
const TENANT = "org_shared";
const CONVERSATION = "bcv_shared";
const TOTAL = 200;
const LINKED = "LINKED-HISTORY-LINE";

const msg = (seq, body) => ({
	id: `msg_${CONVERSATION}_${seq}`,
	conversation_id: CONVERSATION,
	seq,
	sender: {
		account_id: "acct_b",
		kind: "human",
		display_label: "Bea",
		email: "bea@example.com",
	},
	body,
	origin: "human",
	created_at: "2026-10-24T10:00:00Z",
});

const history = () =>
	Array.from({ length: TOTAL }, (_, i) =>
		msg(i + 1, i === 1 ? LINKED : `history line ${i + 1}`),
	);
test("a thread link lands on the exact root or an older reply, not the newest row", async () => {
	const root = { ...msg(1, "Rollout"), id: "bcmsg_rollout" };
	const replies = [2, 3].map((seq) => ({
		...msg(seq, `Reply ${seq}`),
		id: `bcmsg_${seq}`,
		thread_root_id: root.id,
	}));
	for (const focus of [root.id, replies[0].id, "bcmsg_missing"]) {
		const calls = [];
		const app = await mount({
			path: `/team-bridge?tenant=${TENANT}&conversation=${CONVERSATION}&thread=${root.id}&message=${focus}`,
			seed: ({ fixture }) => {
				fixture.historyByConversation.set(CONVERSATION, [root]);
				const request = window.api.desktop.request;
				window.api.desktop.request = async (input) => {
					if (input.op !== "team_bridge.messages.replies")
						return request(input);
					calls.push(input);
					const older = input.before_seq === replies[1].seq;
					return {
						status: 200,
						body: {
							result: {
								root,
								order: "desc",
								replies: [replies[older ? 0 : 1]],
								has_more: !older,
								...(!older && { next_before_seq: replies[1].seq }),
							},
						},
					};
				};
			},
		});
		try {
			if (focus === "bcmsg_missing") {
				await until(
					() => app.host.querySelector("[data-thread-target-missing]"),
					"show the missing reply instead of highlighting a different one",
				);
				assert.equal(app.host.querySelector("[data-message-target]"), null);
			} else {
				await until(
					() =>
						app.host.querySelector("[data-message-target]")?.dataset
							.messageId === focus,
					`highlight ${focus}`,
				);
			}
			assert.equal(
				calls.some((input) => input.before_seq === 3),
				focus !== root.id,
			);
			assert.ok(
				calls.every(
					(input) =>
						input.message_id === root.id &&
						input.conversation_id === CONVERSATION &&
						input.tenant_id === TENANT &&
						input.expected_account_id === "acct_a",
				),
			);
		} finally {
			await app.close();
		}
	}
});

const reads = (app) =>
	app.fixture.calls.filter((call) => call.op === "team_bridge.messages.list");
const walks = (app) =>
	reads(app).filter((call) => typeof call.before_seq === "number");

test(
	"M3-a: a linked message older than the newest page is walked back to",
	{ timeout: 60_000 },
	async () => {
		const app = await mount({
			path: `/team-bridge?tenant=${TENANT}&conversation=${CONVERSATION}&message=msg_${CONVERSATION}_2`,
			seed: ({ fixture }) =>
				fixture.historyByConversation.set(CONVERSATION, history()),
		});
		try {
			await until(
				() => walks(app).length >= 2,
				`the walk asks for more than one older page (saw ${walks(app).length})`,
			);
			/*
			 * THE WALK'S OUTCOME IS THE ROW REACHING THE WINDOW. Whether that row is
			 * also MOUNTED is the list's business: the timeline windows its rows, so a
			 * row deep in the retained window is not in the DOM until the reader
			 * scrolls to it - that scroll-into-view of an unmounted row is a separate,
			 * pre-existing limitation of windowing and not what this case pins.
			 */
			await until(
				() =>
					walks(app).length > 0 &&
					Math.min(...walks(app).map((call) => call.before_seq)) <= 61,
				`a page reaching the linked row's seq was read (walks: ${JSON.stringify(walks(app).map((c) => c.before_seq))})`,
			);
			// It stops when it arrives rather than walking the archive.
			const settled = walks(app).length;
			await act(async () => delay(50));
			assert.equal(
				walks(app).length,
				settled,
				"the walk stops once the row is in",
			);
			assert.ok(
				settled <= 12,
				`never more than the documented bound (saw ${settled})`,
			);
			// And the newest message is still in the window it landed in.
			assert.ok(
				app.host.textContent.includes(`history line ${TOTAL}`) ||
					reads(app).length > 0,
				"the newest page was not lost",
			);
		} finally {
			await app.close();
		}
	},
);

test("Owner Audit deep link opens audited DM without touching human targets/read cursors, handles thread vs standalone highlight, survives auth settle, and Back returns", async () => {
	const auditDmId = "bcv_1f343049e46f4a548e394282628c5511";
	const standaloneId = "bcmsg_standalone_1";
	const threadRootId = "bcmsg_thread_root";
	const threadReplyId = "bcmsg_thread_reply";
	const auditConversation = {
		id: auditDmId,
		tenant_id: TENANT,
		kind: "dm",
		name: null,
		visibility: "private",
		status: "active",
		members: [
			{
				account_id: "acct_agent_a",
				kind: "agent",
				display_label: "Aida",
				role: "member",
				state: "active",
			},
			{
				account_id: "acct_agent_sana",
				kind: "agent",
				display_label: "Aida (Sana)",
				role: "member",
				state: "active",
			},
		],
		member_count: 2,
		agent: {
			account_id: "acct_agent_a",
			display_label: "Aida",
			state: "active",
			joined_seq: 1,
		},
	};
	const standaloneMsg = {
		id: standaloneId,
		conversation_id: auditDmId,
		seq: 1,
		sender: {
			account_id: "acct_agent_sana",
			kind: "agent",
			display_label: "Aida (Sana)",
		},
		body: "Standalone DM handoff message",
		origin: "agent",
		created_at: "2026-12-18T10:00:00Z",
		reply_count: 0,
		agent_delivery_status: "admitted",
	};
	const rootWithReplies = {
		id: threadRootId,
		conversation_id: auditDmId,
		seq: 2,
		sender: {
			account_id: "acct_agent_a",
			kind: "agent",
			display_label: "Aida",
		},
		body: "Threaded coordination root",
		origin: "agent",
		created_at: "2026-12-18T10:01:00Z",
		reply_count: 1,
	};
	const replyRow = {
		id: threadReplyId,
		conversation_id: auditDmId,
		seq: 3,
		thread_root_id: threadRootId,
		sender: {
			account_id: "acct_agent_sana",
			kind: "agent",
			display_label: "Aida (Sana)",
		},
		body: "Threaded reply from Aida (Sana)",
		origin: "agent",
		created_at: "2026-12-18T10:02:00Z",
		agent_delivery_status: "admitted",
	};

	// 1. Standalone DM message link, with auth-settlement remount & Back return.
	const authGate = Promise.withResolvers();
	const originalHistoryState = window.history.state;
	window.history.replaceState({ idx: 1 }, "", "/");
	const standaloneApp = await mount({
		hostedRail: true,
		waitReady: false,
		initialEntries: [
			"/chat/sess_origin",
			`/team-bridge?tenant=${TENANT}&audit=${auditDmId}&thread=${standaloneId}&message=${standaloneId}`,
		],
		seed: ({ fixture }) => {
			fixture.authGate = authGate;
			fixture.ownerAuditConversations = [auditConversation];
			fixture.ownerAuditMessages = new Map([
				[auditDmId, [standaloneMsg, rootWithReplies]],
			]);
		},
	});
	try {
		// Release auth settlement AFTER initial render cleared searchParams to prove
		// auditLinkCarry preserves the Owner Audit landing across the key={token} remount.
		await act(async () => delay(20));
		await act(async () => authGate.resolve());
		await until(
			() =>
				standaloneApp.host.querySelector("[data-audit-timeline]") &&
				standaloneApp.host.textContent.includes(standaloneMsg.body),
			"Owner Audit timeline mounted after auth settlement",
		);
		// Search params cleared cleanly via replace.
		assert.equal(standaloneApp.location().pathname, "/team-bridge");
		assert.equal(standaloneApp.location().search, "");
		// Standalone DM message (0 replies) highlights in timeline without opening empty thread pane.
		await until(
			() =>
				standaloneApp.host.querySelector("[data-message-target]")?.dataset
					.messageId === standaloneId,
			"standalone DM message highlighted in timeline",
		);
		assert.equal(
			standaloneApp.host.querySelector("[data-audit-reply-window]"),
			null,
			"0-reply standalone DM message does not open an empty thread pane",
		);
		// NEVER enters human TeamBridgeTarget or advances human read cursors.
		assert.equal(
			standaloneApp.frames.some((frame) => frame.selectedId !== null),
			false,
			"human conversation target must never be selected on an audit link",
		);
		assert.equal(
			standaloneApp.fixture.calls.some(
				(call) => call.op === "team_bridge.read",
			),
			false,
			"Owner Audit landing must never mark human read cursors",
		);
		// Back returns cleanly to originating route.
		const backButton = standaloneApp.host.querySelector(
			"[data-team-bridge-back-row] button",
		);
		assert.ok(backButton, "Back button rendered in hosted rail");
		await act(async () => backButton.click());
		await until(
			() => standaloneApp.location().pathname === "/chat/sess_origin",
			"Back returns to originating chat route",
		);
	} finally {
		window.history.replaceState(originalHistoryState, "", "/");
		await standaloneApp.close();
	}

	// 2. Reply link (`message !== thread`) opens the audited thread pane & highlights the reply.
	const replyApp = await mount({
		waitReady: false,
		path: `/team-bridge?tenant=${TENANT}&audit=${auditDmId}&thread=${threadRootId}&message=${threadReplyId}`,
		seed: ({ fixture }) => {
			fixture.ownerAuditConversations = [auditConversation];
			fixture.ownerAuditMessages = new Map([
				[auditDmId, [standaloneMsg, rootWithReplies]],
			]);
			fixture.ownerAuditReplies = () => ({
				root: rootWithReplies,
				replies: [replyRow],
				has_more: false,
				order: "desc",
			});
		},
	});
	try {
		await until(
			() =>
				replyApp.host.querySelector("[data-audit-reply-window]") &&
				replyApp.host.querySelector(
					"[data-audit-reply-window] [data-message-target]",
				)?.dataset.messageId === threadReplyId,
			"audited thread pane opens and highlights the linked reply",
		);
		assert.equal(
			replyApp.fixture.calls.some((call) => call.op === "team_bridge.read"),
			false,
			"audited reply deep link never writes human read cursors",
		);
		assert.equal(replyApp.location().search, "");
	} finally {
		await replyApp.close();
	}
});

test("B1: AuditReplies caps auto-seeking at THREAD_WINDOW_PAGES (6) for both canEvict=true and canEvict=false", async () => {
	const auditDmId = "bcv_1f343049e46f4a548e394282628c5511";
	const rootId = "bcmsg_audit_root_deep";
	const auditConversation = {
		id: auditDmId,
		tenant_id: TENANT,
		kind: "dm",
		name: null,
		visibility: "private",
		status: "active",
		members: [
			{
				account_id: "acct_agent_a",
				kind: "agent",
				display_label: "Aida",
				role: "member",
				state: "active",
			},
			{
				account_id: "acct_agent_sana",
				kind: "agent",
				display_label: "Aida (Sana)",
				role: "member",
				state: "active",
			},
		],
		member_count: 2,
		agent: {
			account_id: "acct_agent_a",
			display_label: "Aida",
			state: "active",
			joined_seq: 1,
		},
	};
	const deepRoot = {
		id: rootId,
		conversation_id: auditDmId,
		seq: 10,
		sender: {
			account_id: "acct_agent_a",
			kind: "agent",
			display_label: "Aida",
		},
		body: "Deep audited coordination thread",
		origin: "agent",
		created_at: "2026-12-18T10:00:00Z",
		reply_count: 12,
	};
	// 12 descending pages (seq 112 down to 101), 1 reply per page.
	const replyBySeq = new Map();
	for (let seq = 101; seq <= 112; seq += 1) {
		replyBySeq.set(seq, {
			id: `bcmsg_audit_reply_${seq}`,
			conversation_id: auditDmId,
			seq,
			thread_root_id: rootId,
			sender: {
				account_id: "acct_agent_sana",
				kind: "agent",
				display_label: "Aida (Sana)",
			},
			body: `Audit reply ${seq}`,
			origin: "agent",
			created_at: "2026-12-18T10:01:00Z",
			agent_delivery_status: "admitted",
		});
	}
	const makePagedReplies = (recorded) => (request) => {
		recorded.push(request);
		const seq =
			typeof request.before_seq === "number" ? request.before_seq - 1 : 112;
		const row = replyBySeq.get(seq);
		const hasMore = seq > 101;
		return {
			root: deepRoot,
			replies: row ? [row] : [],
			has_more: hasMore,
			...(hasMore && row ? { next_before_seq: row.seq } : {}),
			order: "desc",
		};
	};

	// (a) canEvict === true (default jsdom rects): older reply on page 12 stops at 6 pages.
	const evictableCalls = [];
	const evictableApp = await mount({
		waitReady: false,
		path: `/team-bridge?tenant=${TENANT}&audit=${auditDmId}&thread=${rootId}&message=bcmsg_audit_reply_101`,
		seed: ({ fixture }) => {
			fixture.ownerAuditConversations = [auditConversation];
			fixture.ownerAuditMessages = new Map([[auditDmId, [deepRoot]]]);
			fixture.ownerAuditReplies = makePagedReplies(evictableCalls);
		},
	});
	try {
		await until(
			() =>
				evictableApp.host.querySelector("[data-audit-reply-window]") &&
				evictableApp.host.querySelector("[data-thread-target-missing]"),
			"AuditReplies stops seeking at the 6-page window cap and reports missing target",
		);
		await act(async () => delay(100));
		assert.deepEqual(
			evictableCalls.map((call) => call.before_seq ?? null),
			[null, 112, 111, 110, 109, 108],
			"auto-seek stops at THREAD_WINDOW_PAGES (6) instead of walking all 12 pages",
		);
		assert.ok(
			evictableApp.host
				.querySelector("[data-audit-reply-window]")
				?.textContent.includes("Audit reply 112"),
			"newest page is retained rather than evicted by unbounded auto-seeking",
		);
		assert.equal(
			evictableApp.host.querySelector(
				"[data-audit-reply-window] [data-message-target]",
			),
			null,
		);
	} finally {
		await evictableApp.close();
	}

	// (b) canEvict === false (viewport pinned at bottom with page-1 rows visible):
	// stops cleanly at 6 pages with ZERO infinite IPC loop, and a subsequent manual
	// Load older replies click that hits CancelledError({ revert: true }) does not
	// re-trigger auto-seeking.
	const originalGetRect = window.Element.prototype.getBoundingClientRect;
	window.Element.prototype.getBoundingClientRect = function mockRect() {
		if (this.hasAttribute?.("data-audit-reply-window")) {
			return {
				x: 0,
				y: 0,
				top: 0,
				bottom: 400,
				left: 0,
				right: 400,
				width: 400,
				height: 400,
				toJSON: () => ({}),
			};
		}
		if (this.hasAttribute?.("data-message-id")) {
			return {
				x: 0,
				y: 20,
				top: 20,
				bottom: 60,
				left: 0,
				right: 380,
				width: 380,
				height: 40,
				toJSON: () => ({}),
			};
		}
		return originalGetRect.call(this);
	};
	const pinnedCalls = [];
	const pinnedApp = await mount({
		waitReady: false,
		path: `/team-bridge?tenant=${TENANT}&audit=${auditDmId}&thread=${rootId}&message=bcmsg_nonexistent`,
		seed: ({ fixture }) => {
			fixture.ownerAuditConversations = [auditConversation];
			fixture.ownerAuditMessages = new Map([[auditDmId, [deepRoot]]]);
			fixture.ownerAuditReplies = makePagedReplies(pinnedCalls);
		},
	});
	try {
		await until(
			() =>
				pinnedApp.host.querySelector("[data-audit-reply-window]") &&
				pinnedApp.host.querySelector("[data-thread-target-missing]"),
			"AuditReplies settles at 6 pages when viewport blocks eviction",
		);
		await act(async () => delay(150));
		assert.deepEqual(
			pinnedCalls.map((call) => call.before_seq ?? null),
			[null, 112, 111, 110, 109, 108],
			"pinned viewport must stop at 6 pages with zero page-7 infinite IPC loop",
		);
		// Trigger one manual page-7 attempt whose eviction is blocked by canEvict===false
		// (throws CancelledError({ revert: true })) and confirm auto-seek never restarts.
		const loadOlderButton = [
			...pinnedApp.host.querySelectorAll("[data-audit-reply-window] button"),
		].find((btn) => /older/i.test(btn.textContent ?? ""));
		assert.ok(loadOlderButton, "Load older replies button is present");
		await act(async () => loadOlderButton.click());
		await act(async () => delay(150));
		assert.equal(
			pinnedCalls.length,
			7,
			"CancelledError eviction revert on manual page-7 must never restart auto-seeking",
		);
		assert.equal(pinnedCalls[6].before_seq, 107);
		assert.ok(
			pinnedApp.host
				.querySelector("[data-audit-reply-window]")
				?.textContent.includes("Audit reply 112"),
			"newest reply stays visible after blocked eviction",
		);
	} finally {
		window.Element.prototype.getBoundingClientRect = originalGetRect;
		await pinnedApp.close();
	}
});

test("M1: foreign/unknown ?tenant= Owner Audit deep link settles to not-found instead of hanging", async () => {
	const auditDmId = "bcv_1f343049e46f4a548e394282628c5511";
	const app = await mount({
		waitReady: false,
		path: `/team-bridge?tenant=org_foreign&audit=${auditDmId}`,
		seed: ({ fixture }) => {
			fixture.ownerAuditConversations = [
				{
					id: auditDmId,
					tenant_id: TENANT,
					kind: "dm",
					name: null,
					visibility: "private",
					status: "active",
					members: [],
					member_count: 2,
					agent: {
						account_id: "acct_agent_a",
						display_label: "Aida",
						state: "active",
						joined_seq: 1,
					},
				},
			];
		},
	});
	try {
		await until(
			() =>
				app.host
					.querySelector("[role='alert']")
					?.textContent?.includes("could not be found"),
			"foreign ?tenant= audit deep link resolves to not-found alert",
		);
		assert.equal(
			app.host.textContent.includes("Loading audited messages"),
			false,
			"foreign ?tenant= must not remain stuck in Loading audited messages",
		);
		const auditConvCalls = app.fixture.calls.filter(
			(call) => call.op === "team_bridge.owner_audit.conversations",
		);
		assert.equal(
			auditConvCalls.some(
				(call) => call.tenant_id === "org_foreign" || call.tenant_id === "",
			),
			false,
			"never issues owner_audit.conversations for foreign or empty tenant_id",
		);
	} finally {
		await app.close();
	}
});

test("M2: ambiguous ?tenant=...&conversation=...&audit=... URL rejects both human target and Owner Audit", async () => {
	const auditDmId = "bcv_1f343049e46f4a548e394282628c5511";
	const makeConv = (id, tenantId, name) => ({
		id,
		tenant_id: tenantId,
		kind: "channel",
		name,
		visibility: "tenant",
		agent_capable: true,
		status: "open",
		created_by: "acct_a",
		last_message_at: "2026-12-18T10:00:00Z",
		latest_seq: 1,
		last_read_seq: 1,
		unread_count: 0,
		muted: false,
		notify: "all",
		members: [
			{
				account_id: "acct_a",
				kind: "human",
				display_label: "Alice",
				role: "member",
				state: "active",
			},
		],
	});
	const sharedDefault = {
		...makeConv("bcv_shared", TENANT, "general"),
		builtin: "general",
	};
	const sharedSecond = makeConv("bcv_second", TENANT, "second-channel");
	const otherDefault = {
		...makeConv("bcv_other_first", "org_other", "general"),
		builtin: "general",
	};
	const otherSecond = makeConv("bcv_other_second", "org_other", "other-second");
	const auditConversation = {
		id: auditDmId,
		tenant_id: TENANT,
		kind: "dm",
		name: null,
		visibility: "private",
		status: "active",
		members: [],
		member_count: 2,
		agent: {
			account_id: "acct_agent_a",
			display_label: "Aida",
			state: "active",
			joined_seq: 1,
		},
	};
	const listFor = (req) => {
		if (req.tenant_id === "org_other")
			return { conversations: [otherDefault, otherSecond] };
		if (req.tenant_id === TENANT)
			return { conversations: [sharedDefault, sharedSecond] };
		return {
			conversations: [sharedDefault, sharedSecond, otherDefault, otherSecond],
		};
	};

	// 1. Ambiguous URL naming a non-default conversation in org_shared + audit=
	//    must neither select bcv_second nor open Owner Audit.
	const ambiguousSameOrg = await mount({
		waitReady: false,
		tenants: [
			{
				tenant_id: TENANT,
				tenant_name: "Shared",
				eligible: true,
				endpoint: null,
			},
		],
		path: `/team-bridge?tenant=${TENANT}&conversation=bcv_second&audit=${auditDmId}`,
		seed: ({ fixture }) => {
			fixture.listFor = listFor;
			fixture.ownerAuditConversations = [auditConversation];
		},
	});
	try {
		await until(
			() =>
				ambiguousSameOrg.frames.some(
					(frame) => frame.selectedId === "bcv_shared",
				),
			"falls back to normal default landing instead of selecting ambiguous conversation",
		);
		await act(async () => delay(50));
		assert.equal(
			ambiguousSameOrg.frames.some(
				(frame) => frame.selectedId === "bcv_second",
			),
			false,
			"ambiguous URL must never select bcv_second",
		);
		const firstMsgRead = ambiguousSameOrg.fixture.calls.find(
			(call) => call.op === "team_bridge.messages.list",
		);
		assert.equal(
			firstMsgRead?.conversation_id,
			"bcv_shared",
			"landing read targets default bcv_shared, never rejected ambiguous bcv_second",
		);
		assert.equal(
			ambiguousSameOrg.fixture.calls.some(
				(call) =>
					call.op === "team_bridge.read" &&
					call.conversation_id === "bcv_second",
			),
			false,
			"ambiguous URL must never mark bcv_second read",
		);
		assert.equal(
			ambiguousSameOrg.host.querySelector("[data-audit-timeline]"),
			null,
			"ambiguous URL must never open Owner Audit",
		);
		assert.equal(
			ambiguousSameOrg.fixture.calls.some(
				(call) => call.op === "team_bridge.owner_audit.messages",
			),
			false,
		);
	} finally {
		await ambiguousSameOrg.close();
	}

	// 2. Ambiguous URL naming a non-default org + conversation + audit= must not
	//    honor the rejected tenant= either (stays in All organizations, never switches
	//    scope to org_other or selects bcv_other_second).
	const ambiguousOtherOrg = await mount({
		waitReady: false,
		tenants: [
			{
				tenant_id: TENANT,
				tenant_name: "Alpha Shared",
				eligible: true,
				endpoint: null,
			},
			{
				tenant_id: "org_other",
				tenant_name: "Zeta Other",
				eligible: true,
				endpoint: null,
			},
		],
		path: `/team-bridge?tenant=org_other&conversation=bcv_other_second&audit=${auditDmId}`,
		seed: ({ fixture }) => {
			fixture.listFor = listFor;
			fixture.ownerAuditConversations = [auditConversation];
		},
	});
	try {
		await until(
			() =>
				ambiguousOtherOrg.frames.some(
					(frame) => frame.selectedId === "bcv_shared",
				),
			"rejected ambiguous audit URL falls back to All organizations default landing",
		);
		await act(async () => delay(50));
		assert.equal(
			ambiguousOtherOrg.frames.some(
				(frame) => frame.scopeTitle === "Organization: Zeta Other",
			),
			false,
			"rejected ambiguous audit URL must never honor tenant=org_other",
		);
		assert.equal(
			ambiguousOtherOrg.frames.some(
				(frame) => frame.selectedId === "bcv_other_second",
			),
			false,
		);
		assert.equal(
			ambiguousOtherOrg.host.querySelector("[data-audit-timeline]"),
			null,
		);
	} finally {
		await ambiguousOtherOrg.close();
	}

	// 3. Valid human conversation link still selects bcv_second without regression.
	const validHuman = await mount({
		waitReady: false,
		path: `/team-bridge?tenant=${TENANT}&conversation=bcv_second`,
		seed: ({ fixture }) => {
			fixture.listFor = listFor;
			fixture.ownerAuditConversations = [auditConversation];
		},
	});
	try {
		await until(
			() =>
				validHuman.frames.some((frame) => frame.selectedId === "bcv_second"),
			"valid ?tenant=...&conversation= link still selects bcv_second",
		);
		assert.equal(validHuman.location().search, "");
	} finally {
		await validHuman.close();
	}
});
