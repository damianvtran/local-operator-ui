/**
 * Projects and Asks sections inside `<OverviewCard>` (`redesign-spec.md` §3.4).
 *
 * - `OverviewProjectsSection`: renders linked project summary (single project
 *   with status badge, milestone meta, age, staleness) or compact clickable
 *   list (multiple projects); clicking opens that project in the right pane.
 * - `OverviewAsksSection`: shows open asks count/preview, delivering/revise
 *   state, session unread updates row, and `"All conversations"` Fleet Asks
 *   footer link; preserves `[data-lo-ask-item-toggle]`!
 */

import { useSessionProjects } from "@features/projects/hooks/use-projects-queries";
import {
	boardProgressText,
	listRowMeta,
	progressAge,
	projectDisplayName,
	projectStatusMeta,
	statusCarriesCheck,
} from "@features/projects/project-model";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { Bell, Check, CircleHelp, FolderKanban, Inbox } from "lucide-react";
import { type FC, memo, useState } from "react";
import type { DesktopProject } from "../../../../../../shared/desktop-control-contract";
import {
	type AskQueueView,
	askChipDeadlineShort,
	askChipLabel,
} from "../../ask-queue";
import { useAskClock } from "../../use-ask-clock";
import { OVERVIEW_SECTION_ROW_CAP } from "./overview-card-layout";
import {
	OVERVIEW_ROW_CLASS,
	OverviewCountBadge,
	OverviewDisclosureButton,
	OverviewSectionHeader,
	OverviewSectionShell,
	useSectionAutoExpand,
} from "./overview-section-shell";

/**
 * Calm neutral project status tag for the Overview card (zero colored borders
 * or bright accent fills competing with the chat transcript, while keeping the
 * monochrome check mark for `done`).
 */
const OverviewProjectStatus: FC<{ status: string }> = ({ status }) => {
	const meta = projectStatusMeta(status);
	return (
		<span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-row-hover px-1.5 text-ink-dim text-meta">
			{statusCarriesCheck(status) && (
				<Check aria-hidden="true" className="size-3 shrink-0" />
			)}
			<span>{meta.label}</span>
		</span>
	);
};

export type OverviewProjectsSectionProps = {
	sessionId?: string;
	projectsCapable: boolean;
	enabled: boolean;
	onOpenProject: (projectId: string) => void;
};

export const OverviewProjectsSection: FC<OverviewProjectsSectionProps> = memo(
	({ sessionId, projectsCapable, enabled, onOpenProject }) => {
		useI18nLocale();
		const [showAll, setShowAll] = useState(false);
		const [prevSessionId, setPrevSessionId] = useState(sessionId);
		if (prevSessionId !== sessionId) {
			setPrevSessionId(sessionId);
			setShowAll(false);
		}
		const query = useSessionProjects(
			sessionId,
			Boolean(sessionId) && projectsCapable && enabled,
		);
		const rows: readonly DesktopProject[] = query.data ?? [];
		const { expanded, toggle } = useSectionAutoExpand(
			rows.length,
			sessionId ?? null,
		);
		if (!enabled || rows.length === 0) return null;

		const nowMs = Date.now();
		if (rows.length === 1) {
			const project = rows[0];
			const name = projectDisplayName(project);
			const meta = listRowMeta(project).filter((entry) => entry.key !== "live");
			const age = progressAge(project.progress_updated_at, nowMs);
			const subtitle = [
				...meta.map((entry) => entry.text),
				boardProgressText(age),
			]
				.filter(Boolean)
				.join(" · ");
			return (
				<OverviewSectionShell sectionId="projects">
					<OverviewSectionHeader
						title={t("ui.chat.overview.section.projects")}
						collapsible
						expanded={expanded}
						resetKey={sessionId ?? null}
						onToggle={toggle}
					/>
					{expanded && (
						<button
							type="button"
							data-overview-project-row={project.id}
							aria-label={t("ui.canvas.projects.open_project", { name })}
							onClick={() => onOpenProject(project.id)}
							className={cn(
								"group flex w-full cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 text-start",
								"transition-colors duration-fast ease-out-quart hover:bg-row-hover",
								USER_CONTENT_CLASS,
							)}
						>
							<FolderKanban
								aria-hidden="true"
								className="mt-0.5 size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
							/>
							<span className="flex min-w-0 flex-1 flex-col gap-0.5">
								<span className="flex items-center gap-1.5">
									<span className="min-w-0 flex-1 truncate text-body-sm text-ink-muted transition-colors group-hover:text-ink">
										{name}
									</span>
									<OverviewProjectStatus status={project.status} />
								</span>
								<span className="flex items-center gap-1.5">
									<span
										title={subtitle}
										className="min-w-0 truncate text-ink-dim text-meta"
									>
										{subtitle}
									</span>
									{project.progress_stale && (
										<span
											aria-label={t("ui.projects.project_model.stale")}
											title={t("ui.projects.project_model.stale")}
											className="size-1.5 shrink-0 rounded-full bg-warning"
										/>
									)}
								</span>
							</span>
						</button>
					)}
				</OverviewSectionShell>
			);
		}

		const visible = showAll ? rows : rows.slice(0, OVERVIEW_SECTION_ROW_CAP);
		return (
			<OverviewSectionShell sectionId="projects">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.projects")}
					count={rows.length}
					collapsible
					expanded={expanded}
					resetKey={sessionId ?? null}
					onToggle={toggle}
				/>
				{expanded && (
					<>
						<ul className="flex flex-col gap-0.5">
							{visible.map((project) => {
								const name = projectDisplayName(project);
								return (
									<li key={project.id}>
										<button
											type="button"
											data-overview-project-row={project.id}
											aria-label={t("ui.canvas.projects.open_project", {
												name,
											})}
											onClick={() => onOpenProject(project.id)}
											className={cn(OVERVIEW_ROW_CLASS, USER_CONTENT_CLASS)}
										>
											<FolderKanban
												aria-hidden="true"
												className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
											/>
											<span className="min-w-0 flex-1 truncate">{name}</span>
											<OverviewProjectStatus status={project.status} />
										</button>
									</li>
								);
							})}
						</ul>
						{rows.length > OVERVIEW_SECTION_ROW_CAP && (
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
					</>
				)}
			</OverviewSectionShell>
		);
	},
);
OverviewProjectsSection.displayName = "OverviewProjectsSection";

export type OverviewAsksSectionProps = {
	sessionId?: string;
	askView: AskQueueView;
	askExpanded: boolean;
	sessionUnreadUpdates: number;
	fleetAsksOutstanding: number;
	onToggleAsks: () => void;
	/** Expand the above-composer `<AskBar>` and jump `stepIndex` directly to `askId`. */
	onFocusAsk?: (askId: string) => void;
	onOpenUpdates?: () => void;
	onOpenFleetAsks: () => void;
};

export const OverviewAsksSection: FC<OverviewAsksSectionProps> = memo(
	({
		sessionId,
		askView,
		askExpanded,
		sessionUnreadUpdates,
		fleetAsksOutstanding,
		onToggleAsks,
		onFocusAsk,
		onOpenUpdates,
		onOpenFleetAsks,
	}) => {
		useI18nLocale();
		const askNow = useAskClock(askView.waiting > 0);
		const activeAsksCount = askView.waiting + askView.delivering;
		const hasActiveAsks = activeAsksCount > 0;
		const hasUpdates = sessionUnreadUpdates > 0 && Boolean(onOpenUpdates);
		const { expanded, toggle } = useSectionAutoExpand(
			activeAsksCount + (hasUpdates ? 1 : 0),
			sessionId ?? null,
		);

		// Hide completely once every ask is answered and no unread updates remain.
		if (!hasActiveAsks && !hasUpdates) return null;

		const waitingRows = askView.rows.filter((row) => row.canAnswer);
		const visibleWaiting = waitingRows.slice(0, OVERVIEW_SECTION_ROW_CAP);
		const deadlineShort = askChipDeadlineShort(askView, askNow);
		const askLabel = askChipLabel(askView, askExpanded, askNow);
		const showFleetLink = fleetAsksOutstanding > askView.open;

		return (
			<OverviewSectionShell sectionId="asks">
				<OverviewSectionHeader
					title={t("ui.chat.overview.section.asks")}
					count={activeAsksCount > 0 ? activeAsksCount : undefined}
					collapsible
					expanded={expanded}
					resetKey={sessionId ?? null}
					onToggle={toggle}
					trailing={
						deadlineShort ? (
							<span className="shrink-0 text-ink-dim text-meta tabular-nums">
								{deadlineShort}
							</span>
						) : null
					}
				/>
				{expanded && (
					<div className="flex flex-col gap-0.5">
						{visibleWaiting.length > 0 ? (
							<ul className="flex flex-col gap-0.5">
								{visibleWaiting.map((row, index) => {
									const prompt =
										row.ask.questions[0]?.question?.trim() ||
										t("ui.chat.ask_panel.no_question_text");
									const isLead = index === 0;
									return (
										<li key={row.ask.ask_id}>
											<button
												type="button"
												data-lo-ask-item-toggle={isLead ? "" : undefined}
												data-overview-ask-row={row.ask.ask_id}
												aria-expanded={isLead ? askExpanded : undefined}
												title={prompt}
												onClick={() => {
													if (
														isLead &&
														askExpanded &&
														waitingRows.length === 1
													) {
														onToggleAsks();
														return;
													}
													if (onFocusAsk) {
														onFocusAsk(row.ask.ask_id);
														return;
													}
													onToggleAsks();
												}}
												className={cn(OVERVIEW_ROW_CLASS, USER_CONTENT_CLASS)}
											>
												<CircleHelp
													aria-hidden="true"
													className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
												/>
												<span className="min-w-0 flex-1 truncate">
													{prompt}
												</span>
											</button>
										</li>
									);
								})}
							</ul>
						) : askView.delivering > 0 ? (
							<button
								type="button"
								data-lo-ask-item-toggle=""
								aria-expanded={askExpanded}
								aria-label={askLabel}
								title={askLabel}
								onClick={onToggleAsks}
								className={OVERVIEW_ROW_CLASS}
							>
								<CircleHelp
									aria-hidden="true"
									className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
								/>
								<span className="min-w-0 flex-1 truncate">
									{t("ui.chat.overview.asks_delivering")}
								</span>
							</button>
						) : askView.waiting > 0 ? (
							<button
								type="button"
								data-lo-ask-item-toggle=""
								aria-expanded={askExpanded}
								aria-label={askLabel}
								title={askLabel}
								onClick={onToggleAsks}
								className={OVERVIEW_ROW_CLASS}
							>
								<CircleHelp
									aria-hidden="true"
									className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
								/>
								<span className="min-w-0 flex-1 truncate">{askLabel}</span>
							</button>
						) : null}

						{hasUpdates && onOpenUpdates && (
							<button
								type="button"
								data-overview-unread-updates=""
								onClick={onOpenUpdates}
								className={OVERVIEW_ROW_CLASS}
							>
								<Bell
									aria-hidden="true"
									className="size-3.5 shrink-0 text-ink-dim transition-colors group-hover:text-ink-muted"
								/>
								<span className="min-w-0 flex-1 truncate">
									{t("ui.chat.overview.unread_updates", {
										count: sessionUnreadUpdates,
									})}
								</span>
								<OverviewCountBadge>{sessionUnreadUpdates}</OverviewCountBadge>
							</button>
						)}

						{showFleetLink && (
							<button
								type="button"
								data-overview-fleet-asks=""
								onClick={onOpenFleetAsks}
								className={OVERVIEW_ROW_CLASS}
							>
								<Inbox
									aria-hidden="true"
									className="size-3.5 shrink-0 text-ink-dim"
								/>
								<span className="min-w-0 flex-1 truncate">
									{t("ui.chat.overview.all_conversations")}
								</span>
								<OverviewCountBadge>{fleetAsksOutstanding}</OverviewCountBadge>
							</button>
						)}
					</div>
				)}
			</OverviewSectionShell>
		);
	},
);
OverviewAsksSection.displayName = "OverviewAsksSection";
