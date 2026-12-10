import type { DesktopRequest } from "../../src/shared/desktop-contract";
import type { DesktopPlugin } from "../../src/shared/desktop-control-contract";

type Setup = DesktopPlugin["setup_action"];
const row = (
	id: string,
	name: string,
	setup_action: Setup,
	category: DesktopPlugin["category"],
	description: string,
): DesktopPlugin => ({
	id,
	name,
	setup_action,
	category,
	description,
	kind: setup_action.startsWith("native_") ? "builtin" : "mcp",
	installed: false,
	enabled: false,
	server_name: null,
	docs_url: setup_action.startsWith("native_")
		? null
		: `https://example.invalid/docs/${id}`,
});

// Wire-shaped sample, deliberately not an installable catalogue. Omitting the
// category on the first nine rows exercises the shipped fallback in every run.
export const catalogue = [
	row(
		"google-workspace",
		"Google Workspace",
		"native_google",
		undefined,
		"Gmail, Calendar, and Drive",
	),
	row(
		"microsoft-365",
		"Microsoft 365",
		"native_microsoft",
		undefined,
		"Outlook, Calendar, and OneDrive",
	),
	row(
		"slack",
		"Slack",
		"provider_setup",
		undefined,
		"Read threads and search team channels.",
	),
	row(
		"linear",
		"Linear",
		"oauth",
		undefined,
		"Manage issues, cycles, projects, and roadmaps.",
	),
	row(
		"github",
		"GitHub",
		"token",
		undefined,
		"Browse repositories and review pull requests.",
	),
	row(
		"gitlab",
		"GitLab",
		"oauth",
		undefined,
		"Work with projects, issues, and merge requests.",
	),
	row(
		"posthog",
		"PostHog",
		"oauth",
		undefined,
		"Query product analytics, funnels, and experiments.",
	),
	row(
		"hubspot",
		"HubSpot",
		"provider_setup",
		undefined,
		"Work with contacts, deals, and tickets.",
	),
	row(
		"minerva",
		"Minerva",
		"oauth",
		undefined,
		"Access risk and compliance tools.",
	),
	row(
		"notion",
		"Notion",
		"oauth",
		"productivity",
		"Search pages, databases, and team wikis.",
	),
	row(
		"atlassian",
		"Atlassian",
		"oauth",
		"productivity",
		"Work with issues and team documentation.",
	),
	row(
		"sentry",
		"Sentry",
		"oauth",
		"developer",
		"Investigate exceptions and performance issues.",
	),
	row(
		"stripe",
		"Stripe",
		"oauth",
		"crm_commerce",
		"Work with payments, customers, and invoices.",
	),
	row(
		"supabase",
		"Supabase",
		"provider_setup",
		"developer",
		"Provider documentation for Supabase projects.",
	),
	row(
		"vercel",
		"Vercel",
		"provider_setup",
		"cloud_hosting",
		"Provider documentation for Vercel deployments.",
	),
	row(
		"figma",
		"Figma",
		"provider_setup",
		"design_media",
		"Provider documentation for Figma design files.",
	),
	row(
		"google-developer-knowledge",
		"Google Developer Knowledge",
		"provider_setup",
		"developer",
		"Official documentation for Google developers.",
	),
];

export function makeBridge({
	rows = catalogue,
	features = {},
	url = "http://127.0.0.1:1",
	paired = true,
	refused = "",
	listFailures = 0,
}: {
	rows?: DesktopPlugin[];
	features?: Record<string, number>;
	url?: string;
	paired?: boolean;
	refused?: string;
	listFailures?: number;
} = {}) {
	let items = structuredClone(rows);
	const requests: DesktopRequest[] = [];
	const ok = (result: unknown) => ({ status: 200, body: { result } });
	const bridge = {
		backend: {
			getStatus: async () => ({
				state: "attached",
				url,
				pairing: { available: paired },
			}),
		},
		desktop: {
			request: async (request: DesktopRequest) => {
				requests.push(request);
				switch (request.op) {
					case "capabilities":
						return ok({
							desktop_contract: 1,
							desktop_available: true,
							desktop_auth: "bearer",
							features: {
								plugins: 1,
								mcp_catalog: 1,
								session_catalogue: 2,
								native_plugins: 1,
								gcloud_chat_setup: 1,
								...features,
							},
						});
					case "plugins.list":
						if (listFailures > 0) {
							listFailures -= 1;
							return { status: 403, body: { detail: { code: "forbidden" } } };
						}
						return ok({ data: { items } });
					case "plugins.install":
						if (request.id === refused)
							return { status: 409, body: { detail: { code: "exists" } } };
						if (
							!items.some(
								(item) =>
									item.id === request.id &&
									["oauth", "token"].includes(item.setup_action),
							)
						)
							throw new Error(`Unexpected fixture install: ${request.id}`);
						items = items.map((item) =>
							item.id === request.id
								? {
										...item,
										installed: true,
										enabled: true,
										server_name: item.id,
									}
								: item,
						);
						return ok({ data: { items } });
					default:
						throw new Error(`Unexpected fixture request: ${request.op}`);
				}
			},
		},
	};
	return { bridge, requests };
}
