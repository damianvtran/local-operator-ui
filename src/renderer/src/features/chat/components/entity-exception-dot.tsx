import { hubAutoPushUnavailableText } from "@features/agents/components/hub-link-policy-controls";
import { hubLinkView } from "@features/agents/hub-link-adapter";
import {
	hubDirectionStateText,
	hubFailureReasonText,
	hubReasonText,
	hubUnresolvedDetailText,
} from "@features/agents/hub-link-copy";
import { hubLinkSourceLabel } from "@features/agents/hub-link-source";
import {
	type HubLinkMarkView,
	hubLinkMark,
} from "@features/agents/hub-link-view";
import { hubLinksKey } from "@shared/api/local-operator/hub-link-hooks";
import {
	type HubLink,
	type HubUnresolvedLink,
	baselineIsKnown,
} from "@shared/api/local-operator/hub-links";
import {
	type HubMark,
	type HubUpdateItem,
	hubAgo,
	hubMarkDetail,
} from "@shared/api/local-operator/hub-updates";
import { Button } from "@shared/components/ui/button";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
} from "@shared/components/ui/popover";
import { Tooltip } from "@shared/components/ui/tooltip";
import {
	type WithoutParams,
	formatDateTime,
	listSeparator,
	t,
} from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { useQueryClient } from "@tanstack/react-query";
import {
	CircleAlert,
	CircleArrowDown,
	CircleHelp,
	LoaderCircle,
} from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";

const POPOVER_COLLISION_PADDING = 8;

/*
 * R3 (review round 1): the keyboard spellings of "open the context menu". The
 * entity row (`chat-sidebar.tsx`, `[data-entity-row]`) opens its action menu on
 * exactly these, and React synthetic events bubble along the React tree -
 * through the popover's portal - so the dot and its popover must stop them.
 */
const isContextMenuKey = (event: ReactKeyboardEvent) =>
	event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");

const MARK_STATE_KEY: Record<string, WithoutParams> = {
	healthy: "ui.hub.links.mark_healthy",
	review: "ui.hub.links.mark_review",
	failed: "ui.hub.links.mark_failed",
	available: "ui.hub.links.mark_available",
	busy: "ui.hub.links.mark_busy",
	applied: "ui.hub.links.mark_applied",
};

const EXCEPTION_PRIORITY: Record<string, number> = {
	failed: 3,
	review: 2,
	available: 1,
};

export type AuthorizedHubMembership = {
	tenant_id: string;
	tenant_name: string;
	status: string;
};

export type EntityExceptionDotProps = {
	entityKey: string;
	kind: "agent" | "team";
	name: string;
	displayName: string;
	restException: "failed" | "warning" | "available";
	linkedOrigins: readonly HubLink[];
	unresolvedOrigins: readonly HubUnresolvedLink[];
	fullHubLinks: boolean;
	hubMark: HubMark | null;
	hubItem: HubUpdateItem | undefined;
	proposal: { count: number; open: () => void } | null;
	/**
	 * Controlled by `ChatSidebar` (one `openExceptionKey` for the whole list) so
	 * opening a second row's dot closes the first, and opening a row's action
	 * menu closes this popover: at most one sidebar dialog at a time (design D1).
	 */
	open: boolean;
	onOpenChange: (open: boolean) => void;
	authorizedMemberships: readonly AuthorizedHubMembership[];
	mayReadMemberships: boolean;
	membershipsFetching: boolean;
	onRefetchMemberships: () => void;
	hubItemsById: boolean;
	legacyNameAmbiguous: boolean;
	hubCanWrite: boolean;
	/**
	 * Why writes are off when `!hubCanWrite` (`useHubMutationSafety`'s
	 * `upgradeMessage`): a disabled Retry/Pull with no reason reads as broken
	 * (design D4).
	 */
	hubUpgradeMessage: string | null;
	hubPending: boolean;
	hubNote?: { message: string; tone: "info" | "error" };
	onRetryOrigin: (link: HubLink) => Promise<void>;
	onApplyOrigin: (link: HubLink) => Promise<void>;
	onPressLegacyMark: () => Promise<void>;
	onResolveUnresolved: () => void;
	onOpenDetail: () => void;
	className?: string;
};

/**
 * When a direction was last checked, as the popover's meta line says it:
 * relative while it is recent ("5 min ago"), the date and time once `hubAgo`
 * stops answering (over a day), nothing when the stamp is missing. A stale
 * snapshot must stay distinguishable from a live failure (operator report
 * 2026-11-11, see `hubMarkFailureDetail`), so the time is never dropped while
 * it is known.
 */
function checkedWhen(timestamp: string | null | undefined): string | null {
	if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return null;
	return (
		hubAgo(timestamp) ??
		formatDateTime(new Date(timestamp), {
			dateStyle: "medium",
			timeStyle: "short",
		})
	);
}

/** The localized sentence for a class this app can name, else null. */
function knownClassSentence(errorClass: string | null | undefined) {
	// `hubReasonText` answers its `fallback` for a class it cannot name.
	return errorClass ? hubReasonText(errorClass, "") || null : null;
}

function autoPushBlocked(link: HubLink, mark: HubLinkMarkView): boolean {
	return (
		mark.direction === "push" &&
		link.policy.auto_push &&
		!link.eligibility.can_auto_push &&
		Boolean(link.eligibility.reason)
	);
}

/** Pull states that mean the hub holds a version this copy has not taken. */
const INCOMING_UPDATE_STATES = new Set(["available", "needs-review"]);

/**
 * The sentence for an incoming update the reader has not taken, by mark kind
 * (the same `ui.hub.updates.detail.*` copy the legacy arm's `hubMarkDetail`
 * speaks), else null.
 *
 * A direction's `classification` (`remote-only`, `both-changed`) is a
 * merge-SHAPE fact, not a refusal reason: `hubReasonText` has no case for it
 * and answers its "This action is paused." fallback, which is false for an
 * update waiting to be taken (Wave 2 review N1). So the shape is named here
 * instead. Order mirrors `hubLinkView`'s `canApply` gate, which checks the
 * baseline before the shape: with no recorded baseline, core cannot know what
 * the reader changed, so that is the decision the reader faces. Only a pull
 * in an update-bearing state says "a newer version is on the hub" - a
 * `missing`/`blocked` review must keep its own state sentence.
 */
function incomingUpdateReason(
	link: HubLink,
	mark: HubLinkMarkView,
): string | null {
	if (mark.direction !== "pull") return null;
	if (!INCOMING_UPDATE_STATES.has(link.pull.state)) return null;
	if (mark.kind === "available") {
		return t(
			link.auto_will_apply
				? "ui.hub.updates.detail.available_auto"
				: "ui.hub.updates.detail.available",
		);
	}
	if (mark.kind !== "review") return null;
	if (!baselineIsKnown(link.baseline_state)) {
		return t("ui.hub.updates.detail.baseline_unknown");
	}
	if (link.pull.classification === "both-changed") {
		return t("ui.hub.updates.detail.needs_decision");
	}
	return null;
}

/**
 * The origin's SPECIFIC reason, or null when only its bare state is known.
 *
 * CLASS FIRST (operator restyle, 2026-12-16): a class this app can name gets
 * its own translated sentence ("Couldn't reach the hub. A retry is
 * scheduled."). Core's scrubbed `safe_message` is untranslated server prose
 * framed as "Reason: ...", so it speaks only for a class the app cannot name.
 * A classification speaks only through a class sentence the app can name or
 * the update copy above - never through `hubReasonText`'s paused fallback.
 */
function originSpecificReason(
	link: HubLink,
	mark: HubLinkMarkView,
): string | null {
	const dirStatus = link[mark.direction];
	const classSentence = knownClassSentence(dirStatus.error_class);
	if (classSentence) return classSentence;
	if (dirStatus.error_class || dirStatus.safe_message?.trim()) {
		return hubFailureReasonText(dirStatus);
	}
	if (autoPushBlocked(link, mark) && link.eligibility.reason) {
		return hubAutoPushUnavailableText(link.eligibility.reason);
	}
	return (
		knownClassSentence(dirStatus.classification) ??
		incomingUpdateReason(link, mark)
	);
}

/** Why one origin needs attention, as one sentence (the popover's reason). */
function originIssueReason(link: HubLink, mark: HubLinkMarkView): string {
	return (
		originSpecificReason(link, mark) ??
		hubDirectionStateText(link[mark.direction])
	);
}

/**
 * The dot's tooltip tail: the same specific reason as the popover, plus
 * freshness. A bare state sentence would only restate the mark already in the
 * label, so a row with no specific reason gets no tail.
 */
function originTooltipDetail(link: HubLink, mark: HubLinkMarkView): string {
	const dirStatus = link[mark.direction];
	const errored = Boolean(
		dirStatus.error_class || dirStatus.safe_message?.trim(),
	);
	const reason = originSpecificReason(link, mark);
	if (!reason) return "";
	const when = errored ? checkedWhen(dirStatus.last_checked_at) : null;
	return when
		? `${reason} ${t("ui.hub.status.last_checked", { time: when })}`
		: reason;
}

/** The popover's one-sentence title for a mark, by kind and direction. */
function issueTitle(markKind: string, direction: "pull" | "push"): string {
	switch (markKind) {
		case "failed":
			return t(
				direction === "pull"
					? "ui.hub.links.incoming_update_failed"
					: "ui.hub.status.failed",
			);
		case "review":
			return t("ui.hub.status.needs_review");
		case "available":
			return t("ui.hub.status.available");
		default:
			return t("ui.chat.sidebar.entity.hub_status", {
				source: t(
					direction === "pull"
						? "ui.hub.links.direction_pull"
						: "ui.hub.links.direction_push",
				),
				state: t(MARK_STATE_KEY[markKind] ?? "ui.hub.links.mark_healthy"),
			});
	}
}

type IssueTone = "failed" | "review" | "unresolved" | "available" | "other";

const toneForMark = (markKind: string): IssueTone =>
	markKind === "failed" || markKind === "review" || markKind === "available"
		? markKind
		: "other";

/**
 * The state's ONE colour carrier (operator restyle): the title and reason stay
 * neutral ink, so a red sentence no longer shouts over its own explanation.
 */
function IssueGlyph({ tone }: { tone: IssueTone }) {
	const Icon =
		tone === "available"
			? CircleArrowDown
			: tone === "unresolved"
				? CircleHelp
				: CircleAlert;
	return (
		<Icon
			aria-hidden="true"
			data-entity-exception-glyph={tone}
			className={cn(
				"mt-0.5 size-4 shrink-0",
				tone === "failed"
					? "text-danger"
					: tone === "available"
						? "text-accent"
						: tone === "other"
							? "text-ink-muted"
							: "text-warning",
			)}
		/>
	);
}

/**
 * Interactive trailing exception dot for sidebar Agent/Team rows.
 *
 * WHY a sibling trailing control rather than an aria-hidden span inside the
 * launcher button: the old span vanished on row hover (under `[>] [⋮]`),
 * erased the team's chat count, and staged a blank draft on click with no way
 * to see what failed. Placing this dot in the row's second grid column keeps
 * the chat count visible in column 1, keeps the dot hoverable/clickable even
 * while the row hover rail is active, and opens a calm issue popover with the
 * exact cause and direct Retry / Pull / Confirm source actions.
 *
 * The button deliberately carries no `hover:bg-row-hover`: the row wrapper owns
 * the hover fill across both grid columns so staged rows keep their selection
 * ground intact under the pointer.
 */
export function EntityExceptionDot({
	entityKey,
	kind,
	name,
	displayName,
	restException,
	linkedOrigins,
	unresolvedOrigins,
	fullHubLinks,
	hubMark,
	hubItem,
	proposal,
	open,
	onOpenChange,
	authorizedMemberships,
	mayReadMemberships,
	membershipsFetching,
	onRefetchMemberships,
	hubItemsById,
	legacyNameAmbiguous,
	hubCanWrite,
	hubUpgradeMessage,
	hubPending,
	hubNote,
	onRetryOrigin,
	onApplyOrigin,
	onPressLegacyMark,
	onResolveUnresolved,
	onOpenDetail,
	className,
}: EntityExceptionDotProps) {
	useI18nLocale();
	const queryClient = useQueryClient();
	const [actionError, setActionError] = useState<string | null>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);
	/*
	 * R2 (review round 1): focus returns to the dot ONLY when the person closed
	 * the popover from the dot's own context - Escape, or pressing the dot
	 * again. An outside click already put focus where the person pointed, and
	 * Manage / Confirm source / Review / a needs-review hand-off navigate, so
	 * pulling focus back to a sidebar dot there yanked it out of where the
	 * person (or the new route) had just put it.
	 */
	const refocusDotOnCloseRef = useRef(false);
	/*
	 * D3 (design round 1): the dot's label must not paint over its own dialog,
	 * and the focus hand-back after Escape must not reopen it either (Radix opens
	 * a tooltip on trigger focus). Held from that hand-back until the dot loses
	 * focus or the pointer leaves it; the next deliberate focus/hover shows it.
	 */
	const [tooltipHeld, setTooltipHeld] = useState(false);
	const panelRef = useRef<HTMLDivElement>(null);
	// Whether the dot was opened from the keyboard (see `onOpenAutoFocus`).
	const openedByKeyboardRef = useRef(false);
	const titleId = useId();
	const sourceUnresolvedId = useId();
	const sourceSignInId = useId();
	const nameId = useId();

	const proposalCount = kind === "agent" ? (proposal?.count ?? 0) : 0;
	const originEntries = linkedOrigins.map((link) => ({
		link,
		mark: hubLinkMark(hubLinkView(link)),
	}));
	const actionableOrigins = originEntries
		.filter((entry) => entry.mark.kind in EXCEPTION_PRIORITY)
		.sort(
			(a, b) =>
				(EXCEPTION_PRIORITY[b.mark.kind] ?? 0) -
				(EXCEPTION_PRIORITY[a.mark.kind] ?? 0),
		);
	const hasLegacyHubException =
		!fullHubLinks &&
		Boolean(hubItem) &&
		Boolean(hubMark && hubMark.kind in EXCEPTION_PRIORITY);
	const hasHubException =
		actionableOrigins.length > 0 ||
		unresolvedOrigins.length > 0 ||
		hasLegacyHubException;
	const proposalOnly =
		kind === "agent" &&
		Boolean(proposal) &&
		proposalCount > 0 &&
		!hasHubException;

	/*
	 * The open key lives in `ChatSidebar`, so a key left set after this row
	 * stops drawing a popover (its exception cleared, it became proposal-only,
	 * or the row unmounted) would reopen the panel by itself the next time the
	 * row drew one. Hand the key back in each of those cases.
	 */
	useEffect(() => {
		if (open && proposalOnly) onOpenChange(false);
	}, [open, proposalOnly, onOpenChange]);
	const latestOpen = useRef({ open, onOpenChange });
	useEffect(() => {
		latestOpen.current = { open, onOpenChange };
	});
	useEffect(
		() => () => {
			if (latestOpen.current.open) latestOpen.current.onOpenChange(false);
		},
		[],
	);

	const dotTone =
		restException === "failed"
			? "bg-danger"
			: restException === "warning"
				? "bg-warning"
				: "bg-ink-muted";

	const buttonBaseClass = cn(
		className,
		"flex size-6 shrink-0 items-center justify-center rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
	);

	/*
	 * R3: the dot sits inside `[data-entity-row]`, whose `onContextMenu` and
	 * `onKeyDown` open the row's action menu. A right-click or ContextMenu /
	 * Shift+F10 on the dot belongs to the dot, so it stops there (and suppresses
	 * the platform menu, as the row itself does).
	 */
	const stopRowContextMenu = {
		onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => {
			event.preventDefault();
			event.stopPropagation();
		},
		onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
			if (!isContextMenuKey(event)) return;
			event.preventDefault();
			event.stopPropagation();
		},
	};
	const releaseTooltipHold = () => setTooltipHeld(false);

	// Agent pending proposals ONLY: open proposal review directly on click,
	// preserving the existing proposal testid and data attributes.
	if (proposalOnly && proposal) {
		const proposalLabel = [
			displayName,
			t("ui.agents.proposals.waiting", { count: proposalCount }),
		].join(listSeparator());
		return (
			<Tooltip
				content={proposalLabel}
				side="top"
				disableHoverableContent
				suppressed={open}
				discardWhileSuppressed
			>
				<button
					type="button"
					data-entity-exception={restException}
					data-testid="profile-proposal-row-badge"
					data-proposal-badge={name}
					aria-label={proposalLabel}
					className={buttonBaseClass}
					{...stopRowContextMenu}
					onClick={(event) => {
						event.stopPropagation();
						proposal.open();
					}}
				>
					<span
						aria-hidden="true"
						className={cn(
							"size-1.5 rounded-full forced-colors:bg-[CanvasText]",
							dotTone,
						)}
					/>
				</button>
			</Tooltip>
		);
	}

	const displayedOrigins =
		actionableOrigins.length > 0 ? actionableOrigins : originEntries;
	const multiOrigin = displayedOrigins.length > 1;
	const unresolvedDetails = [
		...new Set(
			unresolvedOrigins
				.map((row) => hubUnresolvedDetailText(row.detail))
				.filter((text): text is string => text !== null),
		),
	];
	const showsLegacy =
		displayedOrigins.length === 0 &&
		unresolvedOrigins.length === 0 &&
		!fullHubLinks &&
		hubMark !== null &&
		hubItem !== undefined;

	// Build concise plain-language aria-label and tooltip without ever
	// interpolating the literal "Source unavailable" placeholder.
	let ariaLabel: string;
	let tooltipText: string;
	if (displayedOrigins.length > 0) {
		const primary = displayedOrigins[0];
		const primarySource = hubLinkSourceLabel(
			primary.link,
			authorizedMemberships,
		);
		const primaryState = t(
			MARK_STATE_KEY[primary.mark.kind] ?? "ui.hub.links.mark_healthy",
		);
		ariaLabel = [displayName, primarySource, primaryState]
			.filter((part): part is string => Boolean(part))
			.join(listSeparator());
		const detail = originTooltipDetail(primary.link, primary.mark);
		tooltipText = detail
			? `${ariaLabel}${listSeparator()}${detail}`
			: ariaLabel;
	} else if (unresolvedOrigins.length > 0) {
		ariaLabel = t("ui.hub.links.unresolved_mark", { item: displayName });
		const why = unresolvedDetails.join(" ");
		tooltipText = why ? `${ariaLabel} ${why}` : ariaLabel;
	} else if (!fullHubLinks && hubMark && hubItem) {
		const legacySource = t("ui.hub.links.source_label_public");
		const legacyState = t(
			MARK_STATE_KEY[hubMark.kind] ?? "ui.hub.links.mark_healthy",
		);
		ariaLabel = [displayName, legacySource, legacyState].join(listSeparator());
		/*
		 * R1 (review round 1): the sentence comes from the item's CLASS, never from
		 * `last_error`. That field carries the backend's unscrubbed exception text
		 * (tracebacks, internal hosts) and is banned from UI by `hub-updates.ts`
		 * (`hubErrorSentence`), pinned by `scripts/hub-updates.test.mjs`.
		 */
		const detail = hubMarkDetail(hubItem, hubMark);
		tooltipText = detail
			? `${ariaLabel}${listSeparator()}${detail}`
			: ariaLabel;
	} else {
		ariaLabel = displayName;
		tooltipText = displayName;
	}

	const legacyWriteBlocked =
		!hubItemsById && (legacyNameAmbiguous || !name.trim());
	const showsWriteAction = displayedOrigins.some(
		({ mark }) => mark.action === "retry" || mark.action === "apply",
	);
	const legacyRetry =
		showsLegacy && hubMark?.kind === "failed" && hubMark.retryable;
	const legacyPull = showsLegacy && hubMark?.kind === "available";
	// One write gate for both arms: busy, core unable to write (D4), or a
	// name-addressed write that could fan out (R4).
	const writeDisabled = hubPending || !hubCanWrite || legacyWriteBlocked;
	const writesShown = showsLegacy
		? legacyRetry || legacyPull
		: showsWriteAction;

	const refetchSource = () => {
		if (mayReadMemberships) onRefetchMemberships();
		void queryClient.invalidateQueries({ queryKey: hubLinksKey });
	};

	const runAction = async (work: () => Promise<void>) => {
		setActionError(null);
		try {
			await work();
		} catch {
			setActionError(t("ui.hub.links.retry_failed"));
		}
	};

	// Close BEFORE handing off to a route so the panel never lingers over it (R5).
	const closeThen = (next: () => void) => {
		onOpenChange(false);
		next();
	};

	/*
	 * "Minerva private hub · 5 min ago": the compact "source · state" line the
	 * row menu already localizes (`ui.chat.sidebar.entity.hub_status`), so the
	 * middle dot follows the language rather than a literal here. A missing
	 * part drops out with its separator.
	 */
	const joinMeta = (...parts: (string | null)[]) =>
		parts
			.filter((part): part is string => Boolean(part))
			.reduce<string | null>(
				(line, part) =>
					line === null
						? part
						: t("ui.chat.sidebar.entity.hub_status", {
								source: line,
								state: part,
							}),
				null,
			);

	/*
	 * THE HEADER (operator restyle, 2026-12-16: "looks really vibe coded"):
	 * glyph | title / reason / "source · when". No wells, no boxes inside the
	 * box, colour on the glyph only. The item's name is NOT repeated: the row
	 * the panel is anchored to already shows it, and it stays in the dialog's
	 * accessible name through the `sr-only` heading.
	 */
	type Header = {
		tone: IssueTone;
		title: string;
		reason: string | null;
		meta: string | null;
	};
	let header: Header | null = null;
	let unresolvedSource = false;
	if (displayedOrigins.length > 0) {
		const { link, mark } = displayedOrigins[0];
		const title = issueTitle(mark.kind, mark.direction);
		const reason = originIssueReason(link, mark);
		const source = hubLinkSourceLabel(link, authorizedMemberships);
		unresolvedSource = displayedOrigins.some(
			(entry) => !hubLinkSourceLabel(entry.link, authorizedMemberships),
		);
		header = {
			tone: toneForMark(mark.kind),
			title,
			reason: reason && reason !== title ? reason : null,
			// Several origins each get their own "source · state · when" line.
			meta: multiOrigin
				? null
				: joinMeta(source, checkedWhen(link[mark.direction].last_checked_at)),
		};
	} else if (unresolvedOrigins.length > 0) {
		header = {
			tone: "unresolved",
			title: t("ui.hub.links.source_not_confirmed"),
			reason:
				unresolvedDetails.length > 0
					? unresolvedDetails.join(" ")
					: t("ui.hub.links.unresolved_what", { item: displayName }),
			meta: null,
		};
	} else if (showsLegacy && hubMark && hubItem) {
		const title = issueTitle(hubMark.kind, "pull");
		// R1: from the class, never `last_error`.
		const reason =
			knownClassSentence(hubItem.error_class) ??
			hubMarkDetail(hubItem, hubMark);
		header = {
			tone: toneForMark(hubMark.kind),
			title,
			reason: reason && reason !== title ? reason : null,
			meta: joinMeta(
				t("ui.hub.links.source_label_public"),
				checkedWhen(hubItem.last_checked_at),
			),
		};
	}

	const pendingLabel = (
		<>
			<LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" />
			{t("ui.hub.links.retrying")}
		</>
	);
	/*
	 * `data-exception-primary` marks the ONE action a keyboard open lands on;
	 * the first enabled one wins when several origins each carry their own.
	 */
	const originAction = (link: HubLink, mark: HubLinkMarkView) => {
		if (mark.action !== "retry" && mark.action !== "apply") return null;
		return (
			<Button
				variant="tonal"
				size="sm"
				data-exception-primary=""
				className="shrink-0"
				disabled={writeDisabled}
				aria-describedby={titleId}
				onClick={() =>
					void runAction(() =>
						mark.action === "retry" ? onRetryOrigin(link) : onApplyOrigin(link),
					)
				}
			>
				{mark.action === "retry"
					? hubPending
						? pendingLabel
						: t("ui.hub.links.retry_update")
					: t("ui.hub.subscriptions.pull")}
			</Button>
		);
	};

	let primaryAction: ReactNode = null;
	if (displayedOrigins.length > 0 && !multiOrigin) {
		primaryAction = originAction(
			displayedOrigins[0].link,
			displayedOrigins[0].mark,
		);
	} else if (displayedOrigins.length === 0 && unresolvedOrigins.length > 0) {
		primaryAction = (
			<Button
				variant="tonal"
				size="sm"
				data-exception-primary=""
				onClick={() => closeThen(onResolveUnresolved)}
			>
				{t("ui.hub.links.resolve_action")}
			</Button>
		);
	} else if (legacyRetry || legacyPull) {
		/*
		 * R4: the legacy arm addresses the item by NAME, so a display name two
		 * local items share (case-insensitively) on a core without
		 * `hub_items_by_id` would write to both. Same gate, and the same
		 * notice, as the linked arm.
		 */
		primaryAction = (
			<Button
				variant="tonal"
				size="sm"
				data-exception-primary=""
				disabled={writeDisabled}
				aria-describedby={titleId}
				onClick={() => {
					if (writeDisabled) return;
					void runAction(onPressLegacyMark);
				}}
			>
				{legacyRetry
					? hubPending
						? pendingLabel
						: t("ui.hub.links.retry_update")
					: t("ui.hub.subscriptions.pull")}
			</Button>
		);
	}
	const hasPrimary =
		primaryAction !== null || (multiOrigin && showsWriteAction);

	/*
	 * The secondary action. A pending proposal's "Review in Agents" takes
	 * Manage's place: both land on this agent's page, and the panel keeps two
	 * actions at most. With no Retry/Pull to offer (a review, say), it is the
	 * panel's next step, so it takes the primary's tonal weight.
	 */
	const proposalReview =
		kind === "agent" && proposal && proposalCount > 0 ? proposal : null;
	const showsManage = displayedOrigins.length > 0 || showsLegacy;
	const secondaryAction =
		proposalReview || showsManage ? (
			<Button
				variant={hasPrimary ? "ghost" : "tonal"}
				size="sm"
				data-exception-primary={hasPrimary ? undefined : ""}
				aria-label={
					proposalReview
						? [
								t("ui.agents.proposals.review"),
								t("ui.agents.proposals.waiting", { count: proposalCount }),
							].join(listSeparator())
						: undefined
				}
				onClick={() =>
					closeThen(proposalReview ? proposalReview.open : onOpenDetail)
				}
			>
				{proposalReview
					? t("ui.agents.proposals.review")
					: t(
							kind === "team"
								? "ui.chat.sidebar.entity.manage_team"
								: "ui.chat.sidebar.entity.manage_agent",
						)}
			</Button>
		) : null;

	/*
	 * ONE notice line above the actions, most urgent first: a press that
	 * failed (an alert), why writes are blocked (duplicate name on an old
	 * core, R4; core too old or not attached, D4), else the last press's
	 * answer (R5: an `info` note like "Already up to date." was dropped
	 * before, so a press that changed nothing looked like it did nothing).
	 */
	const errorNote =
		actionError ?? (hubNote?.tone === "error" ? hubNote.message : null);
	let notice: ReactNode = null;
	if (errorNote) {
		notice = (
			<p role="alert" className="text-meta text-danger">
				{errorNote}
			</p>
		);
	} else if (writesShown && legacyWriteBlocked) {
		notice = (
			<output
				data-hub-legacy-blocked=""
				className="block text-meta text-ink-muted"
			>
				{[
					legacyNameAmbiguous ? t("ui.hub.links.name_ambiguous") : null,
					t("ui.hub.links.legacy_retry_unverified"),
				]
					.filter(Boolean)
					.join(" ")}
			</output>
		);
	} else if (writesShown && !hubCanWrite && hubUpgradeMessage) {
		notice = (
			<output
				data-hub-write-unavailable=""
				className="block text-meta text-ink-muted"
			>
				{hubUpgradeMessage}
			</output>
		);
	} else if (hubNote) {
		notice = (
			<output
				data-hub-action-note=""
				className="block text-meta text-ink-muted"
			>
				{hubNote.message}
			</output>
		);
	}

	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			<Tooltip
				content={tooltipText}
				side="top"
				disableHoverableContent
				suppressed={open || tooltipHeld}
				discardWhileSuppressed
			>
				<PopoverAnchor asChild>
					<button
						ref={buttonRef}
						type="button"
						data-entity-exception={restException}
						data-testid={
							proposalCount > 0 ? "profile-proposal-row-badge" : undefined
						}
						data-proposal-badge={proposalCount > 0 ? name : undefined}
						aria-label={ariaLabel}
						aria-haspopup="dialog"
						aria-expanded={open}
						className={buttonBaseClass}
						{...stopRowContextMenu}
						onBlur={releaseTooltipHold}
						onPointerLeave={releaseTooltipHold}
						onClick={(event) => {
							event.stopPropagation();
							// `detail` is 0 for a click synthesized from Enter/Space.
							openedByKeyboardRef.current = event.detail === 0;
							if (open) refocusDotOnCloseRef.current = true;
							onOpenChange(!open);
						}}
					>
						<span
							aria-hidden="true"
							className={cn(
								"size-1.5 rounded-full forced-colors:bg-[CanvasText]",
								dotTone,
							)}
						/>
					</button>
				</PopoverAnchor>
			</Tooltip>
			<PopoverContent
				ref={panelRef}
				tabIndex={-1}
				side="right"
				align="start"
				avoidCollisions
				collisionPadding={POPOVER_COLLISION_PADDING}
				aria-labelledby={header ? `${nameId} ${titleId}` : nameId}
				data-entity-exception-popover={entityKey}
				className="flex max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-1rem)] flex-col gap-3 overflow-y-auto p-3 outline-none"
				// R3: the portal does not stop React bubbling; the row's menu
				// handlers must not see a right-click or menu key from in here.
				onContextMenu={(event) => event.stopPropagation()}
				onKeyDown={(event) => {
					if (isContextMenuKey(event)) event.stopPropagation();
				}}
				onOpenAutoFocus={(event) => {
					/*
					 * A pointer open focuses the panel itself, so no focus ring flashes
					 * on an action the person has not reached for; a keyboard open
					 * lands on the primary action, the next thing they will press.
					 */
					event.preventDefault();
					const panel = panelRef.current;
					const primary = openedByKeyboardRef.current
						? panel?.querySelector<HTMLElement>(
								"[data-exception-primary]:not(:disabled)",
							)
						: null;
					(primary ?? panel)?.focus();
				}}
				onEscapeKeyDown={() => {
					refocusDotOnCloseRef.current = true;
				}}
				onInteractOutside={(event) => {
					/*
					 * The dot is this popover's ANCHOR, not a Radix trigger, so pressing
					 * it reads as an outside interaction. The dot's own click owns the
					 * toggle (and R2's refocus); an outside dismissal racing it would
					 * close the panel a second time, or reopen it where Radix dismisses
					 * on pointerdown rather than on the completing click.
					 */
					if (buttonRef.current?.contains(event.target as Node))
						event.preventDefault();
				}}
				onCloseAutoFocus={(event) => {
					// Never let Radix restore focus on its own (R2); see the ref's note.
					event.preventDefault();
					if (!refocusDotOnCloseRef.current) return;
					refocusDotOnCloseRef.current = false;
					setTooltipHeld(true);
					buttonRef.current?.focus();
				}}
			>
				<h4 id={nameId} className="sr-only">
					{displayName}
				</h4>

				{header && (
					<div className="flex items-start gap-2.5">
						<IssueGlyph tone={header.tone} />
						<div className="flex min-w-0 flex-col gap-0.5">
							<p
								id={titleId}
								data-entity-exception-title=""
								className="break-words font-medium text-body-sm text-ink"
							>
								{header.title}
							</p>
							{header.reason && (
								<p
									data-entity-exception-reason=""
									className="break-words text-meta text-ink-muted"
								>
									{header.reason}
								</p>
							)}
							{header.meta && (
								<p
									data-entity-exception-meta=""
									className="break-words text-meta text-ink-dim tabular-nums"
								>
									{header.meta}
								</p>
							)}
						</div>
					</div>
				)}

				{multiOrigin && (
					<div className="flex flex-col gap-2">
						{displayedOrigins.map(({ link, mark }) => (
							<div
								key={link.link_id}
								data-entity-exception-origin=""
								className="flex items-center gap-2"
							>
								<p className="min-w-0 flex-1 break-words text-meta text-ink-muted tabular-nums">
									{joinMeta(
										hubLinkSourceLabel(link, authorizedMemberships) ??
											t(
												mark.direction === "pull"
													? "ui.hub.links.direction_pull"
													: "ui.hub.links.direction_push",
											),
										t(MARK_STATE_KEY[mark.kind] ?? "ui.hub.links.mark_healthy"),
										checkedWhen(link[mark.direction].last_checked_at),
									)}
								</p>
								{originAction(link, mark)}
							</div>
						))}
					</div>
				)}

				{unresolvedSource && (
					<div
						className="flex items-start gap-2"
						data-hub-link-source-unresolved=""
					>
						<p
							id={sourceUnresolvedId}
							className="min-w-0 flex-1 text-meta text-ink-muted"
						>
							{t("ui.hub.links.source_unresolved")}
							{!mayReadMemberships && (
								<>
									{" "}
									<span id={sourceSignInId}>
										{t("ui.hub.links.sign_in_required")}
									</span>
								</>
							)}
						</p>
						<Button
							variant="ghost"
							size="sm"
							className="shrink-0"
							disabled={membershipsFetching || !mayReadMemberships}
							aria-describedby={sourceUnresolvedId}
							onClick={refetchSource}
						>
							{t(
								membershipsFetching
									? "ui.hub.links.retrying"
									: "ui.hub.links.retry",
							)}
						</Button>
					</div>
				)}

				{notice}

				{(primaryAction || secondaryAction) && (
					<div className="flex flex-wrap items-center justify-end gap-2">
						{secondaryAction}
						{primaryAction}
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}
