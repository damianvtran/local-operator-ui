/**
 * Run-activity and system sections inside `<OverviewCard>`:
 * `todos`, `subagents`, `jobs`, `monitors`, `wakes`, and `mcp`.
 *
 * Isolation & hoisting invariants (`redesign-spec.md` §3.4, §6.1):
 * - `useRunDetailsClock` lives strictly inside `OverviewSubagentsSection` and
 *   `OverviewJobsSection` so untimed sections (`todos`, `monitors`, `wakes`)
 *   and `ChatContent` NEVER re-render on elapsed ticks.
 * - `useJobCancel` + `<JobCancelPopover>`, `useMonitorCancel` +
 *   `<MonitorCancelDialog>`, and `useWakeCancel` + `<WakeCancelPopover>` are
 *   hoisted ABOVE each section's `length > 0` gate so cancel confirmations and
 *   refusals survive momentary canonical re-read list churn.
 */

import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { Button } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	CircleAlert,
	type LucideIcon,
	Square,
	SquareCheck,
	SquareDashed,
	SquareSlash,
} from "lucide-react";
import { type FC, memo, useMemo, useState } from "react";
import { MusicJobMotif } from "../../canonical/music-job-motif";
import { JobCancelPopover } from "../run-details/job-cancel-popover";
import {
	type JobControls,
	jobRowCanCancel,
} from "../run-details/job-controls-model";
import { MonitorCancelDialog } from "../run-details/monitor-cancel-dialog";
import { RunDetailMcp } from "../run-details/run-detail-mcp";
import {
	type McpServerRow,
	type RunDetails,
	type SubagentRow,
	type TodoItemStatus,
	type TodoItemView,
	childOpenable,
	isOpenRow,
	mcpProblemNames,
} from "../run-details/run-detail-model";
import { MonitorRowView } from "../run-details/run-detail-monitors";
import {
	DetailLine,
	SubagentRowBody,
} from "../run-details/run-detail-row-parts";
import { RunDetailWakes } from "../run-details/run-detail-wakes";
import { useRunDetailsClock } from "../run-details/run-details-clock";
import { useJobCancel } from "../run-details/use-job-cancel";
import type { McpRemedyControls } from "../run-details/use-mcp-remedy";
import { useMonitorCancel } from "../run-details/use-monitor-cancel";
import type { MonitorControls } from "../run-details/use-monitor-controls";
import { useWakeCancel } from "../run-details/use-wake-cancel";
import type { WakeControls } from "../run-details/use-wake-controls";
import { WakeCancelPopover } from "../run-details/wake-cancel-popover";
import type { AidaWakeIdentity } from "../run-details/wake-controls-model";
import {
	OVERVIEW_CARD_WIDTH_PX,
	OVERVIEW_SECTION_ROW_CAP,
} from "./overview-card-layout";
import {
	OverviewDisclosureButton,
	OverviewSectionHeader,
	OverviewSectionShell,
	useSectionAutoExpand,
	useSectionCollapsedByDefault,
} from "./overview-section-shell";

const TODO_MARK: Record<TodoItemStatus, LucideIcon> = {
	pending: Square,
	done: SquareCheck,
	dropped: SquareSlash,
	blocked: SquareDashed,
};

const TODO_INK: Record<TodoItemStatus, string> = {
	pending: "text-ink-muted",
	done: "text-ink-dim",
	dropped: "text-ink-dim",
	blocked: "text-ink-muted",
};

const OverviewTodoRow: FC<{ item: TodoItemView }> = ({ item }) => {
	const Mark = TODO_MARK[item.status];
	const settled = item.status === "done" || item.status === "dropped";
	const blockedReason =
		item.status === "blocked"
			? item.reason
				? t("ui.chat.run_details.todos.blocked_reason", { reason: item.reason })
				: t("ui.chat.run_details.todos.blocked")
			: null;

	return (
		<li className={cn("flex items-start gap-2 px-2 py-1", USER_CONTENT_CLASS)}>
			<span
				aria-hidden="true"
				className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-ink-dim"
			>
				<Mark className="size-3.5" />
			</span>
			<div className="flex min-w-0 flex-1 flex-col">
				<span
					title={item.text}
					className={cn(
						"truncate text-body-sm leading-5",
						TODO_INK[item.status],
						settled && "line-through",
					)}
				>
					{item.text}
				</span>
				{blockedReason && (
					<span
						title={item.reason ?? undefined}
						className="line-clamp-2 text-ink-muted text-meta leading-4"
					>
						{blockedReason}
					</span>
				)}
			</div>
		</li>
	);
};

export type OverviewTodosSectionProps = {
	details: RunDetails | null;
	sessionId: string | null;
};

export const OverviewTodosSection: FC<OverviewTodosSectionProps> = memo(
	({ details, sessionId }) => {
		useI18nLocale();
		const [showCompleted, setShowCompleted] = useState(false);
		const [showAllActive, setShowAllActive] = useState(false);
		const [showAllSettled, setShowAllSettled] = useState(false);
		const [prevSessionId, setPrevSessionId] = useState(sessionId);
		if (prevSessionId !== sessionId) {
			setPrevSessionId(sessionId);
			setShowCompleted(false);
			setShowAllActive(false);
			setShowAllSettled(false);
		}
		const openTodos = details?.openTodos ?? 0;
		const { expanded, toggle } = useSectionAutoExpand(openTodos, sessionId);

		const { activeItems, settledItems } = useMemo(() => {
			if (!details) return { activeItems: [], settledItems: [] };
			const active: Array<{ key: string; item: TodoItemView }> = [];
			const settled: Array<{ key: string; item: TodoItemView }> = [];
			details.todos.forEach((phase, phaseIndex) => {
				phase.items.forEach((item, itemIndex) => {
					const entry = {
						key: `${phaseIndex}:${itemIndex}:${item.text}`,
						item,
					};
					if (item.status === "blocked" || item.status === "pending") {
						active.push(entry);
					} else {
						settled.push(entry);
					}
				});
			});
			// Show blocked items ahead of pending items for immediate attention.
			active.sort((a, b) =>
				a.item.status === b.item.status
					? 0
					: a.item.status === "blocked"
						? -1
						: 1,
			);
			return { activeItems: active, settledItems: settled };
		}, [details]);

		if (!details || details.totalTodos === 0) return null;

		const doneCount = details.totalTodos - details.openTodos;
		const visibleActive = showAllActive
			? activeItems
			: activeItems.slice(0, OVERVIEW_SECTION_ROW_CAP);
		const visibleSettled = showAllSettled
			? settledItems
			: settledItems.slice(0, OVERVIEW_SECTION_ROW_CAP);

		return (
			<OverviewSectionShell sectionId="todos">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.todos")}
					count={`${doneCount}/${details.totalTodos}`}
					collapsible
					expanded={expanded}
					onToggle={toggle}
				/>
				{expanded && (
					<div className="flex flex-col">
						{activeItems.length > 0 ? (
							<>
								<ul className="flex flex-col">
									{visibleActive.map((entry) => (
										<OverviewTodoRow key={entry.key} item={entry.item} />
									))}
								</ul>
								{activeItems.length > OVERVIEW_SECTION_ROW_CAP && (
									<OverviewDisclosureButton
										label={
											showAllActive
												? t("ui.chat.overview.show_less")
												: t("ui.chat.overview.see_all")
										}
										ariaExpanded={showAllActive}
										onClick={() => setShowAllActive((prev) => !prev)}
									/>
								)}
								{settledItems.length > 0 && (
									<>
										{showCompleted && (
											<ul className="flex flex-col">
												{settledItems.map((entry) => (
													<OverviewTodoRow key={entry.key} item={entry.item} />
												))}
											</ul>
										)}
										<OverviewDisclosureButton
											label={
												showCompleted
													? t("ui.chat.overview.show_less")
													: t("ui.chat.overview.show_completed", {
															count: settledItems.length,
														})
											}
											ariaExpanded={showCompleted}
											onClick={() => setShowCompleted((prev) => !prev)}
										/>
									</>
								)}
							</>
						) : (
							<>
								<ul className="flex flex-col">
									{visibleSettled.map((entry) => (
										<OverviewTodoRow key={entry.key} item={entry.item} />
									))}
								</ul>
								{settledItems.length > OVERVIEW_SECTION_ROW_CAP && (
									<OverviewDisclosureButton
										label={
											showAllSettled
												? t("ui.chat.overview.show_less")
												: t("ui.chat.overview.see_all")
										}
										ariaExpanded={showAllSettled}
										onClick={() => setShowAllSettled((prev) => !prev)}
									/>
								)}
							</>
						)}
					</div>
				)}
			</OverviewSectionShell>
		);
	},
);
OverviewTodosSection.displayName = "OverviewTodosSection";

const OverviewSubagentRow: FC<{
	row: SubagentRow;
	interactive: boolean;
	onOpen: (id: string) => void;
}> = ({ row, interactive, onOpen }) => {
	const body = (
		<SubagentRowBody
			row={row}
			kind="subagent"
			detail={<DetailLine row={row} />}
			mutedLabel
		/>
	);
	if (!interactive || !childOpenable(row)) {
		return (
			<li
				data-overview-subagent-row={row.id}
				className={cn(
					"flex items-start gap-2 rounded-sm px-2 py-1.5",
					USER_CONTENT_CLASS,
				)}
			>
				{body}
			</li>
		);
	}
	return (
		<li
			data-overview-subagent-row={row.id}
			className={cn("flex flex-col", USER_CONTENT_CLASS)}
		>
			<button
				type="button"
				onClick={() => onOpen(row.id)}
				className={cn(
					"group flex w-full cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 text-start",
					"transition-colors duration-fast ease-out-quart hover:bg-row-hover",
				)}
			>
				{body}
			</button>
		</li>
	);
};

export type OverviewSubagentsSectionProps = {
	details: RunDetails | null;
	sessionId: string | null;
	childrenOpenable: boolean;
	onOpenSubagent: (childId: string) => void;
};

/**
 * Live subagent rows. Owns `useRunDetailsClock` strictly at this leaf so ticks
 * never bubble to sibling sections or `ChatContent`.
 */
const OverviewSubagentsBody: FC<{
	details: RunDetails;
	sessionId: string | null;
	childrenOpenable: boolean;
	onOpenSubagent: (childId: string) => void;
}> = ({ details, sessionId, childrenOpenable, onOpenSubagent }) => {
	useI18nLocale();
	const measured = useRunDetailsClock(details);
	const [showFinished, setShowFinished] = useState(false);
	const [showAllActive, setShowAllActive] = useState(false);
	const [showAllSettled, setShowAllSettled] = useState(false);
	const [prevSessionId, setPrevSessionId] = useState(sessionId);
	if (prevSessionId !== sessionId) {
		setPrevSessionId(sessionId);
		setShowFinished(false);
		setShowAllActive(false);
		setShowAllSettled(false);
	}

	const { activeRows, settledRows } = useMemo(() => {
		const active: SubagentRow[] = [];
		const settled: SubagentRow[] = [];
		for (const row of measured.subagents) {
			if (isOpenRow(row) || row.status === "failed") {
				active.push(row);
			} else {
				settled.push(row);
			}
		}
		return { activeRows: active, settledRows: settled };
	}, [measured.subagents]);

	// Auto-expand ONLY while subagents are actively running; settled runs
	// (including settled failures, still signaled via `countTone="danger"`)
	// collapse to one compact header row.
	const { expanded, toggle } = useSectionAutoExpand(
		measured.openChildren,
		sessionId,
	);
	const visibleActive = showAllActive
		? activeRows
		: activeRows.slice(0, OVERVIEW_SECTION_ROW_CAP);
	const visibleSettled = showAllSettled
		? settledRows
		: settledRows.slice(0, OVERVIEW_SECTION_ROW_CAP);

	return (
		<OverviewSectionShell sectionId="subagents">
			<OverviewSectionHeader
				title={t("ui.chat.overview.section.subagents")}
				count={measured.subagents.length}
				countTone={measured.failedChildIds.length > 0 ? "danger" : "neutral"}
				collapsible
				expanded={expanded}
				onToggle={toggle}
			/>
			{expanded && (
				<div className="flex flex-col">
					{activeRows.length > 0 ? (
						<>
							<ul className="flex flex-col">
								{visibleActive.map((row) => (
									<OverviewSubagentRow
										key={row.id}
										row={row}
										interactive={childrenOpenable}
										onOpen={onOpenSubagent}
									/>
								))}
							</ul>
							{activeRows.length > OVERVIEW_SECTION_ROW_CAP && (
								<OverviewDisclosureButton
									label={
										showAllActive
											? t("ui.chat.overview.show_less")
											: t("ui.chat.overview.see_all")
									}
									ariaExpanded={showAllActive}
									onClick={() => setShowAllActive((prev) => !prev)}
								/>
							)}
							{settledRows.length > 0 && (
								<>
									{showFinished && (
										<ul className="flex flex-col">
											{settledRows.map((row) => (
												<OverviewSubagentRow
													key={row.id}
													row={row}
													interactive={childrenOpenable}
													onOpen={onOpenSubagent}
												/>
											))}
										</ul>
									)}
									<OverviewDisclosureButton
										label={
											showFinished
												? t("ui.chat.overview.show_less")
												: t("ui.chat.overview.show_finished", {
														count: settledRows.length,
													})
										}
										ariaExpanded={showFinished}
										onClick={() => setShowFinished((prev) => !prev)}
									/>
								</>
							)}
						</>
					) : (
						<>
							<ul className="flex flex-col">
								{visibleSettled.map((row) => (
									<OverviewSubagentRow
										key={row.id}
										row={row}
										interactive={childrenOpenable}
										onOpen={onOpenSubagent}
									/>
								))}
							</ul>
							{settledRows.length > OVERVIEW_SECTION_ROW_CAP && (
								<OverviewDisclosureButton
									label={
										showAllSettled
											? t("ui.chat.overview.show_less")
											: t("ui.chat.overview.see_all")
									}
									ariaExpanded={showAllSettled}
									onClick={() => setShowAllSettled((prev) => !prev)}
								/>
							)}
						</>
					)}
				</div>
			)}
		</OverviewSectionShell>
	);
};

export const OverviewSubagentsSection: FC<OverviewSubagentsSectionProps> = memo(
	({ details, sessionId, childrenOpenable, onOpenSubagent }) => {
		if (!details || details.subagents.length === 0) return null;
		return (
			<OverviewSubagentsBody
				details={details}
				sessionId={sessionId}
				childrenOpenable={childrenOpenable}
				onOpenSubagent={onOpenSubagent}
			/>
		);
	},
);
OverviewSubagentsSection.displayName = "OverviewSubagentsSection";

const OverviewJobsList: FC<{
	details: RunDetails;
	sessionId: string | null;
	cancelSection: ReturnType<typeof useJobCancel>["section"];
}> = ({ details, sessionId, cancelSection }) => {
	useI18nLocale();
	const measured = useRunDetailsClock(details);
	const [showAll, setShowAll] = useState(false);
	const openJobs = useMemo(
		() => measured.jobs.filter(isOpenRow),
		[measured.jobs],
	);
	const { expanded, toggle } = useSectionAutoExpand(openJobs.length, sessionId);
	if (openJobs.length === 0) return null;

	const visible = showAll
		? openJobs
		: openJobs.slice(0, OVERVIEW_SECTION_ROW_CAP);

	return (
		<OverviewSectionShell sectionId="jobs">
			<OverviewSectionHeader
				title={t("ui.chat.overview.section.jobs")}
				count={openJobs.length}
				collapsible
				expanded={expanded}
				onToggle={toggle}
			/>
			{expanded && (
				<div className="flex flex-col">
					<ul className="flex flex-col">
						{visible.map((row) => (
							<li
								key={row.id}
								data-overview-job-row={row.id}
								className={cn(
									"flex items-start gap-2 px-2 py-1.5",
									USER_CONTENT_CLASS,
								)}
							>
								<div className="flex min-w-0 flex-1 flex-col">
									<div className="flex min-w-0 items-start gap-2">
										<SubagentRowBody row={row} kind="job" mutedLabel />
									</div>
									{row.jobType === "music" && (
										<MusicJobMotif
											active={row.music?.stage === "polling"}
											completed={row.music?.completed}
											total={row.music?.total}
											attribution={row.music?.attribution}
										/>
									)}
								</div>
								{jobRowCanCancel(row) && (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										data-job-cancel={row.id}
										aria-label={t("ui.chat.run_details.job_cancel_aria", {
											label: row.label,
										})}
										className="h-6 shrink-0 px-1.5 text-ink-dim hover:bg-danger-wash hover:text-danger"
										onClick={(event) => {
											const rect = event.currentTarget.getBoundingClientRect();
											cancelSection.request(row, {
												left: rect.left,
												top: rect.top,
												bottom: rect.bottom,
												right: rect.right,
											});
										}}
									>
										{t("ui.common.actions.cancel")}
									</Button>
								)}
							</li>
						))}
					</ul>
					{openJobs.length > OVERVIEW_SECTION_ROW_CAP && (
						<OverviewDisclosureButton
							label={
								showAll
									? t("ui.chat.overview.show_less")
									: t("ui.chat.overview.see_all")
							}
							ariaExpanded={showAll}
							onClick={() => setShowAll((prev) => !prev)}
						/>
					)}
				</div>
			)}
		</OverviewSectionShell>
	);
};

export type OverviewJobsSectionProps = {
	enabled: boolean;
	details: RunDetails | null;
	sessionId: string | null;
	jobControls: JobControls;
};

/**
 * Hoists `useJobCancel` + `<JobCancelPopover>` ABOVE `details.openJobs > 0`
 * so a canonical re-read mid-cancel never unmounts the confirmation/refusal.
 */
export const OverviewJobsSection: FC<OverviewJobsSectionProps> = memo(
	({ enabled, details, sessionId, jobControls }) => {
		const jobCancel = useJobCancel({ sessionId, controls: jobControls });
		return (
			<>
				{enabled && details && details.openJobs > 0 ? (
					<OverviewJobsList
						details={details}
						sessionId={sessionId}
						cancelSection={jobCancel.section}
					/>
				) : null}
				<JobCancelPopover {...jobCancel.popover} />
			</>
		);
	},
);
OverviewJobsSection.displayName = "OverviewJobsSection";

export type OverviewMonitorsSectionProps = {
	enabled: boolean;
	details: RunDetails | null;
	sessionId: string | null;
	monitorControls: MonitorControls;
};

/**
 * Hoists `useMonitorCancel` + `<MonitorCancelDialog>` ABOVE `monitors.length > 0`
 * so cancel refusals survive canonical re-read churn.
 */
export const OverviewMonitorsSection: FC<OverviewMonitorsSectionProps> = memo(
	({ enabled, details, sessionId, monitorControls }) => {
		useI18nLocale();
		const monitorCancel = useMonitorCancel({
			sessionId,
			controls: monitorControls,
		});
		const [showAll, setShowAll] = useState(false);
		const [prevSessionId, setPrevSessionId] = useState(sessionId);
		if (prevSessionId !== sessionId) {
			setPrevSessionId(sessionId);
			setShowAll(false);
		}
		const monitors = details?.monitors ?? [];
		const { expanded, toggle } = useSectionCollapsedByDefault(sessionId);
		const visible = showAll
			? monitors
			: monitors.slice(0, OVERVIEW_SECTION_ROW_CAP);

		return (
			<>
				{enabled && monitors.length > 0 ? (
					<OverviewSectionShell sectionId="monitors">
						<div data-monitor-focus-fallback="" tabIndex={-1}>
							<OverviewSectionHeader
								title={t("ui.chat.overview.section.monitors")}
								count={monitors.length}
								collapsible
								expanded={expanded}
								onToggle={toggle}
							/>
						</div>
						{expanded && (
							<div className="flex flex-col">
								<ul className="flex flex-col">
									{visible.map((row) => (
										<MonitorRowView
											key={row.id}
											row={row}
											cancel={monitorCancel.section}
										/>
									))}
								</ul>
								{monitors.length > OVERVIEW_SECTION_ROW_CAP && (
									<OverviewDisclosureButton
										label={
											showAll
												? t("ui.chat.overview.show_less")
												: t("ui.chat.overview.see_all")
										}
										ariaExpanded={showAll}
										onClick={() => setShowAll((prev) => !prev)}
									/>
								)}
							</div>
						)}
					</OverviewSectionShell>
				) : null}
				<MonitorCancelDialog {...monitorCancel.dialog} />
			</>
		);
	},
);
OverviewMonitorsSection.displayName = "OverviewMonitorsSection";

export type OverviewWakesSectionProps = {
	enabled: boolean;
	details: RunDetails | null;
	sessionId: string | null;
	wakeControls: WakeControls;
	wakeAida: AidaWakeIdentity;
};

/**
 * Hoists `useWakeCancel` + `<WakeCancelPopover>` ABOVE `wakes.length > 0`
 * so wake confirmation popovers survive canonical re-read churn.
 */
export const OverviewWakesSection: FC<OverviewWakesSectionProps> = memo(
	({ enabled, details, sessionId, wakeControls, wakeAida }) => {
		useI18nLocale();
		const wakeCancel = useWakeCancel({
			sessionId,
			controls: wakeControls,
			name: wakeAida.name,
		});
		const wakes = details?.wakes ?? [];
		const { expanded, toggle } = useSectionCollapsedByDefault(sessionId);

		return (
			<>
				{enabled && details && wakes.length > 0 ? (
					<OverviewSectionShell sectionId="wakes">
						<OverviewSectionHeader
							title={t("ui.chat.overview.section.wakes")}
							count={wakes.length}
							collapsible
							expanded={expanded}
							onToggle={toggle}
						/>
						{expanded && (
							<div className="-mx-1">
								<RunDetailWakes
									details={details}
									sessionId={sessionId}
									cancel={wakeCancel.section}
									identity={wakeAida}
									hideHeader
								/>
							</div>
						)}
					</OverviewSectionShell>
				) : null}
				<WakeCancelPopover {...wakeCancel.popover} />
			</>
		);
	},
);
OverviewWakesSection.displayName = "OverviewWakesSection";

export type OverviewMcpSectionProps = {
	sessionId: string | null;
	servers: readonly McpServerRow[];
	grantRunning: boolean;
	remedy: McpRemedyControls;
};

/**
 * Compact MCP servers section inside `<OverviewCard>`:
 * - Always starts collapsed by default (even when issues exist) so MCP never
 *   dominates default vertical height; issues are signaled inline via a danger
 *   count badge on the unified collapsible header.
 * - Expanding renders full `RunDetailMcp` remedy controls (Grant access,
 *   `/mcp reauth`, Settings), with a disclosure to reveal healthy servers
 *   alongside problem servers when both exist.
 */
export const OverviewMcpSection: FC<OverviewMcpSectionProps> = memo(
	({ sessionId, servers, grantRunning, remedy }) => {
		useI18nLocale();
		const { expanded, toggle } = useSectionCollapsedByDefault(sessionId);
		const [showHealthy, setShowHealthy] = useState(false);
		const [prevSessionId, setPrevSessionId] = useState(sessionId);
		if (prevSessionId !== sessionId) {
			setPrevSessionId(sessionId);
			setShowHealthy(false);
		}

		if (servers.length === 0) return null;

		const problemNameSet = new Set(mcpProblemNames(servers));
		const attentionServers = servers.filter(
			(row) => problemNameSet.has(row.name) || row.status === "connecting",
		);
		const healthyServers = servers.filter(
			(row) => !problemNameSet.has(row.name) && row.status !== "connecting",
		);
		const problemCount = problemNameSet.size;
		const hasAttention = attentionServers.length > 0;
		const connectedCount = servers.filter(
			(row) => row.status === "connected",
		).length;
		const issueSummary =
			problemCount > 0
				? t("ui.chat.overview.mcp_issues", { count: problemCount })
				: null;
		const renderedServers =
			hasAttention && !showHealthy ? attentionServers : servers;

		return (
			<OverviewSectionShell sectionId="mcp">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.mcp")}
					count={
						problemCount > 0 ? (
							<span
								aria-label={issueSummary ?? undefined}
								title={issueSummary ?? undefined}
								className="inline-flex items-center gap-1"
							>
								<CircleAlert aria-hidden="true" className="size-3" />
								{problemCount}
							</span>
						) : (
							connectedCount || servers.length
						)
					}
					countTone={problemCount > 0 ? "danger" : "neutral"}
					collapsible
					expanded={expanded}
					onToggle={toggle}
					data-overview-mcp-summary=""
				/>
				{expanded && (
					<>
						<div className="-mx-1">
							<RunDetailMcp
								servers={renderedServers}
								grantRunning={grantRunning}
								paneWidth={OVERVIEW_CARD_WIDTH_PX}
								remedy={remedy}
								hideHeader
							/>
						</div>
						{hasAttention && healthyServers.length > 0 && (
							<OverviewDisclosureButton
								label={
									showHealthy
										? t("ui.chat.overview.show_less")
										: t("ui.chat.overview.mcp_connected", {
												count: healthyServers.length,
											})
								}
								ariaExpanded={showHealthy}
								onClick={() => setShowHealthy((prev) => !prev)}
							/>
						)}
					</>
				)}
			</OverviewSectionShell>
		);
	},
);
OverviewMcpSection.displayName = "OverviewMcpSection";
