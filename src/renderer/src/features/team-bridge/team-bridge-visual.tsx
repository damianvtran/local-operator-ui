/**
 * Alert-agnostic minimal visual renderer for Team Bridge (Phase 2 Unified Spec §5).
 *
 * WHY ALERT-AGNOSTIC. Designed around `TeamBridgeVisual` (`timeseries`,
 * `threshold`, `bar`, `metrics`) rather than alert-only types so Phase 2b can
 * mount `<TeamBridgeVisualList />` directly on plain `chat:write` integration
 * messages without UI rework.
 *
 * SURFACE & CONTRAST INVARIANT. Every visual draws directly on `bg-surface`
 * (never nested inside `bg-sunken`), guaranteeing derived OKLCH `--color-chart-1..7`
 * clears >= 3.05:1 across all 59 palettes x 4 contrast presets. Bullet gauge
 * tracks carry a mandatory 1px `border-control` (`var(--color-control)`) stroke
 * for WCAG 1.4.11 3:1 non-text contrast (pinned in `scripts/contrast-contract.mjs`).
 *
 * RTL INVARIANT. Headers, B2 rule strips, Mode C-Stacked headers, metrics strips,
 * and tooltips mirror naturally in document direction; SVG plot containers stay
 * explicitly `dir="ltr"`, and numeric/operator tokens isolate inside `<span dir="ltr">`.
 * Never combine `dir="ltr"` and `ms-auto` on the same element.
 */

import { t, textDirectionFor } from "@shared/i18n";
import { useI18nLocale } from "@shared/i18n/use-locale";
import { cn } from "@shared/lib/utils";
import {
	type FC,
	type PointerEvent as ReactPointerEvent,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { isolateSigilRun } from "../../../../i18n/bidi";
import type {
	TeamBridgeVisual,
	TeamBridgeVisualBarItem,
	TeamBridgeVisualStatItem,
	TeamBridgeVisualThreshold,
	TeamBridgeVisualTone,
} from "../../../../shared/team-bridge-contract";
import {
	type ChartNumbers,
	ChartTooltip,
	DIM,
	DIM_TRANSITION,
	LiveRegion,
	SLOT_INK,
	type TooltipAnchor,
	type TooltipRow,
	textWidth,
	useActiveMark,
	useAnnounce,
	useChartNumbers,
	useIsomorphicLayoutEffect,
	useMeasuredWidth,
	useMergedRef,
} from "../chat/canonical/inline-chart-frame";
import {
	PERCENT_TICKS,
	PLOT_MARGIN,
	type Ticks,
	niceTicks,
	planXLabels,
	project,
	relaxLabels,
	snap,
	svgPath,
	truncateToWidth,
	withUnit,
} from "../chat/canonical/inline-chart-model";
import { sanitizeOrderedThresholds } from "./team-bridge-alert-visuals-extractor";

export { sanitizeOrderedThresholds };

const WIDE_BREAKPOINT = 420;
const SSR_FALLBACK_WIDTH = 520;
const OFF_SCALE_SPAN_MULTIPLIER = 3;
const MAX_INLINE_BARS = 6;
const BAR_ROW_PITCH = 30;
const BAR_HEIGHT_WIDE = 14;
const BAR_HEIGHT_NARROW = 10;
const MONO_MEASURE_FONT = "ui-monospace, SFMono-Regular, Menlo, monospace"; // i18n: ignore CSS font family stack

/**
 * Mandatory 1px control-edge stroke on the bullet gauge track (`sunken` on
 * `surface`) so the track clears WCAG 1.4.11 3:1 across all 59 themes x 4
 * presets. Pinned by `STRUCTURAL_CALL_SITES` in `scripts/contrast-contract.mjs`.
 */
export const BULLET_TRACK_STROKE = "var(--color-control)";

const THRESHOLD_DASH: Record<TeamBridgeVisualThreshold["level"], string> = {
	warning: "4 3",
	critical: "7 3",
	info: "2 3",
};

const THRESHOLD_STROKE: Record<TeamBridgeVisualThreshold["level"], string> = {
	warning: "var(--color-warning)",
	critical: "var(--color-danger)",
	info: "var(--color-ink-muted)",
};

const THRESHOLD_TEXT_CLASS: Record<TeamBridgeVisualThreshold["level"], string> =
	{
		warning: "text-warning",
		critical: "text-danger",
		info: "text-ink-muted",
	};

const THRESHOLD_WIDTH: Record<TeamBridgeVisualThreshold["level"], number> = {
	warning: 1.5,
	critical: 1.5,
	info: 1,
};

/* ---- Formatting & defensive domain helpers ------------------------------ */

function displayUnit(unit: string | undefined): string | undefined {
	if (!unit || unit === "count") return undefined;
	return unit;
}

function formatCompact(
	value: number,
	locale: string,
	numbers: ChartNumbers,
): string {
	if (Math.abs(value) >= 10_000) {
		return new Intl.NumberFormat(locale, {
			notation: "compact",
			maximumFractionDigits: 1,
		}).format(value);
	}
	return numbers.exact(value);
}

function formatVisualValue(
	value: number,
	unit: string | undefined,
	numbers: ChartNumbers,
	locale: string,
	compact = false,
): string {
	const num = compact
		? formatCompact(value, locale, numbers)
		: numbers.exact(value);
	return withUnit(num, displayUnit(unit));
}

function formatTimestampTick(
	iso: string,
	sameDay: boolean,
	hasSeconds: boolean,
	locale: string,
): string {
	const parsed = new Date(iso);
	if (Number.isNaN(parsed.getTime())) return iso;
	if (sameDay) {
		return new Intl.DateTimeFormat(locale, {
			hour: "2-digit",
			minute: "2-digit",
			...(hasSeconds ? { second: "2-digit" } : {}),
			hour12: false,
			timeZone: "UTC",
		}).format(parsed);
	}
	return new Intl.DateTimeFormat(locale, {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
		timeZone: "UTC",
	}).format(parsed);
}

function formatXAxisLabels(
	timestamps: readonly string[] | undefined,
	labels: readonly string[] | undefined,
	locale: string,
): string[] {
	if (labels && labels.length > 0) return [...labels];
	if (!timestamps || timestamps.length === 0) return [];
	const dates = timestamps.map((ts) => new Date(ts));
	const valid = dates.filter((d) => !Number.isNaN(d.getTime()));
	const sameDay =
		valid.length > 0 &&
		valid.every(
			(d) =>
				d.getUTCFullYear() === valid[0].getUTCFullYear() &&
				d.getUTCMonth() === valid[0].getUTCMonth() &&
				d.getUTCDate() === valid[0].getUTCDate(),
		);
	const hasSeconds = valid.some((d) => d.getUTCSeconds() !== 0);
	return timestamps.map((ts) =>
		formatTimestampTick(ts, sameDay, hasSeconds, locale),
	);
}

/** Isolate numeric/operator/signed tokens with LRI..PDI in RTL only (LTR stays byte-identical). */
function isolateLtrToken(text: string, locale: string): string {
	return isolateSigilRun(text, textDirectionFor(locale));
}

function thresholdBreached(
	value: number,
	threshold: TeamBridgeVisualThreshold,
): boolean {
	const op = threshold.operator ?? ">";
	switch (op) {
		case ">":
			return value > threshold.value;
		case ">=":
			return value >= threshold.value;
		case "<":
			return value < threshold.value;
		case "<=":
			return value <= threshold.value;
		case "==":
			return value === threshold.value;
		case "!=":
			return value !== threshold.value;
	}
}

function evaluateBreach(
	currentValue: number | undefined,
	thresholds: readonly TeamBridgeVisualThreshold[],
	explicit: "ok" | "warning" | "critical" | undefined,
): "ok" | "warning" | "critical" {
	if (explicit) return explicit;
	if (currentValue === undefined) return "ok";
	const crit = thresholds.find((th) => th.level === "critical");
	if (crit && thresholdBreached(currentValue, crit)) return "critical";
	const warn = thresholds.find((th) => th.level === "warning");
	if (warn && thresholdBreached(currentValue, warn)) return "warning";
	return "ok";
}

function formatThresholdTag(
	th: TeamBridgeVisualThreshold,
	unit: string | undefined,
	numbers: ChartNumbers,
	locale: string,
): string {
	const value = isolateLtrToken(
		formatVisualValue(th.value, unit, numbers, locale, true),
		locale,
	);
	if (th.label) return `${th.label} ${value}`;
	return t("ui.teamBridge.alerts.visual.threshold_tag", {
		level: th.level,
		value,
	});
}

/**
 * Format a numeric breach delta cleanly without IEEE-754 float subtraction
 * artifacts (e.g. `94.2 - 90` -> `4.2`, never `4.200000000000003`, Wave 1 D1).
 */
function formatCleanDelta(
	absDiff: number,
	unit: string | undefined,
	locale: string,
): string {
	const clean = Number(absDiff.toPrecision(12));
	let formatted: string;
	if (clean >= 10_000) {
		formatted = new Intl.NumberFormat(locale, {
			notation: "compact",
			maximumFractionDigits: 1,
		}).format(clean);
	} else if (clean > 0 && clean < 0.01) {
		formatted = new Intl.NumberFormat(locale, {
			maximumSignificantDigits: 2,
		}).format(clean);
	} else {
		formatted = new Intl.NumberFormat(locale, {
			maximumFractionDigits: 2,
		}).format(clean);
	}
	return withUnit(formatted, displayUnit(unit));
}

function formatBreachMargin(
	currentValue: number,
	thresholds: readonly TeamBridgeVisualThreshold[],
	breach: "ok" | "warning" | "critical",
	unit: string | undefined,
	numbers: ChartNumbers,
	locale: string,
): string | null {
	if (breach === "ok") return null;
	const active =
		thresholds.find((th) => th.level === breach) ??
		thresholds.find((th) => thresholdBreached(currentValue, th));
	if (!active) return null;
	const op = active.operator ?? ">";
	const diff = currentValue - active.value;
	const cleanAbs = Number(Math.abs(diff).toPrecision(12));
	if (cleanAbs === 0) return null;
	const isLower = op === "<" || op === "<=";
	const thresholdText = isolateLtrToken(
		formatVisualValue(active.value, unit, numbers, locale, true),
		locale,
	);
	const sign = diff > 0 ? "+" : "-";
	let rawMargin: string;
	if (active.value !== 0 && unit !== "%") {
		const pct = Math.round((cleanAbs / Math.abs(active.value)) * 100);
		if (pct >= 1 && pct <= 999) {
			rawMargin = `${sign}${pct}%`; // i18n: ignore math sign + percent
		} else {
			rawMargin = `${sign}${formatCleanDelta(cleanAbs, unit, locale)}`;
		}
	} else {
		rawMargin = `${sign}${formatCleanDelta(cleanAbs, unit, locale)}`;
	}
	const marginText = isolateLtrToken(rawMargin, locale);
	return isLower
		? t("ui.teamBridge.alerts.visual.breach_margin_under", {
				margin: marginText,
				threshold: thresholdText,
			})
		: t("ui.teamBridge.alerts.visual.breach_margin_over", {
				margin: marginText,
				threshold: thresholdText,
			});
}

export type OffScalePlan = {
	inScale: TeamBridgeVisualThreshold[];
	offScale: {
		threshold: TeamBridgeVisualThreshold;
		direction: "up" | "down";
	}[];
};

/**
 * Off-scale threshold protection (Unified Spec §5.2, Wave 1 M3):
 * Clamps thresholds that fall outside explicit `[min, max]` bounds OR sit more
 * than `3x` the active span beyond unbounded data, surfacing them as crisp
 * off-scale notes in the top key row instead.
 */
export function planThresholdOffScale(
	dataValues: readonly number[],
	thresholds: readonly TeamBridgeVisualThreshold[],
	explicitMin: number | undefined,
	explicitMax: number | undefined,
): OffScalePlan {
	if (thresholds.length === 0) return { inScale: [], offScale: [] };
	const finite = dataValues.filter((v) => Number.isFinite(v));
	if (finite.length === 0) return { inScale: [...thresholds], offScale: [] };
	const dataMin = Math.min(...finite);
	const dataMax = Math.max(...finite);
	const activeSpan = Math.max(
		dataMax - dataMin,
		Math.abs(dataMax) * 0.25,
		Math.abs(dataMin) * 0.25,
		1,
	);

	// Sort nearest to data range first so a breached/close threshold anchors the span.
	const distToData = (v: number) =>
		v > dataMax ? v - dataMax : v < dataMin ? dataMin - v : 0;
	const sorted = [...thresholds].sort(
		(a, b) => distToData(a.value) - distToData(b.value),
	);

	const inScale: TeamBridgeVisualThreshold[] = [];
	const offScale: OffScalePlan["offScale"] = [];
	let curMin = explicitMin ?? dataMin;
	let curMax = explicitMax ?? dataMax;

	for (const th of sorted) {
		const v = th.value;
		if (explicitMax !== undefined && v > explicitMax) {
			offScale.push({ threshold: th, direction: "up" });
			continue;
		}
		if (explicitMin !== undefined && v < explicitMin) {
			offScale.push({ threshold: th, direction: "down" });
			continue;
		}
		if (v > curMax) {
			const span = Math.max(curMax - curMin, activeSpan);
			if (
				explicitMax === undefined &&
				v - curMax > OFF_SCALE_SPAN_MULTIPLIER * span
			) {
				offScale.push({ threshold: th, direction: "up" });
				continue;
			}
			curMax = Math.max(curMax, v);
		} else if (v < curMin) {
			const span = Math.max(curMax - curMin, activeSpan);
			if (
				explicitMin === undefined &&
				curMin - v > OFF_SCALE_SPAN_MULTIPLIER * span
			) {
				offScale.push({ threshold: th, direction: "down" });
				continue;
			}
			curMin = Math.min(curMin, v);
		}
		inScale.push(th);
	}

	return { inScale, offScale };
}

/**
 * Unconditionally safe linear `[lo, hi]` domain helper (Wave 1 M3).
 * Guarantees `lo < hi` across single-bound overrides (`explicitMin > dataMax` or
 * `explicitMax < dataMin`), flat data, and negative ranges without inverting.
 */
export function safeLinearRange(
	rawMin: number,
	rawMax: number,
	explicitMin: number | undefined,
	explicitMax: number | undefined,
	padFraction = 0.1,
): [number, number] {
	if (
		explicitMin !== undefined &&
		explicitMax !== undefined &&
		explicitMin < explicitMax
	) {
		return [explicitMin, explicitMax];
	}
	let lo = explicitMin ?? rawMin;
	let hi = explicitMax ?? rawMax;
	if (lo >= hi) {
		if (explicitMin !== undefined && explicitMax === undefined) {
			hi = lo + Math.max(Math.abs(lo) * 0.2, 1);
		} else if (explicitMax !== undefined && explicitMin === undefined) {
			lo = hi - Math.max(Math.abs(hi) * 0.2, 1);
		} else {
			const delta = lo === 0 ? 1 : Math.abs(lo) * 0.2;
			if (lo === 0) {
				lo = 0;
				hi = 1;
			} else {
				lo -= delta;
				hi += delta;
			}
		}
	} else if (padFraction > 0) {
		const pad = (hi - lo) * padFraction;
		if (explicitMin === undefined) {
			if (lo >= 0 && lo - pad < 0) lo = 0;
			else if (lo < 0) lo -= pad;
		}
		if (explicitMax === undefined) {
			hi += pad;
		}
	}
	if (hi <= lo) {
		hi = lo + 1;
	}
	return [lo, hi];
}

/**
 * Build ticks strictly bounded inside explicit `[min, max]` without outward
 * `"near"` padding (Wave 1 M3). `[0, 100]` uses clean `0/25/50/75/100` percent ticks.
 */
export function buildBoundedTicks(min: number, max: number): Ticks {
	if (min === 0 && max === 100) return PERCENT_TICKS;
	const span = max - min;
	if (!(span > 0)) {
		return { ticks: [min, min + 1], min, max: min + 1, step: 1, decimals: 0 };
	}
	const multipliers = [1, 2, 2.5, 5];
	const targetIntervals = 4;
	const rawStep = span / targetIntervals;
	const exp = Math.floor(Math.log10(rawStep));
	let bestStep = rawStep;
	let bestDecimals = Math.max(0, -exp);
	for (const mult of multipliers) {
		const candidate = Number(`${mult}e${exp}`);
		if (candidate >= rawStep - 1e-12) {
			bestStep = candidate;
			bestDecimals = Math.max(0, -exp + (mult === 2.5 ? 1 : 0));
			break;
		}
	}
	const ticks: number[] = [min];
	const firstIdx = Math.ceil((min + bestStep * 0.25) / bestStep);
	const lastIdx = Math.floor((max - bestStep * 0.25) / bestStep);
	for (let i = firstIdx; i <= lastIdx && ticks.length < 6; i += 1) {
		const val = Number((i * bestStep).toPrecision(12));
		if (val > min && val < max) {
			ticks.push(Object.is(val, -0) ? 0 : val);
		}
	}
	ticks.push(max);
	return { ticks, min, max, step: bestStep, decimals: bestDecimals };
}

/**
 * Plan Y-axis ticks for timeseries charts (Wave 1 M3 + D4):
 *  - Explicit `[min, max]` stays strictly inside `[min, max]` (0..100 uses `PERCENT_TICKS`).
 *  - Single explicit bound never inverts when data lie past that bound.
 *  - Non-negative open data (`min >= 0`, `explicitMin === undefined`) never pad below `0`.
 */
export function planTimeseriesTicks(
	domainSamples: readonly number[],
	plotH: number,
	explicitMin: number | undefined,
	explicitMax: number | undefined,
): Ticks {
	if (
		explicitMin !== undefined &&
		explicitMax !== undefined &&
		explicitMin < explicitMax
	) {
		return buildBoundedTicks(explicitMin, explicitMax);
	}
	const samples = domainSamples.length > 0 ? [...domainSamples] : [0, 1];
	const rawMin = Math.min(...samples);
	const rawMax = Math.max(...samples);

	if (explicitMin !== undefined || explicitMax !== undefined) {
		const [lo, hi] = safeLinearRange(
			rawMin,
			rawMax,
			explicitMin,
			explicitMax,
			0.05,
		);
		return buildBoundedTicks(lo, hi);
	}

	if (rawMin >= 0) {
		const nearZero = rawMin <= (rawMax - rawMin) / 3;
		const candidate = niceTicks(samples, plotH, nearZero ? "always" : "near");
		if (candidate.min < 0) {
			return niceTicks(samples, plotH, "always");
		}
		return candidate;
	}
	return niceTicks(samples, plotH, "near");
}

function heroToneClass(
	breach: "ok" | "warning" | "critical",
	resolved: boolean,
): string {
	if (resolved) return "text-ink";
	if (breach === "critical") return "text-danger";
	if (breach === "warning") return "text-warning";
	return "text-ink";
}

function statToneClass(
	tone: TeamBridgeVisualTone | undefined,
	resolved: boolean,
): string {
	if (resolved) return "text-ink";
	if (tone === "danger") return "text-danger";
	if (tone === "warning") return "text-warning";
	if (tone === "success") return "text-success";
	if (tone === "info") return "text-info";
	return "text-ink";
}

/* ---- Shared visually-hidden data table (no second visible accordion) ---- */

const HiddenDataTable: FC<{
	id: string;
	headers: readonly string[];
	rows: readonly (readonly string[])[];
}> = ({ id, headers, rows }) => (
	<div id={id} hidden>
		<table>
			<thead>
				<tr>
					{headers.map((header, i) => (
						<th key={`${i}:${header}`} scope="col">
							{header}
						</th>
					))}
				</tr>
			</thead>
			<tbody>
				{rows.map((row, rIdx) => (
					<tr key={`${rIdx}:${row[0] ?? ""}`}>
						{row.map((cell, cIdx) =>
							cIdx === 0 ? (
								<th key={`${cIdx}:${cell}`} scope="row">
									{cell}
								</th>
							) : (
								<td key={`${cIdx}:${cell}`}>{cell}</td>
							),
						)}
					</tr>
				))}
			</tbody>
		</table>
	</div>
);

/** 14x6 threshold swatch for top/fallback key rows (dual-encoded with text). */
const ThresholdDashSwatch: FC<{
	level: TeamBridgeVisualThreshold["level"];
	solid?: boolean;
}> = ({ level, solid = false }) => (
	<svg
		aria-hidden="true"
		width="14"
		height="6"
		viewBox="0 0 14 6"
		className="shrink-0"
	>
		<line
			x1="0"
			y1="3"
			x2="14"
			y2="3"
			stroke={THRESHOLD_STROKE[level]}
			strokeWidth={THRESHOLD_WIDTH[level]}
			strokeDasharray={solid ? undefined : THRESHOLD_DASH[level]}
		/>
	</svg>
);

/**
 * Floating bullet-gauge tooltip anchored strictly ABOVE the track so it never
 * obscures the pin or spills downward onto Zone 4/5 (Wave 1 D3). Mirrors
 * naturally in RTL because it mounts outside the `dir="ltr"` SVG wrapper.
 */
const BulletFloatingTooltip: FC<{
	active: boolean;
	x: number;
	bottomOffset: number;
	width: number;
	rows: TooltipRow[];
}> = ({ active, x, bottomOffset, width, rows }) => {
	const ref = useRef<HTMLDivElement>(null);
	const [left, setLeft] = useState<number>();
	const content = JSON.stringify(rows);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `content` invalidates tooltip measurement when readout rows change.
	useIsomorphicLayoutEffect(() => {
		const node = ref.current;
		if (!node || !active) {
			setLeft(undefined);
			return;
		}
		const w = node.offsetWidth;
		const next = Math.max(4, Math.min(x - w / 2, width - w - 4));
		setLeft((prev) => (prev === next ? prev : next));
	}, [active, x, width, content]);
	if (!active) return null;
	return (
		<div
			ref={ref}
			aria-hidden="true"
			data-lo-floating=""
			data-glass-overlay=""
			data-lo-chart-tooltip=""
			data-bullet-tooltip-above=""
			className="pointer-events-none absolute z-10 w-max max-w-64 rounded-sm bg-elevated px-2 py-1 text-ink text-meta shadow-overlay"
			style={{
				left: left ?? 4,
				bottom: bottomOffset,
				visibility: left !== undefined ? "visible" : "hidden",
			}}
		>
			<div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-2">
				{rows.map((row, index) => (
					<div key={`${index}:${row.label ?? ""}`} className="contents">
						<span
							aria-hidden="true"
							className={cn(
								"inline-block size-2 rounded-[2px]",
								row.ink ? cn(row.ink, "bg-current") : "invisible",
							)}
						/>
						<bdi className="min-w-0 truncate text-ink-muted">
							{row.label ?? ""}
						</bdi>
						<bdi
							dir="ltr"
							className="text-end font-semibold text-ink tabular-nums"
						>
							{row.value}
						</bdi>
						{row.note && (
							<span className="col-span-2 col-start-2 text-end text-ink-muted tabular-nums">
								{row.note}
							</span>
						)}
					</div>
				))}
			</div>
		</div>
	);
};

/* ---- Family 1: Timeseries ----------------------------------------------- */

type TimeseriesVisualData = Extract<TeamBridgeVisual, { kind: "timeseries" }>;

const TimeseriesVisual: FC<{
	visual: TimeseriesVisualData;
	isSecondary: boolean;
	resolved: boolean;
	locale?: string;
}> = ({ visual, isSecondary, resolved, locale: localeProp }) => {
	const hookLocale = useI18nLocale();
	const locale = localeProp || hookLocale;
	const numbers = useChartNumbers();
	const announce = useAnnounce();
	const baseId = useId();
	const tableId = `${baseId}-tbl`; // i18n: ignore DOM id
	const gradId = `${baseId}-grad`; // i18n: ignore SVG id
	const clipId = `${baseId}-clip`; // i18n: ignore SVG id

	const [measureRef, measuredWidth, font, fontEpoch] =
		useMeasuredWidth<HTMLDivElement>();
	const xAxisTexts = useMemo(
		() => formatXAxisLabels(visual.timestamps, visual.labels, locale),
		[visual.timestamps, visual.labels, locale],
	);
	const xLen = xAxisTexts.length;
	const marks = useActiveMark({
		categories: xLen,
		series: visual.series.length,
	});
	const active = marks.active;
	const rootRef = useMergedRef(measureRef, marks.rootRef);

	const orderedThresholds = useMemo(
		() => sanitizeOrderedThresholds(visual.thresholds),
		[visual.thresholds],
	);

	// Determine latest observed value for hero readout & breach state.
	const lastObserved = useMemo(() => {
		if (visual.current_value !== undefined) return visual.current_value;
		const primary = visual.series[0];
		if (!primary) return undefined;
		for (let i = primary.values.length - 1; i >= 0; i -= 1) {
			const pt = primary.values[i];
			if (pt !== null) return pt;
		}
		return undefined;
	}, [visual.current_value, visual.series]);

	const breach = evaluateBreach(
		lastObserved,
		orderedThresholds,
		visual.breached_level,
	);
	const marginCaption =
		lastObserved !== undefined && !resolved
			? formatBreachMargin(
					lastObserved,
					orderedThresholds,
					breach,
					visual.unit,
					numbers,
					locale,
				)
			: null;

	const effectiveWidth = measuredWidth > 0 ? measuredWidth : SSR_FALLBACK_WIDTH;
	const isWide = effectiveWidth >= WIDE_BREAKPOINT;

	// biome-ignore lint/correctness/useExhaustiveDependencies: `fontEpoch` invalidates cached canvas measurements on font/scale changes.
	const layout = useMemo(() => {
		const measure = (text: string) => textWidth(text, font);
		const plotH = isSecondary
			? Math.min(136, Math.max(116, Math.round(effectiveWidth * 0.25)))
			: Math.min(176, Math.max(152, Math.round(effectiveWidth * 0.3)));

		const dataValues: number[] = [];
		for (const s of visual.series) {
			for (const pt of s.values) {
				if (pt !== null && Number.isFinite(pt)) dataValues.push(pt);
			}
		}

		const offScalePlan = planThresholdOffScale(
			dataValues,
			orderedThresholds,
			visual.min,
			visual.max,
		);

		const domainSamples = [...dataValues];
		for (const th of offScalePlan.inScale) domainSamples.push(th.value);

		const yTicks = planTimeseriesTicks(
			domainSamples,
			plotH,
			visual.min,
			visual.max,
		);
		const formatTick = numbers.tick(yTicks);
		const yTickLabels = yTicks.ticks.map((v) =>
			withUnit(formatTick(v), displayUnit(visual.unit)),
		);

		const inScaleTags = offScalePlan.inScale.map((th) => ({
			th,
			text: formatThresholdTag(th, visual.unit, numbers, locale),
		}));

		const maxYTickW = Math.max(0, ...yTickLabels.map(measure));
		const left = Math.max(PLOT_MARGIN.minLeft, Math.ceil(maxYTickW) + 8);
		const maxTagW =
			inScaleTags.length > 0
				? Math.max(...inScaleTags.map((item) => measure(item.text)))
				: 0;
		const right =
			isWide && inScaleTags.length > 0
				? Math.min(108, Math.max(44, Math.ceil(maxTagW) + 10))
				: PLOT_MARGIN.right;

		const x0 = left;
		const x1 = Math.max(x0 + 40, effectiveWidth - right);
		const y0 = PLOT_MARGIN.top;
		const y1 = y0 + plotH;
		const svgHeight = y1 + PLOT_MARGIN.bottom;
		const plotW = x1 - x0;
		const yAt = project(yTicks, y0, y1);
		const xAt = (idx: number) =>
			xLen > 1 ? x0 + (idx / (xLen - 1)) * plotW : (x0 + x1) / 2;

		// Piecewise-linear runs per series (nulls cleanly break `<path>`).
		const seriesPaths = visual.series.map((s) => {
			const runs: { x: number; y: number; index: number }[][] = [];
			let currentRun: { x: number; y: number; index: number }[] = [];
			let lastPoint: { x: number; y: number; index: number } | null = null;
			for (let i = 0; i < xLen; i += 1) {
				const v = s.values[i];
				if (v === null || v === undefined || !Number.isFinite(v)) {
					if (currentRun.length > 0) {
						runs.push(currentRun);
						currentRun = [];
					}
					continue;
				}
				const pt = { x: xAt(i), y: yAt(v), index: i };
				currentRun.push(pt);
				lastPoint = pt;
			}
			if (currentRun.length > 0) runs.push(currentRun);
			return { runs, lastPoint };
		});

		// Threshold line placement + Wide right-gutter relaxation / Narrow in-plot de-collision.
		const rawPlaced = inScaleTags
			.map(({ th, text }) => ({
				th,
				text,
				rawY: Math.max(y0, Math.min(y1, yAt(th.value))),
				width: Math.ceil(measure(text)) + 8,
			}))
			.sort((a, b) => a.rawY - b.rawY);

		let promoteThresholdsToKeyRow = false;
		const wideTags: {
			th: TeamBridgeVisualThreshold;
			text: string;
			rawY: number;
			y: number;
		}[] = [];
		const narrowPills: {
			th: TeamBridgeVisualThreshold;
			text: string;
			x: number;
			y: number;
			width: number;
			side: "left" | "right";
		}[] = [];

		if (isWide) {
			const relaxed = relaxLabels(
				rawPlaced.map((item) => item.rawY),
				16,
				y0 + 6,
				y1 - 6,
			);
			for (let i = 0; i < rawPlaced.length; i += 1) {
				wideTags.push({
					th: rawPlaced[i].th,
					text: rawPlaced[i].text,
					rawY: rawPlaced[i].rawY,
					y: relaxed[i],
				});
			}
		} else if (rawPlaced.length > 0) {
			// Narrow: Crit right; Warn flips left if within 18px vertically; promote to
			// top flex-wrap Threshold Key Row if tags would collide horizontally.
			const critEntry = rawPlaced.find((item) => item.th.level === "critical");
			for (const item of rawPlaced) {
				const closeToCrit =
					critEntry !== undefined &&
					item !== critEntry &&
					Math.abs(item.rawY - critEntry.rawY) < 18;
				const side: "left" | "right" = closeToCrit ? "left" : "right";
				const x = side === "left" ? x0 + 4 : x1 - item.width - 4;
				const clampedY = Math.max(y0 + 2, Math.min(y1 - 16, item.rawY - 7));
				narrowPills.push({
					th: item.th,
					text: item.text,
					x,
					y: clampedY,
					width: item.width,
					side,
				});
			}
			// Check pairwise overlap (both vertical and horizontal) on narrow plots.
			for (let i = 0; i < narrowPills.length; i += 1) {
				for (let j = i + 1; j < narrowPills.length; j += 1) {
					const a = narrowPills[i];
					const b = narrowPills[j];
					const vOverlap = Math.abs(a.y - b.y) < 16;
					const hOverlap = a.x < b.x + b.width + 6 && b.x < a.x + a.width + 6;
					if (vOverlap && hOverlap) {
						promoteThresholdsToKeyRow = true;
					}
				}
			}
			if (narrowPills.some((pill) => pill.x < x0 || pill.x + pill.width > x1)) {
				promoteThresholdsToKeyRow = true;
			}
		}

		// Critical breach zone wash (danger-wash only, never yellow wash; omitted when resolved).
		const critThreshold = offScalePlan.inScale.find(
			(th) => th.level === "critical",
		);
		let breachWash: { y: number; height: number } | null = null;
		if (critThreshold && !resolved) {
			const cy = Math.max(y0, Math.min(y1, yAt(critThreshold.value)));
			const op = critThreshold.operator ?? ">";
			if (op === "<" || op === "<=") {
				if (y1 - cy > 1) breachWash = { y: cy, height: y1 - cy };
			} else if (cy - y0 > 1) {
				breachWash = { y: y0, height: cy - y0 };
			}
		}

		const plannedXLabels = planXLabels({
			texts: xAxisTexts,
			xs: xAxisTexts.map((_, i) => xAt(i)),
			anchors: xAxisTexts.map((_, i) =>
				xLen > 1
					? i === 0
						? "start"
						: i === xLen - 1
							? "end"
							: "middle"
					: "middle",
			),
			bounds: [0, effectiveWidth],
			measure,
		});
		// Drop the penultimate tick if it crowds the end-anchored final tick (D12).
		const xLabels =
			plannedXLabels.length >= 3 &&
			plannedXLabels[plannedXLabels.length - 1].left -
				plannedXLabels[plannedXLabels.length - 2].right <
				14
				? [
						...plannedXLabels.slice(0, -2),
						plannedXLabels[plannedXLabels.length - 1],
					]
				: plannedXLabels;

		return {
			svgHeight,
			x0,
			x1,
			y0,
			y1,
			plotW,
			plotH,
			yTicks,
			yTickLabels,
			yAt,
			xAt,
			seriesPaths,
			offScale: offScalePlan.offScale,
			inScale: offScalePlan.inScale,
			wideTags,
			narrowPills: promoteThresholdsToKeyRow ? [] : narrowPills,
			promoteThresholdsToKeyRow,
			breachWash,
			xLabels,
		};
	}, [
		effectiveWidth,
		font,
		fontEpoch,
		isSecondary,
		isWide,
		locale,
		numbers,
		orderedThresholds,
		resolved,
		visual.max,
		visual.min,
		visual.series,
		visual.unit,
		xAxisTexts,
		xLen,
	]);

	const locate = (event: ReactPointerEvent<Element>) => {
		const box = event.currentTarget.getBoundingClientRect();
		const px = event.clientX - box.left;
		const py = event.clientY - box.top;
		if (px < layout.x0 - 8 || px > layout.x1 + 8) return null;
		const category =
			xLen > 1
				? Math.max(
						0,
						Math.min(
							xLen - 1,
							Math.round(((px - layout.x0) / layout.plotW) * (xLen - 1)),
						),
					)
				: 0;
		let bestSeries = 0;
		let bestDist = Number.POSITIVE_INFINITY;
		visual.series.forEach((s, idx) => {
			const val = s.values[category];
			if (val === null || val === undefined) return;
			const d = Math.abs(layout.yAt(val) - py);
			if (d < bestDist) {
				bestDist = d;
				bestSeries = idx;
			}
		});
		return { category, series: bestSeries };
	};

	const readout = useMemo(() => {
		if (!active) return null;
		const { category } = active;
		const rows: TooltipRow[] = [];
		const ys: number[] = [];
		visual.series.forEach((s, idx) => {
			const v = s.values[category];
			if (v === null || v === undefined) return;
			ys.push(layout.yAt(v));
			const ptBreach = evaluateBreach(v, orderedThresholds, undefined);
			const note =
				!resolved && ptBreach !== "ok"
					? (formatBreachMargin(
							v,
							orderedThresholds,
							ptBreach,
							visual.unit,
							numbers,
							locale,
						) ?? undefined)
					: undefined;
			rows.push({
				ink: SLOT_INK[idx % SLOT_INK.length],
				label: visual.series.length > 1 ? s.label : undefined,
				value: formatVisualValue(v, visual.unit, numbers, locale),
				note,
			});
		});
		if (rows.length === 0) return null;
		const anchor: TooltipAnchor = {
			x: layout.xAt(category),
			y: Math.min(...ys),
			below: Math.max(...ys),
		};
		const focusSeries = Math.min(active.series, visual.series.length - 1);
		const focusVal = visual.series[focusSeries]?.values[category];
		const live = announce(
			[
				xAxisTexts[category],
				visual.series.length > 1
					? visual.series[focusSeries]?.label
					: undefined,
				focusVal !== null && focusVal !== undefined
					? formatVisualValue(focusVal, visual.unit, numbers, locale)
					: undefined,
			],
			category,
			xLen,
		);
		return { heading: xAxisTexts[category], rows, anchor, live };
	}, [
		active,
		announce,
		layout,
		locale,
		numbers,
		orderedThresholds,
		resolved,
		visual.series,
		visual.unit,
		xAxisTexts,
		xLen,
	]);

	const figureLabel =
		lastObserved !== undefined
			? t("ui.teamBridge.alerts.visual.figure_timeseries", {
					title: visual.title,
					points: xLen,
					latest: formatVisualValue(lastObserved, visual.unit, numbers, locale),
				})
			: t("ui.teamBridge.alerts.visual.figure_timeseries_summary", {
					title: visual.title,
					points: xLen,
				});

	// biome-ignore lint/correctness/useExhaustiveDependencies: `locale` triggers re-translation of column headers on locale switch.
	const tableHeaders = useMemo(
		() => [
			t("ui.teamBridge.alerts.visual.time_column"),
			...visual.series.map(
				(s) => s.label || t("ui.teamBridge.alerts.visual.value_column"),
			),
		],
		[visual.series, locale],
	);
	const tableRows = useMemo(
		() =>
			xAxisTexts.map((label, idx) => [
				label,
				...visual.series.map((s) => {
					const pt = s.values[idx];
					return pt === null || pt === undefined
						? "\u2014"
						: formatVisualValue(pt, visual.unit, numbers, locale);
				}),
			]),
		[xAxisTexts, visual.series, visual.unit, numbers, locale],
	);

	const showKeyRow =
		visual.series.length > 1 ||
		layout.offScale.length > 0 ||
		layout.promoteThresholdsToKeyRow;
	const singleAreaFill = visual.series.length === 1 && !visual.sparse;

	return (
		<figure
			aria-label={figureLabel}
			data-visual-kind="timeseries"
			data-visual-secondary={isSecondary ? "" : undefined}
			className="flex min-w-0 flex-col gap-1.5"
		>
			{/* Header row: mirrors naturally in RTL; never combine ms-auto + dir=ltr */}
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
				<div className="flex min-w-[10rem] flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
					<span className="min-w-0 break-words font-medium text-body-sm text-ink">
						{visual.title}
					</span>
					{visual.subtitle && (
						<bdi
							dir={visual.subtitle.startsWith("/") ? "ltr" : "auto"}
							className="min-w-0 break-words text-ink-muted text-meta"
						>
							{visual.subtitle}
						</bdi>
					)}
					{visual.window && (
						<span className="shrink-0 text-ink-dim text-meta tabular-nums">
							{t("ui.teamBridge.alerts.visual.window_caption", {
								window: visual.window,
							})}
						</span>
					)}
				</div>
				{lastObserved !== undefined && (
					<div className="ms-auto flex min-w-0 max-w-full flex-wrap items-baseline justify-end gap-x-1.5 gap-y-0.5">
						<span
							data-visual-hero-value=""
							dir="ltr"
							className={cn(
								"font-semibold text-body-sm tabular-nums",
								heroToneClass(breach, resolved),
							)}
						>
							{formatVisualValue(lastObserved, visual.unit, numbers, locale)}
						</span>
						{resolved ? (
							<span className="text-ink-muted text-meta-sm">
								{t("ui.teamBridge.alerts.visual.breach_status", {
									level: "resolved",
								})}
							</span>
						) : marginCaption ? (
							<span className="text-ink-muted text-meta-sm tabular-nums">
								{marginCaption}
							</span>
						) : breach !== "ok" ? (
							<span className="text-ink-muted text-meta-sm">
								{t("ui.teamBridge.alerts.visual.breach_status", {
									level: breach,
								})}
							</span>
						) : null}
					</div>
				)}
			</div>

			{/* Top flex-wrap key row: multi-series legend, off-scale notes, or promoted narrow tags */}
			{showKeyRow && (
				<div
					data-visual-key-row=""
					className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-ink-muted text-meta-sm"
				>
					{visual.series.length > 1 &&
						visual.series.map((s, idx) => (
							<span
								key={`${idx}:${s.label}`}
								className="inline-flex min-w-0 items-center gap-1.5"
							>
								<span
									aria-hidden="true"
									className={cn(
										"inline-block size-2 shrink-0 rounded-[2px] bg-current",
										SLOT_INK[idx % SLOT_INK.length],
									)}
								/>
								<span className="truncate">{s.label}</span>
							</span>
						))}
					{layout.promoteThresholdsToKeyRow &&
						layout.inScale.map((th, idx) => (
							<span
								key={`in-${idx}:${th.level}:${th.value}`}
								className={cn(
									"inline-flex min-w-0 max-w-full items-center gap-1 tabular-nums",
									THRESHOLD_TEXT_CLASS[th.level],
								)}
							>
								<ThresholdDashSwatch level={th.level} />
								<span>
									{formatThresholdTag(th, visual.unit, numbers, locale)}
								</span>
							</span>
						))}
					{layout.offScale.map(({ threshold, direction }, idx) => (
						<span
							key={`off-${idx}:${threshold.level}:${threshold.value}`}
							data-visual-off-scale={threshold.level}
							className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-xs bg-sunken px-1.5 py-0.5 text-ink-muted tabular-nums"
						>
							<ThresholdDashSwatch level={threshold.level} />
							<span>
								{t("ui.teamBridge.alerts.visual.threshold_off_scale", {
									direction,
									label: formatThresholdTag(
										threshold,
										visual.unit,
										numbers,
										locale,
									),
								})}
							</span>
						</span>
					))}
				</div>
			)}

			{/* Interactive focus root mirrors tooltip in RTL; only inner SVG wrapper is pinned LTR */}
			<div
				ref={rootRef}
				// biome-ignore lint/a11y/useSemanticElements: interactive keyboard-navigable chart region.
				role="group"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-operable chart (arrows/Home/End/Escape).
				tabIndex={0}
				aria-roledescription={t("ui.chat.inline_chart.role")}
				aria-label={figureLabel}
				aria-describedby={tableId}
				className="relative min-w-0 rounded-xs outline-offset-2"
				{...marks.rootProps}
			>
				<div dir="ltr" style={{ direction: "ltr" }}>
					<svg
						aria-hidden="true"
						direction="ltr"
						width={measuredWidth > 0 ? measuredWidth : undefined}
						height={layout.svgHeight}
						viewBox={`0 0 ${effectiveWidth} ${layout.svgHeight}`}
						className="block w-full select-none overflow-visible text-meta-sm"
						{...marks.pointerHandlers(locate, { scrub: true })}
					>
						<defs>
							<clipPath id={clipId}>
								<rect
									x={layout.x0}
									y={layout.y0}
									width={layout.plotW}
									height={layout.plotH}
								/>
							</clipPath>
							{singleAreaFill && (
								<linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
									<stop
										offset="0%"
										stopColor="var(--color-chart-1)"
										stopOpacity={0.16}
									/>
									<stop
										offset="100%"
										stopColor="var(--color-chart-1)"
										stopOpacity={0}
									/>
								</linearGradient>
							)}
						</defs>

						{/* Critical breach zone wash (clipped to plot, firing only, never yellow) */}
						{layout.breachWash && (
							<rect
								data-visual-breach-wash=""
								x={layout.x0}
								y={layout.breachWash.y}
								width={layout.plotW}
								height={layout.breachWash.height}
								fill="var(--color-danger-wash)"
								fillOpacity={0.65}
								clipPath={`url(#${clipId})`} // i18n: ignore SVG url ref
							/>
						)}

						{/* Y gridlines & tick labels */}
						{layout.yTicks.ticks.map((tick, idx) => {
							const y = snap(layout.yAt(tick));
							return (
								<g key={`${idx}:${tick}`}>
									<line
										x1={layout.x0}
										x2={layout.x1}
										y1={y}
										y2={y}
										stroke="var(--color-hairline)"
										strokeWidth={1}
									/>
									<text
										x={layout.x0 - 6}
										y={y}
										textAnchor="end"
										dominantBaseline="central"
										fill="var(--color-ink-dim)"
										className="tabular-nums"
									>
										{layout.yTickLabels[idx]}
									</text>
								</g>
							);
						})}

						{/* Dashed threshold reference lines */}
						{layout.inScale.map((th, idx) => {
							const y = snap(
								Math.max(layout.y0, Math.min(layout.y1, layout.yAt(th.value))),
							);
							return (
								<line
									key={`th-${idx}:${th.level}:${th.value}`}
									data-visual-threshold-line={th.level}
									x1={layout.x0}
									x2={layout.x1}
									y1={y}
									y2={y}
									stroke={THRESHOLD_STROKE[th.level]}
									strokeWidth={THRESHOLD_WIDTH[th.level]}
									strokeDasharray={THRESHOLD_DASH[th.level]}
								/>
							);
						})}

						{/* Series lines, optional single-series non-sparse gradient area, sparse dots & static terminal beacon */}
						{visual.series.map((s, sIdx) => {
							const entry = layout.seriesPaths[sIdx];
							const inkClass = SLOT_INK[sIdx % SLOT_INK.length];
							const dimmed =
								active !== null &&
								visual.series.length > 1 &&
								active.series !== sIdx;
							return (
								<g
									key={`${sIdx}:${s.label}`}
									className={cn(inkClass, DIM_TRANSITION)}
									style={{ opacity: dimmed ? DIM : 1 }}
								>
									{entry.runs.map((run) => {
										if (run.length === 0) return null;
										const lineD = svgPath(
											...run.map((pt, pIdx) => [
												pIdx === 0 ? "M" : "L",
												pt.x,
												pt.y,
											]),
										);
										const areaD =
											singleAreaFill && run.length >= 2
												? svgPath(
														...run.map((pt, pIdx) => [
															pIdx === 0 ? "M" : "L",
															pt.x,
															pt.y,
														]),
														["L", run[run.length - 1].x, layout.y1],
														["L", run[0].x, layout.y1, "Z"],
													)
												: null;
										return (
											<g key={`run-${run[0].index}`}>
												{areaD && (
													<path
														d={areaD}
														fill={`url(#${gradId})`} // i18n: ignore SVG url ref
														clipPath={`url(#${clipId})`} // i18n: ignore SVG url ref
													/>
												)}
												{run.length >= 2 && (
													<path
														data-visual-series-path=""
														d={lineD}
														fill="none"
														stroke="currentColor"
														strokeWidth={2}
														strokeLinecap="round"
														strokeLinejoin="round"
													/>
												)}
												{(visual.sparse || run.length === 1) &&
													run.map((pt) => (
														<circle
															key={`pt-${pt.index}`}
															cx={pt.x}
															cy={pt.y}
															r={3.5}
															fill="currentColor"
															stroke="var(--color-surface)"
															strokeWidth={1.5}
														/>
													))}
											</g>
										);
									})}
									{/* Static terminal beacon (zero pulsing animation) */}
									{entry.lastPoint && (
										<g data-visual-terminal-beacon="">
											<circle
												cx={entry.lastPoint.x}
												cy={entry.lastPoint.y}
												r={6}
												fill="currentColor"
												fillOpacity={0.22}
											/>
											<circle
												cx={entry.lastPoint.x}
												cy={entry.lastPoint.y}
												r={3.5}
												fill="currentColor"
												stroke="var(--color-surface)"
												strokeWidth={1.5}
											/>
										</g>
									)}
								</g>
							);
						})}

						{/* Active hover / keyboard crosshair & point highlight */}
						{active && (
							<g data-visual-crosshair="">
								<line
									x1={snap(layout.xAt(active.category))}
									x2={snap(layout.xAt(active.category))}
									y1={layout.y0}
									y2={layout.y1}
									stroke="var(--color-control)"
									strokeWidth={1}
									strokeDasharray="2 2"
								/>
								{visual.series.map((s, sIdx) => {
									const v = s.values[active.category];
									if (v === null || v === undefined) return null;
									return (
										<circle
											key={`act-${s.label}-${sIdx}`}
											cx={layout.xAt(active.category)}
											cy={layout.yAt(v)}
											r={4.5}
											className={SLOT_INK[sIdx % SLOT_INK.length]}
											fill="currentColor"
											stroke="var(--color-surface)"
											strokeWidth={1.5}
										/>
									);
								})}
							</g>
						)}

						{/* Wide right-gutter relaxed threshold tags + leader ticks */}
						{layout.wideTags.map((tag, idx) => (
							<g key={`wtag-${idx}:${tag.th.level}`}>
								{Math.abs(tag.y - tag.rawY) > 4 && (
									<line
										x1={layout.x1 + 1}
										y1={tag.rawY}
										x2={layout.x1 + 5}
										y2={tag.y}
										stroke={THRESHOLD_STROKE[tag.th.level]}
										strokeWidth={1}
									/>
								)}
								<text
									x={layout.x1 + 6}
									y={tag.y}
									dominantBaseline="central"
									fill={THRESHOLD_STROKE[tag.th.level]}
									className="font-medium tabular-nums"
								>
									{tag.text}
								</text>
							</g>
						))}

						{/* Narrow surface-backed in-plot threshold pills */}
						{layout.narrowPills.map((pill, idx) => (
							<g key={`npill-${idx}:${pill.th.level}`}>
								<rect
									x={pill.x}
									y={pill.y}
									width={pill.width}
									height={14}
									rx={3}
									fill="var(--color-surface)"
									stroke="var(--color-hairline)"
									strokeWidth={0.75}
								/>
								<text
									x={pill.x + 4}
									y={pill.y + 7}
									dominantBaseline="central"
									fill={THRESHOLD_STROKE[pill.th.level]}
									className="font-medium tabular-nums"
								>
									{pill.text}
								</text>
							</g>
						))}

						{/* X axis labels */}
						{layout.xLabels.map((lbl) => (
							<text
								key={`x-${lbl.index}`}
								x={lbl.x}
								y={layout.y1 + 14}
								textAnchor={lbl.anchor}
								fill="var(--color-ink-dim)"
								className="tabular-nums"
							>
								{lbl.text}
							</text>
						))}
					</svg>
				</div>

				<ChartTooltip
					anchor={readout?.anchor ?? null}
					width={effectiveWidth}
					bottom={layout.y1}
					heading={readout?.heading}
					rows={readout?.rows ?? []}
				/>
			</div>

			<LiveRegion text={readout?.live ?? ""} />
			<HiddenDataTable id={tableId} headers={tableHeaders} rows={tableRows} />
		</figure>
	);
};

/* ---- Family 2A: Threshold Bullet Gauge (Case B1: current_value present) - */

type ThresholdVisualData = Extract<TeamBridgeVisual, { kind: "threshold" }>;

const ThresholdBulletVisual: FC<{
	visual: ThresholdVisualData;
	currentValue: number;
	resolved: boolean;
	locale?: string;
}> = ({ visual, currentValue, resolved, locale: localeProp }) => {
	const hookLocale = useI18nLocale();
	const locale = localeProp || hookLocale;
	const numbers = useChartNumbers();
	const baseId = useId();
	const tableId = `${baseId}-tbl`; // i18n: ignore DOM id
	const clipId = `${baseId}-clip`; // i18n: ignore SVG id

	const [measureRef, measuredWidth, font, fontEpoch] =
		useMeasuredWidth<HTMLDivElement>();
	const marks = useActiveMark({ categories: 1, series: 1 });
	const active = marks.active;
	const rootRef = useMergedRef(measureRef, marks.rootRef);

	const orderedThresholds = useMemo(
		() => sanitizeOrderedThresholds(visual.thresholds),
		[visual.thresholds],
	);
	const breach = evaluateBreach(
		currentValue,
		orderedThresholds,
		visual.breached_level,
	);
	const marginCaption = !resolved
		? formatBreachMargin(
				currentValue,
				orderedThresholds,
				breach,
				visual.unit,
				numbers,
				locale,
			)
		: null;

	const effectiveWidth = measuredWidth > 0 ? measuredWidth : SSR_FALLBACK_WIDTH;

	// biome-ignore lint/correctness/useExhaustiveDependencies: `fontEpoch` invalidates canvas measurement cache.
	const layout = useMemo(() => {
		const measure = (text: string) => textWidth(text, font);
		const baseData =
			visual.min !== undefined
				? [visual.min, currentValue]
				: currentValue >= 0
					? [0, currentValue]
					: [currentValue];
		const offScalePlan = planThresholdOffScale(
			baseData,
			orderedThresholds,
			visual.min,
			visual.max,
		);

		const values = [...baseData, ...offScalePlan.inScale.map((th) => th.value)];
		const [min, max] = safeLinearRange(
			Math.min(...values),
			Math.max(...values),
			visual.min,
			visual.max,
			0.1,
		);

		const padX = 4;
		const trackX = padX;
		const trackW = Math.max(40, effectiveWidth - padX * 2);
		const trackY = 10;
		const trackH = 12;
		const span = max - min || 1;
		const xAt = (v: number) =>
			trackX + Math.max(0, Math.min(1, (v - min) / span)) * trackW;

		const curX = xAt(currentValue);
		const zeroX = xAt(Math.max(min, Math.min(max, 0)));
		const barLeft = Math.min(zeroX, curX);
		const barWidth = Math.max(2, Math.abs(curX - zeroX));

		// Clipped warning/danger bands inside track (firing only).
		const warnTh = offScalePlan.inScale.find((th) => th.level === "warning");
		const critTh = offScalePlan.inScale.find((th) => th.level === "critical");
		const bands: { x: number; width: number; fill: string }[] = [];
		if (!resolved) {
			if (critTh) {
				const cx = xAt(critTh.value);
				const op = critTh.operator ?? ">";
				if (op === "<" || op === "<=") {
					if (cx > trackX) {
						bands.push({
							x: trackX,
							width: cx - trackX,
							fill: "var(--color-danger-wash)",
						});
					}
					if (warnTh) {
						const wx = xAt(warnTh.value);
						if (wx > cx) {
							bands.push({
								x: cx,
								width: wx - cx,
								fill: "var(--color-warning-wash)",
							});
						}
					}
				} else {
					if (trackX + trackW - cx > 0) {
						bands.push({
							x: cx,
							width: trackX + trackW - cx,
							fill: "var(--color-danger-wash)",
						});
					}
					if (warnTh) {
						const wx = xAt(warnTh.value);
						if (cx > wx) {
							bands.push({
								x: wx,
								width: cx - wx,
								fill: "var(--color-warning-wash)",
							});
						}
					}
				}
			} else if (warnTh) {
				const wx = xAt(warnTh.value);
				const op = warnTh.operator ?? ">";
				if (op === "<" || op === "<=") {
					if (wx > trackX) {
						bands.push({
							x: trackX,
							width: wx - trackX,
							fill: "var(--color-warning-wash)",
						});
					}
				} else if (trackX + trackW - wx > 0) {
					bands.push({
						x: wx,
						width: trackX + trackW - wx,
						fill: "var(--color-warning-wash)",
					});
				}
			}
		}

		// Under-track threshold labels with collision fallback to flex-wrap key row.
		const rawLabels = offScalePlan.inScale
			.map((th) => {
				const text = formatThresholdTag(th, visual.unit, numbers, locale);
				const w = measure(text);
				const cx = xAt(th.value);
				const left = Math.max(
					trackX,
					Math.min(cx - w / 2, trackX + trackW - w),
				);
				return { th, text, left, right: left + w, cx };
			})
			.sort((a, b) => a.cx - b.cx);

		let labelsCollide = false;
		for (let i = 1; i < rawLabels.length; i += 1) {
			if (rawLabels[i].left < rawLabels[i - 1].right + 8) {
				labelsCollide = true;
				break;
			}
		}

		const svgHeight = labelsCollide
			? trackY + trackH + 8
			: trackY + trackH + 22;

		return {
			trackX,
			trackY,
			trackW,
			trackH,
			curX,
			barLeft,
			barWidth,
			bands,
			inScale: offScalePlan.inScale,
			offScale: offScalePlan.offScale,
			underLabels: labelsCollide ? [] : rawLabels,
			fallbackKeyRow: labelsCollide,
			svgHeight,
			xAt,
		};
	}, [
		currentValue,
		effectiveWidth,
		font,
		fontEpoch,
		locale,
		numbers,
		orderedThresholds,
		resolved,
		visual.max,
		visual.min,
		visual.unit,
	]);

	const barFill = resolved
		? "var(--color-chart-1)"
		: breach === "critical"
			? "var(--color-danger)"
			: breach === "warning"
				? "var(--color-warning)"
				: "var(--color-chart-1)";

	const thresholdSummaryList = orderedThresholds
		.map((th) => formatThresholdTag(th, visual.unit, numbers, locale))
		.join(", ");
	const figureLabel = t("ui.teamBridge.alerts.visual.figure_threshold_gauge", {
		title: visual.title,
		current: formatVisualValue(currentValue, visual.unit, numbers, locale),
		thresholds: thresholdSummaryList,
	});

	const tooltipRows: TooltipRow[] = useMemo(() => {
		const rows: TooltipRow[] = [
			{
				ink: resolved
					? SLOT_INK[0]
					: breach === "critical"
						? "text-danger"
						: breach === "warning"
							? "text-warning"
							: SLOT_INK[0],
				label: t("ui.teamBridge.alerts.visual.current_label"),
				value: formatVisualValue(currentValue, visual.unit, numbers, locale),
				note: marginCaption ?? undefined,
			},
		];
		for (const th of orderedThresholds) {
			rows.push({
				ink: THRESHOLD_TEXT_CLASS[th.level],
				label: t("ui.teamBridge.alerts.visual.threshold_short", {
					level: th.level,
				}),
				value: `${th.operator ?? ">"} ${formatVisualValue(th.value, visual.unit, numbers, locale)}`,
			});
		}
		return rows;
	}, [
		breach,
		currentValue,
		locale,
		marginCaption,
		numbers,
		orderedThresholds,
		resolved,
		visual.unit,
	]);

	const tableHeaders = [
		t("ui.teamBridge.alerts.visual.item_column"),
		t("ui.teamBridge.alerts.visual.value_column"),
	];
	const tableRows = [
		[
			t("ui.teamBridge.alerts.visual.current_label"),
			formatVisualValue(currentValue, visual.unit, numbers, locale),
		],
		...orderedThresholds.map((th) => [
			t("ui.teamBridge.alerts.visual.threshold_short", { level: th.level }),
			`${th.operator ?? ">"} ${formatVisualValue(th.value, visual.unit, numbers, locale)}`,
		]),
	];

	const showMetricSub =
		Boolean(visual.metric) &&
		visual.metric?.toLowerCase() !== visual.title.toLowerCase();

	if (orderedThresholds.length === 0) return null;

	return (
		<figure
			aria-label={figureLabel}
			data-visual-kind="threshold"
			data-threshold-mode="gauge"
			className="flex min-w-0 flex-col gap-1.5"
		>
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
				<div className="flex min-w-[10rem] flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
					<span className="min-w-0 break-words font-medium text-body-sm text-ink">
						{visual.title}
					</span>
					{showMetricSub && (
						<span className="min-w-0 truncate font-mono text-ink-dim text-meta-sm">
							<span dir="ltr">{visual.metric}</span>
						</span>
					)}
					{visual.window && (
						<span className="shrink-0 text-ink-dim text-meta tabular-nums">
							{t("ui.teamBridge.alerts.visual.window_caption", {
								window: visual.window,
							})}
						</span>
					)}
				</div>
				<div className="ms-auto flex min-w-0 max-w-full flex-wrap items-baseline justify-end gap-x-1.5 gap-y-0.5">
					<span
						data-visual-hero-value=""
						dir="ltr"
						className={cn(
							"font-semibold text-body-sm tabular-nums",
							heroToneClass(breach, resolved),
						)}
					>
						{formatVisualValue(currentValue, visual.unit, numbers, locale)}
					</span>
					{resolved ? (
						<span className="text-ink-muted text-meta-sm">
							{t("ui.teamBridge.alerts.visual.breach_status", {
								level: "resolved",
							})}
						</span>
					) : marginCaption ? (
						<span className="text-ink-muted text-meta-sm tabular-nums">
							{marginCaption}
						</span>
					) : (
						<span className="text-ink-muted text-meta-sm">
							{t("ui.teamBridge.alerts.visual.breach_status", {
								level: breach,
							})}
						</span>
					)}
				</div>
			</div>

			{/* Off-scale notes above track */}
			{layout.offScale.length > 0 && (
				<div
					data-visual-key-row=""
					className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-ink-muted text-meta-sm"
				>
					{layout.offScale.map(({ threshold, direction }, idx) => (
						<span
							key={`off-${idx}:${threshold.level}`}
							data-visual-off-scale={threshold.level}
							className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-xs bg-sunken px-1.5 py-0.5 text-ink-muted tabular-nums"
						>
							<ThresholdDashSwatch
								level={threshold.level}
								solid={threshold.level === "critical"}
							/>
							<span>
								{t("ui.teamBridge.alerts.visual.threshold_off_scale", {
									direction,
									label: formatThresholdTag(
										threshold,
										visual.unit,
										numbers,
										locale,
									),
								})}
							</span>
						</span>
					))}
				</div>
			)}

			<div
				ref={rootRef}
				// biome-ignore lint/a11y/useSemanticElements: keyboard-focusable gauge widget.
				role="group"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-focusable gauge readout.
				tabIndex={0}
				aria-label={figureLabel}
				aria-describedby={tableId}
				className="relative min-w-0 rounded-xs outline-offset-2"
				{...marks.rootProps}
			>
				<div dir="ltr" style={{ direction: "ltr" }}>
					<svg
						aria-hidden="true"
						direction="ltr"
						width={measuredWidth > 0 ? measuredWidth : undefined}
						height={layout.svgHeight}
						viewBox={`0 0 ${effectiveWidth} ${layout.svgHeight}`}
						className="block w-full select-none overflow-visible text-meta-sm"
						{...marks.pointerHandlers(() => ({ category: 0, series: 0 }))}
					>
						<defs>
							<clipPath id={clipId}>
								<rect
									x={layout.trackX}
									y={layout.trackY}
									width={layout.trackW}
									height={layout.trackH}
									rx={3}
								/>
							</clipPath>
						</defs>

						{/* Track background fill */}
						<rect
							x={layout.trackX}
							y={layout.trackY}
							width={layout.trackW}
							height={layout.trackH}
							rx={3}
							fill="var(--color-sunken)"
						/>

						{/* Clipped semantic breach wash zones */}
						<g clipPath={`url(#${clipId})`}>
							{layout.bands.map((band) => (
								<rect
									key={`band-${band.fill}-${band.x}`}
									x={band.x}
									y={layout.trackY}
									width={band.width}
									height={layout.trackH}
									fill={band.fill}
								/>
							))}
						</g>

						{/* Mandatory 1px border-control outline painted ABOVE washes so the
						    WCAG 1.4.11 3:1 edge is never thinned by semantic breach washes. */}
						<rect
							data-bullet-track=""
							x={layout.trackX}
							y={layout.trackY}
							width={layout.trackW}
							height={layout.trackH}
							rx={3}
							fill="none"
							stroke={BULLET_TRACK_STROKE}
							strokeWidth={1}
						/>

						{/* 6px inner value bar */}
						<rect
							data-bullet-value-bar=""
							x={layout.barLeft}
							y={layout.trackY + 3}
							width={layout.barWidth}
							height={6}
							rx={2}
							fill={barFill}
						/>

						{/* Threshold ticks: subtle surface halo + dashed warning / solid critical + 4px inverted triangle */}
						{layout.inScale.map((th, idx) => {
							const tx = snap(layout.xAt(th.value));
							const isCrit = th.level === "critical";
							return (
								<g
									key={`tick-${idx}:${th.level}`}
									data-bullet-threshold={th.level}
								>
									<line
										data-bullet-threshold-halo={th.level}
										x1={tx}
										x2={tx}
										y1={layout.trackY - 1}
										y2={layout.trackY + layout.trackH + 1}
										stroke="var(--color-surface)"
										strokeWidth={THRESHOLD_WIDTH[th.level] + 2}
										strokeOpacity={0.85}
									/>
									<line
										x1={tx}
										x2={tx}
										y1={layout.trackY - 1}
										y2={layout.trackY + layout.trackH + 1}
										stroke={THRESHOLD_STROKE[th.level]}
										strokeWidth={THRESHOLD_WIDTH[th.level]}
										strokeDasharray={isCrit ? undefined : "3 2"}
									/>
									{isCrit && (
										<path
											d={svgPath(
												["M", tx - 3, layout.trackY - 6],
												["L", tx + 3, layout.trackY - 6],
												["L", tx, layout.trackY - 2, "Z"],
											)}
											fill="var(--color-danger)"
										/>
									)}
								</g>
							);
						})}

						{/* 3x18px vertical pin with surface knockout ring */}
						<rect
							data-bullet-pin=""
							x={layout.curX - 1.5}
							y={layout.trackY - 3}
							width={3}
							height={18}
							rx={1}
							fill={barFill}
							stroke="var(--color-surface)"
							strokeWidth={1.5}
							paintOrder="stroke"
						/>

						{/* Under-track non-colliding labels */}
						{layout.underLabels.map((lbl, idx) => (
							<text
								key={`ul-${idx}:${lbl.th.level}`}
								x={lbl.left}
								y={layout.trackY + layout.trackH + 14}
								fill={THRESHOLD_STROKE[lbl.th.level]}
								className="font-medium tabular-nums"
							>
								{lbl.text}
							</text>
						))}
					</svg>
				</div>

				<BulletFloatingTooltip
					active={Boolean(active)}
					x={layout.curX}
					bottomOffset={layout.svgHeight - layout.trackY + 10}
					width={effectiveWidth}
					rows={tooltipRows}
				/>
			</div>

			{/* Flex-wrap fallback key row when under-track labels would collide */}
			{layout.fallbackKeyRow && (
				<div
					data-visual-key-row=""
					className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-meta-sm"
				>
					{layout.inScale.map((th, idx) => (
						<span
							key={`fk-${idx}:${th.level}`}
							className={cn(
								"inline-flex min-w-0 max-w-full items-center gap-1 font-medium tabular-nums",
								THRESHOLD_TEXT_CLASS[th.level],
							)}
						>
							<ThresholdDashSwatch
								level={th.level}
								solid={th.level === "critical"}
							/>
							<span>
								{formatThresholdTag(th, visual.unit, numbers, locale)}
							</span>
						</span>
					))}
				</div>
			)}

			<LiveRegion text={active ? figureLabel : ""} />
			<HiddenDataTable id={tableId} headers={tableHeaders} rows={tableRows} />
		</figure>
	);
};

/* ---- Family 2B: Threshold Rule-Only Strip (Case B2: no current_value) --- */

const ThresholdRuleVisual: FC<{
	visual: ThresholdVisualData;
	resolved: boolean;
	locale?: string;
}> = ({ visual, resolved, locale: localeProp }) => {
	const hookLocale = useI18nLocale();
	const locale = localeProp || hookLocale;
	const numbers = useChartNumbers();
	const orderedThresholds = useMemo(
		() => sanitizeOrderedThresholds(visual.thresholds),
		[visual.thresholds],
	);
	const breachedLevel = visual.breached_level;
	const multiStage = orderedThresholds.length > 1;
	const showMetricSub =
		Boolean(visual.metric) &&
		visual.metric?.toLowerCase() !== visual.title.toLowerCase();

	const summaryText = orderedThresholds
		.map((th) => {
			const val = formatVisualValue(
				th.value,
				visual.unit,
				numbers,
				locale,
				true,
			);
			const expr = `${th.operator ?? ">"} ${val}`;
			return multiStage
				? `${t("ui.teamBridge.alerts.visual.threshold_short", { level: th.level })} ${expr}`
				: expr;
		})
		.join(", ");

	const figureLabel = t("ui.teamBridge.alerts.visual.figure_threshold_rule", {
		title: visual.title,
		thresholds: summaryText,
	});

	const chipClasses = (th: TeamBridgeVisualThreshold): string => {
		if (resolved) {
			return "border-hairline bg-sunken text-ink";
		}
		const isActiveStage =
			!multiStage ||
			breachedLevel === undefined ||
			breachedLevel === th.level ||
			(breachedLevel === "critical" && th.level === "critical");
		if (!isActiveStage) {
			return "border-hairline bg-sunken text-ink-muted";
		}
		if (th.level === "critical") {
			return "border-danger-border bg-danger-wash text-danger";
		}
		if (th.level === "warning") {
			return "border-warning-border bg-warning-wash text-warning";
		}
		return "border-hairline bg-sunken text-ink";
	};

	if (orderedThresholds.length === 0) return null;

	return (
		<figure
			aria-label={figureLabel}
			data-visual-kind="threshold"
			data-threshold-mode="rule"
			className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5"
		>
			<div className="flex min-w-[8rem] flex-1 flex-col gap-0.5">
				<span className="min-w-0 break-words font-medium text-body-sm text-ink">
					{visual.title}
				</span>
				{showMetricSub && (
					<div className="min-w-0 truncate font-mono text-ink-dim text-meta-sm">
						<span dir="ltr">{visual.metric}</span>
					</div>
				)}
			</div>
			<div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
				{orderedThresholds.map((th, idx) => {
					const val = formatVisualValue(
						th.value,
						visual.unit,
						numbers,
						locale,
						true,
					);
					const expr = `${th.operator ?? ">"} ${val}`;
					return (
						<span
							key={`${idx}:${th.level}:${th.value}`}
							data-visual-rule-chip={th.level}
							className={cn(
								"inline-flex min-h-6 items-center gap-1 rounded-sm border px-2 py-0.5 font-mono font-semibold text-mono-sm tabular-nums",
								chipClasses(th),
							)}
						>
							{multiStage && (
								<span className="font-sans font-medium text-meta-sm">
									{t("ui.teamBridge.alerts.visual.threshold_short", {
										level: th.level,
									})}
								</span>
							)}
							<span dir="ltr">{expr}</span>
						</span>
					);
				})}
				{visual.window && (
					<span className="text-ink-muted text-meta tabular-nums">
						{t("ui.teamBridge.alerts.visual.window_caption", {
							window: visual.window,
						})}
					</span>
				)}
			</div>
		</figure>
	);
};

/* ---- Family 3: Bar Comparison ------------------------------------------- */

type BarVisualData = Extract<TeamBridgeVisual, { kind: "bar" }>;

function barItemTone(
	item: TeamBridgeVisualBarItem,
	index: number,
	palette: BarVisualData["palette"],
	thresholds: readonly TeamBridgeVisualThreshold[],
	resolved: boolean,
): {
	fill: string;
	inkClass: string;
	breachLevel: "ok" | "warning" | "critical";
} {
	const breach = evaluateBreach(item.value, thresholds, undefined);
	if (palette === "categorical") {
		const slot = SLOT_INK[index % SLOT_INK.length];
		return {
			fill: `var(--color-chart-${(index % 7) + 1})`, // i18n: ignore CSS custom property
			inkClass: slot,
			breachLevel: resolved ? "ok" : breach,
		};
	}
	if (resolved) {
		return {
			fill: "var(--color-chart-1)",
			inkClass: SLOT_INK[0],
			breachLevel: "ok",
		};
	}
	if (item.tone === "danger" || breach === "critical") {
		return {
			fill: "var(--color-danger)",
			inkClass: "text-danger",
			breachLevel: "critical",
		};
	}
	if (item.tone === "warning" || breach === "warning") {
		return {
			fill: "var(--color-warning)",
			inkClass: "text-warning",
			breachLevel: "warning",
		};
	}
	if (item.tone === "success") {
		return {
			fill: "var(--color-success)",
			inkClass: "text-success",
			breachLevel: "ok",
		};
	}
	if (item.tone === "info") {
		return {
			fill: "var(--color-info)",
			inkClass: "text-info",
			breachLevel: "ok",
		};
	}
	return {
		fill: "var(--color-chart-1)",
		inkClass: SLOT_INK[0],
		breachLevel: "ok",
	};
}

const BarVisual: FC<{
	visual: BarVisualData;
	resolved: boolean;
	locale?: string;
}> = ({ visual, resolved, locale: localeProp }) => {
	const hookLocale = useI18nLocale();
	const locale = localeProp || hookLocale;
	const numbers = useChartNumbers();
	const announce = useAnnounce();
	const baseId = useId();
	const tableId = `${baseId}-tbl`; // i18n: ignore DOM id

	const [measureRef, measuredWidth, font, fontEpoch] =
		useMeasuredWidth<HTMLDivElement>();
	const visibleItems = useMemo(
		() => visual.items.slice(0, MAX_INLINE_BARS),
		[visual.items],
	);
	const orderedThresholds = useMemo(
		() => sanitizeOrderedThresholds(visual.thresholds),
		[visual.thresholds],
	);

	const marks = useActiveMark({ categories: visibleItems.length, series: 1 });
	const active = marks.active;
	const rootRef = useMergedRef(measureRef, marks.rootRef);

	const effectiveWidth = measuredWidth > 0 ? measuredWidth : SSR_FALLBACK_WIDTH;
	const isWide = effectiveWidth >= WIDE_BREAKPOINT;

	// biome-ignore lint/correctness/useExhaustiveDependencies: `fontEpoch` invalidates canvas measurement cache.
	const layout = useMemo(() => {
		const measure = (text: string) => textWidth(text, font);
		const measureMono = (text: string) => textWidth(text, MONO_MEASURE_FONT);
		const values = visibleItems.map((it) => it.value);
		const hasOnlyNonNegative = values.every((v) => v >= 0);
		const baseData =
			visual.min === undefined && hasOnlyNonNegative ? [0, ...values] : values;
		const offScalePlan = planThresholdOffScale(
			baseData,
			orderedThresholds,
			visual.min,
			visual.max,
		);
		const domainSamples = [
			...baseData,
			...offScalePlan.inScale.map((th) => th.value),
		];
		const [domainMin, domainMax] = safeLinearRange(
			Math.min(...domainSamples),
			Math.max(...domainSamples),
			visual.min,
			visual.max,
			0,
		);
		const span = domainMax - domainMin || 1;
		const ratioOf = (v: number) =>
			Math.max(0, Math.min(1, (v - domainMin) / span));

		const rawFormattedValues = visibleItems.map((it) =>
			formatVisualValue(it.value, visual.unit, numbers, locale),
		);
		const formattedValues = visibleItems.map((it, idx) => {
			const val = rawFormattedValues[idx];
			const tone = barItemTone(
				it,
				idx,
				visual.palette,
				orderedThresholds,
				resolved,
			);
			if (isWide && !resolved && tone.breachLevel !== "ok") {
				const tag = t("ui.teamBridge.alerts.visual.threshold_short", {
					level: tone.breachLevel,
				});
				return `${val} (${tag})`;
			}
			return val;
		});
		const labelColW = isWide
			? Math.min(
					Math.floor(effectiveWidth * 0.36),
					Math.max(
						64,
						Math.ceil(
							Math.max(...visibleItems.map((it) => measure(it.label))),
						) + 8,
					),
				)
			: 0;
		const valueColW = isWide
			? Math.max(
					48,
					Math.ceil(Math.max(...formattedValues.map(measureMono))) + 14,
				)
			: 0;
		const plotW = isWide
			? Math.max(60, effectiveWidth - labelColW - valueColW - 16)
			: effectiveWidth;
		const svgHeight = visibleItems.length * BAR_ROW_PITCH;
		const truncatedLabels = isWide
			? visibleItems.map((it) =>
					truncateToWidth(it.label, Math.max(24, labelColW - 8), measure),
				)
			: visibleItems.map((it) => it.label);

		return {
			ratioOf,
			formattedValues,
			labelColW,
			valueColW,
			plotW,
			svgHeight,
			truncatedLabels,
			inScale: offScalePlan.inScale,
			offScale: offScalePlan.offScale,
		};
	}, [
		effectiveWidth,
		font,
		fontEpoch,
		isWide,
		locale,
		numbers,
		orderedThresholds,
		resolved,
		visibleItems,
		visual.max,
		visual.min,
		visual.palette,
		visual.unit,
	]);

	const figureLabel = t("ui.teamBridge.alerts.visual.figure_bar", {
		title: visual.title,
		count: visual.items.length,
	});

	const readout = useMemo(() => {
		if (!active) return null;
		const idx = active.category;
		const item = visibleItems[idx];
		if (!item) return null;
		const tone = barItemTone(
			item,
			idx,
			visual.palette,
			orderedThresholds,
			resolved,
		);
		const margin =
			!resolved && tone.breachLevel !== "ok"
				? (formatBreachMargin(
						item.value,
						orderedThresholds,
						tone.breachLevel,
						visual.unit,
						numbers,
						locale,
					) ?? undefined)
				: undefined;
		const formatted = formatVisualValue(
			item.value,
			visual.unit,
			numbers,
			locale,
		);
		const rows: TooltipRow[] = [
			{
				ink: tone.inkClass,
				label: item.label,
				value: formatted,
				note: margin,
			},
		];
		const anchor: TooltipAnchor = isWide
			? {
					x: layout.labelColW + 8 + layout.ratioOf(item.value) * layout.plotW,
					y: idx * BAR_ROW_PITCH + (BAR_ROW_PITCH - BAR_HEIGHT_WIDE) / 2,
					below: idx * BAR_ROW_PITCH + (BAR_ROW_PITCH + BAR_HEIGHT_WIDE) / 2,
				}
			: {
					x: layout.ratioOf(item.value) * effectiveWidth,
					y: idx * 36 + 16,
					below: idx * 36 + 32,
				};
		const live = announce(
			[item.label, formatted, margin],
			idx,
			visibleItems.length,
		);
		return { rows, anchor, live };
	}, [
		active,
		announce,
		effectiveWidth,
		isWide,
		layout,
		locale,
		numbers,
		orderedThresholds,
		resolved,
		visibleItems,
		visual.palette,
		visual.unit,
	]);

	const tableHeaders = [
		t("ui.teamBridge.alerts.visual.item_column"),
		t("ui.teamBridge.alerts.visual.value_column"),
	];
	const tableRows = useMemo(
		() =>
			visual.items.map((it) => [
				it.label,
				formatVisualValue(it.value, visual.unit, numbers, locale),
			]),
		[visual.items, visual.unit, numbers, locale],
	);

	return (
		<figure
			aria-label={figureLabel}
			data-visual-kind="bar"
			data-bar-layout={isWide ? "wide" : "stacked"}
			className="flex min-w-0 flex-col gap-1.5"
		>
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
				<span className="min-w-0 break-words font-medium text-body-sm text-ink">
					{visual.title}
				</span>
				{visual.subtitle && (
					<span className="min-w-0 break-words text-ink-muted text-meta">
						<bdi dir={visual.subtitle.startsWith("/") ? "ltr" : "auto"}>
							{visual.subtitle}
						</bdi>
					</span>
				)}
				{visual.window && (
					<span className="ms-auto shrink-0 text-ink-dim text-meta tabular-nums">
						{t("ui.teamBridge.alerts.visual.window_caption", {
							window: visual.window,
						})}
					</span>
				)}
			</div>

			{/* Top threshold key row when thresholds exist */}
			{(layout.inScale.length > 0 || layout.offScale.length > 0) && (
				<div
					data-visual-key-row=""
					className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-meta-sm"
				>
					{layout.inScale.map((th, idx) => (
						<span
							key={`bth-${idx}:${th.level}`}
							className={cn(
								"inline-flex min-w-0 max-w-full items-center gap-1 font-medium tabular-nums",
								THRESHOLD_TEXT_CLASS[th.level],
							)}
						>
							<ThresholdDashSwatch level={th.level} />
							<span>
								{formatThresholdTag(th, visual.unit, numbers, locale)}
							</span>
						</span>
					))}
					{layout.offScale.map(({ threshold, direction }, idx) => (
						<span
							key={`boff-${idx}:${threshold.level}`}
							data-visual-off-scale={threshold.level}
							className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-xs bg-sunken px-1.5 py-0.5 text-ink-muted tabular-nums"
						>
							<ThresholdDashSwatch level={threshold.level} />
							<span>
								{t("ui.teamBridge.alerts.visual.threshold_off_scale", {
									direction,
									label: formatThresholdTag(
										threshold,
										visual.unit,
										numbers,
										locale,
									),
								})}
							</span>
						</span>
					))}
				</div>
			)}

			<div
				ref={rootRef}
				// biome-ignore lint/a11y/useSemanticElements: keyboard-operable chart region.
				role="group"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-operable bar chart.
				tabIndex={0}
				aria-roledescription={t("ui.chat.inline_chart.role")}
				aria-label={figureLabel}
				aria-describedby={tableId}
				className="relative min-w-0 rounded-xs outline-offset-2"
				{...marks.rootProps}
			>
				{isWide ? (
					<div dir="ltr" style={{ direction: "ltr" }}>
						<svg
							aria-hidden="true"
							direction="ltr"
							width={measuredWidth > 0 ? measuredWidth : undefined}
							height={layout.svgHeight}
							viewBox={`0 0 ${effectiveWidth} ${layout.svgHeight}`}
							className="block w-full select-none overflow-visible text-meta"
							{...marks.pointerHandlers((event) => {
								const box = event.currentTarget.getBoundingClientRect();
								const py = event.clientY - box.top;
								const row = Math.floor(py / BAR_ROW_PITCH);
								if (row < 0 || row >= visibleItems.length) return null;
								return { category: row, series: 0 };
							})}
						>
							{/* Baseline rule */}
							<line
								x1={snap(layout.labelColW + 8)}
								x2={snap(layout.labelColW + 8)}
								y1={2}
								y2={layout.svgHeight - 2}
								stroke="var(--color-hairline)"
								strokeWidth={1}
							/>

							{visibleItems.map((item, idx) => {
								const tone = barItemTone(
									item,
									idx,
									visual.palette,
									orderedThresholds,
									resolved,
								);
								const rowY = idx * BAR_ROW_PITCH;
								const barY = rowY + (BAR_ROW_PITCH - BAR_HEIGHT_WIDE) / 2;
								const barX = layout.labelColW + 8;
								const barW = Math.max(
									2,
									layout.ratioOf(item.value) * layout.plotW,
								);
								const dimmed = active !== null && active.category !== idx;
								return (
									<g
										key={`${idx}:${item.label}`}
										className={DIM_TRANSITION}
										style={{ opacity: dimmed ? DIM : 1 }}
									>
										<text
											x={layout.labelColW}
											y={rowY + BAR_ROW_PITCH / 2}
											textAnchor="end"
											dominantBaseline="central"
											fill="var(--color-ink)"
										>
											{layout.truncatedLabels[idx]}
										</text>
										<rect
											x={barX}
											y={barY}
											width={barW}
											height={BAR_HEIGHT_WIDE}
											rx={3}
											fill={tone.fill}
										/>
										<text
											x={effectiveWidth}
											y={rowY + BAR_ROW_PITCH / 2}
											textAnchor="end"
											dominantBaseline="central"
											fill={
												tone.breachLevel === "critical"
													? "var(--color-danger)"
													: tone.breachLevel === "warning"
														? "var(--color-warning)"
														: "var(--color-ink-muted)"
											}
											className="font-mono text-mono-sm tabular-nums"
										>
											{layout.formattedValues[idx]}
										</text>
									</g>
								);
							})}

							{/* Optional vertical dashed threshold lines across bars with surface knockout underlay */}
							{layout.inScale.map((th, idx) => {
								const tx = snap(
									layout.labelColW +
										8 +
										layout.ratioOf(th.value) * layout.plotW,
								);
								return (
									<g key={`bline-${idx}:${th.level}`}>
										<line
											data-visual-threshold-underlay={th.level}
											x1={tx}
											x2={tx}
											y1={0}
											y2={layout.svgHeight}
											stroke="var(--color-surface)"
											strokeWidth={THRESHOLD_WIDTH[th.level] + 2}
											strokeOpacity={0.85}
										/>
										<line
											data-visual-threshold-line={th.level}
											x1={tx}
											x2={tx}
											y1={0}
											y2={layout.svgHeight}
											stroke={THRESHOLD_STROKE[th.level]}
											strokeWidth={THRESHOLD_WIDTH[th.level]}
											strokeDasharray={THRESHOLD_DASH[th.level]}
										/>
									</g>
								);
							})}
						</svg>
					</div>
				) : (
					/* Narrow (< 420px): Mode C-Stacked (line 1 label + value, line 2 full-width 10px bar) */
					<div className="flex min-w-0 flex-col gap-2">
						{visibleItems.map((item, idx) => {
							const tone = barItemTone(
								item,
								idx,
								visual.palette,
								orderedThresholds,
								resolved,
							);
							const barW = Math.max(
								2,
								layout.ratioOf(item.value) * effectiveWidth,
							);
							const dimmed = active !== null && active.category !== idx;
							return (
								<div
									key={`${idx}:${item.label}`}
									className={cn("flex min-w-0 flex-col gap-1", DIM_TRANSITION)}
									style={{ opacity: dimmed ? DIM : 1 }}
									{...marks.pointerHandlers(() => ({
										category: idx,
										series: 0,
									}))}
								>
									<div className="flex min-w-0 items-baseline gap-2">
										<span className="min-w-0 flex-1 truncate text-ink text-meta">
											{item.label}
										</span>
										<div className="ms-auto flex shrink-0 items-baseline gap-1">
											<span
												dir="ltr"
												className={cn(
													"font-mono text-mono-sm tabular-nums",
													tone.breachLevel === "critical"
														? "font-semibold text-danger"
														: tone.breachLevel === "warning"
															? "font-semibold text-warning"
															: "text-ink-muted",
												)}
											>
												{layout.formattedValues[idx]}
											</span>
											{tone.breachLevel !== "ok" && (
												<span className="text-ink-muted text-meta-sm">
													{t("ui.teamBridge.alerts.visual.threshold_short", {
														level: tone.breachLevel,
													})}
												</span>
											)}
										</div>
									</div>
									<div dir="ltr" style={{ direction: "ltr" }}>
										<svg
											aria-hidden="true"
											direction="ltr"
											width={measuredWidth > 0 ? measuredWidth : undefined}
											height={BAR_HEIGHT_NARROW}
											viewBox={`0 0 ${effectiveWidth} ${BAR_HEIGHT_NARROW}`}
											className="block w-full select-none"
										>
											<rect
												x={0}
												y={0}
												width={effectiveWidth}
												height={BAR_HEIGHT_NARROW}
												rx={3}
												fill="var(--color-sunken)"
											/>
											<rect
												x={0}
												y={0}
												width={barW}
												height={BAR_HEIGHT_NARROW}
												rx={3}
												fill={tone.fill}
											/>
											{layout.inScale.map((th, thIdx) => {
												const tx = snap(
													layout.ratioOf(th.value) * effectiveWidth,
												);
												return (
													<g key={`nth-${thIdx}:${th.level}-${th.value}`}>
														<line
															data-visual-threshold-underlay={th.level}
															x1={tx}
															x2={tx}
															y1={0}
															y2={BAR_HEIGHT_NARROW}
															stroke="var(--color-surface)"
															strokeWidth={THRESHOLD_WIDTH[th.level] + 2}
															strokeOpacity={0.85}
														/>
														<line
															data-visual-threshold-line={th.level}
															x1={tx}
															x2={tx}
															y1={0}
															y2={BAR_HEIGHT_NARROW}
															stroke={THRESHOLD_STROKE[th.level]}
															strokeWidth={THRESHOLD_WIDTH[th.level]}
															strokeDasharray={THRESHOLD_DASH[th.level]}
														/>
													</g>
												);
											})}
										</svg>
									</div>
								</div>
							);
						})}
					</div>
				)}

				<ChartTooltip
					anchor={readout?.anchor ?? null}
					width={effectiveWidth}
					bottom={isWide ? layout.svgHeight : visibleItems.length * 36}
					rows={readout?.rows ?? []}
				/>
			</div>

			{visual.items.length > MAX_INLINE_BARS && (
				<div
					data-visual-bar-overflow=""
					className="text-ink-muted text-meta-sm tabular-nums"
				>
					{t("ui.teamBridge.alerts.visual.showing_top", {
						shown: MAX_INLINE_BARS,
						total: visual.items.length,
					})}
				</div>
			)}

			<LiveRegion text={readout?.live ?? ""} />
			<HiddenDataTable id={tableId} headers={tableHeaders} rows={tableRows} />
		</figure>
	);
};

/* ---- Family 4: Editorial Metrics Strip ---------------------------------- */

type MetricsVisualData = Extract<TeamBridgeVisual, { kind: "metrics" }>;

const METRICS_WIDE_COLS: Record<number, string> = {
	1: "@[28rem]/alert-card:grid-cols-1",
	2: "@[28rem]/alert-card:grid-cols-2",
	3: "@[28rem]/alert-card:grid-cols-3",
	4: "@[28rem]/alert-card:grid-cols-4",
};

function formatStatDelta(
	stat: TeamBridgeVisualStatItem,
	fallbackUnit: string | undefined,
	numbers: ChartNumbers,
	locale: string,
): string | null {
	if (stat.delta === undefined && !stat.delta_label) return null;
	const parts: string[] = [];
	if (stat.delta !== undefined) {
		const sign = stat.delta > 0 ? "+" : stat.delta < 0 ? "-" : "";
		parts.push(
			`${sign}${formatVisualValue(Math.abs(stat.delta), stat.unit ?? fallbackUnit, numbers, locale)}`,
		);
	}
	if (stat.delta_label) parts.push(stat.delta_label);
	return parts.join(" ");
}

const MetricsVisual: FC<{
	visual: MetricsVisualData;
	resolved: boolean;
	locale?: string;
}> = ({ visual, resolved, locale: localeProp }) => {
	const hookLocale = useI18nLocale();
	const locale = localeProp || hookLocale;
	const numbers = useChartNumbers();
	const baseId = useId();
	const tableId = `${baseId}-tbl`; // i18n: ignore DOM id
	const stats = visual.stats.slice(0, 4);

	const figureLabel = t("ui.teamBridge.alerts.visual.figure_metrics", {
		title: visual.title,
		count: stats.length,
	});

	const wideCols =
		METRICS_WIDE_COLS[Math.min(4, Math.max(1, stats.length))] ??
		METRICS_WIDE_COLS[4];

	const tableHeaders = [
		t("ui.teamBridge.alerts.visual.item_column"),
		t("ui.teamBridge.alerts.visual.value_column"),
	];
	const tableRows = stats.map((st) => [
		st.label,
		formatVisualValue(st.value, st.unit ?? visual.unit, numbers, locale),
	]);

	return (
		<figure
			aria-label={figureLabel}
			aria-describedby={tableId}
			data-visual-kind="metrics"
			className="flex min-w-0 flex-col gap-1.5"
		>
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
				<span className="min-w-0 break-words font-medium text-body-sm text-ink">
					{visual.title}
				</span>
				{visual.subtitle && (
					<span className="min-w-0 break-words text-ink-muted text-meta">
						<bdi dir={visual.subtitle.startsWith("/") ? "ltr" : "auto"}>
							{visual.subtitle}
						</bdi>
					</span>
				)}
				{visual.window && (
					<span className="ms-auto shrink-0 text-ink-dim text-meta tabular-nums">
						{t("ui.teamBridge.alerts.visual.window_caption", {
							window: visual.window,
						})}
					</span>
				)}
			</div>

			{/* Open hairline-divided grid directly on bg-surface (zero nested mini-cards) */}
			<div
				data-visual-metrics-grid=""
				className={cn(
					"grid min-w-0 gap-y-2.5 @[28rem]/alert-card:gap-y-0",
					stats.length === 1 ? "grid-cols-1" : "grid-cols-2",
					wideCols,
				)}
			>
				{stats.map((stat, idx) => {
					const deltaText = formatStatDelta(stat, visual.unit, numbers, locale);
					return (
						<div
							key={`${idx}:${stat.label}`}
							data-visual-stat-cell=""
							className={cn(
								"flex min-w-0 flex-col gap-0.5 pe-3 @[28rem]/alert-card:px-3 @[28rem]/alert-card:first:ps-0 @[28rem]/alert-card:last:pe-0",
								idx % 2 === 1 && "border-hairline border-s ps-3",
								idx > 0 &&
									"@[28rem]/alert-card:border-hairline @[28rem]/alert-card:border-s",
							)}
						>
							<span className="truncate text-ink-muted text-meta">
								{stat.label}
							</span>
							<span
								dir="ltr"
								className={cn(
									"w-fit max-w-full truncate font-semibold text-heading tabular-nums",
									statToneClass(stat.tone, resolved),
								)}
							>
								{formatVisualValue(
									stat.value,
									stat.unit ?? visual.unit,
									numbers,
									locale,
								)}
							</span>
							{deltaText && (
								<span
									dir="ltr"
									className="w-fit max-w-full truncate text-ink-muted text-meta-sm tabular-nums"
								>
									{deltaText}
								</span>
							)}
						</div>
					);
				})}
			</div>

			<HiddenDataTable id={tableId} headers={tableHeaders} rows={tableRows} />
		</figure>
	);
};

/* ---- Public alert-agnostic entrypoints ---------------------------------- */

export const TeamBridgeVisualView: FC<{
	visual: TeamBridgeVisual;
	isSecondary?: boolean;
	resolved?: boolean;
	locale?: string;
}> = ({ visual, isSecondary = false, resolved = false, locale }) => {
	switch (visual.kind) {
		case "timeseries":
			return (
				<TimeseriesVisual
					visual={visual}
					isSecondary={isSecondary}
					resolved={resolved}
					locale={locale}
				/>
			);
		case "threshold":
			return visual.current_value !== undefined ? (
				<ThresholdBulletVisual
					visual={visual}
					currentValue={visual.current_value}
					resolved={resolved}
					locale={locale}
				/>
			) : (
				<ThresholdRuleVisual
					visual={visual}
					resolved={resolved}
					locale={locale}
				/>
			);
		case "bar":
			return <BarVisual visual={visual} resolved={resolved} locale={locale} />;
		case "metrics":
			return (
				<MetricsVisual visual={visual} resolved={resolved} locale={locale} />
			);
	}
};

export const TeamBridgeVisualList: FC<{
	visuals: readonly TeamBridgeVisual[];
	status?: "firing" | "mitigated" | "resolved" | "unknown";
	locale?: string;
	className?: string;
}> = ({ visuals, status = "firing", locale, className }) => {
	if (visuals.length === 0) return null;
	const resolved = status === "resolved";
	return (
		<div className={cn("flex min-w-0 flex-col", className)}>
			{visuals.map((visual, index) => (
				<div
					key={`${index}:${visual.kind}:${visual.title}`}
					className={cn(
						"min-w-0",
						index > 0 && "mt-3 border-hairline border-t pt-3",
					)}
				>
					<TeamBridgeVisualView
						visual={visual}
						isSecondary={index > 0}
						resolved={resolved}
						locale={locale}
					/>
				</div>
			))}
		</div>
	);
};
