import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

/*
 * The session status strip's arithmetic, asserted against the Python it mirrors
 * and against payloads captured from a real backend.
 *
 * Three ports are under test, each documented in its own file with the symbol
 * it mirrors:
 *
 *   - `session-cost.ts`    <- `FrontendSessionState.cumulative_cost` and
 *                             `.cumulative_cost_knowledge`, plus `format_cost`
 *                             and `_spend_text`'s zero/floor/unpriceable policy
 *   - `session-context.ts` <- `CONTEXT_COLOR_BANDS`, `CONTEXT_COLOR_WINDOW_BANDS`,
 *                             `context_semantic_color`, `context_spelling`,
 *                             `format_context_tokens`, `format_window`
 *   - `session-model.ts`   <- `_effort_label` and the band's model-name choice
 *
 * Why assert at all, when a story shows the result: a port whose rules are only
 * checked by looking at a frame drifts from its source the first time either
 * side is edited, and a cost figure is the one reading in this app where being
 * quietly wrong is indistinguishable from being right. The same argument
 * `tool-row.test.mjs` makes for the row arithmetic.
 *
 * `fixtures/session-status-capture.json` is the second half: the rules above
 * are what the Python says, and the fixture is what the wire actually carries.
 * Its header records exactly how it was captured.
 *
 * A FOURTH subject sits beside the three ports: the PUBLISHED channel spend
 * (`spend_channels`, wire v1 — the cost-channels project). It is not a port —
 * the backend's `combine()` is the one arithmetic site, and this side only
 * READS its object — so the rules under test are the reader's: take
 * `total_micro` as published and never re-sum it, keep the legacy figures for
 * every backend that has no object (old servers and unknown wire versions),
 * say "channels not tracked" instead of fabricating a zero, split the zero the
 * object cannot split on its own (a stated zero, an unpriceable one, and the
 * billed-but-unstated one `usage` discriminates), keep one dollar ladder, and
 * compose the by-basis line so the published total can be reconciled on
 * screen. `fixtures/spend-channels-v1.json` is the backend's own golden
 * fixture,
 * copied from the backend repository's contract commit for `spend_channels`
 * v1 (whitespace re-indented by this repo's formatter, which tabs JSON; the
 * values are identical), and the rows below are asserted OFF it so a
 * re-spelling has to disagree with the frozen contract rather than with a
 * hand-written idea of it.
 *
 * The ADDITIVE sections ride the same object: `breakdown` (the two reconcilable
 * partitions of the total) and `vocabulary` (the backend's own words). Their
 * reader rules are their own subject in section 3c: entries are read in the
 * published order and never re-summed, markers come from the vocabulary's
 * `marker` strings (first character capitalised) with `not_tracked` suppressed
 * beside a stated amount, notes render once per noted spelling whose money is
 * present, a malformed entry is dropped while the body stands, and an object
 * WITHOUT them keeps today's body — the maps in `session-cost.ts` are the
 * vocabulary that applied to it (the one boundary of "a future channel renders
 * with zero UI edits").
 */

const ROOT = process.cwd();

const bundle = await build({
	stdin: {
		contents: [
			'export * from "./src/renderer/src/features/chat/session-status/session-cost";',
			'export * from "./src/renderer/src/features/chat/session-status/session-context";',
			'export * from "./src/renderer/src/features/chat/session-status/session-model";',
			'export * from "./src/renderer/src/features/chat/session-status/fixed-point";',
		].join("\n"),
		resolveDir: ROOT,
	},
	bundle: true,
	format: "esm",
	platform: "node",
	write: false,
	/*
	 * The module now resolves its copy through `t()` (`@shared/i18n`), so the
	 * bundle needs the renderer's alias exactly as the desktop suite's other i18n
	 * bundles do. esbuild cannot read tsconfig paths.
	 */
	alias: { "@shared": "./src/renderer/src/shared" },
});
const {
	bandYieldsToRadientIssue,
	radientCalloutOwnsTheSignIn,
	CONTEXT_COLOR_BANDS,
	pyFixed,
	reconcileEffort,
	CONTEXT_COLOR_WINDOW_BANDS,
	FLOOR_MARK,
	UNPRICEABLE_TEXT,
	UNTRACKED_CUE,
	channelBasisWords,
	channelBreakdown,
	channelRowName,
	channelsUntrackedNote,
	contextReading,
	contextSemanticColor,
	contextSpelling,
	contextTooltipLines,
	costTooltip,
	cumulativeCostKnowledge,
	effortChosenRung,
	effortDisplacementNote,
	effortDisplay,
	effortQueryModel,
	effortState,
	fastModeState,
	formatContextTokens,
	formatCost,
	formatWindow,
	modelIdentity,
	modelAccessReading,
	modelAccessPresentation,
	modelAccessOwnsRadientStatus,
	modelAccessIsInformational,
	composerModelAccessReading,
	modelAccessLocality,
	priceUnknownText,
	sessionCost,
	specUnresolved,
	spendChannelsUsable,
} = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const CAPTURE = JSON.parse(
	readFileSync(
		join(ROOT, "scripts/fixtures/session-status-capture.json"),
		"utf8",
	),
);
const NAMES = JSON.parse(
	readFileSync(
		join(ROOT, "scripts/fixtures/model-name-agreement.json"),
		"utf8",
	),
);
const TIES = JSON.parse(
	readFileSync(
		join(ROOT, "scripts/fixtures/session-status-rounding-ties.json"),
		"utf8",
	),
);

/*
 * The backend's own golden fixture for the published channel spend, copied
 * from the contract commit behind `spend_channels` v1 (the cost-channels
 * project; re-indented to this repo's formatter — the values are identical).
 * Asserted OFF, not hand-written: a re-spelling of a row has to disagree with
 * the frozen wire, which is the only way this file can notice that the two
 * sides drifted.
 */
const SPEND_CHANNELS = JSON.parse(
	readFileSync(join(ROOT, "scripts/fixtures/spend-channels-v1.json"), "utf8"),
);

/**
 * The legacy fields a real snapshot carries beside the object.
 *
 * `cumulative_parent_cost` is 0.9 while the published total is 1.536, so every
 * test below can tell the two branches apart at a glance: an answer of $0.900
 * is the legacy port (parent only — what an old server gets), and $1.54 is the
 * published total (inference + channels + children).
 */
const CHANNEL_STATE = {
	cumulative_parent_cost: 0.9,
	child_costs: {},
	subagent_cost: null,
	subagent_cost_knowledge: null,
	cost_knowledge: "exact",
	spend_channels: SPEND_CHANNELS,
};

/* ---- 1. cost: cumulative_cost ------------------------------------------ */

test("the owner ledger and the compatibility map are never summed together", () => {
	// `cumulative_cost`: children are `subagent_cost` when
	// `subagent_cost_knowledge is not None`, ELSE the child_costs sum. The owner
	// ledger already covers swept work and live descendants that the per-row
	// costs omit, so adding both double-counts. This state has both populated
	// and must report 1.0 + 4.0, never 1.0 + 4.0 + 9.0.
	const both = {
		cumulative_parent_cost: 1.0,
		child_costs: { a: 5.0, b: 4.0 },
		subagent_cost: 4.0,
		subagent_cost_knowledge: "exact",
		cost_knowledge: "exact",
	};
	assert.equal(sessionCost(both).total, 5.0);

	// With no owner knowledge at all, the compatibility map is the answer.
	const rowsOnly = { ...both, subagent_cost_knowledge: null };
	assert.equal(sessionCost(rowsOnly).total, 10.0);
});

test("`is not None` is the switch, so an owner that reports `unknown` still wins", () => {
	// The Python tests `subagent_cost_knowledge is not None`, not its truthiness
	// and not whether it is EXACT. An owner saying "I do not know what my
	// children cost" is still the authority on the question, so `child_costs`
	// stays unread — a `!==` port that checked for "exact" would silently switch
	// ledgers here and report 8.0.
	const state = {
		cumulative_parent_cost: 1.0,
		child_costs: { a: 7.0 },
		subagent_cost: 2.0,
		subagent_cost_knowledge: "unknown",
		cost_knowledge: "exact",
	};
	assert.equal(sessionCost(state).total, 3.0);
});

test("an empty child_costs map is no children, not children costing zero", () => {
	// `sum(...) if self.child_costs else None`. The distinction survives into
	// the total: null parent plus empty map is null, not 0.0 — which is what
	// keeps a fresh session's segment absent instead of reading `$0.0000`.
	const fresh = {
		cumulative_parent_cost: null,
		child_costs: {},
		subagent_cost: null,
		subagent_cost_knowledge: null,
		cost_knowledge: "unknown",
	};
	assert.equal(sessionCost(fresh).total, null);
	assert.equal(sessionCost(fresh).text, "");
});

test("a null parent with known children still totals", () => {
	// `float(self.cumulative_parent_cost or 0.0) + (children or 0.0)`: the
	// parent's None becomes 0.0 once ANY side is known.
	const state = {
		cumulative_parent_cost: null,
		child_costs: { a: 2.5 },
		subagent_cost: null,
		subagent_cost_knowledge: null,
		cost_knowledge: "exact",
	};
	assert.equal(sessionCost(state).total, 2.5);
});

/* ---- 2. cost: cumulative_cost_knowledge --------------------------------- */

test("the session's own floor outranks an exact child ledger", () => {
	// Order is load-bearing: the own `partial`/`floor` test comes FIRST, before
	// the owner ledger is consulted at all. A parent figure that is already a
	// floor cannot be made exact by a child that happens to be known. This is
	// exactly the combination the real capture produced.
	assert.equal(
		cumulativeCostKnowledge({
			child_costs: {},
			subagent_cost_knowledge: "exact",
			cost_knowledge: "floor",
		}),
		"floor",
	);
	assert.equal(
		cumulativeCostKnowledge({
			child_costs: {},
			subagent_cost_knowledge: "exact",
			cost_knowledge: "partial",
		}),
		"partial",
	);
});

test("a partial child ledger degrades an exact session", () => {
	assert.equal(
		cumulativeCostKnowledge({
			child_costs: {},
			subagent_cost_knowledge: "partial",
			cost_knowledge: "exact",
		}),
		"partial",
	);
});

test("an unknown child ledger degrades only when there are rows to be unknown about", () => {
	// `if self.subagent_cost_knowledge == UNKNOWN and self.child_costs`. With no
	// rows the unknown is about nothing and the session stays exact.
	assert.equal(
		cumulativeCostKnowledge({
			child_costs: {},
			subagent_cost_knowledge: "unknown",
			cost_knowledge: "exact",
		}),
		"exact",
	);
	assert.equal(
		cumulativeCostKnowledge({
			child_costs: { a: 1 },
			subagent_cost_knowledge: "unknown",
			cost_knowledge: "exact",
		}),
		"partial",
	);
});

test("an unrecognised rung degrades to unknown rather than throwing", () => {
	// A future `CostKnowledge` member must not crash a renderer that predates
	// it, and must not be mistaken for exactness.
	assert.equal(
		cumulativeCostKnowledge({
			child_costs: {},
			subagent_cost_knowledge: null,
			cost_knowledge: "speculative",
		}),
		"unknown",
	);
});

/* ---- 3. cost: how it is spelled ----------------------------------------- */

test("format_cost switches decimals at a cent and at a dollar", () => {
	// `$0.0021` under a cent, `$0.123` under a dollar, `$1.23` above.
	assert.equal(formatCost(0.0021), "$0.0021");
	assert.equal(formatCost(0.009999), "$0.0100");
	assert.equal(formatCost(0.01), "$0.010");
	assert.equal(formatCost(0.123456), "$0.123");
	assert.equal(formatCost(0.999), "$0.999");
	assert.equal(formatCost(1.0), "$1.00");
	assert.equal(formatCost(12.345), "$12.35");
});

test("a zero spend renders no segment at all", () => {
	// `_spend_text`: `if not spend: return ""`. An unpriced model reaching the
	// band as 0.0 is exactly the case that would otherwise print a confident
	// `$0.0000` over billed tokens — "the more expensive lie of the two".
	const zero = {
		cumulative_parent_cost: 0,
		child_costs: {},
		subagent_cost: null,
		subagent_cost_knowledge: null,
		cost_knowledge: "exact",
	};
	assert.equal(sessionCost(zero).total, 0);
	assert.equal(sessionCost(zero).text, "");
});

test("a floor figure carries the mark, an exact one does not", () => {
	const base = {
		cumulative_parent_cost: 2.1,
		child_costs: {},
		subagent_cost: null,
		subagent_cost_knowledge: null,
	};
	assert.equal(
		sessionCost({ ...base, cost_knowledge: "floor" }).text,
		`${FLOOR_MARK}$2.10`,
	);
	assert.equal(
		sessionCost({ ...base, cost_knowledge: "partial" }).text,
		`${FLOOR_MARK}$2.10`,
	);
	assert.equal(sessionCost({ ...base, cost_knowledge: "exact" }).text, "$2.10");
	// The mark is `≥`, the same character `RESTORED_COST_PREFIX` uses.
	assert.equal(FLOOR_MARK, "\u2265");
});

test("billed tokens at an unresolvable price spell the unknown, not a zero", () => {
	// `tui/app.py:7703`: `"$—" if billed_unknown else None`. "We spent something
	// we cannot price" is a different fact from "we have not spent".
	const unpriced = {
		cumulative_parent_cost: null,
		child_costs: {},
		subagent_cost: null,
		subagent_cost_knowledge: null,
		cost_knowledge: "unknown",
	};
	assert.equal(
		sessionCost(unpriced, { input_tokens: 900, output_tokens: 12 }).text,
		UNPRICEABLE_TEXT,
	);
	assert.equal(UNPRICEABLE_TEXT, "$\u2014");
	// No usage at all is the honest silence, not the unknown mark.
	assert.equal(sessionCost(unpriced, null).text, "");
	// Usage that billed NOTHING is also silence: there is no spend to be unable
	// to price.
	assert.equal(
		sessionCost(unpriced, { input_tokens: 0, output_tokens: 0 }).text,
		"",
	);
});

test("the cost tooltip explains the mark rather than repeating it", () => {
	const floor = sessionCost({
		cumulative_parent_cost: 2.1,
		child_costs: {},
		subagent_cost: null,
		subagent_cost_knowledge: null,
		cost_knowledge: "floor",
	});
	assert.match(costTooltip(floor), /at least \$2\.10/);
	const exact = sessionCost({
		cumulative_parent_cost: 2.1,
		child_costs: {},
		subagent_cost: null,
		subagent_cost_knowledge: null,
		cost_knowledge: "exact",
	});
	assert.match(costTooltip(exact), /Session spend so far: \$2\.10\./);
	assert.doesNotMatch(costTooltip(exact), /at least/);
});

/* ---- 3b. cost: the published channel branch (spend_channels v1) ---------- */

test("the published total is taken as published, never recomputed", () => {
	/*
	 * `total_micro` is the GRAND total — inference + channel records + children
	 * — so any local re-sum (parent 0.9 + the rows) would double count. The
	 * branch reads the number; this test fails if it ever starts adding again.
	 */
	const cost = sessionCost(CHANNEL_STATE, null, { costChannels: true });
	assert.equal(cost.total, 1.536);
	assert.equal(cost.text, `${FLOOR_MARK}$1.54`);
	assert.equal(cost.knowledge, "partial");
	assert.equal(cost.isFloor, true);
	assert.equal(cost.channels?.totalMicro, 1_536_000);
	// The legacy port — what an old backend still gets — says the parent only.
	const legacy = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: undefined },
		null,
	);
	assert.equal(legacy.text, "$0.900");
});

test("the capability gate is the caller's, and off means exactly today's numbers", () => {
	// `features.cost_channels` off (or an old caller that passes no options at
	// all): the legacy path, byte for byte, and no breakdown to render.
	const off = sessionCost(CHANNEL_STATE, null, { costChannels: false });
	assert.equal(off.text, "$0.900");
	assert.equal(off.channels, undefined);
	assert.equal(sessionCost(CHANNEL_STATE, null).text, "$0.900");
});

test("a malformed object or a future version falls back to the legacy port", () => {
	// Version 2 is a contract this build does not know. "Render nothing" is
	// said of the BREAKDOWN; the legacy fields stay true on every backend, so
	// the fallback keeps a correct total rather than dropping the reading.
	const v2 = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: { ...SPEND_CHANNELS, version: 2 } },
		null,
		{ costChannels: true },
	);
	assert.equal(v2.text, "$0.900");
	assert.equal(v2.channels, undefined);
	// Non-integer micro can never come off this wire; a reader that trusted it
	// would print rounding drift, so it degrades instead of guessing.
	const fractional = sessionCost(
		{
			...CHANNEL_STATE,
			spend_channels: { ...SPEND_CHANNELS, total_micro: 1.5 },
		},
		null,
		{ costChannels: true },
	);
	assert.equal(fractional.text, "$0.900");
	const absent = sessionCost({ ...CHANNEL_STATE, spend_channels: null }, null, {
		costChannels: true,
	});
	assert.equal(absent.text, "$0.900");
	assert.equal(absent.channels, undefined);
});

test("the fixture's breakdown is composed, row for row", () => {
	const cost = sessionCost(CHANNEL_STATE, null, { costChannels: true });
	const breakdown = channelBreakdown(cost.channels);
	/*
	 * The plan gloss is REPLACED on the new path (§6.2): the vocabulary's own
	 * note says the same thing in the backend's words, and the legacy clause
	 * disappears with the vocabulary that superseded it. An object WITHOUT a
	 * vocabulary keeps the clause — the next test pins that.
	 */
	assert.equal(breakdown.planClause, null);
	assert.deepEqual(breakdown.notes, [
		"You're on a subscription, so API-equivalent amounts are list-price equivalents — not what you are charged.",
	]);
	// The composition: buckets, then the not-tracked money READ from the
	// published `not_tracked_micro` (never a re-sum of rows — round 2's
	// MAJOR), the children share named inside the same clause, then the count
	// with its noun. 0.053+0.053+0.010+1.420 == 1.536, the published total
	// (D1/D2).
	assert.equal(
		breakdown.summary,
		"Total ≥$1.54 · Billed $0.053 · API-equivalent $0.053 · Estimated $0.010 · $1.42 without a tracked basis yet ($0.520 subagent sessions) · 1 record without a price",
	);
	assert.deepEqual(
		breakdown.rows.map((row) => [row.name, row.amount, row.basis]),
		[
			["Inference · anthropic/claude-sonnet-5-5", "$0.900", ""],
			["Image · openai-sub/gpt-image-2", "$0.053", "API-equivalent"],
			["Image · radient/gpt-image-2", "≥$0.053", "Billed"],
			["Search · tavily", "$0.0080", "Estimated"],
			["Read · deepseek:read", "$0.0020", "Estimated"],
		],
	);
	// The two agent entries and the four source entries, in the published
	// order — the surface sorts nothing — each row's markers through the
	// vocabulary (subscription's marker is the published phrase, `not_tracked`
	// suppressed beside a stated amount).
	assert.deepEqual(
		breakdown.byAgent.map((entry) => [entry.name, entry.amount, entry.markers]),
		[
			[
				"Parent agent",
				"≥$1.02",
				"Billed · estimated · API-equivalent · subscription",
			],
			["Subagents", "$0.520", "Billed"],
		],
	);
	assert.deepEqual(
		breakdown.bySource.map((entry) => [
			entry.name,
			entry.amount,
			entry.markers,
		]),
		[
			["Inference", "$1.40", ""],
			["Image", "≥$0.126", "Billed · API-equivalent · subscription"],
			["Search", "$0.0080", "Estimated"],
			["Read", "$0.0020", "Estimated"],
		],
	);
	// The remainder's figure is the PUBLISHED key, and the fixture carries it
	// beside the count (the wire's own pairing of amount and count).
	assert.equal(breakdown.rows[0].channel, "inference");
	assert.equal(breakdown.rows[0].amountMicro, 900000);
	assert.equal(SPEND_CHANNELS.by_basis.not_tracked_micro, 1420000);
	// The sentence under the figure explains the mark the same way the legacy
	// tooltip does, in this branch's own terms (the object cannot say WHICH part
	// was unsized; it says that something was).
	assert.equal(
		costTooltip(cost),
		"Session spend is at least $1.54. Part of this conversation's spend could not be priced.",
	);
});

test("an object without the sections keeps the plan gloss and today's body", () => {
	/*
	 * The fallback matrix's first row (§7.2): an OLD producer — no `breakdown`,
	 * no `vocabulary` — renders exactly the body it rendered before this
	 * section existed. The plan gloss must still be there (nothing else
	 * discloses plan-funded money on that path), the blocks must be empty, and
	 * no note may be invented from this module's own maps.
	 */
	const {
		breakdown: _breakdown,
		vocabulary: _vocabulary,
		...legacy
	} = SPEND_CHANNELS;
	const cost = sessionCost({ ...CHANNEL_STATE, spend_channels: legacy }, null, {
		costChannels: true,
	});
	const breakdown = channelBreakdown(cost.channels);
	assert.equal(
		breakdown.planClause,
		"Includes $0.053 plan-covered (API-equivalent, not charged).",
	);
	assert.deepEqual(breakdown.byAgent, []);
	assert.deepEqual(breakdown.bySource, []);
	assert.deepEqual(breakdown.notes, []);
	assert.equal(
		breakdown.summary,
		"Total ≥$1.54 · Billed $0.053 · Included $0.053 (API-equivalent) · Estimated $0.010 · $1.42 without a tracked basis yet ($0.520 subagent sessions) · 1 record without a price",
	);
	assert.equal(breakdown.rows.length, 5);
});

test("tracked=false says so, carries the cue, and never fabricates a zero", () => {
	const cost = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: { ...SPEND_CHANNELS, tracked: false } },
		null,
		{ costChannels: true },
	);
	assert.equal(cost.channels?.tracked, false);
	// The MANDATORY sentence: every surface must say it rather than imply $0 of
	// channel spend. One constant, shared with the analytics panel's legend.
	assert.match(
		costTooltip(cost),
		/Channels are not tracked for this conversation/,
	);
	assert.ok(costTooltip(cost).includes(channelsUntrackedNote()));
	// The figure itself is still the published total: untracked means the
	// JOURNAL was not keeping channel rows, not that the total is unknown —
	// and the chip now carries the cue that the tooltip's sentence explains
	// (D7: the disclosure used to exist only in the hover).
	assert.equal(cost.text, `${FLOOR_MARK}$1.54${UNTRACKED_CUE}`);
	// No count beside the sentence: `N records without a price` under "channels
	// are not tracked" read as a contradiction (D2). The composition still
	// names the buckets, and the not-tracked money stays itemised.
	const breakdown = channelBreakdown(cost.channels);
	assert.doesNotMatch(breakdown.summary, /without a price/);
	assert.match(breakdown.summary, /\$1\.42 without a tracked basis yet/);
	// The fixture's own subscription money is present in this object (only
	// `tracked` was flipped), so the vocabulary's one note renders: a note
	// follows the MONEY, not the tracked flag. The object a real untracked
	// session publishes carries no subscription money at all — the claim it
	// must never make is pinned on that shape below.
	assert.equal(breakdown.notes.length, 1);
});

test("an untracked session renders no subscription claim", () => {
	/*
	 * The object a real pre-feature conversation publishes: inference money, no
	 * channel records, and the `not_tracked` placeholder — whose `source_class`
	 * is `unknown` and which carries NO note, so a plan claim can never be
	 * rendered for it (§6.4). This is the "untracked ⇒ no note" case: nothing
	 * in the vocabulary or the markers may read as a subscription.
	 */
	const channels = {
		...SPEND_CHANNELS,
		tracked: false,
		total_micro: 900_000,
		by_basis: {
			billed: 0,
			subscription_api_equivalent: 0,
			estimated: 0,
			not_tracked_micro: 900_000,
			not_tracked_calls: 1,
		},
		rows: [SPEND_CHANNELS.rows[0]],
		children: { total_micro: 0, knowledge: "exact" },
		breakdown: {
			by_agent: [
				{
					id: "parent",
					label: "Parent agent",
					amount_micro: 900_000,
					knowledge: "exact",
					unstated_records: 0,
					bases: ["not_tracked"],
				},
			],
			by_source: [
				{
					id: "inference",
					label: "Inference",
					amount_micro: 900_000,
					knowledge: "exact",
					unstated_records: 0,
					bases: ["not_tracked"],
				},
			],
		},
	};
	const cost = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: channels },
		null,
		{ costChannels: true },
	);
	const breakdown = channelBreakdown(cost.channels);
	assert.deepEqual(breakdown.notes, []);
	assert.doesNotMatch(breakdown.summary, /subscription/i);
	// `not_tracked` is suppressed beside a stated amount (§6.1): the inference
	// entry carries its money and no marker, and the placeholder can never
	// borrow the subscription's.
	assert.deepEqual(
		breakdown.bySource.map((entry) => [entry.name, entry.markers]),
		[["Inference", ""]],
	);
});

test("the three zeroes: stated, unpriceable, and billed-but-unstated", () => {
	/*
	 * A zero session on the new wire: no entries (nothing had activity), and a
	 * vocabulary covering nothing — the empty sections are PRESENT, which is
	 * how the strip takes the new body and renders it with no blocks at all.
	 */
	const zero = (over) => ({
		...SPEND_CHANNELS,
		total_micro: 0,
		rows: [],
		by_basis: {
			billed: 0,
			subscription_api_equivalent: 0,
			estimated: 0,
			not_tracked_calls: 0,
		},
		children: { total_micro: 0, knowledge: "exact" },
		breakdown: { by_agent: [], by_source: [] },
		vocabulary: { channels: {}, bases: {} },
		...over,
	});
	const billed = { input_tokens: 1200, output_tokens: 300 };

	// `exact` at zero is a STATED zero — a free or local model that billed
	// nothing. `$0.0000`, the same figure the panel prints for this object;
	// `$—` here was a false "could not be priced" (QA Q1).
	const exact = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: zero({ knowledge: "exact" }) },
		billed,
		{ costChannels: true },
	);
	assert.equal(exact.text, "$0.0000");
	assert.doesNotMatch(costTooltip(exact), /could not be priced/);

	// `partial`/`floor` at zero: money EXISTS that nobody could size. `$—` —
	// the app's one unknown spelling — never a `≥$0.0000` nor a confident zero.
	const partial = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: zero({ knowledge: "partial" }) },
		billed,
		{ costChannels: true },
	);
	assert.equal(partial.text, UNPRICEABLE_TEXT);
	assert.match(costTooltip(partial), /could not be priced/);

	// `unknown` at zero is NOT decidable from the object — the contract's
	// knowledge() answers UNKNOWN for "no activity" and "unpriced calls only"
	// alike — so `usage` splits it, exactly the argument the legacy port takes
	// for the same question (MAJOR-1: this used to render "" for both).
	const billedUnknown = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: zero({ knowledge: "unknown" }) },
		billed,
		{ costChannels: true },
	);
	assert.equal(billedUnknown.text, UNPRICEABLE_TEXT);
	assert.match(costTooltip(billedUnknown), /could not be priced/);

	// Nothing billed: the fresh-session silence the legacy path also renders
	// (an empty segment, not a claim).
	const quiet = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: zero({ knowledge: "unknown" }) },
		null,
		{ costChannels: true },
	);
	assert.equal(quiet.text, "");
	assert.equal(
		costTooltip(quiet),
		"Nothing has been spent in this session yet.",
	);
	// Zeroed usage counts as nothing billed; the legacy `billed` test is `or`.
	const zeroUsage = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: zero({ knowledge: "unknown" }) },
		{ input_tokens: 0, output_tokens: 0 },
		{ costChannels: true },
	);
	assert.equal(zeroUsage.text, "");
});

test("a channel row with no sizeable amount is a fact with its own words", () => {
	// Amount null is `price unknown` — never `$0.0000`, never a bare `$—`
	// that blames the reader, and never "not tracked", which is the
	// session-level state (D2: one phrase, one meaning, one site).
	const channels = {
		version: 1,
		tracked: true,
		total_micro: 53000,
		knowledge: "partial",
		by_basis: {
			billed: 53000,
			subscription_api_equivalent: 0,
			estimated: 0,
			not_tracked_calls: 1,
		},
		rows: [
			{
				channel: "tts",
				provider: "radient",
				model: "",
				label: "",
				units: 120,
				unit: "chars",
				amount_micro: null,
				knowledge: "unknown",
				basis: [],
				price_versions: [],
			},
			{
				channel: "image",
				provider: "openai-sub",
				model: "gpt-image-2",
				label: "",
				units: 1,
				unit: "images",
				amount_micro: 53000,
				knowledge: "exact",
				basis: ["subscription_api_equivalent"],
				price_versions: ["OpenAI image-generation pricing"],
			},
		],
		children: { total_micro: 0, knowledge: "exact" },
	};
	const cost = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: channels },
		null,
		{ costChannels: true },
	);
	const breakdown = channelBreakdown(cost.channels);
	assert.deepEqual(
		breakdown.rows.map((row) => [row.name, row.amount, row.basis]),
		[
			["TTS · radient", priceUnknownText(), ""],
			["Image · openai-sub/gpt-image-2", "$0.053", "Included"],
		],
	);
	// The count carries the noun; the row carries the amount's own words.
	assert.equal(
		breakdown.summary,
		"Total ≥$0.053 · Billed $0.053 · 1 record without a price",
	);
});

test("subscription money never joins billed, and the words keep them apart", () => {
	// The operator's rule, on the wire: `subscription_api_equivalent` keeps its
	// own `by_basis` bucket and never adds into `billed`; the row word is
	// `API-equivalent`, never "subscription", so an API price cannot be read
	// as money charged to a plan.
	const channels = {
		version: 1,
		tracked: true,
		total_micro: 1_500_000,
		knowledge: "exact",
		by_basis: {
			billed: 1_000_000,
			subscription_api_equivalent: 500_000,
			estimated: 0,
			not_tracked_calls: 0,
		},
		rows: [
			{
				channel: "image",
				provider: "radient",
				model: "",
				label: "",
				units: 1,
				unit: "images",
				amount_micro: 1_000_000,
				knowledge: "exact",
				basis: ["billed"],
				price_versions: [],
			},
			{
				channel: "image",
				provider: "openai-sub",
				model: "",
				label: "",
				units: 1,
				unit: "images",
				amount_micro: 500_000,
				knowledge: "exact",
				basis: ["subscription_api_equivalent"],
				price_versions: [],
			},
		],
		children: { total_micro: 0, knowledge: "exact" },
	};
	const cost = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: channels },
		null,
		{ costChannels: true },
	);
	assert.equal(cost.text, "$1.50");
	const breakdown = channelBreakdown(cost.channels);
	assert.equal(
		breakdown.summary,
		"Total $1.50 · Billed $1.00 · Included $0.500 (API-equivalent)",
	);
	assert.deepEqual(
		breakdown.rows.map((row) => [row.name, row.amount, row.basis]),
		[
			["Image · radient", "$1.00", "Billed"],
			["Image · openai-sub", "$0.500", "Included"],
		],
	);
});

test("unknown channel and basis words pass through rather than vanish", () => {
	// The vocabulary belongs to the backend: a metered channel this build has
	// never heard of must render with its own word (and its own row), not be
	// dropped from the breakdown or crash it. TWO paths, one answer: without a
	// vocabulary the old maps echo the spelling; with one, a spelling it does
	// not name echoes itself (the fallback core applies too) — this module's
	// map must NOT fill in "API-equivalent" for a spelling core left
	// unregistered, which is the subscription claim §5.1 forbids.
	const row = {
		channel: "hologram",
		provider: "",
		model: "",
		label: "",
		units: 2,
		unit: "projections",
		amount_micro: 1000,
		knowledge: "exact",
		basis: ["holographic"],
		price_versions: [],
	};
	assert.equal(channelRowName(row), "Hologram");
	assert.deepEqual(channelBasisWords(["holographic"]), ["Holographic"]);
	const published = {
		...SPEND_CHANNELS,
		total_micro: 1000,
		knowledge: "exact",
		rows: [row],
		by_basis: {
			billed: 0,
			subscription_api_equivalent: 0,
			estimated: 0,
			not_tracked_calls: 0,
		},
		children: { total_micro: 0, knowledge: "exact" },
	};
	const {
		breakdown: _breakdown,
		vocabulary: _vocabulary,
		...legacy
	} = published;
	for (const object of [legacy, published]) {
		const cost = sessionCost(
			{ ...CHANNEL_STATE, spend_channels: object },
			null,
			{ costChannels: true },
		);
		assert.deepEqual(channelBreakdown(cost.channels).rows, [
			{
				name: "Hologram",
				amount: "$0.0010",
				basis: "Holographic",
				channel: "hologram",
				amountMicro: 1000,
				floor: false,
			},
		]);
	}
});

test("the remaining money is the published not_tracked_micro, never a re-sum", () => {
	/*
	 * Round 2's MAJOR, as a discriminator: TWO inference rows whose amounts
	 * would sum to $1.00 beside a published `not_tracked_micro` of $0.950.
	 * The old code printed the sum ($1.00 — a figure that appears nowhere on
	 * the wire); the line must print the published $0.950.
	 */
	const twoRows = {
		...SPEND_CHANNELS,
		total_micro: 1_066_000,
		knowledge: "partial",
		by_basis: {
			billed: 53_000,
			subscription_api_equivalent: 53_000,
			estimated: 10_000,
			not_tracked_micro: 950_000,
			not_tracked_calls: 1,
		},
		rows: [
			{ ...SPEND_CHANNELS.rows[0], amount_micro: 900_000 },
			{
				...SPEND_CHANNELS.rows[0],
				provider: "openai",
				model: "gpt-6",
				label: "openai/gpt-6",
				amount_micro: 100_000,
			},
			...SPEND_CHANNELS.rows.slice(1),
		],
	};
	const cost = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: twoRows },
		null,
		{ costChannels: true },
	);
	const summary = channelBreakdown(cost.channels).summary;
	assert.match(summary, /\$0\.950 without a tracked basis yet/);
	assert.doesNotMatch(summary, /\$1\.00/);
});

test("an absent not_tracked_micro prints the count with no money clause", () => {
	/*
	 * Older producers omit the key (ADDITIVE on v1): the line must say the
	 * count without a money figure it could not know — the tolerant fallback
	 * on the UI side.
	 */
	const { not_tracked_micro: _omitted, ...byBasis } = SPEND_CHANNELS.by_basis;
	const cost = sessionCost(
		{
			...CHANNEL_STATE,
			spend_channels: { ...SPEND_CHANNELS, by_basis: byBasis },
		},
		null,
		{ costChannels: true },
	);
	const summary = channelBreakdown(cost.channels).summary;
	assert.match(summary, /1 record without a price/);
	assert.doesNotMatch(summary, /without a tracked basis yet/);
});

test("the remainder carries the lower-bound mark when its money is a floor", () => {
	// A floored inference row (its own row reads ≥$0.900) must not leave the
	// line saying a plain figure: the strip prefixes the band's ≥ (round 2,
	// MINOR-2). The panel's `+` register is pinned in analytics-channels.
	const flooredRow = { ...SPEND_CHANNELS.rows[0], knowledge: "partial" };
	const floored = sessionCost(
		{
			...CHANNEL_STATE,
			spend_channels: {
				...SPEND_CHANNELS,
				rows: [flooredRow, ...SPEND_CHANNELS.rows.slice(1)],
			},
		},
		null,
		{ costChannels: true },
	);
	assert.match(
		channelBreakdown(floored.channels).summary,
		/≥\$1\.42 without a tracked basis yet/,
	);
	// A floored CHILDREN block floors the remainder too — the children bundle
	// is the other contributor `not_tracked_micro` sums.
	const flooredChildren = sessionCost(
		{
			...CHANNEL_STATE,
			spend_channels: {
				...SPEND_CHANNELS,
				total_micro: 1_516_000,
				by_basis: { ...SPEND_CHANNELS.by_basis, not_tracked_micro: 1_400_000 },
				children: { total_micro: 500_000, knowledge: "partial" },
			},
		},
		null,
		{ costChannels: true },
	);
	assert.match(
		channelBreakdown(flooredChildren.channels).summary,
		/≥\$1\.40 without a tracked basis yet \(\$0\.500 subagent sessions\)/,
	);
});

test("the children share is named inside the remainder it belongs to", () => {
	/*
	 * `not_tracked_micro` already includes the children bundle, so the share
	 * is a parenthetical of the remainder rather than a free-standing part: a
	 * separate $0.50 clause would read as an extra summand and break the very
	 * reconciliation the line exists for. 0.116 + 1.400 == 1.516, the
	 * published total.
	 */
	const cost = sessionCost(
		{
			...CHANNEL_STATE,
			spend_channels: {
				...SPEND_CHANNELS,
				total_micro: 1_516_000,
				by_basis: { ...SPEND_CHANNELS.by_basis, not_tracked_micro: 1_400_000 },
				children: { total_micro: 500_000, knowledge: "exact" },
			},
		},
		null,
		{ costChannels: true },
	);
	const summary = channelBreakdown(cost.channels).summary;
	assert.match(
		summary,
		/\$1\.40 without a tracked basis yet \(\$0\.500 subagent sessions\)/,
	);
	assert.equal(cost.total, 1.516);
});

test("the v1 guard accepts only what this build can render", () => {
	assert.equal(spendChannelsUsable(SPEND_CHANNELS), true);
	assert.equal(spendChannelsUsable(null), false);
	assert.equal(spendChannelsUsable(undefined), false);
	assert.equal(spendChannelsUsable({ ...SPEND_CHANNELS, version: 2 }), false);
	assert.equal(
		spendChannelsUsable({ ...SPEND_CHANNELS, total_micro: 1.5 }),
		false,
	);
	assert.equal(spendChannelsUsable({ ...SPEND_CHANNELS, rows: null }), false);
});

test("every session-status producer threads the channel gate", () => {
	/*
	 * A SOURCE PIN, not a render. The defect class this closes is a mount that
	 * builds a session status and forgets `costChannels`: the config run page
	 * shipped exactly that (review round 1, MINOR-1/Q3), rendering the
	 * inference-only figure beside a pane showing the published total. The scan
	 * keeps the rule whole for any FUTURE producer: every non-story source file
	 * that writes `sessionStatus=` must also name the gate. Stories pass their
	 * own fixtures and are exempt (a story without the gate IS the legacy
	 * fixture), as are tests.
	 *
	 * File presence alone is NOT enough (round 2, MINOR-3): a dropped BRANCH in
	 * `config-composer.tsx` still passed, because the file names the gate
	 * somewhere. So each `sessionStatus=` expression is extracted (balanced
	 * braces — these sites hold no brace-bearing strings or comments, and a
	 * drift fails loudly rather than silently) and must carry at least one
	 * `costChannels:` per `frontend:`/shorthand status literal it builds; the
	 * two multi-site files additionally pin their counts (chat-page's builder
	 * memo plus two sites, the config page's two branches).
	 */
	const root = join(ROOT, "src/renderer/src");
	const files = readdirSync(root, { recursive: true })
		.filter((file) => typeof file === "string" && file.endsWith(".tsx"))
		.filter((file) => !file.includes(".stories.") && !file.includes(".test."));
	const producers = files.filter((file) =>
		/sessionStatus\s*=/.test(readFileSync(join(root, file), "utf8")),
	);
	/*
	 * The five mounts: chat-page (builder memo + sites, one file), chat-content
	 * (forwards the already-gated prop), mini-composer, project-quick-send and
	 * the config run page. The count guards the scan itself from silently
	 * matching nothing.
	 */
	assert.ok(
		producers.length >= 5,
		`expected the known producers, found: ${producers.join(", ")}`,
	);
	for (const file of producers) {
		const text = readFileSync(join(root, file), "utf8");
		assert.ok(
			/costChannels/.test(text),
			`${file} writes sessionStatus= but does not thread costChannels`,
		);
		let cursor = text.indexOf("sessionStatus=");
		while (cursor !== -1) {
			let depth = 0;
			let end = cursor;
			for (
				let index = cursor + "sessionStatus=".length;
				index < text.length;
				index += 1
			) {
				const character = text[index];
				if (character === "{") depth += 1;
				else if (character === "}") {
					depth -= 1;
					if (depth === 0) {
						end = index;
						break;
					}
				}
			}
			const expression = text.slice(cursor, end + 1);
			const gates = (expression.match(/costChannels\s*:/g) ?? []).length;
			const literals = (expression.match(/(?<!\.)frontend\s*[:,]/g) ?? [])
				.length;
			assert.ok(
				gates >= literals,
				`${file} builds ${literals} status literal(s) at ${cursor} but threads ${gates} gate(s)`,
			);
			cursor = text.indexOf("sessionStatus=", cursor + 1);
		}
	}
	/*
	 * The counts for the two multi-site files: chat-page builds its live status
	 * in a memo beside two inline sites (3 gates), and the config page threads
	 * BOTH of its branches (2 gates — dropping either branch is the regression
	 * round 2 reproduced).
	 */
	for (const [file, expected] of [
		["features/chat/components/chat-page.tsx", 3],
		["features/agents/config-run/config-composer.tsx", 2],
	]) {
		const count = (
			readFileSync(join(root, file), "utf8").match(/costChannels:/g) ?? []
		).length;
		assert.ok(
			count >= expected,
			`${file} threads ${count} gate(s); expected at least ${expected}`,
		);
	}
});

/* ---- 3c. cost: the golden fixture and the field the UI types against ------ */

test("the golden fixture is the frozen v1 wire shape", () => {
	// The backend pins this same file with a golden test; if the wire's shape
	// moves, the UI's copy has to be re-cut deliberately rather than acquire a
	// field nobody decided to support.
	assert.equal(SPEND_CHANNELS.version, 1);
	assert.equal(typeof SPEND_CHANNELS.tracked, "boolean");
	assert.ok(Number.isInteger(SPEND_CHANNELS.total_micro));
	assert.ok(
		["unknown", "partial", "floor", "exact"].includes(SPEND_CHANNELS.knowledge),
	);
	for (const key of [
		"billed",
		"subscription_api_equivalent",
		"estimated",
		"not_tracked_calls",
	]) {
		assert.equal(typeof SPEND_CHANNELS.by_basis[key], "number", key);
	}
	for (const row of SPEND_CHANNELS.rows) {
		assert.equal(typeof row.channel, "string");
		assert.ok("amount_micro" in row);
		assert.ok(Array.isArray(row.basis));
		assert.ok(Array.isArray(row.price_versions));
	}
	assert.ok(Number.isInteger(SPEND_CHANNELS.children.total_micro));
	/*
	 * The ADDITIVE sections (§7.3), asserted OFF the backend's golden file for
	 * the same reason as everything above: when the wire moves, this copy must
	 * be re-cut deliberately, not drift. The properties are the reader's
	 * contract — the two partitions each reconcile to the published total, the
	 * entry keys the reader consumes exist, and the vocabulary covers every id
	 * and spelling the object names.
	 */
	for (const dimension of ["by_agent", "by_source"]) {
		assert.ok(Array.isArray(SPEND_CHANNELS.breakdown[dimension]), dimension);
		assert.equal(
			SPEND_CHANNELS.breakdown[dimension].reduce(
				(total, entry) => total + (entry.amount_micro ?? 0),
				0,
			),
			SPEND_CHANNELS.total_micro,
			`${dimension} must reconcile to the published total`,
		);
		for (const entry of SPEND_CHANNELS.breakdown[dimension]) {
			assert.equal(typeof entry.id, "string");
			assert.equal(typeof entry.label, "string");
			assert.ok("amount_micro" in entry);
			assert.ok(Number.isInteger(entry.unstated_records));
			assert.ok(Array.isArray(entry.bases));
		}
	}
	const vocabulary = SPEND_CHANNELS.vocabulary;
	/* `inference`+`image`+`search`+`read` — every id the rows and the source
	 * entries name, which is what "the vocabulary covers the object" means. */
	const ids = new Set([
		...SPEND_CHANNELS.rows.map((row) => row.channel),
		...SPEND_CHANNELS.breakdown.by_source.map((entry) => entry.id),
	]);
	for (const id of ids) assert.ok(vocabulary.channels[id]?.label, id);
	const spellings = new Set([
		...SPEND_CHANNELS.rows.flatMap((row) => row.basis),
		...SPEND_CHANNELS.breakdown.by_agent.flatMap((entry) => entry.bases),
		...SPEND_CHANNELS.breakdown.by_source.flatMap((entry) => entry.bases),
	]);
	for (const basis of spellings) {
		assert.equal(typeof vocabulary.bases[basis]?.marker, "string", basis);
		assert.equal(typeof vocabulary.bases[basis]?.source_class, "string", basis);
	}
	// The one noted basis: plan-funded money says so, in core's own words and
	// with its own class; every paygo basis renders nothing.
	assert.equal(
		vocabulary.bases.subscription_api_equivalent.source_class,
		"subscription",
	);
	assert.match(
		vocabulary.bases.subscription_api_equivalent.note,
		/subscription/,
	);
	assert.equal(vocabulary.bases.billed.note, undefined);
	assert.equal(vocabulary.bases.estimated.note, undefined);
});

test("the contract declares the published field, and the strip reads it", () => {
	/*
	 * The UI contract test the design asks for (§7): if `spend_channels`
	 * disappears from the state type, nothing else here would notice \u2014 the
	 * wire keeps the field whatever the type says, and `extra="allow"` on the
	 * Python side tolerates a reader without it. Asserted against the source
	 * text for the reason the picker-wiring checks give: types do not exist to
	 * a Node test, and the pairing is only real if the component uses it.
	 */
	const contract = readFileSync(
		join(ROOT, "src/shared/desktop-session-contract.ts"),
		"utf8",
	);
	assert.match(
		contract,
		/spend_channels\?: CanonicalSpendChannels \| null;/,
		"the state type must declare the published channel object",
	);
	assert.match(contract, /export type CanonicalSpendChannels = \{/);
	assert.match(contract, /export type CanonicalSpendChannelRow = \{/);
	const strip = readFileSync(
		join(
			ROOT,
			"src/renderer/src/features/chat/session-status/session-status-strip.tsx",
		),
		"utf8",
	);
	assert.match(
		strip,
		/ChannelTooltipBody cost=\{cost\} reading=\{cost\.channels\}/,
		"the strip's tooltip must render the breakdown",
	);
	assert.match(
		strip,
		/channelBreakdown\(reading\)/,
		"the tooltip body must compose the breakdown through the shared builder",
	);
	assert.match(
		strip,
		/costChannels = false,/,
		"the strip must gate the branch on the capability prop",
	);
	// The additive types and the sections the body renders (the design's §7
	// file list): a contract that stopped declaring them would leave the strip
	// compiling against nothing, and a body that stopped rendering a block
	// would be a silent regression no wire test could see.
	assert.match(contract, /export type CanonicalSpendBreakdownEntry = \{/);
	assert.match(contract, /export type CanonicalSpendBreakdown = \{/);
	assert.match(contract, /export type CanonicalSpendBasisMeta = \{/);
	assert.match(contract, /export type CanonicalSpendVocabulary = \{/);
	assert.match(contract, /breakdown\?: CanonicalSpendBreakdown;/);
	assert.match(contract, /vocabulary\?: CanonicalSpendVocabulary;/);
	assert.match(
		strip,
		/breakdown\.byAgent\.length > 0/,
		"the strip must render the compact by-agent block",
	);
	assert.match(
		strip,
		/breakdown\.bySource\.map\(\(entry, index\)/,
		"the strip must render the by-source entries",
	);
	assert.match(
		strip,
		/breakdown\.notes\.map\(/,
		"the strip must render the explanatory note lines",
	);
	// The boundary between the two partitions (design round 1, D1): the rule
	// renders only when BOTH lists are present, and it is the carrier of "two
	// views, never added together". A removal would make the two lists read as
	// one — the finding the round filed — so it is pinned like the blocks it
	// separates.
	assert.match(
		strip,
		/breakdown\.byAgent\.length > 0 && breakdown\.bySource\.length > 0/,
		"the strip must separate the two partitions",
	);
	assert.match(
		strip,
		/border-t border-hairline/,
		"the separation must be the decorative hairline",
	);
});

/* ---- 3c. cost: the additive breakdown and vocabulary -------------------- */

test("a new channel and basis render from the published vocabulary with zero UI edits", () => {
	/*
	 * The auto-extension contract (§5.3): core registers a channel (`video`)
	 * and a basis (`video_credits`), publishes their vocabulary, and this hover
	 * renders them — label, marker, row name and all — with NO edit to this
	 * repo. The object below is TEST DATA only: nothing in `session-cost.ts`
	 * knows the word `video`, which is the point. The row's own words, the
	 * entry's markers and its label all come off the wire.
	 */
	const channels = {
		version: 1,
		tracked: true,
		total_micro: 253_000,
		knowledge: "exact",
		by_basis: {
			billed: 0,
			subscription_api_equivalent: 0,
			estimated: 0,
			video_credits: 253_000,
			not_tracked_calls: 0,
		},
		rows: [
			{
				channel: "video",
				provider: "radient",
				model: "veo-3",
				label: "",
				units: 2,
				unit: "clips",
				amount_micro: 253_000,
				knowledge: "exact",
				basis: ["video_credits"],
				price_versions: [],
			},
		],
		children: { total_micro: 0, knowledge: "exact" },
		breakdown: {
			by_agent: [
				{
					id: "parent",
					label: "Parent agent",
					amount_micro: 253_000,
					knowledge: "exact",
					unstated_records: 0,
					bases: ["video_credits"],
				},
			],
			by_source: [
				{
					id: "video",
					label: "Video",
					amount_micro: 253_000,
					knowledge: "exact",
					unstated_records: 0,
					bases: ["video_credits"],
				},
			],
		},
		vocabulary: {
			channels: { video: { label: "Video" } },
			bases: {
				video_credits: {
					label: "video credits",
					source_class: "paygo",
					marker: "video credits",
				},
			},
		},
	};
	const cost = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: channels },
		null,
		{ costChannels: true },
	);
	const breakdown = channelBreakdown(cost.channels);
	assert.equal(breakdown.rows[0].name, "Video · radient/veo-3");
	assert.deepEqual(
		breakdown.bySource.map((entry) => [
			entry.name,
			entry.amount,
			entry.markers,
		]),
		[["Video", "$0.253", "Video credits"]],
	);
	assert.deepEqual(
		breakdown.byAgent.map((entry) => [entry.name, entry.markers]),
		[["Parent agent", "Video credits"]],
	);
	// No note was invented and no legacy word leaked in: the register is
	// exactly the vocabulary's.
	assert.deepEqual(breakdown.notes, []);
});

test("paygo-only money renders its markers and no note", () => {
	/*
	 * The pass an API-key user must get (§6.3): `billed`/`estimated` are paygo,
	 * carry no note, and nothing about a subscription may render — no marker,
	 * no clause, no sentence. Built from the fixture with only the paygo
	 * buckets left so the contrast with the subscription case is the money.
	 */
	const channels = {
		...SPEND_CHANNELS,
		total_micro: 10_000,
		knowledge: "exact",
		by_basis: {
			billed: 0,
			subscription_api_equivalent: 0,
			estimated: 10_000,
			not_tracked_calls: 0,
		},
		rows: SPEND_CHANNELS.rows.slice(3),
		children: { total_micro: 0, knowledge: "exact" },
		breakdown: {
			by_agent: [
				{
					id: "parent",
					label: "Parent agent",
					amount_micro: 10_000,
					knowledge: "exact",
					unstated_records: 0,
					bases: ["estimated"],
				},
			],
			by_source: [
				{
					id: "search",
					label: "Search",
					amount_micro: 8_000,
					knowledge: "exact",
					unstated_records: 0,
					bases: ["estimated"],
				},
				{
					id: "read",
					label: "Read",
					amount_micro: 2_000,
					knowledge: "exact",
					unstated_records: 0,
					bases: ["estimated"],
				},
			],
		},
	};
	const cost = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: channels },
		null,
		{ costChannels: true },
	);
	const breakdown = channelBreakdown(cost.channels);
	assert.deepEqual(
		breakdown.bySource.map((entry) => entry.markers),
		["Estimated", "Estimated"],
	);
	assert.deepEqual(breakdown.notes, []);
	assert.equal(breakdown.planClause, null);
	assert.doesNotMatch(breakdown.summary, /subscription/i);
});

test("a malformed entry is dropped while the body stands", () => {
	/*
	 * The wire may break this shape (§10.3 state 8): a non-object entry, an
	 * entry without its label, an entry without either key. Each is dropped —
	 * an entry whose name cannot be printed must not sit in the list under a
	 * name of "" — and the rest of the body (rows, summary) stands, because
	 * the object is still the truth about everything else.
	 */
	const channels = {
		...SPEND_CHANNELS,
		breakdown: {
			by_agent: [
				null,
				{ id: "parent" },
				{
					id: "subagents",
					label: "Subagents",
					amount_micro: 520_000,
					knowledge: "exact",
					unstated_records: 0,
					bases: ["billed"],
				},
			],
			by_source: [
				{
					id: "image",
					label: "Image",
					amount_micro: 126_000,
					knowledge: "partial",
					unstated_records: 1,
					bases: ["billed"],
				},
				{},
			],
		},
	};
	const cost = sessionCost(
		{ ...CHANNEL_STATE, spend_channels: channels },
		null,
		{ costChannels: true },
	);
	const breakdown = channelBreakdown(cost.channels);
	assert.deepEqual(
		breakdown.byAgent.map((entry) => entry.name),
		["Subagents"],
	);
	assert.deepEqual(
		breakdown.bySource.map((entry) => entry.name),
		["Image"],
	);
	assert.equal(breakdown.rows.length, 5);
	assert.match(breakdown.summary, /Billed \$0\.053/);
});

/* ---- 4. context: the two ladders and their union ------------------------ */

test("the band tuples match the Python constants exactly", () => {
	assert.deepEqual(
		CONTEXT_COLOR_BANDS.map((b) => [...b]),
		[
			[500_000, "danger"],
			[200_000, "label"],
		],
	);
	assert.deepEqual(
		CONTEXT_COLOR_WINDOW_BANDS.map((b) => [...b]),
		[
			[0.8, "danger"],
			[0.55, "label"],
		],
	);
});

test("the absolute ladder alone governs when the window is unknown", () => {
	// `window <= 0` falls back to the absolute ladder, since a percentage needs
	// a denominator.
	assert.equal(contextSemanticColor(10_000, 0), "signal");
	assert.equal(contextSemanticColor(250_000, 0), "label");
	assert.equal(contextSemanticColor(600_000, 0), "danger");
	// And a negative window is the same unknown, not a ratio.
	assert.equal(contextSemanticColor(600_000, -1), "danger");
});

test("the proportional ladder is what makes a small window legible", () => {
	// 70% of the registry's windowed models are 200k or smaller; on those the
	// absolute rungs are unreachable, so without this ladder the reading stayed
	// calm at 100% full with compaction already due.
	assert.equal(contextSemanticColor(120_000, 200_000), "label"); // 60%
	assert.equal(contextSemanticColor(180_000, 200_000), "danger"); // 90%
	assert.equal(contextSemanticColor(100_000, 200_000), "signal"); // 50%
});

test("the warmer of the two ladders wins, in both directions", () => {
	// Absolute says danger (over 500k), proportional says calm (25% of 2M).
	assert.equal(contextSemanticColor(600_000, 2_000_000), "danger");
	// Absolute says calm (under 200k), proportional says danger (90% of 100k).
	assert.equal(contextSemanticColor(90_000, 100_000), "danger");
	// Absolute says label (over 200k), proportional says danger (85% of 300k).
	assert.equal(contextSemanticColor(255_000, 300_000), "danger");
	// Absolute says danger, proportional says label — danger survives.
	assert.equal(contextSemanticColor(600_000, 1_000_000), "danger");
});

test("both ladders compare strictly greater-than, so a boundary stays calm", () => {
	// A value sitting exactly on a boundary keeps the calmer colour, so a number
	// hovering there does not flicker between two hues.
	assert.equal(contextSemanticColor(200_000, 0), "signal");
	assert.equal(contextSemanticColor(200_001, 0), "label");
	assert.equal(contextSemanticColor(500_000, 0), "label");
	assert.equal(contextSemanticColor(500_001, 0), "danger");
	// Proportional: exactly 55% and exactly 80% of the window.
	assert.equal(contextSemanticColor(55_000, 100_000), "signal");
	assert.equal(contextSemanticColor(55_001, 100_000), "label");
	assert.equal(contextSemanticColor(80_000, 100_000), "label");
	assert.equal(contextSemanticColor(80_001, 100_000), "danger");
});

/* ---- 5. context: how it is spelled -------------------------------------- */

test("format_context_tokens and format_window spell a number and a label differently", () => {
	assert.equal(formatContextTokens(999), "999");
	assert.equal(formatContextTokens(12_400), "12.4k");
	assert.equal(formatContextTokens(1_200_000), "1.2m");
	// A whole window renders without a decimal: the denominator is a label, not
	// a measurement. Capital M against the measurement's lower-case m.
	assert.equal(formatWindow(1_000_000), "1M");
	assert.equal(formatWindow(1_500_000), "1.5M");
	assert.equal(formatWindow(200_000), "200k");
	assert.equal(formatWindow(128_000), "128k");
	assert.equal(formatWindow(512), "512");
});

test("a reading with no window reports against an explicit unknown", () => {
	// A percentage needs a denominator, so the spend is reported against `—`
	// rather than against an invented window.
	assert.equal(contextSpelling(12_400, 0), "12.4k/\u2014");
	// Nothing to report disappears on the same test at every caller.
	assert.equal(contextSpelling(0, 128_000), "");
	assert.equal(contextSpelling(-5, 128_000), "");
});

test("a rounded 0% over a real reading is refused", () => {
	// A child holding three thousand tokens is not holding none — the same
	// refusal `format_cost` makes of a confident `$0.0000`.
	assert.equal(contextSpelling(40, 1_000_000), "<0.1%/1M");
	assert.equal(contextSpelling(12_977, 128_000), "10.1%/128k");
	assert.equal(contextSpelling(1_000_000, 1_000_000), "100.0%/1M");
});

/* ---- 6. context: the four honest states --------------------------------- */

test("no reading yet is a state, not a zero", () => {
	const reading = contextReading({
		context_tokens: null,
		context_window: 128_000,
	});
	assert.equal(reading.status, "no-reading");
	assert.equal(reading.fraction, null);
	assert.equal(reading.spelling, "");
	// Calm, because there is no reading to be alarmed about.
	assert.equal(reading.rung, "signal");
});

test("an unknown window yields absolute tokens and no arc", () => {
	const reading = contextReading({
		context_tokens: 240_000,
		context_window: null,
	});
	assert.equal(reading.status, "window-unknown");
	assert.equal(
		reading.fraction,
		null,
		"no denominator means no fraction to sweep",
	);
	assert.equal(reading.spelling, "240.0k/\u2014");
	// The absolute ladder still governs the colour.
	assert.equal(reading.rung, "label");
	const lines = contextTooltipLines(reading);
	assert.ok(
		lines.some((line) => /not known/.test(line)),
		lines.join(" | "),
	);
});

test("an estimate is marked, and a measurement is not", () => {
	const estimate = contextReading({
		context_tokens: 50_000,
		context_window: 128_000,
		context_is_estimate: true,
	});
	assert.equal(estimate.status, "estimate");
	assert.ok(
		contextTooltipLines(estimate).some((line) => /estimate/.test(line)),
	);
	const measured = contextReading({
		context_tokens: 50_000,
		context_window: 128_000,
		context_is_estimate: false,
	});
	assert.equal(measured.status, "measured");
	assert.ok(
		!contextTooltipLines(measured).some((line) => /estimate/.test(line)),
	);
});

test("a saturated window clamps the arc but not the number", () => {
	// The arc cannot sweep past its own circle; the tooltip must still say the
	// window is full, because that is the moment compaction is overdue.
	const reading = contextReading({
		context_tokens: 150_000,
		context_window: 128_000,
	});
	assert.equal(reading.fraction, 1);
	assert.equal(reading.rung, "danger");
	assert.equal(reading.spelling, "117.2%/128k");
});

test("the tooltip names the model maximum only when it differs from the budget", () => {
	// Repeating the same number under a second label reads as two facts and is
	// one.
	const reading = contextReading({
		context_tokens: 10_000,
		context_window: 200_000,
	});
	assert.ok(
		!contextTooltipLines(reading, 200_000).some((l) => /Model maximum/.test(l)),
	);
	assert.ok(
		contextTooltipLines(reading, 1_000_000).some((l) =>
			/Model maximum: 1M/.test(l),
		),
	);
});

/* ---- 7. the model name and the effort ladder ---------------------------- */

test("display_name wins, model_id is the fallback, and the selector is the tooltip", () => {
	assert.deepEqual(
		modelIdentity({
			provider: "anthropic",
			model_id: "claude-opus-5",
			display_name: "Claude Opus 5",
		}),
		{
			name: "Claude Opus 5",
			selector: "anthropic/claude-opus-5",
		},
	);
	// `""` means resolution found none, which is why readers fall back rather
	// than treat the field as authoritative.
	assert.equal(
		modelIdentity({ provider: "x", model_id: "m", display_name: "" }).name,
		"m",
	);
	// An older backend that never sends the field at all.
	assert.equal(modelIdentity({ provider: "x", model_id: "m" }).name, "m");
	// Nothing to name.
	assert.equal(modelIdentity({ provider: "", model_id: "" }), null);
	assert.equal(modelIdentity(null), null);
});

test("the aggregator router prints title case, and only behind an aggregator", () => {
	// `auto` behind an aggregator is the ROUTER — the synthetic meta-model the
	// provider serves as the route itself — so it prints `Auto` rather than the
	// raw id. Mirrors `_ROUTER_NAMES` (`model/naming.py`).
	assert.equal(
		modelIdentity({ provider: "radient", model_id: "auto" }).name,
		"Auto",
	);
	assert.equal(
		modelIdentity({ provider: "openrouter", model_id: "auto" }).name,
		"Auto",
	);
	// The provider-scoped spelling an aggregator may hand back whole.
	assert.equal(
		modelIdentity({ provider: "openrouter", model_id: "openrouter/auto" }).name,
		"Auto",
	);
	// `radient-key` is the same hosting under its keyed spelling.
	assert.equal(
		modelIdentity({ provider: "radient-key", model_id: "auto" }).name,
		"Auto",
	);
	// The SELECTOR is what the app identifies the model by, so it is unchanged —
	// only the human form is renamed.
	assert.equal(
		modelIdentity({ provider: "radient", model_id: "auto" }).selector,
		"radient/auto",
	);
	// GATED ON THE PROVIDER: `auto` is an ORDINARY model everywhere else, so an
	// id-only lookup would rename a local model the user named `auto`.
	for (const provider of ["ollama", "openai", "anthropic"]) {
		assert.equal(
			modelIdentity({ provider, model_id: "auto" }).name,
			"auto",
			`${provider}/auto is not a router`,
		);
	}
});

test("_effort_label's three states", () => {
	// An explicit level is the ordinary case.
	assert.equal(
		effortState({
			model_id: "m",
			reasoning_effort: "HIGH",
			reasoning_efforts: ["low", "high"],
		}).label,
		"high",
		"the label is lower-cased, as `str(explicit).strip().lower()`",
	);
	// A ladder with nothing set reads `auto` — the word `/effort auto` uses.
	assert.equal(
		effortState({
			model_id: "m",
			reasoning_effort: null,
			reasoning_efforts: ["low", "high"],
		}).label,
		"auto",
	);
	// A reasoning model with an EMPTY ladder: `reasoning` is all that can
	// honestly be said, and there is nothing to open.
	const noLadder = effortState({
		model_id: "m",
		reasoning: true,
		reasoning_effort: null,
		reasoning_efforts: [],
	});
	assert.equal(noLadder.label, "reasoning");
	assert.equal(
		noLadder.adjustable,
		false,
		"a picker with nothing in it is a dead control",
	);
	// A non-reasoning model renders nothing, which is what makes the chip's
	// presence informative.
	assert.equal(
		effortState({
			model_id: "m",
			reasoning: false,
			reasoning_effort: null,
			reasoning_efforts: [],
		}),
		null,
	);
});

test("an older backend with no ladder field degrades rather than claiming `auto`", () => {
	// A fourth state the Python has no equivalent for: the ladder is not empty,
	// it is UNKNOWN. `auto` asserts a ladder exists, so it is not available.
	const older = effortState({
		model_id: "m",
		reasoning_effort: null,
		reasoning_default_effort: "medium",
	});
	assert.equal(older.label, "medium");
	assert.equal(older.adjustable, false);
	// With no default either, there is nothing honest to show.
	assert.equal(effortState({ model_id: "m", reasoning_effort: null }), null);
	// But an explicit level on such a backend is still adjustable: the level
	// came from somewhere, so the owner's `/effort` knows the rungs.
	assert.equal(
		effortState({ model_id: "m", reasoning_effort: "low" }).adjustable,
		true,
	);
});

test("the effort VALUE is title-cased for display, and the raw level is untouched", () => {
	// The chip and the picker print a level beside the model name, which is
	// already `Auto` after the router-name fix, so the value column is cased
	// alike. `effortDisplay` is the one owner of that casing.
	assert.equal(effortDisplay("auto"), "Auto");
	assert.equal(effortDisplay("high"), "High");
	assert.equal(effortDisplay("low"), "Low");
	assert.equal(effortDisplay("medium"), "Medium");
	assert.equal(effortDisplay("HIGH"), "High", "cased from any input case");
	assert.equal(effortDisplay("none"), "None");
	assert.equal(effortDisplay("xhigh"), "xHigh");
	// STATE words are NOT levels: they pass through so the sentence stays
	// `Reasoning effort: reasoning.` / `Reasoning effort: unknown.`
	assert.equal(effortDisplay("reasoning"), "reasoning");
	assert.equal(effortDisplay("unknown"), "unknown");
	// A rung this file does not know is likewise left alone rather than cased
	// into a name it is not.
	assert.equal(effortDisplay("turbo"), "turbo");
	assert.equal(effortDisplay(""), "");
	// DISPLAY-ONLY: the value a consumer sends/compares stays lowercase, which
	// is what makes casing at the render site safe rather than a wire change.
	assert.equal(
		effortState({
			model_id: "m",
			reasoning_effort: "high",
			reasoning_efforts: ["low", "high"],
		}).label,
		"high",
		"the state's label stays the raw lowercase level",
	);
});

/* ---- 7b. the fast dial: the tri-state the badge and the row share ------- */

test("the fast dial is a tri-state, and `nothing` is not an OFF", () => {
	// Mirrors `_fast_label` (defined in `local_operator/tui/app.py`; its word is
	// what `tui/widgets/status_line.py`'s `fast` segment paints): a segment
	// exists only when the model HAS the tier, so a spec that reports none
	// answers `null` — an `off` there would claim a dial the model does not
	// have. The badge and the row both call this; each passes the spec it shows
	// (the chip's path `pendingModel ?? inForce`, the row's the spec in force),
	// so outside an unconfirmed switch they read the same fields.
	assert.equal(fastModeState(null), null);
	assert.equal(fastModeState(undefined), null);
	assert.equal(fastModeState({}), null);
	// "No tier" is `!== true` on purpose: absent, `false`, `null` and a
	// non-boolean from a damaged frame are all the same fact to report.
	assert.equal(fastModeState({ supports_fast_mode: false }), null);
	assert.equal(fastModeState({ supports_fast_mode: null }), null);
	assert.equal(fastModeState({ supports_fast_mode: "yes" }), null);
	// With the tier present the dial is ON or OFF — and `off` is a state, not
	// `null`, because the row may print it while the badge stays hidden.
	assert.equal(
		fastModeState({ supports_fast_mode: true, fast_mode: false }),
		"off",
	);
	assert.equal(
		fastModeState({ supports_fast_mode: true, fast_mode: null }),
		"off",
	);
	assert.equal(
		fastModeState({ supports_fast_mode: true, fast_mode: true }),
		"on",
	);
});

/* ---- 8. the captured payloads ------------------------------------------- */

test("every captured backend payload renders what the TUI would render", () => {
	// The rules above are what the Python says; this is what the wire carries.
	// See the fixture header for exactly how it was captured.
	assert.ok(
		CAPTURE.captures.length >= 5,
		"the capture set should not shrink silently",
	);
	for (const capture of CAPTURE.captures) {
		const where = `capture "${capture.name}"`;
		const expect = capture.expect;
		const cost = sessionCost(capture.state);
		if ("total" in expect)
			assert.equal(cost.total, expect.total, `${where}: total`);
		if ("knowledge" in expect)
			assert.equal(cost.knowledge, expect.knowledge, `${where}: knowledge`);
		if ("costText" in expect)
			assert.equal(cost.text, expect.costText, `${where}: cost text`);

		const reading = contextReading(capture.state);
		if ("spelling" in expect)
			assert.equal(reading.spelling, expect.spelling, `${where}: spelling`);
		if ("rung" in expect)
			assert.equal(reading.rung, expect.rung, `${where}: rung`);
		if ("contextStatus" in expect)
			assert.equal(
				reading.status,
				expect.contextStatus,
				`${where}: context status`,
			);

		if (capture.model) {
			const identity = modelIdentity(capture.model);
			if ("modelName" in expect)
				assert.equal(
					identity?.name ?? null,
					expect.modelName,
					`${where}: model name`,
				);
			if ("modelSelector" in expect)
				assert.equal(
					identity?.selector,
					expect.modelSelector,
					`${where}: selector`,
				);
			const effort = effortState(capture.model);
			if ("effort" in expect)
				assert.equal(effort?.label ?? null, expect.effort, `${where}: effort`);
			if ("effortAdjustable" in expect)
				assert.equal(
					effort?.adjustable,
					expect.effortAdjustable,
					`${where}: adjustable`,
				);
		}
	}
});

test("the captured floor state is the one that proves the knowledge ORDER", () => {
	// Called out separately because it is the fixture's most load-bearing row:
	// the real backend produced `cost_knowledge: floor` alongside
	// `subagent_cost_knowledge: exact`, so a port that consulted the child
	// ledger first would report this session's spend as exact.
	const capture = CAPTURE.captures.find(
		(c) => c.state.cost_knowledge === "floor",
	);
	assert.ok(capture, "the capture set must keep a floor state");
	assert.equal(capture.state.subagent_cost_knowledge, "exact");
	assert.equal(sessionCost(capture.state).isFloor, true);
	assert.ok(sessionCost(capture.state).text.startsWith(FLOOR_MARK));
});

/* ---- 9. rounding: the mode, at every tie the strip can print -------------- */

/*
 * Round 1 shipped with 31 tests and none of them pinned a TIE, which is the
 * only class of input where a rounding MODE is observable. That is why
 * `toFixed` (half away from zero) passed review while disagreeing with Python
 * (half to even, on the exact binary value) once per 351 token counts on a 32k
 * window — the strip printed `1.3%/200k` where the real TUI band printed
 * `1.2%/200k` for the same session state.
 *
 * `scripts/fixtures/session-status-rounding-ties.json` holds the ties and the
 * string real Python prints for each. Every expected value in it came OUT of
 * the imported Python functions; none was typed by hand.
 */

test("pyFixed reproduces Python's half-to-even at exact ties", () => {
	// The ties the review and QA named specifically, spelled through the shared
	// formatter rather than through any one caller.
	assert.equal(pyFixed(0.5625, 3), "0.562");
	assert.equal(pyFixed(158.25, 1), "158.2");
	assert.equal(pyFixed(1.25, 1), "1.2");
	assert.equal(pyFixed(1.125, 2), "1.12");
	assert.equal(pyFixed(0.0625, 3), "0.062");
	// Half-to-even rounds UP when the quotient is odd, so the rule is not
	// "ties always go down" — a test that only pinned downward ties would pass
	// against truncation.
	assert.equal(pyFixed(0.375, 2), "0.38");
	assert.equal(pyFixed(1.375, 2), "1.38");
});

test("pyFixed follows the BITS, not the literal, at near-ties", () => {
	/*
	 * This is the assertion that rules out `Intl.NumberFormat`'s `halfEven`,
	 * which was the obvious fix and is wrong: it rounds the shortest decimal
	 * representation, so it treats a literal that merely LOOKS like a tie as
	 * one. Python follows the stored double.
	 */
	for (const { value, digits, py } of TIES.nearTies.cases) {
		assert.equal(pyFixed(value, digits), py, `near-tie ${value} .${digits}f`);
	}
	// Spelled out, so the reason survives a fixture edit: 12.345 is stored as
	// 12.34500000000000064, i.e. ABOVE the midpoint, so it rounds up despite
	// looking like a downward tie.
	assert.equal(pyFixed(12.345, 2), "12.35");
	assert.equal(pyFixed(2.675, 2), "2.67");
});

test("every context percentage tie prints what Python prints", () => {
	assert.ok(
		TIES.percent.length >= 50,
		"the tie set should not shrink silently",
	);
	for (const { tokens, window, py } of TIES.percent) {
		assert.equal(
			contextSpelling(tokens, window),
			`${py}/${formatWindow(window)}`,
			`percent tie ${tokens}/${window}`,
		);
	}
	// The reviewer's and QA's own reproductions, named rather than left to the
	// sweep, so a regression report can point at a line.
	assert.equal(contextSpelling(500, 200_000), "0.2%/200k");
	assert.equal(contextSpelling(2_500, 200_000), "1.2%/200k");
	assert.equal(contextSpelling(320, 128_000), "0.2%/128k");
	assert.equal(contextSpelling(2_048, 32_768), "6.2%/32.8k");
});

test("every token and window tie prints what Python prints", () => {
	for (const { tokens, py } of TIES.tokens)
		assert.equal(formatContextTokens(tokens), py, `token tie ${tokens}`);
	for (const { window, py } of TIES.window)
		assert.equal(formatWindow(window), py, `window tie ${window}`);
	// QA's reproduction: 158250 through the tokens formatter.
	assert.equal(formatContextTokens(158_250), "158.2k");
	assert.equal(formatContextTokens(1_250_000), "1.2m");
	assert.equal(formatWindow(1_250_000), "1.2M");
});

test("every cost tie prints what Python prints, in all three magnitude bands", () => {
	const bands = new Set();
	for (const { value, py } of TIES.cost) {
		assert.equal(formatCost(value), py, `cost tie ${value}`);
		bands.add(value < 0.01 ? "sub-cent" : value < 1 ? "sub-dollar" : "dollar");
	}
	// A tie set that only exercised one magnitude would leave two `toFixed`
	// calls unmeasured; `format_cost` switches precision twice.
	assert.ok(bands.has("sub-dollar"), "no sub-dollar tie in the set");
	assert.ok(bands.has("dollar"), "no dollar-magnitude tie in the set");
	assert.equal(formatCost(0.5625), "$0.562");
	assert.equal(formatCost(0.0625), "$0.062");
	assert.equal(formatCost(1.125), "$1.12");
});

test("no reading anywhere in the strip is spelled with toFixed", () => {
	/*
	 * The rule this file exists to protect is "one rounding mode, one
	 * implementation". A future edit that reaches for `toFixed` in any of the
	 * mirror modules would reintroduce R1/Q1 silently — every existing
	 * assertion above would still pass, because they pin VALUES and a new call
	 * site is a new value nobody pinned yet.
	 */
	const sources = [
		"session-cost.ts",
		"session-context.ts",
		"session-model.ts",
		"session-status-strip.tsx",
		"context-wheel.tsx",
	];
	for (const name of sources) {
		const text = readFileSync(
			join(ROOT, "src/renderer/src/features/chat/session-status", name),
			"utf8",
		);
		// `fixed-point.ts` names it in prose; these five must not CALL it.
		assert.ok(
			!/\.toFixed\s*\(/.test(text),
			`${name} calls toFixed; every reading must go through pyFixed`,
		);
	}
});

/* ---- 10. naming, cold snapshots and the picker's veto ------------------- */

/*
 * The catalogue tests that stood here are DELETED, not weakened.
 *
 * They asserted that `modelIdentity` resolves a name from
 * `frontend.model_catalogue`. Round 2 established that nothing on the desktop
 * server path ever publishes that field - its only caller is
 * `_publish_model_catalogue` in `tui/app.py` - and that for an aggregator route
 * the catalogue's own label IS the selector anyway, because the publisher
 * filters aggregated rows out (`tui/app.py:27736`) and `AGGREGATOR_PROVIDERS` is
 * exactly the set `model_label` refuses to name (Q3/Q4/U9).
 *
 * So the tests passed against a fixture describing a wire shape this app never
 * receives - coverage of a code path that could not run. They are replaced by
 * "the chip prints what the TUI band prints, over the whole registry" below,
 * which measures the real rule against the real `format_model_label`.
 */

test("a cold snapshot reports effort as unknown, not as absent", () => {
	/*
	 * U1: `GET /sessions/{id}` answers with a selector and every metadata field
	 * empty, for a model that in fact has a full ladder. Round 1 read that as
	 * "no ladder" and rendered nothing, so the effort chip vanished after every
	 * reload until the next turn ran.
	 */
	const cold = effortState({
		provider: "openai",
		model_id: "gpt-5-mini",
		display_name: "",
		reasoning: false,
		reasoning_efforts: [],
		reasoning_effort: null,
		reasoning_default_effort: null,
	});
	assert.ok(cold, "a cold snapshot must still render a reading");
	assert.equal(cold.label, "unknown");
	/*
	 * ADJUSTABLE as of round 3. This assertion said `false` because round 1
	 * reasoned a chip should not offer what it cannot describe; round 2 measured
	 * the cost (U8/U10) - this is the state every app start begins in, `/effort`
	 * succeeds in it, and an inert chip left the picker reachable only by typing
	 * the command the chip exists to replace.
	 */
	assert.equal(cold.adjustable, true);
	assert.equal(cold.knownLadder, false);

	// And a GENUINE non-reasoning model - which always arrives with a real
	// display_name - still renders nothing, so the chip's presence stays
	// informative.
	assert.equal(
		effortState({
			provider: "openai",
			model_id: "gpt-4o-mini",
			display_name: "OpenAI: GPT-4o-mini",
			reasoning: false,
			reasoning_efforts: [],
			reasoning_effort: null,
			reasoning_default_effort: null,
		}),
		null,
	);
});

test("a non-empty picker list opens a chip whose spec named no ladder", () => {
	/*
	 * Replaces "the picker's empty ladder vetoes the chip's offer", whose
	 * premise round 2 refuted: `command-entities?command=effort` and
	 * `/effort <rung>` read the SAME owner field, so an empty list is an
	 * unresolved spec rather than a refusal (U8). The veto direction is gone;
	 * what remains is the direction that adds information.
	 */
	const cold = effortState({
		provider: "openrouter",
		model_id: "openai/gpt-5-mini",
		display_name: "",
		reasoning: false,
		reasoning_efforts: [],
		reasoning_effort: null,
		reasoning_default_effort: null,
	});
	const opened = reconcileEffort(cold, [{ value: "low" }, { value: "high" }]);
	assert.equal(opened.adjustable, true);
	assert.match(opened.detail, /low, high/);

	// A spec that already named the ladder is authoritative; the list restates
	// it and must not rewrite the reading.
	const warm = effortState({
		provider: "openai",
		model_id: "gpt-5",
		display_name: "GPT-5",
		reasoning: true,
		reasoning_efforts: ["minimal", "low", "medium", "high"],
		reasoning_effort: "high",
		reasoning_default_effort: null,
	});
	assert.deepEqual(reconcileEffort(warm, [{ value: "low" }]), warm);
});

/* ---- 11. the sign, and the name the band actually prints ---------------- */

test("pyFixed carries the sign, at every precision and magnitude", () => {
	/*
	 * Round 2, R6: `exactDecimal(Math.abs(value))` destroyed the sign before the
	 * bits were read, so `negative` was permanently false and the prefixes were
	 * dead code. The round-1 suite passed 43/43 with the bug present, because
	 * not one fixture entry was negative.
	 */
	for (const { value, digits, py } of TIES.negative.pyFixed)
		assert.equal(pyFixed(value, digits), py, `pyFixed(${value}, ${digits})`);
	// The reviewer's four reproductions, named so a regression points at a line.
	assert.equal(pyFixed(-4, 0), "-4");
	assert.equal(pyFixed(-2.5, 0), "-2");
	assert.equal(pyFixed(-0.125, 2), "-0.12");
	assert.equal(pyFixed(-12.345, 1), "-12.3");
	// Half-to-even is symmetric: -2.5 -> -2 and 2.5 -> 2, both toward even.
	assert.equal(pyFixed(2.5, 0), "2");
	assert.equal(pyFixed(-3.5, 0), "-4");
});

test("formatCost prints a negative total as negative", () => {
	for (const { value, py } of TIES.negative.formatCost)
		assert.equal(formatCost(value), py, `formatCost(${value})`);
	assert.equal(formatCost(-0.0042), "$-0.0042");
	/*
	 * Four decimals, not two, and that is CORRECT: Python's own ladder is
	 * unguarded (`cost < 0.01` is true for every negative), so the sub-cent
	 * branch takes every negative there too. Mirroring the quirk is the job;
	 * "fixing" it here would be a second divergence.
	 */
	assert.equal(formatCost(-1.25), "$-1.2500");
});

test("the chip prints what the TUI band prints, over the whole registry", () => {
	/*
	 * Round 2, Q3/R8/U9: the chip preferred `display_name`, which for a reseller
	 * route is the raw LISTING name - exactly the string `model_label` refuses,
	 * because 398 of ~400 names are shared between the two shipped aggregators
	 * and none of them can say which route is answering. QA measured 445 of 563
	 * live catalogue rows disagreeing with the picker the chip opens.
	 *
	 * `scripts/fixtures/model-name-agreement.json` holds every shipped registry
	 * row and the same rows as they arrive over each aggregator, with the string
	 * the REAL `format_model_label` prints. This is that measurement, pinned.
	 */
	const check = (pool) => {
		let agree = 0;
		const differ = [];
		for (const row of pool) {
			const got = modelIdentity({
				provider: row.provider,
				model_id: row.model_id,
				display_name: row.display_name,
			}).name;
			if (got === row.band) agree++;
			else differ.push({ ...row, got });
		}
		return { agree, total: pool.length, differ };
	};

	// EVERY aggregator route must agree: this is the population round 2 measured
	// at 0/445, and the refusal rule is what closes it.
	const agg = check(NAMES.aggregator);
	assert.equal(
		agg.agree,
		agg.total,
		`aggregator rows disagreeing with the band: ${JSON.stringify(agg.differ.slice(0, 3))}`,
	);
	/*
	 * The fixture must cover EVERY aggregator the mirror names, not a subset:
	 * round 3 found it pinning openrouter and radient but not radient-key, so
	 * the population was smaller than the literal it defends (N1). Asserted
	 * against the fixture's own provider list, which is read from Python's
	 * frozenset at generation time.
	 */
	const covered = new Set(NAMES.aggregator.map((row) => row.provider));
	assert.deepEqual(
		[...covered].sort(),
		[...NAMES.aggregatorProviders].sort(),
		"every provider in AGGREGATOR_PROVIDERS must be pinned",
	);
	assert.equal(covered.size, 3, "three aggregators ship today");
	assert.ok(agg.total >= 300, "the aggregator population should not shrink");

	/*
	 * First-party rows are allowed to differ ONLY by being longer: the two
	 * remaining `model_label` steps (qualifier dropping, the `_ID_MARGIN` width
	 * fallback) both need the shipped registry index, which this app does not
	 * have. Dropping a qualifier blindly collapses 5 distinct model pairs onto
	 * one string, so the omission is deliberate - see `modelIdentity`.
	 *
	 * The assertion is the SHAPE of every difference, not a tolerated count: a
	 * chip may print a name the band shortens, never one the band refused.
	 */
	const first = check(NAMES.firstParty);
	for (const row of first.differ) {
		const bare = row.model_id.slice(row.model_id.lastIndexOf("/") + 1);
		assert.equal(
			row.got,
			row.display_name,
			`${row.provider}/${row.model_id}: a first-party difference must be the listing name itself`,
		);
		assert.notEqual(
			row.got,
			bare,
			`${row.provider}/${row.model_id}: the chip must not refuse where the band named`,
		);
		assert.ok(
			row.got.length >= row.band.length,
			`${row.provider}/${row.model_id}: chip ${row.got} is shorter than band ${row.band}`,
		);
	}
	assert.ok(
		first.agree >= 100,
		`first-party agreement regressed: ${first.agree}/${first.total}`,
	);
});

test("the refusal rules are mirrored one by one", () => {
	const name = (provider, model_id, display_name) =>
		modelIdentity({ provider, model_id, display_name }).name;
	// 1. A reseller gets no name, however good the listing name looks.
	for (const agg of ["openrouter", "radient", "radient-key"])
		assert.equal(
			name(agg, "openai/gpt-5-mini", "OpenAI: GPT-5 Mini"),
			"gpt-5-mini",
		);
	// 2. A name that echoes the id is not a name - both the whole id and the
	//    vendor-scoped tail, as `_echoes_id` has it.
	assert.equal(name("openai", "gpt-5", "gpt-5"), "gpt-5");
	assert.equal(
		name("kimi", "moonshotai/kimi-k2", "moonshotai/kimi-k2"),
		"kimi-k2",
	);
	// 3. "Unknown" is the placeholder's identity, not a model's.
	assert.equal(name("openai", "gpt-5", "Unknown"), "gpt-5");
	// Otherwise a direct provider's listing name stands.
	assert.equal(
		name("anthropic", "claude-opus-5", "Claude Opus 5"),
		"Claude Opus 5",
	);
	// And an empty name falls back to the id rather than rendering blank.
	assert.equal(name("anthropic", "claude-opus-5", ""), "claude-opus-5");
	// The selector is always the full provider-qualified form, for the tooltip.
	assert.equal(
		modelIdentity({ provider: "openrouter", model_id: "openai/gpt-5-mini" })
			.selector,
		"openrouter/openai/gpt-5-mini",
	);
});

test("an empty effort ladder is evidence of nothing", () => {
	/*
	 * Round 2, U8/U10/U11. `command-entities?command=effort` reads
	 * `remote.model.reasoning_efforts` and `/effort <rung>` validates against the
	 * same field on the same spec - one field at two times, not a policy. So an
	 * empty list means unresolved, and round 1's reading of it as "every value
	 * will be refused" made the chip inert on every cold owner while asserting a
	 * falsehood `/effort low` disproved on the next line.
	 */
	const cold = effortState({
		provider: "openrouter",
		model_id: "openai/gpt-5-mini",
		display_name: "",
		reasoning: false,
		reasoning_efforts: [],
		reasoning_effort: null,
		reasoning_default_effort: null,
	});
	assert.equal(cold.label, "unknown");
	assert.equal(cold.adjustable, true, "the cold chip must be able to find out");
	assert.match(cold.detail, /has not reported/);

	// An empty list must not overwrite that, in either direction.
	const reconciled = reconcileEffort(cold, []);
	assert.deepEqual(reconciled, cold, "an empty list changes nothing");
	assert.equal(reconcileEffort(cold, undefined).adjustable, true);
	// The sentence that made the honest copy unreachable must be gone.
	assert.doesNotMatch(reconciled.detail, /fixed reasoning effort/);
	assert.doesNotMatch(reconciled.detail, /no other level can be set/);

	// A non-empty list is real news and opens the control up.
	const opened = reconcileEffort(cold, [
		{ value: "minimal" },
		{ value: "low" },
		{ value: "medium" },
		{ value: "high" },
	]);
	assert.equal(opened.adjustable, true);
	assert.match(opened.detail, /minimal, low, medium, high/);

	// A genuine no-ladder spec still reports read-only, from the SPEC - which is
	// the only source that can say so.
	const fixed = effortState({
		provider: "openai",
		model_id: "o4-mini",
		display_name: "OpenAI o4 mini",
		reasoning: true,
		reasoning_efforts: [],
		reasoning_effort: null,
		reasoning_default_effort: null,
	});
	assert.equal(fixed.adjustable, false);
	assert.equal(reconcileEffort(fixed, []).adjustable, false, "still read-only");
});

test("an unresolved spec is told apart from a model with no levels", () => {
	/*
	 * Round 3, U12. `command-entities?command=effort` is a pure read of
	 * `remote.model.reasoning_efforts`, so on a cold owner it answers `[]` for a
	 * model that has a full ladder. The PICKER was reading that as a capability
	 * claim - "has no adjustable effort. Pick a reasoning model with /model
	 * first." - about a four-rung model, which is the same inference
	 * `reconcileEffort` had to drop. Both now ask this ONE predicate, so the
	 * chip and the picker cannot disagree about what an empty ladder means.
	 */
	const cold = {
		provider: "openrouter",
		model_id: "openai/gpt-5-mini",
		display_name: "",
		reasoning: false,
		reasoning_efforts: [],
		reasoning_effort: null,
		reasoning_default_effort: null,
	};
	assert.equal(specUnresolved(cold), true, "a cold owner is unresolved");

	// A genuine fixed-effort model is NOT unresolved: it still carries a name,
	// which is exactly what tells the two apart.
	assert.equal(
		specUnresolved({ ...cold, display_name: "GPT-5 Mini", reasoning: true }),
		false,
		"a reasoning model with a name and no rungs has really none",
	);
	// Any one of these resolving is enough to stop the claim.
	assert.equal(specUnresolved({ ...cold, reasoning_effort: "high" }), false);
	assert.equal(
		specUnresolved({ ...cold, reasoning_default_effort: "medium" }),
		false,
	);
	assert.equal(specUnresolved({ ...cold, reasoning_efforts: ["low"] }), false);
	// A session that has chosen no model at all is silent, not amnesiac.
	assert.equal(specUnresolved({ ...cold, model_id: "" }), false);
	assert.equal(specUnresolved(null), false);
	assert.equal(specUnresolved(undefined), false);

	// The chip and the picker must agree, because they share this predicate.
	assert.equal(specUnresolved(cold), effortState(cold).label === "unknown");
	// And the chip's copy names the act that actually resolves the spec, since
	// opening the picker is a read and cannot (U12).
	assert.match(effortState(cold).detail, /run \/effort <level> to set one now/);
	assert.doesNotMatch(effortState(cold).detail, /open this/);
});

test("the effort query's model reads through the hold, so a gap is not an edge", () => {
	/*
	 * Task-17, F3. The pane invalidates `commands.entities?command=effort` on an
	 * unresolved -> resolved TRANSITION of `resolvedModel`. Reading only
	 * `canonical.frontend` made every gap look like that edge: a gap drops
	 * `frontend` to null for as long as the reconnect lasts, and the
	 * replacement snapshot restored it - one null -> model flip per cycle,
	 * each spending a round trip to prove nothing had changed (measured on the
	 * rig: one refetch per gap->snapshot). This function is the fix's rule:
	 * the spec is read THROUGH THE HOLD, the same `frontend ?? heldFrontend`
	 * fallback the strip paints from.
	 */
	const live = {
		effective_model: {
			provider: "deepseek",
			model_id: "deepseek/deepseek-flash",
			display_name: "DeepSeek Flash",
			reasoning: true,
			reasoning_effort: "max",
			reasoning_efforts: ["low", "medium", "high", "max"],
		},
	};

	// Live, and the same pane holding it across a gap: ONE value, so the
	// effect's transition never fires and the query is never invalidated.
	assert.equal(effortQueryModel(live, null), "deepseek/deepseek-flash");
	assert.equal(
		effortQueryModel(null, live),
		"deepseek/deepseek-flash",
		"a gap must read the held spec, not null",
	);

	// No readings anywhere is null: the effect seeds without invalidating.
	assert.equal(effortQueryModel(null, null), null);
	assert.equal(effortQueryModel(undefined, undefined), null);

	// An unresolved spec stays unresolved THROUGH the hold - the hold carries
	// the spec it was holding, whatever it was.
	const cold = {
		effective_model: {
			provider: "openrouter",
			model_id: "openai/gpt-5-mini",
			display_name: "",
			reasoning: false,
			reasoning_efforts: [],
			reasoning_effort: null,
			reasoning_default_effort: null,
		},
	};
	assert.equal(effortQueryModel(null, cold), null);
	assert.equal(effortQueryModel(cold, null), null);
});

test("the picker is wired to the shared predicate, not to a copy of the read", () => {
	/*
	 * Round 4, Q6. `specUnresolved` itself is well covered above, but the bundle
	 * this file builds contains only `session-status/*`, so nothing exercised
	 * the PICKER - and reverting its one line to the pre-U12 wiring left the
	 * suite green. That is the same shape as the `test:desktop` near-miss this
	 * round exists to catch: a green suite that is not testing the thing.
	 *
	 * Asserted against the source text rather than by bundling the module,
	 * because importing it would pull React and the whole picker surface into a
	 * unit test for one boolean. This mirrors `STRUCTURAL_CALL_SITES` in
	 * `contrast-contract.mjs`, which guards a call site the same way and for the
	 * same reason: the pairing is only real if the component uses it.
	 */
	const picker = readFileSync(
		join(
			ROOT,
			"src/renderer/src/features/chat/pickers/destination-pickers.tsx",
		),
		"utf8",
	);
	assert.match(
		picker,
		/const unresolved = specUnresolved\(model\)/,
		"the effort picker must ask the shared predicate",
	);
	assert.match(
		picker,
		/import \{[\s\S]*?specUnresolved[\s\S]*?\} from "\.\.\/session-status\/session-model"/,
		"and import it rather than reimplement it",
	);
	// The honest branch and the fixed-effort branch must BOTH remain reachable:
	// deleting either is how this regresses without the import disappearing.
	assert.match(
		picker,
		/has_not_reported_its_effort_levels_yet/,
		"the honest unresolved branch keeps its key",
	);
	assert.match(
		picker,
		/has_no_adjustable_effort/,
		"the fixed-effort branch keeps its key",
	);
	// The claim must be gated on the predicate, never on the empty read alone -
	// deriving it from `options.length` is the defect U12 named.
	const gate = picker.slice(
		picker.indexOf("const unresolved = specUnresolved"),
	);
	const honest = gate.indexOf("has_not_reported_its_effort_levels_yet");
	const fixed = gate.indexOf("has_no_adjustable_effort");
	assert.ok(
		honest > 0 && fixed > honest,
		"unresolved must be tested before the capability claim",
	);
});

test("both pickers describe a row in the backend's words, not the live_state token", () => {
	/*
	 * Design D6. The Stop picker is where a not-answering row SENDS a person, and it
	 * described that row as `live: wedged` — the wire's spelling, on the one surface
	 * that acts on the state, while every other surface says "not answering". The
	 * row already carries the backend's own sentence (`status.label`, the same value
	 * the sidebar's tooltip and its accessible name carry), and the contract forbids
	 * a client re-deriving status, so the sentence is read.
	 *
	 * Asserted against the source text, for the reason the test above gives: bundling
	 * this module pulls React and the whole picker surface in, and there is no story
	 * for either picker in the capture set, so a frame is not available either. What
	 * this can and does establish is the PAIRING — one rule, called by both pickers —
	 * and the absence of the exact expression the defect was.
	 */
	const picker = readFileSync(
		join(
			ROOT,
			"src/renderer/src/features/chat/pickers/destination-pickers.tsx",
		),
		"utf8",
	);
	// The rule: the row's own label where the row has one, the caller's prose for a
	// row with no owner, and NOTHING when the backend published no sentence.
	assert.match(
		picker,
		/row\.live_state \? statusLabelText\(row\) : cold/,
		"the activity line must read the backend's label through the shared status helper",
	);
	// Both consumers of the shared read use the same rule. Spelled separately per
	// string so that deleting either call site is a failure rather than a comment.
	assert.match(
		picker,
		/sessionActivity\(\s*row,\s*t\("ui\.chat\.pickers\.destination_pickers\.cold_no_owner_running"\),\s*\)/,
	);
	assert.match(
		picker,
		// Whitespace-tolerant: the formatter wraps a call whose arguments overrun the
		// line, and what is being asserted is the call rather than its layout.
		/sessionActivity\(\s*row,\s*t\(\s*"ui\.chat\.pickers\.destination_pickers\.cold_reopens_on_the_next_message",?\s*\),\s*\)/,
	);
	// And the exact expression the finding named is gone — `row.live_state` may
	// still be asked WHICH branch to take, but it may not be printed.
	assert.doesNotMatch(picker, /\$\{row\.live_state\}/);
	assert.doesNotMatch(picker, /live: \$/);
	// The field the rule reads has to be declared on the row this file's own read
	// produces, or the label would be `undefined` on every row in the app.
	assert.match(picker, /status\?: SessionCatalogueStatus;/);
});

/* ---- 8. model access: the band's reading -------------------------------- */

test("the model-access reading exists only for `signed_out`, and never from a silence", () => {
	/*
	 * The band's whole rule, executed rather than read: `ok` renders nothing,
	 * and an ABSENT field (an older host) is not a state either — a nag
	 * invented from silence is a claim the frame does not make. Both are
	 * asserted as `null` in one test because they are one rule.
	 */
	assert.equal(
		modelAccessReading({
			model_access: { state: "ok", provider: "anthropic", label: "Anthropic" },
		}),
		null,
	);
	assert.equal(modelAccessReading({}), null, "absence is not `signed_out`");
	assert.equal(modelAccessReading(null), null);
	assert.equal(modelAccessReading(undefined), null);

	const reading = modelAccessReading({
		model_access: {
			state: "signed_out",
			provider: "anthropic",
			label: "Anthropic (Claude Pro/Max)",
		},
	});
	assert.deepEqual(reading, {
		provider: "anthropic",
		label: "Anthropic (Claude Pro/Max)",
	});

	/*
	 * The label is display metadata and may arrive empty; the sentence still
	 * has to name something, and the PROVIDER is what the Connect action needs
	 * — so the fallback fills the label from the id and never the other way.
	 */
	assert.deepEqual(
		modelAccessReading({
			model_access: { state: "signed_out", provider: "openai", label: "" },
		}),
		{ provider: "openai", label: "openai" },
	);

	/*
	 * A frame is untrusted wire data: a non-string provider is not published, a
	 * malformed state is not `signed_out`, and neither throws.
	 */
	assert.equal(
		modelAccessReading({
			model_access: { state: "signed_out", provider: 7, label: "x" },
		}),
		null,
	);
	assert.equal(
		modelAccessReading({
			model_access: { state: "logged-out", provider: "x", label: "" },
		}),
		null,
	);
});

test("access follows the effective provider through fallback and recovery without moving primary", () => {
	const frame = {
		selected_model: { provider: "meta-muse", model_id: "muse-wonder-1.0" },
		effective_model: { provider: "openai", model_id: "gpt-6.1-sol" },
		model_access: {
			state: "signed_out",
			provider: "meta-muse",
			label: "Muse Code",
		},
	};
	assert.equal(modelAccessReading(frame), null);
	assert.equal(frame.selected_model.provider, "meta-muse");
	assert.deepEqual(
		modelAccessReading({ ...frame, effective_model: frame.selected_model }),
		{ provider: "meta-muse", label: "Muse Code" },
	);
	assert.deepEqual(
		modelAccessReading({
			...frame,
			effective_model: frame.selected_model,
			model_access: { ...frame.model_access, state: "temporarily_unavailable" },
		}),
		{
			provider: "meta-muse",
			label: "Muse Code",
			state: "temporarily_unavailable",
		},
	);
});

test("the band yields to the Radient callout when both name one missing sign-in (R1-6)", () => {
	/*
	 * A `radient/auto` session can carry both blocks at once: the connector
	 * callout (its own state machine and its own sign-in) and this band. One
	 * fact, one block — the callout is the more specific remedy — and any other
	 * provider cannot collide with the Radient connector.
	 */
	const radient = { provider: "radient", label: "Radient" };
	assert.equal(bandYieldsToRadientIssue(radient, true), true);
	assert.equal(
		bandYieldsToRadientIssue(radient, false),
		false,
		"with the callout hidden the band is the only word on the state",
	);
	assert.equal(
		bandYieldsToRadientIssue(
			{ provider: "anthropic", label: "Anthropic" },
			true,
		),
		false,
		"an anthropic model's sign-in has nothing to do with the Radient connector",
	);
});

test("the yielded-to callout must OWN the sign-in (design round 2, D7)", () => {
	/*
	 * Narrowed from "any visible callout kind" to "the callout carries the
	 * remedy": yielding takes the band's `Switch model` with it, and the
	 * callout does not offer one in ANY state — so the trade is only right
	 * while the callout itself is the way to sign in. The refusal and
	 * `input-required` arms keep the band, whose two exits are then the only
	 * ones on screen. The side matrix is driven through
	 * `bandYieldsToRadientIssue` too, so the composite rule is asserted rather
	 * than only its half.
	 */
	const radient = { provider: "radient", label: "Radient" };
	const owns = (issue) =>
		radientCalloutOwnsTheSignIn(issue) &&
		bandYieldsToRadientIssue(radient, true);
	assert.equal(
		owns({ kind: "needs-sign-in", remedy: {} }),
		true,
		"the callout's own Sign in is the remedy",
	);
	assert.equal(
		owns({ kind: "signing-in" }),
		true,
		"a flow in flight is the remedy being carried out",
	);
	assert.equal(
		owns({ kind: "settled", message: "", canRetry: true }),
		true,
		"settled with a retry offers the same entrance",
	);
	assert.equal(
		owns({ kind: "not-cleared", remedy: null }),
		true,
		"a sign-in that did not heal the login keeps Sign in beside its console link",
	);
	assert.equal(
		owns({
			kind: "settled",
			message: "",
			canRetry: false,
			refusal: "sign-in-active",
		}),
		false,
		"a refusal offers a pointer and a dismissal, not a sign-in — the band keeps Switch model",
	);
	assert.equal(
		owns({
			kind: "settled",
			message: "",
			canRetry: false,
			refusal: "no-browser-flow",
		}),
		false,
	);
	assert.equal(
		owns({
			kind: "input-required",
			message: "finish the sign-in in your browser",
		}),
		false,
		"the callout asks for input; no sign-in action of its own to press",
	);
	assert.equal(
		owns({ kind: "hidden" }),
		false,
		"nothing visible, nothing to yield to",
	);
});

/*
 * Native provider access is another session-model reader policy, so it belongs
 * beside the model/effort and Radient ownership checks above and shares their
 * production bundle. Keeping these cells in this already-registered lane also
 * avoids an unrelated package.json test-list edit: concurrent lane additions on
 * that one line repeatedly invalidated otherwise unchanged reviewed UI heads.
 * The fixture, assertions and negative controls remain the original 22 cases;
 * consolidation changes where CI dispatches them, not what they establish.
 */
const inventedMode = /API key|subscription|logged in/i;
const permissionPresent = /permission.*present/i;
const automaticRepair = /next request.*automatically/i;
const restoreAccess = /restore owner access or permission/i;
const inventedCause =
	/is unreachable|owner is reachable|not regranted automatically/i;
const ownerName = /Work laptop/;
const historical = /history/i;
const noCachedPermission = /not.*permission|cannot.*reuse/i;

function frame(effective_state, coarse = "temporarily_unavailable") {
	return {
		selected_model: {
			provider: "openai",
			model_id: "gpt-6.1-sol",
			reasoning_effort: "high",
		},
		model_access: {
			state: coarse,
			effective_state,
			provider: "openai",
			label: "OpenAI",
			owner_device: "synthetic-owner",
			owner_label: "Work laptop",
			observed_at: 1700000000,
			last_grant_at: 1699999900,
			last_grant_expires_at: 1699999950,
		},
	};
}

for (const state of [
	"pending",
	"eligible_borrow_unverified",
	"effective_borrow",
	"expired",
	"withdrawn",
	"owner_unavailable",
	"device_bound",
	"absent",
]) {
	test(`native model access: ${state} is a truthful reading, not a local logout`, () => {
		const wire = frame(
			state,
			state === "effective_borrow" ? "ok" : "signed_out",
		);
		const original = structuredClone(wire);
		const reading = modelAccessReading(wire);
		assert.ok(reading, `${state} must reach the selected-provider status`);
		assert.equal(reading.effectiveState, state);
		assert.equal(reading.owner, "Work laptop");
		assert.equal(
			reading.lastGrantExpiresAt,
			wire.model_access.last_grant_expires_at,
		);
		assert.deepEqual(
			wire,
			original,
			"access must not mutate provider/model/effort",
		);
		const presentation = modelAccessPresentation(reading);
		assert.ok(presentation.title && presentation.description);
		assert.equal(
			presentation.canConnect,
			false,
			"unproven native serving context must not target the generic dialog",
		);
		assert.equal(
			presentation.tone,
			state === "effective_borrow" ? "neutral" : "warning",
		);
		assert.doesNotMatch(
			presentation.description,
			inventedMode,
			"native kind is not on this keyless contract, so do not invent it",
		);
	});
}

test("native model access: expiry retains permission; withdrawal does not promise automatic regrant", () => {
	const expired = modelAccessPresentation(modelAccessReading(frame("expired")));
	assert.match(expired.description, permissionPresent);
	assert.match(expired.description, automaticRepair);
	const withdrawn = modelAccessPresentation(
		modelAccessReading(frame("withdrawn")),
	);
	assert.match(withdrawn.description, restoreAccess);
	assert.doesNotMatch(withdrawn.description, inventedCause);
});

test("native model access: unreachable-owner expiry is explicitly history, never cached permission", () => {
	const reading = modelAccessReading(frame("owner_unavailable"));
	const presentation = modelAccessPresentation(reading);
	assert.match(presentation.description, ownerName);
	assert.match(presentation.history, historical);
	assert.match(presentation.history, noCachedPermission);
	assert.equal(presentation.canConnect, false);
});

test("native model access: local and unpublished fields retain legacy behavior", () => {
	assert.equal(modelAccessReading(frame("local", "ok")), null);
	assert.equal(modelAccessReading({}), null);
	const legacy = frame(undefined, "signed_out");
	assert.deepEqual(modelAccessReading(legacy), {
		provider: "openai",
		label: "OpenAI",
	});
	assert.equal(
		modelAccessPresentation(modelAccessReading(legacy)).canConnect,
		true,
	);
});

test("native model access: a selected-provider borrow is not hidden by fallback routing", () => {
	const wire = frame("owner_unavailable");
	wire.effective_model = { provider: "deepseek", model_id: "deepseek-chat" };
	assert.equal(modelAccessReading(wire).effectiveState, "owner_unavailable");
	assert.deepEqual(wire.selected_model, {
		provider: "openai",
		model_id: "gpt-6.1-sol",
		reasoning_effort: "high",
	});
});

test("native model access: stale previous-provider status cannot accuse the current selection", () => {
	const wire = frame("owner_unavailable");
	wire.model_access.provider = "radient";
	assert.equal(modelAccessReading(wire), null);
	assert.equal(wire.selected_model.model_id, "gpt-6.1-sol");
	assert.equal(wire.selected_model.reasoning_effort, "high");
});

test("native model access: malformed metadata and future states fail conservatively", () => {
	const wire = frame("future-host-state", "ok");
	wire.model_access.owner_label = { host: "bad" };
	wire.model_access.last_grant_expires_at = Number.POSITIVE_INFINITY;
	const reading = modelAccessReading(wire);
	assert.equal(reading.effectiveState, "pending");
	assert.equal(reading.owner, "synthetic-owner");
	assert.equal(reading.lastGrantExpiresAt, undefined);
	assert.equal(modelAccessPresentation(reading).canConnect, false);
});

test("native model access: Radient local-login suppression cannot hide borrowed access", () => {
	assert.equal(
		bandYieldsToRadientIssue(
			{ provider: "radient", effectiveState: "effective_borrow" },
			true,
		),
		false,
	);
	assert.equal(
		bandYieldsToRadientIssue(
			{ provider: "radient", effectiveState: "pending" },
			true,
		),
		false,
	);
	assert.equal(
		bandYieldsToRadientIssue(
			{ provider: "radient", effectiveState: "absent", connectHere: true },
			true,
		),
		true,
	);
	assert.equal(bandYieldsToRadientIssue({ provider: "radient" }, true), true);
	assert.equal(
		modelAccessOwnsRadientStatus({
			provider: "radient",
			effectiveState: "owner_unavailable",
		}),
		true,
	);
	assert.equal(
		modelAccessOwnsRadientStatus({
			provider: "radient",
			effectiveState: "effective_borrow",
		}),
		true,
	);
	assert.equal(
		modelAccessOwnsRadientStatus({
			provider: "radient",
			effectiveState: "absent",
			connectHere: true,
		}),
		false,
	);
	assert.equal(modelAccessOwnsRadientStatus({ provider: "radient" }), false);
	assert.equal(
		modelAccessOwnsRadientStatus({
			provider: "openai",
			effectiveState: "pending",
		}),
		false,
	);
});

for (const locality of ["local", "remote", undefined]) {
	test(`composer native absence uses trusted matching source: ${locality ?? "unproven"}`, () => {
		const frontend = frame("absent", "signed_out");
		const before = structuredClone(frontend);
		const rows = [
			{ session_id: "other", locality: "local" },
			{ session_id: "selected", locality },
		];
		const status = {
			frontend,
			servingLocality: modelAccessLocality(rows, "selected"),
		};
		const reading = composerModelAccessReading(status);
		assert.equal(
			modelAccessPresentation(reading).canConnect,
			locality === "local",
		);
		assert.deepEqual(frontend, before);
		assert.equal(composerModelAccessReading({ ...status, draft: true }), null);
		const legacy = {
			...frontend,
			model_access: {
				provider: "openai",
				label: "OpenAI",
				state: "signed_out",
			},
		};
		assert.equal(
			modelAccessPresentation(
				composerModelAccessReading({ ...status, frontend: legacy }),
			).canConnect,
			true,
		);
		assert.equal(modelAccessLocality(rows, "not-listed"), undefined);
	});
}

test("composer native remote Radient absence cannot fall through to a local signup callout", () => {
	const frontend = frame("absent");
	frontend.selected_model.provider = frontend.model_access.provider = "radient";
	const remote = composerModelAccessReading({
		frontend,
		servingLocality: "remote",
	});
	assert.equal(modelAccessPresentation(remote).canConnect, false);
	assert.equal(modelAccessOwnsRadientStatus(remote), true);
	assert.equal(bandYieldsToRadientIssue(remote, true), false);
	const local = composerModelAccessReading({
		frontend,
		servingLocality: "local",
	});
	assert.equal(modelAccessPresentation(local).canConnect, true);
	assert.equal(modelAccessOwnsRadientStatus(local), false);
	assert.equal(bandYieldsToRadientIssue(local, true), true);
});

const producerControls = JSON.parse(
	readFileSync("scripts/fixtures/native-access-bc3d.json", "utf8"),
);
for (const control of producerControls.cases) {
	test(`immutable bc3d producer ${control.cause} does not imply its guessed cause`, () => {
		assert.equal(control.eligible, true);
		assert.equal(
			control.recovered_without_permission_change,
			"effective_borrow",
		);
		const status = { frontend: control.frontend, servingLocality: "remote" };
		const reading = composerModelAccessReading(status);
		assert.equal(
			reading.lastGrantExpiresAt,
			control.frontend.model_access.last_grant_expires_at,
		);
		const display = modelAccessPresentation(reading);
		assert.doesNotMatch(display.description, inventedCause);
		assert.equal(display.canConnect, false);
		assert.match(display.history, historical);
	});
}

/*
 * Operator report, 2026-11-11: healthy borrowed access rendered a standing
 * card above the composer. Informational states now ride the strip's `i`
 * readout; states that ask for action (or may fail the next turn) keep the card.
 */
for (const [state, informational] of [
	["effective_borrow", true],
	["pending", true],
	["eligible_borrow_unverified", true],
	["expired", false],
	["withdrawn", false],
	["owner_unavailable", false],
	["device_bound", false],
	["absent", false],
]) {
	test(`model access ${state} is ${informational ? "informational (strip icon)" : "actionable (composer card)"}`, () => {
		assert.equal(
			modelAccessIsInformational(modelAccessReading(frame(state))),
			informational,
		);
	});
}

test("legacy and absent access readings are never demoted to the info icon", () => {
	assert.equal(modelAccessIsInformational(null), false);
	assert.equal(modelAccessIsInformational(undefined), false);
	const legacy = frame(undefined, "signed_out");
	assert.equal(modelAccessIsInformational(modelAccessReading(legacy)), false);
	const unavailable = frame(undefined, "temporarily_unavailable");
	assert.equal(
		modelAccessIsInformational(modelAccessReading(unavailable)),
		false,
	);
	// An unknown future state reads as `pending` (the reader's conservative
	// default) and so is informational — never invented as healthy access.
	assert.equal(
		modelAccessReading(frame("some_future_state")).effectiveState,
		"pending",
	);
});

/*
 * Design D1 (PR #1871): the strip's 256px tooltip broke the joined history
 * sentence mid-timestamp, and its reuse caveat read as a warning on a healthy
 * state. The tooltip takes one timestamp per line and no caveat; the card keeps
 * the joined sentence with the caveat.
 */
test("the access history reaches the tooltip one timestamp per line, without the card's caveat", () => {
	const p = modelAccessPresentation(
		modelAccessReading(frame("effective_borrow")),
	);
	assert.equal(p.historyLines.length, 3);
	assert.match(p.historyLines[0], /^Last checked/);
	assert.match(p.historyLines[1], /^Last resolved/);
	assert.match(p.historyLines[2], /^Recorded grant expiry/);
	for (const line of p.historyLines) assert.doesNotMatch(line, /History only/);
	assert.equal(
		p.history,
		[...p.historyLines, "History only; not permission to reuse access."].join(
			" ",
		),
	);
});

test("the real page/content/composer wires the tested serving context and decision", () => {
	const page = readFileSync(
		"src/renderer/src/features/chat/components/chat-page.tsx",
		"utf8",
	);
	const content = readFileSync(
		"src/renderer/src/features/chat/components/chat-content.tsx",
		"utf8",
	);
	const composer = readFileSync(
		"src/renderer/src/shared/components/composer/message-input.tsx",
		"utf8",
	);
	assert.ok(page.includes("modelAccessLocality(state.sessions, sessionId)"));
	assert.ok(
		page.includes(
			"const displayFrontend =\n\t\tcanonical.frontend ?? canonical.heldFrontend ?? canonical.cachedFrontend;",
		),
	);
	assert.ok(
		page.includes("frontend: displayFrontend,\n\t\t\t\t\t\tservingLocality,"),
	);
	assert.ok(content.includes('servingLocality?: "local" | "remote"'));
	assert.ok(content.includes("sessionStatus={sessionStatus}"));
	assert.ok(composer.includes("composerModelAccessReading(sessionStatus)"));
	assert.ok(
		composer.includes("!modelAccessIsInformational(modelAccess) &&"),
		"the composer card yields informational access to the strip's icon",
	);
	assert.ok(
		composer.includes(
			"!modelAccessOwnsRadientStatus(modelAccess) && radientIssueBlock",
		),
	);
});

test("effortDisplacementNote: the backend's reason, or no claim", () => {
	// Operator report, 2026-10-21: `Max` read `High` after a send with nothing
	// saying why. The backend's own sentence is what the chip shows; it is never
	// re-derived here, so the TUI notice and the desktop say the same words.
	const note =
		"Effort: high on anthropic/claude-sonnet-5-5; max resumes on deepseek/deepseek-flash.";
	assert.equal(
		effortDisplacementNote({
			effort_displacement: {
				chosen: "max",
				effective: "high",
				selected: "deepseek/deepseek-flash",
				serving: "anthropic/claude-sonnet-5-5",
				note: `  ${note} `,
			},
		}),
		note,
	);
	// No displacement, an older host that omits the key, a block with no usable
	// sentence, and no frame at all are all the same answer: nothing to say.
	for (const frontend of [
		{ effort_displacement: {} },
		{},
		{ effort_displacement: { chosen: "max", effective: "high" } },
		{ effort_displacement: { note: 7 } },
		{ effort_displacement: { note: "   " } },
		null,
		undefined,
	]) {
		assert.equal(
			effortDisplacementNote(frontend),
			null,
			JSON.stringify(frontend),
		);
	}
});

test("effortDisplacementNote: catalog names replace the slugs they describe", () => {
	// Design review: the model chip reads the curated name, so a raw
	// `provider/model_id` in the same chip's tooltip is a second vocabulary.
	const frontend = {
		selected_model: {
			provider: "acme",
			model_id: "flash-1",
			display_name: "Acme Flash",
		},
		effective_model: {
			provider: "anthropic",
			model_id: "claude-sonnet-5-5",
			display_name: "Claude Sonnet 5.5",
		},
		effort_displacement: {
			chosen: "max",
			effective: "high",
			selected: "acme/flash-1",
			serving: "anthropic/claude-sonnet-5-5",
			note: "Effort: high on anthropic/claude-sonnet-5-5; max resumes on acme/flash-1.",
		},
	};
	assert.equal(
		effortDisplacementNote(frontend),
		"Effort: high on Claude Sonnet 5.5; max resumes on Acme Flash.",
	);
	// A spec with no name, or one whose pair the block does not name, leaves
	// the backend's words alone: a name is never put on another model.
	assert.equal(
		effortDisplacementNote({
			...frontend,
			selected_model: { provider: "acme", model_id: "flash-1" },
			effective_model: {
				provider: "other",
				model_id: "m",
				display_name: "Other",
			},
		}),
		frontend.effort_displacement.note,
	);
});

test("effortChosenRung: the picker marks the CHOICE while displaced", () => {
	// Max chosen, High in force: the `/effort` picker ticks `max`, the rung the
	// user picked and the one a tick would keep.
	assert.equal(
		effortChosenRung({
			effort_displacement: { chosen: " MAX ", effective: "high", note: "x" },
		}),
		"max",
	);
	for (const frontend of [{}, { effort_displacement: {} }, null, undefined]) {
		assert.equal(effortChosenRung(frontend), null, JSON.stringify(frontend));
	}
});

test("effort names: overlapping identifiers in both directions and no cascading labels", () => {
	const run = (serving, selected, servingName, selectedName) =>
		effortDisplacementNote({
			effective_model: {
				provider: "openai",
				model_id: serving,
				display_name: servingName,
			},
			selected_model: {
				provider: "openai",
				model_id: selected,
				display_name: selectedName,
			},
			effort_displacement: {
				serving: `openai/${serving}`,
				selected: `openai/${selected}`,
				note: `Effort: high on openai/${serving}; max resumes on openai/${selected}.`,
			},
		});
	assert.equal(
		run("gpt-5", "gpt-5-mini", "GPT 5", "GPT 5 Mini"),
		"Effort: high on GPT 5; max resumes on GPT 5 Mini.",
	);
	assert.equal(
		run("gpt-5-mini", "gpt-5", "GPT 5 Mini", "GPT 5"),
		"Effort: high on GPT 5 Mini; max resumes on GPT 5.",
	);
	assert.equal(
		run(
			"gpt-5",
			"gpt-5-mini",
			"Label containing openai/gpt-5-mini",
			"GPT 5 Mini",
		),
		"Effort: high on Label containing openai/gpt-5-mini; max resumes on GPT 5 Mini.",
	);
	assert.equal(
		run("gpt-5.1", "gpt-5.1-mini", "GPT 5.1", "Mini"),
		"Effort: high on GPT 5.1; max resumes on Mini.",
	);
});
