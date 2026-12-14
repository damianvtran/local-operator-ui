import {
	AgentAvatarSlot,
	useAgentSlotMark,
} from "@shared/agent-avatar/agent-avatar-slot";
import { agentSuggestsPicture } from "@shared/agent-avatar/avatar-presence";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import {
	desktopFeatureEnabled,
	desktopFeatureState,
	useDesktopCapabilities,
} from "@shared/api/local-operator/desktop-hooks";
import { useProfiles } from "@shared/api/local-operator/profile-hooks";
import { Spinner } from "@shared/components/common/spinner";
import {
	Badge,
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
	Tooltip,
} from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { displayChord } from "@shared/keymap/keymap-chord";
import {
	openWorkspaceCanvasView,
	resumeWorkspaceCanvas,
	runWorkspacePanelAction,
} from "@shared/keymap/workspace-panel-actions";
import { cn } from "@shared/lib/utils";
import { useCanvasStore } from "@shared/store/canvas-store";
import { memoryRead } from "@shared/store/right-slot-memory";
import {
	resolveDrawnRightSlotPane,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import { showErrorToast, showWarningToast } from "@shared/utils/toast-manager";
import {
	Archive,
	ArchiveRestore,
	Braces,
	Check,
	Copy,
	FileText,
	FolderKanban,
	FolderOpen,
	GitPullRequest,
	Globe,
	LayoutList,
	MessageSquare,
	MessageSquareDashed,
	MonitorSmartphone,
	MoreHorizontal,
	PanelRight,
	PanelRightClose,
	Pencil,
	Rows3,
	Sparkles,
	SquareTerminal,
	Trash2,
	X,
} from "lucide-react";
import {
	type CSSProperties,
	type FC,
	type ReactNode,
	memo,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { SessionTemporaryInfo } from "../../../../../shared/desktop-session-contract";
import { rendererPlatform } from "../../../mini-view/renderer-platform";
import { HEADER_AVATAR_BOX, parseAgentAvatarSize } from "../agent-avatar-size";
import type { AskScope } from "../ask-queue";
import { archiveControlLabel } from "../chat-archived";
import {
	minutesLeft,
	showCountdown,
	temporaryMenuAction,
} from "../chat-temporary";
/*
 * THE ACT'S OWN WRITE (#893), the same module the sidebar row menu calls: one
 * door per surface, one implementation of what is copied and what it says.
 */
import { copySessionId } from "../copy-session-id";
import { moveGateReason, moveGateTone } from "../device/chat-device-model";
import { useChatDeviceStore } from "../device/chat-device-store";
import { useSessionCommand } from "../pickers/use-picker-backend";
import {
	TRANSCRIPT_DISPLAY_MODE_OPTIONS,
	parseTranscriptDisplayMode,
	transcriptDisplayModeLabel,
} from "../transcript-display-mode";
import { useAskClock } from "../use-ask-clock";
import { AsksScopeIcon } from "./asks/asks-scope-icon";
import type { HeaderIdentityData } from "./chat-header-identity";
import {
	acknowledgeMcpWhileShown,
	acknowledgeWhileOpen,
	deriveOverviewAttention,
	onScreenFailures,
} from "./overview/overview-attention";
import {
	isOverviewSectionEnabled,
	resolveOverviewDisplayMode,
} from "./overview/overview-card-layout";
import type { McpServerRow, RunDetails } from "./run-details/run-detail-model";
import {
	refreshTitleFromHeader,
	useHeaderTitleRefreshPending,
} from "./title-refresh-command";

const EMPTY_MCP_SERVERS: readonly McpServerRow[] = [];

/**
 * ChatHeaderProps
 *
 * Ultra-minimal 40px top bar rendered OUTSIDE `.workspace-frame` via
 * `<ChatWorkspace header={workspaceHeader}>` (`[data-workspace-header]`).
 *
 * Top-left carries ONLY the 20px avatar, single-line conversation title with
 * inline rename, and conditional Temporary/Archived state pills.
 * Top-right carries strictly three compact 28px controls: `...` overflow menu,
 * Overview toggle (`LayoutList`), and Workspace Canvas launcher/close
 * (`PanelRight` / `PanelRightClose`).
 */
export type ChatHeaderProps = {
	agentName?: string;
	agentAvatar?: {
		agentId: string;
		agentName: string | null;
		sha256: string | null;
		owned: boolean;
	} | null;
	/** @deprecated Removed from the minimal top bar; kept optional for legacy stories. */
	description?: string;
	/** @deprecated Removed from the minimal top bar; kept optional for legacy stories. */
	descriptionPending?: boolean;
	/** @deprecated Moved to Overview Card on live sessions; kept optional for legacy stories. */
	identity?: HeaderIdentityData | null;
	/** @deprecated Moved to New-Chat Splash / Overview Card; kept optional for legacy stories. */
	deviceSlot?: ReactNode;
	/** @deprecated Moved to New-Chat Splash (`MessageInput.draftTargetSlot`); kept optional for legacy stories. */
	draftTargetSlot?: ReactNode;
	renameSessionId?: string;
	renameSlotReserved?: boolean;
	sessionId?: string;
	/** Optional Guard opt-in inside the existing overflow, never a new header control. */
	startWorkMenu?: ((closeMenu: () => void) => ReactNode) | null;
	/** @deprecated Legacy gate prop; canvas launcher uses `canvasConversationId` and store directly. */
	onOpenOptions?: () => void;
	canvasConversationId?: string;
	/** Console owner key passed to `requestConsoleOpen` when launching Console from the canvas menu. */
	consoleOwner?: string | null;
	/** @deprecated Physical trailing OS clearance is owned by `[data-workspace-header]` CSS. */
	reserveTrailingChrome?: boolean;
	onToggleBrowser?: () => void;
	onOpenConsole?: () => void;
	onOpenCodeReview?: () => void;
	onToggleAsks?: () => void;
	/** Opens cross-conversation Fleet Asks drawer in `ChatLayout`. */
	onToggleFleetAsks?: () => void;
	asksScope?: AskScope;
	asksOpen?: boolean;
	/** Outstanding fleet asks count across conversations (shows "All asks (N)" in `...` menu). */
	fleetAsksCount?: number;
	/** Open answerable asks in this conversation (lights Overview's `bg-info` dot while hidden). */
	openAsksCount?: number;
	/** Run view model for Overview toggle attention/activity indicator and status summary. */
	runDetails?: RunDetails | null;
	/** MCP servers for Overview toggle unseen-problem ledger. */
	mcpServers?: readonly McpServerRow[];
	/** Subagent id currently open in a reader pane so its failure acknowledges immediately. */
	readerChildId?: string | null;
	/** True while Overview is ephemerally yielded to a wide Right Canvas in narrow `overlay` tier. */
	overviewYielded?: boolean;
	/** True while the user deliberately opened an ephemeral overlay peek over a yielded canvas. */
	overviewOverlayPeek?: boolean;
	/** Toggle ephemeral `overviewOverlayPeek` while yielded without mutating persisted preferences. */
	onToggleOverviewPeek?: () => void;
	/** Set false only in isolated tests/stories that omit top-right Overview/Canvas toggles. */
	showWorkspaceControls?: boolean;
	/**
	 * Docked Right Canvas tab strip mounted directly in the outer 40px top bar
	 * (`[data-workspace-header]`) aligned above the Right Canvas column.
	 */
	dockedCanvasHeaderSlot?: ReactNode;
	/** Exact pixel width of the docked Right Canvas column below the header. */
	dockedCanvasWidth?: number | null;
	archived?: boolean;
	archiveEnabled?: boolean;
	onSetArchived?: (archived: boolean) => void;
	deleteEnabled?: boolean;
	onRequestDelete?: () => void;
	temporaryEnabled?: boolean;
	temporary?: SessionTemporaryInfo | null;
	temporaryDraft?: {
		on: boolean;
		peerDestination?: boolean;
		onToggle: (on: boolean) => void;
	};
	onKeepTemporary?: () => void;
	onMakeTemporary?: () => void;
	temporaryNowMs?: number;
};

/**
 * The header's 20px avatar mark and its door onto the picture editor.
 */
export const ChatHeaderAvatar: FC<{
	agent: NonNullable<ChatHeaderProps["agentAvatar"]>;
}> = ({ agent }) => {
	const { avatar } = useHeaderAvatar(agent);
	return avatar;
};

/**
 * Pinned to 20px (`HEADER_AVATAR_BOX.small`, `size-5`) inside the 40px top
 * header bar so the minimal top bar never grows, while respecting the user's
 * hidden preference if ever added and keeping the `profiles.list` proactive
 * suggestion check intact (`scripts/agent-avatar-presence.test.mjs`).
 */
const useHeaderAvatar = (
	agent: NonNullable<ChatHeaderProps["agentAvatar"]>,
): { avatar: ReactNode; rowClassName: string } => {
	const rawSize = useUiPreferencesStore((state) => state.agentAvatarSize);
	if ((rawSize as string) === "hidden") {
		return { avatar: null, rowClassName: NO_MARK_ROW };
	}
	// Ensure stored preference stays parsed while pinning the minimal 40px bar to 20px.
	parseAgentAvatarSize(rawSize);
	const box = HEADER_AVATAR_BOX.small;
	const capabilities = useDesktopCapabilities();
	const readsClass =
		agent.owned &&
		desktopFeatureEnabled(capabilities.data, "profile_catalogue");
	const profiles = useProfiles(readsClass);
	const suggestPicture = agentSuggestsPicture(agent.agentName, profiles.data);
	const mark = useAgentSlotMark({
		agentId: agent.agentId,
		agentName: agent.agentName,
		sha256Hint: agent.sha256,
		owned: agent.owned,
		pictureDoor: true,
		suggestPicture,
		suggestPending: readsClass && profiles.isPending && !suggestPicture,
		cssPx: box.px,
	});
	if (!mark) return { avatar: null, rowClassName: NO_MARK_ROW };
	return {
		rowClassName: box.rowClassName,
		avatar: (
			<span className="me-1 flex shrink-0 items-center">
				<AgentAvatarSlot
					mark={mark}
					boxClassName={box.className}
					glyphClassName={box.glyphClassName}
					hitClassName={box.hitClassName}
					agentName={agent.agentName}
				/>
			</span>
		),
	};
};

const NO_MARK_ROW = "min-h-5";

type HeaderAvatarParts = { avatar: ReactNode; rowClassName: string };

const WithHeaderAvatar: FC<{
	agent: NonNullable<ChatHeaderProps["agentAvatar"]>;
	children: (parts: HeaderAvatarParts) => ReactNode;
}> = ({ agent, children }) => children(useHeaderAvatar(agent));

const HeaderAvatarScope: FC<{
	agent: ChatHeaderProps["agentAvatar"];
	children: (parts: HeaderAvatarParts) => ReactNode;
}> = ({ agent, children }) =>
	agent ? (
		<WithHeaderAvatar agent={agent}>{children}</WithHeaderAvatar>
	) : (
		children({ avatar: null, rowClassName: NO_MARK_ROW })
	);

const TemporaryPill: FC<{
	info: SessionTemporaryInfo;
	nowMs?: number;
	onKeep?: () => void;
}> = ({ info, nowMs, onKeep }) => {
	const now = useAskClock(true, nowMs) / 1000;
	const counting = info.hold == null && showCountdown(info.deletes_at, now);
	const minutes = counting ? minutesLeft(info, now) : null;
	if (counting && minutes !== null) {
		return (
			<>
				<Badge
					shape="pill"
					variant="warning"
					className="border-dashed"
					data-session-temporary-pill="countdown"
				>
					<MessageSquareDashed aria-hidden="true" />
					{t("ui.chat.header.temporary_ends_in", { minutes })}
				</Badge>
				{onKeep && (
					<Button variant="ghost" size="sm" onClick={onKeep}>
						{t("ui.chat.header_menu.keep_chat")}
					</Button>
				)}
			</>
		);
	}
	return (
		<Badge
			shape="pill"
			className="border-control border-dashed"
			data-session-temporary-pill="live"
			title={t("ui.chat.header.temporary_hint")}
		>
			<MessageSquareDashed aria-hidden="true" />
			{t("ui.chat.header.temporary")}
		</Badge>
	);
};

/**
 * Top-right Overview Card toggle (`LayoutList`, 28px `icon-sm`, 16px glyph).
 *
 * Wears `bg-row-selected text-ink` while expanded; when hidden or minimized,
 * renders one 8px attention dot (`bg-danger` for unseen failed subagent or MCP
 * problem, `bg-info` for running subagents or open asks).
 */
const OverviewHeaderTrigger: FC<{
	sessionId?: string;
	details: RunDetails | null;
	mcpServers: readonly McpServerRow[];
	openAsksCount: number;
	readerChildId?: string | null;
	overviewYielded?: boolean;
	overviewOverlayPeek?: boolean;
	onToggleOverviewPeek?: () => void;
}> = memo(
	({
		sessionId,
		details,
		mcpServers,
		openAsksCount,
		readerChildId,
		overviewYielded = false,
		overviewOverlayPeek = false,
		onToggleOverviewPeek,
	}) => {
		useI18nLocale();
		const overviewCardOpen = useUiPreferencesStore((s) => s.overviewCardOpen);
		const overviewCardMinimized = useUiPreferencesStore(
			(s) => s.overviewCardMinimized,
		);
		const overviewCardSections = useUiPreferencesStore(
			(s) => s.overviewCardSections,
		);
		const toggleOverviewCard = useUiPreferencesStore(
			(s) => s.toggleOverviewCard,
		);
		const bindings = useUiPreferencesStore((s) => s.shortcutBindings);
		const platform = useMemo(rendererPlatform, []);
		const shortcut = displayChord("panel.run", bindings, platform);
		const overviewVisible =
			resolveOverviewDisplayMode({
				overviewCardOpen,
				overviewCardMinimized,
				yieldedToCanvas: overviewYielded,
				overlayPeek: overviewOverlayPeek,
			}) === "expanded";
		const subagentsOnScreen =
			overviewVisible &&
			isOverviewSectionEnabled(overviewCardSections, "subagents");
		const mcpOnScreen =
			overviewVisible && isOverviewSectionEnabled(overviewCardSections, "mcp");

		const [seen, setSeen] = useState<ReadonlySet<string>>(
			() => new Set<string>(),
		);
		const [seenMcp, setSeenMcp] = useState<ReadonlySet<string>>(
			() => new Set<string>(),
		);

		// Reset per-session acknowledgement ledgers when switching conversations
		// inside `useEffect` (never mutating refs during render).
		const prevSessionRef = useRef(sessionId);
		useEffect(() => {
			if (prevSessionRef.current === sessionId) return;
			prevSessionRef.current = sessionId;
			setSeen((prev) => (prev.size > 0 ? new Set<string>() : prev));
			setSeenMcp((prev) => (prev.size > 0 ? new Set<string>() : prev));
		}, [sessionId]);

		// Acknowledge visible failures and MCP problems synchronously during render
		// while their Overview sections (or a child reader) are on screen so newly
		// arrived issues never flash a dot while already visible.
		if (details && subagentsOnScreen) {
			const next = acknowledgeWhileOpen(onScreenFailures(details), seen);
			if (next !== seen) setSeen(next);
		}
		if (readerChildId) {
			const next = acknowledgeWhileOpen([readerChildId], seen);
			if (next !== seen) setSeen(next);
		}
		if (mcpOnScreen) {
			const nextMcp = acknowledgeMcpWhileShown(mcpServers, seenMcp);
			if (nextMcp !== seenMcp) setSeenMcp(nextMcp);
		}

		const summary = deriveOverviewAttention({
			details,
			mcpServers,
			openAsksCount,
			seen,
			seenMcp,
			overviewVisible,
		});
		const { attention, activity, unseenMcpCount } = summary;

		const detailParts: string[] = [];
		if (details && details.openChildren > 0) {
			detailParts.push(
				t("ui.chat.run_details.tally.running", {
					kind: "subagent",
					count: details.openChildren,
				}),
			);
		}
		if (openAsksCount > 0) {
			detailParts.push(
				t("ui.chat.header.overview_open_asks", { count: openAsksCount }),
			);
		}
		if (unseenMcpCount > 0) {
			detailParts.push(
				t("ui.chat.run_details.chip.mcp_attention", { count: unseenMcpCount }),
			);
		}
		const detail = detailParts.join(", ");
		const ariaLabel = detail
			? t("ui.chat.header.overview_with_detail", { detail })
			: t("ui.chat.header.overview");
		const actionVerb = overviewVisible
			? t("ui.chat.header.overview_hide")
			: t("ui.chat.header.overview_show");
		const tooltipBase = detail ? `${actionVerb} — ${detail}` : actionVerb;
		const tooltip = shortcut ? `${tooltipBase} (${shortcut})` : tooltipBase;

		return (
			<Button
				variant="ghost"
				size="icon-sm"
				data-overview-toggle=""
				data-run-panel-trigger=""
				aria-pressed={overviewVisible}
				aria-label={ariaLabel}
				title={tooltip}
				onClick={
					overviewYielded && onToggleOverviewPeek
						? onToggleOverviewPeek
						: toggleOverviewCard
				}
				className={cn(
					"relative [&_svg]:size-4",
					overviewVisible &&
						"bg-row-selected text-ink hover:bg-row-selected hover:text-ink",
				)}
			>
				<LayoutList aria-hidden="true" />
				{(attention || activity) && (
					<span
						aria-hidden="true"
						data-overview-attention-dot={attention ? "danger" : "info"}
						className={cn(
							"pointer-events-none absolute -top-0.5 -end-0.5 size-2 rounded-full",
							attention ? "bg-danger" : "bg-info",
						)}
					/>
				)}
			</Button>
		);
	},
);
OverviewHeaderTrigger.displayName = "OverviewHeaderTrigger";

/**
 * Top-right Workspace Canvas control:
 * - When open: `PanelRightClose` → 1-click close preserving saved tabs.
 * - When closed with saved tabs (`openCanvasTabsCount > 0`): `PanelRight` →
 *   1-click direct reopen revealing the existing canvas content and tabs.
 * - When closed with 0 tabs: `PanelRight` → sleek tool launcher `DropdownMenu`.
 */
const WorkspaceCanvasTrigger: FC<{
	canvasConversationId?: string;
	sessionId?: string;
	consoleOwner?: string | null;
	onToggleBrowser?: () => void;
	onOpenConsole?: () => void;
	onOpenCodeReview?: () => void;
}> = memo(
	({
		canvasConversationId,
		sessionId,
		consoleOwner,
		onToggleBrowser,
		onOpenConsole,
		onOpenCodeReview,
	}) => {
		useI18nLocale();
		const drawnPane = useUiPreferencesStore(resolveDrawnRightSlotPane);
		const setRightCanvasOpen = useUiPreferencesStore(
			(s) => s.setRightCanvasOpen,
		);
		const bindings = useUiPreferencesStore((s) => s.shortcutBindings);
		const rightSlotKey = useUiPreferencesStore((s) => s.rightSlotKey);
		const rightSlotMemory = useUiPreferencesStore((s) => s.rightSlotMemory);
		const openCanvasTabsCount = useCanvasStore((s) =>
			canvasConversationId
				? (s.conversations[canvasConversationId]?.tabs.length ?? 0)
				: 0,
		);
		const platform = useMemo(rendererPlatform, []);

		const rightCanvasOpen = drawnPane === "canvas";

		const canvasShortcut = displayChord("panel.canvas", bindings, platform);
		const browserShortcut = displayChord("panel.browser", bindings, platform);
		const consoleShortcut = displayChord("panel.console", bindings, platform);
		const codeShortcut = displayChord("panel.code", bindings, platform);
		const projectsShortcut = displayChord("panel.projects", bindings, platform);

		const memoryKey =
			typeof rightSlotKey === "string"
				? rightSlotKey
				: (sessionId ?? canvasConversationId ?? null);
		const rememberedPane = memoryKey
			? memoryRead(rightSlotMemory, memoryKey)
			: null;
		const canResume = openCanvasTabsCount > 0 || rememberedPane !== null;

		if (rightCanvasOpen) {
			const closeLabel = t("ui.chat.header.close_workspace_pane");
			const closeTooltip = canvasShortcut
				? `${closeLabel} (${canvasShortcut})`
				: closeLabel;
			return (
				<Button
					variant="ghost"
					size="icon-sm"
					data-workspace-canvas-trigger="open"
					data-tour-tag="open-canvas-button"
					aria-pressed={true}
					aria-label={closeLabel}
					title={closeTooltip}
					onClick={() => setRightCanvasOpen(false)}
					className="[&_svg]:size-4"
				>
					<PanelRightClose aria-hidden="true" className="rtl:-scale-x-100" />
				</Button>
			);
		}

		if (openCanvasTabsCount > 0) {
			const reopenLabel = t("ui.chat.header.canvas_resume_tabs", {
				count: openCanvasTabsCount,
			});
			const reopenTooltip = canvasShortcut
				? `${reopenLabel} (${canvasShortcut})`
				: reopenLabel;
			return (
				<Button
					variant="ghost"
					size="icon-sm"
					data-workspace-canvas-trigger="closed"
					data-workspace-canvas-action="reopen"
					data-tour-tag="open-canvas-button"
					aria-pressed={false}
					aria-label={reopenLabel}
					title={reopenTooltip}
					onClick={() =>
						resumeWorkspaceCanvas({
							canvasConversationId,
							sessionId,
							consoleOwner,
						})
					}
					className="[&_svg]:size-4"
				>
					<PanelRight aria-hidden="true" className="rtl:-scale-x-100" />
				</Button>
			);
		}

		const openLabel = t("ui.chat.header.open_workspace_pane");
		const openTooltip = canvasShortcut
			? `${openLabel} (${canvasShortcut})`
			: openLabel;

		return (
			<DropdownMenu modal={false}>
				<DropdownMenuTrigger asChild>
					<Button
						variant="ghost"
						size="icon-sm"
						data-workspace-canvas-trigger="closed"
						data-workspace-canvas-action="launcher"
						data-tour-tag="open-canvas-button"
						aria-label={openLabel}
						title={openTooltip}
						className="[&_svg]:size-4"
					>
						<PanelRight aria-hidden="true" className="rtl:-scale-x-100" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					data-workspace-canvas-menu=""
					className="min-w-48"
				>
					{canResume && (
						<>
							<DropdownMenuItem
								data-canvas-launcher-item="resume"
								onSelect={() =>
									resumeWorkspaceCanvas({
										canvasConversationId,
										sessionId,
										consoleOwner,
									})
								}
							>
								<PanelRight aria-hidden="true" className="rtl:-scale-x-100" />
								<span>
									{openCanvasTabsCount > 0
										? t("ui.chat.header.canvas_resume_tabs", {
												count: openCanvasTabsCount,
											})
										: t("ui.chat.header.canvas_resume")}
								</span>
								{canvasShortcut ? (
									<DropdownMenuShortcut>{canvasShortcut}</DropdownMenuShortcut>
								) : null}
							</DropdownMenuItem>
							<DropdownMenuSeparator />
						</>
					)}
					<DropdownMenuItem
						data-canvas-launcher-item="browser"
						onSelect={() =>
							onToggleBrowser
								? onToggleBrowser()
								: runWorkspacePanelAction("browser", {
										canvasConversationId,
										sessionId,
									})
						}
					>
						<Globe aria-hidden="true" />
						<span>{t("ui.chat.header.canvas_browser")}</span>
						{browserShortcut ? (
							<DropdownMenuShortcut>{browserShortcut}</DropdownMenuShortcut>
						) : null}
					</DropdownMenuItem>
					<DropdownMenuItem
						data-canvas-launcher-item="console"
						onSelect={() =>
							onOpenConsole
								? onOpenConsole()
								: runWorkspacePanelAction("console", {
										canvasConversationId,
										sessionId,
										consoleOwner,
									})
						}
					>
						<SquareTerminal aria-hidden="true" />
						<span>{t("ui.chat.header.canvas_console")}</span>
						{consoleShortcut ? (
							<DropdownMenuShortcut>{consoleShortcut}</DropdownMenuShortcut>
						) : null}
					</DropdownMenuItem>
					<DropdownMenuItem
						data-canvas-launcher-item="files"
						onSelect={() =>
							openWorkspaceCanvasView("files", canvasConversationId)
						}
					>
						<FolderOpen aria-hidden="true" />
						<span>{t("ui.chat.header.canvas_files")}</span>
					</DropdownMenuItem>
					<DropdownMenuItem
						data-canvas-launcher-item="code-review"
						onSelect={() =>
							onOpenCodeReview
								? onOpenCodeReview()
								: runWorkspacePanelAction("code", {
										canvasConversationId,
										sessionId,
									})
						}
					>
						<GitPullRequest aria-hidden="true" />
						<span>{t("ui.chat.header.canvas_code_review")}</span>
						{codeShortcut ? (
							<DropdownMenuShortcut>{codeShortcut}</DropdownMenuShortcut>
						) : null}
					</DropdownMenuItem>
					<DropdownMenuItem
						data-canvas-launcher-item="projects"
						onSelect={() =>
							openWorkspaceCanvasView("projects", canvasConversationId)
						}
					>
						<FolderKanban aria-hidden="true" />
						<span>{t("ui.chat.header.canvas_projects")}</span>
						{projectsShortcut ? (
							<DropdownMenuShortcut>{projectsShortcut}</DropdownMenuShortcut>
						) : null}
					</DropdownMenuItem>
					<DropdownMenuItem
						data-canvas-launcher-item="documents"
						onSelect={() =>
							openWorkspaceCanvasView("documents", canvasConversationId)
						}
					>
						<FileText aria-hidden="true" />
						<span>{t("ui.chat.header.canvas_documents")}</span>
					</DropdownMenuItem>
					<DropdownMenuItem
						data-canvas-launcher-item="variables"
						onSelect={() =>
							openWorkspaceCanvasView("variables", canvasConversationId)
						}
					>
						<Braces aria-hidden="true" />
						<span>{t("ui.chat.header.canvas_variables")}</span>
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		);
	},
);
WorkspaceCanvasTrigger.displayName = "WorkspaceCanvasTrigger";

export const ChatHeader: FC<ChatHeaderProps> = memo(
	({
		agentName = "Local Operator",
		agentAvatar = null,
		renameSessionId,
		renameSlotReserved = false,
		sessionId,
		startWorkMenu,
		canvasConversationId,
		consoleOwner,
		onToggleBrowser,
		archived = false,
		archiveEnabled = false,
		onSetArchived,
		deleteEnabled = false,
		onRequestDelete,
		temporaryEnabled = false,
		temporary = null,
		temporaryDraft,
		onKeepTemporary,
		onMakeTemporary,
		temporaryNowMs,
		onOpenConsole,
		onOpenCodeReview,
		onToggleAsks,
		onToggleFleetAsks,
		fleetAsksCount = 0,
		openAsksCount = 0,
		runDetails = null,
		mcpServers = EMPTY_MCP_SERVERS,
		readerChildId = null,
		overviewYielded = false,
		overviewOverlayPeek = false,
		onToggleOverviewPeek,
		showWorkspaceControls = true,
		dockedCanvasHeaderSlot = null,
		dockedCanvasWidth = null,
	}) => {
		useI18nLocale();
		const capabilities = useDesktopCapabilities();
		const peerState = desktopFeatureState(capabilities.data, "peers");
		const transferState = desktopFeatureState(
			capabilities.data,
			"session_transfer",
		);
		const moveReason =
			moveGateReason(peerState) ?? moveGateReason(transferState) ?? undefined;
		const moveTone = moveGateTone(
			moveGateReason(peerState) !== null ? peerState : transferState,
		);
		const requestPicker = useChatDeviceStore((s) => s.requestPicker);
		const [menuOpen, setMenuOpen] = useState(false);
		const temporaryInfoShown =
			temporaryEnabled && !temporaryDraft ? temporary : null;
		const temporaryAction = temporaryMenuAction(
			temporaryEnabled &&
				(onKeepTemporary !== undefined || onMakeTemporary !== undefined),
			temporaryDraft !== undefined,
			temporaryInfoShown,
		);
		const moveRequestedRef = useRef(false);
		const renameRequestedRef = useRef(false);

		const transcriptDisplayMode = useUiPreferencesStore(
			(s) => s.transcriptDisplayMode,
		);
		const activeTranscriptDisplayMode = parseTranscriptDisplayMode(
			transcriptDisplayMode,
		);
		const setTranscriptDisplayMode = useUiPreferencesStore(
			(s) => s.setTranscriptDisplayMode,
		);

		const renameCommand = useSessionCommand(renameSessionId ?? "");
		const renameSaving = renameCommand.busy;
		const titleRefreshing = useHeaderTitleRefreshPending(renameSessionId);
		const automaticRenameLabel = titleRefreshing
			? t("ui.chat.slash.dispatch.refreshing_title")
			: t("ui.chat.header.rename_automatically");
		const [renaming, setRenaming] = useState(false);
		const [renameDraft, setRenameDraft] = useState("");
		const [renameWidth, setRenameWidth] = useState<number | null>(null);
		const renamePhaseRef = useRef<"edit" | "saving" | "closed">("closed");
		const renameInputRef = useRef<HTMLInputElement | null>(null);
		const renameTitleRef = useRef<HTMLHeadingElement | null>(null);
		const renameControlRef = useRef<HTMLButtonElement | null>(null);

		const startRename = () => {
			if (!renameSessionId || renaming) return;
			const box = renameTitleRef.current?.getBoundingClientRect();
			setRenameWidth(box ? Math.ceil(box.width) : null);
			setRenameDraft(agentName);
			renamePhaseRef.current = "edit";
			setRenaming(true);
		};

		const closeRename = (restoreFocus: boolean) => {
			renamePhaseRef.current = "closed";
			if (restoreFocus) renameControlRef.current?.focus();
			setRenaming(false);
		};

		const commitRename = async (restoreFocus: boolean) => {
			if (renamePhaseRef.current !== "edit") return;
			const next = renameDraft.trim();
			if (!next || next === agentName) {
				closeRename(restoreFocus);
				return;
			}
			renamePhaseRef.current = "saving";
			const { result } = await renameCommand.run(
				"rename",
				next,
				t("ui.chat.header_menu.rename_failed"),
			);
			if (result.tone === "error") {
				showErrorToast(result.text);
				if (renamePhaseRef.current === "saving") {
					renamePhaseRef.current = "edit";
					renameInputRef.current?.focus();
				}
				return;
			}
			if (result.tone === "warning") showWarningToast(result.text);
			if (renamePhaseRef.current === "saving") closeRename(restoreFocus);
		};

		const refreshTitle = () => {
			if (!renameSessionId || renamePhaseRef.current !== "closed") return;
			void refreshTitleFromHeader(renameSessionId);
		};

		useEffect(() => {
			if (!renaming) return;
			const input = renameInputRef.current;
			if (!input) return;
			input.focus();
			input.select();
		}, [renaming]);

		const fleetAsksHandler = onToggleFleetAsks ?? onToggleAsks;
		/*
		 * Keep the `All asks` door reachable in the `...` overflow menu whenever a
		 * handler is wired, even when `fleetAsksCount === 0` on a live conversation.
		 * `FleetAskDrawer` now also hosts the conversation's `Updates` / Read-history
		 * tab, and `OverviewAsksSection` hides itself when open asks and unread
		 * updates are both zero — hiding this row would leave zero clickable UI door
		 * to view Read history or recover cold-load/error states. Resting header
		 * chrome is unchanged and the row reuses existing `ui.chat.header.all_asks`.
		 */
		const showFleetAsksItem = Boolean(fleetAsksHandler);
		const hasStatePill = Boolean(
			(temporaryEnabled && (temporaryDraft || temporaryInfoShown)) ||
				(archiveEnabled && archived),
		);
		const isFreshDraftTitle =
			!sessionId &&
			!renameSessionId &&
			agentName === t("ui.chat.header.new_chat");

		const hasSplitCanvasHeader = Boolean(dockedCanvasHeaderSlot);
		const splitHeaderStyle: CSSProperties | undefined =
			hasSplitCanvasHeader &&
			typeof dockedCanvasWidth === "number" &&
			dockedCanvasWidth > 0
				? ({
						"--workspace-canvas-header-w": `${dockedCanvasWidth}px`,
					} as CSSProperties)
				: undefined;

		const titleCluster = (
			<HeaderAvatarScope agent={agentAvatar}>
				{({ avatar, rowClassName }) => (
					<div
						className={cn(
							"flex min-w-0 flex-1 items-center gap-2 overflow-x-clip leading-snug",
							rowClassName,
						)}
					>
						<span
							data-header-title-cluster=""
							data-titlebar-no-drag=""
							className={cn(
								"group/title inline-flex min-w-0 max-w-full items-center gap-1",
							)}
						>
							{renaming ? (
								<input
									ref={renameInputRef}
									data-header-rename-input=""
									className={cn(
										"min-w-0 max-w-full border-0 bg-transparent p-0 outline-none",
										"font-medium text-ink text-label",
									)}
									style={
										renameWidth === null ? undefined : { width: renameWidth }
									}
									value={renameDraft}
									readOnly={renameSaving}
									aria-label={t("ui.chat.header.conversation_name")}
									onChange={(event) => setRenameDraft(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Enter") {
											event.preventDefault();
											void commitRename(true);
										} else if (event.key === "Escape") {
											event.preventDefault();
											if (renamePhaseRef.current === "saving") return;
											closeRename(true);
										}
									}}
									onBlur={() => void commitRename(false)}
									spellCheck={false}
								/>
							) : (
								<>
									{avatar}
									<h2
										ref={renameTitleRef}
										data-header-title=""
										onDoubleClick={renameSessionId ? startRename : undefined}
										className={cn(
											"min-w-0 max-w-full truncate text-label",
											isFreshDraftTitle
												? "font-normal text-ink-muted"
												: "font-medium text-ink",
											"cursor-default select-none",
											USER_CONTENT_CLASS,
										)}
									>
										{agentName}
									</h2>
								</>
							)}
							{renameSessionId ? (
								<button
									ref={renameControlRef}
									type="button"
									data-header-rename=""
									aria-label={
										renameSaving
											? t("ui.chat.header.saving_conversation_name")
											: renaming
												? t("ui.chat.header.cancel_rename")
												: t("ui.chat.header.rename_conversation")
									}
									title={
										renameSaving
											? t("ui.chat.header.saving_conversation_name")
											: renaming
												? t("ui.chat.header.cancel_rename")
												: t("ui.chat.header.rename_conversation")
									}
									aria-busy={renameSaving || undefined}
									aria-disabled={renameSaving || undefined}
									onMouseDown={(event) => {
										if (renaming) event.preventDefault();
									}}
									onClick={(event) => {
										if (event.detail > 1) return;
										if (renamePhaseRef.current === "saving") return;
										if (!renaming) {
											startRename();
											return;
										}
										closeRename(true);
									}}
									className={cn(
										"inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs",
										"text-ink-dim",
										"transition-opacity duration-base ease-out-quart",
										!renaming &&
											"opacity-0 group-hover/title:opacity-100 group-hover/title:duration-fast",
										!renaming &&
											"group-focus-within/title:opacity-100 group-focus-within/title:duration-fast",
										"hover:text-ink-muted",
									)}
								>
									{renameSaving ? (
										<Spinner size="xs" />
									) : renaming ? (
										<X className={cn("size-3")} aria-hidden="true" />
									) : (
										<Pencil className={cn("size-3")} aria-hidden="true" />
									)}
								</button>
							) : renameSlotReserved ? (
								<span aria-hidden="true" className={cn("size-5 shrink-0")} />
							) : null}
							{renameSessionId ? (
								<Tooltip
									key={renameSessionId}
									content={automaticRenameLabel}
									side="bottom"
									disableHoverableContent
								>
									<button
										type="button"
										data-header-rename-automatic=""
										aria-label={automaticRenameLabel}
										aria-busy={titleRefreshing || undefined}
										aria-disabled={titleRefreshing || renaming || undefined}
										onMouseDown={(event) => {
											if (renaming) event.preventDefault();
										}}
										onClick={refreshTitle}
										className={cn(
											"inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-xs text-ink-dim",
											"aria-disabled:cursor-default hover:text-ink-muted",
											!titleRefreshing &&
												"pointer-events-none opacity-0 group-hover/title:pointer-events-auto group-hover/title:opacity-100 group-focus-within/title:pointer-events-auto group-focus-within/title:opacity-100",
										)}
									>
										{titleRefreshing ? (
											<Spinner size="xs" />
										) : (
											<Sparkles className={cn("size-3.5")} aria-hidden="true" />
										)}
									</button>
								</Tooltip>
							) : renameSlotReserved ? (
								<span aria-hidden="true" className={cn("size-6 shrink-0")} />
							) : null}
						</span>
						{hasStatePill ? (
							<div
								data-titlebar-no-drag=""
								className="flex shrink-0 items-center gap-1.5"
							>
								{temporaryEnabled && temporaryDraft && (
									<Button
										variant="ghost"
										size="icon-sm"
										data-temporary-toggle
										aria-pressed={temporaryDraft.on}
										disabled={temporaryDraft.peerDestination === true}
										onClick={() => temporaryDraft.onToggle(!temporaryDraft.on)}
										aria-label={
											temporaryDraft.on
												? t("ui.chat.header.temporary_toggle_off")
												: t("ui.chat.header.temporary_toggle_on")
										}
										title={
											temporaryDraft.peerDestination
												? t("ui.chat.header.temporary_peer_unavailable")
												: t("ui.chat.header.temporary_hint")
										}
										className={cn(
											"[&_svg]:size-4",
											temporaryDraft.on &&
												"bg-row-selected text-accent ring-1 ring-accent ring-inset hover:bg-row-selected hover:text-accent",
										)}
									>
										<MessageSquareDashed aria-hidden="true" />
									</Button>
								)}
								{temporaryEnabled && temporaryInfoShown && (
									<TemporaryPill
										info={temporaryInfoShown}
										nowMs={temporaryNowMs}
										onKeep={onKeepTemporary}
									/>
								)}
								{archiveEnabled && archived && (
									<>
										<Badge
											shape="pill"
											data-session-archived-pill
											title={t("ui.chat.header.archived_hint")}
										>
											<Archive aria-hidden="true" />
											{t("ui.chat.header.archived")}
										</Badge>
										{onSetArchived && (
											<Button
												variant="ghost"
												size="icon-sm"
												onClick={() => onSetArchived(false)}
												aria-label={archiveControlLabel(agentName, true)}
												title={archiveControlLabel(agentName, true)}
												className="[&_svg]:size-4"
											>
												<ArchiveRestore aria-hidden="true" />
											</Button>
										)}
									</>
								)}
							</div>
						) : null}
					</div>
				)}
			</HeaderAvatarScope>
		);

		const trailingControls = (
			/* Top-right controls: Overflow (...), Overview Toggle, and (when canvas is not docked in the split bar) Workspace Canvas */
			<div
				data-titlebar-no-drag=""
				data-header-trailing-controls=""
				className="ms-auto flex shrink-0 items-center gap-1"
			>
				{/*
				 * Always mount the overflow menu trigger: "Transcript display" lives
				 * inside unconditionally, and keeping the trigger steady guarantees
				 * async Guard eligibility (`startWorkMenu`) never mutates New Chat's
				 * resting header layout.
				 */}
				<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="icon-sm"
							data-conversation-actions
							aria-label={t("ui.chat.header.actions")}
							className="[&_svg]:size-4"
						>
							<MoreHorizontal aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
						className="min-w-45"
						onCloseAutoFocus={(event) => {
							if (moveRequestedRef.current) {
								moveRequestedRef.current = false;
								if (sessionId) requestPicker(sessionId);
								event.preventDefault();
								return;
							}
							if (renameRequestedRef.current) {
								renameRequestedRef.current = false;
								startRename();
								event.preventDefault();
							}
						}}
					>
						{renameSessionId && (
							<DropdownMenuItem
								data-session-rename-action=""
								onSelect={() => {
									renameRequestedRef.current = true;
								}}
							>
								<Pencil aria-hidden="true" />
								<span>{t("ui.chat.header.rename_conversation")}</span>
							</DropdownMenuItem>
						)}
						{sessionId && (
							<DropdownMenuItem onSelect={() => void copySessionId(sessionId)}>
								<Copy aria-hidden="true" />
								<span>{t("ui.chat.header.copy_id")}</span>
							</DropdownMenuItem>
						)}
						{sessionId && (
							<DropdownMenuItem
								data-session-move-action
								title={moveReason}
								data-move-reason={moveReason}
								aria-disabled={moveReason ? true : undefined}
								onSelect={() => {
									if (moveReason) return;
									moveRequestedRef.current = true;
								}}
								className={cn(
									moveReason &&
										"cursor-not-allowed data-[highlighted]:bg-transparent data-[highlighted]:text-ink-muted",
								)}
							>
								<MonitorSmartphone aria-hidden="true" />
								<span className="flex min-w-0 flex-col items-start gap-0.5">
									<span>{t("ui.chat.header.move_device")}</span>
									{moveReason ? (
										<span
											className={cn(
												"max-w-[11rem] whitespace-normal text-meta",
												moveTone === "dim" ? "text-ink-dim" : "text-warning",
											)}
										>
											{moveReason}
										</span>
									) : null}
								</span>
							</DropdownMenuItem>
						)}
						<DropdownMenuSub>
							<DropdownMenuSubTrigger>
								<Rows3 aria-hidden="true" />
								<span>{t("ui.chat.header.transcript_display")}</span>
								<span className="text-body-sm text-ink-dim">
									{transcriptDisplayModeLabel(activeTranscriptDisplayMode)}
								</span>
							</DropdownMenuSubTrigger>
							<DropdownMenuSubContent>
								<DropdownMenuRadioGroup
									value={activeTranscriptDisplayMode}
									onValueChange={(next) =>
										setTranscriptDisplayMode(parseTranscriptDisplayMode(next))
									}
								>
									{TRANSCRIPT_DISPLAY_MODE_OPTIONS.map((option) => (
										<DropdownMenuRadioItem
											key={option.value}
											value={option.value}
										>
											<span>{transcriptDisplayModeLabel(option.value)}</span>
											{activeTranscriptDisplayMode === option.value && (
												<Check
													aria-hidden="true"
													className="ms-auto text-accent"
												/>
											)}
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
							</DropdownMenuSubContent>
						</DropdownMenuSub>
						{startWorkMenu?.(() => setMenuOpen(false))}
						{temporaryAction === "keep" && (
							<DropdownMenuItem
								data-temporary-keep
								onSelect={() => onKeepTemporary?.()}
								disabled={!onKeepTemporary}
							>
								<MessageSquare aria-hidden="true" />
								<span>{t("ui.chat.header_menu.keep_chat")}</span>
							</DropdownMenuItem>
						)}
						{temporaryAction === "make" && (
							<DropdownMenuItem
								data-temporary-make
								onSelect={() => onMakeTemporary?.()}
								disabled={!onMakeTemporary}
							>
								<MessageSquareDashed aria-hidden="true" />
								<span>{t("ui.chat.header_menu.make_temporary")}</span>
							</DropdownMenuItem>
						)}
						{showFleetAsksItem && fleetAsksHandler && (
							<DropdownMenuItem
								data-header-all-asks=""
								onSelect={() => fleetAsksHandler()}
							>
								<AsksScopeIcon scope="fleet" aria-hidden={true} />
								<span>
									{fleetAsksCount > 0
										? t("ui.chat.header.all_asks_count", {
												count: fleetAsksCount,
											})
										: t("ui.chat.header.all_asks")}
								</span>
							</DropdownMenuItem>
						)}
						{(archiveEnabled || deleteEnabled) && <DropdownMenuSeparator />}
						{archiveEnabled && (
							<DropdownMenuItem
								data-session-archive-action
								onSelect={() => onSetArchived?.(!archived)}
								disabled={!onSetArchived}
							>
								{archived ? (
									<ArchiveRestore aria-hidden="true" />
								) : (
									<Archive aria-hidden="true" />
								)}
								<span>
									{archived
										? t("ui.chat.header.restore_conversation")
										: t("ui.chat.header.archive_conversation")}
								</span>
							</DropdownMenuItem>
						)}
						{archiveEnabled && deleteEnabled && <DropdownMenuSeparator />}
						{deleteEnabled && (
							<DropdownMenuItem
								data-session-delete
								className="text-danger"
								onSelect={() => onRequestDelete?.()}
								disabled={!onRequestDelete}
							>
								<Trash2 aria-hidden="true" />
								<span>{t("ui.chat.header.delete")}</span>
							</DropdownMenuItem>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
				{showWorkspaceControls && (
					<>
						<OverviewHeaderTrigger
							sessionId={sessionId}
							details={runDetails}
							mcpServers={mcpServers}
							openAsksCount={openAsksCount}
							readerChildId={readerChildId}
							overviewYielded={overviewYielded}
							overviewOverlayPeek={overviewOverlayPeek}
							onToggleOverviewPeek={onToggleOverviewPeek}
						/>
						{!hasSplitCanvasHeader && (
							<WorkspaceCanvasTrigger
								canvasConversationId={canvasConversationId}
								sessionId={sessionId}
								consoleOwner={consoleOwner}
								onToggleBrowser={onToggleBrowser}
								onOpenConsole={onOpenConsole}
								onOpenCodeReview={onOpenCodeReview}
							/>
						)}
					</>
				)}
			</div>
		);

		return (
			<header
				/*
				 * 40px top header bar (`[data-workspace-header]`) sitting directly
				 * above `.workspace-frame` with no rule under it (`border-control border-b`
				 * was retired in favour of the inset frame + transcript fade). Open
				 * horizontal space drags the window (`data-titlebar-drag=""`), while
				 * interactive islands opt out with `data-titlebar-no-drag=""`.
				 */
				data-workspace-header=""
				data-workspace-header-split={hasSplitCanvasHeader ? "" : undefined}
				data-chat-region="header"
				data-region-entry
				tabIndex={-1}
				style={splitHeaderStyle}
				className={cn(
					"@container/chathdr flex min-h-10 shrink-0 items-center",
					hasSplitCanvasHeader ? "gap-0" : "gap-2",
				)}
				data-tour-tag="chat-header"
				data-titlebar-drag=""
			>
				{hasSplitCanvasHeader ? (
					<>
						<div
							data-workspace-header-chat=""
							className="flex min-w-0 flex-1 items-center gap-2 pe-3"
						>
							{titleCluster}
							{trailingControls}
						</div>
						<div
							data-workspace-header-canvas-tabs=""
							className="flex h-full min-w-0 shrink-0 items-center"
						>
							{dockedCanvasHeaderSlot}
						</div>
					</>
				) : (
					<>
						{titleCluster}
						{trailingControls}
					</>
				)}
			</header>
		);
	},
);
ChatHeader.displayName = "ChatHeader";
