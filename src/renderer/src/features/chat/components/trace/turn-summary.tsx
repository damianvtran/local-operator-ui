/**
 * Unified condensed tool-group bar: one quiet, single-tier disclosure standing
 * in for a contiguous span of agent work (both active and settled).
 *
 * Visual contract (docs/branding.md §5 & §7):
 * - No card, no box, no bottom divider rule, no leading icon, no failure tally
 *   (operator ruling 2026-09-29: individual failed rows stay one press away
 *   inside the expanded flat list), and no wall-clock timestamp (the final
 *   agent message owns its own `<TurnTimestamp>`).
 * - Full-width, comfortable 32px row (`min-h-8 py-1.5 -mx-2 w-[calc(100%+1rem)]
 *   px-2 rounded-md hover:bg-row-hover`) clearing WCAG 2.5.8's 24px target size
 *   while keeping typography at `text-body-sm font-normal` (14px sans, matching
 *   user and agent message prose size) and the inline `ChevronRight` ⇄ `ChevronDown`
 *   directly beside the label/elapsed clock (`Disclosure` `chevron="inline"`).
 * - Active state renders `<IntentShimmer>` (high-contrast `light-dark()` sweep
 *   anchored to the monotonic clock, 150ms dwell, 400ms thinking-gap grace,
 *   200ms exit cross-fade to quiet `text-[var(--lo-activity-ink)]` on settle). Once an active
 *   group has worked for `>= 10s` (`ACTIVE_ELAPSED_REVEAL_S`), a live 1Hz
 *   elapsed duration sits between the intent and the inline chevron.
 * - Settled tool bars display a past-tense summary (`Worked for <duration>`,
 *   past-tense 1-2 class prose, or `Worked · <N> steps`) — never a present-
 *   participle intent — with the chronological intent list preserved in the
 *   hover tooltip and inside the opened left-railed body.
 * - Collapsed media-bearing spans keep `<FoldMedia>` beneath the bar, and lazy
 *   `spanExpansion` loading/retry/more controls stay inside the opened body.
 */

import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { formatDuration, t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { CircleAlert } from "lucide-react";
import {
	type FC,
	type ReactNode,
	memo,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	InlineTodoList,
	type InlineTodos,
	TodoProgress,
} from "../../canonical/inline-todos";
import { foldUnitSeparator } from "../../canonical/trace-fold-model";
import type {
	QuietGroupFamily,
	SegmentLabelKind,
} from "../../canonical/turn-segments";
import { isWebQueryToolName } from "../../canonical/web-favicon-target";
import { ActiveBrowserFavicon } from "./active-browser-favicon";
import {
	ACTIVITY_ROW_HEIGHT,
	ACTIVITY_ROW_MEASURE,
	IntentShimmer,
} from "./intent-shimmer";
import {
	type ActiveToolFacts,
	type BrowsingTargetFacts,
	type WebFaviconTargetFacts,
	buildToolGroupHeader,
} from "./tool-group-header-model";
import type { WorkingLineProps } from "./working-line";

/** Active elapsed working time appears once a group has worked at least 10s. */
export const ACTIVE_ELAPSED_REVEAL_S = 10;

const EMPTY_INTENTS: readonly string[] = [];

export type TurnSummaryProps = {
	/** Every record id of the run, in order (`data-run-ids`). */
	recordIds: readonly string[];
	/** Record ids THIS bar hides (`data-segment-ids`). */
	segmentIds?: readonly string[];
	/** First hidden row's id (`data-record-id`). */
	anchorRecordId: string;
	/** Optional extra classes on the outer wrapper. */
	className?: string;
	todos?: InlineTodos;
	/** Worked seconds reported by the span's calls, or null when unknown/head-cut. */
	durationS: number | null;
	/** Tool rows in the span; zero for receipt-only spans. */
	actionCount: number;
	/** True when earlier rows above the loaded edge are missing (`N+` minimum). */
	partial?: boolean;
	/** Legacy hover fallback summary when no richer tooltip is built. */
	title: string | null;
	/** Segment kind label (`Wake`, `Peer message`, `Peer messages`, `Job result`, ...). */
	label?: string | null;
	/** Structural segment label kind (`"wake"`, `"peer"`, `"job"`, `"group"`, ...). */
	labelKind?: SegmentLabelKind["kind"] | null;
	/** Settled follow-up completion fact (screen-reader only when settled). */
	completed?: boolean;
	/**
	 * True while this tool group is actively running (in-flight tool or open live
	 * tail awaiting the next step). Drives `<IntentShimmer>` and `data-segment-active`.
	 */
	active?: boolean;
	/**
	 * True while the enclosing turn is still in flight (even if this earlier
	 * segment has already settled behind a pinned row or mid-turn note).
	 */
	turnActive?: boolean;
	/**
	 * Honest epoch-ms start anchor for the active group's live elapsed working
	 * clock (revealed once elapsed reaches `ACTIVE_ELAPSED_REVEAL_S`). Omitted or
	 * `null` when settled, head-cut, or no timestamp is known.
	 */
	activeStartedAtMs?: number | null;
	/**
	 * Prior worked seconds from earlier close invocations lumped into this active
	 * bar. Added to elapsed seconds since `activeStartedAtMs` so the live clock
	 * ticks honest cumulative worked time without counting inter-wake idle gaps.
	 */
	activeElapsedBaseS?: number;
	/** Honest earliest epoch-ms timestamp in the span when head-loaded. */
	firstTs?: number | null;
	/** Honest latest end epoch-ms timestamp in the span when head-loaded. */
	lastTs?: number | null;
	/** Ordered, deduplicated model intent phrases for the span's tool rows. */
	intents?: readonly string[];
	latestIntent?: string | null;
	activePhaseLabel?: string;
	/** Newest in-flight tool inside the span, when active. */
	activeTool?: ActiveToolFacts | null;
	/**
	 * The site of the newest browser call while one is still recent in this
	 * span. Keeps the favicon anchored across interleaved non-browser calls and
	 * thinking gaps instead of flickering off and back on between browser steps.
	 */
	recentBrowsing?: BrowsingTargetFacts | null;
	/** Recent web query/fetch target anchor for duration-based favicon hold. */
	recentWebTarget?: WebFaviconTargetFacts | null;
	/** Latest web tool row activity timestamp (ms epoch), across the span. */
	webActivityAtMs?: number | null;
	/** Canonical session ID for scoping active browser-tool favicon matching. */
	sessionId?: string | null;
	/** Count of in-flight composing tools (for plural composing fallback). */
	inFlightComposingCount?: number;
	/** Clean 1-2 class prose summary (`Explored 4 files, ran 3 commands`), or null. */
	proseSummary?: string | null;
	/** Sanitised display name for a single incoming peer/hub receipt, or null. */
	receiptSender?: string | null;
	/** Internal receipt episode metadata (preserved for receipt counts & callers). */
	episode?: {
		receipts: number;
		active: boolean;
		phaseLine: Pick<
			WorkingLineProps,
			"activity" | "phase" | "startedAt" | "clock"
		> | null;
	} | null;
	/** Quiet group receipt count, span, family, and bounds when the span is a multi-receipt group. */
	group?: {
		count: number;
		spanS: number | null;
		family?: QuietGroupFamily;
		firstTs?: number | null;
		lastTs?: number | null;
	} | null;
	/** Controlled open state — the transcript owns the reader's expansion. */
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Flat hidden rows, mounted only while open. */
	children: ReactNode;
	/** Collapsed media strip rendered below the bar when closed. */
	condensedMedia?: (expand: () => void) => ReactNode;
	/** Picture count for the media cue beside the settled headline. */
	mediaCount?: number;
	/** Lazy-expand status for server-projected `collapsed_segment` spans. */
	spanExpansion?: {
		loading: boolean;
		retrying?: boolean;
		loadingMore?: boolean;
		error: boolean;
		onRetry: () => void;
		continuationAfterId?: string;
		remainingRows?: number | null;
		onLoadMore?: () => void;
	} | null;
};

/** Separator dot between headline and optional media cue. */
const Dot: FC = () => (
	<span
		aria-hidden={true}
		className={cn(
			"text-[var(--lo-activity-ink)] text-body-sm transition-colors duration-fast group-hover/toolgroup:text-ink-muted group-focus-visible/toolgroup:text-ink-muted",
		)}
	>
		·
	</span>
);

const groupEqual = (
	a: TurnSummaryProps["group"],
	b: TurnSummaryProps["group"],
): boolean =>
	a === b ||
	(a != null &&
		b != null &&
		a.count === b.count &&
		a.spanS === b.spanS &&
		a.family === b.family &&
		a.firstTs === b.firstTs &&
		a.lastTs === b.lastTs);

const episodeEqual = (
	a: TurnSummaryProps["episode"],
	b: TurnSummaryProps["episode"],
): boolean =>
	a === b ||
	(a != null &&
		b != null &&
		a.receipts === b.receipts &&
		a.active === b.active &&
		a.phaseLine === b.phaseLine);

const intentsEqual = (
	a: readonly string[] | undefined,
	b: readonly string[] | undefined,
): boolean => {
	if (a === b) return true;
	const left = a ?? EMPTY_INTENTS;
	const right = b ?? EMPTY_INTENTS;
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i += 1) {
		if (left[i] !== right[i]) return false;
	}
	return true;
};

const activeToolEqual = (
	a: ActiveToolFacts | null | undefined,
	b: ActiveToolFacts | null | undefined,
): boolean =>
	a === b ||
	(a != null &&
		b != null &&
		a.toolName === b.toolName &&
		a.intent === b.intent &&
		a.phase === b.phase &&
		a.summary === b.summary &&
		a.op === b.op &&
		a.browsingUrl === b.browsingUrl &&
		a.browsingTabId === b.browsingTabId &&
		stringListEqual(a.webTargetUrls, b.webTargetUrls));

const stringListEqual = (
	a: readonly string[] | undefined | null,
	b: readonly string[] | undefined | null,
): boolean => {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
};

const browsingTargetEqual = (
	a: BrowsingTargetFacts | null | undefined,
	b: BrowsingTargetFacts | null | undefined,
): boolean =>
	a === b ||
	(a != null &&
		b != null &&
		a.browsingUrl === b.browsingUrl &&
		a.browsingTabId === b.browsingTabId);

const webFaviconTargetEqual = (
	a: WebFaviconTargetFacts | null | undefined,
	b: WebFaviconTargetFacts | null | undefined,
): boolean =>
	a === b ||
	(a != null &&
		b != null &&
		a.webActivityAtMs === b.webActivityAtMs &&
		stringListEqual(a.webTargetUrls, b.webTargetUrls));

const spanExpansionEqual = (
	a: TurnSummaryProps["spanExpansion"],
	b: TurnSummaryProps["spanExpansion"],
): boolean =>
	a === b ||
	(a != null &&
		b != null &&
		a.loading === b.loading &&
		a.retrying === b.retrying &&
		a.loadingMore === b.loadingMore &&
		a.error === b.error &&
		a.continuationAfterId === b.continuationAfterId &&
		a.remainingRows === b.remainingRows &&
		a.onRetry === b.onRetry &&
		a.onLoadMore === b.onLoadMore);

const turnSummaryPropsEqual = (
	prev: TurnSummaryProps,
	next: TurnSummaryProps,
): boolean => {
	if (
		prev.open !== next.open ||
		prev.todos !== next.todos ||
		prev.recordIds !== next.recordIds ||
		prev.segmentIds !== next.segmentIds ||
		prev.anchorRecordId !== next.anchorRecordId ||
		prev.className !== next.className ||
		prev.durationS !== next.durationS ||
		prev.actionCount !== next.actionCount ||
		prev.partial !== next.partial ||
		prev.title !== next.title ||
		prev.label !== next.label ||
		prev.labelKind !== next.labelKind ||
		prev.completed !== next.completed ||
		prev.active !== next.active ||
		prev.turnActive !== next.turnActive ||
		prev.sessionId !== next.sessionId ||
		prev.activeStartedAtMs !== next.activeStartedAtMs ||
		prev.activeElapsedBaseS !== next.activeElapsedBaseS ||
		prev.firstTs !== next.firstTs ||
		prev.lastTs !== next.lastTs ||
		prev.inFlightComposingCount !== next.inFlightComposingCount ||
		prev.latestIntent !== next.latestIntent ||
		prev.activePhaseLabel !== next.activePhaseLabel ||
		prev.proseSummary !== next.proseSummary ||
		prev.receiptSender !== next.receiptSender ||
		prev.onOpenChange !== next.onOpenChange ||
		(!(prev.open && next.open) &&
			prev.condensedMedia !== next.condensedMedia) ||
		prev.mediaCount !== next.mediaCount ||
		!intentsEqual(prev.intents, next.intents) ||
		!activeToolEqual(prev.activeTool, next.activeTool) ||
		!browsingTargetEqual(prev.recentBrowsing, next.recentBrowsing) ||
		!webFaviconTargetEqual(prev.recentWebTarget, next.recentWebTarget) ||
		prev.webActivityAtMs !== next.webActivityAtMs ||
		!groupEqual(prev.group, next.group) ||
		!episodeEqual(prev.episode, next.episode) ||
		!spanExpansionEqual(prev.spanExpansion, next.spanExpansion)
	) {
		return false;
	}
	// While collapsed, `Disclosure` does not mount `children`, so fresh
	// deferred-wrapper elements passed during streaming need not re-render
	// settled closed turn bars.
	if (!prev.open && !next.open) return true;
	return prev.children === next.children;
};

export const TurnSummary: FC<TurnSummaryProps> = memo(function TurnSummary({
	recordIds,
	segmentIds,
	anchorRecordId,
	className,
	todos,
	durationS,
	actionCount,
	partial = false,
	title,
	label = null,
	labelKind = null,
	completed = false,
	active,
	turnActive = false,
	activeStartedAtMs = null,
	activeElapsedBaseS,
	firstTs = null,
	lastTs = null,
	intents = EMPTY_INTENTS,
	latestIntent,
	activePhaseLabel,
	activeTool = null,
	recentBrowsing = null,
	recentWebTarget = null,
	webActivityAtMs = null,
	sessionId = null,
	inFlightComposingCount = 0,
	proseSummary = null,
	receiptSender = null,
	open,
	onOpenChange,
	children,
	condensedMedia,
	mediaCount = 0,
	group = null,
	episode = null,
	spanExpansion = null,
}: TurnSummaryProps) {
	useI18nLocale();

	const isActive = active ?? episode?.active === true;
	const isBrowsing = activeTool?.toolName.trim().toLowerCase() === "browser";
	// The active browser call's own target wins; otherwise a recent browser call
	// in the same group keeps the site icon anchored across the interleaved tool
	// or thinking step so the header does not flicker between browser steps.
	const faviconTarget = isBrowsing ? activeTool : recentBrowsing;
	const faviconAnchored = !isBrowsing && recentBrowsing !== null;
	const webActive =
		activeTool !== null && isWebQueryToolName(activeTool.toolName);
	// Active web_fetch URLs lead; merge recent anchor URLs so a parallel or
	// site-less web_search keeps the prior origin among candidates.
	const mergedWebUrls = (() => {
		if (!webActive && !recentWebTarget) return null;
		const out: string[] = [];
		for (const u of activeTool?.webTargetUrls ?? []) {
			if (!out.includes(u)) out.push(u);
		}
		for (const u of recentWebTarget?.webTargetUrls ?? []) {
			if (!out.includes(u)) out.push(u);
		}
		return out;
	})();
	const effectiveWebActivityAtMs =
		webActivityAtMs ?? recentWebTarget?.webActivityAtMs ?? null;
	const [nowMs, setNowMs] = useState<number>(() => Date.now());
	const shouldTickElapsed = isActive && activeStartedAtMs != null;

	// Run a 1Hz clock strictly while the group is active and carries an honest
	// start anchor; zero timers remain mounted once settled or unmounted.
	useEffect(() => {
		if (!isActive || activeStartedAtMs == null) return;
		setNowMs(Date.now());
		const timer = setInterval(() => {
			setNowMs(Date.now());
		}, 1000);
		return () => clearInterval(timer);
	}, [isActive, activeStartedAtMs]);

	const elapsedS =
		shouldTickElapsed && activeStartedAtMs != null
			? Math.max(
					0,
					Math.floor(
						(activeElapsedBaseS ?? 0) +
							Math.max(0, (nowMs - activeStartedAtMs) / 1000),
					),
				)
			: null;
	const showActiveElapsed =
		elapsedS !== null && elapsedS >= ACTIVE_ELAPSED_REVEAL_S;

	const header = buildToolGroupHeader({
		active: isActive,
		turnActive,
		intents,
		latestIntent,
		activePhaseLabel,
		activeTool,
		inFlightComposingCount,
		actionCount,
		partial,
		durationS,
		proseSummary,
		label,
		labelKind,
		group,
		firstTs,
		lastTs,
		receiptCount: episode?.receipts ?? group?.count ?? null,
		receiptSender,
		mediaCount,
	});

	const rootRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const actionHadFocusRef = useRef(false);
	const preLoadRecordIdsRef = useRef<Set<string> | null>(null);
	const hadActionButtonRef = useRef(false);

	const hasContinuation = Boolean(
		spanExpansion?.continuationAfterId && spanExpansion?.onLoadMore,
	);
	const isError = Boolean(spanExpansion?.error);
	const isRetrying = Boolean(spanExpansion?.retrying);
	const isLoadingMore = Boolean(spanExpansion?.loadingMore);
	const isOpeningLoad =
		Boolean(spanExpansion?.loading) &&
		!isError &&
		!isRetrying &&
		!isLoadingMore;
	const hasActionButton =
		open &&
		Boolean(spanExpansion) &&
		(isError || isRetrying || isLoadingMore || hasContinuation);

	const snapshotLoadedRecords = () => {
		const ids = new Set<string>();
		for (const el of bodyRef.current?.querySelectorAll<HTMLElement>(
			"[data-record-id]",
		) ?? []) {
			const rid = el.getAttribute("data-record-id");
			if (rid) ids.add(rid);
		}
		preLoadRecordIdsRef.current = ids;
	};

	useLayoutEffect(() => {
		const hadButton = hadActionButtonRef.current;
		hadActionButtonRef.current = hasActionButton;
		if (!open) {
			actionHadFocusRef.current = false;
			preLoadRecordIdsRef.current = null;
			return;
		}
		if (!hadButton || hasActionButton) return;
		const shouldTransferFocus = actionHadFocusRef.current;
		const preIds = preLoadRecordIdsRef.current;
		actionHadFocusRef.current = false;
		preLoadRecordIdsRef.current = null;
		if (!shouldTransferFocus) return;
		const activeEl = document.activeElement;
		if (
			activeEl !== null &&
			activeEl !== document.body &&
			rootRef.current?.contains(activeEl)
		) {
			return;
		}
		const body = bodyRef.current;
		let target: HTMLElement | null = null;
		if (body) {
			const rows = body.querySelectorAll<HTMLElement>("[data-record-id]");
			for (const rowEl of rows) {
				const rid = rowEl.getAttribute("data-record-id");
				if (preIds && rid && preIds.has(rid)) continue;
				const focusable = rowEl.matches(
					"button:not([disabled]), [tabindex]:not([tabindex='-1'])",
				)
					? rowEl
					: rowEl.querySelector<HTMLElement>(
							"button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])",
						);
				if (focusable) {
					target = focusable;
					break;
				}
			}
		}
		if (!target) {
			target =
				rootRef.current?.querySelector<HTMLElement>("button[aria-expanded]") ??
				null;
		}
		target?.focus();
	}, [hasActionButton, open]);

	const spanAnnouncement = isError
		? t("ui.chat.condensed_span.load_failed")
		: isOpeningLoad || isRetrying || isLoadingMore
			? t("ui.chat.condensed_span.loading_steps")
			: null;

	const revealFromStrip = () => {
		rootRef.current
			?.querySelector<HTMLElement>("button[aria-expanded]")
			?.focus();
		onOpenChange(true);
	};

	// Backstop: never paint an empty disclosure bar over rows with nothing to say.
	if (!header.text) {
		return null;
	}

	const tooltip =
		header.tooltip ?? (title && title !== header.text ? title : null);
	// Partial non-intent bars announce their honest minimum on the native
	// `<button>` (`triggerLabel`) rather than on a bare `<span>` (`role=generic`),
	// preserving the group family label on quiet receipt groups and any trailing
	// media / completed announcement.
	const partialTriggerLabel = (() => {
		if (!partial || isActive || header.kind === "intent") return undefined;
		const parts: string[] = [];
		if (group != null) {
			if (group.family === "wake") {
				parts.push(
					t("ui.chat.canonical.turn_summary.wakes_at_least", {
						count: episode?.receipts ?? group.count,
					}),
				);
			} else {
				parts.push(label ?? t("ui.chat.canonical.segment.group.mixed"));
				parts.push(
					t("ui.chat.canonical.turn_summary.messages_at_least", {
						count: episode?.receipts ?? group.count,
					}),
				);
			}
		} else if (actionCount > 0) {
			if (labelKind === "wake") {
				parts.push(
					`${t("ui.chat.canonical.segment.label.wake")}${foldUnitSeparator()}${t(
						"ui.chat.canonical.turn_summary.actions_at_least",
						{
							count: actionCount,
						},
					)}`,
				);
			} else {
				parts.push(
					t("ui.chat.canonical.turn_summary.actions_at_least", {
						count: actionCount,
					}),
				);
			}
		} else {
			return undefined;
		}
		if (header.mediaClause !== null && header.text !== header.mediaClause) {
			parts.push(header.mediaClause);
		}
		if (completed) {
			parts.push(t("ui.chat.canonical.turn_summary.completed"));
		}
		return parts.join(" ");
	})();

	const summary = (
		<div
			ref={rootRef}
			className={cn(className)}
			data-turn-summary=""
			data-run-ids={recordIds.join(" ")}
			data-segment-ids={segmentIds?.join(" ")}
			data-segment-complete={completed && !isActive ? "true" : undefined}
			data-segment-active={isActive ? "true" : undefined}
			data-record-id={anchorRecordId}
		>
			<Disclosure
				// Text-only bars animate expand/collapse over 180ms with zero
				// closed-state retention; media-bearing bars disable exit retention so
				// expanded rows and condensed strip swap atomically with zero duplicate
				// images.
				animate={open || !condensedMedia}
				open={open}
				onOpenChange={onOpenChange}
				chevron="inline"
				triggerLabel={partialTriggerLabel}
				triggerTitle={tooltip ?? undefined}
				trailing={
					todos && !todos.live ? <TodoProgress view={todos} /> : undefined
				}
				wrapTrailing
				rowClassName={ACTIVITY_ROW_HEIGHT}
				triggerClassName={cn(
					ACTIVITY_ROW_MEASURE,
					todos && !todos.live && "w-fit max-w-[calc(100%+1rem)]",
					"group/toolgroup rounded-md",
					"hover:bg-row-hover-surface",
				)}
				chevronClassName={cn(
					"text-ink-disabled group-hover/toolgroup:text-ink-dim group-focus-visible/toolgroup:text-ink-dim",
				)}
				summary={(mark) => (
					<span className="flex min-w-0 items-center">
						<ActiveBrowserFavicon
							active={isActive}
							isBrowsing={isBrowsing}
							anchored={faviconAnchored}
							sessionId={sessionId}
							browsingUrl={faviconTarget?.browsingUrl}
							browsingTabId={faviconTarget?.browsingTabId}
							webTargetUrls={mergedWebUrls}
							webActivityAtMs={effectiveWebActivityAtMs}
							webActive={webActive}
						/>
						<IntentShimmer
							text={header.text}
							active={isActive}
							thinkingGap={header.kind === "thinking-gap"}
							elapsed={
								showActiveElapsed && elapsedS !== null
									? formatDuration(elapsedS)
									: undefined
							}
							chevron={mark}
							expanded={open}
							suffix={
								<>
									{!isActive &&
										header.mediaClause !== null &&
										header.text !== header.mediaClause && (
											<>
												<Dot />
												<span className="shrink-0 text-[var(--lo-activity-ink)] transition-colors duration-fast group-hover/toolgroup:text-ink-muted group-focus-visible/toolgroup:text-ink-muted">
													{header.mediaClause}
												</span>
											</>
										)}
									{completed && !isActive && (
										<>
											{" "}
											<span className="sr-only">
												{t("ui.chat.canonical.turn_summary.completed")}
											</span>
										</>
									)}
								</>
							}
						/>
					</span>
				)}
			>
				{/*
				 * Single flex column wrapped in a quiet logical start rail (`border-s
				 * border-hairline`) so expanded flat tool rows stay visually grouped
				 * under their intent header at the ledger's dense pitch in LTR and RTL.
				 */}
				<div
					ref={bodyRef}
					className={cn(
						"mt-1 ms-1 flex flex-col border-s border-hairline ps-3",
					)}
				>
					{children}
					{spanExpansion && (
						<output className="sr-only" aria-live="polite">
							{spanAnnouncement}
						</output>
					)}
					{hasActionButton && spanExpansion ? (
						<div
							data-condensed-span-error={isError ? "" : undefined}
							data-condensed-span-loading={
								isRetrying || isLoadingMore ? "" : undefined
							}
							className={cn(
								"mt-1 flex min-w-0 flex-wrap items-center gap-2 py-1",
							)}
						>
							{isError && (
								<span
									className={cn(
										"inline-flex min-w-0 items-center gap-1.5 text-body-sm text-danger",
									)}
								>
									<CircleAlert
										className="size-3.5 shrink-0"
										aria-hidden="true"
									/>
									<span className="min-w-0">
										{t("ui.chat.condensed_span.load_failed")}
									</span>
								</span>
							)}
							<Button
								key="condensed-span-action"
								type="button"
								variant="ghost"
								size="sm"
								data-condensed-span-more={
									!isError && !isRetrying && (hasContinuation || isLoadingMore)
										? ""
										: undefined
								}
								data-condensed-span-retry={
									isError || isRetrying ? "" : undefined
								}
								aria-disabled={isRetrying || isLoadingMore ? true : undefined}
								aria-busy={isRetrying || isLoadingMore ? true : undefined}
								className={cn(
									"min-w-0 shrink-0",
									!isError && "-ms-2",
									(isRetrying || isLoadingMore) && "text-ink-muted",
								)}
								onFocus={() => {
									actionHadFocusRef.current = true;
								}}
								onBlur={(event) => {
									if (event.currentTarget.isConnected) {
										actionHadFocusRef.current = false;
									}
								}}
								onClick={(event) => {
									if (isRetrying || isLoadingMore) {
										event.preventDefault();
										return;
									}
									actionHadFocusRef.current = true;
									snapshotLoadedRecords();
									if (isError) {
										spanExpansion.onRetry();
									} else {
										spanExpansion.onLoadMore?.();
									}
								}}
							>
								{isRetrying || isLoadingMore ? (
									<>
										<Spinner size="sm" className="border-2" />
										<span>{t("ui.chat.condensed_span.loading_steps")}</span>
									</>
								) : isError ? (
									t("ui.chat.condensed_span.retry")
								) : (
									t("ui.chat.condensed_span.show_more_steps", {
										count: Math.max(1, spanExpansion.remainingRows ?? 1),
									})
								)}
							</Button>
						</div>
					) : isOpeningLoad ? (
						<div
							data-condensed-span-loading=""
							className={cn(
								"mt-1 flex min-w-0 items-center gap-2 px-1 py-1 text-body-sm text-ink-muted",
							)}
						>
							<Spinner size="sm" className="border-2" />
							<span className="min-w-0">
								{t("ui.chat.condensed_span.loading_steps")}
							</span>
						</div>
					) : null}
				</div>
			</Disclosure>
			{!open && condensedMedia && (
				<div className={cn("pt-1.5 pb-1")}>
					{condensedMedia(revealFromStrip)}
				</div>
			)}
		</div>
	);
	return (
		<>
			{todos?.live && (
				<div
					data-live-todo-slot=""
					className="contents"
					ref={todos.host?.atBar}
				/>
			)}
			{summary}
			{todos && !todos.live && todos.open && <InlineTodoList view={todos} />}
		</>
	);
}, turnSummaryPropsEqual);
