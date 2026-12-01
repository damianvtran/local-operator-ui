import assert from "node:assert/strict";
import Module from "node:module";
import { test } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

/* Execute the shipping contract, grouping and renderer for hosted-MCP
 * attribution (`via_mcp_client`, `via_mcp_client_kind`, `via_mcp_agent_label`).
 * Synthetic history only: zero live transport or host identity is exercised. */
const bundle = await build({
	stdin: {
		contents: `
			export { teamBridgeMessageSchema } from './src/shared/team-bridge-contract';
			export {
				threadItems,
				teamBridgeViaMcpAttribution,
				teamBridgeViaMcpRunKey,
			} from './src/renderer/src/features/team-bridge/team-bridge-model';
			export { TeamBridgeMessageList } from './src/renderer/src/features/team-bridge/team-bridge-message-list';
			export { setLocale } from './src/i18n/locale';
			export { QueryClient, QueryClientProvider } from '@tanstack/react-query';
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	packages: "external",
	external: ["react", "react-dom", "react-dom/server"],
	tsconfig: "tsconfig.app.json",
	loader: { ".css": "empty" },
	write: false,
});
const compiled = new Module(
	`${process.cwd()}/scripts/team-bridge-via-mcp-runtime.cjs`,
);
compiled.filename = compiled.id;
compiled.paths = Module._nodeModulePaths(process.cwd());
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const m = compiled.exports;
const h = React.createElement;
m.setLocale("en");

const BASE_TIME = Date.parse("2026-12-01T18:00:00Z");
const makeMessage = (patch = {}) => ({
	id: "bcmsg_1",
	conversation_id: "bcv_qa",
	seq: 1,
	sender: {
		account_id: "acct_damian",
		kind: "human",
		display_label: "Damian Tran",
	},
	body: "Running QA check",
	origin: "human",
	created_at: new Date(BASE_TIME).toISOString(),
	...patch,
});

const renderList = (messages) => {
	const qc = new m.QueryClient();
	const html = renderToStaticMarkup(
		h(
			m.QueryClientProvider,
			{ client: qc },
			h(m.TeamBridgeMessageList, {
				messages,
				labelFor: (sender) => sender.display_label,
				locale: "en",
			}),
		),
	);
	return new JSDOM(html).window.document;
};

test("schema parses valid via_mcp fields and fails soft on malformed values without dropping the message", () => {
	const parsed = m.teamBridgeMessageSchema.parse(
		makeMessage({
			via_mcp_client: "  antigravity.google  ",
			via_mcp_client_kind: "metadata_document",
			via_mcp_agent_label: "  manager  ",
		}),
	);
	assert.equal(parsed.via_mcp_client, "antigravity.google");
	assert.equal(parsed.via_mcp_client_kind, "metadata_document");
	assert.equal(parsed.via_mcp_agent_label, "manager");

	const malformed = m.teamBridgeMessageSchema.parse(
		makeMessage({
			via_mcp_client: "bad\u202eclient",
			via_mcp_client_kind: 1234,
			via_mcp_agent_label: "bad\nrole",
		}),
	);
	assert.equal(malformed.body, "Running QA check");
	assert.equal(malformed.via_mcp_client, undefined);
	assert.equal(malformed.via_mcp_client_kind, undefined);
	assert.equal(malformed.via_mcp_agent_label, undefined);
});

test("teamBridgeViaMcpAttribution maps verified CIMD hosts cleanly and fails closed for DCR", () => {
	assert.equal(m.teamBridgeViaMcpAttribution(makeMessage()), null);

	assert.deepEqual(
		m.teamBridgeViaMcpAttribution(
			makeMessage({
				via_mcp_client: "antigravity.google",
				via_mcp_client_kind: "metadata_document",
			}),
		),
		{
			kind: "verified",
			clientKind: "metadata_document",
			client: "Antigravity",
			verifiedHost: "antigravity.google",
			agentLabel: null,
		},
	);

	assert.deepEqual(
		m.teamBridgeViaMcpAttribution(
			makeMessage({
				via_mcp_client: "antigravity.google",
				via_mcp_client_kind: "metadata_document",
				via_mcp_agent_label: "manager",
			}),
		),
		{
			kind: "verified",
			clientKind: "metadata_document",
			client: "Antigravity",
			verifiedHost: "antigravity.google",
			agentLabel: "manager",
		},
	);

	assert.deepEqual(
		m.teamBridgeViaMcpAttribution(
			makeMessage({
				via_mcp_client: "assistant.example.com",
				via_mcp_client_kind: "metadata_document",
			}),
		),
		{
			kind: "verified",
			clientKind: "metadata_document",
			client: "assistant.example.com",
			verifiedHost: null,
			agentLabel: null,
		},
	);

	// Prototype-chain keys like "constructor" must never resolve to Object.prototype.
	assert.deepEqual(
		m.teamBridgeViaMcpAttribution(
			makeMessage({
				via_mcp_client: "constructor",
				via_mcp_client_kind: "metadata_document",
			}),
		),
		{
			kind: "verified",
			clientKind: "metadata_document",
			client: "constructor",
			verifiedHost: null,
			agentLabel: null,
		},
	);

	assert.deepEqual(
		m.teamBridgeViaMcpAttribution(
			makeMessage({
				via_mcp_client: "Claude Desktop",
				via_mcp_client_kind: "registered",
				via_mcp_agent_label: "reviewer",
			}),
		),
		{
			kind: "verified",
			clientKind: "registered",
			client: "Claude Desktop",
			verifiedHost: null,
			agentLabel: "reviewer",
		},
	);

	// Unverified dynamic registration NEVER exposes self-declared client name or agent role.
	assert.deepEqual(
		m.teamBridgeViaMcpAttribution(
			makeMessage({
				via_mcp_client: "Official Admin",
				via_mcp_client_kind: "dynamic_registration",
				via_mcp_agent_label: "Chief of Staff",
			}),
		),
		{
			kind: "unverified",
			clientKind: "dynamic_registration",
			client: null,
			verifiedHost: null,
			agentLabel: null,
		},
	);
});

test("threadItems breaks runs across direct human vs MCP harness vs distinct MCP agent roles", () => {
	const rows = [
		makeMessage({
			id: "m1",
			seq: 1,
			created_at: new Date(BASE_TIME).toISOString(),
		}),
		makeMessage({
			id: "m2",
			seq: 2,
			created_at: new Date(BASE_TIME + 10_000).toISOString(),
			via_mcp_client: "antigravity.google",
			via_mcp_client_kind: "metadata_document",
			via_mcp_agent_label: "manager",
		}),
		makeMessage({
			id: "m3",
			seq: 3,
			created_at: new Date(BASE_TIME + 20_000).toISOString(),
			via_mcp_client: "antigravity.google",
			via_mcp_client_kind: "metadata_document",
			via_mcp_agent_label: "manager",
		}),
		makeMessage({
			id: "m4",
			seq: 4,
			created_at: new Date(BASE_TIME + 30_000).toISOString(),
			via_mcp_client: "antigravity.google",
			via_mcp_client_kind: "metadata_document",
			via_mcp_agent_label: "reviewer",
		}),
	];

	const items = m
		.threadItems(rows, new Date(BASE_TIME + 60_000))
		.filter((item) => item.type === "message");
	assert.deepEqual(
		items.map((item) => [item.message.id, item.continuation]),
		[
			["m1", false],
			["m2", false],
			["m3", true],
			["m4", false],
		],
	);
});

test("TeamBridgeMessageList renders subtle via_mcp bylines and tooltips without altering non-MCP rows", () => {
	const doc = renderList([
		makeMessage({
			id: "m_human",
			seq: 1,
			created_at: new Date(BASE_TIME).toISOString(),
			body: "Direct human post",
		}),
		makeMessage({
			id: "m_cos",
			seq: 2,
			origin: "agent",
			sender: {
				account_id: "acct_damian",
				kind: "agent",
				display_label: "Aida (Damian Tran)",
			},
			created_at: new Date(BASE_TIME + 10_000).toISOString(),
			body: "Chief of Staff reply",
		}),
		makeMessage({
			id: "m_ag",
			seq: 3,
			created_at: new Date(BASE_TIME + 20_000).toISOString(),
			via_mcp_client: "antigravity.google",
			via_mcp_client_kind: "metadata_document",
			body: "Posted via Antigravity",
		}),
		makeMessage({
			id: "m_ag_role",
			seq: 4,
			created_at: new Date(BASE_TIME + 30_000).toISOString(),
			via_mcp_client: "antigravity.google",
			via_mcp_client_kind: "metadata_document",
			via_mcp_agent_label: "manager",
			body: "Posted via Antigravity manager",
		}),
		makeMessage({
			id: "m_dcr",
			seq: 5,
			created_at: new Date(BASE_TIME + 40_000).toISOString(),
			via_mcp_client: "Spoofed Admin",
			via_mcp_client_kind: "dynamic_registration",
			via_mcp_agent_label: "Chief of Staff",
			body: "Posted via unverified DCR",
		}),
	]);

	const rowOf = (id) => doc.querySelector(`[data-message-id="${id}"]`);

	// Direct human and Chief of Staff rows emit zero via-mcp nodes.
	assert.equal(rowOf("m_human").querySelector("[data-sender-via-mcp]"), null);
	assert.equal(rowOf("m_cos").querySelector("[data-sender-via-mcp]"), null);

	// Verified CIMD Antigravity without role.
	const agVia = rowOf("m_ag").querySelector('[data-sender-via-mcp="verified"]');
	assert.ok(agVia);
	assert.equal(agVia.textContent, "via Antigravity");
	assert.equal(
		agVia.getAttribute("title"),
		"Sent via Antigravity (antigravity.google) over MCP",
	);

	// Verified CIMD Antigravity with role.
	const agRoleVia = rowOf("m_ag_role").querySelector(
		'[data-sender-via-mcp="verified"]',
	);
	assert.ok(agRoleVia);
	assert.equal(agRoleVia.textContent, "via Antigravity · manager");
	assert.equal(
		agRoleVia.getAttribute("title"),
		"Sent via Antigravity (antigravity.google) over MCP · manager",
	);

	// Unverified DCR strips spoofed name and role.
	const dcrVia = rowOf("m_dcr").querySelector(
		'[data-sender-via-mcp="unverified"]',
	);
	assert.ok(dcrVia);
	assert.equal(dcrVia.textContent, "via unverified MCP");
	assert.equal(
		dcrVia.getAttribute("title"),
		"Sent via an unverified MCP assistant",
	);
	assert.equal(rowOf("m_dcr").textContent.includes("Spoofed Admin"), false);
	assert.equal(rowOf("m_dcr").textContent.includes("Chief of Staff"), false);
});
