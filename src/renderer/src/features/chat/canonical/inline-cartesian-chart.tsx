/**
 * Every chart with category and value axes: `bar` (vertical columns or
 * horizontal rows), `line`, `histogram` and `series` in all four modes.
 *
 * WHY ONE RENDERER. The operator reported axes that were "not proper" and a
 * scale that was "off": the old charts drew into a fixed 320x128 viewBox
 * stretched with `preserveAspectRatio="none"`, labelled only 0 or the ends,
 * and each type invented its own axis. This draws at the measured pixel size
 * with the spec's nice ticks, gridlines and thinned labels (inline chart spec
 * sections 1-2), and gives every type the same hover/keyboard readout
 * (section 5). The per-type differences are data: which zero rule, which
 * marks, how a pointer position maps to a mark.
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
	LegendItem,
	LiveRegion,
	type Mark,
	SLOT_INK,
	type TooltipRow,
	axisBounds,
	highlightSet,
	inlineTextWidth,
	isHighlighted,
	shownRangeNote,
	useActiveMark,
	useAnnounce,
	useChartNumbers,
	useMeasuredWidth,
	useMergedRef,
} from "./inline-chart-frame";
import {
	HORIZONTAL_ROW,
	LABEL_MIN_GAP,
	PERCENT_TICKS,
	PLOT_MARGIN,
	type PlacedLabel,
	type Ticks,
	axisText,
	barBreakTicks,
	barsHorizontal,
	dualAxisTicks,
	labelBox,
	niceTicks,
	planXLabels,
	plotHeight,
	project,
	snap,
	svgPath,
	truncateToWidth,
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
import { InlineVisualToolbar } from "./inline-visual-toolbar";

export type CartesianSeries = {
	label: string;
	values: number[];
	axis?: "left" | "right";
};

export type CartesianInput = {
	type: "bar" | "line" | "histogram" | "series";
	mode?: "grouped" | "stacked" | "percent" | "dual" | "line";
	title: string;
	unit?: string;
	rightUnit?: string;
	labels: string[];
	series: CartesianSeries[];
	/** Category (x label) names emphasised as the chart's highlight. */
	highlight?: string[];
	/** Series names emphasised as the chart's highlight (series mode). */
	highlightSeries?: string[];
};

type Kind = "line" | "bars" | "horizontal";

/** `Revenue (USD)`: the unit belongs in the column header, once. */
const withUnitHeader = (label: string, unit?: string) =>
	unit ? `${label} (${unit})` : label;

/**
 * One category label as the chart draws it. `plain` is the visible text -
 * what thinning, truncation and measurement work on - and `source` is the
 * markdown source to paint with styled runs when the whole label is shown.
 * `source` is null when `axisText` cut the authored label at its " · "
 * annotation (a cut through a span would leave an unbalanced marker), so that
 * half draws as its plain text.
 */
type AxisLabel = { plain: string; source: string | null };

function axisLabel(label: string): AxisLabel {
	const full = inlinePlainText(label);
	const plain = axisText(full);
	return { plain, source: plain === full ? label : null };
}

/* Bars: 30% of the slot is padding, a bar is never wider than 48, grouped bars
   sit 2px apart and stacked segments 1px apart (spec section 1). */
const BAND = 0.7;
const MAX_BAR = 48;
const GROUP_GAP = 2;
const STACK_GAP = 1;
const RADIUS = 3;
/* Histogram bins are contiguous intervals, so they keep a 1px seam rather than
   the 30% band padding that would make them read as separate categories
   (recorded under "Spec deviations" in the PR). */
const BIN_GAP = 1;

/* Reserve enough room for the zero tick and the break glyph apart from the
   first data tick. A short stub connects every bar to its actual baseline. */
const BREAK_RESERVE = 28;
const BREAK_STUB = 6;
type BarStub = { zero: number; end: number };

/** Numbers cannot be ellipsized without changing what the scale means. */
function horizontalTickLabels(
	ticks: number[],
	texts: string[],
	at: (n: number) => number,
	width: number,
	measure: (text: string) => number,
	broken: boolean,
): PlacedLabel[] | null {
	const last = ticks.length - 1;
	const zeroAtStart = ticks[0] === 0;
	const cutIndex = broken ? (zeroAtStart ? 1 : last - 1) : -1;
	const labels = ticks.map((tick, index): PlacedLabel => {
		const x = at(tick);
		const text = texts[index];
		// The cut's label faces into the data segment, away from the zero stub.
		const anchor =
			index === 0 || (index === cutIndex && zeroAtStart)
				? "start"
				: index === last || index === cutIndex
					? "end"
					: "middle";
		const [left, right] = labelBox(x, measure(text), anchor);
		return { index, text, x, anchor, left, right };
	});
	const fits = (row: PlacedLabel[], gap = LABEL_MIN_GAP) =>
		row.every(
			({ left, right }, i) =>
				left >= 0 &&
				right <= width &&
				(i === 0 || left >= row[i - 1].right + gap),
		);
	const required = ({ index }: PlacedLabel) =>
		index === 0 || index === last || index === cutIndex || ticks[index] === 0;
	const ends = labels.filter(required);
	if (!fits(ends)) {
		if (broken) return null;
		// At exceptional widths prefer a complete zero to clipped numbers.
		return ends.filter((label) => ticks[label.index] === 0 && fits([label]));
	}
	for (let stride = 1; stride <= last; stride++) {
		const row = labels.filter(
			(label) => required(label) || label.index % stride === 0,
		);
		// SVG tabular digits can be wider than the default canvas metrics.
		// Optional labels get more slack; mandatory labels keep the floor.
		if (fits(row, 2 * LABEL_MIN_GAP)) return row;
	}
	return ends;
}

/** Shares of each category's positive total (percent mode), normalised by
 * the category's largest value so huge inputs cannot overflow the sum. */
function categoryShares(amounts: number[]) {
	const peak = Math.max(...amounts) || 1;
	const scaled = amounts.map((amount) => amount / peak);
	const total = scaled.reduce((sum, n) => sum + n, 0) || 1;
	return scaled.map((amount) => amount / total);
}

/**
 * A bar with its two value-end corners rounded. `base` is the zero side,
 * `tip` the value side; either order on screen.
 */
function barPath(
	x: number,
	width: number,
	base: number,
	tip: number,
	radius: number,
	horizontal: boolean,
	stub?: BarStub,
): string {
	const length = Math.abs(tip - base);
	// Both ends of the gap share a diagonal cut, even on glass (no overlay).
	const cut = stub ? Math.min(2, width / 2, length / 2) : 0;
	const r = Math.max(0, Math.min(radius, width / 2, length - cut));
	if (horizontal) {
		// x axis is the value axis: base/tip are x positions, `x` is the top y.
		const dir = tip >= base ? 1 : -1;
		const y0 = x;
		const y1 = x + width;
		const main = svgPath(
			["M", base - cut, y0],
			["H", tip - dir * r],
			["Q", tip, y0, tip, y0 + r],
			["V", y1 - r],
			["Q", tip, y1, tip - dir * r, y1],
			["H", base + cut, "Z"],
		);
		return stub
			? `${main} ${svgPath(["M", stub.zero, y0], ["H", stub.end - cut], ["L", stub.end + cut, y1], ["H", stub.zero, "Z"])}`
			: main;
	}
	const dir = tip <= base ? -1 : 1;
	const x1 = x + width;
	const main = svgPath(
		["M", x, base + cut],
		["V", tip - dir * r],
		["Q", x, tip, x + r, tip],
		["H", x1 - r],
		["Q", x1, tip, x1, tip - dir * r],
		["V", base - cut, "Z"],
	);
	return stub
		? `${main} ${svgPath(["M", x, stub.zero], ["V", stub.end + cut], ["L", x1, stub.end - cut], ["V", stub.zero, "Z"])}`
		: main;
}

/** A matching slash pair on the value ruler, where the linear grid stops. */
function axisBreakPath(x: number, y: number, horizontal: boolean) {
	return horizontal
		? svgPath(
				["M", x - 5, y + 3],
				["l", 4, -6],
				["M", x + 1, y + 3],
				["l", 4, -6],
			)
		: svgPath(
				["M", x - 3, y - 1],
				["l", 6, -4],
				["M", x - 3, y + 5],
				["l", 6, -4],
			);
}

type BarRect = {
	category: number;
	series: number;
	x: number;
	width: number;
	base: number;
	tip: number;
	/** Only the segment furthest from zero rounds its corners. */
	round: boolean;
};

export function InlineCartesianChart({ value }: { value: CartesianInput }) {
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
	const { labels, series, mode } = value;
	const highlights = useMemo(
		() => highlightSet(value.highlight),
		[value.highlight],
	);
	const highlightedSeries = useMemo(
		() => highlightSet(value.highlightSeries),
		[value.highlightSeries],
	);
	const hasHighlight = highlights.size > 0;
	const hasHighlightSeries = highlightedSeries.size > 0;
	const percent = mode === "percent";
	const stacked = mode === "stacked";
	const dual = mode === "dual";
	const kind: Kind =
		value.type === "line" || mode === "line" || dual
			? "line"
			: value.type === "bar" &&
					width > 0 &&
					barsHorizontal(labels.map(inlinePlainText), width)
				? "horizontal"
				: "bars";
	const marks = useActiveMark({
		categories: labels.length,
		series: series.length,
	});
	const active = marks.active;
	const rootRef = useMergedRef(measureRef, marks.rootRef);

	/* Values as plotted: percent mode plots each series' share of its
	   category's total, in percent. */
	const plotted = useMemo(() => {
		if (!percent) return series.map(({ values }) => values);
		const shares = labels.map((_, category) =>
			categoryShares(series.map(({ values }) => values[category])),
		);
		return series.map((_, index) =>
			labels.map((_, category) => shares[category][index] * 100),
		);
	}, [percent, series, labels]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `fontEpoch` invalidates cached canvas label measurements when font family/scale or loaded webfont faces change.
	const layout = useMemo(() => {
		if (width <= 0) return null;
		const horizontal = kind === "horizontal";
		const height = horizontal
			? labels.length * HORIZONTAL_ROW
			: plotHeight(width);
		const measure = (text: string) => inlineTextWidth(text, font);
		const axisLabels = labels.map(axisLabel);
		/* planXLabels and the category gutter measure the string they are handed;
		   a styled label paints wider than its characters (strong is 600, code is
		   the mono face), so map each visible label to its painted width and let
		   the label measure answer with the wider of the two. Truncated
		   candidates are plain text and measure as plain text. */
		const painted = new Map<string, number>();
		for (const { plain, source } of axisLabels) {
			if (source === null) continue;
			const styled = measure(source);
			if (styled > (painted.get(plain) ?? 0)) painted.set(plain, styled);
		}
		const measureLabel = (text: string) => {
			const plainWidth = measure(text);
			const styled = painted.get(text);
			return styled !== undefined && styled > plainWidth ? styled : plainWidth;
		};

		// ---- value domain(s) -------------------------------------------------
		const leftIndexes = series
			.map((entry, index) => ({ entry, index }))
			.filter(({ entry }) => !dual || entry.axis !== "right")
			.map(({ index }) => index);
		const rightIndexes = dual
			? series
					.map((entry, index) => ({ entry, index }))
					.filter(({ entry }) => entry.axis === "right")
					.map(({ index }) => index)
			: [];
		/* Horizontal ticks span the width and are wider than tall. */
		const tickSpace =
			kind === "horizontal" ? Math.max(0, width - 120) / 2 : height;
		const valueSamples = plotted.flat();
		const broken =
			value.type === "bar" || mode === "grouped"
				? barBreakTicks(valueSamples, tickSpace)
				: null;
		let candidateTicks: Ticks;
		let rightTicks: Ticks | null = null;
		if (broken) candidateTicks = broken;
		else if (percent) candidateTicks = PERCENT_TICKS;
		else if (stacked) {
			const ends = labels.flatMap((_, category) => {
				let positive = 0;
				let negative = 0;
				for (const values of plotted) {
					const n = values[category];
					if (n < 0) negative += n;
					else positive += n;
				}
				return [positive, negative];
			});
			candidateTicks = niceTicks(ends, height, "always");
		} else if (dual) {
			[candidateTicks, rightTicks] = dualAxisTicks(
				leftIndexes.flatMap((index) => plotted[index]),
				rightIndexes.flatMap((index) => plotted[index]),
				height,
			);
		} else if (kind === "line") {
			candidateTicks = niceTicks(valueSamples, height, "near");
		} else candidateTicks = niceTicks(valueSamples, tickSpace, "always");

		const labelAxis = (ticks: Ticks, cut: number | null) => {
			// Percent mode ticks carry the sign: 0%, 25% ... 100% (spec section 2).
			const format = percent ? numbers.percentTick : numbers.tick(ticks);
			const formatTick = (n: number) =>
				horizontal && n === 0 ? numbers.exact(0) : format(n);
			const valueTicks =
				cut === null
					? ticks.ticks
					: cut > 0
						? [0, ...ticks.ticks]
						: [...ticks.ticks, 0];
			return {
				ticks,
				cut,
				formatTick,
				valueTicks,
				tickLabels: valueTicks.map(formatTick),
			};
		};
		let axis = labelAxis(
			candidateTicks,
			broken ? (broken.min > 0 ? broken.min : broken.max) : null,
		);
		const formatRight = rightTicks ? numbers.tick(rightTicks) : null;
		const rightLabels =
			rightTicks && formatRight ? rightTicks.ticks.map(formatRight) : [];

		// ---- margins -------------------------------------------------------
		let left: number;
		let categoryLabels: { text: string; source: string | null }[] = [];
		if (horizontal) {
			// The category column: as wide as the widest label, at most 40%.
			const cap = Math.max(48, Math.floor(width * 0.4));
			const widest = Math.max(
				0,
				...axisLabels.map(({ plain, source }) => measureLabel(source ?? plain)),
			);
			left = Math.min(cap, Math.ceil(widest)) + 8;
			categoryLabels = axisLabels.map(({ plain, source }) => {
				const text = truncateToWidth(plain, left - 8, measureLabel);
				return { text, source: text === plain ? source : null };
			});
		} else {
			left = Math.max(
				PLOT_MARGIN.minLeft,
				Math.ceil(Math.max(...axis.tickLabels.map(measure))) + 8,
			);
		}
		const right = rightTicks
			? Math.ceil(Math.max(...rightLabels.map(measure))) + 8
			: PLOT_MARGIN.right;
		const x0 = left;
		const x1 = Math.max(x0 + 1, width - right);
		const y0 = PLOT_MARGIN.top;
		const y1 = y0 + height;
		const svgHeight = y1 + PLOT_MARGIN.bottom;
		const plotWidth = x1 - x0;

		// ---- category positions ---------------------------------------------
		const n = labels.length;
		const lineLike = kind === "line";
		const slot =
			kind === "horizontal"
				? HORIZONTAL_ROW
				: lineLike
					? n > 1
						? plotWidth / (n - 1)
						: plotWidth
					: plotWidth / n;
		const centre = (category: number) =>
			lineLike
				? n > 1
					? x0 + category * slot
					: (x0 + x1) / 2
				: x0 + (category + 0.5) * slot;
		const low = horizontal ? x0 : y1;
		const high = horizontal ? x1 : y0;
		const reserve = horizontal
			? Math.min(BREAK_RESERVE, plotWidth / 3)
			: BREAK_RESERVE;
		const delta = Math.sign(high - low) * reserve;
		const positionAxis = ({ ticks, cut }: typeof axis) => {
			// Squeeze only the gap from zero to the cut; the data stay linear.
			const at = project(
				ticks,
				cut !== null && cut < 0 ? high - delta : high,
				cut !== null && cut > 0 ? low + delta : low,
			);
			const zero = cut === null ? at(0) : cut > 0 ? low : high;
			return { zero, valueAt: (n: number) => (n === 0 ? zero : at(n)) };
		};
		const labelsForAxis = (position: ReturnType<typeof positionAxis>) =>
			horizontalTickLabels(
				axis.valueTicks,
				axis.tickLabels,
				position.valueAt,
				width,
				measure,
				axis.cut !== null,
			);
		let position = positionAxis(axis);
		let valueLabels = horizontal ? labelsForAxis(position) : [];
		if (valueLabels === null) {
			// If all three break labels cannot fit, also undo the break in the
			// ruler, marks and disclosure; a cropped but unreadable scale misleads.
			axis = labelAxis(niceTicks(valueSamples, tickSpace, "always"), null);
			position = positionAxis(axis);
			valueLabels = labelsForAxis(position);
		}
		const { cut, ticks, valueTicks, tickLabels, formatTick } = axis;
		const { zero, valueAt } = position;
		const axisBreak = (() => {
			if (cut === null) return null;
			const edge = valueAt(cut);
			const mid = (edge + zero) / 2;
			return {
				edge,
				stub: {
					zero,
					end:
						zero + Math.sign(edge - zero) * Math.min(BREAK_STUB, reserve / 3),
				},
				glyph: axisBreakPath(
					horizontal ? mid : x0,
					horizontal ? y1 : mid,
					horizontal,
				),
			};
		})();
		const rightAt = rightTicks ? project(rightTicks, y0, y1) : null;

		let note: string | null = null;
		/* The range note is prose (a sentence under the chart and part of the
		   chart's description), so every label it quotes is the plain text. */
		const plainUnit =
			value.unit === undefined ? undefined : inlinePlainText(value.unit);
		if (cut !== null) {
			note = t(
				"ui.chat.inline_chart.axis_break",
				axisBounds(Math.min(0, cut), Math.max(0, cut), formatTick, plainUnit),
			);
		} else if (rightTicks && formatRight) {
			// A single series supplies a readable axis name (not just e.g. "%").
			// Keep a repeated unit out of the prose, not out of the data table.
			const name = (indexes: number[], unit?: string) => {
				const plain = unit === undefined ? undefined : inlinePlainText(unit);
				if (indexes.length !== 1) return plain;
				const label = inlinePlainText(series[indexes[0]].label);
				return label.toLowerCase() === plain?.toLowerCase()
					? label
					: withUnitHeader(label, plain);
			};
			const leftAxis = name(leftIndexes, value.unit);
			const rightAxis = name(rightIndexes, value.rightUnit);
			note = [
				shownRangeNote(ticks, formatTick, leftAxis),
				shownRangeNote(
					rightTicks,
					formatRight,
					rightAxis && rightAxis === leftAxis
						? t("ui.chat.inline_chart.right_axis", { label: rightAxis })
						: rightAxis,
				),
			]
				.filter(Boolean)
				.join(" ");
		} else if (kind === "line") {
			note = shownRangeNote(ticks, formatTick, undefined, plainUnit);
		}

		// ---- x labels (vertical charts) ---------------------------------------
		/* Planned on each label's real box at its real anchor (line: first at
		   start, last at end), inside the SVG's own width; see planXLabels. */
		const xLabels =
			kind === "horizontal"
				? []
				: planXLabels({
						texts: axisLabels.map(({ plain }) => plain),
						xs: labels.map((_, category) => centre(category)),
						anchors: labels.map((_, category) =>
							lineLike && n > 1
								? category === 0
									? "start"
									: category === n - 1
										? "end"
										: "middle"
								: "middle",
						),
						bounds: [0, width],
						measure: measureLabel,
					}).map(({ index, text, x, anchor }) => ({
						category: index,
						text,
						source:
							text === axisLabels[index].plain
								? axisLabels[index].source
								: null,
						x,
						anchor,
					}));

		// ---- bars -------------------------------------------------------------
		const bars: BarRect[] = [];
		if (kind !== "line") {
			const groups = mode === "grouped" ? series.length : 1;
			const band =
				value.type === "histogram"
					? Math.max(1, slot - BIN_GAP)
					: Math.min(slot * BAND, MAX_BAR * groups + GROUP_GAP * (groups - 1));
			// Dense groups at the minimum viewport must still have positive bar
			// widths. Reduce the seam before the marks start drawing backwards.
			const gap = Math.min(GROUP_GAP, band / (groups * 2));
			const barWidth =
				value.type === "histogram"
					? band
					: Math.min(MAX_BAR, (band - gap * (groups - 1)) / groups);
			const groupWidth = barWidth * groups + gap * (groups - 1);
			for (let category = 0; category < n; category++) {
				const start =
					kind === "horizontal"
						? y0 + category * HORIZONTAL_ROW + (HORIZONTAL_ROW - 16) / 2
						: centre(category) - groupWidth / 2;
				if (stacked || percent) {
					let positive = 0;
					let negative = 0;
					const order = plotted.map((values, index) => ({
						index,
						n: values[category],
					}));
					const lastPositive = order.filter(({ n }) => n > 0).pop()?.index;
					const lastNegative = order.filter(({ n }) => n < 0).pop()?.index;
					let firstPositive = true;
					let firstNegative = true;
					for (const { index, n: amount } of order) {
						if (amount === 0) continue;
						const from = amount < 0 ? negative : positive;
						const to = from + amount;
						if (amount < 0) negative = to;
						else positive = to;
						const first = amount < 0 ? firstNegative : firstPositive;
						if (amount < 0) firstNegative = false;
						else firstPositive = false;
						let base = valueAt(from);
						const tip = valueAt(to);
						/* A real 1px gap between segments, in geometry: a stroke of
						   the canvas colour would paint an opaque seam over glass. */
						if (!first) base += tip < base ? -STACK_GAP : STACK_GAP;
						bars.push({
							category,
							series: index,
							x: start,
							width: barWidth,
							base,
							tip,
							round: index === (amount < 0 ? lastNegative : lastPositive),
						});
					}
				} else {
					plotted.forEach((values, index) => {
						bars.push({
							category,
							series: index,
							x:
								kind === "horizontal"
									? start
									: start + index * (barWidth + gap),
							width: kind === "horizontal" ? 16 : barWidth,
							base: axisBreak?.edge ?? zero,
							tip: valueAt(values[category]),
							round: value.type !== "histogram",
						});
					});
				}
			}
		}

		// ---- lines ------------------------------------------------------------
		const lines =
			kind === "line"
				? plotted.map((values, index) => {
						const at =
							dual && series[index].axis === "right" && rightAt
								? rightAt
								: valueAt;
						return values.map((v, category) => ({
							x: centre(category),
							y: at(v),
						}));
					})
				: [];

		return {
			height,
			svgHeight,
			x0,
			x1,
			y0,
			y1,
			slot,
			centre,
			valueTicks,
			tickLabels,
			rightLabels,
			valueAt,
			valueLabels: valueLabels ?? [],
			axisBreak,
			note,
			xLabels,
			categoryLabels,
			bars,
			lines,
		};
	}, [
		width,
		font,
		fontEpoch,
		kind,
		labels,
		series,
		plotted,
		percent,
		stacked,
		dual,
		mode,
		numbers,
		value.type,
		value.unit,
		value.rightUnit,
	]);

	// ---- pointer → mark --------------------------------------------------------
	const locate = (event: ReactPointerEvent<Element>): Mark | null => {
		if (!layout) return null;
		const box = event.currentTarget.getBoundingClientRect();
		const px = event.clientX - box.left;
		const py = event.clientY - box.top;
		const n = labels.length;
		if (kind === "horizontal") {
			const category = Math.floor((py - layout.y0) / HORIZONTAL_ROW);
			if (category < 0 || category >= n) return null;
			return { category, series: 0 };
		}
		if (px < layout.x0 - 4 || px > layout.x1 + 4) return null;
		if (kind === "line") {
			const category =
				n > 1
					? Math.max(
							0,
							Math.min(n - 1, Math.round((px - layout.x0) / layout.slot)),
						)
					: 0;
			let best = 0;
			let distance = Number.POSITIVE_INFINITY;
			layout.lines.forEach((points, index) => {
				const d = Math.abs(points[category].y - py);
				if (d < distance) {
					distance = d;
					best = index;
				}
			});
			return { category, series: best };
		}
		const category = Math.max(
			0,
			Math.min(n - 1, Math.floor((px - layout.x0) / layout.slot)),
		);
		const candidates = layout.bars.filter((bar) => bar.category === category);
		if (!candidates.length) return { category, series: 0 };
		if (mode === "grouped") {
			let best = candidates[0];
			for (const bar of candidates)
				if (
					Math.abs(bar.x + bar.width / 2 - px) <
					Math.abs(best.x + best.width / 2 - px)
				)
					best = bar;
			return { category, series: best.series };
		}
		// Stacked/percent: the segment under the pointer, else the nearest.
		let best = candidates[0];
		let distance = Number.POSITIVE_INFINITY;
		for (const bar of candidates) {
			const top = Math.min(bar.base, bar.tip);
			const bottom = Math.max(bar.base, bar.tip);
			const d = py < top ? top - py : py > bottom ? py - bottom : 0;
			if (d < distance) {
				distance = d;
				best = bar;
			}
		}
		return { category, series: best.series };
	};

	// ---- readout ------------------------------------------------------------
	const unitFor = (index: number) =>
		dual && series[index].axis === "right" ? value.rightUnit : value.unit;
	/* The live region is spoken prose: a unit is read as its visible text. */
	const plainUnitFor = (index: number) => {
		const unit = unitFor(index);
		return unit === undefined ? undefined : inlinePlainText(unit);
	};
	const multi = series.length > 1;
	const readout = (() => {
		if (!active || !layout) return null;
		const { category } = active;
		const raw = series.map(({ values }) => values[category]);
		/* A stack that mixes signs has no meaningful "share of total": shares of
		   the gross |sum| contradicted the net Total row beside them (79.5% +
		   20.5% next to Total 52 of 70 - 18; design review D2). Such a column
		   keeps its Total and drops the shares (cross-surface decision X6). */
		const mixedSigns =
			stacked && raw.some((n) => n > 0) && raw.some((n) => n < 0);
		const shares =
			(percent || stacked) && !mixedSigns
				? categoryShares(raw.map((n) => Math.abs(n)))
				: undefined;
		const rows: TooltipRow[] = series.map((entry, index) => ({
			ink: SLOT_INK[index],
			label: multi ? entry.label : undefined,
			value: withUnit(numbers.exact(raw[index]), unitFor(index)),
			note: shares
				? t("ui.chat.inline_chart.share_of_total", {
						share: numbers.share(shares[index]),
					})
				: undefined,
		}));
		if (stacked) {
			rows.push({
				label: t("ui.chat.inline_chart.total"),
				value: withUnit(
					numbers.exact(raw.reduce((sum, n) => sum + n, 0)),
					value.unit,
				),
			});
		}
		let anchor: { x: number; y: number; below?: number };
		if (kind === "line") {
			const ys = layout.lines.map((points) => points[category].y);
			anchor = {
				x: layout.centre(category),
				y: Math.min(...ys),
				below: Math.max(...ys),
			};
		} else {
			const bars = layout.bars.filter((bar) => bar.category === category);
			if (kind === "horizontal") {
				const bar = bars[0];
				anchor = {
					x: bar ? Math.max(bar.base, bar.tip) : layout.x0,
					y: bar ? bar.x : layout.y0,
					below: bar ? bar.x + bar.width : layout.y0,
				};
			} else {
				/* Grouped, stacked and percent anchor at the HOVERED bar or segment,
				   not the column's top: a flipped tooltip then starts under that
				   segment instead of under the zero line (QA Q3, decision X4). */
				const target =
					mode === "grouped" || stacked || percent
						? bars.find((bar) => bar.series === active.series)
						: undefined;
				const tops = bars.map((bar) => Math.min(bar.base, bar.tip));
				anchor = {
					x: target ? target.x + target.width / 2 : layout.centre(category),
					y: target
						? Math.min(target.base, target.tip)
						: tops.length
							? Math.min(...tops)
							: layout.y1,
					below: target
						? Math.max(target.base, target.tip)
						: tops.length
							? Math.max(...tops)
							: layout.y1,
				};
			}
		}
		const focus = Math.min(active.series, series.length - 1);
		const activeHighlighted =
			isHighlighted(highlights, labels[category]) ||
			(multi && isHighlighted(highlightedSeries, series[focus].label));
		const text = announce(
			[
				inlinePlainText(labels[category]),
				multi ? inlinePlainText(series[focus].label) : undefined,
				withUnit(numbers.exact(raw[focus]), plainUnitFor(focus)),
				shares
					? t("ui.chat.inline_chart.share_of_total", {
							share: numbers.share(shares[focus]),
						})
					: undefined,
				activeHighlighted
					? t("ui.chat.inline_chart.highlighted_mark")
					: undefined,
			],
			category,
			labels.length,
		);
		return { rows, anchor, text };
	})();

	// ---- data table ---------------------------------------------------------
	// Memoised so a hover does not re-render the (memo) tables; review R5.
	const columns = useMemo(
		() => [
			{ label: "", numeric: false },
			...series.map((entry) => {
				const unit =
					dual && entry.axis === "right" ? value.rightUnit : value.unit;
				return {
					// A single series is the title itself; its header carries the unit.
					label:
						series.length > 1
							? withUnitHeader(entry.label, unit)
							: (unit ?? ""),
					numeric: true,
				};
			}),
		],
		[series, dual, value.unit, value.rightUnit],
	);
	const rows = useMemo(
		() =>
			labels.map((label, category) => [
				label,
				...series.map(({ values }) => numbers.exact(values[category])),
			]),
		[labels, series, numbers],
	);
	const emphasisRows = useMemo(
		() =>
			labels
				.map((label, category) =>
					isHighlighted(highlights, label) ? category : -1,
				)
				.filter((category) => category >= 0),
		[labels, highlights],
	);
	const highlightLabels = useMemo(() => {
		const names = [
			...(value.highlight ?? []),
			...(value.highlightSeries ?? []),
		];
		return Array.from(new Set(names));
	}, [value.highlight, value.highlightSeries]);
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
							columns.map((column) => column.label),
							rows,
							columns.map((column) => Boolean(column.numeric)),
						),
					),
			},
		],
		[columns, rows],
	);

	const activeSeries = active
		? Math.min(active.series, series.length - 1)
		: null;
	const dimSeries = (index: number) => {
		if (activeSeries !== null) return multi && activeSeries !== index;
		// When specific series are highlighted, dim the other series lines so
		// the subject's trajectory stands out even without hover.
		return (
			kind === "line" &&
			hasHighlightSeries &&
			!isHighlighted(highlightedSeries, series[index].label)
		);
	};
	const legend = multi
		? series.map((entry, index) => {
				const emphasised =
					hasHighlightSeries && isHighlighted(highlightedSeries, entry.label);
				return (
					<LegendItem
						key={`${index}-${entry.label}`}
						// The swatch must be the ink the series' own marks draw in:
						// a highlighted series' bars and line take HIGHLIGHT_INK, so
						// its legend entry does too (design review D2).
						ink={emphasised ? HIGHLIGHT_INK : SLOT_INK[index]}
						dashed={dual && entry.axis === "right"}
						label={
							dual && entry.axis === "right"
								? t("ui.chat.inline_chart.right_axis", { label: entry.label })
								: entry.label
						}
						dim={dimSeries(index)}
						emphasised={emphasised}
						onEnter={() =>
							marks.point(
								{ category: active?.category ?? 0, series: index },
								"mouse",
							)
						}
						onLeave={marks.leave}
					/>
				);
			})
		: null;

	const horizontal = kind === "horizontal";
	const categoryHighlighted = (category: number) =>
		hasHighlight && isHighlighted(highlights, labels[category]);
	return (
		<figure
			className="@container/chart group/inline relative min-w-0"
			data-lo-inline-ui={value.type}
			data-series-mode={mode}
			data-lo-chart-kind={kind}
		>
			<ChartHeader
				title={value.title}
				titleId={titleId}
				start={
					percent ? undefined : value.unit ? (
						<InlineMarkdown text={value.unit} />
					) : undefined
				}
				end={
					legend || dual ? (
						<>
							{legend}
							{dual && value.rightUnit && (
								<InlineMarkdown
									className="text-ink-muted"
									text={value.rightUnit}
								/>
							)}
						</>
					) : undefined
				}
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
						className="block touch-pan-y select-none overflow-visible"
						{...marks.pointerHandlers(locate, { scrub: kind === "line" })}
					>
						{/* Highlighted categories get a subtle accent-wash band behind the
						    marks; the bold accent label below carries the same meaning
						    without relying on colour. */}
						{labels.map((label, category) => {
							if (!hasHighlight || !isHighlighted(highlights, label))
								return null;
							if (horizontal) {
								return (
									<rect
										// biome-ignore lint/suspicious/noArrayIndexKey: bands are positional; repeated labels share a category index.
										key={`band-${category}`}
										x={layout.x0}
										y={layout.y0 + category * HORIZONTAL_ROW}
										width={Math.max(0, layout.x1 - layout.x0)}
										height={HORIZONTAL_ROW}
										className="fill-accent-wash"
										data-lo-chart-highlight-band=""
									/>
								);
							}
							const left = Math.max(
								layout.x0,
								layout.centre(category) - layout.slot / 2,
							);
							const right = Math.min(
								layout.x1,
								layout.centre(category) + layout.slot / 2,
							);
							return (
								<rect
									// biome-ignore lint/suspicious/noArrayIndexKey: bands are positional; repeated labels share a category index.
									key={`band-${category}`}
									x={left}
									y={layout.y0}
									width={Math.max(0, right - left)}
									height={Math.max(0, layout.y1 - layout.y0)}
									className="fill-accent-wash"
									data-lo-chart-highlight-band=""
								/>
							);
						})}
						{/* Gridlines and tick labels; the only spine mark is a real break. */}
						{layout.valueTicks.map((tick, index) => {
							const pos = snap(layout.valueAt(tick));
							return (
								<g key={`grid-${tick}`}>
									<line
										x1={horizontal ? pos : layout.x0}
										x2={horizontal ? pos : layout.x1}
										y1={horizontal ? layout.y0 : pos}
										y2={horizontal ? layout.y1 : pos}
										className={
											tick === 0 &&
											(layout.axisBreak || layout.valueTicks[0] < 0)
												? "stroke-hairline-strong"
												: "stroke-hairline"
										}
									/>
									{!horizontal && (
										<text
											x={layout.x0 - 8}
											y={pos}
											textAnchor="end"
											dominantBaseline="middle"
											className="fill-ink-muted text-meta tabular-nums"
										>
											{layout.tickLabels[index]}
										</text>
									)}
									{layout.rightLabels.length > 0 && (
										<text
											x={layout.x1 + 8}
											y={pos}
											textAnchor="start"
											dominantBaseline="middle"
											className="fill-ink-muted text-meta tabular-nums"
										>
											{layout.rightLabels[index]}
										</text>
									)}
								</g>
							);
						})}
						{layout.valueLabels.map(({ index, text, x, anchor }) => (
							<text
								key={`value-${index}`}
								x={x}
								y={layout.y1 + 16}
								textAnchor={anchor}
								className="fill-ink-muted text-meta tabular-nums"
							>
								{text}
							</text>
						))}
						{layout.axisBreak && (
							<path
								d={layout.axisBreak.glyph}
								className="stroke-ink-muted"
								fill="none"
								strokeWidth={1.5}
								strokeLinecap="round"
							/>
						)}
						{kind === "horizontal"
							? layout.categoryLabels.map(({ text, source }, category) => {
									const highlighted = categoryHighlighted(category);
									return (
										<text
											key={`cat-${category}-${text}`}
											data-lo-chart-highlight={highlighted ? "true" : undefined}
											x={layout.x0 - 8}
											y={
												layout.y0 +
												category * HORIZONTAL_ROW +
												HORIZONTAL_ROW / 2
											}
											textAnchor="end"
											dominantBaseline="middle"
											className={cn(
												"text-meta",
												highlighted
													? "fill-accent font-semibold"
													: "fill-ink-muted",
												DIM_TRANSITION,
											)}
											opacity={active && active.category !== category ? DIM : 1}
										>
											{source === null ? text : inlineMarkdownSvg(source)}
										</text>
									);
								})
							: layout.xLabels.map(({ category, text, source, x, anchor }) => {
									const highlighted = categoryHighlighted(category);
									return (
										<text
											key={`x-${category}`}
											// Which category this label names, for box checks in tests.
											data-lo-chart-xlabel={category}
											data-lo-chart-highlight={highlighted ? "true" : undefined}
											x={x}
											y={layout.y1 + 18}
											textAnchor={anchor}
											className={cn(
												"text-meta",
												highlighted
													? "fill-accent font-semibold"
													: "fill-ink-muted",
												DIM_TRANSITION,
											)}
											opacity={active && active.category !== category ? DIM : 1}
										>
											{source === null ? text : inlineMarkdownSvg(source)}
										</text>
									);
								})}
						{kind === "line" && active && (
							<line
								x1={Math.round(layout.centre(active.category)) + 0.5}
								x2={Math.round(layout.centre(active.category)) + 0.5}
								y1={layout.y0}
								y2={layout.y1}
								className="stroke-hairline-strong"
							/>
						)}
						<g className={ENTER}>
							{layout.bars.map((bar) => {
								const isActive =
									active &&
									active.category === bar.category &&
									(mode === "grouped" || stacked || percent
										? active.series === bar.series
										: true);
								const single = series.length === 1;
								const seriesHighlighted =
									hasHighlightSeries &&
									isHighlighted(highlightedSeries, series[bar.series]?.label);
								const highlighted =
									categoryHighlighted(bar.category) || seriesHighlighted;
								return (
									<path
										key={`bar-${bar.category}-${bar.series}`}
										data-lo-chart-highlight={highlighted ? "true" : undefined}
										d={barPath(
											bar.x,
											bar.width,
											bar.base,
											bar.tip,
											bar.round ? RADIUS : 0,
											horizontal,
											layout.axisBreak?.stub,
										)}
										fill="currentColor"
										className={cn(
											DIM_TRANSITION,
											(single &&
												(isActive || categoryHighlighted(bar.category))) ||
												seriesHighlighted
												? HIGHLIGHT_INK
												: SLOT_INK[bar.series],
										)}
										opacity={active && !isActive ? DIM : 1}
									/>
								);
							})}
							{layout.lines.map((points, index) => {
								const seriesLineHighlighted = isHighlighted(
									highlightedSeries,
									series[index].label,
								);
								return (
									<g
										key={`line-${series[index].label}-${index}`}
										data-lo-chart-highlight={
											seriesLineHighlighted ? "true" : undefined
										}
										className={cn(
											seriesLineHighlighted ? HIGHLIGHT_INK : SLOT_INK[index],
											DIM_TRANSITION,
										)}
										opacity={dimSeries(index) ? DIM : 1}
									>
										<polyline
											points={points.map(({ x, y }) => `${x},${y}`).join(" ")}
											fill="none"
											stroke="currentColor"
											strokeWidth={seriesLineHighlighted ? 3 : 2}
											strokeLinejoin="round"
											strokeLinecap="round"
											strokeDasharray={
												dual && series[index].axis === "right"
													? "6 4"
													: undefined
											}
										/>
										{points.map(({ x, y }, category) => {
											const highlighted = categoryHighlighted(category);
											if (labels.length > 12 && !highlighted) return null;
											return (
												<circle
													key={`dot-${labels[category]}-${x}`}
													data-lo-chart-highlight={
														highlighted ? "true" : undefined
													}
													cx={x}
													cy={y}
													r={highlighted ? 4 : 2.5}
													fill="currentColor"
													className={cn(
														DIM_TRANSITION,
														seriesLineHighlighted && !highlighted
															? HIGHLIGHT_INK
															: highlighted
																? HIGHLIGHT_INK
																: undefined,
													)}
												/>
											);
										})}
									</g>
								);
							})}
						</g>
						{kind === "line" &&
							active &&
							layout.lines.map((points, index) => (
								<circle
									key={`active-${series[index].label}-${index}`}
									cx={points[active.category].x}
									cy={points[active.category].y}
									r={4}
									fill="currentColor"
									strokeWidth={2}
									className={cn(SLOT_INK[index], "stroke-canvas")}
								/>
							))}
					</svg>
				)}
				{readout && (
					<ChartTooltip
						anchor={readout.anchor}
						width={width}
						bottom={layout?.y1 ?? 0}
						heading={labels[active?.category ?? 0]}
						rows={readout.rows}
					/>
				)}
				<LiveRegion text={readout?.text ?? ""} />
			</ChartRoot>
			{layout?.note && <ChartRangeNote id={rangeId} text={layout.note} />}
			<ChartHighlights id={highlightId} labels={highlightLabels} />
			<ChartData
				describedById={dataId}
				columns={columns}
				rows={rows}
				emphasisRows={emphasisRows}
			/>
		</figure>
	);
}
