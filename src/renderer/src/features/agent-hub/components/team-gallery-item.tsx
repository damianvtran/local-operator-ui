import type { HubTeam } from "@shared/api/radient/types";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { type ReactNode, useState } from "react";
import { hubDisplayName } from "../display-name";
import { hubArt } from "./hub-art";
import { GalleryItem } from "./hub-directory";
import {
	kindLabel,
	memberCount,
	slotList,
	teamAuthor,
	teamDates,
	teamDescription,
	teamRecency,
	teamVersion,
} from "./org-team-summary";

/** List data is sufficient for identity and roles in both scopes. Only the public
 * collaboration brief needs a detail fetch; never add a private read here. */
export function TeamGalleryItem({
	team,
	featured,
	actions,
	feedback,
	children,
	onPreview,
}: {
	team: HubTeam;
	featured?: boolean;
	actions: ReactNode;
	feedback?: ReactNode;
	children?: ReactNode;
	onPreview?: (open: boolean) => void;
}) {
	useI18nLocale();
	const [open, setOpen] = useState(false);
	const manager = team.manager?.trim();
	const managerLabel =
		manager === "manager"
			? t("ui.hub.teams.manager")
			: manager
				? `${t("ui.hub.teams.manager_label")} ${manager}`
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
			name={hubDisplayName(team.name)}
			art={hubArt("team", team.name)}
			featured={featured}
			description={teamDescription(team) ?? t("ui.hub.teams.no_description")}
			byline={byline}
			facts={[managerLabel, [count, slotList(team)].filter(Boolean).join(" ")]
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
			<div className="flex flex-col gap-2">
				<h3 className="font-medium text-body text-ink">
					{t("ui.hub.teams.brief.roster")}
				</h3>
				<div className="text-body-sm text-ink-muted">
					{[managerLabel, count].filter(Boolean).join(" · ")}
				</div>
				{team.members.length > 0 && (
					<ul className="flex flex-wrap gap-x-4 gap-y-1">
						{team.members.map((slot) => (
							<li
								key={`${slot.kind}:${slot.role}`}
								className="flex items-baseline gap-1.5"
							>
								<bdi className="text-body-sm text-ink-muted">{slot.role}</bdi>
								<span className="text-ink-dim text-meta">
									{kindLabel(slot.kind)}
								</span>
								{slot.count > 1 && (
									<span className="text-ink-dim text-meta tabular-nums">
										×{slot.count}
									</span>
								)}
							</li>
						))}
					</ul>
				)}
			</div>
			{children}
			{exact && <p className="text-meta text-ink-dim">{exact}</p>}
		</GalleryItem>
	);
}
