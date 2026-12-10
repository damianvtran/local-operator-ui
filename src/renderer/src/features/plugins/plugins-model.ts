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

type ConfiguredPlugin = Pick<McpCatalogRow, "name" | "scope">;

export type PluginDirectoryEntry<Row extends ConfiguredPlugin> =
	| { kind: "discovery"; plugin: DesktopPlugin }
	| { kind: "configured"; server: Row };

export function pluginDirectory<Row extends ConfiguredPlugin>(
	items: readonly DesktopPlugin[],
	servers: readonly Row[],
): PluginDirectoryEntry<Row>[] {
	// The public MCP row does not identify its complete declaration (e.g. its
	// auth header binding). No catalogue read can vouch for a configured row.
	return [
		...items.map((plugin) => ({ kind: "discovery" as const, plugin })),
		...servers.map((server) => ({ kind: "configured" as const, server })),
	];
}

/** A shelf-reported name for display/focus only, never a credential target. */
export function installedShelfServer(plugin: DesktopPlugin): string | null {
	return plugin.kind === "mcp" && plugin.installed && plugin.enabled
		? plugin.server_name
		: null;
}

export function hideDuplicateInstalledDiscovery<Row extends ConfiguredPlugin>(
	visible: readonly PluginDirectoryEntry<Row>[],
	keepDiscovery?: (id: string) => boolean,
) {
	const configuredNames = new Set(
		visible.flatMap((entry) =>
			entry.kind === "configured" && entry.server.scope === "global"
				? [entry.server.name]
				: [],
		),
	);
	// Suppress only redundant status in the current results. Category/alias
	// searches and curated entries in All can show discovery on its own terms.
	// Configured entries are never changed or filtered by the shelf.
	return visible.filter((entry) => {
		if (entry.kind === "configured" || keepDiscovery?.(entry.plugin.id))
			return true;
		const name = installedShelfServer(entry.plugin);
		return name === null || !configuredNames.has(name);
	});
}

export function filterPluginDirectory<Row extends ConfiguredPlugin>(
	entries: readonly PluginDirectoryEntry<Row>[],
	filters: PluginFilters,
	localizedSummary?: (id: string) => string | undefined,
) {
	const words = searchable(filters.query).split(" ").filter(Boolean);
	return entries.filter((entry) => {
		if (entry.kind === "configured") {
			// Custom and imported rows belong in Installed, but have no shelf category.
			const name = searchable(entry.server.name);
			return (
				filters.category === "all" && words.every((word) => name.includes(word))
			);
		}
		const { plugin } = entry;
		if (filters.installedOnly && !plugin.installed) return false;
		if (
			filters.category !== "all" &&
			pluginCategory(plugin) !== filters.category
		)
			return false;
		if (words.length === 0) return true;
		// Wire catalogue prose is searchable metadata, not localized UI copy.
		const haystack = searchable(
			[
				plugin.id,
				plugin.name,
				plugin.description,
				ALIASES.get(plugin.id),
				localizedSummary?.(plugin.id),
			].join(" "),
		);
		return words.every((word) => haystack.includes(word));
	});
}

/** Installation writes configuration only; the shelf never offers credentials. */
export function canInstallPlugin(plugin: DesktopPlugin): boolean {
	return (
		!plugin.installed &&
		(plugin.setup_action === "oauth" || plugin.setup_action === "token")
	);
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
