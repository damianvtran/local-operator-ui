import { t } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
/**
 * `table` and `spreadsheet`: exact values, so a grid rather than a chart.
 * Heatmaps moved to their own cell renderer (`inline-heatmap-chart.tsx`).
 *
 * Tables read at the answer body step (`text-body-sm`, matching prose) and
 * are interactive: sortable column headers (numeric-aware, nulls last,
 * stable), a case-insensitive row search with a live filtered count, and a
 * hover/focus export toolbar that copies the visible rows as Markdown, CSV or
 * JSON.
 */
import {
	ArrowDown,
	ArrowUp,
	ArrowUpDown,
	Braces,
	FileSpreadsheet,
	FileText,
} from "lucide-react";
import { useId, useMemo, useState } from "react";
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
import { InlineVisualToolbar } from "./inline-visual-toolbar";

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
}) {
	const locale = useI18nLocale();
	const number = getGridNumberFormat(locale);
	const hasRowHeader = Boolean(sheet);
	const searching = query.trim().length > 0;
	return (
		<section aria-labelledby={titleId} className="min-w-0">
			<div
				className={cn(
					"mb-1.5 flex flex-wrap items-center gap-2",
					searching ? "justify-between" : "justify-end",
				)}
			>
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
				<input
					type="search"
					value={query}
					onChange={(event) => onQueryChange(event.target.value)}
					placeholder={t("ui.chat.canonical.inline_ui.table.search")}
					aria-label={t("ui.chat.canonical.inline_ui.table.search")}
					className="h-7 w-44 rounded-sm border border-control bg-surface px-2 text-body-sm text-ink placeholder:text-ink-muted focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2"
				/>
			</div>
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
												{ column },
											)}
											onClick={() => onSort(index)}
											className={cn(
												"-mx-1 flex min-h-6 w-[calc(100%+0.5rem)] items-center gap-1 rounded-sm px-1 py-1.5 font-medium text-ink-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2",
												numeric[index] ? "justify-end" : "justify-start",
											)}
										>
											{column}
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
							Array.from(rows.entries(), ([index, row]) => (
								<tr
									key={`row-${index}`}
									className={
										hasRowHeader ? "divide-x divide-hairline" : undefined
									}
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
											{typeof cell === "number"
												? number.format(cell)
												: (cell ?? "—")}
										</td>
									))}
								</tr>
							))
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
	const numeric = useMemo(
		() => inferNumericColumns(value.columns, value.rows),
		[value.columns, value.rows],
	);
	const onSort = (column: number) =>
		setSort((previous) =>
			previous?.column === column
				? {
						column,
						direction: previous.direction === "asc" ? "desc" : "asc",
					}
				: { column, direction: "asc" },
		);
	/* Copy actions take the CURRENT visible rows in their sorted/filtered
	   order; with no search and no sort that is the full table in authored
	   order. */
	const actions = useMemo(
		() => [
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
		[value.columns, visibleRows],
	);
	return (
		<figure
			className="group/inline relative min-w-0"
			data-lo-inline-ui={value.type}
		>
			<figcaption
				id={titleId}
				className="mb-3 wrap-anywhere pe-24 font-semibold text-ink"
			>
				{value.title}
			</figcaption>
			<InlineVisualToolbar actions={actions} />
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
			/>
		</figure>
	);
}
