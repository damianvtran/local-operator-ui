/**
 * `timeline`: dated milestones with optional prose annotations and highlighted
 * turning points, authored in chronological order.
 *
 * WHY NOT A TIME-SCALE AXIS. `date` is a display label ("c. 1760", "1883–1911",
 * "March 2024"), never parsed into numbers: x positions are ordinal at a fixed
 * `PITCH`, and the header says so ("Evenly spaced in chronological order") so
 * equal spacing never pretends to be linear elapsed time.
 *
 * WHY ONE BOTTOM-ALIGNED ROW, NOT ALTERNATING LANES. Alternating above/below
 * lanes with 0-3 line descriptions create ragged tops, unequal stems and a
 * zig-zag eye path, and fight DOM reading order. One bottom-aligned card row
 * above one baseline keeps `date -> label -> description` on one band, fixed
 * 14px stems and exact card/stem/dot collinearity by flex construction. Wide
 * (`width >= 640`) is one horizontal scroller; below 640px (and before first
 * measurement, `width === 0`) it renders a vertical rail that inherits page
 * direction and shows full unclamped descriptions.
 */
import { Button, Tooltip } from "@shared/components/ui";
import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import { ChevronLeft, ChevronRight, FileText } from "lucide-react";
import {
	type FocusEvent as ReactFocusEvent,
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
	LiveRegion,
	highlightSet,
	isHighlighted,
	useAnnounce,
	useIsomorphicLayoutEffect,
	useMeasuredWidth,
} from "./inline-chart-frame";
import { InlineMarkdown, inlinePlainText } from "./inline-markdown";
import { copyTextToClipboard, tableToMarkdown } from "./inline-ui-export";
import type { Timeline } from "./inline-ui-parts";
import {
	InlineVisualToolbar,
	inlineToolbarWidth,
} from "./inline-visual-toolbar";

export const TIMELINE_WIDE_MIN_WIDTH = 640;
export const TIMELINE_PITCH = 240;
/** Inner track `px-4` gutter before the first `w-60` slot. */
export const TIMELINE_TRACK_PAD = 16;
/** `w-56` card (224px) centred in the 240px slot leaves an 8px gutter per side. */
const TIMELINE_CARD_WIDTH = 224;
const TIMELINE_CARD_GUTTER = (TIMELINE_PITCH - TIMELINE_CARD_WIDTH) / 2;
const COLOR_TRANSITION =
	"transition-colors duration-[120ms] motion-reduce:transition-none";

const clamp = (value: number, min: number, max: number) =>
	Math.min(max, Math.max(min, value));

/**
 * Trailing `px-4` gutter on the inner track is empty space, not cards: exclude
 * it from the scrollable range so an all-fit row never grows a pager and `Next`
 * never scrolls into dead gutter. Read from CSS so it stays in sync with `px-4`.
 */
export function timelineTrailingGutter(scroller: HTMLElement): number {
	const track = scroller.firstElementChild as HTMLElement | null;
	if (!track || typeof getComputedStyle !== "function") return 0;
	const parsed = Number.parseFloat(getComputedStyle(track).paddingInlineEnd);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function timelineMaxScroll(
	clientWidth: number,
	scrollWidth: number,
	trailingGutter = 0,
): number {
	return Math.max(0, scrollWidth - trailingGutter - clientWidth);
}

/** Pitch-rounded page step: 80% of the viewport snapped to whole slots. */
export function timelinePageStep(clientWidth: number): number {
	return Math.max(
		TIMELINE_PITCH,
		Math.round((clientWidth * 0.8) / TIMELINE_PITCH) * TIMELINE_PITCH,
	);
}

export function timelinePageLeft(
	currentLeft: number,
	clientWidth: number,
	scrollWidth: number,
	direction: -1 | 1,
	trailingGutter = 0,
): number {
	return clamp(
		currentLeft + direction * timelinePageStep(clientWidth),
		0,
		timelineMaxScroll(clientWidth, scrollWidth, trailingGutter),
	);
}

/** Card outer box in inner-track coordinates (`[24 + i*240, 248 + i*240]`). */
export function timelineCardBounds(index: number): {
	left: number;
	right: number;
} {
	const left =
		TIMELINE_TRACK_PAD + index * TIMELINE_PITCH + TIMELINE_CARD_GUTTER;
	return { left, right: left + TIMELINE_CARD_WIDTH };
}

/** Scroll offset centring event `index`'s node inside the scroller. */
export function timelineCenterLeft(
	index: number,
	clientWidth: number,
	scrollWidth: number,
	trailingGutter = 0,
): number {
	const nodeX =
		TIMELINE_TRACK_PAD + index * TIMELINE_PITCH + TIMELINE_PITCH / 2;
	return clamp(
		nodeX - clientWidth / 2,
		0,
		timelineMaxScroll(clientWidth, scrollWidth, trailingGutter),
	);
}

/**
 * Minimum breathing margin kept around an initial-revealed highlight card. 8px
 * is also `TIMELINE_CARD_GUTTER`: for a near-start highlight (index 3 at
 * `[744, 968]` in a 960px viewport) it yields `scrollLeft = 16` so card 0's left
 * edge sits at `24 - 16 = 8px` inside the viewport — every earlier card stays
 * completely unclipped instead of being sliced to expose a centred highlight.
 */
export const TIMELINE_REVEAL_MARGIN = 8;

/**
 * Initial mount position for `highlight`: `null` (leave `scrollLeft` alone)
 * when there is no highlight, no viewport, or the first highlighted card is
 * already fully visible with `TIMELINE_REVEAL_MARGIN` to spare; otherwise the
 * MINIMAL edge-reveal offset (never a yank to centre) clamped to effective
 * `maxScroll`. Pure and idempotent so tests pin offsets without layout.
 */
export function timelineInitialScrollLeft(
	firstHighlightIndex: number,
	clientWidth: number,
	scrollWidth: number,
	currentLeft = 0,
	trailingGutter = 0,
): number | null {
	if (firstHighlightIndex < 0 || clientWidth <= 0) return null;
	const { left, right } = timelineCardBounds(firstHighlightIndex);
	const margin = TIMELINE_REVEAL_MARGIN;
	if (
		left >= currentLeft + margin &&
		right <= currentLeft + clientWidth - margin
	)
		return null;
	const maxScroll = timelineMaxScroll(clientWidth, scrollWidth, trailingGutter);
	return left < currentLeft + margin
		? clamp(left - margin, 0, maxScroll)
		: clamp(right - clientWidth + margin, 0, maxScroll);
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

type ActiveEvent = {
	index: number;
	source: "pointer" | "touch" | "keyboard";
	pinned: boolean;
};

function HorizontalTimeline({
	value,
	titleId,
	spacingId,
	describedBy,
	highlights,
	firstHighlightIndex,
	width,
}: {
	value: Timeline;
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
	const [active, setActive] = useState<ActiveEvent | null>(null);
	const [scrollState, setScrollState] = useState({
		overflows: false,
		canPrev: false,
		canNext: false,
	});

	const readScrollState = useCallback(() => {
		const el = scrollerRef.current;
		if (!el) return;
		const maxScroll = timelineMaxScroll(
			el.clientWidth,
			el.scrollWidth,
			timelineTrailingGutter(el),
		);
		const next = {
			overflows: maxScroll > 1,
			canPrev: el.scrollLeft > 1,
			canNext: el.scrollLeft < maxScroll - 1,
		};
		setScrollState((previous) =>
			previous.overflows === next.overflows &&
			previous.canPrev === next.canPrev &&
			previous.canNext === next.canNext
				? previous
				: next,
		);
	}, []);

	// Initial `highlight` reveal, once per mount, before paint, instant, and
	// never touching focus or ancestor scroll positions. Narrow -> wide resize
	// mounts this subcomponent fresh; an in-place re-render never re-scrolls.
	const initialScrollDone = useRef(false);
	useIsomorphicLayoutEffect(() => {
		if (initialScrollDone.current) return;
		initialScrollDone.current = true;
		const el = scrollerRef.current;
		if (el && el.clientWidth > 0 && firstHighlightIndex >= 0) {
			const target = timelineInitialScrollLeft(
				firstHighlightIndex,
				el.clientWidth,
				el.scrollWidth,
				el.scrollLeft,
				timelineTrailingGutter(el),
			);
			if (target !== null && Math.abs(target - el.scrollLeft) > 0.5)
				scrollElementTo(el, target, "auto");
		}
		readScrollState();
		// Mount-only by design: `firstHighlightIndex`/`readScrollState` changes
		// after mount must not yank the reader back to the highlight.
	}, []);

	useIsomorphicLayoutEffect(() => {
		readScrollState();
	}, [width, n, readScrollState]);

	// Reveal ONLY inside the scroller via `scrollTo` — never `scrollIntoView`,
	// which would also scroll the transcript ancestor.
	const revealActive = useCallback(
		(index: number, mode: "center" | "nearest", smooth: boolean) => {
			const el = scrollerRef.current;
			if (!el || el.clientWidth <= 0) return;
			let left: number;
			const trailingGutter = timelineTrailingGutter(el);
			if (mode === "center") {
				left = timelineCenterLeft(
					index,
					el.clientWidth,
					el.scrollWidth,
					trailingGutter,
				);
			} else {
				const { left: cardLeft, right: cardRight } = timelineCardBounds(index);
				const viewLeft = el.scrollLeft;
				const viewRight = viewLeft + el.clientWidth;
				if (cardLeft >= viewLeft + 16 && cardRight <= viewRight - 16) return;
				const maxScroll = timelineMaxScroll(
					el.clientWidth,
					el.scrollWidth,
					trailingGutter,
				);
				left =
					cardLeft < viewLeft
						? clamp(cardLeft - 24, 0, maxScroll)
						: clamp(cardRight - el.clientWidth + 24, 0, maxScroll);
			}
			scrollElementTo(
				el,
				left,
				smooth && !prefersReducedMotion() ? "smooth" : "auto",
			);
		},
		[],
	);

	// Outside tap/click releases a pinned card (figure scope, so pager and
	// toolbar clicks never dismiss a pin).
	const isPinned = active?.pinned ?? false;
	useEffect(() => {
		if (!isPinned) return undefined;
		const outside = (event: PointerEvent) => {
			const root =
				scrollerRef.current?.closest("figure") ?? scrollerRef.current;
			if (root && !root.contains(event.target as Node)) setActive(null);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [isPinned]);

	// Non-trapping wheel assist: convert vertical wheel to horizontal scroll
	// only mid-range in the wheel's direction; at either end let it bubble to
	// the transcript untouched.
	useEffect(() => {
		const el = scrollerRef.current;
		if (!el) return undefined;
		const onWheel = (event: WheelEvent) => {
			if (event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY))
				return;
			const maxScroll = timelineMaxScroll(
				el.clientWidth,
				el.scrollWidth,
				timelineTrailingGutter(el),
			);
			const canPrevNow = el.scrollLeft > 1;
			const canNextNow = el.scrollLeft < maxScroll - 1;
			if (
				(event.deltaY > 0 && canNextNow) ||
				(event.deltaY < 0 && canPrevNow)
			) {
				event.preventDefault();
				el.scrollLeft = clamp(el.scrollLeft + event.deltaY, 0, maxScroll);
				readScrollState();
			}
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [readScrollState]);

	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const last = n - 1;
		const current = active?.index ?? null;
		let next: number | null = null;
		switch (event.key) {
			case "ArrowRight":
				next = current === null ? 0 : Math.min(last, current + 1);
				break;
			case "ArrowLeft":
				next = current === null ? 0 : Math.max(0, current - 1);
				break;
			case "Home":
				next = 0;
				break;
			case "End":
				next = last;
				break;
			case "Escape":
				if (active) {
					event.preventDefault();
					setActive(null);
				}
				return;
			default:
				// ArrowUp / ArrowDown and every other key keep scrolling the page.
				return;
		}
		event.preventDefault();
		setActive({ index: next, source: "keyboard", pinned: false });
		revealActive(next, "center", true);
	};

	const onFocus = (event: ReactFocusEvent<HTMLDivElement>) => {
		if (event.target !== event.currentTarget) return;
		let visible = true;
		try {
			visible = event.currentTarget.matches(":focus-visible");
		} catch {
			// Engine without :focus-visible treats every focus as keyboard focus.
		}
		if (!visible || active) return;
		const next = firstHighlightIndex >= 0 ? firstHighlightIndex : 0;
		setActive({ index: next, source: "keyboard", pinned: false });
		// Tab focus reveals an off-view first highlight but never yanks an
		// already-visible card away from the reader's position.
		revealActive(next, "nearest", false);
	};

	const onBlur = () => {
		setActive((previous) => (previous && !previous.pinned ? null : previous));
	};

	const pageBy = (direction: -1 | 1) => {
		const el = scrollerRef.current;
		if (!el) return;
		const left = timelinePageLeft(
			el.scrollLeft,
			el.clientWidth,
			el.scrollWidth,
			direction,
			timelineTrailingGutter(el),
		);
		scrollElementTo(el, left, prefersReducedMotion() ? "auto" : "smooth");
	};

	const prevLabel = t("ui.chat.inline_chart.timeline_prev");
	const nextLabel = t("ui.chat.inline_chart.timeline_next");
	const { overflows, canPrev, canNext } = scrollState;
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

	const activeEvent =
		active && active.index >= 0 && active.index < n
			? value.events[active.index]
			: undefined;
	const announcement =
		activeEvent && active
			? announce(
					[
						inlinePlainText(activeEvent.date),
						inlinePlainText(activeEvent.label),
						activeEvent.description === undefined
							? undefined
							: inlinePlainText(activeEvent.description),
						isHighlighted(highlights, activeEvent.label)
							? t("ui.chat.inline_chart.highlighted_mark")
							: undefined,
					],
					active.index,
					n,
				)
			: "";

	return (
		<>
			<ChartHeader
				title={value.title}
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
				tabIndex={overflows ? 0 : undefined}
				aria-labelledby={titleId}
				aria-describedby={describedBy}
				/* Physical LTR track always (X8 precedent): event 0 is leftmost and
				   ArrowRight moves later. Cards restore script direction with
				   `dir="auto"`. `-outline-offset-2` carries `!` because the global
				   unlayered `html :focus-visible` sets `outline-offset: 2px`. */
				style={{ direction: "ltr", scrollPaddingInline: 24 }}
				className={cn(
					"rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-accent",
					overflows ? "overflow-x-auto" : "overflow-x-hidden",
				)}
				onScroll={readScrollState}
				onKeyDown={onKeyDown}
				onFocus={onFocus}
				onBlur={onBlur}
			>
				<div className="relative w-max px-4 pb-2">
					{n > 1 && (
						<div
							aria-hidden="true"
							data-lo-timeline-axis=""
							className="pointer-events-none absolute h-px bg-hairline"
							/* bottom 21.5 + 1px height centres the 1px line at 22px above
							   the track bottom: `pb-2` (8px) + node centre (14px). */
							style={{
								left: TIMELINE_TRACK_PAD + TIMELINE_PITCH / 2,
								width: (n - 1) * TIMELINE_PITCH,
								bottom: 21.5,
							}}
						/>
					)}
					<ol className={cn("relative flex list-none", ENTER)}>
						{value.events.map((event, index) => {
							const hl = isHighlighted(highlights, event.label);
							const isActive = active?.index === index;
							const description =
								event.description && event.description.trim().length > 0
									? event.description
									: undefined;
							return (
								<li
									// biome-ignore lint/suspicious/noArrayIndexKey: events are positional milestones and labels/dates may repeat.
									key={index}
									data-lo-timeline-item={index}
									className="flex w-60 shrink-0 flex-col"
								>
									<div className="flex flex-1 items-end justify-center">
										{/* biome-ignore lint/a11y/useKeyWithClickEvents: pointer pin toggle; keyboard users get the same expansion through the scroller's arrow/Home/End keys, so cards add no extra tab stops. */}
										<div
											data-lo-timeline-card=""
											data-lo-timeline-highlight={hl ? "true" : undefined}
											data-lo-timeline-active={isActive ? "true" : undefined}
											onPointerEnter={(e) => {
												// Hover is mouse-only and never scrolls under a still pointer.
												if (e.pointerType !== "mouse") return;
												setActive((previous) =>
													previous?.pinned
														? previous
														: { index, source: "pointer", pinned: false },
												);
											}}
											onPointerLeave={() => {
												setActive((previous) =>
													previous &&
													!previous.pinned &&
													previous.source === "pointer"
														? null
														: previous,
												);
											}}
											onClick={() => {
												const pinning = !(
													active?.pinned && active.index === index
												);
												setActive(
													pinning
														? { index, source: "pointer", pinned: true }
														: null,
												);
												if (pinning) revealActive(index, "nearest", true);
											}}
											className={cn(
												"w-56 cursor-pointer rounded-md border p-3",
												COLOR_TRANSITION,
												hl
													? "border-accent bg-accent/10"
													: isActive
														? "border-control bg-surface"
														: "border-transparent bg-surface",
											)}
										>
											<p
												dir="auto"
												className={cn(
													"line-clamp-2 text-meta tabular-nums",
													hl ? "font-medium text-ink" : "text-ink-muted",
												)}
											>
												<InlineMarkdown text={event.date} links="text" />
											</p>
											<p
												dir="auto"
												className={cn(
													"mt-1! line-clamp-3 text-body-sm leading-snug wrap-anywhere",
													hl
														? cn("font-semibold", HIGHLIGHT_INK)
														: isActive
															? "font-semibold text-ink"
															: "font-medium text-ink",
												)}
											>
												<InlineMarkdown text={event.label} links="text" />
											</p>
											{description !== undefined && (
												<p
													dir="auto"
													className={cn(
														"mt-1! text-meta leading-snug text-ink-muted wrap-anywhere",
														!isActive && "line-clamp-3",
													)}
												>
													<InlineMarkdown text={description} links="text" />
												</p>
											)}
										</div>
									</div>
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
														: isActive
															? "size-2.5 bg-ink"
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
			<LiveRegion text={announcement} />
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
						title={value.title}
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
											<InlineMarkdown text={event.date} />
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
				summary={dataSummary}
				wrap
			/>
		</figure>
	);
}
