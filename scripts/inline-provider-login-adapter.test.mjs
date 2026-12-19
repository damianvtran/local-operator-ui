import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
	stdin: {
		contents: `
			export { resolveModelProviderLogin, resolveMcpPluginLogin, providerLoginPluginArtwork } from "./src/renderer/src/features/chat/canonical/inline-provider-login-model";
			export { providerLoginIntentInput, stageProviderLoginIntent, consumeCurrentProviderLoginIntent, useProviderLoginIntentStore } from "./src/renderer/src/features/chat/canonical/inline-provider-login-intent";
			export { openSettings, showSettingsPanel, closeSettingsDialog, useSettingsDialogStore } from "./src/renderer/src/features/settings/settings-dialog-store";
			export { pluginArtwork } from "./src/renderer/src/assets/plugin-logos";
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
	assert.equal(
		disconnected.action.startId,
		"synthetic-method",
		"auth.start takes method.id, distinct from chooser method_id (m3)",
	);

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

	// An older Desktop row never carried the field at all. Build the row WITHOUT
	// the key (absent, not an undefined value) so the resolver is asked to fail
	// closed on exactly that shape, and without a `delete` on a live object.
	const { credential_state: _omitted, ...missingState } = integration();
	assert.equal(
		Object.hasOwn(missingState, "credential_state"),
		false,
		"the older-row fixture must lack the property entirely",
	);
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

test("pending deduplication permits retry after consume, rejection, and cancellation", () => {
	m.useProviderLoginIntentStore.getState().clear();
	const row = provider({ id: "synthetic-provider" });
	const resolution = m.resolveModelProviderLogin(
		"synthetic-provider",
		[row],
		"working",
	);
	const input = m.providerLoginIntentInput(resolution);
	const first = m.stageProviderLoginIntent(input);
	const duplicate = m.stageProviderLoginIntent(input);
	assert.equal(duplicate.created, false);
	assert.equal(duplicate.intent.nonce, first.intent.nonce);
	assert.ok(m.consumeCurrentProviderLoginIntent(first.intent, resolution));

	const afterConsume = m.stageProviderLoginIntent(input);
	assert.equal(afterConsume.created, true);
	assert.notEqual(afterConsume.intent.nonce, first.intent.nonce);
	assert.ok(
		m.consumeCurrentProviderLoginIntent(afterConsume.intent, resolution),
	);

	const rejected = m.stageProviderLoginIntent(input).intent;
	const changed = m.resolveModelProviderLogin(
		"synthetic-provider",
		[
			provider({
				id: "synthetic-provider",
				auth_methods: [
					{ ...row.auth_methods[0], method_id: "replacement-browser" },
				],
			}),
		],
		"working",
	);
	assert.equal(m.consumeCurrentProviderLoginIntent(rejected, changed), null);
	const afterReject = m.stageProviderLoginIntent(input);
	assert.equal(afterReject.created, true);
	assert.ok(
		m.consumeCurrentProviderLoginIntent(afterReject.intent, resolution),
	);

	const cancelled = m.stageProviderLoginIntent(input);
	m.useProviderLoginIntentStore.getState().clear();
	const afterCancel = m.stageProviderLoginIntent(input);
	assert.equal(afterCancel.created, true);
	assert.notEqual(afterCancel.intent.nonce, cancelled.intent.nonce);
	assert.ok(
		m.consumeCurrentProviderLoginIntent(afterCancel.intent, resolution),
	);
});

test("installed-needs-sign-in failure allows a fresh grant retry", () => {
	m.useProviderLoginIntentStore.getState().clear();
	const installing = m.resolveMcpPluginLogin(
		"notion",
		[plugin({ installed: false, server_name: null })],
		[],
	);
	const installInput = m.providerLoginIntentInput(installing);
	const first = m.stageProviderLoginIntent(installInput);
	const duplicate = m.stageProviderLoginIntent(installInput);
	assert.equal(duplicate.created, false);
	assert.equal(duplicate.intent.nonce, first.intent.nonce);
	assert.equal(
		m.consumeCurrentProviderLoginIntent(first.intent, installing)?.action,
		"install",
	);

	const failedOperation = {
		id: "failed-grant",
		name: "notion-main",
		action: "login",
		status: "failed",
		created_at: 2,
		credential_removed: false,
	};
	const failed = m.resolveMcpPluginLogin(
		"notion",
		[plugin()],
		[disconnectedIntegration()],
		[failedOperation],
	);
	const loginInput = m.providerLoginIntentInput(failed);
	assert.equal(loginInput.action, "login");
	const retry = m.stageProviderLoginIntent(loginInput);
	assert.equal(retry.created, true);
	assert.equal(
		m.consumeCurrentProviderLoginIntent(retry.intent, failed)?.action,
		"login",
	);
	const afterFailure = m.stageProviderLoginIntent(loginInput);
	assert.equal(afterFailure.created, true);
	assert.notEqual(afterFailure.intent.nonce, retry.intent.nonce);
	assert.equal(
		m.consumeCurrentProviderLoginIntent(afterFailure.intent, failed)?.action,
		"login",
	);
});

test("dedicated dark artwork and shared-light fallback stay distinct, including Notion", () => {
	const airtableDark = m.pluginArtwork("airtable", "dark");
	assert.deepEqual(m.providerLoginPluginArtwork("airtable", "dark"), {
		kind: "image",
		src: airtableDark,
	});
	assert.deepEqual(m.providerLoginPluginArtwork("airtable", "light"), {
		kind: "image",
		src: m.pluginArtwork("airtable", "light"),
	});

	const amplitudeLight = m.pluginArtwork("amplitude", "light");
	assert.equal(m.pluginArtwork("amplitude", "dark"), amplitudeLight);
	assert.deepEqual(m.providerLoginPluginArtwork("amplitude", "dark"), {
		kind: "monogram",
	});
	assert.deepEqual(m.providerLoginPluginArtwork("amplitude", "light"), {
		kind: "image",
		src: amplitudeLight,
	});

	const notionLight = m.pluginArtwork("notion", "light");
	assert.equal(
		m.pluginArtwork("notion", "dark"),
		notionLight,
		"existing callers keep the shared-light fallback",
	);
	assert.deepEqual(m.providerLoginPluginArtwork("notion", "dark"), {
		kind: "monogram",
	});
	assert.deepEqual(m.providerLoginPluginArtwork("notion", "light"), {
		kind: "image",
		src: notionLight,
	});
	assert.deepEqual(m.providerLoginPluginArtwork("missing", "dark"), {
		kind: "unavailable",
	});
});

test("B1: closing, switching, or reopening Settings synchronously clears any staged provider-login intent", () => {
	m.useProviderLoginIntentStore.getState().clear();
	const resolution = m.resolveModelProviderLogin(
		"synthetic-provider",
		[provider()],
		"working",
	);
	const input = m.providerLoginIntentInput(resolution);

	m.openSettings({ panel: "models" });
	m.stageProviderLoginIntent(input);
	assert.ok(m.useProviderLoginIntentStore.getState().current);
	m.closeSettingsDialog();
	assert.equal(
		m.useProviderLoginIntentStore.getState().current,
		null,
		"closing Settings must leave zero ghost intent even if SettingsPage unmounts",
	);

	m.openSettings({ panel: "models" });
	m.stageProviderLoginIntent(input);
	m.showSettingsPanel("appearance");
	assert.equal(
		m.useProviderLoginIntentStore.getState().current,
		null,
		"switching Settings panel must clear any pending intent",
	);

	m.stageProviderLoginIntent(input);
	m.openSettings({ panel: "models" });
	assert.equal(
		m.useProviderLoginIntentStore.getState().current,
		null,
		"a plain Settings reopen must clear any stale intent",
	);
});

test("m3: method.id is validated, pinned in identity, and exposed separately from method_id", () => {
	m.useProviderLoginIntentStore.getState().clear();
	const blankId = provider({
		auth_methods: [{ ...provider().auth_methods[0], id: "   " }],
	});
	assert.equal(
		m.resolveModelProviderLogin("synthetic-provider", [blankId], "working")
			.fallback,
		true,
		"blank method.id must fail closed to fallback",
	);

	const initial = m.resolveModelProviderLogin(
		"synthetic-provider",
		[provider()],
		"working",
	);
	const staged = m.stageProviderLoginIntent(
		m.providerLoginIntentInput(initial),
	).intent;
	const changedStartId = m.resolveModelProviderLogin(
		"synthetic-provider",
		[
			provider({
				auth_methods: [
					{ ...provider().auth_methods[0], id: "different-auth-id" },
				],
			}),
		],
		"working",
	);
	assert.notEqual(changedStartId.identity, initial.identity);
	assert.equal(
		m.consumeCurrentProviderLoginIntent(staged, changedStartId),
		null,
		"a changed method.id must reject the staged intent",
	);
});

test("m4: uninstalled MCP plugin downgrades install to settings when catalog route is unavailable", () => {
	const onSessionRoute = m.resolveMcpPluginLogin(
		"notion",
		[plugin({ installed: false, server_name: null })],
		[],
		[],
		undefined,
		{ catalogAvailable: false },
	);
	assert.equal(onSessionRoute.fallback, false);
	assert.equal(onSessionRoute.status, "disconnected");
	assert.equal(onSessionRoute.action?.kind, "settings");
	assert.equal(m.providerLoginIntentInput(onSessionRoute), null);
});
