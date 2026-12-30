/**
 * `scatter`: two numeric axes with nice ticks and gridlines both ways (inline
 * chart spec section 2), dots at r 4 in `chart-1`, and the nearest point within
 * 24px as the hover target (section 5). The old renderer labelled only the two
 * extremes of each axis inside a stretched 100x100 viewBox, so a reader could
 * not tell what any one point was worth.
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
	ChartRangeNote,
	ChartRoot,
	ChartTooltip,
	DIM,
	DIM_TRANSITION,
	ENTER,
	HIGHLIGHT_INK,
	LiveRegion,
	inlineTextWidth,
	shownRangeNote,
	useActiveMark,
	useAnnounce,
	useChartNumbers,
	useMeasuredWidth,
	useMergedRef,
} from "./inline-chart-frame";
import {
	PLOT_MARGIN,
	niceTicks,
	planXLabels,
	plotHeight,
	project,
	snap,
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
import type { Scatter } from "./inline-ui-parts";
import { InlineVisualToolbar } from "./inline-visual-toolbar";

/* Pointer reach for the nearest point (web; RN uses 32dp). */
const REACH = 24;

export function InlineScatterChart({ value }: { value: Scatter }) {
	const id = useId();
	const titleId = `${id}-title`; // i18n: ignore DOM id, never shown
	const dataId = `${id}-data`; // i18n: ignore DOM id, never shown
	const rangeId = `${id}-range`; // i18n: ignore DOM id, never shown
	const highlightId = `${id}-highlight`; // i18n: ignore DOM id, never shown
	const svgRef = useRef<SVGSVGElement>(null);
	const numbers = useChartNumbers();
	const announce = useAnnounce();
	const [measureRef, width, font, fontEpoch] =
		useMeasuredWidth<HTMLDivElement>();
	/* Keyboard order runs left to right (then bottom to top), so arrow keys
	   walk the cloud the way the eye reads it, whatever the authored order. */
	const order = useMemo(
		() =>
			Array.from(value.data.keys()).sort(
				(a, b) =>
					value.data[a][0] - value.data[b][0] ||
					value.data[a][1] - value.data[b][1] ||
					a - b,
			),
		[value.data],
	);
	const marks = useActiveMark({ categories: order.length, series: 1 });
	const rootRef = useMergedRef(measureRef, marks.rootRef);
	const activePoint = marks.active ? order[marks.active.category] : null;
	const highlightKeys = useMemo(
		() => new Set((value.highlight ?? []).map(([x, y]) => `${x},${y}`)),
		[value.highlight],
	);
	const hasHighlight = highlightKeys.size > 0;
	const pointHighlighted = (index: number) => {
		const point = value.data[index];
		return (
			hasHighlight &&
			point !== undefined &&
			highlightKeys.has(`${point[0]},${point[1]}`)
		);
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: `fontEpoch` invalidates cached canvas label measurements when font family/scale or loaded webfont faces change.
	const layout = useMemo(() => {
		if (width <= 0) return null;
		const height = plotHeight(width);
		const measure = (text: string) => inlineTextWidth(text, font);
		const yTicks = niceTicks(
			value.data.map(([, y]) => y),
			height,
			"near",
		);
		// The x axis uses the same nice-tick rule (spec section 2).
		const xTicks = niceTicks(
			value.data.map(([x]) => x),
			height,
			"near",
		);
		const formatY = numbers.tick(yTicks);
		const formatX = numbers.tick(xTicks);
		const yLabels = yTicks.ticks.map(formatY);
		const xLabels = xTicks.ticks.map(formatX);
		const x0 = Math.max(
			PLOT_MARGIN.minLeft,
			Math.ceil(Math.max(...yLabels.map(measure))) + 8,
		);
		// Room for half of the last x tick label past the plot's right edge.
		const lastHalf = measure(xLabels[xLabels.length - 1] ?? "") / 2;
		const x1 = Math.max(
			x0 + 1,
			width - Math.max(PLOT_MARGIN.right, Math.ceil(lastHalf)),
		);
		const y0 = PLOT_MARGIN.top;
		const y1 = y0 + height;
		const toY = project(yTicks, y0, y1);
		const toX = project(xTicks, x1, x0);
		const points = value.data.map(([x, y]) => ({ x: toX(x), y: toY(y) }));
		// X and Y are mathematical symbols; reuse the locale's pair format.
		// The note is prose, so the axis title it quotes is its visible text.
		const sameLabel = value.xLabel === value.yLabel;
		const axisName = (symbol: "X" | "Y", label: string) =>
			sameLabel
				? t("ui.chat.inline_chart.pair", {
						label: symbol,
						value: inlinePlainText(label),
					})
				: inlinePlainText(label);
		const note = [
			shownRangeNote(xTicks, formatX, axisName("X", value.xLabel)),
			shownRangeNote(yTicks, formatY, axisName("Y", value.yLabel)),
		]
			.filter(Boolean)
			.join(" ");
		return {
			x0,
			x1,
			y0,
			y1,
			svgHeight: y1 + PLOT_MARGIN.bottom,
			yTicks,
			xTicks,
			yLabels,
			xLabels: planXLabels({
				texts: xLabels,
				xs: xTicks.ticks.map((n) => snap(toX(n))),
				anchors: xTicks.ticks.map(() => "middle"),
				bounds: [0, width],
				measure,
			}),
			note,
			toX,
			toY,
			points,
		};
	}, [width, font, fontEpoch, value.data, value.xLabel, value.yLabel, numbers]);

	const locate = (event: ReactPointerEvent<Element>) => {
		if (!layout) return null;
		const box = event.currentTarget.getBoundingClientRect();
		const px = event.clientX - box.left;
		const py = event.clientY - box.top;
		let best = -1;
		let distance = REACH;
		layout.points.forEach(({ x, y }, index) => {
			const d = Math.hypot(x - px, y - py);
			if (d <= distance) {
				distance = d;
				best = index;
			}
		});
		return best < 0 ? null : { category: order.indexOf(best), series: 0 };
	};

	// Memoised so a hover does not re-render the (memo) tables; review R5.
	const hasPointNames =
		Array.isArray(value.labels) && value.labels.length === value.data.length;
	const pointName = (index: number) =>
		hasPointNames ? value.labels?.[index] : undefined;
	const dataColumns = useMemo(
		() => [
			// The point-name column is headed "Name", never the chart's own title:
			// the harness terminal lists these under a generic "Label" heading, and
			// no such message exists in the catalogues yet (adding keys is out of
			// scope), so the existing generic Name column header is reused (r5).
			...(hasPointNames
				? [{ label: t("ui.canvas.files.name"), numeric: false }]
				: []),
			{ label: value.xLabel, numeric: true },
			{ label: value.yLabel, numeric: true },
		],
		[hasPointNames, value.xLabel, value.yLabel],
	);
	const dataRows = useMemo(
		() =>
			value.data.map(([x, y], index) => [
				...(hasPointNames ? [value.labels?.[index] ?? ""] : []),
				numbers.exact(x),
				numbers.exact(y),
			]),
		[hasPointNames, value.data, value.labels, numbers],
	);

	const readout = (() => {
		if (activePoint === null || !layout || !marks.active) return null;
		const [x, y] = value.data[activePoint];
		const point = layout.points[activePoint];
		const xText = numbers.exact(x);
		const yText = numbers.exact(y);
		const activeName = pointName(activePoint);
		return {
			heading: activeName,
			anchor: { x: point.x, y: point.y - 6, below: point.y + 6 },
			rows: [
				{ label: value.xLabel, value: xText },
				{ label: value.yLabel, value: yText },
			],
			text: announce(
				[
					...(activeName ? [inlinePlainText(activeName)] : []),
					t("ui.chat.inline_chart.pair", {
						label: inlinePlainText(value.xLabel),
						value: xText,
					}),
					t("ui.chat.inline_chart.pair", {
						label: inlinePlainText(value.yLabel),
						value: yText,
					}),
					pointHighlighted(activePoint)
						? t("ui.chat.inline_chart.highlighted_mark")
						: undefined,
				],
				marks.active.category,
				order.length,
			),
		};
	})();

	const emphasisRows = useMemo(
		() =>
			value.data
				.map((point, index) =>
					highlightKeys.has(`${point[0]},${point[1]}`) ? index : -1,
				)
				.filter((index) => index >= 0),
		[value.data, highlightKeys],
	);
	const highlightLabels = useMemo(
		() =>
			(value.highlight ?? []).flatMap(([x, y]) => {
				const idx = value.data.findIndex(([px, py]) => px === x && py === y);
				const names = value.labels;
				const named =
					idx >= 0 && names && names.length === value.data.length
						? names[idx]
						: undefined;
				if (named) return [inlinePlainText(named)];
				return [
					t("ui.chat.inline_chart.pair", {
						label: inlinePlainText(value.xLabel),
						value: numbers.exact(x),
					}),
					t("ui.chat.inline_chart.pair", {
						label: inlinePlainText(value.yLabel),
						value: numbers.exact(y),
					}),
				];
			}),
		[
			value.highlight,
			value.data,
			value.labels,
			value.xLabel,
			value.yLabel,
			numbers,
		],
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

	return (
		<figure
			className="@container/chart group/inline relative min-w-0"
			data-lo-inline-ui="scatter"
		>
			<ChartHeader
				title={value.title}
				titleId={titleId}
				start={<InlineMarkdown text={value.yLabel} />}
			/>
			<InlineVisualToolbar actions={exportActions} />
			<ChartRoot
				rootRef={rootRef}
				titleId={titleId}
				describedById={[
					layout?.note ? rangeId : null,
					highlightLabels.length > 0 ? highlightId : null,
					dataId,
				]
					.filter(Boolean)
					.join(" ")}
				keys={marks.rootProps}
				className={cn(!layout && "h-[calc(clamp(180px,34cqw,240px)+36px)]")}
				style={layout ? { height: layout.svgHeight } : undefined}
			>
				{layout && (
					<svg
						ref={svgRef}
						aria-hidden="true"
						width={width}
						height={layout.svgHeight}
						viewBox={`0 0 ${width} ${layout.svgHeight}`}
						direction="ltr"
						className="block select-none overflow-visible"
						{...marks.pointerHandlers(locate)}
					>
						{layout.yTicks.ticks.map((tick, index) => {
							const y = snap(layout.toY(tick));
							return (
								// biome-ignore lint/suspicious/noArrayIndexKey: ticks are positional; values may repeat (X11).
								<g key={`y-${index}`}>
									<line
										x1={layout.x0}
										x2={layout.x1}
										y1={y}
										y2={y}
										className={
											tick === 0 && layout.yTicks.min < 0
												? "stroke-hairline-strong"
												: "stroke-hairline"
										}
									/>
									<text
										x={layout.x0 - 8}
										y={y}
										textAnchor="end"
										dominantBaseline="middle"
										className="fill-ink-muted text-meta tabular-nums"
									>
										{layout.yLabels[index]}
									</text>
								</g>
							);
						})}
						{layout.xTicks.ticks.map((tick, index) => {
							const x = Math.round(layout.toX(tick)) + 0.5;
							return (
								// biome-ignore lint/suspicious/noArrayIndexKey: ticks are positional; values may repeat (X11).
								<g key={`x-${index}`}>
									<line
										x1={x}
										x2={x}
										y1={layout.y0}
										y2={layout.y1}
										className={
											tick === 0 && layout.xTicks.min < 0
												? "stroke-hairline-strong"
												: "stroke-hairline"
										}
									/>
								</g>
							);
						})}
						{layout.xLabels.map(({ index, text, x, anchor }) => (
							<text
								key={`xlabel-${index}`}
								x={x}
								y={layout.y1 + 18}
								textAnchor={anchor}
								className="fill-ink-muted text-meta tabular-nums"
							>
								{text}
							</text>
						))}
						<g className={cn(ENTER, "text-chart-1")}>
							{layout.points.map(({ x, y }, index) => {
								const highlighted = pointHighlighted(index);
								return (
									<circle
										key={`point-${index}-${x}-${y}`}
										data-lo-chart-highlight={highlighted ? "true" : undefined}
										cx={x}
										cy={y}
										r={activePoint === index ? 6 : highlighted ? 5.5 : 4}
										fill="currentColor"
										fillOpacity={highlighted ? 1 : 0.85}
										className={cn(DIM_TRANSITION, highlighted && HIGHLIGHT_INK)}
										opacity={
											activePoint !== null
												? activePoint !== index
													? DIM
													: 1
												: hasHighlight && !highlighted
													? 0.5
													: 1
										}
									/>
								);
							})}
						</g>
						{(() => {
							// On-plot names for highlighted points (Pareto frontier,
							// outliers): ink emphasis + bold, never colour alone.
							const placed: { x: number; y: number; w: number }[] = [];
							const callouts: {
								/** Markdown source, painted as styled runs. */
								source: string;
								/** Visible characters: the callout's box, key and hook. */
								text: string;
								x: number;
								y: number;
								anchor: "start" | "end";
							}[] = [];
							layout.points.forEach(({ x, y }, index) => {
								const name = pointName(index);
								if (!name || !pointHighlighted(index)) return;
								// The callout draws in `font-semibold`, so it is
								// measured in that face, not the regular one - and as
								// the text it paints: markers stripped, a strong run at
								// 600, a code run in the mono face.
								const w = inlineTextWidth(name, font, 600);
								const anchor: "start" | "end" =
									x + 9 + w > layout.x1 ? "end" : "start";
								const tx = anchor === "end" ? x - 8 : x + 8;
								let ty = y - 9;
								for (let attempt = 0; attempt < 8; attempt++) {
									const overlap = placed.find(
										(p) =>
											Math.abs(p.y - ty) < 14 &&
											tx - (anchor === "end" ? w : 0) < p.x + p.w &&
											tx + (anchor === "end" ? 0 : w) > p.x,
									);
									if (!overlap) break;
									ty = overlap.y + 15;
								}
								ty = Math.max(layout.y0 + 11, Math.min(layout.y1 - 4, ty));
								placed.push({ x: anchor === "end" ? tx - w : tx, y: ty, w });
								callouts.push({
									source: name,
									text: inlinePlainText(name),
									x: tx,
									y: ty,
									anchor,
								});
							});
							return callouts.map((callout) => (
								<text
									key={`callout-${callout.text}`}
									data-lo-scatter-callout={callout.text}
									x={callout.x}
									y={callout.y}
									textAnchor={callout.anchor}
									className="pointer-events-none fill-ink text-meta font-semibold"
								>
									{inlineMarkdownSvg(callout.source)}
								</text>
							));
						})()}
					</svg>
				)}
				{readout && (
					<ChartTooltip
						anchor={readout.anchor}
						heading={readout.heading}
						width={width}
						bottom={layout?.y1 ?? 0}
						rows={readout.rows}
					/>
				)}
				<LiveRegion text={readout?.text ?? ""} />
			</ChartRoot>
			<div className="mt-1 wrap-anywhere text-end text-ink-muted text-meta">
				<InlineMarkdown text={value.xLabel} />
			</div>
			{layout?.note && <ChartRangeNote id={rangeId} text={layout.note} />}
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
