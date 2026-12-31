/**
 * The session's spend, and how well it is known.
 *
 * ONE module owns this arithmetic for the whole app. It is a port, not a
 * design, and the thing it ports is a pair of computed properties on the
 * backend's own state object:
 *
 *   - `FrontendSessionState.cumulative_cost`
 *     (`local_operator/session/frontend_state.py:1649-1658`)
 *   - `FrontendSessionState.cumulative_cost_knowledge`
 *     (`local_operator/session/frontend_state.py:1661-1670`)
 *
 * and the SPELLING rules the TUI's status band applies to the result:
 *
 *   - `format_cost` (`local_operator/tui/widgets/status_line.py:671`)
 *   - `LocalOperatorApp._spend_text` (`local_operator/tui/app.py:34769`)
 *   - `LocalOperatorApp._spend_total` (`local_operator/tui/app.py:34831`)
 *   - `LocalOperatorApp._frontend_child_costs` (`local_operator/tui/app.py:34811`)
 *   - `RESTORED_COST_PREFIX` (`local_operator/tui/app.py:369`)
 *
 * ## Why a port rather than a number on the wire
 *
 * `cumulative_cost` is a Python `@property`. Pydantic does not serialise
 * properties, so the canonical frontend state carries the four INPUTS
 * (`cumulative_parent_cost`, `child_costs`, `subagent_cost`,
 * `subagent_cost_knowledge`, `cost_knowledge`) and no total. Every surface
 * that wants the total computes it, which is why the TUI computes it too.
 *
 * ## What would make this mirror wrong
 *
 * Four edits on the Python side, in rough order of likelihood:
 *
 * 1. `cumulative_cost` changing which ledger wins. Today the switch is
 *    `subagent_cost_knowledge is not None` — the OWNER ledger when the owner
 *    reports one, the compatibility `child_costs` map otherwise, and NEVER
 *    both, because the owner ledger already includes swept work and live
 *    descendants that the per-row costs omit. Summing them double-counts.
 * 2. `cumulative_cost_knowledge` changing when a total degrades to `partial`.
 *    Today: an own-ledger `partial`/`floor` wins outright; an owner-ledger
 *    `partial` degrades the total; and an owner-ledger `unknown` degrades it
 *    only when `child_costs` is non-empty (unknown children we can see).
 * 3. `format_cost`'s magnitude thresholds (0.01, 1.0) or its decimal counts.
 * 4. `_spend_text`'s zero policy. A zero spend renders NOTHING — not
 *    `$0.0000` — because an unpriced model reaching the band as `0.0` would
 *    otherwise print a confident zero over real billed tokens, which
 *    `turn_cost` calls the more expensive of the two lies.
 *
 * A fifth: `format_cost` is spelled through `pyFixed` rather than `toFixed`,
 * because Python rounds half-to-even on the exact binary value. Real prices
 * essentially never land on a representable tie (round 1 swept 58,260 realistic
 * totals and found none), so this one is insurance rather than a live defect —
 * but the context reading next to it diverged once per 351 counts on a 32k
 * window, and one rounding rule for the strip is the only version of this that
 * stays true.
 *
 * A sixth, less obvious: `CostKnowledge` gaining a rung. `partial` and `floor`
 * both mark the figure as a floor here; a new rung would land in neither set
 * and would silently render as exact.
 *
 * The Node suite `scripts/session-status.test.mjs` asserts every rule above
 * against payloads captured from a real backend, so a drift on either side
 * fails a gate rather than shipping a wrong number.
 *
 * ## The channel branch (`spend_channels`, wire v1)
 *
 * A second, ADDITIVE path sits beside the port above: when the caller says the
 * backend advertises `features.cost_channels` and the snapshot carries the
 * published `spend_channels` object, the strip shows THAT total instead of
 * re-adding the ledgers. This is not a mirror of anything — it is the backend's
 * one arithmetic site's result, passed through — and the rules live here rather
 * than in the component so a second surface can follow them without
 * re-deriving them:
 *
 *   - `total`/`knowledge` come from the object (`total_micro`, `knowledge`).
 *     NEVER recomputed: `total_micro` already contains inference, the channel
 *     records and the children, so adding anything to it double-counts.
 *   - `text` runs the SAME ladder (`formatCost`) over `total_micro / 1e6`, with
 *     the same zero policy: nothing is fabricated for an untracked session, and
 *     money that exists but could not be sized is `$—`, never `≥$0.0000`.
 *   - `channels` carries the breakdown the tooltip renders, spelled HERE so the
 *     component renders strings rather than making arithmetic decisions.
 *   - A malformed object, or one stamped with a wire version this build does
 *     not know, falls back to the legacy port — the legacy fields keep their
 *     inference-only meaning on every backend, so that answer is always true.
 *
 * The gate is the CALLER's `features.cost_channels >= 1`, passed in as
 * `options.costChannels`: a backend that does not advertise the capability has
 * not promised the object's semantics even if an object appears, so the
 * failure direction is legacy, never the channel branch.
 */

import type { CloudSessionCost } from "@shared/cloud-types";
import { t } from "@shared/i18n";
import type {
	CanonicalFrontendState,
	CanonicalSpendBreakdownEntry,
	CanonicalSpendChannelRow,
	CanonicalSpendChannels,
	CanonicalSpendVocabulary,
} from "../../../../../shared/desktop-session-contract";
import { pyFixed } from "./fixed-point";

/**
 * `local_operator/session/frontend_state.py:787` `CostKnowledge`.
 *
 * Modelled as a string union rather than an enum because the wire carries the
 * StrEnum's VALUE, and a value this app does not recognise (a future rung)
 * must degrade rather than crash — see `isFloorKnowledge`.
 */
export type CostKnowledge = "unknown" | "exact" | "partial" | "floor";

/** The mark `_spend_text` prefixes to a figure that is a floor, not a total. */
export const FLOOR_MARK = "\u2265";

/**
 * What the band says when tokens were billed at a price nobody could resolve.
 *
 * `local_operator/tui/app.py:7703` writes `"$—"` when the turn reports usage
 * and `cumulative_cost` is `None`. Distinct from "no spend to show": the
 * session DID spend, and the app cannot say how much.
 */
export const UNPRICEABLE_TEXT = "$\u2014";

/** The four accounting fields this module reads, as the wire delivers them. */
export type SessionCostInput = Pick<
	CanonicalFrontendState,
	| "cumulative_parent_cost"
	| "child_costs"
	| "subagent_cost"
	| "subagent_cost_knowledge"
	| "cost_knowledge"
	| "spend_channels"
>;

/** What a turn reported when it billed tokens; see `sessionCost`'s `usage`. */
export type SessionCostUsage = {
	input_tokens?: number | null;
	output_tokens?: number | null;
} | null;

/**
 * How the strip's caller gates the channel branch.
 *
 * `costChannels` is `(capabilities.features.cost_channels ?? 0) >= 1` from the
 * desktop capability read — a boolean rather than the capability object because
 * this module must stay pure (the Node suite bundles it with no window and no
 * query client). Absent/false means the legacy path, which is also what an old
 * server gets: the field would be missing there anyway, and this gate makes the
 * direction of a HALF-upgraded pair (capability present, field not yet) legacy
 * as well.
 */
export type SessionCostOptions = {
	costChannels?: boolean;
};

/**
 * The cue the spend figure carries when the ledger was not tracking.
 *
 * The tracked=false disclosure used to live only in the tooltip, which touch
 * users and the mini view never open (design round 1, D7): the chip read
 * `$0.900`, identical to a fully tracked session. The mark is one character at
 * the end of the figure, and the tooltip's mandatory sentence is its
 * explanation.
 */
export const UNTRACKED_CUE = "*";

export type SessionCost = {
	/** `cumulative_cost`: parent plus children, or null when neither is known. */
	total: number | null;
	/** `cumulative_cost_knowledge`, defaulted to `unknown` on a malformed wire. */
	knowledge: CostKnowledge;
	/** True when `knowledge` marks the total as a lower bound (`partial`/`floor`). */
	isFloor: boolean;
	/**
	 * What the band prints, mark included. `""` when there is nothing to show,
	 * which is `_spend_text`'s zero and null policy in one value — every caller
	 * hides the segment on the same test rather than each inventing its own.
	 */
	text: string;
	/**
	 * The published channel object's reading, present exactly when the channel
	 * branch produced the figure (capability on AND a usable v1 object).
	 * `undefined` on the legacy path — the strip then renders no breakdown, and
	 * nothing may be inferred from the absence: legacy backends simply have no
	 * channel story to tell, and the tooltip already says what it can.
	 */
	channels?: SpendChannelsReading;
	/** Separate infrastructure charge. The underlying runner receipt is immutable. */
	compute?: {
		amount: string;
		basis: "estimated" | "billed";
		funding: FundingRow[];
		runnerAmount: string;
	};
};

/**
 * The published channels object as a reading the strip can render.
 *
 * Spelled here, beside the arithmetic, for the reason `formatCost` is exported
 * rather than re-derived at each surface: the summary line and the row lines
 * ARE the reading, and two spellings of one number is the drift this module
 * exists to prevent.
 */
export type SpendChannelsReading = {
	/** The object's own `tracked`: false = "channels not tracked" (say so). */
	tracked: boolean;
	/** The grand total, integer micro-USD, exactly as published. */
	totalMicro: number;
	knowledge: CostKnowledge;
	/** Empty when neither generation published a reconcilable split. */
	funding: FundingRow[];
	/** Included tools subtotal; null is unpriced, undefined means no line. */
	toolsAmount?: string | null;
	/** Non-zero money buckets, in the contract's order (`by_basis`). */
	byBasis: Array<{ basis: string; micro: number }>;
	/**
	 * `by_basis.not_tracked_micro` — the published micro-USD amount whose
	 * billing basis is not tracked yet (the session's own inference pre-PR-3
	 * plus the children bundle). ADDITIVE on v1: an absent key reads as 0, and
	 * the composition line then says the count without a money clause. Never
	 * derived here — the round-2 review's MAJOR: the summary used to SUM
	 * inference row amounts for this figure, which no UI may do.
	 */
	notTrackedMicro: number;
	/** The `not_tracked_calls` COUNT — records with no trackable basis. */
	notTrackedCalls: number;
	/**
	 * `children.total_micro` (published), or null when the block is absent —
	 * rendered as the share of the not-tracked money that is subagent sessions.
	 */
	childrenMicro: number | null;
	/** Published child payment split; null preserves older producers. */
	childrenByBasis: Array<{ basis: string; micro: number }> | null;
	/** The children block's own rung; decides the remainder's floor mark. */
	childrenKnowledge: CostKnowledge;
	/** One entry per published row, spelled (see `ChannelBreakdownRow`). */
	rows: ChannelBreakdownRow[];
	/**
	 * Rows the wire sent that this build could not read (non-object entries),
	 * dropped by the same filter every reader shares. The panel uses it to say
	 * "could not be read" rather than "no rows" when a malformed row would
	 * otherwise leave an empty table under a nonzero total (QA round 2, Q6).
	 */
	rowsDropped: number;
	/**
	 * The published breakdown, display-ready: the two reconcilable partitions
	 * of `totalMicro` (ADDITIVE on v1). `null` = an old producer, which is not
	 * an empty split: the strip then renders today's rows-only body.
	 */
	breakdown: {
		byAgent: ChannelBreakdownEntryRow[];
		bySource: ChannelBreakdownEntryRow[];
	} | null;
	/**
	 * The published vocabulary, or `null` on an object that predates it. The
	 * words above were spelled through it when it is present; when it is not,
	 * they came from this module's own maps — the one boundary of "a future
	 * channel renders with zero UI edits" (§5.2 of the design).
	 */
	vocabulary: CanonicalSpendVocabulary | null;
	/**
	 * The explanatory note lines: the `note` of every noted basis whose money
	 * is present, once per distinct spelling (§6.2). Subscription money puts
	 * one here; paygo-only sessions put none — nothing renders, which is the
	 * pass an API-key user must get.
	 */
	notes: string[];
};

/**
 * One published row as the surfaces render it.
 *
 * `name`/`amount`/`basis` are display strings (the money already through the
 * caller's ladder in the strip's reading). `channel`/`amountMicro`/`floor`
 * exist for the SUMMARY's floor test and the panel's row marks: a remainder
 * built from floored inference money (or a floored children block) carries
 * the surface's lower-bound mark, so the composition line and the row that
 * feeds it cannot disagree about which is the lower bound.
 */
export type ChannelBreakdownRow = {
	/** `Inference · anthropic/claude-sonnet-5-5`; see `channelRowName`. */
	name: string;
	/** `$0.900` / `≥$0.053` / `price unknown` — never a fabricated `$0.0000`. */
	amount: string;
	/**
	 * The row's basis words, capitalised (`Billed`, `API-equivalent`,
	 * `Estimated`), or `""` when the row has none to state.
	 */
	basis: string;
	/** The wire channel word; `inference` marks the PR-3 placeholder rows. */
	channel: string;
	/** The published integer, or null (null is a count, never money). */
	amountMicro: number | null;
	/** `partial`/`floor` knowledge: the row's amount is a lower bound. */
	floor: boolean;
};

/**
 * One breakdown entry as the strip renders it: the `ChannelBreakdownRow` shape
 * plus the entry's markers string.
 *
 * The difference from a record row is where the words come from: a row's basis
 * is spelled by this module, an entry's `markers` come from the published
 * `vocabulary.bases[].marker` (§6.1), joined `" · "` with the first character
 * capitalised — core names the entry's own categories, so a new basis renders
 * without a UI edit. `basis` carries the same string so the entry renders
 * through the same markup as a record row; `markers` is the name the strip
 * reads. `amountMicro`/`floor` exist for the surface's own marks, never for
 * re-summing: `combine()` is the one arithmetic site.
 */
export type ChannelBreakdownEntryRow = ChannelBreakdownRow & {
	/** The entry's distinct basis markers, e.g. `Billed · Estimated`. */
	markers: string;
};

/** Coerce a wire number, treating a non-finite or absent value as unknown. */
function finite(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * `_frontend_child_costs` (`tui/app.py:34811`).
 *
 * The owner ledger is fed to the total as a SINGLE contribution and never
 * alongside the compatibility row costs, which omit swept work and live
 * descendants. Note this returns the owner's `subagent_cost` when the owner
 * reports knowledge AT ALL, including `unknown` — `is not None` is the switch,
 * exactly as in Python, because an owner that says "I do not know what my
 * children cost" is still the authority on the question.
 */
function childTotal(state: SessionCostInput): number | null {
	if (state.subagent_cost_knowledge != null) return finite(state.subagent_cost);
	const rows = state.child_costs;
	if (!rows) return null;
	const values = Object.values(rows).filter(
		(value): value is number =>
			typeof value === "number" && Number.isFinite(value),
	);
	// `sum(self.child_costs.values()) if self.child_costs else None`: an EMPTY
	// map is "no children", not "children cost zero". The distinction survives
	// into the total, where zero children plus a null parent is null rather
	// than 0.0 — which is what keeps a fresh session's segment absent.
	return values.length > 0 ? values.reduce((a, b) => a + b, 0) : null;
}

/** True for the two rungs that mark a figure as a lower bound. */
function isFloorKnowledge(knowledge: CostKnowledge): boolean {
	// `_apply_frontend_state`: `knowledge in {"floor", "partial"}`.
	return knowledge === "floor" || knowledge === "partial";
}

/**
 * Normalise a wire value to a rung this app knows, or `unknown`.
 *
 * Exported because every reader of a knowledge field must degrade a future
 * rung the same way — the analytics panel's By-channel section reads rows of
 * the same object and a second copy of this coercion is how two surfaces come
 * to disagree about one figure's honesty.
 */
export function rung(value: unknown): CostKnowledge {
	return value === "exact" || value === "partial" || value === "floor"
		? value
		: "unknown";
}

/**
 * `format_cost` (`status_line.py:671`): `$0.0021` under a cent, `$0.123` under
 * a dollar, `$1.23` above.
 *
 * Exported because the picker surfaces a cost too and two roundings of one
 * number is exactly the drift `CONTEXT_FORMS` exists to prevent on the other
 * reading.
 */
export function formatCost(cost: number): string {
	if (cost < 0.01) return `$${pyFixed(cost, 4)}`;
	if (cost < 1.0) return `$${pyFixed(cost, 3)}`;
	return `$${pyFixed(cost, 2)}`;
}

/* ---- channels: the published object, as the strip renders it ------------ */

const EXTRA_DECIMAL_ZEROS = /(\.\d{2,}?)0+$/;

/**
 * Integer micro-USD through the module's ONE dollar ladder.
 *
 * Deliberately not a new formatter: the wire's `total_micro` and the legacy
 * `cumulative_cost` must agree to the cent on the same session (the parity
 * tests pin that), and a second ladder is how two surfaces start disagreeing.
 * The division happens HERE, at the display edge, never in arithmetic.
 */
export function microUsdText(micro: number, precise = false): string {
	// An individual take can cost a fraction of a cent; keep every reported
	// digit so itemized receipts add up. Session totals retain the TUI ladder.
	if (precise)
		return `$${pyFixed(micro / 1_000_000, 6).replace(EXTRA_DECIMAL_ZEROS, "$1")}`;
	// A priced, non-zero record must not look free below the last display rung.
	if (micro > 0 && micro < 100) return `$${pyFixed(micro / 1_000_000, 6)}`;
	return formatCost(micro / 1_000_000);
}

// Display in funding order, not by provider or the order in which calls ran.
export const FUNDING_SOURCES = [
	"subscription",
	"extra_credits",
	"api_key",
	"usage_based",
	"billed",
	"estimated",
	"not_tracked",
] as const;
export type FundingSource = (typeof FUNDING_SOURCES)[number];
type FundingRow = { source: FundingSource; micro: number; amount: string };

// The tree-wide subtotal cannot be recovered from the displayed rows: they
// can omit child services or roll several activities into an overflow group.
// Ignore malformed additions without losing the independently valid total.
function toolsAmount({ tools, total_micro }: CanonicalSpendChannels) {
	if (!tools || typeof tools !== "object" || Array.isArray(tools)) return;
	const { amount_micro: micro, knowledge } = tools;
	if (micro === null) return knowledge === "unknown" ? null : undefined;
	if (
		!Number.isSafeInteger(micro) ||
		micro < 0 ||
		micro > total_micro ||
		rung(knowledge) === "unknown"
	)
		return;
	// An exact zero is free. With incomplete pricing, zero is no useful floor.
	const floor = isFloorKnowledge(knowledge);
	if (micro === 0) return floor ? null : undefined;
	return `${floor ? FLOOR_MARK : ""}${microUsdText(micro)}`;
}

/**
 * Validate the split against the published total; never use the split to
 * compute that total. A corrupt or newer split must not partially attribute
 * money. Fall back to the old, coarser categories as a unit, never combine
 * them with the new ones (and never count not_tracked_calls as money).
 */
function fundingRows(spend: CanonicalSpendChannels): FundingRow[] {
	const { by_basis, by_funding, total_micro } = spend;
	const split = (buckets: Record<string, number> | undefined) => {
		if (!buckets || typeof buckets !== "object" || Array.isArray(buckets))
			return null;
		const keys = Object.keys(buckets);
		if (keys.some((key) => !FUNDING_SOURCES.some((source) => source === key)))
			return null;
		let sum = 0;
		const rows: FundingRow[] = [];
		for (const source of FUNDING_SOURCES) {
			if (!keys.includes(source)) continue;
			const micro = buckets[source];
			if (!Number.isSafeInteger(micro) || micro < 0) return null;
			if (micro === 0) continue;
			sum += micro;
			rows.push({ source, micro, amount: microUsdText(micro) });
		}
		return sum === total_micro ? rows : null;
	};
	return (
		split(by_funding) ??
		split({
			subscription: by_basis?.subscription_api_equivalent ?? 0,
			billed: by_basis?.billed ?? 0,
			estimated: by_basis?.estimated ?? 0,
			not_tracked: by_basis?.not_tracked_micro ?? 0,
		}) ??
		[]
	);
}

/**
 * The wire's basis spellings as words — the OLD-PRODUCER fallback vocabulary.
 *
 * These maps are consulted ONLY for objects that carry no `vocabulary` of
 * their own (objects cut before the schema grew one): when the backend
 * publishes its vocabulary, that is the vocabulary, and an unknown spelling
 * echoes itself rather than borrowing a word from here — the echo cannot
 * claim a subscription (design §5.2/§5.1).
 *
 * `subscription_api_equivalent` is the one word that MUST NOT be shortened to
 * "subscription": the number beside it is the published API price of what a
 * plan funded, and "subscription" alone would read as money charged to the
 * plan.
 */
const basisWord = (basis: string): string | undefined => {
	switch (basis) {
		case "billed":
			return t("ui.chat.session_spend.basis.billed");
		case "subscription_api_equivalent":
			return t("ui.chat.session_spend.basis.included");
		case "estimated":
			return t("ui.chat.session_spend.basis.estimated");
		case "not_tracked":
			return t("ui.chat.session_spend.basis.not_tracked");
		default:
			return undefined;
	}
};

/**
 * The vocabulary's mid-label word for a spelling, or null when it states none.
 *
 * Read defensively field by field: this is a wire object, and a published
 * entry missing its `label` must degrade rather than throw.
 */
function publishedBasisLabel(
	vocabulary: CanonicalSpendVocabulary | null,
	basis: string,
): string | null {
	const label = vocabulary?.bases?.[basis]?.label;
	return typeof label === "string" && label ? label : null;
}

/** The vocabulary's compact marker for a spelling, or null when it states none. */
function publishedBasisMarker(
	vocabulary: CanonicalSpendVocabulary | null,
	basis: string,
): string | null {
	const marker = vocabulary?.bases?.[basis]?.marker;
	return typeof marker === "string" && marker ? marker : null;
}

/**
 * The vocabulary's explanatory sentence for a spelling, or null.
 *
 * The `note` is omitted (or null) when the basis has nothing to explain, which
 * is the paygo case: `billed` and `estimated` carry no note at all.
 */
function publishedBasisNote(
	vocabulary: CanonicalSpendVocabulary | null,
	basis: string,
): string | null {
	const note = vocabulary?.bases?.[basis]?.note;
	return typeof note === "string" && note ? note : null;
}

/**
 * The wire basis spelling as its display word; an unknown word passes through.
 *
 * The mid-label spelling (`estimated`, `API-equivalent`), which the strip's row
 * suffixes and the analytics panel's columns both build on; a sentence or a
 * line that needs a capital prefixes it itself.
 *
 * META-FIRST: when the object publishes a vocabulary, its word wins; a
 * spelling the vocabulary does not name echoes itself (the same fallback core
 * applies), because guessing from this module's old map could claim a
 * subscription core never published. Without a vocabulary the old map IS the
 * vocabulary that applied.
 */
export function channelBasisLabel(
	basis: string,
	vocabulary: CanonicalSpendVocabulary | null = null,
): string {
	const published = publishedBasisLabel(vocabulary, basis);
	if (published) return published;
	if (vocabulary) return basis;
	return basisWord(basis) ?? basis;
}

/** Capitalise a wire word for the start of a label (`inference` -> `Inference`). */
function capitalise(word: string): string {
	return word ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

/**
 * Channel words that are not a capitalised string: the two voice acronyms.
 *
 * `Tts` is not a word anyone writes; the backend's own channel names are
 * `tts`/`stt` and every surface that prints them prints the acronym. Kept
 * beside `capitalise` so a future channel word with the same problem has one
 * place to land — and consulted only without a published vocabulary, the same
 * rule `channelBasisLabel` keeps: a registered channel arrives with core's own
 * label.
 */
const CHANNEL_WORDS: Record<string, string> = { tts: "TTS", stt: "STT" };

/**
 * The channel's display word, for the row label.
 *
 * META-FIRST like `channelBasisLabel`: a published vocabulary's label wins; a
 * channel it does not name is capitalised (core's own fallback), and without a
 * vocabulary the legacy acronym map applies.
 */
export function channelWord(
	channel: string,
	vocabulary: CanonicalSpendVocabulary | null = null,
): string {
	const published = vocabulary?.channels?.[channel]?.label;
	if (typeof published === "string" && published) return published;
	if (vocabulary) return capitalise(channel);
	return CHANNEL_WORDS[channel] ?? capitalise(channel);
}

/**
 * Whether `value` is a `spend_channels` object this build may render.
 *
 * Strict on the load-bearing members (version 1, a boolean `tracked`, an
 * INTEGER `total_micro`, an array of rows) and tolerant about nothing else —
 * every other member is read defensively at its own site. A future wire
 * version fails here on purpose: the design says an unknown version renders
 * the legacy view, and the legacy fields stay true on every backend.
 *
 * Exported because the analytics panel's By-channel section reads the SAME
 * object and must refuse it by the same rule — two version checks that could
 * disagree is the drift this module's docblock is about.
 */
export function spendChannelsUsable(
	value: unknown,
): value is CanonicalSpendChannels {
	if (typeof value !== "object" || value === null) return false;
	const object = value as Partial<CanonicalSpendChannels>;
	return (
		object.version === 1 &&
		typeof object.tracked === "boolean" &&
		typeof object.total_micro === "number" &&
		Number.isSafeInteger(object.total_micro) &&
		object.total_micro >= 0 &&
		Array.isArray(object.rows)
	);
}

/** The row's own name for its money: channel plus the serving identity. */
export function channelRowName(
	row: CanonicalSpendChannelRow,
	vocabulary: CanonicalSpendVocabulary | null = null,
): string {
	const channel =
		typeof row.channel === "string" && row.channel ? row.channel : "other";
	const label = typeof row.label === "string" ? row.label.trim() : "";
	const provider = typeof row.provider === "string" ? row.provider : "";
	const model = typeof row.model === "string" ? row.model : "";
	/*
	 * The inference bucket key when there is one (`label`), else the identity
	 * pair. A `provider/model` join only when both halves exist: `deepseek:read`
	 * and `tavily` are one half each, and `/` with an empty side would invent a
	 * slash nobody sent.
	 */
	const identity =
		label || (provider && model ? `${provider}/${model}` : provider || model);
	const word = channelWord(channel, vocabulary);
	return identity ? `${word} · ${identity}` : word;
}

/**
 * The words a record with no stated amount is called, one site.
 *
 * Settled between the surfaces in round 1 (design D2): the wire calls it
 * unknown, "not tracked" is the session-level state and nothing else, and the
 * panel and the strip print the same two words rather than each inventing
 * one.
 */
export const priceUnknownText = (): string =>
	t("ui.chat.session_spend.price_unknown");

/**
 * One row's amount, mark included: `$0.90`, `≥$0.053`, or the words `price
 * unknown`.
 *
 * `null` never becomes a number and never becomes `$0.0000`: the wire's own
 * rule (`None` means unknown, never zero) restated at the last place it could
 * be violated. The words are NOT "not tracked" — that phrase belongs to the
 * session-level state, and reusing it here put three meanings on one string
 * (design round 1, D2). `knowledge`'s `partial`/`floor` on the row rides the
 * same `≥` the headline uses, because a group with unsized members is a lower
 * bound.
 */
function rowAmountText(row: CanonicalSpendChannelRow): {
	text: string;
	unknown: boolean;
} {
	const amount =
		typeof row.amount_micro === "number" && Number.isFinite(row.amount_micro)
			? row.amount_micro
			: null;
	if (amount === null) return { text: priceUnknownText(), unknown: true };
	const floor = isFloorKnowledge(rung(row.knowledge));
	return {
		text: `${floor ? FLOOR_MARK : ""}${microUsdText(amount, row.channel === "stt")}`,
		unknown: false,
	};
}

/**
 * One row's basis words: `estimated`, `API-equivalent`, `billed`.
 *
 * `not_tracked` is deliberately NOT a row word when the row has a stated
 * amount: alongside a money basis it means "part of this group is unsized",
 * and that fact is already carried by the `≥` mark and the summary line's
 * count. Alone (the inference placeholder until the backend's basis columns
 * land), it would sit next to a figure that IS sized and read as if the figure
 * were not — so it is left to the summary count there too. An unreleased word
 * passes through as the backend spelled it.
 *
 * Exported (with `channelWord` and `channelRowName`) because the analytics
 * panel's By-channel table names the same rows; ONE site spells the
 * vocabulary, and the two surfaces differ only in their money ladders, which
 * the design deliberately does not unify.
 */
export function channelBasisWords(
	bases: readonly string[],
	vocabulary: CanonicalSpendVocabulary | null = null,
): string[] {
	return [
		...new Set(
			bases
				.filter((basis): basis is string => typeof basis === "string")
				.filter((basis) => basis !== "not_tracked")
				.map((basis) => capitalise(channelBasisLabel(basis, vocabulary))),
		),
	];
}

/** Older producers expose children separately, without a by-agent breakdown. */
export function childAmount(reading: SpendChannelsReading): string | null {
	if (reading.childrenMicro === null || reading.childrenMicro <= 0) return null;
	return `${isFloorKnowledge(reading.childrenKnowledge) ? FLOOR_MARK : ""}${microUsdText(reading.childrenMicro)}`;
}

/** Child provenance is published separately: never infer it from the parent rows. */
export function childBasisLine(reading: SpendChannelsReading): string | null {
	const amount = childAmount(reading);
	if (!amount) return null;
	const bases = reading.childrenByBasis;
	const words = bases?.map(({ basis }) =>
		basis === "not_tracked_micro" || basis === "not_tracked"
			? t("ui.chat.session_spend.untracked_basis")
			: basis === "subscription_api_equivalent" &&
					!/api-equivalent/i.test(channelBasisLabel(basis, reading.vocabulary))
				? t("ui.chat.session_spend.api_equivalent_labelled", {
						label: capitalise(channelBasisLabel(basis, reading.vocabulary)),
					})
				: capitalise(channelBasisLabel(basis, reading.vocabulary)),
	);
	return t("ui.chat.session_spend.child_line", {
		amount,
		bases: words?.length
			? words.join(" · ")
			: bases === null
				? t("ui.chat.session_spend.untracked_basis")
				: t("ui.chat.session_spend.basis_unavailable"),
	});
}

/** One published row as a `ChannelBreakdownRow`. */
function channelRow(
	row: CanonicalSpendChannelRow,
	vocabulary: CanonicalSpendVocabulary | null = null,
): ChannelBreakdownRow {
	const amount = rowAmountText(row);
	const bases = Array.isArray(row.basis)
		? row.basis.filter((basis): basis is string => typeof basis === "string")
		: [];
	return {
		name: channelRowName(row, vocabulary),
		amount: amount.text,
		basis: amount.unknown
			? ""
			: channelBasisWords(bases, vocabulary).join(" · "),
		channel:
			typeof row.channel === "string" && row.channel ? row.channel : "other",
		amountMicro:
			typeof row.amount_micro === "number" && Number.isFinite(row.amount_micro)
				? row.amount_micro
				: null,
		floor: isFloorKnowledge(rung(row.knowledge)),
	};
}

/**
 * One breakdown entry's markers: its distinct bases through the published
 * `vocabulary.bases[].marker`, joined `" · "` — `Billed`, `estimated`,
 * `API-equivalent · subscription` — with the first character capitalised.
 *
 * Per-entry basis honesty (§6.1): the marker is the entry's OWN basis set, so a
 * plan-funded category says so on its own line rather than borrowing the
 * session-level clause. `not_tracked` is suppressed when the entry carries a
 * stated amount — the same rule the rows apply, for the same reason: beside
 * money it means "part of this group is unsized", which the `≥` mark and the
 * summary count already carry. It survives when nothing is stated, where "not
 * tracked" is the honest reading of the money itself.
 *
 * Join-then-capitalise (not capitalise each marker): a marker is a phrase
 * (`API-equivalent · subscription`), and re-casing inside one would split a
 * word core published whole.
 */
function channelBasisMarkers(
	bases: readonly string[],
	vocabulary: CanonicalSpendVocabulary | null,
	stated: boolean,
): string {
	const markers = [
		...new Set(
			bases
				.filter((basis): basis is string => typeof basis === "string")
				.filter((basis) => !(stated && basis === "not_tracked"))
				.map(
					(basis) =>
						publishedBasisMarker(vocabulary, basis) ??
						(basis === "subscription_api_equivalent" && !vocabulary
							? t("ui.chat.session_spend.included_api_equivalent")
							: channelBasisLabel(basis, vocabulary)),
				),
		),
	];
	return capitalise(markers.join(" · "));
}

/**
 * One breakdown entry as a `ChannelBreakdownEntryRow`.
 *
 * `label` prints verbatim (the backend's display word — the same discipline as
 * the composition line's words); the money reads through the SAME ladder as
 * record rows, with `null` as `price unknown` and a lower-bound mark for
 * `partial`/`floor` knowledge — never a fabricated `$0.0000`, and never a
 * re-derivation: the amount is the published entry's own.
 */
function breakdownRow(
	entry: CanonicalSpendBreakdownEntry,
	vocabulary: CanonicalSpendVocabulary | null,
	money: (micro: number) => string,
): ChannelBreakdownEntryRow {
	const amountMicro =
		typeof entry.amount_micro === "number" &&
		Number.isFinite(entry.amount_micro)
			? entry.amount_micro
			: null;
	const floor = isFloorKnowledge(rung(entry.knowledge));
	const markers = channelBasisMarkers(
		Array.isArray(entry.bases) ? entry.bases : [],
		vocabulary,
		amountMicro !== null,
	);
	return {
		name: entry.label,
		amount:
			amountMicro === null
				? priceUnknownText()
				: `${floor ? FLOOR_MARK : ""}${money(amountMicro)}`,
		basis: markers,
		markers,
		channel: entry.id,
		amountMicro,
		floor,
	};
}

/**
 * The entries of one partition that this build can render, others dropped.
 *
 * A non-object (the `rows: [null]` shape the wire may break into) or an entry
 * missing the two fields its row is built from — a non-empty `id` and `label`
 * — is dropped like a malformed row, and the rest of the body stands: an entry
 * whose name cannot be printed must not sit in the list under a name of "".
 * Every other field is read defensively at its use site.
 */
function breakdownEntries(value: unknown): CanonicalSpendBreakdownEntry[] {
	if (!Array.isArray(value)) return [];
	return value.filter(
		(entry): entry is CanonicalSpendBreakdownEntry =>
			Boolean(entry) &&
			typeof entry === "object" &&
			typeof (entry as CanonicalSpendBreakdownEntry).id === "string" &&
			(entry as CanonicalSpendBreakdownEntry).id !== "" &&
			typeof (entry as CanonicalSpendBreakdownEntry).label === "string" &&
			(entry as CanonicalSpendBreakdownEntry).label !== "",
	);
}

/**
 * The explanatory note lines: one per distinct noted basis whose money is
 * present (§6.2).
 *
 * "Money present" is the spelling in a nonzero `by_basis` bucket, or among an
 * entry's bases where the entry's amount is stated and nonzero. A `null`
 * amount is NOT money present: a subscription note over unsized records would
 * claim a class the money cannot be checked against. Order: the by-basis
 * buckets first (contract order), then the entries in published order —
 * deterministic, and stable across renders.
 */
function noteLines(
	vocabulary: CanonicalSpendVocabulary | null,
	byBasis: SpendChannelsReading["byBasis"],
	entries: CanonicalSpendBreakdownEntry[],
): string[] {
	if (!vocabulary) return [];
	const notes: string[] = [];
	const seen = new Set<string>();
	const noteFor = (basis: string, money: boolean): void => {
		if (!money || seen.has(basis)) return;
		const note = publishedBasisNote(vocabulary, basis);
		if (!note) return;
		seen.add(basis);
		notes.push(note);
	};
	for (const bucket of byBasis) noteFor(bucket.basis, bucket.micro !== 0);
	for (const entry of entries) {
		const money =
			typeof entry.amount_micro === "number" &&
			Number.isFinite(entry.amount_micro) &&
			entry.amount_micro !== 0;
		for (const basis of Array.isArray(entry.bases) ? entry.bases : []) {
			if (typeof basis === "string") noteFor(basis, money);
		}
	}
	return notes;
}

/**
 * The published object as a `SpendChannelsReading`, or `null` when it is not
 * one this build can render (the caller then keeps the legacy path).
 *
 * Exported because the analytics panel's By-channel section reads the SAME
 * object and must refuse it by the same rule — two version checks that could
 * disagree is the drift this module's docblock is about — and because the
 * section's composition line is built from this reading by the same builders
 * the strip uses.
 */
export function channelsReading(value: unknown): SpendChannelsReading | null {
	if (!spendChannelsUsable(value)) return null;
	const rawBasis = value.by_basis;
	const byBasis: SpendChannelsReading["byBasis"] = [];
	let notTrackedCalls = 0;
	let notTrackedMicro = 0;
	if (rawBasis && typeof rawBasis === "object") {
		for (const [basis, bucket] of Object.entries(rawBasis)) {
			if (typeof bucket !== "number" || !Number.isFinite(bucket)) continue;
			if (basis === "not_tracked_calls") {
				notTrackedCalls = Math.max(0, Math.trunc(bucket));
				continue;
			}
			if (basis === "not_tracked_micro") {
				/* The published remainder — read, never derived. Absent (an older
				 * producer) stays 0 and the summary says the count without money. */
				notTrackedMicro = Math.max(0, Math.trunc(bucket));
				continue;
			}
			/* Zero buckets are left out of the summary: "Billed $0.0000" is a
			 * claim the line does not need to make, and the absent bucket is
			 * stated by the count beside the ones that are there. */
			if (bucket !== 0) byBasis.push({ basis, micro: bucket });
		}
	}
	const rows = value.rows.filter(
		(row): row is CanonicalSpendChannelRow =>
			Boolean(row) && typeof row === "object",
	);
	const children = value.children;
	/*
	 * The ADDITIVE sections (wire v1): the vocabulary the words above were
	 * spelled through, and the breakdown entries. Absence is an old producer —
	 * NOT an empty split (the strip must keep rendering today's body), so the
	 * presence of the key decides.
	 */
	const vocabulary =
		value.vocabulary && typeof value.vocabulary === "object"
			? value.vocabulary
			: null;
	const rawBreakdown =
		value.breakdown && typeof value.breakdown === "object"
			? value.breakdown
			: null;
	const agentEntries = rawBreakdown
		? breakdownEntries(rawBreakdown.by_agent)
		: [];
	const sourceEntries = rawBreakdown
		? breakdownEntries(rawBreakdown.by_source)
		: [];
	return {
		tracked: value.tracked,
		totalMicro: value.total_micro,
		knowledge: rung(value.knowledge),
		byBasis,
		funding: fundingRows(value),
		toolsAmount: toolsAmount(value),
		notTrackedMicro,
		notTrackedCalls,
		childrenMicro:
			children && typeof children === "object"
				? finite(children.total_micro)
				: null,
		childrenByBasis:
			children?.by_basis && typeof children.by_basis === "object"
				? Object.entries(children.by_basis)
						.filter(
							(entry): entry is [string, number] =>
								typeof entry[1] === "number" &&
								Number.isFinite(entry[1]) &&
								entry[1] > 0 &&
								entry[0] !== "not_tracked_calls",
						)
						.map(([basis, micro]) => ({ basis, micro }))
				: null,
		childrenKnowledge:
			children && typeof children === "object"
				? rung(children.knowledge)
				: "unknown",
		rows: rows.map((row) => channelRow(row, vocabulary)),
		rowsDropped: value.rows.length - rows.length,
		breakdown: rawBreakdown
			? {
					byAgent: agentEntries.map((entry) =>
						breakdownRow(entry, vocabulary, microUsdText),
					),
					bySource: sourceEntries.map((entry) =>
						breakdownRow(entry, vocabulary, microUsdText),
					),
				}
			: null,
		vocabulary,
		notes: noteLines(vocabulary, byBasis, [...agentEntries, ...sourceEntries]),
	};
}

/**
 * The composition line — the figure's parts in one place a reader can add up:
 *
 *   `Billed $0.053 · API-equivalent $0.053 · Estimated $0.010 · $0.900
 *    without a tracked basis yet · 1 record without a price`
 *
 * or `null` when nothing is stated. The rules:
 *
 * - The money buckets keep billed, plan-funded and estimated money apart (the
 *   contract's `by_basis`).
 * - The not-tracked money comes from the PUBLISHED `not_tracked_micro`, never
 *   from summing rows: round 2's review reproduced a two-inference-row
 *   payload whose client-side sum printed a figure that appears nowhere on
 *   the wire, and the backend now publishes the amount so no UI re-sums it
 *   (`channel_spend.py`: the backend's `combine()` is the one arithmetic
 *   site). An absent key — an older producer — prints the count with NO money
 *   clause.
 * - The clause names the children share inside it — `(… subagent sessions)` —
 *   because `not_tracked_micro` already INCLUDES the children bundle ("the
 *   session's own inference plus the children bundle"): a free-standing part
 *   would read as an extra summand and break the very reconciliation this
 *   line exists for.
 * - The remainder carries the surface's lower-bound mark when the money it is
 *   built from is a lower bound — a floored inference row or a floored
 *   children block — so the line cannot say `$X` where the row it aggregates
 *   says `≥$X` (round 2, MINOR-2).
 * - The count gets a noun, and it is withheld for a tracked=false session,
 *   whose sentence already scopes the figure (round 1, D2).
 *
 * `money` is the caller's ladder (the strip's and the panel's differ by the
 * design's own deferral), `markFloor` the caller's lower-bound register — the
 * strip prefixes `≥` like the band, the panel suffixes `+` like the TUI's
 * table cells (`analytics_panel.py` `_cost_cell`) — and the COMPOSITION is
 * one site, which is what the panel's shared use of this function buys.
 */
export function channelSummaryLine(
	reading: SpendChannelsReading,
	money: (micro: number) => string,
	markFloor: (text: string) => string,
): string | null {
	const unstated =
		reading.knowledge === "unknown" ||
		(reading.totalMicro === 0 && reading.knowledge !== "exact");
	const total = unstated
		? priceUnknownText()
		: reading.knowledge === "exact"
			? money(reading.totalMicro)
			: markFloor(money(reading.totalMicro));
	const parts = [
		t("ui.chat.session_spend.summary.total", { total }),
		...reading.byBasis.map((bucket) =>
			t(
				bucket.basis === "subscription_api_equivalent" &&
					!/api-equivalent/i.test(
						channelBasisLabel(bucket.basis, reading.vocabulary),
					)
					? "ui.chat.session_spend.summary.basis_amount_api_equivalent"
					: "ui.chat.session_spend.summary.basis_amount",
				{
					label: capitalise(
						channelBasisLabel(bucket.basis, reading.vocabulary),
					),
					amount: money(bucket.micro),
				},
			),
		),
	];
	const remainder = reading.notTrackedMicro;
	if (remainder > 0) {
		const untrackedChildren =
			reading.childrenByBasis === null
				? reading.childrenMicro
				: reading.childrenByBasis.find(
						(bucket) =>
							bucket.basis === "not_tracked_micro" ||
							bucket.basis === "not_tracked",
					)?.micro;
		const children =
			untrackedChildren != null && untrackedChildren > 0
				? t("ui.chat.session_spend.summary.subagent_part", {
						amount: money(untrackedChildren),
					})
				: "";
		/*
		 * The mark lands on the MONEY, not the sentence: the panel's register is
		 * a trailing `+` (`$0.900+ ...`), the strip's a leading `≥`, and wrapping
		 * the whole figure would push the panel's plus past "…basis yet".
		 */
		const moneyText = money(remainder);
		const marked = remainderIsFloor(reading) ? markFloor(moneyText) : moneyText;
		parts.push(
			t("ui.chat.session_spend.summary.untracked", {
				amount: marked,
				children,
			}),
		);
	}
	if (reading.tracked && reading.notTrackedCalls > 0) {
		const count = reading.notTrackedCalls;
		parts.push(t("ui.chat.session_spend.summary.records_unpriced", { count }));
	}
	return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Whether the published remainder is a lower bound.
 *
 * The remainder is the session's own inference (its rows are listed) plus the
 * children bundle (which carries its own rung): it is a floor when either
 * contributor is one. A predicate over published values — never a sum — which
 * is why it survives the "no UI arithmetic" rule the figure's read answers
 * to.
 */
function remainderIsFloor(reading: SpendChannelsReading): boolean {
	const inferenceFloored = reading.rows.some(
		(row) =>
			row.channel === "inference" && row.floor && row.amountMicro !== null,
	);
	const childrenFloored =
		(reading.childrenMicro ?? 0) > 0 &&
		isFloorKnowledge(reading.childrenKnowledge);
	return inferenceFloored || childrenFloored;
}

/**
 * The fallback plan-funded gloss: `Includes $0.053 plan-covered
 * (API-equivalent, not charged).`, or null.
 *
 * `API-equivalent` is jargon the total's reader cannot be assumed to know, and
 * the number beside it is money that was never charged — the one thing the
 * total must not let read as cash (design round 1, D1). Both surfaces render
 * this clause from the same site, through their own ladders.
 */
export function channelPlanClause(
	reading: SpendChannelsReading,
	money: (micro: number) => string,
): string | null {
	const plan = reading.byBasis.find(
		(bucket) => bucket.basis === "subscription_api_equivalent",
	);
	if (!plan) return null;
	return t("ui.chat.session_spend.plan_clause", { amount: money(plan.micro) });
}

/** The strip-ladder breakdown the tooltip renders. */
export type ChannelBreakdown = {
	/**
	 * The legacy plan-funded gloss. `null` when the object publishes a
	 * vocabulary — the note lines take its place (§6.2/§7.4); the panel keeps
	 * building the clause directly, so only the strip switches.
	 */
	planClause: string | null;
	summary: string | null;
	/** The compact agent block's entries (parent, subagents). */
	byAgent: ChannelBreakdownEntryRow[];
	/** The by-source entries, in the backend's own order (never sorted). */
	bySource: ChannelBreakdownEntryRow[];
	/** The explanatory note lines; empty on a paygo-only session. */
	notes: string[];
	rows: ChannelBreakdownRow[];
};

/**
 * The published reading through the strip's own ladder.
 *
 * The panel builds its view from the same three builders with `formatMicroUsd`
 * (its ladder, by the design's deferral), so the composition, the plan gloss
 * and the rows cannot be spelled two ways — only the money differs.
 */
export function channelBreakdown(
	reading: SpendChannelsReading,
): ChannelBreakdown {
	return {
		planClause: reading.vocabulary
			? null
			: channelPlanClause(reading, microUsdText),
		summary: channelSummaryLine(reading, microUsdText, floorMark),
		byAgent: reading.breakdown?.byAgent ?? [],
		bySource: reading.breakdown?.bySource ?? [],
		notes: reading.notes,
		rows: reading.rows,
	};
}

/** The strip's lower-bound register: the band's `≥`, prefixed. */
function floorMark(text: string): string {
	return `${FLOOR_MARK}${text}`;
}

/**
 * `cumulative_cost_knowledge` (`frontend_state.py:1661-1670`), field for field.
 *
 * The order is load-bearing: the session's OWN `partial`/`floor` wins before
 * the owner ledger is consulted at all, because a parent figure that is
 * already a floor cannot be made exact by a child that happens to be known.
 */
export function cumulativeCostKnowledge(
	state: SessionCostInput,
): CostKnowledge {
	const own = rung(state.cost_knowledge);
	if (own === "partial" || own === "floor") return own;
	const child = state.subagent_cost_knowledge;
	if (child === "partial") return "partial";
	// An owner that reports `unknown` degrades the total only when there are
	// children we can actually see. With no rows the unknown is about nothing.
	if (
		child === "unknown" &&
		state.child_costs &&
		Object.keys(state.child_costs).length > 0
	)
		return "partial";
	return own;
}

/**
 * `cumulative_cost` (`frontend_state.py:1649-1658`), plus the band's spelling.
 *
 * `usage` is the one input that does not come from the accounting fields: it
 * answers `_apply_frontend_state`'s `billed_unknown` question — did this turn
 * bill tokens at a price that could not be resolved. When it did and the total
 * is null, the band writes `$—` rather than nothing, because "we spent
 * something we cannot price" is a different fact from "we have not spent".
 *
 * `options.costChannels` switches to the PUBLISHED total when the snapshot
 * carries a usable `spend_channels` object — see the module docblock for why
 * that branch exists and what it refuses to recompute. The legacy port below
 * stays byte-for-byte the answer for every backend that has no such object,
 * which is what keeps an old server's rendering unchanged.
 */
export function sessionCost(
	state: SessionCostInput,
	usage?: SessionCostUsage,
	options?: SessionCostOptions,
): SessionCost {
	/*
	 * The channel branch FIRST: when it answers, it answers for the whole
	 * figure, and the two paths must never be mixed (the published total
	 * already contains everything the legacy port sums; adding them
	 * double-counts). `channelsReading` returns null for a malformed object or
	 * a future wire version, and the legacy path is the one true answer about
	 * every backend, so that fallback is safe rather than merely convenient.
	 *
	 * `usage` is threaded INTO the branch, not read beside it: the object's
	 * `unknown` at a zero total cannot say whether anything was billed at all
	 * (see `channelsSessionCost`), and `usage` is the legacy port's own answer
	 * to that question.
	 */
	if (options?.costChannels) {
		const reading = channelsReading(state.spend_channels);
		if (reading) return channelsSessionCost(reading, usage);
	}
	const parent = finite(state.cumulative_parent_cost);
	const children = childTotal(state);
	const knowledge = cumulativeCostKnowledge(state);
	const isFloor = isFloorKnowledge(knowledge);
	const total =
		parent === null && children === null
			? null
			: (parent ?? 0) + (children ?? 0);

	if (total === null) {
		const billed = Boolean(
			usage && ((usage.input_tokens ?? 0) || (usage.output_tokens ?? 0)),
		);
		return {
			total: null,
			knowledge,
			isFloor,
			text: billed ? UNPRICEABLE_TEXT : "",
		};
	}
	// `if not spend: return ""`. Python's falsiness covers 0.0 and -0.0, and
	// this is the policy paragraph of `_spend_text`: a zero spends no segment,
	// because an unpriced model reaching the band as 0.0 is exactly the case
	// that would otherwise print a confident `$0.0000` over billed tokens.
	if (!total) return { total, knowledge, isFloor, text: "" };
	return {
		total,
		knowledge,
		isFloor,
		text: `${isFloor ? FLOOR_MARK : ""}${formatCost(total)}`,
	};
}

const CLOUD_USD = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * Radient settles workspace segments outside the runner's spend ledger. Add only
 * that cash amount, once, to the runner total chosen by sessionCost. Neither the
 * hourly rate, held balance, free allowance nor any breakdown row is a charge.
 * Keep unknown model spend unknown (a known compute charge is then a floor).
 */
export function withCloudCompute(
	runner: SessionCost,
	cost?: CloudSessionCost | null,
): SessionCost {
	if (
		!cost ||
		runner.compute ||
		(cost.basis !== "quote" && cost.basis !== "billed")
	)
		return runner;
	const raw = cost.amountUsd?.trim();
	if (!raw || !CLOUD_USD.test(raw)) return runner;
	const micro = Math.round(Number(raw) * 1e6);
	const runnerMicro =
		runner.channels?.totalMicro ?? Math.round((runner.total ?? 0) * 1e6);
	const total = micro + runnerMicro;
	if (!Number.isSafeInteger(total) || total < 0) return runner;
	const basis = cost.basis === "billed" ? "billed" : "estimated";
	const incomplete =
		runner.total === null || runner.knowledge === "unknown" || runner.isFloor;
	const cue = runner.channels?.tracked === false ? UNTRACKED_CUE : "";
	// Merge the one independently reported charge into the payment legend.
	// An absent or irreconcilable runner split must not misattribute its share.
	const buckets = new Map<FundingSource, number>();
	for (const row of runner.channels?.funding ?? [])
		buckets.set(row.source, row.micro);
	if (buckets.size === 0 && runnerMicro > 0)
		buckets.set("not_tracked", runnerMicro);
	if (micro > 0) buckets.set(basis, (buckets.get(basis) ?? 0) + micro);
	const funding = Array.from(buckets, ([source, micro]) => ({
		source,
		micro,
		amount: microUsdText(micro),
	}));
	return {
		...runner,
		total: incomplete && total === 0 ? null : total / 1e6,
		knowledge: incomplete ? "partial" : "exact",
		isFloor: incomplete,
		text:
			incomplete && total === 0
				? UNPRICEABLE_TEXT
				: `${incomplete ? FLOOR_MARK : ""}${microUsdText(total)}${cue}`,
		compute: {
			basis,
			amount: microUsdText(micro),
			funding,
			runnerAmount:
				runner.text ||
				(incomplete ? UNPRICEABLE_TEXT : microUsdText(runnerMicro)),
		},
	};
}

/**
 * The channel branch's whole answer, from the reading and nothing else.
 *
 * `total_micro` is taken as published — the ONE place this module is forbidden
 * from recomputing — and the zero case splits into the three facts the object
 * can and cannot carry:
 *
 * - `exact` is a STATED zero (a free or local model that billed nothing):
 *   `$0.0000`, the figure the panel's ladder prints for the same object and
 *   the TUI's own ladder prints for a genuine zero (`tui/costs.py` "zero
 *   renders $0.0000"). The legacy path stays silent here, but legacy could not
 *   tell "nothing happened" from "priced at zero" — the object can, and a
 *   silent chip beside the panel's `$0.0000` is the surface disagreement this
 *   branch exists to remove (QA round 1, Q1).
 * - `partial`/`floor` is money that EXISTS and could not be sized: `$—`, the
 *   app's one unknown spelling for an unpriceable total.
 * - `unknown` is NOT decidable from the object: the contract's `knowledge()`
 *   answers UNKNOWN both for "no activity at all" and for "unpriced calls
 *   only". `usage` — the argument the legacy port already takes for exactly
 *   this question — and an explicit unpriced tools subtotal separate them:
 *   either means `$—`, no evidence means the fresh-session silence
 *   (review round 1, MAJOR-1: the branch used to drop that signal entirely).
 *
 * A tracked=false reading appends `UNTRACKED_CUE` to whatever it prints, so
 * the chip itself says the ledger was not tracking; the tooltip's mandatory
 * sentence explains the mark (design round 1, D7).
 */
function channelsSessionCost(
	reading: SpendChannelsReading,
	usage: SessionCostUsage | undefined,
): SessionCost {
	const { totalMicro, knowledge } = reading;
	const isFloor = isFloorKnowledge(knowledge);
	const cue = reading.tracked ? "" : UNTRACKED_CUE;
	if (totalMicro === 0) {
		const billed = Boolean(
			usage && ((usage.input_tokens ?? 0) || (usage.output_tokens ?? 0)),
		);
		let text: string;
		if (knowledge === "exact") text = microUsdText(0);
		else if (knowledge === "unknown")
			text = billed || reading.toolsAmount === null ? UNPRICEABLE_TEXT : "";
		else text = UNPRICEABLE_TEXT;
		return {
			total: 0,
			knowledge,
			isFloor,
			text: text ? `${text}${cue}` : "",
			channels: reading,
		};
	}
	return {
		total: totalMicro / 1_000_000,
		knowledge,
		isFloor,
		text: `${isFloor ? FLOOR_MARK : ""}${microUsdText(totalMicro)}${cue}`,
		channels: reading,
	};
}

/**
 * The sentence the cost readout's tooltip carries.
 *
 * The band has one cell and can only show the mark; a tooltip has room to say
 * what the mark MEANS, which is the half a `≥` cannot carry on its own. The
 * wording follows `_spend_text`'s docstring: a floor survives a restore, so
 * "at least" is a statement about the session's history and not about a
 * rounding.
 */
export function costTooltip(cost: SessionCost): string {
	if (cost.channels) return channelsCostTooltip(cost);
	if (cost.total === null) {
		return cost.text === UNPRICEABLE_TEXT
			? t("ui.chat.session_spend.tooltip.unpriced_model")
			: t("ui.chat.session_spend.tooltip.nothing_spent");
	}
	if (!cost.total) return t("ui.chat.session_spend.tooltip.nothing_spent");
	const exact = t("ui.chat.session_spend.tooltip.spend_so_far", {
		amount: formatCost(cost.total),
	});
	if (!cost.isFloor) return exact;
	return t("ui.chat.session_spend.tooltip.spend_at_least_untracked", {
		amount: formatCost(cost.total),
	});
}

/**
 * The sentence every surface says when the ledger was not tracking a session.
 *
 * `tracked: false` means the conversation predates the channel ledger: the
 * total is inference-only and the contract MANDATES saying so — a surface that
 * stayed silent would imply $0 of channel spend (fabricated zeros are the one
 * thing the wire's rules forbid twice). One constant, because the strip's
 * tooltip and the analytics panel's legend must not describe one session
 * differently.
 */
export const channelsUntrackedNote = (): string =>
	t("ui.chat.session_spend.tooltip.channels_untracked");

/**
 * The tooltip under the CHANNEL branch's figure.
 *
 * The legacy sentence's reasons ("ran before the app was tracking it", "a
 * subagent's spend is not fully known") are inference-era causes; on this path
 * the object's own `knowledge` says only THAT something could not be sized, and
 * the tracked=false sentence is the contract's mandate — every surface must SAY
 * "channels not tracked" rather than imply $0 of channel spend — so both
 * clauses are their own sentences beside the figure's.
 */
function channelsCostTooltip(cost: SessionCost): string {
	const reading = cost.channels;
	if (!reading) return t("ui.chat.session_spend.tooltip.nothing_spent");
	const sentences: string[] = [];
	if (!cost.total) {
		sentences.push(
			cost.text.startsWith(UNPRICEABLE_TEXT)
				? t("ui.chat.session_spend.tooltip.some_unpriced")
				: t("ui.chat.session_spend.tooltip.nothing_spent"),
		);
	} else {
		sentences.push(
			cost.isFloor
				? t("ui.chat.session_spend.tooltip.spend_at_least", {
						amount: formatCost(cost.total),
					})
				: t("ui.chat.session_spend.tooltip.spend_so_far", {
						amount: formatCost(cost.total),
					}),
		);
		if (cost.isFloor) {
			sentences.push(t("ui.chat.session_spend.tooltip.part_unpriced"));
		}
	}
	if (!reading.tracked) {
		sentences.push(channelsUntrackedNote());
	}
	return sentences.join(" ");
}
