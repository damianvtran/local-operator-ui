import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
/**
 * `table` and `spreadsheet`: exact values, so a grid rather than a chart.
 * Heatmaps moved to their own cell renderer (`inline-heatmap-chart.tsx`).
 *
 * Tables read at the answer body step (`text-body-sm`, matching prose) and
 * are interactive: sortable column headers cycle ascending → descending →
 * original order (numeric-aware, nulls last, stable); the hover/focus toolbar
 * carries a search toggle that reveals a borderless row filter, a
 * clear-filters action while any view is active, and Markdown/CSV/JSON export
 * of the visible rows.
 */
import {
	ArrowDown,
	ArrowUp,
	ArrowUpDown,
	Braces,
	FileSpreadsheet,
	FileText,
	ListX,
	Search,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useCaptionClearance } from "./inline-chart-frame";
import { InlineMarkdown, inlinePlainText } from "./inline-markdown";
import {
	type SortDirection,
	copyTextToClipboard,
	filterTableRows,
	inferNumericColumns,
	sortTableRows,
	tableToCsv,
	tableToJson,
	tableToMarkdown,
} from "./inline-ui-export";
import type { InlineUi } from "./inline-ui-parts";
import {
	InlineVisualToolbar,
	inlineToolbarWidth,
} from "./inline-visual-toolbar";

type Table = Extract<InlineUi, { type: "table" | "spreadsheet" }>;

// Cache Intl.NumberFormat per locale; constructing one per grid render is costly.
const numberFormatCache = new Map<string, Intl.NumberFormat>();
function getGridNumberFormat(locale: string): Intl.NumberFormat {
	let formatter = numberFormatCache.get(locale);
	if (!formatter) {
		formatter = new Intl.NumberFormat(locale, {
			maximumSignificantDigits: 21,
		});
		numberFormatCache.set(locale, formatter);
	}
	return formatter;
}

type TableSort = { column: number; direction: SortDirection };

function InlineDataGrid({
	titleId,
	columns,
	rows,
	numeric,
	total,
	query,
	onQueryChange,
	sort,
	onSort,
	sheet,
	highlightSet,
	searchOpen,
	onCloseSearch,
}: {
	titleId: string;
	columns: string[];
	rows: (string | number | null)[][];
	numeric: readonly boolean[];
	total: number;
	query: string;
	onQueryChange: (query: string) => void;
	sort: TableSort | null;
	onSort: (column: number) => void;
	sheet?: boolean;
	highlightSet?: ReadonlySet<string>;
	searchOpen: boolean;
	onCloseSearch: () => void;
}) {
	const locale = useI18nLocale();
	const number = getGridNumberFormat(locale);
	const hasRowHeader = Boolean(sheet);
	const searching = query.trim().length > 0;
	const searchRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (searchOpen) searchRef.current?.focus();
	}, [searchOpen]);
	return (
		<section aria-labelledby={titleId} className="min-w-0">
			{searchOpen && (
				<div className="mb-1.5 flex flex-wrap items-center gap-2">
					<div
						className={cn(
							"flex min-w-0 flex-1 items-center gap-2 rounded-sm px-1",
							"has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-2",
							"has-[:focus-visible]:outline-accent has-[:focus-visible]:outline-offset-2",
						)}
					>
						<Search
							aria-hidden="true"
							className="size-3.5 shrink-0 text-ink-dim"
						/>
						<input
							ref={searchRef}
							type="search"
							value={query}
							onChange={(event) => onQueryChange(event.target.value)}
							onKeyDown={(event) => {
								// An IME candidate window owns Escape while composing.
								if (event.key !== "Escape" || event.nativeEvent.isComposing)
									return;
								event.preventDefault();
								onCloseSearch();
							}}
							placeholder={t("ui.chat.canonical.inline_ui.table.search")}
							aria-label={t("ui.chat.canonical.inline_ui.table.search")}
							/* The field is borderless; Chromium's native cancel × would draw
							   a second, unstyled clear inside it. Other app search fields
							   hide it the same way (design review D5). */
							className="h-8 min-w-0 flex-1 border-0 bg-transparent p-0 text-body-sm text-ink outline-none placeholder:text-ink-dim [&::-webkit-search-cancel-button]:hidden"
						/>
					</div>
					{searching && (
						<span
							aria-live="polite"
							className="text-ink-muted text-meta tabular-nums"
						>
							{t("ui.chat.canonical.inline_ui.table.rows_shown", {
								shown: rows.length,
								total,
							})}
						</span>
					)}
				</div>
			)}
			{/* As with MarkdownTable, Chromium adds a keyboard stop only when
			    this box actually scrolls. Fitting grids stay out of the tab order. */}
			<div className="max-w-full overflow-x-auto focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2">
				<table
					aria-labelledby={titleId}
					className="w-full text-start text-body-sm"
				>
					<thead className="border-hairline border-b text-ink-muted">
						<tr className={sheet ? "divide-x divide-hairline" : undefined}>
							{hasRowHeader && <td aria-hidden="true" />}
							{Array.from(columns.entries(), ([index, column]) => {
								const sorted = sort?.column === index ? sort.direction : null;
								return (
									<th
										key={`column-${index}`}
										scope="col"
										aria-sort={
											sorted === "asc"
												? "ascending"
												: sorted === "desc"
													? "descending"
													: "none"
										}
										className={cn(
											"min-w-16 whitespace-nowrap px-2 text-start font-medium",
											numeric[index] && "text-end",
										)}
									>
										<button
											type="button"
											aria-label={t(
												"ui.chat.canonical.inline_ui.table.sort_column",
												/* The accessible name is plain text: the visible
												   header paints markdown, the name never reads markers. */
												{ column: inlinePlainText(column) },
											)}
											onClick={() => onSort(index)}
											className={cn(
												"-mx-1 flex min-h-6 w-[calc(100%+0.5rem)] items-center gap-1 rounded-sm px-1 py-1.5 font-medium text-ink-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2",
												numeric[index] ? "justify-end" : "justify-start",
											)}
										>
											{/* Inside the sort button: link runs stay text so no anchor
											    nests in a control and a click sorts instead of opening. */}
											<InlineMarkdown text={column} links="text" />
											{sorted === "asc" ? (
												<ArrowUp aria-hidden="true" className="size-3.5" />
											) : sorted === "desc" ? (
												<ArrowDown aria-hidden="true" className="size-3.5" />
											) : (
												<ArrowUpDown
													aria-hidden="true"
													className="size-3.5 text-ink-dim"
												/>
											)}
										</button>
									</th>
								);
							})}
						</tr>
					</thead>
					<tbody className="divide-y divide-hairline text-ink">
						{rows.length === 0 && searching ? (
							<tr>
								<td
									colSpan={columns.length + (hasRowHeader ? 1 : 0)}
									className="px-2 py-3 text-center text-ink-muted"
								>
									{t("ui.chat.canonical.inline_ui.table.no_matches")}
								</td>
							</tr>
						) : (
							Array.from(rows.entries(), ([index, row]) => {
								const highlighted =
									highlightSet !== undefined &&
									row[0] !== null &&
									row[0] !== undefined &&
									highlightSet.has(String(row[0]));
								return (
									<tr
										key={`row-${index}`}
										data-lo-table-highlight={highlighted ? "true" : undefined}
										className={cn(
											hasRowHeader && "divide-x divide-hairline",
											highlighted && "bg-accent/10 font-semibold text-ink",
										)}
									>
										{hasRowHeader && (
											<th
												scope="row"
												className="whitespace-nowrap px-2 py-1.5 text-start font-medium text-ink-muted"
											>
												{number.format(index + 1)}
											</th>
										)}
										{Array.from(row.entries(), ([position, cell]) => (
											<td
												key={`cell-${position}`}
												className={
													numeric[position]
														? "whitespace-nowrap px-2 py-1.5 text-end align-top tabular-nums"
														: "min-w-16 wrap-anywhere whitespace-pre-wrap px-2 py-1.5 align-top"
												}
											>
												{typeof cell === "number" ? (
													number.format(cell)
												) : (
													<InlineMarkdown text={cell ?? "—"} />
												)}
											</td>
										))}
									</tr>
								);
							})
						)}
					</tbody>
				</table>
			</div>
		</section>
	);
}

export function InlineTable({ value }: { value: Table }) {
	const titleId = useId();
	const locale = useI18nLocale();
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<TableSort | null>(null);
	const [searchOpen, setSearchOpen] = useState(false);
	const searchToggleRef = useRef<HTMLButtonElement>(null);
	const filtered = useMemo(
		() => filterTableRows(value.rows, query),
		[value.rows, query],
	);
	const visibleRows = useMemo(
		() =>
			sort
				? sortTableRows(filtered, sort.column, sort.direction, locale)
				: filtered,
		[filtered, sort, locale],
	);
	const highlightRows = useMemo(
		() => new Set(value.highlight ?? []),
		[value.highlight],
	);
	const numeric = useMemo(
		() => inferNumericColumns(value.columns, value.rows),
		[value.columns, value.rows],
	);
	// Ascending → descending → cleared: the third click restores the authored
	// (agent-generated) order instead of trapping the column in a toggle.
	const onSort = (column: number) =>
		setSort((previous) => {
			if (previous?.column !== column) return { column, direction: "asc" };
			if (previous.direction === "asc") return { column, direction: "desc" };
			return null;
		});
	const closeSearch = () => {
		setSearchOpen(false);
		setQuery("");
	};
	/* Escape closes the search row from inside it: hand focus back to the
	   toggle that owns it instead of letting it fall to <body> (review r1). */
	const dismissSearch = () => {
		closeSearch();
		searchToggleRef.current?.focus();
	};
	const toggleSearch = () => {
		if (searchOpen) closeSearch();
		else setSearchOpen(true);
	};
	const hasActiveFilters = query.trim().length > 0 || sort !== null;
	/* Copy actions take the CURRENT visible rows in their sorted/filtered
	   order; with no search and no sort that is the full table in authored
	   order. */
	const actions = useMemo(
		() => [
			...(hasActiveFilters
				? [
						{
							id: "clear-filters",
							label: t("ui.library.filter.clear_filters"),
							icon: ListX,
							feedback: "none" as const,
							run: () => {
								setQuery("");
								setSort(null);
							},
						},
					]
				: []),
			{
				id: "copy-markdown",
				label: t("ui.chat.canonical.inline_ui.table.copy_markdown"),
				icon: FileText,
				run: () =>
					copyTextToClipboard(tableToMarkdown(value.columns, visibleRows)),
			},
			{
				id: "copy-csv",
				label: t("ui.chat.canonical.inline_ui.table.copy_csv"),
				icon: FileSpreadsheet,
				run: () => copyTextToClipboard(tableToCsv(value.columns, visibleRows)),
			},
			{
				id: "copy-json",
				label: t("ui.chat.canonical.inline_ui.table.copy_json"),
				icon: Braces,
				run: () => copyTextToClipboard(tableToJson(value.columns, visibleRows)),
			},
		],
		[value.columns, visibleRows, hasActiveFilters],
	);
	/* The hover toolbar shares the caption's top line: reserve its real width
	   (search toggle + export actions, plus Clear filters while a view is
	   active), or start below the strip when the caption is too narrow to
	   keep a readable title beside it (D6, design re-check). */
	const [captionRef, captionStyle] = useCaptionClearance<HTMLElement>(
		inlineToolbarWidth(1 + actions.length),
	);
	return (
		<figure
			className="group/inline relative min-w-0"
			data-lo-inline-ui={value.type}
		>
			<figcaption
				id={titleId}
				ref={captionRef}
				className="mb-3 wrap-anywhere font-semibold text-ink"
				style={captionStyle}
			>
				<InlineMarkdown text={value.title} />
			</figcaption>
			<InlineVisualToolbar
				actions={actions}
				toggles={[
					{
						id: "search",
						label: t("ui.chat.canonical.inline_ui.table.search"),
						icon: Search,
						pressed: searchOpen,
						onToggle: toggleSearch,
						buttonRef: searchToggleRef,
					},
				]}
			/>
			<InlineDataGrid
				titleId={titleId}
				columns={value.columns}
				rows={visibleRows}
				numeric={numeric}
				total={value.rows.length}
				query={query}
				onQueryChange={setQuery}
				sort={sort}
				onSort={onSort}
				sheet={value.type === "spreadsheet"}
				highlightSet={highlightRows}
				searchOpen={searchOpen}
				onCloseSearch={dismissSearch}
			/>
		</figure>
	);
}
