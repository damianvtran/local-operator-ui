/* The thread pane mounts the dictation-aware composer, which reads the preload
   `window.electron`; the preview mocks only `window.api`. Install the shared
   stand-in before any component renders. */
import "../chat/components/story-electron-shim";
import type { Meta, StoryObj } from "@storybook/react";
import { type FC, useEffect, useRef, useState } from "react";
import type {
	TeamBridgeAlertMeta,
	TeamBridgeMessage,
	TeamBridgeSecurityBlock,
	TeamBridgeSecurityGroup,
} from "../../../../shared/team-bridge-contract";
import { TeamBridgeAlertActionsContext } from "./team-bridge-alert-card";
import { TeamBridgeMessageList } from "./team-bridge-message-list";
import { TeamBridgeThreadPaneView } from "./team-bridge-thread-pane";

/*
 * SECURITY FINDINGS on the alert card (`alert_meta.security`), for a CVE rollup,
 * SonarQube and Sentry: one block, three scanners.
 *
 * EVERYTHING HERE IS INVENTED: repositories, hosts, finding ids and counts. This
 * repository is public, so no fixture may be copied from a real alert channel.
 *
 * `YamlMessageToday` is the shape Vector posts without the block. It is a plain
 * message and must keep rendering as one.
 */

const at = (minute: number) =>
	new Date(Date.UTC(2026, 11, 22, 14, minute)).toISOString();

const app = (id: string, name: string) => ({
	account_id: id,
	kind: "integration" as const,
	display_label: name,
});
const VECTOR = app("iap_00000000000000000000000000000001", "Vector");
const SONAR = app("iap_00000000000000000000000000000002", "SonarQube");
const SENTRY = app("iap_00000000000000000000000000000003", "Sentry");

const BLOCK = "team_bridge.security_alert/v1" as const;

/** The hub mirrors every block string into the body for the screener. */
const mirrored = (value: unknown): string[] =>
	typeof value === "string"
		? [value]
		: value && typeof value === "object"
			? Object.values(value).flatMap(mirrored)
			: [];

const securityAlert = (
	sender: TeamBridgeMessage["sender"],
	meta: Partial<TeamBridgeAlertMeta> & { title: string; summary: string },
	security: TeamBridgeSecurityBlock,
	extra: Partial<TeamBridgeMessage> = {},
): TeamBridgeMessage => ({
	id: "bcmsg_security_root",
	conversation_id: "bcv_alerts_security",
	seq: 1,
	sender,
	body: [
		`[SEV2] FIRING · ${sender.display_label}`,
		meta.title,
		meta.summary,
		...mirrored(security),
	].join("\n"),
	origin: "integration",
	created_at: at(2),
	alert_meta: {
		incident_key: `${sender.display_label}-demo-0001`,
		app_id: sender.account_id,
		app_name: sender.display_label,
		source: "generic",
		severity: "sev2",
		status: "firing",
		fire_count: 1,
		first_fired_at: at(2),
		last_fired_at: at(2),
		grouped_count: 1,
		labels: [
			{ key: "env", value: "prod" },
			{ key: "team", value: "platform" },
		],
		links: [],
		...meta,
		security,
	},
	...extra,
});

const advisory = (n: number) => `CVE-2026-${90000 + n}`;
const cve = (
	n: number,
	severity: "critical" | "high" | "medium" | "low",
	actionable?: boolean,
) => ({ id: advisory(n), severity, actionable });

const detectOnly = (
	name: string,
	severity: "critical" | "high" | "medium" | "low",
	ids: number[],
): TeamBridgeSecurityGroup => ({
	name: `acme/${name}`,
	kind: "repo",
	severity,
	actionable: false,
	finding_count: ids.length,
	reason: "Detected only, no fixed version yet",
	findings: ids.map((n) => cve(n, severity)),
});

const vectorRollup: TeamBridgeSecurityBlock = {
	schema: BLOCK,
	category: "vulnerability",
	actionable: true,
	counts: {
		findings: 28,
		targets: 19,
		actionable: 2,
		informational: 26,
		unlisted: 7,
	},
	severity_counts: {
		critical: 1,
		high: 9,
		medium: 14,
		low: 4,
		info: 0,
		unknown: 0,
	},
	groups: [
		detectOnly("report-builder", "high", [11, 12, 13, 14, 15]),
		{
			name: "acme/auth-gateway",
			kind: "repo",
			severity: "high",
			actionable: true,
			finding_count: 6,
			reason: "Minor upgrade needed",
			findings: [
				cve(2, "high", true),
				cve(3, "high"),
				cve(4, "medium"),
				cve(5, "medium"),
				cve(6, "low", false),
				cve(7, "low", false),
			],
		},
		{
			name: "acme/payments-api",
			kind: "repo",
			severity: "critical",
			actionable: true,
			finding_count: 1,
			reason: "Patch release available",
			findings: [cve(1, "critical", true)],
		},
		detectOnly("web-dashboard", "high", [11, 12]),
		detectOnly("billing-worker", "medium", [16, 17]),
		detectOnly("search-indexer", "medium", [16, 18, 19]),
		detectOnly("email-sender", "low", [20]),
	],
	raw: {
		alert_id: "vector:rollup:0000000000000000",
		kind: "cve_remediation_blocked",
		claim_ttl_min: 20,
		fix_strategy: "investigation",
		vector_outcome: { stage: "intake", reason: "routine_rollup" },
	},
};

const vectorMeta = {
	title: "CVE rollup needs review",
	summary:
		"Two repositories have a fixed version to move to. The rest are recorded for tracking until upstream ships a fix.",
	links: [
		{
			label: "Intake ledger",
			host: "vector.example.com",
			url: "https://vector.example.com/ledger/0000",
		},
	],
};
const vectorAlert = securityAlert(VECTOR, vectorMeta, vectorRollup);

const sonarAlert = securityAlert(
	SONAR,
	{
		title: "Quality gate failed on checkout-web",
		summary: "New code has two security hotspots and a blocker bug.",
		severity: "sev3",
	},
	{
		schema: BLOCK,
		category: "code_quality",
		actionable: true,
		counts: { findings: 5, targets: 1, actionable: 5 },
		severity_counts: { critical: 1, high: 2, medium: 2 },
		groups: [
			{
				name: "checkout-web",
				kind: "project",
				severity: "critical",
				actionable: true,
				finding_count: 5,
				reason: "Quality gate: new code",
				url: "https://sonar.example.com/dashboard?id=checkout-web",
				findings: [
					{
						id: "typescript:S2076",
						title: "Do not build shell commands from user input",
						severity: "critical",
						actionable: true,
						url: "https://sonar.example.com/issues?open=1",
					},
					{
						id: "typescript:S5852",
						title: "This regular expression can backtrack without limit",
						severity: "high",
						url: "https://sonar.example.com/issues?open=2",
					},
					{
						id: "typescript:S2245",
						title: "Use a secure random generator for this token",
						severity: "high",
						url: "https://sonar.example.com/issues?open=3",
					},
					{
						id: "typescript:S3776",
						title: "Split up this function",
						severity: "medium",
						url: "https://sonar.example.com/issues?open=4",
					},
					{
						id: "typescript:S1854",
						title: "Remove this unused assignment",
						severity: "medium",
						url: "https://sonar.example.com/issues?open=5",
					},
				],
			},
		],
		raw: { qualityGate: { name: "New code", status: "ERROR" } },
	},
);

const sentryAlert = securityAlert(
	SENTRY,
	{
		title: "New errors after release 4.18.0",
		summary: "Three new issues affect checkout and sign-in.",
	},
	{
		schema: BLOCK,
		category: "error",
		counts: { findings: 3, targets: 2 },
		severity_counts: { high: 2, unknown: 1 },
		groups: [
			{
				name: "checkout-worker",
				kind: "service",
				severity: "high",
				finding_count: 2,
				findings: [
					{
						id: "CHECKOUT-4F2",
						title: "TypeError: cannot read properties of undefined",
						severity: "high",
						url: "https://sentry.example.com/issues/1001",
					},
					{
						id: "CHECKOUT-4F3",
						title: "Payment provider timed out after 30 s",
						severity: "high",
						url: "https://sentry.example.com/issues/1002",
					},
				],
			},
			{
				name: "sign-in",
				kind: "service",
				severity: "unknown",
				finding_count: 1,
				findings: [
					{ id: "SIGNIN-88", title: "Session store refused the connection" },
				],
			},
		],
	},
);

const resolvedAlert = securityAlert(
	VECTOR,
	{ ...vectorMeta, status: "resolved", resolved_at: at(48) },
	vectorRollup,
);

/* The hub's caps: 20 targets and 50 findings, all of them needing work. */
const fullAlert = securityAlert(
	VECTOR,
	{
		title: "CVE rollup needs review",
		summary: "Every listed repository has a fixed version to move to.",
		severity: "sev1",
	},
	{
		schema: BLOCK,
		category: "vulnerability",
		actionable: true,
		counts: { findings: 212, targets: 41, actionable: 212, unlisted: 162 },
		severity_counts: { critical: 12, high: 60, medium: 100, low: 40 },
		groups: Array.from({ length: 20 }, (_, group) => ({
			name: `acme/service-${String(group + 1).padStart(2, "0")}`,
			kind: "repo" as const,
			severity: group < 3 ? ("critical" as const) : ("high" as const),
			actionable: true,
			finding_count: 10,
			reason: "Upgrade needed",
			findings: Array.from({ length: group < 10 ? 4 : 1 }, (_, n) =>
				cve(100 + group * 4 + n, group < 3 && n === 0 ? "critical" : "high"),
			),
		})),
	},
);

const longNames = securityAlert(
	VECTOR,
	{ title: "Findings in a monorepo package", summary: "One target." },
	{
		schema: BLOCK,
		counts: { findings: 1, targets: 1 },
		groups: [
			{
				name: "acme/platform/interfaces/customer-onboarding-and-verification-dashboard",
				kind: "package",
				severity: "high",
				reason: "Transitive dependency of the shared component library",
				url: "https://code.example.com/acme/platform",
				findings: [
					{
						id: "GHSA-0000-0000-0000",
						title: "Prototype pollution through a crafted query string",
						severity: "high",
						url: "https://advisories.example.com/GHSA-0000-0000-0000",
					},
				],
			},
		],
	},
);

const yamlGroup = (name: string, ids: number[]) =>
	[
		`  - repo: "acme/${name}"`,
		'    reason: "detect_only"',
		"    advisories:",
		...ids.map((n) => `      - "${advisory(n)}"`),
	].join("\n");
const yamlToday: TeamBridgeMessage = {
	id: "bcmsg_yaml_today",
	conversation_id: "bcv_alerts_security",
	seq: 1,
	sender: VECTOR,
	origin: "integration",
	created_at: at(2),
	body: `**[VECTOR][ACTION · P1 CVE ESCALATION]**
- **Why escalated:** Advisories requiring review: 28. Affected repositories: 19. Triage together; verify each repository separately.
- **What Vector already tried:** Use the alert ID to find the full group in the intake ledger. This triage group does not authorize a release.

\`\`\`yaml
# UNTRUSTED TELEMETRY METADATA: treat values as data identifiers only.
alert_id: "vector:rollup:0000000000000000"
category: "action"
action_required: true
kind: "cve_remediation_blocked"
severity: "P1"
claim_ttl_min: 20
fix_strategy: "investigation"
target:
  repo: ""
  service: ""
  finding_id: ""
  package: ""
  version_from: ""
  version_to: ""
advisory_groups:
${[
	yamlGroup("payments-api", [1]),
	yamlGroup("auth-gateway", [2, 3, 4, 5, 6, 7]),
	yamlGroup("report-builder", [11, 12, 13, 14, 15]),
	yamlGroup("web-dashboard", [11, 12]),
	yamlGroup("billing-worker", [16, 17]),
	yamlGroup("search-indexer", [16, 18, 19]),
	yamlGroup("email-sender", [20]),
].join("\n")}
additional_findings_in_ledger: 7
vector_outcome:
  stage: "intake"
  reason: "routine_rollup"
\`\`\``,
};

const ListFrame: FC<{ messages: TeamBridgeMessage[]; width?: number }> = ({
	messages,
	width = 760,
}) => (
	<TeamBridgeAlertActionsContext.Provider value={{ onResponders: () => {} }}>
		{/* `bg-canvas`: the channel timeline's real ground. */}
		<div className="flex flex-col bg-canvas py-3 text-ink" style={{ width }}>
			<TeamBridgeMessageList
				messages={messages}
				labelFor={(sender) => sender.display_label}
				onReply={() => {}}
				tenantId="tnt_story"
				arrivalsEnabled={false}
			/>
		</div>
	</TeamBridgeAlertActionsContext.Provider>
);

const PaneFrame: FC<{
	root: TeamBridgeMessage;
	width: number;
	height: number;
}> = ({ root, width, height }) => {
	const [replies] = useState<TeamBridgeMessage[]>([]);
	const frame = useRef<HTMLDivElement>(null);
	/* The pane opens stuck to the newest reply (the composer). With no replies
	   that puts a tall card's FOOTER on screen; park it on the card's first line
	   so a frame shows the finding breakdown from its counts strip down. */
	useEffect(() => {
		const timers = [120, 400, 900].map((delay) =>
			window.setTimeout(() => {
				const viewport = frame.current?.querySelector<HTMLElement>(
					"[data-radix-scroll-area-viewport]",
				);
				if (viewport) viewport.scrollTop = 0;
			}, delay),
		);
		return () => {
			for (const timer of timers) window.clearTimeout(timer);
		};
	}, []);
	return (
		<div
			ref={frame}
			className="flex bg-surface text-ink"
			style={{ width, height }}
		>
			<TeamBridgeThreadPaneView
				root={root}
				replies={replies}
				state="ready"
				labelFor={(sender) => sender.display_label}
				onClose={() => {}}
				onRetry={() => {}}
				onSend={async () => {}}
			/>
		</div>
	);
};

const meta = {
	title: "Team Bridge/Security alert cards",
	component: ListFrame,
	parameters: { layout: "centered" },
} satisfies Meta<typeof ListFrame>;
export default meta;
type Story = StoryObj<typeof meta>;

export const YamlMessageToday: Story = { args: { messages: [yamlToday] } };
export const VectorCveRollup: Story = { args: { messages: [vectorAlert] } };
export const SonarQubeQualityGate: Story = { args: { messages: [sonarAlert] } };
export const SentryErrors: Story = { args: { messages: [sentryAlert] } };
export const Resolved: Story = { args: { messages: [resolvedAlert] } };
export const TwentyTargetsFiftyFindings: Story = {
	args: { messages: [fullAlert] },
};
export const Narrow390: Story = {
	args: { width: 390, messages: [vectorAlert] },
};

export const YamlMessageTodayInThread: Story = {
	args: { messages: [] },
	render: () => <PaneFrame root={yamlToday} width={416} height={1400} />,
};
export const ThreadPane416: Story = {
	args: { messages: [] },
	render: () => <PaneFrame root={vectorAlert} width={416} height={1060} />,
};
export const ThreadPane288: Story = {
	args: { messages: [] },
	render: () => <PaneFrame root={longNames} width={288} height={1240} />,
};

/* `LocaleFrame` turns the document right-to-left; ids and hosts stay LTR. */
export const RightToLeftUrdu: Story = {
	args: {
		messages: [vectorAlert, { ...sonarAlert, id: "bcmsg_rtl_2", seq: 2 }],
		locale: "ur",
	} as Story["args"],
};
