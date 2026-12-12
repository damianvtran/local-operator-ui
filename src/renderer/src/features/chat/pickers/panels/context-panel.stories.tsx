/**
 * `panels-context` — `/context` in every state it can be in.
 *
 * The production `ContextPanel` over fixtures of the OWNER's own answer, which
 * is what this panel reads: `/context` is a routed command rather than a
 * catalogue, so its body arrives as a `SlashResult` whose rows the owner built.
 *
 * Two rows carry the whole design:
 *
 * - The estimate rows each take `~`, because the number is an estimate of the
 *   next request rather than a measurement of the last one — which is also why
 *   section 1 exists above them and renders even when the ledger is empty.
 * - The Total sits behind a rule because it is a share of the CONTEXT WINDOW
 *   while the six rows above it are shares of the estimate. The separator is
 *   the claim that the row is a different kind of quantity.
 *
 * `NoNumbers` is the frame that matters most for compatibility: an older
 * backend sends the formatted pairs and no dict, and the panel renders them as
 * the owner spelled them with no bars — it never parses `~12.4k` back into a
 * number, because a formatter change would then silently move a chart.
 */

import type { Meta, StoryObj } from "@storybook/react";
import "../../../../styles/index.css";
import type { SlashOutcome } from "../use-picker-backend";
import { ContextPanel } from "./context-panel";

const noop = () => {};

const lastCall = { context_tokens: 199_400, cache_read_tokens: 193_900 };
const frontend = {
	context_tokens: lastCall.context_tokens,
	context_window: 872_000,
	context_is_estimate: false,
	last_usage: lastCall,
};

const NUMBERS = {
	instructions: 18_400,
	tool_inventory: 2_240,
	tool_schemas: 21_800,
	environment: 1_120,
	knowledge_mcp_goal: 3_400,
	messages: 158_740,
	context_window: frontend.context_window,
	cache_read: lastCall.cache_read_tokens,
	total: 205_700,
};

const ITEMS: [string, string][] = [
	["Instructions", "~18.4k"],
	["Tool inventory", "~2.2k"],
	["Tool schemas", "~21.8k"],
	["Environment", "~1.1k"],
	["Skills / MCP / goal", "~3.4k"],
	["Messages", "~158.7k"],
	["Total", "~205.7k / 872k (23.6%)"],
	["Last cache read (exact)", "193.9k"],
];

const block = (data: Record<string, unknown>): SlashOutcome => ({
	kind: "block",
	text: "",
	style: "info",
	data,
});

const populated = block({
	type: "context",
	title: "Estimated next request",
	items: ITEMS,
	numbers: NUMBERS,
});

/** An older backend: the same rows, no `numbers`, so no bars and no parsing. */
const noNumbers = block({
	type: "context",
	title: "Estimated next request",
	items: ITEMS,
});

const base = {
	frontend,
	busy: false,
	result: null,
	onClose: noop,
};

const meta: Meta<typeof ContextPanel> = {
	title: "panels-context",
	component: ContextPanel,
	parameters: { layout: "centered" },
};
export default meta;
type Story = StoryObj<typeof ContextPanel>;

/** 97% of the last call's 199.4k, not of the estimate or the window. */
export const Populated: Story = { args: { ...base, outcome: populated } };

/** The owner's zero has a matching receipt, so this really is a cache miss. */
export const MeasuredMiss: Story = {
	args: {
		...base,
		frontend: {
			...frontend,
			last_usage: { ...lastCall, cache_read_tokens: 0 },
		},
		outcome: block({
			...populated.data,
			items: ITEMS.slice(0, -1),
			numbers: { ...NUMBERS, cache_read: 0 },
		}),
	},
};

/** The pre-`numbers` path: pairs as the owner spelled them, no bars, no parse. */
export const NoNumbers: Story = { args: { ...base, outcome: noNumbers } };

/** The owner has no breakdown to give: the copy says what to do about it. */
export const BreakdownUnavailable: Story = {
	args: {
		...base,
		outcome: {
			kind: "notice",
			text: "context breakdown unavailable.",
			style: "info",
			data: {},
		},
	},
};

/** The owner returned nothing at all: not an error, and not an empty answer. */
export const Empty: Story = { args: { ...base, outcome: null } };

/** The wait is real (the block comes from the owner), so the copy says so. */
export const Loading: Story = { args: { ...base, outcome: null, busy: true } };

/** The owner's own failure text, never re-worded. */
export const Unavailable: Story = {
	args: {
		...base,
		outcome: null,
		result: {
			tone: "error",
			text: "/context did not run: the owner is not attached to this session.",
		},
	},
};

/** The live half unmeasured: the dotted rule and the words, sections 2 still up. */
export const FrontendUnmeasured: Story = {
	args: {
		...base,
		frontend: {
			context_tokens: null,
			context_window: null,
			context_is_estimate: null,
		},
		outcome: populated,
	},
};

/** An estimated live figure says so, right beside its numbers. */
export const Estimated: Story = {
	args: {
		...base,
		frontend: { ...frontend, last_usage: null, context_is_estimate: true },
		outcome: populated,
	},
};

/**
 * All six estimate rows plus both cache cards after a multi-call turn.
 * The turn read 313.9k in total, but the last reply still read only 193.9k.
 */
export const Dense: Story = {
	args: {
		...base,
		frontend: {
			...frontend,
			last_usage: {
				context_tokens: lastCall.context_tokens,
				cache_read_tokens: 120_000 + lastCall.cache_read_tokens,
				cost_components: [
					{ context_tokens: 125_000, cache_read_tokens: 120_000 },
					lastCall,
				],
			},
		},
		outcome: populated,
	},
};

/** 720px: the bars surrender width first; the labels and the total hold. */
export const Narrow: Story = { args: { ...base, outcome: populated } };
