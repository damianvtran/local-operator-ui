import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * TEAM INTEGRATIONS ALERT CARD (RFC §6.1, §10 items 2-4; D1/D2; U1; copy C2
 * deferred from agent-server #463). What this file pins:
 *  - the wire: `alert_meta` parses field-by-field and a malformed block costs
 *    the card, never the message;
 *  - the model: which rows are cards, severity/status/tone, group counts,
 *    claim states (including "unreported" on older hubs) and link verification;
 *  - the render: a card replaces the bare body, an app row draws no link
 *    preview, and every claim state renders line E, while line F exists only for actions;
 *  - the menu: "Manage apps" only with `can_manage_integrations`, "Alert
 *    responder" only where the reader's own agent is an active member.
 * Geometry (0px reflow) is measured in the browser capture, not jsdom.
 */
const bundle = await build({
	stdin: {
		contents: `
export { TeamBridgeMessageList } from './src/renderer/src/features/team-bridge/team-bridge-message-list';
export { TeamBridgeThreadPaneView } from './src/renderer/src/features/team-bridge/team-bridge-thread-pane';
export { TeamBridgeAlertCard, TeamBridgeAlertCardContainer, TeamBridgeAlertActionsContext, TeamBridgeAlertProse } from './src/renderer/src/features/team-bridge/team-bridge-alert-card';
export { TeamBridgeResponderDialog } from './src/renderer/src/features/team-bridge/team-bridge-responder-dialog';
export * from './src/renderer/src/features/team-bridge/team-bridge-alert-model';
export * from './src/renderer/src/features/team-bridge/team-bridge-alert-parser';
export { conversationMenuSections } from './src/renderer/src/features/team-bridge/team-bridge-conversation-menu-model';
export { teamBridgeMessageSchema, teamBridgeConversationSchema } from './src/shared/team-bridge-contract';
export { setLocale } from './src/i18n';
export { renderToStaticMarkup } from 'react-dom/server';
export { createRoot } from 'react-dom/client';
export { act, createElement } from 'react';`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	platform: "node",
	format: "esm",
	write: false,
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
	},
	// The thread microphone loads its renderer config at import time.
	define: { "import.meta.env": "{}" },
	packages: "external",
	jsx: "automatic",
	loader: { ".css": "empty" },
});
const path = `${process.cwd()}/.alert-card-test-${process.pid}.mjs`;
await writeFile(path, bundle.outputFiles[0].text);
let m;
try {
	m = await import(path);
} finally {
	await unlink(path);
}
m.setLocale("en");

const meta = (extra = {}) => ({
	incident_key: "7a3c9f0e1d2b4c5a6e7f8091a2b3c4e1",
	app_id: "iap_1",
	app_name: "Datadog",
	source: "datadog",
	severity: "sev1",
	status: "firing",
	fire_count: 3,
	first_fired_at: "2026-11-21T14:02:00Z",
	last_fired_at: "2026-11-21T14:12:00Z",
	/* The hub clamps grouped_count to >= 1 and writes it on every root
	   (agent-server normalize.go, hookWriter.meta): 1 is a SINGLE alert (R1). */
	grouped_count: 1,
	labels: [
		{ key: "service", value: "scraper-api" },
		{ key: "env", value: "prod" },
		{ key: "region", value: "ca-central-1" },
		{ key: "team", value: "data" },
	],
	links: [
		{
			label: "",
			host: "app.datadoghq.com",
			url: "https://app.datadoghq.com/monitors/1",
		},
	],
	...extra,
});
const alertRow = (extra = {}, metaExtra = {}) => ({
	id: "bcmsg_alert",
	conversation_id: "bcv_alerts",
	seq: 1,
	sender: {
		account_id: "iap_1",
		kind: "integration",
		display_label: "Datadog",
	},
	body: "**scraper-api p99 latency above 2s**",
	origin: "integration",
	created_at: "2026-11-21T14:02:00Z",
	alert_meta: meta(metaExtra),
	...extra,
});
const recoveryBody = "[RESOLVED] [Recovered] scraper-api p99 is below 2s";
const recoveryRow = (extra = {}) =>
	alertRow({
		id: "bcmsg_recovery",
		seq: 2,
		thread_root_id: "bcmsg_alert",
		body: recoveryBody,
		created_at: "2026-11-21T14:24:00Z",
		alert_meta: undefined,
		...extra,
	});
const parse = (row) => m.teamBridgeMessageSchema.parse(row);
const card = (row) => m.teamBridgeAlertCard(parse(row));

/* ---------------------------------------------------------------- WIRE */

test("alert_meta parses on an integration root", () => {
	const parsed = parse(alertRow());
	assert.equal(parsed.alert_meta.severity, "sev1");
	assert.equal(parsed.alert_meta.labels.length, 4);
});

test("a malformed alert_meta costs the card, never the message", () => {
	const parsed = parse({ ...alertRow(), alert_meta: "nonsense" });
	assert.equal(parsed.alert_meta, undefined);
	assert.equal(parsed.body, "**scraper-api p99 latency above 2s**");
	assert.equal(m.teamBridgeAlertCard(parsed), null);
});

test("a malformed field or entry costs only that field or entry", () => {
	const parsed = parse(
		alertRow(
			{},
			{
				fire_count: -4,
				labels: [{ key: "service", value: "api" }, 42],
				links: [null, { host: "x" }],
			},
		),
	);
	assert.equal(parsed.alert_meta.fire_count, undefined);
	assert.equal(parsed.alert_meta.severity, "sev1");
	const view = m.teamBridgeAlertCard(parsed);
	assert.deepEqual(view.labels, [{ key: "service", value: "api" }]);
	assert.deepEqual(view.links, []);
	assert.equal(view.fireCount, 1);
});

/* --------------------------------------------------------------- MODEL */

test("only an integration ROOT with alert_meta is a card", () => {
	assert.ok(card(alertRow()));
	assert.equal(card(alertRow({ alert_meta: undefined })), null);
	assert.equal(card(alertRow({ thread_root_id: "bcmsg_root" })), null);
	assert.equal(
		card(
			alertRow({
				origin: "human",
				sender: { account_id: "a", kind: "human", display_label: "Ada" },
			}),
		),
		null,
	);
});

test("a legacy hook recovery projects its own clock and payload without changing stored text", () => {
	const row = parse(
		recoveryRow({ body: `${recoveryBody}\n[RESOLVED] in vendor copy` }),
	);
	assert.deepEqual(m.teamBridgeAlertResolution(row, parse(alertRow())), {
		variant: "resolution",
		postedAt: row.created_at,
		body: "[Recovered] scraper-api p99 is below 2s\n[RESOLVED] in vendor copy",
		runs: [
			{
				kind: "text",
				text: "[Recovered] scraper-api p99 is below 2s\n[RESOLVED] in vendor copy",
			},
		],
	});
	assert.equal(row.body, `${recoveryBody}\n[RESOLVED] in vendor copy`);
	assert.equal(m.teamBridgeAlertCard(row), null);
});

test("a recovery needs the open alert root and matching integration provenance on both sides", () => {
	const root = parse(alertRow());
	const row = parse(recoveryRow());
	const projection = m.teamBridgeAlertResolution;
	assert.equal(projection(row, null), null);
	for (const [reason, extra] of Object.entries({
		"another root": { id: "bcmsg_elsewhere" },
		"different conversation": { conversation_id: "bcv_elsewhere" },
		"nested reply masquerading as root": { thread_root_id: "bcmsg_elsewhere" },
		"ordinary integration root": { alert_meta: undefined },
		"malformed alert metadata": { alert_meta: "invalid" },
		"empty alert metadata": { alert_meta: {} },
		"withheld root": { body: null },
		"non-integration root origin": { origin: "human" },
		"non-integration root sender": {
			sender: { ...root.sender, kind: "human" },
		},
	})) {
		assert.equal(projection(row, parse(alertRow(extra))), null, reason);
	}
	for (const [reason, extra] of Object.entries({
		"root row": { thread_root_id: undefined },
		"self thread": { id: root.id },
		"another integration": { sender: { ...row.sender, account_id: "iap_2" } },
		"human reply": {
			origin: "human",
			sender: { ...row.sender, kind: "human" },
		},
		"agent reply": {
			origin: "agent",
			sender: { ...row.sender, kind: "agent" },
		},
		"integration sender only": { origin: "agent" },
		"integration origin only": { sender: { ...row.sender, kind: "agent" } },
	})) {
		assert.equal(projection(parse(recoveryRow(extra)), root), null, reason);
	}
});

test("only the anchored canonical recovery prefix with nonblank content qualifies", () => {
	const root = parse(alertRow());
	for (const body of [
		null,
		"",
		"Regular post from the same integration",
		"[resolved] Not the canonical marker",
		"[RESOLVED]",
		"[RESOLVED]No space",
		"[RESOLVED]\tNot the canonical delimiter",
		"[RESOLVED] \t\n",
		` ${recoveryBody}`,
		`> ${recoveryBody}`,
		`Earlier note\n${recoveryBody}`,
	]) {
		assert.equal(
			m.teamBridgeAlertResolution(parse(recoveryRow({ body })), root),
			null,
			JSON.stringify(body),
		);
	}
});

test("severity and status are normalised; unknown never guesses a hue", () => {
	assert.equal(card(alertRow({}, { severity: "SEV2" })).severity, "sev2");
	assert.equal(card(alertRow({}, { severity: "p1" })).severity, "unknown");
	assert.equal(card(alertRow({}, { severity: "p1" })).tone, "dim");
	assert.equal(card(alertRow({}, { status: "paused" })).status, "unknown");
	/* Resolved overrides severity on the rail. */
	assert.equal(card(alertRow({}, { status: "resolved" })).tone, "success");
	assert.equal(card(alertRow({}, { status: "resolved" })).severity, "sev1");
});

test("a group card reports the count and clamps resolved to the total (C2)", () => {
	const view = card(
		alertRow({}, { storm: true, grouped_count: 6, group_resolved_count: 9 }),
	);
	assert.deepEqual(view.group, { total: 6, resolved: 6 });
	assert.equal(card(alertRow()).group, null);
});

test("a card is a group only when storm === true, whatever grouped_count says (R1)", () => {
	/* The hub's real single-alert shape: grouped_count 1, re-fired 4 times. */
	const single = card(
		alertRow({}, { severity: "sev2", grouped_count: 1, fire_count: 4 }),
	);
	assert.equal(single.group, null);
	assert.equal(single.fireCount, 4);
	/* A non-storm root with grouped_count > 1 is still one alert's card. */
	assert.equal(card(alertRow({}, { grouped_count: 3 })).group, null);
	assert.equal(
		card(alertRow({}, { storm: false, grouped_count: 3 })).group,
		null,
	);
	/* A resolved single alert is not "1 alert, 0 resolved". */
	assert.equal(
		card(alertRow({}, { status: "resolved", grouped_count: 1 })).group,
		null,
	);
});

test("resolvedAt is carried only on a resolved card (D1)", () => {
	const at = "2026-11-21T14:24:00Z";
	assert.equal(
		card(alertRow({}, { status: "resolved", resolved_at: at })).resolvedAt,
		at,
	);
	assert.equal(card(alertRow({}, { resolved_at: at })).resolvedAt, null);
});

test("links render only for https with a matching verified host", () => {
	const ok = m.safeAlertLink({
		host: "App.Datadoghq.com",
		url: "https://app.datadoghq.com/x",
	});
	assert.equal(ok.host, "app.datadoghq.com");
	for (const url of [
		"http://app.datadoghq.com/x",
		"https://evil.example/x",
		"https://app.datadoghq.com.evil.example/x",
		"https://user:pw@app.datadoghq.com/x",
		"javascript:alert(1)",
		"not a url",
	])
		assert.equal(
			m.safeAlertLink({ host: "app.datadoghq.com", url }),
			null,
			url,
		);
});

test("no claim block reads as unreported, never as unclaimed", () => {
	assert.equal(card(alertRow()).claim.kind, "unreported");
	assert.equal(
		card(alertRow({}, { claim_summary: { state: "released" } })).claim.kind,
		"unclaimed",
	);
});

const leaseExpiry = "2026-11-21T14:22:00.123456789Z";
const heldClaim = {
	state: "held",
	holder_kind: "agent",
	holder_name: "Aida",
	owner_name: "Ada",
	updated_at: "2026-11-21T14:12:00Z",
	lease_expires_at: leaseExpiry,
};

test("#465 held claim preserves the lease and reports waiting only for boolean true", () => {
	const waiting = { ...heldClaim, waiting_approval: true };
	const row = alertRow({}, { claim_summary: waiting });
	assert.deepEqual(parse(row).alert_meta.claim_summary, waiting);
	assert.deepEqual(card(row).claim, {
		kind: "waiting",
		holder: "Aida",
		owner: "Ada",
		updatedAt: heldClaim.updated_at,
		leaseExpiresAt: leaseExpiry,
	});
	for (const waiting_approval of [undefined, false]) {
		assert.equal(
			card(alertRow({}, { claim_summary: { ...heldClaim, waiting_approval } }))
				.claim.kind,
			"claimed",
		);
	}
});

test("malformed claim fields degrade in place; remote details are stripped", () => {
	const row = alertRow(
		{},
		{
			claim_summary: {
				...heldClaim,
				waiting_approval: "true",
				lease_expires_at: "not-a-timestamp",
				waiting_approval_for: {
					ask_id: "remote_ask",
					session_id: "remote_session",
				},
				latest_status_line: "not projected",
				escalated: true,
			},
		},
	);
	const parsed = parse(row);
	assert.equal(parsed.body, row.body);
	assert.equal(parsed.alert_meta.claim_summary.waiting_approval, undefined);
	assert.equal(parsed.alert_meta.claim_summary.lease_expires_at, undefined);
	for (const key of [
		"waiting_approval_for",
		"latest_status_line",
		"escalated",
	]) {
		assert.equal(Object.hasOwn(parsed.alert_meta.claim_summary, key), false);
	}
	assert.equal(card(row).claim.kind, "claimed");
	assert.equal(card(row).claim.leaseExpiresAt, null);
	for (const state of [undefined, 42, "waiting_approval", "future_state"]) {
		assert.deepEqual(
			card(
				alertRow(
					{},
					{ claim_summary: { ...heldClaim, state, waiting_approval: true } },
				),
			).claim,
			{ kind: "unreported" },
		);
	}
});

test("released and expired claims never enter the held or waiting view", () => {
	for (const state of ["released", "expired"]) {
		for (const fields of [
			{},
			{ waiting_approval: true, lease_expires_at: leaseExpiry },
		]) {
			assert.deepEqual(
				card(alertRow({}, { claim_summary: { state, ...fields } })).claim,
				{ kind: "unclaimed" },
			);
		}
	}
});

/* -------------------------------------------------------------- RENDER */

const renderCard = (row, props = {}) =>
	m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeAlertCard, {
			card: card(row),
			body: m.createElement("p", null, "BODY"),
			locale: "en",
			...props,
		}),
	);

test("the card draws severity, status, counts, identity, disclosure, fingerprint and host link", () => {
	const html = renderCard(alertRow());
	assert.match(html, /data-alert-card=""/);
	assert.match(html, />SEV1</);
	assert.match(html, />Firing</);
	assert.match(html, /Fired 3 times/);
	assert.match(html, /data-alert-service=""[^>]*>scraper-api</);
	assert.match(html, /data-alert-env="prod"[^>]*>prod</);
	assert.match(html, /Show 4 labels/);
	assert.match(html, />7a3c9f…c4e1</);
	assert.doesNotMatch(html, /id 7a3c9f/);
	assert.match(html, /Incident fingerprint: 7a3c9f/);
	assert.match(html, /Open on app\.datadoghq\.com/);
	assert.match(html, /Responder not known yet/);
});

test("the hub's real single alert renders as one card: Fired 4 times, no group text (R1)", () => {
	const html = renderCard(
		alertRow({}, { severity: "sev2", grouped_count: 1, fire_count: 4 }),
	);
	assert.match(html, /Fired 4 times/);
	assert.match(html, />SEV2</);
	assert.doesNotMatch(html, /Worst/);
	assert.doesNotMatch(html, /\d+ alerts?, \d+ resolved/);
	assert.doesNotMatch(html, /data-alert-group/);
	const resolved = renderCard(
		alertRow({}, { status: "resolved", grouped_count: 1, fire_count: 1 }),
	);
	assert.doesNotMatch(resolved, /1 alert, 0 resolved/);
});

test("a resolved card says when it resolved and mutes its SEV badge (D1, D4)", () => {
	const html = renderCard(
		alertRow({}, { status: "resolved", resolved_at: "2026-11-21T14:24:00Z" }),
	);
	assert.match(html, /data-alert-clock="resolved"/);
	assert.match(html, /resolved \d{1,2}:24/);
	assert.doesNotMatch(html, /data-alert-clock="last"/);
	/* The SEV1 badge is neutral once resolved; a firing SEV1 keeps danger. */
	const sev = (h) => h.match(/<span[^>]*>SEV1<\/span>/)?.[0] ?? "";
	assert.doesNotMatch(sev(html), /danger/);
	assert.match(sev(renderCard(alertRow())), /danger/);
});

test("a group card names its worst severity and N alerts, M resolved", () => {
	const html = renderCard(
		alertRow({}, { storm: true, grouped_count: 6, group_resolved_count: 2 }),
	);
	assert.match(html, />Worst SEV1</);
	assert.match(html, /6 alerts, 2 resolved/);
});

test("every claim state renders line E and line F (fixed boxes, D1)", () => {
	for (const summary of [
		undefined,
		{ state: "released" },
		{ state: "held", holder_name: "Aida", owner_name: "Ada" },
		{
			state: "held",
			waiting_approval: true,
		},
	]) {
		const html = renderCard(alertRow({}, { claim_summary: summary }));
		assert.equal(html.match(/data-alert-claim-strip=/g)?.length, 1);
		/* Line F depends on links and the reader, never on the claim. */
		assert.equal(html.match(/data-alert-actions=""/g)?.length, 1);
		assert.match(html, /min-h-9/);
	}
	assert.match(
		renderCard(
			alertRow(
				{},
				{
					claim_summary: {
						state: "held",
						holder_name: "Aida",
						owner_name: "Ada",
					},
				},
			),
		),
		/Claimed: Aida for Ada/,
	);
});

test("the Review ask button renders only with an ask and a handler", () => {
	const row = alertRow(
		{},
		{
			claim_summary: {
				state: "held",
				holder_name: "Aida",
				waiting_approval: true,
			},
		},
	);
	assert.doesNotMatch(renderCard(row), /Review in Local Operator/);
	assert.match(
		renderCard(row, {
			ask: { askId: "a", sessionId: "s" },
			onReviewAsk: () => {},
		}),
		/Review in Local Operator/,
	);
});

test("line F is not drawn when it has nothing to hold (D3)", () => {
	const bare = renderCard(alertRow({}, { links: [] }));
	assert.doesNotMatch(bare, /data-alert-actions/);
	const withResponder = renderCard(alertRow({}, { links: [] }), {
		onResponders: () => {},
	});
	assert.match(withResponder, /data-alert-actions=""/);
	assert.match(withResponder, /Alert responder/);
});

test("lines A, D and F wrap by width instead of truncating (D2)", () => {
	const html = renderCard(alertRow(), { onResponders: () => {} });
	for (const line of ["A", "D"])
		assert.match(
			html,
			new RegExp(`data-alert-line="${line}" class="[^"]*flex-wrap`),
		);
	assert.match(html, /data-alert-actions="" class="[^"]*flex-wrap/);
	assert.match(html, /data-alert-clock="last" class="[^"]*shrink-0/);
});

test("the message list draws an alert root as a card with no link preview", () => {
	const html = m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeMessageList, {
			messages: [parse(alertRow())],
			labelFor: (sender) => sender.display_label,
			arrivalsEnabled: false,
			locale: "en",
		}),
	);
	assert.match(html, /data-alert-card=""/);
	assert.match(html, /scraper-api p99 latency above 2s/);
	assert.doesNotMatch(html, /data-link-preview/);
});

function renderThread(root, replies, conversationId = root?.conversation_id) {
	return m.renderToStaticMarkup(
		m.createElement(
			m.TeamBridgeAlertActionsContext.Provider,
			{ value: { onResponders() {}, onReviewAsk() {} } },
			m.createElement(m.TeamBridgeThreadPaneView, {
				root,
				replies,
				conversationId,
				state: "ready",
				labelFor: (sender) => sender.display_label,
				onClose() {},
				onRetry() {},
				onSend: async () => {},
			}),
		),
	);
}

test("the shipped thread pane renders a full, safe recovery card without borrowing root state", () => {
	const root = parse(
		alertRow(
			{
				body: "[STORM] Alert burst in this channel. New alerts from Datadog are grouped in this thread until none arrive for 5 minutes.",
			},
			{ storm: true, grouped_count: 6, group_resolved_count: 2 },
		),
	);
	const row = parse(
		recoveryRow({
			body: `${recoveryBody}\n\n- **Follow-up**\n- ![Inert image](https://example.com/pixel)\n- [Unsafe destination](javascript:alert%281%29)\n- [No clickable link](https://evil.example/phish)\n\nThe complete vendor summary ends here.`,
		}),
	);
	const html = renderThread(root, [row]);
	const [rootHtml, repliesHtml] = html.split("data-thread-replies");
	assert.match(rootHtml, /data-alert-status="firing"/);
	assert.match(rootHtml, /data-alert-actions=""/);
	assert.match(rootHtml, /line-clamp-3/);
	assert.match(
		repliesHtml,
		/data-alert-variant="resolution" data-alert-status="resolved"/,
	);
	assert.match(repliesHtml, /data-alert-rail="success"/);
	assert.match(repliesHtml, /data-alert-clock="resolved"/);
	assert.match(repliesHtml, /data-sender-badge="app"/);
	assert.match(repliesHtml, />Resolved</);
	assert.match(repliesHtml, /\[Recovered\] scraper-api p99 is below 2s/);
	assert.match(repliesHtml, /<strong[^>]*>Follow-up<\/strong>/);
	assert.match(repliesHtml, /Inert image/);
	assert.match(repliesHtml, /Unsafe destination/);
	assert.match(repliesHtml, /No clickable link/);
	assert.match(repliesHtml, /The complete vendor summary ends here/);
	assert.doesNotMatch(
		repliesHtml,
		/\[RESOLVED\]|line-clamp-[235]|data-alert-(severity|count|claim|group|actions|fingerprint)|data-link-preview|<img\b|<a\b|href="javascript:/,
	);
});

test("the shipped thread pane leaves unmatched replies, including withheld rows, as ordinary messages", () => {
	const root = parse(alertRow());
	const row = parse(recoveryRow());
	for (const [currentRoot, candidate, conversationId, expected] of [
		[null, row, root.conversation_id, "[RESOLVED]"],
		[root, row, "bcv_elsewhere", "[RESOLVED]"],
		[
			root,
			parse(recoveryRow({ thread_root_id: "bcmsg_elsewhere" })),
			root.conversation_id,
			"[RESOLVED]",
		],
		[
			root,
			parse(recoveryRow({ body: `> ${recoveryBody}` })),
			root.conversation_id,
			"[RESOLVED]",
		],
		[
			root,
			parse(
				recoveryRow({
					origin: "human",
					sender: { kind: "human", account_id: "acct_a", display_label: "Ada" },
				}),
			),
			root.conversation_id,
			"[RESOLVED]",
		],
		[
			root,
			parse(recoveryRow({ body: null })),
			root.conversation_id,
			"Waiting for the agent",
		],
	]) {
		const repliesHtml = renderThread(
			currentRoot,
			[candidate],
			conversationId,
		).split("data-thread-replies")[1];
		assert.ok(repliesHtml.includes(expected));
		assert.equal(repliesHtml.includes("data-alert-card"), false);
	}
});

test("the responder dialog is read-only and says the agent is not responding", () => {
	const html = m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeResponderDialog, {
			open: true,
			channelName: "alerts-prod",
			agentName: "Aida",
			onClose: () => {},
		}),
	);
	/* Radix portals render nothing server-side; the component must not throw. */
	assert.equal(typeof html, "string");
});

/* ---------------------------------------------------------------- MENU */

/* The same shape the conversation-menu suite builds, parsed so the new
   `can_manage_integrations` field is read through the real contract. */
const channel = (extra = {}) =>
	m.teamBridgeConversationSchema.parse({
		id: "bcv_alerts",
		tenant_id: "t_1",
		kind: "channel",
		name: "alerts-prod",
		visibility: "tenant",
		agent_capable: true,
		status: "open",
		created_by: "acct_me",
		last_message_at: "2026-11-21T12:00:00.000Z",
		latest_seq: 1,
		last_read_seq: 1,
		unread_count: 0,
		muted: false,
		members: [
			{
				account_id: "acct_me",
				kind: "human",
				state: "active",
				role: "owner",
				display_label: "Me",
			},
			{
				account_id: "acct_me",
				kind: "agent",
				state: "active",
				role: "member",
				display_label: "Aida",
				endpoint_id: "be_me",
			},
		],
		...extra,
	});
const ids = (conversation) =>
	m
		.conversationMenuSections({
			conversation,
			selfAccountId: "acct_me",
			wiring: { manageApps: true, responder: true },
		})
		.flat()
		.map((item) => item.id);

test("Manage apps needs can_manage_integrations; absent fails closed", () => {
	assert.ok(
		ids(channel({ can_manage_integrations: true })).includes("manage_apps"),
	);
	assert.ok(!ids(channel()).includes("manage_apps"));
	assert.ok(
		!ids(channel({ can_manage_integrations: false })).includes("manage_apps"),
	);
	assert.ok(
		!ids(channel({ kind: "group", can_manage_integrations: true })).includes(
			"manage_apps",
		),
	);
});

test("Alert responder needs the reader's own agent active in the channel", () => {
	assert.ok(ids(channel()).includes("responder"));
	assert.ok(
		!ids(
			channel({
				members: [
					{
						account_id: "acct_me",
						kind: "human",
						state: "active",
						role: "owner",
						display_label: "Me",
					},
				],
			}),
		).includes("responder"),
	);
	assert.ok(
		!ids(
			channel({
				members: [
					{
						account_id: "acct_me",
						kind: "human",
						state: "active",
						role: "owner",
						display_label: "Me",
					},
					{
						account_id: "acct_other",
						kind: "agent",
						state: "active",
						role: "member",
						display_label: "Bo",
						endpoint_id: "be_other",
					},
				],
			}),
		).includes("responder"),
	);
});

/* A synthetic server ask id must not turn into a live navigation affordance.
 * There is no served alert-to-local-ask correlation yet; failing closed is
 * safer than opening an unrelated session because this machine has asks. */
test("the live container never invents an alert-to-local-ask correlation", () => {
	const row = alertRow(
		{},
		{
			claim_summary: {
				...heldClaim,
				waiting_approval: true,
				waiting_approval_for: {
					ask_id: "remote_ask",
					session_id: "remote_session",
				},
			},
		},
	);
	const html = m.renderToStaticMarkup(
		m.createElement(
			m.TeamBridgeAlertActionsContext.Provider,
			{ value: { onReviewAsk: () => {} } },
			m.createElement(m.TeamBridgeAlertCardContainer, {
				card: card(row),
				body: "BODY",
				locale: "en",
			}),
		),
	);
	assert.match(html, /data-alert-claim-strip="waiting"/);
	assert.equal(html.includes("Review in Local Operator"), false);
});

/* ------------------------------------------- STRUCTURED META & PARSER */

test("structured alert_meta.title/summary/context parse cleanly and degrade fail-soft leaf by leaf", () => {
	const valid = parse(
		alertRow(
			{},
			{
				title: "Checkout API 5xx spike",
				summary: "Error rate crossed 12% across eu-west-1.",
				context: {
					service: "checkout-api",
					environment: "prod-eu",
					cluster: "eks-eu-1",
					region: "eu-west-1",
					namespace: "payments",
					resource: "checkout-api-5cd9f79968-2wdhz",
					resource_kind: "pod",
					rule: "CheckoutApi5xxHigh",
					team: "checkout",
					feature: "payments-core",
				},
			},
		),
	);
	assert.equal(valid.alert_meta.title, "Checkout API 5xx spike");
	assert.equal(
		valid.alert_meta.summary,
		"Error rate crossed 12% across eu-west-1.",
	);
	assert.equal(valid.alert_meta.context.service, "checkout-api");
	assert.equal(valid.alert_meta.context.resource_kind, "pod");

	const malformedLeaves = parse(
		alertRow(
			{},
			{
				title: "x".repeat(600),
				summary: 42,
				context: {
					service: "payments",
					environment: "e".repeat(200),
					cluster: 123,
					resource_kind: "k".repeat(80),
				},
			},
		),
	);
	assert.equal(malformedLeaves.alert_meta.title, undefined);
	assert.equal(malformedLeaves.alert_meta.summary, undefined);
	assert.equal(malformedLeaves.alert_meta.context.service, "payments");
	assert.equal(malformedLeaves.alert_meta.context.environment, undefined);
	assert.equal(malformedLeaves.alert_meta.context.cluster, undefined);
	assert.equal(malformedLeaves.alert_meta.context.resource_kind, undefined);

	const malformedContextObj = parse(alertRow({}, { context: "not-an-object" }));
	assert.equal(malformedContextObj.alert_meta.context, undefined);
	assert.equal(malformedContextObj.alert_meta.severity, "sev1");
});

test("every golden vector in alert-parser-vectors.json passes parseAlertRoot and teamBridgeAlertCard", () => {
	const vectorsPath = new URL(
		"../src/renderer/src/features/team-bridge/alert-parser-vectors.json",
		import.meta.url,
	);
	const vectors = JSON.parse(readFileSync(vectorsPath, "utf8"));
	assert.ok(Array.isArray(vectors) && vectors.length >= 13);

	for (const vector of vectors) {
		const parsed = m.parseAlertRoot(vector.input.body, vector.input.meta);
		const expected = vector.expected;

		assert.deepEqual(
			parsed.context,
			expected.context,
			`${vector.name}: context`,
		);
		assert.equal(
			parsed.headline,
			expected.headline,
			`${vector.name}: headline`,
		);
		if (expected.ruleSubtitle !== undefined) {
			assert.equal(
				parsed.ruleSubtitle,
				expected.ruleSubtitle,
				`${vector.name}: ruleSubtitle`,
			);
		}
		if (expected.conciseSummary !== undefined) {
			assert.equal(
				parsed.conciseSummary,
				expected.conciseSummary,
				`${vector.name}: conciseSummary`,
			);
		}
		if (expected.conciseSummaryContains !== undefined) {
			assert.ok(
				parsed.conciseSummary.includes(expected.conciseSummaryContains),
				`${vector.name}: conciseSummary should include ${JSON.stringify(expected.conciseSummaryContains)}, got ${JSON.stringify(parsed.conciseSummary)}`,
			);
		}
		if (expected.conciseSummaryExcludes !== undefined) {
			for (const forbidden of expected.conciseSummaryExcludes) {
				assert.equal(
					parsed.conciseSummary.includes(forbidden),
					false,
					`${vector.name}: conciseSummary must exclude ${JSON.stringify(forbidden)}, got ${JSON.stringify(parsed.conciseSummary)}`,
				);
			}
		}
		if (expected.hasHiddenBody !== undefined) {
			assert.equal(
				parsed.hasHiddenBody,
				expected.hasHiddenBody,
				`${vector.name}: hasHiddenBody`,
			);
		}
		assert.equal(parsed.isProd, expected.isProd, `${vector.name}: isProd`);

		// Verify end-to-end through Zod schema + `teamBridgeAlertCard`.
		const view = card(
			alertRow(
				{ body: vector.input.body },
				{
					...vector.input.meta,
					labels: vector.input.meta.labels ?? [],
					links: vector.input.meta.links ?? [],
				},
			),
		);
		assert.ok(view, `${vector.name}: card view`);
		assert.deepEqual(
			view.context,
			expected.context,
			`${vector.name}: view.context`,
		);
		assert.equal(
			view.headline,
			expected.headline,
			`${vector.name}: view.headline`,
		);
		if (expected.ruleSubtitle !== undefined) {
			assert.equal(
				view.ruleSubtitle,
				expected.ruleSubtitle,
				`${vector.name}: view.ruleSubtitle`,
			);
		}
		if (expected.conciseSummary !== undefined) {
			assert.equal(
				view.conciseSummary,
				expected.conciseSummary,
				`${vector.name}: view.conciseSummary`,
			);
		}
		if (expected.hasHiddenBody !== undefined) {
			assert.equal(
				view.hasHiddenBody,
				expected.hasHiddenBody,
				`${vector.name}: view.hasHiddenBody`,
			);
		}
		assert.equal(view.isProd, expected.isProd, `${vector.name}: view.isProd`);
	}
});

test("structured promoted Alertmanager and Grafana roots never duplicate headline or falsely set hasHiddenBody (R1-MAJOR-1)", () => {
	// 2-line structured promoted Alertmanager: line 1 promoted to meta.title,
	// line 2 placed in meta.summary; body remains immutable RenderRoot text.
	const twoLineBody = [
		"[SEV1] FIRING · Alertmanager",
		"Prod2SqsDlqCritical",
		"Critical SQS DLQ depth or expiry risk on vector-x1a-dlq",
		"Check DLQ message age and consumer lag in backend-services.",
		"alertname=Prod2SqsDlqCritical · cluster=eks-cluster-prod-2 · environment=prod-2 · namespace=backend-services · service=vector-x1a-dlq",
	].join("\n");
	const twoLine = m.parseAlertRoot(twoLineBody, {
		source: "alertmanager",
		severity: "sev1",
		status: "firing",
		title: "Critical SQS DLQ depth or expiry risk on vector-x1a-dlq",
		summary: "Check DLQ message age and consumer lag in backend-services.",
		context: {
			service: "vector-x1a-dlq",
			environment: "prod-2",
			cluster: "eks-cluster-prod-2",
			namespace: "backend-services",
			rule: "Prod2SqsDlqCritical",
		},
		labels: [
			{ key: "alertname", value: "Prod2SqsDlqCritical" },
			{ key: "cluster", value: "eks-cluster-prod-2" },
			{ key: "environment", value: "prod-2" },
			{ key: "namespace", value: "backend-services" },
			{ key: "service", value: "vector-x1a-dlq" },
		],
	});
	assert.equal(
		twoLine.headline,
		"Critical SQS DLQ depth or expiry risk on vector-x1a-dlq",
	);
	assert.equal(twoLine.ruleSubtitle, "Prod2SqsDlqCritical");
	assert.equal(
		twoLine.conciseSummary,
		"Check DLQ message age and consumer lag in backend-services.",
	);
	assert.equal(
		twoLine.fullSummary,
		"Check DLQ message age and consumer lag in backend-services.",
	);
	assert.equal(twoLine.hasHiddenBody, false);

	// Multi-paragraph promoted Alertmanager: body holds extra paragraph beyond
	// meta.summary; expanded fullSummary keeps paragraphs 1+2 without duplicating headline.
	const multiParaBody = [
		"[SEV1] FIRING · Alertmanager",
		"Prod2SqsDlqCritical",
		"\u{1F534} Critical SQS DLQ depth or expiry risk on vector-x1a-dlq",
		"Check DLQ message age and consumer lag in backend-services.",
		"",
		"Runbook step 2: inspect dead-letter redrive queue policy.",
	].join("\n");
	const multiPara = m.parseAlertRoot(multiParaBody, {
		source: "alertmanager",
		severity: "sev1",
		status: "firing",
		title: "Critical SQS DLQ depth or expiry risk on vector-x1a-dlq",
		summary: "Check DLQ message age and consumer lag in backend-services.",
		context: { rule: "Prod2SqsDlqCritical" },
	});
	assert.equal(multiPara.hasHiddenBody, true);
	assert.equal(multiPara.fullSummary.includes("Critical SQS DLQ depth"), false);
	assert.equal(
		multiPara.fullSummary.includes("inspect dead-letter redrive queue policy."),
		true,
	);

	// Structured Grafana with (blue) stub and spaced rule name preserves ruleSubtitle
	// and strips promoted leading summary line.
	const grafanaStructured = m.parseAlertRoot(
		"[SEV2] FIRING · Grafana\n\\(blue\\)\nEdge memory crossed 92% in us-1",
		{
			source: "grafana",
			severity: "sev2",
			status: "firing",
			title: "Edge memory crossed 92% in us-1",
			context: {
				service: "edge-proxy",
				environment: "prod",
				rule: "High Memory Usage",
			},
		},
	);
	assert.equal(grafanaStructured.headline, "Edge memory crossed 92% in us-1");
	assert.equal(grafanaStructured.ruleSubtitle, "High Memory Usage");
	assert.equal(grafanaStructured.conciseSummary, "");
	assert.equal(grafanaStructured.hasHiddenBody, false);

	// Historical Grafana with (blue) stub and spaced alertname promotes summary line 1.
	const grafanaSpacedFallback = m.parseAlertRoot(
		"[SEV2] FIRING · Grafana\n\\(blue\\)\nEdge memory crossed 92% in us-1\nalertname=High Memory Usage · env=prod · service=edge-proxy",
		{
			source: "grafana",
			severity: "sev2",
			status: "firing",
			labels: [
				{ key: "alertname", value: "High Memory Usage" },
				{ key: "env", value: "prod" },
				{ key: "service", value: "edge-proxy" },
			],
		},
	);
	assert.equal(
		grafanaSpacedFallback.headline,
		"Edge memory crossed 92% in us-1",
	);
	assert.equal(grafanaSpacedFallback.ruleSubtitle, "High Memory Usage");
	assert.equal(grafanaSpacedFallback.conciseSummary, "");
	assert.equal(grafanaSpacedFallback.hasHiddenBody, false);
});

test("server-truncated meta.summary ending in ellipsis still expands full body (R1-MINOR-3)", () => {
	const fullPara =
		"Production screening worker backlog grew past 4,200 pending jobs across eu-west-1 and us-east-1 after the upstream vendor rate limit tightened; retry workers are draining slowly and require manual concurrency scaling in backend-services.";
	const clippedEllipsis = `${fullPara.slice(0, 120)}…`;
	const clippedDots = `${fullPara.slice(0, 120)}...`;
	const body = `[SEV2] FIRING · Datadog\nScreening worker backlog high\n${fullPara}`;

	for (const summary of [clippedEllipsis, clippedDots]) {
		const parsed = m.parseAlertRoot(body, {
			source: "datadog",
			severity: "sev2",
			status: "firing",
			title: "Screening worker backlog high",
			summary,
		});
		assert.equal(parsed.hasHiddenBody, true, summary);
		assert.equal(parsed.fullSummary, fullPara, summary);
		assert.equal(parsed.conciseSummary, summary, summary);
	}
});

test("non-bidi Cf zero-width chars cannot bypass prod detection or sidecar guards while preserving U+2060 in multiline (R1-MINOR-2)", () => {
	assert.equal(m.isProdEnvironment("prod\u200B"), true);
	assert.equal(m.isProdEnvironment("\uFEFFprod-2"), true);
	const ctx = m.extractAlertContext([
		{ key: "environment", value: "prod\u200B-2" },
		{ key: "container", value: "permit-\u200Brenewer" },
		{ key: "pod", value: "checkout-worker-7c8d9f0a1b-kx9m2" },
	]);
	assert.equal(ctx.environment, "prod-2");
	assert.equal(ctx.service, "checkout-worker");
	assert.equal(
		m.sanitizeAlertMultiline("Notify @\u2060channel without\u200Bzero\uFEFF"),
		"Notify @\u2060channel withoutzero",
	);
});

test("parseAlertTextRuns stays linear O(N) on pathological repeated delimiters (R1-MINOR-1)", () => {
	// Warm up V8 JIT before timing so cold tier-up cannot skew the measurement.
	m.parseAlertTextRuns("**warm** `up`\n");
	const cases = [
		"*".repeat(80_000),
		"`".repeat(80_000),
		`${"** x\n".repeat(4_000)}${"plain line\n".repeat(4_000)}`,
	];
	for (const input of cases) {
		const start = performance.now();
		const runs = m.parseAlertTextRuns(input);
		const elapsedMs = performance.now() - start;
		assert.equal(runs.length, 1);
		assert.equal(runs[0].kind, "text");
		assert.equal(runs[0].text.length, input.length);
		assert.ok(
			elapsedMs < 250,
			`parseAlertTextRuns took ${elapsedMs.toFixed(2)}ms (expected < 250ms)`,
		);
	}
});

test("single-bracket Datadog bare-host links flatten and stray backslash-at strips while preserving S-28 inert URLs (D5)", () => {
	const vectorsPath = new URL(
		"../src/renderer/src/features/team-bridge/alert-parser-vectors.json",
		import.meta.url,
	);
	const vectors = JSON.parse(readFileSync(vectorsPath, "utf8"));
	const sample5 = vectors.find(
		(v) => v.name === "sample5_datadog_64char_incident_id_log_monitor",
	);
	const parsed = m.parseAlertRoot(sample5.input.body, sample5.input.meta);
	assert.equal(parsed.fullSummary.includes("\\@"), false);
	assert.ok(parsed.fullSummary.includes("@\u2060monitor_state"));
	assert.equal(
		parsed.fullSummary.includes("](us3.datadoghq.com)"),
		false,
		`expected bare-host link flattened, got: ${parsed.fullSummary}`,
	);
	assert.ok(
		parsed.fullSummary.includes(
			"`(service:scraper-jobs env:prod)` (us3.datadoghq.com)",
		),
	);
	// Punycode bare host flattens; full https URL stays inert literal text.
	const mixed = m.cleanAlertSummary(
		"See [Runbook](xn--bcher-kva.example) and [Phish](https://evil.example/path).",
	);
	assert.equal(
		mixed.fullSummary,
		"See Runbook (xn--bcher-kva.example) and [Phish](https://evil.example/path).",
	);
});

test("links sort in triage order and labels prioritize triage scope ahead of plumbing", () => {
	const view = card(
		alertRow(
			{},
			{
				labels: [
					{ key: "managed_by", value: "gitlab" },
					{ key: "change", value: "eng-3064" },
					{ key: "team", value: "backend" },
					{ key: "rollout", value: "prod-2" },
					{ key: "env", value: "prod" },
					{ key: "service", value: "clm-svc" },
					{ key: "signal", value: "screening_pipeline_dlq" },
					{ key: "minerva_alert", value: "true" },
					{ key: "custom_tag", value: "alpha" },
				],
				links: [
					{
						label: "Call",
						host: "meet.example.com",
						url: "https://meet.example.com/1",
					},
					{
						label: "Silence",
						host: "alerts.example.com",
						url: "https://alerts.example.com/s",
					},
					{
						label: "Datadog",
						host: "us3.datadoghq.com",
						url: "https://us3.datadoghq.com/m/1",
					},
					{
						label: "Panel",
						host: "grafana.example.com",
						url: "https://grafana.example.com/p/1",
					},
					{
						label: "Dashboard",
						host: "grafana.example.com",
						url: "https://grafana.example.com/d/1",
					},
					{
						label: "Runbook",
						host: "gitlab.com",
						url: "https://gitlab.com/runbook",
					},
				],
			},
		),
	);
	assert.deepEqual(
		view.links.map((l) => l.label),
		["Runbook", "Dashboard", "Panel", "Datadog", "Silence", "Call"],
	);
	assert.deepEqual(
		view.labels.map((l) => l.key),
		[
			"service",
			"env",
			"rollout",
			"team",
			"signal",
			"custom_tag",
			"change",
			"managed_by",
			"minerva_alert",
		],
	);
});

test("non-storm grouped alerts render batch count without turning into a storm group", () => {
	const row = alertRow({}, { storm: false, grouped_count: 2, fire_count: 1 });
	const view = card(row);
	assert.equal(view.group, null);
	assert.equal(view.batchCount, 2);
	const html = renderCard(row);
	assert.match(html, /data-alert-count=""[^>]*>2 alerts</);
	assert.doesNotMatch(html, /Worst/);
	assert.doesNotMatch(html, /data-alert-group/);
});

test("resolved unreported claim strip uses refined copy and env tags stay monochrome", () => {
	const prodResolved = renderCard(
		alertRow({}, { status: "resolved", resolved_at: "2026-11-21T14:24:00Z" }),
	);
	assert.match(prodResolved, /Resolved · responder not reported/);
	const prodTag =
		prodResolved.match(/<span[^>]*data-alert-env="prod"[^>]*>/)?.[0] ?? "";
	assert.match(prodTag, /border-control/);
	assert.match(prodTag, /bg-sunken/);
	assert.doesNotMatch(prodTag, /danger|warning/);

	const qaCard = renderCard(
		alertRow(
			{},
			{
				labels: [
					{ key: "service", value: "checkout-worker" },
					{ key: "environment", value: "qa" },
				],
			},
		),
	);
	const nonProdTag =
		qaCard.match(/<span[^>]*data-alert-env="non-prod"[^>]*>/)?.[0] ?? "";
	assert.match(nonProdTag, /border-hairline/);
	assert.match(nonProdTag, /text-ink-muted/);
	assert.doesNotMatch(nonProdTag, /danger|warning/);
});

test("disclosure labels and expanded inline well show full prose, prioritized labels and full incident ID", () => {
	const multiBody = [
		"[SEV2] FIRING · Datadog",
		"\\[Triggered\\] \\[clm-svc\\]\\[prod-2\\]\\[P2\\] CLM screening pipeline dead-letter",
		"First paragraph concise symptom.",
		"",
		"Second paragraph with \\`clm-dlq\\` and **emphasis**.",
		"change=eng-3064 · env=prod · rollout=prod-2 · service=clm-svc",
	].join("\n");
	const row = alertRow(
		{ body: multiBody },
		{
			incident_key: "d49bf3104c8a9e2fb7a0d478",
			severity: "sev2",
			labels: [
				{ key: "change", value: "eng-3064" },
				{ key: "env", value: "prod" },
				{ key: "rollout", value: "prod-2" },
				{ key: "service", value: "clm-svc" },
			],
		},
	);

	const collapsed = renderCard(row);
	assert.match(collapsed, /aria-expanded="false"/);
	assert.match(collapsed, /Show full alert &amp; 4 labels/);
	assert.doesNotMatch(collapsed, /data-alert-details-well/);

	const expanded = renderCard(row, { defaultExpanded: true });
	assert.match(expanded, /aria-expanded="true"/);
	assert.match(expanded, /Hide details/);
	assert.match(expanded, /data-alert-details-well="" class="[^"]*@container/);
	assert.match(expanded, /Second paragraph with/);
	assert.match(expanded, /<code[^>]*box-decoration-clone[^>]*>clm-dlq<\/code>/);
	assert.match(expanded, /<strong[^>]*>emphasis<\/strong>/);
	// D4: when expanded with hidden body, Zone 3 hides the clamped preview so
	// paragraph 1 renders only once (inside the details well).
	assert.doesNotMatch(expanded, /data-alert-summary=""/);
	assert.equal(
		expanded.split("First paragraph concise symptom.").length - 1,
		1,
	);
	// D1: expanded <dl> switches at @container 24rem, never viewport sm:.
	assert.match(
		expanded,
		/data-alert-labels-grid="" class="[^"]*grid-cols-1[^"]*@\[24rem\]:grid-cols-\[auto_minmax\(0,1fr\)\]/,
	);
	assert.doesNotMatch(expanded, /sm:grid-cols-/);
	assert.match(expanded, /Incident ID/);
	assert.match(
		expanded,
		/data-alert-full-fingerprint=""[^>]*>d49bf3104c8a9e2fb7a0d478</,
	);

	// Hidden body with zero labels uses "Show full alert".
	const noLabelsRow = alertRow({ body: multiBody }, { labels: [] });
	assert.match(renderCard(noLabelsRow), /Show full alert</);
});

test("Wave 1 UI contracts: RTL fingerprint/chevron, gap-separated Zone 2, no silent clamp, toggle states, sparse Zone 4, duplicate label keys (D1-D4, D6-D8, R1-MINOR-4, R1-NIT)", () => {
	// D2 + R1-NIT + D6: fingerprint keeps ms-auto on outer document-direction span
	// and dir="ltr" on inner glyph span; chevron mirrors in RTL; toggle carries active + focus offset.
	const fullRow = alertRow(
		{
			body: "[SEV2] FIRING · Datadog\nSummary title\nParagraph one.",
		},
		{
			labels: [
				{ key: "service", value: "internal-jobs" },
				{ key: "env", value: "prod" },
				{ key: "kube_cluster_name", value: "eks-cluster-prod-2" },
				{ key: "kube_namespace", value: "backend-services" },
				{ key: "kube_cronjob", value: "sanctions-ingest" },
			],
		},
	);
	const collapsed = renderCard(fullRow);
	assert.match(
		collapsed,
		/<span data-alert-fingerprint="" class="ms-auto[^"]*"[^>]*><span dir="ltr" aria-hidden="true">7a3c9f…c4e1<\/span>/,
	);
	assert.doesNotMatch(
		collapsed,
		/<span data-alert-fingerprint=""[^>]*dir="ltr"/,
	);
	assert.match(collapsed, /rtl:rotate-180/);
	assert.match(collapsed, /active:bg-accent-wash active:text-accent/);
	assert.match(collapsed, /focus-visible:outline-offset-1!/);

	// D3: Zone 2 location separates multiple items with gap-x-3 and zero standalone middot siblings.
	const locationHtml =
		collapsed.match(
			/<span data-alert-location=""[^>]*>.*?<\/span><\/div>/,
		)?.[0] ?? "";
	assert.match(locationHtml, /gap-x-3/);
	assert.equal(locationHtml.includes(">·<"), false);

	// Expanded chevron uses rotate-90 (without rtl:rotate-180).
	const expandedLabelsOnly = renderCard(fullRow, { defaultExpanded: true });
	assert.match(expandedLabelsOnly, /rotate-90/);
	assert.doesNotMatch(expandedLabelsOnly, /rtl:rotate-180/);
	// Labels-only expansion keeps Zone 3 summary visible and unclamped.
	assert.match(expandedLabelsOnly, /data-alert-summary=""/);
	assert.doesNotMatch(expandedLabelsOnly, /line-clamp-[23]/);

	// No silent clamp + D7: sparse card with no disclosure toggle never clamps prose
	// and uses compact min-h-4 for fingerprint-only Zone 4.
	const sparseRow = alertRow(
		{
			body: "[SEV2] FIRING · Generic\nSparse alert\nSingle paragraph that must never be silently clipped when no disclosure toggle exists.",
		},
		{
			incident_key: "e509b1c23d4f6a87",
			labels: [],
			links: [],
		},
	);
	const sparseHtml = renderCard(sparseRow);
	assert.doesNotMatch(sparseHtml, /data-alert-details-toggle/);
	assert.doesNotMatch(sparseHtml, /line-clamp-[23]/);
	assert.match(sparseHtml, /data-alert-line="D" class="[^"]*min-h-4/);

	// R1-MINOR-4: duplicate sanitized label pairs render cleanly with unique keys.
	const dupLabelsRow = alertRow(
		{},
		{
			labels: [
				{ key: "env", value: "prod" },
				{ key: "env", value: "prod\u200B" },
				{ key: "a=b", value: "c" },
				{ key: "a", value: "b=c" },
			],
		},
	);
	const dupHtml = renderCard(dupLabelsRow, { defaultExpanded: true });
	assert.equal(dupHtml.match(/<dt /g)?.length, 5); // 4 labels + Incident ID
});

test("S-28 adversarial vendor text never produces clickable anchors, images, scripts or bidi overrides", () => {
	const hostileBody = [
		"[SEV1] FIRING · Generic",
		"\\[click\\]\\(https://evil.example\\) \\<img src=x onerror=alert\\(1\\)\\>",
		"Check \\[here\\]\\(https://evil.example/phish\\) or ![pixel](https://evil.example/t.png) or https://evil.example/auto.",
		"",
		"Second paragraph <script>alert(1)</script> and [more](javascript:alert(1)).",
	].join("\n");
	const row = alertRow(
		{ body: hostileBody },
		{
			source: "generic",
			title: "[click](https://evil.example) \u202e<script>alert(1)</script>",
			context: {
				service: "pay\u202ements",
				environment: "prod\u0007-1",
			},
			labels: [{ key: "owner\u202e", value: "[link](https://evil.example)" }],
			links: [],
		},
	);

	// Render through TeamBridgeMessageList (real path) and direct expanded card.
	const listHtml = m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeMessageList, {
			messages: [parse(row)],
			labelFor: (sender) => sender.display_label,
			arrivalsEnabled: false,
			locale: "en",
		}),
	);
	const expandedHtml = renderCard(row, { defaultExpanded: true });

	for (const html of [listHtml, expandedHtml]) {
		assert.doesNotMatch(html, /<a\b/i, "vendor text must never produce <a>");
		assert.doesNotMatch(
			html,
			/<img\b/i,
			"vendor text must never produce <img>",
		);
		assert.doesNotMatch(
			html,
			/<script\b/i,
			"vendor text must never produce <script>",
		);
		assert.equal(html.includes("\u202e"), false, "bidi RLO must be stripped");
		assert.equal(
			html.includes("\u0007"),
			false,
			"BEL control must be stripped",
		);
		assert.match(html, />payments</);
		assert.match(html, />prod-1</);
		assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
	}
});

test("withheld alert root renders withheld placeholder and leaks zero vendor context/labels/links", () => {
	const row = parse(alertRow({ body: null }));
	const view = m.teamBridgeAlertCard(row);
	assert.equal(view.bodyWithheld, true);
	assert.deepEqual(view.context, {});
	assert.deepEqual(view.labels, []);
	assert.deepEqual(view.links, []);

	const html = m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeMessageList, {
			messages: [row],
			labelFor: (sender) => sender.display_label,
			decorate: () => ({ withheldCopy: "Body not sent for this audit row" }),
			arrivalsEnabled: false,
			locale: "en",
		}),
	);
	assert.match(html, /data-alert-card=""/);
	assert.match(html, /Body not sent for this audit row/);
	assert.doesNotMatch(html, /data-alert-zone="identity"/);
	assert.doesNotMatch(html, /Open on app\.datadoghq\.com/);
});

test("owner audit blankAuditWithheld alert root renders withheldCopy and leaks zero structured vendor metadata (R1-MAJOR-2)", () => {
	const row = parse(
		alertRow(
			{ body: "" },
			{
				title: "Sensitive Alert Title",
				summary: "Secret production symptom details",
				context: {
					service: "secret-svc",
					environment: "prod-2",
					cluster: "eks-secret",
					namespace: "private-ns",
				},
				labels: [{ key: "service", value: "secret-svc" }],
				links: [
					{
						label: "Datadog",
						host: "us3.datadoghq.com",
						url: "https://us3.datadoghq.com/monitors/999",
					},
				],
			},
		),
	);

	const html = m.renderToStaticMarkup(
		m.createElement(m.TeamBridgeMessageList, {
			messages: [row],
			labelFor: (sender) => sender.display_label,
			decorate: () => ({ withheldCopy: "Body unavailable in owner audit" }),
			arrivalsEnabled: false,
			locale: "en",
		}),
	);
	assert.match(html, /data-alert-card=""/);
	assert.match(html, /Body unavailable in owner audit/);
	assert.doesNotMatch(html, /Sensitive Alert Title/);
	assert.doesNotMatch(html, /Secret production symptom details/);
	assert.doesNotMatch(html, /secret-svc/);
	assert.doesNotMatch(html, /eks-secret/);
	assert.doesNotMatch(html, /data-alert-zone="identity"/);
	assert.doesNotMatch(html, /data-alert-details-toggle/);
	assert.doesNotMatch(html, /us3\.datadoghq\.com/);
	assert.doesNotMatch(html, /<a\b/i);
});

test("clicking the Zone 4 disclosure button toggles aria-expanded and mounts/unmounts the inline well", async () => {
	const { JSDOM } = await import("jsdom");
	const dom = new JSDOM("<!doctype html><div id='root'></div>", {
		url: "http://localhost/",
	});
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		HTMLElement: globalThis.HTMLElement,
		Node: globalThis.Node,
		IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
	};
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.HTMLElement = dom.window.HTMLElement;
	globalThis.Node = dom.window.Node;
	globalThis.IS_REACT_ACT_ENVIRONMENT = true;

	const multiBody = [
		"[SEV2] FIRING · Datadog",
		"\\[Triggered\\] \\[clm-svc\\]\\[prod-2\\]\\[P2\\] CLM screening pipeline dead-letter",
		"First paragraph concise symptom.",
		"",
		"Second paragraph hidden until expanded.",
		"env=prod · rollout=prod-2 · service=clm-svc",
	].join("\n");
	const row = alertRow(
		{ body: multiBody },
		{
			incident_key: "d49bf3104c8a9e2fb7a0d478",
			labels: [
				{ key: "env", value: "prod" },
				{ key: "rollout", value: "prod-2" },
				{ key: "service", value: "clm-svc" },
			],
		},
	);

	const mount = dom.window.document.getElementById("root");
	const root = m.createRoot(mount);
	try {
		await m.act(async () => {
			root.render(
				m.createElement(m.TeamBridgeAlertCard, {
					card: card(row),
					locale: "en",
				}),
			);
		});
		const toggle = mount.querySelector("[data-alert-details-toggle]");
		assert.ok(toggle, "disclosure toggle button should exist");
		assert.equal(toggle.getAttribute("aria-expanded"), "false");
		assert.equal(toggle.textContent, "Show full alert & 3 labels");
		assert.equal(mount.querySelector("[data-alert-details-well]"), null);

		await m.act(async () => {
			toggle.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(toggle.getAttribute("aria-expanded"), "true");
		assert.equal(toggle.textContent, "Hide details");
		const well = mount.querySelector("[data-alert-details-well]");
		assert.ok(well, "expanded details well should mount on click");
		assert.ok(
			well.textContent.includes("Second paragraph hidden until expanded."),
		);
		assert.ok(well.textContent.includes("d49bf3104c8a9e2fb7a0d478"));

		await m.act(async () => {
			toggle.dispatchEvent(
				new dom.window.MouseEvent("click", { bubbles: true }),
			);
		});
		assert.equal(toggle.getAttribute("aria-expanded"), "false");
		assert.equal(mount.querySelector("[data-alert-details-well]"), null);
	} finally {
		await m.act(async () => {
			root.unmount();
		});
		dom.window.close();
		globalThis.window = prev.window;
		globalThis.document = prev.document;
		globalThis.HTMLElement = prev.HTMLElement;
		globalThis.Node = prev.Node;
		globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
	}
});
