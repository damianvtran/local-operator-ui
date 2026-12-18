/**
 * Top-right minimizable & configurable `<OverviewCard>` (`redesign-spec.md` §3).
 *
 * Three-tier always-floating layout driven by `ChatContent`'s `ResizeObserver`
 * on `chatColumnRef` (`<CanonicalTranscript>` always spans 100% of the inset so
 * the far-right scrollbar stays at the trailing edge and the composer &
 * transcript remain dead-center):
 * - `gutter`   (`>= 1390px`): `absolute top-2 end-3.5` (`264px` wide, clearing
 *   the `8px` classic scrollbar by `6px`) over the natural right margin
 *   (`bg-surface rounded-md`, `data-glass-panel="subtle"`, zero border, zero shadow).
 * - `balanced` (`1180–1389px`): same `absolute top-2 end-3.5` `264px` surface
 *   while `ChatContent` narrows `--lo-chat-measure` symmetrically (`600–809px`)
 *   so transcript & composer stay dead-center with `12px` clearance.
 * - `overlay`  (`< 1180px`): yielded by default; when peeked, floating top-right
 *   sheet (`data-lo-floating=""`, `bg-elevated shadow-overlay rounded-md`, zero
 *   border, zero second shadow) at `absolute top-2 end-3.5`.
 *
 * Floating-surface contract (`scripts/floating-surface-no-border.test.mjs`):
 * - Every element wearing `shadow-overlay` carries conditional/explicit
 *   `data-lo-floating` and ZERO `border-*` or second `shadow-*` utilities.
 * - Every `<Button>` in this file uses `variant="ghost"` or `variant="tonal"`
 *   (NEVER `"secondary"` or `"outline"` — O-9b).
 */

import { Button } from "@shared/components/ui";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@shared/components/ui/popover";
import { t } from "@shared/i18n";
import type { WithoutParams } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type OverviewSectionId,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import {
	Check,
	ChevronDown,
	ChevronUp,
	LayoutList,
	MoreVertical,
} from "lucide-react";
import {
	type FC,
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { DesktopCodeRequestRow } from "../../../../../../shared/desktop-contract";
import type { CanonicalFrontendState } from "../../../../../../shared/desktop-session-contract";
import type { AskQueueView } from "../../ask-queue";
import type { SessionFile } from "../../canonical/session-files";
import type { FileIndexState } from "../../canonical/use-session-files";
import type { HeaderIdentityData } from "../chat-header-identity";
import type { JobControls } from "../run-details/job-controls-model";
import {
	type McpServerRow,
	NOTHING_SEEN,
	type RunDetails,
} from "../run-details/run-detail-model";
import type { McpRemedyControls } from "../run-details/use-mcp-remedy";
import type { MonitorControls } from "../run-details/use-monitor-controls";
import { useScheduleWriter } from "../run-details/use-schedule-cancel";
import type { WakeControls } from "../run-details/use-wake-controls";
import type { AidaWakeIdentity } from "../run-details/wake-controls-model";
import { deriveOverviewAttention } from "./overview-attention";
import {
	OVERVIEW_CUSTOMIZE_GROUPS,
	type OverviewCardTier,
	hasOverviewSectionOverrides,
	isOverviewSectionEnabled,
	resolveOverviewDisplayMode,
} from "./overview-card-layout";
import {
	OverviewGoalsSection,
	OverviewLoopSection,
} from "./overview-goals-loop-sections";
import {
	OverviewAsksSection,
	OverviewProjectsSection,
} from "./overview-projects-asks-sections";
import {
	OverviewFilesSection,
	OverviewPrsSection,
} from "./overview-prs-files-sections";
import {
	OverviewQuickLinks,
	OverviewSessionContext,
} from "./overview-quick-links";
import {
	OverviewJobsSection,
	OverviewMcpSection,
	OverviewMonitorsSection,
	OverviewSubagentsSection,
	OverviewTodosSection,
	OverviewWakesSection,
} from "./overview-run-sections";

const SECTION_LABEL_KEY: Record<OverviewSectionId, WithoutParams> = {
	quickLinks: "ui.chat.overview.section.quick_links",
	projects: "ui.chat.overview.section.projects",
	asks: "ui.chat.overview.section.asks",
	goals: "ui.chat.overview.section.goals",
	loop: "ui.chat.overview.section.loop",
	todos: "ui.chat.overview.section.todos",
	subagents: "ui.chat.overview.section.subagents",
	prs: "ui.chat.overview.section.prs",
	jobs: "ui.chat.overview.section.jobs",
	monitors: "ui.chat.overview.section.monitors",
	wakes: "ui.chat.overview.section.wakes",
	files: "ui.chat.overview.section.files",
	mcp: "ui.chat.overview.section.mcp",
};

const GROUP_LABEL_KEY: Record<
	"workspace" | "activity" | "system",
	WithoutParams
> = {
	workspace: "ui.chat.overview.group.workspace",
	activity: "ui.chat.overview.group.activity",
	system: "ui.chat.overview.group.system",
};

export type OverviewCardProps = {
	tier: OverviewCardTier;
	/** Ephemeral canvas space-yield when Right Canvas narrows the chat column into `overlay`. */
	yieldedToCanvas?: boolean;
	/** User explicitly clicked the top-right Overview button to peek while yielded. */
	overlayPeek?: boolean;
	/** Dismiss ephemeral overlay peek without clobbering persisted `overviewCardMinimized`. */
	onDismissOverlayPeek?: () => void;
	conversationId: string;
	sessionId?: string;
	draftKey?: string;
	cwd?: string | null;
	consoleOwner: string;
	identity?: HeaderIdentityData | null;
	frontend: CanonicalFrontendState | null | undefined;
	runDetails: RunDetails | null;
	mcpServers: readonly McpServerRow[];
	mcpGrantRunning: boolean;
	mcpRemedy: McpRemedyControls;
	monitorControls: MonitorControls;
	wakeControls: WakeControls;
	jobControls: JobControls;
	wakeAida: AidaWakeIdentity;
	childrenOpenable: boolean;
	askView: AskQueueView;
	askExpanded: boolean;
	sessionUnreadUpdates: number;
	fleetAsksOutstanding: number;
	indexedFiles: FileIndexState;
	canvasFileCount: number | null;
	codeRows: readonly DesktopCodeRequestRow[];
	codeTotal: number;
	codeNeedsAttention: boolean;
	projectsCapable: boolean;
	onOpenBrowser: () => void;
	onOpenConsole: (pressedUnread: boolean) => void;
	onOpenFiles: () => void;
	onOpenIndexedFile: (row: SessionFile) => void;
	onOpenCodeReview: () => void;
	onOpenProject: (projectId: string) => void;
	onOpenGoalsHistory: () => void;
	onOpenSubagent: (childId: string) => void;
	onToggleAsks: () => void;
	onFocusAsk?: (askId: string) => void;
	onOpenUpdates?: () => void;
	onOpenFleetAsks: () => void;
};

const OverviewCustomizePopover: FC<{
	open: boolean;
	onOpenChange: (open: boolean) => void;
}> = memo(({ open, onOpenChange }) => {
	useI18nLocale();
	const sections = useUiPreferencesStore((s) => s.overviewCardSections);
	const setOverviewCardSection = useUiPreferencesStore(
		(s) => s.setOverviewCardSection,
	);
	const resetOverviewCardSections = useUiPreferencesStore(
		(s) => s.resetOverviewCardSections,
	);
	const hasOverrides = hasOverviewSectionOverrides(sections);

	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					data-overview-customize-trigger=""
					aria-label={t("ui.chat.overview.customize")}
					title={t("ui.chat.overview.customize")}
					className={cn(
						"size-6 [&_svg]:size-3.5 text-ink-dim hover:text-ink",
						"opacity-75 transition-opacity duration-fast group-hover/overview:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100",
					)}
				>
					<MoreVertical aria-hidden="true" />
				</Button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={6}
				data-overview-customize-popover=""
				className="w-56 p-1.5"
			>
				<div className="px-2 py-1 font-medium text-ink-dim text-meta">
					{t("ui.chat.overview.customize_heading")}
				</div>
				<div className="flex max-h-[min(480px,calc(100vh-120px))] flex-col overflow-y-auto">
					{OVERVIEW_CUSTOMIZE_GROUPS.map((group, groupIndex) => (
						<div key={group.id} className="flex flex-col">
							{groupIndex > 0 && (
								<div
									aria-hidden="true"
									className="mx-2 my-1 h-px bg-divider-inset"
								/>
							)}
							<div className="px-2 pt-1 pb-0.5 text-ink-dim text-meta">
								{t(GROUP_LABEL_KEY[group.id])}
							</div>
							{group.sections.map((id) => {
								const checked = isOverviewSectionEnabled(sections, id);
								return (
									<button
										key={id}
										type="button"
										role="switch"
										aria-checked={checked}
										data-overview-section-toggle={id}
										onClick={() => setOverviewCardSection(id, !checked)}
										className={cn(
											"flex h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 text-start",
											"text-body-sm transition-colors duration-fast ease-out-quart hover:bg-row-hover",
											checked ? "text-ink" : "text-ink-muted",
										)}
									>
										<span className="truncate">{t(SECTION_LABEL_KEY[id])}</span>
										<span
											aria-hidden="true"
											className="flex size-3.5 shrink-0 items-center justify-center"
										>
											{checked ? (
												<Check className="size-3.5 text-accent" />
											) : null}
										</span>
									</button>
								);
							})}
						</div>
					))}
				</div>
				{hasOverrides && (
					<>
						<div
							aria-hidden="true"
							className="mx-2 my-1 h-px bg-divider-inset"
						/>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							data-overview-reset-defaults=""
							onClick={resetOverviewCardSections}
							className="h-7 w-full justify-start px-2 text-ink-muted text-meta hover:text-ink"
						>
							{t("ui.chat.overview.reset_defaults")}
						</Button>
					</>
				)}
			</PopoverContent>
		</Popover>
	);
});
OverviewCustomizePopover.displayName = "OverviewCustomizePopover";

const OverviewCardBase: FC<OverviewCardProps> = ({
	tier,
	yieldedToCanvas = false,
	overlayPeek = false,
	onDismissOverlayPeek,
	conversationId,
	sessionId,
	draftKey,
	cwd,
	consoleOwner,
	identity,
	frontend,
	runDetails,
	mcpServers,
	mcpGrantRunning,
	mcpRemedy,
	monitorControls,
	wakeControls,
	jobControls,
	wakeAida,
	childrenOpenable,
	askView,
	askExpanded,
	sessionUnreadUpdates,
	fleetAsksOutstanding,
	indexedFiles,
	canvasFileCount,
	codeRows,
	codeTotal,
	codeNeedsAttention,
	projectsCapable,
	onOpenBrowser,
	onOpenConsole,
	onOpenFiles,
	onOpenIndexedFile,
	onOpenCodeReview,
	onOpenProject,
	onOpenGoalsHistory,
	onOpenSubagent,
	onToggleAsks,
	onFocusAsk,
	onOpenUpdates,
	onOpenFleetAsks,
}) => {
	useI18nLocale();
	const overviewCardOpen = useUiPreferencesStore((s) => s.overviewCardOpen);
	const overviewCardMinimized = useUiPreferencesStore(
		(s) => s.overviewCardMinimized,
	);
	const overviewCardSections = useUiPreferencesStore(
		(s) => s.overviewCardSections,
	);
	const setOverviewCardMinimized = useUiPreferencesStore(
		(s) => s.setOverviewCardMinimized,
	);
	const [customizeOpen, setCustomizeOpen] = useState(false);
	const cardRef = useRef<HTMLElement | null>(null);

	const isOverlay = tier === "overlay";
	const isGutter = tier === "gutter";
	const displayMode = resolveOverviewDisplayMode({
		overviewCardOpen,
		overviewCardMinimized,
		yieldedToCanvas,
		overlayPeek,
	});
	const expanded = displayMode === "expanded";
	const dismissOrMinimize = useCallback(() => {
		if (yieldedToCanvas && onDismissOverlayPeek) {
			onDismissOverlayPeek();
			return;
		}
		setOverviewCardMinimized(true);
	}, [yieldedToCanvas, onDismissOverlayPeek, setOverviewCardMinimized]);

	// In overlay mode, Escape (when focus is inside the card and no nested
	// popover/dialog is open) or clicking outside dismisses a yielded peek or
	// minimizes the card back to its pill without ever stealing composer focus.
	useEffect(() => {
		if (!expanded || !isOverlay || customizeOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			const node = cardRef.current;
			const active = document.activeElement;
			if (!node || !(active instanceof Node) || !node.contains(active)) return;
			event.preventDefault();
			event.stopPropagation();
			dismissOrMinimize();
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Element)) return;
			if (cardRef.current?.contains(target)) return;
			// Ignore clicks landing inside portalled popovers/menus/dialogs opened
			// from inside the Overview card or the top-bar toggle itself.
			if (
				target.closest(
					"[data-lo-floating], [data-overview-toggle], [role='dialog'], [role='menu'], [role='listbox']",
				)
			) {
				return;
			}
			dismissOrMinimize();
		};
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("pointerdown", onPointerDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("pointerdown", onPointerDown);
		};
	}, [expanded, isOverlay, customizeOpen, dismissOrMinimize]);

	const summary = useMemo(
		() =>
			deriveOverviewAttention({
				details: runDetails,
				mcpServers,
				openAsksCount: askView.waiting,
				seen: NOTHING_SEEN,
				seenMcp: NOTHING_SEEN,
				overviewVisible: expanded,
			}),
		[runDetails, mcpServers, askView.waiting, expanded],
	);

	// Keep the writers observing canonical rows even while the sections are
	// unmounted. Restoring the card must rejoin, not restart, a pending batch.
	const monitorWriter = useScheduleWriter(
		sessionId ?? null,
		runDetails?.monitors ?? [],
		monitorControls,
	);
	const wakeWriter = useScheduleWriter(
		sessionId ?? null,
		runDetails?.wakes ?? [],
		wakeControls,
	);

	if (displayMode === "hidden") return null;

	if (displayMode === "minimized") {
		const pillFloating = !isGutter;
		return (
			<button
				type="button"
				data-overview-card="minimized"
				data-overview-tier={tier}
				data-glass-panel={pillFloating ? undefined : "subtle"}
				data-glass-overlay={pillFloating ? "" : undefined}
				data-lo-floating={pillFloating ? "" : undefined}
				aria-expanded={false}
				aria-label={t("ui.chat.overview.expand")}
				onClick={() => setOverviewCardMinimized(false)}
				className={cn(
					"absolute top-2 end-3.5 z-20 inline-flex h-8 max-w-[260px] cursor-pointer items-center gap-1.5 rounded-md px-2.5",
					"text-body-sm text-ink-muted transition-colors duration-base ease-out-quart hover:bg-row-hover hover:text-ink motion-reduce:transition-none",
					pillFloating ? "bg-elevated shadow-overlay" : "bg-surface",
				)}
			>
				<LayoutList
					aria-hidden="true"
					className="size-3.5 shrink-0 text-ink-dim"
				/>
				<span className="min-w-0 truncate">{summary.pillLabel}</span>
				{(summary.attention || summary.activity) && (
					<span
						aria-hidden="true"
						className={cn(
							"size-1.5 shrink-0 rounded-full",
							summary.attention ? "bg-danger" : "bg-info",
						)}
					/>
				)}
				<ChevronDown
					aria-hidden="true"
					className="size-3.5 shrink-0 text-ink-dim"
				/>
			</button>
		);
	}

	const quickLinksEnabled = isOverviewSectionEnabled(
		overviewCardSections,
		"quickLinks",
	);
	const projectsEnabled = isOverviewSectionEnabled(
		overviewCardSections,
		"projects",
	);
	const asksEnabled = isOverviewSectionEnabled(overviewCardSections, "asks");
	const goalsEnabled = isOverviewSectionEnabled(overviewCardSections, "goals");
	const loopEnabled = isOverviewSectionEnabled(overviewCardSections, "loop");
	const todosEnabled = isOverviewSectionEnabled(overviewCardSections, "todos");
	const subagentsEnabled = isOverviewSectionEnabled(
		overviewCardSections,
		"subagents",
	);
	const prsEnabled = isOverviewSectionEnabled(overviewCardSections, "prs");
	const jobsEnabled = isOverviewSectionEnabled(overviewCardSections, "jobs");
	const monitorsEnabled = isOverviewSectionEnabled(
		overviewCardSections,
		"monitors",
	);
	const wakesEnabled = isOverviewSectionEnabled(overviewCardSections, "wakes");
	const filesEnabled = isOverviewSectionEnabled(overviewCardSections, "files");
	const mcpEnabled = isOverviewSectionEnabled(overviewCardSections, "mcp");

	const cardSurface = (
		<aside
			ref={cardRef}
			tabIndex={-1}
			aria-label={t("ui.chat.overview.region_label")}
			data-overview-card="expanded"
			data-overview-tier={tier}
			data-glass-panel={isOverlay ? undefined : "subtle"}
			data-glass-overlay={isOverlay ? "" : undefined}
			data-lo-floating={isOverlay ? "" : undefined}
			className={cn(
				"group/overview flex flex-col overflow-hidden rounded-md",
				"transition-[opacity] duration-base ease-out-quart motion-reduce:transition-none",
				!isOverlay &&
					"absolute top-2 end-3.5 z-20 max-h-[calc(100%-16px)] w-[264px] bg-surface",
				isOverlay &&
					"absolute top-2 end-3.5 z-25 max-h-[calc(100%-16px)] w-[min(264px,calc(100%-28px))] bg-elevated shadow-overlay",
			)}
		>
			<div className="flex h-9 shrink-0 items-center justify-between gap-2 px-3">
				<div className="flex min-w-0 items-baseline gap-2">
					<span className="truncate font-medium text-ink-dim text-body-sm">
						{t("ui.chat.overview.title")}
					</span>
					{summary.activeCount > 0 && (
						<span className="shrink-0 text-ink-dim text-meta tabular-nums">
							{t("ui.chat.overview.active_count", {
								count: summary.activeCount,
							})}
						</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					<OverviewCustomizePopover
						open={customizeOpen}
						onOpenChange={setCustomizeOpen}
					/>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						data-overview-minimize=""
						aria-label={t("ui.chat.overview.minimize")}
						title={t("ui.chat.overview.minimize")}
						onClick={dismissOrMinimize}
						className="size-6 [&_svg]:size-3.5 text-ink-dim hover:text-ink"
					>
						<ChevronUp aria-hidden="true" />
					</Button>
				</div>
			</div>

			<div
				data-overview-body=""
				data-lo-pane-edge-cues=""
				className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-2 pb-2"
			>
				{quickLinksEnabled && (
					<OverviewQuickLinks
						conversationId={conversationId}
						sessionId={sessionId}
						consoleOwner={consoleOwner}
						canvasFileCount={canvasFileCount}
						codeTotal={codeTotal}
						codeNeedsAttention={codeNeedsAttention}
						onOpenBrowser={onOpenBrowser}
						onOpenConsole={onOpenConsole}
						onOpenFiles={onOpenFiles}
						onOpenCodeReview={onOpenCodeReview}
					/>
				)}

				<OverviewSessionContext
					sessionId={sessionId}
					draftKey={draftKey}
					cwd={cwd}
					identity={identity}
				/>

				<OverviewProjectsSection
					sessionId={sessionId}
					projectsCapable={projectsCapable}
					enabled={projectsEnabled}
					onOpenProject={onOpenProject}
				/>

				{asksEnabled && (
					<OverviewAsksSection
						sessionId={sessionId}
						askView={askView}
						askExpanded={askExpanded}
						sessionUnreadUpdates={sessionUnreadUpdates}
						fleetAsksOutstanding={fleetAsksOutstanding}
						onToggleAsks={onToggleAsks}
						onFocusAsk={onFocusAsk}
						onOpenUpdates={onOpenUpdates}
						onOpenFleetAsks={onOpenFleetAsks}
					/>
				)}

				{goalsEnabled && (
					<OverviewGoalsSection
						frontend={frontend}
						onOpenGoalsHistory={onOpenGoalsHistory}
					/>
				)}

				{loopEnabled && <OverviewLoopSection frontend={frontend} />}

				{todosEnabled && (
					<OverviewTodosSection
						details={runDetails}
						sessionId={sessionId ?? null}
					/>
				)}

				{subagentsEnabled && (
					<OverviewSubagentsSection
						details={runDetails}
						sessionId={sessionId ?? null}
						childrenOpenable={childrenOpenable}
						onOpenSubagent={onOpenSubagent}
					/>
				)}

				<OverviewPrsSection
					sessionId={sessionId}
					enabled={prsEnabled}
					codeRows={codeRows}
					codeTotal={codeTotal}
					codeNeedsAttention={codeNeedsAttention}
					onOpenCodeReview={onOpenCodeReview}
				/>

				<OverviewJobsSection
					enabled={jobsEnabled}
					details={runDetails}
					sessionId={sessionId ?? null}
					jobControls={jobControls}
				/>

				<OverviewMonitorsSection
					enabled={monitorsEnabled}
					details={runDetails}
					sessionId={sessionId ?? null}
					writer={monitorWriter}
				/>

				<OverviewWakesSection
					enabled={wakesEnabled}
					details={runDetails}
					sessionId={sessionId ?? null}
					writer={wakeWriter}
					wakeAida={wakeAida}
				/>

				{filesEnabled && (
					<OverviewFilesSection
						sessionId={sessionId}
						indexedFiles={indexedFiles}
						onOpenIndexedFile={onOpenIndexedFile}
						onOpenFilesView={onOpenFiles}
					/>
				)}

				{mcpEnabled && (
					<OverviewMcpSection
						sessionId={sessionId ?? null}
						servers={mcpServers}
						grantRunning={mcpGrantRunning}
						remedy={mcpRemedy}
					/>
				)}
			</div>
		</aside>
	);

	return cardSurface;
};

export const OverviewCard = memo(OverviewCardBase);
OverviewCard.displayName = "OverviewCard";
