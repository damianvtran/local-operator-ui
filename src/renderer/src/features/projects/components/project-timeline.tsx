import { formatDate, formatNumber, t, textDirectionFor } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
/**
 * The tab's Timeline view: a time-scaled schedule — bars, milestone marks and
 * a today marker — under a pinned name column.
 *
 * THE ARITHMETIC IS NOT HERE. `timeline-model.ts` owns the span, the tier
 * choice, the bars and the marks (pure, node-tested); this component measures
 * its own track, lays the results out in px, and paints them with role
 * classes. A schedule surface rather than a chart: deliberately NOT recharts
 * and not a second chart idiom — the numeric charts keep `chart-frame.tsx` as
 * their one home (design §11 item 14).
 *
 * ONE ROW PER DATED PROJECT, then a trailing "no dates" section naming the
 * rest — the honest degradation the design asks for, and the same split the
 * TUI's timeline draws. A project whose milestone DETAIL is still loading
 * draws its bar (the listing carries the dates) and simply has no diamonds
 * yet; the toolbar says how many are still arriving rather than a frame
 * pretending the marks are all there are.
 *
 * The sticky time axis and names share a scrollport. Optional team bands
 * stick below the axis; neither pan nor vertical scroll loses the headers.
 * Fit follows the available width. Manual zoom keeps the date at the centre
 * of the visible calendar stable, independent of the pinned name column.
 */

import { Button, Tooltip } from "@shared/components/ui";
import { Disclosure } from "@shared/components/ui/disclosure";
import { cn } from "@shared/lib/utils";
import { CalendarDays, CalendarOff, Minus, Plus } from "lucide-react";
import type { FC } from "react";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	groupByTeam,
	milestoneStatusMeta,
	projectDisplayName,
	projectStatusMeta,
	projectTeamName,
	projectsCountLabel,
} from "../project-model";
import {
	TIMELINE_TIERS,
	type TimelineItem,
	type TimelineLayout,
	type TimelineTier,
	spanDays,
	timelineBar,
	timelineLayout,
	timelineMarks,
	timelineSections,
	timelineSpan,
	timelineTicks,
	todayUtcMs,
	undatedCountLabel,
} from "../timeline-model";
import { ProjectStatusIcon } from "./project-status-icon";

const TIER_LABEL: Record<TimelineTier, string> = {
	get day() {
		return t("ui.projects.project_timeline.days");
	},
	get week() {
		return t("ui.projects.project_timeline.weeks");
	},
	get month() {
		return t("ui.projects.project_timeline.months");
	},
	get quarter() {
		return t("ui.projects.project_timeline.quarters");
	},
};

type ProjectTimelineProps = {
	items: TimelineItem[];
	grouped?: boolean;
	/** Read once per render by the page, the schedules page's own rule. */
	nowMs: number;
	onOpen: (item: TimelineItem) => void;
	/** How many projects' milestone details are still in flight. */
	pendingDetails: number;
	/** How many milestone reads FAILED — a failed read is not an empty one. */
	failedDetails: number;
	/** Refetch every failed milestone read; the page owns the queries. */
	onRetryDetails: () => void;
	/**
	 * The team's readable name for the group headers (round 1, D5 — the timeline
	 * draws the same human-read names the list headings do; the finding named
	 * the list, and this is the same defect on the same data).
	 */
	teamLabelFor?: (slug: string) => string;
};

export const ProjectTimeline: FC<ProjectTimelineProps> = ({
	items,
	grouped = false,
	nowMs,
	onOpen,
	pendingDetails,
	failedDetails,
	onRetryDetails,
	teamLabelFor = (name) => name,
}) => {
	const locale = useI18nLocale();
	const [manual, setManual] = useState<TimelineTier | null>(null);
	const [width, setWidth] = useState(0);
	const scrollRef = useRef<HTMLDivElement>(null);
	const anchor = useRef<number | null>(null);
	const [centered, setCentered] = useState(false);
	const today = todayUtcMs(nowMs);
	const span = useMemo(() => timelineSpan(items, today), [items, today]);
	const sections = useMemo(() => timelineSections(items), [items]);
	const groups = useMemo(
		() =>
			grouped
				? groupByTeam(sections.dated, (item) => projectTeamName(item.project))
				: [{ team: null, items: sections.dated }],
		[sections, grouped],
	);
	const dated = span !== null;
	useLayoutEffect(() => {
		const element = scrollRef.current;
		if (!dated || !element) return;
		// clientWidth excludes a classic scrollbar. Measuring the outer panel
		// would leave Fit horizontally scrollable as soon as a bar appeared.
		const measure = () => setWidth(element.clientWidth);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [dated]);

	const layout = useMemo(
		() => span && timelineLayout(span, width, manual),
		[span, width, manual],
	);
	const tier = layout?.tier ?? "month";
	const step = (direction: -1 | 1) => {
		const next = TIMELINE_TIERS[TIMELINE_TIERS.indexOf(tier) - direction];
		if (next) setManual(next);
	};
	const [month, setMonth] = useState("");
	const lastMonthKeyRef = useRef<string | null>(null);
	const scrollRafRef = useRef<number | null>(null);
	const scrollPendingRef = useRef(false);
	const cancelScrollCoalesce = useCallback(() => {
		if (scrollRafRef.current !== null) {
			cancelAnimationFrame(scrollRafRef.current);
			scrollRafRef.current = null;
		}
		scrollPendingRef.current = false;
	}, []);
	const readPosition = useCallback(
		(element: HTMLDivElement) => {
			if (!layout) return;
			const offset = element.scrollLeft;
			const center = layout.centerMs(offset);
			anchor.current = manual ? center : null;
			setCentered(
				(manual !== null || tier === "day") &&
					Math.abs(offset - layout.scrollFor(today)) < 1,
			);
			// A zoomed viewport can contain nothing but bare day numbers. Keep
			// its month and year in the pinned corner when the first tick leaves.
			if (tier !== "day") {
				if (lastMonthKeyRef.current !== "") {
					lastMonthKeyRef.current = "";
					setMonth("");
				}
				return;
			}
			const date = new Date(center);
			const monthKey = `${locale}|${date.getUTCFullYear()}-${date.getUTCMonth()}`;
			if (lastMonthKeyRef.current === monthKey) return;
			lastMonthKeyRef.current = monthKey;
			setMonth(
				formatDate(
					date,
					{ month: "short", year: "numeric", timeZone: "UTC" },
					locale,
				),
			);
		},
		[layout, manual, tier, today, locale],
	);
	const scheduleReadPosition = useCallback(
		(element: HTMLDivElement) => {
			if (scrollRafRef.current !== null) {
				scrollPendingRef.current = true;
				return;
			}
			// Leading-edge rAF coalescing: update immediately on the first event,
			// then coalesce rapid scroll ticks to at most one pass per frame.
			readPosition(element);
			scrollPendingRef.current = false;
			if (typeof requestAnimationFrame !== "function") return;
			const pump = () => {
				scrollRafRef.current = null;
				if (!scrollPendingRef.current) return;
				scrollPendingRef.current = false;
				const current = scrollRef.current;
				if (current) readPosition(current);
				scrollRafRef.current = requestAnimationFrame(pump);
			};
			scrollRafRef.current = requestAnimationFrame(pump);
		},
		[readPosition],
	);
	useEffect(() => cancelScrollCoalesce, [cancelScrollCoalesce]);
	const moveTo = useCallback(
		(ms: number | null) => {
			const element = scrollRef.current;
			if (!element || !layout) return;
			cancelScrollCoalesce();
			element.scrollLeft = ms === null ? 0 : layout.scrollFor(ms);
			readPosition(element);
		},
		[cancelScrollCoalesce, layout, readPosition],
	);
	useLayoutEffect(() => {
		if (!span) {
			anchor.current = null;
			return;
		}
		moveTo(manual ? (anchor.current ?? (span.startMs + span.endMs) / 2) : null);
	}, [span, manual, moveTo]);
	const jumpToday = () => {
		// Fit already contains today. Zoom one level to make the jump useful,
		// then subsequent jumps pan the user's chosen scale without changing it.
		if (manual) moveTo(today);
		else {
			anchor.current = today;
			setManual(TIMELINE_TIERS[Math.max(0, TIMELINE_TIERS.indexOf(tier) - 1)]);
		}
	};

	return (
		<div
			className="@container flex min-h-0 min-w-0 flex-1 flex-col"
			data-testid="project-timeline"
		>
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2 @[30rem]:px-9">
				<div className="flex min-w-0 items-center gap-2">
					<span
						className={cn(
							"text-meta",
							failedDetails ? "text-warning" : "text-ink-muted",
						)}
						data-timeline-note
					>
						{failedDetails > 0
							? t("ui.projects.timeline.read_failed", { count: failedDetails })
							: /*
								 * THE PENDING CLAUSE IS APPENDED, NOT SWAPPED (design item 1/
								 * §3): the sentence keeps saying the counts it already gave,
								 * and the arrival of milestone detail is a clause on the end —
								 * the old swap read as the toolbar re-indexing live while the
								 * reader watched.
								 */
								t(
									"ui.projects.project_timeline.length_dated_length_2_without_dates_value3",
									{
										length: formatNumber(sections.dated.length, {
											useGrouping: false,
										}),
										length_2: formatNumber(sections.undated.length, {
											useGrouping: false,
										}),
										value3: String(
											pendingDetails > 0
												? t(
														"ui.projects.project_timeline.loading_milestones_for_pendingdetails",
														{
															pendingDetails: formatNumber(pendingDetails, {
																useGrouping: false,
															}),
														},
													)
												: "",
										),
									},
								)}
					</span>
					{failedDetails > 0 && (
						<Button variant="tonal" size="sm" onClick={onRetryDetails}>
							{t("ui.projects.project_timeline.try_again")}
						</Button>
					)}
				</div>
				{layout && (
					<div className="flex flex-wrap items-center gap-1">
						<Button
							variant="ghost"
							size="sm"
							disabled={centered}
							onClick={jumpToday}
						>
							<CalendarDays aria-hidden="true" />
							{t("ui.projects.project_model.today")}
						</Button>
						<Button
							variant="ghost"
							size="sm"
							disabled={!manual}
							onClick={() => setManual(null)}
							title={t("ui.projects.project_timeline.fit_hint")}
						>
							{t("ui.projects.project_timeline.fit")}
						</Button>
						<span className="flex items-center gap-1">
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.projects.project_timeline.zoom_out")}
								title={t("ui.projects.project_timeline.zoom_out_coarser")}
								disabled={tier === TIMELINE_TIERS[TIMELINE_TIERS.length - 1]}
								onClick={() => step(-1)}
							>
								<Minus />
							</Button>
							<span
								className="min-w-14 text-center text-meta text-ink-muted"
								aria-live="polite"
							>
								{TIER_LABEL[tier]}
							</span>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("ui.projects.project_timeline.zoom_in")}
								title={t("ui.projects.project_timeline.zoom_in_finer")}
								disabled={tier === TIMELINE_TIERS[0]}
								onClick={() => step(1)}
							>
								<Plus />
							</Button>
						</span>
					</div>
				)}
			</div>

			{layout && (
				// Time and scrollLeft advance to the right in every locale. Keep
				// that boundary on the calendar, not the toolbar or disclosure.
				<div
					ref={scrollRef}
					dir="ltr"
					data-lo-pane-edge-cues="bottom"
					className={cn(
						"isolate min-h-0 flex-1 overflow-auto pb-6",
						grouped ? "scroll-pt-15" : "scroll-pt-8",
					)}
					onScroll={({ currentTarget }) => scheduleReadPosition(currentTarget)}
				>
					<div style={{ width: layout.namePx + layout.trackPx }}>
						<Axis layout={layout} today={today} locale={locale} month={month} />
						{groups.map((group) => (
							// Each heading sticks within its own group, one axis height
							// below the top; the next group pushes it out, not over the axis.
							<div key={group.team ?? ""}>
								{grouped && (
									<div
										className="sticky top-8 z-20 flex h-7 items-stretch bg-surface"
										data-project-team={group.team ?? ""}
										data-glass-plane="band-backdrop"
									>
										<h3
											className="sticky left-0 flex shrink-0 items-center gap-2 ps-4 pe-3 text-meta @[30rem]:ps-9"
											style={{ width: layout.namePx }}
										>
											<span dir="auto" className="truncate text-ink">
												{group.team == null
													? t("ui.projects.project_model.no_team")
													: teamLabelFor(group.team)}
											</span>
											<span
												className="shrink-0 text-ink-muted tabular-nums"
												aria-label={projectsCountLabel(group.items.length)}
											>
												{formatNumber(group.items.length)}
											</span>
										</h3>
									</div>
								)}
								{group.items.map((item) => (
									<TimelineRow
										key={item.project.id}
										item={item}
										layout={layout}
										today={today}
										onOpen={() => onOpen(item)}
									/>
								))}
							</div>
						))}
					</div>
				</div>
			)}

			{/*
			 * THE NO-DATES CALLOUT (design §3): one line that replaces the two
			 * stacked text blocks that used to sit here — the "No dates on any
			 * project yet" sentence AND the unbounded `No dates (25): a, b, c…`
			 * run-on — with a disclosure whose panel lists the same names as
			 * buttons that still open their project. `defaultOpen` when NOTHING is
			 * dated: there is no chart to look at, so the collapsed state would
			 * hide the only content the view has. The count is the FILTERED set's
			 * (U5/M4): the page hands this component the rows the toolbar's search
			 * and facets leave, so `25 projects without dates` and the rows on
			 * screen are always the same 25 — the callout and the list can never
			 * disagree about what exists.
			 */}
			{sections.undated.length > 0 && (
				<div
					className="shrink-0 px-4 py-2 @[30rem]:px-9"
					data-project-undated-callout=""
				>
					<Disclosure
						key={dated ? "mixed" : "undated"}
						defaultOpen={sections.dated.length === 0}
						triggerClassName="text-ink hover:bg-row-hover hover:text-ink"
						chevronClassName="text-ink-dim"
						rowClassName="min-h-8 py-0"
						summary={
							<span className="flex min-w-0 items-center gap-2 text-meta">
								<CalendarOff
									size={14}
									className="shrink-0 text-ink-dim"
									aria-hidden="true"
								/>
								<span className="truncate text-ink">
									{undatedCountLabel(sections.undated.length)}
								</span>
							</span>
						}
					>
						{sections.dated.length === 0 && (
							<p className="pb-1 text-meta text-ink-muted">
								{t(
									"ui.projects.project_timeline.set_a_start_date_a_target_date_or_a_milestone_date_and_it_will_ap",
								)}
							</p>
						)}
						<ul className="flex max-h-24 flex-wrap gap-x-3 gap-y-1 overflow-y-auto">
							{sections.undated.map((item) => (
								<li key={item.project.id}>
									<button
										type="button"
										className="min-h-6 rounded-sm text-start text-body-sm text-ink [overflow-wrap:anywhere] hover:bg-row-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
										onClick={() => onOpen(item)}
									>
										{projectDisplayName(item.project)}
									</button>
								</li>
							))}
						</ul>
					</Disclosure>
				</div>
			)}
		</div>
	);
};

/** Labels sit at calendar boundaries. The model knows day spacing but not
 * the translated label widths or the user's font; suppress collisions before
 * paint, measuring the actual type rather than assuming an English month. */
const Axis: FC<{
	layout: TimelineLayout;
	today: number;
	locale: string;
	month: string;
}> = ({ layout, today, locale, month }) => {
	const { startMs, endMs, tier, namePx, trackPx, dayStart, dayCenter } = layout;
	const direction = textDirectionFor(locale);
	const ticks = useMemo(() => {
		const units = timelineTicks(startMs, endMs, tier);
		// The first visible week need not include a Monday. Give bare day
		// numbers a month to belong to even on a short, mid-month schedule.
		if (tier === "week" || tier === "day") {
			if (units[0]?.dayMs === startMs) units.shift();
			units.unshift({
				dayMs: startMs,
				major: true,
				label: formatDate(
					new Date(startMs),
					{ month: "short", day: "numeric", timeZone: "UTC" },
					locale,
				),
			});
		}
		return units;
	}, [startMs, endMs, tier, locale]);
	const labelsRef = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => {
		const axis = labelsRef.current;
		if (!axis) return;
		const labels = [
			...axis.querySelectorAll<HTMLElement>("[data-timeline-label]"),
		];
		const measure = () => {
			// Batch reads before writes. Hidden labels retain their dimensions for
			// the next resize, including a font change without a tier change.
			const widths = labels.map((label) => label.offsetWidth);
			let free = 0;
			for (const [index, label] of labels.entries()) {
				const start = dayStart(ticks[index].dayMs) + 4;
				const end = start + widths[index];
				const show = widths[index] > 0 && start >= free && end <= trackPx;
				label.style.visibility = show ? "visible" : "hidden";
				if (show) free = end + 6;
			}
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		for (const label of labels) observer.observe(label);
		return () => observer.disconnect();
	}, [ticks, trackPx, dayStart]);
	return (
		<div
			className="sticky top-0 z-30 flex h-8 items-stretch bg-canvas text-meta text-ink-muted"
			data-glass-plane="band-backdrop"
			data-timeline-axis=""
		>
			<span
				className="sticky left-0 z-10 flex shrink-0 items-center bg-canvas ps-4 pe-3 @[30rem]:ps-9"
				data-glass-plane="band-backdrop"
				style={{ width: namePx }}
			>
				<span
					dir={direction}
					className={cn("truncate", month && "hidden @[36rem]:block")}
				>
					{t("ui.projects.project_list.project")}
				</span>
				{month && (
					<span
						dir={direction}
						className="ml-auto truncate font-medium text-ink"
						title={month}
					>
						{month}
					</span>
				)}
			</span>
			<span
				ref={labelsRef}
				className="relative block min-w-0 flex-1 overflow-hidden tabular-nums"
			>
				{ticks.map((tick) => (
					<span
						key={tick.dayMs}
						className="absolute inset-y-0 flex items-center ps-1"
						style={{ left: dayStart(tick.dayMs) }}
					>
						<span
							aria-hidden="true"
							className={cn(
								"absolute bottom-0 left-0 w-px bg-hairline",
								tick.major ? "h-5" : "h-2",
							)}
						/>
						<span
							data-timeline-label=""
							dir={direction}
							className={cn(
								"whitespace-nowrap",
								tick.major && "font-medium text-ink",
							)}
						>
							{tick.label}
						</span>
					</span>
				))}
				<span
					data-timeline-today=""
					className="absolute bottom-0 size-2 -translate-x-1/2 rounded-full bg-ink forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none"
					style={{ left: dayCenter(today) }}
					title={formatDay(today)}
				/>
			</span>
		</div>
	);
};

const formatDay = (dayMs: number) =>
	formatDate(new Date(dayMs), { dateStyle: "medium", timeZone: "UTC" });

/** One focus stop per project. The same tooltip describes the dates to a
 * keyboard reader and a pointer, including coincident milestone diamonds. */
const TimelineRow: FC<{
	item: TimelineItem;
	layout: TimelineLayout;
	today: number;
	onOpen: () => void;
}> = ({ item, layout, today, onOpen }) => {
	const { project } = item;
	const { namePx, pxPerDay, dayStart, dayCenter } = layout;
	const bar = timelineBar(item);
	const marks = timelineMarks(item);
	const name = projectDisplayName(project);
	const range =
		bar &&
		(bar.fromMs === bar.toMs
			? formatDay(bar.fromMs)
			: `${formatDay(bar.fromMs)} – ${formatDay(bar.toMs)}`);
	return (
		<Tooltip
			disableHoverableContent
			align="start"
			collisionPadding={8}
			className="max-w-sm [overflow-wrap:anywhere]"
			content={
				<span className="flex flex-col gap-1">
					<span aria-hidden="true" className="font-medium">
						{name} · {projectStatusMeta(project.status).label}
					</span>
					{range && <span className="tabular-nums">{range}</span>}
					{marks.map((mark) => (
						<span key={`${mark.name}-${mark.dayMs}`}>
							{mark.name} · {milestoneStatusMeta(mark.status).label} ·{" "}
							{formatDay(mark.dayMs)}
						</span>
					))}
				</span>
			}
		>
			<button
				type="button"
				onClick={onOpen}
				data-project-name={project.name}
				className="group flex h-10 w-full items-stretch text-start transition-colors duration-fast ease-out-quart hover:bg-row-hover focus-visible:-outline-offset-2!"
			>
				<span
					className="sticky left-0 z-10 flex shrink-0 items-center gap-2 border-e border-hairline bg-canvas ps-4 pe-3 group-hover:bg-row-hover @[30rem]:ps-9"
					data-glass-plane="band-backdrop"
					style={{ width: namePx }}
				>
					<ProjectStatusIcon status={project.status} />
					<span dir="auto" className="sr-only">
						{projectStatusMeta(project.status).label}
					</span>
					<span
						dir="auto"
						className="truncate text-body-sm font-medium text-ink"
					>
						{name}
					</span>
				</span>
				<span aria-hidden="true" className="relative block min-w-0 flex-1">
					<span
						data-timeline-today-line=""
						className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-ink forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none"
						style={{ left: dayCenter(today) }}
					/>
					{bar && (
						// Keep the whole span at or above the accent/75 floor;
						// the matte highlight adds only the same palette ink.
						<span
							data-timeline-bar=""
							className="absolute top-1/2 h-2.5 min-w-px -translate-y-1/2 rounded-xs bg-accent/75 bg-gradient-to-b from-accent/50 to-transparent [[data-glass~=canvas]_&]:bg-none forced-colors:bg-none forced-colors:bg-[Highlight] forced-colors:forced-color-adjust-none"
							style={{
								left: dayStart(bar.fromMs),
								width: spanDays(bar.fromMs, bar.toMs) * pxPerDay,
							}}
						/>
					)}
					{marks.map((mark) => (
						<span
							key={`${mark.name}-${mark.dayMs}`}
							data-milestone={mark.status}
							className={cn(
								"absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 border-2 border-canvas forced-colors:border-[CanvasText]",
								mark.status === "completed" && "bg-success",
								mark.status === "overdue" && "bg-warning",
								mark.status === "upcoming" && "border-ink-muted bg-surface",
							)}
							style={{ left: dayCenter(mark.dayMs) }}
						/>
					))}
				</span>
			</button>
		</Tooltip>
	);
};
