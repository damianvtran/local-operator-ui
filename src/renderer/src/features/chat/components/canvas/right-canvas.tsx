/**
 * Unified Right Canvas host (`redesign-spec.md` §4).
 *
 * Replaces the 5 legacy right-slot panes (`Canvas`, `RunPanel`, `BrowserPane`,
 * `ConsolePane`, `CodeReviewPane`) with ONE interchangeable tabbed workspace:
 * - Renders `<RightCanvasTabStrip>` (36px borderless pills) at top.
 * - Mounts **at most ONE** `<BrowserSurface chromeMode="canvas-integrated" />`
 *   strictly when `activeTab?.kind === "browser"`, so switching to any
 *   non-browser tab cleanly unmounts `BrowserSurface` and calls
 *   `setContentRect(null)` to hide the native `WebContentsView`.
 * - Isolates `useBrowserChrome` subscriptions inside memoized leaves
 *   (`BrowserConversationTabSync`, `RightCanvasTabStrip`, `RightCanvasBrowserBody`)
 *   so browser navigation/spinner frames NEVER re-render `ChatContent`.
 */

import { paneApprovalHeaderLabel } from "@features/browser/components/browser-approvals-tray";
import {
	BrowserSurface,
	type BrowserSurfaceHandoff,
} from "@features/browser/components/browser-surface";
import { useBrowserChrome } from "@features/browser/hooks/use-browser-chrome";
import { readBrowserProjection } from "@features/browser/model/browser-projection-store";
import type { SurfaceScope } from "@features/browser/model/tab-index-model";
import { CodeReviewPane } from "@features/code-review/components/code-review-pane";
import { ConsolePane } from "@features/console/components/console-pane";
import { ProjectDetailScreen } from "@features/projects/components/project-detail";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type RightCanvasTab,
	createProjectCanvasTab,
	createSubagentCanvasTab,
	resolveActiveRightCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import {
	type ConsoleCommandIntent,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import {
	type CSSProperties,
	type FC,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useNavigate } from "react-router-dom";
import type { CanonicalGoalHistoryEntry } from "../../../../../../shared/desktop-session-contract";
import {
	askBrowserCanvasIsCurrent,
	browserTabForHandoff,
} from "../../ask-browser-handoff";
import type { MentionScanHandle } from "../../canonical/use-mentioned-files";
import type { useSessionFiles } from "../../canonical/use-session-files";
import type { UserAttachmentsState } from "../../canonical/use-user-attachments";
import type { DeliveryMode } from "../../composer-send-key";
import { ownsEscapeOutsideComposer } from "../../hooks/use-interrupt-on-escape";
import { pressLandsOnOverlay } from "../../keyboard-scopes";
import type { SlotNotice } from "../../right-slot-notices";
import type { CanvasDocument } from "../../types/canvas";
import type { RunDetails, SubagentRow } from "../run-details/run-detail-model";
import type { GoalFrontend } from "./canvas-current-goal";
import { EmptyState } from "./canvas-empty-state";
import { CanvasProjectsViewer } from "./canvas-projects-viewer";
import { Canvas } from "./index";
import { browserTabsForCanvasSync } from "./right-canvas-strip-model";
import { RightCanvasSubagentBody } from "./right-canvas-subagent-body";
import { RightCanvasSurfaceContext } from "./right-canvas-surface-context";
import {
	RightCanvasTabStrip,
	rightCanvasPanelId,
	rightCanvasTabButtonId,
} from "./right-canvas-tab-strip";
import { SideConversationPane } from "./side-conversation-pane";

const EMPTY_TABS: readonly RightCanvasTab[] = [];
const DOCKED_GROUND_STYLE = {
	"--lo-right-canvas-ground": "var(--lo-canvas)",
} as CSSProperties;
const OVERLAY_GROUND_STYLE = {
	"--lo-right-canvas-ground": "var(--lo-elevated)",
} as CSSProperties;

/**
 * Memoized null-rendering bridge that projects conversation-scoped browser tabs
 * into `canvas-store` (`syncBrowserTabs`) without stealing focus on background
 * agent tab opens and without subscribing `ChatContent` to `useBrowserChrome`.
 */
export const BrowserConversationTabSync: FC<{
	conversationId: string;
	sessionId: string | null;
}> = memo(({ conversationId, sessionId }) => {
	const chrome = useBrowserChrome();

	useEffect(() => {
		if (!chrome.state) return;
		const scoped = browserTabsForCanvasSync(chrome.state.tabs, sessionId);
		useCanvasStore.getState().syncBrowserTabs(
			conversationId,
			scoped.map((tab) => ({
				tabId: tab.tabId,
				title: tab.title,
				url: tab.url,
			})),
			chrome.state.activeTabId,
		);
	}, [chrome.state, conversationId, sessionId]);

	return null;
});
BrowserConversationTabSync.displayName = "BrowserConversationTabSync";

/**
 * Integrated browser surface mounted ONLY while `activeTab.kind === "browser"`.
 * Switching between two browser tabs keeps `<BrowserSurface>` mounted and
 * activates the newly selected tab in main without tearing down `WebContentsView`.
 */
const RightCanvasBrowserBody: FC<{
	activeTab: Extract<RightCanvasTab, { kind: "browser" }>;
	conversationId: string;
	sessionId: string | null;
	glassSurface: boolean;
}> = memo(({ activeTab, conversationId, sessionId, glassSurface }) => {
	const chrome = useBrowserChrome();
	const navigate = useNavigate();

	const scope = useMemo<SurfaceScope>(
		() => (sessionId ? { sessionId } : "all"),
		[sessionId],
	);

	const { id, browserHandoff, browserTabId } = activeTab;
	const hasPendingBrowserHandoff = useCallback(() => {
		// Store changes precede the render that disables the old toolbar and
		// shortcut handlers. They must not act on that render's native tab.
		const selected = resolveActiveRightCanvasTab(
			useCanvasStore.getState().conversations[conversationId],
		);
		return (
			selected?.kind === "browser" && selected.browserHandoff !== undefined
		);
	}, [conversationId]);
	const handedOffTabId = useRef<number | null>(null);
	const presentation = useMemo<BrowserSurfaceHandoff | undefined>(() => {
		if (!browserHandoff || !sessionId || browserTabId === null) return;
		const { proof, reservation, controller, isEligible } = browserHandoff;
		const isCurrent = () => {
			const canvas = useCanvasStore.getState().conversations[conversationId];
			return (
				!controller.signal.aborted &&
				askBrowserCanvasIsCurrent(sessionId) &&
				canvas?.activeTabId === id &&
				canvas.tabs.some(
					(tab) =>
						tab.id === id &&
						tab.kind === "browser" &&
						tab.browserHandoff === browserHandoff,
				) &&
				isEligible()
			);
		};
		return {
			sessionId,
			tabId: browserTabId,
			reservation,
			proof,
			cancel: browserHandoff.cancel,
			signal: controller.signal,
			isCurrent,
			settle: (attached) => {
				const latest = readBrowserProjection().state;
				const presented =
					attached &&
					isCurrent() &&
					latest?.activeTabId === browserTabId &&
					Boolean(
						browserTabForHandoff(latest, sessionId, {
							...proof,
							tabId: browserTabId,
						}),
					);
				if (presented) handedOffTabId.current = browserTabId;
				useCanvasStore
					.getState()
					.settleBrowserHandoff(
						conversationId,
						id,
						browserHandoff,
						presented,
						askBrowserCanvasIsCurrent(sessionId),
					);
				return presented;
			},
		};
	}, [browserHandoff, browserTabId, conversationId, id, sessionId]);

	const mountedPresentation = useRef<BrowserSurfaceHandoff | undefined>(
		undefined,
	);
	useLayoutEffect(() => {
		mountedPresentation.current = presentation;
		return () => {
			mountedPresentation.current = undefined;
			// React may replay setup on the same mounted body. A real unmount must
			// cancel before a remount can send a sample on the next frame.
			queueMicrotask(() => {
				if (mountedPresentation.current !== presentation)
					presentation?.settle(false);
			});
		};
	}, [presentation]);

	useEffect(() => {
		if (!chrome.state || browserTabId === null) return;
		if (browserHandoff) {
			// Don't leave a removed or redirected target queued behind a zero-area
			// or suppressed viewport. This can only cancel, never authorize attach.
			if (
				presentation &&
				!browserTabForHandoff(chrome.state, presentation.sessionId, {
					...browserHandoff.proof,
					tabId: browserTabId,
				})
			)
				presentation.settle(false);
			return;
		}
		// Acknowledgment already selected it. Explicit strip presses still use
		// the ordinary action. A stale effect cannot act on a guarded version
		// of the same id (including BEFORE the new body's layout effect runs).
		if (handedOffTabId.current === browserTabId) return;
		handedOffTabId.current = null;
		const selected = resolveActiveRightCanvasTab(
			useCanvasStore.getState().conversations[conversationId],
		);
		if (
			!useUiPreferencesStore.getState().isRightCanvasOpen ||
			selected?.id !== id ||
			selected.kind !== "browser" ||
			selected.browserHandoff
		)
			return;
		if (!Number.isSafeInteger(browserTabId) || browserTabId <= 0) return;
		if (chrome.state.activeTabId === browserTabId) return;
		const exists = chrome.state.tabs.some((tab) => tab.tabId === browserTabId);
		if (!exists) return;
		void chrome.activateTab(browserTabId, true);
	}, [chrome, id, browserHandoff, browserTabId, conversationId, presentation]);

	const handleShowAllTabs = useCallback(() => {
		navigate("/browser");
	}, [navigate]);

	if (browserHandoff && !presentation) {
		return (
			<output className="block p-3 text-body-sm text-ink-muted">
				{t("ui.browser.errors.browser_unavailable")}
			</output>
		);
	}
	return (
		<BrowserSurface
			tabScope={scope}
			requestScope={scope}
			hostSessionId={sessionId}
			surfaceTag="browser-canvas-surface"
			dockSurfaceTag="browser-canvas-dock"
			approvalHeaderLabel={
				sessionId !== null ? paneApprovalHeaderLabel : undefined
			}
			chromeMode="canvas-integrated"
			handoff={presentation}
			hasPendingBrowserHandoff={hasPendingBrowserHandoff}
			glassSurface={glassSurface}
			surfaceGround={glassSurface ? "canvas" : "elevated"}
			onShowAllTabs={handleShowAllTabs}
		/>
	);
});
RightCanvasBrowserBody.displayName = "RightCanvasBrowserBody";

export type RightCanvasProps = {
	conversationId: string;
	sessionId?: string;
	/** Session id passed to `ConsolePane` (`null` while a draft owns the pending console). */
	consoleSessionId?: string | null;
	agentId?: string;
	currentWorkingDirectory?: string;
	draft?: { cwd?: string } | null;
	consoleOwner: string;
	ground?: "glass" | "solid";
	paneWidth: number;
	/** Matches the parent chat column's compact layout threshold so side conversations keep identical typography and formatting. */
	isSmallView?: boolean;
	// Documents / Files / Variables / Goals
	documents: CanvasDocument[];
	fileCount?: number | null;
	filesSourceReady: boolean;
	fileIndex: ReturnType<typeof useSessionFiles>;
	attachments: UserAttachmentsState;
	scan: MentionScanHandle | null;
	turnTerminal?: number;
	goalHistory: CanonicalGoalHistoryEntry[];
	goalHistoryTruncated: boolean;
	goalCapable: boolean;
	goalFrontend?: GoalFrontend | null;
	onCloseDocument: (documentId: string) => void;
	// Console
	allowCommandSubmit?: (intent: ConsoleCommandIntent) => boolean;
	// Code review
	sessionLive: boolean;
	codeNeedsAttention: boolean;
	codeReviewNotice?: SlotNotice | null;
	// Projects
	projectsCapable: boolean;
	// Subagent reader
	runDetails: RunDetails | null;
	pulses: Readonly<Record<string, number>>;
	childrenOpenable: boolean;
	messagingEnabled: boolean;
	busyDefault: DeliveryMode;
	olderTransportDown: boolean;
	// Collapse canvas (preserves open tabs)
	onCloseCanvas: () => void;
	/**
	 * False when the docked Right Canvas renders its tab strip inside the outer
	 * `[data-workspace-header]` top bar above `.workspace-frame` (Antigravity split
	 * header pattern); true in narrow overlay mode where tabs sit inside the sheet.
	 */
	showTabStrip?: boolean;
};

export const RightCanvas: FC<RightCanvasProps> = memo(
	({
		conversationId,
		sessionId,
		consoleSessionId,
		agentId,
		currentWorkingDirectory,
		draft = null,
		consoleOwner,
		ground = "glass",
		paneWidth,
		isSmallView = false,
		documents,
		fileCount,
		filesSourceReady,
		fileIndex,
		attachments,
		scan,
		turnTerminal,
		goalHistory,
		goalHistoryTruncated,
		goalCapable,
		goalFrontend,
		onCloseDocument,
		allowCommandSubmit,
		sessionLive,
		codeNeedsAttention,
		codeReviewNotice = null,
		projectsCapable,
		runDetails,
		pulses,
		childrenOpenable,
		messagingEnabled,
		busyDefault,
		olderTransportDown,
		onCloseCanvas,
		showTabStrip = true,
	}) => {
		useI18nLocale();

		const tabs = useCanvasStore(
			(s) => s.conversations[conversationId]?.tabs ?? EMPTY_TABS,
		);
		const activeTabId = useCanvasStore(
			(s) => s.conversations[conversationId]?.activeTabId ?? null,
		);
		const openCanvasTab = useCanvasStore((s) => s.openCanvasTab);
		const activateCanvasTab = useCanvasStore((s) => s.activateCanvasTab);
		const closeCanvasTab = useCanvasStore((s) => s.closeCanvasTab);

		const activeTab = useMemo(
			() => resolveActiveRightCanvasTab({ tabs, activeTabId }),
			[tabs, activeTabId],
		);

		const subagentRowsById = useMemo(() => {
			const map = new Map<string, SubagentRow>();
			if (!runDetails) return map;
			for (const row of runDetails.lineage) {
				map.set(row.id, row);
			}
			for (const row of runDetails.subagents) {
				if (!map.has(row.id)) map.set(row.id, row);
			}
			return map;
		}, [runDetails]);

		const handleChangeActiveDocument = useCallback(
			(documentId: string) => {
				if (!documentId) return;
				activateCanvasTab(conversationId, `doc:${documentId}`);
			},
			[activateCanvasTab, conversationId],
		);

		const handleOpenProjectTab = useCallback(
			(projectId: string, title: string) => {
				openCanvasTab(conversationId, createProjectCanvasTab(projectId, title));
			},
			[openCanvasTab, conversationId],
		);

		const handleOpenSubagentTab = useCallback(
			(childId: string, title?: string) => {
				openCanvasTab(conversationId, createSubagentCanvasTab(childId, title));
			},
			[openCanvasTab, conversationId],
		);

		const handleBackToProjects = useCallback(() => {
			openCanvasTab(conversationId, createProjectCanvasTab(null));
		}, [openCanvasTab, conversationId]);
		const projectBackLabel = t("ui.canvas.projects.back");
		const projectEmbeddedConfig = useMemo(
			() => ({
				onBack: handleBackToProjects,
				backLabel: projectBackLabel,
				focusOnMount: false,
			}),
			[handleBackToProjects, projectBackLabel],
		);
		const activeProjectId =
			activeTab?.kind === "project" ? activeTab.projectId : null;
		const [projectDetailNowMs, setProjectDetailNowMs] = useState(() =>
			Date.now(),
		);
		useEffect(() => {
			if (!activeProjectId) return;
			setProjectDetailNowMs(Date.now());
			const timer = setInterval(
				() => setProjectDetailNowMs(Date.now()),
				60_000,
			);
			return () => clearInterval(timer);
		}, [activeProjectId]);

		const activeSubagentTabId =
			activeTab?.kind === "subagent" ? activeTab.id : null;
		const handleCloseActiveSubagentTab = useCallback(() => {
			if (!activeSubagentTabId) return;
			closeCanvasTab(conversationId, activeSubagentTabId);
		}, [activeSubagentTabId, closeCanvasTab, conversationId]);
		const isOverlay = showTabStrip;
		const glassSurface = ground === "glass" && !isOverlay;
		const surfaceContextValue = useMemo(
			() => ({
				inRightCanvas: true,
				glassSurface,
				isOverlay,
			}),
			[glassSurface, isOverlay],
		);

		// Unclaimed Escape closes the Right Canvas for non-console tabs whose inner
		// content does not already own Escape (console terminal Escape belongs to
		// the shell; code review & embedded Canvas handle their own Escape).
		// Registered on `document` with `stopPropagation` so it sits above
		// `useInterruptOnEscape` on `window` (rung 3 of the Escape ladder).
		useEffect(() => {
			if (
				!activeTab ||
				activeTab.kind === "console" ||
				activeTab.kind === "code-review" ||
				activeTab.kind === "document" ||
				activeTab.kind === "files" ||
				activeTab.kind === "variables" ||
				activeTab.kind === "goals"
			) {
				return;
			}
			const onKeyDown = (event: KeyboardEvent) => {
				if (event.key !== "Escape") return;
				if (event.defaultPrevented || event.isComposing) return;
				if (pressLandsOnOverlay(event.target)) return;
				if (ownsEscapeOutsideComposer(event.target)) return;
				event.preventDefault();
				event.stopPropagation();
				onCloseCanvas();
			};
			document.addEventListener("keydown", onKeyDown);
			return () => document.removeEventListener("keydown", onKeyDown);
		}, [activeTab, onCloseCanvas]);

		const activePanelId = activeTab
			? rightCanvasPanelId(activeTab.id)
			: undefined;
		const activeTabButtonId = activeTab
			? rightCanvasTabButtonId(activeTab.id)
			: undefined;

		return (
			<RightCanvasSurfaceContext.Provider value={surfaceContextValue}>
				<section
					aria-label={t("ui.canvas.shell.canvas")}
					data-right-canvas=""
					data-canvas-mode={isOverlay ? "overlay" : "docked"}
					data-active-tab-kind={activeTab?.kind ?? "none"}
					data-glass-region={glassSurface ? "pane" : undefined}
					data-glass-plane={glassSurface ? "clear" : undefined}
					style={isOverlay ? OVERLAY_GROUND_STYLE : DOCKED_GROUND_STYLE}
					className={cn(
						"flex h-full min-h-0 flex-col",
						isOverlay ? "bg-elevated" : "bg-canvas",
					)}
				>
					{showTabStrip && (
						<RightCanvasTabStrip
							surface="overlay"
							conversationId={conversationId}
							sessionId={sessionId ?? null}
							consoleOwner={consoleOwner}
							tabs={tabs}
							activeTabId={activeTab?.id ?? null}
							projectsCapable={projectsCapable}
							codeNeedsAttention={codeNeedsAttention}
							subagentRowsById={subagentRowsById}
							onCloseCanvas={onCloseCanvas}
						/>
					)}

					<div
						role="tabpanel"
						id={activePanelId}
						aria-labelledby={activeTabButtonId}
						data-right-canvas-body={activeTab?.kind ?? "empty"}
						className="flex min-h-0 flex-1 flex-col overflow-hidden"
					>
						{activeTab?.kind === "browser" && (
							<RightCanvasBrowserBody
								activeTab={activeTab}
								conversationId={conversationId}
								sessionId={sessionId ?? null}
								glassSurface={glassSurface}
							/>
						)}

						{(activeTab?.kind === "document" ||
							activeTab?.kind === "files" ||
							activeTab?.kind === "variables" ||
							activeTab?.kind === "goals") && (
							<Canvas
								embedded={true}
								glassSurface={glassSurface}
								embeddedView={
									activeTab.kind === "document" ? "documents" : activeTab.kind
								}
								activeDocumentId={
									activeTab.kind === "document" ? activeTab.documentId : null
								}
								initialDocuments={documents}
								onChangeActiveDocument={handleChangeActiveDocument}
								onClose={onCloseCanvas}
								onCloseDocument={onCloseDocument}
								conversationId={conversationId}
								sessionId={sessionId}
								filesSourceReady={filesSourceReady}
								turnTerminal={turnTerminal}
								agentId={agentId}
								currentWorkingDirectory={currentWorkingDirectory}
								fileCount={fileCount}
								fileIndex={fileIndex}
								attachments={attachments}
								scan={scan}
								goalHistory={goalHistory}
								goalHistoryTruncated={goalHistoryTruncated}
								goalCapable={goalCapable}
								goalFrontend={goalFrontend}
								onOpenProjectTab={handleOpenProjectTab}
							/>
						)}

						{activeTab?.kind === "console" && (
							<ConsolePane
								embedded={true}
								glassSurface={glassSurface}
								surfaceGround={isOverlay ? "elevated" : "canvas"}
								sessionId={
									consoleSessionId !== undefined
										? consoleSessionId
										: (sessionId ?? null)
								}
								draft={draft}
								onClose={onCloseCanvas}
								allowCommandSubmit={allowCommandSubmit}
							/>
						)}

						{activeTab?.kind === "code-review" &&
							(codeReviewNotice !== null ? (
								<div
									data-slot-pane-notice={codeReviewNotice.kind}
									data-glass-plane={glassSurface ? "clear" : undefined}
									className="flex min-h-0 flex-1 flex-col bg-transparent"
								>
									<EmptyState
										title={codeReviewNotice.title}
										description={codeReviewNotice.detail ?? ""}
									/>
								</div>
							) : sessionId ? (
								<CodeReviewPane
									embedded={true}
									glassSurface={glassSurface}
									sessionId={sessionId}
									sessionLive={sessionLive}
									onClose={onCloseCanvas}
								/>
							) : (
								<EmptyState
									title={t("ui.canvas.right_strip.tab.code_review")}
									description={t(
										"ui.canvas.shell.start_a_conversation_with_an_agent_to_see_the_files_and_variables_it_is",
									)}
								/>
							))}

						{activeTab?.kind === "project" &&
							(activeTab.projectId !== null ? (
								<div
									data-canvas-project-detail=""
									className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-3 py-4 [scrollbar-gutter:stable]"
								>
									<ProjectDetailScreen
										key={activeTab.projectId}
										projectKey={activeTab.projectId}
										nowMs={projectDetailNowMs}
										embedded={projectEmbeddedConfig}
									/>
								</div>
							) : (
								<CanvasProjectsViewer
									key={sessionId ?? "draft"}
									sessionId={sessionId}
									conversationId={conversationId}
									onOpenProjectTab={handleOpenProjectTab}
								/>
							))}

						{activeTab?.kind === "side" && sessionId && (
							<SideConversationPane
								key={activeTab.id}
								tab={activeTab}
								rootId={sessionId}
								isSmallView={isSmallView}
							/>
						)}
						{activeTab?.kind === "subagent" && (
							<RightCanvasSubagentBody
								key={activeTab.childId}
								childId={activeTab.childId}
								conversationId={conversationId}
								details={runDetails}
								sessionId={sessionId ?? null}
								pulses={pulses}
								childrenOpenable={childrenOpenable}
								messagingEnabled={messagingEnabled}
								busyDefault={busyDefault}
								olderTransportDown={olderTransportDown}
								paneWidth={paneWidth}
								glassSurface={glassSurface}
								onOpenChild={handleOpenSubagentTab}
								onCloseTab={handleCloseActiveSubagentTab}
							/>
						)}

						{!activeTab && (
							<EmptyState
								title={t("ui.canvas.right_strip.empty_title")}
								description={t("ui.canvas.right_strip.empty_detail")}
							/>
						)}
					</div>
				</section>
			</RightCanvasSurfaceContext.Provider>
		);
	},
);
RightCanvas.displayName = "RightCanvas";
