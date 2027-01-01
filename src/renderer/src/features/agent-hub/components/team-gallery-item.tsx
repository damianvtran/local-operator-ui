import type { HubTeam } from "@shared/api/radient/types";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { type ReactNode, useState } from "react";
import { bareStarterRoleLabel } from "../../agents/utils/role-label";
import { hubDisplayName, orgTeamDisplayName } from "../display-name";
import { hubArt } from "./hub-art";
import { GalleryItem } from "./hub-directory";
import {
	memberCount,
	slotList,
	teamAuthor,
	teamDates,
	teamDescription,
	teamRecency,
	teamVersion,
} from "./org-team-summary";
import { TeamRosterOrgChart } from "./team-roster-org-chart";
import { type OrgTeamCatalogue, buildTeamRosterTree } from "./team-roster-tree";

/** List data is sufficient for identity and roles in both scopes. Only the public
 * collaboration brief needs a detail fetch; never add a private read here. */
export function TeamGalleryItem({
	team,
	catalogueTeams,
	orgCatalogue,
	featured,
	actions,
	feedback,
	children,
	onPreview,
	meta,
}: {
	team: HubTeam;
	/** The public listing or the already-indexed private listing, never a local lookup. */
	catalogueTeams?: readonly HubTeam[];
	orgCatalogue?: OrgTeamCatalogue;
	featured?: boolean;
	actions: ReactNode;
	feedback?: ReactNode;
	children?: ReactNode;
	onPreview?: (open: boolean) => void;
	meta?: ReactNode;
}) {
	// Subscribes to locale switches so leaf role labels repaint in place.
	useI18nLocale();
	const [open, setOpen] = useState(false);
	// Built on render while open (small tree) so leaf labels never go stale
	// inside a memo that does not track `t()`'s locale store.
	const rosterTree = open
		? buildTeamRosterTree(team, catalogueTeams, orgCatalogue)
		: null;
	const manager = team.manager?.trim();
	// Localize exact built-in seed manager slugs in display only; custom handles
	// and `team.manager` on the wire stay literal (`bareStarterRoleLabel`).
	const managerLabel =
		manager === "manager"
			? t("ui.hub.teams.manager")
			: manager
				? `${t("ui.hub.teams.manager_label")} ${bareStarterRoleLabel(manager) ?? manager}`
				: null;
	const count = team.members.length
		? t("ui.hub.teams.member_count", { count: memberCount(team) })
		: t("ui.hub.teams.no_members");
	const version = teamVersion(team);
	const recency = teamRecency(team);
	const dates = teamDates(team);
	const exact = [
		dates.created && t("ui.hub.teams.detail.created", { date: dates.created }),
		dates.updated && t("ui.hub.teams.detail.updated", { date: dates.updated }),
	]
		.filter(Boolean)
		.join(" · ");
	const byline = [
		teamAuthor(team),
		version && `v${version}`,
		!onPreview && team.project?.trim(),
		recency &&
			(recency.label === "updated"
				? t("ui.hub.teams.recency.updated", { when: recency.when })
				: t("ui.hub.teams.recency.created", { when: recency.when })),
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<GalleryItem
			name={orgCatalogue ? orgTeamDisplayName(team) : hubDisplayName(team.name)}
			art={hubArt("team", team.name)}
			featured={featured}
			description={teamDescription(team) ?? t("ui.hub.teams.no_description")}
			byline={byline}
			meta={meta}
			facts={[
				managerLabel,
				[count, slotList(team, orgCatalogue)].filter(Boolean).join(" "),
			]
				.filter(Boolean)
				.join(" · ")}
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				onPreview?.(next);
			}}
			actions={actions}
			feedback={feedback}
		>
			{rosterTree && (
				<div className="flex flex-col gap-2">
					<div className="flex items-baseline justify-between gap-2">
						<h3 className="font-medium text-body text-ink">
							{t("ui.hub.teams.brief.roster")}
						</h3>
						{rosterTree.totalMemberCount > 0 && (
							<span className="text-ink-dim text-meta tabular-nums">
								{t("ui.agents.teams.member_count", {
									count: rosterTree.totalMemberCount,
								})}
							</span>
						)}
					</div>
					<TeamRosterOrgChart tree={rosterTree} />
				</div>
			)}
			{children}
			{exact && <p className="text-meta text-ink-dim">{exact}</p>}
		</GalleryItem>
	);
}
