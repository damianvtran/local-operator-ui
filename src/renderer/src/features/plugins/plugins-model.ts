import type {
	DesktopPlugin,
	DesktopPluginCategory,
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

export function filterPlugins(
	items: readonly DesktopPlugin[],
	filters: PluginFilters,
) {
	const words = searchable(filters.query).split(" ").filter(Boolean);
	return items.filter((plugin) => {
		if (filters.installedOnly && !plugin.installed) return false;
		if (
			filters.category !== "all" &&
			pluginCategory(plugin) !== filters.category
		)
			return false;
		if (words.length === 0) return true;
		const haystack = searchable(
			[plugin.id, plugin.name, plugin.description, ALIASES.get(plugin.id)].join(
				" ",
			),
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
