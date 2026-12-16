import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { useEffect } from "react";
import type {
	DesktopRequest,
	DesktopStreamEvent,
} from "../../src/shared/desktop-contract";
import type {
	DesktopAidaState,
	DesktopMcpState,
	DesktopPlugin,
	McpCatalog,
	McpCatalogOperation,
	McpCatalogRow,
} from "../../src/shared/desktop-control-contract";

const HOME = "/home/plugin-fixture";
export const GLOBAL_FILE = `${HOME}/.local-operator/mcp.json`;
export const PROJECT = `${HOME}/workspace`;
// Unlike the older navigation fixture, a live overlay needs a wire-valid id.
export const OUTAGE_SESSION = "f41c981ddf90";
export const SESSION = "f54e4c55-b127-4db5-9103-763847a7f9d1";
export const AIDA_SESSION = "f54e4c55b127";

export function mcpRow(
	name: string,
	patch: Partial<McpCatalogRow> = {},
): McpCatalogRow {
	return {
		id: name,
		name,
		scope: "global",
		project_cwd: null,
		source: {
			kind: "local-operator",
			path: GLOBAL_FILE,
			editable: true,
			owned_scope: "global",
		},
		transport: "remote_url",
		endpoint: {
			command: null,
			url: `https://mcp.test.invalid/${name}`,
			endpoint_redacted: false,
		},
		status: "not_started",
		status_reason: null,
		status_observed_at: null,
		status_basis: "stored",
		auth: { kind: "none", signed_in: null, secret_refs: [] },
		tool_count: null,
		tool_count_basis: null,
		last_seen_at: null,
		actions: ["test", "remove"],
		...patch,
	};
}

export const managedRow = (id: string, token = false) =>
	mcpRow(id, {
		status: "needs_sign_in",
		auth: {
			kind: token ? "api_key" : "oauth",
			signed_in: false,
			secret_refs: token ? [{ id: "FIXTURE_MCP_TOKEN", state: "missing" }] : [],
		},
		actions: token
			? ["set_key", "test", "remove"]
			: ["sign_in", "test", "remove"],
	});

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
		"Connect Google Workspace accounts for Gmail, Calendar, and Drive.",
	),
	row(
		"microsoft-365",
		"Microsoft 365",
		"native_microsoft",
		undefined,
		"Connect Microsoft 365 for Outlook mail, calendar, OneDrive, and SharePoint.",
	),
	row(
		"slack",
		"Slack",
		"provider_setup",
		undefined,
		"Search channels, read threads, and post team updates in Slack.",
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
		"Work with GitLab projects, issues, and merge requests.",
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
		"Search and update HubSpot CRM contacts, companies, deals, and tickets.",
	),
	row(
		"minerva",
		"Minerva",
		"oauth",
		undefined,
		"Compliance operating system for AML and fraud risk detection and prevention.",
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
		"Query Postgres databases, manage edge functions, auth, and storage buckets.",
	),
	row(
		"vercel",
		"Vercel",
		"provider_setup",
		"cloud_hosting",
		"Inspect Vercel deployments, build logs, projects, domains, and previews.",
	),
	row(
		"figma",
		"Figma",
		"provider_setup",
		"design_media",
		"Inspect Figma files, components, design tokens, variables, and frames.",
	),
	row(
		"google-developer-knowledge",
		"Google Developer Knowledge",
		"provider_setup",
		"developer",
		"Query official Google Cloud, Android, Firebase, and Web developer documentation.",
	),
];

export const newCuratedCatalogue: DesktopPlugin[] = [
	row(
		"cloudflare",
		"Cloudflare",
		"oauth",
		"cloud_hosting",
		"Manage Workers, DNS, analytics, and Cloudflare services.",
	),
	row(
		"datadog",
		"Datadog",
		"oauth",
		"developer",
		"Search logs, metrics, traces, monitors, and incidents.",
	),
	row(
		"asana",
		"Asana",
		"provider_setup",
		"productivity",
		"Track tasks, projects, portfolios, and team goals.",
	),
	row(
		"canva",
		"Canva",
		"oauth",
		"design_media",
		"Search, create, and export Canva designs.",
	),
	row(
		"dropbox",
		"Dropbox",
		"oauth",
		"productivity",
		"Search, read, and organize Dropbox files.",
	),
	row(
		"box",
		"Box",
		"provider_setup",
		"productivity",
		"Search and read files stored in Box.",
	),
	row(
		"intercom",
		"Intercom",
		"oauth",
		"communication",
		"Search customer conversations, contacts, and help articles.",
	),
	row(
		"zapier",
		"Zapier",
		"oauth",
		"automation",
		"Run actions across thousands of connected apps.",
	),
	row(
		"salesforce",
		"Salesforce",
		"provider_setup",
		"crm_commerce",
		"Query CRM records, accounts, and sales pipelines.",
	),
	row(
		"zoom",
		"Zoom",
		"provider_setup",
		"communication",
		"Access Zoom meetings, transcripts, and summaries.",
	),
	row(
		"airtable",
		"Airtable",
		"oauth",
		"productivity",
		"Read and update Airtable bases, tables, and records.",
	),
	row(
		"monday",
		"monday.com",
		"oauth",
		"productivity",
		"Manage monday.com boards, items, and workflows.",
	),
	row(
		"clickup",
		"ClickUp",
		"oauth",
		"productivity",
		"Manage ClickUp tasks, docs, and workspaces.",
	),
	row(
		"trello",
		"Trello",
		"oauth",
		"productivity",
		"Organize Trello boards, lists, and cards.",
	),
	row(
		"granola",
		"Granola",
		"oauth",
		"productivity",
		"Search meeting notes and transcripts from Granola.",
	),
	row(
		"fireflies",
		"Fireflies",
		"oauth",
		"productivity",
		"Search meeting transcripts, summaries, and action items.",
	),
	row(
		"miro",
		"Miro",
		"oauth",
		"design_media",
		"Read and collaborate on Miro boards and diagrams.",
	),
	row(
		"docusign",
		"DocuSign",
		"provider_setup",
		"research_legal",
		"Check DocuSign envelopes, agreements, and signature status.",
	),
	row(
		"paypal",
		"PayPal",
		"oauth",
		"crm_commerce",
		"Look up PayPal transactions, invoices, and orders.",
	),
	row(
		"square",
		"Square",
		"oauth",
		"crm_commerce",
		"Access Square payments, orders, and catalog data.",
	),
	row(
		"shopify",
		"Shopify",
		"provider_setup",
		"crm_commerce",
		"Work with Shopify stores, products, and developer tools.",
	),
	row(
		"plaid",
		"Plaid",
		"provider_setup",
		"crm_commerce",
		"Inspect Plaid API usage, diagnostics, and sandbox tools.",
	),
	row(
		"webflow",
		"Webflow",
		"oauth",
		"cloud_hosting",
		"Manage Webflow sites, pages, and CMS collections.",
	),
	row(
		"netlify",
		"Netlify",
		"oauth",
		"cloud_hosting",
		"Manage Netlify sites, deploys, and build settings.",
	),
	row(
		"wix",
		"Wix",
		"oauth",
		"cloud_hosting",
		"Manage Wix sites, content, and business tools.",
	),
	row(
		"grafana-cloud",
		"Grafana Cloud",
		"oauth",
		"data_analytics",
		"Query Grafana dashboards, metrics, logs, and alerts.",
	),
	row(
		"pagerduty",
		"PagerDuty",
		"provider_setup",
		"developer",
		"Inspect PagerDuty incidents, schedules, and on-call alerts.",
	),
	row(
		"snowflake",
		"Snowflake",
		"provider_setup",
		"data_analytics",
		"Query Snowflake data warehouses and Cortex services.",
	),
	row(
		"databricks",
		"Databricks",
		"provider_setup",
		"data_analytics",
		"Query Databricks tables, SQL warehouses, and Genie spaces.",
	),
	row(
		"amplitude",
		"Amplitude",
		"oauth",
		"data_analytics",
		"Analyze Amplitude product charts, cohorts, and events.",
	),
	row(
		"pergamon",
		"Pergamon",
		"oauth",
		"data_analytics",
		"Query Pergamon datasets, releases, webhooks, applications, and API keys via MCP.",
	),
];

export const expandedCatalogue: DesktopPlugin[] = [
	...catalogue,
	...newCuratedCatalogue,
];

type FixtureValidation = "live" | "missing" | "unavailable";
const live = () => "live" as const;

// The fixture substitutes only the composer's stream report. Settings still
// observes and consumes the canonical store's real validation receipt.
export function useFixtureChatValidation(
	sessionId?: string,
	reply: (id: string) => FixtureValidation | Promise<FixtureValidation> = live,
) {
	const ticket = useCanonicalSessionsStore((state) =>
		state.activeSessionId === sessionId && !state.activeDraftKey
			? state.sessionValidationReceipt?.ticket
			: undefined,
	);
	useEffect(() => {
		if (!sessionId || !ticket) return;
		let disposed = false;
		void Promise.resolve(reply(sessionId)).then((outcome) => {
			const store = useCanonicalSessionsStore.getState();
			if (disposed || store.sessionValidationReceipt?.ticket !== ticket) return;
			if (outcome === "missing") store.confirmSessionMissing(sessionId);
			else if (outcome === "live")
				store.confirmSessionLive(sessionId, sessionId);
			else store.endSessionValidation(ticket, "refused");
		});
		return () => {
			disposed = true;
		};
	}, [sessionId, ticket, reply]);
}

export function makeBridge({
	rows = catalogue,
	features = {},
	url = "http://127.0.0.1:1",
	instanceId = "fixture-daemon-1",
	paired = true,
	refused = "",
	installServer = managedRow,
	listFailures = 0,
	servers = [],
	operations: initialOperations = [],
	connectOutcome,
	testOutcome,
	signInOutcome,
	projectServers,
	legacySession,
	settleShelf,
	aida = {},
}: {
	rows?: DesktopPlugin[];
	features?: Record<string, number>;
	url?: string;
	instanceId?: string | null;
	paired?: boolean;
	refused?: string;
	/** Exercise both a recognized install and a same-name, unrelated endpoint. */
	installServer?: typeof managedRow;
	listFailures?: number;
	servers?: McpCatalogRow[];
	operations?: McpCatalogOperation[];
	connectOutcome?: (name: string) => DesktopMcpState;
	testOutcome?: (name: string) => Partial<McpCatalogOperation>;
	/** Optional response behaviour for `login`/`reauth` catalog controls. */
	signInOutcome?: (
		name: string,
		action: "login" | "reauth",
	) =>
		| {
				status: 409;
				code: string;
				message?: string;
		  }
		| Partial<McpCatalogOperation>;
	projectServers?: McpCatalogRow[];
	legacySession?: DesktopMcpState;
	/** The fixture may hold an in-flight reply to model the two GETs racing. */
	settleShelf?: (items: DesktopPlugin[]) => Promise<DesktopPlugin[]>;
	aida?: {
		enabled?: boolean;
		name?: string | null;
		sessionId?: string | null;
		statusRefused?: boolean;
		settleStatus?: (status: DesktopAidaState) => Promise<DesktopAidaState>;
		openRefused?: boolean;
		ensure?: () => Promise<string | null>;
	};
} = {}) {
	const aidaState: DesktopAidaState = {
		enabled: aida.enabled ?? true,
		...(aida.name !== undefined ? { name: aida.name } : {}),
		session_id: aida.sessionId === undefined ? AIDA_SESSION : aida.sessionId,
		paused: false,
		greeted: false,
		greeting_state: "owed",
		// The sidebar opener would greet here. Guided setup must never use it.
		first_run_pending: true,
	};
	let items = structuredClone(rows);
	const global = new Map(
		servers.map((row) => [row.name, structuredClone(row)]),
	);
	const project = new Map(
		projectServers?.map((row) => [row.name, structuredClone(row)]),
	);
	let currentOperations: McpCatalogOperation[] =
		structuredClone(initialOperations);
	let opCounter = 0;
	const listFor = (cwd?: string) =>
		items.map((plugin) =>
			cwd === PROJECT && plugin.server_name && project.has(plugin.server_name)
				? { ...plugin, enabled: false, server_name: null }
				: plugin,
		);
	const catalogFor = (cwd?: string): McpCatalog => ({
		cwd: cwd ?? HOME,
		project_scope_available: cwd === PROJECT,
		global_path: GLOBAL_FILE,
		project_path:
			cwd === PROJECT ? `${PROJECT}/.local-operator/mcp.json` : null,
		status_source: "config",
		session_id: null,
		servers: [
			...new Map([...global, ...(cwd === PROJECT ? project : [])]).values(),
		],
		operations: structuredClone(currentOperations),
	});
	const replaceManaged = (name: string, row?: McpCatalogRow) => {
		items = items.map((plugin) =>
			plugin.server_name === name
				? { ...plugin, installed: false, enabled: false, server_name: null }
				: plugin,
		);
		if (row) global.set(name, row);
		else global.delete(name);
	};
	const requests: DesktopRequest[] = [];
	const streamTargets: string[] = [];
	const ok = (result: unknown) => ({ status: 200, body: { result } });
	let backendStatus = {
		state: "attached",
		url,
		instanceId,
		pairing: { available: paired },
	};
	const statusListeners = new Set<(status: typeof backendStatus) => void>();
	const bridge = {
		backend: {
			getStatus: async () => backendStatus,
			onStatusChange: (listener: (status: typeof backendStatus) => void) => {
				statusListeners.add(listener);
				return () => statusListeners.delete(listener);
			},
		},
		desktop: {
			// The draft probe has no transcript. Close the synthetic prewarm instead
			// of letting the browser renderer fall through to a real SSE request.
			stream: {
				subscribe: (
					{ sessionId }: { sessionId: string },
					listener: (event: DesktopStreamEvent) => void,
				) => {
					streamTargets.push(sessionId);
					queueMicrotask(() => listener({ kind: "end" }));
					return { dispose: () => {} };
				},
			},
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
					case "aida.status":
						return aida.statusRefused
							? { status: 403, body: { detail: { code: "forbidden" } } }
							: ok(
									aida.settleStatus
										? await aida.settleStatus({ ...aidaState })
										: { ...aidaState },
								);
					case "aida.control": {
						if (request.action !== "open")
							throw new Error(
								`Unexpected fixture Aida action: ${request.action}`,
							);
						if (aida.openRefused || !aidaState.enabled) {
							return {
								status: 409,
								body: {
									detail: {
										code: "aida_store_busy",
										text: "The fixture chief of staff could not open the conversation.",
									},
								},
							};
						}
						aidaState.session_id ??= aida.ensure
							? await aida.ensure()
							: AIDA_SESSION;
						const { enabled: _enabled, ...opened } = aidaState;
						return ok(opened);
					}
					case "plugins.list":
						if (listFailures > 0) {
							listFailures -= 1;
							return { status: 403, body: { detail: { code: "forbidden" } } };
						}
						return ok({
							data: {
								items: settleShelf
									? await settleShelf(listFor(request.cwd))
									: listFor(request.cwd),
							},
						});
					case "plugins.install": {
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
						const plugin = items.find((item) => item.id === request.id);
						if (
							global.has(request.id) ||
							(request.cwd === PROJECT && project.has(request.id))
						)
							return { status: 409, body: { detail: { code: "exists" } } };
						global.set(
							request.id,
							installServer(request.id, plugin?.setup_action === "token"),
						);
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
						return ok({ data: { items: listFor(request.cwd) } });
					}
					case "mcp.control":
						if (
							request.control.action === "connect" &&
							request.control.name &&
							connectOutcome
						)
							return ok({ data: connectOutcome(request.control.name) });
						throw new Error(
							`Unexpected session control: ${request.control.action}`,
						);
					case "mcp.catalog": {
						const data = catalogFor(request.cwd);
						if (connectOutcome && request.sessionId) {
							data.status_source = "live";
							data.session_id = request.sessionId;
						}
						return ok({ data });
					}
					case "mcp.catalog.control": {
						const { action, name, scope, url, command, operation_id } =
							request.control;
						if (action === "cancel") {
							currentOperations = currentOperations.map((op) =>
								op.id === operation_id ? { ...op, status: "cancelled" } : op,
							);
							return ok({ data: catalogFor(request.cwd) });
						}
						if (!name) throw new Error(`Missing fixture target for ${action}`);
						if (
							action === "login" ||
							action === "reauth" ||
							(action === "test" && testOutcome)
						) {
							const outcome =
								action === "test"
									? testOutcome?.(name)
									: signInOutcome?.(name, action);
							if (outcome && "code" in outcome && outcome.status === 409) {
								return {
									status: 409,
									body: {
										detail: {
											code: outcome.code,
											message: outcome.message ?? outcome.code,
										},
									},
								};
							}
							const operation: McpCatalogOperation = {
								id: `op-fixture-${++opCounter}`,
								name,
								action,
								status: "running",
								created_at: Date.now() / 1000,
								credential_removed: false,
								...(action === "test"
									? {}
									: {
											browser_opened: true,
											authorization_url: `https://auth.test.invalid/${name}`,
										}),
								...(outcome && !("code" in outcome) ? outcome : {}),
							};
							currentOperations = [
								...currentOperations.filter((op) => op.id !== operation.id),
								operation,
							];
							return ok({
								data: { ...catalogFor(request.cwd), operation },
							});
						}
						if (action === "add") {
							const local = command !== undefined;
							const inProject = scope === "project" && request.cwd === PROJECT;
							const added = mcpRow(name, {
								transport: local ? "local_command" : "remote_url",
								endpoint: {
									command: command ?? null,
									url: url ?? null,
									endpoint_redacted: false,
								},
								...(inProject
									? {
											scope: "project",
											project_cwd: PROJECT,
											source: {
												kind: "local-operator",
												path: `${PROJECT}/.local-operator/mcp.json`,
												editable: true,
												owned_scope: "project",
											},
										}
									: {}),
							});
							(inProject ? project : global).set(name, added);
						} else if (action === "remove" && request.control.confirmed) {
							if (scope === "project" && request.cwd === PROJECT)
								project.delete(name);
							else if (scope === "global") replaceManaged(name);
						} else if (action !== "test") {
							throw new Error(`Unexpected fixture MCP control: ${action}`);
						}
						return ok({ data: catalogFor(request.cwd) });
					}
					case "mcp.catalog.credentials": {
						const targetMap =
							request.cwd === PROJECT && project.has(request.name)
								? project
								: global;
						const existing = targetMap.get(request.name);
						if (existing) {
							targetMap.set(request.name, {
								...existing,
								status: "connected",
								status_basis: "probe",
								tool_count: 5,
								tool_count_basis: "probe",
								actions: ["test", "set_key", "remove"],
							});
						}
						return ok({
							data: {
								catalog: catalogFor(request.cwd),
								code: "saved",
								failed_ids: [],
							},
						});
					}
					case "mcp.list":
						return ok({
							data: structuredClone(
								legacySession ?? { servers: [], operations: [] },
							),
						});
					case "sessions.list":
						return ok({ sessions: [], truncated: false });
					case "sessions.get":
						return ok({
							payload: {
								frontend: {
									snapshot: { cwd: projectServers ? PROJECT : HOME },
								},
							},
						});
					default:
						throw new Error(`Unexpected fixture request: ${request.op}`);
				}
			},
		},
	};
	return {
		bridge,
		requests,
		streamTargets,
		replaceManaged,
		setOperations: (next: McpCatalogOperation[]) => {
			currentOperations = structuredClone(next);
		},
		setAidaSession: (sessionId: string | null) => {
			aidaState.session_id = sessionId;
		},
		switchBackend: (
			nextUrl: string,
			nextInstance = backendStatus.instanceId,
		) => {
			backendStatus = {
				...backendStatus,
				url: nextUrl,
				instanceId: nextInstance,
			};
			for (const listener of statusListeners) listener(backendStatus);
		},
	};
}
