import { t } from "@shared/i18n";
import type { Meta, StoryObj } from "@storybook/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type FC, useLayoutEffect, useRef, useState } from "react";
import type {
	TeamBridgeAlertMeta,
	TeamBridgeMessage,
	TeamBridgeVisual,
} from "../../../../shared/team-bridge-contract";
import {
	TeamBridgeAlertActionsContext,
	TeamBridgeAlertCard,
} from "./team-bridge-alert-card";
import { teamBridgeAlertCard } from "./team-bridge-alert-model";
import { TeamBridgeConversationMenu } from "./team-bridge-conversation-menu";
import {
	menuConversation,
	menuSectionsFor,
} from "./team-bridge-conversation-menu.fixtures";
import {
	TeamBridgeMessageList,
	TeamBridgeMessageSkeleton,
} from "./team-bridge-message-list";
import { TeamBridgeResponderDialog } from "./team-bridge-responder-dialog";

/*
 * TEAM INTEGRATIONS ALERT CARDS (6-zone incident triage layout; RFC §10
 * items 3-4; D1/D2/D5; U1). Fixtures use real `RenderRoot` bodies matching
 * production Datadog, Alertmanager, and Generic webhook traffic.
 */

const at = (minute: number) =>
	new Date(Date.UTC(2026, 10, 21, 19, minute)).toISOString();
const DATADOG = "iap_5f0c2b9e4d7a41c3a1e2b3c4d5e6f708";
const ALERTMANAGER = "iap_8a2d4f1c9b3e4012a9c8d7e6f5a4b3c2";
const GENERIC = "iap_1c3e5a7b9d2f4860a1b2c3d4e5f60718";

const CLM_COMPOSITE_BODY = [
	"[SEV2] FIRING · Datadog",
	"\\[Triggered\\] \\[clm-svc\\]\\[prod-2\\]\\[P2\\] CLM screening pipeline dead-letter and discard",
	"Production screening work is stuck in a dead-letter queue, approaching expiry, or being discarded above its expected rate.",
	"",
	"This composite is the only notification owner for nine child signals, in two groups.",
	"",
	"Queues, meaning a request, result or job is stuck and on a 14-day clock:",
	"\\- sustained visible messages in \\`clm-screening-results-2-prod-dlq\\`",
	"change=eng-3064 · env=prod · incident=eng-3064 · infra=aws · managed\\_by=gitlab · managed\\_key=clm-svc-prod-2-screening-pipeline-dlq-composite · rollout=prod-2 · service=clm-svc · severity=p2 · signal=screening\\_pipeline\\_dlq · team=backend",
	"Links: us3.datadoghq.com",
].join("\n");

const DLQ_RESOLVED_BODY = [
	"[SEV1] FIRING · Alertmanager",
	"Prod2SqsDlqCritical",
	"Critical SQS DLQ depth or expiry risk on vector-x1a-dlq",
	"alertname=Prod2SqsDlqCritical · cluster=eks-cluster-prod-2 · dimension\\_QueueName=vector-x1a-dlq · environment=prod-2 · minerva\\_alert=true · namespace=backend-services · prometheus=observability/prometheus-prometheus · service=vector-x1a-dlq · severity=critical",
].join("\n");

const CPU_THROTTLING_GROUPED_BODY = [
	"[SEV2] FIRING · Alertmanager · 2 alerts",
	"Prod2ContainerCpuThrottlingHigh",
	"Container backend-services/article-search-body-pack-brake-5cd9f79968-2wdhz \\(permit-renewer\\) CPU throttling \\>50%",
	"alertname=Prod2ContainerCpuThrottlingHigh · cluster=eks-cluster-prod-2 · environment=prod-2 · minerva\\_alert=true · namespace=backend-services · pod=article-search-body-pack-brake-5cd9f79968-2wdhz · prometheus=observability/prometheus-prometheus · severity=sev2",
].join("\n");

const CRONJOB_BODY = [
	"[SEV2] FIRING · Datadog",
	"\\[Triggered\\] \\[sanctions-governance\\]\\[prod-2\\]\\[P2\\]\\[infra\\] Governance ingest has not succeeded for four hours",
	"\u{1F534} Governance ingest has not succeeded in over four hours. Action needed: new notices are not reaching the workbook.",
	"What to do: check the newest \\`internal-jobs-sanctions-governance-ingest-cronjob\\` Job. Runbook: gitlab.com",
	"",
	"@\u2060webhook-minerva-radient-team-bridge-alerts-prod",
	"",
	"\\[\\!\\[Metric Graph\\]\\(us3.datadoghq.com\\)\\]\\(us3.datadoghq.com\\)",
	"",
	"\\*\\*kubernetes\\_state.cronjob.duration\\_since\\_last\\_successful\\*\\* over \\*\\*kube\\_cluster\\_name:eks-cluster-prod-2,kube\\_cronjob:internal-jobs-sanctions-governance-ingest-cronjob,kube\\_namespace:backend-services\\*\\* was \\*\\*\\> 14400.0\\*\\* at all times during the \\*\\*last 15m\\*\\*.",
	"",
	"The monitor was last triggered at Wed Dec 16 2026 14:00:37 UTC.",
	"",
	"\\- - -",
	"",
	"\\[\\[Monitor Status\\]\\(us3.datadoghq.com\\)\\] · \\[\\[Edit Monitor\\]\\(us3.datadoghq.com\\)\\] · \\[\\[Related Logs\\]\\(us3.datadoghq.com\\)\\]",
	"env=prod · feature=sanctions-governance · infra=k8 · kube\\_cluster\\_name=eks-cluster-prod-2 · kube\\_cronjob=internal-jobs-sanctions-governance-ingest-cronjob · kube\\_namespace=backend-services · managed\\_by=gitlab · managed\\_key=sanctions-governance-prod-2-ingest-no-success · rollout=prod-2 · service=internal-jobs · severity=p2 · signal=no\\_successful\\_run · stage=ingest · team=backend",
	"Links: us3.datadoghq.com",
].join("\n");

const SCRAPER_LOG_MONITOR_BODY = [
	"[SEV3] FIRING · Datadog",
	"\\[P3\\] \\[Triggered on \\{@\u2060incident\\_id:03b03686d015819119ac51fad4a6b909b7205103b21fb1c836606eaa2eb7380c\\}\\] \\[scraper-jobs\\]\\[prod\\]\\[P3\\] general\\_daily scraper failures or source-unavailable errors",
	"\u{1F534} General-daily scraper scraper\\_sanctions\\_ca\\_facfo failed. Action needed: fix the scraper or confirm the source is back.",
	"What to do: check its Sentinel assessment in Nexus \\(nexus.gominerva.com\\). Runbook: gitlab.com",
	"",
	"@\u2060webhook-minerva-radient-team-bridge-alerts-scrapers",
	"",
	"The \\*\\*max of \\\\@\u2060monitor\\_state\\*\\* in the last \\*\\*5m\\*\\* was more than \\*\\*0\\*\\* for the monitored logs query: \\*\\*\\[\\`\\(service:scraper-jobs env:prod\\)\\`\\]\\(us3.datadoghq.com\\)\\*\\*",
	"",
	"The monitor was last triggered at Thu Dec 17 2026 17:04:27 UTC.",
	"env=prod · feature=sanctions-governance · incident\\_id=03b03686d015819119ac51fad4a6b909b7205103b21fb1c836606eaa2eb7380c · priority=p3 · rollout=prod-2 · scraper\\_group=general\\_daily · service=scraper-jobs · severity=p3 · signal=scraper\\_failure\\_lifecycle · team=backend",
	"Links: us3.datadoghq.com",
].join("\n");

const SPARSE_GENERIC_BODY = [
	"[SEV2] FIRING · Generic",
	"\\[Database Migration\\] Lock wait timeout on /v1/items/\\[id\\]",
	"Primary writer waited \\>30s on table orders.",
].join("\n");

const baseMeta: TeamBridgeAlertMeta = {
	incident_key: "7a3c9f12b84e5d06a1c4e1",
	app_id: DATADOG,
	app_name: "Datadog",
	source: "datadog",
	severity: "sev1",
	status: "firing",
	fire_count: 3,
	first_fired_at: at(2),
	last_fired_at: at(12),
	/* The hub clamps this to >= 1 on every root: 1 is a single alert (R1). */
	grouped_count: 1,
	labels: [
		{ key: "service", value: "scraper-api" },
		{ key: "env", value: "prod" },
		{ key: "rollout", value: "prod-2" },
		{ key: "region", value: "ca-central-1" },
		{ key: "team", value: "data" },
	],
	links: [
		{
			label: "Datadog",
			host: "us3.datadoghq.com",
			url: "https://us3.datadoghq.com/monitors/81234",
		},
		{
			label: "Runbook",
			host: "github.com",
			url: "https://github.com/radient-ml/radient-infra/blob/main/docs/runbook.md",
		},
	],
};

const alert = (
	meta: Partial<TeamBridgeAlertMeta>,
	extra: Partial<TeamBridgeMessage> = {},
): TeamBridgeMessage => ({
	id: "bcmsg_alert_root",
	conversation_id: "bcv_alerts_prod",
	seq: 1,
	sender: {
		account_id: DATADOG,
		kind: "integration",
		display_label: "Datadog",
	},
	body: [
		"[SEV1] FIRING · Datadog",
		"\\[Triggered\\] \\[scraper-api\\]\\[prod-2\\]\\[P1\\] scraper-api p99 latency above 2s",
		"Error rate on \\`/v1/ingest\\` rose from 0.2% to 4.1% after the 18:55 deploy.",
		"env=prod · region=ca-central-1 · rollout=prod-2 · service=scraper-api · team=data",
		"Links: us3.datadoghq.com, github.com",
	].join("\n"),
	origin: "integration",
	created_at: at(2),
	reply_count: 4,
	last_reply_at: at(9),
	reply_participants: ["Aida", "Ada"],
	alert_meta: { ...baseMeta, ...meta },
	...extra,
});

const claimed = {
	state: "held",
	holder_kind: "agent",
	holder_name: "Aida",
	owner_name: "Ada Okafor",
	updated_at: at(11),
	lease_expires_at: at(21),
};

const clmCompositeMessage = alert(
	{
		incident_key: "d49bf3104c8a9e2fb7a0d478",
		severity: "sev2",
		fire_count: 1,
		labels: [
			{ key: "change", value: "eng-3064" },
			{ key: "env", value: "prod" },
			{ key: "incident", value: "eng-3064" },
			{ key: "infra", value: "aws" },
			{ key: "managed_by", value: "gitlab" },
			{
				key: "managed_key",
				value: "clm-svc-prod-2-screening-pipeline-dlq-composite",
			},
			{ key: "rollout", value: "prod-2" },
			{ key: "service", value: "clm-svc" },
			{ key: "severity", value: "p2" },
			{ key: "signal", value: "screening_pipeline_dlq" },
			{ key: "team", value: "backend" },
		],
		links: [
			{
				label: "Datadog",
				host: "us3.datadoghq.com",
				url: "https://us3.datadoghq.com/monitors/123",
			},
			{
				label: "Runbook",
				host: "gitlab.com",
				url: "https://gitlab.com/minervaai/runbooks/-/blob/main/clm-dlq.md",
			},
		],
		claim_summary: claimed,
	},
	{ id: "bcmsg_clm_composite", body: CLM_COMPOSITE_BODY },
);

const dlqResolvedMessage = alert(
	{
		incident_key: "a81f2c904e7b6d1103c9f2a4",
		app_id: ALERTMANAGER,
		app_name: "Alertmanager",
		source: "alertmanager",
		severity: "sev1",
		status: "resolved",
		fire_count: 1,
		resolved_at: at(24),
		labels: [
			{ key: "alertname", value: "Prod2SqsDlqCritical" },
			{ key: "cluster", value: "eks-cluster-prod-2" },
			{ key: "dimension_QueueName", value: "vector-x1a-dlq" },
			{ key: "environment", value: "prod-2" },
			{ key: "minerva_alert", value: "true" },
			{ key: "namespace", value: "backend-services" },
			{ key: "prometheus", value: "observability/prometheus-prometheus" },
			{ key: "service", value: "vector-x1a-dlq" },
			{ key: "severity", value: "critical" },
		],
		links: [
			{
				label: "Alertmanager",
				host: "alerts.gominerva.com",
				url: "https://alerts.gominerva.com/#/alerts",
			},
		],
	},
	{
		id: "bcmsg_dlq_resolved",
		sender: {
			account_id: ALERTMANAGER,
			kind: "integration",
			display_label: "Alertmanager",
		},
		body: DLQ_RESOLVED_BODY,
	},
);

const cpuGroupedMessage = alert(
	{
		incident_key: "b92e41a77c50d83f12ab6e90",
		app_id: ALERTMANAGER,
		app_name: "Alertmanager",
		source: "alertmanager",
		severity: "sev2",
		status: "firing",
		fire_count: 1,
		grouped_count: 2,
		labels: [
			{ key: "alertname", value: "Prod2ContainerCpuThrottlingHigh" },
			{ key: "cluster", value: "eks-cluster-prod-2" },
			{ key: "environment", value: "prod-2" },
			{ key: "minerva_alert", value: "true" },
			{ key: "namespace", value: "backend-services" },
			{
				key: "pod",
				value: "article-search-body-pack-brake-5cd9f79968-2wdhz",
			},
			{ key: "prometheus", value: "observability/prometheus-prometheus" },
			{ key: "severity", value: "sev2" },
		],
		links: [
			{
				label: "Dashboard",
				host: "grafana.gominerva.com",
				url: "https://grafana.gominerva.com/d/k8s-cpu",
			},
			{
				label: "Silence",
				host: "alerts.gominerva.com",
				url: "https://alerts.gominerva.com/#/silences/new",
			},
		],
	},
	{
		id: "bcmsg_cpu_grouped",
		sender: {
			account_id: ALERTMANAGER,
			kind: "integration",
			display_label: "Alertmanager",
		},
		body: CPU_THROTTLING_GROUPED_BODY,
	},
);

const cronjobMessage = alert(
	{
		incident_key: "c73d18e29f0a4b61e5c2a910",
		severity: "sev2",
		fire_count: 2,
		labels: [
			{ key: "env", value: "prod" },
			{ key: "feature", value: "sanctions-governance" },
			{ key: "infra", value: "k8" },
			{ key: "kube_cluster_name", value: "eks-cluster-prod-2" },
			{
				key: "kube_cronjob",
				value: "internal-jobs-sanctions-governance-ingest-cronjob",
			},
			{ key: "kube_namespace", value: "backend-services" },
			{ key: "managed_by", value: "gitlab" },
			{
				key: "managed_key",
				value: "sanctions-governance-prod-2-ingest-no-success",
			},
			{ key: "rollout", value: "prod-2" },
			{ key: "service", value: "internal-jobs" },
			{ key: "severity", value: "p2" },
			{ key: "signal", value: "no_successful_run" },
			{ key: "stage", value: "ingest" },
			{ key: "team", value: "backend" },
		],
		links: [
			{
				label: "Datadog",
				host: "us3.datadoghq.com",
				url: "https://us3.datadoghq.com/monitors/456",
			},
		],
	},
	{ id: "bcmsg_cronjob", body: CRONJOB_BODY },
);

const scraperLogMessage = alert(
	{
		incident_key:
			"03b03686d015819119ac51fad4a6b909b7205103b21fb1c836606eaa2eb7380c",
		severity: "sev3",
		fire_count: 1,
		labels: [
			{ key: "env", value: "prod" },
			{ key: "feature", value: "sanctions-governance" },
			{
				key: "incident_id",
				value:
					"03b03686d015819119ac51fad4a6b909b7205103b21fb1c836606eaa2eb7380c",
			},
			{ key: "priority", value: "p3" },
			{ key: "rollout", value: "prod-2" },
			{ key: "scraper_group", value: "general_daily" },
			{ key: "service", value: "scraper-jobs" },
			{ key: "severity", value: "p3" },
			{ key: "signal", value: "scraper_failure_lifecycle" },
			{ key: "team", value: "backend" },
		],
		links: [
			{
				label: "Datadog",
				host: "us3.datadoghq.com",
				url: "https://us3.datadoghq.com/monitors/789",
			},
		],
	},
	{ id: "bcmsg_scraper_log", body: SCRAPER_LOG_MONITOR_BODY },
);

const sparseGenericMessage = alert(
	{
		incident_key: "e509b1c23d4f6a87",
		app_id: GENERIC,
		app_name: "Generic",
		source: "generic",
		severity: "sev2",
		fire_count: 1,
		labels: [],
		links: [],
	},
	{
		id: "bcmsg_sparse_generic",
		sender: {
			account_id: GENERIC,
			kind: "integration",
			display_label: "Generic",
		},
		body: SPARSE_GENERIC_BODY,
	},
);

const ListFrame: FC<{
	messages: TeamBridgeMessage[];
	width?: number;
	/** False: a reader whose own agent is not in the channel (no entry). */
	responders?: boolean;
}> = ({ messages, width = 760, responders = true }) => {
	const [client] = useState(() => new QueryClient());
	return (
		<QueryClientProvider client={client}>
			<TeamBridgeAlertActionsContext.Provider
				value={{
					onResponders: responders ? () => {} : undefined,
				}}
			>
				{/* `bg-canvas`: the channel timeline's real ground. */}
				<div
					className="flex flex-col bg-canvas py-3 text-ink"
					style={{ width }}
				>
					<TeamBridgeMessageList
						messages={messages}
						labelFor={(sender) => sender.display_label}
						onReply={() => {}}
						tenantId="tnt_story"
						arrivalsEnabled={false}
					/>
				</div>
			</TeamBridgeAlertActionsContext.Provider>
		</QueryClientProvider>
	);
};

const meta = {
	title: "Team Bridge/Alert cards",
	component: ListFrame,
	parameters: { layout: "centered" },
} satisfies Meta<typeof ListFrame>;
export default meta;
type Story = StoryObj<typeof meta>;

/* Today's hub: a firing sev1 with no claim block. */
export const SingleFiring: Story = { args: { messages: [alert({})] } };

export const Claimed: Story = {
	args: { messages: [alert({ claim_summary: claimed })] },
};

/* This is status only: the hub's waiting flag cannot supply a local ask. */
export const WaitingForOwnerApproval: Story = {
	args: {
		messages: [
			alert({ claim_summary: { ...claimed, waiting_approval: true } }),
		],
	},
};

/* Design-only preview: #465 has no wire state for escalation. */
export const Escalated: Story = {
	args: { messages: [] },
	render: () => {
		const message = alert({ claim_summary: claimed });
		const card = teamBridgeAlertCard(message);
		if (!card || card.claim.kind !== "claimed") {
			throw new Error("Escalated preview requires a held alert fixture");
		}
		return (
			<div className="w-[760px] bg-canvas p-3">
				<TeamBridgeAlertCard
					card={{ ...card, claim: { ...card.claim, kind: "escalated" } }}
					onResponders={() => {}}
				/>
			</div>
		);
	},
};

export const Resolved: Story = {
	args: {
		messages: [
			alert({
				status: "resolved",
				resolved_at: at(24),
				claim_summary: claimed,
			}),
		],
	},
};

/* Production scenarios from real `#alerts-prod` & `#alerts-scrapers` traffic. */
export const DatadogClmComposite: Story = {
	args: { messages: [clmCompositeMessage] },
};

export const AlertmanagerDlqResolved: Story = {
	args: { messages: [dlqResolvedMessage] },
};

export const AlertmanagerGroupedBatch: Story = {
	args: { messages: [cpuGroupedMessage] },
};

export const DatadogSanctionsCronjob: Story = {
	args: { messages: [cronjobMessage] },
};

export const DatadogScraperLogMonitor: Story = {
	args: { messages: [scraperLogMessage] },
};

export const SparseUnstructured: Story = {
	args: { messages: [sparseGenericMessage] },
};

/* Expanded inline well showing full sanitized prose + prioritized labels + Incident ID. */
export const ExpandedDetails: Story = {
	args: { messages: [] },
	render: () => {
		const card = teamBridgeAlertCard(cronjobMessage);
		if (!card)
			throw new Error("ExpandedDetails requires a valid alert fixture");
		return (
			<div className="w-[760px] bg-canvas p-3">
				<TeamBridgeAlertCard
					card={card}
					defaultExpanded
					onResponders={() => {}}
				/>
			</div>
		);
	},
};

/* A burst grouped under one card: worst severity raised to sev1, "N alerts,
   M resolved" (C2 on agent-server #463). */
export const GroupCardEscalated: Story = {
	args: {
		messages: [
			alert(
				{
					storm: true,
					grouped_count: 6,
					group_resolved_count: 2,
					severity: "sev1",
					fire_count: 1,
					labels: [],
					links: [],
					incident_key: "",
					claim_summary: claimed,
				},
				{
					body: "[STORM] Alert burst in this channel. New alerts from Datadog are grouped in this thread until none arrive for 5 minutes, all of them resolve, or 1 hour passes.",
				},
			),
		],
	},
};

/* Error state: a malformed `alert_meta` costs the card, not the message: the
   row falls back to the app's plain post. */
export const MalformedMetaFallsBack: Story = {
	args: { messages: [alert({}, { alert_meta: undefined })] },
};

/* Empty state: the channel before any alert arrives. */
export const EmptyChannel: Story = {
	args: { messages: [] },
	render: () => (
		<div className="flex w-[760px] flex-col bg-canvas text-ink">
			<p className="mt-auto px-5 py-6 text-[13px] text-ink-muted">
				{t("ui.teamBridge.thread.empty")}
			</p>
		</div>
	),
};

/* Loading state: the timeline skeleton every conversation shows first. */
export const Loading: Story = {
	args: { messages: [] },
	render: () => (
		<div className="flex w-[760px] flex-col bg-canvas p-5 text-ink">
			<TeamBridgeMessageSkeleton label={t("ui.teamBridge.list.loading")} />
		</div>
	),
};

/* Narrow threads (D2): every zone wraps cleanly at 360px and 320px. */
export const Narrow: Story = {
	args: { width: 360, messages: [clmCompositeMessage] },
};
export const Narrow320: Story = {
	args: { width: 320, messages: [cronjobMessage] },
};
export const Narrow320Resolved: Story = {
	args: { width: 320, messages: [dlqResolvedMessage] },
};

/* A reader whose own agent is not in #alerts-prod, on a card with no links:
   Zone 6 has nothing to hold, so it is not drawn (D3). */
export const NoActions: Story = {
	args: {
		responders: false,
		messages: [alert({ links: [] })],
	},
};

/*
 * 0px REFLOW (D1): the same card in every claim state, side by side, with the
 * measured card height printed under each. The heights must be equal; the
 * numbers come from `getBoundingClientRect` after layout, in this frame.
 */
const claimStates: [string, TeamBridgeAlertMeta["claim_summary"]][] = [
	["unreported", undefined],
	["unclaimed", { state: "released" }],
	["claimed", claimed],
	["waiting", { ...claimed, waiting_approval: true }],
];
const ReflowFrame: FC = () => {
	const ref = useRef<HTMLDivElement>(null);
	const [heights, setHeights] = useState<string[]>([]);
	useLayoutEffect(() => {
		const cards = ref.current?.querySelectorAll("[data-alert-card]") ?? [];
		setHeights(
			Array.from(cards).map(
				(card) => `${card.getBoundingClientRect().height.toFixed(2)}px`,
			),
		);
	}, []);
	return (
		<div ref={ref} className="flex flex-col gap-1">
			<ListFrame
				width={620}
				messages={claimStates.map(([name, summary], index) =>
					alert(
						{ claim_summary: summary },
						{
							id: `bcmsg_${name}`,
							seq: index + 1,
							created_at: at(2 + index * 10),
						},
					),
				)}
			/>
			<output
				data-reflow-heights={heights.join(",")}
				className="font-mono text-ink-muted text-meta"
			>
				{claimStates
					.map(([name], i) => `${name}=${heights[i] ?? "?"}`)
					.join("  ")}
			</output>
		</div>
	);
};
export const ClaimStatesShareOneHeight: Story = {
	args: { messages: [] },
	render: () => <ReflowFrame />,
};

export const ResponderDialog: Story = {
	args: { messages: [] },
	render: () => (
		<TeamBridgeResponderDialog
			open
			channelName="alerts-prod"
			agentName="Aida"
			onClose={() => {}}
		/>
	),
};

/*
 * The conversation menu on #alerts-prod with both Team Integrations entries:
 * "Manage apps…" (the reader may manage integrations) and "Alert responder…"
 * (the reader's own agent is an active member).
 */
export const ChannelMenuWithIntegrations: Story = {
	args: { messages: [] },
	render: () => {
		const conversation = menuConversation({
			name: "alerts-prod",
			can_manage_integrations: true,
		});
		const base = menuSectionsFor(conversation, { integrations: true });
		return (
			<div className="flex h-[620px] w-[420px] justify-end bg-surface p-4 text-ink">
				<TeamBridgeConversationMenu
					sections={base}
					conversation={{ notify: "all", muted: false }}
					agentNotify="all"
					handlers={{
						onNotifyChange: () => {},
						onAgentNotifyChange: () => {},
						onViewMembers: () => {},
						onAddMembers: () => {},
						onJoin: () => {},
						onOwnAgent: () => {},
						onLeave: () => {},
						onArchive: () => {},
						onManageApps: () => {},
						onResponder: () => {},
					}}
					defaultOpen
				/>
			</div>
		);
	},
};

/*
 * PHASE 2 ALERT & INTEGRATION VISUALS STORIES (Unified Spec §5).
 * Covers all 4 visual families (`timeseries`, `threshold` B1/B2, `bar`,
 * `metrics`), off-scale protection, sparse/gapped series, resolved
 * de-escalation, multi-visual folding (Zone 4), narrow 320px matrix,
 * keyboard/tooltip interaction, RTL Urdu, H3 bodyWithheld, and 0px claim reflow.
 */

const tsStep = (startMinute: number, count: number) =>
	Array.from({ length: count }, (_, i) => at(startMinute + i * 2));

const latencySpikeVisual: TeamBridgeVisual = {
	kind: "timeseries",
	title: "HTTP p99 latency",
	subtitle: "/v1/search-sync",
	unit: "s",
	window: "20m",
	timestamps: tsStep(0, 11),
	series: [
		{
			label: "p99",
			values: [1.8, 2.1, 2.3, 3.2, 4.6, 6.1, 8.9, 10.4, 11.8, 12.1, 12.4],
		},
	],
	thresholds: [
		{ level: "warning", value: 4, operator: ">" },
		{ level: "critical", value: 8, operator: ">" },
	],
	current_value: 12.4,
	breached_level: "critical",
};

const offScaleCriticalVisual: TeamBridgeVisual = {
	kind: "timeseries",
	title: "Work-queue projection removals",
	unit: "count",
	window: "1h",
	timestamps: tsStep(0, 8),
	series: [
		{
			label: "Removals/hr",
			values: [4, 7, 11, 16, 22, 31, 39, 44],
		},
	],
	thresholds: [
		{ level: "warning", value: 25, operator: ">" },
		{ level: "critical", value: 250_000, operator: ">" },
	],
	current_value: 44,
	breached_level: "warning",
};

const multiSeriesGapsVisual: TeamBridgeVisual = {
	kind: "timeseries",
	title: "Cluster ingress error rate by AZ",
	unit: "%",
	window: "30m",
	timestamps: tsStep(0, 10),
	series: [
		{
			label: "ca-central-1a",
			values: [0.4, 0.5, 1.2, null, null, 3.8, 4.9, 5.4, 5.1, 5.6],
		},
		{
			label: "ca-central-1b",
			values: [0.3, 0.4, 0.7, 1.1, 1.9, 2.3, null, 2.8, 3.1, 2.9],
		},
		{
			label: "ca-central-1d",
			values: [0.2, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 0.9, 0.7, 0.8],
		},
	],
	thresholds: [{ level: "critical", value: 5, operator: ">" }],
	current_value: 5.6,
	breached_level: "critical",
};

const sparseCloudWatchVisual: TeamBridgeVisual = {
	kind: "timeseries",
	title: "5XXError rate spike (2 of 5 datapoints)",
	unit: "%",
	sparse: true,
	timestamps: [at(10), at(14), at(18)],
	series: [{ label: "ALB 5XX", values: [6.2, 7.4, 8.5] }],
	thresholds: [{ level: "critical", value: 5, operator: ">" }],
	current_value: 8.5,
	breached_level: "critical",
};

const bulletGaugeVisual: TeamBridgeVisual = {
	kind: "threshold",
	title: "Container memory utilization",
	metric: "container_memory_working_set_bytes",
	unit: "%",
	window: "10m",
	min: 0,
	max: 100,
	current_value: 94.2,
	breached_level: "critical",
	thresholds: [
		{ level: "warning", value: 80, operator: ">" },
		{ level: "critical", value: 90, operator: ">" },
	],
};

const ruleOnlySingleVisual: TeamBridgeVisual = {
	kind: "threshold",
	title: "HTTP p99 latency",
	unit: "s",
	window: "15m",
	breached_level: "critical",
	thresholds: [{ level: "critical", value: 8, operator: ">" }],
};

const ruleOnlyTwoStageVisual: TeamBridgeVisual = {
	kind: "threshold",
	title: "work-queue projection rows removed by the reconciler",
	metric: "clm.reconciler.rows_deleted",
	unit: "count",
	window: "1h",
	breached_level: "warning",
	thresholds: [
		{ level: "warning", value: 25, operator: ">" },
		{ level: "critical", value: 250_000, operator: ">" },
	],
};

const breakdownSemanticVisual: TeamBridgeVisual = {
	kind: "bar",
	title: "Node disk utilization across EKS pool",
	unit: "%",
	orientation: "horizontal",
	palette: "semantic",
	min: 0,
	max: 100,
	thresholds: [
		{ level: "warning", value: 75, operator: ">" },
		{ level: "critical", value: 85, operator: ">" },
	],
	items: [
		{ label: "ip-10-0-14-88", value: 93.4 },
		{ label: "ip-10-0-18-12", value: 88.1 },
		{ label: "ip-10-0-11-45", value: 79.5 },
		{ label: "ip-10-0-15-03", value: 64.2 },
		{ label: "ip-10-0-19-77", value: 58.0 },
		{ label: "ip-10-0-12-91", value: 49.6 },
		{ label: "ip-10-0-16-24", value: 41.3 },
		{ label: "ip-10-0-17-50", value: 33.8 },
	],
};

const breakdownCategoricalVisual: TeamBridgeVisual = {
	kind: "bar",
	title: "Failed requests by upstream route",
	unit: "count",
	orientation: "horizontal",
	palette: "categorical",
	items: [
		{ label: "/v1/search-sync", value: 412 },
		{ label: "/v1/entities/resolve", value: 289 },
		{ label: "/v1/watchlists/screen", value: 164 },
		{ label: "/v1/adverse-media", value: 92 },
	],
};

const metricsStripVisual: TeamBridgeVisual = {
	kind: "metrics",
	title: "Ingest service health snapshot",
	window: "5m",
	stats: [
		{
			label: "Error rate",
			value: 4.1,
			unit: "%",
			delta: 3.9,
			delta_label: "vs baseline",
			tone: "danger",
		},
		{
			label: "p99 latency",
			value: 12.4,
			unit: "s",
			delta: 4.4,
			tone: "warning",
		},
		{ label: "Affected pods", value: 6, unit: "count" },
		{ label: "DLQ depth", value: 1420, unit: "count", delta: 310 },
	],
};

export const VisualTimeseriesLatencySpike: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev1",
					title: "Core search p99 latency spike",
					summary: "Elevated tail latency after the 18:55 canary rollout.",
					visuals: [latencySpikeVisual],
				},
				{ id: "bcmsg_vis_ts_spike" },
			),
		],
	},
};

export const VisualTimeseriesOffScaleCritical: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev2",
					title: "Reconciler removals above warning tier",
					summary:
						"Warning tier breached while critical ceiling sits far off scale.",
					visuals: [offScaleCriticalVisual],
				},
				{ id: "bcmsg_vis_ts_offscale" },
			),
		],
	},
};

export const VisualTimeseriesMultiSeriesAndGaps: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev1",
					title: "Ingress error rate & sparse CloudWatch datapoints",
					summary:
						"Multi-series plot with null gaps paired with sparse M-of-N CloudWatch markers.",
					visuals: [multiSeriesGapsVisual, sparseCloudWatchVisual],
				},
				{ id: "bcmsg_vis_ts_multi" },
			),
		],
	},
};

export const VisualTimeseriesResolved: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev1",
					status: "resolved",
					resolved_at: at(24),
					claim_summary: claimed,
					title: "Core search p99 latency spike",
					summary: "Latency returned below threshold after rollback.",
					visuals: [latencySpikeVisual],
				},
				{ id: "bcmsg_vis_ts_resolved" },
			),
		],
	},
};

export const VisualThresholdBulletGauge: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev1",
					title: "entity-resolution-svc memory saturation",
					summary:
						"Working set approached container limit during batch index load.",
					visuals: [bulletGaugeVisual],
				},
				{ id: "bcmsg_vis_bullet" },
			),
		],
	},
};

export const VisualThresholdRuleOnly: Story = {
	args: {
		messages: [
			alert(
				{
					app_id: ALERTMANAGER,
					app_name: "Alertmanager",
					source: "alertmanager",
					severity: "sev2",
					title: "Prod2CoreSvcHighLatencyP99",
					summary: "[core][prod-2][P2] HTTP p99 latency >8s for 15m",
					visuals: [ruleOnlySingleVisual],
				},
				{ id: "bcmsg_vis_rule_single", seq: 1 },
			),
			alert(
				{
					severity: "sev3",
					title: "Work-queue projection rows removed by the reconciler",
					summary: "The work-queue reconciler DELETED work_items rows.",
					visuals: [ruleOnlyTwoStageVisual],
				},
				{ id: "bcmsg_vis_rule_twostage", seq: 2, created_at: at(5) },
			),
		],
	},
};

export const VisualBreakdownWithThreshold: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev2",
					title: "EKS node disk pressure across worker pool",
					summary: "Two nodes crossed the 85% critical threshold.",
					visuals: [breakdownSemanticVisual, breakdownCategoricalVisual],
				},
				{ id: "bcmsg_vis_bar" },
			),
		],
	},
};

export const VisualMetricsStrip: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev1",
					title: "Ingest service degraded",
					summary:
						"Error rate and tail latency spiked across six pods in prod-2.",
					visuals: [metricsStripVisual],
				},
				{ id: "bcmsg_vis_metrics" },
			),
		],
	},
};

export const VisualPrimaryPlusSecondary: Story = {
	args: { messages: [] },
	render: () => {
		const message = alert(
			{
				severity: "sev1",
				title: "Multi-visual incident with overflow folded in Zone 4",
				summary:
					"Primary timeseries and secondary metrics render inline; visuals 2..3 fold into expanded details.",
				visuals: [
					latencySpikeVisual,
					metricsStripVisual,
					breakdownCategoricalVisual,
					bulletGaugeVisual,
				],
			},
			{ id: "bcmsg_vis_multi_fold" },
		);
		const card = teamBridgeAlertCard(message);
		if (!card) throw new Error("VisualPrimaryPlusSecondary requires a card");
		return (
			<div className="w-[760px] bg-canvas p-3">
				<TeamBridgeAlertCard
					card={card}
					defaultExpanded
					onResponders={() => {}}
				/>
			</div>
		);
	},
};

export const VisualNarrow320Matrix: Story = {
	args: {
		width: 320,
		messages: [
			alert(
				{
					severity: "sev1",
					title: "Latency spike (narrow)",
					summary: "Narrow in-plot de-collision and Mode C-Stacked bars.",
					visuals: [latencySpikeVisual, breakdownSemanticVisual],
				},
				{ id: "bcmsg_vis_narrow_1", seq: 1 },
			),
			alert(
				{
					severity: "sev2",
					title: "Bullet gauge & metrics (narrow)",
					summary: "Under-track key row fallback and 2-column KPI grid.",
					visuals: [bulletGaugeVisual, metricsStripVisual],
				},
				{ id: "bcmsg_vis_narrow_2", seq: 2, created_at: at(6) },
			),
			alert(
				{
					severity: "sev3",
					title: "Two-stage rule strip (narrow)",
					summary: "Rule chips wrap cleanly at 320px.",
					visuals: [ruleOnlyTwoStageVisual],
				},
				{ id: "bcmsg_vis_narrow_3", seq: 3, created_at: at(10) },
			),
		],
	},
};

export const VisualActiveTooltipAndKeyboard: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev1",
					title: "Focus or hover chart to scrub points",
					summary:
						"Tab to the chart region and press ArrowRight / End / Escape to inspect marks.",
					visuals: [latencySpikeVisual, bulletGaugeVisual],
				},
				{ id: "bcmsg_vis_interactive" },
			),
		],
	},
};

export const VisualRtlUrdu: Story = {
	// Activates Storybook's `LocaleFrame` (`setLocale("ur")` + document RTL) so
	// real Urdu UI strings render alongside RTL layout mirroring.
	args: { messages: [], locale: "ur" } as Story["args"],
	render: () => {
		const messages = [
			alert(
				{
					severity: "sev1",
					title: "API latency spike in prod-2",
					summary: "Headers mirror in Urdu RTL while SVG plots stay LTR.",
					visuals: [latencySpikeVisual, bulletGaugeVisual],
				},
				{ id: "bcmsg_vis_rtl_1", seq: 1 },
			),
			alert(
				{
					severity: "sev2",
					title: "Two-stage rule & KPI strip (RTL)",
					summary: "Numeric and operator tokens stay isolated LTR.",
					visuals: [ruleOnlyTwoStageVisual, metricsStripVisual],
				},
				{ id: "bcmsg_vis_rtl_2", seq: 2, created_at: at(5) },
			),
		];
		return (
			<div dir="rtl" lang="ur" className="w-[640px] bg-canvas p-3 text-ink">
				<div className="flex flex-col gap-3">
					{messages.map((msg) => {
						const card = teamBridgeAlertCard(msg);
						return card ? (
							<TeamBridgeAlertCard
								key={msg.id}
								card={card}
								locale="ur"
								onResponders={() => {}}
							/>
						) : null;
					})}
				</div>
			</div>
		);
	},
};

export const VisualBodyWithheldH3: Story = {
	args: {
		messages: [
			alert(
				{
					severity: "sev1",
					title: "Withheld root must never leak visuals",
					visuals: [latencySpikeVisual, metricsStripVisual],
				},
				{ id: "bcmsg_vis_withheld", body: null },
			),
		],
	},
};

const ReflowFrameWithVisual: FC = () => {
	const ref = useRef<HTMLDivElement>(null);
	const [heights, setHeights] = useState<string[]>([]);
	useLayoutEffect(() => {
		const root = ref.current;
		if (!root) return;
		const cards = Array.from(root.querySelectorAll("[data-alert-card]"));
		const measure = () => {
			const next = cards.map(
				(card) => `${card.getBoundingClientRect().height.toFixed(2)}px`,
			);
			setHeights((prev) =>
				prev.length === next.length && prev.every((v, i) => v === next[i])
					? prev
					: next,
			);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		for (const card of cards) {
			observer.observe(card);
		}
		return () => observer.disconnect();
	}, []);
	return (
		<div ref={ref} className="flex flex-col gap-1">
			<ListFrame
				width={620}
				messages={claimStates.map(([name, summary], index) =>
					alert(
						{ claim_summary: summary, visuals: [latencySpikeVisual] },
						{
							id: `bcmsg_vis_reflow_${name}`,
							seq: index + 1,
							created_at: at(2 + index * 10),
						},
					),
				)}
			/>
			<output
				data-reflow-heights={heights.join(",")}
				className="font-mono text-ink-muted text-meta"
			>
				{claimStates
					.map(([name], i) => `${name}=${heights[i] ?? "?"}`)
					.join("  ")}
			</output>
		</div>
	);
};

export const ClaimStatesShareOneHeightWithVisual: Story = {
	args: { messages: [] },
	render: () => <ReflowFrameWithVisual />,
};
