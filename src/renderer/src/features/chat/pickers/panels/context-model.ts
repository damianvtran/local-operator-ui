import { t } from "@shared/i18n";
import type { DesktopContextNumbers } from "../../../../../../shared/desktop-contract";
import type { CanonicalFrontendState } from "../../../../../../shared/desktop-session-contract";
import type { SlashOutcome } from "../use-picker-backend";
import { formatContextTokens, formatPercent, formatWindow } from "./formatters";

/**
 * `/context` — the pure decisions.
 *
 * The panel reads a ROUTED command (`sessions.command("context")`), not a
 * catalogue: the breakdown is computed on the process that holds the session,
 * so the owner's answer is the only one that can be right. What this file owns
 * is the reading of that answer — which of its shapes means "here are rows",
 * which means "the owner has no breakdown for you", and how a row becomes a bar.
 */

/** The additional fields on a provider receipt that only this panel needs. */
type CallUsage = NonNullable<CanonicalFrontendState["last_usage"]> & {
	context_tokens?: number | null;
	cache_read_tokens?: number | null;
};

export type ContextFrontend = Pick<
	CanonicalFrontendState,
	"context_tokens" | "context_window" | "context_is_estimate"
> & {
	last_usage?: (CallUsage & { cost_components?: CallUsage[] }) | null;
};

/** The block the owner returns for a routed `/context`. */
export type ContextBlock = {
	title?: string;
	/** `[label, "~12.3k"]` — ALREADY FORMATTED by the owner. */
	items?: [string, string][];
	/** Additive (§5.5): the dict those rows were built from. */
	numbers?: DesktopContextNumbers;
};

/**
 * `local_operator/session/runtime/serving.py` / `local_operator/tui/app.py`:
 * the fixed sentence for "no breakdown to give". See the docstring above for
 * why it is not localized.
 */
const CONTEXT_BREAKDOWN_UNAVAILABLE_NOTICE = "context breakdown unavailable.";

/** The block, or `null` when the outcome is not one. */
export function contextBlockOf(
	outcome: SlashOutcome | null | undefined,
): ContextBlock | null {
	if (!outcome || outcome.kind !== "block") return null;
	return outcome.data as ContextBlock;
}

/**
 * Whether the owner answered "there is no breakdown to give".
 *
 * A `notice`, not a block, and its text is the owner's own sentence. Matched on
 * the phrase rather than on a field because there is no field: the owner has
 * one notice for this case and the panel must not invent a second wording for
 * it. The panel does NOT show this text — it shows copy that says what to do
 * about it — which is why the test lives here rather than in the JSX.
 *
 * THE PHRASE IS THE SERVER'S, NEVER `t()`. `serving.py` and the TUI emit this
 * exact English sentence regardless of the UI language, so matching the
 * translated string made the answer look like a real block in `ru`/`es` and
 * the panel rendered the wrong body. Compare the wire constant; the catalogue
 * keeps the translated wording available for display elsewhere.
 */
export function isBreakdownUnavailable(
	outcome: SlashOutcome | null | undefined,
): boolean {
	return Boolean(
		outcome?.kind === "notice" &&
			outcome.text?.includes(CONTEXT_BREAKDOWN_UNAVAILABLE_NOTICE),
	);
}

/** One row of the "Next request" estimate. */
export type EstimateRow = {
	key: string;
	label: string;
	value: number;
	/** Share of the estimate's own total, or `null` when there is no total. */
	fraction: number | null;
};

/**
 * The six content rows, in the owner's order and with the owner's labels.
 *
 * The labels are the owner's, not re-invented: they are the same strings the
 * terminal prints and the same ones a user would read in the routed answer, and
 * two spellings of one row is how the two surfaces start disagreeing about what
 * a number was.
 *
 * `cache_read` and `context_window` are deliberately absent — the first is a
 * different kind of fact (an exact measurement rather than an estimate) and the
 * second is the denominator, not a row.
 */
const ESTIMATE_ROWS = (): {
	key: keyof DesktopContextNumbers;
	label: string;
}[] => [
	{
		key: "instructions",
		label: t("ui.chat.pickers.context_model.instructions"),
	},
	{
		key: "tool_inventory",
		label: t("ui.chat.pickers.context_model.tool_inventory"),
	},
	{
		key: "tool_schemas",
		label: t("ui.chat.pickers.context_model.tool_schemas"),
	},
	{ key: "environment", label: t("ui.chat.pickers.context_model.environment") },
	{
		key: "knowledge_mcp_goal",
		label: t("ui.chat.pickers.context_model.skills_mcp_goal"),
	},
	{ key: "messages", label: t("ui.chat.pickers.context_model.messages") },
];

/**
 * The estimate's rows, measured against the estimate's own total.
 *
 * Bars are shares OF THE ESTIMATE, not of the context window: the six rows sum
 * to the total, so a bar that read against the window would draw six short
 * marks and answer a different question from the one the section asks.
 */
export function estimateRows(
	numbers: DesktopContextNumbers | undefined,
): EstimateRow[] {
	if (!numbers) return [];
	const total = numbers.total;
	return ESTIMATE_ROWS().map(({ key, label }) => {
		const value = numbers[key];
		return {
			key,
			label,
			value,
			fraction: total > 0 ? value / total : null,
		};
	});
}

/** The share of the WINDOW the estimated request occupies. `null` when unknown. */
export function windowShare(
	numbers: DesktopContextNumbers | undefined,
): number | null {
	if (!numbers || !numbers.context_window) return null;
	return numbers.total / numbers.context_window;
}

/**
 * The owner's own total line, e.g. `~12.4k / 200k (6.2%)`.
 *
 * Taken VERBATIM from the block's `Total` row when it is there, so the panel
 * and the terminal print one string. When the block has no such row (an older
 * owner) the sentence is not invented: the caller renders the numbers it has.
 */
export function ownerTotalText(block: ContextBlock | null): string | null {
	const row = block?.items?.find(([label]) => label === "Total");
	return row ? row[1] : null;
}

/**
 * The pre-`numbers` fallback rows.
 *
 * Rendered as a two-column table with no bars, and NEVER parsed back into
 * numbers: `items` holds formatted strings, so recovering a magnitude from
 * `~12.4k` would make a formatter change silently move a chart.
 */
export function itemRows(block: ContextBlock | null): [string, string][] {
	return block?.items ?? [];
}

/**
 * `/context` reports the last call's read count, or zero without a receipt.
 * The frontend updates independently: only pair that count with a matching
 * call. At turn end `_aggregate_usage` sums reads across calls, so take BOTH
 * fields from its final component, never the turn totals or an earlier call.
 */
export function lastCacheRead(
	read: number | undefined,
	frontend: ContextFrontend | null,
) {
	if (read === undefined || !Number.isSafeInteger(read) || read < 0)
		return null;
	const countOnly = read > 0 ? { read, total: null, fraction: null } : null;
	const usage = frontend?.last_usage;
	let total: number | null | undefined;
	if (usage === undefined && frontend?.context_is_estimate === false) {
		// Legacy snapshots exposed only the measured gauge. Without a receipt
		// a routed zero is indistinguishable from no request at all.
		if (read === 0) return null;
		total = frontend.context_tokens;
	} else {
		const calls = usage?.cost_components;
		if (calls !== undefined && !Array.isArray(calls)) return countOnly;
		const call = calls?.length ? calls.at(-1) : usage;
		if (call?.cache_read_tokens !== read) return countOnly;
		// The live gauge can be a post-compaction estimate, or even raw input
		// tokens excluding cache. Neither can fill a gap in a provider receipt.
		total = call.context_tokens;
	}
	if (
		total == null ||
		!Number.isSafeInteger(total) ||
		total <= 0 ||
		total < read
	)
		return countOnly;
	return { read, total, fraction: read / total };
}

/** Section 1's line: the measured half, which carries the word `estimate` when it is one. */
export function headline(frontend: ContextFrontend | null): {
	value: string;
	fraction: number | null;
	estimated: boolean;
} {
	if (
		!frontend ||
		frontend.context_tokens === null ||
		!frontend.context_window
	) {
		return {
			value: t("ui.chat.pickers.context_model.not_measured"),
			fraction: null,
			estimated: false,
		};
	}
	const fraction = frontend.context_tokens / frontend.context_window;
	return {
		value: `${formatContextTokens(frontend.context_tokens)} / ${formatWindow(
			frontend.context_window,
		)} (${formatPercent(fraction)})`,
		fraction,
		estimated: frontend.context_is_estimate === true,
	};
}
