import {
	dedicatedPluginArtwork,
	hasPluginArtwork,
} from "@assets/plugin-logos";
import {
	canInstallPlugin,
	installedShelfServer,
	pluginDirectory,
} from "@features/plugins/plugins-model";
import {
	type ProviderLoginState,
	primaryMethod,
} from "@features/providers/provider-labels";
import {
	type IntegrationRow,
	type RowMemories,
	integrationStatus,
	primaryAction,
	runningOperationFor,
	visibleIntegrationIdentity,
} from "@features/settings/components/integrations/integration-model";
import type {
	DesktopProvider,
	ProviderMethod,
} from "@shared/api/local-operator/desktop-api";
import type {
	DesktopPlugin,
	McpCatalogOperation,
} from "../../../../../shared/desktop-control-contract";

export type ProviderLoginStatus =
	| "connected"
	| "stale"
	| "disconnected"
	| "unknown";

export type ProviderLoginPluginArtwork =
	| { kind: "image"; src: string }
	| { kind: "monogram" }
	| { kind: "unavailable" };

/** Select dedicated artwork or a neutral monogram, never a black mark on dark. */
export function providerLoginPluginArtwork(
	id: string,
	scheme: "light" | "dark",
): ProviderLoginPluginArtwork {
	if (!hasPluginArtwork(id)) return { kind: "unavailable" };
	const src = dedicatedPluginArtwork(id, scheme);
	return src ? { kind: "image", src } : { kind: "monogram" };
}

export type ModelProviderLoginResolution = {
	kind: "model_provider";
	id: string;
	row: DesktopProvider | null;
	method: ProviderMethod | null;
	status: ProviderLoginStatus;
	/** True means render only the non-auth Settings destination, not a provider card. */
	fallback: boolean;
	identity: string | null;
	action: { kind: "sign_in" | "settings"; methodId: string | null } | null;
};

export type McpPluginLoginResolution = {
	kind: "mcp_plugin";
	id: string;
	plugin: DesktopPlugin | null;
	row: IntegrationRow | null;
	status: ProviderLoginStatus;
	fallback: boolean;
	identity: string | null;
	action: {
		kind: "login" | "reauth" | "install" | "settings";
		serverName: string | null;
	} | null;
	/** Exact owned rows resolved through the curated shelf are grouped there. */
	grouped: boolean;
};

const modelFallback = (id: string): ModelProviderLoginResolution => ({
	kind: "model_provider",
	id,
	row: null,
	method: null,
	status: "unknown",
	fallback: true,
	identity: null,
	action: { kind: "settings", methodId: null },
});

const mcpFallback = (
	id: string,
	plugin: DesktopPlugin | null = null,
): McpPluginLoginResolution => ({
	kind: "mcp_plugin",
	id,
	plugin,
	row: null,
	status: "unknown",
	fallback: true,
	identity: null,
	action: { kind: "settings", serverName: null },
	grouped: false,
});

/** Only redacted census fields participate; grants and configured never do. */
export function modelProviderLoginIdentity(
	row: DesktopProvider,
	method: ProviderMethod | null,
): string {
	return JSON.stringify([
		row.id,
		row.storage_id,
		row.name,
		row.brand ?? null,
		row.state ?? null,
		row.sign_in_required ?? null,
		row.has_credential,
		method?.method_id ?? null,
		method?.kind ?? null,
		row.auth_methods.map((candidate) => [
			candidate.method_id,
			candidate.kind,
		]),
	]);
}

/**
 * Resolve a model-provider target exclusively against the current redacted census.
 * A configured flag without an authoritative state is deliberately insufficient.
 */
export function resolveModelProviderLogin(
	id: string,
	rows: readonly DesktopProvider[],
	signIn: ProviderLoginState | null,
): ModelProviderLoginResolution {
	const row = rows.find((candidate) => candidate?.id === id);
	if (!row) return modelFallback(id);
	if (
		typeof row.name !== "string" ||
		!row.name.trim() ||
		typeof row.local !== "boolean" ||
		typeof row.credential_optional !== "boolean" ||
		typeof row.has_credential !== "boolean" ||
		!Array.isArray(row.auth_methods) ||
		(row.sign_in_required !== undefined &&
			typeof row.sign_in_required !== "boolean")
	) {
		return { ...modelFallback(id), row };
	}
	const method = primaryMethod(row.auth_methods);
	if (
		row.local ||
		row.credential_optional ||
		!method ||
		(method.kind !== "browser" && method.kind !== "device") ||
		typeof method.method_id !== "string" ||
		!method.method_id.trim() ||
		typeof method.label !== "string"
	) {
		return { ...modelFallback(id), row, method };
	}
	if (row.state === undefined && row.sign_in_required === undefined) {
		return { ...modelFallback(id), row, method };
	}

	const identity = modelProviderLoginIdentity(row, method);
	const settings: ModelProviderLoginResolution = {
		kind: "model_provider",
		id,
		row,
		method,
		status: "unknown",
		fallback: false,
		identity,
		action: { kind: "settings", methodId: null },
	};
	if (signIn === null || signIn === "unverified") return settings;

	let status: ProviderLoginStatus;
	if (signIn === "refused") {
		status =
			row.has_credential || row.state === "logged_in" || row.state === "env_key"
				? "stale"
				: "disconnected";
	} else if (row.sign_in_required === true) {
		if (row.state === "logged_in" || row.state === "env_key") {
			status = row.has_credential ? "stale" : "unknown";
		} else if (row.state === "needs_login" || row.state === undefined) {
			status = row.has_credential ? "stale" : "disconnected";
		} else {
			status = "unknown";
		}
	} else {
		switch (row.state) {
			case "logged_in":
			case "env_key":
				status = row.has_credential ? "connected" : "unknown";
				break;
			case "needs_login":
				status = row.has_credential ? "stale" : "disconnected";
				break;
			default:
				status = "unknown";
		}
	}

	if (status === "connected") {
		return {
			kind: "model_provider",
			id,
			row,
			method,
			status,
			fallback: false,
			identity,
			action: null,
		};
	}
	if (status === "unknown") return settings;
	return {
		kind: "model_provider",
		id,
		row,
		method,
		status,
		fallback: false,
		identity,
		action: { kind: "sign_in", methodId: method.method_id },
	};
}

/** Bind intent to the exact owned row, not to an endpoint or a display grouping. */
export function mcpPluginLoginIdentity(row: IntegrationRow): string {
	return JSON.stringify([
		visibleIntegrationIdentity(row),
		row.status,
		row.status_reason,
		row.credential_state ?? null,
		row.credential_reason ?? null,
		row.auth.signed_in,
		[...row.actions].sort(),
	]);
}

const pluginIdentity = (plugin: DesktopPlugin): string =>
	JSON.stringify([
		plugin.id,
		plugin.name,
		plugin.kind,
		plugin.setup_action,
		plugin.installed,
		plugin.enabled,
		plugin.server_name,
	]);

/**
 * Resolve MCP through both the curated endpoint mapping and the shelf's exact
 * owned server name. Either one alone is insufficient proof of credential identity.
 */
export function resolveMcpPluginLogin(
	id: string,
	plugins: readonly DesktopPlugin[],
	rows: readonly IntegrationRow[],
	operations: readonly McpCatalogOperation[] = [],
	memories?: RowMemories,
): McpPluginLoginResolution {
	const plugin = plugins.find(
		(candidate) => candidate?.id === id && candidate?.kind === "mcp",
	);
	if (
		!plugin ||
		plugin.setup_action !== "oauth" ||
		typeof plugin.name !== "string" ||
		!plugin.name.trim() ||
		typeof plugin.installed !== "boolean" ||
		typeof plugin.enabled !== "boolean" ||
		(plugin.server_name !== null && typeof plugin.server_name !== "string")
	) {
		return mcpFallback(id, plugin ?? null);
	}
	// Malformed imported rows are invisible to resolution, never allowed to throw
	// inside grouping or to lend their endpoint/name to the curated credential.
	const candidates = rows.filter(
		(row) =>
			row &&
			typeof row === "object" &&
			typeof row.id === "string" &&
			typeof row.name === "string" &&
			typeof row.status === "string" &&
			typeof row.transport === "string" &&
			row.source &&
			typeof row.source === "object" &&
			row.endpoint &&
			typeof row.endpoint === "object" &&
			(row.endpoint.url === null ||
				typeof row.endpoint.url === "string") &&
			row.auth &&
			typeof row.auth === "object" &&
			Array.isArray(row.auth.secret_refs) &&
			Array.isArray(row.actions),
	);
	const entry = pluginDirectory([plugin], candidates).find(
		(candidate) => candidate.kind === "discovery",
	);
	if (!entry || entry.kind !== "discovery") return mcpFallback(id, plugin);
	const serverName = installedShelfServer(plugin);
	if (!serverName) {
		// Another configured row may share an endpoint without sharing its credential.
		// Never turn that grouping into either an auth target or a first install.
		if (plugin.installed || entry.servers.length > 0) {
			return mcpFallback(id, plugin);
		}
		if (!canInstallPlugin(plugin)) return mcpFallback(id, plugin);
		return {
			kind: "mcp_plugin",
			id,
			plugin,
			row: null,
			status: "disconnected",
			fallback: false,
			identity: pluginIdentity(plugin),
			action: { kind: "install", serverName: null },
			grouped: false,
		};
	}

	const matches = entry.servers.filter(
		(row) =>
			row.id === serverName &&
			row.name === serverName &&
			row.scope === "global" &&
			row.source?.kind === "local-operator" &&
			row.source?.owned_scope === "global",
	);
	if (matches.length !== 1) return mcpFallback(id, plugin);
	const row = matches[0];
	const identity = mcpPluginLoginIdentity(row);
	const base = {
		kind: "mcp_plugin" as const,
		id,
		plugin,
		row,
		fallback: false,
		identity,
		grouped: true,
	};
	const settings: McpPluginLoginResolution = {
		...base,
		status: "unknown",
		action: { kind: "settings", serverName: null },
	};
	if (runningOperationFor(row.name, operations)) return settings;
	const credentialState = row.credential_state;
	if (!credentialState) return mcpFallback(id, plugin);
	const statusView = integrationStatus(row, operations, memories);

	switch (credentialState) {
		case "synced":
			return row.auth.signed_in === true && statusView.tone === "success"
				? { ...base, status: "connected", action: null }
				: { ...settings, status: "unknown" };
		case "expired":
			return {
				...base,
				status: "stale",
				action:
					row.auth.signed_in === true && row.actions.includes("reauth")
						? { kind: "reauth", serverName: row.name }
						: { kind: "settings", serverName: null },
			};
		case "revoked":
			// A revoked share is not repaired by replacing its grant here.
			return { ...settings, status: "stale" };
		case "needs_operator_login": {
			if (row.auth.signed_in === true) return settings;
			const primary = primaryAction(row, operations, memories);
			return {
				...base,
				status: "disconnected",
				action:
					row.auth.signed_in === false &&
					row.actions.includes("sign_in") &&
					primary?.kind === "sign_in"
						? { kind: "login", serverName: row.name }
						: { kind: "settings", serverName: null },
			};
		}
		case "not_yet_synced":
		case "missing_source":
			return { ...settings, status: "disconnected" };
		default:
			return settings;
	}
}
