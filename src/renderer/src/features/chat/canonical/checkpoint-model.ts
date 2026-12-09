/**
 * The checkpoint rail's pure half: mark state classes, turn count, clock
 * formatting, and accessible label rules for user-message ticks.
 *
 * Extracted from the rail component so the decision can be exercised directly
 * (`scripts/checkpoint-model.test.mjs` bundles this module): a rule that is
 * only eyeballed in a story drifts silently when the surface around it changes.
 *
 * The WIRE DTOs live in `src/shared/desktop-contract.ts` beside the op that
 * answers with them (`sessions.checkpoints`); this module imports them rather
 * than holding a second definition that could drift from the schema. `ts` is
 * the JOURNAL's own epoch SECONDS (the same unit every durable transcript entry
 * carries), converted once in `checkpointClockLabel` the way
 * `transcript-reducer.ts` converts a durable `entry.ts`. Nothing else in this
 * module reads a clock.
 */

import { formatTime, t } from "@shared/i18n";
import type { Checkpoint } from "../../../../../shared/desktop-contract";

/**
 * One mark's visual state, as the rail derives it.
 *
 * `rest` and `preview` are the pointer/focus ladder (quiet dark dash lifting
 * subtly on hover); `active` is the user turn the reader is currently ON
 * (full width in calm `ink-muted`); `unloaded` is a checkpoint whose turn is
 * not in the resident window yet (shortened at 70% opacity) — telling the
 * reader a jump will have to load history first.
 */
export type CheckpointMarkState = "rest" | "preview" | "active" | "unloaded";

/**
 * The mark's class per state, as ONE table so the ladder has one home.
 *
 * `bg-ink-disabled` appears on the rest and unloaded rows on purpose: the
 * operator asked for darker, smaller, more subtle side ticks that never compete
 * with transcript prose, and the contrast contract holds `inkDisabled` on
 * `canvas` to its `PERCEPTIBLE` floor (`checkpoint rail tick`), so a repaint
 * that would collapse the ticks into canvas fails a gate rather than shipping.
 * Transitions (`duration-fast` + `motion-reduce:transition-none`) live on the
 * caller rather than here, because this module is deliberately DOM-free.
 */
export const CHECKPOINT_MARK_CLASS: Record<CheckpointMarkState, string> = {
	rest: "scale-x-50 bg-ink-disabled",
	preview: "scale-x-85 bg-ink-dim",
	active: "scale-x-100 bg-ink-muted",
	unloaded: "scale-x-35 bg-ink-disabled opacity-70",
};

/**
 * One mark's state, given the three ids the rail holds.
 *
 * Precedence is active > preview > unloaded > rest: the reading position wins
 * over a passing pointer (a hovered mark beside the active turn must not take
 * the primacy the reader's eye is parked on), and a previewed mark whose turn
 * is not resident still previews — the pointer is asking a question the mark
 * can answer with its shape. `loaded` defaults to true so a caller without a
 * resident window (stories, standalone renders) renders the resident ladder.
 */
export function checkpointMarkState(options: {
	id: string;
	previewId: string | null;
	activeId: string | null;
	loaded?: boolean;
}): CheckpointMarkState {
	if (options.id === options.activeId) return "active";
	if (options.id === options.previewId) return "preview";
	if (options.loaded === false) return "unloaded";
	return "rest";
}

/** The highest turn ordinal in the manifest, for "turn N of M". */
export function checkpointTurnCount(
	checkpoints: readonly Checkpoint[],
): number {
	let turns = 0;
	for (const checkpoint of checkpoints) {
		if (checkpoint.turn > turns) turns = checkpoint.turn;
	}
	return turns;
}

/**
 * The clock a user checkpoint's label carries, e.g. "3:42 PM" in an English
 * locale — or "15:42" where the reader's locale spells a 24-hour clock.
 *
 * `ts` is epoch seconds (see the header) and the conversion to milliseconds
 * happens exactly here. THE SHAPE IS THE LOCALE'S, not a pattern chosen here:
 * this asks `formatTime` (`@shared/i18n`) for the hour and minute the active
 * locale spells. A malformed or zero `ts` yields `""` rather than "12:00 AM",
 * so a label built from it simply omits the time half instead of lying about
 * it.
 */
export function checkpointClockLabel(ts: number): string {
	if (!Number.isFinite(ts) || ts <= 0) return "";
	const date = new Date(ts * 1000);
	if (Number.isNaN(date.getTime())) return "";
	return formatTime(date, { hour: "numeric", minute: "2-digit" });
}

/**
 * A tick's accessible name.
 *
 * Every tick on the rail represents a user message in its turn; no completion
 * ticks or generated turn names are rendered. A missing or invalid `ts` drops
 * the time half rather than printing a phantom clock.
 */
export function checkpointAriaLabel(
	checkpoint: Checkpoint,
	turnCount: number,
): string {
	const clock = checkpointClockLabel(checkpoint.ts);
	return clock
		? t("ui.chat.checkpoint.jump_user", {
				turn: checkpoint.turn,
				total: turnCount,
				clock,
			})
		: t("ui.chat.checkpoint.jump_user_no_clock", {
				turn: checkpoint.turn,
				total: turnCount,
			});
}
