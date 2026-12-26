import type { HubTeam } from "@shared/api/radient/types";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Bot, RotateCcw, Users } from "lucide-react";
import type { CSSProperties } from "react";
import { bareStarterRoleLabel } from "../../agents/utils/role-label";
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
 * Uses CSS container queries (`@container/roster`) on both the outer well and
 * each expanded sub-team branch so a single semantic `<ul>`/`<li>` tree adapts
 * between classic top-down horizontal branches, 2-column center-spine paired
 * branches, and inline-start vertical spines without duplicating DOM nodes or
 * triggering horizontal scroll.
 */
export function TeamRosterOrgChart(props: TeamRosterOrgChartProps) {
	useI18nLocale();

	// Derived per render (small tree) so `t()` inside `buildTeamRosterTree`
	// re-reads the active locale after a language switch.
	const tree =
		props.tree ?? buildTeamRosterTree(props.team, props.catalogueTeams);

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
						<li key={member.id} className="flex min-w-0 items-stretch">
							<MemberNode member={member} stretchHeight />
						</li>
					))}
				</ul>
			);
		}
		return (
			<ul
				className={cn(
					"flex w-full flex-col gap-2.5 @min-[30rem]/roster:flex-row",
					hasExpandedSubteam
						? "@min-[30rem]/roster:items-start"
						: "@min-[30rem]/roster:items-stretch",
				)}
			>
				{members.map((member) => {
					const spanStyle = hasExpandedSubteam
						? ({ "--roster-span": String(member.leafSpan) } as CSSProperties)
						: undefined;
					return (
						<li
							key={member.id}
							style={spanStyle}
							className={cn(
								"flex min-w-0 @min-[30rem]/roster:basis-0",
								hasExpandedSubteam
									? "@min-[30rem]/roster:[flex-grow:var(--roster-span)]"
									: "@min-[30rem]/roster:flex-1",
							)}
						>
							<MemberNode
								member={member}
								compactNested={hasExpandedSubteam}
								centeredHorizontal
								stretchHeight={!hasExpandedSubteam}
							/>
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

	// 6+ leaf reports (or 4-5 long/nested leaf reports): 2-column center-spine paired chart at >= 30rem.
	// Row 0's wide top padding carries the continuous vertical drop from the manager card directly
	// along the exact grid seam (`-end-px`), avoiding any separate stem div that could jog by 1px.
	if (layout === "paired-spine") {
		const totalRows = Math.ceil(members.length / 2);
		return (
			<div className="flex flex-col items-start @min-[30rem]/roster:items-center">
				<ManagerNode manager={manager} />
				<ul className="flex w-full flex-col ps-6 @min-[30rem]/roster:grid @min-[30rem]/roster:grid-cols-2 @min-[30rem]/roster:ps-0">
					{members.map((member, index) => {
						const isLast = index === members.length - 1;
						const isEven = index % 2 === 0;
						const rowIndex = Math.floor(index / 2);
						const isFirstRow = rowIndex === 0;
						const isLastRow = rowIndex === totalRows - 1;
						return (
							<li
								key={member.id}
								className={cn(
									"relative flex min-w-0 items-stretch pt-2.5",
									isFirstRow && "@min-[30rem]/roster:pt-4",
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
											isLastRow
												? isFirstRow
													? "h-[calc(1rem+1.25rem+1px)]"
													: "h-[calc(0.625rem+1.25rem+1px)]"
												: "bottom-0",
										)}
									/>
								)}
								<span
									aria-hidden="true"
									className={cn(
										"pointer-events-none absolute hidden w-5 border-control border-t @min-[30rem]/roster:block",
										isFirstRow
											? "top-[calc(1rem+1.25rem)]"
											: "top-[calc(0.625rem+1.25rem)]",
										isEven ? "end-0" : "start-0",
									)}
								/>
								<MemberNode member={member} stretchHeight />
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
			<ul
				className={cn(
					"flex w-full flex-col ps-6 @min-[30rem]/roster:flex-row @min-[30rem]/roster:justify-center @min-[30rem]/roster:ps-0",
					hasExpandedSubteam
						? "@min-[30rem]/roster:items-start"
						: "@min-[30rem]/roster:items-stretch",
				)}
			>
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
								"relative min-w-0 pt-2.5 @min-[30rem]/roster:flex @min-[30rem]/roster:basis-0 @min-[30rem]/roster:flex-col @min-[30rem]/roster:items-stretch @min-[30rem]/roster:px-1.5 @min-[30rem]/roster:pt-4",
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
							<MemberNode
								member={member}
								compactNested={hasExpandedSubteam}
								centeredHorizontal
								stretchHeight={!hasExpandedSubteam}
							/>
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
						<span className="block font-medium text-body-sm text-ink [overflow-wrap:anywhere]">
							{/* `manager.raw` stays canonical; only exact seed slugs localize for display. */}
							<bdi>{bareStarterRoleLabel(manager.raw) ?? manager.raw}</bdi>
						</span>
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
	centeredHorizontal = false,
	stretchHeight = false,
}: {
	member: RosterMemberNode;
	compactNested?: boolean;
	constrainLeafWidth?: boolean;
	centeredHorizontal?: boolean;
	stretchHeight?: boolean;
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
			<LeafTeamNode
				member={member}
				constrainLeafWidth={constrainLeafWidth}
				centeredHorizontal={centeredHorizontal}
				stretchHeight={stretchHeight}
			/>
		);
	}

	const kindText = kindLabel(member.kind);
	return (
		<div
			data-roster-node="member"
			className={cn(
				"flex w-full min-w-0 items-start gap-2 rounded-sm border border-hairline bg-surface px-2.5 py-2 text-start",
				stretchHeight && "h-full",
				constrainLeafWidth && "@min-[30rem]/roster:max-w-xs",
				centeredHorizontal &&
					"@min-[30rem]/roster:flex-col @min-[30rem]/roster:items-center @min-[30rem]/roster:gap-1.5 @min-[30rem]/roster:px-2 @min-[30rem]/roster:py-2.5 @min-[30rem]/roster:text-center",
			)}
		>
			<span
				aria-hidden="true"
				className={cn(
					"mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm bg-sunken text-ink-muted",
					centeredHorizontal && "@min-[30rem]/roster:mt-0",
				)}
			>
				<Bot aria-hidden="true" className="size-3" />
			</span>
			<div
				className={cn(
					"flex w-full min-w-0 flex-1 flex-col gap-0.5",
					centeredHorizontal && "@min-[30rem]/roster:items-center",
				)}
			>
				<span className="block w-full font-medium text-body-sm text-ink [overflow-wrap:anywhere]">
					<bdi>{member.displayName}</bdi>
				</span>
				{(kindText || member.count > 1) && (
					<div
						className={cn(
							"flex flex-wrap items-center gap-1.5",
							centeredHorizontal && "@min-[30rem]/roster:justify-center",
						)}
					>
						{kindText && (
							<span className="text-ink-dim text-meta">{kindText}</span>
						)}
						{member.count > 1 && (
							<span
								dir="ltr"
								className="rounded-sm bg-sunken px-1.5 py-0.5 font-medium text-ink-muted text-meta leading-none tabular-nums"
							>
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
	centeredHorizontal = false,
	stretchHeight = false,
}: {
	member: RosterMemberNode;
	constrainLeafWidth?: boolean;
	centeredHorizontal?: boolean;
	stretchHeight?: boolean;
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
				stretchHeight && "h-full",
				constrainLeafWidth && "@min-[30rem]/roster:max-w-xs",
				centeredHorizontal &&
					"@min-[30rem]/roster:flex-col @min-[30rem]/roster:items-center @min-[30rem]/roster:gap-1.5 @min-[30rem]/roster:px-2 @min-[30rem]/roster:py-2.5 @min-[30rem]/roster:text-center",
			)}
		>
			<span
				aria-hidden="true"
				className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-accent-alt-wash text-accent-alt"
			>
				<Users aria-hidden="true" className="size-3.5" />
			</span>
			<div
				className={cn(
					"flex w-full min-w-0 flex-1 flex-col gap-0.5",
					centeredHorizontal && "@min-[30rem]/roster:items-center",
				)}
			>
				<span className="block w-full font-medium text-body-sm text-ink [overflow-wrap:anywhere]">
					<bdi>{member.displayName}</bdi>
				</span>
				<div
					className={cn(
						"flex flex-wrap items-center gap-1.5",
						centeredHorizontal && "@min-[30rem]/roster:justify-center",
					)}
				>
					{kindText && (
						<span className="text-ink-dim text-meta">{kindText}</span>
					)}
					{member.count > 1 && (
						<span
							dir="ltr"
							className="rounded-sm bg-sunken px-1.5 py-0.5 font-medium text-ink-muted text-meta leading-none tabular-nums"
						>
							×{member.count}
						</span>
					)}
				</div>
				{hasStatusNote && (
					<span
						className={cn(
							"flex items-start gap-1 text-ink-dim text-meta",
							centeredHorizontal && "@min-[30rem]/roster:justify-center",
						)}
					>
						{isCycle && (
							<RotateCcw
								aria-hidden="true"
								className="mt-0.5 size-3 shrink-0"
							/>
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
						<span className="block font-medium text-body-sm text-ink [overflow-wrap:anywhere]">
							<bdi>{member.displayName}</bdi>
						</span>
						<div className="flex flex-wrap items-center gap-1.5">
							{kindText && (
								<span className="text-ink-dim text-meta">{kindText}</span>
							)}
							{member.count > 1 && (
								<span
									dir="ltr"
									className="rounded-sm bg-surface px-1.5 py-0.5 font-medium text-ink-muted text-meta leading-none tabular-nums"
								>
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
			{/* Own `@container/roster` so nested sub-teams measure their own branch width rather than the dialog root. */}
			<div className="pt-3 @container/roster">
				<RosterLevel tree={subtree} />
			</div>
		</div>
	);
}
