type SeriesAxis = "left" | "right";
type Series = { label: string; values: number[]; axis?: SeriesAxis };

export type InlineSeries = {
	type: "series";
	title: string;
	mode: "grouped" | "stacked" | "percent" | "dual" | "line";
	labels: string[];
	series: Series[];
	unit?: string;
	rightUnit?: string;
	/** Categories (x labels) emphasised as the chart's highlight. */
	highlight?: string[];
	/** Series names emphasised as the chart's highlight. */
	highlightSeries?: string[];
};

const MAX_CATEGORIES = 32;
const MAX_SERIES = 4;
export const MAX_HIGHLIGHT_ITEMS = 8;
export const MAX_HIGHLIGHT_SERIES = 4;
export const MAX_HIGHLIGHT_LABEL_LENGTH = 64;

/** A highlight entry: non-blank string of at most 64 characters. */
export const isHighlightLabel = (value: unknown): value is string =>
	typeof value === "string" &&
	value.trim().length > 0 &&
	value.length <= MAX_HIGHLIGHT_LABEL_LENGTH;

/**
 * Decode an optional highlight list. `undefined` means the field is absent,
 * `null` means the payload is invalid (the caller rejects the whole widget),
 * and an array is the trimmed list capped at `limit`.
 */
export function decodeHighlightLabels(
	value: unknown,
	limit: number = MAX_HIGHLIGHT_ITEMS,
): string[] | undefined | null {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > limit) return null;
	if (!value.every(isHighlightLabel)) return null;
	return value.map((entry) => entry.trim());
}
const isText = (value: unknown): value is string =>
	typeof value === "string" && value.length <= 256;
const isLabel = (value: unknown): value is string =>
	isText(value) && value.trim().length > 0;
// An integer above this bound may already have rounded in JSON.parse. Core
// sends exact large grid values as strings; no numeric plot can recover them.
export const isInlineNumber = (value: unknown): value is number =>
	typeof value === "number" &&
	Number.isFinite(value) &&
	Math.abs(value) <= Number.MAX_SAFE_INTEGER;

export function decodeInlineSeries(
	value: Record<string, unknown>,
): InlineSeries | null {
	const { type, title, mode, labels, unit, rightUnit } = value;
	if (
		type !== "series" ||
		!isLabel(title) ||
		(mode !== "grouped" &&
			mode !== "stacked" &&
			mode !== "percent" &&
			mode !== "dual" &&
			mode !== "line") ||
		(unit !== undefined && !isText(unit)) ||
		(rightUnit !== undefined && !isText(rightUnit)) ||
		!Array.isArray(labels) ||
		labels.length === 0 ||
		labels.length > MAX_CATEGORIES ||
		!Array.from(labels).every(isLabel) ||
		!Array.isArray(value.series) ||
		value.series.length === 0 ||
		value.series.length > MAX_SERIES
	) {
		return null;
	}

	const series: Series[] = [];
	for (const input of value.series) {
		if (!input || typeof input !== "object" || Array.isArray(input))
			return null;
		const { label, values, axis } = input as Record<string, unknown>;
		if (
			!isLabel(label) ||
			!Array.isArray(values) ||
			values.length !== labels.length ||
			!Array.from(values).every(isInlineNumber) ||
			(axis !== undefined && axis !== "left" && axis !== "right") ||
			(mode === "dual" && axis === undefined)
		) {
			return null;
		}
		series.push(
			axis === undefined ? { label, values } : { label, values, axis },
		);
	}

	if (
		mode === "dual" &&
		(!isLabel(unit) ||
			!isLabel(rightUnit) ||
			!series.some(({ axis }) => axis === "left") ||
			!series.some(({ axis }) => axis === "right"))
	)
		return null;

	// With no negatives, a positive member proves a positive total without
	// adding finite values that might overflow Number.MAX_VALUE.
	if (
		mode === "percent" &&
		(series.some(({ values }) => values.some((n) => n < 0)) ||
			labels.some(
				(_, index) => !series.some(({ values }) => values[index] > 0),
			))
	)
		return null;

	const highlight = decodeHighlightLabels(value.highlight);
	const highlightSeries = decodeHighlightLabels(
		value.highlightSeries,
		MAX_HIGHLIGHT_SERIES,
	);
	if (highlight === null || highlightSeries === null) return null;

	return {
		type,
		title,
		mode,
		labels,
		series,
		...(unit === undefined ? {} : { unit }),
		...(rightUnit === undefined ? {} : { rightUnit }),
		...(highlight === undefined ? {} : { highlight }),
		...(highlightSeries === undefined ? {} : { highlightSeries }),
	};
}
