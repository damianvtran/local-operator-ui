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

// The catalogue advertises a setup action, not instructions. Only these exact
// release-owned recipes can become model input; wire names, URLs and handlers
// are never copied into the draft. Like the native drafts, keep them in English.
const PROVIDER_SETUP_RECIPES = new Map([
	[
		"slack",
		`Set up Slack MCP for my workspace using https://slack.com/help/articles/48855576908307-Guide-to-MCP-in-Slack and https://docs.slack.dev/ai/slack-mcp-server/. Use only a Slack-approved client or confidential app and involve the workspace admin only if needed. If Slack doesn't support this setup, stop.`, // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"hubspot",
		`Set up HubSpot MCP for my account using https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-a-custom-mcp-connector. Use an approved custom connector only if Local Operator supports HubSpot's required sign-in and can store its credentials securely.`, // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"supabase",
		`Set up Supabase MCP using https://supabase.com/docs/guides/ai-tools/mcp. Give it read-only access to my chosen development project only. Don't use production or skip approvals.`, // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"vercel",
		`Set up Vercel MCP using https://vercel.com/docs/agent-resources/vercel-mcp. Use a Vercel-approved client or one that supports the alternate sign-in in those docs. Limit access to my team and project; don't deploy or change project settings.`, // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"figma",
		"Set up Figma MCP using https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/. Use only a Figma-supported client and give it read access to only the design files I choose.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"google-developer-knowledge",
		`Set up Google Developer Knowledge MCP using https://developers.google.com/knowledge/mcp. Use my existing Cloud project and ask before enabling the Developer Knowledge API. Use a key restricted to that API only if it can be stored securely. Don't set up Gmail or general Cloud credentials.`, // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"asana",
		"Set up Asana MCP using https://developers.asana.com/docs/mcp-server. Use only an Asana-supported client or app flow and limit access to the workspaces and projects I choose.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"box",
		"Set up Box MCP using https://developer.box.com/guides/box-mcp. Use only a Box-supported app or sign-in flow and ask before requesting broader folder access.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"salesforce",
		"Set up Salesforce MCP using https://developer.salesforce.com/docs/atlas.en-us.agentforce_development.meta/agentforce_development/mcp_servers_standard.htm. Use an approved Salesforce org and connected app only, and start with read-only access unless I approve writes.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"zoom",
		"Set up Zoom MCP using https://developers.zoom.us/docs/mcp/. Use only a Zoom-supported app or sign-in flow and limit scopes to the meeting data I choose.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"docusign",
		`Set up DocuSign MCP using https://developers.docusign.com/docs/. Use an approved DocuSign integration or developer account and don't send or void envelopes without my approval.`, // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"shopify",
		`Set up Shopify MCP using https://shopify.dev/docs/api/ai-toolkit. Limit access to the specific store and scopes I approve, and don't modify live store settings or orders without asking.`, // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"plaid",
		"Set up Plaid MCP using https://plaid.com/docs/resources/mcp/. Start with sandbox or read-only diagnostics for my Plaid dashboard and ask before touching production settings.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"pagerduty",
		"Set up PagerDuty MCP using https://docs.pagerduty.com/ai-automation/advance/pagerduty-mcp-server. Prefer read-only access to incidents and schedules unless I approve write actions.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"snowflake",
		"Set up Snowflake MCP using https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-agents-mcp. Connect to my chosen Snowflake account and role with read-only access first, and ask before creating or altering database objects.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
	[
		"databricks",
		"Set up Databricks MCP using https://docs.databricks.com/aws/en/agents/mcp-tools. Limit access to my chosen workspace, SQL warehouse, or Genie space and ask before running mutating queries.", // i18n: ignore model-facing kickoff draft, like native setup requests
	],
]);

const GUIDED_SETUP_INSTRUCTIONS = `Follow Local Operator's MCP guide (guide://mcp) and its guides for the browser (guide://browser) or console (guide://console) as needed. Check what's configured without changing it, then do the supported setup yourself. Ask me only when needed for sign-in, approval, or a decision. Never ask for credentials in chat. Verify access without making changes, or tell me what's blocked.`; // i18n: ignore shared model-facing setup request

export function providerSetupDraft(plugin: DesktopPlugin): string | null {
	if (plugin.setup_action !== "provider_setup") return null;
	const recipe = PROVIDER_SETUP_RECIPES.get(plugin.id);
	return recipe ? `${recipe}\n\n${GUIDED_SETUP_INSTRUCTIONS}` : null;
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
	["airtable", "ui.plugins.descriptions.airtable"],
	["amplitude", "ui.plugins.descriptions.amplitude"],
	["asana", "ui.plugins.descriptions.asana"],
	["atlassian", "ui.plugins.descriptions.atlassian"],
	["box", "ui.plugins.descriptions.box"],
	["canva", "ui.plugins.descriptions.canva"],
	["clickup", "ui.plugins.descriptions.clickup"],
	["cloudflare", "ui.plugins.descriptions.cloudflare"],
	["databricks", "ui.plugins.descriptions.databricks"],
	["datadog", "ui.plugins.descriptions.datadog"],
	["docusign", "ui.plugins.descriptions.docusign"],
	["dropbox", "ui.plugins.descriptions.dropbox"],
	["figma", "ui.plugins.descriptions.figma"],
	["fireflies", "ui.plugins.descriptions.fireflies"],
	["github", "ui.plugins.descriptions.github"],
	["gitlab", "ui.plugins.descriptions.gitlab"],
	[
		"google-developer-knowledge",
		"ui.plugins.descriptions.google_developer_knowledge",
	],
	["grafana-cloud", "ui.plugins.descriptions.grafana_cloud"],
	["granola", "ui.plugins.descriptions.granola"],
	["hubspot", "ui.plugins.descriptions.hubspot"],
	["intercom", "ui.plugins.descriptions.intercom"],
	["linear", "ui.plugins.descriptions.linear"],
	["minerva", "ui.plugins.descriptions.minerva"],
	["miro", "ui.plugins.descriptions.miro"],
	["monday", "ui.plugins.descriptions.monday"],
	["netlify", "ui.plugins.descriptions.netlify"],
	["notion", "ui.plugins.descriptions.notion"],
	["pagerduty", "ui.plugins.descriptions.pagerduty"],
	["paypal", "ui.plugins.descriptions.paypal"],
	["pergamon", "ui.plugins.descriptions.pergamon"],
	["plaid", "ui.plugins.descriptions.plaid"],
	["posthog", "ui.plugins.descriptions.posthog"],
	["salesforce", "ui.plugins.descriptions.salesforce"],
	["sentry", "ui.plugins.descriptions.sentry"],
	["shopify", "ui.plugins.descriptions.shopify"],
	["slack", "ui.plugins.descriptions.slack"],
	["snowflake", "ui.plugins.descriptions.snowflake"],
	["square", "ui.plugins.descriptions.square"],
	["stripe", "ui.plugins.descriptions.stripe"],
	["supabase", "ui.plugins.descriptions.supabase"],
	["trello", "ui.plugins.descriptions.trello"],
	["vercel", "ui.plugins.descriptions.vercel"],
	["webflow", "ui.plugins.descriptions.webflow"],
	["wix", "ui.plugins.descriptions.wix"],
	["zapier", "ui.plugins.descriptions.zapier"],
	["zoom", "ui.plugins.descriptions.zoom"],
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
	[
		"microsoft-365",
		"outlook office 365 office365 m365 onedrive sharepoint teams microsoft teams",
	],
	["atlassian", "jira confluence"],
	["google-developer-knowledge", "gdk developer docs"],
	["github", "git pull request pr"],
	["gitlab", "git merge request mr"],
	["minerva", "aml fraud risk compliance screening"],
	["cloudflare", "cf workers dns pages r2 kv d1"],
	["datadog", "dd logs metrics traces monitoring apm incidents"],
	["asana", "tasks projects portfolios"],
	["canva", "designs graphics presentations templates"],
	["dropbox", "cloud storage files folders"],
	["box", "cloud storage files documents"],
	["intercom", "support tickets helpdesk chat customers"],
	["zapier", "workflows zaps automation"],
	["salesforce", "sfdc crm accounts leads opportunities"],
	["zoom", "meetings video calls transcripts"],
	["airtable", "bases tables spreadsheets records"],
	["monday", "monday.com boards tasks workflows"],
	["clickup", "tasks docs projects sprints"],
	["trello", "boards cards kanban lists"],
	["granola", "meeting notes transcripts"],
	["fireflies", "fireflies.ai meetings transcripts notes"],
	["miro", "whiteboard diagrams boards"],
	["docusign", "esignature agreements contracts envelopes"],
	["paypal", "payments invoices transactions billing"],
	["square", "payments pos orders catalog"],
	["shopify", "ecommerce store products orders"],
	["plaid", "banking fintech sandbox api"],
	["webflow", "cms websites pages hosting"],
	["netlify", "deploys hosting sites"],
	["wix", "websites cms sites"],
	["grafana-cloud", "grafana dashboards prometheus loki tempo alerts"],
	["pagerduty", "incidents oncall on-call alerts schedules"],
	["snowflake", "sql data warehouse cortex analytics"],
	["databricks", "spark sql lakehouse genie delta"],
	["amplitude", "product analytics charts cohorts funnels events"],
	["pergamon", "datasets releases webhooks api keys public records bulk data"],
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
	"name" | "scope" | "transport" | "endpoint"
>;

// Display hints for the desktop shelf, from the packaged catalogue's match_hosts
// and MCP URLs. Dedicated MCP hosts have multiple paths (including legacy SSE);
// a shared site such as gitlab.com is NOT itself evidence of an MCP server.
const MCP_HOSTS = new Map([
	["gmailmcp.googleapis.com", "google-workspace"],
	["calendarmcp.googleapis.com", "google-workspace"],
	["drivemcp.googleapis.com", "google-workspace"],
	["mcp.slack.com", "slack"],
	["mcp.linear.app", "linear"],
	["mcp.posthog.com", "posthog"],
	["mcp.hubspot.com", "hubspot"],
	["mcp.gominerva.com", "minerva"],
	["mcp.qa.gominerva.com", "minerva"],
	["minerva-qa.gominerva.com", "minerva"],
	["mcp.notion.com", "notion"],
	["mcp.atlassian.com", "atlassian"],
	["mcp.sentry.dev", "sentry"],
	["mcp.stripe.com", "stripe"],
	["mcp.supabase.com", "supabase"],
	["mcp.vercel.com", "vercel"],
	["mcp.figma.com", "figma"],
	["developerknowledge.googleapis.com", "google-developer-knowledge"],
	["mcp.cloudflare.com", "cloudflare"],
	["mcp.datadoghq.com", "datadog"],
	["mcp.datadoghq.eu", "datadog"],
	["mcp.us3.datadoghq.com", "datadog"],
	["mcp.us5.datadoghq.com", "datadog"],
	["mcp.ap1.datadoghq.com", "datadog"],
	["mcp.ddog-gov.com", "datadog"],
	["mcp.asana.com", "asana"],
	["mcp.canva.com", "canva"],
	["mcp.dropbox.com", "dropbox"],
	["mcp.box.com", "box"],
	["mcp.intercom.com", "intercom"],
	["mcp.zapier.com", "zapier"],
	["api.salesforce.com", "salesforce"],
	["mcp.zoom.us", "zoom"],
	["mcp.airtable.com", "airtable"],
	["mcp.monday.com", "monday"],
	["mcp.clickup.com", "clickup"],
	["mcp.trello.com", "trello"],
	["mcp.granola.ai", "granola"],
	["api.fireflies.ai", "fireflies"],
	["mcp.miro.com", "miro"],
	["mcp.docusign.com", "docusign"],
	["mcp-d.docusign.com", "docusign"],
	["mcp.paypal.com", "paypal"],
	["mcp.squareup.com", "square"],
	["setup.shopify.com", "shopify"],
	["api.dashboard.plaid.com", "plaid"],
	["mcp.webflow.com", "webflow"],
	["mcp.netlify.com", "netlify"],
	["mcp.wix.com", "wix"],
	["mcp.grafana.com", "grafana-cloud"],
	["mcp.pagerduty.com", "pagerduty"],
	["mcp.eu.pagerduty.com", "pagerduty"],
	["mcp.amplitude.com", "amplitude"],
	["mcp.pergamonhq.com", "pergamon"],
	["mcp.qa.pergamonhq.com", "pergamon"],
]);

// Only exact provider spellings and explicit aliases, not the search terms
// above: a server called "git" or "drive-backup" doesn't belong on a brand.
const MCP_NAMES = new Map([
	...[
		...MCP_HOSTS.values(),
		"github",
		"gitlab",
		"microsoft-365",
		"snowflake",
		"databricks",
	].map((id) => [id, id] as const),
	["minerva-qa", "minerva"],
	["pergamon-qa", "pergamon"],
	["googleworkspace", "google-workspace"],
	["workspace-mcp", "google-workspace"],
	["microsoft365", "microsoft-365"],
	["ms-365", "microsoft-365"],
	["m365", "microsoft-365"],
	["ms365", "microsoft-365"],
	["office365", "microsoft-365"],
	["office-365", "microsoft-365"],
	["sfdc", "salesforce"],
	["monday-com", "monday"],
	["fireflies-ai", "fireflies"],
	["squareup", "square"],
	["grafana", "grafana-cloud"],
]);

// Require a literal HTTPS authority: no credentials, encoded/lookalike hosts,
// non-standard ports or backslashes silently corrected by the URL parser.
const MCP_URL = /^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?#]|$)/i;
const GITLAB_MCP = /^\/api\/v4\/mcp\/?$/;
const GRAPH_MCP = /^\/(?:v1\.0\/|beta\/)?mcp(?:\/|$)/;

function hasSubdomain(hostname: string, suffix: string): boolean {
	if (!hostname.endsWith(suffix)) return false;
	const prefix = hostname.slice(0, -suffix.length);
	return (
		prefix.length > 0 &&
		!prefix.startsWith(".") &&
		!prefix.endsWith(".") &&
		!prefix.includes("..")
	);
}

function remoteProvider(url: string): string | undefined {
	if (!MCP_URL.test(url)) return;
	try {
		const { hostname, pathname } = new URL(url);
		if (hostname === "gitlab.com" && GITLAB_MCP.test(pathname)) return "gitlab";
		if (hostname === "graph.microsoft.com" && GRAPH_MCP.test(pathname))
			return "microsoft-365";
		if (
			hostname === "api.githubcopilot.com" &&
			(pathname === "/mcp" || pathname.startsWith("/mcp/"))
		)
			return "github";
		if (hasSubdomain(hostname, ".mcp.cloudflare.com")) return "cloudflare";
		if (hasSubdomain(hostname, ".snowflakecomputing.com")) return "snowflake";
		if (
			hasSubdomain(hostname, ".cloud.databricks.com") ||
			hasSubdomain(hostname, ".azuredatabricks.net") ||
			hasSubdomain(hostname, ".gcp.databricks.com")
		)
			return "databricks";
		return MCP_HOSTS.get(hostname);
	} catch {
		return;
	}
}

function mcpProvider(server: ConfiguredPlugin): string | undefined {
	const name = server.name.toLowerCase().replace(/[_. -]+/g, "-");
	const named =
		MCP_NAMES.get(name) ??
		MCP_NAMES.get(name.replace(/^mcp-|-mcp(?:-server)?$/g, ""));
	// Local launchers such as uvx expose no URL or package arguments. A remote
	// endpoint, on the other hand, must corroborate the name or stand alone.
	const { url, endpoint_redacted } = server.endpoint;
	if (endpoint_redacted) return;
	if (server.transport === "local_command") return url ? undefined : named;
	if (!url) return;
	const id = remoteProvider(url);
	// A renamed server is fine. A server named for a *different* provider
	// remains a standalone configuration rather than picking either brand.
	return named && named !== id ? undefined : id;
}

export type PluginDirectoryEntry<Row extends ConfiguredPlugin> =
	| {
			kind: "discovery";
			plugin: DesktopPlugin;
			servers: Row[];
			headerServer: Row | null;
	  }
	| { kind: "configured"; server: Row };

export function pluginDirectory<Row extends ConfiguredPlugin>(
	items: readonly DesktopPlugin[],
	servers: readonly Row[],
	groupProviders = true,
	keepStandalone?: (server: Row) => boolean,
): PluginDirectoryEntry<Row>[] {
	// Group for display only. Neither a shelf installation nor a public endpoint
	// proves ownership (auth header bindings are not projected). Keep the actual
	// server objects, including scope, identity and controls, entirely separate.
	const shelves = items.map((plugin) => ({
		kind: "discovery" as const,
		plugin,
		servers: [] as Row[],
		headerServer: null as Row | null,
	}));
	const byId = new Map(shelves.map((entry) => [entry.plugin.id, entry]));
	const entries: PluginDirectoryEntry<Row>[] = [...shelves];
	for (const server of servers) {
		const id =
			groupProviders && !keepStandalone?.(server) && mcpProvider(server);
		const entry = id && byId.get(id);
		if (!entry) {
			entries.push({ kind: "configured", server });
			continue;
		}
		entry.servers.push(server);
	}
	// Pick after collecting all aliases: if both Slack and slack exist, the
	// header must stand for Slack, not leave two visible labels reading Slack.
	// Move only that account, in the order used for after-removal focus too.
	for (const entry of shelves) {
		const { plugin, servers } = entry;
		if (plugin.kind !== "mcp" || !servers.length) continue;
		const header =
			servers.find((row) => row.name === plugin.name) ??
			servers.find((row) => {
				const name = row.name.toLowerCase();
				return (
					name === plugin.id.toLowerCase() || name === plugin.name.toLowerCase()
				);
			});
		if (!header) continue;
		entry.headerServer = header;
		servers.splice(servers.indexOf(header), 1);
		servers.unshift(header);
	}
	return entries;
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
		if (
			entry.kind === "configured" ||
			entry.servers.length ||
			keepDiscovery?.(entry.plugin.id)
		)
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
		if (filters.installedOnly && !plugin.installed && !entry.servers.length)
			return false;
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
				...entry.servers.map((server) => server.name),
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
