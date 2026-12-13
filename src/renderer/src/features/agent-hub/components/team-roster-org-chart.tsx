import type { HubTeam } from "@shared/api/radient/types";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Bot, RotateCcw, Users } from "lucide-react";
import { type CSSProperties, useMemo } from "react";
import { kindLabel } from "./org-team-summary";
import {
	type RosterManager,
	type RosterMemberNode,
	type RosterTeamTree,
	buildTeamRosterTree,
} from "./team-roster-tree";

export type TeamRosterOrgChartProps =
	| {
			/** Pre-built org-chart tree from `buildTeamRosterTree`. */
			tree: RosterTeamTree;
			team?: never;
			catalogueTeams?: never;
	  }
	| {
			/** Team whose roster is visualised. */
			team: HubTeam;
			/** Already-loaded catalogue teams used client-side to expand `kind: "team"` branches. */
			catalogueTeams?: readonly HubTeam[];
			tree?: never;
	  };

/**
 * Visual org chart for a hub team's roster inside the Agent Hub preview dialog.
 *
 * Uses CSS container queries (`@container/roster`) so a single semantic
 * `<ul>`/`<li>` tree adapts between classic top-down horizontal branches,
 * 2-column center-spine paired branches (for 6+ leaf reports), and crisp
 * inline-start vertical spines (for wide nested sub-teams or narrow dialogs)
 * without duplicating DOM nodes or triggering horizontal scroll.
 */
export function TeamRosterOrgChart(props: TeamRosterOrgChartProps) {
	useI18nLocale();

	const tree = useMemo(
		() => props.tree ?? buildTeamRosterTree(props.team, props.catalogueTeams),
		[props.tree, props.team, props.catalogueTeams],
	);

	// Do not paint an empty sunken well when the team has neither manager nor members.
	if (tree.manager === null && tree.members.length === 0) {
		return (
			<p className="text-body-sm text-ink-dim">
				{t("ui.hub.teams.no_members")}
			</p>
		);
	}

	return (
		<div
			data-testid="team-roster-org-chart"
			data-roster-layout={tree.layout}
			className="rounded-md bg-sunken p-4 @container/roster"
		>
			<RosterLevel tree={tree} />
		</div>
	);
}

/**
 * Start-spine connectors drawn inside each `<li>` when a level renders as a
 * vertical tree (narrow viewports for horizontal/paired levels, or all widths
 * for `branch-spine`). `pt-2.5` (10px) + 20px places the tick dead-centre on
 * every node's leading icon tile, and the last item stops at +1px so the
 * L-corner closes cleanly with zero dangling tail.
 */
function StartSpineConnectors({
	isLast,
	wideHidden = false,
}: {
	isLast: boolean;
	wideHidden?: boolean;
}) {
	return (
		<>
			<span
				aria-hidden="true"
				className={cn(
					"pointer-events-none absolute -start-3 top-0 w-0 border-control border-s",
					isLast ? "h-[calc(0.625rem+1.25rem+1px)]" : "bottom-0",
					wideHidden && "@min-[30rem]/roster:hidden",
				)}
			/>
			<span
				aria-hidden="true"
				className={cn(
					"pointer-events-none absolute -start-3 top-[calc(0.625rem+1.25rem)] w-3 border-control border-t",
					wideHidden && "@min-[30rem]/roster:hidden",
				)}
			/>
		</>
	);
}

function RosterLevel({ tree }: { tree: RosterTeamTree }) {
	const { manager, members, layout, hasExpandedSubteam } = tree;

	// Manager with no members: show manager card + quiet "No members", no dangling stem.
	if (members.length === 0) {
		return (
			<div className="flex flex-col items-center gap-2.5">
				{manager && <ManagerNode manager={manager} />}
				<p className="text-body-sm text-ink-dim">
					{t("ui.hub.teams.no_members")}
				</p>
			</div>
		);
	}

	// No manager: render members cleanly as peers without orphaned upward stems.
	if (manager === null) {
		if (layout === "single") {
			const only = members[0];
			return (
				<ul className="flex w-full justify-center">
					<li
						className={cn(
							"flex min-w-0 justify-center",
							only.teamRef?.subtree ? "w-full" : "w-full max-w-xs",
						)}
					>
						<MemberNode member={only} />
					</li>
				</ul>
			);
		}
		if (layout === "branch-spine") {
			return (
				<ul className="flex w-full flex-col gap-3">
					{members.map((member) => (
						<li key={member.id} className="min-w-0">
							<MemberNode
								member={member}
								constrainLeafWidth={!member.teamRef?.subtree}
							/>
						</li>
					))}
				</ul>
			);
		}
		if (layout === "paired-spine") {
			return (
				<ul className="grid w-full grid-cols-1 gap-2.5 @min-[30rem]/roster:grid-cols-2">
					{members.map((member) => (
						<li key={member.id} className="flex min-w-0 items-start">
							<MemberNode member={member} />
						</li>
					))}
				</ul>
			);
		}
		return (
			<ul className="flex w-full flex-col gap-2.5 @min-[30rem]/roster:flex-row @min-[30rem]/roster:items-start">
				{members.map((member) => {
					const spanStyle = hasExpandedSubteam
						? ({ "--roster-span": String(member.leafSpan) } as CSSProperties)
						: undefined;
					return (
						<li
							key={member.id}
							style={spanStyle}
							className={cn(
								"min-w-0 @min-[30rem]/roster:basis-0",
								hasExpandedSubteam
									? "@min-[30rem]/roster:[flex-grow:var(--roster-span)]"
									: "@min-[30rem]/roster:flex-1",
							)}
						>
							<MemberNode member={member} compactNested={hasExpandedSubteam} />
						</li>
					);
				})}
			</ul>
		);
	}

	// Single direct report under manager: straight vertical stem, no rail stub.
	if (layout === "single") {
		const only = members[0];
		return (
			<div className="flex flex-col items-center">
				<ManagerNode manager={manager} />
				<div aria-hidden="true" className="h-4 w-0 border-control border-s" />
				<ul className="flex w-full justify-center">
					<li
						className={cn(
							"flex min-w-0 justify-center",
							only.teamRef?.subtree ? "w-full" : "w-full max-w-xs",
						)}
					>
						<MemberNode member={only} />
					</li>
				</ul>
			</div>
		);
	}

	// Wide nested sub-teams: inline-start spine gives each branch full width.
	if (layout === "branch-spine") {
		return (
			<div className="flex flex-col items-start">
				<ManagerNode manager={manager} />
				<ul className="flex w-full flex-col ps-6">
					{members.map((member, index) => {
						const isLast = index === members.length - 1;
						return (
							<li key={member.id} className="relative min-w-0 pt-2.5">
								<StartSpineConnectors isLast={isLast} />
								<MemberNode
									member={member}
									constrainLeafWidth={!member.teamRef?.subtree}
								/>
							</li>
						);
					})}
				</ul>
			</div>
		);
	}

	// 6+ leaf reports (or 4-5 with long labels): 2-column center-spine paired chart at >= 30rem.
	if (layout === "paired-spine") {
		const totalRows = Math.ceil(members.length / 2);
		return (
			<div className="flex flex-col items-start @min-[30rem]/roster:items-center">
				<ManagerNode manager={manager} />
				<div
					aria-hidden="true"
					className="hidden h-2 w-0 border-control border-s @min-[30rem]/roster:block"
				/>
				<ul className="flex w-full flex-col ps-6 @min-[30rem]/roster:grid @min-[30rem]/roster:grid-cols-2 @min-[30rem]/roster:ps-0">
					{members.map((member, index) => {
						const isLast = index === members.length - 1;
						const isEven = index % 2 === 0;
						const rowIndex = Math.floor(index / 2);
						const isLastRow = rowIndex === totalRows - 1;
						return (
							<li
								key={member.id}
								className={cn(
									"relative flex min-w-0 items-start pt-2.5",
									isEven
										? "@min-[30rem]/roster:pe-5"
										: "@min-[30rem]/roster:ps-5",
								)}
							>
								<StartSpineConnectors isLast={isLast} wideHidden />
								{isEven && (
									<span
										aria-hidden="true"
										className={cn(
											"pointer-events-none absolute -end-px top-0 hidden w-0 border-control border-s @min-[30rem]/roster:block",
											isLastRow ? "h-[calc(0.625rem+1.25rem+1px)]" : "bottom-0",
										)}
									/>
								)}
								<span
									aria-hidden="true"
									className={cn(
										"pointer-events-none absolute top-[calc(0.625rem+1.25rem)] hidden w-5 border-control border-t @min-[30rem]/roster:block",
										isEven ? "end-0" : "start-0",
									)}
								/>
								<MemberNode member={member} />
							</li>
						);
					})}
				</ul>
			</div>
		);
	}

	// Classic top-down horizontal org chart at >= 30rem, collapsing cleanly to start-spine below.
	return (
		<div className="flex flex-col items-start @min-[30rem]/roster:items-center">
			<ManagerNode manager={manager} />
			<div
				aria-hidden="true"
				className="hidden h-4 w-0 border-control border-s @min-[30rem]/roster:block"
			/>
			<ul className="flex w-full flex-col ps-6 @min-[30rem]/roster:flex-row @min-[30rem]/roster:items-start @min-[30rem]/roster:justify-center @min-[30rem]/roster:ps-0">
				{members.map((member, index) => {
					const isFirst = index === 0;
					const isLast = index === members.length - 1;
					const spanStyle = hasExpandedSubteam
						? ({ "--roster-span": String(member.leafSpan) } as CSSProperties)
						: undefined;
					return (
						<li
							key={member.id}
							style={spanStyle}
							className={cn(
								"relative min-w-0 pt-2.5 @min-[30rem]/roster:flex @min-[30rem]/roster:basis-0 @min-[30rem]/roster:flex-col @min-[30rem]/roster:items-center @min-[30rem]/roster:px-1.5 @min-[30rem]/roster:pt-4",
								hasExpandedSubteam
									? "@min-[30rem]/roster:[flex-grow:var(--roster-span)]"
									: "@min-[30rem]/roster:flex-1",
							)}
						>
							<StartSpineConnectors isLast={isLast} wideHidden />
							<span
								aria-hidden="true"
								className={cn(
									"pointer-events-none absolute top-0 hidden border-control border-t @min-[30rem]/roster:block",
									isFirst && "start-1/2 end-0",
									!isFirst && !isLast && "inset-x-0",
									isLast && "start-0 end-[calc(50%-1px)]",
								)}
							/>
							<span
								aria-hidden="true"
								className="pointer-events-none absolute top-0 start-1/2 hidden h-4 w-0 border-control border-s @min-[30rem]/roster:block"
							/>
							<MemberNode member={member} compactNested={hasExpandedSubteam} />
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function ManagerNode({ manager }: { manager: RosterManager }) {
	return (
		<div
			data-roster-node="manager"
			className="inline-flex max-w-full items-center gap-2.5 rounded-sm border border-hairline-strong bg-surface px-3 py-2 text-start"
		>
			<span
				aria-hidden="true"
				className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-accent-wash text-accent"
			>
				<Bot aria-hidden="true" className="size-3.5" />
			</span>
			<div className="flex min-w-0 flex-col">
				{manager.isGeneric ? (
					<span className="font-medium text-body-sm text-ink">
						{t("ui.hub.teams.manager")}
					</span>
				) : (
					<>
						<bdi className="font-medium text-body-sm text-ink [overflow-wrap:anywhere]">
							{manager.raw}
						</bdi>
						<span className="text-ink-dim text-meta">
							{t("ui.hub.teams.manager")}
						</span>
					</>
				)}
			</div>
		</div>
	);
}

function MemberNode({
	member,
	compactNested = false,
	constrainLeafWidth = false,
}: {
	member: RosterMemberNode;
	compactNested?: boolean;
	constrainLeafWidth?: boolean;
}) {
	if (member.isTeam) {
		const ref = member.teamRef;
		if (ref?.subtree) {
			return (
				<ExpandedTeamBranch
					member={member}
					subtree={ref.subtree}
					memberCount={ref.memberCount}
					compactNested={compactNested}
				/>
			);
		}
		return (
			<LeafTeamNode member={member} constrainLeafWidth={constrainLeafWidth} />
		);
	}

	const kindText = kindLabel(member.kind);
	return (
		<div
			data-roster-node="member"
			className={cn(
				"flex w-full min-w-0 items-start gap-2 rounded-sm border border-hairline bg-surface px-2.5 py-2 text-start",
				constrainLeafWidth && "@min-[30rem]/roster:max-w-xs",
			)}
		>
			<span
				aria-hidden="true"
				className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm bg-sunken text-ink-muted"
			>
				<Bot aria-hidden="true" className="size-3" />
			</span>
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<bdi className="font-medium text-body-sm text-ink [overflow-wrap:anywhere]">
					{member.displayName}
				</bdi>
				{(kindText || member.count > 1) && (
					<div className="flex flex-wrap items-center gap-1.5">
						{kindText && (
							<span className="text-ink-dim text-meta">{kindText}</span>
						)}
						{member.count > 1 && (
							<span className="rounded-sm bg-sunken px-1.5 py-0.5 font-medium text-ink-muted text-meta leading-none tabular-nums">
								×{member.count}
							</span>
						)}
					</div>
				)}
			</div>
		</div>
	);
}

function LeafTeamNode({
	member,
	constrainLeafWidth = false,
}: {
	member: RosterMemberNode;
	constrainLeafWidth?: boolean;
}) {
	const ref = member.teamRef;
	const kindText = kindLabel(member.kind);

	const isCycle = Boolean(ref?.cycle);
	const isDepthCappedWithCount = Boolean(
		!isCycle && ref?.depthCapped && ref.memberCount > 0,
	);
	const depthCappedManager =
		!isCycle && ref?.depthCapped && ref.memberCount === 0 ? ref.manager : null;
	const isResolvedEmpty = Boolean(
		!isCycle && !ref?.depthCapped && ref?.resolved && !ref.subtree,
	);
	const hasStatusNote =
		isCycle ||
		isDepthCappedWithCount ||
		depthCappedManager !== null ||
		isResolvedEmpty;

	return (
		<div
			data-roster-node="team"
			data-roster-team-state={
				ref?.cycle
					? "cycle"
					: ref?.depthCapped
						? "depth-capped"
						: ref?.resolved
							? "empty"
							: "unresolved"
			}
			className={cn(
				"flex w-full min-w-0 items-start gap-2 rounded-sm border border-hairline-strong bg-surface px-2.5 py-2 text-start",
				constrainLeafWidth && "@min-[30rem]/roster:max-w-xs",
			)}
		>
			<span
				aria-hidden="true"
				className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-accent-alt-wash text-accent-alt"
			>
				<Users aria-hidden="true" className="size-3.5" />
			</span>
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<bdi className="font-medium text-body-sm text-ink [overflow-wrap:anywhere]">
					{member.displayName}
				</bdi>
				<div className="flex flex-wrap items-center gap-1.5">
					{kindText && (
						<span className="text-ink-dim text-meta">{kindText}</span>
					)}
					{member.count > 1 && (
						<span className="rounded-sm bg-sunken px-1.5 py-0.5 font-medium text-ink-muted text-meta leading-none tabular-nums">
							×{member.count}
						</span>
					)}
				</div>
				{hasStatusNote && (
					<span className="flex items-center gap-1 text-ink-dim text-meta">
						{isCycle && (
							<RotateCcw aria-hidden="true" className="size-3 shrink-0" />
						)}
						<span className="min-w-0 [overflow-wrap:anywhere]">
							{isCycle ? (
								t("ui.hub.teams.roster.cycle_note")
							) : isDepthCappedWithCount ? (
								t("ui.agents.teams.member_count", {
									count: ref?.memberCount ?? 0,
								})
							) : depthCappedManager ? (
								depthCappedManager.isGeneric ? (
									t("ui.hub.teams.manager")
								) : (
									<>
										{t("ui.hub.teams.manager_label")}{" "}
										<bdi>{depthCappedManager.raw}</bdi>
									</>
								)
							) : (
								t("ui.hub.teams.no_members")
							)}
						</span>
					</span>
				)}
			</div>
		</div>
	);
}

function ExpandedTeamBranch({
	member,
	subtree,
	memberCount,
	compactNested = false,
}: {
	member: RosterMemberNode;
	subtree: RosterTeamTree;
	memberCount: number;
	compactNested?: boolean;
}) {
	const kindText = kindLabel(member.kind);
	// Alternate canvas / sunken across nesting depths so nested team frames stay
	// perceptually distinct while inner surface cards always step above them.
	const branchGround = member.depth % 2 === 1 ? "bg-canvas" : "bg-sunken";

	return (
		<div
			data-roster-node="team-branch"
			data-roster-depth={member.depth}
			className={cn(
				"w-full min-w-0 rounded-sm border border-hairline-strong text-start",
				branchGround,
				compactNested ? "p-2.5" : "p-3",
			)}
		>
			<div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-hairline border-b pb-2">
				<div className="flex min-w-0 items-center gap-2">
					<span
						aria-hidden="true"
						className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-accent-alt-wash text-accent-alt"
					>
						<Users aria-hidden="true" className="size-3.5" />
					</span>
					<div className="flex min-w-0 flex-col">
						<bdi className="font-medium text-body-sm text-ink [overflow-wrap:anywhere]">
							{member.displayName}
						</bdi>
						<div className="flex flex-wrap items-center gap-1.5">
							{kindText && (
								<span className="text-ink-dim text-meta">{kindText}</span>
							)}
							{member.count > 1 && (
								<span className="rounded-sm bg-surface px-1.5 py-0.5 font-medium text-ink-muted text-meta leading-none tabular-nums">
									×{member.count}
								</span>
							)}
						</div>
					</div>
				</div>
				{memberCount > 0 && (
					<span className="shrink-0 text-ink-dim text-meta tabular-nums">
						{t("ui.agents.teams.member_count", { count: memberCount })}
					</span>
				)}
			</div>
			<div className="pt-3">
				<RosterLevel tree={subtree} />
			</div>
		</div>
	);
}
