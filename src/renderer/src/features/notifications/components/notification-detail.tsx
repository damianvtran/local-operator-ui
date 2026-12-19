import {
	answerQueuedAsk,
	declineQueuedAsk,
	dismissQueuedAsk,
	reviseQueuedAsk,
} from "@features/chat/ask-answer";
import {
	type AskBrowserHandoffAction,
	openAskBrowserHandoff,
} from "@features/chat/ask-browser-handoff";
import type {
	AskDismissReason,
	AskDraft,
	AskStatus,
} from "@features/chat/ask-queue";
import {
	ASK_STATUS_COPY,
	askQueueView,
	askRevisionEvidence,
	askStatusWord,
	askWithLocalSettle,
} from "@features/chat/ask-queue";
/**
 * The detail pane (design.md § 2 "Detail", contract § 5.2 `GET …/{id}`).
 *
 * WHAT IT SHOWS, top to bottom: priority and kind, the title, the source line
 * and repeat count, the actions (Open conversation, Mark read/unread, Dismiss,
 * the ⋯ menu), the body and metrics as markdown, that conversation's open asks
 * answerable inline through the EXISTING ask panel (no second answer UI), the
 * source conversation card with "Dismiss all n", related projects, and the
 * collapsed repeats under "Earlier updates".
 *
 * OPENING IS AN EXPLICIT READ (contract § 6.4 "Relay/native", design § 17.3):
 * the reader chose this item, so the page marks it read with the revision it
 * rendered when the detail opens. That is the page's job, not this pane's; the
 * pane draws.
 *
 * A VANISHED ITEM STAYS READABLE (design § 5 "Item vanished"): if the detail
 * read answers `dismissed`, the content stays on screen with a notice and the
 * actions disabled, rather than the pane closing under the reader.
 */
import {
	ASK_BOUND_ATTR,
	ASK_LIST_ATTR,
	useAskActionsHeight,
} from "@features/chat/components/asks/ask-bounds";
import { AskPanel } from "@features/chat/components/asks/ask-panel";
import { BridgeMentionsEnabled } from "@features/chat/components/bridge-mention-pill";
import { FLEET_ASKS_QUERY_KEY, useFleetAsks } from "@features/chat/fleet-asks";
import { useAskOutcomes } from "@features/chat/use-ask-outcomes";
import { ProjectMarkdown } from "@features/projects/project-markdown";
import { projectStatusMeta } from "@features/projects/project-model";
import { desktopResult } from "@shared/api/local-operator/desktop-api";
import { Alert, Button, Skeleton } from "@shared/components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@shared/components/ui/dropdown-menu";
import { useOptionalQueryClient } from "@shared/hooks/use-optional-query-client";
import { formatNumber, formatTime, t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { useCanonicalSessionsStore } from "@shared/store/canonical-sessions-store";
import { showSuccessToast } from "@shared/utils/toast-manager";
import type { QueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	Check,
	Circle,
	ExternalLink,
	FolderKanban,
	MessageCircleQuestion,
	MessageSquarePlus,
	MoreHorizontal,
	X,
} from "lucide-react";
import {
	type FC,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type {
	DesktopNotificationDetail,
	DesktopNotificationItem,
} from "../../../../../shared/desktop-control-contract";
import type { PendingAsk } from "../../../../../shared/desktop-session-contract";
import {
	notificationKeys,
	readNotificationBrowserAsk,
} from "../notifications-api";
import { isLiveAsk } from "../notifications-model";
import { rowTimeOf } from "../notifications-model";
import {
	askIdOfItem,
	conversationDeleted,
	notificationSourceLabel,
} from "../source-label";
import { priorityName, rowTimeText } from "./notification-row";
import { PriorityBars } from "./priority-bars";

export type NotificationDetailProps = {
	/** The row as the list rendered it: the fallback while the detail loads. */
	item: DesktopNotificationItem;
	detail: DesktopNotificationDetail | undefined;
	loading: boolean;
	error: boolean;
	nowMs: number;
	/** Narrow window: the detail replaces the list and draws a back link. */
	narrow: boolean;
	/*
	 * THE GROUND THE PANE SITS ON (design round 1, D2/D6). The page draws the
	 * detail on its `surface` panel; the conversation drawer is itself `elevated`.
	 * The loading skeletons were forced to `bg-elevated` for the page, which on the
	 * drawer is the drawer's own colour - 1.00:1, an empty band under a "Loading"
	 * announcement. The sticky back row (narrow) also needs an opaque ground that
	 * matches, or content scrolling under it shows through. Default: the page.
	 */
	ground?: "surface" | "elevated";
	writesPaused: boolean;
	/** How many items "Dismiss all from this conversation" would name. */
	/*
	 * `null` while the scope walk for the current boundary is pending or failed
	 * (code round 4, R4-1). An unknown count renders NO number: the loaded page's
	 * count was the lie QA measured, and 0 would say the conversation is clear.
	 */
	sessionDismissCount: number | null;
	onClose: () => void;
	/*
	 * THE BACK LINK'S WORDS, narrow only. The page's back link says where it goes
	 * ("All notifications"); the conversation drawer's goes back to that
	 * conversation's Updates list, and saying "All notifications" there named a
	 * place the press does not lead to.
	 */
	backLabel?: string;
	/*
	 * THE DRAWER'S DOOR TO THE PAGE, narrow only: the sidebar detail draws an
	 * "Open in Notifications" control opposite the back link, which opens this
	 * item selected on the Notifications page. The page itself passes nothing -
	 * it IS that place.
	 */
	onOpenInNotifications?: (item: DesktopNotificationItem) => void;
	/*
	 * OPTIONAL (design round 1, D3; code review n1). The conversation drawer lists
	 * only the open conversation's updates, so "Open conversation" there opened the
	 * conversation already on screen - the pane's one filled primary spent on a
	 * no-op, and it pushed the ⋯ trigger onto a line of its own at 320 px. A surface
	 * that passes nothing draws no such button, and the From card's name becomes
	 * plain text rather than a link to where the reader already is.
	 */
	onOpenConversation?: (sessionId: string) => void;
	onStartChat: (item: DesktopNotificationItem) => void;
	onToggleRead: (item: DesktopNotificationItem) => void;
	onDismiss: (item: DesktopNotificationItem) => void;
	/*
	 * OPTIONAL: a surface with no confirmation dialog for a conversation-wide
	 * dismiss (the conversation drawer) passes nothing, and both doors to it - the
	 * ⋯ menu item and the "Dismiss all n" button - are not drawn. Drawing them
	 * disabled would offer an action the surface cannot take.
	 */
	onDismissSession?: (sessionId: string, title: string) => void;
	onCopyLink: (item: DesktopNotificationItem) => void;
	onOpenProject: (key: string) => void;
	onOpenBrowserHandoff?: (sequence: number) => void;
	onAsksSettled: (
		askId: string,
		status: "answered" | "declined" | "dismissed",
	) => void;
	/** Focus the first live ask's answer field on mount (`A`, `E` on an ask). */
	focusAnswer?: boolean;
};

/** No drafts, one stable object: a fresh `{}` per render re-keys every card. */
const EMPTY_DRAFTS: Record<string, AskDraft> = {};

export const NotificationDetail: FC<NotificationDetailProps> = ({
	item: rowItem,
	detail,
	loading,
	error,
	nowMs,
	narrow,
	ground = "surface",
	writesPaused,
	sessionDismissCount,
	onClose,
	backLabel,
	onOpenInNotifications,
	onOpenConversation,
	onStartChat,
	onToggleRead,
	onDismiss,
	onDismissSession,
	onCopyLink,
	onOpenProject,
	onOpenBrowserHandoff,
	onAsksSettled,
}) => {
	const item = detail?.item ?? rowItem;
	const gone = item.dismissed;
	const liveAsk = isLiveAsk(item);
	const actionsDisabled = writesPaused || gone;
	/*
	 * A DELETED OWNER (contract `conversation_deleted`). Every door that needs the
	 * session - Open conversation, the From link, Send answer - is withheld with its
	 * reason; the doors that settle the row locally (Decline, Dismiss, Mark read)
	 * stay. Either the list row or the detail read may carry the flag first.
	 */
	const deleted = conversationDeleted(item) || conversationDeleted(rowItem);
	const source = deleted
		? t("ui.notifications.source.conversation_deleted")
		: notificationSourceLabel(item);
	/*
	 * THE ORPHAN'S SETTLED STATE, LIFTED (design round 1, D1). The detail read is
	 * stale once Decline/Dismiss lands - core stops answering a settled ask item, so
	 * the refetch fails and the query keeps the last `open` row - so `item` alone
	 * kept the pane saying "Decline or dismiss it to clear it" above the block's own
	 * "Dismissed". Two sources say it is settled: the press in this pane
	 * (`orphanSettled`) and the list row the page has already moved to its settled
	 * status (`rowItem`, via `onAsksSettled`). Either one ends the instruction.
	 */
	const [orphanSettled, setOrphanSettled] = useState<
		"answered" | "declined" | "dismissed" | null
	>(null);
	const rowAskStatus =
		rowItem.source === "ask" ? rowItem.ask?.status : undefined;
	const settledStatus: string | null =
		orphanSettled ??
		(rowAskStatus !== undefined && rowAskStatus !== "open"
			? rowAskStatus
			: null);
	const orphanAskId =
		deleted && (liveAsk || settledStatus !== null) ? askIdOfItem(item) : null;
	/*
	 * "Waiting on you in this conversation" names a conversation that no longer
	 * exists (design round 1, D4): a deleted owner takes the list's own heading.
	 */
	const waitingTitle = deleted
		? t("ui.notifications.group.waiting")
		: t("ui.notifications.detail.section.waiting");
	const repeat = item.repeat_count > 1 ? item.repeat_count : 0;
	const [showAllHistory, setShowAllHistory] = useState(false);
	const history = detail?.history ?? [];
	const shownHistory = showAllHistory ? history : history.slice(0, 5);
	const projects = detail?.projects ?? item.projects ?? [];
	const body = detail?.item.body_md ?? "";
	const sourceSessionId = item.session.id;
	// Require positive local-session provenance before activating `bridge://`
	// chips inside notification Markdown; remote, deleted, and unknown sources
	// stay plain text (matching `project-updates.tsx`).
	const localSource = useCanonicalSessionsStore(
		(state) =>
			!deleted &&
			state.sessionsById[sourceSessionId]?.locality === "local" &&
			state.placementFacts[sourceSessionId]?.locality !== "remote",
	);
	/*
	 * THE PANE'S OWN SCROLL IS THE ASK LIST when a waiting section is drawn under
	 * it, so the pinned row's height is published HERE (`useAskActionsHeight`) and
	 * the scroller keeps NO BOTTOM PADDING - a scroller clips at its padding box and
	 * `sticky bottom-0` stops there, which is a strip the band cannot paint.
	 */
	const paneRef = useRef<HTMLElement | null>(null);
	useAskActionsHeight(paneRef);

	return (
		<section
			ref={paneRef}
			aria-label={t("ui.notifications.detail.label")}
			data-notification-detail={item.id}
			data-lo-pane-edge-cues={narrow ? "bottom" : ""}
			/*
			 * NO `overflow-x-hidden` (it used to be here): it is what turned the column's
			 * overflow into a silent clip at the window edge instead of a visible defect.
			 * The column is bounded by its parent's `min-w-0` now, and long unbroken text
			 * wraps (`[overflow-wrap:anywhere]` below), so there is nothing to hide.
			 */
			className={cn(
				"flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-6 [overflow-wrap:anywhere] [scrollbar-gutter:stable] [scroll-padding-bottom:calc(var(--lo-ask-actions-h,0px)+4px)]",
				narrow ? "pt-0" : "pt-5",
			)}
			/*
			 * The pane bounds the ask card it embeds (design D3): its first ask body
			 * sizes itself to what is left of THIS pane's height under the header,
			 * title and actions, so options, Other and Send answer are in view
			 * without scrolling. See `ASK_BOUND_ATTR` in `ask-bounds.tsx`.
			 */
			{...{ [ASK_BOUND_ATTR]: "", [ASK_LIST_ATTR]: "" }}
		>
			{/* Wraps rather than squeezes: at the drawer's 320 px a long translation of
			    the back link and "Open in Notifications" cannot share one line. */}
			<div
				className={cn(
					"flex flex-wrap items-center justify-between gap-2",
					/*
					 * STICKY WHEN NARROW (design round 1, D6). The row is inside this
					 * scroller, so with a long body both of the pane's ways out - Back and
					 * "Open in Notifications" - scrolled away with it. Pinned to the top on
					 * the pane's own ground; the scroller omits top padding while narrow so
					 * sticky top-0 sits flush at y=0 without a negative top margin pushing
					 * the sticky bar over the title below it.
					 */
					narrow && "sticky top-0 z-10 -mx-6 shrink-0 px-6 pt-3 pb-2",
					narrow && (ground === "elevated" ? "bg-elevated" : "bg-surface"),
				)}
			>
				{narrow ? (
					<Button
						variant="ghost"
						size="sm"
						onClick={onClose}
						data-notification-detail-back=""
						/*
						 * ESCAPE IS ANNOUNCED, NOT ONLY HANDLED (UX round 1, U6). Focus opens
						 * on the title, after this button, so a keyboard walk never reaches
						 * Back; Escape does the same thing on both surfaces, and this names it
						 * to assistive tech with no new copy.
						 */
						aria-keyshortcuts="Escape"
					>
						<ArrowLeft className="rtl:-scale-x-100" aria-hidden="true" />
						{backLabel ?? t("ui.notifications.detail.back")}
					</Button>
				) : (
					<span className="flex items-center gap-2 text-meta">
						{item.source === "ask" ? (
							<MessageCircleQuestion
								size={14}
								aria-hidden="true"
								className="text-info"
							/>
						) : (
							<PriorityBars priority={item.priority} />
						)}
						<span
							className={cn(
								item.priority === "high" ? "text-warning" : "text-ink-muted",
							)}
						>
							{priorityName(item)}
						</span>
						<span aria-hidden="true" className="text-ink-dim">
							·
						</span>
						<span className="text-ink-muted">
							{item.source === "ask"
								? t("ui.notifications.detail.kind.ask")
								: t("ui.notifications.detail.kind.update")}
						</span>
					</span>
				)}
				{narrow && onOpenInNotifications && (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => onOpenInNotifications(item)}
						data-notification-open-in-notifications=""
					>
						{t("ui.notifications.drawer.open_in_notifications")}
						<ExternalLink aria-hidden="true" className="rtl:-scale-x-100" />
					</Button>
				)}
				{!narrow && (
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-ink-dim hover:bg-row-hover hover:text-ink"
						aria-label={t("ui.notifications.detail.close")}
						title={t("ui.notifications.detail.close")}
						onClick={onClose}
					>
						<X aria-hidden="true" />
					</Button>
				)}
			</div>

			{/*
			 * CLAMPED: an ask's notification takes its question as the title, and a
			 * 10k-character question printed here in full pushed the ask card (whose
			 * own body is bounded and scrollable) far below the fold. The full text
			 * is in that card; the tooltip carries the first 300 characters only
			 * (code review R3: a 10k-character native tooltip is a wall over the pane).
			 */}
			{/*
			 * `shrink-0` (design round 1, D1 = QA Q-1). `line-clamp` sets `overflow:
			 * hidden`, which drops a flex item's automatic minimum height to 0, and this
			 * `overflow-y-auto` column then shrank the title to 0 px whenever the body
			 * overflowed - no visible title, and the focus that opening moves here landed
			 * on nothing. Measured on the page's detail too; the fix holds for both.
			 */}
			<h2
				className="mt-3 line-clamp-3 shrink-0 text-heading text-ink"
				title={titleTooltip(item.title)}
				data-notification-detail-title=""
				tabIndex={-1}
			>
				{item.title}
			</h2>
			<p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-ink-dim text-meta">
				<span className="text-ink-muted">{source}</span>
				<span aria-hidden="true">·</span>
				<span>{rowTimeText(rowTimeOf(item.updated_at, nowMs))}</span>
				{repeat > 0 && (
					<>
						<span aria-hidden="true">·</span>
						<span>
							{t("ui.notifications.detail.meta.updates_since", {
								count: repeat,
								time: formatTime(item.created_at, {
									hour: "2-digit",
									minute: "2-digit",
								}),
							})}
						</span>
					</>
				)}
			</p>

			{gone && (
				// biome-ignore lint/a11y/useSemanticElements: `role="status"` is a live region with no element of its own; `<output>` is a form's result, and this is a page notice
				<Alert variant="neutral" className="mt-3" role="status">
					{t("ui.notifications.detail.gone.dismissed")}
				</Alert>
			)}
			{deleted && !gone && settledStatus === null && (
				<Alert
					variant="neutral"
					className="mt-3"
					// biome-ignore lint/a11y/useSemanticElements: `role="status"` is a live region with no element of its own; `<output>` is a form's result, and this is a page notice
					role="status"
					data-notification-conversation-deleted=""
				>
					{liveAsk
						? t("ui.notifications.detail.deleted.ask")
						: t("ui.notifications.detail.deleted.update")}
				</Alert>
			)}

			<div className="mt-4 flex flex-wrap items-center gap-2">
				{onOpenConversation && (
					<Button
						variant={deleted ? "tonal" : "primary"}
						size="sm"
						/*
						 * WITHHELD, NOT HIDDEN, for a deleted conversation: the button keeps its
						 * place and says why it cannot open (the same inert-looks-inert rule as
						 * the siblings below, OD6), rather than navigating to a route that
						 * answers "not found".
						 */
						aria-disabled={deleted || undefined}
						className={
							deleted
								? "text-ink-disabled hover:bg-sunken active:bg-sunken"
								: undefined
						}
						title={
							deleted
								? t("ui.notifications.detail.deleted.open_tip")
								: undefined
						}
						onClick={() => {
							if (deleted) return;
							onOpenConversation(item.session.id);
						}}
						data-notification-open-conversation=""
					>
						<ExternalLink aria-hidden="true" className="rtl:-scale-x-100" />
						{t("ui.notifications.detail.open_conversation")}
					</Button>
				)}
				{/* The snapshot can seed a draft even if the original conversation is
				    gone or writes are paused. Prefer the full body already on screen. */}
				<Button
					variant="ghost"
					size="sm"
					className="font-normal text-ink-muted hover:bg-row-hover hover:text-ink"
					onClick={() => onStartChat(item)}
					data-notification-start-chat=""
				>
					<MessageSquarePlus aria-hidden="true" />
					{t("ui.notifications.start_chat")}
				</Button>
				<Button
					variant="ghost"
					size="sm"
					aria-disabled={actionsDisabled || undefined}
					/*
					 * AN INERT CONTROL MUST LOOK INERT (design audit OD6). `aria-disabled`
					 * told assistive tech the button was unavailable while the button kept
					 * its full contrast and hover, so on a row dismissed a moment ago it read
					 * as live and answered a click with nothing happening.
					 */
					className={cn(
						"font-normal",
						actionsDisabled
							? "text-ink-disabled hover:bg-transparent hover:text-ink-disabled active:bg-transparent active:text-ink-disabled"
							: "text-ink-muted hover:bg-row-hover hover:text-ink",
					)}
					title={
						writesPaused ? t("ui.notifications.writes_paused_tip") : undefined
					}
					onClick={() => {
						if (actionsDisabled) return;
						onToggleRead(item);
					}}
					data-notification-toggle-read=""
				>
					{item.read ? (
						<Circle aria-hidden="true" />
					) : (
						<Check aria-hidden="true" />
					)}
					{item.read
						? t("ui.notifications.row.mark_unread")
						: t("ui.notifications.row.mark_read")}
				</Button>
				{!liveAsk && (
					<Button
						variant="ghost"
						size="sm"
						aria-disabled={actionsDisabled || undefined}
						/* See the sibling above: inert has to look inert (OD6). */
						className={cn(
							"font-normal",
							actionsDisabled
								? "text-ink-disabled hover:bg-transparent hover:text-ink-disabled active:bg-transparent active:text-ink-disabled"
								: "text-ink-muted hover:bg-row-hover hover:text-ink",
						)}
						title={
							writesPaused ? t("ui.notifications.writes_paused_tip") : undefined
						}
						onClick={() => {
							if (actionsDisabled) return;
							onDismiss(item);
						}}
						data-notification-dismiss=""
					>
						<X aria-hidden="true" />
						{/*
						 * ONE ROW, ONE DISMISSAL (design audit OD5). This said "Dismiss 6" for
						 * an item updated six times - a count of REVISIONS over a button that
						 * removes ONE row, contradicting the From card beside it ("Dismiss all
						 * 1") about the same object in the same flow. The repeat count stays
						 * where it is history: the header chip and the change log.
						 */}
						{t("ui.notifications.detail.dismiss")}
					</Button>
				)}
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="icon-sm"
							className="text-ink-dim hover:bg-row-hover hover:text-ink"
							aria-label={t("ui.notifications.row.more")}
							title={t("ui.notifications.row.more")}
						>
							<MoreHorizontal aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						{onDismissSession && (
							<DropdownMenuItem
								disabled={
									actionsDisabled ||
									(sessionDismissCount === null
										? false
										: sessionDismissCount === 0)
								}
								onSelect={() => onDismissSession(item.session.id, source)}
							>
								{t("ui.notifications.detail.more.dismiss_session", { source })}
							</DropdownMenuItem>
						)}
						<DropdownMenuItem onSelect={() => onCopyLink(item)}>
							{t("ui.notifications.detail.more.copy_link")}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>

			{error && !detail && (
				<Alert variant="danger" className="mt-4" role="alert">
					{t("ui.notifications.detail.error")}
				</Alert>
			)}

			{loading && !detail ? (
				<div
					className="mt-4 flex flex-col gap-2"
					// biome-ignore lint/a11y/useSemanticElements: `role="status"` is a live region with no element of its own; `<output>` is a form's result, and this is a page notice
					role="status"
					aria-label={t("ui.notifications.detail.loading")}
				>
					{/* On an elevated ground the default `bg-placeholder` is the visible
					    step (design round 1, D2); `bg-elevated` there drew nothing. */}
					<Skeleton
						className={cn("h-3 w-full", ground === "surface" && "bg-elevated")}
					/>
					<Skeleton
						className={cn("h-3 w-5/6", ground === "surface" && "bg-elevated")}
					/>
					<Skeleton
						className={cn("h-3 w-2/3", ground === "surface" && "bg-elevated")}
					/>
				</div>
			) : body ? (
				/*
				 * BODY AND METRICS ARE ONE MARKDOWN DOCUMENT (contract § 3.1: the
				 * `notify` tool carries `body_md`, no separate metrics field), drawn
				 * by the Projects renderer: same `.lo-markdown` rules, tables scroll
				 * inside their own box, raw HTML is not rendered.
				 */
				<BridgeMentionsEnabled.Provider value={localSource}>
					<ProjectMarkdown className="mt-4 text-body text-ink">
						{body}
					</ProjectMarkdown>
				</BridgeMentionsEnabled.Provider>
			) : item.excerpt ? (
				<p className="mt-4 text-body text-ink">{item.excerpt}</p>
			) : null}

			{(detail?.item.links?.length ?? 0) > 0 && (
				<DetailSection title={t("ui.notifications.detail.section.links")}>
					<ul className="flex flex-col gap-1">
						{detail?.item.links?.map((link) => (
							<li key={link.url}>
								<a
									href={link.url}
									target="_blank"
									rel="noreferrer"
									className="text-accent text-body-sm underline-offset-2 hover:underline"
								>
									{link.label || link.url}
								</a>
							</li>
						))}
					</ul>
				</DetailSection>
			)}

			{detail?.anchor?.excerpt && (
				<DetailSection title={t("ui.notifications.detail.section.context")}>
					<p className="line-clamp-4 text-body-sm text-ink-muted">
						{detail.anchor.excerpt}
					</p>
				</DetailSection>
			)}

			{orphanAskId !== null && !gone && (
				<DetailSection title={waitingTitle}>
					<OrphanAskActions
						sessionId={item.session.id}
						askId={orphanAskId}
						ground={ground}
						writesPaused={writesPaused}
						settledStatus={settledStatus}
						onSettled={(askId, status) => {
							setOrphanSettled(status);
							onAsksSettled(askId, status);
						}}
					/>
				</DetailSection>
			)}

			{orphanAskId === null && (detail?.asks?.length ?? 0) > 0 && (
				<DetailSection title={waitingTitle}>
					<DetailAsks
						sessionId={item.session.id}
						itemId={item.id}
						onOpenBrowserHandoff={
							!gone && !deleted && !error ? onOpenBrowserHandoff : undefined
						}
						asks={(detail?.asks ?? []) as PendingAsk[]}
						nowMs={nowMs}
						onSettled={onAsksSettled}
					/>
				</DetailSection>
			)}

			<DetailSection title={t("ui.notifications.detail.section.from")}>
				{/* Step one ground off the pane itself: `bg-canvas` on the page's `surface` panel,
				 * `bg-surface` on the drawer's `elevated` sheet so the card reads without a stroke. */}
				<div
					className={cn(
						"flex items-center justify-between gap-3 rounded-md px-3 py-2",
						ground === "surface" ? "bg-canvas" : "bg-surface",
					)}
				>
					{onOpenConversation && !deleted ? (
						<button
							type="button"
							onClick={() => onOpenConversation(item.session.id)}
							className="min-w-0 truncate text-start text-body-sm text-ink hover:underline"
						>
							{detail?.session.title || source}
						</button>
					) : (
						/* No door to open (D3): the name is a label, not a link. */
						<span
							className="min-w-0 truncate text-body-sm text-ink"
							data-notification-from-name=""
						>
							{deleted ? source : detail?.session.title || source}
						</span>
					)}
					{/*
					 * MOUNTED WHILE COUNTING (design round 5, D3). Hiding the button until the
					 * walk answered made the From card grow 8.5 px when the number arrived,
					 * pushing the rest of the detail down. It now holds its place: the number
					 * slot shows an ellipsis (never a guessed number, never 0 - code round 4,
					 * R4-1) and the action is unavailable until the count lands. A KNOWN zero
					 * still removes it: there is nothing to dismiss. `min-w-[6.5rem]` holds
					 * room for a three-digit English count (measured 96 px for "42" at 100 %),
					 * so the right-aligned button's left edge does not move either.
					 */}
					{onDismissSession && sessionDismissCount !== 0 && (
						<Button
							variant="ghost"
							size="sm"
							className="min-w-[6.5rem] shrink-0 font-normal text-ink-muted tabular-nums hover:bg-row-hover hover:text-ink aria-disabled:text-ink-disabled aria-disabled:active:bg-transparent aria-disabled:active:text-ink-disabled aria-disabled:hover:bg-transparent aria-disabled:hover:text-ink-disabled"
							data-detail-dismiss-all={
								sessionDismissCount === null ? "counting" : "ready"
							}
							aria-busy={sessionDismissCount === null || undefined}
							aria-disabled={
								actionsDisabled || sessionDismissCount === null || undefined
							}
							onClick={() => {
								if (actionsDisabled || sessionDismissCount === null) return;
								onDismissSession(item.session.id, source);
							}}
						>
							{t("ui.notifications.detail.from.dismiss_all", {
								count:
									sessionDismissCount === null
										? "…"
										: formatNumber(sessionDismissCount),
							})}
						</Button>
					)}
				</div>
			</DetailSection>

			{projects.length > 0 && (
				<DetailSection title={t("ui.notifications.detail.section.projects")}>
					<ul className="flex flex-col gap-1">
						{projects.map((project) => (
							<li key={project.key}>
								<button
									type="button"
									onClick={() => onOpenProject(project.key)}
									className="flex items-center gap-2 rounded-sm px-2 py-1 text-start text-body-sm text-ink hover:bg-row-hover"
								>
									<FolderKanban
										size={14}
										aria-hidden="true"
										className="shrink-0 text-ink-muted"
									/>
									<span className="min-w-0 truncate">{project.name}</span>
									{project.status && (
										<span className="text-ink-dim text-meta">
											{/* Match project chips without changing the wire enum;
											 * newer unknown statuses retain their literal fallback. */}
											{projectStatusMeta(project.status).label}
										</span>
									)}
								</button>
							</li>
						))}
					</ul>
				</DetailSection>
			)}

			{history.length > 0 && (
				<DetailSection title={t("ui.notifications.detail.section.history")}>
					<ol className="flex flex-col gap-2">
						{shownHistory.map((entry) => (
							<li
								key={entry.revision}
								className="flex flex-col gap-0.5"
								data-history-revision={entry.revision}
							>
								<span className="flex items-baseline justify-between gap-2 text-body-sm text-ink">
									<span className="min-w-0 truncate">{entry.title}</span>
									<span className="shrink-0 text-ink-dim text-meta tabular-nums">
										{rowTimeText(rowTimeOf(entry.at, nowMs))}
									</span>
								</span>
								{entry.excerpt && (
									<span className="truncate text-ink-dim text-meta">
										{entry.excerpt}
									</span>
								)}
							</li>
						))}
					</ol>
					{history.length > 5 && !showAllHistory && (
						<Button
							variant="ghost"
							size="sm"
							className="self-start"
							onClick={() => setShowAllHistory(true)}
						>
							{t("ui.notifications.detail.history.show_all", {
								count: formatNumber(history.length),
							})}
						</Button>
					)}
				</DetailSection>
			)}
			{/*
			 * THE PANE'S BOTTOM BREATHING ROOM (agent review round 1, M1). The scroller
			 * carries NO bottom padding (see `paneRef` above), so before this the last thing
			 * on screen sat flush against the window edge at maximum scroll - the `pt-4`
			 * rename had taken `py-4`'s bottom half with it, for every markdown body, every
			 * excerpt and every `DetailSections` pane, not only the ask ones.
			 *
			 * AN IN-FLOW BLOCK, NOT `pb-4`, because padding at the bottom of this scroller
			 * is a strip the pinned ask band cannot paint. It never becomes one: the ask
			 * card is not the last block in this pane (the `From` card always follows it),
			 * and this sits below everything, so the band still reaches the port's bottom
			 * edge while its card is the one crossing the fold.
			 */}
			<div
				aria-hidden="true"
				className="h-4 shrink-0"
				data-notification-detail-tail=""
			/>
		</section>
	);
};

/** A native tooltip's worth of the title: 300 characters, then an ellipsis. */
export const TITLE_TOOLTIP_MAX = 300;
export const titleTooltip = (title: string): string =>
	title.length > TITLE_TOOLTIP_MAX
		? `${title.slice(0, TITLE_TOOLTIP_MAX).trimEnd()}…`
		: title;

const DetailSection: FC<{ title: string; children: React.ReactNode }> = ({
	title,
	children,
}) => (
	<div className="mt-5 flex flex-col gap-2">
		<h3 className="font-medium text-ink-dim text-meta">{title}</h3>
		{children}
	</div>
);

/**
 * That conversation's asks, answerable here through the EXISTING panel (design
 * § 2, contract § 5.2 `asks`). The answer, decline and dismiss doors are the
 * fleet drawer's own helpers addressed at the ask's session, so a press here
 * and a press in the drawer are the same request; one send lock per pane.
 *
 * THE OUTCOME IS THE SHARED RECORD (`useAskOutcomes`), not a local `{sending,
 * refused}` map. This pane's rows are a READ (`notifications.get`), not the live
 * session stream, so after the owner accepts an answer the rows still say
 * `open` until the detail is read again - and while the item stays selected that
 * read may not land for a while. Recording only `{sending, refused}` therefore
 * left the card on `Queued — the agent is continuing; expires in 23h` with live
 * options and `Send answer` after a successful press. The hook's `settled`
 * record is painted over the stale frame (`askWithLocalSettle`), so the card,
 * its Pending/Settled filter and counts move in the frame the owner answers.
 *
 * AND THE WIRE'S OWN ROW TAKES OVER FROM THE AGGREGATE, not from this read. Core's
 * detail route answers an `ask:<session>:<ask>` item only while that ask is
 * OUTSTANDING (`notifications/items.py::detail`, `is_outstanding`), so the refetch
 * after an answer is a 404 and the query keeps the last good - `open` - rows; even
 * an update's detail is re-read only on an explicit invalidation. Either way the
 * card's `delivered` was never read again, and it sat on `Answered — delivering`
 * for as long as the item stayed selected. The fleet aggregate (`asks.list`, the
 * same durable index this read comes from) carries settled rows with `delivered`
 * and polls while mounted, so a row it has SETTLED replaces this read's row for the
 * same ask id; the read stays the source for everything else.
 */
const DetailAsks: FC<{
	sessionId: string;
	itemId: string;
	onOpenBrowserHandoff?: (sequence: number) => void;
	asks: PendingAsk[];
	nowMs: number;
	onSettled: (
		askId: string,
		status: "answered" | "declined" | "dismissed",
	) => void;
}> = ({ sessionId, itemId, asks, nowMs, onSettled, onOpenBrowserHandoff }) => {
	const { client } = useOptionalQueryClient();
	const { lock, outcomes, answering, run } = useAskOutcomes({
		onAccepted: (act) => {
			if (act.kind !== "changed") onSettled(act.askId, act.kind);
			/*
			 * NUDGE THE AGGREGATE, ONCE (agent review round 1, R1-3). The server's own
			 * row - with `delivered`, which moves the card from `Answered — delivering`
			 * to Settled - reaches this pane through `asks.list`, polled every 10 s.
			 * One invalidation per accepted act brings that read forward; it is the
			 * shared key's existing query, so no new loop starts.
			 */
			void client?.invalidateQueries({ queryKey: FLEET_ASKS_QUERY_KEY });
		},
	});
	const [drafts, setDrafts] = useState<Record<string, AskDraft>>(EMPTY_DRAFTS);
	const fleet = useFleetAsks().rows;
	const rows = useMemo(() => {
		const settled = new Map<string, PendingAsk>();
		for (const row of fleet ?? [])
			if (row.session_id === sessionId && row.status !== "open")
				settled.set(row.ask_id, row);
		return asks.map((ask) => settled.get(ask.ask_id) ?? ask);
	}, [asks, fleet, sessionId]);
	const view = useMemo(
		() =>
			askQueueView(
				{
					asks: rows,
					asks_open: rows.filter((ask) => ask.status === "open").length,
					asks_truncated: false,
				},
				outcomes,
				sessionId,
			),
		[rows, outcomes, sessionId],
	);
	const source = useRef<symbol | null>(null);
	const current = useRef({ view, outcomes });
	useLayoutEffect(() => {
		current.current = { view, outcomes };
	}, [view, outcomes]);
	useLayoutEffect(() => {
		source.current = Symbol(`notification Ask visit ${itemId} (${sessionId})`);
		return () => {
			source.current = null;
		};
	}, [itemId, sessionId]);
	const browserHandoff = useMemo<AskBrowserHandoffAction | undefined>(() => {
		if (!onOpenBrowserHandoff) return;
		return {
			presentation: "route",
			sessionIdOf: () => sessionId,
			open: (ask) => {
				const visit = source.current;
				return openAskBrowserHandoff({
					sessionId,
					ask,
					readAsk: () => {
						const { view, outcomes } = current.current;
						const row = view.rows.find(
							(current) => current.ask.ask_id === ask.ask_id,
						)?.ask;
						return (
							row && askWithLocalSettle(row, outcomes[ask.ask_id], sessionId)
						);
					},
					route: {
						isSourceCurrent: () => visit !== null && source.current === visit,
						navigate: onOpenBrowserHandoff,
						refreshAsk: () =>
							readNotificationBrowserAsk(itemId, sessionId, ask.ask_id),
					},
				});
			},
		};
	}, [itemId, onOpenBrowserHandoff, sessionId]);
	return (
		<AskPanel
			browserHandoff={browserHandoff}
			view={view}
			nowMs={nowMs}
			answering={answering}
			outcomes={outcomes}
			drafts={drafts}
			onDraftChange={(askId, next) =>
				setDrafts((current) => ({ ...current, [askId]: next }))
			}
			onAnswer={(ask, answers) =>
				run({
					askId: ask.ask_id,
					kind: "answered",
					answers,
					decision: askRevisionEvidence(ask, answers, sessionId),
					questions: ask.questions,
					send: () =>
						answerQueuedAsk(
							{ taskId: ask.ask_id, answers, sessionId, lock },
							(request) => desktopResult(request),
						),
				})
			}
			onRevise={(ask, answers) =>
				run({
					askId: ask.ask_id,
					kind: "changed",
					answers,
					decision: askRevisionEvidence(ask, answers, sessionId),
					questions: ask.questions,
					send: () =>
						reviseQueuedAsk(
							{ taskId: ask.ask_id, answers, sessionId, lock },
							(request) => desktopResult(request),
						),
				})
			}
			onDecline={(ask) =>
				run({
					askId: ask.ask_id,
					kind: "declined",
					send: () =>
						declineQueuedAsk(
							{ taskId: ask.ask_id, sessionId, lock },
							(request) => desktopResult(request),
						),
				})
			}
			onDismiss={(ask, reason: AskDismissReason) =>
				run({
					askId: ask.ask_id,
					kind: "dismissed",
					reason,
					send: () =>
						dismissQueuedAsk(
							{ taskId: ask.ask_id, reason, sessionId, lock },
							(request) => desktopResult(request),
						),
				})
			}
		/>
	);
};

/**
 * The doors left on an ask whose conversation was deleted.
 *
 * WHY NOT THE ASK PANEL. The panel is built from the detail read's `asks`, which
 * core reads out of the owning session; once that session is gone the read may
 * carry no rows at all, and the operator was left with a row nothing could
 * settle ("Send, Decline and Dismiss all fail or do nothing"). This block needs
 * only the ask id, which the row's own id carries, and addresses the SAME
 * answers route with the SAME helpers - core settles `decline`/`dismiss` for a
 * deleted owner locally (withdrawn/declined in the ask index) and refuses a
 * plain answer with `409 conversation_deleted`, so Send answer is shown
 * withheld with its reason instead of offered.
 *
 * A refusal is drawn in place (`role="alert"`), never swallowed: that silence is
 * the defect this block replaces.
 */
const OrphanAskActions: FC<{
	sessionId: string;
	askId: string;
	ground: "surface" | "elevated";
	writesPaused: boolean;
	/** Settled elsewhere (the list row already moved): show the status, offer no door. */
	settledStatus?: string | null;
	onSettled: (
		askId: string,
		status: "answered" | "declined" | "dismissed",
	) => void;
}> = ({ sessionId, askId, ground, writesPaused, settledStatus, onSettled }) => {
	const { client } = useOptionalQueryClient();
	const { lock, outcomes, answering, run } = useAskOutcomes({
		onAccepted: (act) => {
			if (act.kind !== "changed") onSettled(act.askId, act.kind);
			void client?.invalidateQueries({ queryKey: FLEET_ASKS_QUERY_KEY });
		},
	});
	const outcome = outcomes[askId];
	const busy = answering || outcome?.sending === true || writesPaused;
	const reasonId = useId();
	const cardGround = ground === "surface" ? "bg-canvas" : "bg-surface";
	/*
	 * SETTLED IS THE PRESS'S OWN RECORD. The detail read cannot confirm it: core
	 * stops answering an ask item once it is settled, so the refetch 404s and the
	 * query keeps the last `open` row (the stale-card rule `DetailAsks` documents).
	 * Without this the block kept offering Decline/Dismiss after both had landed.
	 */
	const settled = outcome?.settled?.status ?? settledStatus ?? null;
	if (settled)
		return (
			<output
				className={cn(
					"rounded-md px-3 py-3 text-body-sm text-ink-muted",
					cardGround,
				)}
				data-orphan-ask-settled={settled}
			>
				{askStatusWord(
					/* A row status this build has no word for reads as unknown, never a crash. */
					settled in ASK_STATUS_COPY ? (settled as AskStatus) : "unknown",
				)}
			</output>
		);
	return (
		<div
			className={cn("flex flex-col gap-2 rounded-md px-3 py-3", cardGround)}
			data-orphan-ask={askId}
		>
			<p id={reasonId} className="text-body-sm text-ink-muted">
				{t("ui.notifications.detail.deleted.send_withheld")}
			</p>
			<div className="flex flex-wrap items-center gap-2">
				{/*
				 * Tonal, not the panel's primary: a withheld primary kept its green
				 * fill under `text-ink-disabled` and read as the live default action.
				 */}
				<Button
					variant="tonal"
					size="sm"
					aria-disabled
					aria-describedby={reasonId}
					className="text-ink-disabled hover:bg-sunken active:bg-sunken"
					title={t("ui.notifications.detail.deleted.send_withheld")}
					data-orphan-ask-send=""
					onClick={() => {}}
				>
					{t("ui.chat.asks.send_answer")}
				</Button>
				<Button
					variant="tonal"
					size="sm"
					aria-disabled={busy || undefined}
					className={
						busy
							? "text-ink-disabled hover:bg-sunken active:bg-sunken"
							: undefined
					}
					data-orphan-ask-decline=""
					onClick={() => {
						if (busy) return;
						run({
							askId,
							kind: "declined",
							send: () =>
								declineQueuedAsk(
									{ taskId: askId, sessionId, lock },
									(request) => desktopResult(request),
								),
						});
					}}
				>
					{t("ui.chat.asks.decline")}
				</Button>
				<Button
					variant="ghost"
					size="sm"
					aria-disabled={busy || undefined}
					className={cn(
						"font-normal",
						busy
							? "text-ink-disabled hover:bg-transparent hover:text-ink-disabled active:bg-transparent active:text-ink-disabled"
							: "text-ink-muted hover:bg-row-hover hover:text-ink",
					)}
					data-orphan-ask-dismiss=""
					onClick={() => {
						if (busy) return;
						/*
						 * `moot`, not a chooser: with the conversation gone there is no chat the
						 * answer could have been given in, so `answered_in_chat` cannot be true.
						 */
						run({
							askId,
							kind: "dismissed",
							reason: "moot",
							send: () =>
								dismissQueuedAsk(
									{ taskId: askId, reason: "moot", sessionId, lock },
									(request) => desktopResult(request),
								),
						});
					}}
				>
					<X aria-hidden="true" />
					{t("ui.notifications.row.dismiss")}
				</Button>
			</div>
			{outcome?.refused ? (
				<Alert variant="danger" role="alert" data-orphan-ask-refused="">
					{outcome.refused}
				</Alert>
			) : null}
		</div>
	);
};

/*
 * ONE SPELLING OF AN ITEM'S PAGE ADDRESS, for every surface that opens the
 * Notifications page on one item (the page's own rows, the drawer's "Open in
 * Notifications"). Encoded: an ask's id is `ask:<session>:<askId>`, and a raw
 * `:`/`/`/`%` in a route segment is the router's to interpret, not the id's.
 * The router decodes the segment again, so `useParams` hands back the raw id.
 */
export const notificationPath = (id: string): string =>
	`/notifications/${encodeURIComponent(id)}`;

/*
 * "Copy link" from any detail, page or drawer: one behaviour, one receipt.
 * Kept byte-for-byte what the page has always copied (the raw id) - changing
 * the copied text is not this helper's decision.
 */
export const copyNotificationLink = (item: DesktopNotificationItem): void => {
	void navigator.clipboard
		?.writeText(`/notifications/${item.id}`)
		.then(() => showSuccessToast(t("ui.notifications.toast.copied")));
};

/*
 * AN ANSWERED ASK REFRESHES FACTS, NOT WINDOWS (code round 8, N1). Shared by the
 * page and the drawer so an answer from either detail refreshes the same reads.
 * `notificationKeys.all` also reached the reel's and the drawer's scroll windows,
 * so answering from the detail re-walked every loaded page. The ask's effects
 * live in page one's facts (the `waiting` group), each conversation's facts, the
 * rail's count (`waiting_count`), and the open detail's own `asks` - the asks
 * have no query of their own here; the detail read carries them.
 */
export const refreshAfterAskSettled = (
	client: QueryClient,
	detailId: string,
): void => {
	void client.invalidateQueries({ queryKey: notificationKeys.factsRoot });
	void client.invalidateQueries({ queryKey: notificationKeys.sessionFactsAll });
	void client.invalidateQueries({ queryKey: notificationKeys.count });
	void client.invalidateQueries({
		queryKey: notificationKeys.detail(detailId),
	});
};

/**
 * OPENING A DETAIL IS AN EXPLICIT READ (contract § 6.4, design § 17.3),
 * token-bound to the revision the detail rendered. Once per detail opening,
 * NOT per revision: a keyed update arriving while the pane is open is not
 * proof the new content was seen. It stays unread until a fresh explicit
 * action or an item-specific transcript receipt (presence refinement).
 *
 * ONE RULE FOR EVERY SURFACE THAT OPENS A DETAIL. The page owned this as an
 * inline effect; the conversation drawer opens the same pane, and a second copy
 * of the rule is how the two would drift (the drawer marking on click while the
 * page marks on the rendered revision, say). `openId` is what the surface has
 * open (null when none); `item` is the DETAIL READ's row, never the list's, so
 * the token is the revision the pane actually drew. `markRead` is the surface's
 * own write - the page's quiet `write.mutate`, which the drawer reuses.
 */
export function useOpenedDetailRead(
	openId: string | null,
	item: DesktopNotificationItem | undefined,
	writesPaused: boolean,
	markRead: (item: DesktopNotificationItem) => void,
): void {
	const explicitRead = useRef<string | null>(null);
	/* The latest write, read at fire time: the mutation object is a new value on
	   every state change and must not re-arm the once-per-opening guard. */
	const markReadRef = useRef(markRead);
	markReadRef.current = markRead;
	useEffect(() => {
		if (!openId) {
			explicitRead.current = null;
			return;
		}
		if (!item || item.id !== openId || explicitRead.current === item.id) return;
		explicitRead.current = item.id;
		if (item.read || item.dismissed || writesPaused) return;
		markReadRef.current(item);
	}, [openId, item, writesPaused]);
}
