import { t } from "@shared/i18n";
/**
 * The tab's List view: a header strip, optional team sections, one row per project.
 *
 * THE VIEW IS BORDERLESS: the panel ground and its radius retired — the rows
 * are the structure, the way the detail sheet runs — and the header strip's
 * hairline went with them. Rows keep their own hairlines (the app-wide rule
 * for repeating rows), and the row ground is the page canvas, hover included.
 *
 * WHEN GROUPED, THE SECTIONS ARE TEAMS: the same `groupByTeam` rule the board's
 * columns and the timeline run, headers pinned `top-0` inside the scroller so
 * the current team stays named while its rows scroll under it and the next
 * header pushes it out — the ordinary sticky contract, which is all the
 * "pin and push" behaviour needs. A header's ground is the `surface` rung, one
 * lightness step above the rows' `canvas` (issue #703, reshaped on operator
 * direction to a List-only division): the opaque fill spans the rows' own box,
 * so what scrolls under it is fully covered, and `TeamSectionHeader`'s comment
 * carries the measurement and the rejected rungs. The band carries no rule:
 * the step is the division.
 *
 * THE COLUMNS ARE THE DESIGN'S OWN LIST, in its order — name, status,
 * target date, estimate, milestone `n/m`, live count, progress age with the
 * stale label — and each one takes its value from `project-model.ts` rather
 * than formatting anything inline, so the copy a test can pin is the copy the
 * reader sees.
 *
 * THE COLUMN STRIP IS A CONTROL, NOT A CAPTION: each header is a real button
 * that opens that column's menu — the column's sort actions above its facet's
 * options, the same panel the toolbar's Filters button opens — and the strip
 * carries real table semantics (`role="row"` / `role="columnheader"` with
 * `aria-sort`) so the sort state a screen reader hears is the sort the list is
 * in, not a category a reviewer inferred from a glyph. The strip is ONE tab
 * stop with a roving tabindex: Left/Right move between the visible headers,
 * Enter/Space opens the focused one. The button never grows a display
 * utility of its own — the shed columns' responsive display classes live on the
 * CELL, because a second display class on the same element would be resolved
 * by the class merge and stop the shedding.
 *
 * RESPONSIVENESS IS COLUMN SHEDDING, not wrapping: this panel sits inside a
 * collapsible rail and a resizable window, so it is a `@container` and the
 * secondary columns are hidden before they squeeze the name to a stub. Target
 * and progress move under name and status on compact rows. Alignment is
 * per-column widths on a flex row, so a hidden column cannot shift its neighbours into
 * tracks the header no longer names (the header and the rows run the same
 * column list through the same plan function, which is what keeps them
 * aligned).
 *
 * EVERY ROW IS A BUTTON. The whole row opens the detail: a per-cell link would
 * add six tab stops per row and make the target "the row", which a pointer
 * user reads as true and a keyboard user could not reach.
 */

import { Popover, PopoverContent, PopoverTrigger } from "@shared/components/ui";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	ArrowDown,
	ArrowUp,
	CalendarClock,
	ChevronsUpDown,
} from "lucide-react";
import type { FC, KeyboardEvent as ReactKeyboardEvent } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { DesktopProject } from "../../../../../shared/desktop-control-contract";
import type {
	FilterFacetKey,
	FilterOptionValue,
	FilterState,
} from "../project-filters";
import {
	groupByTeam,
	listRowMeta,
	milestoneCountLabel,
	progressAge,
	progressAgePhrase,
	projectDisplayName,
	projectOverdue,
	projectStatusMeta,
	projectTeamName,
} from "../project-model";
import {
	type SortDirection,
	type SortKey,
	type SortSpec,
	sortProjects,
} from "../project-sort";
import {
	FilterPopoverScroll,
	ProjectFiltersPanel,
} from "./project-filters-panel";
import { ProjectStatusIcon } from "./project-status-icon";
import { TeamSectionHeader } from "./team-section-header";

type ProjectListProps = {
	projects: DesktopProject[];
	grouped?: boolean;
	/** Read once per render by the page, the schedules page's own rule. */
	nowMs: number;
	onOpen: (project: DesktopProject) => void;
	/** The explicit column sort in force, or `null` for the arriving order. */
	sort: SortSpec | null;
	onSortChange: (spec: SortSpec | null) => void;
	/*
	 * The column menus' scoped panels derive their counts from the QUERY-ADMITTED
	 * rows (the same population the toolbar popover counts over), never from the
	 * whole listing: a count that ignored the query would describe a list nobody
	 * is looking at. The page hands the search's own row set — the backend
	 * index's answer when it served, the client matcher's otherwise — so the
	 * counts and the list cannot disagree about which rows exist; the `query`
	 * string rides along for the panel's "is a search on" predicate only.
	 */
	searchPopulation: DesktopProject[];
	filters: FilterState;
	query: string;
	todayMs: number;
	onToggleFilter: (facet: FilterFacetKey, value: FilterOptionValue) => void;
	onClearFilters: () => void;
	/**
	 * The team's readable name for the group headings (round 1, D5). A PROP
	 * rather than a query in here, because this list renders and the page owns
	 * the reads (the same rule `nowMs` follows); absent - a test, a story with
	 * no catalogue - the slug renders exactly as it always did.
	 */
	teamLabelFor?: (slug: string) => string;
};

/** One column's plan: how it sheds, how wide it is, and what its menu does. */
type Column = {
	key: string;
	label: string;
	/** Applied to both the header cell and every row cell. */
	className: string;
	/** The key this column's sort actions order by. */
	sort: SortKey;
	/**
	 * The facet its menu scopes to. The name column has NONE: its rows are what
	 * the search field finds, so its menu is sort actions only.
	 */
	facet: FilterFacetKey | null;
};

/*
 * Budget the name BEFORE admitting a column. Each breakpoint reserves at
 * least 12rem for it after both gutters (4.5rem), gaps (0.75rem each) and
 * the visible fixed widths. E.g. at 40rem only status and target take a
 * track; progress is still on the second line. Header and body share the plan.
 */
const COLUMNS: Column[] = [
	{
		key: "name",
		get label() {
			return t("ui.projects.project_list.project");
		},
		className: "min-w-0 flex-1",
		sort: "name",
		facet: null,
	},
	{
		key: "status",
		get label() {
			return t("ui.projects.project_list.status");
		},
		className: "w-24 shrink-0 @[24rem]:w-28",
		sort: "status",
		facet: "status",
	},
	{
		key: "target",
		get label() {
			return t("ui.projects.project_list.target");
		},
		className: "hidden w-36 shrink-0 @[34rem]:block",
		sort: "target",
		facet: "target",
	},
	{
		key: "estimate",
		get label() {
			return t("ui.projects.project_list.estimate");
		},
		className: "hidden w-20 shrink-0 @[59rem]:block",
		sort: "estimate",
		facet: "estimate",
	},
	{
		key: "milestones",
		get label() {
			return t("ui.projects.project_list.milestones");
		},
		className: "hidden w-28 shrink-0 @[52rem]:block",
		sort: "milestones",
		facet: "milestones",
	},
	{
		key: "live",
		get label() {
			return t("ui.projects.project_list.live");
		},
		className: "hidden w-16 shrink-0 @[64rem]:block",
		sort: "live",
		facet: "live",
	},
	{
		key: "progress",
		get label() {
			return t("ui.projects.project_list.progress");
		},
		className: "hidden w-36 shrink-0 @[44rem]:block",
		sort: "progress",
		facet: "progress",
	},
];

/**
 * The progress cell's own text, short because the column's header already says
 * "Progress": the age token, or an honest "not reported". The full sentence
 * ("reported 2h ago by session …") belongs to the detail screen's Progress
 * section, where there is room for it — in the narrower cell the sentence was
 * truncated to "reported 6…" beside the stale label, which is a number the
 * reader cannot finish reading.
 */
function progressCellText(project: DesktopProject, nowMs: number): string {
	const age = progressAge(project.progress_updated_at, nowMs);
	if (age.kind === "unknown") return t("ui.projects.project_list.not_reported");
	return progressAgePhrase(age);
}

/**
 * The sorted column's indicator: the glyph's SHAPE carries the direction, and
 * it is `aria-hidden` because `aria-sort` on the header cell already says what
 * it draws — a reader hearing "Target, sort descending, descending" has been
 * told twice. The 10px glyph leaves room for labels in compact columns.
 *
 * THE RESTING GLYPH IS PART OF THE CONTRACT (design round 1, D1): a sortable
 * column that is NOT sorted draws the neutral double chevron, because without
 * it the strip is visually identical to a plain caption and per-column sorting
 * is discoverable only by sweeping the pointer across it. This mirrors
 * `chat/pickers/panels/primitives/data-table.tsx`'s `SortHeaderButton`, whose
 * shape rule is "a single chevron in the active direction, a neutral double
 * chevron otherwise", and it is where that file's hover step lands too: the
 * neutral glyph rests at `text-ink-dim` and steps to `text-ink` with the
 * button's own hover (the `group` class is the hook for exactly that).
 */
const SortGlyph: FC<{ direction: SortDirection }> = ({ direction }) =>
	direction === "asc" ? (
		<ArrowUp size={10} className="shrink-0" aria-hidden="true" />
	) : (
		<ArrowDown size={10} className="shrink-0" aria-hidden="true" />
	);

export const ProjectList: FC<ProjectListProps> = ({
	projects,
	grouped = false,
	nowMs,
	onOpen,
	sort,
	onSortChange,
	searchPopulation,
	filters,
	query,
	todayMs,
	onToggleFilter,
	onClearFilters,
	teamLabelFor = (name) => name,
}) => {
	/* The reader's locale for the row meta: device before a backend answers,
	 * the backend's resolved language after (the i18n store). */
	const locale = useI18nLocale();
	/*
	 * ORDER FIRST, THEN GROUP: an explicit sort orders the rows and
	 * `groupByTeam` buckets them without touching the order inside a bucket, so
	 * the sections stay alphabetical while the rows inside each one are in the
	 * sort's order (the design's "sorting applies within each section",
	 * achieved without a second sort). Without an explicit sort the rows are in
	 * the order the page derived. The sort is a NEW array either way — the
	 * page's memo chain depends on the input reference staying the input
	 * reference.
	 */
	const ordered = sort ? sortProjects(projects, sort) : projects;
	const renderRow = (project: DesktopProject) => (
		<ProjectRow
			key={project.id}
			project={project}
			locale={locale}
			todayMs={todayMs}
			nowMs={nowMs}
			onOpen={onOpen}
		/>
	);
	/* The prefix every section heading's id is built from (U2). */
	const listId = useId();
	/*
	 * Each section's heading id, and the name its own list points at (UX review
	 * round 1, U2). `useId` rather than the team name: a name is user data (it can
	 * be blank, repeat, or hold spaces and quotes) while an id has to be unique in
	 * the document, and the index is stable within the group pass.
	 */
	const sectionHeadingId = (index: number) => `${listId}-team-${index}`;
	/*
	 * THE STRIP IS ONE TAB STOP (roving tabindex): the header the reader was
	 * last on carries `tabindex=0` and every other header -1, so the strip adds
	 * ONE stop to a document walk rather than seven, and Left/Right move
	 * between the headers that are actually visible — a shed column cannot take
	 * focus, so the walk skips it instead of stranding the caret.
	 */
	const [activeHeader, setActiveHeader] = useState(0);
	const headerRefs = useRef<(HTMLButtonElement | null)[]>([]);
	// A resize can hide the only tab stop while focus is elsewhere. Return
	// the next entry to Project without moving focus away from another control.
	useLayoutEffect(() => {
		const active = headerRefs.current[activeHeader];
		if (!activeHeader || !active || typeof ResizeObserver === "undefined")
			return;
		const observer = new ResizeObserver(() => {
			if (active.offsetParent === null) setActiveHeader(0);
		});
		observer.observe(active);
		return () => observer.disconnect();
	}, [activeHeader]);
	const moveHeader = (from: number, delta: 1 | -1) => {
		const count = COLUMNS.length;
		for (let step = 1; step <= count; step += 1) {
			const candidate = (from + delta * step + count * count) % count;
			const node = headerRefs.current[candidate];
			if (node && node.offsetParent !== null) {
				setActiveHeader(candidate);
				node.focus();
				return;
			}
		}
	};
	const onHeaderKeyDown =
		(index: number) => (event: ReactKeyboardEvent<HTMLButtonElement>) => {
			if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
			event.preventDefault();
			const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
			moveHeader(index, (event.key === "ArrowRight") !== rtl ? 1 : -1);
		};

	return (
		<div
			className="@container flex min-h-0 flex-1 flex-col"
			data-testid="project-list"
		>
			{/*
			 * THE STRIP'S TABLE SEMANTICS ARE REAL ELEMENTS (U3, and
			 * `data-table.tsx`'s own contract): a real table with one header row,
			 * real `<th scope="col">` cells carrying `aria-sort`, and the real
			 * `<button>` inside — role attributes on divs would describe the same
			 * thing with less to stand on. The table is the HEADER STRIP's own
			 * host, not a claim about the list below: those rows are buttons, not
			 * tabular cells, and the table is deliberately display:block so the
			 * flex row inside it lays out as the strip always has (a `table`
			 * display would wrap the flex boxes in anonymous table rows).
			 */}
			<table
				className="block shrink-0"
				aria-label={t("ui.projects.project_list.project_columns")}
			>
				<thead className="block">
					<tr
						/*
						 * 36px, not 12: the page no longer insets this region, so the strip
						 * restates the sum it used to sit inside - the 24px page gutter plus
						 * the 12 the columns below carry - and stays flush with the scrolled
						 * rows. The scroller itself (`ul` below) carries the 24 as its own
						 * padding, so its bar rides the VIEW's edge, not an inset's.
						 */
						className="flex items-center gap-3 px-9 py-2 text-meta text-ink-muted"
					>
						{COLUMNS.map((column, index) => {
							const active = sort !== null && sort.key === column.sort;
							return (
								<th
									key={column.key}
									scope="col"
									aria-sort={
										active
											? sort.direction === "desc"
												? "descending"
												: "ascending"
											: "none"
									}
									className={cn(column.className, "p-0 text-start font-normal")}
								>
									<Popover>
										<PopoverTrigger asChild>
											<button
												type="button"
												ref={(node) => {
													headerRefs.current[index] = node;
												}}
												tabIndex={index === activeHeader ? 0 : -1}
												data-project-column={column.key}
												title={column.label}
												onFocus={() => setActiveHeader(index)}
												onKeyDown={onHeaderKeyDown(index)}
												className={cn(
													"group flex min-h-6 w-full min-w-0 items-center gap-1 rounded-xs text-start",
													"transition-colors duration-fast ease-out-quart",
													active ? "text-ink" : "hover:text-ink",
												)}
											>
												<span className="truncate">{column.label}</span>
												{active ? (
													<SortGlyph direction={sort.direction} />
												) : (
													<ChevronsUpDown
														size={10}
														className="shrink-0 text-ink-dim transition-colors duration-fast ease-out-quart group-hover:text-ink"
														aria-hidden="true"
													/>
												)}
											</button>
										</PopoverTrigger>
										<PopoverContent
											align="start"
											aria-label={t("ui.projects.project_list.label_column", {
												label: String(column.label),
											})}
											className="w-72 p-0"
										>
											<FilterPopoverScroll>
												<ProjectFiltersPanel
													projects={searchPopulation}
													state={filters}
													query={query}
													todayMs={todayMs}
													onToggle={onToggleFilter}
													onClearAll={onClearFilters}
													scope={column.facet}
													sort={{
														key: column.sort,
														spec: sort,
														onChange: onSortChange,
													}}
												/>
											</FilterPopoverScroll>
										</PopoverContent>
									</Popover>
								</th>
							);
						})}
					</tr>
				</thead>
			</table>
			<ul
				data-lo-pane-edge-cues="bottom"
				className={cn(
					"min-h-0 flex-1 overflow-y-auto px-6 pb-3",
					grouped ? "scroll-pt-8" : "divide-y divide-hairline",
				)}
			>
				{grouped
					? groupByTeam(ordered, projectTeamName).map((group, index) => (
							<li key={group.team ?? ""}>
								<TeamSectionHeader
									team={group.team == null ? null : teamLabelFor(group.team)}
									count={group.items.length}
									headingId={sectionHeadingId(index)}
									className="sticky top-0 z-10"
									data-glass-plane="band-backdrop"
									data-project-team={group.team ?? ""}
								/>
								<ul
									aria-labelledby={sectionHeadingId(index)}
									className="divide-y divide-hairline"
								>
									{group.items.map(renderRow)}
								</ul>
							</li>
						))
					: ordered.map(renderRow)}
			</ul>
		</div>
	);
};

const ProjectRow: FC<
	Pick<ProjectListProps, "nowMs" | "todayMs" | "onOpen"> & {
		project: DesktopProject;
		locale: string;
	}
> = ({ project, locale, nowMs, todayMs, onOpen }) => {
	const meta = new Map(
		listRowMeta(project, locale).map(({ key, text }) => [key, text]),
	);
	const name = projectDisplayName(project);
	const status = projectStatusMeta(project.status).label;
	const milestones = milestoneCountLabel(
		project.milestones_completed,
		project.milestones_total,
	);
	const overdue = projectOverdue(project, todayMs);
	// A completed row dates itself from the day it finished, not its old promise.
	const date = meta.get("completed") ?? meta.get("target");
	const target = date && (
		<span
			className={cn(
				"flex items-center gap-1",
				overdue && "font-medium text-warning",
			)}
		>
			{overdue && (
				<>
					<CalendarClock aria-hidden="true" className="size-3.5 shrink-0" />
					<span className="sr-only">
						{t("ui.projects.project_model.overdue")}
					</span>
				</>
			)}
			<span className="truncate" title={date}>
				{date}
			</span>
		</span>
	);
	const progress = progressCellText(project, nowMs);
	const age = (
		<span
			className={cn(
				"flex items-center gap-1.5",
				project.progress_stale && "text-warning",
			)}
		>
			<span className="truncate" title={progress}>
				{progress}
			</span>
			{project.progress_stale && (
				<span className="max-w-full shrink-0 truncate font-medium">
					{t("ui.projects.project_model.stale")}
				</span>
			)}
		</span>
	);
	return (
		<li>
			<button
				type="button"
				onClick={() => onOpen(project)}
				data-project-name={project.name}
				className={cn(
					"flex min-h-10 w-full items-start gap-3 px-3 py-2 text-start text-meta text-ink-muted tabular-nums @[44rem]:items-center",
					"transition-colors duration-fast ease-out-quart hover:bg-row-hover focus-visible:-outline-offset-2!",
				)}
			>
				<span className={COLUMNS[0].className}>
					<span
						className="block truncate text-body-sm font-medium text-ink"
						title={name}
					>
						{name}
					</span>
					<span className="block @[34rem]:hidden">{target}</span>
				</span>
				<span className={COLUMNS[1].className}>
					<span className="flex items-center gap-1.5 text-body-sm text-ink">
						<ProjectStatusIcon status={project.status} />
						<span className="truncate" title={status}>
							{status}
						</span>
					</span>
					<span className="block @[44rem]:hidden">{age}</span>
				</span>
				<span className={COLUMNS[2].className}>{target}</span>
				<span
					className={cn(COLUMNS[3].className, "truncate")}
					title={meta.get("estimate")}
				>
					{meta.get("estimate")}
				</span>
				<span className={COLUMNS[4].className}>
					{milestones && (
						<span
							className="flex items-center gap-2"
							title={meta.get("milestones")}
						>
							<span
								aria-hidden="true"
								className="h-1 w-12 shrink-0 overflow-hidden rounded-xs bg-hairline forced-colors:hidden"
							>
								<span
									className="block h-full bg-accent"
									style={{
										width: `${(project.milestones_completed / project.milestones_total) * 100}%`,
									}}
								/>
							</span>
							<span aria-hidden="true" className="truncate text-ink">
								{milestones}
							</span>
							<span className="sr-only">{meta.get("milestones")}</span>
						</span>
					)}
				</span>
				<span
					className={cn(COLUMNS[5].className, "truncate")}
					title={meta.get("live")}
				>
					{meta.get("live")}
				</span>
				<span className={COLUMNS[6].className}>{age}</span>
			</button>
		</li>
	);
};
