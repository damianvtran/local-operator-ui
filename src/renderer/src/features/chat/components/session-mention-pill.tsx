import { USER_CONTENT_CLASS } from "@shared/analytics/autocapture-privacy";
import { SpinningLoader } from "@shared/components/common/spinning-loader";
import {
	Badge,
	type BadgeProps,
	HoverCard,
	HoverCardContent,
	type HoverCardContentProps,
	HoverCardTrigger,
} from "@shared/components/ui";
import { useHomeDirectory } from "@shared/hooks/use-home-directory";
import { formatRelativeTime, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import {
	type PillOpenedListener,
	allocateInlinePillId,
	notifyInlinePillOpened,
	subscribeInlinePillOpened,
} from "@shared/lib/inline-pill-hover-coordinator";
import { cn } from "@shared/lib/utils";
import {
	type CanonicalSessionRow,
	useCanonicalSessionsStore,
} from "@shared/store/canonical-sessions-store";
import { formatDirectory } from "@shared/utils/path-utils";
import { showErrorToast } from "@shared/utils/toast-manager";
import {
	Archive,
	Check,
	CircleAlert,
	Clock,
	Copy,
	EqualApproximately,
	HelpCircle,
	Hourglass,
	type LucideIcon,
	MessageCircleQuestion,
	MessageSquare,
	ShieldAlert,
	WifiOff,
} from "lucide-react";
import type {
	FC,
	FocusEvent as ReactFocusEvent,
	KeyboardEvent as ReactKeyboardEvent,
	MouseEvent as ReactMouseEvent,
	RefObject,
} from "react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { peerLinkDownLabel } from "../../mesh/peer-presence";
import { rowTimeMs } from "../chat-list-sections";
import { remoteDeviceLabel } from "../chat-remote";
import { backgroundWorkClause } from "../chat-session-subagents";
import { temporaryInfo } from "../chat-temporary";
import {
	type SessionNavigator,
	useSessionNavigator,
} from "../context/session-navigator-context";
import { resolveSessionMentionLabel } from "../lib/session-mentions";
import { selectionTouches } from "../utils/link-open";
import {
	sessionStatusMark,
	statusLabelText,
	statusSpokenText,
	withQueuedAskStatus,
} from "./chat-session-status";

const COPY_FEEDBACK_MS = 1500;

export type SessionMentionPillState =
	| "running"
	| "waiting"
	| "approval"
	| "answer"
	| "error"
	| "wedged"
	| "link-down"
	| "reconnecting"
	| "uncertain"
	| "unread"
	| "scheduled"
	| "archived"
	| "idle"
	| "unresolved";

type SessionMentionStatusView = {
	state: SessionMentionPillState;
	Icon: LucideIcon | typeof SpinningLoader | null;
	ink: string;
	unreadDot: boolean;
	badgeLabel: string;
	badgeVariant: NonNullable<BadgeProps["variant"]>;
	spokenStatus: string | null;
};

/**
 * Derive the compact inline status glyph, semantic state attribute, hover-card
 * badge, and accessible spoken status from a live `CanonicalSessionRow` (or
 * its absence). Reuses `sessionStatusMark`, `statusLabelText`, and
 * `statusSpokenText` so inline mentions stay strictly consistent with the chat
 * sidebar without re-implementing status precedence.
 */
export function resolveSessionMentionStatus(
	row: CanonicalSessionRow | undefined,
	nowSeconds: number,
): SessionMentionStatusView {
	if (!row) {
		return {
			state: "unresolved",
			Icon: MessageSquare,
			ink: "text-ink-dim",
			unreadDot: false,
			badgeLabel: t("ui.chat.pickers.info_model.session"),
			badgeVariant: "neutral",
			spokenStatus: null,
		};
	}

	const normalizedRow = withQueuedAskStatus(row);
	const mark = sessionStatusMark(normalizedRow, "row");
	const baseSpoken = statusSpokenText(normalizedRow, nowSeconds, mark);
	const spokenStatus =
		normalizedRow.archived === true
			? `${baseSpoken}${t("ui.chat.sidebar.row.archived_suffix")}`
			: baseSpoken;
	const wireStatusLabel = statusLabelText(normalizedRow)?.trim() || null;

	if (mark.uncertainLabel) {
		return {
			state: "uncertain",
			Icon: HelpCircle,
			ink: "text-ink-dim",
			unreadDot: false,
			badgeLabel: mark.uncertainLabel,
			badgeVariant: "neutral",
			spokenStatus,
		};
	}
	if (mark.linkDown) {
		return {
			state: mark.reconnecting ? "reconnecting" : "link-down",
			Icon: WifiOff,
			ink: mark.reconnecting ? "text-ink-dim" : "text-warning",
			unreadDot: false,
			badgeLabel: peerLinkDownLabel(normalizedRow, nowSeconds),
			badgeVariant: mark.reconnecting ? "neutral" : "warning",
			spokenStatus,
		};
	}
	if (mark.code === "approval") {
		return {
			state: "approval",
			Icon: ShieldAlert,
			ink: "text-warning",
			unreadDot: false,
			badgeLabel:
				wireStatusLabel ||
				t("ui.settings.integrations.integration_model.needs_attention"),
			badgeVariant: "warning",
			spokenStatus,
		};
	}
	if (mark.code === "answer") {
		return {
			state: "answer",
			Icon: MessageCircleQuestion,
			ink: "text-warning",
			unreadDot: false,
			badgeLabel:
				wireStatusLabel ||
				t("ui.settings.integrations.integration_model.needs_attention"),
			badgeVariant: "warning",
			spokenStatus,
		};
	}
	if (mark.code === "error") {
		return {
			state: "error",
			Icon: CircleAlert,
			ink: "text-danger",
			unreadDot: false,
			badgeLabel:
				wireStatusLabel || t("ui.chat.canonical.notice.stopped_with_error"),
			badgeVariant: "danger",
			spokenStatus,
		};
	}
	if (mark.code === "wedged") {
		return {
			state: "wedged",
			Icon: EqualApproximately,
			ink: "text-warning",
			unreadDot: false,
			badgeLabel:
				wireStatusLabel ||
				t("ui.settings.integrations.integration_model.needs_attention"),
			badgeVariant: "warning",
			spokenStatus,
		};
	}
	if (mark.code === "busy") {
		return {
			state: "running",
			Icon: SpinningLoader,
			ink: "text-ink-muted",
			unreadDot: false,
			badgeLabel: wireStatusLabel || t("ui.chat.voice.phase_working"),
			badgeVariant: "info",
			spokenStatus,
		};
	}
	if (mark.code === "waiting") {
		return {
			state: "waiting",
			Icon: Hourglass,
			ink: "text-ink-muted",
			unreadDot: false,
			badgeLabel: wireStatusLabel || t("ui.chat.sidebar.row.recent"),
			badgeVariant: "neutral",
			spokenStatus,
		};
	}
	if (mark.backgroundWork || mark.code === "delegating") {
		return {
			state: "running",
			Icon: SpinningLoader,
			ink: "text-ink-muted",
			unreadDot: false,
			badgeLabel:
				backgroundWorkClause(normalizedRow) ||
				wireStatusLabel ||
				t("ui.chat.voice.phase_working"),
			badgeVariant: "info",
			spokenStatus,
		};
	}
	if (mark.unreadDot) {
		return {
			state: "unread",
			Icon: null,
			ink: "text-ink-muted",
			unreadDot: true,
			badgeLabel: t("ui.chat.sidebar_view.section.unread"),
			badgeVariant: "accent",
			spokenStatus,
		};
	}
	if (mark.code === "scheduled") {
		return {
			state: "scheduled",
			Icon: Clock,
			ink: "text-ink-dim",
			unreadDot: false,
			badgeLabel: wireStatusLabel || t("ui.chat.sidebar.row.recent"),
			badgeVariant: "neutral",
			spokenStatus,
		};
	}
	if (normalizedRow.archived === true) {
		return {
			state: "archived",
			Icon: Archive,
			ink: "text-ink-dim",
			unreadDot: false,
			badgeLabel: t("ui.chat.header.archived"),
			badgeVariant: "neutral",
			spokenStatus,
		};
	}
	return {
		state: "idle",
		Icon: MessageSquare,
		ink: "text-ink-dim",
		unreadDot: false,
		badgeLabel: wireStatusLabel || t("ui.chat.sidebar.row.recent"),
		badgeVariant: "neutral",
		spokenStatus,
	};
}

function formatUpdatedRelative(
	row: CanonicalSessionRow | undefined,
	nowMs: number,
): string | null {
	if (!row) return null;
	const atMs = rowTimeMs(row, "active");
	if (atMs === null) return null;
	const minutes = Math.floor(Math.max(0, nowMs - atMs) / 60_000);
	if (minutes < 1) return formatRelativeTime(0, "second", { numeric: "auto" });
	if (minutes < 60) return formatRelativeTime(-minutes, "minute");
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return formatRelativeTime(-hours, "hour");
	const days = Math.floor(hours / 24);
	if (days < 7) return formatRelativeTime(-days, "day");
	if (days < 365) return formatRelativeTime(-Math.floor(days / 7), "week");
	return formatRelativeTime(-Math.floor(days / 365), "year");
}

async function copySessionIdToClipboard(sessionId: string): Promise<boolean> {
	try {
		if (!navigator.clipboard?.writeText) {
			throw new Error("Clipboard API unavailable");
		}
		await navigator.clipboard.writeText(sessionId);
		return true;
	} catch (error) {
		console.error("Failed to copy session ID: ", error);
		showErrorToast(t("ui.notices.sessions.id_copy_failed"));
		return false;
	}
}

function StatusGlyph({
	status,
	size,
}: {
	status: SessionMentionStatusView;
	size: "pill" | "card";
}) {
	if (status.unreadDot) {
		return (
			<span
				aria-hidden="true"
				data-unread-dot=""
				className={cn(
					"inline-flex shrink-0 items-center justify-center",
					size === "pill" ? "size-3 self-center" : "size-3.5",
				)}
			>
				<span
					className={cn(
						"size-1.5 rounded-full bg-accent forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none",
					)}
				/>
			</span>
		);
	}
	const Icon = status.Icon;
	if (!Icon) return null;
	return (
		<Icon
			className={cn(
				"shrink-0 forced-colors:text-[CanvasText]",
				size === "pill" ? "size-3 self-center" : "size-3.5",
				status.ink,
			)}
			aria-hidden={true}
		/>
	);
}

/**
 * Lazily mounted hover-card body: only constructed while the Radix HoverCard is
 * open so idle inline pills in a long transcript never subscribe to
 * `useHomeDirectory()` or format paths/relative timestamps until hovered.
 */
const SessionMentionHoverBody: FC<{
	sessionId: string;
	label: string;
	row: CanonicalSessionRow | undefined;
	status: SessionMentionStatusView;
	copied: boolean;
	onCopy: () => void;
	copyButtonRef: RefObject<HTMLButtonElement>;
}> = ({ sessionId, label, row, status, copied, onCopy, copyButtonRef }) => {
	const homeDirectory = useHomeDirectory();
	const temporaryEnabled = useCanonicalSessionsStore((s) => s.temporaryChats);
	const nowMs = Date.now();
	const team = row?.binding?.team?.trim() || null;
	const agent = row?.binding?.agent?.trim() || null;
	const rawCwd = typeof row?.cwd === "string" ? row.cwd.trim() : "";
	const folder = rawCwd ? formatDirectory(rawCwd, homeDirectory) : null;
	const updated = formatUpdatedRelative(row, nowMs);
	const remoteDevice =
		row?.locality === "remote" ? remoteDeviceLabel(row) : null;
	const showArchivedTag = row?.archived === true && status.state !== "archived";
	const showTemporaryTag = temporaryInfo(row, temporaryEnabled) !== null;
	const preview =
		typeof row?.preview === "string" && row.preview.trim() !== ""
			? row.preview.trim()
			: null;
	const copyLabel = copied
		? t("ui.common.actions.copied")
		: t("ui.chat.header.copy_id");

	return (
		<>
			{/* Two-tier header mirroring `CodeRequestPill`: utility row (glyph, unified badges, Copy ID) above full-width title so long localized status badges never crush the session title. */}
			<div className={cn("flex items-start gap-1.5")}>
				<span className={cn("inline-flex h-6 shrink-0 items-center")}>
					<StatusGlyph status={status} size="card" />
				</span>
				<div
					className={cn(
						"flex min-h-6 min-w-0 flex-1 flex-wrap items-center gap-1.5",
					)}
				>
					<Badge variant={status.badgeVariant} shape="rounded">
						{status.badgeLabel}
					</Badge>
					{showArchivedTag && (
						<Badge variant="neutral" shape="rounded">
							{t("ui.chat.header.archived")}
						</Badge>
					)}
					{showTemporaryTag && (
						<Badge variant="neutral" shape="rounded">
							{t("ui.chat.header.temporary")}
						</Badge>
					)}
				</div>
				<button
					ref={copyButtonRef}
					type="button"
					onClick={onCopy}
					aria-label={copyLabel}
					title={copyLabel}
					className={cn(
						"inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-ink-dim transition-colors duration-fast hover:bg-surface hover:text-ink focus-visible:outline-offset-1!",
					)}
				>
					{copied ? (
						<Check className={cn("size-3.5 text-success")} aria-hidden={true} />
					) : (
						<Copy className={cn("size-3.5")} aria-hidden={true} />
					)}
				</button>
			</div>

			<p
				dir="auto"
				className={cn(
					"mt-1.5 line-clamp-3 break-words text-body-sm font-semibold text-ink",
					USER_CONTENT_CLASS,
				)}
			>
				{label}
			</p>

			<dl
				className={cn(
					"mt-2 grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-meta",
				)}
			>
				{team && (
					<>
						<dt className={cn("text-ink-dim")}>
							{t("ui.chat.session_mention.team")}
						</dt>
						<dd
							dir="auto"
							className={cn(
								"min-w-0 truncate text-ink-muted",
								USER_CONTENT_CLASS,
							)}
							title={team}
						>
							{team}
						</dd>
					</>
				)}
				{agent && (
					<>
						<dt className={cn("text-ink-dim")}>
							{t("ui.chat.session_mention.agent")}
						</dt>
						<dd
							dir="auto"
							className={cn(
								"min-w-0 truncate text-ink-muted",
								USER_CONTENT_CLASS,
							)}
							title={agent}
						>
							{agent}
						</dd>
					</>
				)}
				{folder && (
					<>
						<dt className={cn("text-ink-dim")}>
							{t("ui.chat.session_mention.folder")}
						</dt>
						<dd
							dir="ltr"
							className={cn(
								"min-w-0 truncate font-mono text-mono-sm text-ink-muted",
								USER_CONTENT_CLASS,
							)}
							title={folder}
						>
							{folder}
						</dd>
					</>
				)}
				{updated && (
					<>
						<dt className={cn("text-ink-dim")}>
							{t("ui.chat.session_mention.updated")}
						</dt>
						<dd className={cn("min-w-0 truncate text-ink-muted")}>{updated}</dd>
					</>
				)}
				{remoteDevice && (
					<>
						<dt className={cn("text-ink-dim")}>
							{t("ui.chat.session_mention.device")}
						</dt>
						<dd
							dir="auto"
							className={cn(
								"min-w-0 truncate text-ink-muted",
								USER_CONTENT_CLASS,
							)}
							title={remoteDevice}
						>
							{remoteDevice}
						</dd>
					</>
				)}
				<dt className={cn("text-ink-dim")}>
					{t("ui.chat.session_mention.session_id")}
				</dt>
				<dd
					dir="ltr"
					className={cn("min-w-0 truncate font-mono text-mono-sm text-ink-dim")}
					title={sessionId}
				>
					{sessionId}
				</dd>
			</dl>

			{preview && (
				<>
					<div className={cn("my-2 h-px divider-inset")} aria-hidden="true" />
					<p
						dir="auto"
						className={cn(
							"line-clamp-2 text-meta text-ink-muted",
							USER_CONTENT_CLASS,
						)}
					>
						{preview}
					</p>
				</>
			)}

			{!row && (
				<p className={cn("mt-2 text-meta text-ink-dim")}>
					{t("ui.chat.session_mention.click_to_open")}
				</p>
			)}
		</>
	);
};

export type SessionMentionPillProps = {
	sessionId: string;
	fallbackLabel?: string;
	/**
	 * Optional direct navigation callback for isolated stories/tests. Production
	 * markdown surfaces supply this through `SessionNavigatorProvider`.
	 */
	onNavigate?: SessionNavigator;
	side?: HoverCardContentProps["side"];
	align?: HoverCardContentProps["align"];
	sideOffset?: number;
	/**
	 * Optional controlled open state for stories/tests that capture the preview
	 * card directly; omitted in production so Radix manages hover + focus and
	 * scroll dismissal closes any open card.
	 */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
};

/**
 * Inline session-mention pill (`[Session Name](session://<session_id>)`) with
 * live status and a lazily mounted hover preview card.
 *
 * GEOMETRY. Matches `CodeRequestPill`'s 18px outer height (`12px text-meta
 * leading-none` + `2px` top/bottom padding + `1px` top/bottom border) with
 * zero outer margin, `align-baseline`, and `max-w-[14rem]` truncation so it
 * sits inside markdown prose lines without inflating line height.
 *
 * PERFORMANCE. Subscribes strictly via `s.sessionsById[sessionId]` (O(1)
 * lookup, zero per-pill API fetches, zero re-renders on unrelated session
 * updates) and defers hover-card body mounting until open.
 *
 * NO `data-lo-kind` / `data-lo-target`. Omitting those attributes keeps the
 * pill out of `LinkToolkit`'s `[data-lo-kind]` selector so the hover preview
 * card and the link action toolbar never collide on the same anchor.
 */
const SessionMentionPillInner: FC<SessionMentionPillProps> = ({
	sessionId,
	fallbackLabel,
	onNavigate,
	side = "top",
	align = "start",
	sideOffset = 6,
	open: controlledOpen,
	onOpenChange,
}) => {
	useI18nLocale();
	const row = useCanonicalSessionsStore((s) => s.sessionsById[sessionId]);
	const contextNavigator = useSessionNavigator();
	const navigate = onNavigate ?? contextNavigator;

	const [internalOpen, setInternalOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const mountedRef = useRef(true);
	const triggerRef = useRef<HTMLAnchorElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const copyButtonRef = useRef<HTMLButtonElement>(null);
	const suppressNextFocusOpenRef = useRef(false);
	const pillIdRef = useRef<number | null>(null);
	if (pillIdRef.current === null) {
		pillIdRef.current = allocateInlinePillId();
	}

	const isOpen = controlledOpen ?? internalOpen;
	const handleOpenChange = useCallback(
		(next: boolean) => {
			if (controlledOpen === undefined) {
				setInternalOpen(next);
				if (next && pillIdRef.current !== null) {
					notifyInlinePillOpened(pillIdRef.current);
				}
			}
			onOpenChange?.(next);
		},
		[controlledOpen, onOpenChange],
	);

	// Close this uncontrolled hover card whenever another inline pill opens.
	useEffect(() => {
		if (!isOpen || controlledOpen !== undefined) return;
		const myId = pillIdRef.current;
		const onOtherOpened: PillOpenedListener = (openedId) => {
			if (openedId !== myId) {
				handleOpenChange(false);
			}
		};
		return subscribeInlinePillOpened(onOtherOpened);
	}, [isOpen, controlledOpen, handleOpenChange]);

	// Capture-phase scroll dismissal so no floating preview is stranded on scroll.
	useEffect(() => {
		if (!isOpen || controlledOpen !== undefined) return;
		const dismissOnScroll = () => handleOpenChange(false);
		window.addEventListener("scroll", dismissOnScroll, {
			capture: true,
			passive: true,
		});
		return () => {
			window.removeEventListener("scroll", dismissOnScroll, { capture: true });
		};
	}, [isOpen, controlledOpen, handleOpenChange]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (copyTimerRef.current !== null) {
				clearTimeout(copyTimerRef.current);
				copyTimerRef.current = null;
			}
		};
	}, []);

	const handleCopy = useCallback(() => {
		void copySessionIdToClipboard(sessionId).then((ok) => {
			if (!ok || !mountedRef.current) return;
			setCopied(true);
			if (copyTimerRef.current !== null) {
				clearTimeout(copyTimerRef.current);
			}
			copyTimerRef.current = setTimeout(() => {
				if (!mountedRef.current) return;
				setCopied(false);
				copyTimerRef.current = null;
			}, COPY_FEEDBACK_MS);
		});
	}, [sessionId]);

	const handleAnchorClick = useCallback(
		(event: ReactMouseEvent<HTMLAnchorElement>) => {
			event.preventDefault();
			if (selectionTouches(event.currentTarget)) return;
			if (controlledOpen === undefined && isOpen) {
				handleOpenChange(false);
			}
			navigate?.(sessionId);
		},
		[controlledOpen, isOpen, handleOpenChange, navigate, sessionId],
	);

	const handleTriggerKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			if (
				(event.metaKey || event.ctrlKey) &&
				!event.altKey &&
				!event.shiftKey &&
				event.key.toLowerCase() === "c" &&
				(window.getSelection()?.toString() ?? "") === ""
			) {
				event.preventDefault();
				handleCopy();
				return;
			}
			if (isOpen && event.key === "ArrowDown") {
				event.preventDefault();
				copyButtonRef.current?.focus();
			}
		},
		[handleCopy, isOpen],
	);

	const handleTriggerFocus = useCallback(
		(event: ReactFocusEvent<HTMLElement>) => {
			if (suppressNextFocusOpenRef.current) {
				suppressNextFocusOpenRef.current = false;
				event.preventDefault();
			}
		},
		[],
	);

	const handleTriggerBlur = useCallback(
		(event: ReactFocusEvent<HTMLElement>) => {
			const nextTarget = event.relatedTarget as Node | null;
			if (nextTarget && contentRef.current?.contains(nextTarget)) {
				event.preventDefault();
			}
		},
		[],
	);

	const handleContentBlur = useCallback(
		(event: ReactFocusEvent<HTMLDivElement>) => {
			if (controlledOpen !== undefined) return;
			const nextTarget = event.relatedTarget as Node | null;
			if (
				nextTarget &&
				(contentRef.current?.contains(nextTarget) ||
					triggerRef.current?.contains(nextTarget))
			) {
				return;
			}
			handleOpenChange(false);
		},
		[controlledOpen, handleOpenChange],
	);

	// Handle Escape directly on Radix's DismissableLayer capture hook so focus
	// returns cleanly to the trigger pill BEFORE the portaled HoverCard unmounts
	// when focus is currently inside the card (preventing focus from dropping
	// onto `document.body`). Never touch focus when an external control (such as
	// the composer textarea) owns focus while the user pointer-hovers the pill.
	const handleEscapeKeyDown = useCallback(
		(event: KeyboardEvent) => {
			event.preventDefault();
			const trigger = triggerRef.current;
			const focusInsideCard =
				contentRef.current?.contains(document.activeElement) ?? false;
			const needsRefocus = focusInsideCard && trigger !== null;
			if (needsRefocus) {
				suppressNextFocusOpenRef.current = true;
			}
			handleOpenChange(false);
			if (needsRefocus) {
				trigger.focus();
			}
		},
		[handleOpenChange],
	);

	const nowSeconds = row?.link_down ? Date.now() / 1000 : 0;
	const status = resolveSessionMentionStatus(row, nowSeconds);
	const label = resolveSessionMentionLabel(row, fallbackLabel, sessionId);
	const ariaLabel = status.spokenStatus
		? t("ui.chat.session_mention.aria_with_status", {
				title: label,
				status: status.spokenStatus,
			})
		: t("ui.chat.session_mention.aria_fallback", { title: label });

	return (
		<>
			<HoverCard open={isOpen} onOpenChange={handleOpenChange}>
				<HoverCardTrigger
					asChild
					ref={triggerRef}
					onKeyDown={handleTriggerKeyDown}
					onFocus={handleTriggerFocus}
					onBlur={handleTriggerBlur}
				>
					<a
						href={`#/chat/${encodeURIComponent(sessionId)}`}
						draggable={false}
						data-lo-session-pill=""
						data-session-state={status.state}
						aria-label={ariaLabel}
						onClick={handleAnchorClick}
						className={cn(
							"lo-session-pill mx-0 inline-flex min-w-0 max-w-[min(14rem,100%)] items-baseline gap-1 align-baseline whitespace-nowrap rounded-full border border-hairline bg-elevated px-1.5 py-[2px] text-meta font-medium leading-none text-ink transition-colors duration-fast hover:border-hairline-strong hover:bg-row-hover forced-colors:outline forced-colors:outline-1 focus-visible:outline-offset-1!",
						)}
					>
						<StatusGlyph status={status} size="pill" />
						<span
							dir="auto"
							className={cn("min-w-0 truncate", USER_CONTENT_CLASS)}
						>
							{label}
						</span>
					</a>
				</HoverCardTrigger>
				<HoverCardContent
					ref={contentRef}
					side={side}
					align={align}
					sideOffset={sideOffset}
					onBlur={handleContentBlur}
					onEscapeKeyDown={handleEscapeKeyDown}
				>
					{isOpen ? (
						<SessionMentionHoverBody
							sessionId={sessionId}
							label={label}
							row={row}
							status={status}
							copied={copied}
							onCopy={handleCopy}
							copyButtonRef={copyButtonRef}
						/>
					) : null}
				</HoverCardContent>
			</HoverCard>
			<span className={cn("sr-only")} aria-live="polite">
				{copied ? t("ui.common.actions.copied") : ""}
			</span>
		</>
	);
};

export const SessionMentionPill = memo(SessionMentionPillInner);
SessionMentionPill.displayName = "SessionMentionPill";
