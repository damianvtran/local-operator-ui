import { t } from "@shared/i18n";
import type {
	DesktopSessionReport,
	DesktopToolCallStats,
	DesktopUsageAggregate,
} from "../../../../../../shared/desktop-contract";
import { channelBasisWords } from "../../session-status/session-cost";
import type { RateCoverage } from "./analytics-model";
import {
	UNKNOWN,
	formatCount,
	formatDayBucket,
	formatMicroUsd,
	formatMs,
	formatTokens,
} from "./formatters";

/**
 * `/session` — the pure decisions.
 *
 * Apart from the Model speed section (which reads `analytics.models` on its
 * own query for decode and wall rates), the panel reads ONE op
 * (`sessions.report`) because its aggregate numbers come from one pinned read
 * transaction; a second aggregate computed by a different query path is
 * exactly what that op exists to avoid. What this file owns is therefore not
 * fetching but arithmetic: the rates the wire does not compute, the subtree
 * sums, and the ordering of every table.
 */

/** Tokens the panel counts as "billed": what went in plus what came out. */
export const totalTokens = (aggregate: DesktopUsageAggregate): number =>
	aggregate.context_tokens + aggregate.output_tokens;

/**
 * Fraction of read context served from cache, or `null` when unknowable.
 *
 * `cache_read / context_tokens`, taken from the model layer's own definition:
 * for providers whose `input_tokens` excludes cache, `context_tokens` already
 * sums the three, and for providers whose input includes cache it equals
 * input — so one formula is the honest hit rate in both worlds. Clamped at 1,
 * because an aggregate is not a single call and rounding can exceed it.
 */
export function cacheHitRate(aggregate: DesktopUsageAggregate): number | null {
	if (aggregate.context_tokens <= 0) return null;
	return Math.min(1, aggregate.cache_read_tokens / aggregate.context_tokens);
}

/** Whether a subagent breakdown is worth drawing at all. */
export const hasDescendants = (report: DesktopSessionReport): boolean =>
	report.descendant_ids.length > 0;

/**
 * This session's money INCLUDING its subagents.
 *
 * The headline answers "what has this session cost me", and a session that
 * spent through twenty subagents did not spend only its own figure. When the
 * subtree walk could not run the total is the OWN figure and the note says so —
 * an unmeasured subtree is not a $0.00 one.
 */
export function costWithSubagents(report: DesktopSessionReport): number {
	return (
		report.aggregate.cost_micro +
		(report.descendants_aggregate?.cost_micro ?? 0)
	);
}

/**
 * Whether the subtree walk could not run, which is a different fact from a
 * session with no subagents.
 */
export const subtreeUnmeasured = (report: DesktopSessionReport): boolean =>
	report.descendants_aggregate === null && hasDescendants(report);

/** The Totals meta: the counts, the failures when there are any, and the scope. */
export function totalsMeta(report: DesktopSessionReport): string {
	const aggregate = report.aggregate;
	return t("ui.chat.pickers.session_report_model.totals_meta", {
		calls: aggregate.calls,
		failed: aggregate.calls - aggregate.ok_calls,
		scope: hasDescendants(report) ? "descendants" : "own",
	});
}

/**
 * Model speed's meta line: session scope (own calls only, never subagents) and
 * the ledger source. One complete ICU message per branch via `select` so no
 * translated fragments are concatenated.
 */
export function modelSpeedMeta(report: DesktopSessionReport): string {
	return t("ui.chat.pickers.session_panel.model_speed_meta", {
		scope: hasDescendants(report) ? "descendants" : "own",
	});
}

/**
 * What the two `tok/s` columns mean — ALWAYS shown under the table, even at
 * full decode coverage, because two side-by-side rates sharing `tok/s` are only
 * self-explanatory if the difference between them is stated on the screen.
 */
export const modelSpeedDefinition = (): string =>
	t("ui.chat.pickers.session_panel.model_speed_legend");

/**
 * The decode and wall coverage caveats for Model speed, or `null` when there
 * is nothing to warn about.
 *
 * Silent on FULL coverage of a column (and when there are no calls): "measured
 * for 42 of 42 calls" is noise beside the table. Each column speaks in the two
 * states a reader could otherwise misread — partial coverage, where its rate
 * speaks for only part of its calls, and zero coverage, where its cells read
 * `—` rather than `0 tok/s` (wall states its covered/total count). (`modelCoverage`
 * in `analytics-model.ts` computes `coverage.decode` and `coverage.wall` from
 * the wire rows.)
 */
export function modelSpeedCoverageLegend(
	decode: RateCoverage,
	wall: RateCoverage,
): string | null {
	const parts: string[] = [];
	if (decode.calls > 0 && decode.covered < decode.calls) {
		parts.push(
			decode.covered <= 0
				? t("ui.chat.pickers.session_panel.model_speed_no_decode_windows", {
						unknown: UNKNOWN,
					})
				: t("ui.chat.pickers.session_panel.model_speed_partial_coverage", {
						covered: formatCount(decode.covered),
						calls: formatCount(decode.calls),
						unknown: UNKNOWN,
					}),
		);
	}
	if (wall.calls > 0 && wall.covered < wall.calls) {
		parts.push(
			t("ui.chat.pickers.analytics_model.wall_rate_over_of_calls", {
				formatcount: formatCount(wall.covered),
				formatcount2: formatCount(wall.calls),
			}),
		);
	}
	return parts.length > 0 ? parts.join(" ") : null;
}

/**
 * The cost stat's value: this session's money, subagents included.
 *
 * `formatMicroUsd` owns the whole ladder and the lower-bound `+`; this call
 * passes the session's OWN pricing counts, because a partial own figure is a
 * partial tree figure too. Nothing here re-derives a money spelling.
 */
export const costValue = (report: DesktopSessionReport): string =>
	formatMicroUsd(
		costWithSubagents(report),
		report.aggregate.cost_known_calls,
		report.aggregate.calls,
	);

/**
 * The cost stat's note: the scope, or why the scope cannot be stated.
 *
 * Three facts in priority order, and the third is the one that must never be
 * guessed: an unwalked subtree is not a $0.00 subtree.
 */
export function costNote(report: DesktopSessionReport): string | undefined {
	const aggregate = report.aggregate;
	if (aggregate.cost_known_calls === 0) {
		return t(
			"ui.chat.pickers.session_report_model.no_call_in_this_session_has_a_published_price",
		);
	}
	if (!hasDescendants(report)) return undefined;
	const descendants = report.descendants_aggregate;
	if (subtreeUnmeasured(report) || descendants === null) {
		return t(
			"ui.chat.pickers.session_report_model.subagent_spend_not_measured",
		);
	}
	return t("ui.chat.pickers.session_report_model.own_subagents", {
		formatmicrousd: formatMicroUsd(
			aggregate.cost_micro,
			aggregate.cost_known_calls,
			aggregate.calls,
		),
		formatmicrousd2: formatMicroUsd(
			descendants.cost_micro,
			descendants.cost_known_calls,
			descendants.calls,
		),
	});
}

/**
 * The component split's own keys, in the order the model layer declares them.
 *
 * Ported rather than derived from the payload's key order: `components` is a
 * dict, so its order is the producer's, and a table whose rows reorder between
 * two frames of the same session is a table nobody can compare with itself.
 */
export const COMPONENT_KEYS = [
	"system_prompt",
	"custom_instructions",
	"tool_inventory",
	"tool_schemas",
	"environment",
	"knowledge",
	"conversation",
	"tool_results",
	"images",
] as const;

/** Human labels for each component key (`analytics/model.py` `COMPONENT_LABELS`). */
export const COMPONENT_LABELS: Record<string, string> = {
	get system_prompt() {
		return t("ui.chat.pickers.session_report_model.system_prompt");
	},
	get custom_instructions() {
		return t(
			"ui.chat.pickers.session_report_model.custom_instructions_agents_teams",
		);
	},
	get tool_inventory() {
		return t("ui.chat.pickers.session_report_model.tool_inventory");
	},
	get tool_schemas() {
		return t("ui.chat.pickers.session_report_model.tool_schemas");
	},
	get environment() {
		return t("ui.chat.pickers.session_report_model.environment");
	},
	get knowledge() {
		return t("ui.chat.pickers.session_report_model.knowledge_skills");
	},
	get conversation() {
		return t("ui.chat.pickers.session_report_model.conversation");
	},
	get tool_results() {
		return t("ui.chat.pickers.session_report_model.tool_results");
	},
	get images() {
		return t("ui.chat.pickers.session_report_model.images_est");
	},
};

/** The metric the section tables are ranked and drawn by. */
export type SessionMetric = "tokens" | "cost";

export const SESSION_METRIC_LABEL: Record<SessionMetric, string> = {
	get tokens() {
		return t("ui.chat.pickers.session_report_model.tokens");
	},
	get cost() {
		return t("ui.chat.pickers.session_report_model.cost");
	},
};

/** One aggregated row of a proportional section. */
export type BarRow = {
	key: string;
	label: string;
	calls: number;
	/** The row's own figure, formatted in the selected metric. */
	value: string;
	/** Share of the section's total in the same metric. */
	fraction: number | null;
	note?: string;
	basis?: string;
	cacheHitRate?: number | null;
};

const metricOf = (
	aggregate: DesktopUsageAggregate,
	metric: SessionMetric,
): number =>
	metric === "cost" ? aggregate.cost_micro : totalTokens(aggregate);

const metricText = (
	aggregate: DesktopUsageAggregate,
	metric: SessionMetric,
): string =>
	metric === "cost"
		? formatMicroUsd(
				aggregate.cost_micro,
				aggregate.cost_known_calls,
				aggregate.calls,
			)
		: formatTokens(totalTokens(aggregate));

/** Rows over one list of same-denominator aggregates, ranked by the metric. */
function barRows(
	entries: (Pick<BarRow, "key" | "label" | "cacheHitRate"> & {
		aggregate: DesktopUsageAggregate;
	})[],
	metric: SessionMetric,
): BarRow[] {
	const total = entries.reduce(
		(sum, entry) => sum + metricOf(entry.aggregate, metric),
		0,
	);
	return entries
		.map(({ aggregate, ...row }) => ({
			...row,
			calls: aggregate.calls,
			value: metricText(aggregate, metric),
			fraction: total > 0 ? metricOf(aggregate, metric) / total : null,
		}))
		.sort(
			(a, b) =>
				(b.fraction ?? -1) - (a.fraction ?? -1) || a.key.localeCompare(b.key),
		);
}

/** Section 3: one row per (provider, model) pair. */
export const modelRows = (
	report: DesktopSessionReport,
	metric: SessionMetric,
): BarRow[] => {
	const rows = barRows(
		report.by_model.map((entry) => ({
			key: `${entry.provider}/${entry.model_id}`,
			label: `${entry.provider}/${entry.model_id}`,
			aggregate: entry.aggregate,
			// Use this provider/model's input, not its share of the selected metric.
			cacheHitRate: cacheHitRate(entry.aggregate),
		})),
		metric,
	);
	const modelBasis = report.by_model_basis;
	if (metric !== "cost" || !modelBasis) return rows;
	return rows.map((row) => ({
		...row,
		// A model can use multiple credentials in one turn. Preserve every
		// recorded basis rather than attributing its total to its latest key.
		basis:
			channelBasisWords(
				modelBasis
					.filter((entry) => `${entry.provider}/${entry.model_id}` === row.key)
					.map((entry) => entry.billing_basis),
			).join(" · ") || "—",
	}));
};

/** Inference payment provenance: never mix the separate channel-call ledger into Cost. */
export function spendBasisLegend(report: DesktopSessionReport): string | null {
	if (!report.by_model_basis) return null;
	const buckets = new Map<
		string,
		{ micro: number; known: number; calls: number }
	>();
	// Model entries are OWN scope; descendants are a disjoint subtree partition.
	// An absent child split is not zero child spend: the title explicitly says own.
	for (const entry of [
		...report.by_model_basis,
		...(report.descendants_by_basis ?? []),
	]) {
		const bucket = buckets.get(entry.billing_basis) ?? {
			micro: 0,
			known: 0,
			calls: 0,
		};
		bucket.micro += entry.aggregate.cost_micro;
		bucket.known += entry.aggregate.cost_known_calls;
		bucket.calls += entry.aggregate.calls;
		buckets.set(entry.billing_basis, bucket);
	}
	return (
		[...buckets]
			.map(([basis, bucket]) =>
				t("ui.chat.pickers.session_report_model.basis_spend", {
					label:
						channelBasisWords([basis])[0] ??
						t("ui.chat.pickers.session_report_model.without_a_tracked_basis"),
					amount: formatMicroUsd(bucket.micro, bucket.known, bucket.calls),
					equivalent:
						basis === "subscription_api_equivalent" ? "true" : "false",
				}),
			)
			.join(" · ") || null
	);
}

export const spendBasisTitle = (report: DesktopSessionReport): string =>
	report.descendants_by_basis === undefined
		? t("ui.chat.pickers.session_report_model.spend_by_basis_own")
		: t("ui.chat.pickers.session_report_model.spend_by_basis");

/**
 * Purpose rows.
 *
 * §5.2 declares `by_purpose` an ARRAY, for the same reason the route converts
 * `by_model` and `by_purpose_outcome`: a `dict` reaches JSON as a keyed object
 * and the client cannot order it. As driven against the backend head at the
 * time, it still arrived as the raw `dict[str, UsageAggregate]`, which is
 * reported as a cross-repo finding and fixed upstream — so this reads the array
 * the contract promises and nothing else. A tolerant reader that accepted both
 * shapes would make two shapes permanent, and there is no deployment case for
 * it: a backend without the routes also lacks `features.diagnostics`, so the
 * gate means the op is never called there. {@link reportShapeProblem} is what
 * turns the other shape into a sentence on the panel instead of a crash.
 */
export const purposeRows = (
	report: DesktopSessionReport,
	metric: SessionMetric,
): BarRow[] =>
	barRows(
		report.by_purpose.map((entry) => ({
			key: entry.purpose,
			label: entry.purpose,
			aggregate: entry.aggregate,
		})),
		metric,
	);

/**
 * Whether this report carries a shape the panel cannot draw, and why.
 *
 * A group-by that arrives keyed rather than listed is not an empty answer and
 * not an outage: it is an answer written to a different contract, and the one
 * thing the panel must not do about it is render anyway — `by_purpose.map` over
 * an object throws inside the render pass, which unmounts the panel to the
 * app's error boundary and loses the ledger facts that WERE readable.
 *
 * The sentence is for a person, not for a schema reader: what happened, what it
 * means, what to do (§ 8's register, and the same shape as the gated sentence
 * beside it). "Keyed rows" and "a list" are contract terms — that they are true
 * of the payload is why the check exists, not what the user needs to hear
 * (review round 1, R4).
 */
export function reportShapeProblem(
	report: DesktopSessionReport,
): string | null {
	if (!Array.isArray(report.by_purpose)) {
		return t(
			"ui.chat.pickers.session_report_model.part_of_this_session_s_usage_could_not_be_read_update_the_backend_and_tr",
		);
	}
	return null;
}

/**
 * Section 5: where the input went, as the nine declared components.
 *
 * Rows are the nine keys with the model layer's own labels, sorted descending,
 * over `sum(components)`. A component the payload does not carry renders `0`
 * rather than being dropped: the split is a partition of the context, so a
 * missing key is a zero in that slot, and dropping the row would silently
 * rescale every share beside it.
 */
export function componentRows(aggregate: DesktopUsageAggregate): {
	rows: BarRow[];
	total: number;
} {
	const components = aggregate.components ?? {};
	const total = COMPONENT_KEYS.reduce(
		(sum, key) => sum + (components[key] ?? 0),
		0,
	);
	const rows = COMPONENT_KEYS.map((key) => ({
		key,
		label: COMPONENT_LABELS[key] ?? key,
		calls: 0,
		value: formatTokens(components[key] ?? 0),
		fraction: total > 0 ? (components[key] ?? 0) / total : null,
	})).sort(
		(a, b) =>
			(b.fraction ?? -1) - (a.fraction ?? -1) || a.label.localeCompare(b.label),
	);
	return { rows, total };
}

/** One timings row: the mean, the range, and how many samples it came from. */
export type TimingRow = {
	key: string;
	label: string;
	mean: string;
	range: string;
	samples: number;
};

const TIMING_ROWS = (): {
	key: keyof DesktopSessionReport["timings"];
	label: string;
}[] => [
	{
		key: "duration_ms",
		label: t("ui.chat.pickers.session_report_model.duration"),
	},
	{
		key: "ttft_ms",
		label: t("ui.chat.pickers.session_report_model.first_output"),
	},
	{
		key: "preparation_ms",
		label: t("ui.chat.pickers.session_report_model.preparation"),
	},
];

/**
 * Section 6's three rows.
 *
 * A table rather than a chart: three quantities with no shared denominator and
 * no shared unit interpretation — preparation is not wall time the user waited
 * — so drawing them beside one another would assert a comparison nobody made.
 * Zero samples renders `unknown (0 samples)`, the TUI's own spelling, because a
 * mean over no samples is not a zero.
 */
export const timingRows = (report: DesktopSessionReport): TimingRow[] =>
	TIMING_ROWS().map(({ key, label }) => {
		const summary = report.timings[key];
		if (!summary || summary.samples === 0) {
			return {
				key,
				label,
				mean: t("ui.chat.pickers.session_report_model.unknown_0_samples"),
				range: t("ui.chat.pickers.session_report_model.unknown"),
				samples: 0,
			};
		}
		return {
			key,
			label,
			mean: formatMs(summary.mean_ms),
			range: `${formatMs(summary.min_ms)} – ${formatMs(summary.max_ms)}`,
			samples: summary.samples,
		};
	});

/**
 * The two tool-call rates, derived here because they are Python properties.
 *
 * They are returned as ONE object with the counts they came from so a caller
 * cannot print a rate without its denominator: the two share no denominator,
 * and a panel that drew them as neighbouring bars would invite exactly the
 * comparison that is not available.
 *
 * `null` means "no eligible calls", never a zero rate.
 */
export type ToolRates = {
	emitted: number;
	modelFaults: number;
	executionFaults: number;
	excluded: number;
	validity: number | null;
	executionErrorRate: number | null;
};

const EXCLUDED_FAULTS = [
	"denied",
	"aborted",
	"skipped",
	"gate_failed",
] as const;
const MODEL_FAULTS = [
	"unknown_tool",
	"invalid_arguments",
	"duplicate_id",
] as const;

export function toolRates(stats: DesktopToolCallStats): ToolRates {
	const faults = stats.faults ?? {};
	const count = (names: readonly string[]) =>
		names.reduce((sum, name) => sum + (faults[name] ?? 0), 0);
	const excluded = count(EXCLUDED_FAULTS);
	const modelFaults = count(MODEL_FAULTS);
	const emitted = stats.total - excluded;
	const dispatched = emitted - modelFaults;
	return {
		emitted,
		modelFaults,
		executionFaults: faults.execution ?? 0,
		excluded,
		validity: emitted > 0 ? (emitted - modelFaults) / emitted : null,
		executionErrorRate:
			dispatched > 0 ? (faults.execution ?? 0) / dispatched : null,
	};
}

/** Faults by name, most frequent first, for sections 7's table. */
export const faultRows = (
	stats: DesktopToolCallStats,
): { key: string; count: number }[] =>
	Object.entries(stats.faults ?? {})
		.filter(([, count]) => count > 0)
		.map(([key, count]) => ({ key, count }))
		.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

/** Section 8's rows: the recent-requests tail, newest first as received. */
export type RequestRow = {
	request_id: string;
	/** The outcome cell's state, derived from `ok` and NEVER from `outcome`. */
	state: "ok" | "failed" | "unknown";
	purpose: string;
	model: string;
	context: string;
	output: string;
	duration: string;
};

export const requestRows = (report: DesktopSessionReport): RequestRow[] =>
	report.recent.map((row) => ({
		request_id: row.request_id,
		state: row.ok === true ? "ok" : row.ok === false ? "failed" : "unknown",
		purpose: row.purpose,
		model: `${row.provider}/${row.model_id}`,
		context: formatTokens(row.context_tokens),
		output: formatTokens(row.output_tokens),
		duration: formatMs(row.duration_ms),
	}));

/**
 * The Scope disclosure's two facts: the record's own span.
 *
 * Formatted from the panel's own formatters rather than `toLocaleString`, whose
 * output depends on the machine's locale: a frame captured on one host would
 * then not be reproducible on another, and a date is not a place to discover
 * that.
 */
export function scopeSpan(report: DesktopSessionReport): {
	first: string;
	last: string;
} {
	const stamp = (ms: number | null): string => {
		if (ms === null) return "unknown";
		const at = new Date(ms);
		const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
		return `${formatDayBucket(day)} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	};
	return { first: stamp(report.first_ts_ms), last: stamp(report.last_ts_ms) };
}
