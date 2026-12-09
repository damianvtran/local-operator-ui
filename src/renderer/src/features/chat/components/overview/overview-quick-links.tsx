/**
 * Top rows of `<OverviewCard>`:
 * 1. Quick-Open Canvas rows (`Browser`, `Console`, `Files`, `Review`, `Projects`)
 * 2. Subtle Session Context rows (active sessions ONLY: Agent/Team + Device)
 *
 * Every row shares the exact `h-7 px-2 rounded-sm text-body-sm` cadence and
 * single 14px leading glyph rail for clean scannability.
 */

import { useConversationApprovals } from "@features/browser/hooks/use-conversation-approvals";
import { useConsoleBlipPulse } from "@features/console/hooks/use-console-attention";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	resolveActiveRightCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import {
	type ConsoleUnseenMark,
	resolveDrawnRightSlotPane,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import {
	FolderKanban,
	FolderOpen,
	GitPullRequest,
	Globe,
	Terminal,
} from "lucide-react";
import { type FC, memo, useMemo } from "react";
import { ChatDeviceSlot } from "../../device/chat-device-slot";
import {
	ChatHeaderIdentity,
	type HeaderIdentityData,
} from "../chat-header-identity";
import { rowCurrent } from "../chat-sidebar";
import {
	OVERVIEW_ROW_CLASS,
	OverviewCountBadge,
	OverviewSectionShell,
} from "./overview-section-shell";

/**
 * Active Quick-Open row class on `bg-surface` Overview card. Kept in the sole
 * consumer (`overview-quick-links.tsx`) rather than `overview-section-shell.tsx`
 * so run-activity sections (`overview-run-sections.tsx`) remain leaf-bundled
 * without pulling `chat-sidebar.tsx` into Node test harnesses.
 */
export const OVERVIEW_ROW_ACTIVE_CLASS = cn(rowCurrent, "hover:text-ink");

const EMPTY_CONSOLE_UNSEEN_MARKS: readonly ConsoleUnseenMark[] = [];

export type OverviewQuickLinksProps = {
	conversationId: string;
	sessionId?: string;
	consoleOwner: string;
	canvasFileCount: number | null;
	codeTotal: number;
	codeNeedsAttention: boolean;
	projectsCapable: boolean;
	linkedProjectsCount: number;
	onOpenBrowser: () => void;
	onOpenConsole: () => void;
	onOpenFiles: () => void;
	onOpenCodeReview: () => void;
	onOpenProjects: () => void;
};

export const OverviewQuickLinks: FC<OverviewQuickLinksProps> = memo(
	({
		conversationId,
		sessionId,
		consoleOwner,
		canvasFileCount,
		codeTotal,
		codeNeedsAttention,
		projectsCapable,
		linkedProjectsCount,
		onOpenBrowser,
		onOpenConsole,
		onOpenFiles,
		onOpenCodeReview,
		onOpenProjects,
	}) => {
		useI18nLocale();
		const drawnPane = useUiPreferencesStore(resolveDrawnRightSlotPane);
		const activeCanvasTabKind = useCanvasStore(
			(s) =>
				resolveActiveRightCanvasTab(s.conversations[conversationId])?.kind ??
				null,
		);
		const browserAttentionCount = useConversationApprovals(sessionId ?? null);

		const consoleLiveSurface = useUiPreferencesStore(
			(s) => s.consoleLiveSurface,
		);
		const consoleLiveCount =
			consoleLiveSurface !== null &&
			consoleLiveSurface.sessionId === consoleOwner
				? consoleLiveSurface.count
				: 0;

		const consoleUnseenKey = useUiPreferencesStore((s) => {
			let key = "";
			for (const mark of s.consoleUnseen) {
				if (mark.sessionId === consoleOwner) {
					key += `${mark.surface}:${mark.at}|`;
				}
			}
			return key;
		});
		const consoleUnseenMarks = useMemo(() => {
			if (!consoleUnseenKey) return EMPTY_CONSOLE_UNSEEN_MARKS;
			return useUiPreferencesStore
				.getState()
				.consoleUnseen.filter((mark) => mark.sessionId === consoleOwner);
		}, [consoleUnseenKey, consoleOwner]);
		const consoleUnseenPulsing = useConsoleBlipPulse(consoleUnseenMarks);
		const hasConsoleUnseen = consoleUnseenMarks.length > 0;

		const canvasDrawn = drawnPane === "canvas";
		const browserActive = canvasDrawn && activeCanvasTabKind === "browser";
		const consoleActive = canvasDrawn && activeCanvasTabKind === "console";
		const filesActive = canvasDrawn && activeCanvasTabKind === "files";
		const reviewActive = canvasDrawn && activeCanvasTabKind === "code-review";
		const projectsActive = canvasDrawn && activeCanvasTabKind === "project";

		return (
			<OverviewSectionShell sectionId="quickLinks">
				<div className="flex flex-col gap-0.5">
					<button
						type="button"
						data-overview-quick-link="browser"
						onClick={onOpenBrowser}
						className={cn(
							OVERVIEW_ROW_CLASS,
							browserActive && OVERVIEW_ROW_ACTIVE_CLASS,
						)}
					>
						<Globe
							aria-hidden="true"
							className={cn(
								"size-3.5 shrink-0 transition-colors",
								browserActive
									? "text-ink-muted"
									: "text-ink-dim group-hover:text-ink-muted",
							)}
						/>
						<span className="min-w-0 flex-1 truncate">
							{t("ui.chat.overview.quick.browser")}
						</span>
						{browserAttentionCount > 0 && (
							<OverviewCountBadge>
								{browserAttentionCount}
								<span className="sr-only">
									{` ${t("ui.chat.overview.browser_waiting", { count: browserAttentionCount })}`}
								</span>
							</OverviewCountBadge>
						)}
					</button>

					<button
						type="button"
						data-overview-quick-link="console"
						onClick={onOpenConsole}
						className={cn(
							OVERVIEW_ROW_CLASS,
							consoleActive && OVERVIEW_ROW_ACTIVE_CLASS,
						)}
					>
						<Terminal
							aria-hidden="true"
							className={cn(
								"size-3.5 shrink-0 transition-colors",
								consoleActive
									? "text-ink-muted"
									: "text-ink-dim group-hover:text-ink-muted",
							)}
						/>
						<span className="min-w-0 flex-1 truncate">
							{t("ui.chat.overview.quick.console")}
						</span>
						{consoleLiveCount > 0 ? (
							<span
								className="inline-flex shrink-0 items-center gap-1"
								title={t("ui.chat.overview.console_live")}
							>
								<OverviewCountBadge>{consoleLiveCount}</OverviewCountBadge>
							</span>
						) : hasConsoleUnseen ? (
							<span
								aria-label={t("ui.chat.overview.console_unseen")}
								title={t("ui.chat.overview.console_unseen")}
								className={cn(
									"size-2 shrink-0 rounded-full bg-info",
									consoleUnseenPulsing && "motion-safe:animate-pulse",
								)}
							/>
						) : null}
					</button>

					<button
						type="button"
						data-overview-quick-link="files"
						onClick={onOpenFiles}
						className={cn(
							OVERVIEW_ROW_CLASS,
							filesActive && OVERVIEW_ROW_ACTIVE_CLASS,
						)}
					>
						<FolderOpen
							aria-hidden="true"
							className={cn(
								"size-3.5 shrink-0 transition-colors",
								filesActive
									? "text-ink-muted"
									: "text-ink-dim group-hover:text-ink-muted",
							)}
						/>
						<span className="min-w-0 flex-1 truncate">
							{t("ui.chat.overview.quick.files")}
						</span>
						{canvasFileCount !== null && canvasFileCount > 0 && (
							<OverviewCountBadge>{canvasFileCount}</OverviewCountBadge>
						)}
					</button>

					<button
						type="button"
						data-overview-quick-link="review"
						onClick={onOpenCodeReview}
						className={cn(
							OVERVIEW_ROW_CLASS,
							reviewActive && OVERVIEW_ROW_ACTIVE_CLASS,
						)}
					>
						<GitPullRequest
							aria-hidden="true"
							className={cn(
								"size-3.5 shrink-0 transition-colors",
								reviewActive
									? "text-ink-muted"
									: "text-ink-dim group-hover:text-ink-muted",
							)}
						/>
						<span className="min-w-0 flex-1 truncate">
							{t("ui.chat.overview.quick.review")}
						</span>
						{codeNeedsAttention && (
							<span
								aria-hidden="true"
								className="size-1.5 shrink-0 rounded-full bg-warning"
							/>
						)}
						{codeTotal > 0 && (
							<OverviewCountBadge>{codeTotal}</OverviewCountBadge>
						)}
					</button>

					{projectsCapable && (
						<button
							type="button"
							data-overview-quick-link="projects"
							onClick={onOpenProjects}
							className={cn(
								OVERVIEW_ROW_CLASS,
								projectsActive && OVERVIEW_ROW_ACTIVE_CLASS,
							)}
						>
							<FolderKanban
								aria-hidden="true"
								className={cn(
									"size-3.5 shrink-0 transition-colors",
									projectsActive
										? "text-ink-muted"
										: "text-ink-dim group-hover:text-ink-muted",
								)}
							/>
							<span className="min-w-0 flex-1 truncate">
								{t("ui.chat.overview.quick.projects")}
							</span>
							{linkedProjectsCount > 0 && (
								<OverviewCountBadge>{linkedProjectsCount}</OverviewCountBadge>
							)}
						</button>
					)}
				</div>
			</OverviewSectionShell>
		);
	},
);
OverviewQuickLinks.displayName = "OverviewQuickLinks";

export type OverviewSessionContextProps = {
	sessionId?: string;
	draftKey?: string;
	cwd?: string | null;
	identity?: HeaderIdentityData | null;
};

/**
 * Active-session identity (Agent / Team) and conditional Device rows, styled
 * identically to the Quick-Open rows right above them. Drafts omit this block
 * because new-chat target & device selectors live in the center splash.
 */
export const OverviewSessionContext: FC<OverviewSessionContextProps> = memo(
	({ sessionId, draftKey, cwd, identity }) => {
		if (!sessionId) return null;
		return (
			<div
				data-overview-section="sessionContext"
				className="group/sec flex min-w-0 flex-col has-[>[data-overview-context-rows]:empty]:hidden"
			>
				<div
					aria-hidden="true"
					className="mx-1 my-1.5 h-px bg-hairline/60 group-first/sec:hidden"
				/>
				<div
					data-overview-context-rows=""
					className="flex min-w-0 flex-col gap-0.5"
				>
					{identity ? (
						<ChatHeaderIdentity {...identity} variant="overview-row" />
					) : null}
					<ChatDeviceSlot
						sessionId={sessionId}
						draftKey={draftKey}
						paneCwd={cwd}
						surface="overview-row"
					/>
				</div>
			</div>
		);
	},
);
OverviewSessionContext.displayName = "OverviewSessionContext";
