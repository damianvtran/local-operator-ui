/**
 * `heatmap`: a grid of cells filling the width, coloured on ONE sequential
 * ramp from the surface toward the accent (inline chart spec section 4).
 *
 * WHY CELLS, NOT A TABLE WITH SWATCHES. The old renderer was a data table with
 * an 8px swatch beside each number, so the two-dimensional pattern a heatmap
 * exists to show was never drawn. Cells carry no text (a tint whose ink
 * contrast varies cannot hold exact values); hover, focus or tap reads a cell,
 * and the collapsed "Chart data" table keeps every value one click away.
 * Missing values are hatched, never painted as the ramp's low end.
 */
import { t } from "@shared/i18n";
import { cn } from "@shared/lib/utils";
import { FileText, Image } from "lucide-react";
import {
	type PointerEvent as ReactPointerEvent,
	useId,
	useMemo,
	useRef,
} from "react";
import {
	ChartData,
	ChartHeader,
	ChartHighlights,
	ChartRoot,
	ChartTooltip,
	DIM,
	DIM_TRANSITION,
	ENTER,
	LiveRegion,
	fitInlineLabel,
	highlightSet,
	inlineTextWidth,
	isHighlighted,
	useActiveMark,
	useAnnounce,
	useChartNumbers,
	useMeasuredWidth,
	useMergedRef,
} from "./inline-chart-frame";
import {
	axisText,
	heatmapRowHeight,
	planXLabels,
	withUnit,
} from "./inline-chart-model";
import {
	InlineMarkdown,
	inlineMarkdownSvg,
	inlinePlainText,
} from "./inline-markdown";
import {
	copySvgAsPng,
	copyTextToClipboard,
	tableToMarkdown,
} from "./inline-ui-export";
import type { Heatmap } from "./inline-ui-parts";
import { InlineVisualToolbar } from "./inline-visual-toolbar";

const CELL_GAP = 2;
const CELL_RADIUS = 3;
const BOTTOM = 24;
/* Trailing px kept between the last column label and the SVG's right edge:
   end-anchored flush at `width` its ink touched the edge exactly and read as
   clipped (design re-check D1). */
const LABEL_TRAIL = 4;

/**
 * The ramp's low end: the accent's share of the mix at the domain minimum.
 *
 * WHY 28, NOT THE SPEC'S 12. The mix base is `surface`, which window glass
 * does not paint, so at 12% a 0 cell measured 1.02:1 against the rendered
 * dark glass ground: "0 tickets" read as empty ground and as "No data"
 * (design review D3, decision X10). At 28% the 0 cell is at least 1.39:1
 * against canvas, surface, message and the glass ground in localOperatorDark,
 * localOperatorLight, highContrastLight and dracula, and carries the accent's
 * hue, while the ramp still spans 28-100 as the spec's linear map.
 */
export const HEAT_FLOOR = 28;

/** The sequential fill at `fraction`: `t = 28 + 72 x fraction` (see HEAT_FLOOR). */
export function heatFill(fraction: number) {
	const strength =
		Math.round((HEAT_FLOOR + (100 - HEAT_FLOOR) * fraction) * 10) / 10;
	return `color-mix(in oklab, var(--color-accent) ${strength}%, var(--color-surface))`; // i18n: ignore generated CSS colour, not display copy.
}

export function InlineHeatmapChart({ value }: { value: Heatmap }) {
	const id = useId();
	const titleId = `${id}-title`; // i18n: ignore DOM id, never shown
	const dataId = `${id}-data`; // i18n: ignore DOM id, never shown
	const highlightId = `${id}-highlight`; // i18n: ignore DOM id, never shown
	const svgRef = useRef<SVGSVGElement>(null);
	// useId's colons are legal in an id but not worth testing inside url().
	const hatchId = `${id.replace(/:/g, "")}-hatch`; // i18n: ignore DOM id, never shown
	const numbers = useChartNumbers();
	const announce = useAnnounce();
	const [measureRef, width, font, fontEpoch] =
		useMeasuredWidth<HTMLDivElement>();
	const columns = value.columns.length;
	const rowCount = value.rows.length;
	// Left/Right walk columns, Up/Down walk rows (spec section 5).
	const marks = useActiveMark({ categories: columns, series: rowCount });
	const rootRef = useMergedRef(measureRef, marks.rootRef);
	const active = marks.active;
	const highlights = useMemo(
		() => highlightSet(value.highlight),
		[value.highlight],
	);
	const highlightCols = useMemo(
		() => highlightSet(value.highlightColumns),
		[value.highlightColumns],
	);
	const rowHighlighted = (row: number) =>
		highlights.size > 0 && isHighlighted(highlights, value.rowLabels[row]);
	const colHighlighted = (column: number) =>
		highlightCols.size > 0 &&
		isHighlighted(highlightCols, value.columns[column]);
	/* Only labels that actually match a mark are announced: a highlight name
	   the grid has no row or column for renders nothing, so it must not leave
	   a dangling `aria-describedby` id behind (review r3). */
	const highlightLabels = useMemo(
		() => [
			...value.rowLabels.filter((label) => isHighlighted(highlights, label)),
			...value.columns.filter((label) => isHighlighted(highlightCols, label)),
		],
		[value.rowLabels, value.columns, highlights, highlightCols],
	);
	const hasHighlight = highlightLabels.length > 0;

	const domain = useMemo(() => {
		const cells = value.rows.flat().filter((cell) => cell !== null);
		if (!cells.length) return null;
		// Divide before subtracting so a wide finite range cannot overflow.
		const magnitude = Math.max(...cells.map(Math.abs)) || 1;
		const min = Math.min(...cells);
		const max = Math.max(...cells);
		const low = min / magnitude;
		const span = max / magnitude - low;
		return {
			min,
			max,
			fraction: (cell: number) =>
				span === 0 ? 1 : (cell / magnitude - low) / span,
		};
	}, [value.rows]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `fontEpoch` invalidates cached canvas label measurements when font family/scale or loaded webfont faces change.
	const layout = useMemo(() => {
		if (width <= 0) return null;
		const pitch = heatmapRowHeight(width);
		/* Row and column labels turn semibold when highlighted, and semibold is
		   wider: measure BOTH weights and take the wider one, so neither the
		   gutter (`x0`) nor a column slot can clip the bold text at the SVG
		   edge and truncation is honest in either weight (design review D1).
		   `textWidth` measures at the rendered 13px meta size (re-check D1). */
		const measure = (text: string) =>
			Math.max(
				inlineTextWidth(text, font, 400),
				inlineTextWidth(text, font, 600),
			);
		/* Each column label as drawn: `plain` is what thinning and truncation
		   work on, `source` the markdown to paint styled runs from (null when
		   `axisText` cut the label, or when it truncated). A styled label paints
		   wider than its characters (strong is 600, code is the mono face), so
		   the planned labels answer measurement with their painted width. */
		const axisColumns = value.columns.map((label) => {
			const full = inlinePlainText(label);
			const plain = axisText(full);
			return { plain, source: plain === full ? label : null };
		});
		const painted = new Map<string, number>();
		for (const { plain, source } of axisColumns) {
			if (source === null) continue;
			const styled = measure(source);
			if (styled > (painted.get(plain) ?? 0)) painted.set(plain, styled);
		}
		const measureLabel = (text: string) => {
			const plainWidth = measure(text);
			const styled = painted.get(text);
			return styled !== undefined && styled > plainWidth ? styled : plainWidth;
		};
		const cap = Math.max(48, Math.floor(width * 0.3));
		const widest = Math.max(0, ...value.rowLabels.map(measure));
		const x0 = Math.min(cap, Math.ceil(widest)) + 8;
		const plotWidth = Math.max(1, width - x0);
		const slot = plotWidth / Math.max(1, columns);
		/* Column labels, planned on their real boxes (planXLabels). Inner
		   columns centre on their cell; the first and last anchor at the plot's
		   outer cell edges (start / end), the way line charts anchor theirs,
		   with the last held LABEL_TRAIL clear of the SVG edge so a bold label
		   never ends flush against it.
		   WHY: a centred edge label only has room for one slot inside the
		   chart, so on a dense heatmap (24 hourly columns) the last label
		   truncated to a bare `…` (code review R9, cross-surface C2). Anchored
		   at the edge it gets the whole plot width and the planner thins the
		   inner labels around it instead. A single column stays centred. */
		const last = columns - 1;
		const columnLabels = planXLabels({
			texts: axisColumns.map(({ plain }) => plain),
			xs: value.columns.map((_, column) =>
				last > 0 && column === 0
					? x0
					: last > 0 && column === last
						? x0 + columns * slot - LABEL_TRAIL
						: x0 + (column + 0.5) * slot,
			),
			anchors: value.columns.map((_, column) =>
				last > 0 && column === 0
					? ("start" as const)
					: last > 0 && column === last
						? ("end" as const)
						: ("middle" as const),
			),
			bounds: [0, width - LABEL_TRAIL],
			measure: measureLabel,
		});
		return {
			pitch,
			x0,
			slot,
			plotHeight: rowCount * pitch,
			svgHeight: rowCount * pitch + BOTTOM,
			/* Truncate on the PAINTED width, not the visible characters: under
			   the 30% gutter cap a code label paints wider in the mono face than
			   its plain width and would clip the SVG's left edge (review M3).
			   The plain candidate measure is the SAME max-weight measure: a
			   highlighted row paints `font-semibold`, so a trimmed label measured
			   only at weight 400 clips exactly as an untruncated one did
			   (round-2 R1: "Wednesday morni…" semibold 111.6px into a 108px
			   gutter starts 3.6px outside the SVG). */
			rowLabels: value.rowLabels.map((label) =>
				fitInlineLabel(label, x0 - 8, measure, measure),
			),
			columnLabels: columnLabels.map(({ index, text, x, anchor }) => ({
				column: index,
				text,
				source:
					text === axisColumns[index].plain ? axisColumns[index].source : null,
				x,
				anchor,
			})),
		};
	}, [
		width,
		font,
		fontEpoch,
		value.rowLabels,
		value.columns,
		columns,
		rowCount,
	]);

	const locate = (event: ReactPointerEvent<Element>) => {
		if (!layout) return null;
		const box = event.currentTarget.getBoundingClientRect();
		const px = event.clientX - box.left;
		const py = event.clientY - box.top;
		const column = Math.floor((px - layout.x0) / layout.slot);
		const row = Math.floor(py / layout.pitch);
		if (column < 0 || column >= columns || row < 0 || row >= rowCount)
			return null;
		return { category: column, series: row };
	};

	// Memoised so a hover does not re-render the (memo) tables; review R5.
	const dataColumns = useMemo(
		() => [
			{ label: value.unit ?? "", numeric: false },
			...value.columns.map((label) => ({ label, numeric: true })),
		],
		[value.unit, value.columns],
	);
	const dataRows = useMemo(
		() =>
			value.rows.map((cells, row) => [
				value.rowLabels[row],
				...cells.map((cell) => (cell === null ? "—" : numbers.exact(cell))),
			]),
		[value.rows, value.rowLabels, numbers],
	);

	const readout = (() => {
		if (!active || !layout) return null;
		const { category: column, series: row } = active;
		const cell = value.rows[row]?.[column];
		const blank = cell === null || cell === undefined;
		const text = blank
			? t("ui.chat.inline_chart.no_data")
			: withUnit(numbers.exact(cell), value.unit);
		/* The live region is spoken prose: a unit is read as its visible text. */
		const spoken = blank
			? text
			: withUnit(
					numbers.exact(cell),
					value.unit === undefined ? undefined : inlinePlainText(value.unit),
				);
		return {
			anchor: {
				x: layout.x0 + (column + 0.5) * layout.slot,
				y: row * layout.pitch,
				below: (row + 1) * layout.pitch - CELL_GAP,
			},
			heading: value.columns[column],
			rows: [{ label: value.rowLabels[row], value: text }],
			text: announce(
				[
					inlinePlainText(value.rowLabels[row]),
					inlinePlainText(value.columns[column]),
					spoken,
					rowHighlighted(row)
						? t("ui.chat.inline_chart.highlighted_mark")
						: undefined,
				],
				row * columns + column,
				rowCount * columns,
			),
		};
	})();

	const emphasisRows = useMemo(
		() =>
			value.rowLabels
				.map((label, row) => (isHighlighted(highlights, label) ? row : -1))
				.filter((row) => row >= 0),
		[value.rowLabels, highlights],
	);
	const exportActions = useMemo(
		() => [
			{
				id: "copy-image",
				label: t("ui.chat.inline_chart.copy_image"),
				icon: Image,
				failureMessage: t("ui.chat.inline_chart.copy_image_failed"),
				run: async () => {
					const svg = svgRef.current;
					if (!svg) throw new Error("svg-unavailable");
					await copySvgAsPng(svg);
				},
			},
			{
				id: "copy-data",
				label: t("ui.chat.inline_chart.copy_data"),
				icon: FileText,
				run: () =>
					copyTextToClipboard(
						tableToMarkdown(
							dataColumns.map((column) => column.label),
							dataRows,
							dataColumns.map((column) => Boolean(column.numeric)),
						),
					),
			},
		],
		[dataColumns, dataRows],
	);

	const legend = domain && domain.min !== domain.max && (
		<span className="flex items-center gap-2 tabular-nums" dir="ltr">
			<InlineMarkdown text={withUnit(numbers.exact(domain.min), value.unit)} />
			<span
				aria-hidden="true"
				className="h-2 w-[120px] rounded-[4px]"
				style={{
					background: `linear-gradient(90deg, ${heatFill(0)}, ${heatFill(1)})`,
				}}
			/>
			<InlineMarkdown text={withUnit(numbers.exact(domain.max), value.unit)} />
		</span>
	);

	return (
		<figure
			className="group/inline relative min-w-0"
			data-lo-inline-ui="heatmap"
		>
			<ChartHeader
				title={value.title}
				titleId={titleId}
				end={legend || undefined}
			/>
			<InlineVisualToolbar actions={exportActions} />
			<ChartRoot
				rootRef={rootRef}
				titleId={titleId}
				describedById={[hasHighlight ? highlightId : null, dataId]
					.filter(Boolean)
					.join(" ")}
				keys={marks.rootProps}
				// Row pitch 28 wide / 24 narrow; the wide pitch is reserved until
				// the first measurement, so a narrow chart may only shrink once.
				style={{
					height: layout ? layout.svgHeight : rowCount * 28 + BOTTOM,
				}}
			>
				{layout && (
					<svg
						ref={svgRef}
						aria-hidden="true"
						width={width}
						height={layout.svgHeight}
						viewBox={`0 0 ${width} ${layout.svgHeight}`}
						direction="ltr"
						className="block select-none"
						{...marks.pointerHandlers(locate)}
					>
						<defs>
							{/* Missing values: a 45 degree hatch of hairline-strong,
							    1px every 4px, and no fill. */}
							<pattern
								id={hatchId}
								patternUnits="userSpaceOnUse"
								width="4"
								height="4"
								patternTransform="rotate(45)"
							>
								<line
									x1="0"
									y1="0"
									x2="0"
									y2="4"
									strokeWidth="1"
									className="stroke-hairline-strong"
								/>
							</pattern>
						</defs>
						{layout.rowLabels.map(({ text, source }, row) => {
							const highlighted = rowHighlighted(row);
							return (
								<text
									key={`row-${row}-${text}`}
									data-lo-chart-highlight={highlighted ? "true" : undefined}
									x={layout.x0 - 8}
									y={row * layout.pitch + (layout.pitch - CELL_GAP) / 2}
									textAnchor="end"
									dominantBaseline="middle"
									className={cn(
										"text-meta",
										highlighted
											? "fill-accent font-semibold"
											: "fill-ink-muted",
										DIM_TRANSITION,
									)}
									opacity={active && active.series !== row ? DIM : 1}
								>
									{source === null ? text : inlineMarkdownSvg(source)}
								</text>
							);
						})}
						{layout.columnLabels.map(({ column, text, source, x, anchor }) => (
							<text
								key={`column-${column}`}
								data-lo-chart-xlabel={column}
								data-lo-chart-highlight={
									colHighlighted(column) ? "true" : undefined
								}
								x={x}
								y={layout.plotHeight + 16}
								textAnchor={anchor}
								className={cn(
									"text-meta",
									colHighlighted(column)
										? "fill-accent font-semibold"
										: "fill-ink-muted",
									DIM_TRANSITION,
								)}
								opacity={active && active.category !== column ? DIM : 1}
							>
								{source === null ? text : inlineMarkdownSvg(source)}
							</text>
						))}
						<g className={ENTER}>
							{value.rows.map((cells, row) =>
								cells.map((cell, column) => {
									const isActive =
										active?.series === row && active.category === column;
									return (
										<rect
											// biome-ignore lint/suspicious/noArrayIndexKey: cells are positional.
											key={`cell-${row}-${column}`}
											x={layout.x0 + column * layout.slot + CELL_GAP / 2}
											y={row * layout.pitch}
											width={Math.max(0, layout.slot - CELL_GAP)}
											height={layout.pitch - CELL_GAP}
											rx={CELL_RADIUS}
											className={DIM_TRANSITION}
											fill={cell === null ? `url(#${hatchId})` : undefined}
											style={
												cell !== null && domain
													? { fill: heatFill(domain.fraction(cell)) }
													: undefined
											}
											opacity={active && !isActive ? DIM : 1}
										/>
									);
								}),
							)}
							{layout &&
								value.rowLabels.map((_, row) =>
									rowHighlighted(row) ? (
										<rect
											// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional; repeated labels share a row index.
											key={`highlight-row-${row}`}
											data-lo-chart-highlight-row=""
											x={layout.x0}
											y={row * layout.pitch}
											width={Math.max(0, layout.slot * columns)}
											height={Math.max(0, layout.pitch - CELL_GAP)}
											rx={CELL_RADIUS}
											fill="none"
											strokeWidth={1.5}
											className="stroke-accent"
										/>
									) : null,
								)}
							{layout &&
								value.columns.map((_, column) =>
									colHighlighted(column) ? (
										<rect
											// biome-ignore lint/suspicious/noArrayIndexKey: columns are positional.
											key={`highlight-col-${column}`}
											data-lo-chart-highlight-col=""
											x={layout.x0 + column * layout.slot + CELL_GAP / 2}
											y={0}
											width={Math.max(0, layout.slot - CELL_GAP)}
											height={Math.max(0, layout.plotHeight - CELL_GAP / 2)}
											rx={CELL_RADIUS}
											fill="none"
											strokeWidth={1.5}
											className="stroke-accent"
										/>
									) : null,
								)}
						</g>
					</svg>
				)}
				{readout && (
					<ChartTooltip
						anchor={readout.anchor}
						width={width}
						bottom={layout?.plotHeight ?? 0}
						heading={readout.heading}
						rows={readout.rows}
					/>
				)}
				<LiveRegion text={readout?.text ?? ""} />
			</ChartRoot>
			<ChartHighlights id={highlightId} labels={highlightLabels} />
			<ChartData
				describedById={dataId}
				columns={dataColumns}
				rows={dataRows}
				emphasisRows={emphasisRows}
			/>
		</figure>
	);
}
