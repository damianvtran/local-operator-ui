/**
 * `timeline`: dated milestones with optional prose annotations and highlighted
 * turning points, authored in chronological order.
 *
 * The x axis is ordinal, never a time scale. Every card shares the same
 * date / label / description tracks. Only explicit activation reveals more,
 * outside the rail; a pointer crossing a card must never move its neighbours.
 */
import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ChevronLeft, ChevronRight, FileText, X } from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	ChartData,
	ChartHeader,
	ChartHighlights,
	type DataColumn,
	ENTER,
	HIGHLIGHT_INK,
	highlightSet,
	isHighlighted,
	useAnnounce,
	useIsomorphicLayoutEffect,
	useMeasuredWidth,
} from "./inline-chart-frame";
import { InlineMarkdown, inlinePlainText } from "./inline-markdown";
import { timelinePresentation } from "./inline-timeline-date";
import { copyTextToClipboard, tableToMarkdown } from "./inline-ui-export";
import type { Timeline } from "./inline-ui-parts";
import {
	InlineVisualToolbar,
	inlineToolbarWidth,
} from "./inline-visual-toolbar";

export const TIMELINE_WIDE_MIN_WIDTH = 640;
const MIN_PITCH = 240;
const GUTTER = 8; // mx-2 on each button, inside its slot
const COLOR_TRANSITION =
	"transition-colors duration-[120ms] motion-reduce:transition-none";

// Fit a whole number of slots. The very same pitch drives grid, axis, pager,
// focus and highlight reveal, including fractional widths at non-default zoom.
export function timelineLayout(width: number, count: number) {
	const columns = Math.max(1, Math.floor(width / MIN_PITCH));
	const pitch = width / columns;
	const last = Math.max(0, count - columns);
	const slot = (left: number) =>
		Math.max(0, Math.min(last, Math.round(left / pitch)));
	const offset = (index: number) => Math.max(0, Math.min(last, index)) * pitch;
	const page = (left: number, direction: -1 | 1) =>
		offset(slot(left) + direction * columns);
	const reveal = (index: number, left: number) => {
		if (index * pitch + GUTTER < left) return offset(index);
		if ((index + 1) * pitch - GUTTER > left + width)
			return offset(index + 1 - columns);
		return null;
	};
	return { columns, pitch, last, slot, offset, page, reveal };
}

export function firstHighlightedEventIndex(
	value: Timeline,
	highlights: ReadonlySet<string> = highlightSet(value.highlight),
): number {
	return value.events.findIndex((event) =>
		isHighlighted(highlights, event.label),
	);
}

/** Only labels matching an event are announced (never a dangling highlight id). */
export function timelineHighlightLabels(
	value: Timeline,
	highlights: ReadonlySet<string> = highlightSet(value.highlight),
): string[] {
	return value.events
		.filter((event) => isHighlighted(highlights, event.label))
		.map((event) => event.label);
}

function prefersReducedMotion(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

/** jsdom lacks `Element.scrollTo`; browsers and spies use the real method. */
function scrollElementTo(
	element: HTMLElement,
	left: number,
	behavior: ScrollBehavior,
): void {
	if (typeof element.scrollTo === "function") {
		element.scrollTo({ left, behavior });
	} else {
		element.scrollLeft = left;
	}
}

function HorizontalTimeline({
	value,
	presentation,
	titleId,
	spacingId,
	describedBy,
	highlights,
	firstHighlightIndex,
	width,
}: {
	value: Timeline;
	presentation: ReturnType<typeof timelinePresentation>;
	titleId: string;
	spacingId: string;
	describedBy: string;
	highlights: ReadonlySet<string>;
	firstHighlightIndex: number;
	width: number;
}) {
	const n = value.events.length;
	const scrollerRef = useRef<HTMLDivElement>(null);
	const announce = useAnnounce();
	const detailId = useId();
	const cards = useRef<(HTMLButtonElement | null)[]>([]);
	const [opened, setOpened] = useState<number | null>(null);
	const [cursor, setCursor] = useState(Math.max(0, firstHighlightIndex));
	const layout = useMemo(() => timelineLayout(width, n), [width, n]);
	const { pitch, columns, last, slot, offset, page, reveal } = layout;
	const [scroll, setScroll] = useState({
		first: 0,
		canPrev: false,
		canNext: last > 0,
	});
	const overflows = last > 0;
	const { first, canPrev, canNext } = scroll;
	const tabStop =
		cursor >= first && cursor < first + columns && cursor < n ? cursor : first;
	const readScrollState = useCallback(() => {
		const el = scrollerRef.current;
		if (!el) return;
		const left = el.scrollLeft;
		const next = {
			first: slot(left),
			canPrev: left > 1,
			canNext: left < offset(last) - 1,
		};
		setScroll((prev) =>
			prev.first === next.first &&
			prev.canPrev === next.canPrev &&
			prev.canNext === next.canNext
				? prev
				: next,
		);
	}, [slot, offset, last]);

	// On resize keep the same first slot unless that would hide the focused
	// button. A remembered cursor is not focus: don't drag an inactive rail
	// back to a previously visited card or refocus it during a resize.
	const previousLayout = useRef<typeof layout | null>(null);
	useIsomorphicLayoutEffect(() => {
		const el = scrollerRef.current;
		if (!el || previousLayout.current === layout) return;
		const focused = cards.current.findIndex(
			(card) => card === el.ownerDocument.activeElement,
		);
		const anchor = previousLayout.current ? offset(first) : el.scrollLeft;
		const index = previousLayout.current ? focused : firstHighlightIndex;
		const target = index >= 0 ? (reveal(index, anchor) ?? anchor) : anchor;
		previousLayout.current = layout;
		if (Math.abs(target - el.scrollLeft) > 1)
			scrollElementTo(el, target, "auto");
		readScrollState();
	}, [layout]);

	const revealCard = (index: number) => {
		const el = scrollerRef.current;
		if (!el) return;
		const left = reveal(index, el.scrollLeft);
		if (left !== null) scrollElementTo(el, left, "auto");
	};
	const focusCard = (index: number) => {
		cards.current[index]?.focus({ preventScroll: true });
		revealCard(index);
	};
	const closeDetail = () => {
		if (opened !== null) focusCard(opened);
		setOpened(null);
	};
	// Outside taps release a pinned detail, not taps on its selectable text,
	// links, pager or toolbar. Escape from the detail returns to its trigger.
	useEffect(() => {
		if (opened === null) return;
		const figure = scrollerRef.current?.closest("figure");
		const outside = (e: PointerEvent) => {
			if (figure && !figure.contains(e.target as Node)) setOpened(null);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [opened]);

	useEffect(() => {
		const el = scrollerRef.current;
		if (!el || !overflows) return;
		// Track one assisted gesture, not each fractional delta. Native horizontal
		// swipes keep their own momentum and always settle on the nearest slot.
		let wheelStart: number | null = null;
		const wheel = (e: WheelEvent) => {
			if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) {
				wheelStart = null;
				return;
			}
			const max = offset(last);
			if (
				(e.deltaY > 0 && el.scrollLeft < max - 1) ||
				(e.deltaY < 0 && el.scrollLeft > 1)
			) {
				e.preventDefault();
				wheelStart ??= el.scrollLeft;
				el.scrollLeft = Math.max(0, Math.min(max, el.scrollLeft + e.deltaY));
			}
		};
		const settle = () => {
			// A short wheel notch otherwise snaps straight back to its starting
			// slot forever. Consume the hint before the snap's own scrollend.
			const start = wheelStart;
			wheelStart = null;
			const left = el.scrollLeft;
			const nearest = slot(left);
			const target = offset(
				start !== null && nearest === slot(start)
					? nearest + Math.sign(left - start)
					: nearest,
			);
			if (Math.abs(target - el.scrollLeft) > 1)
				scrollElementTo(el, target, prefersReducedMotion() ? "auto" : "smooth");
		};
		el.addEventListener("wheel", wheel, { passive: false });
		el.addEventListener("scrollend", settle);
		return () => {
			el.removeEventListener("wheel", wheel);
			el.removeEventListener("scrollend", settle);
		};
	}, [last, offset, slot, overflows]);

	const onKeyDown = (
		e: ReactKeyboardEvent<HTMLButtonElement>,
		index: number,
	) => {
		if (e.altKey || e.ctrlKey || e.metaKey) return;
		let next: number;
		switch (e.key) {
			case "ArrowRight":
				next = Math.min(n - 1, index + 1);
				break;
			case "ArrowLeft":
				next = Math.max(0, index - 1);
				break;
			case "Home":
				next = 0;
				break;
			case "End":
				next = n - 1;
				break;
			case "Escape":
				if (opened !== null) {
					e.preventDefault();
					setOpened(null);
				}
				return;
			default:
				return; // native buttons own Enter, Space, touch and click
		}
		e.preventDefault();
		focusCard(next);
	};
	const pageBy = (direction: -1 | 1) => {
		const el = scrollerRef.current;
		if (el)
			scrollElementTo(
				el,
				page(el.scrollLeft, direction),
				prefersReducedMotion() ? "auto" : "smooth",
			);
	};
	const prevLabel = t("ui.chat.inline_chart.timeline_prev");
	const nextLabel = t("ui.chat.inline_chart.timeline_next");
	const pager = overflows ? (
		<div dir="ltr" className="flex items-center gap-1">
			<Tooltip content={prevLabel}>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					disabled={!canPrev}
					aria-label={prevLabel}
					onClick={() => pageBy(-1)}
				>
					<ChevronLeft aria-hidden="true" />
				</Button>
			</Tooltip>
			<Tooltip content={nextLabel}>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					disabled={!canNext}
					aria-label={nextLabel}
					onClick={() => pageBy(1)}
				>
					<ChevronRight aria-hidden="true" />
				</Button>
			</Tooltip>
		</div>
	) : undefined;

	const selected = opened === null ? undefined : value.events[opened];
	return (
		<>
			<ChartHeader
				title={presentation.title}
				titleId={titleId}
				// Fixed 32px caption box + mt-2.5 (10px) puts pager row top at >=42px
				// below figure top at every font scale, leaving 10px clear of the
				// 32px floating toolbar so a focused Next button's 2px outline
				// (offset 1px) never sits under toolbar bg-canvas/90.
				className={overflows ? "min-h-8" : undefined}
				start={
					<span id={spacingId}>
						{t("ui.chat.inline_chart.timeline_spacing")}
					</span>
				}
				end={pager}
				reserveEnd={inlineToolbarWidth(1)}
			/>
			<div
				ref={scrollerRef}
				data-lo-timeline-scroller=""
				dir="ltr"
				// biome-ignore lint/a11y/useSemanticElements: a timeline rail is a group of milestone cards, not form controls; fieldset adds form/legend semantics.
				role="group"
				aria-labelledby={titleId}
				aria-describedby={describedBy}
				style={{ direction: "ltr" }}
				className={overflows ? "overflow-x-auto" : "overflow-x-hidden"}
				onScroll={readScrollState}
			>
				<div className="relative pb-2" style={{ width: n * pitch }}>
					{n > 1 && (
						<div
							aria-hidden="true"
							data-lo-timeline-axis=""
							className="pointer-events-none absolute h-px bg-hairline"
							/* bottom 21.5 + 1px height centres the 1px line at 22px above
							   the track bottom: `pb-2` (8px) + node centre (14px). */
							style={{
								left: pitch / 2,
								width: (n - 1) * pitch,
								bottom: 21.5,
							}}
						/>
					)}
					<ol
						className={cn(
							"relative grid grid-rows-[auto_auto_auto_28px] list-none",
							ENTER,
						)}
						style={{ gridTemplateColumns: `repeat(${n},minmax(0,1fr))` }}
					>
						{value.events.map((event, index) => {
							const hl = isHighlighted(highlights, event.label);
							const expanded = opened === index;
							const date = presentation.dates[index];
							const description = event.description?.trim()
								? event.description
								: undefined;
							return (
								<li
									// biome-ignore lint/suspicious/noArrayIndexKey: events are positional and dates and labels can repeat.
									key={index}
									data-lo-timeline-item={index}
									className="row-span-4 grid min-w-0 grid-rows-subgrid"
								>
									<button
										type="button"
										ref={(node) => {
											cards.current[index] = node;
										}}
										tabIndex={tabStop === index ? 0 : -1}
										aria-label={announce(
											[
												inlinePlainText(date),
												inlinePlainText(event.label),
												description && inlinePlainText(description),
												hl
													? t("ui.chat.inline_chart.highlighted_mark")
													: undefined,
											],
											index,
											n,
										)}
										aria-expanded={expanded}
										aria-controls={expanded ? detailId : undefined}
										data-lo-timeline-card=""
										data-lo-timeline-highlight={hl ? "true" : undefined}
										data-lo-timeline-active={expanded ? "true" : undefined}
										onFocus={() => setCursor(index)}
										onKeyDown={(e) => onKeyDown(e, index)}
										onClick={() => {
											setCursor(index);
											setOpened(expanded ? null : index);
											if (!expanded) revealCard(index);
										}}
										className={cn(
											"mx-2 row-span-3 grid min-w-0 cursor-pointer grid-rows-subgrid items-start rounded-md border p-3 text-start focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-accent",
											COLOR_TRANSITION,
											hl
												? "border-accent bg-accent/10"
												: expanded
													? "border-control bg-surface"
													: "border-transparent bg-surface",
											// Keep the measured highlight wash constant; only reinforce its edge.
											hl
												? "hover:outline-2 hover:-outline-offset-2 hover:outline-accent"
												: "hover:border-control hover:bg-row-hover-surface",
											expanded && "outline-2 -outline-offset-2 outline-accent",
										)}
									>
										<span
											dir="auto"
											className={cn(
												"line-clamp-3 min-w-0 text-meta tabular-nums wrap-anywhere whitespace-pre-line",
												hl ? "font-medium text-ink" : "text-ink-muted",
											)}
										>
											<InlineMarkdown text={date} links="text" />
										</span>
										<span
											dir="auto"
											className={cn(
												"mt-1 line-clamp-3 min-w-0 text-body-sm leading-snug wrap-anywhere",
												hl
													? cn("font-semibold", HIGHLIGHT_INK)
													: "font-medium text-ink",
											)}
										>
											<InlineMarkdown text={event.label} links="text" />
										</span>
										{description && (
											<span
												dir="auto"
												className="mt-1 line-clamp-3 min-w-0 text-meta leading-snug text-ink-muted wrap-anywhere"
											>
												<InlineMarkdown text={description} links="text" />
											</span>
										)}
									</button>
									<div className="relative h-7 w-full">
										<div
											aria-hidden="true"
											data-lo-timeline-stem=""
											className={cn(
												"absolute bottom-3.5 left-1/2 top-0 -translate-x-1/2",
												hl ? "w-0.5 bg-accent" : "w-px bg-hairline",
											)}
										/>
										<div className="absolute bottom-0 left-1/2 flex size-7 -translate-x-1/2 items-center justify-center">
											<div
												aria-hidden="true"
												data-lo-timeline-dot=""
												className={cn(
													"rounded-full",
													hl
														? "size-3 bg-accent"
														: expanded
															? "size-2 bg-ink"
															: "size-2 bg-ink-muted",
												)}
											/>
										</div>
									</div>
								</li>
							);
						})}
					</ol>
				</div>
			</div>
			{selected && opened !== null && (
				<section
					id={detailId}
					data-lo-timeline-detail=""
					aria-labelledby={`${detailId}-label`}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							e.preventDefault();
							closeDetail();
						}
					}}
					className="mt-2 flex min-w-0 select-text items-start gap-3 px-2 text-body-sm wrap-anywhere"
				>
					<div className="min-w-0 flex-1">
						<p dir="auto" className="text-meta text-ink-muted">
							<InlineMarkdown text={presentation.dates[opened]} />
							{presentation.dates[opened] !== selected.date && (
								<>
									{" "}
									· <bdi>{presentation.sources[opened]}</bdi>
								</>
							)}
						</p>
						<p
							dir="auto"
							id={`${detailId}-label`}
							className="mt-1! font-semibold text-ink"
						>
							<InlineMarkdown text={selected.label} />
						</p>
						{selected.description && (
							<p dir="auto" className="mt-1! text-ink">
								<InlineMarkdown text={selected.description} />
							</p>
						)}
					</div>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={t("ui.common.actions.close")}
						onClick={closeDetail}
					>
						<X aria-hidden="true" />
					</Button>
				</section>
			)}
		</>
	);
}

export function InlineTimeline({ value }: { value: Timeline }) {
	const id = useId();
	const titleId = `${id}-title`; // i18n: ignore DOM id, never shown
	const spacingId = `${id}-spacing`; // i18n: ignore DOM id, never shown
	const highlightId = `${id}-highlight`; // i18n: ignore DOM id, never shown
	const dataId = `${id}-data`; // i18n: ignore DOM id, never shown
	const locale = useI18nLocale();
	const presentation = useMemo(
		() => timelinePresentation(value, locale),
		[value, locale],
	);
	const [measureRef, width] = useMeasuredWidth<HTMLElement>();
	const highlights = useMemo(
		() => highlightSet(value.highlight),
		[value.highlight],
	);
	const firstHighlightIndex = useMemo(
		() => firstHighlightedEventIndex(value, highlights),
		[value, highlights],
	);
	const highlightLabels = useMemo(
		() => timelineHighlightLabels(value, highlights),
		[value, highlights],
	);
	const hasHighlight = highlightLabels.length > 0;

	const { dataColumns, dataRows, dataSummary, emphasisRows } = useMemo(() => {
		// `locale` keeps labels, summary and memoised ChartData in step on a live
		// language switch even when `value` is unchanged.
		void locale;
		const columns: DataColumn[] = [
			{ label: t("ui.chat.inline_chart.timeline_date"), numeric: false },
			{ label: t("ui.chat.inline_chart.timeline_event"), numeric: false },
			{ label: t("ui.chat.inline_chart.timeline_details"), numeric: false },
		];
		const rows = value.events.map((event) => [
			event.date,
			event.label,
			event.description && event.description.trim().length > 0
				? event.description
				: "",
		]);
		const emphasised: number[] = [];
		value.events.forEach((event, index) => {
			if (isHighlighted(highlights, event.label)) emphasised.push(index);
		});
		return {
			dataColumns: columns,
			dataRows: rows,
			dataSummary: t("ui.chat.inline_chart.timeline_data"),
			emphasisRows: emphasised,
		};
	}, [value.events, highlights, locale]);

	const actions = useMemo(
		() => [
			{
				id: "copy-data",
				label: t("ui.chat.inline_chart.copy_data"),
				icon: FileText,
				run: () =>
					copyTextToClipboard(
						tableToMarkdown(
							dataColumns.map((column) => column.label),
							dataRows,
							[false, false, false],
						),
					),
			},
		],
		[dataColumns, dataRows],
	);

	const wide = width >= TIMELINE_WIDE_MIN_WIDTH;

	return (
		<figure
			ref={measureRef}
			className="group/inline relative min-w-0"
			data-lo-inline-ui="timeline"
		>
			{wide ? (
				<HorizontalTimeline
					value={value}
					presentation={presentation}
					titleId={titleId}
					spacingId={spacingId}
					describedBy={[spacingId, hasHighlight ? highlightId : null]
						.filter(Boolean)
						.join(" ")}
					highlights={highlights}
					firstHighlightIndex={firstHighlightIndex}
					width={width}
				/>
			) : (
				<>
					<ChartHeader
						title={presentation.title}
						titleId={titleId}
						reserveEnd={inlineToolbarWidth(1)}
					/>
					<ol
						aria-labelledby={titleId}
						aria-describedby={hasHighlight ? highlightId : undefined}
						className="mt-3! list-none ps-0"
					>
						{value.events.map((event, index) => {
							const last = index === value.events.length - 1;
							const hl = isHighlighted(highlights, event.label);
							const description =
								event.description && event.description.trim().length > 0
									? event.description
									: undefined;
							return (
								<li
									// biome-ignore lint/suspicious/noArrayIndexKey: events are positional milestones and labels/dates may repeat.
									key={index}
									data-lo-timeline-item={index}
									className="flex min-w-0 items-stretch gap-3"
								>
									<div
										aria-hidden="true"
										className="flex w-4 shrink-0 flex-col items-center self-stretch"
									>
										<div className="mt-[3px] flex size-3 shrink-0 items-center justify-center">
											<div
												className={cn(
													"rounded-full",
													hl ? "size-3 bg-accent" : "size-2 bg-ink-muted",
												)}
											/>
										</div>
										{!last && (
											/* No top margin: a margin between dot box and line
											   breaks rail continuity across the inter-item gap. */
											<div className="w-px flex-1 bg-hairline" />
										)}
									</div>
									<div className={cn("min-w-0 flex-1", !last && "pb-4")}>
										<p
											className={cn(
												"text-start text-meta tabular-nums wrap-anywhere",
												hl ? "font-medium text-ink" : "text-ink-muted",
											)}
										>
											<InlineMarkdown text={presentation.dates[index]} />
											{presentation.dates[index] !== event.date && (
												<>
													{" "}
													· <bdi>{presentation.sources[index]}</bdi>
												</>
											)}
										</p>
										<p
											className={cn(
												"mt-0.5! text-start text-body-sm leading-snug wrap-anywhere",
												hl
													? "font-semibold text-accent"
													: "font-medium text-ink",
											)}
										>
											<InlineMarkdown text={event.label} />
										</p>
										{description !== undefined && (
											<p className="mt-1! text-start text-body-sm leading-snug text-ink-muted wrap-anywhere">
												<InlineMarkdown text={description} />
											</p>
										)}
									</div>
								</li>
							);
						})}
					</ol>
				</>
			)}
			<InlineVisualToolbar actions={actions} />
			<ChartHighlights id={highlightId} labels={highlightLabels} />
			<ChartData
				describedById={dataId}
				columns={dataColumns}
				rows={dataRows}
				emphasisRows={emphasisRows}
				summary={
					presentation.sourceContext
						? `${dataSummary} (${presentation.sourceContext})`
						: dataSummary
				}
				wrap
			/>
		</figure>
	);
}
