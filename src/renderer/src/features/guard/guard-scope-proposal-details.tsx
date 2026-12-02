/**
 * Structured, `<bdi>`-isolated detail lines for an agent-proposed
 * `guard_work_scope` approval card. Shared between the floating notification
 * popup and Settings → Radient Guard so both surfaces disclose identical facts.
 */

import { listSeparator, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { type FC, Fragment, type ReactNode } from "react";
import type {
	GuardAgentScopeMode,
	GuardTeamScopeMode,
} from "../../../../shared/guard-work-scope";
import { ORG_MARK } from "./guard-org-mark";
import type { GuardWorkScopeProposalView } from "./guard-prompt-model";

const IsolatedNames: FC<{ names: readonly string[] }> = ({ names }) => {
	const sep = listSeparator();
	return (
		<>
			{names.map((name, index) => (
				<Fragment key={`${index}-${name}`}>
					{index > 0 ? sep : null}
					<bdi>{name}</bdi>
				</Fragment>
			))}
		</>
	);
};

const DetailLine: FC<{ template: string; value: ReactNode }> = ({
	template,
	value,
}) => {
	const parts = template.split(ORG_MARK);
	return (
		<>
			{parts.map((part, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: positional sentence pieces around a single marker.
				<Fragment key={index}>
					{index > 0 ? value : null}
					{part}
				</Fragment>
			))}
		</>
	);
};

function teamModeNode(
	mode: GuardTeamScopeMode,
	teamNames: readonly string[],
): ReactNode {
	switch (mode) {
		case "none":
			return t("ui.guard.work_agent_mode_none");
		case "all_org_teams":
			return t("ui.guard.work_team_mode_all_org");
		case "all_teams":
			return t("ui.guard.work_team_mode_all");
		case "selected":
			return teamNames.length > 0 ? (
				<IsolatedNames names={teamNames} />
			) : (
				t("ui.guard.work_team_mode_selected")
			);
	}
}

function agentModeNode(
	mode: GuardAgentScopeMode,
	agentNames: readonly string[],
): ReactNode {
	switch (mode) {
		case "none":
			return t("ui.guard.work_agent_mode_none");
		case "all":
			return t("ui.guard.work_agent_mode_all");
		case "selected":
			return agentNames.length > 0 ? (
				<IsolatedNames names={agentNames} />
			) : (
				t("ui.guard.work_agent_mode_selected")
			);
	}
}

export const GuardScopeProposalDetails: FC<{
	proposal: GuardWorkScopeProposalView;
}> = ({ proposal }) => {
	useI18nLocale();
	const items: { key: string; node: ReactNode }[] = [];

	if (proposal.teamScopeMode !== null) {
		items.push({
			key: "teams",
			node: (
				<DetailLine
					template={t("ui.guard.popup_scope_detail_teams", {
						value: ORG_MARK,
					})}
					value={teamModeNode(proposal.teamScopeMode, proposal.teamNames)}
				/>
			),
		});
	}

	if (proposal.agentScopeMode !== null) {
		items.push({
			key: "agents",
			node: (
				<DetailLine
					template={t("ui.guard.popup_scope_detail_agents", {
						value: ORG_MARK,
					})}
					value={agentModeNode(proposal.agentScopeMode, proposal.agentNames)}
				/>
			),
		});
	}

	if (proposal.includeChiefOfStaff !== null) {
		items.push({
			key: "cos",
			node: t("ui.guard.popup_scope_detail_cos", {
				value: proposal.includeChiefOfStaff
					? t("ui.guard.popup_scope_value_included")
					: t("ui.guard.popup_scope_value_not_included"),
			}),
		});
	}

	if (proposal.paused !== null) {
		items.push({
			key: "paused",
			node: t("ui.guard.popup_scope_detail_paused", {
				value: proposal.paused
					? t("ui.guard.popup_scope_value_paused")
					: t("ui.guard.popup_scope_value_active"),
			}),
		});
	}

	return (
		<div
			className="flex flex-col gap-1.5"
			data-testid="guard-scope-proposal-details"
		>
			{proposal.summary ? (
				<p
					className="text-body-sm text-ink"
					data-testid="guard-scope-proposal-summary"
				>
					<bdi>{proposal.summary}</bdi>
				</p>
			) : null}
			{items.length > 0 ? (
				<ul className="flex list-disc flex-col gap-1 ps-5 text-ink-muted text-meta">
					{items.map((item) => (
						<li key={item.key} data-scope-detail={item.key}>
							{item.node}
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
};
