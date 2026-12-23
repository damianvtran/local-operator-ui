/**
 * Unified Right Canvas tab strip (`redesign-spec.md` §4.3).
 *
 * Replaces the separate legacy `<CanvasTabs>`, browser pane tab strip, and
 * 40px outer pane headers with a single 36px borderless pill tab strip:
 * - Zero vertical 1px dividers between tabs.
 * - Hover/active overlay `×` close button paired with CSS `mask-image` label
 *   fade so tab widths never jitter on hover.
 * - Pointer-close width lock (`captureTabWidthLock`): snapshots rendered tab
 *   widths on `pointerdown` of `×` and holds them until `pointerleave` on the
 *   strip so rapid repeated closes keep `×` stationary under the cursor.
 * - Browser chrome (`useBrowserChrome`) is subscribed INSIDE this memoized
 *   strip (never in `ChatContent`), isolating navigation/spinner re-renders
 *   from the conversation transcript.
 */

import { physicalScrollEdges } from "@features/browser/components/browser-tab-direction";
import {
	TabMark,
	browserTabIdentity,
} from "@features/browser/components/browser-tab-strip";
import {
	type BrowserTabView,
	useBrowserChrome,
} from "@features/browser/hooks/use-browser-chrome";
import { readBrowserProjection } from "@features/browser/model/browser-projection-store";
import { buildTabActionsMenuItems } from "@features/browser/model/tab-actions-menu-model";
import {
	closeFailedIntent,
	tabsInScope,
} from "@features/browser/model/tab-index-model";
import {
	useConsoleBlipPulse,
	useConsoleResultPress,
} from "@features/console/hooks/use-console-attention";
import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { SpinningLoader } from "@shared/components/common/spinning-loader";
import {
	Button,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	Tooltip,
} from "@shared/components/ui";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@shared/components/ui/context-menu";
import { isolateLtr, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	CODE_REVIEW_CANVAS_TAB,
	CONSOLE_CANVAS_TAB,
	FILES_CANVAS_TAB,
	GOALS_CANVAS_TAB,
	type RightCanvasTab,
	VARIABLES_CANVAS_TAB,
	createBrowserCanvasTab,
	createProjectCanvasTab,
	useCanvasStore,
} from "@shared/store/canvas-store";
import {
	type ConsoleUnseenMark,
	useUiPreferencesStore,
} from "@shared/store/ui-preferences-store";
import {
	Bot,
	Braces,
	FileText,
	FolderKanban,
	FolderOpen,
	GitPullRequest,
	Globe,
	MessagesSquare,
	PanelRightClose,
	Plus,
	Target,
	Terminal,
	X,
} from "lucide-react";
import {
	type FC,
	type KeyboardEvent,
	type MouseEvent,
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { DRAFT_CONSOLE_OWNER } from "../../../../../../shared/console-owner";
import type { ChildStatus, SubagentRow } from "../run-details/run-detail-model";
import { CHILD_ICON, CHILD_INK } from "../run-details/run-detail-row-parts";
import {
	browserTabIdsFromCanvasTabs,
	captureTabWidthLock,
} from "./right-canvas-strip-model";
import { SideConversationMenu } from "./side-conversation-menu";

export { browserTabIdsFromCanvasTabs, captureTabWidthLock };

const EMPTY_CONSOLE_UNSEEN_MARKS: readonly ConsoleUnseenMark[] = [];

/** Resolve display label for one RightCanvasTab, falling back to localized kind names. */
export function rightCanvasTabLabel(
	tab: RightCanvasTab,
	liveBrowserTab?: BrowserTabView | null,
	liveSubagent?: SubagentRow | null,
): string {
	switch (tab.kind) {
		case "document":
			return tab.title;
		case "files":
			return t("ui.canvas.right_strip.tab.files");
		case "browser": {
			const title = liveBrowserTab?.title?.trim() || tab.title?.trim();
			if (title) return title;
			const url = liveBrowserTab?.url?.trim();
			if (url && url !== "about:blank") return url;
			return t("ui.canvas.right_strip.tab.browser");
		}
		case "console":
			return t("ui.canvas.right_strip.tab.console");
		case "code-review":
			return t("ui.canvas.right_strip.tab.code_review");
		case "project":
			return tab.title?.trim() || t("ui.canvas.right_strip.tab.projects");
		case "side":
			return (
				tab.title?.trim() ||
				(tab.sessionId === null
					? t("ui.canvas.side.new")
					: t("ui.canvas.side.title"))
			);
		case "subagent":
			return (
				liveSubagent?.label?.trim() ||
				tab.title?.trim() ||
				t("ui.canvas.right_strip.tab.subagent")
			);
		case "variables":
			return t("ui.canvas.right_strip.tab.variables");
		case "goals":
			return t("ui.canvas.right_strip.tab.goals");
	}
}

/** DOM id for one Right Canvas tab button, paired with `rightCanvasPanelId`. */
export function rightCanvasTabButtonId(tabId: string): string {
	// i18n: ignore opaque DOM tab button id, never rendered copy
	return `right-canvas-tab-${tabId}`;
}

/** DOM id for the active Right Canvas tabpanel. */
export function rightCanvasPanelId(tabId: string): string {
	// i18n: ignore opaque DOM tabpanel id, never rendered copy
	return `right-canvas-panel-${tabId}`;
}

export type RightCanvasTabStripSurface = "header" | "overlay";

export type RightCanvasTabStripProps = {
	conversationId: string;
	sessionId?: string | null;
	consoleOwner?: string | null;
	tabs: readonly RightCanvasTab[];
	activeTabId: string | null;
	/**
	 * `"header"` renders floating pills inside `[data-workspace-header]` above the
	 * docked Right Canvas (outer `surface` ground / shell glass, with a flexible
	 * window-drag spacer between `+` and `[PanelRightClose]`). `"overlay"` renders
	 * floating pills at the top of the solid `bg-elevated` narrow overlay sheet.
	 */
	surface?: RightCanvasTabStripSurface;
	projectsCapable?: boolean;
	codeNeedsAttention?: boolean;
	subagentRowsById?: ReadonlyMap<string, SubagentRow>;
	onCloseCanvas: () => void;
};

const SubagentCompactIcon: FC<{ status: ChildStatus }> = ({ status }) => {
	const Icon = status === "running" ? SpinningLoader : CHILD_ICON[status];
	return (
		<Icon
			aria-hidden="true"
			className={cn("size-3.5 shrink-0", CHILD_INK[status])}
		/>
	);
};

export const RightCanvasTabStrip: FC<RightCanvasTabStripProps> = memo(
	({
		conversationId,
		sessionId = null,
		consoleOwner = null,
		tabs,
		activeTabId,
		surface = "overlay",
		projectsCapable = false,
		codeNeedsAttention = false,
		subagentRowsById,
		onCloseCanvas,
	}) => {
		useI18nLocale();
		const isHeaderSurface = surface === "header";
		const chrome = useBrowserChrome();

		const activateCanvasTab = useCanvasStore((s) => s.activateCanvasTab);
		const closeCanvasTab = useCanvasStore((s) => s.closeCanvasTab);
		const closeOtherCanvasTabs = useCanvasStore((s) => s.closeOtherCanvasTabs);
		const closeCanvasTabsToRight = useCanvasStore(
			(s) => s.closeCanvasTabsToRight,
		);
		const openCanvasTab = useCanvasStore((s) => s.openCanvasTab);
		const requestConsoleOpen = useUiPreferencesStore(
			(s) => s.requestConsoleOpen,
		);

		const effectiveConsoleOwner =
			consoleOwner ?? sessionId ?? DRAFT_CONSOLE_OWNER;
		const consoleLiveSurface = useUiPreferencesStore(
			(s) => s.consoleLiveSurface,
		);
		const consoleLiveCount =
			consoleLiveSurface !== null &&
			consoleLiveSurface.sessionId === effectiveConsoleOwner
				? consoleLiveSurface.count
				: 0;
		const consoleUnseenKey = useUiPreferencesStore((s) => {
			let key = "";
			for (const mark of s.consoleUnseen) {
				if (mark.sessionId === effectiveConsoleOwner) {
					key += `${mark.surface}:${mark.at}|`;
				}
			}
			return key;
		});
		const consoleUnseenMarks = useMemo(() => {
			if (!consoleUnseenKey) return EMPTY_CONSOLE_UNSEEN_MARKS;
			return useUiPreferencesStore
				.getState()
				.consoleUnseen.filter(
					(mark) => mark.sessionId === effectiveConsoleOwner,
				);
		}, [consoleUnseenKey, effectiveConsoleOwner]);
		const consoleUnseenPulsing = useConsoleBlipPulse(consoleUnseenMarks);
		const hasConsoleUnseen = consoleUnseenMarks.length > 0;
		const resultPress = useConsoleResultPress(
			effectiveConsoleOwner,
			hasConsoleUnseen,
		);

		const liveBrowserTabsById = useMemo(() => {
			const map = new Map<number, BrowserTabView>();
			for (const browserTab of chrome.state?.tabs ?? []) {
				map.set(browserTab.tabId, browserTab);
			}
			return map;
		}, [chrome.state?.tabs]);

		const waitingByBrowserTabId = useMemo(() => {
			const map = new Map<number, number>();
			for (const wait of chrome.state?.waitingOnUser ?? []) {
				map.set(wait.tabId, (map.get(wait.tabId) ?? 0) + 1);
			}
			return map;
		}, [chrome.state?.waitingOnUser]);

		const scopedBrowserTabs = useMemo(() => {
			if (!sessionId || !chrome.state) return [];
			return tabsInScope(chrome.state.tabs, { sessionId });
		}, [chrome.state, sessionId]);

		const tablistRef = useRef<HTMLDivElement>(null);
		const tabWrapperRefs = useRef<Map<string, HTMLDivElement>>(new Map());
		const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

		// Strictly ephemeral UI state (never persisted to localStorage).
		const [overflowStart, setOverflowStart] = useState(false);
		const [overflowEnd, setOverflowEnd] = useState(false);
		const [lockedWidths, setLockedWidths] = useState<Record<
			string,
			number
		> | null>(null);

		const updateOverflow = useCallback(() => {
			const el = tablistRef.current;
			if (!el) return;
			const direction =
				typeof getComputedStyle === "function" &&
				getComputedStyle(el).direction === "rtl"
					? "rtl"
					: "ltr";
			const edges = physicalScrollEdges(
				el.scrollLeft,
				el.clientWidth,
				el.scrollWidth,
				direction,
			);
			const nextStart = direction === "rtl" ? edges.right : edges.left;
			const nextEnd = direction === "rtl" ? edges.left : edges.right;
			setOverflowStart((prev) => (prev === nextStart ? prev : nextStart));
			setOverflowEnd((prev) => (prev === nextEnd ? prev : nextEnd));
		}, []);

		useEffect(() => {
			const el = tablistRef.current;
			if (!el) return;
			updateOverflow();
			el.addEventListener("scroll", updateOverflow, { passive: true });
			const observer =
				typeof ResizeObserver !== "undefined"
					? new ResizeObserver(updateOverflow)
					: null;
			observer?.observe(el);
			return () => {
				el.removeEventListener("scroll", updateOverflow);
				observer?.disconnect();
			};
		}, [updateOverflow]);

		useEffect(() => {
			if (tabs.length >= 0) {
				updateOverflow();
			}
		}, [tabs, updateOverflow]);

		// Vertical wheel scrolls the horizontal tab strip smoothly.
		// Invert deltaY in RTL so downward wheel moves forward along the strip in both directions.
		useEffect(() => {
			const el = tablistRef.current;
			if (!el) return;
			const onWheel = (event: WheelEvent) => {
				if (el.scrollWidth <= el.clientWidth) return;
				if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
				event.preventDefault();
				const sign =
					typeof getComputedStyle === "function" &&
					getComputedStyle(el).direction === "rtl"
						? -1
						: 1;
				el.scrollLeft += event.deltaY * sign;
			};
			el.addEventListener("wheel", onWheel, { passive: false });
			return () => el.removeEventListener("wheel", onWheel);
		}, []);

		// Auto-scroll active tab into view when selection changes.
		useEffect(() => {
			if (!activeTabId) return;
			const wrapper = tabWrapperRefs.current.get(activeTabId);
			wrapper?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
		}, [activeTabId]);

		// Release pointer-close width lock if all tabs close.
		useEffect(() => {
			if (tabs.length === 0 && lockedWidths !== null) {
				setLockedWidths(null);
			}
		}, [tabs.length, lockedWidths]);

		const handleSelectTab = useCallback(
			(tab: RightCanvasTab, unread = hasConsoleUnseen) => {
				activateCanvasTab(conversationId, tab.id);
				// Selecting an existing tab normally just restores its lens. Only a
				// marked Console tab is also a request to navigate to a result.
				if (tab.kind === "console" && unread)
					requestConsoleOpen(effectiveConsoleOwner, true);
				if (
					tab.kind === "browser" &&
					!tab.browserHandoff &&
					tab.browserTabId !== null
				) {
					const numericId = Number(tab.browserTabId);
					if (Number.isSafeInteger(numericId) && numericId > 0) {
						void chrome.activateTab(numericId, true);
					}
				}
			},
			[
				activateCanvasTab,
				conversationId,
				chrome,
				hasConsoleUnseen,
				requestConsoleOpen,
				effectiveConsoleOwner,
			],
		);

		const closeBrowserTabIds = useCallback(
			(browserTabIds: number[]) => {
				if (browserTabIds.length === 0) return;
				if (browserTabIds.length === 1) {
					void chrome.closeTab(browserTabIds[0]);
				} else {
					void chrome.closeTabs({ mode: "ids", tabIds: browserTabIds });
				}
			},
			[chrome],
		);

		const handleCloseTab = useCallback(
			(tab: RightCanvasTab, restoreFocus = false) => {
				const rows =
					useCanvasStore.getState().conversations[conversationId]?.tabs;
				if (!rows) return;
				const idx = rows.findIndex((row) => row.id === tab.id);
				const current = rows[idx];
				if (!current) return;
				if (current.kind === "browser" && current.browserHandoff) {
					// This dismisses a pending reveal, not the native tab. Do not
					// run the ordinary adjacency/focus behavior after cancellation.
					closeCanvasTab(conversationId, current.id);
					return;
				}
				// A stale guarded button does not get to close a native tab by id.
				if (tab.kind === "browser" && tab.browserHandoff) return;
				const nextFocusTab = restoreFocus
					? (rows[idx + 1] ?? rows[idx - 1])
					: null;

				closeCanvasTab(conversationId, current.id);
				closeBrowserTabIds(browserTabIdsFromCanvasTabs([current]));

				if (nextFocusTab) {
					queueMicrotask(() => {
						tabButtonRefs.current.get(nextFocusTab.id)?.focus();
					});
				}
			},
			[closeCanvasTab, conversationId, closeBrowserTabIds],
		);

		const handleCloseOthers = useCallback(
			(keepTab: RightCanvasTab) => {
				// A native menu can outlive this render. Match the store's current
				// rows before it prunes them, so a newly guarded row is UI-only.
				const current = useCanvasStore.getState().conversations[conversationId];
				if (!current?.tabs.some((row) => row.id === keepTab.id)) return;
				const removed = current.tabs.filter((row) => row.id !== keepTab.id);
				closeOtherCanvasTabs(conversationId, keepTab.id);
				closeBrowserTabIds(browserTabIdsFromCanvasTabs(removed));
			},
			[closeOtherCanvasTabs, conversationId, closeBrowserTabIds],
		);

		const handleCloseToRight = useCallback(
			(anchorTab: RightCanvasTab) => {
				const current = useCanvasStore.getState().conversations[conversationId];
				if (!current) return;
				const anchorIdx = current.tabs.findIndex(
					(row) => row.id === anchorTab.id,
				);
				if (anchorIdx === -1 || anchorIdx >= current.tabs.length - 1) return;
				const removed = current.tabs.slice(anchorIdx + 1);
				closeCanvasTabsToRight(conversationId, anchorTab.id);
				closeBrowserTabIds(browserTabIdsFromCanvasTabs(removed));
			},
			[closeCanvasTabsToRight, conversationId, closeBrowserTabIds],
		);

		const closeScopedBrowserRows = useCallback(
			(rows: readonly RightCanvasTab[], scopedIds: ReadonlySet<number>) => {
				const targets = rows.filter(
					(row) =>
						row.kind === "browser" &&
						row.browserTabId !== null &&
						scopedIds.has(row.browserTabId),
				);
				// Failed/group closes normally reconcile through the native projection.
				// A guarded row can only lose its transient Canvas selection.
				const ids = browserTabIdsFromCanvasTabs(targets);
				for (const row of targets) {
					if (row.kind === "browser" && row.browserHandoff)
						closeCanvasTab(conversationId, row.id);
				}
				closeBrowserTabIds(ids);
			},
			[closeCanvasTab, closeBrowserTabIds, conversationId],
		);

		const handleClosePointerDown = useCallback(() => {
			if (lockedWidths !== null) return;
			const captured = captureTabWidthLock(tabWrapperRefs.current);
			if (Object.keys(captured).length > 0) {
				setLockedWidths(captured);
			}
		}, [lockedWidths]);

		const handleStripPointerLeave = useCallback(() => {
			if (lockedWidths !== null) {
				setLockedWidths(null);
			}
		}, [lockedWidths]);

		const handleTabKeyDown = useCallback(
			(event: KeyboardEvent<HTMLButtonElement>, index: number) => {
				const el = tablistRef.current;
				const isRtl =
					el !== null &&
					typeof getComputedStyle === "function" &&
					getComputedStyle(el).direction === "rtl";
				const prevKey = isRtl ? "ArrowRight" : "ArrowLeft";
				const nextKey = isRtl ? "ArrowLeft" : "ArrowRight";

				let targetIndex: number | null = null;
				if (event.key === prevKey) {
					targetIndex = (index - 1 + tabs.length) % tabs.length;
				} else if (event.key === nextKey) {
					targetIndex = (index + 1) % tabs.length;
				} else if (event.key === "Home") {
					targetIndex = 0;
				} else if (event.key === "End") {
					targetIndex = tabs.length - 1;
				} else if (event.key === "Delete" || event.key === "Backspace") {
					event.preventDefault();
					const tab = tabs[index];
					if (tab) handleCloseTab(tab, true);
					return;
				}

				if (targetIndex === null) return;
				event.preventDefault();
				const nextTab = tabs[targetIndex];
				if (!nextTab) return;
				handleSelectTab(nextTab);
				tabButtonRefs.current.get(nextTab.id)?.focus();
			},
			[tabs, handleSelectTab, handleCloseTab],
		);

		/**
		 * Native OS context menu for live browser tabs so the menu paints cleanly
		 * above `WebContentsView` without pausing or hiding the live page.
		 */
		const handleBrowserTabContextMenu = useCallback(
			async (
				event: MouseEvent<HTMLElement>,
				tab: Extract<RightCanvasTab, { kind: "browser" }>,
				browserTab: BrowserTabView,
				tabIndex: number,
			) => {
				event.preventDefault();
				const label = isolateLtr(rightCanvasTabLabel(tab, browserTab, null));
				const otherCount = tabs.length > 1 ? tabs.length - 1 : null;
				const rightCount =
					tabIndex < tabs.length - 1 ? tabs.length - 1 - tabIndex : null;
				const failedIntent = closeFailedIntent(scopedBrowserTabs);
				const items = buildTabActionsMenuItems({
					tab: browserTab,
					label,
					canMoveLeft: false,
					canMoveRight: false,
					canReorder: false,
					canTabAction: true,
					closeOthers: otherCount,
					closeRight: rightCount,
					closeFailed:
						failedIntent && failedIntent.tabIds.length > 0
							? failedIntent.tabIds.length
							: null,
					conversationCount: scopedBrowserTabs.length,
				});
				const selection = await chrome.showTabActionsMenu({
					tabId: browserTab.tabId,
					anchor: {
						x: Math.round(event.clientX),
						y: Math.round(event.clientY),
					},
					items,
				});
				if (!selection) return;
				const rows =
					useCanvasStore.getState().conversations[conversationId]?.tabs;
				const current = rows?.find((row) => row.id === tab.id);
				if (
					!rows ||
					current?.kind !== "browser" ||
					current.browserTabId !== browserTab.tabId
				)
					return;
				switch (selection) {
					case "watch":
						if (!current.browserHandoff) handleSelectTab(current);
						return;
					case "revoke-hand-over":
						if (!current.browserHandoff)
							void chrome.revokeHandOver(browserTab.tabId);
						return;
					case "mute":
					case "unmute":
					case "duplicate":
					case "reload":
						if (!current.browserHandoff)
							void chrome.actOnTab(browserTab.tabId, selection);
						return;
					case "close":
						handleCloseTab(tab);
						return;
					case "close-others":
						handleCloseOthers(tab);
						return;
					case "close-right":
						handleCloseToRight(tab);
						return;
					case "close-failed": {
						if (!failedIntent || !sessionId) return;
						const scoped = tabsInScope(
							readBrowserProjection().state?.tabs ?? [],
							{ sessionId },
						);
						const stillFailed = closeFailedIntent(scoped)?.tabIds ?? [];
						closeScopedBrowserRows(
							rows,
							new Set(
								stillFailed.filter((id) => failedIntent.tabIds.includes(id)),
							),
						);
						return;
					}
					case "close-conversation": {
						if (!browserTab.sessionId || browserTab.sessionId !== sessionId)
							return;
						if (
							!rows.some((row) => row.kind === "browser" && row.browserHandoff)
						) {
							void chrome.closeTabs({ mode: "conversation", sessionId });
							return;
						}
						// The native group intent has no exclusion list. Only name the
						// current Canvas rows when there is a guarded target to exclude.
						const scoped = tabsInScope(
							readBrowserProjection().state?.tabs ?? [],
							{ sessionId },
						);
						closeScopedBrowserRows(
							rows,
							new Set(scoped.map((row) => row.tabId)),
						);
						return;
					}
					case "copy-url":
						if (browserTab.url) {
							void navigator.clipboard?.writeText?.(browserTab.url);
						}
						return;
				}
			},
			[
				tabs.length,
				scopedBrowserTabs,
				chrome,
				conversationId,
				sessionId,
				handleSelectTab,
				handleCloseTab,
				handleCloseOthers,
				handleCloseToRight,
				closeScopedBrowserRows,
			],
		);

		const handleOpenNewBrowserTab = useCallback(() => {
			if (chrome.available && chrome.state) {
				openCanvasTab(conversationId, createBrowserCanvasTab(null));
				void chrome.newTab(sessionId);
				return;
			}
			openCanvasTab(conversationId, createBrowserCanvasTab(null));
		}, [chrome, conversationId, openCanvasTab, sessionId]);

		const handleOpenConsoleTab = useCallback(() => {
			openCanvasTab(conversationId, CONSOLE_CANVAS_TAB);
			requestConsoleOpen(effectiveConsoleOwner);
		}, [
			conversationId,
			openCanvasTab,
			requestConsoleOpen,
			effectiveConsoleOwner,
		]);

		const renderTabIcon = (
			tab: RightCanvasTab,
			liveBrowserTab: BrowserTabView | null,
			liveSubagent: SubagentRow | null,
			waitingCount: number,
		) => {
			switch (tab.kind) {
				case "document":
					return (
						<FileText
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
					);
				case "files":
					return (
						<FolderOpen
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
					);
				case "browser":
					if (liveBrowserTab) {
						return (
							<span className="inline-flex shrink-0 items-center">
								<TabMark
									tab={liveBrowserTab}
									showOwnership={true}
									waitingOrdinal={waitingCount > 0 ? 1 : undefined}
								/>
							</span>
						);
					}
					return (
						<Globe
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
					);
				case "console":
					return (
						<span className="relative inline-flex shrink-0 items-center">
							<Terminal
								aria-hidden="true"
								className="size-3.5 shrink-0 text-ink-dim"
							/>
							{hasConsoleUnseen ? (
								<span
									aria-hidden="true"
									className={cn(
										"absolute -end-0.5 -top-0.5 size-1.5 rounded-full bg-info",
										consoleUnseenPulsing && "motion-safe:animate-pulse",
									)}
								/>
							) : consoleLiveCount > 0 ? (
								<span
									aria-hidden="true"
									className="absolute -end-0.5 -top-0.5 size-1.5 rounded-full bg-accent"
								/>
							) : null}
						</span>
					);
				case "code-review":
					return (
						<span className="relative inline-flex shrink-0 items-center">
							<GitPullRequest
								aria-hidden="true"
								className="size-3.5 shrink-0 text-ink-dim"
							/>
							{codeNeedsAttention && (
								<span
									aria-hidden="true"
									className="absolute -end-0.5 -top-0.5 size-1.5 rounded-full bg-warning"
								/>
							)}
						</span>
					);
				case "project":
					return (
						<FolderKanban
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
					);
				case "subagent":
					if (liveSubagent) {
						return <SubagentCompactIcon status={liveSubagent.status} />;
					}
					return (
						<Bot
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
					);
				case "side":
					return (
						<MessagesSquare
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
					);
				case "variables":
					return (
						<Braces
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
					);
				case "goals":
					return (
						<Target
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
					);
			}
		};

		const newTabControl = (
			<DropdownMenu modal={false}>
				<Tooltip side="top" content={t("ui.canvas.right_strip.new_tab")}>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="icon-sm"
							data-right-canvas-new-tab=""
							aria-label={t("ui.canvas.right_strip.new_tab")}
							className="size-7 rounded-full [&_svg]:size-3.5"
						>
							<Plus aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
				</Tooltip>
				<DropdownMenuContent
					align="end"
					data-right-canvas-new-tab-menu=""
					className="min-w-44"
				>
					<DropdownMenuItem
						data-right-canvas-launcher="browser"
						onSelect={handleOpenNewBrowserTab}
					>
						<Globe aria-hidden="true" />
						<span>{t("ui.canvas.right_strip.menu.new_browser_tab")}</span>
					</DropdownMenuItem>
					<DropdownMenuItem
						data-right-canvas-launcher="console"
						onSelect={handleOpenConsoleTab}
					>
						<Terminal aria-hidden="true" />
						<span>{t("ui.canvas.right_strip.menu.console")}</span>
					</DropdownMenuItem>
					<DropdownMenuItem
						data-right-canvas-launcher="files"
						onSelect={() => openCanvasTab(conversationId, FILES_CANVAS_TAB)}
					>
						<FolderOpen aria-hidden="true" />
						<span>{t("ui.canvas.right_strip.menu.files")}</span>
					</DropdownMenuItem>
					<DropdownMenuItem
						data-right-canvas-launcher="code-review"
						onSelect={() =>
							openCanvasTab(conversationId, CODE_REVIEW_CANVAS_TAB)
						}
					>
						<GitPullRequest aria-hidden="true" />
						<span>{t("ui.canvas.right_strip.menu.code_review")}</span>
					</DropdownMenuItem>
					{projectsCapable && (
						<DropdownMenuItem
							data-right-canvas-launcher="projects"
							onSelect={() =>
								openCanvasTab(conversationId, createProjectCanvasTab(null))
							}
						>
							<FolderKanban aria-hidden="true" />
							<span>{t("ui.canvas.right_strip.menu.projects")}</span>
						</DropdownMenuItem>
					)}
					<DropdownMenuItem
						data-right-canvas-launcher="variables"
						onSelect={() => openCanvasTab(conversationId, VARIABLES_CANVAS_TAB)}
					>
						<Braces aria-hidden="true" />
						<span>{t("ui.canvas.right_strip.menu.variables")}</span>
					</DropdownMenuItem>
					<DropdownMenuItem
						data-right-canvas-launcher="goals"
						onSelect={() => openCanvasTab(conversationId, GOALS_CANVAS_TAB)}
					>
						<Target aria-hidden="true" />
						<span>{t("ui.canvas.right_strip.menu.goals")}</span>
					</DropdownMenuItem>
					{sessionId && <SideConversationMenu rootId={sessionId} />}
				</DropdownMenuContent>
			</DropdownMenu>
		);

		const closeCanvasControl = (
			<Tooltip side="top" content={t("ui.canvas.right_strip.close_canvas")}>
				<Button
					variant="ghost"
					size="icon-sm"
					data-right-canvas-close=""
					aria-label={t("ui.canvas.right_strip.close_canvas")}
					onClick={onCloseCanvas}
					className="size-7 rounded-full [&_svg]:size-3.5"
				>
					<PanelRightClose aria-hidden="true" className="rtl:-scale-x-100" />
				</Button>
			</Tooltip>
		);

		return (
			<div
				data-right-canvas-strip=""
				data-right-canvas-strip-surface={surface}
				onPointerLeave={handleStripPointerLeave}
				className={
					isHeaderSurface
						? "flex h-full w-full min-w-0 items-center gap-1 bg-transparent"
						: "flex h-10 shrink-0 items-center gap-1 bg-transparent px-2"
				}
			>
				<div
					ref={tablistRef}
					role="tablist"
					aria-label={t("ui.canvas.right_strip.tablist_label")}
					data-right-canvas-tablist=""
					data-titlebar-no-drag={isHeaderSurface ? "" : undefined}
					data-overflow-start={overflowStart ? "true" : undefined}
					data-overflow-end={overflowEnd ? "true" : undefined}
					className={
						isHeaderSurface
							? "flex min-w-0 max-w-full shrink items-center gap-1 overflow-x-auto overflow-y-hidden"
							: "flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden"
					}
				>
					{tabs.map((tab, index) => {
						const isActive = tab.id === activeTabId;
						const liveBrowserTab =
							tab.kind === "browser" && tab.browserTabId !== null
								? (liveBrowserTabsById.get(tab.browserTabId) ?? null)
								: null;
						const liveSubagent =
							tab.kind === "subagent"
								? (subagentRowsById?.get(tab.childId) ?? null)
								: null;
						const waitingCount = liveBrowserTab
							? (waitingByBrowserTabId.get(liveBrowserTab.tabId) ?? 0)
							: 0;
						const label = rightCanvasTabLabel(
							tab,
							liveBrowserTab,
							liveSubagent,
						);
						const identity = browserTabIdentity(
							liveBrowserTab?.sessionId === sessionId ? liveBrowserTab : null,
							label,
						);
						const consoleHint =
							tab.kind === "console" && hasConsoleUnseen
								? t("ui.chat.overview.console_unseen")
								: undefined;
						const lockedWidth = lockedWidths?.[tab.id];
						const useNativeBrowserMenu =
							tab.kind === "browser" &&
							liveBrowserTab !== null &&
							chrome.available;

						const pill = (
							<div
								key={tab.id}
								ref={(node) => {
									if (node) {
										tabWrapperRefs.current.set(tab.id, node);
									} else {
										tabWrapperRefs.current.delete(tab.id);
									}
								}}
								data-right-canvas-tab={tab.id}
								data-tab-kind={tab.kind}
								data-active={isActive ? "true" : undefined}
								onContextMenu={
									useNativeBrowserMenu
										? (event) => {
												void handleBrowserTabContextMenu(
													event,
													tab,
													liveBrowserTab,
													index,
												);
											}
										: undefined
								}
								style={
									lockedWidth !== undefined
										? {
												flexBasis: `${lockedWidth}px`,
												width: `${lockedWidth}px`,
											}
										: undefined
								}
								className={cn(
									"group relative flex h-7 min-w-[76px] max-w-[184px] shrink-0 select-none items-center rounded-full transition-colors",
									isActive
										? "bg-(--browser-tab-fill) font-medium text-ink"
										: "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
									USER_CONTENT_CLASS,
								)}
							>
								<button
									ref={(node) => {
										if (node) {
											tabButtonRefs.current.set(tab.id, node);
										} else {
											tabButtonRefs.current.delete(tab.id);
										}
									}}
									type="button"
									role="tab"
									id={rightCanvasTabButtonId(tab.id)}
									aria-selected={isActive}
									aria-controls={rightCanvasPanelId(tab.id)}
									tabIndex={isActive ? 0 : -1}
									title={consoleHint ?? identity.title}
									aria-label={
										consoleHint ? `${identity.title} ${consoleHint}` : undefined
									}
									{...(tab.kind === "console" ? resultPress.handlers : {})}
									onClick={(event) => {
										if (tab.kind === "console")
											resultPress.activate(event.detail, (unread) =>
												handleSelectTab(tab, unread),
											);
										else handleSelectTab(tab);
									}}
									onMouseDown={(event) => {
										if (event.button === 1) event.preventDefault();
									}}
									onAuxClick={(event) => {
										if (event.button === 1) {
											event.preventDefault();
											handleCloseTab(tab);
										}
									}}
									onKeyDown={(event) => handleTabKeyDown(event, index)}
									className={cn(
										"flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-full text-start text-body-sm focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2",
										isActive ? "ps-2.5 pe-7" : "px-2.5",
									)}
								>
									{renderTabIcon(
										tab,
										liveBrowserTab,
										liveSubagent,
										waitingCount,
									)}
									{identity.number}
									<span
										data-right-canvas-tab-label=""
										dir={identity.number ? "auto" : undefined}
										className={cn(
											"min-w-0 flex-1 truncate",
											identity.number && "rtl:text-right",
											USER_CONTENT_CLASS,
										)}
									>
										{label}
									</span>
									{waitingCount > 0 && (
										<span
											className={cn(
												"inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent px-1 font-medium text-meta tabular-nums transition-opacity",
												isActive
													? "text-on-accent"
													: "group-focus-within:opacity-0 group-hover:opacity-0",
											)}
											aria-label={t(
												"ui.canvas.right_strip.tab.browser_waiting",
												{ count: waitingCount },
											)}
										>
											{waitingCount}
										</span>
									)}
								</button>
								<button
									type="button"
									tabIndex={-1}
									data-right-canvas-tab-close={tab.id}
									aria-label={t("ui.canvas.tabs.close", {
										value: identity.title,
									})}
									onPointerDown={handleClosePointerDown}
									onClick={(event) => {
										event.stopPropagation();
										handleCloseTab(tab);
									}}
									className={cn(
										"absolute end-0.5 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-ink-muted transition-opacity hover:bg-row-hover hover:text-ink focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2",
										isActive
											? "opacity-100"
											: "pointer-events-none opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
									)}
								>
									<X aria-hidden="true" className="size-3" />
								</button>
							</div>
						);

						if (useNativeBrowserMenu) {
							return pill;
						}

						return (
							<ContextMenu key={tab.id}>
								<ContextMenuTrigger asChild>{pill}</ContextMenuTrigger>
								<ContextMenuContent data-right-canvas-context-menu="">
									<ContextMenuItem onSelect={() => handleCloseTab(tab)}>
										{t("ui.canvas.right_strip.context.close")}
									</ContextMenuItem>
									<ContextMenuSeparator />
									<ContextMenuItem
										disabled={tabs.length <= 1}
										onSelect={() => handleCloseOthers(tab)}
									>
										{t("ui.canvas.right_strip.context.close_others")}
									</ContextMenuItem>
									<ContextMenuItem
										disabled={index >= tabs.length - 1}
										onSelect={() => handleCloseToRight(tab)}
									>
										{t("ui.canvas.right_strip.context.close_to_right")}
									</ContextMenuItem>
								</ContextMenuContent>
							</ContextMenu>
						);
					})}
				</div>

				{/* Sticky trailing controls outside the horizontal scroller */}
				{isHeaderSurface ? (
					<>
						<div
							data-titlebar-no-drag=""
							className="flex shrink-0 items-center"
						>
							{newTabControl}
						</div>
						<div
							aria-hidden="true"
							data-titlebar-drag=""
							className="min-w-2 flex-1 self-stretch"
						/>
						<div
							data-titlebar-no-drag=""
							className="flex shrink-0 items-center"
						>
							{closeCanvasControl}
						</div>
					</>
				) : (
					<div className="flex shrink-0 items-center gap-0.5">
						{newTabControl}
						{closeCanvasControl}
					</div>
				)}
			</div>
		);
	},
);
RightCanvasTabStrip.displayName = "RightCanvasTabStrip";
