/**
 * Unified condensed tool-group bar: one quiet, single-tier disclosure standing
 * in for a contiguous span of agent work (both active and settled).
 *
 * Visual contract (docs/branding.md §5 & §7):
 * - No card, no box, no bottom divider rule, no leading icon, no failure tally
 *   (operator ruling 2026-09-29: individual failed rows stay one press away
 *   inside the expanded flat list).
 * - Typography is `text-body-sm font-normal` (13px sans), quieter than the
 *   assistant prose below it, with an inline trailing `ChevronRight` ⇄
 *   `ChevronDown` sitting directly beside the intent phrase (`Disclosure`
 *   `chevron="inline"`).
 * - Active state renders `<IntentShimmer>` (smooth left-to-right sweep,
 *   phase-anchored to the monotonic clock, 150ms dwell, 400ms thinking-gap
 *   grace, 200ms exit cross-fade to dimmed `text-ink-dim` on settle).
 * - Settled bars keep `TurnTimestamp` in `Disclosure`'s `trailing` slot when
 *   this bar carries the turn's one stamp, keep `<FoldMedia>` beneath collapsed
 *   media-bearing spans, and keep lazy `spanExpansion` loading/retry/more
 *   controls inside the opened left-railed body.
 */

import { Spinner } from "@shared/components/common/spinner";
import { Button } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { CircleAlert } from "lucide-react";
import { type FC, type ReactNode, memo, useLayoutEffect, useRef } from "react";
import { TurnTimestamp } from "../message-item/turn-timestamp";
import { IntentShimmer } from "./intent-shimmer";
import {
	type ActiveToolFacts,
	buildToolGroupHeader,
} from "./tool-group-header-model";
import type { WorkingLineProps } from "./working-line";

/** Dense ledger row height shared with tool rows. */
const ROW_HEIGHT = "min-h-5 py-0";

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
	/** Worked seconds reported by the span's calls, or null when unknown/head-cut. */
	durationS: number | null;
	/** Tool rows in the span; zero for receipt-only spans. */
	actionCount: number;
	/** True when earlier rows above the loaded edge are missing (`N+` minimum). */
	partial?: boolean;
	/** Legacy hover fallback summary when no richer tooltip is built. */
	title: string | null;
	/** Closing answer timestamp when this bar carries the turn's one stamp. */
	stampTs: number | null;
	/** Segment kind label (`Wake`, `Peer message`, `Peer messages`, `Job result`, ...). */
	label?: string | null;
	/** Settled follow-up completion fact (screen-reader only when settled). */
	completed?: boolean;
	/**
	 * True while this tool group is actively running (in-flight tool or open live
	 * tail awaiting the next step). Drives `<IntentShimmer>` and `data-segment-active`.
	 */
	active?: boolean;
	/** Ordered, deduplicated model intent phrases for the span's tool rows. */
	intents?: readonly string[];
	/** Newest in-flight tool inside the span, when active. */
	activeTool?: ActiveToolFacts | null;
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
	/** Quiet group receipt count and span when the span is a multi-receipt group. */
	group?: { count: number; spanS: number | null } | null;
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
	<span aria-hidden={true} className={cn("text-ink-dim text-meta")}>
		·
	</span>
);

const groupEqual = (
	a: TurnSummaryProps["group"],
	b: TurnSummaryProps["group"],
): boolean =>
	a === b ||
	(a != null && b != null && a.count === b.count && a.spanS === b.spanS);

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
		a.op === b.op);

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
		prev.recordIds !== next.recordIds ||
		prev.segmentIds !== next.segmentIds ||
		prev.anchorRecordId !== next.anchorRecordId ||
		prev.className !== next.className ||
		prev.durationS !== next.durationS ||
		prev.actionCount !== next.actionCount ||
		prev.partial !== next.partial ||
		prev.title !== next.title ||
		prev.stampTs !== next.stampTs ||
		prev.label !== next.label ||
		prev.completed !== next.completed ||
		prev.active !== next.active ||
		prev.inFlightComposingCount !== next.inFlightComposingCount ||
		prev.proseSummary !== next.proseSummary ||
		prev.receiptSender !== next.receiptSender ||
		prev.onOpenChange !== next.onOpenChange ||
		prev.condensedMedia !== next.condensedMedia ||
		prev.mediaCount !== next.mediaCount ||
		!intentsEqual(prev.intents, next.intents) ||
		!activeToolEqual(prev.activeTool, next.activeTool) ||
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
	durationS,
	actionCount,
	partial = false,
	title,
	stampTs,
	label = null,
	completed = false,
	active,
	intents = EMPTY_INTENTS,
	activeTool = null,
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
	const header = buildToolGroupHeader({
		active: isActive,
		intents,
		activeTool,
		inFlightComposingCount,
		actionCount,
		partial,
		durationS,
		proseSummary,
		label,
		group,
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
			parts.push(label ?? t("ui.chat.canonical.segment.group.mixed"));
			parts.push(
				t("ui.chat.canonical.turn_summary.messages_at_least", {
					count: episode?.receipts ?? group.count,
				}),
			);
		} else if (actionCount > 0) {
			parts.push(
				t("ui.chat.canonical.turn_summary.actions_at_least", {
					count: actionCount,
				}),
			);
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

	return (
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
				rowClassName={ROW_HEIGHT}
				triggerClassName={cn(
					"group/toolgroup -ms-1.5 rounded-sm px-1.5",
					"hover:bg-row-hover",
				)}
				chevronClassName={cn(
					"text-ink-dim group-hover/toolgroup:text-ink-muted group-focus-visible/toolgroup:text-ink-muted",
				)}
				trailing={
					stampTs !== null && !isActive ? (
						<span
							className={cn("ms-auto flex shrink-0 items-center leading-none")}
						>
							<TurnTimestamp timestamp={stampTs} scope="answer" />
						</span>
					) : undefined
				}
				summary={
					<span
						className={cn(
							"flex min-w-0 items-center gap-1.5 font-normal text-body-sm",
						)}
						title={tooltip ?? undefined}
					>
						<IntentShimmer
							text={header.text}
							active={isActive}
							thinkingGap={header.kind === "thinking-gap"}
						/>
						{!isActive &&
							header.mediaClause !== null &&
							header.text !== header.mediaClause && (
								<>
									<Dot />
									<span
										className={cn(
											"shrink-0 text-body-sm text-ink-dim group-hover/toolgroup:text-ink-muted",
										)}
									>
										{header.mediaClause}
									</span>
								</>
							)}
						{completed && !isActive && (
							<>
								{" "}
								<span className={cn("sr-only")}>
									{t("ui.chat.canonical.turn_summary.completed")}
								</span>
							</>
						)}
					</span>
				}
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
										"inline-flex min-w-0 items-center gap-1.5 text-danger text-meta",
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
								"mt-1 flex min-w-0 items-center gap-2 px-1 py-1 text-ink-muted text-meta",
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
}, turnSummaryPropsEqual);
