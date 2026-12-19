import { dedicatedPluginArtwork, hasPluginArtwork } from "@assets/plugin-logos";
import {
	canInstallPlugin,
	installedShelfServer,
	pluginDirectory,
} from "@features/plugins/plugins-model";
import {
	type IntegrationRow,
	type RowMemories,
	integrationStatus,
	primaryAction,
	runningOperationFor,
	visibleIntegrationIdentity,
} from "@features/settings/components/integrations/integration-model";
import type {
	DesktopPlugin,
	McpCatalogOperation,
} from "../../../../../shared/desktop-control-contract";
import type { ProviderLoginStatus } from "./inline-provider-login-census";

/*
 * The model-provider half lives in `inline-provider-login-census.ts`, which the
 * provider grid and detail panel import directly so they never reach the plugin
 * stack below. It is re-exported here so the trusted host and its tests keep ONE
 * resolver seam; nothing on the provider surfaces may import this module.
 */
export {
	type ModelProviderLoginResolution,
	type ProviderLoginStatus,
	modelProviderLoginIdentity,
	resolveModelProviderLogin,
} from "./inline-provider-login-census";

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
	options?: {
		/** Session-route fallbacks cannot run `plugins.install`; downgrade install to Settings. */
		catalogAvailable?: boolean;
	},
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
			(row.endpoint.url === null || typeof row.endpoint.url === "string") &&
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
		const canCatalogInstall = options?.catalogAvailable !== false;
		return {
			kind: "mcp_plugin",
			id,
			plugin,
			row: null,
			status: "disconnected",
			fallback: false,
			identity: pluginIdentity(plugin),
			action: canCatalogInstall
				? { kind: "install", serverName: null }
				: { kind: "settings", serverName: null },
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
