import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
	stdin: {
		contents: `
			export { resolveModelProviderLogin, resolveMcpPluginLogin } from "./src/renderer/src/features/chat/canonical/inline-provider-login-model";
			export { providerLoginIntentInput, stageProviderLoginIntent, consumeCurrentProviderLoginIntent, useProviderLoginIntentStore } from "./src/renderer/src/features/chat/canonical/inline-provider-login-intent";
		`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "cjs",
	platform: "node",
	packages: "external",
	write: false,
	jsx: "automatic",
	tsconfig: "tsconfig.web.json",
	alias: {
		"@shared": `${process.cwd()}/src/renderer/src/shared`,
		"@features": `${process.cwd()}/src/renderer/src/features`,
		"@assets": `${process.cwd()}/src/renderer/src/assets`,
	},
	loader: { ".css": "empty", ".png": "dataurl", ".svg": "text" },
	define: { "import.meta.env": "{}" },
	logLevel: "silent",
});
const loaded = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(
	require,
	loaded,
	loaded.exports,
);
const m = loaded.exports;

const provider = (overrides = {}) => ({
	id: "synthetic-provider",
	storage_id: "synthetic-storage",
	name: "Synthetic (Browser)",
	brand: "Synthetic",
	state: "needs_login",
	local: false,
	credential_optional: false,
	has_credential: false,
	configured: false,
	auth_methods: [
		{
			id: "synthetic-method",
			method_id: "synthetic-browser",
			kind: "browser",
			label: "Browser",
			requires_secret_input: false,
			paste_fallback: false,
		},
	],
	...overrides,
});

const plugin = (overrides = {}) => ({
	id: "notion",
	name: "Notion",
	kind: "mcp",
	description: "Wire prose is not trusted presentation",
	installed: true,
	enabled: true,
	server_name: "notion-main",
	setup_action: "oauth",
	docs_url: null,
	...overrides,
});

const integration = (overrides = {}) => ({
	id: "notion-main",
	name: "notion-main",
	scope: "global",
	project_cwd: null,
	source: {
		kind: "local-operator",
		path: "/synthetic/mcp.json",
		editable: true,
		owned_scope: "global",
	},
	transport: "remote_url",
	endpoint: {
		command: null,
		url: "https://mcp.notion.com/mcp",
		endpoint_redacted: false,
	},
	status: "connected",
	status_reason: null,
	status_observed_at: null,
	status_basis: "probe",
	auth: { kind: "oauth", signed_in: true, secret_refs: [] },
	tool_count: null,
	tool_count_basis: null,
	actions: ["test", "reauth", "sign_out", "remove"],
	credential_state: "synced",
	credential_reason: "",
	...overrides,
});

const disconnectedIntegration = () =>
	integration({
		status: "needs_sign_in",
		status_basis: "stored",
		auth: { kind: "oauth", signed_in: false, secret_refs: [] },
		actions: ["test", "sign_in", "remove"],
		credential_state: "needs_operator_login",
	});

test("model provider states come from redacted authoritative rows, never configured alone", () => {
	const disconnected = m.resolveModelProviderLogin(
		"synthetic-provider",
		[provider()],
		"working",
	);
	assert.equal(disconnected.status, "disconnected");
	assert.equal(disconnected.action.kind, "sign_in");
	assert.equal(disconnected.action.methodId, "synthetic-browser");

	const stale = m.resolveModelProviderLogin(
		"synthetic-provider",
		[provider({ has_credential: true, configured: true })],
		"working",
	);
	assert.equal(stale.status, "stale");
	assert.equal(stale.action.kind, "sign_in");

	const connected = m.resolveModelProviderLogin(
		"synthetic-provider",
		[provider({ state: "logged_in", has_credential: true })],
		"working",
	);
	assert.equal(connected.status, "connected");
	assert.equal(connected.action, null);

	const contradictory = m.resolveModelProviderLogin(
		"synthetic-provider",
		[provider({ state: "logged_in", has_credential: false })],
		"working",
	);
	assert.equal(contradictory.status, "unknown");
	assert.equal(contradictory.action.kind, "settings");

	const required = m.resolveModelProviderLogin(
		"synthetic-provider",
		[
			provider({
				state: "logged_in",
				has_credential: true,
				sign_in_required: true,
			}),
		],
		"working",
	);
	assert.equal(required.status, "stale");

	for (const resolution of [
		m.resolveModelProviderLogin("missing", [provider()], "working"),
		m.resolveModelProviderLogin(
			"synthetic-provider",
			[provider({ state: undefined, configured: true })],
			"working",
		),
	]) {
		assert.equal(resolution.fallback, true);
		assert.equal(resolution.action.kind, "settings");
	}
	const future = m.resolveModelProviderLogin(
		"synthetic-provider",
		[provider({ state: "future_state" })],
		"working",
	);
	assert.equal(future.status, "unknown");
	assert.equal(future.action.kind, "settings");
	assert.equal(
		m.resolveModelProviderLogin("synthetic-provider", [provider()], null)
			.status,
		"unknown",
	);
});

test("MCP resolution requires curated identity and derives all four credential states", () => {
	const connected = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[integration()],
	);
	assert.equal(connected.status, "connected");
	assert.equal(
		connected.action,
		null,
		"connected cards offer no sign-out or reauth",
	);

	const stale = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[integration({ credential_state: "expired" })],
	);
	assert.equal(stale.status, "stale");
	assert.equal(stale.action.kind, "reauth");

	const disconnected = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[disconnectedIntegration()],
	);
	assert.equal(disconnected.status, "disconnected");
	assert.equal(disconnected.action.kind, "login");
	assert.equal(disconnected.action.serverName, "notion-main");

	const unknown = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[integration({ credential_state: "future_credential_state" })],
	);
	assert.equal(unknown.status, "unknown");
	assert.equal(unknown.action.kind, "settings");

	const revoked = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[integration({ credential_state: "revoked" })],
	);
	assert.equal(revoked.status, "stale");
	assert.equal(revoked.action.kind, "settings");
});

test("MCP grouping, incomplete rows, unknown ids, and running grants fail closed", () => {
	const wrongIdentity = m.resolveMcpPluginLogin(
		"notion",
		[plugin({ server_name: "another-account" })],
		[integration()],
	);
	assert.equal(wrongIdentity.fallback, true);

	const missingState = integration();
	delete missingState.credential_state;
	assert.equal(
		m.resolveMcpPluginLogin("notion", [plugin()], [missingState]).fallback,
		true,
	);
	assert.equal(
		m.resolveMcpPluginLogin("unknown", [plugin()], [integration()]).fallback,
		true,
	);

	const endpointOnly = m.resolveMcpPluginLogin(
		"notion",
		[plugin({ installed: false, server_name: null })],
		[integration()],
	);
	assert.equal(
		endpointOnly.fallback,
		true,
		"endpoint grouping is not credential identity",
	);
	assert.notEqual(endpointOnly.action?.kind, "install");

	const running = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[disconnectedIntegration()],
		[
			{
				id: "synthetic-operation",
				name: "notion-main",
				action: "login",
				status: "running",
				created_at: 1,
				credential_removed: false,
			},
		],
	);
	assert.equal(running.status, "unknown");
	assert.equal(running.action.kind, "settings");
	assert.notEqual(running.action.kind, "login");
});

test("explicit first install is allowed only for an unused curated OAuth shelf row", () => {
	const resolution = m.resolveMcpPluginLogin(
		"notion",
		[plugin({ installed: false, server_name: null })],
		[],
	);
	assert.equal(resolution.fallback, false);
	assert.equal(resolution.status, "disconnected");
	assert.equal(resolution.action.kind, "install");
	assert.equal(m.providerLoginIntentInput(resolution).action, "install");

	const token = m.resolveMcpPluginLogin(
		"notion",
		[plugin({ installed: false, server_name: null, setup_action: "token" })],
		[],
	);
	assert.equal(token.fallback, true);
});

test("click intents re-resolve exact rows and are consume-once across double consumers and replay", () => {
	m.useProviderLoginIntentStore.getState().clear();
	const initial = m.resolveModelProviderLogin(
		"synthetic-provider",
		[provider()],
		"working",
	);
	const input = m.providerLoginIntentInput(initial);
	const first = m.stageProviderLoginIntent(input);
	const duplicate = m.stageProviderLoginIntent(input);
	assert.equal(first.created, true);
	assert.equal(duplicate.created, false);
	assert.equal(duplicate.intent.nonce, first.intent.nonce);

	let authCalls = 0;
	const consume = (resolution) => {
		if (m.consumeCurrentProviderLoginIntent(first.intent, resolution)) {
			authCalls += 1;
		}
	};
	consume(initial);
	consume(initial);
	assert.equal(
		authCalls,
		1,
		"a second controller or double click cannot restart auth",
	);
	// Render, history replay, and remount resolve presentation but never consume an intent.
	m.resolveModelProviderLogin("synthetic-provider", [provider()], "working");
	m.resolveModelProviderLogin("synthetic-provider", [provider()], "working");
	assert.equal(authCalls, 1);

	m.useProviderLoginIntentStore.getState().clear();
	const staleClick = m.stageProviderLoginIntent(input).intent;
	const changedMethod = provider({
		auth_methods: [
			{
				...provider().auth_methods[0],
				method_id: "replacement-browser",
			},
		],
	});
	const current = m.resolveModelProviderLogin(
		"synthetic-provider",
		[changedMethod],
		"working",
	);
	assert.equal(
		m.consumeCurrentProviderLoginIntent(staleClick, current),
		null,
		"the click-time row and method must match the rendered intent",
	);
	assert.equal(m.useProviderLoginIntentStore.getState().current, null);
});

test("MCP intent boundaries exclude connected, settings-only, and duplicate operations", () => {
	m.useProviderLoginIntentStore.getState().clear();
	const connected = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[integration()],
	);
	assert.equal(m.providerLoginIntentInput(connected), null);

	const stale = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[integration({ credential_state: "expired" })],
	);
	const input = m.providerLoginIntentInput(stale);
	assert.equal(input.action, "reauth");
	const intent = m.stageProviderLoginIntent(input).intent;
	let confirmedReauthCalls = 0;
	const consume = () => {
		const current = m.consumeCurrentProviderLoginIntent(intent, stale);
		// The real controller opens its confirmation phase here, not a grant request.
		if (current?.action === "reauth") confirmedReauthCalls += 1;
	};
	consume();
	consume();
	assert.equal(confirmedReauthCalls, 1);
});
