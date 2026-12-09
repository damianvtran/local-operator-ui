/**
 * THE COLLAPSED TURN'S OWN STATES (the frozen design's §4-§5).
 *
 * Why this is a story beside the tests. `turn-collapse-model.test.mjs` asserts
 * the plan's arithmetic and `turn-collapse-behaviour.test.mjs` drives the
 * interactions through the shipped transcript; neither can show the LINE a
 * reader looks at, in the pane a reader reads it in. The change is a row on
 * screen, so the evidence for it is a frame - one per state of the §5 case
 * matrix that a still can express, plus the live control.
 *
 * THE FIXTURES ARE BUILT THROUGH THE REAL REDUCER, so the records these cells
 * render are the records the app paints, `settledAt` included: the collapsed
 * bar's span is derived from frames of actual events, not a number typed beside
 * them. `Restored` is the one durable cell - a history page, no live `ts` to
 * settle from, which is exactly the state reload lands readers in.
 *
 * THE CAPTIONS ARE FIXTURE-LEVEL ON PURPOSE. The before half of this pair is
 * the same story on the pre-change tree (§10), where nothing collapses; a
 * caption that said "the work folds to one line" would be false of that frame.
 * Each caption names what the fixture IS, so it reads true on both halves.
 *
 * THE PANE IS PINNED (685px, the transcript's measured `clientHeight` at
 * 1380x900 - the figure the other transcript stories pin), so a cell cannot
 * quietly grow its viewport into a state no reader is in.
 */

import type { Meta, StoryObj } from "@storybook/react";
import { expect, waitFor } from "@storybook/test";
import {
	type ComponentProps,
	type ReactNode,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import "../../../styles/index.css";
import { Disclosure } from "@shared/components/ui/disclosure";
import type {
	CanonicalFrontendState,
	DesktopHistoryPage,
	PendingDesktopGate,
} from "../../../../../shared/desktop-session-contract";
import { IntentShimmer } from "../components/trace/intent-shimmer";
import { TurnSummary } from "../components/trace/turn-summary";
import { CanonicalTranscript } from "./canonical-transcript";
import type { CanonicalTranscriptStatus } from "./transcript-pane";
import {
	EMPTY_TRANSCRIPT,
	type TranscriptState,
	applyEvent,
	applyHistoryPage,
} from "./transcript-reducer";

/** One instant for every frame, so the frames are byte-reproducible. */
const TS = 1_760_000_000_000;

/**
 * The wall clock the LIVE cells measure against (design round 1, D5).
 *
 * A cell whose row is still running paints elapsed = now − start (`formatDuration`
 * clamps), so a fixture pinned to `TS` alone read `100d+` — the capture-time now
 * against a stamp from last October. The frozen `TS` stays where the frame's
 * stamps are FICTION-FREE anyway (a completed turn's stamp is a fixed fact), and
 * the two in-flight cells (`Running`, `Parked`) take `NOW` instead so their
 * clocks describe the seconds the frame actually shows.
 */
const NOW = Date.now();

/** The reader's own pane height (see the file comment). */
const PANE = 685;

const userMessage = (id: string, text: string) => ({
	id,
	role: "user",
	content: [{ type: "text", text }],
	tool_calls: [],
});

const assistantMessage = (id: string, text: string) => ({
	id,
	role: "assistant",
	content: text ? [{ type: "text", text }] : [],
	tool_calls: [],
});

type CallSpec = {
	id: string;
	name: string;
	command: string;
	durationS: number;
	intent?: string;
	failed?: boolean;
	/** Left in flight: the start's frame and nothing after it. */
	holding?: boolean;
	/**
	 * The pictures this call's result carries, one base64 PNG each. They ride
	 * the end frame's `result.content` as `{type: "image"}` blocks - the shape
	 * `transcript-reducer.ts`'s `extractImages` reads off the wire - so a story
	 * that needs a picture-bearing run builds it through the same path the app
	 * runs, not by planting a record.
	 */
	images?: string[];
};

/**
 * One call on the ledger, as the transcript's own events paint it: a start
 * frame (which is where the row's `ts` and its `startedAt` come from) and,
 * unless the call is still running, the end frame that settles it - the end's
 * `endedAt` is the reducer's own composition (`startedAt + duration_s`), so the
 * bar's span reads the same arithmetic the app would run.
 */
const runCalls = (
	state: TranscriptState,
	calls: CallSpec[],
	startMs: number,
	spacingMs = 10_000,
): TranscriptState => {
	let next = state;
	let at = startMs;
	for (const call of calls) {
		next = applyEvent(
			next,
			{
				type: "tool_execution_start",
				tool_call_id: call.id,
				tool_name: call.name,
				intent: call.intent,
				args: { command: call.command },
			},
			at,
		);
		if (!call.holding) {
			next = applyEvent(
				next,
				{
					type: "tool_execution_end",
					tool_call_id: call.id,
					tool_name: call.name,
					result: {
						content: [
							{ type: "text", text: `${call.id} done\n` },
							...(call.images ?? []).map((data) => ({
								type: "image",
								data,
								mime_type: "image/png",
							})),
						],
					},
					is_error: call.failed === true,
					duration_s: call.durationS,
				},
				at + 500,
			);
		}
		at += spacingMs;
	}
	return next;
};

const CALL_A: CallSpec = {
	id: "c1",
	name: "bash",
	command: "pnpm test:desktop",
	durationS: 12.5,
};
const CALL_B: CallSpec = {
	id: "c2",
	name: "read",
	command: "src/invoices/query.ts",
	durationS: 0.4,
};

/**
 * A finished turn: the question, some calls, the answer - with the answer
 * settling at its own frame (`message_end`), which is the live half of the
 * span (`settledAt`; the durable half is `Restored`).
 */
const finishedTurn = (calls: CallSpec[]): TranscriptState => {
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", QUESTION) },
		TS,
	);
	state = runCalls(state, calls, TS + 2_000);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "") },
		TS + 70_000,
	);
	return applyEvent(
		state,
		{ type: "message_end", message: assistantMessage("a1", ANSWER) },
		TS + 72_000,
	);
};

/**
 * THREE PIXEL FIXTURES FOR THE SPAN'S PICTURES, the same bytes the fold stories'
 * strip is judged against (`trace-fold.stories.tsx`): a 360x240 band, a 200x360
 * portrait and a 360x240 text-bearing plot. A strip is a presence cue rather
 * than a reader of the pictures, so what a fixture must prove is that THREE
 * DISTINCT pictures are present - not what any of them says.
 */
const SHOT_BAND =
	"iVBORw0KGgoAAAANSUhEUgAAAWgAAADwCAIAAACixWkYAAAC/0lEQVR42u3UsQnAIBRFUacJVs6RgTKLjbUOaRo3CPwiksCBM8HjcdORC0BIMgEgHIBwAMIBCAcgHADCAQgHIByAcADCASAcgHAAwgEIByAcAMIBCAcgHIBwAMIBCAeAcADCAQgHIByAcAAIByAcwAfCUVsHCBEOQDiADeGY8wYIEQ5AOADhAIQDEA5AOACEAxAOQDgA4QCEA0A4AOEAhAMQDkA4AIQDEA5AOADhAIQDEA4rAMIBCAcgHIBwAMIB8KdwnNcAngmHcIBwCAcIh3CAcAgHCIdwgHAIh3CAcAgHCIdwgHAIBwiHcIBwCAcgHMIBwiEcIBzCAcIhHCAcwgEIh3CAcAgHCIdwgHAIBwiHcIBwCIdwgHAIBwiHcIBwCAcIh3CAcAiHT4BwCAcIh3CAcAgHCIdwgHAIByAcwgHCIRwgHMIBwiEcIBzCAQiHcIBwCAcIh3CAcAgHCIdwgHAIh3CAcAgHCIdwgHAIBwiHcIBwCAcgHMIBwiEcIBzCAcIhHCAcwgEIh3CAcAgHCIdwgHAIBwiHcADCIRwgHMIBwiEcIBzCAcIhHCAcwiEcIBzCAcIhHCAcwgHCIRwgHMIBCIdwgHAIBwiHcIBwCAcIh3AAwiEcIBzCAcIhHCAcwgHCIRyAcAgHCIdwgHAIBwiHcIBwCAcIh3AIBwiHcIBwCAcIh3CAcAgHCIdwAMIhHCAcwgHCIRwgHMIBwiEcgHAIBwiHcIBwCAcIh3CAcAgHCIdwCAcIh3CAcAgHCIdwgHAIBwiHcAgHCIdwgHAIBwiHcIBwCAcIh3AAwiEcIBzCAcIhHCAcwgHCIRyAcAgHCIdwgHAACAcgHIBwAMIBCAeAcADCAQgHIByAcAAIByAcgHAAwgEIByAcAMIBCAcgHIBwAMIBIByAcADCAQgHIBwAwgEIByAcgHAAwgEgHIBwAMIBCAcgHIBwAAgHIByAcADCAQgHgHAAwgEIByAcgHAACAcgHIBwAMIBCAeAcADCAQgHIByAcADCASAcwCsWE+1fusL0MMsAAAAASUVORK5CYII=";
const SHOT_TALL =
	"iVBORw0KGgoAAAANSUhEUgAAAMgAAAFoCAIAAACdUSOTAAADD0lEQVR42u3SsQ2AIBRFUaYxVszhNIxjYy1DfhpXoPgJkpzkTvDeKcdZpfSKCQSWwBJYElgCS2BJYAksgSWBJbAElgSWwBJYElgCS2BJYAksgSWBJbAElgSWwBJYElgCS2BJYAksgSWBJbAElgSWwBJYElgCS2BJYGk1rPt5pfTAEljaCFbEkNIDS2AJLIFlBYElsASWBJbAElgSWAJLYElgCSyBJYElsASWBJbAElgSWAJLYElgCSyBJYElsASWBJbAElgSWAJLYElgCSyBJYElsATWVL1d2jewBJbAAgsssASWwAILLLAElsACCyywBJbAAgsssASWwAILLLAElsACCyywBJbAAgsssASWwAILLLAElsACCyywBJbAAgsssASWwAILLLAElsACCyywBJbAAgsssASWwAILLLAElsACCyywBJbAAgsssASWwAILLLAElsACCyywBJbAAgsssASWwAILLLAElsACCyywBJbAAgsssASWwPINWGAJLIElsMASWAJLYIElsASWwAJLYAksgQWWwBJYAgssgSWwBBZYYIElsAQWWGCBJbAEFlhggSWwBBZYYIElsAQWWGCBJbAEFlhggSWwBBZYYIElsAQWWGCBJbAEFlhggSWwBBZYYIElsAQWWGCBJbAEFlhggSWwBBZYYIElsAQWWGCBJbAEFlhggSWwBBZYYIElsAQWWGCBJbAEFlhggSWwBBZYYIElsAQWWGCBJbAEFlhggSWwBBZYYIElsAQWWGCBJbAElnvAAktgCSyBBZbAElgCCyyBJbAEFlgCS2AJLLAElsASWGCBBZbAElhggQWWwBJYElgCS2BJYAksgSWBJbAElgSWwBJYElgCS2BJYAksgSWBJbAElgSWwBJYElgCS2BJYAksgSWBJbAElgSWwBJYElgCS2BJYAksgSWBJbAElgSWwBJYElgCS2BJYAksgSWBJbAElgSWwBJYElgCS2BJYAksgSWBJbAElsAygcASWAJLAktgCSwJLIElsCSwBJbAksASWAJLAktgCSwJLP20D2a4hLjaytrlAAAAAElFTkSuQmCC";
const SHOT_PLOT =
	"iVBORw0KGgoAAAANSUhEUgAAAWgAAADwCAIAAACixWkYAAAJSUlEQVR42u3dTW7bOhSG4SylnWQtXU0GQUdZUHdToIO7mt7JDRDA0LVsiv8iqQd4EbSuI+srz3lNSrL18vfvvwCQxIv/AgDEAYA4ABAHAOIAQBwAQBwAiAMAcQAgDgDEAQDF4vj2/fXhg1/c/fX24MNH9tvcbyf8undbjt+fmO1EvnpGisOdAdYXx7MGCzfevrUeNlhG64YficnV7tXjtwwQx9Pf2v8MPK2kdQ/f4Z/NHaq8OnGAOF4Dk/yAOJ5N4B8uXg4XR5FLlbDmDreT9OpJ4rBUAXHkzzhi3tgPWzd7b1NT1J1xsAaIo7I48lq37tGK1uLgDlxLHDHnRwJLlfizKtkzjsPzLBWXKjEpMs7XAK7jAEAcAEAcAIgDAHEAmF0cb+8fN/YP7p+zfVr8xm9/3T/h8Lf2O/lwf2JS3L1uOHtSUuBy4ti3U+CRVPZbOxRHxm9FpriTSN2kAHEcvzMPK45wrv1P4gAqL1XiW72dOMJLp4w5yHbJs3++dQqII62xY/71FHEczguyFy8VkwKXFkdqg40mjnhNEAdQc8ZxeIYi+6xKxvmRwBOqn1VxSgXEAQDEAYA4ABAHAOIAQBwAUEccTj0CSBNHyWVdAIiDOACMsVT59v31959/AHRm7hnH2jcKKBke6aQbMx1xKD7ppJt2qWJ4pJNuQXE0hTikk444iEPxSUccxKH4pJOOOBSfdNIRh+KTTjriMDzSSUccxKH4pCMO4lB80klHHIpPOumIQ/FJJx1xKD7ppCMO4pBOOuIgDsUnHXEQh+KTTjriUHzSSUccik866YiDOKSTjjiIQ/FJRxzEofikk444FJ900hGH4pNOOuIwPNJJRxzEofikIw7iUHzSSUccik866YhD8UknHXEYHumkIw7ikE464iAOxScdcRCH4pNOOuJQfNJJRxyKTzrpiIM4pJOOOIhD8UlHHMSh+KSTbh5xfGYYkB8/f90Ycw+BEsw4KrNVxg3vWtJJRxxRvrh7XPFJJx1xHCtj/wTFJ510VxdH0nokzx2KTzriOL97z33RjD1UfNIRR78jkY0kUr791F9UfNIRR4+lSiOJVNxa0hYUn3TE0fsYR/lkpNEUJn5rik864jjz4GiqRLqtehSfdMQxzVmVsEf6HGqNeQnFJx1xDHo6tr8y4t2h+KQjjgmu4+imjEh3KD7piOMqn1Wp6A7FJx1xEEeyOxSfdMRBHMnuUHzSEQdxJLtD8UlHHMSR7A7FJx1xEEeyOxSfdMRBHMnuUHzSEQdx1L8mXWtJRxzE0ckdp1wmq7WkI4753HHWR3K0lnTEccLwlH9pUNgUJ7pDaxEHcTQcnvjezptWnOUOrUUcxNF2eA6/P71wAXKKO7QWcRBH8+Fp/QUi/d2htYiDOHoMT+vjmsQhHXGsOTxNe7vzpENrEQdxLFJ8Pd2htYiDONYpvm7u0FrEQRxLFV8fd2gt4iCO1Yqvgzu0FnEQx4LFRxzSEYfiG27SobWIgzjWLL6m7tBaxHHM2/sHccxYfO3cobWI49gaxDFv8TVyh9YijuO5BnFMXXzEIV1Xcdx80U4cnxnQmu3XoAI9xLHFjGPed63qCxbvyWYcDo5eovjqukNrEQdxXKX4KrpDaxGH6zguVHy13KG1iIM4rlV8xCEdcSi+cyYdWos4iONyxVfujnC6QW7+QhzEQRxjueNhugFvHEUcxEEcA7ljf/OHgCamcwdxEIfia3KgdJYbRxEHcRDH+ZOOkjXIRO4gDuJQfKX9XPGYxSzuIA7iUHyZ/Rz2RXa6KdxBHMSh+IqOWTxr8pJ047uDOIhD8eW7o126wd1BHMSh+JqcZClPN7I7iIM4FN+46YZ1h7EjDsU3dLox3WHsiEPxjZ7urMvSAwd0jB1xEMcE6Tq74/DkkbEjDuKYJl0HdzwzRa2rVIiDOIjjhHTt3HF4pnn7T8aOOIhjsnTV3RF/ccr2PhLGjjiIY7J0tdyR8eGaSb95iDgMj3QVGrjk83jLu4M4iGPldIVtX8U7xo44iGO+dHmrjCpfxbywO4hDa62fLumgZt3bTa3qDuLQWpdIF3MOtdGdcZd0B3ForaukC1yy1aKxt+nOdUdTLRKH1lo/Xc+7LtylO+XTNO3CEofWula6bjdq2afr6Y6HMSvuAHForcul69O6z9K1dkfYjBXPGRGH1pKua7pG7si4Lp44tJZ0M6Wr646S6+IL78LXUBxv7x9fEIfWkq6uO6pcF5+xD83FsfVFC3cQh3TzpqtyY6pC++RtoetShTi0lnTlfVv9xFDG1vqJo91S5TMDMC/br/CIfGbk8zP2IX6zPcTRyBpmHNKtkS715rsnfqin68FRZ1W0lnR5TdvtirWkZUuPg6NbiENrSRfpjs7KSHKH6zi0lnQDpev2UZrCZQtxaC3pxkp3ujJi9oQ4tJZ0w6Ub5/s7Wtynjji0lnSXSFf3PnXEofiku0q6u6kHcSg+6aRLdgdxKD7ppGv+2RbiUHzSXT1doTuIQ/FJd9F0xKH4pJOuazriUHzSSUccik866YhD8UknHXEQh3TSEQdxKD7piIM4FJ900hGH4pNOOuJQfNJJRxzEIZ10xEEcik864iAOxSeddMSh+KSTjjgUn3TSEYfhkU464iAOxScdcRCH4pNOOuJQfNJJRxyKTzrpiMPwSCcdcRCHdNIRB3EoPumIgzgUn3TStRHH2/vHF8Sh+KST7iXSGg//TByKTzriOBZHo0kHcUgn3bLi2P6sLg4Anekhju2kY2EHA5jmGAeABcXR+qwKgDXFAQDEAWA2cdyO6wYemZeVssScPl8s78LpnmXJSPdy7sB8/Xn/yBplt6Q79sZfKe/C6QK5JhPHbY/3jywwPAtPOp7lWuZtefm3gW2VTjbjCP+cfUjWyJIkDkuVSa0xkzj2wivJMOxc9zriWLKvlpxxPDywmGFGxzgc46jwnrxquvWO4NRaYzqr4qxKUbqSd60pxm69aPs404gDgOs4ABAHABAHAOIAQBwAiAMAcSSf1Q+cPQ5cVLP8J0oB4oi6BjT+OtErXG0JEAdxAMTxf378/BUgfBFr5FJl/1srXbYMEMeBOJJmHPFzEADEQRwAcQQVELN4IQ7guuIAQBwAQBwAiAMAcQAgDgDEAQDEAYA4ABAHAOIAQBwAQBwAiAMAcQAgDgDEAeDq/AdwazGRL3nyPgAAAABJRU5ErkJggg==";

/**
 * THE TURN WHOSE CALLS PRODUCED PICTURES (operator report, 2026-09-29: at
 * EITHER fold level the images a folded span holds must stay visible - the
 * group's own strip answers the fold, and this bar answers the turn
 * condensation). A read of a screenshot and a run that shot two more, so the
 * strip has one landscape, one portrait and one text picture to stand for.
 */
const IMAGE_CALLS: CallSpec[] = [
	{ id: "c1", name: "bash", command: "pnpm test:desktop", durationS: 12.5 },
	{
		id: "c2",
		name: "read",
		command: "~/shots/pager-grid-2x.png",
		durationS: 0.4,
		images: [SHOT_BAND],
	},
	{
		id: "c3",
		name: "bash",
		command: "scripts/shoot.sh --report",
		durationS: 3.2,
		images: [SHOT_TALL, SHOT_PLOT],
	},
];

/**
 * The pathological span: eight pictures over five calls, so the strip's cap
 * and its overflow count are on a frame rather than in a comment.
 */
const MANY_IMAGE_CALLS: CallSpec[] = [
	{
		id: "m1",
		name: "bash",
		command: "scripts/shoot.sh --all",
		durationS: 8.1,
		images: [SHOT_BAND],
	},
	{
		id: "m2",
		name: "read",
		command: "~/shots/band.png",
		durationS: 0.3,
		images: [SHOT_BAND],
	},
	{
		id: "m3",
		name: "read",
		command: "~/shots/tall.png",
		durationS: 0.3,
		images: [SHOT_TALL],
	},
	{
		id: "m4",
		name: "read",
		command: "~/shots/plot.png",
		durationS: 0.3,
		images: [SHOT_PLOT],
	},
	{
		id: "m5",
		name: "bash",
		command: "scripts/shoot.sh --pair",
		durationS: 2.4,
		images: [SHOT_BAND, SHOT_TALL, SHOT_PLOT, SHOT_BAND],
	},
];

const QUESTION = "Which invoices were late last month?";
const ANSWER =
	"Four were late: 1042, 1088, 1103 and 1177. The pattern is the card that expired on file.";

/**
 * A turn the reader STEERED: the second question arrives while the first
 * answer is still being written, so it is not a turn of its own - it belongs
 * to the run it interrupted, and the collapse carries it inside.
 */
const steeredTurn = (): TranscriptState => {
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", QUESTION) },
		TS,
	);
	state = runCalls(state, [CALL_A], TS + 2_000);
	state = applyEvent(
		state,
		{
			type: "message_start",
			message: userMessage(
				"u2",
				"Actually, include the ones credited late too.",
			),
		},
		TS + 30_000,
	);
	state = runCalls(state, [CALL_B], TS + 32_000);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "") },
		TS + 70_000,
	);
	return applyEvent(
		state,
		{ type: "message_end", message: assistantMessage("a1", ANSWER) },
		TS + 72_000,
	);
};

/**
 * A turn the READER STOPPED: the answer was being written when the abort
 * arrived, so the record settles at the turn end's own frame (`agent_end`'s
 * sweep) and keeps its `Stopped before finishing` caption - the collapse does
 * not restate the interruption in the bar (v1; the sibling session owns the
 * outcome wording).
 */
const interruptedTurn = (): TranscriptState => {
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", QUESTION) },
		TS,
	);
	state = runCalls(state, [CALL_A], TS + 2_000);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "") },
		TS + 40_000,
	);
	state = applyEvent(
		state,
		{
			type: "message_update",
			delta: "I was checking the credit ledger when",
			message: assistantMessage("a1", ""),
		},
		TS + 40_500,
	);
	return applyEvent(state, { type: "agent_end", aborted: true }, TS + 41_000);
};

/** A turn where one call genuinely ERRORED: the bar's one failure control. */
const failedTurn = (): TranscriptState => {
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", QUESTION) },
		TS,
	);
	state = runCalls(state, [{ ...CALL_A, failed: true }, CALL_B], TS + 2_000);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "") },
		TS + 70_000,
	);
	return applyEvent(
		state,
		{ type: "message_end", message: assistantMessage("a1", ANSWER) },
		TS + 72_000,
	);
};

/** Twelve calls, so the count clause is read at its long form. */
const LONG_CALLS: CallSpec[] = [
	{ id: "l1", name: "read", command: "src/invoices/query.ts", durationS: 0.3 },
	{
		id: "l2",
		name: "read",
		command: "src/invoices/refunds.ts",
		durationS: 0.4,
	},
	{
		id: "l3",
		name: "bash",
		command: "psql -c 'select * from invoices'",
		durationS: 4.2,
	},
	{
		id: "l4",
		name: "bash",
		command: "psql -c 'select * from credits'",
		durationS: 3.8,
	},
	{
		id: "l5",
		name: "eval",
		command: "join_frames.py --month august",
		durationS: 8.1,
	},
	{
		id: "l6",
		name: "eval",
		command: "late_by_card.py --month august",
		durationS: 2.9,
	},
	{ id: "l7", name: "read", command: "src/cards/expiry.ts", durationS: 0.5 },
	{ id: "l8", name: "bash", command: "git log --oneline -5", durationS: 0.2 },
	{
		id: "l9",
		name: "read",
		command: "src/settings/tolerance.ts",
		durationS: 0.3,
	},
	{ id: "l10", name: "bash", command: "rg 'grace_period' src", durationS: 1.1 },
	{ id: "l11", name: "eval", command: "tolerance_check.py", durationS: 3.4 },
	{
		id: "l12",
		name: "bash",
		command: "pnpm vitest run invoices",
		durationS: 6.6,
	},
];

/**
 * The same completed turn read from HISTORY: durable rows, whose `ts` is the
 * commit the runtime wrote, and no live frames at all - no `settledAt`, which
 * is the state reload lands readers in (the span must still read the same).
 */
const restoredTurn = (): TranscriptState => {
	type Entry = DesktopHistoryPage["entries"][number];
	const entry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "message", payload });
	/*
	 * DURABLE ENTRIES CARRY SECONDS, not milliseconds (design round 1, D1):
	 * `applyHistoryPage` multiplies by 1000 the way the wire stores them, so
	 * feeding it `TS` read 72,000ms as 72,000s — `Took 20h`, stamp year 57742.
	 * The frame must read what the collapsed cell reads: `Took 1m12s` and
	 * `Oct 9, 2025`.
	 */
	const S = TS / 1000;
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: QUESTION }],
			}),
			entry("t1", S + 3, {
				kind: "message",
				role: "tool",
				tool_call_id: "c1",
				tool_name: "bash",
				content: [{ type: "text", text: "tests 40\npass 40\n" }],
				provider_payload: { duration_s: 12.5, details: {} },
			}),
			entry("a1", S + 72, {
				kind: "message",
				role: "assistant",
				content: [{ type: "text", text: ANSWER }],
				stop_reason: "stop",
			}),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/**
 * A turn still in flight: the control - nothing condenses while it runs.
 *
 * The stamps sit BEHIND the capture's own clock (D5): a call started five
 * seconds ago reads `5s` rather than the `0s` a start at module load shows or
 * the `100d+` the frozen `TS` showed.
 */
const runningTurn = (): TranscriptState => {
	const state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", QUESTION) },
		NOW - 10_000,
	);
	return runCalls(
		state,
		[
			{ ...CALL_A, holding: true },
			{ ...CALL_B, holding: true },
		],
		NOW - 5_000,
	);
};

/**
 * A turn PARKED on the reader's gate (design review round 1, D3).
 *
 * The same shape the live rig parks in: the call is out and the transcript
 * awaits an approval, so the pane's working line stands down - which is why
 * the collapse cannot read the working line alone. `Parked` passes the gate;
 * the fix's own test is that NO bar renders here (and the live set carries the
 * moment with its question card).
 */
const parkedTurn = (): TranscriptState => {
	const state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", QUESTION) },
		NOW - 10_000,
	);
	return runCalls(state, [{ ...CALL_A, holding: true }], NOW - 5_000);
};

/** A minimal pending approval, shaped as the wire sends it. */
const PARKED_GATE: PendingDesktopGate = {
	request_id: "gate-1",
	kind: "approval",
	title: "Run the checks?",
	detail: "bash: pnpm test:desktop",
	options: [{ label: "Approve" }, { label: "Deny" }],
	secret: false,
	question_index: 0,
	question_total: 1,
};

/**
 * §5 case 3 (design round 1, D4a): the in-between is NARRATION - a settled
 * mid-turn assistant row and no calls at all - so the bar's whole sentence is
 * the span (`Took 1m12s`, no action clause).
 */
const narrationTurn = (): TranscriptState => {
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{ type: "message_start", message: userMessage("u1", QUESTION) },
		TS,
	);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("n1", "") },
		TS + 20_000,
	);
	state = applyEvent(
		state,
		{
			type: "message_end",
			message: assistantMessage("n1", "Checking the invoice ledger first."),
		},
		TS + 21_000,
	);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "") },
		TS + 70_000,
	);
	return applyEvent(
		state,
		{ type: "message_end", message: assistantMessage("a1", ANSWER) },
		TS + 72_000,
	);
};

/**
 * §11-R4 (design round 1, D4b): a PINNED statement inside the span - a
 * completion marker between two call rows - so the clustering the caveat names
 * is on a frame: collapsed, the marker sits below the bar, in its own place.
 */
const pinnedTurn = (): TranscriptState => {
	const S = TS / 1000;
	type Entry = DesktopHistoryPage["entries"][number];
	const entry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "message", payload });
	/*
	 * The marker is a CUSTOM entry, not a message (the durable reader switches
	 * on `entry.type === "custom" && payload.custom_type ===
	 * "completion_attention"`): a `message` spelling of it silently paints
	 * nothing, which is how the first capture of this cell missed its notice.
	 */
	const customEntry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "custom", payload });
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: QUESTION }],
			}),
			entry("t1", S + 3, {
				kind: "message",
				role: "tool",
				tool_call_id: "c1",
				tool_name: "bash",
				content: [{ type: "text", text: "tests 40\npass 40\n" }],
				provider_payload: { duration_s: 12.5, details: {} },
			}),
			customEntry("n1", S + 6, {
				custom_type: "completion_attention",
				details: { anchor: "n1", kind: "interrupted" },
			}),
			entry("t2", S + 9, {
				kind: "message",
				role: "tool",
				tool_call_id: "c2",
				tool_name: "read",
				content: [{ type: "text", text: "src/invoices/query.ts\n" }],
				provider_payload: { duration_s: 0.4, details: {} },
			}),
			entry("a1", S + 72, {
				kind: "message",
				role: "assistant",
				content: [{ type: "text", text: ANSWER }],
				stop_reason: "stop",
			}),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/**
 * THE OPERATOR'S OWN STATE (2026-09-29, issue: the condensed bar's spacing):
 * "the condensed row ('Context compacted') hugs the summary row's rule too
 * closely" and "the chevron ('>') doesn't reach the right end of the rule".
 *
 * The `pinned` cell above photographs a completion MARKER; this one is the pin
 * list's first member - the memory statement - read durably so its sentence is
 * the cold reader's own (`COMPACTED_LINE`), which is the string the report
 * quotes and the row BOTH halves of the fix move: the gap under the bar's rule,
 * and the bar's own chevron against the rule's end.
 */
const compactedTurn = (): TranscriptState => {
	const S = TS / 1000;
	type Entry = DesktopHistoryPage["entries"][number];
	const entry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "message", payload });
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: QUESTION }],
			}),
			entry("t1", S + 3, {
				kind: "message",
				role: "tool",
				tool_call_id: "c1",
				tool_name: "bash",
				content: [{ type: "text", text: "tests 40\npass 40\n" }],
				provider_payload: { duration_s: 12.5, details: {} },
			}),
			/*
			 * The durable compaction entry: `append_compaction` writes
			 * `tokens_before` and no after-figure, and a row with no settled
			 * sentence of its own keeps `COMPACTED_LINE` - the operator's row.
			 */
			{
				id: "n1",
				ts: S + 6,
				type: "compaction",
				payload: { tokens_before: 41_000 },
			},
			entry("t2", S + 9, {
				kind: "message",
				role: "tool",
				tool_call_id: "c2",
				tool_name: "read",
				content: [{ type: "text", text: "src/invoices/query.ts\n" }],
				provider_payload: { duration_s: 0.4, details: {} },
			}),
			entry("a1", S + 72, {
				kind: "message",
				role: "assistant",
				content: [{ type: "text", text: ANSWER }],
				stop_reason: "stop",
			}),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/**
 * THE INCIDENT ROW'S STATE (operator report, 2026-09-29, second round): a turn
 * that DIED after a compaction. The memory statement and the incident reason
 * are the two rows the collapsed bar leaves under its rule, and the incident
 * was the one hugging the statement by the ledger's 2px - the class the walk's
 * re-tier now covers (every visible group after a bar, not only the first).
 *
 * The incident payload is quoted from the operator's own store, the `mcp` row
 * 636 of its 946 incidents carry (see `canonical-notice.stories.tsx` for the
 * full set); the turn has no closing answer because it never got one - the
 * reason is the last row of it.
 */
const incidentTurn = (): TranscriptState => {
	const S = TS / 1000;
	type Entry = DesktopHistoryPage["entries"][number];
	const entry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "message", payload });
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: QUESTION }],
			}),
			entry("t1", S + 3, {
				kind: "message",
				role: "tool",
				tool_call_id: "c1",
				tool_name: "bash",
				content: [{ type: "text", text: "tests 40\npass 40\n" }],
				provider_payload: { duration_s: 12.5, details: {} },
			}),
			{
				id: "n1",
				ts: S + 6,
				type: "compaction",
				payload: { tokens_before: 41_000 },
			},
			entry("t2", S + 9, {
				kind: "message",
				role: "tool",
				tool_call_id: "c2",
				tool_name: "read",
				content: [{ type: "text", text: "src/invoices/query.ts\n" }],
				provider_payload: { duration_s: 0.4, details: {} },
			}),
			entry("i1", S + 12, {
				kind: "custom",
				custom_type: "session_incident",
				details: {
					text: "[session incident (openrouter/deepseek/deepseek-v4.1-flash)] mcp: MCP server 'notion': MCP authorization failed; run /mcp reauth notion — authorization expired\nsuggested action: An MCP server is unavailable: its tools are gone until it reconnects. Do not call its tools in a tight loop; say which server is down.\nThis is why the previous turn ended. Take it into account before repeating the same request.",
					raw: "MCP server 'notion': MCP authorization failed; run /mcp reauth notion — authorization expired",
				},
			}),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/**
 * ISSUE #5'S CELL (operator feedback, 2026-09-29): the turn as the operator
 * sees it when a window-collect runs - peer and wake delivery receipts among
 * the call rows. Under the narrowed pin list these collapse WITH the work, and
 * the pair of frames (this one, and the same story pressed open in the
 * capture table) is what the design round judges.
 */
const receiptsTurn = (): TranscriptState => {
	const S = TS / 1000;
	type Entry = DesktopHistoryPage["entries"][number];
	const entry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "message", payload });
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: QUESTION }],
			}),
			entry("p1", S + 2, {
				kind: "custom",
				custom_type: "peer_message",
				details: {
					body: "window-collect: 140 records staged for the next batch.",
					sender: {
						pid: "",
						conversationName: "ingest-rail",
						cwd: "",
						sessionId: "",
						modelLabel: "",
					},
				},
			}),
			entry("t1", S + 3, {
				kind: "message",
				role: "tool",
				tool_call_id: "c1",
				tool_name: "bash",
				content: [{ type: "text", text: "tests 40\npass 40\n" }],
				provider_payload: { duration_s: 12.5, details: {} },
			}),
			entry("w1", S + 5, {
				kind: "custom",
				custom_type: "wake_prompt",
				details: {
					text: "(alarm) Scheduled wake w-9 (1, every 6h)\n\nCollect the staged records.",
				},
			}),
			entry("t2", S + 9, {
				kind: "message",
				role: "tool",
				tool_call_id: "c2",
				tool_name: "read",
				content: [{ type: "text", text: "src/invoices/query.ts\n" }],
				provider_payload: { duration_s: 0.4, details: {} },
			}),
			entry("a1", S + 72, {
				kind: "message",
				role: "assistant",
				content: [{ type: "text", text: ANSWER }],
				stop_reason: "stop",
			}),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/**
 * THE OPERATOR'S EXACT SHAPE FOR THE COMPLETION-VISIBILITY CHANGE
 * (`U T88 A1(stop) W T3 A2(stop) K`), read durably.
 *
 * Why it is its own fixture. No other cell in this file renders a run whose
 * FULSOME completion answers real work, is continued past by a wake, and is then
 * followed by a SHORT reply: `Collapsed`/`Restored` end on their one answer, and
 * `Receipts`/`Pinned` hold their receipts among calls with no completion before
 * the close. The complaint was this shape - the substance sat in `A1`, the
 * shipped fold kept only the last close visible, so `A1` was inside the bar and
 * "I have to click to expand" to read it.
 *
 *   U   the question
 *   T88 eighty-eight calls of real work (one bar: 1 to 88)
 *   A1  the FULSOME completion, settled `stop_reason: "stop"` (the provider's
 *       own declaration that the model had finished) - the row the change keeps
 *       out of the bar
 *   W   the wake that re-enters the run after A1 (a `wake_prompt` receipt; a
 *       collapsed span holds it, so it is not a visible row)
 *   T3  three calls the wake prompted (the second bar)
 *   A2  the SHORT reply, also `stop` - the run's elected answer, which keeps the
 *       foot and the one stamp
 *   K   the closed receipt the disposal leaves after the reply
 *
 * What the frame must show: both completions visible, one bar (88 actions) above
 * A1 and a second (3 actions) between A1 and A2, the stamp on A2 only. On the
 * pre-change tree A1 is inside the bar. The before half is this same cell
 * captured from the base tree (copy this story file into a base worktree and
 * serve that Storybook - it reads only the shipped reducer and transcript, so it
 * renders there unchanged). The fixture's partition was checked by `partitionRun`
 * directly: visible rows are A1, A2 and K; hidden spans are T1-T88 and W+T3.
 *
 * The text is fiction written for the cell, shaped like the journal's lengths
 * (a multi-paragraph close, then a one-line reply); no journal prose is quoted.
 */
const FULSOME_CLOSE = [
	"All 88 steps are done, and the invoice export is complete.",
	"What changed: the late-invoice query now joins the credit ledger, so credits issued after the due date no longer count as paid on time. Four invoices were late in September: 1042, 1088, 1103 and 1177.",
	"What I verified: the totals match the ledger to the cent, the export has 214 rows, and the card-expiry pattern holds for three of the four.",
	"Still open: invoice 1177 has no card on file at all, which I left for you to decide.",
].join("\n\n");
const SHORT_REPLY = "The collector is staged and the export is attached.";

const completionsBothVisibleTurn = (): TranscriptState => {
	type Entry = DesktopHistoryPage["entries"][number];
	const S = TS / 1000;
	const entry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "message", payload });
	const customEntry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "custom", payload });
	const call = (n: number, ts: number): Entry =>
		entry(`t${n}`, ts, {
			kind: "message",
			role: "tool",
			tool_call_id: `c${n}`,
			tool_name: n % 3 === 0 ? "read" : "bash",
			content: [{ type: "text", text: `c${n} done\n` }],
			provider_payload: { duration_s: 1.5, details: {} },
		});
	const work = Array.from({ length: 88 }, (_, i) => call(i + 1, S + 2 + i * 2));
	const followUp = [89, 90, 91].map((n, i) => call(n, S + 215 + i * 3));
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: QUESTION }],
			}),
			...work,
			entry("a1", S + 185, {
				kind: "message",
				role: "assistant",
				content: [{ type: "text", text: FULSOME_CLOSE }],
				stop_reason: "stop",
			}),
			entry("w1", S + 205, {
				kind: "custom",
				custom_type: "wake_prompt",
				details: {
					text: "(alarm) Scheduled wake w-9 (1, every 6h)\n\nCollect the staged records.",
				},
			}),
			...followUp,
			entry("a2", S + 230, {
				kind: "message",
				role: "assistant",
				content: [{ type: "text", text: SHORT_REPLY }],
				stop_reason: "stop",
			}),
			customEntry("k1", S + 231, {
				custom_type: "completion_attention",
				details: { anchor: "k1", kind: "closed" },
			}),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/**
 * THE REPORTER'S TURN (issue #756), AND THE ONE SHAPE THE MODE MOVES.
 *
 * WHY THIS CELL EXISTS (design review round 1, D1 MAJOR). The two display modes
 * came out BYTE-IDENTICAL on every settled transcript cell the round could
 * shoot, and on those fixtures they had to: V1 keeps every RESPONSE close
 * visible in both modes (`partitionRun`), so a turn whose assistant rows are all
 * closes is already showing everything `by-response` would add. The widening is
 * observable on exactly one shape - a settled, text-bearing assistant row that
 * is neither a close nor `stop`-declared - and no shipped fixture had one. That
 * shape is the issue's own report (an answer, then a nine-item addendum as the
 * final message): the substance went out as prose the agent then kept working
 * past, so nothing in the invariant keeps it and only the second mode shows it.
 *
 * THE FIXTURE IS THE REPORTER'S TURN ROW BY ROW, built through the durable door
 * (`applyHistoryPage`) because seconds and a `message` payload are how a journal
 * row actually arrives:
 *
 * | row  | what it is                                                            |
 * |------|-----------------------------------------------------------------------|
 * | `u1` | the question                                                          |
 * | `c1` | the call that answered it                                             |
 * | `n1` | THE SUBSTANCE PROSE: settled, text-bearing, carrying NO `stop_reason`, |
 * |      | and followed by more work - so it is narration, not a close, and the  |
 * |      | invariant has no clause that keeps it                                 |
 * | `c2` | the call that produced the addendum                                    |
 * | `a1` | the addendum as the last message, `stop`-declared: the turn's elected  |
 * |      | answer, and the row the caption and the foot key on IN BOTH MODES      |
 *
 * WHAT THE TWO MODES DO WITH IT, read out of the shipped plan rather than
 * asserted here: `by-turn` spends ONE bar over `[c1, n1, c2]` reading
 * `2 actions` (the narration is inside it), while `by-response` keeps `n1` on
 * screen and spends TWO bars, `[c1]` and `[c2]`, one action each - and the
 * elected answer is `a1` in both, which is #665's lesson holding under the
 * widening. That difference is the feature, so this cell is the one whose pair
 * cannot be identical.
 *
 * THE PROSE IS SYNTHETIC, composed from the vocabulary this file already uses
 * for the same query (`QUESTION`, `ANSWER`); no journal text is quoted.
 */
const SUBSTANCE =
	"Four were late in September: 1042, 1088, 1103 and 1177. The pattern is the card that expired on file.";
const ADDENDUM =
	"Addendum: the export holds 214 rows. Invoice 1177 has no card on file at all, which I left for you to decide.";

const substanceThenAddendumTurn = (): TranscriptState => {
	type Entry = DesktopHistoryPage["entries"][number];
	const S = TS / 1000;
	const entry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "message", payload });
	/* A call row, as the durable door carries one: the result text and the
	 * provider's own duration, which is what the bar's `Took` clause reads. */
	const call = (
		id: string,
		ts: number,
		toolName: string,
		text: string,
		durationS: number,
	): Entry =>
		entry(id, ts, {
			kind: "message",
			role: "tool",
			tool_call_id: id,
			tool_name: toolName,
			content: [{ type: "text", text }],
			provider_payload: { duration_s: durationS, details: {} },
		});
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: QUESTION }],
			}),
			call(
				"c1",
				S + 3,
				"bash",
				"psql -c 'select late invoices'\n4 rows\n",
				3.5,
			),
			/*
			 * THE ROW THE MODE MOVES. No `stop_reason` on purpose: a declared finish
			 * would put it in V4 and both modes would keep it, which is what made every
			 * earlier cell a pair of identical frames.
			 */
			entry("n1", S + 40, {
				kind: "message",
				role: "assistant",
				content: [{ text: SUBSTANCE }],
			}),
			call(
				"c2",
				S + 60,
				"bash",
				"scripts/export_late_invoices.sh\n214 rows\n",
				6.2,
			),
			entry("a1", S + 72, {
				kind: "message",
				role: "assistant",
				content: [{ text: ADDENDUM }],
				stop_reason: "stop",
			}),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/** Which receipt RE-OPENS the settled run: the two the operator's report names. */
type CycleTrigger = "wake" | "peer";

/**
 * THE OPERATOR'S JITTER, AS THE INSTANT IT HAPPENS (report, 2026-10-01).
 *
 * WHY THIS CELL EXISTS. The report: "messages are condensed, and then if a peer
 * message or job completes and the agent goes into thinking, the last condensed
 * sequence suddenly un-condenses". A wake or a peer receipt does not open a run -
 * only a `user` row does - so it RE-OPENS the run that had just settled, which is
 * then the newest run and therefore `live`. The shipped rule spent `live` on the
 * WHOLE run, so the bar the reader had just read came apart the moment the agent
 * started thinking again, and folded back when it stopped: motion, twice, with no
 * reader action. What replaced that bar is NOT 88 drawn rows - see the base-frame
 * paragraph below, which is what the pair photographs. `planRun` now spends `live`
 * on the IN-FLIGHT CYCLE
 * only - the rows after the last settled close (`turn-collapse-model.ts`'s
 * `settledCloseOf`) - so everything the reader has watched settle keeps its bar,
 * and the one thing drawn in place is the cycle still being written.
 *
 * THE SHAPE IS THE SIBLING CELL'S, HELD ONE INSTANT EARLIER.
 * `CompletionsBothVisible` renders this same run settled (`U T88 A1(stop) W T3
 * A2(stop) K`); this cell is that fixture held while the trigger's cycle is still
 * running. A settled frame cannot show this defect at all - with nothing in flight
 * `live` is false and both trees condense, so the pair would be identical, which is
 * why the row this file already had was not enough.
 *
 * WHY THE CYCLE'S TAIL IS BUILT FROM LIVE FRAMES. The durable door cannot carry an
 * in-flight row: `durableRecord` settles every tool row it reads (`phase: "done"`,
 * `startedAt: null`), because a history page has no in-flight record to be. So the
 * prefix arrives the way a reload paints it (`applyHistoryPage`) and the cycle's
 * last call arrives as the live frame the harness sends it with - the same two
 * doors `FreshConversation` mixes, for the same reason. Everything imported here is
 * shipped on both trees, so the before half is this file copied into a base worktree
 * (§10's method).
 *
 * THE BASE CLAIM IS TWO CLAIMS, AND ONLY ONE OF THEM IS TRUE OF THE PIXELS (design
 * round 2, D1). The MODEL reading is `collapses: false`: driven through the shipped
 * plan, the base tree spends `live` on the WHOLE run again while the trigger's cycle
 * is out, where this tree answers one bar hiding the 88 calls. What the base FRAME
 * paints is not 88 rows - it is ONE COLLAPSED TRACE FOLD, `Explored 29 files, ran 59
 * commands`, with NO turn-collapse bar at all and `A1` (the receipt and everything
 * below it with it) 13.00 px HIGHER than here. 29 + 59 = 88: the fold and the bar
 * count the SAME 88 rows in two idioms (`29 files / 59 commands` against `88
 * actions`), so the two numbers do not disagree - they are the same work, condensed
 * by different mechanisms (the trace group vs the turn summary). The reader-visible
 * base defect is therefore that fold, its swapped vocabulary and chevron side, and
 * the 13.00 px reflow of the answer - real motion, and fixed here, but an order of
 * magnitude smaller than an unbarred wall of 88 rows.
 *
 * WHAT THE FRAME MUST SHOW: one bar (88 actions) above `A1`, `A1` whole, the receipt
 * the trigger left, and the cycle drawn in place as ONE live trace fold over its
 * three calls (`Explored 1 file, ran 2 commands`, the third still out - three calls,
 * one row, because the trace group condenses them) above the working line. The bar
 * and `A1` must not move when the trigger lands; that stillness is the fix.
 *
 * THE CLOCK IS `NOW`, NOT THE FROZEN `TS`: a call is still out, so this is a live
 * frame and its whole turn is anchored on the capture's own clock the way `Running`
 * and `Parked` are. A fixture pinned to `TS` would paint the in-flight call's
 * elapsed as `100d+` and put the turn's own stamp in last October. The turn opens
 * 4m05s back, so the durable door's offsets below (`A1` at +3m05s, the trigger at
 * +3m25s, the two settled calls at +3m35s/+3m38s) land inside it, ahead of the live
 * call at -5s.
 *
 * TWO CELLS, ONE PER TRIGGER, because the operator's report names both and they are
 * two different hidden rows (`peer_message`, `wake_prompt`) reaching the same rule -
 * and the reproduction was the peer one, which is why the peer cell is not the
 * footnote here.
 *
 * The prose is the sibling cell's `FULSOME_CLOSE`, so the pair differs by the
 * instant and nothing else; no journal text is quoted.
 */
const midCycleTurn = (trigger: CycleTrigger): TranscriptState => {
	type Entry = DesktopHistoryPage["entries"][number];
	const S = Math.round(NOW / 1000) - 245;
	const entry = (
		id: string,
		ts: number,
		payload: Record<string, unknown>,
	): Entry => ({ id, ts, type: "message", payload });
	const call = (n: number, ts: number): Entry =>
		entry(`t${n}`, ts, {
			kind: "message",
			role: "tool",
			tool_call_id: `c${n}`,
			tool_name: n % 3 === 0 ? "read" : "bash",
			content: [{ type: "text", text: `c${n} done\n` }],
			provider_payload: { duration_s: 1.5, details: {} },
		});
	const work = Array.from({ length: 88 }, (_, i) => call(i + 1, S + 2 + i * 2));
	const settled = [89, 90].map((n, i) => call(n, S + 215 + i * 3));
	const state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			entry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: QUESTION }],
			}),
			...work,
			entry("a1", S + 185, {
				kind: "message",
				role: "assistant",
				content: [{ type: "text", text: FULSOME_CLOSE }],
				stop_reason: "stop",
			}),
			/*
			 * The receipt goes through the `message` door with `kind: "custom"`, the two
			 * fields the durable reader switches on - an entry `type: "custom"` is read
			 * only for `completion_attention` and dropped otherwise, which is how the
			 * first attempt at this cell lost its trigger row and drew the cycle as
			 * bare calls.
			 */
			trigger === "wake"
				? entry("w1", S + 205, {
						kind: "custom",
						custom_type: "wake_prompt",
						details: {
							text: "(alarm) Scheduled wake w-9 (1, every 6h)\n\nCollect the staged records.",
						},
					})
				: entry("p1", S + 205, {
						kind: "custom",
						custom_type: "peer_message",
						details: {
							body: "window-collect: 140 records staged for the next batch.",
							sender: {
								pid: "",
								conversationName: "ingest-rail",
								cwd: "",
								sessionId: "",
								modelLabel: "",
							},
						},
					}),
			...settled,
		],
		has_more: false,
		cursor_missing: false,
	});
	/*
	 * The cycle's third call is the one still out (`holding`). The pane's own `waiting`
	 * prop - `canonical.busy` in the app, true here because the owner is generating -
	 * is what turns that running row into the working line the reader sees under the
	 * last cycle; it is passed on the cell, the way `Running` passes it, and it is
	 * half of what makes `live` true for the collapse plan.
	 */
	const collect: CallSpec = {
		id: "c91",
		name: "bash",
		command: "records stage --window next",
		durationS: 4.2,
	};
	return runCalls(state, [{ ...collect, holding: true }], NOW - 5_000);
};

const Frame = ({
	transcript,
	caption,
	status = "live",
	waiting = false,
	gate = null,
}: {
	transcript: TranscriptState;
	caption: string;
	status?: CanonicalTranscriptStatus;
	waiting?: boolean;
	gate?: PendingDesktopGate | null;
}) => {
	const containerRef = useRef<HTMLDivElement>(null);
	return (
		<div className="flex flex-col gap-2 bg-canvas p-6">
			{/* A fixed caption box, so the pair overlays when a reviewer flips
			 * between the frames: two captions of different lengths would move the
			 * conversation under them. */}
			<p className="h-10 text-body-sm text-ink-muted">{caption}</p>
			<div
				className="flex min-h-0 flex-col"
				style={{ height: PANE }}
				ref={containerRef}
			>
				<CanonicalTranscript
					transcript={transcript}
					gate={gate}
					waiting={waiting}
					starting={false}
					loadingOlder={false}
					onLoadOlder={async () => true}
					containerRef={containerRef}
					isSmallView={false}
					status={status}
					failure={null}
					awaitingHydration={false}
					onReconnect={() => {}}
				/>
			</div>
		</div>
	);
};

const meta: Meta = {
	title: "chat/turn-collapse",
	parameters: { layout: "fullscreen" },
};
export default meta;
type Story = StoryObj;

/** §5 case 2-3: a completed turn, the work standing in for one line. */
export const Collapsed: Story = {
	render: () => (
		<Frame
			transcript={finishedTurn([CALL_A, CALL_B])}
			caption="A finished turn — the question, two calls, the answer."
		/>
	),
};

/**
 * The same turn after the reader's press: the bar IS the toggle, and the rows
 * it stood in for are mounted again with their own folds intact. Pressed
 * through the bar's own trigger (`press:` on this story's sweep row) rather
 * than pre-opened, because the question is whether that control opens it.
 */
export const Expanded: Story = {
	render: () => (
		<Frame
			transcript={finishedTurn([CALL_A, CALL_B])}
			caption="The same turn, opened by the reader's press."
		/>
	),
};

/**
 * §5 case 5: the steer is part of the run it interrupted.
 *
 * Changed by the completion-visibility invariant (V3: a `user` row is never
 * hidden by a collapsed span). Before it, one `Steered` bar hid the reader's
 * second message; now that message stays visible in place with a bar on each
 * side and no bar is labelled `Steered`. The committed `steering` before/after
 * frames under `docs/evidence/chat-turn-collapse*` predate this and are stale.
 */
export const Steering: Story = {
	render: () => (
		<Frame
			transcript={steeredTurn()}
			caption="A turn steered mid-run — the second question stays visible where it arrived, with a bar of work on each side."
		/>
	),
};

/** §5 case 6: interrupted, answer painted; the bar states no outcome. */
export const Interrupted: Story = {
	render: () => (
		<Frame
			transcript={interruptedTurn()}
			caption="A turn the reader stopped — the answer keeps its own caption; the bar does not restate it."
		/>
	),
};

/** §5 case 4: one genuine error, one control away. */
export const Failed: Story = {
	render: () => (
		<Frame
			transcript={failedTurn()}
			caption="A turn with one failed call — no tally on the bar; the red row keeps the state, one press away."
		/>
	),
};

/** §5 case 9: the count clause at its long form. */
export const LongRun: Story = {
	render: () => (
		<Frame
			transcript={finishedTurn(LONG_CALLS)}
			caption="A long turn — twelve calls between the question and the answer."
		/>
	),
};

/** The reload state: durable rows, no live frames, the same span. */
export const Restored: Story = {
	render: () => (
		<Frame
			transcript={restoredTurn()}
			caption="The same turn read from history — durable rows, no live frames."
		/>
	),
};

/** Active live turn: work condenses immediately into one shimmering bar. */
export const Running: Story = {
	render: () => (
		<Frame
			transcript={runningTurn()}
			caption="A turn still in flight — work condenses immediately into one active shimmering bar."
			waiting={true}
		/>
	),
};

const ActivityHandoffFrame = () => {
	const [stage, setStage] = useState<
		| "waiting"
		| "before"
		| "trace"
		| "between"
		| "next"
		| "job"
		| "job-trace"
		| "done"
		| "idle"
		| "reconnect"
	>("before");
	const [start] = useState(() => Date.now() - 15_000);
	const history = useMemo(
		() =>
			applyEvent(
				restoredTurn(),
				{
					type: "message_start",
					message: userMessage(
						"handoff-user",
						"Check the staging results next.",
					),
				},
				start,
			),
		[start],
	);
	const trace = useMemo(
		() =>
			runCalls(
				history,
				[
					{
						...CALL_A,
						id: "handoff-call",
						intent: "Checking staging logs",
						holding: true,
					},
				],
				start,
			),
		[history, start],
	);
	const between = useMemo(
		() =>
			runCalls(
				history,
				[{ ...CALL_A, id: "handoff-call", intent: "Checking staging logs" }],
				start,
			),
		[history, start],
	);
	const next = useMemo(
		() =>
			runCalls(
				between,
				[
					{
						...CALL_B,
						id: "handoff-next",
						intent: "Reading the verification report",
						holding: true,
					},
				],
				start + 1000,
			),
		[between, start],
	);
	const job = useMemo(
		() =>
			applyHistoryPage(history, {
				entries: [
					{
						id: "handoff-job",
						type: "message",
						ts: (start + 500) / 1000,
						payload: {
							kind: "custom",
							custom_type: "job_result",
							attribution: "user",
							details: {
								job_id: "staging-fixture",
								text: "background job 'staging-fixture' completed:\nThe smoke checks passed.",
							},
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			}),
		[history, start],
	);
	const jobTrace = useMemo(
		() =>
			runCalls(
				job,
				[
					{
						...CALL_A,
						id: "handoff-job-followup",
						intent: "Checking staging logs",
					},
				],
				start + 1000,
			),
		[job, start],
	);
	const pane = useRef<HTMLDivElement>(null);
	return (
		<div className="bg-canvas p-4">
			<div className="mb-4 flex flex-wrap gap-4">
				<button type="button" onClick={() => setStage("waiting")}>
					Waiting for agent
				</button>
				<button type="button" onClick={() => setStage("before")}>
					Before trace
				</button>
				<button type="button" onClick={() => setStage("trace")}>
					First trace
				</button>
				<button type="button" onClick={() => setStage("between")}>
					Between calls
				</button>
				<button type="button" onClick={() => setStage("next")}>
					Next call
				</button>
				<button type="button" onClick={() => setStage("job")}>
					Job result, no tools
				</button>
				<button type="button" onClick={() => setStage("job-trace")}>
					Tool after job
				</button>
				<button type="button" onClick={() => setStage("done")}>
					Settled
				</button>
				<button type="button" onClick={() => setStage("idle")}>
					Idle
				</button>
				<button type="button" onClick={() => setStage("reconnect")}>
					Reconnecting
				</button>
			</div>
			<div ref={pane} className="h-[600px]">
				<CanonicalTranscript
					frontend={
						{
							activity_phase: "thinking",
							activity_phase_started_at: start / 1000,
						} as CanonicalFrontendState
					}
					transcript={
						{
							trace,
							between,
							next,
							job,
							"job-trace": jobTrace,
							done: between,
							before: history,
							idle: history,
							reconnect: history,
							waiting: history,
						}[stage]
					}
					gate={null}
					waiting={stage !== "done" && stage !== "idle" && stage !== "waiting"}
					starting={stage === "waiting"}
					startingSince={start}
					loadingOlder={false}
					onLoadOlder={async () => true}
					containerRef={pane}
					isSmallView={false}
					status={stage === "reconnect" ? "reconnecting" : "live"}
					failure={null}
					awaitingHydration={false}
					onReconnect={() => {}}
				/>
			</div>
		</div>
	);
};

export const ActivityHandoff: Story = {
	render: () => <ActivityHandoffFrame />,
};

const SEAM_FRAMES = [
	{ offset: -1, label: "1 ms before wrap" },
	{ offset: 1, label: "1 ms after wrap" },
	{ offset: 1220, label: "Trailing beam" },
];

const ShimmerSeamFrame = () => {
	const fixture = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			for (const wave of fixture.current?.querySelectorAll(
				"[data-seam-offset] .lo-intent-shimmer-wave",
			) ?? []) {
				const animation = wave.getAnimations()[0];
				const timing = animation?.effect?.getTiming();
				if (!animation || !timing || typeof timing.duration !== "number")
					continue;
				// Seek the shipped CSS timeline instead of hoping a screenshot catches
				// one of two one-millisecond windows on a live loop.
				animation.pause();
				const offset = Number(
					wave.closest<HTMLElement>("[data-seam-offset]")?.dataset.seamOffset,
				);
				// Active time is currentTime minus delay. Use a later wrap so even a
				// negative phase delay cannot leave the seek before the active interval.
				animation.currentTime =
					2 * timing.duration + (timing.delay ?? 0) + offset;
			}
		});
		return () => cancelAnimationFrame(frame);
	}, []);
	return (
		<div
			ref={fixture}
			className="grid max-w-6xl grid-cols-3 gap-4 bg-canvas p-4"
		>
			{SEAM_FRAMES.map(({ offset, label }) => (
				<div key={offset} className="min-w-0" data-seam-offset={offset}>
					<p className="mb-3 text-body-sm text-ink-muted">{label}</p>
					{(
						[
							["ltr", "Run"],
							["ltr", "Inspecting the latest staging verification results"],
							["rtl", "فحص"],
							["rtl", "التحقق من أحدث نتائج الفحوص في بيئة الاختبار"],
						] as const
					).map(([dir, text]) => (
						<div key={text} dir={dir} className="mb-2 min-w-0">
							<Disclosure
								chevron="inline"
								rowClassName="min-h-8"
								summary={(chevron) => (
									<IntentShimmer
										text={text}
										elapsed="15s"
										active
										chevron={chevron}
									/>
								)}
							>
								<p>Trace details</p>
							</Disclosure>
						</div>
					))}
				</div>
			))}
		</div>
	);
};

export const ShimmerSeam: Story = {
	render: () => <ShimmerSeamFrame />,
	play: async ({ canvasElement }) => {
		const staticInk = matchMedia(
			"(prefers-reduced-motion: reduce), (forced-colors: active)",
		).matches;
		await waitFor(() => {
			const waveRows = [
				...canvasElement.querySelectorAll<HTMLElement>(
					"[data-seam-offset] .lo-intent-shimmer-wave",
				),
			];
			expect(waveRows).toHaveLength(12);
			for (const wave of waveRows) {
				const styles = getComputedStyle(wave);
				const base = wave.parentElement?.querySelector(
					".lo-intent-shimmer-base",
				);
				if (!base) throw new Error("A sweep must have a readable static layer");
				if (staticInk) {
					expect(styles.display).toBe("none");
					expect(wave.getAnimations()).toHaveLength(0);
					expect(getComputedStyle(base).opacity).toBe("1");
					continue;
				}
				expect(styles.backgroundClip).toBe("text, text");
				const [animation] = wave.getAnimations();
				expect(animation?.playState).toBe("paused");
				const offset = Number(
					wave.closest<HTMLElement>("[data-seam-offset]")?.dataset.seamOffset,
				);
				const rtl = styles.direction === "rtl";
				const duration = Number(animation.effect?.getTiming().duration);
				const progress = ((duration + offset) % duration) / duration;
				expect(Number.parseFloat(styles.backgroundPositionX)).toBeCloseTo(
					(rtl ? progress : 1 - progress) * 100,
					2,
				);
				const glyph = getComputedStyle(wave, "::after");
				expect(glyph.maskImage).not.toBe("none");
				expect(glyph.backgroundPosition).toBe(styles.backgroundPosition);
				expect(glyph.backgroundSize).toBe(styles.backgroundSize);
			}
		});
	},
};

/**
 * §5 case 3, named by design round 1 (D4a): narration only, no calls.
 *
 * Changed by the completion-visibility invariant (V1): the narration (`n1`)
 * and the answer (`a1`) are both closes of a response cycle, so both stay
 * visible and this cell now renders NO bar - there is no span left to condense.
 * The committed `narration` before/after frames under
 * `docs/evidence/chat-turn-collapse*` show the old one-bar screen and are stale.
 * The shape that still folds a narration-only span (a commentary close that is
 * not the run's last) is covered by `scripts/turn-collapse-model.test.mjs`.
 */
export const Narration: Story = {
	render: () => (
		<Frame
			transcript={narrationTurn()}
			caption="Narration between the question and the answer — no calls, so there is nothing to condense: both stay visible and no bar is drawn."
		/>
	),
};

/** §11-R4, named by design round 1 (D4b): a pinned statement in the span. */
export const Pinned: Story = {
	render: () => (
		<Frame
			transcript={pinnedTurn()}
			caption="A completion marker among the call rows — a pinned statement the collapse keeps in its own place."
		/>
	),
};

/**
 * THE OPERATOR'S CELL (2026-09-29): the condensation's spacing report. The
 * caption names the state only, so the frame reads as true on the pre-fix half
 * of the pair as well.
 */
export const PinnedCompaction: Story = {
	render: () => (
		<Frame
			transcript={compactedTurn()}
			caption="Mid-turn context compaction among call rows — rolls cleanly into the single collapsed tool group bar and remains inspectable on expand."
		/>
	),
};

/**
 * SECOND ROUND'S CELL (operator report, 2026-09-29): the incident reason under
 * the bar, behind its compaction. The caption names the state only, so the
 * frame reads as true on the pre-fix half of the pair as well.
 */
export const PinnedIncident: Story = {
	render: () => (
		<Frame
			transcript={incidentTurn()}
			caption="A turn that died after its compaction — the memory statement and the incident reason among the call rows."
		/>
	),
};

/**
 * D3's cell: the turn parks on the reader's gate, so nothing condenses.
 *
 * The gate is a real `PendingDesktopGate`; the question CARD itself docks
 * above the composer outside this frame (the live set's parked capture shows
 * it), and what this cell pins is the transcript's half of the same moment:
 * no bar while the turn waits.
 */
/**
 * ISSUE #5'S FRAMES: peer and wake receipts inside a completed turn -
 * collapsed here, pressed open by the capture table's second row, so the
 * design round judges the reveal of the receipts the narrowed pins hide.
 */
export const Receipts: Story = {
	render: () => (
		<Frame
			transcript={receiptsTurn()}
			caption="Peer and wake receipts among the call rows — receipts the collapsed bar now stands in for."
		/>
	),
};

export const Parked: Story = {
	render: () => (
		<Frame
			transcript={parkedTurn()}
			caption="A turn parked on an approval — work stays condensed and dims quietly while waiting on the gate."
			gate={PARKED_GATE}
		/>
	),
};

/**
 * THE PICTURES UNDER THE COLLAPSED BAR (operator report, 2026-09-29).
 *
 * The turned condensation answers the report's second half: a completed span
 * whose calls produced pictures keeps them visible - a thumbnail strip under
 * the bar's own line, drawn from the hidden rows' images while those rows are
 * unmounted, press-to-open through the same `ImageLightbox` every picture in
 * the app uses. The after half of the pair is this cell on this tree; the
 * before half is the same cell on the base, where the bar carries metadata
 * only and the pictures are one press away.
 */
export const Images: Story = {
	render: () => (
		<Frame
			transcript={finishedTurn(IMAGE_CALLS)}
			caption="A finished turn whose calls produced three pictures — the condensed span."
		/>
	),
};

/**
 * The overflow case, on a frame: eight pictures cost one capped row of four
 * tiles and the `+4` control (named `4 more images`), the same strip the group fold draws.
 * The capture's press row is the control's one-press reveal (U8): the bar opens
 * onto its sole group, whose strip shows the whole set.
 *
 * The caption describes the RELATIONSHIP rather than the state, because ONE
 * caption sits above both cells: the collapsed frame shows the control and the
 * press frame shows what it reaches (design round 3: the state-bound wording
 * read stale over the eight-tile cell).
 */
export const ImagesMany: Story = {
	render: () => (
		<Frame
			transcript={finishedTurn(MANY_IMAGE_CALLS)}
			caption="A span that produced eight pictures — the count control whose press reaches the whole set."
		/>
	),
};

/**
 * THE COMPLETION-VISIBILITY CELL: a fulsome completion, a wake, a short reply -
 * both completions on screen, the work between them condensed (see
 * `completionsBothVisibleTurn` for the row-by-row fixture). The caption is
 * fixture-level so it reads true on the pre-change tree too, where the fulsome
 * close is inside the bar.
 */
export const CompletionsBothVisible: Story = {
	render: () => (
		<Frame
			transcript={completionsBothVisibleTurn()}
			caption="A long run that answered, was woken, and replied again — the first completion, the wake, and the short reply."
		/>
	),
};

/**
 * THE REPORTER'S TURN IN BOTH MODES (design review round 1, D1): the pair that
 * is not allowed to match. The caption is fixture-level, so it reads true on the
 * `by-turn` half too — it names the turn, not what the frame does with it.
 */
export const SubstanceThenAddendum: Story = {
	render: () => (
		<Frame
			transcript={substanceThenAddendumTurn()}
			caption="A turn whose substance went out as prose mid-work — the prose, the two calls around it, and the addendum as the last message."
		/>
	),
};

/**
 * THE JITTER FRAME, WAKE HALF (see `midCycleTurn` for the row-by-row fixture).
 * Captured while the wake's cycle is still running, so the settled bar over the
 * first 88 calls and the whole of `A1` are both on screen beside it - the state
 * the operator's report is about. The caption is fixture-level, so it reads true
 * on the pre-change tree too, where the same rows paint expanded.
 */
export const WakeMidCycle: Story = {
	render: () => (
		<Frame
			transcript={midCycleTurn("wake")}
			caption="A turn that answered, was woken, and is running its next cycle — the first completion, the wake, and that cycle in flight as one live trace row over its three calls."
			waiting={true}
		/>
	),
};

/**
 * THE JITTER FRAME, PEER HALF: the same instant, with a peer message where the
 * wake was - the operator's own reproduction ("if a peer message or job completes
 * and the agent goes into thinking"). A peer receipt is a different hidden row
 * reaching the same rule, so the pair is what says the fix is not wake-specific.
 */
export const PeerMidCycle: Story = {
	render: () => (
		<Frame
			transcript={midCycleTurn("peer")}
			caption="The same turn, re-opened by a peer message instead — the first completion, the receipt, and the new cycle in flight as one live trace row over its three calls."
			waiting={true}
		/>
	),
};

/**
 * THE OPERATOR'S FRESH CONVERSATION (the shape the run-closure predicate change
 * is about, 2026-09-30).
 *
 * WHY THIS CELL EXISTS. The defect the predicate change fixes is only visible on
 * a conversation that has just started: the transcript's FIRST row is a harness
 * statement, not a `user` row, and `walkTurns` used to open a head-cut run on it
 * whose `openingUserIndex` was null - so the reader's own first message arrived
 * with `closed()` false, was absorbed as a STEER, and disappeared inside the very
 * first bar under the label `Steered`. The operator's report was exactly this:
 * "my initial message ended up condensed, which is unexpected". A frame is the
 * evidence for a row that was hidden and a label that was wrong, and no shipped
 * story rendered this shape (design's own finding, agent review round 1's frame
 * prerequisite), which is why the capture could not exist until this cell did.
 *
 * THE ROW IS THE ONE THE OPERATOR SAW: `session_mcp_unavailable` at level `info`
 * (`transcript-reducer.ts`'s `customRow`), the harness's MCP verdict - a
 * statement that paints and is NOT a boundary, which is why the vocabulary clause
 * alone cannot fix this shape and `nothingHasRunYet` is the clause that has to
 * (`scripts/turn-partition-predicate.test.mjs`, shape (b)).
 *
 * BUILT THROUGH THE LIVE DOOR, because that is the door a fresh conversation's
 * prefix row comes through: a harness custom has no live event of its own - the
 * `applyEvent` switch has no `custom` arm - so it arrives as a `history_delta`
 * row, the same projection `applyHistoryPage` paints (`payload.kind` is derived
 * from `custom_type` there). The reader's message and the answer then arrive as
 * ordinary live frames, stamped from the same frozen instant as every other cell
 * so the frames stay byte-reproducible.
 *
 * WHAT THE PAIR DIFFERS BY (the capture is deferred - see the PR's evidence
 * section: the disk floor aborted the sweep at 4.4 GiB free against 8 GiB). The
 * before half is this same cell on the pre-change tree, where the statement, the
 * message and the call fold into ONE bar that says `Steered` and hides the
 * reader's own sentence; after the change the statement stands on its own (an
 * empty preamble never condenses) and the reader's turn keeps its own bar over
 * its own work.
 */
const MCP_WARNING =
	"[session warning] MCP server 'minerva-qa' is unavailable: its tools are gone for now.\nReason: /mcp reauth minerva-qa — sign-in expired\nIts tools are not callable until the user restores it, and the agent should not retry them in a loop.";

const FRESH_ANSWER =
	"It is unavailable until you run the reauth command, so I will work without it.";

const freshConversationTurn = (): TranscriptState => {
	let state = applyEvent(
		EMPTY_TRANSCRIPT,
		{
			type: "history_delta",
			messages: [
				{
					id: "w1",
					custom_type: "session_mcp_unavailable",
					details: { text: MCP_WARNING },
				},
			],
		},
		TS,
	);
	state = applyEvent(
		state,
		{ type: "message_start", message: userMessage("u1", QUESTION) },
		TS + 1_000,
	);
	state = runCalls(state, [CALL_B], TS + 3_000);
	state = applyEvent(
		state,
		{ type: "message_start", message: assistantMessage("a1", "") },
		TS + 9_000,
	);
	return applyEvent(
		state,
		{ type: "message_end", message: assistantMessage("a1", FRESH_ANSWER) },
		TS + 10_000,
	);
};

/**
 * The cell itself. `caption` names the fixture rather than the claim, per this
 * file's rule, so it reads true on both halves of the deferred pair.
 */
export const FreshConversation: Story = {
	render: () => (
		<Frame
			transcript={freshConversationTurn()}
			caption="A fresh conversation — the harness's MCP warning above the reader's own first message and a short answer."
		/>
	),
};

/* ----------------------- the quiet turn's frames (S2) ----------------------- */

/*
 * THE QUIET CLOSE AND THE GROUP, as frames (design §5, rev 2). Core persists a
 * quiet turn as two ordinary rows - a `no_reply` call and its result - and the
 * UI hides the pair at paint while keeping the call as a STRUCTURAL close: the
 * bar over the turn's work carries the summary, the completed mark included,
 * and nothing carries a caption, a stamp or a foot. A run of >= 2 delivery
 * receipts becomes a GROUP bar (`Peer messages · 12 · 2h 14m`), and it keeps
 * its one line while it grows.
 *
 * BUILT THROUGH THE REAL REDUCER (this file's rule): every cell below folds the
 * durable shapes through `applyHistoryPage`, and the open-tail cell adds the
 * one live frame a page cannot state (the still-running call). The quiet rows
 * carry the wire's own shape - `role: "tool"`, `tool_name: "no_reply"`, the
 * `Quiet.` result - not a planted record.
 */

type QuietEntry = DesktopHistoryPage["entries"][number];

const quietEntry = (
	id: string,
	ts: number,
	payload: Record<string, unknown>,
): QuietEntry => ({ id, ts, type: "message", payload });

const peerPayload = (body: string, sender: string) => ({
	kind: "custom",
	custom_type: "peer_message",
	details: {
		body,
		sender: {
			pid: "",
			conversationName: sender,
			cwd: "",
			sessionId: "",
			modelLabel: "",
		},
	},
});

const toolPayload = (callId: string, text: string, durationS: number) => ({
	kind: "message",
	role: "tool",
	tool_call_id: callId,
	tool_name: "bash",
	content: [{ type: "text", text }],
	provider_payload: { duration_s: durationS, details: {} },
});

const quietPayload = (callId: string) => ({
	kind: "message",
	role: "tool",
	tool_call_id: callId,
	tool_name: "no_reply",
	content: [{ type: "text", text: "Quiet." }],
	provider_payload: { duration_s: 0.01, details: {} },
});

/** The R1 pin's literal shape: `[peer][tool][no_reply]`, head-cut. */
const quietCloseTurn = (): TranscriptState => {
	const S = TS / 1000;
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			quietEntry(
				"p1",
				S,
				peerPayload(
					"deploy-watch: staging is green; nothing needs you.",
					"hermes",
				),
			),
			quietEntry("t1", S + 2, toolPayload("c1", "check ok\n", 3)),
			quietEntry("q1", S + 4, quietPayload("c2")),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/**
 * Twelve receipts over 2h14m, each answered by one call and closed quietly -
 * the copy's own numbers (`Peer messages · 12 · 2h 14m`). `tail` appends the
 * next receipt's call still RUNNING (the open-tail frame's live half), and
 * `headCut` drops the opening user row for the head-cut frame.
 */
const quietGroupTurn = ({
	count = 12,
	headCut = false,
	tail = false,
}: {
	count?: number;
	headCut?: boolean;
	tail?: boolean;
} = {}): TranscriptState => {
	const S = Math.round(TS / 1000);
	const spanS = 8_040;
	const entries: QuietEntry[] = [];
	if (!headCut) {
		entries.push(
			quietEntry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: "Report when the batch lands." }],
			}),
		);
	}
	const first = headCut ? 0 : 1;
	for (let i = 0; i < count; i += 1) {
		const at = S + Math.round((i * spanS) / (count - 1));
		entries.push(
			quietEntry(
				`p${i + first}`,
				at,
				peerPayload(
					`batch fragment ${i + 1} staged`,
					i % 2 === 0 ? "ingest-rail" : "hermes",
				),
			),
		);
		entries.push(
			quietEntry(
				`t${i + first}`,
				at + 1,
				toolPayload(`c${i}`, "staged\n", 2.5),
			),
		);
		entries.push(quietEntry(`q${i + first}`, at + 2, quietPayload(`q${i}`)));
	}
	if (tail) {
		entries.push(
			quietEntry(
				`p${count + first}`,
				S + spanS + 3,
				peerPayload("batch fragment 13 staged", "hermes"),
			),
		);
	}
	let state = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries,
		has_more: false,
		cursor_missing: false,
	});
	if (tail) {
		/* The receipt's call, still out: the one frame a page cannot state. */
		state = applyEvent(
			state,
			{
				type: "tool_execution_start",
				tool_call_id: `c${count}`,
				tool_name: "bash",
				args: { command: "records stage --window next" },
			},
			NOW - 4_000,
		);
	}
	return state;
};

/** A mixed delivery run: peer and wake receipts, one group, `Messages`. */
const quietGroupMixedTurn = (): TranscriptState => {
	const S = TS / 1000;
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			quietEntry("u1", S, {
				kind: "message",
				role: "user",
				content: [{ text: "Keep an eye on the queue." }],
			}),
			quietEntry(
				"p1",
				S + 2,
				peerPayload("queue depth back to normal", "ingest-rail"),
			),
			quietEntry("q1", S + 4, quietPayload("q1")),
			quietEntry("w1", S + 6, {
				kind: "custom",
				custom_type: "wake_prompt",
				details: {
					text: "(alarm) Scheduled wake w-9 (1, every 6h)\n\nNothing to do.",
				},
			}),
			quietEntry("q2", S + 8, quietPayload("q2")),
			quietEntry("p2", S + 10, peerPayload("second batch acked", "hermes")),
		],
		has_more: false,
		cursor_missing: false,
	});
};

/** THE R1 PIN, as a frame. See the section header. */
export const QuietClose: Story = {
	render: () => (
		<Frame
			transcript={quietCloseTurn()}
			caption="A quiet turn (the R1 pin's shape: peer receipt, one call, a settled no_reply) — one bar, completed, no caption and no foot; the no_reply row itself is never painted."
		/>
	),
};

/**
 * An answered turn followed by a bare settled `no_reply` whose opener (the peer
 * record) has not landed ahead of it - the live path's order, and the shape of
 * the operator's report: before the fix the quiet row alone became an empty
 * check-and-chevron bar under the answer.
 */
const quietBareCloseTurn = (): TranscriptState => {
	const S = TS / 1000;
	return applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries: [
			quietEntry("u1", S, userMessage("u1", "Check the staging deploy.")),
			quietEntry("a1", S + 4, assistantMessage("a1", "Staging is healthy.")),
			quietEntry("q1", S + 7, quietPayload("c2")),
		],
		has_more: false,
		cursor_missing: false,
	});
};

export const QuietBareCloseAfterAnswer: Story = {
	render: () => (
		<Frame
			transcript={quietBareCloseTurn()}
			caption="A plain answer, then a bare no_reply with no opener loaded: the silent close paints no empty bar under the answer."
		/>
	),
};

/** The group bar: twelve receipts, one line. */
export const QuietGroupCollapsed: Story = {
	render: () => (
		<Frame
			transcript={quietGroupTurn()}
			caption="Twelve peer receipts over 2h14m, each closed quietly — one group line: Peer messages · 12 · 2h14m."
		/>
	),
};

/**
 * The separated-invocation pair, after half: the settled twelve-receipt group
 * stays put on its own line (`Peer messages · 12 · 2h14m`, same key) while the
 * thirteenth incoming receipt opens a fresh active bar below it so its live
 * clock and intents stay isolated until it closes quietly and folds back in.
 * The `QuietGroupCollapsed` frame is the before half.
 */
export const QuietGroupOpenTail: Story = {
	render: () => (
		<Frame
			transcript={quietGroupTurn({ tail: true })}
			caption="The same settled twelve-receipt group (`Peer messages · 12 · 2h14m`) staying put above a fresh active bar for the thirteenth live receipt, keeping its clock and intents isolated until it settles quietly."
			waiting={true}
		/>
	),
};

/**
 * The reader's press: the group bar is the disclosure, and the receipts (with
 * their own calls) mount back in order. Pressed through the bar's own trigger
 * by the capture table, like `Expanded`.
 */
export const QuietGroupExpanded: Story = {
	render: () => (
		<Frame
			transcript={quietGroupTurn()}
			caption="The same group, opened by the reader's press — each receipt with its call back in place; the quiet rows still paint nothing."
		/>
	),
};

/** The head-cut group: counts are a minimum and no duration is stated. */
export const QuietGroupHeadCut: Story = {
	render: () => (
		<Frame
			transcript={quietGroupTurn({ headCut: true })}
			caption="A quiet group whose head is cut off (the loaded span starts mid-run) — the count is a minimum and no duration is fabricated."
		/>
	),
};

/** The mixed-family group: `Messages`, no sender summary. */
export const QuietGroupMixed: Story = {
	render: () => (
		<Frame
			transcript={quietGroupMixedTurn()}
			caption="Peer and wake receipts in one run — the mixed family states Messages · 3."
		/>
	),
};

/**
 * QA's small negative control: a genuine start-with-receipt fragment, NOT a
 * receipt after a loaded answer. The answer is still being written after the receipt, so it cannot
 * establish preceding settled work for it. Both rows must remain readable.
 * Stable capture id: chat-turn-collapse--lone-actionable-peer-negative.
 */
export const LoneActionablePeerNegative: Story = {
	render: () => {
		const S = TS / 1000;
		let transcript = applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries: [
				quietEntry(
					"negative-peer",
					S,
					peerPayload(
						"Please check the deployment status before proceeding.",
						"release-check",
					),
				),
			],
			has_more: false,
			cursor_missing: false,
		});
		transcript = applyEvent(
			transcript,
			{
				type: "message_start",
				message: assistantMessage("negative-final", ""),
			},
			NOW,
		);
		/*
		 * THE TEXT ARRIVES AS A DELTA, the way the stream writes it. The row is
		 * opened EMPTY on purpose: the producer assembles `message.content` only
		 * at the end of a call (`harness/loop.py`), so a `message_start` carrying
		 * the paragraph painted nothing at all and the caption claimed a row the
		 * fixture never produced (design review round 1, D1). The delta below is
		 * the sentence SO FAR - a mid-stream snapshot with both rows readable.
		 */
		transcript = applyEvent(
			transcript,
			{
				type: "message_update",
				delta: "The deployment is paused pending the requested check.",
				message: assistantMessage("negative-final", ""),
			},
			NOW + 500,
		);
		return (
			<Frame
				transcript={transcript}
				waiting
				caption="Negative control: actionable peer plus a visible answer still being written. No earlier answer, quiet close or second receipt licenses an internal episode."
			/>
		);
	},
};

/**
 * Exactly four durable records at idle: received peer, outgoing send result,
 * acknowledgement peer, typed no_reply close. Two receipts establish a genuine
 * exchange without a synthetic subsequent user send. The no_reply row is hidden
 * by its typed schema, never by parsing its body. QA switches stages on the SAME
 * transcript, then expands through the real summary control.
 */
const QuietExchangeStagesFrame = () => {
	const [stage, setStage] = useState<"before" | "during" | "idle" | "expanded">(
		"before",
	);
	const host = useRef<HTMLDivElement>(null);
	const S = TS / 1000;
	const received = quietEntry(
		"exchange-received",
		S,
		peerPayload("The staging check is ready.", "release-check"),
	);
	const sent = quietEntry("exchange-sent", S + 1, {
		...toolPayload("exchange-send", "Acknowledged; checked staging.", 1),
		tool_name: "send",
	});
	const acknowledged = quietEntry(
		"exchange-ack",
		S + 2,
		peerPayload("Received; no further action needed.", "release-check"),
	);
	const closed = quietEntry(
		"exchange-quiet",
		S + 3,
		quietPayload("exchange-no-reply"),
	);
	const entries =
		stage === "before"
			? [received]
			: stage === "during"
				? [received, sent, acknowledged]
				: [received, sent, acknowledged, closed];
	const transcript = applyHistoryPage(EMPTY_TRANSCRIPT, {
		entries,
		has_more: false,
		cursor_missing: false,
	});
	useEffect(() => {
		// Exercise the existing reader-owned disclosure, not a second open-state
		// owner in the story. The idempotent check also survives strict effects.
		const trigger = host.current?.querySelector<HTMLButtonElement>(
			"[data-turn-summary] button",
		);
		if (
			stage === "expanded" &&
			trigger?.getAttribute("aria-expanded") === "false"
		)
			trigger.click();
	}, [stage]);
	return (
		<div ref={host} data-quiet-exchange-stage={stage}>
			<div
				className="flex gap-2 bg-canvas p-4"
				aria-label="Quiet exchange stages"
			>
				{(["before", "during", "idle", "expanded"] as const).map((value) => (
					<button
						key={value}
						type="button"
						aria-pressed={stage === value}
						onClick={() => setStage(value)}
						className="rounded border border-control px-3 py-2 text-body-sm text-ink"
					>
						{value}
					</button>
				))}
			</div>
			<Frame
				transcript={transcript}
				waiting={stage === "before" || stage === "during"}
				caption="Controlled quiet exchange: one received row before; two receipt exchange while thinking; one expandable receipt summary at idle, no synthetic user message."
			/>
		</div>
	);
};

/** Stable capture id: chat-turn-collapse--quiet-exchange-stages. */
export const QuietExchangeStages: Story = {
	render: () => <QuietExchangeStagesFrame />,
};

const SpanExpansionFrame = ({
	caption,
	spanExpansion,
	children,
}: {
	caption: string;
	spanExpansion: NonNullable<
		ComponentProps<typeof TurnSummary>["spanExpansion"]
	>;
	children?: ReactNode;
}) => {
	const [open, setOpen] = useState(true);
	return (
		<div className="bg-canvas p-6 text-ink">
			<p className="mb-3 text-ink-dim text-meta">{caption}</p>
			<div className="max-w-[810px]">
				<TurnSummary
					recordIds={["u1", "tool:c1", "tool:c2", "a1"]}
					segmentIds={["seg-span:m1", "tool:c1"]}
					anchorRecordId="tool:c1"
					durationS={12.9}
					actionCount={12}
					title="Ran 8 commands, read 4 files"
					open={open}
					onOpenChange={setOpen}
					spanExpansion={spanExpansion}
				>
					{children}
				</TurnSummary>
			</div>
		</div>
	);
};

/** Condensed span lazy-expand loading indicator (Spinner + Loading steps…). */
export const CondensedSpanLoading: Story = {
	render: () => (
		<SpanExpansionFrame
			caption="Condensed span lazy expand while waiting >100 ms — shared Spinner beside muted loading label."
			spanExpansion={{
				loading: true,
				error: false,
				onRetry: () => {},
			}}
		/>
	),
};

/** Condensed span lazy-expand error state (CircleAlert + danger text + ghost Retry button). */
export const CondensedSpanError: Story = {
	render: () => (
		<SpanExpansionFrame
			caption="Condensed span lazy expand failure — danger icon + sentence beside ghost Retry button."
			spanExpansion={{
				loading: false,
				error: true,
				onRetry: () => {},
			}}
		/>
	),
};

/** Condensed span chunked continuation footer (hydrated prefix + Show N more steps ghost button). */
export const CondensedSpanLoadMore: Story = {
	render: () => (
		<SpanExpansionFrame
			caption="Chunked condensed span expansion — hydrated rows above the inline Show N more steps ghost button."
			spanExpansion={{
				loading: false,
				error: false,
				onRetry: () => {},
				continuationAfterId: "m400",
				remainingRows: 42,
				onLoadMore: () => {},
			}}
		>
			<div
				data-record-id="tool:c1"
				className="py-0.5 text-ink-muted text-mono-sm"
			>
				Read src/invoices/query.ts
			</div>
			<div
				data-record-id="tool:c2"
				className="py-0.5 text-ink-muted text-mono-sm"
			>
				Ran pnpm test:desktop
			</div>
		</SpanExpansionFrame>
	),
};

/**
 * Unified single-tier tool-group visual matrix:
 * - High-contrast active left-to-right shimmer (`< 10s` without elapsed timer,
 *   `>= 10s` with `1m 9s` elapsed timer directly before the inline chevron)
 * - Full-row 32px hover/click target (`min-h-8`)
 * - Past-tense settled bars (`Worked for 2m >`, no wall-clock timestamp on bar)
 *   above a settled final answer carrying `[Copy | Speak | Fork]  <time>`
 * - Narrow 320px truncation with elapsed clock + expanded flat 10-tool list
 */
const settledTwoMinuteTurn = (): TranscriptState =>
	finishedTurn([
		{
			id: "s1",
			name: "bash",
			command: "web_search latest headlines",
			durationS: 75,
			intent: "Finding latest domestic headlines",
		},
		{
			id: "s2",
			name: "bash",
			command: "web_search anthropic ipo",
			durationS: 45,
			intent: "Checking Anthropic IPO reporting",
		},
	]);

const UnifiedToolGroupShowcaseFrame = () => {
	const [openFlat, setOpenFlat] = useState(true);
	const [liveStep, setLiveStep] = useState<
		"active-1" | "active-2" | "thinking" | "settled"
	>("active-1");
	const settledRef = useRef<HTMLDivElement>(null);
	const settledTranscript = useMemo(() => settledTwoMinuteTurn(), []);
	const liveActive = liveStep !== "settled";
	const liveIntents =
		liveStep === "active-1"
			? ["Finding latest domestic headlines"]
			: [
					"Finding latest domestic headlines",
					"Diagnosing shimmer contrast gap across all 59 themes",
				];
	const liveActiveTool =
		liveStep === "active-1"
			? {
					toolName: "read",
					intent: "Finding latest domestic headlines",
					summary: "headlines.ts",
					phase: "running" as const,
					op: "",
				}
			: liveStep === "active-2"
				? {
						toolName: "bash",
						intent: "Diagnosing shimmer contrast gap across all 59 themes",
						summary: "pnpm check-themes",
						phase: "running" as const,
						op: "",
					}
				: null;

	return (
		<div className="flex flex-col gap-6 bg-canvas p-6 text-ink">
			<section className="flex max-w-[810px] flex-col gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<span className="text-ink-dim text-meta">
						Active shimmer (&lt;10s hidden elapsed vs &gt;=10s live 1m 9s):
					</span>
					{(["active-1", "active-2", "thinking", "settled"] as const).map(
						(step) => (
							<button
								key={step}
								type="button"
								aria-pressed={liveStep === step}
								onClick={() => setLiveStep(step)}
								className="rounded border border-control px-2.5 py-1 text-ink text-meta"
							>
								{step}
							</button>
						),
					)}
				</div>
				<TurnSummary
					recordIds={["u-live", "tool:l1", "tool:l2"]}
					segmentIds={["tool:l1", "tool:l2"]}
					anchorRecordId="tool:l1"
					durationS={liveActive ? null : 14}
					actionCount={liveStep === "active-1" ? 1 : 2}
					title={null}
					active={liveActive}
					activeStartedAtMs={
						liveStep === "active-1"
							? NOW - 4_000
							: liveActive
								? NOW - 69_000
								: null
					}
					intents={liveIntents}
					activeTool={liveActiveTool}
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
				<TurnSummary
					recordIds={["u-elapsed", "tool:e1"]}
					segmentIds={["tool:e1"]}
					anchorRecordId="tool:e1"
					durationS={null}
					actionCount={2}
					title={null}
					active={true}
					activeStartedAtMs={NOW - 69_000}
					intents={["Diagnosing shimmer contrast gap across all 59 themes"]}
					activeTool={{
						toolName: "bash",
						intent: "Diagnosing shimmer contrast gap across all 59 themes",
						summary: "pnpm check-themes",
						phase: "running",
						op: "",
					}}
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
			</section>

			<section className="flex max-w-[810px] flex-col gap-2">
				<p className="text-ink-dim text-meta">
					Settled turn (past-tense Worked for 2m bar without clock + final
					answer carrying timestamp):
				</p>
				<div
					ref={settledRef}
					data-settled-turn-showcase=""
					className="flex h-[260px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-4"
				>
					<CanonicalTranscript
						transcript={settledTranscript}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => false}
						containerRef={settledRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
			</section>

			<section className="flex max-w-[810px] flex-col gap-2">
				<p className="text-ink-dim text-meta">
					Multi-checkpoint session (settled bars + peer receipt + active shimmer
					tail):
				</p>
				<TurnSummary
					recordIds={["u1", "tool:c1", "a1"]}
					segmentIds={["tool:c1"]}
					anchorRecordId="tool:c1"
					durationS={120}
					actionCount={6}
					title={null}
					intents={["Checking Anthropic IPO reporting"]}
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
				<p className="text-body text-ink">
					Reviewing the staging run before handing off to the verification
					scout.
				</p>
				<TurnSummary
					recordIds={["u1", "peer:scout"]}
					segmentIds={["peer:scout"]}
					anchorRecordId="peer:scout"
					durationS={null}
					actionCount={0}
					title={null}
					label="Peer message"
					receiptSender="Team Bridge & Platform Scout (scout)"
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
				<TurnSummary
					recordIds={["u1", "tool:c2", "a2"]}
					segmentIds={["tool:c2"]}
					anchorRecordId="tool:c2"
					durationS={240}
					actionCount={9}
					title={null}
					intents={[]}
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
				<p className="text-body text-ink">
					All checks are staged. Waiting on the final verification pass now.
				</p>
				<TurnSummary
					recordIds={["u1", "tool:live-subagent"]}
					segmentIds={["tool:live-subagent"]}
					anchorRecordId="tool:live-subagent"
					durationS={null}
					actionCount={1}
					title={null}
					active={true}
					activeStartedAtMs={NOW - 3_000}
					intents={["Waiting for subagent"]}
					activeTool={{
						toolName: "task",
						intent: "Waiting for subagent",
						summary: "verify-build",
						phase: "running",
						op: "",
					}}
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
			</section>

			<section className="flex w-[320px] flex-col gap-2 border border-hairline p-3">
				<p className="text-ink-dim text-meta">Narrow 320px truncation:</p>
				<TurnSummary
					recordIds={["u-narrow", "tool:n1"]}
					segmentIds={["tool:n1"]}
					anchorRecordId="tool:n1"
					durationS={null}
					actionCount={1}
					title={null}
					active={true}
					activeStartedAtMs={NOW - 69_000}
					intents={[
						"Inspecting canonical transcript collapse plan and verifying stable animation phase",
					]}
					activeTool={{
						toolName: "read",
						intent:
							"Inspecting canonical transcript collapse plan and verifying stable animation phase",
						summary: "turn-collapse-model.ts",
						phase: "running",
						op: "",
					}}
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
			</section>

			<section className="flex max-w-[810px] flex-col gap-2">
				<p className="text-ink-dim text-meta">
					Expanded flat 10-tool list (quiet left rail, zero nested folds):
				</p>
				<TurnSummary
					recordIds={[
						"u-flat",
						...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((step) => `tool:f${step}`),
					]}
					segmentIds={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(
						(step) => `tool:f${step}`,
					)}
					anchorRecordId="tool:f1"
					durationS={18}
					actionCount={10}
					title={null}
					intents={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(
						(step) => `Checking verification step ${step}`,
					)}
					open={openFlat}
					onOpenChange={setOpenFlat}
				>
					{[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((step) => (
						<div
							key={step}
							data-record-id={`tool:f${step}`}
							className="py-0.5 text-ink-muted text-mono-sm"
						>
							Read src/features/chat/canonical/step-{step}.ts
						</div>
					))}
				</TurnSummary>
			</section>
		</div>
	);
};

export const UnifiedToolGroupShowcase: Story = {
	render: () => <UnifiedToolGroupShowcaseFrame />,
};

const CalmStandaloneReceiptsShowcaseFrame = () => {
	const standaloneRef = useRef<HTMLDivElement>(null);
	const groupedRef = useRef<HTMLDivElement>(null);
	const staticRef = useRef<HTMLDivElement>(null);
	const narrowRef = useRef<HTMLDivElement>(null);

	// One realistic CanonicalTranscript where each standalone receipt opens its
	// own turn with no preceding settled assistant answer (isLoneOpeningReceipt),
	// so every peer/hub/bridge/job_result row renders as a standalone calm
	// disclosure while the operator hub row keeps its user bubble.
	const standaloneTranscript = useMemo(
		() =>
			applyHistoryPage(EMPTY_TRANSCRIPT, {
				entries: [
					{
						id: "s-peer",
						ts: TS / 1000,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "peer_message",
							details: {
								body: "Finished verifying the API schema diff. Ready for final sign-off.",
								sender: {
									pid: "48210",
									conversation_name: "Team Bridge & Platform Scout (scout)",
									model_label: "claude-sonnet-4.5",
								},
							},
						},
					},
					{
						id: "s-hub-operator",
						ts: TS / 1000 + 1,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "hub_message",
							attribution: "user",
							details: {
								direction: "to_child",
								steer: true,
								actor: "operator",
								surface: "desktop",
								body: "Operator message stays as a regular user bubble.",
								text: "<operator-message>\nThe operator — the human this session ultimately serves — is speaking to you directly, not your parent agent. Apply it from now on.\n\nOperator message stays as a regular user bubble.\n</operator-message>",
							},
						},
					},
					{
						id: "s-subagent",
						ts: TS / 1000 + 2,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "hub_message",
							attribution: "user",
							details: {
								direction: "to_parent",
								label: "design-reviewer",
								job_id: "job-712",
								expects_reply: true,
								body: "Spacing, hover fill, and RTL chevron orientation match TurnSummary.",
								text: "<subagent-message label='design-reviewer' job='job-712'>\nSpacing, hover fill, and RTL chevron orientation match TurnSummary.\n</subagent-message>",
							},
						},
					},
					{
						id: "s-u-parent",
						ts: TS / 1000 + 3,
						type: "message",
						payload: {
							kind: "message",
							role: "user",
							content: [{ text: "Check parent guidance." }],
						},
					},
					{
						id: "s-parent",
						ts: TS / 1000 + 4,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "hub_message",
							attribution: "user",
							details: {
								direction: "to_child",
								steer: true,
								body: "Keep technical ledger style strictly inside expanded tool groups.",
								text: "<parent-message>\nKeep technical ledger style strictly inside expanded tool groups.\n</parent-message>",
							},
						},
					},
					{
						id: "s-u-bridge",
						ts: TS / 1000 + 5,
						type: "message",
						payload: {
							kind: "message",
							role: "user",
							content: [{ text: "Any incoming Team Bridge note?" }],
						},
					},
					{
						id: "s-bridge",
						ts: TS / 1000 + 6,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "team_bridge_message",
							attribution: "user",
							details: {
								text: "Team Bridge DM envelope",
								sender: { name: "Amina Patel" },
								conversation: { kind: "dm", label: "" },
								attachment_count: 0,
							},
						},
					},
					{
						id: "s-u-job",
						ts: TS / 1000 + 7,
						type: "message",
						payload: {
							kind: "message",
							role: "user",
							content: [{ text: "Report nightly background job result." }],
						},
					},
					{
						id: "s-job",
						ts: TS / 1000 + 8,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "job_result",
							attribution: "user",
							details: {
								job_id: "job-nightly",
								text: "background job 'nightly-verify' completed:\nAll 42 smoke checks passed with zero regressions.",
							},
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			}),
		[],
	);

	const staticPeerTranscript = useMemo(
		() =>
			applyHistoryPage(EMPTY_TRANSCRIPT, {
				entries: [
					{
						id: "s-peer-static",
						ts: TS / 1000 + 9,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "peer_message",
							details: {
								body: "",
								sender: { conversation_name: "quiet-peer" },
							},
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			}),
		[],
	);

	const narrowPeerTranscript = useMemo(
		() =>
			applyHistoryPage(EMPTY_TRANSCRIPT, {
				entries: [
					{
						id: "s-peer-narrow",
						ts: TS / 1000 + 10,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "peer_message",
							details: {
								body: "Long sender label truncates cleanly at 320px.",
								sender: {
									pid: "48210",
									conversation_name: "Team Bridge & Platform Scout (scout)",
									model_label: "claude-sonnet-4.5",
								},
							},
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			}),
		[],
	);

	const groupedTranscript = useMemo(
		() =>
			applyHistoryPage(EMPTY_TRANSCRIPT, {
				entries: [
					{
						id: "grp-u1",
						ts: TS / 1000,
						type: "message",
						payload: {
							kind: "message",
							role: "user",
							content: [{ text: "Run multi-agent verification." }],
						},
					},
					{
						id: "grp-a1",
						ts: TS / 1000 + 1,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [{ text: "Dispatched checks to peer and subagents." }],
							stop_reason: "stop",
						},
					},
					{
						id: "grp-peer",
						ts: TS / 1000 + 2,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "peer_message",
							details: {
								body: "Schema parity confirmed.",
								sender: {
									pid: "48210",
									conversation_name: "platform-scout",
									model_label: "claude-sonnet",
								},
							},
						},
					},
					{
						id: "grp-hub",
						ts: TS / 1000 + 3,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "hub_message",
							attribution: "user",
							details: {
								direction: "to_parent",
								label: "design-reviewer",
								expects_reply: true,
								body: "Visual check passed.",
								text: "<subagent-message label='design-reviewer'>\nVisual check passed.\n</subagent-message>",
							},
						},
					},
					{
						id: "grp-bridge",
						ts: TS / 1000 + 4,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "team_bridge_message",
							attribution: "user",
							details: {
								text: "Team Bridge DM",
								sender: { name: "Amina Patel" },
								conversation: { kind: "dm", label: "" },
							},
						},
					},
					{
						id: "grp-job",
						ts: TS / 1000 + 5,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "job_result",
							attribution: "user",
							details: {
								job_id: "job-7",
								text: "background job 'nightly-verify' completed:\nAll 42 smoke checks passed.",
							},
						},
					},
					{
						id: "grp-a2",
						ts: TS / 1000 + 6,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [
								{
									text: "All grouped receipts verified; ready to merge.",
								},
							],
							stop_reason: "stop",
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			}),
		[],
	);

	// Auto-open the grouped TurnSummary so technical in-group rows are visible side-by-side.
	useEffect(() => {
		const btn = groupedRef.current?.querySelector<HTMLButtonElement>(
			'[data-turn-summary] button[aria-expanded="false"]',
		);
		btn?.click();
	}, []);

	return (
		<div className="flex flex-col gap-6 bg-canvas p-6 text-ink">
			<section
				className="flex max-w-[760px] flex-col gap-2"
				data-calm-standalone-section=""
			>
				<p className="text-ink-dim text-meta">
					Standalone receipts outside a group (calm dimmed sans + inline
					chevron, no icon/mono/snippet; click expands directly in 1 click):
				</p>
				<div
					ref={standaloneRef}
					className="flex h-[840px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
				>
					<CanonicalTranscript
						transcript={standaloneTranscript}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => false}
						containerRef={standaloneRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
			</section>

			<section
				className="flex max-w-[760px] flex-col gap-2"
				data-calm-grouped-section=""
			>
				<p className="text-ink-dim text-meta">
					Expanded group summary (technical ToolLedgerRow / TraceLine applies
					ONLY inside an expanded group):
				</p>
				<div
					ref={groupedRef}
					className="flex h-[480px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
				>
					<CanonicalTranscript
						transcript={groupedTranscript}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => false}
						containerRef={groupedRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
			</section>

			<div className="flex max-w-[760px] flex-wrap gap-4">
				<section
					className="flex w-[360px] flex-col gap-2"
					data-calm-static-section=""
				>
					<p className="text-ink-dim text-meta">
						Static empty peer receipt (no detail, non-interactive dimmed sans):
					</p>
					<div
						ref={staticRef}
						className="flex h-[160px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
					>
						<CanonicalTranscript
							transcript={staticPeerTranscript}
							gate={null}
							waiting={false}
							starting={false}
							loadingOlder={false}
							onLoadOlder={async () => false}
							containerRef={staticRef}
							isSmallView={false}
							status="live"
							failure={null}
							awaitingHydration={false}
							onReconnect={() => {}}
						/>
					</div>
				</section>

				<section
					className="flex w-[320px] flex-col gap-2"
					data-calm-narrow-section=""
				>
					<p className="text-ink-dim text-meta">
						Narrow 320px truncation (inline chevron stays pinned beside label):
					</p>
					<div
						ref={narrowRef}
						className="flex h-[160px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
					>
						<CanonicalTranscript
							transcript={narrowPeerTranscript}
							gate={null}
							waiting={false}
							starting={false}
							loadingOlder={false}
							onLoadOlder={async () => false}
							containerRef={narrowRef}
							isSmallView={true}
							status="live"
							failure={null}
							awaitingHydration={false}
							onReconnect={() => {}}
						/>
					</div>
				</section>
			</div>
		</div>
	);
};

export const CalmStandaloneReceiptsShowcase: Story = {
	render: () => <CalmStandaloneReceiptsShowcaseFrame />,
};

/**
 * Showcases timed-out `AskCard` (with questions + legacy without questions),
 * standalone calm `Asked` between collapsed `Worked for ...` bars, standalone
 * calm `Wake`, and expanded-in-group technical `<ToolLedgerRow>` rows for
 * visual review across dark, light, hover, expanded, and Urdu RTL captures.
 */
const AskTimeoutAndCalmAskedShowcaseFrame = () => {
	const timelineRef = useRef<HTMLDivElement>(null);
	const legacyRef = useRef<HTMLDivElement>(null);
	const groupedRef = useRef<HTMLDivElement>(null);

	const timelineTranscript = useMemo(
		() =>
			applyHistoryPage(EMPTY_TRANSCRIPT, {
				entries: [
					{
						id: "at-u1",
						ts: TS / 1000,
						type: "message",
						payload: {
							kind: "message",
							role: "user",
							content: [
								{
									text: "Monitor the release pipeline and ask me before promoting to production.",
								},
							],
						},
					},
					{
						id: "at-a1",
						ts: TS / 1000 + 2,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [
								{
									text: "Monitoring staging checks and holding for promotion.",
								},
							],
							stop_reason: "stop",
						},
					},
					{
						id: "at-wake",
						ts: TS / 1000 + 10,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "wake_prompt",
							details: {
								text: '(alarm) Scheduled wake w-9 (1, every 6h) — cancel with wake({op:"cancel",id:"w-9"})\n\nCheck whether staging verification passed.',
							},
						},
					},
					{
						id: "at-b1-call",
						ts: TS / 1000 + 11,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [],
							tool_calls: [
								{
									id: "at-call-bash-1",
									name: "bash",
									arguments: { command: "pnpm check-types && pnpm lint" },
								},
							],
							stop_reason: "toolUse",
						},
					},
					{
						id: "at-b1-res",
						ts: TS / 1000 + 82,
						type: "message",
						payload: {
							kind: "message",
							role: "tool",
							tool_call_id: "at-call-bash-1",
							tool_name: "bash",
							content: [{ text: "All checks passed." }],
							provider_payload: { duration_s: 71 },
						},
					},
					{
						id: "at-ask-call",
						ts: TS / 1000 + 83,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [],
							tool_calls: [
								{
									id: "at-call-ask-1",
									name: "ask",
									arguments: {
										questions: [
											{
												id: "q-promote",
												question:
													"Should I promote staging build v0.68.1 to production now?",
											},
										],
										timeout: "45m",
									},
								},
							],
							stop_reason: "toolUse",
						},
					},
					{
						id: "at-ask-res",
						ts: TS / 1000 + 84,
						type: "message",
						payload: {
							kind: "message",
							role: "tool",
							tool_call_id: "at-call-ask-1",
							tool_name: "ask",
							content: [{ text: "Ask a-85c1 queued (timeout 45m)." }],
							provider_payload: {
								duration_s: 0.1,
								details: { status: "queued", ask_id: "a-85c1" },
							},
						},
					},
					{
						id: "at-timeout-modern",
						ts: TS / 1000 + 2784,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "ask_timeout",
							details: {
								ask_id: "a-85c1",
								waited_s: 2700,
								urgent: false,
								questions: [
									{
										id: "q-promote",
										question:
											"Should I promote staging build v0.68.1 to production now?",
									},
								],
							},
						},
					},
					{
						id: "at-b2-call",
						ts: TS / 1000 + 2785,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [],
							tool_calls: [
								{
									id: "at-call-bash-2",
									name: "bash",
									arguments: { command: "pnpm run build:npm" },
								},
							],
							stop_reason: "toolUse",
						},
					},
					{
						id: "at-b2-res",
						ts: TS / 1000 + 3187,
						type: "message",
						payload: {
							kind: "message",
							role: "tool",
							tool_call_id: "at-call-bash-2",
							tool_name: "bash",
							content: [{ text: "Artifact packaged." }],
							provider_payload: { duration_s: 402 },
						},
					},
					{
						id: "at-a2",
						ts: TS / 1000 + 3188,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [
								{
									text: "Left production untouched and finished packaging the staging artifact.",
								},
							],
							stop_reason: "stop",
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			}),
		[],
	);

	const legacyAndWakeTranscript = useMemo(
		() =>
			applyHistoryPage(EMPTY_TRANSCRIPT, {
				entries: [
					{
						id: "at-legacy-timeout",
						ts: TS / 1000 + 1,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "ask_timeout",
							details: {
								ask_id: "a-0042",
								waited_s: 15 * 60,
								urgent: false,
							},
						},
					},
					{
						id: "at-standalone-wake",
						ts: TS / 1000 + 2,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "wake_prompt",
							details: {
								text: '(alarm) Scheduled wake w-14 (2, every 4h) — cancel with wake({op:"cancel",id:"w-14"})\n\nRe-check nightly parity suite.',
							},
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			}),
		[],
	);

	const groupedTranscript = useMemo(
		() =>
			applyHistoryPage(EMPTY_TRANSCRIPT, {
				entries: [
					{
						id: "at-g-u1",
						ts: TS / 1000,
						type: "message",
						payload: {
							kind: "message",
							role: "user",
							content: [{ text: "Check status inside a normal turn." }],
						},
					},
					{
						id: "at-g-ask-call",
						ts: TS / 1000 + 1,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [],
							tool_calls: [
								{
									id: "at-g-call-ask",
									name: "ask",
									arguments: {
										questions: [{ question: "Include changelog highlights?" }],
										timeout: "45m",
									},
								},
							],
							stop_reason: "toolUse",
						},
					},
					{
						id: "at-g-ask-res",
						ts: TS / 1000 + 2,
						type: "message",
						payload: {
							kind: "message",
							role: "tool",
							tool_call_id: "at-g-call-ask",
							tool_name: "ask",
							content: [{ text: "Ask a-9912 queued." }],
							provider_payload: { duration_s: 0.1 },
						},
					},
					{
						id: "at-g-wake",
						ts: TS / 1000 + 3,
						type: "message",
						payload: {
							kind: "custom",
							custom_type: "wake_prompt",
							details: {
								text: "(alarm) Scheduled wake w-5 (1, every 2h)\n\nVerify canary rollout.",
							},
						},
					},
					{
						id: "at-g-a1",
						ts: TS / 1000 + 4,
						type: "message",
						payload: {
							kind: "message",
							role: "assistant",
							content: [{ text: "Turn finished cleanly." }],
							stop_reason: "stop",
						},
					},
				],
				has_more: false,
				cursor_missing: false,
			}),
		[],
	);

	useEffect(() => {
		const btn = groupedRef.current?.querySelector<HTMLButtonElement>(
			'[data-turn-summary] button[aria-expanded="false"]',
		);
		btn?.click();
	}, []);

	return (
		<div className="flex flex-col gap-6 bg-canvas p-6 text-ink">
			<section
				className="flex max-w-[760px] flex-col gap-2"
				data-ask-timeout-timeline-section=""
			>
				<p className="text-ink-dim text-meta">
					Internal episode with collapsed work bars, calm standalone Asked row,
					and bordered timed-out AskCard with question + indicator:
				</p>
				<div
					ref={timelineRef}
					className="flex h-[540px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
				>
					<CanonicalTranscript
						transcript={timelineTranscript}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => false}
						containerRef={timelineRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
			</section>

			<section
				className="flex max-w-[760px] flex-col gap-2"
				data-ask-timeout-legacy-section=""
			>
				<p className="text-ink-dim text-meta">
					Legacy timed-out AskCard (no questions persisted) and standalone calm
					Wake disclosure:
				</p>
				<div
					ref={legacyRef}
					className="flex h-[240px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
				>
					<CanonicalTranscript
						transcript={legacyAndWakeTranscript}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => false}
						containerRef={legacyRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
			</section>

			<section
				className="flex max-w-[760px] flex-col gap-2"
				data-ask-timeout-grouped-section=""
			>
				<p className="text-ink-dim text-meta">
					Expanded TurnSummary group (ask shows question instead of 45m; wake
					keeps technical ToolLedgerRow inside groups):
				</p>
				<div
					ref={groupedRef}
					className="flex h-[320px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
				>
					<CanonicalTranscript
						transcript={groupedTranscript}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => false}
						containerRef={groupedRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
			</section>
		</div>
	);
};

export const AskTimeoutAndCalmAskedShowcase: Story = {
	render: () => <AskTimeoutAndCalmAskedShowcaseFrame />,
};

/* ---------------------------------------------------------------------------
 * Sequential wake grouping, large-gap live wake, and receipt-only / head-cut
 * wake bar visual stories.
 * ------------------------------------------------------------------------- */

const HALF_HOUR_S = 30 * 60;

const SequentialWakesGroupedFrame = () => {
	const collapsedRef = useRef<HTMLDivElement>(null);
	const expandedRef = useRef<HTMLDivElement>(null);
	const transcript = useMemo<TranscriptState>(() => {
		const baseS = Math.floor(TS / 1000);
		const entries: DesktopHistoryPage["entries"] = [
			{
				id: "sw-s-open",
				ts: baseS,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "wake_prompt",
					details: {
						text: "(alarm) Scheduled wake w1 (200, every 30m)\n\nPoll cluster health and report any anomalies.",
					},
				},
			},
			{
				id: "sw-s-mcp",
				ts: baseS + 1,
				type: "message",
				payload: {
					kind: "custom",
					custom_type: "session_mcp_unavailable",
					level: "warning",
					details: {
						text: "MCP server unavailable for this session.",
					},
				},
			},
		];
		for (let k = 1; k <= 6; k += 1) {
			const at = baseS + k * HALF_HOUR_S;
			entries.push(
				{
					id: `sw-s-w${k}`,
					ts: at,
					type: "message",
					invocation_start: true,
					payload: {
						kind: "custom",
						custom_type: "wake_prompt",
						details: {
							text: `(alarm) Scheduled wake w1 (${200 + k}, every 30m)\n\nCheck deploy pipeline status.`,
						},
					},
				},
				{
					id: `sw-s-a${k}`,
					ts: at + 1,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [],
						tool_calls: [
							{
								id: `sw-s-c${k}`,
								name: "bash",
								intent: `Checking pipeline status (#${k})`,
								arguments: { command: "gh run list --limit 3" },
							},
						],
						stop_reason: "toolUse",
					},
				},
				{
					id: `sw-s-r${k}`,
					ts: at + 23,
					type: "message",
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: `sw-s-c${k}`,
						tool_name: "bash",
						content: [{ text: "All workflows green." }],
						provider_payload: { duration_s: 22 },
					},
				},
				{
					id: `sw-s-qa${k}`,
					ts: at + 24,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [],
						tool_calls: [
							{
								id: `sw-s-qc${k}`,
								name: "no_reply",
								arguments: {},
							},
						],
						stop_reason: "toolUse",
					},
				},
				{
					id: `sw-s-qr${k}`,
					ts: at + 25,
					type: "message",
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: `sw-s-qc${k}`,
						tool_name: "no_reply",
						content: [{ text: "ok" }],
						provider_payload: { duration_s: 0.1 },
					},
				},
			);
		}
		const ansAt = baseS + 7 * HALF_HOUR_S;
		entries.push(
			{
				id: "sw-s-w7",
				ts: ansAt,
				type: "message",
				invocation_start: true,
				payload: {
					kind: "custom",
					custom_type: "wake_prompt",
					details: {
						text: "(alarm) Scheduled wake w1 (207, every 30m)\n\nPublish summary report.",
					},
				},
			},
			{
				id: "sw-s-a7",
				ts: ansAt + 1,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [],
					tool_calls: [
						{
							id: "sw-s-c7",
							name: "bash",
							intent: "Collecting release summary",
							arguments: { command: "gh release list --limit 1" },
						},
					],
					stop_reason: "toolUse",
				},
			},
			{
				id: "sw-s-r7",
				ts: ansAt + 6,
				type: "message",
				payload: {
					kind: "message",
					role: "tool",
					tool_call_id: "sw-s-c7",
					tool_name: "bash",
					content: [{ text: "v0.62.0 published" }],
					provider_payload: { duration_s: 5 },
				},
			},
			{
				id: "sw-s-ans",
				ts: ansAt + 7,
				type: "message",
				payload: {
					kind: "message",
					role: "assistant",
					content: [
						{
							text: "All 6 scheduled checks stayed green and release `v0.62.0` is live.",
						},
					],
					stop_reason: "stop",
				},
			},
		);
		return applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries,
			has_more: false,
			cursor_missing: false,
		});
	}, []);

	useEffect(() => {
		const btn = expandedRef.current?.querySelector<HTMLButtonElement>(
			'[data-turn-summary] button[aria-expanded="false"]',
		);
		btn?.click();
	}, []);

	return (
		<div className="flex flex-col gap-6 bg-canvas p-6 text-ink">
			<section className="flex max-w-[760px] flex-col gap-2">
				<p className="text-ink-dim text-meta">
					Collapsed: opening Wake + MCP notice + 6 periodic wakes grouped into
					one bar + quiet gap anchor + answering wake + report:
				</p>
				<div
					ref={collapsedRef}
					className="flex h-[360px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
				>
					<CanonicalTranscript
						transcript={transcript}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => false}
						containerRef={collapsedRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
			</section>
			<section className="flex max-w-[760px] flex-col gap-2">
				<p className="text-ink-dim text-meta">
					Expanded 6-wake bar: Wake verb (no Called), local clock column, and
					8px inter-wake rhythm:
				</p>
				<div
					ref={expandedRef}
					className="flex h-[600px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
				>
					<CanonicalTranscript
						transcript={transcript}
						gate={null}
						waiting={false}
						starting={false}
						loadingOlder={false}
						onLoadOlder={async () => false}
						containerRef={expandedRef}
						isSmallView={false}
						status="live"
						failure={null}
						awaitingHydration={false}
						onReconnect={() => {}}
					/>
				</div>
			</section>
		</div>
	);
};

export const SequentialWakesGrouped: Story = {
	render: () => <SequentialWakesGroupedFrame />,
};

const WakeLargeGapLiveFrame = () => {
	const ref = useRef<HTMLDivElement>(null);
	const threeHoursAgo = NOW - 3 * 3600_000;
	const liveStart = NOW - 2_000;
	const transcript = useMemo<TranscriptState>(() => {
		const base = applyHistoryPage(EMPTY_TRANSCRIPT, {
			entries: [
				{
					id: "wlg-u1",
					ts: (threeHoursAgo - 60_000) / 1000,
					type: "message",
					payload: {
						kind: "message",
						role: "user",
						content: [{ text: "Keep an eye on the release pipeline." }],
					},
				},
				{
					id: "wlg-a0",
					ts: (threeHoursAgo - 55_000) / 1000,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [{ text: "Monitoring enabled." }],
						stop_reason: "stop",
					},
				},
				{
					id: "wlg-w1",
					ts: threeHoursAgo / 1000,
					type: "message",
					invocation_start: true,
					payload: {
						kind: "custom",
						custom_type: "wake_prompt",
						details: {
							text: "(alarm) Scheduled wake w1 (12, every 3h)\n\nCheck deploy health.",
						},
					},
				},
				{
					id: "wlg-a1",
					ts: (threeHoursAgo + 1_000) / 1000,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [],
						tool_calls: [
							{
								id: "wlg-c1",
								name: "bash",
								intent: "Checking deploy health",
								arguments: { command: "kubectl get pods" },
							},
						],
						stop_reason: "toolUse",
					},
				},
				{
					id: "wlg-r1",
					ts: (threeHoursAgo + 6_000) / 1000,
					type: "message",
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: "wlg-c1",
						tool_name: "bash",
						content: [{ text: "healthy" }],
						provider_payload: { duration_s: 5 },
					},
				},
				{
					id: "wlg-qa1",
					ts: (threeHoursAgo + 7_000) / 1000,
					type: "message",
					payload: {
						kind: "message",
						role: "assistant",
						content: [],
						tool_calls: [{ id: "wlg-qc1", name: "no_reply", arguments: {} }],
						stop_reason: "toolUse",
					},
				},
				{
					id: "wlg-qr1",
					ts: (threeHoursAgo + 7_500) / 1000,
					type: "message",
					payload: {
						kind: "message",
						role: "tool",
						tool_call_id: "wlg-qc1",
						tool_name: "no_reply",
						content: [{ text: "ok" }],
						provider_payload: { duration_s: 0.1 },
					},
				},
				{
					id: "wlg-w2",
					ts: liveStart / 1000,
					type: "message",
					invocation_start: true,
					payload: {
						kind: "custom",
						custom_type: "wake_prompt",
						details: {
							text: "(alarm) Scheduled wake w1 (13, every 3h)\n\nCheck deploy health.",
						},
					},
				},
			],
			has_more: false,
			cursor_missing: false,
		});
		return applyEvent(
			base,
			{
				type: "tool_execution_start",
				tool_call_id: "wlg-c2",
				tool_name: "bash",
				intent: "Checking latest cluster status",
				args: { command: "kubectl get pods" },
			},
			liveStart + 500,
		);
	}, [threeHoursAgo, liveStart]);

	return (
		<div className="flex flex-col gap-4 bg-canvas p-6 text-ink">
			<p className="text-ink-dim text-meta">
				Wake 1 ran 3 hours ago (Wake · worked 5s), followed by a quiet 24px
				timestamp anchor and a live shimmering Wake 2 starting fresh at 0s:
			</p>
			<div
				ref={ref}
				className="flex h-[320px] max-w-[760px] min-h-0 flex-col overflow-hidden rounded-md border border-hairline bg-canvas p-2"
			>
				<CanonicalTranscript
					transcript={transcript}
					frontend={
						{
							session_id: "story-wake-gap-live",
							activity_started_at: liveStart / 1000,
						} as CanonicalFrontendState
					}
					gate={null}
					waiting={true}
					starting={false}
					loadingOlder={false}
					onLoadOlder={async () => false}
					containerRef={ref}
					isSmallView={false}
					status="live"
					failure={null}
					awaitingHydration={false}
					onReconnect={() => {}}
				/>
			</div>
		</div>
	);
};

export const WakeLargeGapLive: Story = {
	render: () => <WakeLargeGapLiveFrame />,
};

export const WakeReceiptOnlyAndHeadCut: Story = {
	render: () => (
		<div className="flex max-w-[640px] flex-col gap-6 bg-canvas p-6 text-ink">
			<div className="flex flex-col gap-2">
				<p className="text-ink-dim text-meta">
					Receipt-only multi-wake bar (no tools, time range in hover tooltip):
				</p>
				<TurnSummary
					recordIds={["wr-1", "wr-2", "wr-3"]}
					anchorRecordId="wr-1"
					durationS={null}
					actionCount={0}
					title={null}
					label="Wakes"
					labelKind="group"
					group={{
						count: 3,
						spanS: 5400,
						family: "wake",
						firstTs: TS,
						lastTs: TS + 5400_000,
					}}
					firstTs={TS}
					lastTs={TS + 5400_000}
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
			</div>
			<div className="flex flex-col gap-2">
				<p className="text-ink-dim text-meta">
					Head-cut partial multi-wake bar (earlier rows not loaded):
				</p>
				<TurnSummary
					recordIds={["wh-1", "wh-2", "wh-3"]}
					anchorRecordId="wh-1"
					durationS={null}
					actionCount={5}
					partial={true}
					title={null}
					label="Wakes"
					labelKind="group"
					group={{
						count: 7,
						spanS: null,
						family: "wake",
						firstTs: null,
						lastTs: null,
					}}
					open={false}
					onOpenChange={() => {}}
				>
					{null}
				</TurnSummary>
			</div>
		</div>
	),
};
