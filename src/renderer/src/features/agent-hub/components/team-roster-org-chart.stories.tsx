/**
 * Dedicated Storybook coverage for the Agent Hub team preview dialog and its
 * visual roster org chart across every layout mode, nesting pattern, theme,
 * direction, and edge case.
 */

import type { HubTeam } from "@shared/api/radient/types";
import { Button } from "@shared/components/ui";
import type { Meta, StoryObj } from "@storybook/react";
import { screen, userEvent } from "@storybook/test";
import "../../../styles/index.css";
import { hubDisplayName } from "../display-name";
import { TeamGalleryItem } from "./team-gallery-item";
import { TeamRosterOrgChart } from "./team-roster-org-chart";

const BASE_DATES = {
	created_date: "2026-08-14T12:00:00.000Z",
	updated_at: "2026-09-25T12:00:00.000Z",
};

const makeTeam = (
	overrides: Partial<HubTeam> & Pick<HubTeam, "id" | "name">,
): HubTeam => ({
	tenant_id: "tenant-story",
	account_id: "acct-story",
	account_metadata: { name: "Ana Perez", email: "ana@example.com" },
	description:
		"Coordinates planning, implementation, independent review, and verification inside a shared workspace.",
	manager: "manager",
	members: [],
	project: "Platform",
	version: "1.2.0",
	...BASE_DATES,
	...overrides,
});

/* ---------------------------------------------------------------- Fixtures */

const SOFTWARE_DEV = makeTeam({
	id: "team-sw-dev",
	name: "software-development",
	manager: "manager",
	members: [
		{ role: "architect", kind: "agent", count: 1 },
		{ role: "coder", kind: "agent", count: 2 },
		{ role: "reviewer", kind: "agent", count: 1 },
		{ role: "designer", kind: "specialist", count: 1 },
		{ role: "qa-tester", kind: "role", count: 1 },
	],
});

const ENGINEERING_PLATFORM = makeTeam({
	id: "team-eng-platform",
	name: "engineering-platform",
	manager: "platform-lead",
	members: [
		{ role: "infra-coder", kind: "agent", count: 2 },
		{ role: "security-auditor", kind: "specialist", count: 1 },
		{ role: "release-pilot", kind: "role", count: 1 },
		{ role: "sre-watcher", kind: "role", count: 1 },
	],
});

const QA_SQUAD = makeTeam({
	id: "team-qa-squad",
	name: "qa-squad",
	manager: "qa-lead",
	members: [
		{ role: "qa-auto", kind: "agent", count: 2 },
		{ role: "qa-manual", kind: "specialist", count: 1 },
	],
});

const DOCS_SQUAD = makeTeam({
	id: "team-docs-squad",
	name: "docs-squad",
	manager: "editor",
	members: [
		{ role: "writer", kind: "agent", count: 1 },
		{ role: "copy-qa", kind: "role", count: 1 },
	],
});

const FRONTEND_TEAM = makeTeam({
	id: "team-frontend",
	name: "frontend-team",
	manager: "fe-lead",
	members: [
		{ role: "ui-coder", kind: "agent", count: 2 },
		{ role: "qa-squad", kind: "team", count: 1 },
	],
});

const BACKEND_TEAM = makeTeam({
	id: "team-backend",
	name: "backend-team",
	manager: "be-lead",
	members: [
		{ role: "api-coder", kind: "agent", count: 2 },
		{ role: "qa-squad", kind: "team", count: 1 },
	],
});

const FULL_DESK = makeTeam({
	id: "team-full-desk",
	name: "Full desk",
	description:
		"A whole desk in one document: intake, screening, review, escalation and reporting.",
	manager: "desk-lead",
	members: [
		{ role: "intake-coordinator", kind: "role", count: 1 },
		{ role: "sanctions-screener", kind: "role", count: 3 },
		{ role: "second-line-reviewer", kind: "role", count: 2 },
		{ role: "escalation-officer", kind: "role", count: 1 },
		{ role: "regulatory-reporter", kind: "specialist", count: 1 },
		{ role: "records-archivist", kind: "specialist", count: 1 },
		{ role: "data-quality-checker", kind: "specialist", count: 2 },
		{ role: "client-liaison", kind: "role", count: 1 },
		{ role: "internal-auditor", kind: "specialist", count: 1 },
	],
});

/* Multi-level chain exceeding MAX_ROSTER_TREE_DEPTH (4) */
const DEPTH_5_TEAM = makeTeam({
	id: "team-d5",
	name: "leaf-cell",
	manager: "cell-lead",
	members: [{ role: "worker", kind: "agent", count: 2 }],
});
const DEPTH_4_TEAM = makeTeam({
	id: "team-d4",
	name: "deep-pod",
	manager: "pod-lead",
	members: [
		{ role: "leaf-cell", kind: "team", count: 1 },
		{ role: "analyst", kind: "specialist", count: 2 },
	],
});
const DEPTH_3_TEAM = makeTeam({
	id: "team-d3",
	name: "core-squad",
	manager: "squad-lead",
	members: [
		{ role: "deep-pod", kind: "team", count: 1 },
		{ role: "coder", kind: "agent", count: 1 },
	],
});
const DEPTH_2_TEAM = makeTeam({
	id: "team-d2",
	name: "product-dept",
	manager: "dept-lead",
	members: [{ role: "core-squad", kind: "team", count: 1 }],
});
const DEPTH_1_TEAM = makeTeam({
	id: "team-d1",
	name: "division-alpha",
	manager: "vp-product",
	members: [{ role: "product-dept", kind: "team", count: 1 }],
});
const DEPTH_0_TEAM = makeTeam({
	id: "team-d0",
	name: "global-org",
	manager: "chief-operator",
	members: [{ role: "division-alpha", kind: "team", count: 1 }],
});

/* Mutual + direct cyclic fixture */
const CYCLE_B = makeTeam({
	id: "team-cycle-b",
	name: "cycle-beta",
	manager: "beta-lead",
	members: [
		{ role: "cycle-alpha", kind: "team", count: 1 },
		{ role: "coder", kind: "agent", count: 1 },
	],
});
const CYCLE_A = makeTeam({
	id: "team-cycle-a",
	name: "cycle-alpha",
	manager: "alpha-lead",
	members: [
		{ role: "cycle-alpha", kind: "team", count: 1 },
		{ role: "cycle-beta", kind: "team", count: 1 },
	],
});

/* ---------------------------------------------------------------- Harness */

type DialogHarnessProps = {
	team: HubTeam;
	catalogueTeams?: readonly HubTeam[];
};

function TeamDialogHarness({ team, catalogueTeams }: DialogHarnessProps) {
	return (
		<div className="mx-auto max-w-md p-6">
			<TeamGalleryItem
				team={team}
				catalogueTeams={catalogueTeams}
				actions={
					<Button variant="tonal" size="sm" type="button">
						Add
					</Button>
				}
			/>
		</div>
	);
}

const openDialog = async (team: HubTeam) => {
	const trigger = await screen.findByRole("button", {
		name: hubDisplayName(team.name),
	});
	await userEvent.click(trigger);
	await screen.findByRole("dialog");
};

const dialogStory = (
	team: HubTeam,
	catalogueTeams?: readonly HubTeam[],
	extra?: Partial<StoryObj<typeof TeamDialogHarness>>,
): StoryObj<typeof TeamDialogHarness> => {
	const { args: extraArgs, ...restExtra } = extra ?? {};
	return {
		...restExtra,
		args: {
			team,
			catalogueTeams,
			...extraArgs,
		},
		play: async () => {
			await openDialog(team);
		},
	};
};

const meta: Meta<typeof TeamDialogHarness> = {
	title: "Agent Hub/Team Roster Org Chart",
	component: TeamDialogHarness,
	parameters: { layout: "fullscreen" },
};
export default meta;

type Story = StoryObj<typeof TeamDialogHarness>;

/** Standard 5-member team in classic top-down horizontal layout (dark theme). */
export const StandardFiveMember: Story = dialogStory(SOFTWARE_DEV, [
	SOFTWARE_DEV,
]);

/** Standard 5-member team in the light brand palette. */
export const StandardFiveMemberLight: Story = dialogStory(
	SOFTWARE_DEV,
	[SOFTWARE_DEV],
	{
		args: { theme: "localOperatorLight" } as Record<string, unknown>,
	},
);

/** Single direct report under manager: straight vertical connector, no horizontal rail stub. */
export const SingleReport: Story = dialogStory(
	makeTeam({
		id: "team-single",
		name: "regulatory-watch",
		manager: "watch-lead",
		members: [{ role: "analyst", kind: "specialist", count: 2 }],
	}),
);

/** 9-member wide roster using the 2-column center-spine paired layout with an odd final row. */
export const WideNineMemberPairedSpine: Story = dialogStory(FULL_DESK, [
	FULL_DESK,
]);

/** Compact team-of-teams (`leafSpan <= 4`): sub-team expands right beside a sibling agent on Row 2. */
export const NestedCompactHorizontal: Story = dialogStory(
	makeTeam({
		id: "team-compact-nested",
		name: "release-pod",
		manager: "vp-eng",
		members: [
			{ role: "architect", kind: "agent", count: 1 },
			{ role: "qa-squad", kind: "team", count: 1 },
		],
	}),
	[QA_SQUAD],
);

/** Two compact 2-member sub-teams side-by-side (`leafSpan === 4`). */
export const NestedTwoSmallTeamsHorizontal: Story = dialogStory(
	makeTeam({
		id: "team-two-small",
		name: "quality-guild",
		manager: "guild-lead",
		members: [
			{ role: "qa-squad", kind: "team", count: 1 },
			{ role: "docs-squad", kind: "team", count: 1 },
		],
	}),
	[QA_SQUAD, DOCS_SQUAD],
);

/** Wide teams-of-teams (`Engineering Org` -> `Software Development` + `Engineering Platform`) on branch-spine. */
export const NestedTeamsOfTeamsBranchSpine: Story = dialogStory(
	makeTeam({
		id: "team-eng-org",
		name: "engineering-org",
		manager: "vp-engineering",
		members: [
			{ role: "staff-architect", kind: "specialist", count: 1 },
			{ role: "software-development", kind: "team", count: 1 },
			{ role: "engineering-platform", kind: "team", count: 1 },
		],
	}),
	[SOFTWARE_DEV, ENGINEERING_PLATFORM],
);

/** Wide teams-of-teams in the light brand palette to verify alternating ground contrast. */
export const NestedTeamsLight: Story = dialogStory(
	makeTeam({
		id: "team-eng-org-light",
		name: "engineering-org",
		manager: "vp-engineering",
		members: [
			{ role: "staff-architect", kind: "specialist", count: 1 },
			{ role: "software-development", kind: "team", count: 1 },
			{ role: "engineering-platform", kind: "team", count: 1 },
		],
	}),
	[SOFTWARE_DEV, ENGINEERING_PLATFORM],
	{
		args: { theme: "localOperatorLight" } as Record<string, unknown>,
	},
);

/** Multi-level nesting through depth 3 with depth 4 capped cleanly while preserving member counts. */
export const MultiLevelNestingAndDepthCap: Story = dialogStory(DEPTH_0_TEAM, [
	DEPTH_0_TEAM,
	DEPTH_1_TEAM,
	DEPTH_2_TEAM,
	DEPTH_3_TEAM,
	DEPTH_4_TEAM,
	DEPTH_5_TEAM,
]);

/** Unresolved external sub-team renders cleanly as a distinct Team card with no dangling lines. */
export const UnresolvedSubTeam: Story = dialogStory(
	makeTeam({
		id: "team-unresolved",
		name: "cross-org-desk",
		manager: "program-lead",
		members: [
			{ role: "coordinator", kind: "role", count: 1 },
			{ role: "external-security-team", kind: "team", count: 1 },
		],
	}),
	[],
);

/** Direct self-cycle (`A -> A`) and mutual cycle (`A -> B -> A`) terminate with "Already shown above". */
export const CyclicReference: Story = dialogStory(CYCLE_A, [CYCLE_A, CYCLE_B]);

/** Diamond DAG: shared `qa-squad` expands cleanly under both `frontend-team` and `backend-team`. */
export const DiamondDag: Story = dialogStory(
	makeTeam({
		id: "team-diamond-root",
		name: "delivery-org",
		manager: "delivery-director",
		members: [
			{ role: "frontend-team", kind: "team", count: 1 },
			{ role: "backend-team", kind: "team", count: 1 },
		],
	}),
	[FRONTEND_TEAM, BACKEND_TEAM, QA_SQUAD],
);

/** Sub-team with `count > 1` displays `×2` on the sub-team header and expands its subtree once. */
export const SubTeamWithCount: Story = dialogStory(
	makeTeam({
		id: "team-count-subteam",
		name: "scaled-qa-org",
		manager: "release-lead",
		members: [
			{ role: "qa-squad", kind: "team", count: 2 },
			{ role: "triage-bot", kind: "agent", count: 3 },
		],
	}),
	[QA_SQUAD],
);

/** No manager declared: reports render as clean peers without orphaned upward stems. */
export const NoManagerWithReports: Story = dialogStory(
	makeTeam({
		id: "team-no-manager",
		name: "peer-review-pool",
		manager: "",
		members: [
			{ role: "reviewer", kind: "role", count: 2 },
			{ role: "fact-checker", kind: "specialist", count: 1 },
			{ role: "copy-editor", kind: "agent", count: 1 },
		],
	}),
);

/** Manager declared with no members: shows manager card and a single quiet "No members" note. */
export const ManagerWithNoMembers: Story = dialogStory(
	makeTeam({
		id: "team-manager-only",
		name: "watch-lead-no-roster",
		manager: "watch-lead",
		members: [],
	}),
);

/** Neither manager nor members: omits the sunken chart well and prints quiet "No members". */
export const EmptyTeam: Story = dialogStory(
	makeTeam({
		id: "team-empty",
		name: "scratch-team",
		description: "",
		manager: "",
		members: [],
	}),
);

/** Very long unbroken handles, duplicate slots, and a member whose handle matches the manager. */
export const VeryLongUnbrokenNames: Story = dialogStory(
	makeTeam({
		id: "team-long-names",
		name: "adversarial-handles",
		manager: "archivist-super-long-unbroken-manager-handle-0001",
		members: [
			{
				role: "archivist-super-long-unbroken-manager-handle-0001",
				kind: "specialist",
				count: 1,
			},
			{
				role: "superlongunbrokencompliancesanctionsadversemediaverificationagenthandle",
				kind: "agent",
				count: 2,
			},
			{ role: "duplicate-slot-agent", kind: "agent", count: 1 },
			{ role: "duplicate-slot-agent", kind: "agent", count: 1 },
			{ role: "custom-wire-kind-node", kind: "custom_tier", count: 1 },
		],
	}),
);

/** Narrow container (< 30rem) verifying automatic container-query collapse to start-spine across layouts. */
export const NarrowViewport: Story = {
	render: () => (
		<div className="mx-auto flex w-[22rem] flex-col gap-6 bg-elevated p-4">
			<section className="flex flex-col gap-2">
				<h3 className="font-medium text-body text-ink">
					5-member horizontal collapse
				</h3>
				<TeamRosterOrgChart
					team={SOFTWARE_DEV}
					catalogueTeams={[SOFTWARE_DEV]}
				/>
			</section>
			<section className="flex flex-col gap-2">
				<h3 className="font-medium text-body text-ink">
					9-member paired-spine collapse
				</h3>
				<TeamRosterOrgChart team={FULL_DESK} catalogueTeams={[FULL_DESK]} />
			</section>
			<section className="flex flex-col gap-2">
				<h3 className="font-medium text-body text-ink">
					Nested sub-teams collapse
				</h3>
				<TeamRosterOrgChart
					team={makeTeam({
						id: "team-narrow-nested",
						name: "release-pod",
						manager: "vp-eng",
						members: [
							{ role: "architect", kind: "agent", count: 1 },
							{ role: "qa-squad", kind: "team", count: 1 },
						],
					})}
					catalogueTeams={[QA_SQUAD]}
				/>
			</section>
		</div>
	),
};

/** Right-to-left (Urdu) rendering across horizontal, paired-spine, and nested branch-spine layouts. */
export const RtlUrdu: Story = {
	args: { locale: "ur" } as Record<string, unknown>,
	render: () => (
		<div className="mx-auto flex max-w-2xl flex-col gap-6 bg-elevated p-6">
			<TeamRosterOrgChart team={SOFTWARE_DEV} catalogueTeams={[SOFTWARE_DEV]} />
			<TeamRosterOrgChart team={FULL_DESK} catalogueTeams={[FULL_DESK]} />
			<TeamRosterOrgChart
				team={makeTeam({
					id: "team-rtl-nested",
					name: "engineering-org",
					manager: "vp-engineering",
					members: [
						{ role: "staff-architect", kind: "specialist", count: 1 },
						{ role: "software-development", kind: "team", count: 1 },
						{ role: "engineering-platform", kind: "team", count: 1 },
					],
				})}
				catalogueTeams={[SOFTWARE_DEV, ENGINEERING_PLATFORM]}
			/>
		</div>
	),
};
