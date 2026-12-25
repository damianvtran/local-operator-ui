import {
	estimatedSpend,
	legacySpend,
	mixedSpend,
	paygoSpend,
	subscriptionSpend,
} from "../../session-status/spend-basis-fixtures";
/**
 * `panels-session` — `/session` in every state it can be in.
 *
 * `ModelSpeed` and its siblings cover the per-model speed section, which reads
 * `analytics.models` for this session only and has its own loading, error,
 * empty, partial-coverage and zero-coverage states independent of the report.
 *
 * The production `SessionPanel` over real-shaped `sessions.report` fixtures.
 * The states that matter here are the ones an older or unluckier ledger
 * produces, because each is a different KIND of unknown:
 *
 * - `tool_calls: null` is "no tool-call rows were ever recorded" (a session
 *   predating the feature) and must never render as a row of zeros;
 * - `descendants_aggregate: null` is "the subtree walk could not run" and must
 *   never read as "$0.00 of subagents";
 * - `timings.*.samples === 0` is `unknown (0 samples)`, not `0 ms`;
 * - `available: false` is "the read failed", where NOTHING on the panel — not
 *   even the live gauge — is trustworthy.
 *
 * The last frame in particular is why the panel is sectioned rather than
 * plain: a partial read has to be able to say which half it is missing.
 */

import type { Meta, StoryObj } from "@storybook/react";
import { expect, userEvent, within } from "@storybook/test";
import { useState } from "react";
import {
	type DesktopModelRate,
	type DesktopSessionReport,
	type DesktopUsageAggregate,
	desktopRequestDeadlineDetail,
	desktopRequestDeadlineMs,
} from "../../../../../../shared/desktop-contract";
import "../../../../styles/index.css";
import { SessionPanel } from "./session-panel";
import type { SessionMetric } from "./session-report-model";
import { scrollPanelToSection } from "./story-scroll";

const noop = () => {};

/** The full-shape aggregate a report always carries; each fixture overrides. */
const aggregate = (
	over: Partial<DesktopUsageAggregate> = {},
): DesktopUsageAggregate => ({
	calls: 0,
	ok_calls: 0,
	input_tokens: 0,
	output_tokens: 0,
	cache_read_tokens: 0,
	cache_write_tokens: 0,
	reasoning_tokens: 0,
	context_tokens: 0,
	cost_micro: 0,
	cost_known_calls: 0,
	components: {},
	by_provider: {},
	by_session: {},
	...over,
});

const COMPONENTS = {
	system_prompt: 18_400,
	custom_instructions: 4_120,
	tool_inventory: 2_240,
	tool_schemas: 21_800,
	environment: 1_120,
	knowledge: 3_400,
	conversation: 61_200,
	tool_results: 24_800,
	images: 0,
};

const report = (
	over: Partial<DesktopSessionReport> = {},
): DesktopSessionReport => ({
	session_id: "a1b2c3d4e5f6",
	available: true,
	aggregate: aggregate({
		calls: 42,
		ok_calls: 40,
		input_tokens: 486_000,
		output_tokens: 92_400,
		cache_read_tokens: 312_000,
		cache_write_tokens: 24_000,
		reasoning_tokens: 18_200,
		context_tokens: 578_400,
		cost_micro: 8_124_000,
		cost_known_calls: 42,
		components: COMPONENTS,
	}),
	descendants_aggregate: null,
	descendant_ids: [],
	by_model: [
		{
			provider: "anthropic",
			model_id: "claude-sonnet-4-5",
			aggregate: aggregate({
				calls: 34,
				ok_calls: 32,
				context_tokens: 462_000,
				cache_read_tokens: 312_000,
				output_tokens: 74_000,
				cost_micro: 6_820_000,
				cost_known_calls: 34,
			}),
		},
		{
			provider: "openai",
			model_id: "gpt-5-codex",
			aggregate: aggregate({
				calls: 8,
				ok_calls: 8,
				context_tokens: 116_400,
				output_tokens: 18_400,
				cost_micro: 1_304_000,
				cost_known_calls: 8,
			}),
		},
	],
	by_purpose: [
		{
			purpose: "turn",
			aggregate: aggregate({
				calls: 35,
				ok_calls: 33,
				context_tokens: 520_000,
				output_tokens: 82_000,
				cost_micro: 7_240_000,
				cost_known_calls: 35,
			}),
		},
		{
			purpose: "naming",
			aggregate: aggregate({
				calls: 4,
				ok_calls: 4,
				context_tokens: 22_400,
				output_tokens: 1_200,
				cost_micro: 84_000,
				cost_known_calls: 4,
			}),
		},
		{
			purpose: "compaction",
			aggregate: aggregate({
				calls: 3,
				ok_calls: 3,
				context_tokens: 36_000,
				output_tokens: 9_200,
				cost_micro: 800_000,
				cost_known_calls: 3,
			}),
		},
	],
	by_purpose_outcome: [
		{ purpose: "turn", outcome: "stop", calls: 33 },
		{ purpose: "turn", outcome: "length", calls: 2 },
	],
	missing_usage_calls: 2,
	unknown_usage_calls: 0,
	timings: {
		duration_ms: { samples: 42, mean_ms: 12_400, min_ms: 840, max_ms: 41_200 },
		ttft_ms: { samples: 40, mean_ms: 1_240, min_ms: 620, max_ms: 4_800 },
		preparation_ms: { samples: 42, mean_ms: 84, min_ms: 12, max_ms: 260 },
	},
	recent: Array.from({ length: 12 }, (_, index) => ({
		request_id: `0000000${index}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`.slice(-36),
		ts_ms: Date.UTC(2026, 8, 13, 11, 40 - index * 3),
		provider: index % 4 === 3 ? "openai" : "anthropic",
		model_id: index % 4 === 3 ? "gpt-5-codex" : "claude-sonnet-4-5",
		purpose: index === 0 ? "naming" : "turn",
		outcome: index === 2 ? "length" : "stop",
		usage_reported: index === 1 ? null : true,
		context_tokens: 540_000 + index * 1_200,
		output_tokens: 2_400 + index * 40,
		duration_ms: 12_400 - index * 120,
		ttft_ms: 1_240 - index * 8,
		preparation_ms: 84,
		ok: index === 2 ? false : index === 1 ? null : true,
	})),
	first_ts_ms: Date.UTC(2026, 8, 13, 9, 12),
	last_ts_ms: Date.UTC(2026, 8, 13, 11, 40),
	tool_calls: {
		total: 96,
		ok: 88,
		faults: {
			unknown_tool: 3,
			invalid_arguments: 2,
			denied: 2,
			execution: 1,
		},
		faults_by_tool: { bash: 3, edit: 2, read: 1 },
		nested_total: 12,
		nested_ok: 11,
		nested_excluded: 1,
	},
	...over,
});

const frontend = {
	conversation_title: "First-class panel views",
	context_tokens: 12_400,
	context_window: 200_000,
	context_is_estimate: false,
};

/**
 * One `DesktopModelRate` row from target rates and call counts.
 *
 * Durations are derived from `tokens / rate` so `decode_tokens / decode_us` and
 * `wall_tokens / wall_us` land on the requested rates, while `decode_calls` can
 * be smaller than `calls` (partial generation-window coverage) or zero (no
 * measured window, which must render `—` rather than `0 tok/s`).
 */
const speedRow = (
	provider: string,
	model_id: string,
	spec: {
		calls: number;
		outputTokens: number;
		decodeCalls: number;
		decodeRate?: number;
		wallRate?: number;
		wallCalls?: number;
	},
): DesktopModelRate => {
	const wallCalls = spec.wallCalls ?? spec.calls;
	const decodeTokens =
		spec.decodeCalls > 0 && spec.calls > 0
			? Math.round((spec.outputTokens * spec.decodeCalls) / spec.calls)
			: 0;
	return {
		provider,
		model_id,
		calls: spec.calls,
		output_tokens: spec.outputTokens,
		decode_us:
			spec.decodeCalls > 0 && spec.decodeRate
				? Math.round((decodeTokens / spec.decodeRate) * 1_000_000)
				: 0,
		decode_tokens: decodeTokens,
		decode_calls: spec.decodeCalls,
		wall_us:
			wallCalls > 0 && spec.wallRate
				? Math.round((spec.outputTokens / spec.wallRate) * 1_000_000)
				: 0,
		wall_tokens: wallCalls > 0 ? spec.outputTokens : 0,
		wall_calls: wallCalls,
	};
};

/** Speed rows matching the two models in the default `report()` fixture. */
const BASE_SPEED_ROWS: DesktopModelRate[] = [
	speedRow("anthropic", "claude-sonnet-4-5", {
		calls: 34,
		outputTokens: 74_000,
		decodeCalls: 34,
		decodeRate: 85,
		wallRate: 74,
	}),
	speedRow("openai", "gpt-5-codex", {
		calls: 8,
		outputTokens: 18_400,
		decodeCalls: 8,
		decodeRate: 64,
		wallRate: 29,
	}),
];

/** Three-model speed readings: full decode coverage, distinct decode/wall gaps. */
const POPULATED_SPEED_ROWS: DesktopModelRate[] = [
	...BASE_SPEED_ROWS,
	speedRow("google", "gemini-3-flash", {
		calls: 3,
		outputTokens: 6_000,
		decodeCalls: 3,
		decodeRate: 132,
		wallRate: 116,
	}),
];

/** A report whose `By model` rows are the same three models as `POPULATED_SPEED_ROWS`. */
const threeModelReport = (over: Partial<DesktopSessionReport> = {}) =>
	report({
		aggregate: aggregate({
			calls: 45,
			ok_calls: 43,
			input_tokens: 498_000,
			output_tokens: 98_400,
			cache_read_tokens: 318_000,
			cache_write_tokens: 24_000,
			reasoning_tokens: 19_200,
			context_tokens: 590_400,
			cost_micro: 8_650_000,
			cost_known_calls: 45,
			components: COMPONENTS,
		}),
		by_model: [
			...report().by_model,
			{
				provider: "google",
				model_id: "gemini-3-flash",
				aggregate: aggregate({
					calls: 3,
					ok_calls: 3,
					context_tokens: 12_000,
					output_tokens: 6_000,
					cost_micro: 526_000,
					cost_known_calls: 3,
				}),
			},
		],
		...over,
	});

const base = {
	loading: false,
	error: null,
	gated: false,
	frontend,
	sessionId: "a1b2c3d4e5f6",
	metric: "tokens" as const,
	modelRates: BASE_SPEED_ROWS,
	modelRatesLoading: false,
	modelRatesError: null,
	onMetricChange: noop,
	onClose: noop,
};

const meta: Meta<typeof SessionPanel> = {
	title: "panels-session",
	component: SessionPanel,
	parameters: { layout: "centered" },
};
export default meta;
type Story = StoryObj<typeof SessionPanel>;

/** The default state: all sections over one ledger snapshot, three model speeds. */
export const Populated: Story = {
	args: {
		...base,
		report: threeModelReport(),
		modelRates: POPULATED_SPEED_ROWS,
	},
};

/**
 * Model speed with realistic full-coverage rows, scrolled into view.
 *
 * Decode (`tok/s (decode)`) is primary ink; wall is secondary ink so the reader
 * compares generation speed first and reads the decode/wall gap as queueing or
 * time to first token (largest on `openai/gpt-5-codex`: 64 vs 29 tok/s).
 */
export const ModelSpeed: Story = {
	args: {
		...base,
		report: threeModelReport(),
		modelRates: POPULATED_SPEED_ROWS,
	},
	play: () => scrollPanelToSection("Model speed"),
};

/** Partial decode coverage: one `—` row, `0.4 tok/s` and `<0.1 tok/s` slow rates. */
export const ModelSpeedPartialCoverage: Story = {
	args: {
		...base,
		report: threeModelReport(),
		modelRates: [
			speedRow("anthropic", "claude-sonnet-4-5", {
				calls: 34,
				outputTokens: 74_000,
				decodeCalls: 20,
				decodeRate: 0.4,
				wallRate: 28,
			}),
			speedRow("openai", "gpt-5-codex", {
				calls: 8,
				outputTokens: 18_400,
				decodeCalls: 8,
				decodeRate: 0.033,
				wallRate: 12,
			}),
			speedRow("google", "gemini-3-flash", {
				calls: 3,
				outputTokens: 6_000,
				decodeCalls: 0,
				wallRate: 64,
			}),
		],
	},
	play: () => scrollPanelToSection("Model speed"),
};

/** No measured generation windows at all: every decode cell is `—`, wall real. */
export const ModelSpeedNoDecodeWindows: Story = {
	args: {
		...base,
		report: threeModelReport(),
		modelRates: [
			speedRow("anthropic", "claude-sonnet-4-5", {
				calls: 34,
				outputTokens: 74_000,
				decodeCalls: 0,
				wallRate: 74,
			}),
			speedRow("openai", "gpt-5-codex", {
				calls: 8,
				outputTokens: 18_400,
				decodeCalls: 0,
				wallRate: 29,
			}),
			speedRow("google", "gemini-3-flash", {
				calls: 3,
				outputTokens: 6_000,
				decodeCalls: 0,
				wallRate: 116,
			}),
		],
	},
	play: () => scrollPanelToSection("Model speed"),
};

/** The speed read is still scanning the ledger while `By model` is already drawn. */
export const ModelSpeedLoading: Story = {
	args: {
		...base,
		report: threeModelReport(),
		modelRates: null,
		modelRatesLoading: true,
	},
	play: () => scrollPanelToSection("Model speed"),
};

/** The speed read succeeded and returned no per-model rows. */
export const ModelSpeedEmpty: Story = {
	args: {
		...base,
		report: threeModelReport(),
		modelRates: [],
		modelRatesLoading: false,
	},
	play: () => scrollPanelToSection("Model speed"),
};

/** The speed read failed or ran out of its budget: only this section shows it. */
export const ModelSpeedUnavailable: Story = {
	args: {
		...base,
		report: threeModelReport(),
		modelRates: null,
		modelRatesLoading: false,
		modelRatesError: desktopRequestDeadlineDetail(
			"analytics.models",
			desktopRequestDeadlineMs("analytics.models"),
		).message,
	},
	play: () => scrollPanelToSection("Model speed"),
};

/** Shared model names must keep their providers' independent hit rates. */
export const ModelCacheHitRate: Story = {
	args: {
		...base,
		report: report({
			aggregate: aggregate({
				calls: 3,
				ok_calls: 3,
				context_tokens: 1_000,
				cache_read_tokens: 720,
				cost_micro: 2_000,
				cost_known_calls: 3,
			}),
			by_model: [
				{
					provider: "openrouter",
					model_id: "gpt-5-codex",
					aggregate: aggregate({
						calls: 1,
						ok_calls: 1,
						context_tokens: 900,
						cache_read_tokens: 720,
						cost_micro: 500,
						cost_known_calls: 1,
					}),
				},
				{
					provider: "openai",
					model_id: "gpt-5-codex",
					aggregate: aggregate({
						calls: 1,
						ok_calls: 1,
						context_tokens: 100,
						cost_micro: 1_500,
						cost_known_calls: 1,
					}),
				},
				{
					provider: "openai",
					model_id: "gpt-5",
					aggregate: aggregate({ calls: 1, ok_calls: 1, cost_known_calls: 1 }),
				},
			],
		}),
	},
	render: function ModelCacheHitRatePanel(args) {
		const [metric, setMetric] = useState<SessionMetric>(args.metric);
		return (
			<SessionPanel {...args} metric={metric} onMetricChange={setMetric} />
		);
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement.ownerDocument.body);
		const table = within(
			await canvas.findByRole("table", {
				name: "Usage by model in this session",
			}),
		);
		const checkCacheColumn = async () => {
			await expect(
				table.getByRole("columnheader", { name: "Cache hit rate" }),
			).toBeInTheDocument();
			for (const [model, rate] of [
				["openrouter/gpt-5-codex", "80%"],
				["openai/gpt-5-codex", "0%"],
				["openai/gpt-5", "—"],
			]) {
				const row = table.getByRole("row", { name: new RegExp(`${model} `) });
				await expect(within(row).getAllByRole("cell").at(-1)?.textContent).toBe(
					rate,
				);
			}
		};
		// 720 / 1,000, not the unweighted mean of 80% and 0%.
		await expect(canvas.getByText("72%", { exact: true })).toBeInTheDocument();
		await checkCacheColumn();
		await userEvent.click(canvas.getByText("Cost", { selector: "label" }));
		await expect(
			table.getByRole("columnheader", { name: "Cost" }),
		).toBeInTheDocument();
		await checkCacheColumn();
		await userEvent.click(canvas.getByText("Tokens", { selector: "label" }));
	},
};

/** A subtree that could be walked: the headline becomes the tree's money. */
export const TreeCost: Story = {
	args: {
		...base,
		report: report({
			descendant_ids: ["b2c3d4e5f6a1", "c3d4e5f6a1b2"],
			descendants_aggregate: aggregate({
				calls: 61,
				ok_calls: 59,
				context_tokens: 720_000,
				output_tokens: 148_000,
				cost_micro: 14_820_000,
				cost_known_calls: 61,
				components: COMPONENTS,
			}),
		}),
	},
};

/** A subtree the walk could not run: the note says so, and never `$0.00`. */
export const TreeCostUnmeasured: Story = {
	args: {
		...base,
		report: report({
			descendant_ids: ["b2c3d4e5f6a1"],
			descendants_aggregate: null,
		}),
	},
};

/** A session predating tool-call recording: one line, no zeroed counters. */
export const NoToolCalls: Story = {
	args: { ...base, report: report({ tool_calls: null }) },
	/* The Tool-calls section is the sixth of nine and below the fold of every
	   frame this state has: unscrolled, this story is the populated image
	   (design round 1, D2). */
	play: () => scrollPanelToSection("Tool calls"),
};

/** Timings with no samples: `unknown (0 samples)`, never `0 ms`. */
export const ZeroSamples: Story = {
	args: {
		...base,
		report: report({
			timings: {
				duration_ms: { samples: 0, mean_ms: null, min_ms: null, max_ms: null },
				ttft_ms: { samples: 0, mean_ms: null, min_ms: null, max_ms: null },
				preparation_ms: {
					samples: 0,
					mean_ms: null,
					min_ms: null,
					max_ms: null,
				},
			},
		}),
	},
	/* `unknown (0 samples)` is stated in the Timings section, and no frame has
	   ever scrolled to it (design round 1, D2). Section 6 is also where the
	   recent-request table and the Scope disclosure start, so this frame carries
	   all four of the sections that had never been photographed. */
	play: () => scrollPanelToSection("Timings"),
};

/** An empty ledger: the empty copy, plus the LIVE gauge that still has a value. */
export const Empty: Story = {
	args: {
		...base,
		report: report({
			aggregate: aggregate(),
			by_model: [],
			by_purpose: [],
			by_purpose_outcome: [],
			recent: [],
			tool_calls: null,
			first_ts_ms: null,
			last_ts_ms: null,
		}),
		modelRates: [],
	},
};

/** No call in the session is priceable: `—` and the sentence beside it. */
export const Unpriced: Story = {
	args: {
		...base,
		report: report({
			aggregate: aggregate({
				...report().aggregate,
				cost_micro: 0,
				cost_known_calls: 0,
			}),
		}),
	},
};

/**
 * The ledger could not be read.
 *
 * Not one section renders, including the live gauge: when the read failed there
 * is no way to say which numbers are trustworthy, and a lone bar under a
 * failure heading invites the reader to trust the rest.
 */
export const Unavailable: Story = {
	args: { ...base, report: report({ available: false }) },
};

/** First paint: the stat grid's skeleton, so the body does not jump later. */
export const Loading: Story = {
	args: {
		...base,
		report: null,
		loading: true,
		modelRates: null,
		modelRatesLoading: true,
	},
};

/** The backend predates the op: the update action, and no call to the route. */
export const Gated: Story = {
	args: { ...base, report: null, gated: true },
};

/** The largest legal payload: every table at its cap on one body. */
export const Dense: Story = {
	args: {
		...base,
		report: report({
			recent: Array.from({ length: 50 }, (_, index) => ({
				request_id: `000000${index}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`.slice(-36),
				ts_ms: Date.UTC(2026, 8, 13, 11, 40) - index * 90_000,
				provider: ["anthropic", "openai", "google"][index % 3],
				model_id: ["claude-sonnet-4-5", "gpt-5-codex", "gemini-3-pro"][
					index % 3
				],
				purpose: ["turn", "compaction", "aside", "naming"][index % 4],
				outcome: index % 7 === 0 ? "length" : "stop",
				usage_reported: index % 5 === 0 ? null : true,
				context_tokens: 620_000 + index * 2_400,
				output_tokens: 3_400 + index * 80,
				duration_ms: 42_000 - index * 200,
				ttft_ms: 2_400 - index * 20,
				preparation_ms: 84 + index,
				ok: index % 11 === 0 ? false : index % 5 === 0 ? null : true,
			})),
			by_model: Array.from({ length: 5 }, (_, index) => ({
				provider: ["anthropic", "openai", "google", "xai", "groq"][index],
				model_id: [
					"claude-sonnet-4-5",
					"gpt-5-codex",
					"gemini-3-pro",
					"grok-4",
					"kimi-k2",
				][index],
				aggregate: aggregate({
					calls: 30 - index * 4,
					ok_calls: 29 - index * 4,
					context_tokens: 400_000 - index * 60_000,
					output_tokens: 80_000 - index * 12_000,
					cost_micro: 6_000_000 - index * 900_000,
					cost_known_calls: 30 - index * 4,
				}),
			})),
		}),
		modelRates: [
			"anthropic/claude-sonnet-4-5",
			"openai/gpt-5-codex",
			"google/gemini-3-pro",
			"xai/grok-4",
			"groq/kimi-k2",
		].map((spec, index) => {
			const [provider, modelId] = spec.split("/");
			const calls = 30 - index * 4;
			return speedRow(provider, modelId, {
				calls,
				outputTokens: 80_000 - index * 12_000,
				decodeCalls: calls,
				decodeRate: 88 - index * 9,
				wallRate: 72 - index * 8,
			});
		}),
	},
};

/** 720px: five speed columns without bars beside By model's share-bar rows. */
export const Narrow: Story = {
	args: {
		...base,
		report: threeModelReport(),
		modelRates: POPULATED_SPEED_ROWS,
	},
};

/** Own inference uses both credentials in the mixed story, with one model row. */
const paymentReport = (
	channels: typeof subscriptionSpend,
	mixed = false,
): DesktopSessionReport => {
	const own = aggregate({
		calls: mixed ? 3 : 1,
		ok_calls: mixed ? 3 : 1,
		cost_micro: mixed ? 1_790_000 : 790_000,
		cost_known_calls: mixed ? 3 : 1,
	});
	const model = { provider: "anthropic", model_id: "claude-sonnet-5-5" };
	return report({
		aggregate: own,
		descendants_aggregate: aggregate({
			calls: 1,
			ok_calls: 1,
			cost_micro: channels.children.total_micro,
			cost_known_calls: 1,
		}),
		descendant_ids: ["synthetic-child"],
		by_model: [{ ...model, aggregate: own }],
		descendants_by_basis:
			channels === legacySpend
				? undefined
				: [
						{
							billing_basis:
								channels === paygoSpend
									? "billed"
									: "subscription_api_equivalent",
							aggregate: aggregate({
								calls: 1,
								ok_calls: 1,
								cost_micro: channels.children.total_micro,
								cost_known_calls: 1,
							}),
						},
					],
		by_model_basis:
			channels === legacySpend
				? undefined
				: mixed
					? [
							{
								...model,
								billing_basis: "billed",
								aggregate: aggregate({
									calls: 2,
									cost_known_calls: 2,
									cost_micro: 790_000,
								}),
							},
							{
								...model,
								billing_basis: "subscription_api_equivalent",
								aggregate: aggregate({
									calls: 1,
									cost_known_calls: 1,
									cost_micro: 1_000_000,
								}),
							},
						]
					: [{ ...model, billing_basis: "billed", aggregate: own }],
	});
};

export const PaymentSubscription: Story = {
	args: {
		...base,
		metric: "cost",
		report: paymentReport(subscriptionSpend, false),
	},
};

export const PaymentMixedSameTurn: Story = {
	args: { ...base, metric: "cost", report: paymentReport(mixedSpend, true) },
};

export const PaymentPaygo: Story = {
	args: { ...base, metric: "cost", report: paymentReport(paygoSpend, false) },
};

export const PaymentLegacyUntracked: Story = {
	args: { ...base, metric: "cost", report: paymentReport(legacySpend, false) },
};

export const PaymentEstimated: Story = {
	args: {
		...base,
		metric: "cost",
		report: {
			...paymentReport(estimatedSpend, false),
			by_model_basis: [
				{
					provider: "anthropic",
					model_id: "claude-sonnet-5-5",
					billing_basis: "estimated",
					aggregate: aggregate({
						calls: 1,
						ok_calls: 1,
						cost_known_calls: 1,
						cost_micro: 790_000,
					}),
				},
			],
			descendants_by_basis: [
				{
					billing_basis: "estimated",
					aggregate: aggregate({
						calls: 1,
						ok_calls: 1,
						cost_known_calls: 1,
						cost_micro: 11_620_000,
					}),
				},
			],
		},
	},
};
