/**
 * Hoisted always-mounted goal/loop side effects and shared goal/loop command
 * formatting helpers (`redesign-spec.md` §3.5).
 *
 * CRITICAL LIFETIME INVARIANT:
 * `useGoalStallObserver` and `useWireGoalUndoGuard` MUST mount unconditionally
 * in `ChatContent` — NEVER inside `OverviewCard`. Closing or minimizing the
 * Overview card must neither drop stalled-goal transcript notes nor let a stale
 * Clear-Goal Undo toast overwrite a newer goal on the wire.
 */

import { t } from "@shared/i18n";
import { dismissToast } from "@shared/utils/toast-manager";
import { useEffect, useRef } from "react";
import type { DesktopLoopState } from "../../../../../../shared/desktop-control-contract";
import type { CanonicalFrontendState } from "../../../../../../shared/desktop-session-contract";
import { goalJudgeStall } from "../../../../../../shared/goal-judge-stall";
import {
	GOAL_CLEAR_ARGS,
	GOAL_COMMAND,
	GOAL_DISMISS_ARGS,
	GOAL_DONE_ARGS,
	LOOP_COMMAND,
	LOOP_STOP_ARGS,
	goalStateWord,
	loopIsRunning,
} from "../../pickers/session-commands";
import { LABEL_SEAM } from "../run-details/run-detail-model";

export {
	GOAL_CLEAR_ARGS,
	GOAL_COMMAND,
	GOAL_DISMISS_ARGS,
	GOAL_DONE_ARGS,
	LOOP_COMMAND,
	LOOP_STOP_ARGS,
	goalStateWord,
	loopIsRunning,
};

const GOAL_CLEARED_PREVIEW_CHARS = 28;

/**
 * Collapse whitespace and clip on a word boundary for single-line goal toasts.
 */
const goalWordClip = (goal: string): string => {
	const flat = goal.trim().replace(/\s+/g, " ");
	if (flat.length <= GOAL_CLEARED_PREVIEW_CHARS) {
		return flat;
	}
	const budget = flat.slice(0, GOAL_CLEARED_PREVIEW_CHARS);
	const lastSpace = budget.lastIndexOf(" ");
	const leading = (
		lastSpace > 0 ? budget.slice(0, lastSpace) : budget
	).trimEnd();
	return `${leading}…`;
};

const goalStalledBreakerNote = (): string =>
	t("ui.chat.composer_notes.goal.stalled.breaker");
const goalStalledCapFallbackNote = (): string =>
	t("ui.chat.composer_notes.goal.stalled.cap_fallback");
const goalStalledCapNote = (count: string): string =>
	t("ui.chat.composer_notes.goal.stalled.cap", { count: Number(count) });
const goalStalledUnknownNote = (): string =>
	t("ui.chat.composer_notes.goal.stalled.unknown");

/**
 * The transcript note emitted on a live `false -> true` transition into goal
 * `stalled`, classified against protocol tokens in `shared/goal-judge-stall.ts`.
 */
export const goalStalledNote = (reason: string | undefined): string => {
	const stall = goalJudgeStall(reason);
	switch (stall.code) {
		case "judge_could_not_decide":
			return goalStalledBreakerNote();
		case "continuation_cap":
			return stall.count === null
				? goalStalledCapFallbackNote()
				: goalStalledCapNote(stall.count);
		case "unnamed":
			return goalStalledUnknownNote();
	}
};

export const goalClearedText = (cleared: string): string =>
	t("ui.notices.chat.goal_cleared", { goal: goalWordClip(cleared) });

export const goalDoneToastText = (goal: string): string =>
	t("ui.notices.chat.goal_done", { goal: goalWordClip(goal) });

export const goalClearLabel = (goal: string): string =>
	`${t("ui.chat.pickers.goal.clear")}${LABEL_SEAM}${goal}`;

export const goalDoneLabel = (goal: string): string =>
	`${t("ui.chat.composer.status.goal_done_name")}${LABEL_SEAM}${goal}`;

export const goalDismissLabel = (goal: string): string => {
	const name = t("ui.chat.composer.status.goal_dismiss_name");
	const kept = t("ui.chat.composer.status.goal_dismiss_keep");
	return `${name}${LABEL_SEAM}${kept}${LABEL_SEAM}${goal}`;
};

/**
 * Per-session wire-goal observation registry so an app-level Undo toast that
 * outlives a component or route can verify the wire is still empty before
 * restoring a cleared goal.
 */
const wireGoals = new Map<string, string>();
const pendingUndoToasts = new Map<string, Array<string | number>>();

/** Record the goal the wire currently holds for `sessionId`. */
export const observeWireGoal = (sessionId: string, goal: string): void => {
	wireGoals.set(sessionId, goal);
};

/** Drop the wire-goal observation when its observing session unmounts. */
export const releaseWireGoal = (sessionId: string): void => {
	wireGoals.delete(sessionId);
};

/**
 * Read the last observed wire goal for `sessionId`, or `null` if no mounted
 * conversation is watching that session (`null` !== `""`).
 */
export const observedWireGoal = (sessionId: string): string | null =>
	wireGoals.has(sessionId) ? (wireGoals.get(sessionId) as string) : null;

/** Track a Clear-Goal Undo toast id so a newly arrived wire goal retires it. */
export const registerPendingGoalUndo = (
	sessionId: string,
	toastId: string | number,
): void => {
	const list = pendingUndoToasts.get(sessionId);
	if (list) {
		list.push(toastId);
	} else {
		pendingUndoToasts.set(sessionId, [toastId]);
	}
};

/** Dismiss and clear every pending Clear-Goal Undo toast for `sessionId`. */
export const retirePendingGoalUndos = (sessionId: string): void => {
	const list = pendingUndoToasts.get(sessionId);
	if (!list || list.length === 0) return;
	for (const id of list) dismissToast(id);
	pendingUndoToasts.delete(sessionId);
};

/**
 * Always-mounted observer in `ChatContent`: emits `goalStalledNote(reason)`
 * exactly once per live `false -> true` transition into `stalled`. Seeded on
 * mount and on session switches so arriving on an already-stalled session stays
 * silent.
 */
export function useGoalStallObserver(input: {
	sessionId: string | undefined;
	frontend: CanonicalFrontendState | null | undefined;
	onNote?: (note: string) => void;
}): void {
	const { sessionId, frontend, onNote } = input;
	const hydrated = frontend !== null && frontend !== undefined;
	const goalState = goalStateWord(
		frontend?.goal_status,
		frontend?.goal_judge?.state,
	);
	const goalStalled = goalState === "stalled";
	const stalledReason = frontend?.goal_judge?.reason;

	// Seed strictly inside `useEffect` once `frontend` has hydrated (zero ref
	// mutations during render) so cold arrival on an already-stalled session
	// never falsely emits `goalStalledNote`.
	const seededSessionRef = useRef<string | null | undefined>(undefined);
	const wasStalledRef = useRef<boolean>(false);

	useEffect(() => {
		if (!hydrated) {
			seededSessionRef.current = undefined;
			wasStalledRef.current = false;
			return;
		}
		const sessionKey = sessionId ?? null;
		if (seededSessionRef.current !== sessionKey) {
			seededSessionRef.current = sessionKey;
			wasStalledRef.current = goalStalled;
			return;
		}
		if (!goalStalled) {
			wasStalledRef.current = false;
			return;
		}
		if (wasStalledRef.current) return;
		wasStalledRef.current = true;
		onNote?.(goalStalledNote(stalledReason));
	}, [sessionId, hydrated, goalStalled, stalledReason, onNote]);
}

/**
 * Always-mounted observer in `ChatContent`: maintains `wireGoals` for the
 * active session and retires any pending Clear-Goal Undo toast the moment a
 * non-empty goal lands on the wire.
 */
export function useWireGoalUndoGuard(input: {
	sessionId: string | undefined;
	frontend: CanonicalFrontendState | null | undefined;
}): void {
	const observedSessionId = input.frontend?.session_id ?? input.sessionId ?? "";
	const goal = input.frontend?.goal?.trim() ?? "";

	useEffect(() => {
		observeWireGoal(observedSessionId, goal);
		return () => releaseWireGoal(observedSessionId);
	}, [observedSessionId, goal]);

	useEffect(() => {
		if (goal.length === 0) return;
		retirePendingGoalUndos(observedSessionId);
	}, [observedSessionId, goal]);
}

/**
 * Settled loop identity for local-only dismissal (`redesign-spec.md` §3.4).
 * Settled loops NEVER send `loop clear` over the wire because released
 * backends interpret `loop clear` as starting a new loop toward `"clear"`.
 */
export const loopSignature = (loop: DesktopLoopState): string =>
	[loop.status, loop.completed, loop.iterations ?? "", loop.goal ?? ""].join(
		"|",
	);

export const loopStatusWord = (loop: DesktopLoopState): string =>
	typeof loop.status === "string" ? loop.status : "";

export const loopProgress = (loop: DesktopLoopState): string => {
	if (loop.status !== "running") return "";
	if (loop.iterations) {
		return `, ${t("ui.chat.composer.status.loop_progress_of_turns", {
			completed: loop.completed,
			total: loop.iterations,
		})}`;
	}
	return `, ${t("ui.chat.composer.status.loop_progress_turns", { count: loop.completed })}`;
};

export const loopClause = (loop: DesktopLoopState): string =>
	`${loopStatusWord(loop)}${loopProgress(loop)}`;

/**
 * Running loops send `loop stop` (`LOOP_STOP_ARGS`); settled loops send
 * NOTHING (`args: null`) and are dismissed strictly locally.
 */
export const loopAffordance = (
	loop: DesktopLoopState,
): { text: string; args: string | null; failure: string } =>
	loopIsRunning(loop.status)
		? {
				text: t("ui.chat.composer.status.loop_stop"),
				args: LOOP_STOP_ARGS,
				failure: t("ui.notices.chat.loop_stop_failed"),
			}
		: {
				text: t("ui.chat.composer.status.loop_clear"),
				args: null,
				failure: t("ui.notices.chat.loop_clear_failed"),
			};

export const loopActionLabel = (loop: DesktopLoopState): string =>
	`${loopAffordance(loop).text}${LABEL_SEAM}${loopClause(loop)}`;
