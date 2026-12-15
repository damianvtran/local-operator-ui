/**
 * Radient Guard on the desktop, in every state its vocabulary allows.
 *
 * ## What is stubbed, and what is not
 *
 * NOTHING BEHIND THESE STORIES DIALS A BACKEND. The consent cards are built from
 * `GET /v1/desktop/approvals`-shaped WIRE records run through the shipped
 * `approvalRows` and `guardPromptView`, so what renders is what the app renders
 * for that record, not a hand-built prop bag. The status fixtures follow
 * `local_operator/server/models/desktop_guard.py` (L2c). These are proof-of-shape;
 * they are not evidence that a live host answered anything.
 *
 * ## The states (RFC §5.2.3, §5.4, §14')
 * Prompt: new org, widening, new computer, plan gap, with posture + admin share,
 * working, failed, shared, declined, answered elsewhere, and the card the host
 * will not sign. Settings: sharing, pending widening, declined, stopped here,
 * stopped from Console, after a namespace reset, will-ask, paused for each
 * reason, unavailable, none, and the non-Team card as owner, admin and member.
 */

import {
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import type { Meta, StoryObj } from "@storybook/react";
import type { ReactNode } from "react";
import type { GuardScope } from "../../../../shared/guard-consent";
import {
	type GuardNonTeamCard,
	type GuardOrg,
	type GuardStatus,
	guardStatus,
} from "../../../../shared/guard-status";
import {
	type EligibleWorkOrg,
	type GuardSessionScope,
	type GuardWorkScope,
	guardSessionScope,
	guardWorkFalsePositive,
	guardWorkScope,
} from "../../../../shared/guard-work-scope";
import { approvalRows } from "../mesh/mesh-approvals";
import {
	GuardConsentDialog,
	type GuardDialogPhase,
	type GuardUnsent,
} from "./guard-consent-dialog";
import { ORG_MARK } from "./guard-org-mark";
import { GuardPromptEntry } from "./guard-prompt-entries";
import { type GuardPromptView, guardPromptView } from "./guard-prompt-model";
import {
	GuardSessionWorkBar,
	GuardStartWorkMenu,
} from "./guard-session-work-bar";
import { GuardSettingsView, type GuardViewerRole } from "./guard-settings-view";
import {
	GuardWorkFalsePositiveSection,
	type GuardWorkFalsePositiveSectionProps,
} from "./guard-work-false-positive-section";
import { GuardWorkSessionsCard } from "./guard-work-sessions-card";

const D = (c: string) => `sha256:${c.repeat(64)}`;

/** A `guard_consent` row exactly as `GET /v1/desktop/approvals` serves it. */
function wireRow(
	over: {
		org?: string;
		reason?: string;
		asked?: GuardScope[];
		grant?: GuardScope[];
		signable?: boolean;
	} = {},
) {
	const approvalId = "ap_guard1234";
	return {
		approval_id: approvalId,
		state: "requested",
		kind: "guard_consent",
		machine: { key_id: "k", spki_fp: "f" },
		what: {},
		requested_by: { surface: "guard-host" },
		expires_at: null,
		typed_approval: {
			action: "approve-credential",
			operation: "guard_consent",
			request_digest: D("a"),
			assurance: "file_only",
			unproven_human: true,
			disclosure: {
				version: 1,
				operation: "guard_consent",
				approval_id: approvalId,
				tenant: "ten_acme",
				org_display_name: over.org ?? "Acme Robotics",
				reason: over.reason ?? "new_org",
				collection_rev: 4,
				revocation_gen: 1,
				asked_scopes: over.asked ?? ["decisions", "task_time", "review_cycles"],
				grant_scopes: over.grant ?? ["decisions", "task_time", "review_cycles"],
				rendered_terms_digest: D("c"),
				prompt_digest: D("d"),
				expires_at: null,
				signing_principal: null,
			},
			disclosure_digest: D("b"),
			signable_here: over.signable ?? true,
		},
	};
}

function viewOf(over: Parameters<typeof wireRow>[0] = {}): GuardPromptView {
	const rows = approvalRows([wireRow(over)]);
	const view = rows[0] ? guardPromptView(rows[0]) : null;
	if (!view) throw new Error("fixture row did not parse");
	return view;
}

const noop = () => {};

function status(
	orgs: Partial<GuardOrg>[],
	over: Partial<GuardStatus> = {},
): GuardStatus {
	const parsed = guardStatus({
		mode: orgs.length ? "orgs" : "none",
		badge: "",
		orgs: orgs.map((org) => ({
			tenant: "ten_acme",
			org: "Acme Robotics",
			role: "member",
			state: "sharing",
			reason: "",
			since: null,
			answered_via: "",
			scopes_shared: ["decisions", "task_time", "review_cycles"],
			prompt: null,
			can_revoke: true,
			can_share_again: false,
			...org,
		})),
		backup_days: 31,
		this_computer: "Damian's MacBook",
		can_answer: true,
		team_url: "https://console.radienthq.com/dashboard/team",
		...over,
	});
	if (!parsed) throw new Error("fixture status did not parse");
	return parsed;
}

const CARD: GuardNonTeamCard = {
	trial_days: 14,
	org: null,
	url: "https://console.radienthq.com/dashboard/team",
};

const Frame = ({ children }: { children: ReactNode }) => (
	<div className="w-[560px] max-w-full bg-surface p-6">{children}</div>
);

const meta = {
	title: "Guard/Desktop",
	parameters: { layout: "padded" },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

/* ------------------------------------------------------------ the prompt */

const dialog = (
	view: GuardPromptView,
	phase: GuardDialogPhase = "idle",
	extra: {
		notice?: string;
		answeredOn?: string;
		unsent?: GuardUnsent;
	} = {},
) => (
	<GuardConsentDialog
		view={view}
		open
		phase={phase}
		notice={extra.notice}
		answeredOn={extra.answeredOn}
		unsent={extra.unsent}
		onRetry={noop}
		onShare={noop}
		onDecline={noop}
		onLater={noop}
		onDone={noop}
	/>
);

/** The passive entry a prompt arrives as: no dialog, no focus move. */
export const EntryPending: Story = {
	render: () => (
		<Frame>
			<GuardPromptEntry view={viewOf()} onReview={noop} />
		</Frame>
	),
};
export const PromptNewOrg: Story = { render: () => dialog(viewOf()) };
export const PromptPendingWiden: Story = {
	render: () =>
		dialog(
			viewOf({
				reason: "widened",
				asked: ["posture", "admin_share"],
				grant: ["decisions", "task_time", "posture", "admin_share"],
			}),
		),
};
export const PromptNewComputer: Story = {
	render: () => dialog(viewOf({ reason: "new_device" })),
};
export const PromptPlanGap: Story = {
	render: () => dialog(viewOf({ reason: "plan_gap" })),
};
export const PromptPostureAndAdminShare: Story = {
	render: () =>
		dialog(
			viewOf({
				asked: ["decisions", "posture", "reports", "admin_share"],
				grant: ["decisions", "posture", "reports", "admin_share"],
			}),
		),
};
export const PromptWorking: Story = {
	render: () => dialog(viewOf(), "working"),
};
export const PromptFailed: Story = {
	render: () => dialog(viewOf(), "failed"),
};
export const PromptNotSignableHere: Story = {
	render: () => dialog(viewOf({ signable: false })),
};
export const PromptAccepted: Story = {
	render: () => dialog(viewOf(), "shared"),
};
export const PromptDeclined: Story = {
	render: () => dialog(viewOf(), "declined"),
};
export const PromptAnsweredElsewhere: Story = {
	render: () =>
		dialog(viewOf(), "answered_elsewhere", { answeredOn: "this terminal" }),
};
export const PromptChanged: Story = {
	render: () =>
		dialog(viewOf({ reason: "reactivated" }), "idle", {
			notice: `${ORG_MARK} changed this request. Check the new one below.`,
		}),
};

/* Round 2: signed-not-sent (S-1), expired (S-6), unconfirmed (S-4). */
export const PromptNotApplied: Story = {
	render: () =>
		dialog(viewOf(), "not_applied", {
			unsent: {
				reason:
					"Radient could not be reached, so your choice has not been sent.",
				remedy: "Check your connection, then try again.",
				retryable: true,
			},
		}),
};
export const PromptExpired: Story = {
	render: () => dialog(viewOf(), "expired"),
};
export const PromptUnconfirmed: Story = {
	render: () => dialog(viewOf(), "unconfirmed"),
};

/* Round 2 D6: long names. The dialog and the entry must wrap, never overflow. */
const LONG_ORG =
	"Northwind Traders International Holdings and Subsidiary Operating Companies Ltd";
const UNBROKEN_ORG = "Northwind-Traders-International-Holdings-Ltd";
export const PromptLongOrg: Story = {
	render: () => dialog(viewOf({ org: LONG_ORG })),
};
export const PromptUnbrokenOrg: Story = {
	render: () => dialog(viewOf({ org: UNBROKEN_ORG })),
};
export const EntryLongOrgs: Story = {
	render: () => (
		<Frame>
			<div className="flex flex-col gap-3">
				<GuardPromptEntry view={viewOf({ org: LONG_ORG })} onReview={noop} />
				<GuardPromptEntry
					view={viewOf({ org: UNBROKEN_ORG })}
					onReview={noop}
				/>
			</div>
		</Frame>
	),
};
/** 320 px: the Review button wraps under the text instead of squeezing it (D7). */
export const EntryNarrow: Story = {
	render: () => (
		<div className="w-[320px] bg-surface p-3">
			<GuardPromptEntry view={viewOf({ org: LONG_ORG })} onReview={noop} />
		</div>
	),
};

/* ----------------------------------------------------------- the settings */

const view = (
	s: GuardStatus | null,
	over: Partial<React.ComponentProps<typeof GuardSettingsView>> = {},
) => (
	<Frame>
		<GuardSettingsView
			load={s ? "ready" : "unavailable"}
			status={s}
			role={"owner" as GuardViewerRole}
			nonTeamCard={null}
			nonTeamLoading={false}
			busyTenant={null}
			failedTenant={null}
			revoked={null}
			onRevoke={noop}
			onShareAgain={noop}
			{...over}
		/>
	</Frame>
);

export const SettingsSharing: Story = {
	render: () => view(status([{}])),
};
export const SettingsPendingWiden: Story = {
	render: () =>
		view(status([{ state: "sharing_pending" }]), {
			prompts: (
				<GuardPromptEntry
					view={viewOf({ reason: "widened", asked: ["posture"] })}
					onReview={noop}
				/>
			),
		}),
};
export const SettingsWaiting: Story = {
	render: () =>
		view(status([{ state: "waiting", scopes_shared: [], can_revoke: false }]), {
			prompts: <GuardPromptEntry view={viewOf()} onReview={noop} />,
		}),
};
export const SettingsDeclined: Story = {
	render: () =>
		view(
			status([
				{
					state: "not_sharing",
					scopes_shared: [],
					can_revoke: false,
					can_share_again: true,
				},
			]),
		),
};
export const SettingsRevokedHere: Story = {
	render: () =>
		view(
			status([
				{
					state: "paused",
					reason: "scope_revoked",
					scopes_shared: [],
					can_revoke: false,
					can_share_again: true,
				},
			]),
			{ revoked: { tenant: "ten_acme", status: "revoked" } },
		),
};
export const SettingsRevokePending: Story = {
	render: () =>
		view(
			status([
				{
					state: "paused",
					reason: "revoke_pending",
					scopes_shared: [],
					can_revoke: false,
				},
			]),
			{ revoked: { tenant: "ten_acme", status: "revoke_pending" } },
		),
};
export const SettingsStoppedFromConsole: Story = {
	render: () =>
		view(
			status([
				{
					state: "paused",
					reason: "console_revoked",
					since: 1795219200,
					scopes_shared: [],
					can_revoke: false,
					can_share_again: true,
				},
			]),
		),
};
/** After the server's `namespace_reset`: a never-answered org is asked again, a stopped one stays stopped. */
export const SettingsNamespaceReset: Story = {
	render: () =>
		view(
			status([
				{
					tenant: "ten_a",
					org: "Acme Robotics",
					state: "waiting",
					scopes_shared: [],
					can_revoke: false,
				},
				{
					tenant: "ten_b",
					org: "Birch Labs",
					state: "paused",
					reason: "scope_revoked",
					scopes_shared: [],
					can_revoke: false,
					can_share_again: true,
				},
			]),
			{
				prompts: (
					<GuardPromptEntry
						view={viewOf({ reason: "new_org" })}
						onReview={noop}
					/>
				),
			},
		),
};
export const SettingsWillAsk: Story = {
	render: () =>
		view(status([{ state: "will_ask", scopes_shared: [], can_revoke: false }])),
};
export const SettingsPausedPlanLapsed: Story = {
	render: () =>
		view(
			status([
				{
					state: "paused",
					reason: "entitlement_lapsed",
					scopes_shared: [],
					can_revoke: true,
				},
			]),
		),
};
export const SettingsActionFailed: Story = {
	render: () => view(status([{}]), { failedTenant: "ten_acme" }),
};
export const SettingsNone: Story = {
	render: () => view(status([])),
};
export const SettingsUnavailable: Story = {
	render: () => view(null),
};
export const SettingsLoading: Story = {
	render: () => view(null, { load: "loading" }),
};
export const NonTeamOwnerEligible: Story = {
	render: () =>
		view(status([], { mode: "non_team" }), {
			role: "owner",
			nonTeamCard: CARD,
		}),
};
export const NonTeamOwnerIneligible: Story = {
	render: () =>
		view(status([], { mode: "non_team" }), {
			role: "owner",
			nonTeamCard: { ...CARD, trial_days: null },
		}),
};
export const NonTeamOwnerLoading: Story = {
	render: () =>
		view(status([], { mode: "non_team" }), {
			role: "owner",
			nonTeamLoading: true,
		}),
};
export const NonTeamAdmin: Story = {
	render: () =>
		view(status([], { mode: "non_team" }), {
			role: "admin",
			nonTeamCard: CARD,
		}),
};
export const NonTeamMember: Story = {
	render: () =>
		view(status([], { mode: "non_team" }), {
			role: "member",
			nonTeamCard: CARD,
		}),
};

/* ---------------------------------------------------------------- gallery */

const Labelled = ({
	name,
	children,
}: { name: string; children: ReactNode }) => (
	<section className="flex flex-col gap-2 border-hairline border-t pt-3">
		<p className="text-meta text-ink-dim">{name}</p>
		{children}
	</section>
);

/** Sharing and every stopped / pending state, side by side. Labels are story chrome, not product copy. */
export const GalleryStates: Story = {
	render: () => {
		const settings = (
			s: GuardStatus | null,
			over: Partial<React.ComponentProps<typeof GuardSettingsView>> = {},
		) => (
			<GuardSettingsView
				load={s ? "ready" : "unavailable"}
				status={s}
				role={"owner" as GuardViewerRole}
				nonTeamCard={null}
				nonTeamLoading={false}
				busyTenant={null}
				failedTenant={null}
				revoked={null}
				onRevoke={noop}
				onShareAgain={noop}
				{...over}
			/>
		);
		return (
			<div className="grid w-[1240px] grid-cols-3 gap-x-8 gap-y-6 bg-surface p-6">
				<Labelled name="sharing">{settings(status([{}]))}</Labelled>
				<Labelled name="pending widening (still sharing)">
					{settings(status([{ state: "sharing_pending" }]), {
						prompts: (
							<GuardPromptEntry
								view={viewOf({ reason: "widened", asked: ["posture"] })}
								onReview={noop}
							/>
						),
					})}
				</Labelled>
				<Labelled name="declined (sticky)">
					{settings(
						status([
							{
								state: "not_sharing",
								scopes_shared: [],
								can_revoke: false,
								can_share_again: true,
							},
						]),
					)}
				</Labelled>
				<Labelled name="stopped here">
					{settings(
						status([
							{
								state: "paused",
								reason: "scope_revoked",
								scopes_shared: [],
								can_revoke: false,
								can_share_again: true,
							},
						]),
						{ revoked: { tenant: "ten_acme", status: "revoked" } },
					)}
				</Labelled>
				<Labelled name="stopped from Console">
					{settings(
						status([
							{
								state: "paused",
								reason: "console_revoked",
								since: 1795219200,
								scopes_shared: [],
								can_revoke: false,
								can_share_again: true,
							},
						]),
					)}
				</Labelled>
				<Labelled name="revoke pending (calm, not an error)">
					{settings(
						status([
							{
								state: "paused",
								reason: "revoke_pending",
								scopes_shared: [],
								can_revoke: false,
							},
						]),
						{ revoked: { tenant: "ten_acme", status: "revoke_pending" } },
					)}
				</Labelled>
			</div>
		);
	},
};

/** Namespace reset, a failed write, an unreadable store and the non-Team card for each viewer role. Labels are story chrome. */
export const GalleryOther: Story = {
	render: () => {
		const settings = (
			s: GuardStatus | null,
			over: Partial<React.ComponentProps<typeof GuardSettingsView>> = {},
		) => (
			<GuardSettingsView
				load={s ? "ready" : "unavailable"}
				status={s}
				role={"owner" as GuardViewerRole}
				nonTeamCard={null}
				nonTeamLoading={false}
				busyTenant={null}
				failedTenant={null}
				revoked={null}
				onRevoke={noop}
				onShareAgain={noop}
				{...over}
			/>
		);
		return (
			<div className="grid w-[1240px] grid-cols-3 gap-x-8 gap-y-6 bg-surface p-6">
				<Labelled name="after a namespace reset">
					{settings(
						status([
							{
								tenant: "ten_a",
								state: "waiting",
								scopes_shared: [],
								can_revoke: false,
							},
							{
								tenant: "ten_b",
								org: "Birch Labs",
								state: "paused",
								reason: "scope_revoked",
								scopes_shared: [],
								can_revoke: false,
								can_share_again: true,
							},
						]),
						{ prompts: <GuardPromptEntry view={viewOf()} onReview={noop} /> },
					)}
				</Labelled>
				<Labelled name="action failed">
					{settings(status([{}]), { failedTenant: "ten_acme" })}
				</Labelled>
				<Labelled name="unavailable (older host / unreadable store)">
					{settings(null)}
				</Labelled>
				<Labelled name="non-Team: owner, trial eligible">
					{settings(status([], { mode: "non_team" }), { nonTeamCard: CARD })}
				</Labelled>
				<Labelled name="non-Team: owner, not eligible">
					{settings(status([], { mode: "non_team" }), {
						nonTeamCard: { ...CARD, trial_days: null },
					})}
				</Labelled>
				<Labelled name="non-Team: admin (ask owner)">
					{settings(status([], { mode: "non_team" }), {
						role: "admin",
						nonTeamCard: CARD,
					})}
				</Labelled>
				<Labelled name="non-Team: member (nothing below this line)">
					{settings(status([], { mode: "non_team" }), {
						role: "member",
						nonTeamCard: CARD,
					})}
				</Labelled>
			</div>
		);
	},
};

/* ---------------------------------------------- C4 work-only sharing */

function workScopeFixture(over: Partial<GuardWorkScope> = {}): GuardWorkScope {
	const parsed = guardWorkScope({
		tenant_id: "ten_acme",
		available: true,
		unavailable_reason: null,
		paused: false,
		policy_gen: 3,
		selected_team_ids: ["tm_platform", "local_applied"],
		teams: [
			{
				id: "tm_platform",
				name: "Platform",
				source: "org",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
			{
				id: "tm_security",
				name: "Security",
				source: "org",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
			{
				id: "local_applied",
				name: "Applied ML",
				source: "local",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
			{
				id: "local_legacy",
				name: "Legacy Ops",
				source: "local",
				assigned_tenant_id: "ten_acme",
				needs_reselect: true,
			},
			{
				id: "local_personal",
				name: "Weekend Experiments",
				source: "local",
				assigned_tenant_id: null,
				needs_reselect: false,
			},
			{
				id: "local_birch",
				name: "Birch Consulting",
				source: "local",
				assigned_tenant_id: "ten_birch",
				needs_reselect: false,
			},
		],
		local_checker_status: "local_llm",
		...over,
	});
	if (!parsed) throw new Error("fixture work scope did not parse");
	return parsed;
}

function sessionScopeFixture(
	over: Partial<GuardSessionScope> = {},
): GuardSessionScope {
	const parsed = guardSessionScope({
		session_id: "a1b2c3d4e5f6",
		bound: true,
		tenant_id: "ten_acme",
		org_name: "Acme Robotics",
		team_id: "tm_platform",
		team_name: "Platform",
		private: false,
		temporary: false,
		sealed: false,
		share_state: "eligible",
		...over,
	});
	if (!parsed) throw new Error("fixture session scope did not parse");
	return parsed;
}

const ELIGIBLE_ORGS: EligibleWorkOrg[] = [
	{
		tenantId: "ten_acme",
		orgName: "Acme Robotics",
		teams: [
			{
				id: "tm_platform",
				name: "Platform",
				source: "org",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
			{
				id: "local_applied",
				name: "Applied ML",
				source: "local",
				assigned_tenant_id: "ten_acme",
				needs_reselect: false,
			},
		],
	},
];

const noopTrue = () => true;

const workCard = (
	scope: GuardWorkScope,
	over: Partial<React.ComponentProps<typeof GuardWorkSessionsCard>> = {},
) => (
	<Frame>
		<GuardWorkSessionsCard
			orgName="Acme Robotics"
			scope={scope}
			onSaveTeams={noopTrue}
			onPause={noop}
			onResume={noop}
			onSendReport={noopTrue}
			{...over}
		/>
	</Frame>
);

export const WorkSessionsEmpty: Story = {
	render: () => workCard(workScopeFixture({ selected_team_ids: [] })),
};

export const WorkSessionsSelected: Story = {
	render: () => workCard(workScopeFixture()),
};

export const WorkSessionsInSettings: Story = {
	render: () =>
		view(status([{}]), {
			renderWorkSessions: () => (
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture()}
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			),
		}),
};

export const WorkSessionsTeamPicker: Story = {
	render: () => workCard(workScopeFixture(), { initialPickerOpen: true }),
};

export const WorkSessionsTeamPickerNeedsReselectSelected: Story = {
	render: () =>
		workCard(
			workScopeFixture({
				selected_team_ids: ["tm_platform", "local_legacy"],
			}),
			{ initialPickerOpen: true },
		),
};

export const WorkSessionsUnavailable: Story = {
	render: () =>
		workCard(
			workScopeFixture({
				available: false,
				unavailable_reason: "local_checker_unavailable",
				local_checker_status: "unavailable",
			}),
		),
};

export const WorkSessionsNarrow: Story = {
	render: () => (
		<div className="w-[340px] bg-surface p-3">
			<GuardWorkSessionsCard
				orgName="Acme Robotics"
				scope={workScopeFixture()}
				onSaveTeams={noopTrue}
				onPause={noop}
				onResume={noop}
				onSendReport={noopTrue}
			/>
		</div>
	),
};

export const WorkSessionsPausing: Story = {
	render: () => workCard(workScopeFixture(), { pausePhase: "pausing" }),
};

export const WorkSessionsPaused: Story = {
	render: () => workCard(workScopeFixture({ paused: true })),
};

export const WorkSessionsPauseRetry: Story = {
	render: () => workCard(workScopeFixture(), { pausePhase: "retry" }),
};

export const WorkSessionsSendReport: Story = {
	render: () =>
		workCard(workScopeFixture({ paused: true }), { initialReportOpen: true }),
};

export const WorkSessionsReportBlockedStopped: Story = {
	render: () => workCard(workScopeFixture(), { guardStopped: true }),
};

const sessionBarFrame = (
	props: Partial<React.ComponentProps<typeof GuardSessionWorkBar>> = {},
) => (
	<div className="w-[640px] max-w-full bg-canvas p-6">
		<GuardSessionWorkBar
			session={null}
			onMarkPrivate={noop}
			onFinish={noop}
			onContinueInNewSession={noop}
			{...props}
		/>
	</div>
);

export const SessionStartWorkOverflow: Story = {
	render: () => (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button>{t("ui.chat.header.actions")}</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent>
				<GuardStartWorkMenu
					eligibleOrgs={ELIGIBLE_ORGS}
					binding={false}
					bindFailed={false}
					onBind={async () => false}
					closeMenu={noop}
				/>
			</DropdownMenuContent>
		</DropdownMenu>
	),
};

export const SessionActiveEligible: Story = {
	render: () => sessionBarFrame({ session: sessionScopeFixture() }),
};

export const SessionKeepPrivateConfirm: Story = {
	render: () =>
		sessionBarFrame({
			session: sessionScopeFixture(),
			initialKeepPrivateOpen: true,
		}),
};

export const SessionPrivate: Story = {
	render: () =>
		sessionBarFrame({
			session: sessionScopeFixture({
				private: true,
				share_state: "private",
			}),
		}),
};

export const SessionChecking: Story = {
	render: () =>
		sessionBarFrame({
			session: sessionScopeFixture({
				sealed: true,
				share_state: "checking",
			}),
		}),
};

export const SessionCheckingKeepPrivateConfirm: Story = {
	render: () =>
		sessionBarFrame({
			session: sessionScopeFixture({
				sealed: true,
				share_state: "checking",
			}),
			initialKeepPrivateOpen: true,
		}),
};

export const SessionQueued: Story = {
	render: () =>
		sessionBarFrame({
			session: sessionScopeFixture({
				sealed: true,
				share_state: "queued",
			}),
		}),
};

export const SessionReadOnlyShared: Story = {
	render: () =>
		sessionBarFrame({
			session: sessionScopeFixture({
				sealed: true,
				share_state: "shared",
			}),
		}),
};

export const SessionReadOnlyNotShared: Story = {
	render: () =>
		sessionBarFrame({
			session: sessionScopeFixture({
				sealed: true,
				share_state: "not_shared",
			}),
		}),
};

export const GalleryWorkSessions: Story = {
	render: () => (
		<div className="grid w-[1240px] grid-cols-2 gap-x-8 gap-y-6 bg-canvas p-6">
			<Labelled name="Settings: no teams selected">
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture({ selected_team_ids: [] })}
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			</Labelled>
			<Labelled name="Settings: teams selected (active)">
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture()}
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			</Labelled>
			<Labelled name="Settings: pausing">
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture()}
					pausePhase="pausing"
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			</Labelled>
			<Labelled name="Settings: paused (report still available)">
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture({ paused: true })}
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			</Labelled>
			<Labelled name="Settings: pause retry">
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture()}
					pausePhase="retry"
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			</Labelled>
			<Labelled name="Settings: unavailable (local check)">
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture({
						available: false,
						unavailable_reason: "local_checker_unavailable",
						local_checker_status: "unavailable",
					})}
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			</Labelled>
			<Labelled name="Settings: Guard stopped (report blocked)">
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture()}
					guardStopped
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			</Labelled>
			<Labelled name="Session: active eligible">
				<GuardSessionWorkBar
					session={sessionScopeFixture()}
					onMarkPrivate={noop}
					onFinish={noop}
					onContinueInNewSession={noop}
				/>
			</Labelled>
			<Labelled name="Session: checking on this device">
				<GuardSessionWorkBar
					session={sessionScopeFixture({
						sealed: true,
						share_state: "checking",
					})}
					onMarkPrivate={noop}
					onFinish={noop}
					onContinueInNewSession={noop}
				/>
			</Labelled>
			<Labelled name="Session: read-only usage data shared">
				<GuardSessionWorkBar
					session={sessionScopeFixture({
						sealed: true,
						share_state: "shared",
					})}
					onMarkPrivate={noop}
					onFinish={noop}
					onContinueInNewSession={noop}
				/>
			</Labelled>
			<Labelled name="Session: read-only not shared">
				<GuardSessionWorkBar
					session={sessionScopeFixture({
						sealed: true,
						share_state: "not_shared",
					})}
					onMarkPrivate={noop}
					onFinish={noop}
					onContinueInNewSession={noop}
				/>
			</Labelled>
			<Labelled name="Session: private">
				<GuardSessionWorkBar
					session={sessionScopeFixture({
						private: true,
						share_state: "private",
					})}
					onMarkPrivate={noop}
					onFinish={noop}
					onContinueInNewSession={noop}
				/>
			</Labelled>
		</div>
	),
};

/*
 * AGENT-REPORTED MISTAKEN BLOCKS. Fixtures follow core `desktop_guard.py`
 * (32-hex offer id, `sha256:` + 64-hex digest, disclosure = LABEL newline TERMS).
 * The choice is only ever drawn UNCHECKED: there is deliberately no prop that
 * pre-ticks it, so a story cannot show a consent the member never gave.
 */
const FP_DISCLOSURE =
	"Let agents report mistaken blocks\nOn this computer, agents can report mistaken Guard blocks to Acme Robotics for your selected work teams. Admins see each agent report's category and day.";
const fpFixture = (over: Record<string, unknown> = {}) =>
	guardWorkFalsePositive({
		tenant_id: "ten_acme",
		state: "off",
		paused: false,
		offer_id: null,
		disclosure_digest: null,
		disclosure: null,
		receipt_id: null,
		delivery: null,
		...over,
	});
const FP_OFFER = {
	offerId: "a".repeat(32),
	disclosureDigest: `sha256:${"b".repeat(64)}`,
	disclosure: FP_DISCLOSURE,
};
const fpProps = (
	over: Partial<GuardWorkFalsePositiveSectionProps> = {},
): GuardWorkFalsePositiveSectionProps => ({
	orgName: "Acme Robotics",
	falsePositive: fpFixture(),
	offer: FP_OFFER,
	onAccept: noop,
	onWithdraw: noop,
	onRetryOffer: noop,
	onRetryRead: noop,
	...over,
});
const fpDelivery = (status: string) => ({
	status,
	day: "2026-12-15",
	receipt_id:
		status === "submitted" ? "0123456789abcdef0123456789abcdef" : null,
});

export const FalsePositiveGallery: Story = {
	render: () => (
		<div className="grid w-[1240px] grid-cols-2 gap-x-8 gap-y-6 bg-canvas p-6">
			<Labelled name="Agent reports: off, offer open (unchecked)">
				<GuardWorkFalsePositiveSection {...fpProps()} />
			</Labelled>
			<Labelled name="Agent reports: off, loading the offer">
				<GuardWorkFalsePositiveSection
					{...fpProps({ offer: null, offerPhase: "loading" })}
				/>
			</Labelled>
			<Labelled name="Agent reports: off, offer failed">
				<GuardWorkFalsePositiveSection
					{...fpProps({ offer: null, offerPhase: "failed" })}
				/>
			</Labelled>
			<Labelled name="Agent reports: off, long wording">
				<GuardWorkFalsePositiveSection
					{...fpProps({
						offer: {
							...FP_OFFER,
							disclosure: `${FP_DISCLOSURE}\n${FP_DISCLOSURE}\n${FP_DISCLOSURE}`,
						},
					})}
				/>
			</Labelled>
			<Labelled name="Agent reports: off after withdrawal (receipt kept)">
				<GuardWorkFalsePositiveSection
					{...fpProps({
						offer: null,
						falsePositive: fpFixture({
							receipt_id: "fedcba9876543210fedcba9876543210",
							delivery: fpDelivery("submitted"),
						}),
					})}
				/>
			</Labelled>
			<Labelled name="Agent reports: on">
				<GuardWorkFalsePositiveSection
					{...fpProps({
						offer: null,
						falsePositive: fpFixture({
							state: "active",
							receipt_id: "fedcba9876543210fedcba9876543210",
						}),
					})}
				/>
			</Labelled>
			<Labelled name="Agent reports: on, paused">
				<GuardWorkFalsePositiveSection
					{...fpProps({
						offer: null,
						falsePositive: fpFixture({ state: "active", paused: true }),
					})}
				/>
			</Labelled>
			<Labelled name="Agent reports: turning off">
				<GuardWorkFalsePositiveSection
					{...fpProps({
						offer: null,
						falsePositive: fpFixture({ state: "withdrawal_pending" }),
					})}
				/>
			</Labelled>
			<Labelled name="Agent reports: grant unresolved">
				<GuardWorkFalsePositiveSection
					{...fpProps({
						offer: null,
						falsePositive: fpFixture({ state: "granting" }),
					})}
				/>
			</Labelled>
			<Labelled name="Agent reports: unavailable (disabled row)">
				<GuardWorkFalsePositiveSection
					{...fpProps({
						offer: null,
						falsePositive: fpFixture({ state: "unavailable" }),
					})}
				/>
			</Labelled>
			<Labelled name="Agent reports: unreadable">
				<GuardWorkFalsePositiveSection
					{...fpProps({ offer: null, falsePositive: null })}
				/>
			</Labelled>
			{[
				"submitted",
				"already_submitted",
				"pending",
				"delivery_unknown",
				"refused",
				"expired",
				"quota",
				"failed",
			].map((status) => (
				<Labelled key={status} name={`Delivery: ${status}`}>
					<GuardWorkFalsePositiveSection
						{...fpProps({
							offer: null,
							falsePositive: fpFixture({
								state: "active",
								delivery: fpDelivery(status),
							}),
						})}
					/>
				</Labelled>
			))}
			<Labelled name="Pause row with the conditional limitation">
				<GuardWorkSessionsCard
					orgName="Acme Robotics"
					scope={workScopeFixture()}
					falsePositiveLimits="conditional"
					onSaveTeams={noopTrue}
					onPause={noop}
					onResume={noop}
					onSendReport={noopTrue}
				/>
			</Labelled>
		</div>
	),
};
