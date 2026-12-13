/**
 * The session commands the composer's status row and the destination pickers BOTH
 * send, and the one predicate they both read the loop's state with.
 *
 * WHY THIS MODULE EXISTS (agent review round 1, MINOR 1 — and the review that
 * found it was right for a reason bigger than tidiness). The same two operations
 * were spelled twice in one app: the row cleared the goal with `goal --clear`
 * while the picker cleared it with `goal clear`, and the loop was stopped with
 * `loop --stop` in the row and `loop cancel` in the picker. Two spellings for one
 * operation is how an app comes to depend on a vocabulary half its callers do not
 * send — and the flags the row sent were read by every released backend as
 * CONTENT, not as a verb (`docs/composer-status-tabs.md` § 12.4 states the
 * evidence: `goal --clear` SET the standing goal to the literal `--clear`, and
 * `loop --stop` started a judge-gated loop toward `--stop`).
 *
 * So the spellings live here, once, and both callers import them:
 *
 * - every spelling below is one a RELEASED backend already honours. The desktop
 *   command route ends in `route_shared_slash` → the runtime's own `_goal_slash`
 *   and `_loop_slash`, and those accept `clear|none|reset` and `stop|cancel|abort`
 *   verbatim (verified in `local-operator` at `main` and at the released `v0.56.4`
 *   tag: `_cmd_goal` and `_goal_slash` both list `("clear", "none", "reset")`, and
 *   `_cmd_loop` lists `("stop", "cancel", "abort")`);
 * - no `--`-prefixed form is sent from this app at all, which is the point: the app
 *   can attach to a backend it does not own, there is no capability signal for a
 *   slash ARGUMENT, and a backend that does not know a flag does not refuse it —
 *   it reads it as the value the command takes. A UI may only send what every
 *   installed backend already understands.
 *
 * `loopIsRunning` is here for the same reason, one level down: the row and the
 * `LoopPicker` both have to decide whether the loop can be STOPPED, and the two
 * had separate copies of the predicate (the picker's inline at its own `running`,
 * the row's exported `loopIsRunning`). Two copies of a truth table are two answers
 * waiting to disagree about a loop the user can see is moving.
 *
 * The command NAMES are here too (agent review round 2, NIT 2), and the first
 * version of this module is why: it owned the ARGUMENT (`clear`, `stop`) while
 * `"goal"` and `"loop"` stayed literals in three call sites — the row's own
 * module constant and the two picker presses. That is the same divergence one
 * level up: an operation is a NAME plus a value, and a module that owns half of
 * one cannot keep the two callers spelling the whole of it the same way. All
 * three call sites now import the pair, so this file is the only place either
 * half is written.
 */

import type { DesktopLoopState } from "../../../../../shared/desktop-control-contract";

/** The owner command that carries the standing goal. */
export const GOAL_COMMAND = "goal";

/** Private owner verbs, never /goal arguments (old owners would submit the JSON). */
export const GOAL_CONTROLS = {
	start: { command: "goal-start", receipt: "goal_set" },
	edit: { command: "goal-edit", receipt: "goal_edited" },
	stop: { command: "goal-stop", receipt: "goal_cleared" },
	finish: { command: "goal-finish", receipt: "goal_done" },
	dismiss: { command: "goal-dismiss", receipt: "goal_dismissed" },
} as const;

/** The owner command that carries the session's loop. */
export const LOOP_COMMAND = "loop";

/** The value `goal` takes to unset the standing goal (`/goal clear`). */
export const GOAL_CLEAR_ARGS = "clear";

/**
 * The values `goal` takes to MARK IT DONE (`/goal --done`) and to dismiss a done
 * chip (`/goal --dismiss`).
 *
 * BARE VERBS, like `clear` above and for the reason its own docblock records: the
 * desktop's controls are BUTTONS, not a typed command line, and a UI may only send
 * what every installed backend understands. `--done`/`--dismiss` are the flags the
 * backend also accepts; `done`/`dismiss` are the whole-argument aliases, and the
 * backend treats a bare word that is not an alias as goal TEXT (so `/goal done the
 * report` stays a goal body). Sending the alias is what lets one control work on
 * both spellings.
 *
 * THESE ARGUMENTS SHIP WITH THE WIRE FIELDS, which is why every caller must gate on
 * `goalCapability` first: an older backend does not know the word, reads it as a
 * goal body, and stores the literal `done` as the user's standing goal.
 */
export const GOAL_DONE_ARGS = "done";

/** The value `goal` takes to dismiss the settled chip (`/goal dismiss`). */
export const GOAL_DISMISS_ARGS = "dismiss";

/**
 * The judge's live state as ONE word, from the wire's two goal fields.
 *
 * IT LIVES HERE, with `loopIsRunning`, because more than one surface reads it: the
 * chip puts the word in its accessible name, and the `/goal` picker prints it on the
 * row. A second mapping beside the first is how the chip comes to say `working`
 * while the dialog says `judging` about one state.
 *
 * `judging` and `continuing` both become `working` because that is what the user can
 * observe — a turn streaming — and `waiting` becomes `""` because the relation
 * between "a goal is active" and "no judge tick is in flight" is the goal's own
 * state, which the active chip already says. A surface that must print something in
 * the resting state picks its own word for `""` (the picker prints `waiting`).
 *
 * AN UNKNOWN MEMBER (a newer writer) FALLS THROUGH TO `""`: the chip shows what it
 * knows and claims nothing it cannot vouch for, which is the closed-vocabulary /
 * open-reader rule the contract states.
 */
export const goalStateWord = (
	goalStatus: string | undefined,
	judgeState: string | undefined,
): string => {
	if (goalStatus === "done") return "done";
	if (judgeState === "stalled") return "stalled";
	if (judgeState === "judging" || judgeState === "continuing") return "working";
	return "";
};

/** The value `loop` takes to cancel the running loop (`/loop stop`). */
export const LOOP_STOP_ARGS = "stop";

/**
 * Whether the wire's loop is MOVING — the whole of the row's affordance rule and
 * the picker's Cancel gate.
 *
 * The two words are the wire's own (`DesktopLoopState.status`), and anything that
 * is not one of them is read as SETTLED, deliberately: a status this build cannot
 * read (`interrupted`, `failed` and the rest of the wire's set are all real
 * settled states) is not claimed to be moving, and offering `Stop` on a status
 * this build cannot read would offer a control whose claim the caller cannot
 * check. The backend gates its own "owner restarted" rule on the same pair
 * (`local_operator/session/frontend_state.py`).
 */
export const loopIsRunning = (status: DesktopLoopState["status"]): boolean =>
	status === "running" || status === "judging";
