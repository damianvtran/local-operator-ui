import type { WithoutParams } from "@shared/i18n";
import type {
	DesktopPlugin,
	DesktopPluginCategory,
	McpCatalogRow,
} from "../../../../shared/desktop-control-contract";

// These strings are protocol: #5051 recognizes Outlook's owner intent and the
// Cloud CLI guide recognizes its setup phrase. Translate the buttons, never
// the editable drafts, and never send a draft on the owner's behalf.
export const MICROSOFT_SETUP_DRAFT = "Set up Outlook for me";
export const GOOGLE_CLOUD_SETUP_DRAFT = "Set up Google Cloud CLI for me";

export function pluginChatDraft(
	plugin: DesktopPlugin,
	availability: { outlook: boolean; gcloud: boolean },
) {
	if (plugin.setup_action === "native_microsoft" && availability.outlook)
		return MICROSOFT_SETUP_DRAFT;
	if (plugin.setup_action === "native_google" && availability.gcloud)
		return GOOGLE_CLOUD_SETUP_DRAFT;
	return null;
}

const CATEGORIES = [
	"productivity",
	"communication",
	"developer",
	"cloud_hosting",
	"design_media",
	"crm_commerce",
	"data_analytics",
	"security",
	"research_legal",
	"automation",
] as const satisfies readonly DesktopPluginCategory[];

// Only metadata for rows the previous engine shipped. An engine response is
// still the sole source of which plugins exist and what actions they offer.
const LEGACY_CATEGORIES = new Map<string, DesktopPluginCategory>([
	["google-workspace", "productivity"],
	["microsoft-365", "productivity"],
	["slack", "communication"],
	["linear", "productivity"],
	["github", "developer"],
	["gitlab", "developer"],
	["posthog", "data_analytics"],
	["hubspot", "crm_commerce"],
	["minerva", "research_legal"],
]);

type PluginDescriptionKey = Extract<
	WithoutParams,
	`ui.plugins.descriptions.${string}`
>;

// Copy only, keyed by the stable desktop shelf ID, never by a display name or
// by wire prose that can change with the engine. This map cannot invent a row.
const DESCRIPTION_KEYS = new Map<string, PluginDescriptionKey>([
	["atlassian", "ui.plugins.descriptions.atlassian"],
	["figma", "ui.plugins.descriptions.figma"],
	["github", "ui.plugins.descriptions.github"],
	["gitlab", "ui.plugins.descriptions.gitlab"],
	[
		"google-developer-knowledge",
		"ui.plugins.descriptions.google_developer_knowledge",
	],
	["hubspot", "ui.plugins.descriptions.hubspot"],
	["linear", "ui.plugins.descriptions.linear"],
	["minerva", "ui.plugins.descriptions.minerva"],
	["notion", "ui.plugins.descriptions.notion"],
	["posthog", "ui.plugins.descriptions.posthog"],
	["sentry", "ui.plugins.descriptions.sentry"],
	["slack", "ui.plugins.descriptions.slack"],
	["stripe", "ui.plugins.descriptions.stripe"],
	["supabase", "ui.plugins.descriptions.supabase"],
	["vercel", "ui.plugins.descriptions.vercel"],
]);

export function pluginDescriptionKey(
	id: string,
): PluginDescriptionKey | undefined {
	return DESCRIPTION_KEYS.get(id);
}

const ALIASES = new Map([
	[
		"google-workspace",
		"gmail google calendar drive g suite gsuite gcloud google cloud cli",
	],
	["microsoft-365", "outlook office 365 office365 m365 onedrive sharepoint"],
	["atlassian", "jira confluence"],
	["google-developer-knowledge", "gdk developer docs"],
	["github", "git pull request pr"],
	["gitlab", "git merge request mr"],
]);

export type PluginFilters = {
	query: string;
	installedOnly: boolean;
	category: DesktopPluginCategory | "all";
};

export function pluginCategory(
	plugin: DesktopPlugin,
): DesktopPluginCategory | undefined {
	// Unrecognized future categories are still discoverable in All and search.
	return (
		CATEGORIES.find((category) => category === plugin.category) ??
		LEGACY_CATEGORIES.get(plugin.id)
	);
}

export function pluginCategories(items: readonly DesktopPlugin[]) {
	const present = new Set(items.map(pluginCategory));
	return CATEGORIES.filter((category) => present.has(category));
}

function searchable(value: string): string {
	// Punctuation acts as a separator, even in queries such as Jira/Confluence.
	// Keep non-Latin letters and combining marks; an ASCII slug is not the name.
	return value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
		.trim();
}

type ConfiguredPlugin = Pick<
	McpCatalogRow,
	"id" | "name" | "scope" | "source" | "transport" | "endpoint" | "auth"
>;

/** Ignore live facts and secret values; a new configured endpoint is a new tile binding. */
export function declarationIdentity(row: ConfiguredPlugin): string {
	return JSON.stringify([
		row.id,
		row.name,
		row.scope,
		row.source.kind,
		row.source.path,
		row.source.owned_scope,
		row.transport,
		row.endpoint.command,
		row.endpoint.url,
		row.endpoint.endpoint_redacted,
		row.auth.kind,
		row.auth.secret_refs.map(({ id }) => id).sort(),
	]);
}

export type PluginDirectoryEntry<Row extends ConfiguredPlugin> =
	| { key: string; plugin: DesktopPlugin; server?: Row }
	| { key: string; plugin?: undefined; server: Row };

/**
 * The caller pairs reads for the SAME requested cwd. The shelf only supplies
 * `server_name` for an effective, release-owned global declaration in that cwd
 * (backend `_Shelf.installed` checks both provenance and config). The catalog
 * must still identify that same source: a project/import may arrive first when
 * a file changed between reads. Session-route rows never supply this proof.
 */
export function pluginDirectory<Row extends ConfiguredPlugin>(
	items: readonly DesktopPlugin[],
	servers: readonly Row[],
	globalPath?: string,
	verifiedDeclarations: readonly string[] = [],
): PluginDirectoryEntry<Row>[] {
	const claimed = new Set<Row>();
	const entries = items.map((plugin): PluginDirectoryEntry<Row> => {
		const server =
			globalPath &&
			plugin.kind === "mcp" &&
			plugin.installed &&
			plugin.enabled &&
			plugin.server_name &&
			(plugin.setup_action === "oauth" || plugin.setup_action === "token")
				? servers.find(
						(row) =>
							!claimed.has(row) &&
							row.name === plugin.server_name &&
							row.scope === "global" &&
							row.source.kind === "local-operator" &&
							row.source.owned_scope === "global" &&
							row.source.path === globalPath &&
							row.transport === "remote_url" &&
							row.endpoint.url !== null &&
							!row.endpoint.endpoint_redacted &&
							verifiedDeclarations.includes(declarationIdentity(row)) &&
							row.auth.kind ===
								(plugin.setup_action === "oauth" ? "oauth" : "api_key"),
					)
				: undefined;
		if (server) claimed.add(server);
		return { key: `plugin:${plugin.id}`, plugin, server };
	});
	for (const server of servers) {
		if (!claimed.has(server)) {
			entries.push({ key: `config:${declarationIdentity(server)}`, server });
		}
	}
	return entries;
}

export function filterPluginDirectory<Row extends ConfiguredPlugin>(
	entries: readonly PluginDirectoryEntry<Row>[],
	filters: PluginFilters,
	localizedSummary?: (id: string) => string | undefined,
) {
	const words = searchable(filters.query).split(" ").filter(Boolean);
	return entries.filter(({ plugin, server }) => {
		// A configured custom/imported row belongs in Installed, with or without credentials.
		if (filters.installedOnly && !server && !plugin?.installed) return false;
		if (
			filters.category !== "all" &&
			(!plugin || pluginCategory(plugin) !== filters.category)
		)
			return false;
		if (words.length === 0) return true;
		// Wire catalogue prose is searchable metadata, not localized UI copy.
		const haystack = searchable(
			[
				server?.name,
				plugin?.id,
				plugin?.name,
				plugin?.description,
				plugin && ALIASES.get(plugin.id),
				plugin && localizedSummary?.(plugin.id),
			].join(" "),
		);
		return words.every((word) => haystack.includes(word));
	});
}

export type PluginAction =
	| { kind: "install" }
	| { kind: "settings"; credential: "oauth" | "token"; server: string };

/** Installation is configuration only. Never infer credentials from the row. */
export function pluginAction(plugin: DesktopPlugin): PluginAction | null {
	switch (plugin.setup_action) {
		case "oauth":
		case "token":
			if (!plugin.installed) return { kind: "install" };
			return plugin.server_name
				? {
						kind: "settings",
						credential: plugin.setup_action,
						server: plugin.server_name,
					}
				: null;
		default:
			// Provider documentation and native chat setups are never MCP installs.
			return null;
	}
}

/** A catalogue link is documentation, not an auth or app-protocol redirect. */
export function pluginDocsUrl(value: string | null): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password
			? url.href
			: null;
	} catch {
		return null;
	}
}
